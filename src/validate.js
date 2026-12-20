#!/usr/bin/env node
/**
 * src/validate.js —— 双层校验器
 *
 * 第一层 结构校验：ajv 按 schema/game.schema.json 检查形状、必填、枚举、数值范围。
 * 第二层 语义校验：自己写，检查引用是否存在、时序是否首尾相接、几何是否合法、
 *                 变量是否声明、断言目标是否带前缀……这是这个工具真正的价值。
 *
 * 用法：node src/validate.js <game.json> [<game.json> ...]
 * 退出码：全部通过 0，有错误 1。
 */

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const Ajv2020 = require("ajv/dist/2020");
const addFormats = require("ajv-formats");

const schema = JSON.parse(
  readFileSync(new URL("../schema/game.schema.json", import.meta.url), "utf8")
);

// 参数照抄立项书第 6 节 Step 2（Ajv2020 + strict + strictRequired:false + allowUnionTypes:true）。
// 只多一个 verbose:true：它不改变任何校验结果，只是让每个错误多带 schema / parentSchema 两个字段。
// 必须开的原因：ajv 对 $ref 里的定义报的是「相对那个定义根」的 schemaPath（例如 #/allOf/4/then/not），
// 靠路径反查不出是哪种 type 下出的错；有了 parentSchema 才能把 must NOT be valid 翻成人话。
const ajv = new Ajv2020({
  allErrors: true,
  strict: true,
  strictRequired: false,
  allowUnionTypes: true,
  verbose: true
});
addFormats(ajv);
const validateSchema = ajv.compile(schema);

/* ------------------------------------------------------------------ *
 * 常量：P0 的白名单。改这里等于改格式，必须同时改 schema。
 * ------------------------------------------------------------------ */

const DO_TYPES = ["damage", "shake", "setVar", "playAction", "say", "goto", "setVisible", "reparent"];
const ASSERT_ENTITY_PROPS = ["hp", "speed", "visible", "z", "offsetX", "offsetY", "alpha", "frame"];
const PRESSABLE_KINDS = ["button", "card"];
const SPEC_FIELDS = ["size", "anchor", "transparent", "framesPerRow", "directions"];
const AI_FIELDS = ["prompt", "model", "seed", "version"];
const ID_PATTERN_TEXT = "只能是小写字母开头，后面只含小写字母、数字、下划线（不许连字符）";
const PATTERN_TEXT = {
  "^[a-z][a-z0-9_]*$": ID_PATTERN_TEXT,
  "^#[0-9a-fA-F]{6}$": "必须是 6 位十六进制颜色，例如 #12121f",
  "^\\$[a-z][a-z0-9_]*$": "必须写成 $名字，例如 $target"
};
const DESIRED_FROM_TEXT = { ai: "期望 AI 生成", web: "期望 网上找", manual: "期望 手工制作" };
const EPS = 1e-9;

/* ------------------------------------------------------------------ *
 * 小工具
 * ------------------------------------------------------------------ */

const q = (v) => JSON.stringify(v);

function describeType(v) {
  if (v === null) return "null";
  if (Array.isArray(v)) return "数组";
  return typeof v;
}

/** 解析 JSON Pointer（实例指针用；schema 指针只在解 $ref 时用） */
function resolvePointer(root, pointer) {
  if (!pointer || pointer === "#" || pointer === "/") return root;
  const segs = String(pointer).replace(/^#\/?/, "").split("/").filter(Boolean);
  let node = root;
  for (const seg of segs) {
    if (node == null || typeof node !== "object") return undefined;
    const key = seg.replace(/~1/g, "/").replace(/~0/g, "~");
    node = Array.isArray(node) ? node[Number(key)] : node[key];
  }
  return node;
}

const deref = (node) => (node && node.$ref ? resolvePointer(schema, node.$ref) : node);

/** 严格解析 JSON Pointer（RFC 6901）；不合法返回 null */
function parseJsonPointer(pointer) {
  if (typeof pointer !== "string" || !pointer.startsWith("/")) return null;
  const tokens = [];
  for (const raw of pointer.split("/").slice(1)) {
    if (/~(?![01])/.test(raw)) return null;
    tokens.push(raw.replace(/~1/g, "/").replace(/~0/g, "~"));
  }
  return tokens;
}

/** 按 JSON Pointer 找真实存在的字段；指向 provenance 自身/内部或不存在都算失败 */
function resolveExistingPointer(root, pointer) {
  const tokens = parseJsonPointer(pointer);
  if (!tokens) return { ok: false, reason: "syntax" };
  if (tokens.length === 0) return { ok: false, reason: "root" };
  if (tokens[0] === "provenance") return { ok: false, reason: "provenance" };
  let node = root;
  for (const tok of tokens) {
    if (node === null || typeof node !== "object") return { ok: false, reason: "missing" };
    if (Array.isArray(node)) {
      if (!/^(0|[1-9]\d*)$/.test(tok)) return { ok: false, reason: "missing" };
      const idx = Number(tok);
      if (idx >= node.length) return { ok: false, reason: "missing" };
      node = node[idx];
    } else {
      if (!Object.prototype.hasOwnProperty.call(node, tok)) return { ok: false, reason: "missing" };
      node = node[tok];
    }
  }
  return { ok: true, value: node };
}

function jsonDeepEqual(a, b) {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!jsonDeepEqual(a[i], b[i])) return false;
    return true;
  }
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (const k of ka) {
    if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
    if (!jsonDeepEqual(a[k], b[k])) return false;
  }
  return true;
}

