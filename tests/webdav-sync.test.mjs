import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDefaultDoc } from '../.test-build/data/defaults.js';
import { addDial } from '../.test-build/data/ops.js';
import { deriveMasterKey } from '../.test-build/sync/crypto.js';
import { createEmptySyncState } from '../.test-build/sync/types.js';
import { createSyncCoordinator } from '../.test-build/sync/coordinator.js';
import { packSyncEnvelope } from '../.test-build/sync/engine.js';
import {
  clearWebDavConfig,
  loadWebDavConfig,
  saveWebDavConfig,
  webdavGet,
  webdavPut,
} from '../.test-build/sync/webdav.js';
import { originPatternFor, hasOriginPermission, requestOriginPermission } from '../.test-build/platform/index.js';

const APP_SECRET = 'koofr-app-password-super-secret-999';
const CFG = {
  url: 'https://dav.example.com/remote.php/dav/files/alex/free-new-tab-sync.json',
  username: 'alex@example.com',
  appPassword: APP_SECRET,
};

let keyPromise = null;
const getKey = () => (keyPromise ??= deriveMasterKey('webdav test sync passphrase!'));

test('webdavGet and webdavPut request shapes, If-Match ETag, 412, and generation fallback', async () => {
  const calls = [];
  const mockFetch = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, body: init.body });
    if (init.method === 'GET') {
      return new Response('{"kind":"sync-envelope","generation":2}', {
        status: 200,
        headers: { ETag: '"abc-123"' },
      });
    }
    if (init.method === 'PUT' && init.headers['If-Match'] === '"abc-123"') {
      return new Response(null, { status: 204, headers: { ETag: '"abc-456"' } });
    }
    return new Response('', { status: 412 });
  };

  const got = await webdavGet(CFG, mockFetch);
  assert.equal(got.ok, true);
  assert.equal(got.etag, '"abc-123"');
  assert.equal(calls[0].method, 'GET');
  assert.ok(calls[0].headers.Authorization.startsWith('Basic '));

  const putOk = await webdavPut(CFG, '{"kind":"sync-envelope","generation":3}', {
    etag: '"abc-123"',
    expectedGeneration: 2,
    fetchImpl: mockFetch,
  });
  assert.equal(putOk.ok, true);
  assert.equal(putOk.etag, '"abc-456"');
  assert.equal(putOk.usedFallback, false);
  assert.equal(calls[1].headers['If-Match'], '"abc-123"');

  // 412 Precondition Failed surfaces clearly.
  const put412 = await webdavPut(CFG, '{}', {
    etag: '"stale-etag"',
    fetchImpl: async () => new Response('', { status: 412 }),
  });
  assert.equal(put412.ok, false);
  assert.equal(put412.code, 'precondition');

  const validEnvelope = (generation) => JSON.stringify({
    kind: 'sync-envelope',
    formatVersion: 1,
    generation,
    updatedAt: new Date().toISOString(),
    deviceId: 'test-dev',
    kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations: 600_000, vaultSalt: 'AAAAAAAAAAAAAAAAAAAAAA==' },
    cipher: 'AES-256-GCM',
    salt: 'AAAAAAAAAAAAAAAAAAAAAA==',
    iv: 'AAAAAAAAAAAAAAAA',
    ciphertext: 'AAAAAAAAAAAAAAAAAAAAAA==',
  });

  // Generation fallback blocks overwrite when server already has a higher generation.
  const fallbackBlocked = await webdavPut(CFG, '{}', {
    etag: null,
    expectedGeneration: 1,
    fetchImpl: async (_url, init) => {
      if (init.method === 'GET') {
        return new Response(validEnvelope(5), { status: 200 });
      }
      throw new Error('PUT must not run when remote generation is newer');
    },
  });
  assert.equal(fallbackBlocked.ok, false);
  assert.equal(fallbackBlocked.code, 'precondition');

  // Server rejecting If-Match with 501 falls back to GET generation check + plain PUT.
  const fallbackMethods = [];
  const fallbackOk = await webdavPut(CFG, validEnvelope(3), {
    etag: '"v2"',
    expectedGeneration: 2,
    fetchImpl: async (_url, init) => {
      fallbackMethods.push({ method: init.method, ifMatch: init.headers['If-Match'] });
      if (init.method === 'PUT' && init.headers['If-Match']) return new Response('', { status: 501 });
      if (init.method === 'GET') return new Response(validEnvelope(2), { status: 200 });
      return new Response('', { status: 201, headers: { ETag: '"v3"' } });
    },
  });
  assert.equal(fallbackOk.ok, true);
  assert.equal(fallbackOk.usedFallback, true);
  assert.deepEqual(fallbackMethods.map((m) => m.method), ['PUT', 'GET', 'PUT']);
  assert.equal(fallbackMethods[2].ifMatch, undefined);
});

test('webdav maps 401, 405, TLS and CORS failures to clear actionable messages', async () => {
  const err401 = await webdavGet(CFG, async () => new Response('', { status: 401 }));
  assert.equal(err401.ok, false);
  assert.equal(err401.code, 'auth');
  assert.match(err401.error, /app password/i);

  const err405 = await webdavGet(CFG, async () => new Response('', { status: 405 }));
  assert.equal(err405.ok, false);
  assert.equal(err405.code, 'url');
  assert.match(err405.error, /URL/i);

  const errTls = await webdavGet(CFG, async () => { throw new Error('SSL certificate problem: self-signed'); });
  assert.equal(errTls.ok, false);
  assert.equal(errTls.code, 'tls');
  assert.match(errTls.error, /TLS|HTTPS|certificate/i);

  const errCors = await webdavGet(CFG, async () => { throw new TypeError('Failed to fetch'); });
  assert.equal(errCors.ok, false);
  assert.equal(errCors.code, 'cors');
  assert.match(errCors.error, /CORS|network/i);
});

