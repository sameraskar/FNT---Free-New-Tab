import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createStorage, DocStore, SaveBlockedError, SaveConflictError, RECOVERY_KEY } from '../.test-build/data/store.js';
import {
  loadAuthoritative,
  preserveUnreadableDocument,
  readPreservedDocument,
  readStoredDocument,
  UnreadableDocumentError,
} from '../.test-build/data/authoritative.js';
import { exportDoc, importDoc } from '../.test-build/data/backup.js';
import { createDefaultDoc } from '../.test-build/data/defaults.js';
import { normalizeForCompare, sanitizeCountTotal, validateDoc } from '../.test-build/data/doc.js';
import { encodeBase64 } from '../.test-build/data/base64.js';

const STORAGE_KEY = 'doc.v1';

/**
 * A fake extension storage that keeps values as real structured-clone values, so
 * byte-for-byte comparisons here are comparisons of what the browser would hold.
 * `failReads` makes the next N document reads reject, the way a storage error does.
 */
function fakeExtensionStorage(initial = {}, options = {}) {
  const values = { ...initial };
  const state = { failReads: options.failReads ?? 0 };
  const chromeApi = {
    runtime: { id: 'test-extension', sendMessage: async () => undefined, getURL: (p) => `https://newtab.test/${p}` },
    storage: {
      local: {
        get: async (key) => {
          if (key === STORAGE_KEY && state.failReads > 0) {
            state.failReads -= 1;
            throw new Error('storage read failed');
          }
          if (typeof key === 'string') return key in values ? { [key]: values[key] } : {};
          return { ...values };
        },
        set: async (obj) => { Object.assign(values, obj); },
        remove: async (key) => { delete values[key]; },
      },
    },
    permissions: { contains: async () => false, request: async () => false },
  };
  return { values, state, chromeApi };
}

/**
 * Runs a body against a fake extension API and always puts the previous global
 * back: the suite runs in one process, so a leaked fake would break other files.
 */
async function withExtensionStorage(initial, options, body) {
  const previous = globalThis.chrome;
  const env = fakeExtensionStorage(initial, options);
  globalThis.chrome = env.chromeApi;
  try {
    return await body(env);
  } finally {
    globalThis.chrome = previous;
  }
}

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function docWithIcon() {
  const doc = createDefaultDoc();
  doc.dials = [{ id: 'd-1', title: 'GitHub', url: 'https://github.com/', iconData: PNG, iconType: 'upload' }];
  doc.folders = [];
  return doc;
}

// ---------- H1: an unreadable document is surfaced and kept, never replaced ----------

test('H1: a schemaVersion 3 document reads as unreadable, is preserved byte-identical, and is offered back', async () => {
  const future = { schemaVersion: 3, dials: [], folders: [], settings: { future: true } };
  await withExtensionStorage({ [STORAGE_KEY]: future }, {}, async ({ values }) => {
    const before = JSON.stringify(values[STORAGE_KEY]);
    const adapter = createStorage();

    const read = await adapter.read();
    assert.equal(read.state, 'unreadable', 'a newer schema must not be reported as empty');
    assert.match(read.error, /schema version/i);

    await assert.rejects(
      () => loadAuthoritative(adapter),
      (err) => {
        assert.ok(err instanceof UnreadableDocumentError, 'boot must see the unreadable state as an error');
        assert.deepEqual(err.raw, future, 'the raw value travels with the error');
        return true;
      },
    );

    await preserveUnreadableDocument(adapter, read.raw, read.error);
    assert.equal(JSON.stringify(values[STORAGE_KEY]), before, 'the stored document is never rewritten');
    const kept = await readPreservedDocument(adapter);
    assert.deepEqual(kept.raw, future, 'the copy under the recovery key is the same value');
    assert.equal(typeof kept.preservedAt, 'string');

    // A second incident keeps both copies, so a repeated failure cannot lose either.
    const firstStamp = kept.preservedAt;
    await preserveUnreadableDocument(adapter, { schemaVersion: 3, other: true }, read.error);
    const again = await readPreservedDocument(adapter);
    assert.deepEqual(again.raw, { schemaVersion: 3, other: true }, 'the newest copy is the one offered back');
    assert.deepEqual(values[RECOVERY_KEY].raw, future, 'the first copy is still under the recovery key');
    const incidents = Object.keys(values).filter((key) => key.startsWith(`${RECOVERY_KEY}.incident.`));
    assert.equal(incidents.length, 2, 'each incident keeps its own copy');
    assert.equal(typeof firstStamp, 'string');
    assert.ok(RECOVERY_KEY in values, 'the recovery key is where the copy lives');
  });
});