/** 读 if 条件：{ properties: { type: { const: "say" } } } → { key: "type", value: "say" } */
function describeIf(ifSchema) {
  const props = ifSchema?.properties;
  if (!props) return null;
  for (const [k, v] of Object.entries(props)) {
    if (v && typeof v === "object" && "const" in v) return { key: k, value: v.const };
  }
  return null;
}

/**
 * 启动时把整个 schema 走一遍，建立「schema 节点 → 上下文」索引：
 *   ctx       最近的 if/then/else 条件（用来把报错说成「type 为 say 时……」）
 *   def       属于哪个 $def（用来算「这里只允许哪些字段」）
 *   underProps 是否挂在 properties 下面（那种地方不能套用 def 的字段白名单）
 */
function buildSchemaIndex() {
  const meta = new Map();

  const walk = (node, ctx, def, underProps) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, ctx, def, underProps);
      return;
    }
    if (!meta.has(node)) meta.set(node, { ctx, def, underProps });

    if (node.if) {
      walk(node.if, ctx, def, underProps);
      const cond = describeIf(node.if);
      if (node.then) walk(node.then, cond ? { cond, branch: "then" } : ctx, def, underProps);
      if (node.else) walk(node.else, cond ? { cond, branch: "else" } : ctx, def, underProps);
    }

    for (const [key, value] of Object.entries(node)) {
      if (key === "if" || key === "then" || key === "else" || key === "$defs") continue;
      walk(value, ctx, def, underProps || key === "properties");
    }
  };

  for (const defNode of Object.values(schema.$defs || {})) walk(defNode, null, defNode, false);
  walk(schema, null, schema, false);
  return meta;
}

const SCHEMA_META = buildSchemaIndex();

/** 被 oneOf 引用的分支定义。ajv 对它们报的是相对自己根的 schemaPath（不含 /oneOf/），要单独认 */
const ONE_OF_BRANCH_DEFS = (() => {
  const set = new Set();
  const walk = (node) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    if (Array.isArray(node.oneOf)) {
      for (const branch of node.oneOf) {
        const target = deref(branch);
        if (target && typeof target === "object") set.add(target);
      }
    }
    for (const [key, value] of Object.entries(node)) {
      walk(value);
    }
  };
  walk(schema);
  return set;
})();

function isOneOfBranchError(e) {
  if (e.schemaPath.includes("/oneOf/")) return true;
  const def = SCHEMA_META.get(e.parentSchema)?.def;
  return !!(def && ONE_OF_BRANCH_DEFS.has(def));
}

function conditionText(ctx) {
  if (!ctx) return "";
  const { key, value } = ctx.cond;
  return ctx.branch === "else" ? `${key} 不是 ${q(value)} 时` : `${key} 为 ${q(value)} 时`;
}

/** not 里禁掉的字段名 */
function collectForbidden(notNode) {
  const out = [];
  if (Array.isArray(notNode?.required)) out.push(...notNode.required);
  if (Array.isArray(notNode?.anyOf)) {
    for (const b of notNode.anyOf) if (Array.isArray(b?.required)) out.push(...b.required);
  }
  return out;
}

/**
 * not 分支的报错是机器腔（must NOT be valid），这里翻成人话。
 * 顺带把「这里只允许哪些字段」算出来——把同一个 def 里所有 if/then/else 块合并起来看。
 */
function explainNot(e, dataNode) {
  const parent = e.parentSchema;
  if (!parent || !parent.not) return null;

  const info = SCHEMA_META.get(parent) || {};
  const condPrefix = conditionText(info.ctx);

  const forbiddenHere = collectForbidden(parent.not);
  const extra = forbiddenHere.filter(
    (f) => dataNode && typeof dataNode === "object" && Object.prototype.hasOwnProperty.call(dataNode, f)
  );

  let allowedText = "";
  const def = info.def;
  if (def?.properties && Array.isArray(def.allOf) && !info.underProps) {
    const forbiddenAll = new Set();
    let discriminator = null;
    for (const block of def.allOf) {
      const c = describeIf(block?.if);
      if (!c) continue;
      if (!discriminator) discriminator = c.key;
      const branch = dataNode?.[c.key] === c.value ? block.then : block.else;
      for (const f of collectForbidden(branch?.not)) forbiddenAll.add(f);
    }
    const allowed = Object.keys(def.properties).filter((k) => !forbiddenAll.has(k) && k !== discriminator);
    if (allowed.length) allowedText = `；这里只允许 ${allowed.join("、")}`;
  }

  const what = extra.length
    ? `不允许出现字段 ${extra.map(q).join("、")}，请删除`
    : "字段组合不合法，请对照格式说明检查这个对象";
  const hint = parent.description ? `（${parent.description}）` : "";
  return `${condPrefix}${what}${allowedText}${hint}`;
}