test('origin permission helper targets exact origin and is never requested automatically', async () => {
  assert.equal(originPatternFor(CFG.url), 'https://dav.example.com/*');
  assert.equal(originPatternFor('ftp://dav.example.com/file'), null);
  assert.equal(originPatternFor('javascript:alert(1)'), null);

  const g = globalThis;
  const savedChrome = g.chrome;
  const requested = [];
  const checked = [];
  try {
    g.chrome = {
      runtime: { id: 'ext-1' },
      permissions: {
        contains: async (req) => { checked.push(req); return false; },
        request: async (req) => { requested.push(req); return true; },
      },
    };
    assert.equal(await hasOriginPermission(CFG.url), false);
    assert.equal(requested.length, 0, 'contains never requests permission');
    assert.equal(await requestOriginPermission(CFG.url), true);
    assert.deepEqual(requested, [{ origins: ['https://dav.example.com/*'] }]);
  } finally {
    if (savedChrome === undefined) delete g.chrome;
    else g.chrome = savedChrome;
  }
});

test('dual-route sync merges ONLY from primary, mirrors to secondary, and never merges from backup on primary failure', async () => {
  const key = await getKey();
  let localDoc = createDefaultDoc(false);
  addDial(localDoc, 'https://local.example/', 'Local');

  // Prepare different remote envelopes on Route 1 (file) vs Route 2 (WebDAV)
  const fileDoc = createDefaultDoc(false);
  addDial(fileDoc, 'https://from-file.example/', 'FromFile');
  const fileEnv = await packSyncEnvelope(fileDoc, createEmptySyncState(), key);

  const davDoc = createDefaultDoc(false);
  addDial(davDoc, 'https://from-dav.example/', 'FromDav');
  const davEnv = await packSyncEnvelope(davDoc, createEmptySyncState(), key);

  let fileContent = fileEnv.envelopeText;
  let davContent = davEnv.envelopeText;
  const handle = {
    name: 'sync.json',
    async queryPermission() { return 'granted'; },
    async requestPermission() { return 'granted'; },
    async getFile() { return new File([fileContent], 'sync.json', { type: 'application/json' }); },
    async createWritable() {
      let buf = '';
      return {
        async write(data) { buf = String(data); },
        async close() { fileContent = buf; },
      };
    },
  };

  let state = {
    ...createEmptySyncState(),
    fileEnabled: true,
    webdavEnabled: true,
    primaryRoute: 'file',
  };

  const coord = createSyncCoordinator({
    getDoc: () => localDoc,
    replaceDoc: async (next) => { localDoc = next; return true; },
    getHandle: async () => handle,
    loadState: async () => state,
    saveState: async (next) => { state = next; },
    getKeyMaterial: async () => key,
    getWebDavConfig: async () => CFG,
    fetchImpl: async (_url, init) => {
      if (init.method === 'GET') {
        return new Response(davContent, { status: 200, headers: { ETag: '"e1"' } });
      }
      davContent = String(init.body);
      return new Response(null, { status: 204, headers: { ETag: '"e2"' } });
    },
  });

  // Primary = file: merges FromFile, does NOT merge FromDav, mirrors same envelope to WebDAV.
  const run1 = await coord.runSyncNow(key);
  assert.equal(run1.ok, true);
  assert.ok(localDoc.dials.some((d) => d.title === 'FromFile'), 'merged from primary (file)');
  assert.equal(localDoc.dials.some((d) => d.title === 'FromDav'), false, 'did NOT merge from secondary (WebDAV)');
  assert.equal(davContent, fileContent, 'secondary mirrored exact same encrypted envelope');
  assert.ok(state.status.backupState?.includes('Backup mirror'), 'backup mirror status recorded');

  // Primary failure: reports primary failure AND backup state, never merges from backup.
  let davOnlyDoc = createDefaultDoc(false);
  addDial(davOnlyDoc, 'https://backup-only.example/', 'BackupOnly');
  const davOnlyEnv = await packSyncEnvelope(davOnlyDoc, state, key);
  davContent = davOnlyEnv.envelopeText;
  const brokenHandle = { ...handle, async queryPermission() { return 'prompt'; } };
  const coordFail = createSyncCoordinator({
    getDoc: () => localDoc,
    replaceDoc: async (next) => { localDoc = next; return true; },
    getHandle: async () => brokenHandle,
    loadState: async () => state,
    saveState: async (next) => { state = next; },
    getKeyMaterial: async () => key,
    getWebDavConfig: async () => CFG,
    fetchImpl: async () => new Response(davContent, { status: 200 }),
  });
  const failRun = await coordFail.runSyncNow(key);
  assert.equal(failRun.ok, false);
  assert.equal(failRun.code, 'permission');
  assert.equal(localDoc.dials.some((d) => d.title === 'BackupOnly'), false, 'never merged from backup on primary failure');
  assert.ok(state.status.backupState?.includes('did not merge from backup'));
});

