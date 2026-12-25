import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDefaultDoc } from '../.test-build/data/defaults.js';
import { addDial, addFolder, addNote, addTodo, deleteDial } from '../.test-build/data/ops.js';
import { deriveMasterKey } from '../.test-build/sync/crypto.js';
import { createEmptySyncState } from '../.test-build/sync/types.js';
import { inspectSyncFileText } from '../.test-build/sync/file-route.js';
import { createSyncCoordinator } from '../.test-build/sync/coordinator.js';
import { packSyncEnvelope } from '../.test-build/sync/engine.js';
import { sha256Hex } from '../.test-build/sync/payload.js';
import {
  clearRememberedSyncKey,
  loadRememberedSyncKey,
  persistSyncKeyPreference,
} from '../.test-build/sync/state.js';

const PASSPHRASE = 'file route test passphrase!';
let keyPromise = null;
const getKey = () => (keyPromise ??= deriveMasterKey(PASSPHRASE));

function makeMemHandle(initial = '', permission = 'granted') {
  let content = initial;
  let perm = permission;
  return {
    name: 'free-new-tab-sync.json',
    getContent: () => content,
    setContent: (next) => { content = next; },
    setPermission: (next) => { perm = next; },
    async queryPermission() { return perm; },
    async requestPermission() { return perm; },
    async getFile() {
      return new File([content], 'free-new-tab-sync.json', { type: 'application/json' });
    },
    async createWritable() {
      let buf = '';
      return {
        async write(data) { buf = String(data); },
        async close() { content = buf; },
        async abort() { buf = ''; },
      };
    },
  };
}

test('inspectSyncFileText catches partial writes and same-generation conflict copies', async () => {
  const empty = await inspectSyncFileText('   ', 0, null);
  assert.equal(empty.kind, 'empty');

  const partial = await inspectSyncFileText('{"kind":"sync-envelope","gen', 0, null);
  assert.equal(partial.kind, 'partial');

  const missingFields = await inspectSyncFileText('{"hello":"world"}', 0, null);
  assert.equal(missingFields.kind, 'partial');

  const key = await getKey();
  const doc = createDefaultDoc(false);
  addDial(doc, 'https://a.example/', 'A');
  const envA = await packSyncEnvelope(doc, createEmptySyncState(), key);
  const envB = await packSyncEnvelope(doc, createEmptySyncState(), key);
  const hashA = await sha256Hex(envA.envelopeText);

  const ok = await inspectSyncFileText(envA.envelopeText, 0, null);
  assert.equal(ok.kind, 'valid-envelope');
  assert.equal(ok.generation, 1);

  const diverged = await inspectSyncFileText(envB.envelopeText, 1, hashA);
  assert.equal(diverged.kind, 'valid-envelope');
  assert.equal(diverged.divergedSameGeneration, true);
});

