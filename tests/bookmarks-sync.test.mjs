import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDefaultDoc } from '../.test-build/data/defaults.js';
import { addDial } from '../.test-build/data/ops.js';
import { deriveMasterKey, encryptSyncPayload } from '../.test-build/sync/crypto.js';
import { buildSyncPayload, canonicalStringify } from '../.test-build/sync/payload.js';
import { createSyncCoordinator } from '../.test-build/sync/coordinator.js';
import {
  createEmptyBookmarksMap,
  readLocalBookmarks,
  validateSyncBookmarksPayload,
} from '../.test-build/sync/bookmarks.js';
import {
  SYNC_MAX_BOOKMARK_ITEMS,
  createEmptySyncState,
} from '../.test-build/sync/types.js';

const PASSPHRASE = 'bookmarks sync test passphrase!!';
let keyPromise = null;
const getKey = () => (keyPromise ??= deriveMasterKey(PASSPHRASE));

/**
 * In-memory faithful simulator of chrome.bookmarks / browser.bookmarks supporting
 * both Chromium ('0','1','2') and Firefox ('root________','toolbar_____','unfiled_____','menu________') trees.
 */
function makeMockBookmarksApi(kind = 'chromium') {
  let seq = 100;
  let createCalls = 0;
  let updateCalls = 0;
  let moveCalls = 0;
  let removeCalls = 0;
  const nodes = new Map();

  const makeNode = (id, parentId, title, url) => ({
    id,
    parentId,
    title,
    ...(url !== undefined ? { url } : { children: [] }),
    dateAdded: Date.now(),
  });

  const rootId = kind === 'firefox' ? 'root________' : '0';
  const root = makeNode(rootId, undefined, '');
  nodes.set(root.id, root);

  const addRoot = (id, title) => {
    const n = makeNode(id, root.id, title);
    nodes.set(n.id, n);
    root.children.push(n);
    return n;
  };

  let toolbarRoot;
  let otherRoot;
  let menuRoot = null;
  if (kind === 'firefox') {
    toolbarRoot = addRoot('toolbar_____', 'Bookmarks Toolbar');
    menuRoot = addRoot('menu________', 'Bookmarks Menu');
    otherRoot = addRoot('unfiled_____', 'Other Bookmarks');
  } else {
    toolbarRoot = addRoot('1', 'Bookmarks bar');
    otherRoot = addRoot('2', 'Other bookmarks');
  }

  const cloneTree = (node) => {
    const copy = {
      id: node.id,
      ...(node.parentId !== undefined ? { parentId: node.parentId } : {}),
      title: node.title,
      dateAdded: node.dateAdded,
      ...(node.url !== undefined ? { url: node.url } : {}),
    };
    if (Array.isArray(node.children)) {
      copy.children = node.children.map((ch, i) => ({ ...cloneTree(ch), index: i }));
    }
    return copy;
  };

  const api = {
    roots: { toolbar: toolbarRoot.id, other: otherRoot.id, menu: menuRoot?.id ?? null },
    stats: () => ({ createCalls, updateCalls, moveCalls, removeCalls }),
    resetStats: () => { createCalls = 0; updateCalls = 0; moveCalls = 0; removeCalls = 0; },
    async getTree() {
      return [cloneTree(root)];
    },
    async create(details) {
      createCalls += 1;
      const parent = nodes.get(details.parentId ?? otherRoot.id);
      if (!parent || !Array.isArray(parent.children)) throw new Error('Parent not found');
      const id = `n-${++seq}`;
      const node = makeNode(id, parent.id, details.title ?? '', details.url);
      nodes.set(id, node);
      if (typeof details.index === 'number' && details.index >= 0 && details.index <= parent.children.length) {
        parent.children.splice(details.index, 0, node);
      } else {
        parent.children.push(node);
      }
      return cloneTree(node);
    },
    async update(id, changes) {
      updateCalls += 1;
      const node = nodes.get(id);
      if (!node) throw new Error(`Bookmark ${id} not found`);
      if (changes.title !== undefined) node.title = changes.title;
      if (changes.url !== undefined && node.url !== undefined) node.url = changes.url;
      return cloneTree(node);
    },
    async move(id, dest) {
      moveCalls += 1;
      const node = nodes.get(id);
      if (!node) throw new Error(`Bookmark ${id} not found`);
      const oldParent = nodes.get(node.parentId);
      const newParent = nodes.get(dest.parentId ?? node.parentId);
      if (!oldParent || !newParent || !Array.isArray(newParent.children)) throw new Error('Invalid parent');
      const oldIdx = oldParent.children.indexOf(node);
      if (oldIdx >= 0) oldParent.children.splice(oldIdx, 1);
      node.parentId = newParent.id;
      const targetIdx = typeof dest.index === 'number'
        ? Math.max(0, Math.min(dest.index, newParent.children.length))
        : newParent.children.length;
      newParent.children.splice(targetIdx, 0, node);
      return cloneTree(node);
    },
    async remove(id) {
      removeCalls += 1;
      const node = nodes.get(id);
      if (!node) return;
      const parent = nodes.get(node.parentId);
      if (parent && Array.isArray(parent.children)) {
        const idx = parent.children.indexOf(node);
        if (idx >= 0) parent.children.splice(idx, 1);
      }
      nodes.delete(id);
    },
    async removeTree(id) {
      removeCalls += 1;
      const node = nodes.get(id);
      if (!node) return;
      const drop = (n) => {
        if (Array.isArray(n.children)) for (const c of n.children) drop(c);
        nodes.delete(n.id);
      };
      const parent = nodes.get(node.parentId);
      if (parent && Array.isArray(parent.children)) {
        const idx = parent.children.indexOf(node);
        if (idx >= 0) parent.children.splice(idx, 1);
      }
      drop(node);
    },
    flattenBookmarks() {
      const out = [];
      const walk = (n, path) => {
        if (n.url !== undefined) {
          out.push({ id: n.id, title: n.title, url: n.url, path });
        } else if (Array.isArray(n.children)) {
          for (const c of n.children) walk(c, n.title ? `${path}/${n.title}` : path);
        }
      };
      for (const r of root.children) walk(r, '');
      return out;
    },
    listChildren(parentId) {
      const p = nodes.get(parentId);
      return (p?.children ?? []).map((c) => ({ id: c.id, title: c.title, url: c.url }));
    },
  };
  return api;
}

function makeFileHandle(box) {
  return {
    name: 'sync.json',
    async queryPermission() { return 'granted'; },
    async requestPermission() { return 'granted'; },
    async getFile() { return new File([box.text], 'sync.json', { type: 'application/json' }); },
    async createWritable() {
      let buf = '';
      return { async write(d) { buf = String(d); }, async close() { box.text = buf; } };
    },
  };
}

test('bookmarks sync merges both trees idempotently with zero duplicates, propagates deletes, and preserves folder order', async () => {
  const key = await getKey();
  const box = { text: '' };

  const bmA = makeMockBookmarksApi('chromium');
  const bmB = makeMockBookmarksApi('firefox');

  // Seed Browser A (Chromium): folder "Work" with 2 bookmarks + 1 bookmark on toolbar.
  const fWorkA = await bmA.create({ parentId: bmA.roots.toolbar, title: 'Work' });
  await bmA.create({ parentId: fWorkA.id, title: 'Docs', url: 'https://docs.example.com/' });
  await bmA.create({ parentId: fWorkA.id, title: 'Mail', url: 'https://mail.example.com/' });
  const aOnlyBm = await bmA.create({ parentId: bmA.roots.toolbar, title: 'News', url: 'https://news.example.com/' });

  // Seed Browser B (Firefox): folder ALSO named "Work" (distinct syncedId, must not collide by title!) + "Personal".
  const fWorkB = await bmB.create({ parentId: bmB.roots.toolbar, title: 'Work' });
  await bmB.create({ parentId: fWorkB.id, title: 'Wiki', url: 'https://wiki.example.com/' });
  const fPersonalB = await bmB.create({ parentId: bmB.roots.toolbar, title: 'Personal' });
  await bmB.create({ parentId: fPersonalB.id, title: 'Blog', url: 'https://blog.example.com/' });

  let docA = createDefaultDoc(false);
  let docB = createDefaultDoc(false);
  let stateA = { ...createEmptySyncState(), fileEnabled: true, bookmarksEnabled: true };
  let stateB = { ...createEmptySyncState(), fileEnabled: true, bookmarksEnabled: true };
  let mapA = createEmptyBookmarksMap();
  let mapB = createEmptyBookmarksMap();

  const coordA = createSyncCoordinator({
    getDoc: () => docA,
    replaceDoc: async (next) => { docA = next; return true; },
    getBookmarksApi: () => bmA,
    loadBookmarksMap: async () => structuredClone(mapA),
    saveBookmarksMap: async (m) => { mapA = structuredClone(m); },
    getHandle: async () => makeFileHandle(box),
    loadState: async () => stateA,
    saveState: async (next) => { stateA = next; },
    getKeyMaterial: async () => key,
  });

  const coordB = createSyncCoordinator({
    getDoc: () => docB,
    replaceDoc: async (next) => { docB = next; return true; },
    getBookmarksApi: () => bmB,
    loadBookmarksMap: async () => structuredClone(mapB),
    saveBookmarksMap: async (m) => { mapB = structuredClone(m); },
    getHandle: async () => makeFileHandle(box),
    loadState: async () => stateB,
    saveState: async (next) => { stateB = next; },
    getKeyMaterial: async () => key,
  });

  // Step 1: Browser A pushes initial bookmarks, Browser B merges both trees, Browser A pulls merged result.
  assert.equal((await coordA.runFileSync(key, 'file')).ok, true);
  assert.equal(box.text.includes('docs.example.com'), false, 'bookmarks are encrypted inside the envelope');

  assert.equal((await coordB.runFileSync(key, 'file', { bookmarksFirstSyncMode: 'merge' })).ok, true);
  assert.equal((await coordA.runFileSync(key, 'file')).ok, true);

  const flatA1 = bmA.flattenBookmarks().map((b) => b.url).sort();
  const flatB1 = bmB.flattenBookmarks().map((b) => b.url).sort();
  const expectedUrls = [
    'https://blog.example.com/',
    'https://docs.example.com/',
    'https://mail.example.com/',
    'https://news.example.com/',
    'https://wiki.example.com/',
  ];
  assert.deepEqual(flatA1, expectedUrls, 'Browser A has merged bookmarks from both browsers');
  assert.deepEqual(flatB1, expectedUrls, 'Browser B has merged bookmarks from both browsers');
  assert.equal(
    bmA.listChildren(bmA.roots.toolbar).filter((c) => c.title === 'Work').length,
    2,
    'two distinct "Work" folders stayed distinct by syncedId (never matched by title alone)',
  );

  // Step 2: Idempotent second sync on both browsers creates ZERO duplicates and zero redundant writes.
  bmA.resetStats();
  bmB.resetStats();
  assert.equal((await coordA.runFileSync(key, 'file')).ok, true);
  assert.equal((await coordB.runFileSync(key, 'file')).ok, true);
  assert.equal(bmA.stats().createCalls, 0, 'zero duplicate creates on A');
  assert.equal(bmB.stats().createCalls, 0, 'zero duplicate creates on B');
  assert.deepEqual(bmA.flattenBookmarks().map((b) => b.url).sort(), expectedUrls);
  assert.deepEqual(bmB.flattenBookmarks().map((b) => b.url).sort(), expectedUrls);

  // Step 3: Folder order preserved across sync! Reorder toolbar children on A: move Personal to index 0.
  const personalInA = bmA.listChildren(bmA.roots.toolbar).find((c) => c.title === 'Personal');
  assert.ok(personalInA);
  await bmA.move(personalInA.id, { parentId: bmA.roots.toolbar, index: 0 });
  const aToolbarOrder = bmA.listChildren(bmA.roots.toolbar).map((c) => c.title);
  assert.equal(aToolbarOrder[0], 'Personal');

  assert.equal((await coordA.runFileSync(key, 'file')).ok, true);
  assert.equal((await coordB.runFileSync(key, 'file')).ok, true);
  const bToolbarOrder = bmB.listChildren(bmB.roots.toolbar).map((c) => c.title);
  assert.deepEqual(bToolbarOrder, aToolbarOrder, 'folder and bookmark order preserved on Browser B');

  // Step 4: Deleting a bookmark on Browser A deletes it on Browser B (both have bookmarks sync ON).
  await bmA.remove(aOnlyBm.id);
  assert.equal((await coordA.runFileSync(key, 'file')).ok, true);
  assert.equal((await coordB.runFileSync(key, 'file')).ok, true);
  assert.equal(
    bmB.flattenBookmarks().some((b) => b.url === 'https://news.example.com/'),
    false,
    'deleted bookmark propagated from A to B',
  );
  assert.equal(bmB.flattenBookmarks().length, 4);
});

