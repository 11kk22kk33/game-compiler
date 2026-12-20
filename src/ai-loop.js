#!/usr/bin/env node
/**
 * src/ai-loop.js —— AI 闭环：需求 → 提示词 → 调模型 → 校验 → 回传错误重试（最多 3 次）→ 编译 + 无头验证
 *
 * 用法：node src/ai-loop.js "<用户需求>" [--genre action|ui|card] [--example <示例>] [--runs-dir <目录>]
 *
 * 统计口径（写死）：一次需求算一次尝试；3 次尝试内通过 validate + verify 算成功，超过算失败。
 * 每次生成的 game.json 与模型原始响应都落盘到 runs/<时间戳>/ 留档，并往 runs/history.jsonl 追加一行。
 *
 * 模型接口走环境变量配置，不绑厂商（OpenAI 兼容 Chat Completions 格式）：
 *   AI_API_URL    完整接口地址（如 https://api.example.com/v1/chat/completions）
 *                 或设 AI_API_BASE 作前缀（自动补 /chat/completions）
 *   AI_API_KEY    接口密钥（本地模型可留空）
 *   AI_MODEL      模型名（必填）
 *   AI_TIMEOUT_MS 单次请求超时（可选，默认 180000）
 *   AI_API_HEADERS 额外请求头 JSON（可选，例如 Azure 的 api-key）
 *
 * 主链路不带图：只发文字提示词，没有任何截图/图片。
 * 退出码：0 成功；1 3 次内未通过或模型调用失败；2 用法/环境配置错误。
 */

import { writeFileSync, appendFileSync, mkdirSync, existsSync } from "node:fs";
import { dirname, join, resolve, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { buildPrompt } from "./ai-prompt.js";
import { validateGame } from "./validate.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");

/** 写死：一次需求最多尝试 3 次（首次生成 + 最多 2 次带错误回传重试） */
const MAX_ATTEMPTS = 3;
const DEFAULT_TIMEOUT_MS = 180_000;
const VERIFY_TIMEOUT_MS = 300_000;

const USAGE =
  '用法：node src/ai-loop.js "<用户需求>" [--genre action|ui|card] [--example <示例>] [--runs-dir <目录>]';

function parseArgs(argv) {
  const opts = { requirementParts: [], genre: null, example: null, runsDir: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--genre") opts.genre = argv[++i] ?? null;
    else if (a === "--example") opts.example = argv[++i] ?? null;
    else if (a === "--runs-dir") opts.runsDir = argv[++i] ?? null;
    else if (a === "--help" || a === "-h") opts.help = true;
    else if (a.startsWith("--")) throw new Error(`未知参数 ${a}`);
    else opts.requirementParts.push(a);
  }
  opts.requirement = opts.requirementParts.join(" ").trim();
  return opts;
}

function readConfig() {
  let apiUrl = process.env.AI_API_URL || "";
  if (!apiUrl && process.env.AI_API_BASE) {
    const base = process.env.AI_API_BASE.replace(/\/+$/, "");
    apiUrl = /\/chat\/completions$/.test(base) ? base : `${base}/chat/completions`;
  }
  const apiKey = process.env.AI_API_KEY || "";
  const model = process.env.AI_MODEL || "";
  const timeoutMs = Number(process.env.AI_TIMEOUT_MS || DEFAULT_TIMEOUT_MS);
  let extraHeaders = {};
  if (process.env.AI_API_HEADERS) {
    try {
      extraHeaders = JSON.parse(process.env.AI_API_HEADERS);
    } catch (e) {
      throw new Error(`AI_API_HEADERS 不是合法 JSON：${e.message}`);
    }
  }
  return { apiUrl, apiKey, model, timeoutMs, extraHeaders };
}

const CONFIG_HELP = `[配置] 缺少模型接口环境变量（OpenAI 兼容 Chat Completions 格式，不绑厂商）：
  AI_API_URL    完整接口地址，如 https://api.example.com/v1/chat/completions
                （或设 AI_API_BASE 作前缀，会自动补 /chat/completions）
  AI_API_KEY    接口密钥（本地模型可留空）
  AI_MODEL      模型名
  （可选）AI_TIMEOUT_MS 单次请求超时毫秒，默认 ${DEFAULT_TIMEOUT_MS}
  （可选）AI_API_HEADERS 额外请求头 JSON，如 {"api-key":"..."}`;

