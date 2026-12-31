import type { Dial, Doc, Folder, Note, Settings, Todo, Tombstone, TombstoneKind, WeatherCity } from '../types';
import { DEFAULT_GLOW_COLOR, DEFAULT_SETTINGS, createDefaultDoc, letterColor } from './defaults';
import { BUILTIN_ENGINES, validateTemplate } from './engines';
import { SCHEMA_VERSION } from '../config';
import { MAX_ICON_DATA_URL_CHARS } from './icon-cap';
import { isValidDueDate } from './todos';
import { DATA_IMAGE_RE, isObj } from './util';

export interface ValidationResult {
  ok: boolean;
  doc?: Doc;
  error?: string;
  /** Present when ok: what the validator had to drop or replace to keep the document safe. */
  sanitized?: SanitizeCounts;
}

/** What the validator had to remove or replace to keep a document safe. */
export interface SanitizeCounts {
  /** Dials dropped because their URL was not http or https. */
  dialsDropped: number;
  /** Icons dropped because they were not data:image payloads. */
  iconsDropped: number;
  /** Colours replaced with a known-good default. */
  colorsSanitised: number;
  /** Custom search engines dropped because their template was not a safe https one. */
  enginesDropped: number;
}

export const EMPTY_SANITIZE_COUNTS: SanitizeCounts = { dialsDropped: 0, iconsDropped: 0, colorsSanitised: 0, enginesDropped: 0 };

export function sanitizeCountTotal(counts: SanitizeCounts): number {
  return counts.dialsDropped + counts.iconsDropped + counts.colorsSanitised + counts.enginesDropped;
}

const HEX_COLOR = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const COLOR_KEYWORD = /^[a-z]{3,24}$/i;
/**
 * A data URL is a safe icon source whether or not it carries parameters, and an
 * SVG payload is safe inside an <img>. Older versions stored payloads such as
 * `data:image/svg+xml,%3Csvg...` and `data:image/png;name=a%20b.png;base64,...`,
 * so the parameter part must accept percent-encoding as well.
 */
const VALID_TOMBSTONE_KINDS = new Set<TombstoneKind>(['dial', 'folder', 'todo', 'note', 'weatherCity', 'customEngine']);

/** Only http and https survive: no javascript:, no file:, no protocol-relative. */
export function sanitizeUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  if (!/^https?:\/\//i.test(value)) return null;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? value : null;
  } catch {
    return null;
  }
}

/** Only inline data:image payloads survive; a remote URL is never kept as an icon. */
export function sanitizeIconData(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  return DATA_IMAGE_RE.test(value.trim()) ? value : null;
}

/** A hex colour or one plain CSS colour keyword; anything else becomes the default. */
export function sanitizeColor(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  if (HEX_COLOR.test(trimmed)) return trimmed;
  if (COLOR_KEYWORD.test(trimmed)) return trimmed;
  return fallback;
}

export const MAX_FUTURE_MS = 86_400_000 * 365 * 50;
const MAX_ROTATION_FUTURE_MS = 86_400_000;
const DANGEROUS_ID_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function validTs(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return fallback;
  const maxTs = Date.now() + MAX_FUTURE_MS;
  return Math.min(value, maxTs);
}

