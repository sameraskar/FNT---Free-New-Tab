# Infinity New Tab — reference inventory

Source: the extracted Infinity New Tab (Pro) package at `reference/infinity-extension/`
(`manifest.json` version **11.0.41**, Manifest V3) and the settings values captured in the
real backup sample. This document records what the reference does so the rebuild can match
layout and behaviour. It is **not** a source of code or assets: nothing from that package is
copied, imported or shipped.

## Package shape

- `manifest.json` — MV3, service worker `serviceworker.js`, new tab override
  `newtab/index.html`, 33 locales under `_locales/`, one web-accessible resource entry.
- Pages: `newtab/`, `popup/`, `off_screen/`, `chatai/` (AI sidebar), `user-register/`,
  `user-setting/`, `find-password/`, `modify-password/`, `reset-password/`.
- Bundles: numbered webpack chunks (`0.js` … `42.js`), `background.js`,
  `serviceworker.js`, `content_scripts.js`, `vendor/vue.min.js`, colour picker and
  colour-thief helpers.
- Permissions used: `activeTab`, `storage`, `unlimitedStorage`, `offscreen`,
  `background`, `search`; optional `notifications`, `bookmarks`, `topSites`, `history`,
  `favicon`, `management`.

## Feature inventory and how this rebuild handles it

| Reference feature | Found in | Rebuild decision |
| --- | --- | --- |
| Full-page wallpaper new tab, centred search, speed dial grid | `newtab/` | Built. Original layout: centered search, responsive dial grid, edge rail. |
| Speed dials with title, URL, custom order | backup `data.site.sites`, 5×8 pages | Built. Drag-and-drop reorder, edit, delete, context menu. |
| Icons: favicon, uploaded image, letter fallback | dial fields `bgImage`, `bgColor` | Built. Browser favicon cache or letter tile; uploads stored locally. Never fetches Infinity icon hosts. |
| Folders / groups | Infinity represents folders as dials with `type: "folder"` | Built with an overlay panel and mini preview. The sample contains no folders, so membership import is reported as skipped rather than guessed. |
| Grid paging (`view.pagin`, custom rows/columns) | settings `layout`, `view.pagin` | Adapted: one growing grid with configurable columns/spacing. Pagination is not built; the import report says so. |
| Search box, engine switcher, custom engines | `data.searcher`, bundled engine list | Built with 11 bundled engines plus user-defined `%s` templates. |
| Search suggestions from a server | `search.searchSuggest` | Dropped: would leak keystrokes. Stated in the import report and settings. |
| Wallpapers: upload, colours, presets, daily change, blur/mask | `data.wallpaper` | Built with original SVG presets, gradients, solid colour, local uploads, blur/dim sliders, daily/random from bundled images only. |
| Sidebar: bookmarks, history, top sites, apps, todos, notes, weather | `_locales` keys and bundles | Built. Optional permissions requested on first panel open. |
| Gmail unread badge / notification feed | settings `notice.gmail`, bundles | Dropped (v1): needs account access and remote polling. |
| Accounts, sign-in, password reset, sync, Google Drive | account pages, `api.inftab.com`, `_v1Setting.isAutoSync` | Dropped: the brief mandates a fully local v1. Sync is planned for v1.1 on the browser's own sync storage. |
| AI sidebar (`chatai/`) | `chatai/` | Dropped (v1). |
| Backup / restore v2 JSON | the sample itself | Built: own JSON export (optionally AES-GCM encrypted) plus an Infinity importer. |
| 33-locale UI | `_locales/` | Not rebuilt (English only). Copy is original. |

## Settings found in the reference, with the sample's values

These values come from `data.setting.setting` in the reference backup, i.e. the values the
reference itself persists, and are the closest available record of its defaults.

| Group | Key | Sample value | Rebuild equivalent |
| --- | --- | --- | --- |
| notice | gmail, gmailVoice, gmailNumber, todoNumber | false | Dropped (no Gmail badge). |
| link | icon, search, bookmark, history | false, false, true, true | Panels are browser-API driven; no equivalent toggle. |
| view | topBookmark, topUseful, windmill, pagin | false | Not built. |
| view | hideInfinityAI, isShowHomepageBtn, isHideIcp | true, true, true | Not applicable. |
| view | scaleSide, scaleMain | 0.85, 1.16 | Not built (UI scale). |
| layout | row, col | 5, 8 | `rows` (hint), `columns`. |
| layout | rowGap, colGap | 0.14, 0.63 | Mapped to `spacing` in px. |
| layout | custom, customItem | true, [5,8] | Not built (per-breakpoint layouts). |
| animation | easing | linear | Replaced by `prefers-reduced-motion` support. |
| icon | radius, scale, isHideIconName | 0.5, 0.7, false | `roundedIcons`, `iconSize`, `showLabels`. |
| icon | shadow, startAnimation, opacity, miniMode | true, false, 1, false | Not built. |
| search | hide | false | `showSearch`. |
| search | searchSuggest | true | Dropped (privacy). |
| search | keepSearchInput, hideCategory, hideButton, shadow, scale, radius, opacity | — | Not built. |
| font | size, color, shadow | 12, #fff, false | Not built; label style is fixed and contrast-checked. |
| _v1Setting | tempUnitC | true | `temperatureUnit` (C/F). |
| _v1Setting | isAutoSync | true | Dropped (no sync in v1). |
| _v1Setting | presetColumn/presetRow, location, lastWallpaperId | 2/5, "", "" | Not built. |

## Wallpaper data in the reference

`data.wallpaper` = `{ type: "color", color: "rgba(27,27,27,1)", opacity: 0, blur: 0, … }`.
The reference also supports image wallpapers served from its own hosts. This rebuild maps
only solid colours (and its own bundled presets) and never fetches a wallpaper URL.

## Network endpoints referenced by the reference package — all forbidden here

Recorded so they can be avoided and audited. This rebuild never contacts any of them.

- Infinity account / sync / content: `infinitynewtab.com`, `api.inftab.com`, `inftab.com`,
  `infinity-api.infinitynewtab.com`, `infinityicon.infinitynewtab.com`,
  `infinity-permanent.infinitynewtab.com`, `infinitypro-img.infinitynewtab.com`,
  `uninstall.infinitynewtab.com`, `homepage.inftab.com`, `privacy.inftab.com`,
  `weatheroffer.com`, `api-infinitynewtab-com.test690.com`, `test.inftab.com`,
  `hello.wetab.link`.
- Search suggestions: `suggestion.baidu.com` and equivalent provider endpoints.
- Incidental library/doc URLs found in bundled code: `polymer.github.io`, `w3.org`,
  `feross.org`, `sovrn.co`, `mths.be`, store listing URLs, GitHub project pages.

The only hosts this rebuild can ever contact are Open-Meteo (geocoding + forecast) and,
in principle, the origin of a site the user adds if a favicon is requested from it. See
the README.
