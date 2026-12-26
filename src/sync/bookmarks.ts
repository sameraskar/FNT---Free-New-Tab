import { sanitizeUrl } from '../data/doc';
import { TOMBSTONE_MAX_AGE_MS } from '../data/ops';
import {
  canonicalStringify,
  makeOrderKey,
  reconcileGroupOrderKeys,
  sha256Hex,
} from './payload';
import {
  SYNC_MAX_BOOKMARK_ITEMS,
  type FirstSyncMode,
  type MergeReport,
  type SyncBaseSnapshot,
  type SyncBookmarkItem,
  type SyncBookmarkRootId,
  type SyncBookmarksPayload,
  type SyncBookmarkTombstone,
} from './types';

export const SYNC_BOOKMARKS_MAP_KEY = 'sync.bookmarks.map.v1';
const BOOKMARK_TOMBSTONE_MAX_COUNT = 2000;
const CANONICAL_ROOTS = new Set<string>(['toolbar', 'other', 'menu', 'mobile']);

export interface BrowserBookmarkNode {
  id: string;
  parentId?: string;
  index?: number;
  title: string;
  url?: string;
  dateAdded?: number;
  folderType?: string;
  children?: BrowserBookmarkNode[];
}

export interface BrowserBookmarksApi {
  getTree(): Promise<BrowserBookmarkNode[]>;
  create(details: { parentId?: string; index?: number; title?: string; url?: string }): Promise<BrowserBookmarkNode>;
  update(id: string, changes: { title?: string; url?: string }): Promise<BrowserBookmarkNode>;
  move(id: string, destination: { parentId?: string; index?: number }): Promise<BrowserBookmarkNode>;
  remove(id: string): Promise<void>;
  removeTree(id: string): Promise<void>;
}

export interface LocalBookmarkMapEntry {
  syncedId: string;
  browserId: string;
  kind: 'bookmark' | 'folder';
  parentId: string;
  title: string;
  url?: string;
  position: number;
  updatedAt: number;
}

export interface LocalBookmarksMap {
  entries: Record<string, LocalBookmarkMapEntry>;
  tombstones: SyncBookmarkTombstone[];
  orderKeys: Record<string, string>;
}

