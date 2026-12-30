# Privacy Policy for Free New Tab

Free New Tab does not collect, sell, or transmit personal data. The developer never receives your browsing data, bookmarks, notes, dials, or settings.

There is no account, backend server, analytics, telemetry, advertising, or remote code.

All data you create (dials, folders, to-dos, notes, weather cities, wallpapers, and settings) stays stored locally in your browser.

With sync off, nothing leaves your browser unless you export a backup file to your own disk.

With optional sync on, only AES-256-GCM end-to-end encrypted bytes leave your browser to a destination you choose and control:

- **Synced folder (default):** written to a file inside a folder you already have (for example Google Drive, OneDrive, or Dropbox). On Firefox, this uses manual file export and import of the same encrypted file.
- **WebDAV server (optional):** uploaded to your own WebDAV server (for example Koofr or Nextcloud) after you grant site permission for that single origin. Your WebDAV app password stays in local browser storage and is never written into the encrypted sync file.

Wallpapers sync up to 1.5 MB (solid colours, gradients, bundled presets, and uploaded images up to 1.5 MB, encrypted inside the same sync file); larger uploaded images stay local on your device.

Optional bookmarks sync is off by default. If you turn on **Also sync bookmarks** in Settings, the extension requests the existing optional `bookmarks` permission only then and includes your browser bookmarks (folders, titles, `http`/`https` URLs, order, and deletions) inside the same AES-256-GCM encrypted sync file sent only to your chosen folder or WebDAV server. Turning it off stops both directions and deletes nothing.

The extension makes network requests only after your own action. A fresh install makes zero network requests on first open because starter dials use local letter tiles.

1. **Weather (Open-Meteo):** requests to `geocoding-api.open-meteo.com` and `api.open-meteo.com` only after you search for or add a city in the Weather panel. Results are cached locally for 30 minutes with no geolocation request.
2. **Site favicons:** for dials you add in site icon mode, image loads from that dial's own origin (`/favicon.ico` and apple-touch-icon paths), falling back to Chromium's local favicon cache on Chromium.
3. **Backup icon downloads:** when you import a legacy backup with icon download ticked, or click **Refresh icons**, image fetches for icon URLs in that backup or your dials, stored locally.
4. **Optional WebDAV sync:** requests to the single WebDAV URL you configure, only after you enable WebDAV sync and grant origin permission.

No other hosts are contacted. History and top sites are read locally through optional browser APIs and never transmitted. Browser bookmarks stay local unless you explicitly enable optional encrypted bookmarks sync.

Questions or bug reports: open an issue on the [GitHub repository](https://github.com/sameraskar/FNT---Free-New-Tab/issues).

Last updated: 30 December 2026.
