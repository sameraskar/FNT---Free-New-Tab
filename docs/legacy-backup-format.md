# Legacy backup format

How the importer in `src/data/legacy.ts` reads a JSON backup exported from Infinity New Tab or compatible `v2` backup exports. Automated tests use the anonymised fixture at `tests/fixtures/legacy-backup-anonymised.json`.

## Top level

Plain UTF-8 JSON, uncompressed and unencrypted:

```jsonc
{
  "version": "v2",
  "data": {
    "site": {},
    "setting": {},
    "wallpaper": {},
    "searcher": {},
    "todo": {},
    "note": {},
    "weather": {}
  }
}
```

`version` must be `"v2"`. Other versions are rejected with an error.

## `data.site.sites`: dials and folders

`sites` can be either a 2D array of grid pages (`[[...], [...]]`) or a flat array of site entries. Pages are flattened in order into the grid.

Each web entry (`type: "web"`) supports:

- `name`: dial title (falls back to hostname)
- `target` or `url`: must be a valid `http://` or `https://` URL
- `bgImage`: inline `data:image/*` icons under the 32 KB cap are imported directly; `https` icon URLs are stored as `sourceIconUrl` and downloaded once only if the user leaves the icon-download option ticked (plain `http`, private/local addresses, and redirects to them are refused)

Folder entries (`type: "folder"`) with a non-empty `children` array are imported as folders with their child web dials mapped inside. Empty or unstructured folder entries are reported as skipped.

## `data.todo`

`todo.todoList` entries (`{ text, done, time }`) map to `Todo` items (`text`, `done`, `createdAt`, `updatedAt`, sequential `position`).

## `data.note`

`note.list` entries (`{ title, content, updatetime }`) map to `Note` items (`title` defaulting to `"Untitled note"`, `body`, `updatedAt`).

## `data.weather`

`weather.list` entries store vendor city IDs without coordinates. They are skipped with a clear explanation because Free New Tab resolves cities via Open-Meteo coordinates only when the user adds them.

## `data.wallpaper`

Solid colour wallpapers (`type: "color"` with an `rgb()`/`rgba()` or 6-digit hex value) map to a local solid colour wallpaper with clamped blur and tint values. Remote wallpaper URLs are never fetched.

## `data.searcher`

If `searcher.searchEngine.current.name` matches one of the bundled search engines, it is mapped in Replace mode.

## `data.setting.setting`

In **Replace** mode, supported layout and display settings (`layout.col`, `layout.row`, `layout.colGap`, `icon.radius`, `icon.isHideIconName`, `icon.scale`, `search.hide`, `_v1Setting.tempUnitC`, solid wallpaper, and matched search engine) are applied. In **Merge** mode, existing user settings and local wallpapers are preserved untouched.

Unsupported legacy keys (search suggestions, pagination, animation easing, font size, zoom scale, Gmail unread badge, legacy bookmark link, and legacy auto-sync) are listed in the import report as skipped.

## Import report

Every import reports the actual counts found and imported from the selected file (dials found, folders found, dials added, folders added, to-dos added, notes added, duplicates skipped, safety removals, skipped settings, and icon download results).
