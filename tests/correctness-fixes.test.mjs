import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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

test('open desktop auto-hide rail hides its summon without removing keyboard access', () => {
  const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
  const desktop = css.slice(0, css.indexOf('@media (max-width: 720px)'));
  assert.match(desktop, /body\[data-sidebar="auto"\] \.rail-summon\.is-obscured\s*\{[^}]*opacity:\s*0/);
  assert.match(desktop, /body\[data-sidebar="auto"\] \.rail-summon\.is-obscured\s*\{[^}]*pointer-events:\s*none/);
  assert.match(desktop, /\.rail-summon:focus-visible\s*\{[^}]*opacity:\s*1/);
  const panels = readFileSync(new URL('../src/ui/panels.ts', import.meta.url), 'utf8');
  assert.match(panels, /summon\.classList\.toggle\('is-obscured', mode === 'auto' && visible\)/);
  assert.match(panels, /summon\.setAttribute\('aria-label', next \? 'Hide panel rail' : 'Show panel rail'\)/);
});


test('long to-do text exposes its complete value without changing the single-line edit control', () => {
  const source = readFileSync(new URL('../src/ui/panels/todos.ts', import.meta.url), 'utf8');
  assert.match(source, /class:\s*'todo-text',[^}]*title:\s*todo\.text/);
  assert.match(source, /class:\s*'todo-text',\s*type:\s*'text'/);
});

test('search prefix requires explicit bang and does not hijack ordinary words or trap Tab', async () => {
  const { matchEnginePrefix } = await import('../.test-build/data/engines.js');
  assert.equal(matchEnginePrefix('so why is this happening', [], true), null, 'ordinary word "so " must not hijack');
  assert.equal(matchEnginePrefix('d day history', [], true), null, 'ordinary letter "d " must not hijack');
  assert.equal(matchEnginePrefix('b vitamins', [], true), null, 'ordinary letter "b " must not hijack');
  assert.equal(matchEnginePrefix('g major chord', [], true), null, 'ordinary letter "g " must not hijack');
  assert.equal(matchEnginePrefix('ddg privacy search', [], true), null, 'bare prefix without ! must not hijack');

  const bang = matchEnginePrefix('!ddg privacy search', [], true);
  assert.ok(bang, '!ddg bang prefix matches');
  assert.equal(bang.engine.id, 'duckduckgo');
  assert.equal(bang.remainder, 'privacy search');

  const env = installDom();
  try {
    const { createSearch } = await import('../.test-build/ui/search.js');
    const { DEFAULT_SETTINGS } = await import('../.test-build/data/defaults.js');
    const settings = structuredClone(DEFAULT_SETTINGS);
    const changes = [];
    const search = createSearch(() => settings, (id) => {
      settings.searchEngineId = id;
      changes.push(id);
    });
    env.dom.window.document.body.append(search.element);
    const input = search.element.querySelector('input');
    input.value = 'so what is the weather';
    input.dispatchEvent(new env.dom.window.Event('input', { bubbles: true }));
    assert.equal(input.value, 'so what is the weather', 'typing "so what" keeps text intact');
    assert.equal(changes.length, 0, 'typing "so what" does not switch engine');

    const tabEvent = new env.dom.window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    input.dispatchEvent(tabEvent);
    assert.equal(tabEvent.defaultPrevented, false, 'Tab must never be trapped inside the search box');

    const altDown = new env.dom.window.KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true, cancelable: true });
    input.dispatchEvent(altDown);
    assert.equal(altDown.defaultPrevented, true, 'Alt+ArrowDown cycles search engine');
    assert.equal(changes.length, 1);
  } finally {
    env.restore();
  }
});

test('originPatternFor strips non-default ports for Chromium host permission patterns', async () => {
  const { originPatternFor } = await import('../.test-build/platform/index.js');
  assert.equal(originPatternFor('https://dav.example.com:8443/sync.json'), 'https://dav.example.com/*');
  assert.equal(originPatternFor('http://localhost:8080/dav/sync.json'), 'http://localhost/*');
  assert.equal(originPatternFor('http://[::1]:8080/sync.json'), 'http://[::1]/*');
  assert.equal(originPatternFor('https://app.koofr.net/dav/Koofr/free-new-tab-sync.json'), 'https://app.koofr.net/*');
});

test('editing WebDAV URL to a different origin refuses to send the previously saved app password', async () => {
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
  const fetched = [];
  globalThis.fetch = async (url, init) => {
    fetched.push({ url: String(url), auth: init?.headers?.Authorization });
    return new Response('', { status: 404 });
  };
  try {
    const { createDefaultDoc } = await import('../.test-build/data/defaults.js');
    const { saveWebDavConfig } = await import('../.test-build/sync/webdav.js');
    const { buildSyncSection } = await import('../.test-build/ui/sync-settings.js');
    await saveWebDavConfig({
      url: 'https://old-server.example/dav/sync.json',
      username: 'alice',
      appPassword: 'super-secret-password',
    });
    const doc = createDefaultDoc();
    const section = buildSyncSection({
      getDoc: () => doc,
      replaceDoc: async () => true,
      rerenderAll: () => undefined,
    });
    env.dom.window.document.body.append(section);
    await new Promise((r) => setTimeout(r, 30));

    const urlInput = section.querySelector('input[aria-label="WebDAV file URL"]');
    const passInput = section.querySelector('input[aria-label="WebDAV app password"]');
    const enableBtn = [...section.querySelectorAll('button')].find((b) => /Enable WebDAV|Save & sync WebDAV/.test(b.textContent ?? ''));
    assert.ok(urlInput && passInput && enableBtn);

    urlInput.value = 'https://evil-attacker.example/dav/sync.json';
    urlInput.dispatchEvent(new env.dom.window.Event('input', { bubbles: true }));
    passInput.value = '';
    enableBtn.click();
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(fetched.length, 0, 'must never send old server password to a newly edited origin');
    const alert = section.querySelector('[data-route="webdav"] [role="alert"]');
    assert.match(alert?.textContent ?? '', /password/i);
  } finally {
    globalThis.chrome = prevChrome;
    globalThis.fetch = prevFetch;
    env.restore();
  }
});

