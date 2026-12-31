import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDefaultDoc } from '../.test-build/data/defaults.js';
import { DocStore } from '../.test-build/data/store.js';
import {
  SNAPSHOT_KEY,
  SNAPSHOT_MAX_CHARS,
  fitToBudget,
  isSnapshotValid,
  readBootSnapshot,
  writeBootSnapshot,
  clearBootSnapshot,
} from '../.test-build/data/snapshot.js';
import { APP_VERSION, SCHEMA_VERSION } from '../.test-build/config.js';

const memory = new Map();
const memoryStorage = {
  getItem: (k) => (memory.has(k) ? memory.get(k) : null),
  setItem: (k, v) => memory.set(k, String(v)),
  removeItem: (k) => memory.delete(k),
  clear: () => memory.clear(),
};

/** Other test files share this process; only swap localStorage for this file's tests. */
async function withStorage(fn) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { value: memoryStorage, configurable: true, writable: true });
  try {
    return await fn();
  } finally {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
    else delete globalThis.localStorage;
  }
}

function fakeAdapter(initial) {
  let doc = initial ?? null;
  return {
    async get() { return doc; },
    async set(next) { doc = structuredClone(next); },
    async getBlob() { return null; },
    async setBlob() {},
    async deleteBlob() {},
  };
}

function bigDoc(icons, bytes) {
  const doc = createDefaultDoc();
  doc.dials = [];
  for (let i = 0; i < icons; i += 1) {
    doc.dials.push({
      id: `d-${i}`, title: `Site ${i}`, url: `https://site${i}.example/`, folderId: null,
      position: i, iconType: 'upload', iconData: `data:image/png;base64,${'a'.repeat(bytes)}`,
      color: '#4F8DF7', createdAt: 1,
    });
  }
  return doc;
}

test('snapshot round-trips the document and icon hints', () => withStorage(async () => {
  memory.clear();
  const doc = createDefaultDoc();
  doc.dials[0].title = 'Round Trip';
  const result = writeBootSnapshot(doc, { 'https://example.com/': 'https://example.com/favicon.ico' });
  assert.equal(result.written, true);
  const snap = readBootSnapshot();
  assert.ok(snap, 'snapshot is readable');
  assert.equal(snap.doc.dials[0].title, 'Round Trip');
  assert.equal(snap.iconHints['https://example.com/'], 'https://example.com/favicon.ico');
}));

test('a snapshot from another schema version is discarded', () => withStorage(async () => {
  memory.clear();
  writeBootSnapshot(createDefaultDoc());
  const raw = JSON.parse(memory.get(SNAPSHOT_KEY));
  raw.schemaVersion = SCHEMA_VERSION + 1;
  raw.doc.schemaVersion = SCHEMA_VERSION + 1;
  memory.set(SNAPSHOT_KEY, JSON.stringify(raw));
  assert.equal(readBootSnapshot(), null);
  assert.equal(memory.has(SNAPSHOT_KEY), false, 'stale snapshot is removed, not kept');
}));

test('a snapshot from another extension version is discarded', () => withStorage(async () => {
  memory.clear();
  writeBootSnapshot(createDefaultDoc());
  const raw = JSON.parse(memory.get(SNAPSHOT_KEY));
  raw.appVersion = `${APP_VERSION}-previous`;
  memory.set(SNAPSHOT_KEY, JSON.stringify(raw));
  assert.equal(readBootSnapshot(), null);
}));

