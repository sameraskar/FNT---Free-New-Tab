import type { Doc } from '../types';
import { DB_NAME, SCHEMA_VERSION } from '../config';
import { createDefaultDoc } from './defaults';
import { MAX_FUTURE_MS, validateDoc, normalizeForCompare, type SanitizeCounts } from './doc';
import { migrateRawDoc, PRE_MIGRATION_BACKUP_PREFIX } from './migrate';
import { extensionApi } from '../platform/index';

const STORAGE_KEY = 'doc.v1';
/** Where an unreadable stored document is copied, verbatim, before anything else happens. */
export const RECOVERY_KEY = 'doc.v1.unreadable';
/** One copy per incident, so a second unreadable save keeps both records. */
const RECOVERY_INCIDENT_PREFIX = 'doc.v1.unreadable.incident.';

/** A stored value is only treated as a recovery record when it has the shape of one. */
function isRecoveryRecord(value: unknown): value is RecoveryRecord {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Partial<RecoveryRecord>;
  return typeof record.preservedAt === 'string' && 'raw' in record;
}

/** The outcomes of reading the stored document. */
export type DocReadResult =
  | { state: 'empty' }
  | { state: 'valid'; doc: Doc; raw?: unknown; sanitized?: SanitizeCounts }
  | { state: 'needs-migration'; raw: unknown; fromVersion: number }
  | { state: 'unreadable'; raw: unknown; error: string };

/** What a read had to remove to make the stored document valid. */
export interface SanitizeNotice {
  counts: SanitizeCounts;
  raw: unknown;
}

/** The recovery record kept under RECOVERY_KEY. */
export interface RecoveryRecord {
  preservedAt: string;
  error: string;
  raw: unknown;
  /** Set when the record was kept because a load had to remove something. */
  revision?: number;
}

export interface StorageAdapter {
  get(): Promise<Doc | null>;
  /** Distinguishes "nothing stored" from "stored but unreadable". Optional for test adapters. */
  read?(): Promise<DocReadResult>;
  /** Copies the raw stored value to a recovery key, one copy per incident. */
  preserveUnreadable?(raw: unknown, error: string, revision?: number): Promise<void>;
  /** Reads back the copy kept under RECOVERY_KEY, so the user can download it. */
  readPreserved?(): Promise<RecoveryRecord | null>;
  /** Reads every kept copy (one entry per stored recovery key). */
  readAllPreserved?(): Promise<RecoveryRecord[]>;
  /** Removes every kept copy and resolves with how many were removed. */
  clearPreserved?(): Promise<number>;
  /** Saves a pre-migration backup before any schema upgrade runs. */
  savePreMigrationBackup?(fromVersion: number, raw: unknown): Promise<void>;
  /** Reads back the pre-migration backup for a given schema version. */
  readPreMigrationBackup?(fromVersion: number): Promise<{ backedUpAt: string; fromVersion: number; raw: unknown } | null>;
  /** Lists stored blob keys, so blobs no document points at can be reclaimed. */
  listBlobs?(): Promise<string[]>;
  set(doc: Doc): Promise<void>;
  clear(): Promise<void>;
  getBlob(key: string): Promise<Blob | null>;
  putBlob(key: string, blob: Blob): Promise<void>;
  deleteBlob(key: string): Promise<void>;
  /**
   * Subscribe to a document write made by another context (another open tab, in
   * practice). Returns an unsubscribe function. An adapter that cannot observe
   * other writers (e.g. the in-memory fallback used outside an extension) may
   * omit this or return a no-op unsubscribe.
   */
  onExternalChange?(fn: (doc: Doc | null) => void): () => void;
}

/**
 * Thrown when a save is attempted while the authoritative document has not
 * loaded. Saving is refused rather than queued: a mutation applied to the
 * trimmed first-paint snapshot would persist a document whose full icons were
 * deliberately dropped from that snapshot.
 */
export class SaveBlockedError extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(reason);
    this.name = 'SaveBlockedError';
    this.reason = reason;
  }
}

/** Thrown when a write to storage fails (quota exceeded, disk error, etc). */
export class StorageWriteError extends Error {
  readonly cause?: unknown;
  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = 'StorageWriteError';
    this.cause = cause;
  }
}

/**
 * Thrown when a save could not be reapplied cleanly on top of a newer document
 * written by another tab. The store has already adopted the newer document (see
 * `resolvedDoc`); the caller's intended change was not applied.
 */
export class SaveConflictError extends Error {
  readonly resolvedDoc: Doc;
  constructor(message: string, resolvedDoc: Doc) {
    super(message);
    this.name = 'SaveConflictError';
    this.resolvedDoc = resolvedDoc;
  }
}

