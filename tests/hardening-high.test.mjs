import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

function installDom(html = '<!doctype html><html><body><div id="grid"></div></body></html>') {
  const dom = new JSDOM(html, { url: 'http://localhost/' });
  const keys = [
    'window', 'document', 'HTMLElement', 'Element', 'Node', 'Event',
    'KeyboardEvent', 'MouseEvent', 'PointerEvent', 'CustomEvent',
    'HTMLInputElement', 'HTMLButtonElement', 'HTMLSelectElement', 'getComputedStyle', 'localStorage',
  ];
  const saved = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  for (const k of keys) {
    if (dom.window[k] !== undefined) {
      Object.defineProperty(globalThis, k, { value: dom.window[k], configurable: true, writable: true });
    }
  }
  return {
    dom,
    restore() {
      for (const [k, d] of saved) {
        if (d) Object.defineProperty(globalThis, k, d);
        else delete globalThis[k];
      }
      dom.window.close();
    },
  };
}

test('delete-undo helpers bump updatedAt past synced tombstones so restored items survive merge', async () => {
  const { createDefaultDoc } = await import('../.test-build/data/defaults.js');
  const {
    addFolder, addNote, addTodo,
    captureDialUndo, captureFolderUndo, captureNoteUndo, captureTodoUndo,
    deleteDial, deleteFolder, deleteNote, deleteTodo,
    restoreDialUndo, restoreFolderUndo, restoreNoteUndo, restoreTodoUndo,
  } = await import('../.test-build/data/ops.js');
  const { computeBaseSnapshot, mergeDocuments } = await import('../.test-build/sync/merge.js');

  const baseDoc = createDefaultDoc();
  baseDoc.dials[0].updatedAt = 1000;
  const f = addFolder(baseDoc, 'Work');
  f.updatedAt = 1000;
  baseDoc.dials[1].folderId = f.id;
  baseDoc.dials[1].updatedAt = 1000;
  const t = addTodo(baseDoc, 'Task 1');
  t.updatedAt = 1000;
  const n = addNote(baseDoc);
  n.title = 'Note 1';
  n.updatedAt = 1000;

  const baseSnap = await computeBaseSnapshot(baseDoc, 1, { dials: {}, folders: {}, todos: {} });
  const local = structuredClone(baseDoc);
  const delTs = Date.now() + 5000; // Future relative to old updatedAt=1000, simulates synced tombstone.

  const dSnap = captureDialUndo(local, baseDoc.dials[0].id);
  const fSnap = captureFolderUndo(local, f.id, false);
  const tSnap = captureTodoUndo(local, t.id);
  const nSnap = captureNoteUndo(local, n.id);
  deleteDial(local, baseDoc.dials[0].id, delTs);
  deleteFolder(local, f.id, false, delTs);
  deleteTodo(local, t.id, delTs);
  deleteNote(local, n.id, delTs);

  const remoteWithTombstones = structuredClone(local);

  restoreDialUndo(local, dSnap);
  restoreFolderUndo(local, fSnap);
  restoreTodoUndo(local, tSnap);
  restoreNoteUndo(local, nSnap);

  const merged = await mergeDocuments(local, remoteWithTombstones, baseSnap);
  assert.equal(merged.doc.dials.some((d) => d.id === baseDoc.dials[0].id), true, 'restored dial survives synced tombstone');
  assert.equal(merged.doc.folders.some((x) => x.id === f.id), true, 'restored folder survives synced tombstone');
  assert.equal(merged.doc.dials.some((d) => d.id === baseDoc.dials[1].id), true, 'restored folder child dial survives synced tombstone');
  assert.equal(merged.doc.todos.some((x) => x.id === t.id), true, 'restored todo survives synced tombstone');
  assert.equal(merged.doc.notes.some((x) => x.id === n.id), true, 'restored note survives synced tombstone');
});