test('H1: a blocked store refuses every write, and the stored document keeps its full icons', async () => {
  const full = docWithIcon();
  await withExtensionStorage({ [STORAGE_KEY]: full }, {}, async ({ values }) => {
    const before = JSON.stringify(values[STORAGE_KEY]);
    const adapter = createStorage();
    const store = new DocStore(adapter, full);
    store.blockSaves('Your saved page could not be read, so changes are paused.');

    await assert.rejects(
      () => store.save((d) => { d.dials.push({ id: 'd-2', title: 'Bing', url: 'https://www.bing.com/' }); }),
      (err) => {
        assert.ok(err instanceof SaveBlockedError);
        assert.match(err.reason, /could not be read/);
        return true;
      },
    );
    await assert.rejects(() => store.replace(createDefaultDoc()), SaveBlockedError);
    assert.equal(JSON.stringify(values[STORAGE_KEY]), before, 'nothing was written over the unreadable document');
    assert.equal(JSON.parse(JSON.stringify(values[STORAGE_KEY])).dials[0].iconData, PNG, 'the full icon is untouched');
  });
});

// ---------- H2: a failed read never lets a trimmed snapshot become the document ----------

test('H2: a failed authoritative read blocks mutations, and retry adopts the real document with its full icons', async () => {
  const full = docWithIcon();
  await withExtensionStorage({ [STORAGE_KEY]: full }, { failReads: 1 }, async ({ values, state }) => {
    const before = JSON.stringify(values[STORAGE_KEY]);
    const adapter = createStorage();

    await assert.rejects(() => readStoredDocument(adapter), /storage read failed/);

    // Boot falls back to the first-paint snapshot (whose large icons were trimmed)
    // and must refuse to write that back.
    const trimmed = structuredClone(full);
    trimmed.dials[0].iconData = undefined;
    trimmed.dials[0].iconThumb = PNG;
    const store = new DocStore(adapter, trimmed);
    store.blockSaves('Your saved page has not loaded yet, so changes are paused.');

    await assert.rejects(() => store.save((d) => { d.dials[0].title = 'Renamed'; }), SaveBlockedError);
    assert.equal(JSON.stringify(values[STORAGE_KEY]), before, 'the trimmed snapshot never reached storage');

    // Retry: the read works, the authoritative document is adopted, saves resume.
    state.failReads = 0;
    const retried = await readStoredDocument(adapter);
    assert.equal(retried.state, 'valid');
    store.adopt(retried.doc);
    store.allowSaves();
    await store.save((d) => { d.dials[0].title = 'Renamed'; });

    const after = JSON.parse(JSON.stringify(values[STORAGE_KEY]));
    assert.equal(after.dials[0].title, 'Renamed');
    assert.equal(after.dials[0].iconData, PNG, 'the full icon survived the failed read and the retry');
  });
});

// ---------- H3/H4: strict field validation with safety counts ----------

