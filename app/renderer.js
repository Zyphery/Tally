/*
File: renderer.js
Version: 0.5.0
Revision: 5
Last Edited: 12/16/2026
Status: Work In Progress

Purpose:
  Draws the Tally window: the chat list, the transcript, the message box, the
  model menu and permission toggle, the settings, the two money figures and
  each chat's cost chart.
  It holds no authority. Every decision (what was saved, what was spent, whether
  a tool may run) is made in main.js; this file shows it and sends back clicks.

Conceptual Design:
  Text sits in a centred column and money sits in the gutter beside it. Each
  turn (one message plus everything Claude did for it) carries its own price, the
  header carries the chat's total, the sidebar the credits left. That gutter is
  the app's identity, so keep other things out of it.

Architecture / Data Flow:
  window.tally (preload.js) is the only way out of this file.
  'chat-event' types received from main.js:
    delta  text to append to the answer being written
    item   a finished transcript item, replaces the streamed draft
    tool   new state of a tool item (asking, running, done, failed, denied)
    status short label for what Claude is doing
    spent  new money figures: chat, this turn, balance
    end    turn finished, with the fresh chat summary
    started a message was sent; drawn here only when another program sent it
    deleted the chat is gone, possibly removed by the program that made it
    phase  plan or mission state changed, with the fresh chat summary
  state.draft is the streamed text not yet confirmed by an 'item'.
  drafts holds each chat's unsent message text ('' is the new chat page).

Invariants / Rules:
  - Model output goes through DOMPurify before it becomes HTML. Everything else
    is set with textContent.
  - Events for a chat that is not open only update the chat list.
  - The folder button is locked once a chat has started; main.js ties the
    session to it.
  - state.settings.model and mode describe the open chat; state.defaults is what
    a new chat starts with. "Always allow" switched on in a chat must never leak
    into the next one.
  - Plan buttons show only on the newest presented plan, while the chat is in
    plan mode and Claude is idle (syncPlanCards). main.js checks again.
  - The message box belongs to the open chat. Save it with keepDraft() before
    state.chat changes and restore it with showDraft() after.

Usage / Editing Specifications:
  Plain browser script, no build step. Libraries come from script tags in
  index.html: marked, DOMPurify, hljs. GDScript is not in the hljs bundle, so it
  is highlighted as Python.
  "Suggest new ideas" asks main.js for a cheap model's ideas; they come back as
  a 'suggestions' item drawn as a card whose buttons fill the message box.
  The chart is plain SVG built here: cost per message on a linear axis above,
  tokens per message on a log10 axis below, both over the time each message
  was sent. Messages saved before times were recorded are left out.
  RATES holds list prices in dollars per million tokens, taken from Anthropic's
  pricing page on 12/16/2026. It is only a label in the model menu; real costs
  come from main.js.
*/

const $ = (id) => document.getElementById(id);

const RATES = {
  'claude-fable-5-2': ['$8', '$40'],
  'claude-opus-5-5': ['$4', '$20'],
  'claude-sonnet-5-5': ['$2', '$10'],
  'claude-haiku-5-5': ['$0.10', '$0.50'],
};
const LINES = {
  fable: 'Most capable, for the hardest work',
  opus: 'Complex coding and analysis',
  sonnet: 'Everyday work, good value',
  haiku: 'Fastest and cheapest',
};
const MODES = {
  default: ['Ask before changes', 'Claude asks before editing files or running commands. Click to always allow.'],
  allowAll: ['Always allow', 'Claude edits files and runs commands without asking. Click to ask again.'],
};
const VERBS = {
  Bash: 'Run', PowerShell: 'Run', Read: 'Read', Edit: 'Edit', Write: 'Write', NotebookEdit: 'Edit', Glob: 'Find files', Grep: 'Search', WebSearch: 'Search the web', WebFetch: 'Open page',
  mcp__tally__compare_images: 'Compare images', mcp__tally__start_plan: 'Plan mode', mcp__tally__start_mission: 'Mission', mcp__tally__complete_mission: 'Mission complete', mcp__tally__mission_blocked: 'Needs you',
};
const COMMANDS = [['/plan', 'Plan first: read and discuss only, then approve or refine'], ['/mission', 'Keep working until a goal is met']];
const MISSION_STATES = { active: 'Working', paused: 'Paused', blocked: 'Needs you', complete: 'Complete', ended: 'Ended' };
const STATES = { asking: 'Needs your OK', running: 'Working', done: 'Done', failed: 'Failed', denied: 'Declined', stopped: 'Stopped' };

applyLook(localStorage.getItem('accent') || '', localStorage.getItem('background') || ''); // before anything is drawn, so the color does not jump
const state = { api: {}, chats: [], models: [], settings: {}, chat: null, folder: '', draft: '', status: '' };
const drafts = new Map();
const ideasWaiting = new Set(); // chats whose ideas are on their way
const IDEA_KINDS = { bug: 'Bug', performance: 'Performance', feature: 'Feature', quality: 'Quality', test: 'Tests', docs: 'Docs', idea: 'Idea' };
let turn = null;
let drawQueued = false;

// ---------- helpers ----------

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(text, className, action) {
  const node = el('button', className, text);
  node.type = 'button';
  node.addEventListener('click', action);
  return node;
}

function money(amount) {
  if (amount > 0 && amount < 0.01) return '<$0.01';
  return (amount < 0 ? '-$' : '$') + Math.abs(amount).toFixed(2);
}

function baseName(folder) { return folder.split(/[\\/]/).filter(Boolean).pop() || folder; }

function modelName(id) { return state.models.find((model) => model.id === id)?.name || id.replace(/^claude-/, ''); }

// ---------- markdown ----------

// Markdown images never load by themselves (that would let a message phone home).
// They become a marker that markImages() turns into a picture when the path is a local file.
const escapeHtml = (text) => String(text).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
marked.use({ renderer: { image: ({ href, text }) => `<span class="md-image" data-src="${escapeHtml(href)}">${escapeHtml(text)}</span>` } });

function renderMarkdown(node, text, { images = true } = {}) {
  node.innerHTML = DOMPurify.sanitize(marked.parse(text, { gfm: true, breaks: true }), { FORBID_TAGS: ['img', 'style', 'form', 'input', 'button'], FORBID_ATTR: ['style', 'id'] });
  if (images) markImages(node);
  for (const code of node.querySelectorAll('pre > code')) {
    const name = /language-(\S+)/.exec(code.className)?.[1]?.toLowerCase();
    const language = { gdscript: 'python', gd: 'python', gdshader: 'glsl' }[name] || name;
    if (language && hljs.getLanguage(language)) code.innerHTML = hljs.highlight(code.textContent, { language }).value;
    const box = el('div', 'code');
    code.parentElement.replaceWith(box);
    const copy = button('Copy', '', () => {
      navigator.clipboard.writeText(code.textContent);
      copy.textContent = 'Copied';
      setTimeout(() => { copy.textContent = 'Copy'; }, 1500);
    });
    const pre = el('pre');
    pre.append(code);
    box.append(pre, copy);
  }
}

// ---------- pictures named by a path ----------
// A path to an image in a message, a Read of an image, or ![](path) shows the picture.
// main.js read_image does the reading; only local image files, nothing remote.

const IMAGE_EXT = /\.(png|jpe?g|gif|webp)$/i;
const BARE_IMAGE_PATH = /["'`“]([A-Za-z]:[\\/][^"'`<>|*?\r\n]+?\.(?:png|jpe?g|gif|webp))["'`”]|((?:[A-Za-z]:[\\/]|\/)[^\s"'`<>|*?()[\]]+\.(?:png|jpe?g|gif|webp))(?![\w])/gi;
const imageCache = new Map();

function isLocalImageRef(ref) {
  ref = (ref || '').trim();
  return ref.length > 0 && ref.length < 500 && IMAGE_EXT.test(ref) && !/^(https?|data|blob|ftp):/i.test(ref) && !/^(\\\\|\/\/)/.test(ref);
}

function loadLocalImage(ref) {
  const key = (state.chat?.id || '') + '|' + ref;
  if (!imageCache.has(key)) {
    const pending = tally.read_image(state.chat?.id || '', ref).catch(() => ({ error: 'failed' }));
    imageCache.set(key, pending);
    pending.then((result) => { if (result.error) imageCache.delete(key); }); // a file may appear later
  }
  return imageCache.get(key);
}

function imageFigure(ref, result) {
  const figure = el('figure', 'local-image');
  const image = el('img');
  image.src = result.src;
  image.alt = result.name;
  image.addEventListener('click', () => figure.classList.toggle('big'));
  figure.title = ref + ' (click to enlarge)';
  figure.append(image, el('figcaption', '', result.name));
  return figure;
}

// Pictures for refs, in a box placed after anchor (or inside it when it is the root).
function showImagesAfter(anchor, root, refs) {
  const box = el('div', 'local-images');
  if (anchor === root) root.append(box); else anchor.after(box);
  Promise.all(refs.map(loadLocalImage)).then((results) => {
    results.forEach((result, index) => { if (!result.error) box.append(imageFigure(refs[index], result)); });
    if (!box.children.length) box.remove();
  });
}

function markImages(root) {
  for (const marker of root.querySelectorAll('.md-image')) {
    let ref = marker.dataset.src || '';
    try { ref = decodeURI(ref); } catch { /* keep as written */ }
    const alt = marker.textContent;
    if (!isLocalImageRef(ref)) { marker.replaceWith(document.createTextNode('[image' + (alt ? ': ' + alt : '') + ']')); continue; }
    loadLocalImage(ref).then((result) => marker.replaceWith(result.error ? document.createTextNode('[image not found: ' + ref + ']') : imageFigure(ref, result)));
  }
  const found = new Map(); // block -> refs
  const add = (node, ref) => {
    ref = ref.trim();
    if (!isLocalImageRef(ref)) return;
    const block = node.closest?.('table') || node.closest?.('p, li, blockquote, h1, h2, h3, h4, h5, h6') || root;
    const refs = found.get(block) || found.set(block, []).get(block);
    if (!refs.includes(ref)) refs.push(ref);
  };
  for (const code of root.querySelectorAll('code, a')) if (!code.closest('pre')) add(code, code.textContent);
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, { acceptNode: (node) => node.parentElement.closest('pre, code, a') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT });
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    for (const match of node.data.matchAll(BARE_IMAGE_PATH)) add(node.parentElement, match[1] || match[2]);
  }
  for (const [block, refs] of found) showImagesAfter(block, root, refs);
}