test('wallpaper blob install failure recomputes base wallpaperHash so next sync does not destroy remote image wallpaper', async () => {
  const { createDefaultDoc } = await import('../.test-build/data/defaults.js');
  const { deriveMasterKey, decryptSyncEnvelope } = await import('../.test-build/sync/crypto.js');
  const { createSyncCoordinator } = await import('../.test-build/sync/coordinator.js');
  const { createEmptySyncState } = await import('../.test-build/sync/types.js');

  const key = await deriveMasterKey('wp-blob-fail-base-recompute', undefined, 600_000);
  let remoteText = '';
  const fetchImpl = async (_url, init) => {
    if ((init?.method ?? 'GET') === 'GET') {
      return remoteText ? new Response(remoteText, { status: 200, headers: { etag: '"e1"' } }) : new Response('', { status: 404 });
    }
    remoteText = String(init.body ?? '');
    return new Response(null, { status: 204, headers: { etag: '"e2"' } });
  };
  const cfg = { url: 'https://dav.example.com/sync.json', username: 'u', appPassword: 'p' };
  const fakeBlob = new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4])], { type: 'image/jpeg' });

  let docA = createDefaultDoc();
  docA.settings.wallpaper.mode = 'image';
  docA.settings.wallpaper.imageKey = 'wallpaper-1';
  docA.settings.wallpaper.storedKeys = ['wallpaper-1'];
  docA.settings.wallpaper.avgColor = '#223344';
  let stateA = { ...createEmptySyncState(), webdavEnabled: true, primaryRoute: 'webdav' };
  const coordA = createSyncCoordinator({
    getDoc: () => docA, replaceDoc: async (d) => { docA = d; return true; },
    loadState: async () => structuredClone(stateA), saveState: async (s) => { stateA = structuredClone(s); },
    getWebDavConfig: async () => cfg, fetchImpl,
    getBlob: async () => fakeBlob, putBlob: async () => {},
  });
  await coordA.runWebDavSync(key);

  let docB = createDefaultDoc();
  let stateB = { ...createEmptySyncState(), webdavEnabled: true, primaryRoute: 'webdav' };
  const coordB = createSyncCoordinator({
    getDoc: () => docB, replaceDoc: async (d) => { docB = d; return true; },
    loadState: async () => structuredClone(stateB), saveState: async (s) => { stateB = structuredClone(s); },
    getWebDavConfig: async () => cfg, fetchImpl,
    getBlob: async () => null,
    putBlob: async () => { throw new Error('IndexedDB quota exceeded'); },
  });
  const sync1 = await coordB.runWebDavSync(key, { firstSyncMode: 'replace' });
  assert.equal(sync1.ok, true);
  assert.equal(docB.settings.wallpaper.mode, 'preset');

  const sync2 = await coordB.runWebDavSync(key);
  assert.equal(sync2.ok, true);
  const dec = await decryptSyncEnvelope(remoteText, { keyMaterial: key });
  assert.equal(dec.ok, true);
  const remotePayload = JSON.parse(dec.plaintext);
  assert.equal(remotePayload.doc.settings.wallpaper.mode, 'image', 'remote synced image wallpaper must survive local putBlob failure');

  // Adding an unrelated dial on B and syncing must still keep remote image wallpaper intact.
  const { addDial } = await import('../.test-build/data/ops.js');
  addDial(docB, 'https://after-wp-fail.example/', 'AfterWpFail');
  const sync3 = await coordB.runWebDavSync(key);
  assert.equal(sync3.ok, true);
  const dec3 = await decryptSyncEnvelope(remoteText, { keyMaterial: key });
  assert.equal(dec3.ok, true);
  const remotePayload3 = JSON.parse(dec3.plaintext);
  assert.equal(remotePayload3.wallpaperSynced, undefined, 'device B must omit wallpaperSynced after putBlob failed');

  // Device A syncing back must keep its image wallpaper.
  const syncA2 = await coordA.runWebDavSync(key);
  assert.equal(syncA2.ok, true);
  assert.equal(docA.settings.wallpaper.mode, 'image', 'device A keeps image wallpaper after device B dial edit');
  assert.ok(docA.dials.some((d) => d.title === 'AfterWpFail'), 'device B dial edit still synced cleanly');
});