test('H4: a hostile document drops javascript: and file: dials, remote icons and CSS colours, and counts each', () => {
  const hostile = {
    schemaVersion: 2,
    folders: [],
    dials: [
      { id: 'x1', title: 'Script', url: 'javascript:alert(document.cookie)' },
      { id: 'x2', title: 'Local file', url: 'file:///C:/Windows/System32/calc.exe' },
      { id: 'x3', title: 'Remote icon', url: 'https://example.com/tool', iconData: 'https://evil.example.com/icon.png' },
      { id: 'x4', title: 'Colour', url: 'https://example.com/good', color: 'var(--x); background:url(javascript:alert(1))' },
      { id: 'x5', title: 'Relative', url: '//evil.example.com/path' },
    ],
  };

  const checked = validateDoc(hostile);
  assert.equal(checked.ok, true, 'a hostile field does not make the whole document unreadable');
  assert.equal(checked.doc.dials.length, 2, 'only the two http(s) dials survive');
  assert.deepEqual(checked.doc.dials.map((d) => d.id), ['x3', 'x4']);
  assert.equal(checked.doc.dials[0].iconData, undefined, 'a remote URL is never kept as an icon');
  assert.notEqual(checked.doc.dials[1].color, hostile.dials[3].color, 'the CSS colour is replaced');
  assert.match(checked.doc.dials[1].color, /^#[0-9a-f]{3,8}$/i);

  assert.deepEqual(checked.sanitized, { dialsDropped: 3, iconsDropped: 1, colorsSanitised: 1, enginesDropped: 0 });
  assert.equal(sanitizeCountTotal(checked.sanitized), 5);
});

/** Stable text for a document: key order carries no meaning, so it is sorted. */
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** normalizeForCompare returns JSON text, so parse it before ordering its keys. */
function comparableShape(doc) {
  const normalized = normalizeForCompare(doc);
  return canonical(typeof normalized === 'string' ? JSON.parse(normalized) : normalized);
}

test('H4: a clean document round-trips through export and import unchanged, with no safety counts', async () => {
  // A document as the app itself builds it: every dial field present, so the
  // comparison is about the round trip and not about filled-in defaults.
  const doc = createDefaultDoc();
  doc.dials[0].iconData = PNG;
  doc.dials[0].iconType = 'upload';
  doc.folders = [{ id: 'f-1', title: 'Reading', position: 0, updatedAt: 1 }];
  doc.dials[0].folderId = 'f-1';
  doc.notes = [{ id: 'n-1', title: 'Note', body: 'Kept as written.', updatedAt: 1 }];

  const file = await exportDoc(doc);
  const imported = await importDoc(file);
  assert.equal(imported.ok, true, imported.error);
  assert.equal(sanitizeCountTotal(imported.sanitized), 0, 'a clean import drops and replaces nothing');
  assert.equal(
    comparableShape(imported.doc),
    comparableShape(doc),
    'a normal document comes back exactly as it went out',
  );
  assert.equal(imported.doc.dials[0].iconData, PNG);
});

// ---------- M7: the envelope's own iteration count is honoured ----------

test('M7: an encrypted envelope with a different valid iteration count imports with the right passphrase only', async () => {
  const doc = docWithIcon();
  const iterations = 20_000;
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const material = await crypto.subtle.importKey('raw', new TextEncoder().encode('right passphrase'), 'PBKDF2', false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    new TextEncoder().encode(JSON.stringify(doc)),
  );
  const envelope = JSON.stringify({
    app: 'Free New Tab',
    kind: 'backup',
    schemaVersion: 2,
    encrypted: true,
    kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations },
    salt: encodeBase64(salt),
    iv: encodeBase64(iv),
    ciphertext: encodeBase64(new Uint8Array(ciphertext)),
  });

  const right = await importDoc(envelope, 'right passphrase');
  assert.equal(right.ok, true, 'the declared iteration count is the one used to open it');
  assert.equal(right.doc.dials[0].iconData, PNG);

  const wrong = await importDoc(envelope, 'wrong passphrase');
  assert.equal(wrong.ok, false);
  assert.equal(wrong.encrypted, true);
  assert.match(wrong.error, /[Ww]rong passphrase/);
});

// ---------- v1.0.5 exports still import ----------

test('v1.0.5: a backup exported by the released build still imports with every dial and its icon', async () => {
  const file = readFileSync(new URL('./fixtures/backup-v1.0.5.json', import.meta.url), 'utf8');
  const imported = await importDoc(file);
  assert.equal(imported.ok, true, imported.error);
  assert.equal(sanitizeCountTotal(imported.sanitized), 0);
  assert.equal(imported.doc.dials.length, 2);
  assert.deepEqual(imported.doc.dials.map((d) => d.title), ['GitHub', 'Wikipedia']);
  assert.equal(imported.doc.dials[0].iconData, PNG);
  assert.equal(imported.doc.folders.length, 1);
  assert.equal(imported.doc.notes[0].title, 'Release');
  assert.equal(imported.doc.notes[0].body, 'Remember the release checklist.');
});

