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
import { applyRemoteEnvelope, extractRemoteBookmarks, mergeAncestorHashes, packSyncEnvelope } from './engine';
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
import { computeBaseSnapshot, hasLocalChangesSinceBase } from './merge';
import { computeKeyVerifier, isSyncEnabledCached, loadRememberedSyncKey, loadSyncState, saveSyncState } from './state';
import type {
  FirstSyncMode,
  MergeReport,
  SyncBookmarksPayload,
  SyncKeyMaterial,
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
  /** Optional secondary mirror writer (used in Group E for dual-route backup). */
  mirrorEnvelope?: (envelopeText: string, generation: number) => Promise<{ ok: boolean; detail: string }>;
  /** Optional WebDAV primary runner (used in Group E when primaryRoute === 'webdav'). */
  runWebDavPrimary?: (keyMaterial: SyncKeyMaterial) => Promise<SyncRunOutcome>;
  getWebDavConfig?: () => Promise<WebDavConfig | null>;
  fetchImpl?: typeof fetch;
  /** Synchronous check before scheduling a debounce timer (prevents timers when sync is off). */
  isEnabled?: () => boolean;
}

export interface SyncRunOutcome {
  ok: boolean;
  code?: 'ok' | 'no-key' | 'no-file' | 'permission' | 'partial' | 'conflict-copy' | 'replay' | 'wrong-passphrase' | 'error';
  message: string;
  wallpaperNote?: string | null;
  report?: MergeReport | null;
  changed?: boolean;
  envelopeText?: string;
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
// fall back to the per-tab running mutex plus N1 safe same-generation merge.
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
    await saveBookmarksMap({
      entries,
      tombstones: bmPrep.snap.payload.tombstones,
      orderKeys: bmPrep.snap.payload.orderKeys,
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
  let lastSeenRemoteBookmarks: SyncBookmarksPayload | undefined;
  let pendingUndo: {
    preMergeDoc: Doc;
    postMergeRevision: number;
    postMergeHash: string;
    at: string;
    wasReplace: boolean;
    preState?: SyncState | null;
    preBookmarks?: { payload: SyncBookmarksPayload; map: LocalBookmarksMap } | null;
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
    return pendingUndo.wasReplace ? 'replace' : 'merge';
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
    const wasReplace = pendingUndo.wasReplace;
    const preState = pendingUndo.preState ?? null;
    const preBookmarks = pendingUndo.preBookmarks ?? null;
    const target = structuredClone(pendingUndo.preMergeDoc);

    if (wasReplace) {
      // Undoing a first-sync Replace restores the exact pre-replace local copy
      // and restores pre-replace sync tracking so the remote file is never wiped.
      const ok = await deps.replaceDoc(target);
      if (!ok) {
        return { ok: false, message: 'Could not restore the document before replace.' };
      }
      if (preBookmarks) {
        const bmApi = getBookmarksApi();
        if (bmApi) {
          try {
            const curMap = await loadBookmarksMap();
            const curSnap = await readLocalBookmarks(bmApi, curMap);
            const restoredMap = await applyBookmarksToBrowser(
              bmApi,
              preBookmarks.payload,
              curMap,
              curSnap.browserIdBySyncedId,
              'replace',
            );
            await saveBookmarksMap(restoredMap);
          } catch {
            // Keep document restore intact if browser bookmarks refuse a write.
          }
        }
      }
      pendingUndo = null;
      const state = await loadState();
      const restoredState: SyncState = preState
        ? {
            ...state,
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

    // M3: bump updatedAt and clear matching tombstones for items restored from
    // preMergeDoc that the undone merge had deleted or overwritten, so a confirmed
    // cross-device undo actually propagates instead of being blocked by tombstones.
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
    // K2: always bump document updatedAt above both now and cur.updatedAt so a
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
    pendingUndo = null;
    // Keep lastGeneration, lastEnvelopeHash and base at the merged state so the
    // next sync cleanly reconciles the reverted doc as a deliberate local change.
    const state = await loadState();
    await updateStatus(state, { result: 'Reverted last sync merge.' });
    return { ok: true, message: 'Reverted last sync merge.' };
  };

  const mirrorToWebDav = async (
    state: SyncState,
    envelopeText: string,
    generation: number,
  ): Promise<{ ok: boolean; detail: string; etag?: string | null }> => {
    if (deps.mirrorEnvelope) {
      return deps.mirrorEnvelope(envelopeText, generation);
    }
    const cfg = await getWebDavConfig();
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
    // N8: refresh ETag on 412 and retry once if remote backup is not ahead of this generation.
    const fresh = await webdavGet(cfg, fetchImpl);
    if (!fresh.ok) return { ok: false, detail: fresh.error };
    if (!fresh.empty) {
      const shape = parseEnvelopeShape(fresh.text);
      if (shape.ok && shape.envelope.generation > generation) {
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
  ): Promise<{ ok: boolean; detail: string }> => {
    const handle = await getHandle();
    if (!handle) return { ok: false, detail: 'No sync file selected.' };
    const perm = await queryHandlePermission(handle, 'readwrite');
    if (perm !== 'granted') return { ok: false, detail: 'Sync file needs reconnect (write permission lost).' };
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
    await saveState(next);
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
          if (deps.runWebDavPrimary) await deps.runWebDavPrimary(key);
          else await runWebDavSync(key);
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

  // M2: acquire and release `running` around the ENTIRE withCrossTabLock call so a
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

  const runFileSync = async (
    keyOverride?: SyncKeyMaterial,
    routeLabel: 'file' | 'manual' = 'file',
    runOpts?: SyncRunOptions,
  ): Promise<SyncRunOutcome> => runExclusiveSync(async () => {
    try {
      pendingUndo = null;
      const state = await loadState();
      const key = keyOverride ?? await getKeyMaterial();
      if (!key) {
        await updateStatus(state, { route: routeLabel, result: 'Enter your sync passphrase to continue.' });
        return { ok: false, code: 'no-key', message: 'Enter your sync passphrase to continue.' };
      }
      const handle = await getHandle();
      if (!handle) {
        await updateStatus(state, { route: routeLabel, result: 'No sync file selected yet.' });
        return { ok: false, code: 'no-file', message: 'No sync file selected yet.' };
      }

      const read = await readSyncFileFromHandle(handle);
      if (!read.ok) {
        await updateStatus(state, {
          route: routeLabel,
          needsReconnect: read.code === 'permission',
          backupState: backupStateWhenPrimaryFailed(state, 'file'),
          result: read.error,
        });
        return {
          ok: false,
          code: read.code === 'permission' ? 'permission' : 'error',
          message: read.error,
        };
      }

      const check = await inspectSyncFileText(read.text, state.lastGeneration, state.lastEnvelopeHash);
      if (check.kind === 'partial') {
        const msg = check.reason ?? 'Sync file is incomplete; skipped merge.';
        await updateStatus(state, { route: routeLabel, needsReconnect: false, backupState: backupStateWhenPrimaryFailed(state, 'file'), result: msg });
        return { ok: false, code: 'partial', message: msg };
      }
      if (check.kind === 'conflict-copy') {
        const msg = check.reason ?? 'Detected a conflict copy in the sync file.';
        await updateStatus(state, { route: routeLabel, needsReconnect: false, backupState: backupStateWhenPrimaryFailed(state, 'file'), result: msg });
        return { ok: false, code: 'conflict-copy', message: msg };
      }

      const localDoc = deps.getDoc();
      const now = Date.now();
      const localWpPrep = await prepareLocalWallpaperForSync(localDoc, deps.getBlob);
      const bmPrep = await prepareBookmarksForRun(state, now);
      let wallpaperNote: string | null = localWpPrep.note;
      let outboundWpPrep: LocalWallpaperPrep = localWpPrep;
      let outboundBookmarks: SyncBookmarksPayload | undefined = bmPrep.active ? bmPrep.snap.payload : undefined;
      let mergedBookmarksToApply: SyncBookmarksPayload | undefined;
      let adoptedBookmarkIds: Record<string, string> | undefined;
      let bookmarksChanged = false;
      let docChanged = false;
      let nextDoc = localDoc;
      let nextState = structuredClone(state);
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
      let appliedDiverged = false;
      let mergedRemoteAncestors: string[] = [];

      if (check.kind === 'empty') {
        // Empty file: fall through to pack and write initial envelope.
      } else if (check.kind === 'valid-envelope') {
        const keyCheck = checkKeyMatchesEnvelope(key, read.text);
        if (!keyCheck.ok) {
          await updateStatus(state, {
            route: routeLabel,
            needsReconnect: false,
            backupState: backupStateWhenPrimaryFailed(state, 'file'),
            wallpaperNote,
            result: keyCheck.message,
          });
          return { ok: false, code: 'wrong-passphrase', message: keyCheck.message, wallpaperNote };
        }
        const isSameAsLast = state.lastEnvelopeHash !== null && check.hash === state.lastEnvelopeHash;
        if (isSameAsLast && !localDirty && !forceReadRemoteForBookmarks) {
          let backupState: string | null = state.status.backupState ?? null;
          if (runOpts?.forceMirror && nextState.webdavEnabled) {
            const mirrored = await mirrorToWebDav(nextState, read.text, state.lastGeneration);
            if (mirrored.ok) nextState.lastEtag = mirrored.etag ?? null;
            backupState = mirrored.ok ? `Backup mirror: ${mirrored.detail}.` : `Backup mirror failed: ${mirrored.detail}`;
          }
          const summary = 'Already up to date.';
          nextState.status = {
            ...state.status,
            lastSyncedAt: new Date(now).toISOString(),
            route: routeLabel,
            result: summary,
            backupState,
            wallpaperNote,
            needsReconnect: false,
          };
          await saveState(nextState);
          deps.onStatusChange?.(nextState);
          return { ok: true, code: 'ok', message: summary, wallpaperNote, report: null, changed: false };
        }
        if (isSameAsLast && localDirty && !forceReadRemoteForBookmarks && !bmPrep.active) {
          // Preserve any remote bookmarks in the envelope when this browser has bookmarks sync OFF.
          outboundBookmarks = await extractRemoteBookmarks(read.text, key);
          if (outboundBookmarks) lastSeenRemoteBookmarks = outboundBookmarks;
        }
        if (!isSameAsLast || forceReadRemoteForBookmarks) {
          const effectiveBmMode: FirstSyncMode | undefined =
            runOpts?.bookmarksFirstSyncMode ?? (runOpts?.firstSyncMode === 'replace' ? 'replace' : undefined);
          const applied = await applyRemoteEnvelope(
            read.text,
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
              route: routeLabel,
              needsReconnect: false,
              backupState: backupStateWhenPrimaryFailed(state, 'file'),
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
            lastSeenRemoteBookmarks = applied.remoteBookmarks;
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
          }
          const bmAdoptOnly =
            effectiveBmMode === 'replace' &&
            Boolean(applied.remoteBookmarks) &&
            !docLocalDirty &&
            !check.divergedSameGeneration &&
            !appliedDiverged;
          // C-04: fast-forward (no outbound write) or explicit first-sync Replace
          // may commit locally right away without writing back over the remote copy.
          // Outbound write branches defer replaceDoc, pendingUndo and onUndoAvailable
          // until after writeSyncFileAtomic succeeds.
          if (applied.replaced || bmAdoptOnly || (!localDirty && !forceReadRemoteForBookmarks && !check.divergedSameGeneration && !appliedDiverged)) {
            let undoPreMerge: Doc | null = null;
            const replaceBmUndo =
              (applied.replaced || effectiveBmMode === 'replace') && bmPrep.active && mergedBookmarksToApply
                ? { payload: structuredClone(bmPrep.snap.payload), map: structuredClone(bmPrep.localMap) }
                : null;
            if (docChanged) {
              const preMerge = structuredClone(localDoc);
              if (adoptedWallpaperBlob) {
                const inst = await installSyncedWallpaperBlob(nextDoc, localDoc, adoptedWallpaperBlob, deps.putBlob, now);
                if (inst.note) wallpaperNote = inst.note;
              }
              const saved = await deps.replaceDoc(nextDoc);
              if (!saved) {
                const msg = 'Could not save the merged document locally.';
                await updateStatus(state, {
                  route: routeLabel,
                  needsReconnect: false,
                  backupState: backupStateWhenPrimaryFailed(state, 'file'),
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
                wasReplace: applied.replaced,
                preState: applied.replaced ? structuredClone(state) : null,
                preBookmarks: replaceBmUndo,
              };
              undoPreMerge = preMerge;
            } else if (replaceBmUndo) {
              const afterDoc = deps.getDoc();
              pendingUndo = {
                preMergeDoc: structuredClone(localDoc),
                postMergeRevision: afterDoc.revision,
                postMergeHash: docUndoFingerprint(afterDoc),
                at: new Date(now).toISOString(),
                wasReplace: true,
                preState: structuredClone(state),
                preBookmarks: replaceBmUndo,
              };
              undoPreMerge = structuredClone(localDoc);
            }
            if (bmPrep.active && mergedBookmarksToApply) {
              const nextBmMap = await applyBookmarksToBrowser(
                bmPrep.bmApi,
                mergedBookmarksToApply,
                bmPrep.localMap,
                bmPrep.snap.browserIdBySyncedId,
                effectiveBmMode ?? 'merge',
                adoptedBookmarkIds,
              );
              await saveBookmarksMap(nextBmMap);
              nextState.bookmarksInitialized = true;
            }
            nextState.previousBase = state.base;
            nextState.lastVaultSalt = key.vaultSalt;
            nextState.lastKdfIterations = key.iterations;
            const summary = applied.replaced
              ? 'Replaced local copy with synced copy.'
              : `Synced: +${report.added} added, ${report.updated} updated, ${report.deleted} deleted${report.conflicts.length ? `, ${report.conflicts.length} conflict(s)` : ''}.`;
            let backupState: string | null = null;
            if (nextState.webdavEnabled) {
              const mirrored = await mirrorToWebDav(nextState, read.text, applied.generation);
              if (mirrored.ok) nextState.lastEtag = mirrored.etag ?? null;
              backupState = mirrored.ok ? `Backup mirror: ${mirrored.detail}.` : `Backup mirror failed: ${mirrored.detail}`;
            }
            nextState.status = {
              lastSyncedAt: new Date(now).toISOString(),
              route: routeLabel,
              result: summary,
              backupState,
              wallpaperNote,
              needsReconnect: false,
              lastReport: report,
            };
            await saveState(nextState);
            deps.onStatusChange?.(nextState);
            if (undoPreMerge) deps.onUndoAvailable?.(undoPreMerge, report, applied.replaced ? 'replace' : 'merge');
            return { ok: true, code: 'ok', message: summary, wallpaperNote, report, changed, envelopeText: read.text };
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
      await writeSyncFileAtomic(handle, packed.envelopeText);
      const envHash = await sha256Hex(packed.envelopeText);
      // C-04: commit merged doc and offer Undo only after outbound write succeeds.
      if (docChanged && report) {
        const preMerge = structuredClone(localDoc);
        if (adoptedWallpaperBlob) {
          const inst = await installSyncedWallpaperBlob(nextDoc, localDoc, adoptedWallpaperBlob, deps.putBlob, now);
          if (inst.note) wallpaperNote = inst.note;
        }
        const saved = await deps.replaceDoc(nextDoc);
        if (!saved) {
          const msg = 'Synced file was updated, but could not save the merged document locally.';
          await updateStatus(state, {
            route: routeLabel,
            needsReconnect: false,
            backupState: backupStateWhenPrimaryFailed(state, 'file'),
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
          wasReplace: false,
          preState: null,
        };
        deps.onUndoAvailable?.(preMerge, report, 'merge');
      }
      if (bmPrep.active) {
        if (mergedBookmarksToApply) {
          const bmMode = runOpts?.bookmarksFirstSyncMode ?? 'merge';
          const nextBmMap = await applyBookmarksToBrowser(
            bmPrep.bmApi,
            mergedBookmarksToApply,
            bmPrep.localMap,
            bmPrep.snap.browserIdBySyncedId,
            bmMode,
            adoptedBookmarkIds,
          );
          await saveBookmarksMap(nextBmMap);
        } else {
          await commitLocalBookmarksMapOnly(bmPrep);
        }
        nextState.bookmarksInitialized = true;
      }
      nextState.previousBase = nextPreviousBase(state, packed.generation);
      nextState.lastGeneration = packed.generation;
      nextState.lastEnvelopeHash = envHash;
      nextState.knownAncestors = mergeAncestorHashes([envHash, state.lastEnvelopeHash], state.knownAncestors, mergedRemoteAncestors);
      nextState.lastVaultSalt = key.vaultSalt;
      nextState.lastKdfIterations = key.iterations;
      nextState.lastKeyVerifier = nextState.rememberKey ? await computeKeyVerifier(key) : null;
      nextState.base = {
        ...(await computeBaseSnapshot(nextDoc, packed.generation, packed.orderKeys, outboundWpPrep.blobHash)),
        envelopeHash: envHash,
      };
      if (bmPrep.active && outboundBookmarks) {
        await attachBookmarksToBase(nextState.base, outboundBookmarks);
      }

      let backupState: string | null = null;
      if (nextState.webdavEnabled) {
        const mirrored = await mirrorToWebDav(nextState, packed.envelopeText, packed.generation);
        if (mirrored.ok) nextState.lastEtag = mirrored.etag ?? null;
        backupState = mirrored.ok ? `Backup mirror: ${mirrored.detail}.` : `Backup mirror failed: ${mirrored.detail}`;
      }

      const summary = report
        ? `Synced: +${report.added} added, ${report.updated} updated, ${report.deleted} deleted${report.conflicts.length ? `, ${report.conflicts.length} conflict(s)` : ''}.`
        : 'Synced.';
      nextState.status = {
        lastSyncedAt: new Date(now).toISOString(),
        route: routeLabel,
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
      const msg = (err as Error).message || 'Sync failed.';
      const state = await loadState();
      await updateStatus(state, {
        route: routeLabel,
        backupState: backupStateWhenPrimaryFailed(state, 'file'),
        result: msg,
      });
      return { ok: false, code: 'error', message: msg };
    }
  });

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
      // N7: reconcile current local order keys before packing manual export.
      const currentKeys = reconcileOrderKeys(doc, state.base?.orderKeys);
      const packed = await packSyncEnvelope(
        doc,
        state,
        key,
        currentKeys,
        undefined,
        wpPrep,
        bmPrep.active ? bmPrep.snap.payload : undefined,
      );
      if (bmPrep.active) await commitLocalBookmarksMapOnly(bmPrep);
      const envHash = await sha256Hex(packed.envelopeText);
      const baseSnap = {
        ...(await computeBaseSnapshot(doc, packed.generation, packed.orderKeys, wpPrep.blobHash)),
        envelopeHash: envHash,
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
      if (check.kind === 'conflict-copy') {
        return { ok: false, code: 'conflict-copy', message: check.reason ?? 'Conflict copy detected.' };
      }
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
          ? { payload: structuredClone(bmPrep.snap.payload), map: structuredClone(bmPrep.localMap) }
          : null;
      if (applied.docChanged) {
        const preMerge = structuredClone(localDoc);
        if (applied.adoptedWallpaperBlob) {
          const inst = await installSyncedWallpaperBlob(applied.doc, localDoc, applied.adoptedWallpaperBlob, deps.putBlob, now);
          if (inst.note) wallpaperNote = inst.note;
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
          wasReplace: applied.replaced,
          preState: applied.replaced ? structuredClone(state) : null,
          preBookmarks: replaceBmUndoManual,
        };
        deps.onUndoAvailable?.(preMerge, applied.report, applied.replaced ? 'replace' : 'merge');
      } else if (replaceBmUndoManual) {
        const afterDoc = deps.getDoc();
        pendingUndo = {
          preMergeDoc: structuredClone(localDoc),
          postMergeRevision: afterDoc.revision,
          postMergeHash: docUndoFingerprint(afterDoc),
          at: new Date(now).toISOString(),
          wasReplace: true,
          preState: structuredClone(state),
          preBookmarks: replaceBmUndoManual,
        };
        deps.onUndoAvailable?.(structuredClone(localDoc), applied.report, 'replace');
      }
      if (bmPrep.active && applied.mergedBookmarks) {
        const nextBmMap = await applyBookmarksToBrowser(
          bmPrep.bmApi,
          applied.mergedBookmarks,
          bmPrep.localMap,
          bmPrep.snap.browserIdBySyncedId,
          effectiveBmMode ?? 'merge',
          applied.adoptedBookmarkIds,
        );
        await saveBookmarksMap(nextBmMap);
      }
      const nextState: SyncState = {
        ...state,
        bookmarksInitialized: bmPrep.active ? true : state.bookmarksInitialized,
        previousBase: state.base,
        lastGeneration: Math.max(state.lastGeneration, applied.generation),
        lastEnvelopeHash: check.hash,
        knownAncestors: applied.nextState.knownAncestors,
        lastVaultSalt: key.vaultSalt,
        lastKdfIterations: key.iterations,
        lastKeyVerifier: state.rememberKey ? await computeKeyVerifier(key) : null,
        // C-01: tag check.hash ONLY with what actually existed in the remote envelope,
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
  ): Promise<SyncRunOutcome> => runExclusiveSync(async () => {
    try {
      pendingUndo = null;
      const state = await loadState();
      const key = keyOverride ?? await getKeyMaterial();
      if (!key) {
        await updateStatus(state, { route: 'webdav', result: 'Enter your sync passphrase to continue.' });
        return { ok: false, code: 'no-key', message: 'Enter your sync passphrase to continue.' };
      }
      const cfg = await getWebDavConfig();
      if (!cfg) {
        await updateStatus(state, {
          route: 'webdav',
          backupState: backupStateWhenPrimaryFailed(state, 'webdav'),
          result: 'WebDAV is not configured yet.',
        });
        return { ok: false, code: 'error', message: 'WebDAV is not configured yet.' };
      }

      const got = await webdavGet(cfg, fetchImpl);
      if (!got.ok) {
        await updateStatus(state, {
          route: 'webdav',
          backupState: backupStateWhenPrimaryFailed(state, 'webdav'),
          result: got.error,
        });
        return { ok: false, code: 'error', message: got.error };
      }

      const localDoc = deps.getDoc();
      const now = Date.now();
      const localWpPrep = await prepareLocalWallpaperForSync(localDoc, deps.getBlob);
      const bmPrep = await prepareBookmarksForRun(state, now);
      let wallpaperNote: string | null = localWpPrep.note;
      let outboundWpPrep: LocalWallpaperPrep = localWpPrep;
      let outboundBookmarks: SyncBookmarksPayload | undefined = bmPrep.active ? bmPrep.snap.payload : undefined;
      let mergedBookmarksToApply: SyncBookmarksPayload | undefined;
      let adoptedBookmarkIds: Record<string, string> | undefined;
      let bookmarksChanged = false;
      let docChanged = false;
      let nextDoc = localDoc;
      let nextState = structuredClone(state);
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

      if (!got.empty) {
        const check = await inspectSyncFileText(got.text, state.lastGeneration, state.lastEnvelopeHash);
        if (check.kind === 'partial' || check.kind === 'conflict-copy') {
          const msg = check.reason ?? 'Remote WebDAV file could not be safely merged.';
          await updateStatus(state, {
            route: 'webdav',
            backupState: backupStateWhenPrimaryFailed(state, 'webdav'),
            wallpaperNote,
            result: msg,
          });
          return { ok: false, code: check.kind, message: msg, wallpaperNote };
        }
        const keyCheck = checkKeyMatchesEnvelope(key, got.text);
        if (!keyCheck.ok) {
          await updateStatus(state, {
            route: 'webdav',
            backupState: backupStateWhenPrimaryFailed(state, 'webdav'),
            wallpaperNote,
            result: keyCheck.message,
          });
          return { ok: false, code: 'wrong-passphrase', message: keyCheck.message, wallpaperNote };
        }
        divergedSameGen = Boolean(check.divergedSameGeneration);
        const isSameAsLast = state.lastEnvelopeHash !== null && check.hash === state.lastEnvelopeHash;
        if (isSameAsLast && !localDirty && !forceReadRemoteForBookmarks) {
          let backupState: string | null = state.status.backupState ?? null;
          if (runOpts?.forceMirror && nextState.fileEnabled) {
            const mirrored = await mirrorToFile(got.text);
            backupState = mirrored.ok ? `Backup mirror: ${mirrored.detail}.` : `Backup mirror failed: ${mirrored.detail}`;
          }
          const summary = 'Already up to date.';
          nextState.lastEtag = got.etag ?? state.lastEtag;
          nextState.status = {
            ...state.status,
            lastSyncedAt: new Date(now).toISOString(),
            route: 'webdav',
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
          outboundBookmarks = await extractRemoteBookmarks(got.text, key);
          if (outboundBookmarks) lastSeenRemoteBookmarks = outboundBookmarks;
        }
        if (!isSameAsLast || forceReadRemoteForBookmarks) {
          const effectiveBmMode: FirstSyncMode | undefined =
            runOpts?.bookmarksFirstSyncMode ?? (runOpts?.firstSyncMode === 'replace' ? 'replace' : undefined);
          const applied = await applyRemoteEnvelope(
            got.text,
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
              route: 'webdav',
              backupState: backupStateWhenPrimaryFailed(state, 'webdav'),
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
            lastSeenRemoteBookmarks = applied.remoteBookmarks;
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
          }
          const bmAdoptOnly =
            effectiveBmMode === 'replace' &&
            Boolean(applied.remoteBookmarks) &&
            !docLocalDirty &&
            !divergedSameGen &&
            !appliedDiverged;
          // C-04: fast-forward (no outbound write) or explicit first-sync Replace
          // may commit locally right away. Outbound write branches defer replaceDoc,
          // pendingUndo and onUndoAvailable until after webdavPut succeeds.
          if (applied.replaced || bmAdoptOnly || (!localDirty && !forceReadRemoteForBookmarks && !divergedSameGen && !appliedDiverged)) {
            let undoPreMerge: Doc | null = null;
            const replaceBmUndo =
              (applied.replaced || effectiveBmMode === 'replace') && bmPrep.active && mergedBookmarksToApply
                ? { payload: structuredClone(bmPrep.snap.payload), map: structuredClone(bmPrep.localMap) }
                : null;
            if (docChanged) {
              const preMerge = structuredClone(localDoc);
              if (adoptedWallpaperBlob) {
                const inst = await installSyncedWallpaperBlob(nextDoc, localDoc, adoptedWallpaperBlob, deps.putBlob, now);
                if (inst.note) wallpaperNote = inst.note;
              }
              const saved = await deps.replaceDoc(nextDoc);
              if (!saved) {
                const msg = 'Could not save the merged document locally.';
                await updateStatus(state, {
                  route: 'webdav',
                  backupState: backupStateWhenPrimaryFailed(state, 'webdav'),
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
                wasReplace: applied.replaced,
                preState: applied.replaced ? structuredClone(state) : null,
                preBookmarks: replaceBmUndo,
              };
              undoPreMerge = preMerge;
            } else if (replaceBmUndo) {
              const afterDoc = deps.getDoc();
              pendingUndo = {
                preMergeDoc: structuredClone(localDoc),
                postMergeRevision: afterDoc.revision,
                postMergeHash: docUndoFingerprint(afterDoc),
                at: new Date(now).toISOString(),
                wasReplace: true,
                preState: structuredClone(state),
                preBookmarks: replaceBmUndo,
              };
              undoPreMerge = structuredClone(localDoc);
            }
            if (bmPrep.active && mergedBookmarksToApply) {
              const nextBmMap = await applyBookmarksToBrowser(
                bmPrep.bmApi,
                mergedBookmarksToApply,
                bmPrep.localMap,
                bmPrep.snap.browserIdBySyncedId,
                effectiveBmMode ?? 'merge',
                adoptedBookmarkIds,
              );
              await saveBookmarksMap(nextBmMap);
              nextState.bookmarksInitialized = true;
            }
            nextState.previousBase = state.base;
            nextState.lastVaultSalt = key.vaultSalt;
            nextState.lastKdfIterations = key.iterations;
            nextState.lastEtag = got.etag ?? state.lastEtag;
            let backupState: string | null = null;
            if (nextState.fileEnabled) {
              const mirrored = await mirrorToFile(got.text);
              backupState = mirrored.ok ? `Backup mirror: ${mirrored.detail}.` : `Backup mirror failed: ${mirrored.detail}`;
            }
            const summary = applied.replaced
              ? 'Replaced local copy with synced copy (WebDAV).'
              : `Synced (WebDAV): +${report.added} added, ${report.updated} updated, ${report.deleted} deleted${report.conflicts.length ? `, ${report.conflicts.length} conflict(s)` : ''}.`;
            nextState.status = {
              lastSyncedAt: new Date(now).toISOString(),
              route: 'webdav',
              result: summary,
              backupState,
              wallpaperNote,
              needsReconnect: false,
              lastReport: report,
            };
            await saveState(nextState);
            deps.onStatusChange?.(nextState);
            if (undoPreMerge) deps.onUndoAvailable?.(undoPreMerge, report, applied.replaced ? 'replace' : 'merge');
            return { ok: true, code: 'ok', message: summary, wallpaperNote, report, changed, envelopeText: got.text };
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
      const put = await webdavPut(cfg, packed.envelopeText, {
        etag: got.etag,
        expectedGeneration: nextState.lastGeneration,
        fetchImpl,
      });
      if (!put.ok) {
        await updateStatus(state, {
          route: 'webdav',
          backupState: backupStateWhenPrimaryFailed(state, 'webdav'),
          wallpaperNote,
          result: put.error,
        });
        return { ok: false, code: 'error', message: put.error, wallpaperNote };
      }

      // C-04: commit merged doc and offer Undo only after outbound PUT succeeds.
      if (docChanged && report) {
        const preMerge = structuredClone(localDoc);
        if (adoptedWallpaperBlob) {
          const inst = await installSyncedWallpaperBlob(nextDoc, localDoc, adoptedWallpaperBlob, deps.putBlob, now);
          if (inst.note) wallpaperNote = inst.note;
        }
        const saved = await deps.replaceDoc(nextDoc);
        if (!saved) {
          const msg = 'Remote sync succeeded, but could not save the merged document locally.';
          await updateStatus(state, {
            route: 'webdav',
            backupState: backupStateWhenPrimaryFailed(state, 'webdav'),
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
          wasReplace: false,
          preState: null,
        };
        deps.onUndoAvailable?.(preMerge, report, 'merge');
      }
      if (bmPrep.active) {
        if (mergedBookmarksToApply) {
          const bmMode = runOpts?.bookmarksFirstSyncMode ?? 'merge';
          const nextBmMap = await applyBookmarksToBrowser(
            bmPrep.bmApi,
            mergedBookmarksToApply,
            bmPrep.localMap,
            bmPrep.snap.browserIdBySyncedId,
            bmMode,
            adoptedBookmarkIds,
          );
          await saveBookmarksMap(nextBmMap);
        } else {
          await commitLocalBookmarksMapOnly(bmPrep);
        }
        nextState.bookmarksInitialized = true;
      }

      const envHash = await sha256Hex(packed.envelopeText);
      nextState.previousBase = nextPreviousBase(state, packed.generation);
      nextState.lastGeneration = packed.generation;
      nextState.lastEnvelopeHash = envHash;
      nextState.knownAncestors = mergeAncestorHashes([envHash, state.lastEnvelopeHash], state.knownAncestors, mergedRemoteAncestors);
      nextState.lastVaultSalt = key.vaultSalt;
      nextState.lastKdfIterations = key.iterations;
      nextState.lastKeyVerifier = nextState.rememberKey ? await computeKeyVerifier(key) : null;
      nextState.lastEtag = put.etag;
      nextState.base = {
        ...(await computeBaseSnapshot(nextDoc, packed.generation, packed.orderKeys, outboundWpPrep.blobHash)),
        envelopeHash: envHash,
      };
      if (bmPrep.active && outboundBookmarks) {
        await attachBookmarksToBase(nextState.base, outboundBookmarks);
      }

      let backupState: string | null = null;
      if (nextState.fileEnabled) {
        const mirrored = await mirrorToFile(packed.envelopeText);
        backupState = mirrored.ok ? `Backup mirror: ${mirrored.detail}.` : `Backup mirror failed: ${mirrored.detail}`;
      }

      const summary = report
        ? `Synced (WebDAV): +${report.added} added, ${report.updated} updated, ${report.deleted} deleted${report.conflicts.length ? `, ${report.conflicts.length} conflict(s)` : ''}.`
        : 'Synced (WebDAV).';
      nextState.status = {
        lastSyncedAt: new Date(now).toISOString(),
        route: 'webdav',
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
      const msg = (err as Error).message || 'WebDAV sync failed.';
      const state = await loadState();
      await updateStatus(state, {
        route: 'webdav',
        backupState: backupStateWhenPrimaryFailed(state, 'webdav'),
        result: msg,
      });
      return { ok: false, code: 'error', message: msg };
    }
  });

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
    return { ok: false, code: 'no-file', message: 'Turn on Route 1 (sync file) or Route 2 (WebDAV) first.' };
  };

  const reencryptActiveTarget = async (
    newKey: SyncKeyMaterial,
    opts?: { previousKey?: SyncKeyMaterial | null },
  ): Promise<SyncRunOutcome> => runExclusiveSync(async () => {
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

      if (useWebDavPrimary) {
        activeDavCfg = await getWebDavConfig();
        if (!activeDavCfg) return { ok: false, code: 'error', message: 'WebDAV is not configured.' };
        if (!bmPrep.active && !lastSeenRemoteBookmarks && prevKey) {
          const got = await webdavGet(activeDavCfg, fetchImpl);
          if (got.ok && !got.empty) existingRemoteText = got.text;
        }
      } else if (useFilePrimary) {
        activeFileHandle = await getHandle();
        if (!activeFileHandle) return { ok: false, code: 'no-file', message: 'No sync file selected.' };
        const perm = await queryHandlePermission(activeFileHandle, 'readwrite');
        if (perm !== 'granted') {
          return { ok: false, code: 'permission', message: 'Write permission lost. Reconnect the sync file before changing passphrase.' };
        }
        const read = await readSyncFileFromHandle(activeFileHandle);
        if (read.ok && read.text.trim().length > 0) {
          if (state.lastEnvelopeHash !== null) {
            const curHash = await sha256Hex(read.text);
            if (curHash !== state.lastEnvelopeHash) {
              return { ok: false, code: 'error', message: 'The sync file changed before passphrase update finished. Sync again first.' };
            }
          }
          existingRemoteText = read.text;
        }
      }

      let preservedBookmarks: SyncBookmarksPayload | undefined = bmPrep.active ? bmPrep.snap.payload : lastSeenRemoteBookmarks;
      if (!bmPrep.active && !preservedBookmarks && existingRemoteText && prevKey) {
        const extracted = await extractRemoteBookmarks(existingRemoteText, prevKey);
        if (extracted) {
          preservedBookmarks = extracted;
          lastSeenRemoteBookmarks = extracted;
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
      let wrotePrimary = false;
      let nextEtag = state.lastEtag;
      let backupState: string | null = state.status.backupState ?? null;
      let mirrorFailedDetail: string | null = null;

      if (useWebDavPrimary && activeDavCfg) {
        const put = await webdavPut(activeDavCfg, packed.envelopeText, {
          etag: state.lastEtag,
          expectedGeneration: state.lastGeneration,
          fetchImpl,
        });
        if (!put.ok) return { ok: false, code: 'error', message: put.error };
        nextEtag = put.etag;
        wrotePrimary = true;
        if (state.fileEnabled) {
          const mirrored = await mirrorToFile(packed.envelopeText);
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
        const envHash = await sha256Hex(packed.envelopeText);
        const nextBase = {
          ...(await computeBaseSnapshot(doc, packed.generation, packed.orderKeys, wpPrep.blobHash)),
          envelopeHash: envHash,
        };
        if (bmPrep.active) {
          await commitLocalBookmarksMapOnly(bmPrep);
          await attachBookmarksToBase(nextBase, bmPrep.snap.payload);
        } else if (state.base?.bookmarks) {
          nextBase.bookmarks = state.base.bookmarks;
          nextBase.bookmarkOrderKeys = state.base.bookmarkOrderKeys;
        }
        const nextState: SyncState = {
          ...state,
          previousBase: nextPreviousBase(state, packed.generation),
          lastGeneration: packed.generation,
          lastEnvelopeHash: envHash,
          knownAncestors: mergeAncestorHashes([envHash, state.lastEnvelopeHash], state.knownAncestors),
          lastVaultSalt: newKey.vaultSalt,
          lastKdfIterations: newKey.iterations,
          lastKeyVerifier: state.rememberKey ? await computeKeyVerifier(newKey) : null,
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
      return { ok: true, code: 'ok', message, envelopeText: packed.envelopeText };
    } catch (err) {
      return { ok: false, code: 'error', message: (err as Error).message || 'Could not re-encrypt sync file.' };
    }
  });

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
    undoLastMerge,
    scheduleAutoSync,
    cancelScheduledSync,
  };
}
