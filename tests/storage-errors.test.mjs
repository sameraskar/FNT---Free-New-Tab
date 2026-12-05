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
