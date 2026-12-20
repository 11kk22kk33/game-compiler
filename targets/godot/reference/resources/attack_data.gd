extends Resource
class_name AttackData
## 样本资源：演示「品类扩展字段」怎么落成 Godot 的 Resource（.tres）。
## 编译器需要这种写法，而不是把数值硬塞进场景文件。

@export var duration: float = 0.6
@export var phases: Array[Dictionary] = []
@export var damage: int = 10
@export var area_shape: String = "sector"
@export var radius: float = 120.0
@export var angle_start: float = -30.0
@export var angle_end: float = 30.0
