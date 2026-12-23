import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

function hexToRgb(hex) {
  const clean = hex.replace('#', '');
  const full = clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean;
  return [
    parseInt(full.slice(0, 2), 16),
    parseInt(full.slice(2, 4), 16),
    parseInt(full.slice(4, 6), 16),
  ];
}

function relLum([r, g, b]) {
  return [r, g, b]
    .map((v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    })
    .reduce((acc, c, i) => acc + c * [0.2126, 0.7152, 0.0722][i], 0);
}

function contrastRatio(hexA, hexB) {
  const l1 = relLum(hexToRgb(hexA));
  const l2 = relLum(hexToRgb(hexB));
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

test('F-25 and F-26: dark primary buttons and light danger/error text meet WCAG AA 4.5:1 contrast', () => {
  const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');

  const darkBtnHex = css.match(/--accent-btn:\s*(#[0-9a-f]{6})/i)?.[1];
  assert.ok(darkBtnHex, 'dark --accent-btn token defined');
  const darkBtnContrast = contrastRatio('#ffffff', darkBtnHex);
  assert.ok(darkBtnContrast >= 4.5, `dark primary button contrast ${darkBtnContrast.toFixed(2)} >= 4.5`);
  assert.match(css, /\.btn-primary\s*\{[^}]*var\(--accent-btn\)/);
  assert.match(css, /\.search-submit\s*\{[^}]*var\(--accent-btn\)/);

  const lightBlock = css.slice(css.indexOf(':root[data-theme="light"]'), css.indexOf('/* ---------- focus mode ---------- */'));
  const lightBtnHex = lightBlock.match(/--accent-btn:\s*(#[0-9a-f]{6})/i)?.[1];
  assert.ok(lightBtnHex, 'light --accent-btn token defined');
  assert.ok(contrastRatio('#ffffff', lightBtnHex) >= 4.5, 'light primary button >= 4.5');

  const lightDangerHex = lightBlock.match(/\.btn-danger\s*\{[^}]*color:\s*(#[0-9a-f]{6})/i)?.[1];
  assert.ok(lightDangerHex, 'light .btn-danger colour overridden');
  assert.ok(
    contrastRatio(lightDangerHex, '#ffffff') >= 4.5,
    `light danger contrast ${contrastRatio(lightDangerHex, '#ffffff').toFixed(2)} >= 4.5`,
  );

  const lightErrorHex = lightBlock.match(/\.dialog\s+\.error[\s\S]*?color:\s*(#[0-9a-f]{6})/i)?.[1];
  assert.ok(lightErrorHex, 'light .dialog .error colour overridden');
  assert.ok(
    contrastRatio(lightErrorHex, '#ffffff') >= 4.5,
    `light error contrast ${contrastRatio(lightErrorHex, '#ffffff').toFixed(2)} >= 4.5`,
  );
  assert.match(lightBlock, /\.ctx-menu\s+button\.danger/);

  // grid.ts uses .danger class rather than hardcoded pale inline red.
  const gridSrc = readFileSync(new URL('../src/ui/grid.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(gridSrc, /color:#ff9d94/i);
});

test('F-29: focus mode collapses hidden topbar actions on mobile while preserving focus toggle', () => {
  const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
  const mobileBlock = css.slice(css.indexOf('@media (max-width: 720px)'));
  assert.match(
    mobileBlock,
    /body\[data-focus-mode="true"\]\s+\.topbar-actions\s+\.btn-compact[\s\S]*?display:\s*none/,
    'mobile focus mode collapses Add dial button',
  );
  assert.match(
    mobileBlock,
    /body\[data-focus-mode="true"\]\s+\.topbar-actions\s+\[aria-label="Settings"\][\s\S]*?display:\s*none/,
    'mobile focus mode collapses Settings button',
  );
  assert.doesNotMatch(mobileBlock, /focus-toggle[\s\S]{0,60}display:\s*none/, 'focus toggle remains visible');
});

test('F-28: folder overlay traps context menu focus and confirms delete with keep/delete choices', () => {
  const appSrc = readFileSync(new URL('../src/app.ts', import.meta.url), 'utf8');
  assert.match(appSrc, /if \(menu\) \{[\s\S]*menuBtns[\s\S]*preventDefault\(\)/, 'context menu traps Tab focus');
  assert.match(appSrc, /closeMenu\(true\)/, 'Escape restores focus to opener dial');
  assert.match(appSrc, /Choose what happens to the dials inside\./, 'folder header Delete offers confirmation dialog');
  assert.match(appSrc, /Move dials out/);
  assert.match(appSrc, /Delete dials too/);
});
