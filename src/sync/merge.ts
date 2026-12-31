import type { Dial, Doc, Folder, Note, Settings, Todo, Tombstone, TombstoneKind } from '../types';
import { DEFAULT_SETTINGS, makeStarterDials } from '../data/defaults';
import { TOMBSTONE_MAX_AGE_MS, TOMBSTONE_MAX_COUNT, pruneTombstones } from '../data/ops';
import { validateDoc } from '../data/doc';
import { MAX_ICON_DATA_URL_CHARS } from '../data/icon-cap';
import { canonicalStringify, ensureOrderKeys, sha256Hex, syncableIconForDial } from './payload';
import type {
  MergeReport,
  SyncBaseSnapshot,
  SyncContentCounts,
  SyncOrderKeys,
  SyncState,
  SyncWallpaperBlob,
} from './types';

function entityCompareShape<T extends { position?: number; iconThumb?: string }>(entity: T): unknown {
  const copy = structuredClone(entity) as Record<string, unknown>;
  // Order is compared via orderKeys, not array position.
  // iconThumb is a device-local snapshot cache stripped from sync payloads.
  delete copy.position;
  delete copy.iconThumb;
  // Normalize oversized dial icons so local high-res iconData matches the
  // syncable icon (iconThumb fallback or letter) transmitted in sync payloads.
  if ('iconType' in copy && 'url' in copy) {
    const syncable = syncableIconForDial(entity as unknown as Dial);
    if (syncable) copy.iconData = syncable;
    else delete copy.iconData;
    if (copy.iconType === 'upload' && !syncable) copy.iconType = 'letter';
  }
  return copy;
}

export function syncedWallpaperShape(settings: Settings, blobHash?: string | null): Record<string, unknown> {
  const wp = settings.wallpaper;
  return {
    mode: wp.mode,
    presetId: wp.presetId,
    gradientId: wp.gradientId,
    color: wp.color,
    avgColor: wp.avgColor ?? null,
    blur: wp.blur,
    dim: wp.dim,
    dailyWallpaper: settings.dailyWallpaper,
    randomWallpaper: settings.randomWallpaper,
    ...(wp.mode === 'image' && blobHash ? { blobHash } : {}),
  };
}

function isDefaultWallpaper(settings: Settings): boolean {
  const wp = settings.wallpaper;
  return (
    wp.mode === 'preset' &&
    (wp.presetId === 'quiet-dusk' || wp.presetId === null) &&
    wp.blur === 0 &&
    wp.dim === 28 &&
    !settings.dailyWallpaper &&
    !settings.randomWallpaper
  );
}

function applySyncedWallpaperFields(target: Settings, source: Settings, adoptedBlob?: SyncWallpaperBlob): void {
  const srcWp = source.wallpaper;
  target.wallpaper.mode = srcWp.mode;
  target.wallpaper.presetId = srcWp.presetId;
  target.wallpaper.gradientId = srcWp.gradientId;
  target.wallpaper.color = srcWp.color;
  target.wallpaper.blur = srcWp.blur;
  target.wallpaper.dim = srcWp.dim;
  target.wallpaper.avgColor = adoptedBlob?.avgColor ?? srcWp.avgColor ?? (srcWp.mode === 'color' ? srcWp.color : target.wallpaper.avgColor);
  target.dailyWallpaper = source.dailyWallpaper;
  target.randomWallpaper = source.randomWallpaper;
}

export async function hasLocalChangesSinceBase(
  doc: Doc,
  base: SyncBaseSnapshot | null,
  localOrderKeys?: SyncOrderKeys,
  wallpaperOpts?: { blobHash?: string | null; oversized?: boolean },
): Promise<boolean> {
  if (!base) return true;
  const current = await computeBaseSnapshot(doc, base.generation, localOrderKeys, wallpaperOpts?.blobHash);
  const wallpaperChanged =
    !wallpaperOpts?.oversized &&
    !(doc.settings.wallpaper.mode === 'image' && !wallpaperOpts?.blobHash) &&
    base.wallpaperHash !== undefined &&
    current.wallpaperHash !== base.wallpaperHash;
  let settingsChanged = current.settingsHash !== base.settingsHash;
  if (
    settingsChanged &&
    normalizedSettingValue(doc.settings, 'iconShadow') === DEFAULT_SETTINGS.iconShadow &&
    !(base.settingsFields && 'iconShadow' in base.settingsFields)
  ) {
    // 1.2.0 base snapshots were hashed without iconShadow; treat untouched default iconShadow as unchanged.
    const legacyShape = syncSettingsShape(doc.settings);
    delete legacyShape.iconShadow;
    const legacyHash = await sha256Hex(canonicalStringify(legacyShape));
    if (legacyHash === base.settingsHash) settingsChanged = false;
  }
  return (
    canonicalStringify(current.dials) !== canonicalStringify(base.dials) ||
    canonicalStringify(current.folders) !== canonicalStringify(base.folders) ||
    canonicalStringify(current.todos) !== canonicalStringify(base.todos) ||
    canonicalStringify(current.notes) !== canonicalStringify(base.notes) ||
    canonicalStringify(current.orderKeys) !== canonicalStringify(base.orderKeys) ||
    settingsChanged ||
    wallpaperChanged ||
    (base.weatherCitiesHash !== undefined && current.weatherCitiesHash !== base.weatherCitiesHash)
  );
}

const SYNCED_SETTING_KEYS: ReadonlyArray<keyof Settings> = [
  'columns',
  'rows',
  'iconSize',
  'spacing',
  'dialStyle',
  'showLabels',
  'roundedIcons',
  'iconShadow',
  'hoverGlow',
  'hoverGlowColor',
  'sidebarMode',
  'showSearch',
  'searchEngineId',
  'temperatureUnit',
  'theme',
  'focusMode',
  'weekStart',
  'todoSort',
  'todoCompletedCollapsed',
];

