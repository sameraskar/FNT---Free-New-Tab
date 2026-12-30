import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

function installDom(html = '<!doctype html><html><body><div id="grid"></div></body></html>') {
  const dom = new JSDOM(html, { url: 'http://localhost/' });
  const keys = [
    'window', 'document', 'HTMLElement', 'Element', 'Node', 'Event',
    'KeyboardEvent', 'MouseEvent', 'PointerEvent', 'CustomEvent',
    'HTMLInputElement', 'HTMLButtonElement', 'HTMLSelectElement', 'getComputedStyle', 'localStorage',
  ];
  const saved = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  for (const k of keys) {
    if (dom.window[k] !== undefined) {
      Object.defineProperty(globalThis, k, { value: dom.window[k], configurable: true, writable: true });
    }
  }
  return {
    dom,
    restore() {
      for (const [k, d] of saved) {
        if (d) Object.defineProperty(globalThis, k, d);
        else delete globalThis[k];
      }
      dom.window.close();
    },
  };
}

test('recovery download uses in-memory unreadable raw even when storage preservation fails and an older incident exists', async () => {
  const env = installDom();
  const prevChrome = globalThis.chrome;
  const prevCreateObjectUrl = URL.createObjectURL;
  const prevRevokeObjectUrl = URL.revokeObjectURL;
  const prevAnchorClick = env.dom.window.HTMLAnchorElement.prototype.click;
  env.dom.window.HTMLAnchorElement.prototype.click = () => {};
  const downloadedTexts = [];
  const origBlob = globalThis.Blob;
  globalThis.Blob = class CaptureBlob extends origBlob {
    constructor(parts, opts) {
      super(parts, opts);
      downloadedTexts.push(parts.map((p) => String(p)).join(''));
    }
  };
  URL.createObjectURL = () => 'blob:test-download';
  URL.revokeObjectURL = () => {};

  const currentBrokenDoc = { schemaVersion: 99, marker: 'CURRENT_UNREADABLE_PAYLOAD' };
  const staleOldIncident = {
    preservedAt: '2025-01-01T00:00:00.000Z',
    error: 'old error',
    raw: { schemaVersion: 99, marker: 'STALE_OLD_INCIDENT' },
  };
  const localMap = new Map([
    ['doc.v1', currentBrokenDoc],
    ['doc.v1.unreadable', staleOldIncident],
    ['doc.v1.unreadable.incident.2025-01-01T00:00:00.000Z', staleOldIncident],
  ]);

  globalThis.chrome = {
    runtime: { id: 'test-ext', sendMessage: async () => undefined, getURL: (p) => p },
    storage: {
      onChanged: { addListener() {}, removeListener() {} },
      local: {
        async get(k) {
          if (k === null || k === undefined) return Object.fromEntries(localMap);
          return localMap.has(k) ? { [k]: structuredClone(localMap.get(k)) } : {};
        },
        async set() {
          throw new DOMException('Quota exceeded', 'QuotaExceededError');
        },
        async remove(k) { localMap.delete(k); },
      },
    },
    permissions: { contains: async () => false, request: async () => false },
  };
  try {
    const appMod = await import(`../.test-build/app.js?rec=${Date.now()}`);
    await appMod.boot();
    await new Promise((r) => setTimeout(r, 60));
    const dlBtn = [...env.dom.window.document.querySelectorAll('.recovery-screen button')]
      .find((b) => /Download the saved data/.test(b.textContent ?? ''));
    assert.ok(dlBtn, 'recovery download button is rendered');
    dlBtn.click();
    await new Promise((r) => setTimeout(r, 60));
    assert.ok(downloadedTexts.length >= 1, 'download produced file content');
    assert.match(downloadedTexts[downloadedTexts.length - 1], /CURRENT_UNREADABLE_PAYLOAD/, 'download must export current in-memory raw, not stale incident');
    assert.doesNotMatch(downloadedTexts[downloadedTexts.length - 1], /STALE_OLD_INCIDENT/);
  } finally {
    globalThis.Blob = origBlob;
    URL.createObjectURL = prevCreateObjectUrl;
    URL.revokeObjectURL = prevRevokeObjectUrl;
    env.dom.window.HTMLAnchorElement.prototype.click = prevAnchorClick;
    globalThis.chrome = prevChrome;
    env.restore();
  }
});

