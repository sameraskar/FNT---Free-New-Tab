import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { iconCandidates, isGenericPlaceholder, originOf } from '../.test-build/ui/icons.js';
import * as iconsModule from '../.test-build/ui/icons.js';

const SRC = 'src';

function sourceFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...sourceFiles(full));
    else if (full.endsWith('.ts')) out.push(full);
  }
  return out;
}

function readSource(file) {
  return readFileSync(file, 'utf8');
}

test('favicon candidates try the site origin first, in the documented order', () => {
  const browserSrc = 'chrome-extension://abc/_favicon/?pageUrl=https%3A%2F%2Fwww.perplexity.ai%2F';
  const candidates = iconCandidates('https://www.perplexity.ai/foo', browserSrc);
  assert.deepEqual(candidates.map((c) => c.source), ['favicon.ico', 'apple-touch-icon', 'apple-touch-icon', 'browser']);
  assert.deepEqual(
    candidates.slice(0, 3).map((c) => c.url),
    [
      'https://www.perplexity.ai/favicon.ico',
      'https://www.perplexity.ai/apple-touch-icon.png',
      'https://www.perplexity.ai/apple-touch-icon-precomposed.png',
    ],
    'the dial origin only, and never a page fetch before these',
  );
  assert.equal(candidates.at(-1).url, browserSrc);
});

test('non-http dials produce no icon candidates', () => {
  assert.equal(originOf('javascript:alert(1)'), null);
  assert.deepEqual(iconCandidates('javascript:alert(1)', null), []);
});

test('the head-parsing step is gone for good', () => {
  assert.equal('iconsFromHead' in iconsModule, false, 'no exported head parser');
  const source = readSource(join(SRC, 'ui/icons.ts'));
  assert.equal(/html-head|<link\b|response\.text\(\)/.test(source), false, 'no page HTML is read');
});

test('icons.ts never fetches anything, let alone a dial target URL', () => {
  const source = readSource(join(SRC, 'ui/icons.ts'));
  assert.equal(/(^|[^.\w])fetch\s*\(/.test(source), false, 'no fetch call in the icon chain');
  assert.equal(/XMLHttpRequest/.test(source), false, 'no XHR in the icon chain');
  assert.equal(/fetch\s*\(\s*(rawUrl|pageUrl|targetUrl|dial\.url|url)\b/.test(source), false, 'never fetch a dial URL');
});

test('every fetch call site in src is an allowed one (weather or import-time icon download)', () => {
  const allowed = new Set([join(SRC, 'ui/weather.ts'), join(SRC, 'data/icon-import.ts'), join(SRC, 'sync/webdav.ts')]);
  const offenders = [];
  for (const file of sourceFiles(SRC)) {
    // Standalone fetch( only: fetchImpl( is the injectable import-time downloader.
    if (/(^|[^.\w])fetch\s*\(/.test(readSource(file)) && !allowed.has(file)) offenders.push(file);
  }
  assert.deepEqual(offenders, [], 'no fetches outside weather and the import-time icon downloader');
});

test('a uniform grey globe is rejected, a colourful icon is kept', () => {
  const originalDocument = globalThis.document;
  const pixels = (rgba) => {
    const data = new Uint8ClampedArray(16 * 4);
    for (let i = 0; i < data.length; i += 4) data.set(rgba, i);
    return { data };
  };
  const fakeCanvas = (rgba) => ({
    width: 4,
    height: 4,
    getContext: () => ({ drawImage() {}, getImageData: () => pixels(rgba) }),
  });
  try {
    globalThis.document = { createElement: () => fakeCanvas([150, 150, 150, 255]) };
    assert.equal(isGenericPlaceholder({ naturalWidth: 4, naturalHeight: 4 }), true, 'grey globe rejected');

    globalThis.document = { createElement: () => fakeCanvas([230, 70, 40, 255]) };
    assert.equal(isGenericPlaceholder({ naturalWidth: 4, naturalHeight: 4 }), false, 'real icon kept');

    globalThis.document = { createElement: () => fakeCanvas([150, 150, 150, 0]) };
    assert.equal(isGenericPlaceholder({ naturalWidth: 4, naturalHeight: 4 }), false, 'transparent pixels are not a globe');
  } finally {
    globalThis.document = originalDocument;
  }
});
