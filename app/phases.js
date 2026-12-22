/*
File: phases.js
Version: 0.1.0
Revision: 0
Last Edited: 12/16/2026
Status: Work In Progress

Purpose:
  Plans and missions for Tally chats. A plan is a read-only stage where Claude
  investigates, writes the plan into a README made for it, and presents a brief
  the person can approve or send back for refinement. A mission is a task that
  does not end when Claude's turn ends: Tally sends Claude back to work until
  Claude declares the goal met with evidence.

Conceptual Design:
  chat.phase is 'chat' (default), 'plan' or 'mission'.
    chat.plan    = { readme, started, presented }   presented is the last brief
    chat.mission = { goal, status, reason, evidence, started, rounds, stalls }
                   status: active, paused, blocked, complete, ended
  The person enters a phase with /plan or /mission; Claude may enter one itself
  from a regular chat with start_plan or start_mission. Leaving a plan happens
  only through the person (approve or a new /mission). Leaving a mission happens
  through complete_mission (Claude, with evidence) or End mission (the person).

  Rules are enforced in two places, because either alone has gaps:
    guardTool()  a PreToolUse hook. Hooks run before allow rules and before
                 "Always allow", so plan mode stays read-only whatever the
                 chat's permission settings are.
    the prompts  tell Claude the rules, so it does not waste turns on blocked
                 tools.

Invariants / Rules:
  - In plan mode only the plan README may be written, and no shell runs.
  - A chat with no folder may only read and write its plan README.
  - Claude can never approve its own plan: start_mission is refused in plan
    mode, and present_plan only shows the brief.
  - Prompts sent to the SDK never start with "/": the SDK would treat them as
    its own slash commands (it has a /plan of its own).

Dependencies / Integration:
  main.js calls everything here. createTools() needs the SDK's tool() and
  createSdkMcpServer(), and zod 4 (a peer dependency of the SDK).
*/

const fs = require('node:fs');
const path = require('node:path');

const TOOL_NAMES = ['present_plan', 'start_plan', 'start_mission', 'complete_mission', 'mission_blocked', 'compare_images'];
const ALLOWED = TOOL_NAMES.map((name) => 'mcp__tally__' + name);
const WRITE_TOOLS = ['Write', 'Edit', 'NotebookEdit'];
const SHELL_TOOLS = ['Bash', 'PowerShell'];
const MAX_STALLS = 3; // auto rounds in a row without any real tool use

const MODES_PROMPT = `Tally, the app you run in, has two extra modes:
- Plan: read-only. You investigate, write the plan into a README made for it, and present it with present_plan. The user approves it into a mission or asks for changes.
- Mission: you keep working until a stated goal is verifiably met, then call complete_mission with evidence. Ending your turn does not end a mission.
The user starts them with /plan and /mission. In a regular chat you may call start_plan yourself when a request is large, risky or unclear enough that agreeing on a plan first is wiser, and start_mission when the user clearly asks you to keep going until a measurable condition holds. Otherwise just chat normally.`;

// ---------- commands and paths ----------

function parseCommand(text) {
  const match = /^\/(plan|mission)\b\s*([\s\S]*)$/i.exec(text.trim());
  return match ? { name: match[1].toLowerCase(), rest: match[2].trim() } : null;
}

function slug(text) {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').split('-').slice(0, 6).join('-') || 'plan';
}

// Inside the project for a folder chat, so the person can find and keep it.
function readmePath(chat, scratchDir, topic) {
  const now = new Date();
  const date = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((part) => String(part).padStart(2, '0')).join('-');
  const base = chat.folder ? path.join(chat.folder, '.tally', 'plans') : path.join(scratchDir, 'plans', chat.id);
  let folder = path.join(base, date + '-' + slug(topic || chat.title));
  for (let count = 2; fs.existsSync(folder); count++) folder = path.join(base, date + '-' + slug(topic || chat.title) + '-' + count);
  fs.mkdirSync(folder, { recursive: true });
  return path.join(folder, 'README.md');
}

function samePath(a, b) {
  const clean = (file) => path.resolve(file).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? clean(a).toLowerCase() === clean(b).toLowerCase() : clean(a) === clean(b);
}

// ---------- entering and leaving phases ----------

function startPlan(chat, scratchDir, topic) {
  chat.phase = 'plan';
  chat.plan = { readme: readmePath(chat, scratchDir, topic), started: Date.now(), presented: null };
}

// readme is the approved plan's, or '' for a mission started without one.
function startMission(chat, goal, readme = '') {
  chat.phase = 'mission';
  chat.mission = { goal, status: 'active', reason: '', evidence: '', started: Date.now(), rounds: 0, stalls: 0, readme };
}

// ---------- prompts ----------