test('first-sync prompt counts local bookmarks and does not default to starter-only Replace when local bookmarks exist', async () => {
  const env = installDom();
  const prevChrome = globalThis.chrome;
  const prevFetch = globalThis.fetch;
  const localData = new Map();
  globalThis.chrome = {
    runtime: { id: 'test-ext' },
    storage: {
      local: {
        async get(k) { return typeof k === 'string' && localData.has(k) ? { [k]: structuredClone(localData.get(k)) } : {}; },
        async set(o) { for (const [k, v] of Object.entries(o)) localData.set(k, structuredClone(v)); },
        async remove(k) { localData.delete(k); },
      },
      session: { async get() { return {}; }, async set() {}, async remove() {} },
      onChanged: { addListener() {}, removeListener() {} },
    },
    permissions: { async request() { return true; }, async contains() { return true; } },
    bookmarks: {
      async getTree() {
        return [{
          id: '0', title: '',
          children: [{
            id: '1', parentId: '0', title: 'Bookmarks Bar',
            children: [
              { id: '10', parentId: '1', title: 'Local One', url: 'https://local1.example/', index: 0 },
              { id: '11', parentId: '1', title: 'Local Two', url: 'https://local2.example/', index: 1 },
            ],
          }],
        }];
      },
    },
  };
  try {
    const { createDefaultDoc } = await import('../.test-build/data/defaults.js');
    const { deriveMasterKey } = await import('../.test-build/sync/crypto.js');
    const { packSyncEnvelope } = await import('../.test-build/sync/engine.js');
    const { createEmptySyncState } = await import('../.test-build/sync/types.js');
    const { saveSyncState, persistSyncKeyPreference, resetInMemorySessionKey } = await import('../.test-build/sync/state.js');
    const { buildSyncSection } = await import('../.test-build/ui/sync-settings.js');

    resetInMemorySessionKey();
    const key = await deriveMasterKey('starter-bm-prompt-passphrase', undefined, 600_000);
    const remoteDoc = createDefaultDoc();
    remoteDoc.dials.push({ id: 'r1', title: 'Remote', url: 'https://remote.example/', folderId: null, position: 4, iconType: 'letter', color: '#4F8DF7', createdAt: 1, updatedAt: 1 });
    const remoteEnv = await packSyncEnvelope(remoteDoc, createEmptySyncState(), key, { dials: {}, folders: {}, todos: {} }, undefined, undefined, {
      items: [{ id: 'rb1', parentId: 'toolbar', kind: 'bookmark', title: 'Remote BM', url: 'https://rbm.example/', position: 0, updatedAt: 1 }],
      tombstones: [],
      orderKeys: {},
    });

    await persistSyncKeyPreference(key, true);
    await saveSyncState({
      ...createEmptySyncState(),
      bookmarksEnabled: true,
      bookmarksInitialized: false,
      lastVaultSalt: key.vaultSalt,
      lastKdfIterations: key.iterations,
    });

    globalThis.fetch = async (_u, init) => {
      if ((init?.method ?? 'GET') === 'GET') return new Response(remoteEnv.envelopeText, { status: 200, headers: { etag: '"e1"' } });
      return new Response(null, { status: 204 });
    };

    const starterDoc = createDefaultDoc(true);
    const section = buildSyncSection({ getDoc: () => starterDoc, replaceDoc: async () => true, rerenderAll: () => {} });
    env.dom.window.document.body.append(section);
    await new Promise((r) => setTimeout(r, 40));

    section.querySelector('input[aria-label="WebDAV file URL"]').value = 'https://dav.example.com/sync.json';
    section.querySelector('input[aria-label="WebDAV file URL"]').dispatchEvent(new env.dom.window.Event('input', { bubbles: true }));
    section.querySelector('input[aria-label="WebDAV username"]').value = 'u';
    section.querySelector('input[aria-label="WebDAV username"]').dispatchEvent(new env.dom.window.Event('input', { bubbles: true }));
    section.querySelector('input[aria-label="WebDAV app password"]').value = 'p';
    section.querySelector('input[aria-label="WebDAV app password"]').dispatchEvent(new env.dom.window.Event('input', { bubbles: true }));
    const enableBtn = [...section.querySelectorAll('button')].find((b) => /Enable WebDAV|Save & sync WebDAV/.test(b.textContent ?? ''));
    enableBtn.click();
    await new Promise((r) => setTimeout(r, 80));

    const dlg = env.dom.window.document.querySelector('.dialog');
    assert.ok(dlg, 'first-sync choice modal opened');
    const mergeRadio = dlg.querySelector('input[type="radio"][value="merge"]');
    assert.equal(mergeRadio?.checked, true, 'default must be Merge when local bookmarks exist, not starter-only Replace');
    assert.match(dlg.textContent ?? '', /2 bookmark/i, 'local bookmark count must be shown in first-sync modal');
    dlg.querySelector('.dialog-close')?.click();
    await new Promise((r) => setTimeout(r, 30));
  } finally {
    globalThis.chrome = prevChrome;
    globalThis.fetch = prevFetch;
    env.restore();
  }
});

test('originPatternFor rejects wildcards/credentials, KDF iterations are capped, and WebDAV blocks non-localhost HTTP and redirects', async () => {
  const { originPatternFor } = await import('../.test-build/platform/index.js');
  const { parseEnvelopeShape, deriveMasterKey } = await import('../.test-build/sync/crypto.js');
  const { webdavGet, webdavPut, saveWebDavConfig } = await import('../.test-build/sync/webdav.js');

  assert.equal(originPatternFor('https://*/dav/sync.json'), null);
  assert.equal(originPatternFor('https://*.example.com/dav/sync.json'), null);
  assert.equal(originPatternFor('https://user:pass@dav.example.com/sync.json'), null);
  assert.equal(originPatternFor('https://dav.example.com:8443/sync.json'), 'https://dav.example.com/*');
  assert.equal(originPatternFor('http://localhost:8080/sync.json'), 'http://localhost/*');

  const hugeIter = parseEnvelopeShape(JSON.stringify({
    kind: 'sync-envelope', formatVersion: 1, cipher: 'AES-256-GCM', generation: 1,
    kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations: 2_000_000_000, vaultSalt: 'AAAA' },
    salt: 'AAAA', iv: 'AAAA', ciphertext: 'AAAA',
  }));
  assert.equal(hugeIter.ok, false, 'unbounded KDF iterations must be rejected');
  await assert.rejects(() => deriveMasterKey('passphrase-1234', undefined, 50_000_000));

  const httpRemote = await webdavGet({ url: 'http://dav.example.com/sync.json', username: 'u', appPassword: 'p' });
  assert.equal(httpRemote.ok, false, 'plain http to non-localhost WebDAV host must be refused');
  await assert.rejects(() => saveWebDavConfig({ url: 'http://dav.example.com/sync.json', username: 'u', appPassword: 'p' }));

  // Localhost http is allowed, and fetch receives redirect: 'error'.
  const seenInits = [];
  const okLocal = await webdavGet(
    { url: 'http://localhost:8080/sync.json', username: 'u', appPassword: 'p' },
    async (_url, init) => { seenInits.push(init); return new Response('', { status: 404 }); },
  );
  assert.equal(okLocal.ok, true);
  assert.equal(seenInits[0]?.redirect, 'error', 'webdavGet must set redirect: error');

  await webdavPut(
    { url: 'https://dav.example.com/sync.json', username: 'u', appPassword: 'p' },
    '{}',
    { fetchImpl: async (_url, init) => { seenInits.push(init); return new Response(null, { status: 204 }); } },
  );
  assert.equal(seenInits[1]?.redirect, 'error', 'webdavPut must set redirect: error');
});