test('bookmarks replace makes an exact copy of the synced bookmark tree', async () => {
  const key = await getKey();
  const box = { text: '' };
  const bmA = makeMockBookmarksApi('chromium');
  const bmB = makeMockBookmarksApi('firefox');

  const fA = await bmA.create({ parentId: bmA.roots.toolbar, title: 'SyncedFolder' });
  await bmA.create({ parentId: fA.id, title: 'First', url: 'https://first.example.com/' });
  await bmA.create({ parentId: fA.id, title: 'Second', url: 'https://second.example.com/' });

  const fLocal = await bmB.create({ parentId: bmB.roots.toolbar, title: 'OldLocalFolder' });
  await bmB.create({ parentId: fLocal.id, title: 'OldLocal', url: 'https://oldlocal.example.com/' });
  // Non-http bookmarklet must never be deleted or touched by bookmarks sync.
  await bmB.create({ parentId: bmB.roots.other, title: 'LocalJS', url: 'javascript:void(0)' });

  let docA = createDefaultDoc(false);
  let docB = createDefaultDoc(false);
  let stateA = { ...createEmptySyncState(), fileEnabled: true, bookmarksEnabled: true };
  let stateB = { ...createEmptySyncState(), fileEnabled: true, bookmarksEnabled: true };
  let mapA = createEmptyBookmarksMap();
  let mapB = createEmptyBookmarksMap();

  const coordA = createSyncCoordinator({
    getDoc: () => docA,
    replaceDoc: async (next) => { docA = next; return true; },
    getBookmarksApi: () => bmA,
    loadBookmarksMap: async () => structuredClone(mapA),
    saveBookmarksMap: async (m) => { mapA = structuredClone(m); },
    getHandle: async () => makeFileHandle(box),
    loadState: async () => stateA,
    saveState: async (next) => { stateA = next; },
    getKeyMaterial: async () => key,
  });
  const coordB = createSyncCoordinator({
    getDoc: () => docB,
    replaceDoc: async (next) => { docB = next; return true; },
    getBookmarksApi: () => bmB,
    loadBookmarksMap: async () => structuredClone(mapB),
    saveBookmarksMap: async (m) => { mapB = structuredClone(m); },
    getHandle: async () => makeFileHandle(box),
    loadState: async () => stateB,
    saveState: async (next) => { stateB = next; },
    getKeyMaterial: async () => key,
  });

  assert.equal((await coordA.runFileSync(key, 'file')).ok, true);
  assert.equal((await coordB.runFileSync(key, 'file', { bookmarksFirstSyncMode: 'replace' })).ok, true);

  const bHttp = bmB.flattenBookmarks().filter((b) => b.url.startsWith('http'));
  assert.deepEqual(
    bHttp.map((b) => b.url),
    ['https://first.example.com/', 'https://second.example.com/'],
    'Replace replaced http(s) bookmarks with exact synced copy',
  );
  assert.deepEqual(
    bmB.listChildren(bmB.roots.toolbar).map((c) => c.title),
    ['SyncedFolder'],
    'OldLocalFolder removed on Replace',
  );
  assert.ok(
    bmB.flattenBookmarks().some((b) => b.url === 'javascript:void(0)'),
    'non-http local bookmarklet was not deleted',
  );
});

test('turning bookmarks sync off stops both directions and deletes nothing locally or remotely', async () => {
  const key = await getKey();
  const box = { text: '' };
  const bmA = makeMockBookmarksApi('chromium');
  const bmB = makeMockBookmarksApi('chromium');

  const keepA = await bmA.create({ parentId: bmA.roots.toolbar, title: 'KeepA', url: 'https://keepa.example.com/' });
  await bmA.create({ parentId: bmA.roots.toolbar, title: 'StayOnB', url: 'https://stayonb.example.com/' });

  let docA = createDefaultDoc(false);
  let docB = createDefaultDoc(false);
  let stateA = { ...createEmptySyncState(), fileEnabled: true, bookmarksEnabled: true };
  let stateB = { ...createEmptySyncState(), fileEnabled: true, bookmarksEnabled: true };
  let mapA = createEmptyBookmarksMap();
  let mapB = createEmptyBookmarksMap();

  const coordA = createSyncCoordinator({
    getDoc: () => docA,
    replaceDoc: async (next) => { docA = next; return true; },
    getBookmarksApi: () => bmA,
    loadBookmarksMap: async () => structuredClone(mapA),
    saveBookmarksMap: async (m) => { mapA = structuredClone(m); },
    getHandle: async () => makeFileHandle(box),
    loadState: async () => stateA,
    saveState: async (next) => { stateA = next; },
    getKeyMaterial: async () => key,
  });
  const coordB = createSyncCoordinator({
    getDoc: () => docB,
    replaceDoc: async (next) => { docB = next; return true; },
    getBookmarksApi: () => bmB,
    loadBookmarksMap: async () => structuredClone(mapB),
    saveBookmarksMap: async (m) => { mapB = structuredClone(m); },
    getHandle: async () => makeFileHandle(box),
    loadState: async () => stateB,
    saveState: async (next) => { stateB = next; },
    getKeyMaterial: async () => key,
  });

  // Initial sync: both have KeepA and StayOnB.
  assert.equal((await coordA.runFileSync(key, 'file')).ok, true);
  assert.equal((await coordB.runFileSync(key, 'file')).ok, true);
  assert.equal(bmB.flattenBookmarks().length, 2);

  // Turn bookmarks sync OFF on Browser B.
  stateB = { ...stateB, bookmarksEnabled: false, bookmarksInitialized: false };

  // Browser A deletes KeepA and syncs.
  await bmA.remove(keepA.id);
  assert.equal((await coordA.runFileSync(key, 'file')).ok, true);

  // Browser B edits a dial and syncs while bookmarks sync is OFF:
  // 1) Browser B MUST NOT delete KeepA locally.
  // 2) Browser B MUST NOT wipe Browser A's bookmarks from the shared envelope.
  bmB.resetStats();
  addDial(docB, 'https://dial-from-b.example/', 'DialFromB');
  assert.equal((await coordB.runFileSync(key, 'file')).ok, true);
  assert.equal(bmB.stats().removeCalls, 0, 'zero bookmark removals on B when toggle is off');
  assert.equal(bmB.stats().createCalls, 0, 'zero bookmark creates on B when toggle is off');
  assert.equal(bmB.flattenBookmarks().length, 2, 'B kept both local bookmarks untouched');

  // Browser A syncs again: receives DialFromB AND its remaining bookmark StayOnB is intact!
  assert.equal((await coordA.runFileSync(key, 'file')).ok, true);
  assert.ok(docA.dials.some((d) => d.title === 'DialFromB'));
  assert.deepEqual(
    bmA.flattenBookmarks().map((b) => b.url),
    ['https://stayonb.example.com/'],
    'B with toggle off preserved A remote bookmarks untouched',
  );
});

