#!/usr/bin/env node
/**
 * src/server.js —— 游戏工程工作台本地服务
 *
 * 页面：
 *   GET  /                          → public/projects.html（我的游戏工程）
 *   GET  /project?name=<工程名>       → public/workspace.html（工程工作台）
 *
 * 接口：
 *   GET    /api/projects                  → 工程列表
 *   POST   /api/projects {name}           → 新建工程文件夹
 *   GET    /api/starters                  → 新建向导：内置游戏类型与功能清单（只读，不含本机路径）
 *   DELETE /api/projects {name}           → 删除整个工程文件夹（仅白名单）
 *   GET    /api/project?name=             → 工程详情（game + brief + 素材元信息，含 rev）
 *   GET    /api/project-rev?name=         → 当前 game.json 的 sha256 rev
 *   POST   /api/save {project, text, baseRev?, force?} → 临时文件 validate → .bak → 写回 game.json（可查冲突）
 *   POST   /api/save-brief {project, text}→ 写 立项书.md（≤200KB）
 *   POST   /api/prompt {project, requirement} → 生成给外部 AI 的提示词（含输出位置段，与面板提示词模式同源，不起子进程）
 *   GET    /api/run?project=&mode=check|build|play|all → SSE 流式 validate→compile→verify
 *   POST   /api/open {project, what}      → 打开工程文件夹 / Godot 打开产物工程
 *   GET    /api/materials                 → 素材夹图片清单
 *   GET    /api/material-file?path=       → 素材夹图片预览（只读素材根内图片）
 *   POST   /api/asset/bind                → 复制素材 + 改 source + 校验写回（可带 baseRev）
 *   POST   /api/asset/upload              → 上传本地图片（base64）+ 改 source + 校验写回（可带 baseRev）
 *   POST   /api/asset/create              → 新建 PNG 素材文件 + 追加 game.assets（可带 baseRev）
 *   GET    /api/project-asset?project=&id=→ 工程内素材缩略图
 *   POST   /api/shutdown                  → 返回 ok 后退出服务
 *   GET    /api/chat/status?project=      → AI 对话状态（CLI 可用 / 登录 / 忙）
 *   GET    /api/chat/agents?project=      → 本机 Agent 适配器列表（qoder / claude / codex / gemini / custom 的安装情况）
 *   GET    /api/chat/models?project=&adapter=[&refresh=1] → 该 Agent 可选模型列表（qoder 走 --list-models，5 分钟缓存）
 *   POST   /api/chat/agent {project, adapter, model?, custom?} → 切换当前 Agent / 模型 / 自定义 CLI 并写入 agent.config.json
 *   POST   /api/chat {project, message, mode?} → SSE：mode=auto（缺省，能走本机 Qoder 就走，否则落提示词）/ local / prompt
 *   POST   /api/chat/apply {project, text, baseRev?} → 从外部 AI 回复里提取 game.json，校验通过才写回（失败 400，冲突 409）
 *
 * 只监听 127.0.0.1，只用 Node 内置模块。
 */

import http from "node:http";
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  rmdirSync,
  statSync,
  writeFileSync
} from "node:fs";
import { basename, dirname, extname, isAbsolute, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { buildAgentPrompt, buildCopyPrompt, gameRelPath } from "./ai-prompt.js";
import { AGENT_ADAPTERS, adapterIds, applyModelArgs, getAdapter } from "./agent-adapters.js";
import { generateProjectFiles, listStarters, validateCreatePayload } from "./starters.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const PUBLIC_DIR = join(ROOT, "public");
const PROJECTS_DIR = join(ROOT, "projects");
const LOGS_DIR = join(ROOT, "logs");
const SERVER_LOG = join(LOGS_DIR, "server.log");
const SERVER_PREV_LOG = join(LOGS_DIR, "server.prev.log");
const SERVER_LOG_MAX_BYTES = 1024 * 1024;
const PORT = Number(process.env.PORT || 7788);
const HOST = "127.0.0.1";
const NODE = process.execPath;

function pad2(n) {
  return String(n).padStart(2, "0");
}

function timestamp() {
  const d = new Date();
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function initServerLog() {
  try {
    mkdirSync(LOGS_DIR, { recursive: true });
    if (existsSync(SERVER_LOG) && statSync(SERVER_LOG).size > SERVER_LOG_MAX_BYTES) {
      if (existsSync(SERVER_PREV_LOG)) rmSync(SERVER_PREV_LOG, { force: true });
      renameSync(SERVER_LOG, SERVER_PREV_LOG);
    }
  } catch {
    // 日志目录不可写时忽略，不影响服务启动
  }
}

function appendServerLog(line) {
  try {
    mkdirSync(LOGS_DIR, { recursive: true });
    appendFileSync(SERVER_LOG, line ? `[${timestamp()}] ${line}\n` : "\n", "utf8");
  } catch {
    // 日志写入失败时忽略，不影响服务运行
  }
}

const TOOLS_GODOT_CONSOLE = join(ROOT, "tools", "godot", "Godot_v4.3-stable_win64_console.exe");
const TOOLS_GODOT_EDITOR = join(ROOT, "tools", "godot", "Godot_v4.3-stable_win64.exe");
// 兼容工作区内同级的工具目录（按当前文件位置推导，不写死盘符或用户名）
const LEGACY_GODOT_CONSOLE = resolve(ROOT, "..", "..", "..", "工具", "godot", "Godot_v4.3-stable_win64_console.exe");
const LEGACY_GODOT_EDITOR = resolve(ROOT, "..", "..", "..", "工具", "godot", "Godot_v4.3-stable_win64.exe");

function resolveGodotBin() {
  const env = String(process.env.GODOT_BIN || "").trim();
  if (env) return env;
  if (existsSync(TOOLS_GODOT_CONSOLE)) return TOOLS_GODOT_CONSOLE;
  if (existsSync(LEGACY_GODOT_CONSOLE)) return LEGACY_GODOT_CONSOLE;
  return "";
}

function resolveGodotEditor(bin) {
  const env = String(process.env.GODOT_EDITOR || "").trim();
  if (env) return env;
  if (!bin) {
    if (existsSync(TOOLS_GODOT_EDITOR)) return TOOLS_GODOT_EDITOR;
    return existsSync(LEGACY_GODOT_EDITOR) ? LEGACY_GODOT_EDITOR : "";
  }
  if (bin === TOOLS_GODOT_CONSOLE) return TOOLS_GODOT_EDITOR;
  if (bin === LEGACY_GODOT_CONSOLE) return LEGACY_GODOT_EDITOR;
  return bin.replace(/_console\.exe$/i, ".exe");
}

const GODOT_BIN = resolveGodotBin();
const GODOT_EDITOR = resolveGodotEditor(GODOT_BIN);

/** 素材根：可用 MATERIAL_ROOT 环境变量覆盖；未设置时依次查 tools/素材夹、工作区同级 ppt/素材夹 */
const MATERIAL_TOOLS = join(ROOT, "tools", "素材夹");
const MATERIAL_LEGACY = resolve(ROOT, "..", "..", "..", "ppt", "素材夹");
const MATERIAL_ROOT = resolve(
  process.env.MATERIAL_ROOT ||
    (existsSync(MATERIAL_TOOLS) ? MATERIAL_TOOLS : existsSync(MATERIAL_LEGACY) ? MATERIAL_LEGACY : MATERIAL_TOOLS)
);
const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp"]);
const MATERIAL_MAX_FILES = 500;
const MATERIAL_MAX_DEPTH = 6;
const BRIEF_MAX_BYTES = 200 * 1024;

/** mode → 依次跑的脚本（不许增减步骤） */
const MODES = {
  check: ["validate.js"],
  build: ["validate.js", "compile.js"],
  play: ["validate.js", "compile.js", "verify.js"],
  all: ["validate.js", "compile.js", "verify.js"]
};

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon"
};

// ---------------------------------------------------------------- 基础响应

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  });
  res.end(body);
}

function text(res, code, body, type = "text/plain; charset=utf-8") {
  res.writeHead(code, { "Content-Type": type, "Cache-Control": "no-store" });
  res.end(body);
}

function sendImage(res, abs, code = 200, cacheControl = "no-store", headOnly = false) {
  const ext = extname(abs).toLowerCase();
  let buf;
  try {
    buf = readFileSync(abs);
  } catch (e) {
    return json(res, 500, { error: `读取图片失败：${e.message}` });
  }
  res.writeHead(code, {
    "Content-Type": MIME[ext] || "application/octet-stream",
    "Cache-Control": cacheControl,
    "Content-Length": buf.length
  });
  if (headOnly) return res.end();
  res.end(buf);
}

function readBody(req, limit) {
  return new Promise((resolveBody, reject) => {
    let body = "";
    let done = false;
    req.setEncoding("utf8");
    req.on("data", (c) => {
      if (done) return;
      body += c;
      if (body.length > limit) {
        done = true;
        const e = new Error("请求体过大");
        e.status = 400;
        reject(e);
        req.destroy();
      }
    });
    req.on("end", () => {
      if (done) return;
      done = true;
      resolveBody(body);
    });
    req.on("error", (e) => {
      if (done) return;
      done = true;
      reject(e);
    });
  });
}

async function readJson(req, limit = 8 * 1024 * 1024) {
  const raw = await readBody(req, limit);
  try {
    const v = JSON.parse(raw || "{}");
    if (v === null || typeof v !== "object" || Array.isArray(v)) {
      const e = new Error("body 必须是 JSON 对象");
      e.status = 400;
      throw e;
    }
    return v;
  } catch (e) {
    if (e.status) throw e;
    const err = new Error("body 不是合法 JSON");
    err.status = 400;
    throw err;
  }
}

// ---------------------------------------------------------------- 工程白名单

