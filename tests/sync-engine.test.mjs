import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDefaultDoc } from '../.test-build/data/defaults.js';
import { addDial, deleteDial, deleteNote, addNote, reorderRootDial } from '../.test-build/data/ops.js';
import {
  buildRecoveryNoteText,
  checkPassphraseStrength,
  decryptSyncEnvelope,
  deriveMasterKey,
  encryptSyncPayload,
} from '../.test-build/sync/crypto.js';
import {
  buildSyncPayload,
  canonicalStringify,
  ensureOrderKeys,
  hydrateAndValidateSyncPayload,
  midpointOrderKey,
} from '../.test-build/sync/payload.js';
import { computeBaseSnapshot, mergeDocuments } from '../.test-build/sync/merge.js';
import { applyRemoteEnvelope, packSyncEnvelope } from '../.test-build/sync/engine.js';
import {
  SYNC_MAX_ENVELOPE_BYTES,
  SYNC_PBKDF2_ITERATIONS,
  createEmptySyncState,
} from '../.test-build/sync/types.js';

const PASSPHRASE = 'correct horse battery staple!';
let cachedKeyPromise = null;
function getKeyMaterial() {
  if (!cachedKeyPromise) cachedKeyPromise = deriveMasterKey(PASSPHRASE);
  return cachedKeyPromise;
}

test('encrypted envelope uses PBKDF2 >= 600,000, random salt/IV, AAD version+generation, and rejects tampering/wrong passphrase', async () => {
  const keyMaterial = await getKeyMaterial();
  assert.ok(keyMaterial.iterations >= 600_000);
  assert.equal(SYNC_PBKDF2_ITERATIONS, 600_000);

  await assert.rejects(() => deriveMasterKey(PASSPHRASE, undefined, 100_000), /at least 600000/);

  const env1 = await encryptSyncPayload('{"ok":1}', keyMaterial, { generation: 1, deviceId: 'dev-a' });
  const env2 = await encryptSyncPayload('{"ok":1}', keyMaterial, { generation: 1, deviceId: 'dev-a' });
  assert.notEqual(env1.salt, env2.salt, 'fresh random salt per envelope');
  assert.notEqual(env1.iv, env2.iv, 'fresh random IV per envelope');
  assert.equal(env1.cipher, 'AES-256-GCM');
  assert.equal(env1.kdf.iterations, 600_000);

  // Decrypt with derived key material succeeds.
  const ok = await decryptSyncEnvelope(JSON.stringify(env1), { keyMaterial });
  assert.equal(ok.ok, true);
  assert.equal(ok.plaintext, '{"ok":1}');

  // Wrong passphrase fails.
  const wrong = await decryptSyncEnvelope(JSON.stringify(env1), { passphrase: 'wrong passphrase totally!' });
  assert.equal(wrong.ok, false);
  assert.equal(wrong.code, 'wrong-passphrase');

  // Tampering with generation breaks AAD verification.
  const tamperedGen = { ...env1, generation: 2 };
  const badAad = await decryptSyncEnvelope(JSON.stringify(tamperedGen), { keyMaterial });
  assert.equal(badAad.ok, false);

  // Tampering with ciphertext fails GCM auth tag.
  const tamperedCt = { ...env1, ciphertext: `${env1.ciphertext.slice(0, -4)}AAAA` };
  const badCt = await decryptSyncEnvelope(JSON.stringify(tamperedCt), { keyMaterial });
  assert.equal(badCt.ok, false);

  // Oversized envelope rejected before parsing.
  const oversized = 'x'.repeat(SYNC_MAX_ENVELOPE_BYTES + 16);
  const bigRes = await decryptSyncEnvelope(oversized, { keyMaterial });
  assert.equal(bigRes.ok, false);
  assert.equal(bigRes.code, 'oversized');

  // Partial/truncated JSON rejected cleanly.
  const partial = await decryptSyncEnvelope('{"kind":"sync-envelope","gen', { keyMaterial });
  assert.equal(partial.ok, false);
  assert.equal(partial.code, 'malformed');
});

test('passphrase strength and recovery note omit passphrase unless explicitly ticked', () => {
  assert.equal(checkPassphraseStrength('short').ok, false);
  assert.equal(checkPassphraseStrength('long enough passphrase').ok, true);
  assert.equal(checkPassphraseStrength('Correct!Horse#99Battery').level, 'strong');

  const without = buildRecoveryNoteText({ includePassphrase: false, passphrase: PASSPHRASE });
  assert.equal(without.includes(PASSPHRASE), false, 'recovery note omits passphrase by default');
  assert.match(without, /cannot recover it/i);

  const withPass = buildRecoveryNoteText({ includePassphrase: true, passphrase: PASSPHRASE });
  assert.equal(withPass.includes(PASSPHRASE), true, 'includes passphrase only when explicitly opted in');
});

test('sync payload strips icons to content-hash map, excludes wallpapers, and validates inbound payloads strictly', async () => {
  const doc = createDefaultDoc(false);
  const icon = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const d = addDial(doc, 'https://example.com/', 'Example');
  d.iconType = 'upload';
  d.iconData = icon;
  doc.settings.wallpaper.mode = 'image';
  doc.settings.wallpaper.imageKey = 'wallpaper-local-123';
  doc.settings.wallpaper.storedKeys = ['wallpaper-local-123'];

  const payload = await buildSyncPayload(doc);
  assert.equal(payload.doc.dials[0].iconData, undefined, 'raw iconData stripped from dial');
  assert.ok(payload.doc.dials[0].iconHash, 'content hash attached');
  assert.equal(payload.icons[payload.doc.dials[0].iconHash], icon, 'icon stored in hash map');
  assert.equal(payload.doc.settings.wallpaper.imageKey, null, 'wallpaper blob excluded');
  assert.deepEqual(payload.doc.settings.wallpaper.storedKeys, [], 'storedKeys excluded');
  assert.equal(payload.doc.settings.wallpaper.mode, 'preset', 'image mode downgraded to preset in payload');

  const hydrated = await hydrateAndValidateSyncPayload(payload);
  assert.equal(hydrated.ok, true);
  assert.equal(hydrated.doc.dials[0].iconData, icon, 'icon rehydrated by verified hash');

  // Corrupt icon hash is dropped safely rather than accepted.
  const badIconPayload = structuredClone(payload);
  badIconPayload.icons[badIconPayload.doc.dials[0].iconHash] = 'data:image/png;base64,TAMPERED';
  const hydratedBadIcon = await hydrateAndValidateSyncPayload(badIconPayload);
  assert.equal(hydratedBadIcon.ok, true);
  assert.equal(hydratedBadIcon.doc.dials[0].iconData, undefined, 'mismatched hash icon dropped');

  // Invalid inbound payload changes nothing and reports error.
  const invalid = await hydrateAndValidateSyncPayload({ formatVersion: 1, doc: { schemaVersion: 99, dials: [], folders: [] } });
  assert.equal(invalid.ok, false);
});

test('merge matrix: add, edit, delete, delete vs edit, edit vs edit, reorder, tombstone resurrection, local wallpaper kept', async () => {
  const baseDoc = createDefaultDoc(false);
  const dKeep = addDial(baseDoc, 'https://keep.example/', 'Keep');
  const dEditOne = addDial(baseDoc, 'https://editone.example/', 'Original');
  const dDelRemote = addDial(baseDoc, 'https://delremote.example/', 'DeleteMe');
  const dDelVsEditWin = addDial(baseDoc, 'https://dve-win.example/', 'OldTitle');
  const dDelVsEditLose = addDial(baseDoc, 'https://dve-lose.example/', 'EditWins');
  const dConflictRemote = addDial(baseDoc, 'https://conf-r.example/', 'ConfR');
  const dConflictLocal = addDial(baseDoc, 'https://conf-l.example/', 'ConfL');
  const dResurrect = addDial(baseDoc, 'https://resurrect.example/', 'Tombstoned');
  for (const d of baseDoc.dials) {
    d.createdAt = 1000;
    d.updatedAt = 1000;
  }
  baseDoc.settings.wallpaper.mode = 'image';
  baseDoc.settings.wallpaper.imageKey = 'local-wp-1';
  baseDoc.settings.wallpaper.storedKeys = ['local-wp-1'];

  const baseOrderKeys = ensureOrderKeys(baseDoc);
  const baseSnap = await computeBaseSnapshot(baseDoc, 1, baseOrderKeys);

  // Clone local & remote from base.
  const local = structuredClone(baseDoc);
  const remote = structuredClone(baseDoc);
  const localKeys = structuredClone(baseOrderKeys);
  const remoteKeys = structuredClone(baseOrderKeys);

  // 1. Add on remote
  const dAdded = addDial(remote, 'https://added.example/', 'AddedRemote');
  dAdded.updatedAt = 2000;

  // 2. Edit on remote only
  remote.dials.find((d) => d.id === dEditOne.id).title = 'EditedRemote';
  remote.dials.find((d) => d.id === dEditOne.id).updatedAt = 2000;

  // 3. Delete on remote
  deleteDial(remote, dDelRemote.id, 2000);

  // 4a. Delete vs edit: newer tombstone wins (remote deleted at 3000, local edited at 2000)
  local.dials.find((d) => d.id === dDelVsEditWin.id).title = 'StaleLocalEdit';
  local.dials.find((d) => d.id === dDelVsEditWin.id).updatedAt = 2000;
  deleteDial(remote, dDelVsEditWin.id, 3000);

  // 4b. Delete vs edit: newer edit wins (local edited at 4000, remote deleted at 2500)
  local.dials.find((d) => d.id === dDelVsEditLose.id).title = 'NewerLocalEdit';
  local.dials.find((d) => d.id === dDelVsEditLose.id).updatedAt = 4000;
  deleteDial(remote, dDelVsEditLose.id, 2500);

  // 5a. Edit vs edit: newer remote wins, loser logged in conflicts
  local.dials.find((d) => d.id === dConflictRemote.id).title = 'LocalOlder';
  local.dials.find((d) => d.id === dConflictRemote.id).updatedAt = 2000;
  remote.dials.find((d) => d.id === dConflictRemote.id).title = 'RemoteNewer';
  remote.dials.find((d) => d.id === dConflictRemote.id).updatedAt = 5000;

  // 5b. Edit vs edit: newer local wins, loser logged in conflicts
  local.dials.find((d) => d.id === dConflictLocal.id).title = 'LocalNewer';
  local.dials.find((d) => d.id === dConflictLocal.id).updatedAt = 6000;
  remote.dials.find((d) => d.id === dConflictLocal.id).title = 'RemoteOlder';
  remote.dials.find((d) => d.id === dConflictLocal.id).updatedAt = 2000;

  // 6. Tombstone resurrection attempt: local deleted at 5000, remote still has old entity at 1000
  deleteDial(local, dResurrect.id, 5000);
  remote.dials.find((d) => d.id === dResurrect.id).updatedAt = 1000;

  // 7. Reorder both sides via orderKeys: remote moves dEditOne before dKeep; local moves dConflictLocal after dDelVsEditLose.
  const beforeKeep = midpointOrderKey('', remoteKeys.dials[dKeep.id]);
  assert.ok(beforeKeep < remoteKeys.dials[dKeep.id], 'midpointOrderKey before first key sorts strictly before');
  const betweenBeforeAndKeep = midpointOrderKey(beforeKeep, remoteKeys.dials[dKeep.id]);
  assert.ok(beforeKeep < betweenBeforeAndKeep && betweenBeforeAndKeep < remoteKeys.dials[dKeep.id], 'nested midpoint stays strictly between');
  remoteKeys.dials[dEditOne.id] = beforeKeep;
  const afterEditLose = midpointOrderKey(localKeys.dials[dDelVsEditLose.id], localKeys.dials[dConflictRemote.id]);
  localKeys.dials[dConflictLocal.id] = afterEditLose;

  // Note deleted locally vs kept remotely
  const note = addNote(baseDoc);
  note.updatedAt = 1000;
  const noteClone = structuredClone(note);
  remote.notes.push(noteClone);
  local.notes.push(structuredClone(note));
  deleteNote(local, note.id, 5000);

  // Remote wallpaper is preset, local is custom image -> local image must survive!
  remote.settings.wallpaper.mode = 'preset';
  remote.settings.wallpaper.imageKey = null;

  const result = await mergeDocuments(local, remote, baseSnap, {
    localOrderKeys: localKeys,
    remoteOrderKeys: remoteKeys,
    now: 7000,
  });

  const byId = new Map(result.doc.dials.map((d) => [d.id, d]));
  assert.ok(byId.has(dAdded.id), 'added dial merged in');
  assert.equal(byId.get(dEditOne.id).title, 'EditedRemote', 'remote edit applied');
  assert.equal(byId.has(dDelRemote.id), false, 'remote delete applied');
  assert.equal(byId.has(dDelVsEditWin.id), false, 'newer tombstone beats older edit');
  assert.equal(byId.get(dDelVsEditLose.id).title, 'NewerLocalEdit', 'newer edit beats older tombstone');
  assert.equal(byId.get(dConflictRemote.id).title, 'RemoteNewer', 'edit vs edit newer remote wins');
  assert.equal(byId.get(dConflictLocal.id).title, 'LocalNewer', 'edit vs edit newer local wins');
  assert.equal(byId.has(dResurrect.id), false, 'tombstone blocks resurrection of older remote copy');
  assert.equal(result.doc.notes.length, 0, 'local newer note tombstone blocks remote copy');

  // Order key check: both remote reorder and local reorder survived merge.
  const orderedIds = result.doc.dials.sort((a, b) => a.position - b.position).map((d) => d.id);
  assert.ok(orderedIds.indexOf(dEditOne.id) < orderedIds.indexOf(dKeep.id), 'remote order key moved dEditOne ahead of dKeep');
  assert.ok(orderedIds.indexOf(dDelVsEditLose.id) < orderedIds.indexOf(dConflictLocal.id), 'local order key moved dConflictLocal after dDelVsEditLose');

  // Conflict report counts
  assert.equal(result.report.conflictsKeptRemote, 1);
  assert.equal(result.report.conflictsKeptLocal, 1);
  assert.equal(result.report.conflicts.length, 2);

  // Local wallpaper survives sync merge
  assert.equal(result.doc.settings.wallpaper.mode, 'image');
  assert.equal(result.doc.settings.wallpaper.imageKey, 'local-wp-1');
  assert.deepEqual(result.doc.settings.wallpaper.storedKeys, ['local-wp-1']);

  // Merge produced real changes relative to pre-merge local dials (coordinator undo is tested below).
  assert.equal(result.changed, true);
  assert.notEqual(canonicalStringify(local.dials), canonicalStringify(result.doc.dials));
});

