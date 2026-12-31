import {
  SYNC_MAX_ANCESTOR_HASHES,
  SYNC_MAX_PBKDF2_ITERATIONS,
  createEmptySyncState,
  type SyncKeyMaterial,
  type SyncRouteKind,
  type SyncState,
} from './types';
import { sha256Hex } from './payload';
import { isObj } from '../data/util';
import { extensionApi } from '../platform/index';

/**
 * Computes a non-secret one-way verifier tag for checking typed passphrases
 * when no readable remote envelope is currently available.
 */
export async function computeKeyVerifier(key: SyncKeyMaterial): Promise<string> {
  return sha256Hex(`fnt-key-verifier:v1:${key.vaultSalt}:${key.masterKeyB64}`);
}

export const SYNC_STATE_KEY = 'sync.state.v1';
export const SYNC_KEY_STORAGE_KEY = 'sync.key.v1';
export const SYNC_KEY_EPOCH_KEY = 'sync.keyEpoch.v1';
const SYNC_KEY_CHANNEL_NAME = 'freenewtab-sync-key';

function getExtStorage(): { get: (k: string | string[]) => Promise<Record<string, unknown>>; set: (obj: Record<string, unknown>) => Promise<void>; remove: (k: string) => Promise<void> } | null {
  return extensionApi('storage')?.storage?.local ?? null;
}

function getExtSessionStorage(): { get: (k: string) => Promise<Record<string, unknown>>; set: (obj: Record<string, unknown>) => Promise<void>; remove: (k: string) => Promise<void> } | null {
  return extensionApi('storage')?.storage?.session ?? null;
}

function getExtStorageOnChanged(): { addListener: (fn: (changes: Record<string, { newValue?: unknown; oldValue?: unknown }>, area: string) => void) => void; removeListener?: (fn: (changes: Record<string, { newValue?: unknown; oldValue?: unknown }>, area: string) => void) => void } | null {
  return extensionApi('storage')?.storage?.onChanged ?? null;
}

const memStore = new Map<string, unknown>();
const memSessionStore = new Map<string, unknown>();
let sessionKey: SyncKeyMaterial | null = null;
let sessionKeyEpoch = 0;
let keepingSessionKeyInMemory = false;
let sessionWriteFailed = false;
let cachedSyncEnabled = false;
const boundOnChanged = new WeakSet<object>();
let keyBroadcastChannel: (BroadcastChannel & { unref?: () => void }) | null = null;
const SYNC_KEY_TAB_ID =
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `tab-${Math.random().toString(36).slice(2)}-${Date.now()}`;

function ensureKeyBroadcastListener(): void {
  if (keyBroadcastChannel || typeof BroadcastChannel !== 'function') return;
  try {
    const ch = new BroadcastChannel(SYNC_KEY_CHANNEL_NAME) as BroadcastChannel & { unref?: () => void };
    ch.addEventListener('message', (ev: MessageEvent) => {
      const data = ev.data as { type?: unknown; senderId?: unknown } | null;
      if (data?.type === 'clear-key' && data.senderId !== SYNC_KEY_TAB_ID) {
        sessionKey = null;
        keepingSessionKeyInMemory = false;
        sessionWriteFailed = false;
      }
    });
    ch.unref?.();
    keyBroadcastChannel = ch;
  } catch {
    /* ignore environments that disallow BroadcastChannel */
  }
}

function broadcastKeyCleared(): void {
  if (typeof BroadcastChannel !== 'function') return;
  try {
    const ch = new BroadcastChannel(SYNC_KEY_CHANNEL_NAME);
    ch.postMessage({ type: 'clear-key', senderId: SYNC_KEY_TAB_ID });
    ch.close();
  } catch {
    /* ignore */
  }
}

