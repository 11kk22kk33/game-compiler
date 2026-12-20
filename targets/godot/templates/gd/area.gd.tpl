extends Area2D
## 由 game-compiler 生成，请勿手改。
## 判定区域：平时不监听，只有动作的 active 阶段才打开。

@export var area_id: String = ""
@export var owner_id: String = ""
@export var follow_facing: bool = false

var _fired := {}


func _ready() -> void:
	monitoring = false
	body_entered.connect(_on_entered)
	area_entered.connect(_on_entered)
	_sync_facing()


func _sync_facing() -> void:
	if not follow_facing:
		return
	var owner_node := Game.get_entity(owner_id)
	if owner_node != null:
		scale.x = float(owner_node.get("facing"))


func _on_entered(other: Node2D) -> void:
	var other_id := str(other.get("entity_id")) if other.get("entity_id") != null else ""
{{AREA_ENTER_BODY}}
