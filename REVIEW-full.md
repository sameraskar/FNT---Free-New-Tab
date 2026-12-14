# Free New Tab 1.0.6: full codebase audit

Scope: the working tree at `E:\Workspace\freenewtab`, version 1.0.6 per `package.json`. Review only. No project file was edited, created, deleted or formatted except this report. Nothing was committed or pushed.

## Method and limits

- I read every file under `src/` (24 TypeScript files plus `styles.css` and `newtab.html`), the manifest generator `scripts/build-lib.mjs`, both workflows, `package.json`, `.gitignore`, `README.md`, `PRIVACY.md`, `STORE-LISTING.md`, `CHANGELOG.md`, and the 1.0.6 test files (`hardening.test.mjs`, `dialog.test.mjs`, `boot-icons.test.mjs`) plus the parts of older test files relevant to each finding.
- I have no shell in this session. I could not run `npm test`, `npm run typecheck` or a build, and I did not try to install anything. **Every test result in this report is "Not verified".** The only code I executed was a read-only directory listing on the device.
- **PROVEN** means I read the code path end to end and the defect follows from the code as written. **SUSPECTED** means it depends on browser runtime behaviour, quotas or timing I could not observe, or on a pattern match.
- No sync design document exists in the repository. Section 8 audits against the summary in the task.
- Settled points were not relitigated: the `.infinity` accept string, the jsdom userAgent check in `wallpaper.ts`, and the 30 ms skeleton test floor.

---

## 1. Overall verdict

The codebase is well above average for a solo store extension: one validated document, a storage boundary that is deliberately strict, a tested boot sequence, honest error surfaces added in 1.0.3 to 1.0.6, and no remote code or broad host access. It is not yet safe enough for real users at scale, because several data-loss paths remain, and two of them are reachable in ordinary use. **The single biggest risk today is `DocStore.replace()` deriving the new revision from the incoming document instead of from storage** (`src/data/store.ts:438`). Restoring a backup or resetting in one tab gives the stored document a low revision; every other open new tab then ignores the change (its listener drops "older" revisions) and silently writes its stale copy back on its next save, undoing the restore. For a new tab page, having several tabs open is the normal state, not an edge case. The second most serious problem is that Export, the user's escape hatch, aborts whenever a save fails or saves are paused, which is exactly when the user needs it.

| Area | Grade | One-line reason |
|---|---|---|
| Data integrity | C | 1.0.6 fixes hold for the cases they target; revision regression, export abort and recovery-copy gaps remain |
| Reliability under failure | C+ | Failures are now visible; quota and second-incident handling are not |
| Security and permissions | B+ | Minimal permissions, no injection sinks, default CSP; one import validation gap and inaccurate privacy copy |
| Performance and cold start | B- | Snapshot paint is sound; every tab rewrites a large snapshot and every save wakes the service worker |
| UX correctness | C+ | Dials inside folders cannot be edited, deleted or moved out; Escape closes stacked dialogs together |
| Cross-browser and store readiness | B- | Firefox detection is likely wrong; listing and in-app claims do not match code |
| Sync readiness | D | Icons inline, revision is not monotonic, no tombstones, positions renumbered, deviceId travels with backups |
| Tests | B- | Good coverage of the fixed bugs; none of the defects below has a test |

---

## 2. Bugs

Severity reflects user impact. Line numbers are from the current working tree.

### B1. Restore or Reset in one tab is silently undone by any other open tab. High. PROVEN

- **Where:** `src/data/store.ts:438` (`performReplace`: `next.revision += 1` on the incoming document), `src/data/store.ts:320-323` (external listener ignores `incoming.revision <= this.doc.revision`), `src/data/store.ts:353-364` (reconcile only when `stored.revision > baselineRevision`). Callers: `src/ui/settings.ts:555` (restore own backup), `src/ui/settings.ts:458` via `store.reset()` (`createDefaultDoc()` has revision 1).
- **Trigger:** two new tabs open (A and B). Stored revision is 200. In A, restore a backup whose embedded revision is 5, or press Reset. Storage now holds revision 6 (or 2).
- **What happens:** B receives the change event, sees 6 <= 200 and ignores it, so B keeps showing the old dials. On B's next edit of any kind, `performSave` reads stored revision 6, which is not greater than B's baseline 200, so B writes its full stale document at revision 201. The restore or reset is gone with no message. A then adopts 201 and shows the old data too.
- **Fix:** in `performReplace`, set `next.revision = Math.max(this.doc.revision, storedRevision, doc.revision) + 1`, reading the stored revision first. Same for `reset`.

### B2. Export is aborted whenever saving fails or is paused. High. PROVEN

- **Where:** `src/ui/settings.ts:519`: `await ctx.mutate((d) => { d.settings.lastExportAt = exportedAt; })` runs before `downloadText(...)`. `mutate` rethrows every error (`src/app.ts:48-62`).
- **Trigger:** storage is full (every save throws `StorageWriteError`), or the authoritative read failed and saves are blocked (`SaveBlockedError`), or the recovery screen is showing.
- **What happens:** the error dialog or toast appears, the promise rejects, and no file is downloaded. The user cannot take a backup in precisely the situations where a backup matters most. The click handler uses `void runExport(...)`, so the rejection is also unhandled.
- **Fix:** download first, then record `lastExportAt` in a `try/catch` that ignores failure.

### B3. The recovery copy can be missing while the screen says it exists, and Start fresh then deletes the only copy. High. PROVEN (code path), trigger frequency SUSPECTED