function findDiscriminator(branches) {
  for (const key of ["kind", "type"]) {
    if (branches.every((b) => b?.properties?.[key] && "const" in b.properties[key])) return key;
  }
  return null;
}

function explainOneOf(e, dataNode) {
  const node = e.parentSchema;
  const branches = (node?.oneOf || []).map(deref);

  // 判别字段（kind / type）写对了、只是字段集不对时，oneOf 只会说「必须恰好匹配一个」，这里补上人话
  const discKey = findDiscriminator(branches);
  if (discKey && dataNode && typeof dataNode === "object" && !Array.isArray(dataNode)) {
    const actual = dataNode[discKey];
    const branch = branches.find((b) => b?.properties?.[discKey]?.const === actual);
    if (branch) {
      const missing = (branch.required || []).filter((f) => !Object.prototype.hasOwnProperty.call(dataNode, f));
      const allowed = Object.keys(branch.properties || {});
      const extra = Object.keys(dataNode).filter((k) => !allowed.includes(k));
      const parts = [];
      if (missing.length) parts.push(`缺少必填字段 ${missing.map(q).join("、")}`);
      if (extra.length) parts.push(`不允许出现字段 ${extra.map(q).join("、")}，请删除`);
      const hint = branch.description ? `（${branch.description}）` : "";
      if (parts.length) return `${discKey} 为 ${q(actual)} 时${parts.join("；")}${hint}`;
    }
  }

  const names = branches
    .map((b) => b?.const ?? b?.properties?.type?.const ?? b?.description)
    .filter(Boolean);
  const desc = node?.description ? `（${node.description}）` : "";
  return `值 ${q(e.data)} 不合法，只能是：${names.join(" / ")}${desc}`;
}

function schemaHint(e) {
  const desc = e.parentSchema?.description;
  if (!desc) return "";
  const LIMIT = 120;
  if (desc.length <= LIMIT) return `（${desc}）`;
  const cut = desc.slice(0, LIMIT);
  const stop = cut.lastIndexOf("。");
  return `（${stop > 0 ? cut.slice(0, stop + 1) : cut + "…"}）`;
}

/* ------------------------------------------------------------------ *
 * 第一层：结构校验的错误翻译
 * ------------------------------------------------------------------ */

function formatAjvError(e, data) {
  const node = resolvePointer(data, e.instancePath);
  const info = SCHEMA_META.get(e.parentSchema) || {};
  const condPrefix = conditionText(info.ctx);
  const p = e.params || {};

  switch (e.keyword) {
    case "required":
      return `${condPrefix}缺少必填字段 ${q(p.missingProperty)}`;
    case "additionalProperties":
      return `${condPrefix}不允许出现字段 ${q(p.additionalProperty)}，请删除`;
    case "enum":
      return `${condPrefix}值 ${q(e.data)} 不合法，允许：${(p.allowedValues || []).join(" / ")}`;
    case "const": {
      const hint = e.parentSchema?.description ? `（${e.parentSchema.description}）` : "";
      return `${condPrefix}值 ${q(e.data)} 不合法，必须是 ${q(p.allowedValue)}${hint}`;
    }
    case "pattern":
      return `${condPrefix}${PATTERN_TEXT[p.pattern] || `格式不合法，应满足 ${p.pattern}`}`;
    case "type":
      return `${condPrefix}类型不对，应为 ${p.type}，现在是 ${describeType(e.data)}`;
    case "minItems":
      return `至少需要 ${p.limit} 项${schemaHint(e)}`;
    case "maxItems":
      return `最多 ${p.limit} 项${schemaHint(e)}`;
    case "minLength":
      return `不能为空`;
    case "maxLength":
      return `太长：最多 ${p.limit} 字，现在 ${String(e.data ?? "").length} 字`;
    case "minimum":
      return `不能小于 ${p.limit}`;
    case "exclusiveMinimum":
      return `必须大于 ${p.limit}`;
    case "maximum":
      return `不能大于 ${p.limit}`;
    case "propertyNames":
      return `键名 ${q(p.propertyName)} 不合法：${ID_PATTERN_TEXT}`;
    case "not":
      return explainNot(e, node) || "该对象不允许出现在这里，请删除";
    case "oneOf":
      return explainOneOf(e, node);
    default:
      return e.message;
  }
}

