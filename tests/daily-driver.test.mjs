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
import { clearCompletedTodos } from '../.test-build/data/ops.js';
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

  const ddg = matchEnginePrefix('!ddg privacy search', [], true);
  assert.equal(ddg.engine.id, 'duckduckgo');
  assert.equal(ddg.remainder, 'privacy search');
  assert.equal(matchEnginePrefix('!ddg', [], true), null);
  assert.equal(matchEnginePrefix('!ddg', [], false).engine.id, 'duckduckgo');
  assert.equal(matchEnginePrefix('ddg privacy search', [], true), null);
  assert.equal(cycleEngine('google', [], 1).id, 'bing');
  assert.equal(cycleEngine('google', [], -1).id, 'sogou');
});

test('wallpaper tone uses linear luminance at the mid-bright boundary', async () => {
  const { isLightWallpaper } = await import('../.test-build/ui/wallpaper.js');
  const image = (avgColor) => ({ mode: 'image', avgColor, color: '#121417' });
  assert.equal(isLightWallpaper(image('#9f9f9f')), false, 'just below the linear-luminance cutoff stays dark');
  assert.equal(isLightWallpaper(image('#a0a0a0')), true, 'just above the linear-luminance cutoff is light');
  assert.equal(isLightWallpaper(image('#d0d0d0')), true, 'bright neutral image is light');
  assert.equal(isLightWallpaper(image('#182028')), false, 'dark cool image stays dark');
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

test('clearCompletedTodos records tombstones and resequences remaining todos', () => {
  const doc = createDefaultDoc(false);
  doc.todos = [
    { id: 't1', text: 'Done item', done: true, position: 0, createdAt: 100, updatedAt: 100 },
    { id: 't2', text: 'Open item', done: false, position: 1, createdAt: 100, updatedAt: 100 },
  ];
  const cleared = clearCompletedTodos(doc, 5000);
  assert.equal(cleared, 1);
  assert.deepEqual(doc.todos.map((t) => t.id), ['t2']);
  assert.equal(doc.todos[0].position, 0);
  assert.ok(doc.tombstones.some((t) => t.kind === 'todo' && t.id === 't1' && t.deletedAt === 5000));
});

test('focus mode hides Add dial tile, restores it when off, and keeps search bar pinned in its column', async () => {
  const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
  assert.match(css, /#search-slot\s*\{[^}]*grid-column:\s*2/, '#search-slot is pinned to desktop column 2');
  assert.match(css, /\.topbar-spacer\s*\{[^}]*grid-column:\s*1/, '.topbar-spacer is pinned to desktop column 1');
  assert.match(css, /\.topbar-actions\s*\{[^}]*grid-column:\s*3/, '.topbar-actions is pinned to desktop column 3');

  const focusDisplayBlock = css.match(/body\[data-focus-mode="true"\]\s+\.rail[\s\S]*?\{([^}]*)\}/)?.[1] ?? '';
  assert.match(focusDisplayBlock, /display:\s*none/, 'fixed chrome and Add dial use display: none');
  assert.match(css, /body\[data-focus-mode="true"\]\s+\.dial-add/, 'focus mode explicitly hides .dial-add');

  const focusHeaderBlock = css.match(/body\[data-focus-mode="true"\]\s+\.topbar-actions\s+\[aria-label="Settings"\][\s\S]*?\{([^}]*)\}/)?.[1] ?? '';
  assert.match(focusHeaderBlock, /visibility:\s*hidden/, 'header chrome uses visibility: hidden so layout never shifts');
  assert.match(focusHeaderBlock, /pointer-events:\s*none/, 'hidden header chrome ignores pointer events');
  assert.doesNotMatch(focusHeaderBlock, /display:\s*none/, 'desktop header chrome does not collapse grid tracks');
  assert.equal(/body\[data-focus-mode="true"\]\s+\.shell\s*\{[^}]*padding-right/.test(css), false, 'focus mode must not shift .shell padding');

  const dom = new JSDOM('<!doctype html><html><body><header class="topbar"><div class="topbar-spacer"></div><div id="search-slot"></div><div class="topbar-actions"><button data-role="focus-toggle"></button><button aria-label="Settings"></button></div></header><div id="grid"></div></body></html>');
  const prevDoc = globalThis.document;
  globalThis.document = dom.window.document;
  const { renderGrid } = await import('../.test-build/ui/grid.js');
  try {
    const grid = dom.window.document.getElementById('grid');
    const doc = createDefaultDoc();
    const makeCtx = () => ({
      getDoc: () => doc,
      mutate: async () => undefined,
      addDial: () => undefined,
      newFolder: () => undefined,
      editDial: () => undefined,
      openFolder: () => undefined,
    });

    // Normal mode: Add dial tile visible
    doc.settings.focusMode = false;
    renderGrid(grid, makeCtx());
    assert.ok(grid.querySelector('.dial-add'), 'Add dial tile is visible when focus mode is off');

    // Focus mode on: Add dial tile hidden, search slot stays in exact same parent/index
    const searchSlot = dom.window.document.getElementById('search-slot');
    const parentBefore = searchSlot.parentElement;
    const indexBefore = [...parentBefore.children].indexOf(searchSlot);

    doc.settings.focusMode = true;
    renderGrid(grid, makeCtx());
    assert.equal(grid.querySelector('.dial-add'), null, 'Add dial tile is hidden while focus mode is on');
    assert.equal(searchSlot.parentElement, parentBefore, 'search container stays inside .topbar');
    assert.equal([...parentBefore.children].indexOf(searchSlot), indexBefore, 'search container keeps its exact column slot');

    // Focus mode off: Add dial tile restored
    doc.settings.focusMode = false;
    renderGrid(grid, makeCtx());
    assert.ok(grid.querySelector('.dial-add'), 'Add dial tile is restored when focus mode turns off');
  } finally {
    globalThis.document = prevDoc;
  }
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