- **Where:** `src/app.ts:333-337` (preserve failure is only written to `bootLog`), `src/data/store.ts:172` (a second incident returns early and keeps the first copy), `src/ui/recovery.ts:30` (unconditional "A copy of the saved data was kept"), `src/app.ts:393-401` (`startFresh` clears the document key and the boot snapshot).
- **Triggers:**
  1. The unreadable document is large and `chrome.storage.local` is near its quota (SUSPECTED 10 MB on current Chromium without `unlimitedStorage`). Writing a second full copy under `doc.v1.unreadable` fails with a quota error. The failure is swallowed.
  2. The profile already has a recovery record from an earlier incident. A new unreadable document is not preserved, because the first copy wins.
- **What happens:** the recovery screen still claims a copy was kept. "Download the saved data" downloads nothing or the older incident's data. "Start fresh" then removes the only copy of the current data and also deletes the localStorage snapshot, which was the last readable copy of the user's grid.
- **Fix:** pass the preserve outcome to `showRecoveryScreen`, key recovery records by timestamp (or keep first and latest), refuse Start fresh until a copy is confirmed present or the user has downloaded, and offer the boot snapshot as a second download before clearing it.

### B4. Saves are not blocked before the authoritative document loads, and one caller bypasses the boot gate. Medium. PROVEN (code path), needs slow storage

- **Where:** `src/app.ts:273` (`pickWallpaper` calls `store.save` directly, not `mutate`, so `bootGate` does not hold it). `DocStore` starts unblocked (`src/data/store.ts:266`). The Settings gear is live from `buildShell()` before the load finishes.
- **Trigger:** slow disk, cold start, user opens Settings and uploads a wallpaper before the authoritative read resolves.
- **What happens:** `performSave` mutates the in-memory snapshot document, whose largest full icons were deliberately trimmed by `fitToBudget`. The stored revision equals the snapshot revision, so no reconcile happens, and the trimmed document is written. Full icons are permanently downgraded to thumbnails or letters. This is the exact failure the `SaveBlockedError` comment says must not happen.
- **Fix:** construct `DocStore` blocked and call `allowSaves()` only after `adopt` or the authoritative `render`. Route `pickWallpaper` through `mutate`.

### B5. The 1.0.6 strict validator silently rewrites stored data on the authoritative read. Medium. PROVEN (mechanism), prevalence SUSPECTED

- **Where:** `src/data/store.ts:152-162` (`readStored` runs `validateDoc` and discards `sanitized`), `src/data/doc.ts:34` (`DATA_IMAGE` requires a `;` after the MIME type).
- **Trigger:** a profile created on 1.0.0 to 1.0.5 that imported a legacy backup with an embedded icon such as `data:image/svg+xml,%3Csvg...` (no parameter), or `data:image/png;name=a%20b.png;base64,...` (`%` not allowed in the parameter part). Legacy import before 1.0.6 stored `bgImage` verbatim (`src/data/legacy.ts`, `iconData: embedded ? rawImage : undefined`).
- **What happens:** on the first 1.0.6 load the icon is dropped in memory, the dial paints a letter, and the next save of anything persists the loss. No message, no count, no recovery copy. The same applies to any dial whose stored colour fails `sanitizeColor`.
- **Fix:** on the authoritative read, if `sanitizeCountTotal(sanitized) > 0`, preserve the raw document under the recovery key before adopting, and tell the user what was removed. Widen `DATA_IMAGE` to accept a parameterless `data:image/<type>,` payload for raster and SVG types (SVG is safe as an `<img>` source).

### B6. A dial inside a folder cannot be edited, deleted or moved out from the folder view. Medium. PROVEN

- **Where:** `src/app.ts:117-201` (folder overlay has no context menu, no edit or delete control), `src/ui/grid.ts:500-579` (the context menu listener is attached to the main `#grid` only, which renders root dials only, so the "Move out of folder" item at `src/ui/grid.ts:563` can never appear), `src/app.ts:192` (hint text says "Right-click a dial on the main grid for more actions", but folder dials are not on the main grid).
- **What happens:** once filed, a dial can only be reordered inside the folder. The only way out is deleting the whole folder with "Move dials out".
- **Fix:** attach the same dial context menu to the overlay grid, or add edit and remove buttons to overlay tiles. Remove the dead menu item if not reused.

### B7. A tampered backup can set the default search engine to any URL. Medium. PROVEN (validation gap), script execution SUSPECTED blocked

- **Where:** `src/data/doc.ts:92-103` keeps any custom engine whose `urlTemplate` contains `%s`; it never calls `validateTemplate` (`src/data/engines.ts`, https only). `searchEngineId` is accepted as any string. `src/ui/search.ts:108` navigates with `window.location.assign`.
- **Trigger:** restore an own-format backup with `customEngines: [{ id: "x", urlTemplate: "http://attacker.example/?q=%s" }]` and `searchEngineId: "x"`.
- **What happens:** every search silently goes to the attacker's host, over plain HTTP if they wish. The import report and the 1.0.6 changelog claim tampered files are neutralised; this path is not counted or reported. A `javascript:` template is accepted too; MV3's default extension CSP should block its execution (SUSPECTED, not tested).
- **Fix:** apply `validateTemplate` in `cleanSettings`, count dropped engines in `SanitizeCounts`, and reset `searchEngineId` to a built-in if it no longer resolves.

### B8. Concurrent saves in two tabs can lose one write, and the tabs then never converge. Medium. PROVEN (race), likelihood SUSPECTED low

- **Where:** `src/data/store.ts:350-399` (read, then write, no compare-and-set), `src/data/store.ts:320` (an external change arriving while `saving` is true is dropped and never re-checked).
- **Trigger:** tab A and tab B save within one storage round trip of each other.
- **What happens:** both read revision 10, both write revision 11. The second write wins and the first edit is lost. Each tab ignores the other's event (11 <= 11), so they show different documents at the same revision until a later save reconciles.
- **Fix:** after the write, re-read and compare; or remember an external event seen during `saving` and re-run reconciliation once the save completes. `chrome.storage` has no CAS, so a post-write verify is the practical option.