function listProjectNames() {
  if (!existsSync(PROJECTS_DIR)) return [];
  try {
    return readdirSync(PROJECTS_DIR, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch {
    return [];
  }
}

/** 只接受 projects/ 下真实存在的直接子目录名 */
function whitelistedProject(name) {
  if (typeof name !== "string" || !name) return null;
  if (name.includes("/") || name.includes("\\") || name.includes("\0") || name === "." || name === "..") return null;
  if (isAbsolute(name)) return null;
  return listProjectNames().includes(name) ? name : null;
}

function validateProjectName(raw) {
  if (typeof raw !== "string") return { ok: false, error: "工程名必须是字符串" };
  const name = raw.trim();
  if (!name) return { ok: false, error: "工程名不能为空" };
  if (Array.from(name).length > 30) return { ok: false, error: "工程名最多 30 字" };
  if (name === "." || name === "..") return { ok: false, error: "工程名不能是 . 或 .." };
  if (/[\\/:*?"<>|]/.test(name)) return { ok: false, error: '工程名不能包含 \\ / : * ? " < > |' };
  if (/[\x00-\x1f\x7f]/.test(name)) return { ok: false, error: "工程名不能包含控制字符" };
  if (name.endsWith(".")) return { ok: false, error: "工程名不能以 . 结尾" };
  return { ok: true, name };
}

function projectDirOf(name) {
  return join(PROJECTS_DIR, name);
}

function readJsonSafe(abs) {
  try {
    return { ok: true, value: JSON.parse(readFileSync(abs, "utf8")) };
  } catch (e) {
    return {
      ok: false,
      error: existsSync(abs) ? `JSON 解析失败：${e.message}` : "文件不存在"
    };
  }
}

/** 把工程内 file 素材路径限制在工程目录内，返回路径与 mtime；不存在或越界返回 null */
function assetFileInfo(projectDir, relPath) {
  if (typeof relPath !== "string" || !relPath.trim()) return null;
  const abs = resolve(projectDir, relPath);
  if (!(abs === projectDir || abs.startsWith(projectDir + sep))) return null;
  try {
    const st = statSync(abs);
    if (!st.isFile()) return null;
    return { abs, mtimeMs: st.mtimeMs };
  } catch {
    return null;
  }
}

/** 素材元信息（/api/projects 与 /api/project 共用） */
function collectAssets(name, projectDir, game) {
  const palette = Array.isArray(game?.direction?.palette) ? game.direction.palette : [];
  const list = Array.isArray(game?.assets) ? game.assets : [];
  return list.map((a, i) => {
    const kind = typeof a?.source?.kind === "string" ? a.source.kind : "";
    const specSize = Array.isArray(a?.spec?.size) ? a.spec.size.slice(0, 2) : null;
    const path = typeof a?.source?.path === "string" ? a.source.path : null;
    const fileInfo = kind === "file" ? assetFileInfo(projectDir, path) : null;
    const exists = !!fileInfo;
    const missing = kind === "file" && !exists;
    const todo = kind === "placeholder" || kind === "ai" || missing;
    return {
      id: typeof a?.id === "string" ? a.id : "",
      name: typeof a?.name === "string" ? a.name : "",
      kind,
      path,
      specSize,
      exists,
      missing,
      todo,
      status: kind === "placeholder" ? "placeholder" : kind === "ai" ? "ai" : exists ? "file" : "missing",
      url: exists
        ? `/api/project-asset?project=${encodeURIComponent(name)}&id=${encodeURIComponent(a.id)}&v=${fileInfo.mtimeMs}`
        : null,
      color: palette.length ? palette[i % palette.length] : "#4a5568",
      prompt: typeof a?.source?.prompt === "string" ? a.source.prompt : "",
      desiredFrom: typeof a?.source?.desiredFrom === "string" ? a.source.desiredFrom : ""
    };
  });
}

function projectSummary(name, full = false) {
  const dir = projectDirOf(name);
  const gamePath = join(dir, "game.json");
  const hasGame = existsSync(gamePath) && statSync(gamePath).isFile();
  const briefPath = join(dir, "立项书.md");
  const brief = existsSync(briefPath) ? readFileSync(briefPath, "utf8") : "";

  let game = null;
  let gameRaw = null;
  let gameError = null;
  if (hasGame) {
    const r = readJsonSafe(gamePath);
    if (r.ok && r.value && typeof r.value === "object" && !Array.isArray(r.value)) {
      game = r.value;
      try {
        gameRaw = readFileSync(gamePath, "utf8");
      } catch {
        gameRaw = null;
      }
    } else {
      gameError = r.error || "game.json 不是对象";
    }
  }

  let modifiedMs = 0;
  try {
    modifiedMs = statSync(hasGame ? gamePath : dir).mtimeMs;
  } catch {
    modifiedMs = 0;
  }

  const assets = collectAssets(name, dir, game);
  const todoCount = assets.filter((a) => a.todo).length;
  const scenes = Array.isArray(game?.scenes) ? game.scenes : [];
  const entities = Array.isArray(game?.entities) ? game.entities : [];
  const summary = { scenes: scenes.length, entities: entities.length, assets: assets.length, todo: todoCount };

  const base = {
    name,
    title: typeof game?.meta?.title === "string" && game.meta.title ? game.meta.title : name,
    genre: typeof game?.meta?.genre === "string" ? game.meta.genre : "",
    sceneCount: scenes.length,
    entityCount: entities.length,
    todoCount,
    modifiedAt: modifiedMs ? new Date(modifiedMs).toISOString() : null,
    hasGame,
    summary
  };

  if (!full) return base;

  return {
    ...base,
    brief,
    game,
    gameRaw,
    gameError,
    scenes,
    assets,
    palette: Array.isArray(game?.direction?.palette) ? game.direction.palette : [],
    rev: hasGame ? fileRev(gamePath) : null
  };
}

// ---------------------------------------------------------------- 校验辅助

function hashText(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** game.json 原始字节的 sha256；不存在或读不到返回 null */
function fileRev(abs) {
  try {
    if (!existsSync(abs) || !statSync(abs).isFile()) return null;
    return createHash("sha256").update(readFileSync(abs)).digest("hex");
  } catch {
    return null;
  }
}

const SAVE_CONFLICT_ERROR = "磁盘上的 game.json 已被外部修改（可能是 AI 改的），本次没有写入。";

function conflictBody(currentRev) {
  return { error: SAVE_CONFLICT_ERROR, needReload: true, rev: currentRev };
}

/** baseRev 冲突检查（磁盘无 game.json 时 rev 为 null，也算不一致） */
function staleBaseRev(payload, gamePath) {
  if (payload?.force === true) return { stale: false, rev: null };
  const baseRev = typeof payload?.baseRev === "string" ? payload.baseRev : null;
  if (baseRev === null) return { stale: false, rev: null };
  const currentRev = fileRev(gamePath);
  return { stale: currentRev !== baseRev, rev: currentRev };
}

/** 把文本写到 ROOT/.tmp 下的临时 .json，跑 validate.js；回调 (code, out, err) */
function validateText(text, cb) {
  const tmpDir = join(ROOT, ".tmp");
  const tmpFile = join(tmpDir, `.tmp-validate-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.game.json`);
  const cleanup = () => {
    try {
      rmSync(tmpFile, { force: true });
    } catch {
      // 忽略清理失败
    }
    try {
      rmdirSync(tmpDir);
    } catch {
      // 目录非空或不存在都无所谓
    }
  };
  try {
    mkdirSync(tmpDir, { recursive: true });
    writeFileSync(tmpFile, text, "utf8");
  } catch (e) {
    cleanup();
    return cb(-1, "", `临时文件写入失败：${e.message}`);
  }

  let settled = false;
  let proc;
  const done = (code, out, err) => {
    if (settled) return;
    settled = true;
    cleanup();
    cb(code, out, err);
  };
  try {
    proc = spawn(NODE, [join(ROOT, "src", "validate.js"), tmpFile], {
      cwd: ROOT,
      env: { ...process.env, GODOT_BIN },
      windowsHide: true
    });
  } catch (e) {
    cleanup();
    return cb(-1, "", `校验启动失败：${e.message}`);
  }
  const outChunks = [];
  const errChunks = [];
  proc.stdout.on("data", (c) => outChunks.push(c));
  proc.stderr.on("data", (c) => errChunks.push(c));
  proc.on("error", (e) => done(-1, "", `校验启动失败：${e.message}`));
  proc.on("close", (code) => {
    done(code, Buffer.concat(outChunks).toString("utf8").trim(), Buffer.concat(errChunks).toString("utf8").trim());
  });
}

/** 先临时文件 validate，通过才备份 .bak 并替换目标文件 */
function validateThenWrite(targetAbs, content, cb) {
  let data;
  try {
    data = JSON.parse(content);
  } catch (e) {
    return cb(400, `content 不是合法 JSON：${e.message}`);
  }
  if (data?.schemaVersion !== "0.1.0") {
    return cb(400, `schemaVersion 必须是 0.1.0，实际：${JSON.stringify(data?.schemaVersion)}`);
  }
  validateText(content, (code, out, err) => {
    if (code === -1) return cb(500, err || out || "校验失败");
    if (code !== 0) return cb(400, err || out || `validate.js 退出码 ${code}`);
    try {
      if (existsSync(targetAbs)) copyFileSync(targetAbs, targetAbs + ".bak");
      writeFileSync(targetAbs, content, "utf8");
    } catch (e) {
      return cb(500, `写回失败：${e.message}`);
    }
    cb(0, null);
  });
}

// ---------------------------------------------------------------- 工程接口

function apiProjectsList(res) {
  const names = listProjectNames();
  const projects = names.map((n) => projectSummary(n, false));
  projects.sort((a, b) => a.name.localeCompare(b.name, "zh-Hans-CN"));
  json(res, 200, { projects, root: ROOT, godot: existsSync(GODOT_EDITOR) ? GODOT_EDITOR : existsSync(GODOT_BIN) ? GODOT_BIN : null });
}

async function apiProjectsCreate(req, res) {
  const payload = await readJson(req, 64 * 1024);
  let projectName = null;
  let files = null;
  if (payload && payload.type !== undefined) {
    // 带 type：新建向导。先校验全部参数，再在内存里读模板并生成两个文件，最后才建目录。
    const v = validateCreatePayload(payload);
    if (!v.ok) return json(res, 400, { error: v.error });
    projectName = v.data.name;
    try {
      files = generateProjectFiles(v.data);
    } catch (e) {
      return json(res, 500, { error: e.message });
    }
  } else {
    // 没有 type：保持旧行为，只建一个空工程目录（不写 game.json / 立项书.md）
    const v = validateProjectName(payload?.name);
    if (!v.ok) return json(res, 400, { error: v.error });
    projectName = v.name;
  }
  const dir = projectDirOf(projectName);
  if (existsSync(dir)) return json(res, 409, { error: `工程「${projectName}」已存在，请换一个名字` });
  try {
    mkdirSync(dir, { recursive: true });
    if (files) {
      writeFileSync(join(dir, "game.json"), files.gameJsonText, "utf8");
      writeFileSync(join(dir, "立项书.md"), files.briefText, "utf8");
    }
  } catch (e) {
    // 写文件失败时回滚刚建的目录，不留半成品
    if (files) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // 清理失败不掩盖原始错误
      }
    }
    return json(res, 500, { error: `创建工程失败：${e.message}` });
  }
  json(res, 200, { ok: true, name: projectName, project: projectSummary(projectName, false) });
}

async function apiProjectsDelete(req, res) {
  const payload = await readJson(req, 64 * 1024);
  const name = whitelistedProject(payload?.name);
  if (!name) return json(res, 400, { error: "只能删除 projects/ 下真实存在的工程目录" });
  try {
    rmSync(projectDirOf(name), { recursive: true, force: true });
  } catch (e) {
    return json(res, 500, { error: `删除工程失败：${e.message}` });
  }
  json(res, 200, { ok: true, name });
}

function apiProjectGet(res, url) {
  const name = whitelistedProject(url.searchParams.get("name"));
  if (!name) return json(res, 400, { error: "工程不存在或名称不合法" });
  json(res, 200, projectSummary(name, true));
}

function apiProjectRev(res, url) {
  const name = whitelistedProject(url.searchParams.get("name"));
  if (!name) return json(res, 400, { error: "工程不存在或名称不合法" });
  json(res, 200, { rev: fileRev(join(projectDirOf(name), "game.json")) });
}

async function apiSave(req, res) {
  const payload = await readJson(req, 8 * 1024 * 1024);
  const name = whitelistedProject(payload?.project);
  if (!name) return json(res, 400, { error: "工程不在白名单内，拒绝写入" });
  const content = payload?.text;
  if (typeof content !== "string") return json(res, 400, { error: "text 必须是字符串" });
  const target = join(projectDirOf(name), "game.json");
  const revCheck = staleBaseRev(payload, target);
  if (revCheck.stale) return json(res, 409, conflictBody(revCheck.rev));
  validateThenWrite(target, content, (code, error) => {
    if (code !== 0) return json(res, code || 400, { error });
    json(res, 200, { ok: true, bytes: Buffer.byteLength(content, "utf8"), rev: hashText(content) });
  });
}

async function apiSaveBrief(req, res) {
  const payload = await readJson(req, 8 * 1024 * 1024);
  const name = whitelistedProject(payload?.project);
  if (!name) return json(res, 400, { error: "工程不在白名单内，拒绝写入" });
  const text = payload?.text;
  if (typeof text !== "string") return json(res, 400, { error: "text 必须是字符串" });
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > BRIEF_MAX_BYTES) return json(res, 400, { error: "立项书不能超过 200KB" });
  try {
    writeFileSync(join(projectDirOf(name), "立项书.md"), text, "utf8");
  } catch (e) {
    return json(res, 500, { error: `保存立项书失败：${e.message}` });
  }
  json(res, 200, { ok: true, bytes });
}

async function apiPrompt(req, res) {
  const payload = await readJson(req, 2 * 1024 * 1024);
  const name = whitelistedProject(payload?.project);
  if (!name) return json(res, 400, { error: "工程不在白名单内" });
  const requirement = typeof payload?.requirement === "string" ? payload.requirement.trim() : "";
  if (!requirement) return json(res, 400, { error: "requirement 不能为空" });

  let out;
  try {
    out = buildCopyPrompt({ project: name, requirement, root: ROOT });
  } catch (e) {
    return json(res, 500, { error: `生成失败：${e.message}` });
  }
  json(res, 200, { prompt: out.prompt, bytes: out.bytes, targetPath: out.targetPath });
}

function apiRun(req, res, url) {
  const name = whitelistedProject(url.searchParams.get("project"));
  const mode = url.searchParams.get("mode") || "";
  const steps = MODES[mode];
  if (!name) return json(res, 400, { error: "工程不存在或名称不合法" });
  if (!steps) return json(res, 400, { error: `未知 mode：${mode || "(空)"}` });
  const gameFile = join(projectDirOf(name), "game.json");
  if (!existsSync(gameFile) || !statSync(gameFile).isFile()) {
    return json(res, 400, { error: "这个工程还没有 game.json，先让 AI 生成并保存" });
  }

  const t0 = Date.now();
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    "Connection": "keep-alive",
    "X-Accel-Buffering": "no"
  });
  if (res.flushHeaders) res.flushHeaders();
  if (req.socket && req.socket.setNoDelay) req.socket.setNoDelay(true);

  let closed = false;
  let child = null;
  const send = (event, data) => {
    if (res.writableEnded || closed) return;
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  const finish = (ok, failedAt) => {
    if (res.writableEnded) return;
    send("done", { ok, failedAt: failedAt ?? null, durationMs: Date.now() - t0 });
    res.end();
  };
  res.on("close", () => {
    closed = true;
    if (child) {
      try {
        child.kill();
      } catch {
        // 客户端断开，忽略
      }
    }
  });

  const total = steps.length;
  const env = { ...process.env, GODOT_BIN };
  const runNext = (index) => {
    if (closed) return;
    if (index >= total) return finish(true, null);
    const script = steps[index];
    send("step", { script, index, total });
    let proc;
    try {
      proc = spawn(NODE, [join(ROOT, "src", script), gameFile], { cwd: ROOT, env, windowsHide: true });
    } catch (e) {
      send("out", { script, line: `启动失败：${e.message}` });
      return finish(false, script);
    }
    child = proc;
    let spawnFailed = false;
    const pipeLines = (stream) => {
      let buf = "";
      stream.setEncoding("utf8");
      stream.on("data", (chunk) => {
        buf += chunk;
        let nl;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl).replace(/\r$/, "");
          buf = buf.slice(nl + 1);
          send("out", { script, line });
        }
      });
      stream.on("end", () => {
        if (buf.length > 0) {
          send("out", { script, line: buf.replace(/\r$/, "") });
          buf = "";
        }
      });
    };
    pipeLines(proc.stdout);
    pipeLines(proc.stderr);
    proc.on("error", (e) => {
      if (spawnFailed) return;
      spawnFailed = true;
      child = null;
      send("out", { script, line: `启动失败：${e.message}` });
      finish(false, script);
    });
    proc.on("close", (code) => {
      child = null;
      if (closed || spawnFailed) return;
      if (code !== 0) return finish(false, script);
      runNext(index + 1);
    });
  };
  runNext(0);
}

