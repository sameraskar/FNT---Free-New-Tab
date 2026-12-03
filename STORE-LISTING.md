# Store listing copy

Text to paste into the Microsoft Edge Add-ons, Firefox Add-ons and Chrome Web Store submission forms.

## Name

Free New Tab

## Short description (one line)

A private, local-first new tab page with speed dials, folders and notes. No account, no tracking.

## Long description

Free New Tab replaces your new tab page with a calm, fast start page that works entirely offline.

Your dials, folders, to-dos, notes and settings stay on your own computer. There is no account to create, no sync service, no analytics, no telemetry and no advertising. The developer never receives your data.

Features:

- Speed dials with live-reflow drag and drop. The other dials move aside while you drag, so you always see where one will land.
- Folders with a mini preview of their contents and a full panel for the dials inside.
- Icon-only or boxed dials, with a configurable hover glow.
- A right rail for bookmarks, history, top sites, apps and extensions, to-dos with a count badge, notes and weather.
- Sidebar setting with always visible, auto-hide and hidden modes.
- Search with 11 bundled engines, an engine switcher and custom engines. No suggestions, so keystrokes stay on the page.
- Original wallpapers, gradients, solid colours and local uploads, with blur, dark mask, daily change and random selection.
- Weather after you add a city, using Open-Meteo with no location tracking.
- Backup export and import in the extension's own format, with optional passphrase encryption.
- Import of your dials, notes and icons from a backup exported by another new tab page.

Privacy in one line: the only network requests are a weather lookup after you add a city, favicon image loads from sites you added, and icon downloads from a backup you chose to import.

Your data is yours. Export it at any time from Settings.

## Category suggestion

Productivity

## Screenshots and assets the stores need from you

- Microsoft Edge Add-ons: developer account (Partner Center), screenshots at 1280 x 800, a 300 x 300 store icon, privacy policy URL.
- Firefox Add-ons (addons.mozilla.org): a free AMO developer account, at least one screenshot, and listing details. First submission goes through Mozilla review; the packaged zip is the upload.
- Chrome Web Store: developer account with a one-time registration fee, screenshots at 1280 x 800, a 1280 x 800 or 640 x 400 promotional image, a 440 x 280 small promo tile and a privacy practices form.

### Source images

The images in `docs/screenshots/` are the source for every store listing, and the same files are used in `README.md`. Fit each one onto the store's 1280 x 800 canvas (crop or pad, never stretch) before uploading.

| File | What it shows | Listing use |
|---|---|---|
| `docs/screenshots/hero-nature.png` | Dial grid over a photo wallpaper | Large screenshot, first slot |
| `docs/screenshots/hero-solid.png` | Dial grid over a flat solid colour | Large screenshot |
| `docs/screenshots/hero-gradient.png` | Dial grid over a gradient wallpaper | Large screenshot |
| `docs/screenshots/hero-rail.png` | Full page with the right rail pinned open | Large screenshot showing the rail |
| `docs/screenshots/panel-bookmarks.png` | Bookmarks panel | Feature screenshot |
| `docs/screenshots/panel-history.png` | History panel | Feature screenshot |
| `docs/screenshots/panel-top-sites.png` | Top sites panel | Feature screenshot |
| `docs/screenshots/panel-apps.png` | Apps and extensions panel | Feature screenshot |
| `docs/screenshots/panel-todos.png` | To-dos panel | Feature screenshot |
| `docs/screenshots/panel-notes.png` | Notes panel | Feature screenshot |
| `docs/screenshots/panel-weather.png` | Weather panel | Feature screenshot |

The panel shots are also suitable for the smaller feature slots in each store's form, and `hero-nature.png` is the best candidate for the 1280 x 800 or 640 x 400 promotional image if you do not want a separate design.

## Privacy policy URL

The stores ask for a public URL. Use the `PRIVACY.md` file on the GitHub repository, for example:

`https://github.com/<your-account>/<repo>/blob/main/PRIVACY.md`

## Things to state in the store privacy forms

- The extension does not collect user data and does not sell or transfer it.
- Bookmarks, history and top sites are read locally through browser APIs and are never transmitted.
- Weather requests go to Open-Meteo only after the user adds a city.
- Icon images are loaded from sites the user added, and from links inside a backup file the user chose to import.
- The extension is used for a single purpose: replacing the new tab page.