// ---------- transcript ----------

function startTurn() {
  // A mission round can start before the last turn's live parts were redrawn.
  turn?.status.remove();
  turn?.draft.remove();
  const section = el('section', 'turn');
  turn = { body: el('div', 'body'), price: el('div', 'price'), draft: el('div', 'prose'), status: el('div', 'status') };
  section.append(turn.body, turn.price);
  $('transcript').append(section);
}

function addToTurn(node) {
  if (!turn) startTurn();
  turn.body.append(node);
  if (turn.status.isConnected) turn.body.append(turn.status);
}

function drawItem(item) {
  if (item.kind === 'user') { startTurn(); addToTurn(drawUser(item.text, item.files)); }
  if (item.kind === 'auto') { startTurn(); addToTurn(el('div', 'auto', item.text)); }
  if (item.kind === 'suggestions') { startTurn(); addToTurn(drawIdeas(item)); }
  if (item.kind === 'text') { const node = el('div', 'prose'); renderMarkdown(node, item.text); addToTurn(node); }
  if (item.kind === 'note') addToTurn(el('div', 'note', item.text));
  if (item.kind === 'error') addToTurn(drawError(item));
  if (item.kind === 'tool') addToTurn(drawTool(item));
  if (item.kind === 'compare') addToTurn(drawCompare(item));
  if (item.kind === 'cost' && turn) { turn.price.textContent = money(item.amount); turn.price.title = 'Cost of this message: $' + item.amount.toFixed(4); }
}

function drawError(item) {
  const node = el('div', 'error', item.text);
  node.setAttribute('role', 'alert');
  if (/credit balance/i.test(item.text) || item.reason === 'billing_error') {
    const row = el('div', 'row');
    row.append(button('Add credits', 'secondary', () => tally.open_link('https://platform.claude.com/settings/billing')));
    node.append(row);
  }
  if (item.reason === 'authentication_failed') {
    const row = el('div', 'row');
    row.append(button('Replace key', 'secondary', () => showWelcome(true)));
    node.append(row);
  }
  return node;
}

function drawUser(text, files = []) {
  const node = el('div', 'user');
  const command = /^\/(plan|mission)\b\s*/i.exec(text);
  if (command) node.append(el('span', 'command', '/' + command[1].toLowerCase()), text.slice(command[0].length));
  else node.textContent = text;
  markImages(node);
  if (files.length) {
    const pictures = el('div', 'user-images');
    const list = el('div', 'user-files');
    for (const file of files) {
      if (file.thumb) { const image = el('img', 'user-image'); image.src = file.thumb; image.alt = file.name; image.title = file.name + ' (' + sizeLabel(file.size) + ')'; pictures.append(image); continue; }
      const chip = el('span', 'file-chip', file.name);
      chip.title = file.name + ' (' + sizeLabel(file.size) + ')';
      list.append(chip);
    }
    node.append(...[pictures, list].filter((part) => part.children.length));
  }
  return node;
}

function toolTarget({ input }) {
  const target = (input.a && input.b ? input.a + ' vs ' + input.b : '') || input.command || input.file_path || input.notebook_path || input.pattern || input.query || input.url || input.goal || input.reason || input.evidence || '';
  const folder = state.chat?.folder;
  return folder && target.startsWith(folder) ? target.slice(folder.length + 1) : target;
}

function toolPreview({ name, input }) {
  if (name === 'Edit' || name === 'Write') {
    const pre = el('pre', 'diff');
    const add = (text, kind, mark) => { for (const line of (text || '').split('\n')) pre.append(el('span', kind, mark + line)); };
    if (name === 'Edit') add(input.old_string, 'cut', '- ');
    add(name === 'Edit' ? input.new_string : input.content, 'add', '+ ');
    return pre;
  }
  return el('pre', '', input.command || JSON.stringify(input, null, 2));
}

// ---------- ideas ----------

function drawIdeas(item) {
  const card = el('div', 'ideas-card');
  const head = el('div', 'ideas-head');
  head.append(el('span', 'badge', 'Ideas'), el('span', 'by', 'Suggested by ' + modelName(item.model) + ' from this chat'));
  card.append(head);
  if (item.hint) { const note = el('div', 'ideas-hint', 'Your hint: ' + item.hint); note.title = item.hint; card.append(note); }
  for (const idea of item.ideas) {
    const node = el('div', 'idea');
    const title = el('div', 'idea-title');
    const kind = el('span', 'kind', IDEA_KINDS[idea.kind] || 'Idea');
    kind.dataset.kind = idea.kind;
    title.append(kind, el('strong', '', idea.title));
    const row = el('div', 'row');
    row.append(button('Use', 'secondary', () => useIdea(idea.prompt)), button('Plan it', 'quiet', () => useIdea('/plan ' + idea.prompt)));
    row.title = idea.prompt;
    node.append(title, el('p', '', idea.why), row);
    card.append(node);
  }
  return card;
}

// Fills the message box for the person to read, edit and send.
function useIdea(text) {
  $('input').value = text;
  sizeInput();
  $('input').focus();
  $('input').setSelectionRange(text.length, text.length);
}

async function suggestIdeas() {
  const id = state.chat?.id;
  if (!id || ideasWaiting.has(id)) return;
  ideasWaiting.add(id);
  drawPage();
  const hint = $('input').value.trim(); // the message box steers the ideas; it is not sent or cleared
  const reply = await tally.suggest_ideas(id, hint);
  ideasWaiting.delete(id);
  if (reply.chat) updateSummary(reply.chat);
  if (reply.balance !== undefined) state.settings.balance = reply.balance;
  if (state.chat?.id === id) {
    if (reply.chat) state.chat.cost = reply.chat.cost;
    for (const item of reply.items || []) drawItem(item);
    if (reply.error) addToTurn(el('div', 'error', reply.error));
    following = true;
    followBottom();
  }
  drawPage();
}

$('ideas_button').addEventListener('click', suggestIdeas);

// ---------- plans and missions ----------

function drawPlan(item) {
  const { title = 'Plan', brief = '', changes = [], expect = [], goal = '' } = item.input;
  const card = el('div', 'plan-card');
  card.dataset.tool = item.id;
  card.dataset.status = item.status;
  const list = (heading, lines) => {
    if (!lines.length) return [];
    const ul = el('ul');
    ul.append(...lines.map((line) => el('li', '', line)));
    return [el('h4', '', heading), ul];
  };
  const head = el('div', 'plan-head');
  head.append(el('span', 'badge', 'Plan'), el('strong', '', title));
  card.append(head, el('p', 'brief', brief), ...list('What will change', changes), ...list('What to expect', expect));
  if (goal) card.append(el('h4', '', 'Done when'), el('p', 'goal', goal));
  const actions = el('div', 'plan-actions');
  const notes = el('textarea', 'plan-notes');
  notes.rows = 2;
  notes.placeholder = 'Notes for a better plan (optional, leave empty to let Claude review it)';
  const row = el('div', 'row');
  row.append(
    button('Approve as mission', 'primary', () => planAction('approve')),
    button('Refine', 'secondary', () => planAction('refine', notes.value)),
    button('Open README', 'quiet', openReadme),
    button('Leave plan mode', 'quiet', leavePlan),
  );
  actions.append(notes, row);
  actions.hidden = true;
  card.append(actions);
  return card;
}

function syncPlanCards() {
  const cards = [...document.querySelectorAll('.plan-card')];
  const open = state.chat?.phase === 'plan' && !state.chat.busy;
  cards.forEach((card, index) => { card.querySelector('.plan-actions').hidden = !(open && index === cards.length - 1 && card.dataset.status === 'done'); });
}

async function openReadme() {
  const reply = await tally.open_readme(state.chat.id);
  if (reply?.error) alert(reply.error);
}

async function planAction(action, text = '') {
  started(await tally.plan_action(state.chat.id, { action, text }));
}

async function leavePlan() {
  const reply = await tally.plan_action(state.chat.id, { action: 'leave' });
  if (reply.error) { alert(reply.error); return; }
  Object.assign(state.chat, reply.chat);
  updateSummary(reply.chat);
  state.status = '';
  drawPage();
}

async function missionAction(action) {
  const reply = await tally.mission_action(state.chat.id, action);
  if (action === 'end') { if (reply.chat) { Object.assign(state.chat, reply.chat); updateSummary(reply.chat); drawPage(); } return; }
  started(reply);
}

// The bar above the message box while a plan or mission runs.
function drawPhaseBar() {
  const chat = state.chat;
  const bar = $('phase_bar');
  const phase = chat?.phase || 'chat';
  bar.hidden = phase === 'chat';
  bar.dataset.phase = phase;
  if (bar.hidden) return bar.replaceChildren();
  if (phase === 'plan') {
    bar.replaceChildren(el('span', 'badge', 'Plan mode'), el('span', 'what', chat.plan?.presented ? 'Plan ready: approve it or ask for changes below.' : 'Claude reads and discusses only; the plan goes into its own README.'), button('Open README', 'quiet', openReadme), button('Leave plan mode', 'quiet', leavePlan));
    return;
  }
  const { goal, status, reason, rounds } = chat.mission;
  bar.dataset.status = status;
  const label = status === 'active' ? (chat.busy ? 'Working' + (rounds ? ', round ' + (rounds + 1) : '') : 'Working') : MISSION_STATES[status] + (reason ? ': ' + reason : '');
  const what = el('span', 'what');
  what.title = goal + '\n' + label;
  what.append(el('strong', '', goal), el('span', 'state', label));
  const end = button('End mission', 'quiet', () => {
    if (!end.classList.contains('sure')) { end.classList.add('sure'); end.textContent = 'End it?'; return; }
    missionAction('end');
  });
  bar.replaceChildren(el('span', 'badge', 'Mission'), what, ...(status !== 'active' && !chat.busy ? [button('Resume', 'secondary', () => missionAction('resume'))] : []), end);
}

