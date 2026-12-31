import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { createDefaultDoc } from '../.test-build/data/defaults.js';
import { createStorage } from '../.test-build/data/store.js';
import { loadAuthoritative, UnreadableDocumentError } from '../.test-build/data/authoritative.js';
import { migrateRawDoc, PRE_MIGRATION_BACKUP_PREFIX } from '../.test-build/data/migrate.js';
import {
  TOMBSTONE_MAX_AGE_MS,
  TOMBSTONE_MAX_COUNT,
  addDial,
  addFolder,
  addNote,
  addTodo,
  captureDialUndo,
  captureFolderUndo,
  captureNoteUndo,
  captureTodoUndo,
  deleteDial,
  deleteFolder,
  deleteNote,
  deleteTodo,
  pruneTombstones,
  recordTombstone,
  restoreDialUndo,
  restoreFolderUndo,
  restoreNoteUndo,
  restoreTodoUndo,
} from '../.test-build/data/ops.js';
import { MAX_ICON_DATA_URL_CHARS, enforceIconCap } from '../.test-build/data/icon-cap.js';
import { SNAPSHOT_MAX_CHARS, fitToBudget } from '../.test-build/data/snapshot.js';

const v108Fixture = JSON.parse(readFileSync(new URL('./fixtures/doc-v1.0.8.json', import.meta.url), 'utf8'));

function withChromeStorage(initial, fn) {
  const values = structuredClone(initial);
  const previous = globalThis.chrome;
  globalThis.chrome = {
    runtime: { id: 'test-ext', sendMessage: async () => undefined, getURL: (p) => `https://newtab.test/${p}` },
    storage: {
      local: {
        get: async (key) => {
          if (typeof key === 'string') return key in values ? { [key]: structuredClone(values[key]) } : {};
          return structuredClone(values);
        },
        set: async (obj) => {
          for (const [k, v] of Object.entries(obj)) values[k] = structuredClone(v);
        },
        remove: async (key) => {
          delete values[key];
        },
      },
    },
  };
  return Promise.resolve()
    .then(() => fn({ values, adapter: createStorage() }))
    .finally(() => {
      globalThis.chrome = previous;
    });
}

test('migrates a real 1.0.8 fixture to v2, stores pre-migration backup, and marks onboarding completed', async () => {
  const beforeRaw = JSON.stringify(v108Fixture);
  await withChromeStorage({ 'doc.v1': v108Fixture }, async ({ values, adapter }) => {
    const loaded = await loadAuthoritative(adapter);
    assert.equal(loaded.migratedFrom, 1);
    assert.equal(loaded.isFreshInstall, false);
    assert.equal(loaded.doc.schemaVersion, 2);
    assert.equal(loaded.doc.settings.onboardingCompleted, true, 'upgraders skip onboarding');
    assert.equal(loaded.doc.settings.wallpaper.avgColor, '#18231f', 'moss-light avgColor inferred');
    assert.deepEqual(loaded.doc.tombstones, []);
    assert.equal(loaded.doc.dials.length, 2);
    assert.equal(loaded.doc.dials[0].updatedAt, 1760000000000);
    assert.equal(loaded.doc.folders[0].updatedAt, Date.parse('2026-12-18T12:00:00.000Z'));
    assert.equal(loaded.doc.todos[0].updatedAt, 1760000020000);
    assert.equal(loaded.doc.notes[0].body, 'Must survive migration unchanged.');

    // Pre-migration backup exists verbatim.
    const backup = values[`${PRE_MIGRATION_BACKUP_PREFIX}v1`];
    assert.ok(backup, 'pre-migration backup stored');
    assert.equal(JSON.stringify(backup.raw), beforeRaw, 'backup matches original v1.0.8 doc');
    // Input fixture itself was never mutated.
    assert.equal(values['doc.v1'].schemaVersion, 1);
  });
});

