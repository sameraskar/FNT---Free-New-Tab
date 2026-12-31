# Changelog

All notable changes to Free New Tab are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.3.0] - 2026-12-30

### Added

- First-sync choice when connecting to an existing sync file or WebDAV server with content on both sides: Merge (default, keeps both) or Replace this browser with the synced copy, including removal counts, confirmation, and Undo. Fresh installs with only starter dials default to Replace; subsequent syncs merge automatically.
- Wallpaper sync across browsers: solid colours, gradients, presets, blur, tint, and uploaded images up to 1.5 MB sync inside the encrypted sync file. Larger uploaded images stay local with a clear note in Settings.
- Optional encrypted bookmarks sync (off by default): turning on **Also sync bookmarks** requests the existing optional `bookmarks` permission only then and syncs bookmark folders, titles, `http`/`https` URLs, order, and deletions inside the same AES-256-GCM encrypted sync file without creating duplicates. Turning it off stops sync immediately and deletes nothing.
- Rows slider in Settings > Grid so page density can be adjusted directly alongside Columns and Row gap.
- Resting icon shadow toggle in Settings > Appearance (default on), tuned separately for dark and light themes and layered cleanly with hover glow.

### Changed

- Refreshed the interface with a unified ocean-teal accent palette matched to the app icon, cleaner top chrome, varied dark and light bundled wallpapers, tabbed Settings, a compact welcome bar for fresh installs, Weather inside the side drawer, and inline Notes editing.
- Search engine bang switching now requires a leading `!` (for example `!ddg query`) so ordinary search phrases never switch engines accidentally, and `Tab` moves focus normally (`Alt+ArrowDown`/`Alt+ArrowUp` cycles engines).
- Improved light-mode contrast and legibility across letter tiles, labels, and controls.

### Fixed

- Added self-contained background script loading in both Chromium and Firefox manifests so toolbar clicks and the to-do badge register cleanly without module-loading errors.
- Raised Firefox `strict_min_version` to `140.0` to match declared `optional_host_permissions` and `data_collection_permissions`.
- Hardened passphrase changes to re-encrypt the remote target before persisting the new key locally, fail closed on missing/empty remote files when a prior envelope hash exists, always verify the remote hash regardless of ETag, and preserve remote bookmarks when bookmarks sync is turned off.
- Hardened first-sync Replace Undo so newly connected routes pause even when only bookmarks differed, mid-Undo bookmark errors pause the route and keep Undo retryable, and partial-failure Undo toasts stay visible without being overwritten.
- Prevented silent settings or wallpaper overwrites under unproven ancestry (including older envelopes without `ancestorHashes`), fixed tombstone sorting before the 500-item cap, preserved deleted weather cities and custom engines across unrelated offline edits, and avoided bumping `updatedAt` on shifted siblings during reorders.
- Fixed bookmark toggle-off/on reconciliation (no mass tombstones or duplicate renamed bookmarks), nested folder matching on first Merge, Firefox separator slot preservation, and secondary mirror isolation during primary read failures and reconnects.
- Fixed Firefox key-epoch and `storage.session` quota fallbacks, wallpaper blob install failure safety across follow-up edits, outbound generation checkpointing on post-write errors, and 16 MB streaming bounds on WebDAV GET and file pickers.
- Restored 32 MB backup and legacy backup imports, switched `validateDoc` ID deduplication to linear time, enforced the 32 KB icon cap on inbound sync payloads, clamped extreme future timestamps (including `doc.updatedAt`), dropped blank weather-city and custom-engine names, hardened icon-download SSRF checks (including benchmarking and 6to4 ranges), filtered plain-HTTP legacy icon links, surfaced pre-migration backups in Settings, and purged corrupt boot snapshots with render-failure fallback.
- Hardened `DocStore.replace` against unreadable storage, prevented cross-tab clears from being resurrected by in-flight saves or replaces or rewritten as default snapshots, retried load-notice preservation until it succeeds, recorded tombstones on legacy Replace imports, routed weather city removal through `recordTombstone`, and prevented duplicate storage/conflict modals.
- Fixed focus-trap handling of closed `<details>` elements and roving tabindex tabs, single-layer Escape ordering (including folder overlays above rail panels), async panel overwrite races, inline Notes flush on close and autosave after failed delete, mobile bottom-rail summon overlap, mobile folder-sheet header wrapping, auto-hide rail Tab order and detached-rail timer cleanup, To-dos Hide/Show completed toggle focus restoration, dark-theme light-wallpaper control and page-dot pill contrast, hidden auto-hide rail shadow bleed, `quiet-dusk` horizon blending, narrow to-do row text space, and fresh-install welcome bar timing.
- Fixed bookmark deletion propagation, kept remotely deleted folders holding bookmarklets local without resurrecting them empty, broadcast key-epoch quota failures and surfaced an explicit warning when clearing the sync key in Firefox, fixed WebDAV host permission patterns for custom ports, app-password scoping per origin, local-only focus/history/apps polish, Fahrenheit wind speeds (`mph`), impossible due-date validation, and monochrome favicon detection.

## [1.2.0] - 2026-12-23

### Added