/** ajv 会给 if/then 和 oneOf 各带一堆伴随错误，挑掉重复的，只留一条说得清的 */
function pickStructuralErrors(raw) {
  const oneOfPaths = raw.filter((e) => e.keyword === "oneOf").map((e) => e.instancePath || "");
  return raw.filter((e) => {
    if (e.keyword === "if") return false;
    if (e.keyword === "oneOf") return true;
    if (isOneOfBranchError(e)) {
      const path = e.instancePath || "";
      return !oneOfPaths.some((p) => path === p || path.startsWith(p + "/"));
    }
    return true;
  });
}

/* ------------------------------------------------------------------ *
 * 第二层：语义校验
 * ------------------------------------------------------------------ */

function buildIndex(data) {
  const ids = new Map(); // id -> [位置]
  const add = (id, where) => {
    if (typeof id !== "string" || !id) return;
    if (!ids.has(id)) ids.set(id, []);
    ids.get(id).push(where);
  };

  const list = (key) => (Array.isArray(data?.[key]) ? data[key] : []);
  const byId = (key) => {
    const m = new Map();
    list(key).forEach((item) => {
      if (item && typeof item.id === "string") m.set(item.id, item);
    });
    return m;
  };

  add(data?.meta?.id, "meta");
  for (const key of ["assets", "entities", "actions", "areas", "rules", "scenes", "tests"]) {
    list(key).forEach((item, i) => add(item?.id, `${key}/${i}`));
  }

  return {
    ids,
    assets: byId("assets"),
    entities: byId("entities"),
    actions: byId("actions"),
    areas: byId("areas"),
    scenes: byId("scenes"),
    vars: data?.vars && typeof data.vars === "object" ? data.vars : {}
  };
}

