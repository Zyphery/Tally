# Tally

A small desktop chat for Claude that shows what each chat costs and can work in a folder you choose.

## Install

Download `Tally-Setup-<version>.exe` from the [latest release](../../releases/latest) and run it.
Windows SmartScreen may warn on the first run because the installer is not code-signed:
choose "More info", then "Run anyway".

Tally checks for new versions itself. When one is available, a button appears in the sidebar;
nothing downloads or restarts until you click it.

## Coming from an older version (the zip, 0.1.0 and earlier builds)

Older versions have no update feature, so they cannot update themselves. The easy way:

1. Download [`Update-Tally.cmd`](legacy/Update-Tally.cmd) from the [latest release](../../releases/latest) and double-click it.
2. It waits for old Tally to be closed, downloads the newest installer, checks it against the release checksum,
   installs it, and offers to move the old folder to the Recycle Bin (it asks first).

Or do it by hand, once:

1. Download `Tally-Setup-<version>.exe` from the [latest release](../../releases/latest) and run it.
2. Your chats, settings and API key carry over. They live in `%APPDATA%\Tally`, outside any
   install folder, and the new version opens them as they were (tested with data made by 0.1.0).
3. Delete the old Tally folder from the zip. Nothing needs uninstalling.

From 0.4.0 on, Tally checks for new versions itself and updates from the sidebar button.

## Your data

Chats, settings and your API key are stored on your own computer in `%APPDATA%\Tally`.
Installing or updating Tally does not touch them.
