import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'https://newtab.test/newtab.html',
  pretendToBeVisual: true,
});

const globalProps = [
  'window', 'document', 'HTMLElement', 'Element', 'Node', 'Event', 'KeyboardEvent',
  'MouseEvent', 'getComputedStyle', 'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLSelectElement',
];
function bindDom() {
  for (const key of globalProps) {
    if (dom.window[key] === undefined) continue;
    try {
      Object.defineProperty(globalThis, key, { value: dom.window[key], configurable: true, writable: true });
    } catch {
      /* read-only */
    }
  }
  globalThis.window = dom.window;
}

after(() => {
  dom.window.document?.body?.replaceChildren?.();
});

function waitFor(pred, timeout = 2500, label = 'condition') {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = async () => {
      try {
        const val = await pred();
        if (val) return resolve(val);
      } catch {
        /* keep polling until timeout */
      }
      if (Date.now() - start > timeout) return reject(new Error(`Timed out waiting for ${label}`));
      setTimeout(() => { void tick(); }, 15);
    };
    void tick();
  });
}

function makeChromeMock(localStore, sessionStore, perms = { grantOrigin: true }) {
  return {
    runtime: { id: 'test-ext', getURL: (p) => `https://newtab.test/${p}` },
    storage: {
      local: {
        get: async (k) => (typeof k === 'string' ? (k in localStore ? { [k]: structuredClone(localStore[k]) } : {}) : structuredClone(localStore)),
        set: async (obj) => { Object.assign(localStore, structuredClone(obj)); },
        remove: async (k) => { delete localStore[k]; },
      },
      session: {
        get: async (k) => (typeof k === 'string' ? (k in sessionStore ? { [k]: structuredClone(sessionStore[k]) } : {}) : structuredClone(sessionStore)),
        set: async (obj) => { Object.assign(sessionStore, structuredClone(obj)); },
        remove: async (k) => { delete sessionStore[k]; },
      },
    },
    permissions: {
      contains: async () => false,
      request: async () => perms.grantOrigin,
    },
  };
}

const { createDefaultDoc } = await import('../.test-build/data/defaults.js');
const { buildSyncSection, WEBDAV_PRESETS } = await import('../.test-build/ui/sync-settings.js');
const { clearRememberedSyncKey } = await import('../.test-build/sync/state.js');
const { clearWebDavConfig, saveWebDavConfig } = await import('../.test-build/sync/webdav.js');

