# game-compiler

游戏意图编译器（v0.1.0）：用一份规矩很严的 `game.json` 描述 2D 游戏，经校验后编译成可运行的 Godot 4.3 工程，并自动跑无头测试。

内置本地浏览器工作台：新建工程向导、画布编辑、素材管理、动作线/折线绘制、批注、AI 对话（多 Agent 适配）、一键生成与直接试玩。`game.json` 是唯一数据源；服务只监听 `127.0.0.1`，不联网上传。

---

## 1. 环境要求

| 依赖 | 版本 / 说明 |
|---|---|
| Node.js | 20+（项目是 ESM，`package.json` 里有 `"type": "module"`） |
| Godot | **必须 4.3.stable**；命令行/无头测试用 `_console.exe`，编辑器与试玩用标准 GUI 版 |
| npm 依赖 | 只有 `ajv`、`ajv-formats` |

Godot 路径查找顺序（`GODOT_BIN` / `GODOT_EDITOR`）：

1. 环境变量优先；
2. 未设置时自动找 `tools/godot/Godot_v4.3-stable_win64_console.exe` 与 `tools/godot/Godot_v4.3-stable_win64.exe`；
3. 都没有时命令行环境请手动导出：

```bash
export GODOT_BIN="/path/to/Godot_v4.3-stable_win64_console.exe"
"$GODOT_BIN" --version
# 期望输出：4.3.stable.official.77dcf97d8
```

> 普通 `Godot_v4.3-stable_win64.exe` 在后台不吐 stdout，拿不到任何结果，**命令行必须用 `_console.exe`**。
> 素材库目录可用 `MATERIAL_ROOT` 指定，未设置时自动查 `tools/素材夹`。

---

## 2. 安装

```bash
git clone <本仓库地址> game-compiler
cd game-compiler
npm install
```

装完只有 `ajv` 和 `ajv-formats` 两个直接依赖，没有别的。也可以在 Release 里下载已带 `node_modules` 的便携 zip，解压即用。

---

## 3. 本地面板（推荐入口）

Windows 10/11 下双击 `启动面板.vbs`（无黑框）或 `启动面板.cmd`（排错用，可看报错），也可以命令行启动：

```bash
node src/server.js
```

浏览器打开 `http://127.0.0.1:7788`（启动脚本会自动打开）。停止服务可点右上角「停止服务」或关掉启动窗口。默认端口固定为 7788；需要换端口时直接跑 `PORT=7799 node src/server.js`（cmd 用 `set PORT=7799 && node src\server.js`）并手动访问 `http://127.0.0.1:7799`。

### 3.1 首页与新建工程

- 「我的游戏工程」列出 `projects/` 下的工程，可进入工作台或删除。
- 「+ 新建工程」内置 5 种起步模板：动作（action）、平台跳跃（platformer）、界面（ui）、卡牌（card）、视觉小说（visual-novel），对应文件在 `examples/starters/`，创建时会复制并校验成新工程的 `game.json`。
- 给同伴的完整上手说明见 [`使用说明-同伴版.md`](使用说明-同伴版.md)。

### 3.2 工作台

- **立项书 / 场景 / 素材**：编辑需求草稿；切换、新建场景；新建素材、上传本地 PNG、从本机素材夹添加及绑定占位图。
- **画布**：拖拽摆放、缩放、旋转实体；选中后改坐标/尺寸/层级/属性；撤销/重做；保存带冲突检测（磁盘被外部修改时选择重载、覆盖或取消）。
- **动作线 / 折线**：给带布局的实体画直线移动或最多 12 个拐点的折线路径（单程 / 闭合 / 往返），自动生成关键帧动作。
- **批注**：给实体或动作写批注（`actions[].note`），输入 500ms 自动保存，点空白立即落盘；批注是纯元数据，不进入编译产物。
- **AI 对话**：自动检测本机已安装/已登录的 Agent CLI（qoder / claude / codex / gemini / custom），可切换 Agent 与模型；没装 CLI 也能「生成提示词」复制给外部 AI，再「校验并写回」。
- **顶栏运行**：`只检查`（validate）、`生成`（compile）、`生成+自动测试`（compile + verify 无头测试）、`开始游玩`（直接用 Godot 打开上次生成的游戏窗口）、`打开 Godot`（编辑器打开产物工程）、`打开文件夹`。

---

## 4. 命令行工具

以下命令都在 `game-compiler/` 目录下运行，Godot 相关命令需先按第 1 节设置 `GODOT_BIN` 或放好 `tools/godot/`。

### 4.1 校验：`src/validate.js`

结构校验（JSON Schema）+ 语义校验（引用、时序、断言目标等），不调用 Godot。

```bash
node src/validate.js examples/01-ui-menu.game.json
```

输出示例（PASS 时退出码 0，失败退出码 1，并逐条打印 `[结构] / [引用] / [时序]` 错误）：

```
PASS examples/01-ui-menu.game.json
[待办] 本项目还有 1 个素材未实现：
  1. ui_btn_bg  240×64  期望 AI 生成   "一个圆角矩形按钮底板，中间留出放文字的空位"
```