async function apiOpen(req, res) {
  const payload = await readJson(req, 64 * 1024);
  const name = whitelistedProject(payload?.project);
  if (!name) return json(res, 400, { error: "工程不存在或名称不合法" });
  const what = typeof payload?.what === "string" ? payload.what : "";
  const dir = projectDirOf(name);

  let cmd;
  let args;
  if (what === "folder") {
    cmd = "explorer.exe";
    args = [dir];
  } else if (what === "godot") {
    const gamePath = join(dir, "game.json");
    if (!existsSync(gamePath)) return json(res, 400, { error: "这个工程还没有 game.json，先生成 game.json" });
    const r = readJsonSafe(gamePath);
    const id = r.ok ? r.value?.meta?.id : null;
    if (typeof id !== "string" || !/^[a-z][a-z0-9_]*$/.test(id)) {
      return json(res, 400, { error: "game.json 的 meta.id 不合法，无法定位产物" });
    }
    const proj = join(dir, "dist", id);
    if (!existsSync(proj)) return json(res, 404, { error: `产物目录 projects/${name}/dist/${id} 不存在，请先点「生成」或「生成+试玩」` });
    if (!existsSync(GODOT_EDITOR)) {
      return json(res, 500, {
        error: GODOT_EDITOR
          ? `找不到 Godot 编辑器：${GODOT_EDITOR}`
          : "未找到 Godot 4.3：请把 Godot 放到 tools\\godot\\ 或设置 GODOT_EDITOR"
      });
    }
    cmd = GODOT_EDITOR;
    args = ["--path", proj, "--editor"];
  } else if (what === "play") {
    const gamePath = join(dir, "game.json");
    if (!existsSync(gamePath)) return json(res, 400, { error: "这个工程还没有 game.json，先生成 game.json" });
    const r = readJsonSafe(gamePath);
    const id = r.ok ? r.value?.meta?.id : null;
    if (typeof id !== "string" || !/^[a-z][a-z0-9_]*$/.test(id)) {
      return json(res, 400, { error: "game.json 的 meta.id 不合法，无法定位产物" });
    }
    const proj = join(dir, "dist", id);
    if (!existsSync(join(proj, "project.godot"))) {
      return json(res, 404, { error: `产物目录 projects/${name}/dist/${id} 不存在或不完整，请先在顶栏点「生成」` });
    }
    if (!existsSync(GODOT_EDITOR)) {
      return json(res, 500, {
        error: GODOT_EDITOR
          ? `找不到 Godot：${GODOT_EDITOR}`
          : "未找到 Godot 4.3：请把 Godot 放到 tools\\godot\\ 或设置 GODOT_EDITOR"
      });
    }
    cmd = GODOT_EDITOR;
    args = ["--path", proj];
  } else {
    return json(res, 400, { error: `what 不支持：${what || "(空)"}（只接受 folder / godot / play）` });
  }

  try {
    const proc = spawn(cmd, args, { detached: true, stdio: "ignore", windowsHide: false });
    proc.on("error", () => {});
    proc.unref();
    json(res, 200, { ok: true });
  } catch (e) {
    json(res, 500, { error: e.message });
  }
}

// ---------------------------------------------------------------- 素材夹

function materialFileEntry(abs, relPosix) {
  return {
    path: relPosix,
    name: basename(abs),
    url: `/api/material-file?path=${encodeURIComponent(relPosix)}`
  };
}

function apiMaterials(res) {
  let rootOk = false;
  try {
    rootOk = existsSync(MATERIAL_ROOT) && statSync(MATERIAL_ROOT).isDirectory();
  } catch {
    rootOk = false;
  }
  if (!rootOk) {
    return json(res, 200, { available: false, root: MATERIAL_ROOT, groups: [], total: 0 });
  }

  const groups = [];
  let total = 0;
  let topDirs = [];
  try {
    topDirs = readdirSync(MATERIAL_ROOT, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort((a, b) => a.localeCompare(b, "zh-Hans-CN"));
  } catch {
    topDirs = [];
  }

  for (const top of topDirs) {
    if (total >= MATERIAL_MAX_FILES) break;
    const files = [];
    const walk = (dirAbs, relParts, depth) => {
      if (total >= MATERIAL_MAX_FILES || depth > MATERIAL_MAX_DEPTH) return;
      let ents;
      try {
        ents = readdirSync(dirAbs, { withFileTypes: true });
      } catch {
        return;
      }
      ents.sort((a, b) => a.name.localeCompare(b.name, "zh-Hans-CN"));
      for (const e of ents) {
        if (total >= MATERIAL_MAX_FILES) break;
        if (e.isDirectory()) {
          walk(join(dirAbs, e.name), [...relParts, e.name], depth + 1);
        } else if (e.isFile() && IMAGE_EXTS.has(extname(e.name).toLowerCase())) {
          const abs = join(dirAbs, e.name);
          files.push(materialFileEntry(abs, [...relParts, e.name].join("/")));
          total += 1;
        }
      }
    };
    walk(join(MATERIAL_ROOT, top), [top], 1);
    if (files.length) groups.push({ name: top, files });
  }
  json(res, 200, { available: true, root: MATERIAL_ROOT, groups, total, limited: total >= MATERIAL_MAX_FILES });
}

function apiMaterialFile(res, url) {
  const rel = url.searchParams.get("path");
  if (typeof rel !== "string" || !rel || rel.includes("\0")) return json(res, 400, { error: "path 不合法" });
  const abs = resolve(MATERIAL_ROOT, rel);
  if (!abs.startsWith(MATERIAL_ROOT + sep)) return json(res, 400, { error: "素材路径不在素材根内" });
  const ext = extname(abs).toLowerCase();
  if (!IMAGE_EXTS.has(ext)) return json(res, 400, { error: "只支持 png / jpg / jpeg / webp 图片" });
  try {
    if (!statSync(abs).isFile()) return json(res, 404, { error: "素材文件不存在" });
  } catch {
    return json(res, 404, { error: "素材文件不存在" });
  }
  sendImage(res, abs);
}

function apiProjectAsset(res, url, headOnly = false) {
  const name = whitelistedProject(url.searchParams.get("project"));
  if (!name) return json(res, 400, { error: "工程不存在或名称不合法" });
  const id = url.searchParams.get("id");
  if (typeof id !== "string" || !id) return json(res, 400, { error: "id 不能为空" });
  if (id.includes("/") || id.includes("\\") || id.includes("\0") || id.includes("..")) {
    return json(res, 400, { error: "id 不合法" });
  }
  const assetsDir = join(projectDirOf(name), "assets");
  let fileName = null;
  if (IMAGE_EXTS.has(extname(id).toLowerCase())) {
    fileName = id;
  } else {
    for (const ext of [".png", ".jpg", ".jpeg", ".webp"]) {
      if (existsSync(join(assetsDir, id + ext))) {
        fileName = id + ext;
        break;
      }
    }
  }
  if (!fileName) return json(res, 404, { error: "素材图片不存在" });
  const abs = join(assetsDir, fileName);
  if (basename(abs) !== fileName || !abs.startsWith(assetsDir + sep)) return json(res, 400, { error: "id 不合法" });
  if (!IMAGE_EXTS.has(extname(abs).toLowerCase())) return json(res, 400, { error: "只支持图片" });
  try {
    if (!statSync(abs).isFile()) return json(res, 404, { error: "素材图片不存在" });
  } catch {
    return json(res, 404, { error: "素材图片不存在" });
  }
  sendImage(res, abs, 200, "private, max-age=31536000, immutable", headOnly);
}

/** 读 PNG / JPEG / WebP 的实际像素尺寸；不认识就返回 null（不拦绑定） */
function imageSize(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 24) return null;
  // PNG
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    if (buf.length >= 24) return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
    return null;
  }
  // JPEG
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) {
        i += 1;
        continue;
      }
      let marker = buf[i + 1];
      while (marker === 0xff) {
        i += 1;
        marker = buf[i + 1];
      }
      i += 2;
      if (marker === 0xd8 || marker === 0xd9) continue;
      if (marker >= 0xd0 && marker <= 0xd7) continue;
      if (i + 2 > buf.length) break;
      const len = buf.readUInt16BE(i);
      if (len < 2) break;
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof) {
        if (i + 7 <= buf.length) {
          return { w: buf.readUInt16BE(i + 5), h: buf.readUInt16BE(i + 3) };
        }
        break;
      }
      i += len;
    }
    return null;
  }
  // WebP
  if (buf.length >= 30 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") {
    const chunk = buf.toString("ascii", 12, 16);
    if (chunk === "VP8X" && buf.length >= 30) {
      const w = 1 + buf[24] + (buf[25] << 8) + (buf[26] << 16);
      const h = 1 + buf[27] + (buf[28] << 8) + (buf[29] << 16);
      return { w, h };
    }
    if (chunk === "VP8 " && buf.length >= 30) {
      return { w: buf.readUInt16LE(26) & 0x3fff, h: buf.readUInt16LE(28) & 0x3fff };
    }
    if (chunk === "VP8L" && buf.length >= 25) {
      const b0 = buf[21];
      const b1 = buf[22];
      const b2 = buf[23];
      const b3 = buf[24];
      const w = 1 + (((b1 & 0x3f) << 8) | b0);
      const h = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6));
      return { w, h };
    }
  }
  return null;
}

