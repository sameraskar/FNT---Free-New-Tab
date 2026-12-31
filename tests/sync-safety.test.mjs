import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

function installDom(html = '<!doctype html><html><body></body></html>') {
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

function makeMockChromeStorage(opts = {}) {
  const localData = new Map();
  const sessionData = new Map();
  const listeners = new Set();
  const notify = (changes, area) => {
    for (const fn of [...listeners]) fn(changes, area);
  };
  const makeArea = (map, area) => ({
    async get(key) {
      if (key === null || key === undefined) return Object.fromEntries(map);
      if (Array.isArray(key)) {
        const out = {};
        for (const k of key) if (map.has(k)) out[k] = structuredClone(map.get(k));
        return out;
      }
      return map.has(key) ? { [key]: structuredClone(map.get(key)) } : {};
    },
    async set(obj) {
      const changes = {};
      for (const [k, v] of Object.entries(obj)) {
        const oldValue = map.has(k) ? structuredClone(map.get(k)) : undefined;
        map.set(k, structuredClone(v));
        changes[k] = { oldValue, newValue: structuredClone(v) };
      }
      notify(changes, area);
    },
    async remove(key) {
      const list = Array.isArray(key) ? key : [key];
      const changes = {};
      for (const k of list) {
        if (!map.has(k)) continue;
        const oldValue = structuredClone(map.get(k));
        map.delete(k);
        changes[k] = { oldValue };
      }
      if (Object.keys(changes).length) notify(changes, area);
    },
  });
  const storage = {
    local: makeArea(localData, 'local'),
    onChanged: {
      addListener(fn) { listeners.add(fn); },
      removeListener(fn) { listeners.delete(fn); },
    },
  };
  if (opts.withSession) {
    storage.session = makeArea(sessionData, 'session');
  }
  return { storage, localData, sessionData, listeners };
}

function makeMockBookmarksApi(initialBarLinks, opts = {}) {
  let nextId = 100;
  let createCalls = 0;
  const barChildren = initialBarLinks.map((l, idx) => ({
    id: String(10 + idx),
    parentId: '1',
    title: l.title,
    url: l.url,
    index: idx,
  }));
  return {
    barChildren,
    getCreateCalls: () => createCalls,
    async getTree() {
      return [{
        id: '0',
        title: '',
        children: [
          { id: '1', parentId: '0', title: 'Bookmarks Bar', children: structuredClone(barChildren) },
          { id: '2', parentId: '0', title: 'Other Bookmarks', children: [] },
        ],
      }];
    },
    async create(node) {
      createCalls += 1;
      if (opts.failOnCreateCall && createCalls === opts.failOnCreateCall) {
        throw new Error('Simulated bookmark create failure');
      }
      const created = {
        id: String(++nextId),
        parentId: node.parentId ?? '1',
        title: node.title ?? '',
        ...(node.url ? { url: node.url } : {}),
        index: node.index ?? barChildren.length,
      };
      barChildren.push(created);
      return structuredClone(created);
    },
    async update(id, changes) {
      const item = barChildren.find((c) => c.id === id);
      if (item) Object.assign(item, changes);
      return structuredClone(item);
    },
    async move(id, dest) {
      const idx = barChildren.findIndex((c) => c.id === id);
      if (idx >= 0) {
        const [m] = barChildren.splice(idx, 1);
        barChildren.splice(dest.index ?? barChildren.length, 0, m);
        return structuredClone(m);
      }
      return { id };
    },
    async remove(id) {
      const idx = barChildren.findIndex((c) => c.id === id);
      if (idx >= 0) barChildren.splice(idx, 1);
    },
    async removeTree(id) {
      const idx = barChildren.findIndex((c) => c.id === id);
      if (idx >= 0) barChildren.splice(idx, 1);
    },
  };
}

test('passphrase change fails closed on WebDAV GET error and File read error without wiping remote bookmarks', async () => {
  const { createDefaultDoc } = await import('../.test-build/data/defaults.js');
  const { deriveMasterKey } = await import('../.test-build/sync/crypto.js');
  const { createSyncCoordinator } = await import('../.test-build/sync/coordinator.js');
  const { createEmptySyncState } = await import('../.test-build/sync/types.js');
  const { extractRemoteBookmarks } = await import('../.test-build/sync/engine.js');

  const oldKey = await deriveMasterKey('fail-closed-old-passphrase-1', undefined, 600_000);
  const newKey = await deriveMasterKey('fail-closed-new-passphrase-2', undefined, 600_000);

  let remoteText = '';
  let failGet = false;
  let putCallsAfterFail = 0;
  const fetchImpl = async (_url, init) => {
    const method = init?.method ?? 'GET';
    if (method === 'GET') {
      if (failGet) return new Response('Service Unavailable', { status: 503 });
      return remoteText ? new Response(remoteText, { status: 200, headers: { etag: '"e1"' } }) : new Response('', { status: 404 });
    }
    if (failGet) putCallsAfterFail += 1;
    remoteText = String(init.body ?? '');
    return new Response(null, { status: 204, headers: { etag: '"e2"' } });
  };
  const cfg = { url: 'https://dav.example.com/sync.json', username: 'u', appPassword: 'p' };

  // Browser A writes envelope with bookmarks.
  let docA = createDefaultDoc();
  let stateA = { ...createEmptySyncState(), webdavEnabled: true, primaryRoute: 'webdav', bookmarksEnabled: true };
  let bmMapA = { entries: {}, tombstones: [], orderKeys: {} };
  const bmA = makeMockBookmarksApi([{ title: 'Remote BM', url: 'https://keep-me.example/' }]);
  const coordA = createSyncCoordinator({
    getDoc: () => docA,
    replaceDoc: async (d) => { docA = d; return true; },
    loadState: async () => structuredClone(stateA),
    saveState: async (s) => { stateA = structuredClone(s); },
    getWebDavConfig: async () => cfg,
    fetchImpl,
    getBookmarksApi: () => bmA,
    loadBookmarksMap: async () => structuredClone(bmMapA),
    saveBookmarksMap: async (m) => { bmMapA = structuredClone(m); },
  });
  assert.equal((await coordA.runWebDavSync(oldKey)).ok, true);

  // Browser B has bookmarksEnabled=false, syncs up to date, then restarts (fresh coordinator).
  let docB = structuredClone(docA);
  let stateB = { ...createEmptySyncState(), webdavEnabled: true, primaryRoute: 'webdav', bookmarksEnabled: false };
  const coordB1 = createSyncCoordinator({
    getDoc: () => docB,
    replaceDoc: async (d) => { docB = d; return true; },
    loadState: async () => structuredClone(stateB),
    saveState: async (s) => { stateB = structuredClone(s); },
    getWebDavConfig: async () => cfg,
    fetchImpl,
  });
  assert.equal((await coordB1.runWebDavSync(oldKey)).ok, true);

  // Fresh coordinator after restart; GET fails transiently with 503 during passphrase change.
  const coordB2 = createSyncCoordinator({
    getDoc: () => docB,
    replaceDoc: async (d) => { docB = d; return true; },
    loadState: async () => structuredClone(stateB),
    saveState: async (s) => { stateB = structuredClone(s); },
    getWebDavConfig: async () => cfg,
    fetchImpl,
  });
  failGet = true;
  const reencDav = await coordB2.reencryptActiveTarget(newKey, { previousKey: oldKey });
  assert.equal(reencDav.ok, false, 'WebDAV passphrase change must fail closed when GET fails');
  assert.equal(putCallsAfterFail, 0, 'WebDAV PUT must not run after failed GET');

  failGet = false;
  const stillThere = await extractRemoteBookmarks(remoteText, oldKey);
  assert.ok(stillThere?.items.some((i) => i.url === 'https://keep-me.example/'), 'remote bookmarks remain intact under old key');

  // File primary: read error must also fail closed without writing.
  let fileWrites = 0;
  let stateFile = { ...createEmptySyncState(), fileEnabled: true, primaryRoute: 'file', lastGeneration: 1, lastEnvelopeHash: 'abc' };
  const brokenHandle = {
    async queryPermission() { return 'granted'; },
    async requestPermission() { return 'granted'; },
    async getFile() { throw new Error('disk unreadable'); },
    async createWritable() {
      fileWrites += 1;
      return { async write() {}, async close() {} };
    },
  };
  const coordFile = createSyncCoordinator({
    getDoc: () => docB,
    replaceDoc: async (d) => { docB = d; return true; },
    getHandle: async () => brokenHandle,
    loadState: async () => structuredClone(stateFile),
    saveState: async (s) => { stateFile = structuredClone(s); },
  });
  const reencFile = await coordFile.reencryptActiveTarget(newKey, { previousKey: oldKey });
  assert.equal(reencFile.ok, false, 'File passphrase change must fail closed when reading file fails');
  assert.equal(fileWrites, 0, 'File write must not occur when read failed');
});

test('bookmark Replace Undo restores local bookmarks with concurrent doc change, dirty doc, correct undo kind, error propagation, and route pause', async () => {
  const { createDefaultDoc } = await import('../.test-build/data/defaults.js');
  const { deriveMasterKey, decryptSyncEnvelope } = await import('../.test-build/sync/crypto.js');
  const { createSyncCoordinator } = await import('../.test-build/sync/coordinator.js');
  const { createEmptySyncState } = await import('../.test-build/sync/types.js');

  const key = await deriveMasterKey('bm-undo-all-paths-passphrase', undefined, 600_000);
  let remoteText = '';
  const fetchImpl = async (_url, init) => {
    if ((init?.method ?? 'GET') === 'GET') {
      return remoteText ? new Response(remoteText, { status: 200, headers: { etag: '"e1"' } }) : new Response('', { status: 404 });
    }
    remoteText = String(init.body ?? '');
    return new Response(null, { status: 204, headers: { etag: '"e2"' } });
  };
  const cfg = { url: 'https://dav.example.com/sync.json', username: 'u', appPassword: 'p' };

  // Device A syncs initial doc (gen 1) without bookmarks.
  let docA = createDefaultDoc();
  let stateA = { ...createEmptySyncState(), webdavEnabled: true, primaryRoute: 'webdav', bookmarksEnabled: false };
  const coordA = createSyncCoordinator({
    getDoc: () => docA,
    replaceDoc: async (d) => { docA = d; return true; },
    loadState: async () => structuredClone(stateA),
    saveState: async (s) => { stateA = structuredClone(s); },
    getWebDavConfig: async () => cfg,
    fetchImpl,
  });
  await coordA.runWebDavSync(key);

  // Device B syncs up to gen 1.
  let docB = structuredClone(docA);
  let stateB = { ...createEmptySyncState(), webdavEnabled: true, primaryRoute: 'webdav', bookmarksEnabled: false };
  const coordBInit = createSyncCoordinator({
    getDoc: () => docB,
    replaceDoc: async (d) => { docB = d; return true; },
    loadState: async () => structuredClone(stateB),
    saveState: async (s) => { stateB = structuredClone(s); },
    getWebDavConfig: async () => cfg,
    fetchImpl,
  });
  await coordBInit.runWebDavSync(key);

  // Device A now enables bookmarks and ALSO edits a dial (gen 2).
  docA.dials.push({ id: 'a-new', title: 'From A', url: 'https://from-a.example/', folderId: null, position: 4, iconType: 'letter', color: '#4F8DF7', createdAt: 10, updatedAt: 10 });
  stateA.bookmarksEnabled = true;
  let bmMapA = { entries: {}, tombstones: [], orderKeys: {} };
  const bmA = makeMockBookmarksApi([{ title: 'Remote BM', url: 'https://remote.example/' }]);
  const coordA2 = createSyncCoordinator({
    getDoc: () => docA,
    replaceDoc: async (d) => { docA = d; return true; },
    loadState: async () => structuredClone(stateA),
    saveState: async (s) => { stateA = structuredClone(s); },
    getWebDavConfig: async () => cfg,
    fetchImpl,
    getBookmarksApi: () => bmA,
    loadBookmarksMap: async () => structuredClone(bmMapA),
    saveBookmarksMap: async (m) => { bmMapA = structuredClone(m); },
  });
  await coordA2.runWebDavSync(key);

  // Case 1: Device B enables bookmarks with bookmarksFirstSyncMode='replace' while remote also changed doc (docChanged=true).
  let stateB1 = { ...structuredClone(stateB), bookmarksEnabled: true, bookmarksInitialized: false };
  let docB1 = structuredClone(docB);
  let bmMapB1 = { entries: {}, tombstones: [], orderKeys: {} };
  const bmB1 = makeMockBookmarksApi([{ title: 'Precious Local', url: 'https://precious.example/' }]);
  const undoKinds1 = [];
  const coordB1 = createSyncCoordinator({
    getDoc: () => docB1,
    replaceDoc: async (d) => { docB1 = { ...structuredClone(d), revision: (docB1.revision ?? 1) + 1 }; return true; },
    loadState: async () => structuredClone(stateB1),
    saveState: async (s) => { stateB1 = structuredClone(s); },
    getWebDavConfig: async () => cfg,
    fetchImpl,
    getBookmarksApi: () => bmB1,
    loadBookmarksMap: async () => structuredClone(bmMapB1),
    saveBookmarksMap: async (m) => { bmMapB1 = structuredClone(m); },
    onUndoAvailable: (_pre, _rep, kind) => { undoKinds1.push(kind); },
  });
  const res1 = await coordB1.runWebDavSync(key, { bookmarksFirstSyncMode: 'replace' });
  assert.equal(res1.ok, true);
  assert.deepEqual(bmB1.barChildren.map((c) => c.url), ['https://remote.example/']);
  assert.deepEqual(undoKinds1, ['replace'], 'bookmarks replace must pass replace kind to onUndoAvailable');
  assert.equal(coordB1.lastUndoKind(), 'replace');

  const undo1 = await coordB1.undoLastMerge();
  assert.equal(undo1.ok, true);
  assert.deepEqual(bmB1.barChildren.map((c) => c.url), ['https://precious.example/'], 'Undo must restore local bookmarks even when docChanged was true');
  assert.equal(stateB1.bookmarksEnabled, false, 'Undo of initial bookmarks replace turns bookmarksEnabled off so next sync does not re-merge');

  // Case 2: Device B has dirty local doc AND enables bookmarks with bookmarksFirstSyncMode='replace'.
  let stateB2 = { ...structuredClone(stateB), bookmarksEnabled: true, bookmarksInitialized: false };
  let docB2 = structuredClone(docB);
  docB2.dials.push({ id: 'b-dirty', title: 'Dirty B', url: 'https://dirty-b.example/', folderId: null, position: 4, iconType: 'letter', color: '#4F8DF7', createdAt: 20, updatedAt: 20 });
  let bmMapB2 = { entries: {}, tombstones: [], orderKeys: {} };
  const bmB2 = makeMockBookmarksApi([{ title: 'Local Dirty BM', url: 'https://dirty-bm.example/' }]);
  const remoteBeforeDirty = remoteText;
  const coordB2 = createSyncCoordinator({
    getDoc: () => docB2,
    replaceDoc: async (d) => { docB2 = { ...structuredClone(d), revision: (docB2.revision ?? 1) + 1 }; return true; },
    loadState: async () => structuredClone(stateB2),
    saveState: async (s) => { stateB2 = structuredClone(s); },
    getWebDavConfig: async () => cfg,
    fetchImpl,
    getBookmarksApi: () => bmB2,
    loadBookmarksMap: async () => structuredClone(bmMapB2),
    saveBookmarksMap: async (m) => { bmMapB2 = structuredClone(m); },
  });
  const res2 = await coordB2.runWebDavSync(key, { bookmarksFirstSyncMode: 'replace' });
  assert.equal(res2.ok, true);
  assert.deepEqual(bmB2.barChildren.map((c) => c.url), ['https://remote.example/']);
  const undo2 = await coordB2.undoLastMerge();
  assert.equal(undo2.ok, true);
  assert.deepEqual(bmB2.barChildren.map((c) => c.url), ['https://dirty-bm.example/'], 'Undo must restore local bookmarks when local doc was dirty');
  remoteText = remoteBeforeDirty;

  // Case 3: docChanged=false (bmAdoptOnly) must pass 'replace' to onUndoAvailable and propagate restore error.
  let stateB3 = { ...structuredClone(stateA), bookmarksEnabled: true, bookmarksInitialized: false };
  let docB3 = structuredClone(docA);
  let bmMapB3 = { entries: {}, tombstones: [], orderKeys: {} };
  let failUndoCreate = false;
  const baseBm3 = makeMockBookmarksApi([{ title: 'Keep BM', url: 'https://keep3.example/' }]);
  const bmB3 = {
    ...baseBm3,
    async create(node) {
      if (failUndoCreate) throw new Error('bookmarks write denied');
      return baseBm3.create(node);
    },
  };
  const undoKinds3 = [];
  const coordB3 = createSyncCoordinator({
    getDoc: () => docB3,
    replaceDoc: async (d) => { docB3 = { ...structuredClone(d), revision: (docB3.revision ?? 1) + 1 }; return true; },
    loadState: async () => structuredClone(stateB3),
    saveState: async (s) => { stateB3 = structuredClone(s); },
    getWebDavConfig: async () => cfg,
    fetchImpl,
    getBookmarksApi: () => bmB3,
    loadBookmarksMap: async () => structuredClone(bmMapB3),
    saveBookmarksMap: async (m) => { bmMapB3 = structuredClone(m); },
    onUndoAvailable: (_pre, _rep, kind) => { undoKinds3.push(kind); },
  });
  const res3 = await coordB3.runWebDavSync(key, { bookmarksFirstSyncMode: 'replace' });
  assert.equal(res3.ok, true);
  assert.deepEqual(undoKinds3, ['replace'], 'bmAdoptOnly must pass replace kind to onUndoAvailable');
  failUndoCreate = true;
  const undo3Fail = await coordB3.undoLastMerge();
  assert.equal(undo3Fail.ok, false, 'bookmark restore failure during Undo Replace must propagate as error');

  // Case 4: Full first-sync doc Replace -> Undo Replace pauses the route so next edit does NOT silently merge into remote.
  const decBeforeFresh = await decryptSyncEnvelope(remoteText, { keyMaterial: key });
  assert.equal(decBeforeFresh.ok, true);
  const genBeforeFresh = decBeforeFresh.envelope.generation;
  let docFresh = createDefaultDoc(true);
  let stateFresh = { ...createEmptySyncState(), webdavEnabled: true, primaryRoute: 'webdav' };
  const coordFresh = createSyncCoordinator({
    getDoc: () => docFresh,
    replaceDoc: async (d) => { docFresh = { ...structuredClone(d), updatedAt: new Date().toISOString(), revision: (docFresh.revision ?? 1) + 1 }; return true; },
    loadState: async () => structuredClone(stateFresh),
    saveState: async (s) => { stateFresh = structuredClone(s); },
    getWebDavConfig: async () => cfg,
    fetchImpl,
  });
  const repFresh = await coordFresh.runWebDavSync(key, { firstSyncMode: 'replace' });
  assert.equal(repFresh.ok, true);
  const undoFresh = await coordFresh.undoLastMerge();
  assert.equal(undoFresh.ok, true);
  assert.equal(stateFresh.webdavEnabled, false, 'Undo of first-sync Replace pauses route so subsequent edit never silently merges into remote');
  const nextAuto = await coordFresh.runSyncNow(key);
  assert.equal(nextAuto.ok, false, 'runSyncNow refuses to merge automatically while route is paused after Replace Undo');
  const dec = await decryptSyncEnvelope(remoteText, { keyMaterial: key });
  assert.equal(dec.ok, true);
  assert.equal(dec.envelope.generation, genBeforeFresh, 'remote generation stays untouched after Replace Undo');
});

test('bookmarks-only Replace Undo with concurrent doc merge strips base.bookmarks and leaves remote doc untouched on follow-up sync', async () => {
  const { createDefaultDoc } = await import('../.test-build/data/defaults.js');
  const { addDial } = await import('../.test-build/data/ops.js');
  const { deriveMasterKey } = await import('../.test-build/sync/crypto.js');
  const { createSyncCoordinator } = await import('../.test-build/sync/coordinator.js');
  const { createEmptySyncState } = await import('../.test-build/sync/types.js');

  const key = await deriveMasterKey('bm-only-replace-undo-concurrent-doc!');
  let remoteText = '';
  const fetchImpl = async (_url, init) => {
    const m = (init?.method ?? 'GET').toUpperCase();
    if (m === 'GET') return remoteText ? new Response(remoteText, { status: 200, headers: { etag: '"e1"' } }) : new Response('', { status: 404 });
    remoteText = String(init.body ?? '');
    return new Response(null, { status: 204, headers: { etag: '"e2"' } });
  };
  const cfg = { url: 'https://dav.example.com/sync.json', username: 'u', appPassword: 'p' };

  let docA = createDefaultDoc();
  let stateA = { ...createEmptySyncState(), webdavEnabled: true, primaryRoute: 'webdav', bookmarksEnabled: true };
  let bmMapA = { entries: {}, tombstones: [], orderKeys: {} };
  const bmA = makeMockBookmarksApi([{ title: 'RemoteBM', url: 'https://remote-bm.example/' }]);
  const coordA = createSyncCoordinator({
    getDoc: () => docA,
    replaceDoc: async (d) => { docA = d; return true; },
    loadState: async () => structuredClone(stateA),
    saveState: async (s) => { stateA = structuredClone(s); },
    getWebDavConfig: async () => cfg,
    fetchImpl,
    getBookmarksApi: () => bmA,
    loadBookmarksMap: async () => structuredClone(bmMapA),
    saveBookmarksMap: async (m) => { bmMapA = structuredClone(m); },
  });
  await coordA.runWebDavSync(key);

  let docB = structuredClone(docA);
  let stateB = { ...createEmptySyncState(), webdavEnabled: true, primaryRoute: 'webdav', bookmarksEnabled: false };
  let bmMapB = { entries: {}, tombstones: [], orderKeys: {} };
  const bmB = makeMockBookmarksApi([{ title: 'LocalBM', url: 'https://local-bm.example/' }]);
  const coordB = createSyncCoordinator({
    getDoc: () => docB,
    replaceDoc: async (d) => { docB = { ...structuredClone(d), revision: (docB.revision ?? 1) + 1 }; return true; },
    loadState: async () => structuredClone(stateB),
    saveState: async (s) => { stateB = structuredClone(s); },
    getWebDavConfig: async () => cfg,
    fetchImpl,
    getBookmarksApi: () => bmB,
    loadBookmarksMap: async () => structuredClone(bmMapB),
    saveBookmarksMap: async (m) => { bmMapB = structuredClone(m); },
  });
  await coordB.runWebDavSync(key);

  // Remote A adds a new dial, while local B also edits a dial AND turns on bookmarks in Replace mode.
  addDial(docA, 'https://from-a.example/', 'FromA');
  await coordA.runWebDavSync(key);
  addDial(docB, 'https://from-b.example/', 'FromB');
  stateB.bookmarksEnabled = true;
  stateB.bookmarksInitialized = false;
  const rep = await coordB.runWebDavSync(key, { bookmarksFirstSyncMode: 'replace' });
  assert.equal(rep.ok, true);
  const remoteAfterRep = remoteText;

  const undo = await coordB.undoLastMerge();
  assert.equal(undo.ok, true);
  assert.equal(stateB.bookmarksEnabled, false);
  assert.equal(stateB.base?.bookmarks, undefined, 'disabling bookmarks on Undo clears base.bookmarks');
  assert.deepEqual(bmB.barChildren.map((c) => c.url), ['https://local-bm.example/']);
  // Next sync on B must NOT erase FromA from remote!
  await coordB.runWebDavSync(key);
  await coordA.runWebDavSync(key);
  assert.equal(docA.dials.some((d) => d.title === 'FromA'), true, 'remote dial FromA survives after bookmarks-only Replace Undo');
  assert.equal(remoteAfterRep.length > 0, true);
});

test('mid-sync bookmark apply failure checkpoints created IDs for duplicate-free retry and preserves Undo on initial Replace', async () => {
  const { createDefaultDoc } = await import('../.test-build/data/defaults.js');
  const { deriveMasterKey } = await import('../.test-build/sync/crypto.js');
  const { createSyncCoordinator } = await import('../.test-build/sync/coordinator.js');
  const { createEmptySyncState } = await import('../.test-build/sync/types.js');

  const key = await deriveMasterKey('bm-checkpoint-retry-pass', undefined, 600_000);
  let remoteText = '';
  const fetchImpl = async (_url, init) => {
    if ((init?.method ?? 'GET') === 'GET') {
      return remoteText ? new Response(remoteText, { status: 200, headers: { etag: '"e1"' } }) : new Response('', { status: 404 });
    }
    remoteText = String(init.body ?? '');
    return new Response(null, { status: 204, headers: { etag: '"e2"' } });
  };
  const cfg = { url: 'https://dav.example.com/sync.json', username: 'u', appPassword: 'p' };

  // Device A uploads 3 remote bookmarks.
  let docA = createDefaultDoc();
  let stateA = { ...createEmptySyncState(), webdavEnabled: true, primaryRoute: 'webdav', bookmarksEnabled: true };
  let bmMapA = { entries: {}, tombstones: [], orderKeys: {} };
  const bmA = makeMockBookmarksApi([
    { title: 'One', url: 'https://one.example/' },
    { title: 'Two', url: 'https://two.example/' },
    { title: 'Three', url: 'https://three.example/' },
  ]);
  const coordA = createSyncCoordinator({
    getDoc: () => docA,
    replaceDoc: async (d) => { docA = d; return true; },
    loadState: async () => structuredClone(stateA),
    saveState: async (s) => { stateA = structuredClone(s); },
    getWebDavConfig: async () => cfg,
    fetchImpl,
    getBookmarksApi: () => bmA,
    loadBookmarksMap: async () => structuredClone(bmMapA),
    saveBookmarksMap: async (m) => { bmMapA = structuredClone(m); },
  });
  await coordA.runWebDavSync(key);

  // Device B merges, but 2nd create fails halfway!
  let docB = structuredClone(docA);
  let stateB = { ...createEmptySyncState(), webdavEnabled: true, primaryRoute: 'webdav', bookmarksEnabled: true };
  let bmMapB = { entries: {}, tombstones: [], orderKeys: {} };
  let failSecond = true;
  const innerB = makeMockBookmarksApi([{ title: 'Local Zero', url: 'https://zero.example/' }]);
  let creates = 0;
  const bmB = {
    ...innerB,
    async create(node) {
      creates += 1;
      if (failSecond && creates === 2) throw new Error('Transient bookmark quota');
      return innerB.create(node);
    },
  };
  const coordB = createSyncCoordinator({
    getDoc: () => docB,
    replaceDoc: async (d) => { docB = d; return true; },
    loadState: async () => structuredClone(stateB),
    saveState: async (s) => { stateB = structuredClone(s); },
    getWebDavConfig: async () => cfg,
    fetchImpl,
    getBookmarksApi: () => bmB,
    loadBookmarksMap: async () => structuredClone(bmMapB),
    saveBookmarksMap: async (m) => { bmMapB = structuredClone(m); },
  });
  const firstAttempt = await coordB.runWebDavSync(key);
  assert.equal(firstAttempt.ok, false, 'partial bookmark create failure returns error');
  assert.ok(Object.keys(bmMapB.entries).length >= 1, 'partial checkpoint saved created bookmark ID before failing');

  // Retry succeeds with zero duplicates.
  failSecond = false;
  const retry = await coordB.runWebDavSync(key);
  assert.equal(retry.ok, true);
  const urls = innerB.barChildren.map((c) => c.url).sort();
  assert.deepEqual(urls, [
    'https://one.example/',
    'https://three.example/',
    'https://two.example/',
    'https://zero.example/',
  ], 'retry after partial failure produces zero duplicate bookmarks');

  // Initial Replace failure after Step 1 deletion keeps Undo available to restore local bookmarks.
  let docC = structuredClone(docA);
  let stateC = { ...createEmptySyncState(), webdavEnabled: true, primaryRoute: 'webdav', bookmarksEnabled: true };
  let bmMapC = { entries: {}, tombstones: [], orderKeys: {} };
  let failCreateC = true;
  const innerC = makeMockBookmarksApi([{ title: 'Only Local C', url: 'https://local-c.example/' }]);
  let cCreates = 0;
  const bmC = {
    ...innerC,
    async create(node) {
      cCreates += 1;
      if (failCreateC && cCreates === 2) throw new Error('Replace create failed');
      return innerC.create(node);
    },
  };
  const coordC = createSyncCoordinator({
    getDoc: () => docC,
    replaceDoc: async (d) => { docC = { ...structuredClone(d), revision: (docC.revision ?? 1) + 1 }; return true; },
    loadState: async () => structuredClone(stateC),
    saveState: async (s) => { stateC = structuredClone(s); },
    getWebDavConfig: async () => cfg,
    fetchImpl,
    getBookmarksApi: () => bmC,
    loadBookmarksMap: async () => structuredClone(bmMapC),
    saveBookmarksMap: async (m) => { bmMapC = structuredClone(m); },
  });
  const failRep = await coordC.runWebDavSync(key, { bookmarksFirstSyncMode: 'replace' });
  assert.equal(failRep.ok, false);
  assert.equal(coordC.canUndo(), true, 'failed initial bookmark Replace keeps Undo available after deleting local bookmarks');
  failCreateC = false;
  const undoneC = await coordC.undoLastMerge();
  assert.equal(undoneC.ok, true);
  assert.deepEqual(innerC.barChildren.map((c) => c.url), ['https://local-c.example/'], 'Undo restores local bookmarks after failed initial Replace');
});

test('trailing newline in sync envelope uses trimmed hash consistently without false divergence or write loop', async () => {
  const { createDefaultDoc } = await import('../.test-build/data/defaults.js');
  const { deriveMasterKey } = await import('../.test-build/sync/crypto.js');
  const { packSyncEnvelope } = await import('../.test-build/sync/engine.js');
  const { inspectSyncFileText } = await import('../.test-build/sync/file-route.js');
  const { createSyncCoordinator } = await import('../.test-build/sync/coordinator.js');
  const { createEmptySyncState } = await import('../.test-build/sync/types.js');

  const key = await deriveMasterKey('trimmed-hash-consistency-pass', undefined, 600_000);
  const remoteDoc = createDefaultDoc();
  const packed = await packSyncEnvelope(remoteDoc, createEmptySyncState(), key, { dials: {}, folders: {}, todos: {} });
  let remoteText = `${packed.envelopeText}\r\n`;
  let putCount = 0;
  const fetchImpl = async (_url, init) => {
    if ((init?.method ?? 'GET') === 'GET') {
      return new Response(remoteText, { status: 200, headers: { etag: '"e1"' } });
    }
    putCount += 1;
    remoteText = String(init.body ?? '');
    return new Response(null, { status: 204, headers: { etag: '"e2"' } });
  };
  const cfg = { url: 'https://dav.example.com/sync.json', username: 'u', appPassword: 'p' };

  let localDoc = structuredClone(remoteDoc);
  let state = { ...createEmptySyncState(), webdavEnabled: true, primaryRoute: 'webdav' };
  const coord = createSyncCoordinator({
    getDoc: () => localDoc,
    replaceDoc: async (d) => { localDoc = d; return true; },
    loadState: async () => structuredClone(state),
    saveState: async (s) => { state = structuredClone(s); },
    getWebDavConfig: async () => cfg,
    fetchImpl,
  });

  const first = await coord.runWebDavSync(key, { firstSyncMode: 'replace' });
  assert.equal(first.ok, true);
  assert.equal(putCount, 0);

  const check = await inspectSyncFileText(remoteText, state.lastGeneration, state.lastEnvelopeHash);
  assert.equal(check.kind, 'valid-envelope');
  assert.equal(Boolean(check.divergedSameGeneration), false, 'trailing newline must not trigger divergedSameGeneration');
  assert.equal(check.hash, state.lastEnvelopeHash);

  const second = await coord.runWebDavSync(key);
  assert.equal(second.ok, true);
  assert.equal(second.message, 'Already up to date.');
  assert.equal(putCount, 0, 'second sync with trailing newline must not write a new generation');

  // Firefox manual import also keeps lastEnvelopeHash identical to base.envelopeHash.
  let manualDoc = structuredClone(remoteDoc);
  let manualState = createEmptySyncState();
  const manualCoord = createSyncCoordinator({
    getDoc: () => manualDoc,
    replaceDoc: async (d) => { manualDoc = d; return true; },
    loadState: async () => structuredClone(manualState),
    saveState: async (s) => { manualState = structuredClone(s); },
  });
  const imported = await manualCoord.importManualEnvelope(remoteText, key, { firstSyncMode: 'replace' });
  assert.equal(imported.ok, true);
  assert.equal(manualState.lastEnvelopeHash, manualState.base?.envelopeHash);
});

test('enabling a secondary mirror with a different passphrase never overwrites the primary route key', async () => {
  const env = installDom();
  const prevChrome = globalThis.chrome;
  const prevFetch = globalThis.fetch;
  const { storage } = makeMockChromeStorage({ withSession: true });
  globalThis.chrome = {
    runtime: { id: 'test-ext' },
    storage,
    permissions: {
      async request() { return true; },
      async contains() { return true; },
    },
  };
  try {
    const { createDefaultDoc } = await import('../.test-build/data/defaults.js');
    const { deriveMasterKey } = await import('../.test-build/sync/crypto.js');
    const { packSyncEnvelope } = await import('../.test-build/sync/engine.js');
    const { createEmptySyncState } = await import('../.test-build/sync/types.js');
    const {
      saveSyncState,
      loadSyncState,
      persistSyncKeyPreference,
      loadRememberedSyncKey,
      resetInMemorySessionKey,
    } = await import('../.test-build/sync/state.js');
    const { buildSyncSection } = await import('../.test-build/ui/sync-settings.js');

    resetInMemorySessionKey();
    const key1 = await deriveMasterKey('primary-vault-passphrase-111', undefined, 600_000);
    const key2 = await deriveMasterKey('different-vault-passphrase-222', undefined, 600_000);
    const doc = createDefaultDoc();
    const foreignEnv = await packSyncEnvelope(doc, createEmptySyncState(), key2, { dials: {}, folders: {}, todos: {} });

    await persistSyncKeyPreference(key1, true);
    await saveSyncState({
      ...createEmptySyncState(),
      fileEnabled: true,
      webdavEnabled: false,
      primaryRoute: 'file',
      lastGeneration: 2,
      lastVaultSalt: key1.vaultSalt,
      lastKdfIterations: key1.iterations,
      rememberKey: true,
    });

    globalThis.fetch = async (_url, init) => {
      if ((init?.method ?? 'GET') === 'GET') {
        return new Response(foreignEnv.envelopeText, { status: 200, headers: { etag: '"f1"' } });
      }
      return new Response(null, { status: 204 });
    };

    const section = buildSyncSection({
      getDoc: () => doc,
      replaceDoc: async () => true,
      rerenderAll: () => {},
    });
    env.dom.window.document.body.append(section);
    await new Promise((r) => setTimeout(r, 40));

    const urlInput = section.querySelector('input[aria-label="WebDAV file URL"]');
    const userInput = section.querySelector('input[aria-label="WebDAV username"]');
    const passInput = section.querySelector('input[aria-label="WebDAV app password"]');
    const enableBtn = [...section.querySelectorAll('button')].find((b) => /Enable WebDAV|Save & sync WebDAV/.test(b.textContent ?? ''));
    assert.ok(urlInput && userInput && passInput && enableBtn);

    urlInput.value = 'https://dav.example.com/foreign-sync.json';
    urlInput.dispatchEvent(new env.dom.window.Event('input', { bubbles: true }));
    userInput.value = 'alice';
    userInput.dispatchEvent(new env.dom.window.Event('input', { bubbles: true }));
    passInput.value = 'app-secret-123';
    passInput.dispatchEvent(new env.dom.window.Event('input', { bubbles: true }));
    enableBtn.click();
    await new Promise((r) => setTimeout(r, 60));

    const savedKey = await loadRememberedSyncKey();
    const savedState = await loadSyncState();
    assert.equal(savedKey?.vaultSalt, key1.vaultSalt, 'primary key must never be overwritten by secondary route');
    assert.equal(savedState.lastVaultSalt, key1.vaultSalt, 'primary vaultSalt in state must remain unchanged');
    assert.equal(savedState.webdavEnabled, false, 'mismatched secondary WebDAV must not be enabled');
    const alert = section.querySelector('[data-route="webdav"] [role="alert"]');
    assert.match(alert?.textContent ?? '', /different passphrase|same sync/i);
  } finally {
    globalThis.chrome = prevChrome;
    globalThis.fetch = prevFetch;
    env.restore();
  }
});

test('Firefox bookmark separators are skipped on read and never deleted or updated on apply', async () => {
  const { readLocalBookmarks, applyBookmarksToBrowser } = await import('../.test-build/sync/bookmarks.js');
  const touched = [];
  const tree = [{
    id: 'root________',
    title: '',
    children: [{
      id: 'toolbar_____',
      parentId: 'root________',
      title: 'Bookmarks Toolbar',
      children: [
        { id: 'b1', parentId: 'toolbar_____', type: 'bookmark', title: 'Site A', url: 'https://a.example/', index: 0 },
        { id: 'sep1', parentId: 'toolbar_____', type: 'separator', title: '', index: 1 },
        { id: 'b2', parentId: 'toolbar_____', type: 'bookmark', title: 'Site B', url: 'https://b.example/', index: 2 },
      ],
    }],
  }];
  const api = {
    async getTree() { return structuredClone(tree); },
    async create(n) { touched.push(['create', n]); return { id: 'new1', ...n }; },
    async update(id, c) { touched.push(['update', id, c]); if (id === 'sep1') throw new Error('cannot update separator'); return { id, ...c }; },
    async move(id, d) { touched.push(['move', id, d]); return { id, ...d }; },
    async remove(id) { touched.push(['remove', id]); },
    async removeTree(id) { touched.push(['removeTree', id]); if (id === 'sep1') throw new Error('not a folder'); },
  };

  const snap = await readLocalBookmarks(api, { entries: {}, tombstones: [], orderKeys: {} }, 1000);
  assert.equal(snap.payload.items.length, 2, 'separator must not be read as a folder');
  assert.equal(snap.payload.items.some((i) => i.kind === 'folder'), false);

  // Even if a stale map previously recorded sep1, applyBookmarksToBrowser must never call removeTree/update on it.
  const staleMap = {
    entries: {
      'bmf-sep': { syncedId: 'bmf-sep', browserId: 'sep1', kind: 'folder', parentId: 'toolbar', title: '', position: 1, updatedAt: 500 },
    },
    tombstones: [],
    orderKeys: {},
  };
  await applyBookmarksToBrowser(api, snap.payload, staleMap, snap.browserIdBySyncedId, 'replace');
  assert.equal(touched.some((t) => t[1] === 'sep1'), false, 'separator must never be deleted, updated, or moved');
});

test('extra Chromium top-level roots such as Managed Bookmarks are never mapped to canonical menu', async () => {
  const { readLocalBookmarks } = await import('../.test-build/sync/bookmarks.js');
  const api = {
    async getTree() {
      return [{
        id: '0',
        title: '',
        children: [
          { id: '1', parentId: '0', title: 'Bookmarks Bar', children: [{ id: '10', parentId: '1', title: 'Bar Link', url: 'https://bar.example/', index: 0 }] },
          { id: '2', parentId: '0', title: 'Other Bookmarks', children: [] },
          { id: '3', parentId: '0', title: 'Mobile Bookmarks', children: [] },
          {
            id: '4',
            parentId: '0',
            title: 'Managed bookmarks',
            folderType: 'managed',
            children: [{ id: '40', parentId: '4', title: 'Corp Intranet', url: 'https://corp.example/', index: 0 }],
          },
          {
            id: '5',
            parentId: '0',
            title: 'Trash',
            children: [{ id: '50', parentId: '5', title: 'Trashed', url: 'https://trashed.example/', index: 0 }],
          },
        ],
      }];
    },
  };
  const snap = await readLocalBookmarks(api, { entries: {}, tombstones: [], orderKeys: {} }, 1000);
  assert.deepEqual(snap.payload.items.map((i) => i.url), ['https://bar.example/'], 'managed and unknown extra roots must be ignored');
  assert.equal(snap.payload.items.some((i) => i.parentId === 'menu'), false, 'extra Chromium roots must never be hijacked as menu');
});

test('passphrase change fails closed when WebDAV returns 404 or file is empty while lastEnvelopeHash is set', async () => {
  const { createDefaultDoc } = await import('../.test-build/data/defaults.js');
  const { deriveMasterKey } = await import('../.test-build/sync/crypto.js');
  const { createSyncCoordinator } = await import('../.test-build/sync/coordinator.js');
  const { createEmptySyncState } = await import('../.test-build/sync/types.js');

  const oldKey = await deriveMasterKey('reencrypt-404-old-passphrase!');
  const newKey = await deriveMasterKey('reencrypt-404-new-passphrase!');

  let putCalls = 0;
  let stateDav = {
    ...createEmptySyncState(),
    webdavEnabled: true,
    primaryRoute: 'webdav',
    bookmarksEnabled: false,
    lastGeneration: 2,
    lastEnvelopeHash: 'b'.repeat(64),
  };
  const coordDav = createSyncCoordinator({
    getDoc: () => createDefaultDoc(false),
    replaceDoc: async () => true,
    loadState: async () => structuredClone(stateDav),
    saveState: async (s) => { stateDav = structuredClone(s); },
    getWebDavConfig: async () => ({ url: 'https://dav.example.com/sync.json', username: 'u', appPassword: 'p' }),
    fetchImpl: async (_url, init) => {
      if ((init?.method ?? 'GET') === 'GET') return new Response('', { status: 404 });
      putCalls += 1;
      return new Response(null, { status: 204 });
    },
  });
  const resDav = await coordDav.reencryptActiveTarget(newKey, { previousKey: oldKey });
  assert.equal(resDav.ok, false, 'WebDAV 404 with existing lastEnvelopeHash must fail closed');
  assert.equal(putCalls, 0, 'WebDAV PUT must not run on missing remote envelope');

  let fileWrites = 0;
  let stateFile = {
    ...createEmptySyncState(),
    fileEnabled: true,
    primaryRoute: 'file',
    bookmarksEnabled: false,
    lastGeneration: 2,
    lastEnvelopeHash: 'c'.repeat(64),
  };
  const coordFile = createSyncCoordinator({
    getDoc: () => createDefaultDoc(false),
    replaceDoc: async () => true,
    getHandle: async () => ({
      name: 'sync.json',
      async queryPermission() { return 'granted'; },
      async requestPermission() { return 'granted'; },
      async getFile() { return new File([''], 'sync.json', { type: 'application/json' }); },
      async createWritable() {
        return { async write() {}, async close() { fileWrites += 1; } };
      },
    }),
    loadState: async () => structuredClone(stateFile),
    saveState: async (s) => { stateFile = structuredClone(s); },
  });
  const resFile = await coordFile.reencryptActiveTarget(newKey, { previousKey: oldKey });
  assert.equal(resFile.ok, false, 'empty file with existing lastEnvelopeHash must fail closed');
  assert.equal(fileWrites, 0, 'file write must not run on empty remote envelope');
});

test('first-sync Replace Undo pauses route even when doc matches remote and only bookmarks differ', async () => {
  const { createDefaultDoc } = await import('../.test-build/data/defaults.js');
  const { deriveMasterKey } = await import('../.test-build/sync/crypto.js');
  const { createSyncCoordinator } = await import('../.test-build/sync/coordinator.js');
  const { createEmptySyncState } = await import('../.test-build/sync/types.js');
  const { packSyncEnvelope } = await import('../.test-build/sync/engine.js');

  const key = await deriveMasterKey('replace-undo-unchanged-doc-key!');
  const sharedDoc = createDefaultDoc(false);
  const remoteBm = {
    items: [{ id: 'bm-r1', parentId: 'toolbar', kind: 'bookmark', title: 'RemoteOnly', url: 'https://remote.example/', position: 0, updatedAt: 2000 }],
    tombstones: [],
    orderKeys: { 'bm-r1': '000010' },
  };
  const packed = await packSyncEnvelope(sharedDoc, createEmptySyncState(), key, undefined, undefined, undefined, remoteBm);
  const bmApi = makeMockBookmarksApi([{ title: 'LocalOnly', url: 'https://local.example/' }]);

  let doc = structuredClone(sharedDoc);
  let state = { ...createEmptySyncState(), webdavEnabled: true, primaryRoute: 'webdav', bookmarksEnabled: true };
  let map = { entries: {}, tombstones: [], orderKeys: {} };
  const coord = createSyncCoordinator({
    getDoc: () => doc,
    replaceDoc: async (d) => { doc = d; return true; },
    getBookmarksApi: () => bmApi,
    loadBookmarksMap: async () => structuredClone(map),
    saveBookmarksMap: async (m) => { map = structuredClone(m); },
    loadState: async () => structuredClone(state),
    saveState: async (s) => { state = structuredClone(s); },
    getWebDavConfig: async () => ({ url: 'https://dav.example.com/sync.json', username: 'u', appPassword: 'p' }),
    fetchImpl: async (_url, init) => {
      if ((init?.method ?? 'GET') === 'GET') return new Response(packed.envelopeText, { status: 200, headers: { etag: '"e1"' } });
      return new Response(null, { status: 204 });
    },
  });

  const syncRes = await coord.runWebDavSync(key, { firstSyncMode: 'replace', bookmarksFirstSyncMode: 'replace' });
  assert.equal(syncRes.ok, true);
  assert.equal(coord.canUndo(), true);
  const undoRes = await coord.undoLastMerge();
  assert.equal(undoRes.ok, true);
  assert.equal(state.webdavEnabled, false, 'Replace Undo must pause newly connected route even when doc matched remote');
  assert.equal(state.lastGeneration, 0, 'Replace Undo must restore lastGeneration to 0');
  assert.equal(state.bookmarksEnabled, false, 'Replace Undo must disable uninitialized bookmarks sync');
});

test('mid-Undo bookmark restore failure pauses route and leaves Undo retryable', async () => {
  const { createDefaultDoc } = await import('../.test-build/data/defaults.js');
  const { deriveMasterKey } = await import('../.test-build/sync/crypto.js');
  const { createSyncCoordinator } = await import('../.test-build/sync/coordinator.js');
  const { createEmptySyncState } = await import('../.test-build/sync/types.js');
  const { packSyncEnvelope } = await import('../.test-build/sync/engine.js');
  const { addDial } = await import('../.test-build/data/ops.js');

  const key = await deriveMasterKey('mid-undo-bm-fail-retry-key!');
  const localDoc = createDefaultDoc(false);
  const remoteDoc = createDefaultDoc(false);
  addDial(remoteDoc, 'https://r.example/', 'R');
  const remoteBm = {
    items: [{ id: 'bm-r1', parentId: 'toolbar', kind: 'bookmark', title: 'RemoteBm', url: 'https://r.example/', position: 0, updatedAt: 2000 }],
    tombstones: [],
    orderKeys: { 'bm-r1': '000010' },
  };
  const packed = await packSyncEnvelope(remoteDoc, createEmptySyncState(), key, undefined, undefined, undefined, remoteBm);
  const rawBm = makeMockBookmarksApi([{ title: 'LocalBm', url: 'https://l.example/' }]);

  let failCreate = false;
  const bmApi = {
    ...rawBm,
    async create(details) {
      if (failCreate) throw new Error('Bookmarks database busy');
      return rawBm.create(details);
    },
  };

  let doc = structuredClone(localDoc);
  let state = { ...createEmptySyncState(), webdavEnabled: true, primaryRoute: 'webdav', bookmarksEnabled: true };
  let map = { entries: {}, tombstones: [], orderKeys: {} };
  const coord = createSyncCoordinator({
    getDoc: () => doc,
    replaceDoc: async (d) => { doc = { ...d, revision: doc.revision + 1 }; return true; },
    getBookmarksApi: () => bmApi,
    loadBookmarksMap: async () => structuredClone(map),
    saveBookmarksMap: async (m) => { map = structuredClone(m); },
    loadState: async () => structuredClone(state),
    saveState: async (s) => { state = structuredClone(s); },
    getWebDavConfig: async () => ({ url: 'https://dav.example.com/sync.json', username: 'u', appPassword: 'p' }),
    fetchImpl: async () => new Response(packed.envelopeText, { status: 200, headers: { etag: '"e1"' } }),
  });

  const syncRes = await coord.runWebDavSync(key, { firstSyncMode: 'replace', bookmarksFirstSyncMode: 'replace' });
  assert.equal(syncRes.ok, true);
  failCreate = true;
  const failedUndo = await coord.undoLastMerge();
  assert.equal(failedUndo.ok, false);
  assert.equal(state.webdavEnabled, false, 'route must be paused immediately even when bookmark restore fails mid-Undo');
  assert.equal(coord.canUndo(), true, 'Undo must remain retryable after mid-Undo bookmark failure');

  failCreate = false;
  const retryUndo = await coord.undoLastMerge();
  assert.equal(retryUndo.ok, true, 'retrying Undo succeeds once bookmarks API recovers');
  assert.equal(state.lastGeneration, 0, 'preState restored after retry');
  assert.ok(rawBm.barChildren.some((b) => b.url === 'https://l.example/'), 'local bookmark restored on retry');
});