test('applyRemoteEnvelope rejects replayed older generation envelope', async () => {
  const keyMaterial = await getKeyMaterial();
  const doc = createDefaultDoc(false);
  addDial(doc, 'https://a.example/', 'A');

  const stateGen1 = createEmptySyncState();
  const packedOld = await packSyncEnvelope(doc, stateGen1, keyMaterial);
  assert.equal(packedOld.generation, 1);

  const stateGen5 = { ...createEmptySyncState(), lastGeneration: 5 };
  const replay = await applyRemoteEnvelope(packedOld.envelopeText, doc, stateGen5, { keyMaterial });
  assert.equal(replay.ok, false);
  assert.equal(replay.code, 'replay');
});

test('local reorderRootDial updates orderKeys through packSyncEnvelope and merges onto another device', async () => {
  const keyMaterial = await getKeyMaterial();
  const baseDoc = createDefaultDoc(false);
  const a = addDial(baseDoc, 'https://a.example/', 'A');
  const b = addDial(baseDoc, 'https://b.example/', 'B');
  const c = addDial(baseDoc, 'https://c.example/', 'C');
  for (const d of baseDoc.dials) { d.createdAt = 1000; d.updatedAt = 1000; }

  const baseState0 = createEmptySyncState();
  const packedBase = await packSyncEnvelope(baseDoc, baseState0, keyMaterial);
  const baseSnap = await computeBaseSnapshot(baseDoc, packedBase.generation, packedBase.orderKeys);
  const syncedState = {
    ...createEmptySyncState(),
    lastGeneration: packedBase.generation,
    lastEnvelopeHash: packedBase.envelopeHash,
    base: baseSnap,
  };

  // Device A reorders C to index 0 using the real UI op (no manual orderKeys edits).
  const devA = structuredClone(baseDoc);
  reorderRootDial(devA, c.id, 0);
  const packedA = await packSyncEnvelope(devA, syncedState, keyMaterial);

  // Device B applies Device A's envelope and must get [C, A, B].
  const devB = structuredClone(baseDoc);
  const applied = await applyRemoteEnvelope(packedA.envelopeText, devB, syncedState, { keyMaterial });
  assert.equal(applied.ok, true);
  const orderB = applied.doc.dials.sort((x, y) => x.position - y.position).map((d) => d.id);
  assert.deepEqual(orderB, [c.id, a.id, b.id], 'Device B adopted local reorder from Device A');

  // Concurrent reorder: Device A moves C to front, Device B moves B to title Edit.
  const devB2 = structuredClone(baseDoc);
  const bEdit = devB2.dials.find((d) => d.id === b.id);
  bEdit.title = 'B-edited';
  bEdit.updatedAt = Date.now() + 50;
  const mergedBoth = await applyRemoteEnvelope(packedA.envelopeText, devB2, syncedState, { keyMaterial });
  assert.equal(mergedBoth.ok, true);
  assert.equal(mergedBoth.doc.dials.find((d) => d.id === b.id).title, 'B-edited');
  const mergedOrder = mergedBoth.doc.dials.sort((x, y) => x.position - y.position).map((d) => d.id);
  assert.equal(mergedOrder[0], c.id, 'C stayed moved to front during concurrent edit');
});

test('stripped iconThumb does not cause phantom updates or conflicts on merge', async () => {
  const icon = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const local = createDefaultDoc(false);
  const d = addDial(local, 'https://icon.example/', 'IconDial');
  d.iconType = 'upload';
  d.iconData = icon;
  d.iconThumb = icon;
  d.createdAt = 1000;
  d.updatedAt = 1000;

  const baseSnap = await computeBaseSnapshot(local, 1, ensureOrderKeys(local));
  const payload = await buildSyncPayload(local, baseSnap.orderKeys);
  assert.equal(payload.doc.dials[0].iconThumb, undefined, 'payload strips iconThumb');

  const hydrated = await hydrateAndValidateSyncPayload(payload);
  assert.equal(hydrated.ok, true);

  const merged = await mergeDocuments(local, hydrated.doc, baseSnap, {
    localOrderKeys: baseSnap.orderKeys,
    remoteOrderKeys: hydrated.orderKeys,
    now: 2000,
  });
  assert.equal(merged.report.updated, 0, 'no phantom update from missing iconThumb');
  assert.equal(merged.report.conflicts.length, 0, 'no spurious conflict from missing iconThumb');
  assert.equal(merged.changed, false, 'identical dial with local iconThumb reports unchanged');
  assert.equal(merged.doc.dials[0].iconThumb, icon, 'local iconThumb preserved');
});

test('applyRemoteEnvelope explicitly handles allowSameGeneration=false vs true', async () => {
  const keyMaterial = await getKeyMaterial();
  const docA = createDefaultDoc(false);
  addDial(docA, 'https://a.example/', 'A');
  const docB = structuredClone(docA);
  addDial(docB, 'https://b.example/', 'B');

  const envA = await packSyncEnvelope(docA, createEmptySyncState(), keyMaterial);
  const envB = await packSyncEnvelope(docB, createEmptySyncState(), keyMaterial);

  const state = {
    ...createEmptySyncState(),
    lastGeneration: 1,
    lastEnvelopeHash: envA.envelopeHash,
    base: await computeBaseSnapshot(docA, 1, envA.orderKeys),
  };

  const blocked = await applyRemoteEnvelope(envB.envelopeText, docA, state, { keyMaterial }, { allowSameGeneration: false });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'same-generation-conflict');

  const allowed = await applyRemoteEnvelope(envB.envelopeText, docA, state, { keyMaterial }, { allowSameGeneration: true });
  assert.equal(allowed.ok, true);
  assert.ok(allowed.doc.dials.some((d) => d.title === 'B'));
});

test('vaultSalt mismatch returns error when key does not match envelope salt, passphrase unlocks cleanly', async () => {
  const key1 = await deriveMasterKey(PASSPHRASE);
  const key2 = await deriveMasterKey(PASSPHRASE);
  assert.notEqual(key1.vaultSalt, key2.vaultSalt);

  const doc = createDefaultDoc(false);
  addDial(doc, 'https://salt.example/', 'Salt');
  const packed = await packSyncEnvelope(doc, createEmptySyncState(), key1);

  const withWrongSalt = await applyRemoteEnvelope(packed.envelopeText, doc, createEmptySyncState(), { keyMaterial: key2 });
  assert.equal(withWrongSalt.ok, false);
  assert.equal(withWrongSalt.code, 'wrong-passphrase');

  const withPass = await applyRemoteEnvelope(packed.envelopeText, doc, createEmptySyncState(), { passphrase: PASSPHRASE });
  assert.equal(withPass.ok, true);
  assert.equal(withPass.keyMaterial.vaultSalt, key1.vaultSalt);
});

test('weatherCities triggers changed=true, delete-vs-edit retains tombstone, and deterministic now is used', async () => {
  const baseDoc = createDefaultDoc(false);
  const d = addDial(baseDoc, 'https://dve.example/', 'DVE');
  d.createdAt = 1000;
  d.updatedAt = 1000;
  const baseSnap = await computeBaseSnapshot(baseDoc, 1, ensureOrderKeys(baseDoc));

  // Remote adds only a weather city.
  const local1 = structuredClone(baseDoc);
  const remote1 = structuredClone(baseDoc);
  remote1.weatherCities.push({ id: 'city-1', name: 'Cairo', latitude: 30.04, longitude: 31.23 });
  const m1 = await mergeDocuments(local1, remote1, baseSnap, { now: 5000 });
  assert.equal(m1.changed, true, 'added weather city marks changed=true');
  assert.equal(m1.doc.weatherCities.length, 1);

  // Delete vs edit where newer local edit wins: tombstone retained for older copies.
  const local2 = structuredClone(baseDoc);
  local2.dials[0].title = 'KeptNewer';
  local2.dials[0].updatedAt = 4000;
  const remote2 = structuredClone(baseDoc);
  deleteDial(remote2, d.id, 2000);
  const m2 = await mergeDocuments(local2, remote2, baseSnap, { now: 9999 });
  assert.equal(m2.doc.dials[0].title, 'KeptNewer');
  assert.ok(m2.doc.tombstones.some((t) => t.kind === 'dial' && t.id === d.id && t.deletedAt === 2000), 'tombstone retained on delete-vs-edit');

  // Implicit delete (vanished remotely without explicit tombstone) uses deterministic `now`.
  const local3 = structuredClone(baseDoc);
  const remote3 = structuredClone(baseDoc);
  remote3.dials = [];
  const fixedNow = Date.now() - 1000;
  const m3 = await mergeDocuments(local3, remote3, baseSnap, { now: fixedNow });
  assert.equal(m3.doc.dials.length, 0);
  assert.equal(m3.doc.tombstones[0].deletedAt, fixedNow, 'implicit tombstone uses passed now');
});