function runSemantic(data, errors, warnings) {
  const idx = buildIndex(data);
  const err = (where, msg) => errors.push({ layer: "语义", where, msg });
  const warn = (where, msg) => warnings.push({ layer: "警告", where, msg });

  const list = (key) => (Array.isArray(data?.[key]) ? data[key] : []);
  const hasVar = (name) => typeof name === "string" && Object.prototype.hasOwnProperty.call(idx.vars, name);

  /* 1. id 全局唯一 ------------------------------------------------ */
  for (const [id, places] of idx.ids) {
    if (places.length > 1) err(places[0], `重复的 id ${q(id)}，出现在 ${places.join(" 和 ")}`);
  }

  /* 2. 实体：保留字、引用素材、碰撞体角度、父级 ------------------- */
  list("entities").forEach((ent, i) => {
    const where = `entities/${i}`;
    if (!ent || typeof ent !== "object") return;
    const comp = ent.components || {};

    if (ent.id === "screen") {
      err(where, `实体 id 不能叫 "screen"，这是保留字（layout.parent 用它表示「贴屏幕」）`);
    }

    const assetId = comp.sprite?.assetId;
    if (typeof assetId === "string" && !idx.assets.has(assetId)) {
      err(`${where}/components/sprite`, `引用了不存在的素材 ${q(assetId)}（assets 里没有这个 id）`);
    }

    checkAngle(comp.collider, `${where}/components/collider`, `${ent.id}.collider`, err);

    const rot = ent.components?.layout?.rotation;
    if (typeof rot === "number" && rot !== 0 && !ent.components?.sprite) {
      err(`entities/${i}/components/layout`, `layout.rotation 只支持有 sprite 组件的实体（${ent.id} 没有 sprite）`);
    }

    const parent = comp.layout?.parent;
    if (typeof parent === "string" && parent !== "screen" && !idx.entities.has(parent)) {
      err(`${where}/components/layout`, `layout.parent ${q(parent)} 不是合法实体 id（只能是 "screen" 或已存在的实体 id）`);
    }
  });

  // 父级成环
  list("entities").forEach((ent, i) => {
    if (!ent?.id) return;
    const seen = new Set([ent.id]);
    let cur = ent.components?.layout?.parent;
    while (typeof cur === "string" && cur !== "screen") {
      if (seen.has(cur)) {
        err(`entities/${i}/components/layout`, `layout.parent 绕成了环：${[...seen].join(" → ")} → ${cur}`);
        break;
      }
      seen.add(cur);
      cur = idx.entities.get(cur)?.components?.layout?.parent;
    }
  });

  /* 3. 区域：挂载对象、角度 -------------------------------------- */
  list("areas").forEach((area, i) => {
    const where = `areas/${i}`;
    if (!area || typeof area !== "object") return;
    if (typeof area.attachTo === "string" && !idx.entities.has(area.attachTo)) {
      err(where, `attachTo ${q(area.attachTo)} 指向的实体不存在`);
    }
    checkAngle(area, where, area.id, err);
  });

  /* 4. 动作：拥有者、阶段时序、区域引用、关键帧 ------------------ */
  list("actions").forEach((act, i) => {
    const where = `actions/${i}`;
    if (!act || typeof act !== "object") return;

    if (typeof act.owner === "string" && !idx.entities.has(act.owner)) {
      err(where, `owner ${q(act.owner)} 指向的实体不存在`);
    }

    const phases = Array.isArray(act.phases) ? act.phases : [];
    const duration = act.duration;
    if (phases.length) {
      if (Math.abs(phases[0].start - 0) > EPS) {
        err(`${where}/phases/0`, `${act.id} 的第一个 phase 必须从 0 开始，现在是 ${phases[0].start}`);
      }
      phases.forEach((ph, k) => {
        const pw = `${where}/phases/${k}`;
        if (!(ph.end > ph.start)) {
          err(pw, `${act.id} 的 phase ${q(ph.name)} 结束时间 ${ph.end} 必须大于开始时间 ${ph.start}`);
        }
        if (k > 0) {
          const prevEnd = phases[k - 1].end;
          if (ph.start - prevEnd > EPS) err(pw, `${act.id} 的 phase 有空隙：${prevEnd} → ${ph.start}`);
          else if (prevEnd - ph.start > EPS) err(pw, `${act.id} 的 phase 有重叠：${prevEnd} → ${ph.start}`);
        }
        (Array.isArray(ph.areas) ? ph.areas : []).forEach((areaId) => {
          if (typeof areaId === "string" && !idx.areas.has(areaId)) {
            err(pw, `${act.id} 的 phase 引用了不存在的区域 ${q(areaId)}`);
          }
        });
      });
      const lastEnd = phases[phases.length - 1].end;
      if (typeof duration === "number" && Math.abs(lastEnd - duration) > EPS) {
        err(where, `${act.id} 的 phase 末端 ${lastEnd} ≠ duration ${duration}`);
      }
    }

    (Array.isArray(act.keyframes) ? act.keyframes : []).forEach((kf, k) => {
      const kw = `${where}/keyframes/${k}`;
      if (typeof kf?.target === "string" && kf.target !== "@self" && !idx.entities.has(kf.target)) {
        err(kw, `关键帧 target ${q(kf.target)} 既不是 "@self" 也不是已存在的实体 id`);
      }
      if (typeof kf?.t === "number" && typeof duration === "number" && kf.t > duration + EPS) {
        err(kw, `关键帧时间 ${kf.t} 超过了动作总时长 ${duration}`);
      }
    });
  });

  /* 5. 规则：引用、变量、绑定、动作类型 -------------------------- */
  list("rules").forEach((rule, i) => {
    const where = `rules/${i}`;
    if (!rule || typeof rule !== "object") return;
    const when = rule.when || {};

    if (typeof when.area === "string" && !idx.areas.has(when.area)) {
      err(`${where}/when`, `引用了不存在的区域 ${q(when.area)}`);
    }
    if (typeof when.target === "string" && !idx.entities.has(when.target)) {
      err(`${where}/when`, `target ${q(when.target)} 指向的实体不存在`);
    }
    if (when.event === "onPress" && typeof when.target === "string") {
      const ent = idx.entities.get(when.target);
      if (ent && !PRESSABLE_KINDS.includes(ent.kind)) {
        err(`${where}/when`, `onPress 的 target ${q(when.target)} 的 kind 是 ${ent.kind}，只能是 ${PRESSABLE_KINDS.join(" 或 ")}`);
      }
    }
    if (when.event === "onVar" && typeof when.name === "string" && !hasVar(when.name)) {
      err(`${where}/when`, `onVar 引用了未声明变量 ${q(when.name)}，请先在 vars 中声明`);
    }

    const declared = new Set();
    if (typeof when.target === "string") declared.add("$target");

    (Array.isArray(rule.do) ? rule.do : []).forEach((d, k) => {
      const dw = `${where}/do/${k}`;
      if (!d || typeof d !== "object") return;

      if (typeof d.type === "string" && !DO_TYPES.includes(d.type)) {
        err(dw, `动作 ${q(d.type)} 不在 P0 允许的八种之内（${DO_TYPES.join(" / ")}）`);
        return;
      }

      if (typeof d.target === "string" && d.target.startsWith("$") && !declared.has(d.target)) {
        err(dw, `${rule.id} 使用了 ${d.target}，但 when 里没有声明这个绑定（when 里有 target 字段才能用 $target）`);
      }
      if (d.type === "setVar" && typeof d.name === "string" && !hasVar(d.name)) {
        err(dw, `setVar 引用了未声明变量 ${q(d.name)}，请先在 vars 中声明`);
      }
      if (d.type === "playAction" && typeof d.action === "string" && !idx.actions.has(d.action)) {
        err(dw, `playAction 引用了不存在的动作 ${q(d.action)}`);
      }
      if (d.type === "goto" && typeof d.scene === "string" && !idx.scenes.has(d.scene)) {
        err(dw, `goto 引用了不存在的场景 ${q(d.scene)}`);
      }
      if (d.type === "reparent" && typeof d.parent === "string" && d.parent !== "screen" && !idx.entities.has(d.parent)) {
        err(dw, `reparent 的 parent ${q(d.parent)} 不是合法实体 id（只能是 "screen" 或已存在的实体 id）`);
      }
    });
  });

  /* 6. 场景与测试 ------------------------------------------------ */
  list("scenes").forEach((sc, i) => {
    if (!sc || typeof sc !== "object") return;
    (Array.isArray(sc.entities) ? sc.entities : []).forEach((entId) => {
      if (typeof entId === "string" && !idx.entities.has(entId)) {
        err(`scenes/${i}`, `场景 ${q(sc.id)} 引用了不存在的实体 ${q(entId)}`);
      }
    });
  });

  // 测试里的 input 步骤必须真的能触发点什么，否则那一步什么都不会发生
  const inputBound = new Set();
  list("actions").forEach((act) => {
    if (typeof act?.input === "string") inputBound.add(act.input);
  });
  const pressTargets = new Set();
  list("rules").forEach((rule) => {
    if (rule?.when?.event === "onPress" && typeof rule.when.target === "string") {
      pressTargets.add(rule.when.target);
    }
  });

  list("tests").forEach((t, i) => {
    const where = `tests/${i}`;
    if (!t || typeof t !== "object") return;
    if (typeof t.scene === "string" && !idx.scenes.has(t.scene)) {
      err(where, `${t.id} 的场景 ${q(t.scene)} 不存在`);
    }
    (Array.isArray(t.steps) ? t.steps : []).forEach((step, k) => {
      const sw = `${where}/steps/${k}`;
      if (!step || typeof step !== "object") return;
      if (step.type === "input" && typeof step.action === "string") {
        if (typeof step.target === "string") {
          if (!idx.entities.has(step.target)) {
            err(sw, `input 步骤的 target ${q(step.target)} 指向的实体不存在`);
          } else if (!pressTargets.has(step.target)) {
            err(sw, `input 步骤点了 ${q(step.target)}，但没有任何 onPress 规则响应它，这一步什么都不会发生`);
          }
        } else if (!inputBound.has(step.action)) {
          err(sw, `input 步骤按的键 ${q(step.action)} 没有任何动作响应（没有 action 的 input 字段等于它），这一步什么都不会发生`);
        }
      }
      if (step.type === "assert") checkAssert(step, sw, idx, err);
    });
  });

  /* 7. 素材：AI 可复现、规格完整、未被使用 ----------------------- */
  const usedAssets = new Set();
  list("entities").forEach((ent) => {
    const a = ent?.components?.sprite?.assetId;
    if (typeof a === "string") usedAssets.add(a);
  });

  list("assets").forEach((asset, i) => {
    const where = `assets/${i}`;
    if (!asset || typeof asset !== "object") return;
    const src = asset.source || {};
    if (src.kind === "ai") {
      const missing = AI_FIELDS.filter((f) => src[f] === undefined);
      if (missing.length) err(where, `${asset.id} 是 AI 生成但缺少 ${missing.join(" / ")}，无法复现`);
    }
    const missingSpec = SPEC_FIELDS.filter((f) => asset.spec?.[f] === undefined);
    if (missingSpec.length) err(where, `${asset.id} 缺少 spec.${missingSpec.join(" / spec.")}`);
    if (!usedAssets.has(asset.id)) warn(where, `素材 ${q(asset.id)} 没有任何实体引用`);
  });

  /* 8. 越出画布（警告） ------------------------------------------ */
  const canvas = data?.meta?.canvas;
  if (canvas && typeof canvas.width === "number" && typeof canvas.height === "number") {
    list("entities").forEach((ent, i) => {
      if (!ent?.id) return;
      const rect = resolveRect(ent.id, idx, canvas);
      if (!rect) return;
      const where = `entities/${i}/components/layout`;
      if (rect.x < -EPS) warn(where, `${ent.id} 渲染后可能超出画布左边界（x=${fmt(rect.x)} < 0）`);
      if (rect.x + rect.w > canvas.width + EPS) {
        warn(where, `${ent.id} 渲染后可能超出画布右边界（x=${fmt(rect.x + rect.w)} > ${canvas.width}）`);
      }
      if (rect.y < -EPS) warn(where, `${ent.id} 渲染后可能超出画布上边界（y=${fmt(rect.y)} < 0）`);
      if (rect.y + rect.h > canvas.height + EPS) {
        warn(where, `${ent.id} 渲染后可能超出画布下边界（y=${fmt(rect.y + rect.h)} > ${canvas.height}）`);
      }
    });
  }

  /* 9. 来源标记 provenance --------------------------------------- */
  const prov = data?.provenance;
  if (prov && typeof prov === "object" && !Array.isArray(prov)) {
    const origin = prov.origin && typeof prov.origin === "object" && !Array.isArray(prov.origin) ? prov.origin : null;
    const locked = prov.locked && typeof prov.locked === "object" && !Array.isArray(prov.locked) ? prov.locked : null;
    const checkPointer = (pointer, table) => {
      const r = resolveExistingPointer(data, pointer);
      if (r.ok) return true;
      if (r.reason === "syntax") {
        err(`provenance/${table}`, `指针 ${q(pointer)} 不是合法的 JSON Pointer（必须以 / 开头，~ 只能写成 ~0 或 ~1）`);
      } else if (r.reason === "root") {
        err(`provenance/${table}`, `指针 ${q(pointer)} 不能指向根`);
      } else if (r.reason === "provenance") {
        err(`provenance/${table}`, `指针 ${q(pointer)} 不能指向 provenance 自身`);
      } else {
        err(`provenance/${table}`, `指针 ${q(pointer)} 指向的字段不存在`);
      }
      return false;
    };
    if (origin) {
      for (const pointer of Object.keys(origin)) checkPointer(pointer, "origin");
    }
    if (locked) {
      for (const pointer of Object.keys(locked)) {
        const hasOrigin = origin && Object.prototype.hasOwnProperty.call(origin, pointer);
        if (!hasOrigin) {
          err("provenance/locked", `locked 的指针 ${q(pointer)} 没有出现在 origin 里；锁定的字段必须在 origin 里标为 "human" 或 "confirmed"`);
        } else if (origin[pointer] !== "human" && origin[pointer] !== "confirmed") {
          err("provenance/locked", `locked 的指针 ${q(pointer)} 在 origin 里是 ${q(origin[pointer])}；只有 "human" 或 "confirmed" 才能锁定`);
        }
        const r = resolveExistingPointer(data, pointer);
        if (!r.ok) {
          checkPointer(pointer, "locked");
        } else if (!jsonDeepEqual(r.value, locked[pointer])) {
          err("provenance/locked", `锁定字段 ${pointer} 被改动：锁定 ${q(locked[pointer])}，现在 ${q(r.value)}`);
        }
      }
    }
  }
}

