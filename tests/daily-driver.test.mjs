import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { JSDOM } from 'jsdom';
import { createDefaultDoc } from '../.test-build/data/defaults.js';
import { validateDoc } from '../.test-build/data/doc.js';
import {
  classifyDueDate,
  formatDueDateLabel,
  isInCurrentWeek,
  partitionTodos,
  reorderTodo,
  sortTodos,
} from '../.test-build/data/todos.js';
import {
  collectionSlug,
  exportCollection,
  importCollectionAsFolder,
  parseCollectionFile,
} from '../.test-build/data/collections.js';
import { MAX_ICON_DATA_URL_CHARS } from '../.test-build/data/icon-cap.js';
import { cycleEngine, matchEnginePrefix } from '../.test-build/data/engines.js';
import { resolveTheme } from '../.test-build/data/theme.js';
import { backupAgeNudge } from '../.test-build/data/backup.js';
import { reclaimableWallpaperKeys, referencedWallpaperKeys } from '../.test-build/data/reclaim.js';
import { selectRotatedWallpaperKey } from '../.test-build/ui/wallpaper.js';

function walkSrc(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walkSrc(full, out);
    else if (full.endsWith('.ts')) out.push(full);
  }
  return out;
}

test('todo due dates classify overdue with non-colour text, sort, collapse completed, and respect weekStart', () => {
  // Sunday 2026-12-20
  const sunday = new Date(2026, 11, 20, 12, 0, 0);
  assert.equal(isInCurrentWeek('2026-12-19', sunday, 'monday'), true, 'Saturday is in the Monday-start week of Sunday');
  assert.equal(isInCurrentWeek('2026-12-21', sunday, 'monday'), false, 'Next Monday is next week');
  assert.equal(isInCurrentWeek('2026-12-19', sunday, 'sunday'), false, 'Saturday is previous week when week starts Sunday');
  assert.equal(isInCurrentWeek('2026-12-21', sunday, 'sunday'), true, 'Monday is in the Sunday-start week of Sunday');

  const overdueTodo = { id: '1', text: 'Tax', done: false, position: 0, createdAt: 1, updatedAt: 1, dueDate: '2026-12-18' };
  const todayTodo = { id: '2', text: 'Today', done: false, position: 1, createdAt: 2, updatedAt: 2, dueDate: '2026-12-20' };
  const laterTodo = { id: '3', text: 'Later', done: false, position: 2, createdAt: 3, updatedAt: 3, dueDate: '2026-12-29' };
  const noDateTodo = { id: '4', text: 'Someday', done: false, position: 3, createdAt: 4, updatedAt: 4, dueDate: null };
  const doneTodo = { id: '5', text: 'Finished', done: true, position: 4, createdAt: 5, updatedAt: 5, dueDate: '2026-12-10' };

  assert.equal(classifyDueDate(overdueTodo, sunday), 'overdue');
  assert.match(formatDueDateLabel(overdueTodo, sunday).label, /Overdue/i, 'overdue expressed in text, not colour alone');
  assert.equal(classifyDueDate(todayTodo, sunday), 'today');
  assert.match(formatDueDateLabel(todayTodo, sunday).label, /Due today/i);
  assert.equal(classifyDueDate(doneTodo, sunday), 'upcoming', 'completed items are not marked overdue');

  assert.deepEqual(
    sortTodos([noDateTodo, laterTodo, todayTodo, overdueTodo], 'dueDate').map((t) => t.id),
    ['1', '2', '3', '4'],
  );
  assert.deepEqual(
    sortTodos([overdueTodo, laterTodo, todayTodo], 'createdAt').map((t) => t.id),
    ['3', '2', '1'],
  );

  const parted = partitionTodos([doneTodo, noDateTodo, overdueTodo], 'dueDate');
  assert.deepEqual(parted.open.map((t) => t.id), ['1', '4']);
  assert.deepEqual(parted.completed.map((t) => t.id), ['5']);

  const doc = createDefaultDoc(false);
  doc.todos = [overdueTodo, todayTodo, laterTodo];
  reorderTodo(doc, '3', '1');
  assert.deepEqual(doc.todos.map((t) => t.id), ['3', '1', '2']);
  assert.deepEqual(doc.todos.map((t) => t.position), [0, 1, 2]);
});

