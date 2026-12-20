# game-compiler 格式说明书（`schemaVersion: "0.1.0"`）

这份文件写给要产出或修改 `game.json` 的 AI / 开发者：一页讲清有哪些字段、什么能表达、什么不能表达。
权威定义是 `schema/game.schema.json` 与 `src/validate.js`；本文件是它们的可读摘要。

**一句话规则**：只能写下面列出的字段；没列出的字段一律禁止（除 `scenes[].name`、`scenes[].note`、`entities[].note`、`actions[].note` 外，没有 `note` / `remark` / 备注；其它对象仍然禁止 `note` / `remark` / 备注），所有引用必须指向真实存在的 id，所有 id 全局唯一且匹配 `^[a-z][a-z0-9_]*$`（小写字母开头，只含小写字母、数字、下划线）。

---

## 1. 顶层结构（11 个键，全部必填，一个不能多一个不能少）

| 键 | 类型 | 说明 |
|---|---|---|
| `schemaVersion` | 字符串 | 固定 `"0.1.0"` |
| `meta` | 对象 | `{ id, title, genre, canvas: { width, height } }`。`id` 匹配 `^[a-z][a-z0-9_]*$` 且同时是生成目录名；`title` 非空字符串；`genre` ∈ `action \| ui \| card`；`canvas` 为正整数（建议 960×540） |
| `direction` | 对象 | `{ palette, anti, mustKeep }`。`palette` 非空且不重复，元素为 `"#rrggbb"`；`anti` 非空字符串数组；`mustKeep` 可为空数组 |
| `vars` | 对象 | 变量声明表，没有写 `{}`。必须是对象（不是数组）；键是变量名，匹配 id 正则；值固定 `{ "type": "int", "initial": 整数 }`。所有 `setVar.name` / `onVar.name` 引用的变量都必须在这里声明 |
| `assets` | 数组 | 素材，没有写 `[]` |
| `entities` | 数组 | 实体，至少 1 个 |
| `actions` | 数组 | 动作，没有写 `[]` |
| `areas` | 数组 | 空间判定区域，没有写 `[]` |
| `rules` | 数组 | 规则，没有写 `[]` |
| `scenes` | 数组 | 场景，至少 1 个 |
| `tests` | 数组 | 自动测试，至少 1 条 |

`id` 规则适用于 `meta.id` 与 `assets` / `entities` / `actions` / `areas` / `rules` / `scenes` / `tests` 里的 `id`：全局唯一，全部匹配 `^[a-z][a-z0-9_]*$`（只许小写字母、数字、下划线，不许连字符、不许大写、不能以数字开头）。

方向性的 `direction` 只做视觉约束记录；`palette` / `anti` / `mustKeep` 必须自洽（如 `palette` 用 `"#rrggbb"`）。

---

## 2. 素材 `assets[]`

每个 `{ id, kind: "sprite", source, spec }`。

`source` 三选一，字段严格互斥：

| kind | 必填字段 | 禁止字段 |
|---|---|---|
| `file` | `kind`, `path`（如 `"assets/xxx.png"`） | `prompt` `model` `seed` `version` `desiredFrom` |
| `ai` | `kind`, `prompt`, `model`, `seed`（非负整数）, `version`（正整数） | `path` `desiredFrom` |
| `placeholder` | `kind`, `prompt`, `desiredFrom` ∈ `ai \| web \| manual` | `path` `model` `seed` `version` |

- `prompt` 只写画的内容，不写像素风 / 透明底 / 描边粗细（风格放 `direction`）。
- `spec` 五项全部必填：`size:[宽,高]`（均 >0）、`anchor:[x,y]`（0~1）、`transparent` 布尔、`framesPerRow` 正整数、`directions` 正整数。
- 被 `sprite` 引用的素材必须存在；定义了没人引用的素材会出警告。

---

## 3. 实体 `entities[]`

每个 `{ id, kind, name, note?, components }`。`name` 非空；`id` 不能叫 `screen`（保留字）。

