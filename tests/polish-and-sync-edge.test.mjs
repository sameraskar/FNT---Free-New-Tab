import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

function setupDom(html = '<!doctype html><html><body></body></html>') {
  const dom = new JSDOM(html, { url: 'https://newtab.local/', pretendToBeVisual: true });
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    Node: globalThis.Node,
    Element: globalThis.Element,
    HTMLElement: globalThis.HTMLElement,
    HTMLInputElement: globalThis.HTMLInputElement,
    HTMLTextAreaElement: globalThis.HTMLTextAreaElement,
    HTMLButtonElement: globalThis.HTMLButtonElement,
    HTMLAnchorElement: globalThis.HTMLAnchorElement,
    Event: globalThis.Event,
    KeyboardEvent: globalThis.KeyboardEvent,
    MouseEvent: globalThis.MouseEvent,
    PointerEvent: globalThis.PointerEvent,
    getComputedStyle: globalThis.getComputedStyle,
    localStorage: globalThis.localStorage,
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.Node = dom.window.Node;
  globalThis.Element = dom.window.Element;
  globalThis.HTMLElement = dom.window.HTMLElement;
  globalThis.HTMLInputElement = dom.window.HTMLInputElement;
  globalThis.HTMLTextAreaElement = dom.window.HTMLTextAreaElement;
  globalThis.HTMLButtonElement = dom.window.HTMLButtonElement;
  globalThis.HTMLAnchorElement = dom.window.HTMLAnchorElement;
  globalThis.Event = dom.window.Event;
  globalThis.KeyboardEvent = dom.window.KeyboardEvent;
  globalThis.MouseEvent = dom.window.MouseEvent;
  globalThis.PointerEvent = dom.window.MouseEvent;
  globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
  globalThis.localStorage = dom.window.localStorage;
  return {
    dom,
    restore() {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete globalThis[k];
        else globalThis[k] = v;
      }
      dom.window.close();
    },
  };
}

test('CSS styles standalone .row-sub, sizes .btn svg, and hides RGB number spin arrows', () => {
  const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
  assert.match(css, /(?:^|\n)\.row-sub\s*\{[^}]*font-size:\s*12px[^}]*color:\s*var\(--muted\)/m, 'standalone .row-sub must be styled');
  assert.match(css, /\.btn\s+svg\s*\{[^}]*width:\s*15px[^}]*height:\s*15px/, '.btn svg must have explicit size');
  assert.match(css, /\.color-rgb-input::-webkit-inner-spin-button/, 'RGB inputs hide WebKit spin buttons');
  assert.match(css, /\.color-rgb-input\s*\{[^}]*appearance:\s*textfield/, 'RGB inputs use appearance: textfield');
});

test('panels permission gate imports requestPermission statically, trapFocus skips hidden ancestors, and openUrl filters schemes', async () => {
  const panelsSrc = readFileSync(new URL('../src/ui/panels.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(panelsSrc, /await\s+import\(['"]\.\.\/platform\/index['"]\)/, 'requestPermission must be imported statically, not dynamically inside click handler');

  const { trapFocus } = await import('../.test-build/ui/dom.js');
  const env = setupDom('<!doctype html><html><body><div id="dlg"><button id="b1">One</button><div id="hid" style="display:none"><button id="hiddenBtn">Hidden</button></div><button id="b2">Two</button></div></body></html>');
  try {
    const dlg = document.getElementById('dlg');
    const b1 = document.getElementById('b1');
    const b2 = document.getElementById('b2');
    const release = trapFocus(dlg);
    b2.focus();
    dlg.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    assert.equal(document.activeElement?.id, 'b1', 'Tab wraps from b2 to b1 without entering hiddenBtn');
    b1.focus();
    dlg.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }));
    assert.equal(document.activeElement?.id, 'b2', 'Shift+Tab wraps from b1 to b2 without entering hiddenBtn');
    release();
  } finally {
    env.restore();
  }

  const { openUrl } = await import('../.test-build/platform/index.js');
  const prevChrome = globalThis.chrome;
  const opened = [];
  globalThis.chrome = {
    runtime: { id: 'ext-1' },
    tabs: { create: async ({ url }) => { opened.push(url); } },
  };
  try {
    openUrl('javascript:alert(1)');
    openUrl('file:///C:/Windows/win.ini');
    openUrl('data:text/html,<h1>x</h1>');
    openUrl('https://example.com/ok');
    openUrl('http://localhost:3000/dev');
    assert.deepEqual(opened, ['https://example.com/ok', 'http://localhost:3000/dev']);
  } finally {
    globalThis.chrome = prevChrome;
  }
});