function drawSlashHint() {
  const text = $('input').value;
  const matches = /^\/[a-z]*$/i.test(text) ? COMMANDS.filter(([name]) => name.startsWith(text.toLowerCase())) : [];
  $('slash_hint').hidden = !matches.length;
  $('slash_hint').replaceChildren(...matches.map(([name, hint]) => {
    const node = button('', 'option', () => { $('input').value = name + ' '; sizeInput(); $('input').focus(); });
    node.append(el('strong', '', name), el('span', '', hint));
    return node;
  }));
}

// A, B and A - B side by side. Click a picture to enlarge it (the three stay in step).
function drawCompare(item) {
  const card = el('section', 'compare');
  const row = el('div', 'compare-row');
  const panel = (label, src, caption) => {
    const figure = el('figure', 'compare-panel');
    const image = el('img');
    image.src = src;
    image.alt = label;
    image.addEventListener('click', () => card.classList.toggle('big'));
    figure.title = 'Click to enlarge';
    figure.append(el('div', 'compare-label', label), image, el('figcaption', '', caption));
    return figure;
  };
  row.append(
    panel('A', item.a.src, item.a.name + ' (' + item.a.size.width + '\u00d7' + item.a.size.height + ')'),
    panel('B', item.b.src, item.b.name + ' (' + item.b.size.width + '\u00d7' + item.b.size.height + ')'),
    panel('A \u2212 B', item.diff.src, 'Black = no change' + (item.gain > 1 ? ', brightened ' + item.gain + '\u00d7' : '')),
  );
  card.append(row, el('p', 'compare-summary', item.summary));
  if (item.note) card.append(el('p', 'compare-note', item.note));
  return card;
}

function drawTool(item) {
  if (item.name === 'mcp__tally__present_plan') return drawPlan(item);
  const node = el('details', 'tool');
  node.dataset.tool = item.id;
  node.dataset.status = item.status;
  const line = el('summary');
  line.append(el('span', 'verb', VERBS[item.name] || item.name), el('span', 'target', toolTarget(item)), el('span', 'state', STATES[item.status]));
  const detail = el('div', 'detail');
  detail.append(toolPreview(item));
  if (item.output) detail.append(el('pre', '', item.output));
  node.append(line, detail);
  // Reading a picture shows it. Only once it was allowed and done, never while Claude is still asking.
  if (item.name === 'Read' && item.status === 'done' && isLocalImageRef(item.input.file_path)) {
    loadLocalImage(item.input.file_path).then((result) => { if (result.error) return; detail.prepend(imageFigure(item.input.file_path, result)); node.open = true; });
  }
  if (item.status === 'asking') {
    node.open = true;
    const ask = el('div', 'ask');
    const answer = (choice) => () => tally.answer(state.chat.id, item.id, choice);
    if (item.reason) ask.append(el('p', '', item.reason));
    ask.append(button('Allow', 'primary', answer('allow')));
    if (item.canAlways) ask.append(button('Always allow in this chat', 'secondary', answer('always')));
    ask.append(button('Decline', 'quiet', answer('deny')));
    node.append(ask);
  }
  return node;
}

function drawLive() {
  drawQueued = false;
  if (!turn) return;
  if (state.draft) { if (!turn.draft.isConnected) addToTurn(turn.draft); renderMarkdown(turn.draft, state.draft, { images: false }); }
  else turn.draft.remove();
  turn.status.textContent = state.status;
  if (state.chat?.busy && state.status && !state.draft) turn.body.append(turn.status);
  else turn.status.remove();
  followBottom();
}

function queueLive() {
  if (drawQueued) return;
  drawQueued = true;
  requestAnimationFrame(drawLive);
}

let following = true;
$('scroll').addEventListener('scroll', () => {
  const box = $('scroll');
  following = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
});
function followBottom() { if (following) $('scroll').scrollTop = $('scroll').scrollHeight; }

// ---------- page ----------

// Chats with an answer the user has not opened yet. Kept across restarts.
const unread = new Set(JSON.parse(localStorage.getItem('unread') || '[]'));
function setUnread(id, on) {
  if (unread.has(id) === on) return;
  if (on) unread.add(id); else unread.delete(id);
  localStorage.setItem('unread', JSON.stringify([...unread]));
}

// The one status a chat's dot shows, most urgent first. null draws no dot.
function chatStatus(chat) {
  const mission = chat.phase === 'mission' ? chat.mission?.status : '';
  if (chat.asking) return ['asking', 'Needs your OK to continue'];
  if (chat.busy) return mission ? ['working', 'Mission working'] : chat.phase === 'plan' ? ['working', 'Planning'] : ['working', 'Working'];
  if (mission === 'blocked') return ['error', 'Mission needs you'];
  if (chat.ended === 'error') return ['error', 'Last turn failed'];
  if (chat.phase === 'plan') return chat.plan?.presented ? ['plan', 'Plan ready for your approval'] : ['plan', 'In plan mode'];
  if (chat.ended === 'question') return ['question', 'Claude asked you a question'];
  if (mission === 'paused') return ['paused', 'Mission paused'];
  if (unread.has(chat.id)) return ['unread', 'New reply'];
  if (mission === 'complete') return ['done', 'Mission complete'];
  return null;
}

// Right click (or the menu key) on a chat. Delete asks once more before it goes.
function closeChatMenu() { document.querySelector('.chat-menu')?.remove(); }
function showChatMenu(chat, x, y) {
  closeChatMenu();
  const menu = el('div', 'chat-menu');
  menu.setAttribute('role', 'menu');
  const fork = button('Fork chat (keep context)', '', () => { closeChatMenu(); forkChat(chat.id); });
  fork.setAttribute('role', 'menuitem');
  fork.disabled = !chat.canFork || chat.busy;
  fork.title = !chat.canFork ? 'Send a message first' : chat.busy ? 'Available when Claude has finished' : '';
  const remove = button('Delete chat', 'danger', async () => {
    if (!remove.classList.contains('sure')) { remove.classList.add('sure'); remove.textContent = 'Click again to delete'; return; }
    closeChatMenu();
    await tally.delete_chat(chat.id);
    drafts.delete(chat.id);
    setUnread(chat.id, false);
    state.chats = state.chats.filter((entry) => entry !== chat);
    if (state.chat?.id === chat.id) newChat(); else drawList();
  });
  remove.setAttribute('role', 'menuitem');
  const moves = [];
  const folderKey = (folder) => (folder || '').replace(/[\\/]+$/, '').toLowerCase().replace(/\//g, '\\');
  for (const project of state.settings.projects || []) {
    if (project.id !== chat.project && chat.folder && folderKey(project.folder) === folderKey(chat.folder)) moves.push([project.id, 'Move to project ' + project.name]);
  }
  if (chat.project) moves.push(['', 'Remove from project']);
  const moveItems = moves.map(([projectId, label]) => {
    const node = button(label, '', async () => {
      closeChatMenu();
      const reply = await tally.move_chat(chat.id, projectId);
      if (reply.error) { alert(reply.error); return; }
      updateSummary(reply.chat);
      if (state.chat?.id === chat.id) state.chat.project = reply.chat.project;
      drawPage();
    });
    node.setAttribute('role', 'menuitem');
    return node;
  });
  menu.append(fork, ...moveItems, remove);
  document.body.append(menu);
  menu.style.left = Math.max(4, Math.min(x, innerWidth - menu.offsetWidth - 4)) + 'px';
  menu.style.top = Math.max(4, Math.min(y, innerHeight - menu.offsetHeight - 4)) + 'px';
  (fork.disabled ? remove : fork).focus();
}
document.addEventListener('mousedown', (event) => { if (!event.target.closest('.chat-menu')) closeChatMenu(); });
document.addEventListener('keydown', (event) => { if (event.key === 'Escape') closeChatMenu(); });
addEventListener('blur', closeChatMenu);
addEventListener('resize', closeChatMenu);

// One row of the chat list. Inside a project the folder name is left out: the project says it.
function chatRow(chat, inProject) {
  const row = el('div', 'chat' + (chat.id === state.chat?.id ? ' current' : '') + (chat.busy ? ' busy' : ''));
  const open = button('', 'open', () => openChat(chat.id));
  open.append(el('span', 'name', chat.title), el('span', 'cost', money(chat.cost)));
  const phase = chat.phase === 'plan' ? 'Plan' : chat.phase === 'mission' ? (chat.mission.status === 'active' ? 'Mission' : 'Mission ' + MISSION_STATES[chat.mission.status].toLowerCase()) : '';
  const where = chat.asking ? 'Needs your OK' : [phase, chat.app, !inProject && chat.folder && baseName(chat.folder)].filter(Boolean).join(', ');
  row.classList.toggle('asking', !!chat.asking);
  if (where) open.append(el('span', 'where', where));
  const status = chatStatus(chat);
  if (status) {
    const dot = el('span', 'dot is-' + status[0]);
    const detail = chat.phase === 'mission' && chat.mission?.goal ? 'Goal: ' + chat.mission.goal : chat.phase === 'plan' && chat.plan?.presented?.brief ? chat.plan.presented.brief : chat.hint;
    dot.title = open.title = status[1] + (detail ? '\n' + detail : '');
    open.append(dot);
    open.setAttribute('aria-label', chat.title + ', ' + money(chat.cost) + ', ' + status[1]);
  }
  row.addEventListener('contextmenu', (event) => { event.preventDefault(); showChatMenu(chat, event.clientX, event.clientY); });
  row.append(open);
  return row;
}

// Most urgent first: what a collapsed project shows about the chats hidden in it.
const PROJECT_DOTS = ['asking', 'error', 'question', 'plan', 'working', 'paused', 'unread'];

function projectSection(project, chats) {
  const section = el('div', 'project' + (project.collapsed ? ' collapsed' : ''));
  const head = el('div', 'project-head');
  const toggle = button('', 'project-toggle', () => {
    project.collapsed = !project.collapsed;
    tally.update_project(project.id, { collapsed: project.collapsed });
    drawList();
  });
  toggle.setAttribute('aria-expanded', !project.collapsed);
  toggle.title = project.folder;
  toggle.append(el('span', 'chevron'), el('span', 'project-name', project.name), el('span', 'project-count', String(chats.length)));
  if (project.collapsed) {
    const worst = PROJECT_DOTS.find((kind) => chats.some((chat) => chatStatus(chat)?.[0] === kind));
    if (worst) { const dot = el('span', 'dot is-' + worst); dot.title = 'A chat in this project needs attention'; toggle.append(dot); }
  }
  const add = button('+', 'project-add', () => newChat(project.id));
  add.title = 'New chat in ' + project.name;
  add.setAttribute('aria-label', 'New chat in ' + project.name);
  head.append(toggle, add);
  head.addEventListener('contextmenu', (event) => { event.preventDefault(); showProjectMenu(project, event.clientX, event.clientY); });
  section.append(head);
  const body = el('div', 'project-chats');
  body.append(...chats.map((chat) => chatRow(chat, true)));
  if (!chats.length) body.append(el('div', 'project-empty', 'No chats yet'));
  section.append(body);
  return section;
}

function drawList() {
  const list = $('chat_list');
  const projects = state.settings.projects || [];
  const sorted = [...state.chats].sort((a, b) => b.updated - a.updated);
  const known = new Set(projects.map((project) => project.id));
  const header = el('div', 'list-label');
  const create = button('+', 'project-add', () => openProjectDialog());
  create.title = 'New project';
  create.setAttribute('aria-label', 'New project');
  header.append(el('span', '', 'Projects'), create);
  const loose = sorted.filter((chat) => !known.has(chat.project));
  list.replaceChildren(
    header,
    ...projects.map((project) => projectSection(project, sorted.filter((chat) => chat.project === project.id))),
    ...(projects.length ? [el('div', 'list-label', 'Chats')] : []),
    ...loose.map((chat) => chatRow(chat, false)),
  );
}

// Right click on a project: new chat, rename, remove (the chats stay, just outside the project).
function showProjectMenu(project, x, y) {
  closeChatMenu();
  const menu = el('div', 'chat-menu');
  menu.setAttribute('role', 'menu');
  const item = (label, className, action) => { const node = button(label, className, action); node.setAttribute('role', 'menuitem'); return node; };
  const remove = item('Remove project', 'danger', async () => {
    if (!remove.classList.contains('sure')) { remove.classList.add('sure'); remove.textContent = 'Click again to remove'; return; }
    closeChatMenu();
    const reply = await tally.remove_project(project.id);
    state.settings.projects = reply.projects;
    for (const summary of reply.chats) updateSummary(summary);
    if (state.chat?.project === project.id) state.chat.project = '';
    if (state.project === project.id) newChat();
    drawPage();
  });
  menu.append(
    item('New chat in project', '', () => { closeChatMenu(); newChat(project.id); }),
    item('Rename project', '', () => { closeChatMenu(); openProjectDialog(project); }),
    remove,
  );
  document.body.append(menu);
  menu.style.left = Math.max(4, Math.min(x, innerWidth - menu.offsetWidth - 4)) + 'px';
  menu.style.top = Math.max(4, Math.min(y, innerHeight - menu.offsetHeight - 4)) + 'px';
  menu.querySelector('button').focus();
}

// ---------- project dialog ----------

let editingProject = null;
let projectFolder = '';

function openProjectDialog(project = null) {
  editingProject = project;
  projectFolder = '';
  $('project_heading').textContent = project ? 'Rename project' : 'New project';
  $('project_save').textContent = project ? 'Save' : 'Create project';
  $('project_name').value = project ? project.name : '';
  $('project_folder_row').hidden = !!project;
  $('project_folder').textContent = '';
  $('project_error').textContent = '';
  $('project_dialog').showModal();
  $('project_name').focus();
}

$('project_pick').addEventListener('click', async () => {
  const folder = await tally.pick_folder();
  if (!folder) return;
  projectFolder = folder;
  $('project_folder').textContent = '\u200e' + folder;
  if (!$('project_name').value.trim()) $('project_name').value = baseName(folder);
});
$('project_cancel').addEventListener('click', () => $('project_dialog').close());
$('project_form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const name = $('project_name').value.trim();
  if (!name) { $('project_error').textContent = 'Give the project a name.'; return; }
  if (editingProject) {
    const reply = await tally.update_project(editingProject.id, { name });
    if (reply.error) { $('project_error').textContent = reply.error; return; }
    state.settings.projects = reply.projects;
    $('project_dialog').close();
    drawPage();
    return;
  }
  if (!projectFolder) { $('project_error').textContent = 'Choose the folder this project works in.'; return; }
  const reply = await tally.create_project({ name, folder: projectFolder });
  if (reply.error) { $('project_error').textContent = reply.error; return; }
  state.settings.projects = reply.projects;
  $('project_dialog').close();
  newChat(reply.project.id); // opens ready to chat in it
});