function extractContent(data) {
  const msg = data?.choices?.[0]?.message;
  if (msg && typeof msg.content === "string") return msg.content;
  if (msg && Array.isArray(msg.content)) {
    const text = msg.content
      .map((p) => (typeof p === "string" ? p : p?.text || p?.content || ""))
      .join("");
    if (text) return text;
  }
  if (typeof data?.choices?.[0]?.text === "string") return data.choices[0].text;
  return null;
}

async function callModel(cfg, messages) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), cfg.timeoutMs);
  try {
    const headers = { "Content-Type": "application/json", ...cfg.extraHeaders };
    if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;
    const res = await fetch(cfg.apiUrl, {
      method: "POST",
      headers,
      body: JSON.stringify({ model: cfg.model, messages }),
      signal: controller.signal
    });
    const bodyText = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status}：${bodyText.slice(0, 800)}`);
    let data;
    try {
      data = JSON.parse(bodyText);
    } catch {
      throw new Error(`接口响应不是 JSON：${bodyText.slice(0, 400)}`);
    }
    const content = extractContent(data);
    if (typeof content !== "string") {
      throw new Error(`响应里找不到模型文本输出（choices[0].message.content）：${bodyText.slice(0, 400)}`);
    }
    return content;
  } catch (e) {
    if (e?.name === "AbortError") throw new Error(`请求超时（${cfg.timeoutMs} ms）`);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/** 从模型输出里抠出 JSON 对象：直接解析 / 去 markdown 代码块 / 截取首尾大括号 */
function parseModelJson(raw) {
  const candidates = [];
  const trimmed = String(raw).replace(/^\uFEFF/, "").trim();
  candidates.push(trimmed);
  for (const m of trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) candidates.push(m[1].trim());
  const s = trimmed.indexOf("{");
  const e = trimmed.lastIndexOf("}");
  if (s >= 0 && e > s) candidates.push(trimmed.slice(s, e + 1).trim());

  let lastErr = null;
  for (const c of candidates) {
    if (!c) continue;
    try {
      const obj = JSON.parse(c);
      if (obj && typeof obj === "object" && !Array.isArray(obj)) return { obj, text: c };
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Error(lastErr ? lastErr.message : "输出里找不到 JSON 对象");
}

function makeRunDir(baseDir) {
  mkdirSync(baseDir, { recursive: true });
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  let dir = join(baseDir, stamp);
  let n = 2;
  while (existsSync(dir)) dir = join(baseDir, `${stamp}-${n++}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** 失败回传必须三样齐全：原始需求 + 上一版 JSON + validate/verify 的错误原文 */
function buildFeedback(requirement, previousOutput, errorText) {
  return `上一次输出没有通过检查，请逐条修正后重新输出完整的 game.json（仍然只输出 JSON 本身，不要任何解释文字或代码块标记）。

【原始需求】
${requirement}

【上一版 JSON】
${previousOutput}

【错误原文】
${errorText}

请修复上述全部错误，并确保 JSON 合法、字段与格式规范完全一致。`;
}

