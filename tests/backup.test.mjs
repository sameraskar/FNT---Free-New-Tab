import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDefaultDoc } from '../.test-build/data/defaults.js';
import { exportDoc, importDoc } from '../.test-build/data/backup.js';
import { validateDoc, normalizeForCompare } from '../.test-build/data/doc.js';
import { addDial } from '../.test-build/data/ops.js';

function sampleDoc() {
  const doc = createDefaultDoc();
  addDial(doc, 'https://example.org/one', 'One');
  doc.todos.push({ id: 't1', text: 'Ship it', done: false, position: 0, createdAt: Date.now(), updatedAt: Date.now(), dueDate: null });
  doc.notes.push({ id: 'n1', title: 'Note', body: 'Body text', updatedAt: Date.now() });
  return doc;
}

test('plain export and import round-trip identically', async () => {
  const doc = sampleDoc();
  const text = await exportDoc(doc);
  const result = await importDoc(text);
  assert.equal(result.ok, true);
  assert.equal(normalizeForCompare(result.doc), normalizeForCompare(doc));
});

test('encrypted export is unreadable without the passphrase and imports with it', async () => {
  const doc = sampleDoc();
  const text = await exportDoc(doc, { passphrase: 'correct horse battery' });
  assert.ok(!text.includes('example.org'), 'ciphertext must not contain plain URLs');
  assert.ok(!text.includes('"dials"'), 'ciphertext must not contain document keys');
  assert.ok(text.includes('"encrypted": true'));

  const missing = await importDoc(text);
  assert.equal(missing.ok, false);
  assert.equal(missing.encrypted, true);

  const wrong = await importDoc(text, 'wrong passphrase');
  assert.equal(wrong.ok, false);
  assert.match(wrong.error, /passphrase/i);

  const right = await importDoc(text, 'correct horse battery');
  assert.equal(right.ok, true);
  assert.equal(normalizeForCompare(right.doc), normalizeForCompare(doc));
});

test('import rejects foreign, malformed and legacy page files', async () => {
  assert.equal((await importDoc('not json')).ok, false);
  assert.equal((await importDoc(JSON.stringify({ app: 'Other', kind: 'backup' }))).ok, false);
  assert.equal((await importDoc(JSON.stringify({ app: 'Free New Tab', kind: 'backup', doc: { schemaVersion: 99 } }))).ok, false);
  const renamed = await importDoc(JSON.stringify({ app: 'Some Old Page', kind: 'backup', doc: sampleDoc() }));
  assert.equal(renamed.ok, true, 'backups from an older display name still import by shape');
  const other = await importDoc(JSON.stringify({ version: 'v2', data: { site: { sites: [] } } }));
  assert.equal(other.ok, false);
  assert.match(other.error, /another new tab page/);
});

test('validated import strips unknown folder references', () => {
  const doc = sampleDoc();
  const payload = JSON.parse(JSON.stringify(doc));
  payload.dials[0].folderId = 'nope';
  const checked = validateDoc(payload);
  assert.equal(checked.ok, true);
  assert.equal(checked.doc.dials[0].folderId, null);
});