function cleanSettings(raw: unknown, counts: SanitizeCounts): Settings {
  const s: Settings = {
    ...DEFAULT_SETTINGS,
    wallpaper: { ...DEFAULT_SETTINGS.wallpaper, storedKeys: [] as string[], storedAvgColors: Object.create(null) as Record<string, string> },
  };
  if (!isObj(raw)) return s;
  const num = (k: keyof Settings, min: number, max: number) => {
    const v = raw[k as string];
    if (typeof v === 'number' && Number.isFinite(v)) {
      (s as unknown as Record<string, unknown>)[k as string] = Math.min(max, Math.max(min, Math.round(v)));
    }
  };
  num('columns', 3, 10);
  num('rows', 2, 8);
  num('iconSize', 40, 96);
  num('spacing', 8, 56);
  if (typeof raw.showLabels === 'boolean') s.showLabels = raw.showLabels;
  if (raw.dialStyle === 'icon' || raw.dialStyle === 'boxed') s.dialStyle = raw.dialStyle;
  if (typeof raw.roundedIcons === 'boolean') s.roundedIcons = raw.roundedIcons;
  if (typeof raw.iconShadow === 'boolean') s.iconShadow = raw.iconShadow;
  if (typeof raw.hoverGlow === 'boolean') s.hoverGlow = raw.hoverGlow;
  if (typeof raw.hoverGlowColor === 'string') {
    const trimmedGlow = raw.hoverGlowColor.trim();
    if (HEX_COLOR.test(trimmedGlow)) {
      s.hoverGlowColor = trimmedGlow;
    } else {
      s.hoverGlowColor = DEFAULT_GLOW_COLOR;
      counts.colorsSanitised += 1;
    }
  } else {
    s.hoverGlowColor = DEFAULT_GLOW_COLOR;
  }
  if (raw.sidebarMode === 'always' || raw.sidebarMode === 'auto' || raw.sidebarMode === 'hidden') {
    s.sidebarMode = raw.sidebarMode;
  }
  if (typeof raw.showSearch === 'boolean') s.showSearch = raw.showSearch;
  if (typeof raw.searchEngineId === 'string') s.searchEngineId = raw.searchEngineId;
  if (typeof raw.temperatureUnit === 'string' && raw.temperatureUnit === 'f') s.temperatureUnit = 'f';
  if (typeof raw.dailyWallpaper === 'boolean') s.dailyWallpaper = raw.dailyWallpaper;
  if (typeof raw.randomWallpaper === 'boolean') s.randomWallpaper = raw.randomWallpaper;
  if (typeof raw.lastExportAt === 'string') s.lastExportAt = raw.lastExportAt;
  if (typeof raw.onboardingCompleted === 'boolean') s.onboardingCompleted = raw.onboardingCompleted;
  if (raw.theme === 'system' || raw.theme === 'dark' || raw.theme === 'light') s.theme = raw.theme;
  if (typeof raw.focusMode === 'boolean') s.focusMode = raw.focusMode;
  if (raw.weekStart === 'monday' || raw.weekStart === 'sunday') s.weekStart = raw.weekStart;
  if (raw.todoSort === 'manual' || raw.todoSort === 'dueDate' || raw.todoSort === 'createdAt') s.todoSort = raw.todoSort;
  if (typeof raw.todoCompletedCollapsed === 'boolean') s.todoCompletedCollapsed = raw.todoCompletedCollapsed;
  if (Array.isArray(raw.customEngines)) {
    const builtinIds = new Set(BUILTIN_ENGINES.map((b) => b.id));
    const seenEngineIds = new Set<string>();
    const validEngineObjects: Array<Record<string, unknown>> = [];
    for (const entry of raw.customEngines) {
      if (isObj(entry)) validEngineObjects.push(entry);
      else counts.enginesDropped += 1;
    }
    s.customEngines = validEngineObjects
      .map((e) => {
        const color = sanitizeColor(e.color, '#4F8DF7');
        if (typeof e.color === 'string' && color !== e.color.trim()) counts.colorsSanitised += 1;
        return {
          id: String(e.id ?? '').trim(),
          name: String(e.name ?? '').trim(),
          urlTemplate: String(e.urlTemplate ?? '').trim(),
          color,
        };
      })
      .filter((e) => {
        // A template must be https and contain %s: an imported file must never
        // hand the search box a javascript: or plain-http destination.
        const ok = Boolean(e.id) && !DANGEROUS_ID_KEYS.has(e.id) && e.name.length > 0 && !builtinIds.has(e.id) && !seenEngineIds.has(e.id) && validateTemplate(e.urlTemplate);
        if (ok) seenEngineIds.add(e.id);
        else counts.enginesDropped += 1;
        return ok;
      });
  }
  // The selected engine must exist: a file naming one that was dropped would
  // otherwise leave the search box pointing at a missing engine.
  const knownEngine = BUILTIN_ENGINES.some((e) => e.id === s.searchEngineId) ||
    s.customEngines.some((e) => e.id === s.searchEngineId);
  if (!knownEngine) s.searchEngineId = DEFAULT_SETTINGS.searchEngineId;
  if (isObj(raw.wallpaper)) {
    const w = raw.wallpaper;
    const color = sanitizeColor(w.color, '#121417');
    if (typeof w.color === 'string' && color !== w.color.trim()) counts.colorsSanitised += 1;
    let avgColor: string | undefined;
    if (typeof w.avgColor === 'string') {
      avgColor = sanitizeColor(w.avgColor, color);
      if (avgColor !== w.avgColor.trim()) counts.colorsSanitised += 1;
    }
    const storedKeys = Array.isArray(w.storedKeys)
      ? [...new Set(w.storedKeys.filter((k): k is string => typeof k === 'string' && k.length > 0))].slice(0, 12)
      : [];
    const storedKeySet = new Set(storedKeys);
    const storedAvgColors: Record<string, string> = Object.create(null);
    if (isObj(w.storedAvgColors)) {
      for (const [k, v] of Object.entries(w.storedAvgColors)) {
        if (storedKeySet.has(k) && typeof v === 'string') {
          const cleanV = sanitizeColor(v, color);
          if (cleanV !== v.trim()) counts.colorsSanitised += 1;
          storedAvgColors[k] = cleanV;
        }
      }
    }
    const rotateIntervalMinutes =
      typeof w.rotateIntervalMinutes === 'number' && Number.isFinite(w.rotateIntervalMinutes) && w.rotateIntervalMinutes >= 0
        ? Math.min(10_080, Math.round(w.rotateIntervalMinutes))
        : 0;
    const lastRotatedAt =
      typeof w.lastRotatedAt === 'number' && Number.isFinite(w.lastRotatedAt) && w.lastRotatedAt >= 0
        ? Math.min(w.lastRotatedAt, Date.now() + MAX_ROTATION_FUTURE_MS)
        : null;
    s.wallpaper = {
      mode: (['preset', 'color', 'gradient', 'image'] as const).includes(w.mode as never)
        ? (w.mode as Settings['wallpaper']['mode'])
        : 'preset',
      presetId: typeof w.presetId === 'string' ? w.presetId : null,
      gradientId: typeof w.gradientId === 'string' ? w.gradientId : null,
      color,
      avgColor,
      imageKey: typeof w.imageKey === 'string' ? w.imageKey : null,
      blur: typeof w.blur === 'number' && Number.isFinite(w.blur) ? Math.min(40, Math.max(0, Math.round(w.blur))) : 0,
      dim: typeof w.dim === 'number' && Number.isFinite(w.dim) ? Math.min(80, Math.max(0, Math.round(w.dim))) : 28,
      storedKeys,
      storedAvgColors,
      rotateIntervalMinutes,
      lastRotatedAt,
    };
  }
  return s;
}

