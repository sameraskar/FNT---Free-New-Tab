import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseLegacyBackup, applyLegacyImport } from '../.test-build/data/legacy.js';
import {
  applyLegacyIconsInPlace,
  pendingLegacyIconUrls,
  downloadIcon,
  downloadIcons,
  ICON_CONCURRENCY,
  ICON_MAX_BYTES,
  ICON_TIMEOUT_MS,
} from '../.test-build/data/icon-import.js';
import { createDefaultDoc } from '../.test-build/data/defaults.js';

async function attachLegacyIcons(doc, parsed, report, options = {}) {
  const urls = pendingLegacyIconUrls(doc, parsed);
  const downloads = urls.length > 0 ? await downloadIcons(urls, options) : new Map();
  const next = structuredClone(doc);
  applyLegacyIconsInPlace(next, parsed, downloads, report);
  return next;
}
import { exportDoc, importDoc } from '../.test-build/data/backup.js';

const fixture = readFileSync(new URL('./fixtures/legacy-backup-anonymised.json', import.meta.url), 'utf8');
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function okResponse(bytes = PNG, type = 'image/png') {
  return new Response(bytes, { status: 200, headers: { 'content-type': type } });
}

function onceBackup(dials) {
  return JSON.stringify({
    version: 'v2',
    data: {
      site: { sites: [dials] },
      todo: { todoList: [] },
      note: { list: [] },
      weather: { list: [] },
      setting: { setting: {} },
      wallpaper: { type: 'color', color: 'rgba(20,20,20,1)', opacity: 0, blur: 0 },
      searcher: { searchEngine: { current: { name: 'Google' } } },
    },
  });
}

function docFor(synthetic) {
  const parsed = parseLegacyBackup(onceBackup(synthetic));
  assert.equal(parsed.ok, true, parsed.error);
  return { parsed, doc: applyLegacyImport(parsed.data, createDefaultDoc(), 'replace').doc };
}

test('limits match the brief', () => {
  assert.equal(ICON_TIMEOUT_MS, 10_000);
  assert.equal(ICON_MAX_BYTES, 512 * 1024);
  assert.equal(ICON_CONCURRENCY, 4);
});

test('a successful download becomes a local data URL and marks the dial', async () => {
  const { parsed, doc } = docFor([{ type: 'web', name: 'One', target: 'https://example.org/a', bgImage: 'https://lh3.googleusercontent.com/d/abc' }]);
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    return okResponse();
  };
  const report = {};
  const next = await attachLegacyIcons(doc, parsed.data, report, { fetchImpl });

  assert.equal(calls.length, 1);
  assert.equal(next.dials.length, 1);
  const dial = next.dials[0];
  assert.equal(dial.iconType, 'upload');
  assert.equal(dial.iconSource, 'backup');
  assert.equal(dial.sourceIconUrl, 'https://lh3.googleusercontent.com/d/abc');
  assert.match(dial.iconData, /^data:image\/png;base64,/);
  assert.deepEqual(report.icons, { total: 1, downloaded: 1, failed: [], keptExisting: [] });
  assert.equal(doc.dials[0].iconData, undefined, 'the input document is not mutated');
});

test('every documented failure falls back cleanly and is counted, never failing the import', async () => {
  const urls = {
    http: 'https://lh3.googleusercontent.com/d/http',
    type: 'https://lh3.googleusercontent.com/d/type',
    big: 'https://lh3.googleusercontent.com/d/big',
    slow: 'https://lh3.googleusercontent.com/d/slow',
    empty: 'https://lh3.googleusercontent.com/d/empty',
    ok: 'https://lh3.googleusercontent.com/d/ok',
  };
  const { parsed, doc } = docFor(
    Object.entries(urls).map(([name, bgImage]) => ({ type: 'web', name, target: `https://example.org/${name}`, bgImage })),
  );
  const fetchImpl = (url) => {
    switch (url) {
      case urls.http:
        return Promise.resolve(new Response('gone', { status: 404, headers: { 'content-type': 'image/png' } }));
      case urls.type:
        return Promise.resolve(okResponse(new TextEncoder().encode('<html>nope</html>'), 'text/html'));
      case urls.big:
        return Promise.resolve(new Response(new Uint8Array(10), { status: 200, headers: { 'content-type': 'image/png', 'content-length': String(600 * 1024) } }));
      case urls.slow:
        return new Promise(() => {});
      case urls.empty:
        return Promise.resolve(okResponse(new Uint8Array(0)));
      default:
        return Promise.resolve(okResponse());
    }
  };

  const report = {};
  const next = await attachLegacyIcons(doc, parsed.data, report, { fetchImpl, timeoutMs: 30 });
  assert.equal(report.icons.total, 6);
  assert.equal(report.icons.downloaded, 1);
  assert.deepEqual(report.icons.failed.sort(), ['big', 'empty', 'http', 'slow', 'type'].sort());

  for (const dial of next.dials) {
    if (dial.title === 'ok') {
      assert.equal(dial.iconType, 'upload');
      assert.match(dial.iconData, /^data:image\/png;base64,/);
    } else {
      assert.equal(dial.iconType, 'favicon');
      assert.equal(dial.iconData, undefined);
      assert.equal(dial.iconSource, undefined);
      assert.equal(dial.sourceIconUrl, urls[dial.title], 'the source link stays for a later retry');
    }
  }
});

