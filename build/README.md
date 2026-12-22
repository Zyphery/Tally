# Building and releasing Tally

The code is edited in `../app` in this repo (on the original machine it is the installed copy,
`TallyWindows/Tally/resources/app`; `sync.mjs` finds either, or use `TALLY_APP_DIR`). This folder only
packages it: `sync.mjs` copies the app files into `./app`, installs their runtime dependencies,
and `electron-builder` turns that into a Windows installer plus the files the updater reads.

## One-time setup
1. The repository is `Zyphery/Tally`. Public is simplest (a private one needs a token
   inside every installed app). Turn on two-factor authentication for the account: whoever can
   edit a release controls what every user installs.
2. `package.json` already points `build.publish` at the repository. Builds that still say `REPLACE_ME`
   run fine but never check for updates.
3. Be logged in with `gh auth login`, or set a token that can write releases: `$env:GH_TOKEN = "..."`.

## Releasing a version
1. Raise `"version"` in `../app/package.json` (for example 0.4.1).
   The updater only offers versions higher than the installed one.
2. `npm run dist` builds `dist/Tally-Setup-<version>.exe`, `.blockmap` and `latest.yml` and
   publishes nothing. Try the installer first.
3. `npm run release` builds and uploads them to a GitHub release. (Or create the release by hand
   and attach all three files; `latest.yml` is the one the updater reads.)
4. Installed copies check 25 seconds after start and every 6 hours. The user sees
   "Update x.y.z available" in the sidebar, clicks to download, then "Restart to update".

## Notes
- Users of the old zip must install `Tally-Setup-<version>.exe` once; after that they update
  themselves. Chats and settings live in `%APPDATA%\Tally` and are untouched by installs.
- Downloads are differential: only changed parts of the installer are fetched.
- The installer is not code-signed, so Windows SmartScreen warns on the first install
  ("More info", then "Run anyway"). A signing certificate removes the warning; add it to
  `build.win` (`certificateFile` / `certificatePassword`) when you have one.