function ensureStorageListener(): void {
  ensureKeyBroadcastListener();
  const onChanged = getExtStorageOnChanged();
  if (!onChanged || typeof onChanged.addListener !== 'function') return;
  if (boundOnChanged.has(onChanged)) return;
  boundOnChanged.add(onChanged);
  onChanged.addListener((changes, area) => {
    if (area === 'local' && SYNC_STATE_KEY in changes) {
      const next = normalizeState(changes[SYNC_STATE_KEY]?.newValue);
      cachedSyncEnabled = next.fileEnabled || next.webdavEnabled;
    }
    if (area === 'session' && SYNC_KEY_STORAGE_KEY in changes) {
      const raw = changes[SYNC_KEY_STORAGE_KEY]?.newValue;
      sessionKey = isValidKeyMaterial(raw) ? { ...raw } : null;
      keepingSessionKeyInMemory = false;
      sessionWriteFailed = false;
    }
    if (area === 'local' && SYNC_KEY_STORAGE_KEY in changes) {
      const raw = changes[SYNC_KEY_STORAGE_KEY]?.newValue;
      if (isValidKeyMaterial(raw)) {
        sessionKey = { ...raw };
        keepingSessionKeyInMemory = false;
        sessionWriteFailed = false;
      } else if (!getExtSessionStorage() && !keepingSessionKeyInMemory) {
        sessionKey = null;
      }
    }
    if (area === 'local' && SYNC_KEY_EPOCH_KEY in changes) {
      const nextEpoch = changes[SYNC_KEY_EPOCH_KEY]?.newValue;
      if (typeof nextEpoch === 'number' && Number.isFinite(nextEpoch) && nextEpoch !== sessionKeyEpoch) {
        sessionKeyEpoch = nextEpoch;
        // Another tab updated or forgot the key: drop cached memory key immediately.
        sessionKey = null;
        keepingSessionKeyInMemory = false;
        sessionWriteFailed = false;
      }
    }
  });
}

export function isSyncEnabledCached(): boolean {
  return cachedSyncEnabled;
}

export function setSyncEnabledCache(enabled: boolean): void {
  cachedSyncEnabled = enabled;
}

/** Test helper: resets in-memory session cache to simulate opening a new tab. */
export function resetInMemorySessionKey(): void {
  sessionKey = null;
  sessionKeyEpoch = 0;
  keepingSessionKeyInMemory = false;
  sessionWriteFailed = false;
}

function toFriendlyStorageError(err: unknown, fallback: string): Error {
  const name = (err as { name?: string } | null)?.name;
  const msg = String((err as Error | null)?.message ?? '');
  if (name === 'QuotaExceededError' || /quota/i.test(msg)) {
    return new Error('Browser storage is full. Free up space (for example, remove a wallpaper or large icons) and try again.');
  }
  return new Error(msg || fallback);
}

function isValidKeyMaterial(v: unknown): v is SyncKeyMaterial {
  if (!isObj(v)) return false;
  return (
    typeof v.vaultSalt === 'string' &&
    typeof v.masterKeyB64 === 'string' &&
    typeof v.iterations === 'number' &&
    Number.isInteger(v.iterations) &&
    v.iterations >= 600_000 &&
    v.iterations <= SYNC_MAX_PBKDF2_ITERATIONS
  );
}

function normalizeState(raw: unknown): SyncState {
  const base = createEmptySyncState();
  if (!isObj(raw)) return base;
  const route = raw.primaryRoute === 'webdav' ? 'webdav' : 'file';
  const statusRaw = isObj(raw.status) ? raw.status : {};
  const statusRoute: SyncRouteKind | 'manual' | null =
    statusRaw.route === 'file' || statusRaw.route === 'webdav' || statusRaw.route === 'manual'
      ? statusRaw.route
      : null;
  const rememberKey = raw.rememberKey === true;
  return {
    lastGeneration: typeof raw.lastGeneration === 'number' && Number.isFinite(raw.lastGeneration) ? Math.max(0, Math.floor(raw.lastGeneration)) : 0,
    lastEnvelopeHash: typeof raw.lastEnvelopeHash === 'string' ? raw.lastEnvelopeHash : null,
    lastEtag: typeof raw.lastEtag === 'string' ? raw.lastEtag : null,
    base: isObj(raw.base) ? (raw.base as unknown as SyncState['base']) : null,
    previousBase: isObj(raw.previousBase) ? (raw.previousBase as unknown as SyncState['base']) : null,
    knownAncestors: Array.isArray(raw.knownAncestors)
      ? raw.knownAncestors.filter((h): h is string => typeof h === 'string' && h.length > 0).slice(0, SYNC_MAX_ANCESTOR_HASHES)
      : [],
    lastVaultSalt: typeof raw.lastVaultSalt === 'string' ? raw.lastVaultSalt : null,
    lastKdfIterations:
      typeof raw.lastKdfIterations === 'number' &&
      Number.isFinite(raw.lastKdfIterations) &&
      raw.lastKdfIterations >= 600_000 &&
      raw.lastKdfIterations <= SYNC_MAX_PBKDF2_ITERATIONS
        ? Math.floor(raw.lastKdfIterations)
        : null,
    lastKeyVerifier: rememberKey && typeof raw.lastKeyVerifier === 'string' && raw.lastKeyVerifier.length > 0 ? raw.lastKeyVerifier : null,
    fileEnabled: raw.fileEnabled === true,
    webdavEnabled: raw.webdavEnabled === true,
    bookmarksEnabled: raw.bookmarksEnabled === true,
    bookmarksInitialized: raw.bookmarksInitialized === true,
    primaryRoute: route,
    rememberKey,
    failedWallpaper:
      isObj(raw.failedWallpaper) &&
      typeof raw.failedWallpaper.remoteHash === 'string' &&
      typeof raw.failedWallpaper.localHash === 'string'
        ? { remoteHash: raw.failedWallpaper.remoteHash, localHash: raw.failedWallpaper.localHash }
        : null,
    ...(raw.pendingRemoteApply === true ? { pendingRemoteApply: true } : {}),
    status: {
      lastSyncedAt: typeof statusRaw.lastSyncedAt === 'string' ? statusRaw.lastSyncedAt : null,
      route: statusRoute,
      result: typeof statusRaw.result === 'string' ? statusRaw.result : base.status.result,
      backupState: typeof statusRaw.backupState === 'string' ? statusRaw.backupState : null,
      wallpaperNote: typeof statusRaw.wallpaperNote === 'string' ? statusRaw.wallpaperNote : null,
      needsReconnect: statusRaw.needsReconnect === true,
      lastReport: isObj(statusRaw.lastReport) ? (statusRaw.lastReport as unknown as SyncState['status']['lastReport']) : null,
    },
  };
}