### B9. Firefox detection is likely always false in Firefox. Low. SUSPECTED

- **Where:** `src/platform/index.ts:24-27`: `browser.runtime && !chrome.runtime.getPlatformInfo`. Firefox also exposes the `chrome` namespace, and `runtime.getPlatformInfo` exists there.
- **What happens if true:** `faviconUrl` builds `moz-extension://.../_favicon/...` candidates that cannot load (the 1.0.3 fix does nothing), and the Apps panel shows enable and disable toggles that Firefox refuses (`src/ui/panels.ts:352`).
- **Fix:** detect by `runtime.getURL('')` scheme (`moz-extension:`) or `runtime.getBrowserInfo` presence.

### B10. A new contextmenu listener is attached to the grid on every render. Low. PROVEN

- **Where:** `src/ui/grid.ts:500`. `renderGrid` runs after every mutation and every page change; the drag handler is guarded by a WeakSet, the context menu handler is not.
- **What happens:** after N saves the grid holds N handlers. Each right-click runs all of them, each building and discarding a menu. Visible only as growing cost in a long-lived tab.

### B11. Retrying boot duplicates global listeners. Low. PROVEN

- **Where:** `src/app.ts:405-526`. Each `boot()` (Try again, Start fresh) adds another document `keydown` shortcut handler (`src/app.ts:502`), another rail and search with their own document listeners (`src/ui/panels.ts:561`, `src/ui/search.ts:92`), and another storage listener while the previous `DocStore` listener stays subscribed.
- **What happens:** after one retry, pressing `n` opens two Add dial dialogs; two stores react to every external write.

### B12. Escape closes every stacked dialog at once. Low. PROVEN

- **Where:** `src/ui/dom.ts:182` (each dialog adds its own document Escape listener, no stack, no `stopPropagation`), plus the folder overlay (`src/app.ts:200`), rail (`src/ui/panels.ts:561`) and context menu listeners.
- **What happens:** pressing Escape in "Reset everything?" also closes Settings; Escape in a folder rename dialog closes the folder overlay too.

### B13. The folder overlay title stays stale after a rename. Low. PROVEN

- **Where:** `src/app.ts:128` renders `folder.title` from the object captured when the overlay opened; `draw()` after rename reuses it.

### B14. Editing any field of a dial with an imported icon reclassifies the icon as a user upload. Low. PROVEN

- **Where:** `src/ui/grid.ts:300-301`: `target.iconSource = iconData ? 'user' : undefined; target.sourceIconUrl = undefined;` on every save of the editor.
- **What happens:** renaming a dial whose icon came from a backup removes its source link, so Refresh icons can no longer refresh it and a later legacy merge treats it as user-owned.

### B15. Restoring a backup imports the other device's deviceId. Low now, blocking for sync. PROVEN

- **Where:** `src/data/doc.ts:210` keeps `raw.deviceId`; `src/ui/settings.ts:555` replaces the whole document with it.

### B16. Storage is never reclaimed in several paths. Low. PROVEN

- Reset and restore orphan the IndexedDB wallpaper blob named by the old `imageKey`. A failed save after `putBlob` in `pickWallpaper` (`src/app.ts:267-283`) orphans the new blob. The recovery record under `doc.v1.unreadable` is never removed and has no UI to remove it, so it permanently consumes quota.

### B17. Drag preview and drop result disagree around folders. Low. PROVEN

- **Where:** `src/ui/grid.ts:477-495`. Folders always render after all root dials. Dropping a dial into a slot among folders shows a placeholder there, but `reorderRootDial` clamps the dial to the end of the dial list.

### B18. The load-failed banner repeats its own sentence. Low. PROVEN

- **Where:** `src/app.ts:357` ends with "Changes are paused so nothing overwrites it." and `src/ui/recovery.ts:80` appends "Changes are paused until your saved data loads...".

### Verification of the 1.0.6 fixes

| 1.0.6 fix | Holds for its stated case | Edge cases that break it |
|---|---|---|
| Unreadable document preserved, recovery screen | Yes. PROVEN: `loadAuthoritativeDoc` throws `UnreadableDocumentError` for a non-object, wrong `schemaVersion` or missing arrays; boot blocks saves and preserves before showing the screen. | B3 (preserve failure, second incident, Start fresh deletes snapshot), B5 (validation that succeeds but strips data is not treated as unreadable). |
| Saves blocked after a failed load | Yes for `mutate`, `save` and `replace` after the failure. PROVEN: `blockSaves` runs synchronously before any queued mutation can execute, even though `releaseBoot()` is called first (`src/app.ts:474-476`); this ordering is correct but fragile. | B4 (not blocked before the load finishes), B2 (blocking also blocks Export), U6 (Restore is blocked while paused). |
| Strict import validation | Yes for dial URLs, icon payloads and colours. PROVEN by reading `validateDoc` and `applyLegacyImport`. | B7 (custom engine templates), B15 (deviceId), no file size limit (S5). |
| Encrypted backup uses declared iterations | Yes, bounded to 10,000 to 2,000,000. PROVEN. | Header fields (`kdf`, `schemaVersion`) are not bound to the ciphertext as AES-GCM additional data; harmless today, relevant to sync (Section 8). |
| Dialog teardown runs once | Yes. PROVEN in `openDialog`. | B12 (stacked dialogs). The folder overlay does not use `openDialog` and has no focus trap or focus restore. |

---

## 3. Reliability