function toStorageWriteError(err: unknown): StorageWriteError {
  if (err instanceof StorageWriteError) return err;
  const name = (err as { name?: string } | null | undefined)?.name;
  const message = err instanceof Error ? err.message : 'Could not save your change.';
  if (name === 'QuotaExceededError' || /quota/i.test(message)) {
    return new StorageWriteError(
      'Storage is full. Free up space (for example, remove a wallpaper or large icons) and try again.',
      err,
    );
  }
  return new StorageWriteError(message, err);
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!isObj(a) || !isObj(b)) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a);
  if (ka.length !== Object.keys(b).length) return false;
  return ka.every((k) => k in b && deepEqual(a[k], b[k]));
}

/** Keys that differ on every write by design, never part of a content change. */
const META_KEYS = new Set(['revision', 'updatedAt', 'writeNonce']);

let writeNonceCounter = 0;
function nextWriteNonce(): string {
  writeNonceCounter += 1;
  const rand = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID().slice(0, 8)
    : Math.random().toString(36).slice(2, 10);
  return `${Date.now().toString(36)}-${writeNonceCounter.toString(36)}-${rand}`;
}

/**
 * True when storage holds a distinct peer document written after an external
 * clear: either at or above the in-flight revision, or carrying a new write
 * nonce distinct from both the in-flight write and the pre-save baseline (a
 * peer that recreated the document at revision 1 after clearing).
 */
function isPostClearPeerDoc(post: Doc | null, inFlight: Doc, before: Doc): post is Doc {
  if (!post || post.writeNonce === inFlight.writeNonce) return false;
  if (post.revision >= inFlight.revision) return true;
  return Boolean(post.writeNonce) && post.writeNonce !== before.writeNonce;
}

/**
 * True when every change between `before` and `after` is present in `actual`:
 * a third tab that built on top of this write carries the change forward, so
 * the write is not lost even though the stored revision moved past it. Never
 * compares serialised content, only field by field.
 */
function changePreserved(before: unknown, after: unknown, actual: unknown): boolean {
  if (deepEqual(before, after)) return true;
  if (deepEqual(actual, after)) return true;
  if (Array.isArray(before) && Array.isArray(after) && Array.isArray(actual)) {
    const keptAdditionsAndEdits = after.every((item, i) => {
      const prev = before[i];
      if (deepEqual(prev, item)) return true;
      if (isObj(item) && typeof item.id === 'string') {
        const beforeMatch = before.find((b) => isObj(b) && b.id === item.id);
        const kept = actual.find((a) => isObj(a) && a.id === item.id);
        if (beforeMatch !== undefined) return kept !== undefined && changePreserved(beforeMatch, item, kept);
        return kept !== undefined && deepEqual(kept, item);
      }
      return actual.some((a) => deepEqual(a, item));
    });
    if (!keptAdditionsAndEdits) return false;
    // Also verify deletions from `before` did not reappear in `actual`.
    return before.every((prev) => {
      if (isObj(prev) && typeof prev.id === 'string') {
        const stillInAfter = after.some((a) => isObj(a) && a.id === prev.id);
        if (stillInAfter) return true;
        return !actual.some((a) => isObj(a) && a.id === prev.id);
      }
      const beforeCount = before.filter((x) => deepEqual(x, prev)).length;
      const afterCount = after.filter((x) => deepEqual(x, prev)).length;
      if (afterCount >= beforeCount) return true;
      const actualCount = actual.filter((x) => deepEqual(x, prev)).length;
      return actualCount <= afterCount;
    });
  }
  if (isObj(before) && isObj(after) && isObj(actual)) {
    if (Array.isArray(before) || Array.isArray(after) || Array.isArray(actual)) return false;
    const allKeys = new Set([...Object.keys(before), ...Object.keys(after)]);
    for (const k of allKeys) {
      if (META_KEYS.has(k)) continue;
      if (!(k in after) || after[k] === undefined) {
        if (k in actual && actual[k] !== undefined) return false;
        continue;
      }
      if (deepEqual(before[k], after[k])) continue;
      if (!changePreserved(before[k], after[k], actual[k])) return false;
    }
    return true;
  }
  return false;
}

/**
 * Options for `DocStore.save()`.
 *
 * `acceptNoChange`: declares that this mutator doing nothing is itself a
 * successful outcome, not a conflict. Use it only when "nothing changed" is
 * a legitimate result for the operation (for example, a completion step that
 * discovers there is nothing left to merge). When a save is reconciled
 * against a newer document written by another tab and replaying the mutator
 * produces no actual change, setting this makes the newer document adopt
 * silently: no `SaveConflictError`, no extra write. Leave it unset for an
 * ordinary edit, where a no-effect replay against a newer document is a
 * genuine conflict that must still be reported to the user.
 */
export interface SaveOptions {
  acceptNoChange?: boolean;
}

const ext = () => extensionApi('storage');

let dbConnection: Promise<IDBDatabase> | null = null;

