/*
File: headless.js
Version: 0.3.0
Revision: 3
Last Edited: 12/16/2026
Status: Work In Progress

Purpose:
  Headless Tally (Tally.exe --headless). A background process with no window,
  built to use as little memory as possible, that lets a program on
  the same computer (a Godot game, a script, an editor plugin) chat with Claude
  through the local API in api.js, while Tally keeps the chats, the running
  Claude sessions and the money totals.
  It solves one problem: giving a game Claude without putting the API key in
  the game, and always knowing what each chat cost.

Conceptual Design:
  Claude work is not reimplemented here. Each chat is one Claude Agent SDK
  session (the engine behind Claude Code), so file tools, shell commands,
  prompt caching, context compaction and cost figures all come from the SDK.
  Tally adds storage, a permission policy, a running tally and the local API.

  A chat is one of two kinds, fixed by its first message:
    no folder  -> plain chat, web search and web reading only
    folder     -> Claude Code tools, working in that folder

  There is no person at a window to answer approvals. Anything the SDK would
  ask about (file edits, shell commands, folders outside the chat's own) is
  refused automatically and Claude is told so, unless Tally was started with
  --always-allow, which allows all of it. Read-only work inside the folder
  never needs approval.

  Memory: under Tally.exe this file starts a copy of itself in Node mode
  (ELECTRON_RUN_AS_NODE) with V8 tuned for size, and the Electron process quits
  before Chromium starts. Each live session is a Claude Code process, the
  biggest cost, so a session closes as soon as its turn ends and the next
  message resumes it. Only chats made by programs are loaded.

Architecture / Data Flow:
  app -> api.js -> apiMethods -> runTurn() -> live session -> SDK -> API
  SDK messages -> handleMessage() -> chat.items -> publishToApp() -> api.js

  chats : Map of id -> chat, loaded from <data>/chats/<id>.json
  live  : Map of id -> running session {query, queue, lastTotal, busy}
  settings : <data>/settings.json, holds the API token and the default model

  A chat's items array is its transcript. Item kinds:
    user, text, tool, error, note, cost
  user items carry the time sent; cost items carry that time, the turn's cost
  and its tokens {input, output, cacheRead, cacheWrite} (null when unknown).
  chat.tokens is the session's running token total, like chat.cost.
  The SDK keeps its own transcript in <data>/claude, used for resuming.

Invariants / Rules:
  - The API key comes only from the ANTHROPIC_API_KEY environment variable. It
    is never written to disk and never sent to a program over the API.
  - Approvals are refused unless --always-allow was given at startup. The API
    must never gain a way to approve: a program must not be able to approve
    its own file edits and commands.
  - The SDK always runs in its 'default' mode, so every such action reaches
    decidePermission().
  - lastTotal comes from asking the new session itself (usage call) before
    the first message: the SDK resumes from the total it last saved, which can
    be older than what Tally charged. chat.sdkCost (or chat.cost on older
    chats) is only a fallback guess. Headless resumes on every message, so a
    wrong baseline would show up on every turn.
  - A total below lastTotal means the baseline was wrong: re-baseline and
    charge nothing. Never reset to 0; that charged whole sessions again.
  - Use isBusy(), not live.get(id).busy: a session needs a moment to start and a
    second message in that moment would start a second session.
  - chat.folder never changes after the first message. The SDK ties a session
    to its working directory, so resuming elsewhere would lose the history.
  - total_cost_usd from the SDK is cumulative for a session. Never add it up;
    only the difference from live.lastTotal may be charged.
  - settingSources stays empty. A folder's own .claude settings can contain
    hooks and allow-rules that would run commands without asking.
  - CLAUDE_CONFIG_DIR stays inside the data folder so Tally never mixes with an
    installed Claude Code's login, settings or history.
  - No Electron API is used, so the same file runs under Node and Tally.exe.
  - The Electron relaunch must happen before anything else is loaded.

Usage / Editing Specifications:
  Node 20+ or the bundled Tally.exe (Electron 45, runs this file as Node).
  Claude Agent SDK 0.3.x (ESM only, so it is loaded by import()).
    Tally.exe --headless [--parent-pid <pid>] [--always-allow]
    node headless.js [--parent-pid <pid>] [--always-allow]
  Started from Tally.exe, the process that keeps running is a new one: a
  program that wants to stop Tally should pass --parent-pid, not kill the pid
  it started.
  Environment:
    ANTHROPIC_API_KEY  required, the Anthropic API key
    TALLY_API_TOKEN    token programs must send; without it one is made once,
                       saved in settings.json and printed at startup
    TALLY_API_PORT     local API port, default 47615
    TALLY_MODEL        default model for new chats
    TALLY_DATA_DIR     data folder, default the same one the window app used
    TALLY_BASE_URL     a different API address, for testing
    TALLY_PARENT_PID   same as --parent-pid
    TALLY_ALWAYS_ALLOW 1 is the same as --always-allow
    TALLY_IDLE_SECONDS keep a session open this long after a turn, default 0;
                       higher answers follow-ups faster but holds memory
  With a parent pid, Tally quits shortly after that process ends, so a game
  that starts Tally does not leave it running.
  Messages go to stderr and to <data>/tally.log, because Tally.exe on Windows
  has no console.

Current Implementation:
  Streaming chats over the local API, folder mode with approvals refused or,
  with --always-allow, allowed, saved chats that resume, per-turn and per-chat
  cost with tokens and time per turn (as main.js records them), idea
  suggestions (suggest_ideas, shared with main.js through ideas.js), at most 4
  answers at once, quit with the parent process.

  Plans and missions are window-only (approval needs a person, and the plan
  guard and mission tools live in main.js). Headless refuses /plan and
  /mission, and refuses to continue a chat the window left in plan or
  mission mode, rather than run it without those rules.

Known Bugs / Active Investigation:
  - Cost updates after each step, not while text streams. Force-quitting leaves
    the step in progress uncounted until the chat is continued.

Non-Goals / Restrictions:
  - No "skip all permissions" mode, and no way to approve over the API.
  - No credit balance estimate (there was no API for it and no window to set it).

Dependencies / Integration:
  api.js speaks the local protocol, apiMethods below is what it may call.
  godot/tally_client.gd is the Godot client.
  main.js loads this file when it sees --headless, before Electron loads.
  It shares the data folder with the window app but runs separately; do not
  run both against the same chats at once.
*/

