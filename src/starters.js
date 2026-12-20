#!/usr/bin/env node
/**
 * src/starters.js —— 新建工程向导的单一数据源（类型表、功能表、模板映射、立项书种子）
 *
 * 纯数据 + 纯函数：不碰网络、不读全局；只在本工程内读 examples/starters/*.game.json。
 * 中文功能清单只在这里维护：前端从 GET /api/starters 取，不另抄一份。
 * 模板相对路径只在本文件与服务端使用，不出现在 /api/starters 响应里。
 *
 * 类型映射（不改 schema 的 meta.genre 冻结枚举 action / ui / card）：
 *   platformer → action；visual_novel → ui；action → action；ui → ui；card → card；
 *   custom → 跟随所选基础骨架（默认 action）。
 */

import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** 5 个内置起步类型（顺序即向导卡片顺序；features 为唯一中文清单来源） */
export const STARTER_TYPES = [
  {
    id: "platformer",
    label: "横版闯关",
    template: "examples/starters/platformer.game.json",
    genre: "action",
    desc: "玩家在地图上左右移动、跳过障碍、打敌人（跳跃只是位移近似，当前没有物理重力）",
    features: [
      "玩家左右移动",
      "跳跃与下落（当前用位移动作近似）",
      "攻击敌人",
      "血量与受伤",
      "平台与障碍",
      "收集物",
      "关卡推进",
      "通关/失败结算"
    ]
  },
  {
    id: "visual_novel",
    label: "视觉小说",
    template: "examples/starters/visual-novel.game.json",
    genre: "ui",
    desc: "立绘 + 对话 + 选项推进剧情",
    features: ["逐句对话", "分支选项", "角色立绘显示与切换", "背景与章节切换", "好感度/数值变量", "多结局判定"]
  },
  {
    id: "action",
    label: "动作战斗",
    template: "examples/starters/action.game.json",
    genre: "action",
    desc: "角色移动、攻击、打敌人",
    features: ["玩家移动", "攻击动作（含扇形判定）", "敌人与受击", "血量与受伤", "击退/位移反馈", "胜负结算"]
  },
  {
    id: "ui",
    label: "界面菜单",
    template: "examples/starters/ui.game.json",
    genre: "ui",
    desc: "标题、按钮、弹窗、开关",
    features: ["按钮点击", "弹窗与显隐开关", "页面/场景切换", "文字展示与数值", "返回/关闭"]
  },
  {
    id: "card",
    label: "卡牌对战",
    template: "examples/starters/card.game.json",
    genre: "card",
    desc: "手牌、能量、出牌打敌人",
    features: ["抽牌与手牌", "出牌消耗能量", "卡牌效果（伤害/回复）", "敌人回合/意图", "胜负结算"]
  }
];

/** 自定义类型的配置（/api/starters 的 custom 字段） */
export const CUSTOM_CONFIG = { baseDefault: "action", customTypeMax: 30, customFeaturesMax: 500 };

const BUILTIN_LABELS = STARTER_TYPES.map((t) => t.label).join(" / ");
const BUILTIN_IDS = STARTER_TYPES.map((t) => t.id).join(" / ");

/** 按 id 找内置类型；找不到返回 null */
export function starterTypeOf(id) {
  return STARTER_TYPES.find((t) => t.id === id) || null;
}

/** 给 GET /api/starters 的安全结构：只含展示与校验需要的字段，不含模板路径 */
export function listStarters() {
  return {
    types: STARTER_TYPES.map((t) => ({
      id: t.id,
      label: t.label,
      desc: t.desc,
      genre: t.genre,
      features: t.features.slice()
    })),
    custom: { ...CUSTOM_CONFIG }
  };
}

