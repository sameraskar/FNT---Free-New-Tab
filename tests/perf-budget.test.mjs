import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createDefaultDoc } from '../.test-build/data/defaults.js';
import {
  SNAPSHOT_KEY,
  SNAPSHOT_MAX_CHARS,
  readBootSnapshot,
  writeBootSnapshot,
} from '../.test-build/data/snapshot.js';

const memory = new Map();
const memoryStorage = {
  getItem: (k) => (memory.has(k) ? memory.get(k) : null),
  setItem: (k, v) => memory.set(k, String(v)),
  removeItem: (k) => memory.delete(k),
  clear: () => memory.clear(),
};

async function withStorage(fn) {
  const prev = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { value: memoryStorage, configurable: true, writable: true });
  try {
    return await fn();
  } finally {
    if (prev) Object.defineProperty(globalThis, 'localStorage', prev);
    else delete globalThis.localStorage;
  }
}

function make44DialDoc() {
  const doc = createDefaultDoc(false);
  doc.folders = [];
  doc.notes = [{ id: 'n1', title: 'Note 1', body: 'Sample note', updatedAt: 1 }];
  doc.dials = [];
  const iconData = `data:image/png;base64,${'A'.repeat(43_800)}`;
  const iconThumb = `data:image/jpeg;base64,${'B'.repeat(1_800)}`;
  for (let i = 0; i < 44; i += 1) {
    doc.dials.push({
      id: `d-${i}`,
      title: `Site ${i + 1}`,
      url: `https://site${i + 1}.example.com/`,
      folderId: null,
      position: i,
      iconType: 'upload',
      iconData,
      iconThumb,
      iconSource: 'user',
      color: '#4F8DF7',
      createdAt: 1000 + i,
      updatedAt: 1000 + i,
    });
  }
  return doc;
}

function traceStaticImports(entry) {
  const visited = new Set();
  const walk = (file) => {
    const norm = file.replace(/\\/g, '/');
    if (visited.has(norm) || !existsSync(norm)) return;
    visited.add(norm);
    const src = readFileSync(norm, 'utf8');
    const re = /(?:from\s+['"]|import\s+['"])(\.{1,2}\/[^'"]+)['"]/g;
    let m;
    const dir = norm.slice(0, norm.lastIndexOf('/'));
    while ((m = re.exec(src))) {
      walk(join(dir, m[1]));
    }
  };
  walk(entry);
  return [...visited].sort();
}

function dirSize(dir) {
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) total += dirSize(full);
    else total += statSync(full).size;
  }
  return total;
}

test('perf budget: snapshot stays compact for a 44-dial profile and parses under 25ms', () => withStorage(async () => {
  memory.clear();
  assert.ok(SNAPSHOT_MAX_CHARS <= 350_000, `SNAPSHOT_MAX_CHARS ${SNAPSHOT_MAX_CHARS} <= 350000`);
  const doc = make44DialDoc();
  const written = writeBootSnapshot(doc, {});
  assert.equal(written.written, true);
  assert.ok(written.chars <= 150_000, `44-dial snapshot ${written.chars} <= 150000 chars`);
  assert.ok(memory.get(SNAPSHOT_KEY).length <= SNAPSHOT_MAX_CHARS);

  const runs = [];
  let lastSnap = null;
  for (let i = 0; i < 10; i += 1) {
    const t0 = performance.now();
    lastSnap = readBootSnapshot();
    runs.push(performance.now() - t0);
  }
  const avgMs = runs.reduce((a, b) => a + b, 0) / runs.length;
  assert.ok(avgMs < 25, `readBootSnapshot avg ${avgMs.toFixed(2)}ms < 25ms`);
  assert.equal(lastSnap.doc.dials.length, 44, 'all 44 dials kept in snapshot');
  assert.ok(lastSnap.doc.dials.every((d) => typeof d.iconThumb === 'string' && d.iconThumb.length > 0), 'all 44 thumbnails kept');
  assert.ok(lastSnap.doc.dials.every((d) => !d.iconData), 'full iconData omitted when iconThumb exists');
}));

test('perf budget: eager boot module graph excludes sync, importers, recovery, reclaim, shortcuts, and icon-thumb', () => {
  const modules = traceStaticImports('.test-build/newtab.js').map((f) => f.replace(/^\.test-build\//, ''));
  for (const forbidden of [
    'sync/coordinator.js',
    'sync/crypto.js',
    'sync/engine.js',
    'sync/webdav.js',
    'data/collections.js',
    'data/importers.js',
    'ui/recovery.js',
    'data/icon-thumb.js',
    'data/reclaim.js',
    'ui/shortcuts.js',
  ]) {
    assert.equal(modules.includes(forbidden), false, `eager boot must not import ${forbidden}`);
  }
  assert.ok(modules.length <= 26, `eager boot module count ${modules.length} <= 26`);
});

test('perf budget: dist/chromium and dist/firefox unpacked and zipped sizes stay within budget without unreferenced webp files', () => {
  const targets = [
    { dir: 'dist/chromium', zip: 'dist/chromium.zip' },
    { dir: 'dist/firefox', zip: 'dist/firefox.zip' },
  ];
  const missing = targets.filter((t) => !existsSync(t.dir) || !existsSync(t.zip));
  if (missing.length > 0) {
    if (process.env.CI) {
      assert.fail(`CI must build dist packages before running perf-budget tests; missing: ${missing.map((m) => m.zip).join(', ')}`);
    }
    return;
  }
  for (const target of targets) {
    assert.ok(existsSync(`${target.dir}/manifest.json`), `${target.dir}/manifest.json exists`);
    const unpacked = dirSize(target.dir);
    const zipped = statSync(target.zip).size;
    assert.ok(unpacked <= 750 * 1024, `${target.dir} unpacked ${(unpacked / 1024).toFixed(1)} KB <= 750 KB`);
    assert.ok(zipped <= 260 * 1024, `${target.zip} ${(zipped / 1024).toFixed(1)} KB <= 260 KB`);
    const wpFiles = existsSync(`${target.dir}/wallpapers`) ? readdirSync(`${target.dir}/wallpapers`) : [];
    assert.equal(wpFiles.some((f) => f.endsWith('.webp')), false, `${target.dir}/wallpapers ships only bundled SVG presets`);
  }
});