test('oversized bookmark tree (> 20,000 items) is refused, non-http(s) URLs are dropped inbound, and 1.2.0 envelope without bookmarks merges cleanly', async () => {
  const key = await getKey();

  // 1) Outbound > 20,000 items refused with plain error.
  const hugeChildren = [];
  for (let i = 0; i <= SYNC_MAX_BOOKMARK_ITEMS; i += 1) {
    hugeChildren.push({ id: `x-${i}`, parentId: '1', title: `Site ${i}`, url: `https://s${i}.example/` });
  }
  const hugeApi = {
    async getTree() {
      return [{ id: '0', title: '', children: [{ id: '1', parentId: '0', title: 'Bookmarks bar', children: hugeChildren }] }];
    },
    async create() { throw new Error('unused'); },
    async update() { throw new Error('unused'); },
    async move() { throw new Error('unused'); },
    async remove() { throw new Error('unused'); },
    async removeTree() { throw new Error('unused'); },
  };
  await assert.rejects(
    () => readLocalBookmarks(hugeApi, createEmptyBookmarksMap()),
    /20,000/,
    'outbound bookmarks tree over 20,000 items is refused',
  );

  // 2) Inbound > 20,000 items refused with plain error.
  const hugeInbound = Array.from({ length: SYNC_MAX_BOOKMARK_ITEMS + 1 }, (_, i) => ({
    id: `bm-${i}`,
    parentId: 'toolbar',
    kind: 'bookmark',
    title: `T${i}`,
    url: `https://h${i}.example/`,
    position: i,
    updatedAt: 1000,
  }));
  const badHuge = validateSyncBookmarksPayload({ items: hugeInbound, tombstones: [], orderKeys: {} });
  assert.equal(badHuge.ok, false);
  assert.match(badHuge.error, /20,000/);

  // 3) Inbound non-http(s) URLs are stripped strictly.
  const mixed = validateSyncBookmarksPayload({
    items: [
      { id: 'ok-1', parentId: 'toolbar', kind: 'bookmark', title: 'Safe', url: 'https://safe.example/', position: 0, updatedAt: 1000 },
      { id: 'bad-js', parentId: 'toolbar', kind: 'bookmark', title: 'XSS', url: 'javascript:alert(1)', position: 1, updatedAt: 1000 },
      { id: 'bad-data', parentId: 'toolbar', kind: 'bookmark', title: 'Data', url: 'data:text/html,<script>', position: 2, updatedAt: 1000 },
      { id: 'bad-file', parentId: 'toolbar', kind: 'bookmark', title: 'File', url: 'file:///etc/passwd', position: 3, updatedAt: 1000 },
    ],
    tombstones: [],
    orderKeys: {},
  });
  assert.equal(mixed.ok, true);
  assert.deepEqual(mixed.payload.items.map((x) => x.id), ['ok-1'], 'only http and https URLs survive inbound validation');

  // 4) Old 1.2.0 envelope without bookmarks merges cleanly without deleting local bookmarks.
  const bmLocal = makeMockBookmarksApi('chromium');
  await bmLocal.create({ parentId: bmLocal.roots.toolbar, title: 'Mine', url: 'https://mine.example.com/' });

  const old120Doc = createDefaultDoc(false);
  addDial(old120Doc, 'https://old120.example/', 'Old120');
  const oldPayload = await buildSyncPayload(old120Doc);
  delete oldPayload.bookmarks;
  delete oldPayload.wallpaperSynced;
  const oldEnv = await encryptSyncPayload(canonicalStringify(oldPayload), key, { generation: 1, deviceId: 'old-120' });

  const box = { text: JSON.stringify(oldEnv, null, 2) };
  let doc = createDefaultDoc(false);
  let state = { ...createEmptySyncState(), fileEnabled: true, bookmarksEnabled: true };
  let map = createEmptyBookmarksMap();

  const coord = createSyncCoordinator({
    getDoc: () => doc,
    replaceDoc: async (next) => { doc = next; return true; },
    getBookmarksApi: () => bmLocal,
    loadBookmarksMap: async () => structuredClone(map),
    saveBookmarksMap: async (m) => { map = structuredClone(m); },
    getHandle: async () => makeFileHandle(box),
    loadState: async () => state,
    saveState: async (next) => { state = next; },
    getKeyMaterial: async () => key,
  });

  const res = await coord.runFileSync(key, 'file');
  assert.equal(res.ok, true, '1.2.0 envelope without bookmarks merges cleanly');
  assert.ok(doc.dials.some((d) => d.title === 'Old120'));
  assert.deepEqual(
    bmLocal.flattenBookmarks().map((b) => b.url),
    ['https://mine.example.com/'],
    'local bookmarks survive 1.2.0 envelope with zero deletions',
  );
});

function makeWebDavServerFetch(server) {
  return async (_url, init = {}) => {
    const method = (init.method ?? 'GET').toUpperCase();
    if (method === 'GET') {
      if (!server.text) return new Response('', { status: 404 });
      return new Response(server.text, { status: 200, headers: { ETag: server.etag } });
    }
    if (method === 'PUT') {
      const ifMatch = init.headers?.['If-Match'];
      if (ifMatch && server.etag && ifMatch !== server.etag) {
        return new Response('Precondition Failed', { status: 412 });
      }
      server.text = String(init.body ?? '');
      server.etag = `"e${++server.ver}"`;
      return new Response(null, { status: 204, headers: { ETag: server.etag } });
    }
    return new Response('', { status: 405 });
  };
}

function makeNormalizingChromiumBookmarks() {
  const api = makeMockBookmarksApi('chromium');
  const norm = (u) => {
    if (typeof u !== 'string') return u;
    try { return new URL(u).href; } catch { return u; }
  };
  return {
    ...api,
    async create(details) {
      return api.create(details.url !== undefined ? { ...details, url: norm(details.url) } : details);
    },
    async update(id, changes) {
      return api.update(id, changes.url !== undefined ? { ...changes, url: norm(changes.url) } : changes);
    },
  };
}

const pause = (ms) => new Promise((r) => setTimeout(r, ms));

test('bookmark deletion propagates across URL canonicalization, sibling shifts, pre-existing shared bookmarks, browserId changes, and same-envelope bookmark enable', async (t) => {
  const key = await getKey();
  const davCfg = { url: 'https://dav.example/sync.json', username: 'u', appPassword: 'p' };

  await t.test('1a: URL canonicalization difference does not bump updatedAt or resurrect deleted bookmark', async () => {
    const server = { text: '', etag: '', ver: 0 };
    const fetchImpl = makeWebDavServerFetch(server);
    const bmA = makeMockBookmarksApi('chromium');
    const bmB = makeNormalizingChromiumBookmarks();
    const alpha = await bmA.create({ parentId: bmA.roots.toolbar, title: 'Alpha', url: 'https://alpha.example' });
    await bmA.create({ parentId: bmA.roots.toolbar, title: 'Beta', url: 'https://beta.example/' });

    let docA = createDefaultDoc(false);
    let docB = createDefaultDoc(false);
    let stA = { ...createEmptySyncState(), webdavEnabled: true, primaryRoute: 'webdav', bookmarksEnabled: true };
    let stB = { ...createEmptySyncState(), webdavEnabled: true, primaryRoute: 'webdav', bookmarksEnabled: true };
    let mapA = createEmptyBookmarksMap();
    let mapB = createEmptyBookmarksMap();

    const cA = createSyncCoordinator({ getDoc: () => docA, replaceDoc: async (d) => { docA = d; return true; }, getBookmarksApi: () => bmA, loadBookmarksMap: async () => structuredClone(mapA), saveBookmarksMap: async (m) => { mapA = structuredClone(m); }, loadState: async () => stA, saveState: async (s) => { stA = s; }, getKeyMaterial: async () => key, getWebDavConfig: async () => davCfg, fetchImpl });
    const cB = createSyncCoordinator({ getDoc: () => docB, replaceDoc: async (d) => { docB = d; return true; }, getBookmarksApi: () => bmB, loadBookmarksMap: async () => structuredClone(mapB), saveBookmarksMap: async (m) => { mapB = structuredClone(m); }, loadState: async () => stB, saveState: async (s) => { stB = s; }, getKeyMaterial: async () => key, getWebDavConfig: async () => davCfg, fetchImpl });

    assert.equal((await cA.runWebDavSync(key)).ok, true);
    assert.equal((await cB.runWebDavSync(key)).ok, true);
    assert.equal(bmB.flattenBookmarks().length, 2);

    await pause(10);
    await bmA.remove(alpha.id);
    assert.equal((await cA.runWebDavSync(key)).ok, true);
    await pause(10);
    assert.equal((await cB.runWebDavSync(key)).ok, true);
    assert.deepEqual(
      bmB.flattenBookmarks().map((b) => b.title),
      ['Beta'],
      'Alpha deletion propagated to B despite URL trailing-slash canonicalization',
    );

    // Second sync after delete stays deleted with zero duplicates.
    bmB.resetStats();
    assert.equal((await cA.runWebDavSync(key)).ok, true);
    assert.equal((await cB.runWebDavSync(key)).ok, true);
    assert.deepEqual(bmB.flattenBookmarks().map((b) => b.title), ['Beta']);
    assert.equal(bmB.stats().createCalls, 0);
  });

  await t.test('1b: sibling position shift on B never bumps updatedAt or resurrects a deleted bookmark', async () => {
    const server = { text: '', etag: '', ver: 0 };
    const fetchImpl = makeWebDavServerFetch(server);
    const bmA = makeMockBookmarksApi('chromium');
    const bmB = makeMockBookmarksApi('chromium');
    await bmA.create({ parentId: bmA.roots.toolbar, title: 'First', url: 'https://first.example/' });
    const second = await bmA.create({ parentId: bmA.roots.toolbar, title: 'Second', url: 'https://second.example/' });

    let docA = createDefaultDoc(false);
    let docB = createDefaultDoc(false);
    let stA = { ...createEmptySyncState(), webdavEnabled: true, primaryRoute: 'webdav', bookmarksEnabled: true };
    let stB = { ...createEmptySyncState(), webdavEnabled: true, primaryRoute: 'webdav', bookmarksEnabled: true };
    let mapA = createEmptyBookmarksMap();
    let mapB = createEmptyBookmarksMap();

    const cA = createSyncCoordinator({ getDoc: () => docA, replaceDoc: async (d) => { docA = d; return true; }, getBookmarksApi: () => bmA, loadBookmarksMap: async () => structuredClone(mapA), saveBookmarksMap: async (m) => { mapA = structuredClone(m); }, loadState: async () => stA, saveState: async (s) => { stA = s; }, getKeyMaterial: async () => key, getWebDavConfig: async () => davCfg, fetchImpl });
    const cB = createSyncCoordinator({ getDoc: () => docB, replaceDoc: async (d) => { docB = d; return true; }, getBookmarksApi: () => bmB, loadBookmarksMap: async () => structuredClone(mapB), saveBookmarksMap: async (m) => { mapB = structuredClone(m); }, loadState: async () => stB, saveState: async (s) => { stB = s; }, getKeyMaterial: async () => key, getWebDavConfig: async () => davCfg, fetchImpl });

    assert.equal((await cA.runWebDavSync(key)).ok, true);
    assert.equal((await cB.runWebDavSync(key)).ok, true);

    await pause(10);
    await bmA.remove(second.id);
    assert.equal((await cA.runWebDavSync(key)).ok, true);

    await pause(10);
    // Inserting a new bookmark at index 0 shifts Second's position without editing Second.
    await bmB.create({ parentId: bmB.roots.toolbar, index: 0, title: 'NewTop', url: 'https://newtop.example/' });
    assert.equal((await cB.runWebDavSync(key)).ok, true);
    assert.deepEqual(
      bmB.flattenBookmarks().map((b) => b.title).sort(),
      ['First', 'NewTop'],
      'Second stays deleted on B even after a sibling shift changed its index',
    );
  });

  await t.test('1c: pre-existing identical bookmarks on both browsers reconcile on first Merge without duplicates so delete propagates', async () => {
    const server = { text: '', etag: '', ver: 0 };
    const fetchImpl = makeWebDavServerFetch(server);
    const bmA = makeMockBookmarksApi('chromium');
    const bmB = makeMockBookmarksApi('chromium');
    const ghA = await bmA.create({ parentId: bmA.roots.toolbar, title: 'GitHub', url: 'https://github.com/' });
    await bmB.create({ parentId: bmB.roots.toolbar, title: 'GitHub', url: 'https://github.com/' });

    let docA = createDefaultDoc(false);
    let docB = createDefaultDoc(false);
    let stA = { ...createEmptySyncState(), webdavEnabled: true, primaryRoute: 'webdav', bookmarksEnabled: true };
    let stB = { ...createEmptySyncState(), webdavEnabled: true, primaryRoute: 'webdav', bookmarksEnabled: true };
    let mapA = createEmptyBookmarksMap();
    let mapB = createEmptyBookmarksMap();

    const cA = createSyncCoordinator({ getDoc: () => docA, replaceDoc: async (d) => { docA = d; return true; }, getBookmarksApi: () => bmA, loadBookmarksMap: async () => structuredClone(mapA), saveBookmarksMap: async (m) => { mapA = structuredClone(m); }, loadState: async () => stA, saveState: async (s) => { stA = s; }, getKeyMaterial: async () => key, getWebDavConfig: async () => davCfg, fetchImpl });
    const cB = createSyncCoordinator({ getDoc: () => docB, replaceDoc: async (d) => { docB = d; return true; }, getBookmarksApi: () => bmB, loadBookmarksMap: async () => structuredClone(mapB), saveBookmarksMap: async (m) => { mapB = structuredClone(m); }, loadState: async () => stB, saveState: async (s) => { stB = s; }, getKeyMaterial: async () => key, getWebDavConfig: async () => davCfg, fetchImpl });

    assert.equal((await cA.runWebDavSync(key, { bookmarksFirstSyncMode: 'merge' })).ok, true);
    assert.equal((await cB.runWebDavSync(key, { bookmarksFirstSyncMode: 'merge' })).ok, true);
    assert.equal((await cA.runWebDavSync(key)).ok, true);
    assert.equal(bmA.flattenBookmarks().length, 1, 'no duplicate GitHub created on A');
    assert.equal(bmB.flattenBookmarks().length, 1, 'no duplicate GitHub created on B');

    await pause(10);
    await bmA.remove(ghA.id);
    assert.equal((await cA.runWebDavSync(key)).ok, true);
    await pause(10);
    assert.equal((await cB.runWebDavSync(key)).ok, true);
    assert.deepEqual(bmB.flattenBookmarks(), [], 'GitHub deleted cleanly on B with no ghost copy left');
  });

  await t.test('1d: browser B re-indexing a bookmark to a new browserId still deletes when A deletes it', async () => {
    const server = { text: '', etag: '', ver: 0 };
    const fetchImpl = makeWebDavServerFetch(server);
    const bmA = makeMockBookmarksApi('chromium');
    const bmB = makeMockBookmarksApi('chromium');
    const a1 = await bmA.create({ parentId: bmA.roots.toolbar, title: 'Docs', url: 'https://docs.example/' });
    await bmA.create({ parentId: bmA.roots.toolbar, title: 'Keep', url: 'https://keep.example/' });

    let docA = createDefaultDoc(false);
    let docB = createDefaultDoc(false);
    let stA = { ...createEmptySyncState(), webdavEnabled: true, primaryRoute: 'webdav', bookmarksEnabled: true };
    let stB = { ...createEmptySyncState(), webdavEnabled: true, primaryRoute: 'webdav', bookmarksEnabled: true };
    let mapA = createEmptyBookmarksMap();
    let mapB = createEmptyBookmarksMap();

    const cA = createSyncCoordinator({ getDoc: () => docA, replaceDoc: async (d) => { docA = d; return true; }, getBookmarksApi: () => bmA, loadBookmarksMap: async () => structuredClone(mapA), saveBookmarksMap: async (m) => { mapA = structuredClone(m); }, loadState: async () => stA, saveState: async (s) => { stA = s; }, getKeyMaterial: async () => key, getWebDavConfig: async () => davCfg, fetchImpl });
    const cB = createSyncCoordinator({ getDoc: () => docB, replaceDoc: async (d) => { docB = d; return true; }, getBookmarksApi: () => bmB, loadBookmarksMap: async () => structuredClone(mapB), saveBookmarksMap: async (m) => { mapB = structuredClone(m); }, loadState: async () => stB, saveState: async (s) => { stB = s; }, getKeyMaterial: async () => key, getWebDavConfig: async () => davCfg, fetchImpl });

    assert.equal((await cA.runWebDavSync(key)).ok, true);
    assert.equal((await cB.runWebDavSync(key)).ok, true);

    // Simulate browser B re-indexing Docs to a new browserId while A deletes Docs.
    const docsInB = bmB.flattenBookmarks().find((b) => b.title === 'Docs');
    assert.ok(docsInB);
    await bmB.remove(docsInB.id);
    await bmB.create({ parentId: bmB.roots.toolbar, title: 'Docs', url: 'https://docs.example/' });

    await pause(10);
    await bmA.remove(a1.id);
    assert.equal((await cA.runWebDavSync(key)).ok, true);
    await pause(10);
    assert.equal((await cB.runWebDavSync(key)).ok, true);
    assert.deepEqual(
      bmB.flattenBookmarks().map((b) => b.title),
      ['Keep'],
      'Docs deletion still propagated to B after B browserId changed',
    );
  });

  await t.test('1e: re-reading own lastEnvelopeHash when enabling bookmarks does not falsely mark diverged', async () => {
    const { applyRemoteEnvelope, packSyncEnvelope } = await import('../.test-build/sync/engine.js');
    const { computeBaseSnapshot } = await import('../.test-build/sync/merge.js');
    const doc = createDefaultDoc(false);
    doc.settings.columns = 8;
    const baseState = createEmptySyncState();
    const packed = await packSyncEnvelope(doc, baseState, key);
    const state = {
      ...baseState,
      lastGeneration: packed.generation,
      lastEnvelopeHash: packed.envelopeHash,
      previousBase: null,
      base: { ...(await computeBaseSnapshot(doc, packed.generation, packed.orderKeys)), envelopeHash: packed.envelopeHash },
    };
    const res = await applyRemoteEnvelope(packed.envelopeText, doc, state, { keyMaterial: key }, {
      allowSameGeneration: true,
      bookmarksEnabled: true,
      localBookmarks: { items: [], tombstones: [], orderKeys: {} },
      bookmarksMode: 'merge',
    });
    assert.equal(res.ok, true);
    assert.equal(res.diverged, false, 're-reading own lastEnvelopeHash is never diverged');
  });
});