test('corrupt v1 document fails migration, leaves original untouched, and throws UnreadableDocumentError', async () => {
  const corrupt = { schemaVersion: 1, dials: 'not-an-array', folders: [] };
  const direct = migrateRawDoc(corrupt);
  assert.equal(direct.ok, false);

  await withChromeStorage({ 'doc.v1': corrupt }, async ({ values, adapter }) => {
    await assert.rejects(
      () => loadAuthoritative(adapter),
      (err) => err instanceof UnreadableDocumentError && err.raw.dials === 'not-an-array',
    );
    assert.deepEqual(values['doc.v1'], corrupt, 'corrupt original document untouched');
  });
});

test('if saving the pre-migration backup fails, migration does not run', async () => {
  const prev = globalThis.chrome;
  const original = structuredClone(v108Fixture);
  globalThis.chrome = {
    runtime: { id: 'test-ext', getURL: (p) => `https://newtab.test/${p}` },
    storage: {
      local: {
        get: async () => ({ 'doc.v1': structuredClone(original) }),
        set: async () => { throw new Error('disk full'); },
        remove: async () => undefined,
      },
    },
  };
  try {
    const adapter = createStorage();
    await assert.rejects(
      () => loadAuthoritative(adapter),
      (err) => err instanceof UnreadableDocumentError && /pre-migration backup/i.test(err.message),
    );
  } finally {
    globalThis.chrome = prev;
  }
});

test('tombstones are recorded on delete, pruned by age and cap, and stripped from snapshots', () => {
  const doc = createDefaultDoc(false);
  const now = 2_000_000_000_000;
  const dial = addDial(doc, 'https://example.com', 'Example');
  deleteDial(doc, dial.id, now);
  assert.equal(doc.tombstones.length, 1);
  assert.equal(doc.tombstones[0].kind, 'dial');
  assert.equal(doc.tombstones[0].id, dial.id);

  // Age pruning (> 90 days)
  doc.tombstones.push({ id: 'old-1', kind: 'note', deletedAt: now - TOMBSTONE_MAX_AGE_MS - 1000 });
  pruneTombstones(doc, now);
  assert.equal(doc.tombstones.some((t) => t.id === 'old-1'), false);

  // Count cap (<= 500)
  for (let i = 0; i < TOMBSTONE_MAX_COUNT + 40; i += 1) {
    recordTombstone(doc, 'todo', `t-${i}`, now + i);
  }
  assert.equal(doc.tombstones.length, TOMBSTONE_MAX_COUNT);

  // Never included in boot snapshot
  const fitted = fitToBudget(doc);
  assert.deepEqual(fitted.doc.tombstones, []);
});