function normalizedSettingValue(settings: Settings, key: keyof Settings): unknown {
  return settings[key] ?? DEFAULT_SETTINGS[key] ?? null;
}

function syncSettingsShape(settings: Settings): Record<string, unknown> {
  // Hash only canonical synced setting keys (normalized against defaults) plus
  // customEngines so device-local fields (wallpaper, lastExportAt,
  // onboardingCompleted) and omitted default keys never cause false diffs.
  const out: Record<string, unknown> = {};
  for (const key of SYNCED_SETTING_KEYS) {
    out[key as string] = normalizedSettingValue(settings, key);
  }
  out.customEngines = settings.customEngines ?? [];
  return out;
}

export async function computeBaseSnapshot(
  doc: Doc,
  generation: number,
  orderKeys?: SyncOrderKeys,
  wallpaperBlobHash?: string | null,
): Promise<SyncBaseSnapshot> {
  const hashObj = async (v: unknown) => sha256Hex(canonicalStringify(v));
  const dials: Record<string, string> = Object.create(null);
  for (const d of doc.dials) dials[d.id] = await hashObj(entityCompareShape(d));
  const folders: Record<string, string> = Object.create(null);
  for (const f of doc.folders) folders[f.id] = await hashObj(entityCompareShape(f));
  const todos: Record<string, string> = Object.create(null);
  for (const t of doc.todos) todos[t.id] = await hashObj(entityCompareShape(t));
  const notes: Record<string, string> = Object.create(null);
  for (const n of doc.notes) notes[n.id] = await hashObj(n);
  const weatherCities: Record<string, string> = Object.create(null);
  for (const c of doc.weatherCities) weatherCities[c.id] = await hashObj(c);
  const settingsFields: Record<string, string> = Object.create(null);
  for (const key of SYNCED_SETTING_KEYS) {
    settingsFields[key] = await hashObj(normalizedSettingValue(doc.settings, key));
  }
  const customEngines: Record<string, string> = Object.create(null);
  for (const eng of doc.settings.customEngines ?? []) {
    customEngines[eng.id] = await hashObj(eng);
  }
  const wallpaperHash = await hashObj(syncedWallpaperShape(doc.settings, wallpaperBlobHash));
  return {
    generation,
    dials,
    folders,
    todos,
    notes,
    orderKeys: ensureOrderKeys(doc, orderKeys),
    settingsHash: await hashObj(syncSettingsShape(doc.settings)),
    wallpaperHash,
    settingsFields,
    customEngines,
    weatherCitiesHash: await hashObj(doc.weatherCities),
    weatherCities,
  };
}

function tombstoneMap(list: ReadonlyArray<Tombstone>): Map<string, Tombstone> {
  const map = new Map<string, Tombstone>();
  for (const t of list) {
    const key = `${t.kind}:${t.id}`;
    const prev = map.get(key);
    if (!prev || t.deletedAt > prev.deletedAt) map.set(key, t);
  }
  return map;
}

function mergeOrderKey(
  localKey: string | undefined,
  remoteKey: string | undefined,
  baseKey: string | undefined,
  preferRemote: boolean,
): string | undefined {
  if (localKey === remoteKey) return localKey;
  if (localKey && !remoteKey) return localKey;
  if (!localKey && remoteKey) return remoteKey;
  if (baseKey !== undefined) {
    const localChanged = localKey !== baseKey;
    const remoteChanged = remoteKey !== baseKey;
    if (localChanged && !remoteChanged) return localKey;
    if (remoteChanged && !localChanged) return remoteKey;
  }
  return preferRemote ? remoteKey : localKey;
}

interface EntityMergeResult<T> {
  items: T[];
  orderKeys: Record<string, string>;
}

