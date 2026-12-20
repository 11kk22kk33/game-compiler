extends CharacterBody2D
## 样本脚本：只演示「实体脚本怎么挂组件、怎么播动作、怎么生成攻击范围」。
## 故意写得很短。真正的项目脚本由编译器生成，不由人手写。

const SPEED := 120.0

@export var attack_area_scene: PackedScene
@export var attack_data: Resource

var facing := 1


func _physics_process(_delta: float) -> void:
    var dir := Input.get_axis("move_left", "move_right")
    if dir != 0.0:
        facing = 1 if dir > 0.0 else -1
    velocity.x = dir * SPEED
    velocity.y = 0.0
    move_and_slide()


func _unhandled_input(event: InputEvent) -> void:
    if event.is_action_pressed("attack"):
        play_attack()


func play_attack() -> void:
    $AnimationPlayer.play("attack")
    spawn_attack_area()


func spawn_attack_area() -> Area2D:
    if attack_area_scene == null:
        return null
    var area: Area2D = attack_area_scene.instantiate()
    area.position = Vector2(0.0, -32.0)
    area.scale.x = float(facing)
    add_child(area)
    area.area_entered.connect(_on_attack_area_entered.bind(area))
    return area


func _on_attack_area_entered(other: Area2D, area: Area2D) -> void:
    other.emit_signal("hit", 10)
    area.queue_free()