test('deleting a bookmark folder deletes its children and nested subfolders on the other side, including folder-tombstone cascade', async () => {
  const { mergeBookmarkTrees } = await import('../.test-build/sync/bookmarks.js');
  const key = await getKey();
  const server = { text: '', etag: '', ver: 0 };
  const fetchImpl = makeWebDavServerFetch(server);
  const davCfg = { url: 'https://dav.example/sync.json', username: 'u', appPassword: 'p' };

  const bmA = makeMockBookmarksApi('chromium');
  const bmB = makeMockBookmarksApi('chromium');
  const fParent = await bmA.create({ parentId: bmA.roots.toolbar, title: 'Project' });
  await bmA.create({ parentId: fParent.id, title: 'Spec', url: 'https://spec.example/' });
  const fSub = await bmA.create({ parentId: fParent.id, title: 'Sub' });
  await bmA.create({ parentId: fSub.id, title: 'Deep', url: 'https://deep.example/' });
  await bmA.create({ parentId: bmA.roots.toolbar, title: 'Outside', url: 'https://outside.example/' });

  let docA = createDefaultDoc(false);
  let docB = createDefaultDoc(false);
  let stA = { ...createEmptySyncState(), webdavEnabled: true, primaryRoute: 'webdav', bookmarksEnabled: true };
  let stB = { ...createEmptySyncState(), webdavEnabled: true, primaryRoute: 'webdav', bookmarksEnabled: true };
  let mapA = createEmptyBookmarksMap();
  let mapB = createEmptyBookmarksMap();

  const cA = createSyncCoordinator({ getDoc: () => docA, replaceDoc: async (d) => { docA = d; return true; }, getBookmarksApi: () => bmA, loadBookmarksMap: async () => structuredClone(mapA), saveBookmarksMap: async (m) => { mapA = structuredClone(m); }, loadState: async () => stA, saveState: async (s) => { stA = s; }, getKeyMaterial: async () => key, getWebDavConfig: async () => davCfg, fetchImpl });
  const cB = createSyncCoordinator({ getDoc: () => docB, replaceDoc: async (d) => { docB = d; return true; }, getBookmarksApi: () => bmB, loadBookmarksMap: async () => structuredClone(mapB), saveBookmarksMap: async (m) => { mapB = structuredClone(m); }, loadState: async () => stB, saveState: async (s) => { stB = s; }, getKeyMaterial: async () => key, getWebDavConfig: async () => davCfg, fetchImpl });

  assert.equal((await cA.runWebDavSync(key)).ok, true);
  assert.equal((await cB.runWebDavSync(key)).ok, true);
  assert.equal(bmB.flattenBookmarks().length, 3);

  await pause(10);
  await bmA.removeTree(fParent.id);
  assert.equal((await cA.runWebDavSync(key)).ok, true);
  await pause(10);
  assert.equal((await cB.runWebDavSync(key)).ok, true);

  assert.deepEqual(bmB.flattenBookmarks().map((b) => b.title), ['Outside']);
  assert.deepEqual(bmB.listChildren(bmB.roots.toolbar).map((c) => c.title), ['Outside']);

  // Direct folder tombstone cascade: folder deleted at T=5000 without individual child tombstones
  // must delete older children inside that folder rather than rescuing them into 'other'.
  const localPayload = {
    items: [
      { id: 'f-1', parentId: 'toolbar', kind: 'folder', title: 'OldFolder', position: 0, updatedAt: 1000 },
      { id: 'f-sub', parentId: 'f-1', kind: 'folder', title: 'OldSub', position: 0, updatedAt: 1000 },
      { id: 'b-child', parentId: 'f-sub', kind: 'bookmark', title: 'Orphaned', url: 'https://orphan.example/', position: 0, updatedAt: 2000 },
    ],
    tombstones: [],
    orderKeys: { 'f-1': '00001000', 'f-sub': '00001000', 'b-child': '00001000' },
  };
  const remotePayload = {
    items: [],
    tombstones: [{ id: 'f-1', deletedAt: 5000 }],
    orderKeys: {},
  };
  const cascaded = await mergeBookmarkTrees(localPayload, remotePayload, null, { now: 6000 });
  assert.deepEqual(
    cascaded.payload.items,
    [],
    'folder tombstone cascades deletion to nested subfolders and children instead of rescuing to other',
  );
  assert.ok(cascaded.payload.tombstones.some((t) => t.id === 'b-child'));
});