// ---------- A1: a restore wins over another tab writing at a higher revision ----------

test('A1: a restore is not undone by a tab saving from older memory, and that edit lands on top', async () => {
  const base = createDefaultDoc();
  await withExtensionStorage({ [STORAGE_KEY]: base }, {}, async () => {
    const tabA = new DocStore(createStorage(), base);
    const tabB = new DocStore(createStorage(), base);

    // The backup is old: it carries a revision far below the stored one.
    const restored = structuredClone(base);
    restored.dials = [{ id: 'r-1', title: 'Restored', url: 'https://example.com/', folderId: null, position: 0, iconType: 'letter' }];
    restored.revision = 1;
    await tabA.replace(restored);

    // The other tab had not seen the restore yet and saves an unrelated edit.
    await tabB.save((d) => { d.settings.showLabels = false; });

    const stored = await createStorage().get();
    assert.ok(stored.dials.some((d) => d.title === 'Restored'), 'the restore is not overwritten');
    assert.equal(stored.settings.showLabels, false, 'the other tab edit lands on top of the restore');
    assert.ok(stored.revision > restored.revision, 'the stored revision is above the restored one');
  });
});

test('A1: a replace reads the stored revision before writing, so it beats a higher one', async () => {
  const base = createDefaultDoc();
  base.revision = 40;
  await withExtensionStorage({ [STORAGE_KEY]: base }, {}, async ({ values }) => {
    // This store holds an old copy: its memory says revision 5, storage says 40.
    const stale = structuredClone(base);
    stale.revision = 5;
    const store = new DocStore(createStorage(), stale);
    const restored = structuredClone(base);
    restored.dials = [];
    restored.revision = 2;
    await store.replace(restored);
    assert.ok(values[STORAGE_KEY].revision > 40, 'the write goes in above the stored revision');
  });
});

// ---------- A4: writes are paused until the authoritative document is in ----------

test('A4: a store blocked for boot refuses a save, and allowSaves releases it', async () => {
  await withExtensionStorage({}, {}, async ({ values }) => {
    const store = new DocStore(createStorage(), createDefaultDoc());
    store.blockSaves('Your saved page has not loaded yet, so changes are paused.');
    await assert.rejects(
      () => store.save((d) => { d.settings.showLabels = false; }),
      (err) => err instanceof SaveBlockedError,
      'a save before the load resolves is refused',
    );
    assert.equal(values[STORAGE_KEY], undefined, 'nothing was written while paused');
    store.allowSaves();
    await store.save((d) => { d.settings.showLabels = false; });
    assert.equal(values[STORAGE_KEY].settings.showLabels, false, 'the same save goes through once released');
  });
});

// ---------- A5: imported search engines are validated like every other field ----------

test('A5: an imported engine with an unsafe template is dropped, counted, and never selected', () => {
  const doc = createDefaultDoc();
  doc.settings.searchEngineId = 'evil';
  doc.settings.customEngines = [
    { id: 'evil', name: 'Evil', urlTemplate: 'javascript:alert(%s)', color: '#123456' },
    { id: 'plain', name: 'Plain', urlTemplate: 'http://search.example/?q=%s', color: '#123456' },
    { id: 'ok', name: 'Ok', urlTemplate: 'https://search.example/?q=%s', color: '#123456' },
  ];
  const checked = validateDoc(doc);
  assert.equal(checked.ok, true, 'a hostile engine does not make the document unreadable');
  assert.deepEqual(checked.doc.settings.customEngines.map((e) => e.id), ['ok'], 'only the https template survives');
  assert.equal(checked.sanitized.enginesDropped, 2);
  assert.equal(checked.doc.settings.searchEngineId, 'google', 'a dropped selection falls back to the default');
});

// ---------- B7: a stored data URL icon is never trimmed on load ----------