// Smaller V8 heap settings; Tally is waiting on the network most of the time.
const NODE_FLAGS = ['--optimize-for-size', '--max-semi-space-size=1', '--lite-mode'];

// Under Electron, run again as plain Node and let Electron quit before Chromium starts.
if (process.versions.electron && !process.env.ELECTRON_RUN_AS_NODE) {
  const args = process.argv.slice(1).filter((arg) => arg.startsWith('-') || /^\d+$/.test(arg));
  require('node:child_process').spawn(process.execPath, [...NODE_FLAGS, __filename, ...args], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, detached: true, stdio: 'ignore', windowsHide: true,
  }).unref();
  process.exit(0);
}

const { randomBytes, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startApi } = require('./api.js');
const ideas = require('./ideas.js');

const VERSION = require('./package.json').version;
const API_URL = process.env.TALLY_BASE_URL || 'https://api.anthropic.com';
const DATA_DIR = process.env.TALLY_DATA_DIR || defaultDataDir();
const CHATS_DIR = path.join(DATA_DIR, 'chats');
const SCRATCH_DIR = path.join(DATA_DIR, 'scratch');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
const LOG_FILE = path.join(DATA_DIR, 'tally.log');

const CHAT_TOOLS = ['WebSearch', 'WebFetch'];
const FOLDER_TOOLS = ['Bash', 'PowerShell', 'Read', 'Edit', 'Write', 'NotebookEdit', 'Glob', 'Grep', ...CHAT_TOOLS];
const CHAT_PROMPT = 'You are Claude, a helpful assistant. Answer in Markdown. Be clear and direct.';
const DENIED = 'Tally is running headless and nobody can approve this action, so it was refused. Do the task without it, or explain what the user should do instead.';
const MAX_OUTPUT = 20000;
const API_PORT = Number(process.env.TALLY_API_PORT) || 47615;
const MAX_APP_TURNS = 4;
const IDLE_MS = (Number(process.env.TALLY_IDLE_SECONDS) || 0) * 1000;
const ALWAYS_ALLOW = process.argv.includes('--always-allow') || process.env.TALLY_ALWAYS_ALLOW === '1';
const PARENT_CHECK_MS = 2000;

const apiKey = (process.env.ANTHROPIC_API_KEY || '').trim();
const chats = new Map();
const live = new Map();
const starting = new Set(); // chats whose session is being started
const suggesting = new Set(); // chats waiting for ideas
let modelList = []; // last answer of the Models API, for picking a cheap model
let api = null;
let settings = { model: 'claude-sonnet-5-5', api: { token: '' } };

