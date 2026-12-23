import { downloadText, isFirefox } from '../platform/index';
import { sha256Hex } from './payload';
import { SYNC_FORMAT_VERSION, SYNC_MAX_ENVELOPE_BYTES } from './types';

export const SYNC_FILE_DB_NAME = 'free-new-tab-sync';
const HANDLES_STORE = 'handles';
const SYNC_HANDLE_KEY = 'sync-file';
export const DEFAULT_SYNC_FILENAME = 'free-new-tab-sync.json';

export interface SyncFileHandleLike {
  name?: string;
  getFile: () => Promise<File>;
  createWritable?: (opts?: { keepExistingData?: boolean }) => Promise<{
    write: (data: string | BufferSource | Blob) => Promise<void>;
    close: () => Promise<void>;
    abort?: () => Promise<void>;
  }>;
  queryPermission?: (opts: { mode: 'read' | 'readwrite' }) => Promise<'granted' | 'denied' | 'prompt'>;
  requestPermission?: (opts: { mode: 'read' | 'readwrite' }) => Promise<'granted' | 'denied' | 'prompt'>;
}

export function supportsFileSystemAccess(): boolean {
  if (isFirefox()) return false;
  const g = globalThis as { showOpenFilePicker?: unknown; showSaveFilePicker?: unknown };
  return typeof g.showOpenFilePicker === 'function' && typeof g.showSaveFilePicker === 'function';
}

function openHandlesDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(SYNC_FILE_DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(HANDLES_STORE)) db.createObjectStore(HANDLES_STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

let memoryHandle: SyncFileHandleLike | null = null;

export async function saveSyncFileHandle(handle: SyncFileHandleLike): Promise<void> {
  if (typeof indexedDB === 'undefined') {
    memoryHandle = handle;
    return;
  }
  const db = await openHandlesDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(HANDLES_STORE, 'readwrite');
      const req = tx.objectStore(HANDLES_STORE).put(handle, SYNC_HANDLE_KEY);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  } finally {
    db.close();
  }
}

export async function loadSyncFileHandle(): Promise<SyncFileHandleLike | null> {
  if (typeof indexedDB === 'undefined') return memoryHandle;
  try {
    const db = await openHandlesDb();
    try {
      return await new Promise<SyncFileHandleLike | null>((resolve, reject) => {
        const tx = db.transaction(HANDLES_STORE, 'readonly');
        const req = tx.objectStore(HANDLES_STORE).get(SYNC_HANDLE_KEY);
        req.onsuccess = () => resolve((req.result as SyncFileHandleLike | undefined) ?? null);
        req.onerror = () => reject(req.error);
      });
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

export async function clearSyncFileHandle(): Promise<void> {
  memoryHandle = null;
  if (typeof indexedDB === 'undefined') return;
  try {
    const db = await openHandlesDb();
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(HANDLES_STORE, 'readwrite');
        const req = tx.objectStore(HANDLES_STORE).delete(SYNC_HANDLE_KEY);
        req.onsuccess = () => resolve();
        req.onerror = () => reject(req.error);
      });
    } finally {
      db.close();
    }
  } catch {
    /* ignore */
  }
}

export async function queryHandlePermission(
  handle: SyncFileHandleLike,
  mode: 'read' | 'readwrite' = 'readwrite',
): Promise<'granted' | 'denied' | 'prompt'> {
  if (typeof handle.queryPermission !== 'function') return 'granted';
  try {
    return await handle.queryPermission({ mode });
  } catch {
    return 'denied';
  }
}

export async function requestHandlePermission(
  handle: SyncFileHandleLike,
  mode: 'read' | 'readwrite' = 'readwrite',
): Promise<'granted' | 'denied' | 'prompt'> {
  if (typeof handle.requestPermission !== 'function') return 'granted';
  try {
    return await handle.requestPermission({ mode });
  } catch {
    return 'denied';
  }
}

function isPickerAbort(err: unknown): boolean {
  return (err as { name?: string } | null)?.name === 'AbortError';
}

export async function pickExistingSyncFile(): Promise<SyncFileHandleLike | null> {
  const g = globalThis as {
    showOpenFilePicker?: (opts: Record<string, unknown>) => Promise<SyncFileHandleLike[]>;
  };
  if (typeof g.showOpenFilePicker !== 'function') return null;
  try {
    const picked = await g.showOpenFilePicker({
      multiple: false,
      types: [{ description: 'Free New Tab sync file', accept: { 'application/json': ['.json'] } }],
    });
    return picked[0] ?? null;
  } catch (err) {
    if (isPickerAbort(err)) return null;
    throw err;
  }
}