test('sync coordinator handles initial write, permission loss reconnect state, partial refusal, merge and undo', async () => {
  const key = await getKey();
  let docA = createDefaultDoc(false);
  const dA = addDial(docA, 'https://alpha.example/', 'Alpha');
  let stateA = { ...createEmptySyncState(), fileEnabled: true };
  const handle = makeMemHandle('', 'granted');

  let undoSnapshot = null;
  const coordA = createSyncCoordinator({
    getDoc: () => docA,
    replaceDoc: async (next) => { docA = next; return true; },
    getHandle: async () => handle,
    loadState: async () => stateA,
    saveState: async (next) => { stateA = next; },
    getKeyMaterial: async () => key,
    onUndoAvailable: (prev) => { undoSnapshot = prev; },
  });

  // Initial sync writes encrypted envelope to empty file.
  const first = await coordA.runFileSync(key, 'file');
  assert.equal(first.ok, true);
  assert.equal(stateA.lastGeneration, 1);
  assert.ok(handle.getContent().includes('sync-envelope'));
  assert.equal(handle.getContent().includes('Alpha'), false, 'ciphertext hides dial titles');

  // Permission loss sets needsReconnect and never claims sync succeeded.
  handle.setPermission('prompt');
  const lost = await coordA.runFileSync(key, 'file');
  assert.equal(lost.ok, false);
  assert.equal(lost.code, 'permission');
  assert.equal(stateA.status.needsReconnect, true);
  handle.setPermission('granted');

  // Partial write in sync file is refused without modifying local doc or crashing.
  const savedGoodFile = handle.getContent();
  handle.setContent('{"kind":"sync-envelope","formatVersion":1,"gen');
  const partialRes = await coordA.runFileSync(key, 'file');
  assert.equal(partialRes.ok, false);
  assert.equal(partialRes.code, 'partial');
  assert.equal(docA.dials.length, 1);
  handle.setContent(savedGoodFile);

  // Simulate another browser adding a dial into the same sync file (starting fresh without Alpha).
  let docB = createDefaultDoc(false);
  const dB = addDial(docB, 'https://beta.example/', 'Beta');
  let stateB = { ...createEmptySyncState(), fileEnabled: true };
  const coordB = createSyncCoordinator({
    getDoc: () => docB,
    replaceDoc: async (next) => { docB = next; return true; },
    getHandle: async () => handle,
    loadState: async () => stateB,
    saveState: async (next) => { stateB = next; },
    getKeyMaterial: async () => key,
  });
  // Device B merges Alpha from file, keeps Beta, and writes gen 2 with Alpha + Beta.
  const syncB = await coordB.runFileSync(key, 'file');
  assert.equal(syncB.ok, true);
  assert.equal(syncB.report.added, 1, 'Device B actually merged Alpha from Device A');
  assert.ok(docB.dials.some((d) => d.id === dA.id));
  assert.ok(docB.dials.some((d) => d.id === dB.id));

  // Device A syncs again: receives Beta and triggers undo toast callback with pre-merge doc.
  const syncA2 = await coordA.runFileSync(key, 'file');
  assert.equal(syncA2.ok, true);
  assert.equal(syncA2.changed, true);
  assert.ok(docA.dials.some((d) => d.id === dB.id), 'Beta merged onto device A');
  assert.ok(undoSnapshot, 'undo snapshot captured');
  assert.equal(undoSnapshot.dials.some((d) => d.id === dB.id), false, 'undo snapshot is pre-merge');
  assert.equal(stateA.status.needsReconnect, false);
  assert.equal(stateA.status.route, 'file');
  assert.ok(stateA.status.lastSyncedAt);
});

test('manual export and import flow (Firefox path) uses same merge engine', async () => {
  const key = await getKey();
  let docSource = createDefaultDoc(false);
  addDial(docSource, 'https://ff-source.example/', 'FFSource');
  let stateSource = createEmptySyncState();
  const coordSource = createSyncCoordinator({
    getDoc: () => docSource,
    replaceDoc: async (next) => { docSource = next; return true; },
    loadState: async () => stateSource,
    saveState: async (next) => { stateSource = next; },
    getKeyMaterial: async () => key,
  });
  const exp = await coordSource.exportManualEnvelope(key);
  assert.equal(exp.ok, true);
  assert.ok(exp.envelopeText);

  let docTarget = createDefaultDoc(false);
  addDial(docTarget, 'https://ff-target.example/', 'FFTarget');
  let stateTarget = createEmptySyncState();
  const coordTarget = createSyncCoordinator({
    getDoc: () => docTarget,
    replaceDoc: async (next) => { docTarget = next; return true; },
    loadState: async () => stateTarget,
    saveState: async (next) => { stateTarget = next; },
    getKeyMaterial: async () => key,
  });
  const imp = await coordTarget.importManualEnvelope(exp.envelopeText, key);
  assert.equal(imp.ok, true);
  assert.equal(imp.changed, true);
  assert.equal(stateTarget.status.route, 'manual');
  assert.equal(docTarget.dials.length, 2);
});

test('remembered key stores derived material only and clears cleanly', async () => {
  const key = await getKey();
  await persistSyncKeyPreference(key, true);
  const loaded = await loadRememberedSyncKey();
  assert.deepEqual(loaded, key);
  assert.equal('passphrase' in loaded, false);
  await clearRememberedSyncKey();
  const after = await loadRememberedSyncKey();
  assert.equal(after, null);
});