async function apiAssetBind(req, res) {
  const payload = await readJson(req, 2 * 1024 * 1024);
  const name = whitelistedProject(payload?.project);
  if (!name) return json(res, 400, { error: "工程不在白名单内" });
  const dir = projectDirOf(name);
  const gamePath = join(dir, "game.json");
  if (!existsSync(gamePath)) return json(res, 404, { error: "工程还没有 game.json，无法绑定素材" });
  const revCheck = staleBaseRev(payload, gamePath);
  if (revCheck.stale) return json(res, 409, conflictBody(revCheck.rev));
  const assetId = typeof payload?.assetId === "string" ? payload.assetId : "";
  const materialPath = typeof payload?.materialPath === "string" ? payload.materialPath : "";
  const overwrite = payload?.overwrite === true;
  if (!assetId) return json(res, 400, { error: "assetId 不能为空" });
  if (!materialPath || materialPath.includes("\0")) return json(res, 400, { error: "materialPath 不合法" });

  const matAbs = resolve(MATERIAL_ROOT, materialPath);
  if (!matAbs.startsWith(MATERIAL_ROOT + sep)) return json(res, 400, { error: "素材路径不在素材根内，拒绝访问" });
  const ext = extname(matAbs).toLowerCase();
  if (!IMAGE_EXTS.has(ext)) return json(res, 400, { error: "只能绑定 png / jpg / jpeg / webp 图片" });
  try {
    if (!statSync(matAbs).isFile()) return json(res, 404, { error: "素材文件不存在" });
  } catch {
    return json(res, 404, { error: "素材文件不存在" });
  }

  let raw;
  let game;
  try {
    raw = readFileSync(gamePath, "utf8");
    game = JSON.parse(raw);
  } catch (e) {
    return json(res, 400, { error: `game.json 读取/解析失败：${e.message}` });
  }
  const assets = Array.isArray(game?.assets) ? game.assets : [];
  const asset = assets.find((a) => a?.id === assetId);
  if (!asset) return json(res, 400, { error: `assetId「${assetId}」不在 game.json.assets 中` });

  const assetsDir = join(dir, "assets");
  const destName = `${assetId}${ext}`;
  const destAbs = join(assetsDir, destName);
  if (!destAbs.startsWith(assetsDir + sep)) return json(res, 400, { error: "assetId 不合法" });
  if (existsSync(destAbs) && !overwrite) {
    return json(res, 409, { error: `assets/${destName} 已存在，确认覆盖后重试`, needOverwrite: true });
  }

  let buf;
  try {
    buf = readFileSync(matAbs);
  } catch (e) {
    return json(res, 500, { error: `读取素材失败：${e.message}` });
  }
  const prevBuf = existsSync(destAbs) ? readFileSync(destAbs) : null;
  try {
    mkdirSync(assetsDir, { recursive: true });
    writeFileSync(destAbs, buf);
  } catch (e) {
    return json(res, 500, { error: `复制素材失败：${e.message}` });
  }
  const restoreAsset = () => {
    try {
      if (prevBuf !== null) writeFileSync(destAbs, prevBuf);
      else rmSync(destAbs, { force: true });
    } catch {
      // 回滚失败不掩盖主错误
    }
  };

  const oldSource = asset.source;
  asset.source = { kind: "file", path: `assets/${destName}` };

  const indentMatch = /\n([ \t]+)\S/.exec(raw);
  const pretty = raw.includes("\n");
  const indent = indentMatch ? (indentMatch[1].startsWith("\t") ? "\t" : indentMatch[1].length) : 2;
  const nextRaw = (pretty ? JSON.stringify(game, null, indent) : JSON.stringify(game)) + (raw.endsWith("\n") ? "\n" : "");

  validateThenWrite(gamePath, nextRaw, (code, error) => {
    if (code !== 0) {
      asset.source = oldSource;
      restoreAsset();
      return json(res, code || 400, { error });
    }
    const out = { ok: true, assetId, path: `assets/${destName}`, rev: fileRev(gamePath) || hashText(nextRaw) };
    const [sw, sh] = Array.isArray(asset?.spec?.size) ? asset.spec.size : [];
    const dim = imageSize(buf);
    if (dim && Number.isFinite(sw) && Number.isFinite(sh) && (dim.w !== sw || dim.h !== sh)) {
      out.warning = `图片 ${dim.w}×${dim.h} 与素材规格 ${sw}×${sh} 不一致，Godot 按原图尺寸渲染，建议先裁切缩放`;
    }
    json(res, 200, out);
  });
}

// ---------------------------------------------------------------- 素材本地上传

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