export async function createNewSyncFile(): Promise<SyncFileHandleLike | null> {
  const g = globalThis as {
    showSaveFilePicker?: (opts: Record<string, unknown>) => Promise<SyncFileHandleLike>;
  };
  if (typeof g.showSaveFilePicker !== 'function') return null;
  try {
    return await g.showSaveFilePicker({
      suggestedName: DEFAULT_SYNC_FILENAME,
      types: [{ description: 'Free New Tab sync file', accept: { 'application/json': ['.json'] } }],
    });
  } catch (err) {
    if (isPickerAbort(err)) return null;
    throw err;
  }
}

export interface SyncFileCheck {
  kind: 'empty' | 'valid-envelope' | 'partial' | 'conflict-copy';
  hash: string | null;
  generation: number | null;
  divergedSameGeneration?: boolean;
  reason?: string;
}

/**
 * Inspects raw text from a sync file before any decrypt/merge attempt.
 * Refuses truncated JSON (partial writes) and flags same-generation hash
 * divergence so the sync engine can safely merge concurrent offline edits.
 */
export async function inspectSyncFileText(
  text: string,
  lastGeneration: number,
  lastEnvelopeHash: string | null,
): Promise<SyncFileCheck> {
  const trimmed = text.trim();
  if (!trimmed) return { kind: 'empty', hash: null, generation: null };
  const byteLen = new TextEncoder().encode(text).byteLength;
  if (byteLen > SYNC_MAX_ENVELOPE_BYTES) {
    return { kind: 'partial', hash: null, generation: null, reason: 'Sync file exceeds the 16 MB limit.' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return {
      kind: 'partial',
      hash: null,
      generation: null,
      reason: 'Sync file looks incomplete or partially written. Waiting for the next complete write.',
    };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { kind: 'partial', hash: null, generation: null, reason: 'Sync file is not a valid JSON object.' };
  }
  const obj = parsed as Record<string, unknown>;
  if (
    obj.kind !== 'sync-envelope' ||
    obj.formatVersion !== SYNC_FORMAT_VERSION ||
    typeof obj.generation !== 'number' ||
    !Number.isInteger(obj.generation) ||
    obj.generation < 1 ||
    typeof obj.ciphertext !== 'string' ||
    typeof obj.iv !== 'string' ||
    typeof obj.salt !== 'string'
  ) {
    return { kind: 'partial', hash: null, generation: null, reason: 'Sync file is missing required envelope fields.' };
  }

  const hash = await sha256Hex(trimmed);
  const divergedSameGeneration = Boolean(
    lastEnvelopeHash &&
    obj.generation === lastGeneration &&
    hash !== lastEnvelopeHash,
  );
  return {
    kind: 'valid-envelope',
    hash,
    generation: obj.generation,
    ...(divergedSameGeneration ? { divergedSameGeneration: true } : {}),
  };
}

export async function readSyncFileFromHandle(handle: SyncFileHandleLike): Promise<
  | { ok: true; text: string }
  | { ok: false; code: 'permission' | 'error'; error: string }
> {
  const perm = await queryHandlePermission(handle, 'readwrite');
  if (perm !== 'granted') {
    return {
      ok: false,
      code: 'permission',
      error: 'Write permission was lost after restarting the browser. Reconnect the sync file to continue.',
    };
  }
  try {
    const file = await handle.getFile();
    if (file.size > SYNC_MAX_ENVELOPE_BYTES) {
      return {
        ok: false,
        code: 'error',
        error: 'Sync file exceeds the 16 MB safety limit.',
      };
    }
    return { ok: true, text: await file.text() };
  } catch (err) {
    return { ok: false, code: 'error', error: (err as Error).message || 'Could not read sync file.' };
  }
}

export async function writeSyncFileAtomic(handle: SyncFileHandleLike, text: string): Promise<void> {
  if (typeof handle.createWritable !== 'function') {
    throw new Error('This browser cannot write directly to the selected file.');
  }
  const writable = await handle.createWritable({ keepExistingData: false });
  try {
    await writable.write(text);
    await writable.close();
  } catch (err) {
    try {
      await writable.abort?.();
    } catch {
      /* ignore */
    }
    throw err;
  }
}

export function downloadManualSyncFile(envelopeText: string): void {
  const date = new Date().toISOString().slice(0, 10);
  downloadText(`free-new-tab-sync-${date}.json`, envelopeText, 'application/json');
}

export async function readManualSyncFile(file: File): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
  if (file.size > SYNC_MAX_ENVELOPE_BYTES) {
    return { ok: false, error: 'Sync file exceeds the 16 MB safety limit.' };
  }
  try {
    return { ok: true, text: await file.text() };
  } catch (err) {
    return { ok: false, error: (err as Error).message || 'Could not read sync file.' };
  }
}