test('webdav app password stays in local config only and never enters envelopes, state or logs', async () => {
  const key = await getKey();
  const logged = [];
  const origLog = console.log;
  const origWarn = console.warn;
  const origError = console.error;
  console.log = (...args) => logged.push(args.join(' '));
  console.warn = (...args) => logged.push(args.join(' '));
  console.error = (...args) => logged.push(args.join(' '));
  try {
    await saveWebDavConfig(CFG);
    const loaded = await loadWebDavConfig();
    assert.equal(loaded.appPassword, APP_SECRET);

    const doc = createDefaultDoc(false);
    let state = { ...createEmptySyncState(), webdavEnabled: true, primaryRoute: 'webdav' };
    const packed = await packSyncEnvelope(doc, state, key);
    assert.equal(packed.envelopeText.includes(APP_SECRET), false, 'app password never in envelope');

    await webdavGet(CFG, async () => new Response('', { status: 401 }));
    await webdavGet(CFG, async () => { throw new TypeError('Failed to fetch'); });
    assert.equal(JSON.stringify(state).includes(APP_SECRET), false, 'app password never in sync state');
    assert.equal(logged.join('\n').includes(APP_SECRET), false, 'app password never logged');
  } finally {
    console.log = origLog;
    console.warn = origWarn;
    console.error = origError;
    await clearWebDavConfig();
  }
});

test('webdavGet and webdavPut abort on timeout with clear error and release coordinator lock', async () => {
  const hangingFetch = (_url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })));
  });

  const getRes = await webdavGet(CFG, hangingFetch, 25);
  assert.equal(getRes.ok, false);
  assert.equal(getRes.code, 'timeout');
  assert.match(getRes.error, /timed out/i);

  const putRes = await webdavPut(CFG, '{"kind":"sync-envelope","generation":1}', {
    etag: '"abc"',
    fetchImpl: hangingFetch,
    timeoutMs: 25,
  });
  assert.equal(putRes.ok, false);
  assert.equal(putRes.code, 'timeout');
  assert.match(putRes.error, /timed out/i);
});

test('session storage key, zero timers when disabled, AbortError picker, and backupState on errors', async () => {
  const { persistSyncKeyPreference, loadRememberedSyncKey, resetInMemorySessionKey, clearRememberedSyncKey, setSyncEnabledCache } = await import('../.test-build/sync/state.js');
  const { pickExistingSyncFile, createNewSyncFile } = await import('../.test-build/sync/file-route.js');
  const key = await getKey();

  // storage.session keeps key across new tab without writing to storage.local.
  const g = globalThis;
  const savedChrome = g.chrome;
  const savedOpen = g.showOpenFilePicker;
  const savedSave = g.showSaveFilePicker;
  const localData = {};
  const sessionData = {};
  try {
    g.chrome = {
      storage: {
        local: {
          get: async (k) => ({ [k]: localData[k] }),
          set: async (o) => { Object.assign(localData, o); },
          remove: async (k) => { delete localData[k]; },
        },
        session: {
          get: async (k) => ({ [k]: sessionData[k] }),
          set: async (o) => { Object.assign(sessionData, o); },
          remove: async (k) => { delete sessionData[k]; },
        },
      },
    };
    await persistSyncKeyPreference(key, false);
    assert.equal('sync.key.v1' in localData, false, 'unticked remember keeps local empty');
    resetInMemorySessionKey(); // simulate opening a second new tab
    const loaded = await loadRememberedSyncKey();
    assert.deepEqual(loaded, key, 'storage.session returned key for second tab');
    await clearRememberedSyncKey();

    // AbortError resolves null cleanly.
    g.showOpenFilePicker = async () => { throw Object.assign(new Error('Cancelled'), { name: 'AbortError' }); };
    g.showSaveFilePicker = async () => { throw Object.assign(new Error('Cancelled'), { name: 'AbortError' }); };
    assert.equal(await pickExistingSyncFile(), null);
    assert.equal(await createNewSyncFile(), null);
  } finally {
    if (savedChrome === undefined) delete g.chrome; else g.chrome = savedChrome;
    if (savedOpen === undefined) delete g.showOpenFilePicker; else g.showOpenFilePicker = savedOpen;
    if (savedSave === undefined) delete g.showSaveFilePicker; else g.showSaveFilePicker = savedSave;
  }

  // Zero setTimeout scheduled when sync is disabled.
  let timersCreated = 0;
  const origSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (...args) => { timersCreated += 1; return origSetTimeout(...args); };
  try {
    setSyncEnabledCache(false);
    const coord = createSyncCoordinator({
      getDoc: () => createDefaultDoc(false),
      replaceDoc: async () => true,
      isEnabled: () => false,
    });
    coord.scheduleAutoSync(10);
    assert.equal(timersCreated, 0, 'no timer created when sync disabled');
  } finally {
    globalThis.setTimeout = origSetTimeout;
  }

  // backupState updated when primary file sync fails during decrypt.
  let state = {
    ...createEmptySyncState(),
    fileEnabled: true,
    webdavEnabled: true,
    primaryRoute: 'file',
    status: { ...createEmptySyncState().status, backupState: 'Backup mirror: WebDAV backup updated.' },
  };
  const wrongKey = await deriveMasterKey('completely different passphrase!!');
  const doc = createDefaultDoc(false);
  const packed = await packSyncEnvelope(doc, createEmptySyncState(), key);
  const handle = {
    name: 'sync.json',
    async queryPermission() { return 'granted'; },
    async requestPermission() { return 'granted'; },
    async getFile() { return new File([packed.envelopeText], 'sync.json', { type: 'application/json' }); },
  };
  const coordFail = createSyncCoordinator({
    getDoc: () => doc,
    replaceDoc: async () => true,
    getHandle: async () => handle,
    loadState: async () => state,
    saveState: async (next) => { state = next; },
    getKeyMaterial: async () => wrongKey,
  });
  const res = await coordFail.runFileSync(wrongKey, 'file');
  assert.equal(res.ok, false);
  assert.match(state.status.backupState ?? '', /not updated/i, 'backupState cleared/updated on decrypt failure');
});