// ---------- updates ----------
// updates.js in main.js does the work; nothing downloads or restarts without a click here.

function updateText() {
  const { state: phase, current, version, percent, error, note } = state.update || {};
  const text = {
    off: note || '',
    current: 'You have the latest version.',
    checking: 'Checking for updates…',
    available: 'Version ' + version + ' is available.',
    downloading: 'Downloading version ' + version + ': ' + percent + '%',
    ready: 'Version ' + version + ' is ready. Restart Tally to install it.',
    error: 'Could not update: ' + error,
  }[phase] || '';
  return 'Version ' + current + '. ' + text;
}

function updateAction() {
  const phase = state.update?.state;
  if (phase === 'available') { tally.update_download(); return; }
  if (phase !== 'ready') return;
  const busy = state.chats.filter((chat) => chat.busy).length;
  if (busy && !confirm('Claude is still working in ' + busy + ' chat' + (busy === 1 ? '' : 's') + '. Restarting stops ' + (busy === 1 ? 'it' : 'them') + '. Restart anyway?')) return;
  tally.update_install();
}

function drawUpdate() {
  const { state: phase, version, percent } = state.update || {};
  const label = { available: 'Update ' + version + ' available', downloading: 'Downloading update… ' + percent + '%', ready: 'Restart to update to ' + version }[phase];
  $('update_button').hidden = !label;
  $('update_button').textContent = label || '';
  $('update_button').disabled = phase === 'downloading';
  $('update_button').dataset.phase = phase || '';
  $('update_note').textContent = updateText();
  $('update_check').hidden = phase === 'off';
  $('update_check').disabled = ['checking', 'downloading', 'ready'].includes(phase);
  const action = { available: 'Download update', ready: 'Restart and update' }[phase];
  $('update_action').hidden = !action;
  $('update_action').textContent = action || '';
}

$('update_button').addEventListener('click', updateAction);
$('update_action').addEventListener('click', updateAction);
$('update_check').addEventListener('click', async () => { state.update = await tally.update_check(); drawUpdate(); });
tally.on_update((status) => { state.update = status; drawUpdate(); });

function drawBalance() {
  const { balance } = state.settings;
  $('balance').classList.toggle('unset', !balance);
  $('balance').classList.toggle('low', !!balance && balance.left < 1);
  $('balance_amount').textContent = balance ? '≈ ' + money(Math.max(0, balance.left)) : 'Set balance';
  $('balance').title = balance ? 'Estimate from the balance you entered on ' + new Date(balance.set).toLocaleDateString() : 'Enter your balance to track it';
  $('balance_note').textContent = balance ? 'Entered ' + new Date(balance.set).toLocaleString() + '. About ' + money(Math.max(0, balance.left)) + ' left now.' : '';
}

function drawPage() {
  const { chat, settings } = state;
  const folder = chat ? chat.folder : state.folder;
  const project = (settings.projects || []).find((entry) => entry.id === (chat ? chat.project : state.project));
  $('title').textContent = chat ? chat.title : project ? 'New chat in ' + project.name : 'New chat';
  $('place').textContent = folder;
  $('chat_cost').hidden = !chat;
  if (chat) $('chat_cost_amount').textContent = money(chat.cost);
  $('fork_button').disabled = !chat?.canFork || !!chat?.busy;
  $('fork_button').title = !chat?.canFork ? 'Send a message first' : chat.busy ? 'Available when Claude has finished' : 'Start a new chat that keeps everything said so far';
  $('blank').hidden = !!chat;
  $('scroll').hidden = !chat;
  $('folder_button').textContent = folder ? baseName(folder) : 'No folder';
  $('folder_button').disabled = !!chat || !!project;
  $('folder_button').title = project ? 'This chat uses the folder of the project ' + project.name : chat ? 'The folder is fixed once a chat has started' : 'Choose a folder to work in';
  $('mode_button').hidden = !folder;
  $('mode_button').textContent = MODES[settings.mode][0];
  $('mode_button').title = MODES[settings.mode][1];
  $('mode_button').setAttribute('aria-pressed', settings.mode === 'allowAll');
  $('model_button').textContent = modelName(settings.model);
  $('stop').hidden = !chat?.busy;
  syncSend();
  const waiting = !!chat && ideasWaiting.has(chat.id);
  $('ideas_button').hidden = !chat;
  $('ideas_button').disabled = waiting || !!chat?.busy;
  const hinted = !!$('input').value.trim();
  $('ideas_button').textContent = waiting ? 'Finding ideas…' : hinted ? 'Suggest ideas for this' : 'Suggest new ideas';
  $('ideas_button').title = chat?.busy ? 'Available when Claude has finished' : hinted ? 'A cheap model reads this chat and suggests ideas that follow what you typed. The text is not sent.' : 'A cheap model reads this chat and suggests what to do next. Type what you want (or do not want) first to steer it.';
  drawPhaseBar();
  drawQueue();
  syncPlanCards();
  drawList();
  drawFolders();
  drawBalance();
  drawUpdate();
}

function drawFolders() {
  const project = (state.settings.projects || []).find((entry) => entry.id === state.project);
  if (project) {
    const note = el('p', '', 'This chat will work in ' + project.folder + ', the folder of the project ' + project.name + '.');
    $('folders').replaceChildren(note);
    return;
  }
  const choose = (folder) => () => { state.folder = state.folder === folder ? '' : folder; drawPage(); $('input').focus(); };
  const all = [...new Set([state.folder, ...state.settings.folders].filter(Boolean))];
  $('folders').replaceChildren(...all.map((folder) => {
    const node = button('', folder === state.folder ? 'chosen' : '', choose(folder));
    node.setAttribute('aria-pressed', folder === state.folder);
    node.title = folder;
    node.append(el('strong', '', baseName(folder)), el('span', '', '\u200e' + folder));
    return node;
  }), button('Choose a folder', 'secondary', pickFolder));
}