function checkAngle(obj, where, id, err) {
  if (obj?.shape !== "sector") return;
  if (typeof obj.angleStart === "number" && typeof obj.angleEnd === "number" && !(obj.angleEnd > obj.angleStart)) {
    err(where, `${id} 的 angleEnd(${obj.angleEnd}) 应大于 angleStart(${obj.angleStart})`);
  }
}

function checkAssert(step, where, idx, err) {
  const t = step.target;
  if (typeof t !== "string" || !t) return;

  const m = t.match(/^(entity|var|count|scene):([\s\S]*)$/);
  if (!m) {
    const guess = t.includes(".") ? `entity:${t}` : idx.entities.has(t) ? `count:${t}` : `entity:${t}.<属性>`;
    err(where, `assert target ${q(t)} 缺前缀，应写成 ${guess}；合法写法只有四种：entity:<id>.<prop> / var:<name> / count:<containerId> / scene:current`);
    return;
  }
  const [, prefix, rest] = m;

  if (prefix === "entity") {
    const dot = rest.indexOf(".");
    if (dot < 0) {
      err(where, `entity: 后面要写成 <实体id>.<属性>，现在是 ${q(t)}`);
      return;
    }
    const id = rest.slice(0, dot);
    const prop = rest.slice(dot + 1);
    if (!idx.entities.has(id)) {
      err(where, `entity:${id} 指向的实体不存在`);
      return;
    }
    if (!ASSERT_ENTITY_PROPS.includes(prop)) {
      err(where, `属性 ${q(prop)} 不可断言，允许：${ASSERT_ENTITY_PROPS.join("/")}`);
      return;
    }
    if (prop === "visible") {
      if (typeof step.value !== "boolean") {
        err(where, `entity:${id}.visible 的 value 必须是 true 或 false，现在是 ${q(step.value)}`);
      }
    } else if (typeof step.value !== "number") {
      err(where, `entity:${id}.${prop} 的 value 必须是数字，现在是 ${q(step.value)}`);
    }
    return;
  }

  if (prefix === "var") {
    if (!Object.prototype.hasOwnProperty.call(idx.vars, rest)) {
      err(where, `var:${rest} 指向的变量未声明，请先在 vars 中声明`);
      return;
    }
    if (!Number.isInteger(step.value)) {
      err(where, `var:${rest} 是 int 变量，断言的 value 必须是整数，现在是 ${q(step.value)}`);
    }
    return;
  }

  if (prefix === "count") {
    const ent = idx.entities.get(rest);
    if (!ent) {
      err(where, `count:${rest} 指向的实体不存在`);
      return;
    }
    if (ent.kind !== "container") {
      err(where, `count:${rest} 指向的实体 kind 是 ${ent.kind}，count 只能指向 container`);
      return;
    }
    if (!Number.isInteger(step.value) || step.value < 0) {
      err(where, `count:${rest} 的 value 必须是非负整数，现在是 ${q(step.value)}`);
    }
    return;
  }

  if (rest !== "current") {
    err(where, `scene: 后面只能是 current，现在是 ${q(t)}`);
    return;
  }
  if (typeof step.value !== "string") {
    err(where, `scene:current 的 value 必须是场景 id 字符串，现在是 ${q(step.value)}`);
  } else if (!idx.scenes.has(step.value)) {
    err(where, `scene:current 断言的场景 ${q(step.value)} 不存在`);
  }
}