export async function loadSyncState(): Promise<SyncState> {
  ensureStorageListener();
  const st = getExtStorage();
  const state = st
    ? normalizeState((await st.get(SYNC_STATE_KEY))?.[SYNC_STATE_KEY])
    : normalizeState(memStore.get(SYNC_STATE_KEY));
  cachedSyncEnabled = state.fileEnabled || state.webdavEnabled;
  return state;
}

export async function saveSyncState(state: SyncState): Promise<void> {
  ensureStorageListener();
  const clean = normalizeState(state);
  const st = getExtStorage();
  if (st) {
    try {
      await st.set({ [SYNC_STATE_KEY]: clean });
    } catch (err) {
      throw toFriendlyStorageError(err, 'Could not save sync state.');
    }
  } else {
    memStore.set(SYNC_STATE_KEY, structuredClone(clean));
  }
  cachedSyncEnabled = clean.fileEnabled || clean.webdavEnabled;
}

export async function loadRememberedSyncKey(): Promise<SyncKeyMaterial | null> {
  ensureStorageListener();
  // Always refresh from extension storage when present so a key change or forget
  // in another tab takes effect immediately instead of reusing stale memory.
  const sess = getExtSessionStorage();
  const st = getExtStorage();
  if (sess) {
    if (sessionWriteFailed && keepingSessionKeyInMemory && sessionKey) {
      return sessionKey;
    }
    try {
      const sessRaw = (await sess.get(SYNC_KEY_STORAGE_KEY))?.[SYNC_KEY_STORAGE_KEY];
      if (isValidKeyMaterial(sessRaw)) {
        sessionKey = { ...sessRaw };
        return sessionKey;
      }
    } catch {
      /* fall through to local storage */
    }
    if (st) {
      try {
        const raw = (await st.get(SYNC_KEY_STORAGE_KEY))?.[SYNC_KEY_STORAGE_KEY];
        if (isValidKeyMaterial(raw)) {
          sessionKey = { ...raw };
          return sessionKey;
        }
      } catch {
        /* ignore */
      }
    }
    if (keepingSessionKeyInMemory && sessionKey) return sessionKey;
    sessionKey = null;
    return null;
  }

  if (st) {
    try {
      const got = await st.get([SYNC_KEY_STORAGE_KEY, SYNC_KEY_EPOCH_KEY]);
      const storedEpoch = typeof got?.[SYNC_KEY_EPOCH_KEY] === 'number' && Number.isFinite(got[SYNC_KEY_EPOCH_KEY] as number)
        ? (got[SYNC_KEY_EPOCH_KEY] as number)
        : 0;
      const raw = got?.[SYNC_KEY_STORAGE_KEY];
      if (isValidKeyMaterial(raw)) {
        sessionKeyEpoch = storedEpoch;
        sessionKey = { ...raw };
        return sessionKey;
      }
      if (storedEpoch !== sessionKeyEpoch) {
        if (keepingSessionKeyInMemory && sessionKey && storedEpoch < sessionKeyEpoch) {
          return sessionKey;
        }
        sessionKeyEpoch = storedEpoch;
        sessionKey = null;
        return null;
      }
    } catch {
      /* fall through */
    }
    if (sessionKey) return sessionKey;
    return null;
  }

  if (sessionKey) return sessionKey;
  const memSess = memSessionStore.get(SYNC_KEY_STORAGE_KEY);
  if (isValidKeyMaterial(memSess)) {
    sessionKey = { ...memSess };
    return sessionKey;
  }
  const memLocal = memStore.get(SYNC_KEY_STORAGE_KEY);
  if (isValidKeyMaterial(memLocal)) {
    sessionKey = { ...memLocal };
    return sessionKey;
  }
  return null;
}

