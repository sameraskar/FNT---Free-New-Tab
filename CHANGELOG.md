# Changelog

All notable changes to Free New Tab are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.3.0] - 2026-12-26

This release brings browsers fully in step when syncing: a first-sync Merge or Replace choice (defaulting to Replace on untouched starter installs), wallpaper sync up to 1.5 MB, and optional encrypted bookmarks sync.

### Added

- First-sync choice dialog on initial connection to an existing sync file or WebDAV envelope when both sides have content: Merge (default, keeps both) or Replace this browser with the synced copy (with a confirmation step naming local removal counts and an Undo toast that restores the pre-replace local copy). Fresh installs with only untouched starter dials default to Replace; subsequent syncs merge automatically with no dialog.
- Wallpaper sync: solid colours, gradients, bundled presets, average colour, blur and dark mask sync as normal settings, and uploaded wallpaper images up to 1.5 MB sync inside the encrypted envelope and paint on the receiving browser. Uploaded images larger than 1.5 MB stay local with a plain note in Settings without failing sync. Old 1.2.0 envelopes without wallpaper sync still decrypt and merge cleanly.
- Optional bookmarks sync (off by default): Settings toggle "Also sync bookmarks" requests only the existing optional `bookmarks` permission when turned on and syncs bookmark folders, titles, `http`/`https` URLs, order, per-item ids, `updatedAt` and tombstones inside the same AES-256-GCM encrypted envelope. First enable uses the same Merge (default) or Replace choice, browser writes are idempotent via a local synced-id to browser-id map (zero duplicates on repeat sync), deletions propagate only when enabled on both browsers, turning the toggle off stops both directions and deletes nothing, trees over 20,000 items are refused with a plain error, and old 1.2.0 envelopes without bookmarks still merge cleanly.

## [1.2.0] - 2026-12-23

This release adds optional end-to-end encrypted sync (sync file default route and optional WebDAV extra), a new extension icon, hover glow fixes with a live colour picker, and focus mode polish.

### Added

- Transport-independent encrypted sync engine using AES-256-GCM, PBKDF2-SHA256 (600,000 iterations), per-envelope random salt and IV, associated data binding format version and generation, and replay rejection.
- Passphrase creation dialog that explains in plain language that passphrases cannot be recovered, requires typing twice with a minimum length and strength hint, gates Create on an explicit saved checkbox, offers a Download recovery note button (passphrase omitted unless ticked), and keeps Remember on this device unticked by default.
- Canonical sync payload with icons deduplicated by content hash and local wallpapers excluded.
- Three-way per-entity merge with `id`, `updatedAt`, tombstones, base-aware weather city deletion sync, LIS-reconciled order keys on reorder (including Firefox manual export), merge report dialog (added, updated, deleted, conflicts kept local/remote), and undo (both toast and inline inside Settings sync status) that expires on the next local change or sync, bumps restored item timestamps so undone remote deletions propagate cleanly, and asks for confirmation warning that undoing also reverts other synced browsers on the next sync.
- Route 1 (default): sync through a folder you already have (Google Drive, OneDrive or Dropbox) using the File System Access API on Chromium with IndexedDB handle persistence, reconnect button after restart (unlocking against the existing envelope), atomic writes, shared debounced auto-sync (no timer when sync is off), cross-tab key refresh and Web Locks coordination where supported (always releasing the lock cleanly when contended), vaultSalt mismatch write refusal, no-op write skipping, and ancestry-verified concurrent merge across single-step, multi-step, and asymmetric offline divergence (falling back to safe null-base merge whenever a shared ancestor cannot be proven, and never fast-forwarding over diverged local state). Firefox uses an honest manual export/import flow with the same merge engine, order-key reconciliation, mutex, and report.
- Route 2 (optional extra): WebDAV sync with provider presets (Koofr preselected with prefilled URL and numbered setup steps, Nextcloud, and Other WebDAV), local-only app password storage (never echoed into the DOM value attribute), server probe before marking enabled, passphrase setup before saving WebDAV enabled (cancelling leaves it disabled with an inline note), abort timeouts covering response body reads, ETag/`If-Match` conditional PUT with generation fallback, mirror ETag refresh on 412 and clearing stale ETags on `204` PUT responses without an `ETag` header, clear errors for 401/403, URL, TLS, timeout and CORS issues, and dual-route primary-merge plus secondary-mirror backup mode that surfaces mirror re-encryption failures clearly.
- Change passphrase reloads post-sync ETag/generation before re-encrypting and rolls back to the post-sync state and actual unlocking key if re-encryption fails. When locked with an existing sync target or stored passphrase, Settings offers `Unlock passphrase` (verifying typed passphrases against a non-secret key verifier when remembered, or requiring repeat-passphrase confirmation with optional existing sync file verification when Remember on this device is off so no offline verifier is stored in `storage.local`), never opens Create passphrase when another route already exists, and never silently switches the primary route.
- Hover glow colour picker with live preview and reset to default in Settings, validated as a hex colour.
- New extension icon exported at 16, 32, 48 and 128 px with transparent corners from `assets/icon-source.png`, plus regenerated store assets in `store-assets/`.