/** 按 anchor + offset + size 算出绝对矩形，父级是实体时递归 */
function resolveRect(id, idx, canvas, seen = new Set()) {
  if (seen.has(id)) return null;
  seen.add(id);
  const ent = idx.entities.get(id);
  const lay = ent?.components?.layout;
  if (!lay || !Array.isArray(lay.size) || !Array.isArray(lay.offset)) return null;

  const [w, h] = lay.size;
  const [ox, oy] = lay.offset;
  const parentRect =
    lay.parent === "screen"
      ? { x: 0, y: 0, w: canvas.width, h: canvas.height }
      : resolveRect(lay.parent, idx, canvas, seen);
  if (!parentRect) return null;

  const hAnchor = lay.anchor?.h;
  const vAnchor = lay.anchor?.v;
  const x = hAnchor === "left" ? parentRect.x + ox
    : hAnchor === "right" ? parentRect.x + parentRect.w - w + ox
    : parentRect.x + (parentRect.w - w) / 2 + ox;
  const y = vAnchor === "top" ? parentRect.y + oy
    : vAnchor === "bottom" ? parentRect.y + parentRect.h - h + oy
    : parentRect.y + (parentRect.h - h) / 2 + oy;
  return { x, y, w, h };
}

const fmt = (n) => (Number.isInteger(n) ? String(n) : String(Math.round(n * 100) / 100));

