extends Resource
## 由 game-compiler 生成，请勿手改。
## 一个动作的数据：总时长、三段相位、判定区域、触发输入。

@export var duration: float = 0.0
@export var phases: Array[Dictionary] = []
@export var area_ids: Array[String] = []
@export var input_name: String = ""
