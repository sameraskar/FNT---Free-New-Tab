<p align="center">
  <img src="assets/icons/icon-128.png" width="96" height="96" alt="Free New Tab icon">
</p>

# Free New Tab

A local new tab page for Chromium and Firefox with speed dials, folders, search, notes, to-dos, and optional AES-256-GCM encrypted sync through a synced folder or your own WebDAV server.

![Free New Tab dark mode showing the search bar, speed dials, folders, and side rail](docs/screenshots/dark-page.png)

## Get Free New Tab

[![Get it from Microsoft Edge Add-ons](https://img.shields.io/badge/Get_it_from-Microsoft_Edge_Add--ons-0078D7?style=for-the-badge&logo=microsoftedge&logoColor=white)](https://microsoftedge.microsoft.com/addons/detail/free-new-tab/pgakccjagpcgjdbdpiafpocbpjoahege)
[![Get it from Firefox Add-ons](https://img.shields.io/badge/Get_it_from-Firefox_Add--ons-FF7139?style=for-the-badge&logo=firefoxbrowser&logoColor=white)](https://addons.mozilla.org/en-US/firefox/addon/free-new-tab/)

Live on Microsoft Edge Add-ons and Firefox Add-ons. Signed packages and source zips are also published on [GitHub Releases](https://github.com/sameraskar/FNT---Free-New-Tab/releases).

## Importing from other new tab extensions

Settings can import backups from Infinity New Tab (carrying over dials, folders, notes, to-dos, and icons), Netscape bookmarks HTML, Bonjourr JSON, CSV, JSON dial lists, and dial collections. Dial-list importers show a preview with counts and skip reasons before saving in merge or replace mode; Infinity backups confirm merge or replace before saving and report skip counts afterward, and dial collections add directly into a new folder.

## Features

- **Speed dials and folders**: add, edit, delete, and reorder with live-reflow drag and drop, or drop a dial onto a folder. Folders show a mini preview and open an overlay panel for their dials.
- **Appearance and focus mode**: icon-only or boxed dials, subtle resting icon shadow (default on, toggleable in Settings), custom hover glow colour under the icon artwork, System/Dark/Light themes, `prefers-reduced-motion` support, and Focus mode (`F`) to hide side chrome while keeping search and dials stationary.
- **Side rail panels**: bookmarks, browsing history, top sites, installed apps and extensions, to-dos (with due dates, sorting, drag reorder, completed collapse, and rail count badge), inline notes, and weather. The rail can stay pinned, auto-hide at the right edge, or stay hidden.
- **Search**: 11 bundled search engines, an engine picker beside the box, `!` bang prefixes (such as `!ddg query`) and `Alt+ArrowDown`/`Alt+ArrowUp` switching, plus custom `https://.../%s` templates. Search suggestions are not fetched.
- **Wallpapers**: minimal dark and light vector themes, CSS gradients, solid colours with an in-page colour picker, local photo uploads, blur, tint, daily/random preset options, and local photo rotation.
- **Optional encrypted sync**: end-to-end AES-256-GCM sync via a synced folder or WebDAV server, with first-sync Merge or Replace choice, wallpaper sync up to 1.5 MB, and optional encrypted bookmarks sync.
- **Backups**: plain or passphrase-encrypted JSON export/import and dial collection files.

## Screenshots

<table>
  <tr>
    <td width="50%" align="center" valign="top">
      <img src="docs/screenshots/light-page.png" width="380" alt="Free New Tab in light mode">
      <br><em>Light mode</em>
    </td>
    <td width="50%" align="center" valign="top">
      <img src="docs/screenshots/panel-todos.png" width="380" alt="To-dos panel open alongside the dial grid">
      <br><em>Side panel</em>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center" valign="top">
      <img src="docs/screenshots/settings-sync.png" width="380" alt="Settings Sync tab showing synced folder and WebDAV options">
      <br><em>Sync settings</em>
    </td>
    <td width="50%" align="center" valign="top">
      <img src="docs/screenshots/focus-mode.png" width="380" alt="Focus mode hiding surrounding chrome">
      <br><em>Focus mode</em>
    </td>
  </tr>
</table>

## Side rail panels

- **Bookmarks**: browses your browser bookmarks with a live filter. Requires the optional `bookmarks` permission only when opened (or when enabling optional bookmarks sync).
- **History**: shows the last 7 days by default, searches full history on input, and deletes individual entries. Requests optional `history` permission only when opened.
- **Top sites**: displays up to 30 of the browser's most visited sites as a read-only list. Requests optional `topSites` permission only when opened.
- **Apps and extensions**: lists installed items with launch links and enable/disable toggles where the browser permits them. Requests optional `management` permission only when opened.
- **To-dos**: quick task list with due dates, sorting, manual drag reorder, completed collapse, and an open-item badge on the rail.
- **Notes**: short notes that save automatically as you type. Notes are stored locally, included in backup exports, and synced only if you enable optional encrypted sync.
- **Weather**: current conditions and a 5-day forecast from Open-Meteo for cities you choose. Cached locally for 30 minutes with no geolocation request.

## Sync

Sync is optional and off by default. With sync off, nothing leaves your browser. With sync on, only AES-256-GCM end-to-end encrypted bytes leave your browser (PBKDF2-SHA256 with 600,000 iterations, random salt and IV per envelope, and replay protection). You choose the passphrase yourself; Free New Tab never sees it and cannot recover it if lost. Wallpapers sync up to 1.5 MB; larger uploaded images stay local.

- **Synced folder (recommended)**: sync through a folder you already have, such as Google Drive, OneDrive, or Dropbox. Chromium browsers write directly to the chosen file (showing a reconnect button after restart when write permission resets). Firefox uses manual export and import of the same encrypted file with the same merge engine.
- **WebDAV server (advanced)**: sync through your own WebDAV server, including built-in presets for Koofr, Nextcloud, and generic WebDAV. Site permission is requested only for the single origin you enter at enable time, and your app password stays in local browser storage only.
- **First-sync Merge or Replace**: connecting to an existing sync file with content on both sides lets you choose **Merge** (default, keeps both) or **Replace this browser with the synced copy** (with local counts, confirmation, and Undo). Fresh installs with only starter dials default to Replace.
- **Optional bookmarks sync (off by default)**: turning on **Also sync bookmarks** in Settings requests the existing optional `bookmarks` permission only then and syncs bookmark folders, titles, `http`/`https` URLs, order, and deletions inside the same encrypted file (up to 20,000 items). Turning it off stops sync immediately and deletes nothing.

If you enable both a synced folder and WebDAV, one acts as the primary sync target and the second mirrors the same encrypted file as a backup. Syncs that change your local page show a summary report and offer an Undo option.

## Network calls the extension can make

A fresh install makes zero network requests on first open because starter dials use local letter tiles. Nothing else is contacted outside these user-initiated actions:

1. **Open-Meteo weather (only after you search for or add a city)**: `geocoding-api.open-meteo.com` for city search and `api.open-meteo.com` for forecasts, cached for 30 minutes.
2. **Site favicons**: for dials added in site icon mode, image loads from `/favicon.ico`, `/apple-touch-icon.png`, and `/apple-touch-icon-precomposed.png` on that dial's origin. Chromium falls back to its local favicon cache; Firefox has no such endpoint and skips that step.
3. **Backup icon downloads**: when importing a legacy backup with icon downloads ticked, or clicking **Refresh icons**, icon URLs from that backup or your dials are downloaded and saved locally.
4. **Optional WebDAV sync**: GET and PUT requests carrying only the encrypted sync file to the single WebDAV URL you configure after enabling WebDAV and granting origin permission.

## Install from source

```bash
npm install
npm run build
```

- **Chromium (Chrome, Edge, Brave, Vivaldi)**: open `chrome://extensions` (or `edge://extensions`), enable **Developer mode**, click **Load unpacked**, and pick `dist/chromium/`.
- **Firefox**: open `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on**, and pick `dist/firefox/manifest.json`.

## Development

```bash
npm install
npm run typecheck
npm test
npm run test:reversed
npm run build
```

The extension compiles directly with `tsc` to native ES modules and uses Node's built-in test runner so the build stays fast with minimal dependencies. `npm run build` outputs `dist/chromium/`, `dist/firefox/`, `dist/chromium.zip`, and `dist/firefox.zip` locally (gitignored).

## Data storage

Settings, dials, folders, to-dos, notes, deletion tombstones, weather cities, and wallpaper metadata live in one versioned JSON document (`schemaVersion: 2`) in extension local storage. Icons are stored inline under a 32 KB cap, and uploaded wallpapers are stored as blobs in IndexedDB.

## Contributing

Issues and pull requests are welcome. Please keep the extension local-first with no analytics, no remote code, and no unnecessary permissions.

To cut a release:

1. Bump `version` in `package.json` and both version entries in `package-lock.json`.
2. Add a matching `## [x.y.z]` section to `CHANGELOG.md`.
3. Push to `main`.

## Licence

MIT, copyright Samer Askar. See [LICENSE](LICENSE).