test('collections export as validated JSON and import safely as a new folder', async () => {
  const doc = createDefaultDoc(false);
  const exported = exportCollection('Reading List', [
    { id: 'd1', title: 'MDN', url: 'https://developer.mozilla.org/', folderId: null, position: 0, iconType: 'letter', color: '#4F8DF7', createdAt: 1, updatedAt: 1 },
    { id: 'd2', title: 'Bad', url: 'javascript:alert(1)', folderId: null, position: 1, iconType: 'letter', createdAt: 1, updatedAt: 1 },
  ]);
  assert.equal(collectionSlug('Reading List'), 'reading-list');
  const parsedClean = parseCollectionFile(exported);
  assert.equal(parsedClean.ok, true);
  assert.equal(parsedClean.dials.length, 1);

  const res = await importCollectionAsFolder(parsedClean, 'Saved Reads', doc);
  assert.equal(res.added, 1);
  assert.equal(res.doc.folders.length, 1);
  assert.equal(res.doc.folders[0].title, 'Saved Reads');
  assert.equal(res.doc.dials[0].folderId, res.folder.id);

  // Hostile collection payload
  const hostile = '{"kind":"dial-collection","name":"Evil","dials":[{"title":"JS","url":"javascript:alert(1)"},{"title":"Ok","url":"https://ok.example/","iconData":"data:image/png;base64,' +
    'Z'.repeat(MAX_ICON_DATA_URL_CHARS + 500) +
    '"}],"__proto__":{"colPolluted":true}}';
  const parsedHostile = parseCollectionFile(hostile);
  assert.equal(parsedHostile.ok, true);
  assert.equal(parsedHostile.unsafeUrlsDropped, 1);
  assert.ok(parsedHostile.protoKeysStripped >= 1);
  assert.equal(({}).colPolluted, undefined);
  const importedHostile = await importCollectionAsFolder(parsedHostile, 'Sanitized', createDefaultDoc(false));
  assert.equal(importedHostile.added, 1);
  assert.equal(importedHostile.doc.dials[0].url, 'https://ok.example/');
  assert.equal(importedHostile.doc.dials[0].iconData, undefined, 'oversized icon dropped');
});

test('keyboard shortcut guard blocks typing, dialogs, overlays, and open panels; arrow nav and engine prefix work', async () => {
  const dom = new JSDOM('<!doctype html><html><body><input id="inp"><textarea id="ta"></textarea><select id="sel"></select><div id="ce" contenteditable="true"></div><div class="panel open"><button id="pbtn">Inside</button></div><button id="plain">Plain</button></body></html>');
  const prevHtml = globalThis.HTMLElement;
  globalThis.HTMLElement = dom.window.HTMLElement;
  const { shouldIgnorePageShortcut, nextGridIndex } = await import('../.test-build/ui/shortcuts.js');
  try {
    const doc = dom.window.document;
    assert.equal(shouldIgnorePageShortcut(doc.getElementById('inp'), false, false), true);
    assert.equal(shouldIgnorePageShortcut(doc.getElementById('ta'), false, false), true);
    assert.equal(shouldIgnorePageShortcut(doc.getElementById('sel'), false, false), true);
    assert.equal(shouldIgnorePageShortcut(doc.getElementById('pbtn'), false, false), true);
    assert.equal(shouldIgnorePageShortcut(doc.getElementById('plain'), true, false), true, 'dialog open blocks shortcuts');
    assert.equal(shouldIgnorePageShortcut(doc.getElementById('plain'), false, true), true, 'folder overlay blocks shortcuts');
    assert.equal(shouldIgnorePageShortcut(doc.getElementById('plain'), false, false), false, 'plain target allows shortcuts');

    assert.equal(nextGridIndex(-1, 8, 4, 'ArrowRight'), 0);
    assert.equal(nextGridIndex(0, 8, 4, 'ArrowRight'), 1);
    assert.equal(nextGridIndex(1, 8, 4, 'ArrowDown'), 5);
    assert.equal(nextGridIndex(5, 8, 4, 'ArrowUp'), 1);
    assert.equal(nextGridIndex(5, 8, 4, 'ArrowLeft'), 4);
  } finally {
    globalThis.HTMLElement = prevHtml;
  }

  const ddg = matchEnginePrefix('ddg privacy search', [], true);
  assert.equal(ddg.engine.id, 'duckduckgo');
  assert.equal(ddg.remainder, 'privacy search');
  assert.equal(matchEnginePrefix('ddg', [], true), null);
  assert.equal(matchEnginePrefix('ddg', [], false).engine.id, 'duckduckgo');
  assert.equal(cycleEngine('google', [], 1).id, 'bing');
  assert.equal(cycleEngine('google', [], -1).id, 'sogou');
});