const MAX_SAFE_REVISION = Number.MAX_SAFE_INTEGER - 1_000_000;

function uniqueId(
  rawId: unknown,
  prefix: string,
  index: number,
  seen: Set<string>,
  nextSuffix: Map<string, number>,
): string {
  const rawBase = typeof rawId === 'string' && rawId.trim().length > 0 ? rawId.trim() : `${prefix}-${index}`;
  const base = DANGEROUS_ID_KEYS.has(rawBase) ? `${prefix}-${index}` : rawBase;
  if (!seen.has(base)) {
    seen.add(base);
    return base;
  }
  let suffix = nextSuffix.get(base) ?? 1;
  let id = `${base}-${suffix}`;
  while (seen.has(id)) {
    suffix += 1;
    id = `${base}-${suffix}`;
  }
  nextSuffix.set(base, suffix + 1);
  seen.add(id);
  return id;
}

export function validateDoc(raw: unknown, opts: { enforceIconCap?: boolean } = {}): ValidationResult {
  if (!isObj(raw)) return { ok: false, error: 'File is not a JSON object.' };
  if (raw.schemaVersion !== SCHEMA_VERSION) {
    return { ok: false, error: `Unsupported schema version: ${String(raw.schemaVersion)}` };
  }
  if (!Array.isArray(raw.dials) || !Array.isArray(raw.folders)) {
    return { ok: false, error: 'File is missing dials or folders.' };
  }
  const now = Date.now();
  const maxDocTs = now + MAX_FUTURE_MS;
  const parsedDocTs = typeof raw.updatedAt === 'string' ? Date.parse(raw.updatedAt) : NaN;
  const fallbackTs = Number.isFinite(parsedDocTs) && parsedDocTs >= 0 ? Math.min(parsedDocTs, maxDocTs) : now;
  const seenFolderIds = new Set<string>();
  const nextFolderSuffix = new Map<string, number>();
  const folders: Folder[] = raw.folders
    .filter(isObj)
    .map((f, i) => ({
      id: uniqueId(f.id, 'f', i, seenFolderIds, nextFolderSuffix),
      title: String(f.title ?? 'Folder'),
      position: typeof f.position === 'number' && Number.isFinite(f.position) ? Math.max(0, Math.min(100_000, Math.round(f.position))) : i,
      updatedAt: validTs(f.updatedAt, fallbackTs),
    }));
  const folderIds = new Set(folders.map((f) => f.id));
  const counts: SanitizeCounts = { ...EMPTY_SANITIZE_COUNTS };
  const seenDialIds = new Set<string>();
  const nextDialSuffix = new Map<string, number>();
  const dials: Dial[] = [];
  raw.dials.forEach((entry, i) => {
    if (!isObj(entry)) {
      counts.dialsDropped += 1;
      return;
    }
    const d = entry;
    const url = sanitizeUrl(d.url);
    if (!url) {
      // A javascript:, file: or malformed URL never becomes an anchor: the dial
      // is dropped and counted, and the rest of the document is kept.
      counts.dialsDropped += 1;
      return;
    }
    const title = String(d.title ?? 'Untitled');
    const rawIconData = sanitizeIconData(d.iconData) ?? undefined;
    const iconData =
      rawIconData && (!opts.enforceIconCap || rawIconData.length <= MAX_ICON_DATA_URL_CHARS)
        ? rawIconData
        : undefined;
    if (typeof d.iconData === 'string' && !iconData) counts.iconsDropped += 1;
    const rawIconThumb = sanitizeIconData(d.iconThumb) ?? undefined;
    const iconThumb =
      rawIconThumb && rawIconThumb.length <= MAX_ICON_DATA_URL_CHARS
        ? rawIconThumb
        : undefined;
    if (typeof d.iconThumb === 'string' && !iconThumb) counts.iconsDropped += 1;
    const color = typeof d.color === 'string' ? sanitizeColor(d.color, letterColor(title)) : undefined;
    if (typeof d.color === 'string' && color !== d.color.trim()) counts.colorsSanitised += 1;
    const createdAt = validTs(d.createdAt, fallbackTs);
    const safeSourceIcon = typeof d.sourceIconUrl === 'string' ? sanitizeUrl(d.sourceIconUrl.trim()) ?? undefined : undefined;
    dials.push({
      id: uniqueId(d.id, 'd', i, seenDialIds, nextDialSuffix),
      title,
      url,
      folderId: typeof d.folderId === 'string' && folderIds.has(d.folderId) ? d.folderId : null,
      position: typeof d.position === 'number' && Number.isFinite(d.position) ? Math.max(0, Math.min(100_000, Math.round(d.position))) : i,
      iconType: (['favicon', 'upload', 'letter'] as const).includes(d.iconType as never)
        ? (d.iconType as Dial['iconType'])
        : 'letter',
      iconData,
      iconThumb,
      iconSource: d.iconSource === 'user' || d.iconSource === 'backup' ? (d.iconSource as Dial['iconSource']) : undefined,
      sourceIconUrl: safeSourceIcon,
      color,
      createdAt,
      updatedAt: validTs(d.updatedAt, createdAt),
    });
  });
  const seenTodoIds = new Set<string>();
  const nextTodoSuffix = new Map<string, number>();
  const todos: Todo[] = Array.isArray(raw.todos)
    ? raw.todos.filter(isObj).map((t, i) => {
        const createdAt = validTs(t.createdAt, fallbackTs);
        const dueDate = isValidDueDate(t.dueDate) ? t.dueDate : null;
        return {
          id: uniqueId(t.id, 't', i, seenTodoIds, nextTodoSuffix),
          text: String(t.text ?? ''),
          done: Boolean(t.done),
          position: typeof t.position === 'number' && Number.isFinite(t.position) ? Math.max(0, Math.min(100_000, Math.round(t.position))) : i,
          createdAt,
          updatedAt: validTs(t.updatedAt, createdAt),
          dueDate,
        };
      })
    : [];
  const seenNoteIds = new Set<string>();
  const nextNoteSuffix = new Map<string, number>();
  const notes: Note[] = Array.isArray(raw.notes)
    ? raw.notes.filter(isObj).map((n, i) => ({
        id: uniqueId(n.id, 'n', i, seenNoteIds, nextNoteSuffix),
        title: String(n.title ?? ''),
        body: String(n.body ?? ''),
        updatedAt: validTs(n.updatedAt, fallbackTs),
      }))
    : [];
  const tombstonesByKey = new Map<string, Tombstone>();
  if (Array.isArray(raw.tombstones)) {
    for (const t of raw.tombstones) {
      if (
        !isObj(t) ||
        typeof t.id !== 'string' ||
        t.id.length === 0 ||
        typeof t.kind !== 'string' ||
        !VALID_TOMBSTONE_KINDS.has(t.kind as TombstoneKind) ||
        typeof t.deletedAt !== 'number' ||
        !Number.isFinite(t.deletedAt) ||
        t.deletedAt < 0
      ) {
        continue;
      }
      const key = `${t.kind}:${t.id}`;
      const clampedTs = Math.min(t.deletedAt, now + MAX_FUTURE_MS);
      const prev = tombstonesByKey.get(key);
      if (!prev || clampedTs > prev.deletedAt) {
        tombstonesByKey.set(key, { id: t.id, kind: t.kind as TombstoneKind, deletedAt: clampedTs });
      }
    }
  }
  const tombstones: Tombstone[] = [...tombstonesByKey.values()]
    .sort((a, b) => b.deletedAt - a.deletedAt)
    .slice(0, 500);
  const seenCityIds = new Set<string>();
  const nextCitySuffix = new Map<string, number>();
  const weatherCities: WeatherCity[] = Array.isArray(raw.weatherCities)
    ? raw.weatherCities
        .filter(isObj)
        .map((c, i) => {
          const lat = typeof c.latitude === 'number' ? c.latitude : (c.latitude === undefined && typeof c.lat === 'number' ? c.lat : NaN);
          const lon = typeof c.longitude === 'number' ? c.longitude : (c.longitude === undefined && typeof c.lon === 'number' ? c.lon : NaN);
          return {
            id: uniqueId(c.id, 'w', i, seenCityIds, nextCitySuffix),
            name: String(c.name ?? '').trim(),
            latitude: lat,
            longitude: lon,
          };
        })
        .filter((c) => c.name.length > 0 && Number.isFinite(c.latitude) && Number.isFinite(c.longitude) && c.latitude >= -90 && c.latitude <= 90 && c.longitude >= -180 && c.longitude <= 180)
        .slice(0, 50)
    : [];
  const rawRev = raw.revision;
  const revision =
    typeof rawRev === 'number' && Number.isFinite(rawRev) && rawRev >= 1 && rawRev <= MAX_SAFE_REVISION
      ? Math.floor(rawRev)
      : 1;
  const doc: Doc = {
    schemaVersion: SCHEMA_VERSION,
    settings: cleanSettings(raw.settings, counts),
    dials,
    folders,
    todos,
    notes,
    tombstones,
    weatherCities,
    wallpaperMeta: isObj(raw.wallpaperMeta) ? { updatedAt: String(raw.wallpaperMeta.updatedAt ?? '') } : null,
    updatedAt:
      typeof raw.updatedAt === 'string' && Number.isFinite(parsedDocTs)
        ? (parsedDocTs > maxDocTs ? new Date(maxDocTs).toISOString() : raw.updatedAt)
        : new Date(now).toISOString(),
    deviceId: typeof raw.deviceId === 'string' && raw.deviceId.trim().length > 0 ? raw.deviceId : createDefaultDoc(false).deviceId,
    revision,
    ...(typeof raw.writeNonce === 'string' && raw.writeNonce.length > 0 ? { writeNonce: raw.writeNonce } : {}),
  };
  return { ok: true, doc, sanitized: counts };
}

export function normalizeForCompare(doc: Doc): string {
  const strip = (d: Doc) => {
    const copy = structuredClone(d);
    delete (copy as Partial<Doc>).updatedAt;
    delete (copy as Partial<Doc>).revision;
    delete (copy as Partial<Doc>).writeNonce;
    return copy;
  };
  return JSON.stringify(strip(doc));
}