test('saveState quota error inside sync error handlers never rejects unhandled, and reencryptActiveTarget flags wrotePrimary', async () => {
  const { createDefaultDoc } = await import('../.test-build/data/defaults.js');
  const { deriveMasterKey } = await import('../.test-build/sync/crypto.js');
  const { createSyncCoordinator } = await import('../.test-build/sync/coordinator.js');
  const { createEmptySyncState } = await import('../.test-build/sync/types.js');

  const key = await deriveMasterKey('quota-no-unhandled-pass1', undefined, 600_000);
  const newKey = await deriveMasterKey('quota-no-unhandled-pass2', undefined, 600_000);
  let doc = createDefaultDoc();
  const state = { ...createEmptySyncState(), webdavEnabled: true, primaryRoute: 'webdav', lastGeneration: 1 };
  const coord = createSyncCoordinator({
    getDoc: () => doc,
    replaceDoc: async (d) => { doc = d; return true; },
    loadState: async () => structuredClone(state),
    saveState: async () => { throw new Error('Browser storage is full.'); },
    getWebDavConfig: async () => ({ url: 'https://dav.example.com/sync.json', username: 'u', appPassword: 'p' }),
    fetchImpl: async (_u, init) => (init?.method === 'PUT' ? new Response(null, { status: 204 }) : new Response('', { status: 404 })),
  });

  // Must resolve cleanly instead of rejecting unhandled.
  const out = await coord.runWebDavSync(key);
  assert.equal(out.ok, false);

  // reencryptActiveTarget writes primary PUT, then saveState throws: must flag wrotePrimary=true.
  const reenc = await coord.reencryptActiveTarget(newKey, { previousKey: key });
  assert.equal(reenc.ok, false);
  assert.equal(reenc.wrotePrimary, true, 'must signal wrotePrimary so UI never rolls local key back over already-reencrypted remote');
});

