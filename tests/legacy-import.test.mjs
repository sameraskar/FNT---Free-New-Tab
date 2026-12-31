import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseLegacyBackup, applyLegacyImport } from '../.test-build/data/legacy.js';
import { createDefaultDoc } from '../.test-build/data/defaults.js';

const fixture = readFileSync(new URL('./fixtures/legacy-backup-anonymised.json', import.meta.url), 'utf8');

test('anonymised fixture parses with the documented sample counts', () => {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = (...args) => {
    calls.push(args[0]);
    throw new Error('network is forbidden during import');
  };
  try {
    const parsed = parseLegacyBackup(fixture);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.data.dials.length, 44);
    assert.equal(parsed.data.folders.length, 0);
    assert.equal(parsed.data.todos.length, 0);
    assert.equal(parsed.data.notes.length, 1);
    assert.equal(parsed.data.pages, 2);
    assert.equal(parsed.data.sampleCounts, undefined, 'no fixture baseline is carried into the report');
    assert.equal(calls.length, 0, 'import must not make any network call');
  } finally {
    globalThis.fetch = original;
  }
});

test('dials keep order across grid pages and remember the icon link without fetching it', () => {
  const parsed = parseLegacyBackup(fixture);
  const dials = parsed.data.dials;
  assert.equal(dials[0].title, 'Example site 1');
  assert.equal(dials[0].url, 'https://example.com/site-1');
  assert.equal(dials[40].title, 'Example site 41');
  assert.deepEqual(dials.slice(0, 3).map((d) => d.position), [0, 1, 2]);
  for (const dial of dials) {
    assert.equal(dial.iconType, 'favicon');
    assert.equal(dial.iconData, undefined);
    // The remote link is kept for an opt-in download later; nothing is fetched at parse time.
    assert.match(dial.sourceIconUrl, /^https:\/\/cdn\.example\.com\/icon-\d+\.png$/);
    assert.equal(dial.iconSource, undefined);
  }
});

test('settings with equivalents are mapped; the rest are counted as skipped', () => {
  const parsed = parseLegacyBackup(fixture);
  const s = parsed.data.settingsPatch;
  assert.equal(s.columns, 8);
  assert.equal(s.rows, 5);
  assert.equal(s.showLabels, true);
  assert.equal(s.roundedIcons, true);
  assert.equal(s.iconSize, 64);
  assert.equal(s.showSearch, true);
  assert.equal(s.searchEngineId, 'google');
  assert.equal(s.temperatureUnit, 'c');
  assert.equal(s.wallpaper.mode, 'color');
  assert.equal(s.wallpaper.color, '#1b1b1b');
  assert.equal(s.wallpaper.dim, 0);

  assert.ok(parsed.data.settingsApplied.includes('layout.col'));
  const skippedText = parsed.data.skipped.map((x) => `${x.group}: ${x.detail}`).join('\n');
  assert.match(skippedText, /weather/i, 'city without coordinates must be reported as skipped');
  assert.match(skippedText, /suggestions/i, 'search suggestions must be reported as skipped');
  assert.match(skippedText, /pagination/i);
});

test('merge adds dials and skips duplicates by URL on a second import', () => {
  const parsed = parseLegacyBackup(fixture);
  const base = createDefaultDoc();
  const first = applyLegacyImport(parsed.data, base, 'merge');
  assert.equal(first.doc.dials.length, 4 + 44);
  assert.equal(first.report.duplicatesSkipped, 0);
  assert.equal(first.report.notes, 1);
  assert.equal(first.doc.notes.length, 1);

  const second = applyLegacyImport(parsed.data, first.doc, 'merge');
  assert.equal(second.doc.dials.length, 4 + 44);
  assert.equal(second.report.duplicatesSkipped, 44);
  assert.equal(second.doc.notes.length, 1, 'identical notes are not duplicated');
});

