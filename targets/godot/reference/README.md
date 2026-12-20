# Godot 4.3 格式样本（reference）

**这个目录不是游戏，是"格式字典"。**

AI 需要生成 `.tscn` / `.tres` / `.gd` 时，必须照这里的写法抄字段，**不许凭记忆自由拼**。
`.tscn` 是 Godot 的私有文本格式，错一个字段工程就打不开；有样本时 AI 只是在改数值，成功率完全不同。

## 版本

- Godot **4.3.stable.official.77dcf97d8**
- 锁死这个版本。`.tscn` 在小版本之间有差异，换版本号等于换格式。

## 目录

```
project.godot            项目定义（含 3 个输入动作 move_left / move_right / attack）
scenes/player.tscn       CharacterBody2D + Sprite2D + CollisionShape2D + AnimationPlayer
scenes/attack_area.tscn  Area2D + CollisionPolygon2D（扇形，12 段折线）
resources/attack_data.gd 自定义 Resource 脚本（品类扩展字段的落法）
resources/attack.tres    该 Resource 的实例（三段相位 duration=0.6）
scripts/player.gd        实体脚本：移动、播动作、生成攻击范围
assets/*.png             48×64 纯色占位图
tools/gen_reference.gd   生成脚本：以上文件都是 Godot 自己序列化出来的，不是手写
```

## 这些文件是怎么来的

不是手写的，是让 Godot 自己保存出来的，所以格式一定是官方正确写法：

```bash
cd targets/godot/reference
"<GODOT_BIN>" --headless --path . --import
"<GODOT_BIN>" --headless --path . --script res://tools/gen_reference.gd
```

改样本时也走这条路（改 `tools/gen_reference.gd` 再重跑），不要手动编辑 `.tscn`。

## 样本里已经体现的关键写法（编译器必须照着做）

| 要表达的东西 | 在样本里长什么样 |
|---|---|
| 节点挂脚本 | `script = ExtResource("1_xxx")` 写在 `[node]` 段下 |
| 子节点归属 | `[node name="Sprite2D" type="Sprite2D" parent="."]` |
| 内嵌形状 | `[sub_resource type="RectangleShape2D"]` + `shape = SubResource(...)` |
| 动画 | `[sub_resource type="Animation"]` → `[sub_resource type="AnimationLibrary"]` → `libraries = {"": SubResource(...)}` |
| 按帧分相位 | 轨道的 `times` 用 `PackedFloat32Array(0, 0.2, 0.3, 0.6)`，正好是 windup/active/recover 的分界 |
| 扇形范围 | `CollisionPolygon2D.polygon`，12 段折线 = 圆心 + 13 个圆周点 |
| 跨文件引用 | `attack_area_scene = ExtResource("2_xxx")`、`attack_data = ExtResource("3_xxx")` |
| 品类扩展字段 | `.tres` 里靠 `script = ExtResource(...)` 挂自定义 Resource |

## 一条禁令

**不许在这个目录里放任何 AI 自己编的文件。** 样本必须由 Godot 保存产生。编出来的样本只有文件名对、格式错，后面整条链路都会建在假样本上。