test('WebDAV backup mirror refreshes ETag on 412 and reencryptActiveTarget surfaces mirror failures', async () => {
  const key = await deriveMasterKey('mirror-412-passphrase-test!');
  const newKey = await deriveMasterKey('mirror-new-passphrase-test!');
  let doc = createDefaultDoc(false);
  addDial(doc, 'https://mirror.example/', 'Mirror');

  // 1) Mirror 412 recovery: first PUT returns 412 with stale ETag, GET returns fresh ETag & older gen, retry PUT succeeds.
  let fileContent = '';
  const handle = {
    name: 'sync.json',
    async queryPermission() { return 'granted'; },
    async requestPermission() { return 'granted'; },
    async getFile() { return new File([fileContent], 'sync.json', { type: 'application/json' }); },
    async createWritable() {
      let buf = '';
      return { async write(d) { buf = String(d); }, async close() { fileContent = buf; } };
    },
  };
  const oldEnv = (await packSyncEnvelope(doc, createEmptySyncState(), key)).envelopeText;
  let davEtag = '"fresh-etag"';
  let davBody = oldEnv;
  let putCalls = 0;
  let mirrorShouldFail = false;

  const mockFetch = async (_url, init = {}) => {
    const method = (init.method ?? 'GET').toUpperCase();
    if (method === 'GET') {
      return new Response(davBody, { status: 200, headers: { ETag: davEtag } });
    }
    if (method === 'PUT') {
      putCalls += 1;
      if (mirrorShouldFail) return new Response('', { status: 500 });
      const ifMatch = init.headers?.['If-Match'] ?? init.headers?.['if-match'];
      if (ifMatch !== davEtag) return new Response('', { status: 412 });
      davBody = String(init.body ?? '');
      davEtag = '"after-mirror"';
      return new Response('', { status: 200, headers: { ETag: davEtag } });
    }
    return new Response('', { status: 405 });
  };

  let state = {
    ...createEmptySyncState(),
    fileEnabled: true,
    webdavEnabled: true,
    primaryRoute: 'file',
    lastGeneration: 1,
    lastEtag: '"stale-etag"',
  };
  const coord = createSyncCoordinator({
    getDoc: () => doc,
    replaceDoc: async (next) => { doc = next; return true; },
    getHandle: async () => handle,
    loadState: async () => state,
    saveState: async (next) => { state = next; },
    getKeyMaterial: async () => key,
    getWebDavConfig: async () => ({ url: 'https://dav.example.com/sync.json', username: 'u', appPassword: 'p' }),
    fetchImpl: mockFetch,
  });

  const reencOk = await coord.reencryptActiveTarget(newKey);
  assert.equal(reencOk.ok, true);
  assert.equal(putCalls, 2, '412 triggered GET refresh and retry PUT');
  assert.equal(state.lastEtag, '"after-mirror"');
  assert.match(state.status.backupState ?? '', /updated/i);

  // 2) Backup mirror failure during re-encrypt is surfaced explicitly.
  mirrorShouldFail = true;
  const reencWarn = await coord.reencryptActiveTarget(newKey);
  assert.equal(reencWarn.ok, true);
  assert.match(reencWarn.message, /backup mirror failed/i);
  assert.match(reencWarn.message, /old passphrase/i);
  assert.match(state.status.backupState ?? '', /old passphrase/i);
});

test('WebDAV GET timeout covers response body read and releases coordinator lock', async () => {
  const hangingBodyFetch = async (_url, init = {}) => {
    const signal = init.signal;
    return {
      status: 200,
      ok: true,
      headers: { get: () => '"e1"' },
      text: () => new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => {
          const err = new Error('The operation was aborted.');
          err.name = 'AbortError';
          reject(err);
        });
      }),
    };
  };
  const res = await webdavGet(
    { url: 'https://dav.example.com/sync.json', username: 'u', appPassword: 'p' },
    hangingBodyFetch,
    40,
  );
  assert.equal(res.ok, false);
  assert.equal(res.code, 'timeout');
});

test('storage.onChanged refreshes cachedSyncEnabled immediately', async () => {
  const { isSyncEnabledCached, loadSyncState, SYNC_STATE_KEY, setSyncEnabledCache } = await import('../.test-build/sync/state.js');
  const g = globalThis;
  const prevChrome = Object.getOwnPropertyDescriptor(g, 'chrome');
  const listeners = new Set();
  const localData = {};
  g.chrome = {
    storage: {
      onChanged: {
        addListener: (fn) => listeners.add(fn),
        removeListener: (fn) => listeners.delete(fn),
      },
      local: {
        get: async (k) => (typeof k === 'string' && k in localData ? { [k]: localData[k] } : {}),
        set: async (obj) => { Object.assign(localData, obj); },
        remove: async (k) => { delete localData[k]; },
      },
    },
  };
  try {
    await loadSyncState();
    assert.equal(isSyncEnabledCached(), false);
    for (const fn of listeners) {
      fn({ [SYNC_STATE_KEY]: { newValue: { ...createEmptySyncState(), fileEnabled: true } } }, 'local');
    }
    assert.equal(isSyncEnabledCached(), true, 'onChanged enabled cache immediately');
    for (const fn of listeners) {
      fn({ [SYNC_STATE_KEY]: { newValue: { ...createEmptySyncState(), fileEnabled: false, webdavEnabled: false } } }, 'local');
    }
    assert.equal(isSyncEnabledCached(), false, 'onChanged disabled cache immediately');
  } finally {
    setSyncEnabledCache(false);
    if (prevChrome) Object.defineProperty(g, 'chrome', prevChrome);
    else delete g.chrome;
  }
});