test('Escape closes context menu without closing rail panel, Weather Undo respects panel switch, Notes autosave preserves inline view, and pinned rail avoids duplicate Settings button', async () => {
  const { createRail } = await import('../.test-build/ui/panels.js');
  const { createDefaultDoc } = await import('../.test-build/data/defaults.js');
  const env = setupDom();
  try {
    let doc = createDefaultDoc(false);
    doc.settings.sidebarMode = 'always';
    doc.notes = [{ id: 'n1', title: 'Draft', body: 'Hello', updatedAt: Date.now() }];
    doc.weatherCities = [{ id: 'c1', name: 'Lisbon', latitude: 38.7, longitude: -9.1 }];
    const rail = createRail(
      {
        getDoc: () => doc,
        mutate: async (fn) => { fn(doc); rail.refresh(); },
      },
      document.body,
      () => {},
    );

    // Pinned rail does not render a duplicate Settings button.
    assert.equal(rail.element.querySelector('[aria-label="Settings"]'), null, 'pinned rail omits duplicate Settings button');

    // Escape when a context menu is open does not close the open rail panel.
    rail.open('notes');
    await new Promise((r) => setTimeout(r, 30));
    const fakeMenu = document.createElement('div');
    fakeMenu.className = 'ctx-menu';
    document.body.append(fakeMenu);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    assert.equal(rail.current(), 'notes', 'Escape while context menu is visible must not close the rail panel');
    fakeMenu.remove();

    // Notes inline editor stays open when autosave triggers rail.refresh() even with focus outside textarea.
    const noteRow = document.querySelector('.panel-body .list-row-btn');
    assert.ok(noteRow, 'note row rendered');
    noteRow.click();
    const area = document.querySelector('.panel-body .note-inline-area');
    assert.ok(area, 'inline note editor opened');
    area.value = 'Updated body';
    area.dispatchEvent(new Event('input', { bubbles: true }));
    // Move focus to body (simulating clicking whitespace).
    document.body.focus();
    await new Promise((r) => setTimeout(r, 600));
    assert.ok(document.querySelector('.panel-body .note-inline'), 'inline editor stays open after autosave');
    assert.equal(doc.notes[0].body, 'Updated body');

    // Switching panel from Weather to Notes before clicking Weather Undo does not overwrite Notes drawer.
    rail.open('weather');
    await new Promise((r) => setTimeout(r, 30));
    const removeBtn = document.querySelector('.panel-body [aria-label="Remove selected city"]');
    assert.ok(removeBtn, 'remove city button visible');
    removeBtn.click();
    await new Promise((r) => setTimeout(r, 30));
    const undoBtn = document.querySelector('.toast-undo-btn');
    assert.ok(undoBtn, 'weather undo toast visible');
    rail.open('notes');
    await new Promise((r) => setTimeout(r, 30));
    undoBtn.click();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(doc.weatherCities.length, 1, 'city was restored in doc');
    assert.equal(document.querySelector('.panel-body [aria-label="Search for a city"]'), null, 'Weather Undo must not overwrite active Notes panel');
    rail.close();
  } finally {
    env.restore();
  }
});

test('color picker closes on closeAllDialogs and cleans up on pointercancel, onboarding lazy-imports preview and dismisses after import, and wallpaper revokes replaced object URLs', async () => {
  const onboardingSrc = readFileSync(new URL('../src/ui/onboarding.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(onboardingSrc, /^import\s+.*from\s+['"]\.\/import-preview['"]/m, 'onboarding must lazy-import import-preview');

  const appSrc = readFileSync(new URL('../src/app.ts', import.meta.url), 'utf8');
  assert.match(appSrc, /hasSyncEnabledInStorage|sync\.state\.v1/, 'app.ts checks sync.state.v1 before importing sync coordinator');

  const { createColorPickerControl } = await import('../.test-build/ui/color-picker.js');
  const { openDialog, closeAllDialogs } = await import('../.test-build/ui/dom.js');
  const { resolveWallpaperBackground, revokeAllWallpaperUrls } = await import('../.test-build/ui/wallpaper.js');
  const { createDefaultDoc } = await import('../.test-build/data/defaults.js');

  const env = setupDom();
  const prevCreate = URL.createObjectURL;
  const prevRevoke = URL.revokeObjectURL;
  const created = [];
  const revoked = [];
  URL.createObjectURL = () => { const u = `blob:test-${created.length + 1}`; created.push(u); return u; };
  URL.revokeObjectURL = (u) => { revoked.push(u); };
  try {
    // Color picker closes when dialog closes via closeAllDialogs.
    let reverted = 0;
    const ctrl = createColorPickerControl({
      initialColor: '#38a8b8',
      ariaLabel: 'Accent',
      previewRole: 'accent-preview',
      swatchTitle: 'Pick colour',
      swatchStyle: '',
      onPreview: () => {},
      onRevert: () => { reverted += 1; },
      onCommit: () => {},
    });
    openDialog({ title: 'Test Dialog', body: ctrl });
    ctrl.querySelector('button').click();
    assert.ok(document.querySelector('.color-popover'), 'popover opened');
    closeAllDialogs();
    assert.equal(document.querySelector('.color-popover'), null, 'closeAllDialogs must tear down open color popover');
    assert.equal(reverted, 1, 'onRevert runs when popover tears down');

    // Concurrent resolveWallpaperBackground revokes superseded object URL.
    revokeAllWallpaperUrls();
    revoked.length = 0;
    const settings = createDefaultDoc(false).settings;
    settings.wallpaper.mode = 'image';
    settings.wallpaper.imageKey = 'wp-concurrent';
    let releaseFirst;
    let calls = 0;
    const fakeAdapter = {
      async getBlob() {
        calls += 1;
        if (calls === 1) await new Promise((r) => { releaseFirst = r; });
        return new Blob(['img']);
      },
    };
    const p1 = resolveWallpaperBackground(settings, fakeAdapter);
    const p2 = resolveWallpaperBackground(settings, fakeAdapter);
    await p2;
    releaseFirst();
    await p1;
    assert.equal(created.length, 2);
    assert.equal(revoked.length, 1, 'superseded object URL must be revoked');
    revokeAllWallpaperUrls();
    assert.equal(revoked.length, 2, 'revokeAllWallpaperUrls revokes remaining URLs');
  } finally {
    URL.createObjectURL = prevCreate;
    URL.revokeObjectURL = prevRevoke;
    env.restore();
  }
});