可以一次传多个文件：

```bash
node src/validate.js examples/01-ui-menu.game.json examples/02-attack.game.json examples/03-card-battle.game.json
```

### 4.2 编译：`src/compile.js`

把一份 `game.json` 生成完整的 Godot 4.3 工程到 `dist/<meta.id>/`，并自动跑一次 `--import`。

```bash
node src/compile.js examples/02-attack.game.json
```

输出示例（退出码 0）：

```
PASS 编译 examples/02-attack.game.json
  产物目录：dist/demo_attack/（主场景 main）
  + assets/spr_player.png
  + assets/spr_slime.png
  + scripts/action_data.gd
  + resources/atk_slash.tres
  + scripts/game.gd
  + scenes/main.tscn
  + scripts/player.gd
  + scripts/enemy.gd
  + scripts/hb_slash.gd
  + project.godot
[占位] spr_player 48×64 → 纯色图 #12121f（source.kind=file，没有真实素材文件）
[占位] spr_slime 48×48 → 纯色图 #e94560（source.kind=ai，没有真实素材文件）
  资源导入完成（--import）
```

说明：

- 没有真实图片的素材会生成纯色占位图，并在输出里用 `[占位]` 标出。
- `dist/` 是产物目录，随时可删，**禁止手改**，必须能由源文件重新生成。

### 4.3 无头验证：`src/verify.js`

重新编译（可用 `--no-compile` 跳过）后，用 Godot 无头模式跑 `game.json` 里的 `tests`，逐步骤打印断言结果，并把报告写到 `reports/<meta.id>.json`。

```bash
node src/verify.js examples/01-ui-menu.game.json
```

输出示例（全部通过退出码 0，任何失败退出码 1）：

```
PASS examples/01-ui-menu.game.json
  退出码 0，用时 1020 ms，哨兵 有
  用例 t_start_switches_scene：通过
      ok 第 1 步 assert：通过：当前场景 = menu == menu
      ok 第 2 步 input：点击实体 btn_start（action=press）
      ok 第 3 步 wait：等待 100 ms
      ok 第 4 步 assert：通过：当前场景 = game == game
  [占位] ui_btn_bg 240×64 → 纯色图 #12121f
  报告：reports/ui_menu_demo.json

全部通过（1 个）
```

一次验证多个：

```bash
node src/verify.js examples/01-ui-menu.game.json examples/02-attack.game.json examples/03-card-battle.game.json
```

注意：验证器不只靠退出码判断——它逐行扫描 Godot 输出里的 `ERROR:` / `SCRIPT ERROR:` / `WARNING: ext_resource`，所以「退出码 0 但资源加载失败」也会被判失败。

### 4.4 生成提示词：`src/ai-prompt.js`

把一句需求变成一份 12–14KB 的完整提示词：角色说明 + 格式规范全文 + 硬性要求 + 按关键词选出的一个示例（few-shot）。只输出文字，不带图。

```bash
node src/ai-prompt.js "做一个横版攻击场景：玩家在左侧，敌人在右侧，攻击是三段式"
```

可选参数：`--genre action|ui|card` 强制指定示例品类，`--example <文件名或编号>` 指定具体示例。

输出是完整提示词正文，开头类似：

```
你是游戏实现者。你的唯一任务是把用户需求写成一个严格合法的 game.json 设计文件。
你只许输出 game.json，禁止输出任何代码（GDScript、JavaScript、HTML 等一律不要）。

## 用户需求
做一个横版攻击场景：玩家在左侧，敌人在右侧，攻击是三段式
...
```

把输出整段复制给任意 AI，让它按格式产出 `game.json`。

### 4.5 自动闭环：`src/ai-loop.js`

读提示词 → 调 OpenAI 兼容接口拿 JSON → `validate` → 不过就把错误原文连同需求、上一版 JSON 一起回传重试（最多 3 次）→ 过了就 `compile` + `verify`。每次尝试的提示词、模型原始回复和 `game.json` 都按时间戳归档在 `runs/<时间戳>/`。

```bash
export AI_API_URL="https://<你的接口>/v1/chat/completions"
export AI_API_KEY="<你的 key>"
export AI_MODEL="<模型名>"
# 可选：AI_API_BASE（与 AI_API_URL 二选一）、AI_TIMEOUT_MS（默认 180000）、AI_API_HEADERS
node src/ai-loop.js "做一个横版攻击场景，玩家在左侧，敌人在右侧，攻击是三段式"
```

也可以看用法：

```bash
node src/ai-loop.js --help
```

输出：

```
用法：node src/ai-loop.js "<用户需求>" [--genre action|ui|card] [--example <示例>] [--runs-dir <目录>]
环境变量：AI_API_URL（或 AI_API_BASE）/ AI_API_KEY / AI_MODEL，可选 AI_TIMEOUT_MS、AI_API_HEADERS
统计口径：一次需求算一次尝试，3 次尝试内通过 validate + verify 算成功，超过算失败。
```