test('F-04 and F-14: no-op sync skips write/generation bump, and concurrent offline edits at same generation merge cleanly', async () => {
  const key = await getKey();
  let docA = createDefaultDoc(false);
  addDial(docA, 'https://shared.example/', 'Shared');
  let stateA = { ...createEmptySyncState(), fileEnabled: true };
  let writes = 0;
  let content = '';
  const handle = {
    name: 'sync.json',
    async queryPermission() { return 'granted'; },
    async requestPermission() { return 'granted'; },
    async getFile() { return new File([content], 'sync.json', { type: 'application/json' }); },
    async createWritable() {
      let buf = '';
      return {
        async write(data) { buf = String(data); },
        async close() { writes += 1; content = buf; },
      };
    },
  };

  const coordA = createSyncCoordinator({
    getDoc: () => docA,
    replaceDoc: async (next) => { docA = next; return true; },
    getHandle: async () => handle,
    loadState: async () => stateA,
    saveState: async (next) => { stateA = next; },
    getKeyMaterial: async () => key,
  });

  // Initial sync writes gen 1.
  const s1 = await coordA.runFileSync(key, 'file');
  assert.equal(s1.ok, true);
  assert.equal(writes, 1);
  assert.equal(stateA.lastGeneration, 1);

  // F-14: immediate second sync with no changes writes nothing and does not bump generation.
  const s2 = await coordA.runFileSync(key, 'file');
  assert.equal(s2.ok, true);
  assert.equal(s2.changed, false);
  assert.equal(writes, 1, 'no-op sync performed zero writes');
  assert.equal(stateA.lastGeneration, 1, 'no-op sync did not bump generation');

  // F-04: real same-generation divergence (Device A already wrote gen 2; cloud keeps Device B gen 2).
  let docB = structuredClone(docA);
  let stateB = structuredClone(stateA);
  addDial(docA, 'https://offline-a.example/', 'OfflineA');
  addDial(docB, 'https://offline-b.example/', 'OfflineB');
  const s2a = await coordA.runFileSync(key, 'file');
  assert.equal(s2a.ok, true);
  assert.equal(stateA.lastGeneration, 2);
  const packedB = await packSyncEnvelope(docB, stateB, key);
  content = packedB.envelopeText; // Device B landed gen 2 in the shared folder, overwriting A's gen 2.
  assert.equal(packedB.generation, 2);

  // Device A syncs local OfflineA (at gen 2) against remote gen 2 OfflineB: must merge and write gen 3 (no silent delete, no deadlock).
  const s3 = await coordA.runFileSync(key, 'file');
  assert.equal(s3.ok, true);
  assert.equal(s3.changed, true);
  assert.ok(docA.dials.some((d) => d.title === 'OfflineA'), 'kept local offline dial');
  assert.ok(docA.dials.some((d) => d.title === 'OfflineB'), 'merged remote offline dial');
  assert.equal(stateA.lastGeneration, 3, 'advanced cleanly to generation 3');
});

test('N3 (P4): forgetting or rotating key in storage stops another tab from syncing with stale key', async () => {
  const { resetInMemorySessionKey } = await import('../.test-build/sync/state.js');
  const prevChrome = Object.getOwnPropertyDescriptor(globalThis, 'chrome');
  const localStore = {};
  const sessionStore = {};
  const listeners = new Set();
  const fire = (changes, area) => {
    for (const fn of listeners) fn(changes, area);
  };
  globalThis.chrome = {
    storage: {
      onChanged: {
        addListener: (fn) => listeners.add(fn),
        removeListener: (fn) => listeners.delete(fn),
      },
      local: {
        get: async (k) => {
          if (Array.isArray(k)) {
            const out = {};
            for (const key of k) if (key in localStore) out[key] = structuredClone(localStore[key]);
            return out;
          }
          return typeof k === 'string' && k in localStore ? { [k]: structuredClone(localStore[k]) } : {};
        },
        set: async (obj) => {
          const changes = {};
          for (const [k, v] of Object.entries(obj)) {
            changes[k] = { oldValue: localStore[k], newValue: structuredClone(v) };
            localStore[k] = structuredClone(v);
          }
          fire(changes, 'local');
        },
        remove: async (k) => {
          const old = localStore[k];
          delete localStore[k];
          fire({ [k]: { oldValue: old } }, 'local');
        },
      },
      session: {
        get: async (k) => (typeof k === 'string' && k in sessionStore ? { [k]: structuredClone(sessionStore[k]) } : {}),
        set: async (obj) => {
          const changes = {};
          for (const [k, v] of Object.entries(obj)) {
            changes[k] = { oldValue: sessionStore[k], newValue: structuredClone(v) };
            sessionStore[k] = structuredClone(v);
          }
          fire(changes, 'session');
        },
        remove: async (k) => {
          const old = sessionStore[k];
          delete sessionStore[k];
          fire({ [k]: { oldValue: old } }, 'session');
        },
      },
    },
  };

  try {
    const key1 = await deriveMasterKey('first tab passphrase key!');
    const key2 = await deriveMasterKey('second rotated passphrase!');
    let doc = createDefaultDoc(false);
    addDial(doc, 'https://one.example/', 'One');
    let state = { ...createEmptySyncState(), fileEnabled: true };
    let writes = 0;
    let content = '';
    const handle = {
      name: 'sync.json',
      async queryPermission() { return 'granted'; },
      async requestPermission() { return 'granted'; },
      async getFile() { return new File([content], 'sync.json', { type: 'application/json' }); },
      async createWritable() {
        let buf = '';
        return {
          async write(data) { buf = String(data); },
          async close() { writes += 1; content = buf; },
        };
      },
    };
    const coord = createSyncCoordinator({
      getDoc: () => doc,
      replaceDoc: async (next) => { doc = next; return true; },
      getHandle: async () => handle,
      loadState: async () => state,
      saveState: async (next) => { state = next; },
    });

    await persistSyncKeyPreference(key1, false);
    const initial = await coord.runFileSync(undefined, 'file');
    assert.equal(initial.ok, true);
    assert.equal(writes, 1);

    // Tab 1 forgets key (clearing storage.session and storage.local).
    await clearRememberedSyncKey();
    const afterForget = await coord.runFileSync(undefined, 'file');
    assert.equal(afterForget.ok, false);
    assert.equal(afterForget.code, 'no-key');
    assert.equal(writes, 1, 'forgotten key prevents any write');

    // Tab 2 still passes a stale key override whose vaultSalt mismatches the envelope.
    const packedWithKey2 = await packSyncEnvelope(doc, state, key2);
    content = packedWithKey2.envelopeText;
    const mismatch = await coord.runFileSync(key1, 'file');
    assert.equal(mismatch.ok, false);
    assert.equal(mismatch.code, 'wrong-passphrase');
    assert.equal(writes, 1, 'mismatched vaultSalt refuses write');
  } finally {
    resetInMemorySessionKey();
    if (prevChrome) Object.defineProperty(globalThis, 'chrome', prevChrome);
    else delete globalThis.chrome;
  }
});