function mergeEntityCollection<T extends { id: string; updatedAt: number; position?: number }>(
  kind: TombstoneKind,
  labelOf: (item: T) => string,
  localItems: ReadonlyArray<T>,
  remoteItems: ReadonlyArray<T>,
  baseHashes: Record<string, string> | undefined,
  localHashes: Record<string, string>,
  remoteHashes: Record<string, string>,
  tombstones: Map<string, Tombstone>,
  localOrder: Record<string, string>,
  remoteOrder: Record<string, string>,
  baseOrder: Record<string, string>,
  report: MergeReport,
  nextTombstones: Tombstone[],
  now: number,
): EntityMergeResult<T> {
  const localById = new Map(localItems.map((e) => [e.id, e]));
  const remoteById = new Map(remoteItems.map((e) => [e.id, e]));
  const ids = new Set<string>([...localById.keys(), ...remoteById.keys()]);
  for (const t of tombstones.values()) {
    if (t.kind === kind) ids.add(t.id);
  }

  const out: T[] = [];
  const outOrder: Record<string, string> = {};

  for (const id of ids) {
    const local = localById.get(id);
    const remote = remoteById.get(id);
    const tomb = tombstones.get(`${kind}:${id}`);
    const baseHash = baseHashes?.[id];

    // Both deleted (or only tombstone exists)
    if (!local && !remote) {
      if (tomb) nextTombstones.push(tomb);
      continue;
    }

    // Delete vs edit: compare tombstone.deletedAt vs surviving entity.updatedAt
    if (local && !remote) {
      if (tomb) {
        if (tomb.deletedAt >= local.updatedAt) {
          report.deleted += 1;
          nextTombstones.push(tomb);
          continue;
        }
        // Local edit is strictly newer than tombstone -> keep local edit, retain tombstone for older copies.
        out.push(structuredClone(local));
        if (localOrder[id]) outOrder[id] = localOrder[id];
        nextTombstones.push(tomb);
        continue;
      }
      if (baseHash !== undefined && localHashes[id] === baseHash) {
        // Existed at base and vanished remotely without an explicit tombstone: treat as remote delete.
        report.deleted += 1;
        nextTombstones.push({ id, kind, deletedAt: now });
        continue;
      }
      out.push(structuredClone(local));
      if (localOrder[id]) outOrder[id] = localOrder[id];
      continue;
    }

    if (!local && remote) {
      if (tomb) {
        if (tomb.deletedAt >= remote.updatedAt) {
          // Tombstone blocks resurrection of older remote copy.
          nextTombstones.push(tomb);
          continue;
        }
        // Remote edit is strictly newer than tombstone -> accept remote edit, retain tombstone.
        out.push(structuredClone(remote));
        if (remoteOrder[id]) outOrder[id] = remoteOrder[id];
        nextTombstones.push(tomb);
        report.added += 1;
        continue;
      }
      if (baseHash !== undefined && remoteHashes[id] === baseHash) {
        // Existed at base and was deleted locally; keep deleted.
        nextTombstones.push({ id, kind, deletedAt: now });
        continue;
      }
      out.push(structuredClone(remote));
      if (remoteOrder[id]) outOrder[id] = remoteOrder[id];
      report.added += 1;
      continue;
    }

    // Both exist locally and remotely
    const l = local!;
    const r = remote!;
    // Even if both objects exist, a tombstone at or newer than both wins.
    if (tomb && tomb.deletedAt >= l.updatedAt && tomb.deletedAt >= r.updatedAt) {
      report.deleted += 1;
      nextTombstones.push(tomb);
      continue;
    }

    const lHash = localHashes[id];
    const rHash = remoteHashes[id];
    const lChanged = baseHash === undefined ? true : lHash !== baseHash;
    const rChanged = baseHash === undefined ? true : rHash !== baseHash;

    let winner: T;
    let preferRemoteOrder = false;

    if (lHash === rHash) {
      winner = structuredClone(l);
      preferRemoteOrder = r.updatedAt > l.updatedAt;
    } else if (lChanged && !rChanged) {
      winner = structuredClone(l);
      preferRemoteOrder = false;
    } else if (rChanged && !lChanged) {
      winner = structuredClone(r);
      preferRemoteOrder = true;
      report.updated += 1;
    } else {
      // Both changed: newer updatedAt wins; loser listed in conflict report.
      if (r.updatedAt > l.updatedAt) {
        winner = structuredClone(r);
        preferRemoteOrder = true;
        report.updated += 1;
        report.conflictsKeptRemote += 1;
        report.conflicts.push({
          kind,
          id,
          label: labelOf(r),
          kept: 'remote',
          localUpdatedAt: l.updatedAt,
          remoteUpdatedAt: r.updatedAt,
          reason: 'Edited on both devices; kept newer remote version.',
        });
      } else {
        winner = structuredClone(l);
        preferRemoteOrder = false;
        report.conflictsKeptLocal += 1;
        report.conflicts.push({
          kind,
          id,
          label: labelOf(l),
          kept: 'local',
          localUpdatedAt: l.updatedAt,
          remoteUpdatedAt: r.updatedAt,
          reason: 'Edited on both devices; kept local version.',
        });
      }
    }

    const mergedKey = mergeOrderKey(localOrder[id], remoteOrder[id], baseOrder[id], preferRemoteOrder);
    if (mergedKey) outOrder[id] = mergedKey;
    // Preserve device-local oversized iconData (and iconThumb) when remote did not
    // supply a genuinely different new icon.
    if (preferRemoteOrder && kind === 'dial') {
      const localDial = l as unknown as Dial;
      const winDial = winner as unknown as Dial;
      const localOversized = typeof localDial.iconData === 'string' && localDial.iconData.length > MAX_ICON_DATA_URL_CHARS;
      const remoteSyncable = syncableIconForDial(winDial);
      const localSyncable = syncableIconForDial(localDial);
      if (
        localOversized &&
        remoteSyncable === localSyncable &&
        (remoteSyncable !== undefined || winDial.iconType === 'letter')
      ) {
        winDial.iconData = localDial.iconData;
        if (localDial.iconThumb) winDial.iconThumb = localDial.iconThumb;
        winDial.iconType = localDial.iconType;
        if (localDial.iconSource) winDial.iconSource = localDial.iconSource;
      } else if (localDial.iconThumb && !winDial.iconThumb && localDial.iconData === winDial.iconData) {
        winDial.iconThumb = localDial.iconThumb;
      }
    }
    out.push(winner);
  }

  return { items: out, orderKeys: outOrder };
}

function sortByOrderKey<T extends { id: string; position: number }>(
  items: T[],
  orderKeys: Record<string, string>,
): void {
  items.sort((a, b) => {
    const ka = orderKeys[a.id] ?? '';
    const kb = orderKeys[b.id] ?? '';
    if (ka !== kb) return ka < kb ? -1 : 1;
    if (a.position !== b.position) return a.position - b.position;
    return a.id.localeCompare(b.id);
  });
  items.forEach((item, i) => {
    item.position = i;
  });
}

export interface MergeDocumentsResult {
  doc: Doc;
  orderKeys: SyncOrderKeys;
  report: MergeReport;
  changed: boolean;
  adoptedWallpaperBlob?: SyncWallpaperBlob;
}

