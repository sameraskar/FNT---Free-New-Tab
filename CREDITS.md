# Credits and asset provenance

All shipped wallpapers and icons are original to this project or used under permissive open-source licences as listed below. No third-party new tab package assets are included.

## App icon (`assets/icon-source.png`, `assets/icons/icon-{16,32,48,128}.png`)

The extension icon is exported at 16, 32, 48, and 128 px with transparent corners from `assets/icon-source.png`, authored for Free New Tab.

## Wallpapers (`assets/wallpapers/*.svg`)

Six minimal vector wallpapers shipped as local SVG files, authored for Free New Tab and dedicated under CC0 1.0. Five additional CSS gradient themes are defined in `src/ui/wallpaper.ts`.

## UI icons (`src/ui/dom.ts`)

Inline stroke SVG icons in `src/ui/dom.ts` draw on clean 24x24 geometric outlines, including stroke paths adapted from [Feather Icons](https://feathericons.com/) (MIT Licence, Copyright (c) 2013-2023 Cole Bemis).

## Typography

No web fonts are loaded. The interface uses the operating system's native UI sans-serif stack (`system-ui`, `-apple-system`, `Segoe UI Variable Text`, `Segoe UI`, `sans-serif`).

## Legacy importer reference

This repository contains no third-party extension code and no real user backup. The legacy backup importer in `src/data/legacy.ts` implements the documented field shapes in `docs/legacy-backup-format.md`, tested against the anonymised fixture in `tests/fixtures/`.
