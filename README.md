<p align="center">
  <img src="assets/icons/icon-128.png" width="96" height="96" alt="Free New Tab icon">
</p>

# Free New Tab

A private, local-first new tab page. No account, no tracking, and with sync off nothing leaves your browser: speed dials, folders, notes, bookmarks and settings are stored on your own computer. Optional end-to-end encrypted sync lets you keep browsers in step using a folder you already have or your own WebDAV server.

![Free New Tab on a nature photo wallpaper: a search box above a grid of speed dial icons](docs/screenshots/hero-nature.png)

*Your dials, folders and search on one calm page. Everything is stored locally, in your browser.*

## Get Free New Tab

[![Get it from Microsoft Edge Add-ons](https://img.shields.io/badge/Get_it_from-Microsoft_Edge_Add--ons-0078D7?style=for-the-badge&logo=microsoftedge&logoColor=white)](https://microsoftedge.microsoft.com/addons/detail/free-new-tab/pgakccjagpcgjdbdpiafpocbpjoahege)

![Firefox Add-ons: coming soon](https://img.shields.io/badge/Firefox_Add--ons-Coming_soon-555555?style=for-the-badge&logo=firefoxbrowser&logoColor=white)
![Chrome Web Store: coming soon](https://img.shields.io/badge/Chrome_Web_Store-Coming_soon-555555?style=for-the-badge&logo=googlechrome&logoColor=white)

The Edge listing is live now. Firefox is in review and Chrome is planned; when each is accepted, its badge becomes a link to the listing. Prefer a direct download? Every version is also published on the [GitHub Releases](https://github.com/sameraskar/FNT---Free-New-Tab/releases) page.

## What it is and why

Most new tab pages want an account, a sync service or a feed. Free New Tab does one job: it gives you a calm, fast start page that works entirely offline. Everything is bundled with the extension. There is no server of ours, no analytics, no telemetry and no remote code, and the network surface is deliberately tiny (listed in full below).

If you are moving from another new tab page, Settings can import a backup exported from it, so your dials, notes and icons come across. Nothing else about any other product is involved.

## Switching from Infinity New Tab?

Export your backup from Infinity New Tab, then import that same file in Free New Tab's Settings. Your dials come across with their icons, along with your notes and to-dos, in merge or replace mode, and the import report tells you exactly what was carried over and what was skipped. No account, no sign-in, and from then on everything lives locally in your browser.

Settings also imports Netscape bookmarks HTML, Bonjourr JSON, generic CSV, generic JSON dial lists, and dial collections with a full preview before anything is saved.

## Features

- **Speed dials**: add, edit, delete and reorder by drag and drop, with live reflow while you drag (the other dials move aside as you go), or drag a dial onto a folder to file it.
- **Folders**: tiles with a mini preview of their contents, an overlay panel, rename and delete (you choose whether the dials inside are kept or removed), and reordering inside the folder.
- **Dial style**: icon only (default) or boxed, with a configurable hover glow toggle and live hex colour picker (glow sits strictly under the icon artwork with no tile outline), icon size, spacing and label visibility.
- **Appearance and focus mode**: OS theme following with manual Dark and Light override, `prefers-reduced-motion` support, and a focus mode toggle (`F` shortcut) that hides chrome and the Add dial tile while keeping search and dials stationary.
- **Right rail**: bookmarks, browsing history, top sites, installed apps and extensions, to-dos with due dates, sorting, drag reorder, completed collapse and an unfinished count badge, notes, and weather. See [The right rail](#the-right-rail).
- **Auto-hide sidebar**: the rail can be always visible, auto-hide behind a right-edge hot zone, or hidden, with the settings gear always reachable.
- **Search**: 11 bundled search engines, an engine switcher beside the box, and custom engines via an `https://…/%s` template. No suggestions, so keystrokes stay on the page.
- **Wallpapers**: original bundled images, gradients, solid colours, local uploads, plus blur, dark mask, daily change and random options. See [Wallpapers](#wallpapers).
- **Optional encrypted sync**: keep browsers in sync with end-to-end AES-256-GCM encryption through Route 1 (a sync file in a folder you already have, such as Google Drive, OneDrive or Dropbox; manual export/import on Firefox) or Route 2 (your own WebDAV server, optional extra), with first-sync Merge or Replace choice, wallpaper sync up to 1.5 MB, and optional encrypted bookmarks sync (off by default). See [Sync](#sync).
- **Backup**: export and import your own JSON backup, optionally encrypted with AES-GCM from a passphrase you choose, and import a backup exported from another new tab page, including its dial icons.
- **To-dos and notes**: stored locally, surviving browser restarts.

## Wallpapers

The wallpaper can be a photo, a completely flat solid colour, or a gradient. Bundled original artwork ships with the extension, and you can upload your own image from Settings. Blur and a dark mask keep labels readable on top of a busy picture, and the page can change wallpaper daily or at random.

<table>
  <tr>
    <td width="50%" align="center" valign="top">
      <img src="docs/screenshots/hero-nature.png" width="360" alt="Dial grid over a nature photo wallpaper">
      <br><em>Photo wallpaper</em>
    </td>
    <td width="50%" align="center" valign="top">
      <img src="docs/screenshots/hero-gradient.png" width="360" alt="Dial grid over a soft gradient wallpaper">
      <br><em>Gradient wallpaper</em>
    </td>
  </tr>
</table>

## The right rail

One slim tab on the right edge holds your bookmarks, history, top sites, apps and extensions, to-dos, notes and weather, one click from the dials. The rail has three visibility modes: always visible, auto-hide behind a thin hot zone at the right edge (the default), or hidden. In auto-hide it floats over the page without moving the grid, and the settings gear in the header is always reachable, so the mode can be changed back at any time.

<table>
  <tr>
    <td width="54%" align="center" valign="top">
      <img src="docs/screenshots/panel-bookmarks.png" width="420" alt="Bookmarks panel showing bookmark folders and sites with a filter box">
      <br><em>Bookmarks panel</em>
    </td>
    <td width="46%" valign="middle">
      <p><strong>Bookmarks</strong></p>
      <p>Your browser bookmarks as a tree, with a filter box for long lists. Clicking a bookmark opens it in a new tab. The panel reads the bookmarks the browser already holds, so nothing is copied out of it and nothing is sent anywhere.</p>
    </td>
  </tr>
</table>

<table>
  <tr>
    <td width="46%" valign="middle">
      <p><strong>History</strong></p>
      <p>The last 7 days of browsing, with search across the full history and a delete button on each row. Entries come from the browser's own history store and are read on this page only; nothing leaves the machine.</p>
    </td>
    <td width="54%" align="center" valign="top">
      <img src="docs/screenshots/panel-history.png" width="420" alt="History panel listing recent pages with a search box and delete buttons">
      <br><em>History panel</em>
    </td>
  </tr>
</table>

**Top sites.** The browser's own most visited sites, up to 30, shown as a read-only list. This page cannot edit that list, and the data never leaves the browser. The top sites permission is asked for only when you first open this panel, not at install; declining it leaves every other panel working.

**Apps and extensions.** Everything installed in the browser, with a link to each item's page and an enable or disable toggle where the browser allows one. Firefox does not let an extension change other add-ons from here, so the list and open actions remain.

**To-dos.** A quick list with a checkbox, inline editing and a "Clear completed" button. The number of open items shows as a badge on the rail. To-dos are stored locally and survive browser restarts.

**Notes.** Short notes with a title and body that save automatically as you type. Notes are stored locally, included in your backup export, and never synced to a service.

**Weather.** Add a city and the panel shows the current conditions and forecast from Open-Meteo. There is no API key, no account and no geolocation request: you type the city yourself, and results are cached for 30 minutes.

## Sync

Sync is completely optional and off by default. With sync off, nothing leaves your browser. With sync on, only AES-256-GCM end-to-end encrypted bytes leave your browser (PBKDF2-SHA256 with 600,000 iterations, random salt and IV per envelope, and replay protection). You create the passphrase yourself; Free New Tab never sees it and cannot recover it if lost. Wallpapers sync up to 1.5 MB (solid colours, gradients, presets, and uploaded images up to 1.5 MB); larger uploaded images stay local.

- **Route 1: Sync file (default).** Sync through a folder you already have, like Google Drive, OneDrive or Dropbox. No account, no sign-in. On Chromium browsers, Free New Tab writes atomically to the chosen file (and shows a reconnect button after a browser restart when write permission resets). On Firefox, automatic writes to a chosen folder file are not supported, so Route 1 uses an honest manual export and import flow with the exact same merge engine and report.
- **Route 2: WebDAV (optional extra).** Sync through your own WebDAV server, for example Koofr or Nextcloud. Settings includes provider presets (Koofr preselected with a prefilled link), Nextcloud, and Other WebDAV, with numbered setup steps for creating an app password. Permission is requested only for the exact origin you enter, at the moment you click Enable, and your app password stays in local browser storage only.
- **First-sync Merge or Replace.** When connecting to an existing sync file or WebDAV envelope for the first time with content on both sides, you choose **Merge** (default, keeps both) or **Replace this browser with the synced copy** (with an explicit confirmation showing local counts and an Undo toast right after). Fresh installs with only the untouched starter dials default to Replace. Later syncs merge automatically.
- **Optional bookmarks sync (off by default).** Turning on **Also sync bookmarks** in Settings requests the existing optional `bookmarks` permission only then and syncs your browser bookmark folders, titles, http/https URLs, order and deletions inside the same end-to-end encrypted envelope (capped at 20,000 items). The developer never receives your data. Turning the toggle off stops both directions immediately and deletes nothing.

When both routes are enabled, one route is designated primary and performs the merge, while the second mirrors the same encrypted envelope as a backup (refreshing ETags on 412 conflicts, clearing stale ETags on `204` responses without an `ETag` header, and surfacing mirror failures clearly when changing passphrase). Every sync that changes your page records a merge report and offers an undo option (in the toast and inside Settings) that stays available until your next local edit or sync, asks for confirmation before reverting because the next sync also reverts those changes on your other synced browsers, and bumps restored item timestamps so undone remote deletions propagate cleanly. Weather city deletions sync across devices without resurrecting. In browsers that support Web Locks, concurrent sync runs across tabs are serialized cleanly; otherwise per-tab locking and ancestry-verified merging protect offline edits.

## Network calls the extension can make

This is the complete list. A fresh install makes zero network requests on first open (starter dials use local letter tiles). Nothing else is contacted, ever.

1. **Open-Meteo, weather only, and only after you add a city.** `geocoding-api.open-meteo.com` for city search and `api.open-meteo.com` for the forecast. Results are cached for 30 minutes. There is no geolocation, no weather request before you add a city, and no API key.
2. **Favicon and apple-touch-icon probing.** For a dial you added in site icon mode, the page tries `/favicon.ico`, `/apple-touch-icon.png` and `/apple-touch-icon-precomposed.png` on that dial's own origin, loaded as images. In Chromium-based browsers it then falls back to the browser's own favicon cache; Firefox has no such endpoint and skips that step. If nothing resolves, the dial shows a letter tile. A dial's HTML is never fetched, so there are no CORS errors.
3. **Icon downloads during a backup import or Refresh icons.** If you choose a legacy backup and leave the icon option ticked, or click Refresh icons, icon images linked in that file or from your dials are downloaded and stored locally. Nothing is fetched on a fresh install or in the background, and no vendor icon service is contacted.
4. **Optional WebDAV sync (Route 2 only).** If you explicitly enable Route 2 and grant permission for that origin, Free New Tab sends GET and PUT requests carrying only the encrypted sync envelope to the single WebDAV URL you entered.

No analytics, no telemetry, no remote code, no CDN, no web fonts.

## Install

Edge, Chrome and other Chromium browsers can also run the unpacked build below.

### Load unpacked (Chromium: Chrome, Edge, Brave, Vivaldi)

```bash
npm install
npm run build
```

1. Open `chrome://extensions` (or `edge://extensions`).
2. Turn on **Developer mode**.
3. Choose **Load unpacked** and select `dist/chromium/`.
4. Open a new tab.

### Load temporarily (Firefox)

1. Open `about:debugging#/runtime/this-firefox`.
2. Choose **Load Temporary Add-on** and select `dist/firefox/manifest.json`.
3. Open a new tab. Temporary add-ons disappear when Firefox restarts; a permanent install needs the signed store package.

## Build from source

```bash
npm install
npm run typecheck
npm test
npm run build
```

The build writes both unpacked extensions to `dist/chromium/` and `dist/firefox/`, plus `dist/chromium.zip` and `dist/firefox.zip`. Outputs are generated locally and are not committed.

The toolchain uses `tsc` and Node's built-in test runner rather than a bundler and Vitest, because the build machine forbids the child processes those tools need. The TypeScript output is plain ES modules, which both browsers load directly.

## Your data

Everything lives in your browser. A single versioned JSON document (`schemaVersion: 2`) holds settings, dials, folders, to-dos, notes, deletion tombstones, weather cities, wallpaper metadata, a generated device id, a revision counter and a modification date. It is written to the extension's local storage; icons are stored inline in that document as capped data URLs, and wallpaper images are kept as blobs in IndexedDB. With sync turned off, nothing is sent anywhere. With sync turned on, only encrypted bytes leave your browser to the folder or WebDAV server you choose. Export from Settings gives you that document as a plain or passphrase-encrypted JSON file that belongs to you; an encrypted file cannot be recovered without its passphrase, while the data already in the browser is unaffected.

## Roadmap

- No accounts, no servers, no analytics. That is not a roadmap item; it is the product.

## Contributing

Issues and pull requests are welcome. Keep the privacy rules intact: no new network calls, no analytics, no remote code, and no new permissions without a clear user-facing reason.

To publish a new version:

1. Bump `version` in `package.json` and both version entries in `package-lock.json`. The build stamps that version into both manifests.
2. Add a matching `## [x.y.z]` section to `CHANGELOG.md`.
3. Push to `main`.

The release workflow runs the full test suite, builds both packages, and creates the GitHub Release for `v<version>` with the zips attached and the changelog section as its notes. Pushes that do not bump the version do not create a release. `dist/` and the zips are local test outputs and are never committed.

## Licence

MIT, copyright Samer Askar. See [LICENSE](LICENSE).