### Fixed

- Hover glow no longer fills the transparent rounded-square tile outline. The glow now sits strictly under the icon artwork in both icon-only and boxed modes.
- Focus mode keeps the search bar and dial grid in their exact normal positions and hides the Add dial tile while active.

### Permissions

- Added `optional_host_permissions: ["https://*/*", "http://*/*"]` in both Chromium and Firefox manifests. No host permission is requested at install; permission is requested for the exact origin only when the user enables Route 2 (WebDAV).

## [1.1.0] - 2026-12-22

This release delivers stages 0 to 4: local diagnostics, schema migration and data hardening, faster startup with lazy-loaded panels, new bookmark and dial importers with preview, skippable fresh-install onboarding, and daily-driver features with zero new permissions and no new network calls.

### Added

- Local performance marks (page start, snapshot paint, authoritative document ready, first icon render, wallpaper ready) keeping the last 10 cold and 10 warm timings in local storage when `fntDebug` is enabled.
- Settings action Copy diagnostics that copies a scrubbed text block (version, browser family, counts, snapshot byte size, and recent local timings) with no URLs, titles, or personal data.
- Schema version 2 with a deterministic migration runner and pre-migration backup. Failed migrations leave the original stored document untouched and open recovery.
- `updatedAt` timestamps on dials, folders, notes, and to-dos, plus deletion tombstones retained in the document, capped and pruned by age, never rendered, and stripped from boot snapshots.
- Enforced icon size cap on custom uploads and imported icons so unbounded base64 data is never stored.
- Average wallpaper colour stored in settings and painted synchronously before IndexedDB blobs load.
- Keyboard-accessible delete undo toast for dials, folders (both keep-dials and delete-dials modes), notes, and to-dos.
- Importers with strict http and https URL allowlist, file size cap, prototype pollution guard, duplicate skipping by URL, merge or replace choice, and preview before commit: Netscape bookmarks HTML, Bonjourr JSON, generic CSV, and generic JSON dial list. Legacy Infinity format variants with flat site lists, `url` fields, and folder `children` are also supported.
- Skippable 3-step onboarding card for fresh installs only (import source, layout basics, search engine and wallpaper). Existing 1.0.8 upgraders never see it.
- OS theme following with manual Dark and Light override, and `prefers-reduced-motion` respected across animations.
- Focus mode toggle (header button and F shortcut, persisted) that hides panels and chrome while leaving search and dials.
- To-do due dates with sorting (manual, due date, newest first), drag reorder, completed collapse, week-start setting (Monday or Sunday), and non-colour overdue text badge.
- Keyboard navigation across dials with arrow keys, Enter to launch, `/` to focus search, quick search engine switching by prefix and space or Tab while typing in search, guarded so shortcuts never fire while typing in inputs, notes, dialogs, overlays, or open panels.
- Live preview for wallpaper blur and dark mask sliders, plus local wallpaper rotation across stored uploaded wallpapers on a user-chosen interval (off by default).
- Plain JSON export warning clearly labeled beside encrypted export, and a quiet backup-age nudge inside Settings only.
- File-only dial collections: export selected dials or a folder as validated JSON, and import a collection file through the sanitizer as a new folder.

### Changed

- Panel modules (bookmarks, history, top sites, apps, to-dos, notes), settings, weather, and backup code lazy-load on first open rather than at boot.
- Icon images decode asynchronously, and uncached folder preview favicons defer until idle time, hover, or open.
- Solid, gradient, and preset wallpapers paint synchronously with zero IndexedDB reads.
- Settings and weather openers guard against duplicate stacked dialogs while lazy modules are loading.
- The local wallpaper rotation timer runs only when rotation is enabled with at least two stored wallpapers.