export async function mergeDocuments(
  local: Doc,
  remote: Doc,
  base: SyncBaseSnapshot | null,
  options: {
    localOrderKeys?: SyncOrderKeys;
    remoteOrderKeys?: SyncOrderKeys;
    now?: number;
    remoteWallpaperSynced?: boolean;
    remoteWallpaperBlob?: SyncWallpaperBlob;
    localWallpaperBlobHash?: string | null;
    localWallpaperOversized?: boolean;
    hadPriorBase?: boolean;
    priorBase?: SyncBaseSnapshot | null;
  } = {},
): Promise<MergeDocumentsResult> {
  const now = options.now ?? Date.now();
  const report: MergeReport = {
    at: new Date(now).toISOString(),
    added: 0,
    updated: 0,
    deleted: 0,
    conflictsKeptLocal: 0,
    conflictsKeptRemote: 0,
    conflicts: [],
  };

  const hashObj = async (v: unknown) => sha256Hex(canonicalStringify(v));
  const localOrderKeys = ensureOrderKeys(local, options.localOrderKeys);
  const remoteOrderKeys = ensureOrderKeys(remote, options.remoteOrderKeys);
  const baseOrderKeys = base?.orderKeys ?? { dials: {}, folders: {}, todos: {} };

  const localDialHashes: Record<string, string> = {};
  for (const d of local.dials) localDialHashes[d.id] = await hashObj(entityCompareShape(d));
  const remoteDialHashes: Record<string, string> = {};
  for (const d of remote.dials) remoteDialHashes[d.id] = await hashObj(entityCompareShape(d));

  const localFolderHashes: Record<string, string> = {};
  for (const f of local.folders) localFolderHashes[f.id] = await hashObj(entityCompareShape(f));
  const remoteFolderHashes: Record<string, string> = {};
  for (const f of remote.folders) remoteFolderHashes[f.id] = await hashObj(entityCompareShape(f));

  const localTodoHashes: Record<string, string> = {};
  for (const t of local.todos) localTodoHashes[t.id] = await hashObj(entityCompareShape(t));
  const remoteTodoHashes: Record<string, string> = {};
  for (const t of remote.todos) remoteTodoHashes[t.id] = await hashObj(entityCompareShape(t));

  const localNoteHashes: Record<string, string> = {};
  for (const n of local.notes) localNoteHashes[n.id] = await hashObj(n);
  const remoteNoteHashes: Record<string, string> = {};
  for (const n of remote.notes) remoteNoteHashes[n.id] = await hashObj(n);

  const combinedTombstones = tombstoneMap([...(local.tombstones ?? []), ...(remote.tombstones ?? [])]);
  const nextTombstones: Tombstone[] = [];

  const mergedFolders = mergeEntityCollection<Folder>(
    'folder',
    (f) => f.title,
    local.folders,
    remote.folders,
    base?.folders,
    localFolderHashes,
    remoteFolderHashes,
    combinedTombstones,
    localOrderKeys.folders,
    remoteOrderKeys.folders,
    baseOrderKeys.folders,
    report,
    nextTombstones,
    now,
  );
  sortByOrderKey(mergedFolders.items, mergedFolders.orderKeys);
  const validFolderIds = new Set(mergedFolders.items.map((f) => f.id));

  const mergedDials = mergeEntityCollection<Dial>(
    'dial',
    (d) => d.title,
    local.dials,
    remote.dials,
    base?.dials,
    localDialHashes,
    remoteDialHashes,
    combinedTombstones,
    localOrderKeys.dials,
    remoteOrderKeys.dials,
    baseOrderKeys.dials,
    report,
    nextTombstones,
    now,
  );
  for (const d of mergedDials.items) {
    if (d.folderId && !validFolderIds.has(d.folderId)) d.folderId = null;
  }
  // Sort dials per folder using merged order keys.
  const dialGroups = new Map<string, Dial[]>();
  for (const d of mergedDials.items) {
    const g = d.folderId ?? '__root__';
    const arr = dialGroups.get(g) ?? [];
    arr.push(d);
    dialGroups.set(g, arr);
  }
  const reorderedDials: Dial[] = [];
  for (const group of dialGroups.values()) {
    sortByOrderKey(group, mergedDials.orderKeys);
    reorderedDials.push(...group);
  }

  const mergedTodos = mergeEntityCollection<Todo>(
    'todo',
    (t) => t.text,
    local.todos,
    remote.todos,
    base?.todos,
    localTodoHashes,
    remoteTodoHashes,
    combinedTombstones,
    localOrderKeys.todos,
    remoteOrderKeys.todos,
    baseOrderKeys.todos,
    report,
    nextTombstones,
    now,
  );
  sortByOrderKey(mergedTodos.items, mergedTodos.orderKeys);

  const mergedNotes = mergeEntityCollection<Note>(
    'note',
    (n) => n.title || 'Untitled note',
    local.notes,
    remote.notes,
    base?.notes,
    localNoteHashes,
    remoteNoteHashes,
    combinedTombstones,
    {},
    {},
    {},
    report,
    nextTombstones,
    now,
  );
  mergedNotes.items.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));

  // Per-setting 3-way merge while keeping wallpaper and device-local fields untouched.
  const localSettingsHash = await hashObj(syncSettingsShape(local.settings));
  const remoteSettingsHash = await hashObj(syncSettingsShape(remote.settings));
  const localDocTs = Date.parse(local.updatedAt) || 0;
  const remoteDocTs = Date.parse(remote.updatedAt) || 0;

  const mergedSettings: Settings = structuredClone(local.settings);
  let settingsChanged = false;
  const baseFields = base?.settingsFields;
  const wholeBlobFallback = base !== null && !baseFields;
  const blobLocalChanged = base ? localSettingsHash !== base.settingsHash : true;
  const blobRemoteChanged = base ? remoteSettingsHash !== base.settingsHash : true;

  for (const key of SYNCED_SETTING_KEYS) {
    const lVal = normalizedSettingValue(local.settings, key);
    const rVal = normalizedSettingValue(remote.settings, key);
    const lHash = await hashObj(lVal);
    const rHash = await hashObj(rVal);
    if (lHash === rHash) continue;

    // A setting counts as edited on both devices only when both values differ
    // from the last synced base value (or from the default value when no base
    // exists yet, e.g. first sync).
    const defHash = await hashObj(DEFAULT_SETTINGS[key] ?? null);
    let takeRemote: boolean;
    let isConflict = false;
    if (baseFields && key in baseFields) {
      const bHash = baseFields[key];
      const lChanged = lHash !== bHash;
      const rChanged = rHash !== bHash;
      if (rChanged && !lChanged) {
        takeRemote = true;
      } else if (lChanged && !rChanged) {
        takeRemote = false;
      } else {
        isConflict = true;
        takeRemote = remoteDocTs > localDocTs;
      }
    } else if (wholeBlobFallback) {
      if (blobRemoteChanged && !blobLocalChanged) {
        takeRemote = true;
      } else if (blobLocalChanged && !blobRemoteChanged) {
        takeRemote = false;
      } else if (lHash === defHash && rHash !== defHash) {
        takeRemote = true;
      } else if (rHash === defHash && lHash !== defHash) {
        takeRemote = false;
      } else {
        isConflict = true;
        takeRemote = remoteDocTs > localDocTs;
      }
    } else if (options.hadPriorBase) {
      // Without a proven common ancestor (for example an older envelope lacking
      // ancestorHashes or multi-step divergence), report a conflict instead of
      // silently overwriting local settings.
      isConflict = true;
      takeRemote = remoteDocTs > localDocTs;
    } else if (lHash === defHash && rHash !== defHash) {
      takeRemote = true;
    } else if (rHash === defHash && lHash !== defHash) {
      takeRemote = false;
    } else {
      isConflict = true;
      takeRemote = remoteDocTs > localDocTs;
    }

    if (takeRemote) {
      (mergedSettings as unknown as Record<string, unknown>)[key] = structuredClone(rVal);
      settingsChanged = true;
    }
    if (isConflict) {
      if (takeRemote) report.conflictsKeptRemote += 1;
      else report.conflictsKeptLocal += 1;
      report.conflicts.push({
        kind: 'settings',
        id: key,
        label: key,
        kept: takeRemote ? 'remote' : 'local',
        localUpdatedAt: localDocTs,
        remoteUpdatedAt: remoteDocTs,
        reason: takeRemote
          ? 'Setting edited on both devices; kept newer remote value.'
          : 'Setting edited on both devices; kept local value.',
      });
    }
  }

  // Merge customEngines per engine id so concurrent additions on two browsers both survive.
  const baseEngines = base?.customEngines;
  const localEngineById = new Map((local.settings.customEngines ?? []).map((e) => [e.id, e]));
  const remoteEngineById = new Map((remote.settings.customEngines ?? []).map((e) => [e.id, e]));
  const engineIds = new Set<string>([...localEngineById.keys(), ...remoteEngineById.keys()]);
  const mergedEngines: Settings['customEngines'] = [];
  for (const id of engineIds) {
    const l = localEngineById.get(id);
    const r = remoteEngineById.get(id);
    if (l && r) {
      const lHash = await hashObj(l);
      const rHash = await hashObj(r);
      if (lHash === rHash) {
        mergedEngines.push(structuredClone(l));
        continue;
      }
      const bHash = baseEngines?.[id];
      let takeRemote: boolean;
      let isConflict = false;
      if (bHash !== undefined) {
        const lChanged = lHash !== bHash;
        const rChanged = rHash !== bHash;
        if (rChanged && !lChanged) takeRemote = true;
        else if (lChanged && !rChanged) takeRemote = false;
        else {
          isConflict = true;
          takeRemote = remoteDocTs > localDocTs;
        }
      } else {
        isConflict = true;
        takeRemote = remoteDocTs > localDocTs;
      }
      mergedEngines.push(structuredClone(takeRemote ? r : l));
      if (takeRemote) settingsChanged = true;
      if (isConflict) {
        if (takeRemote) report.conflictsKeptRemote += 1;
        else report.conflictsKeptLocal += 1;
        report.conflicts.push({
          kind: 'settings',
          id: `customEngine:${id}`,
          label: (takeRemote ? r : l).name || id,
          kept: takeRemote ? 'remote' : 'local',
          localUpdatedAt: localDocTs,
          remoteUpdatedAt: remoteDocTs,
          reason: takeRemote
            ? 'Custom search engine edited on both devices; kept newer remote version.'
            : 'Custom search engine edited on both devices; kept local version.',
        });
      }
      continue;
    }
    if (l && !r) {
      const engTomb = combinedTombstones.get(`customEngine:${id}`);
      const lHash = await hashObj(l);
      const untouchedSincePrior = Boolean(
        options.hadPriorBase &&
        options.priorBase?.customEngines &&
        Object.prototype.hasOwnProperty.call(options.priorBase.customEngines, id) &&
        lHash === options.priorBase.customEngines[id],
      );
      if (engTomb && (engTomb.deletedAt >= localDocTs || untouchedSincePrior)) {
        settingsChanged = true;
        nextTombstones.push(engTomb);
        continue;
      }
      if (baseEngines && Object.prototype.hasOwnProperty.call(baseEngines, id)) {
        if (lHash === baseEngines[id]) {
          settingsChanged = true;
          nextTombstones.push({ id, kind: 'customEngine', deletedAt: now });
          continue;
        }
      }
      mergedEngines.push(structuredClone(l));
      if (engTomb) nextTombstones.push(engTomb);
      continue;
    }
    if (!l && r) {
      const engTomb = combinedTombstones.get(`customEngine:${id}`);
      const rHash = await hashObj(r);
      const untouchedSincePrior = Boolean(
        options.hadPriorBase &&
        options.priorBase?.customEngines &&
        Object.prototype.hasOwnProperty.call(options.priorBase.customEngines, id) &&
        rHash === options.priorBase.customEngines[id],
      );
      if (engTomb && (engTomb.deletedAt >= remoteDocTs || untouchedSincePrior)) {
        nextTombstones.push(engTomb);
        continue;
      }
      if (baseEngines && Object.prototype.hasOwnProperty.call(baseEngines, id)) {
        if (rHash === baseEngines[id]) {
          nextTombstones.push({ id, kind: 'customEngine', deletedAt: now });
          continue;
        }
      }
      mergedEngines.push(structuredClone(r));
      if (engTomb) nextTombstones.push(engTomb);
      settingsChanged = true;
    }
  }
  for (const [k, t] of combinedTombstones.entries()) {
    if (k.startsWith('customEngine:') && !engineIds.has(t.id)) {
      nextTombstones.push(t);
    }
  }
  mergedSettings.customEngines = mergedEngines;

  // Merge synced wallpaper settings (and <= 1.5 MB image blob) when remote differs.
  // intentionally synced wallpaper. 1.2.0 envelopes or skipped > 1.5 MB images leave
  // local wallpaper completely untouched.
  const localWpHash = await hashObj(syncedWallpaperShape(local.settings, options.localWallpaperBlobHash));
  let adoptedWallpaperBlob: SyncWallpaperBlob | undefined;
  let wallpaperChanged = false;
  if (
    options.remoteWallpaperSynced === true &&
    !options.localWallpaperOversized &&
    !(remote.settings.wallpaper.mode === 'image' && !options.remoteWallpaperBlob)
  ) {
    const remoteWpHash = await hashObj(syncedWallpaperShape(remote.settings, options.remoteWallpaperBlob?.hash ?? null));
    if (localWpHash !== remoteWpHash) {
      let takeRemoteWp: boolean;
      let isWpConflict = false;
      const baseWpHash = base?.wallpaperHash;
      if (baseWpHash !== undefined) {
        const lChanged = localWpHash !== baseWpHash;
        const rChanged = remoteWpHash !== baseWpHash;
        if (rChanged && !lChanged) takeRemoteWp = true;
        else if (lChanged && !rChanged) takeRemoteWp = false;
        else {
          isWpConflict = true;
          takeRemoteWp = remoteDocTs > localDocTs;
        }
      } else if (options.hadPriorBase) {
        // Without a proven common ancestor, report a wallpaper conflict instead
        // of silently overwriting local wallpaper state.
        isWpConflict = true;
        takeRemoteWp = remoteDocTs > localDocTs;
      } else if (isDefaultWallpaper(local.settings) && isDefaultWallpaper(remote.settings)) {
        takeRemoteWp = false;
      } else if (isDefaultWallpaper(local.settings) && !isDefaultWallpaper(remote.settings)) {
        takeRemoteWp = true;
      } else if (!isDefaultWallpaper(local.settings) && isDefaultWallpaper(remote.settings)) {
        takeRemoteWp = false;
      } else {
        isWpConflict = true;
        takeRemoteWp = remoteDocTs > localDocTs;
      }
      if (takeRemoteWp) {
        applySyncedWallpaperFields(mergedSettings, remote.settings, options.remoteWallpaperBlob);
        if (remote.settings.wallpaper.mode === 'image' && options.remoteWallpaperBlob) {
          adoptedWallpaperBlob = options.remoteWallpaperBlob;
        }
        wallpaperChanged = true;
        settingsChanged = true;
      }
      if (isWpConflict) {
        if (takeRemoteWp) report.conflictsKeptRemote += 1;
        else report.conflictsKeptLocal += 1;
        report.conflicts.push({
          kind: 'settings',
          id: 'wallpaper',
          label: 'Wallpaper',
          kept: takeRemoteWp ? 'remote' : 'local',
          localUpdatedAt: localDocTs,
          remoteUpdatedAt: remoteDocTs,
          reason: takeRemoteWp
            ? 'Wallpaper changed on both devices; kept newer remote wallpaper.'
            : 'Wallpaper changed on both devices; kept local wallpaper.',
        });
      }
    }
  }

  if (settingsChanged) report.updated += 1;

  // Base-aware 3-way merge of weather cities so deletions sync and do not resurrect.
  const localCitiesHash = await hashObj(local.weatherCities);
  const baseCities = base?.weatherCities;
  const localCityById = new Map(local.weatherCities.map((c) => [c.id, c]));
  const remoteCityById = new Map(remote.weatherCities.map((c) => [c.id, c]));
  const cityIds = new Set<string>([...localCityById.keys(), ...remoteCityById.keys()]);
  const mergedCities: Doc['weatherCities'] = [];
  for (const id of cityIds) {
    const l = localCityById.get(id);
    const r = remoteCityById.get(id);
    if (l && r) {
      if (baseCities && id in baseCities) {
        const lHash = await hashObj(l);
        const rHash = await hashObj(r);
        const bHash = baseCities[id];
        if (rHash !== bHash && lHash === bHash) {
          mergedCities.push(structuredClone(r));
          report.updated += 1;
        } else {
          mergedCities.push(structuredClone(l));
        }
      } else {
        mergedCities.push(structuredClone(l));
      }
      continue;
    }
    if (l && !r) {
      const cityTomb = combinedTombstones.get(`weatherCity:${id}`);
      const lHash = await hashObj(l);
      const untouchedSincePrior = Boolean(
        options.hadPriorBase &&
        options.priorBase?.weatherCities &&
        Object.prototype.hasOwnProperty.call(options.priorBase.weatherCities, id) &&
        lHash === options.priorBase.weatherCities[id],
      );
      if (cityTomb && (cityTomb.deletedAt >= localDocTs || untouchedSincePrior)) {
        report.deleted += 1;
        nextTombstones.push(cityTomb);
        continue;
      }
      if (baseCities && Object.prototype.hasOwnProperty.call(baseCities, id)) {
        if (lHash === baseCities[id]) {
          // Deleted on remote, unchanged locally: keep deleted.
          report.deleted += 1;
          nextTombstones.push({ id, kind: 'weatherCity', deletedAt: now });
          continue;
        }
      }
      mergedCities.push(structuredClone(l));
      if (cityTomb) nextTombstones.push(cityTomb);
      continue;
    }
    if (!l && r) {
      const cityTomb = combinedTombstones.get(`weatherCity:${id}`);
      const rHash = await hashObj(r);
      const untouchedSincePrior = Boolean(
        options.hadPriorBase &&
        options.priorBase?.weatherCities &&
        Object.prototype.hasOwnProperty.call(options.priorBase.weatherCities, id) &&
        rHash === options.priorBase.weatherCities[id],
      );
      if (cityTomb && (cityTomb.deletedAt >= remoteDocTs || untouchedSincePrior)) {
        nextTombstones.push(cityTomb);
        continue;
      }
      if (baseCities && Object.prototype.hasOwnProperty.call(baseCities, id)) {
        if (rHash === baseCities[id]) {
          // Deleted locally, unchanged remotely: do not resurrect.
          nextTombstones.push({ id, kind: 'weatherCity', deletedAt: now });
          continue;
        }
      }
      mergedCities.push(structuredClone(r));
      if (cityTomb) nextTombstones.push(cityTomb);
      report.added += 1;
    }
  }
  for (const [k, t] of combinedTombstones.entries()) {
    if (k.startsWith('weatherCity:') && !cityIds.has(t.id)) {
      nextTombstones.push(t);
    }
  }

  const nextDoc: Doc = {
    schemaVersion: local.schemaVersion,
    settings: mergedSettings,
    dials: reorderedDials,
    folders: mergedFolders.items,
    todos: mergedTodos.items,
    notes: mergedNotes.items,
    tombstones: nextTombstones
      .filter((t) => t.deletedAt >= now - TOMBSTONE_MAX_AGE_MS)
      .sort((a, b) => b.deletedAt - a.deletedAt)
      .slice(0, TOMBSTONE_MAX_COUNT),
    weatherCities: mergedCities,
    wallpaperMeta: local.wallpaperMeta,
    updatedAt: new Date(now).toISOString(),
    deviceId: local.deviceId,
    revision: Math.max(local.revision, remote.revision) + 1,
  };
  pruneTombstones(nextDoc, now);
  const checked = validateDoc(nextDoc);
  const safeDoc = checked.ok && checked.doc ? checked.doc : nextDoc;

  const finalOrderKeys: SyncOrderKeys = {
    dials: mergedDials.orderKeys,
    folders: mergedFolders.orderKeys,
    todos: mergedTodos.orderKeys,
  };

  const afterCitiesHash = await hashObj(safeDoc.weatherCities);
  const afterWpHash = await hashObj(
    syncedWallpaperShape(safeDoc.settings, adoptedWallpaperBlob?.hash ?? options.localWallpaperBlobHash),
  );
  const changed =
    report.added > 0 ||
    report.updated > 0 ||
    report.deleted > 0 ||
    wallpaperChanged ||
    localWpHash !== afterWpHash ||
    localCitiesHash !== afterCitiesHash ||
    canonicalStringify(localOrderKeys) !== canonicalStringify(ensureOrderKeys(safeDoc, finalOrderKeys)) ||
    local.dials.length !== safeDoc.dials.length ||
    local.folders.length !== safeDoc.folders.length ||
    local.todos.length !== safeDoc.todos.length ||
    local.notes.length !== safeDoc.notes.length ||
    localSettingsHash !== await hashObj(syncSettingsShape(safeDoc.settings));

  return {
    doc: safeDoc,
    orderKeys: ensureOrderKeys(safeDoc, finalOrderKeys),
    report,
    changed,
    ...(adoptedWallpaperBlob ? { adoptedWallpaperBlob } : {}),
  };
}