test('theme, focusMode, weekStart, and wallpaper rotation persist and reclaim protects rotation pool', () => {
  assert.equal(resolveTheme('system', true), 'light');
  assert.equal(resolveTheme('system', false), 'dark');
  assert.equal(resolveTheme('light', false), 'light');
  assert.equal(resolveTheme('dark', true), 'dark');

  const doc = createDefaultDoc();
  doc.settings.theme = 'light';
  doc.settings.focusMode = true;
  doc.settings.weekStart = 'sunday';
  doc.settings.todoSort = 'dueDate';
  doc.settings.todoCompletedCollapsed = true;
  doc.settings.wallpaper.storedKeys = ['wallpaper-1', 'wallpaper-2'];
  doc.settings.wallpaper.imageKey = 'wallpaper-1';
  doc.settings.wallpaper.rotateIntervalMinutes = 0; // off by default
  doc.settings.wallpaper.lastRotatedAt = 0;

  assert.equal(selectRotatedWallpaperKey(doc.settings.wallpaper, 999_999_999), null, 'rotation off by default');
  doc.settings.wallpaper.rotateIntervalMinutes = 15;
  assert.equal(selectRotatedWallpaperKey(doc.settings.wallpaper, 15 * 60_000), 'wallpaper-2', 'rotates after interval');

  const checked = validateDoc(doc);
  assert.equal(checked.ok, true);
  assert.equal(checked.doc.settings.theme, 'light');
  assert.equal(checked.doc.settings.focusMode, true);
  assert.equal(checked.doc.settings.weekStart, 'sunday');
  assert.equal(checked.doc.settings.todoSort, 'dueDate');
  assert.equal(checked.doc.settings.todoCompletedCollapsed, true);
  assert.deepEqual(checked.doc.settings.wallpaper.storedKeys, ['wallpaper-1', 'wallpaper-2']);

  const inUse = referencedWallpaperKeys(checked.doc, []);
  const reclaimable = reclaimableWallpaperKeys(['wallpaper-1', 'wallpaper-2', 'wallpaper-3'], inUse, 9_999_999);
  assert.deepEqual(reclaimable, ['wallpaper-3'], 'rotation pool keys are never reclaimed');
});

test('backupAgeNudge warns when missing or stale and stays quiet when recent', () => {
  const now = Date.parse('2026-12-22T00:00:00.000Z');
  assert.match(backupAgeNudge(null, now), /not exported/i);
  assert.equal(backupAgeNudge('2026-12-20T00:00:00.000Z', now), null);
  assert.match(backupAgeNudge('2026-10-01T00:00:00.000Z', now), /days ago/i);
});

test('hard invariant: only src/ui/dom.ts contains innerHTML, and zero other HTML injection sinks exist', () => {
  const files = walkSrc('src');
  const offenders = [];
  for (const file of files) {
    const normalized = file.split('\\').join('/');
    const text = readFileSync(file, 'utf8');
    if (/\.outerHTML\s*=|insertAdjacentHTML|document\.write/i.test(text)) {
      offenders.push(`forbidden sink in ${normalized}`);
    }
    if (/\.innerHTML\s*=/.test(text) && !normalized.endsWith('src/ui/dom.ts')) {
      offenders.push(`innerHTML in ${normalized}`);
    }
  }
  assert.deepEqual(offenders, []);
});
