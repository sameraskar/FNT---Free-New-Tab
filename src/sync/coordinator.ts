import type { Doc } from '../types';
import { decodeBase64 } from '../data/base64';
import {
  applyBookmarksToBrowser,
  computeBookmarkHashes,
  getDefaultBookmarksApi,
  hasLocalBookmarkChanges,
  loadLocalBookmarksMap,
  readLocalBookmarks,
  saveLocalBookmarksMap,
  type BrowserBookmarksApi,
  type LocalBookmarksMap,
  type LocalBookmarksSnapshot,
} from './bookmarks';
import { parseEnvelopeShape } from './crypto';
import { applyRemoteEnvelope, inspectRemoteBookmarks, mergeAncestorHashes, packSyncEnvelope } from './engine';
import {
  inspectSyncFileText,
  loadSyncFileHandle,
  queryHandlePermission,
  readSyncFileFromHandle,
  writeSyncFileAtomic,
  type SyncFileHandleLike,
} from './file-route';
import {
  canonicalStringify,
  prepareLocalWallpaperForSync,
  reconcileOrderKeys,
  sha256Hex,
  type LocalWallpaperPrep,
} from './payload';
import { computeBaseSnapshot, hasLocalChangesSinceBase, syncedWallpaperShape } from './merge';
import { computeKeyVerifier, isSyncEnabledCached, loadRememberedSyncKey, loadSyncState, saveSyncState } from './state';
import type {
  FirstSyncMode,
  MergeReport,
  SyncBookmarksPayload,
  SyncKeyMaterial,
  SyncRouteKind,
  SyncState,
  SyncWallpaperBlob,
} from './types';
import { loadWebDavConfig, webdavGet, webdavPut, type WebDavConfig } from './webdav';

export interface SyncRunOptions {
  firstSyncMode?: FirstSyncMode;
  bookmarksFirstSyncMode?: FirstSyncMode;
  forceMirror?: boolean;
}

export interface SyncCoordinatorDeps {
  getDoc: () => Doc;
  replaceDoc: (doc: Doc) => Promise<boolean>;
  getBlob?: (key: string) => Promise<Blob | null>;
  putBlob?: (key: string, blob: Blob) => Promise<void>;
  getBookmarksApi?: () => BrowserBookmarksApi | null;
  loadBookmarksMap?: () => Promise<LocalBookmarksMap>;
  saveBookmarksMap?: (map: LocalBookmarksMap) => Promise<void>;
  getHandle?: () => Promise<SyncFileHandleLike | null>;
  loadState?: () => Promise<SyncState>;
  saveState?: (state: SyncState) => Promise<void>;
  getKeyMaterial?: () => Promise<SyncKeyMaterial | null>;
  onStatusChange?: (state: SyncState) => void;
  onUndoAvailable?: (previousDoc: Doc, report: MergeReport, kind?: 'merge' | 'replace') => void;
  getWebDavConfig?: () => Promise<WebDavConfig | null>;
  fetchImpl?: typeof fetch;
  /** Synchronous check before scheduling a debounce timer (prevents timers when sync is off). */
  isEnabled?: () => boolean;
}

export interface SyncRunOutcome {
  ok: boolean;
  code?: 'ok' | 'no-key' | 'no-file' | 'permission' | 'partial' | 'replay' | 'wrong-passphrase' | 'error';
  message: string;
  wallpaperNote?: string | null;
  report?: MergeReport | null;
  changed?: boolean;
  envelopeText?: string;
  wrotePrimary?: boolean;
}

async function installSyncedWallpaperBlob(
  targetDoc: Doc,
  fallbackLocalDoc: Doc,
  blob: SyncWallpaperBlob,
  putBlob: ((key: string, b: Blob) => Promise<void>) | undefined,
  now: number,
): Promise<{ installed: boolean; note?: string }> {
  if (!putBlob) {
    targetDoc.settings.wallpaper = structuredClone(fallbackLocalDoc.settings.wallpaper);
    return { installed: false };
  }
  try {
    const bytes = decodeBase64(blob.dataB64);
    const blobObj = new Blob([bytes as BlobPart], { type: blob.mime });
    const suffix = `-sync-${blob.hash.slice(0, 16)}`;
    const existingPool = targetDoc.settings.wallpaper.storedKeys ?? [];
    const reused = existingPool.find((k) => k.endsWith(suffix));
    const key = reused ?? `wallpaper-${now}${suffix}`;
    await putBlob(key, blobObj);
    const wp = targetDoc.settings.wallpaper;
    const avgColor = blob.avgColor ?? wp.avgColor ?? '#121417';
    wp.mode = 'image';
    wp.imageKey = key;
    wp.avgColor = avgColor;
    wp.storedKeys = [...new Set([...existingPool, key])].slice(-12);
    wp.storedAvgColors = { ...(wp.storedAvgColors ?? {}), [key]: avgColor };
    targetDoc.wallpaperMeta = { updatedAt: new Date(now).toISOString() };
    return { installed: true };
  } catch {
    targetDoc.settings.wallpaper = structuredClone(fallbackLocalDoc.settings.wallpaper);
    return { installed: false, note: 'Could not store synced wallpaper image locally; other changes synced.' };
  }
}

const DEFAULT_DEBOUNCE_MS = 2500;

function checkKeyMatchesEnvelope(key: SyncKeyMaterial, rawText: string): { ok: true } | { ok: false; message: string } {
  const shape = parseEnvelopeShape(rawText);
  if (!shape.ok) return { ok: true };
  const { vaultSalt, iterations } = shape.envelope.kdf;
  if (key.vaultSalt !== vaultSalt || key.iterations !== iterations) {
    return {
      ok: false,
      message: 'Your session key does not match this sync file. Enter the passphrase that created it to unlock.',
    };
  }
  return { ok: true };
}

function nextPreviousBase(state: SyncState, nextGeneration: number): SyncState['previousBase'] {
  if (state.base && state.base.generation < nextGeneration) return state.base;
  return state.previousBase ?? null;
}

function docUndoFingerprint(doc: Doc): string {
  return canonicalStringify({
    dials: doc.dials,
    folders: doc.folders,
    todos: doc.todos,
    notes: doc.notes,
    settings: doc.settings,
    weatherCities: doc.weatherCities,
  });
}

// Cross-tab lock helper using Web Locks when available.
// Environments without navigator.locks (such as jsdom or older restricted contexts)
// fall back to the per-tab running mutex plus safe same-generation merge.
async function withCrossTabLock<T>(
  fn: () => Promise<T>,
  busyResult: T,
): Promise<T> {
  const locks = (globalThis as { navigator?: { locks?: { request?: (name: string, opts: { ifAvailable: boolean }, cb: (lock: unknown) => Promise<T>) => Promise<T> } } }).navigator?.locks;
  if (typeof locks?.request !== 'function') {
    return fn();
  }
  return locks.request('freenewtab-sync-lock', { ifAvailable: true }, async (lock) => {
    if (!lock) return busyResult;
    return fn();
  });
}