async function pickFolder() {
  const folder = await tally.pick_folder();
  if (folder) state.folder = folder;
  drawPage();
  $('input').focus();
}

// ---------- menus ----------

function option(name, hint, checked, choose) {
  const node = button('', 'option', choose);
  node.setAttribute('role', 'menuitemradio');
  node.setAttribute('aria-checked', checked);
  node.append(el('strong', '', name));
  if (hint) node.append(el('span', '', hint));
  return node;
}

function drawModelMenu() {
  const choose = (model) => () => { setChoice({ model: model.id }); $('model_menu').hidePopover(); };
  const row = (model, hint) => {
    const node = option(model.name, hint, model.id === state.settings.model, choose(model));
    const rate = RATES[model.id];
    if (rate) node.append(el('span', 'rate', rate[0] + ' in, ' + rate[1] + ' out'));
    return node;
  };
  const newest = Object.keys(LINES).map((line) => state.models.filter((model) => model.line === line).sort((a, b) => b.created.localeCompare(a.created))[0]).filter(Boolean);
  const earlier = state.models.filter((model) => !newest.includes(model));
  const more = el('details');
  more.append(el('summary', '', 'Other models'), ...earlier.map((model) => row(model)));
  more.open = earlier.some((model) => model.id === state.settings.model);
  $('model_menu').replaceChildren(...newest.map((model) => row(model, LINES[model.line])), ...(earlier.length ? [more] : []), el('p', 'foot', 'Price per million tokens read in and written out.'));
}

function toggleMode() {
  const mode = state.settings.mode === 'allowAll' ? 'default' : 'allowAll';
  setChoice({ mode });
  if (state.chat) tally.set_mode(state.chat.id, mode);
}

// Choices made in an open chat stay with that chat. Those made on the new chat
// page become the starting point for later chats.
function setChoice(patch) {
  Object.assign(state.settings, patch);
  if (!state.chat) { Object.assign(state.defaults, patch); tally.save_settings(patch); }
  else if (patch.model) tally.set_model(state.chat.id, patch.model);
  drawPage();
}

for (const [menu, opener, draw] of [['model_menu', 'model_button', drawModelMenu]]) {
  $(menu).addEventListener('beforetoggle', (event) => {
    if (event.newState !== 'open') return;
    draw();
    const anchor = $(opener).getBoundingClientRect();
    const width = menu === 'model_menu' ? 390 : 290;
    $(menu).style.left = Math.max(8, menu === 'model_menu' ? anchor.right - width : anchor.left) + 'px';
    $(menu).style.bottom = innerHeight - anchor.top + 8 + 'px';
  });
}

// ---------- chats ----------

function draftKey() { return state.chat?.id || ''; }

function keepDraft() {
  const text = $('input').value;
  if (text.trim()) drafts.set(draftKey(), text); else drafts.delete(draftKey());
}

function showDraft() {
  $('input').value = drafts.get(draftKey()) || '';
  drawAttachments();
  sizeInput();
}

function newChat(projectId = '') {
  keepDraft();
  const wasInProject = !!state.project;
  const project = projectId && (state.settings.projects || []).find((entry) => entry.id === projectId);
  state.project = project ? project.id : '';
  if (project) state.folder = project.folder; else if (wasInProject) state.folder = '';
  Object.assign(state, { chat: null, draft: '', status: '' });
  Object.assign(state.settings, state.defaults);
  showDraft();
  drawPage();
  $('input').focus();
}

async function openChat(id) {
  const chat = await tally.get_chat(id);
  if (!chat) return;
  setUnread(id, false);
  keepDraft();
  Object.assign(state, { chat, status: chat.busy ? 'Working' : '' });
  showDraft();
  state.draft = chat.draft;
  Object.assign(state.settings, { model: chat.model, mode: chat.mode });
  turn = null;
  $('transcript').replaceChildren();
  for (const item of chat.items) drawItem(item);
  following = true;
  drawPage();
  drawLive();
  followBottom();
  $('input').focus();
}

async function sendMessage() {
  const text = $('input').value.trim();
  const files = filesFor();
  if ((!text && !files.length) || state.chat?.busy) return;
  const { model, mode } = state.settings;
  const isNew = !state.chat;
  const key = draftKey();
  if (isNew) { turn = null; $('transcript').replaceChildren(); }
  const reply = await tally.send({ id: state.chat?.id, text, folder: state.folder, project: state.project, model, mode, files: files.map(({ name, kind, mime, size, data, text: contents, thumb }) => ({ name, kind, mime, size, data, text: contents, thumb })) });
  const moved = draftKey() !== key; // another chat was opened while sending
  if (reply.error) { if (moved) return; if (isNew) alert(reply.error); else { addToTurn(el('div', 'error', reply.error)); followBottom(); } return; }
  drafts.delete(key);
  attachments.delete(key);
  state.settings.folders = reply.folders;
  if (moved) { updateSummary(reply.chat); drawList(); return; }
  $('input').value = '';
  sizeInput();
  drawAttachments(); // the sent files are no longer waiting in the message box
  started(reply);
}

// ---------- attached files ----------
// Dropped, pasted or picked files wait here, per chat, and go out with the next message.

const attachments = new Map(); // draft key -> [{ name, kind, mime, size, data, text, url }]
const FILE_LIMITS = { image: 5 * 1024 * 1024, pdf: 20 * 1024 * 1024, text: 500 * 1024, total: 30 * 1024 * 1024, count: 12 }; // same as main.js
const IMAGE_MIMES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
let pastes = 0;

function filesFor(key = draftKey()) { return attachments.get(key) || []; }

function sizeLabel(bytes) {
  return bytes < 1024 ? bytes + ' B' : bytes < 1024 * 1024 ? Math.round(bytes / 1024) + ' KB' : (bytes / 1024 / 1024).toFixed(1) + ' MB';
}

function readAsDataUrl(file) {
  return new Promise((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(reader.result); reader.onerror = () => reject(new Error('could not be read')); reader.readAsDataURL(file); });
}

// A small WebP copy kept in the chat so the picture can be shown after a restart.
async function makeThumb(file) {
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, 480 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    const thumb = canvas.toDataURL('image/webp', 0.8);
    return thumb.startsWith('data:image/webp') && thumb.length < 150000 ? thumb : '';
  } catch { return ''; }
}