export function countDocContent(doc: Doc): SyncContentCounts {
  return {
    dials: doc.dials.length,
    folders: doc.folders.length,
    notes: doc.notes.length,
    todos: doc.todos.length,
    weatherCities: doc.weatherCities.length,
  };
}

export function hasDocContent(doc: Doc): boolean {
  const c = countDocContent(doc);
  return c.dials > 0 || c.folders > 0 || c.notes > 0 || c.todos > 0 || c.weatherCities > 0;
}

/**
 * Returns true when `doc` contains only the untouched default starter dials from
 * a fresh install (no user folders, notes, to-dos, weather cities, custom search
 * engines, tombstones, or edited/added/removed starter dials).
 */
export function isUntouchedStarterDoc(doc: Doc): boolean {
  if (
    doc.folders.length > 0 ||
    doc.todos.length > 0 ||
    doc.notes.length > 0 ||
    doc.weatherCities.length > 0 ||
    doc.tombstones.length > 0 ||
    (doc.settings.customEngines?.length ?? 0) > 0
  ) {
    return false;
  }
  const starters = makeStarterDials();
  if (doc.dials.length !== starters.length) return false;
  const byId = new Map(doc.dials.map((d) => [d.id, d]));
  for (const starter of starters) {
    const actual = byId.get(starter.id);
    if (!actual) return false;
    if (
      actual.title !== starter.title ||
      actual.url !== starter.url ||
      actual.folderId !== null ||
      actual.iconType !== starter.iconType ||
      actual.iconData !== undefined
    ) {
      return false;
    }
  }
  return true;
}

