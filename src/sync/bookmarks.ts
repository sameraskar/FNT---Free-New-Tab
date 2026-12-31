import { sanitizeUrl } from '../data/doc';
import { isObj } from '../data/util';
import { extensionApi } from '../platform/index';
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
const DANGEROUS_ID_KEYS = new Set<string>(['__proto__', 'constructor', 'prototype']);

export interface BrowserBookmarkNode {
  id: string;
  parentId?: string;
  index?: number;
  title: string;
  url?: string;
  type?: 'bookmark' | 'folder' | 'separator';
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
  retainedUnsyncedFolderIds?: string[];
}

export function createEmptyBookmarksMap(): LocalBookmarksMap {
  return { entries: {}, tombstones: [], orderKeys: {} };
}

function canonicalBookmarkUrl(raw: unknown): string | null {
  const safe = sanitizeUrl(raw);
  if (!safe) return null;
  try {
    return new URL(safe).href;
  } catch {
    return safe;
  }
}

function randomId(prefix: string): string {
  const bytes = new Uint8Array(8);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) crypto.getRandomValues(bytes);
  else for (let i = 0; i < 8; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  return `${prefix}-${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

export function getDefaultBookmarksApi(): BrowserBookmarksApi | null {
  return extensionApi('bookmarks')?.bookmarks ?? null;
}

const memBookmarkMaps = new Map<string, LocalBookmarksMap>();

function getExtLocalStorage(): {
  get: (k: string) => Promise<Record<string, unknown>>;
  set: (obj: Record<string, unknown>) => Promise<void>;
  remove: (k: string) => Promise<void>;
} | null {
  return extensionApi('storage')?.storage?.local ?? null;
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
          ...(typeof v.url === 'string' ? { url: canonicalBookmarkUrl(v.url) ?? v.url } : {}),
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
  const retainedUnsyncedFolderIds = Array.isArray(raw.retainedUnsyncedFolderIds)
    ? [...new Set(raw.retainedUnsyncedFolderIds.filter((id): id is string => typeof id === 'string' && id.length > 0))]
        .slice(0, SYNC_MAX_BOOKMARK_ITEMS)
    : [];
  return {
    entries,
    tombstones,
    orderKeys,
    ...(retainedUnsyncedFolderIds.length > 0 ? { retainedUnsyncedFolderIds } : {}),
  };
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

function isIgnoredSpecialRoot(node: BrowserBookmarkNode): boolean {
  if (node.folderType === 'managed') return true;
  const title = (node.title ?? '').toLowerCase();
  if (/managed\s*(bookmarks|favorites)|^trash$/.test(title)) return true;
  return false;
}

function classifyRootNode(node: BrowserBookmarkNode): SyncBookmarkRootId | null {
  if (isIgnoredSpecialRoot(node)) return null;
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
  // Only fall back to positional root mapping if a browser matched zero standard roots,
  // so extra Chromium roots (Managed Bookmarks, Account Bookmarks Bar, Trash) are never hijacked.
  if (canonicalToBrowser.size === 0) {
    const order: SyncBookmarkRootId[] = ['toolbar', 'other', 'menu', 'mobile'];
    for (const child of topChildren) {
      if (browserToCanonical.has(child.id) || isIgnoredSpecialRoot(child)) continue;
      const nextKind = order.find((k) => !canonicalToBrowser.has(k));
      if (nextKind) {
        canonicalToBrowser.set(nextKind, child.id);
        browserToCanonical.set(child.id, nextKind);
      }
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

  // Collect all live browser IDs so we can detect entries whose browserId disappeared
  // (e.g. browser re-indexing) without colliding with still-live entries.
  const allLiveBrowserIds = new Set<string>();
  const collectLiveIds = (nodes: ReadonlyArray<BrowserBookmarkNode>) => {
    for (const n of nodes) {
      allLiveBrowserIds.add(n.id);
      if (Array.isArray(n.children)) collectLiveIds(n.children);
    }
  };
  collectLiveIds(tree);

  const missingBookmarksBySig = new Map<string, LocalBookmarkMapEntry[]>();
  const bookmarkSig = (parentId: string, title: string, url: string) => `${parentId}\0${title}\0${url}`;
  for (const entry of Object.values(localMap.entries)) {
    if (entry.kind !== 'bookmark' || !entry.url) continue;
    if (allLiveBrowserIds.has(entry.browserId)) continue;
    const normUrl = canonicalBookmarkUrl(entry.url) ?? entry.url;
    const sig = bookmarkSig(entry.parentId, entry.title, normUrl);
    const list = missingBookmarksBySig.get(sig) ?? [];
    list.push(entry);
    missingBookmarksBySig.set(sig, list);
  }

  const items: SyncBookmarkItem[] = [];
  const browserIdBySyncedId: Record<string, string> = {};
  const seenBrowserIds = new Set<string>();
  const matchedSyncedIds = new Set<string>();
  const retainedUnsyncedSet = new Set(localMap.retainedUnsyncedFolderIds ?? []);
  const folderHasSyncableOrMappedDescendant = (folder: BrowserBookmarkNode): boolean => {
    if (!Array.isArray(folder.children)) return false;
    for (const ch of folder.children) {
      if (ch.type === 'separator') continue;
      if (entryByBrowserId.has(ch.id)) return true;
      if (typeof ch.url === 'string') {
        if (canonicalBookmarkUrl(ch.url) !== null) return true;
      } else if (folderHasSyncableOrMappedDescendant(ch)) {
        return true;
      }
    }
    return false;
  };
  let totalVisited = 0;

  const claimMissingBookmark = (
    canonicalParentId: string,
    title: string,
    safeUrl: string,
  ): LocalBookmarkMapEntry | undefined => {
    const tryParent = (pid: string): LocalBookmarkMapEntry | undefined => {
      const list = missingBookmarksBySig.get(bookmarkSig(pid, title, safeUrl));
      while (list && list.length > 0) {
        const cand = list.shift()!;
        if (!matchedSyncedIds.has(cand.syncedId)) return cand;
      }
      return undefined;
    };
    const direct = tryParent(canonicalParentId);
    if (direct) return direct;
    if (canonicalParentId === roots.fallbackCanonicalRoot) {
      for (const rootKind of CANONICAL_ROOTS) {
        if (rootKind === canonicalParentId) continue;
        if (roots.canonicalToBrowser.has(rootKind as SyncBookmarkRootId)) continue;
        const alt = tryParent(rootKind);
        if (alt) return alt;
      }
    }
    return undefined;
  };

  const walkChildren = (nodes: ReadonlyArray<BrowserBookmarkNode>, canonicalParentId: string) => {
    let pos = 0;
    for (const node of nodes) {
      totalVisited += 1;
      if (totalVisited > SYNC_MAX_BOOKMARK_ITEMS) {
        throw new Error(
          `Cannot sync bookmarks: this browser has more than ${SYNC_MAX_BOOKMARK_ITEMS.toLocaleString('en-US')} bookmark items (limit ${SYNC_MAX_BOOKMARK_ITEMS.toLocaleString('en-US')}).`,
        );
      }

      if (node.type === 'separator') continue;
      const isBookmark = typeof node.url === 'string';
      if (isBookmark) {
        const safeUrl = canonicalBookmarkUrl(node.url);
        if (!safeUrl) continue; // Ignore non-http(s) bookmarks safely.
        seenBrowserIds.add(node.id);
        const title = String(node.title ?? '');
        const existing = entryByBrowserId.get(node.id);
        let match = existing && existing.kind === 'bookmark' ? existing : undefined;
        if (!match) {
          match = claimMissingBookmark(canonicalParentId, title, safeUrl);
        }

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
        if (match) matchedSyncedIds.add(match.syncedId);
        // Order changes are tracked via orderKeys, never by bumping updatedAt on
        // sibling position shifts (which would otherwise defeat remote tombstones).
        const matchUrl = match?.url ? (canonicalBookmarkUrl(match.url) ?? match.url) : undefined;
        const changed =
          !match ||
          match.title !== title ||
          matchUrl !== safeUrl ||
          match.parentId !== effectiveParent;
        const fallbackTs = typeof node.dateAdded === 'number' && Number.isFinite(node.dateAdded) && node.dateAdded > 0
          ? node.dateAdded
          : now;
        const readdedNewer = Boolean(
          !existing &&
          match &&
          typeof node.dateAdded === 'number' &&
          Number.isFinite(node.dateAdded) &&
          node.dateAdded > match.updatedAt,
        );
        const updatedAt = match
          ? (changed ? now : (readdedNewer ? fallbackTs : match.updatedAt))
          : fallbackTs;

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
      if (retainedUnsyncedSet.has(node.id) && !folderHasSyncableOrMappedDescendant(node)) {
        continue;
      }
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
      if (match) matchedSyncedIds.add(match.syncedId);
      const title = String(node.title ?? '');
      // Order changes are tracked via orderKeys, not updatedAt.
      const changed =
        !match ||
        match.title !== title ||
        match.parentId !== effectiveParent;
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
    if (!seenBrowserIds.has(entry.browserId) && !matchedSyncedIds.has(entry.syncedId)) {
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
    const id = typeof entry.id === 'string' && entry.id.length > 0 && !DANGEROUS_ID_KEYS.has(entry.id) ? entry.id : null;
    const kind = entry.kind === 'bookmark' || entry.kind === 'folder' ? entry.kind : null;
    if (!id || !kind) continue;
    const rawParent = typeof entry.parentId === 'string' && entry.parentId.length > 0 && !DANGEROUS_ID_KEYS.has(entry.parentId) ? entry.parentId : 'other';
    const parentId = rawParent;
    const title = typeof entry.title === 'string' ? entry.title : '';
    const position = typeof entry.position === 'number' && Number.isFinite(entry.position) ? Math.max(0, Math.floor(entry.position)) : i;
    const updatedAt = typeof entry.updatedAt === 'number' && Number.isFinite(entry.updatedAt) && entry.updatedAt >= 0 ? entry.updatedAt : 0;

    if (kind === 'bookmark') {
      const safeUrl = canonicalBookmarkUrl(entry.url);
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
        .filter((t) => typeof t.id === 'string' && t.id.length > 0 && !DANGEROUS_ID_KEYS.has(t.id) && typeof t.deletedAt === 'number' && Number.isFinite(t.deletedAt) && t.deletedAt >= 0)
        .map((t) => ({ id: String(t.id), deletedAt: Number(t.deletedAt) }))
        .sort((a, b) => b.deletedAt - a.deletedAt)
        .slice(0, BOOKMARK_TOMBSTONE_MAX_COUNT)
    : [];

  const rawKeys = isObj(raw.orderKeys) ? raw.orderKeys : {};
  const cleanKeys: Record<string, string> = Object.create(null);
  for (const [k, v] of Object.entries(rawKeys)) {
    if (!DANGEROUS_ID_KEYS.has(k) && typeof v === 'string' && v.length > 0) cleanKeys[k] = v;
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
  const out: Record<string, string> = Object.create(null);
  for (const item of items) {
    if (DANGEROUS_ID_KEYS.has(item.id)) continue;
    out[item.id] = await sha256Hex(canonicalStringify(bookmarkCompareShape(item)));
  }
  return out;
}

export async function hasLocalBookmarkChanges(
  local: SyncBookmarksPayload,
  base: SyncBaseSnapshot | null,
): Promise<boolean> {
  if (!base || !base.bookmarks) return local.items.length > 0 || local.tombstones.length > 0;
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
  /** Maps re-keyed unmapped local syncedIds to their adopted remote syncedId on first merge. */
  adoptedIdMap?: Record<string, string>;
}

/**
 * On first-time bookmark Merge (when no prior synced base exists), reconciles
 * unmapped local bookmarks with identical remote bookmarks at the exact same
 * (parentId, title, canonicalUrl) 1-to-1 so pre-existing identical bookmarks
 * across two browsers share one syncedId instead of duplicating.
 * Folders are NEVER matched by title alone: an unmapped local folder is matched
 * to a remote folder at the same (parentId, title) only if they share at least
 * one identical direct bookmark (title + canonicalUrl).
 */
function reconcileFirstMergeLocalIds(
  local: SyncBookmarksPayload,
  remote: SyncBookmarksPayload,
  tombIds: ReadonlySet<string>,
): { local: SyncBookmarksPayload; adoptedIdMap: Record<string, string> } {
  const localIds = new Set(local.items.map((x) => x.id));
  const remoteIds = new Set(remote.items.map((x) => x.id));
  const adoptedIdMap: Record<string, string> = {};
  const claimedRemote = new Set<string>();

  const localItems = structuredClone(local.items);
  const localOrderKeys: Record<string, string> = { ...local.orderKeys };

  const bmUrl = (x: SyncBookmarkItem) => (x.url ? (canonicalBookmarkUrl(x.url) ?? x.url) : '');

  const subtreeBookmarkSigs = (items: ReadonlyArray<SyncBookmarkItem>, folderId: string): Set<string> => {
    const childrenByParent = new Map<string, SyncBookmarkItem[]>();
    for (const it of items) {
      const list = childrenByParent.get(it.parentId) ?? [];
      list.push(it);
      childrenByParent.set(it.parentId, list);
    }
    const sigs = new Set<string>();
    const visited = new Set<string>();
    const walk = (id: string, prefix: string) => {
      if (visited.has(id)) return;
      visited.add(id);
      for (const ch of childrenByParent.get(id) ?? []) {
        if (ch.kind === 'bookmark') {
          sigs.add(`${prefix}\0${ch.title}\0${bmUrl(ch)}`);
        } else {
          walk(ch.id, `${prefix}/${ch.title}`);
        }
      }
    };
    walk(folderId, '');
    return sigs;
  };

  // Pass 1: match unmapped folders bottom-up by matching parent chain titles and
  // at least one identical descendant bookmark signature (recursive path + title + URL).
  const folderById = new Map(localItems.filter((x) => x.kind === 'folder').map((f) => [f.id, f]));
  const remoteFolderById = new Map(remote.items.filter((x) => x.kind === 'folder').map((f) => [f.id, f]));
  const folderChainKey = (
    folder: SyncBookmarkItem,
    byId: ReadonlyMap<string, SyncBookmarkItem>,
  ): string => {
    const parts: string[] = [folder.title];
    let cur = folder.parentId;
    const seen = new Set<string>([folder.id]);
    while (!CANONICAL_ROOTS.has(cur) && !seen.has(cur)) {
      seen.add(cur);
      const p = byId.get(cur);
      if (!p) break;
      parts.push(p.title);
      cur = p.parentId;
    }
    return `${cur}\0${parts.reverse().join('\0')}`;
  };
  const depthOf = (f: SyncBookmarkItem): number => {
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
  const localFolders = localItems.filter((x) => x.kind === 'folder').sort((a, b) => depthOf(b) - depthOf(a));
  const remoteFolders = remote.items.filter((x) => x.kind === 'folder');

  for (const lf of localFolders) {
    if (remoteIds.has(lf.id) || tombIds.has(lf.id)) continue;
    const localChildSigs = subtreeBookmarkSigs(localItems, lf.id);
    if (localChildSigs.size === 0) continue; // Never match empty folders by title alone.
    const localChain = folderChainKey(lf, folderById);
    const candidate = remoteFolders.find((rf) => {
      if (localIds.has(rf.id) || claimedRemote.has(rf.id) || tombIds.has(rf.id)) return false;
      if (rf.title !== lf.title) return false;
      if (folderChainKey(rf, remoteFolderById) !== localChain) return false;
      const remoteChildSigs = subtreeBookmarkSigs(remote.items, rf.id);
      for (const sig of localChildSigs) {
        if (remoteChildSigs.has(sig)) return true;
      }
      return false;
    });
    if (candidate) {
      const oldId = lf.id;
      adoptedIdMap[oldId] = candidate.id;
      claimedRemote.add(candidate.id);
      lf.id = candidate.id;
      lf.updatedAt = candidate.updatedAt;
      if (localOrderKeys[oldId]) {
        localOrderKeys[candidate.id] = localOrderKeys[oldId];
        delete localOrderKeys[oldId];
      }
      for (const child of localItems) {
        if (child.parentId === oldId) child.parentId = candidate.id;
      }
      folderById.delete(oldId);
      folderById.set(candidate.id, lf);
    }
  }
  const subtreeBookmarkUrls = (items: ReadonlyArray<SyncBookmarkItem>, folderId: string): string[] => {
    const childrenByParent = new Map<string, SyncBookmarkItem[]>();
    for (const item of items) {
      const children = childrenByParent.get(item.parentId) ?? [];
      children.push(item);
      childrenByParent.set(item.parentId, children);
    }
    const urls: string[] = [];
    const visited = new Set<string>();
    const walk = (id: string) => {
      if (visited.has(id)) return;
      visited.add(id);
      for (const child of childrenByParent.get(id) ?? []) {
        if (child.kind === 'bookmark') urls.push(bmUrl(child));
        else walk(child.id);
      }
    };
    walk(folderId);
    return urls.filter(Boolean).sort();
  };

  for (const lf of localFolders) {
    if (remoteIds.has(lf.id) || tombIds.has(lf.id) || lf.id in adoptedIdMap) continue;
    const localUrls = subtreeBookmarkUrls(localItems, lf.id);
    if (localUrls.length === 0) continue;
    const localChain = folderChainKey(lf, folderById);
    const candidates = remoteFolders.filter((rf) => {
      if (localIds.has(rf.id) || claimedRemote.has(rf.id) || tombIds.has(rf.id)) return false;
      if (rf.title !== lf.title || folderChainKey(rf, remoteFolderById) !== localChain) return false;
      const remoteUrls = subtreeBookmarkUrls(remote.items, rf.id);
      return remoteUrls.length === localUrls.length && remoteUrls.every((url, index) => url === localUrls[index]);
    });
    if (candidates.length !== 1) continue;
    const candidate = candidates[0];
    const sameNameLocal = localFolders.filter((other) => other.id !== lf.id && other.title === lf.title && folderChainKey(other, folderById) === localChain && !(other.id in adoptedIdMap));
    if (sameNameLocal.length > 0) continue;
    const oldId = lf.id;
    adoptedIdMap[oldId] = candidate.id;
    claimedRemote.add(candidate.id);
    lf.id = candidate.id;
    lf.updatedAt = candidate.updatedAt;
    if (localOrderKeys[oldId]) {
      localOrderKeys[candidate.id] = localOrderKeys[oldId];
      delete localOrderKeys[oldId];
    }
    for (const child of localItems) if (child.parentId === oldId) child.parentId = candidate.id;
    folderById.delete(oldId);
    folderById.set(candidate.id, lf);
  }

  // Ensure adopted folder parentId references align with adopted remote parents.
  for (const lf of localItems) {
    if (lf.kind === 'folder' && lf.parentId in adoptedIdMap) {
      lf.parentId = adoptedIdMap[lf.parentId];
    }
  }

  // Pass 2: match unmapped bookmarks 1-to-1 by exact (parentId, title, canonicalUrl).
  const remoteBookmarksBySig = new Map<string, SyncBookmarkItem[]>();
  for (const rb of remote.items) {
    if (rb.kind !== 'bookmark') continue;
    if (localIds.has(rb.id) || tombIds.has(rb.id)) continue;
    const sig = `${rb.parentId}\0${rb.title}\0${bmUrl(rb)}`;
    const list = remoteBookmarksBySig.get(sig) ?? [];
    list.push(rb);
    remoteBookmarksBySig.set(sig, list);
  }

  for (const lb of localItems) {
    if (lb.kind !== 'bookmark') continue;
    if (remoteIds.has(lb.id) || tombIds.has(lb.id)) continue;
    const sig = `${lb.parentId}\0${lb.title}\0${bmUrl(lb)}`;
    const list = remoteBookmarksBySig.get(sig);
    while (list && list.length > 0) {
      const rb = list.shift()!;
      if (claimedRemote.has(rb.id)) continue;
      const oldId = lb.id;
      adoptedIdMap[oldId] = rb.id;
      claimedRemote.add(rb.id);
      lb.id = rb.id;
      lb.updatedAt = rb.updatedAt;
      if (localOrderKeys[oldId]) {
        localOrderKeys[rb.id] = localOrderKeys[oldId];
        delete localOrderKeys[oldId];
      }
      break;
    }
  }

  // Pass 2b: when a bookmark was renamed remotely while local mapping was absent
  // (for example after toggling bookmarks sync off and back on), match remaining
  // unmapped bookmarks 1-to-1 by (parentId, canonicalUrl) only when unique on both sides.
  const unmatchedLocalByUrl = new Map<string, SyncBookmarkItem[]>();
  for (const lb of localItems) {
    if (lb.kind !== 'bookmark') continue;
    if (remoteIds.has(lb.id) || tombIds.has(lb.id) || lb.id in adoptedIdMap) continue;
    const key = `${lb.parentId}\0${bmUrl(lb)}`;
    const list = unmatchedLocalByUrl.get(key) ?? [];
    list.push(lb);
    unmatchedLocalByUrl.set(key, list);
  }
  const unmatchedRemoteByUrl = new Map<string, SyncBookmarkItem[]>();
  for (const rb of remote.items) {
    if (rb.kind !== 'bookmark') continue;
    if (localIds.has(rb.id) || claimedRemote.has(rb.id) || tombIds.has(rb.id)) continue;
    const key = `${rb.parentId}\0${bmUrl(rb)}`;
    const list = unmatchedRemoteByUrl.get(key) ?? [];
    list.push(rb);
    unmatchedRemoteByUrl.set(key, list);
  }
  for (const [key, localList] of unmatchedLocalByUrl.entries()) {
    const remoteList = unmatchedRemoteByUrl.get(key);
    if (localList.length !== 1 || !remoteList || remoteList.length !== 1) continue;
    const lb = localList[0];
    const rb = remoteList[0];
    const oldId = lb.id;
    adoptedIdMap[oldId] = rb.id;
    claimedRemote.add(rb.id);
    lb.id = rb.id;
    if (localOrderKeys[oldId]) {
      localOrderKeys[rb.id] = localOrderKeys[oldId];
      delete localOrderKeys[oldId];
    }
  }

  return {
    local: {
      items: localItems,
      tombstones: local.tombstones,
      orderKeys: localOrderKeys,
    },
    adoptedIdMap,
  };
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

  if (mode === 'replace') {
    const localHashes = await computeBookmarkHashes(local.items);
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

  const tombMap = new Map<string, SyncBookmarkTombstone>();
  for (const t of [...local.tombstones, ...remote.tombstones]) {
    const prev = tombMap.get(t.id);
    if (!prev || t.deletedAt > prev.deletedAt) tombMap.set(t.id, t);
  }

  let effectiveLocal = local;
  let adoptedIdMap: Record<string, string> | undefined;
  if (!base?.bookmarks) {
    const reconciled = reconcileFirstMergeLocalIds(local, remote, new Set(tombMap.keys()));
    effectiveLocal = reconciled.local;
    if (Object.keys(reconciled.adoptedIdMap).length > 0) {
      adoptedIdMap = reconciled.adoptedIdMap;
    }
  }

  const localHashes = await computeBookmarkHashes(effectiveLocal.items);
  const remoteHashes = await computeBookmarkHashes(remote.items);

  const localById = new Map(effectiveLocal.items.map((x) => [x.id, x]));
  const remoteById = new Map(remote.items.map((x) => [x.id, x]));

  const allIds = new Set<string>([...localById.keys(), ...remoteById.keys(), ...tombMap.keys()]);
  const outItems: SyncBookmarkItem[] = [];
  const outOrder: Record<string, string> = {};
  const nextTombstones: SyncBookmarkTombstone[] = [];
  const baseHashes = base?.bookmarks;
  const baseOrder = base?.bookmarkOrderKeys ?? {};
  const deletedFolderTs = new Map<string, number>();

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
      if (tomb) {
        nextTombstones.push(tomb);
        deletedFolderTs.set(id, tomb.deletedAt);
      }
      continue;
    }

    if (l && !r) {
      if (tomb) {
        if (tomb.deletedAt >= l.updatedAt) {
          deleted += 1;
          nextTombstones.push(tomb);
          if (l.kind === 'folder') deletedFolderTs.set(id, tomb.deletedAt);
          continue;
        }
        outItems.push(structuredClone(l));
        if (effectiveLocal.orderKeys[id]) outOrder[id] = effectiveLocal.orderKeys[id];
        nextTombstones.push(tomb);
        continue;
      }
      if (baseHash !== undefined && localHashes[id] === baseHash) {
        deleted += 1;
        nextTombstones.push({ id, deletedAt: now });
        if (l.kind === 'folder') deletedFolderTs.set(id, now);
        continue;
      }
      outItems.push(structuredClone(l));
      if (effectiveLocal.orderKeys[id]) outOrder[id] = effectiveLocal.orderKeys[id];
      continue;
    }

    if (!l && r) {
      if (tomb) {
        if (tomb.deletedAt >= r.updatedAt) {
          nextTombstones.push(tomb);
          if (r.kind === 'folder') deletedFolderTs.set(id, tomb.deletedAt);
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
        if (r.kind === 'folder') deletedFolderTs.set(id, now);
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
      if (loc.kind === 'folder' || rem.kind === 'folder') deletedFolderTs.set(id, tomb.deletedAt);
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

    const mergedKey = mergeSingleOrderKey(effectiveLocal.orderKeys[id], remote.orderKeys[id], baseOrder[id], preferRemoteOrder);
    if (mergedKey) outOrder[id] = mergedKey;
    outItems.push(winner);
  }

  // Cascade folder deletions to descendants whose updatedAt is not newer than
  // the deleted ancestor folder's tombstone, instead of rescuing them to 'other'.
  if (deletedFolderTs.size > 0) {
    const parentLookup = new Map<string, string>();
    for (const item of remote.items) parentLookup.set(item.id, item.parentId);
    for (const item of effectiveLocal.items) parentLookup.set(item.id, item.parentId);
    for (const item of outItems) parentLookup.set(item.id, item.parentId);

    const outById = new Map(outItems.map((x) => [x.id, x]));
    const cascadedIds = new Set<string>();
    const deleteTsMemo = new Map<string, number | null>();
    const effectiveDeleteTs = (id: string, visiting: Set<string>): number | null => {
      if (CANONICAL_ROOTS.has(id)) return null;
      if (deleteTsMemo.has(id)) return deleteTsMemo.get(id)!;
      if (visiting.has(id)) return null;
      visiting.add(id);

      const live = outById.get(id);
      if (!live) {
        const directDel = deletedFolderTs.get(id) ?? null;
        if (directDel !== null) {
          deleteTsMemo.set(id, directDel);
          return directDel;
        }
        const p = parentLookup.get(id);
        const inherited = p ? effectiveDeleteTs(p, visiting) : null;
        deleteTsMemo.set(id, inherited);
        return inherited;
      }
      const parentDel = effectiveDeleteTs(live.parentId, visiting);
      if (parentDel !== null && parentDel >= live.updatedAt) {
        deleteTsMemo.set(id, parentDel);
        return parentDel;
      }
      // Surviving concurrently edited folder stops cascade for its descendants.
      deleteTsMemo.set(id, null);
      return null;
    };

    for (let i = outItems.length - 1; i >= 0; i -= 1) {
      const item = outItems[i];
      const delTs = effectiveDeleteTs(item.id, new Set());
      if (delTs !== null) {
        outItems.splice(i, 1);
        delete outOrder[item.id];
        cascadedIds.add(item.id);
        nextTombstones.push({ id: item.id, deletedAt: delTs });
        if (localById.has(item.id)) deleted += 1;
      }
    }
    if (cascadedIds.size > 0) {
      // Deduplicate tombstones keeping newest deletedAt per id.
      const dedup = new Map<string, SyncBookmarkTombstone>();
      for (const t of nextTombstones) {
        const prev = dedup.get(t.id);
        if (!prev || t.deletedAt > prev.deletedAt) dedup.set(t.id, t);
      }
      nextTombstones.splice(0, nextTombstones.length, ...dedup.values());
    }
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
    Boolean(adoptedIdMap) ||
    canonicalStringify(localHashes) !== canonicalStringify(outHashes) ||
    canonicalStringify(effectiveLocal.orderKeys) !== canonicalStringify(finalOrderKeys);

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
    ...(adoptedIdMap ? { adoptedIdMap } : {}),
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
  _mode: FirstSyncMode = 'merge',
  adoptedIdMap?: Record<string, string>,
  onCheckpoint?: (partial: LocalBookmarksMap) => Promise<void> | void,
): Promise<LocalBookmarksMap> {
  const initialTree = await bookmarksApi.getTree();
  const roots = discoverBrowserRoots(initialTree);
  const liveById = indexLiveNodes(initialTree);

  const mergedById = new Map(merged.items.map((x) => [x.id, x]));

  const remappedLocalBrowserIds: Record<string, string> = {};
  for (const [sid, bid] of Object.entries(localBrowserIdBySyncedId)) {
    const mappedSid = adoptedIdMap?.[sid] ?? sid;
    remappedLocalBrowserIds[mappedSid] = bid;
  }

  // Build initial syncedId -> live browserId mapping from local snapshot and saved map.
  const syncedToBrowser = new Map<string, string>();
  const seedPair = (syncedId: string, browserId: string, expectedKind?: 'bookmark' | 'folder') => {
    const live = liveById.get(browserId);
    if (!live || live.type === 'separator' || roots.rootBrowserIds.has(browserId)) return;
    const liveKind = typeof live.url === 'string' ? 'bookmark' : 'folder';
    if (expectedKind && liveKind !== expectedKind) return;
    syncedToBrowser.set(syncedId, browserId);
  };
  for (const [sid, bid] of Object.entries(remappedLocalBrowserIds)) {
    seedPair(sid, bid);
  }
  for (const entry of Object.values(localMap.entries)) {
    const mappedSid = adoptedIdMap?.[entry.syncedId] ?? entry.syncedId;
    if (!syncedToBrowser.has(mappedSid)) {
      seedPair(mappedSid, entry.browserId, entry.kind);
    }
  }

  const removedIds = new Set<string>();
  const retainedUnsyncedFolderIds = new Set<string>(localMap.retainedUnsyncedFolderIds ?? []);
  const buildRetainedFolderList = (byId: Map<string, BrowserBookmarkNode>, activeBrowserIds: Set<string>): string[] => {
    const hasUnsyncedLive = (id: string): boolean => {
      const node = byId.get(id);
      if (!node?.children) return false;
      for (const ch of node.children) {
        if (removedIds.has(ch.id)) continue;
        if (ch.type === 'separator') return true;
        if (typeof ch.url === 'string') {
          if (!sanitizeUrl(ch.url)) return true;
        } else if (hasUnsyncedLive(ch.id)) {
          return true;
        }
      }
      return false;
    };
    const out: string[] = [];
    for (const id of retainedUnsyncedFolderIds) {
      if (removedIds.has(id) || activeBrowserIds.has(id)) continue;
      const live = byId.get(id);
      if (!live || live.type === 'separator' || typeof live.url === 'string' || roots.rootBrowserIds.has(id)) continue;
      if (!hasUnsyncedLive(id)) continue;
      out.push(id);
    }
    return out;
  };
  const buildPartialMap = (): LocalBookmarksMap => {
    const partialEntries: Record<string, LocalBookmarkMapEntry> = {};
    const activeBrowserIds = new Set<string>();
    for (const entry of Object.values(localMap.entries)) {
      if (removedIds.has(entry.browserId) || retainedUnsyncedFolderIds.has(entry.browserId)) continue;
      const mappedSid = adoptedIdMap?.[entry.syncedId] ?? entry.syncedId;
      partialEntries[mappedSid] = { ...entry, syncedId: mappedSid };
    }
    for (const item of merged.items) {
      const bid = syncedToBrowser.get(item.id);
      if (!bid || removedIds.has(bid)) continue;
      activeBrowserIds.add(bid);
      const live = liveById.get(bid);
      const liveUrl =
        item.kind === 'bookmark'
          ? (canonicalBookmarkUrl(live?.url) ?? canonicalBookmarkUrl(item.url) ?? item.url)
          : undefined;
      partialEntries[item.id] = {
        syncedId: item.id,
        browserId: bid,
        kind: item.kind,
        parentId: item.parentId,
        title: typeof live?.title === 'string' ? live.title : item.title,
        ...(liveUrl ? { url: liveUrl } : {}),
        position: item.position,
        updatedAt: item.updatedAt,
      };
    }
    const keptRetained = buildRetainedFolderList(liveById, activeBrowserIds);
    return {
      entries: partialEntries,
      tombstones: structuredClone(localMap.tombstones),
      orderKeys: structuredClone(localMap.orderKeys),
      ...(keptRetained.length > 0 ? { retainedUnsyncedFolderIds: keptRetained } : {}),
    };
  };

  // Step 1: Remove items that were deleted remotely (or removed by Replace).
  const candidateRemovals: Array<{ browserId: string; kind: 'bookmark' | 'folder' }> = [];
  const queuedRemoval = new Set<string>();
  const enqueueRemoval = (syncedId: string, browserId: string) => {
    if (mergedById.has(syncedId)) return;
    if (queuedRemoval.has(browserId) || roots.rootBrowserIds.has(browserId)) return;
    const live = liveById.get(browserId);
    if (!live || live.type === 'separator') return;
    if (typeof live.url === 'string' && !sanitizeUrl(live.url)) return;
    queuedRemoval.add(browserId);
    candidateRemovals.push({
      browserId,
      kind: typeof live.url === 'string' ? 'bookmark' : 'folder',
    });
  };

  for (const entry of Object.values(localMap.entries)) {
    const mappedSid = adoptedIdMap?.[entry.syncedId] ?? entry.syncedId;
    enqueueRemoval(mappedSid, entry.browserId);
  }
  for (const [sid, bid] of Object.entries(remappedLocalBrowserIds)) {
    enqueueRemoval(sid, bid);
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

  const markRemovedSubtree = (id: string) => {
    removedIds.add(id);
    const node = liveById.get(id);
    if (node?.children) {
      for (const ch of node.children) markRemovedSubtree(ch.id);
    }
  };
  const folderHasUnsyncedBookmark = (id: string): boolean => {
    const node = liveById.get(id);
    if (!node?.children) return false;
    for (const ch of node.children) {
      if (removedIds.has(ch.id)) continue;
      if (typeof ch.url === 'string') {
        if (!sanitizeUrl(ch.url)) return true;
      } else if (ch.type !== 'separator' && folderHasUnsyncedBookmark(ch.id)) {
        return true;
      }
    }
    return false;
  };
  const browserToSurvivingSynced = new Set<string>();
  for (const item of merged.items) {
    const bid = syncedToBrowser.get(item.id);
    if (bid) browserToSurvivingSynced.add(bid);
  }
  const folderHasSurvivingSyncedChild = (id: string): boolean => {
    const node = liveById.get(id);
    if (!node?.children) return false;
    for (const ch of node.children) {
      if (removedIds.has(ch.id)) continue;
      if (browserToSurvivingSynced.has(ch.id)) return true;
      if (ch.type !== 'separator' && folderHasSurvivingSyncedChild(ch.id)) return true;
    }
    return false;
  };
  const deferredFolderRemovals: string[] = [];
  try {
    for (const rem of candidateRemovals) {
      if (removedIds.has(rem.browserId)) continue;
      if (rem.kind === 'folder' && folderHasUnsyncedBookmark(rem.browserId)) {
        // Keep folder intact when it holds non-http(s) bookmarks (e.g. bookmarklets);
        // its synced http(s) children were already removed individually above.
        // Record the folder id so subsequent local reads do not re-emit it empty.
        retainedUnsyncedFolderIds.add(rem.browserId);
        continue;
      }
      if (rem.kind === 'folder' && folderHasSurvivingSyncedChild(rem.browserId)) {
        // Move surviving children out in Steps 2-3 before removing this folder.
        deferredFolderRemovals.push(rem.browserId);
        continue;
      }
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
      if (existingBid && live && live.type !== 'separator' && typeof live.url !== 'string') {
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
      const safeUrl = canonicalBookmarkUrl(bm.url);
      if (!safeUrl) continue;
      const targetParent = resolveBrowserParentId(bm.parentId, roots, syncedToBrowser);
      if (!targetParent) continue;
      const existingBid = syncedToBrowser.get(bm.id);
      const live = existingBid ? liveById.get(existingBid) : undefined;
      if (existingBid && live && typeof live.url === 'string') {
        const liveCanon = canonicalBookmarkUrl(live.url) ?? live.url;
        if (live.title !== bm.title || liveCanon !== safeUrl) {
          const updated = await bookmarksApi.update(existingBid, { title: bm.title, url: safeUrl });
          live.title = updated?.title ?? bm.title;
          live.url = updated?.url ?? safeUrl;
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

    // Step 3b: Remove deferred deleted folders once surviving children moved out.
    if (deferredFolderRemovals.length > 0) {
      const postMoveTree = await bookmarksApi.getTree();
      const postMoveById = indexLiveNodes(postMoveTree);
      for (const bid of deferredFolderRemovals) {
        const node = postMoveById.get(bid);
        if (!node) continue;
        if (node.children && node.children.length > 0) {
          // Folder still holds unsynced children (e.g. a Firefox separator or bookmarklet);
          // keep it locally and record it so readLocalBookmarks does not resurrect it empty.
          retainedUnsyncedFolderIds.add(bid);
          continue;
        }
        try {
          await bookmarksApi.removeTree(bid);
          removedIds.add(bid);
        } catch { /* ignore */ }
      }
    }

    // Step 4: Enforce exact sibling order within each browser parent while
    // preserving the exact slot indices of unsynced siblings (such as Firefox separators).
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
      const desiredIds = desiredItems.map((it) => syncedToBrowser.get(it.id)!).filter(Boolean);
      const desiredSet = new Set(desiredIds);
      const targetOrder: string[] = [];
      let desiredCursor = 0;
      for (const id of liveOrder) {
        if (desiredSet.has(id)) {
          if (desiredCursor < desiredIds.length) {
            targetOrder.push(desiredIds[desiredCursor]);
            desiredCursor += 1;
          }
        } else {
          targetOrder.push(id);
        }
      }
      while (desiredCursor < desiredIds.length) {
        targetOrder.push(desiredIds[desiredCursor]);
        desiredCursor += 1;
      }
      for (let i = 0; i < targetOrder.length; i += 1) {
        const want = targetOrder[i];
        if (liveOrder[i] === want) continue;
        if (desiredSet.has(want)) {
          const curIdx = liveOrder.indexOf(want);
          if (curIdx === i || curIdx < 0) continue;
          await bookmarksApi.move(want, { parentId: browserParentId, index: i });
          liveOrder.splice(curIdx, 1);
          liveOrder.splice(i, 0, want);
        } else {
          // Keep unsynced sibling (e.g. Firefox separator) untouched by shifting any
          // synced items sitting ahead of it into their later target positions.
          let guard = liveOrder.length * 2;
          while (guard > 0 && liveOrder[i] !== want && desiredSet.has(liveOrder[i])) {
            guard -= 1;
            const displaced = liveOrder[i];
            const unsyncedIdx = liveOrder.indexOf(want);
            if (unsyncedIdx < 0) break;
            const dest = Math.max(unsyncedIdx, Math.min(liveOrder.length - 1, targetOrder.indexOf(displaced)));
            await bookmarksApi.move(displaced, { parentId: browserParentId, index: dest });
            liveOrder.splice(i, 1);
            liveOrder.splice(dest, 0, displaced);
          }
        }
      }
    }
  } catch (err) {
    if (onCheckpoint) {
      try {
        await onCheckpoint(buildPartialMap());
      } catch {
        /* best-effort checkpoint so partial apply never hides the original error */
      }
    }
    throw err;
  }

  // Step 5: Build refreshed local syncedId <-> browserId map using the live
  // post-apply nodes so browser URL canonicalization never triggers a false edit.
  const finalTree = await bookmarksApi.getTree();
  const finalById = indexLiveNodes(finalTree);
  const nextEntries: Record<string, LocalBookmarkMapEntry> = {};
  const activeBrowserIds = new Set<string>();
  for (const item of merged.items) {
    const bid = syncedToBrowser.get(item.id);
    if (!bid) continue;
    activeBrowserIds.add(bid);
    const live = finalById.get(bid) ?? liveById.get(bid);
    const liveUrl =
      item.kind === 'bookmark'
        ? (canonicalBookmarkUrl(live?.url) ?? canonicalBookmarkUrl(item.url) ?? item.url)
        : undefined;
    nextEntries[item.id] = {
      syncedId: item.id,
      browserId: bid,
      kind: item.kind,
      parentId: item.parentId,
      title: typeof live?.title === 'string' ? live.title : item.title,
      ...(liveUrl ? { url: liveUrl } : {}),
      position: item.position,
      updatedAt: item.updatedAt,
    };
  }
  const keptRetained = buildRetainedFolderList(finalById, activeBrowserIds);

  return {
    entries: nextEntries,
    tombstones: structuredClone(merged.tombstones),
    orderKeys: structuredClone(merged.orderKeys),
    ...(keptRetained.length > 0 ? { retainedUnsyncedFolderIds: keptRetained } : {}),
  };
}