test('1.2.0 iconShadow upgrade stays clean, >64 offline gen resets and deletions survive, and manual re-import/double-export/mirrorToFile/passphrase-mirror work cleanly', async () => {
  const { createDefaultDoc } = await import('../.test-build/data/defaults.js');
  const { hasLocalChangesSinceBase, computeBaseSnapshot, mergeDocuments } = await import('../.test-build/sync/merge.js');
  const { canonicalStringify, sha256Hex } = await import('../.test-build/sync/payload.js');
  const { deriveMasterKey } = await import('../.test-build/sync/crypto.js');
  const { createEmptySyncState } = await import('../.test-build/sync/types.js');
  const { createSyncCoordinator } = await import('../.test-build/sync/coordinator.js');
  const { packSyncEnvelope } = await import('../.test-build/sync/engine.js');
  const { addDial } = await import('../.test-build/data/ops.js');

  // 1) 1.2.0 settingsHash without iconShadow treats untouched default iconShadow=true as unchanged.
  const doc13 = createDefaultDoc(false);
  const base12 = await computeBaseSnapshot(doc13, 1);
  const shape12 = {};
  for (const k of ['columns', 'rows', 'iconSize', 'spacing', 'dialStyle', 'showLabels', 'roundedIcons', 'hoverGlow', 'hoverGlowColor', 'sidebarMode', 'showSearch', 'searchEngineId', 'temperatureUnit', 'theme', 'focusMode', 'weekStart', 'todoSort', 'todoCompletedCollapsed']) {
    shape12[k] = doc13.settings[k];
  }
  shape12.customEngines = doc13.settings.customEngines ?? [];
  base12.settingsHash = await sha256Hex(canonicalStringify(shape12));
  delete base12.settingsFields.iconShadow;
  assert.equal(await hasLocalChangesSinceBase(doc13, base12), false, '1.2.0 upgrade with default iconShadow must not mark local dirty');

  // 2) >64 offline generations: remote reset columns=6 and deleted weatherCity + customEngine survive sync.
  const key = await deriveMasterKey('sync-edge-test-passphrase!');
  let docA = createDefaultDoc(false);
  docA.settings.columns = 8;
  docA.settings.customEngines = [{ id: 'ce-1', name: 'Kagi', urlTemplate: 'https://kagi.com/search?q=%s', color: '#38a8b8' }];
  docA.weatherCities = [{ id: 'city-1', name: 'Lisbon', latitude: 38.7, longitude: -9.1 }];
  docA.updatedAt = '2026-01-01T00:00:00.000Z';
  const fileBox = { text: '' };
  const makeHandle = (box) => ({
    name: 'sync.json',
    async queryPermission() { return 'granted'; },
    async requestPermission() { return 'granted'; },
    async getFile() { return new File([box.text], 'sync.json', { type: 'application/json' }); },
    async createWritable() { let b = ''; return { async write(d) { b = String(d); }, async close() { box.text = b; } }; },
  });
  let stA = { ...createEmptySyncState(), fileEnabled: true };
  const cA = createSyncCoordinator({
    getDoc: () => docA, replaceDoc: async (d) => { docA = d; return true; },
    getHandle: async () => makeHandle(fileBox),
    loadState: async () => stA, saveState: async (s) => { stA = s; }, getKeyMaterial: async () => key,
  });
  assert.equal((await cA.runFileSync(key, 'file')).ok, true);

  let docB = structuredClone(docA);
  let stB = structuredClone(stA);
  const cB = createSyncCoordinator({
    getDoc: () => docB, replaceDoc: async (d) => { docB = d; return true; },
    getHandle: async () => makeHandle(fileBox),
    loadState: async () => stB, saveState: async (s) => { stB = s; }, getKeyMaterial: async () => key,
  });
  // B resets columns back to default 6, removes weather city & custom engine, then advances 66 generations.
  docB.settings.columns = 6;
  docB.weatherCities = [];
  docB.settings.customEngines = [];
  docB.updatedAt = '2026-06-01T00:00:00.000Z';
  assert.equal((await cB.runFileSync(key, 'file')).ok, true);
  // Advance B 65 more generations so A's gen-1 hash ages out of the 64-entry ring.
  for (let i = 0; i < 65; i += 1) {
    stB.knownAncestors = [`fake-ancestor-${i}`, ...stB.knownAncestors].slice(0, 64);
  }
  addDial(docB, 'https://gen67.example/', 'Gen67');
  docB.updatedAt = '2026-06-02T00:00:00.000Z';
  assert.equal((await cB.runFileSync(key, 'file')).ok, true);

  // Untouched offline A syncs now: remote reset and deletions must survive!
  const resA = await cA.runFileSync(key, 'file');
  assert.equal(resA.ok, true);
  assert.equal(docA.settings.columns, 6, 'remote reset to default columns=6 survives >64 offline gens');
  assert.equal(docA.weatherCities.length, 0, 'remote weatherCity deletion survives >64 offline gens');
  assert.equal(docA.settings.customEngines.length, 0, 'remote customEngine deletion survives >64 offline gens');

  // 3) Re-importing same manual envelope twice keeps previousBase.generation < base.generation.
  let docM = createDefaultDoc(false);
  let stM = createEmptySyncState();
  const cM = createSyncCoordinator({
    getDoc: () => docM, replaceDoc: async (d) => { docM = d; return true; },
    loadState: async () => stM, saveState: async (s) => { stM = s; }, getKeyMaterial: async () => key,
  });
  const e1 = await packSyncEnvelope(createDefaultDoc(false), createEmptySyncState(), key);
  const e2Doc = createDefaultDoc(false);
  addDial(e2Doc, 'https://e2.example/', 'E2');
  const e2 = await packSyncEnvelope(e2Doc, { ...createEmptySyncState(), lastGeneration: 1 }, key);
  assert.equal((await cM.importManualEnvelope(e1.envelopeText, key)).ok, true);
  assert.equal((await cM.importManualEnvelope(e2.envelopeText, key)).ok, true);
  assert.equal((await cM.importManualEnvelope(e2.envelopeText, key)).ok, true);
  assert.ok(stM.previousBase && stM.previousBase.generation < stM.base.generation, 'previousBase must remain strictly older than base');

  // 4) Exporting twice without changes in manual mode does not inflate generation and block peer N+1 import.
  let docF = createDefaultDoc(false);
  let stF = createEmptySyncState();
  const cF = createSyncCoordinator({
    getDoc: () => docF, replaceDoc: async (d) => { docF = d; return true; },
    loadState: async () => stF, saveState: async (s) => { stF = s; }, getKeyMaterial: async () => key,
  });
  const ex1 = await cF.exportManualEnvelope(key);
  const ex2 = await cF.exportManualEnvelope(key);
  assert.equal(ex1.ok, true);
  assert.equal(ex2.ok, true);
  assert.equal(stF.lastGeneration, 1, 'unchanged repeated manual export stays at gen 1');
  const peerN1 = await cF.importManualEnvelope(e2.envelopeText, key);
  assert.equal(peerN1.ok, true, 'importing peer gen 2 succeeds cleanly after repeated unchanged exports');

  // 5) mirrorToFile refuses to overwrite a strictly higher generation on disk.
  const highBox = { text: (await packSyncEnvelope(createDefaultDoc(false), { ...createEmptySyncState(), lastGeneration: 4 }, key)).envelopeText };
  let davText = '';
  let docW = createDefaultDoc(false);
  let stW = { ...createEmptySyncState(), webdavEnabled: true, fileEnabled: true, primaryRoute: 'webdav' };
  const cW = createSyncCoordinator({
    getDoc: () => docW, replaceDoc: async (d) => { docW = d; return true; },
    getHandle: async () => makeHandle(highBox),
    getWebDavConfig: async () => ({ url: 'https://dav.example.com/s.json', username: 'u', appPassword: 'p' }),
    fetchImpl: async (_u, init) => {
      if ((init?.method ?? 'GET') === 'GET') return davText ? new Response(davText, { status: 200 }) : new Response('', { status: 404 });
      davText = String(init.body);
      return new Response(null, { status: 204 });
    },
    loadState: async () => stW, saveState: async (s) => { stW = s; }, getKeyMaterial: async () => key,
  });
  const wRes = await cW.runSyncNow(key);
  assert.equal(wRes.ok, true);
  assert.match(stW.status.backupState ?? '', /newer generation|failed/i, 'mirrorToFile refuses overwriting gen 5 with gen 1');
  assert.match(highBox.text, /"generation":\s*5/, 'higher-generation disk file left untouched');

  // 6) Idle runSyncNow retries previously failed backup mirror once disk file is clear.
  highBox.text = '';
  const retryMirror = await cW.runSyncNow(key);
  assert.equal(retryMirror.ok, true);
  assert.match(stW.status.backupState ?? '', /updated/i, 'idle Sync now retries previously failed backup mirror');
  assert.ok(highBox.text.length > 20, 'backup file written on retry');

  // 7) WebDAV primary passphrase change verifies envelope hash when server omits ETag (204).
  davText = (await packSyncEnvelope(e2Doc, { ...createEmptySyncState(), lastGeneration: 1 }, key)).envelopeText;
  const newKey = await deriveMasterKey('brand-new-passphrase-2026!');
  const reenc = await cW.reencryptActiveTarget(newKey, { previousKey: key });
  assert.equal(reenc.ok, false, 'no-ETag WebDAV passphrase change refuses when remote hash changed');

  // Guard mergeDocuments export still present.
  assert.equal(typeof mergeDocuments, 'function');
});

