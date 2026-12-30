import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { createDefaultDoc } from '../.test-build/data/defaults.js';
import {
  MAX_IMPORTER_BYTES,
  commitImport,
  detectAndParseImport,
  parseBonjourrJson,
  parseCsvDials,
  parseJsonDials,
  parseNetscapeBookmarks,
  previewImport,
  safeJsonParse,
} from '../.test-build/data/importers.js';
import { parseLegacyBackup } from '../.test-build/data/legacy.js';
import { migrateRawDoc } from '../.test-build/data/migrate.js';
import { validateDoc } from '../.test-build/data/doc.js';
import { MAX_ICON_DATA_URL_CHARS } from '../.test-build/data/icon-cap.js';

const v108Fixture = JSON.parse(readFileSync(new URL('./fixtures/doc-v1.0.8.json', import.meta.url), 'utf8'));

test('Netscape bookmarks HTML parser extracts folders, dials, safe icons, and drops unsafe URLs without innerHTML', () => {
  const html = `<!DOCTYPE NETSCAPE-Bookmark-file-1>
<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">
<TITLE>Bookmarks</TITLE>
<H1>Bookmarks</H1>
<DL><p>
  <DT><H3>Work &amp; Docs</H3>
  <DL><p>
    <DT><A HREF="https://docs.example.com/" ICON="data:image/png;base64,AAAA">Docs &amp; Guides</A>
    <DT><A HREF="javascript:alert(1)">Evil JS</A>
    <DT><A HREF="data:text/html,<script>alert(1)</script>">Evil Data</A>
    <DT><A HREF="https://docs.example.com/">Docs Duplicate</A>
  </DL><p>
  <DT><A HREF="http://plain.example.com/">Plain HTTP</A>
</DL><p>`;

  const parsed = parseNetscapeBookmarks(html);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.source, 'netscape');
  assert.deepEqual(parsed.folders, ['Work & Docs']);
  assert.equal(parsed.dials.length, 2);
  assert.equal(parsed.dials[0].title, 'Docs & Guides');
  assert.equal(parsed.dials[0].folderName, 'Work & Docs');
  assert.equal(parsed.dials[0].iconData, 'data:image/png;base64,AAAA');
  assert.equal(parsed.dials[1].url, 'http://plain.example.com/');
  assert.equal(parsed.dials[1].folderName, null);
  assert.equal(parsed.unsafeUrlsDropped, 2);
  assert.equal(parsed.duplicatesInFile, 1);
});

test('Bonjourr JSON parses both v18+ link* format and legacy links array', () => {
  const v18 = JSON.stringify({
    linkfolder1: { _id: 'f-dev', folder: true, title: 'Dev' },
    link1: { _id: 'l-1', title: 'GitHub', url: 'https://github.com/', parent: 'f-dev' },
    link2: { _id: 'l-2', title: 'Bad', url: 'javascript:void(0)', parent: 'f-dev' },
  });
  const p1 = parseBonjourrJson(v18);
  assert.equal(p1.ok, true);
  assert.equal(p1.source, 'bonjourr');
  assert.deepEqual(p1.folders, ['Dev']);
  assert.equal(p1.dials.length, 1);
  assert.equal(p1.dials[0].title, 'GitHub');
  assert.equal(p1.dials[0].folderName, 'Dev');
  assert.equal(p1.unsafeUrlsDropped, 1);

  const legacy = JSON.stringify({
    about: { version: '17' },
    links: [
      { title: 'MDN', url: 'https://developer.mozilla.org/', folder: 'Reference' },
      { title: 'File URL', url: 'file:///etc/passwd' },
    ],
  });
  const p2 = detectAndParseImport(legacy, 'bonjourr.json');
  assert.equal(p2.ok, true);
  assert.equal(p2.source, 'bonjourr');
  assert.equal(p2.dials.length, 1);
  assert.equal(p2.dials[0].folderName, 'Reference');
  assert.equal(p2.unsafeUrlsDropped, 1);
});