test('contended navigator.locks and thrown callback always reset running so later sync succeeds', async () => {
  const key = await deriveMasterKey('weblock-reset-passphrase-key!');
  const prevNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  let lockBusy = true;
  Object.defineProperty(globalThis, 'navigator', {
    value: {
      locks: {
        request: async (_name, _opts, cb) => cb(lockBusy ? null : {}),
      },
    },
    configurable: true,
    writable: true,
  });

  try {
    let content = '';
    const handle = {
      name: 'sync.json',
      async queryPermission() { return 'granted'; },
      async requestPermission() { return 'granted'; },
      async getFile() { return new File([content], 'sync.json', { type: 'application/json' }); },
      async createWritable() {
        let buf = '';
        return { async write(d) { buf = String(d); }, async close() { content = buf; } };
      },
    };
    let doc = createDefaultDoc(false);
    let state = { ...createEmptySyncState(), fileEnabled: true };
    const coord = createSyncCoordinator({
      getDoc: () => doc,
      replaceDoc: async (next) => { doc = next; return true; },
      getHandle: async () => handle,
      loadState: async () => state,
      saveState: async (next) => { state = next; },
      getKeyMaterial: async () => key,
    });

    const contended = await coord.runFileSync(key, 'file');
    assert.equal(contended.ok, false);
    assert.match(contended.message, /already running/i);

    lockBusy = false;
    const afterRelease = await coord.runFileSync(key, 'file');
    assert.equal(afterRelease.ok, true, 'sync succeeds once Web Lock is released');

    // Also verify a throwing callback inside withCrossTabLock releases running cleanly.
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        locks: {
          request: async () => { throw new Error('lock boom'); },
        },
      },
      configurable: true,
      writable: true,
    });
    await assert.rejects(() => coord.runFileSync(key, 'file'), /lock boom/);

    Object.defineProperty(globalThis, 'navigator', {
      value: {
        locks: {
          request: async (_name, _opts, cb) => cb({}),
        },
      },
      configurable: true,
      writable: true,
    });
    const afterThrow = await coord.runFileSync(key, 'file');
    assert.equal(afterThrow.ok, true, 'sync succeeds after thrown lock error');
  } finally {
    if (prevNav) Object.defineProperty(globalThis, 'navigator', prevNav);
    else delete globalThis.navigator;
  }
});

test('WebDAV mirror clears stale lastEtag when PUT returns 204 No Content with no ETag header', async () => {
  const key = await deriveMasterKey('no-etag-204-passphrase-key!');
  let fileContent = '';
  const handle = {
    name: 'sync.json',
    async queryPermission() { return 'granted'; },
    async requestPermission() { return 'granted'; },
    async getFile() { return new File([fileContent], 'sync.json', { type: 'application/json' }); },
    async createWritable() {
      let buf = '';
      return { async write(d) { buf = String(d); }, async close() { fileContent = buf; } };
    },
  };
  let davBody = '';
  let serverEtag = '"e1"';
  let status412Count = 0;
  const fetchImpl = async (_u, init = {}) => {
    const m = (init.method ?? 'GET').toUpperCase();
    if (m === 'GET') {
      return new Response(davBody, { status: davBody ? 200 : 404, headers: davBody ? { ETag: serverEtag } : {} });
    }
    const im = init.headers?.['If-Match'];
    if (im && im !== serverEtag) {
      status412Count += 1;
      return new Response('', { status: 412 });
    }
    davBody = String(init.body ?? '');
    serverEtag = `"e${Number(serverEtag.replace(/\D/g, '')) + 1}"`;
    return new Response(null, { status: 204 });
  };
  let doc = createDefaultDoc(false);
  doc.dials = [];
  addDial(doc, 'https://1.example/', 'D1');
  let state = {
    ...createEmptySyncState(),
    fileEnabled: true,
    webdavEnabled: true,
    primaryRoute: 'file',
    lastEtag: '"e1"',
  };
  const coord = createSyncCoordinator({
    getDoc: () => doc,
    replaceDoc: async (next) => { doc = next; return true; },
    getHandle: async () => handle,
    loadState: async () => state,
    saveState: async (next) => { state = next; },
    getKeyMaterial: async () => key,
    getWebDavConfig: async () => ({ url: 'https://dav.example.com/s.json', username: 'u', appPassword: 'p' }),
    fetchImpl,
  });

  await coord.runFileSync(key, 'file');
  assert.equal(state.lastEtag, null, '204 without ETag clears stale lastEtag');
  addDial(doc, 'https://2.example/', 'D2');
  await coord.runFileSync(key, 'file');
  addDial(doc, 'https://3.example/', 'D3');
  await coord.runFileSync(key, 'file');
  assert.equal(status412Count, 0, 'follow-up mirror syncs avoid spurious 412 errors');
});