| ID | Severity | Finding | Status |
|---|---|---|---|
| R1 | Medium | No quota awareness. The manifest does not request `unlimitedStorage`; the whole document, inline icons, thumbnails and the recovery copy share `chrome.storage.local`. A user with a few hundred uploaded icons can reach the limit; every save then fails and, because of B2, Export fails too. There is no size indicator anywhere. | Code PROVEN, quota value SUSPECTED (10 MB on current Chromium, effectively unbounded on Firefox) |
| R2 | Medium | Every authoritative read rewrites stored meaning through `validateDoc` (B5). This is a migration with no version bump and no record. | PROVEN |
| R3 | Low | When the read in `performSave` throws, the save proceeds optimistically from memory (`src/data/store.ts:353-359`). If another tab wrote in between, its change is overwritten. Same if the stored value became unreadable mid-session, because `get()` maps unreadable to `null`. | PROVEN path, trigger SUSPECTED rare |
| R4 | Low | `openDb()` opens a new IndexedDB connection on every blob call and never closes it (`src/data/store.ts:122-143`). No `onblocked` handler. A future schema bump of the blob store would block behind these connections. In Firefox private windows IndexedDB is unavailable; `putBlob` throws and the user gets a generic "Could not use that image" toast. | PROVEN, private-window behaviour SUSPECTED |
| R5 | Low | The snapshot never drops thumbnails (`src/data/snapshot.ts:39-57`). With a very large grid it can exceed the budget after all full icons are trimmed; `setItem` then fails and the snapshot is removed, so every new tab takes the slow path, silently. | PROVEN logic, quota threshold SUSPECTED |
| R6 | Low | During boot, an external write adopted by the listener can be overwritten in memory by the older authoritative document the boot then adopts (`src/app.ts:422` subscribes before `runBootSequence` finishes). The next save reconciles correctly, so the effect is a stale display, not loss. | PROVEN |

Lifecycle behaviour:

- **Browser restart:** no special handling needed. Snapshot and document persist. PROVEN.
- **Extension update:** the snapshot is keyed by `APP_VERSION` and discarded, so the first new tab after each update has no instant paint and runs the thumbnail migration once. Correct by design. PROVEN.
- **Future schema version in storage:** becomes "unreadable" and goes to recovery. Correct for a downgrade. There is no forward path yet (no migration code exists for `schemaVersion` 2). PROVEN.
- **Corrupt value:** non-object or missing arrays go to recovery; corrupt individual fields are silently repaired or dropped (B5). PROVEN.
- **Storage full:** saves fail visibly (good); export also fails (B2); preserving an unreadable document can fail silently (B3). PROVEN.
- **Browser profile sync:** `chrome.storage.local` and page `localStorage` are not synced by Chrome, Edge or Firefox, so a second device starts with the four starter dials. Nothing in the code assumes otherwise. SUSPECTED for Edge specifically, consistent with documented behaviour.

---

## 4. Security and permissions

### Manifest (generated by `scripts/build-lib.mjs:24-54`)

| Item | Chromium | Firefox | Verdict |
|---|---|---|---|
| `storage` | required | required | Needed |
| `topSites` | required | required | Used only by the Top sites panel (`src/ui/panels.ts`). Can be optional in both browsers and requested just in time like the others. Removing it from required removes an install-time warning. Should-fix (S3). |
| `favicon` | required | absent | Needed for `_favicon` on Chromium. Correct to omit on Firefox. |
| `bookmarks`, `history`, `management` | optional | optional | Requested only when the matching panel is opened, from a click handler, with `permissions.request` called synchronously inside the gesture (`src/ui/panels.ts` gate). PROVEN just-in-time. `management` will draw reviewer questions on Chrome (Section 7). |
| `host_permissions` | none | none | Good. Keeps install warnings minimal. |
| Content scripts | none | none | The extension injects nothing into any page. PROVEN. It should stay that way. |
| `content_security_policy` | not set | not set | MV3 default (`script-src 'self'`) applies. No inline script, no `eval`, no `new Function`, no remote script. PROVEN. Setting the default explicitly would document intent (S4, nice-to-have). |
| New tab override | `chrome_url_overrides.newtab` | same | Single page, bundled. The action button opens the same page. |
| `offline_enabled` | present | present | Not an MV3 key; expect an "unrecognised key" warning. SUSPECTED. |

### Every network request the code can make

| # | Destination | Trigger | Code | Matches README and STORE-LISTING | Matches in-app About text |
|---|---|---|---|---|---|
| 1 | `geocoding-api.open-meteo.com` | user submits a city search in Weather | `src/ui/weather.ts:81` | Yes | Yes |
| 2 | `api.open-meteo.com` | Weather panel opened with a saved city and no fresh 30 minute cache | `src/ui/weather.ts:220` | Yes | Yes |
| 3 | `https://<dial origin>/favicon.ico` as an `<img>` | every grid render of a favicon dial without a cached result, including folder previews; first candidate, before the browser cache | `src/ui/grid.ts` `paintFavicon`, `folderTile`; `src/ui/icons.ts` `initialIconSrc` | Yes (README lists probing) | **No.** About (`src/ui/settings.ts:479`) says the origin is contacted "only if this browser lacks a favicon cache". The code always tries the origin first. (S2) |
| 4 | `<dial origin>/apple-touch-icon.png`, `/apple-touch-icon-precomposed.png` | first candidate failed, or Refresh icons | `src/ui/icons.ts` `resolve` | Yes | Same mismatch |
| 5 | Browser favicon service (`chrome-extension://<id>/_favicon/`) | after origin probes fail; panel rows | `src/platform/index.ts` | Local, no network | Local |
| 6 | Any `http://` or `https://` URL written in a legacy backup's `bgImage` | legacy import with the icon option ticked; Refresh icons (re-uses stored `sourceIconUrl`) | `src/data/icon-import.ts:50,62` | Yes | **No.** About and the import dialog (`src/ui/settings.ts:480,612`) say "from lh3.googleusercontent.com". The code fetches any host, including plain HTTP. (S1) |
| 7 | Search engine result page | user submits a search | `src/ui/search.ts:108` | Implicit | Implicit |