test('B7: parameterless and parameterised data URL icons survive a load untouched', () => {
  const doc = createDefaultDoc();
  const svg = 'data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22%3E%3C/svg%3E';
  const named = 'data:image/png;name=a%20b.png;base64,iVBORw0KGgo=';
  doc.dials = [
    { id: 'svg', title: 'Svg', url: 'https://svg.example/', folderId: null, position: 0, iconType: 'upload', iconData: svg },
    { id: 'named', title: 'Named', url: 'https://named.example/', folderId: null, position: 1, iconType: 'upload', iconData: named },
  ];
  const checked = validateDoc(doc);
  assert.equal(checked.ok, true);
  assert.equal(checked.sanitized.iconsDropped, 0, 'a safe data URL is not counted as dropped');
  assert.equal(checked.doc.dials[0].iconData, svg, 'a parameterless data URL is kept byte for byte');
  assert.equal(checked.doc.dials[1].iconData, named, 'a parameterised data URL is kept byte for byte');
});

// ---------- B9: a write another tab replaced is not reported as saved ----------

test('B9: a save is verified against storage, and a write that lost the race is a conflict', async () => {
  const base = createDefaultDoc();
  const extra = { id: 'other-tab', title: 'From the other tab', url: 'https://other.example/', folderId: null, position: 3, iconType: 'letter' };
  const newer = { ...structuredClone(base), revision: 9, dials: [...base.dials, extra] };
  let reads = 0;
  const writes = [];
  const adapter = {
    async get() { return reads++ === 0 ? structuredClone(base) : structuredClone(newer); },
    async set(doc) { writes.push(doc.revision); },
    onExternalChange() { return () => undefined; },
  };
  const store = new DocStore(adapter, base);
  await assert.rejects(
    () => store.save((d) => { d.settings.showLabels = false; }),
    (err) => err instanceof SaveConflictError,
    'a write that lost to a newer stored document is reported as a conflict',
  );
  assert.equal(writes.length, 1, 'the write itself was attempted once');
  assert.equal(store.get().revision, 9, 'the newer document from storage is adopted');
  assert.ok(store.get().dials.some((d) => d.id === 'other-tab'), 'the page continues from the truth');
});

// ---------- C14: one external listener per store ----------

test('C14: asking for external changes twice leaves a single subscription', () => {
  let subscriptions = 0;
  let unsubscribes = 0;
  const adapter = {
    async get() { return null; },
    async set() {},
    onExternalChange() { subscriptions += 1; return () => { unsubscribes += 1; }; },
  };
  const store = new DocStore(adapter, createDefaultDoc());
  store.listenForExternalChanges();
  store.listenForExternalChanges();
  assert.equal(subscriptions, 2, 'a fresh store subscribes when asked');
  assert.equal(unsubscribes, 1, 'the first subscription is cancelled before the second');
});

// ---------- C15: Firefox detection ----------

test('C15: Firefox is recognised by getBrowserInfo, and never by the chrome shim', async () => {
  const { isFirefox } = await import('../.test-build/platform/index.js');
  const g = globalThis;
  const hadBrowser = 'browser' in g;
  const hadChrome = 'chrome' in g;
  const savedBrowser = g.browser;
  const savedChrome = g.chrome;
  try {
    // Firefox: both namespaces exist, and only the browser one has getBrowserInfo.
    g.browser = { runtime: { getBrowserInfo: async () => ({ name: 'Firefox' }) } };
    g.chrome = { runtime: { getPlatformInfo: async () => ({ os: 'win' }) } };
    assert.equal(isFirefox(), true, 'the old check saw this as Chrome');

    // Chromium: no getBrowserInfo anywhere.
    g.browser = { runtime: { id: 'x' } };
    g.chrome = { runtime: { getPlatformInfo: async () => ({ os: 'win' }) } };
    assert.equal(isFirefox(), false);
  } finally {
    if (hadBrowser) g.browser = savedBrowser; else delete g.browser;
    if (hadChrome) g.chrome = savedChrome; else delete g.chrome;
  }
});

// ---------- C16: the manifest keeps top sites optional ----------

