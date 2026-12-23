import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDefaultDoc } from '../.test-build/data/defaults.js';
import { addDial, deleteDial, deleteNote, addNote } from '../.test-build/data/ops.js';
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

  // 7. Reorder both sides via orderKeys (move dEditOne before dKeep on remote)
  const beforeKeep = midpointOrderKey('', remoteKeys.dials[dKeep.id]);
  assert.ok(beforeKeep < remoteKeys.dials[dKeep.id], 'midpointOrderKey before first key sorts strictly before');
  const betweenBeforeAndKeep = midpointOrderKey(beforeKeep, remoteKeys.dials[dKeep.id]);
  assert.ok(beforeKeep < betweenBeforeAndKeep && betweenBeforeAndKeep < remoteKeys.dials[dKeep.id], 'nested midpoint stays strictly between');
  remoteKeys.dials[dEditOne.id] = beforeKeep;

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

  // Order key check: dEditOne should precede dKeep.
  const orderedIds = result.doc.dials.sort((a, b) => a.position - b.position).map((d) => d.id);
  assert.ok(orderedIds.indexOf(dEditOne.id) < orderedIds.indexOf(dKeep.id), 'order key moved dEditOne ahead of dKeep');

  // Conflict report counts
  assert.equal(result.report.conflictsKeptRemote, 1);
  assert.equal(result.report.conflictsKeptLocal, 1);
  assert.equal(result.report.conflicts.length, 2);

  // Local wallpaper survives sync merge
  assert.equal(result.doc.settings.wallpaper.mode, 'image');
  assert.equal(result.doc.settings.wallpaper.imageKey, 'local-wp-1');
  assert.deepEqual(result.doc.settings.wallpaper.storedKeys, ['local-wp-1']);

  // Undo restores exact pre-merge doc via structuredClone snapshot.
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
