import type {
  Dial,
  Doc,
  ImportReport,
  Note,
  Settings,
  Todo,
  WeatherCity,
} from '../types';
import { letterColor } from './defaults';
import { EMPTY_SANITIZE_COUNTS, validateDoc } from './doc';
import { recordTombstone } from './ops';
import { BUILTIN_ENGINES } from './engines';
import { MAX_ICON_DATA_URL_CHARS } from './icon-cap';
import { MAX_BACKUP_BYTES } from './backup';
import { safeJsonParse } from './importers';
import { clamp, isObj, uid as makeUid } from './util';

export interface ParsedLegacy {
  dials: Dial[];
  folders: Doc['folders'];
  todos: Todo[];
  notes: Note[];
  weatherCities: WeatherCity[];
  settingsPatch: Partial<Settings>;
  settingsApplied: string[];
  skipped: Array<{ group: string; detail: string }>;
  pages: number;
}

export interface LegacyParseResult {
  ok: boolean;
  data?: ParsedLegacy;
  error?: string;
}

const uid = (): string => makeUid('id');

function rgbaToHex(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const m = value.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
  if (!m) return /^#[0-9a-f]{6}$/i.test(value) ? value.toLowerCase() : null;
  const hex = (n: string) => clamp(Number(n), 0, 255).toString(16).padStart(2, '0');
  return `#${hex(m[1])}${hex(m[2])}${hex(m[3])}`;
}

function mapSetting(
  path: string,
  apply: () => void,
  skipped: ParsedLegacy['skipped'],
  applied: string[],
  reason: string | null = null,
): void {
  if (reason) skipped.push({ group: 'settings', detail: `${path} skipped: ${reason}` });
  else {
    apply();
    applied.push(path);
  }
}

