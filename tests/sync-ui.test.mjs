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
  document?.body?.replaceChildren?.();
});

function waitFor(pred, timeout = 2500, label = 'condition') {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      const val = pred();
      if (val) return resolve(val);
      if (Date.now() - start > timeout) return reject(new Error(`Timed out waiting for ${label}`));
      setTimeout(tick, 15);
    };
    tick();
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
  bindDom();
  const localStore = {};
  const sessionStore = {};
  globalThis.chrome = makeChromeMock(localStore, sessionStore, perms);
  if (fetchFn) globalThis.fetch = fetchFn;
  try {
    await fn({ localStore, sessionStore });
  } finally {
    await clearRememberedSyncKey();
    await clearWebDavConfig();
    document.body.replaceChildren();
    if (prevChrome) Object.defineProperty(globalThis, 'chrome', prevChrome);
    else delete globalThis.chrome;
    if (prevFetch) Object.defineProperty(globalThis, 'fetch', prevFetch);
    else delete globalThis.fetch;
    for (const [k, d] of prevWin) {
      if (d) Object.defineProperty(globalThis, k, d);
      else delete globalThis[k];
    }
  }
}

test('F-18 and F-19 and F-21: WebDAV presets, steps, error persistence, and no plaintext password in DOM value', async () => {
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

      // F-19: Koofr preselected, exact prefilled URL, numbered steps, links open in new tab.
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

      // F-18: Enable WebDAV with 401 keeps error visible after render and keeps webdavEnabled false.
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

      // F-21: Saved app password is never written into the HTML value attribute.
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

test('F-01 and F-06: locked session and vaultSalt mismatch open Unlock sync passphrase (never Create) and decrypt existing file', async () => {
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

      // F-01: click Sync now with locked session -> MUST open Unlock, NOT Create.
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

      // F-06: set a mismatched session key (different vaultSalt), click Sync now -> MUST prompt Unlock with mismatch note.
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

test('F-09 and F-27: inline Undo last merge inside Settings restores pre-merge doc', async () => {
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

      await waitFor(() => !doc.dials.some((d) => d.title === 'RemoteDial'), 2000, 'RemoteDial reverted');
      assert.ok(doc.dials.some((d) => d.title === 'LocalDial'));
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

test('F-23: saveSyncState quota failure is caught and reported cleanly without unhandled rejection', async () => {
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

test('F-01 Reconnect sync file after restart prompts Unlock (not Create) and F-12 coordinator mutex blocks concurrent runs', async () => {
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

      // F-12: concurrent calls on one shared coordinator serialize via running mutex.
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