test('replace clears the profile and applies the imported data', () => {
  const parsed = parseLegacyBackup(fixture);
  const base = createDefaultDoc();
  base.todos.push({ id: 'old', text: 'Old todo', done: false, position: 0, createdAt: 0 });
  const { doc, report } = applyLegacyImport(parsed.data, base, 'replace');
  assert.equal(doc.dials.length, 44);
  assert.equal(doc.dials.filter((d) => d.title === 'Google').length, 0);
  assert.equal(doc.todos.length, 0);
  assert.equal(doc.folders.length, 0);
  assert.equal(report.mode, 'replace');
  assert.equal(report.dials, parsed.data.dials.length);
  assert.equal(report.settings.length, parsed.data.settingsApplied.length);
});

test('the report counts what was imported and carries no fixture baseline', () => {
  const parsed = parseLegacyBackup(fixture);
  const { report } = applyLegacyImport(parsed.data, createDefaultDoc(), 'merge');
  assert.equal(report.sampleCounts, undefined, 'the hardcoded baseline is gone');
  assert.equal(report.dialsFound, parsed.data.dials.length);
  assert.equal(report.pagesFlattened, 2);
  assert.equal(report.notes, 1);
  assert.deepEqual(report.safety, { dialsDropped: 0, iconsDropped: 0, colorsSanitised: 0, enginesDropped: 0 });
});

test('folder entries and embedded icons are handled without inventing structure', () => {
  const synthetic = {
    version: 'v2',
    data: {
      site: {
        sites: [[
          { uuid: 'a', type: 'web', name: 'One', target: 'https://example.org/a', bgImage: 'data:image/png;base64,iVBORw0KGgo=' },
          { uuid: 'b', type: 'folder', name: 'A folder' },
        ]],
      },
      todo: { todoList: [] },
      note: { list: [] },
      weather: { list: [] },
      setting: { setting: {} },
      wallpaper: { type: 'color', color: 'rgba(20,20,20,1)', opacity: 0, blur: 0 },
      searcher: { searchEngine: { current: { name: 'Google' } } },
    },
  };
  const parsed = parseLegacyBackup(JSON.stringify(synthetic));
  assert.equal(parsed.ok, true);
  assert.equal(parsed.data.dials.length, 1);
  assert.equal(parsed.data.dials[0].iconType, 'upload');
  assert.ok(parsed.data.dials[0].iconData.startsWith('data:image/png'));
  assert.equal(parsed.data.folders.length, 0);
  assert.match(parsed.data.skipped.map((x) => x.detail).join(' '), /Folder "A folder" skipped/);
});

test('malformed and wrong files fail without producing data', () => {
  const badJson = parseLegacyBackup('{oops');
  assert.equal(badJson.ok, false);
  assert.match(badJson.error, /valid JSON/i);

  const wrongVersion = parseLegacyBackup(JSON.stringify({ version: 'v1', data: {} }));
  assert.equal(wrongVersion.ok, false);
  assert.match(wrongVersion.error, /Unsupported/i);

  const wrongShape = parseLegacyBackup(JSON.stringify({ version: 'v2', data: { site: {} } }));
  assert.equal(wrongShape.ok, false);
  assert.match(wrongShape.error, /data\.site\.sites/);
  assert.equal(wrongShape.data, undefined);
});

test('applyLegacyImport in merge mode preserves folders, remaps child dials, and reports accurate counts', () => {
  const synthetic = {
    version: 'v2',
    data: {
      site: {
        sites: [
          [
            {
              type: 'folder',
              name: 'Work Tools',
              children: [
                { name: 'Jira', target: 'https://jira.example/', bgColor: '#4F8DF7' },
                { name: 'Confluence', target: 'https://confluence.example/', bgColor: '#3FBF9B' },
              ],
            },
          ],
        ],
      },
      note: { list: [] },
      todo: { list: [] },
      weather: { list: [] },
      setting: { setting: {} },
      wallpaper: { type: 'color', color: 'rgba(20,20,20,1)', opacity: 0, blur: 0 },
      searcher: { searchEngine: { current: { name: 'Google' } } },
    },
  };
  const parsed = parseLegacyBackup(JSON.stringify(synthetic));
  assert.equal(parsed.ok, true);
  assert.equal(parsed.data.folders.length, 1);

  const first = applyLegacyImport(parsed.data, createDefaultDoc(), 'merge');
  const work = first.doc.folders.find((f) => f.title === 'Work Tools');
  assert.ok(work, 'folder Work Tools preserved in merge mode');
  assert.equal(first.report.folders, 1, 'report.folders reflects actual added folder');
  const jira = first.doc.dials.find((d) => d.title === 'Jira');
  const conf = first.doc.dials.find((d) => d.title === 'Confluence');
  assert.equal(jira.folderId, work.id);
  assert.equal(conf.folderId, work.id);
  assert.deepEqual([jira.position, conf.position], [0, 1]);

  // Merging again does not duplicate the folder and reports 0 added folders.
  const second = applyLegacyImport(parsed.data, first.doc, 'merge');
  assert.equal(second.doc.folders.filter((f) => f.title === 'Work Tools').length, 1);
  assert.equal(second.report.folders, 0);
});