`kind` 五选一：`character` / `button` / `label` / `card` / `container`。

- `note`（可选）：实体自由批注，≤200 字的非空字符串。纯元数据：不进 Godot、不参与断言、不改变运行行为；由作者在画布右键填写，写给 AI 看：这是什么、干什么用、别乱动什么。**AI 生成或新增实体时建议写一句**说明它是什么 / 用途，别乱写；改动实体作用时同步更新 `note`。

### 3.1 `components` 的五个可选组件

**`layout`（必填）**：`{ parent, anchor: { h, v }, offset: [x,y], size: [宽,高], z, rotation? }`

- `parent`：`"screen"` 或另一个已存在的实体 id（可以是 container）；禁止成环。
- `anchor.h` ∈ `left | center | right`，`anchor.v` ∈ `top | center | bottom`。
- `offset` 是相对锚点的偏移；`size` 均 >0；`z` 是整数层级。
- `rotation`（可选，number，-360~360，度，顺时针为正，绕矩形中心，默认 0）：只有带 `sprite` 的实体可非 0；写 0 可省略。0.1.0 新增可选字段，旧文件不用改。
- **位置只用 anchor + offset + size 表达，禁止绝对像素坐标**。按 anchor + offset + size 算出的矩形不要超出画布（越界会给警告）。

**`sprite`（可选）**：`{ assetId: 已存在的素材 id, frame: 非负整数 }`

**`collider`（可选）**：`{ shape, offset: [x,y], 形状字段 }`，形状字段严格互斥：

- `rect`：必须 `size:[宽,高]`；禁止 `radius` `angleStart` `angleEnd`
- `circle`：必须 `radius > 0`；禁止 `size` `angleStart` `angleEnd`
- `sector`：必须 `radius > 0`, `angleStart`, `angleEnd`（度；0 度朝右、顺时针为正；`angleEnd > angleStart`）；禁止 `size`

**`stats`（可选）**：`{ hp?: 数字≥0, speed?: 数字≥0 }`，至少一个键，只许这两个键。

**`text`（可选）**：`{ content: 非空字符串, size: >0, color: "#rrggbb" }`

> `container` 只能有 `layout`，不能带 `sprite` / `text` / `collider`。

---

## 4. 区域 `areas[]`

每个 `{ id, shape, attachTo, followFacing: 布尔, offset: [x,y], 形状字段 }`。

- `attachTo` 必须是已存在的实体 id（区域挂在它身上）。
- 形状字段与 `collider` 同样互斥：`sector` 要 `radius` + `angleStart` + `angleEnd`；`rect` 要 `size`；`circle` 要 `radius`。
- 区域平时 `monitoring = false`，只有引用它的动作进入 `active` 阶段才打开判定。

---

## 5. 动作 `actions[]`

每个 `{ id, owner, duration, phases, keyframes, input?, note? }`。

- `owner`：已存在的实体 id（动作动画挂在该实体下）。
- `duration > 0`。
- `phases` 必须恰好 3 段、固定顺序 `windup → active → recover`，每段 `{ name, start, end, areas? }`：
  - 第一段 `start` 必须为 `0`；每段 `end > start`；前段 `end` 等于后段 `start`；第三段 `end` 必须等于 `duration`。
  - 只有 `active` 可以带 `areas`（非空、不重复、区域 id 必须存在）；`windup` / `recover` 禁止出现 `areas`。
- `keyframes` 数组（可为 `[]`）：每个 `{ t, target, prop, v }`
  - `0 ≤ t ≤ duration`；`target` 是 `"@self"` 或已存在实体 id；
  - `prop` ∈ `offsetX | offsetY | scale | alpha`；`v` 是数字。
- `input`（可选）：输入动作名（正则同 id，如 `"attack"`），测试里 `{ "type":"input", "action":"attack" }`（不带 target）就是触发它。
- `note`（可选）：动作自由批注，≤200 字的非空字符串，写给 AI 看：这条动作 / 这段位移想表达什么。纯元数据：不进 Godot、不参与断言、不改变运行行为；**AI 不要删除或乱改作者写的 `note`**。

