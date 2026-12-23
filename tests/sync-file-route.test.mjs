import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDefaultDoc } from '../.test-build/data/defaults.js';
import { addDial } from '../.test-build/data/ops.js';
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

  // F-04: simulate concurrent offline edits from gen 1 -> both write gen 2 envelopes.
  let docB = structuredClone(docA);
  let stateB = structuredClone(stateA);
  addDial(docA, 'https://offline-a.example/', 'OfflineA');
  addDial(docB, 'https://offline-b.example/', 'OfflineB');
  const packedB = await packSyncEnvelope(docB, stateB, key);
  content = packedB.envelopeText; // Device B landed gen 2 in the shared folder first.
  assert.equal(packedB.generation, 2);

  // Device A syncs local OfflineA against remote gen 2 OfflineB: must merge and write gen 3 (no conflict-copy deadlock).
  const s3 = await coordA.runFileSync(key, 'file');
  assert.equal(s3.ok, true);
  assert.equal(s3.changed, true);
  assert.ok(docA.dials.some((d) => d.title === 'OfflineA'), 'kept local offline dial');
  assert.ok(docA.dials.some((d) => d.title === 'OfflineB'), 'merged remote offline dial');
  assert.equal(stateA.lastGeneration, 3, 'advanced cleanly to generation 3');
});