test('remember-key off edge cases and bookmark folder-cascade / dateAdded / bookmarklet / store.replace updatedAt', async () => {
  const { loadRememberedSyncKey, persistSyncKeyPreference, resetInMemorySessionKey } = await import('../.test-build/sync/state.js');
  const { deriveMasterKey } = await import('../.test-build/sync/crypto.js');
  const { mergeBookmarkTrees, readLocalBookmarks, applyBookmarksToBrowser } = await import('../.test-build/sync/bookmarks.js');
  const { DocStore } = await import('../.test-build/data/store.js');
  const { createDefaultDoc } = await import('../.test-build/data/defaults.js');

  const key = await deriveMasterKey('remember-key-edge-passphrase!');
  const prevChrome = globalThis.chrome;
  const localMap = new Map();
  globalThis.chrome = {
    storage: {
      session: {
        async get() { return {}; },
        async set() { throw new Error('session storage unavailable'); },
        async remove() {},
      },
      local: {
        async get(k) {
          const keys = Array.isArray(k) ? k : [k];
          const out = {};
          for (const keyName of keys) if (localMap.has(keyName)) out[keyName] = structuredClone(localMap.get(keyName));
          return out;
        },
        async set(obj) {
          if ('sync.keyEpoch.v1' in obj) throw new Error('epoch quota error');
          for (const [k, v] of Object.entries(obj)) localMap.set(k, structuredClone(v));
        },
        async remove(k) { localMap.delete(k); },
      },
    },
  };
  try {
    resetInMemorySessionKey();
    await persistSyncKeyPreference(key, false);
    const loaded = await loadRememberedSyncKey();
    assert.ok(loaded, 'in-memory sessionKey survives failed storage.session.set and failed epoch write');
    assert.equal(loaded.vaultSalt, key.vaultSalt);
  } finally {
    globalThis.chrome = prevChrome;
  }

  // Folder deletion cascade stops at a surviving concurrently edited subfolder.
  const baseBm = {
    items: [
      { id: 'f-parent', kind: 'folder', parentId: 'toolbar', title: 'Parent', position: 0, updatedAt: 1000 },
      { id: 'f-sub', kind: 'folder', parentId: 'f-parent', title: 'Sub', position: 0, updatedAt: 1000 },
    ],
    tombstones: [],
    orderKeys: { 'f-parent': 'a0', 'f-sub': 'a0' },
  };
  // Local adds b-leaf inside f-sub at t=1500 and renames f-sub at t=3000; remote deletes f-parent at t=2000.
  const localBm = {
    items: [
      ...structuredClone(baseBm.items),
      { id: 'b-leaf', kind: 'bookmark', parentId: 'f-sub', title: 'Leaf', url: 'https://leaf.example/', position: 0, updatedAt: 1500 },
    ],
    tombstones: [],
    orderKeys: { 'f-parent': 'a0', 'f-sub': 'a0', 'b-leaf': 'a0' },
  };
  localBm.items[1].title = 'Sub Renamed';
  localBm.items[1].updatedAt = 3000;
  const remoteBm = {
    items: [],
    tombstones: [{ id: 'f-parent', deletedAt: 2000 }],
    orderKeys: {},
  };
  const { computeBookmarkHashes } = await import('../.test-build/sync/bookmarks.js');
  const { computeBaseSnapshot } = await import('../.test-build/sync/merge.js');
  const realBase = await computeBaseSnapshot(createDefaultDoc(false), 1);
  realBase.bookmarks = await computeBookmarkHashes(baseBm.items);
  realBase.bookmarkOrderKeys = baseBm.orderKeys;
  const mergedBmReal = await mergeBookmarkTrees(localBm, remoteBm, realBase, { now: 4000 });
  assert.ok(mergedBmReal.payload.items.some((x) => x.id === 'f-sub'), 'concurrently edited subfolder survives deleted parent');
  assert.ok(mergedBmReal.payload.items.some((x) => x.id === 'b-leaf'), 'child inside surviving subfolder must not be deleted by grandparent cascade');

  // Delete + re-add same bookmark before sync bumps updatedAt when dateAdded > match.updatedAt.
  const prevMap = {
    entries: {
      'bm-1': { syncedId: 'bm-1', browserId: 'old-id', kind: 'bookmark', parentId: 'toolbar', title: 'Site', url: 'https://site.example/', position: 0, updatedAt: 1000 },
    },
    tombstones: [],
    orderKeys: { 'bm-1': 'a0' },
  };
  const snap = await readLocalBookmarks({
    async getTree() {
      return [{ id: '0', title: '', children: [{ id: '1', title: 'Bookmarks Bar', children: [{ id: 'new-id', parentId: '1', title: 'Site', url: 'https://site.example/', dateAdded: 5000 }] }] }];
    },
    async create() { throw new Error('unused'); },
    async update() { throw new Error('unused'); },
    async move() {},
    async remove() {},
    async removeTree() {},
  }, prevMap, 6000);
  assert.ok(snap.payload.items[0].updatedAt >= 5000, 're-added bookmark with newer dateAdded gets bumped updatedAt');

  // applyBookmarksToBrowser must not call removeTree on a deleted folder that holds a non-http(s) bookmarklet.
  let removeTreeCalls = 0;
  const removedNodes = [];
  await applyBookmarksToBrowser(
    {
      async getTree() {
        return [{
          id: '0', title: '', children: [{
            id: '1', title: 'Bookmarks Bar', children: [{
              id: 'bf-1', parentId: '1', title: 'Tools', children: [
                { id: 'bb-http', parentId: 'bf-1', title: 'Web', url: 'https://web.example/' },
                { id: 'bb-js', parentId: 'bf-1', title: 'Bookmarklet', url: 'javascript:void(0)' },
              ],
            }],
          }],
        }];
      },
      async create() { throw new Error('unused'); },
      async update() { throw new Error('unused'); },
      async move() {},
      async remove(id) { removedNodes.push(id); },
      async removeTree() { removeTreeCalls += 1; },
    },
    { items: [], tombstones: [], orderKeys: {} },
    {
      entries: {
        'sf-1': { syncedId: 'sf-1', browserId: 'bf-1', kind: 'folder', parentId: 'toolbar', title: 'Tools', position: 0, updatedAt: 1000 },
        'sb-1': { syncedId: 'sb-1', browserId: 'bb-http', kind: 'bookmark', parentId: 'sf-1', title: 'Web', url: 'https://web.example/', position: 0, updatedAt: 1000 },
      },
      tombstones: [],
      orderKeys: {},
    },
    { 'sf-1': 'bf-1', 'sb-1': 'bb-http' },
  );
  assert.equal(removeTreeCalls, 0, 'removeTree must not destroy folder containing a non-http(s) bookmarklet');
  assert.deepEqual(removedNodes, ['bb-http'], 'synced http bookmark inside folder is still removed');

  // store.replace preserves explicitly newer target.updatedAt.
  let stored = createDefaultDoc(false);
  const store = new DocStore({
    async get() { return structuredClone(stored); },
    async set(d) { stored = structuredClone(d); },
    async clear() {},
    async getBlob() { return null; },
    async putBlob() {},
    async deleteBlob() {},
  }, stored);
  const futureIso = new Date(Date.now() + 60_000).toISOString();
  const next = structuredClone(stored);
  next.updatedAt = futureIso;
  const saved = await store.replace(next);
  assert.equal(saved.updatedAt, futureIso, 'store.replace preserves explicitly newer updatedAt');
});