/** One shared IndexedDB connection per page; reopened only after it closes. */
function openDb(): Promise<IDBDatabase> {
  if (dbConnection) return dbConnection;
  dbConnection = new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('blobs')) db.createObjectStore('blobs');
    };
    req.onsuccess = () => {
      const db = req.result;
      const forget = () => {
        if (dbConnection === opened) dbConnection = null;
      };
      // Another context upgrading the schema needs this connection gone, and a
      // closed connection must not be reused for the next blob call.
      db.onversionchange = () => {
        db.close();
        forget();
      };
      db.onclose = forget;
      resolve(db);
    };
    req.onerror = () => {
      dbConnection = null;
      reject(req.error);
    };
    req.onblocked = () => {
      dbConnection = null;
      reject(new Error('Storage database is blocked by another open tab.'));
    };
  });
  const opened = dbConnection;
  return dbConnection;
}

async function blobTx<T>(mode: IDBTransactionMode, fn: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDb();
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction('blobs', mode);
    let settled = false;
    let reqResult: T;
    const finish = (err?: unknown) => {
      if (settled) return;
      settled = true;
      if (err !== undefined) reject(err);
      else resolve(reqResult);
    };
    const req = fn(tx.objectStore('blobs'));
    const waitForCommit = mode === 'readwrite' && 'oncomplete' in tx;
    req.onsuccess = () => {
      reqResult = req.result;
      if (!waitForCommit) finish();
    };
    req.onerror = () => finish(req.error ?? new Error('Storage request failed.'));
    if (waitForCommit) {
      tx.oncomplete = () => finish();
      tx.onerror = () => finish(tx.error ?? new Error('Storage transaction failed.'));
      tx.onabort = () => finish(tx.error ?? new Error('Storage transaction aborted.'));
    }
  });
}

