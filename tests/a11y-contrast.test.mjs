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

test('dark primary buttons and light danger/error text meet WCAG AA 4.5:1 contrast', () => {
  const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');

  const darkBtnHex = css.match(/--accent-btn:\s*(#[0-9a-f]{6})/i)?.[1];
  assert.ok(darkBtnHex, 'dark --accent-btn token defined');
  const darkBtnContrast = contrastRatio('#ffffff', darkBtnHex);
  assert.ok(darkBtnContrast >= 4.5, `dark primary button contrast ${darkBtnContrast.toFixed(2)} >= 4.5`);
  assert.match(css, /\.btn-primary\s*\{[^}]*var\(--accent-btn\)/);
  assert.match(css, /\.search-submit\s*\{[^}]*var\(--accent-btn\)/);

  const lightBlock = css.slice(css.indexOf(':root[data-theme="light"]'), css.indexOf('body[data-focus-mode="true"]'));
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

test('focus mode collapses hidden topbar actions on mobile while preserving focus toggle', () => {
  const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
  const mobileBlock = css.slice(css.indexOf('@media (max-width: 720px)'));
  assert.match(
    mobileBlock,
    /body\[data-focus-mode="true"\]\s+\.topbar-actions\s+\[aria-label="Settings"\][\s\S]*?display:\s*none/,
    'mobile focus mode collapses Settings button',
  );
  assert.doesNotMatch(mobileBlock, /focus-toggle[\s\S]{0,60}display:\s*none/, 'focus toggle remains visible');
});

test('folder overlay traps context menu focus and confirms delete with keep/delete choices', () => {
  const appSrc = readFileSync(new URL('../src/app.ts', import.meta.url), 'utf8');
  assert.match(appSrc, /if \(menu\) \{[\s\S]*menuBtns[\s\S]*preventDefault\(\)/, 'context menu traps Tab focus');
  assert.match(appSrc, /closeMenu\(true\)/, 'Escape restores focus to opener dial');
  assert.match(appSrc, /Choose what happens to the dials inside\./, 'folder header Delete offers confirmation dialog');
  assert.match(appSrc, /Move dials out/);
  assert.match(appSrc, /Delete dials too/);
});

function parseCssColor(value) {
  const trimmed = value.trim();
  if (trimmed.startsWith('#')) {
    const [r, g, b] = hexToRgb(trimmed);
    return { r, g, b, a: 1 };
  }
  const rgba = trimmed.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([0-9.]+))?\s*\)$/i);
  if (!rgba) throw new Error(`Unsupported CSS color: ${value}`);
  return {
    r: Number(rgba[1]),
    g: Number(rgba[2]),
    b: Number(rgba[3]),
    a: rgba[4] === undefined ? 1 : Number(rgba[4]),
  };
}

function blendOver(fg, bg) {
  const a = fg.a;
  return {
    r: Math.round(fg.r * a + bg.r * (1 - a)),
    g: Math.round(fg.g * a + bg.g * (1 - a)),
    b: Math.round(fg.b * a + bg.b * (1 - a)),
    a: 1,
  };
}

function contrastRgb(colorA, colorB) {
  const l1 = relLum([colorA.r, colorA.g, colorA.b]);
  const l2 = relLum([colorB.r, colorB.g, colorB.b]);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function isDarkForeground(cssColor) {
  const c = parseCssColor(cssColor);
  return c.a >= 0.85 && relLum([c.r, c.g, c.b]) < 0.15;
}

function readCustomProp(block, name) {
  const match = block.match(new RegExp(`${name}:\\s*([^;]+);`));
  return match ? match[1].trim() : null;
}

test('Light theme chrome surfaces and icons meet WCAG AA 4.5:1 on light and dark wallpapers, and dark theme tokens remain unchanged', () => {
  const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
  const darkRoot = css.slice(css.indexOf(':root {'), css.indexOf('}', css.indexOf(':root {')) + 1);
  assert.equal(readCustomProp(darkRoot, '--bg'), '#121417', 'dark --bg unchanged');
  assert.equal(readCustomProp(darkRoot, '--fg'), '#f2f4f6', 'dark --fg unchanged');
  assert.equal(readCustomProp(darkRoot, '--muted'), 'rgba(242, 244, 246, 0.62)', 'dark --muted unchanged');
  assert.equal(readCustomProp(darkRoot, '--faint'), 'rgba(242, 244, 246, 0.54)', 'dark --faint unchanged');
  assert.equal(readCustomProp(darkRoot, '--accent'), '#38a8b8', 'dark --accent matches unified ocean-teal palette');
  assert.equal(readCustomProp(darkRoot, '--accent-btn'), '#0f7688', 'dark --accent-btn matches unified ocean-teal palette');
  assert.equal(readCustomProp(darkRoot, '--surface-solid'), '#181b1f', 'dark --surface-solid unchanged');

  const lightStart = css.indexOf(':root[data-theme="light"]');
  const lightBlock = css.slice(lightStart, css.indexOf('body[data-focus-mode="true"]'));
  const lightVars = lightBlock.slice(0, lightBlock.indexOf('}') + 1);

  const bg = parseCssColor(readCustomProp(lightVars, '--bg'));
  const fg = parseCssColor(readCustomProp(lightVars, '--fg'));
  const muted = parseCssColor(readCustomProp(lightVars, '--muted'));
  const faint = parseCssColor(readCustomProp(lightVars, '--faint'));
  const accent = parseCssColor(readCustomProp(lightVars, '--accent'));
  const surface = parseCssColor(readCustomProp(lightVars, '--surface'));
  const surfaceSolid = parseCssColor(readCustomProp(lightVars, '--surface-solid'));
  const chromeScrim = parseCssColor(readCustomProp(lightVars, '--chrome-scrim'));
  const dialLabelBg = parseCssColor(lightBlock.match(/\.dial-label\s*\{[^}]*background:\s*([^;]+);/)?.[1]);
  const railBg = parseCssColor(lightBlock.match(/\.rail\s*\{[^}]*background:\s*([^;]+);/)?.[1]);
  const panelBg = parseCssColor(lightBlock.match(/\.panel\s*\{[^}]*background:\s*([^;]+);/)?.[1]);
  const danger = parseCssColor(lightBlock.match(/\.btn-danger\s*\{[^}]*color:\s*([^;]+);/)?.[1]);
  const error = parseCssColor(lightBlock.match(/\.dialog\s+\.error[\s\S]*?color:\s*([^;]+);/)?.[1]);

  const white = parseCssColor('#ffffff');
  const black = parseCssColor('#000000');
  const warmPaper = parseCssColor('#f3f1ec');
  const coolMist = parseCssColor('#eaf0f6');

  for (const [label, col] of [
    ['--fg', fg],
    ['--muted', muted],
    ['--faint', faint],
    ['--accent', accent],
    ['.btn-danger', danger],
    ['.dialog .error', error],
  ]) {
    assert.ok(relLum([col.r, col.g, col.b]) < 0.15, `light ${label} is dark (lum < 0.15)`);
    assert.ok(contrastRgb(col, white) >= 4.5, `light ${label} on #ffffff >= 4.5 (${contrastRgb(col, white).toFixed(2)})`);
    assert.ok(contrastRgb(col, bg) >= 4.5, `light ${label} on --bg >= 4.5 (${contrastRgb(col, bg).toFixed(2)})`);
    assert.ok(contrastRgb(col, surfaceSolid) >= 4.5, `light ${label} on --surface-solid >= 4.5`);
  }

  for (const [label, bgLayer, text] of [
    ['topbar icon-btn/dial-add scrim over white', blendOver(chromeScrim, white), fg],
    ['topbar icon-btn/dial-add scrim over black wallpaper', blendOver(chromeScrim, black), fg],
    ['dial label scrim over white', blendOver(dialLabelBg, white), fg],
    ['dial label scrim over black wallpaper', blendOver(dialLabelBg, black), fg],
    ['dial label directly over warm-paper light preset', warmPaper, fg],
    ['dial label directly over cool-mist light preset', coolMist, fg],
    ['search input over white', blendOver(surface, white), fg],
    ['search input over black wallpaper', blendOver(surface, black), fg],
    ['search placeholder over black wallpaper', blendOver(surface, black), faint],
    ['rail over black wallpaper', blendOver(railBg, black), fg],
    ['panel text over black wallpaper', blendOver(panelBg, black), fg],
    ['panel muted over black wallpaper', blendOver(panelBg, black), muted],
    ['panel faint over black wallpaper', blendOver(panelBg, black), faint],
  ]) {
    const ratio = contrastRgb(text, bgLayer);
    assert.ok(ratio >= 4.5, `${label} contrast ${ratio.toFixed(2)} >= 4.5`);
  }

  for (const re of [
    /\.topbar-actions\s+\.icon-btn\s*\{[^}]*color:\s*var\(--fg\)/,
    /\.rail-item\s*\{\s*color:\s*var\(--fg\)/,
    /\.rail-summon\s*\{[^}]*color:\s*var\(--fg\)/,
    /\.page-dot::before\s*\{[^}]*background:\s*rgba\(17,\s*20,\s*24/,
    /\.toggle\s*\{\s*background:\s*rgba\(17,\s*20,\s*24/,
    /\.toggle\[aria-checked="true"\]\s*\{\s*background:\s*var\(--accent\)/,
    /\.dial-label\s*\{[^}]*text-shadow:/,
    /body\[data-wallpaper-tone="light"\]\s+\.dial-label[\s\S]*?background:\s*transparent/,
    /\.dial-add\s+\.dial-tile\s*\{[^}]*color:\s*var\(--fg\)/,
    /\.onboarding-card\s*\{[^}]*color:\s*var\(--fg\)/,
    /\.toast\s*\{[^}]*color:\s*var\(--fg\)/,
  ]) {
    assert.match(lightBlock, re, `expected light theme override matching ${re}`);
  }
});

test('Light theme regression guard fails if light chrome foreground returns to a light colour', () => {
  const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
  const lightStart = css.indexOf(':root[data-theme="light"]');
  const lightBlock = css.slice(lightStart, css.indexOf('body[data-focus-mode="true"]'));
  const lightVars = lightBlock.slice(0, lightBlock.indexOf('}') + 1);

  assert.equal(isDarkForeground(readCustomProp(lightVars, '--fg')), true, 'actual --fg is dark');
  assert.equal(isDarkForeground(readCustomProp(lightVars, '--muted')), true, 'actual --muted is dark');
  assert.equal(isDarkForeground(readCustomProp(lightVars, '--faint')), true, 'actual --faint is dark');
  assert.equal(isDarkForeground('#f2f4f6'), false, 'guard rejects dark-mode off-white');
  assert.equal(isDarkForeground('rgba(242, 244, 246, 0.82)'), false, 'guard rejects pale translucent white');
  assert.equal(isDarkForeground('#d0d5dd'), false, 'guard rejects light grey');

  // Ensure no chrome rule inside the light block sets a pale #f... or rgba(242, 244, 246, ...)
  // foreground colour (excluding white text on solid accent .btn-primary).
  const withoutPrimary = lightBlock.replace(/:root\[data-theme="light"\]\s+\.btn-primary[\s\S]*?\}/, '');
  assert.doesNotMatch(withoutPrimary, /(^|[;{\s])color:\s*(#f[0-9a-f]{2,5}|rgba\(\s*242\s*,\s*244\s*,\s*246)/im);
});

test('dark-on-light wallpaper rules never override obscured, boxed, page-dot, or sibling hover states', async () => {
  const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');

  // Strip CSS comments and collect rules with active media context.
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = [];
  let i = 0;
  let order = 0;
  const parseBlock = (end, media) => {
    while (i < end) {
      while (i < end && /\s/.test(stripped[i])) i += 1;
      if (i >= end) break;
      const braceOpen = stripped.indexOf('{', i);
      if (braceOpen < 0 || braceOpen >= end) break;
      const prelude = stripped.slice(i, braceOpen).trim();
      let depth = 1;
      let j = braceOpen + 1;
      while (j < end && depth > 0) {
        if (stripped[j] === '{') depth += 1;
        else if (stripped[j] === '}') depth -= 1;
        j += 1;
      }
      const body = stripped.slice(braceOpen + 1, j - 1);
      if (prelude.startsWith('@media')) {
        const innerStart = i;
        i = braceOpen + 1;
        parseBlock(j - 1, prelude);
        void innerStart;
      } else if (!prelude.startsWith('@')) {
        const decls = {};
        for (const part of body.split(';')) {
          const colon = part.indexOf(':');
          if (colon < 0) continue;
          const prop = part.slice(0, colon).trim().toLowerCase();
          const val = part.slice(colon + 1).trim();
          if (prop && val) decls[prop] = val;
        }
        for (const sel of prelude.split(',')) {
          const trimmed = sel.trim();
          if (trimmed) rules.push({ sel: trimmed, media, decls, order: order++ });
        }
      }
      i = j;
    }
  };
  parseBlock(stripped.length, '');

  const mediaMatches = (media, width) => {
    if (!media) return true;
    const minM = media.match(/min-width:\s*(\d+)px/);
    const maxM = media.match(/max-width:\s*(\d+)px/);
    if (minM && width < Number(minM[1])) return false;
    if (maxM && width > Number(maxM[1])) return false;
    return true;
  };

  // Compute CSS specificity (id, class/attr/pseudo-class, type/pseudo-element),
  // accounting for :not(...) carrying the specificity of its inner argument.
  const specificity = (selector) => {
    let a = 0;
    let b = 0;
    let c = 0;
    const s = selector.replace(/:not\(([^()]*)\)/g, (_, inner) => {
      const [ia, ib, ic] = specificity(inner);
      a += ia;
      b += ib;
      c += ic;
      return '';
    });
    const noPseudoEl = s.replace(/::[a-z-]+/gi, () => { c += 1; return ''; });
    const noId = noPseudoEl.replace(/#[a-z0-9_-]+/gi, () => { a += 1; return ''; });
    const noAttr = noId.replace(/\[[^\]]+\]/g, () => { b += 1; return ''; });
    const noClass = noAttr.replace(/\.[a-z0-9_-]+/gi, () => { b += 1; return ''; });
    const noPseudoCls = noClass.replace(/:[a-z-]+(?:\([^)]*\))?/gi, () => { b += 1; return ''; });
    for (const token of noPseudoCls.split(/[\s>+~]+/)) {
      if (token && /^[a-z][a-z0-9_-]*$/i.test(token)) c += 1;
    }
    return [a, b, c];
  };
  const cmpSpec = (x, y) => (x[0] - y[0]) || (x[1] - y[1]) || (x[2] - y[2]);

  // Evaluate cascaded value for a selector list representing an element state.
  // `stateMatch(ruleSel)` returns true if the rule applies to the described state.
  const resolveProp = (width, prop, stateMatch) => {
    let best = null;
    for (const r of rules) {
      if (!mediaMatches(r.media, width)) continue;
      if (!(prop in r.decls)) continue;
      if (!stateMatch(r.sel)) continue;
      const spec = specificity(r.sel);
      if (!best || cmpSpec(spec, best.spec) > 0 || (cmpSpec(spec, best.spec) === 0 && r.order > best.order)) {
        best = { val: r.decls[prop], spec, sel: r.sel };
      }
    }
    return best?.val ?? null;
  };

  // Helper matching dark-theme on light-wallpaper context cleanly.
  const isDarkOnLightBase = (sel) => {
    if (sel.includes(':root[data-theme="light"]')) return false;
    return true;
  };

  // R-01: .rail-summon.is-obscured on dark-on-light, desktop (1280) and mobile (390), open & closed & focus-visible.
  const stripNot = (sel) => sel.replace(/:not\([^)]*\)/g, '');
  const matchSummon = ({ obscured, open, hovered, focused }) => (sel) => {
    if (!isDarkOnLightBase(sel)) return false;
    if (!sel.includes('.rail-summon')) return false;
    if (sel.includes('body[data-sidebar="hidden"]')) return false;
    if (sel.includes('.rail.open ~ .rail-summon') && !open) return false;
    const bare = stripNot(sel);
    if (bare.includes('.is-obscured') && !obscured) return false;
    if (sel.includes(':not(.is-obscured)') && obscured) return false;
    if (bare.includes(':hover') && !hovered) return false;
    if (sel.includes(':not(:hover)') && hovered) return false;
    if (bare.includes(':focus-visible') && !focused) return false;
    if (sel.includes(':not(:focus-visible)') && focused) return false;
    if (sel.includes('svg')) return false;
    return true;
  };

  // Desktop 1280: open & obscured (blurred) must hide; focus-visible must reveal; closed must stay visible (0.9).
  assert.equal(resolveProp(1280, 'opacity', matchSummon({ obscured: true, open: true, hovered: false, focused: false })), '0', 'R-01 desktop dark-on-light open rail obscures summon opacity');
  assert.equal(resolveProp(1280, 'pointer-events', matchSummon({ obscured: true, open: true, hovered: false, focused: false })), 'none', 'R-01 desktop dark-on-light open rail disables summon pointer-events');
  assert.equal(resolveProp(1280, 'opacity', matchSummon({ obscured: true, open: true, hovered: false, focused: true })), '1', 'R-01 desktop dark-on-light focused summon reveals opacity 1');
  assert.equal(resolveProp(1280, 'pointer-events', matchSummon({ obscured: true, open: true, hovered: false, focused: true })), 'auto', 'R-01 desktop dark-on-light focused summon restores pointer-events');
  assert.equal(resolveProp(1280, 'opacity', matchSummon({ obscured: false, open: false, hovered: false, focused: false })), '0.9', 'R-01 desktop dark-on-light closed rail keeps summon opacity 0.9');
  // Mobile 390: open & obscured must hide; closed must stay visible (0.9).
  assert.equal(resolveProp(390, 'opacity', matchSummon({ obscured: true, open: true, hovered: false, focused: false })), '0', 'R-01 mobile dark-on-light open rail obscures summon opacity');
  assert.equal(resolveProp(390, 'pointer-events', matchSummon({ obscured: true, open: true, hovered: false, focused: false })), 'none', 'R-01 mobile dark-on-light open rail disables summon pointer-events');
  assert.equal(resolveProp(390, 'opacity', matchSummon({ obscured: false, open: false, hovered: false, focused: false })), '0.9', 'R-01 mobile dark-on-light closed rail keeps summon opacity 0.9');

  // R-02: Boxed dial style on dark-on-light keeps full tile backing and transparent .letter.
  const matchBoxedLetter = (sel) => {
    if (!isDarkOnLightBase(sel)) return false;
    if (!sel.includes('.letter')) return false;
    if (sel.includes(':not([data-dial-style="boxed"])')) return false;
    return true;
  };
  const matchBoxedTile = (hovered) => (sel) => {
    if (!isDarkOnLightBase(sel)) return false;
    const bare = stripNot(sel);
    if (!bare.includes('.dial-tile')) return false;
    if (bare.includes('.letter') || bare.includes('img') || bare.includes('.dial-add') || bare.includes('.dial-folder') || bare.includes('.dial-skeleton')) return false;
    if (sel.includes(':not([data-dial-style="boxed"])')) return false;
    if (bare.includes(':hover') && !hovered) return false;
    if (bare.includes(':focus-visible')) return false;
    return true;
  };
  assert.equal(resolveProp(1280, 'background', matchBoxedLetter), 'none', 'R-02 boxed dark-on-light .letter stays transparent (no black capsule)');
  const boxedTileBg = resolveProp(1280, 'background', matchBoxedTile(false));
  const boxedTileHoverBg = resolveProp(1280, 'background', matchBoxedTile(true));
  assert.match(boxedTileBg ?? '', /rgba\(18,\s*20,\s*23,\s*0\.94\)/, 'R-02 boxed dark-on-light .dial-tile carries dark backing');
  assert.match(boxedTileHoverBg ?? '', /rgba\(18,\s*20,\s*23,\s*0\.94\)/, 'R-02 boxed dark-on-light .dial-tile keeps dark backing on hover');
  const gridSource = readFileSync(new URL('../src/ui/grid.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(gridSource, /tile\.style\.background\s*=/, 'R-02 boxed letter tiles must not use inline background that overrides wallpaper-tone CSS');

  // Verify letter glyph contrast >= 4.5:1 on boxed tile backing at dim 0 and dim 28 on all 3 light wallpapers.
  const defaults = readFileSync(new URL('../src/data/defaults.ts', import.meta.url), 'utf8');
  const letterColors = defaults.match(/const LETTER_COLORS = \[([^\]]+)\]/)?.[1]
    .split(',').map((value) => parseCssColor(value.trim().replaceAll("'", '')));
  const wallpapers = [
    ['warm paper', parseCssColor('#f3f1ec')],
    ['cool mist', parseCssColor('#eaf0f6')],
    ['bright upload', parseCssColor('#eceae4')],
  ];
  for (const [wpName, wp] of wallpapers) {
    for (const dim of [0, 0.28]) {
      const dimmed = blendOver(parseCssColor(`rgba(0, 0, 0, ${dim})`), wp);
      const tileBg = blendOver(parseCssColor(boxedTileBg), dimmed);
      for (const color of letterColors) {
        const ratio = contrastRgb(color, tileBg);
        assert.ok(ratio >= 4.5, `R-02 boxed ${wpName} dim ${dim}: ${ratio.toFixed(2)} >= 4.5`);
      }
    }
  }

  // R-03: .page-dot::before active, inactive, and hover must all be distinct in dark-on-light.
  const matchDotBefore = ({ active, hovered }) => (sel) => {
    if (!isDarkOnLightBase(sel)) return false;
    const bare = stripNot(sel);
    if (!bare.includes('.page-dot') || !bare.includes('::before')) return false;
    if (bare.includes('.is-active') && !active) return false;
    if (sel.includes(':not(.is-active)') && active) return false;
    if (bare.includes(':hover') && !hovered) return false;
    if (sel.includes(':not(:hover)') && hovered) return false;
    return true;
  };
  const dotInactive = resolveProp(1280, 'background', matchDotBefore({ active: false, hovered: false }));
  const dotHover = resolveProp(1280, 'background', matchDotBefore({ active: false, hovered: true }));
  const dotActive = resolveProp(1280, 'background', matchDotBefore({ active: true, hovered: false }));
  assert.notEqual(dotActive, dotInactive, 'R-03 active and inactive page dots must differ in dark-on-light');
  assert.notEqual(dotHover, dotInactive, 'R-03 hovered and inactive page dots must differ in dark-on-light');
  assert.notEqual(dotActive, dotHover, 'R-03 active and hovered page dots must differ in dark-on-light');
  const inactiveRgba = parseCssColor(dotInactive);
  for (const [wpName, wp] of wallpapers) {
    for (const dim of [0, 0.28]) {
      const dimmed = blendOver(parseCssColor(`rgba(0, 0, 0, ${dim})`), wp);
      const trayBg = blendOver(parseCssColor('rgba(18, 20, 23, 0.84)'), dimmed);
      const fg = blendOver(inactiveRgba, trayBg);
      const ratio = contrastRgb(fg, trayBg);
      assert.ok(ratio >= 3, `R-03 inactive page dot ${wpName} dim ${dim}: ${ratio.toFixed(2)} >= 3`);
    }
  }

  // Sibling leaks in the same dark-on-light block: .dial-add:hover .dial-tile and .dial-folder:hover border-color (with hover glow).
  const matchAddTile = (hovered) => (sel) => {
    if (!isDarkOnLightBase(sel)) return false;
    const bare = stripNot(sel);
    if (!bare.includes('.dial-add') || !bare.includes('.dial-tile')) return false;
    if (bare.includes(':focus-visible')) return false;
    if (bare.includes(':hover') && !hovered) return false;
    return true;
  };
  assert.notEqual(resolveProp(1280, 'border-color', matchAddTile(true)), resolveProp(1280, 'border-color', matchAddTile(false)), 'sibling: .dial-add:hover changes border-color in dark-on-light');

  const matchFolderTile = (hovered) => (sel) => {
    if (!isDarkOnLightBase(sel)) return false;
    const bare = stripNot(sel);
    if (!bare.includes('.dial-folder') || !bare.includes('.dial-tile')) return false;
    if (bare.includes('.mini') || bare.includes('.folder-preview')) return false;
    if (bare.includes(':focus-visible')) return false;
    if (bare.includes(':hover') && !hovered) return false;
    return true;
  };
  assert.notEqual(resolveProp(1280, 'border-color', matchFolderTile(true)), resolveProp(1280, 'border-color', matchFolderTile(false)), 'sibling: .dial-folder:hover glow changes border-color in dark-on-light');
});

test('dark letter tiles, folder previews, and inactive page dots stay legible over light wallpapers', () => {
  const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
  const letter = css.match(/:root:not\(\[data-theme="light"\]\) body\[data-wallpaper-tone="light"\] \.grid:not\(\[data-dial-style="boxed"\]\) \.dial:not\(\.dial-folder\):not\(\.dial-add\) \.dial-tile > \.letter\s*\{([^}]*)\}/)?.[1] ?? '';
  const mini = css.match(/:root:not\(\[data-theme="light"\]\) body\[data-wallpaper-tone="light"\] \.dial-folder \.mini\s*\{([^}]*)\}/)?.[1] ?? '';
  const dotRules = [...css.matchAll(/:root:not\(\[data-theme="light"\]\) body\[data-wallpaper-tone="light"\] \.page-dots\s*\{([^}]*)\}/g)];
  const dots = dotRules.at(-1)?.[1] ?? '';
  const inactiveDot = css.match(/:root:not\(\[data-theme="light"\]\) body\[data-wallpaper-tone="light"\] \.page-dot:not\(\.is-active\):not\(:hover\)::before\s*\{([^}]*)\}/)?.[1] ?? '';
  assert.match(letter, /background:\s*rgba\(18,\s*20,\s*23,\s*0\.94\)/, 'letter tiles use an opaque dark backing at every wallpaper dim');
  assert.match(mini, /background:\s*rgba\(18,\s*20,\s*23,\s*0\.55\)/, 'folder letter previews get a dark scrim');
  assert.match(dots, /background:\s*rgba\(18,\s*20,\s*23,\s*0\.84\)/, 'page-dot tray provides a dark backing');
  const inactiveBgMatch = inactiveDot.match(/background:\s*(rgba\([^)]+\))/)?.[1];
  assert.ok(inactiveBgMatch, 'inactive dots define an explicit dark-on-light background');

  const defaults = readFileSync(new URL('../src/data/defaults.ts', import.meta.url), 'utf8');
  const letterColors = defaults.match(/const LETTER_COLORS = \[([^\]]+)\]/)?.[1]
    .split(',').map((value) => parseCssColor(value.trim().replaceAll("'", '')));
  assert.ok(letterColors?.length, 'all configured letter colors are measured');
  const wallpapers = [
    ['warm paper', parseCssColor('#f3f1ec')],
    ['cool mist', parseCssColor('#eaf0f6')],
    ['bright upload', parseCssColor('#eceae4')],
  ];
  const whiteGlyph = parseCssColor('#f2f4f6');
  for (const [wallpaperName, wallpaper] of wallpapers) {
    for (const dim of [0, 0.28]) {
      const dimmed = blendOver(parseCssColor(`rgba(0, 0, 0, ${dim})`), wallpaper);
      const letterBg = blendOver(parseCssColor('rgba(18, 20, 23, 0.94)'), dimmed);
      for (const color of letterColors) {
        const ratio = contrastRgb(color, letterBg);
        assert.ok(ratio >= 4.5, `${wallpaperName}, dim ${dim}, letter ${color.r},${color.g},${color.b}: ${ratio.toFixed(2)} >= 4.5`);
      }
      const folderTileBg = blendOver(parseCssColor('rgba(18, 20, 23, 0.64)'), dimmed);
      const miniBg = blendOver(parseCssColor('rgba(18, 20, 23, 0.55)'), folderTileBg);
      const miniRatio = contrastRgb(whiteGlyph, miniBg);
      assert.ok(miniRatio >= 4.5, `${wallpaperName}, dim ${dim}, folder preview glyph contrast ${miniRatio.toFixed(2)} >= 4.5`);
      const dotTrayBg = blendOver(parseCssColor('rgba(18, 20, 23, 0.84)'), dimmed);
      const inactiveDotColor = blendOver(parseCssColor(inactiveBgMatch), dotTrayBg);
      const dotRatio = contrastRgb(inactiveDotColor, dotTrayBg);
      assert.ok(dotRatio >= 3, `${wallpaperName}, dim ${dim}, inactive page dot contrast ${dotRatio.toFixed(2)} >= 3`);
    }
  }
});

test('.rail-item .badge meets WCAG AA 4.5:1 contrast in both dark and light themes', () => {
  const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
  const badgeRule = css.match(/\.rail-item\s+\.badge\s*\{([^}]*)\}/)?.[1] ?? '';
  const bgMatch = badgeRule.match(/background:\s*var\((--[a-z-]+)\)/i)?.[1];
  assert.equal(bgMatch, '--accent-btn', '.rail-item .badge uses --accent-btn');

  const darkVars = css.slice(css.indexOf(':root'), css.indexOf('}', css.indexOf(':root')) + 1);
  const darkBg = readCustomProp(darkVars, bgMatch);
  assert.ok(contrastRatio('#ffffff', darkBg) >= 4.5, `dark badge contrast ${contrastRatio('#ffffff', darkBg).toFixed(2)} >= 4.5`);

  const lightStart = css.indexOf(':root[data-theme="light"]');
  const lightVars = css.slice(lightStart, css.indexOf('}', lightStart) + 1);
  const lightBg = readCustomProp(lightVars, bgMatch);
  assert.ok(contrastRatio('#ffffff', lightBg) >= 4.5, `light badge contrast ${contrastRatio('#ffffff', lightBg).toFixed(2)} >= 4.5`);
});