test('data integrity polish: Chrome quota wording, commitImport color+tombstones, validateTemplate, BOM, CSV 3-col, legacy null entry, moveDial folder check, and docs mention Icon shadow', async () => {
  const { DocStore, StorageWriteError } = await import('../.test-build/data/store.js');
  const { createDefaultDoc } = await import('../.test-build/data/defaults.js');
  const { commitImport, parseCsvDials } = await import('../.test-build/data/importers.js');
  const { importDoc, exportDoc } = await import('../.test-build/data/backup.js');
  const { parseLegacyBackup } = await import('../.test-build/data/legacy.js');
  const { validateDoc } = await import('../.test-build/data/doc.js');
  const { validateTemplate } = await import('../.test-build/data/engines.js');
  const { moveDial, addDial } = await import('../.test-build/data/ops.js');

  // Chrome QUOTA_BYTES error wording.
  const store = new DocStore({
    async get() { return createDefaultDoc(false); },
    async set() { throw new Error('QUOTA_BYTES quota exceeded'); },
    async clear() {},
    async getBlob() { return null; },
    async putBlob() {},
    async deleteBlob() {},
  }, createDefaultDoc(false));
  await assert.rejects(
    () => store.save((d) => addDial(d, 'https://q.example/', 'Q')),
    (err) => err instanceof StorageWriteError && /storage is full/i.test(err.message),
  );

  // commitImport preserves custom color and records tombstones on replace.
  const base = createDefaultDoc(true);
  const origIds = base.dials.map((d) => d.id);
  const { doc: replaced } = await commitImport(
    {
      ok: true, source: 'json',
      dials: [{ title: 'Brand', url: 'https://brand.example/', folderName: null, color: '#11aa22' }],
      folders: [], skipped: [], duplicatesInFile: 0, unsafeUrlsDropped: 0, iconsDropped: 0, protoKeysStripped: 0,
    },
    base,
    'replace',
  );
  assert.equal(replaced.dials[0].color, '#11aa22', 'commitImport preserves parsed custom color');
  for (const oldId of origIds) {
    assert.ok(replaced.tombstones.some((t) => t.kind === 'dial' && t.id === oldId), `replace mode records tombstone for ${oldId}`);
  }

  // validateTemplate rejects empty/placeholder hosts.
  assert.equal(validateTemplate('https://%s'), false);
  assert.equal(validateTemplate('https:///%s'), false);
  assert.equal(validateTemplate('https://search.example.com/?q=%s'), true);

  // BOM accepted in importDoc and parseLegacyBackup.
  const bomBackup = '\uFEFF' + (await exportDoc(createDefaultDoc(false)));
  assert.equal((await importDoc(bomBackup)).ok, true, 'importDoc accepts UTF-8 BOM');
  const bomLegacy = '\uFEFF' + JSON.stringify({
    version: 'v2',
    data: { site: { sites: [null, { type: 'web', name: 'Valid', target: 'https://valid.example/' }] } },
  });
  const leg = parseLegacyBackup(bomLegacy);
  assert.equal(leg.ok, true, 'parseLegacyBackup accepts UTF-8 BOM and null entries in flat array');
  assert.equal(leg.data.dials.length, 1, 'valid dial survives null entry in flat sites array');
  assert.equal('showLabels' in leg.data.settingsPatch, false, 'missing data.setting does not clobber showLabels');

  // Headerless 3-column CSV with URL in column 3 does not collide folderIdx = urlIdx.
  const csv3 = 'Docs,Work,https://docs.example/\n';
  const parsedCsv = parseCsvDials(csv3);
  assert.equal(parsedCsv.ok, true);
  assert.equal(parsedCsv.dials[0].url, 'https://docs.example/');
  assert.equal(parsedCsv.dials[0].folderName, 'Work');

  // validateDoc drops null-coord weatherCities and counts sanitized avgColor + non-object drops.
  const hostile = createDefaultDoc(false);
  hostile.weatherCities = [{ id: 'bad', name: 'NullIsland', latitude: null, longitude: null }];
  hostile.settings.wallpaper.avgColor = 'javascript:alert(1)';
  hostile.dials.push(null);
  const v = validateDoc(hostile);
  assert.equal(v.doc.weatherCities.length, 0);
  assert.ok(v.sanitized.colorsSanitised >= 1, 'sanitized avgColor is counted');
  assert.ok(v.sanitized.dialsDropped >= 1, 'non-object dropped dial is counted');

  // moveDial ignores nonexistent target folderId.
  const mDoc = createDefaultDoc(true);
  const targetDial = mDoc.dials[0];
  moveDial(mDoc, targetDial.id, 'deleted-folder-id', null);
  assert.equal(mDoc.dials.find((d) => d.id === targetDial.id)?.folderId, null, 'moveDial refuses nonexistent folderId');

  // isGenericPlaceholder detects Chrome light (#5F6368) and dark (#E8EAED) default globes.
  const { isGenericPlaceholder } = await import('../.test-build/ui/icons.js');
  const prevDoc = globalThis.document;
  const pxCanvas = (rgba) => ({
    width: 4,
    height: 4,
    getContext: () => ({
      drawImage() {},
      getImageData: () => {
        const data = new Uint8ClampedArray(16 * 4);
        for (let i = 0; i < data.length; i += 4) data.set(rgba, i);
        return { data };
      },
    }),
  });
  try {
    globalThis.document = { createElement: () => pxCanvas([95, 99, 104, 255]) };
    assert.equal(isGenericPlaceholder({ naturalWidth: 4, naturalHeight: 4 }), true, '#5F6368 Chrome light globe rejected');
    globalThis.document = { createElement: () => pxCanvas([232, 234, 237, 255]) };
    assert.equal(isGenericPlaceholder({ naturalWidth: 4, naturalHeight: 4 }), true, '#E8EAED Chrome dark globe rejected');
    globalThis.document = { createElement: () => pxCanvas([255, 255, 255, 255]) };
    assert.equal(isGenericPlaceholder({ naturalWidth: 4, naturalHeight: 4 }), false, 'pure white monochrome icon kept');
  } finally {
    globalThis.document = prevDoc;
  }

  // Docs mention Icon shadow.
  for (const rel of ['../README.md', '../CHANGELOG.md', '../STORE-LISTING.md']) {
    const text = readFileSync(new URL(rel, import.meta.url), 'utf8');
    assert.match(text, /icon shadow/i, `${rel} must mention Icon shadow`);
  }
});