Nothing else: no analytics, telemetry, CDN or font requests. PROVEN by reading every `fetch`, `Image`, `img src` and navigation site in `src/`.

### Import paths as attack surface

| Path | Scheme validation | Size limit | Notes |
|---|---|---|---|
| Own backup, plain | `validateDoc`: dial URLs http/https only, icons must be `data:image/...`, colours hex or keyword | None. `file.text()` on any size (`src/ui/settings.ts:414`). (S5) | Custom engine templates not validated (B7). `deviceId` imported (B15). |
| Own backup, encrypted | Same after AES-GCM decrypt; PBKDF2 iterations bounded | None | Wrong passphrase and damage are indistinguishable, which is acceptable. |
| Legacy backup | URL `^https?://` plus `new URL`; output passed through `validateDoc` | None (`src/ui/settings.ts:421`) | `.infinity` accept string is deliberate. |
| Downloaded icons | `image/*` content type, 512 KB cap on header and body, 10 s timeout, 4-way pool, no credentials, no referrer | 512 KB each | Plain HTTP allowed (S1). Resized to 128 px before storage. |

### Injection sinks and unsafe URL handling

- `innerHTML` is used once (`src/ui/dom.ts:61`) and only with the static `ICONS` table. PROVEN.
- All user and imported text goes through `textContent`. PROVEN.
- `style` strings interpolate only sanitised colours (`renderLetter`, swatches, engine marks). PROVEN. An imported keyword colour such as `red` produces an invalid gradient (`red33`) in boxed mode, which is cosmetic only.
- Dial `href` values are http or https only after validation. PROVEN.
- `window.location.assign` takes the engine template (B7).

---

## 5. Performance and cold start

The architecture is right: a synchronous localStorage snapshot paints the real grid in the first frame, the authoritative document is adopted in place when revisions match, a skeleton appears only after 1 s with no snapshot, rail and listeners wait for `requestIdleCallback`. The waste is around it.

| ID | Severity | Finding | Status |
|---|---|---|---|
| P1 | Medium | **Every new tab rewrites the entire snapshot synchronously** even when nothing changed: `writeBootSnapshot` in both the `adopt` and authoritative `render` hooks (`src/app.ts:454,461`). Each call does `structuredClone` of the document, sorting and `JSON.stringify` of up to about 2 million characters and a synchronous `localStorage.setItem`. On a slow HDD this is a disk write on every tab open. | PROVEN cost; magnitude on HDD SUSPECTED |
| P2 | Medium | **Every save wakes the background service worker** (`src/app.ts:421`, plus a second message from the to-do panel at `src/ui/panels.ts:393`), which reads the whole document from storage and writes a `todos.open` key (`src/background.ts:9-12`) that nothing reads. That write also fires `storage.onChanged` in every open tab. | PROVEN |
| P3 | Medium | The solid colour picker saves on every `input` event (`src/ui/settings.ts:292`). Dragging across the picker queues dozens of full-document writes, snapshot rewrites and worker wake-ups per second. | PROVEN |
| P4 | Low | Before first paint the page parses the snapshot with a synchronous `JSON.parse` (`src/data/snapshot.ts:76`). With large inline icons this is tens of milliseconds on slow hardware. Thumbnails-only in the snapshot (no full icons at all) would cut this sharply. | PROVEN cost, magnitude SUSPECTED |
| P5 | Low | Each save clones the document three to four times and stringifies it twice on the reconcile path (`src/data/store.ts:350-399`, `normalizeForCompare`). Cost scales with total icon bytes, not with the change. | PROVEN |
| P6 | Low | `migrateIconThumbs` (`src/app.ts:309-320`) re-decodes every dial whose thumbnail could not be generated, on every new tab, sequentially, each up to 2 s. | PROVEN |
| P7 | Low | Favicon dials without a cached hint request `favicon.ico` from each dial origin on cold start (subject to HTTP cache). Failed results are deliberately not persisted, so a dead site is re-probed on every new tab. | PROVEN, deliberate trade-off |
| P8 | Low | The grid's full re-render after every mutation recreates every tile and image. Bounded by one page, so acceptable. | PROVEN |

Memory held per tab is the document, one snapshot-sized clone transiently, the favicon cache (up to all dial URLs) and the growing listener set from B10.

---

## 6. UX defects in current behaviour

| ID | Severity | Finding | Status |
|---|---|---|---|
| U1 | Medium | Dials in folders cannot be managed (B6). | PROVEN |
| U2 | Low | Delete dial from the context menu has no confirmation and no undo (`src/ui/grid.ts:566-571`); folder delete does ask. Inconsistent and one misclick from loss. | PROVEN |
| U3 | Low | Escape closes stacked dialogs together (B12). | PROVEN |
| U4 | Low | The folder overlay has `aria-modal="true"` but no focus trap and does not return focus on close (`src/app.ts:117-201`); its title goes stale after rename (B13). | PROVEN |
| U5 | Low | The `n` and `/` shortcuts fire while a dialog is open if focus is on a button (`src/app.ts:502-513` only excludes inputs), stacking a second dialog. | PROVEN |
| U6 | Low | While saves are paused or the recovery screen is up, Restore from a backup file is also refused. The only offered route to a good backup is Start fresh, then Import. | PROVEN |
| U7 | Low | Above 720 px the shell always reserves 84 px on the right for the rail (`src/styles.css:110`), even in Auto-hide and Hidden modes, so the grid sits about 42 px left of centre at 1280 px. | PROVEN from CSS |
| U8 | Low | At narrow widths the load-failed banner (`bottom: 12px`, `z-index: 40`) sits on top of the 58 px bottom rail (`z-index: 20`). | PROVEN from CSS |
| U9 | Low | The dial editor shows a save error twice: inline text and the global toast or dialog from `mutate`. | PROVEN |
| U10 | Low | The drop slot shown among folders is not where the dial lands (B17). | PROVEN |
| U11 | Low | Opening the context menu from the keyboard (Menu key, Shift+F10) positions it at the viewport corner because it uses `clientX/clientY`. | SUSPECTED |
| U12 | Low | Weather requests have no timeout; on a stalled network the panel shows "Searching Open-Meteo" indefinitely. | PROVEN |
| U13 | Low | At about 390 px the three-option Sidebar choice puts a label plus hint in roughly 110 px per option, likely wrapping to three or four lines. | SUSPECTED, needs a rendered check |

