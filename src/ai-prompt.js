#!/usr/bin/env node
/**
 * src/ai-prompt.js —— 生成给 AI 的提示词
 *
 * 用法：node src/ai-prompt.js "<用户需求>" [--genre action|ui|card] [--example <示例文件或编号>]
 * 也可以在代码里 import { buildPrompt, pickExample } 使用。
 *
 * 提示词必须包含五样（立项书 Step 6）：
 * 1. 角色说明：只许输出 game.json，不许输出代码
 * 2. 完整格式规范：以工程根目录的 AGENTS.md 为唯一来源，运行时读取并嵌入（不在此处手抄）
 * 3. 用户需求（参数化传入）
 * 4. 最相关的一个示例作 few-shot
 * 5. 硬性要求：只输出 JSON、不加注释、至少一条 tests
 *
 * 主链路不带图：这里只产出文字提示词。
 */

import { readFileSync, existsSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const EXAMPLES_DIR = join(ROOT, "examples");
const AGENTS_FILE = join(ROOT, "AGENTS.md");

const AGENT_HISTORY_PROMPT_CHARS = 1000;

/** 工程 game.json 相对工程根的路径（提示词、面板、校验共用一份） */
export function gameRelPath(project) {
  return `projects/${project}/game.json`;
}

/** 校验命令（提示词里写给外部 AI / 本机 Qoder 的同一份命令） */
export function validateCommand(project) {
  return `node src/validate.js ${gameRelPath(project)}`;
}

/** 严禁修改的范围（文案骨架） */
export const FORBIDDEN_WRITES = "`src/`、`schema/`、`targets/`、`examples/`、`AGENTS.md`、启动脚本、其他工程";

/** 格式规范的唯一来源：运行时读取 AGENTS.md，保证说明与校验规则只有一份 */
function readAgentsDoc() {
  try {
    return readFileSync(AGENTS_FILE, "utf8").trim();
  } catch (e) {
    throw new Error(`读不到格式说明书 ${AGENTS_FILE}：${e.message}`);
  }
}

/** 三个示例与品类的对应关系；keywords 按中文/英文关键词给需求打相关性分 */
const EXAMPLES = [
  {
    file: "01-ui-menu.game.json",
    genre: "ui",
    keywords: ["菜单", "界面", "按钮", "主菜单", "开始游戏", "标题", "弹窗", "面板", "开关", "ui", "menu", "button", "label", "视觉小说", "对话", "剧情", "选项", "立绘", "结局", "章节", "旁白"]
  },
  {
    file: "02-attack.game.json",
    genre: "action",
    keywords: ["攻击", "战斗", "敌人", "玩家", "角色", "横版", "动作", "三段", "扇形", "命中", "掉血", "血量", "挥", "砍", "action", "attack", "enemy"]
  },
  {
    file: "03-card-battle.game.json",
    genre: "card",
    keywords: ["卡牌", "手牌", "出牌", "能量", "牌", "抽牌", "对局", "card", "hand", "energy"]
  }
];

const DEFAULT_FILE = "02-attack.game.json";

/**
 * 按需求文本（或显式 genre / example）选最相关的一个示例。
 * @returns {{ file: string, content: string, reason: string }}
 */
export function pickExample(requirement = "", { example = null, genre = null } = {}) {
  const files = readdirSync(EXAMPLES_DIR).filter((f) => f.endsWith(".game.json"));

  let chosen = null;
  let reason = "";

  if (example) {
    const direct = existsSync(example) ? example : join(EXAMPLES_DIR, example);
    const found = files.find((f) => f === example || f.includes(example));
    let path = null;
    if (existsSync(direct)) path = direct;
    else if (found) path = join(EXAMPLES_DIR, found);
    if (!path) throw new Error(`找不到示例 ${example}（可选：${files.join("、")}）`);
    return { file: path, content: readFileSync(path, "utf8"), reason: `显式指定示例 ${example}` };
  }

  if (genre) {
    const hit = EXAMPLES.find((e) => e.genre === genre && files.includes(e.file));
    if (!hit) throw new Error(`genre 只能是 action / ui / card，收到 ${genre}`);
    chosen = hit;
    reason = `按 genre=${genre} 选示例`;
  } else {
    const text = String(requirement).toLowerCase();
    let best = null;
    let bestScore = 0;
    for (const ex of EXAMPLES) {
      if (!files.includes(ex.file)) continue;
      let score = 0;
      for (const kw of ex.keywords) {
        if (text.includes(kw.toLowerCase())) score += 1;
      }
      if (score > bestScore) {
        best = ex;
        bestScore = score;
      }
    }
    if (best) {
      chosen = best;
      reason = `按需求关键词匹配（得分 ${bestScore}）`;
    } else {
      chosen = EXAMPLES.find((e) => e.file === DEFAULT_FILE) || { file: files[0] };
      reason = "需求没有命中关键词，用最完整的默认示例";
    }
  }

  const path = join(EXAMPLES_DIR, chosen.file);
  return { file: path, content: readFileSync(path, "utf8"), reason };
}

/** 生成完整提示词 */
export function buildPrompt(requirement, { example = null, genre = null } = {}) {
  if (typeof requirement !== "string" || !requirement.trim()) {
    throw new Error("缺少用户需求：请传入非空字符串");
  }
  const req = requirement.trim();
  const ex = pickExample(req, { example, genre });
  const spec = readAgentsDoc();

  return `你是游戏实现者。你的唯一任务是把用户需求写成一个严格合法的 game.json 设计文件。
你只许输出 game.json，禁止输出任何代码（GDScript、JavaScript、HTML 等一律不要）。

## 用户需求
${req}

## 硬性要求
1. 只输出一个 JSON 对象：从 "{" 开始到 "}" 结束。不要 markdown 代码块标记，不要任何解释文字。
2. 禁止注释，禁止尾随逗号。
3. 必须逐字段遵守下面的格式规范，schemaVersion 固定为 "0.1.0"；规范之外的字段一律不许出现。
4. 必须至少包含 1 条 tests，且至少有一条断言真实的状态变化（禁止 alpha eq 1 这类永远成立的断言）。
5. 所有引用（素材、实体、区域、动作、场景、变量、父级）都必须存在；id 全局唯一且匹配 ^[a-z][a-z0-9_]*$。
6. 位置只能用 layout 的 anchor + offset + size 表达，禁止绝对像素坐标。
7. 只输出 JSON 本身：不要复述需求，不要输出修改说明。

## 格式规范（唯一来源：工程根目录 AGENTS.md 全文）
${spec}

## 参考示例（few-shot；只参考结构写法，不要照抄示例里的内容，按用户需求设计新的 id、实体、规则与测试）
<<<示例开始
${ex.content.trim()}
示例结束>>>`;
}

/**
 * 给外部 AI 的复制提示词：buildPrompt + 「## 输出位置」段。
 * 面板「生成提示词」与 POST /api/prompt 都走这里，保证两边逐字节相同。
 * @returns {{ prompt: string, bytes: number, targetPath: string }}
 */
export function buildCopyPrompt({ project, requirement, root } = {}) {
  const base = buildPrompt(requirement).replace(/\r?\n$/, "");
  const rel = gameRelPath(project);
  const targetPath = join(root, rel);
  const cmd = validateCommand(project).replace(rel, `"${rel}"`);
  const footer = [
    "## 输出位置",
    `工作区工程：${project}`,
    `目标文件：${targetPath}`,
    "请直接输出完整的 game.json（纯 JSON，不要 markdown 围栏）。",
    `写回工作台后会自动运行校验：cd ${root} && ${cmd}`
  ].join("\n");
  const prompt = `${base}\n\n${footer}`.replace(/\r?\n$/, "");
  return { prompt, bytes: Buffer.byteLength(prompt, "utf8"), targetPath };
}

/**
 * 给本机 Qoder CLI 的施工提示词（原 server.js buildChatPrompt 搬迁，输出逐字节不变）。
 */
export function buildAgentPrompt({ project, root, gameFile, relPath, hasGame, userMessage, history } = {}) {
  const rel = relPath || gameRelPath(project);
  const lines = [];
  lines.push("你是 game-compiler 的施工 AI，由工作台面板对话调用。工作目录是 `game-compiler/` 根目录（绝对路径：" + root + "）。**先读 `AGENTS.md`，严格遵守其中的规则。**");
  lines.push("");
  lines.push("## 工程信息");
  lines.push("工程名：" + project);
  lines.push("game.json 路径：" + rel);
  lines.push("game.json 绝对路径：" + gameFile);
  lines.push("当前：" + (hasGame ? "已有 game.json" : "还没有 game.json"));
  lines.push("");
  lines.push("## 用户这轮的要求");
  lines.push(userMessage);
  lines.push("");
  if (history && history.length) {
    lines.push("## 之前的对话（仅供参考）");
    for (const m of history) {
      const text = String(m.text == null ? "" : m.text).slice(0, AGENT_HISTORY_PROMPT_CHARS);
      lines.push((m.role === "user" ? "用户：" : "助手：") + text);
      lines.push("");
    }
  }
  lines.push("## 你必须遵守");
  lines.push("- 只准修改 `" + rel + "`；需要贴图时只准在 `projects/" + project + "/assets/` 下新建/替换 **PNG**，并在 `assets[]` 里登记对应素材。");
  lines.push("- **严禁**修改 " + FORBIDDEN_WRITES + "的任何文件。");
  lines.push("- 如果用户的要求必须扩展 IR（新字段/新组件/新行为）才能实现：**不要擅自改代码或 schema**，直接在回复里说明「这需要扩 IR：<缺什么>」。");
  lines.push("- 改完必须运行 `" + validateCommand(project) + "`（在 game-compiler 根目录下）；不通过就照错误改，最多重试 3 次；最终必须让 validate 通过（除非判断要求本身做不到）。");
  lines.push("- 不要运行 `compile.js` / `verify.js` / Godot（面板上有按钮），不要写 `dist/`。");
  lines.push("- 如果工程还没有 `game.json`：按 `schema/game.schema.json` 与 `AGENTS.md` 新建一份能通过 validate 的最小 `game.json`，再实现要求。");
  lines.push("- 最后用中文简短汇报：改了哪些实体/场景/字段、为什么、有没有做不到或需要扩 IR 的地方；**不要贴整份 JSON**。");
  lines.push("");
  lines.push("完成后直接退出，不要再调用任何工具。");
  lines.push("");
  return lines.join("\n");
}

/* ------------------------------------------------------------------ *
 * 命令行：打印提示词（P0 复制粘贴用）
 * ------------------------------------------------------------------ */

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  const argv = process.argv.slice(2);
  let genre = null;
  let example = null;
  const words = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--genre") genre = argv[++i] ?? null;
    else if (a === "--example") example = argv[++i] ?? null;
    else if (a === "--help" || a === "-h") {
      console.log('用法：node src/ai-prompt.js "<用户需求>" [--genre action|ui|card] [--example <示例>]');
      process.exit(0);
    } else if (a.startsWith("--")) {
      console.error(`未知参数 ${a}`);
      process.exit(2);
    } else words.push(a);
  }
  const requirement = words.join(" ").trim();
  if (!requirement) {
    console.error('用法：node src/ai-prompt.js "<用户需求>" [--genre action|ui|card] [--example <示例>]');
    process.exit(2);
  }
  try {
    process.stdout.write(buildPrompt(requirement, { genre, example }) + "\n");
  } catch (e) {
    console.error(`[错误] ${e.message}`);
    process.exit(1);
  }
}