## [1.0.8] - 2026-12-18

This release works through the follow-up audit of 1.0.7. It makes saving safer when two tabs are open, makes recovery copies behave as described, and closes a batch of smaller issues in the grid, the shortcuts and the settings panel.

### Fixed

- Two tabs saving at the same moment can no longer overwrite each other silently. A save that lands on the same version as a change made elsewhere is now detected and shown as a conflict instead of being treated as saved.
- A third tab that already built on your last save no longer causes a false conflict.
- An unreadable saved page is now preserved only once per distinct copy. Opening the browser twice on the same broken data no longer fills recovery with duplicates.
- The folder overlay menu now matches the rest of the page's menus and is positioned above the overlay.
- Escape in the folder overlay and the side panels now ignores the key while a dialog is on top, so Escape always closes just one dialog.
- Restoring a backup while saving is paused now works, and saving resumes from the restored page. The paused notice disappears once the restore succeeds.
- Keyboard shortcuts such as / and N now wait while a dialog or the folder overlay is open.
- A context menu opened from the keyboard is anchored to the focused tile instead of the corner of the page.
- Dragging a dial above a folder now shows the same placement it will actually get, and a folder cannot be dropped above the main dials.
- The dial editor no longer repeats a save error that the page already showed.
- The load-failed banner now sits above the narrow bottom rail instead of covering it.
- The colour picker preview goes back to the saved colour when you cancel or leave the field without picking one.
- Dials inside a folder preview now show their uploaded or imported icon, and use remembered favicon hints.
- The privacy text in the README now states that Firefox has no favicon cache step and skips it.

### Changed

- Icon thumbnail conversion remembers dials whose icon failed once, so a broken icon is not retried on every new tab until its icon changes.
- The page now keeps a single database connection for stored images instead of opening a new one for each read.

## [1.0.7] - 2026-12-14

This release works through the backlog from a full code audit. Most of it is about keeping your data safe when several tabs are open, and about dials inside folders finally behaving like the rest of the grid. Nothing changes about how your page looks.

### Fixed

- Restoring a backup or resetting the page can no longer be undone by another tab you have open. Both now move the saved page on to a new version, so other tabs notice the change instead of quietly writing their older copy back over it.
- Export always works, including while saving is failing or paused. Before, it refused to run in exactly the situation where you would reach for it.
- Recovery copies are kept once per incident rather than piling up, and the recovery screen now describes the copies that actually exist. Start fresh also waits until a copy of your data is safely stored before it clears anything.
- Saving stays paused until your saved page has loaded, so an edit made too early can no longer replace newer data with an older copy.
- Search engines inside an imported backup are validated the same way as everything else in the file, so a tampered file cannot slip in an engine with an unsafe address.
- Dials inside a folder can now be edited, deleted and moved back out to the main grid. Deleting a dial asks for confirmation first, wherever it sits.
- Escape closes one dialog at a time instead of closing several at once.
- Firefox is detected correctly again, so its favicon handling and the Apps panel work as intended.
- The privacy text now matches exactly what the extension contacts, with nothing claimed that does not happen.
- Import files larger than 8 MB are refused with a clear message instead of being read.
- Weather requests now time out instead of leaving the panel waiting.

### Changed

- The top sites permission is optional. It is asked for only when you open the top sites panel, not when the extension is installed.
- Faster new tabs: the startup snapshot is written less often, the to-do badge updates only when your to-dos actually change, and the colour picker saves once when you settle on a colour instead of repeatedly while you drag.

## [1.0.6] - 2026-12-11

This release is about not losing data that is already saved. Nothing new was added to the page.

### Fixed