test('packSyncEnvelope rejects outbound envelope over 16 MB before writing', async () => {
  const key = await getKeyMaterial();
  const huge = createDefaultDoc(false);
  // Notes are not capped by icon cap; create enough text to push ciphertext over 16 MB base64 (~13 MB raw).
  huge.notes.push({ id: 'n-huge', title: 'Huge', body: 'A'.repeat(13 * 1024 * 1024), updatedAt: 1000 });
  await assert.rejects(() => packSyncEnvelope(huge, createEmptySyncState(), key), /16 MB/);
});

test('undoLastMerge restores pre-merge doc and keeps sync state consistent for follow-up sync', async () => {
  const { createSyncCoordinator } = await import('../.test-build/sync/coordinator.js');
  const key = await getKeyMaterial();
  let docA = createDefaultDoc(false);
  addDial(docA, 'https://a.example/', 'A');
  let stateA = { ...createEmptySyncState(), fileEnabled: true };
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
        async close() { content = buf; },
      };
    },
  };

  const coord = createSyncCoordinator({
    getDoc: () => docA,
    replaceDoc: async (next) => { docA = next; return true; },
    getHandle: async () => handle,
    loadState: async () => stateA,
    saveState: async (next) => { stateA = next; },
    getKeyMaterial: async () => key,
  });

  // Put a remote envelope with A + B into the file.
  const docRemote = structuredClone(docA);
  addDial(docRemote, 'https://b.example/', 'B');
  content = (await packSyncEnvelope(docRemote, createEmptySyncState(), key)).envelopeText;

  const merged = await coord.runFileSync(key, 'file');
  assert.equal(merged.ok, true);
  assert.equal(merged.changed, true);
  assert.equal(coord.canUndo(), true);
  assert.ok(docA.dials.some((d) => d.title === 'B'));

  const undone = await coord.undoLastMerge();
  assert.equal(undone.ok, true);
  assert.equal(coord.canUndo(), false);
  assert.equal(docA.dials.some((d) => d.title === 'B'), false, 'Undo removed merged dial B');
  assert.match(stateA.status.result, /Reverted/i);

  // Follow-up sync after Undo propagates the reverted state cleanly to the shared file.
  const genBeforeFollowUp = stateA.lastGeneration;
  const followUp = await coord.runFileSync(key, 'file');
  assert.equal(followUp.ok, true);
  assert.ok(stateA.lastGeneration > genBeforeFollowUp, 'follow-up sync advances generation');
  const decFollowUp = await decryptSyncEnvelope(content, { keyMaterial: key });
  assert.equal(decFollowUp.ok, true);
  const parsed = JSON.parse(decFollowUp.plaintext);
  assert.equal(parsed.doc.dials.some((d) => d.title === 'B'), false, 'follow-up sync removes B from remote envelope');
});

test('corrupted IV length and invalid base64 ciphertext report code corrupted distinct from wrong-passphrase', async () => {
  const key = await getKeyMaterial();
  const env = await encryptSyncPayload('{"ok":1}', key, { generation: 1, deviceId: 'dev-a' });

  const shortIv = await decryptSyncEnvelope(JSON.stringify({ ...env, iv: 'AAAA' }), { keyMaterial: key });
  assert.equal(shortIv.ok, false);
  assert.equal(shortIv.code, 'corrupted');

  const badB64 = await decryptSyncEnvelope(JSON.stringify({ ...env, ciphertext: '%%%NOT-BASE64%%%' }), { keyMaterial: key });
  assert.equal(badB64.ok, false);
  assert.equal(badB64.code, 'corrupted');
});

test('same-generation diverged merge uses previousBase or null so local edits and additions survive', async () => {
  const { createSyncCoordinator } = await import('../.test-build/sync/coordinator.js');
  const key = await getKeyMaterial();

  // Shared generation 1 baseline.
  const gen1Doc = createDefaultDoc(false);
  const shared = addDial(gen1Doc, 'https://shared.example/', 'Gen1Title');
  shared.createdAt = 1000;
  shared.updatedAt = 1000;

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
        async close() { content = buf; },
      };
    },
  };

  let docA = structuredClone(gen1Doc);
  let stateA = { ...createEmptySyncState(), fileEnabled: true };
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
  assert.equal(stateA.lastGeneration, 1);

  // Device B forks from gen 1 before Device A writes gen 2.
  const docB = structuredClone(gen1Doc);
  const stateB = structuredClone(stateA);
  const sharedB = docB.dials.find((d) => d.id === shared.id);
  sharedB.title = 'DeviceBTitle';
  sharedB.updatedAt = 3000;
  const dialB = addDial(docB, 'https://b-only.example/', 'DialB');
  dialB.createdAt = 3000;
  dialB.updatedAt = 3000;
  const packedB = await packSyncEnvelope(docB, stateB, key);
  assert.equal(packedB.generation, 2);

  // Device A edits shared dial + adds DialA and writes gen 2 locally.
  const sharedA = docA.dials.find((d) => d.id === shared.id);
  sharedA.title = 'DeviceATitle';
  sharedA.updatedAt = 2000;
  const dialA = addDial(docA, 'https://a-only.example/', 'DialA');
  dialA.createdAt = 2000;
  dialA.updatedAt = 2000;
  const s2 = await coordA.runFileSync(key, 'file');
  assert.equal(s2.ok, true);
  assert.equal(stateA.lastGeneration, 2);
  assert.equal(stateA.previousBase?.generation, 1);

  // Cloud keeps Device B's gen 2 copy; Device A syncs against it.
  content = packedB.envelopeText;
  const s3 = await coordA.runFileSync(key, 'file');
  assert.equal(s3.ok, true);
  assert.equal(s3.changed, true);
  assert.ok(docA.dials.some((d) => d.title === 'DialA'), 'DialA must not be silently deleted');
  assert.ok(docA.dials.some((d) => d.title === 'DialB'), 'DialB must merge in');
  assert.equal(docA.dials.find((d) => d.id === shared.id)?.title, 'DeviceBTitle', 'newer Device B edit wins conflict');
  assert.equal(s3.report?.conflicts.length, 1, 'shared dial edit-vs-edit conflict reported');
  assert.equal(stateA.lastGeneration, 3);

  // Legacy upgrade fallback: previousBase is null -> still preserves both additions and reports conflict.
  let docLegacyA = structuredClone(gen1Doc);
  const sharedLeg = docLegacyA.dials.find((d) => d.id === shared.id);
  sharedLeg.title = 'LegacyATitle';
  sharedLeg.updatedAt = 2000;
  addDial(docLegacyA, 'https://legacy-a.example/', 'LegacyDialA');
  let stateLegacyA = {
    ...stateA,
    lastGeneration: 2,
    lastEnvelopeHash: 'different-hash-from-remote',
    previousBase: null,
  };
  content = packedB.envelopeText;
  const coordLeg = createSyncCoordinator({
    getDoc: () => docLegacyA,
    replaceDoc: async (next) => { docLegacyA = next; return true; },
    getHandle: async () => handle,
    loadState: async () => stateLegacyA,
    saveState: async (next) => { stateLegacyA = next; },
    getKeyMaterial: async () => key,
  });
  const sLeg = await coordLeg.runFileSync(key, 'file');
  assert.equal(sLeg.ok, true);
  assert.ok(docLegacyA.dials.some((d) => d.title === 'LegacyDialA'), 'LegacyDialA survives with null previousBase');
  assert.ok(docLegacyA.dials.some((d) => d.title === 'DialB'), 'DialB arrives with null previousBase');
  assert.equal(sLeg.report?.conflicts.length, 1, 'edit-vs-edit conflict reported with null previousBase');
});

test('pendingUndo expires on local mutation or next sync', async () => {
  const { createSyncCoordinator } = await import('../.test-build/sync/coordinator.js');
  const key = await getKeyMaterial();
  let docA = createDefaultDoc(false);
  addDial(docA, 'https://a.example/', 'A');
  let stateA = { ...createEmptySyncState(), fileEnabled: true };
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
  const coord = createSyncCoordinator({
    getDoc: () => docA,
    replaceDoc: async (next) => { docA = next; return true; },
    getHandle: async () => handle,
    loadState: async () => stateA,
    saveState: async (next) => { stateA = next; },
    getKeyMaterial: async () => key,
  });

  // Merge remote dial B.
  const remote = structuredClone(docA);
  addDial(remote, 'https://b.example/', 'B');
  content = (await packSyncEnvelope(remote, createEmptySyncState(), key)).envelopeText;
  const m1 = await coord.runFileSync(key, 'file');
  assert.equal(m1.changed, true);
  assert.equal(coord.canUndo(), true);

  // Local mutation after merge expires undo immediately (both via clearPendingUndo and doc fingerprint check).
  const edited = addDial(docA, 'https://local-after.example/', 'LocalAfter');
  docA.revision += 1;
  assert.equal(coord.canUndo(), false, 'fingerprint mismatch expires pendingUndo');
  const refused = await coord.undoLastMerge();
  assert.equal(refused.ok, false);
  assert.ok(docA.dials.some((d) => d.id === edited.id), 'local edit after merge survives');

  // Next sync also clears pendingUndo even with no local mutation.
  const remote2 = structuredClone(docA);
  addDial(remote2, 'https://c.example/', 'C');
  content = (await packSyncEnvelope(remote2, stateA, key)).envelopeText;
  const m2 = await coord.runFileSync(key, 'file');
  assert.equal(m2.changed, true);
  assert.equal(coord.canUndo(), true);
  await coord.runFileSync(key, 'file');
  assert.equal(coord.canUndo(), false, 'follow-up sync expires pendingUndo');
});

test('weather city deletion syncs across devices and does not resurrect', async () => {
  const key = await getKeyMaterial();
  const baseDoc = createDefaultDoc(false);
  baseDoc.weatherCities = [
    { id: 'city-nyc', name: 'New York', lat: 40.71, lon: -74.0, country: 'US' },
    { id: 'city-ldn', name: 'London', lat: 51.5, lon: -0.12, country: 'GB' },
  ];
  const packedBase = await packSyncEnvelope(baseDoc, createEmptySyncState(), key);
  const baseSnap = await computeBaseSnapshot(baseDoc, packedBase.generation, packedBase.orderKeys);

  // Device A deletes New York; Device B still has both cities unchanged.
  const localA = structuredClone(baseDoc);
  localA.weatherCities = localA.weatherCities.filter((c) => c.id !== 'city-nyc');
  const remoteB = structuredClone(baseDoc);

  const mergedA = await mergeDocuments(localA, remoteB, baseSnap, { now: 5000 });
  assert.deepEqual(mergedA.doc.weatherCities.map((c) => c.id), ['city-ldn'], 'locally deleted city does not resurrect');

  // Device B syncs from Device A's merged document -> New York is removed on Device B too.
  const mergedB = await mergeDocuments(remoteB, mergedA.doc, baseSnap, { now: 6000 });
  assert.deepEqual(mergedB.doc.weatherCities.map((c) => c.id), ['city-ldn'], 'deletion propagates to Device B');
  assert.equal(mergedB.changed, true);
});