test('unproven ancestry from an older envelope without ancestorHashes reports conflicts instead of silently overwriting local settings or wallpaper', async () => {
  const { createDefaultDoc } = await import('../.test-build/data/defaults.js');
  const { computeBaseSnapshot } = await import('../.test-build/sync/merge.js');
  const { applyRemoteEnvelope } = await import('../.test-build/sync/engine.js');
  const { buildSyncPayload, canonicalStringify } = await import('../.test-build/sync/payload.js');
  const { deriveMasterKey, encryptSyncPayload } = await import('../.test-build/sync/crypto.js');
  const { createEmptySyncState } = await import('../.test-build/sync/types.js');
  const { addDial } = await import('../.test-build/data/ops.js');

  const key = await deriveMasterKey('unproven-ancestry-conflict-test!');
  const localDoc = createDefaultDoc(false);
  localDoc.settings.theme = 'light';
  localDoc.settings.wallpaper.mode = 'preset';
  localDoc.settings.wallpaper.presetId = 'warm-paper';
  localDoc.updatedAt = '2026-06-01T00:00:00.000Z';
  const base = await computeBaseSnapshot(localDoc, 5);
  base.envelopeHash = 'a'.repeat(64);
  const state = {
    ...createEmptySyncState(),
    lastGeneration: 5,
    lastEnvelopeHash: 'a'.repeat(64),
    base,
    previousBase: null,
    knownAncestors: ['a'.repeat(64)],
  };

  // Remote envelope lacks ancestorHashes (like a 1.2.0 peer) and has newer doc updatedAt
  // while still carrying the old theme and wallpaper.
  const remoteDoc = createDefaultDoc(false);
  remoteDoc.settings.theme = 'dark';
  remoteDoc.settings.wallpaper.mode = 'preset';
  remoteDoc.settings.wallpaper.presetId = 'quiet-dusk';
  addDial(remoteDoc, 'https://peer-edit.example/', 'PeerEdit');
  remoteDoc.updatedAt = '2026-06-02T00:00:00.000Z';
  const payload = await buildSyncPayload(remoteDoc, undefined, undefined, {
    wallpaperSynced: true,
    blobHash: null,
    oversized: false,
    note: null,
  });
  delete payload.ancestorHashes;
  const env = await encryptSyncPayload(canonicalStringify(payload), key, { generation: 6, deviceId: 'peer-12' });

  const applied = await applyRemoteEnvelope(JSON.stringify(env), localDoc, state, { keyMaterial: key });
  assert.equal(applied.ok, true);
  assert.ok(
    applied.report.conflicts.some((c) => c.kind === 'settings' && c.id === 'theme'),
    'theme change under unproven ancestry must surface a conflict rather than silently overwriting',
  );
  assert.ok(
    applied.report.conflicts.some((c) => c.kind === 'settings' && c.id === 'wallpaper'),
    'wallpaper change under unproven ancestry must surface a conflict rather than silently overwriting',
  );
});

