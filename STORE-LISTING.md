# Store listing copy

Text for the Microsoft Edge Add-ons, Firefox Add-ons, and Chrome Web Store submission forms.

## Name

Free New Tab

## Short description (one line)

Speed dials, folders, notes, to-dos, and optional encrypted sync in your new tab. Local by default, no account required.

## Long description

Free New Tab replaces your new tab page with speed dials, folders, search, notes, to-dos, and optional end-to-end encrypted sync. Everything is stored locally in your browser with no account, server, ads, or analytics.

Features:

- Speed dials with live-reflow drag and drop and configurable columns, rows, icon size, and spacing.
- Folders with mini previews and an overlay panel for organising related dials.
- Icon-only or boxed dials with a subtle resting icon shadow (toggleable in Settings), live hover glow colour picker, and System, Dark, and Light themes.
- A right rail for bookmarks, history, top sites, installed apps and extensions, to-dos with due dates, inline notes, and weather.
- Auto-hide, pinned, or hidden sidebar modes, plus Focus mode (`F`) to hide surrounding chrome.
- Search with 11 bundled engines, `!` bang engine switching, and custom `https://.../%s` engines with no search suggestions sent while typing.
- Minimal dark and light vector themes, gradients, solid colours, and local photo uploads with blur, tint, daily/random presets, and local photo rotation.
- Optional end-to-end encrypted sync (AES-256-GCM): sync through a folder you already have (Google Drive, OneDrive, or Dropbox; manual file export/import on Firefox) or through your own WebDAV server (such as Koofr or Nextcloud). Includes first-sync Merge or Replace choice, wallpaper sync up to 1.5 MB, and optional encrypted bookmarks sync (off by default).
- Weather via Open-Meteo after you search for or add a city, with no location tracking.
- Plain or passphrase-encrypted backup export/import, dial collections, and importers for Infinity New Tab backups, Netscape bookmarks HTML, Bonjourr JSON, CSV, and JSON dial lists.

Privacy summary: a fresh install makes zero network requests on first open. With sync off, network calls happen only after you act (weather after you search for or add a city, favicons for sites you add, or icon downloads during an import). With sync on, only AES-256-GCM encrypted bytes leave your browser to your chosen folder or WebDAV server.

## Category suggestion

Productivity

## Store assets (`store-assets/`)

| File | Size | Listing use |
|---|---|---|
| `store-assets/store-icon-300x300.png` | 300 x 300 | Store icon (transparent corners) |
| `store-assets/promo-440x280.png` | 440 x 280 | Small promotional tile (opaque corners) |
| `store-assets/promo-640x400.png` | 640 x 400 | Medium promotional image (opaque corners) |
| `store-assets/promo-1280x800.png` | 1280 x 800 | Large promotional image (opaque corners) |

## Screenshots (`docs/screenshots/`)

1280 x 800 captures from the 1.3.0 build:

| File | What it shows | Listing use |
|---|---|---|
| `docs/screenshots/dark-page.png` | Dark mode dial grid, folders, search, and side rail | Primary screenshot |
| `docs/screenshots/light-page.png` | Light mode dial grid and light wallpaper | Theme screenshot |
| `docs/screenshots/panel-todos.png` | Side panel drawer (To-dos) open beside the grid | Panel screenshot |
| `docs/screenshots/settings-sync.png` | Settings Sync view with synced folder and WebDAV options | Sync screenshot |
| `docs/screenshots/focus-mode.png` | Focus mode hiding surrounding chrome | Focus mode screenshot |

## Privacy policy URL

`https://github.com/sameraskar/FNT---Free-New-Tab/blob/main/PRIVACY.md`

## Store privacy form notes

- No personal data is collected, sold, or transferred to the developer.
- History and top sites are read locally through optional browser APIs only when opened and are never transmitted.
- Browser bookmarks stay local unless the user turns on optional bookmarks sync (off by default), which encrypts them inside the user's own sync file or WebDAV server.
- Weather requests go to Open-Meteo only after the user searches for or adds a city.
- Favicon and backup icon images load only for sites or backup files added by the user.
- Optional WebDAV sync uses `optional_host_permissions`, requested only for the single origin entered when enabling WebDAV.
- Single purpose: replacing the browser's new tab page.
