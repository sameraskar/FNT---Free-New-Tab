import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { createDefaultDoc } from '../.test-build/data/defaults.js';
import { validateDoc } from '../.test-build/data/doc.js';
import { migrateRawDoc } from '../.test-build/data/migrate.js';
import { buildReplacedDoc, computeBaseSnapshot, hasLocalChangesSinceBase, mergeDocuments } from '../.test-build/sync/merge.js';

const DOM_KEYS = [
  'window', 'document', 'HTMLElement', 'Element', 'Node', 'Event',
  'KeyboardEvent', 'MouseEvent', 'CustomEvent', 'getComputedStyle',
  'HTMLInputElement', 'HTMLSelectElement', 'HTMLTextAreaElement',
];

function withDom(html, fn) {
  const dom = new JSDOM(html, { url: 'https://newtab.test/newtab.html', pretendToBeVisual: true });
  const saved = new Map(DOM_KEYS.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  for (const k of DOM_KEYS) {
    if (dom.window[k] === undefined) continue;
    try {
      Object.defineProperty(globalThis, k, { value: dom.window[k], configurable: true, writable: true });
    } catch { /* read-only global */ }
  }
  globalThis.window = dom.window;
  const restore = () => {
    for (const [k, d] of saved) {
      if (d) Object.defineProperty(globalThis, k, d);
      else delete globalThis[k];
    }
  };
  return Promise.resolve().then(() => fn(dom)).finally(restore);
}

describe('icon shadow', () => {
  after(() => undefined);

  test('iconShadow defaults to true on fresh, v2-omitted, non-boolean, and migrated v1 profiles', () => {
    const fresh = createDefaultDoc();
    assert.equal(fresh.settings.iconShadow, true, 'fresh doc defaults to iconShadow true');

    // Round-trip false and true cleanly through validateDoc
    const turnedOff = structuredClone(fresh);
    turnedOff.settings.iconShadow = false;
    const checkedOff = validateDoc(turnedOff);
    assert.equal(checkedOff.ok, true);
    assert.equal(checkedOff.doc.settings.iconShadow, false);

    // Existing v2 profile missing iconShadow gets default true with zero sanitize counts
    const omitted = JSON.parse(JSON.stringify(fresh));
    delete omitted.settings.iconShadow;
    const checkedOmitted = validateDoc(omitted);
    assert.equal(checkedOmitted.ok, true);
    assert.equal(checkedOmitted.doc.settings.iconShadow, true);
    assert.deepEqual(checkedOmitted.sanitized, { dialsDropped: 0, iconsDropped: 0, colorsSanitised: 0, enginesDropped: 0 });

    // Non-boolean values normalize to default true
    for (const bad of ['false', 0, null, {}]) {
      const malformed = JSON.parse(JSON.stringify(fresh));
      malformed.settings.iconShadow = bad;
      const res = validateDoc(malformed);
      assert.equal(res.ok, true);
      assert.equal(res.doc.settings.iconShadow, true);
    }

    // Migrated v1.0.8 fixture gets iconShadow true through normal migration + validation
    const v1Fixture = JSON.parse(readFileSync(new URL('./fixtures/doc-v1.0.8.json', import.meta.url), 'utf8'));
    assert.equal(v1Fixture.settings?.iconShadow, undefined);
    const migrated = migrateRawDoc(v1Fixture);
    assert.equal(migrated.ok, true);
    const validated = validateDoc(migrated.doc);
    assert.equal(validated.ok, true);
    assert.equal(validated.doc.settings.iconShadow, true, 'migrated v1 profile defaults iconShadow to true');
  });

  test('renderGrid sets data-icon-shadow="on" by default and removes the attribute when off', async () => {
    await withDom('<!doctype html><html><body><div class="grid" id="grid"></div></body></html>', async (dom) => {
      const { renderGrid } = await import('../.test-build/ui/grid.js');
      const grid = dom.window.document.getElementById('grid');
      const doc = createDefaultDoc();
      const ctx = {
        getDoc: () => doc,
        mutate: async () => undefined,
        addDial: () => undefined,
        newFolder: () => undefined,
        editDial: () => undefined,
        openFolder: () => undefined,
      };

      renderGrid(grid, ctx);
      assert.equal(grid.hasAttribute('data-icon-shadow'), true);
      assert.equal(grid.getAttribute('data-icon-shadow'), 'on');

      // Omitted iconShadow (legacy snapshot) also defaults to on
      delete doc.settings.iconShadow;
      renderGrid(grid, ctx);
      assert.equal(grid.getAttribute('data-icon-shadow'), 'on');

      // Turning off removes the attribute completely
      doc.settings.iconShadow = false;
      renderGrid(grid, ctx);
      assert.equal(grid.hasAttribute('data-icon-shadow'), false, 'off removes data-icon-shadow attribute');
      assert.equal(grid.dataset.iconShadow, undefined);

      // Turning back on restores the attribute
      doc.settings.iconShadow = true;
      renderGrid(grid, ctx);
      assert.equal(grid.getAttribute('data-icon-shadow'), 'on');
    });
  });

  test('Settings Appearance toggle sits beside Hover glow, persists on/off, and updates grid attribute', async () => {
    await withDom('<!doctype html><html><body><div class="grid" id="grid"></div></body></html>', async (dom) => {
      const { openSettings } = await import('../.test-build/ui/settings.js');
      const { renderGrid } = await import('../.test-build/ui/grid.js');
      const doc = createDefaultDoc();
      const grid = dom.window.document.getElementById('grid');

      const gridCtx = {
        getDoc: () => doc,
        mutate: async (fn) => { fn(doc); },
        addDial: () => undefined,
        newFolder: () => undefined,
        editDial: () => undefined,
        openFolder: () => undefined,
      };
      const rerenderAll = () => renderGrid(grid, gridCtx);
      rerenderAll();
      assert.equal(grid.getAttribute('data-icon-shadow'), 'on');

      const settingsCtx = {
        getDoc: () => doc,
        mutate: async (fn) => { fn(doc); },
        replaceDoc: async () => true,
        reset: async () => true,
        pickWallpaper: async () => 'wp',
        rerenderAll,
        addDial: () => undefined,
        newFolder: () => undefined,
      };

      openSettings(settingsCtx);
      const panel = dom.window.document.querySelector('[data-settings-panel="appearance"]');
      assert.ok(panel, 'Appearance panel exists');
      const switches = [...panel.querySelectorAll('button.toggle[role="switch"]')];
      const labels = switches.map((b) => b.getAttribute('aria-label'));
      const shadowIdx = labels.indexOf('Icon shadow');
      const glowIdx = labels.indexOf('Hover glow');
      assert.ok(shadowIdx >= 0, 'Icon shadow toggle present in Appearance');
      assert.ok(glowIdx >= 0, 'Hover glow toggle present in Appearance');
      assert.equal(Math.abs(shadowIdx - glowIdx), 1, 'Icon shadow sits beside Hover glow');

      const toggle = switches[shadowIdx];
      assert.equal(toggle.getAttribute('aria-checked'), 'true', 'starts checked by default');

      // Turn off
      toggle.click();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(toggle.getAttribute('aria-checked'), 'false');
      assert.equal(doc.settings.iconShadow, false, 'persisted off in doc');
      assert.equal(grid.hasAttribute('data-icon-shadow'), false, 'off removes shadow attribute from grid');

      // Close and reopen Settings to confirm persistence
      dom.window.document.querySelector('.dialog-close')?.click();
      openSettings(settingsCtx);
      const reopened = dom.window.document.querySelector('[data-settings-panel="appearance"] button.toggle[aria-label="Icon shadow"]');
      assert.equal(reopened?.getAttribute('aria-checked'), 'false', 'persisted off state after reopen');

      // Turn back on
      reopened.click();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(reopened.getAttribute('aria-checked'), 'true');
      assert.equal(doc.settings.iconShadow, true, 'persisted on in doc');
      assert.equal(grid.getAttribute('data-icon-shadow'), 'on', 'restores shadow attribute on grid');
      dom.window.document.querySelector('.dialog-close')?.click();
    });
  });

  test('sync normalization treats missing iconShadow and default true as identical with zero false conflicts', async () => {
    const docDefault = createDefaultDoc(false);
    docDefault.settings.iconShadow = true;
    docDefault.updatedAt = '2026-12-30T10:00:00.000Z';

    const docMissing = structuredClone(docDefault);
    docMissing.deviceId = 'older-device';
    delete docMissing.settings.iconShadow;
    docMissing.updatedAt = '2026-12-30T11:00:00.000Z';

    const baseDefault = await computeBaseSnapshot(docDefault, 1);
    const baseMissing = await computeBaseSnapshot(docMissing, 1);
    assert.equal(baseMissing.settingsHash, baseDefault.settingsHash, 'settingsHash identical for missing and default true');
    assert.equal(baseMissing.settingsFields.iconShadow, baseDefault.settingsFields.iconShadow, 'field hash identical');
    assert.equal(await hasLocalChangesSinceBase(docDefault, baseMissing), false, 'no false local changes');
    assert.equal(await hasLocalChangesSinceBase(docMissing, baseDefault), false, 'no false local changes in reverse');

    // First sync (base null) between missing and default true -> zero conflicts, no spurious change
    const firstSame = await mergeDocuments(docMissing, docDefault, null);
    assert.deepEqual(firstSame.report.conflicts, []);
    assert.equal(firstSame.doc.settings.iconShadow, true);
    assert.equal(firstSame.changed, false);

    // First sync (base null) between missing (untouched) and explicitly off -> adopts off, zero conflicts
    const docOff = structuredClone(docDefault);
    docOff.deviceId = 'device-off';
    docOff.settings.iconShadow = false;
    docOff.updatedAt = '2026-12-30T09:00:00.000Z'; // Even older timestamp
    const firstOff = await mergeDocuments(docMissing, docOff, null);
    assert.deepEqual(firstOff.report.conflicts, [], 'missing vs explicit false produces zero conflicts');
    assert.equal(firstOff.doc.settings.iconShadow, false, 'adopts explicit off setting');

    // Pre-existing base snapshot that predated iconShadow (settingsFields omits iconShadow)
    const legacyBase = structuredClone(baseDefault);
    delete legacyBase.settingsFields.iconShadow;
    const upgradedMerge = await mergeDocuments(docDefault, docOff, legacyBase);
    assert.deepEqual(upgradedMerge.report.conflicts, [], 'legacy base without iconShadow produces zero false conflicts');
    assert.equal(upgradedMerge.doc.settings.iconShadow, false);

    // Shared base where one side toggles iconShadow off syncs cleanly
    const turnedOffMerge = await mergeDocuments(docDefault, docOff, baseDefault);
    assert.deepEqual(turnedOffMerge.report.conflicts, []);
    assert.equal(turnedOffMerge.doc.settings.iconShadow, false);
    assert.equal(turnedOffMerge.changed, true);

    // Replace mode copies remote iconShadow
    const replaced = await buildReplacedDoc(docDefault, docOff);
    assert.equal(replaced.doc.settings.iconShadow, false);
  });

  test('CSS tunes resting icon shadows separately for dark and light themes, covers folders, and preserves hover glow', () => {
    const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
    const darkRoot = css.slice(css.indexOf(':root {'), css.indexOf('}', css.indexOf(':root {')) + 1);
    const lightRoot = css.slice(css.indexOf(':root[data-theme="light"]'), css.indexOf('}', css.indexOf(':root[data-theme="light"]')) + 1);
    const mediaLight = css.slice(css.indexOf('@media (prefers-color-scheme: light)'), css.indexOf('* { box-sizing: border-box; }'));

    const darkShadow = darkRoot.match(/--icon-shadow:\s*([^;]+);/)?.[1];
    const lightShadow = lightRoot.match(/--icon-shadow:\s*([^;]+);/)?.[1];
    const mediaLightShadow = mediaLight.match(/--icon-shadow:\s*([^;]+);/)?.[1];
    assert.ok(darkShadow && darkShadow.includes('drop-shadow'), 'dark --icon-shadow uses drop-shadow');
    assert.ok(lightShadow && lightShadow.includes('drop-shadow'), 'light --icon-shadow uses drop-shadow');
    assert.equal(lightShadow, mediaLightShadow, 'prefers-color-scheme light matches explicit light theme token');
    assert.notEqual(darkShadow, lightShadow, 'dark and light themes tune shadows separately');

    // Shadows apply strictly when data-icon-shadow="on"
    assert.match(css, /\.grid\[data-icon-shadow="on"\] \.dial:not\(\.dial-folder\):not\(\.dial-add\) \.dial-tile > img/);
    assert.match(css, /\.grid\[data-icon-shadow="on"\] \.dial:not\(\.dial-folder\):not\(\.dial-add\) \.dial-tile > \.letter/);
    assert.match(css, /\.grid\[data-icon-shadow="on"\] \.dial-folder \.mini img/);
    assert.match(css, /\.grid\[data-icon-shadow="on"\]\[data-hover-glow="on"\] \.dial-folder:hover \.dial-tile/);

    // Folder overlay sets and clears data-icon-shadow too
    const appSrc = readFileSync(new URL('../src/app.ts', import.meta.url), 'utf8');
    assert.match(appSrc, /if \(doc\.settings\.iconShadow !== false\) grid\.dataset\.iconShadow = 'on';\s*else delete grid\.dataset\.iconShadow;/);
  });
});