function planPrompt(chat, request) {
  return `[Tally: plan mode]
You are now planning. Until the user approves the plan:
- Change nothing. You may read (Read, Glob, Grep), search the web and discuss. File edits and shell commands are blocked.
- The one file you may write is the plan README: ${chat.plan.readme}
  Create it now and keep it current: goal, what you found, the proposed changes file by file, risks, how success will be measured, open questions.
- Ask the user when something important is unclear instead of guessing.
- When the plan is ready, call present_plan with a short brief: what will change, what to expect, and a measurable goal that says when the work is done. Then end your turn.

The user's request: ${request || '(none given: plan the work we have been discussing)'}`;
}

function refinePrompt(chat, notes) {
  return notes
    ? `[Tally: refine the plan]\nThe user wants changes to the plan:\n\n${notes}\n\nUpdate ${chat.plan.readme}, then call present_plan again. You are still in plan mode.`
    : `[Tally: refine the plan]\nThe user asked for a better plan without giving notes. Review it critically: gaps, risks, wrong assumptions, simpler options, a sharper goal. Check the code again where unsure. Update ${chat.plan.readme}, then call present_plan again. You are still in plan mode.`;
}

function missionPrompt(chat) {
  const { goal, readme } = chat.mission;
  return `[Tally: mission started]
Goal: ${goal}
${readme ? `Carry out the approved plan in ${readme}, and keep a progress section in it up to date.` : 'Make a short plan for yourself, then start.'}
Rules:
- Keep working until the goal is verifiably met. Your turn ending does not end the mission; Tally sends you back to work.
- Check progress with real evidence (run the tests, benchmarks or commands that prove it), not assumptions.
- When the goal is met, call complete_mission with the evidence.
- Only if you truly cannot go on without the user (missing access, a decision only they can make), call mission_blocked saying what you need.`;
}

function continuePrompt(chat) {
  const { goal, rounds } = chat.mission;
  return `[Tally: mission continues, round ${rounds}]
The mission is not complete: complete_mission has not been called. Goal: ${goal}
Measure where things stand now, then keep working. Call complete_mission with evidence once the goal is met, or mission_blocked if you cannot go on without the user.`;
}

// Wraps what the person types while a plan or mission is running.
function wrapMessage(chat, text) {
  const fork = chat.forkNote ? `[Tally: ${chat.forkNote}]\n\n` : '';
  chat.forkNote = '';
  return fork + wrapPhase(chat, text);
}

function wrapPhase(chat, text) {
  if (chat.phase === 'plan') return `[Tally: still in plan mode. Read and discuss only; the one writable file is ${chat.plan.readme}. Call present_plan again when the plan changes.]\n\n${text}`;
  if (chat.planLeft) { chat.planLeft = false; return `[Tally: plan mode is over. This is a regular chat again, so you may edit files and run commands as normal (asking when needed). The plan README stays at ${chat.plan?.readme} if useful.]\n\n${text}`; }
  if (chat.phase === 'mission') return `[Tally: mission in progress. Goal: ${chat.mission.goal}. The user says:]\n\n${text}`;
  return text;
}

// ---------- tool guard ----------

// Returns null (no opinion), or {allow, reason}. cwd is the session's folder.
function guardTool(chat, cwd, name, input = {}) {
  const target = input.file_path || input.notebook_path || '';
  const readme = chat.plan?.readme;
  const isReadme = !!(readme && target && samePath(path.resolve(cwd, target), readme));
  const planning = chat.phase === 'plan';
  if (WRITE_TOOLS.includes(name)) {
    if (isReadme && planning) return { allow: true, reason: 'The plan README.' };
    if (planning) return { allow: false, reason: `Plan mode: nothing may be changed except the plan README (${readme}). Put the change into the plan instead.` };
    if (!chat.folder) return { allow: false, reason: 'This chat has no folder, so files cannot be written here.' };
  }
  if (SHELL_TOOLS.includes(name) && planning) return { allow: false, reason: 'Plan mode: shell commands are off. Use Read, Glob and Grep to look around.' };
  if (name === 'Read' && !chat.folder && !isReadme) return { allow: false, reason: 'This chat has no folder, so only the plan README can be read.' };
  return null;
}

// ---------- tools for Claude ----------

