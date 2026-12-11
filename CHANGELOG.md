# Changelog

All notable changes to Free New Tab are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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
