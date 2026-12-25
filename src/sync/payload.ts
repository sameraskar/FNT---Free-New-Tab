import type { Dial, Doc } from '../types';
import { sanitizeIconData, validateDoc } from '../data/doc';
import { MAX_ICON_DATA_URL_CHARS } from '../data/icon-cap';
import { migrateRawDoc } from '../data/migrate';
import {
  EMPTY_SYNC_ORDER_KEYS,
  SYNC_FORMAT_VERSION,
  SYNC_MAX_ANCESTOR_HASHES,
  type StrippedSyncDial,
  type SyncOrderKeys,
  type SyncPayload,
} from './types';

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Deterministic JSON serialisation with sorted object keys. */
export function canonicalStringify(value: unknown): string {
  if (value === undefined) return 'null';
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalStringify(item)).join(',')}]`;
  }
  if (isObj(value)) {
    const keys = Object.keys(value)
      .filter((k) => value[k] !== undefined)
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalStringify(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export async function sha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

const RANK_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const RANK_BASE = RANK_ALPHABET.length;

export function makeOrderKey(index: number): string {
  const n = (Math.max(0, Math.floor(index)) + 1) * 1000;
  return `${String(n).padStart(8, '0')}`;
}

export function ensureOrderKeys(doc: Doc, existing?: SyncOrderKeys): SyncOrderKeys {
  const out: SyncOrderKeys = {
    dials: {},
    folders: {},
    todos: {},
  };

  const dialGroups = new Map<string, Dial[]>();
  for (const d of doc.dials) {
    const g = d.folderId ?? '__root__';
    const arr = dialGroups.get(g) ?? [];
    arr.push(d);
    dialGroups.set(g, arr);
  }
  for (const group of dialGroups.values()) {
    group.sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));
    group.forEach((d, idx) => {
      out.dials[d.id] = existing?.dials[d.id] ?? makeOrderKey(idx);
    });
  }

  [...doc.folders]
    .sort((a, b) => a.position - b.position || a.id.localeCompare(b.id))
    .forEach((f, idx) => {
      out.folders[f.id] = existing?.folders[f.id] ?? makeOrderKey(idx);
    });

  [...doc.todos]
    .sort((a, b) => a.position - b.position || a.id.localeCompare(b.id))
    .forEach((t, idx) => {
      out.todos[t.id] = existing?.todos[t.id] ?? makeOrderKey(idx);
    });

  return out;
}

/**
 * Reconciles lexicographic order keys with each group's current array `position`.
 * Keeps existing base keys for the longest strictly increasing subsequence of
 * items (so untouched items keep their keys during concurrent reorders) and
 * assigns midpoint keys only to newly added or locally moved items.
 */
function reconcileGroupOrderKeys<T extends { id: string; position: number }>(
  items: ReadonlyArray<T>,
  baseMap: Record<string, string> | undefined,
  out: Record<string, string>,
): void {
  const sorted = [...items].sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));
  if (sorted.length === 0) return;

  // Positions inside `sorted` that already have a base order key.
  const keyedIndices: number[] = [];
  const keyedVals: string[] = [];
  for (let i = 0; i < sorted.length; i += 1) {
    const k = baseMap?.[sorted[i].id];
    if (typeof k === 'string' && k.length > 0) {
      keyedIndices.push(i);
      keyedVals.push(k);
    }
  }

  // Strictly increasing LIS over keyedVals (by ASCII code-unit order).
  const inLis = new Set<number>();
  if (keyedVals.length > 0) {
    const len = keyedVals.length;
    const dp = new Array<number>(len).fill(1);
    const prev = new Array<number>(len).fill(-1);
    let bestIdx = 0;
    for (let i = 1; i < len; i += 1) {
      for (let j = 0; j < i; j += 1) {
        if (keyedVals[j] < keyedVals[i] && dp[j] + 1 > dp[i]) {
          dp[i] = dp[j] + 1;
          prev[i] = j;
        }
      }
      if (dp[i] > dp[bestIdx]) bestIdx = i;
    }
    let cur = bestIdx;
    while (cur >= 0) {
      inLis.add(keyedIndices[cur]);
      cur = prev[cur];
    }
  }

  // Precompute the anchor key for each position in `sorted`.
  const assigned = new Array<string>(sorted.length);
  for (const idx of inLis) {
    assigned[idx] = baseMap![sorted[idx].id];
  }

  let i = 0;
  while (i < sorted.length) {
    if (assigned[i]) {
      out[sorted[i].id] = assigned[i];
      i += 1;
      continue;
    }
    let j = i;
    while (j < sorted.length && !assigned[j]) j += 1;
    let leftKey = i > 0 ? assigned[i - 1] : '';
    const rightKey = j < sorted.length ? assigned[j] : '';
    for (let k = i; k < j; k += 1) {
      const nextKey = !leftKey && !rightKey ? makeOrderKey(k) : midpointOrderKey(leftKey, rightKey);
      assigned[k] = nextKey;
      out[sorted[k].id] = nextKey;
      leftKey = nextKey;
    }
    i = j;
  }
}

export function reconcileOrderKeys(doc: Doc, baseOrderKeys?: SyncOrderKeys): SyncOrderKeys {
  const out: SyncOrderKeys = {
    dials: {},
    folders: {},
    todos: {},
  };

  const dialGroups = new Map<string, Dial[]>();
  for (const d of doc.dials) {
    const g = d.folderId ?? '__root__';
    const arr = dialGroups.get(g) ?? [];
    arr.push(d);
    dialGroups.set(g, arr);
  }
  for (const group of dialGroups.values()) {
    reconcileGroupOrderKeys(group, baseOrderKeys?.dials, out.dials);
  }
  reconcileGroupOrderKeys(doc.folders, baseOrderKeys?.folders, out.folders);
  reconcileGroupOrderKeys(doc.todos, baseOrderKeys?.todos, out.todos);
  return out;
}

/** Computes a lexicographic order key strictly between `before` and `after`. */
export function midpointOrderKey(before?: string, after?: string): string {
  const a = before ?? '';
  const b = after ?? '';
  let prefix = '';
  let unconstrainedAbove = false;
  const maxLen = Math.max(a.length, b.length) + 16;
  for (let i = 0; i < maxLen; i += 1) {
    const ca = i < a.length ? Math.max(0, RANK_ALPHABET.indexOf(a[i])) : 0;
    const cb = !unconstrainedAbove && i < b.length
      ? Math.max(0, RANK_ALPHABET.indexOf(b[i]))
      : RANK_BASE;
    if (ca === cb) {
      prefix += RANK_ALPHABET[ca];
      continue;
    }
    if (cb - ca > 1) {
      const mid = Math.floor((ca + cb) / 2);
      return prefix + RANK_ALPHABET[mid];
    }
    // cb - ca === 1: lock in ca and continue past `a` with no upper bound.
    prefix += RANK_ALPHABET[ca];
    unconstrainedAbove = true;
  }
  return `${prefix}V`;
}

/**
 * Returns the best dial icon data URL that fits within the sync cap.
 * Falls back to iconThumb when iconData is oversized (for example 1.0.8 profiles).
 */
export function syncableIconForDial(dial: Dial): string | undefined {
  if (dial.iconData) {
    const safeIcon = sanitizeIconData(dial.iconData);
    if (safeIcon && safeIcon.length <= MAX_ICON_DATA_URL_CHARS) return safeIcon;
  }
  if (dial.iconThumb) {
    const safeThumb = sanitizeIconData(dial.iconThumb);
    if (safeThumb && safeThumb.length <= MAX_ICON_DATA_URL_CHARS) return safeThumb;
  }
  return undefined;
}

export async function buildSyncPayload(
  doc: Doc,
  existingOrderKeys?: SyncOrderKeys,
  ancestorHashes?: ReadonlyArray<string>,
): Promise<SyncPayload> {
  const clone = structuredClone(doc);
  const icons: Record<string, string> = {};
  const strippedDials: StrippedSyncDial[] = [];

  for (const dial of clone.dials) {
    let iconHash: string | undefined;
    const syncableIcon = syncableIconForDial(dial);
    if (syncableIcon) {
      iconHash = await sha256Hex(syncableIcon);
      icons[iconHash] = syncableIcon;
    }
    const emitIconType = dial.iconType === 'upload' && !syncableIcon ? 'letter' : dial.iconType;
    strippedDials.push({
      id: dial.id,
      title: dial.title,
      url: dial.url,
      folderId: dial.folderId,
      position: dial.position,
      iconType: emitIconType,
      ...(iconHash ? { iconHash } : {}),
      ...(dial.iconSource ? { iconSource: dial.iconSource } : {}),
      ...(dial.sourceIconUrl ? { sourceIconUrl: dial.sourceIconUrl } : {}),
      ...(dial.color ? { color: dial.color } : {}),
      createdAt: dial.createdAt,
      updatedAt: dial.updatedAt,
    });
  }

  // Wallpapers stay local and are excluded from sync payloads.
  if (clone.settings.wallpaper.mode === 'image') {
    clone.settings.wallpaper.mode = 'preset';
  }
  clone.settings.wallpaper.imageKey = null;
  clone.settings.wallpaper.storedKeys = [];
  clone.settings.wallpaper.storedAvgColors = {};
  clone.settings.wallpaper.lastRotatedAt = null;
  delete clone.settings.wallpaper.avgColor;
  clone.settings.lastExportAt = null;

  const orderKeys = ensureOrderKeys(doc, existingOrderKeys);
  const cleanAncestors = ancestorHashes
    ? [...new Set(ancestorHashes.filter((h): h is string => typeof h === 'string' && /^[0-9a-f]{16,128}$/i.test(h)))].slice(0, SYNC_MAX_ANCESTOR_HASHES)
    : [];
  const { dials: _d, wallpaperMeta: _w, ...rest } = clone;
  return {
    formatVersion: SYNC_FORMAT_VERSION,
    doc: {
      ...rest,
      dials: strippedDials,
      wallpaperMeta: null,
    },
    icons,
    orderKeys,
    ...(cleanAncestors.length > 0 ? { ancestorHashes: cleanAncestors } : {}),
  };
}

export async function hydrateAndValidateSyncPayload(
  raw: unknown,
): Promise<{ ok: true; doc: Doc; orderKeys: SyncOrderKeys; ancestorHashes: string[] } | { ok: false; error: string }> {
  if (!isObj(raw)) return { ok: false, error: 'Sync payload is not a JSON object.' };
  if (raw.formatVersion !== SYNC_FORMAT_VERSION) {
    return { ok: false, error: `Unsupported sync payload version: ${String(raw.formatVersion)}.` };
  }
  if (!isObj(raw.doc) || !Array.isArray(raw.doc.dials) || !Array.isArray(raw.doc.folders)) {
    return { ok: false, error: 'Sync payload is missing document dials or folders.' };
  }
  const rawIcons = isObj(raw.icons) ? raw.icons : {};
  const verifiedIcons = new Map<string, string>();
  for (const [hash, value] of Object.entries(rawIcons)) {
    if (typeof value !== 'string') continue;
    const safe = sanitizeIconData(value);
    if (!safe || safe.length > MAX_ICON_DATA_URL_CHARS) continue;
    const actualHash = await sha256Hex(safe);
    if (actualHash === hash) verifiedIcons.set(hash, safe);
  }

  const rehydratedDials = raw.doc.dials.map((item) => {
    if (!isObj(item)) return item;
    const { iconHash, ...rest } = item;
    const iconData = typeof iconHash === 'string' ? verifiedIcons.get(iconHash) : undefined;
    return {
      ...rest,
      ...(iconData ? { iconData } : {}),
    };
  });

  const candidateDoc = {
    ...raw.doc,
    dials: rehydratedDials,
    wallpaperMeta: null,
  };
  const migrated = migrateRawDoc(candidateDoc);
  if (!migrated.ok) {
    return { ok: false, error: migrated.error };
  }
  const checked = validateDoc(migrated.doc);
  if (!checked.ok || !checked.doc) {
    return { ok: false, error: checked.error ?? 'Inbound sync payload failed validation.' };
  }

  const rawKeys = isObj(raw.orderKeys) ? raw.orderKeys : EMPTY_SYNC_ORDER_KEYS;
  const pickMap = (src: unknown): Record<string, string> => {
    if (!isObj(src)) return {};
    const res: Record<string, string> = {};
    for (const [k, v] of Object.entries(src)) {
      if (typeof v === 'string') res[k] = v;
    }
    return res;
  };
  const orderKeys: SyncOrderKeys = {
    dials: pickMap(rawKeys.dials),
    folders: pickMap(rawKeys.folders),
    todos: pickMap(rawKeys.todos),
  };
  const ancestorHashes = Array.isArray(raw.ancestorHashes)
    ? [...new Set(raw.ancestorHashes.filter((h): h is string => typeof h === 'string' && /^[0-9a-f]{16,128}$/i.test(h)))].slice(0, SYNC_MAX_ANCESTOR_HASHES)
    : [];

  return { ok: true, doc: checked.doc, orderKeys: ensureOrderKeys(checked.doc, orderKeys), ancestorHashes };
}