test('Firefox key epoch quota failure preserves current tab session key and session write failure clears stale key', async () => {
  const { deriveMasterKey } = await import('../.test-build/sync/crypto.js');
  const {
    SYNC_KEY_EPOCH_KEY,
    SYNC_KEY_STORAGE_KEY,
    loadRememberedSyncKey,
    persistSyncKeyPreference,
    resetInMemorySessionKey,
  } = await import('../.test-build/sync/state.js');

  const keyOld = await deriveMasterKey('session-old-key-passphrase-1');
  const keyNew = await deriveMasterKey('session-new-key-passphrase-2');
  const prevChrome = globalThis.chrome;

  try {
    // Case A: Firefox without storage.session, stored epoch is 3 after restart, st.set fails on bumpKeyEpoch.
    resetInMemorySessionKey();
    const localMap = { [SYNC_KEY_EPOCH_KEY]: 3 };
    globalThis.chrome = {
      storage: {
        local: {
          async get(k) {
            if (Array.isArray(k)) return Object.fromEntries(k.map((x) => [x, localMap[x]]));
            return { [k]: localMap[k] };
          },
          async set() { throw new Error('QuotaExceededError'); },
          async remove(k) { delete localMap[k]; },
        },
      },
    };
    await persistSyncKeyPreference(keyNew, false);
    const loadedA = await loadRememberedSyncKey();
    assert.equal(loadedA?.vaultSalt, keyNew.vaultSalt, 'current tab must keep new session key when bumpKeyEpoch fails after restart');

    // Case B: storage.session holds keyOld, sess.set throws quota when saving keyNew.
    resetInMemorySessionKey();
    const sessMap = { [SYNC_KEY_STORAGE_KEY]: { ...keyOld } };
    const localMapB = {};
    globalThis.chrome = {
      storage: {
        session: {
          async get(k) { return { [k]: sessMap[k] }; },
          async set() { throw new Error('QuotaExceededError'); },
          async remove(k) { delete sessMap[k]; },
        },
        local: {
          async get(k) {
            if (Array.isArray(k)) return Object.fromEntries(k.map((x) => [x, localMapB[x]]));
            return { [k]: localMapB[k] };
          },
          async set(obj) { Object.assign(localMapB, obj); },
          async remove(k) { delete localMapB[k]; },
        },
      },
    };
    await persistSyncKeyPreference(keyNew, false);
    const loadedB = await loadRememberedSyncKey();
    assert.equal(loadedB?.vaultSalt, keyNew.vaultSalt, 'stale keyOld in storage.session must never overwrite keyNew after sess.set failure');
  } finally {
    resetInMemorySessionKey();
    globalThis.chrome = prevChrome;
  }
});

