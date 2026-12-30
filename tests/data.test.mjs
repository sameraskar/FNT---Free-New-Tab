import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDefaultDoc, DEFAULT_SETTINGS } from '../.test-build/data/defaults.js';
import { DocStore } from '../.test-build/data/store.js';
import { validateDoc, normalizeForCompare } from '../.test-build/data/doc.js';
import {
  addDial,
  addFolder,
  deleteFolder,
  dialsIn,
  moveDial,
  normalizeUrl,
  titleFromUrl,
} from '../.test-build/data/ops.js';

function memoryAdapter() {
  let doc = null;
  const blobs = new Map();
  return {
    async get() { return doc; },
    async set(next) { doc = structuredClone(next); },
    async clear() { doc = null; },
    async getBlob(k) { return blobs.get(k) ?? null; },
    async putBlob(k, v) { blobs.set(k, v); },
    async deleteBlob(k) { blobs.delete(k); },
  };
}

test('default document has exactly the four starter dials and no other data', () => {
  assert.equal(globalThis.chrome, undefined, 'no sibling test file leaked globalThis.chrome');
  const doc = createDefaultDoc();
  assert.equal(doc.schemaVersion, 2);
  assert.equal(doc.dials.length, 4);
  assert.deepEqual(doc.dials.map((d) => d.title), ['Google', 'YouTube', 'Gmail', 'Wikipedia']);
  assert.deepEqual(doc.dials.map((d) => d.url), [
    'https://www.google.com/',
    'https://www.youtube.com/',
    'https://mail.google.com/',
    'https://www.wikipedia.org/',
  ]);
  assert.equal(doc.folders.length, 0);
  assert.equal(doc.todos.length, 0);
  assert.equal(doc.notes.length, 0);
  assert.equal(doc.weatherCities.length, 0);
  assert.equal(doc.settings.searchEngineId, 'google');
  assert.equal(doc.revision, 1);
  assert.ok(doc.deviceId.length >= 16);
  assert.ok(DEFAULT_SETTINGS);
});

test('store saves, bumps revision and reloads the same document', async () => {
  const adapter = memoryAdapter();
  const store = new DocStore(adapter, (await adapter.get()) ?? createDefaultDoc());
  const before = store.get().revision;
  await store.save((d) => addDial(d, 'example.org', 'Example'));
  assert.equal(store.get().revision, before + 1);
  assert.equal(store.get().dials.length, 5);

  const reloaded = new DocStore(adapter, (await adapter.get()) ?? createDefaultDoc());
  assert.equal(reloaded.get().dials.length, 5);
  assert.equal(reloaded.get().dials[4].title, 'Example');
  assert.equal(normalizeForCompare(reloaded.get()), normalizeForCompare(store.get()));
});

test('folder membership and reordering survive a round trip', () => {
  const doc = createDefaultDoc();
  const folder = addFolder(doc, 'Work');
  moveDial(doc, doc.dials[0].id, folder.id, null);
  moveDial(doc, doc.dials[1].id, folder.id, doc.dials[0].id);
  assert.equal(dialsIn(doc, folder.id).length, 2);
  assert.equal(dialsIn(doc, folder.id)[0].title, 'YouTube');
  assert.equal(dialsIn(doc, null).length, 2);

  const checked = validateDoc(JSON.parse(JSON.stringify(doc)));
  assert.equal(checked.ok, true);
  assert.equal(dialsIn(checked.doc, folder.id).length, 2);

  deleteFolder(doc, folder.id, true);
  assert.equal(doc.folders.length, 0);
  assert.equal(dialsIn(doc, null).length, 4);
  assert.equal(validateDoc(doc).ok, true);
});

test('URL normalisation rejects junk and keeps http(s)', () => {
  assert.equal(normalizeUrl('example.com'), 'https://example.com/');
  assert.equal(normalizeUrl('  https://a.example/path '), 'https://a.example/path');
  assert.equal(normalizeUrl('javascript:alert(1)'), null);
  assert.equal(normalizeUrl('not a url'), null);
  assert.equal(normalizeUrl('http://localhost:3000'), 'http://localhost:3000/');
  assert.equal(titleFromUrl('https://www.youtube.com/'), 'Youtube');
});

test('sidebar mode defaults to auto and round-trips through the document', async () => {
  assert.equal(DEFAULT_SETTINGS.sidebarMode, 'auto', 'new installs start in auto-hide');
  assert.equal(createDefaultDoc().settings.sidebarMode, 'auto');

  const legacy = JSON.parse(JSON.stringify(createDefaultDoc()));
  delete legacy.settings.sidebarMode;
  const migrated = validateDoc(legacy);
  assert.equal(migrated.ok, true);
  assert.equal(migrated.doc.settings.sidebarMode, 'auto', 'profiles saved before the setting existed get auto-hide');

  for (const mode of ['always', 'hidden', 'auto']) {
    const adapter = memoryAdapter();
    const store = new DocStore(adapter, (await adapter.get()) ?? createDefaultDoc());
    await store.save((d) => { d.settings.sidebarMode = mode; });
    const reloaded = new DocStore(adapter, (await adapter.get()) ?? createDefaultDoc());
    assert.equal(reloaded.get().settings.sidebarMode, mode);
  }

  const bogus = JSON.parse(JSON.stringify(createDefaultDoc()));
  bogus.settings.sidebarMode = 'sometimes';
  assert.equal(validateDoc(bogus).doc.settings.sidebarMode, 'auto', 'unknown values fall back to auto');
});

test('validation refuses the wrong schema version and keeps folder refs sane', () => {
  const bad = createDefaultDoc();
  bad.schemaVersion = 3;
  assert.equal(validateDoc(bad).ok, false);
  assert.match(validateDoc(bad).error, /schema/i);

  const doc = createDefaultDoc();
  const payload = JSON.parse(JSON.stringify(doc));
  payload.dials[0].folderId = 'missing-folder';
  const checked = validateDoc(payload);
  assert.equal(checked.ok, true);
  assert.equal(checked.doc.dials[0].folderId, null);
});