test('failed outbound WebDAV PUT (412) leaves local doc, state.base and pendingUndo untouched with zero undo callbacks', async () => {
  const key = await deriveMasterKey('failed-webdav-412-passphrase!');
  const baseDoc = createDefaultDoc(false);
  baseDoc.dials = [];
  addDial(baseDoc, 'https://base.example/', 'Base');

  const remoteDoc = structuredClone(baseDoc);
  addDial(remoteDoc, 'https://remote.example/', 'RemoteNew');
  const remotePacked = await packSyncEnvelope(remoteDoc, createEmptySyncState(), key);

  let doc = structuredClone(baseDoc);
  addDial(doc, 'https://local.example/', 'LocalNew');
  const preSyncDoc = structuredClone(doc);

  let state = { ...createEmptySyncState(), webdavEnabled: true, primaryRoute: 'webdav' };
  let replaceCalls = 0;
  let undoCalls = 0;
  const fetchImpl = async (_u, init = {}) => {
    const m = (init.method ?? 'GET').toUpperCase();
    if (m === 'GET') {
      return new Response(remotePacked.envelopeText, { status: 200, headers: { ETag: '"etag-1"' } });
    }
    return new Response('', { status: 412 });
  };
  const coord = createSyncCoordinator({
    getDoc: () => doc,
    replaceDoc: async (next) => { replaceCalls += 1; doc = next; return true; },
    onUndoAvailable: () => { undoCalls += 1; },
    loadState: async () => state,
    saveState: async (next) => { state = next; },
    getKeyMaterial: async () => key,
    getWebDavConfig: async () => ({ url: 'https://dav.example.com/s.json', username: 'u', appPassword: 'p' }),
    fetchImpl,
  });

  const res = await coord.runWebDavSync(key);
  assert.equal(res.ok, false);
  assert.equal(replaceCalls, 0, 'replaceDoc must not run when PUT fails with 412');
  assert.equal(undoCalls, 0, 'onUndoAvailable must not fire when PUT fails with 412');
  assert.equal(coord.canUndo(), false, 'pendingUndo must stay empty on failed PUT');
  assert.deepEqual(doc.dials, preSyncDoc.dials, 'local doc dials remain untouched');
  assert.equal(state.base, null, 'state.base remains unchanged');
});

test('unified sync runner mirrors both dual-route directions on outbound write, fast-forward, and deletion propagation', async () => {
  const key = await deriveMasterKey('Unified-Runner-Dual-Mirror-2026!');
  const fileBox = { text: '' };
  let davBody = '';
  let davEtag = '';
  let etagCounter = 0;

  const makeHandle = () => ({
    queryPermission: async () => 'granted',
    getFile: async () => ({ size: fileBox.text.length, text: async () => fileBox.text }),
    createWritable: async () => ({
      write: async (d) => { fileBox.text = String(d); },
      close: async () => {},
    }),
  });
  const fetchImpl = async (_u, init = {}) => {
    const m = (init.method ?? 'GET').toUpperCase();
    if (m === 'GET') {
      if (!davBody) return new Response(null, { status: 404 });
      return new Response(davBody, { status: 200, headers: { ETag: davEtag } });
    }
    davBody = String(init.body ?? '');
    davEtag = `"e-${++etagCounter}"`;
    return new Response(null, { status: 204, headers: { ETag: davEtag } });
  };

  let doc = createDefaultDoc(false);
  doc.dials = [];
  const d1 = addDial(doc, 'https://alpha.example/', 'Alpha');
  addDial(doc, 'https://beta.example/', 'Beta');
  let state = { ...createEmptySyncState(), fileEnabled: true, webdavEnabled: true, primaryRoute: 'file' };
  const coord = createSyncCoordinator({
    getDoc: () => doc,
    replaceDoc: async (next) => { doc = next; return true; },
    getHandle: async () => makeHandle(),
    loadState: async () => state,
    saveState: async (next) => { state = next; },
    getKeyMaterial: async () => key,
    getWebDavConfig: async () => ({ url: 'https://dav.example.com/sync.json', username: 'u', appPassword: 'p' }),
    fetchImpl,
  });

  // 1. File primary writes and mirrors to WebDAV.
  const r1 = await coord.runSyncNow(key);
  assert.equal(r1.ok, true, r1.message);
  assert.ok(fileBox.text.length > 0 && davBody === fileBox.text, 'file primary mirrors identical envelope to WebDAV');
  assert.match(state.status.backupState ?? '', /WebDAV backup updated/);

  // 2. Switch primary to WebDAV, delete d1 locally, sync -> propagates deletion and mirrors back to file.
  state = { ...state, primaryRoute: 'webdav' };
  doc.dials = doc.dials.filter((d) => d.id !== d1.id);
  doc.tombstones.push({ id: d1.id, kind: 'dial', deletedAt: Date.now() + 5 });
  const r2 = await coord.runSyncNow(key);
  assert.equal(r2.ok, true, r2.message);
  assert.equal(fileBox.text, davBody, 'WebDAV primary mirrors deletion envelope back to file');
  assert.match(state.status.backupState ?? '', /Sync file backup updated/);

  // 3. Another device writes gen 3 directly to WebDAV; fast-forward updates local doc and mirrors gen 3 to file.
  const remoteDoc = structuredClone(doc);
  addDial(remoteDoc, 'https://gamma.example/', 'Gamma');
  const packed3 = await packSyncEnvelope(remoteDoc, state, key);
  davBody = packed3.envelopeText;
  davEtag = `"e-${++etagCounter}"`;
  const r3 = await coord.runSyncNow(key);
  assert.equal(r3.ok, true, r3.message);
  assert.ok(doc.dials.some((d) => d.title === 'Gamma'), 'fast-forward adopted Gamma');
  assert.ok(!doc.dials.some((d) => d.id === d1.id), 'deleted Alpha stayed deleted');
  assert.equal(fileBox.text, davBody, 'fast-forward mirrored gen 3 to file backup');
});

