// Copies the app's own files from the live app folder into ./app and installs its
// runtime dependencies there, so electron-builder packs exactly what runs today.
// The live folder stays the one place the code is edited.
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
// In the source repo the code is ../app; on the original machine it is the installed copy.
const inRepo = path.resolve(here, '../app');
const live = process.env.TALLY_APP_DIR || (fs.existsSync(path.join(inRepo, 'main.js')) ? inRepo : path.resolve(here, '../TallyWindows/Tally/resources/app'));
const target = path.join(here, 'app');
// Every script in the app folder goes in, so a new file cannot be left out of a release.
const files = [...fs.readdirSync(live).filter((name) => name.endsWith('.js')), 'index.html', 'style.css', 'icon.ico', 'package.json'];

fs.mkdirSync(target, { recursive: true });
for (const file of files) fs.copyFileSync(path.join(live, file), path.join(target, file));
fs.cpSync(path.join(live, 'godot'), path.join(target, 'godot'), { recursive: true });
fs.mkdirSync(path.join(here, 'build'), { recursive: true });
fs.copyFileSync(path.join(live, 'icon.ico'), path.join(here, 'build', 'icon.ico'));

const version = JSON.parse(fs.readFileSync(path.join(target, 'package.json'), 'utf8')).version;
console.log('Tally', version, 'copied from', live);
const hasLock = fs.existsSync(path.join(target, 'package-lock.json'));
execSync(hasLock ? 'npm ci --omit=dev --no-audit --no-fund' : 'npm install --omit=dev --no-audit --no-fund', { cwd: target, stdio: 'inherit' });