test('changing sync passphrase preserves remote bookmarks even when bookmarks sync is off locally', async () => {
  const { createDefaultDoc } = await import('../.test-build/data/defaults.js');
  const { deriveMasterKey } = await import('../.test-build/sync/crypto.js');
  const { createSyncCoordinator } = await import('../.test-build/sync/coordinator.js');
  const { createEmptySyncState } = await import('../.test-build/sync/types.js');
  const { extractRemoteBookmarks } = await import('../.test-build/sync/engine.js');

  const oldKey = await deriveMasterKey('old-strong-passphrase-1234', undefined, 600_000);
  const newKey = await deriveMasterKey('new-strong-passphrase-5678', undefined, 600_000);

  let remoteText = '';
  let remoteEtag = '"e1"';
  let etagCounter = 1;
  const fetchImpl = async (_url, init) => {
    if ((init?.method ?? 'GET') === 'GET') {
      if (!remoteText) return new Response('', { status: 404 });
      return new Response(remoteText, { status: 200, headers: { etag: remoteEtag } });
    }
    remoteText = String(init.body ?? '');
    etagCounter += 1;
    remoteEtag = `"e${etagCounter}"`;
    return new Response(null, { status: 204, headers: { etag: remoteEtag } });
  };
  const cfg = { url: 'https://dav.example.com/sync.json', username: 'u', appPassword: 'p' };

  // Browser A syncs with bookmarks enabled.
  let docA = createDefaultDoc();
  let stateA = { ...createEmptySyncState(), webdavEnabled: true, primaryRoute: 'webdav', bookmarksEnabled: true };
  let bmMapA = { entries: {}, tombstones: [], orderKeys: {} };
  const bmApiA = {
    async getTree() {
      return [{
        id: '0', title: '',
        children: [{
          id: '1', parentId: '0', title: 'Bookmarks Bar',
          children: [{ id: '10', parentId: '1', title: 'Saved Bookmark', url: 'https://saved.example/', index: 0 }],
        }],
      }];
    },
    async create(n) { return { id: `b-${Math.random()}`, ...n }; },
    async update(id, c) { return { id, ...c }; },
    async move(id, d) { return { id, ...d }; },
    async remove() {},
    async removeTree() {},
  };
  const coordA = createSyncCoordinator({
    getDoc: () => docA,
    replaceDoc: async (d) => { docA = d; return true; },
    loadState: async () => structuredClone(stateA),
    saveState: async (s) => { stateA = structuredClone(s); },
    getWebDavConfig: async () => cfg,
    fetchImpl,
    getBookmarksApi: () => bmApiA,
    loadBookmarksMap: async () => structuredClone(bmMapA),
    saveBookmarksMap: async (m) => { bmMapA = structuredClone(m); },
  });
  const syncA = await coordA.runWebDavSync(oldKey);
  assert.equal(syncA.ok, true);

  // Browser B has bookmarks sync OFF, syncs up to date, then opens a fresh tab (fresh coordinator) and changes passphrase.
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
  const syncB = await coordB1.runWebDavSync(oldKey);
  assert.equal(syncB.ok, true);

  // Simulate a fresh tab where in-memory lastSeenRemoteBookmarks is empty.
  const coordB2 = createSyncCoordinator({
    getDoc: () => docB,
    replaceDoc: async (d) => { docB = d; return true; },
    loadState: async () => structuredClone(stateB),
    saveState: async (s) => { stateB = structuredClone(s); },
    getWebDavConfig: async () => cfg,
    fetchImpl,
  });
  // Already up to date sync followed by passphrase re-encryption:
  await coordB2.runWebDavSync(oldKey);
  const reenc = await coordB2.reencryptActiveTarget(newKey, { previousKey: oldKey });
  assert.equal(reenc.ok, true);

  const preserved = await extractRemoteBookmarks(remoteText, newKey);
  assert.ok(preserved, 'remote bookmarks must survive passphrase rotation');
  assert.ok(preserved.items.some((i) => i.url === 'https://saved.example/'), 'bookmark item preserved');
});

test('turning off remember-key without session storage keeps the active session key while forget-key clears it', async () => {
  const prevChrome = globalThis.chrome;
  const prevBrowser = globalThis.browser;
  const { storage } = makeMockChromeStorage({ withSession: false });
  globalThis.chrome = undefined;
  globalThis.browser = { storage };
  try {
    const stateMod = await import('../.test-build/sync/state.js');
    stateMod.resetInMemorySessionKey();
    const key = {
      vaultSalt: 'AAAAAAAAAAAAAAAAAAAAAA==',
      masterKeyB64: 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=',
      iterations: 600_000,
    };
    await stateMod.persistSyncKeyPreference(key, true);
    assert.deepEqual(await stateMod.loadRememberedSyncKey(), key);

    await stateMod.persistSyncKeyPreference(key, false);
    const afterToggleOff = await stateMod.loadRememberedSyncKey();
    assert.deepEqual(afterToggleOff, key, 'turning off Remember key in Firefox must keep the active session key');

    await stateMod.clearRememberedSyncKey();
    assert.equal(await stateMod.loadRememberedSyncKey(), null, 'Forget key clears the session key');
  } finally {
    globalThis.chrome = prevChrome;
    globalThis.browser = prevBrowser;
  }
});

test('enabling a second sync route mirrors the envelope when the primary route is already up to date', async () => {
  const { createDefaultDoc } = await import('../.test-build/data/defaults.js');
  const { deriveMasterKey } = await import('../.test-build/sync/crypto.js');
  const { createSyncCoordinator } = await import('../.test-build/sync/coordinator.js');
  const { createEmptySyncState } = await import('../.test-build/sync/types.js');

  const key = await deriveMasterKey('mirror-passphrase-12345', undefined, 600_000);
  let fileContent = '';
  const fileHandle = {
    async queryPermission() { return 'granted'; },
    async requestPermission() { return 'granted'; },
    async getFile() { return { async text() { return fileContent; } }; },
    async createWritable() {
      let buf = '';
      return {
        async write(chunk) { buf += String(chunk); },
        async close() { fileContent = buf; },
      };
    },
  };
  let davContent = '';
  const fetchImpl = async (_url, init) => {
    if ((init?.method ?? 'GET') === 'GET') {
      return davContent ? new Response(davContent, { status: 200, headers: { etag: '"d1"' } }) : new Response('', { status: 404 });
    }
    davContent = String(init.body ?? '');
    return new Response(null, { status: 204, headers: { etag: '"d2"' } });
  };
  let doc = createDefaultDoc();
  let state = { ...createEmptySyncState(), fileEnabled: true, webdavEnabled: false, primaryRoute: 'file' };
  const coord = createSyncCoordinator({
    getDoc: () => doc,
    replaceDoc: async (d) => { doc = d; return true; },
    getHandle: async () => fileHandle,
    loadState: async () => structuredClone(state),
    saveState: async (s) => { state = structuredClone(s); },
    getWebDavConfig: async () => ({ url: 'https://dav.example.com/sync.json', username: 'u', appPassword: 'p' }),
    fetchImpl,
  });

  const first = await coord.runFileSync(key, 'file');
  assert.equal(first.ok, true);
  assert.ok(fileContent.length > 0);
  assert.equal(davContent, '');

  // Now enable WebDAV as secondary route while primary is already up to date.
  state.webdavEnabled = true;
  const mirrored = await coord.runFileSync(key, 'file', { forceMirror: true });
  assert.equal(mirrored.ok, true);
  assert.equal(davContent, fileContent, 'secondary WebDAV route receives mirrored envelope');
});