test('delete then re-add same bookmark URL works and toggle off before delete does not propagate', async () => {
  const key = await getKey();
  const server = { text: '', etag: '', ver: 0 };
  const fetchImpl = makeWebDavServerFetch(server);
  const davCfg = { url: 'https://dav.example/sync.json', username: 'u', appPassword: 'p' };

  const bmA = makeMockBookmarksApi('chromium');
  const bmB = makeMockBookmarksApi('chromium');
  const first = await bmA.create({ parentId: bmA.roots.toolbar, title: 'ReAdd', url: 'https://readd.example/' });
  const keep = await bmA.create({ parentId: bmA.roots.toolbar, title: 'KeepMe', url: 'https://keepme.example/' });

  let docA = createDefaultDoc(false);
  let docB = createDefaultDoc(false);
  let stA = { ...createEmptySyncState(), webdavEnabled: true, primaryRoute: 'webdav', bookmarksEnabled: true };
  let stB = { ...createEmptySyncState(), webdavEnabled: true, primaryRoute: 'webdav', bookmarksEnabled: true };
  let mapA = createEmptyBookmarksMap();
  let mapB = createEmptyBookmarksMap();

  const cA = createSyncCoordinator({ getDoc: () => docA, replaceDoc: async (d) => { docA = d; return true; }, getBookmarksApi: () => bmA, loadBookmarksMap: async () => structuredClone(mapA), saveBookmarksMap: async (m) => { mapA = structuredClone(m); }, loadState: async () => stA, saveState: async (s) => { stA = s; }, getKeyMaterial: async () => key, getWebDavConfig: async () => davCfg, fetchImpl });
  const cB = createSyncCoordinator({ getDoc: () => docB, replaceDoc: async (d) => { docB = d; return true; }, getBookmarksApi: () => bmB, loadBookmarksMap: async () => structuredClone(mapB), saveBookmarksMap: async (m) => { mapB = structuredClone(m); }, loadState: async () => stB, saveState: async (s) => { stB = s; }, getKeyMaterial: async () => key, getWebDavConfig: async () => davCfg, fetchImpl });

  assert.equal((await cA.runWebDavSync(key)).ok, true);
  assert.equal((await cB.runWebDavSync(key)).ok, true);

  // Delete ReAdd -> sync A -> sync B -> deleted in B.
  await pause(10);
  await bmA.remove(first.id);
  assert.equal((await cA.runWebDavSync(key)).ok, true);
  await pause(10);
  assert.equal((await cB.runWebDavSync(key)).ok, true);
  assert.deepEqual(bmB.flattenBookmarks().map((b) => b.url), ['https://keepme.example/']);

  // Re-add the exact same URL on A -> sync A -> sync B -> appears cleanly on B, zero duplicates on second sync.
  await pause(10);
  await bmA.create({ parentId: bmA.roots.toolbar, title: 'ReAdd', url: 'https://readd.example/' });
  assert.equal((await cA.runWebDavSync(key)).ok, true);
  await pause(10);
  assert.equal((await cB.runWebDavSync(key)).ok, true);
  assert.deepEqual(
    bmB.flattenBookmarks().map((b) => b.url).sort(),
    ['https://keepme.example/', 'https://readd.example/'],
    're-adding a previously deleted URL syncs cleanly',
  );
  bmB.resetStats();
  assert.equal((await cA.runWebDavSync(key)).ok, true);
  assert.equal((await cB.runWebDavSync(key)).ok, true);
  assert.equal(bmB.stats().createCalls, 0, 'zero duplicates on follow-up sync');

  // Toggle bookmarks sync OFF on A, delete KeepMe on A, edit a dial and sync A -> sync B: KeepMe MUST stay on B!
  stA = { ...stA, bookmarksEnabled: false, bookmarksInitialized: false };
  await bmA.remove(keep.id);
  addDial(docA, 'https://dial-check.example/', 'DialCheck');
  assert.equal((await cA.runWebDavSync(key)).ok, true);
  assert.equal((await cB.runWebDavSync(key)).ok, true);
  assert.deepEqual(
    bmB.flattenBookmarks().map((b) => b.url).sort(),
    ['https://keepme.example/', 'https://readd.example/'],
    'deleting a bookmark while toggle is OFF on A never deletes it on B',
  );
});

test('toggling bookmarks sync off and back on in Merge mode causes no tombstones or duplicates for remotely edited bookmarks', async () => {
  const { applyRemoteEnvelope, packSyncEnvelope } = await import('../.test-build/sync/engine.js');
  const { createDefaultDoc } = await import('../.test-build/data/defaults.js');
  const { createEmptySyncState } = await import('../.test-build/sync/types.js');
  const { createEmptyBookmarksMap, readLocalBookmarks } = await import('../.test-build/sync/bookmarks.js');
  const { deriveMasterKey } = await import('../.test-build/sync/crypto.js');

  const key = await deriveMasterKey('bm-toggle-off-on-no-dup-key!');
  const bmA = makeMockBookmarksApi('chromium');
  const bmB = makeMockBookmarksApi('chromium');
  await bmA.create({ parentId: bmA.roots.toolbar, title: 'Keep', url: 'https://keep.example/' });
  await bmA.create({ parentId: bmA.roots.toolbar, title: 'EditMe', url: 'https://edit.example/' });

  const server = { text: '', etag: '', ver: 0 };
  const fetchImpl = makeWebDavServerFetch(server);
  const davCfg = { url: 'https://dav.example/sync.json', username: 'u', appPassword: 'p' };
  let docA = createDefaultDoc(false);
  let docB = createDefaultDoc(false);
  let stA = { ...createEmptySyncState(), webdavEnabled: true, primaryRoute: 'webdav', bookmarksEnabled: true };
  let stB = { ...createEmptySyncState(), webdavEnabled: true, primaryRoute: 'webdav', bookmarksEnabled: true };
  let mapA = createEmptyBookmarksMap();
  let mapB = createEmptyBookmarksMap();

  const cA = createSyncCoordinator({ getDoc: () => docA, replaceDoc: async (d) => { docA = d; return true; }, getBookmarksApi: () => bmA, loadBookmarksMap: async () => structuredClone(mapA), saveBookmarksMap: async (m) => { mapA = structuredClone(m); }, loadState: async () => stA, saveState: async (s) => { stA = s; }, getKeyMaterial: async () => key, getWebDavConfig: async () => davCfg, fetchImpl });
  const cB = createSyncCoordinator({ getDoc: () => docB, replaceDoc: async (d) => { docB = d; return true; }, getBookmarksApi: () => bmB, loadBookmarksMap: async () => structuredClone(mapB), saveBookmarksMap: async (m) => { mapB = structuredClone(m); }, loadState: async () => stB, saveState: async (s) => { stB = s; }, getKeyMaterial: async () => key, getWebDavConfig: async () => davCfg, fetchImpl });

  assert.equal((await cA.runWebDavSync(key)).ok, true);
  assert.equal((await cB.runWebDavSync(key)).ok, true);

  // Toggle bookmarks OFF on A (clears local bookmarks map and marks uninitialized).
  mapA = createEmptyBookmarksMap();
  stA = { ...stA, bookmarksEnabled: false, bookmarksInitialized: false };

  // Peer B edits EditMe while A's bookmarks sync is off.
  await pause(10);
  const editNode = bmB.flattenBookmarks().find((b) => b.title === 'EditMe');
  await bmB.update(editNode.id, { title: 'EditedRemotely' });
  assert.equal((await cB.runWebDavSync(key)).ok, true);

  // Re-enable bookmarks sync on A in Merge mode.
  const snapA = await readLocalBookmarks(bmA, mapA, Date.now());
  const applied = await applyRemoteEnvelope(
    server.text,
    docA,
    { ...stA, bookmarksEnabled: true, bookmarksInitialized: false },
    { keyMaterial: key },
    { bookmarksEnabled: true, localBookmarks: snapA.payload, bookmarksMode: 'merge' },
  );
  assert.equal(applied.ok, true);
  assert.equal(applied.mergedBookmarks.tombstones.length, 0, 're-enabling bookmarks sync must not tombstone original remote IDs');
  assert.deepEqual(
    applied.mergedBookmarks.items.filter((i) => i.kind === 'bookmark').map((i) => i.title).sort(),
    ['EditedRemotely', 'Keep'],
    'remotely edited bookmark must merge cleanly without duplicating',
  );
});

test('first merge adopts a folder when its only descendant bookmark was renamed remotely', async () => {
  const { mergeBookmarkTrees } = await import('../.test-build/sync/bookmarks.js');
  const local = {
    items: [
      { id: 'local-reading', parentId: 'toolbar', kind: 'folder', title: 'Reading', position: 0, updatedAt: 1000 },
      { id: 'local-article', parentId: 'local-reading', kind: 'bookmark', title: 'Old title', url: 'https://article.example/story', position: 0, updatedAt: 1000 },
    ], tombstones: [], orderKeys: {},
  };
  const remote = {
    items: [
      { id: 'remote-reading', parentId: 'toolbar', kind: 'folder', title: 'Reading', position: 0, updatedAt: 2000 },
      { id: 'remote-article', parentId: 'remote-reading', kind: 'bookmark', title: 'New title', url: 'https://article.example/story', position: 0, updatedAt: 2000 },
    ], tombstones: [], orderKeys: {},
  };
  const merged = await mergeBookmarkTrees(local, remote, null, { mode: 'merge', now: 3000 });
  assert.equal(merged.payload.items.filter((x) => x.kind === 'folder' && x.title === 'Reading').length, 1);
  assert.equal(merged.payload.items.filter((x) => x.kind === 'bookmark' && x.url?.includes('/story')).length, 1);
  assert.equal(merged.payload.items.find((x) => x.kind === 'bookmark')?.title, 'New title');
});

test('first merge does not combine unrelated same-named folders', async () => {
  const { mergeBookmarkTrees } = await import('../.test-build/sync/bookmarks.js');
  const local = {
    items: [
      { id: 'local-a', parentId: 'toolbar', kind: 'folder', title: 'Reading', position: 0, updatedAt: 1000 },
      { id: 'local-a-bookmark', parentId: 'local-a', kind: 'bookmark', title: 'Local A', url: 'https://local-a.example/', position: 0, updatedAt: 1000 },
      { id: 'local-b', parentId: 'toolbar', kind: 'folder', title: 'Reading', position: 1, updatedAt: 1000 },
      { id: 'local-b-bookmark', parentId: 'local-b', kind: 'bookmark', title: 'Local B', url: 'https://local-b.example/', position: 0, updatedAt: 1000 },
    ], tombstones: [], orderKeys: {},
  };
  const remote = {
    items: [
      { id: 'remote-a', parentId: 'toolbar', kind: 'folder', title: 'Reading', position: 0, updatedAt: 1000 },
      { id: 'remote-a-bookmark', parentId: 'remote-a', kind: 'bookmark', title: 'Remote A', url: 'https://remote-a.example/', position: 0, updatedAt: 1000 },
      { id: 'remote-b', parentId: 'toolbar', kind: 'folder', title: 'Reading', position: 1, updatedAt: 1000 },
      { id: 'remote-b-bookmark', parentId: 'remote-b', kind: 'bookmark', title: 'Remote B', url: 'https://remote-b.example/', position: 0, updatedAt: 1000 },
    ], tombstones: [], orderKeys: {},
  };
  const merged = await mergeBookmarkTrees(local, remote, null, { mode: 'merge', now: 2000 });
  assert.equal(merged.payload.items.filter((x) => x.kind === 'folder' && x.title === 'Reading').length, 4);
  assert.equal(merged.payload.items.filter((x) => x.kind === 'bookmark').length, 4);
});

