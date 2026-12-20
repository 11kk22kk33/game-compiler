extends SceneTree
## 用 Godot 自己序列化出 reference 样本（.tscn / .tres）。
## 手写 .tscn 有风险；让引擎保存，格式就一定是 4.3 的官方写法。
## 跑法：
##   Godot_v4.3-stable_win64_console.exe --headless --path . --import
##   Godot_v4.3-stable_win64_console.exe --headless --path . --script res://tools/gen_reference.gd

const OUT_PLAYER := "res://scenes/player.tscn"
const OUT_AREA := "res://scenes/attack_area.tscn"
const OUT_DATA := "res://resources/attack.tres"


func _initialize() -> void:
    var ok := true
    ok = _build_player() and ok
    ok = _build_attack_area() and ok
    ok = _build_attack_data() and ok
    print("GEN_RESULT=", "OK" if ok else "FAIL")
    quit(0 if ok else 1)


func _own(node: Node, root: Node) -> void:
    for c in node.get_children():
        c.owner = root
        _own(c, root)


func _save_scene(root: Node, path: String) -> bool:
    _own(root, root)
    var ps := PackedScene.new()
    var err := ps.pack(root)
    if err != OK:
        printerr("[FAIL] pack ", path, " err=", err)
        root.queue_free()
        return false
    err = ResourceSaver.save(ps, path)
    print("[save] ", path, " err=", err)
    root.queue_free()
    return err == OK


func _make_rect_shape(size: Vector2) -> RectangleShape2D:
    var shape := RectangleShape2D.new()
    shape.size = size
    return shape


func _arc_polygon(radius: float, start_deg: float, end_deg: float, steps: int) -> PackedVector2Array:
    var pts := PackedVector2Array()
    pts.append(Vector2.ZERO)
    for i in range(steps + 1):
        var t := float(i) / float(steps)
        var a := deg_to_rad(lerpf(start_deg, end_deg, t))
        pts.append(Vector2(cos(a), sin(a)) * radius)
    return pts


func _build_player() -> bool:
    var root := CharacterBody2D.new()
    root.name = "Player"
    root.position = Vector2(160, 320)
    root.collision_layer = 1
    root.collision_mask = 1
    root.set_script(load("res://scripts/player.gd"))
    root.set("attack_area_scene", load(OUT_AREA))
    root.set("attack_data", load(OUT_DATA))

    var sprite := Sprite2D.new()
    sprite.name = "Sprite2D"
    sprite.position = Vector2(0, -32)
    sprite.texture = load("res://assets/player_placeholder.png")
    root.add_child(sprite)

    var body := CollisionShape2D.new()
    body.name = "CollisionShape2D"
    body.position = Vector2(0, -32)
    body.shape = _make_rect_shape(Vector2(40, 64))
    root.add_child(body)

    var ap := AnimationPlayer.new()
    ap.name = "AnimationPlayer"
    ap.playback_default_blend_time = 0.05
    root.add_child(ap)

    var anim := Animation.new()
    anim.resource_name = "attack"
    anim.length = 0.6

    # 轨道 1：位移。0-0.2 后撤蓄力，0.2-0.3 前冲判定，0.3-0.6 回位
    var t_move := anim.add_track(Animation.TYPE_VALUE)
    anim.track_set_path(t_move, ".:position:x")
    anim.track_insert_key(t_move, 0.0, 160.0)
    anim.track_insert_key(t_move, 0.2, 148.0)
    anim.track_insert_key(t_move, 0.3, 188.0)
    anim.track_insert_key(t_move, 0.6, 160.0)

    # 轨道 2：透明度。判定帧闪一下
    var t_alpha := anim.add_track(Animation.TYPE_VALUE)
    anim.track_set_path(t_alpha, "Sprite2D:modulate:a")
    anim.track_insert_key(t_alpha, 0.0, 1.0)
    anim.track_insert_key(t_alpha, 0.25, 1.0)
    anim.track_insert_key(t_alpha, 0.3, 0.55)
    anim.track_insert_key(t_alpha, 0.6, 1.0)

    var lib := AnimationLibrary.new()
    lib.add_animation("attack", anim)
    ap.add_animation_library("", lib)

    return _save_scene(root, OUT_PLAYER)


func _build_attack_area() -> bool:
    var root := Area2D.new()
    root.name = "AttackArea"
    root.collision_layer = 4
    root.collision_mask = 2
    root.monitoring = true
    root.monitorable = false

    var poly := CollisionPolygon2D.new()
    poly.name = "Sector"
    poly.polygon = _arc_polygon(120.0, -30.0, 30.0, 12)
    root.add_child(poly)

    return _save_scene(root, OUT_AREA)


func _build_attack_data() -> bool:
    var s := load("res://resources/attack_data.gd")
    if s == null:
        printerr("[FAIL] 读不到 resources/attack_data.gd")
        return false
    var data: Resource = s.new()
    data.set("duration", 0.6)
    data.set("damage", 10)
    data.set("area_shape", "sector")
    data.set("radius", 120.0)
    data.set("angle_start", -30.0)
    data.set("angle_end", 30.0)
    var phases: Array[Dictionary] = []
    phases.append({"name": "windup", "start": 0.0, "end": 0.2, "hitbox": false})
    phases.append({"name": "active", "start": 0.2, "end": 0.3, "hitbox": true})
    phases.append({"name": "recover", "start": 0.3, "end": 0.6, "hitbox": false})
    data.set("phases", phases)
    var err := ResourceSaver.save(data, OUT_DATA)
    print("[save] ", OUT_DATA, " err=", err)
    return err == OK
