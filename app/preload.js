/*
File: preload.js
Version: 0.1.0
Revision: 1
Last Edited: 12/16/2026
Status: Work In Progress

Purpose:
  The only bridge between the window and main.js. It exposes a fixed list of
  calls as window.tally, so page content can never reach Node or Electron.

Invariants / Rules:
  - Runs sandboxed: only contextBridge and ipcRenderer are available.
  - Every name here must match a handler in main.js.
  - Never expose ipcRenderer itself or a call that takes a channel name.
*/

const { contextBridge, ipcRenderer } = require('electron');

const calls = ['init', 'set_key', 'remove_key', 'save_settings', 'set_balance', 'pick_folder', 'get_chat', 'delete_chat', 'send', 'stop', 'set_mode', 'set_model', 'set_titlebar', 'answer', 'open_link', 'set_api', 'plan_action', 'mission_action', 'open_readme', 'suggest_ideas', 'queue_add', 'queue_remove', 'queue_run', 'fork_chat', 'read_image', 'create_project', 'update_project', 'remove_project', 'move_chat', 'update_check', 'update_download', 'update_install'];
const tally = {
  on_chat_event: (listener) => ipcRenderer.on('chat-event', (_event, data) => listener(data)),
  on_api: (listener) => ipcRenderer.on('api', (_event, data) => listener(data)),
  on_update: (listener) => ipcRenderer.on('update', (_event, data) => listener(data)),
};
for (const name of calls) tally[name] = (...args) => ipcRenderer.invoke(name, ...args);

contextBridge.exposeInMainWorld('tally', tally);

// Decision log:
// v0.0.0 rev 0
// - Design
//  - Fixed call list, no generic channel
