/*
Updates: checks GitHub Releases for a newer Tally, downloads it when the user
says so, and installs it on restart. Window only; headless never loads this.

Invariants / Rules:
  - Nothing downloads or restarts without the user. autoDownload is off, and
    install happens only from install() (a button) or when Tally is quit
    normally (autoInstallOnAppQuit), never in the middle of a turn.
  - Only runs in an installed build: electron-builder writes app-update.yml next
    to the app; without it (a plain folder, or a build whose publish owner/repo
    were never filled in) the state is 'off' and nothing touches the network.
  - A failed check is not an error worth showing at startup: only a check the
    user asked for reports its failure.
  - electron-updater verifies the download against the sha512 in latest.yml.
    Both come from the same release, so whoever can edit the release controls
    the update. Keep the GitHub account protected (2FA).

Dependencies / Integration:
  main.js creates it with createUpdates({ app, emit }) and exposes
  update_status / update_check / update_download / update_install to the window.
  State is pushed to the window as the 'update' event.
*/

const fs = require('node:fs');
const path = require('node:path');

const FIRST_CHECK_MS = 25 * 1000;
const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;

function createUpdates({ app, emit }) {
  let updater = null;
  let userAsked = false;
  const state = { state: 'off', current: app.getVersion(), version: '', percent: 0, error: '', note: '' };

  const publish = () => emit('update', { ...state });
  const set = (changes) => { Object.assign(state, changes); publish(); };

  function init() {
    const file = path.join(process.resourcesPath || '', 'app-update.yml');
    let config = '';
    try { config = fs.readFileSync(file, 'utf8'); } catch { return set({ state: 'off', note: 'Updates only work in the installed version of Tally.' }); }
    if (/REPLACE_ME/.test(config)) return set({ state: 'off', note: 'Updates are not set up for this build yet.' });
    try { ({ autoUpdater: updater } = require('electron-updater')); }
    catch { return set({ state: 'off', note: 'The update component is missing from this build.' }); }
    updater.autoDownload = false;
    updater.autoInstallOnAppQuit = true;
    updater.allowPrerelease = false;
    updater.logger = null;
    updater.on('checking-for-update', () => set({ state: 'checking', error: '' }));
    updater.on('update-available', (info) => set({ state: 'available', version: info.version, percent: 0, error: '' }));
    updater.on('update-not-available', () => set({ state: 'current', version: '', error: '' }));
    updater.on('download-progress', (progress) => set({ state: 'downloading', percent: Math.round(progress.percent || 0) }));
    updater.on('update-downloaded', (info) => set({ state: 'ready', version: info.version, percent: 100 }));
    updater.on('error', (error) => set({ state: userAsked || state.state === 'downloading' ? 'error' : 'current', error: String(error?.message || error).split('\n')[0].slice(0, 200) }));
    set({ state: 'current', note: '' });
    setTimeout(() => check(false), FIRST_CHECK_MS).unref?.();
    setInterval(() => check(false), CHECK_EVERY_MS).unref?.();
  }

  // userAsked: show a failure instead of staying quiet.
  async function check(asked = true) {
    if (!updater || ['checking', 'downloading', 'ready'].includes(state.state)) return { ...state };
    userAsked = asked;
    try { await updater.checkForUpdates(); } catch { /* reported through the 'error' event */ }
    return { ...state };
  }

  async function download() {
    if (!updater || state.state !== 'available') return { ...state };
    userAsked = true;
    try { await updater.downloadUpdate(); } catch { /* 'error' event */ }
    return { ...state };
  }

  // The window has already confirmed with the user if chats are still running.
  function install() {
    if (!updater || state.state !== 'ready') return { error: 'No update is ready to install.' };
    setImmediate(() => updater.quitAndInstall(false, true));
    return { ok: true };
  }

  return { init, check, download, install, status: () => ({ ...state }) };
}

module.exports = { createUpdates };