test('DocStore cross-tab clear, unreadable pre-read refusal, readBack null conflict, same-ms nonce, optional delete, and blocked listener guard', async () => {
  const { DocStore, SaveConflictError, StorageWriteError, createStorage } = await import('../.test-build/data/store.js');
  const { createDefaultDoc } = await import('../.test-build/data/defaults.js');
  const { validateDoc } = await import('../.test-build/data/doc.js');
  const { recoveryFileText } = await import('../.test-build/data/authoritative.js');

  // 1) Cross-tab removal via storage.onChanged resets open tab and prevents resurrection.
  let extHandler = null;
  let stored = validateDoc(createDefaultDoc()).doc;
  stored.revision = 10;
  const adapter1 = {
    async get() { return stored ? structuredClone(stored) : null; },
    async set(d) { stored = structuredClone(d); },
    async clear() { stored = null; },
    async getBlob() { return null; },
    async putBlob() {},
    async deleteBlob() {},
    onExternalChange(fn) { extHandler = fn; return () => { extHandler = null; }; },
  };
  const store1 = new DocStore(adapter1, structuredClone(stored));
  store1.listenForExternalChanges();
  stored = null;
  extHandler(null);
  assert.equal(store1.get().revision, 1, 'cross-tab clear resets open tab to fresh revision 1');

  // 2) Blocked store ignores external changes.
  store1.blockSaves('blocked');
  const incoming = createDefaultDoc();
  incoming.revision = 99;
  extHandler(incoming);
  assert.equal(store1.get().revision, 1, 'external change ignored while saves are blocked');
  store1.allowSaves();

  // 3) Unreadable pre-read refuses save.
  const unreadableAdapter = {
    async get() { return null; },
    async read() { return { state: 'unreadable', raw: { schemaVersion: 99 }, error: 'Future version' }; },
    async set() { throw new Error('must not write'); },
    async clear() {},
    async getBlob() { return null; },
    async putBlob() {},
    async deleteBlob() {},
  };
  const storeUnreadable = new DocStore(unreadableAdapter, createDefaultDoc());
  await assert.rejects(() => storeUnreadable.save((d) => { d.settings.columns = 5; }), StorageWriteError);

  // 4) readBack === null raises SaveConflictError.
  const vanishingAdapter = {
    async get() { return null; },
    async set() {},
    async clear() {},
    async getBlob() { return null; },
    async putBlob() {},
    async deleteBlob() {},
  };
  const storeVanish = new DocStore(vanishingAdapter, createDefaultDoc());
  await assert.rejects(() => storeVanish.save((d) => { d.settings.columns = 5; }), SaveConflictError);

  // 5) Same-millisecond equal-revision write detected via writeNonce.
  const fixedIso = '2026-12-31T00:00:00.000Z';
  const origToIso = Date.prototype.toISOString;
  Date.prototype.toISOString = () => fixedIso;
  try {
    let otherDoc = null;
    const raceAdapter = {
      async get() { return otherDoc ? structuredClone(otherDoc) : null; },
      async set(d) {
        otherDoc = structuredClone(d);
        otherDoc.writeNonce = 'other-tab-nonce'; // Another tab wrote same revision & same millisecond!
      },
      async clear() {},
      async getBlob() { return null; },
      async putBlob() {},
      async deleteBlob() {},
    };
    const storeRace = new DocStore(raceAdapter, createDefaultDoc());
    await assert.rejects(() => storeRace.save((d) => { d.settings.columns = 7; }), SaveConflictError, 'same-ms equal-revision overwrite must be detected');
  } finally {
    Date.prototype.toISOString = origToIso;
  }

  // 6) delete dial.iconThumb + concurrent rev+1 build must NOT trigger false conflict.
  let thumbDoc = validateDoc(createDefaultDoc()).doc;
  thumbDoc.dials[0].iconData = 'data:image/png;base64,AAAA';
  thumbDoc.dials[0].iconThumb = 'data:image/png;base64,BBBB';
  thumbDoc = validateDoc(thumbDoc).doc;
  let afterSetThumb = false;
  const thumbAdapter = {
    async get() {
      const d = validateDoc(structuredClone(thumbDoc)).doc;
      if (afterSetThumb) {
        afterSetThumb = false;
        d.revision += 1;
        d.notes.push({ id: 'n-x', title: 'Other', body: '', updatedAt: 1 });
        thumbDoc = d;
      }
      return d;
    },
    async set(d) { thumbDoc = validateDoc(structuredClone(d)).doc; afterSetThumb = true; },
    async clear() {},
    async getBlob() { return null; },
    async putBlob() {},
    async deleteBlob() {},
  };
  const storeThumb = new DocStore(thumbAdapter, structuredClone(thumbDoc));
  await assert.doesNotReject(() => storeThumb.save((d) => {
    d.dials[0].iconData = 'data:image/png;base64,CCCC';
    delete d.dials[0].iconThumb;
  }));

  // 7) preserveUnreadable writes 1 copy on first incident, 2 total on second incident.
  const prevChrome = globalThis.chrome;
  const map = new Map();
  globalThis.chrome = {
    storage: {
      local: {
        async get(k) { return k == null ? Object.fromEntries(map) : (map.has(k) ? { [k]: structuredClone(map.get(k)) } : {}); },
        async set(o) { for (const [k, v] of Object.entries(o)) map.set(k, structuredClone(v)); },
        async remove(k) { map.delete(k); },
      },
    },
  };
  try {
    const extAdapter = createStorage();
    await extAdapter.preserveUnreadable({ broken: 1 }, 'err 1');
    assert.equal((await extAdapter.readAllPreserved()).length, 1, 'first incident writes exactly 1 copy');
    await extAdapter.preserveUnreadable({ broken: 2 }, 'err 2');
    assert.equal((await extAdapter.readAllPreserved()).length, 2, 'second distinct incident keeps 2 total copies');
    await extAdapter.savePreMigrationBackup(1, { schemaVersion: 1, dials: [], folders: [] });
    const cleared = await extAdapter.clearPreserved();
    assert.equal(cleared, 3, 'clearPreserved removes recovery copies and pre-migration backup');
    assert.equal(await extAdapter.readPreMigrationBackup(1), null);
  } finally {
    globalThis.chrome = prevChrome;
  }

  // 8) recoveryFileText preserves raw unmodified payload when sanitization stripped fields.
  const rawWithBad = createDefaultDoc();
  rawWithBad.dials.push({
    id: 'dropped-dial', title: 'Local', url: 'file:///C:/secret.txt',
    folderId: null, position: 4, iconType: 'letter', color: '#4F8DF7', createdAt: 1, updatedAt: 1,
  });
  const recText = await recoveryFileText(rawWithBad);
  assert.match(recText, /dropped-dial/, 'recovery download must preserve dropped items verbatim');
});

