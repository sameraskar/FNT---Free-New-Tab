import type { Dial, Doc, Folder, Note, Settings, Todo, Tombstone, TombstoneKind, WeatherCity } from '../types';
import { DEFAULT_GLOW_COLOR, DEFAULT_SETTINGS, createDefaultDoc, letterColor } from './defaults';
import { BUILTIN_ENGINES, validateTemplate } from './engines';
import { SCHEMA_VERSION } from '../config';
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
const VALID_TOMBSTONE_KINDS = new Set<TombstoneKind>(['dial', 'folder', 'todo', 'note']);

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

function validTs(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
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
      (s as unknown as Record<string, unknown>)[k as string] = Math.min(max, Math.max(min, v));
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
    s.customEngines = raw.customEngines
      .filter(isObj)
      .map((e) => {
        const color = sanitizeColor(e.color, '#4F8DF7');
        if (typeof e.color === 'string' && color !== e.color.trim()) counts.colorsSanitised += 1;
        return {
          id: String(e.id ?? ''),
          name: String(e.name ?? 'Custom'),
          urlTemplate: String(e.urlTemplate ?? ''),
          color,
        };
      })
      .filter((e) => {
        // A template must be https and contain %s: an imported file must never
        // hand the search box a javascript: or plain-http destination.
        const ok = Boolean(e.id) && validateTemplate(e.urlTemplate);
        if (!ok) counts.enginesDropped += 1;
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
    const avgColor = typeof w.avgColor === 'string' ? sanitizeColor(w.avgColor, color) : undefined;
    const storedKeys = Array.isArray(w.storedKeys)
      ? [...new Set(w.storedKeys.filter((k): k is string => typeof k === 'string' && k.length > 0))].slice(0, 12)
      : [];
    const storedKeySet = new Set(storedKeys);
    const storedAvgColors: Record<string, string> = Object.create(null);
    if (isObj(w.storedAvgColors)) {
      for (const [k, v] of Object.entries(w.storedAvgColors)) {
        if (storedKeySet.has(k) && typeof v === 'string') storedAvgColors[k] = sanitizeColor(v, color);
      }
    }
    const rotateIntervalMinutes =
      typeof w.rotateIntervalMinutes === 'number' && Number.isFinite(w.rotateIntervalMinutes) && w.rotateIntervalMinutes >= 0
        ? Math.min(10_080, Math.round(w.rotateIntervalMinutes))
        : 0;
    const lastRotatedAt =
      typeof w.lastRotatedAt === 'number' && Number.isFinite(w.lastRotatedAt) && w.lastRotatedAt >= 0
        ? w.lastRotatedAt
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
      blur: typeof w.blur === 'number' && Number.isFinite(w.blur) ? Math.min(40, Math.max(0, w.blur)) : 0,
      dim: typeof w.dim === 'number' && Number.isFinite(w.dim) ? Math.min(80, Math.max(0, w.dim)) : 28,
      storedKeys,
      storedAvgColors,
      rotateIntervalMinutes,
      lastRotatedAt,
    };
  }
  return s;
}