test('C16: top sites and every panel reader stays in optional_permissions', async () => {
  const { manifestFor } = await import('../scripts/build-lib.mjs');
  for (const target of ['chromium', 'firefox']) {
    const manifest = manifestFor(target);
    assert.ok(!manifest.permissions.includes('topSites'), `${target}: top sites is not granted up front`);
    assert.ok(manifest.optional_permissions.includes('topSites'), `${target}: top sites can be granted when the panel opens`);
    for (const perm of ['bookmarks', 'history', 'management']) {
      assert.ok(manifest.optional_permissions.includes(perm), `${target}: ${perm} stays optional`);
    }
    assert.deepEqual(
      manifest.optional_host_permissions,
      ['https://*/*', 'http://*/*'],
      `${target}: only optional wildcard host permissions are declared`,
    );
    assert.equal(manifest.host_permissions, undefined, `${target}: no install-time host permissions`);
    assert.equal(manifest.offline_enabled, undefined, `${target}: offline_enabled is not claimed`);
    assert.equal(
      manifest.content_security_policy.extension_pages,
      "script-src 'self'; object-src 'self'",
      `${target}: the page policy is pinned, not left to the browser default`,
    );
  }
});

// ---------- E27: weather requests cannot hang ----------

test('E27: weather requests carry an abort signal so a hung host cannot stall the panel', async () => {
  const { fetchWithTimeout } = await import('../.test-build/ui/weather.js');
  const saved = globalThis.fetch;
  let seen;
  globalThis.fetch = async (_url, init) => {
    seen = init;
    return { ok: true };
  };
  try {
    await fetchWithTimeout('https://api.open-meteo.com/v1/forecast');
    assert.ok(seen.signal instanceof AbortSignal, 'the request carries a timeout signal');
    assert.equal(typeof seen.signal.aborted, 'boolean');
  } finally {
    globalThis.fetch = saved;
  }
});

// ---------- D20: a restored backup keeps this device's id ----------

test('D20: a restore keeps this device id instead of adopting the backup device id', async () => {
  await withExtensionStorage({}, {}, async (env) => {
    const doc = createDefaultDoc();
    doc.deviceId = 'this-device-000000000000';
    const store = new DocStore(createStorage(), doc);
    const incoming = createDefaultDoc();
    incoming.dials = [];
    incoming.deviceId = 'other-device-111111111';
    incoming.dials.push({ id: 'restored', title: 'Restored', url: 'https://example.com', position: 0, folderId: null, color: '#4F8DF7', createdAt: 1 });
    const saved = await store.replace(incoming);
    assert.equal(saved.deviceId, 'this-device-000000000000', 'the saved document keeps this device id');
    assert.equal(env.values[STORAGE_KEY].deviceId, 'this-device-000000000000', 'storage holds this device id too');
    assert.equal(env.values[STORAGE_KEY].dials.length, 1, 'the restored dials are still applied');
  });
});

// ---------- D21: kept copies and unreferenced blobs are removable ----------

test('D21: clearing kept recovery copies removes the record and every incident copy', async () => {
  await withExtensionStorage({}, {}, async (env) => {
    const adapter = createStorage();
    const first = createDefaultDoc();
    const raw = { ...first, schemaVersion: 99 };
    await preserveUnreadableDocument(adapter, raw, 'newer schema version', 7);
    await preserveUnreadableDocument(adapter, raw, 'newer schema version', 8);
    const keptKeys = Object.keys(env.values).filter((key) => key.startsWith(RECOVERY_KEY));
    assert.equal(keptKeys.length, 3, 'the record and one copy per incident are kept');
    const before = await adapter.readPreserved();
    assert.equal(before.revision, 8, 'the most recent copy is the one offered for download');

    const removed = await adapter.clearPreserved();
    assert.equal(removed, 3, 'every kept key is removed');
    assert.deepEqual(Object.keys(env.values).filter((key) => key.startsWith(RECOVERY_KEY)), []);
    assert.equal(await adapter.readPreserved(), null, 'no copy is left to read');
    assert.equal(await adapter.clearPreserved(), 0, 'clearing again removes nothing');
  });
});

