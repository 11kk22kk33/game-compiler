#!/usr/bin/env node
/**
 * src/accept.js —— 手工验收一条候选 game.json
 *
 * 用法：node src/accept.js <候选文件> [<候选文件2> ...]
 *
 * 为什么有这个文件：ai-loop.js 只能走 API，而人工路径（把提示词贴给 Agent、
 * 把返回的 JSON 存成文件）之前没有任何命令能一次跑完 validate → compile → verify。
 * 这个脚本只做串行调用 + 汇总，不重写任何校验逻辑。
 *
 * 判定：
 *   合法 JSON + validate PASS + compile 成功 + verify 全过  → 该候选算「通过」
 *   任一步失败                                              → 该候选算「失败」，并打印失败步骤原文
 *
 * 退出码：本次所有候选全部通过 = 0，否则 = 1
 * 环境变量：GODOT_BIN（verify 需要；不设则 verify 会自己报错并返回非 0）
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const NODE = process.execPath;

const files = process.argv.slice(2).filter((a) => !a.startsWith("--"));
if (files.length === 0) {
  console.error('用法：node src/accept.js <候选文件> [更多候选...]');
  process.exit(2);
}

function step(script, file) {
  const r = spawnSync(NODE, [join(ROOT, "src", script), file], {
    cwd: ROOT,
    encoding: "utf8",
    env: process.env,
    maxBuffer: 64 * 1024 * 1024
  });
  return {
    name: script.replace(/\.js$/, ""),
    ok: r.status === 0,
    code: r.status,
    out: (r.stdout || "").trim(),
    err: (r.stderr || "").trim()
  };
}

/**
 * 模型返回的 JSON 常被 ```json ... ``` 包住，或前后带一句解释。
 * 这里只做机械剥离，不做任何修补——剥完还不合法就照原样报错。
 * 返回 { text, changed }。
 */
function stripFence(raw) {
  const fence = raw.match(/```(?:json)?\s*\n?([\s\S]*?)```/);
  if (fence) return { text: fence[1].trim(), changed: true };
  const first = raw.indexOf("{");
  const last = raw.lastIndexOf("}");
  if (first > 0 && last > first) {
    return { text: raw.slice(first, last + 1), changed: true };
  }
  return { text: raw.trim(), changed: false };
}

/** 读到可用的 JSON 文本；必要时落一份清洗副本供 validate 使用 */
function prepare(file) {
  const raw = readFileSync(file, "utf8");
  const { text, changed } = stripFence(raw);
  if (!changed) return { path: file, changed: false };
  const outDir = join(ROOT, "runs", "manual", ".clean");
  mkdirSync(outDir, { recursive: true });
  const out = join(outDir, basename(file));
  writeFileSync(out, text, "utf8");
  return { path: out, changed: true };
}

/** 从候选文本里读 id，仅用于展示 */
function peekId(text) {
  try {
    const d = JSON.parse(text);
    return d?.meta?.id || "(无 meta.id)";
  } catch (e) {
    return `(JSON 解析失败：${e.message.slice(0, 60)})`;
  }
}

let pass = 0;
const results = [];

for (const file of files) {
  const abs = resolve(process.cwd(), file);

  if (!existsSync(abs)) {
    results.push({ file, label: "(缺失)", ok: false, failAt: "文件不存在", detail: "" });
    console.log(`\n✗ ${file}  —— 文件不存在`);
    continue;
  }

  const prep = prepare(abs);
  const label = peekId(readFileSync(prep.path, "utf8"));

  const steps = [];
  for (const s of ["validate.js", "compile.js", "verify.js"]) {
    const r = step(s, prep.path);
    steps.push(r);
    if (!r.ok) break;
  }

  const bad = steps.find((s) => !s.ok);
  const ok = !bad && steps.length === 3;

  if (ok) pass += 1;

  console.log(`\n${ok ? "✓" : "✗"} ${file}  [id=${label}]`);
  if (prep.changed) console.log(`   (已自动剥离 markdown 代码块/前后解释文字)`);
  for (const s of steps) {
    console.log(`   ${s.ok ? "ok " : "FAIL"} ${s.name}${s.code !== 0 ? `（退出码 ${s.code}）` : ""}`);
  }
  if (bad) {
    const text = [bad.err, bad.out].filter(Boolean).join("\n").trim();
    const lines = text.split("\n").slice(-14);
    console.log("   --- 失败原文（末尾 14 行） ---");
    for (const l of lines) console.log("   " + l);
  }

  results.push({
    file,
    label,
    ok,
    failAt: bad ? bad.name : null,
    detail: bad ? [bad.err, bad.out].filter(Boolean).join("\n").slice(0, 4000) : ""
  });
}

console.log("\n" + "=".repeat(52));
console.log(`验收汇总：${pass}/${files.length} 通过`);
for (const r of results) {
  console.log(`  ${r.ok ? "PASS" : "FAIL"}  ${r.file}  ${r.ok ? "" : `→ 卡在 ${r.failAt}`}`);
}
console.log("=".repeat(52));

process.exit(pass === files.length ? 0 : 1);
