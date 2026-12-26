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

test('Group C: merge both trees, idempotent second sync (zero duplicates even with same titles), delete propagates, folder order preserved', async () => {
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

test('Group C: Replace makes exact copy of synced bookmark tree', async () => {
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

test('Group C: turning toggle OFF stops both directions and deletes nothing locally or remotely', async () => {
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

test('Group C: oversized tree (> 20,000 items) refused, non-http(s) URLs dropped inbound, and 1.2.0 envelope without bookmarks merges cleanly', async () => {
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