---

## 6. 规则 `rules[]`

每个 `{ id, when, do, once }`，`once` 为布尔。

### 6.1 `when`：四种事件，字段严格互斥

| 事件 | 字段 | 约束 |
|---|---|---|
| `area.enter` | `event`, `area`, `target` | `area` 为已存在区域 id，`target` 为已存在实体 id |
| `onPress` | `event`, `target` | `target` 的 `kind` 必须是 `button` 或 `card` |
| `onSpawn` | `event`, `target` | `target` 为已存在实体 id；实体进树（`_ready`）时触发 |
| `onVar` | `event`, `name`，可选 `op`+`value`（必须成对），可选 `target` | `name` 必须是 `vars` 里声明过的变量；`op` ∈ `eq \| lt \| lte \| gt \| gte`；`value` 为整数 |

- 只有 `area.enter` 能带 `area`；只有 `onVar` 能带 `name` / `op` / `value`。
- **只有 `when` 里有 `target` 字段时，`do` 里才可以用 `"$target"` 引用它。**

### 6.2 `do`：非空数组，每项 `type` 八选一

每项字段严格互斥：只许下表列出的字段，多带或漏带都会报错。

| type | 字段 | 说明 |
|---|---|---|
| `damage` | `target: "$target"`, `amount > 0` | 扣目标 `stats.hp` |
| `shake` | `amp ≥ 0`, `duration > 0`（无 `target`） | 屏幕震动 |
| `setVar` | `name: 已声明变量`, `op: "set" \| "add" \| "sub"`, `value: 整数` | 改变量，会触发 `onVar` |
| `playAction` | `target: "$target"`, `action: 已存在动作 id` | 播放目标拥有的动作（`owner` 要匹配） |
| `say` | `target: "$target"`, `text: 非空字符串` | 写 `say_log`，有 Label 子节点时改其文字 |
| `goto` | `scene: 已存在场景 id`（无 `target`） | 切换当前场景 |
| `setVisible` | `target: "$target"`, `visible: true \| false` | 改可见性 |
| `reparent` | `target: "$target"`, `parent: "screen" \| 已存在实体 id` | 换父级；换完实体仍在 `Game.entities` 注册表内，`parent_id` 同步更新 |

---

## 7. 场景与测试 `scenes[]` / `tests[]`

### 7.1 `scenes[]`

每个 `{ id, name?, note?, entities: [实体id...], background: "#rrggbb" }`：`entities` 不重复、都存在；**允许空数组 `[]`**（只用于作者在画布上新建、还没放实体的空场景）。**AI 生成或补全场景时不要留空**：每个场景至少放一个实体，除非作者明确要求空场景。

- `name`（可选）：场景短显示名，≤20 字，非空字符串。画布场景下拉显示它。
- `note`（可选）：场景自由批注，≤200 字，非空字符串。写给作者和 AI 看：这个场景是干什么的、别乱动什么。
- 两者都是**纯元数据**：不进 Godot、不参与断言、不改变运行行为；validate 只查类型与长度。老文件不写也能跑。
- 全文件的自由文本豁免仅限：`scenes[].name`、`scenes[].note`、`entities[].note`、`actions[].note`；其它任何对象仍然禁止 `note` / `remark` / 备注之类字段，也不许用它们绕过校验。
- 让 AI 生成场景时，**默认必须写 `name` 和 `note`**；作者有想法可直接手填或覆盖。改动场景内容时，要求 AI 同步更新 `note`。

### 7.2 `tests[]`

每个 `{ id, scene: 已存在场景 id, steps: [...] }`，`steps` 非空。每步三选一：

