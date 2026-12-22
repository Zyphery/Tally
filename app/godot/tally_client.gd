# File: tally_client.gd
# Version: 0.1.0
# Revision: 1
# Last Edited: 12/16/2026
# Status: Experimental
#
# Purpose:
#  Connects a Godot project to Tally, so the game can chat with Claude and get
#  signals while and when an answer is ready. Tally holds the API key, the
#  chats and the costs; this node only sends text and reports back. It works
#  with the Tally window or with headless Tally (Tally.exe --headless), which
#  it can start itself.
#
# Architecture / Data Flow:
#  _process -> poll -> read bytes -> one JSON object per line -> handle_line
#   line with "id"    -> reply to a request, wakes the waiting request()
#   line with "event" -> becomes one of the signals below
#  The protocol itself is documented at the top of Tally's api.js.
#
# Invariants / Rules:
#  - Bytes are split into lines before they are decoded. A packet can end in the
#    middle of a UTF-8 character, so decoding packets directly corrupts text.
#  - Methods that talk to Tally must be called with await.
#  - JSON numbers arrive as floats, so ids are converted with int().
#
# Usage / Editing Specifications:
#  Written for Godot 4.x. Method names checked against the 4.3 and 4.7-era class
#  reference; not yet run inside the engine.
#  Headless (no window):
#  1. Set the environment variables ANTHROPIC_API_KEY and TALLY_API_TOKEN (any
#     long random text) for your user, then restart Godot so it sees them.
#  2. Add a TallyClient node (or autoload), set app_name, leave token empty to
#     use TALLY_API_TOKEN, and set tally_path to Tally.exe. The node starts it
#     with --headless and --parent-pid, so Tally quits when the game does.
#     Godot's environment is passed on, which is where Tally reads the key.
#  3. Tick always_allow to let Claude edit files and run commands in a folder
#     chat. Without it those actions are refused (tool_changed "denied").
#  With the window instead: in Tally, Settings, Other apps, allow, Copy token,
#  paste it into token and leave tally_path empty. Approvals then wait for the
#  person in Tally (approval_needed).
#  The node keeps trying until Tally is up. It stops receiving while the tree
#  is paused unless its process_mode is set to Always.
#  The token works only on this computer. Do not ship it in an exported game.
#
#   var reply = await $TallyClient.ask("Name this sword")
#   print(reply.text)
#   chat_id = reply.chat    # keep it, even between runs, to continue later
#   await $TallyClient.send_message("Make it darker", chat_id)
#
# API:
#  ask(text, chat_id, options) -> {chat, text, error, stopped, cost, chat_cost}
#   Sends and waits for the complete answer.
#  send_message(text, chat_id, options) -> {chat, error}
#   Sends and returns at once; the answer arrives through the signals.
#   options for a new chat: title, model, instructions, folder
#  get_chat(chat_id) -> {chat, title, messages, cost, busy, error, ...}
#  list_chats() -> {chats, error}     list_models() -> {models, error}
#  suggest_ideas(chat_id) -> {ideas: [{kind, title, why, prompt}], model, cost, error}
#   A cheap model reads the chat and suggests 3 to 6 next steps.
#  stop(chat_id)                      delete_chat(chat_id)
#  error is "" when the call worked.
#  Any app using the same app_name and token receives the same signals.
#
# Non-Goals / Restrictions:
#  Approving single file edits or commands. The window asks the person;
#  headless Tally decides once, at startup, through always_allow.

class_name TallyClient
extends Node

signal connected
signal disconnected(reason)
signal message_started(chat_id, text)
signal message_delta(chat_id, text)
signal message_finished(chat_id, text, cost)
signal message_failed(chat_id, error)
signal tool_changed(chat_id, tool_name, status)
signal approval_needed(chat_id, tool_name, input)
signal chat_deleted(chat_id)

# Internal, used by request() and ask() to wait.
signal reply_received(reply)
signal turn_ended(result)

const HOST = "127.0.0.1"
const RETRY_SECONDS = 3.0
const NEWLINE = 10

@export var token : String = ""
@export var app_name : String = "Godot"
@export var port : int = 47615
@export var connect_on_ready : bool = true
## Tally.exe (or headless.js, run with node) to start headless on ready.
## Empty: Tally is started some other way.
@export_global_file var tally_path : String = ""
## Headless only: allow file edits and commands without asking.
@export var always_allow : bool = false

var peer : StreamPeerTCP = null
var buffer = PackedByteArray()
var is_online = false
var wants_connection = false
var greeted = false
var retry_in = 0.0
var last_id = 0


func _ready():
	if token == "":
		token = OS.get_environment("TALLY_API_TOKEN")
	if tally_path != "":
		launch_tally()
	if connect_on_ready:
		open_connection()


func _exit_tree():
	close_connection()


# Tally.exe hands over to a new process at once, so the pid returned here is
# useless for stopping it; --parent-pid makes Tally quit when the game ends.
# If Tally is already running, the new copy finds the port taken and quits.
func launch_tally():
	var args = ["--headless", "--parent-pid", str(OS.get_process_id())]
	if always_allow:
		args.append("--always-allow")
	var program = tally_path
	if tally_path.get_extension().to_lower() == "js":
		program = "node"
		args.insert(0, tally_path)
	if OS.create_process(program, args) == -1:
		push_error("Tally: could not start " + tally_path)