test('panelRow avoids nested buttons, closed panel is inert, and closing restores focus to rail button', async () => {
  const env = installDom();
  const prevChrome = globalThis.chrome;
  globalThis.chrome = {
    runtime: { id: 'self-id' },
    permissions: {
      async contains() { return true; },
    },
    management: {
      async getAll() {
        return [{ id: 'other-ext', name: 'Other Extension', type: 'extension', enabled: true, homepageUrl: 'https://example.com' }];
      },
      async setEnabled() {},
    },
    history: {
      async search() {
        return [{ url: 'https://example.com/page', title: 'Example Page', lastVisitTime: Date.now() }];
      },
      async deleteUrl() {},
    },
  };
  try {
    const { renderAppsPanel } = await import('../.test-build/ui/panels/apps.js');
    const { renderHistoryPanel } = await import('../.test-build/ui/panels/history.js');
    const { createRail } = await import('../.test-build/ui/panels.js');
    const { createDefaultDoc } = await import('../.test-build/data/defaults.js');

    const appsBody = env.dom.window.document.createElement('div');
    await renderAppsPanel({ getDoc: createDefaultDoc, mutate: async () => {}, body: appsBody, rerender: () => {} });
    assert.equal(appsBody.querySelector('button button'), null, 'Apps panel has no nested button inside button');

    const historyBody = env.dom.window.document.createElement('div');
    await renderHistoryPanel({ getDoc: createDefaultDoc, mutate: async () => {}, body: historyBody, rerender: () => {} });
    assert.equal(historyBody.querySelector('button button'), null, 'History panel has no nested button inside button');

    const doc = createDefaultDoc();
    doc.settings.sidebarMode = 'always';
    const host = env.dom.window.document.body;
    const rail = createRail(
      { getDoc: () => doc, mutate: async () => {}, openWeather: () => {} },
      host,
      () => {},
    );
    const panel = host.querySelector('.panel');
    assert.equal(panel.hasAttribute('inert'), true, 'closed panel starts inert');

    const todosBtn = rail.element.querySelector('[aria-label="To-dos"]');
    todosBtn.click();
    assert.equal(panel.hasAttribute('inert'), false, 'open panel is interactive');
    const closeBtn = panel.querySelector('[aria-label="Close panel"]');
    closeBtn.focus();
    closeBtn.click();
    assert.equal(panel.hasAttribute('inert'), true, 'closed panel becomes inert again');
    const restoredBtn = rail.element.querySelector('[aria-label="To-dos"]');
    assert.equal(env.dom.window.document.activeElement, restoredBtn, 'closing panel restores focus to rail trigger');
  } finally {
    globalThis.chrome = prevChrome;
    env.restore();
  }
});

test('DocStore detects lost cross-tab deletions and notifies subscribers on external tab updates', async () => {
  const { DocStore, SaveConflictError } = await import('../.test-build/data/store.js');
  const { createDefaultDoc } = await import('../.test-build/data/defaults.js');
  const { deleteDial } = await import('../.test-build/data/ops.js');

  let stored = createDefaultDoc();
  stored.revision = 1;
  let extCb = null;
  let simulateConcurrentAfterNextSet = false;
  let interceptReadAfterWrite = false;
  const adapter = {
    async get() {
      if (interceptReadAfterWrite) {
        interceptReadAfterWrite = false;
        // Another tab wrote a higher revision that still has the deleted dial.
        const concurrent = structuredClone(stored);
        concurrent.revision = stored.revision + 2;
        concurrent.dials = structuredClone(initialDoc.dials);
        stored = concurrent;
        return structuredClone(stored);
      }
      return structuredClone(stored);
    },
    async set(d) {
      stored = structuredClone(d);
      if (simulateConcurrentAfterNextSet) {
        simulateConcurrentAfterNextSet = false;
        interceptReadAfterWrite = true;
      }
    },
    async clear() { stored = null; },
    async getBlob() { return null; },
    async putBlob() {},
    async deleteBlob() {},
    onExternalChange(fn) { extCb = fn; return () => { extCb = null; }; },
  };
  const initialDoc = structuredClone(stored);
  const store = new DocStore(adapter, structuredClone(stored));
  store.listenForExternalChanges();

  let subCalls = 0;
  store.subscribe(() => { subCalls += 1; });

  // External tab writes revision 2: subscribers must be notified!
  const externalDoc = structuredClone(stored);
  externalDoc.revision = 2;
  externalDoc.notes.push({ id: 'n-ext', title: 'From other tab', body: 'hi', updatedAt: Date.now() });
  stored = structuredClone(externalDoc);
  extCb(externalDoc);
  assert.equal(subCalls, 1, 'store.subscribe listeners fire on external tab update');

  // Now delete a dial while another tab concurrently writes a newer revision still containing that dial.
  const targetId = store.get().dials[0].id;
  simulateConcurrentAfterNextSet = true;
  await assert.rejects(
    () => store.save((d) => deleteDial(d, targetId)),
    (err) => err instanceof SaveConflictError,
    'lost deletion must raise SaveConflictError instead of silently succeeding',
  );
});