/** 只看文件头：.png / .jpg / .webp，其它一律 null */
function sniffImageExt(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return ".png";
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return ".jpg";
  if (buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") return ".webp";
  return null;
}

async function apiAssetUpload(req, res) {
  const payload = await readJson(req, 16 * 1024 * 1024);
  const name = whitelistedProject(payload?.project);
  if (!name) return json(res, 400, { error: "工程不在白名单内" });
  const dir = projectDirOf(name);
  const gamePath = join(dir, "game.json");
  if (!existsSync(gamePath)) return json(res, 404, { error: "工程还没有 game.json，无法绑定素材" });
  const revCheck = staleBaseRev(payload, gamePath);
  if (revCheck.stale) return json(res, 409, conflictBody(revCheck.rev));
  const assetId = typeof payload?.assetId === "string" ? payload.assetId : "";
  if (!assetId) return json(res, 400, { error: "assetId 不能为空" });
  if (!/^[a-z][a-z0-9_]*$/.test(assetId)) return json(res, 400, { error: "assetId 不合法" });
  const overwrite = payload?.overwrite === true;

  let b64 = typeof payload?.dataBase64 === "string" ? payload.dataBase64.trim() : "";
  if (!b64) return json(res, 400, { error: "没有收到图片数据" });
  const comma = b64.indexOf(",");
  if (/^data:image\//i.test(b64) && comma >= 0) b64 = b64.slice(comma + 1);
  if (!/^[A-Za-z0-9+/=\r\n]+$/.test(b64)) return json(res, 400, { error: "图片数据不是合法 base64" });
  const buf = Buffer.from(b64, "base64");
  if (!buf.length) return json(res, 400, { error: "图片数据为空" });
  if (buf.length > MAX_UPLOAD_BYTES) {
    return json(res, 400, { error: `图片太大（${(buf.length / 1048576).toFixed(1)} MB），上限 10 MB` });
  }
  const ext = sniffImageExt(buf);
  if (!ext) return json(res, 400, { error: "只支持 png / jpg / webp 图片" });

  let raw;
  let game;
  try {
    raw = readFileSync(gamePath, "utf8");
    game = JSON.parse(raw);
  } catch (e) {
    return json(res, 400, { error: `game.json 读取/解析失败：${e.message}` });
  }
  const assets = Array.isArray(game?.assets) ? game.assets : [];
  const asset = assets.find((a) => a?.id === assetId);
  if (!asset) return json(res, 400, { error: `assetId「${assetId}」不在 game.json.assets 中` });

  const assetsDir = join(dir, "assets");
  const destName = `${assetId}${ext}`;
  const destAbs = join(assetsDir, destName);
  if (!destAbs.startsWith(assetsDir + sep)) return json(res, 400, { error: "assetId 不合法" });
  if (existsSync(destAbs) && !overwrite) {
    return json(res, 409, { error: `assets/${destName} 已存在，确认覆盖后重试`, needOverwrite: true });
  }

  const prevBuf = existsSync(destAbs) ? readFileSync(destAbs) : null;
  try {
    mkdirSync(assetsDir, { recursive: true });
    writeFileSync(destAbs, buf);
  } catch (e) {
    return json(res, 500, { error: `写入素材失败：${e.message}` });
  }
  const restoreAsset = () => {
    try {
      if (prevBuf !== null) writeFileSync(destAbs, prevBuf);
      else rmSync(destAbs, { force: true });
    } catch {
      // 回滚失败不掩盖主错误
    }
  };

  const oldSource = asset.source;
  asset.source = { kind: "file", path: `assets/${destName}` };

  const indentMatch = /\n([ \t]+)\S/.exec(raw);
  const pretty = raw.includes("\n");
  const indent = indentMatch ? (indentMatch[1].startsWith("\t") ? "\t" : indentMatch[1].length) : 2;
  const nextRaw = (pretty ? JSON.stringify(game, null, indent) : JSON.stringify(game)) + (raw.endsWith("\n") ? "\n" : "");

  validateThenWrite(gamePath, nextRaw, (code, error) => {
    if (code !== 0) {
      asset.source = oldSource;
      restoreAsset();
      return json(res, code || 400, { error });
    }
    const out = { ok: true, assetId, path: `assets/${destName}`, bytes: buf.length, rev: fileRev(gamePath) || hashText(nextRaw) };
    const [sw, sh] = Array.isArray(asset?.spec?.size) ? asset.spec.size : [];
    const dim = imageSize(buf);
    if (dim && Number.isFinite(sw) && Number.isFinite(sh) && (dim.w !== sw || dim.h !== sh)) {
      out.warning = `图片 ${dim.w}×${dim.h} 与素材规格 ${sw}×${sh} 不一致，Godot 按原图尺寸渲染，建议先裁切缩放`;
    }
    json(res, 200, out);
  });
}

// ---------------------------------------------------------------- 新建素材资产

const NEW_ASSET_ID_RE = /^spr_[a-z0-9_]*$/;
const NEW_ASSET_MAX_BYTES = 5 * 1024 * 1024;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_ONLY_ERROR = "新建素材目前只支持 PNG 图片（jpg/webp 请先转成 PNG）";

async function apiAssetCreate(req, res) {
  const payload = await readJson(req, 12 * 1024 * 1024);
  const name = whitelistedProject(payload?.project);
  if (!name) return json(res, 400, { error: "工程不在白名单内" });
  const dir = projectDirOf(name);
  const gamePath = join(dir, "game.json");
  if (!existsSync(gamePath) || !statSync(gamePath).isFile()) {
    return json(res, 404, { error: "工程还没有 game.json，无法新建素材" });
  }
  const revCheck = staleBaseRev(payload, gamePath);
  if (revCheck.stale) return json(res, 409, conflictBody(revCheck.rev));

  const id = payload?.id;
  if (typeof id !== "string" || id.length > 40 || !NEW_ASSET_ID_RE.test(id)) {
    return json(res, 400, { error: "素材 id 必须以 spr_ 开头，只能用小写字母、数字、下划线" });
  }
  let anchor = "bottom";
  if (payload?.anchor !== undefined && payload?.anchor !== null) {
    if (payload.anchor !== "bottom" && payload.anchor !== "center") {
      return json(res, 400, { error: 'anchor 只接受 "bottom" 或 "center"' });
    }
    anchor = payload.anchor;
  }
  const hasMaterial = typeof payload?.materialPath === "string" && payload.materialPath.length > 0;
  const hasData = typeof payload?.dataBase64 === "string" && payload.dataBase64.trim().length > 0;
  if (hasMaterial === hasData) {
    return json(res, 400, { error: "必须且只能在 materialPath 和 dataBase64 中提供一个图片来源" });
  }

  let buf = null;
  if (hasMaterial) {
    const materialPath = payload.materialPath;
    if (materialPath.includes("\0")) return json(res, 400, { error: "materialPath 不合法" });
    const matAbs = resolve(MATERIAL_ROOT, materialPath);
    if (!matAbs.startsWith(MATERIAL_ROOT + sep)) return json(res, 400, { error: "素材路径不在素材根内，拒绝访问" });
    if (extname(matAbs).toLowerCase() !== ".png") return json(res, 400, { error: PNG_ONLY_ERROR });
    try {
      if (!statSync(matAbs).isFile()) return json(res, 404, { error: "素材文件不存在" });
    } catch {
      return json(res, 404, { error: "素材文件不存在" });
    }
    try {
      buf = readFileSync(matAbs);
    } catch (e) {
      return json(res, 500, { error: `读取素材失败：${e.message}` });
    }
  } else {
    let b64 = payload.dataBase64.trim();
    if (/^data:/i.test(b64)) {
      const comma = b64.indexOf(",");
      if (comma < 0) return json(res, 400, { error: "图片数据不是合法 base64" });
      b64 = b64.slice(comma + 1);
    }
    b64 = b64.replace(/\s+/g, "");
    if (!b64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64) || b64.length % 4 === 1) {
      return json(res, 400, { error: "图片数据不是合法 base64" });
    }
    buf = Buffer.from(b64, "base64");
    if (!buf.length) return json(res, 400, { error: "图片数据为空" });
    if (buf.length > NEW_ASSET_MAX_BYTES) {
      return json(res, 400, { error: `图片太大（${(buf.length / 1048576).toFixed(1)} MB），新建素材上限 5 MB` });
    }
  }

  if (!Buffer.isBuffer(buf) || buf.length < 8 || !buf.subarray(0, 8).equals(PNG_MAGIC)) {
    return json(res, 400, { error: PNG_ONLY_ERROR });
  }
  const dim = imageSize(buf);
  if (!dim || !Number.isFinite(dim.w) || !Number.isFinite(dim.h) || dim.w < 1 || dim.h < 1) {
    return json(res, 400, { error: PNG_ONLY_ERROR });
  }

  let raw;
  let game;
  try {
    raw = readFileSync(gamePath, "utf8");
    game = JSON.parse(raw);
  } catch (e) {
    return json(res, 400, { error: `game.json 读取/解析失败：${e.message}` });
  }
  if (!game || typeof game !== "object" || Array.isArray(game)) {
    return json(res, 400, { error: "game.json 不是对象" });
  }
  const existed = Array.isArray(game.assets) && game.assets.some((a) => a?.id === id);
  if (existed) return json(res, 409, { error: `素材 id「${id}」已存在，换一个` });

  const assetsDir = join(dir, "assets");
  const destName = `${id}.png`;
  const destAbs = join(assetsDir, destName);
  if (!destAbs.startsWith(assetsDir + sep)) return json(res, 400, { error: "素材 id 不合法" });
  if (existsSync(destAbs)) return json(res, 409, { error: `assets/${destName} 已存在，换一个 id` });

  const rollbackAssetFile = () => {
    try {
      rmSync(destAbs, { force: true });
    } catch {
      // 回滚失败不掩盖主错误
    }
  };
  try {
    mkdirSync(assetsDir, { recursive: true });
    writeFileSync(destAbs, buf);
  } catch (e) {
    rollbackAssetFile();
    return json(res, 500, { error: `写入素材失败：${e.message}` });
  }

  const anchorArr = anchor === "center" ? [0.5, 0.5] : [0.5, 1];
  if (!Array.isArray(game.assets)) game.assets = [];
  game.assets.push({
    id,
    kind: "sprite",
    source: { kind: "file", path: `assets/${destName}` },
    spec: {
      size: [dim.w, dim.h],
      anchor: anchorArr,
      transparent: true,
      framesPerRow: 1,
      directions: 1
    }
  });

  const indentMatch = /\n([ \t]+)\S/.exec(raw);
  const pretty = raw.includes("\n");
  const indent = indentMatch ? (indentMatch[1].startsWith("\t") ? "\t" : indentMatch[1].length) : 2;
  const nextRaw = (pretty ? JSON.stringify(game, null, indent) : JSON.stringify(game)) + (raw.endsWith("\n") ? "\n" : "");

  validateThenWrite(gamePath, nextRaw, (code, error) => {
    if (code !== 0) {
      rollbackAssetFile();
      return json(res, code || 400, { error });
    }
    const out = {
      ok: true,
      id,
      rev: fileRev(gamePath) || hashText(nextRaw),
      spec: { size: [dim.w, dim.h], anchor: anchorArr }
    };
    if (dim.w > 1024 || dim.h > 1024) {
      out.warning = `图片 ${dim.w}×${dim.h} 偏大，建议游戏内用 1024 以内的图`;
    }
    json(res, 200, out);
  });
}

// ---------------------------------------------------------------- AI 对话（本机 Qoder CLI / 外部 AI 提示词 / 贴回）

const AGENT_CONFIG_PATH = join(ROOT, "agent.config.json");
const CHAT_INBOX_DIR = join(ROOT, "data", "chat", "inbox");
const CHAT_MAX_MESSAGE_CHARS = 4000;
const CHAT_HISTORY_MAX_CHARS = 4000;
const CHAT_FULLOUT_LIMIT = 200000;
const CHAT_STDERR_TAIL = 2000;
const CHAT_VALIDATE_TIMEOUT_MS = 20000;
const AGENT_PROBE_TTL_MS = 30000;
const CHAT_MODELS_TIMEOUT_MS = 15000;
const MODELS_CACHE_TTL_MS = 300000;
const AGENT_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;
const CUSTOM_CLI_RE = /^[A-Za-z0-9_./\\:-]+$/;
const DEFAULT_AGENT_CONFIG = {
  adapter: "qoder",
  cli: "qodercn",
  args: ["-p", "-o", "stream-json", "--permission-mode", "bypass_permissions", "--no-session-persistence"],
  extraArgs: [],
  env: {},
  model: "",
  timeoutMs: 240000,
  maxHistoryMessages: 12,
  statusTimeoutMs: 8000
};

let chatRun = null;
const chatHistory = new Map();
let agentAvailCache = null;
let agentLoginCache = null;
const modelsCache = new Map();

function normalizeModel(v) {
  if (typeof v !== "string") return { ok: false };
  const s = v.trim();
  if (!s) return { ok: true, value: "" };
  if (!AGENT_MODEL_RE.test(s)) return { ok: false };
  return { ok: true, value: s };
}

function logChatLine(line) {
  console.log(line);
  appendServerLog(line);
}

function loadAgentConfig() {
  const cfg = {
    adapter: "qoder",
    cli: DEFAULT_AGENT_CONFIG.cli,
    args: [...DEFAULT_AGENT_CONFIG.args],
    extraArgs: [],
    env: {},
    model: "",
    timeoutMs: DEFAULT_AGENT_CONFIG.timeoutMs,
    maxHistoryMessages: DEFAULT_AGENT_CONFIG.maxHistoryMessages,
    statusTimeoutMs: DEFAULT_AGENT_CONFIG.statusTimeoutMs
  };
  let raw;
  try {
    raw = readFileSync(AGENT_CONFIG_PATH, "utf8");
  } catch {
    logChatLine("[chat] 警告：agent.config.json 不存在，使用内置默认配置");
    return cfg;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("顶层必须是对象");
  } catch (e) {
    logChatLine(`[chat] 警告：agent.config.json 解析失败（${e.message}），使用内置默认配置`);
    return cfg;
  }
  const bad = [];
  // 适配器预设先给默认值，配置文件里的 cli / args 再覆盖（显式配置优先）
  let presetId = null;
  if (parsed.adapter !== undefined) {
    if (typeof parsed.adapter === "string" && getAdapter(parsed.adapter)) presetId = parsed.adapter.trim();
    else bad.push("adapter");
  }
  if (!presetId && typeof parsed.cli === "string") {
    const hit = AGENT_ADAPTERS.find((a) => a.id !== "custom" && a.cli === parsed.cli.trim());
    if (hit) presetId = hit.id;
  }
  if (!presetId) presetId = "qoder";
  const preset = getAdapter(presetId);
  cfg.adapter = presetId;
  if (preset && preset.id !== "custom") {
    cfg.cli = preset.cli;
    cfg.args = [...preset.args];
  }
  if (parsed.cli !== undefined) {
    if (typeof parsed.cli === "string" && parsed.cli.trim()) cfg.cli = parsed.cli.trim();
    else bad.push("cli");
  }
  if (parsed.args !== undefined) {
    if (Array.isArray(parsed.args) && parsed.args.every((x) => typeof x === "string")) cfg.args = [...parsed.args];
    else bad.push("args");
  }
  if (parsed.extraArgs !== undefined) {
    if (Array.isArray(parsed.extraArgs) && parsed.extraArgs.every((x) => typeof x === "string")) cfg.extraArgs = [...parsed.extraArgs];
    else bad.push("extraArgs");
  }
  if (parsed.env !== undefined) {
    if (parsed.env && typeof parsed.env === "object" && !Array.isArray(parsed.env) && Object.values(parsed.env).every((x) => typeof x === "string")) {
      cfg.env = { ...parsed.env };
    } else bad.push("env");
  }
  if (parsed.model !== undefined) {
    const m = normalizeModel(parsed.model);
    if (m.ok) cfg.model = m.value;
    else bad.push("model");
  }
  if (parsed.timeoutMs !== undefined) {
    if (typeof parsed.timeoutMs === "number" && Number.isFinite(parsed.timeoutMs) && parsed.timeoutMs > 0) cfg.timeoutMs = parsed.timeoutMs;
    else bad.push("timeoutMs");
  }
  if (parsed.maxHistoryMessages !== undefined) {
    if (Number.isInteger(parsed.maxHistoryMessages) && parsed.maxHistoryMessages >= 0) cfg.maxHistoryMessages = parsed.maxHistoryMessages;
    else bad.push("maxHistoryMessages");
  }
  if (parsed.statusTimeoutMs !== undefined) {
    if (typeof parsed.statusTimeoutMs === "number" && Number.isFinite(parsed.statusTimeoutMs) && parsed.statusTimeoutMs > 0) cfg.statusTimeoutMs = parsed.statusTimeoutMs;
    else bad.push("statusTimeoutMs");
  }
  if (bad.length) logChatLine(`[chat] 警告：agent.config.json 字段类型不对（${bad.join("、")}），这些字段用内置默认值`);
  return cfg;
}

function buildAgentEnv(extraEnv) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^QODER_AGENT_SDK/.test(k) || /^QODER_SDK/.test(k)) continue;
    env[k] = v;
  }
  if (extraEnv) {
    for (const [k, v] of Object.entries(extraEnv)) env[k] = v;
  }
  return env;
}

function stripAnsi(s) {
  return String(s == null ? "" : s).replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "");
}

function cleanCliText(s) {
  const t = stripAnsi(s).replace(/\r\n/g, "\n");
  return t
    .split("\n")
    .map((seg) => (seg.indexOf("\r") >= 0 ? seg.slice(seg.lastIndexOf("\r") + 1) : seg))
    .join("\n");
}

function parseAgentLogin(out) {
  if (typeof out !== "string" || !out.trim()) return null;
  const s = stripAnsi(out).replace(/\r\n/g, "\n");
  const trimmed = s.trim();
  if (trimmed.startsWith("{")) {
    try {
      const j = JSON.parse(trimmed);
      if (j && typeof j.logged_in === "boolean") return j.logged_in;
      if (j && /not logged in/i.test(String(j.account || ""))) return false;
      if (j && (j.username || j.email)) return true;
    } catch {
      // 不是 JSON，继续按文本判断
    }
  }
  if (/Not logged in/i.test(s)) return false;
  if (/^\s*Account\s*:\s*\S+/mi.test(s)) return true;
  if (/^\s*Username\s*:\s*\S+/mi.test(s) && /^\s*(Auth Source|Login Method)\s*:/mi.test(s)) return true;
  return null;
}

function probeAgentAvailable(config) {
  const key = config.cli;
  const now = Date.now();
  if (agentAvailCache && agentAvailCache.key === key && now - agentAvailCache.at < AGENT_PROBE_TTL_MS) return agentAvailCache.available;
  let available = false;
  try {
    const r = spawnSync(config.cli, ["--version"], {
      encoding: "utf8",
      timeout: config.statusTimeoutMs,
      windowsHide: true,
      shell: process.platform === "win32",
      env: buildAgentEnv(config.env)
    });
    available = !r.error && r.status === 0;
  } catch {
    available = false;
  }
  agentAvailCache = { key, at: now, available };
  return available;
}

function probeAgentLogin(config) {
  const def = getAdapter(config.adapter);
  const statusArgs = def && Array.isArray(def.statusArgs) ? def.statusArgs : null;
  if (!statusArgs) return null;
  const key = `${config.cli}|${config.statusTimeoutMs}|${JSON.stringify(config.env || {})}|${statusArgs.join(" ")}`;
  const now = Date.now();
  if (agentLoginCache && agentLoginCache.key === key && now - agentLoginCache.at < AGENT_PROBE_TTL_MS) return agentLoginCache.login;
  let login = null;
  try {
    const r = spawnSync(config.cli, statusArgs, {
      encoding: "utf8",
      timeout: config.statusTimeoutMs,
      windowsHide: true,
      shell: process.platform === "win32",
      env: buildAgentEnv(config.env)
    });
    if (!r.error) login = parseAgentLogin(`${r.stdout || ""}\n${r.stderr || ""}`);
  } catch {
    login = null;
  }
  agentLoginCache = { key, at: now, login };
  return login;
}