async function withSyncUiEnv(perms, fetchFn, fn) {
  const prevWin = new Map(globalProps.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  const prevChrome = Object.getOwnPropertyDescriptor(globalThis, 'chrome');
  const prevFetch = Object.getOwnPropertyDescriptor(globalThis, 'fetch');
  const prevIndexedDb = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
  bindDom();
  const localStore = {};
  const sessionStore = {};
  globalThis.chrome = makeChromeMock(localStore, sessionStore, perms);
  if (fetchFn) globalThis.fetch = fetchFn;
  // Isolate from any sibling test file's failing indexedDB mock so file-route uses its in-memory handle store.
  delete globalThis.indexedDB;
  try {
    await fn({ localStore, sessionStore });
  } finally {
    // Allow trailing async render() / toast() callbacks inside the UI section to settle before tearing down DOM globals.
    await new Promise((r) => setTimeout(r, 60));
    try {
      await clearRememberedSyncKey();
    } catch {
      /* test may leave storage.local.set mocked to fail with quota */
    }
    await clearWebDavConfig();
    document.body.replaceChildren();
    if (prevChrome) Object.defineProperty(globalThis, 'chrome', prevChrome);
    else delete globalThis.chrome;
    if (prevFetch) Object.defineProperty(globalThis, 'fetch', prevFetch);
    else delete globalThis.fetch;
    if (prevIndexedDb) Object.defineProperty(globalThis, 'indexedDB', prevIndexedDb);
    else delete globalThis.indexedDB;
    for (const [k, d] of prevWin) {
      if (d) Object.defineProperty(globalThis, k, d);
      else delete globalThis[k];
    }
  }
}

test('WebDAV presets, steps, error persistence, and no plaintext password in DOM value', async () => {
  await withSyncUiEnv(
    { grantOrigin: true },
    async () => new Response('', { status: 401 }),
    async ({ localStore }) => {
      await clearRememberedSyncKey();
      await clearWebDavConfig();
      document.body.replaceChildren();

      let doc = createDefaultDoc(false);
      const section = buildSyncSection({
        getDoc: () => doc,
        replaceDoc: async (next) => { doc = next; return true; },
        rerenderAll: () => undefined,
      });
      document.body.append(section);

      // Koofr preselected, exact prefilled URL, numbered steps, links open in new tab.
      const provider = await waitFor(() => section.querySelector('select[aria-label="WebDAV provider"]'), 2000, 'provider select');
      assert.equal(provider.value, 'koofr');
      const urlInput = section.querySelector('input[aria-label="WebDAV file URL"]');
      assert.equal(urlInput.value, WEBDAV_PRESETS.koofr.defaultUrl);
      assert.equal(urlInput.value, 'https://app.koofr.net/dav/Koofr/free-new-tab-sync.json');
      const stepsText = section.querySelector('[data-role="webdav-steps"]').textContent;
      assert.match(stepsText, /Free New Tab/);
      assert.match(stepsText, /normal password will not work/i);
      const links = [...section.querySelectorAll('[data-role="webdav-steps"] a')];
      assert.ok(links.length >= 2);
      for (const a of links) {
        assert.equal(a.getAttribute('target'), '_blank');
        assert.match(a.getAttribute('rel') ?? '', /noopener/);
      }

      // Typing credentials and switching provider preserves username/password and updates unedited URL.
      const userInput = section.querySelector('input[aria-label="WebDAV username"]');
      const passInput = section.querySelector('input[aria-label="WebDAV app password"]');
      userInput.value = 'alice@koofr.eu';
      userInput.dispatchEvent(new dom.window.Event('input'));
      passInput.value = 'app-pass-xyz';
      passInput.dispatchEvent(new dom.window.Event('input'));

      provider.value = 'nextcloud';
      provider.dispatchEvent(new dom.window.Event('change'));
      assert.equal(urlInput.value, WEBDAV_PRESETS.nextcloud.defaultUrl);
      assert.equal(userInput.value, 'alice@koofr.eu');
      assert.equal(passInput.value, 'app-pass-xyz');

      // Hand-editing URL prevents provider switch from overwriting it.
      urlInput.value = 'https://custom.example.org/dav/my-sync.json';
      urlInput.dispatchEvent(new dom.window.Event('input'));
      provider.value = 'other';
      provider.dispatchEvent(new dom.window.Event('change'));
      assert.equal(urlInput.value, 'https://custom.example.org/dav/my-sync.json');

      // Enable WebDAV with 401 keeps error visible after render and keeps webdavEnabled false.
      const enableBtn = [...section.querySelectorAll('button')].find((b) => b.textContent === 'Enable WebDAV');
      enableBtn.click();
      const alertEl = await waitFor(
        () => {
          const el = section.querySelector('[data-route="webdav"] [role="alert"]');
          return el && /app password/i.test(el.textContent ?? '') ? el : null;
        },
        2000,
        'WebDAV 401 error persists',
      );
      assert.match(alertEl.textContent, /app password/i);
      assert.equal(localStore['sync.state.v1']?.webdavEnabled ?? false, false, 'WebDAV stays disabled on probe failure');

      // Saved app password is never written into the HTML value attribute.
      await saveWebDavConfig({
        url: 'https://custom.example.org/dav/my-sync.json',
        username: 'alice@koofr.eu',
        appPassword: 'super-secret-stored-password',
      });
      document.body.replaceChildren();
      const section2 = buildSyncSection({
        getDoc: () => doc,
        replaceDoc: async (next) => { doc = next; return true; },
        rerenderAll: () => undefined,
      });
      document.body.append(section2);
      const pass2 = await waitFor(() => section2.querySelector('input[aria-label="WebDAV app password"]'), 2000, 'reopened pass input');
      assert.equal(pass2.getAttribute('value'), null, 'no plaintext password in DOM value attribute');
      assert.equal(pass2.value, '');
      assert.match(pass2.placeholder, /Saved/i);
    },
  );
});

test('passphrase creation dialog enforces warning, type-twice, strength, saved gate, and remember unticked by default', async () => {
  await withSyncUiEnv({ grantOrigin: false }, null, async () => {
    const { openCreatePassphraseDialog } = await import('../.test-build/ui/sync-modals.js');
    const promise = openCreatePassphraseDialog();
    const dialog = await waitFor(() => document.querySelector('.dialog'), 2000, 'create passphrase dialog');
    assert.match(dialog.textContent, /cannot recover it/i);
    assert.match(dialog.textContent, /unreadable forever/i);

    const inputs = [...dialog.querySelectorAll('input[type="password"]')];
    assert.equal(inputs.length, 2);
    const checkboxes = [...dialog.querySelectorAll('input[type="checkbox"]')];
    const savedCb = checkboxes[0];
    const includeCb = checkboxes[1];
    const rememberCb = checkboxes[2];
    assert.equal(savedCb.checked, false);
    assert.equal(includeCb.checked, false, 'include passphrase in recovery note off by default');
    assert.equal(rememberCb.checked, false, 'remember on this device unticked by default');

    const createBtn = [...dialog.querySelectorAll('button')].find((b) => b.textContent === 'Create');
    assert.equal(createBtn.disabled, true, 'Create disabled initially');

    inputs[0].value = 'Correct!Horse#99Battery';
    inputs[0].dispatchEvent(new dom.window.Event('input'));
    inputs[1].value = 'Correct!Horse#99Battery';
    inputs[1].dispatchEvent(new dom.window.Event('input'));
    assert.equal(createBtn.disabled, true, 'Create still disabled before saved checkbox ticked');

    savedCb.checked = true;
    savedCb.dispatchEvent(new dom.window.Event('change'));
    assert.equal(createBtn.disabled, false, 'Create enables once valid, matched, and saved ticked');

    const cancelBtn = [...dialog.querySelectorAll('button')].find((b) => b.textContent === 'Cancel');
    cancelBtn.click();
    assert.equal(await promise, null);
  });
});

test('locked session and vaultSalt mismatch open Unlock sync passphrase (never Create) and decrypt existing file', async () => {
  await withSyncUiEnv({ grantOrigin: false }, null, async ({ localStore }) => {
    const { deriveMasterKey } = await import('../.test-build/sync/crypto.js');
    const { packSyncEnvelope } = await import('../.test-build/sync/engine.js');
    const { addDial } = await import('../.test-build/data/ops.js');
    const { createEmptySyncState } = await import('../.test-build/sync/types.js');
    const { saveSyncFileHandle, clearSyncFileHandle } = await import('../.test-build/sync/file-route.js');
    const { saveSyncState, persistSyncKeyPreference } = await import('../.test-build/sync/state.js');

    const PASS = 'correct horse battery staple!';
    const fileKey = await deriveMasterKey(PASS);
    const remoteDoc = createDefaultDoc(false);
    addDial(remoteDoc, 'https://from-edge.example/', 'FromEdge');
    let fileText = (await packSyncEnvelope(remoteDoc, createEmptySyncState(), fileKey)).envelopeText;

    const handle = {
      name: 'sync.json',
      async queryPermission() { return 'granted'; },
      async requestPermission() { return 'granted'; },
      async getFile() { return new File([fileText], 'sync.json', { type: 'application/json' }); },
      async createWritable() {
        let buf = '';
        return {
          async write(data) { buf = String(data); },
          async close() { fileText = buf; },
        };
      },
    };

    const g = globalThis;
    const savedOpen = g.showOpenFilePicker;
    const savedSave = g.showSaveFilePicker;
    g.showOpenFilePicker = async () => [handle];
    g.showSaveFilePicker = async () => handle;

    try {
      await saveSyncFileHandle(handle);
      await saveSyncState({ ...createEmptySyncState(), fileEnabled: true, primaryRoute: 'file', rememberKey: false });
      await clearRememberedSyncKey();

      let doc = createDefaultDoc(false);
      const section = buildSyncSection({
        getDoc: () => doc,
        replaceDoc: async (next) => { doc = next; return true; },
        rerenderAll: () => undefined,
      });
      document.body.append(section);

      // Click Sync now with locked session -> opens Unlock, not Create.
      const syncBtn = await waitFor(
        () => [...section.querySelectorAll('button')].find((b) => b.textContent === 'Sync now'),
        2000,
        'Sync now button',
      );
      syncBtn.click();
      const unlockDialog = await waitFor(() => document.querySelector('.dialog'), 2000, 'unlock dialog');
      assert.equal(unlockDialog.getAttribute('aria-label'), 'Unlock sync passphrase');
      const passInput = unlockDialog.querySelector('input[type="password"]');
      passInput.value = PASS;
      [...unlockDialog.querySelectorAll('button')].find((b) => b.textContent === 'Unlock').click();

      await waitFor(() => doc.dials.some((d) => d.title === 'FromEdge'), 3000, 'FromEdge merged after unlock');
      assert.equal('sync.key.v1' in localStore, false, 'unticked remember did not persist to local storage');

      // Set a mismatched session key (different vaultSalt), click Sync now -> prompts Unlock with mismatch note.
      const otherKey = await deriveMasterKey('another passphrase completely!');
      await persistSyncKeyPreference(otherKey, false);
      syncBtn.click();
      const mismatchDialog = await waitFor(() => document.querySelector('.dialog'), 2000, 'mismatch unlock dialog');
      assert.equal(mismatchDialog.getAttribute('aria-label'), 'Unlock sync passphrase');
      assert.match(mismatchDialog.textContent, /does not match/i);
      [...mismatchDialog.querySelectorAll('button')].find((b) => b.textContent === 'Cancel').click();
    } finally {
      await clearSyncFileHandle();
      if (savedOpen === undefined) delete g.showOpenFilePicker; else g.showOpenFilePicker = savedOpen;
      if (savedSave === undefined) delete g.showSaveFilePicker; else g.showSaveFilePicker = savedSave;
    }
  });
});

test('inline Undo last merge inside Settings restores pre-merge doc', async () => {
  await withSyncUiEnv({ grantOrigin: false }, null, async () => {
    const { deriveMasterKey } = await import('../.test-build/sync/crypto.js');
    const { packSyncEnvelope } = await import('../.test-build/sync/engine.js');
    const { addDial } = await import('../.test-build/data/ops.js');
    const { createEmptySyncState } = await import('../.test-build/sync/types.js');
    const { createSyncCoordinator } = await import('../.test-build/sync/coordinator.js');
    const { persistSyncKeyPreference, saveSyncState } = await import('../.test-build/sync/state.js');
    const { saveSyncFileHandle, clearSyncFileHandle } = await import('../.test-build/sync/file-route.js');

    const key = await deriveMasterKey('inline undo passphrase test!');
    await persistSyncKeyPreference(key, false);

    let doc = createDefaultDoc(false);
    addDial(doc, 'https://local.example/', 'LocalDial');
    const remoteDoc = structuredClone(doc);
    addDial(remoteDoc, 'https://remote.example/', 'RemoteDial');
    let fileText = (await packSyncEnvelope(remoteDoc, createEmptySyncState(), key)).envelopeText;

    const handle = {
      name: 'sync.json',
      async queryPermission() { return 'granted'; },
      async requestPermission() { return 'granted'; },
      async getFile() { return new File([fileText], 'sync.json', { type: 'application/json' }); },
      async createWritable() {
        let buf = '';
        return {
          async write(data) { buf = String(data); },
          async close() { fileText = buf; },
        };
      },
    };
    await saveSyncFileHandle(handle);
    await saveSyncState({ ...createEmptySyncState(), fileEnabled: true, primaryRoute: 'file' });

    const g = globalThis;
    const savedOpen = g.showOpenFilePicker;
    const savedSave = g.showSaveFilePicker;
    g.showOpenFilePicker = async () => [handle];
    g.showSaveFilePicker = async () => handle;

    try {
      const coord = createSyncCoordinator({
        getDoc: () => doc,
        replaceDoc: async (next) => { doc = next; return true; },
        getHandle: async () => handle,
        getKeyMaterial: async () => key,
      });

      const section = buildSyncSection({
        getDoc: () => doc,
        replaceDoc: async (next) => { doc = next; return true; },
        rerenderAll: () => undefined,
        coordinator: coord,
      });
      document.body.append(section);

      const syncBtn = await waitFor(
        () => [...section.querySelectorAll('button')].find((b) => b.textContent === 'Sync now'),
        2000,
        'Sync now button',
      );
      syncBtn.click();

      const undoBtn = await waitFor(
        () => [...section.querySelectorAll('button')].find((b) => b.textContent === 'Undo last merge'),
        2000,
        'inline Undo last merge button',
      );
      assert.ok(doc.dials.some((d) => d.title === 'RemoteDial'));
      undoBtn.click();

      // Confirmation dialog warns plainly that undo affects other synced browsers.
      const confirmDlg = await waitFor(() => document.querySelector('.dialog[aria-label="Undo last sync merge?"]'), 2000, 'undo confirm dialog');
      assert.match(confirmDlg.textContent, /other synced browsers/i);
      // Cancel keeps merged doc intact.
      [...confirmDlg.querySelectorAll('button')].find((b) => b.textContent === 'Cancel').click();
      await waitFor(() => !document.querySelector('.dialog[aria-label="Undo last sync merge?"]'), 2000, 'confirm closed');
      assert.ok(doc.dials.some((d) => d.title === 'RemoteDial'), 'Cancel preserves merged dial');

      // Re-click and confirm actually reverts.
      undoBtn.click();
      const confirmDlg2 = await waitFor(() => document.querySelector('.dialog[aria-label="Undo last sync merge?"]'), 2000, 'undo confirm dialog 2');
      [...confirmDlg2.querySelectorAll('button')].find((b) => b.textContent === 'Undo merge').click();

      await waitFor(() => !doc.dials.some((d) => d.title === 'RemoteDial'), 2000, 'RemoteDial reverted');
      assert.ok(doc.dials.some((d) => d.title === 'LocalDial'));
      await waitFor(() => /Reverted/i.test(section.textContent ?? ''), 2000, 'status updated after undo');
    } finally {
      await clearSyncFileHandle();
      if (savedOpen === undefined) delete g.showOpenFilePicker; else g.showOpenFilePicker = savedOpen;
      if (savedSave === undefined) delete g.showSaveFilePicker; else g.showSaveFilePicker = savedSave;
    }
  });
});

test('Firefox manual mode UI labels manual export and import accurately and requests zero host permissions on mount', async () => {
  let permRequests = 0;
  await withSyncUiEnv({ grantOrigin: false }, null, async () => {
    globalThis.chrome.permissions.request = async () => { permRequests += 1; return false; };
    const g = globalThis;
    const savedOpen = g.showOpenFilePicker;
    const savedSave = g.showSaveFilePicker;
    delete g.showOpenFilePicker;
    delete g.showSaveFilePicker;
    try {
      let doc = createDefaultDoc(false);
      const section = buildSyncSection({
        getDoc: () => doc,
        replaceDoc: async (next) => { doc = next; return true; },
        rerenderAll: () => undefined,
      });
      document.body.append(section);
      const exportBtn = await waitFor(
        () => [...section.querySelectorAll('button')].find((b) => b.textContent === 'Export sync file (manual)'),
        2000,
        'Firefox manual export button',
      );
      assert.ok(exportBtn);
      assert.ok([...section.querySelectorAll('button')].some((b) => b.textContent === 'Import sync file (manual)'));
      assert.equal(permRequests, 0, 'zero permission requests on mount');
    } finally {
      if (savedOpen !== undefined) g.showOpenFilePicker = savedOpen;
      if (savedSave !== undefined) g.showSaveFilePicker = savedSave;
    }
  });
});

test('saveSyncState quota failure is caught and reported cleanly without unhandled rejection', async () => {
  await withSyncUiEnv({ grantOrigin: false }, null, async () => {
    globalThis.chrome.storage.local.set = async () => {
      const err = new Error('QUOTA_BYTES exceeded');
      err.name = 'QuotaExceededError';
      throw err;
    };
    const { saveSyncState } = await import('../.test-build/sync/state.js');
    const { createEmptySyncState } = await import('../.test-build/sync/types.js');
    await assert.rejects(() => saveSyncState(createEmptySyncState()), /storage is full/i);
  });
});

test('Reconnect sync file after restart prompts Unlock (not Create) and coordinator mutex blocks concurrent runs', async () => {
  await withSyncUiEnv({ grantOrigin: false }, null, async () => {
    const { deriveMasterKey } = await import('../.test-build/sync/crypto.js');
    const { packSyncEnvelope } = await import('../.test-build/sync/engine.js');
    const { addDial } = await import('../.test-build/data/ops.js');
    const { createEmptySyncState } = await import('../.test-build/sync/types.js');
    const { createSyncCoordinator } = await import('../.test-build/sync/coordinator.js');
    const { saveSyncFileHandle, clearSyncFileHandle } = await import('../.test-build/sync/file-route.js');
    const { saveSyncState, clearRememberedSyncKey } = await import('../.test-build/sync/state.js');

    const PASS = 'reconnect passphrase test!!';
    const key = await deriveMasterKey(PASS);
    const remoteDoc = createDefaultDoc(false);
    addDial(remoteDoc, 'https://after-restart.example/', 'AfterRestart');
    let fileText = (await packSyncEnvelope(remoteDoc, createEmptySyncState(), key)).envelopeText;
    let perm = 'prompt';

    const handle = {
      name: 'sync.json',
      async queryPermission() { return perm; },
      async requestPermission() { perm = 'granted'; return 'granted'; },
      async getFile() { return new File([fileText], 'sync.json', { type: 'application/json' }); },
      async createWritable() {
        let buf = '';
        return {
          async write(data) { buf = String(data); },
          async close() { fileText = buf; },
        };
      },
    };

    const g = globalThis;
    const savedOpen = g.showOpenFilePicker;
    const savedSave = g.showSaveFilePicker;
    g.showOpenFilePicker = async () => [handle];
    g.showSaveFilePicker = async () => handle;

    try {
      await saveSyncFileHandle(handle);
      await saveSyncState({ ...createEmptySyncState(), fileEnabled: true, primaryRoute: 'file', rememberKey: false });
      await clearRememberedSyncKey();

      let doc = createDefaultDoc(false);
      const section = buildSyncSection({
        getDoc: () => doc,
        replaceDoc: async (next) => { doc = next; return true; },
        rerenderAll: () => undefined,
      });
      document.body.append(section);

      const reconnectBtn = await waitFor(
        () => [...section.querySelectorAll('button')].find((b) => b.textContent === 'Reconnect sync file'),
        2000,
        'Reconnect sync file button',
      );
      reconnectBtn.click();

      const unlockDialog = await waitFor(() => document.querySelector('.dialog'), 2000, 'unlock dialog on reconnect');
      assert.equal(unlockDialog.getAttribute('aria-label'), 'Unlock sync passphrase');
      unlockDialog.querySelector('input[type="password"]').value = PASS;
      [...unlockDialog.querySelectorAll('button')].find((b) => b.textContent === 'Unlock').click();
      await waitFor(() => doc.dials.some((d) => d.title === 'AfterRestart'), 3000, 'merged after reconnect');
      await waitFor(
        () => /Synced/i.test(document.querySelector('.toast')?.textContent ?? '') &&
          !/Last synced: Never/i.test(section.querySelector('.sync-status-line')?.textContent ?? 'Last synced: Never'),
        3000,
        'reconnect sync finished',
      );

      // Concurrent calls on one shared coordinator serialize via running mutex.
      let releaseRead;
      const slowHandle = {
        ...handle,
        async getFile() {
          await new Promise((r) => { releaseRead = r; });
          return new File([fileText], 'sync.json', { type: 'application/json' });
        },
      };
      const sharedCoord = createSyncCoordinator({
        getDoc: () => doc,
        replaceDoc: async (next) => { doc = next; return true; },
        getHandle: async () => slowHandle,
        getKeyMaterial: async () => key,
      });
      const firstRun = sharedCoord.runSyncNow(key);
      await waitFor(() => Boolean(releaseRead), 1000, 'first sync entered slow read');
      const secondRun = await sharedCoord.runSyncNow(key);
      assert.equal(secondRun.ok, false);
      assert.match(secondRun.message, /already running/i);
      releaseRead();
      await firstRun;
    } finally {
      await clearSyncFileHandle();
      if (savedOpen === undefined) delete g.showOpenFilePicker; else g.showOpenFilePicker = savedOpen;
      if (savedSave === undefined) delete g.showSaveFilePicker; else g.showSaveFilePicker = savedSave;
    }
  });
});

test('Change passphrase reloads post-sync WebDAV ETag/generation and rolls back cleanly on failure', async () => {
  const { deriveMasterKey, decryptSyncEnvelope } = await import('../.test-build/sync/crypto.js');
  const { packSyncEnvelope } = await import('../.test-build/sync/engine.js');
  const { addDial } = await import('../.test-build/data/ops.js');
  const { createEmptySyncState } = await import('../.test-build/sync/types.js');
  const { saveSyncState, loadSyncState, persistSyncKeyPreference, loadRememberedSyncKey } = await import('../.test-build/sync/state.js');
  const { saveSyncFileHandle, clearSyncFileHandle } = await import('../.test-build/sync/file-route.js');

  const OLD_PASS = 'old-passphrase-for-change-test!';
  const NEW_PASS = 'new-passphrase-for-change-test!';
  const oldKey = await deriveMasterKey(OLD_PASS);

  let serverDoc = createDefaultDoc(false);
  addDial(serverDoc, 'https://from-other.example/', 'FromOther');
  let serverBody = (await packSyncEnvelope(serverDoc, createEmptySyncState(), oldKey)).envelopeText;
  let serverEtag = '"etag-v1"';
  let etagSeq = 1;
  let forcePutFail = false;

  const mockFetch = async (_url, init = {}) => {
    const method = (init.method ?? 'GET').toUpperCase();
    if (method === 'GET') {
      return new Response(serverBody, { status: 200, headers: { ETag: serverEtag } });
    }
    if (method === 'PUT') {
      if (forcePutFail) return new Response('', { status: 500 });
      const ifMatch = init.headers?.['If-Match'] ?? init.headers?.['if-match'];
      if (ifMatch && ifMatch !== serverEtag) return new Response('', { status: 412 });
      serverBody = String(init.body ?? '');
      etagSeq += 1;
      serverEtag = `"etag-v${etagSeq}"`;
      return new Response('', { status: 200, headers: { ETag: serverEtag } });
    }
    return new Response('', { status: 405 });
  };

  await withSyncUiEnv({ grantOrigin: true }, mockFetch, async () => {
    await saveWebDavConfig({
      url: 'https://dav.example.com/free-new-tab-sync.json',
      username: 'alice',
      appPassword: 'app-password',
    });
    await saveSyncState({
      ...createEmptySyncState(),
      webdavEnabled: true,
      primaryRoute: 'webdav',
      lastGeneration: 0,
      lastEtag: '"etag-stale"',
      lastVaultSalt: oldKey.vaultSalt,
      lastKdfIterations: oldKey.iterations,
    });
    await persistSyncKeyPreference(oldKey, false);

    let doc = createDefaultDoc(false);
    const section = buildSyncSection({
      getDoc: () => doc,
      replaceDoc: async (next) => { doc = next; return true; },
      rerenderAll: () => undefined,
    });
    document.body.append(section);

    // 1) WebDAV success path: already unlocked with oldKey -> pre-sync updates ETag to "etag-v1", re-encrypt succeeds with "etag-v2".
    const changeBtn = await waitFor(
      () => [...section.querySelectorAll('button')].find((b) => b.textContent === 'Change passphrase'),
      2000,
      'Change passphrase button',
    );
    changeBtn.click();
    const createDialog = await waitFor(() => document.querySelector('.dialog[aria-label="Create sync passphrase"]'), 3000, 'create new pass');
    const pwInputs = [...createDialog.querySelectorAll('input[type="password"]')];
    pwInputs[0].value = NEW_PASS;
    pwInputs[0].dispatchEvent(new dom.window.Event('input'));
    pwInputs[1].value = NEW_PASS;
    pwInputs[1].dispatchEvent(new dom.window.Event('input'));
    const savedCb = createDialog.querySelector('input[type="checkbox"]');
    savedCb.checked = true;
    savedCb.dispatchEvent(new dom.window.Event('change'));
    [...createDialog.querySelectorAll('button')].find((b) => b.textContent === 'Create').click();

    await waitFor(
      async () => /re-encrypted/i.test((await loadSyncState()).status.result ?? ''),
      5000,
      'WebDAV re-encrypted with post-sync ETag',
    );
    const postReencEtag = (await loadSyncState()).lastEtag;
    assert.equal(postReencEtag, serverEtag, 'saved lastEtag matches latest server ETag');
    const decNew = await decryptSyncEnvelope(serverBody, { passphrase: NEW_PASS });
    assert.equal(decNew.ok, true, 'server envelope decrypts with new passphrase');

    // 2) Forced WebDAV rollback path with mismatched cached key: prompts Unlock, then PUT 500 rolls back to ACTUAL unlocking key (NEW_PASS), not staleKey.
    const staleKey = await deriveMasterKey('stale-wrong-cached-key!');
    await persistSyncKeyPreference(staleKey, false);
    forcePutFail = true;
    const changeBtn2 = await waitFor(
      () => [...section.querySelectorAll('button')].find((b) => b.textContent === 'Change passphrase'),
      2000,
      'Change passphrase button 2',
    );
    changeBtn2.click();
    const unlock2 = await waitFor(() => document.querySelector('.dialog[aria-label="Unlock sync passphrase"]'), 2000, 'unlock 2');
    unlock2.querySelector('input[type="password"]').value = NEW_PASS;
    [...unlock2.querySelectorAll('button')].find((b) => b.textContent === 'Unlock').click();
    const create2 = await waitFor(() => document.querySelector('.dialog[aria-label="Create sync passphrase"]'), 3000, 'create 2');
    const pw2 = [...create2.querySelectorAll('input[type="password"]')];
    pw2[0].value = 'third-passphrase-never-saved!';
    pw2[0].dispatchEvent(new dom.window.Event('input'));
    pw2[1].value = 'third-passphrase-never-saved!';
    pw2[1].dispatchEvent(new dom.window.Event('input'));
    const cb2 = create2.querySelector('input[type="checkbox"]');
    cb2.checked = true;
    cb2.dispatchEvent(new dom.window.Event('change'));
    [...create2.querySelectorAll('button')].find((b) => b.textContent === 'Create').click();

    await waitFor(() => Boolean(document.querySelector('.toast')?.textContent?.includes('Passphrase not changed')), 5000, 'rollback toast');
    assert.equal((await loadSyncState()).lastEtag, postReencEtag, 'rollback kept post-sync ETag');
    const restoredKey = await loadRememberedSyncKey();
    assert.equal(restoredKey?.vaultSalt, decNew.keyMaterial.vaultSalt, 'rollback kept actual unlocking key');
    await waitFor(() => section.querySelector('[data-route="webdav"]'), 2000, 'section settled after rollback');

    // 3) Forced File route rollback path: createWritable throws -> preserves post-sync generation and key.
    let fileText = serverBody;
    let failWrite = false;
    const fileHandle = {
      name: 'sync.json',
      async queryPermission() { return 'granted'; },
      async requestPermission() { return 'granted'; },
      async getFile() { return new File([fileText], 'sync.json', { type: 'application/json' }); },
      async createWritable() {
        if (failWrite) throw new Error('disk full');
        let buf = '';
        return {
          async write(data) { buf = String(data); },
          async close() { fileText = buf; },
        };
      },
    };
    const g = globalThis;
    const savedOpen = g.showOpenFilePicker;
    const savedSave = g.showSaveFilePicker;
    g.showOpenFilePicker = async () => [fileHandle];
    g.showSaveFilePicker = async () => fileHandle;
    try {
      await saveSyncFileHandle(fileHandle);
      await saveSyncState({
        ...createEmptySyncState(),
        fileEnabled: true,
        webdavEnabled: false,
        primaryRoute: 'file',
        lastGeneration: 0,
        lastVaultSalt: decNew.keyMaterial.vaultSalt,
        lastKdfIterations: decNew.keyMaterial.iterations,
      });
      await persistSyncKeyPreference(staleKey, false);
      section.remove();
      const fileSection = buildSyncSection({
        getDoc: () => doc,
        replaceDoc: async (next) => { doc = next; return true; },
        rerenderAll: () => undefined,
      });
      document.body.append(fileSection);
      const changeBtn3 = await waitFor(
        () => [...fileSection.querySelectorAll('button')].find((b) => b.textContent === 'Change passphrase'),
        2000,
        'Change passphrase button 3',
      );
      changeBtn3.click();
      const unlock3 = await waitFor(() => document.querySelector('.dialog[aria-label="Unlock sync passphrase"]'), 2000, 'unlock 3');
      unlock3.querySelector('input[type="password"]').value = NEW_PASS;
      [...unlock3.querySelectorAll('button')].find((b) => b.textContent === 'Unlock').click();
      const create3 = await waitFor(() => document.querySelector('.dialog[aria-label="Create sync passphrase"]'), 3000, 'create 3');
      const pw3 = [...create3.querySelectorAll('input[type="password"]')];
      pw3[0].value = 'fourth-passphrase-never-saved!';
      pw3[0].dispatchEvent(new dom.window.Event('input'));
      pw3[1].value = 'fourth-passphrase-never-saved!';
      pw3[1].dispatchEvent(new dom.window.Event('input'));
      const cb3 = create3.querySelector('input[type="checkbox"]');
      cb3.checked = true;
      cb3.dispatchEvent(new dom.window.Event('change'));
      // Fail the re-encrypt write (after pre-sync has already succeeded).
      document.querySelector('.toast')?.remove();
      failWrite = true;
      [...create3.querySelectorAll('button')].find((b) => b.textContent === 'Create').click();

      await waitFor(() => /disk full/i.test(document.querySelector('.toast')?.textContent ?? ''), 5000, 'file rollback toast');
      const keyAfter = await loadRememberedSyncKey();
      assert.equal(keyAfter?.vaultSalt, decNew.keyMaterial.vaultSalt, 'file rollback restored unlocking key');
      await new Promise((r) => setTimeout(r, 50));
    } finally {
      await clearSyncFileHandle();
      if (savedOpen === undefined) delete g.showOpenFilePicker; else g.showOpenFilePicker = savedOpen;
      if (savedSave === undefined) delete g.showSaveFilePicker; else g.showSaveFilePicker = savedSave;
    }
  });
});

test('Create sync file, Enable WebDAV, and Firefox Export prompt Unlock when another route/passphrase exists and preserve primaryRoute', async () => {
  const { deriveMasterKey } = await import('../.test-build/sync/crypto.js');
  const { packSyncEnvelope } = await import('../.test-build/sync/engine.js');
  const { createEmptySyncState } = await import('../.test-build/sync/types.js');
  const { saveSyncState, loadSyncState, clearRememberedSyncKey } = await import('../.test-build/sync/state.js');

  const PASS = 'existing-vault-passphrase-test!';
  const existingKey = await deriveMasterKey(PASS);
  const envText = (await packSyncEnvelope(createDefaultDoc(false), createEmptySyncState(), existingKey)).envelopeText;

  await withSyncUiEnv(
    { grantOrigin: true },
    async () => new Response(envText, { status: 200, headers: { ETag: '"e1"' } }),
    async () => {
      const g = globalThis;
      const savedOpen = g.showOpenFilePicker;
      const savedSave = g.showSaveFilePicker;
      const dummyHandle = {
        name: 'new-sync.json',
        async queryPermission() { return 'granted'; },
        async requestPermission() { return 'granted'; },
        async getFile() { return new File([''], 'new-sync.json', { type: 'application/json' }); },
        async createWritable() { return { async write() {}, async close() {} }; },
      };
      g.showOpenFilePicker = async () => [dummyHandle];
      g.showSaveFilePicker = async () => dummyHandle;
      try {
        // WebDAV enabled + locked session -> Create sync file opens Unlock (not Create) and keeps primaryRoute = 'webdav'.
        await saveWebDavConfig({ url: 'https://dav.example.com/sync.json', username: 'u', appPassword: 'p' });
        await saveSyncState({
          ...createEmptySyncState(),
          webdavEnabled: true,
          fileEnabled: false,
          primaryRoute: 'webdav',
          lastGeneration: 1,
          lastVaultSalt: existingKey.vaultSalt,
          lastKdfIterations: existingKey.iterations,
        });
        await clearRememberedSyncKey();

        let doc = createDefaultDoc(false);
        const section = buildSyncSection({
          getDoc: () => doc,
          replaceDoc: async (next) => { doc = next; return true; },
          rerenderAll: () => undefined,
        });
        document.body.append(section);
        const createFileBtn = await waitFor(
          () => [...section.querySelectorAll('button')].find((b) => b.textContent === 'Create sync file'),
          2000,
          'Create sync file btn',
        );
        createFileBtn.click();
        const unlockDlg = await waitFor(() => document.querySelector('.dialog'), 2000, 'unlock dialog on Create sync file');
        assert.equal(unlockDlg.getAttribute('aria-label'), 'Unlock sync passphrase');
        unlockDlg.querySelector('input[type="password"]').value = PASS;
        [...unlockDlg.querySelectorAll('button')].find((b) => b.textContent === 'Unlock').click();
        await waitFor(async () => (await loadSyncState()).fileEnabled === true, 3000, 'file enabled');
        assert.equal((await loadSyncState()).primaryRoute, 'webdav', 'primaryRoute stays webdav');

        // Firefox manual Export with lastGeneration > 0 + lastVaultSalt + locked session opens Unlock (not Create).
        delete g.showOpenFilePicker;
        delete g.showSaveFilePicker;
        await clearRememberedSyncKey();
        await saveSyncState({
          ...createEmptySyncState(),
          fileEnabled: false,
          webdavEnabled: false,
          lastGeneration: 2,
          lastVaultSalt: existingKey.vaultSalt,
          lastKdfIterations: existingKey.iterations,
        });
        section.remove();
        const ffSection = buildSyncSection({
          getDoc: () => doc,
          replaceDoc: async (next) => { doc = next; return true; },
          rerenderAll: () => undefined,
        });
        document.body.append(ffSection);
        const exportBtn = await waitFor(
          () => [...ffSection.querySelectorAll('button')].find((b) => b.textContent === 'Export sync file (manual)'),
          2000,
          'Export sync file (manual)',
        );
        exportBtn.click();
        const ffUnlock = await waitFor(() => document.querySelector('.dialog'), 2000, 'unlock dialog on Firefox export');
        assert.equal(ffUnlock.getAttribute('aria-label'), 'Unlock sync passphrase');
        [...ffUnlock.querySelectorAll('button')].find((b) => b.textContent === 'Cancel').click();
      } finally {
        if (savedOpen === undefined) delete g.showOpenFilePicker; else g.showOpenFilePicker = savedOpen;
        if (savedSave === undefined) delete g.showSaveFilePicker; else g.showSaveFilePicker = savedSave;
      }
    },
  );
});

test('cancelling passphrase on Enable WebDAV leaves WebDAV disabled with clear inline note', async () => {
  await withSyncUiEnv(
    { grantOrigin: true },
    async () => new Response('', { status: 404 }),
    async ({ localStore }) => {
      let doc = createDefaultDoc(false);
      const section = buildSyncSection({
        getDoc: () => doc,
        replaceDoc: async (next) => { doc = next; return true; },
        rerenderAll: () => undefined,
      });
      document.body.append(section);
      const userInput = await waitFor(() => section.querySelector('input[aria-label="WebDAV username"]'), 2000, 'dav user input');
      const passInput = section.querySelector('input[aria-label="WebDAV app password"]');
      userInput.value = 'alice@koofr.eu';
      userInput.dispatchEvent(new dom.window.Event('input'));
      passInput.value = 'app-pass';
      passInput.dispatchEvent(new dom.window.Event('input'));
      const enableBtn = [...section.querySelectorAll('button')].find((b) => b.textContent === 'Enable WebDAV');
      enableBtn.click();

      const createDlg = await waitFor(() => document.querySelector('.dialog[aria-label="Create sync passphrase"]'), 2000, 'passphrase dialog');
      [...createDlg.querySelectorAll('button')].find((b) => b.textContent === 'Cancel').click();

      const alertEl = await waitFor(
        () => {
          const node = section.querySelector('[data-route="webdav"] [role="alert"]');
          return node && /cancelled/i.test(node.textContent ?? '') ? node : null;
        },
        2000,
        'inline cancel note',
      );
      assert.match(alertEl.textContent, /not enabled/i);
      assert.equal(localStore['sync.state.v1']?.webdavEnabled ?? false, false, 'WebDAV stays disabled on cancel');
    },
  );
});

test('openSettings wires ctx.syncCoordinator into buildSyncSection', async () => {
  const { deriveMasterKey } = await import('../.test-build/sync/crypto.js');
  const { createEmptySyncState } = await import('../.test-build/sync/types.js');
  const { createSyncCoordinator } = await import('../.test-build/sync/coordinator.js');
  const { persistSyncKeyPreference, saveSyncState } = await import('../.test-build/sync/state.js');

  await withSyncUiEnv({ grantOrigin: false }, null, async () => {
    const { openSettings } = await import('../.test-build/ui/settings.js');
    const g = globalThis;
    const savedOpen = g.showOpenFilePicker;
    const savedSave = g.showSaveFilePicker;
    const key = await deriveMasterKey('settings-coordinator-key-test!');
    await persistSyncKeyPreference(key, false);
    await saveSyncState({ ...createEmptySyncState(), fileEnabled: true, primaryRoute: 'file' });

    let release;
    const slowHandle = {
      name: 'sync.json',
      async queryPermission() { return 'granted'; },
      async requestPermission() { return 'granted'; },
      async getFile() {
        return new File([''], 'sync.json', { type: 'application/json' });
      },
      async createWritable() {
        await new Promise((r) => { release = r; });
        return { async write() {}, async close() {} };
      },
    };
    g.showOpenFilePicker = async () => [slowHandle];
    g.showSaveFilePicker = async () => slowHandle;
    try {
      let doc = createDefaultDoc(false);
      const sharedCoord = createSyncCoordinator({
        getDoc: () => doc,
        replaceDoc: async (next) => { doc = next; return true; },
        getHandle: async () => slowHandle,
        getKeyMaterial: async () => key,
      });

      openSettings({
        getDoc: () => doc,
        mutate: async (fn) => { fn(doc); },
        replaceDoc: async (next) => { doc = next; return true; },
        reset: async () => true,
        pickWallpaper: async () => '#000000',
        rerenderAll: () => undefined,
        addDial: () => undefined,
        newFolder: () => undefined,
        syncCoordinator: sharedCoord,
      });

      const syncBtn = await waitFor(
        () => [...document.querySelectorAll('.dialog button')].find((b) => b.textContent === 'Sync now'),
        2000,
        'Sync now inside Settings',
      );
      const inFlight = sharedCoord.runSyncNow(key);
      await waitFor(() => Boolean(release), 2000, 'shared coordinator entered slow write');
      syncBtn.click();
      await waitFor(
        () => /already running/i.test(document.querySelector('.toast')?.textContent ?? ''),
        2000,
        'Settings Sync now hit shared coordinator mutex',
      );
      release();
      await inFlight;
    } finally {
      if (savedOpen === undefined) delete g.showOpenFilePicker; else g.showOpenFilePicker = savedOpen;
      if (savedSave === undefined) delete g.showSaveFilePicker; else g.showSaveFilePicker = savedSave;
    }
  });
});

test('clicking Forget key when storage.local.set hits QuotaExceededError renders error cleanly', async () => {
  const { deriveMasterKey } = await import('../.test-build/sync/crypto.js');
  const { persistSyncKeyPreference } = await import('../.test-build/sync/state.js');
  await withSyncUiEnv({ grantOrigin: false }, null, async () => {
    const key = await deriveMasterKey('quota-ui-click-key-test!');
    await persistSyncKeyPreference(key, false);

    let doc = createDefaultDoc(false);
    const section = buildSyncSection({
      getDoc: () => doc,
      replaceDoc: async (next) => { doc = next; return true; },
      rerenderAll: () => undefined,
    });
    document.body.append(section);

    const forgetBtn = await waitFor(
      () => [...section.querySelectorAll('button')].find((b) => b.textContent === 'Forget key'),
      2000,
      'Forget key button',
    );
    globalThis.chrome.storage.local.set = async () => {
      const err = new Error('QUOTA_BYTES exceeded');
      err.name = 'QuotaExceededError';
      throw err;
    };
    forgetBtn.click();
    await waitFor(
      () => /storage is full/i.test(section.textContent ?? '') || /storage is full/i.test(document.querySelector('.toast')?.textContent ?? ''),
      2000,
      'quota error surfaced in UI',
    );
  });
});

test('locked passphrase button opens Unlock, and lastKeyVerifier rejects typos on offline Export', async () => {
  const { deriveMasterKey } = await import('../.test-build/sync/crypto.js');
  const { createEmptySyncState } = await import('../.test-build/sync/types.js');
  const { computeKeyVerifier, saveSyncState, clearRememberedSyncKey, loadRememberedSyncKey } = await import('../.test-build/sync/state.js');

  const PASS = 'real-vault-passphrase-value!';
  const realKey = await deriveMasterKey(PASS);
  const verifier = await computeKeyVerifier(realKey);

  await withSyncUiEnv({ grantOrigin: false }, null, async () => {
    // Locked session with fileEnabled: true -> button says "Unlock passphrase" and opens Unlock (not Create).
    await saveSyncState({
      ...createEmptySyncState(),
      fileEnabled: true,
      rememberKey: true,
      lastGeneration: 3,
      lastVaultSalt: realKey.vaultSalt,
      lastKdfIterations: realKey.iterations,
      lastKeyVerifier: verifier,
    });
    await clearRememberedSyncKey();

    let doc = createDefaultDoc(false);
    const sec = buildSyncSection({
      getDoc: () => doc,
      replaceDoc: async (next) => { doc = next; return true; },
      rerenderAll: () => undefined,
    });
    document.body.append(sec);

    const unlockBtn = await waitFor(
      () => [...sec.querySelectorAll('button')].find((b) => b.textContent === 'Unlock passphrase'),
      2000,
      'Unlock passphrase button when locked with active target',
    );
    unlockBtn.click();
    const dlg = await waitFor(() => document.querySelector('.dialog'), 2000, 'unlock dialog when locked');
    assert.equal(dlg.getAttribute('aria-label'), 'Unlock sync passphrase');

    // Wrong passphrase (single typo) is rejected by lastKeyVerifier and never saved.
    dlg.querySelector('input[type="password"]').value = 'real-vault-passphrase-valuX!';
    [...dlg.querySelectorAll('button')].find((b) => b.textContent === 'Unlock').click();
    await waitFor(
      () => /wrong passphrase/i.test(document.querySelector('.toast')?.textContent ?? ''),
      3000,
      'wrong passphrase toast from verifier',
    );
    assert.equal(await loadRememberedSyncKey(), null, 'mistyped key was not stored');

    // Correct passphrase unlocks cleanly.
    document.querySelector('.toast')?.remove();
    const unlockBtn2 = await waitFor(
      () => [...sec.querySelectorAll('button')].find((b) => b.textContent === 'Unlock passphrase'),
      2000,
      'Unlock passphrase button retry',
    );
    unlockBtn2.click();
    const dlg2 = await waitFor(() => document.querySelector('.dialog[aria-label="Unlock sync passphrase"]'), 2000, 'unlock dialog 2');
    dlg2.querySelector('input[type="password"]').value = PASS;
    [...dlg2.querySelectorAll('button')].find((b) => b.textContent === 'Unlock').click();
    await waitFor(async () => (await loadRememberedSyncKey()) !== null, 3000, 'real key unlocked and stored');
  });
});

test('Enable WebDAV on empty remote (404) while Synced folder has an envelope opens Unlock and preserves primaryRoute', async () => {
  const { deriveMasterKey } = await import('../.test-build/sync/crypto.js');
  const { packSyncEnvelope } = await import('../.test-build/sync/engine.js');
  const { createEmptySyncState } = await import('../.test-build/sync/types.js');
  const { saveSyncState, loadSyncState, clearRememberedSyncKey } = await import('../.test-build/sync/state.js');
  const { saveSyncFileHandle, clearSyncFileHandle } = await import('../.test-build/sync/file-route.js');

  const PASS = 'empty-dav-vault-passphrase!';
  const existingKey = await deriveMasterKey(PASS);
  const envText = (await packSyncEnvelope(createDefaultDoc(false), createEmptySyncState(), existingKey)).envelopeText;

  await withSyncUiEnv(
    { grantOrigin: true },
    async () => new Response('', { status: 404 }),
    async () => {
      const g = globalThis;
      const savedOpen = g.showOpenFilePicker;
      const savedSave = g.showSaveFilePicker;
      const handle = {
        name: 'sync.json',
        async queryPermission() { return 'granted'; },
        async requestPermission() { return 'granted'; },
        async getFile() { return new File([envText], 'sync.json', { type: 'application/json' }); },
        async createWritable() { return { async write() {}, async close() {} }; },
      };
      g.showOpenFilePicker = async () => [handle];
      g.showSaveFilePicker = async () => handle;
      try {
        await saveSyncFileHandle(handle);
        await saveSyncState({
          ...createEmptySyncState(),
          fileEnabled: true,
          webdavEnabled: false,
          primaryRoute: 'file',
          lastGeneration: 1,
          lastVaultSalt: existingKey.vaultSalt,
          lastKdfIterations: existingKey.iterations,
        });
        await clearRememberedSyncKey();

        let doc = createDefaultDoc(false);
        const section = buildSyncSection({
          getDoc: () => doc,
          replaceDoc: async (next) => { doc = next; return true; },
          rerenderAll: () => undefined,
        });
        document.body.append(section);
        const userInput = await waitFor(() => section.querySelector('input[aria-label="WebDAV username"]'), 2000, 'dav user input');
        const passInput = section.querySelector('input[aria-label="WebDAV app password"]');
        userInput.value = 'alice@koofr.eu';
        userInput.dispatchEvent(new dom.window.Event('input'));
        passInput.value = 'app-pass';
        passInput.dispatchEvent(new dom.window.Event('input'));
        [...section.querySelectorAll('button')].find((b) => b.textContent === 'Enable WebDAV').click();

        const unlockDlg = await waitFor(() => document.querySelector('.dialog'), 2000, 'unlock dialog on empty WebDAV');
        assert.equal(unlockDlg.getAttribute('aria-label'), 'Unlock sync passphrase');
        [...unlockDlg.querySelectorAll('button')].find((b) => b.textContent === 'Cancel').click();
        await waitFor(
          () => /cancelled/i.test(section.querySelector('[data-route="webdav"] [role="alert"]')?.textContent ?? ''),
          2000,
          'cancel alert',
        );
        assert.equal((await loadSyncState()).primaryRoute, 'file', 'primaryRoute remains file');
      } finally {
        await clearSyncFileHandle();
        if (savedOpen === undefined) delete g.showOpenFilePicker; else g.showOpenFilePicker = savedOpen;
        if (savedSave === undefined) delete g.showSaveFilePicker; else g.showSaveFilePicker = savedSave;
      }
    },
  );
});

test('lastKeyVerifier never persists when rememberKey is false and Forget key clears it', async () => {
  const { deriveMasterKey } = await import('../.test-build/sync/crypto.js');
  const { createEmptySyncState } = await import('../.test-build/sync/types.js');
  const {
    SYNC_KEY_STORAGE_KEY,
    SYNC_STATE_KEY,
    computeKeyVerifier,
    loadSyncState,
    persistSyncKeyPreference,
    saveSyncState,
  } = await import('../.test-build/sync/state.js');

  const key = await deriveMasterKey('verifier-privacy-check-key!');
  const verifier = await computeKeyVerifier(key);

  await withSyncUiEnv({ grantOrigin: false }, null, async () => {
    // Part 1: rememberKey false must strip/omit lastKeyVerifier in storage.local.
    await saveSyncState({
      ...createEmptySyncState(),
      rememberKey: false,
      lastVaultSalt: key.vaultSalt,
      lastKdfIterations: key.iterations,
      lastKeyVerifier: verifier,
    });
    const rawUnremembered = (await globalThis.chrome.storage.local.get(SYNC_STATE_KEY))[SYNC_STATE_KEY];
    assert.equal(rawUnremembered.lastKeyVerifier, null, 'lastKeyVerifier must not persist when rememberKey is false');
    assert.equal((await loadSyncState()).lastKeyVerifier, null);

    // Part 2: rememberKey true persists lastKeyVerifier, and Forget key clears both key and verifier.
    await persistSyncKeyPreference(key, true);
    await saveSyncState({
      ...createEmptySyncState(),
      rememberKey: true,
      lastVaultSalt: key.vaultSalt,
      lastKdfIterations: key.iterations,
      lastKeyVerifier: verifier,
    });
    const rawRemembered = (await globalThis.chrome.storage.local.get(SYNC_STATE_KEY))[SYNC_STATE_KEY];
    assert.equal(rawRemembered.lastKeyVerifier, verifier, 'lastKeyVerifier persists while rememberKey is true');

    let doc = createDefaultDoc(false);
    const section = buildSyncSection({
      getDoc: () => doc,
      replaceDoc: async (next) => { doc = next; return true; },
      rerenderAll: () => undefined,
    });
    document.body.append(section);

    const forgetBtn = await waitFor(
      () => [...section.querySelectorAll('button')].find((b) => b.textContent === 'Forget key'),
      2000,
      'Forget key button',
    );
    forgetBtn.click();
    await waitFor(
      () => /cleared/i.test(document.querySelector('.toast')?.textContent ?? ''),
      2000,
      'key cleared toast',
    );

    const got = await globalThis.chrome.storage.local.get([SYNC_KEY_STORAGE_KEY, SYNC_STATE_KEY]);
    assert.equal(got[SYNC_KEY_STORAGE_KEY], undefined, 'Forget key removes remembered key');
    assert.equal(got[SYNC_STATE_KEY].rememberKey, false, 'Forget key resets rememberKey');
    assert.equal(got[SYNC_STATE_KEY].lastKeyVerifier, null, 'Forget key clears lastKeyVerifier');
  });
});

test('offline Firefox manual export with rememberKey false requires double-entry confirmation and optional file verification', async () => {
  const { deriveMasterKey } = await import('../.test-build/sync/crypto.js');
  const { createEmptySyncState } = await import('../.test-build/sync/types.js');
  const { SYNC_KEY_STORAGE_KEY, SYNC_STATE_KEY, saveSyncState } = await import('../.test-build/sync/state.js');
  const { packSyncEnvelope } = await import('../.test-build/sync/engine.js');

  const realPass = 'offline-real-firefox-passphrase!';
  const typoPass = 'offline-real-firefox-passphrasX!';
  const key = await deriveMasterKey(realPass);
  const existingEnv = await packSyncEnvelope(createDefaultDoc(false), createEmptySyncState(), key);

  await withSyncUiEnv({ isFirefox: true, grantOrigin: false }, null, async () => {
    // Remember off: lastKeyVerifier must remain null, session key cleared (restart simulation).
    await saveSyncState({
      ...createEmptySyncState(),
      lastGeneration: 1,
      lastVaultSalt: key.vaultSalt,
      lastKdfIterations: key.iterations,
      rememberKey: false,
      lastKeyVerifier: null,
    });
    const rawState = (await globalThis.chrome.storage.local.get(SYNC_STATE_KEY))[SYNC_STATE_KEY];
    assert.equal(rawState.lastKeyVerifier, null, 'no verifier stored when rememberKey is false');
    await globalThis.chrome.storage.local.remove(SYNC_KEY_STORAGE_KEY);
    await globalThis.chrome.storage.session?.remove?.(SYNC_KEY_STORAGE_KEY);

    let downloads = 0;
    const origClick = window.HTMLAnchorElement.prototype.click;
    window.HTMLAnchorElement.prototype.click = function clickSpy() { downloads += 1; };
    try {
      let doc = createDefaultDoc(false);
      const section = buildSyncSection({
        getDoc: () => doc,
        replaceDoc: async (next) => { doc = next; return true; },
        rerenderAll: () => undefined,
      });
      document.body.append(section);

      const exportBtn = await waitFor(
        () => [...section.querySelectorAll('button')].find((b) => /Export sync file/i.test(b.textContent ?? '')),
        2000,
        'manual export button',
      );
      exportBtn.click();

      const confirmInput = await waitFor(
        () => document.querySelector('[data-role="unlock-confirm"]'),
        2000,
        'repeat passphrase confirm field',
      );
      const passInput = document.querySelector('input[aria-label="Sync passphrase"]');
      const unlockBtn = [...document.querySelectorAll('.dialog button')].find((b) => b.textContent === 'Unlock');
      passInput.value = realPass;
      confirmInput.value = typoPass;
      unlockBtn.click();

      await waitFor(
        () => /do not match/i.test(document.querySelector('.dialog .error')?.textContent ?? ''),
        2000,
        'mismatch error',
      );
      assert.equal(downloads, 0, 'typo export blocked');

      // Optional file verification rejects a wrong passphrase even when typed identically twice.
      const verifyInput = document.querySelector('[data-role="unlock-verify-file"]');
      assert.ok(verifyInput, 'optional sync file verifier input rendered');
      Object.defineProperty(verifyInput, 'files', {
        configurable: true,
        value: [{ name: 'sync.json', text: async () => existingEnv.envelopeText }],
      });
      verifyInput.dispatchEvent(new window.Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 20));
      passInput.value = typoPass;
      confirmInput.value = typoPass;
      unlockBtn.click();

      await waitFor(
        () => /wrong passphrase/i.test(document.querySelector('.dialog .error')?.textContent ?? ''),
        3000,
        'file verify wrong passphrase error',
      );
      assert.equal(downloads, 0, 'wrong passphrase export blocked by file verification');
      document.querySelector('.dialog button')?.click();
    } finally {
      window.HTMLAnchorElement.prototype.click = origClick;
    }
  });
});