export function createStorage(): StorageAdapter {
  const api = ext();
  const mem: {
    doc: Doc | null;
    blobs: Map<string, Blob>;
    recovery: RecoveryRecord[];
    preMigration: Map<number, { backedUpAt: string; fromVersion: number; raw: unknown }>;
  } = {
    doc: null,
    blobs: new Map(),
    recovery: [],
    preMigration: new Map(),
  };

  const readStored = async (): Promise<DocReadResult> => {
    if (api) {
      const got = await api.storage.local.get(STORAGE_KEY);
      const raw = got?.[STORAGE_KEY];
      if (raw === undefined || raw === null) return { state: 'empty' };
      if (
        isObj(raw) &&
        !Array.isArray(raw) &&
        typeof raw.schemaVersion === 'number' &&
        Number.isInteger(raw.schemaVersion) &&
        raw.schemaVersion >= 1 &&
        raw.schemaVersion < SCHEMA_VERSION
      ) {
        return { state: 'needs-migration', raw, fromVersion: raw.schemaVersion };
      }
      const checked = validateDoc(raw);
      return checked.ok
        ? { state: 'valid', doc: checked.doc!, raw, sanitized: checked.sanitized }
        : { state: 'unreadable', raw, error: checked.error ?? 'This saved document could not be read.' };
    }
    return mem.doc ? { state: 'valid', doc: mem.doc } : { state: 'empty' };
  };

  return {
    read: readStored,
    async preserveUnreadable(raw: unknown, error: string, revision?: number): Promise<void> {
      const record: RecoveryRecord = {
        preservedAt: new Date().toISOString(),
        error,
        raw,
        ...(revision === undefined ? {} : { revision }),
      };
      if (api) {
        // Keep one copy per distinct incident without duplicating the first incident
        // across two keys (RECOVERY_KEY holds the first; subsequent ones use incident keys).
        const all = (await api.storage.local.get(null)) ?? {};
        const kept = Object.entries(all)
          .filter(([key]) => key === RECOVERY_KEY || key.startsWith(RECOVERY_INCIDENT_PREFIX))
          .map(([, value]) => value as RecoveryRecord)
          .filter(isRecoveryRecord)
          .sort((a, b) => a.preservedAt.localeCompare(b.preservedAt));
        if (revision === undefined) {
          const serialised = JSON.stringify(raw ?? null);
          const newest = kept[kept.length - 1];
          if (newest && JSON.stringify(newest.raw ?? null) === serialised) return;
        }
        if (revision !== undefined && kept.some((value) => value.revision === revision)) return;
        const first = all[RECOVERY_KEY];
        if (!isRecoveryRecord(first)) {
          await api.storage.local.set({ [RECOVERY_KEY]: record });
          return;
        }
        let incidentKey = `${RECOVERY_INCIDENT_PREFIX}${record.preservedAt}`;
        const clash = await api.storage.local.get(incidentKey);
        if (clash?.[incidentKey]) {
          incidentKey = `${incidentKey}.${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
        }
        await api.storage.local.set({ [incidentKey]: record });
        return;
      }
      const serialised = JSON.stringify(raw ?? null);
      const newestMem = mem.recovery[mem.recovery.length - 1];
      if (revision === undefined && newestMem && JSON.stringify(newestMem.raw ?? null) === serialised) return;
      if (revision !== undefined && mem.recovery.some((v) => v.revision === revision)) return;
      mem.recovery.push(record);
    },
    async get() {
      const result = await readStored();
      if (result.state === 'valid') return result.doc;
      if (result.state === 'needs-migration') {
        const migrated = migrateRawDoc(result.raw);
        if (!migrated.ok) return null;
        const checked = validateDoc(migrated.doc);
        return checked.ok ? checked.doc ?? null : null;
      }
      return null;
    },
    async savePreMigrationBackup(fromVersion: number, raw: unknown): Promise<void> {
      const key = `${PRE_MIGRATION_BACKUP_PREFIX}v${fromVersion}`;
      const record = { backedUpAt: new Date().toISOString(), fromVersion, raw: structuredClone(raw) };
      if (api) {
        await api.storage.local.set({ [key]: record });
        return;
      }
      mem.preMigration.set(fromVersion, record);
    },
    async readPreMigrationBackup(fromVersion: number) {
      const key = `${PRE_MIGRATION_BACKUP_PREFIX}v${fromVersion}`;
      if (api) {
        const got = await api.storage.local.get(key);
        const val = got?.[key];
        return isObj(val) && 'raw' in val ? (val as { backedUpAt: string; fromVersion: number; raw: unknown }) : null;
      }
      return mem.preMigration.get(fromVersion) ?? null;
    },
    async readPreserved(): Promise<RecoveryRecord | null> {
      if (api) {
        const all = (await api.storage.local.get(null)) ?? {};
        const incidents = Object.entries(all)
          .filter(([key]) => key.startsWith(RECOVERY_INCIDENT_PREFIX))
          .map(([, value]) => value as RecoveryRecord)
          .filter(isRecoveryRecord)
          .sort((a, b) => a.preservedAt.localeCompare(b.preservedAt));
        if (incidents.length) return incidents[incidents.length - 1];
        const first = all[RECOVERY_KEY];
        return isRecoveryRecord(first) ? first : null;
      }
      return mem.recovery.length ? mem.recovery[mem.recovery.length - 1] : null;
    },
    async readAllPreserved(): Promise<RecoveryRecord[]> {
      if (api) {
        const all = (await api.storage.local.get(null)) ?? {};
        const records: RecoveryRecord[] = [];
        for (const [key, value] of Object.entries(all)) {
          if (key === RECOVERY_KEY || key.startsWith(RECOVERY_INCIDENT_PREFIX)) {
            if (isRecoveryRecord(value)) records.push(value);
          } else if (
            key.startsWith(PRE_MIGRATION_BACKUP_PREFIX) &&
            isObj(value) &&
            typeof value.backedUpAt === 'string' &&
            'raw' in value
          ) {
            records.push({
              preservedAt: value.backedUpAt,
              error: `Pre-migration backup (schema v${String(value.fromVersion ?? '?')})`,
              raw: value.raw,
            });
          }
        }
        return records.sort((a, b) => a.preservedAt.localeCompare(b.preservedAt));
      }
      const records: RecoveryRecord[] = [...mem.recovery];
      for (const rec of mem.preMigration.values()) {
        records.push({
          preservedAt: rec.backedUpAt,
          error: `Pre-migration backup (schema v${rec.fromVersion})`,
          raw: rec.raw,
        });
      }
      return records.sort((a, b) => a.preservedAt.localeCompare(b.preservedAt));
    },
    async clearPreserved(): Promise<number> {
      if (api) {
        const all = (await api.storage.local.get(null)) ?? {};
        const keys = Object.keys(all).filter(
          (key) =>
            key === RECOVERY_KEY ||
            key.startsWith(RECOVERY_INCIDENT_PREFIX) ||
            key.startsWith(PRE_MIGRATION_BACKUP_PREFIX),
        );
        if (keys.length === 0) return 0;
        for (const key of keys) await api.storage.local.remove(key);
        return keys.length;
      }
      const had = mem.recovery.length + mem.preMigration.size;
      mem.recovery = [];
      mem.preMigration.clear();
      return had;
    },
    async listBlobs(): Promise<string[]> {
      if (api) {
        try {
          const keys = await blobTx<IDBValidKey[]>('readonly', (s) => s.getAllKeys());
          return keys.map((key) => String(key));
        } catch {
          return [];
        }
      }
      return [...mem.blobs.keys()];
    },
    async set(doc) {
      if (api) {
        // Let a rejection (quota exceeded, disk error, ...) propagate as-is;
        // DocStore normalises it into a StorageWriteError for callers.
        await api.storage.local.set({ [STORAGE_KEY]: doc });
        return;
      }
      mem.doc = structuredClone(doc);
    },
    async clear() {
      if (api) {
        await api.storage.local.remove(STORAGE_KEY);
        return;
      }
      mem.doc = null;
    },
    async getBlob(key) {
      if (api) {
        try {
          return (await blobTx<Blob>('readonly', (s) => s.get(key))) ?? null;
        } catch {
          return null;
        }
      }
      return mem.blobs.get(key) ?? null;
    },
    async putBlob(key, blob) {
      if (api) {
        await blobTx('readwrite', (s) => s.put(blob, key));
        return;
      }
      mem.blobs.set(key, blob);
    },
    async deleteBlob(key) {
      if (api) {
        await blobTx('readwrite', (s) => s.delete(key));
        return;
      }
      mem.blobs.delete(key);
    },
    onExternalChange(fn) {
      if (!api?.storage?.onChanged?.addListener) return () => undefined;
      const listener = (changes: Record<string, { newValue?: unknown }>, areaName: string) => {
        if (areaName !== 'local') return;
        const change = changes[STORAGE_KEY];
        if (!change) return;
        if (change.newValue === undefined || change.newValue === null) {
          fn(null);
          return;
        }
        const migrated = migrateRawDoc(change.newValue);
        if (!migrated.ok) return;
        const checked = validateDoc(migrated.doc);
        if (checked.ok && checked.doc) fn(checked.doc);
      };
      api.storage.onChanged.addListener(listener);
      return () => {
        try {
          api.storage.onChanged.removeListener(listener);
        } catch {
          /* already detached */
        }
      };
    },
  };
}

export class DocStore {
  private doc: Doc;
  private listeners = new Set<(doc: Doc) => void>();
  private saveQueue: Promise<void> = Promise.resolve();
  /** True while a save/replace of this tab's own is being written. */
  private saving = false;
  /** True when another tab cleared storage while a save in this tab was in flight. */
  private externalClearDuringSave = false;
  private externalUnsubscribe: (() => void) | null = null;
  /** When set, every write is refused with SaveBlockedError carrying this reason. */
  private saveBlockedReason: string | null = null;

  constructor(
    private adapter: StorageAdapter,
    initial?: Doc,
    /** Called after every successful write, including imports and factory resets. */
    private onPersist?: (doc: Doc) => void,
    /**
     * Called whenever the in-memory document changes for a reason other than this
     * tab's own completed save: adopting a newer document written by another tab
     * while idle, adopting an external clear, or after a save conflicted.
     */
    private onExternalUpdate?: (doc: Doc, reason: 'adopted' | 'conflict' | 'cleared') => void,
  ) {
    this.doc = initial ?? createDefaultDoc();
  }

  get(): Doc {
    return this.doc;
  }

  /** Refuses every write until allowSaves(): the authoritative document has not loaded. */
  blockSaves(reason: string): void {
    this.saveBlockedReason = reason;
  }

  allowSaves(): void {
    this.saveBlockedReason = null;
  }

  get blockedReason(): string | null {
    return this.saveBlockedReason;
  }

  private assertWritable(): void {
    if (this.saveBlockedReason) throw new SaveBlockedError(this.saveBlockedReason);
  }

  /**
   * Takes the authoritative document into memory without writing or bumping the
   * revision. Used to replace the boot snapshot with what storage returned.
   */
  adopt(doc: Doc): void {
    this.doc = structuredClone(doc);
  }

  /**
   * Starts listening for a document write made by another tab. Safe to call once
   * after construction; a no-op if the adapter cannot observe other writers.
   * Returns an unsubscribe function.
   */
  listenForExternalChanges(): () => void {
    if (typeof this.adapter.onExternalChange !== 'function') return () => undefined;
    // One subscription per store: a second call replaces the first listener
    // instead of adding another that would adopt every event twice.
    this.externalUnsubscribe?.();
    this.externalUnsubscribe = null;
    this.externalUnsubscribe = this.adapter.onExternalChange((incoming) => {
      if (this.saving) {
        if (incoming === null) this.externalClearDuringSave = true;
        return;
      }
      if (this.saveBlockedReason !== null) return;
      if (incoming === null) {
        this.doc = createDefaultDoc();
        this.listeners.forEach((l) => l(this.doc));
        this.onExternalUpdate?.(this.doc, 'cleared');
        return;
      }
      // Ignore a stale event and this tab's own write echoed back to it.
      if (incoming.revision <= this.doc.revision) return;
      this.doc = structuredClone(incoming);
      this.listeners.forEach((l) => l(this.doc));
      this.onExternalUpdate?.(this.doc, 'adopted');
    });
    return () => {
      this.externalUnsubscribe?.();
      this.externalUnsubscribe = null;
    };
  }

  /** Releases this store's subscriptions when a boot retry replaces it. */
  dispose(): void {
    this.externalUnsubscribe?.();
    this.externalUnsubscribe = null;
    this.listeners.clear();
  }

  async save(mutator: (doc: Doc) => void, options?: SaveOptions): Promise<Doc> {
    const previousTail = this.saveQueue;
    const task = previousTail
      .catch(() => undefined)
      .then(() => {
        this.assertWritable();
        return this.performSave(mutator, options);
      });
    this.saveQueue = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  private async performSave(mutator: (doc: Doc) => void, options?: SaveOptions): Promise<Doc> {
    this.saving = true;
    this.externalClearDuringSave = false;
    try {
      const baselineRevision = this.doc.revision;
      let beforeApply = structuredClone(this.doc);

      let stored: Doc | null = null;
      try {
        if (this.adapter.read) {
          const readRes = await this.adapter.read();
          if (readRes.state === 'unreadable') {
            throw new StorageWriteError(
              'The stored document could not be read, so this save was refused to avoid overwriting it.',
            );
          }
          if (readRes.state === 'valid') stored = readRes.doc;
          else if (readRes.state === 'needs-migration') {
            const migrated = migrateRawDoc(readRes.raw);
            if (!migrated.ok) {
              throw new StorageWriteError(
                'The stored document could not be migrated, so this save was refused to avoid overwriting it.',
              );
            }
            const checked = validateDoc(migrated.doc);
            if (!checked.ok || !checked.doc) {
              throw new StorageWriteError(
                'The stored document failed validation, so this save was refused to avoid overwriting it.',
              );
            }
            stored = checked.doc;
          }
        } else {
          stored = await this.adapter.get();
        }
      } catch (err) {
        // Without the pre-read this tab cannot know whether another tab
        // wrote a higher revision, so an optimistic write could silently
        // discard that change. Refuse the save and leave the document as it was.
        throw toStorageWriteError(err);
      }

      let working: Doc;
      if (stored && stored.revision > baselineRevision) {
        // Another tab wrote since this tab last synced. Reconcile instead of
        // blindly overwriting: reapply the SAME intended change on top of the
        // newer document rather than on this tab's now-stale copy.
        const freshBase = structuredClone(stored);
        beforeApply = structuredClone(stored);
        const reapplied = structuredClone(stored);
        mutator(reapplied); // a genuine validation error still throws normally
        if (normalizeForCompare(reapplied) === normalizeForCompare(freshBase)) {
          this.doc = freshBase;
          this.persisted();
          this.listeners.forEach((l) => l(this.doc));
          if (options?.acceptNoChange) {
            // The caller declared that nothing-to-do is a legitimate outcome
            // here, not a conflict: adopt the newer document silently and
            // return without writing anything further.
            this.onExternalUpdate?.(this.doc, 'adopted');
            return this.doc;
          }
          // The intended change had no effect against the newer document (for
          // example, renaming or moving something another tab already removed).
          // Keep the newer state; tell the caller the edit was not applied.
          this.onExternalUpdate?.(this.doc, 'conflict');
          throw new SaveConflictError(
            'This page was showing an older version of your data. It has been updated, but your last change conflicted with something saved elsewhere and was not applied.',
            this.doc,
          );
        }
        working = reapplied;
        working.schemaVersion = SCHEMA_VERSION;
        working.revision = freshBase.revision + 1;
        working.updatedAt = new Date().toISOString();
        working.writeNonce = nextWriteNonce();
      } else {
        working = structuredClone(this.doc);
        mutator(working);
        working.schemaVersion = SCHEMA_VERSION;
        working.revision = baselineRevision + 1;
        working.updatedAt = new Date().toISOString();
        working.writeNonce = nextWriteNonce();
      }

      const snapshotForWrite = structuredClone(working);
      const writeRevision = working.revision;
      try {
        await this.adapter.set(snapshotForWrite);
      } catch (err) {
        // The write failed: the in-memory document is left exactly as it was
        // before this call, so the page keeps working from its last-known-good
        // state and nothing is corrupted.
        throw toStorageWriteError(err);
      }

      // Post-write verify. A write that another tab has already landed on top of
      // or replaced must not be reported as saved: read the document back and
      // require the revision this save wrote, or a newer document that still
      // carries this save's change. An equal-revision overwrite (caught by writeNonce
      // or updatedAt) or missing readBack (cleared concurrently) is a lost write.
      if (this.externalClearDuringSave) {
        let post: Doc | null = null;
        try {
          post = await this.adapter.get();
          if (post && post.writeNonce && post.writeNonce === working.writeNonce) {
            await this.adapter.clear();
          }
        } catch { /* ignore */ }
        if (isPostClearPeerDoc(post, working, beforeApply)) {
          this.doc = structuredClone(post);
          this.persisted();
          this.listeners.forEach((l) => l(this.doc));
          this.onExternalUpdate?.(this.doc, 'conflict');
          throw new SaveConflictError(
            'Storage changed again after it was cleared, so this change was not applied.',
            this.doc,
          );
        }
        this.doc = createDefaultDoc();
        this.listeners.forEach((l) => l(this.doc));
        this.onExternalUpdate?.(this.doc, 'cleared');
        throw new SaveConflictError(
          'Storage was cleared in another tab while saving, so this change was not applied.',
          this.doc,
        );
      }
      try {
        const readBack = await this.adapter.get();
        if (this.externalClearDuringSave) {
          if (readBack && readBack.writeNonce && readBack.writeNonce === working.writeNonce) {
            try { await this.adapter.clear(); } catch { /* ignore */ }
          } else if (isPostClearPeerDoc(readBack, working, beforeApply)) {
            this.doc = structuredClone(readBack);
            this.persisted();
            this.listeners.forEach((l) => l(this.doc));
            this.onExternalUpdate?.(this.doc, 'conflict');
            throw new SaveConflictError(
              'Storage changed again after it was cleared, so this change was not applied.',
              this.doc,
            );
          }
          this.doc = createDefaultDoc();
          this.listeners.forEach((l) => l(this.doc));
          this.onExternalUpdate?.(this.doc, 'cleared');
          throw new SaveConflictError(
            'Storage was cleared in another tab while saving, so this change was not applied.',
            this.doc,
          );
        }
        let lost = false;
        if (readBack === null) {
          lost = true;
        } else if (readBack.revision === writeRevision) {
          lost = working.writeNonce && readBack.writeNonce
            ? readBack.writeNonce !== working.writeNonce
            : readBack.updatedAt !== working.updatedAt;
        } else if (readBack.revision > writeRevision) {
          lost = !changePreserved(beforeApply, working, readBack);
        } else {
          lost = true;
        }
        if (lost) {
          if (readBack) {
            this.doc = structuredClone(readBack);
            this.persisted();
            this.listeners.forEach((l) => l(this.doc));
            this.onExternalUpdate?.(this.doc, 'conflict');
          } else {
            this.doc = createDefaultDoc();
            this.listeners.forEach((l) => l(this.doc));
            this.onExternalUpdate?.(this.doc, 'cleared');
          }
          throw new SaveConflictError(
            'This page was showing an older version of your data. It has been updated, but your last change conflicted with something saved elsewhere and was not applied.',
            this.doc,
          );
        }
        if (readBack !== null && readBack.revision > writeRevision) {
          // Built on top of this write: adopt the newer document as the saved
          // state, there is nothing to report as a conflict.
          this.doc = structuredClone(readBack);
          this.persisted();
          this.listeners.forEach((l) => l(this.doc));
          return this.doc;
        }
      } catch (err) {
        // A failed read-back cannot disprove the write that just landed; the
        // conflict thrown above is the one error that must surface.
        if (err instanceof SaveConflictError) throw err;
      }

      this.doc = working;
      this.persisted();
      this.listeners.forEach((l) => l(this.doc));
      return this.doc;
    } finally {
      this.saving = false;
      this.externalClearDuringSave = false;
    }
  }

  async replace(doc: Doc, options: { allowWhileBlocked?: boolean } = {}): Promise<Doc> {
    const previousTail = this.saveQueue;
    const task = previousTail
      .catch(() => undefined)
      .then(() => {
        if (!options.allowWhileBlocked) this.assertWritable();
        return this.performReplace(doc, options.allowWhileBlocked === true);
      });
    this.saveQueue = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  private async performReplace(doc: Doc, allowWhileBlocked = false): Promise<Doc> {
    this.saving = true;
    this.externalClearDuringSave = false;
    try {
      // A replace must win over what is stored right now, including a write
      // another tab made at a higher revision. Unless explicitly restoring over
      // an unreadable document (allowWhileBlocked), refuse to overwrite when
      // storage is unreadable or the pre-read fails.
      let storedRevision = 0;
      if (allowWhileBlocked) {
        try {
          storedRevision = (await this.adapter.get())?.revision ?? 0;
        } catch {
          /* restoring over an unreadable document still proceeds above in-memory revision */
        }
      } else {
        try {
          if (this.adapter.read) {
            const readRes = await this.adapter.read();
            if (readRes.state === 'unreadable') {
              throw new StorageWriteError(
                'The stored document could not be read, so this replace was refused to avoid overwriting it.',
              );
            }
            if (readRes.state === 'valid') storedRevision = readRes.doc.revision;
            else if (readRes.state === 'needs-migration') {
              const migrated = migrateRawDoc(readRes.raw);
              if (!migrated.ok) {
                throw new StorageWriteError(
                  'The stored document could not be migrated, so this replace was refused to avoid overwriting it.',
                );
              }
              const checked = validateDoc(migrated.doc);
              if (!checked.ok || !checked.doc) {
                throw new StorageWriteError(
                  'The stored document failed validation, so this replace was refused to avoid overwriting it.',
                );
              }
              storedRevision = checked.doc.revision;
            }
          } else {
            storedRevision = (await this.adapter.get())?.revision ?? 0;
          }
        } catch (err) {
          throw toStorageWriteError(err);
        }
      }
      const next = structuredClone(doc);
      // A restored backup carries the device id of the device that wrote it.
      // Keep this device's own id so a restore never makes two devices look
      // like one, and so the id stays stable across restores.
      next.deviceId = this.doc.deviceId;
      next.revision = Math.max(this.doc.revision, storedRevision, next.revision ?? 0) + 1;
      next.schemaVersion = SCHEMA_VERSION;
      const nowMs = Date.now();
      const maxMs = nowMs + MAX_FUTURE_MS;
      const parsedTargetMs = typeof next.updatedAt === 'string' ? Date.parse(next.updatedAt) : NaN;
      next.updatedAt = Number.isFinite(parsedTargetMs) && parsedTargetMs > nowMs
        ? new Date(Math.min(parsedTargetMs, maxMs)).toISOString()
        : new Date(nowMs).toISOString();
      next.writeNonce = nextWriteNonce();
      const beforeReplace = structuredClone(this.doc);
      try {
        await this.adapter.set(next);
      } catch (err) {
        throw toStorageWriteError(err);
      }
      if (this.externalClearDuringSave) {
        let post: Doc | null = null;
        try {
          post = await this.adapter.get();
          if (post && post.writeNonce && post.writeNonce === next.writeNonce) {
            await this.adapter.clear();
          }
        } catch { /* ignore */ }
        if (isPostClearPeerDoc(post, next, beforeReplace)) {
          this.doc = structuredClone(post);
          this.persisted();
          this.listeners.forEach((l) => l(this.doc));
          this.onExternalUpdate?.(this.doc, 'conflict');
          throw new SaveConflictError(
            'Storage changed again after it was cleared, so this change was not applied.',
            this.doc,
          );
        }
        this.doc = createDefaultDoc();
        this.listeners.forEach((l) => l(this.doc));
        this.onExternalUpdate?.(this.doc, 'cleared');
        throw new SaveConflictError(
          'Storage was cleared in another tab while saving, so this change was not applied.',
          this.doc,
        );
      }
      // Same read-back verify as a save: a restore that another tab overwrote
      // at the same revision or cleared concurrently must not be reported as restored.
      try {
        const readBack = await this.adapter.get();
        if (this.externalClearDuringSave) {
          if (readBack && readBack.writeNonce && readBack.writeNonce === next.writeNonce) {
            try { await this.adapter.clear(); } catch { /* ignore */ }
          } else if (isPostClearPeerDoc(readBack, next, beforeReplace)) {
            this.doc = structuredClone(readBack);
            this.persisted();
            this.listeners.forEach((l) => l(this.doc));
            this.onExternalUpdate?.(this.doc, 'conflict');
            throw new SaveConflictError(
              'Storage changed again after it was cleared, so this change was not applied.',
              this.doc,
            );
          }
          this.doc = createDefaultDoc();
          this.listeners.forEach((l) => l(this.doc));
          this.onExternalUpdate?.(this.doc, 'cleared');
          throw new SaveConflictError(
            'Storage was cleared in another tab while saving, so this change was not applied.',
            this.doc,
          );
        }
        let lost = false;
        if (readBack === null) {
          lost = true;
        } else if (readBack.revision === next.revision) {
          lost = next.writeNonce && readBack.writeNonce
            ? readBack.writeNonce !== next.writeNonce
            : readBack.updatedAt !== next.updatedAt;
        } else if (readBack.revision > next.revision) {
          lost = !changePreserved(beforeReplace, next, readBack);
          if (!lost) {
            this.doc = structuredClone(readBack);
            this.persisted();
            this.listeners.forEach((l) => l(this.doc));
            return this.doc;
          }
        } else {
          lost = true;
        }
        if (lost) {
          if (readBack) {
            this.doc = structuredClone(readBack);
            this.persisted();
            this.listeners.forEach((l) => l(this.doc));
            this.onExternalUpdate?.(this.doc, 'conflict');
          } else {
            this.doc = createDefaultDoc();
            this.listeners.forEach((l) => l(this.doc));
            this.onExternalUpdate?.(this.doc, 'cleared');
          }
          throw new SaveConflictError(
            'The restore was replaced by another change before it finished saving. This page now shows the version that is actually stored.',
            this.doc,
          );
        }
      } catch (err) {
        // A failed read-back cannot disprove the write that just landed; the
        // conflict thrown above is the one error that must surface.
        if (err instanceof SaveConflictError) throw err;
      }
      this.doc = next;
      this.persisted();
      this.listeners.forEach((l) => l(this.doc));
      return this.doc;
    } finally {
      this.saving = false;
      this.externalClearDuringSave = false;
    }
  }

  /** Refreshes the derived first-paint cache; never allowed to break a save. */
  private persisted(): void {
    try {
      this.onPersist?.(this.doc);
    } catch {
      /* the cache is optional */
    }
  }

  async reset(): Promise<Doc> {
    return this.replace(createDefaultDoc());
  }

  subscribe(fn: (doc: Doc) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
}