test('first merge matches identical nested bookmark folders without duplicating subtrees', async () => {
  const { mergeBookmarkTrees } = await import('../.test-build/sync/bookmarks.js');
  const local = {
    items: [
      { id: 'lf-work', parentId: 'toolbar', kind: 'folder', title: 'Work', position: 0, updatedAt: 1000 },
      { id: 'lf-fe', parentId: 'lf-work', kind: 'folder', title: 'Frontend', position: 0, updatedAt: 1000 },
      { id: 'lb-mdn', parentId: 'lf-fe', kind: 'bookmark', title: 'MDN', url: 'https://developer.mozilla.org/', position: 0, updatedAt: 1000 },
    ],
    tombstones: [],
    orderKeys: { 'lf-work': '000010', 'lf-fe': '000010', 'lb-mdn': '000010' },
  };
  const remote = {
    items: [
      { id: 'rf-work', parentId: 'toolbar', kind: 'folder', title: 'Work', position: 0, updatedAt: 1000 },
      { id: 'rf-fe', parentId: 'rf-work', kind: 'folder', title: 'Frontend', position: 0, updatedAt: 1000 },
      { id: 'rb-mdn', parentId: 'rf-fe', kind: 'bookmark', title: 'MDN', url: 'https://developer.mozilla.org/', position: 0, updatedAt: 1000 },
    ],
    tombstones: [],
    orderKeys: { 'rf-work': '000010', 'rf-fe': '000010', 'rb-mdn': '000010' },
  };
  const merged = await mergeBookmarkTrees(local, remote, null, { mode: 'merge', now: 2000 });
  assert.equal(merged.payload.items.length, 3, `expected 3 reconciled items, got ${merged.payload.items.length}`);
});

test('bookmark apply preserves Firefox separator positions between synced siblings', async () => {
  const { applyBookmarksToBrowser } = await import('../.test-build/sync/bookmarks.js');
  const tree = [
    {
      id: 'root________',
      title: '',
      children: [
        {
          id: 'toolbar_____',
          parentId: 'root________',
          title: 'Bookmarks Toolbar',
          children: [
            { id: 'b2', parentId: 'toolbar_____', title: 'B2', url: 'https://b2.example/', index: 0 },
            { id: 'sep1', parentId: 'toolbar_____', title: '', type: 'separator', index: 1 },
            { id: 'b1', parentId: 'toolbar_____', title: 'B1', url: 'https://b1.example/', index: 2 },
          ],
        },
        { id: 'unfiled_____', parentId: 'root________', title: 'Other Bookmarks', children: [] },
        { id: 'menu________', parentId: 'root________', title: 'Bookmarks Menu', children: [] },
      ],
    },
  ];
  const tb = () => tree[0].children[0].children;
  const api = {
    async getTree() { return structuredClone(tree); },
    async create(d) { return { id: `c-${Date.now()}`, ...d }; },
    async update(id, c) { const n = tb().find((x) => x.id === id); if (n) Object.assign(n, c); return n; },
    async move(id, dest) {
      const idx = tb().findIndex((x) => x.id === id);
      if (idx >= 0) {
        const [item] = tb().splice(idx, 1);
        tb().splice(dest.index ?? tb().length, 0, item);
      }
      return { id };
    },
    async remove() {},
    async removeTree() {},
  };
  const merged = {
    items: [
      { id: 's1', parentId: 'toolbar', kind: 'bookmark', title: 'B1', url: 'https://b1.example/', position: 0, updatedAt: 1000 },
      { id: 's2', parentId: 'toolbar', kind: 'bookmark', title: 'B2', url: 'https://b2.example/', position: 1, updatedAt: 1000 },
    ],
    tombstones: [],
    orderKeys: { s1: '000010', s2: '000020' },
  };
  const map = {
    entries: {
      s1: { syncedId: 's1', browserId: 'b1', kind: 'bookmark', parentId: 'toolbar', title: 'B1', url: 'https://b1.example/', position: 0, updatedAt: 1000 },
      s2: { syncedId: 's2', browserId: 'b2', kind: 'bookmark', parentId: 'toolbar', title: 'B2', url: 'https://b2.example/', position: 1, updatedAt: 1000 },
    },
    tombstones: [],
    orderKeys: { s1: '000010', s2: '000020' },
  };
  await applyBookmarksToBrowser(api, merged, map, { s1: 'b1', s2: 'b2' }, 'merge');
  assert.deepEqual(
    tb().map((x) => x.id),
    ['b1', 'sep1', 'b2'],
    'separator stays between synced sibling slots instead of getting pushed to the end',
  );
});

test('remotely deleted folder holding a bookmarklet stays local without resurrecting as an empty folder', async () => {
  const { applyBookmarksToBrowser, mergeBookmarkTrees, readLocalBookmarks } = await import('../.test-build/sync/bookmarks.js');
  const tree = [
    {
      id: 'root________',
      title: '',
      children: [
        {
          id: 'toolbar_____',
          parentId: 'root________',
          title: 'Bookmarks Toolbar',
          children: [
            {
              id: 'f1',
              parentId: 'toolbar_____',
              title: 'Scripts',
              index: 0,
              children: [
                { id: 'b1', parentId: 'f1', title: 'Docs', url: 'https://docs.example/', index: 0 },
                { id: 'bmlet1', parentId: 'f1', title: 'Run', url: 'javascript:alert(1)', index: 1 },
              ],
            },
          ],
        },
        { id: 'unfiled_____', parentId: 'root________', title: 'Other Bookmarks', children: [] },
        { id: 'menu________', parentId: 'root________', title: 'Bookmarks Menu', children: [] },
      ],
    },
  ];
  const findParentList = (nodes, id) => {
    for (const n of nodes) {
      if (n.children) {
        const idx = n.children.findIndex((c) => c.id === id);
        if (idx >= 0) return { list: n.children, idx };
        const nested = findParentList(n.children, id);
        if (nested) return nested;
      }
    }
    return null;
  };
  let creates = 0;
  const api = {
    async getTree() { return structuredClone(tree); },
    async create(d) { creates += 1; return { id: `c-${creates}`, ...d }; },
    async update(id, c) { const f = findParentList(tree, id); if (f) Object.assign(f.list[f.idx], c); return f?.list[f.idx]; },
    async move(id) { return { id }; },
    async remove(id) { const f = findParentList(tree, id); if (f) f.list.splice(f.idx, 1); },
    async removeTree(id) { const f = findParentList(tree, id); if (f) f.list.splice(f.idx, 1); },
  };
  const localMap = {
    entries: {
      sf1: { syncedId: 'sf1', browserId: 'f1', kind: 'folder', parentId: 'toolbar', title: 'Scripts', position: 0, updatedAt: 1000 },
      sb1: { syncedId: 'sb1', browserId: 'b1', kind: 'bookmark', parentId: 'sf1', title: 'Docs', url: 'https://docs.example/', position: 0, updatedAt: 1000 },
    },
    tombstones: [],
    orderKeys: { sf1: '000010', sb1: '000010' },
  };
  const remoteEmpty = {
    items: [],
    tombstones: [
      { id: 'sf1', deletedAt: 2000 },
      { id: 'sb1', deletedAt: 2000 },
    ],
    orderKeys: {},
  };

  const afterApply = await applyBookmarksToBrowser(api, remoteEmpty, localMap, { sf1: 'f1', sb1: 'b1' }, 'merge');
  const f1Node = tree[0].children[0].children.find((n) => n.id === 'f1');
  assert.ok(f1Node, 'folder holding bookmarklet stays in browser');
  assert.deepEqual(f1Node.children.map((c) => c.id), ['bmlet1'], 'synced child removed while bookmarklet remains');

  const afterRead = await readLocalBookmarks(api, afterApply, 3000);
  assert.equal(afterRead.payload.items.length, 0, 'retained bookmarklet-only folder must not re-emit as a new empty folder');

  const remerged = await mergeBookmarkTrees(afterRead.payload, remoteEmpty, null, { mode: 'merge', now: 3500 });
  assert.equal(remerged.payload.items.length, 0, 'second sync produces zero resurrected folders');
  await applyBookmarksToBrowser(api, remerged.payload, afterApply, afterRead.browserIdBySyncedId, 'merge');
  assert.equal(creates, 0, 'zero folders re-created on second sync');

  // If the user later adds a syncable http(s) bookmark inside that retained folder, it syncs normally.
  f1Node.children.push({ id: 'b2', parentId: 'f1', title: 'Added', url: 'https://added.example/', index: 1 });
  const afterAdd = await readLocalBookmarks(api, afterApply, 4000);
  assert.equal(afterAdd.payload.items.some((it) => it.kind === 'folder' && it.title === 'Scripts'), true, 'folder emits again once it holds a syncable bookmark');
  assert.equal(afterAdd.payload.items.some((it) => it.kind === 'bookmark' && it.url === 'https://added.example/'), true, 'new syncable bookmark inside retained folder emits');
});