test('validateDoc bounds, icon-import SSRF/stream/MIME hardening, Netscape scanner, thumbnail cap, and snapshot guards', async () => {
  const { validateDoc } = await import('../.test-build/data/doc.js');
  const { createDefaultDoc } = await import('../.test-build/data/defaults.js');
  const { importDoc, exportDoc } = await import('../.test-build/data/backup.js');
  const { downloadIcon } = await import('../.test-build/data/icon-import.js');
  const { parseNetscapeBookmarks, commitImport } = await import('../.test-build/data/importers.js');
  const { isSnapshotValid, fitToBudget } = await import('../.test-build/data/snapshot.js');
  const { applyThumbs } = await import('../.test-build/data/icon-thumb.js');

  // validateDoc bounds
  const hostile = createDefaultDoc();
  hostile.revision = 1e20;
  hostile.settings.columns = 4.5;
  hostile.settings.rows = 2.5;
  hostile.settings.iconSize = 55.7;
  hostile.settings.spacing = 15.2;
  hostile.settings.wallpaper.blur = 3.6;
  hostile.settings.wallpaper.dim = 12.4;
  hostile.dials[0].id = 'dup';
  hostile.dials[1].id = 'dup';
  hostile.dials[2].id = '';
  hostile.dials[0].iconThumb = 'data:image/png;base64,' + 'A'.repeat(40_000);
  hostile.dials[0].sourceIconUrl = 'https://not valid url';
  hostile.settings.customEngines = [{ id: 'google', name: 'Hijack', urlTemplate: 'https://evil.example/?q=%s', color: '#112233' }];
  const checked = validateDoc(hostile);
  assert.equal(checked.ok, true);
  assert.ok(checked.doc.revision < Number.MAX_SAFE_INTEGER && checked.doc.revision + 1 > checked.doc.revision);
  assert.equal(Number.isInteger(checked.doc.settings.columns), true);
  assert.equal(Number.isInteger(checked.doc.settings.rows), true);
  assert.equal(Number.isInteger(checked.doc.settings.wallpaper.blur), true);
  assert.equal(new Set(checked.doc.dials.map((d) => d.id)).size, checked.doc.dials.length, 'duplicate/empty dial IDs deduplicated');
  assert.equal(checked.doc.dials.every((d) => d.id.length > 0), true);
  assert.equal(checked.doc.dials[0].iconThumb, undefined, 'oversized iconThumb rejected');
  assert.equal(checked.doc.dials[0].sourceIconUrl, undefined, 'malformed sourceIconUrl rejected');
  assert.equal(checked.doc.settings.customEngines.some((e) => e.id === 'google'), false, 'builtin-colliding custom engine rejected');

  // Backup import enforces icon cap on iconData
  const bigBackupDoc = createDefaultDoc();
  bigBackupDoc.dials[0].iconData = 'data:image/png;base64,' + 'A'.repeat(40_000);
  const importedBig = await importDoc(await exportDoc(bigBackupDoc));
  assert.equal(importedBig.ok, true);
  assert.equal(importedBig.doc.dials[0].iconData, undefined, 'oversized iconData dropped on backup import');

  // downloadIcon blocks private/loopback/http, blocks SSRF redirect, rejects malformed MIME, caps chunked stream
  assert.equal((await downloadIcon('http://127.0.0.1/icon.png', { fetchImpl: async () => new Response() })).reason, 'invalid-url');
  assert.equal((await downloadIcon('http://169.254.169.254/latest/meta-data/', { fetchImpl: async () => new Response() })).reason, 'invalid-url');
  assert.equal((await downloadIcon('https://192.168.1.1/icon.png', { fetchImpl: async () => new Response() })).reason, 'invalid-url');
  const ssrfRedir = await downloadIcon('https://public.example/icon.png', {
    fetchImpl: async () => new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/secret' } }),
  });
  assert.equal(ssrfRedir.ok, false, 'redirect to loopback/http must be blocked');
  const badMime = await downloadIcon('https://public.example/icon.png', {
    fetchImpl: async () => new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'content-type': 'image/' } }),
  });
  assert.equal(badMime.ok, false);
  assert.equal(badMime.reason, 'content-type');
  let chunksPulled = 0;
  const bigStream = new ReadableStream({
    pull(ctrl) {
      chunksPulled += 1;
      if (chunksPulled > 50) ctrl.close();
      else ctrl.enqueue(new Uint8Array(64 * 1024));
    },
  });
  const chunked = await downloadIcon('https://public.example/huge.png', {
    maxBytes: 128 * 1024,
    fetchImpl: async () => new Response(bigStream, { status: 200, headers: { 'content-type': 'image/png' } }),
  });
  assert.equal(chunked.ok, false);
  assert.equal(chunked.reason, 'too-large');
  assert.ok(chunksPulled <= 5, 'stream aborted early without buffering all 50 chunks');

  // Netscape HTML scanner: comments, attribute spoofing, > inside attribute, O(N) performance
  const trickyHtml = `<!DOCTYPE NETSCAPE-Bookmark-file-1><DL>
    <!-- <DT><A HREF="https://commented.example/">Commented</A> -->
    <DT><A TITLE="see href='https://spoof.example/'" HREF="https://real.example/">Real</A>
    <DT><A HREF="https://gt.example/?a=1>2">GT Link</A>
  </DL>`;
  const parsedHtml = parseNetscapeBookmarks(trickyHtml);
  assert.equal(parsedHtml.ok, true);
  assert.deepEqual(parsedHtml.dials.map((d) => ({ title: d.title, url: d.url })), [
    { title: 'Real', url: 'https://real.example/' },
    { title: 'GT Link', url: 'https://gt.example/?a=1>2' },
  ]);

  const bigCsv = 'title,url\n' + Array.from({ length: 5000 }, (_, i) => `Site ${i},https://s${i}.example/`).join('\n');
  const t0 = performance.now();
  const parsed5k = (await import('../.test-build/data/importers.js')).parseCsvDials(bigCsv);
  assert.equal(parsed5k.ok, true);
  await commitImport(parsed5k, createDefaultDoc(false), 'replace');
  assert.ok(performance.now() - t0 < 2000, '5000-row commitImport stays linear and fast');

  // applyThumbs verifies matching iconData source when source map is provided
  const tDoc = createDefaultDoc(false);
  tDoc.dials.push({
    id: 'd-race', title: 'Race', url: 'https://race.example/', folderId: null, position: 0,
    iconType: 'upload', iconData: 'data:image/png;base64,NEW_ICON', createdAt: 1, updatedAt: 1,
  });
  const changedThumb = applyThumbs(
    tDoc,
    new Map([['d-race', 'data:image/png;base64,OLD_THUMB']]),
    new Map([['d-race', 'data:image/png;base64,OLD_ICON']]),
  );
  assert.equal(changedThumb, false, 'stale thumbnail must not attach after iconData changed');
  assert.equal(tDoc.dials[0].iconThumb, undefined);

  // isSnapshotValid rejects missing wallpaper & fitToBudget strips notes/todos
  assert.equal(isSnapshotValid({
    appVersion: '__APP_VERSION__', schemaVersion: 2, savedAt: 1,
    doc: { schemaVersion: 2, dials: [], folders: [], settings: {} },
    iconHints: {},
  }), false, 'snapshot without settings.wallpaper must be rejected');

  const noteHeavy = createDefaultDoc();
  noteHeavy.notes = [{ id: 'n1', title: 'Huge', body: 'X'.repeat(400_000), updatedAt: 1 }];
  const { doc: fitted } = fitToBudget(noteHeavy);
  assert.equal(fitted.notes.length, 0, 'fitToBudget strips notes not painted on frame 1');
  assert.ok(JSON.stringify(fitted).length < 50_000);
});

