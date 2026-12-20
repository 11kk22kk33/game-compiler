extends Node
## 由 game-compiler 生成，请勿手改。
## 全局单例（autoload）：变量表、实体注册表、规则动作的实现。

var vars := {
{{VAR_INIT}}
}
var entities := {}
var say_log: Array[String] = []
var scene_paths := {
{{SCENE_PATHS}}
}


func register(id: String, node: Node, parent_id: String) -> void:
	entities[id] = node
	node.set_meta("parent_id", parent_id)


func unregister(id: String) -> void:
	entities.erase(id)


func get_entity(id: String) -> Node2D:
	return entities.get(id, null)


func count_children(container_id: String) -> int:
	var n := 0
	for id in entities:
		var node: Node = entities[id]
		if str(node.get_meta("parent_id", "")) == container_id:
			n += 1
	return n


func get_var_value(var_name: String) -> int:
	return int(vars.get(var_name, 0))


func set_var_value(var_name: String, op: String, value: int) -> void:
	var cur := get_var_value(var_name)
	match op:
		"set":
			cur = value
		"add":
			cur += value
		"sub":
			cur -= value
	vars[var_name] = cur
	_notify_var_changed(var_name)


func _notify_var_changed(var_name: String) -> void:
	for node in entities.values():
		if node.has_method("_on_var_changed"):
			node._on_var_changed(var_name)


func apply_damage(node: Node, amount: float) -> void:
	if node == null:
		return
	var stats: Dictionary = node.get("stats")
	if stats.has("hp"):
		stats["hp"] = float(stats["hp"]) - amount


func shake(amp: float, duration: float) -> void:
	var cam := get_viewport().get_camera_2d()
	if cam == null:
		return
	var tween := create_tween()
	tween.tween_property(cam, "offset", Vector2(amp, 0.0), duration / 2.0)
	tween.tween_property(cam, "offset", Vector2(-amp, 0.0), duration / 2.0)
	tween.tween_property(cam, "offset", Vector2.ZERO, 0.01)


func say(node: Node, text: String) -> void:
	say_log.append(text)
	if node == null:
		return
	var label := node.get_node_or_null("Label")
	if label != null:
		label.text = text


func goto_scene(scene_id: String) -> void:
	var path := str(scene_paths.get(scene_id, ""))
	if path == "":
		return
	get_tree().change_scene_to_file(path)


func reparent_to(node: Node2D, new_parent_id: String) -> void:
	if node == null:
		return
	var new_parent: Node = null
	if new_parent_id == "screen":
		new_parent = get_tree().current_scene
	else:
		new_parent = get_entity(new_parent_id)
	if new_parent == null:
		return
	var keep_pos: Vector2 = node.global_position
	var old_parent := node.get_parent()
	if old_parent != null:
		old_parent.remove_child(node)
	node.set("parent_id", new_parent_id)
	new_parent.add_child(node)
	node.global_position = keep_pos
	node.set_meta("parent_id", new_parent_id)


func get_current_scene_id() -> String:
	var cs := get_tree().current_scene
	if cs == null:
		return ""
	return str(cs.name)