test('snapshot is refreshed by every store write: import, reset and ordinary save', async () => withStorage(async () => {
  memory.clear();
  const adapter = fakeAdapter(null);
  const store = new DocStore(adapter, createDefaultDoc(), (doc) => writeBootSnapshot(doc));

  const imported = createDefaultDoc();
  imported.dials = [{
    id: 'imported-1', title: 'Imported Dial', url: 'https://imported.example/', folderId: null,
    position: 0, iconType: 'letter', color: '#4F8DF7', createdAt: 1,
  }];
  await store.replace(imported); // the import path
  let snap = readBootSnapshot();
  assert.equal(snap.doc.dials.length, 1);
  assert.equal(snap.doc.dials[0].title, 'Imported Dial');
  assert.equal(snap.doc.revision, store.get().revision);

  await store.reset(); // factory reset
  snap = readBootSnapshot();
  assert.equal(snap.doc.dials.length, createDefaultDoc().dials.length, 'reset rewrites the snapshot');
  assert.equal(snap.doc.revision, store.get().revision);

  await store.save((doc) => { doc.dials[0].title = 'Edited'; });
  snap = readBootSnapshot();
  assert.equal(snap.doc.dials[0].title, 'Edited');
}));

test('adopting the authoritative document does not fake a write', () => withStorage(async () => {
  memory.clear();
  const adapter = fakeAdapter(null);
  const store = new DocStore(adapter, createDefaultDoc(), (doc) => writeBootSnapshot(doc));
  clearBootSnapshot();
  const loaded = createDefaultDoc();
  loaded.revision += 5;
  store.adopt(loaded);
  assert.equal(store.get().revision, loaded.revision);
  assert.equal(memory.has(SNAPSHOT_KEY), false, 'adopt only sets memory');
}));

test('icon payloads are trimmed to stay inside the storage budget', () => withStorage(async () => {
  const doc = bigDoc(8, 40_000);
  const fitted = fitToBudget(doc, 100_000);
  assert.ok(fitted.trimmed > 0, 'some icons are dropped');
  assert.ok(JSON.stringify(fitted.doc).length <= 100_000, 'result fits the budget');
  assert.equal(fitted.doc.dials.length, 8, 'every dial is still in the snapshot');
  assert.ok(fitted.doc.dials.every((d) => d.id && d.url), 'dial identity survives trimming');
}));

test('thumbnails survive full-icon trimming whenever the thumbnails fit inside the budget', () => withStorage(async () => {
  const doc = bigDoc(8, 40_000);
  for (const d of doc.dials) d.iconThumb = `data:image/png;base64,${'T'.repeat(400)}`;
  const fitted = fitToBudget(doc, 10_000);
  assert.ok(fitted.trimmed > 0, 'every full icon is trimmed');
  assert.ok(fitted.doc.dials.every((d) => !d.iconData), 'no full icon survives');
  assert.deepEqual(
    fitted.doc.dials.map((d) => d.iconThumb),
    doc.dials.map((d) => d.iconThumb),
    'every thumbnail survives the full-icon pass when thumbs fit the budget',
  );
}));

test('the default budget stays under a safe share of the localStorage quota', () => withStorage(async () => {
  const doc = bigDoc(12, 200_000);
  writeBootSnapshot(doc);
  const stored = memory.get(SNAPSHOT_KEY);
  assert.ok(stored.length <= SNAPSHOT_MAX_CHARS, `stored ${stored.length} chars`);
  const snap = readBootSnapshot();
  assert.equal(snap.doc.dials.length, 12);
  assert.ok(snap.doc.dials.some((d) => !d.iconData), 'oversized icons were trimmed');
}));