test('N7 (P8): Firefox manual export reconciles orderKeys and manual export/import share the running mutex', async () => {
  const { reorderRootDial } = await import('../.test-build/data/ops.js');
  const key = await getKey();
  let docA = createDefaultDoc(false);
  docA.dials = [];
  const a = addDial(docA, 'https://a.example/', 'A');
  const b = addDial(docA, 'https://b.example/', 'B');
  const c = addDial(docA, 'https://c.example/', 'C');
  let stateA = createEmptySyncState();
  const coordA = createSyncCoordinator({
    getDoc: () => docA,
    replaceDoc: async (next) => { docA = next; return true; },
    loadState: async () => stateA,
    saveState: async (next) => { stateA = next; },
    getKeyMaterial: async () => key,
  });

  // First export seeds base.orderKeys as [a, b, c].
  const e1 = await coordA.exportManualEnvelope(key);
  assert.equal(e1.ok, true);

  // Reorder C to the front locally, then export again (numeric index, plus check index 1).
  reorderRootDial(docA, c.id, 1);
  assert.deepEqual(
    docA.dials.slice().sort((x, y) => x.position - y.position).map((d) => d.id),
    [a.id, c.id, b.id],
    'reorderRootDial honours non-zero numeric index',
  );
  reorderRootDial(docA, c.id, 0);
  const e2 = await coordA.exportManualEnvelope(key);
  assert.equal(e2.ok, true);

  // Import onto a second Firefox profile starting from e1.
  let docB = createDefaultDoc(false);
  docB.dials = [];
  let stateB = createEmptySyncState();
  const coordB = createSyncCoordinator({
    getDoc: () => docB,
    replaceDoc: async (next) => { docB = next; return true; },
    loadState: async () => stateB,
    saveState: async (next) => { stateB = next; },
    getKeyMaterial: async () => key,
  });
  const imp1 = await coordB.importManualEnvelope(e1.envelopeText, key);
  assert.equal(imp1.ok, true);
  const imp2 = await coordB.importManualEnvelope(e2.envelopeText, key);
  assert.equal(imp2.ok, true);
  const ordered = docB.dials.sort((x, y) => x.position - y.position).map((d) => d.id);
  assert.deepEqual(ordered, [c.id, a.id, b.id], 'manual export carried reordered orderKeys');

  // Mutex check: while a file sync is held open, manual export/import return busy.
  let release;
  const slowHandle = {
    name: 'sync.json',
    async queryPermission() { return 'granted'; },
    async requestPermission() { return 'granted'; },
    async getFile() {
      await new Promise((r) => { release = r; });
      return new File([''], 'sync.json', { type: 'application/json' });
    },
    async createWritable() { return { async write() {}, async close() {} }; },
  };
  let docM = createDefaultDoc(false);
  let stateM = { ...createEmptySyncState(), fileEnabled: true };
  const coordM = createSyncCoordinator({
    getDoc: () => docM,
    replaceDoc: async (next) => { docM = next; return true; },
    getHandle: async () => slowHandle,
    loadState: async () => stateM,
    saveState: async (next) => { stateM = next; },
    getKeyMaterial: async () => key,
  });
  const runningPromise = coordM.runFileSync(key, 'file');
  while (!release) await new Promise((r) => setTimeout(r, 10));
  const busyExp = await coordM.exportManualEnvelope(key);
  const busyImp = await coordM.importManualEnvelope(e2.envelopeText, key);
  assert.equal(busyExp.ok, false);
  assert.match(busyExp.message, /already running/i);
  assert.equal(busyImp.ok, false);
  assert.match(busyImp.message, /already running/i);
  release();
  await runningPromise;
});

