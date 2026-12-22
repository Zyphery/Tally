/*
File: main.js
Version: 0.3.0
Revision: 3
Last Edited: 12/16/2026
Status: Work In Progress

Purpose:
  The main process of Tally, a small desktop chat app for Claude.
  Started with --headless it opens no window and hands over to headless.js
  before Electron is even loaded.
  It owns everything the window must not touch directly: the API key, the saved
  chats, the running Claude sessions, the permission decisions and the money
  totals. The window (renderer.js) only draws what this file tells it and sends
  back what the person clicked or typed.
  It solves one problem: chatting with Claude on your own API key, optionally
  inside a folder the way Claude Code works, while always seeing what it costs.
  Other programs on the computer can hold chats through it too (api.js).

Conceptual Design:
  Claude work is not reimplemented here. Each chat is one Claude Agent SDK
  session (the engine behind Claude Code), so file tools, shell commands,
  prompt caching, context compaction and cost figures all come from the SDK.
  Tally adds a window, storage, approvals and a running tally.

  A chat is one of two kinds, fixed by its first message:
    no folder  -> plain chat, web search and web reading only
    folder     -> Claude Code tools, working in that folder

  A chat made by another program carries that program's name in chat.app. Such a
  program sees only its own chats and never answers approvals; those stay with
  the person at the Tally window.

  A folder chat has one of two permission modes, a toggle in the message box:
    default   -> Claude asks before editing files or running commands
    allowAll  -> everything that would ask is allowed at once
  allowAll is decided in askPermission(), not by an SDK permission mode, so it
  covers commands as well as edits and switches instantly mid-turn.

  On top of that a chat has a phase (phases.js): a regular chat, a plan
  (/plan: read-only, plan README, presented brief to approve or refine) or a
  mission (/mission: Tally keeps sending Claude back to work until it calls
  complete_mission). afterMissionTurn() is the loop; a guard hook enforces
  plan mode before any permission rule is consulted.

  There is no Anthropic API that returns the remaining prepaid credit balance
  (checked 12/16/2026). "Credits left" is therefore an estimate: the person
  enters the balance shown in the Console and Tally subtracts its own spend.

Architecture / Data Flow:
  renderer.js -> preload.js -> ipcMain handlers -> live session -> SDK -> API
  SDK messages -> handleMessage() -> chat.items -> 'chat-event' -> renderer.js
  emitChat() -> publishToApp() -> api.js, for chats that have chat.app

  chats : Map of id -> chat, loaded from <userData>/chats/<id>.json
  live  : Map of id -> running session {query, queue, waiting, lastTotal, busy}
  settings : <userData>/settings.json, holds the key encrypted by the OS

  A chat's items array is the only transcript the window draws. Item kinds:
    user, text, tool, error, note, cost, auto (a mission round Tally started)
  user items carry the time sent; cost items carry that time, the turn's cost
  and its tokens {input, output, cacheRead, cacheWrite} (null when unknown).
  chat.tokens is the session's running token total, like chat.cost.
  The SDK keeps its own transcript in <userData>/claude, used for resuming.

Invariants / Rules:
  - A chat started by a program always begins in 'default' (ask) mode.
  - The SDK session always runs in its 'default' mode; chat.mode is only read in
    askPermission(). Old chats saved with 'acceptEdits' load as 'default'.
  - Use isBusy(), not live.get(id).busy: a session needs a moment to start and a
    second message in that moment would start a second session.
  - The API key never goes to the window and is never written unencrypted.
    Without a saved key, ANTHROPIC_API_KEY from the environment is used.
  - chat.folder never changes after the first message. The SDK ties a session
    to its working directory, so resuming elsewhere would lose the history.
  - total_cost_usd from the SDK is cumulative for a session. Never add it up;
    only the difference from live.lastTotal may be charged.
  - A resumed session continues from the total the SDK last saved, which can
    be older than what Tally charged (turns cut short by a crash or quit are
    not always saved). So lastTotal comes from asking the new session itself
    (usage call) before the first message. Only if that fails is chat.sdkCost
    (or chat.cost on older chats) used as a guess.
  - A total below lastTotal means the baseline was wrong: re-baseline and
    charge nothing. Never reset to 0; that charged whole sessions again
    (the $30.87 overcount of 12/2026).
  - settingSources stays empty. A folder's own .claude settings can contain
    hooks and allow-rules that would run commands without asking.
  - CLAUDE_CONFIG_DIR stays inside userData so Tally never mixes with an
    installed Claude Code's login, settings or history.

Usage / Editing Specifications:
  Electron 45, Claude Agent SDK 0.3.x (ESM only, so it is loaded by import()).
  Start with "npm start", or "Tally.exe --headless" for no window (headless.js).
  TALLY_BASE_URL points the app at a different API
  address for testing, TALLY_DATA_DIR at a different data folder, and
  TALLY_API_PORT at a different local API port.

Current Implementation:
  Chat with streaming, model picker fed by the Models API, folder mode, an
  ask / always allow toggle, "always allow" rules kept per chat, stop,
  saved chats that resume, per-turn and per-chat cost, credit estimate, local
  API for other programs (off by default, at most 4 answers at once).

Known Bugs / Active Investigation:
  - Developed and tested on Linux. Windows uses the same code paths but has not
    been exercised by the author (confirmed gap, not a known failure).
  - Cost updates after each step, not while text streams. Force-quitting leaves
    the step in progress uncounted until the chat is continued.

Non-Goals / Restrictions:
  - Programs cannot switch on allowAll; only the person at the window can.
  - Do not read the Console's internal billing endpoint. It is undocumented and
    needs the person's browser login.

API (IPC, all promise based):
  init() set_key(key) remove_key() save_settings(patch) set_balance(amount)
  pick_folder() get_chat(id) delete_chat(id) send(request, request.files = [{name, kind: image|pdf|text, mime, data (base64), text}]) stop(id)
  set_titlebar(color, symbolColor)
  set_mode(id, mode) set_model(id, model) answer(id, tool_id, choice) open_link(url)
  plan_action(id, {action: approve|refine|leave, text}) mission_action(id, resume|end)
  update_check() update_download() update_install()
  open_readme(id) create_project({name, folder}) update_project(id, {name, collapsed}) remove_project(id) move_chat(id, projectId) read_image(id, path) fork_chat(id) suggest_ideas(id, hint) queue_add({id, text}) queue_remove(id, index) queue_run(id)
  set_api({enabled, newToken})
  Events to the window: 'chat-event' (plus type 'phase'), 'api'

Dependencies / Integration:
  preload.js exposes the IPC calls above as window.tally.
  renderer.js, index.html and style.css are the window.
  api.js speaks the local protocol, apiMethods below is what it may call.
  headless.js is the windowless mode and shares no state with this file.
*/

// Before Electron loads, so headless mode never starts any of the window machinery.
if (process.argv.includes('--headless')) return require('./headless.js');