/** 工程名校验（与 server.js 的 validateProjectName 同一套规则；type 路径走这里） */
function validateName(raw) {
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

/**
 * 校验「带 type 的新建工程」请求体。
 * 返回 { ok: true, data: { name, type, baseType, features, customType, customFeatures } }
 * 或 { ok: false, error: "<中文错误>" }。
 */
export function validateCreatePayload(payload) {
  const p = payload && typeof payload === "object" && !Array.isArray(payload) ? payload : {};

  const n = validateName(p.name);
  if (!n.ok) return { ok: false, error: n.error };
  const name = n.name;

  const typeId = p.type;
  if (typeof typeId !== "string" || (typeId !== "custom" && !starterTypeOf(typeId))) {
    return { ok: false, error: `游戏类型不合法（可选：${BUILTIN_IDS} / custom）` };
  }

  const rawFeatures = p.features === undefined ? [] : p.features;
  if (!Array.isArray(rawFeatures)) return { ok: false, error: "features 必须是数组" };
  if (rawFeatures.length > 20) return { ok: false, error: "features 最多 20 项" };

  if (typeId !== "custom") {
    const t = starterTypeOf(typeId);
    const picked = [];
    for (const raw of rawFeatures) {
      if (typeof raw !== "string") return { ok: false, error: "features 的每一项都必须是字符串" };
      const f = raw.trim();
      if (!t.features.includes(f)) {
        return { ok: false, error: `「${t.label}」没有这个功能项：${f ? f.slice(0, 40) : "（空）"}` };
      }
      if (!picked.includes(f)) picked.push(f);
    }
    return { ok: true, data: { name, type: typeId, baseType: typeId, features: picked, customType: "", customFeatures: "" } };
  }

  if (rawFeatures.length > 0) {
    return { ok: false, error: "自定义类型的功能请写在 customFeatures 里，features 必须为空数组" };
  }

  const rawBase = p.baseType === undefined || p.baseType === null ? CUSTOM_CONFIG.baseDefault : p.baseType;
  if (typeof rawBase !== "string" || !starterTypeOf(rawBase)) {
    return { ok: false, error: `自定义类型的基础骨架不合法（可选：${BUILTIN_IDS}）` };
  }
  const baseType = rawBase;

  const rawCustomType = p.customType === undefined || p.customType === null ? "" : p.customType;
  if (typeof rawCustomType !== "string") return { ok: false, error: "customType 必须是字符串" };
  if (/[\x00-\x1f\x7f]/.test(rawCustomType)) return { ok: false, error: "自定义类型名不能包含换行或控制字符" };
  const customType = rawCustomType.trim();
  if (Array.from(customType).length > CUSTOM_CONFIG.customTypeMax) {
    return { ok: false, error: `自定义类型名最多 ${CUSTOM_CONFIG.customTypeMax} 字` };
  }

  const rawCustomFeatures = p.customFeatures === undefined || p.customFeatures === null ? "" : p.customFeatures;
  if (typeof rawCustomFeatures !== "string") return { ok: false, error: "customFeatures 必须是字符串" };
  if (/[\x00-\x09\x0b-\x1f\x7f]/.test(rawCustomFeatures)) {
    return { ok: false, error: "自定义功能清单只能换行，不能包含其他控制字符" };
  }
  const customFeatures = rawCustomFeatures.trim();
  if (Array.from(customFeatures).length > CUSTOM_CONFIG.customFeaturesMax) {
    return { ok: false, error: `自定义功能清单最多 ${CUSTOM_CONFIG.customFeaturesMax} 字` };
  }

  return { ok: true, data: { name, type: "custom", baseType, features: [], customType, customFeatures } };
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

/** 立项书.md 种子（格式见立项书 §4.3） */
export function buildBrief(input = {}) {
  const { name, type, baseType, features, customType, customFeatures } = input;
  const isCustom = type === "custom";
  const base = starterTypeOf(isCustom ? baseType || CUSTOM_CONFIG.baseDefault : type) || starterTypeOf(baseType) || STARTER_TYPES[0];
  const picked = Array.isArray(features) ? features : [];
  const d = new Date();
  const date = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  const customName = String(customType || "").trim() || "自定义类型";
  const displayName = isCustom ? `自定义 · ${customName}` : base.label;

  const lines = [];
  lines.push(`# ${name}`);
  lines.push("");
  if (isCustom) {
    lines.push(`- 游戏类型：${displayName}`);
  } else {
    lines.push(`- 游戏类型：${displayName}（${BUILTIN_LABELS}）`);
  }
  lines.push(`- 基础骨架：${base.label}（meta.genre = ${base.genre}；game.json 已有可运行的起步示例）`);
  lines.push(`- 创建时间：${date}`);
  lines.push("");
  lines.push("## 我要做的游戏");
  lines.push("（在这里用一两句话写：主角是谁、要做什么、怎样算赢。）");
  lines.push("");
  lines.push("## 功能清单");
  if (isCustom) {
    const items = String(customFeatures || "")
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (items.length) {
      for (const it of items) lines.push(`- [x] ${it}`);
    } else {
      lines.push("- [ ] （未填写）");
    }
  } else {
    for (const f of base.features) {
      lines.push(`${picked.includes(f) ? "- [x]" : "- [ ]"} ${f}`);
    }
  }
  lines.push("");
  lines.push("## 给 AI 的说明");
  lines.push("- 先读 AGENTS.md，在当前 game.json 的基础上继续修改，只输出完整 game.json。");
  lines.push("- 当前引擎没有物理重力、存档、音频；「跳跃与下落」「平台与障碍」等需要靠位移动作和碰撞区域近似，做不到的请在回复里直接说明。");
  if (!isCustom && base.id === "platformer") {
    lines.push("- 「横版闯关」类骨架只是起点（玩家可向右移动、跳过一段），不是完整物理平台游戏。");
  } else {
    lines.push(`- 「${displayName}」类骨架只是起点，不是完整游戏；功能清单是需求，做不到的请在回复里直接说明。`);
  }
  return lines.join("\n") + "\n";
}

/** 模板里出现过的全部 id（meta.id / 素材 / 实体 / 动作 / 区域 / 规则 / 场景 / 测试） */
function collectIds(obj) {
  const ids = new Set();
  if (obj && obj.meta && typeof obj.meta.id === "string") ids.add(obj.meta.id);
  for (const key of ["assets", "entities", "actions", "areas", "rules", "scenes", "tests"]) {
    const arr = Array.isArray(obj?.[key]) ? obj[key] : [];
    for (const item of arr) {
      if (item && typeof item.id === "string") ids.add(item.id);
    }
  }
  return ids;
}

function newProjectId(used) {
  for (let i = 0; i < 1000; i++) {
    const id = "g_" + randomBytes(3).toString("hex");
    if (!used.has(id)) return id;
  }
  throw new Error("生成工程 id 失败");
}

/**
 * 读对应起步模板 → 替换 meta.id（g_ + 6 位小写十六进制，不与模板内任何 id 冲突）与 meta.title（= 工程名）
 * → 返回 { gameJsonText, briefText }。模板缺失或解析失败时抛「起步模板缺失：<type>」。
 */
export function generateProjectFiles(input = {}) {
  const templateType = input.type === "custom" ? input.baseType || CUSTOM_CONFIG.baseDefault : input.type;
  const tpl = starterTypeOf(templateType);
  if (!tpl) throw new Error(`起步模板缺失：${templateType}`);
  let obj = null;
  try {
    obj = JSON.parse(readFileSync(join(ROOT, tpl.template), "utf8"));
  } catch {
    obj = null;
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj) || !obj.meta || typeof obj.meta !== "object" || Array.isArray(obj.meta)) {
    throw new Error(`起步模板缺失：${templateType}`);
  }
  obj.meta.id = newProjectId(collectIds(obj));
  obj.meta.title = input.name;
  return {
    gameJsonText: JSON.stringify(obj, null, 2) + "\n",
    briefText: buildBrief(input)
  };
}