test('C-01: Firefox manual import does not poison ancestor base with unexported local entities', async () => {
  const key = await getKey();

  const makeEdgeSetup = () => {
    let doc = createDefaultDoc(false);
    doc.dials = [];
    const e1 = addDial(doc, 'https://edge1.example/', 'Edge1');
    let state = createEmptySyncState();
    const coord = createSyncCoordinator({
      getDoc: () => doc,
      replaceDoc: async (next) => { doc = next; return true; },
      loadState: async () => state,
      saveState: async (next) => { state = next; },
      getKeyMaterial: async () => key,
    });
    return { getDoc: () => doc, e1, coord };
  };

  const makeFirefoxSetup = () => {
    let doc = createDefaultDoc(false);
    doc.dials = [];
    const ffDial = addDial(doc, 'https://ff-only.example/', 'FFOnly');
    const ffFolder = addFolder(doc, 'FFFolder');
    const ffChild = addDial(doc, 'https://ff-child.example/', 'FFChild');
    ffChild.folderId = ffFolder.id;
    ffChild.position = 0;
    const ffTodo = addTodo(doc, 'FF todo');
    const ffNote = addNote(doc, 'FF note', 'Local note body');
    doc.weatherCities = [{ id: 'city-ff', name: 'Cairo', lat: 30.04, lon: 31.24 }];
    let state = createEmptySyncState();
    const coord = createSyncCoordinator({
      getDoc: () => doc,
      replaceDoc: async (next) => { doc = next; return true; },
      loadState: async () => state,
      saveState: async (next) => { state = next; },
      getKeyMaterial: async () => key,
    });
    return {
      getDoc: () => doc,
      ids: { ffDial: ffDial.id, ffFolder: ffFolder.id, ffChild: ffChild.id, ffTodo: ffTodo.id, ffNote: ffNote.id, city: 'city-ff' },
      coord,
    };
  };

  const assertFirefoxIntact = (doc, ids, label) => {
    assert.ok(doc.dials.some((d) => d.id === ids.ffDial), `${label}: ffDial survived`);
    assert.ok(doc.folders.some((f) => f.id === ids.ffFolder), `${label}: ffFolder survived`);
    assert.ok(doc.dials.some((d) => d.id === ids.ffChild && d.folderId === ids.ffFolder), `${label}: ffChild survived in folder`);
    assert.ok(doc.todos.some((t) => t.id === ids.ffTodo), `${label}: ffTodo survived`);
    assert.ok(doc.notes.some((n) => n.id === ids.ffNote), `${label}: ffNote survived`);
    assert.ok(doc.weatherCities.some((c) => c.id === ids.city), `${label}: ffCity survived`);
    assert.ok(doc.dials.some((d) => d.title === 'Edge1'), `${label}: Edge1 arrived`);
    assert.ok(doc.dials.some((d) => d.title === 'Edge2'), `${label}: Edge2 arrived`);
    assert.equal(doc.tombstones.length, 0, `${label}: zero false tombstones`);
  };

  // Sequence 1A: without Export after first import.
  const edgeA = makeEdgeSetup();
  const ffA = makeFirefoxSetup();
  const gen1A = await edgeA.coord.exportManualEnvelope(key);
  assert.equal(gen1A.ok, true);
  addDial(edgeA.getDoc(), 'https://edge2.example/', 'Edge2');
  const gen2A = await edgeA.coord.exportManualEnvelope(key);
  assert.equal(gen2A.ok, true);

  const imp1A = await ffA.coord.importManualEnvelope(gen1A.envelopeText, key);
  assert.equal(imp1A.ok, true);
  const imp2A = await ffA.coord.importManualEnvelope(gen2A.envelopeText, key);
  assert.equal(imp2A.ok, true);
  assert.equal(imp2A.report.deleted, 0, '1A: zero false deletions');
  assertFirefoxIntact(ffA.getDoc(), ffA.ids, '1A');

  // Sequence 1B: with Export after first import (Edge does not see Firefox's export).
  const edgeB = makeEdgeSetup();
  const ffB = makeFirefoxSetup();
  const gen1B = await edgeB.coord.exportManualEnvelope(key);
  assert.equal(gen1B.ok, true);
  addDial(edgeB.getDoc(), 'https://edge2.example/', 'Edge2');
  const gen2B = await edgeB.coord.exportManualEnvelope(key);
  assert.equal(gen2B.ok, true);

  assert.equal((await ffB.coord.importManualEnvelope(gen1B.envelopeText, key)).ok, true);
  assert.equal((await ffB.coord.exportManualEnvelope(key)).ok, true);
  const imp2B = await ffB.coord.importManualEnvelope(gen2B.envelopeText, key);
  assert.equal(imp2B.ok, true);
  assert.equal(imp2B.report.deleted, 0, '1B: zero false deletions');
  assertFirefoxIntact(ffB.getDoc(), ffB.ids, '1B');

  // Control: real remote deletion of an item that WAS in Gen 1 still propagates.
  const edgeC = makeEdgeSetup();
  const ffC = makeFirefoxSetup();
  const gen1C = await edgeC.coord.exportManualEnvelope(key);
  assert.equal(gen1C.ok, true);
  assert.equal((await ffC.coord.importManualEnvelope(gen1C.envelopeText, key)).ok, true);
  deleteDial(edgeC.getDoc(), edgeC.e1.id);
  const gen2C = await edgeC.coord.exportManualEnvelope(key);
  assert.equal(gen2C.ok, true);
  const imp2C = await ffC.coord.importManualEnvelope(gen2C.envelopeText, key);
  assert.equal(imp2C.ok, true);
  assert.equal(ffC.getDoc().dials.some((d) => d.id === edgeC.e1.id), false, 'control: genuine remote delete propagated');
  assert.ok(ffC.getDoc().dials.some((d) => d.id === ffC.ids.ffDial), 'control: ffDial still survives');
});