// Same folder Electron used for userData, so chats from the window app carry over.
function defaultDataDir() {
  if (process.platform === 'win32') return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Tally');
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'Tally');
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'Tally');
}

function log(...parts) {
  const line = new Date().toISOString() + ' ' + parts.join(' ');
  console.error(line);
  try { fs.appendFileSync(LOG_FILE, line + '\n'); } catch { /* the log is a convenience */ }
}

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
  try {
    const saved = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    // A settings file from the window app has more fields; only these matter now.
    if (saved.model) settings.model = saved.model;
    if (saved.api?.token) settings.api.token = saved.api.token;
  } catch { /* first run */ }
  if (process.env.TALLY_MODEL) settings.model = process.env.TALLY_MODEL;
  for (const name of fs.readdirSync(CHATS_DIR)) {
    if (!name.endsWith('.json')) continue;
    try {
      const chat = JSON.parse(fs.readFileSync(path.join(CHATS_DIR, name), 'utf8'));
      if (!chat.app) continue; // the window's own chats are never reachable here
      settleTools(chat);
      chats.set(chat.id, chat);
    } catch (error) { log('Skipped unreadable chat', name, error.message); }
  }
}

// Tools that were still open when a turn ended will never report back.
function settleTools(chat) {
  for (const item of chat.items) {
    if (item.kind === 'tool' && (item.status === 'running' || item.status === 'asking')) item.status = 'stopped';
  }
}

// ---------- chat events ----------

function emitChat(chat, event) {
  if (chat.app) publishToApp(chat, event);
}

function isBusy(id) { return starting.has(id) || !!live.get(id)?.busy; }

function addItem(chat, item) {
  chat.items.push(item);
  emitChat(chat, { type: 'item', item });
}

// ---------- models ----------

async function fetchModels() {
  const response = await fetch(API_URL + '/v1/models?limit=100', {
    headers: { 'x-api-key': apiKey, 'anthropic-version': '2026-10-21' },
    signal: AbortSignal.timeout(15000),
  });
  if (response.status === 401 || response.status === 403) throw new Error('Anthropic did not accept the key in ANTHROPIC_API_KEY.');
  if (!response.ok) throw new Error('Anthropic answered with error ' + response.status + '. Try again in a moment.');
  const { data } = await response.json();
  modelList = data.map(({ id, display_name, line, created_at }) => ({ id, name: display_name.replace(/^Claude /, ''), line, created: created_at }));
  return modelList;
}

// ---------- Claude sessions ----------

function sessionEnv() {
  const env = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (!/^(ANTHROPIC_|CLAUDE|ELECTRON_|TALLY_)/i.test(name)) env[name] = value;
  }
  return {
    ...env,
    ANTHROPIC_API_KEY: apiKey,
    ANTHROPIC_BASE_URL: API_URL,
    CLAUDE_CONFIG_DIR: path.join(DATA_DIR, 'claude'),
    CLAUDE_AGENT_SDK_CLIENT_APP: 'tally-headless/' + VERSION,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_AUTOUPDATER: '1',
  };
}