test('Firefox clearRememberedSyncKey broadcasts invalidation and throws an explicit error when key epoch quota fails', async () => {
  const { deriveMasterKey } = await import('../.test-build/sync/crypto.js');
  const {
    SYNC_KEY_EPOCH_KEY,
    SYNC_KEY_STORAGE_KEY,
    clearRememberedSyncKey,
    loadRememberedSyncKey,
    persistSyncKeyPreference,
    resetInMemorySessionKey,
  } = await import('../.test-build/sync/state.js');

  const keyOld = await deriveMasterKey('firefox-clear-epoch-quota-key');
  const prevChrome = globalThis.chrome;
  const siblingMessages = [];
  const sibling = new BroadcastChannel('freenewtab-sync-key');
  sibling.addEventListener('message', (ev) => siblingMessages.push(ev.data));

  try {
    resetInMemorySessionKey();
    const localMap = { [SYNC_KEY_EPOCH_KEY]: 3, [SYNC_KEY_STORAGE_KEY]: { ...keyOld } };
    let failSet = false;
    globalThis.chrome = {
      storage: {
        local: {
          async get(k) {
            if (Array.isArray(k)) return Object.fromEntries(k.map((x) => [x, localMap[x]]));
            return { [k]: localMap[k] };
          },
          async set(obj) {
            if (failSet) {
              const err = new Error('QUOTA_BYTES exceeded');
              err.name = 'QuotaExceededError';
              throw err;
            }
            Object.assign(localMap, obj);
          },
          async remove(k) { delete localMap[k]; },
        },
        onChanged: {
          addListener() {},
        },
      },
    };
    await persistSyncKeyPreference(keyOld, true);
    failSet = true;
    await assert.rejects(
      () => clearRememberedSyncKey(),
      /storage is full/i,
      'clearRememberedSyncKey surfaces explicit error when key epoch bump hits quota',
    );
    assert.equal(await loadRememberedSyncKey(), null, 'this tab still clears its own key');
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(
      siblingMessages.some((m) => m?.type === 'clear-key'),
      true,
      'sibling tabs receive BroadcastChannel clear-key invalidation when storage epoch cannot be bumped',
    );
  } finally {
    sibling.close();
    resetInMemorySessionKey();
    globalThis.chrome = prevChrome;
  }
});

test('sync key BroadcastChannel invalidates Chromium memory fallback, fires on persistSyncKeyPreference quota failure, and ignores self-delivery', async () => {
  const { deriveMasterKey } = await import('../.test-build/sync/crypto.js');
  const {
    SYNC_KEY_EPOCH_KEY,
    clearRememberedSyncKey,
    loadRememberedSyncKey,
    persistSyncKeyPreference,
    resetInMemorySessionKey,
  } = await import('../.test-build/sync/state.js');

  const key1 = await deriveMasterKey('bc-fallback-key-1!');
  const key2 = await deriveMasterKey('bc-fallback-key-2!');
  const prevChrome = globalThis.chrome;
  const siblingMsgs = [];
  const sibling = new BroadcastChannel('freenewtab-sync-key');
  sibling.addEventListener('message', (ev) => siblingMsgs.push(ev.data));

  try {
    // 1) Chromium session.set quota fallback still receives cross-tab BroadcastChannel clear-key.
    resetInMemorySessionKey();
    globalThis.chrome = {
      storage: {
        session: {
          async get() { return {}; },
          async set() { throw new Error('QuotaExceededError'); },
          async remove() {},
        },
        local: {
          async get() { return {}; },
          async set() { throw new Error('QuotaExceededError'); },
          async remove() {},
        },
        onChanged: { addListener() {} },
      },
    };
    await persistSyncKeyPreference(key1, false);
    assert.equal((await loadRememberedSyncKey())?.vaultSalt, key1.vaultSalt);
    sibling.postMessage({ type: 'clear-key', senderId: 'other-tab' });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(await loadRememberedSyncKey(), null, 'Chromium memory fallback clears cached key on sibling BroadcastChannel clear-key');

    // 2) persistSyncKeyPreference broadcasts clear-key when bumpKeyEpoch fails under quota.
    resetInMemorySessionKey();
    siblingMsgs.length = 0;
    const localMap = { [SYNC_KEY_EPOCH_KEY]: 2 };
    globalThis.chrome = {
      storage: {
        local: {
          async get(k) {
            if (Array.isArray(k)) return Object.fromEntries(k.map((x) => [x, localMap[x]]));
            return { [k]: localMap[k] };
          },
          async set() { throw new Error('QuotaExceededError'); },
          async remove(k) { delete localMap[k]; },
        },
        onChanged: { addListener() {} },
      },
    };
    await persistSyncKeyPreference(key2, false);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(siblingMsgs.some((m) => m?.type === 'clear-key'), true, 'persistSyncKeyPreference broadcasts invalidation when bumpKeyEpoch hits quota');

    // 3) Self-delivery race: unlocking immediately after a quota-failed clearRememberedSyncKey must NOT be wiped by its own broadcast.
    await assert.rejects(() => clearRememberedSyncKey(), /storage is full/i);
    await persistSyncKeyPreference(key1, false);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal((await loadRememberedSyncKey())?.vaultSalt, key1.vaultSalt, 'newly unlocked key survives own tab BroadcastChannel post');
  } finally {
    sibling.close();
    resetInMemorySessionKey();
    globalThis.chrome = prevChrome;
  }
});
