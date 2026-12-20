extends SceneTree
## 由 game-compiler 生成，请勿手改。
## 无头测试执行器：读 res://tests/checks.json，逐步执行，结果写 res://tests/result.json，
## 最后自己 quit。verify.js 靠「result.json 写出来了 + 进程自己退出」判断跑完，
## 不靠超时强杀——强杀会在析构时刷出一串假 ERROR。

var game: Node = null
var checks: Dictionary = {}
var cases: Array = []
var cases_done: Array = []
var engine_errors: Array[String] = []
## headless 下没有真实鼠标，viewport 认为鼠标不在窗口内，物理拾取会被整体跳过
## （Viewport::_process_picking 开头就是 if (!gui.mouse_in_viewport) return）。
## 实测这个标志会在帧间被重置，所以每推进一帧都要补发一次。
var mouse_point := Vector2.ZERO


func _initialize() -> void:
	_run()


func _keep_mouse() -> void:
	root.notification(Viewport.NOTIFICATION_VP_MOUSE_ENTER)


## 推进到「输入已分发 + 物理拾取已处理」为止。
## 必须同时等两类帧：
## - 输入分发走 process 帧；
## - Viewport::_process_picking() 只在物理帧跑（它开头就检查 gui.mouse_in_viewport）。
## headless 下 process 帧不封顶，几帧可能在一次物理 tick 之内跑完，
## 只等 process 帧的话点击事件会堆在 physics_picking_events 里没人消费。
func _settle(n: int) -> void:
	for i in n:
		_keep_mouse()
		await process_frame
		_keep_mouse()
		await physics_frame


func _run() -> void:
	# --script 模式下编译期认不出 autoload 单例，只能运行时按名字取
	game = root.get_node_or_null("Game")
	if game == null:
		_finish(false, "拿不到 autoload 单例 Game（project.godot 的 [autoload] 段不见了？）")
		return

	var f := FileAccess.open("res://tests/checks.json", FileAccess.READ)
	if f == null:
		_finish(false, "读不到 res://tests/checks.json")
		return
	var parsed: Variant = JSON.parse_string(f.get_as_text())
	f.close()
	if typeof(parsed) != TYPE_DICTIONARY:
		_finish(false, "checks.json 不是合法 JSON 对象")
		return
	checks = parsed
	cases = checks.get("cases", [])

	var canvas: Dictionary = checks.get("canvas", {})
	root.size = Vector2i(int(canvas.get("width", 960)), int(canvas.get("height", 540)))
	await _settle(3)

	for case in cases:
		await _run_case(case)

	_finish(true, "")


func _run_case(case: Dictionary) -> void:
	var case_id := str(case.get("id", "?"))
	var scene_id := str(case.get("scene", ""))
	var steps: Array = case.get("steps", [])
	var steps_out: Array = []
	var case_ok := true

	var err := change_scene_to_file("res://scenes/%s.tscn" % scene_id)
	if err != OK:
		_push_case(case_id, steps_out, false, "切到场景 %s 失败（错误码 %d）" % [scene_id, err])
		return
	await _settle(5)

	var index := 0
	for step in steps:
		index += 1
		var kind := str(step.get("type", ""))
		if kind == "input":
			await _do_input(step)
			steps_out.append({"index": index, "type": "input", "ok": true, "detail": _input_text(step)})
		elif kind == "wait":
			var ms := int(step.get("ms", 0))
			# 分帧等，边等边补发鼠标通知；一次 await 到底会让拾取标志在等待期间失效
			var left := ms / 1000.0
			while left > 0.0:
				var chunk := minf(left, 0.016)
				await create_timer(chunk).timeout
				_keep_mouse()
				left -= chunk
			await _settle(2)
			steps_out.append({"index": index, "type": "wait", "ok": true, "detail": "等待 %d ms" % ms})
		elif kind == "assert":
			var r := _do_assert(step)
			r["index"] = index
			r["type"] = "assert"
			if not bool(r.get("ok", false)):
				case_ok = false
			steps_out.append(r)
		else:
			case_ok = false
			steps_out.append({"index": index, "type": kind, "ok": false, "detail": "不认识的步骤类型 %s" % kind})

	_push_case(case_id, steps_out, case_ok, "")


