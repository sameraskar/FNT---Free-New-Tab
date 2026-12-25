import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DEFAULT_GLOW_COLOR, createDefaultDoc } from '../.test-build/data/defaults.js';
import { validateDoc } from '../.test-build/data/doc.js';

test('hoverGlowColor defaults to blue and round-trips valid hex values through validateDoc', () => {
  const doc = createDefaultDoc();
  assert.equal(doc.settings.hoverGlowColor, DEFAULT_GLOW_COLOR);
  assert.match(DEFAULT_GLOW_COLOR, /^#[0-9a-f]{6}$/i);

  doc.settings.hoverGlowColor = '#ff5500';
  const checked = validateDoc(JSON.parse(JSON.stringify(doc)));
  assert.equal(checked.ok, true);
  assert.equal(checked.doc.settings.hoverGlowColor, '#ff5500');
  assert.equal(checked.sanitized.colorsSanitised, 0);

  // Older 1.1.0 documents without hoverGlowColor get the default without counting as sanitised.
  const older = JSON.parse(JSON.stringify(doc));
  delete older.settings.hoverGlowColor;
  const upgraded = validateDoc(older);
  assert.equal(upgraded.ok, true);
  assert.equal(upgraded.doc.settings.hoverGlowColor, DEFAULT_GLOW_COLOR);
  assert.equal(upgraded.sanitized.colorsSanitised, 0);
});

test('invalid hoverGlowColor is dropped, replaced with default, and counted in colorsSanitised', () => {
  for (const bad of ['red', 'javascript:alert(1)', 'url(x)', '#12', 'rgb(0,0,0)']) {
    const doc = createDefaultDoc();
    doc.settings.hoverGlowColor = bad;
    const checked = validateDoc(doc);
    assert.equal(checked.ok, true);
    assert.equal(checked.doc.settings.hoverGlowColor, DEFAULT_GLOW_COLOR, `rejected ${bad}`);
    assert.equal(checked.sanitized.colorsSanitised, 1, `counted ${bad}`);
  }
});

test('glow CSS removes tile hover outline and applies var(--glow-color) strictly to icons', () => {
  const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
  assert.doesNotMatch(
    css,
    /\.dial:not\(\.dial-folder\):not\(\.dial-add\):hover \.dial-tile\s*\{[^}]*rgba\(255,\s*255,\s*255,\s*0\.10\)/,
    'tile hover background fill removed',
  );
  const iconTileRule = css.match(/\.dial:not\(\.dial-folder\):not\(\.dial-add\) \.dial-tile\s*\{([^}]*)\}/)?.[1] ?? '';
  assert.match(iconTileRule, /overflow:\s*visible/, 'icon-only tile does not clip drop-shadow into a rounded square');

  const glowBlock = css.slice(css.indexOf('/* ---------- hover glow ---------- */'));
  assert.ok(glowBlock.includes('var(--glow-color, #468cff)'), 'glow uses the configurable CSS variable');
  assert.doesNotMatch(glowBlock, /\.dial-label/, 'label never glows');
  assert.doesNotMatch(glowBlock, /box-shadow\s*:/, 'no tile box-shadow outline glow in icon-only or boxed mode');
  assert.match(glowBlock, /data-dial-style="boxed"[^}]*\.dial-glow/, 'boxed mode glows via the under-layer only');
  assert.match(glowBlock, /data-dial-style="icon"[^}]*\.dial-glow/, 'icon mode glows via the under-layer only');
});