export function validateDoc(raw: unknown): ValidationResult {
  if (!isObj(raw)) return { ok: false, error: 'File is not a JSON object.' };
  if (raw.schemaVersion !== SCHEMA_VERSION) {
    return { ok: false, error: `Unsupported schema version: ${String(raw.schemaVersion)}` };
  }
  if (!Array.isArray(raw.dials) || !Array.isArray(raw.folders)) {
    return { ok: false, error: 'File is missing dials or folders.' };
  }
  const now = Date.now();
  const parsedDocTs = typeof raw.updatedAt === 'string' ? Date.parse(raw.updatedAt) : NaN;
  const fallbackTs = Number.isFinite(parsedDocTs) && parsedDocTs >= 0 ? parsedDocTs : now;
  const folders: Folder[] = raw.folders
    .filter(isObj)
    .map((f, i) => ({
      id: String(f.id ?? `f-${i}`),
      title: String(f.title ?? 'Folder'),
      position: typeof f.position === 'number' && Number.isFinite(f.position) ? f.position : i,
      updatedAt: validTs(f.updatedAt, fallbackTs),
    }));
  const folderIds = new Set(folders.map((f) => f.id));
  const counts: SanitizeCounts = { ...EMPTY_SANITIZE_COUNTS };
  const dials: Dial[] = [];
  raw.dials.filter(isObj).forEach((d, i) => {
    const url = sanitizeUrl(d.url);
    if (!url) {
      // A javascript:, file: or malformed URL never becomes an anchor: the dial
      // is dropped and counted, and the rest of the document is kept.
      counts.dialsDropped += 1;
      return;
    }
    const title = String(d.title ?? 'Untitled');
    const iconData = sanitizeIconData(d.iconData) ?? undefined;
    if (typeof d.iconData === 'string' && !iconData) counts.iconsDropped += 1;
    const iconThumb = sanitizeIconData(d.iconThumb) ?? undefined;
    if (typeof d.iconThumb === 'string' && !iconThumb) counts.iconsDropped += 1;
    const color = typeof d.color === 'string' ? sanitizeColor(d.color, letterColor(title)) : undefined;
    if (typeof d.color === 'string' && color !== d.color.trim()) counts.colorsSanitised += 1;
    const createdAt = validTs(d.createdAt, fallbackTs);
    dials.push({
      id: String(d.id ?? `d-${i}`),
      title,
      url,
      folderId: typeof d.folderId === 'string' && folderIds.has(d.folderId) ? d.folderId : null,
      position: typeof d.position === 'number' && Number.isFinite(d.position) ? d.position : i,
      iconType: (['favicon', 'upload', 'letter'] as const).includes(d.iconType as never)
        ? (d.iconType as Dial['iconType'])
        : 'letter',
      iconData,
      iconThumb,
      iconSource: d.iconSource === 'user' || d.iconSource === 'backup' ? (d.iconSource as Dial['iconSource']) : undefined,
      sourceIconUrl: typeof d.sourceIconUrl === 'string' && /^https?:\/\//i.test(d.sourceIconUrl)
        ? d.sourceIconUrl
        : undefined,
      color,
      createdAt,
      updatedAt: validTs(d.updatedAt, createdAt),
    });
  });
  const todos: Todo[] = Array.isArray(raw.todos)
    ? raw.todos.filter(isObj).map((t, i) => {
        const createdAt = validTs(t.createdAt, fallbackTs);
        const dueDate = isValidDueDate(t.dueDate) ? t.dueDate : null;
        return {
          id: String(t.id ?? `t-${i}`),
          text: String(t.text ?? ''),
          done: Boolean(t.done),
          position: typeof t.position === 'number' && Number.isFinite(t.position) ? t.position : i,
          createdAt,
          updatedAt: validTs(t.updatedAt, createdAt),
          dueDate,
        };
      })
    : [];
  const notes: Note[] = Array.isArray(raw.notes)
    ? raw.notes.filter(isObj).map((n, i) => ({
        id: String(n.id ?? `n-${i}`),
        title: String(n.title ?? ''),
        body: String(n.body ?? ''),
        updatedAt: validTs(n.updatedAt, fallbackTs),
      }))
    : [];
  const tombstones: Tombstone[] = Array.isArray(raw.tombstones)
    ? raw.tombstones
        .filter(isObj)
        .filter((t): t is { id: string; kind: TombstoneKind; deletedAt: number } =>
          typeof t.id === 'string' &&
          t.id.length > 0 &&
          typeof t.kind === 'string' &&
          VALID_TOMBSTONE_KINDS.has(t.kind as TombstoneKind) &&
          typeof t.deletedAt === 'number' &&
          Number.isFinite(t.deletedAt) &&
          t.deletedAt >= 0,
        )
        .map((t) => ({ id: t.id, kind: t.kind, deletedAt: t.deletedAt }))
        .sort((a, b) => b.deletedAt - a.deletedAt)
        .slice(0, 500)
    : [];
  const weatherCities: WeatherCity[] = Array.isArray(raw.weatherCities)
    ? raw.weatherCities
        .filter(isObj)
        .map((c, i) => ({
          id: String(c.id ?? `w-${i}`),
          name: String(c.name ?? ''),
          latitude: c.latitude === undefined || c.latitude === null ? 0 : Number(c.latitude),
          longitude: c.longitude === undefined || c.longitude === null ? 0 : Number(c.longitude),
        }))
        .filter((c) => Number.isFinite(c.latitude) && Number.isFinite(c.longitude) && c.latitude >= -90 && c.latitude <= 90 && c.longitude >= -180 && c.longitude <= 180)
    : [];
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
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date().toISOString(),
    deviceId: typeof raw.deviceId === 'string' ? raw.deviceId : createDefaultDoc(false).deviceId,
    revision: typeof raw.revision === 'number' && Number.isFinite(raw.revision) && raw.revision >= 0 ? Math.floor(raw.revision) : 1,
  };
  return { ok: true, doc, sanitized: counts };
}

export function normalizeForCompare(doc: Doc): string {
  const strip = (d: Doc) => {
    const copy = structuredClone(d);
    delete (copy as Partial<Doc>).updatedAt;
    delete (copy as Partial<Doc>).revision;
    return copy;
  };
  return JSON.stringify(strip(doc));
}