function folderPrompt({ folder, instructions }) {
  const parts = instructions ? [instructions] : [];
  try { parts.push('Project instructions from CLAUDE.md:\n\n' + fs.readFileSync(path.join(folder, 'CLAUDE.md'), 'utf8')); } catch { /* optional file */ }
  return { type: 'preset', preset: 'claude_code', append: parts.join('\n\n') || undefined };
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
  const { query } = await import('@anthropic-ai/claude-agent-sdk');
  const queue = messageQueue();
  const session = { queue, lastTotal: chat.session ? chat.sdkCost ?? chat.cost : 0, lastTokens: chat.session ? chat.tokens || null : tokenTotals(), turnCost: 0, model: chat.model, busy: true, stopping: false, errors: '' };
  session.query = query({
    prompt: queue,
    options: {
      model: chat.model,
      cwd: chat.folder || SCRATCH_DIR,
      additionalDirectories: chat.allow.folders,
      systemPrompt: chat.folder ? folderPrompt(chat) : chat.instructions || CHAT_PROMPT,
      tools: chat.folder ? FOLDER_TOOLS : CHAT_TOOLS,
      allowedTools: chat.folder ? chat.allow.rules : CHAT_TOOLS,
      permissionMode: 'default',
      canUseTool: (name, input, options) => decidePermission(chat, name, input, options),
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
    problem = 'Claude\'s memory of this chat is missing. Send the message again to continue without it.';
  }
  addItem(chat, { kind: 'error', text: problem || session.errors.trim() || 'Claude stopped unexpectedly. Send the message again.' });
  endTurn(chat, session);
}

function closeSession(id) {
  const session = live.get(id);
  if (!session) return;
  live.delete(id);
  clearTimeout(session.idle);
  session.busy = false;
  session.queue.close();
  session.query.close();
}

function endTurn(chat, session) {
  session.busy = false;
  settleTools(chat);
  chat.updated = Date.now();
  saveChat(chat);
  emitChat(chat, { type: 'end' });
  // Nobody switches chats here, so an idle session closes by itself.
  clearTimeout(session.idle);
  if (!IDLE_MS) return setImmediate(() => { if (live.get(chat.id) === session && !session.busy) closeSession(chat.id); });
  session.idle = setTimeout(() => { if (live.get(chat.id) === session && !session.busy) closeSession(chat.id); }, IDLE_MS);
}

function handleMessage(chat, session, message) {
  if (message.type === 'system' && message.subtype === 'init') chat.session = message.session_id;
  else if (message.type === 'system' && message.subtype === 'compact_boundary') addItem(chat, { kind: 'note', text: 'Earlier messages were condensed to save space.' });
  else if (message.type === 'stream_event') handleStream(chat, message);
  else if (message.type === 'assistant') handleAssistant(chat, message);
  else if (message.type === 'user') { handleToolResults(chat, session, message); chargeSoFar(chat, session); }
  else if (message.type === 'result') handleResult(chat, session, message);
}

function handleStream(chat, { event, parent_tool_use_id }) {
  if (parent_tool_use_id) return;
  if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') emitChat(chat, { type: 'delta', text: event.delta.text });
}

function handleAssistant(chat, { message, parent_tool_use_id, error }) {
  if (parent_tool_use_id) return;
  for (const block of message.content) {
    if (block.type === 'text' && block.text.trim()) addItem(chat, { kind: error ? 'error' : 'text', text: block.text, reason: error });
    if (block.type === 'tool_use') addItem(chat, { kind: 'tool', id: block.id, name: block.name, input: block.input, status: 'running', output: '' });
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
  saveChat(chat);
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
  if (session.stopping) addItem(chat, { kind: 'note', text: 'Stopped.' });
  else if (result.subtype !== 'success') addItem(chat, { kind: 'error', text: result.errors?.join('\n') || 'Claude could not finish this turn.' });
  session.stopping = false;
  addItem(chat, { kind: 'cost', amount: session.turnCost, time: session.turnStarted || Date.now(), tokens: turnTokens(chat, session, result) });
  session.turnCost = 0;
  endTurn(chat, session);
}

// ---------- permissions ----------

// Only reached for actions that need approval. There is nobody to ask.
async function decidePermission(chat, name, input, { toolUseID }) {
  if (ALWAYS_ALLOW) return { behavior: 'allow', updatedInput: input };
  if (!chat.items.some((item) => item.id === toolUseID)) addItem(chat, { kind: 'tool', id: toolUseID, name, input, status: 'running', output: '' });
  updateTool(chat, toolUseID, { status: 'denied' });
  log('Refused', name, 'in chat', chat.id);
  return { behavior: 'deny', message: DENIED };
}

// ---------- turns ----------

async function send({ id, text, folder, model, app: owner, title, instructions }) {
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY is not set for Tally. Set it and start Tally again.');
  let chat = chats.get(id);
  const workFolder = chat ? chat.folder : folder;
  if (workFolder && !fs.existsSync(workFolder)) throw new Error('The folder ' + workFolder + ' is no longer there.');
  if (chat && isBusy(id)) throw new Error('Claude is still working on the last message.');
  // Without the window's guard and mission tools these rules would silently lapse.
  if (chat?.phase === 'plan' || chat?.phase === 'mission') throw new Error(`This chat is in ${chat.phase} mode, which only runs in the Tally window. Continue it there, or start a new chat.`);
  if (!chat) {
    chat = { id: randomUUID(), title: (title || text).trim().split('\n')[0].slice(0, 60), folder: folder || '', cost: 0, session: '', allow: { rules: [], folders: [] }, items: [], app: owner, instructions };
    chats.set(chat.id, chat);
  }
  Object.assign(chat, { model, mode: 'default', updated: Date.now() });
  chat.items.push({ kind: 'user', text, time: Date.now() });
  saveChat(chat);
  runTurn(chat, text);
  // Later, so a program learns the chat's id from the reply before any event.
  setImmediate(() => emitChat(chat, { type: 'started', text }));
  return chat;
}

async function runTurn(chat, text) {
  let session = live.get(chat.id);
  try {
    if (!session) { starting.add(chat.id); session = await startSession(chat); }
    session.busy = true;
    session.turnStarted = Date.now();
    clearTimeout(session.idle);
    if (session.model !== chat.model) { await session.query.setModel(chat.model); session.model = chat.model; }
    session.queue.push(text);
  } catch (error) {
    addItem(chat, { kind: 'error', text: error.message });
    starting.delete(chat.id);
    if (session) endTurn(chat, session);
    else emitChat(chat, { type: 'end' });
  } finally { starting.delete(chat.id); }
}

function stop(id) {
  const session = live.get(id);
  if (!session?.busy) return;
  session.stopping = true;
  session.query.interrupt().catch(() => {});
}

// A cheap model reads the chat and proposes next steps (ideas.js). Not a turn.
async function suggestIdeas(chat, hint = '') {
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY is not set for Tally.');
  // Its cost item would land inside the running turn's results.
  if (isBusy(chat.id)) throw new Error('Claude is still working. Ask for ideas when the turn is over.');
  if (suggesting.has(chat.id)) throw new Error('Ideas are already on their way.');
  suggesting.add(chat.id);
  try {
    if (!modelList.length) await fetchModels().catch(() => {}); // ideas.js has a fallback list
    const result = await ideas.suggest({ apiKey, apiUrl: API_URL, chat, models: modelList, hint });
    if (!chats.has(chat.id)) throw new Error('The chat was deleted.');
    // Paid for even when the answer was unusable. Not added to chat.sdkCost.
    chat.cost += result.amount;
    chat.items.push(...ideas.itemsFor(result));
    saveChat(chat);
    log('Ideas for chat', chat.id, 'from', result.model, 'cost $' + result.amount.toFixed(5), result.error || '');
    if (result.error) throw new Error(result.error);
    return { ideas: result.ideas, model: result.model, cost: result.amount };
  } finally { suggesting.delete(chat.id); }
}

function deleteChat(id) {
  const chat = chats.get(id);
  if (!chat) return;
  closeSession(id);
  chats.delete(id);
  emitChat(chat, { type: 'deleted' });
  fs.rmSync(path.join(CHATS_DIR, id + '.json'), { force: true });
}

// ---------- local API ----------

// A program only ever reaches the chats it made.
function appChat(owner, id) {
  const chat = chats.get(id);
  if (chat?.app !== owner) throw new Error('There is no chat with that id.');
  return chat;
}

function appSummary(chat) {
  const { id, title, folder, model, cost } = chat;
  return { chat: id, title, folder, model, cost, busy: isBusy(id) };
}

function checkText(params, names) {
  for (const name of names) if (params[name] !== undefined && typeof params[name] !== 'string') throw new Error(name + ' must be text.');
}

const apiMethods = {
  async send(owner, params) {
    checkText(params, ['text', 'chat', 'title', 'model', 'instructions', 'folder']);
    const { text, chat: id, title, model, instructions, folder } = params;
    if (!text?.trim()) throw new Error('text is empty.');
    // The SDK would read these as its own slash commands.
    if (/^\/(plan|mission)\b/i.test(text.trim())) throw new Error('/plan and /mission need the Tally window, where plans are approved.');
    const chat = id ? appChat(owner, id) : null;
    if (!chat && folder && !path.isAbsolute(folder)) throw new Error('folder must be a full path.');
    if ([...chats.values()].filter((entry) => entry.app && isBusy(entry.id)).length >= MAX_APP_TURNS) throw new Error('Too many answers at once. Wait for one to finish.');
    const made = await send({ id, text, title, instructions, folder, app: owner, model: model || chat?.model || settings.model });
    return { chat: made.id };
  },

  list_chats(owner) {
    return { chats: [...chats.values()].filter((chat) => chat.app === owner).sort((a, b) => b.updated - a.updated).map(appSummary) };
  },

  get_chat(owner, { chat: id }) {
    const chat = appChat(owner, id);
    const roles = { user: 'user', text: 'assistant' };
    return { ...appSummary(chat), messages: chat.items.filter((item) => roles[item.kind]).map((item) => ({ role: roles[item.kind], text: item.text })) };
  },

  stop(owner, { chat: id }) { stop(appChat(owner, id).id); return {}; },

  delete_chat(owner, { chat: id }) { deleteChat(appChat(owner, id).id); return {}; },

  suggest_ideas(owner, { chat: id, hint }) { return suggestIdeas(appChat(owner, id), hint); },

  async list_models() {
    if (!apiKey) throw new Error('ANTHROPIC_API_KEY is not set for Tally.');
    try { return { models: (await fetchModels()).map(({ id, name }) => ({ id, name })) }; }
    catch (error) { throw new Error(error.name === 'Error' ? error.message : 'Could not reach Anthropic. Check the internet connection.'); }
  },
};

// Turns internal chat events into the smaller set that api.js documents.
function publishToApp(chat, event) {
  const send = (name, data) => api?.publish(chat.app, { event: name, chat: chat.id, ...data });
  if (event.type === 'started') send('started', { text: event.text });
  if (event.type === 'delta') send('delta', { text: event.text });
  if (event.type === 'deleted') send('deleted', {});
  if (event.type === 'tool' || (event.type === 'item' && event.item.kind === 'tool')) send('tool', { tool: event.item.name, status: event.item.status });
  if (event.type === 'end') {
    const items = chat.items.slice(chat.items.findLastIndex((item) => item.kind === 'user') + 1);
    const join = (kind) => items.filter((item) => item.kind === kind).map((item) => item.text).join('\n\n');
    send('finished', { text: join('text'), error: join('error'), stopped: items.some((item) => item.kind === 'note' && item.text === 'Stopped.'), cost: items.find((item) => item.kind === 'cost')?.amount || 0, chat_cost: chat.cost });
  }
}

// ---------- start and stop ----------

function apiToken() {
  if (process.env.TALLY_API_TOKEN) return process.env.TALLY_API_TOKEN;
  if (!settings.api.token) {
    settings.api.token = randomBytes(24).toString('base64url');
    saveSettings();
  }
  log('No TALLY_API_TOKEN set. Using the token saved in', SETTINGS_FILE + ':', settings.api.token);
  return settings.api.token;
}

function parentPid() {
  const index = process.argv.indexOf('--parent-pid');
  return Number(index >= 0 ? process.argv[index + 1] : process.env.TALLY_PARENT_PID) || 0;
}

function isRunning(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code === 'EPERM'; }
}

let quitting = false;
async function quit(code = 0) {
  if (quitting) return;
  quitting = true;
  for (const id of [...live.keys()]) { saveChat(chats.get(id)); closeSession(id); }
  if (api) await api.close();
  log('Tally stopped.');
  process.exit(code);
}

async function main() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  loadData();
  if (!apiKey) log('Warning: ANTHROPIC_API_KEY is not set. Programs can connect, but every send will fail.');
  const next = startApi({ port: API_PORT, token: apiToken(), version: VERSION, methods: apiMethods, onChange: () => log('Apps connected:', next.names().join(', ') || 'none') });
  try { await next.listen(); api = next; }
  catch (error) {
    log(error.code === 'EADDRINUSE' ? 'Port ' + API_PORT + ' is in use. Is Tally already running?' : error.message);
    return quit(1);
  }
  log('Tally', VERSION, 'headless, listening on 127.0.0.1:' + API_PORT, '- data in', DATA_DIR, ALWAYS_ALLOW ? '- always allow is ON' : '- approvals are refused');
  const parent = parentPid();
  if (parent) {
    log('Will quit when process', parent, 'ends.');
    setInterval(() => { if (!isRunning(parent)) quit(0); }, PARENT_CHECK_MS);
  }
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => quit(0));
}

main();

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
// - Headless
//  - Split from main.js, entered with --headless; the window app stays
//  - Relaunched as Node under Tally.exe, V8 tuned for size
//  - Key from ANTHROPIC_API_KEY only, never stored
//  - Approvals refused, or all allowed with --always-allow
//  - Sessions close when their turn ends (TALLY_IDLE_SECONDS to keep them)
//  - --parent-pid quits Tally with the game
// - Rejected
//  - Approving over the API (a program could approve itself)
//  - Credit balance estimate (needed the window to set it)
// - Discovered
//  - The port bind doubles as the single-instance lock
//
// v0.3.0 rev 3
// - Parity with main.js 0.3
//  - suggest_ideas through the shared ideas.js
//  - Turn time from the turn's start, as main.js does
//  - Chats left in plan or mission mode by the window are refused, not run
//    without their rules
// - Discovered
//  - Idea spend in chat.cost broke the resume baseline; added chat.sdkCost