test('mid-sync bookmark failure after remote upload does not erase remote bookmarks on retry', async () => {
  const { createSyncCoordinator } = await import('../.test-build/sync/coordinator.js');
  const { deriveMasterKey } = await import('../.test-build/sync/crypto.js');
  const { createEmptySyncState } = await import('../.test-build/sync/types.js');
  const { createDefaultDoc } = await import('../.test-build/data/defaults.js');
  const { addDial } = await import('../.test-build/data/ops.js');

  const key = await deriveMasterKey('mid-sync-bm-fail-retry-key!');
  let remoteText = '';
  const handle = {
    name: 'sync.fntsync',
    async queryPermission() { return 'granted'; },
    async requestPermission() { return 'granted'; },
    async getFile() { return { size: remoteText.length, async text() { return remoteText; } }; },
    async createWritable() {
      let buf = '';
      return { async write(c) { buf += String(c); }, async close() { remoteText = buf; }, async abort() {} };
    },
  };

  const makeBmApi = (initial) => {
    const tree = [{
      id: '0', title: '', children: [
        { id: '1', parentId: '0', title: 'Bookmarks Bar', children: structuredClone(initial) },
        { id: '2', parentId: '0', title: 'Other Bookmarks', children: [] },
      ],
    }];
    let seq = 100;
    let failTitle = null;
    const find = (nodes, id) => {
      for (const n of nodes) {
        if (n.id === id) return n;
        if (n.children) { const hit = find(n.children, id); if (hit) return hit; }
      }
      return null;
    };
    const remove = (nodes, id) => {
      for (const n of nodes) {
        if (!n.children) continue;
        const i = n.children.findIndex((c) => c.id === id);
        if (i >= 0) { n.children.splice(i, 1); return true; }
        if (remove(n.children, id)) return true;
      }
      return false;
    };
    return {
      setFailTitle(t) { failTitle = t; },
      barTitles() { return tree[0].children[0].children.map((c) => c.title); },
      async getTree() { return structuredClone(tree); },
      async create(d) {
        if (failTitle && d.title === failTitle) throw new Error('Simulated bookmark apply failure');
        const p = find(tree, d.parentId);
        const node = { id: `bm-${++seq}`, parentId: d.parentId, title: d.title ?? '', ...(d.url ? { url: d.url } : { children: [] }) };
        p.children.splice(d.index ?? p.children.length, 0, node);
        return structuredClone(node);
      },
      async update(id, c) { const n = find(tree, id); if (n) Object.assign(n, c); return structuredClone(n); },
      async move(id) { return { id }; },
      async remove(id) { remove(tree, id); },
      async removeTree(id) { remove(tree, id); },
    };
  };

  let docA = createDefaultDoc();
  let stateA = { ...createEmptySyncState(), fileEnabled: true, bookmarksEnabled: true, bookmarksInitialized: true, primaryRoute: 'file' };
  let mapA = { entries: {}, tombstones: [], orderKeys: {} };
  const bmA = makeBmApi([{ id: 'a1', parentId: '1', title: 'Shared', url: 'https://shared.example/' }]);

  let docB = structuredClone(docA);
  let stateB = { ...createEmptySyncState(), fileEnabled: true, bookmarksEnabled: true, bookmarksInitialized: true, primaryRoute: 'file' };
  let mapB = { entries: {}, tombstones: [], orderKeys: {} };
  const bmB = makeBmApi([{ id: 'b1', parentId: '1', title: 'Shared', url: 'https://shared.example/' }]);

  let failReplaceA = false;
  const coordA = createSyncCoordinator({
    getDoc: () => docA,
    replaceDoc: async (d) => { if (failReplaceA) return false; docA = structuredClone(d); return true; },
    loadState: async () => structuredClone(stateA),
    saveState: async (s) => { stateA = structuredClone(s); },
    getHandle: async () => handle,
    getBookmarksApi: () => bmA,
    loadBookmarksMap: async () => structuredClone(mapA),
    saveBookmarksMap: async (m) => { mapA = structuredClone(m); },
  });
  const coordB = createSyncCoordinator({
    getDoc: () => docB,
    replaceDoc: async (d) => { docB = structuredClone(d); return true; },
    loadState: async () => structuredClone(stateB),
    saveState: async (s) => { stateB = structuredClone(s); },
    getHandle: async () => handle,
    getBookmarksApi: () => bmB,
    loadBookmarksMap: async () => structuredClone(mapB),
    saveBookmarksMap: async (m) => { mapB = structuredClone(m); },
  });

  await coordA.runFileSync(key);
  await coordB.runFileSync(key);
  await bmB.create({ parentId: '1', title: 'RemoteBM', url: 'https://remote-bm.example/' });
  await coordB.runFileSync(key);

  addDial(docA, 'https://local-a.example/', 'LocalA');
  bmA.setFailTitle('RemoteBM');
  const firstFail = await coordA.runFileSync(key);
  assert.equal(firstFail.ok, false, 'first sync fails when bookmark create throws');
  assert.equal(stateA.pendingRemoteApply, true, 'checkpoint marks pendingRemoteApply while local apply is incomplete');

  bmA.setFailTitle(null);
  const retry = await coordA.runFileSync(key);
  assert.equal(retry.ok, true, 'retry sync succeeds');
  assert.equal(stateA.pendingRemoteApply ?? false, false, 'pendingRemoteApply clears after retry completes');
  await coordB.runFileSync(key);

  assert.equal(bmA.barTitles().includes('RemoteBM'), true, 'Browser A receives RemoteBM on retry instead of erasing it');
  assert.equal(bmB.barTitles().includes('RemoteBM'), true, 'Browser B keeps RemoteBM after re-sync');

  // Verify replaceDoc returning false after remote write keeps uploadedCheckpoint instead of reverting to stale state.
  addDial(docB, 'https://remote-dial-2.example/', 'RemoteDial2');
  await coordB.runFileSync(key);
  addDial(docA, 'https://local-a-2.example/', 'LocalA2');
  const genBefore = stateA.lastGeneration;
  failReplaceA = true;
  const failDoc = await coordA.runFileSync(key);
  assert.equal(failDoc.ok, false);
  assert.ok(stateA.lastGeneration > genBefore, 'uploaded generation is preserved when local replaceDoc returns false');
  assert.equal(stateA.pendingRemoteApply, true, 'pendingRemoteApply stays true when local replaceDoc fails');
  failReplaceA = false;
  const recoverDoc = await coordA.runFileSync(key);
  assert.equal(recoverDoc.ok, true);
  assert.equal(docA.dials.some((d) => d.title === 'RemoteDial2'), true, 'remote dial survives retry after replaceDoc failure');
});

test('retained bookmarklet folder prunes active ids on push, keeps moved empty synced subfolders, and reuses folder on Replace undo', async () => {
  const { createSyncCoordinator } = await import('../.test-build/sync/coordinator.js');
  const { deriveMasterKey } = await import('../.test-build/sync/crypto.js');
  const { createEmptySyncState } = await import('../.test-build/sync/types.js');
  const { createDefaultDoc } = await import('../.test-build/data/defaults.js');
  const { readLocalBookmarks } = await import('../.test-build/sync/bookmarks.js');

  const key = await deriveMasterKey('retained-folder-lifecycle-key!');
  let remoteText = '';
  const handle = {
    name: 'sync.fntsync',
    async queryPermission() { return 'granted'; },
    async requestPermission() { return 'granted'; },
    async getFile() { return { size: remoteText.length, async text() { return remoteText; } }; },
    async createWritable() {
      let buf = '';
      return { async write(c) { buf += String(c); }, async close() { remoteText = buf; }, async abort() {} };
    },
  };

  // Case 1: Adding a syncable bookmark into a retained folder and pushing must prune its id from retainedUnsyncedFolderIds.
  const tree = [{
    id: '0', title: '', children: [
      {
        id: '1', parentId: '0', title: 'Bookmarks Bar', children: [
          {
            id: 'f1', parentId: '1', title: 'Scripts', children: [
              { id: 'js1', parentId: 'f1', title: 'JS', url: 'javascript:alert(1)' },
              { id: 'b2', parentId: 'f1', title: 'Added', url: 'https://added.example/' },
            ],
          },
        ],
      },
      { id: '2', parentId: '0', title: 'Other Bookmarks', children: [] },
    ],
  }];
  let seq = 10;
  const find = (nodes, id) => {
    for (const n of nodes) {
      if (n.id === id) return n;
      if (n.children) { const hit = find(n.children, id); if (hit) return hit; }
    }
    return null;
  };
  const remove = (nodes, id) => {
    for (const n of nodes) {
      if (!n.children) continue;
      const i = n.children.findIndex((c) => c.id === id);
      if (i >= 0) { n.children.splice(i, 1); return true; }
      if (remove(n.children, id)) return true;
    }
    return false;
  };
  const bmApi = {
    async getTree() { return structuredClone(tree); },
    async create(d) {
      const p = find(tree, d.parentId);
      const node = { id: `c-${++seq}`, parentId: d.parentId, title: d.title ?? '', ...(d.url ? { url: d.url } : { children: [] }) };
      p.children.splice(d.index ?? p.children.length, 0, node);
      return structuredClone(node);
    },
    async update(id, c) { const n = find(tree, id); if (n) Object.assign(n, c); return structuredClone(n); },
    async move(id, dest) {
      const node = find(tree, id);
      if (node) {
        remove(tree, id);
        const p = find(tree, dest.parentId);
        node.parentId = dest.parentId;
        p.children.splice(dest.index ?? p.children.length, 0, node);
      }
      return { id };
    },
    async remove(id) { remove(tree, id); },
    async removeTree(id) { remove(tree, id); },
  };

  let doc = createDefaultDoc();
  let state = { ...createEmptySyncState(), fileEnabled: true, bookmarksEnabled: true, bookmarksInitialized: true, primaryRoute: 'file' };
  let map = { entries: {}, tombstones: [], orderKeys: {}, retainedUnsyncedFolderIds: ['f1'] };
  const coord = createSyncCoordinator({
    getDoc: () => doc,
    replaceDoc: async (d) => { doc = structuredClone(d); return true; },
    loadState: async () => structuredClone(state),
    saveState: async (s) => { state = structuredClone(s); },
    getHandle: async () => handle,
    getBookmarksApi: () => bmApi,
    loadBookmarksMap: async () => structuredClone(map),
    saveBookmarksMap: async (m) => { map = structuredClone(m); },
  });

  const pushRes = await coord.runFileSync(key);
  assert.equal(pushRes.ok, true);
  assert.equal((map.retainedUnsyncedFolderIds ?? []).includes('f1'), false, 'reactivated folder pruned from retainedUnsyncedFolderIds on push');

  // Delete the added bookmark while keeping Scripts folder: must NOT tombstone Scripts.
  tree[0].children[0].children[0].children.pop();
  const f1Entry = Object.values(map.entries).find((e) => e.browserId === 'f1');
  const afterDelRead = await readLocalBookmarks(bmApi, map, Date.now() + 5000);
  assert.equal(afterDelRead.payload.tombstones.some((t) => t.id === f1Entry.syncedId), false, 'intact folder must not be tombstoned when its bookmark is deleted');

  // Case 2: Moving a synced empty subfolder inside a retained folder must keep emitting and not tombstone the subfolder.
  const subTree = [{
    id: '0', title: '', children: [
      {
        id: '1', parentId: '0', title: 'Bookmarks Bar', children: [
          {
            id: 'f-ret', parentId: '1', title: 'Retained', children: [
              { id: 'js2', parentId: 'f-ret', title: 'JS', url: 'javascript:void(0)' },
              { id: 'sub-empty', parentId: 'f-ret', title: 'SyncedEmpty', children: [] },
            ],
          },
        ],
      },
      { id: '2', parentId: '0', title: 'Other Bookmarks', children: [] },
    ],
  }];
  const subApi = { async getTree() { return structuredClone(subTree); } };
  const subMap = {
    entries: {
      'bmf-sub': { syncedId: 'bmf-sub', browserId: 'sub-empty', kind: 'folder', parentId: 'toolbar', title: 'SyncedEmpty', position: 0, updatedAt: 1000 },
    },
    tombstones: [],
    orderKeys: { 'bmf-sub': '000010' },
    retainedUnsyncedFolderIds: ['f-ret'],
  };
  const subSnap = await readLocalBookmarks(subApi, subMap, 2000);
  assert.equal(subSnap.payload.items.some((i) => i.id === 'bmf-sub'), true, 'synced empty subfolder inside retained folder stays emitted');
  assert.equal(subSnap.payload.tombstones.some((t) => t.id === 'bmf-sub'), false, 'synced empty subfolder inside retained folder is not tombstoned');

  // Case 3: Undo of first-sync Replace with a bookmarklet folder must reuse existing folder instead of duplicating it.
  let docU = createDefaultDoc();
  let stateU = { ...createEmptySyncState(), fileEnabled: true, bookmarksEnabled: true, bookmarksInitialized: false, primaryRoute: 'file' };
  let mapU = { entries: {}, tombstones: [], orderKeys: {} };
  const treeU = [{
    id: '0', title: '', children: [
      {
        id: '1', parentId: '0', title: 'Bookmarks Bar', children: [
          {
            id: 'f-bmlet', parentId: '1', title: 'Tools', children: [
              { id: 'js3', parentId: 'f-bmlet', title: 'Clip', url: 'javascript:alert(2)' },
              { id: 'b-tool', parentId: 'f-bmlet', title: 'ToolSite', url: 'https://tool.example/' },
            ],
          },
        ],
      },
      { id: '2', parentId: '0', title: 'Other Bookmarks', children: [] },
    ],
  }];
  let uSeq = 1;
  const findU = (nodes, id) => {
    for (const n of nodes) {
      if (n.id === id) return n;
      if (n.children) { const hit = findU(n.children, id); if (hit) return hit; }
    }
    return null;
  };
  const removeU = (nodes, id) => {
    for (const n of nodes) {
      if (!n.children) continue;
      const i = n.children.findIndex((c) => c.id === id);
      if (i >= 0) { n.children.splice(i, 1); return true; }
      if (removeU(n.children, id)) return true;
    }
    return false;
  };
  const bmApiU = {
    async getTree() { return structuredClone(treeU); },
    async create(d) {
      const p = findU(treeU, d.parentId);
      const node = { id: `u-${++uSeq}`, parentId: d.parentId, title: d.title ?? '', ...(d.url ? { url: d.url } : { children: [] }) };
      p.children.splice(d.index ?? p.children.length, 0, node);
      return structuredClone(node);
    },
    async update(id, c) { const n = findU(treeU, id); if (n) Object.assign(n, c); return structuredClone(n); },
    async move(id) { return { id }; },
    async remove(id) { removeU(treeU, id); },
    async removeTree(id) { removeU(treeU, id); },
  };
  // Remote currently holds remoteText from pushRes (does not contain Tools folder).
  const coordU = createSyncCoordinator({
    getDoc: () => docU,
    replaceDoc: async (d) => { docU = structuredClone(d); return true; },
    loadState: async () => structuredClone(stateU),
    saveState: async (s) => { stateU = structuredClone(s); },
    getHandle: async () => handle,
    getBookmarksApi: () => bmApiU,
    loadBookmarksMap: async () => structuredClone(mapU),
    saveBookmarksMap: async (m) => { mapU = structuredClone(m); },
  });
  const repRes = await coordU.runFileSync(key, 'file', { firstSyncMode: 'replace', bookmarksFirstSyncMode: 'replace' });
  assert.equal(repRes.ok, true);
  assert.equal(coordU.canUndo(), true);
  const undoRes = await coordU.undoLastMerge();
  assert.equal(undoRes.ok, true);
  const toolsFolders = treeU[0].children[0].children.filter((n) => n.title === 'Tools');
  assert.equal(toolsFolders.length, 1, 'Replace undo reuses retained bookmarklet folder instead of creating a duplicate');
  assert.equal(toolsFolders[0].children.some((c) => c.title === 'ToolSite'), true, 'restored bookmark returns inside existing Tools folder');
});