test('C-04: failed outbound file write leaves local doc, state.base and pendingUndo untouched with zero undo callbacks', async () => {
  const key = await getKey();
  const baseDoc = createDefaultDoc(false);
  baseDoc.dials = [];
  addDial(baseDoc, 'https://base.example/', 'Base');

  const remoteDoc = structuredClone(baseDoc);
  addDial(remoteDoc, 'https://remote.example/', 'RemoteNew');
  const remotePacked = await packSyncEnvelope(remoteDoc, createEmptySyncState(), key);

  let doc = structuredClone(baseDoc);
  addDial(doc, 'https://local.example/', 'LocalNew');
  const preSyncDoc = structuredClone(doc);

  let state = { ...createEmptySyncState(), fileEnabled: true, primaryRoute: 'file' };
  let replaceCalls = 0;
  let undoCalls = 0;
  const failingHandle = {
    name: 'free-new-tab-sync.json',
    async queryPermission() { return 'granted'; },
    async requestPermission() { return 'granted'; },
    async getFile() { return new File([remotePacked.envelopeText], 'free-new-tab-sync.json', { type: 'application/json' }); },
    async createWritable() { throw new Error('Disk full'); },
  };
  const coord = createSyncCoordinator({
    getDoc: () => doc,
    replaceDoc: async (next) => { replaceCalls += 1; doc = next; return true; },
    onUndoAvailable: () => { undoCalls += 1; },
    getHandle: async () => failingHandle,
    loadState: async () => state,
    saveState: async (next) => { state = next; },
    getKeyMaterial: async () => key,
  });

  const res = await coord.runFileSync(key, 'file');
  assert.equal(res.ok, false);
  assert.equal(replaceCalls, 0, 'replaceDoc must not run when file write fails');
  assert.equal(undoCalls, 0, 'onUndoAvailable must not fire when file write fails');
  assert.equal(coord.canUndo(), false, 'pendingUndo must stay empty on failed file write');
  assert.deepEqual(doc.dials, preSyncDoc.dials, 'local doc dials remain untouched');
  assert.equal(state.base, null, 'state.base remains unchanged');
});