test('applyLegacyImport merge reports actual added todo/note counts and resequences todo positions', () => {
  const base = createDefaultDoc(false);
  base.todos = [{ id: 't0', text: 'Existing todo', done: false, position: 0, createdAt: 1, updatedAt: 1 }];
  base.notes = [{ id: 'n0', title: 'Existing note', body: 'Same body', updatedAt: 1 }];
  const synthetic = {
    version: 'v2',
    data: {
      site: { sites: [[]] },
      todo: {
        todoList: [
          { text: 'Existing todo', done: false, time: 1 },
          { text: 'New todo A', done: false, time: 2 },
          { text: 'New todo A', done: false, time: 3 },
          { text: 'New todo B', done: false, time: 4 },
        ],
      },
      note: {
        list: [
          { title: 'Existing note', content: 'Same body', updatetime: 1 },
          { title: 'New note', content: 'Fresh body', updatetime: 2 },
          { title: 'New note', content: 'Fresh body', updatetime: 3 },
        ],
      },
      weather: { list: [] },
      setting: { setting: {} },
      wallpaper: { type: 'color', color: '#111111', opacity: 0, blur: 0 },
      searcher: { searchEngine: { current: { name: 'Google' } } },
    },
  };
  const parsed = parseLegacyBackup(JSON.stringify(synthetic));
  assert.equal(parsed.ok, true);
  const merged = applyLegacyImport(parsed.data, base, 'merge');
  assert.equal(merged.doc.todos.length, 3);
  assert.equal(merged.report.todos, 2, 'report.todos counts actual non-duplicate additions');
  assert.deepEqual(merged.doc.todos.map((t) => t.position), [0, 1, 2], 'todo positions are sequential and unique');
  assert.equal(merged.doc.notes.length, 2);
  assert.equal(merged.report.notes, 1, 'report.notes counts actual non-duplicate additions');
});

test('legacy import drops plain http sourceIconUrl entries and records a skipped icon note', () => {
  const synthetic = {
    version: 'v2',
    data: {
      site: {
        sites: [[
          { type: 'web', name: 'HttpIcon', target: 'https://http-icon.example/', bgImage: 'http://cdn.example.com/icon.png' },
          { type: 'web', name: 'HttpsIcon', target: 'https://https-icon.example/', bgImage: 'https://cdn.example.com/icon.png' },
        ]],
      },
      todo: { todoList: [] },
      note: { list: [] },
      weather: { list: [] },
      setting: { setting: {} },
      wallpaper: { type: 'color', color: '#111111', opacity: 0, blur: 0 },
      searcher: { searchEngine: { current: { name: 'Google' } } },
    },
  };
  const parsed = parseLegacyBackup(JSON.stringify(synthetic));
  assert.equal(parsed.ok, true);
  const httpDial = parsed.data.dials.find((d) => d.title === 'HttpIcon');
  const httpsDial = parsed.data.dials.find((d) => d.title === 'HttpsIcon');
  assert.equal(httpDial.sourceIconUrl, undefined, 'plain http sourceIconUrl is filtered out');
  assert.equal(httpsDial.sourceIconUrl, 'https://cdn.example.com/icon.png', 'https sourceIconUrl is preserved');
  assert.equal(parsed.data.skipped.some((x) => x.group === 'icons' && /https/i.test(x.detail)), true, 'skipped note explains http icon URL was ignored');
});