- `input`：`{ "type":"input", "action": "...", "target"?: "实体id" }`
  - 带 `target`：点击该实体，该实体必须有 `onPress` 规则响应（动作名固定写 `press`）。
  - 不带 `target`：触发某个动作的 `input` 字段，必须有 `action` 的 `input` 等于该名字。
- `wait`：`{ "type":"wait", "ms": 非负整数 }`
- `assert`：`{ "type":"assert", "target": 断言目标, "op": "lt"|"gt"|"eq"|"neq", "value": 期望值 }`

`assert` 的 `target` **必须带前缀，只有四种合法写法**：

| 写法 | 含义 | `value` 类型 |
|---|---|---|
| `entity:<id>.<属性>` | 属性只能是 `hp \| speed \| visible \| z \| offsetX \| offsetY \| alpha \| frame` | `visible` 用布尔，其余用数字 |
| `var:<变量名>` | 变量当前值 | 整数 |
| `count:<container 实体 id>` | 该容器下当前有多少实体 | 非负整数；目标实体 `kind` 必须是 `container` |
| `scene:current` | 当前场景 id | 已存在的场景 id 字符串 |

**每条测试必须断言真实的状态变化**，不要写永远成立的断言（如 `alpha eq 1`）。

---

## 8. 运行语义（写 `tests` 前必读）

- 可点击实体（`button` / `card`）：先 `input press <实体id>`，再 `wait` **至少 50–100ms** 让它处理点击，然后断言。
- 只有动作的 `active` 阶段才打开区域判定；`wait` 的毫秒数必须覆盖到 `active` 阶段。
- `onSpawn` 在实体 `_ready` 里执行，可用来做初始隐藏（`setVisible false`）。
- `damage` 真实扣目标的 `hp`；`setVar` 真实改变变量；`setVisible` 改变 `visible`；`goto` 切换当前场景。
- `count:<容器id>` 统计 `layout.parent` 指向该容器的实体个数；`reparent` 可以把实体移进/移出容器。
- `setVisible` / `damage` / `playAction` / `say` / `reparent` 都只能作用于 `$target`，即 `when.target` 指向的那个实体。要给别的实体改可见性，用 `onPress` → `setVar`，再用带 `target` 的 `onVar` 规则去改。
- `onVar` 规则不带 `target` 时挂在第一个实体上；带 `target` 时只在那个实体上执行。
- `reparent` 后实体仍在 `Game.entities` 注册表内，meta `parent_id` 同步为新父级；`count:新父容器` 会算上它，`count:旧父容器` 不会。
- 关键帧动画的最后一个值会保持；动作播完后 `offsetX` / `offsetY` 等仍可断言。
- 实体的 `offsetX` / `offsetY` 是相对出生位置的偏移，不是绝对坐标。

---

## 9. 当前表达不了的东西（暂不支持）

以下能力**暂不支持**，不要试图用现有字段硬凑：