export function createSyncCoordinator(deps: SyncCoordinatorDeps) {
  const getHandle = deps.getHandle ?? loadSyncFileHandle;
  const loadState = deps.loadState ?? loadSyncState;
  const saveState = deps.saveState ?? saveSyncState;
  const getKeyMaterial = deps.getKeyMaterial ?? loadRememberedSyncKey;
  const getBookmarksApi = deps.getBookmarksApi ?? getDefaultBookmarksApi;
  const loadBookmarksMap = deps.loadBookmarksMap ?? loadLocalBookmarksMap;
  const saveBookmarksMap = deps.saveBookmarksMap ?? saveLocalBookmarksMap;

  const getWebDavConfig = deps.getWebDavConfig ?? loadWebDavConfig;
  const fetchImpl = deps.fetchImpl;

  type ActiveBookmarksPrep =
    | { active: false }
    | {
        active: true;
        bmApi: BrowserBookmarksApi;
        localMap: LocalBookmarksMap;
        snap: LocalBookmarksSnapshot;
      };

  const prepareBookmarksForRun = async (state: SyncState, now: number): Promise<ActiveBookmarksPrep> => {
    if (!state.bookmarksEnabled) return { active: false };
    const bmApi = getBookmarksApi();
    if (!bmApi) {
      throw new Error('Bookmarks permission is not available. Grant bookmarks access or turn off bookmarks sync.');
    }
    const localMap = await loadBookmarksMap();
    const snap = await readLocalBookmarks(bmApi, localMap, now);
    return { active: true, bmApi, localMap, snap };
  };

  const commitLocalBookmarksMapOnly = async (bmPrep: ActiveBookmarksPrep): Promise<void> => {
    if (!bmPrep.active) return;
    const entries: LocalBookmarksMap['entries'] = {};
    for (const item of bmPrep.snap.payload.items) {
      const bid = bmPrep.snap.browserIdBySyncedId[item.id];
      if (!bid) continue;
      entries[item.id] = {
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
    const activeBrowserIds = new Set(Object.values(entries).map((e) => e.browserId));
    const retained = (bmPrep.localMap.retainedUnsyncedFolderIds ?? []).filter((id) => !activeBrowserIds.has(id));
    await saveBookmarksMap({
      entries,
      tombstones: bmPrep.snap.payload.tombstones,
      orderKeys: bmPrep.snap.payload.orderKeys,
      ...(retained.length > 0 ? { retainedUnsyncedFolderIds: retained } : {}),
    });
  };

  const attachBookmarksToBase = async (
    base: SyncState['base'],
    bmPayload: SyncBookmarksPayload | undefined,
  ): Promise<void> => {
    if (!base || !bmPayload) return;
    base.bookmarks = await computeBookmarkHashes(bmPayload.items);
    base.bookmarkOrderKeys = bmPayload.orderKeys;
  };

  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let running = false;
  let pendingUndo: {
    preMergeDoc: Doc;
    postMergeRevision: number;
    postMergeHash: string;
    at: string;
    docChanged: boolean;
    docReplaced: boolean;
    bookmarksReplaced: boolean;
    docRestored?: boolean;
    preState?: SyncState | null;
    preBookmarks?: {
      payload: SyncBookmarksPayload;
      map: LocalBookmarksMap;
      browserIdBySyncedId: Record<string, string>;
    } | null;
  } | null = null;

  const canUndo = () => {
    if (!pendingUndo) return false;
    const cur = deps.getDoc();
    if (cur.revision !== pendingUndo.postMergeRevision || docUndoFingerprint(cur) !== pendingUndo.postMergeHash) {
      pendingUndo = null;
      return false;
    }
    return true;
  };

  const lastUndoKind = (): 'merge' | 'replace' | null => {
    if (!canUndo() || !pendingUndo) return null;
    return pendingUndo.docReplaced || pendingUndo.bookmarksReplaced ? 'replace' : 'merge';
  };

  const clearPendingUndo = () => {
    pendingUndo = null;
  };

  const undoLastMerge = async (): Promise<{ ok: boolean; message: string }> => {
    if (!pendingUndo) return { ok: false, message: 'No recent sync merge to undo.' };
    const cur = deps.getDoc();
    if (cur.revision !== pendingUndo.postMergeRevision || docUndoFingerprint(cur) !== pendingUndo.postMergeHash) {
      pendingUndo = null;
      return { ok: false, message: 'Undo expired because local changes were made after the merge.' };
    }
    cancelScheduledSync();
    const { docChanged, docReplaced, bookmarksReplaced } = pendingUndo;
    const preState = pendingUndo.preState ?? null;
    const preBookmarks = pendingUndo.preBookmarks ?? null;
    const target = structuredClone(pendingUndo.preMergeDoc);
    const pauseRoutesNow = async (resultMsg: string) => {
      const state = await loadState();
      const pauseRoute = preState ? preState.lastGeneration === 0 : false;
      const disableBookmarks = Boolean(bookmarksReplaced && (!preState || !preState.bookmarksInitialized));
      const pausedState: SyncState = {
        ...state,
        fileEnabled: pauseRoute ? false : state.fileEnabled,
        webdavEnabled: pauseRoute ? false : state.webdavEnabled,
        bookmarksEnabled: disableBookmarks ? false : state.bookmarksEnabled,
        bookmarksInitialized: disableBookmarks ? false : state.bookmarksInitialized,
      };
      await updateStatus(pausedState, { result: resultMsg });
    };

    if (docReplaced) {
      // Undoing a first-sync Replace restores the exact pre-replace local copy
      // and pauses the newly connected route so the next local edit never merges into remote.
      if (!pendingUndo.docRestored) {
        const ok = await deps.replaceDoc(target);
        if (!ok) {
          return { ok: false, message: 'Could not restore the document before replace.' };
        }
        const afterDoc = deps.getDoc();
        pendingUndo.docRestored = true;
        pendingUndo.postMergeRevision = afterDoc.revision;
        pendingUndo.postMergeHash = docUndoFingerprint(afterDoc);
      }
      if (preBookmarks) {
        const bmApi = getBookmarksApi();
        if (!bmApi) {
          const msg = 'Restored local dials, but the browser bookmarks API is unavailable.';
          await pauseRoutesNow(msg);
          return { ok: false, message: msg };
        }
        try {
          const curMap = await loadBookmarksMap();
          const curMapForUndo: LocalBookmarksMap = {
            entries: curMap.entries,
            tombstones: curMap.tombstones,
            orderKeys: curMap.orderKeys,
          };
          const curSnap = await readLocalBookmarks(bmApi, curMapForUndo);
          const preBrowserIds: Record<string, string> = { ...preBookmarks.browserIdBySyncedId };
          for (const entry of Object.values(preBookmarks.map.entries)) {
            preBrowserIds[entry.syncedId] = entry.browserId;
          }
          const mergedUndoMap: LocalBookmarksMap = {
            entries: { ...preBookmarks.map.entries, ...curMap.entries },
            tombstones: curMap.tombstones,
            orderKeys: curMap.orderKeys,
          };
          const restoredMap = await applyBookmarksToBrowser(
            bmApi,
            preBookmarks.payload,
            mergedUndoMap,
            { ...preBrowserIds, ...curSnap.browserIdBySyncedId },
            'replace',
            undefined,
            async (partial) => { await saveBookmarksMap(partial); },
          );
          await saveBookmarksMap(restoredMap);
        } catch (err) {
          const detail = (err as Error).message || 'Could not restore browser bookmarks.';
          const msg = `Restored local dials, but could not restore browser bookmarks: ${detail}`;
          await pauseRoutesNow(msg);
          return { ok: false, message: msg };
        }
      }
      pendingUndo = null;
      const state = await loadState();
      const pauseRoute = preState ? preState.lastGeneration === 0 : false;
      const disableBookmarks = Boolean(bookmarksReplaced && preState && !preState.bookmarksInitialized);
      const restoredState: SyncState = preState
        ? {
            ...state,
            fileEnabled: pauseRoute ? false : state.fileEnabled,
            webdavEnabled: pauseRoute ? false : state.webdavEnabled,
            bookmarksEnabled: disableBookmarks ? false : state.bookmarksEnabled,
            lastGeneration: preState.lastGeneration,
            lastEnvelopeHash: preState.lastEnvelopeHash,
            lastEtag: preState.lastEtag,
            bookmarksInitialized: preState.bookmarksInitialized,
            base: preState.base,
            previousBase: preState.previousBase ?? null,
            knownAncestors: preState.knownAncestors ?? [],
          }
        : state;
      await updateStatus(restoredState, { result: 'Reverted replace. Local copy restored.' });
      return { ok: true, message: 'Reverted replace. Local copy restored.' };
    }

    if (docChanged && !bookmarksReplaced && !pendingUndo.docRestored) {
      // Bump updatedAt and clear matching tombstones for items restored from
      // preMergeDoc that the undone merge had deleted or overwritten, so a confirmed
      // cross-device undo propagates instead of being blocked by tombstones.
      const now = Date.now();
      const maxTombDeleted = new Map<string, number>();
      for (const t of cur.tombstones) {
        const k = `${t.kind}:${t.id}`;
        const prev = maxTombDeleted.get(k) ?? 0;
        if (t.deletedAt > prev) maxTombDeleted.set(k, t.deletedAt);
      }
      const restoredKeys = new Set<string>();
      const bumpRestored = <T extends { id: string; updatedAt: number }>(
        kind: 'dial' | 'folder' | 'todo' | 'note',
        preList: T[],
        postList: T[],
      ) => {
        const postById = new Map(postList.map((item) => [item.id, item]));
        for (const item of preList) {
          const key = `${kind}:${item.id}`;
          const postItem = postById.get(item.id);
          const tombTs = maxTombDeleted.get(key) ?? 0;
          if (!postItem || tombTs > 0 || postItem.updatedAt > item.updatedAt) {
            item.updatedAt = Math.max(now, tombTs + 1, (postItem?.updatedAt ?? 0) + 1, item.updatedAt + 1);
            restoredKeys.add(key);
          }
        }
      };
      bumpRestored('dial', target.dials, cur.dials);
      bumpRestored('folder', target.folders, cur.folders);
      bumpRestored('todo', target.todos, cur.todos);
      bumpRestored('note', target.notes, cur.notes);
      if (restoredKeys.size > 0) {
        target.tombstones = target.tombstones.filter((t) => !restoredKeys.has(`${t.kind}:${t.id}`));
      }
      // Always bump document updatedAt above both now and cur.updatedAt so a
      // settings-only (or weatherCities-only) undo wins timestamp tie-breaks cleanly.
      const curUpdatedMs = Date.parse(cur.updatedAt || '');
      const targetUpdatedMs = Date.parse(target.updatedAt || '');
      const nextUpdatedMs = Math.max(
        now,
        Number.isFinite(curUpdatedMs) ? curUpdatedMs + 1 : 0,
        Number.isFinite(targetUpdatedMs) ? targetUpdatedMs + 1 : 0,
      );
      target.updatedAt = new Date(nextUpdatedMs).toISOString();
      const ok = await deps.replaceDoc(target);
      if (!ok) {
        return { ok: false, message: 'Could not restore the document before the last merge.' };
      }
      const afterDoc = deps.getDoc();
      pendingUndo.docRestored = true;
      pendingUndo.postMergeRevision = afterDoc.revision;
      pendingUndo.postMergeHash = docUndoFingerprint(afterDoc);
    }

    if (preBookmarks) {
      const bmApi = getBookmarksApi();
      if (!bmApi) {
        const msg = 'Could not restore browser bookmarks because the bookmarks API is unavailable.';
        await pauseRoutesNow(msg);
        return { ok: false, message: msg };
      }
      try {
        const curMap = await loadBookmarksMap();
        const curMapForUndo: LocalBookmarksMap = {
          entries: curMap.entries,
          tombstones: curMap.tombstones,
          orderKeys: curMap.orderKeys,
        };
        const curSnap = await readLocalBookmarks(bmApi, curMapForUndo);
        const preBrowserIds: Record<string, string> = { ...preBookmarks.browserIdBySyncedId };
        for (const entry of Object.values(preBookmarks.map.entries)) {
          preBrowserIds[entry.syncedId] = entry.browserId;
        }
        const mergedUndoMap: LocalBookmarksMap = {
          entries: { ...preBookmarks.map.entries, ...curMap.entries },
          tombstones: curMap.tombstones,
          orderKeys: curMap.orderKeys,
        };
        const restoredMap = await applyBookmarksToBrowser(
          bmApi,
          preBookmarks.payload,
          mergedUndoMap,
          { ...preBrowserIds, ...curSnap.browserIdBySyncedId },
          'replace',
          undefined,
          async (partial) => { await saveBookmarksMap(partial); },
        );
        await saveBookmarksMap(restoredMap);
      } catch (err) {
        const detail = (err as Error).message || 'Could not restore browser bookmarks.';
        const msg = `Could not restore browser bookmarks: ${detail}`;
        await pauseRoutesNow(msg);
        return { ok: false, message: msg };
      }
    }

    pendingUndo = null;
    const state = await loadState();
    const disableBookmarks = Boolean(bookmarksReplaced && (!preState || !preState.bookmarksInitialized));
    const stripBmBase = (b: SyncState['base']): SyncState['base'] => {
      if (!b) return b;
      const copy = { ...b };
      delete copy.bookmarks;
      delete copy.bookmarkOrderKeys;
      return copy;
    };
    const nextState: SyncState = disableBookmarks
      ? {
          ...state,
          bookmarksEnabled: false,
          bookmarksInitialized: false,
          base: stripBmBase(state.base),
          previousBase: stripBmBase(state.previousBase ?? null),
        }
      : state;
    if (disableBookmarks) {
      try { await saveBookmarksMap({ entries: {}, tombstones: [], orderKeys: {} }); } catch { /* ignore */ }
    }
    const msg = bookmarksReplaced ? 'Reverted replace. Local copy restored.' : 'Reverted last sync merge.';
    await updateStatus(nextState, { result: msg });
    return { ok: true, message: msg };
  };

  const mirrorToWebDav = async (
    state: SyncState,
    envelopeText: string,
    generation: number,
  ): Promise<{ ok: boolean; detail: string; etag?: string | null }> => {
    let cfg: WebDavConfig | null = null;
    try {
      cfg = await getWebDavConfig();
    } catch (err) {
      return { ok: false, detail: (err as Error).message || 'Could not load WebDAV configuration.' };
    }
    if (!cfg) return { ok: false, detail: 'WebDAV is not configured.' };
    const put = await webdavPut(cfg, envelopeText, {
      etag: state.lastEtag,
      expectedGeneration: generation,
      fetchImpl,
    });
    if (put.ok) return { ok: true, detail: 'WebDAV backup updated', etag: put.etag };
    if (put.code !== 'precondition') {
      return { ok: false, detail: put.error };
    }
    // Refresh ETag on 412 and retry once if remote backup is not ahead of this generation.
    const fresh = await webdavGet(cfg, fetchImpl);
    if (!fresh.ok) return { ok: false, detail: fresh.error };
    if (!fresh.empty) {
      const shape = parseEnvelopeShape(fresh.text);
      if (!shape.ok) {
        return {
          ok: false,
          detail: 'Remote WebDAV backup target does not look like a valid sync file; refused to overwrite it.',
        };
      }
      if (shape.envelope.generation > generation) {
        return {
          ok: false,
          detail: `Remote WebDAV backup already has a newer generation (${shape.envelope.generation}).`,
        };
      }
    }
    const retry = await webdavPut(cfg, envelopeText, {
      etag: fresh.etag,
      expectedGeneration: generation,
      fetchImpl,
    });
    if (!retry.ok) return { ok: false, detail: retry.error };
    return { ok: true, detail: 'WebDAV backup updated', etag: retry.etag };
  };

  const mirrorToFile = async (
    envelopeText: string,
    generation: number,
  ): Promise<{ ok: boolean; detail: string }> => {
    const handle = await getHandle();
    if (!handle) return { ok: false, detail: 'No sync file selected.' };
    const perm = await queryHandlePermission(handle, 'readwrite');
    if (perm !== 'granted') return { ok: false, detail: 'Sync file needs reconnect (write permission lost).' };
    const existing = await readSyncFileFromHandle(handle);
    if (!existing.ok) {
      return { ok: false, detail: existing.error || 'Could not read sync file backup before writing.' };
    }
    if (existing.text.trim().length > 0) {
      const shape = parseEnvelopeShape(existing.text);
      if (!shape.ok) {
        return {
          ok: false,
          detail: 'Sync file backup target does not look like a valid sync file; refused to overwrite it.',
        };
      }
      if (shape.envelope.generation > generation) {
        return {
          ok: false,
          detail: `Sync file backup already has a newer generation (${shape.envelope.generation}).`,
        };
      }
    }
    try {
      await writeSyncFileAtomic(handle, envelopeText);
      return { ok: true, detail: 'Sync file backup updated' };
    } catch (err) {
      return { ok: false, detail: (err as Error).message || 'Could not write sync file backup.' };
    }
  };

  const backupStateWhenPrimaryFailed = (state: SyncState, primary: 'file' | 'webdav'): string | null => {
    if (primary === 'file' && state.webdavEnabled) return 'WebDAV backup mirror not updated (primary sync file failed; did not merge from backup).';
    if (primary === 'webdav' && state.fileEnabled) return 'Sync file backup mirror not updated (primary WebDAV failed; did not merge from backup).';
    return null;
  };

  const updateStatus = async (state: SyncState, patch: Partial<SyncState['status']>): Promise<SyncState> => {
    const next: SyncState = {
      ...state,
      status: {
        ...state.status,
        ...patch,
      },
    };
    try {
      await saveState(next);
    } catch {
      /* never mask the underlying sync outcome when status persistence hits quota */
    }
    deps.onStatusChange?.(next);
    return next;
  };

  const cancelScheduledSync = () => {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
  };

  const scheduleAutoSync = (delayMs = DEFAULT_DEBOUNCE_MS) => {
    cancelScheduledSync();
    const enabled = deps.isEnabled ? deps.isEnabled() : isSyncEnabledCached();
    if (!enabled) return;
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void (async () => {
        const state = await loadState();
        if (!state.fileEnabled && !state.webdavEnabled) return;
        const key = await getKeyMaterial();
        if (!key) return;
        if (state.primaryRoute === 'webdav' && state.webdavEnabled) {
          await runWebDavSync(key);
          return;
        }
        if (state.fileEnabled) {
          const handle = await getHandle();
          if (!handle) return;
          const perm = await queryHandlePermission(handle, 'readwrite');
          if (perm !== 'granted') {
            await updateStatus(state, {
              route: 'file',
              needsReconnect: true,
              backupState: backupStateWhenPrimaryFailed(state, 'file'),
              result: 'Write permission lost. Click Reconnect sync file.',
            });
            return;
          }
          await runFileSync(key, 'file');
        } else if (state.webdavEnabled) {
          await runWebDavSync(key);
        }
      })();
    }, delayMs);
    (debounceTimer as unknown as { unref?: () => void }).unref?.();
  };

  const busyOutcome: SyncRunOutcome = { ok: false, code: 'error', message: 'A sync is already running.' };

  // Acquire and release `running` around the entire withCrossTabLock call so a
  // contended Web Lock (callback invoked with null) or thrown error never wedges sync.
  const runExclusiveSync = async (fn: () => Promise<SyncRunOutcome>): Promise<SyncRunOutcome> => {
    if (running) return busyOutcome;
    running = true;
    try {
      return await withCrossTabLock<SyncRunOutcome>(fn, busyOutcome);
    } finally {
      running = false;
    }
  };

  interface PrimarySyncTransport {
    route: 'file' | 'webdav';
    routeLabel: SyncRouteKind | 'manual';
    partialFallback: string;
    localSaveFailMessage: string;
    genericFailMessage: string;
    replacedSummary: string;
    plainSummary: string;
    mergedSummaryPrefix: string;
    readRemote: () => Promise<
      | { ok: true; empty: boolean; text: string; etag?: string | null }
      | { ok: false; code: 'no-file' | 'permission' | 'error'; message: string; needsReconnect?: boolean; includeBackupState?: boolean }
    >;
    writeRemote: (envelopeText: string, expectedGeneration: number, readEtag: string | null | undefined) => Promise<
      | { ok: true; etag?: string | null }
      | { ok: false; message: string }
    >;
    mirrorSecondary: (nextState: SyncState, envelopeText: string, generation: number) => Promise<string | null>;
    applyReadEtag?: (nextState: SyncState, state: SyncState, etag: string | null | undefined) => void;
    applyWriteEtag?: (nextState: SyncState, etag: string | null | undefined) => void;
  }

  const runTransportSync = async (
    transport: PrimarySyncTransport,
    keyOverride?: SyncKeyMaterial,
    runOpts?: SyncRunOptions,
  ): Promise<SyncRunOutcome> => runExclusiveSync(async () => {
    try {
      pendingUndo = null;
      const state = await loadState();
      const key = keyOverride ?? await getKeyMaterial();
      if (!key) {
        await updateStatus(state, { route: transport.routeLabel, result: 'Enter your sync passphrase to continue.' });
        return { ok: false, code: 'no-key', message: 'Enter your sync passphrase to continue.' };
      }

      const remote = await transport.readRemote();
      if (!remote.ok) {
        await updateStatus(state, {
          route: transport.routeLabel,
          ...(remote.needsReconnect !== undefined ? { needsReconnect: remote.needsReconnect } : {}),
          ...(remote.includeBackupState !== false
            ? { backupState: backupStateWhenPrimaryFailed(state, transport.route) }
            : {}),
          result: remote.message,
        });
        return { ok: false, code: remote.code, message: remote.message };
      }

      const localDoc = deps.getDoc();
      const now = Date.now();
      const localWpPrep = await prepareLocalWallpaperForSync(localDoc, deps.getBlob);
      const localWpHash = await sha256Hex(canonicalStringify(syncedWallpaperShape(localDoc.settings, localWpPrep.blobHash)));
      const bmPrep = await prepareBookmarksForRun(state, now);
      let wallpaperNote: string | null = localWpPrep.note;
      let outboundWpPrep: LocalWallpaperPrep = localWpPrep;
      let failedWallpaper = state.failedWallpaper ?? null;
      if (failedWallpaper) {
        if (localWpHash === failedWallpaper.localHash) {
          // Do not overwrite the remote image wallpaper while local storage failed to install it.
          wallpaperNote = wallpaperNote ?? state.status.wallpaperNote ?? 'Could not store synced wallpaper image locally; other changes synced.';
          outboundWpPrep = { wallpaperSynced: false, blobHash: null, oversized: false, note: wallpaperNote };
        } else {
          failedWallpaper = null;
        }
      }
      let outboundBookmarks: SyncBookmarksPayload | undefined = bmPrep.active ? bmPrep.snap.payload : undefined;
      let mergedBookmarksToApply: SyncBookmarksPayload | undefined;
      let adoptedBookmarkIds: Record<string, string> | undefined;
      let bookmarksChanged = false;
      let docChanged = false;
      let nextDoc = localDoc;
      let nextState = structuredClone(state);
      nextState.failedWallpaper = failedWallpaper;
      let report: MergeReport | null = null;
      let changed = false;
      let adoptedWallpaperBlob: SyncWallpaperBlob | undefined;
      const currentLocalKeys = reconcileOrderKeys(localDoc, state.base?.orderKeys);
      const docLocalDirty = await hasLocalChangesSinceBase(localDoc, state.base, currentLocalKeys, {
        blobHash: localWpPrep.blobHash,
        oversized: localWpPrep.oversized,
      });
      const bmLocalDirty = bmPrep.active ? await hasLocalBookmarkChanges(bmPrep.snap.payload, state.base) : false;
      const localDirty = docLocalDirty || bmLocalDirty;
      const forceReadRemoteForBookmarks = bmPrep.active && (!state.bookmarksInitialized || runOpts?.bookmarksFirstSyncMode !== undefined);
      let divergedSameGen = false;
      let appliedDiverged = false;
      let mergedRemoteAncestors: string[] = [];

      if (!remote.empty) {
        const check = await inspectSyncFileText(remote.text, state.lastGeneration, state.lastEnvelopeHash);
        if (check.kind === 'partial') {
          const msg = check.reason ?? transport.partialFallback;
          await updateStatus(state, {
            route: transport.routeLabel,
            needsReconnect: false,
            backupState: backupStateWhenPrimaryFailed(state, transport.route),
            wallpaperNote,
            result: msg,
          });
          return { ok: false, code: 'partial', message: msg, wallpaperNote };
        }
        if (check.kind === 'valid-envelope') {
          const keyCheck = checkKeyMatchesEnvelope(key, remote.text);
          if (!keyCheck.ok) {
            await updateStatus(state, {
              route: transport.routeLabel,
              needsReconnect: false,
              backupState: backupStateWhenPrimaryFailed(state, transport.route),
              wallpaperNote,
              result: keyCheck.message,
            });
            return { ok: false, code: 'wrong-passphrase', message: keyCheck.message, wallpaperNote };
          }
          divergedSameGen = Boolean(check.divergedSameGeneration);
          const isSameAsLast =
            state.lastEnvelopeHash !== null &&
            check.hash === state.lastEnvelopeHash &&
            !state.pendingRemoteApply;
          if (isSameAsLast && !localDirty && !forceReadRemoteForBookmarks) {
            let backupState: string | null = state.status.backupState ?? null;
            const retryFailedMirror = Boolean(backupState && /failed/i.test(backupState));
            if (runOpts?.forceMirror || retryFailedMirror) {
              const mirrored = await transport.mirrorSecondary(nextState, remote.text, state.lastGeneration);
              if (mirrored !== null) backupState = mirrored;
            }
            const summary = 'Already up to date.';
            transport.applyReadEtag?.(nextState, state, remote.etag);
            nextState.status = {
              ...state.status,
              lastSyncedAt: new Date(now).toISOString(),
              route: transport.routeLabel,
              backupState,
              wallpaperNote,
              result: summary,
              needsReconnect: false,
            };
            await saveState(nextState);
            deps.onStatusChange?.(nextState);
            return { ok: true, code: 'ok', message: summary, wallpaperNote, report: null, changed: false };
          }
          if (isSameAsLast && localDirty && !forceReadRemoteForBookmarks && !bmPrep.active) {
            // Preserve any remote bookmarks in the envelope when this browser has bookmarks sync off.
            const inspected = await inspectRemoteBookmarks(remote.text, key);
            if (!inspected.ok) {
              await updateStatus(state, {
                route: transport.routeLabel,
                needsReconnect: false,
                backupState: backupStateWhenPrimaryFailed(state, transport.route),
                wallpaperNote,
                result: inspected.error,
              });
              return { ok: false, code: 'error', message: inspected.error, wallpaperNote };
            }
            outboundBookmarks = inspected.bookmarks;
          }
          if (!isSameAsLast || forceReadRemoteForBookmarks) {
            const effectiveBmMode: FirstSyncMode | undefined =
              runOpts?.bookmarksFirstSyncMode ?? (runOpts?.firstSyncMode === 'replace' ? 'replace' : undefined);
            const applied = await applyRemoteEnvelope(
              remote.text,
              localDoc,
              state,
              { keyMaterial: key },
              {
                now,
                allowSameGeneration: true,
                mode: runOpts?.firstSyncMode,
                localWallpaperPrep: localWpPrep,
                bookmarksEnabled: bmPrep.active,
                localBookmarks: bmPrep.active ? bmPrep.snap.payload : undefined,
                bookmarksMode: effectiveBmMode,
              },
            );
            if (!applied.ok) {
              await updateStatus(state, {
                route: transport.routeLabel,
                needsReconnect: false,
                backupState: backupStateWhenPrimaryFailed(state, transport.route),
                wallpaperNote,
                result: applied.error,
              });
              return {
                ok: false,
                code: applied.code === 'replay' ? 'replay' : applied.code === 'wrong-passphrase' ? 'wrong-passphrase' : 'error',
                message: applied.error,
                wallpaperNote,
              };
            }
            report = applied.report;
            changed = applied.changed;
            docChanged = applied.docChanged;
            bookmarksChanged = applied.bookmarksChanged;
            appliedDiverged = applied.diverged;
            adoptedWallpaperBlob = applied.adoptedWallpaperBlob;
            mergedRemoteAncestors = mergeAncestorHashes([applied.envelopeHash], applied.remoteAncestors);
            nextDoc = applied.doc;
            nextState = structuredClone(applied.nextState);
            if (bmPrep.active && applied.mergedBookmarks) {
              outboundBookmarks = applied.mergedBookmarks;
              mergedBookmarksToApply = applied.mergedBookmarks;
              adoptedBookmarkIds = applied.adoptedBookmarkIds;
            } else if (!bmPrep.active && applied.remoteBookmarks) {
              outboundBookmarks = applied.remoteBookmarks;
            }
            if (adoptedWallpaperBlob) {
              outboundWpPrep = {
                wallpaperSynced: true,
                wallpaperBlob: adoptedWallpaperBlob,
                blobHash: adoptedWallpaperBlob.hash,
                oversized: false,
                note: null,
              };
              wallpaperNote = null;
            } else if (nextDoc.settings.wallpaper.mode !== 'image') {
              outboundWpPrep = { wallpaperSynced: true, blobHash: null, oversized: false, note: null };
              wallpaperNote = null;
              nextState.failedWallpaper = null;
            }
            const bmAdoptOnly =
              effectiveBmMode === 'replace' &&
              Boolean(applied.remoteBookmarks) &&
              !docLocalDirty &&
              !divergedSameGen &&
              !appliedDiverged;
            // Fast-forward (no outbound write) or explicit first-sync Replace commits
            // locally right away; outbound write paths defer replaceDoc and Undo until
            // the remote write succeeds.
            if (applied.replaced || bmAdoptOnly || (!localDirty && !forceReadRemoteForBookmarks && !divergedSameGen && !appliedDiverged)) {
              let undoPreMerge: Doc | null = null;
              const replaceBmUndo =
                (applied.replaced || effectiveBmMode === 'replace') && bmPrep.active && mergedBookmarksToApply
                  ? {
                      payload: structuredClone(bmPrep.snap.payload),
                      map: structuredClone(bmPrep.localMap),
                      browserIdBySyncedId: structuredClone(bmPrep.snap.browserIdBySyncedId),
                    }
                  : null;
              const undoKind: 'merge' | 'replace' = applied.replaced || Boolean(replaceBmUndo) ? 'replace' : 'merge';
              if (docChanged) {
                const preMerge = structuredClone(localDoc);
                if (adoptedWallpaperBlob) {
                  const inst = await installSyncedWallpaperBlob(nextDoc, localDoc, adoptedWallpaperBlob, deps.putBlob, now);
                  if (inst.note) wallpaperNote = inst.note;
                  if (!inst.installed && nextState.base) {
                    const recomputed = await computeBaseSnapshot(nextDoc, nextState.base.generation, nextState.base.orderKeys, localWpPrep.blobHash);
                    nextState.base.wallpaperHash = recomputed.wallpaperHash;
                    nextState.failedWallpaper = { remoteHash: adoptedWallpaperBlob.hash, localHash: localWpHash };
                  } else if (inst.installed) {
                    nextState.failedWallpaper = null;
                  }
                }
                const saved = await deps.replaceDoc(nextDoc);
                if (!saved) {
                  const msg = 'Could not save the merged document locally.';
                  await updateStatus(state, {
                    route: transport.routeLabel,
                    needsReconnect: false,
                    backupState: backupStateWhenPrimaryFailed(state, transport.route),
                    wallpaperNote,
                    result: msg,
                  });
                  return { ok: false, code: 'error', message: msg, wallpaperNote };
                }
                const afterDoc = deps.getDoc();
                pendingUndo = {
                  preMergeDoc: structuredClone(preMerge),
                  postMergeRevision: afterDoc.revision,
                  postMergeHash: docUndoFingerprint(afterDoc),
                  at: new Date(now).toISOString(),
                  docChanged: true,
                  docReplaced: applied.replaced,
                  bookmarksReplaced: Boolean(replaceBmUndo),
                  preState: applied.replaced || Boolean(replaceBmUndo) ? structuredClone(state) : null,
                  preBookmarks: replaceBmUndo,
                };
                undoPreMerge = preMerge;
              } else if (replaceBmUndo || applied.replaced) {
                const afterDoc = deps.getDoc();
                pendingUndo = {
                  preMergeDoc: structuredClone(localDoc),
                  postMergeRevision: afterDoc.revision,
                  postMergeHash: docUndoFingerprint(afterDoc),
                  at: new Date(now).toISOString(),
                  docChanged: false,
                  docReplaced: applied.replaced,
                  bookmarksReplaced: Boolean(replaceBmUndo),
                  preState: structuredClone(state),
                  preBookmarks: replaceBmUndo,
                };
                undoPreMerge = structuredClone(localDoc);
              }
              if (bmPrep.active && mergedBookmarksToApply) {
                try {
                  const nextBmMap = await applyBookmarksToBrowser(
                    bmPrep.bmApi,
                    mergedBookmarksToApply,
                    bmPrep.localMap,
                    bmPrep.snap.browserIdBySyncedId,
                    effectiveBmMode ?? 'merge',
                    adoptedBookmarkIds,
                    async (partial) => { await saveBookmarksMap(partial); },
                  );
                  await saveBookmarksMap(nextBmMap);
                } catch (bmErr) {
                  if (undoPreMerge) {
                    deps.onUndoAvailable?.(undoPreMerge, report, undoKind);
                  }
                  throw bmErr;
                }
                nextState.bookmarksInitialized = true;
              }
              nextState.previousBase = nextPreviousBase(state, applied.generation);
              nextState.pendingRemoteApply = false;
              nextState.lastVaultSalt = key.vaultSalt;
              nextState.lastKdfIterations = key.iterations;
              transport.applyReadEtag?.(nextState, state, remote.etag);
              const backupState = await transport.mirrorSecondary(nextState, remote.text, applied.generation);
              const summary = applied.replaced
                ? transport.replacedSummary
                : `${transport.mergedSummaryPrefix}: +${report.added} added, ${report.updated} updated, ${report.deleted} deleted${report.conflicts.length ? `, ${report.conflicts.length} conflict(s)` : ''}.`;
              nextState.status = {
                lastSyncedAt: new Date(now).toISOString(),
                route: transport.routeLabel,
                result: summary,
                backupState,
                wallpaperNote,
                needsReconnect: false,
                lastReport: report,
              };
              await saveState(nextState);
              deps.onStatusChange?.(nextState);
              if (undoPreMerge) deps.onUndoAvailable?.(undoPreMerge, report, undoKind);
              return { ok: true, code: 'ok', message: summary, wallpaperNote, report, changed, envelopeText: remote.text };
            }
          }
        }
      }

      const nextKeys = report ? nextState.base?.orderKeys : currentLocalKeys;
      const packed = await packSyncEnvelope(
        nextDoc,
        nextState,
        key,
        nextKeys,
        mergeAncestorHashes([state.lastEnvelopeHash], state.knownAncestors, mergedRemoteAncestors),
        outboundWpPrep,
        outboundBookmarks,
      );
      const written = await transport.writeRemote(packed.envelopeText, nextState.lastGeneration, remote.etag);
      if (!written.ok) {
        await updateStatus(state, {
          route: transport.routeLabel,
          backupState: backupStateWhenPrimaryFailed(state, transport.route),
          wallpaperNote,
          result: written.message,
        });
        return { ok: false, code: 'error', message: written.message, wallpaperNote };
      }

      // Checkpoint uploaded generation/hash/ETag right after remote write succeeds
      // so any post-write bookmark or state failure never loses track of the upload.
      const envHash = await sha256Hex(packed.envelopeText.trim());
      const uploadedCheckpoint: SyncState = {
        ...state,
        lastGeneration: packed.generation,
        lastEnvelopeHash: envHash,
        knownAncestors: mergeAncestorHashes([envHash, state.lastEnvelopeHash], state.knownAncestors, mergedRemoteAncestors),
        lastVaultSalt: key.vaultSalt,
        lastKdfIterations: key.iterations,
        lastKeyVerifier: nextState.rememberKey ? await computeKeyVerifier(key) : null,
        failedWallpaper: nextState.failedWallpaper ?? null,
        pendingRemoteApply: true,
      };
      transport.applyWriteEtag?.(uploadedCheckpoint, written.etag);
      try {
        await saveState(uploadedCheckpoint);
      } catch {
        /* keep proceeding; final saveState below will report quota if still failing */
      }

      // Commit merged doc and offer Undo only after outbound write succeeds.
      const outboundBmReplaceUndo =
        runOpts?.bookmarksFirstSyncMode === 'replace' && bmPrep.active && mergedBookmarksToApply
          ? {
              payload: structuredClone(bmPrep.snap.payload),
              map: structuredClone(bmPrep.localMap),
              browserIdBySyncedId: structuredClone(bmPrep.snap.browserIdBySyncedId),
            }
          : null;
      let outboundUndoPreMerge: Doc | null = null;
      let outboundUndoKind: 'merge' | 'replace' = outboundBmReplaceUndo ? 'replace' : 'merge';
      if (docChanged && report) {
        const preMerge = structuredClone(localDoc);
        if (adoptedWallpaperBlob) {
          const inst = await installSyncedWallpaperBlob(nextDoc, localDoc, adoptedWallpaperBlob, deps.putBlob, now);
          if (inst.note) wallpaperNote = inst.note;
          if (!inst.installed) {
            outboundWpPrep = { ...localWpPrep, wallpaperSynced: false };
            nextState.failedWallpaper = { remoteHash: adoptedWallpaperBlob.hash, localHash: localWpHash };
          } else {
            nextState.failedWallpaper = null;
          }
        }
        const saved = await deps.replaceDoc(nextDoc);
        if (!saved) {
          await updateStatus(uploadedCheckpoint, {
            route: transport.routeLabel,
            needsReconnect: false,
            backupState: backupStateWhenPrimaryFailed(uploadedCheckpoint, transport.route),
            wallpaperNote,
            result: transport.localSaveFailMessage,
          });
          return { ok: false, code: 'error', message: transport.localSaveFailMessage, wallpaperNote };
        }
        const afterDoc = deps.getDoc();
        pendingUndo = {
          preMergeDoc: structuredClone(preMerge),
          postMergeRevision: afterDoc.revision,
          postMergeHash: docUndoFingerprint(afterDoc),
          at: new Date(now).toISOString(),
          docChanged: true,
          docReplaced: false,
          bookmarksReplaced: Boolean(outboundBmReplaceUndo),
          preState: outboundBmReplaceUndo ? structuredClone(state) : null,
          preBookmarks: outboundBmReplaceUndo,
        };
        outboundUndoPreMerge = preMerge;
      } else if (outboundBmReplaceUndo && report) {
        const afterDoc = deps.getDoc();
        pendingUndo = {
          preMergeDoc: structuredClone(localDoc),
          postMergeRevision: afterDoc.revision,
          postMergeHash: docUndoFingerprint(afterDoc),
          at: new Date(now).toISOString(),
          docChanged: false,
          docReplaced: false,
          bookmarksReplaced: true,
          preState: structuredClone(state),
          preBookmarks: outboundBmReplaceUndo,
        };
        outboundUndoPreMerge = structuredClone(localDoc);
        outboundUndoKind = 'replace';
      }
      if (bmPrep.active) {
        if (mergedBookmarksToApply) {
          const bmMode = runOpts?.bookmarksFirstSyncMode ?? 'merge';
          try {
            const nextBmMap = await applyBookmarksToBrowser(
              bmPrep.bmApi,
              mergedBookmarksToApply,
              bmPrep.localMap,
              bmPrep.snap.browserIdBySyncedId,
              bmMode,
              adoptedBookmarkIds,
              async (partial) => { await saveBookmarksMap(partial); },
            );
            await saveBookmarksMap(nextBmMap);
          } catch (bmErr) {
            if (outboundUndoPreMerge && report) {
              deps.onUndoAvailable?.(outboundUndoPreMerge, report, outboundUndoKind);
            }
            throw bmErr;
          }
        } else {
          await commitLocalBookmarksMapOnly(bmPrep);
        }
        nextState.bookmarksInitialized = true;
      }
      if (outboundUndoPreMerge && report) {
        deps.onUndoAvailable?.(outboundUndoPreMerge, report, outboundUndoKind);
      }

      nextState.previousBase = nextPreviousBase(state, packed.generation);
      nextState.pendingRemoteApply = false;
      nextState.lastGeneration = packed.generation;
      nextState.lastEnvelopeHash = envHash;
      nextState.knownAncestors = mergeAncestorHashes([envHash, state.lastEnvelopeHash], state.knownAncestors, mergedRemoteAncestors);
      nextState.lastVaultSalt = key.vaultSalt;
      nextState.lastKdfIterations = key.iterations;
      nextState.lastKeyVerifier = nextState.rememberKey ? await computeKeyVerifier(key) : null;
      transport.applyWriteEtag?.(nextState, written.etag);
      nextState.base = {
        ...(await computeBaseSnapshot(nextDoc, packed.generation, packed.orderKeys, outboundWpPrep.blobHash)),
        envelopeHash: envHash,
        ...(packed.metaTombstones.length > 0 ? { metaTombstones: packed.metaTombstones } : {}),
      };
      if (bmPrep.active && outboundBookmarks) {
        await attachBookmarksToBase(nextState.base, outboundBookmarks);
      }

      const backupState = await transport.mirrorSecondary(nextState, packed.envelopeText, packed.generation);
      const summary = report
        ? `${transport.mergedSummaryPrefix}: +${report.added} added, ${report.updated} updated, ${report.deleted} deleted${report.conflicts.length ? `, ${report.conflicts.length} conflict(s)` : ''}.`
        : transport.plainSummary;
      nextState.status = {
        lastSyncedAt: new Date(now).toISOString(),
        route: transport.routeLabel,
        result: summary,
        backupState,
        wallpaperNote,
        needsReconnect: false,
        lastReport: report ?? state.status.lastReport ?? null,
      };
      await saveState(nextState);
      deps.onStatusChange?.(nextState);
      return { ok: true, code: 'ok', message: summary, wallpaperNote, report, changed: changed || bookmarksChanged, envelopeText: packed.envelopeText };
    } catch (err) {
      const msg = (err as Error).message || transport.genericFailMessage;
      const state = await loadState();
      await updateStatus(state, {
        route: transport.routeLabel,
        backupState: backupStateWhenPrimaryFailed(state, transport.route),
        result: msg,
      });
      return { ok: false, code: 'error', message: msg };
    }
  });

  const runFileSync = async (
    keyOverride?: SyncKeyMaterial,
    routeLabel: 'file' | 'manual' = 'file',
    runOpts?: SyncRunOptions,
  ): Promise<SyncRunOutcome> => {
    let activeHandle: SyncFileHandleLike | null = null;
    return runTransportSync({
      route: 'file',
      routeLabel,
      partialFallback: 'Sync file is incomplete; skipped merge.',
      localSaveFailMessage: 'Synced file was updated, but could not save the merged document locally.',
      genericFailMessage: 'Sync failed.',
      replacedSummary: 'Replaced local copy with synced copy.',
      plainSummary: 'Synced.',
      mergedSummaryPrefix: 'Synced',
      readRemote: async () => {
        activeHandle = await getHandle();
        if (!activeHandle) {
          return { ok: false, code: 'no-file', message: 'No sync file selected yet.', includeBackupState: false };
        }
        const read = await readSyncFileFromHandle(activeHandle);
        if (!read.ok) {
          return {
            ok: false,
            code: read.code === 'permission' ? 'permission' : 'error',
            message: read.error,
            needsReconnect: read.code === 'permission',
          };
        }
        return { ok: true, empty: read.text.trim().length === 0, text: read.text };
      },
      writeRemote: async (envelopeText) => {
        await writeSyncFileAtomic(activeHandle!, envelopeText);
        return { ok: true };
      },
      mirrorSecondary: async (nextState, envelopeText, generation) => {
        if (!nextState.webdavEnabled) return null;
        const mirrored = await mirrorToWebDav(nextState, envelopeText, generation);
        if (mirrored.ok) nextState.lastEtag = mirrored.etag ?? null;
        return mirrored.ok ? `Backup mirror: ${mirrored.detail}.` : `Backup mirror failed: ${mirrored.detail}`;
      },
    }, keyOverride, runOpts);
  };

  const exportManualEnvelope = async (keyOverride?: SyncKeyMaterial): Promise<SyncRunOutcome> => runExclusiveSync(async () => {
    try {
      pendingUndo = null;
      const state = await loadState();
      const key = keyOverride ?? await getKeyMaterial();
      if (!key) return { ok: false, code: 'no-key', message: 'Set up or unlock your sync passphrase first.' };
      const now = Date.now();
      const doc = deps.getDoc();
      const wpPrep = await prepareLocalWallpaperForSync(doc, deps.getBlob);
      const bmPrep = await prepareBookmarksForRun(state, now);
      // Reconcile current local order keys before packing manual export.
      const currentKeys = reconcileOrderKeys(doc, state.base?.orderKeys);
      const docDirty = await hasLocalChangesSinceBase(doc, state.base, currentKeys, {
        blobHash: wpPrep.blobHash,
        oversized: wpPrep.oversized,
      });
      const bmDirty = bmPrep.active ? await hasLocalBookmarkChanges(bmPrep.snap.payload, state.base) : false;
      const keepSameGen = state.lastGeneration > 0 && state.base !== null && !docDirty && !bmDirty;
      const packed = await packSyncEnvelope(
        doc,
        state,
        key,
        currentKeys,
        undefined,
        wpPrep,
        bmPrep.active ? bmPrep.snap.payload : undefined,
        keepSameGen ? { generationOverride: state.lastGeneration } : undefined,
      );
      if (bmPrep.active) await commitLocalBookmarksMapOnly(bmPrep);
      const envHash = await sha256Hex(packed.envelopeText.trim());
      const baseSnap = {
        ...(await computeBaseSnapshot(doc, packed.generation, packed.orderKeys, wpPrep.blobHash)),
        envelopeHash: envHash,
        ...(packed.metaTombstones.length > 0 ? { metaTombstones: packed.metaTombstones } : {}),
      };
      if (bmPrep.active) await attachBookmarksToBase(baseSnap, bmPrep.snap.payload);
      const nextState: SyncState = {
        ...state,
        bookmarksInitialized: bmPrep.active ? true : state.bookmarksInitialized,
        previousBase: nextPreviousBase(state, packed.generation),
        lastGeneration: packed.generation,
        lastEnvelopeHash: envHash,
        knownAncestors: mergeAncestorHashes([envHash, state.lastEnvelopeHash], state.knownAncestors),
        lastVaultSalt: key.vaultSalt,
        lastKdfIterations: key.iterations,
        lastKeyVerifier: state.rememberKey ? await computeKeyVerifier(key) : null,
        base: baseSnap,
        status: {
          ...state.status,
          lastSyncedAt: new Date(now).toISOString(),
          route: 'manual',
          wallpaperNote: wpPrep.note,
          result: 'Exported encrypted sync file (manual).',
          needsReconnect: false,
        },
      };
      await saveState(nextState);
      deps.onStatusChange?.(nextState);
      return {
        ok: true,
        code: 'ok',
        message: 'Exported encrypted sync file.',
        wallpaperNote: wpPrep.note,
        envelopeText: packed.envelopeText,
      };
    } catch (err) {
      const msg = (err as Error).message || 'Could not export sync file.';
      const state = await loadState();
      await updateStatus(state, { route: 'manual', result: msg });
      return { ok: false, code: 'error', message: msg };
    }
  });

  const importManualEnvelope = async (
    text: string,
    keyOverride?: SyncKeyMaterial,
    runOpts?: SyncRunOptions,
  ): Promise<SyncRunOutcome> => runExclusiveSync(async () => {
    try {
      pendingUndo = null;
      const state = await loadState();
      const key = keyOverride ?? await getKeyMaterial();
      if (!key) return { ok: false, code: 'no-key', message: 'Enter your sync passphrase to unlock this file.' };
      const check = await inspectSyncFileText(text, state.lastGeneration, state.lastEnvelopeHash);
      if (check.kind === 'empty') return { ok: false, code: 'partial', message: 'The selected sync file is empty.' };
      if (check.kind === 'partial') return { ok: false, code: 'partial', message: check.reason ?? 'Sync file is incomplete.' };
      const localDoc = deps.getDoc();
      const now = Date.now();
      const localWpPrep = await prepareLocalWallpaperForSync(localDoc, deps.getBlob);
      const bmPrep = await prepareBookmarksForRun(state, now);
      let wallpaperNote: string | null = localWpPrep.note;
      const effectiveBmMode: FirstSyncMode | undefined =
        runOpts?.bookmarksFirstSyncMode ?? (runOpts?.firstSyncMode === 'replace' ? 'replace' : undefined);
      const applied = await applyRemoteEnvelope(
        text,
        localDoc,
        state,
        { keyMaterial: key },
        {
          now,
          mode: runOpts?.firstSyncMode,
          localWallpaperPrep: localWpPrep,
          bookmarksEnabled: bmPrep.active,
          localBookmarks: bmPrep.active ? bmPrep.snap.payload : undefined,
          bookmarksMode: effectiveBmMode,
        },
      );
      if (!applied.ok) {
        await updateStatus(state, { route: 'manual', wallpaperNote, result: applied.error });
        return {
          ok: false,
          code: applied.code === 'replay' ? 'replay' : applied.code === 'wrong-passphrase' ? 'wrong-passphrase' : 'error',
          message: applied.error,
          wallpaperNote,
        };
      }
      if (applied.adoptedWallpaperBlob) {
        wallpaperNote = null;
      } else if (applied.doc.settings.wallpaper.mode !== 'image') {
        wallpaperNote = null;
      }
      const replaceBmUndoManual =
        (applied.replaced || effectiveBmMode === 'replace') && bmPrep.active && applied.mergedBookmarks
          ? {
              payload: structuredClone(bmPrep.snap.payload),
              map: structuredClone(bmPrep.localMap),
              browserIdBySyncedId: structuredClone(bmPrep.snap.browserIdBySyncedId),
            }
          : null;
      const manualUndoKind: 'merge' | 'replace' = applied.replaced || Boolean(replaceBmUndoManual) ? 'replace' : 'merge';
      let manualUndoPreMerge: Doc | null = null;
      if (applied.docChanged) {
        const preMerge = structuredClone(localDoc);
        if (applied.adoptedWallpaperBlob) {
          const inst = await installSyncedWallpaperBlob(applied.doc, localDoc, applied.adoptedWallpaperBlob, deps.putBlob, now);
          if (inst.note) wallpaperNote = inst.note;
          if (!inst.installed) {
            const recomputed = await computeBaseSnapshot(applied.doc, applied.remoteBase.generation, applied.remoteBase.orderKeys, localWpPrep.blobHash);
            applied.remoteBase.wallpaperHash = recomputed.wallpaperHash;
          }
        }
        const saved = await deps.replaceDoc(applied.doc);
        if (!saved) {
          return { ok: false, code: 'error', message: 'Could not save merged document locally.' };
        }
        const afterDoc = deps.getDoc();
        pendingUndo = {
          preMergeDoc: structuredClone(preMerge),
          postMergeRevision: afterDoc.revision,
          postMergeHash: docUndoFingerprint(afterDoc),
          at: new Date(now).toISOString(),
          docChanged: true,
          docReplaced: applied.replaced,
          bookmarksReplaced: Boolean(replaceBmUndoManual),
          preState: applied.replaced || Boolean(replaceBmUndoManual) ? structuredClone(state) : null,
          preBookmarks: replaceBmUndoManual,
        };
        manualUndoPreMerge = preMerge;
      } else if (replaceBmUndoManual || applied.replaced) {
        const afterDoc = deps.getDoc();
        pendingUndo = {
          preMergeDoc: structuredClone(localDoc),
          postMergeRevision: afterDoc.revision,
          postMergeHash: docUndoFingerprint(afterDoc),
          at: new Date(now).toISOString(),
          docChanged: false,
          docReplaced: applied.replaced,
          bookmarksReplaced: Boolean(replaceBmUndoManual),
          preState: structuredClone(state),
          preBookmarks: replaceBmUndoManual,
        };
        manualUndoPreMerge = structuredClone(localDoc);
      }
      if (bmPrep.active && applied.mergedBookmarks) {
        try {
          const nextBmMap = await applyBookmarksToBrowser(
            bmPrep.bmApi,
            applied.mergedBookmarks,
            bmPrep.localMap,
            bmPrep.snap.browserIdBySyncedId,
            effectiveBmMode ?? 'merge',
            applied.adoptedBookmarkIds,
            async (partial) => { await saveBookmarksMap(partial); },
          );
          await saveBookmarksMap(nextBmMap);
        } catch (bmErr) {
          if (manualUndoPreMerge) {
            deps.onUndoAvailable?.(manualUndoPreMerge, applied.report, manualUndoKind);
          }
          throw bmErr;
        }
      }
      if (manualUndoPreMerge) {
        deps.onUndoAvailable?.(manualUndoPreMerge, applied.report, manualUndoKind);
      }
      const nextState: SyncState = {
        ...state,
        bookmarksInitialized: bmPrep.active ? true : state.bookmarksInitialized,
        previousBase: nextPreviousBase(state, applied.generation),
        lastGeneration: Math.max(state.lastGeneration, applied.generation),
        lastEnvelopeHash: check.hash,
        knownAncestors: applied.nextState.knownAncestors,
        lastVaultSalt: key.vaultSalt,
        lastKdfIterations: key.iterations,
        lastKeyVerifier: state.rememberKey ? await computeKeyVerifier(key) : null,
        // Tag check.hash only with what actually existed in the remote envelope,
        // never with unexported local entities from the merged document.
        base: applied.remoteBase,
        status: {
          lastSyncedAt: new Date(now).toISOString(),
          route: 'manual',
          wallpaperNote,
          result: applied.replaced
            ? 'Replaced local copy from sync file (manual).'
            : `Merged (manual): +${applied.report.added} added, ${applied.report.updated} updated, ${applied.report.deleted} deleted${applied.report.conflicts.length ? `, ${applied.report.conflicts.length} conflict(s)` : ''}.`,
          needsReconnect: false,
          lastReport: applied.report,
        },
      };
      await saveState(nextState);
      deps.onStatusChange?.(nextState);
      return {
        ok: true,
        code: 'ok',
        message: nextState.status.result,
        wallpaperNote,
        report: applied.report,
        changed: applied.changed,
      };
    } catch (err) {
      const msg = (err as Error).message || 'Could not import sync file.';
      const state = await loadState();
      await updateStatus(state, { route: 'manual', result: msg });
      return { ok: false, code: 'error', message: msg };
    }
  });

  const runWebDavSync = async (
    keyOverride?: SyncKeyMaterial,
    runOpts?: SyncRunOptions,
  ): Promise<SyncRunOutcome> => {
    let activeCfg: WebDavConfig | null = null;
    return runTransportSync({
      route: 'webdav',
      routeLabel: 'webdav',
      partialFallback: 'Remote WebDAV file could not be safely merged.',
      localSaveFailMessage: 'Remote sync succeeded, but could not save the merged document locally.',
      genericFailMessage: 'WebDAV sync failed.',
      replacedSummary: 'Replaced local copy with synced copy (WebDAV).',
      plainSummary: 'Synced (WebDAV).',
      mergedSummaryPrefix: 'Synced (WebDAV)',
      readRemote: async () => {
        activeCfg = await getWebDavConfig();
        if (!activeCfg) {
          return { ok: false, code: 'error', message: 'WebDAV is not configured yet.' };
        }
        const got = await webdavGet(activeCfg, fetchImpl);
        if (!got.ok) {
          return { ok: false, code: 'error', message: got.error };
        }
        return { ok: true, empty: got.empty, text: got.text, etag: got.etag };
      },
      writeRemote: async (envelopeText, expectedGeneration, readEtag) => {
        const put = await webdavPut(activeCfg!, envelopeText, {
          etag: readEtag,
          expectedGeneration,
          fetchImpl,
        });
        if (!put.ok) return { ok: false, message: put.error };
        return { ok: true, etag: put.etag };
      },
      mirrorSecondary: async (nextState, envelopeText, generation) => {
        if (!nextState.fileEnabled) return null;
        const mirrored = await mirrorToFile(envelopeText, generation);
        return mirrored.ok ? `Backup mirror: ${mirrored.detail}.` : `Backup mirror failed: ${mirrored.detail}`;
      },
      applyReadEtag: (nextState, _state, etag) => {
        nextState.lastEtag = etag ?? null;
      },
      applyWriteEtag: (nextState, etag) => {
        nextState.lastEtag = etag ?? null;
      },
    }, keyOverride, runOpts);
  };

  const runSyncNow = async (keyOverride?: SyncKeyMaterial, runOpts?: SyncRunOptions): Promise<SyncRunOutcome> => {
    const state = await loadState();
    if (state.primaryRoute === 'webdav' && state.webdavEnabled) {
      return runWebDavSync(keyOverride, runOpts);
    }
    if (state.fileEnabled) {
      return runFileSync(keyOverride, 'file', runOpts);
    }
    if (state.webdavEnabled) {
      return runWebDavSync(keyOverride, runOpts);
    }
    return { ok: false, code: 'no-file', message: 'Turn on Synced folder or WebDAV server first.' };
  };

  const reencryptActiveTarget = async (
    newKey: SyncKeyMaterial,
    opts?: { previousKey?: SyncKeyMaterial | null; rememberKey?: boolean },
  ): Promise<SyncRunOutcome> => runExclusiveSync(async () => {
    let wrotePrimary = false;
    try {
      pendingUndo = null;
      const state = await loadState();
      const doc = deps.getDoc();
      const now = Date.now();
      const wpPrep = await prepareLocalWallpaperForSync(doc, deps.getBlob);
      const bmPrep = await prepareBookmarksForRun(state, now);

      const useWebDavPrimary = (state.primaryRoute === 'webdav' && state.webdavEnabled) || (!state.fileEnabled && state.webdavEnabled);
      const useFilePrimary = !useWebDavPrimary && state.fileEnabled;
      const prevKey = opts?.previousKey ?? (await getKeyMaterial());

      let existingRemoteText: string | null = null;
      let activeDavCfg: WebDavConfig | null = null;
      let activeFileHandle: SyncFileHandleLike | null = null;
      let readDavEtag: string | null = state.lastEtag;

      if (useWebDavPrimary) {
        activeDavCfg = await getWebDavConfig();
        if (!activeDavCfg) return { ok: false, code: 'error', message: 'WebDAV is not configured.' };
        const got = await webdavGet(activeDavCfg, fetchImpl);
        if (!got.ok) {
          return {
            ok: false,
            code: 'error',
            message: got.error || 'Could not read existing WebDAV sync file before changing passphrase. Passphrase was not changed.',
          };
        }
        if (got.empty) {
          if (state.lastEnvelopeHash !== null) {
            return {
              ok: false,
              code: 'error',
              message: 'The existing WebDAV sync file is missing or empty. Passphrase was not changed.',
            };
          }
        } else {
          if (state.lastEnvelopeHash !== null) {
            const curHash = await sha256Hex(got.text.trim());
            if (curHash !== state.lastEnvelopeHash) {
              return { ok: false, code: 'error', message: 'The WebDAV sync file changed before passphrase update finished. Sync again first.' };
            }
          }
          readDavEtag = got.etag ?? state.lastEtag;
          existingRemoteText = got.text;
        }
      } else if (useFilePrimary) {
        activeFileHandle = await getHandle();
        if (!activeFileHandle) return { ok: false, code: 'no-file', message: 'No sync file selected.' };
        const perm = await queryHandlePermission(activeFileHandle, 'readwrite');
        if (perm !== 'granted') {
          return { ok: false, code: 'permission', message: 'Write permission lost. Reconnect the sync file before changing passphrase.' };
        }
        const read = await readSyncFileFromHandle(activeFileHandle);
        if (!read.ok) {
          return {
            ok: false,
            code: read.code === 'permission' ? 'permission' : 'error',
            message: read.error || 'Could not read the sync file before changing passphrase. Passphrase was not changed.',
          };
        }
        if (read.text.trim().length === 0) {
          if (state.lastEnvelopeHash !== null) {
            return {
              ok: false,
              code: 'error',
              message: 'The existing sync file is empty. Passphrase was not changed.',
            };
          }
        } else {
          if (state.lastEnvelopeHash !== null) {
            const curHash = await sha256Hex(read.text.trim());
            if (curHash !== state.lastEnvelopeHash) {
              return { ok: false, code: 'error', message: 'The sync file changed before passphrase update finished. Sync again first.' };
            }
          }
          existingRemoteText = read.text;
        }
      }

      let preservedBookmarks: SyncBookmarksPayload | undefined = bmPrep.active ? bmPrep.snap.payload : undefined;
      if (!bmPrep.active && existingRemoteText && (prevKey || newKey)) {
        const shape = parseEnvelopeShape(existingRemoteText);
        const decryptKey =
          shape.ok && shape.envelope.kdf.vaultSalt === newKey.vaultSalt
            ? newKey
            : (prevKey ?? newKey);
        const inspected = await inspectRemoteBookmarks(existingRemoteText, decryptKey);
        if (!inspected.ok) {
          return {
            ok: false,
            code: 'error',
            message: `Could not verify existing sync file before changing passphrase: ${inspected.error}`,
          };
        }
        if (inspected.bookmarks) {
          preservedBookmarks = inspected.bookmarks;
        }
      }

      const currentKeys = reconcileOrderKeys(doc, state.base?.orderKeys);
      const packed = await packSyncEnvelope(
        doc,
        state,
        newKey,
        currentKeys,
        undefined,
        wpPrep,
        preservedBookmarks,
      );
      let nextEtag = state.lastEtag;
      let backupState: string | null = state.status.backupState ?? null;
      let mirrorFailedDetail: string | null = null;

      if (useWebDavPrimary && activeDavCfg) {
        const put = await webdavPut(activeDavCfg, packed.envelopeText, {
          etag: readDavEtag,
          expectedGeneration: state.lastGeneration,
          fetchImpl,
        });
        if (!put.ok) return { ok: false, code: 'error', message: put.error };
        nextEtag = put.etag;
        wrotePrimary = true;
        if (state.fileEnabled) {
          const mirrored = await mirrorToFile(packed.envelopeText, packed.generation);
          if (mirrored.ok) {
            backupState = `Backup mirror: ${mirrored.detail}.`;
          } else {
            mirrorFailedDetail = mirrored.detail;
            backupState = `Backup mirror failed (still uses old passphrase): ${mirrored.detail}`;
          }
        }
      } else if (useFilePrimary && activeFileHandle) {
        await writeSyncFileAtomic(activeFileHandle, packed.envelopeText);
        wrotePrimary = true;
        if (state.webdavEnabled) {
          const mirrored = await mirrorToWebDav(state, packed.envelopeText, packed.generation);
          if (mirrored.ok) nextEtag = mirrored.etag ?? null;
          if (mirrored.ok) {
            backupState = `Backup mirror: ${mirrored.detail}.`;
          } else {
            mirrorFailedDetail = mirrored.detail;
            backupState = `Backup mirror failed (still uses old passphrase): ${mirrored.detail}`;
          }
        }
      }

      const message = mirrorFailedDetail
        ? `Primary sync file re-encrypted, but the backup mirror failed and still uses the old passphrase: ${mirrorFailedDetail}`
        : 'Passphrase updated and sync file re-encrypted.';

      if (wrotePrimary) {
        const envHash = await sha256Hex(packed.envelopeText.trim());
        const nextBase = {
          ...(await computeBaseSnapshot(doc, packed.generation, packed.orderKeys, wpPrep.blobHash)),
          envelopeHash: envHash,
          ...(packed.metaTombstones.length > 0 ? { metaTombstones: packed.metaTombstones } : {}),
        };
        if (bmPrep.active) {
          await commitLocalBookmarksMapOnly(bmPrep);
          await attachBookmarksToBase(nextBase, bmPrep.snap.payload);
        } else if (state.base?.bookmarks) {
          nextBase.bookmarks = state.base.bookmarks;
          nextBase.bookmarkOrderKeys = state.base.bookmarkOrderKeys;
        }
        const nextRemember = opts?.rememberKey ?? state.rememberKey;
        const nextState: SyncState = {
          ...state,
          rememberKey: nextRemember,
          previousBase: nextPreviousBase(state, packed.generation),
          lastGeneration: packed.generation,
          lastEnvelopeHash: envHash,
          knownAncestors: mergeAncestorHashes([envHash, state.lastEnvelopeHash], state.knownAncestors),
          lastVaultSalt: newKey.vaultSalt,
          lastKdfIterations: newKey.iterations,
          lastKeyVerifier: nextRemember ? await computeKeyVerifier(newKey) : null,
          lastEtag: nextEtag,
          base: nextBase,
          status: {
            ...state.status,
            lastSyncedAt: new Date(now).toISOString(),
            backupState,
            wallpaperNote: wpPrep.note,
            result: message,
          },
        };
        await saveState(nextState);
        deps.onStatusChange?.(nextState);
      }
      return { ok: true, code: 'ok', message, envelopeText: packed.envelopeText, wrotePrimary };
    } catch (err) {
      const baseMsg = (err as Error).message || 'Could not re-encrypt sync file.';
      return {
        ok: false,
        code: 'error',
        wrotePrimary,
        message: wrotePrimary
          ? `The remote sync file was re-encrypted with your new passphrase, but local sync state could not be saved: ${baseMsg}`
          : baseMsg,
      };
    }
  });

  const resetSessionCaches = () => {
    pendingUndo = null;
  };

  return {
    runFileSync,
    runWebDavSync,
    runSyncNow,
    reencryptActiveTarget,
    exportManualEnvelope,
    importManualEnvelope,
    canUndo,
    lastUndoKind,
    clearPendingUndo,
    resetSessionCaches,
    undoLastMerge,
    scheduleAutoSync,
    cancelScheduledSync,
  };
}