At about 1280 px nothing else looked wrong from the CSS: the grid caps at 1040 px, dialogs at 620 px, panels at 420 px.

---

## 7. Cross-browser and store policy

### Code and manifest differences

| Topic | Finding | Status |
|---|---|---|
| Firefox detection | B9: likely always false. | SUSPECTED |
| Favicons | Chromium uses `_favicon` with the `favicon` permission. Edge supports it on current versions. Firefox has no equivalent; correct to omit. | PROVEN for code, Edge support SUSPECTED |
| Optional permissions | Requested from a click handler on both; works with Firefox's user-gesture rule. | PROVEN |
| Background | Chromium `service_worker`, Firefox `scripts`. `background.ts` has no imports, so it loads as a classic script in both. | PROVEN |
| Management API | Firefox cannot toggle other add-ons; code handles that only if B9 is fixed. | PROVEN |
| Gecko ID | `freenewtab@example.com` is live on AMO. It cannot change without creating a new listing and orphaning every installed user. Leave it (Section 11). | PROVEN |
| Data collection | `data_collection_permissions: { required: ['none'] }` is present. With `strict_min_version: '115.0'` the key is ignored by Firefox before 140; expect an AMO linter note. | SUSPECTED |

### Store policy risks

- **Listing and in-app claims versus code (Medium).** About says origin favicons are contacted only when the browser lacks a cached icon, and that imported icons come from `lh3.googleusercontent.com`; both are false (S1, S2). README "Your data" says icon blobs live in IndexedDB; they live inline in `chrome.storage.local`. README Roadmap promises `storage.sync` and "no migration"; that contradicts the v1.1 design and is not technically viable (Section 8). Reviewers compare privacy statements against behaviour. Fix before the Chrome submission.
- **`management` (Medium for Chrome).** An extension manager inside a new tab page will be questioned against single purpose. Have a written justification ready, or consider dropping the Apps panel from the Chrome build.
- **`topSites` as required (Low).** Make it optional to minimise install warnings.
- **Remote code:** none. Icon downloads are data, decoded as images. PROVEN.
- **Single purpose:** a new tab page with productivity panels is the common accepted pattern. The search box does not change the browser's default search provider. Low risk.
- **CI reproducibility (Low).** Both workflows run `npm install`, not `npm ci`, so caret ranges can drift between the release build and what was tested locally. The `actions/*@v4` steps emit Node 20 deprecation annotations.

---

## 8. Sync design readiness

No design document is in the repository. The only repository statement about sync is README's `storage.sync` roadmap, which conflicts with the bring-your-own-storage design and should be removed. `storage.sync` quotas (about 100 KB total, 8 KB per item) cannot hold this document.

### What already helps

- One document with a `schemaVersion`, a strict validation boundary, and a single save path that every mutation goes through.
- Stable random ids for dials, folders, to-dos and notes created by the app.
- A working AES-GCM plus PBKDF2 envelope in `backup.ts` that already round-trips the whole document.
- `normalizeForCompare` as a starting point for content comparison.
- Thumbnails already separated from full icons as a field.

### What blocks it

| Blocker | Why it matters | Status |
|---|---|---|
| Icons stored inline in the document | Content hash of the document changes when any icon changes; sync files balloon; WebDAV transfers become multi-megabyte. Icons need their own content-addressed store, with the document holding only hashes. | PROVEN |
| `revision` is a local counter and can go backwards (B1) | Useless for ordering across devices and actively wrong locally. | PROVEN |
| `deviceId` lives in the document and is copied by restore (B15) | Two devices can claim the same identity. Device identity must be stored outside the synced document. | PROVEN |
| `normalizeForCompare` is not canonical | `JSON.stringify` depends on key insertion order and includes `deviceId`. A content hash needs canonical serialisation of the synced fields only. | PROVEN |
| No tombstones | A deletion is indistinguishable from "never had it", so three-way merge resurrects deleted dials. | PROVEN |
| Positions are renumbered on every reorder (`resequence`) | One drag touches every sibling's `position`, so any two reorders on two devices conflict on every dial. Needs fractional or ordered-list positions. | PROVEN |
| No per-entity `updatedAt` on dials, folders and to-dos | Field-level or entity-level merge has nothing to compare. Notes have it, others do not. | PROVEN |
| `validateDoc` rebuilds objects and drops unknown fields | An older client that reads a newer synced document and saves will silently strip the newer fields. Needs pass-through of unknown fields or a hard refusal by version. | PROVEN |
| Fallback ids are index-based (`d-${i}` in `validateDoc`) and `uid()` falls back to `Math.random` | Unstable identity for documents lacking ids; collisions across devices. | PROVEN |
| No storage for "last synced base" or a generation counter | Three-way comparison and replay protection need a persisted base hash and generation outside the document. | PROVEN |
| Encryption header not authenticated | `kdf`, version and any future generation should be passed as AES-GCM additional data so a replayed or altered header is rejected. | PROVEN |
| Key derivation per operation | 250,000 PBKDF2 rounds per encrypt is fine for a manual export, too slow for frequent sync; needs a cached derived key in memory. | PROVEN |
| Cross-tab correctness | B1 and B8 must be fixed first; sync adds a third writer to the same races. | PROVEN |