async function bumpKeyEpoch(): Promise<{ epoch: number; failed: boolean }> {
  const st = getExtStorage();
  if (st) {
    let cur = sessionKeyEpoch;
    try {
      const got = await st.get(SYNC_KEY_EPOCH_KEY);
      const raw = got?.[SYNC_KEY_EPOCH_KEY];
      if (typeof raw === 'number' && Number.isFinite(raw)) cur = Math.max(cur, raw);
    } catch {
      /* ignore */
    }
    const next = cur + 1;
    sessionKeyEpoch = next;
    try {
      await st.set({ [SYNC_KEY_EPOCH_KEY]: next });
      return { epoch: sessionKeyEpoch, failed: false };
    } catch {
      // Revert to the last known stored epoch so this tab does not lock itself out after a restart.
      sessionKeyEpoch = cur;
      return { epoch: sessionKeyEpoch, failed: true };
    }
  }
  const cur = typeof memStore.get(SYNC_KEY_EPOCH_KEY) === 'number' ? (memStore.get(SYNC_KEY_EPOCH_KEY) as number) : sessionKeyEpoch;
  const next = cur + 1;
  sessionKeyEpoch = next;
  memStore.set(SYNC_KEY_EPOCH_KEY, next);
  return { epoch: next, failed: false };
}

/**
 * Persists only the derived key material (never the passphrase).
 * Always keeps it for the current browser session (storage.session or memory);
 * persists across restarts in storage.local only when `remember` is true.
 */
export async function persistSyncKeyPreference(key: SyncKeyMaterial | null, remember: boolean): Promise<void> {
  ensureStorageListener();
  const sess = getExtSessionStorage();
  const keepInMem = Boolean(key && !remember && !sess);
  keepingSessionKeyInMemory = keepInMem;
  sessionWriteFailed = false;
  sessionKey = key ? { ...key } : null;
  if (key) {
    if (sess) {
      try {
        await sess.set({ [SYNC_KEY_STORAGE_KEY]: { ...key } });
      } catch {
        // Clear any stale previous key so it cannot overwrite the new in-memory key on reload.
        try { await sess.remove(SYNC_KEY_STORAGE_KEY); } catch { /* ignore */ }
        keepingSessionKeyInMemory = true;
        sessionWriteFailed = true;
      }
    } else {
      memSessionStore.set(SYNC_KEY_STORAGE_KEY, { ...key });
    }
  } else if (sess) {
    try { await sess.remove(SYNC_KEY_STORAGE_KEY); } catch { /* ignore */ }
  } else {
    memSessionStore.delete(SYNC_KEY_STORAGE_KEY);
  }

  const st = getExtStorage();
  if (remember && key) {
    if (st) {
      try {
        await st.set({ [SYNC_KEY_STORAGE_KEY]: { ...key } });
      } catch (err) {
        throw toFriendlyStorageError(err, 'Could not save sync key preference.');
      }
    } else {
      memStore.set(SYNC_KEY_STORAGE_KEY, { ...key });
    }
    const { failed } = await bumpKeyEpoch();
    if (failed) broadcastKeyCleared();
    return;
  }
  if (st) {
    try { await st.remove(SYNC_KEY_STORAGE_KEY); } catch { /* ignore */ }
  } else {
    memStore.delete(SYNC_KEY_STORAGE_KEY);
  }
  const { failed } = await bumpKeyEpoch();
  if (failed) broadcastKeyCleared();
}

export async function clearRememberedSyncKey(): Promise<void> {
  ensureStorageListener();
  keepingSessionKeyInMemory = false;
  sessionWriteFailed = false;
  sessionKey = null;
  memSessionStore.delete(SYNC_KEY_STORAGE_KEY);
  const sess = getExtSessionStorage();
  if (sess) {
    try { await sess.remove(SYNC_KEY_STORAGE_KEY); } catch { /* ignore */ }
  }
  const st = getExtStorage();
  if (st) {
    try { await st.remove(SYNC_KEY_STORAGE_KEY); } catch { /* ignore */ }
  } else {
    memStore.delete(SYNC_KEY_STORAGE_KEY);
  }
  const { failed } = await bumpKeyEpoch();
  if (failed) {
    broadcastKeyCleared();
    throw new Error(
      'Browser storage is full. The sync key was cleared in this tab, but other open tabs could not be updated through storage. Close or reload other open tabs, free up space, and try again.',
    );
  }
}
