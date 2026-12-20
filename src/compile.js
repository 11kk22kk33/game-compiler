#!/usr/bin/env node
/**
 * src/compile.js —— 把 game.json 编译成一个完整的 Godot 4.3 工程
 *
 * 用法：node src/compile.js <game.json>
 * 产物：<game.json 所在目录>/dist/<meta.id>/{project.godot, scenes/*.tscn, scripts/*.gd, resources/*.tres, assets/*.png}
 *
 * 硬规定：
 * - 校验不通过的不得生成
 * - .tscn / .tres / .gd 一律走 targets/godot/templates/ 里的模板 + 字段替换，不自由拼字符串
 * - Godot 版本锁 4.3；可执行文件路径走环境变量 GODOT_BIN，不硬编码
 */

import { readFileSync, writeFileSync, mkdirSync, rmSync, existsSync, copyFileSync, renameSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { deflateSync, crc32 } from "node:zlib";
import { validateFile } from "./validate.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const TPL_DIR = join(ROOT, "targets/godot/templates");
const GODOT_VERSION = "4.3";

/* ------------------------------------------------------------------ *
 * 模板
 * ------------------------------------------------------------------ */

const tplCache = new Map();
function tpl(name) {
  if (!tplCache.has(name)) {
    tplCache.set(name, readFileSync(join(TPL_DIR, name), "utf8").replace(/\r\n/g, "\n").replace(/\n$/, ""));
  }
  return tplCache.get(name);
}

/** 模板 + 字段替换。用 split/join 避免 $ 被当成替换占位符 */
function render(name, slots) {
  let out = tpl(name);
  for (const [k, v] of Object.entries(slots)) out = out.split(`{{${k}}}`).join(String(v));
  return out;
}

/* ------------------------------------------------------------------ *
 * 字面量
 * ------------------------------------------------------------------ */

const q = (v) => JSON.stringify(String(v));
const num = (n) => (Number.isInteger(n) ? String(n) : String(n));
/** 动画轨道里的数值一律写成浮点，避免被读成 int */
const fnum = (n) => (Number.isInteger(n) ? `${n}.0` : String(n));
const vec2 = (x, y) => `Vector2(${num(round(x))}, ${num(round(y))})`;
const round = (n) => Math.round(n * 1000) / 1000;

function hexToColor(hex) {
  const m = /^#([0-9a-fA-F]{6})$/.exec(hex || "#000000");
  const v = m ? m[1] : "000000";
  const ch = (i) => Math.round((parseInt(v.slice(i, i + 2), 16) / 255) * 1000) / 1000;
  return `Color(${ch(0)}, ${ch(2)}, ${ch(4)}, 1)`;
}

function dictLiteral(obj) {
  const keys = Object.keys(obj).sort();
  if (!keys.length) return "{}";
  const lines = keys.map((k, i) => `${q(k)}: ${obj[k]}${i < keys.length - 1 ? "," : ""}`);
  return `{\n${lines.join("\n")}\n}`;
}

/* ------------------------------------------------------------------ *
 * 资源 id（照 reference 的 <序号>_<5位字母数字> 写法）
 * ------------------------------------------------------------------ */

function hash5(s) {
  let h = 2166136261;
  for (const ch of s) {
    h ^= ch.codePointAt(0);
    h = Math.imul(h, 16777619) >>> 0;
  }
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  let out = "";
  for (let i = 0; i < 5; i++) {
    out += alphabet[h % 36];
    h = Math.floor(h / 36);
  }
  return out;
}

function makeIdGen() {
  let n = 0;
  return (prefix) => {
    n += 1;
    return `${n}_${hash5(prefix + n)}`;
  };
}

/* ------------------------------------------------------------------ *
 * 占位贴图（纯色 PNG，规格取 spec.size）
 * ------------------------------------------------------------------ */

function solidPng(w, h, [r, g, b]) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(td) >>> 0);
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const stride = w * 4 + 1;
  const raw = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y++) {
    raw[y * stride] = 0;
    for (let x = 0; x < w; x++) {
      const o = y * stride + 1 + x * 4;
      raw[o] = r;
      raw[o + 1] = g;
      raw[o + 2] = b;
      raw[o + 3] = 255;
    }
  }
  return Buffer.concat([sig, chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

function hexToRgb(hex) {
  const v = /^#([0-9a-fA-F]{6})$/.exec(hex || "")?.[1] ?? "808080";
  return [parseInt(v.slice(0, 2), 16), parseInt(v.slice(2, 4), 16), parseInt(v.slice(4, 6), 16)];
}

/* ------------------------------------------------------------------ *
 * 布局：anchor + offset + size → 绝对矩形（和校验器同一套算法）
 * ------------------------------------------------------------------ */

function buildRects(data) {
  const canvas = data.meta.canvas;
  const byId = new Map(data.entities.map((e) => [e.id, e]));
  const cache = new Map();

  const rectOf = (id, seen = new Set()) => {
    if (cache.has(id)) return cache.get(id);
    if (seen.has(id)) return null;
    seen.add(id);
    const lay = byId.get(id)?.components?.layout;
    if (!lay) return null;
    const [w, h] = lay.size;
    const [ox, oy] = lay.offset;
    const parent = lay.parent === "screen" ? { x: 0, y: 0, w: canvas.width, h: canvas.height } : rectOf(lay.parent, seen);
    if (!parent) return null;
    const x = lay.anchor.h === "left" ? parent.x + ox
      : lay.anchor.h === "right" ? parent.x + parent.w - w + ox
      : parent.x + (parent.w - w) / 2 + ox;
    const y = lay.anchor.v === "top" ? parent.y + oy
      : lay.anchor.v === "bottom" ? parent.y + parent.h - h + oy
      : parent.y + (parent.h - h) / 2 + oy;
    const r = { x, y, w, h };
    cache.set(id, r);
    return r;
  };

  for (const e of data.entities) rectOf(e.id);
  return { rectOf, byId };
}

function relPath(from, to) {
  let i = 0;
  while (i < from.length && i < to.length && from[i] === to[i]) i++;
  const parts = [];
  for (let k = i; k < from.length; k++) parts.push("..");
  for (let k = i; k < to.length; k++) parts.push(to[k]);
  return parts.length ? parts.join("/") : ".";
}

/* ------------------------------------------------------------------ *
 * 规则 → GDScript（片段本身也是模板）
 * ------------------------------------------------------------------ */

function doCode(d, targetVar) {
  const T = targetVar;
  switch (d.type) {
    case "damage":
      return render("gd/do_damage.tpl", { TARGET: T, AMOUNT: num(d.amount) });
    case "shake":
      return render("gd/do_shake.tpl", { AMP: num(d.amp), DURATION: num(d.duration) });
    case "setVar":
      return render("gd/do_setvar.tpl", { NAME: q(d.name), OP: q(d.op), VALUE: num(d.value) });
    case "playAction":
      return render("gd/do_playaction.tpl", { TARGET: T, ACTION: q(d.action) });
    case "say":
      return render("gd/do_say.tpl", { TARGET: T, TEXT: q(d.text) });
    case "goto":
      return render("gd/do_goto.tpl", { SCENE: q(d.scene) });
    case "setVisible":
      return render("gd/do_setvisible.tpl", { TARGET: T, VISIBLE: d.visible ? "true" : "false" });
    case "reparent":
      return render("gd/do_reparent.tpl", { TARGET: T, PARENT: q(d.parent) });
    default:
      throw new Error(`未知的动作类型 ${d.type}`);
  }
}

/** 一条规则展开成若干行 GDScript；targetExpr 是 $target 对应的节点表达式 */
function ruleLines(rule, targetExpr) {
  const body = [];
  const usesTarget = rule.do.some((d) => typeof d.target === "string");
  if (usesTarget) body.push(`var target: Node2D = ${targetExpr}`);
  for (const d of rule.do) body.push(doCode(d, "target"));

  if (!rule.once) return body;
  return [
    `if not _fired.get(${q(rule.id)}, false):`,
    `\t_fired[${q(rule.id)}] = true`,
    ...body.map((l) => `\t${l}`)
  ];
}

const indent = (lines, pad) => lines.map((l) => (l ? pad + l : l)).join("\n");
const orPass = (code, pad) => (code && code.trim() ? code : `${pad}pass`);

/* ------------------------------------------------------------------ *
 * 编译
 * ------------------------------------------------------------------ */

const NODE_TYPE = {
  character: "CharacterBody2D",
  button: "Area2D",
  card: "Area2D",
  label: "Node2D",
  container: "Node2D"
};

const PROP_PATH = { offsetX: "position:x", offsetY: "position:y", scale: "scale", alpha: "modulate:a" };

const INPUT_KEYS = {
  move_left: [65, 97],
  move_right: [68, 100],
  move_up: [87, 119],
  move_down: [83, 115],
  attack: [74, 106],
  jump: [32, 32],
  confirm: [13, 0],
  cancel: [27, 0]
};

function compile(data, outDir) {
  const { rectOf, byId } = buildRects(data);
  const entityById = byId;
  const assetById = new Map(data.assets.map((a) => [a.id, a]));
  const actionById = new Map(data.actions.map((a) => [a.id, a]));
  const palette = data.direction.palette.length ? data.direction.palette : ["#808080"];

  const written = [];
  const write = (rel, content) => {
    const full = join(outDir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
    written.push(rel);
  };

  /* ---- 贴图 ---- */
  const placeholders = [];
  data.assets.forEach((asset, i) => {
    const [w, h] = asset.spec.size;
    const fileName = `${asset.id}.png`;
    let buf = null;
    if (asset.source.kind === "file") {
      const src = resolve(dirname(data.__file), asset.source.path);
      if (existsSync(src)) buf = readFileSync(src);
    }
    if (!buf) {
      const pw = Math.max(1, Math.round(w));
      const ph = Math.max(1, Math.round(h));
      const hex = palette[i % palette.length];
      buf = solidPng(pw, ph, hexToRgb(hex));
      // 占位图必须喊出来：它不是真素材，静默替换等于把「还没做的美术」伪装成「已经能跑」
      placeholders.push({ id: asset.id, w: pw, h: ph, hex, kind: asset.source.kind });
    }
    const full = join(outDir, "assets", fileName);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, buf);
    written.push(`assets/${fileName}`);
  });

  /* ---- 动作数据 .tres + 脚本 ---- */
  write("scripts/action_data.gd", render("gd/action_data.gd.tpl", {}));
  for (const act of data.actions) {
    const areaIds = act.phases.flatMap((p) => p.areas || []);
    const phases = act.phases.map((p) => ({
      end: fnum(p.end),
      hitbox: p.name === "active" ? "true" : "false",
      name: q(p.name),
      start: fnum(p.start)
    }));
    const phasesText = `Array[Dictionary]([${phases
      .map((p) => `{\n${Object.keys(p).sort().map((k, i, arr) => `${q(k)}: ${p[k]}${i < arr.length - 1 ? "," : ""}`).join("\n")}\n}`)
      .join(", ")}])`;
    const props = [
      `duration = ${fnum(act.duration)}`,
      `phases = ${phasesText}`,
      `area_ids = Array[String](${JSON.stringify(areaIds)})`,
      `input_name = ${q(act.input || "")}`
    ].join("\n");
    write(
      `resources/${act.id}.tres`,
      render("resource.tres.tpl", {
        SCRIPT_PATH: q("res://scripts/action_data.gd"),
        SCRIPT_ID: q(`1_${hash5(act.id)}`),
        PROPS: props
      })
    );
  }

  /* ---- autoload：全局单例 ---- */
  write(
    "scripts/game.gd",
    render("gd/game.gd.tpl", {
      SCENE_PATHS: data.scenes.map((s) => `${q(s.id)}: ${q(`res://scenes/${s.id}.tscn`)}`).join(",\n"),
      VAR_INIT: Object.entries(data.vars || {})
        .map(([name, decl]) => `${q(name)}: ${num(decl.initial)}`)
        .join(",\n")
    })
  );

  /* ---- 每个场景一个 .tscn ---- */
  const mainScene = data.tests[0]?.scene || data.scenes[0].id;

  for (const scene of data.scenes) {
    const inScene = new Set(scene.entities);
    const nodes = [];
    const subResources = [];
    const extResources = new Map(); // path -> {type, id}
    const nextId = makeIdGen();

    const ext = (type, path) => {
      if (!extResources.has(path)) extResources.set(path, { type, id: nextId(path) });
      return `ExtResource(${q(extResources.get(path).id)})`;
    };
    const sub = (text) => {
      subResources.push(text);
    };

    const addNode = (name, type, parentPath, props) => {
      const parentAttr = parentPath === null ? "" : ` parent=${q(parentPath)}`;
      nodes.push(render("node.tpl", { NAME: q(name), TYPE: q(type), PARENT_ATTR: parentAttr, PROPS: props.join("\n") }));
    };

    // 实体在场景树里的路径（父实体必须先声明）
    const pathOf = new Map();
    const ordered = [];
    const visit = (id, depth) => {
      if (pathOf.has(id) || depth > 32) return;
      const ent = entityById.get(id);
      if (!ent) return;
      const parentId = ent.components.layout.parent;
      if (parentId !== "screen" && inScene.has(parentId) && !pathOf.has(parentId)) visit(parentId, depth + 1);
      const parentPath = parentId !== "screen" && inScene.has(parentId) ? pathOf.get(parentId) : [];
      pathOf.set(id, [...parentPath, id]);
      ordered.push(id);
    };
    for (const id of scene.entities) visit(id, 0);

    addNode(scene.id, "Node2D", null, []);
    addNode("Background", "ColorRect", ".", [
      "z_index = -100",
      `offset_right = ${fnum(data.meta.canvas.width)}`,
      `offset_bottom = ${fnum(data.meta.canvas.height)}`,
      `color = ${hexToColor(scene.background)}`,
      // ColorRect 是 Control，mouse_filter 默认 STOP，会把整个画布的鼠标事件吃掉，
      // 按钮和卡牌就永远点不动。必须显式 IGNORE。
      "mouse_filter = 2"
    ]);

    for (const id of ordered) {
      const ent = entityById.get(id);
      const comp = ent.components;
      const rot = Number.isFinite(comp.layout?.rotation) ? comp.layout.rotation : 0;
      const rect = rectOf(id);
      const path = pathOf.get(id);
      const parentId = comp.layout.parent;
      const parentPathArr = parentId !== "screen" && inScene.has(parentId) ? pathOf.get(parentId) : [];
      const parentRect = parentPathArr.length ? rectOf(parentId) : { x: 0, y: 0 };
      const local = { x: rect.x - parentRect.x, y: rect.y - parentRect.y };
      const nodePath = path.length === 1 ? "." : path.slice(0, -1).join("/");

      const type = NODE_TYPE[ent.kind] || "Node2D";
      const props = [
        `position = ${vec2(local.x, local.y)}`,
        `z_index = ${num(comp.layout.z)}`,
        `script = ${ext("Script", `res://scripts/${id}.gd`)}`,
        `entity_id = ${q(id)}`,
        `parent_id = ${q(parentId)}`,
        `kind = ${q(ent.kind)}`
      ];
      if (comp.stats) props.push(`stats = ${dictLiteral(Object.fromEntries(Object.entries(comp.stats).map(([k, v]) => [k, num(v)])))}`);

      const ownActions = data.actions.filter((a) => a.owner === id);
      if (ownActions.length) {
        const entries = ownActions.map((a) => `${q(a.id)}: ${ext("Resource", `res://resources/${a.id}.tres`)}`);
        props.push(`action_data = {\n${entries.join(",\n")}\n}`);
      }

      if (ent.kind === "character") {
        props.push("collision_layer = 2", "collision_mask = 0");
      }
      if (ent.kind === "button" || ent.kind === "card") {
        props.push("collision_layer = 2", "collision_mask = 0", "input_pickable = true");
      }
      addNode(id, type, nodePath, props);

      // 组件 → 子节点
      if (comp.sprite) {
        const asset = assetById.get(comp.sprite.assetId);
        const [sw, sh] = asset.spec.size;
        const [ax, ay] = asset.spec.anchor;
        const spriteProps = [
          `position = ${vec2(rect.w / 2, rect.h / 2)}`,
          `texture = ${ext("Texture2D", `res://assets/${asset.id}.png`)}`,
          `offset = ${vec2((0.5 - ax) * sw, (0.5 - ay) * sh)}`,
          `hframes = ${num(asset.spec.framesPerRow)}`,
          `vframes = ${num(asset.spec.directions)}`,
          `frame = ${num(comp.sprite.frame)}`
        ];
        if (rect.w !== sw || rect.h !== sh) {
          spriteProps.push(`scale = ${vec2(rect.w / sw, rect.h / sh)}`);
        }
        if (rot !== 0) spriteProps.push(`rotation_degrees = ${fnum(rot)}`);
        addNode("Sprite2D", "Sprite2D", path.join("/"), spriteProps);
      }

      if (comp.text) {
        addNode("Label", "Label", path.join("/"), [
          `offset_right = ${fnum(rect.w)}`,
          `offset_bottom = ${fnum(rect.h)}`,
          `text = ${q(comp.text.content)}`,
          "horizontal_alignment = 1",
          "vertical_alignment = 1",
          `theme_override_font_sizes/font_size = ${num(comp.text.size)}`,
          `theme_override_colors/font_color = ${hexToColor(comp.text.color)}`,
          // 同 Background：Label 是 Control，不显式 IGNORE 会挡住它下面实体的点击
          "mouse_filter = 2"
        ]);
      }

      // 碰撞体（button / card 没有 collider 组件时补一个矩形，否则点不中）
      const collider = comp.collider || (ent.kind === "button" || ent.kind === "card"
        ? { shape: "rect", size: [rect.w, rect.h], offset: [0, 0] }
        : null);
      if (collider) {
        const cpos = `position = ${vec2(rect.w / 2 + collider.offset[0], rect.h / 2 + collider.offset[1])}`;
        if (collider.shape === "sector") {
          const sectorProps = [
            cpos,
            `polygon = ${sectorPolygon(collider.radius, collider.angleStart, collider.angleEnd, 12)}`
          ];
          if (rot !== 0) sectorProps.push(`rotation_degrees = ${fnum(rot)}`);
          addNode("CollisionPolygon2D", "CollisionPolygon2D", path.join("/"), sectorProps);
        } else {
          const shapeId = nextId(`shape_${id}`);
          if (collider.shape === "circle") {
            sub(render("sub_circle_shape.tpl", { ID: q(shapeId), R: num(collider.radius) }));
          } else {
            sub(render("sub_rect_shape.tpl", { ID: q(shapeId), W: num(collider.size[0]), H: num(collider.size[1]) }));
          }
          const shapeProps = [cpos, `shape = SubResource(${q(shapeId)})`];
          if (rot !== 0) shapeProps.push(`rotation_degrees = ${fnum(rot)}`);
          addNode("CollisionShape2D", "CollisionShape2D", path.join("/"), shapeProps);
        }
      }

      // 动作 → AnimationPlayer
      if (ownActions.length) {
        const animIds = [];
        const libEntries = [];
        for (const act of ownActions) {
          const animId = nextId(`anim_${act.id}`);
          animIds.push(animId);
          libEntries.push(`${q(act.id)}: SubResource(${q(animId)})`);
          sub(render("sub_animation.tpl", {
            ID: q(animId),
            NAME: q(act.id),
            LENGTH: fnum(act.duration),
            TRACKS: buildTracks(act, id, path, pathOf, rectOf)
          }));
        }
        const libId = nextId(`lib_${id}`);
        sub(render("sub_animation_library.tpl", { ID: q(libId), ENTRIES: libEntries.join(",\n") }));
        addNode("AnimationPlayer", "AnimationPlayer", path.join("/"), [
          `libraries = {\n${q("")}: SubResource(${q(libId)})\n}`,
          "playback_default_blend_time = 0.05"
        ]);
      }

      // 区域 → Area2D
      for (const area of data.areas.filter((a) => a.attachTo === id)) {
        const areaPath = [...path, area.id];
        addNode(area.id, "Area2D", path.join("/"), [
          `position = ${vec2(rect.w / 2 + area.offset[0], rect.h / 2 + area.offset[1])}`,
          "collision_layer = 4",
          "collision_mask = 2",
          "monitorable = false",
          `script = ${ext("Script", `res://scripts/${area.id}.gd`)}`,
          `area_id = ${q(area.id)}`,
          `owner_id = ${q(id)}`,
          `follow_facing = ${area.followFacing ? "true" : "false"}`
        ]);
        if (area.shape === "sector") {
          addNode("Sector", "CollisionPolygon2D", areaPath.join("/"), [
            `polygon = ${sectorPolygon(area.radius, area.angleStart, area.angleEnd, 12)}`
          ]);
        } else {
          const shapeId = nextId(`shape_${area.id}`);
          if (area.shape === "circle") {
            sub(render("sub_circle_shape.tpl", { ID: q(shapeId), R: num(area.radius) }));
          } else {
            sub(render("sub_rect_shape.tpl", { ID: q(shapeId), W: num(area.size[0]), H: num(area.size[1]) }));
          }
          addNode("CollisionShape2D", "CollisionShape2D", areaPath.join("/"), [`shape = SubResource(${q(shapeId)})`]);
        }
      }
    }

    const extText = [...extResources.entries()]
      .map(([path, info]) => `[ext_resource type=${q(info.type)} path=${q(path)} id=${q(info.id)}]`)
      .join("\n");

    write(
      `scenes/${scene.id}.tscn`,
      render("scene.tscn.tpl", {
        LOAD_STEPS: num(extResources.size + subResources.length + 1),
        EXT_RESOURCES: extText,
        SUB_RESOURCES: subResources.join("\n\n"),
        NODES: nodes.join("\n\n")
      }) + "\n"
    );

    // 该场景用到的脚本
    for (const id of ordered) write(`scripts/${id}.gd`, buildEntityScript(data, id));
    for (const area of data.areas) {
      if (ordered.includes(area.attachTo)) write(`scripts/${area.id}.gd`, buildAreaScript(data, area));
    }
  }

  /* ---- project.godot ---- */
  const inputNames = [...new Set(data.actions.map((a) => a.input).filter(Boolean))];
  const inputText = inputNames
    .map((name) => {
      const [physical, unicode] = INPUT_KEYS[name] || [74, 106];
      return `${name}={\n"deadzone": 0.5,\n"events": [Object(InputEventKey,"resource_local_to_scene":false,"resource_name":"","device":-1,"window_id":0,"alt_pressed":false,"shift_pressed":false,"ctrl_pressed":false,"meta_pressed":false,"pressed":false,"keycode":0,"physical_keycode":${physical},"key_label":0,"unicode":${unicode},"location":0,"echo":false,"script":null)\n]\n}`;
    })
    .join("\n");

  write(
    "project.godot",
    render("project.godot.tpl", {
      NAME: q(data.meta.title),
      DESCRIPTION: q(`由 game-compiler 从 ${data.meta.id} 生成，Godot ${GODOT_VERSION}`),
      MAIN_SCENE: mainScene,
      CANVAS_W: num(data.meta.canvas.width),
      CANVAS_H: num(data.meta.canvas.height),
      INPUT_ACTIONS: inputText
    }) + "\n"
  );

  return { outDir, written, mainScene, placeholders };
}

function sectorPolygon(radius, startDeg, endDeg, steps) {
  const pts = [0, 0];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const a = ((startDeg + (endDeg - startDeg) * t) * Math.PI) / 180;
    pts.push(round(Math.cos(a) * radius), round(Math.sin(a) * radius));
  }
  return `PackedVector2Array(${pts.join(", ")})`;
}

/** keyframes → 动画轨道。轨道路径相对动作拥有者节点 */
function buildTracks(act, ownerId, ownerPath, pathOf, rectOf) {
  const groups = new Map();
  for (const kf of act.keyframes) {
    const key = `${kf.target}|${kf.prop}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(kf);
  }

  const tracks = [];
  let index = 0;
  for (const [key, list] of groups) {
    const [target, prop] = key.split("|");
    const nodePath = target === "@self" ? "." : relPath(ownerPath, pathOf.get(target) || [target]);
    const base = rectOf(ownerId);
    const value = (kf) => {
      if (prop === "offsetX") return fnum(base ? base.x + kf.v : kf.v);
      if (prop === "offsetY") return fnum(base ? base.y + kf.v : kf.v);
      return fnum(kf.v);
    };
    const sorted = [...list].sort((a, b) => a.t - b.t);
    tracks.push(render("sub_track.tpl", {
      INDEX: num(index),
      PATH: q(`${nodePath}:${PROP_PATH[prop]}`),
      TIMES: sorted.map((kf) => num(kf.t)).join(", "),
      TRANSITIONS: sorted.map(() => "1").join(", "),
      VALUES: sorted.map(value).join(", ")
    }));
    index += 1;
  }
  return tracks.join("\n");
}

/* ------------------------------------------------------------------ *
 * 脚本生成
 * ------------------------------------------------------------------ */

function buildEntityScript(data, id) {
  const ent = data.entities.find((e) => e.id === id);
  const rules = data.rules;
  const ownActions = data.actions.filter((a) => a.owner === id);

  // _ready：onSpawn 规则 + 可点击实体连信号
  const ready = [];
  if (ent.kind === "button" || ent.kind === "card") ready.push("input_event.connect(_on_press_input)");
  for (const r of rules.filter((r) => r.when.event === "onSpawn" && r.when.target === id)) {
    ready.push(...ruleLines(r, "self"));
  }

  // _unhandled_input：input 触发的动作
  const input = [];
  for (const act of ownActions.filter((a) => a.input)) {
    input.push(`if event.is_action_pressed(${q(act.input)}):`, `\tplay_action(${q(act.id)})`);
  }

  // 点击：onPress 规则
  const press = [];
  for (const r of rules.filter((r) => r.when.event === "onPress" && r.when.target === id)) {
    press.push(...ruleLines(r, "self"));
  }

  // 变量：onVar 规则（有 target 挂 target，没有就挂第一个实体，避免重复执行）
  const firstEntityId = data.entities[0]?.id;
  const onVar = [];
  for (const r of rules.filter((r) => r.when.event === "onVar")) {
    const host = r.when.target || firstEntityId;
    if (host !== id) continue;
    const cond = [];
    cond.push(`if changed == ${q(r.when.name)}:`);
    const inner = [];
    if (r.when.op) {
      const opText = { eq: "==", lt: "<", lte: "<=", gt: ">", gte: ">=" }[r.when.op];
      inner.push(`if Game.get_var_value(${q(r.when.name)}) ${opText} ${num(r.when.value)}:`);
      for (const l of ruleLines(r, r.when.target ? `Game.get_entity(${q(r.when.target)})` : "null")) {
        inner.push(`\t${l}`);
      }
    } else {
      inner.push(...ruleLines(r, r.when.target ? `Game.get_entity(${q(r.when.target)})` : "null"));
    }
    for (const l of inner) cond.push(`\t${l}`);
    onVar.push(...cond);
  }

  const clickable = ent.kind === "button" || ent.kind === "card";
  return render(clickable ? "gd/entity_area.gd.tpl" : "gd/entity.gd.tpl", {
    READY_BODY: orPass(indent(ready, "\t"), "\t"),
    INPUT_BODY: orPass(indent(input, "\t"), "\t"),
    PRESS_BODY: orPass(indent(press, "\t\t"), "\t\t"),
    ONVAR_BODY: orPass(indent(onVar, "\t"), "\t")
  }) + "\n";
}

function buildAreaScript(data, area) {
  const body = [];
  for (const r of data.rules.filter((r) => r.when.event === "area.enter" && r.when.area === area.id)) {
    body.push(`if other_id == ${q(r.when.target)}:`);
    for (const l of ruleLines(r, "other")) body.push(`\t${l}`);
  }
  return render("gd/area.gd.tpl", {
    AREA_ENTER_BODY: orPass(indent(body, "\t"), "\t")
  }) + "\n";
}

/* ------------------------------------------------------------------ *
 * 对外接口 + 命令行
 * ------------------------------------------------------------------ */

/**
 * 校验 → 编译 → 导入。verify.js 也走这个函数，保证「验证的就是编译出来的那份」。
 * 返回 { ok, data, outDir, written, mainScene, placeholders, errors }
 */
/** 输出根：设计文件所在目录 / dist/<meta.id>；打印用相对 ROOT 的路径 */
function outputDirOf(file, id) {
  const distRoot = join(dirname(resolve(file)), "dist");
  return { distRoot, outDir: join(distRoot, id) };
}

function relToRoot(abs) {
  return relative(ROOT, abs).split("\\").join("/");
}

export function buildProject(file, { quiet = false } = {}) {
  const result = validateFile(file);
  if (!result.ok) {
    return { ok: false, file, errors: result.errors, warnings: result.warnings };
  }

  const data = JSON.parse(readFileSync(file, "utf8"));
  data.__file = resolve(file);

  const { distRoot, outDir } = outputDirOf(data.__file, data.meta.id);
  mkdirSync(distRoot, { recursive: true });
  // 先编到临时目录，全部成功（含资源导入）后再替换正式产物目录；
  // 替换失败（例如 Godot 编辑器占着旧产物）就清掉临时目录，不留半套产物。
  const tmpOutDir = join(distRoot, `.tmp-${data.meta.id}-${process.pid}-${Date.now()}`);
  const cleanupTmp = () => {
    try {
      rmSync(tmpOutDir, { recursive: true, force: true });
    } catch {
      // 清不掉就尽量清，不掩盖原始错误
    }
  };

  let compiled;
  try {
    compiled = compile(data, tmpOutDir);
  } catch (e) {
    cleanupTmp();
    return {
      ok: false,
      file,
      data,
      outDir,
      errors: [{ layer: "编译", where: tmpOutDir, msg: `编译失败：${e.message}` }],
      warnings: result.warnings
    };
  }
  const { written, mainScene, placeholders } = compiled;

  const godot = process.env.GODOT_BIN;
  let importLog = "";
  let imported = false;
  if (!godot) {
    if (!quiet) {
      console.log("[警告] 未设置 GODOT_BIN，跳过资源导入。直接运行会报贴图加载失败，请先跑一次：");
      console.log(`  "$GODOT_BIN" --headless --path ${relToRoot(outDir)} --import`);
    }
  } else {
    const r = spawnSync(godot, ["--headless", "--path", tmpOutDir, "--import"], { encoding: "utf8" });
    importLog = `${r.stdout || ""}${r.stderr || ""}`.trim();
    if (r.status !== 0 || /ERROR/.test(importLog)) {
      cleanupTmp();
      return {
        ok: false,
        file,
        data,
        outDir,
        errors: [{ layer: "导入", where: outDir, msg: `资源导入出错：\n${importLog}` }],
        warnings: result.warnings
      };
    }
    imported = true;
  }

  const backupDir = join(distRoot, `.bak-${data.meta.id}-${process.pid}-${Date.now()}`);
  let movedOld = false;
  try {
    if (existsSync(outDir)) {
      renameSync(outDir, backupDir);
      movedOld = true;
    }
    renameSync(tmpOutDir, outDir);
    if (movedOld) {
      try {
        rmSync(backupDir, { recursive: true, force: true });
      } catch {
        // 旧产物备份没删掉不影响新产物
      }
    }
  } catch (e) {
    cleanupTmp();
    if (movedOld && !existsSync(outDir)) {
      try {
        renameSync(backupDir, outDir);
      } catch {
        // 恢复失败时保留 backupDir，不掩盖原始错误
      }
    }
    const code = e?.code ? `（${e.code}）` : "";
    return {
      ok: false,
      file,
      data,
      outDir,
      errors: [
        {
          layer: "环境",
          where: outDir,
          msg: `产物目录被占用或无法替换${code}：请先关闭正在查看该工程的 Godot 编辑器窗口，再重新生成。\n原始错误：${e.message}`
        }
      ],
      warnings: result.warnings
    };
  }

  return {
    ok: true,
    file,
    data,
    outDir,
    written,
    mainScene,
    placeholders,
    imported,
    warnings: result.warnings,
    todo: result.todo
  };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  const file = process.argv[2];
  if (!file) {
    console.log("用法：node src/compile.js <game.json>");
    process.exit(2);
  }

  const r = buildProject(file);
  if (!r.ok) {
    console.log(`[拒绝] ${file} 校验不通过，不生成任何东西：`);
    for (const e of r.errors) console.log(`  [${e.layer}] ${e.where} → ${e.msg}`);
    process.exit(1);
  }

  console.log(`PASS 编译 ${file}`);
  console.log(`  产物目录：${relToRoot(r.outDir)}/（主场景 ${r.mainScene}）`);
  for (const rel of r.written) console.log(`  + ${rel}`);
  // 占位图一个都不许静默：这是「美术还没做」的诚实标记，不是能交付的东西
  for (const p of r.placeholders) {
    console.log(`[占位] ${p.id} ${p.w}×${p.h} → 纯色图 ${p.hex}（source.kind=${p.kind}，没有真实素材文件）`);
  }
  if (r.imported) console.log("  资源导入完成（--import）");
}