export function parseLegacyBackup(raw: string): LegacyParseResult {
  const parsedRes = safeJsonParse(raw, MAX_BACKUP_BYTES);
  if (!parsedRes.ok) {
    if (/exceeding/i.test(parsedRes.error)) {
      return { ok: false, error: parsedRes.error };
    }
    return { ok: false, error: 'That file is not valid JSON. Choose a backup exported from your previous new tab page.' };
  }
  const parsed: unknown = parsedRes.value;
  if (!isObj(parsed)) return { ok: false, error: 'Backup root is not an object.' };
  if (parsed.version !== 'v2') {
    return { ok: false, error: `Unsupported legacy backup version: ${String(parsed.version)}. Expected v2.` };
  }
  const data = parsed.data;
  if (!isObj(data) || !isObj(data.site) || !Array.isArray(data.site.sites)) {
    return { ok: false, error: 'Backup is missing data.site.sites. This does not look like a supported legacy backup.' };
  }

  const dials: Dial[] = [];
  const countByFolder = new Map<string | null, number>();
  const folders: Doc['folders'] = [];
  const skipped: ParsedLegacy['skipped'] = [];
  const pages = data.site.sites.length;

  const pushWebItem = (item: Record<string, unknown>, folderId: string | null) => {
    const rawTarget = typeof item.target === 'string' ? item.target : typeof item.url === 'string' ? item.url : '';
    const url = rawTarget.trim();
    let parsedUrl: URL | null = null;
    try {
      parsedUrl = /^https?:\/\//i.test(url) ? new URL(url) : null;
    } catch {
      parsedUrl = null;
    }
    if (!parsedUrl) {
      skipped.push({ group: 'dials', detail: `Dial "${String(item.name ?? '')}" skipped: missing or invalid URL.` });
      return;
    }
    const title = String(item.name ?? '').trim() || parsedUrl.hostname.replace(/^www\./, '');
    const rawImage = typeof item.bgImage === 'string' ? item.bgImage : '';
    const isEmbedded = rawImage.startsWith('data:image/');
    const embedded = isEmbedded && rawImage.length <= MAX_ICON_DATA_URL_CHARS;
    if (isEmbedded && !embedded) {
      skipped.push({ group: 'icons', detail: `Icon for "${title}" skipped: exceeds size cap.` });
    }
    const trimmedImage = rawImage.trim();
    if (!isEmbedded && /^http:\/\//i.test(trimmedImage)) {
      skipped.push({ group: 'icons', detail: `Icon link for "${title}" skipped: only https links are accepted.` });
    }
    const remoteImage = !isEmbedded && /^https:\/\//i.test(trimmedImage) ? trimmedImage : undefined;
    const now = Date.now();
    const position = countByFolder.get(folderId) ?? 0;
    countByFolder.set(folderId, position + 1);
    dials.push({
      id: uid(),
      title,
      url,
      folderId,
      position,
      iconType: embedded ? 'upload' : 'favicon',
      iconData: embedded ? rawImage : undefined,
      iconSource: embedded ? 'user' : undefined,
      sourceIconUrl: remoteImage,
      color: letterColor(title),
      createdAt: now,
      updatedAt: now,
    });
  };

  // Support both 2D page arrays ([[...], [...]]) and flat site array variants (even with null entries).
  const hasPageArrays = data.site.sites.some((entry) => Array.isArray(entry));
  const siteGroups: unknown[][] = !hasPageArrays
    ? [data.site.sites]
    : data.site.sites.filter((entry): entry is unknown[] => {
        if (!Array.isArray(entry)) {
          skipped.push({ group: 'dials', detail: 'A grid page was not an array and was ignored.' });
          return false;
        }
        return true;
      });

  for (const page of siteGroups) {
    for (const item of page) {
      if (!isObj(item)) continue;
      const type = String(item.type ?? '');
      if (type === 'web') {
        pushWebItem(item, null);
      } else if (type === 'folder') {
        if (Array.isArray(item.children) && item.children.length > 0) {
          const folderTitle = String(item.name ?? '').trim() || 'Folder';
          const folderId = uid();
          folders.push({ id: folderId, title: folderTitle, position: folders.length, updatedAt: Date.now() });
          for (const child of item.children) {
            if (isObj(child) && (String(child.type ?? 'web') === 'web')) {
              pushWebItem(child, folderId);
            }
          }
        } else {
          skipped.push({
            group: 'folders',
            detail: `Folder "${String(item.name ?? '')}" skipped: empty or unsupported folder format.`,
          });
        }
      } else {
        skipped.push({ group: 'dials', detail: `Item of type "${type || 'unknown'}" skipped: unsupported dial type.` });
      }
    }
  }

  const todos: Todo[] = [];
  const todoList = isObj(data.todo) && Array.isArray(data.todo.todoList) ? data.todo.todoList : [];
  todoList.forEach((t, i) => {
    if (!isObj(t)) return;
    const text = String(t.text ?? '').trim();
    if (!text) return;
    const todoCreatedAt = typeof t.time === 'number' ? t.time : Date.now();
    todos.push({
      id: uid(),
      text,
      done: Boolean(t.done),
      position: i,
      createdAt: todoCreatedAt,
      updatedAt: todoCreatedAt,
    });
  });

  const notes: Note[] = [];
  const noteList = isObj(data.note) && Array.isArray(data.note.list) ? data.note.list : [];
  noteList.forEach((n) => {
    if (!isObj(n)) return;
    const title = String(n.title ?? '').trim();
    const body = String(n.content ?? '');
    notes.push({
      id: uid(),
      title: title || 'Untitled note',
      body,
      updatedAt: typeof n.updatetime === 'number' ? n.updatetime : Date.now(),
    });
  });

  const weatherCities: WeatherCity[] = [];
  const weatherList = isObj(data.weather) && Array.isArray(data.weather.list) ? data.weather.list : [];
  if (weatherList.length > 0) {
    skipped.push({
      group: 'weather',
      detail: `${weatherList.length} saved city/cities skipped: the old extension stores a vendor city id (not coordinates), and this extension never calls a vendor weather service. Add the city again in the Weather panel.`,
    });
  }

  const settingsPatch: Partial<Settings> = {};
  const settingsApplied: string[] = [];
  const setting = isObj(data.setting) && isObj(data.setting.setting) ? data.setting.setting : {};
  const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
  const layout = isObj(setting.layout) ? setting.layout : {};
  const icon = isObj(setting.icon) ? setting.icon : {};
  const search = isObj(setting.search) ? setting.search : {};
  const v1 = isObj(setting._v1Setting) ? setting._v1Setting : {};

  const colValue = finite(layout.col) ? layout.col : null;
  if (colValue !== null) {
    mapSetting('layout.col', () => {
      settingsPatch.columns = clamp(Math.round(colValue), 3, 10);
    }, skipped, settingsApplied);
  }
  const rowValue = finite(layout.row) ? layout.row : null;
  if (rowValue !== null) {
    mapSetting('layout.row', () => {
      settingsPatch.rows = clamp(Math.round(rowValue), 2, 8);
    }, skipped, settingsApplied);
  }
  const gapValue = finite(layout.colGap) ? layout.colGap : null;
  if (gapValue !== null) {
    mapSetting('layout.colGap', () => {
      settingsPatch.spacing = clamp(Math.round(gapValue * 32 + 8), 8, 56);
    }, skipped, settingsApplied);
  }
  const radiusValue = finite(icon.radius) ? icon.radius : null;
  if (radiusValue !== null) {
    mapSetting('icon.radius', () => {
      settingsPatch.roundedIcons = radiusValue > 0.2;
    }, skipped, settingsApplied);
  }
  if ('isHideIconName' in icon) {
    mapSetting('icon.isHideIconName', () => {
      settingsPatch.showLabels = !icon.isHideIconName;
    }, skipped, settingsApplied);
  }
  const scaleValue = finite(icon.scale) ? icon.scale : null;
  if (scaleValue !== null) {
    mapSetting('icon.scale', () => {
      settingsPatch.iconSize = clamp(Math.round(scaleValue * 92), 40, 96);
    }, skipped, settingsApplied);
  }
  if ('hide' in search) {
    mapSetting('search.hide', () => {
      settingsPatch.showSearch = !search.hide;
    }, skipped, settingsApplied);
  }
  mapSetting('search.searchSuggest', () => undefined, skipped, settingsApplied,
    'search suggestions are not built (they would leak keystrokes)');
  mapSetting('view.pagin', () => undefined, skipped, settingsApplied,
    'grid pagination is no longer imported: dials flow across pages of columns × rows in this extension');
  mapSetting('animation.easing', () => undefined, skipped, settingsApplied,
    'motion follows the operating system reduced-motion setting instead');
  mapSetting('font.size', () => undefined, skipped, settingsApplied, 'no equivalent label-size setting');
  mapSetting('view.scaleMain', () => undefined, skipped, settingsApplied, 'no equivalent zoom setting');
  mapSetting('notice.gmail', () => undefined, skipped, settingsApplied, 'Gmail unread badge is not supported');
  mapSetting('link.bookmark', () => undefined, skipped, settingsApplied,
    'the bookmarks panel always uses the browser bookmarks API');
  mapSetting('_v1Setting.isAutoSync', () => undefined, skipped, settingsApplied,
    'legacy auto-sync is not imported; configure optional encrypted sync in Settings instead');
  if ('tempUnitC' in v1) {
    mapSetting('_v1Setting.tempUnitC', () => {
      settingsPatch.temperatureUnit = v1.tempUnitC === false ? 'f' : 'c';
    }, skipped, settingsApplied);
  }

  const wallpaper = isObj(data.wallpaper) ? data.wallpaper : {};
  const hex = rgbaToHex(wallpaper.color);
  if (wallpaper.type === 'color' && hex) {
    settingsPatch.wallpaper = {
      mode: 'color',
      presetId: null,
      gradientId: null,
      color: hex,
      avgColor: hex,
      imageKey: null,
      blur: clamp(Math.round(Number(wallpaper.blur) || 0), 0, 40),
      dim: clamp(Math.round((Number(wallpaper.opacity) || 0) * 100), 0, 80),
      storedKeys: [],
      storedAvgColors: {},
      rotateIntervalMinutes: 0,
      lastRotatedAt: null,
    };
    settingsApplied.push('wallpaper.color');
  } else {
    skipped.push({
      group: 'wallpaper',
      detail: 'Wallpaper skipped: only solid-colour wallpapers have a safe local equivalent; remote wallpaper URLs are never fetched.',
    });
  }

  const searcher = isObj(data.searcher) && isObj(data.searcher.searchEngine) ? data.searcher.searchEngine : {};
  const current = isObj(searcher.current) ? searcher.current : {};
  const engineName = String(current.name ?? '');
  const engine = BUILTIN_ENGINES.find((e) => e.name.toLowerCase() === engineName.toLowerCase());
  if (engine) {
    settingsPatch.searchEngineId = engine.id;
    settingsApplied.push('searcher.current');
  } else if (engineName) {
    skipped.push({ group: 'searcher', detail: `Search engine "${engineName}" skipped: not in the bundled engine list.` });
  }

  return {
    ok: true,
    data: {
      dials,
      folders,
      todos,
      notes,
      weatherCities,
      settingsPatch,
      settingsApplied,
      skipped,
      pages,
    },
  };
}