test('undo restores dial, folder (keepDials true and false), todo and note exactly', () => {
  const doc = createDefaultDoc(false);

  // 1. Dial
  const d1 = addDial(doc, 'https://one.example', 'One');
  const d2 = addDial(doc, 'https://two.example', 'Two');
  const dialSnap = captureDialUndo(doc, d1.id);
  deleteDial(doc, d1.id);
  assert.equal(doc.dials.length, 1);
  assert.ok(doc.tombstones.some((t) => t.kind === 'dial' && t.id === d1.id));
  restoreDialUndo(doc, dialSnap);
  assert.equal(doc.dials.length, 2);
  assert.equal(doc.dials.find((d) => d.id === d1.id)?.position, 0);
  assert.equal(doc.tombstones.some((t) => t.id === d1.id), false);

  // 2a. Folder (keepDials: true)
  const folder = addFolder(doc, 'Work');
  doc.dials.find((d) => d.id === d2.id).folderId = folder.id;
  doc.dials.find((d) => d.id === d2.id).position = 0;
  const fKeepSnap = captureFolderUndo(doc, folder.id, true);
  deleteFolder(doc, folder.id, true);
  assert.equal(doc.folders.length, 0);
  assert.equal(doc.dials.find((d) => d.id === d2.id)?.folderId, null);
  restoreFolderUndo(doc, fKeepSnap);
  assert.equal(doc.folders.length, 1);
  assert.equal(doc.dials.find((d) => d.id === d2.id)?.folderId, folder.id);

  // 2b. Folder (keepDials: false)
  const fDropSnap = captureFolderUndo(doc, folder.id, false);
  deleteFolder(doc, folder.id, false);
  assert.equal(doc.folders.length, 0);
  assert.equal(doc.dials.some((d) => d.id === d2.id), false);
  restoreFolderUndo(doc, fDropSnap);
  assert.equal(doc.folders.length, 1);
  assert.equal(doc.dials.some((d) => d.id === d2.id && d.folderId === folder.id), true);

  // 3. To-do
  const t1 = addTodo(doc, 'First task');
  addTodo(doc, 'Second task');
  const todoSnap = captureTodoUndo(doc, t1.id);
  deleteTodo(doc, t1.id);
  assert.equal(doc.todos.length, 1);
  restoreTodoUndo(doc, todoSnap);
  assert.equal(doc.todos.length, 2);
  assert.equal(doc.todos[0].id, t1.id);
  assert.equal(doc.tombstones.some((t) => t.kind === 'todo' && t.id === t1.id), false);

  // 4. Note
  const n1 = addNote(doc);
  n1.title = 'Keep me';
  n1.body = 'Exact body';
  const noteSnap = captureNoteUndo(doc, n1.id);
  deleteNote(doc, n1.id);
  assert.equal(doc.notes.length, 0);
  restoreNoteUndo(doc, noteSnap);
  assert.equal(doc.notes.length, 1);
  assert.equal(doc.notes[0].title, 'Keep me');
  assert.equal(doc.notes[0].body, 'Exact body');
  assert.equal(doc.tombstones.some((t) => t.kind === 'note' && t.id === n1.id), false);
});

test('enforceIconCap rejects oversized icons when resizing fails or is unavailable', async () => {
  const small = 'data:image/png;base64,AAAA';
  const huge = `data:image/png;base64,${'B'.repeat(MAX_ICON_DATA_URL_CHARS + 5000)}`;

  assert.equal(await enforceIconCap(small), small);
  assert.equal(await enforceIconCap(huge), null, 'no resizer means oversized icon is rejected');
  assert.equal(await enforceIconCap(huge, async () => huge), null, 'resizer returning oversized is rejected');
  assert.equal(await enforceIconCap(huge, async () => small), small, 'resizer shrinking within cap succeeds');
  assert.equal(await enforceIconCap('https://evil.example/a.png'), null, 'remote URLs rejected');
});

test('100-dial profile with capped icons fits safely under snapshot quota with thumbnails intact', () => {
  const doc = createDefaultDoc(false);
  const cappedIcon = `data:image/png;base64,${'I'.repeat(28_000)}`;
  const thumb = `data:image/png;base64,${'T'.repeat(2_000)}`;
  for (let i = 0; i < 100; i += 1) {
    doc.dials.push({
      id: `d-${i}`,
      title: `Dial ${i}`,
      url: `https://dial-${i}.example/`,
      folderId: null,
      position: i,
      iconType: 'upload',
      iconData: cappedIcon,
      iconThumb: thumb,
      iconSource: 'user',
      color: '#4F8DF7',
      createdAt: i,
      updatedAt: i,
    });
  }
  const { doc: fitted, trimmed } = fitToBudget(doc);
  const serialized = JSON.stringify(fitted);
  assert.ok(serialized.length <= SNAPSHOT_MAX_CHARS, `snapshot ${serialized.length} <= ${SNAPSHOT_MAX_CHARS}`);
  assert.ok(trimmed > 0, 'largest full icons trimmed to stay under quota');
  assert.equal(fitted.dials.length, 100, 'all 100 dials preserved');
  assert.ok(fitted.dials.every((d) => d.iconThumb === thumb), 'all 100 thumbnails preserved');
});