test('oversized bodies are rejected even without a content-length header', async () => {
  const result = await downloadIcon('https://lh3.googleusercontent.com/d/big', {
    fetchImpl: async () => okResponse(new Uint8Array(513 * 1024)),
  });
  assert.deepEqual(result, { ok: false, reason: 'too-large' });
});

test('non-http schemes are never requested', async () => {
  let calls = 0;
  const result = await downloadIcon('javascript:alert(1)', { fetchImpl: async () => { calls += 1; return okResponse(); } });
  assert.equal(calls, 0);
  assert.deepEqual(result, { ok: false, reason: 'invalid-url' });
});

test('merge re-import attaches icons to existing dials and creates zero duplicates', async () => {
  const parsed = parseLegacyBackup(fixture);
  const base = createDefaultDoc();
  const first = applyLegacyImport(parsed.data, base, 'merge');
  assert.equal(first.doc.dials.length, 4 + 44);

  const fetchImpl = async (url) => okResponse(new Uint8Array([...PNG, url.length]));
  const firstIcons = await attachLegacyIcons(first.doc, parsed.data, first.report, { fetchImpl });
  assert.equal(firstIcons.dials.length, 4 + 44);
  assert.deepEqual(first.report.icons, { total: 44, downloaded: 44, failed: [], keptExisting: [] });

  const second = applyLegacyImport(parsed.data, firstIcons, 'merge');
  assert.equal(second.doc.dials.length, 4 + 44, 'no duplicate dials');
  assert.equal(second.report.duplicatesSkipped, 44);
  const secondIcons = await attachLegacyIcons(second.doc, parsed.data, second.report, { fetchImpl });
  assert.equal(secondIcons.dials.length, 4 + 44);
  assert.equal(second.report.icons.downloaded, 44, 'existing dials get their icons attached');
  for (const dial of secondIcons.dials.filter((d) => d.sourceIconUrl)) {
    assert.equal(dial.iconType, 'upload');
    assert.equal(dial.iconSource, 'backup');
  }
});

test('a user-uploaded icon is never overwritten by a backup icon', async () => {
  const { parsed, doc } = docFor([{ type: 'web', name: 'Custom', target: 'https://example.org/custom', bgImage: 'https://lh3.googleusercontent.com/d/x' }]);
  doc.dials[0].iconType = 'upload';
  doc.dials[0].iconData = 'data:image/png;base64,USER';
  doc.dials[0].iconSource = 'user';
  const report = {};
  const next = await attachLegacyIcons(doc, parsed.data, report, { fetchImpl: async () => okResponse() });
  assert.equal(next.dials[0].iconData, 'data:image/png;base64,USER');
  assert.deepEqual(report.icons, { total: 1, downloaded: 0, failed: [], keptExisting: ['Custom'] });
});

test('unticked import performs zero requests', async () => {
  const parsed = parseLegacyBackup(fixture);
  let calls = 0;
  const original = globalThis.fetch;
  globalThis.fetch = async () => {
    calls += 1;
    return okResponse();
  };
  try {
    const { doc, report } = applyLegacyImport(parsed.data, createDefaultDoc(), 'merge');
    assert.equal(report.icons, undefined);
    assert.equal(doc.dials.filter((d) => d.iconData).length, 0);
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = original;
  }
});