- If your saved page cannot be read, the page no longer starts over with an empty grid. Before, an unreadable saved page was treated as "nothing saved", and the next change wrote a blank page over it. Now nothing is overwritten: a copy of the saved data is kept first, and a recovery screen explains what happened and offers three choices: download the saved data as a file, try loading it again, or start fresh with a second confirmation and the kept copy left in place.
- Changes are paused while the saved page cannot be loaded. The page will not save anything over data it could not read, and a message says so instead of silently dropping your edit.
- If reading storage fails for a temporary reason, a bar at the bottom says so and offers a Try again button. Retrying picks up the real saved page, with all of its dial icons, and saving works again.
- Importing a backup file is now strict about what it accepts. A file that has been tampered with or corrupted can no longer add a javascript: or file: address as a dial, pull in a remotely hosted icon, or set an unsafe colour. Each removed or replaced item is counted in the import report, and a clean file reports that nothing was removed.
- The import report no longer claims a fixed "expected" number of dials from a sample test file. It shows how many dials and folders were in the file and how many were actually imported, which is honest for every file.
- An encrypted backup is now decrypted with the number of password rounds recorded in the file, instead of always assuming the default. Backups made with a different setting still open with the right passphrase.
- Closing a dialog with Escape, its close button or a click on the dimmed background now always cleans up after itself. The keyboard listener is removed, focus returns to where it was once, and the dialog's close handler runs at most once.

## [1.0.5] - 2026-12-06

### Fixed

- Cold start: all dial icons now appear immediately, including the largest ones. The startup snapshot keeps a small thumbnail of every dial icon, so dials whose full icon does not fit in the snapshot no longer show a letter tile for a few seconds while storage loads. Existing profiles get their thumbnails once, automatically, on the first load after updating.

## [1.0.4] - 2026-12-05

### Fixed

- A legacy backup import that could not download any icons no longer tells you your edit "conflicted" when nothing actually conflicted; the import report just shows the icons failed, with no false conflict message.
- Dial titles are no longer shown with an underline under the text.
- Dial titles (and the header's device label) stay readable over a bright patch of a photo wallpaper.
- The header and the side rail's icon buttons now share one shape, instead of a circle in one place and a rounded square in the other.
- The keyboard focus ring on a round button now follows that button's own round shape, instead of a slightly squared-off outline.
- Settings now notes that the Icon size slider works the same way for both dial styles.
- A large icon size chosen on a bigger screen no longer crowds the grid on a narrow phone screen.

## [1.0.3] - 2026-12-05

### Fixed

- Data safety: changes made in another open tab are no longer overwritten. Each tab now checks for a newer saved version before writing, reconciles its own change on top of it, and tells you if an edit genuinely conflicted and could not be applied.
- Imported icons are now stored as small thumbnails instead of at full downloaded size, so importing a legacy backup can no longer bloat storage close to its limit. A typical 44-icon import now stores roughly 85% less data.
- Storage errors (for example, storage running full) are now shown as a message you can read and dismiss, instead of failing silently and losing your change. The page keeps working from its last saved state.
- A legacy import's icon download no longer discards an edit made while it was still in progress.

## [1.0.2] - 2026-12-03

### Fixed

- Icons that exist in storage no longer fall back to letter tiles after restarting the browser or opening a new tab.
- The search engine dropdown list in Settings is readable again in the dark theme instead of showing near-invisible entries.

## [1.0.1] - 2026-12-03

### Changed

- Faster startup: the real dial grid paints immediately from a local snapshot of the last known state, with no loading message and no await on extension storage before the first paint. The authoritative document then loads and is reconciled in place.
- Naming cleanup across the codebase and documentation: the backup importer, its tests, fixture and docs now use neutral names, and user-facing text describes importing a backup exported from another new tab page.

## [1.0.0] - 2026-12-03

First public release.

### Added

- Local-first new tab page with a centred search box, 11 bundled search engines, an engine switcher and custom engine templates.
- Speed dial grid with add, edit, delete, live-reflow drag and drop reordering, right-click menu and letter-tile icon fallback.
- Folders with mini previews, overlay panels, rename, reorder and a choice of what happens to their dials on delete.
- Icon-only and boxed dial styles, hover glow, adjustable icon size, spacing and labels.
- Original bundled wallpapers, gradients, solid colours, local uploads, blur, dark mask, daily change and random selection.
- Right rail with bookmarks, history, top sites, apps and extensions, to-dos with a badge count, notes and weather.
- Sidebar visibility setting with always visible, auto-hide and hidden modes.
- Weather through Open-Meteo with multiple saved cities, a five-day forecast, Celsius or Fahrenheit and 30 minute caching.
- Backup export and import in the extension's own format, including optional AES-GCM encrypted export.
- Importer for backups exported from another new tab page, with merge or replace, a count report, and optional one-time download of the backup's dial icons.
- Chromium and Firefox builds from one TypeScript codebase, with honest Firefox limits for the management API and favicon service.
