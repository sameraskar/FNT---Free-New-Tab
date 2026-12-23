import {
  createEmptySyncState,
  type SyncKeyMaterial,
  type SyncRouteKind,
  type SyncState,
} from './types';

export const SYNC_STATE_KEY = 'sync.state.v1';
export const SYNC_KEY_STORAGE_KEY = 'sync.key.v1';

declare const chrome: any;
declare const browser: any;

function getExtStorage(): { get: (k: string) => Promise<Record<string, unknown>>; set: (obj: Record<string, unknown>) => Promise<void>; remove: (k: string) => Promise<void> } | null {
  const g = globalThis as any;
  const api = g.chrome?.storage?.local ?? g.browser?.storage?.local ?? null;
  return api ?? null;
}

function getExtSessionStorage(): { get: (k: string) => Promise<Record<string, unknown>>; set: (obj: Record<string, unknown>) => Promise<void>; remove: (k: string) => Promise<void> } | null {
  const g = globalThis as any;
  const api = g.chrome?.storage?.session ?? g.browser?.storage?.session ?? null;
  return api ?? null;
}

const memStore = new Map<string, unknown>();
const memSessionStore = new Map<string, unknown>();
let sessionKey: SyncKeyMaterial | null = null;
let cachedSyncEnabled = false;

export function isSyncEnabledCached(): boolean {
  return cachedSyncEnabled;
}

export function setSyncEnabledCache(enabled: boolean): void {
  cachedSyncEnabled = enabled;
}

/** Test helper: resets in-memory session cache to simulate opening a new tab. */
export function resetInMemorySessionKey(): void {
  sessionKey = null;
}

function toFriendlyStorageError(err: unknown, fallback: string): Error {
  const name = (err as { name?: string } | null)?.name;
  const msg = String((err as Error | null)?.message ?? '');
  if (name === 'QuotaExceededError' || /quota/i.test(msg)) {
    return new Error('Browser storage is full. Free up space (for example, remove a wallpaper or large icons) and try again.');
  }
  return new Error(msg || fallback);
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isValidKeyMaterial(v: unknown): v is SyncKeyMaterial {
  if (!isObj(v)) return false;
  return (
    typeof v.vaultSalt === 'string' &&
    typeof v.masterKeyB64 === 'string' &&
    typeof v.iterations === 'number' &&
    v.iterations >= 600_000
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
  return {
    lastGeneration: typeof raw.lastGeneration === 'number' && Number.isFinite(raw.lastGeneration) ? Math.max(0, Math.floor(raw.lastGeneration)) : 0,
    lastEnvelopeHash: typeof raw.lastEnvelopeHash === 'string' ? raw.lastEnvelopeHash : null,
    lastEtag: typeof raw.lastEtag === 'string' ? raw.lastEtag : null,
    base: isObj(raw.base) ? (raw.base as unknown as SyncState['base']) : null,
    fileEnabled: raw.fileEnabled === true,
    webdavEnabled: raw.webdavEnabled === true,
    primaryRoute: route,
    rememberKey: raw.rememberKey === true,
    status: {
      lastSyncedAt: typeof statusRaw.lastSyncedAt === 'string' ? statusRaw.lastSyncedAt : null,
      route: statusRoute,
      result: typeof statusRaw.result === 'string' ? statusRaw.result : base.status.result,
      backupState: typeof statusRaw.backupState === 'string' ? statusRaw.backupState : null,
      needsReconnect: statusRaw.needsReconnect === true,
      lastReport: isObj(statusRaw.lastReport) ? (statusRaw.lastReport as unknown as SyncState['status']['lastReport']) : null,
    },
  };
}

export async function loadSyncState(): Promise<SyncState> {
  const st = getExtStorage();
  const state = st
    ? normalizeState((await st.get(SYNC_STATE_KEY))?.[SYNC_STATE_KEY])
    : normalizeState(memStore.get(SYNC_STATE_KEY));
  cachedSyncEnabled = state.fileEnabled || state.webdavEnabled;
  return state;
}

export async function saveSyncState(state: SyncState): Promise<void> {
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

export function getSessionSyncKey(): SyncKeyMaterial | null {
  return sessionKey;
}

export function setSessionSyncKey(key: SyncKeyMaterial | null): void {
  sessionKey = key ? { ...key } : null;
}

export async function loadRememberedSyncKey(): Promise<SyncKeyMaterial | null> {
  if (sessionKey) return sessionKey;
  // Session storage keeps the unlocked derived key across new tabs within one browser session.
  const sess = getExtSessionStorage();
  try {
    const sessRaw = sess
      ? (await sess.get(SYNC_KEY_STORAGE_KEY))?.[SYNC_KEY_STORAGE_KEY]
      : memSessionStore.get(SYNC_KEY_STORAGE_KEY);
    if (isValidKeyMaterial(sessRaw)) {
      sessionKey = { ...sessRaw };
      return sessionKey;
    }
  } catch {
    /* fall through to local storage */
  }
  const st = getExtStorage();
  const raw = st ? (await st.get(SYNC_KEY_STORAGE_KEY))?.[SYNC_KEY_STORAGE_KEY] : memStore.get(SYNC_KEY_STORAGE_KEY);
  if (isValidKeyMaterial(raw)) {
    sessionKey = { ...raw };
    return sessionKey;
  }
  return null;
}

/**
 * Persists only the derived key material (never the passphrase).
 * Always keeps it for the current browser session (storage.session or memory);
 * persists across restarts in storage.local only when `remember` is true.
 */
export async function persistSyncKeyPreference(key: SyncKeyMaterial | null, remember: boolean): Promise<void> {
  sessionKey = key ? { ...key } : null;
  const sess = getExtSessionStorage();
  if (key) {
    if (sess) {
      try {
        await sess.set({ [SYNC_KEY_STORAGE_KEY]: { ...key } });
      } catch {
        /* non-fatal: in-memory sessionKey still holds it for this tab */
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
    return;
  }
  if (st) {
    try { await st.remove(SYNC_KEY_STORAGE_KEY); } catch { /* ignore */ }
  } else {
    memStore.delete(SYNC_KEY_STORAGE_KEY);
  }
}

export async function clearRememberedSyncKey(): Promise<void> {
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
}