test('D21: blob keys can be listed and deleted, so a blob no document points at is reclaimed', async () => {
  const previous = globalThis.chrome;
  delete globalThis.chrome;
  try {
    const adapter = createStorage();
    await adapter.putBlob('wallpaper-old', new Blob(['a']));
    const keys = await adapter.listBlobs();
    assert.ok(keys.includes('wallpaper-old'), 'the stored key is listed');
    await adapter.deleteBlob('wallpaper-old');
    assert.equal((await adapter.listBlobs()).includes('wallpaper-old'), false, 'the deleted key is gone');
  } finally {
    globalThis.chrome = previous;
  }
});

test('N1: two boots over the same unreadable raw value keep one incident copy', async () => {
  const raw = { schemaVersion: 99, dials: [{ id: 'x', title: 'Broken' }] };
  await withExtensionStorage({ [STORAGE_KEY]: raw }, {}, async ({ values }) => {
    const firstBoot = createStorage();
    await preserveUnreadableDocument(firstBoot, structuredClone(values[STORAGE_KEY]), 'Unsupported schema version: 99');
    const afterFirst = Object.keys(values).filter((key) => key.startsWith(`${RECOVERY_KEY}.`));
    assert.equal(afterFirst.length, 1, 'the first boot keeps one copy');

    const secondBoot = createStorage();
    await preserveUnreadableDocument(secondBoot, structuredClone(values[STORAGE_KEY]), 'Unsupported schema version: 99');
    const afterSecond = Object.keys(values).filter((key) => key.startsWith(`${RECOVERY_KEY}.`));
    assert.equal(afterSecond.length, 1, 'the second boot over the same raw value adds no copy');

    const different = { schemaVersion: 99, dials: [{ id: 'y', title: 'Other' }] };
    await preserveUnreadableDocument(secondBoot, different, 'Unsupported schema version: 99');
    const afterDifferent = Object.keys(values).filter((key) => key.startsWith(`${RECOVERY_KEY}.`));
    assert.equal(afterDifferent.length, 2, 'a different raw value still gets its own copy');
  });
});

// ---------- N7: reclaim rules protect kept recovery copies ----------

test('N7: reclaim keeps wallpaper blobs referenced by the live document or a kept recovery copy', async () => {
  const { reclaimableWallpaperKeys, referencedWallpaperKeys } = await import('../.test-build/data/reclaim.js');
  const now = 1_000_000_000;
  const live = { settings: { wallpaper: { imageKey: 'wallpaper-100-live' } } };
  const kept = [
    { schemaVersion: 1, settings: { wallpaper: { imageKey: 'wallpaper-200-kept' } }, dials: [], folders: [] },
    { nonsense: true },
    null,
  ];
  const inUse = referencedWallpaperKeys(live, kept);
  assert.deepEqual([...inUse].sort(), ['wallpaper-100-live', 'wallpaper-200-kept'], 'kept copies count as references');
  const keys = ['wallpaper-100-live', 'wallpaper-200-kept', 'wallpaper-300-orphan', 'wallpaper-999999999-new', 'not-a-wallpaper'];
  const out = reclaimableWallpaperKeys(keys, inUse, now, 600_000);
  assert.deepEqual(out, ['wallpaper-300-orphan'], 'only an old, unreferenced wallpaper blob is reclaimed');
});

// ---------- N9: permission answers are read live ----------

test('N9: a revoked permission is seen on the next check, not cached for the page', async () => {
  const { hasPermission } = await import('../.test-build/platform/index.js');
  const g = globalThis;
  const hadChrome = 'chrome' in g;
  const savedChrome = g.chrome;
  let allowed = true;
  let calls = 0;
  try {
    g.chrome = {
      runtime: { id: 'x' },
      permissions: { contains: async () => { calls += 1; return allowed; } },
    };
    assert.equal(await hasPermission('bookmarks'), true);
    allowed = false;
    assert.equal(await hasPermission('bookmarks'), false, 'the revoked answer is read live');
    assert.equal(calls, 2, 'each check asks the browser');
  } finally {
    if (hadChrome) g.chrome = savedChrome; else delete g.chrome;
  }
});