test('validateSyncBookmarksPayload rejects dangerous prototype IDs and computeBookmarkHashes uses null-prototype map', async () => {
  const { validateSyncBookmarksPayload, computeBookmarkHashes } = await import('../.test-build/sync/bookmarks.js');
  const validated = validateSyncBookmarksPayload({
    items: [
      { id: '__proto__', parentId: 'toolbar', kind: 'bookmark', title: 'Bad1', url: 'https://bad1.example/', position: 0, updatedAt: 1000 },
      { id: 'constructor', parentId: 'toolbar', kind: 'bookmark', title: 'Bad2', url: 'https://bad2.example/', position: 1, updatedAt: 1000 },
      { id: 'prototype', parentId: 'toolbar', kind: 'folder', title: 'Bad3', position: 2, updatedAt: 1000 },
      { id: 'bm-safe', parentId: 'toolbar', kind: 'bookmark', title: 'Safe', url: 'https://safe.example/', position: 3, updatedAt: 1000 },
    ],
    tombstones: [
      { id: '__proto__', deletedAt: 1000 },
      { id: 'bm-gone', deletedAt: 1000 },
    ],
    orderKeys: { __proto__: '000010', 'bm-safe': '000010' },
  });
  assert.equal(validated.ok, true);
  assert.deepEqual(validated.payload.items.map((i) => i.id), ['bm-safe'], 'dangerous prototype bookmark IDs dropped');
  assert.deepEqual(validated.payload.tombstones.map((t) => t.id), ['bm-gone'], 'dangerous prototype tombstone IDs dropped');
  const hashes = await computeBookmarkHashes(validated.payload.items);
  assert.equal(Object.getPrototypeOf(hashes), null, 'bookmark hash map uses null prototype');
});

test('bookmark apply keeps Firefox separator at exact slot across reverse reorder and retains deferred deleted folder holding a separator', async () => {
  const { applyBookmarksToBrowser, readLocalBookmarks } = await import('../.test-build/sync/bookmarks.js');
  const tree = [{
    id: 'root________',
    title: '',
    children: [
      {
        id: 'toolbar_____',
        parentId: 'root________',
        title: 'Bookmarks Toolbar',
        children: [
          { id: 'bA', parentId: 'toolbar_____', title: 'A', url: 'https://a.example/', index: 0 },
          { id: 'sep1', parentId: 'toolbar_____', title: '', type: 'separator', index: 1 },
          { id: 'bB', parentId: 'toolbar_____', title: 'B', url: 'https://b.example/', index: 2 },
          { id: 'bC', parentId: 'toolbar_____', title: 'C', url: 'https://c.example/', index: 3 },
          {
            id: 'fDel',
            parentId: 'toolbar_____',
            title: 'DeletedWithSep',
            index: 4,
            children: [
              { id: 'sepInDel', parentId: 'fDel', title: '', type: 'separator', index: 0 },
              { id: 'bSurvive', parentId: 'fDel', title: 'MovedOut', url: 'https://survive.example/', index: 1 },
            ],
          },
        ],
      },
      { id: 'unfiled_____', parentId: 'root________', title: 'Other Bookmarks', children: [] },
      { id: 'menu________', parentId: 'root________', title: 'Bookmarks Menu', children: [] },
    ],
  }];
  const findParent = (nodes, id) => {
    for (const n of nodes) {
      if (n.children) {
        const idx = n.children.findIndex((c) => c.id === id);
        if (idx >= 0) return { parent: n, idx };
        const sub = findParent(n.children, id);
        if (sub) return sub;
      }
    }
    return null;
  };
  const findNode = (nodes, id) => {
    for (const n of nodes) {
      if (n.id === id) return n;
      if (n.children) { const sub = findNode(n.children, id); if (sub) return sub; }
    }
    return null;
  };
  const api = {
    async getTree() { return structuredClone(tree); },
    async create(d) { return { id: `c-${Date.now()}`, ...d }; },
    async update(id, c) { const n = findNode(tree, id); if (n) Object.assign(n, c); return structuredClone(n); },
    async move(id, dest) {
      const found = findParent(tree, id);
      const targetParent = findNode(tree, dest.parentId);
      if (found && targetParent) {
        const [item] = found.parent.children.splice(found.idx, 1);
        item.parentId = dest.parentId;
        targetParent.children.splice(dest.index ?? targetParent.children.length, 0, item);
      }
      return { id };
    },
    async remove(id) { const f = findParent(tree, id); if (f) f.parent.children.splice(f.idx, 1); },
    async removeTree(id) { const f = findParent(tree, id); if (f) f.parent.children.splice(f.idx, 1); },
  };
  const merged = {
    items: [
      { id: 'sC', parentId: 'toolbar', kind: 'bookmark', title: 'C', url: 'https://c.example/', position: 0, updatedAt: 2000 },
      { id: 'sB', parentId: 'toolbar', kind: 'bookmark', title: 'B', url: 'https://b.example/', position: 1, updatedAt: 2000 },
      { id: 'sA', parentId: 'toolbar', kind: 'bookmark', title: 'A', url: 'https://a.example/', position: 2, updatedAt: 2000 },
      { id: 'sSurvive', parentId: 'other', kind: 'bookmark', title: 'MovedOut', url: 'https://survive.example/', position: 0, updatedAt: 2000 },
    ],
    tombstones: [{ id: 'sDel', deletedAt: 2000 }],
    orderKeys: { sC: '000010', sB: '000020', sA: '000030', sSurvive: '000010' },
  };
  const localMap = {
    entries: {
      sA: { syncedId: 'sA', browserId: 'bA', kind: 'bookmark', parentId: 'toolbar', title: 'A', url: 'https://a.example/', position: 0, updatedAt: 1000 },
      sB: { syncedId: 'sB', browserId: 'bB', kind: 'bookmark', parentId: 'toolbar', title: 'B', url: 'https://b.example/', position: 1, updatedAt: 1000 },
      sC: { syncedId: 'sC', browserId: 'bC', kind: 'bookmark', parentId: 'toolbar', title: 'C', url: 'https://c.example/', position: 2, updatedAt: 1000 },
      sDel: { syncedId: 'sDel', browserId: 'fDel', kind: 'folder', parentId: 'toolbar', title: 'DeletedWithSep', position: 3, updatedAt: 1000 },
      sSurvive: { syncedId: 'sSurvive', browserId: 'bSurvive', kind: 'bookmark', parentId: 'sDel', title: 'MovedOut', url: 'https://survive.example/', position: 0, updatedAt: 1000 },
    },
    tombstones: [],
    orderKeys: { sA: '000010', sB: '000020', sC: '000030', sDel: '000040', sSurvive: '000010' },
  };
  const nextMap = await applyBookmarksToBrowser(
    api,
    merged,
    localMap,
    { sA: 'bA', sB: 'bB', sC: 'bC', sDel: 'fDel', sSurvive: 'bSurvive' },
    'merge',
  );
  const tbIds = tree[0].children[0].children.map((x) => x.id);
  assert.equal(tbIds.indexOf('sep1'), 1, `separator must stay at index 1, got [${tbIds.join(', ')}]`);
  assert.deepEqual(tbIds.filter((id) => ['bC', 'bB', 'bA'].includes(id)), ['bC', 'bB', 'bA'], 'synced bookmarks reordered to [C, B, A]');

  // Deferred folder fDel still holds sepInDel so it stayed local: must be marked retained and NOT resurrect on next read.
  const nextRead = await readLocalBookmarks(api, nextMap, 3000);
  assert.equal(nextRead.payload.items.some((i) => i.title === 'DeletedWithSep'), false, 'deferred deleted folder holding only a separator must not resurrect');
});