test('CSV parser handles headers, quoted commas, headerless rows, and drops unsafe URLs', () => {
  const csv = [
    'title,url,folder',
    '"News, Daily",https://news.example.com/,"Reading"',
    'Evil,javascript:alert(1),Bad',
    'Dup,https://news.example.com/,Reading',
    '"No Folder",https://simple.example.com/,',
  ].join('\r\n');
  const parsed = parseCsvDials(csv);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.dials.length, 2);
  assert.equal(parsed.dials[0].title, 'News, Daily');
  assert.equal(parsed.dials[0].folderName, 'Reading');
  assert.equal(parsed.unsafeUrlsDropped, 1);
  assert.equal(parsed.duplicatesInFile, 1);

  const headerless = parseCsvDials('https://a.example/,Alpha\nhttps://b.example/,Beta');
  assert.equal(headerless.ok, true);
  assert.equal(headerless.dials.length, 2);
  assert.equal(headerless.dials[0].title, 'Alpha');
});

test('JSON dial list parser guards against __proto__ pollution and caps oversized icons', async () => {
  const payload = '{"dials":[{"title":"Safe","url":"https://safe.example/","iconData":"data:image/png;base64,' +
    'X'.repeat(MAX_ICON_DATA_URL_CHARS + 2000) +
    '"},{"title":"RemoteIcon","url":"https://remote.example/","iconData":"https://evil.example/a.png"}],"__proto__":{"polluted":true},"constructor":{"prototype":{"bad":true}}}';

  const safe = safeJsonParse(payload);
  assert.equal(safe.ok, true);
  assert.ok(safe.protoKeysStripped >= 2, 'dangerous keys stripped');
  assert.equal(({}).polluted, undefined, 'Object.prototype not polluted');
  assert.equal(({}).bad, undefined, 'Object.prototype not polluted via constructor');

  const parsed = parseJsonDials(payload);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.dials.length, 2);
  assert.equal(parsed.iconsDropped, 1, 'remote icon dropped at parse time');
  assert.ok(parsed.protoKeysStripped >= 2);

  // Commit with no resizer rejects the oversized inline icon instead of storing unbounded base64.
  const { doc, preview } = await commitImport(parsed, createDefaultDoc(false), 'merge');
  const safeDial = doc.dials.find((d) => d.url === 'https://safe.example/');
  assert.ok(safeDial);
  assert.equal(safeDial.iconData, undefined, 'oversized icon rejected when unshrinkable');
  assert.ok(preview.iconsDropped >= 2);
});

test('oversized file and malformed JSON are rejected cleanly', () => {
  const huge = 'a'.repeat(MAX_IMPORTER_BYTES + 16);
  const bigRes = detectAndParseImport(huge, 'bookmarks.html');
  assert.equal(bigRes.ok, false);
  assert.match(bigRes.error, /exceeding/i);

  const badJson = detectAndParseImport('{broken json', 'dials.json');
  assert.equal(badJson.ok, false);
  assert.match(badJson.error, /not valid JSON/i);
});

test('preview does not mutate doc and merge skips duplicate URLs while replace replaces', async () => {
  const base = createDefaultDoc(); // has Google, YouTube, Gmail, Wikipedia
  const parsed = parseJsonDials(JSON.stringify([
    { title: 'Google Dup', url: 'https://www.google.com' },
    { title: 'Example', url: 'https://example.org/' },
  ]));
  assert.equal(parsed.ok, true);

  const mergePreview = previewImport(parsed, base, 'merge');
  assert.equal(mergePreview.dialsToAdd, 1);
  assert.equal(mergePreview.duplicatesSkipped, 1);
  assert.equal(base.dials.length, 4, 'preview never mutates base doc');

  const replacePreview = previewImport(parsed, base, 'replace');
  assert.equal(replacePreview.dialsToAdd, 2);
  assert.equal(replacePreview.duplicatesSkipped, 0);

  const merged = await commitImport(parsed, base, 'merge');
  assert.equal(merged.doc.dials.length, 5);

  const replaced = await commitImport(parsed, base, 'replace');
  assert.equal(replaced.doc.dials.length, 2);
});