// Throws a short reason when the file cannot be sent.
async function readAttachment(file) {
  const extension = (/\.([^.]+)$/.exec(file.name || '')?.[1] || '').toLowerCase();
  const generic = !file.name || /^image\.(png|jpe?g|gif|webp)$/i.test(file.name); // what a pasted screenshot is called
  const name = generic ? 'pasted-image-' + (++pastes) + '.' + (extension || (file.type.split('/')[1] || 'png')) : file.name;
  if (!file.size) throw new Error('is empty or is a folder');
  const supported = IMAGE_MIMES.includes(file.type);
  const kind = supported ? 'image' : file.type === 'application/pdf' || extension === 'pdf' ? 'pdf' : 'text';
  if (kind === 'text' && /^image\//.test(file.type) && file.type !== 'image/svg+xml') throw new Error('is an image type Claude cannot read (use PNG, JPEG, GIF or WebP)');
  if (file.size > FILE_LIMITS[kind]) throw new Error('is too large (limit ' + sizeLabel(FILE_LIMITS[kind]) + ' for this kind)');
  if (kind === 'text') {
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (bytes.subarray(0, 8000).includes(0)) throw new Error('looks like a binary file Claude cannot read');
    let text;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { throw new Error('is not UTF-8 text'); }
    return { name, kind, size: file.size, text };
  }
  const url = await readAsDataUrl(file);
  return { name, kind, mime: kind === 'pdf' ? 'application/pdf' : file.type, size: file.size, data: url.slice(url.indexOf(',') + 1), url: kind === 'image' ? url : '', thumb: kind === 'image' ? await makeThumb(file) : '' };
}

async function addFiles(list, skipped = 0) {
  const key = draftKey();
  const notes = skipped ? [skipped + ' folder' + (skipped === 1 ? '' : 's') + ' skipped: drop the files inside instead.'] : [];
  for (const file of [...list]) {
    try {
      const entry = await readAttachment(file);
      const current = filesFor(key);
      if (current.length >= FILE_LIMITS.count) throw new Error('was not added: at most ' + FILE_LIMITS.count + ' files per message');
      if (current.reduce((sum, item) => sum + item.size, 0) + entry.size > FILE_LIMITS.total) throw new Error('was not added: the files together are too large for one message');
      attachments.set(key, [...current, entry]);
    } catch (error) { notes.push((file.name || 'Pasted file') + ' ' + error.message + '.'); }
  }
  if (draftKey() === key) { drawAttachments(notes); syncSend(); }
}

function drawAttachments(notes = []) {
  const bar = $('attach_bar');
  const files = filesFor();
  bar.hidden = !files.length && !notes.length;
  bar.replaceChildren();
  if (files.length) {
    const row = el('div', 'attach-row');
    files.forEach((file, index) => {
      const chip = el('div', 'attach-chip');
      if (file.url) { const thumb = el('img', 'thumb'); thumb.src = file.url; thumb.alt = ''; chip.append(thumb); }
      else chip.append(el('span', 'ext', (/\.([^.]+)$/.exec(file.name)?.[1] || file.kind).slice(0, 4).toUpperCase()));
      const label = el('span', 'attach-name', file.name);
      label.title = file.name + ' (' + sizeLabel(file.size) + ')';
      const remove = button('×', 'queue-remove', () => { attachments.set(draftKey(), filesFor().filter((_, at) => at !== index)); drawAttachments(); syncSend(); });
      remove.setAttribute('aria-label', 'Remove ' + file.name);
      chip.append(label, el('span', 'attach-size', sizeLabel(file.size)), remove);
      row.append(chip);
    });
    bar.append(row);
  }
  for (const note of notes) { const line = el('div', 'attach-note', note); line.setAttribute('role', 'alert'); bar.append(line); }
}

$('attach_button').addEventListener('click', () => $('file_input').click());
$('file_input').addEventListener('change', () => { addFiles($('file_input').files); $('file_input').value = ''; });

// Paste: pictures and files go in the message; plain text pastes as usual.
document.addEventListener('paste', (event) => {
  const files = event.clipboardData?.files;
  if (!files?.length) return;
  const target = event.target;
  if (target.closest?.('dialog') || (target.matches?.('input, textarea') && target !== $('input'))) return;
  event.preventDefault();
  addFiles(files);
});

// Drop anywhere in the window. Without preventDefault the window would navigate to the file.
let dragDepth = 0;
const hasFiles = (event) => [...(event.dataTransfer?.types || [])].includes('Files');
addEventListener('dragenter', (event) => { if (!hasFiles(event)) return; event.preventDefault(); dragDepth++; $('drop_hint').hidden = false; });
addEventListener('dragover', (event) => { event.preventDefault(); if (hasFiles(event)) event.dataTransfer.dropEffect = 'copy'; });
addEventListener('dragleave', (event) => { if (hasFiles(event) && --dragDepth <= 0) { dragDepth = 0; $('drop_hint').hidden = true; } });
addEventListener('drop', (event) => {
  event.preventDefault();
  dragDepth = 0;
  $('drop_hint').hidden = true;
  if (!hasFiles(event) || $('welcome').hidden === false || $('chart_dialog').open) return;
  const entries = [...(event.dataTransfer.items || [])].map((item) => item.webkitGetAsEntry?.());
  const folders = entries.filter((entry) => entry?.isDirectory).length;
  addFiles([...event.dataTransfer.files].filter((file, index) => !entries[index]?.isDirectory), folders);
  $('input').focus();
});

// ---------- queue ----------
// Messages sent while Claude is busy wait in main.js and go out one per finished turn.

function syncSend() {
  const empty = !$('input').value.trim();
  const files = filesFor().length;
  $('send').disabled = empty && !files;
  $('send_wrap').classList.toggle('can-queue', !empty && !files && !!state.chat?.busy);
}

async function queueMessage() {
  const text = $('input').value.trim();
  if (filesFor().length && state.chat?.busy) { drawAttachments(['Files cannot be queued. Send them when Claude has finished.']); return; }
  if (!text) return;
  if (!state.chat?.busy) return sendMessage();
  const chat = state.chat;
  const reply = await tally.queue_add({ id: chat.id, text });
  if (reply.notBusy) { if (state.chat !== chat) return; chat.busy = false; drawPage(); return sendMessage(); } // the turn ended a moment ago
  if (reply.error) { addToTurn(el('div', 'error', reply.error)); return; }
  drafts.delete(chat.id);
  chat.queue = reply.queue;
  if (state.chat === chat) { $('input').value = ''; sizeInput(); drawQueue(); }
}

function drawQueue() {
  const bar = $('queue_bar');
  const queue = state.chat?.queue || [];
  bar.hidden = !queue.length;
  if (!queue.length) { bar.replaceChildren(); return; }
  const id = state.chat.id;
  const paused = !state.chat.busy;
  const head = el('div', 'queue-head');
  head.append(el('span', '', paused ? 'Queue paused, ' + queue.length + ' waiting' : 'Queued (' + queue.length + '), sent one at a time when Claude finishes'));
  if (paused) head.append(button('Send next', 'secondary', () => tally.queue_run(id)));
  bar.replaceChildren(head, ...queue.map((entry, index) => {
    const remove = button('×', 'queue-remove', async () => { const reply = await tally.queue_remove(id, index); if (state.chat?.id === id) { state.chat.queue = reply.queue; drawQueue(); } });
    remove.setAttribute('aria-label', 'Remove from queue: ' + entry.text.slice(0, 40));
    remove.title = 'Remove from queue';
    const row = el('div', 'queue-item');
    row.append(el('span', 'queue-text', entry.text), remove);
    return row;
  }));
}

// Draws a turn main.js has just started, from send, plan_action or mission_action.
function started(reply) {
  if (reply.error) { alert(reply.error); return; }
  state.project = '';
  state.chat = { ...state.chat, ...reply.chat };
  updateSummary(reply.chat);
  state.status = 'Thinking';
  following = true;
  drawItem({ kind: 'user', text: reply.text, files: reply.files });
  drawPage();
  drawLive();
}

function updateSummary(chat) {
  state.chats = [chat, ...state.chats.filter((entry) => entry.id !== chat.id)];
}

tally.on_chat_event((event) => {
  if (event.type === 'end') { updateSummary(event.chat); if (event.id !== state.chat?.id) setUnread(event.id, true); }
  if (event.type === 'spent') {
    state.settings.balance = event.balance;
    Object.assign(state.chats.find((chat) => chat.id === event.id) || {}, { cost: event.cost });
    if (event.id === state.chat?.id) { state.chat.cost = event.cost; if (turn) turn.price.textContent = money(event.turnCost); }
    drawPage();
    return;
  }
  if (event.type === 'queue') {
    if (event.id === state.chat?.id) { state.chat.queue = event.queue; drawQueue(); }
    return;
  }
  if (event.type === 'phase') {
    updateSummary(event.chat);
    if (event.id === state.chat?.id) {
      Object.assign(state.chat, event.chat);
      if (event.chat.busy && !state.status) state.status = 'Working';
      drawPage();
      queueLive();
    } else drawList();
    return;
  }
  if (event.type === 'deleted') {
    state.chats = state.chats.filter((chat) => chat.id !== event.id);
    if (event.id === state.chat?.id) newChat(); else drawList();
    return;
  }
  if (event.type === 'started') {
    if (!event.fromApp) return;
    updateSummary(event.chat);
    if (event.id === state.chat?.id) {
      Object.assign(state.chat, event.chat);
      state.status = 'Thinking';
      drawItem({ kind: 'user', text: event.text });
      drawPage();
      queueLive();
    } else drawList();
    return;
  }
  if (event.type === 'tool') {
    const chat = state.chats.find((entry) => entry.id === event.id);
    const asking = event.item.status === 'asking';
    if (chat && !!chat.asking !== asking) { chat.asking = asking; drawList(); }
  }
  if (event.id !== state.chat?.id) { if (event.type === 'end') drawList(); return; }
  if (event.type === 'delta') state.draft += event.text;
  if (event.type === 'status') state.status = event.text;
  if (event.type === 'mode') { state.settings.mode = event.mode; drawPage(); }
  if (event.type === 'item') {
    if (event.item.kind === 'text') { state.draft = ''; turn?.draft.remove(); }
    drawItem(event.item);
    state.status = event.item.kind === 'tool' ? '' : 'Working';
  }
  if (event.type === 'tool') {
    const old = document.querySelector(`[data-tool="${CSS.escape(event.item.id)}"]`);
    const fresh = drawTool(event.item);
    if (old && event.item.status !== 'asking' && old.dataset.status !== 'asking') fresh.open = old.open;
    old?.replaceWith(fresh);
    syncPlanCards();
    state.status = event.item.status === 'done' || event.item.status === 'failed' || event.item.status === 'denied' ? 'Working' : '';
  }
  if (event.type === 'end') {
    Object.assign(state.chat, event.chat);
    if ($('chart_dialog').open) showChart();
    for (const node of document.querySelectorAll('.tool[data-status=asking], .tool[data-status=running]')) {
      node.dataset.status = 'stopped';
      node.querySelector('.state').textContent = STATES.stopped;
      node.querySelector('.ask')?.remove();
    }
    if (state.draft) drawItem({ kind: 'text', text: state.draft });
    state.draft = state.status = '';
    drawPage();
  }
  queueLive();
});

// ---------- message box ----------

function sizeInput() {
  drawSlashHint();
  $('input').style.height = 'auto';
  $('input').style.height = Math.min(240, $('input').scrollHeight) + 'px';
  syncSend();
  if (state.chat) { const hinted = !!$('input').value.trim(); if ($('ideas_button').dataset.hinted !== String(hinted)) { $('ideas_button').dataset.hinted = hinted; drawPage(); } }
}

$('input').addEventListener('input', sizeInput);
$('input').addEventListener('keydown', (event) => {
  if (event.key === 'Tab' && !$('slash_hint').hidden) { event.preventDefault(); $('slash_hint').querySelector('button').click(); return; }
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.isComposing) { event.preventDefault(); queueMessage(); return; }
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); sendMessage(); }
});
$('composer').addEventListener('submit', (event) => { event.preventDefault(); if (state.chat?.busy) queueMessage(); else sendMessage(); });
$('queue_button').addEventListener('click', queueMessage);
$('stop').addEventListener('click', () => { state.status = 'Stopping'; queueLive(); tally.stop(state.chat.id); });
$('folder_button').addEventListener('click', pickFolder);
$('mode_button').addEventListener('click', toggleMode);
$('new_chat').addEventListener('click', () => newChat());

// ---------- cost chart ----------

const SVG = 'http://www.w3.org/2000/svg';

function svg(tag, attrs = {}, text) {
  const node = document.createElementNS(SVG, tag);
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
  if (text !== undefined) node.textContent = text;
  return node;
}

function exactMoney(amount) { return amount === 0 ? '$0' : amount < 0.01 ? '$' + amount.toPrecision(2) : '$' + amount.toFixed(amount < 1 ? 3 : 2); }
function tokenTotal(tokens) { return tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite; }
function tokenLabel(count) { return count >= 1e6 ? count / 1e6 + 'M' : count >= 1e3 ? count / 1e3 + 'k' : String(count); }

// 1, 2 or 5 times a power of ten, so axis labels stay round.
function niceStep(raw) {
  const power = 10 ** Math.floor(Math.log10(raw));
  return [1, 2, 5, 10].find((factor) => factor * power >= raw) * power;
}

// Seconds appear when ticks are under a minute apart, so labels never repeat. The date is
// added when the chat spans more than a day, or the ticks are a day or more apart.
function timeLabel(time, step, showDate) {
  const date = new Date(time);
  if (step >= 86400000) return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  const clock = date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit', second: step < 60000 ? '2-digit' : undefined });
  return showDate ? date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) + ' ' + clock : clock;
}

function pointTitle(point) {
  const lines = [new Date(point.time).toLocaleString(), exactMoney(point.cost)];
  if (point.tokens) {
    const { input, output, cacheRead, cacheWrite } = point.tokens;
    lines.push(tokenTotal(point.tokens).toLocaleString() + ' tokens', `in ${input.toLocaleString()}, out ${output.toLocaleString()}, cache read ${cacheRead.toLocaleString()}, cache write ${cacheWrite.toLocaleString()}`);
  } else lines.push('Tokens not recorded');
  return lines.join('\n');
}

