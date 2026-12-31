import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDefaultDoc } from '../.test-build/data/defaults.js';
import { DocStore, StorageWriteError } from '../.test-build/data/store.js';
import { addDial } from '../.test-build/data/ops.js';

function failingOnceAdapter(initial) {
  let doc = initial ?? null;
  let failNext = false;
  return {
    failNextWrite() {
      failNext = true;
    },
    adapter: {
      async get() {
        return doc;
      },
      async set(next) {
        if (failNext) {
          failNext = false;
          throw new Error('quota exceeded');
        }
        doc = structuredClone(next);
      },
      async clear() {
        doc = null;
      },
      async getBlob() {
        return null;
      },
      async putBlob() {},
      async deleteBlob() {},
    },
  };
}

test('a failed save propagates a StorageWriteError and leaves the in-memory document untouched', async () => {
  const { failNextWrite, adapter } = failingOnceAdapter(createDefaultDoc());
  const store = new DocStore(adapter, createDefaultDoc());
  const before = structuredClone(store.get());
  failNextWrite();
  await assert.rejects(
    () => store.save((d) => addDial(d, 'https://example.org/', 'Example')),
    (err) => err instanceof StorageWriteError,
  );
  assert.deepEqual(store.get(), before, 'the in-memory document is unchanged after a failed save');
});

test('a subsequent save succeeds normally after a previous one failed', async () => {
  const { failNextWrite, adapter } = failingOnceAdapter(createDefaultDoc());
  const store = new DocStore(adapter, createDefaultDoc());
  failNextWrite();
  await assert.rejects(() => store.save((d) => addDial(d, 'https://example.org/', 'Example')));
  await store.save((d) => addDial(d, 'https://example.org/', 'Example'));
  assert.equal(store.get().dials.length, 5);
});

test('a failed replace() also propagates a StorageWriteError and does not corrupt in-memory state', async () => {
  const { failNextWrite, adapter } = failingOnceAdapter(createDefaultDoc());
  const store = new DocStore(adapter, createDefaultDoc());
  const before = structuredClone(store.get());
  failNextWrite();
  await assert.rejects(
    () => store.replace(createDefaultDoc()),
    (err) => err instanceof StorageWriteError,
  );
  assert.deepEqual(store.get(), before);
});

test('a QuotaExceededError gets a friendlier, specific message', async () => {
  let doc = createDefaultDoc();
  const adapter = {
    async get() {
      return doc;
    },
    async set() {
      const err = new Error('exceeded');
      err.name = 'QuotaExceededError';
      throw err;
    },
    async clear() {
      doc = null;
    },
    async getBlob() {
      return null;
    },
    async putBlob() {},
    async deleteBlob() {},
  };
  const store = new DocStore(adapter, createDefaultDoc());
  await assert.rejects(
    () => store.save((d) => addDial(d, 'https://example.org/', 'Example')),
    (err) => err instanceof StorageWriteError && /storage is full/i.test(err.message),
  );
});

test('when the pre-read fails the save is refused and nothing is written', async () => {
  let stored = createDefaultDoc();
  let writes = 0;
  const adapter = {
    async get() { throw new Error('read failed'); },
    async set(next) { writes += 1; stored = structuredClone(next); },
    async clear() {},
    async getBlob() { return null; },
    async putBlob() {},
    async deleteBlob() {},
  };
  const store = new DocStore(adapter, createDefaultDoc());
  const before = structuredClone(store.get());
  await assert.rejects(
    () => store.save((d) => addDial(d, 'https://example.org/', 'Example')),
    (err) => err instanceof StorageWriteError,
  );
  assert.equal(writes, 0, 'no optimistic write reaches storage');
  assert.deepEqual(store.get(), before, 'the in-memory document is unchanged');
});

