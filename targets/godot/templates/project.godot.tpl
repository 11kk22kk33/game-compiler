; 由 game-compiler 生成，请勿手改。
; Godot 版本锁定 4.3：.tscn 在小版本之间有差异，换版本等于换格式。

config_version=5

[application]

config/name={{NAME}}
config/description={{DESCRIPTION}}
run/main_scene="res://scenes/{{MAIN_SCENE}}.tscn"
config/features=PackedStringArray("4.3", "GL Compatibility")

[autoload]

Game="*res://scripts/game.gd"

[display]

window/size/viewport_width={{CANVAS_W}}
window/size/viewport_height={{CANVAS_H}}

[input]

{{INPUT_ACTIONS}}

[rendering]

renderer/rendering_method="gl_compatibility"
renderer/rendering_method.mobile="gl_compatibility"
