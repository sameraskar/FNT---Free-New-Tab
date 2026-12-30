import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { createDefaultDoc } from '../.test-build/data/defaults.js';
import { startBootTiming, markSnapshotPaint, markAuthoritativeReady, finalizeBootTiming } from '../.test-build/boot-timing.js';

test('app.ts does not statically import settings, weather, panels, or backup', () => {
  const src = readFileSync(new URL('../src/app.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /^import\s+.*from\s+['"]\.\/ui\/settings['"]/m);
  assert.doesNotMatch(src, /^import\s+.*from\s+['"]\.\/ui\/weather['"]/m);
  assert.doesNotMatch(src, /^import\s+.*from\s+['"]\.\/data\/backup['"]/m);
  assert.doesNotMatch(src, /^import\s+\{\s*createRail\s*\}\s+from\s+['"]\.\/ui\/panels['"]/m);
  assert.match(src, /import\('\.\/ui\/settings'\)/);
  const authSrc = readFileSync(new URL('../src/data/authoritative.ts', import.meta.url), 'utf8');
  assert.match(authSrc, /import\('\.\/backup'\)/);
  assert.match(src, /import\('\.\/ui\/panels'\)/);
});

test('panels.ts lazy-loads panel submodules dynamically on first open', () => {
  const src = readFileSync(new URL('../src/ui/panels.ts', import.meta.url), 'utf8');
  for (const name of ['bookmarks', 'history', 'topsites', 'apps', 'todos', 'notes']) {
    assert.match(src, new RegExp(`import\\('\\./panels/${name}'\\)`), `${name} panel is lazy-loaded`);
  }
  assert.match(src, /import\('\.\/weather'\)/, 'weather panel is lazy-loaded');
});

test('solid, gradient, and preset wallpapers paint synchronously with zero IndexedDB hits', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="wallpaper"><div class="wp-layer"></div><div class="wp-dim"></div><div class="wp-glow"></div></div></body></html>');
  const prevDoc = globalThis.document;
  globalThis.document = dom.window.document;
  const { applyWallpaper } = await import('../.test-build/ui/wallpaper.js');
  try {
    let blobCalls = 0;
    const adapter = {
      getBlob: async () => {
        blobCalls += 1;
        return null;
      },
    };
    const layer = dom.window.document.querySelector('.wp-layer');

    for (const mode of ['color', 'gradient', 'preset']) {
      const settings = createDefaultDoc().settings;
      settings.wallpaper.mode = mode;
      settings.wallpaper.color = '#223344';
      settings.wallpaper.gradientId = 'accent-fade';
      settings.wallpaper.presetId = 'quiet-dusk';
      // Call without awaiting: must paint synchronously on the same tick.
      const p = applyWallpaper(settings, adapter);
      assert.equal(dom.window.document.getElementById('wallpaper').dataset.wallpaperMode, mode);
      if (mode === 'color') {
        assert.equal(layer.style.backgroundImage, 'none');
      } else if (mode === 'gradient') {
        assert.match(layer.style.backgroundImage, /linear-gradient/);
      } else {
        assert.match(layer.style.backgroundImage, /quiet-dusk\.svg/);
      }
      await p;
    }
    assert.equal(blobCalls, 0, 'zero IndexedDB getBlob calls for color, gradient, or preset');
  } finally {
    globalThis.document = prevDoc;
  }
});

test('dial images decode async and uncached folder preview favicons defer until hydrated', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="grid"></div></body></html>');
  const prevDoc = globalThis.document;
  const prevNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  globalThis.document = dom.window.document;
  Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true, writable: true });
  const { renderGrid, clearFaviconCache, hydrateFolderPreviews } = await import('../.test-build/ui/grid.js');
  try {
    clearFaviconCache();
    const doc = createDefaultDoc(false);
    doc.folders = [{ id: 'f1', title: 'Deferred', position: 0, updatedAt: 1 }];
    doc.dials = [
      { id: 'd-up', title: 'Up', url: 'https://up.example/', folderId: null, position: 0, iconType: 'upload', iconData: 'data:image/png;base64,AAAA', createdAt: 1, updatedAt: 1 },
      { id: 'd-in', title: 'Inside', url: 'https://inside.example/', folderId: 'f1', position: 0, iconType: 'favicon', createdAt: 1, updatedAt: 1 },
    ];
    const grid = dom.window.document.getElementById('grid');
    renderGrid(grid, {
      getDoc: () => doc,
      mutate: async () => undefined,
      addDial: () => undefined,
      newFolder: () => undefined,
      editDial: () => undefined,
      openFolder: () => undefined,
    });

    const uploadImg = grid.querySelector('[data-dial-id="d-up"] img');
    assert.equal(uploadImg.getAttribute('decoding'), 'async', 'dial tile decodes async');

    const deferredMini = grid.querySelector('[data-folder-id="f1"] .mini[data-defer-icon-url="https://inside.example/"]');
    assert.ok(deferredMini, 'uncached folder preview favicon deferred until idle/hover/open');
    assert.equal(deferredMini.querySelector('img'), null, 'no immediate img created for uncached preview');

    const hydratedCount = hydrateFolderPreviews(grid);
    assert.equal(hydratedCount, 1);
    const previewImg = grid.querySelector('[data-folder-id="f1"] .mini img');
    assert.ok(previewImg, 'preview hydrated after idle/hover trigger');
    assert.equal(previewImg.getAttribute('decoding'), 'async', 'folder preview decodes async');
  } finally {
    globalThis.document = prevDoc;
    if (prevNav) Object.defineProperty(globalThis, 'navigator', prevNav);
    else delete globalThis.navigator;
  }
});

test('44-dial structured snapshot renders via DOM APIs only and records boot timing marks', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="grid"></div></body></html>');
  const prevDoc = globalThis.document;
  globalThis.document = dom.window.document;
  const { renderGrid } = await import('../.test-build/ui/grid.js');
  try {
    const doc = createDefaultDoc(false);
    for (let i = 0; i < 44; i += 1) {
      doc.dials.push({
        id: `d-${i}`,
        title: `Site ${i}`,
        url: `https://site-${i}.example/`,
        folderId: null,
        position: i,
        iconType: 'letter',
        color: '#4F8DF7',
        createdAt: i,
        updatedAt: i,
      });
    }
    const grid = dom.window.document.getElementById('grid');
    startBootTiming();
    renderGrid(grid, {
      getDoc: () => doc,
      mutate: async () => undefined,
      addDial: () => undefined,
      newFolder: () => undefined,
      editDial: () => undefined,
      openFolder: () => undefined,
    });
    markSnapshotPaint();
    markAuthoritativeReady();
    const entry = finalizeBootTiming('warm', entryFullFallback(grid));
    assert.equal(typeof entry.snapshotPaintMs, 'number');
    assert.equal(typeof entry.authoritativeReadyMs, 'number');
    assert.ok(grid.querySelectorAll('.dial[data-dial-id]').length > 0);
  } finally {
    globalThis.document = prevDoc;
  }
});

function entryFullFallback(grid) {
  return grid.children.length > 0 ? 1 : 0;
}