/**
 * First-sync Merge vs Replace choice appears ONLY on the first connection to an
 * existing sync envelope when both this browser and the synced copy have content.
 */
export function shouldPromptFirstSyncChoice(
  localDoc: Doc,
  remoteDoc: Doc,
  state: Pick<SyncState, 'lastGeneration' | 'lastEnvelopeHash'>,
): boolean {
  if (state.lastGeneration > 0 || state.lastEnvelopeHash !== null) return false;
  return hasDocContent(localDoc) && hasDocContent(remoteDoc);
}

/**
 * Replaces local dials, folders, notes, to-dos, weather cities and synced settings
 * with an exact copy of `remote`, while keeping device-local identity and storage
 * metadata intact.
 */
export async function buildReplacedDoc(
  local: Doc,
  remote: Doc,
  remoteOrderKeys?: SyncOrderKeys,
  now = Date.now(),
  wallpaperOpts?: {
    remoteWallpaperSynced?: boolean;
    remoteWallpaperBlob?: SyncWallpaperBlob;
    localWallpaperBlobHash?: string | null;
  },
): Promise<MergeDocumentsResult> {
  const hashObj = async (v: unknown) => sha256Hex(canonicalStringify(v));

  const nextSettings: Settings = structuredClone(local.settings);
  for (const key of SYNCED_SETTING_KEYS) {
    (nextSettings as unknown as Record<string, unknown>)[key] = structuredClone(remote.settings[key]);
  }
  nextSettings.customEngines = structuredClone(remote.settings.customEngines ?? []);
  nextSettings.onboardingCompleted = true;

  let adoptedWallpaperBlob: SyncWallpaperBlob | undefined;
  if (
    wallpaperOpts?.remoteWallpaperSynced === true &&
    !(remote.settings.wallpaper.mode === 'image' && !wallpaperOpts.remoteWallpaperBlob)
  ) {
    applySyncedWallpaperFields(nextSettings, remote.settings, wallpaperOpts.remoteWallpaperBlob);
    if (remote.settings.wallpaper.mode === 'image' && wallpaperOpts.remoteWallpaperBlob) {
      adoptedWallpaperBlob = wallpaperOpts.remoteWallpaperBlob;
    }
  }

  const nextDoc: Doc = {
    schemaVersion: local.schemaVersion,
    settings: nextSettings,
    dials: structuredClone(remote.dials),
    folders: structuredClone(remote.folders),
    todos: structuredClone(remote.todos),
    notes: structuredClone(remote.notes),
    tombstones: structuredClone(remote.tombstones ?? []),
    weatherCities: structuredClone(remote.weatherCities ?? []),
    wallpaperMeta: local.wallpaperMeta,
    updatedAt: new Date(now).toISOString(),
    deviceId: local.deviceId,
    revision: Math.max(local.revision, remote.revision) + 1,
  };
  pruneTombstones(nextDoc, now);
  const checked = validateDoc(nextDoc);
  const safeDoc = checked.ok && checked.doc ? checked.doc : nextDoc;

  const finalOrderKeys = ensureOrderKeys(safeDoc, remoteOrderKeys);

  const countDiff = <T extends { id: string }>(loc: ReadonlyArray<T>, rem: ReadonlyArray<T>) => {
    const locIds = new Set(loc.map((x) => x.id));
    const remIds = new Set(rem.map((x) => x.id));
    let added = 0;
    let deleted = 0;
    for (const id of remIds) if (!locIds.has(id)) added += 1;
    for (const id of locIds) if (!remIds.has(id)) deleted += 1;
    return { added, deleted };
  };

  const dDiff = countDiff(local.dials, safeDoc.dials);
  const fDiff = countDiff(local.folders, safeDoc.folders);
  const tDiff = countDiff(local.todos, safeDoc.todos);
  const nDiff = countDiff(local.notes, safeDoc.notes);
  const wDiff = countDiff(local.weatherCities, safeDoc.weatherCities);

  const localShapeHash = await hashObj({
    dials: local.dials.map((d) => entityCompareShape(d)),
    folders: local.folders.map((f) => entityCompareShape(f)),
    todos: local.todos.map((t) => entityCompareShape(t)),
    notes: local.notes,
    weatherCities: local.weatherCities,
    settings: syncSettingsShape(local.settings),
    wallpaper: syncedWallpaperShape(local.settings, wallpaperOpts?.localWallpaperBlobHash),
  });
  const nextShapeHash = await hashObj({
    dials: safeDoc.dials.map((d) => entityCompareShape(d)),
    folders: safeDoc.folders.map((f) => entityCompareShape(f)),
    todos: safeDoc.todos.map((t) => entityCompareShape(t)),
    notes: safeDoc.notes,
    weatherCities: safeDoc.weatherCities,
    settings: syncSettingsShape(safeDoc.settings),
    wallpaper: syncedWallpaperShape(safeDoc.settings, adoptedWallpaperBlob?.hash ?? wallpaperOpts?.localWallpaperBlobHash),
  });

  const report: MergeReport = {
    at: new Date(now).toISOString(),
    added: dDiff.added + fDiff.added + tDiff.added + nDiff.added + wDiff.added,
    updated: localShapeHash !== nextShapeHash ? 1 : 0,
    deleted: dDiff.deleted + fDiff.deleted + tDiff.deleted + nDiff.deleted + wDiff.deleted,
    conflictsKeptLocal: 0,
    conflictsKeptRemote: 0,
    conflicts: [],
  };

  return {
    doc: safeDoc,
    orderKeys: finalOrderKeys,
    report,
    changed: localShapeHash !== nextShapeHash,
    ...(adoptedWallpaperBlob ? { adoptedWallpaperBlob } : {}),
  };
}