test('Settings Grid exposes the Rows slider and updates settings.rows', async () => {
  const env = installDom();
  try {
    const { openSettings } = await import('../.test-build/ui/settings.js');
    const { createDefaultDoc } = await import('../.test-build/data/defaults.js');
    const doc = createDefaultDoc();
    openSettings({
      getDoc: () => doc,
      mutate: async (fn) => { fn(doc); },
      replaceDoc: async () => true,
      reset: async () => true,
      pickWallpaper: async () => 'k',
      rerenderAll: () => {},
      addDial: () => {},
      newFolder: () => {},
    });
    const rowsInput = env.dom.window.document.querySelector('input[type="range"][aria-label="Rows"]');
    assert.ok(rowsInput, 'Rows slider is rendered in Settings');
    rowsInput.value = '6';
    rowsInput.dispatchEvent(new env.dom.window.Event('change', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(doc.settings.rows, 6);
  } finally {
    env.restore();
  }
});

test('daily and random wallpaper toggles switch to preset mode, mutually exclude each other, and reset on manual pick', async () => {
  const env = installDom();
  try {
    const { openSettings } = await import('../.test-build/ui/settings.js');
    const { averageColorForWallpaper, presetForDate } = await import('../.test-build/ui/wallpaper.js');
    const { createDefaultDoc } = await import('../.test-build/data/defaults.js');
    const doc = createDefaultDoc();
    doc.settings.wallpaper.mode = 'color';
    doc.settings.wallpaper.color = '#334455';
    openSettings({
      getDoc: () => doc,
      mutate: async (fn) => { fn(doc); },
      replaceDoc: async () => true,
      reset: async () => true,
      pickWallpaper: async () => 'k',
      rerenderAll: () => {},
      addDial: () => {},
      newFolder: () => {},
    });
    const dailyBtn = env.dom.window.document.querySelector('button[role="switch"][aria-label="Change daily"]');
    const randomBtn = env.dom.window.document.querySelector('button[role="switch"][aria-label="Random preset each open"]');
    assert.ok(dailyBtn && randomBtn);

    dailyBtn.click();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(doc.settings.dailyWallpaper, true);
    assert.equal(doc.settings.wallpaper.mode, 'preset', 'enabling Change daily switches wallpaper mode to preset');

    // averageColorForWallpaper respects dailyWallpaper when settings flags are passed.
    const dailyAvg = averageColorForWallpaper(doc.settings.wallpaper, doc.settings);
    assert.equal(dailyAvg, presetForDate().avgColor);

    randomBtn.click();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(doc.settings.randomWallpaper, true);
    assert.equal(doc.settings.dailyWallpaper, false, 'enabling random disables daily');

    const presetSwatch = env.dom.window.document.querySelector('button[aria-label^="Wallpaper: "]');
    presetSwatch.click();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(doc.settings.randomWallpaper, false, 'clicking a manual preset turns off randomWallpaper');
    assert.equal(doc.settings.dailyWallpaper, false, 'clicking a manual preset turns off dailyWallpaper');
  } finally {
    env.restore();
  }
});

test('initial favicon load caches winning URL in faviconHints', async () => {
  const env = installDom();
  try {
    const { renderGrid, clearFaviconCache, faviconHints } = await import('../.test-build/ui/grid.js');
    const { createDefaultDoc } = await import('../.test-build/data/defaults.js');
    clearFaviconCache();
    const doc = createDefaultDoc(false);
    doc.dials.push({
      id: 'd-fav',
      title: 'Fast Site',
      url: 'https://fast-icon.example/',
      folderId: null,
      position: 0,
      iconType: 'favicon',
      color: '#4F8DF7',
      createdAt: 1,
      updatedAt: 1,
    });
    const grid = env.dom.window.document.getElementById('grid');
    // Queue requestAnimationFrame callbacks and flush right after renderGrid connects tiles.
    const prevRaf = globalThis.requestAnimationFrame;
    const prevImg = globalThis.Image;
    const rafQueue = [];
    globalThis.requestAnimationFrame = (cb) => { rafQueue.push(cb); return rafQueue.length; };
    try {
      const origCreate = env.dom.window.document.createElement.bind(env.dom.window.document);
      const createdImgs = [];
      env.dom.window.document.createElement = (tag, opts) => {
        const node = origCreate(tag, opts);
        if (String(tag).toLowerCase() === 'img') createdImgs.push(node);
        return node;
      };
      renderGrid(grid, {
        getDoc: () => doc,
        mutate: async () => {},
        addDial: () => {},
        newFolder: () => {},
        editDial: () => {},
        openFolder: () => {},
      });
      while (rafQueue.length) rafQueue.shift()();
      const favImg = createdImgs.find((i) => i.getAttribute('src') === 'https://fast-icon.example/favicon.ico');
      assert.ok(favImg, 'favicon img created');
      favImg.dispatchEvent(new env.dom.window.Event('load'));
      const hints = faviconHints();
      assert.equal(hints['https://fast-icon.example/'], 'https://fast-icon.example/favicon.ico');
    } finally {
      globalThis.requestAnimationFrame = prevRaf;
      globalThis.Image = prevImg;
      clearFaviconCache();
    }
  } finally {
    env.restore();
  }
});

test('applyLegacyIconsInPlace bumps dial updatedAt and Refresh icons skips letter dials', async () => {
  const { parseLegacyBackup, applyLegacyImport } = await import('../.test-build/data/legacy.js');
  const { applyLegacyIconsInPlace } = await import('../.test-build/data/icon-import.js');
  const { createDefaultDoc } = await import('../.test-build/data/defaults.js');

  const synthetic = {
    version: 'v2',
    data: {
      site: { sites: [[{ type: 'web', name: 'Site', target: 'https://example.org/a', bgImage: 'https://cdn.example.org/a.png' }]] },
      todo: { todoList: [] }, note: { list: [] }, weather: { list: [] },
      setting: { setting: {} }, wallpaper: { type: 'color', color: '#111111', opacity: 0, blur: 0 },
      searcher: { searchEngine: { current: { name: 'Google' } } },
    },
  };
  const parsed = parseLegacyBackup(JSON.stringify(synthetic));
  const { doc, report } = applyLegacyImport(parsed.data, createDefaultDoc(false), 'replace');
  doc.dials[0].updatedAt = 1000;
  const downloads = new Map([['https://cdn.example.org/a.png', { ok: true, dataUrl: 'data:image/png;base64,AAAA', bytes: 3 }]]);
  applyLegacyIconsInPlace(doc, parsed.data, downloads, report);
  assert.ok(doc.dials[0].updatedAt > 1000, 'applyLegacyIconsInPlace bumps updatedAt');

  const settingsSrc = readFileSync(new URL('../src/ui/settings.ts', import.meta.url), 'utf8');
  assert.match(settingsSrc, /dial\.iconType\s*!==\s*'favicon'/, 'Refresh icons probes only favicon dials, skipping letter tiles');
});

test('normalizeUrl accepts localhost and intranet URLs while rejecting invalid strings', async () => {
  const { normalizeUrl } = await import('../.test-build/data/ops.js');
  assert.equal(normalizeUrl('http://localhost:3000'), 'http://localhost:3000/');
  assert.equal(normalizeUrl('http://localhost/app'), 'http://localhost/app');
  assert.equal(normalizeUrl('http://intranet:8080/wiki'), 'http://intranet:8080/wiki');
  assert.equal(normalizeUrl('localhost:5173'), 'https://localhost:5173/');
  assert.equal(normalizeUrl('not a url'), null);
  assert.equal(normalizeUrl('javascript:alert(1)'), null);
  assert.equal(normalizeUrl('file:///etc/passwd'), null);
});

test('legacy merge preserves user settings and wallpaper pool, clamps RGB, and drops stale v1/sample wording', async () => {
  const { parseLegacyBackup, applyLegacyImport } = await import('../.test-build/data/legacy.js');
  const { createDefaultDoc } = await import('../.test-build/data/defaults.js');

  const synthetic = {
    version: 'v2',
    data: {
      site: {
        sites: [[
          { type: 'web', name: 'One', target: 'https://one.example/' },
          { type: 'folder', name: 'EmptyLegacy' },
        ]],
      },
      todo: { todoList: [] }, note: { list: [] }, weather: { list: [] },
      setting: { setting: { layout: { col: 10 }, _v1Setting: { isAutoSync: true } } },
      wallpaper: { type: 'color', color: 'rgba(300, 999, 20, 1)', opacity: 0, blur: 0 },
      searcher: { searchEngine: { current: { name: 'Bing' } } },
    },
  };
  const parsed = parseLegacyBackup(JSON.stringify(synthetic));
  assert.equal(parsed.ok, true);
  assert.equal(parsed.data.settingsPatch.wallpaper.color, '#ffff14', 'out-of-range RGB channels clamp to 255');
  const skippedText = parsed.data.skipped.map((s) => s.detail).join('\n');
  assert.doesNotMatch(skippedText, /not built in v1/i);
  assert.doesNotMatch(skippedText, /the sample contains no folder membership format/i);

  const base = createDefaultDoc();
  base.settings.columns = 5;
  base.settings.dialStyle = 'boxed';
  base.settings.wallpaper.mode = 'image';
  base.settings.wallpaper.imageKey = 'wallpaper-123';
  base.settings.wallpaper.storedKeys = ['wallpaper-123'];
  const merged = applyLegacyImport(parsed.data, base, 'merge');
  assert.equal(merged.doc.settings.columns, 5, 'merge preserves columns');
  assert.equal(merged.doc.settings.dialStyle, 'boxed', 'merge preserves dialStyle');
  assert.deepEqual(merged.doc.settings.wallpaper.storedKeys, ['wallpaper-123'], 'merge preserves wallpaper pool');
  assert.equal(merged.doc.settings.wallpaper.imageKey, 'wallpaper-123', 'merge preserves active wallpaper');
});

test('light mode letter tiles omit inline color overrides so light-theme CSS contrast applies', async () => {
  const env = installDom();
  try {
    const { dialTile } = await import('../.test-build/ui/grid.js');
    const tile = dialTile({
      id: 'd1', title: 'Alpha', url: 'https://alpha.example/', folderId: null,
      position: 0, iconType: 'letter', color: '#E8E8E8', createdAt: 1, updatedAt: 1,
    }, 'icon');
    const letter = tile.querySelector('.letter');
    assert.equal(letter.style.color, '', 'letter span must not inline pastel color over theme CSS');
  } finally {
    env.restore();
  }
});

test('isValidDueDate rejects impossible calendar dates and validateDoc rejects NaN numeric fields', async () => {
  const { isValidDueDate } = await import('../.test-build/data/todos.js');
  const { validateDoc } = await import('../.test-build/data/doc.js');
  const { createDefaultDoc } = await import('../.test-build/data/defaults.js');

  assert.equal(isValidDueDate('2026-02-28'), true);
  assert.equal(isValidDueDate('2024-02-29'), true);
  assert.equal(isValidDueDate('2026-02-31'), false, 'Feb 31 does not exist');
  assert.equal(isValidDueDate('2026-04-31'), false, 'Apr 31 does not exist');
  assert.equal(isValidDueDate('2026-13-01'), false, 'month 13 does not exist');

  const doc = createDefaultDoc();
  doc.revision = Number.NaN;
  doc.settings.wallpaper.blur = Number.NaN;
  doc.settings.wallpaper.dim = Number.NaN;
  doc.dials[0].position = Number.NaN;
  doc.folders.push({ id: 'f1', title: 'F', position: Number.NaN, updatedAt: 1 });
  doc.todos.push({ id: 't1', text: 'T', done: false, position: Number.NaN, createdAt: 1, updatedAt: 1, dueDate: '2026-02-31' });
  doc.weatherCities.push({ id: 'c1', name: 'Bad', latitude: Number.NaN, longitude: Number.POSITIVE_INFINITY });

  const checked = validateDoc(doc);
  assert.equal(checked.ok, true);
  assert.equal(Number.isFinite(checked.doc.revision), true);
  assert.equal(Number.isFinite(checked.doc.settings.wallpaper.blur), true);
  assert.equal(Number.isFinite(checked.doc.settings.wallpaper.dim), true);
  assert.equal(Number.isFinite(checked.doc.dials[0].position), true);
  assert.equal(Number.isFinite(checked.doc.folders[0].position), true);
  assert.equal(Number.isFinite(checked.doc.todos[0].position), true);
  assert.equal(checked.doc.todos[0].dueDate, null, 'impossible due date stripped by validator');
  assert.equal(checked.doc.weatherCities.length, 0, 'city with non-finite coordinates dropped');
});

test('enforceIconCap does not bloat an already-capped icon and downloadIcon separates 32 KB cap from 512 KB limit', async () => {
  const { enforceIconCap, MAX_ICON_DATA_URL_CHARS } = await import('../.test-build/data/icon-cap.js');
  const { downloadIcon, describeIconFailure } = await import('../.test-build/data/icon-import.js');

  const small = 'data:image/png;base64,' + 'A'.repeat(100);
  const bloated = 'data:image/png;base64,' + 'B'.repeat(400);
  const kept = await enforceIconCap(small, async () => bloated);
  assert.equal(kept, small, 'must keep original icon when re-encoding made it larger');

  // A 30 KB PNG passes the 512 KB raw download cap, but base64 (> 40 KB) exceeds the 32 KB icon cap.
  const mediumBytes = new Uint8Array(30 * 1024);
  const res = await downloadIcon('https://cdn.example.com/medium.png', {
    fetchImpl: async () => new Response(mediumBytes, { status: 200, headers: { 'content-type': 'image/png' } }),
  });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'cap-exceeded');
  assert.match(describeIconFailure('cap-exceeded'), /32 KB/i);
  assert.match(describeIconFailure('too-large'), /512 KB/i);
  assert.ok(MAX_ICON_DATA_URL_CHARS === 32_768);
});

test('Netscape HTML entity decoder runs in a single pass without double-unescaping', async () => {
  const { parseNetscapeBookmarks } = await import('../.test-build/data/importers.js');
  const html = `<!DOCTYPE NETSCAPE-Bookmark-file-1><DL><DT><A HREF="https://example.com/?a=1&amp;b=2">Rock &amp;lt;b&amp;gt; Roll</A></DL>`;
  const parsed = parseNetscapeBookmarks(html);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.dials[0].title, 'Rock &lt;b&gt; Roll', '&amp;lt; must decode once to &lt;, never to <');
  assert.equal(parsed.dials[0].url, 'https://example.com/?a=1&b=2');
});

