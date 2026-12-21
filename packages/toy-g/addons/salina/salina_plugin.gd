@tool
extends EditorPlugin
## The 2D editor's Salina menu: a "Salina mesh" toggle that draws the particles (at their radius), faces and boundary
## edges every SalinaWorld2D in the edited scene will spawn, and the scene's budget against a world's limits. Both
## follow every edit (the undo history); the toggle is kept per project.
##
## GDScript, not C#: an EditorPlugin class in the game's assembly needs GodotSharpEditor, which the running game does
## not load, and then none of the assembly's scripts load. The C# side is SalinaWorld2D.RefreshPreview.
##
## Check: `-- --salina-editor-shot=<png>` saves the editor window with the preview on (not saved as the toggle), then quits.

const SHOT_ARG := "--salina-editor-shot="
const GENERATED_DIR := "res://addons/salina/generated"


class SalinaExportPlugin extends EditorExportPlugin:
	func _get_name() -> String:
		return "SalinaShaders"

	func _export_begin(_features: PackedStringArray, _is_debug: bool, _path: String, _flags: int) -> void:
		var dir := DirAccess.open(GENERATED_DIR)
		if dir == null:
			return
		dir.list_dir_begin()
		var file := dir.get_next()
		while file != "":
			if not dir.current_is_dir() and (file.ends_with(".spv") or file.ends_with(".json")):
				var full := GENERATED_DIR.path_join(file)
				add_file(full, FileAccess.get_file_as_bytes(full), false)
			file = dir.get_next()
		dir.list_dir_end()


var _exporter: SalinaExportPlugin
var _menu: HBoxContainer
var _toggle: CheckButton
var _budget: Label
var _shot := ""
var _shot_frames := 0


func _enter_tree() -> void:
	_exporter = SalinaExportPlugin.new()
	add_export_plugin(_exporter)
	var settings := EditorInterface.get_editor_settings()
	_toggle = CheckButton.new()
	_toggle.text = "Salina mesh"
	_toggle.flat = true
	_toggle.tooltip_text = "Draw the particles (at their radius), faces and boundary edges Salina bodies will spawn as."
	_toggle.button_pressed = settings.get_project_metadata("salina", "mesh_preview", false)
	_toggle.toggled.connect(_on_toggled)
	_budget = Label.new()
	_budget.tooltip_text = "Spawned by this scene's largest world / the most a Salina world holds."
	_menu = HBoxContainer.new()
	_menu.add_child(VSeparator.new())
	_menu.add_child(_toggle)
	_menu.add_child(_budget)
	add_control_to_container(CONTAINER_CANVAS_EDITOR_MENU, _menu)
	get_undo_redo().history_changed.connect(_refresh)
	scene_changed.connect(_on_scene_changed)
	for arg in OS.get_cmdline_user_args():
		if arg.begins_with(SHOT_ARG):
			_shot = arg.substr(SHOT_ARG.length())
	set_process(_shot != "")
	_refresh.call_deferred()


func _exit_tree() -> void:
	if _exporter != null:
		remove_export_plugin(_exporter)
		_exporter = null
	get_undo_redo().history_changed.disconnect(_refresh)
	scene_changed.disconnect(_on_scene_changed)
	remove_control_from_container(CONTAINER_CANVAS_EDITOR_MENU, _menu)
	_menu.queue_free()
	# Drop the drawings with the plugin.
	for world in _worlds():
		world.RefreshPreview(false)


func _on_toggled(on: bool) -> void:
	EditorInterface.get_editor_settings().set_project_metadata("salina", "mesh_preview", on)
	_refresh()


func _on_scene_changed(_root: Node) -> void:
	_refresh()


func _worlds() -> Array[Node]:
	var found: Array[Node] = []
	var root := EditorInterface.get_edited_scene_root()
	if root == null:
		return found
	if root.has_method("RefreshPreview"):
		found.append(root)
	for node in root.find_children("*", "", true, false):
		if node.has_method("RefreshPreview"):
			found.append(node)
	return found


func _refresh() -> void:
	if _budget == null:
		return
	# Each world has its own limits: show the largest.
	var used := Vector4i.ZERO
	var limits := Vector3i.ZERO
	var worlds := _worlds()
	for world in worlds:
		var totals: Vector4i = world.RefreshPreview(_toggle.button_pressed)
		used = used.max(totals)
		limits = world.Limits
	_budget.remove_theme_color_override("font_color")
	if worlds.is_empty():
		_budget.text = ""
		return
	# used: bodies, particles, constraints, faces; limits: particles, constraints, bodies.
	var parts := [_part(used.y, limits.x, "particles"), _part(used.z, limits.y, "constraints"), _part(used.x, limits.z, "bodies")]
	_budget.text = " · ".join(parts)
	if used.y > limits.x or used.z > limits.y or used.x > limits.z:
		_budget.add_theme_color_override("font_color", Color(1, 0.4, 0.35))


static func _part(used: int, most: int, what: String) -> String:
	return "%d/%d %s%s" % [used, most, what, " (too many)" if used > most else ""]


func _process(_delta: float) -> void:
	if _shot == "":
		return
	_shot_frames += 1
	if _shot_frames == 120:
		EditorInterface.set_main_screen_editor("2D")
		# Without the signal: the check does not change the saved toggle.
		_toggle.set_pressed_no_signal(true)
		_refresh()
	elif _shot_frames == 130:
		get_tree().root.get_texture().get_image().save_png(_shot)
		print("Salina editor shot: %s (%s)" % [_shot, _budget.text])
		_shot = ""
		get_tree().quit()