function chatStatusReason(config, available, login) {
  if (!available) return `本机找不到 ${config.cli}`;
  if (login === false) {
    const def = getAdapter(config.adapter);
    const who = (def && def.loginLabel) || "Qoder";
    return `${who} CLI 未登录：请在终端运行 ${config.cli} login`;
  }
  return "";
}

function agentInfoOf(config) {
  const def = getAdapter(config.adapter) || getAdapter("qoder");
  return { id: config.adapter || "qoder", label: def.label, short: def.short, cli: config.cli };
}

function apiChatStatus(res, url) {
  const name = whitelistedProject(url.searchParams.get("project"));
  if (!name) return json(res, 400, { error: "工程不存在或名称不合法" });
  const config = loadAgentConfig();
  const available = probeAgentAvailable(config);
  const login = available ? probeAgentLogin(config) : null;
  return json(res, 200, {
    ok: true,
    cli: config.cli,
    adapter: agentInfoOf(config),
    available,
    login,
    model: config.model || "",
    busy: !!chatRun,
    busyProject: chatRun ? chatRun.project : null,
    reason: chatStatusReason(config, available, login)
  });
}

function apiChatAgents(res, url) {
  const name = whitelistedProject(url.searchParams.get("project"));
  if (!name) return json(res, 400, { error: "工程不存在或名称不合法" });
  const config = loadAgentConfig();
  const adapters = AGENT_ADAPTERS.map((a) => {
    if (a.id === "custom") {
      return {
        id: a.id,
        label: a.label,
        short: a.short,
        cli: config.cli,
        args: Array.isArray(config.args) ? [...config.args] : [],
        available: probeAgentAvailable(config),
        login: null,
        isCurrent: a.id === config.adapter,
        hint: a.hint
      };
    }
    const probeCfg = { cli: a.cli, adapter: a.id, statusTimeoutMs: config.statusTimeoutMs, env: config.env };
    const available = probeAgentAvailable(probeCfg);
    const login = available ? probeAgentLogin(probeCfg) : null;
    return {
      id: a.id,
      label: a.label,
      short: a.short,
      cli: a.cli,
      available,
      login,
      isCurrent: a.id === config.adapter,
      hint: a.hint
    };
  });
  return json(res, 200, { ok: true, current: config.adapter || "qoder", cli: config.cli, adapters });
}

async function apiChatAgent(req, res) {
  const payload = await readJson(req, 64 * 1024);
  const name = whitelistedProject(payload?.project);
  if (!name) return json(res, 400, { error: "工程不存在或名称不合法" });
  const id = typeof payload?.adapter === "string" ? payload.adapter.trim() : "";
  const def = getAdapter(id);
  if (!def) return json(res, 400, { error: `adapter 只能是 ${adapterIds().join(" / ")}` });
  if (chatRun) return json(res, 409, { error: "AI 正在处理上一条，请稍等" });

  let reqModel = null;
  let hasModel = false;
  if (payload && Object.prototype.hasOwnProperty.call(payload, "model")) {
    if (typeof payload.model !== "string") return json(res, 400, { error: "model 必须是非空字符串或留空" });
    const nm = normalizeModel(payload.model);
    if (!nm.ok) return json(res, 400, { error: "model 不合法：字母或数字开头，只含字母数字 . _ : -，最长 80 字" });
    hasModel = true;
    reqModel = nm.value;
  }
  const hasCustom = !!(payload && Object.prototype.hasOwnProperty.call(payload, "custom"));
  if (def.id !== "custom" && hasCustom) return json(res, 400, { error: "custom 只能和 adapter=custom 一起用" });
  let customCli = "";
  let customArgs = null;
  if (def.id === "custom" && hasCustom) {
    const c = payload.custom;
    if (!c || typeof c !== "object" || Array.isArray(c)) return json(res, 400, { error: "custom.cli 不合法" });
    customCli = typeof c.cli === "string" ? c.cli.trim() : "";
    if (!customCli || customCli.length > 200 || !CUSTOM_CLI_RE.test(customCli)) {
      return json(res, 400, { error: "custom.cli 不合法" });
    }
    if (c.args !== undefined) {
      const okArgs = Array.isArray(c.args) && c.args.length <= 40 && c.args.every((x) => typeof x === "string" && x.length <= 500 && !/["\r\n]/.test(x));
      if (!okArgs) return json(res, 400, { error: "custom.args 不合法：必须是字符串数组，每项不超过 500 字，且不含双引号和换行" });
      customArgs = [...c.args];
    }
  }

  let cur = {};
  try {
    const parsed = JSON.parse(readFileSync(AGENT_CONFIG_PATH, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) cur = parsed;
  } catch {
    cur = {};
  }
  const curModelNorm = normalizeModel(cur.model);
  let nextModel;
  if (hasModel) nextModel = reqModel;
  else if (def.id === cur.adapter && curModelNorm.ok) nextModel = curModelNorm.value;
  else nextModel = "";
  const next = { ...cur, adapter: def.id, model: nextModel };
  if (def.id === "custom") {
    if (hasCustom) {
      next.cli = customCli;
      if (customArgs) next.args = customArgs;
      else if (Array.isArray(cur.args) && cur.args.every((x) => typeof x === "string")) next.args = [...cur.args];
      else next.args = [...DEFAULT_AGENT_CONFIG.args];
    } else {
      if (typeof next.cli !== "string" || !next.cli.trim()) next.cli = DEFAULT_AGENT_CONFIG.cli;
      if (!Array.isArray(next.args) || !next.args.every((x) => typeof x === "string")) next.args = [...DEFAULT_AGENT_CONFIG.args];
    }
  } else {
    next.cli = def.cli;
    next.args = [...def.args];
  }
  try {
    writeFileSync(AGENT_CONFIG_PATH, JSON.stringify(next, null, 2) + "\n", "utf8");
  } catch (e) {
    return json(res, 500, { error: `保存 Agent 配置失败：${e.message}` });
  }
  agentAvailCache = null;
  agentLoginCache = null;
  modelsCache.clear();
  logChatLine(`[chat] project=${name} adapter=${def.id} selected cli=${next.cli} model=${next.model || "-"}`);
  return json(res, 200, { ok: true, adapter: def.id, label: def.label, short: def.short, cli: next.cli, model: next.model });
}

function apiChatModels(res, url) {
  const name = whitelistedProject(url.searchParams.get("project"));
  if (!name) return json(res, 400, { error: "工程不存在或名称不合法" });
  const config = loadAgentConfig();
  const askedRaw = url.searchParams.get("adapter");
  const asked = askedRaw === null ? "" : String(askedRaw).trim();
  const id = asked || config.adapter || "qoder";
  const def = getAdapter(id);
  if (!def) return json(res, 400, { error: `adapter 只能是 ${adapterIds().join(" / ")}` });
  const cli = def.id === config.adapter ? config.cli : def.cli;
  const curModel = def.id === config.adapter ? (config.model || "") : "";
  if (!Array.isArray(def.modelListArgs) || !def.modelListArgs.length) {
    return json(res, 200, {
      ok: true,
      adapter: def.id,
      cli,
      current: curModel,
      models: [],
      source: "none",
      cached: false,
      note: "这个 Agent 没有模型列表，留空使用它自己的默认模型"
    });
  }
  const cacheKey = `${cli}|${def.id}|${def.modelListArgs.join(" ")}`;
  const refresh = url.searchParams.get("refresh") === "1";
  if (!refresh) {
    const hit = modelsCache.get(cacheKey);
    if (hit && Date.now() - hit.at < MODELS_CACHE_TTL_MS) {
      return json(res, 200, {
        ok: true,
        adapter: def.id,
        cli,
        current: curModel,
        models: hit.models.map((m) => ({ ...m })),
        source: "cli",
        cached: true
      });
    }
  }
  const t0 = Date.now();
  let r;
  try {
    r = spawnSync(cli, def.modelListArgs, {
      encoding: "utf8",
      timeout: CHAT_MODELS_TIMEOUT_MS,
      windowsHide: true,
      shell: process.platform === "win32",
      env: buildAgentEnv(config.env)
    });
  } catch (e) {
    r = { error: e };
  }
  const dur = Date.now() - t0;
  const models = [];
  if (r && !r.error && r.status === 0) {
    const seen = new Set();
    const lines = cleanCliText(`${r.stdout || ""}`).split("\n").map((s) => s.trim());
    for (const line of lines) {
      if (!line) continue;
      if (/^MODEL$/i.test(line)) continue;
      if (!AGENT_MODEL_RE.test(line)) continue;
      if (/^auto$/i.test(line)) {
        if (!seen.has("")) {
          seen.add("");
          models.push({ id: "", label: "Auto（默认）" });
        }
        continue;
      }
      if (seen.has(line)) continue;
      seen.add(line);
      models.push({ id: line, label: line });
    }
  }
  if (!models.length) {
    logChatLine(`[chat] models adapter=${def.id} count=0 ok=false dur=${dur}ms`);
    return json(res, 200, {
      ok: true,
      adapter: def.id,
      cli,
      current: curModel,
      models: [],
      source: "none",
      cached: false,
      note: "获取模型列表失败"
    });
  }
  modelsCache.set(cacheKey, { at: Date.now(), models });
  if (modelsCache.size > 32) {
    const oldest = modelsCache.keys().next().value;
    modelsCache.delete(oldest);
  }
  logChatLine(`[chat] models adapter=${def.id} count=${models.length} ok=true dur=${dur}ms`);
  return json(res, 200, {
    ok: true,
    adapter: def.id,
    cli,
    current: curModel,
    models: models.map((m) => ({ ...m })),
    source: "cli",
    cached: false
  });
}

function pushChatHistory(project, role, text, config) {
  const max = config && Number.isInteger(config.maxHistoryMessages)
    ? config.maxHistoryMessages
    : DEFAULT_AGENT_CONFIG.maxHistoryMessages;
  const arr = chatHistory.get(project) || [];
  arr.push({ role, text: String(text == null ? "" : text).slice(0, CHAT_HISTORY_MAX_CHARS) });
  while (arr.length > max) arr.shift();
  if (arr.length) chatHistory.set(project, arr);
  else chatHistory.delete(project);
}

function writeChatInbox(promptText) {
  mkdirSync(CHAT_INBOX_DIR, { recursive: true });
  const d = new Date();
  const stamp = `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}${String(d.getMilliseconds()).padStart(3, "0")}`;
  const rand = Math.random().toString(36).slice(2, 10).padEnd(8, "0");
  const abs = join(CHAT_INBOX_DIR, `${stamp}-${rand}.md`);
  writeFileSync(abs, promptText, "utf8");
  return abs;
}

function summarizeToolInput(input) {
  if (!input || typeof input !== "object") return "";
  const pick = input.file_path || input.path || input.command || input.pattern || input.query || input.url || input.description || "";
  let s = typeof pick === "string" ? pick : JSON.stringify(pick);
  s = s.replace(/\s+/g, " ").trim();
  if (s.length > 120) s = s.slice(0, 117) + "...";
  return s;
}

function killProcessTree(child) {
  if (!child || !child.pid) return;
  if (child.exitCode !== null || child.signalCode !== null) return;
  const pid = child.pid;
  try {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, encoding: "utf8", timeout: 8000 });
    } else {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          // 已退出
        }
      }
    }
  } catch {
    // 忽略杀进程失败
  }
  try {
    child.kill();
  } catch {
    // 已退出
  }
}