test('Infinity v2 variant with flat sites array, url field, and folder children parses cleanly', () => {
  const variant = {
    version: 'v2',
    data: {
      site: {
        sites: [
          { type: 'web', name: 'Flat Dial', url: 'https://flat.example/' },
          {
            type: 'folder',
            name: 'Grouped',
            children: [
              { type: 'web', name: 'Inside', target: 'https://inside.example/' },
            ],
          },
        ],
      },
      todo: { todoList: [] },
      note: { list: [] },
      weather: { list: [] },
      setting: { setting: {} },
    },
  };
  const parsed = parseLegacyBackup(JSON.stringify(variant));
  assert.equal(parsed.ok, true);
  assert.equal(parsed.data.folders.length, 1);
  assert.equal(parsed.data.folders[0].title, 'Grouped');
  assert.equal(parsed.data.dials.length, 2);
  assert.equal(parsed.data.dials[1].folderId, parsed.data.folders[0].id);
});

test('onboarding shows on fresh install only, skips on 1.0.8 upgrade, and dismissing never shows again', async () => {
  const dom = new JSDOM('<!doctype html><html><body><main></main></body></html>');
  const prevDoc = globalThis.document;
  const prevStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const map = new Map();
  const fakeStorage = {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
  globalThis.document = dom.window.document;
  Object.defineProperty(globalThis, 'localStorage', { value: fakeStorage, configurable: true, writable: true });

  const { shouldShowOnboarding, mountOnboarding, ONBOARDING_DISMISSED_KEY } = await import('../.test-build/ui/onboarding.js');
  try {
    // 1. Fresh install shows onboarding
    const freshDoc = createDefaultDoc();
    assert.equal(shouldShowOnboarding(freshDoc, true, fakeStorage), true);

    // 2. Existing 1.0.8 upgrade fixture migrated to v2 skips onboarding
    const migrated = migrateRawDoc(v108Fixture);
    assert.equal(migrated.ok, true);
    const checked = validateDoc(migrated.doc);
    assert.equal(checked.ok, true);
    assert.equal(checked.doc.settings.onboardingCompleted, true);
    assert.equal(shouldShowOnboarding(checked.doc, false, fakeStorage), false);
    assert.equal(shouldShowOnboarding(checked.doc, true, fakeStorage), false);

    // 3. Mounting welcome bar is passive (writes nothing), mentions Infinity import, and dismiss stays permanent
    let writes = 0;
    let settingsOpened = 0;
    const holder = { doc: freshDoc };
    const main = dom.window.document.querySelector('main');
    const card = mountOnboarding(main, {
      getDoc: () => holder.doc,
      mutate: async (fn) => { writes += 1; fn(holder.doc); },
      replaceDoc: async (next) => { writes += 1; holder.doc = next; return true; },
      rerenderAll: () => undefined,
      openSettings: () => { settingsOpened += 1; },
    });
    assert.equal(writes, 0, 'passive mount writes nothing to storage');
    assert.match(card.textContent, /Welcome to Free New Tab/);
    assert.match(card.textContent, /Infinity New Tab/);
    assert.equal(dom.window.document.querySelector('h1'), null, 'uses h2, never h1');

    [...card.querySelectorAll('button')].find((b) => b.textContent === 'Customize').click();
    assert.equal(settingsOpened, 1, 'Customize button opens Settings');

    card.querySelector('[aria-label="Dismiss welcome bar"]').click();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(fakeStorage.getItem(ONBOARDING_DISMISSED_KEY), '1');
    assert.equal(holder.doc.settings.onboardingCompleted, true);
    assert.equal(shouldShowOnboarding(holder.doc, true, fakeStorage), false);
    assert.equal(dom.window.document.querySelector('.onboarding-card'), null);
  } finally {
    globalThis.document = prevDoc;
    if (prevStorage) Object.defineProperty(globalThis, 'localStorage', prevStorage);
    else delete globalThis.localStorage;
  }
});