test('unreadable, pending, or oversized verification file blocks Unlock honestly instead of silently bypassing', async () => {
  const { openUnlockPassphraseDialog } = await import('../.test-build/ui/sync-modals.js');
  const { SYNC_MAX_ENVELOPE_BYTES } = await import('../.test-build/sync/types.js');

  await withSyncUiEnv({ isFirefox: true, grantOrigin: false }, null, async () => {
    // 1. Unreadable file (.text() rejects) must block Unlock.
    let verifyCalls = 0;
    const pErr = openUnlockPassphraseDialog({
      requireConfirm: true,
      onVerifyFile: async () => { verifyCalls += 1; return { ok: true }; },
    });
    const inputErr = document.querySelector('[data-role="unlock-verify-file"]');
    Object.defineProperty(inputErr, 'files', {
      configurable: true,
      value: [{ name: 'corrupt.json', size: 120, text: async () => { throw new Error('ReadError'); } }],
    });
    inputErr.dispatchEvent(new window.Event('change', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 20));
    document.querySelector('input[aria-label="Sync passphrase"]').value = 'matching-pass!';
    document.querySelector('[data-role="unlock-confirm"]').value = 'matching-pass!';
    [...document.querySelectorAll('.dialog button')].find((b) => b.textContent === 'Unlock').click();
    await waitFor(
      () => /could not read/i.test(document.querySelector('.dialog .error')?.textContent ?? ''),
      1500,
      'unreadable file error',
    );
    assert.equal(verifyCalls, 0);
    [...document.querySelectorAll('.dialog button')].find((b) => b.textContent === 'Cancel').click();
    assert.equal(await pErr, null, 'unreadable file never resolved unlock');

    // 2. Pending file read must block Unlock.
    let releaseRead;
    const pPending = openUnlockPassphraseDialog({
      requireConfirm: true,
      onVerifyFile: async () => ({ ok: true }),
    });
    const inputPending = document.querySelector('[data-role="unlock-verify-file"]');
    Object.defineProperty(inputPending, 'files', {
      configurable: true,
      value: [{ name: 'slow.json', size: 120, text: () => new Promise((r) => { releaseRead = r; }) }],
    });
    inputPending.dispatchEvent(new window.Event('change', { bubbles: true }));
    document.querySelector('input[aria-label="Sync passphrase"]').value = 'matching-pass!';
    document.querySelector('[data-role="unlock-confirm"]').value = 'matching-pass!';
    [...document.querySelectorAll('.dialog button')].find((b) => b.textContent === 'Unlock').click();
    await waitFor(
      () => /still reading/i.test(document.querySelector('.dialog .error')?.textContent ?? ''),
      1500,
      'pending read error',
    );
    releaseRead('{}');
    [...document.querySelectorAll('.dialog button')].find((b) => b.textContent === 'Cancel').click();
    assert.equal(await pPending, null, 'pending read never bypassed unlock');

    // 3. Oversized file (> 16 MB) is rejected before calling .text().
    let textCalled = false;
    const pBig = openUnlockPassphraseDialog({
      requireConfirm: true,
      onVerifyFile: async () => ({ ok: true }),
    });
    const inputBig = document.querySelector('[data-role="unlock-verify-file"]');
    Object.defineProperty(inputBig, 'files', {
      configurable: true,
      value: [{ name: 'huge.json', size: SYNC_MAX_ENVELOPE_BYTES + 1, text: async () => { textCalled = true; return '{}'; } }],
    });
    inputBig.dispatchEvent(new window.Event('change', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(textCalled, false, 'oversized file is not read into memory');
    document.querySelector('input[aria-label="Sync passphrase"]').value = 'matching-pass!';
    document.querySelector('[data-role="unlock-confirm"]').value = 'matching-pass!';
    [...document.querySelectorAll('.dialog button')].find((b) => b.textContent === 'Unlock').click();
    await waitFor(
      () => /16 mb/i.test(document.querySelector('.dialog .error')?.textContent ?? ''),
      1500,
      'oversized file error',
    );
    [...document.querySelectorAll('.dialog button')].find((b) => b.textContent === 'Cancel').click();
    assert.equal(await pBig, null, 'oversized file blocked unlock');
  });
});

test('first connect UI shows Merge/Replace dialog, Merge keeps both, Replace confirms counts and Undo restores, starter-only defaults Replace, second sync shows no dialog', async () => {
  const { deriveMasterKey } = await import('../.test-build/sync/crypto.js');
  const { packSyncEnvelope } = await import('../.test-build/sync/engine.js');
  const { addDial, addFolder, addNote, addTodo } = await import('../.test-build/data/ops.js');
  const { createEmptySyncState } = await import('../.test-build/sync/types.js');
  const { saveSyncState, clearRememberedSyncKey, persistSyncKeyPreference } = await import('../.test-build/sync/state.js');
  const { clearSyncFileHandle } = await import('../.test-build/sync/file-route.js');

  const PASS = 'first-sync-choice-passphrase!';
  const key = await deriveMasterKey(PASS);

  const remoteDoc = createDefaultDoc(false);
  addDial(remoteDoc, 'https://remote-site.example/', 'RemoteSite');
  addFolder(remoteDoc, 'RemoteFolder');
  const rn = addNote(remoteDoc);
  rn.title = 'RemoteNote';
  rn.body = 'Remote body';
  addTodo(remoteDoc, 'RemoteTodo');
  remoteDoc.settings.theme = 'light';
  const initialRemoteText = (await packSyncEnvelope(remoteDoc, createEmptySyncState(), key)).envelopeText;

  // 1) Both sides have user content -> defaults to Merge -> Merge keeps both, and second sync shows NO dialog.
  await withSyncUiEnv({ grantOrigin: false }, null, async () => {
    let fileText = initialRemoteText;
    const handle = {
      name: 'sync.json',
      async queryPermission() { return 'granted'; },
      async requestPermission() { return 'granted'; },
      async getFile() { return new File([fileText], 'sync.json', { type: 'application/json' }); },
      async createWritable() {
        let buf = '';
        return { async write(d) { buf = String(d); }, async close() { fileText = buf; } };
      },
    };
    const g = globalThis;
    const savedOpen = g.showOpenFilePicker;
    const savedSave = g.showSaveFilePicker;
    g.showOpenFilePicker = async () => [handle];
    g.showSaveFilePicker = async () => handle;

    try {
      await persistSyncKeyPreference(key, false);
      await saveSyncState(createEmptySyncState());
      let doc = createDefaultDoc(false);
      addDial(doc, 'https://local-site.example/', 'LocalSite');
      addFolder(doc, 'LocalFolder');
      const ln1 = addNote(doc);
      ln1.title = 'LocalNote';
      ln1.body = 'Local body';
      addTodo(doc, 'LocalTodo');

      const section = buildSyncSection({
        getDoc: () => doc,
        replaceDoc: async (next) => { doc = next; return true; },
        rerenderAll: () => undefined,
      });
      document.body.append(section);

      const pickBtn = await waitFor(
        () => [...section.querySelectorAll('button')].find((b) => b.textContent === 'Choose existing file'),
        2000,
        'Choose existing file button',
      );
      pickBtn.click();

      const choiceDlg = await waitFor(
        () => document.querySelector('.dialog[aria-label="First sync: merge or replace?"]'),
        2000,
        'first sync choice dialog',
      );
      const mergeRadio = choiceDlg.querySelector('input[type="radio"][value="merge"]');
      const replaceRadio = choiceDlg.querySelector('input[type="radio"][value="replace"]');
      assert.equal(mergeRadio.checked, true, 'Merge is default when local has user content');
      assert.equal(replaceRadio.checked, false);

      [...choiceDlg.querySelectorAll('button')].find((b) => b.textContent === 'Continue').click();
      await waitFor(() => doc.dials.some((d) => d.title === 'RemoteSite'), 3000, 'merged RemoteSite');
      assert.ok(doc.dials.some((d) => d.title === 'LocalSite'), 'Merge kept LocalSite');
      assert.ok(doc.folders.some((f) => f.title === 'LocalFolder') && doc.folders.some((f) => f.title === 'RemoteFolder'), 'Merge kept both folders');

      // Second sync must NOT open the first-sync choice dialog.
      const syncBtn = await waitFor(
        () => [...section.querySelectorAll('button')].find((b) => b.textContent === 'Sync now'),
        2000,
        'Sync now button',
      );
      syncBtn.click();
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(
        document.querySelector('.dialog[aria-label="First sync: merge or replace?"]'),
        null,
        'second sync shows no Merge/Replace dialog',
      );
    } finally {
      await clearSyncFileHandle();
      if (savedOpen === undefined) delete g.showOpenFilePicker; else g.showOpenFilePicker = savedOpen;
      if (savedSave === undefined) delete g.showSaveFilePicker; else g.showSaveFilePicker = savedSave;
    }
  });

  // 2) Replace flow: shows confirm step with exact counts, replaces to exact remote copy, Undo toast restores local copy.
  await withSyncUiEnv({ grantOrigin: false }, null, async () => {
    let fileText = initialRemoteText;
    const handle = {
      name: 'sync.json',
      async queryPermission() { return 'granted'; },
      async requestPermission() { return 'granted'; },
      async getFile() { return new File([fileText], 'sync.json', { type: 'application/json' }); },
      async createWritable() {
        let buf = '';
        return { async write(d) { buf = String(d); }, async close() { fileText = buf; } };
      },
    };
    const g = globalThis;
    const savedOpen = g.showOpenFilePicker;
    const savedSave = g.showSaveFilePicker;
    g.showOpenFilePicker = async () => [handle];
    g.showSaveFilePicker = async () => handle;

    try {
      await persistSyncKeyPreference(key, false);
      await saveSyncState(createEmptySyncState());
      let doc = createDefaultDoc(false);
      addDial(doc, 'https://l1.example/', 'L1');
      addDial(doc, 'https://l2.example/', 'L2');
      addFolder(doc, 'LFolder');
      const ln2 = addNote(doc);
      ln2.title = 'LNote';
      ln2.body = 'Body';
      addTodo(doc, 'LTodo');
      doc.settings.theme = 'dark';

      const section = buildSyncSection({
        getDoc: () => doc,
        replaceDoc: async (next) => { doc = next; return true; },
        rerenderAll: () => undefined,
      });
      document.body.append(section);

      const pickBtn = await waitFor(
        () => [...section.querySelectorAll('button')].find((b) => b.textContent === 'Choose existing file'),
        2000,
        'Choose existing file button (replace)',
      );
      pickBtn.click();

      const choiceDlg = await waitFor(
        () => document.querySelector('.dialog[aria-label="First sync: merge or replace?"]'),
        2000,
        'first sync choice dialog (replace)',
      );
      const replaceRadio = choiceDlg.querySelector('input[type="radio"][value="replace"]');
      replaceRadio.checked = true;
      replaceRadio.dispatchEvent(new dom.window.Event('change'));
      [...choiceDlg.querySelectorAll('button')].find((b) => b.textContent === 'Continue').click();

      // Confirm step names exact counts to be removed locally.
      const countsList = await waitFor(
        () => choiceDlg.querySelector('[data-role="replace-remove-counts"]'),
        2000,
        'confirm replace counts step',
      );
      assert.match(countsList.textContent, /2 dials/);
      assert.match(countsList.textContent, /1 folder/);
      assert.match(countsList.textContent, /1 note/);
      assert.match(countsList.textContent, /1 to-do/);

      [...choiceDlg.querySelectorAll('button')].find((b) => b.textContent === 'Replace this browser').click();
      await waitFor(() => doc.dials.length === 1 && doc.dials[0].title === 'RemoteSite', 3000, 'replaced with exact remote copy');
      assert.deepEqual(doc.folders.map((f) => f.title), ['RemoteFolder']);
      assert.deepEqual(doc.notes.map((n) => n.title), ['RemoteNote']);
      assert.deepEqual(doc.todos.map((t) => t.text), ['RemoteTodo']);
      assert.equal(doc.settings.theme, 'light');

      // Undo toast button restores exact pre-replace local copy (and inline Undo replace button is also present).
      const inlineUndoBtn = await waitFor(
        () => [...section.querySelectorAll('button')].find((b) => b.textContent === 'Undo replace'),
        2000,
        'Undo replace button',
      );
      assert.ok(inlineUndoBtn, 'inline Undo replace button shown');
      const toastUndoBtn = await waitFor(
        () => document.querySelector('.toast-undo-btn'),
        2000,
        'Undo toast button',
      );
      toastUndoBtn.click();
      const undoConfirm = await waitFor(
        () => document.querySelector('.dialog[aria-label="Undo sync replace?"]'),
        2000,
        'undo replace confirm dialog',
      );
      [...undoConfirm.querySelectorAll('button')].find((b) => b.textContent === 'Restore local copy').click();
      await waitFor(() => doc.dials.length === 2 && doc.dials.some((d) => d.title === 'L1'), 3000, 'local copy restored by undo');
      assert.deepEqual(doc.folders.map((f) => f.title), ['LFolder']);
      assert.deepEqual(doc.notes.map((n) => n.title), ['LNote']);
      assert.equal(doc.settings.theme, 'dark');
    } finally {
      await clearSyncFileHandle();
      if (savedOpen === undefined) delete g.showOpenFilePicker; else g.showOpenFilePicker = savedOpen;
      if (savedSave === undefined) delete g.showSaveFilePicker; else g.showSaveFilePicker = savedSave;
    }
  });

  // 3) Fresh install with only untouched starter dials defaults to Replace.
  await withSyncUiEnv({ grantOrigin: false }, null, async () => {
    let fileText = initialRemoteText;
    const handle = {
      name: 'sync.json',
      async queryPermission() { return 'granted'; },
      async requestPermission() { return 'granted'; },
      async getFile() { return new File([fileText], 'sync.json', { type: 'application/json' }); },
      async createWritable() {
        let buf = '';
        return { async write(d) { buf = String(d); }, async close() { fileText = buf; } };
      },
    };
    const g = globalThis;
    const savedOpen = g.showOpenFilePicker;
    const savedSave = g.showSaveFilePicker;
    g.showOpenFilePicker = async () => [handle];
    g.showSaveFilePicker = async () => handle;

    try {
      await clearRememberedSyncKey();
      await persistSyncKeyPreference(key, false);
      await saveSyncState(createEmptySyncState());
      let starterDoc = createDefaultDoc(true);

      const section = buildSyncSection({
        getDoc: () => starterDoc,
        replaceDoc: async (next) => { starterDoc = next; return true; },
        rerenderAll: () => undefined,
      });
      document.body.append(section);

      const pickBtn = await waitFor(
        () => [...section.querySelectorAll('button')].find((b) => b.textContent === 'Choose existing file'),
        2000,
        'Choose existing file button (starter)',
      );
      pickBtn.click();

      const choiceDlg = await waitFor(
        () => document.querySelector('.dialog[aria-label="First sync: merge or replace?"]'),
        2000,
        'first sync choice dialog (starter)',
      );
      const replaceRadio = choiceDlg.querySelector('input[type="radio"][value="replace"]');
      assert.equal(replaceRadio.checked, true, 'starter-only fresh install defaults to Replace');
      assert.match(choiceDlg.textContent, /starter dials/i);
      [...choiceDlg.querySelectorAll('button')].find((b) => b.textContent === 'Cancel').click();
    } finally {
      await clearSyncFileHandle();
      if (savedOpen === undefined) delete g.showOpenFilePicker; else g.showOpenFilePicker = savedOpen;
      if (savedSave === undefined) delete g.showSaveFilePicker; else g.showSaveFilePicker = savedSave;
    }
  });
});

test('small uploaded wallpaper syncs and paints via applyWallpaper, and oversized (> 1.5 MB) shows plain note in Settings', async () => {
  const { deriveMasterKey } = await import('../.test-build/sync/crypto.js');
  const { createEmptySyncState, SYNC_MAX_WALLPAPER_BYTES } = await import('../.test-build/sync/types.js');
  const { createSyncCoordinator } = await import('../.test-build/sync/coordinator.js');
  const { persistSyncKeyPreference, saveSyncState } = await import('../.test-build/sync/state.js');
  const { saveSyncFileHandle, clearSyncFileHandle } = await import('../.test-build/sync/file-route.js');
  const { applyWallpaper } = await import('../.test-build/ui/wallpaper.js');

  const key = await deriveMasterKey('wallpaper-sync-ui-test-key!!');

  await withSyncUiEnv({ grantOrigin: false }, null, async () => {
    const prevCreateObjectUrl = URL.createObjectURL;
    URL.createObjectURL = () => 'blob:synced-wallpaper-preview';
    try {
      const fileBox = { text: '' };
      const handle = {
        name: 'sync.json',
        async queryPermission() { return 'granted'; },
        async requestPermission() { return 'granted'; },
        async getFile() { return new File([fileBox.text], 'sync.json', { type: 'application/json' }); },
        async createWritable() {
          let buf = '';
          return { async write(d) { buf = String(d); }, async close() { fileBox.text = buf; } };
        },
      };

      const blobsA = new Map();
      const blobsB = new Map();
      const imgBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
      blobsA.set('wallpaper-a-1', new Blob([imgBytes], { type: 'image/jpeg' }));

      let docA = createDefaultDoc(false);
      docA.settings.wallpaper.mode = 'image';
      docA.settings.wallpaper.imageKey = 'wallpaper-a-1';
      docA.settings.wallpaper.storedKeys = ['wallpaper-a-1'];
      docA.settings.wallpaper.avgColor = '#2b4c6f';
      let stateA = { ...createEmptySyncState(), fileEnabled: true };
      const coordA = createSyncCoordinator({
        getDoc: () => docA,
        replaceDoc: async (next) => { docA = next; return true; },
        getBlob: async (k) => blobsA.get(k) ?? null,
        putBlob: async (k, b) => { blobsA.set(k, b); },
        getHandle: async () => handle,
        loadState: async () => stateA,
        saveState: async (next) => { stateA = next; },
        getKeyMaterial: async () => key,
      });
      assert.equal((await coordA.runFileSync(key, 'file')).ok, true);

      // Device B receives wallpaper and paints it on #wallpaper.
      let docB = createDefaultDoc(false);
      let stateB = { ...createEmptySyncState(), fileEnabled: true };
      const coordB = createSyncCoordinator({
        getDoc: () => docB,
        replaceDoc: async (next) => { docB = next; return true; },
        getBlob: async (k) => blobsB.get(k) ?? null,
        putBlob: async (k, b) => { blobsB.set(k, b); },
        getHandle: async () => handle,
        loadState: async () => stateB,
        saveState: async (next) => { stateB = next; },
        getKeyMaterial: async () => key,
      });
      assert.equal((await coordB.runFileSync(key, 'file')).ok, true);

      const wpRoot = document.createElement('div');
      wpRoot.id = 'wallpaper';
      const wpLayer = document.createElement('div');
      wpLayer.className = 'wp-layer';
      const wpDim = document.createElement('div');
      wpDim.className = 'wp-dim';
      wpRoot.append(wpLayer, wpDim);
      document.body.append(wpRoot);

      await applyWallpaper(docB.settings, { getBlob: async (k) => blobsB.get(k) ?? null });
      assert.match(wpLayer.style.backgroundImage, /blob:synced-wallpaper-preview/, 'synced uploaded image painted on receiving browser');
      assert.equal(wpRoot.dataset.wallpaperMode, 'image');

      // Oversized wallpaper (> 1.5 MB) displays plain note in Settings Sync section.
      blobsA.set('wallpaper-oversized', new Blob([new Uint8Array(SYNC_MAX_WALLPAPER_BYTES + 2048)], { type: 'image/jpeg' }));
      docA.settings.wallpaper.imageKey = 'wallpaper-oversized';
      await persistSyncKeyPreference(key, false);
      await saveSyncFileHandle(handle);
      await saveSyncState({ ...createEmptySyncState(), fileEnabled: true, primaryRoute: 'file' });

      const g = globalThis;
      const savedOpen = g.showOpenFilePicker;
      const savedSave = g.showSaveFilePicker;
      g.showOpenFilePicker = async () => [handle];
      g.showSaveFilePicker = async () => handle;
      try {
        const section = buildSyncSection({
          getDoc: () => docA,
          replaceDoc: async (next) => { docA = next; return true; },
          getBlob: async (k) => blobsA.get(k) ?? null,
          putBlob: async (k, b) => { blobsA.set(k, b); },
          rerenderAll: () => undefined,
        });
        document.body.append(section);

        const syncBtn = await waitFor(
          () => [...section.querySelectorAll('button')].find((b) => b.textContent === 'Sync now'),
          2000,
          'Sync now button (wallpaper)',
        );
        assert.match(section.textContent, /1\.5 MB/, 'Settings help text mentions 1.5 MB wallpaper sync');
        assert.equal(/stay local on each device and are not synced/i.test(section.textContent), false, 'old wording removed');
        syncBtn.click();

        const noteEl = await waitFor(
          () => section.querySelector('[data-role="wallpaper-sync-note"]'),
          3000,
          'wallpaper too large note in Settings',
        );
        assert.match(noteEl.textContent, /too large to sync/i);
        assert.match(noteEl.textContent, /1\.5 MB/i);
      } finally {
        await clearSyncFileHandle();
        if (savedOpen === undefined) delete g.showOpenFilePicker; else g.showOpenFilePicker = savedOpen;
        if (savedSave === undefined) delete g.showSaveFilePicker; else g.showSaveFilePicker = savedSave;
      }
    } finally {
      URL.createObjectURL = prevCreateObjectUrl;
    }
  });
});

test('Also sync bookmarks toggle is off by default, requests bookmarks permission on enable, shows Merge/Replace when remote has bookmarks, and turning off deletes nothing', async () => {
  const { deriveMasterKey } = await import('../.test-build/sync/crypto.js');
  const { packSyncEnvelope } = await import('../.test-build/sync/engine.js');
  const { createEmptySyncState } = await import('../.test-build/sync/types.js');
  const { persistSyncKeyPreference, saveSyncState, loadSyncState } = await import('../.test-build/sync/state.js');
  const { saveSyncFileHandle, clearSyncFileHandle } = await import('../.test-build/sync/file-route.js');

  const key = await deriveMasterKey('bookmarks-sync-ui-test-key!');

  await withSyncUiEnv({ grantOrigin: false }, null, async () => {
    const requestedPerms = [];
    let grantBookmarks = false;
    globalThis.chrome.permissions.request = async (req) => {
      requestedPerms.push(req);
      return grantBookmarks;
    };

    const mockTree = [
      {
        id: '0',
        title: '',
        children: [
          {
            id: '1',
            parentId: '0',
            title: 'Bookmarks bar',
            children: [
              { id: '10', parentId: '1', title: 'LocalBM', url: 'https://local-bm.example/', dateAdded: 1000 },
            ],
          },
          { id: '2', parentId: '0', title: 'Other bookmarks', children: [] },
        ],
      },
    ];
    let removeCalls = 0;
    globalThis.chrome.bookmarks = {
      async getTree() { return structuredClone(mockTree); },
      async create(d) {
        const node = { id: `c-${Date.now()}-${Math.random()}`, parentId: d.parentId, title: d.title ?? '', ...(d.url ? { url: d.url } : { children: [] }) };
        const parent = mockTree[0].children.find((r) => r.id === d.parentId) ?? mockTree[0].children[0];
        parent.children.push(node);
        return structuredClone(node);
      },
      async update(id, c) { return { id, title: c.title ?? '', url: c.url }; },
      async move(id, d) { return { id, parentId: d.parentId, title: '' }; },
      async remove() { removeCalls += 1; },
      async removeTree() { removeCalls += 1; },
    };

    const remoteBookmarks = {
      items: [
        { id: 'rbm-1', parentId: 'toolbar', kind: 'bookmark', title: 'RemoteBM', url: 'https://remote-bm.example/', position: 0, updatedAt: 2000 },
      ],
      tombstones: [],
      orderKeys: { 'rbm-1': '00001000' },
    };
    let doc = createDefaultDoc(false);
    let fileText = (await packSyncEnvelope(doc, createEmptySyncState(), key, undefined, undefined, undefined, remoteBookmarks)).envelopeText;
    const handle = {
      name: 'sync.json',
      async queryPermission() { return 'granted'; },
      async requestPermission() { return 'granted'; },
      async getFile() { return new File([fileText], 'sync.json', { type: 'application/json' }); },
      async createWritable() {
        let buf = '';
        return { async write(d) { buf = String(d); }, async close() { fileText = buf; } };
      },
    };
    const g = globalThis;
    const savedOpen = g.showOpenFilePicker;
    const savedSave = g.showSaveFilePicker;
    g.showOpenFilePicker = async () => [handle];
    g.showSaveFilePicker = async () => handle;

    try {
      await persistSyncKeyPreference(key, false);
      await saveSyncFileHandle(handle);
      await saveSyncState({ ...createEmptySyncState(), fileEnabled: true, primaryRoute: 'file', lastGeneration: 1 });

      const section = buildSyncSection({
        getDoc: () => doc,
        replaceDoc: async (next) => { doc = next; return true; },
        rerenderAll: () => undefined,
      });
      document.body.append(section);

      const toggle = await waitFor(
        () => section.querySelector('button[aria-label="Also sync bookmarks"]'),
        2000,
        'Also sync bookmarks toggle',
      );
      assert.equal(toggle.getAttribute('aria-checked'), 'false', 'bookmarks sync is OFF by default');
      assert.equal(requestedPerms.length, 0, 'zero permission requests on mount');

      // Denied bookmarks permission keeps toggle OFF.
      toggle.click();
      await waitFor(() => requestedPerms.length === 1, 2000, 'bookmarks permission requested on toggle');
      assert.deepEqual(requestedPerms[0], { permissions: ['bookmarks'] }, 'requests only optional bookmarks permission');
      await waitFor(() => /permission was not granted/i.test(section.textContent ?? ''), 2000, 'denied permission error shown');
      assert.equal((await loadSyncState()).bookmarksEnabled, false);

      // Granted permission opens Merge/Replace choice dialog (default Merge) because both sides have bookmarks.
      grantBookmarks = true;
      const toggle2 = section.querySelector('button[aria-label="Also sync bookmarks"]');
      toggle2.click();
      const bmDialog = await waitFor(
        () => document.querySelector('.dialog[aria-label="First bookmarks sync: merge or replace?"]'),
        2000,
        'first bookmarks sync choice dialog',
      );
      assert.equal(bmDialog.querySelector('input[type="radio"][value="merge"]').checked, true, 'Merge is default');
      [...bmDialog.querySelectorAll('button')].find((b) => b.textContent === 'Continue').click();

      await waitFor(async () => (await loadSyncState()).bookmarksEnabled === true, 3000, 'bookmarksEnabled saved true');
      await waitFor(
        () => mockTree[0].children[0].children.some((n) => n.url === 'https://remote-bm.example/'),
        3000,
        'remote bookmark merged into browser tree',
      );

      // Turning toggle OFF stops sync and deletes nothing.
      const toggleOff = await waitFor(
        () => section.querySelector('button[aria-label="Also sync bookmarks"][aria-checked="true"]'),
        2000,
        'toggle shown checked',
      );
      toggleOff.click();
      await waitFor(async () => (await loadSyncState()).bookmarksEnabled === false, 2000, 'bookmarksEnabled turned off');
      assert.equal(removeCalls, 0, 'turning toggle off deletes zero bookmarks');
    } finally {
      await clearSyncFileHandle();
      if (savedOpen === undefined) delete g.showOpenFilePicker; else g.showOpenFilePicker = savedOpen;
      if (savedSave === undefined) delete g.showSaveFilePicker; else g.showSaveFilePicker = savedSave;
    }
  });
});

test('passphrase change keeps existing key and salt intact if re-encryption fails and rollback storage write fails', async () => {
  const { deriveMasterKey } = await import('../.test-build/sync/crypto.js');
  const { packSyncEnvelope } = await import('../.test-build/sync/engine.js');
  const { createEmptySyncState } = await import('../.test-build/sync/types.js');
  const { SYNC_KEY_STORAGE_KEY, SYNC_STATE_KEY, computeKeyVerifier, persistSyncKeyPreference, saveSyncState } = await import('../.test-build/sync/state.js');
  const { createSyncCoordinator } = await import('../.test-build/sync/coordinator.js');
  const { saveWebDavConfig } = await import('../.test-build/sync/webdav.js');
  const { createDefaultDoc } = await import('../.test-build/data/defaults.js');
  const { buildSyncSection } = await import('../.test-build/ui/sync-settings.js');

  const oldKey = await deriveMasterKey('keep-old-passphrase-on-fail!');
  const packed = await packSyncEnvelope(createDefaultDoc(false), createEmptySyncState(), oldKey);

  await withSyncUiEnv({ grantOrigin: true }, null, async () => {
    await persistSyncKeyPreference(oldKey, true);
    await saveWebDavConfig({ url: 'https://dav.example.com/s.json', username: 'u', appPassword: 'p' });
    await saveSyncState({
      ...createEmptySyncState(),
      webdavEnabled: true,
      primaryRoute: 'webdav',
      rememberKey: true,
      lastGeneration: 1,
      lastEnvelopeHash: packed.envelopeHash,
      lastVaultSalt: oldKey.vaultSalt,
      lastKdfIterations: oldKey.iterations,
      lastKeyVerifier: await computeKeyVerifier(oldKey),
    });

    const origSet = globalThis.chrome.storage.local.set;
    let reencCalls = 0;
    let failLocalSet = false;
    globalThis.chrome.storage.local.set = async (obj) => {
      if (failLocalSet) throw new Error('QuotaExceededError');
      return origSet(obj);
    };

    const prevFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response(packed.envelopeText, { status: 200, headers: { etag: '"e1"' } });

    try {
      let doc = createDefaultDoc(false);
      const baseCoord = createSyncCoordinator({
        getDoc: () => doc,
        replaceDoc: async (next) => { doc = next; return true; },
        getKeyMaterial: async () => oldKey,
      });
      const wrappedCoord = {
        ...baseCoord,
        async reencryptActiveTarget() {
          reencCalls += 1;
          failLocalSet = true;
          return { ok: false, code: 'error', wrotePrimary: false, message: 'Server returned 503' };
        },
      };
      const section = buildSyncSection({
        getDoc: () => doc,
        replaceDoc: async (next) => { doc = next; return true; },
        rerenderAll: () => undefined,
        coordinator: wrappedCoord,
      });
      document.body.append(section);

      const changeBtn = await waitFor(
        () => [...section.querySelectorAll('button')].find((b) => b.textContent === 'Change passphrase'),
        2000,
        'Change passphrase button',
      );
      changeBtn.click();

      const dialog = await waitFor(
        () => document.querySelector('.dialog'),
        2000,
        'create passphrase dialog',
      );
      const inputs = dialog.querySelectorAll('input[type="password"]');
      inputs[0].value = 'brand-new-passphrase-value!';
      inputs[0].dispatchEvent(new Event('input', { bubbles: true }));
      inputs[1].value = 'brand-new-passphrase-value!';
      inputs[1].dispatchEvent(new Event('input', { bubbles: true }));
      const savedCb = dialog.querySelectorAll('input[type="checkbox"]')[0];
      savedCb.checked = true;
      savedCb.dispatchEvent(new Event('change', { bubbles: true }));
      [...dialog.querySelectorAll('button')].find((b) => b.textContent === 'Create').click();

      await waitFor(() => reencCalls === 1, 5000, 'reencryptActiveTarget called');
      await new Promise((r) => setTimeout(r, 80));

      const raw = await globalThis.chrome.storage.local.get([SYNC_KEY_STORAGE_KEY, SYNC_STATE_KEY]);
      assert.equal(raw[SYNC_KEY_STORAGE_KEY]?.vaultSalt, oldKey.vaultSalt, 'stored key must stay on oldKey when re-encryption fails');
      assert.equal(raw[SYNC_STATE_KEY]?.lastVaultSalt, oldKey.vaultSalt, 'stored vault salt must stay on oldKey when re-encryption fails');
    } finally {
      globalThis.chrome.storage.local.set = origSet;
      globalThis.fetch = prevFetch;
    }
  });
});

test('bookmarks Replace enable failure after local mutation keeps the Undo toast visible and clickable', async () => {
  const { deriveMasterKey } = await import('../.test-build/sync/crypto.js');
  const { packSyncEnvelope } = await import('../.test-build/sync/engine.js');
  const { createEmptySyncState } = await import('../.test-build/sync/types.js');
  const { persistSyncKeyPreference, saveSyncState } = await import('../.test-build/sync/state.js');
  const { saveWebDavConfig } = await import('../.test-build/sync/webdav.js');
  const { createDefaultDoc } = await import('../.test-build/data/defaults.js');
  const { buildSyncSection } = await import('../.test-build/ui/sync-settings.js');

  const key = await deriveMasterKey('undo-toast-not-clobbered-key!');
  const docRemote = createDefaultDoc(false);
  const remoteBm = {
    items: [
      { id: 'r1', parentId: 'toolbar', kind: 'bookmark', title: 'R1', url: 'https://r1.example/', position: 0, updatedAt: 2000 },
      { id: 'r2', parentId: 'toolbar', kind: 'bookmark', title: 'R2', url: 'https://r2.example/', position: 1, updatedAt: 2000 },
    ],
    tombstones: [],
    orderKeys: { r1: '000010', r2: '000020' },
  };
  const packed = await packSyncEnvelope(docRemote, createEmptySyncState(), key, undefined, undefined, undefined, remoteBm);

  await withSyncUiEnv({ grantOrigin: true }, null, async () => {
    await persistSyncKeyPreference(key, true);
    await saveWebDavConfig({ url: 'https://dav.example.com/s.json', username: 'u', appPassword: 'p' });
    await saveSyncState({
      ...createEmptySyncState(),
      webdavEnabled: true,
      primaryRoute: 'webdav',
      rememberKey: true,
      lastGeneration: 1,
      lastEnvelopeHash: packed.envelopeHash,
      lastVaultSalt: key.vaultSalt,
      lastKdfIterations: key.iterations,
    });
    globalThis.chrome.permissions.request = async () => true;
    let createCalls = 0;
    const mockTree = [
      {
        id: '0',
        title: '',
        children: [
          { id: '1', parentId: '0', title: 'Bookmarks bar', children: [{ id: 'l1', parentId: '1', title: 'Local1', url: 'https://l1.example/' }] },
          { id: '2', parentId: '0', title: 'Other bookmarks', children: [] },
        ],
      },
    ];
    globalThis.chrome.bookmarks = {
      async getTree() { return structuredClone(mockTree); },
      async create(d) {
        createCalls += 1;
        if (createCalls >= 2) throw new Error('Simulated bookmark create failure');
        const node = { id: `n-${createCalls}`, parentId: d.parentId, title: d.title ?? '', ...(d.url ? { url: d.url } : { children: [] }) };
        mockTree[0].children[0].children.push(node);
        return structuredClone(node);
      },
      async update(id) { return { id }; },
      async move(id) { return { id }; },
      async remove() {},
      async removeTree() {},
    };
    const prevFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response(packed.envelopeText, { status: 200, headers: { etag: '"e1"' } });
    try {
      let doc = structuredClone(docRemote);
      const section = buildSyncSection({
        getDoc: () => doc,
        replaceDoc: async (next) => { doc = next; return true; },
        rerenderAll: () => undefined,
      });
      document.body.append(section);

      const toggle = await waitFor(
        () => section.querySelector('button[aria-label="Also sync bookmarks"]'),
        2000,
        'bookmarks toggle',
      );
      toggle.click();
      const bmDialog = await waitFor(
        () => document.querySelector('.dialog[aria-label="First bookmarks sync: merge or replace?"]'),
        2000,
        'bookmarks choice dialog',
      );
      const replaceRadio = bmDialog.querySelector('input[type="radio"][value="replace"]');
      replaceRadio.checked = true;
      replaceRadio.dispatchEvent(new Event('change', { bubbles: true }));
      [...bmDialog.querySelectorAll('button')].find((b) => b.textContent === 'Continue').click();
      const confirmBtn = await waitFor(
        () => [...document.querySelectorAll('.dialog button')].find((b) => b.textContent === 'Replace bookmarks'),
        2000,
        'Replace bookmarks confirm button',
      );
      confirmBtn.click();

      await waitFor(() => createCalls >= 2, 3000, 'bookmark create failure reached');
      await new Promise((r) => setTimeout(r, 80));

      const toastEl = document.querySelector('.toast');
      assert.ok(toastEl?.classList.contains('toast-undo'), 'Undo toast must remain visible and not be clobbered on partial bookmark failure');
      assert.ok(toastEl.querySelector('button'), 'Undo button must remain clickable inside toast');
    } finally {
      globalThis.fetch = prevFetch;
    }
  });
});

test('primary WebDAV read failure never unlocks from secondary mirror, and Reconnect sync file re-mirrors primary WebDAV', async () => {
  const { deriveMasterKey } = await import('../.test-build/sync/crypto.js');
  const { packSyncEnvelope } = await import('../.test-build/sync/engine.js');
  const { createEmptySyncState } = await import('../.test-build/sync/types.js');
  const { SYNC_STATE_KEY, loadSyncState, persistSyncKeyPreference, saveSyncState } = await import('../.test-build/sync/state.js');
  const { saveSyncFileHandle, clearSyncFileHandle } = await import('../.test-build/sync/file-route.js');
  const { saveWebDavConfig } = await import('../.test-build/sync/webdav.js');
  const { createDefaultDoc } = await import('../.test-build/data/defaults.js');
  const { addDial } = await import('../.test-build/data/ops.js');
  const { buildSyncSection } = await import('../.test-build/ui/sync-settings.js');

  const primaryKey = await deriveMasterKey('primary-route-vault-key-1!');
  const mirrorKey = await deriveMasterKey('stale-secondary-mirror-key!');
  const docP = createDefaultDoc(false);
  addDial(docP, 'https://primary.example/', 'Primary');
  const primaryPacked = await packSyncEnvelope(docP, { ...createEmptySyncState(), lastGeneration: 4 }, primaryKey);
  const mirrorPacked = await packSyncEnvelope(createDefaultDoc(false), { ...createEmptySyncState(), lastGeneration: 2 }, mirrorKey);

  await withSyncUiEnv({ grantOrigin: true }, null, async () => {
    const g = globalThis;
    let fileText = mirrorPacked.envelopeText;
    let permState = 'granted';
    let fileWrites = 0;
    const handle = {
      name: 'sync.json',
      async queryPermission() { return permState; },
      async requestPermission() { permState = 'granted'; return 'granted'; },
      async getFile() { return new File([fileText], 'sync.json', { type: 'application/json' }); },
      async createWritable() {
        let buf = '';
        return { async write(d) { buf = String(d); }, async close() { fileText = buf; fileWrites += 1; } };
      },
    };
    const savedOpen = g.showOpenFilePicker;
    const savedSave = g.showSaveFilePicker;
    g.showOpenFilePicker = async () => [handle];
    g.showSaveFilePicker = async () => handle;
    await saveSyncFileHandle(handle);
    await saveWebDavConfig({ url: 'https://dav.example.com/s.json', username: 'u', appPassword: 'p' });
    await persistSyncKeyPreference(primaryKey, true);
    await saveSyncState({
      ...createEmptySyncState(),
      fileEnabled: true,
      webdavEnabled: true,
      primaryRoute: 'webdav',
      rememberKey: true,
      lastGeneration: 5,
      lastEnvelopeHash: primaryPacked.envelopeHash,
      lastVaultSalt: primaryKey.vaultSalt,
      lastKdfIterations: primaryKey.iterations,
      base: await (await import('../.test-build/sync/merge.js')).computeBaseSnapshot(docP, 5),
    });

    let davStatus = 503;
    const prevFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      if (davStatus !== 200) return new Response('Unavailable', { status: davStatus });
      return new Response(primaryPacked.envelopeText, { status: 200, headers: { etag: '"e5"' } });
    };

    try {
      let doc = structuredClone(docP);
      const section = buildSyncSection({
        getDoc: () => doc,
        replaceDoc: async (next) => { doc = next; return true; },
        rerenderAll: () => undefined,
      });
      document.body.append(section);

      // Part 1: primary WebDAV returns 503 while secondary file holds a different vault salt.
      const syncBtn = await waitFor(
        () => [...section.querySelectorAll('button')].find((b) => b.textContent === 'Sync now'),
        2000,
        'Sync now button',
      );
      syncBtn.click();
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(document.querySelector('.dialog'), null, 'must never prompt to unlock from stale secondary mirror when primary fails');
      assert.equal((await loadSyncState()).lastVaultSalt, primaryKey.vaultSalt, 'primary vaultSalt remains intact');

      // Part 2: Reconnect sync file when WebDAV is primary re-mirrors primary envelope onto secondary file.
      davStatus = 200;
      fileText = (await packSyncEnvelope(createDefaultDoc(false), { ...createEmptySyncState(), lastGeneration: 2 }, primaryKey)).envelopeText;
      permState = 'prompt';
      // Re-render section so Reconnect button appears.
      const section2 = buildSyncSection({
        getDoc: () => doc,
        replaceDoc: async (next) => { doc = next; return true; },
        rerenderAll: () => undefined,
      });
      section.replaceWith(section2);
      const reconnectBtn = await waitFor(
        () => [...section2.querySelectorAll('button')].find((b) => b.textContent === 'Reconnect sync file'),
        2000,
        'Reconnect sync file button',
      );
      reconnectBtn.click();
      await waitFor(() => fileWrites >= 1, 3000, 'secondary file re-mirrored');
      assert.equal(fileText, primaryPacked.envelopeText, 'Reconnect mirrored primary WebDAV envelope to secondary file');
    } finally {
      globalThis.fetch = prevFetch;
      await clearSyncFileHandle();
      if (savedOpen === undefined) delete g.showOpenFilePicker; else g.showOpenFilePicker = savedOpen;
      if (savedSave === undefined) delete g.showSaveFilePicker; else g.showSaveFilePicker = savedSave;
    }
  });
});

test('enabling WebDAV as secondary backup mirror refuses non-envelope remote file without sending PUT', async () => {
  const { deriveMasterKey } = await import('../.test-build/sync/crypto.js');
  const { createEmptySyncState } = await import('../.test-build/sync/types.js');
  const { saveSyncState, persistSyncKeyPreference } = await import('../.test-build/sync/state.js');
  const { saveSyncFileHandle, clearSyncFileHandle } = await import('../.test-build/sync/file-route.js');

  let putCalls = 0;
  const fetchFn = async (_url, init = {}) => {
    if ((init.method ?? 'GET').toUpperCase() === 'GET') {
      return new Response('{"notes":"personal-non-sync-file"}', { status: 200 });
    }
    putCalls += 1;
    return new Response(null, { status: 204 });
  };

  await withSyncUiEnv({ grantOrigin: true }, fetchFn, async () => {
    const key = await deriveMasterKey('secondary-mirror-non-env-key!');
    await persistSyncKeyPreference(key, true);
    await saveSyncFileHandle({
      name: 'primary.fntsync',
      async queryPermission() { return 'granted'; },
      async requestPermission() { return 'granted'; },
      async getFile() { return new File([''], 'primary.fntsync'); },
      async createWritable() { return { async write() {}, async close() {} }; },
    });
    await saveSyncState({
      ...createEmptySyncState(),
      fileEnabled: true,
      primaryRoute: 'file',
      rememberKey: true,
      lastVaultSalt: key.vaultSalt,
      lastKdfIterations: key.iterations,
    });

    try {
      let doc = createDefaultDoc(false);
      const section = buildSyncSection({
        getDoc: () => doc,
        replaceDoc: async (next) => { doc = next; return true; },
        rerenderAll: () => undefined,
      });
      document.body.append(section);

      const urlInput = await waitFor(() => section.querySelector('input[type="url"]'), 2000, 'WebDAV url input');
      const userInput = section.querySelector('input[autocomplete="username"]');
      const passInput = section.querySelector('input[type="password"]');
      urlInput.value = 'https://dav.example.com/other.json';
      userInput.value = 'alice';
      passInput.value = 'app-pass';
      const enableBtn = [...section.querySelectorAll('button')].find((b) => b.textContent === 'Enable WebDAV');
      enableBtn.click();

      await waitFor(
        () => /not a Free New Tab sync file/i.test(section.textContent ?? ''),
        2000,
        'non-envelope secondary mirror error',
      );
      assert.equal(putCalls, 0, 'secondary mirror setup must never PUT over an unrelated file');
    } finally {
      await clearSyncFileHandle();
    }
  });
});