test('validateDoc deduplicates 10,000 duplicate dial IDs in linear time', async () => {
  const { createDefaultDoc } = await import('../.test-build/data/defaults.js');
  const { validateDoc } = await import('../.test-build/data/doc.js');

  const doc = createDefaultDoc(false);
  doc.dials = Array.from({ length: 10_000 }, (_, i) => ({
    id: 'dup',
    title: `D${i}`,
    url: `https://d${i}.example/`,
    folderId: null,
    position: i,
    iconType: 'letter',
    createdAt: 1,
    updatedAt: 1,
  }));

  const started = performance.now();
  const checked = validateDoc(doc);
  const elapsedMs = performance.now() - started;
  assert.equal(checked.ok, true);
  assert.equal(new Set(checked.doc.dials.map((d) => d.id)).size, 10_000);
  assert.ok(elapsedMs < 500, `validateDoc took ${elapsedMs.toFixed(1)} ms for 10,000 duplicate IDs`);
});

test('downloadIcon rejects trailing-dot local hosts, IPv4-mapped IPv6, NAT64, multicast, and broadcast addresses', async () => {
  const { downloadIcon } = await import('../.test-build/data/icon-import.js');
  const blockedUrls = [
    'https://localhost./a.png',
    'https://metadata.google.internal./a.png',
    'https://printer.local./a.png',
    'https://[::ffff:127.0.0.1]/a.png',
    'https://[::ffff:169.254.169.254]/a.png',
    'https://[64:ff9b::127.0.0.1]/a.png',
    'https://224.0.0.1/a.png',
    'https://255.255.255.255/a.png',
    'https://[ff02::1]/a.png',
  ];
  let fetchCalls = 0;
  const fetchImpl = async () => { fetchCalls += 1; return new Response('', { status: 200 }); };
  for (const url of blockedUrls) {
    const res = await downloadIcon(url, fetchImpl);
    assert.equal(res.ok, false, `must reject ${url}`);
    assert.equal(res.reason, 'invalid-url', `expected invalid-url for ${url}`);
  }
  assert.equal(fetchCalls, 0, 'blocked SSRF targets must never be fetched');
});