// on: { changed(chat), note(chat, text) } so main.js can save and redraw.
function createTools({ tool, createSdkMcpServer, z }, chat, scratchDir, on) {
  const reply = (text, isError = false) => ({ content: [{ type: 'text', text }], isError });
  const tools = [
    tool('present_plan', 'Show the finished plan to the user as a brief, with buttons to approve it into a mission or ask for refinement. Plan mode only. Call it after the README is written, then end your turn.', {
      title: z.string().describe('A few words naming the plan'),
      brief: z.string().describe('Two or three sentences: what this plan does and why'),
      changes: z.array(z.string()).describe('What will change, one short line each (files, behaviour, data)'),
      expect: z.array(z.string()).describe('What the user should expect: effects, risks, time, cost, things to check'),
      goal: z.string().describe('A measurable condition that says when the mission is done, e.g. "p95 latency under 10 ms in bench/run.js"'),
    }, async ({ title, brief, changes, expect, goal }) => {
      if (chat.phase !== 'plan') return reply('present_plan only works in plan mode.', true);
      chat.plan.presented = { title, brief, changes, expect, goal, time: Date.now() };
      on.changed(chat);
      return reply('The plan is now shown to the user with Approve and Refine buttons. End your turn with one short line; do not start the work.');
    }),
    tool('start_plan', 'Switch this regular chat into plan mode (read-only, plan written to a README, then presented to the user). Use when the request is large, risky or unclear enough that agreeing on a plan first is wiser.', {
      reason: z.string().describe('One line: why a plan first'),
      topic: z.string().describe('A few words naming what is being planned'),
    }, async ({ reason, topic }) => {
      if (chat.phase !== 'chat' && chat.phase) return reply('Already in ' + chat.phase + ' mode.', true);
      startPlan(chat, scratchDir, topic);
      on.note(chat, 'Claude switched to plan mode: ' + reason);
      on.changed(chat);
      return reply(planPrompt(chat, '(continue from the conversation)'));
    }),
    tool('start_mission', 'Turn the current request into a mission: you keep working, round after round, until the goal is verifiably met. Use only when the user clearly asked to keep going until a measurable condition holds. Not available in plan mode; the user approves plans.', {
      goal: z.string().describe('The measurable condition that ends the mission'),
    }, async ({ goal }) => {
      if (chat.phase === 'plan') return reply('A plan must be approved by the user. Present it with present_plan instead.', true);
      if (chat.phase === 'mission' && chat.mission?.status === 'active') return reply('A mission is already running.', true);
      startMission(chat, goal);
      on.note(chat, 'Claude started a mission: ' + goal);
      on.changed(chat);
      return reply(missionPrompt(chat));
    }),
    tool('complete_mission', 'Declare the mission goal met. Only after checking it with real evidence.', {
      evidence: z.string().describe('What you ran or checked and the result that shows the goal is met'),
    }, async ({ evidence }) => {
      if (chat.phase !== 'mission') return reply('No mission is running.', true);
      Object.assign(chat.mission, { status: 'complete', evidence, ended: Date.now() });
      chat.phase = 'chat';
      on.changed(chat);
      return reply('Mission marked complete. Give the user a short summary of what was done.');
    }),
    tool('mission_blocked', 'Pause the mission because you cannot continue without the user. Say exactly what you need.', {
      reason: z.string().describe('What you need from the user'),
    }, async ({ reason }) => {
      if (chat.phase !== 'mission') return reply('No mission is running.', true);
      Object.assign(chat.mission, { status: 'blocked', reason });
      on.changed(chat);
      return reply('The mission is paused until the user answers. Explain briefly and end your turn.');
    }),
    tool('compare_images', 'Compare two pictures and show the user A, B and a difference picture (A - B) side by side in the chat. Use this whenever you compare two images, instead of only describing them. You receive the difference picture and numbers (share of pixels that differ, where). a and b are each a file path inside the chat folder, or attached:NAME for a picture the user attached (NAME as in the [Image: NAME] label).', {
      a: z.string().describe('Picture A: a path, or attached:NAME'),
      b: z.string().describe('Picture B: a path, or attached:NAME'),
    }, async ({ a, b }) => {
      const result = await on.compare(chat, a, b);
      if (result.error) return reply(result.error, true);
      return { content: [{ type: 'text', text: result.text }, { type: 'image', data: result.diffPng, mimeType: 'image/png' }] };
    }),
  ];
  return createSdkMcpServer({ name: 'tally', version: '0.1.0', tools, alwaysLoad: true });
}

module.exports = { ALLOWED, MAX_STALLS, MODES_PROMPT, parseCommand, startPlan, startMission, planPrompt, refinePrompt, missionPrompt, continuePrompt, wrapMessage, guardTool, createTools };

// Decision log:
// v0.1.0 rev 0
// - Design
//  - Rules in a PreToolUse hook (beats allow rules and Always allow) plus prompts
//  - Claude's own tools to present plans and end missions, not text markers
//  - Missions continue automatically; errors and Stop pause them; three rounds
//    without tool use block them, so a stuck mission cannot spend forever
//  - Plan README inside the project (.tally/plans) so it can be kept
// - Rejected
//  - The SDK's own plan permission mode (no writable README, own approval flow)
//  - Read-only shell in plan mode (cannot be checked reliably)
