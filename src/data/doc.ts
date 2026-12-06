import type { Dial, Doc, Folder, Note, Settings, Todo, WeatherCity } from '../types';
import { DEFAULT_SETTINGS, createDefaultDoc } from './defaults';
import { SCHEMA_VERSION } from '../config';

export interface ValidationResult {
  ok: boolean;
  doc?: Doc;
  error?: string;
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function cleanSettings(raw: unknown): Settings {
  const s = { ...DEFAULT_SETTINGS, wallpaper: { ...DEFAULT_SETTINGS.wallpaper } };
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
  if (typeof raw.hoverGlow === 'boolean') s.hoverGlow = raw.hoverGlow;
  if (raw.sidebarMode === 'always' || raw.sidebarMode === 'auto' || raw.sidebarMode === 'hidden') {
    s.sidebarMode = raw.sidebarMode;
  }
  if (typeof raw.showSearch === 'boolean') s.showSearch = raw.showSearch;
  if (typeof raw.searchEngineId === 'string') s.searchEngineId = raw.searchEngineId;
  if (typeof raw.temperatureUnit === 'string' && raw.temperatureUnit === 'f') s.temperatureUnit = 'f';
  if (typeof raw.dailyWallpaper === 'boolean') s.dailyWallpaper = raw.dailyWallpaper;
  if (typeof raw.randomWallpaper === 'boolean') s.randomWallpaper = raw.randomWallpaper;
  if (typeof raw.lastExportAt === 'string') s.lastExportAt = raw.lastExportAt;
  if (Array.isArray(raw.customEngines)) {
    s.customEngines = raw.customEngines
      .filter(isObj)
      .map((e) => ({
        id: String(e.id ?? ''),
        name: String(e.name ?? 'Custom'),
        urlTemplate: String(e.urlTemplate ?? ''),
        color: String(e.color ?? '#4F8DF7'),
      }))
      .filter((e) => e.id && e.urlTemplate.includes('%s'));
  }
  if (isObj(raw.wallpaper)) {
    const w = raw.wallpaper;
    s.wallpaper = {
      mode: (['preset', 'color', 'gradient', 'image'] as const).includes(w.mode as never)
        ? (w.mode as Settings['wallpaper']['mode'])
        : 'preset',
      presetId: typeof w.presetId === 'string' ? w.presetId : null,
      gradientId: typeof w.gradientId === 'string' ? w.gradientId : null,
      color: typeof w.color === 'string' ? w.color : '#121417',
      imageKey: typeof w.imageKey === 'string' ? w.imageKey : null,
      blur: typeof w.blur === 'number' ? Math.min(40, Math.max(0, w.blur)) : 0,
      dim: typeof w.dim === 'number' ? Math.min(80, Math.max(0, w.dim)) : 28,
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
  const folders: Folder[] = raw.folders
    .filter(isObj)
    .map((f, i) => ({
      id: String(f.id ?? `f-${i}`),
      title: String(f.title ?? 'Folder'),
      position: typeof f.position === 'number' ? f.position : i,
    }));
  const folderIds = new Set(folders.map((f) => f.id));
  const dials: Dial[] = raw.dials
    .filter(isObj)
    .map((d, i) => ({
      id: String(d.id ?? `d-${i}`),
      title: String(d.title ?? 'Untitled'),
      url: String(d.url ?? ''),
      folderId: typeof d.folderId === 'string' && folderIds.has(d.folderId) ? d.folderId : null,
      position: typeof d.position === 'number' ? d.position : i,
      iconType: (['favicon', 'upload', 'letter'] as const).includes(d.iconType as never)
        ? (d.iconType as Dial['iconType'])
        : 'letter',
      iconData: typeof d.iconData === 'string' ? d.iconData : undefined,
      iconThumb: typeof d.iconThumb === 'string' ? d.iconThumb : undefined,
      iconSource: d.iconSource === 'user' || d.iconSource === 'backup' ? (d.iconSource as Dial['iconSource']) : undefined,
      sourceIconUrl: typeof d.sourceIconUrl === 'string' && /^https?:\/\//i.test(d.sourceIconUrl)
        ? d.sourceIconUrl
        : undefined,
      color: typeof d.color === 'string' ? d.color : undefined,
      createdAt: typeof d.createdAt === 'number' ? d.createdAt : Date.now(),
    }))
    .filter((d) => d.url.length > 0);
  const todos: Todo[] = Array.isArray(raw.todos)
    ? raw.todos.filter(isObj).map((t, i) => ({
        id: String(t.id ?? `t-${i}`),
        text: String(t.text ?? ''),
        done: Boolean(t.done),
        position: typeof t.position === 'number' ? t.position : i,
        createdAt: typeof t.createdAt === 'number' ? t.createdAt : Date.now(),
      }))
    : [];
  const notes: Note[] = Array.isArray(raw.notes)
    ? raw.notes.filter(isObj).map((n, i) => ({
        id: String(n.id ?? `n-${i}`),
        title: String(n.title ?? ''),
        body: String(n.body ?? ''),
        updatedAt: typeof n.updatedAt === 'number' ? n.updatedAt : Date.now(),
      }))
    : [];
  const weatherCities: WeatherCity[] = Array.isArray(raw.weatherCities)
    ? raw.weatherCities.filter(isObj).map((c, i) => ({
        id: String(c.id ?? `w-${i}`),
        name: String(c.name ?? ''),
        latitude: Number(c.latitude ?? 0),
        longitude: Number(c.longitude ?? 0),
      }))
    : [];
  const doc: Doc = {
    schemaVersion: SCHEMA_VERSION,
    settings: cleanSettings(raw.settings),
    dials,
    folders,
    todos,
    notes,
    weatherCities,
    wallpaperMeta: isObj(raw.wallpaperMeta) ? { updatedAt: String(raw.wallpaperMeta.updatedAt ?? '') } : null,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date().toISOString(),
    deviceId: typeof raw.deviceId === 'string' ? raw.deviceId : createDefaultDoc(false).deviceId,
    revision: typeof raw.revision === 'number' ? raw.revision : 1,
  };
  return { ok: true, doc };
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
