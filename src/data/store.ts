import type { Doc } from '../types';
import { DB_NAME, DOC_STORE, SCHEMA_VERSION } from '../config';
import { createDefaultDoc } from './defaults';
import { validateDoc } from './doc';

const STORAGE_KEY = 'doc.v1';

export interface StorageAdapter {
  get(): Promise<Doc | null>;
  set(doc: Doc): Promise<void>;
  clear(): Promise<void>;
  getBlob(key: string): Promise<Blob | null>;
  putBlob(key: string, blob: Blob): Promise<void>;
  deleteBlob(key: string): Promise<void>;
}

declare const chrome: any;
declare const browser: any;

const ext = () => {
  const g = globalThis as any;
  return g.chrome?.storage?.local ? g.chrome : g.browser ?? null;
};

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('blobs')) db.createObjectStore('blobs');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function blobTx<T>(mode: IDBTransactionMode, fn: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDb();
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction('blobs', mode);
    const req = fn(tx.objectStore('blobs'));
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export function createStorage(): StorageAdapter {
  const api = ext();
  const mem: { doc: Doc | null; blobs: Map<string, Blob> } = { doc: null, blobs: new Map() };

  return {
    async get() {
      if (api) {
        const got = await api.storage.local.get(STORAGE_KEY);
        const raw = got?.[STORAGE_KEY];
        if (!raw) return null;
        const checked = validateDoc(raw);
        return checked.ok ? checked.doc! : null;
      }
      return mem.doc;
    },
    async set(doc) {
      if (api) {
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
  };
}

export class DocStore {
  private doc: Doc;
  private listeners = new Set<(doc: Doc) => void>();
  private saveQueue: Promise<void> = Promise.resolve();

  constructor(
    private adapter: StorageAdapter,
    initial?: Doc,
    /** Called after every successful write, including imports and factory resets. */
    private onPersist?: (doc: Doc) => void,
  ) {
    this.doc = initial ?? createDefaultDoc();
  }

  static async load(adapter: StorageAdapter): Promise<DocStore> {
    const existing = await adapter.get();
    return new DocStore(adapter, existing ?? createDefaultDoc());
  }

  get(): Doc {
    return this.doc;
  }

  /**
   * Takes the authoritative document into memory without writing or bumping the
   * revision. Used to replace the boot snapshot with what storage returned.
   */
  adopt(doc: Doc): void {
    this.doc = structuredClone(doc);
  }

  async save(mutator: (doc: Doc) => void): Promise<Doc> {
    mutator(this.doc);
    this.doc.schemaVersion = SCHEMA_VERSION;
    this.doc.revision += 1;
    this.doc.updatedAt = new Date().toISOString();
    const snapshot = structuredClone(this.doc);
    this.saveQueue = this.saveQueue.then(() => this.adapter.set(snapshot));
    await this.saveQueue;
    this.persisted();
    this.listeners.forEach((l) => l(this.doc));
    return this.doc;
  }

  async replace(doc: Doc): Promise<Doc> {
    this.doc = structuredClone(doc);
    this.doc.revision += 1;
    this.doc.updatedAt = new Date().toISOString();
    await this.adapter.set(this.doc);
    this.persisted();
    this.listeners.forEach((l) => l(this.doc));
    return this.doc;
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