function runVerify(gameFile) {
  const verifyJs = join(ROOT, "src", "verify.js");
  const r = spawnSync(process.execPath, [verifyJs, gameFile], {
    encoding: "utf8",
    timeout: VERIFY_TIMEOUT_MS,
    env: process.env,
    cwd: ROOT
  });
  let output = `${r.stdout || ""}${r.stderr || ""}`;
  if (r.error) output += `\n[verify 启动失败] ${r.error.message}`;
  const ok = !r.error && r.status === 0;
  return { ok, exitCode: r.status, output: output.trim() };
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(`[错误] ${e.message}\n${USAGE}`);
    process.exit(2);
  }
  if (opts.help) {
    console.log(USAGE);
    console.log("环境变量：AI_API_URL（或 AI_API_BASE）/ AI_API_KEY / AI_MODEL，可选 AI_TIMEOUT_MS、AI_API_HEADERS");
    console.log(`统计口径：一次需求算一次尝试，${MAX_ATTEMPTS} 次尝试内通过 validate + verify 算成功，超过算失败。`);
    process.exit(0);
  }
  if (!opts.requirement) {
    console.error(`[错误] 缺少用户需求\n${USAGE}`);
    process.exit(2);
  }

  // 预检：模型配置与 Godot 路径缺一不可，缺了直接停，不浪费模型调用
  let cfg;
  try {
    cfg = readConfig();
  } catch (e) {
    console.error(`[配置] ${e.message}`);
    process.exit(2);
  }
  if (!cfg.apiUrl || !cfg.model) {
    console.error(CONFIG_HELP);
    process.exit(2);
  }
  const godot = process.env.GODOT_BIN;
  if (!godot || !existsSync(godot)) {
    console.error(`[环境] 未设置 GODOT_BIN 或文件不存在：${godot || "<未设置>"}`);
    console.error('  例如：export GODOT_BIN="/path/to/Godot_v4.3-stable_win64_console.exe"');
    process.exit(2);
  }

  let prompt;
  try {
    prompt = buildPrompt(opts.requirement, { genre: opts.genre, example: opts.example });
  } catch (e) {
    console.error(`[错误] 生成提示词失败：${e.message}`);
    process.exit(2);
  }

  const baseRunsDir = opts.runsDir ? resolve(opts.runsDir) : join(ROOT, "runs");
  const runDir = makeRunDir(baseRunsDir);
  const relRunDir = relative(ROOT, runDir) || runDir;
  console.log(`[开始] 需求：${opts.requirement}`);
  console.log(`[开始] 模型：${cfg.model}  接口：${cfg.apiUrl}`);
  console.log(`[开始] 留档目录：${relRunDir}`);

  const startedAt = new Date().toISOString();
  writeFileSync(
    join(runDir, "prompt.txt"),
    `${prompt}\n\n---\n\n[自动追加的错误回传（若有）会出现在 run.json / attempt-*.response.txt 与请求消息里]\n`
  );

  const messages = [{ role: "user", content: prompt }];
  const attempts = [];
  let success = false;
  let reason = "";

  for (let n = 1; n <= MAX_ATTEMPTS; n++) {
    const rec = { attempt: n, ok: false };
    attempts.push(rec);

    console.log(`\n[尝试 ${n}/${MAX_ATTEMPTS}] 调用模型 ...`);
    let raw;
    try {
      raw = await callModel(cfg, messages);
    } catch (e) {
      rec.stage = "模型调用";
      rec.error = e.message || String(e);
      reason = `模型调用失败：${rec.error}`;
      console.log(`[尝试 ${n}/${MAX_ATTEMPTS}] 模型调用失败：${rec.error}`);
      break;
    }
    const responsePath = join(runDir, `attempt-${n}.response.txt`);
    writeFileSync(responsePath, raw);
    rec.responseFile = relative(ROOT, responsePath) || responsePath;
    console.log(`[尝试 ${n}/${MAX_ATTEMPTS}] 原始响应已保存：${rec.responseFile}`);

    let parsed;
    try {
      parsed = parseModelJson(raw);
    } catch (e) {
      const errText = `输出不是合法 JSON：${e.message}。必须只输出一个完整的 JSON 对象，禁止注释和多余文字。`;
      rec.stage = "解析";
      rec.error = errText;
      console.log(`[尝试 ${n}/${MAX_ATTEMPTS}] 解析 FAIL：${errText}`);
      if (n === MAX_ATTEMPTS) {
        reason = `${MAX_ATTEMPTS} 次尝试内未通过：最后一次输出仍不是合法 JSON`;
        break;
      }
      console.log(`[尝试 ${n}/${MAX_ATTEMPTS}] 把错误回传模型，重试 ...`);
      messages.push({ role: "assistant", content: raw });
      messages.push({ role: "user", content: buildFeedback(opts.requirement, raw, errText) });
      continue;
    }

    const gamePath = join(runDir, `attempt-${n}.game.json`);
    writeFileSync(gamePath, JSON.stringify(parsed.obj, null, 2) + "\n");
    rec.gameFile = relative(ROOT, gamePath) || gamePath;
    console.log(`[尝试 ${n}/${MAX_ATTEMPTS}] game.json 已落盘：${rec.gameFile}`);

    const v = validateGame(parsed.obj, rec.gameFile);
    if (!v.ok) {
      const errText = v.errors.map((e) => `[${e.layer}] ${e.where} → ${e.msg}`).join("\n");
      rec.stage = "校验";
      rec.errors = v.errors;
      rec.warnings = v.warnings;
      console.log(`[尝试 ${n}/${MAX_ATTEMPTS}] validate FAIL（${v.errors.length} 个错误）：`);
      for (const line of errText.split("\n")) console.log(`  ${line}`);
      if (n === MAX_ATTEMPTS) {
        reason = `${MAX_ATTEMPTS} 次尝试内未通过：最后一次 validate 未通过`;
        break;
      }
      console.log(`[尝试 ${n}/${MAX_ATTEMPTS}] 把错误回传模型，重试 ...`);
      messages.push({ role: "assistant", content: raw });
      messages.push({ role: "user", content: buildFeedback(opts.requirement, parsed.text, `validate 未通过：\n${errText}`) });
      continue;
    }
    console.log(`[尝试 ${n}/${MAX_ATTEMPTS}] validate PASS`);

    if (v.warnings?.length) {
      for (const w of v.warnings) console.log(`  [警告] ${w.where} → ${w.msg}`);
    }

    console.log(`[尝试 ${n}/${MAX_ATTEMPTS}] compile + verify ...`);
    const vr = runVerify(gamePath);
    if (!vr.ok) {
      rec.stage = "验证";
      rec.exitCode = vr.exitCode;
      rec.verifyOutput = vr.output;
      console.log(`[尝试 ${n}/${MAX_ATTEMPTS}] verify FAIL（退出码 ${vr.exitCode}）：`);
      for (const line of vr.output.split(/\r?\n/)) console.log(`  ${line}`);
      if (n === MAX_ATTEMPTS) {
        reason = `${MAX_ATTEMPTS} 次尝试内未通过：最后一次 verify 未通过`;
        break;
      }
      console.log(`[尝试 ${n}/${MAX_ATTEMPTS}] 把错误回传模型，重试 ...`);
      messages.push({ role: "assistant", content: raw });
      messages.push({
        role: "user",
        content: buildFeedback(opts.requirement, parsed.text, `verify 未通过（编译或无头测试失败）：\n${vr.output}`)
      });
      continue;
    }

    rec.ok = true;
    rec.stage = "通过";
    rec.exitCode = vr.exitCode;
    console.log(`[尝试 ${n}/${MAX_ATTEMPTS}] verify PASS`);
    for (const line of vr.output.split(/\r?\n/)) console.log(`  ${line}`);
    success = true;
    reason = `第 ${n} 次尝试通过 validate + verify`;
    break;
  }

  const used = attempts.filter((a) => a.stage !== "模型调用").length;
  const summary = {
    timestamp: startedAt,
    requirement: opts.requirement,
    model: cfg.model,
    endpoint: cfg.apiUrl,
    ok: success,
    reason: reason || "未知原因",
    attemptsUsed: used,
    maxAttempts: MAX_ATTEMPTS,
    runDir: relRunDir,
    attempts
  };
  writeFileSync(join(runDir, "run.json"), JSON.stringify(summary, null, 2) + "\n");
  appendFileSync(
    join(baseRunsDir, "history.jsonl"),
    JSON.stringify({
      timestamp: startedAt,
      requirement: opts.requirement,
      model: cfg.model,
      ok: success,
      attemptsUsed: used,
      maxAttempts: MAX_ATTEMPTS,
      reason: summary.reason,
      runDir: relRunDir
    }) + "\n"
  );

  console.log("");
  if (success) {
    console.log(`[完成] 成功：${summary.reason}`);
    console.log(`  需求：${opts.requirement}`);
    console.log(`  留档：${relRunDir}（本次用 ${used} 次尝试；口径：${MAX_ATTEMPTS} 次尝试内通过算成功）`);
    process.exit(0);
  } else {
    console.log(`[完成] 失败：${summary.reason}`);
    console.log(`  需求：${opts.requirement}`);
    console.log(`  留档：${relRunDir}（本次用 ${used} 次尝试，口径：${MAX_ATTEMPTS} 次尝试内未通过算失败）`);
    process.exit(1);
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  main().catch((e) => {
    console.error(`[未捕获错误] ${e?.stack || e}`);
    process.exit(1);
  });
}