func _push_case(case_id: String, steps_out: Array, ok: bool, note: String) -> void:
	var entry := {"id": case_id, "ok": ok, "steps": steps_out}
	if note != "":
		entry["note"] = note
	cases_done.append(entry)


func _input_text(step: Dictionary) -> String:
	var action := str(step.get("action", ""))
	var target := str(step.get("target", ""))
	if target != "":
		return "点击实体 %s（action=%s）" % [target, action]
	return "按键 %s" % action


func _do_input(step: Dictionary) -> void:
	var action := str(step.get("action", ""))
	var target := str(step.get("target", ""))
	if target != "":
		await _click_entity(target)
		return

	# 按键：按 action 名从 InputMap 取真实事件，照原样重放
	if not InputMap.has_action(action):
		engine_errors.append("InputMap 里没有动作 %s" % action)
		return
	var events := InputMap.action_get_events(action)
	if events.is_empty():
		engine_errors.append("动作 %s 没有绑定任何按键" % action)
		return
	var down: InputEvent = events[0].duplicate()
	down.set("pressed", true)
	Input.parse_input_event(down)
	await _settle(3)
	var up: InputEvent = events[0].duplicate()
	up.set("pressed", false)
	Input.parse_input_event(up)
	await _settle(3)


func _click_entity(entity_id: String) -> void:
	var node: Node2D = game.call("get_entity", entity_id)
	if node == null:
		engine_errors.append("要点击的实体 %s 在当前场景里不存在" % entity_id)
		return
	# 点碰撞体中心，而不是节点原点：Area2D 的原点在左上角，中心才是能拾取的地方
	var point := node.global_position
	var shape := node.get_node_or_null("CollisionShape2D")
	if shape != null:
		point = (shape as Node2D).global_position
	else:
		var poly := node.get_node_or_null("CollisionPolygon2D")
		if poly != null:
			point = (poly as Node2D).global_position

	# 先用鼠标移动事件把 viewport 的鼠标位置带到目标点，拾取才会往这里查
	for i in 6:
		var motion := InputEventMouseMotion.new()
		motion.position = point
		motion.global_position = point
		Input.parse_input_event(motion)
		await process_frame
		_keep_mouse()

	var down := InputEventMouseButton.new()
	down.button_index = MOUSE_BUTTON_LEFT
	down.pressed = true
	down.position = point
	down.global_position = point
	down.button_mask = MOUSE_BUTTON_MASK_LEFT
	Input.parse_input_event(down)
	await _settle(8)

	var up := InputEventMouseButton.new()
	up.button_index = MOUSE_BUTTON_LEFT
	up.pressed = false
	up.position = point
	up.global_position = point
	Input.parse_input_event(up)
	await _settle(8)


