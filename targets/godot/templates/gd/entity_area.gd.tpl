extends Area2D
## 由 game-compiler 生成，请勿手改。
## 可点击实体（button / card）的脚本：多一个 Area2D 的 input_event 信号。

@export var entity_id: String = ""
@export var parent_id: String = ""
@export var kind: String = ""
@export var stats: Dictionary = {}
@export var action_data: Dictionary = {}

var base_position := Vector2.ZERO
var facing := 1
var _fired := {}


func _enter_tree() -> void:
	Game.register(entity_id, self, parent_id)

func _ready() -> void:
	base_position = position
{{READY_BODY}}

func _exit_tree() -> void:
	Game.unregister(entity_id)


func _unhandled_input(event: InputEvent) -> void:
{{INPUT_BODY}}

func _on_press_input(_viewport: Viewport, event: InputEvent, _shape_idx: int) -> void:
	if event is InputEventMouseButton and event.pressed and event.button_index == MOUSE_BUTTON_LEFT:
{{PRESS_BODY}}

func _on_var_changed(changed: String) -> void:
{{ONVAR_BODY}}

func get_prop(prop: String) -> Variant:
	match prop:
		"hp":
			return stats.get("hp", 0)
		"speed":
			return stats.get("speed", 0)
		"visible":
			return visible
		"z":
			return z_index
		"offsetX":
			return position.x - base_position.x
		"offsetY":
			return position.y - base_position.y
		"alpha":
			return modulate.a
		"frame":
			var sprite := get_node_or_null("Sprite2D")
			return sprite.frame if sprite != null else 0
	return null


func play_action(action_id: String) -> void:
	var data: Resource = action_data.get(action_id, null)
	if data == null:
		return
	var player := get_node_or_null("AnimationPlayer")
	if player != null:
		player.play(action_id)
	_run_phases(data)


func _run_phases(data: Resource) -> void:
	var area_ids: Array = data.get("area_ids")
	for phase in data.get("phases"):
		_switch_hitbox(float(phase.get("start", 0.0)), bool(phase.get("hitbox", false)), area_ids)
		_switch_hitbox(float(phase.get("end", 0.0)), false, area_ids)


func _switch_hitbox(delay: float, on: bool, area_ids: Array) -> void:
	await get_tree().create_timer(delay).timeout
	for area_id in area_ids:
		var area := get_node_or_null(str(area_id))
		if area != null:
			area.set("monitoring", on)
