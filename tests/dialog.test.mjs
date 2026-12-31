import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'https://newtab.test/newtab.html',
  pretendToBeVisual: true,
});

const globalProps = [
  'window', 'document', 'HTMLElement', 'Element', 'Node', 'Event', 'KeyboardEvent',
  'MouseEvent', 'getComputedStyle', 'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLSelectElement',
];
function bindDom() {
  for (const key of globalProps) {
    if (dom.window[key] === undefined) continue;
    try {
      Object.defineProperty(globalThis, key, { value: dom.window[key], configurable: true, writable: true });
    } catch {
      /* read-only global in this Node version */
    }
  }
  globalThis.window = dom.window;
}
const previousGlobals = new Map(globalProps.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
bindDom();

const restoreGlobals = () => {
  // The suite shares one process: hand every global back as it was found.
  for (const [key, descriptor] of previousGlobals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else delete globalThis[key];
  }
};

const { openDialog } = await import('../.test-build/ui/dom.js');
const { sanitizeSummary, showImportReport } = await import('../.test-build/ui/settings.js');
// Restore immediately after imports so module collection never leaks DOM globals into sibling test files.
restoreGlobals();

describe('dialog', () => {
  before(bindDom);
  after(restoreGlobals);

/**
 * Tracks the dialog's own keydown listeners on the document by observing the
 * add and remove calls it makes, so "no live listener" is a measured fact.
 */
function trackDocumentKeydown() {
  const live = new Set();
  const add = document.addEventListener.bind(document);
  const remove = document.removeEventListener.bind(document);
  document.addEventListener = (type, fn, opts) => {
    if (type === 'keydown') live.add(fn);
    return add(type, fn, opts);
  };
  document.removeEventListener = (type, fn, opts) => {
    if (type === 'keydown') live.delete(fn);
    return remove(type, fn, opts);
  };
  return {
    live,
    restore() {
      document.addEventListener = add;
      document.removeEventListener = remove;
    },
  };
}

function reset() {
  bindDom();
  document.body.replaceChildren();
}

function addOpener() {
  const opener = document.createElement('button');
  opener.textContent = 'Open';
  document.body.append(opener);
  opener.focus();
  return opener;
}

const tick = () => new Promise((r) => setTimeout(r, 0));

test('closing a dialog with the action button tears down once, leaving no live listener and no second onClose', async () => {
  reset();
  const opener = addOpener();
  const tracker = trackDocumentKeydown();
  let closes = 0;
  const { root } = openDialog({
    title: 'Restore this backup?',
    lede: 'This replaces every dial.',
    actions: [
      { label: 'Cancel', onClick: () => undefined },
      { label: 'Replace', kind: 'primary', onClick: () => undefined },
    ],
    onClose: () => { closes += 1; },
  });

  assert.equal(document.body.querySelectorAll('.scrim').length, 1);
  assert.equal(tracker.live.size, 1, 'the dialog installs one Escape listener');

  const replace = [...root.querySelectorAll('button')].find((b) => b.textContent === 'Replace');
  replace.click();
  await tick();

  assert.equal(closes, 1, 'onClose fires exactly once');
  assert.equal(document.body.querySelectorAll('.scrim').length, 0, 'the scrim is gone');
  assert.equal(tracker.live.size, 0, 'the keydown listener is removed');
  assert.equal(document.activeElement, opener, 'focus returns to the element that opened it');

  document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
  await tick();
  assert.equal(closes, 1, 'no second onClose after teardown');
  tracker.restore();
});

test('closing a dialog with Escape tears down once, leaving no live listener and no second onClose', async () => {
  reset();
  const opener = addOpener();
  const tracker = trackDocumentKeydown();
  let closes = 0;
  openDialog({
    title: 'Delete this dial?',
    actions: [
      { label: 'Cancel', onClick: () => undefined },
      { label: 'Delete', kind: 'danger', onClick: () => undefined },
    ],
    onClose: () => { closes += 1; },
  });

  document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await tick();

  assert.equal(closes, 1);
  assert.equal(document.body.querySelectorAll('.scrim').length, 0);
  assert.equal(tracker.live.size, 0, 'the keydown listener is removed');
  assert.equal(document.activeElement, opener, 'focus returns once');

  document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await tick();
  assert.equal(closes, 1, 'the removed listener does not fire again');
  tracker.restore();
});

test('a scrim click followed by Escape still produces one teardown', async () => {
  reset();
  const tracker = trackDocumentKeydown();
  let closes = 0;
  openDialog({ title: 'Save failed', onClose: () => { closes += 1; } });

  const scrim = document.body.querySelector('.scrim');
  scrim.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await tick();

  assert.equal(closes, 1);
  assert.equal(tracker.live.size, 0);
  tracker.restore();
});

test('the recovery screen offers download, retry and a start fresh that needs confirming', async () => {
  reset();
  const grid = document.createElement('div');
  grid.id = 'grid';
  document.body.append(grid);

  const calls = { download: 0, retry: 0, fresh: 0 };
  const { showRecoveryScreen } = await import('../.test-build/ui/recovery.js');
  showRecoveryScreen({
    error: 'Unsupported schema version: 2',
    onDownload: () => { calls.download += 1; },
    onRetry: () => { calls.retry += 1; },
    onStartFresh: () => { calls.fresh += 1; },
  });

  const screen = document.querySelector('.recovery-screen');
  assert.ok(screen, 'a recovery screen takes the place of the grid');
  assert.equal(screen.parentElement, grid);
  assert.equal(screen.getAttribute('role'), 'alert');
  assert.match(screen.textContent, /could not be read/);
  assert.match(screen.textContent, /Nothing has been deleted/);
  assert.match(screen.textContent, /nothing will be saved over it/);

  const inScreen = (label) => [...screen.querySelectorAll('button')].find((b) => b.textContent === label);
  inScreen('Download the saved data').click();
  assert.equal(calls.download, 1, 'the download button hands over the kept copy');
  inScreen('Try again').click();
  assert.equal(calls.retry, 1);

  inScreen('Start fresh').click();
  await tick();
  assert.equal(calls.fresh, 0, 'start fresh never runs without confirmation');
  const confirm = document.body.querySelector('.dialog');
  assert.ok(confirm, 'a confirmation dialog opens');
  assert.match(confirm.textContent, /Start fresh\?/);
  assert.match(confirm.textContent, /stays in storage/);
  [...confirm.querySelectorAll('button')].find((b) => b.textContent === 'Start fresh').click();
  await tick();
  assert.equal(calls.fresh, 1, 'confirming is what starts fresh');
});

test('the load-failed banner offers retry and replaces itself', async () => {
  reset();
  let retries = 0;
  const { showLoadFailedBanner } = await import('../.test-build/ui/recovery.js');
  showLoadFailedBanner({ message: 'Could not read your saved page: storage read failed.', onRetry: () => { retries += 1; } });
  showLoadFailedBanner({ message: 'Could not read your saved page: still blocked.', onRetry: () => { retries += 1; } });

  const banners = document.querySelectorAll('.load-failed');
  assert.equal(banners.length, 1, 'a second failure replaces the banner instead of stacking');
  const banner = banners[0];
  assert.equal(banner.getAttribute('role'), 'alert');
  assert.match(banner.textContent, /Changes are paused/);
  banner.querySelector('button').click();
  assert.equal(retries, 1);
});

test('the banner says the page is paused once, not twice', async () => {
  reset();
  const { showLoadFailedBanner } = await import('../.test-build/ui/recovery.js');
  showLoadFailedBanner({ message: 'Could not read your saved page: storage read failed.', onRetry: () => undefined });
  const text = document.querySelector('.load-failed').textContent;
  const paused = text.match(/paused/g) ?? [];
  assert.equal(paused.length, 1, `the banner states the pause once: ${text}`);
  assert.match(text, /Could not read your saved page: storage read failed\./);
});

test('an oversized import file is refused before it is read', async () => {
  reset();
  const { readImportFile, MAX_IMPORT_BYTES } = await import('../.test-build/ui/settings.js');
  let read = false;
  const refused = await readImportFile({
    size: MAX_IMPORT_BYTES + 1,
    text: async () => {
      read = true;
      return '{}';
    },
  });
  assert.equal(refused, null, 'nothing is handed to the parser');
  assert.equal(read, false, 'the file is never read into memory');
  const dialog = document.querySelector('.dialog');
  assert.ok(dialog, 'a dialog explains the refusal');
  assert.match(dialog.textContent, new RegExp(`Imports are limited to ${MAX_IMPORT_BYTES / (1024 * 1024)} MB`));
  dialog.querySelector('button').click();
  for (let i = 0; i < 50 && document.querySelector('.dialog'); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(document.querySelector('.dialog'), null, 'the dialog closes');

  const atLimit = await readImportFile({ size: MAX_IMPORT_BYTES, text: async () => '{"a":1}' });
  assert.equal(atLimit, '{"a":1}', 'a file at the limit is still read');
});

test('import limit covers a full exported backup, the advice is honest, and an oversize export warns', async () => {
  reset();
  const { readImportFile, exportOversizeWarning, MAX_IMPORT_BYTES } = await import('../.test-build/ui/settings.js');
  assert.ok(MAX_IMPORT_BYTES >= 24 * 1024 * 1024, 'the limit covers a full stored document exported and encrypted');
  const nineMb = 9 * 1024 * 1024;
  const accepted = await readImportFile({ size: nineMb, text: async () => '{"ok":true}' });
  assert.equal(accepted, '{"ok":true}', 'a 9 MB backup from this extension is imported, not refused');

  const refused = await readImportFile({ size: MAX_IMPORT_BYTES + 1, text: async () => '{}' });
  assert.equal(refused, null);
  const dialog = document.querySelector('.dialog');
  assert.ok(dialog, 'refusal dialog shown');
  assert.equal(/fresh backup/.test(dialog.textContent), false, 'the misleading export-a-fresh-backup advice is gone');
  dialog.querySelector('button').click();
  for (let i = 0; i < 50 && document.querySelector('.dialog'); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  assert.equal(exportOversizeWarning(MAX_IMPORT_BYTES), null, 'a file at the limit needs no warning');
  const warning = exportOversizeWarning(MAX_IMPORT_BYTES + 1);
  assert.ok(warning, 'an export over the import limit warns');
  assert.match(warning, /larger than the 32 MB import limit/);
  assert.match(warning, /refuse to import/);
});

test('the import report shows the safety counts of a sanitised document', () => {
  reset();
  const safety = { dialsDropped: 3, iconsDropped: 1, colorsSanitised: 1 };
  assert.equal(
    sanitizeSummary(safety),
    'Removed or replaced for safety: 3 dials dropped because the address was not http or https; 1 icon removed because it was not an inline image; 1 colour replaced with a safe default.',
  );
  assert.equal(sanitizeSummary({ dialsDropped: 0, iconsDropped: 0, colorsSanitised: 0 }), null, 'a clean import reports nothing');

  showImportReport({
    source: 'legacy',
    mode: 'replace',
    dialsFound: 5,
    foldersFound: 0,
    dials: 2,
    folders: 0,
    todos: 0,
    notes: 0,
    weatherCities: 0,
    settings: [],
    skipped: [],
    duplicatesSkipped: 0,
    pagesFlattened: 1,
    safety,
  });
  const text = document.body.textContent ?? '';
  assert.match(text, /Dials in the file/);
  assert.match(text, /Removed or replaced for safety/);
  assert.match(text, /3 dials dropped/);
  assert.match(text, /1 icon removed/);
  assert.match(text, /1 colour replaced/);
  // The old fixture-count line is gone: no test can pass by asserting it back.
  assert.doesNotMatch(text, /Expected/);
});

test('Escape closes only the top dialog, one press per dialog', () => {
  // Empty the stack the earlier tests may have left, one press per dialog.
  for (let i = 0; i < 8 && document.querySelector('.dialog'); i += 1) {
    document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  }
  assert.equal(document.querySelectorAll('.dialog').length, 0, 'a clean stack to start from');
  const lower = openDialog({ title: 'Settings', body: document.createElement('div') });
  const upper = openDialog({ title: 'Confirm', body: document.createElement('div') });
  const dialogs = () => [...document.querySelectorAll('.dialog')];
  assert.equal(dialogs().length, 2, 'both dialogs are open');

  document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(dialogs().length, 1, 'one Escape removes only the top dialog');
  assert.ok(!document.body.contains(upper.root), 'the top dialog is the one that closed');
  assert.ok(document.body.contains(lower.root), 'the dialog underneath is still open');

  document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(dialogs().length, 0, 'a second Escape closes the dialog underneath');
});

test('trapFocus excludes closed details descendants and tabindex -1, includes summary, and recaptures outside focus', async () => {
  const { trapFocus } = await import('../.test-build/ui/dom.js');
  const box = document.createElement('div');
  const firstBtn = document.createElement('button');
  firstBtn.textContent = 'First';
  const details = document.createElement('details');
  details.open = false;
  const summary = document.createElement('summary');
  summary.textContent = 'More';
  const hiddenInside = document.createElement('input');
  hiddenInside.type = 'text';
  const rovingTab = document.createElement('button');
  rovingTab.setAttribute('tabindex', '-1');
  rovingTab.textContent = 'Inactive tab';
  details.append(summary, hiddenInside);
  box.append(firstBtn, details, rovingTab);
  document.body.append(box);
  const cleanup = trapFocus(box);
  try {
    // jsdom keeps computed display:block on closed <details> children, matching Chromium.
    summary.focus();
    const tabEvt = new dom.window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    box.dispatchEvent(tabEvt);
    assert.equal(tabEvt.defaultPrevented, true, 'Tab wraps past summary without entering closed details or tabindex -1');
    assert.equal(document.activeElement, firstBtn, 'wrapped focus lands on First');

    const outside = document.createElement('button');
    document.body.append(outside);
    outside.focus();
    const pullEvt = new dom.window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    box.dispatchEvent(pullEvt);
    assert.equal(pullEvt.defaultPrevented, true, 'Tab from outside pulls focus into container');
    assert.equal(document.activeElement, firstBtn, 'recaptured focus lands on First');

    // Tab dispatched directly on document.body (when an inner redraw detaches activeElement) is also caught.
    firstBtn.blur();
    assert.equal(document.activeElement, document.body, 'focus moved to document.body before Tab');
    const bodyTabEvt = new dom.window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    document.body.dispatchEvent(bodyTabEvt);
    assert.equal(bodyTabEvt.defaultPrevented, true, 'Tab from document.body is caught by trapFocus');
    assert.equal(document.activeElement, firstBtn, 'focus returns from document.body into container');
    outside.remove();
  } finally {
    cleanup();
    box.remove();
  }
});

test('Settings redraw on Temperature unit change keeps focus inside the Settings dialog', async () => {
  const { openSettings } = await import('../.test-build/ui/settings.js');
  const { createDefaultDoc } = await import('../.test-build/data/defaults.js');
  const { closeAllDialogs } = await import('../.test-build/ui/dom.js');
  let doc = createDefaultDoc(false);
  openSettings({
    getDoc: () => doc,
    mutate: async (fn) => { fn(doc); },
    replaceDoc: async (next) => { doc = next; return true; },
    rerenderAll: () => {},
    getBlob: async () => null,
    putBlob: async () => {},
    deleteBlob: async () => {},
    readPreserved: async () => [],
    clearPreserved: async () => {},
  });
  try {
    const gridTab = [...document.querySelectorAll('.settings-tab')].find((t) => /Grid/i.test(t.textContent || ''));
    gridTab.click();
    const unitSelect = document.querySelector('select[aria-label="Temperature unit"]');
    assert.ok(unitSelect, 'Temperature unit select rendered');
    unitSelect.focus();
    unitSelect.value = 'f';
    unitSelect.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 30));
    const dialog = document.querySelector('.dialog');
    assert.equal(dialog.contains(document.activeElement), true, 'Settings redraw restores focus inside dialog');
    assert.equal(document.activeElement.getAttribute('aria-label'), 'Temperature unit', 'focus returns to Temperature unit select');
  } finally {
    closeAllDialogs();
  }
});
});