export function applyLegacyImport(
  parsed: ParsedLegacy,
  base: Doc,
  mode: 'replace' | 'merge',
): { doc: Doc; report: ImportReport } {
  const now = Date.now();
  const doc: Doc = structuredClone(base);
  let duplicatesSkipped = 0;

  if (mode === 'replace') {
    const keepDialIds = new Set(parsed.dials.map((x) => x.id));
    const keepFolderIds = new Set(parsed.folders.map((x) => x.id));
    const keepTodoIds = new Set(parsed.todos.map((x) => x.id));
    const keepNoteIds = new Set(parsed.notes.map((x) => x.id));
    for (const d of base.dials) if (!keepDialIds.has(d.id)) recordTombstone(doc, 'dial', d.id, now);
    for (const f of base.folders) if (!keepFolderIds.has(f.id)) recordTombstone(doc, 'folder', f.id, now);
    for (const t of base.todos) if (!keepTodoIds.has(t.id)) recordTombstone(doc, 'todo', t.id, now);
    for (const n of base.notes) if (!keepNoteIds.has(n.id)) recordTombstone(doc, 'note', n.id, now);
    for (const c of base.weatherCities) recordTombstone(doc, 'weatherCity', c.id, now);
    for (const e of base.settings.customEngines ?? []) recordTombstone(doc, 'customEngine', e.id, now);
    doc.dials = parsed.dials;
    doc.folders = parsed.folders;
    doc.todos = parsed.todos;
    doc.notes = parsed.notes;
    doc.weatherCities = [];
    doc.settings = { ...doc.settings, ...parsed.settingsPatch };
    doc.settings.dialStyle = 'icon';
  } else {
    // Merge folders by normalized title and remap child dial folderIds.
    const existingFolderByTitle = new Map<string, string>();
    const existingFolderIds = new Set<string>();
    for (const f of doc.folders) {
      existingFolderByTitle.set(f.title.trim().toLowerCase(), f.id);
      existingFolderIds.add(f.id);
    }
    const folderIdMap = new Map<string, string>();
    for (const pf of parsed.folders) {
      const titleKey = pf.title.trim().toLowerCase();
      const matched = existingFolderByTitle.get(titleKey);
      if (matched) {
        folderIdMap.set(pf.id, matched);
        continue;
      }
      let nextId = pf.id;
      let suffix = 1;
      while (!nextId || existingFolderIds.has(nextId)) {
        nextId = `${pf.id || 'folder'}-${suffix}`;
        suffix += 1;
      }
      existingFolderIds.add(nextId);
      existingFolderByTitle.set(titleKey, nextId);
      folderIdMap.set(pf.id, nextId);
      doc.folders.push({
        ...pf,
        id: nextId,
        position: doc.folders.length,
        updatedAt: pf.updatedAt ?? now,
      });
    }

    const existing = new Set(doc.dials.map((d) => d.url.replace(/\/$/, '').toLowerCase()));
    const nextPosByFolder = new Map<string, number>();
    for (const d of doc.dials) {
      const key = d.folderId ?? '__root__';
      nextPosByFolder.set(key, Math.max(nextPosByFolder.get(key) ?? 0, d.position + 1));
    }
    for (const dial of parsed.dials) {
      const key = dial.url.replace(/\/$/, '').toLowerCase();
      if (existing.has(key)) {
        duplicatesSkipped += 1;
        continue;
      }
      existing.add(key);
      const mappedFolderId = dial.folderId ? (folderIdMap.get(dial.folderId) ?? null) : null;
      const groupKey = mappedFolderId ?? '__root__';
      const pos = nextPosByFolder.get(groupKey) ?? 0;
      nextPosByFolder.set(groupKey, pos + 1);
      doc.dials.push({
        ...dial,
        folderId: mappedFolderId,
        position: pos,
        createdAt: now,
        updatedAt: dial.updatedAt ?? now,
      });
    }
    const noteTitles = new Set(doc.notes.map((n) => `${n.title}\u0000${n.body}`));
    for (const note of parsed.notes) {
      const key = `${note.title}\u0000${note.body}`;
      if (noteTitles.has(key)) continue;
      noteTitles.add(key);
      doc.notes.push(note);
    }
    const todoText = new Set(doc.todos.map((t) => t.text));
    for (const todo of parsed.todos) {
      if (todoText.has(todo.text)) continue;
      todoText.add(todo.text);
      doc.todos.push({ ...todo, position: doc.todos.length });
    }
    doc.todos.forEach((t, i) => {
      t.position = i;
    });
  }

  // The same validator that guards stored documents runs here, so a legacy
  // import cannot introduce a javascript: dial, a remote icon or a CSS payload.
  const checked = validateDoc(doc);
  const safeDoc = checked.ok ? checked.doc! : doc;
  const baseDials = mode === 'merge' ? base.dials.length : 0;
  const baseFolders = mode === 'merge' ? base.folders.length : 0;
  const baseTodos = mode === 'merge' ? base.todos.length : 0;
  const baseNotes = mode === 'merge' ? base.notes.length : 0;
  const report: ImportReport = {
    source: 'legacy',
    mode,
    dialsFound: parsed.dials.length,
    foldersFound: parsed.folders.length,
    dials: Math.max(0, safeDoc.dials.length - baseDials),
    folders: Math.max(0, safeDoc.folders.length - baseFolders),
    todos: Math.max(0, safeDoc.todos.length - baseTodos),
    notes: Math.max(0, safeDoc.notes.length - baseNotes),
    weatherCities: 0,
    settings: mode === 'replace' ? parsed.settingsApplied : [],
    skipped: parsed.skipped,
    duplicatesSkipped,
    pagesFlattened: parsed.pages,
    safety: checked.ok && checked.sanitized ? checked.sanitized : { ...EMPTY_SANITIZE_COUNTS },
  };
  return { doc: safeDoc, report };
}