// Two panels over one time axis: cost per message (linear) and tokens per message (log10).
// The time axis squeezes idle gaps out (chartaxis.js, not drawn) and shows only the zoomed part, view.v0..v1.
function drawChart(points, axis, view) {
  const width = 720, left = 70, right = 18, panel = 160, gap = 46, top = 26;
  const panels = [top, top + panel + gap];
  const height = panels[1] + panel + 34;
  const plot = svg('svg', { viewBox: `0 0 ${width} ${height}`, class: 'chart', role: 'img', 'aria-label': 'Cost and tokens per message over time' });
  const plotWidth = width - left - right;
  const xAt = (u) => left + (u - view.v0) / (view.v1 - view.v0) * plotWidth;
  const x = (time) => xAt(toAxis(axis, time));
  // Everything on the time axis is clipped to the plot, so zooming never draws over the labels.
  const clip = svg('clipPath', { id: 'chart_clip' });
  clip.append(svg('rect', { x: left - 6, y: 0, width: plotWidth + 12, height }));
  plot.append(svg('defs'), clip);

  // Time axis: grid through both panels, labels at the bottom.
  const spansDays = axis.clusters[axis.clusters.length - 1].to - axis.clusters[0].from > 36 * 3600 * 1000;
  const { step, ticks } = axisTicks(axis, view.v0, view.v1, -new Date().getTimezoneOffset() * 60000);
  let lastLabel = -1e9;
  for (const tick of ticks) {
    const at = xAt(tick.u);
    if (at < left - 1 || at > width - right + 1) continue;
    plot.append(svg('line', { x1: at, x2: at, y1: panels[0], y2: panels[1] + panel, class: 'grid' }));
    if (at - lastLabel < 56) continue;
    lastLabel = at;
    plot.append(svg('text', { x: at, y: height - 10, class: 'tick', 'text-anchor': 'middle' }, timeLabel(tick.time, step, spansDays)));
  }
  const body = svg('g', { 'clip-path': 'url(#chart_clip)' });

  // Cost panel.
  const costs = points.map((point) => point.cost);
  const costStep = niceStep(Math.max(...costs, 1e-6) / 4);
  const costTop = Math.max(costStep, Math.ceil(Math.max(...costs) / costStep) * costStep);
  const costY = (cost) => panels[0] + panel - cost / costTop * panel;
  plot.append(svg('text', { x: left, y: panels[0] - 10, class: 'heading' }, 'Cost per message'));
  for (let value = 0; value <= costTop + costStep / 2; value += costStep) {
    plot.append(svg('line', { x1: left, x2: width - right, y1: costY(value), y2: costY(value), class: 'grid' }));
    plot.append(svg('text', { x: left - 8, y: costY(value) + 4, class: 'tick', 'text-anchor': 'end' }, exactMoney(+value.toPrecision(6))));
  }
  drawSeries(body, points.map((point) => ({ point, x: x(point.time), y: costY(point.cost) })), 'cost');

  // Token panel, log scale.
  const counted = points.filter((point) => point.tokens && tokenTotal(point.tokens) > 0);
  plot.append(svg('text', { x: left, y: panels[1] - 10, class: 'heading' }, 'Tokens per message (log scale)'));
  if (!counted.length) {
    plot.append(svg('text', { x: (left + width - right) / 2, y: panels[1] + panel / 2, class: 'tick', 'text-anchor': 'middle' }, 'No token counts recorded yet'));
    plot.append(body);
    return plot;
  }
  const totals = counted.map((point) => tokenTotal(point.tokens));
  const low = Math.floor(Math.log10(Math.min(...totals)));
  const high = Math.max(low + 1, Math.ceil(Math.log10(Math.max(...totals))));
  const tokenY = (count) => panels[1] + panel - (Math.log10(count) - low) / (high - low) * panel;
  // Short ranges also get 2x and 5x marks, or the axis would have only two labels.
  const steps = high - low <= 2 ? [1, 2, 5] : [1];
  for (let power = low; power <= high; power++) {
    for (const factor of steps) {
      const value = factor * 10 ** power;
      if (value > 10 ** high) break;
      plot.append(svg('line', { x1: left, x2: width - right, y1: tokenY(value), y2: tokenY(value), class: factor === 1 ? 'grid' : 'grid minor' }));
      plot.append(svg('text', { x: left - 8, y: tokenY(value) + 4, class: 'tick', 'text-anchor': 'end' }, tokenLabel(value)));
    }
  }
  drawSeries(body, counted.map((point) => ({ point, x: x(point.time), y: tokenY(tokenTotal(point.tokens)) })), 'tokens');
  plot.append(body);
  return plot;
}

function drawSeries(plot, marks, kind) {
  plot.append(svg('polyline', { points: marks.map(({ x, y }) => x + ',' + y).join(' '), class: 'line ' + kind }));
  for (const { point, x, y } of marks) {
    const dot = svg('circle', { cx: x, cy: y, r: 4.5, class: 'dot ' + kind });
    dot.append(svg('title', {}, pointTitle(point)));
    plot.append(dot);
  }
}

async function showChart() {
  if (!state.chat) return;
  const chat = await tally.get_chat(state.chat.id);
  if (!chat) return;
  const points = [];
  let missing = 0;
  for (const item of chat.items) {
    if (item.kind !== 'cost') continue;
    if (item.time) points.push({ time: item.time, cost: item.amount, tokens: item.tokens || null });
    else missing++;
  }
  points.sort((a, b) => a.time - b.time);
  $('chart_title').textContent = chat.title;
  const tokens = points.reduce((sum, point) => sum + (point.tokens ? tokenTotal(point.tokens) : 0), 0);
  $('chart_summary').textContent = points.length
    ? `${points.length} message${points.length === 1 ? '' : 's'}, ${exactMoney(points.reduce((sum, point) => sum + point.cost, 0))}, ${tokens.toLocaleString()} tokens. Hover a point for details.`
    : 'No messages with a recorded time yet.';
  $('chart_note').textContent = missing ? `${missing} earlier message${missing === 1 ? ' was' : 's were'} sent before Tally recorded times and ${missing === 1 ? 'is' : 'are'} not shown.` : '';
  chartData = points.length ? { points, axis: buildAxis(points.map((point) => point.time)) } : null;
  chartView = chartData ? { v0: 0, v1: chartData.axis.total } : null;
  $('chart_tools').hidden = !chartData;
  redrawChart();
  if (!$('chart_dialog').open) $('chart_dialog').showModal();
}

// ---- zoom and pan (time axis only; the value axes always cover every message) ----
let chartData = null, chartView = null;

function redrawChart() {
  $('chart_box').replaceChildren(...(chartData ? [drawChart(chartData.points, chartData.axis, chartView)] : []));
  if (!chartData) return;
  const zoom = chartData.axis.total / (chartView.v1 - chartView.v0);
  $('chart_zoom').textContent = zoom < 1.05 ? 'Whole chat' : 'Zoom ' + (zoom < 10 ? zoom.toFixed(1) : Math.round(zoom)) + 'x';
  $('chart_in').disabled = chartView.v1 - chartView.v0 <= Math.max(5000, chartData.axis.total / 400) * 1.001;
  $('chart_out').disabled = $('chart_fit').disabled = zoom < 1.05;
}

// focus: where in the plot (0 left edge, 1 right edge) stays still while zooming.
function zoomChart(factor, focus = 0.5) {
  if (!chartData) return;
  chartView = zoomView(chartView, chartData.axis.total, factor, focus);
  redrawChart();
}

// Pointer position inside the plot as 0..1, and how many plot pixels one screen pixel is.
function plotFraction(event) {
  const rect = $('chart_box').querySelector('svg').getBoundingClientRect();
  const scale = rect.width / 720;
  return Math.min(1, Math.max(0, ((event.clientX - rect.left) / scale - 70) / (720 - 70 - 18)));
}

$('chart_in').addEventListener('click', () => zoomChart(1.6));
$('chart_out').addEventListener('click', () => zoomChart(1 / 1.6));
$('chart_fit').addEventListener('click', () => { if (chartData) { chartView = { v0: 0, v1: chartData.axis.total }; redrawChart(); } });
$('chart_box').addEventListener('wheel', (event) => {
  if (!chartData) return;
  event.preventDefault();
  zoomChart(event.deltaY < 0 ? 1.25 : 1 / 1.25, plotFraction(event));
}, { passive: false });
$('chart_box').addEventListener('dblclick', () => $('chart_fit').click());
let dragging = null;
$('chart_box').addEventListener('pointerdown', (event) => {
  if (!chartData || event.button !== 0 || chartView.v1 - chartView.v0 >= chartData.axis.total) return;
  dragging = { x: event.clientX, view: chartView };
  $('chart_box').setPointerCapture(event.pointerId);
  $('chart_box').classList.add('panning');
});
$('chart_box').addEventListener('pointermove', (event) => {
  if (!dragging) return;
  const rect = $('chart_box').querySelector('svg').getBoundingClientRect();
  const plotPixels = rect.width * (720 - 70 - 18) / 720;
  const span = dragging.view.v1 - dragging.view.v0;
  chartView = panView(dragging.view, chartData.axis.total, -(event.clientX - dragging.x) / plotPixels * span);
  redrawChart();
});
for (const name of ['pointerup', 'pointercancel']) $('chart_box').addEventListener(name, () => { dragging = null; $('chart_box').classList.remove('panning'); });

$('chart_button').addEventListener('click', showChart);

// A new chat that carries this chat's context. The original is left as it is.
async function forkChat(id) {
  const reply = await tally.fork_chat(id);
  if (reply.error) { alert(reply.error); return; }
  updateSummary(reply.chat);
  await openChat(reply.chat.id);
}

$('fork_button').addEventListener('click', () => state.chat && forkChat(state.chat.id));

// ---------- key and settings ----------

function showWelcome(show) {
  $('settings').close();
  $('welcome').hidden = !show;
  $('key_input').value = $('key_error').textContent = '';
  $('key_cancel').hidden = !state.hasKey;
  (show ? $('key_input') : $('input')).focus();
}