export function createEmptyBookmarksMap(): LocalBookmarksMap {
  return { entries: {}, tombstones: [], orderKeys: {} };
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function randomId(prefix: string): string {
  const bytes = new Uint8Array(8);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) crypto.getRandomValues(bytes);
  else for (let i = 0; i < 8; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  return `${prefix}-${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

export function getDefaultBookmarksApi(): BrowserBookmarksApi | null {
  const g = globalThis as { chrome?: { bookmarks?: BrowserBookmarksApi }; browser?: { bookmarks?: BrowserBookmarksApi } };
  return g.chrome?.bookmarks ?? g.browser?.bookmarks ?? null;
}

const memBookmarkMaps = new Map<string, LocalBookmarksMap>();

function getExtLocalStorage(): {
  get: (k: string) => Promise<Record<string, unknown>>;
  set: (obj: Record<string, unknown>) => Promise<void>;
  remove: (k: string) => Promise<void>;
} | null {
  const g = globalThis as any;
  return g.chrome?.storage?.local ?? g.browser?.storage?.local ?? null;
}

function normalizeBookmarksMap(raw: unknown): LocalBookmarksMap {
  if (!isObj(raw)) return createEmptyBookmarksMap();
  const entries: Record<string, LocalBookmarkMapEntry> = {};
  if (isObj(raw.entries)) {
    for (const [k, v] of Object.entries(raw.entries)) {
      if (!isObj(v)) continue;
      if (
        typeof v.syncedId === 'string' &&
        typeof v.browserId === 'string' &&
        (v.kind === 'bookmark' || v.kind === 'folder') &&
        typeof v.parentId === 'string' &&
        typeof v.title === 'string'
      ) {
        entries[k] = {
          syncedId: v.syncedId,
          browserId: v.browserId,
          kind: v.kind,
          parentId: v.parentId,
          title: v.title,
          ...(typeof v.url === 'string' ? { url: v.url } : {}),
          position: typeof v.position === 'number' && Number.isFinite(v.position) ? v.position : 0,
          updatedAt: typeof v.updatedAt === 'number' && Number.isFinite(v.updatedAt) ? v.updatedAt : 0,
        };
      }
    }
  }
  const tombstones: SyncBookmarkTombstone[] = Array.isArray(raw.tombstones)
    ? raw.tombstones
        .filter(isObj)
        .filter((t) => typeof t.id === 'string' && t.id.length > 0 && typeof t.deletedAt === 'number' && Number.isFinite(t.deletedAt))
        .map((t) => ({ id: String(t.id), deletedAt: Number(t.deletedAt) }))
        .slice(0, BOOKMARK_TOMBSTONE_MAX_COUNT)
    : [];
  const orderKeys: Record<string, string> = {};
  if (isObj(raw.orderKeys)) {
    for (const [k, v] of Object.entries(raw.orderKeys)) {
      if (typeof v === 'string' && v.length > 0) orderKeys[k] = v;
    }
  }
  return { entries, tombstones, orderKeys };
}

export async function loadLocalBookmarksMap(): Promise<LocalBookmarksMap> {
  const st = getExtLocalStorage();
  if (st) {
    try {
      const got = await st.get(SYNC_BOOKMARKS_MAP_KEY);
      return normalizeBookmarksMap(got?.[SYNC_BOOKMARKS_MAP_KEY]);
    } catch {
      return createEmptyBookmarksMap();
    }
  }
  return structuredClone(memBookmarkMaps.get(SYNC_BOOKMARKS_MAP_KEY) ?? createEmptyBookmarksMap());
}

export async function saveLocalBookmarksMap(map: LocalBookmarksMap): Promise<void> {
  const clean = normalizeBookmarksMap(map);
  const st = getExtLocalStorage();
  if (st) {
    await st.set({ [SYNC_BOOKMARKS_MAP_KEY]: clean });
    return;
  }
  memBookmarkMaps.set(SYNC_BOOKMARKS_MAP_KEY, structuredClone(clean));
}

export async function clearLocalBookmarksMap(): Promise<void> {
  memBookmarkMaps.delete(SYNC_BOOKMARKS_MAP_KEY);
  const st = getExtLocalStorage();
  if (st) {
    try { await st.remove(SYNC_BOOKMARKS_MAP_KEY); } catch { /* ignore */ }
  }
}

interface DiscoveredRoots {
  canonicalToBrowser: Map<SyncBookmarkRootId, string>;
  browserToCanonical: Map<string, SyncBookmarkRootId>;
  rootBrowserIds: Set<string>;
  fallbackBrowserRootId: string | null;
  fallbackCanonicalRoot: SyncBookmarkRootId;
}

function classifyRootNode(node: BrowserBookmarkNode): SyncBookmarkRootId | null {
  const id = node.id;
  if (id === 'toolbar_____' || node.folderType === 'bookmarks-bar' || id === '1') return 'toolbar';
  if (id === 'unfiled_____' || node.folderType === 'other' || id === '2') return 'other';
  if (id === 'menu________') return 'menu';
  if (id === 'mobile______' || node.folderType === 'mobile' || id === '3') return 'mobile';
  const title = (node.title ?? '').toLowerCase();
  if (/bookmarks?\s*(bar|toolbar)|favorites?\s*bar/.test(title)) return 'toolbar';
  if (/other\s*(bookmarks|favorites)|unfiled/.test(title)) return 'other';
  if (/bookmarks?\s*menu/.test(title)) return 'menu';
  if (/mobile\s*(bookmarks|favorites)/.test(title)) return 'mobile';
  return null;
}

function discoverBrowserRoots(tree: BrowserBookmarkNode[]): DiscoveredRoots {
  const canonicalToBrowser = new Map<SyncBookmarkRootId, string>();
  const browserToCanonical = new Map<string, SyncBookmarkRootId>();
  const rootBrowserIds = new Set<string>();
  const top = tree[0];
  if (!top) {
    return {
      canonicalToBrowser,
      browserToCanonical,
      rootBrowserIds,
      fallbackBrowserRootId: null,
      fallbackCanonicalRoot: 'other',
    };
  }
  rootBrowserIds.add(top.id);
  const topChildren = top.children ?? [];
  for (const child of topChildren) {
    rootBrowserIds.add(child.id);
    const kind = classifyRootNode(child);
    if (kind && !canonicalToBrowser.has(kind)) {
      canonicalToBrowser.set(kind, child.id);
      browserToCanonical.set(child.id, kind);
    }
  }
  // If a browser uses unusual root IDs/titles, map remaining top-level folder roots cleanly.
  const order: SyncBookmarkRootId[] = ['toolbar', 'other', 'menu', 'mobile'];
  for (const child of topChildren) {
    if (browserToCanonical.has(child.id)) continue;
    const nextKind = order.find((k) => !canonicalToBrowser.has(k));
    if (nextKind) {
      canonicalToBrowser.set(nextKind, child.id);
      browserToCanonical.set(child.id, nextKind);
    }
  }
  const fallbackCanonicalRoot: SyncBookmarkRootId = canonicalToBrowser.has('other')
    ? 'other'
    : canonicalToBrowser.has('toolbar')
      ? 'toolbar'
      : (browserToCanonical.values().next().value ?? 'other');
  const fallbackBrowserRootId = canonicalToBrowser.get(fallbackCanonicalRoot) ?? topChildren[0]?.id ?? null;
  return {
    canonicalToBrowser,
    browserToCanonical,
    rootBrowserIds,
    fallbackBrowserRootId,
    fallbackCanonicalRoot,
  };
}

export function ensureBookmarkOrderKeys(
  items: ReadonlyArray<SyncBookmarkItem>,
  existing?: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  const byParent = new Map<string, SyncBookmarkItem[]>();
  for (const item of items) {
    const arr = byParent.get(item.parentId) ?? [];
    arr.push(item);
    byParent.set(item.parentId, arr);
  }
  for (const group of byParent.values()) {
    group.sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));
    group.forEach((item, idx) => {
      out[item.id] = existing?.[item.id] ?? makeOrderKey(idx);
    });
  }
  return out;
}

export function reconcileBookmarkOrderKeys(
  items: ReadonlyArray<SyncBookmarkItem>,
  baseOrderKeys?: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  const byParent = new Map<string, SyncBookmarkItem[]>();
  for (const item of items) {
    const arr = byParent.get(item.parentId) ?? [];
    arr.push(item);
    byParent.set(item.parentId, arr);
  }
  for (const group of byParent.values()) {
    reconcileGroupOrderKeys(group, baseOrderKeys, out);
  }
  return out;
}

export interface LocalBookmarksSnapshot {
  payload: SyncBookmarksPayload;
  browserIdBySyncedId: Record<string, string>;
}

/**
 * Reads the live browser bookmark tree into a canonical sync payload using the
 * local syncedId <-> browserId mapping (never matching by title alone).
 * Refuses trees over SYNC_MAX_BOOKMARK_ITEMS (20,000) with a plain error.
 */
export async function readLocalBookmarks(
  bookmarksApi: BrowserBookmarksApi,
  localMap: LocalBookmarksMap,
  now = Date.now(),
): Promise<LocalBookmarksSnapshot> {
  const tree = await bookmarksApi.getTree();
  const roots = discoverBrowserRoots(tree);

  const entryByBrowserId = new Map<string, LocalBookmarkMapEntry>();
  for (const entry of Object.values(localMap.entries)) {
    entryByBrowserId.set(entry.browserId, entry);
  }

  const items: SyncBookmarkItem[] = [];
  const browserIdBySyncedId: Record<string, string> = {};
  const seenBrowserIds = new Set<string>();
  let totalVisited = 0;

  const walkChildren = (nodes: ReadonlyArray<BrowserBookmarkNode>, canonicalParentId: string) => {
    let pos = 0;
    for (const node of nodes) {
      totalVisited += 1;
      if (totalVisited > SYNC_MAX_BOOKMARK_ITEMS) {
        throw new Error(
          `Cannot sync bookmarks: this browser has more than ${SYNC_MAX_BOOKMARK_ITEMS.toLocaleString('en-US')} bookmark items (limit ${SYNC_MAX_BOOKMARK_ITEMS.toLocaleString('en-US')}).`,
        );
      }

      const isBookmark = typeof node.url === 'string';
      if (isBookmark) {
        const safeUrl = sanitizeUrl(node.url);
        if (!safeUrl) continue; // Ignore non-http(s) bookmarks safely.
        seenBrowserIds.add(node.id);
        const existing = entryByBrowserId.get(node.id);
        const match = existing && existing.kind === 'bookmark' ? existing : undefined;

        // Preserve logical canonical root (for example Firefox 'menu' stored under Chromium 'other').
        let effectiveParent = canonicalParentId;
        if (
          match &&
          CANONICAL_ROOTS.has(match.parentId) &&
          !roots.canonicalToBrowser.has(match.parentId as SyncBookmarkRootId) &&
          canonicalParentId === roots.fallbackCanonicalRoot
        ) {
          effectiveParent = match.parentId;
        }

        const syncedId = match ? match.syncedId : randomId('bm');
        const title = String(node.title ?? '');
        const changed =
          !match ||
          match.title !== title ||
          match.url !== safeUrl ||
          match.parentId !== effectiveParent ||
          match.position !== pos;
        const fallbackTs = typeof node.dateAdded === 'number' && Number.isFinite(node.dateAdded) && node.dateAdded > 0
          ? node.dateAdded
          : now;
        const updatedAt = match ? (changed ? now : match.updatedAt) : fallbackTs;

        items.push({
          id: syncedId,
          parentId: effectiveParent,
          kind: 'bookmark',
          title,
          url: safeUrl,
          position: pos,
          updatedAt,
        });
        browserIdBySyncedId[syncedId] = node.id;
        pos += 1;
        continue;
      }

      // Folder node
      seenBrowserIds.add(node.id);
      const existing = entryByBrowserId.get(node.id);
      const match = existing && existing.kind === 'folder' ? existing : undefined;

      let effectiveParent = canonicalParentId;
      if (
        match &&
        CANONICAL_ROOTS.has(match.parentId) &&
        !roots.canonicalToBrowser.has(match.parentId as SyncBookmarkRootId) &&
        canonicalParentId === roots.fallbackCanonicalRoot
      ) {
        effectiveParent = match.parentId;
      }

      const syncedId = match ? match.syncedId : randomId('bmf');
      const title = String(node.title ?? '');
      const changed =
        !match ||
        match.title !== title ||
        match.parentId !== effectiveParent ||
        match.position !== pos;
      const fallbackTs = typeof node.dateAdded === 'number' && Number.isFinite(node.dateAdded) && node.dateAdded > 0
        ? node.dateAdded
        : now;
      const updatedAt = match ? (changed ? now : match.updatedAt) : fallbackTs;

      items.push({
        id: syncedId,
        parentId: effectiveParent,
        kind: 'folder',
        title,
        position: pos,
        updatedAt,
      });
      browserIdBySyncedId[syncedId] = node.id;
      pos += 1;

      if (Array.isArray(node.children) && node.children.length > 0) {
        walkChildren(node.children, syncedId);
      }
    }
  };

  const topChildren = tree[0]?.children ?? [];
  for (const rootNode of topChildren) {
    const canonical = roots.browserToCanonical.get(rootNode.id);
    if (!canonical) continue;
    if (Array.isArray(rootNode.children)) {
      walkChildren(rootNode.children, canonical);
    }
  }

  // Record tombstones for previously mapped items that were deleted locally in this browser.
  const tombById = new Map<string, SyncBookmarkTombstone>();
  for (const t of localMap.tombstones) {
    const prev = tombById.get(t.id);
    if (!prev || t.deletedAt > prev.deletedAt) tombById.set(t.id, t);
  }
  for (const entry of Object.values(localMap.entries)) {
    if (!seenBrowserIds.has(entry.browserId)) {
      const prev = tombById.get(entry.syncedId);
      if (!prev || now > prev.deletedAt) {
        tombById.set(entry.syncedId, { id: entry.syncedId, deletedAt: now });
      }
    }
  }
  // Remove tombstones for items that currently exist with newer updatedAt? Keep tombstone history (same as dials)
  // pruned by age and count so older peers see deletions while newer edits win via timestamp comparison.
  const tombstones = [...tombById.values()]
    .filter((t) => t.deletedAt >= now - TOMBSTONE_MAX_AGE_MS)
    .sort((a, b) => b.deletedAt - a.deletedAt)
    .slice(0, BOOKMARK_TOMBSTONE_MAX_COUNT);

  const orderKeys = reconcileBookmarkOrderKeys(items, localMap.orderKeys);
  return {
    payload: { items, tombstones, orderKeys },
    browserIdBySyncedId,
  };
}

function repairParentsAndCycles(items: SyncBookmarkItem[]): void {
  const folderById = new Map<string, SyncBookmarkItem>();
  for (const item of items) {
    if (item.kind === 'folder') folderById.set(item.id, item);
  }
  for (const item of items) {
    if (CANONICAL_ROOTS.has(item.parentId)) continue;
    const seen = new Set<string>([item.id]);
    let cur: string = item.parentId;
    let valid = false;
    while (true) {
      if (CANONICAL_ROOTS.has(cur)) {
        valid = true;
        break;
      }
      if (seen.has(cur)) break; // cycle detected
      seen.add(cur);
      const parentFolder = folderById.get(cur);
      if (!parentFolder) break;
      cur = parentFolder.parentId;
    }
    if (!valid) item.parentId = 'other';
  }
}

export function validateSyncBookmarksPayload(
  raw: unknown,
): { ok: true; payload: SyncBookmarksPayload } | { ok: false; error: string } {
  if (!isObj(raw)) return { ok: false, error: 'Synced bookmarks section is not an object.' };
  if (!Array.isArray(raw.items)) return { ok: false, error: 'Synced bookmarks section is missing items.' };
  if (raw.items.length > SYNC_MAX_BOOKMARK_ITEMS) {
    return {
      ok: false,
      error: `Refused synced bookmarks: tree has ${raw.items.length.toLocaleString('en-US')} items (limit ${SYNC_MAX_BOOKMARK_ITEMS.toLocaleString('en-US')}).`,
    };
  }

  const byId = new Map<string, SyncBookmarkItem>();
  for (let i = 0; i < raw.items.length; i += 1) {
    const entry = raw.items[i];
    if (!isObj(entry)) continue;
    const id = typeof entry.id === 'string' && entry.id.length > 0 ? entry.id : null;
    const kind = entry.kind === 'bookmark' || entry.kind === 'folder' ? entry.kind : null;
    if (!id || !kind) continue;
    const parentId = typeof entry.parentId === 'string' && entry.parentId.length > 0 ? entry.parentId : 'other';
    const title = typeof entry.title === 'string' ? entry.title : '';
    const position = typeof entry.position === 'number' && Number.isFinite(entry.position) ? Math.max(0, Math.floor(entry.position)) : i;
    const updatedAt = typeof entry.updatedAt === 'number' && Number.isFinite(entry.updatedAt) && entry.updatedAt >= 0 ? entry.updatedAt : 0;

    if (kind === 'bookmark') {
      const safeUrl = sanitizeUrl(entry.url);
      if (!safeUrl) continue; // Strictly http and https only; drop unsafe URLs.
      const prev = byId.get(id);
      if (!prev || updatedAt >= prev.updatedAt) {
        byId.set(id, { id, parentId, kind: 'bookmark', title, url: safeUrl, position, updatedAt });
      }
    } else {
      const prev = byId.get(id);
      if (!prev || updatedAt >= prev.updatedAt) {
        byId.set(id, { id, parentId, kind: 'folder', title, position, updatedAt });
      }
    }
  }

  const items = [...byId.values()];
  repairParentsAndCycles(items);

  const tombstones: SyncBookmarkTombstone[] = Array.isArray(raw.tombstones)
    ? raw.tombstones
        .filter(isObj)
        .filter((t) => typeof t.id === 'string' && t.id.length > 0 && typeof t.deletedAt === 'number' && Number.isFinite(t.deletedAt) && t.deletedAt >= 0)
        .map((t) => ({ id: String(t.id), deletedAt: Number(t.deletedAt) }))
        .sort((a, b) => b.deletedAt - a.deletedAt)
        .slice(0, BOOKMARK_TOMBSTONE_MAX_COUNT)
    : [];

  const rawKeys = isObj(raw.orderKeys) ? raw.orderKeys : {};
  const cleanKeys: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawKeys)) {
    if (typeof v === 'string' && v.length > 0) cleanKeys[k] = v;
  }

  return {
    ok: true,
    payload: {
      items,
      tombstones,
      orderKeys: ensureBookmarkOrderKeys(items, cleanKeys),
    },
  };
}

function bookmarkCompareShape(item: SyncBookmarkItem): unknown {
  return {
    id: item.id,
    parentId: item.parentId,
    kind: item.kind,
    title: item.title,
    ...(item.kind === 'bookmark' ? { url: item.url ?? '' } : {}),
    updatedAt: item.updatedAt,
  };
}

export async function computeBookmarkHashes(
  items: ReadonlyArray<SyncBookmarkItem>,
): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const item of items) {
    out[item.id] = await sha256Hex(canonicalStringify(bookmarkCompareShape(item)));
  }
  return out;
}

export async function hasLocalBookmarkChanges(
  local: SyncBookmarksPayload,
  base: SyncBaseSnapshot | null,
): Promise<boolean> {
  if (!base || !base.bookmarks) return local.items.length > 0;
  const currentHashes = await computeBookmarkHashes(local.items);
  if (canonicalStringify(currentHashes) !== canonicalStringify(base.bookmarks)) return true;
  if (base.bookmarkOrderKeys && canonicalStringify(local.orderKeys) !== canonicalStringify(base.bookmarkOrderKeys)) return true;
  return false;
}

function mergeSingleOrderKey(
  localKey: string | undefined,
  remoteKey: string | undefined,
  baseKey: string | undefined,
  preferRemote: boolean,
): string | undefined {
  if (localKey === remoteKey) return localKey;
  if (localKey && !remoteKey) return localKey;
  if (!localKey && remoteKey) return remoteKey;
  if (baseKey !== undefined) {
    const lChanged = localKey !== baseKey;
    const rChanged = remoteKey !== baseKey;
    if (lChanged && !rChanged) return localKey;
    if (rChanged && !lChanged) return remoteKey;
  }
  return preferRemote ? remoteKey : localKey;
}

export interface MergeBookmarksResult {
  payload: SyncBookmarksPayload;
  changed: boolean;
  added: number;
  updated: number;
  deleted: number;
  conflictsKeptLocal: number;
  conflictsKeptRemote: number;
  conflicts: MergeReport['conflicts'];
}

export async function mergeBookmarkTrees(
  local: SyncBookmarksPayload,
  remote: SyncBookmarksPayload,
  base: Pick<SyncBaseSnapshot, 'bookmarks' | 'bookmarkOrderKeys'> | null,
  options: { mode?: FirstSyncMode; now?: number } = {},
): Promise<MergeBookmarksResult> {
  const now = options.now ?? Date.now();
  const mode = options.mode ?? 'merge';

  if (local.items.length > SYNC_MAX_BOOKMARK_ITEMS || remote.items.length > SYNC_MAX_BOOKMARK_ITEMS) {
    throw new Error(
      `Cannot sync bookmarks: tree exceeds the ${SYNC_MAX_BOOKMARK_ITEMS.toLocaleString('en-US')} item safety limit.`,
    );
  }

  const localHashes = await computeBookmarkHashes(local.items);
  const remoteHashes = await computeBookmarkHashes(remote.items);

  if (mode === 'replace') {
    const outItems = structuredClone(remote.items);
    repairParentsAndCycles(outItems);
    const outOrderKeys = ensureBookmarkOrderKeys(outItems, remote.orderKeys);
    sortBookmarkItemsByOrder(outItems, outOrderKeys);
    const locIds = new Set(local.items.map((x) => x.id));
    const remIds = new Set(outItems.map((x) => x.id));
    let added = 0;
    let deleted = 0;
    for (const id of remIds) if (!locIds.has(id)) added += 1;
    for (const id of locIds) if (!remIds.has(id)) deleted += 1;
    const outHashes = await computeBookmarkHashes(outItems);
    const changed =
      canonicalStringify(localHashes) !== canonicalStringify(outHashes) ||
      canonicalStringify(local.orderKeys) !== canonicalStringify(outOrderKeys);
    return {
      payload: {
        items: outItems,
        tombstones: structuredClone(remote.tombstones),
        orderKeys: outOrderKeys,
      },
      changed,
      added,
      updated: changed ? 1 : 0,
      deleted,
      conflictsKeptLocal: 0,
      conflictsKeptRemote: 0,
      conflicts: [],
    };
  }

  const localById = new Map(local.items.map((x) => [x.id, x]));
  const remoteById = new Map(remote.items.map((x) => [x.id, x]));
  const tombMap = new Map<string, SyncBookmarkTombstone>();
  for (const t of [...local.tombstones, ...remote.tombstones]) {
    const prev = tombMap.get(t.id);
    if (!prev || t.deletedAt > prev.deletedAt) tombMap.set(t.id, t);
  }

  const allIds = new Set<string>([...localById.keys(), ...remoteById.keys(), ...tombMap.keys()]);
  const outItems: SyncBookmarkItem[] = [];
  const outOrder: Record<string, string> = {};
  const nextTombstones: SyncBookmarkTombstone[] = [];
  const baseHashes = base?.bookmarks;
  const baseOrder = base?.bookmarkOrderKeys ?? {};

  let added = 0;
  let updated = 0;
  let deleted = 0;
  let conflictsKeptLocal = 0;
  let conflictsKeptRemote = 0;
  const conflicts: MergeReport['conflicts'] = [];

  for (const id of allIds) {
    const l = localById.get(id);
    const r = remoteById.get(id);
    const tomb = tombMap.get(id);
    const baseHash = baseHashes?.[id];

    if (!l && !r) {
      if (tomb) nextTombstones.push(tomb);
      continue;
    }

    if (l && !r) {
      if (tomb) {
        if (tomb.deletedAt >= l.updatedAt) {
          deleted += 1;
          nextTombstones.push(tomb);
          continue;
        }
        outItems.push(structuredClone(l));
        if (local.orderKeys[id]) outOrder[id] = local.orderKeys[id];
        nextTombstones.push(tomb);
        continue;
      }
      if (baseHash !== undefined && localHashes[id] === baseHash) {
        deleted += 1;
        nextTombstones.push({ id, deletedAt: now });
        continue;
      }
      outItems.push(structuredClone(l));
      if (local.orderKeys[id]) outOrder[id] = local.orderKeys[id];
      continue;
    }

    if (!l && r) {
      if (tomb) {
        if (tomb.deletedAt >= r.updatedAt) {
          nextTombstones.push(tomb);
          continue;
        }
        outItems.push(structuredClone(r));
        if (remote.orderKeys[id]) outOrder[id] = remote.orderKeys[id];
        nextTombstones.push(tomb);
        added += 1;
        continue;
      }
      if (baseHash !== undefined && remoteHashes[id] === baseHash) {
        nextTombstones.push({ id, deletedAt: now });
        continue;
      }
      outItems.push(structuredClone(r));
      if (remote.orderKeys[id]) outOrder[id] = remote.orderKeys[id];
      added += 1;
      continue;
    }

    // Both exist locally and remotely
    const loc = l!;
    const rem = r!;
    if (tomb && tomb.deletedAt >= loc.updatedAt && tomb.deletedAt >= rem.updatedAt) {
      deleted += 1;
      nextTombstones.push(tomb);
      continue;
    }

    const lHash = localHashes[id];
    const rHash = remoteHashes[id];
    const lChanged = baseHash === undefined ? true : lHash !== baseHash;
    const rChanged = baseHash === undefined ? true : rHash !== baseHash;

    let winner: SyncBookmarkItem;
    let preferRemoteOrder = false;

    if (lHash === rHash) {
      winner = structuredClone(loc);
      preferRemoteOrder = rem.updatedAt > loc.updatedAt;
    } else if (lChanged && !rChanged) {
      winner = structuredClone(loc);
      preferRemoteOrder = false;
    } else if (rChanged && !lChanged) {
      winner = structuredClone(rem);
      preferRemoteOrder = true;
      updated += 1;
    } else if (rem.updatedAt > loc.updatedAt) {
      winner = structuredClone(rem);
      preferRemoteOrder = true;
      updated += 1;
      conflictsKeptRemote += 1;
      conflicts.push({
        kind: 'bookmark',
        id,
        label: rem.title || rem.url || 'Bookmark',
        kept: 'remote',
        localUpdatedAt: loc.updatedAt,
        remoteUpdatedAt: rem.updatedAt,
        reason: 'Bookmark edited on both devices; kept newer remote version.',
      });
    } else {
      winner = structuredClone(loc);
      preferRemoteOrder = false;
      conflictsKeptLocal += 1;
      conflicts.push({
        kind: 'bookmark',
        id,
        label: loc.title || loc.url || 'Bookmark',
        kept: 'local',
        localUpdatedAt: loc.updatedAt,
        remoteUpdatedAt: rem.updatedAt,
        reason: 'Bookmark edited on both devices; kept local version.',
      });
    }

    const mergedKey = mergeSingleOrderKey(local.orderKeys[id], remote.orderKeys[id], baseOrder[id], preferRemoteOrder);
    if (mergedKey) outOrder[id] = mergedKey;
    outItems.push(winner);
  }

  if (outItems.length > SYNC_MAX_BOOKMARK_ITEMS) {
    throw new Error(
      `Cannot merge bookmarks: combined tree exceeds the ${SYNC_MAX_BOOKMARK_ITEMS.toLocaleString('en-US')} item safety limit.`,
    );
  }

  repairParentsAndCycles(outItems);
  const finalOrderKeys = ensureBookmarkOrderKeys(outItems, outOrder);
  sortBookmarkItemsByOrder(outItems, finalOrderKeys);

  const prunedTombstones = nextTombstones
    .filter((t) => t.deletedAt >= now - TOMBSTONE_MAX_AGE_MS)
    .sort((a, b) => b.deletedAt - a.deletedAt)
    .slice(0, BOOKMARK_TOMBSTONE_MAX_COUNT);

  const outHashes = await computeBookmarkHashes(outItems);
  const changed =
    added > 0 ||
    updated > 0 ||
    deleted > 0 ||
    canonicalStringify(localHashes) !== canonicalStringify(outHashes) ||
    canonicalStringify(local.orderKeys) !== canonicalStringify(finalOrderKeys);

  return {
    payload: {
      items: outItems,
      tombstones: prunedTombstones,
      orderKeys: finalOrderKeys,
    },
    changed,
    added,
    updated,
    deleted,
    conflictsKeptLocal,
    conflictsKeptRemote,
    conflicts,
  };
}

function sortBookmarkItemsByOrder(items: SyncBookmarkItem[], orderKeys: Record<string, string>): void {
  const byParent = new Map<string, SyncBookmarkItem[]>();
  for (const item of items) {
    const arr = byParent.get(item.parentId) ?? [];
    arr.push(item);
    byParent.set(item.parentId, arr);
  }
  const ordered: SyncBookmarkItem[] = [];
  for (const group of byParent.values()) {
    group.sort((a, b) => {
      const ka = orderKeys[a.id] ?? '';
      const kb = orderKeys[b.id] ?? '';
      if (ka !== kb) return ka < kb ? -1 : 1;
      if (a.position !== b.position) return a.position - b.position;
      return a.id.localeCompare(b.id);
    });
    group.forEach((item, idx) => {
      item.position = idx;
      ordered.push(item);
    });
  }
  items.splice(0, items.length, ...ordered);
}

function indexLiveNodes(tree: BrowserBookmarkNode[]): Map<string, BrowserBookmarkNode> {
  const map = new Map<string, BrowserBookmarkNode>();
  const walk = (nodes: ReadonlyArray<BrowserBookmarkNode>) => {
    for (const n of nodes) {
      map.set(n.id, n);
      if (Array.isArray(n.children)) walk(n.children);
    }
  };
  walk(tree);
  return map;
}

function resolveBrowserParentId(
  canonicalParentId: string,
  roots: DiscoveredRoots,
  syncedToBrowser: Map<string, string>,
): string | null {
  if (CANONICAL_ROOTS.has(canonicalParentId)) {
    return roots.canonicalToBrowser.get(canonicalParentId as SyncBookmarkRootId) ?? roots.fallbackBrowserRootId;
  }
  return syncedToBrowser.get(canonicalParentId) ?? roots.fallbackBrowserRootId;
}

/**
 * Applies a merged/replaced bookmark tree to the browser idempotently using
 * syncedId <-> browserId mapping (never matching by title alone).
 * Syncing twice produces zero duplicates and zero redundant mutations.
 */
export async function applyBookmarksToBrowser(
  bookmarksApi: BrowserBookmarksApi,
  merged: SyncBookmarksPayload,
  localMap: LocalBookmarksMap,
  localBrowserIdBySyncedId: Record<string, string>,
  mode: FirstSyncMode = 'merge',
): Promise<LocalBookmarksMap> {
  const initialTree = await bookmarksApi.getTree();
  const roots = discoverBrowserRoots(initialTree);
  const liveById = indexLiveNodes(initialTree);

  const mergedById = new Map(merged.items.map((x) => [x.id, x]));

  // Build initial syncedId -> live browserId mapping from local snapshot and saved map.
  const syncedToBrowser = new Map<string, string>();
  const seedPair = (syncedId: string, browserId: string, expectedKind?: 'bookmark' | 'folder') => {
    const live = liveById.get(browserId);
    if (!live || roots.rootBrowserIds.has(browserId)) return;
    const liveKind = typeof live.url === 'string' ? 'bookmark' : 'folder';
    if (expectedKind && liveKind !== expectedKind) return;
    syncedToBrowser.set(syncedId, browserId);
  };
  for (const [sid, bid] of Object.entries(localBrowserIdBySyncedId)) {
    seedPair(sid, bid);
  }
  for (const entry of Object.values(localMap.entries)) {
    if (!syncedToBrowser.has(entry.syncedId)) {
      seedPair(entry.syncedId, entry.browserId, entry.kind);
    }
  }

  // Step 1: Remove items that were deleted remotely (or removed by Replace).
  const candidateRemovals: Array<{ browserId: string; kind: 'bookmark' | 'folder' }> = [];
  const queuedRemoval = new Set<string>();
  const enqueueRemoval = (syncedId: string, browserId: string) => {
    if (mergedById.has(syncedId)) return;
    if (queuedRemoval.has(browserId) || roots.rootBrowserIds.has(browserId)) return;
    const live = liveById.get(browserId);
    if (!live) return;
    if (typeof live.url === 'string' && !sanitizeUrl(live.url)) return;
    queuedRemoval.add(browserId);
    candidateRemovals.push({
      browserId,
      kind: typeof live.url === 'string' ? 'bookmark' : 'folder',
    });
  };

  for (const entry of Object.values(localMap.entries)) {
    enqueueRemoval(entry.syncedId, entry.browserId);
  }
  if (mode === 'replace') {
    for (const [sid, bid] of Object.entries(localBrowserIdBySyncedId)) {
      enqueueRemoval(sid, bid);
    }
  }

  // Delete bookmarks first, then folders deepest-first so children are cleared cleanly.
  const depthOfLive = (id: string): number => {
    let d = 0;
    let cur = liveById.get(id)?.parentId;
    const seen = new Set<string>([id]);
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      d += 1;
      cur = liveById.get(cur)?.parentId;
    }
    return d;
  };
  candidateRemovals.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'bookmark' ? -1 : 1;
    return depthOfLive(b.browserId) - depthOfLive(a.browserId);
  });

  const removedIds = new Set<string>();
  const markRemovedSubtree = (id: string) => {
    removedIds.add(id);
    const node = liveById.get(id);
    if (node?.children) {
      for (const ch of node.children) markRemovedSubtree(ch.id);
    }
  };
  for (const rem of candidateRemovals) {
    if (removedIds.has(rem.browserId)) continue;
    try {
      if (rem.kind === 'folder') await bookmarksApi.removeTree(rem.browserId);
      else await bookmarksApi.remove(rem.browserId);
      markRemovedSubtree(rem.browserId);
    } catch {
      /* node may already have been removed with its parent folder */
    }
  }

  // Drop deleted browser IDs from syncedToBrowser / liveById.
  for (const id of removedIds) liveById.delete(id);
  for (const [sid, bid] of [...syncedToBrowser.entries()]) {
    if (removedIds.has(bid)) syncedToBrowser.delete(sid);
  }

  // Step 2: Create or update folders in topological order (parents before children).
  const folderItems = merged.items.filter((x) => x.kind === 'folder');
  const folderById = new Map(folderItems.map((f) => [f.id, f]));
  const folderDepth = (f: SyncBookmarkItem): number => {
    let d = 0;
    let cur = f.parentId;
    const seen = new Set<string>([f.id]);
    while (!CANONICAL_ROOTS.has(cur) && !seen.has(cur)) {
      seen.add(cur);
      const p = folderById.get(cur);
      if (!p) break;
      d += 1;
      cur = p.parentId;
    }
    return d;
  };
  folderItems.sort((a, b) => folderDepth(a) - folderDepth(b) || a.position - b.position || a.id.localeCompare(b.id));

  for (const folder of folderItems) {
    const targetParent = resolveBrowserParentId(folder.parentId, roots, syncedToBrowser);
    if (!targetParent) continue;
    const existingBid = syncedToBrowser.get(folder.id);
    const live = existingBid ? liveById.get(existingBid) : undefined;
    if (existingBid && live && typeof live.url !== 'string') {
      if (live.title !== folder.title) {
        await bookmarksApi.update(existingBid, { title: folder.title });
        live.title = folder.title;
      }
      if (live.parentId !== targetParent) {
        await bookmarksApi.move(existingBid, { parentId: targetParent });
        live.parentId = targetParent;
      }
    } else {
      const created = await bookmarksApi.create({ parentId: targetParent, title: folder.title });
      syncedToBrowser.set(folder.id, created.id);
      liveById.set(created.id, created);
    }
  }

  // Step 3: Create or update bookmarks (http and https strictly enforced).
  const bookmarkItems = merged.items.filter((x) => x.kind === 'bookmark');
  bookmarkItems.sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));

  for (const bm of bookmarkItems) {
    const safeUrl = sanitizeUrl(bm.url);
    if (!safeUrl) continue;
    const targetParent = resolveBrowserParentId(bm.parentId, roots, syncedToBrowser);
    if (!targetParent) continue;
    const existingBid = syncedToBrowser.get(bm.id);
    const live = existingBid ? liveById.get(existingBid) : undefined;
    if (existingBid && live && typeof live.url === 'string') {
      if (live.title !== bm.title || live.url !== safeUrl) {
        await bookmarksApi.update(existingBid, { title: bm.title, url: safeUrl });
        live.title = bm.title;
        live.url = safeUrl;
      }
      if (live.parentId !== targetParent) {
        await bookmarksApi.move(existingBid, { parentId: targetParent });
        live.parentId = targetParent;
      }
    } else {
      const created = await bookmarksApi.create({ parentId: targetParent, title: bm.title, url: safeUrl });
      syncedToBrowser.set(bm.id, created.id);
      liveById.set(created.id, created);
    }
  }

  // Step 4: Enforce exact sibling order within each browser parent.
  const latestTree = await bookmarksApi.getTree();
  const latestById = indexLiveNodes(latestTree);
  const desiredByBrowserParent = new Map<string, SyncBookmarkItem[]>();
  const rootPriority = (parentId: string): number => {
    if (parentId === 'toolbar') return 0;
    if (parentId === 'other') return 1;
    if (parentId === 'menu') return 2;
    if (parentId === 'mobile') return 3;
    return 0;
  };
  for (const item of merged.items) {
    const bid = syncedToBrowser.get(item.id);
    if (!bid) continue;
    const targetParent = resolveBrowserParentId(item.parentId, roots, syncedToBrowser);
    if (!targetParent) continue;
    const list = desiredByBrowserParent.get(targetParent) ?? [];
    list.push(item);
    desiredByBrowserParent.set(targetParent, list);
  }

  for (const [browserParentId, desiredItems] of desiredByBrowserParent.entries()) {
    desiredItems.sort((a, b) => {
      if (a.parentId !== b.parentId) return rootPriority(a.parentId) - rootPriority(b.parentId);
      return a.position - b.position || a.id.localeCompare(b.id);
    });
    const parentNode = latestById.get(browserParentId);
    const liveOrder = (parentNode?.children ?? []).map((c) => c.id);
    // Keep non-synced siblings untouched at their relative prefix/suffix; place synced siblings in exact order.
    const desiredIds = desiredItems.map((it) => syncedToBrowser.get(it.id)!).filter(Boolean);
    for (let i = 0; i < desiredIds.length; i += 1) {
      const bid = desiredIds[i];
      const currentIdx = liveOrder.indexOf(bid);
      if (currentIdx === i) continue;
      await bookmarksApi.move(bid, { parentId: browserParentId, index: i });
      if (currentIdx >= 0) liveOrder.splice(currentIdx, 1);
      liveOrder.splice(i, 0, bid);
    }
  }

  // Step 5: Build refreshed local syncedId <-> browserId map.
  const nextEntries: Record<string, LocalBookmarkMapEntry> = {};
  for (const item of merged.items) {
    const bid = syncedToBrowser.get(item.id);
    if (!bid) continue;
    nextEntries[item.id] = {
      syncedId: item.id,
      browserId: bid,
      kind: item.kind,
      parentId: item.parentId,
      title: item.title,
      ...(item.kind === 'bookmark' && item.url ? { url: item.url } : {}),
      position: item.position,
      updatedAt: item.updatedAt,
    };
  }

  return {
    entries: nextEntries,
    tombstones: structuredClone(merged.tombstones),
    orderKeys: structuredClone(merged.orderKeys),
  };
}