func _read_target(target: String) -> Dictionary:
	# 返回 { ok, value, text }；读不到就说清为什么读不到
	if target.begins_with("entity:"):
		var rest := target.substr(7)
		var dot := rest.find(".")
		if dot < 0:
			return {"ok": false, "text": "entity: 后面必须写成 实体id.属性，现在没有点号"}
		var eid := rest.substr(0, dot)
		var prop := rest.substr(dot + 1)
		var node: Node = game.call("get_entity", eid)
		if node == null:
			return {"ok": false, "text": "实体 %s 在当前场景里不存在（可能已切场景或被 reparent 掉）" % eid}
		if not node.has_method("get_prop"):
			return {"ok": false, "text": "实体 %s 没有 get_prop 方法" % eid}
		var v: Variant = node.call("get_prop", prop)
		if v == null:
			return {"ok": false, "text": "实体 %s 没有可断言的属性 %s" % [eid, prop]}
		return {"ok": true, "value": v, "text": "%s.%s = %s" % [eid, prop, str(v)]}

	if target.begins_with("var:"):
		var name := target.substr(4)
		return {"ok": true, "value": game.call("get_var_value", name), "text": "变量 %s = %s" % [name, str(game.call("get_var_value", name))]}

	if target.begins_with("count:"):
		var cid := target.substr(6)
		var n: int = game.call("count_children", cid)
		return {"ok": true, "value": n, "text": "容器 %s 下有 %d 个实体" % [cid, n]}

	if target == "scene:current":
		var sid: String = game.call("get_current_scene_id")
		return {"ok": true, "value": sid, "text": "当前场景 = %s" % sid}

	return {"ok": false, "text": "断言目标 %s 没有合法前缀（只支持 entity: / var: / count: / scene:current）" % target}


func _do_assert(step: Dictionary) -> Dictionary:
	var target := str(step.get("target", ""))
	var op := str(step.get("op", ""))
	var expected: Variant = step.get("value")

	var read := _read_target(target)
	if not bool(read.get("ok", false)):
		return {"ok": false, "target": target, "op": op, "expected": expected, "actual": null,
			"detail": "读不到断言目标：%s" % str(read.get("text", ""))}

	var actual: Variant = read.get("value")
	var passed := false
	match op:
		"lt":
			passed = _as_num(actual) < _as_num(expected)
		"gt":
			passed = _as_num(actual) > _as_num(expected)
		"eq":
			passed = _same(actual, expected)
		"neq":
			passed = not _same(actual, expected)
		_:
			return {"ok": false, "target": target, "op": op, "expected": expected, "actual": actual,
				"detail": "不认识的比较方式 %s" % op}

	var out := {
		"ok": passed,
		"target": target,
		"op": op,
		"expected": expected,
		"actual": actual,
		"read": str(read.get("text", ""))
	}
	if passed:
		out["detail"] = "通过：%s %s %s" % [str(read.get("text", "")), _op_text(op), str(expected)]
	else:
		out["detail"] = "失败：期望 %s %s %s，实际 %s（%s）" % [
			target, _op_text(op), str(expected), str(actual), str(read.get("text", ""))
		]
	return out


func _op_text(op: String) -> String:
	match op:
		"lt":
			return "<"
		"gt":
			return ">"
		"eq":
			return "=="
		"neq":
			return "!="
	return op


func _as_num(v: Variant) -> float:
	if typeof(v) == TYPE_BOOL:
		return 1.0 if v else 0.0
	return float(v)


func _same(a: Variant, b: Variant) -> bool:
	# JSON 读进来的数字一律是 float，和 GDScript 里的 int 比要按数值比，否则 3 == 3.0 会判假
	if typeof(a) == TYPE_BOOL or typeof(b) == TYPE_BOOL:
		return bool(a) == bool(b)
	if typeof(a) == TYPE_STRING or typeof(b) == TYPE_STRING:
		return str(a) == str(b)
	return _as_num(a) == _as_num(b)


func _finish(completed: bool, note: String) -> void:
	var all_ok := completed
	for c in cases_done:
		if not bool(c.get("ok", false)):
			all_ok = false

	var out := {
		"completed": completed,
		"ok": all_ok and engine_errors.is_empty(),
		"note": note,
		"cases": cases_done,
		"runnerErrors": engine_errors
	}

	var f := FileAccess.open("res://tests/result.json", FileAccess.WRITE)
	if f != null:
		f.store_string(JSON.stringify(out, "\t"))
		f.close()

	# 哨兵：verify.js 看到这一行 + 进程自己退出，才认定「跑完了」
	print("[runner] done ok=%s" % str(out["ok"]))
	quit(0 if bool(out["ok"]) else 1)
