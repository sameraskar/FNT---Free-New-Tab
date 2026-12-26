# Store listing copy

Text to paste into the Microsoft Edge Add-ons, Firefox Add-ons and Chrome Web Store submission forms.

## Name

Free New Tab

## Short description (one line)

A private, local-first new tab page with speed dials, folders and notes. No account, no tracking.

## Long description

Free New Tab replaces your new tab page with a calm, fast start page that works entirely offline.

Your dials, folders, to-dos, notes and settings stay on your own computer. There is no account to create, no server of ours, no analytics, no telemetry and no advertising. The developer never receives your data.

Features:

- Speed dials with live-reflow drag and drop. The other dials move aside while you drag, so you always see where one will land.
- Folders with a mini preview of their contents and a full panel for the dials inside.
- Icon-only or boxed dials, with a customisable hover glow colour that sits cleanly under the icon only (no tile outline).
- A right rail for bookmarks, history, top sites, apps and extensions, to-dos with due dates and a count badge, notes and weather.
- Sidebar setting with always visible, auto-hide and hidden modes, plus a focus mode shortcut.
- Search with 11 bundled engines, an engine switcher and custom engines. No suggestions, so keystrokes stay on the page.
- Original wallpapers, gradients, solid colours and local uploads, with blur, dark mask, daily change, random selection and local rotation.
- Optional end-to-end encrypted sync (AES-256-GCM): Route 1 syncs through a folder you already have (Google Drive, OneDrive or Dropbox; manual file export/import on Firefox). Route 2 is an optional WebDAV extra for your own server (such as Koofr or Nextcloud). Includes first-sync Merge or Replace choice, wallpaper sync up to 1.5 MB (larger images stay local), and optional bookmarks sync (off by default, encrypted inside the same sync file; developer never receives data).
- Weather after you add a city, using Open-Meteo with no location tracking.
- Backup export and import in the extension's own format, with optional passphrase encryption.
- Import of your dials, notes and icons from Netscape HTML, Bonjourr JSON, CSV, JSON dial lists, or a legacy backup.

Privacy in one line: a fresh install makes zero network requests on first open (starter dials use local letter tiles). With sync off, requests happen only after you act: weather lookups after you add a city, favicon loads from sites you add in site icon mode, and icon downloads from a backup you import or when you click Refresh icons. With sync on, only encrypted bytes leave your browser to your own folder or WebDAV server.

Your data is yours. Export it at any time from Settings.

## Category suggestion

Productivity

## Screenshots and assets the stores need from you

- Microsoft Edge Add-ons: developer account (Partner Center), screenshots at 1280 x 800, a 300 x 300 store icon, privacy policy URL.
- Firefox Add-ons (addons.mozilla.org): a free AMO developer account, at least one screenshot, and listing details. First submission goes through Mozilla review; the packaged zip is the upload.
- Chrome Web Store: developer account with a one-time registration fee, screenshots at 1280 x 800, a 1280 x 800 or 640 x 400 promotional image, a 440 x 280 small promo tile and a privacy practices form.

### Generated store assets (`store-assets/`)

| File | Size | Listing use |
|---|---|---|
| `store-assets/store-icon-300x300.png` | 300 x 300 | Store icon (transparent corners) |
| `store-assets/promo-440x280.png` | 440 x 280 | Small promotional tile |
| `store-assets/promo-640x400.png` | 640 x 400 | Medium promotional image |
| `store-assets/promo-1280x800.png` | 1280 x 800 | Large promotional image |

### Source screenshots (`docs/screenshots/`)

The images in `docs/screenshots/` are the existing screenshots used in `README.md`. Refresh 1280 x 800 live captures from the 1.2.0 unpacked build before uploading to show the new icon, glow picker, focus mode, and Sync settings section.

| File | What it shows | Listing use |
|---|---|---|
| `docs/screenshots/hero-nature.png` | Dial grid over a photo wallpaper | Large screenshot, first slot |
| `docs/screenshots/hero-gradient.png` | Dial grid over a gradient wallpaper | Large screenshot |
| `docs/screenshots/panel-bookmarks.png` | Bookmarks panel | Feature screenshot |
| `docs/screenshots/panel-history.png` | History panel | Feature screenshot |

## Privacy policy URL

The stores ask for a public URL. Use the `PRIVACY.md` file on the GitHub repository, for example:

`https://github.com/<your-account>/<repo>/blob/main/PRIVACY.md`

## Things to state in the store privacy forms

- The extension does not collect user data and does not sell or transfer it.
- History and top sites are read locally through browser APIs and are never transmitted. Bookmarks stay local unless the user explicitly turns on optional bookmarks sync (off by default, uses the existing optional `bookmarks` permission only when turned on), in which case bookmarks are end-to-end encrypted inside the user's own sync file or WebDAV server and the developer never receives data.
- Weather requests go to Open-Meteo only after the user adds a city.
- Icon images are loaded from sites the user added, and from links inside a backup file the user chose to import.
- Optional sync sends only AES-256-GCM encrypted bytes (including synced wallpapers up to 1.5 MB and optional bookmarks if turned on) to a file folder or WebDAV server chosen by the user. WebDAV host access uses `optional_host_permissions` requested only when the user enables Route 2.
- The extension is used for a single purpose: replacing the new tab page.