test('validateTemplate rejects URL credentials, validateDoc clamps extreme future timestamps and deduplicates tombstones, and legacy replace records tombstones', async () => {
  const { validateTemplate } = await import('../.test-build/data/engines.js');
  const { validateDoc } = await import('../.test-build/data/doc.js');
  const { applyLegacyImport } = await import('../.test-build/data/legacy.js');
  const { createDefaultDoc } = await import('../.test-build/data/defaults.js');
  const { applyThumbs } = await import('../.test-build/data/icon-thumb.js');

  assert.equal(validateTemplate('https://user:pass@search.example/?q=%s'), false, 'template with credentials rejected');

  const doc = createDefaultDoc();
  doc.updatedAt = '9999-12-31T23:59:59.999Z';
  doc.dials[0].updatedAt = 1e300;
  doc.tombstones = [
    { id: 'dup-t', kind: 'dial', deletedAt: 1000 },
    { id: 'dup-t', kind: 'dial', deletedAt: 5000 },
  ];
  const checked = validateDoc(doc);
  assert.equal(checked.ok, true);
  const maxAllowed = Date.now() + 86_400_000 * 365 * 51;
  assert.ok(Date.parse(checked.doc.updatedAt) < maxAllowed, 'extreme future doc.updatedAt clamped');
  assert.ok(checked.doc.dials[0].updatedAt < maxAllowed, 'extreme future timestamp clamped');
  assert.equal(checked.doc.tombstones.filter((t) => t.id === 'dup-t').length, 1, 'duplicate tombstones deduplicated');
  assert.equal(checked.doc.tombstones[0].deletedAt, 5000, 'newest duplicate tombstone kept');

  // DocStore.replace must also clamp an extreme future doc.updatedAt instead of persisting it.
  const { DocStore } = await import('../.test-build/data/store.js');
  let storedDoc = createDefaultDoc();
  const store = new DocStore({
    async get() { return structuredClone(storedDoc); },
    async set(next) { storedDoc = structuredClone(next); },
    async clear() {},
    async getBlob() { return null; },
    async putBlob() {},
    async deleteBlob() {},
  }, structuredClone(storedDoc));
  const futureDoc = createDefaultDoc();
  futureDoc.updatedAt = '9999-12-31T23:59:59.999Z';
  await store.replace(futureDoc);
  assert.ok(Date.parse(storedDoc.updatedAt) < Date.now() + 86_400_000 * 365 * 51, 'performReplace clamps extreme future doc.updatedAt');

  // Empty or whitespace-only trimmed names for weatherCities and customEngines are dropped.
  const blankNameDoc = createDefaultDoc();
  blankNameDoc.weatherCities = [
    { id: 'w-blank', name: '   ', latitude: 40, longitude: -70 },
    { id: 'w-ok', name: '  Lisbon  ', latitude: 38.7, longitude: -9.1 },
  ];
  blankNameDoc.settings.customEngines = [
    { id: 'e-blank', name: '   ', urlTemplate: 'https://search.example/?q=%s', color: '#112233' },
    { id: '__proto__', name: 'ProtoEngine', urlTemplate: 'https://proto.example/?q=%s', color: '#112233' },
    { id: 'constructor', name: 'CtorEngine', urlTemplate: 'https://ctor.example/?q=%s', color: '#112233' },
    { id: 'e-ok', name: '  Kagi  ', urlTemplate: 'https://kagi.example/?q=%s', color: '#112233' },
  ];
  const checkedNames = validateDoc(blankNameDoc);
  assert.equal(checkedNames.ok, true);
  assert.deepEqual(checkedNames.doc.weatherCities.map((c) => c.name), ['Lisbon'], 'blank weather city name dropped and valid name trimmed');
  assert.deepEqual(checkedNames.doc.settings.customEngines.map((e) => e.name), ['Kagi'], 'blank and dangerous-id custom engines dropped and valid name trimmed');
  assert.equal(checkedNames.sanitized.enginesDropped, 3, 'blank and dangerous-id custom engines counted as dropped');

  // Benchmarking (198.18.0.0/15), 6to4 (2002::/16), IPv4-compatible (::/96), RFC 8215 NAT64, site-local, and single-label hosts are rejected.
  const { downloadIcon } = await import('../.test-build/data/icon-import.js');
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('must not fetch private host'); };
  try {
    for (const url of [
      'https://198.18.0.1/icon.png',
      'https://198.19.255.254/icon.png',
      'https://[2002:7f00:0001::]/icon.png',
      'https://[::127.0.0.1]/icon.png',
      'https://[64:ff9b:1:1::127.0.0.1]/icon.png',
      'https://[fec0::1]/icon.png',
      'https://metadata/icon.png',
    ]) {
      const res = await downloadIcon(url);
      assert.equal(res.ok, false, `${url} rejected`);
      assert.equal(res.reason, 'invalid-url', `${url} rejected as invalid-url`);
    }
  } finally {
    globalThis.fetch = prevFetch;
  }

  // validateDoc clamps extreme future settings.wallpaper.lastRotatedAt to MAX_FUTURE_MS ceiling.
  const futureRotDoc = createDefaultDoc();
  futureRotDoc.settings.wallpaper.lastRotatedAt = 1e18;
  const checkedRot = validateDoc(futureRotDoc);
  assert.equal(checkedRot.ok, true);
  const clampNow = Date.now();
  assert.ok(checkedRot.doc.settings.wallpaper.lastRotatedAt <= clampNow + 86_400_000, 'extreme future rotation timestamp clamps within one day');
  const { selectRotatedWallpaperKey } = await import('../.test-build/ui/wallpaper.js');
  const rotation = checkedRot.doc.settings.wallpaper;
  rotation.storedKeys = ['one', 'two'];
  rotation.imageKey = 'one';
  rotation.rotateIntervalMinutes = 15;
  assert.equal(selectRotatedWallpaperKey(rotation, clampNow + 2 * 86_400_000), 'two', 'hostile timestamp cannot postpone rotation for years');
  rotation.lastRotatedAt = clampNow + 5 * 60_000;
  assert.equal(selectRotatedWallpaperKey(rotation, clampNow), null, 'a valid near-future timestamp is respected');

  const tDoc = createDefaultDoc();
  tDoc.dials[0].iconData = 'data:image/png;base64,SHORT';
  const attached = applyThumbs(tDoc, new Map([[tDoc.dials[0].id, 'data:image/png;base64,MUCH_LONGER_THUMBNAIL']]));
  assert.equal(attached, false, 'thumbnail larger than iconData must never be attached');

  const base = createDefaultDoc();
  const replaced = applyLegacyImport(
    { dials: [], folders: [], todos: [], notes: [], weatherCities: [], settingsPatch: {}, settingsApplied: [], skipped: [], pages: 0 },
    base,
    'replace',
  );
  assert.equal(
    replaced.doc.tombstones.filter((t) => t.kind === 'dial').length,
    base.dials.length,
    'legacy replace records tombstones for removed dials',
  );
});