test('restore is allowed while saves are paused and resumes ordinary saves', async () => {
  const { SaveBlockedError } = await import('../.test-build/data/store.js');
  let stored = createDefaultDoc();
  const adapter = {
    async get() { return structuredClone(stored); },
    async set(next) { stored = structuredClone(next); },
    async clear() {},
    async getBlob() { return null; },
    async putBlob() {},
    async deleteBlob() {},
  };
  const store = new DocStore(adapter, createDefaultDoc());
  store.blockSaves('Changes are paused while the saved page loads.');
  await assert.rejects(() => store.save((d) => addDial(d, 'https://paused.example/', 'Paused')), (err) => err instanceof SaveBlockedError);

  const restored = createDefaultDoc();
  restored.dials.push({ ...createDefaultDoc().dials[0], id: 'd-restored', title: 'Restored', url: 'https://restored.example/' });
  await assert.rejects(() => store.replace(restored), (err) => err instanceof SaveBlockedError);
  await store.replace(restored, { allowWhileBlocked: true });
  assert.equal(store.get().dials.length, 5, 'the restored document is current');
  assert.equal(stored.dials.length, 5, 'the restore was written while paused');

  store.allowSaves();
  await store.save((d) => addDial(d, 'https://after.example/', 'After'));
  assert.equal(stored.dials.length, 6, 'ordinary saves resume from the restored document');
});

test('blob reads share one IndexedDB connection until it closes', async () => {
  const { createStorage } = await import('../.test-build/data/store.js');
  const g = globalThis;
  const hadChrome = 'chrome' in g;
  const savedChrome = g.chrome;
  const savedIndexedDB = g.indexedDB;
  let opens = 0;
  let lastDb = null;
  const makeDb = () => ({
    objectStoreNames: { contains: () => true },
    createObjectStore() {},
    close() {},
    transaction() {
      return {
        objectStore() {
          return {
            getAllKeys() {
              const req = {};
              queueMicrotask(() => { req.result = []; req.onsuccess?.(); });
              return req;
            },
          };
        },
      };
    },
  });
  g.chrome = { storage: { local: { get: async () => ({}), set: async () => {}, remove: async () => {} } } };
  g.indexedDB = {
    open() {
      opens += 1;
      const req = {};
      const db = makeDb();
      lastDb = db;
      queueMicrotask(() => { req.result = db; req.onsuccess?.(); });
      return req;
    },
  };
  try {
    const storage = createStorage();
    assert.deepEqual(await storage.listBlobs(), []);
    assert.deepEqual(await storage.listBlobs(), []);
    assert.equal(opens, 1, 'two blob reads reuse one connection');
    lastDb.onclose?.();
    assert.deepEqual(await storage.listBlobs(), []);
    assert.equal(opens, 2, 'a closed connection is reopened');
  } finally {
    g.indexedDB = savedIndexedDB;
    if (hadChrome) g.chrome = savedChrome; else delete g.chrome;
  }
});

test('replace() without allowWhileBlocked refuses to overwrite an unreadable or failing read document', async () => {
  let writes = 0;
  const unreadableAdapter = {
    async read() { return { state: 'unreadable', error: 'Unsupported future schema', raw: { schemaVersion: 99 } }; },
    async get() { throw new Error('unreadable'); },
    async set() { writes += 1; },
    async clear() {},
    async getBlob() { return null; },
    async putBlob() {},
    async deleteBlob() {},
  };
  const store1 = new DocStore(unreadableAdapter, createDefaultDoc());
  await assert.rejects(() => store1.replace(createDefaultDoc()), (err) => err instanceof StorageWriteError);
  assert.equal(writes, 0, 'replace must not overwrite unreadable stored document');

  const throwingAdapter = {
    async read() { throw new Error('transient I/O error'); },
    async get() { throw new Error('transient I/O error'); },
    async set() { writes += 1; },
    async clear() {},
    async getBlob() { return null; },
    async putBlob() {},
    async deleteBlob() {},
  };
  const store2 = new DocStore(throwingAdapter, createDefaultDoc());
  await assert.rejects(() => store2.replace(createDefaultDoc()), (err) => err instanceof StorageWriteError);
  assert.equal(writes, 0, 'replace must not overwrite when read throws');
});
