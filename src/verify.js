#!/usr/bin/env node
/**
 * src/verify.js —— 无头跑 game.json 里写的 tests，出报告
 *
 * 用法：node src/verify.js <game.json> [更多 game.json ...]
 * 产物：<game.json 所在目录>/reports/<meta.id>.json
 *
 * 三条硬规定：
 * 1. 判定不能只看退出码。退出码是必要条件不是充分条件——素材没导入时 Godot 报 ERROR 但退出码仍是 0。
 *    所以必须把 stdout/stderr 逐行扫一遍，命中 ERROR: / SCRIPT ERROR: / WARNING: ext_resource / invalid UID
 *    任一行就判失败，并把原文贴进报告。
 * 2. 「跑完了」靠哨兵，不靠超时强杀。测试脚本自己写 result.json 再 quit()，
 *    强杀会在析构时刷一串假 ERROR（Unreferenced static string），和第 1 条互相打架。
 *    超时只作为兜底：超时即失败，且超时的输出单独标注，不混进引擎报错统计。
 * 3. Godot 路径走环境变量 GODOT_BIN，不硬编码。
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync, copyFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { buildProject } from "./compile.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const TPL_DIR = join(ROOT, "targets/godot/templates");

function outputDirOf(file, id) {
  return join(dirname(resolve(file)), "dist", id);
}

function reportDirOf(file) {
  return join(dirname(resolve(file)), "reports");
}

function relToRoot(abs) {
  return relative(ROOT, abs).split("\\").join("/");
}

/** 单个用例的硬超时。测试脚本正常会自己退出，这个只是兜底。 */
const TIMEOUT_MS = 60_000;

/** 命中任意一行就算引擎报错 */
const ENGINE_ERROR_PATTERNS = [
  { re: /SCRIPT ERROR:/, label: "脚本错误" },
  { re: /^ERROR:/, label: "引擎错误" },
  { re: /ERROR:/, label: "引擎错误" },
  { re: /WARNING:\s*ext_resource/, label: "外部资源警告" },
  { re: /invalid UID/i, label: "UID 失效" }
];

/** 超时被强杀时 Godot 析构阶段刷的噪音，不算引擎报错（但超时本身已经判失败） */
const KILL_NOISE = [
  /Unreferenced static string/,
  /Pages in use exist at exit/,
  /A Thread object is being destroyed/,
  /ObjectDB instances leaked at exit/,
  /Parent node is busy adding\/removing children/
];

function scanEngineErrors(text) {
  const hits = [];
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    if (KILL_NOISE.some((re) => re.test(line))) continue;
    for (const p of ENGINE_ERROR_PATTERNS) {
      if (p.re.test(line)) {
        hits.push({ label: p.label, line: line.trim() });
        break;
      }
    }
  }
  return hits;
}

function verifyOne(file, { recompile = true } = {}) {
  let built;
  if (recompile) {
    built = buildProject(file, { quiet: true });
    if (!built.ok) {
      return {
        id: null,
        file,
        ok: false,
        stage: "编译",
        errors: built.errors,
        warnings: built.warnings || []
      };
    }
  } else {
    // 不重新编译：用来验证「工程本身有问题时，verify 会不会被骗过去」
    const data = JSON.parse(readFileSync(file, "utf8"));
    built = {
      ok: true,
      data,
      outDir: outputDirOf(file, data.meta.id),
      placeholders: [],
      warnings: []
    };
    if (!existsSync(built.outDir)) {
      return {
        id: data.meta.id,
        file,
        ok: false,
        stage: "编译",
        errors: [{ layer: "环境", where: built.outDir, msg: "产物目录不存在，--no-compile 需要先跑一次 compile" }],
        warnings: []
      };
    }
  }

  const { data, outDir, placeholders } = built;
  const id = data.meta.id;

  // ---- 把 tests 和执行器写进工程 ----
  const testsDir = join(outDir, "tests");
  mkdirSync(testsDir, { recursive: true });
  const resultPath = join(testsDir, "result.json");
  rmSync(resultPath, { force: true });

  const checks = {
    canvas: { width: data.meta.canvas.width, height: data.meta.canvas.height },
    cases: data.tests
  };
  writeFileSync(join(testsDir, "checks.json"), JSON.stringify(checks, null, 2) + "\n");
  copyFileSync(join(TPL_DIR, "gd/run_checks.gd.tpl"), join(testsDir, "run_checks.gd"));

  // ---- 跑 ----
  const godot = process.env.GODOT_BIN;
  if (!godot) {
    return {
      id,
      file,
      ok: false,
      stage: "运行",
      errors: [{ layer: "环境", where: "GODOT_BIN", msg: "未设置 GODOT_BIN，无法运行验证" }],
      warnings: built.warnings || []
    };
  }

  const started = Date.now();
  const r = spawnSync(godot, ["--headless", "--path", outDir, "--script", "res://tests/run_checks.gd"], {
    encoding: "utf8",
    timeout: TIMEOUT_MS
  });
  const elapsedMs = Date.now() - started;
  const rawOut = `${r.stdout || ""}${r.stderr || ""}`;
  const timedOut = r.error?.code === "ETIMEDOUT" || r.signal === "SIGTERM" || r.signal === "SIGKILL";

  const engineErrors = scanEngineErrors(rawOut);
  const sentinel = rawOut.split(/\r?\n/).some((l) => l.includes("[runner] done"));

  let result = null;
  if (existsSync(resultPath)) {
    try {
      result = JSON.parse(readFileSync(resultPath, "utf8"));
    } catch (e) {
      engineErrors.push({ label: "结果文件", line: `result.json 读不出来：${e.message}` });
    }
  }

  const problems = [];
  if (timedOut) {
    problems.push(`超时：${TIMEOUT_MS} ms 内没跑完（测试脚本没有自己退出）。这本身就算失败，不靠强杀收尾。`);
  }
  if (!sentinel && !timedOut) {
    problems.push("没看到 [runner] done 哨兵行：测试脚本没跑到结尾就退出了。");
  }
  if (result === null) {
    problems.push("res://tests/result.json 没写出来，无法确认任何断言的结果。");
  }
  if (engineErrors.length) {
    problems.push(`引擎输出里有 ${engineErrors.length} 行报错/警告（退出码不能说明这些）。`);
  }
  if (r.status !== 0) {
    problems.push(`Godot 退出码 ${r.status}（期望 0）。`);
  }
  if (result && !result.completed) {
    problems.push(`测试脚本没跑完：${result.note || "未知原因"}`);
  }
  if (result && Array.isArray(result.runnerErrors) && result.runnerErrors.length) {
    for (const e of result.runnerErrors) problems.push(`执行器：${e}`);
  }
  if (result && Array.isArray(result.cases)) {
    for (const c of result.cases) {
      if (c.ok) continue;
      for (const s of c.steps || []) {
        if (s.ok) continue;
        problems.push(
          `用例 ${c.id} 第 ${s.index} 步失败：${s.detail || ""}` +
            (s.type === "assert" ? `（目标 ${s.target}，期望 ${s.op} ${JSON.stringify(s.expected)}，实际 ${JSON.stringify(s.actual)}）` : "")
        );
      }
      if (c.note) problems.push(`用例 ${c.id}：${c.note}`);
    }
  }

  const ok = problems.length === 0;

  return {
    id,
    file,
    ok,
    stage: "验证",
    exitCode: r.status,
    signal: r.signal || null,
    timedOut,
    elapsedMs,
    sentinel,
    engineErrors,
    placeholders,
    result,
    problems,
    warnings: built.warnings || [],
    rawOutput: rawOut
  };
}