function runChatValidate(gameFile, cb) {
  let settled = false;
  const finish = (v) => {
    if (settled) return;
    settled = true;
    cb(v);
  };
  let proc;
  try {
    proc = spawn(NODE, [join(ROOT, "src", "validate.js"), gameFile], {
      cwd: ROOT,
      env: { ...process.env, GODOT_BIN },
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"]
    });
  } catch (e) {
    return finish({ ok: false, output: `validate 启动失败：${e.message}` });
  }
  const outParts = [];
  const errParts = [];
  let total = 0;
  const collect = (arr) => (chunk) => {
    if (total >= 200000) return;
    const s = chunk.toString("utf8");
    total += s.length;
    arr.push(s);
  };
  if (proc.stdout) proc.stdout.on("data", collect(outParts));
  if (proc.stderr) proc.stderr.on("data", collect(errParts));
  const timer = setTimeout(() => {
    killProcessTree(proc);
    finish({ ok: false, output: "validate 超时（20 秒）" });
  }, CHAT_VALIDATE_TIMEOUT_MS);
  proc.on("error", (e) => {
    clearTimeout(timer);
    finish({ ok: false, output: `validate 启动失败：${e.message}` });
  });
  proc.on("close", (code) => {
    clearTimeout(timer);
    const out = cleanCliText(outParts.join("") + (errParts.length ? "\n" + errParts.join("") : "")).trim();
    let output = out;
    if (output.length > 8000) output = output.slice(0, 8000);
    finish({ ok: code === 0 && /PASS/.test(out), output });
  });
}

function buildChatError(config, code, stdoutAll, stderrAll) {
  const def = getAdapter(config.adapter);
  const who = (def && def.loginLabel) || "Qoder";
  const combined = stripAnsi(`${stdoutAll || ""}\n${stderrAll || ""}`);
  if (/Not logged in/i.test(combined)) return `${who} CLI 未登录：请在终端运行 ${config.cli} login`;
  if (/is not recognized as an internal or external command|不是内部或外部命令|command not found/i.test(combined)) {
    return `启动 ${who} CLI 失败：找不到命令 ${config.cli}（确认已安装并在 PATH 中）`;
  }
  let err = cleanCliText(stderrAll || "").trim();
  if (err.length > CHAT_STDERR_TAIL) err = err.slice(-CHAT_STDERR_TAIL);
  if (!err) return `${who} 退出码 ${code}`;
  return err;
}

function runChatPromptMode(req, res, name, message, config) {
  const t0 = Date.now();
  const gameFile = join(projectDirOf(name), "game.json");
  const run = { project: name, child: null, res, startedAt: t0, mode: "prompt", finished: false };
  chatRun = run;
  pushChatHistory(name, "user", message, config);

  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    "Connection": "keep-alive",
    "X-Accel-Buffering": "no"
  });
  if (res.flushHeaders) res.flushHeaders();
  if (req.socket && req.socket.setNoDelay) req.socket.setNoDelay(true);

  let clientClosed = false;
  const send = (event, data) => {
    if (clientClosed || res.writableEnded) return;
    try {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    } catch {
      // 连接已断，忽略
    }
  };
  const finish = () => {
    run.finished = true;
    if (chatRun === run) chatRun = null;
  };
  res.on("close", () => {
    clientClosed = true;
    if (run.finished) return;
    // 客户端提前断开：释放锁、清 chatRun、不 push 助手历史
    finish();
  });

  send("status", { phase: "starting", mode: "prompt" });

  let out;
  try {
    out = buildCopyPrompt({ project: name, requirement: message, root: ROOT });
  } catch (e) {
    const dur = Date.now() - t0;
    const rev = existsSync(gameFile) ? fileRev(gameFile) : null;
    finish();
    logChatLine(`[chat] project=${name} mode=prompt ok=false dur=${dur}ms`);
    send("done", {
      ok: false,
      mode: "prompt",
      exitCode: null,
      durationMs: dur,
      changed: false,
      rev,
      validate: null,
      error: `生成提示词失败：${e && e.message ? e.message : e}`
    });
    try {
      res.end();
    } catch {
      // 已结束
    }
    return;
  }

  send("prompt", { text: out.prompt, bytes: out.bytes, targetPath: out.targetPath });
  pushChatHistory(name, "assistant", `（已生成外部 AI 提示词，${out.bytes} 字节，等待贴回 JSON 结果）`, config);
  const dur = Date.now() - t0;
  const rev = existsSync(gameFile) ? fileRev(gameFile) : null;
  finish();
  logChatLine(`[chat] project=${name} mode=prompt bytes=${out.bytes} ok=true dur=${dur}ms`);
  send("done", {
    ok: true,
    mode: "prompt",
    exitCode: null,
    durationMs: dur,
    changed: false,
    rev,
    validate: null,
    promptBytes: out.bytes
  });
  try {
    res.end();
  } catch {
    // 已结束
  }
}

async function apiChat(req, res) {
  const payload = await readJson(req, 256 * 1024);
  const name = whitelistedProject(payload.project);
  if (!name) return json(res, 400, { error: "工程不存在或名称不合法" });
  if (typeof payload.message !== "string") return json(res, 400, { error: "message 必须是非空字符串" });
  const message = payload.message.trim();
  if (!message) return json(res, 400, { error: "message 不能为空" });
  if (Array.from(message).length > CHAT_MAX_MESSAGE_CHARS) return json(res, 400, { error: "message 太长（最多 4000 字）" });
  if (chatRun) return json(res, 409, { error: "Qoder 正在处理上一条，请稍等" });

  const rawMode = payload.mode;
  if (rawMode !== undefined && rawMode !== "auto" && rawMode !== "local" && rawMode !== "prompt") {
    return json(res, 400, { error: "mode 只能是 auto / local / prompt" });
  }
  const config = loadAgentConfig();
  let mode;
  if (rawMode === "prompt") {
    mode = "prompt";
  } else {
    const available = probeAgentAvailable(config);
    const login = available ? probeAgentLogin(config) : null;
    if (rawMode === "local") {
      if (login === false) return json(res, 409, { error: `Qoder CLI 未登录：请在终端运行 ${config.cli} login` });
      mode = "local";
    } else {
      mode = available && login !== false ? "local" : "prompt";
    }
  }
  if (mode === "prompt") return runChatPromptMode(req, res, name, message, config);

  const t0 = Date.now();
  const projectDir = projectDirOf(name);
  const gameFile = join(projectDir, "game.json");
  const hasGame = existsSync(gameFile) && statSync(gameFile).isFile();
  const revBefore = existsSync(gameFile) ? fileRev(gameFile) : null;
  const historyBefore = (chatHistory.get(name) || []).slice();
  const promptText = buildAgentPrompt({
    project: name,
    root: ROOT,
    gameFile,
    relPath: gameRelPath(name),
    hasGame,
    userMessage: message,
    history: historyBefore
  });

  let inboxAbs;
  try {
    inboxAbs = writeChatInbox(promptText);
  } catch (e) {
    return json(res, 500, { error: `无法写入指令临时文件：${e.message}` });
  }
  const shortPrompt = `请读取并严格执行文件 ${inboxAbs} 中的全部要求。`;

  pushChatHistory(name, "user", message, config);

  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    "Connection": "keep-alive",
    "X-Accel-Buffering": "no"
  });
  if (res.flushHeaders) res.flushHeaders();
  if (req.socket && req.socket.setNoDelay) req.socket.setNoDelay(true);

  const run = {
    project: name,
    child: null,
    res,
    startedAt: t0,
    mode: "local",
    config,
    inboxAbs,
    finished: false,
    timer: null,
    assistantText: "",
    resultText: "",
    emittedDelta: false
  };
  chatRun = run;

  let clientClosed = false;
  const send = (event, data) => {
    if (clientClosed || res.writableEnded) return;
    try {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    } catch {
      // 连接已断，忽略
    }
  };

  const emitDelta = (text) => {
    if (typeof text !== "string" || !text) return;
    run.emittedDelta = true;
    const remaining = CHAT_FULLOUT_LIMIT - run.assistantText.length;
    if (remaining > 0) run.assistantText += text.slice(0, remaining);
    send("delta", { text });
  };

  const finalize = (payload, opts) => {
    opts = opts || {};
    if (run.finished) return;
    run.finished = true;
    if (run.timer) {
      clearTimeout(run.timer);
      run.timer = null;
    }
    try {
      rmSync(run.inboxAbs, { force: true });
    } catch {
      // 临时文件删不掉也不影响结果
    }
    const reply = cleanCliText(run.assistantText).trim() || cleanCliText(run.resultText).trim();
    pushChatHistory(name, "assistant", reply ? reply.slice(0, CHAT_HISTORY_MAX_CHARS) : "(无文字回复)", config);
    if (chatRun === run) chatRun = null;
    if (opts.logLine) logChatLine(opts.logLine);
    else {
      logChatLine(`[chat] project=${name} exit=${payload.exitCode === null || payload.exitCode === undefined ? "null" : payload.exitCode} changed=${payload.changed} dur=${payload.durationMs}ms validate=${payload.validate ? payload.validate.ok : false}`);
    }
    if (!opts.noDone) {
      send("done", payload);
      try {
        res.end();
      } catch {
        // 已结束
      }
    }
  };

  const expandArg = (s) => {
    let out = String(s).split("{prompt}").join(shortPrompt).split("{root}").join(ROOT).split("{projectDir}").join(projectDir);
    // Windows shell:true 时参数只做字符串拼接、不加引号：带空格的参数自行包一层双引号
    if (process.platform === "win32" && /\s/.test(out) && !/^".*"$/.test(out)) out = `"${out}"`;
    return out;
  };
  const rawArgs = [...applyModelArgs(config.args, config.adapter, config.model), ...config.extraArgs];
  let promptInArgs = false;
  const args = rawArgs.map((a) => {
    if (a.includes("{prompt}")) promptInArgs = true;
    return expandArg(a);
  });

  send("status", { phase: "starting", mode: "local" });

  let child;
  try {
    child = spawn(config.cli, args, {
      cwd: ROOT,
      env: buildAgentEnv(config.env),
      windowsHide: true,
      shell: process.platform === "win32",
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"]
    });
  } catch (e) {
    finalize(
      {
        ok: false,
        mode: "local",
        exitCode: null,
        durationMs: Date.now() - t0,
        changed: false,
        rev: revBefore,
        validate: { ok: false, output: "" },
        error: `启动 Qoder CLI 失败：${e.message}（确认已安装并在 PATH 中）`
      },
      { logLine: `[chat] project=${name} spawn-error dur=${Date.now() - t0}ms` }
    );
    return;
  }
  run.child = child;
  send("status", { phase: "running", mode: "local" });

  if (child.stdin) {
    child.stdin.on("error", () => {
      // 子进程提前退出时忽略 EPIPE
    });
    if (!promptInArgs) {
      try {
        child.stdin.write(shortPrompt + "\n");
      } catch {
        // 忽略
      }
    }
    try {
      child.stdin.end();
    } catch {
      // 忽略
    }
  }

  let spawnErrored = false;
  child.on("error", (e) => {
    if (spawnErrored || run.finished) return;
    spawnErrored = true;
    finalize(
      {
        ok: false,
        mode: "local",
        exitCode: null,
        durationMs: Date.now() - t0,
        changed: false,
        rev: revBefore,
        validate: { ok: false, output: "" },
        error: `启动 Qoder CLI 失败：${e.message}（确认已安装并在 PATH 中）`
      },
      { logLine: `[chat] project=${name} spawn-error dur=${Date.now() - t0}ms` }
    );
  });

  const timeoutSec = config.timeoutMs % 1000 === 0 ? String(config.timeoutMs / 1000) : (config.timeoutMs / 1000).toFixed(1);
  run.timer = setTimeout(() => {
    if (run.finished) return;
    killProcessTree(child);
    const revNow = existsSync(gameFile) ? fileRev(gameFile) : null;
    finalize(
      {
        ok: false,
        mode: "local",
        exitCode: null,
        durationMs: Date.now() - t0,
        changed: false,
        rev: revNow,
        validate: { ok: false, output: "" },
        error: `Qoder 超过 ${timeoutSec} 秒没有完成，已中止`
      },
      { logLine: `[chat] project=${name} aborted=timeout dur=${Date.now() - t0}ms` }
    );
  }, config.timeoutMs);

  res.on("close", () => {
    clientClosed = true;
    if (run.finished) return;
    killProcessTree(child);
    finalize(
      {
        ok: false,
        mode: "local",
        exitCode: null,
        durationMs: Date.now() - t0,
        changed: false,
        rev: existsSync(gameFile) ? fileRev(gameFile) : null,
        validate: { ok: false, output: "" },
        error: "已停止"
      },
      { noDone: true, logLine: `[chat] project=${name} aborted=client dur=${Date.now() - t0}ms` }
    );
  });

  const tailLimit = (cur, s, limit) => {
    const next = cur + s;
    return next.length > limit ? next.slice(-limit) : next;
  };
  let outBuf = "";
  let stdoutAll = "";
  let stderrAll = "";

  const emitPlainLine = (raw) => {
    let s = stripAnsi(String(raw == null ? "" : raw)).replace(/\r\n/g, "\n");
    if (s.indexOf("\r") >= 0) s = s.slice(s.lastIndexOf("\r") + 1);
    if (!s) return;
    emitDelta(s + "\n");
  };

  const handleStdoutLine = (rawLine) => {
    const line = String(rawLine == null ? "" : rawLine).replace(/\r+$/g, "");
    if (!line.trim()) return;
    let evt = null;
    if (line.charAt(0) === "{") {
      try {
        const j = JSON.parse(line);
        if (j && typeof j === "object" && typeof j.type === "string") evt = j;
      } catch {
        // 不是 JSON 事件行：按纯文本兜底
      }
    }
    if (!evt) {
      emitPlainLine(line);
      return;
    }
    if (evt.type === "assistant" && evt.message && Array.isArray(evt.message.content)) {
      for (const b of evt.message.content) {
        if (!b || typeof b !== "object") continue;
        if (b.type === "text" && typeof b.text === "string" && b.text) {
          emitDelta(cleanCliText(b.text));
        } else if (b.type === "tool_use") {
          send("tool", { name: typeof b.name === "string" && b.name ? b.name : "tool", detail: summarizeToolInput(b.input) });
        }
      }
      return;
    }
    if (evt.type === "result") {
      if (typeof evt.result === "string") run.resultText = evt.result;
      return;
    }
    // Codex CLI（exec --json）：item.completed / item.started
    if (evt.type === "item.completed" && evt.item && typeof evt.item === "object") {
      if (evt.item.type === "agent_message" && typeof evt.item.text === "string" && evt.item.text) emitDelta(cleanCliText(evt.item.text));
      return;
    }
    if (evt.type === "item.started" && evt.item && typeof evt.item === "object") {
      if (evt.item.type === "command_execution" && typeof evt.item.command === "string") {
        send("tool", { name: "shell", detail: summarizeToolInput({ command: evt.item.command }) });
      }
      return;
    }
    // Gemini CLI（stream-json）：message / assistant
    if (evt.type === "message" && evt.role === "assistant" && typeof evt.content === "string" && evt.content) {
      emitDelta(cleanCliText(evt.content));
      return;
    }
    if (evt.type === "stream_event" && evt.event && evt.event.type === "content_block_delta") {
      const d = evt.event.delta;
      if (d && d.type === "text_delta" && typeof d.text === "string") emitDelta(stripAnsi(d.text));
    }
    // system / user（tool_result 可能很大）等其它事件忽略
  };

  if (child.stdout) {
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdoutAll = tailLimit(stdoutAll, chunk, CHAT_FULLOUT_LIMIT);
      outBuf += chunk;
      let nl;
      while ((nl = outBuf.indexOf("\n")) >= 0) {
        const line = outBuf.slice(0, nl);
        outBuf = outBuf.slice(nl + 1);
        handleStdoutLine(line);
      }
    });
  }
  if (child.stderr) {
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderrAll = tailLimit(stderrAll, chunk, 100000);
    });
  }

  child.on("close", (code) => {
    if (run.finished || spawnErrored) return;
    if (run.child === child) run.child = null;
    if (run.timer) {
      clearTimeout(run.timer);
      run.timer = null;
    }
    if (outBuf.length > 0) {
      const rest = outBuf;
      outBuf = "";
      handleStdoutLine(rest);
    }
    const revAfter = existsSync(gameFile) ? fileRev(gameFile) : null;
    const changed = revAfter !== revBefore;
    const exitCode = typeof code === "number" ? code : null;
    if (!run.emittedDelta && run.resultText) {
      emitDelta(cleanCliText(run.resultText));
    }
    runChatValidate(gameFile, (v) => {
      if (run.finished) return;
      const ok = exitCode === 0;
      const payload = {
        ok,
        mode: "local",
        exitCode,
        durationMs: Date.now() - t0,
        changed,
        rev: revAfter,
        validate: v
      };
      if (!ok) payload.error = buildChatError(config, exitCode, stdoutAll, stderrAll);
      finalize(payload, {
        logLine: `[chat] project=${name} exit=${exitCode === null ? "null" : exitCode} ok=${ok} changed=${changed} dur=${Date.now() - t0}ms validate=${v.ok}`
      });
    });
  });
}