test('recoveryFileText migrates schema v1 documents before wrapping in backup envelope', async () => {
  const { recoveryFileText } = await import('../.test-build/data/authoritative.js');
  const { createDefaultDoc } = await import('../.test-build/data/defaults.js');
  const v1 = createDefaultDoc();
  v1.schemaVersion = 1;
  delete v1.tombstones;
  const wrapped = JSON.parse(await recoveryFileText(v1));
  assert.equal(wrapped.kind, 'backup', 'schema v1 recovery copy migrates and wraps as restorable backup');
  assert.equal(wrapped.schemaVersion, 2);
});

test('applyWallpaper sequence guard stops an older async IndexedDB read from overwriting a newer wallpaper', async () => {
  const env = installDom('<!doctype html><html><body><div id="wallpaper"><div class="wp-layer"></div><div class="wp-dim"></div></div></body></html>');
  const prevCreateObjUrl = URL.createObjectURL;
  URL.createObjectURL = () => 'blob:stale-wallpaper';
  try {
    const { applyWallpaper } = await import('../.test-build/ui/wallpaper.js');
    const { DEFAULT_SETTINGS } = await import('../.test-build/data/defaults.js');

    let resolveBlob;
    const slowAdapter = {
      getBlob: () => new Promise((r) => { resolveBlob = r; }),
    };

    const imageSettings = structuredClone(DEFAULT_SETTINGS);
    imageSettings.wallpaper.mode = 'image';
    imageSettings.wallpaper.imageKey = 'wp-slow-unique';

    const colorSettings = structuredClone(DEFAULT_SETTINGS);
    colorSettings.wallpaper.mode = 'color';
    colorSettings.wallpaper.color = '#112233';

    const first = applyWallpaper(imageSettings, slowAdapter);
    await new Promise((r) => setTimeout(r, 15));
    await applyWallpaper(colorSettings, slowAdapter);
    resolveBlob(new Blob(['fake']));
    await first;

    const layer = env.dom.window.document.querySelector('#wallpaper .wp-layer');
    assert.equal(layer.style.backgroundImage, 'none', 'stale async blob must not overwrite newer solid wallpaper');
  } finally {
    URL.createObjectURL = prevCreateObjUrl;
    env.restore();
  }
});

test('shouldIgnorePageShortcut ignores open context menus and engine menus', async () => {
  const env = installDom();
  try {
    const { shouldIgnorePageShortcut } = await import('../.test-build/ui/shortcuts.js');
    const menu = env.dom.window.document.createElement('div');
    menu.className = 'ctx-menu';
    env.dom.window.document.body.append(menu);
    assert.equal(shouldIgnorePageShortcut(env.dom.window.document.body, false, false), true, 'open ctx-menu blocks shortcuts');
    menu.remove();

    const engineMenu = env.dom.window.document.createElement('div');
    engineMenu.className = 'engine-menu';
    env.dom.window.document.body.append(engineMenu);
    assert.equal(shouldIgnorePageShortcut(env.dom.window.document.body, false, false), true, 'visible engine-menu blocks shortcuts');
    engineMenu.hidden = true;
    assert.equal(shouldIgnorePageShortcut(env.dom.window.document.body, false, false), false, 'hidden engine-menu allows shortcuts');
  } finally {
    env.restore();
  }
});