/* ------------------------------------------------------------------ *
 * 素材待办清单
 * ------------------------------------------------------------------ */

function collectTodo(data) {
  const list = Array.isArray(data?.assets) ? data.assets : [];
  const todo = [];
  for (const asset of list) {
    if (asset?.source?.kind !== "placeholder") continue;
    const size = Array.isArray(asset.spec?.size) ? asset.spec.size : [0, 0];
    todo.push({
      id: asset.id,
      size: `${size[0]}×${size[1]}`,
      want: DESIRED_FROM_TEXT[asset.source.desiredFrom] || "期望 补素材",
      prompt: asset.source.prompt
    });
  }
  return todo;
}

/* ------------------------------------------------------------------ *
 * 对外接口 + 命令行
 * ------------------------------------------------------------------ */

export function validateGame(data, file = "<内存>") {
  const errors = [];
  const warnings = [];

  if (!validateSchema(data)) {
    for (const e of pickStructuralErrors(validateSchema.errors || [])) {
      errors.push({ layer: "结构", where: e.instancePath || "/", msg: formatAjvError(e, data) });
    }
  }

  // 结构层已经报错的文件仍然跑语义层，尽量一次把问题说全（Step 6 的重试循环靠这个）
  try {
    runSemantic(data, errors, warnings);
  } catch (e) {
    errors.push({ layer: "语义", where: "/", msg: `语义校验中断（结构问题太严重）：${e.message}` });
  }

  return { ok: errors.length === 0, file, errors, warnings, todo: collectTodo(data) };
}

export function validateFile(file) {
  let raw;
  try {
    raw = readFileSync(file, "utf8");
  } catch (e) {
    return {
      ok: false,
      file,
      errors: [{ layer: "结构", where: "整个文件", msg: `文件读不到：${e.message}` }],
      warnings: [],
      todo: []
    };
  }

  let data;
  try {
    data = JSON.parse(raw);
  } catch (e) {
    return {
      ok: false,
      file,
      errors: [{ layer: "结构", where: "整个文件", msg: `不是合法 JSON：${e.message}` }],
      warnings: [],
      todo: []
    };
  }

  return validateGame(data, file);
}

function printResult(r) {
  for (const e of r.errors) console.log(`[${e.layer}] ${r.file} → ${e.where} → ${e.msg}`);
  for (const w of r.warnings) console.log(`[警告] ${r.file} → ${w.where} → ${w.msg}`);

  if (r.ok) {
    console.log(`PASS ${r.file}`);
    if (r.todo.length) {
      console.log(`[待办] 本项目还有 ${r.todo.length} 个素材未实现：`);
      const idWidth = Math.max(...r.todo.map((t) => t.id.length));
      const sizeWidth = Math.max(...r.todo.map((t) => t.size.length));
      r.todo.forEach((t, i) => {
        const head = `  ${i + 1}. ${t.id.padEnd(idWidth)}  ${t.size.padStart(sizeWidth)}  ${t.want}`;
        console.log(t.prompt ? `${head}   ${q(t.prompt)}` : head);
      });
    }
  } else {
    const warnText = r.warnings.length ? `，${r.warnings.length} 个警告` : "";
    console.log(`FAIL ${r.file}（${r.errors.length} 个错误${warnText}）`);
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  const files = process.argv.slice(2);
  if (!files.length) {
    console.log("用法：node src/validate.js <game.json> [<game.json> ...]");
    process.exit(2);
  }
  let failed = false;
  for (const f of files) {
    const r = validateFile(f);
    printResult(r);
    if (!r.ok) failed = true;
  }
  process.exit(failed ? 1 : 0);
}