/** 从外部 AI 回复里提取 game.json 对象：整段 → markdown 围栏块 → 首尾大括号 */
function extractGameJson(text) {
  const isPlainObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
  const tryParse = (candidate) => {
    try {
      const obj = JSON.parse(candidate);
      return isPlainObj(obj) ? obj : null;
    } catch {
      return null;
    }
  };
  const s = String(text == null ? "" : text).replace(/^\uFEFF/, "").trim();
  let obj = tryParse(s);
  if (!obj) {
    const fenceRe = /```([\s\S]*?)```/g;
    let m;
    while ((m = fenceRe.exec(s))) {
      let body = m[1].trim();
      body = body.replace(/^(?:json|JSON)[ \t]*(?:\r?\n|[ \t]+)/, "").trim();
      obj = tryParse(body);
      if (obj) break;
    }
  }
  if (!obj) {
    const a = s.indexOf("{");
    const b = s.lastIndexOf("}");
    if (a >= 0 && b > a) obj = tryParse(s.slice(a, b + 1));
  }
  if (!obj) {
    return { ok: false, error: "没在回复里找到合法的 JSON 对象（需要从 { 开始的完整 game.json）" };
  }
  return { ok: true, jsonText: JSON.stringify(obj, null, 2) + "\n" };
}

async function apiChatApply(req, res) {
  const t0 = Date.now();
  const payload = await readJson(req, 8 * 1024 * 1024);
  const name = whitelistedProject(payload?.project);
  if (!name) return json(res, 400, { error: "工程不存在或名称不合法" });
  if (chatRun) return json(res, 409, { error: "AI 正在处理上一条，请稍等" });
  const text = payload?.text;
  if (typeof text !== "string" || !text.trim()) return json(res, 400, { error: "text 必须是非空字符串" });
  const target = join(projectDirOf(name), "game.json");
  const revCheck = staleBaseRev(payload, target);
  if (revCheck.stale) return json(res, 409, conflictBody(revCheck.rev));
  const ex = extractGameJson(text);
  if (!ex.ok) return json(res, 400, { error: ex.error });

  validateThenWrite(target, ex.jsonText, (code, error) => {
    if (code !== 0) return json(res, code || 400, { error });
    const bytes = Buffer.byteLength(ex.jsonText, "utf8");
    const rev = fileRev(target);
    pushChatHistory(name, "assistant", "（外部 AI 返回的 JSON 已通过校验并写回 game.json）", loadAgentConfig());
    logChatLine(`[chat] project=${name} mode=apply ok=true bytes=${bytes} dur=${Date.now() - t0}ms`);
    json(res, 200, { ok: true, bytes, rev });
  });
}

// ---------------------------------------------------------------- 静态文件

function serveStatic(res, pathname) {
  if (pathname === "/") pathname = "/projects.html";
  const abs = normalize(join(PUBLIC_DIR, pathname));
  if (!abs.startsWith(PUBLIC_DIR + sep)) return text(res, 403, "禁止访问");
  if (!existsSync(abs) || !statSync(abs).isFile()) return text(res, 404, "找不到 " + pathname);
  const ext = extname(abs).toLowerCase();
  text(res, 200, readFileSync(abs), MIME[ext] || "application/octet-stream");
}

// ---------------------------------------------------------------- 路由

const server = http.createServer(async (req, res) => {
  let url;
  try {
    url = new URL(req.url, `http://${HOST}:${PORT}`);
  } catch {
    return text(res, 400, "请求地址不合法");
  }

  try {
    if (url.pathname === "/api/shutdown" && req.method === "POST") {
      json(res, 200, { ok: true });
      setTimeout(() => process.exit(0), 100);
      return;
    }
    if (url.pathname === "/api/starters" && req.method === "GET") return json(res, 200, listStarters());
    if (url.pathname === "/api/projects") {
      if (req.method === "GET") return apiProjectsList(res);
      if (req.method === "POST") return await apiProjectsCreate(req, res);
      if (req.method === "DELETE") return await apiProjectsDelete(req, res);
      return json(res, 405, { error: "方法不支持" });
    }
    if (url.pathname === "/api/project" && req.method === "GET") return apiProjectGet(res, url);
    if (url.pathname === "/api/project-rev" && req.method === "GET") return apiProjectRev(res, url);
    if (url.pathname === "/api/save" && req.method === "POST") return await apiSave(req, res);
    if (url.pathname === "/api/save-brief" && req.method === "POST") return await apiSaveBrief(req, res);
    if (url.pathname === "/api/prompt" && req.method === "POST") return await apiPrompt(req, res);
    if (url.pathname === "/api/run" && req.method === "GET") return apiRun(req, res, url);
    if (url.pathname === "/api/open" && req.method === "POST") return await apiOpen(req, res);
    if (url.pathname === "/api/materials" && req.method === "GET") return apiMaterials(res);
    if (url.pathname === "/api/material-file" && req.method === "GET") return apiMaterialFile(res, url);
    if (url.pathname === "/api/asset/bind" && req.method === "POST") return await apiAssetBind(req, res);
    if (url.pathname === "/api/asset/upload" && req.method === "POST") return await apiAssetUpload(req, res);
    if (url.pathname === "/api/asset/create" && req.method === "POST") return await apiAssetCreate(req, res);
    if (url.pathname === "/api/project-asset" && (req.method === "GET" || req.method === "HEAD")) {
      return apiProjectAsset(res, url, req.method === "HEAD");
    }
    if (url.pathname === "/api/chat/status" && req.method === "GET") return apiChatStatus(res, url);
    if (url.pathname === "/api/chat" && req.method === "POST") return await apiChat(req, res);
    if (url.pathname === "/api/chat/apply" && req.method === "POST") return await apiChatApply(req, res);
    if (url.pathname === "/api/chat/agents" && req.method === "GET") return apiChatAgents(res, url);
    if (url.pathname === "/api/chat/models" && req.method === "GET") return apiChatModels(res, url);
    if (url.pathname === "/api/chat/agent" && req.method === "POST") return await apiChatAgent(req, res);
    if (url.pathname.startsWith("/api/")) return json(res, 404, { error: "没有这个接口" });

    if (url.pathname === "/project" && req.method === "GET") return serveStatic(res, "/workspace.html");
    if (req.method === "GET") return serveStatic(res, url.pathname);
    text(res, 405, "方法不支持");
  } catch (e) {
    if (res.writableEnded) return;
    const code = e?.status || 500;
    const msg = code === 400 ? String(e?.message || e) : `服务内部错误：${e?.message || e}`;
    if (!res.headersSent) json(res, code, { error: msg });
    else res.end();
  }
});

server.listen(PORT, HOST, () => {
  initServerLog();
  const log = (line) => {
    console.log(line);
    appendServerLog(line);
  };
  log("");
  log("  game-compiler 游戏工程工作台已启动");
  log(`  http://${HOST}:${PORT}`);
  log(`  工程目录  ${PROJECTS_DIR}`);
  log(`  素材根    ${existsSync(MATERIAL_ROOT) ? MATERIAL_ROOT : MATERIAL_ROOT + "（不存在）"}`);
  log(`  Godot     ${GODOT_BIN ? (existsSync(GODOT_BIN) ? GODOT_BIN : GODOT_BIN + "（不存在）") : "未找到（改 game.json / 生成工程仍可用；试玩需安装 Godot 4.3 并把两个 exe 放到 tools\\godot\\）"}`);
  log("");
  log("  关掉这个窗口即停止服务。");
  log("");
});

server.on("error", (e) => {
  if (e.code === "EADDRINUSE") {
    const msg = `端口 ${PORT} 被占用。换一个：PORT=7799 node src/server.js`;
    console.error(msg);
    appendServerLog(msg);
    process.exit(1);
  }
  appendServerLog(`服务异常：${e && e.stack ? e.stack : e}`);
  throw e;
});
