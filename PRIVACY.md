# Privacy Policy for Free New Tab

Free New Tab collects no personal data. The developer does not receive, store or transmit any information about you.

There is no server belonging to this project, no account, no analytics, no telemetry, no advertising and no remote code.

All data you create (dials, folders, to-dos, notes, weather cities, wallpaper choices and settings) is stored locally in your own browser.

With sync turned off, nothing leaves your browser except when you export a backup file yourself (written to your computer, not uploaded).

With optional sync turned on, only AES-256-GCM end-to-end encrypted bytes leave your browser, to a destination you choose and control:

- **Route 1 (sync file, default):** written to a file inside a folder you already have (for example Google Drive, OneDrive or Dropbox). On Firefox, this is a manual export and import of the same encrypted file.
- **Route 2 (WebDAV, optional extra):** uploaded to your own WebDAV server (for example Koofr or Nextcloud) after you grant site permission for that exact origin only. Your WebDAV app password is stored locally in your browser only and is never placed inside the encrypted sync file.

Wallpapers sync up to 1.5 MB (solid colours, gradients, presets and uploaded images up to 1.5 MB, encrypted inside the same sync envelope); larger uploaded images stay local on your device.

Optional bookmarks sync is off by default. If you explicitly turn on **Also sync bookmarks** in Settings, the extension requests the existing optional `bookmarks` permission only then and includes your browser bookmarks (folders, titles, `http`/`https` URLs, order and deletions) inside the same AES-256-GCM encrypted sync envelope sent only to your chosen folder or WebDAV server. Turning it off stops both directions and deletes nothing. The developer never receives your bookmarks or any other data.

The extension makes network requests only in these cases, each started by your own action (a fresh install makes zero network requests on first open because starter dials use local letter tiles):

1. Weather lookups to Open-Meteo (`geocoding-api.open-meteo.com` and `api.open-meteo.com`) after you add a city to the Weather panel.
2. Favicon and apple-touch-icon image loads from the origin of a site you added as a dial in site icon mode, to show its icon (with fallback to Chromium's local favicon cache on Chromium).
3. Icon image downloads from links contained in a backup file you chose to import (when you leave the icon download option enabled), or when you click Refresh icons.
4. Optional WebDAV sync requests to the single server URL you configure, only after you enable Route 2 and grant origin permission.

No other hosts are contacted. Browsing history and top-site data is never transmitted; those panels read the browser's own local APIs only. Browser bookmarks stay strictly local unless you explicitly enable optional encrypted bookmarks sync (off by default), in which case only encrypted bytes go to your own sync folder or WebDAV server.

Questions or reports: please open an issue at the project's GitHub repository.

Last updated: 26 December 2026.