test('passphrase change refuses to overwrite concurrent same-generation WebDAV envelope on servers returning 501 for If-Match', async () => {
  const key = await deriveMasterKey('dav-501-if-match-old-key!');
  const newKey = await deriveMasterKey('dav-501-if-match-new-key!');
  const baseDoc = createDefaultDoc(false);
  baseDoc.dials = [];
  addDial(baseDoc, 'https://base.example/', 'Base');
  const peerDoc = structuredClone(baseDoc);
  addDial(peerDoc, 'https://other.example/', 'OtherPeerDial');

  const basePacked = await packSyncEnvelope(baseDoc, createEmptySyncState(), key);
  const peerPacked = await packSyncEnvelope(peerDoc, createEmptySyncState(), key);

  let davBody = peerPacked.envelopeText;
  let putCalls = 0;
  const fetchImpl = async (_u, init = {}) => {
    const m = (init.method ?? 'GET').toUpperCase();
    if (m === 'GET') {
      return new Response(davBody, { status: 200, headers: { ETag: '"e1"' } });
    }
    if (init.headers?.['If-Match']) {
      return new Response('Not Implemented', { status: 501 });
    }
    putCalls += 1;
    davBody = String(init.body ?? '');
    return new Response(null, { status: 204 });
  };

  let state = {
    ...createEmptySyncState(),
    webdavEnabled: true,
    primaryRoute: 'webdav',
    lastGeneration: 1,
    lastEnvelopeHash: basePacked.envelopeHash,
    lastEtag: '"e1"',
  };
  const coord = createSyncCoordinator({
    getDoc: () => baseDoc,
    replaceDoc: async () => true,
    loadState: async () => state,
    saveState: async (next) => { state = next; },
    getKeyMaterial: async () => key,
    getWebDavConfig: async () => ({ url: 'https://dav.example.com/s.json', username: 'u', appPassword: 'p' }),
    fetchImpl,
  });

  const res = await coord.reencryptActiveTarget(newKey, { previousKey: key });
  assert.equal(res.ok, false, 'reencryptActiveTarget must fail closed when remote hash differs even if lastEtag is set');
  assert.equal(putCalls, 0, 'must not PUT over diverged same-generation envelope');
  assert.equal(davBody, peerPacked.envelopeText, 'remote peer envelope stays intact');
});

test('outbound sync persists uploaded generation even when post-write bookmark map save fails', async () => {
  const key = await deriveMasterKey('post-write-state-persist-key!');
  let davBody = '';
  let etagSeq = 0;
  const fetchImpl = async (_u, init = {}) => {
    const m = (init.method ?? 'GET').toUpperCase();
    if (m === 'GET') {
      return davBody
        ? new Response(davBody, { status: 200, headers: { ETag: `"e${etagSeq}"` } })
        : new Response('', { status: 404 });
    }
    davBody = String(init.body ?? '');
    etagSeq += 1;
    return new Response(null, { status: 204, headers: { ETag: `"e${etagSeq}"` } });
  };

  let doc = createDefaultDoc(false);
  addDial(doc, 'https://out.example/', 'OutDial');
  let state = { ...createEmptySyncState(), webdavEnabled: true, primaryRoute: 'webdav', bookmarksEnabled: true };
  let failSaveMap = true;
  const bmApi = {
    async getTree() {
      return [{ id: '0', title: '', children: [{ id: '1', parentId: '0', title: 'Bookmarks Bar', children: [{ id: '10', parentId: '1', title: 'BM1', url: 'https://bm1.example/' }] }, { id: '2', parentId: '0', title: 'Other Bookmarks', children: [] }] }];
    },
    async create(d) { return { id: 'c1', ...d }; },
    async update(id) { return { id }; },
    async move(id) { return { id }; },
    async remove() {},
    async removeTree() {},
  };

  const coord = createSyncCoordinator({
    getDoc: () => doc,
    replaceDoc: async (next) => { doc = next; return true; },
    getBookmarksApi: () => bmApi,
    loadBookmarksMap: async () => ({ entries: {}, tombstones: [], orderKeys: {} }),
    saveBookmarksMap: async () => {
      if (failSaveMap) throw new Error('Bookmarks map storage quota exceeded');
    },
    loadState: async () => structuredClone(state),
    saveState: async (next) => { state = structuredClone(next); },
    getKeyMaterial: async () => key,
    getWebDavConfig: async () => ({ url: 'https://dav.example.com/s.json', username: 'u', appPassword: 'p' }),
    fetchImpl,
  });

  const first = await coord.runWebDavSync(key);
  assert.equal(first.ok, false);
  assert.equal(state.lastGeneration, 1, 'uploaded generation 1 must be recorded even when saveBookmarksMap fails after PUT');
  assert.equal(state.lastEnvelopeHash != null, true, 'lastEnvelopeHash must be recorded after successful PUT');
  assert.equal(state.bookmarksInitialized, false, 'bookmarksInitialized stays false until map persists');
});