### Preconditions before writing any sync code

1. Fix B1 and B8 so local revision handling is monotonic and lost updates are detected.
2. Move icons into a content-addressed IndexedDB store keyed by hash, with a one-time migration and a backup format that still embeds them.
3. Move `deviceId` and all sync state (base hash, generation) out of the synced document.
4. Add `updatedAt` and tombstones to every entity; replace integer positions with an order key that does not renumber siblings.
5. Define canonical serialisation and the hashed field set; write a test that the hash is stable across key order and devices.
6. Make `validateDoc` forward-compatible (preserve unknown fields, or refuse a newer `schemaVersion` with a clear message, never silently strip).
7. Bind envelope headers as AES-GCM additional data.
8. Remove the `storage.sync` promise from README.

---

## 9. Code quality and test gaps

### Structure and quality

- Clear split between `data/` (DOM-free, unit tested) and `ui/`. The dependency injection of `fetchImpl`, `resize` and thumbnail generators keeps data code testable. Good.
- `ui/settings.ts` (739 lines), `ui/panels.ts` and `ui/grid.ts` are large and mix layout, event wiring and orchestration such as import flows. Import orchestration belongs in `data/`.
- Error handling is inconsistent: `mutate` rethrows after showing UI, but many callers use `void ctx.mutate(...)` (context menu actions, drag commit, export, color picker), producing unhandled rejections. Decide once: either `mutate` swallows after reporting, or every caller handles it.
- Dead code (PROVEN unused in `src/`): `confirmDialog` (`ui/dom.ts:191`), `moveFolder` and `sortNotes` (`data/ops.ts`), `clearObjectUrls` (`ui/wallpaper.ts:100`), `clearLoadFailedBanner` (used only by tests), `DOC_STORE` and `WESTERN_HOSTS` (`config.ts`), the `deleteDial` import in `ui/settings.ts:9`, `attachLegacyIcons` and `applyLegacyIcons` (tests only), the unreachable "Move out of folder" item, the `todos.open` storage key.
- Duplication: `isObj` in three files, `uid` in two with different fallbacks, two favicon caches (`grid.ts` and `icons.ts`) that are cleared together but populated separately.
- Type safety: `strict` is on; `any` is confined to the browser API seam. `Doc.schemaVersion: 1` as a literal type is good.

### Tests

**Run status: Not verified.** I could not run `npm test` or `npm run typecheck` in this session (no shell). I have no result to quote.

What is covered (by reading): boot ordering and skeleton timing, snapshot trimming and thumbnail paint, thumbnail migration once, unreadable preservation of the first incident, save blocking after failure, retry adoption, hostile-field validation, encrypted iteration handling, a 1.0.5 export fixture, dialog teardown, cross-tab reconcile and `acceptNoChange`, legacy import counts and icon download failure modes, CSS assertions for the 1.0.4 polish, drag commit through pointer events.

Critical paths with no test, each of which a test would have caught:

| Gap | Would catch |
|---|---|
| Two stores sharing storage where one calls `replace()` or `reset()` with a lower revision | B1 |
| Export while `save` rejects or saves are blocked | B2 |
| `preserveUnreadable` rejecting with a quota error; a second incident with an existing recovery record; Start fresh afterwards | B3 |
| A direct `store.save` before the authoritative load resolves | B4 |
| Authoritative read of a stored document containing a parameterless SVG data URL | B5 |
| Folder overlay actions (edit, delete, move out) | B6 |
| `validateDoc` with a non-https custom engine template | B7 |
| Interleaved saves from two stores within one round trip | B8 |
| `isFirefox()` against a Firefox-like global that also defines `chrome.runtime.getPlatformInfo` | B9 |
| Listener counts after repeated `renderGrid` and repeated `boot()` | B10, B11 |
| Escape with two stacked dialogs | B12 |

Flaky or timing-sensitive tests (by reading): `boot.test.mjs` uses real timers with a 1150 ms wait (settled); `ui.test.mjs` uses `waitFor` polling with timeouts up to 8 s and shares one jsdom across tests with `--test-isolation=none`, so ordering coupling is possible; the unexplained 1.0.3 CI Test failure fits this profile but remains unexplained.

Would the tests catch a regression in the 1.0.6 fixes? Yes for the primary paths (H1, H2, H4, M1, M7 tests assert exact storage bytes). No for the edge cases listed above.

---

## 10. Ranked fix list for the next patch release

### Must-fix

| # | Change | Files | Verify |
|---|---|---|---|
| 1 | `performReplace` and `reset` take revision as `max(memory, stored, incoming) + 1` | `src/data/store.ts` | New two-store test: A restores a low-revision doc, B saves an unrelated edit, final stored doc is A's restore plus B's edit; B also adopts on the event |
| 2 | Export downloads first; `lastExportAt` update is best effort | `src/ui/settings.ts` | Test with a store whose `set` rejects and one that is blocked: a file is produced in both |
| 3 | Recovery: report preserve failure, keep per-incident copies, block Start fresh until a copy exists or was downloaded, offer the snapshot as a download, keep the snapshot until fresh start succeeds | `src/app.ts`, `src/data/store.ts`, `src/ui/recovery.ts` | Tests for quota failure on preserve and for a second incident |
| 4 | Start `DocStore` blocked; `allowSaves()` after authoritative adopt or render; route `pickWallpaper` through `mutate` | `src/app.ts`, `src/data/store.ts` | Test: `save` before load resolves rejects with `SaveBlockedError`; existing boot tests still pass |
| 5 | Validate custom engine templates and the selected engine id on import | `src/data/doc.ts` | H4-style test with an `http:` and a `javascript:` template |
| 6 | Correct the About text, the legacy import dialog text, and README "Your data" and "Roadmap" so every claim matches the code | `src/ui/settings.ts`, `README.md` | Read-through against the network table in Section 4 |