test('multi-step and asymmetric offline divergence preserve local edits and additions', async () => {
  const { createSyncCoordinator } = await import('../.test-build/sync/coordinator.js');
  const key = await getKeyMaterial();

  const makeHandle = (box) => ({
    name: 'sync.json',
    async queryPermission() { return 'granted'; },
    async requestPermission() { return 'granted'; },
    async getFile() { return new File([box.text], 'sync.json', { type: 'application/json' }); },
    async createWritable() {
      let buf = '';
      return { async write(d) { buf = String(d); }, async close() { box.text = buf; } };
    },
  });

  // Symmetric multi-step divergence: Gen 1 -> A2 -> A3 vs Gen 1 -> B2 -> B3 (cloud keeps B3).
  {
    const boxA = { text: '' };
    const boxB = { text: '' };
    let docA = createDefaultDoc(false);
    docA.dials = [];
    const s = addDial(docA, 'https://shared.example/', 'Gen1Shared');
    s.createdAt = 1000;
    s.updatedAt = 1000;
    let stateA = { ...createEmptySyncState(), fileEnabled: true };
    const cA = createSyncCoordinator({
      getDoc: () => docA,
      replaceDoc: async (d) => { docA = d; return true; },
      getHandle: async () => makeHandle(boxA),
      loadState: async () => stateA,
      saveState: async (st) => { stateA = st; },
      getKeyMaterial: async () => key,
    });
    await cA.runFileSync(key, 'file'); // Gen 1
    boxB.text = boxA.text;
    let docB = structuredClone(docA);
    let stateB = structuredClone(stateA);
    const cB = createSyncCoordinator({
      getDoc: () => docB,
      replaceDoc: async (d) => { docB = d; return true; },
      getHandle: async () => makeHandle(boxB),
      loadState: async () => stateB,
      saveState: async (st) => { stateB = st; },
      getKeyMaterial: async () => key,
    });

    docA.dials[0].title = 'EditedInA2';
    docA.dials[0].updatedAt = 2000;
    addDial(docA, 'https://a1.example/', 'DialA1');
    await cA.runFileSync(key, 'file'); // gen 2 on A
    addDial(docA, 'https://a2.example/', 'DialA2');
    await cA.runFileSync(key, 'file'); // gen 3 on A (previousBase = gen 2, not shared with B)

    addDial(docB, 'https://b1.example/', 'DialB1');
    await cB.runFileSync(key, 'file'); // gen 2 on B
    addDial(docB, 'https://b2.example/', 'DialB2');
    await cB.runFileSync(key, 'file'); // gen 3 on B

    boxA.text = boxB.text;
    const res = await cA.runFileSync(key, 'file');
    assert.equal(res.ok, true);
    assert.equal(docA.dials.find((d) => d.id === s.id)?.title, 'EditedInA2', 'multi-step merge preserves local edit');
    assert.ok(docA.dials.some((d) => d.title === 'DialA1'), 'multi-step merge preserves DialA1');
    assert.ok(docA.dials.some((d) => d.title === 'DialA2'), 'multi-step merge preserves DialA2');
    assert.ok(docA.dials.some((d) => d.title === 'DialB1'), 'multi-step merge includes DialB1');
    assert.ok(docA.dials.some((d) => d.title === 'DialB2'), 'multi-step merge includes DialB2');
    assert.equal(stateA.lastGeneration, 4, 'multi-step merge writes merged gen 4');

    // Device B syncs Gen 4 -> proven descendant, converges cleanly without losing any dial.
    boxB.text = boxA.text;
    const resB = await cB.runFileSync(key, 'file');
    assert.equal(resB.ok, true);
    assert.equal(stateB.lastGeneration, 4, 'B fast-forwards cleanly to merged Gen 4');
    assert.equal(docB.dials.length, 5);
  }

  // Asymmetric divergence: Gen 1 -> A2 vs Gen 1 -> B2 -> B3 (higher remote gen 3 > local gen 2; must not fast-forward).
  {
    const boxA = { text: '' };
    const boxB = { text: '' };
    let docA = createDefaultDoc(false);
    docA.dials = [];
    const s = addDial(docA, 'https://shared.example/', 'Gen1Shared');
    s.createdAt = 1000;
    s.updatedAt = 1000;
    let stateA = { ...createEmptySyncState(), fileEnabled: true };
    const cA = createSyncCoordinator({
      getDoc: () => docA,
      replaceDoc: async (d) => { docA = d; return true; },
      getHandle: async () => makeHandle(boxA),
      loadState: async () => stateA,
      saveState: async (st) => { stateA = st; },
      getKeyMaterial: async () => key,
    });
    await cA.runFileSync(key, 'file'); // Gen 1
    boxB.text = boxA.text;
    let docB = structuredClone(docA);
    let stateB = structuredClone(stateA);
    const cB = createSyncCoordinator({
      getDoc: () => docB,
      replaceDoc: async (d) => { docB = d; return true; },
      getHandle: async () => makeHandle(boxB),
      loadState: async () => stateB,
      saveState: async (st) => { stateB = st; },
      getKeyMaterial: async () => key,
    });

    docA.dials[0].title = 'EditedInA2';
    docA.dials[0].updatedAt = 2000;
    addDial(docA, 'https://a1.example/', 'DialA1');
    await cA.runFileSync(key, 'file'); // gen 2 on A (previousBase = gen 1, shared with B)

    addDial(docB, 'https://b1.example/', 'DialB1');
    await cB.runFileSync(key, 'file'); // gen 2 on B
    addDial(docB, 'https://b2.example/', 'DialB2');
    await cB.runFileSync(key, 'file'); // gen 3 on B

    boxA.text = boxB.text;
    const res = await cA.runFileSync(key, 'file');
    assert.equal(res.ok, true);
    assert.equal(docA.dials.find((d) => d.id === s.id)?.title, 'EditedInA2', 'asymmetric merge preserves local edit');
    assert.ok(docA.dials.some((d) => d.title === 'DialA1'), 'asymmetric merge preserves DialA1');
    assert.ok(docA.dials.some((d) => d.title === 'DialB1'), 'asymmetric merge includes DialB1');
    assert.ok(docA.dials.some((d) => d.title === 'DialB2'), 'asymmetric merge includes DialB2');
    assert.equal(stateA.lastGeneration, 4, 'asymmetric merge does not fast-forward to 3; writes merged gen 4');
  }

  // Legacy 1.2.0 envelope without ancestorHashes decrypts and merges safely (no silent deletion).
  {
    const docLocal = createDefaultDoc(false);
    docLocal.dials = [];
    const localDial = addDial(docLocal, 'https://local.example/', 'LocalKept');
    localDial.updatedAt = 2000;
    const localState = {
      ...createEmptySyncState(),
      lastGeneration: 2,
      lastEnvelopeHash: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      base: { ...(await computeBaseSnapshot(docLocal, 2)), envelopeHash: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
      previousBase: { ...(await computeBaseSnapshot(docLocal, 1)), envelopeHash: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' },
    };
    const docLegacyRemote = createDefaultDoc(false);
    docLegacyRemote.dials = [];
    addDial(docLegacyRemote, 'https://legacy.example/', 'LegacyRemote');
    // Pack with empty state so envelope has NO ancestorHashes field (exact shape of b1ed88a/2c0eb26/73ce651).
    const legacyState = { ...createEmptySyncState(), lastGeneration: 2 };
    const legacyPacked = await packSyncEnvelope(docLegacyRemote, legacyState, key);
    const applied = await applyRemoteEnvelope(legacyPacked.envelopeText, docLocal, localState, { keyMaterial: key });
    assert.equal(applied.ok, true);
    assert.equal(applied.diverged, true, 'legacy envelope without ancestorHashes treated as diverged (safe merge)');
    assert.ok(applied.doc.dials.some((d) => d.title === 'LocalKept'), 'local dial survives legacy merge');
    assert.ok(applied.doc.dials.some((d) => d.title === 'LegacyRemote'), 'legacy remote dial merges in');
  }
});

test('undoing a synced remote deletion bumps updatedAt and propagates cleanly to both devices', async () => {
  const { createSyncCoordinator } = await import('../.test-build/sync/coordinator.js');
  const key = await getKeyMaterial();
  const box = { text: '' };
  const makeHandle = () => ({
    name: 'sync.json',
    async queryPermission() { return 'granted'; },
    async requestPermission() { return 'granted'; },
    async getFile() { return new File([box.text], 'sync.json', { type: 'application/json' }); },
    async createWritable() {
      let buf = '';
      return { async write(d) { buf = String(d); }, async close() { box.text = buf; } };
    },
  });

  let docR = createDefaultDoc(false);
  docR.dials = [];
  const victim = addDial(docR, 'https://keepme.example/', 'KeepMe');
  victim.createdAt = 1000;
  victim.updatedAt = 1000;
  let stateR = { ...createEmptySyncState(), fileEnabled: true };
  const cR = createSyncCoordinator({
    getDoc: () => docR,
    replaceDoc: async (d) => { docR = d; return true; },
    getHandle: async () => makeHandle(),
    loadState: async () => stateR,
    saveState: async (st) => { stateR = st; },
    getKeyMaterial: async () => key,
  });
  await cR.runFileSync(key, 'file'); // Gen 1

  let docL = structuredClone(docR);
  let stateL = structuredClone(stateR);
  const cL = createSyncCoordinator({
    getDoc: () => docL,
    replaceDoc: async (d) => { docL = d; return true; },
    getHandle: async () => makeHandle(),
    loadState: async () => stateL,
    saveState: async (st) => { stateL = st; },
    getKeyMaterial: async () => key,
  });

  // Device R deletes KeepMe at ts=5000 and writes Gen 2.
  deleteDial(docR, victim.id, 5000);
  await cR.runFileSync(key, 'file');

  // Device L syncs (KeepMe deleted), then user confirms Undo merge and syncs L -> R -> L.
  await cL.runFileSync(key, 'file');
  assert.equal(docL.dials.some((d) => d.id === victim.id), false);
  const undone = await cL.undoLastMerge();
  assert.equal(undone.ok, true);
  assert.equal(docL.dials.some((d) => d.id === victim.id), true);

  await cL.runFileSync(key, 'file'); // pushes restored KeepMe with bumped updatedAt
  await cR.runFileSync(key, 'file'); // R must accept restored KeepMe (not block with old tombstone)
  await cL.runFileSync(key, 'file'); // L round-trips cleanly
  assert.equal(docL.dials.some((d) => d.id === victim.id), true, 'L still has KeepMe after round-trip');
  assert.equal(docR.dials.some((d) => d.id === victim.id), true, 'R restored KeepMe after confirmed undo');
});

test('undoLastMerge bumps target.updatedAt on a settings-only merge undo so it wins concurrent tie-breaks', async () => {
  const { createSyncCoordinator } = await import('../.test-build/sync/coordinator.js');
  const key = await getKeyMaterial();
  const box = { text: '' };
  const makeHandle = () => ({
    name: 'sync.json',
    async queryPermission() { return 'granted'; },
    async requestPermission() { return 'granted'; },
    async getFile() { return new File([box.text], 'sync.json', { type: 'application/json' }); },
    async createWritable() {
      let buf = '';
      return { async write(d) { buf = String(d); }, async close() { box.text = buf; } };
    },
  });

  let docA = createDefaultDoc(false);
  docA.dials = [];
  docA.settings.theme = 'light';
  docA.updatedAt = '2026-01-01T00:00:00.000Z';
  let stateA = { ...createEmptySyncState(), fileEnabled: true };
  const cA = createSyncCoordinator({
    getDoc: () => docA,
    replaceDoc: async (d) => { docA = d; return true; },
    getHandle: async () => makeHandle(),
    loadState: async () => stateA,
    saveState: async (st) => { stateA = st; },
    getKeyMaterial: async () => key,
  });
  await cA.runFileSync(key, 'file'); // Gen 1

  let docB = structuredClone(docA);
  let stateB = structuredClone(stateA);
  const cB = createSyncCoordinator({
    getDoc: () => docB,
    replaceDoc: async (d) => { docB = d; return true; },
    getHandle: async () => makeHandle(),
    loadState: async () => stateB,
    saveState: async (st) => { stateB = st; },
    getKeyMaterial: async () => key,
  });
  docB.settings.theme = 'dark';
  docB.updatedAt = '2026-06-01T00:00:00.000Z';
  await cB.runFileSync(key, 'file'); // Gen 2

  await cA.runFileSync(key, 'file'); // A adopts dark
  assert.equal(docA.settings.theme, 'dark');
  const undone = await cA.undoLastMerge();
  assert.equal(undone.ok, true);
  assert.equal(docA.settings.theme, 'light');
  assert.ok(
    Date.parse(docA.updatedAt) > Date.parse('2026-06-01T00:00:00.000Z'),
    'settings-only undo must bump doc.updatedAt past the undone merge timestamp',
  );

  // Push A's undo (Gen 3), then B concurrently edits the same key at an earlier timestamp.
  await cA.runFileSync(key, 'file');
  docB.settings.theme = 'system';
  docB.updatedAt = '2026-06-02T00:00:00.000Z';
  await cB.runFileSync(key, 'file');
  assert.equal(docB.settings.theme, 'light', 'bumped undo timestamp wins concurrent same-key tie-break');
});

test('44-dial oversized 1.0.8 icons preserve iconData across sync out, remote reorder, and sync back', async () => {
  const { createSyncCoordinator } = await import('../.test-build/sync/coordinator.js');
  const { buildSyncPayload } = await import('../.test-build/sync/payload.js');
  const { reorderRootDial } = await import('../.test-build/data/ops.js');
  const key = await getKeyMaterial();
  const oversized = `data:image/png;base64,${'A'.repeat(45_000)}`;
  const thumb = `data:image/png;base64,${'B'.repeat(2_000)}`;

  // Case 1: oversized iconData WITH iconThumb <= 32,768 chars.
  const runCase = async (withThumb) => {
    let docA = createDefaultDoc(false);
    docA.dials = [];
    for (let i = 0; i < 44; i += 1) {
      const d = addDial(docA, `https://s${i}.example/`, `Site ${i}`);
      d.iconType = 'upload';
      d.iconData = oversized;
      if (withThumb) d.iconThumb = thumb;
      d.updatedAt = 1000;
    }

    // Verify outbound payload never emits iconType:'upload' without iconHash.
    const payload = await buildSyncPayload(docA);
    for (const d of payload.doc.dials) {
      if (withThumb) {
        assert.equal(d.iconType, 'upload');
        assert.ok(d.iconHash && payload.icons[d.iconHash] === thumb, 'payload uses iconThumb fallback');
      } else {
        assert.equal(d.iconType, 'letter', 'never emits upload without iconHash');
        assert.equal(d.iconHash, undefined);
      }
    }

    let fileContent = '';
    const makeHandle = () => ({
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
    });

    let stateA = { ...createEmptySyncState(), fileEnabled: true };
    const coordA = createSyncCoordinator({
      getDoc: () => docA,
      replaceDoc: async (d) => { docA = d; return true; },
      getHandle: async () => makeHandle(),
      loadState: async () => stateA,
      saveState: async (st) => { stateA = st; },
      getKeyMaterial: async () => key,
    });
    assert.equal((await coordA.runFileSync(key, 'file')).ok, true);

    let docB = createDefaultDoc(false);
    docB.dials = [];
    let stateB = { ...createEmptySyncState(), fileEnabled: true };
    const coordB = createSyncCoordinator({
      getDoc: () => docB,
      replaceDoc: async (d) => { docB = d; return true; },
      getHandle: async () => makeHandle(),
      loadState: async () => stateB,
      saveState: async (st) => { stateB = st; },
      getKeyMaterial: async () => key,
    });
    assert.equal((await coordB.runFileSync(key, 'file')).ok, true);
    assert.equal(docB.dials.length, 44);
    if (withThumb) {
      assert.ok(docB.dials.every((d) => d.iconType === 'upload' && d.iconData === thumb), 'remote receives iconThumb');
    } else {
      assert.ok(docB.dials.every((d) => d.iconType === 'letter'), 'remote receives clean letter fallback');
    }

    // Remote reorders a dial (bumping updatedAt on shifted dials) and syncs back.
    reorderRootDial(docB, docB.dials[43].id, 0);
    assert.equal((await coordB.runFileSync(key, 'file')).ok, true);

    assert.equal((await coordA.runFileSync(key, 'file')).ok, true);
    assert.equal(docA.dials.length, 44);
    assert.ok(
      docA.dials.every((d) => d.iconType === 'upload' && d.iconData === oversized),
      `primary kept all 44 full oversized iconData intact (withThumb=${withThumb})`,
    );
  };

  await runCase(true);
  await runCase(false);
});

test('per-setting merge preserves concurrent edits, merges custom engines, reports same-key conflicts, and keeps wallpaper device-local', async () => {
  const { computeBaseSnapshot, mergeDocuments } = await import('../.test-build/sync/merge.js');

  const baseDoc = createDefaultDoc(false);
  baseDoc.settings.theme = 'dark';
  baseDoc.settings.columns = 6;
  baseDoc.settings.customEngines = [];
  baseDoc.settings.wallpaper.mode = 'color';
  baseDoc.settings.wallpaper.color = '#102030';
  baseDoc.updatedAt = '2026-01-01T00:00:00.000Z';
  const base = await computeBaseSnapshot(baseDoc, 1);

  // Concurrent disjoint settings edits + disjoint custom engine additions.
  const docA = structuredClone(baseDoc);
  docA.settings.theme = 'light';
  docA.settings.customEngines = [{ id: 'eng-kagi', name: 'Kagi', urlTemplate: 'https://kagi.com/search?q=%s' }];
  docA.updatedAt = '2026-01-02T00:00:00.000Z';

  const docB = structuredClone(baseDoc);
  docB.settings.columns = 8;
  docB.settings.customEngines = [{ id: 'eng-sp', name: 'Startpage', urlTemplate: 'https://startpage.com/sp/search?q=%s' }];
  docB.updatedAt = '2026-01-03T00:00:00.000Z';

  const mergedDisjoint = await mergeDocuments(docA, docB, base);
  assert.equal(mergedDisjoint.doc.settings.theme, 'light', 'A theme edit preserved');
  assert.equal(mergedDisjoint.doc.settings.columns, 8, 'B columns edit merged');
  assert.equal(mergedDisjoint.doc.settings.customEngines.length, 2, 'both custom engines survive');
  assert.ok(mergedDisjoint.doc.settings.customEngines.some((e) => e.id === 'eng-kagi'));
  assert.ok(mergedDisjoint.doc.settings.customEngines.some((e) => e.id === 'eng-sp'));
  assert.equal(mergedDisjoint.report.conflicts.length, 0, 'disjoint setting edits have zero conflicts');

  // Same-key concurrent edit reports an explicit kind:'settings' conflict.
  const docC = structuredClone(baseDoc);
  docC.settings.theme = 'light';
  docC.updatedAt = '2026-02-01T00:00:00.000Z';
  const docD = structuredClone(baseDoc);
  docD.settings.theme = 'system';
  docD.updatedAt = '2026-02-02T00:00:00.000Z';
  const mergedConflict = await mergeDocuments(docC, docD, base);
  assert.equal(mergedConflict.doc.settings.theme, 'system', 'newer remote wins same-key edit');
  assert.equal(mergedConflict.report.conflictsKeptRemote, 1);
  assert.ok(
    mergedConflict.report.conflicts.some((c) => c.kind === 'settings' && c.id === 'theme' && c.kept === 'remote'),
    'settings conflict reported for theme',
  );

  // Local photo wallpaper on device A must never alter device B's solid wallpaper.
  const photoA = structuredClone(baseDoc);
  photoA.settings.wallpaper.mode = 'image';
  photoA.settings.wallpaper.imageKey = 'photo-1';
  photoA.settings.wallpaper.avgColor = '#224466';
  photoA.updatedAt = '2026-03-01T00:00:00.000Z';
  const solidB = structuredClone(baseDoc);
  solidB.settings.wallpaper.mode = 'color';
  solidB.settings.wallpaper.color = '#102030';
  solidB.updatedAt = '2026-01-01T00:00:00.000Z';
  const mergedWp = await mergeDocuments(solidB, photoA, base);
  assert.equal(mergedWp.doc.settings.wallpaper.mode, 'color', 'wallpaper mode stays device-local');
  assert.equal(mergedWp.doc.settings.wallpaper.color, '#102030', 'wallpaper color stays device-local');
});

test('remote intentional switch from oversized upload icon to favicon wins and never reverts to upload', async () => {
  const { createSyncCoordinator } = await import('../.test-build/sync/coordinator.js');
  const key = await getKeyMaterial();
  const oversized = `data:image/png;base64,${'A'.repeat(44_000)}`;
  const thumb = `data:image/png;base64,${'B'.repeat(2_000)}`;

  let content = '';
  const makeHandle = () => ({
    name: 'sync.json',
    async queryPermission() { return 'granted'; },
    async requestPermission() { return 'granted'; },
    async getFile() { return new File([content], 'sync.json', { type: 'application/json' }); },
    async createWritable() {
      let buf = '';
      return {
        async write(data) { buf = String(data); },
        async close() { content = buf; },
      };
    },
  });

  let docA = createDefaultDoc(false);
  docA.dials = [];
  const dA = addDial(docA, 'https://example.com/', 'SiteA');
  dA.iconType = 'upload';
  dA.iconData = oversized;
  dA.iconThumb = thumb;
  dA.updatedAt = 1000;
  let stA = { ...createEmptySyncState(), fileEnabled: true };
  const cA = createSyncCoordinator({
    getDoc: () => docA,
    replaceDoc: async (d) => { docA = d; return true; },
    getHandle: async () => makeHandle(),
    loadState: async () => stA,
    saveState: async (s) => { stA = s; },
    getKeyMaterial: async () => key,
  });
  await cA.runFileSync(key, 'file');

  let docB = createDefaultDoc(false);
  docB.dials = [];
  let stB = { ...createEmptySyncState(), fileEnabled: true };
  const cB = createSyncCoordinator({
    getDoc: () => docB,
    replaceDoc: async (d) => { docB = d; return true; },
    getHandle: async () => makeHandle(),
    loadState: async () => stB,
    saveState: async (s) => { stB = s; },
    getKeyMaterial: async () => key,
  });
  await cB.runFileSync(key, 'file');

  // User on B explicitly switches dial from custom upload to site favicon.
  docB.dials[0].iconType = 'favicon';
  delete docB.dials[0].iconData;
  delete docB.dials[0].iconThumb;
  docB.dials[0].updatedAt = Date.now() + 50_000;
  await cB.runFileSync(key, 'file');

  // Sync back to A, then push an unrelated dial from A and pull back on B.
  await cA.runFileSync(key, 'file');
  assert.equal(docA.dials[0].iconType, 'favicon', 'primary accepted remote switch to favicon');
  assert.equal(docA.dials[0].iconData, undefined, 'oversized upload icon cleared on primary');
  addDial(docA, 'https://extra.example/', 'Extra');
  await cA.runFileSync(key, 'file');
  await cB.runFileSync(key, 'file');
  const bSite = docB.dials.find((d) => d.url === 'https://example.com/');
  assert.equal(bSite.iconType, 'favicon', 'remote switch stays favicon after round-trip');
});

test('isUntouchedStarterDoc detects fresh starter installs vs user-edited profiles, and Replace + Undo restores exact local copy', async () => {
  const { createSyncCoordinator } = await import('../.test-build/sync/coordinator.js');
  const { isUntouchedStarterDoc, shouldPromptFirstSyncChoice } = await import('../.test-build/sync/merge.js');
  const { addFolder, addTodo } = await import('../.test-build/data/ops.js');
  const key = await getKeyMaterial();

  // Untouched starter doc detection
  const fresh = createDefaultDoc(true);
  assert.equal(isUntouchedStarterDoc(fresh), true, 'fresh default doc with starter dials is detected');

  const empty = createDefaultDoc(false);
  assert.equal(isUntouchedStarterDoc(empty), false, 'empty doc is not starter-only');

  const editedStarter = createDefaultDoc(true);
  editedStarter.dials[0].title = 'My Google';
  assert.equal(isUntouchedStarterDoc(editedStarter), false, 'edited starter title is user data');

  const withAddedDial = createDefaultDoc(true);
  addDial(withAddedDial, 'https://custom.example/', 'Custom');
  assert.equal(isUntouchedStarterDoc(withAddedDial), false, 'extra dial is user data');

  const withNote = createDefaultDoc(true);
  addNote(withNote, 'My note', 'Body');
  assert.equal(isUntouchedStarterDoc(withNote), false, 'note is user data');

  const remote = createDefaultDoc(false);
  addDial(remote, 'https://remote-a.example/', 'RemoteA');
  const remoteFolder = addFolder(remote, 'Work');
  const remoteInFolder = addDial(remote, 'https://remote-b.example/', 'RemoteB');
  remoteInFolder.folderId = remoteFolder.id;
  addTodo(remote, 'Remote task');
  const remoteNote = addNote(remote);
  remoteNote.title = 'Remote note';
  remoteNote.body = 'Synced body';
  remote.settings.theme = 'light';
  remote.settings.columns = 8;

  // shouldPromptFirstSyncChoice only fires on first sync with content on both sides
  assert.equal(shouldPromptFirstSyncChoice(fresh, remote, createEmptySyncState()), true);
  assert.equal(shouldPromptFirstSyncChoice(empty, remote, createEmptySyncState()), false);
  assert.equal(
    shouldPromptFirstSyncChoice(fresh, remote, { ...createEmptySyncState(), lastGeneration: 1, lastEnvelopeHash: 'abc' }),
    false,
    'never prompts on second sync',
  );

  // Replace mode produces exact remote copy and Undo restores exact pre-replace local copy
  let local = createDefaultDoc(false);
  addDial(local, 'https://local-only.example/', 'LocalOnly');
  addFolder(local, 'LocalFolder');
  addTodo(local, 'Local task');
  const localNote = addNote(local);
  localNote.title = 'Local note';
  localNote.body = 'Local body';
  local.settings.theme = 'dark';
  local.settings.columns = 5;
  const preReplaceSnapshot = structuredClone(local);

  const remotePacked = await packSyncEnvelope(remote, createEmptySyncState(), key);
  let fileContent = remotePacked.envelopeText;
  let fileWrites = 0;
  const handle = {
    name: 'sync.json',
    async queryPermission() { return 'granted'; },
    async requestPermission() { return 'granted'; },
    async getFile() { return new File([fileContent], 'sync.json', { type: 'application/json' }); },
    async createWritable() {
      let buf = '';
      return {
        async write(data) { buf = String(data); },
        async close() { fileWrites += 1; fileContent = buf; },
      };
    },
  };

  let state = { ...createEmptySyncState(), fileEnabled: true };
  let undoKind = null;
  const coord = createSyncCoordinator({
    getDoc: () => local,
    replaceDoc: async (next) => { local = next; return true; },
    getHandle: async () => handle,
    loadState: async () => state,
    saveState: async (next) => { state = next; },
    getKeyMaterial: async () => key,
    onUndoAvailable: (_prev, _report, kind) => { undoKind = kind; },
  });

  const rep = await coord.runFileSync(key, 'file', { firstSyncMode: 'replace' });
  assert.equal(rep.ok, true);
  assert.equal(rep.changed, true);
  assert.equal(fileWrites, 0, 'replace adopts remote without overwriting the remote file');
  assert.equal(undoKind, 'replace', 'undo callback receives replace kind');
  assert.equal(coord.lastUndoKind(), 'replace');
  assert.deepEqual(local.dials.map((d) => d.title).sort(), ['RemoteA', 'RemoteB']);
  assert.deepEqual(local.folders.map((f) => f.title), ['Work']);
  assert.deepEqual(local.todos.map((t) => t.text), ['Remote task']);
  assert.deepEqual(local.notes.map((n) => n.title), ['Remote note']);
  assert.equal(local.settings.theme, 'light');
  assert.equal(local.settings.columns, 8);
  assert.equal(local.deviceId, preReplaceSnapshot.deviceId, 'local deviceId preserved');
  assert.equal(state.lastGeneration, 1);

  // Undo restores exact pre-replace local copy and leaves remote state untouched
  const undone = await coord.undoLastMerge();
  assert.equal(undone.ok, true);
  assert.deepEqual(local.dials.map((d) => d.title), ['LocalOnly']);
  assert.deepEqual(local.folders.map((f) => f.title), ['LocalFolder']);
  assert.deepEqual(local.todos.map((t) => t.text), ['Local task']);
  assert.deepEqual(local.notes.map((n) => n.title), ['Local note']);
  assert.equal(local.settings.theme, 'dark');
  assert.equal(local.settings.columns, 5);
  assert.equal(state.lastGeneration, 0, 'undo replace resets tracking so remote is not wiped');
  assert.equal(state.lastEnvelopeHash, null);
});

test('solid colour, preset, and <= 1.5 MB uploaded wallpaper sync with avgColor; > 1.5 MB skips with note; 1.2.0 envelope still merges', async () => {
  const { createSyncCoordinator } = await import('../.test-build/sync/coordinator.js');
  const { SYNC_MAX_WALLPAPER_BYTES } = await import('../.test-build/sync/types.js');
  const { encryptSyncPayload } = await import('../.test-build/sync/crypto.js');
  const { canonicalStringify } = await import('../.test-build/sync/payload.js');
  const key = await getKeyMaterial();

  const fileBox = { text: '' };
  const makeHandle = () => ({
    name: 'sync.json',
    async queryPermission() { return 'granted'; },
    async requestPermission() { return 'granted'; },
    async getFile() { return new File([fileBox.text], 'sync.json', { type: 'application/json' }); },
    async createWritable() {
      let buf = '';
      return { async write(d) { buf = String(d); }, async close() { fileBox.text = buf; } };
    },
  });

  const blobsA = new Map();
  const blobsB = new Map();
  let docA = createDefaultDoc(false);
  let docB = createDefaultDoc(false);
  addDial(docA, 'https://wp.example/', 'WP');
  let stateA = { ...createEmptySyncState(), fileEnabled: true };
  let stateB = { ...createEmptySyncState(), fileEnabled: true };

  const coordA = createSyncCoordinator({
    getDoc: () => docA,
    replaceDoc: async (next) => { docA = next; return true; },
    getBlob: async (k) => blobsA.get(k) ?? null,
    putBlob: async (k, b) => { blobsA.set(k, b); },
    getHandle: async () => makeHandle(),
    loadState: async () => stateA,
    saveState: async (next) => { stateA = next; },
    getKeyMaterial: async () => key,
  });
  const coordB = createSyncCoordinator({
    getDoc: () => docB,
    replaceDoc: async (next) => { docB = next; return true; },
    getBlob: async (k) => blobsB.get(k) ?? null,
    putBlob: async (k, b) => { blobsB.set(k, b); },
    getHandle: async () => makeHandle(),
    loadState: async () => stateB,
    saveState: async (next) => { stateB = next; },
    getKeyMaterial: async () => key,
  });

  // 1) Solid colour syncs from A to B with matching avgColor.
  docA.settings.wallpaper.mode = 'color';
  docA.settings.wallpaper.color = '#245880';
  docA.settings.wallpaper.avgColor = '#245880';
  docA.updatedAt = new Date(Date.now() + 1000).toISOString();
  assert.equal((await coordA.runFileSync(key, 'file')).ok, true);
  const syncB1 = await coordB.runFileSync(key, 'file');
  assert.equal(syncB1.ok, true);
  assert.equal(docB.settings.wallpaper.mode, 'color', 'solid colour mode synced to B');
  assert.equal(docB.settings.wallpaper.color, '#245880', 'solid colour value synced to B');
  assert.equal(docB.settings.wallpaper.avgColor, '#245880', 'avgColor followed synced solid colour');

  // 2) Preset wallpaper syncs from B back to A with matching avgColor.
  docB.settings.wallpaper.mode = 'preset';
  docB.settings.wallpaper.presetId = 'ember-ridge';
  docB.settings.wallpaper.avgColor = '#231917';
  docB.updatedAt = new Date(Date.now() + 2000).toISOString();
  assert.equal((await coordB.runFileSync(key, 'file')).ok, true);
  const syncA2 = await coordA.runFileSync(key, 'file');
  assert.equal(syncA2.ok, true);
  assert.equal(docA.settings.wallpaper.mode, 'preset', 'preset mode synced to A');
  assert.equal(docA.settings.wallpaper.presetId, 'ember-ridge', 'presetId synced to A');
  assert.equal(docA.settings.wallpaper.avgColor, '#231917', 'avgColor followed synced preset');

  // 3) Small uploaded image (<= 1.5 MB) syncs from A to B, stores blob in B, and preserves avgColor.
  const smallBytes = new Uint8Array(1024);
  for (let i = 0; i < smallBytes.length; i += 1) smallBytes[i] = (i * 13) & 0xff;
  blobsA.set('wallpaper-small-1', new Blob([smallBytes], { type: 'image/jpeg' }));
  docA.settings.wallpaper.mode = 'image';
  docA.settings.wallpaper.imageKey = 'wallpaper-small-1';
  docA.settings.wallpaper.storedKeys = ['wallpaper-small-1'];
  docA.settings.wallpaper.avgColor = '#336699';
  docA.updatedAt = new Date(Date.now() + 3000).toISOString();

  const syncA3 = await coordA.runFileSync(key, 'file');
  assert.equal(syncA3.ok, true);
  assert.equal(syncA3.wallpaperNote, null, 'no warning for image <= 1.5 MB');
  const syncB3 = await coordB.runFileSync(key, 'file');
  assert.equal(syncB3.ok, true);
  assert.equal(docB.settings.wallpaper.mode, 'image', 'uploaded image mode synced to B');
  assert.ok(docB.settings.wallpaper.imageKey, 'B stored synced image under local key');
  assert.equal(docB.settings.wallpaper.avgColor, '#336699', 'avgColor followed synced uploaded image');
  const receivedBlob = blobsB.get(docB.settings.wallpaper.imageKey);
  assert.ok(receivedBlob, 'receiving browser wrote image blob to storage');
  assert.equal(receivedBlob.size, smallBytes.byteLength, 'receiving blob byte length matches');
  assert.deepEqual(new Uint8Array(await receivedBlob.arrayBuffer()), smallBytes, 'receiving blob bytes match exactly');

  // 4) Oversized uploaded image (> 1.5 MB) is skipped with plain note; dial sync still succeeds and B's wallpaper stays untouched.
  const hugeBytes = new Uint8Array(SYNC_MAX_WALLPAPER_BYTES + 1024);
  blobsA.set('wallpaper-huge-1', new Blob([hugeBytes], { type: 'image/jpeg' }));
  docA.settings.wallpaper.mode = 'image';
  docA.settings.wallpaper.imageKey = 'wallpaper-huge-1';
  docA.settings.wallpaper.storedKeys = ['wallpaper-small-1', 'wallpaper-huge-1'];
  docA.settings.wallpaper.avgColor = '#991122';
  addDial(docA, 'https://after-huge.example/', 'AfterHuge');
  docA.updatedAt = new Date(Date.now() + 4000).toISOString();

  const syncA4 = await coordA.runFileSync(key, 'file');
  assert.equal(syncA4.ok, true, 'oversized wallpaper never fails sync');
  assert.match(syncA4.wallpaperNote ?? '', /too large to sync/i);
  assert.match(syncA4.wallpaperNote ?? '', /1\.5 MB/i);
  assert.match(stateA.status.wallpaperNote ?? '', /1\.5 MB/i);

  const bImageKeyBefore = docB.settings.wallpaper.imageKey;
  const syncB4 = await coordB.runFileSync(key, 'file');
  assert.equal(syncB4.ok, true);
  assert.ok(docB.dials.some((d) => d.title === 'AfterHuge'), 'dials still synced when wallpaper was oversized');
  assert.equal(docB.settings.wallpaper.imageKey, bImageKeyBefore, 'B kept its existing wallpaper untouched');
  assert.equal(docB.settings.wallpaper.avgColor, '#336699');

  // 5) Old 1.2.0 envelope without wallpaperSynced/wallpaperBlob still decrypts and merges without wiping receiver wallpaper.
  const legacyDoc = createDefaultDoc(false);
  addDial(legacyDoc, 'https://from-120.example/', 'From120');
  legacyDoc.settings.wallpaper.mode = 'preset';
  legacyDoc.settings.wallpaper.presetId = 'quiet-dusk';
  const legacyPayload = await buildSyncPayload(legacyDoc);
  delete legacyPayload.wallpaperSynced;
  delete legacyPayload.wallpaperBlob;
  const legacyEnv = await encryptSyncPayload(canonicalStringify(legacyPayload), key, {
    generation: stateB.lastGeneration + 1,
    deviceId: 'old-120-dev',
  });
  fileBox.text = JSON.stringify(legacyEnv, null, 2);

  const syncB5 = await coordB.runFileSync(key, 'file');
  assert.equal(syncB5.ok, true, '1.2.0 envelope without wallpaper fields merges cleanly');
  assert.ok(docB.dials.some((d) => d.title === 'From120'), '1.2.0 dial merged');
  assert.equal(docB.settings.wallpaper.mode, 'image', '1.2.0 envelope did not clobber 1.3.0 wallpaper');
  assert.equal(docB.settings.wallpaper.imageKey, bImageKeyBefore);
});

test('false settings conflicts never appear for identical settings, first-run defaults, timestamp-only changes, or single-side edits; real conflicts still report accurately', async (t) => {
  const { computeBaseSnapshot, mergeDocuments } = await import('../.test-build/sync/merge.js');

  await t.test('2a: two profiles with identical settings (even with different timestamps, onboardingCompleted, lastExportAt, or omitted defaults) produce zero settings conflicts', async () => {
    const docA = createDefaultDoc(false);
    docA.settings.columns = 8;
    docA.settings.rows = 5;
    docA.settings.iconSize = 72;
    docA.settings.spacing = 20;
    docA.settings.hoverGlowColor = '#ff5500';
    docA.settings.sidebarMode = 'always';
    docA.settings.searchEngineId = 'duckduckgo';
    docA.settings.theme = 'light';
    docA.settings.onboardingCompleted = true;
    docA.settings.lastExportAt = '2026-12-20T10:00:00.000Z';
    docA.updatedAt = '2026-12-26T10:00:00.000Z';

    const docB = structuredClone(docA);
    docB.deviceId = 'device-b';
    docB.settings.onboardingCompleted = false;
    docB.settings.lastExportAt = null;
    // Simulate older profile omitting optional default fields.
    delete docB.settings.focusMode;
    delete docB.settings.weekStart;
    delete docB.settings.todoSort;
    delete docB.settings.todoCompletedCollapsed;
    docB.updatedAt = '2026-12-26T12:00:00.000Z';

    const mergedNoBase = await mergeDocuments(docB, docA, null);
    assert.deepEqual(
      mergedNoBase.report.conflicts.filter((c) => c.kind === 'settings'),
      [],
      'identical settings with different timestamps and omitted defaults produce zero conflicts without base',
    );

    const base = await computeBaseSnapshot(docA, 1);
    const mergedWithBase = await mergeDocuments(docB, docA, base);
    assert.deepEqual(
      mergedWithBase.report.conflicts.filter((c) => c.kind === 'settings'),
      [],
      'identical settings with different timestamps produce zero conflicts with base',
    );
  });

  await t.test('2b: first sync (base null) between untouched default browser and customized browser adopts remote settings with ZERO settings conflicts', async () => {
    const thorium = createDefaultDoc(false);
    thorium.settings.columns = 8;
    thorium.settings.rows = 5;
    thorium.settings.iconSize = 72;
    thorium.settings.spacing = 20;
    thorium.settings.hoverGlowColor = '#ff5500';
    thorium.settings.sidebarMode = 'always';
    thorium.settings.searchEngineId = 'duckduckgo';
    thorium.settings.theme = 'light';
    thorium.updatedAt = '2026-12-26T11:00:00.000Z';

    const edge = createDefaultDoc(false);
    edge.updatedAt = '2026-12-26T10:00:00.000Z';

    const res = await mergeDocuments(edge, thorium, null);
    assert.deepEqual(
      res.report.conflicts.filter((c) => c.kind === 'settings'),
      [],
      'first sync against untouched defaults must report zero settings conflicts',
    );
    assert.equal(res.doc.settings.columns, 8);
    assert.equal(res.doc.settings.rows, 5);
    assert.equal(res.doc.settings.iconSize, 72);
    assert.equal(res.doc.settings.spacing, 20);
    assert.equal(res.doc.settings.hoverGlowColor, '#ff5500');
    assert.equal(res.doc.settings.sidebarMode, 'always');
    assert.equal(res.doc.settings.searchEngineId, 'duckduckgo');
    assert.equal(res.doc.settings.theme, 'light');
  });

  await t.test('2c: one side edit from base (even if other side bumped timestamp or touched sync-local fields) has zero conflicts and keeps edit', async () => {
    const baseDoc = createDefaultDoc(false);
    baseDoc.settings.columns = 7;
    baseDoc.settings.theme = 'dark';
    baseDoc.updatedAt = '2026-12-26T09:00:00.000Z';
    const base = await computeBaseSnapshot(baseDoc, 1);

    const local = structuredClone(baseDoc);
    // Local only touched timestamp + device-local onboardingCompleted/lastExportAt.
    local.settings.onboardingCompleted = true;
    local.settings.lastExportAt = '2026-12-26T12:30:00.000Z';
    local.updatedAt = '2026-12-26T12:30:00.000Z';

    const remote = structuredClone(baseDoc);
    remote.settings.columns = 9;
    remote.settings.hoverGlowColor = '#00aa88';
    remote.updatedAt = '2026-12-26T11:00:00.000Z'; // Even older doc timestamp!

    const res = await mergeDocuments(local, remote, base);
    assert.equal(res.doc.settings.columns, 9, 'remote single-side edit kept');
    assert.equal(res.doc.settings.hoverGlowColor, '#00aa88', 'remote single-side glow edit kept');
    assert.equal(res.doc.settings.theme, 'dark');
    assert.deepEqual(
      res.report.conflicts.filter((c) => c.kind === 'settings'),
      [],
      'one-side setting edits report zero conflicts',
    );
  });

  await t.test('2d: both sides edit the same setting differently -> exactly 1 real conflict kept newer; untouched and single-side settings omitted from conflicts', async () => {
    const baseDoc = createDefaultDoc(false);
    baseDoc.settings.columns = 6;
    baseDoc.settings.rows = 3;
    baseDoc.settings.theme = 'system';
    baseDoc.updatedAt = '2026-12-26T09:00:00.000Z';
    const base = await computeBaseSnapshot(baseDoc, 1);

    const local = structuredClone(baseDoc);
    local.settings.columns = 5; // edited on both -> older
    local.settings.rows = 4;    // edited only locally -> not a conflict
    local.updatedAt = '2026-12-26T10:00:00.000Z';

    const remote = structuredClone(baseDoc);
    remote.settings.columns = 9;  // edited on both -> newer wins
    remote.settings.theme = 'light'; // edited only remotely -> not a conflict
    remote.updatedAt = '2026-12-26T11:00:00.000Z';

    const res = await mergeDocuments(local, remote, base);
    assert.equal(res.doc.settings.columns, 9, 'newer remote edit wins true conflict');
    assert.equal(res.doc.settings.rows, 4, 'local-only edit preserved');
    assert.equal(res.doc.settings.theme, 'light', 'remote-only edit adopted');
    const settingsConflicts = res.report.conflicts.filter((c) => c.kind === 'settings');
    assert.equal(settingsConflicts.length, 1, 'report lists ONLY the single real conflict');
    assert.equal(settingsConflicts[0].id, 'columns');
    assert.equal(settingsConflicts[0].kept, 'remote');
    assert.equal(res.report.conflictsKeptRemote, 1);
    assert.equal(res.report.conflictsKeptLocal, 0);

    // Also verify first-sync (base null) when BOTH sides customized columns to different non-default values,
    // while only one side customized theme (from default): ONLY columns conflicts!
    const customA = createDefaultDoc(false);
    customA.settings.columns = 5; // non-default
    customA.updatedAt = '2026-12-26T10:00:00.000Z';
    const customB = createDefaultDoc(false);
    customB.settings.columns = 9; // different non-default
    customB.settings.theme = 'light'; // single-side non-default
    customB.updatedAt = '2026-12-26T11:00:00.000Z';

    const firstRes = await mergeDocuments(customA, customB, null);
    assert.equal(firstRes.doc.settings.columns, 9);
    assert.equal(firstRes.doc.settings.theme, 'light');
    const firstConflicts = firstRes.report.conflicts.filter((c) => c.kind === 'settings');
    assert.equal(firstConflicts.length, 1, 'base-null conflict lists only the setting customized on both sides');
    assert.equal(firstConflicts[0].id, 'columns');
    assert.equal(firstConflicts[0].kept, 'remote');
  });

  await t.test('2e: end-to-end two-browser coordinator sync (identical profiles and default vs custom) reports zero settings conflicts', async () => {
    const { createSyncCoordinator } = await import('../.test-build/sync/coordinator.js');
    const key = await getKeyMaterial();
    const fileBox = { text: '' };
    const makeHandle = () => ({
      name: 'sync.json',
      async queryPermission() { return 'granted'; },
      async requestPermission() { return 'granted'; },
      async getFile() { return new File([fileBox.text], 'sync.json', { type: 'application/json' }); },
      async createWritable() {
        let buf = '';
        return { async write(d) { buf = String(d); }, async close() { fileBox.text = buf; } };
      },
    });

    let docThorium = createDefaultDoc(false);
    docThorium.settings.columns = 8;
    docThorium.settings.rows = 5;
    docThorium.settings.iconSize = 72;
    docThorium.settings.spacing = 20;
    docThorium.settings.hoverGlowColor = '#ff5500';
    docThorium.settings.sidebarMode = 'always';
    docThorium.settings.searchEngineId = 'duckduckgo';
    docThorium.settings.theme = 'light';
    docThorium.updatedAt = new Date(Date.now() + 2000).toISOString();

    let docEdge = createDefaultDoc(false);
    let stT = { ...createEmptySyncState(), fileEnabled: true };
    let stE = { ...createEmptySyncState(), fileEnabled: true };

    const cT = createSyncCoordinator({
      getDoc: () => docThorium,
      replaceDoc: async (d) => { docThorium = d; return true; },
      getHandle: async () => makeHandle(),
      loadState: async () => stT,
      saveState: async (s) => { stT = s; },
      getKeyMaterial: async () => key,
    });
    const cE = createSyncCoordinator({
      getDoc: () => docEdge,
      replaceDoc: async (d) => { docEdge = d; return true; },
      getHandle: async () => makeHandle(),
      loadState: async () => stE,
      saveState: async (s) => { stE = s; },
      getKeyMaterial: async () => key,
    });

    assert.equal((await cT.runFileSync(key, 'file')).ok, true);
    const edgeFirst = await cE.runFileSync(key, 'file', { firstSyncMode: 'merge' });
    assert.equal(edgeFirst.ok, true);
    assert.deepEqual(
      edgeFirst.report?.conflicts.filter((c) => c.kind === 'settings') ?? [],
      [],
      'Edge first-sync merge report shows zero settings conflicts',
    );
    assert.equal(docEdge.settings.columns, 8);
    assert.equal(docEdge.settings.theme, 'light');

    // Follow-up sync with identical settings also shows zero settings conflicts.
    const tSecond = await cT.runFileSync(key, 'file');
    assert.equal(tSecond.ok, true);
    assert.deepEqual(tSecond.report?.conflicts.filter((c) => c.kind === 'settings') ?? [], []);
  });
});

test('inbound sync payload strips unhashed direct iconData and enforces icon cap', async () => {
  const doc = createDefaultDoc(false);
  const d = addDial(doc, 'https://direct-icon.example/', 'DirectIcon');
  const payload = await buildSyncPayload(doc);
  payload.doc.dials = payload.doc.dials.map((item) =>
    item.id === d.id
      ? { ...item, iconType: 'upload', iconData: `data:image/png;base64,${'A'.repeat(100_000)}` }
      : item,
  );
  const hydrated = await hydrateAndValidateSyncPayload(payload);
  assert.equal(hydrated.ok, true);
  const hydratedDial = hydrated.doc.dials.find((x) => x.id === d.id);
  assert.equal(hydratedDial?.iconData, undefined, 'oversized direct iconData on inbound sync dial must be stripped');
});

test('merge retains newest tombstones past 500 items and keeps deleted cities and custom engines deleted after unrelated offline edits', async () => {
  const local = createDefaultDoc(false);
  const remote = createDefaultDoc(false);
  local.dials = [];
  remote.dials = [];
  local.tombstones = Array.from({ length: 500 }, (_, i) => ({
    id: `old-d-${i}`,
    kind: 'dial',
    deletedAt: 1000 + i,
  }));
  const newestNoteTomb = { id: 'note-newest', kind: 'note', deletedAt: 999_999 };
  remote.tombstones = [newestNoteTomb];
  const mergedTombs = await mergeDocuments(local, remote, null, { now: 1_000_000 });
  assert.ok(
    mergedTombs.doc.tombstones.some((t) => t.id === 'note-newest' && t.kind === 'note'),
    'newest note tombstone must survive the 500-item tombstone cap',
  );

  // Offline peer has city and custom engine in its base snapshot, adds an unrelated dial later
  // (bumping local doc updatedAt above deletion timestamps), and merges without proven ancestry.
  const offlineA = createDefaultDoc(false);
  offlineA.weatherCities = [{ id: 'city-lisbon', name: 'Lisbon', latitude: 38.7, longitude: -9.1 }];
  offlineA.settings.customEngines = [{ id: 'ce-kagi', name: 'Kagi', urlTemplate: 'https://kagi.com/search?q=%s', color: '#38a8b8' }];
  offlineA.updatedAt = new Date(5000).toISOString();
  const priorBaseA = await computeBaseSnapshot(offlineA, 1);
  // Offline A adds an unrelated dial at T=9000 (later than deletions at T=7000).
  addDial(offlineA, 'https://unrelated-offline.example/', 'Unrelated');
  offlineA.updatedAt = new Date(9000).toISOString();

  const remoteB = createDefaultDoc(false);
  remoteB.weatherCities = [];
  remoteB.settings.customEngines = [];
  remoteB.tombstones = [
    { id: 'city-lisbon', kind: 'weatherCity', deletedAt: 7000 },
    { id: 'ce-kagi', kind: 'customEngine', deletedAt: 7000 },
  ];
  remoteB.updatedAt = new Date(8000).toISOString();

  const mergedDel = await mergeDocuments(offlineA, remoteB, null, {
    now: 10_000,
    hadPriorBase: true,
    priorBase: priorBaseA,
  });
  assert.equal(mergedDel.doc.weatherCities.length, 0, 'deleted weather city must not resurrect after an unrelated offline dial edit');
  assert.equal(mergedDel.doc.settings.customEngines.length, 0, 'deleted custom engine must not resurrect after an unrelated offline dial edit');
  assert.ok(mergedDel.doc.dials.some((d) => d.title === 'Unrelated'), 'unrelated offline dial edit survives');
});

test('reordering dials, folders, or to-dos does not bump updatedAt on shifted siblings', async () => {
  const { reorderFolder } = await import('../.test-build/data/ops.js');
  const { reorderTodo } = await import('../.test-build/data/todos.js');

  const doc = createDefaultDoc(false);
  doc.dials = [
    { id: 'd1', title: 'One', url: 'https://1.example/', folderId: null, position: 0, iconType: 'letter', createdAt: 1000, updatedAt: 1000 },
    { id: 'd2', title: 'Two', url: 'https://2.example/', folderId: null, position: 1, iconType: 'letter', createdAt: 1000, updatedAt: 1000 },
    { id: 'd3', title: 'Three', url: 'https://3.example/', folderId: null, position: 2, iconType: 'letter', createdAt: 1000, updatedAt: 1000 },
  ];
  const base = await computeBaseSnapshot(doc, 1);

  const remote = structuredClone(doc);
  remote.dials = remote.dials.filter((d) => d.id !== 'd1');
  remote.tombstones.push({ id: 'd1', kind: 'dial', deletedAt: 2000 });
  remote.dials.find((d) => d.id === 'd2').title = 'TwoRenamed';
  remote.dials.find((d) => d.id === 'd2').updatedAt = 2000;

  reorderRootDial(doc, 'd3', 0);
  assert.equal(doc.dials.find((d) => d.id === 'd1').updatedAt, 1000, 'shifted dial d1 updatedAt stays untouched');
  assert.equal(doc.dials.find((d) => d.id === 'd2').updatedAt, 1000, 'shifted dial d2 updatedAt stays untouched');

  const merged = await mergeDocuments(doc, remote, base, { now: 5000 });
  assert.equal(merged.doc.dials.some((d) => d.id === 'd1'), false, 'remotely deleted sibling stays deleted after reorder');
  assert.equal(merged.doc.dials.find((d) => d.id === 'd2')?.title, 'TwoRenamed', 'remote sibling rename survives local reorder');

  doc.folders = [
    { id: 'f1', title: 'F1', position: 0, updatedAt: 1000 },
    { id: 'f2', title: 'F2', position: 1, updatedAt: 1000 },
  ];
  reorderFolder(doc, 'f2', 0);
  assert.equal(doc.folders.find((f) => f.id === 'f1').updatedAt, 1000, 'shifted folder updatedAt stays untouched');

  doc.todos = [
    { id: 't1', text: 'T1', done: false, position: 0, createdAt: 1000, updatedAt: 1000, dueDate: null },
    { id: 't2', text: 'T2', done: false, position: 1, createdAt: 1000, updatedAt: 1000, dueDate: null },
  ];
  reorderTodo(doc, 't2', 't1');
  assert.equal(doc.todos.find((t) => t.id === 't1').updatedAt, 1000, 'shifted todo updatedAt stays untouched');
});

test('mergeAncestorHashes interleaves lists so remote branch ancestors survive, and KDF upper cap is enforced', async () => {
  const { mergeAncestorHashes } = await import('../.test-build/sync/engine.js');
  const local = Array.from({ length: 64 }, (_, i) => `l${String(i).padStart(2, '0')}${'a'.repeat(16)}`);
  const remote = Array.from({ length: 8 }, (_, i) => `r${String(i).padStart(2, '0')}${'b'.repeat(16)}`);
  const merged = mergeAncestorHashes(local, remote);
  assert.equal(merged.length, 64);
  assert.ok(merged.includes(remote[0]), 'newest remote ancestor must survive even when local already has 64 entries');

  const key = await getKeyMaterial();
  await assert.rejects(
    () => encryptSyncPayload('{}', { ...key, iterations: 99_999_999 }, { generation: 1, deviceId: 'dev-a' }),
    /at most/i,
  );
});

test('1.2.0 base lacking iconShadow does not raise a false conflict when local iconShadow is default', async () => {
  const local = createDefaultDoc(false);
  const remote = createDefaultDoc(false);
  local.updatedAt = '2026-06-02T00:00:00.000Z';
  remote.updatedAt = '2026-06-01T00:00:00.000Z';
  local.settings.iconShadow = true;
  remote.settings.iconShadow = false;
  const base = await computeBaseSnapshot(local, 1);
  delete base.settingsFields.iconShadow;
  const merged = await mergeDocuments(local, remote, base, { now: Date.parse('2026-06-03T00:00:00.000Z') });
  assert.equal(
    merged.report.conflicts.some((c) => c.kind === 'settings' && c.id === 'iconShadow'),
    false,
    'untouched default iconShadow against a 1.2.0 base lacking iconShadow must accept remote toggle cleanly without conflict',
  );
  assert.equal(merged.doc.settings.iconShadow, false);
});

test('asymmetric divergence without proven base keeps locally deleted weatherCities and customEngines deleted and uses null-prototype hash maps', async () => {
  const baseDoc = createDefaultDoc(false);
  baseDoc.weatherCities = [{ id: 'city-1', name: 'Lisbon', latitude: 38.7, longitude: -9.1 }];
  baseDoc.settings.customEngines = [{ id: 'eng-1', name: 'Kagi', urlTemplate: 'https://kagi.example/?q=%s', color: '#4F8DF7' }];
  const priorBase = await computeBaseSnapshot(baseDoc, 1);
  assert.equal(Object.getPrototypeOf(priorBase.customEngines), null, 'customEngines hash map uses null prototype');
  assert.equal(Object.getPrototypeOf(priorBase.weatherCities), null, 'weatherCities hash map uses null prototype');

  const localDoc = structuredClone(baseDoc);
  localDoc.weatherCities = [];
  localDoc.settings.customEngines = [];
  localDoc.tombstones.push(
    { id: 'city-1', kind: 'weatherCity', deletedAt: 1000 },
    { id: 'eng-1', kind: 'customEngine', deletedAt: 1000 },
  );
  localDoc.updatedAt = new Date(1000).toISOString();

  const remoteDoc = structuredClone(baseDoc);
  addDial(remoteDoc, 'https://unrelated-remote.example/', 'Unrelated');
  remoteDoc.updatedAt = new Date(2000).toISOString();

  const merged = await mergeDocuments(localDoc, remoteDoc, null, {
    hadPriorBase: true,
    priorBase,
    now: 3000,
  });
  assert.equal(merged.doc.weatherCities.length, 0, 'locally deleted weatherCity must not resurrect on asymmetric divergence');
  assert.equal(merged.doc.settings.customEngines.length, 0, 'locally deleted customEngine must not resurrect on asymmetric divergence');
});