- **任何自定义代码**：GDScript / JS / HTML / 内联脚本一律不能写进 `game.json`。
- **绝对像素坐标**：位置只能用 `anchor + offset + size`；没有自由拖拽坐标字段。
- **规则事件只有 4 种**：`area.enter`、`onPress`、`onSpawn`、`onVar`。不支持按键事件规则、区域离开/持续停留事件、碰撞事件、定时器事件、场景加载完成事件。
- **条件与分支**：没有 `if / else`、逻辑组合（and / or / not）、规则优先级、循环、随机数；`onVar` 只支持单个变量与单个比较。
- **变量只有整数**：不支持布尔 / 字符串 / 浮点 / 数组 / 字典变量；没有局部变量。
- **动作固定三段式**（`windup → active → recover`）：不支持任意阶段数、动作混合/打断/取消、播放速度、循环、冷却、资源消耗表。
- **关键帧只支持 4 个属性**：`offsetX`、`offsetY`、`scale`、`alpha`。不支持 `rotation`、可见性关键帧、帧动画播放、缓动曲线自定义、逐帧事件；`framesPerRow` / `directions` 只是素材规格声明，运行时没有序列帧播放器与朝向切换。
- **场景与镜头**：只有 `shake` 震屏；不支持相机跟随/缩放/边界、多镜头、视差滚动。
- **物理与移动**：`stats.speed` 只是数值，不支持重力、碰撞体阻挡、物理推挤、寻路、持续碰撞伤害、平台跳跃控制。
- **音频**：没有音效、音乐、音量字段。
- **文本与输入**：没有文本输入框、按钮文本编辑、富文本、字体资源；`text` 只有 `content / size / color`。
- **界面布局**：只有锚点 + 偏移 + 尺寸；不支持自动换行布局、列表、滚动、嵌套滚动、动画过渡、主题样式。
- **卡牌原语**：没有牌堆 / 抽牌 / 洗牌 / 手牌上限 / 费用校验 / 回合制的内置规则，只能用实体、变量和规则手工模拟。
- **断言能力有限**：只能断言 `entity.hp/speed/visible/z/offsetX/offsetY/alpha/frame`、`var`、`count`、`scene:current`；不能断言文本内容、动作进度、时间、随机结果或 `say_log` 内容。
- **存档与外部交互**：没有文件读写、存档、网络请求、多玩家、平台 SDK。
- **素材处理**：不能做九宫格拉伸、切片、裁剪、混合模式、着色器；素材只能是单张 `sprite`（`source.kind = file | ai | placeholder`）。
- **画布编辑器与界面**：P0 没有任何可视化编辑界面，全部是命令行 + JSON。
- **多语言 / 本地化**、**多分辨率自适应规则**（画布尺寸固定写在 `meta.canvas`）。

---

## 10. 来源标记 `provenance`（顶层可选）

顶层可以带一个可选的 `provenance` 对象（老文件不写也合法），用来把「人定 / AI 补 / 已确认」写进文件，并让 validate 能抓「锁定的字段被改了」：

```json
"provenance": {
  "origin": {
    "/meta/title": "human",
    "/entities/3/components/layout/offset": "ai"
  },
  "locked": {
    "/meta/title": "暗夜试炼",
    "/scenes/0/background": "#0b0d12"
  }
}
```

- `provenance` 只允许 `origin` / `locked` 两个键，多出别的键会报错；两者都可省略或为空对象。
- `origin`：字段来源表，可为空对象。key 是 JSON Pointer（RFC 6901：以 `/` 开头，`~1` 表示 `/`，`~0` 表示 `~`）；value 只能是 `"human"`（人定）/ `"ai"`（AI 补）/ `"confirmed"`（已确认）。
- `locked`：锁定字段表，可为空对象。key 是 JSON Pointer；value 是锁定时的期望值（任意 JSON 值，按深比较）。validate 会拿当前值和期望值深比较，不相等就报错（例如 `锁定字段 /entities/2/components/layout/offset 被改动：锁定 [...]，现在 [...]`）。
- `locked` 的每个 key 必须也出现在 `origin` 里，且来源为 `"human"` 或 `"confirmed"`；`origin` 是 `"ai"` 的字段不能锁定。
- 所有指针必须指向文档里真实存在的字段：不能指向根，不能指向 `provenance` 自身或其内部，也不能指向不存在的字段。
- 纯元数据：不进 Godot、不参与断言、不改变运行行为；`schemaVersion` 仍为 `"0.1.0"`。

### 10.1 AI 规则（生成或修改 game.json 时必须遵守）

- **不许改动 `locked` 指向的值**；也不许改动 `provenance` 本身（包括 `origin` / `locked` 表）。
- **标为 `human` 或 `confirmed` 的字段不得改动**（除非用户明确要求；用户/画布修改后会负责重新锁定）。
- AI 新建或补全的字段，在 `origin` 里用 JSON Pointer 指向它并标 `"ai"`，例如 `"/scenes/1/name": "ai"`。
- 老文件没有 `provenance` 也合法；用户没有要求时，不要凭空创建或改动 `provenance`。