### Should-fix

| # | Change | Files | Verify |
|---|---|---|---|
| 7 | On authoritative read, preserve and report when `validateDoc` sanitised anything; accept parameterless `data:image/*` | `src/data/store.ts`, `src/data/doc.ts` | Test with a stored parameterless SVG icon |
| 8 | Folder overlay: context menu or buttons for edit, delete, move out; fix stale title; trap and restore focus | `src/app.ts`, `src/ui/grid.ts` | UI test opening a folder and moving a dial out |
| 9 | Post-write verify in `performSave`; re-run reconciliation if an external event arrived while saving | `src/data/store.ts` | Interleaved two-store test |
| 10 | Skip `writeBootSnapshot` in the `adopt` hook when the snapshot is current; write it once, idle, when hints changed | `src/app.ts` | Boot test counting `setItem` calls on a clean boot: zero |
| 11 | Send `todos:changed` only when to-dos changed; drop the `todos.open` write; have the worker read only `todos` | `src/app.ts`, `src/ui/panels.ts`, `src/background.ts` | Count messages per non-todo save: zero |
| 12 | Colour picker saves on `change`, previews on `input` without saving | `src/ui/settings.ts` | UI test: one save per pick |
| 13 | A dialog stack so Escape closes only the top dialog | `src/ui/dom.ts`, `src/app.ts`, `src/ui/panels.ts` | Dialog test with two stacked dialogs |
| 14 | Attach the grid context menu once; make `boot()` idempotent for document listeners and unsubscribe the previous store | `src/ui/grid.ts`, `src/app.ts` | Listener-count tests |
| 15 | Fix `isFirefox()` | `src/platform/index.ts` | Unit test with a Firefox-like global |
| 16 | Move `topSites` to optional permissions and gate the panel | `scripts/build-lib.mjs`, `src/ui/panels.ts` | Manifest snapshot test; panel shows the permission gate |
| 17 | CI and Release use `npm ci` | `.github/workflows/*.yml` | Workflow run |

### Nice-to-have

| # | Change | Files |
|---|---|---|
| 18 | Confirm before deleting a dial | `src/ui/grid.ts` |
| 19 | Keep `iconSource` and `sourceIconUrl` unless the user uploaded a new icon in the editor | `src/ui/grid.ts` |
| 20 | Do not import `deviceId` from backups | `src/ui/settings.ts` or `src/data/doc.ts` |
| 21 | Reclaim orphaned wallpaper blobs and offer to delete the recovery record | `src/app.ts`, `src/data/store.ts` |
| 22 | Reserve right padding only in Always mode | `src/styles.css` |
| 23 | Remove dead code listed in Section 9 | several |
| 24 | Size limit on imported files with a clear message | `src/ui/settings.ts` |
| 25 | Remove `offline_enabled`; set an explicit default CSP | `scripts/build-lib.mjs` |
| 26 | Fix the duplicated banner sentence | `src/app.ts`, `src/ui/recovery.ts` |
| 27 | Weather request timeout | `src/ui/weather.ts` |

---

## 11. What not to touch

- **Gecko ID `freenewtab@example.com`.** It looks like a placeholder but it is the identity of the live AMO listing. Changing it creates a different add-on and strands every installed user.
- **Storage keys `doc.v1`, `fnt.snapshot.v1`, `doc.v1.unreadable`.** Renaming any of them orphans existing profiles or loses the recovery copy.
- **`validateDoc` returning "unreadable" for any `schemaVersion` other than 1.** The recovery path depends on it. A cleanup that "migrates" unknown versions would write over data this build cannot understand. Add explicit migrations instead.
- **Keep-first semantics of the recovery record.** Extend it (per-incident records) but never overwrite the first copy.
- **`blockSaves` running synchronously right after `releaseBoot()` in the boot catch.** The ordering is correct only because nothing awaits in between. Moving an `await` above `store.blockSaves(...)` opens a window where a queued mutation writes over unreadable data. Better still, fix 4 removes the dependency.
- **`bootGate` in `mutate`.** It is what keeps ordinary edits from writing the trimmed snapshot.
- **`acceptNoChange` semantics.** Only for operations where "nothing to do" is success. Using it on ordinary edits would hide real conflicts.
- **The snapshot is keyed by `APP_VERSION`** and invalidated on update. It looks wasteful; it is what keeps an old snapshot shape from painting after a schema change.
- **`fitToBudget` trims full icons and keeps thumbnails**, and **`faviconHints` never persists a null.** Both are the 1.0.2 and 1.0.5 fixes.
- **`icon-import.ts` stays free of DOM and canvas**, with `fetchImpl` and `resize` injected. The tests depend on it.
- **Dial URLs restricted to http and https in `validateDoc`.** Do not loosen to "any URL" for convenience.
- **`permissions.request` called synchronously inside the click handler.** Inserting an `await` before it breaks Firefox's user-gesture requirement.
- **No `host_permissions` and no content scripts.** Adding either changes install warnings and review category on every store.
- **`favicon` permission only in the Chromium manifest.**
- **`background.ts` has no imports.** It loads as a classic script in both browsers; adding an import would require module type in the Chromium manifest and a different Firefox setup.
- **The `.infinity` accept string, the jsdom userAgent check in `wallpaper.ts`, and the relaxed skeleton test floor** (settled).
- **The export envelope shape** (`app`, `kind: 'backup'`, `encrypted`, `kdf`, and the `version === 'v2'` legacy detection). Every existing backup file depends on it.
- **Fixed starter dial ids `starter-0` to `starter-3`.** Tests rely on them and they give future sync a natural dedupe key.

---

*End of report. Tests and typecheck: Not verified in this session.*