$('key_form').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!$('key_input').value.trim()) return;
  $('key_submit').disabled = true;
  const { error, models } = await tally.set_key($('key_input').value);
  $('key_submit').disabled = false;
  if (error) { $('key_error').textContent = error; return; }
  state.hasKey = true;
  useModels(models);
  showWelcome(false);
  drawPage();
});

function useModels(models) {
  state.models = models.length ? models : Object.keys(RATES).map((id) => ({ id, name: id.replace('claude-', '').replace(/^\w/, (letter) => letter.toUpperCase()).replace('-', ' ').replace('-', '.'), line: id.split('-')[1], created: '' }));
}

function drawApi() {
  const { enabled, address, error, apps = [] } = state.api;
  $('api_enabled').checked = !!enabled;
  $('api_details').hidden = !enabled;
  $('api_note').textContent = !enabled ? '' : error || 'Listening on ' + address + '. ' + (apps.length ? 'Connected: ' + apps.join(', ') + '.' : 'No app is connected.');
}

async function setApi(change) {
  state.api = await tally.set_api(change);
  drawApi();
}

// Background first (it decides light or dark and the page color), then the accent
// is fitted to it. The window-controls strip follows the page color.
function applyLook(accent, background) {
  const theme = applyBackground(background);
  applyAccent(accent, theme ? theme.bg : null);
  if (typeof tally !== 'undefined') tally.set_titlebar(theme ? theme.bg : '', theme ? theme.text : '');
}

function drawBackgrounds() {
  const current = state.settings.background || '';
  const custom = /^#/.test(current);
  const own = /^g-/.test(current);
  const swatch = (entry) => {
    const node = button('', 'tile' + (entry.id === current ? ' on' : ''), () => chooseBackground(entry.id));
    const look = entry.colors.length ? derive(entry.colors) : null;
    const preview = el('span', 'tile-preview' + (look ? '' : ' none'), 'Aa');
    if (look) { preview.style.setProperty('--swatch', look.image || look.bg); preview.style.color = look.text; }
    node.append(preview, el('span', 'tile-name', entry.name));
    node.setAttribute('role', 'radio');
    node.setAttribute('aria-checked', entry.id === current);
    node.setAttribute('aria-label', entry.name);
    return node;
  };
  const picker = el('label', 'tile custom' + (custom ? ' on' : ''));
  const input = el('input');
  input.type = 'color';
  input.value = custom ? current : '#2f4f7f';
  input.setAttribute('aria-label', 'Custom background color');
  input.addEventListener('input', () => chooseBackground(input.value, false));
  input.addEventListener('change', () => chooseBackground(input.value));
  const sample = el('span', 'tile-preview', 'Aa');
  if (custom) { const look = derive([current]); sample.style.setProperty('--swatch', look.bg); sample.style.color = look.text; }
  picker.append(sample, el('span', 'tile-name', 'Custom...'), input);
  $('backgrounds').replaceChildren(...BACKGROUNDS.map(swatch), picker);
  drawOwnGradient(own ? current : '');
  $('background_name').textContent = own ? 'Your gradient' : custom ? 'Custom' : BACKGROUNDS.find((entry) => entry.id === current)?.name || 'Default';
}

// The three controls (two colors and the angle) always show the current gradient, or the
// last one tried; moving any of them applies it at once.
function drawOwnGradient(current) {
  const spec = current ? backgroundSpec(current) : null;
  if (spec) { $('grad_a').value = spec.colors[0]; $('grad_b').value = spec.colors[1]; $('grad_angle').value = spec.angle; }
  showOwnGradient();
}

function showOwnGradient() {
  const [a, b, angle] = [$('grad_a').value, $('grad_b').value, $('grad_angle').value];
  $('grad_angle_out').textContent = angle + '\u00b0';
  $('grad_preview').style.background = `linear-gradient(${angle}deg, ${a}, ${b})`;
}

function chooseOwnGradient(save) {
  showOwnGradient();
  chooseBackground(ownGradient($('grad_a').value, $('grad_b').value, $('grad_angle').value), save);
}

for (const id of ['grad_a', 'grad_b', 'grad_angle']) {
  $(id).addEventListener('input', () => chooseOwnGradient(false));
  $(id).addEventListener('change', () => chooseOwnGradient(true));
}

function chooseBackground(value, save = true) {
  state.settings.background = value;
  applyLook(state.settings.accent || '', value);
  if (save) { tally.save_settings({ background: value }); drawBackgrounds(); }
}

function drawAccents() {
  const current = state.settings.accent || '';
  const box = $('accents');
  const custom = /^#/.test(current);
  const swatch = (label, value, color) => {
    const node = button('', 'swatch' + (value === current ? ' on' : ''), () => chooseAccent(value));
    node.style.setProperty('--swatch', color);
    node.setAttribute('role', 'radio');
    node.setAttribute('aria-checked', value === current);
    node.setAttribute('aria-label', label);
    node.title = label;
    return node;
  };
  const picker = el('label', 'swatch custom' + (custom ? ' on' : ''));
  const input = el('input');
  input.type = 'color';
  input.value = custom ? current : '#2f6fdb';
  input.setAttribute('aria-label', 'Custom accent color');
  input.addEventListener('input', () => chooseAccent(input.value, false));
  input.addEventListener('change', () => chooseAccent(input.value));
  picker.title = 'Custom color';
  picker.append(input);
  $('accent_name').textContent = custom ? 'Custom' : ACCENTS.find((accent) => accent.id === (current || 'green'))?.name || 'Green';
  box.replaceChildren(...ACCENTS.map((accent) => swatch(accent.name, accent.id === 'green' ? '' : accent.id, accent.hex || '#17694c')), picker);
}

// live: false while dragging in the color picker (preview only, saved when it settles).
function chooseAccent(value, save = true) {
  state.settings.accent = value;
  applyLook(value, state.settings.background || '');
  if (save) { tally.save_settings({ accent: value }); drawAccents(); }
}

function openSettings() {
  drawApi();
  drawAccents();
  drawBackgrounds();
  for (const radio of document.querySelectorAll('[name=theme]')) radio.checked = radio.value === state.settings.theme;
  $('balance_input').value = '';
  drawBalance();
  $('settings').showModal();
  $('balance_input').focus();
}

async function saveBalance() {
  const amount = parseFloat($('balance_input').value.replace(/[$,\s]/g, ''));
  if (!(amount >= 0)) { $('balance_note').textContent = 'Type an amount, such as 25.00.'; return; }
  state.settings.balance = await tally.set_balance(amount);
  $('balance_input').value = '';
  drawBalance();
}

$('open_settings').addEventListener('click', openSettings);
$('balance').addEventListener('click', openSettings);
$('balance_save').addEventListener('click', saveBalance);
$('balance_input').addEventListener('keydown', (event) => { if (event.key === 'Enter') { event.preventDefault(); saveBalance(); } });
$('key_cancel').addEventListener('click', () => showWelcome(false));
tally.on_api((status) => { state.api = status; drawApi(); });
$('api_enabled').addEventListener('change', (event) => setApi({ enabled: event.target.checked }));
$('api_renew').addEventListener('click', async () => { await setApi({ newToken: true }); $('api_note').textContent = 'New token made. Apps using the old one are disconnected.'; });
$('api_copy').addEventListener('click', () => { navigator.clipboard.writeText(state.api.token); $('api_note').textContent = 'Token copied.'; });
$('replace_key').addEventListener('click', () => showWelcome(true));
$('remove_key').addEventListener('click', async () => { await tally.remove_key(); state.hasKey = false; showWelcome(true); });
$('theme').addEventListener('change', (event) => { state.settings.theme = event.target.value; tally.save_settings({ theme: event.target.value }); });
document.addEventListener('click', (event) => {
  const link = event.target.closest('[data-link]')?.dataset.link;
  if (link) tally.open_link(link);
});

// ---------- start ----------

// F5 / Ctrl+R reload this page only. What was open and any unsent text survive in
// sessionStorage; running chats live in main.js and are redrawn from get_chat.
addEventListener('pagehide', () => {
  keepDraft();
  sessionStorage.setItem('reload', JSON.stringify({ chat: state.chat?.id || '', drafts: [...drafts] }));
});

tally.init().then(async ({ settings, hasKey, models, chats, modelError, platform, api, update }) => {
  state.update = update;
  applyLook(settings.accent || '', settings.background || ''); // the saved choice wins over the copy kept for a flicker-free start
  Object.assign(state, { api, settings, chats, hasKey, defaults: { model: settings.model, mode: settings.mode } });
  useModels(models);
  if (platform !== 'win32') document.querySelector('[value=system] + span').textContent = 'Match system';
  if (modelError) console.warn(modelError);
  drawPage();
  showWelcome(!hasKey);
  let before;
  try { before = JSON.parse(sessionStorage.getItem('reload') || 'null'); } catch { before = null; }
  sessionStorage.removeItem('reload');
  if (!before) return;
  for (const [key, text] of before.drafts) if (!key || chats.some((chat) => chat.id === key)) drafts.set(key, text);
  showDraft();
  if (before.chat && hasKey && chats.some((chat) => chat.id === before.chat)) await openChat(before.chat);
});

// Decision log:
// v0.0.0 rev 0
// - Design
//  - Price of each turn in the gutter, total in header
//  - Approval buttons live inside the tool row
// - Rejected
//  - Framework or bundler
//
// v0.1.0 rev 1
// - Design
//  - Waiting approvals show in the chat list, a program's chat is rarely open
//
// v0.2.0 rev 2
// - Design
//  - Mode menu replaced by an ask / always allow toggle button
//  - Unsent text kept per chat
//
// v0.3.0 rev 3
// - Design
//  - Cost chart per chat: cost linear, tokens log10, shared time axis
// - Rejected
//  - Chart library (one small SVG chart does not need one)
//
// v0.4.0 rev 4
// - Design
//  - Presented plan is a card in the transcript with Approve / Refine / README
//  - Plan and mission state in a bar above the message box
//  - /plan and /mission hinted while typing "/", Tab completes
//
// v0.5.0 rev 5
// - Design
//  - "Suggest new ideas" in the message box; ideas card with Use / Plan it
//  - Off while Claude works, so the card never lands inside a running turn
// - Discovered
//  - One shared message box showed the same text in every chat