func _process(delta):
	if peer == null:
		if wants_connection:
			retry_in -= delta
			if retry_in <= 0.0:
				start_connecting()
		return
	peer.poll()
	var status = peer.get_status()
	if status == StreamPeerTCP.STATUS_CONNECTING:
		return
	if status != StreamPeerTCP.STATUS_CONNECTED:
		drop_connection("Tally closed the connection or is not running.")
		return
	if not greeted:
		greeted = true
		write_line({"token": token, "app": app_name})
	read_lines()


func open_connection():
	wants_connection = true
	retry_in = 0.0


func close_connection():
	wants_connection = false
	if peer != null:
		drop_connection("Closed.")


func ask(text, chat_id = "", options = {}):
	var sent = await send_message(text, chat_id, options)
	if sent.error != "":
		return make_result(chat_id, sent.error)
	while true:
		var result = await turn_ended
		if result.chat == sent.chat:
			return result
		if result.chat == "":
			return make_result(sent.chat, result.error)


func send_message(text, chat_id = "", options = {}):
	var params = options.duplicate()
	params["text"] = text
	if chat_id != "":
		params["chat"] = chat_id
	var reply = await request("send", params)
	return {"chat": reply.get("chat", chat_id), "error": reply.error}


func get_chat(chat_id):
	return await request("get_chat", {"chat": chat_id})


func list_chats():
	return await request("list_chats")


func list_models():
	return await request("list_models")


func suggest_ideas(chat_id):
	return await request("suggest_ideas", {"chat": chat_id})


func stop(chat_id):
	return await request("stop", {"chat": chat_id})


func delete_chat(chat_id):
	return await request("delete_chat", {"chat": chat_id})


func request(method, params = {}):
	if not is_online:
		return {"error": "Not connected to Tally."}
	last_id += 1
	var id = last_id
	var message = params.duplicate()
	message["id"] = id
	message["method"] = method
	write_line(message)
	while true:
		var reply = await reply_received
		var reply_id = int(reply.id)
		if reply_id == id or reply_id == -1:
			var result = reply.get("result", {})
			result["error"] = reply.get("error", "")
			return result


func start_connecting():
	peer = StreamPeerTCP.new()
	buffer = PackedByteArray()
	greeted = false
	if peer.connect_to_host(HOST, port) != OK:
		drop_connection("Could not open a connection.")


# Anything still waiting is told, so no await hangs forever.
func drop_connection(reason):
	var was_online = is_online
	peer.disconnect_from_host()
	peer = null
	is_online = false
	retry_in = RETRY_SECONDS
	if was_online:
		reply_received.emit({"id": -1, "error": reason})
		turn_ended.emit(make_result("", reason))
		disconnected.emit(reason)


func write_line(data):
	peer.put_data((JSON.stringify(data) + "\n").to_utf8_buffer())


func read_lines():
	var available = peer.get_available_bytes()
	if available <= 0:
		return
	var received = peer.get_partial_data(available)
	if received[0] != OK:
		drop_connection("Reading from Tally failed.")
		return
	buffer.append_array(received[1])
	var end = buffer.find(NEWLINE)
	while end != -1:
		var line = buffer.slice(0, end).get_string_from_utf8()
		buffer = buffer.slice(end + 1)
		handle_line(line)
		# A signal handler may have closed the connection.
		if peer == null:
			return
		end = buffer.find(NEWLINE)


func handle_line(line):
	var data = JSON.parse_string(line)
	if typeof(data) != TYPE_DICTIONARY:
		return
	if not data.has("event"):
		if data.get("id") != null:
			reply_received.emit(data)
		return
	match data.event:
		"ready":
			is_online = true
			connected.emit()
		"refused":
			# Retrying with the same token cannot work.
			push_error("Tally: " + data.error)
			wants_connection = false
			drop_connection(data.error)
			disconnected.emit(data.error)
		"started":
			message_started.emit(data.chat, data.text)
		"delta":
			message_delta.emit(data.chat, data.text)
		"tool":
			tool_changed.emit(data.chat, data.tool, data.status)
		"approval_needed":
			approval_needed.emit(data.chat, data.tool, data.input)
		"finished":
			finish_turn(data)
		"deleted":
			turn_ended.emit(make_result(data.chat, "The chat was deleted."))
			chat_deleted.emit(data.chat)


func finish_turn(data):
	var result = make_result(data.chat, data.error)
	for key in ["text", "stopped", "cost", "chat_cost"]:
		result[key] = data[key]
	turn_ended.emit(result)
	if result.error != "":
		message_failed.emit(result.chat, result.error)
	else:
		message_finished.emit(result.chat, result.text, result.cost)


func make_result(chat_id, error):
	return {"chat": chat_id, "text": "", "error": error, "stopped": false, "cost": 0.0, "chat_cost": 0.0}


# Decision log:
# v0.0.0 rev 0
# - Design
#  - One node, one connection, signals for everything
#  - ask() for simple use, signals for streaming
# - Rejected
#  - HTTPRequest (no events)
#
# v0.1.0 rev 1
# - Headless Tally
#  - Token falls back to TALLY_API_TOKEN
#  - Optional launch of Tally --headless with --parent-pid
#  - always_allow passes --always-allow
#  - suggest_ideas()
# - Rejected
#  - OS.kill on exit (the launched pid hands over and ends at once)