test('Group D: hover glow uses smooth compositor-only opacity layer with static foreground icon and reduced-motion guard', () => {
  const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
  const glowBlock = css.slice(css.indexOf('/* ---------- hover glow ---------- */'));

  // Under-layer animates opacity smoothly and is pre-promoted on its own compositor layer.
  const baseGlowRule = glowBlock.match(/\.dial-glow\s*\{([^}]*)\}/)?.[1] ?? '';
  assert.match(baseGlowRule, /opacity:\s*0/, 'glow rests at opacity 0');
  assert.match(baseGlowRule, /will-change:\s*opacity/, 'glow layer is pre-promoted for opacity');
  assert.match(baseGlowRule, /transition:\s*opacity\s+(\d+)ms\s+cubic-bezier/, 'glow uses smooth cubic-bezier opacity fade-out');
  const outMs = Number(baseGlowRule.match(/transition:\s*opacity\s+(\d+)ms/)?.[1] ?? 0);
  assert.ok(outMs >= 300, `fade-out duration ${outMs}ms >= 300ms`);

  const hoverMatch = glowBlock.match(/opacity:\s*1;\s*transition:\s*opacity\s+(\d+)ms\s+cubic-bezier/);
  assert.ok(hoverMatch, 'hover-in uses smooth cubic-bezier opacity transition');
  assert.ok(Number(hoverMatch[1]) >= 300, `hover-in duration ${hoverMatch[1]}ms >= 300ms`);

  // Foreground icon never changes filter, opacity, or animation on hover.
  assert.doesNotMatch(glowBlock, /\.dial-tile\s*>?\s*img/, 'no hover glow rules touch foreground img');
  assert.doesNotMatch(glowBlock, /\.dial-tile\s*>?\s*\.letter/, 'no hover glow rules touch foreground letter');

  // Reduced motion disables the transition.
  const rmBlock = glowBlock.slice(glowBlock.indexOf('@media (prefers-reduced-motion: reduce)'));
  assert.match(rmBlock, /\.dial-glow[\s\S]*?transition:\s*none/, 'prefers-reduced-motion disables glow transition');
});

test('Group D: grid renders .dial-glow under foreground icons, syncs thumb upgrade, and omits glow on folders and add tile', async () => {
  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM('<!doctype html><html><body><div class="grid" id="grid"></div></body></html>');
  const keys = ['window', 'document', 'HTMLElement', 'Element', 'Node', 'Event', 'KeyboardEvent', 'MouseEvent', 'CustomEvent'];
  const saved = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  for (const k of keys) {
    if (dom.window[k] !== undefined) Object.defineProperty(globalThis, k, { value: dom.window[k], configurable: true, writable: true });
  }
  try {
    const { renderGrid, refreshDialTiles } = await import('../.test-build/ui/grid.js');
    const doc = createDefaultDoc(false);
    const thumb = 'data:image/png;base64,thumbData';
    const full = 'data:image/png;base64,fullData';
    doc.folders = [{ id: 'f1', title: 'Folder', position: 0, updatedAt: 1 }];
    doc.dials = [
      { id: 'd-up', title: 'Upload', url: 'https://upload.example/', folderId: null, position: 0, iconType: 'upload', iconThumb: thumb, color: '#4F8DF7', createdAt: 1, updatedAt: 1 },
      { id: 'd-lt', title: 'Letter', url: 'https://letter.example/', folderId: null, position: 1, iconType: 'letter', color: '#3FBF9B', createdAt: 1, updatedAt: 1 },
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

    const uploadTile = grid.querySelector('.dial[data-dial-id="d-up"] .dial-tile');
    const fgImg = uploadTile.querySelector('img');
    const glow = uploadTile.querySelector('.dial-glow');
    const glowImg = uploadTile.querySelector('.dial-glow-img');
    assert.ok(fgImg && !fgImg.classList.contains('dial-glow-img'), 'querySelector("img") resolves to foreground icon');
    assert.equal(glow.getAttribute('aria-hidden'), 'true');
    assert.equal(glowImg.getAttribute('src'), thumb);

    // Adopting full icon upgrades BOTH foreground img and .dial-glow-img together.
    doc.dials[0].iconData = full;
    refreshDialTiles(grid, doc);
    assert.equal(fgImg.getAttribute('src'), full, 'foreground icon upgraded');
    assert.equal(glowImg.getAttribute('src'), full, 'glow image upgraded in sync');

    // Letter dial gets glyph glow without duplicating textContent.
    const letterNode = grid.querySelector('.dial[data-dial-id="d-lt"] .dial-tile');
    assert.ok(letterNode.querySelector('.dial-glow .dial-glow-letter')?.getAttribute('data-letter') === 'L');
    assert.equal(letterNode.textContent, 'L');

    // Folder and Add dial tiles never get .dial-glow.
    assert.equal(grid.querySelector('.dial-folder .dial-glow'), null);
    assert.equal(grid.querySelector('.dial-add .dial-glow'), null);
  } finally {
    for (const [k, d] of saved) {
      if (d) Object.defineProperty(globalThis, k, d);
      else delete globalThis[k];
    }
  }
});