const { app, BrowserWindow, Menu, dialog, ipcMain, nativeImage, nativeTheme, safeStorage, shell } = require('electron');
const { randomBytes, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { startApi } = require('./api.js');
const phases = require('./phases.js');
const compare = require('./compare.js');
const ideas = require('./ideas.js');
const { createUpdates } = require('./updates.js');

if (process.env.TALLY_DATA_DIR) app.setPath('userData', process.env.TALLY_DATA_DIR);

const API_URL = process.env.TALLY_BASE_URL || 'https://api.anthropic.com';
const DATA_DIR = app.getPath('userData');
// The SDK's standalone helpers (forkSession) read this from the process, not from a session's env.
process.env.CLAUDE_CONFIG_DIR = path.join(DATA_DIR, 'claude');
const CHATS_DIR = path.join(DATA_DIR, 'chats');
const SCRATCH_DIR = path.join(DATA_DIR, 'scratch');
const ATTACH_DIR = path.join(DATA_DIR, 'attachments'); // pictures sent in messages, for compare_images
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');

const CHAT_TOOLS = ['WebSearch', 'WebFetch'];
// Read, Write and Edit only reach the plan README in a plain chat (phases.guardTool).
const PLAIN_TOOLS = [...CHAT_TOOLS, 'Read', 'Write', 'Edit'];
const FOLDER_TOOLS = ['Bash', 'PowerShell', 'Read', 'Edit', 'Write', 'NotebookEdit', 'Glob', 'Grep', ...CHAT_TOOLS];
const CHAT_PROMPT = 'You are Claude, a helpful assistant in a desktop chat app. Answer in Markdown. Be clear and direct. This chat has no folder: you cannot read or change the user\'s files, except a plan README in plan mode.\n\n' + phases.MODES_PROMPT;
const MAX_OUTPUT = 20000;
const API_PORT = Number(process.env.TALLY_API_PORT) || 47615;
const updates = createUpdates({ app, emit: (channel, data) => emit(channel, data) });
const MAX_APP_TURNS = 4;
const APP_IDLE_MS = 2 * 60 * 1000;

const chats = new Map();
const live = new Map();
const starting = new Set(); // chats whose session is being started
const suggesting = new Set(); // chats waiting for ideas
let modelList = []; // last answer of the Models API, for picking a cheap model
let win = null;
let api = null;
let apiError = '';
let apiKey = '';
let settings = { theme: 'system', accent: '', background: '', projects: [], model: 'claude-sonnet-5-5', mode: 'default', folders: [], balance: null, key: '', api: { enabled: false, token: '' } };

// ---------- storage ----------

function writeJson(file, data) {
  fs.writeFileSync(file + '.tmp', JSON.stringify(data));
  fs.renameSync(file + '.tmp', file);
}

function saveSettings() { writeJson(SETTINGS_FILE, settings); }

function saveChat(chat) {
  if (chats.has(chat.id)) writeJson(path.join(CHATS_DIR, chat.id + '.json'), chat);
}

function loadData() {
  fs.mkdirSync(CHATS_DIR, { recursive: true });
  fs.mkdirSync(SCRATCH_DIR, { recursive: true });
  try { settings = { ...settings, ...JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')) }; } catch { /* first run */ }
  try { if (settings.key) apiKey = safeStorage.decryptString(Buffer.from(settings.key, 'base64')); } catch { settings.key = ''; }
  if (!apiKey) apiKey = (process.env.ANTHROPIC_API_KEY || '').trim();
  settings.mode = knownMode(settings.mode);
  settings.projects = (Array.isArray(settings.projects) ? settings.projects : []).filter((p) => p && p.id && p.name && p.folder);
  for (const name of fs.readdirSync(CHATS_DIR)) {
    if (!name.endsWith('.json')) continue;
    try {
      const chat = JSON.parse(fs.readFileSync(path.join(CHATS_DIR, name), 'utf8'));
      chat.mode = knownMode(chat.mode);
      chat.queue = Array.isArray(chat.queue) ? chat.queue : [];
      if (chat.mission?.status === 'active') Object.assign(chat.mission, { status: 'paused', reason: 'Tally was closed while the mission ran.' });
      settleTools(chat);
      chats.set(chat.id, chat);
    } catch (error) { console.error('Skipped unreadable chat', name, error.message); }
  }
}

function knownMode(mode) { return mode === 'allowAll' ? 'allowAll' : 'default'; }

// Tools that were still open when a turn ended will never report back.
function settleTools(chat) {
  for (const item of chat.items) {
    if (item.kind === 'tool' && (item.status === 'running' || item.status === 'asking')) item.status = 'stopped';
  }
}

// ---------- window messages ----------

function emit(channel, data) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, data);
}

function emitChat(chat, event) {
  emit('chat-event', { id: chat.id, ...event });
  if (chat.app) publishToApp(chat, event);
}

function isBusy(id) { return starting.has(id) || !!live.get(id)?.busy; }

function addItem(chat, item) {
  chat.items.push(item);
  emitChat(chat, { type: 'item', item });
}

function summary(chat) {
  const { id, title, folder, model, mode, cost, updated, app: owner, plan, mission } = chat;
  return {
    id, title, folder, model, mode, cost, updated, app: owner, busy: isBusy(id), project: chat.project || '', canFork: !!chat.session, asking: chat.items.some((item) => item.status === 'asking'),
    phase: chat.phase || 'chat', ended: lastOutcome(chat), hint: lastHint(chat),
    plan: plan ?{ readme: plan.readme, presented: plan.presented } : null,
    mission: mission ? { goal: mission.goal, status: mission.status, reason: mission.reason, rounds: mission.rounds } : null,
  };
}

// How the last turn ended, for the dot in the chat list: 'error' when it
// failed, 'question' when Claude's last words ask the user something, else ''.
function lastOutcome(chat) {
  for (let index = chat.items.length - 1; index >= 0; index--) {
    const item = chat.items[index];
    if (item.kind === 'cost' || item.kind === 'note' || item.kind === 'suggestions' || item.kind === 'tool' || item.kind === 'compare') continue;
    if (item.kind === 'error') return 'error';
    if (item.kind === 'text') return /\?\s*[)*_"'”»]*\s*$/.test(item.text) ? 'question' : '';
    return '';
  }
  return '';
}

// One sentence for the chat list tooltip: what the chat is waiting on, or how
// its last answer began. Plain text work, no model call.
function lastHint(chat) {
  const clip = (text) => { const flat = text.replace(/[`*_#>]/g, '').replace(/\s+/g, ' ').trim(); return flat.length > 160 ? flat.slice(0, 157) + '...' : flat; };
  const asking = chat.items.findLast((item) => item.status === 'asking');
  if (asking) return clip('Wants to use ' + asking.name + (asking.input?.command || asking.input?.file_path ? ': ' + (asking.input.command || asking.input.file_path) : ''));
  const last = chat.items.findLast((item) => item.kind === 'error' || item.kind === 'text');
  if (!last) return '';
  const sentences = last.text.replace(/\s+/g, ' ').match(/[^.!?]+[.!?]+(?=\s|$)|[^.!?]+$/g) || [last.text];
  if (last.kind === 'text' && lastOutcome(chat) === 'question') return clip(sentences.findLast((part) => part.trim().endsWith('?')) || sentences.at(-1));
  return clip(sentences[0]);
}

function emitPhase(chat) { emitChat(chat, { type: 'phase', chat: summary(chat) }); }

// ---------- models ----------

async function fetchModels(key) {
  const response = await fetch(API_URL + '/v1/models?limit=100', {
    headers: { 'x-api-key': key, 'anthropic-version': '2026-10-21' },
    signal: AbortSignal.timeout(15000),
  });
  if (response.status === 401 || response.status === 403) throw new Error('Anthropic did not accept this key. Check that you copied all of it.');
  if (!response.ok) throw new Error('Anthropic answered with error ' + response.status + '. Try again in a moment.');
  const { data } = await response.json();
  return data.map(({ id, display_name, line, created_at }) => ({ id, name: display_name.replace(/^Claude /, ''), line, created: created_at }));
}

async function getModels() {
  if (!apiKey) return { models: [], error: '' };
  try { modelList = await fetchModels(apiKey); return { models: modelList, error: '' }; }
  catch (error) { return { models: [], error: error.name === 'Error' ? error.message : 'Could not reach Anthropic. Check your internet connection.' }; }
}

// ---------- Claude sessions ----------

function sessionEnv() {
  const env = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (!/^(ANTHROPIC_|CLAUDE|ELECTRON_)/i.test(name)) env[name] = value;
  }
  return {
    ...env,
    ANTHROPIC_API_KEY: apiKey,
    ANTHROPIC_BASE_URL: API_URL,
    CLAUDE_CONFIG_DIR: path.join(DATA_DIR, 'claude'),
    CLAUDE_AGENT_SDK_CLIENT_APP: 'tally/' + app.getVersion(),
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_AUTOUPDATER: '1',
  };
}

function folderPrompt({ folder, instructions }) {
  const parts = instructions ? [instructions] : [];
  try { parts.push('Project instructions from CLAUDE.md:\n\n' + fs.readFileSync(path.join(folder, 'CLAUDE.md'), 'utf8')); } catch { /* optional file */ }
  parts.push(phases.MODES_PROMPT);
  return { type: 'preset', preset: 'claude_code', append: parts.join('\n\n') };
}

// An endless prompt stream, so one session serves every message of a chat.
function messageQueue() {
  const queued = [];
  let wake = null;
  let closed = false;
  return {
    push(text) { queued.push({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null }); wake?.(); },
    close() { closed = true; wake?.(); },
    async *[Symbol.asyncIterator]() {
      while (!closed) {
        if (queued.length) yield queued.shift();
        else await new Promise((resolve) => { wake = resolve; });
      }
    },
  };
}

async function startSession(chat) {
  const sdk = await import('@anthropic-ai/claude-agent-sdk');
  const queue = messageQueue();
  const session = { queue, waiting: new Map(), lastTotal: chat.session ? chat.sdkCost ?? chat.cost : 0, lastTokens: chat.session ? chat.tokens || null : tokenTotals(), turnCost: 0, model: chat.model, busy: true, stopping: false, draft: '', errors: '' };
  const cwd = chat.folder || SCRATCH_DIR;
  const tally = phases.createTools({ ...sdk, z: require('zod').z }, chat, SCRATCH_DIR, {
    changed: (target) => { saveChat(target); emitPhase(target); },
    note: (target, text) => addItem(target, { kind: 'note', text }),
    // compare_images: A, B and A-B for Claude, and a card in the transcript for the user.
    compare: async (target, refA, refB) => {
      const a = compare.loadSource({ dir: ATTACH_DIR, chat: target, ref: refA });
      const b = a.error ? a : compare.loadSource({ dir: ATTACH_DIR, chat: target, ref: refB });
      if (a.error || b.error) return { error: a.error || b.error };
      try {
        const result = compare.compareImages(nativeImage, a, b);
        addItem(target, { kind: 'compare', ...result.card, time: Date.now() });
        return result;
      } catch (error) { return { error: error.message }; }
    },
  });
  session.query = sdk.query({
    prompt: queue,
    options: {
      model: chat.model,
      cwd,
      additionalDirectories: chat.allow.folders,
      systemPrompt: chat.folder ? folderPrompt(chat) : chat.instructions ? chat.instructions + '\n\n' + phases.MODES_PROMPT : CHAT_PROMPT,
      tools: chat.folder ? FOLDER_TOOLS : PLAIN_TOOLS,
      allowedTools: [...(chat.folder ? chat.allow.rules : CHAT_TOOLS), ...phases.ALLOWED],
      mcpServers: { tally },
      // Runs before allow rules and Always allow, so plan mode cannot be bypassed.
      hooks: { PreToolUse: [{ onFailure: 'block', hooks: [async (input) => guardHook(chat, cwd, input)] }] },
      permissionMode: 'default',
      canUseTool: (name, input, options) => askPermission(chat, session, name, input, options),
      settingSources: [],
      settings: { cleanupPeriodDays: 3650 },
      includePartialMessages: true,
      resume: chat.session || undefined,
      env: sessionEnv(),
      stderr: (text) => { session.errors = (session.errors + text).slice(-2000); },
    },
  });
  live.set(chat.id, session);
  await setBaseline(session);
  readSession(chat, session);
  return session;
}

// Where the SDK's running total starts for this process. See Invariants.
async function setBaseline(session) {
  try {
    const call = session.query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true });
    const { session: used } = await Promise.race([call, new Promise((_, fail) => setTimeout(() => fail(new Error('timeout')), 15000))]);
    if (typeof used?.total_cost_usd !== 'number') return;
    session.lastTotal = used.total_cost_usd;
    session.lastTokens = tokenTotals(used.model_usage);
  } catch { /* keep the guess from chat.sdkCost; handleResult guards against it */ }
}

async function readSession(chat, session) {
  let problem = '';
  try { for await (const message of session.query) handleMessage(chat, session, message); }
  catch (error) { problem = error.message; }
  if (live.get(chat.id) === session) live.delete(chat.id);
  if (!session.busy) return;
  if (/No conversation found/i.test(problem + session.errors)) {
    chat.session = '';
    problem = 'Claude\'s memory of this chat is missing. Send your message again to continue without it.';
  }
  addItem(chat, { kind: 'error', text: problem || session.errors.trim() || 'Claude stopped unexpectedly. Send your message again.' });
  endTurn(chat, session);
}

function closeSession(id) {
  const session = live.get(id);
  if (!session) return;
  live.delete(id);
  session.busy = false;
  session.queue.close();
  session.query.close();
}

function endTurn(chat, session) {
  session.busy = false;
  session.draft = '';
  session.waiting.clear();
  settleTools(chat);
  chat.updated = Date.now();
  saveChat(chat);
  emitChat(chat, { type: 'end', chat: summary(chat) });
  // Nobody switches away from a program's chat, so its session closes by itself.
  if (chat.app) {
    clearTimeout(session.idle);
    session.idle = setTimeout(() => { if (live.get(chat.id) === session && !session.busy) closeSession(chat.id); }, APP_IDLE_MS);
  }
}

function handleMessage(chat, session, message) {
  if (message.type === 'system' && message.subtype === 'init') chat.session = message.session_id;
  else if (message.type === 'system' && message.subtype === 'compact_boundary') addItem(chat, { kind: 'note', text: 'Earlier messages were condensed to save space.' });
  else if (message.type === 'system' && message.subtype === 'api_retry') emitChat(chat, { type: 'status', text: 'Anthropic is busy. Trying again' });
  else if (message.type === 'stream_event') handleStream(chat, session, message);
  else if (message.type === 'assistant') handleAssistant(chat, session, message);
  else if (message.type === 'user') { handleToolResults(chat, session, message); chargeSoFar(chat, session); }
  else if (message.type === 'result') handleResult(chat, session, message);
}

function handleStream(chat, session, { event, parent_tool_use_id }) {
  if (parent_tool_use_id) return;
  if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') { session.draft += event.delta.text; emitChat(chat, { type: 'delta', text: event.delta.text }); }
  if (event.type === 'content_block_start') {
    const labels = { thinking: 'Thinking', tool_use: 'Preparing ' + event.content_block.name };
    if (labels[event.content_block.type]) emitChat(chat, { type: 'status', text: labels[event.content_block.type] });
  }
}

function handleAssistant(chat, session, { message, parent_tool_use_id, error }) {
  if (parent_tool_use_id) return;
  for (const block of message.content) {
    if (block.type === 'text') session.draft = '';
    if (block.type === 'text' && block.text.trim()) addItem(chat, { kind: error ? 'error' : 'text', text: block.text, reason: error });
    if (block.type === 'tool_use') {
      addItem(chat, { kind: 'tool', id: block.id, name: block.name, input: block.input, status: 'running', output: '' });
      if (!block.name.startsWith('mcp__tally__') || block.name === 'mcp__tally__compare_images') session.turnTools = (session.turnTools || 0) + 1;
    }
  }
}

function updateTool(chat, id, changes) {
  const item = chat.items.findLast((entry) => entry.id === id);
  if (!item) return;
  Object.assign(item, changes);
  emitChat(chat, { type: 'tool', item });
}

function handleToolResults(chat, session, { message }) {
  if (!Array.isArray(message.content)) return;
  for (const block of message.content) {
    if (block.type !== 'tool_result') continue;
    const output = Array.isArray(block.content) ? block.content.map((part) => part.text || '[' + part.type + ']').join('\n') : block.content || '';
    const item = chat.items.findLast((entry) => entry.id === block.tool_use_id);
    updateTool(chat, block.tool_use_id, { output: output.slice(0, MAX_OUTPUT), status: item?.status === 'denied' ? 'denied' : !block.is_error ? 'done' : session.stopping ? 'stopped' : 'failed' });
  }
}

// total is the session's running total, so only the rise since last time is new.
function charge(chat, session, total) {
  const spent = total - session.lastTotal;
  if (!(spent > 0)) return;
  session.lastTotal = chat.sdkCost = total;
  session.turnCost += spent;
  chat.cost += spent;
  if (settings.balance) { settings.balance.left -= spent; saveSettings(); }
  saveChat(chat);
  emitChat(chat, { type: 'spent', cost: chat.cost, turnCost: session.turnCost, balance: settings.balance });
}

// Long tasks take many steps; this keeps the money figures moving between them.
// The SDK marks this call experimental, so a missing or failing call is ignored.
async function chargeSoFar(chat, session) {
  try {
    const { session: used } = await session.query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true });
    if (session.busy) charge(chat, session, used.total_cost_usd);
  } catch { /* the end of the turn still reports the full cost */ }
}

// Tokens, like cost, are reported as a running total per session (modelUsage).
function tokenTotals(modelUsage = {}) {
  const totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  for (const used of Object.values(modelUsage)) {
    totals.input += used.inputTokens || 0;
    totals.output += used.outputTokens || 0;
    totals.cacheRead += used.cacheReadInputTokens || 0;
    totals.cacheWrite += used.cacheCreationInputTokens || 0;
  }
  return totals;
}

function tokenSum(totals) { return totals.input + totals.output + totals.cacheRead + totals.cacheWrite; }

// The turn's tokens are the rise since the last result. Unknown (null) when there
// is no starting point, such as the first turn after resuming an older chat.
function turnTokens(chat, session, result) {
  const now = tokenTotals(result.modelUsage);
  if (!tokenSum(now)) return null; // crash results carry zeroes
  const last = session.lastTokens;
  session.lastTokens = chat.tokens = now;
  if (!last || Object.keys(now).some((key) => now[key] < last[key])) return null; // baseline was wrong

  return { input: now.input - last.input, output: now.output - last.output, cacheRead: now.cacheRead - last.cacheRead, cacheWrite: now.cacheWrite - last.cacheWrite };
}

function handleResult(chat, session, result) {
  const total = result.total_cost_usd || 0;
  if (total && total < session.lastTotal) session.lastTotal = chat.sdkCost = total; // wrong baseline: never charge it all again
  charge(chat, session, total);
  const stopped = session.stopping;
  if (stopped) addItem(chat, { kind: 'note', text: 'Stopped.' });
  else if (result.subtype !== 'success') addItem(chat, { kind: 'error', text: result.errors?.join('\n') || 'Claude could not finish this turn.' });
  const failed = !stopped && chat.items.slice(session.turnStart || 0).some((item) => item.kind === 'error');
  session.stopping = false;
  addItem(chat, { kind: 'cost', amount: session.turnCost, time: session.turnStarted || Date.now(), tokens: turnTokens(chat, session, result) });
  session.turnCost = 0;
  endTurn(chat, session);
  // Queued messages go first, one per turn. A stop or an error leaves them waiting.
  if (!stopped && !failed && sendNextQueued(chat)) return;
  if (chat.phase === 'mission') afterMissionTurn(chat, session, { stopped, failed });
}

// Shared by the window and the local API. Throws with a reason a person can read.
async function suggestFor(chat, hint = '') {
  if (!chat) throw new Error('There is no chat with that id.');
  if (!apiKey) throw new Error('Add your API key in Settings first.');
  // Its cost item would land inside the running turn's results.
  if (isBusy(chat.id)) throw new Error('Claude is still working. Ask for ideas when the turn is over.');
  if (suggesting.has(chat.id)) throw new Error('Ideas are already on their way.');
  suggesting.add(chat.id);
  try {
    const result = await ideas.suggest({ apiKey, apiUrl: API_URL, chat, models: modelList, hint });
    if (!chats.has(chat.id)) throw new Error('The chat was deleted.');
    // Paid for even when the answer was unusable. Not added to chat.sdkCost.
    chat.cost += result.amount;
    if (settings.balance) { settings.balance.left -= result.amount; saveSettings(); }
    const items = ideas.itemsFor(result);
    chat.items.push(...items);
    saveChat(chat);
    return { items, error: result.error, ideas: result.ideas, model: result.model, cost: result.amount, chat: summary(chat) };
  } finally { suggesting.delete(chat.id); }
}

// ---------- plans and missions ----------

function guardHook(chat, cwd, { tool_name: name, tool_input: input, tool_use_id: id }) {
  const verdict = phases.guardTool(chat, cwd, name, input);
  if (!verdict) return {};
  if (!verdict.allow) updateTool(chat, id, { status: 'denied' });
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: verdict.allow ? 'allow' : 'deny', permissionDecisionReason: verdict.reason } };
}

// A mission's turn ending is not the mission ending: send Claude back to work,
// unless it was stopped, failed, or keeps ending turns without doing anything.
function afterMissionTurn(chat, session, { stopped, failed }) {
  const mission = chat.mission;
  if (!chats.has(chat.id) || mission.status !== 'active') return emitPhase(chat);
  if (stopped) return pauseMission(chat, 'paused', 'Stopped by you.');
  if (failed) return pauseMission(chat, 'paused', 'Claude hit an error. Resume once it is sorted out.');
  mission.stalls = session.turnTools ? 0 : (mission.stalls || 0) + 1;
  if (mission.stalls >= phases.MAX_STALLS) return pauseMission(chat, 'blocked', `No progress in ${phases.MAX_STALLS} rounds in a row. Tell Claude how to go on, or end the mission.`);
  mission.rounds += 1;
  addItem(chat, { kind: 'auto', text: 'Mission continues, round ' + mission.rounds, time: Date.now() });
  saveChat(chat);
  runTurn(chat, phases.continuePrompt(chat));
  emitPhase(chat);
}

// Sends the oldest queued message as if the user had just typed it.
function sendNextQueued(chat) {
  if (!chats.has(chat.id) || !chat.queue?.length) return false;
  const next = chat.queue.shift();
  saveChat(chat);
  emitChat(chat, { type: 'queue', queue: chat.queue });
  handlers.send({ id: chat.id, text: next.text, model: chat.model, mode: chat.mode, fromQueue: true }).then((reply) => {
    if (!reply.error) return;
    chat.queue.unshift(next); // keep it; nothing was sent
    addItem(chat, { kind: 'error', text: 'A queued message could not be sent: ' + reply.error });
    saveChat(chat);
    emitChat(chat, { type: 'queue', queue: chat.queue });
    emitChat(chat, { type: 'end', chat: summary(chat) });
  });
  return true;
}

function pauseMission(chat, status, reason) {
  Object.assign(chat.mission, { status, reason });
  addItem(chat, { kind: 'note', text: (status === 'blocked' ? 'Mission needs you: ' : 'Mission paused: ') + reason });
  saveChat(chat);
  emitPhase(chat);
}

// ---------- attached files ----------

const FILE_LIMITS = { image: 5 * 1024 * 1024, pdf: 20 * 1024 * 1024, text: 500 * 1024, total: 30 * 1024 * 1024, count: 12 };
const IMAGE_MIMES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

// What the window sent, checked and cut down to the fields used. Throws a reason a person can read.
function cleanFiles(files) {
  if (!Array.isArray(files) || !files.length) return [];
  if (files.length > FILE_LIMITS.count) throw new Error('At most ' + FILE_LIMITS.count + ' files per message.');
  let total = 0;
  return files.map((file) => {
    const name = String(file?.name || 'file').replace(/["\r\n]/g, "'").slice(0, 200);
    const kind = file?.kind;
    let size;
    if (kind === 'text') {
      if (typeof file.text !== 'string') throw new Error(name + ' could not be read.');
      size = Buffer.byteLength(file.text);
    } else if (kind === 'image' || kind === 'pdf') {
      if (typeof file.data !== 'string' || !/^[A-Za-z0-9+/]+=*$/.test(file.data)) throw new Error(name + ' could not be read.');
      if (kind === 'image' && !IMAGE_MIMES.includes(file.mime)) throw new Error(name + ' is not a PNG, JPEG, GIF or WebP image.');
      size = Math.floor(file.data.length * 3 / 4);
    } else throw new Error(name + ' is not a kind of file Claude can read here.');
    if (size > FILE_LIMITS[kind]) throw new Error(name + ' is too large.');
    if ((total += size) > FILE_LIMITS.total) throw new Error('The files together are too large for one message.');
    // A small preview the window made, so images can be shown in the history later.
    const thumb = kind === 'image' && typeof file.thumb === 'string' && file.thumb.startsWith('data:image/webp;base64,') && file.thumb.length < 150000 ? file.thumb : '';
    return { name, kind, size, mime: file.mime, data: file.data, text: file.text, thumb };
  });
}

// The message Claude receives: the files first, then what the user said.
function withFiles(prompt, files) {
  if (!files.length) return prompt;
  const blocks = [];
  for (const file of files) {
    if (file.kind === 'text') blocks.push({ type: 'text', text: `<file name="${file.name}">\n${file.text}\n</file>` });
    else if (file.kind === 'image') blocks.push({ type: 'text', text: `[Image: ${file.name}]` }, { type: 'image', source: { type: 'base64', media_type: file.mime, data: file.data } });
    else blocks.push({ type: 'document', title: file.name, source: { type: 'base64', media_type: 'application/pdf', data: file.data } });
  }
  blocks.push({ type: 'text', text: prompt });
  return blocks;
}

// Puts a message on the transcript and starts the turn. display is what the
// window shows, prompt what Claude receives.
function beginTurn(chat, display, prompt, owner, fromQueue, files = []) {
  chat.updated = Date.now();
  // Only names and sizes are kept in the chat file; the contents live in Claude's own history.
  const shown = files.map(({ name, kind, size, thumb }) => ({ name, kind, size, ...(thumb ? { thumb } : {}) }));
  try { chat.attached = compare.keepAttachments(ATTACH_DIR, chat.id, files, chat.attached); } catch { /* compare_images then asks for a path */ }
  chat.items.push({ kind: 'user', text: display, time: Date.now(), ...(shown.length ? { files: shown } : {}) });
  saveChat(chat);
  runTurn(chat, withFiles(prompt, files));
  // Later, so a program learns the chat's id from the reply before any event.
  setImmediate(() => emitChat(chat, { type: 'started', chat: summary(chat), text: display, fromApp: !!owner || !!fromQueue }));
  return { chat: { ...summary(chat), busy: true }, folders: settings.folders, text: display, files: shown };
}

// ---------- permissions ----------

function askPermission(chat, session, name, input, { toolUseID, suggestions = [], suppressAlwaysAllowRule, decisionReason, signal }) {
  if (chat.mode === 'allowAll') return Promise.resolve({ behavior: 'allow', updatedInput: input });
  return new Promise((resolve) => {
    if (!chat.items.some((item) => item.id === toolUseID)) addItem(chat, { kind: 'tool', id: toolUseID, name, input, status: 'running', output: '' });
    session.waiting.set(toolUseID, (choice) => {
      session.waiting.delete(toolUseID);
      updateTool(chat, toolUseID, { status: choice === 'deny' ? 'denied' : 'running' });
      if (choice === 'deny') return resolve({ behavior: 'deny', message: 'The user declined this action. Ask what they would like instead.' });
      if (choice === 'always') rememberAllowed(chat, suggestions);
      resolve({ behavior: 'allow', updatedInput: input, updatedPermissions: choice === 'always' ? suggestions.map((update) => ({ ...update, destination: 'session' })) : undefined });
    });
    signal.addEventListener('abort', () => session.waiting.delete(toolUseID));
    updateTool(chat, toolUseID, { status: 'asking', reason: decisionReason, canAlways: suggestions.length > 0 && !suppressAlwaysAllowRule });
    if (win && !win.isFocused()) win.flashFrame(true);
  });
}

// Saved on the chat, because the SDK forgets session rules when its process closes.
// A suggested switch to the SDK's acceptEdits mode is passed on to the SDK for
// this session only; Tally's own toggle is left alone.
function rememberAllowed(chat, suggestions) {
  for (const update of suggestions) {
    if (update.type === 'addRules' && update.behavior === 'allow') chat.allow.rules.push(...update.rules.map((rule) => rule.ruleContent ? `${rule.toolName}(${rule.ruleContent})` : rule.toolName));
    if (update.type === 'addDirectories') chat.allow.folders.push(...update.directories);
  }
  saveChat(chat);
}

// ---------- requests from the window ----------

const handlers = {
  async init() {
    const { models, error } = await getModels();
    return { update: updates.status(), settings: publicSettings(), hasKey: !!apiKey, models, modelError: error, api: apiStatus(), chats: [...chats.values()].map(summary), version: app.getVersion(), platform: process.platform };
  },

  async set_key(key) {
    key = String(key).trim();
    let models;
    try { models = await fetchModels(key); }
    catch (error) { return { error: error.name === 'Error' ? error.message : 'Could not reach Anthropic. Check your internet connection.' }; }
    for (const id of [...live.keys()]) if (!live.get(id).busy) closeSession(id);
    apiKey = key;
    // Without OS encryption the key is kept for this run only.
    settings.key = safeStorage.isEncryptionAvailable() ? safeStorage.encryptString(key).toString('base64') : '';
    saveSettings();
    return { models };
  },

  remove_key() {
    for (const [id, session] of [...live]) {
      const { busy } = session;
      closeSession(id);
      if (!busy) continue;
      addItem(chats.get(id), { kind: 'error', text: 'Stopped, because the API key was removed.' });
      endTurn(chats.get(id), session);
    }
    apiKey = settings.key = '';
    saveSettings();
  },

  save_settings(patch) {
    for (const name of ['theme', 'model', 'mode']) if (name in patch) settings[name] = patch[name];
    // '' is the default green, otherwise a preset name or #rrggbb (accent.js).
    // '' is the default look, otherwise a preset id, #rrggbb, or g-rrggbb-rrggbb-angle (background.js).
    if (typeof patch.background === 'string' && /^([a-z]{1,16}|#[0-9a-fA-F]{6}|g-[0-9a-fA-F]{6}-[0-9a-fA-F]{6}-\d{1,3})?$/.test(patch.background)) settings.background = patch.background;
    if (typeof patch.accent === 'string' && /^([a-z]{1,12}|#[0-9a-fA-F]{6})?$/.test(patch.accent)) settings.accent = patch.accent;
    settings.mode = knownMode(settings.mode);
    if (patch.theme) applyTheme();
    saveSettings();
  },

  set_balance(amount) {
    settings.balance = Number.isFinite(amount) ? { left: amount, set: Date.now() } : null;
    saveSettings();
    return settings.balance;
  },

  async pick_folder() {
    const { filePaths } = await dialog.showOpenDialog(win, { title: 'Choose a folder for Claude to work in', properties: ['openDirectory', 'createDirectory'], defaultPath: settings.folders[0] });
    return filePaths[0] || '';
  },

  get_chat(id) {
    for (const [other, session] of live) if (other !== id && !session.busy) closeSession(other);
    const chat = chats.get(id);
    return chat && { ...summary(chat), items: chat.items, queue: chat.queue || [], draft: live.get(id)?.draft || '' };
  },

  delete_chat(id) {
    const chat = chats.get(id);
    if (!chat) return;
    closeSession(id);
    chats.delete(id);
    emitChat(chat, { type: 'deleted' });
    fs.rmSync(path.join(CHATS_DIR, id + '.json'), { force: true });
    fs.rmSync(path.join(ATTACH_DIR, id), { recursive: true, force: true });
  },

  // app, title and instructions only come from the local API.
  async send({ id, text, folder, model, mode, app: owner, title, instructions, fromQueue, files: attached, project }) {
    if (!apiKey) return { error: 'Add your API key in Settings first.' };
    // A chat started in a project always works in the project's folder.
    const inProject = !chats.has(id) && !owner && project ? settings.projects.find((entry) => entry.id === project) : null;
    if (!chats.has(id) && !owner && project && !inProject) return { error: 'That project no longer exists.' };
    if (inProject) folder = inProject.folder;
    let files;
    try { files = owner ? [] : cleanFiles(attached); } catch (error) { return { error: error.message }; }
    text = String(text || '');
    if (!text.trim() && !files.length) return { error: 'Type a message first.' };
    let chat = chats.get(id);
    const workFolder = chat ? chat.folder : folder;
    if (workFolder && !fs.existsSync(workFolder)) return { error: 'The folder ' + workFolder + ' is no longer there.' };
    if (chat && isBusy(id)) return { error: 'Claude is still working on the last message.' };
    const command = phases.parseCommand(text);
    const presented = chat?.phase === 'plan' && chat.plan?.presented;
    if (command?.name === 'mission' && !command.rest && !presented) return { error: 'Say what the mission is, for example: /mission keep going until all tests pass' };
    if (!chat) {
      chat = { id: randomUUID(), title: (title || command?.rest || text).trim().split('\n')[0].slice(0, 60) || files[0]?.name || 'Plan', folder: folder || '', cost: 0, session: '', allow: { rules: [], folders: [] }, items: [], app: owner, instructions, phase: 'chat', queue: [], ...(inProject ? { project: inProject.id } : {}) };
      chats.set(chat.id, chat);
      if (folder && !owner && !inProject) { settings.folders = [folder, ...settings.folders.filter((entry) => entry !== folder)].slice(0, 5); saveSettings(); }
    }
    Object.assign(chat, { model, mode: knownMode(mode) });
    let prompt;
    if (command?.name === 'plan') {
      if (chat.mission?.status === 'active') chat.mission.status = 'ended';
      phases.startPlan(chat, SCRATCH_DIR, command.rest);
      prompt = phases.planPrompt(chat, command.rest);
    } else if (command?.name === 'mission') {
      phases.startMission(chat, command.rest || presented.goal, presented ? chat.plan.readme : '');
      prompt = phases.missionPrompt(chat);
    } else {
      // Answering a paused or blocked mission picks it up again.
      if (chat.phase === 'mission' && chat.mission.status !== 'active') Object.assign(chat.mission, { status: 'active', reason: '', stalls: 0 });
      prompt = phases.wrapMessage(chat, text.trim() ? text : 'Please look at the attached file' + (files.length > 1 ? 's.' : '.'));
    }
    return beginTurn(chat, text, prompt, owner, fromQueue, files);
  },

  // Messages typed while Claude is busy wait here and go out one per finished turn.
  queue_add({ id, text }) {
    const chat = chats.get(id);
    if (!chat || !String(text || '').trim()) return { error: 'Nothing to queue.' };
    if (!isBusy(id)) return { error: 'Claude is not busy.', notBusy: true };
    (chat.queue ||= []).push({ text: String(text).trim(), time: Date.now() });
    saveChat(chat);
    emitChat(chat, { type: 'queue', queue: chat.queue });
    return { queue: chat.queue };
  },

  queue_remove(id, index) {
    const chat = chats.get(id);
    if (!chat) return { queue: [] };
    (chat.queue ||= []).splice(index, 1);
    saveChat(chat);
    emitChat(chat, { type: 'queue', queue: chat.queue });
    return { queue: chat.queue };
  },

  // After a stop or an error the queue waits; this sends the next message.
  queue_run(id) {
    const chat = chats.get(id);
    if (!chat || isBusy(id)) return { error: 'Claude is busy.' };
    return { started: sendNextQueued(chat) };
  },

  // ---- updates (updates.js): the window asks, and confirms before a restart ----
  update_check() { return updates.check(true); },
  update_download() { return updates.download(); },
  update_install() { return updates.install(); },

  // ---- projects: a named folder; chats started in it all work there ----

  create_project({ name, folder }) {
    name = String(name || '').trim().slice(0, 60);
    if (!name) return { error: 'Give the project a name.' };
    try { if (!fs.statSync(folder).isDirectory()) throw new Error(); } catch { return { error: 'Choose an existing folder.' }; }
    const same = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
    const taken = settings.projects.find((entry) => same(entry.folder, folder));
    if (taken) return { error: 'The project "' + taken.name + '" already uses that folder.' };
    const project = { id: randomUUID(), name, folder: path.resolve(folder), collapsed: false };
    settings.projects.push(project);
    saveSettings();
    return { project, projects: settings.projects };
  },

  update_project(id, patch = {}) {
    const project = settings.projects.find((entry) => entry.id === id);
    if (!project) return { error: 'That project no longer exists.' };
    if (typeof patch.name === 'string') {
      if (!patch.name.trim()) return { error: 'Give the project a name.' };
      project.name = patch.name.trim().slice(0, 60);
    }
    if (typeof patch.collapsed === 'boolean') project.collapsed = patch.collapsed;
    saveSettings();
    return { projects: settings.projects };
  },

  // The chats stay, with their folder; they just leave the project.
  remove_project(id) {
    settings.projects = settings.projects.filter((entry) => entry.id !== id);
    for (const chat of chats.values()) if (chat.project === id) { delete chat.project; saveChat(chat); }
    saveSettings();
    return { projects: settings.projects, chats: [...chats.values()].map(summary) };
  },

  // A chat can join a project that uses its own folder (a session cannot change folders).
  move_chat(id, projectId) {
    const chat = chats.get(id);
    if (!chat) return { error: 'There is no chat with that id.' };
    if (projectId) {
      const project = settings.projects.find((entry) => entry.id === projectId);
      if (!project || !chat.folder || path.resolve(project.folder).toLowerCase() !== path.resolve(chat.folder).toLowerCase()) return { error: 'This chat works in a different folder than that project.' };
      chat.project = project.id;
    } else delete chat.project;
    saveChat(chat);
    return { chat: summary(chat) };
  },

  // A picture on this computer that the chat mentions by path, for the window to show.
  // Only images, only read, only handed to the window (never to Claude or the network).
  read_image(id, ref) {
    ref = String(ref || '').trim();
    if (!ref || ref.length > 500 || /^(https?|data|blob|ftp):/i.test(ref) || /^(\\\\|\/\/)/.test(ref)) return { error: 'not a local path' };
    try {
      if (/^file:/i.test(ref)) ref = decodeURIComponent(new URL(ref).pathname).replace(/^\/(?=[A-Za-z]:)/, '');
      else if (/%[0-9a-f]{2}/i.test(ref)) ref = decodeURIComponent(ref);
    } catch { return { error: 'not a local path' }; }
    if (/^(\\\\|\/\/)/.test(ref)) return { error: 'not a local path' }; // network shares are never opened
    const ext = path.extname(ref).slice(1).toLowerCase();
    const mime = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' }[ext];
    if (!mime) return { error: 'not a supported image' };
    const file = path.resolve(chats.get(id)?.folder || SCRATCH_DIR, ref);
    try {
      const stat = fs.statSync(file);
      if (!stat.isFile()) return { error: 'not a file' };
      if (stat.size > 25 * 1024 * 1024) return { error: 'too large to preview' };
      const bytes = fs.readFileSync(file);
      const name = path.basename(file);
      if (stat.size <= 1.5 * 1024 * 1024) return { src: 'data:' + mime + ';base64,' + bytes.toString('base64'), name, size: stat.size };
      if (mime === 'image/gif' || mime === 'image/webp') return { error: 'too large to preview' };
      // Big pictures are shrunk for the window; Claude gets the original through its own Read tool.
      const image = nativeImage.createFromBuffer(bytes);
      const { width } = image.getSize();
      if (!width) return { error: 'could not be read' };
      const small = width > 1200 ? image.resize({ width: 1200 }) : image;
      return { src: 'data:image/jpeg;base64,' + small.toJPEG(85).toString('base64'), name, size: stat.size };
    } catch { return { error: 'not found' }; }
  },

  // A new chat that starts from this chat's context. The conversation is copied
  // now (SDK forkSession), so later messages here never reach the fork.
  async fork_chat(id) {
    const chat = chats.get(id);
    if (!chat) return { error: 'There is no chat with that id.' };
    if (isBusy(id)) return { error: 'Claude is still working. Fork when the turn is over.' };
    if (!chat.session) return { error: 'Nothing to fork yet. Send a message first.' };
    let session;
    try {
      const { forkSession } = await import('@anthropic-ai/claude-agent-sdk');
      ({ sessionId: session } = await forkSession(chat.session, { dir: chat.folder || SCRATCH_DIR, title: 'Fork: ' + chat.title }));
    } catch (error) { return { error: 'Could not fork this chat: ' + error.message }; }
    if (!chats.has(id)) return { error: 'The chat was deleted.' };
    const items = JSON.parse(JSON.stringify(chat.items.filter((item) => item.kind !== 'cost' && item.kind !== 'auto')));
    const was = chat.phase === 'plan' ? ' It was in plan mode there; this chat is a regular chat.' : chat.phase === 'mission' ? ' A mission was running there; it does not continue here.' : '';
    items.push({ kind: 'note', text: 'Forked from "' + chat.title + '". Claude remembers everything up to here; the two chats go on separately.' });
    const copy = {
      id: randomUUID(), title: ('Fork: ' + chat.title).slice(0, 60), folder: chat.folder, cost: 0, session,
      // Only a guess for the cost baseline; the new session is asked for its real total (setBaseline).
      sdkCost: chat.sdkCost ?? chat.cost,
      allow: JSON.parse(JSON.stringify(chat.allow)), items, model: chat.model, mode: chat.mode, instructions: chat.instructions,
      phase: 'chat', queue: [], tokens: null, updated: Date.now(), ...(chat.project ? { project: chat.project } : {}),
      ...(chat.attached ? { attached: { ...chat.attached } } : {}),
      forkNote: 'This chat is a fork of an earlier chat, "' + chat.title + '". Continue from everything said so far.' + was,
    };
    chats.set(copy.id, copy);
    if (chat.attached) try { fs.cpSync(path.join(ATTACH_DIR, id), path.join(ATTACH_DIR, copy.id), { recursive: true }); } catch { /* the fork then asks for a path */ }
    saveChat(copy);
    return { chat: summary(copy) };
  },

  // Buttons on a presented plan: approve it into a mission, or refine it.
  plan_action(id, { action, text = '' }) {
    const chat = chats.get(id);
    if (action === 'leave') {
      if (!chat || chat.phase !== 'plan') return { error: 'This chat is not in plan mode.' };
      if (isBusy(id)) handlers.stop(id);
      // The plan and its README stay. Claude is told on the next message (phases.wrapMessage).
      chat.phase = 'chat';
      chat.planLeft = true;
      addItem(chat, { kind: 'note', text: 'Left plan mode. Claude can edit files again.' });
      saveChat(chat);
      emitPhase(chat);
      return { chat: summary(chat) };
    }
    if (!chat || chat.phase !== 'plan' || !chat.plan?.presented) return { error: 'There is no plan waiting for an answer.' };
    if (isBusy(id)) return { error: 'Claude is still working on the last message.' };
    if (action === 'approve') {
      phases.startMission(chat, chat.plan.presented.goal, chat.plan.readme);
      return beginTurn(chat, 'Approved the plan. Mission: ' + chat.plan.presented.goal, phases.missionPrompt(chat));
    }
    text = String(text).trim();
    return beginTurn(chat, text ? 'Refine the plan: ' + text : 'Refine the plan.', phases.refinePrompt(chat, text));
  },

  mission_action(id, action) {
    const chat = chats.get(id);
    if (!chat || chat.phase !== 'mission') return { error: 'No mission is running in this chat.' };
    if (action === 'end') {
      Object.assign(chat.mission, { status: 'ended', ended: Date.now() });
      chat.phase = 'chat';
      handlers.stop(id);
      addItem(chat, { kind: 'note', text: 'Mission ended by you.' });
      saveChat(chat);
      emitPhase(chat);
      return { chat: summary(chat) };
    }
    if (isBusy(id)) return { error: 'Claude is still working.' };
    Object.assign(chat.mission, { status: 'active', reason: '', stalls: 0 });
    chat.mission.rounds += 1;
    return beginTurn(chat, 'Resume the mission.', phases.continuePrompt(chat));
  },

  // A cheap model reads the chat and proposes next steps. Not a turn: the chat
  // stays free, and the result is added to the transcript with its cost.
  async suggest_ideas(id, hint = '') {
    try { return { ...(await suggestFor(chats.get(id), hint)), balance: settings.balance }; }
    catch (error) { return { error: error.message }; }
  },

  async open_readme(id) {
    const file = chats.get(id)?.plan?.readme;
    if (!file || !fs.existsSync(file)) return { error: 'Claude has not written the plan README yet.' };
    const problem = await shell.openPath(file);
    return problem ? { error: problem } : {};
  },

  stop(id) {
    const session = live.get(id);
    if (!session?.busy) return;
    session.stopping = true;
    session.query.interrupt().catch(() => {});
  },

  set_mode(id, mode) {
    const chat = chats.get(id);
    if (!chat) return;
    chat.mode = knownMode(mode);
    saveChat(chat);
    // Switching on while Claude waits also answers what it is waiting for.
    if (chat.mode === 'allowAll') for (const allow of [...(live.get(id)?.waiting.values() || [])]) allow('allow');
  },

  // Matches the window-controls strip to a background theme ('' = follow Windows again).
  set_titlebar(color, symbolColor) {
    if (process.platform === 'darwin' || !win) return;
    const ok = (value) => typeof value === 'string' && /^#[0-9a-fA-F]{6}$/.test(value);
    win.setTitleBarOverlay(ok(color) && ok(symbolColor) ? { color, symbolColor, height: 52 } : titleBar());
  },

  // The model belongs to the chat, so it is saved the moment it is picked, not
  // only when the next message goes out. The running session picks it up on its next turn.
  set_model(id, model) {
    const chat = chats.get(id);
    if (!chat || typeof model !== 'string' || !/^claude-[a-z0-9.-]{1,60}$/.test(model)) return;
    chat.model = model;
    saveChat(chat);
  },

  answer(id, toolId, choice) { live.get(id)?.waiting.get(toolId)?.(choice); },

  open_link(url) { openLink(url); },

  async set_api({ enabled = settings.api.enabled, newToken = false }) {
    if (newToken || !settings.api.token) settings.api.token = randomBytes(24).toString('base64url');
    settings.api.enabled = enabled;
    saveSettings();
    await restartApi();
    return apiStatus();
  },
};

// ---------- local API for other programs ----------

function apiStatus() {
  return { ...settings.api, address: '127.0.0.1:' + API_PORT, error: apiError, apps: api ? api.names() : [] };
}

async function restartApi() {
  if (api) await api.close();
  api = null;
  apiError = '';
  if (!settings.api.enabled) return;
  const next = startApi({ port: API_PORT, token: settings.api.token, version: app.getVersion(), methods: apiMethods, onChange: () => emit('api', apiStatus()) });
  try { await next.listen(); api = next; }
  catch (error) { apiError = error.code === 'EADDRINUSE' ? 'Another program is already using port ' + API_PORT + '.' : error.message; }
}

// A program only ever reaches the chats it made.
function appChat(owner, id) {
  const chat = chats.get(id);
  if (chat?.app !== owner) throw new Error('There is no chat with that id.');
  return chat;
}

function appSummary(chat) {
  const { id, title, folder, model, cost, busy } = summary(chat);
  return { chat: id, title, folder, model, cost, busy };
}

function checkText(params, names) {
  for (const name of names) if (params[name] !== undefined && typeof params[name] !== 'string') throw new Error(name + ' must be text.');
}

const apiMethods = {
  async send(owner, params) {
    checkText(params, ['text', 'chat', 'title', 'model', 'instructions', 'folder']);
    const { text, chat: id, title, model, instructions, folder } = params;
    if (!text?.trim()) throw new Error('text is empty.');
    const chat = id ? appChat(owner, id) : null;
    if (!chat && folder && !path.isAbsolute(folder)) throw new Error('folder must be a full path.');
    if ([...chats.values()].filter((entry) => entry.app && isBusy(entry.id)).length >= MAX_APP_TURNS) throw new Error('Too many answers at once. Wait for one to finish.');
    const reply = await handlers.send({ id, text, title, instructions, folder, app: owner, model: model || chat?.model || settings.model, mode: chat?.mode || 'default' });
    if (reply.error) throw new Error(reply.error);
    return { chat: reply.chat.id };
  },

  list_chats(owner) {
    return { chats: [...chats.values()].filter((chat) => chat.app === owner).sort((a, b) => b.updated - a.updated).map(appSummary) };
  },

  get_chat(owner, { chat: id }) {
    const chat = appChat(owner, id);
    const roles = { user: 'user', text: 'assistant' };
    return { ...appSummary(chat), messages: chat.items.filter((item) => roles[item.kind]).map((item) => ({ role: roles[item.kind], text: item.text })) };
  },

  stop(owner, { chat: id }) { handlers.stop(appChat(owner, id).id); return {}; },

  delete_chat(owner, { chat: id }) { handlers.delete_chat(appChat(owner, id).id); return {}; },

  async suggest_ideas(owner, { chat: id, hint }) {
    const { ideas: found, error, model, cost } = await suggestFor(appChat(owner, id), hint);
    if (error) throw new Error(error);
    return { ideas: found, model, cost };
  },

  async list_models() {
    const { models, error } = await getModels();
    if (error || !apiKey) throw new Error(error || 'Add your API key in Tally first.');
    return { models: models.map(({ id, name }) => ({ id, name })) };
  },
};

// Turns the window's chat events into the smaller set that api.js documents.
function publishToApp(chat, event) {
  const send = (name, data) => api?.publish(chat.app, { event: name, chat: chat.id, ...data });
  if (event.type === 'started') send('started', { text: event.text });
  if (event.type === 'delta') send('delta', { text: event.text });
  if (event.type === 'deleted') send('deleted', {});
  if (event.type === 'tool' || (event.type === 'item' && event.item.kind === 'tool')) {
    const { name, status, input } = event.item;
    if (status === 'asking') send('approval_needed', { tool: name, input });
    else send('tool', { tool: name, status });
  }
  if (event.type === 'end') {
    const items = chat.items.slice(chat.items.findLastIndex((item) => item.kind === 'user') + 1);
    const join = (kind) => items.filter((item) => item.kind === kind).map((item) => item.text).join('\n\n');
    send('finished', { text: join('text'), error: join('error'), stopped: items.some((item) => item.kind === 'note' && item.text === 'Stopped.'), cost: items.find((item) => item.kind === 'cost')?.amount || 0, chat_cost: chat.cost });
  }
}

async function runTurn(chat, text) {
  let session = live.get(chat.id);
  try {
    if (!session) { starting.add(chat.id); session = await startSession(chat); }
    session.busy = true;
    Object.assign(session, { turnStarted: Date.now(), turnStart: chat.items.length, turnTools: 0 });
    if (session.model !== chat.model) { await session.query.setModel(chat.model); session.model = chat.model; }
    session.queue.push(text);
  } catch (error) {
    addItem(chat, { kind: 'error', text: error.message });
    starting.delete(chat.id);
    if (session) endTurn(chat, session);
    else emitChat(chat, { type: 'end', chat: summary(chat) });
  } finally { starting.delete(chat.id); }
}

function publicSettings() {
  const { key, api: hidden, ...rest } = settings;
  return rest;
}

function openLink(url) {
  if (/^https?:\/\//i.test(url)) shell.openExternal(url);
}

// ---------- window ----------

function titleBar() {
  const dark = nativeTheme.shouldUseDarkColors;
  return { color: dark ? '#1b2125' : '#ffffff', symbolColor: dark ? '#dfe7e9' : '#1a242b', height: 52 };
}

function applyTheme() { nativeTheme.themeSource = settings.theme; }

function createWindow() {
  applyTheme();
  win = new BrowserWindow({
    width: 1120, height: 760, minWidth: 640, minHeight: 480,
    backgroundColor: titleBar().color,
    icon: path.join(__dirname, 'icon.ico'),
    titleBarStyle: 'hidden',
    titleBarOverlay: titleBar(),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  win.loadFile('index.html');
  win.webContents.setWindowOpenHandler(({ url }) => { openLink(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (event, url) => { event.preventDefault(); openLink(url); });
  // F5 and Ctrl+R reload the window only. Chats run in this process, so a turn in
  // progress keeps going and the reloaded window picks it up again (renderer.js, start).
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const reload = input.key === 'F5' || ((input.control || input.meta) && !input.alt && input.key.toLowerCase() === 'r');
    if (!reload) return;
    event.preventDefault();
    win.webContents.reloadIgnoringCache();
  });
  win.webContents.on('context-menu', (_event, { isEditable, selectionText }) => {
    const roles = isEditable ? ['cut', 'copy', 'paste', 'selectAll'] : selectionText ? ['copy'] : [];
    if (roles.length) Menu.buildFromTemplate(roles.map((role) => ({ role }))).popup();
  });
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => { if (win.isMinimized()) win.restore(); win.focus(); });
  app.whenReady().then(() => {
    loadData();
    if (process.platform !== 'darwin') Menu.setApplicationMenu(null);
    for (const [name, handler] of Object.entries(handlers)) ipcMain.handle(name, (_event, ...args) => handler(...args));
    nativeTheme.on('updated', () => { if (process.platform !== 'darwin') win.setTitleBarOverlay(titleBar()); });
    createWindow();
    updates.init();
    restartApi().then(() => emit('api', apiStatus()));
  });
  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', () => {
    for (const id of [...live.keys()]) { saveChat(chats.get(id)); closeSession(id); }
  });
}

// Decision log:
// v0.0.0 rev 0
// - Architecture
//  - Claude Agent SDK per chat, not own tool loop
//  - One long-lived session per chat, not one per message
//  - Idle sessions close on chat switch, resume later
// - Rejected
//  - Loading folder .claude settings (hooks run unasked)
//  - Console billing endpoint for balance (undocumented)
// - Discovered
//  - No API returns remaining credits
//  - SDK cost total is cumulative, also across resume
//  - Mid-turn cost only via experimental usage call
// - Future
//  - Image attachments
//  - Subagents, once their steps can be shown
//
// v0.1.0 rev 1
// - API
//  - Programs see only chats they made
//  - Approvals stay in the window
//  - New program chats always start in ask mode
// - Discovered
//  - Two quick sends could start two sessions
//
// v0.2.0 rev 2
// - Permissions
//  - "Edit without asking" (SDK acceptEdits) replaced by an always allow toggle
//    decided in askPermission; acceptEdits still asked before commands
// - Headless
//  - --headless hands over to headless.js before Electron loads
//  - ANTHROPIC_API_KEY is used when no key is saved
//
// v0.3.0 rev 3
// - Plans and missions (phases.js)
//  - Prompts to the SDK never start with "/" (the SDK has its own /plan)
//  - Missions survive turn ends, not restarts: active ones load as paused
//  - Plain chats get Read/Write/Edit, limited to the plan README by the guard
// - Discovered
//  - SDK custom tools need zod 4, a peer dependency that was not installed
// - Ideas (ideas.js)
//  - One direct Messages call on Haiku (Sonnet if Haiku fails), not a session
//  - Charged to the chat like a turn, so totals and the chart include it
//  - Also a local API method (suggest_ideas), shared with headless.js
// - Discovered
//  - Ideas spend in chat.cost broke the resume baseline: added chat.sdkCost
