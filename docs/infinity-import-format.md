# Infinity backup format (`infinityBackup-2026-12-1.infinity`)

Analysis is based on the real export produced by Infinity New Tab 11.0.41, kept locally at
`samples/infinityBackup-2026-12-1.infinity` (git-ignored, never shipped). The importer in
`src/data/infinity.ts` is built only against the fields documented here. The sample is
anonymised into `tests/fixtures/infinity-anonymised.infinity` for the automated tests.

## Top level

Plain UTF-8 JSON, not compressed, not encrypted.

```jsonc
{
  "version": "v2",
  "browserEnv": "chrome",
  "editionEnv": "pro",
  "backupType": "local",
  "time": 1796139917301,       // ms since epoch
  "extVersion": "11.0.41",
  "data": { "site": {}, "setting": {}, "wallpaper": {}, "searcher": {}, "todo": {}, "note": {}, "weather": {} }
}
```

`version` must be `"v2"`; anything else is rejected with a clear error.

## `data.site.sites` — dials, grouped by grid page

`sites` is an **array of pages**, each an array of dials. The sample has **2 pages** with
**40** and **4** dials (**44 total**) — consistent with the reference layout of 5 rows ×
8 columns. The importer flattens pages in order into one growing grid.

Dial fields, as present in every sampled dial:

```jsonc
{
  "uuid": "site-…",            // unique id
  "id": "siteId-…",            // alternate id
  "type": "web",               // "web" for URL dials; folders would use "folder"
  "name": "Example site 1",    // display title
  "target": "https://example.com/site-1",
  "updatetime": 1795080666198,
  "bgType": "image",
  "bgImage": "https://cdn.example.com/icon-1.png",  // vendor-hosted icon: downloaded only with the import option on
  "bgColor": "rgba(255,255,255,0)",
  "bgFont": 30,
  "bgText": "Fa",              // short letter used by the reference's letter tile
  "bgColorImage": null
}
```

There is **no `type: "folder"` entry in the sample** and no child array, so no folder
membership format could be observed. The importer reports any folder-type item as skipped
rather than inventing a structure.

Mapping used:

| Infinity | This project |
| --- | --- |
| `name` | `Dial.title` (fallback: hostname) |
| `target` | `Dial.url` |
| array order | `Dial.position` (0..n across pages) |
| `type: "web"` | `Dial` |
| `bgImage` (vendor URL) | stored as `sourceIconUrl`; the icon is downloaded only when the import dialog's icon option is ticked (≥ v1.1). Otherwise `iconType: "favicon"` → browser favicon or letter tile. |
| everything else (`uuid`, `bgText`, `bgColor`, …) | not imported |

## `data.todo`

`todo.todoList` is an array of items shaped (confirmed in the reference bundle, `14.js`) as:

```jsonc
{ "todoId": "…", "text": "…", "done": false, "time": 1700000000000 }
```

The sample has **0 todos**. Mapping: `text` → `Todo.text`, `done` → `Todo.done`,
`time` → `Todo.createdAt`, array index → `position`.

## `data.note`

`note.list` items:

```jsonc
{ "id": "…", "title": "", "content": "", "time": 1700000000000, "updatetime": 1700000000000, "fontSize": 12 }
```

The sample has **1 note, with an empty title and empty content** (a blank note). It is
imported as an “Untitled note” so the imported count matches the sample. Mapping:
`title` → `Note.title`, `content` → `Note.body`, `updatetime` → `Note.updatedAt`.

## `data.weather`

`weather.list` items: `{ "cid": "D4540", "name": "…", "updateTime", "updateIntervalMills", "items" }`.
The sample has **1 city**, keyed by the reference vendor's own city id and a display name —
there are **no latitude/longitude coordinates** and no forecast payload. It is therefore
**skipped** with a reason, because this project resolves cities through Open-Meteo
coordinates and never calls a vendor weather service.

## `data.wallpaper`

Keys: `id, rawUrl, wpSourceName, type, switchType, color, timeEnd, index, opacity, blur,
cloudRecentUsed, cloudRecentUsedOrder, customColorItems, nextPage, totalPage, wpExt`.

Sample: `type: "color"`, `color: "rgba(27,27,27,1)"`, `opacity: 0`, `blur: 0`. Mapping:
RGBA → `#1b1b1b`, `opacity×100` → dark mask, `blur` → blur. Non-colour wallpapers are
skipped (their URLs are never fetched).

## `data.searcher`

`searcher.searchEngine = { current, custom, addList, all }`; `current.name` is the active
engine. Mapped only when the name matches a bundled engine (sample: Google). Custom engines
in the reference format are not imported.

## `data.setting.setting`

Groups: `notice, link, view, layout, animation, icon, search, font, _v1Setting`.
Sample values are tabulated in `docs/infinity-reference-inventory.md`. Mapped settings:
`layout.col/row/colGap`, `icon.radius/isHideIconName/scale`, `search.hide`,
`_v1Setting.tempUnitC`, plus wallpaper and the search engine. Grouped skips are reported:
suggestions, pagination, animation easing, font size, UI scale, Gmail badge, bookmark link,
auto-sync.

## Sample counts (authoritative)

| Entity | Count found | Imported |
| --- | --- | --- |
| Dials | 44 (2 grid pages: 40 + 4) | 44 |
| Folders | 0 | 0 |
| To-dos | 0 | 0 |
| Notes | 1 (blank) | 1 |
| Weather cities | 1 (vendor id only, no coordinates) | 0, skipped with reason |
| Settings | 22 keys across 9 groups | 10 keys mapped, the rest reported as skipped |

The importer returns these baseline counts with every report, and the report shows any
mismatch instead of hiding it. Tests use the anonymised fixture and assert the same numbers.