test('merge and collection imports in Settings are blocked while saves are paused; only full backup restore overrides block', async () => {
  const env = installDom();
  const prevChrome = globalThis.chrome;
  const localMap = new Map();
  let failReads = true;
  let writes = 0;

  globalThis.chrome = {
    runtime: { id: 'test-ext', sendMessage: async () => undefined, getURL: (p) => p },
    storage: {
      onChanged: { addListener() {}, removeListener() {} },
      local: {
        async get(k) {
          if (failReads && k === 'doc.v1') throw new Error('Transient read failure');
          if (k === null || k === undefined) return Object.fromEntries(localMap);
          return localMap.has(k) ? { [k]: structuredClone(localMap.get(k)) } : {};
        },
        async set(obj) {
          writes += 1;
          for (const [k, v] of Object.entries(obj)) localMap.set(k, structuredClone(v));
        },
        async remove(k) { localMap.delete(k); },
      },
    },
    permissions: { contains: async () => false, request: async () => false },
  };
  try {
    const appMod = await import(`../.test-build/app.js?blk=${Date.now()}`);
    await appMod.boot();
    await new Promise((r) => setTimeout(r, 60));

    // Open Settings while saves are paused.
    env.dom.window.document.querySelector('.topbar [aria-label="Settings"]').click();
    await new Promise((r) => setTimeout(r, 120));
    const dialog = env.dom.window.document.querySelector('.dialog.wide');
    assert.ok(dialog, 'Settings opened');

    // Attempt a CSV merge import while saves are paused: must be refused!
    const listInput = [...dialog.querySelectorAll('input[type="file"]')].find((i) => (i.accept ?? '').includes('.csv'));
    assert.ok(listInput, 'bookmark/dial list file input present');
    const csvText = 'title,url\nBlockedTest,https://blocked.example/';
    Object.defineProperty(listInput, 'files', {
      configurable: true,
      value: [{ name: 'list.csv', size: csvText.length, text: async () => csvText }],
    });
    listInput.dispatchEvent(new env.dom.window.Event('change', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 80));

    const previewDialog = env.dom.window.document.querySelector('.dialog[aria-label="Preview import"]');
    assert.ok(previewDialog, 'Import preview dialog opened');
    const importBtn = previewDialog.querySelector('button.btn-primary');
    assert.ok(importBtn, 'Import preview confirm button found');
    failReads = false;
    importBtn.click();
    await new Promise((r) => setTimeout(r, 120));

    assert.equal(writes, 0, 'merge import must NOT write over doc.v1 while saves are blocked');
    assert.equal(localMap.has('doc.v1'), false);
  } finally {
    globalThis.chrome = prevChrome;
    env.restore();
  }
});

test('runBootSequence clears skeleton timer in finally on rejection and hides rendered skeleton on slow failure', async () => {
  const { runBootSequence } = await import('../.test-build/data/boot-sequence.js');

  // Fast failure: timer must never fire after rejection.
  let fastShown = false;
  await assert.rejects(() => runBootSequence({
    readSnapshot: () => null,
    loadAuthoritative: async () => { throw new Error('fast fail'); },
    render: () => {},
    adopt: () => {},
    showSkeleton: () => { fastShown = true; },
    hideSkeleton: () => {},
    log: () => {},
    skeletonDelayMs: 25,
  }));
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(fastShown, false, 'skeleton timer must be cleared when loadAuthoritative rejects');

  // Slow failure: hideSkeleton must run before error propagates.
  let slowShown = false;
  let slowHidden = false;
  await assert.rejects(() => runBootSequence({
    readSnapshot: () => null,
    loadAuthoritative: async () => {
      await new Promise((r) => setTimeout(r, 50));
      throw new Error('slow fail');
    },
    render: () => {},
    adopt: () => {},
    showSkeleton: () => { slowShown = true; },
    hideSkeleton: () => { slowHidden = true; },
    log: () => {},
    skeletonDelayMs: 15,
  }));
  assert.equal(slowShown, true);
  assert.equal(slowHidden, true, 'hideSkeleton must run when loadAuthoritative rejects after skeleton painted');

  // Also ensure app.ts does not treat .dial-skeleton as a usable painted dial.
  const appSrc = readFileSync(new URL('../src/app.ts', import.meta.url), 'utf8');
  assert.match(appSrc, /querySelector\(['"]\.dial:not\(\.dial-skeleton\)['"]\)/, 'handleUnavailableData must exclude .dial-skeleton');
});

test('storedAvgColors uses null prototype with hasOwn guards so Object.prototype keys never cause DataCloneError', async () => {
  const { validateDoc } = await import('../.test-build/data/doc.js');
  const { createDefaultDoc } = await import('../.test-build/data/defaults.js');

  const raw = createDefaultDoc();
  raw.settings.wallpaper.storedKeys = ['toString', 'constructor', 'wallpaper-1'];
  raw.settings.wallpaper.storedAvgColors = {
    'wallpaper-1': '#223344',
    'orphan-key': '#556677',
  };
  const checked = validateDoc(raw);
  assert.equal(checked.ok, true);
  const map = checked.doc.settings.wallpaper.storedAvgColors;
  assert.equal(Object.getPrototypeOf(map), null, 'storedAvgColors must have null prototype');
  assert.equal(map['toString'], undefined, 'Object.prototype.toString must not leak through storedAvgColors');
  assert.equal(map['constructor'], undefined);
  assert.equal(map['wallpaper-1'], '#223344');
  assert.equal(map['orphan-key'], undefined, 'unreferenced storedAvgColors keys must be pruned');
  assert.doesNotThrow(() => structuredClone(checked.doc));
});

test('panel list rows stack row-title and row-sub as block elements inside flex-column row-main', () => {
  const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
  const mainRule = css.match(/\.list-row\s+\.row-main\s*\{([^}]*)\}/)?.[1] ?? '';
  const titleRule = css.match(/\.list-row\s+\.row-title\s*\{([^}]*)\}/)?.[1] ?? '';
  const subRule = css.match(/\.list-row\s+\.row-sub\s*\{([^}]*)\}/)?.[1] ?? '';
  assert.match(mainRule, /display:\s*flex/, '.row-main uses flex layout');
  assert.match(mainRule, /flex-direction:\s*column/, '.row-main stacks children vertically');
  assert.match(titleRule, /display:\s*block/, '.row-title is display: block so ellipsis works');
  assert.match(subRule, /display:\s*block/, '.row-sub is display: block so it starts on its own line');
});