- Optional end-to-end encrypted sync using AES-256-GCM (PBKDF2-SHA256 with 600,000 iterations, random per-envelope salt and IV, and replay protection).
- Passphrase setup with double-entry confirmation, strength hint, explicit saved acknowledgement, optional recovery note download, and per-session unlock by default.
- Three-way per-entity merge across dials, folders, to-dos, notes, weather cities, and settings, with a merge report dialog and Undo support.
- Synced folder mode (File System Access API on Chromium with reconnect after browser restart; manual export and import on Firefox).
- Optional WebDAV sync with Koofr, Nextcloud, and generic WebDAV presets, local-only app password storage, conditional upload safety, clear error messages, and dual-route primary plus backup mirroring.
- Custom in-page colour picker popup with live preview, OK, and Cancel for solid wallpapers and hover glow colour.
- New app icon exported at 16, 32, 48, and 128 px with transparent corners from `assets/icon-source.png`.

### Fixed

- Hover glow now sits smoothly under the icon artwork without illuminating a tile outline or blinking on hover.
- Focus mode keeps the search bar and dial grid stationary and hides the Add dial tile while active.

### Permissions

- Added `optional_host_permissions: ["https://*/*", "http://*/*"]` in both Chromium and Firefox manifests, requested only for the single origin you enter when enabling WebDAV sync.

## [1.1.0] - 2026-12-22

### Added

- Local startup diagnostics (`Copy diagnostics` in Settings) containing only version, browser family, item counts, snapshot size, and optional local timings with zero URLs or personal data.
- Schema version 2 migration runner with pre-migration backup copies and deletion tombstones.
- Icon size caps on custom uploads and imported icons, plus average wallpaper colour stored for instant first paint.
- Keyboard-accessible Undo toast when deleting dials, folders, notes, or to-dos.
- Importers with strict `http`/`https` validation, size limits, duplicate skipping, and preview before saving: Netscape bookmarks HTML, Bonjourr JSON, CSV, and JSON dial lists, alongside expanded Infinity backup support.
- Dismissible first-run setup for fresh installs only.
- System, Dark, and Light theme options, `prefers-reduced-motion` support, and Focus mode (`F`).
- To-do due dates with sorting, drag reorder, completed collapse, week-start choice, and text overdue badges.
- Keyboard navigation across dials with arrow keys, `/` to focus search, and dial collection JSON export/import.
- Live wallpaper blur and tint sliders, local rotation across uploaded wallpapers, plain JSON export warning, and a quiet backup-age reminder in Settings.

### Changed

- Panels, Settings, Weather, and backup code lazy-load on first open rather than at boot.
- Icons decode asynchronously, uncached folder previews defer until idle or hover, and solid, gradient, and preset wallpapers paint immediately without hitting IndexedDB.

## [1.0.8] - 2026-12-18

### Fixed

- Improved multi-tab conflict detection so simultaneous saves never overwrite each other silently and a third tab building on your save does not raise a false conflict.
- Deduplicated recovery copies so reopening on unreadable data does not fill storage with duplicates.
- Fixed Escape handling across stacked dialogs, folder overlays, and side panels so one press closes only the top layer.
- Allowed backup restores while saves are paused and resumed saving cleanly afterwards.
- Anchored keyboard-opened context menus to the focused tile, fixed drag placement above folders, and improved folder preview icons.

### Changed

- Skipped retrying icons whose thumbnail generation failed once until the icon changes, and reused one IndexedDB connection per tab.

## [1.0.7] - 2026-12-14

### Fixed

- Prevented older open tabs from overwriting a backup restore or factory reset.
- Made backup export work even while saving is paused or failing, and required a saved recovery copy before Start fresh clears storage.
- Added full folder-dial edit, move-out, and delete support with confirmation dialogs.
- Validated imported custom search engines, fixed Firefox detection, added timeouts to Weather requests, and capped oversized import files.

### Changed

- Made the `topSites` permission optional so it is requested only when opening the Top sites panel.
- Reduced unnecessary startup snapshot writes and background to-do badge messages.

## [1.0.6] - 2026-12-11

### Fixed

- Added a read-only recovery screen when stored data cannot be read, keeping the raw copy intact for download instead of resetting to an empty page.
- Added a retry banner when storage temporarily fails to load, keeping saves paused until the real document loads.
- Hardened backup import validation against unsafe URLs, remote icon URLs, and invalid colours, reporting every item dropped for safety.
- Decrypted backups using the KDF iteration count stored in each file.

## [1.0.5] - 2026-12-06

### Fixed

- Kept small icon thumbnails in the startup snapshot so large dial icons paint immediately on cold start before full icons load.

## [1.0.4] - 2026-12-05

### Fixed

- Stopped showing a false conflict dialog when all legacy icon downloads fail.
- Removed link underlines from dial titles, added text readability shadows over bright wallpapers, unified circular icon buttons and focus rings, and improved narrow-screen icon sizing.

## [1.0.3] - 2026-12-05

### Fixed

- Added cross-tab save reconciliation so edits from other open tabs are preserved.
- Resized imported icons into compact thumbnails to keep local storage well within quota.
- Surfaced storage write errors in a dismissible dialog instead of failing silently.

## [1.0.2] - 2026-12-03

### Fixed

- Fixed stored dial icons reverting to letter tiles after restarting the browser.
- Fixed dark-mode contrast in the Settings search engine dropdown.

## [1.0.1] - 2026-12-03

### Changed

- Painted the initial grid immediately from a local startup snapshot before extension storage loads, then reconciled in place.

## [1.0.0] - 2026-12-03

First public release.

### Added

- Local new tab page with speed dials, folders, drag-and-drop live reflow, search with 11 bundled engines and custom templates, bundled wallpapers and local uploads, side rail panels (bookmarks, history, top sites, apps, to-dos, notes, weather), and plain or encrypted backup import/export for Chromium and Firefox.