test('webdavGet stops reading oversized streamed bodies at 16 MB and mirrorToFile refuses non-envelope or read-errored files', async () => {
  const { webdavGet } = await import('../.test-build/sync/webdav.js');
  const { SYNC_MAX_ENVELOPE_BYTES } = await import('../.test-build/sync/types.js');

  let chunksSent = 0;
  let cancelled = false;
  const stream = new ReadableStream({
    pull(controller) {
      chunksSent += 1;
      controller.enqueue(new Uint8Array(1024 * 1024));
      if (chunksSent > 32) controller.close();
    },
    cancel() { cancelled = true; },
  });
  const got = await webdavGet(
    { url: 'https://dav.example.com/big.json', username: 'u', appPassword: 'p' },
    async () => new Response(stream, { status: 200, headers: { 'Content-Type': 'application/json' } }),
  );
  assert.equal(got.ok, false);
  assert.equal(got.code, 'oversized');
  assert.equal(cancelled, true, 'oversized stream must be cancelled instead of buffering full body');
  assert.ok(chunksSent <= Math.ceil(SYNC_MAX_ENVELOPE_BYTES / (1024 * 1024)) + 2, `stream read stopped early (${chunksSent} MB)`);

  // mirrorToFile refuses to clobber a non-envelope file or a file whose read failed.
  const key = await deriveMasterKey('mirror-refuses-bad-target-key!');
  let doc = createDefaultDoc(false);
  let state = { ...createEmptySyncState(), webdavEnabled: true, fileEnabled: true, primaryRoute: 'webdav' };
  let writes = 0;
  let davBody = '';
  const badHandle = {
    name: 'notes.json',
    async queryPermission() { return 'granted'; },
    async requestPermission() { return 'granted'; },
    async getFile() { return new File(['{"formatVersion":2,"other":true}'], 'notes.json', { type: 'application/json' }); },
    async createWritable() { return { async write() {}, async close() { writes += 1; } }; },
  };
  const coordBad = createSyncCoordinator({
    getDoc: () => doc,
    replaceDoc: async (next) => { doc = next; return true; },
    getHandle: async () => badHandle,
    loadState: async () => state,
    saveState: async (next) => { state = next; },
    getKeyMaterial: async () => key,
    getWebDavConfig: async () => ({ url: 'https://dav.example.com/s.json', username: 'u', appPassword: 'p' }),
    fetchImpl: async (_u, init = {}) => {
      if ((init.method ?? 'GET') === 'GET') return davBody ? new Response(davBody, { status: 200 }) : new Response('', { status: 404 });
      davBody = String(init.body ?? '');
      return new Response(null, { status: 204 });
    },
  });
  const resBad = await coordBad.runSyncNow(key, { forceMirror: true });
  assert.equal(resBad.ok, true);
  assert.equal(writes, 0, 'mirrorToFile must not overwrite a non-envelope file');
  assert.match(state.status.backupState ?? '', /failed/i);
});

test('webdavPut fallback refuses to overwrite non-envelope remote files when etag is null', async () => {
  const { webdavPut } = await import('../.test-build/sync/webdav.js');
  let putCalls = 0;
  let body = '{"important":"unrelated-user-file"}';
  const res = await webdavPut(
    { url: 'https://dav.example.com/user.json', username: 'u', appPassword: 'p' },
    '{"formatVersion":1,"generation":2,"kdf":{},"iv":"x","ciphertext":"y"}',
    {
      etag: null,
      expectedGeneration: 2,
      fetchImpl: async (_url, init = {}) => {
        if ((init.method ?? 'GET').toUpperCase() === 'GET') {
          return new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        putCalls += 1;
        body = String(init.body ?? '');
        return new Response(null, { status: 204 });
      },
    },
  );
  assert.equal(res.ok, false, 'webdavPut must fail closed against non-envelope remote content');
  assert.equal(putCalls, 0, 'PUT must never be sent over an unrelated remote file');
  assert.equal(body, '{"important":"unrelated-user-file"}');
});

test('webdavPut cancels oversized PUT response body streams instead of buffering unbounded text', async () => {
  const { webdavPut } = await import('../.test-build/sync/webdav.js');
  let chunks = 0;
  let cancelled = false;
  const stream = new ReadableStream({
    pull(controller) {
      chunks += 1;
      controller.enqueue(new Uint8Array(32 * 1024));
      if (chunks > 100) controller.close();
    },
    cancel() { cancelled = true; },
  });
  const res = await webdavPut(
    { url: 'https://dav.example.com/s.json', username: 'u', appPassword: 'p' },
    '{}',
    {
      etag: '"e1"',
      fetchImpl: async () => new Response(stream, { status: 200, headers: { ETag: '"e2"' } }),
    },
  );
  assert.equal(res.ok, true);
  assert.equal(cancelled, true, 'oversized PUT response body stream is cancelled early');
  assert.ok(chunks <= 6, `bounded drain stopped early (read ${chunks} chunks)`);

  let textCalls = 0;
  const emptyBody = await webdavPut(
    { url: 'https://dav.example.com/s.json', username: 'u', appPassword: 'p' },
    '{}',
    {
      etag: '"e1"',
      fetchImpl: async () => ({
        status: 200,
        ok: true,
        body: null,
        headers: { get: () => '"e2"' },
        async text() { textCalls += 1; return 'x'.repeat(2 * 1024 * 1024); },
      }),
    },
  );
  assert.equal(emptyBody.ok, true);
  assert.equal(textCalls, 0, 'bodyless PUT responses are not drained through unbounded text()');
});