test('wallpaper average colour paints synchronously before IndexedDB blob resolves', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="wallpaper"><div class="wp-layer"></div><div class="wp-dim"></div><div class="wp-glow"></div></div></body></html>');
  const prevDoc = globalThis.document;
  globalThis.document = dom.window.document;
  const { applyWallpaper } = await import('../.test-build/ui/wallpaper.js');
  try {
    const settings = createDefaultDoc().settings;
    settings.wallpaper.mode = 'image';
    settings.wallpaper.imageKey = 'wallpaper-123';
    settings.wallpaper.avgColor = '#2a3b4c';

    let releaseBlob;
    const pendingBlob = new Promise((r) => { releaseBlob = r; });
    const wpPromise = applyWallpaper(settings, { getBlob: () => pendingBlob });

    // Before awaiting the IndexedDB blob, avgColor is already painted!
    const layer = dom.window.document.querySelector('.wp-layer');
    assert.match(layer.style.backgroundColor, /(#2a3b4c|rgb\(42,\s*59,\s*76\))/i);

    releaseBlob(null);
    await wpPromise;
  } finally {
    globalThis.document = prevDoc;
  }
});

test('showUndoToast is keyboard accessible, replaces prior toast, and clears callback on expiry', async () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>');
  const prevDoc = globalThis.document;
  globalThis.document = dom.window.document;
  const { showUndoToast } = await import('../.test-build/ui/dom.js');
  try {
    let firstUndo = 0;
    let secondUndo = 0;
    showUndoToast('First deleted', () => { firstUndo += 1; }, 500);
    showUndoToast('Second deleted', () => { secondUndo += 1; }, 40);

    const toastEl = dom.window.document.querySelector('.toast');
    assert.equal(toastEl.getAttribute('role'), 'status');
    assert.equal(toastEl.getAttribute('aria-live'), 'polite');
    const btn = toastEl.querySelector('button.toast-undo-btn');
    assert.ok(btn, 'undo button present');
    assert.equal(btn.getAttribute('type'), 'button');
    assert.match(toastEl.textContent, /Second deleted/);

    // Let it expire cleanly.
    await new Promise((r) => setTimeout(r, 80));
    btn.click();
    assert.equal(firstUndo, 0);
    assert.equal(secondUndo, 0, 'expired undo cannot fire');

    // Fresh undo fires once.
    showUndoToast('Third deleted', () => { secondUndo += 1; }, 500);
    const btn2 = dom.window.document.querySelector('.toast button.toast-undo-btn');
    btn2.click();
    btn2.click();
    assert.equal(secondUndo, 1, 'undo fires at most once');
  } finally {
    globalThis.document = prevDoc;
  }
});

test('readAllPreserved surfaces pre-migration backup copies so users can inspect or delete them', async () => {
  const { createStorage } = await import('../.test-build/data/store.js');
  const g = globalThis;
  const savedChrome = g.chrome;
  const data = {};
  g.chrome = {
    storage: {
      local: {
        async get(k) {
          if (k === null || k === undefined) return structuredClone(data);
          return { [k]: structuredClone(data[k]) };
        },
        async set(obj) { Object.assign(data, structuredClone(obj)); },
        async remove(k) { delete data[k]; },
      },
    },
  };
  try {
    const adapter = createStorage();
    await adapter.savePreMigrationBackup(1, { schemaVersion: 1, dials: [{ id: 'old-1' }] });
    const all = await adapter.readAllPreserved();
    assert.equal(all.length, 1, 'pre-migration backup must appear in readAllPreserved');
    assert.match(all[0].error, /pre-migration/i);
    const removed = await adapter.clearPreserved();
    assert.equal(removed, 1, 'clearPreserved deletes the surfaced pre-migration backup');
    assert.equal((await adapter.readAllPreserved()).length, 0);
  } finally {
    g.chrome = savedChrome;
  }
});
