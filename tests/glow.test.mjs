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
  assert.match(glowBlock, /data-dial-style="boxed"[^}]*\.dial-tile img/, 'boxed mode glows the icon image only');
});