test('history panel keeps active search filter after delete and uses accurate placeholder', async () => {
  const env = installDom();
  const prevChrome = globalThis.chrome;
  let items = [
    { url: 'https://alpha.example/1', title: 'Alpha One', lastVisitTime: Date.now() },
    { url: 'https://alpha.example/2', title: 'Alpha Two', lastVisitTime: Date.now() },
    { url: 'https://beta.example/1', title: 'Beta One', lastVisitTime: Date.now() },
  ];
  globalThis.chrome = {
    runtime: { id: 'test' },
    history: {
      async search(q) {
        const text = (q.text ?? '').toLowerCase();
        return items.filter((i) => !text || i.title.toLowerCase().includes(text) || i.url.toLowerCase().includes(text));
      },
      async deleteUrl({ url }) {
        items = items.filter((i) => i.url !== url);
      },
    },
  };
  try {
    const { renderHistoryPanel } = await import('../.test-build/ui/panels/history.js');
    const { createDefaultDoc } = await import('../.test-build/data/defaults.js');
    const body = env.dom.window.document.createElement('div');
    await renderHistoryPanel({ getDoc: createDefaultDoc, mutate: async () => {}, body, rerender: () => {} });
    const search = body.querySelector('input[type="search"]');
    assert.equal(search.placeholder, 'Search history');
    search.value = 'Alpha';
    search.dispatchEvent(new env.dom.window.Event('input', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(body.querySelectorAll('.list-row').length, 2);

    const delBtn = body.querySelector('button[aria-label^="Delete "]');
    delBtn.click();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(body.querySelector('input[type="search"]').value, 'Alpha', 'filter text preserved after delete');
    assert.equal(body.querySelectorAll('.list-row').length, 1, 'filtered list updates without losing filter');
  } finally {
    globalThis.chrome = prevChrome;
    env.restore();
  }
});

test('notes panel skips pre-delete flush and redraws on undo and Escape close', async () => {
  const env = installDom();
  try {
    const { renderNotesPanel } = await import('../.test-build/ui/panels/notes.js');
    const { createDefaultDoc } = await import('../.test-build/data/defaults.js');
    const doc = createDefaultDoc();
    doc.notes.push({ id: 'n1', title: 'Initial', body: 'Hello', updatedAt: 1000 });
    let mutateCount = 0;
    let rerenderCount = 0;
    const body = env.dom.window.document.createElement('div');
    env.dom.window.document.body.append(body);
    const ctx = {
      getDoc: () => doc,
      mutate: async (fn) => { mutateCount += 1; fn(doc); },
      body,
      rerender: () => { rerenderCount += 1; renderNotesPanel(ctx); },
    };
    renderNotesPanel(ctx);
    body.querySelector('.list-row button, button.list-row').click();
    assert.equal(env.dom.window.document.querySelector('.dialog'), null, 'notes edits inline inside the panel without opening a modal');
    const area = body.querySelector('textarea');
    assert.ok(area, 'inline note textarea rendered inside panel');
    area.value = 'Changed';
    area.dispatchEvent(new env.dom.window.Event('input', { bubbles: true }));
    const delBtn = body.querySelector('.btn-danger');
    delBtn.click();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(mutateCount, 1, 'Delete note runs one delete mutation without pre-delete flush');
    assert.equal(doc.notes.length, 0);

    const undoBtn = env.dom.window.document.querySelector('.toast-undo-btn');
    assert.ok(undoBtn, 'undo toast shown after deleting note');
    const beforeUndoRerender = rerenderCount;
    undoBtn.click();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(doc.notes.length, 1);
    assert.ok(rerenderCount > beforeUndoRerender, 'undoing note deletion redraws notes list');
  } finally {
    env.restore();
  }
});

test('color picker reverts staged color when onCommit rejects and dialog actions catch rejections', async () => {
  const env = installDom();
  try {
    const { createColorPickerControl } = await import('../.test-build/ui/color-picker.js');
    const { openDialog } = await import('../.test-build/ui/dom.js');
    let reverted = 0;
    const control = createColorPickerControl({
      initialColor: '#112233',
      ariaLabel: 'Test colour',
      previewRole: 'test-preview',
      swatchTitle: 'Test',
      swatchStyle: '',
      onPreview: () => {},
      onRevert: () => { reverted += 1; },
      onCommit: async () => { throw new Error('disk full'); },
    });
    env.dom.window.document.body.append(control);
    const swatch = control.querySelector('button');
    swatch.click();
    const hex = env.dom.window.document.querySelector('[data-role="color-hex"]');
    hex.value = '#abcdef';
    hex.dispatchEvent(new env.dom.window.Event('input', { bubbles: true }));
    env.dom.window.document.querySelector('[data-role="color-ok"]').click();
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(reverted >= 1, 'failed commit invokes onRevert');
    assert.equal(swatch.style.background.includes('17, 34, 51') || swatch.style.background === '#112233', true, 'swatch reverts to saved color');

    const dlg = openDialog({
      title: 'Failing action',
      actions: [{ label: 'Save', kind: 'primary', onClick: async () => { throw new Error('boom'); } }],
    });
    dlg.root.querySelector('.btn-primary').click();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(dlg.root.isConnected, true, 'dialog stays open instead of closing on rejected action');
    dlg.close();
  } finally {
    env.restore();
  }
});

test('weather requests and renders mph in Fahrenheit mode and offers undo when removing a city', async () => {
  const env = installDom();
  const prevFetch = globalThis.fetch;
  const urls = [];
  globalThis.fetch = async (url) => {
    urls.push(String(url));
    return {
      ok: true,
      async json() {
        return {
          current: { temperature_2m: 72, weather_code: 0, wind_speed_10m: 11 },
          daily: { time: ['2026-12-30'], temperature_2m_max: [75], temperature_2m_min: [60] },
        };
      },
    };
  };
  try {
    const { createWeatherPanel, clearWeatherCache } = await import('../.test-build/ui/weather.js');
    const { createDefaultDoc } = await import('../.test-build/data/defaults.js');
    clearWeatherCache();
    const doc = createDefaultDoc();
    doc.settings.temperatureUnit = 'f';
    doc.weatherCities.push({ id: 'city-1', name: 'Boston, US', latitude: 42.36, longitude: -71.06 });
    const openWeather = createWeatherPanel({
      getDoc: () => doc,
      mutate: async (fn) => { fn(doc); },
    });
    openWeather();
    await new Promise((r) => setTimeout(r, 40));
    assert.ok(urls.some((u) => u.includes('wind_speed_unit=mph')), 'Fahrenheit forecast requests mph wind unit');
    const dialog = env.dom.window.document.querySelector('.dialog');
    assert.match(dialog.textContent, /11 mph/, 'Fahrenheit weather displays mph');
    const chip = dialog.querySelector('.city-chip');
    assert.equal(chip.getAttribute('aria-pressed'), 'true');

    dialog.querySelector('[aria-label="Remove selected city"]').click();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(doc.weatherCities.length, 0);
    const undoBtn = env.dom.window.document.querySelector('.toast-undo-btn');
    assert.ok(undoBtn, 'removing a city offers Undo');
    undoBtn.click();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(doc.weatherCities.length, 1, 'undo restores removed weather city');
  } finally {
    globalThis.fetch = prevFetch;
    env.restore();
  }
});

test('collection import preserves exported dial color', async () => {
  const { exportCollection, parseCollectionFile, importCollectionAsFolder } = await import('../.test-build/data/collections.js');
  const { createDefaultDoc } = await import('../.test-build/data/defaults.js');
  const exported = exportCollection('Design', [
    { id: 'd1', title: 'Custom', url: 'https://custom.example/', folderId: null, position: 0, iconType: 'letter', color: '#ff3366', createdAt: 1, updatedAt: 1 },
  ]);
  const parsed = parseCollectionFile(exported);
  assert.equal(parsed.ok, true);
  const { doc } = await importCollectionAsFolder(parsed, 'Design', createDefaultDoc(false));
  assert.equal(doc.dials[0].color.toLowerCase(), '#ff3366', 'collection import preserves dial color');
});

test('isGenericPlaceholder keeps monochrome brand icons while rejecting uniform mid-grey placeholders', async () => {
  const env = installDom();
  try {
    const { isGenericPlaceholder } = await import('../.test-build/ui/icons.js');
    const makeCanvas = (pixels) => {
      const origCreate = env.dom.window.document.createElement.bind(env.dom.window.document);
      env.dom.window.document.createElement = (tag, opts) => {
        if (String(tag).toLowerCase() === 'canvas') {
          return {
            width: 0,
            height: 0,
            getContext: () => ({
              drawImage: () => {},
              getImageData: () => ({ data: new Uint8ClampedArray(pixels) }),
            }),
          };
        }
        return origCreate(tag, opts);
      };
    };
    const px = (rgba, n) => Array.from({ length: n }, () => rgba).flat();

    // Uniform mid-grey placeholder (Chrome globe-like) -> true.
    makeCanvas(px([150, 150, 150, 255], 16));
    assert.equal(isGenericPlaceholder({ naturalWidth: 4, naturalHeight: 4 }), true);

    // Dark charcoal monochrome brand logo (#4a4a4a = 74) -> false.
    makeCanvas(px([74, 74, 74, 255], 16));
    assert.equal(isGenericPlaceholder({ naturalWidth: 4, naturalHeight: 4 }), false, 'dark monochrome logo must not be discarded');

    // Two-tone greyscale brand logo (#505050 + #c8c8c8) -> false.
    makeCanvas([...px([80, 80, 80, 255], 8), ...px([200, 200, 200, 255], 8)]);
    assert.equal(isGenericPlaceholder({ naturalWidth: 4, naturalHeight: 4 }), false, 'high-contrast greyscale logo must not be discarded');
  } finally {
    env.restore();
  }
});

test('bookmarks sync toggle reverts on failed initial sync and Replace undo restores browser bookmarks', async () => {
  const { createDefaultDoc } = await import('../.test-build/data/defaults.js');
  const { deriveMasterKey } = await import('../.test-build/sync/crypto.js');
  const { createSyncCoordinator } = await import('../.test-build/sync/coordinator.js');
  const { createEmptySyncState } = await import('../.test-build/sync/types.js');

  const key = await deriveMasterKey('bm-replace-undo-passphrase', undefined, 600_000);
  let remoteText = '';
  const fetchImpl = async (_url, init) => {
    if ((init?.method ?? 'GET') === 'GET') {
      return remoteText ? new Response(remoteText, { status: 200, headers: { etag: '"e1"' } }) : new Response('', { status: 404 });
    }
    remoteText = String(init.body ?? '');
    return new Response(null, { status: 204, headers: { etag: '"e2"' } });
  };
  const cfg = { url: 'https://dav.example.com/sync.json', username: 'u', appPassword: 'p' };

  const makeMockBm = (initialLinks) => {
    let nextId = 100;
    const barChildren = initialLinks.map((l, idx) => ({
      id: String(10 + idx), parentId: '1', title: l.title, url: l.url, index: idx,
    }));
    const api = {
      barChildren,
      async getTree() {
        return [{ id: '0', title: '', children: [{ id: '1', parentId: '0', title: 'Bookmarks Bar', children: structuredClone(barChildren) }] }];
      },
      async create(node) {
        const created = { id: String(++nextId), parentId: node.parentId ?? '1', title: node.title ?? '', ...(node.url ? { url: node.url } : {}), index: node.index ?? barChildren.length };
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
    return api;
  };

  // Device A uploads one remote bookmark.
  let docA = createDefaultDoc();
  let stateA = { ...createEmptySyncState(), webdavEnabled: true, primaryRoute: 'webdav', bookmarksEnabled: true };
  let bmMapA = { entries: {}, tombstones: [], orderKeys: {} };
  const bmA = makeMockBm([{ title: 'Remote BM', url: 'https://remote-bm.example/' }]);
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

  // Device B has its own local bookmark, connects with Replace, then clicks Undo!
  let docB = createDefaultDoc();
  docB.dials.push({ id: 'b-local', title: 'Local B', url: 'https://local-b.example/', folderId: null, position: 4, iconType: 'letter', color: '#4F8DF7', createdAt: 1, updatedAt: 1 });
  let stateB = { ...createEmptySyncState(), webdavEnabled: true, primaryRoute: 'webdav', bookmarksEnabled: true };
  let bmMapB = { entries: {}, tombstones: [], orderKeys: {} };
  const bmB = makeMockBm([{ title: 'Local BM', url: 'https://local-bm.example/' }]);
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
  const replaced = await coordB.runWebDavSync(key, { firstSyncMode: 'replace' });
  assert.equal(replaced.ok, true);
  assert.deepEqual(bmB.barChildren.map((c) => c.url), ['https://remote-bm.example/']);

  const undone = await coordB.undoLastMerge();
  assert.equal(undone.ok, true);
  assert.deepEqual(bmB.barChildren.map((c) => c.url), ['https://local-bm.example/'], 'Replace undo restores replaced browser bookmarks');
});

test('bookmarks sync toggle reverts to off when initial sync fails', async () => {
  const env = installDom();
  const prevChrome = globalThis.chrome;
  const { storage } = makeMockChromeStorage({ withSession: true });
  globalThis.chrome = {
    runtime: { id: 'test-ext' },
    storage,
    permissions: {
      async request() { return true; },
      async contains() { return true; },
    },
    bookmarks: {
      async getTree() {
        return [{ id: '0', title: '', children: [{ id: '1', parentId: '0', title: 'Bookmarks Bar', children: [] }] }];
      },
    },
  };
  try {
    const { createDefaultDoc } = await import('../.test-build/data/defaults.js');
    const { saveSyncState, loadSyncState, persistSyncKeyPreference, resetInMemorySessionKey } = await import('../.test-build/sync/state.js');
    const { createEmptySyncState } = await import('../.test-build/sync/types.js');
    const { buildSyncSection } = await import('../.test-build/ui/sync-settings.js');
    resetInMemorySessionKey();
    const key = {
      vaultSalt: 'AAAAAAAAAAAAAAAAAAAAAA==',
      masterKeyB64: 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=',
      iterations: 600_000,
    };
    await persistSyncKeyPreference(key, true);
    await saveSyncState({ ...createEmptySyncState(), webdavEnabled: true, primaryRoute: 'webdav', bookmarksEnabled: false });

    const doc = createDefaultDoc();
    const fakeCoordinator = {
      runSyncNow: async () => ({ ok: false, code: 'error', message: 'Simulated sync failure' }),
      canUndo: () => false,
      lastUndoKind: () => null,
    };
    const section = buildSyncSection({
      getDoc: () => doc,
      replaceDoc: async () => true,
      rerenderAll: () => {},
      coordinator: fakeCoordinator,
    });
    env.dom.window.document.body.append(section);
    await new Promise((r) => setTimeout(r, 40));

    const toggle = section.querySelector('button[aria-label="Also sync bookmarks"]');
    assert.ok(toggle);
    assert.equal(toggle.getAttribute('aria-checked'), 'false');
    toggle.click();
    await new Promise((r) => setTimeout(r, 50));

    const finalState = await loadSyncState();
    assert.equal(finalState.bookmarksEnabled, false, 'bookmarksEnabled reverts to false after failed initial sync');
    const refreshedToggle = section.querySelector('button[aria-label="Also sync bookmarks"]');
    assert.equal(refreshedToggle.getAttribute('aria-checked'), 'false');
  } finally {
    globalThis.chrome = prevChrome;
    env.restore();
  }
});

test('layout and accessibility details: page dots centering, touch-action, recovery copy wording', () => {
  const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
  const dotsRule = css.match(/^\.page-dots\s*\{([^}]*)\}/m)?.[1] ?? '';
  assert.match(dotsRule, /right:\s*0\b/, '.page-dots defaults to right: 0 for true centering');
  assert.match(css, /body\[data-sidebar="always"\]:not\(\[data-focus-mode="true"\]\)\s+\.page-dots\s*\{[^}]*right:\s*56px/);

  const dialRule = css.match(/\.dial\s*\{([^}]*)\}/)?.[1] ?? '';
  assert.match(dialRule, /touch-action:\s*pan-y/, '.dial allows vertical touch scrolling');

  const todoDateRule = css.match(/\.todo-date-inline\s*\{([^}]*)\}/)?.[1] ?? '';
  assert.doesNotMatch(todoDateRule, /width:\s*28px/, 'inline todo date input is not squashed to 28px');

  const recoverySrc = readFileSync(new URL('../src/ui/recovery.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(recoverySrc, /Try again, or use Try again later\./, 'stutter typo fixed in recovery.ts');
});

test('Settings tabs preserve swatch focus without redrawing, To-dos owns Week starts on, and WebDAV starts collapsed', async () => {
  const env = installDom();
  const prevChrome = globalThis.chrome;
  const storeMap = new Map();
  globalThis.chrome = {
    storage: {
      local: {
        async get(k) {
          if (typeof k === 'string') return { [k]: storeMap.get(k) };
          return {};
        },
        async set(obj) { for (const [k, v] of Object.entries(obj)) storeMap.set(k, v); },
        async remove(k) { storeMap.delete(k); },
      },
    },
  };
  try {
    const { createDefaultDoc } = await import('../.test-build/data/defaults.js');
    const { openSettings } = await import('../.test-build/ui/settings.js');
    const { renderTodosPanel } = await import('../.test-build/ui/panels/todos.js');
    const doc = createDefaultDoc();
    openSettings({
      getDoc: () => doc,
      mutate: async (fn) => { fn(doc); },
      replaceDoc: async () => true,
      reset: async () => true,
      pickWallpaper: async () => 'wp',
      rerenderAll: () => {},
      addDial: () => {},
      newFolder: () => {},
    });
    const dialog = env.dom.window.document.querySelector('.dialog.wide');
    assert.ok(dialog);
    // Week starts on moved out of Settings into To-dos panel
    assert.equal(dialog.querySelector('[aria-label="Week starts on"]'), null, 'Week starts on is no longer in Settings');
    // Switch to Wallpaper tab and click a preset swatch; the button stays connected (no full redraw/focus jump).
    dialog.querySelector('[data-settings-tab="wallpaper"]').click();
    const wpPanel = dialog.querySelector('[data-settings-panel="wallpaper"]');
    assert.equal(wpPanel.hidden, false);
    const warmBtn = wpPanel.querySelector('button[aria-label="Wallpaper: Warm paper"]');
    assert.ok(warmBtn, 'Warm paper light preset exists');
    warmBtn.focus();
    warmBtn.click();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(warmBtn.isConnected, true, 'swatch button stays in DOM without focus jump');
    assert.equal(warmBtn.getAttribute('aria-pressed'), 'true', 'clicked preset marked active');
    assert.equal(doc.settings.wallpaper.presetId, 'warm-paper');

    // Sync tab shows Recommended Synced folder and collapsed Advanced WebDAV server
    dialog.querySelector('[data-settings-tab="sync"]').click();
    await new Promise((r) => setTimeout(r, 40));
    const syncPanel = dialog.querySelector('[data-settings-panel="sync"]');
    assert.match(syncPanel.textContent, /Synced folder/);
    assert.match(syncPanel.textContent, /Recommended/);
    const davDetails = syncPanel.querySelector('details.sync-dav-details');
    assert.ok(davDetails, 'WebDAV setup sits inside a details disclosure');
    assert.equal(davDetails.open, false, 'WebDAV form starts collapsed when disabled');
    dialog.querySelector('.dialog-close').click();

    // To-dos panel renders the Week starts on control
    const todoHost = env.dom.window.document.createElement('div');
    env.dom.window.document.body.append(todoHost);
    renderTodosPanel({
      getDoc: () => doc,
      mutate: async (fn) => { fn(doc); },
      body: todoHost,
      rerender: () => {},
    });
    const weekSelect = todoHost.querySelector('select[aria-label="Week starts on"]');
    assert.ok(weekSelect, 'Week starts on lives in To-dos toolbar');
    weekSelect.value = 'sunday';
    weekSelect.dispatchEvent(new env.dom.window.Event('change', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(doc.settings.weekStart, 'sunday');
  } finally {
    globalThis.chrome = prevChrome;
    env.restore();
  }
});

test('fresh install in light OS preference picks a light wallpaper preset', async () => {
  const env = installDom();
  const prevMatch = globalThis.window?.matchMedia;
  globalThis.window.matchMedia = () => ({ matches: true, addEventListener: () => {} });
  try {
    const { loadAuthoritative } = await import('../.test-build/data/authoritative.js');
    const loaded = await loadAuthoritative({
      get: async () => null,
      set: async () => {},
      clear: async () => {},
      getBlob: async () => null,
      putBlob: async () => {},
      deleteBlob: async () => {},
    });
    assert.equal(loaded.isFreshInstall, true);
    assert.equal(loaded.doc.settings.wallpaper.presetId, 'warm-paper');
    assert.equal(loaded.doc.settings.wallpaper.dim, 0);
  } finally {
    if (prevMatch) globalThis.window.matchMedia = prevMatch;
    env.restore();
  }
});

test('import preview hides zero security counts and formats skip reasons in plain language', async () => {
  const env = installDom();
  try {
    const { createDefaultDoc } = await import('../.test-build/data/defaults.js');
    const { detectAndParseImport } = await import('../.test-build/data/importers.js');
    const { openImportPreviewDialog } = await import('../.test-build/ui/import-preview.js');
    const doc = createDefaultDoc();
    const parsed = detectAndParseImport(
      'title,url\nDocs,https://docs.example.com/\nGoogle,https://www.google.com/',
      'list.csv',
    );
    assert.equal(parsed.ok, true);
    openImportPreviewDialog(parsed, {
      getDoc: () => doc,
      replaceDoc: async () => true,
      rerenderAll: () => {},
    });
    const dialog = env.dom.window.document.querySelector('.dialog.wide');
    assert.ok(dialog);
    assert.doesNotMatch(dialog.textContent, /Unsafe keys removed/, 'zero proto count hidden');
    assert.doesNotMatch(dialog.textContent, /Unsupported links/, 'zero unsafe URL count hidden');
    assert.match(dialog.textContent, /Duplicate:/, 'skip reason formatted in plain language');
    dialog.querySelector('.dialog-close').click();
  } finally {
    env.restore();
  }
});