test('oversized legacy snapshot exceeding SNAPSHOT_MAX_CHARS is purged on read and compacted on rewrite', () => withStorage(async () => {
  memory.clear();
  const doc = bigDoc(44, 42_000);
  doc.revision = 5;
  for (const d of doc.dials) d.iconThumb = `data:image/png;base64,${'T'.repeat(500)}`;
  const oversizedRaw = JSON.stringify({
    appVersion: APP_VERSION,
    schemaVersion: SCHEMA_VERSION,
    savedAt: Date.now(),
    doc,
    iconHints: {},
  });
  assert.ok(oversizedRaw.length > SNAPSHOT_MAX_CHARS, `fixture exceeds cap (${oversizedRaw.length})`);
  memory.set(SNAPSHOT_KEY, oversizedRaw);

  assert.equal(readBootSnapshot(), null, 'oversized snapshot rejected');
  assert.equal(memory.has(SNAPSHOT_KEY), false, 'oversized snapshot purged from localStorage');

  const rewritten = writeBootSnapshot(doc);
  assert.equal(rewritten.written, true);
  assert.ok(memory.get(SNAPSHOT_KEY).length <= SNAPSHOT_MAX_CHARS, 'rewritten snapshot fits budget');
  const compact = readBootSnapshot();
  assert.ok(compact, 'compact snapshot reads back cleanly');
  assert.equal(compact.doc.dials.length, 44);
}));

test('writeBootSnapshot accounts for iconHints and wrapper overhead so readBootSnapshot never purges what was just written', () => withStorage(async () => {
  memory.clear();
  const doc = bigDoc(11, 31_500);
  const hints = {};
  for (let i = 0; i < 40; i += 1) {
    hints[`https://h${i}.example/`] = `https://h${i}.example/apple-touch-icon-precomposed.png`;
  }
  const written = writeBootSnapshot(doc, hints);
  assert.equal(written.written, true);
  assert.ok(written.chars <= SNAPSHOT_MAX_CHARS, `written ${written.chars} <= ${SNAPSHOT_MAX_CHARS}`);
  const readBack = readBootSnapshot();
  assert.ok(readBack, 'snapshot written by writeBootSnapshot reads back cleanly without thrashing');
  assert.equal(memory.has(SNAPSHOT_KEY), true);
  assert.equal(readBack.doc.dials.length, 11);
}));

test('corrupt JSON snapshot is purged on read and incomplete dial or folder shapes fail validation', () => withStorage(async () => {
  memory.clear();
  memory.set(SNAPSHOT_KEY, '{not-valid-json');
  assert.equal(readBootSnapshot(), null);
  assert.equal(memory.has(SNAPSHOT_KEY), false, 'invalid JSON snapshot must be purged from localStorage');

  const partialDialDoc = createDefaultDoc(false);
  partialDialDoc.dials = [{ id: 'd1' }];
  assert.equal(isSnapshotValid({
    appVersion: APP_VERSION,
    schemaVersion: SCHEMA_VERSION,
    savedAt: Date.now(),
    doc: partialDialDoc,
    iconHints: {},
  }), false, 'dial missing title/url strings must fail snapshot validation');

  const partialFolderDoc = createDefaultDoc(false);
  partialFolderDoc.folders = [{ id: 'f1' }];
  assert.equal(isSnapshotValid({
    appVersion: APP_VERSION,
    schemaVersion: SCHEMA_VERSION,
    savedAt: Date.now(),
    doc: partialFolderDoc,
    iconHints: {},
  }), false, 'folder missing title string must fail snapshot validation');
}));

test('fitToBudget trims oversized iconThumbs as a last resort so snapshot stays within budget', () => withStorage(async () => {
  const doc = createDefaultDoc(false);
  doc.dials = Array.from({ length: 15 }, (_, i) => ({
    id: `t-${i}`,
    title: `T${i}`,
    url: `https://t${i}.example/`,
    folderId: null,
    position: i,
    iconType: 'upload',
    iconThumb: `data:image/png;base64,${'T'.repeat(30_000)}`,
    createdAt: 1,
    updatedAt: 1,
  }));
  const fitted = fitToBudget(doc, SNAPSHOT_MAX_CHARS);
  assert.ok(
    JSON.stringify(fitted.doc).length <= SNAPSHOT_MAX_CHARS,
    `snapshot with oversized iconThumbs must trim to fit budget (${JSON.stringify(fitted.doc).length} > ${SNAPSHOT_MAX_CHARS})`,
  );
  assert.ok(fitted.trimmed > 0);
}));
