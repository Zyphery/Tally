/*
File: api.js
Version: 0.1.0
Revision: 1
Last Edited: 12/16/2026
Status: Work In Progress

Purpose:
  The local API. It lets another program on the same computer (a Godot game, a
  Python script, an editor plugin) start chats with Claude through Tally, come
  back to them later, and be told while and when an answer is ready.

Conceptual Design:
  Plain TCP on 127.0.0.1 carrying JSON, one message per line in each direction.
  One connection does both jobs: the app sends requests, Tally sends replies and
  events. Every language has sockets and JSON, so clients need no library.

  This file only speaks the protocol. Chats, money, permissions and limits stay
  in main.js (window) or headless.js (no window), which pass in the methods an
  app may call.

Architecture / Data Flow:
  app -> line of JSON -> handleLine() -> methods[name](appName, params) -> reply
  main.js -> publish(appName, event) -> every connection using that app name

Invariants / Rules:
  - Listen on 127.0.0.1 only, never on a network address.
  - The first line must be a valid hello with the token. Anything else closes the
    connection. This also stops web pages, whose requests start with HTTP text.
  - Window: off until the person turns it on in Settings.
    Headless: always on, token from TALLY_API_TOKEN or settings.json.
  - An app name keeps apps' chats apart for tidiness. It is not a security
    boundary: every program holding the token can claim any name.

Usage / Editing Specifications (the protocol):
  Address 127.0.0.1:47615. UTF-8, each message ends with a newline (\n).

  First line:   {"token": "...", "app": "My Game"}
  First reply:  {"event": "ready", "version": "0.2.0"}

  Request:      {"id": 1, "method": "send", "text": "Hello"}
  Reply:        {"id": 1, "result": {...}}  or  {"id": 1, "error": "reason"}

  Methods:
    send         text, plus optional chat, title, model, instructions, folder
                 Text starting with /plan or /mission works in the window only;
                 headless refuses it, and any chat left in plan or mission mode.
                 -> {chat}. Without chat it makes a new one. It answers at once;
                 the answer itself arrives as events.
                 instructions and folder are fixed when the chat is made.
    list_chats   -> {chats: [{chat, title, folder, model, cost, busy}]}
    get_chat     chat -> the same fields plus messages: [{role, text}]
    stop         chat -> {}
    delete_chat  chat -> {}
    suggest_ideas chat, optional hint -> {ideas: [{kind, title, why, prompt}], model, cost}
                 A cheap model reads the chat and proposes 3 to 6 next steps.
                 kind is bug, performance, feature, quality, test, docs or idea;
                 prompt is ready to send back with send. Refused while the chat
                 is busy. hint (up to 1000 characters) says what you want, for
                 example "no bug fixes, only ways to improve the UI". cost is also added to the chat's total.
    list_models  -> {models: [{id, name}]}

  Events, all with a chat id:
    started          text            a message was sent, by the app or the person
    delta            text            the next piece of the answer
    tool             tool, status    a step: asking, running, done, failed...
    approval_needed  tool, input     waiting for the person to answer in Tally
                                     (window only; headless refuses or, with
                                     --always-allow, allows without asking)
    finished         text, error, stopped, cost, chat_cost
                                     the turn is over; error is "" when it worked
    deleted                          the chat is gone

Current Implementation:
  All of the above. Approvals can only be answered in the Tally window.

Non-Goals / Restrictions:
  - No method to answer approvals or to change the permission mode. A program
    must not be able to approve its own file edits and commands.
  - No access to chats made in the Tally window.
  - No remote access.

Dependencies / Integration:
  main.js calls startApi(). tally_client.gd is the Godot client.
*/

const net = require('node:net');
const { createHash, timingSafeEqual } = require('node:crypto');

const MAX_LINE = 4 * 1024 * 1024;
const HELLO_TIMEOUT = 5000;

function sameToken(given, expected) {
  const digest = (text) => createHash('sha256').update(String(text)).digest();
  return timingSafeEqual(digest(given), digest(expected));
}

// onChange runs whenever an app connects or leaves.
function startApi({ port, token, version, methods, onChange }) {
  const clients = new Map(); // socket -> app name
  const sockets = new Set();

  function write(socket, data) { if (socket.writable) socket.write(JSON.stringify(data) + '\n'); }

  function greet(socket, line) {
    let hello = null;
    try { hello = JSON.parse(line); } catch { /* refused below */ }
    const name = typeof hello?.app === 'string' ? hello.app.trim().slice(0, 40) : '';
    if (!hello?.token || !sameToken(hello.token, token)) return refuse(socket, 'Wrong token. Copy it from Tally, Settings, Other apps, or use TALLY_API_TOKEN when headless.');
    if (!name) return refuse(socket, 'Say which app this is: {"token": "...", "app": "My Game"}');
    clients.set(socket, name);
    socket.setTimeout(0);
    write(socket, { event: 'ready', version });
    onChange();
  }

  function refuse(socket, error) { socket.end(JSON.stringify({ event: 'refused', error }) + '\n'); }

  async function handleRequest(socket, line) {
    let request = null;
    try { request = JSON.parse(line); } catch { /* answered below */ }
    if (!request || typeof request !== 'object') return write(socket, { id: null, error: 'That line is not a JSON object.' });
    const { id = null, method, ...params } = request;
    if (!Object.hasOwn(methods, method)) return write(socket, { id, error: 'Unknown method: ' + method });
    try { write(socket, { id, result: await methods[method](clients.get(socket), params) }); }
    catch (error) { write(socket, { id, error: error.message }); }
  }

  const server = net.createServer((socket) => {
    let buffer = '';
    sockets.add(socket);
    socket.setEncoding('utf8');
    socket.setNoDelay(true);
    socket.setTimeout(HELLO_TIMEOUT, () => socket.destroy());
    socket.on('data', (text) => {
      buffer += text;
      const lines = buffer.split('\n');
      buffer = lines.pop();
      if (buffer.length > MAX_LINE) return socket.destroy();
      for (const line of lines) {
        if (socket.writableEnded) return;
        if (!clients.has(socket)) greet(socket, line);
        else if (line.trim()) handleRequest(socket, line);
      }
    });
    socket.on('error', () => {}); // 'close' always follows
    socket.on('close', () => { sockets.delete(socket); if (clients.delete(socket)) onChange(); });
  });

  return {
    listen: () => new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); }),
    close: () => new Promise((resolve) => { server.close(resolve); for (const socket of sockets) socket.destroy(); }),
    publish(app, event) { for (const [socket, name] of clients) if (name === app) write(socket, event); },
    names: () => [...new Set(clients.values())],
  };
}

module.exports = { startApi };

// Decision log:
// v0.0.0 rev 0
// - Design
//  - JSON lines over TCP, no library needed on either side
//  - One connection for requests and events
// - Rejected
//  - Approving tools over the API (an app could approve itself)
//  - HTTP plus a separate event channel
// - Future
//  - Spending limit per app
//
// v0.1.0 rev 1
// - Shared by the window and headless.js (--headless)
// - suggest_ideas added (both modes)