/* ------------------------------------------------------------------ *
 * 打印
 * ------------------------------------------------------------------ */

function printReport(rep) {
  if (rep.stage === "编译") {
    console.log(`FAIL ${rep.file}（编译阶段就失败）`);
    for (const e of rep.errors) console.log(`  [${e.layer}] ${e.where} → ${e.msg}`);
    return;
  }
  if (rep.stage === "运行" && rep.errors) {
    console.log(`FAIL ${rep.file}`);
    for (const e of rep.errors) console.log(`  [${e.layer}] ${e.where} → ${e.msg}`);
    return;
  }

  const id = rep.id;
  console.log(`${rep.ok ? "PASS" : "FAIL"} ${rep.file}`);
  console.log(`  退出码 ${rep.exitCode}，用时 ${rep.elapsedMs} ms，哨兵 ${rep.sentinel ? "有" : "无"}${rep.timedOut ? "，超时" : ""}`);

  if (rep.result && Array.isArray(rep.result.cases)) {
    for (const c of rep.result.cases) {
      console.log(`  用例 ${c.id}：${c.ok ? "通过" : "失败"}`);
      for (const s of c.steps || []) {
        const mark = s.ok ? "  ok " : "  ✗  ";
        const extra =
          s.type === "assert"
            ? ` [${s.target} ${s.op} ${JSON.stringify(s.expected)}，实际 ${JSON.stringify(s.actual)}]`
            : "";
        console.log(`    ${mark}第 ${s.index} 步 ${s.type}：${s.detail || ""}${s.ok ? "" : extra}`);
      }
      if (c.note) console.log(`    备注：${c.note}`);
    }
  }

  for (const p of rep.placeholders || []) {
    console.log(`  [占位] ${p.id} ${p.w}×${p.h} → 纯色图 ${p.hex}`);
  }

  if (rep.engineErrors.length) {
    console.log(`  引擎报错 ${rep.engineErrors.length} 行（原样）：`);
    for (const e of rep.engineErrors) console.log(`    [${e.label}] ${e.line}`);
  }

  if (!rep.ok) {
    console.log("  判定为失败的原因：");
    for (const p of rep.problems) console.log(`    - ${p}`);
  }
}

/* ------------------------------------------------------------------ *
 * 命令行
 * ------------------------------------------------------------------ */

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  const argv = process.argv.slice(2);
  const recompile = !argv.includes("--no-compile");
  const files = argv.filter((a) => !a.startsWith("--"));
  if (!files.length) {
    console.log("用法：node src/verify.js [--no-compile] <game.json> [更多 game.json ...]");
    console.log("  --no-compile  不重新编译，直接验证 dist/ 里已有的产物（调试用）");
    process.exit(2);
  }

  let failed = 0;

  for (const file of files) {
    const rep = verifyOne(file, { recompile });
    printReport(rep);

    if (rep.id) {
      const reportDir = reportDirOf(file);
      mkdirSync(reportDir, { recursive: true });
      const reportPath = join(reportDir, `${rep.id}.json`);
      // 报告里保留原文，方便人回头查
      writeFileSync(reportPath, JSON.stringify(rep, null, 2) + "\n");
      console.log(`  报告：${relToRoot(reportPath)}`);
    }
    if (!rep.ok) failed += 1;
    console.log("");
  }

  console.log(failed === 0 ? `全部通过（${files.length} 个）` : `有 ${failed} 个失败（共 ${files.length} 个）`);
  process.exit(failed === 0 ? 0 : 1);
}