test('downloads run with a bounded pool and de-duplicate identical URLs', async () => {
  const urls = Array.from({ length: 10 }, (_, i) => `https://lh3.googleusercontent.com/d/${i % 7}`);
  let active = 0;
  let maxActive = 0;
  const fetchImpl = async () => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, 5));
    active -= 1;
    return okResponse();
  };
  const results = await downloadIcons(urls, { fetchImpl, concurrency: 4 });
  assert.equal(results.size, 7);
  assert.ok(maxActive <= 4, `never more than 4 in flight (saw ${maxActive})`);
  assert.equal(maxActive, 4, 'the pool is actually used');
  for (const result of results.values()) assert.equal(result.ok, true);
});

test('a Free New Tab export carries the stored icons and source links', async () => {
  const parsed = parseLegacyBackup(fixture);
  const { doc } = applyLegacyImport(parsed.data, createDefaultDoc(), 'merge');
  const report = {};
  const withIcons = await attachLegacyIcons(doc, parsed.data, report, { fetchImpl: async () => okResponse() });
  const text = await exportDoc(withIcons);
  assert.ok(text.includes('data:image/png;base64,'), 'icons are embedded in the export');

  const restored = await importDoc(text);
  assert.equal(restored.ok, true);
  assert.equal(restored.doc.dials.length, withIcons.dials.length);
  const imported = restored.doc.dials.filter((d) => d.iconSource === 'backup');
  assert.equal(imported.length, 44);
  assert.match(imported[0].iconData, /^data:image\/png;base64,/);
  assert.match(imported[0].sourceIconUrl, /^https:\/\/cdn\.example\.com\//);
});

test('a successful download is resized through the injected resize option, same way fetchImpl is injected', async () => {
  const { parsed, doc } = docFor([{ type: 'web', name: 'One', target: 'https://example.org/a', bgImage: 'https://lh3.googleusercontent.com/d/abc' }]);
  const resizeCalls = [];
  const resize = async (dataUrl) => {
    resizeCalls.push({ dataUrl });
    return 'data:image/png;base64,RESIZED';
  };
  const report = {};
  const next = await attachLegacyIcons(doc, parsed.data, report, { fetchImpl: async () => okResponse(), resize });
  assert.equal(resizeCalls.length, 1, 'the resize step ran once for the one downloaded icon');
  assert.match(resizeCalls[0].dataUrl, /^data:image\/png;base64,/);
  assert.equal(next.dials[0].iconData, 'data:image/png;base64,RESIZED', 'the resized bytes are what gets stored');
});

test('a resize failure keeps the original downloaded bytes rather than failing the import', async () => {
  const { parsed, doc } = docFor([{ type: 'web', name: 'One', target: 'https://example.org/a', bgImage: 'https://lh3.googleusercontent.com/d/abc' }]);
  const resize = async () => {
    throw new Error('could not decode');
  };
  const report = {};
  const next = await attachLegacyIcons(doc, parsed.data, report, { fetchImpl: async () => okResponse(), resize });
  assert.equal(report.icons.downloaded, 1, 'the import still counts as a success');
  assert.match(next.dials[0].iconData, /^data:image\/png;base64,/, 'original bytes kept, not discarded');
});

test('no resize option: behaviour is unchanged (original bytes stored, as before this fix)', async () => {
  const { parsed, doc } = docFor([{ type: 'web', name: 'One', target: 'https://example.org/a', bgImage: 'https://lh3.googleusercontent.com/d/abc' }]);
  const report = {};
  const next = await attachLegacyIcons(doc, parsed.data, report, { fetchImpl: async () => okResponse() });
  assert.match(next.dials[0].iconData, /^data:image\/png;base64,/);
});

test('pendingLegacyIconUrls and applyLegacyIconsInPlace split the work the same way attachLegacyIcons does', async () => {
  const parsed = parseLegacyBackup(fixture);
  const base = createDefaultDoc();
  const { doc: imported, report } = applyLegacyImport(parsed.data, base, 'merge');
  const urls = pendingLegacyIconUrls(imported, parsed.data);
  assert.equal(urls.length, 44);
  const downloads = await downloadIcons(urls, { fetchImpl: async () => okResponse() });
  applyLegacyIconsInPlace(imported, parsed.data, downloads, report);
  assert.equal(report.icons.downloaded, 44);
  assert.ok(imported.dials.some((d) => d.iconSource === 'backup'));
});

test('an edit made while icon downloads are in flight survives their completion (the two-phase import race)', async () => {
  const parsed = parseLegacyBackup(fixture);
  const base = createDefaultDoc();
  const { doc: importedAtStart, report } = applyLegacyImport(parsed.data, base, 'merge');
  // Decide which URLs are worth fetching from the document as it stood right
  // after the import -- this is unaffected by an unrelated edit made later.
  const urls = pendingLegacyIconUrls(importedAtStart, parsed.data);

  // Before the (slow) downloads resolve, the CURRENT document changes: the user
  // (or another tab) adds a dial that did not exist when the import started.
  const currentDoc = structuredClone(importedAtStart);
  const { addDial } = await import('../.test-build/data/ops.js');
  addDial(currentDoc, 'https://during-download.example/', 'During');

  const downloads = await downloadIcons(urls, { fetchImpl: async () => okResponse() });
  // Completion applies against the CURRENT document, never the one captured
  // when the download started.
  applyLegacyIconsInPlace(currentDoc, parsed.data, downloads, report);

  assert.ok(currentDoc.dials.some((d) => d.url === 'https://during-download.example/'), 'the edit made during the download survives');
  assert.equal(report.icons.downloaded, 44, 'icons still attached to all 44 imported dials');
  assert.ok(currentDoc.dials.filter((d) => d.iconSource === 'backup').length === 44);
});

test('when every icon download fails, the report still records accurate counts from a throwaway clone -- this is the computation settings.ts uses instead of calling mutate', async () => {
  const parsed = parseLegacyBackup(fixture);
  const base = createDefaultDoc();
  const { doc: importedAtStart, report } = applyLegacyImport(parsed.data, base, 'merge');
  const urls = pendingLegacyIconUrls(importedAtStart, parsed.data);
  assert.equal(urls.length, 44);

  const downloads = await downloadIcons(urls, {
    fetchImpl: async () => new Response('gone', { status: 404 }),
  });
  assert.equal([...downloads.values()].every((d) => !d.ok), true, 'every download failed in this scenario');

  // This mirrors exactly what settings.ts's runLegacyImport does in this
  // case: it does NOT call ctx.mutate (there is nothing to merge), but it
  // still runs applyLegacyIconsInPlace on a throwaway clone purely so the
  // report's counts are accurate -- `before` proves that clone is never the
  // document that would be saved.
  const before = structuredClone(importedAtStart);
  applyLegacyIconsInPlace(structuredClone(importedAtStart), parsed.data, downloads, report);

  assert.deepEqual(report.icons, { total: 44, downloaded: 0, failed: report.icons.failed, keptExisting: [] });
  assert.equal(report.icons.failed.length, 44, 'every dial that had a backup icon link is reported as failed');
  assert.deepEqual(importedAtStart, before, 'the real, would-be-saved document is untouched by computing the report');
});

test('L-01: a legacy icon import clears a stale iconThumb so it is never left holding the previous icon', () => {
  const { parsed, doc } = docFor([{ type: 'web', name: 'One', target: 'https://example.org/a', bgImage: 'https://lh3.googleusercontent.com/d/abc' }]);
  const THUMB_A = 'data:image/png;base64,QUFBQQ==';
  const ICON_B = 'data:image/png;base64,QkJCQg==';
  doc.dials[0].iconType = 'upload';
  doc.dials[0].iconData = 'data:image/png;base64,QUFBQUE=';
  doc.dials[0].iconThumb = THUMB_A;
  doc.dials[0].iconSource = 'backup';
  const downloads = new Map([['https://lh3.googleusercontent.com/d/abc', { ok: true, dataUrl: ICON_B }]]);
  applyLegacyIconsInPlace(doc, parsed.data, downloads, {});
  assert.equal(doc.dials[0].iconData, ICON_B);
  assert.notEqual(doc.dials[0].iconThumb, THUMB_A, 'the thumbnail of icon A must not survive next to icon B');
  assert.equal(doc.dials[0].iconThumb, undefined, 'cleared so the migration pass regenerates it from icon B');
});