退出码：`0` 成功；`1` 3 次内未通过或模型调用失败；`2` 用法或环境配置错误。

> 不想配 API 时，走 4.6 的手工闭环即可。

### 4.6 手工验收：`src/accept.js`（不配 API 时用）

把 AI 返回的内容（带不带 ```json 包裹、前后有没有解释文字都行）存成文件，它自动剥离包裹，再串行跑 `validate → compile → verify`。

```bash
node src/accept.js runs/manual/candidates/q1.json runs/manual/candidates/q2.json runs/manual/candidates/q3.json
```

输出示例（全部通过退出码 0，否则退出码 1，并打印失败步骤末尾 14 行原文）：

```
✓ runs/manual/candidates/q1.json  [id=forest_echo_menu]
   ok  validate
   ok  compile
   ok  verify
...
====================================================
验收汇总：3/3 通过
  PASS  runs/manual/candidates/q1.json
  PASS  runs/manual/candidates/q2.json
  PASS  runs/manual/candidates/q3.json
====================================================
```

---

## 5. 从零跑通全部命令

```bash
cd game-compiler
npm install
export GODOT_BIN="/path/to/Godot_v4.3-stable_win64_console.exe"

# 1. 校验三个示例
node src/validate.js examples/01-ui-menu.game.json examples/02-attack.game.json examples/03-card-battle.game.json

# 2. 编译其中一个
node src/compile.js examples/02-attack.game.json

# 3. 无头验证三个示例
node src/verify.js examples/01-ui-menu.game.json examples/02-attack.game.json examples/03-card-battle.game.json

# 4. 生成一份提示词
node src/ai-prompt.js "做一个横版攻击场景"

# 5. 自动闭环（需配 API 环境变量；不配则跳过，用第 6 步）
node src/ai-loop.js --help

# 6. 不配 API 的手工闭环验收
node src/accept.js runs/manual/candidates/q1.json runs/manual/candidates/q2.json runs/manual/candidates/q3.json
```

期望：1、2、3、6 全部退出码 0；4 打印出以「你是游戏实现者」开头的提示词。编译出的 Godot 工程在 `dist/<id>/`，用 Godot 4.3 编辑器打开 `project.godot` 即可运行主场景。

---

## 6. 目录结构

```
game-compiler/
├── README.md                     本文件
├── 使用说明-同伴版.md             给同伴的上手说明（配合便携包）
├── AGENTS.md                     给 AI 看：格式说明书（含暂不支持清单）
├── agent.config.json             面板 AI 通道配置（默认 qoder）
├── 启动面板.vbs / 启动面板.cmd    双击启动本地面板
├── package.json / package-lock.json
├── public/
│   ├── projects.html             首页：工程列表与新建向导
│   └── workspace.html            工程工作台：画布、素材、动作线/折线、批注、AI 对话
├── schema/game.schema.json       唯一的格式定义（JSON Schema draft 2020-12）
├── examples/                     三个参考示例 + starters/ 五种新建工程模板
├── src/
│   ├── server.js                 本地服务（127.0.0.1）+ 静态页面 + JSON API
│   ├── validate.js               结构 + 语义校验
│   ├── compile.js                game.json → Godot 4.3 工程
│   ├── verify.js                 调 Godot 无头跑 tests
│   ├── ai-prompt.js              生成提示词
│   ├── ai-loop.js                调模型 + 失败回传重试 + 落盘归档
│   ├── accept.js                 手工验收：validate → compile → verify
│   ├── agent-adapters.js         本机 Agent CLI 适配器
│   └── starters.js               新建工程模板生成
├── targets/godot/
│   ├── reference/                Godot 4.3 自己序列化的格式样本（只读）
│   └── templates/                .tscn / .tres / .gd 模板
├── projects/                     你的工程（game.json + assets；运行产物不进版本库）
├── dist/                         编译产物，随时可删
├── reports/                      验证报告 <id>.json
├── runs/                         提示词与模型回复归档
└── logs/                         本地服务日志
```

`node_modules/`、`projects/*`、`dist/`、`reports/`、`runs/`、`logs/`、`.godot/`、`tools/` 与 `*.bak` 已写入 `.gitignore`。

---

## 7. 格式冻结线（硬规定）

`schemaVersion` 定为 `0.1.0`，在 Step 3 验收通过时冻结。

**此后只允许两种变更：**

- 加可选字段（不破坏已有文件）
- 加语义校验规则（更严不算破坏）

**禁止：** 删字段、改字段类型、改必填性、改枚举值、改断言语法。

必须突破冻结时：升到 `0.2.0` 并写迁移脚本。

**理由：** Step 4 之后所有生成的 Godot 工程都基于这份格式，格式一改，之前生成的工程全废，而那时已经没有「重生成一遍就没事」的便宜了。

同一份声明也写在 `schema/game.schema.json` 的 `$comment` 里，让 AI 每次读 schema 都能看到。格式字段逐项说明见 `AGENTS.md`。
