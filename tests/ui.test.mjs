import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM, VirtualConsole } from 'jsdom';

const consoleErrors = [];
const virtualConsole = new VirtualConsole();
virtualConsole.on('jsdomError', (err) => consoleErrors.push(err.message));
virtualConsole.on('error', (...args) => consoleErrors.push(args.join(' ')));

const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'https://newtab.test/newtab.html',
  pretendToBeVisual: true,
  virtualConsole,
});

const globalProps = [
  'window', 'document', 'HTMLElement', 'Element', 'Node', 'Event', 'KeyboardEvent',
  'MouseEvent', 'CustomEvent', 'getComputedStyle', 'localStorage', 'navigator',
  'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLSelectElement',
];
const previousUiGlobals = new Map([...globalProps, 'chrome', 'indexedDB'].map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));

// Minimal extension API so permission gating and storage follow the real code path.
const store = {};
const storageListeners = new Set();
const uiChrome = {
  runtime: {
    id: 'test-extension',
    sendMessage: async () => undefined,
    getURL: (path) => `https://newtab.test/${path}`,
  },
  storage: {
    onChanged: {
      addListener: (fn) => { storageListeners.add(fn); },
      removeListener: (fn) => { storageListeners.delete(fn); },
    },
    local: {
      get: async (key) => (typeof key === 'string' ? { [key]: store[key] } : { ...store }),
      set: async (obj) => { Object.assign(store, obj); },
      remove: async (key) => { delete store[key]; },
    },
  },
  permissions: {
    contains: async () => false,
    request: async () => false,
  },
};
// Fail gracefully via req.onerror so openDb() resets dbConnection to null
// instead of caching a synchronous ReferenceError across test files.
const uiIndexedDB = {
  open() {
    const req = {};
    queueMicrotask(() => {
      req.error = new Error('indexedDB unavailable in ui.test.mjs');
      req.onerror?.();
    });
    return req;
  },
};

// Re-bind this file's DOM and chrome mock: with --test-isolation=none other test files share globals.
function bindAppGlobals() {
  for (const key of globalProps) {
    if (dom.window[key] === undefined) continue;
    try {
      Object.defineProperty(globalThis, key, { value: dom.window[key], configurable: true, writable: true });
    } catch {
      /* read-only global in this Node version */
    }
  }
  globalThis.window = dom.window;
  Object.defineProperty(globalThis, 'chrome', { value: uiChrome, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'indexedDB', { value: uiIndexedDB, configurable: true, writable: true });
}
const restoreUiGlobals = () => {
  for (const [k, d] of previousUiGlobals) {
    if (d) Object.defineProperty(globalThis, k, d);
    else delete globalThis[k];
  }
};
// Do NOT bind chrome/indexedDB at module collection time: under --test-isolation=none
// sibling test files share globals during collection before tests run.

const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');

function waitFor(predicate, timeout = 3000, what = 'condition') {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      try {
        const value = predicate();
        if (value) return resolve(value);
      } catch (err) {
        return reject(err);
      }
      if (Date.now() - started > timeout) return reject(new Error(`Timed out waiting for ${what}`));
      setTimeout(tick, 25);
    };
    tick();
  });
}

const bootApp = async () => {
  if (dom.window.document.documentElement.dataset.appReady === 'true') return;
  await import('../.test-build/newtab.js');
  await waitFor(() => dom.window.document.documentElement.dataset.appReady === 'true', 3000, 'app boot');
};

const pressKey = (key) => {
  dom.window.document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
};

describe('ui', () => {
  after(async () => {
    // Flush the trailing afterPaint() task while uiIndexedDB is still bound so openDb()
    // clears dbConnection via req.onerror rather than throwing later when indexedDB is absent.
    await new Promise((r) => setTimeout(r, 30));
    restoreUiGlobals();
  });

test('new tab renders the compact shell: search first, no eyebrow chrome, no heading stack', async () => {
  bindAppGlobals();
  dom.window.innerWidth = 1280;
  dom.window.innerHeight = 800;
  await import('../.test-build/newtab.js');
  await waitFor(() => dom.window.document.documentElement.dataset.appReady === 'true', 3000, 'app boot');

  const doc = dom.window.document;
  assert.equal(doc.querySelector('h1'), null, 'no big heading');
  assert.equal(doc.querySelector('.eyebrow'), null, 'no eyebrow');
  assert.equal(doc.querySelector('.brand'), null, 'no corner eyebrow brand');
  assert.equal(doc.querySelector('.hero'), null, 'no hero stack');
  assert.equal(doc.querySelector('.grid-head'), null, 'no section heading row');
  const shell = doc.querySelector('.shell');
  assert.equal(shell.firstElementChild.className, 'topbar', 'search row is the first block');
  const topbar = doc.querySelector('.topbar');
  assert.ok(topbar.querySelector('.topbar-spacer'), 'left spacer keeps search centered');
  assert.ok(topbar.querySelector('[aria-label="Settings"]'), 'gear in the same row');
  assert.equal(topbar.querySelectorAll('.btn').length, 0, 'no redundant Add dial button in header');
  assert.ok(doc.querySelector('#grid .dial'), 'grid follows the search row directly');
  assert.equal(doc.body.textContent.includes('Your tabs, at rest'), false);
  assert.equal(doc.querySelectorAll('#grid .dial:not(.dial-add)').length, 4, 'exactly the four starter dials');
  assert.equal(doc.querySelectorAll('#grid .dial-label, #grid .dial-add').length >= 4, true);
  assert.ok(doc.querySelector('#wallpaper .wp-layer'), 'wallpaper layer exists');
  assert.equal(doc.querySelector('#wallpaper .wp-glow'), null, 'no hardcoded blue wallpaper wash');
  assert.equal(doc.querySelector('#grid').getAttribute('aria-busy'), 'false');
  assert.equal(doc.querySelector('#page-dots').hidden, true, 'no dots for a single page');
});

test('search shows the bundled engine switcher', async () => {
  bindAppGlobals();
  await bootApp();
  const doc = dom.window.document;
  doc.querySelector('.engine-btn').click();
  await waitFor(() => !doc.querySelector('.engine-menu').hidden, 2000, 'engine menu');
  const names = [...doc.querySelectorAll('.engine-menu button .engine-name')].map((n) => n.textContent);
  for (const expected of ['Google', 'Bing', 'DuckDuckGo', 'Baidu', 'Yandex', 'Ecosia', 'Brave', 'Startpage']) {
    assert.ok(names.includes(expected), `engine ${expected} listed`);
  }
  assert.equal(doc.querySelector('.engine-menu button[aria-selected="true"] .engine-name').textContent, 'Google');
  pressKey('Escape');
  await waitFor(() => doc.querySelector('.engine-menu').hidden, 2000, 'engine menu closes');
});

test('the main flow adds a dial through the dialog and it appears in the grid', async () => {
  bindAppGlobals();
  await bootApp();
  const doc = dom.window.document;
  const addButton = doc.querySelector('#grid .dial-add');
  addButton.click();
  const dialog = await waitFor(() => doc.querySelector('.dialog'), 2000, 'dial dialog');
  assert.equal(dialog.getAttribute('role'), 'dialog');

  dialog.querySelector('#dial-url').value = 'example.org';
  dialog.querySelector('#dial-title').value = 'Example';
  const submit = [...dialog.querySelectorAll('button')].find((b) => b.textContent === 'Add dial');
  submit.click();
  await waitFor(() => doc.querySelectorAll('#grid .dial:not(.dial-add)').length === 5, 3000, 'new dial in grid');
  const labels = [...doc.querySelectorAll('#grid .dial-label')].map((n) => n.textContent);
  assert.ok(labels.includes('Example'));
});

test('dial style defaults to icon only and boxed can be switched in settings', async () => {
  bindAppGlobals();
  await bootApp();
  const doc = dom.window.document;
  const grid = doc.querySelector('#grid');
  assert.equal(grid.dataset.dialStyle, 'icon', 'icon-only is the default');
  assert.equal(grid.querySelector('.dial:not(.dial-add)').classList.contains('dial-folder'), false);

  doc.querySelector('.topbar [aria-label="Settings"]').click();
  const dialog = await waitFor(() => doc.querySelector('.dialog.wide'), 2000, 'settings dialog');
  const styleGroup = dialog.querySelector('[aria-label="Dial style"]');
  assert.ok(styleGroup, 'dial style control exists in Appearance');
  assert.equal(styleGroup.querySelectorAll('.style-option').length, 2);
  assert.ok(styleGroup.querySelector('.style-option.is-active').textContent.includes('Icon only'));
  [...styleGroup.querySelectorAll('.style-option')].find((b) => b.textContent.includes('Boxed')).click();
  await waitFor(() => grid.dataset.dialStyle === 'boxed', 2000, 'boxed style applied');
  [...styleGroup.querySelectorAll('.style-option')].find((b) => b.textContent.includes('Icon only')).click();
  await waitFor(() => grid.dataset.dialStyle === 'icon', 2000, 'back to icon only');
  pressKey('Escape');
  await waitFor(() => !doc.querySelector('.dialog.wide'), 2000, 'settings closes');
});

test('folders keep their boxed preview in icon-only mode', async () => {
  bindAppGlobals();
  const { renderGrid } = await import('../.test-build/ui/grid.js');
  const doc = dom.window.document;
  const container = doc.createElement('div');
  doc.body.append(container);
  const dial = { id: 'd1', title: 'Docs', url: 'https://example.com', folderId: 'f1', position: 0, iconType: 'letter', color: '#4F8DF7', createdAt: 1 };
  renderGrid(container, {
    getDoc: () => ({ dials: [dial], folders: [{ id: 'f1', title: 'Work', position: 0 }], settings: { columns: 4, rows: 3, dialStyle: 'icon', showLabels: true } }),
    mutate: async () => {},
    addDial: () => {},
    newFolder: () => {},
    editDial: () => {},
    openFolder: () => {},
  });
  const folder = container.querySelector('.dial-folder');
  assert.ok(folder, 'folder tile rendered');
  assert.ok(folder.querySelector('.dial-tile .mini img, .dial-tile .mini'), 'folder shows a mini preview');
  assert.equal(container.dataset.dialStyle, 'icon');
  container.remove();
});

test('deleting a dial from its menu asks first and only removes it on confirm', async () => {
  bindAppGlobals();
  const { renderGrid } = await import('../.test-build/ui/grid.js');
  const doc = dom.window.document;
  const state = {
    dials: [{ id: 'del-1', title: 'Remove me', url: 'https://example.com', position: 0, folderId: null, iconType: 'letter', color: '#4F8DF7', createdAt: 1 }],
    folders: [],
    settings: { columns: 4, rows: 3, dialStyle: 'icon', showLabels: true },
  };
  const container = doc.createElement('div');
  doc.body.append(container);
  let ctx;
  ctx = {
    getDoc: () => state,
    mutate: async (fn) => {
      fn(state);
      renderGrid(container, ctx);
    },
    addDial: () => {},
    newFolder: () => {},
    editDial: () => {},
    openFolder: () => {},
  };
  renderGrid(container, ctx);

  const openMenu = () => {
    container.querySelector('[data-dial-id]').dispatchEvent(
      new dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 8, clientY: 8 }),
    );
    return doc.querySelector('.ctx-menu');
  };
  const byLabel = (root, label) => [...root.querySelectorAll('button')].find((b) => b.textContent === label);

  byLabel(openMenu(), 'Delete dial').click();
  const cancelDialog = await waitFor(() => doc.querySelector('.dialog'), 2000, 'delete confirmation');
  assert.match(cancelDialog.textContent, /will be removed from your page/);
  byLabel(cancelDialog, 'Cancel').click();
  await waitFor(() => !doc.querySelector('.dialog'), 2000, 'cancel closes the confirmation');
  assert.equal(state.dials.length, 1, 'cancel keeps the dial');

  byLabel(openMenu(), 'Delete dial').click();
  const confirmDialogEl = await waitFor(() => doc.querySelector('.dialog'), 2000, 'second confirmation');
  byLabel(confirmDialogEl, 'Delete dial').click();
  await waitFor(() => state.dials.length === 0, 3000, 'dial removed after confirm');
  doc.querySelectorAll('.ctx-menu').forEach((node) => node.remove());
  container.remove();
});

test('renaming a dial keeps the icon and its source, so Refresh icons can still update it', async () => {
  bindAppGlobals();
  const { openDialEditor } = await import('../.test-build/ui/grid.js');
  const doc = dom.window.document;
  const state = {
    dials: [{
      id: 'keep-icon',
      title: 'Old title',
      url: 'https://example.com',
      position: 0,
      iconType: 'favicon',
      iconSource: 'backup',
      sourceIconUrl: 'https://example.com/favicon.ico',
      color: '#4F8DF7',
      createdAt: 1,
    }],
    folders: [],
    settings: { columns: 4, rows: 3, dialStyle: 'icon', showLabels: true },
  };
  let saves = 0;
  openDialEditor(state.dials[0], {
    getDoc: () => state,
    mutate: async (fn) => {
      fn(state);
      saves += 1;
    },
    addDial: () => {},
    newFolder: () => {},
    editDial: () => {},
    openFolder: () => {},
  });
  const dialog = await waitFor(() => doc.querySelector('.dialog'), 2000, 'dial editor');
  dialog.querySelector('#dial-title').value = 'New title';
  [...dialog.querySelectorAll('button')].find((b) => b.textContent === 'Save').click();
  await waitFor(() => saves === 1, 3000, 'the edit to save');
  assert.equal(state.dials[0].title, 'New title');
  assert.equal(state.dials[0].iconSource, 'backup', 'provenance survives a rename');
  assert.equal(state.dials[0].sourceIconUrl, 'https://example.com/favicon.ico', 'source link survives a rename');
  await waitFor(() => !doc.querySelector('.dialog'), 2000, 'editor closes');
});

test('page dots appear when the grid exceeds one page and switch pages', async () => {
  bindAppGlobals();
  const { renderGrid } = await import('../.test-build/ui/grid.js');
  const doc = dom.window.document;
  doc.getElementById('page-dots')?.remove();
  const host = doc.createElement('nav');
  host.id = 'page-dots';
  doc.body.append(host);
  const container = doc.createElement('div');
  doc.body.append(container);
  const dials = Array.from({ length: 9 }, (_, i) => ({ id: `d${i}`, title: `D${i}`, url: `https://e${i}.example`, folderId: null, position: i, iconType: 'letter', color: '#4F8DF7', createdAt: i }));
  const ctx = {
    getDoc: () => ({ dials, folders: [], settings: { columns: 4, rows: 2, dialStyle: 'icon', showLabels: true } }),
    mutate: async () => {},
    addDial: () => {},
    newFolder: () => {},
    editDial: () => {},
    openFolder: () => {},
  };
  renderGrid(container, ctx);
  const dots = host.querySelectorAll('.page-dot');
  assert.equal(dots.length, 2, '9 dials + add tile over 2 pages of 8');
  assert.ok(dots[0].classList.contains('is-active'));
  dots[1].click();
  assert.ok(host.querySelectorAll('.page-dot')[1].classList.contains('is-active'), 'second page active');
  assert.ok(container.querySelectorAll('.dial').length >= 1);
  host.remove();
  container.remove();
});

test('folders can be created from the empty-grid context menu and open an overlay', async () => {
  bindAppGlobals();
  await bootApp();
  const doc = dom.window.document;
  const grid = doc.querySelector('#grid');
  grid.dispatchEvent(new dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 40 }));
  const menu = await waitFor(() => doc.querySelector('.ctx-menu'), 2000, 'grid context menu');
  assert.ok([...menu.querySelectorAll('button')].some((b) => b.textContent === 'Add dial'));
  [...menu.querySelectorAll('button')].find((b) => b.textContent === 'New folder').click();
  const dialog = await waitFor(() => doc.querySelector('.dialog'), 2000, 'folder dialog');
  dialog.querySelector('input').value = 'Work';
  [...dialog.querySelectorAll('button')].find((b) => b.textContent === 'Create').click();
  const overlay = await waitFor(() => doc.querySelector('.folder-panel'), 2000, 'folder overlay');
  assert.ok(overlay.textContent.includes('Work'));
  assert.ok(overlay.querySelector('.close, [aria-label="Close folder"]') || overlay);
  overlay.querySelector('[aria-label="Close folder"]').click();
  await waitFor(() => !doc.querySelector('.folder-panel'), 2000, 'folder overlay closes');
});

test('todo panel opens from the rail, adds an item and shows the badge', async () => {
  bindAppGlobals();
  await bootApp();
  const doc = dom.window.document;
  const railButton = doc.querySelector('.rail [aria-label="To-dos"]');
  railButton.click();
  const panel = await waitFor(() => doc.querySelector('.panel.open'), 2000, 'panel opens');
  assert.equal(panel.getAttribute('aria-hidden'), 'false');
  assert.ok(panel.querySelector('h2').textContent.includes('To-dos'));

  const input = await waitFor(() => panel.querySelector('input[type="text"]'), 2000, 'todo input loads');
  input.value = 'Write the final report';
  input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  input.form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  await waitFor(() => [...panel.querySelectorAll('.todo-text')].some((t) => t.value === 'Write the final report'), 3000, 'todo appears');
  await waitFor(() => doc.querySelector('.rail [aria-label="To-dos"] .badge')?.textContent === '1', 3000, 'badge shows 1');

  pressKey('Escape');
  await waitFor(() => !doc.querySelector('.panel.open'), 2000, 'panel closes');
});

test('bookmarks panel gates on permission instead of failing', async () => {
  bindAppGlobals();
  await bootApp();
  const doc = dom.window.document;
  doc.querySelector('.rail [aria-label="Bookmarks"]').click();
  await waitFor(() => doc.querySelector('.panel.open'), 2000, 'panel opens');
  await waitFor(() => doc.querySelector('.panel.open .permission-gate'), 2000, 'permission gate');
  const gate = doc.querySelector('.panel.open .permission-gate');
  assert.ok(gate.textContent.includes('browser bookmarks'));
  assert.ok(gate.textContent.includes('Allow access'));
  [...gate.querySelectorAll('button')].find((b) => b.textContent === 'Allow access').click();
  await waitFor(() => doc.querySelector('.panel.open .permission-gate')?.textContent.includes('declined'), 2000, 'decline is explained');
  pressKey('Escape');
});

test('mobile width keeps the rail, grid and search interaction reachable', async () => {
  bindAppGlobals();
  await bootApp();
  dom.window.innerWidth = 390;
  const doc = dom.window.document;
  assert.ok(doc.querySelector('.topbar [aria-label="Settings"]'), 'settings reachable at mobile width');
  assert.ok(doc.querySelector('.rail'), 'rail present at mobile width');
  assert.ok(doc.querySelector('#grid .dial'), 'dials present at mobile width');
  assert.ok(css.includes('@media (max-width: 720px)'), 'mobile breakpoint defined');
  assert.ok(css.includes('@media (prefers-reduced-motion: reduce)'), 'reduced motion supported');
  assert.ok(css.includes('minmax(0, 1fr)'), 'grid cannot overflow on long content');

  doc.querySelector('.engine-btn').click();
  await waitFor(() => !doc.querySelector('.engine-menu').hidden, 2000, 'mobile engine menu');
  const names = [...doc.querySelectorAll('.engine-menu button .engine-name')].map((n) => n.textContent);
  assert.ok(names.includes('Startpage'), 'mobile menu lists bundled engines');
  const input = doc.querySelector('.search input');
  input.value = 'kimi';
  input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  assert.equal(input.value, 'kimi');
  pressKey('Escape');
  await waitFor(() => doc.querySelector('.engine-menu').hidden, 2000, 'mobile menu closes');
});

test('grid shows an honest empty state when there is no data', async () => {
  bindAppGlobals();
  const { renderGrid } = await import('../.test-build/ui/grid.js');
  const container = dom.window.document.createElement('div');
  let mutated = false;
  renderGrid(container, {
    getDoc: () => ({ dials: [], folders: [], settings: { showLabels: true } }),
    mutate: async (fn) => { mutated = true; },
    addDial: () => {},
    newFolder: () => {},
    editDial: () => {},
    openFolder: () => {},
  });
  assert.ok(container.textContent.includes('Add a dial to get started.'));
  assert.ok(mutated === false);
});

test('settings exposes every tab group and the honest endpoint list', async () => {
  bindAppGlobals();
  await bootApp();
  const doc = dom.window.document;
  doc.querySelector('.topbar [aria-label="Settings"]').click();
  const dialog = await waitFor(() => doc.querySelector('.dialog.wide'), 2000, 'settings dialog');
  const text = dialog.textContent;
  for (const group of ['Appearance', 'Grid', 'Wallpaper', 'Search', 'Weather', 'Sync', 'Backup', 'About']) {
    assert.ok(text.includes(group), `settings group ${group}`);
  }
  assert.ok(dialog.querySelector('.dialog-head .dialog-close'), 'top-right close button in sticky header');
  assert.equal(dialog.querySelectorAll('[role="tab"]').length, 6, 'six settings tabs');
  assert.ok(text.includes('geocoding-api.open-meteo.com'));
  assert.ok(text.includes('api.open-meteo.com'));
  assert.ok(text.includes('Import from Infinity New Tab'));
  assert.ok(text.includes('Export encrypted'));
  assert.ok(!text.includes('lh3.googleusercontent.com'), 'About no longer names a single icon host');
  assert.ok(/Infinity import or click Refresh icons/i.test(text), 'About discloses on-demand backup icon fetch');
  pressKey('Escape');
  await waitFor(() => !doc.querySelector('.dialog.wide'), 2000, 'settings closes');
});

test('import report shows counts, skips and the safety line', async () => {
  bindAppGlobals();
  await bootApp();
  const { showImportReport } = await import('../.test-build/ui/settings.js');
  const doc = dom.window.document;
  showImportReport({
    source: 'legacy',
    mode: 'merge',
    dialsFound: 45,
    foldersFound: 0,
    dials: 43,
    folders: 0,
    todos: 0,
    notes: 1,
    weatherCities: 0,
    settings: ['layout.col'],
    skipped: [{ group: 'weather', detail: '1 saved city skipped: no coordinates' }],
    duplicatesSkipped: 2,
    pagesFlattened: 2,
    safety: { dialsDropped: 2, iconsDropped: 0, colorsSanitised: 0 },
  });
  const dialog = await waitFor(() => doc.querySelector('.dialog.wide'), 2000, 'report dialog');
  assert.ok(dialog.textContent.includes('Legacy import report'));
  assert.ok(dialog.textContent.includes('Dials in the file'));
  assert.ok(dialog.textContent.includes('45'));
  assert.ok(dialog.textContent.includes('43'));
  assert.ok(dialog.textContent.includes('2 dials dropped because the address was not http or https'));
  assert.ok(dialog.textContent.includes('weather: 1 saved city skipped'));
  assert.ok(dialog.textContent.includes('Duplicates skipped'));
  [...dialog.querySelectorAll('button')].find((b) => b.textContent === 'Done').click();
  await waitFor(() => !doc.querySelector('.dialog.wide'), 2000, 'report dismissed');
});

test('import report states how many icons downloaded and names the dials that failed', async () => {
  bindAppGlobals();
  await bootApp();
  const { showImportReport } = await import('../.test-build/ui/settings.js');
  const doc = dom.window.document;
  showImportReport({
    source: 'legacy',
    mode: 'merge',
    dials: 3,
    folders: 0,
    todos: 0,
    notes: 0,
    weatherCities: 0,
    settings: [],
    skipped: [],
    duplicatesSkipped: 0,
    pagesFlattened: 1,
    icons: { total: 3, downloaded: 2, failed: ['Twitter'], keptExisting: [] },
  });
  const dialog = await waitFor(() => doc.querySelector('.dialog.wide'), 2000, 'report dialog');
  assert.ok(dialog.textContent.includes('Icons downloaded 2 of 3.'));
  assert.ok(dialog.textContent.includes('Download failed for: Twitter.'));
  [...dialog.querySelectorAll('button')].find((b) => b.textContent === 'Done').click();
  await waitFor(() => !doc.querySelector('.dialog.wide'), 2000, 'report dismissed');
});

test('the folder overlay follows a rename, moves a dial out, and closes on Escape', async () => {
  bindAppGlobals();
  await bootApp();
  const doc = dom.window.document;
  const grid = doc.getElementById('grid');

  // This test builds its own state: earlier tests can leave an empty grid.
  if (!grid.querySelector('[data-dial-id]')) {
    grid.dispatchEvent(new dom.window.MouseEvent('contextmenu', { bubbles: true, clientX: 20, clientY: 20 }));
    const addMenu = await waitFor(() => doc.querySelector('.ctx-menu'), 2000, 'grid context menu for add');
    [...addMenu.querySelectorAll('button')].find((b) => b.textContent === 'Add dial').click();
    const editor = await waitFor(() => doc.querySelector('.dialog'), 2000, 'add dial editor');
    editor.querySelector('#dial-url').value = 'https://folder-test.example/';
    editor.querySelector('#dial-title').value = 'Folder test';
    [...editor.querySelectorAll('button')].find((b) => b.textContent === 'Add dial').click();
    await waitFor(() => !doc.querySelector('.dialog'), 2000, 'add dial closed');
  }

  grid.dispatchEvent(new dom.window.MouseEvent('contextmenu', { bubbles: true, clientX: 20, clientY: 20 }));
  const gridMenu = await waitFor(() => doc.querySelector('.ctx-menu'), 2000, 'grid context menu');
  [...gridMenu.querySelectorAll('button')].find((b) => b.textContent === 'New folder').click();
  const dialog = await waitFor(() => doc.querySelector('.dialog'), 2000, 'new folder dialog');
  dialog.querySelector('input').value = 'Work';
  [...dialog.querySelectorAll('button')].find((b) => b.textContent === 'Create').click();
  const panel = await waitFor(() => doc.querySelector('.folder-panel'), 2000, 'folder overlay');
  assert.equal(panel.querySelector('h2').textContent, 'Work');
  assert.ok(panel.textContent.includes('Shift+F10'), 'the overlay says how to reach the dial menu');
  pressKey('Escape');
  await waitFor(() => !doc.querySelector('.folder-panel'), 2000, 'overlay closed');

  // Rename through the overlay, then check the heading followed it.
  const tiles = async () => {
    for (let i = 0; i < 12; i += 1) {
      const tile = doc.querySelector('#grid [data-folder-id]');
      if (tile) return tile;
      const dots = [...doc.querySelectorAll('#page-dots button')];
      const target = dots[dots.length - 1];
      if (!target) break;
      target.click();
      await new Promise((r) => setTimeout(r, 30));
    }
    return doc.querySelector('#grid [data-folder-id]');
  };
  const folderTile = await tiles();
  assert.ok(folderTile, 'the new folder has a tile');
  const folderId = folderTile.getAttribute('data-folder-id');
  folderTile.click();
  const overlay = await waitFor(() => doc.querySelector('.folder-panel'), 2000, 'folder overlay reopened');
  [...overlay.querySelectorAll('button')].find((b) => b.textContent === 'Rename').click();
  const rename = await waitFor(() => doc.querySelector('.dialog'), 2000, 'rename dialog');
  rename.querySelector('input').value = 'Work 2';
  [...rename.querySelectorAll('button')].find((b) => b.textContent === 'Save').click();
  await waitFor(() => overlay.querySelector('h2').textContent === 'Work 2', 2000, 'heading follows the rename');

  // Put a dial in the folder through the dial editor.
  pressKey('Escape');
  await waitFor(() => !doc.querySelector('.folder-panel'), 2000, 'overlay closed after rename');
  (await tiles()).click();
  const again = await waitFor(() => doc.querySelector('.folder-panel'), 2000, 'folder overlay for the move');
  pressKey('Escape');
  await waitFor(() => !doc.querySelector('.folder-panel'), 2000, 'overlay closed again');
  const firstDial = doc.querySelector('#grid [data-dial-id]');
  firstDial.dispatchEvent(new dom.window.MouseEvent('contextmenu', { bubbles: true, clientX: 30, clientY: 30 }));
  const dialMenu = await waitFor(() => doc.querySelector('.ctx-menu'), 2000, 'dial context menu');
  [...dialMenu.querySelectorAll('button')].find((b) => b.textContent === 'Edit dial').click();
  const editor2 = await waitFor(() => doc.querySelector('.dialog'), 2000, 'dial editor');
  editor2.querySelector('select').value = folderId;
  [...editor2.querySelectorAll('button')].find((b) => b.textContent === 'Save').click();
  await waitFor(() => !doc.querySelector('.dialog'), 2000, 'editor closed');
  let folderLabel = '';
  for (let i = 0; i < 40 && !/1 dial/.test(folderLabel); i += 1) {
    folderLabel = (await tiles())?.getAttribute('aria-label') ?? '';
    if (!/1 dial/.test(folderLabel)) await new Promise((r) => setTimeout(r, 50));
  }
  assert.match(folderLabel, /1 dial/, 'the folder holds one dial');

  // Open the folder and use its per-dial menu.
  (await tiles()).click();
  const open = await waitFor(() => doc.querySelector('.folder-panel'), 2000, 'folder overlay with a dial');
  const inside = await waitFor(() => open.querySelector('.dial[data-dial-id]'), 2000, 'dial inside the folder');
  inside.dispatchEvent(new dom.window.MouseEvent('contextmenu', { bubbles: true, clientX: 40, clientY: 40 }));
  const menu = await waitFor(() => doc.querySelector('.ctx-menu[aria-label]'), 2000, 'folder dial menu');
  assert.deepEqual([...menu.querySelectorAll('button')].map((b) => b.textContent), ['Edit', 'Move out of folder', 'Delete']);
  [...menu.querySelectorAll('button')].find((b) => b.textContent === 'Move out of folder').click();
  await waitFor(() => open.textContent.includes('This folder is empty'), 2000, 'dial moved out');
  pressKey('Escape');
  await waitFor(() => !doc.querySelector('.folder-panel'), 2000, 'overlay closed for good');
});

test('weather makes no request before a city, then caches Open-Meteo results', async () => {
  bindAppGlobals();
  await bootApp();
  const doc = dom.window.document;
  dom.window.localStorage.clear();
  const calls = [];
  const realFetch = globalThis.fetch;
  const payload = {
    current: { temperature_2m: 21.4, weather_code: 0, wind_speed_10m: 12 },
    daily: { time: ['2026-12-02', '2026-12-03'], temperature_2m_max: [22, 21], temperature_2m_min: [14, 13] },
  };
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    if (String(url).includes('geocoding-api.open-meteo.com')) {
      return { ok: true, json: async () => ({ results: [{ id: 1, name: 'Lisbon', country: 'Portugal', admin1: 'Lisboa', latitude: 38.7, longitude: -9.1 }] }) };
    }
    return { ok: true, json: async () => payload };
  };
  try {
    doc.querySelector('.rail [aria-label="Weather"]').click();
    const panel = await waitFor(() => doc.querySelector('.panel.open'), 2000, 'weather drawer opens');
    await waitFor(() => panel.textContent.includes('Search for a city above'), 2000, 'weather empty state');
    assert.ok(panel.textContent.includes('Open-Meteo'));
    assert.equal(calls.length, 0, 'no weather request before a city exists');

    const input = panel.querySelector('input[type="search"]');
    input.value = 'Lisbon';
    input.form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    const result = await waitFor(() => [...panel.querySelectorAll('.list-row')].find((r) => r.textContent.includes('Lisbon')), 2000, 'city result');
    result.click();
    await waitFor(() => panel.textContent.includes('21°C'), 3000, 'forecast shown');
    assert.equal(calls.filter((c) => c.includes('/v1/forecast')).length, 1);
    assert.equal(calls.filter((c) => c.includes('geocoding')).length, 1);
    pressKey('Escape');
    await waitFor(() => !doc.querySelector('.panel.open'), 2000, 'weather drawer closes');

    doc.querySelector('.rail [aria-label="Weather"]').click();
    const again = await waitFor(() => doc.querySelector('.panel.open'), 2000, 'weather drawer reopens');
    await waitFor(() => again.textContent.includes('21°C'), 2000, 'cached forecast shown');
    assert.equal(calls.filter((c) => c.includes('/v1/forecast')).length, 1, 'cached within 30 minutes, no second call');
    pressKey('Escape');
    await waitFor(() => !doc.querySelector('.panel.open'), 2000, 'weather drawer closes again');
  } finally {
    globalThis.fetch = realFetch;
  }
});

const openSettingsDialog = async () => {
  const doc = dom.window.document;
  doc.querySelector('.topbar [aria-label="Settings"]').click();
  return waitFor(() => doc.querySelector('.dialog.wide'), 2000, 'settings dialog');
};

const lastDialog = () => {
  const scrims = dom.window.document.querySelectorAll('.scrim');
  return scrims.length ? scrims[scrims.length - 1].querySelector('.dialog') : null;
};

const pickLegacyFile = async (dialog, text) => {
  const input = dialog.querySelector('input[type="file"][accept*=".infinity"]');
  const file = new dom.window.File([text], 'backup.infinity', { type: 'application/json' });
  Object.defineProperty(file, 'text', { value: async () => text });
  Object.defineProperty(input, 'files', { value: [file], configurable: true });
  input.dispatchEvent(new dom.window.Event('change'));
  return waitFor(() => {
    const top = lastDialog();
    return top && top.getAttribute('aria-label') === 'Import a legacy backup' ? top : null;
  }, 3000, 'import choice dialog');
};

test('unticked icon option performs zero network requests during a real file import', async () => {
  bindAppGlobals();
  await bootApp();
  const doc = dom.window.document;
  const fixture = readFileSync(new URL('./fixtures/legacy-backup-anonymised.json', import.meta.url), 'utf8');
  const before = doc.querySelectorAll('#grid .dial:not(.dial-add)').length;
  let calls = 0;
  const original = globalThis.fetch;
  globalThis.fetch = async () => {
    calls += 1;
    return { ok: false, status: 500, headers: { get: () => null }, arrayBuffer: async () => new ArrayBuffer(0) };
  };
  try {
    const settings = await openSettingsDialog();
    const choice = await pickLegacyFile(settings, fixture);
    const checkbox = choice.querySelector('input[type="checkbox"]');
    assert.ok(checkbox.checked, 'the download option is ticked by default');
    assert.ok(choice.textContent.includes('Download the icons linked in this backup'));
    checkbox.checked = false;
    [...choice.querySelectorAll('button')].find((b) => b.textContent === 'Merge').click();

    const report = await waitFor(() => { const top = lastDialog(); return top && top.getAttribute('aria-label') === 'Legacy import report' ? top : null; }, 5000, 'import report');
    assert.ok(report.textContent.includes('Icons linked in the backup were not downloaded'));
    assert.equal(calls, 0, 'no fetch at all when the option is unticked');
    assert.ok(doc.querySelectorAll('#grid .dial:not(.dial-add)').length > before, 'dials were imported');
    assert.equal(doc.querySelectorAll('#grid .dial img[src^="data:image"]').length, 0, 'no downloaded icons');
    [...report.querySelectorAll('button')].find((b) => b.textContent === 'Done').click();
    await waitFor(() => (lastDialog()?.getAttribute('aria-label') ?? '') !== 'Legacy import report', 3000, 'report closed');
  } finally {
    globalThis.fetch = original;
  }
});

test('ticked icon option downloads through the dialog and the grid renders the stored image', async () => {
  bindAppGlobals();
  await bootApp();
  const doc = dom.window.document;
  const fixture = readFileSync(new URL('./fixtures/legacy-backup-anonymised.json', import.meta.url), 'utf8');
  const before = doc.querySelectorAll('#grid .dial:not(.dial-add)').length;
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const requested = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    requested.push(String(url));
    return {
      ok: true,
      status: 200,
      headers: { get: (name) => (name.toLowerCase() === 'content-type' ? 'image/png' : null) },
      arrayBuffer: async () => png.buffer.slice(0),
    };
  };
  try {
    const settings = await openSettingsDialog();
    const choice = await pickLegacyFile(settings, fixture);
    [...choice.querySelectorAll('button')].find((b) => b.textContent === 'Merge').click();

    const report = await waitFor(() => { const top = lastDialog(); return top && top.getAttribute('aria-label') === 'Legacy import report' ? top : null; }, 8000, 'import report');
    assert.ok(/Icons downloaded 44 of 44\./.test(report.textContent), report.textContent.slice(0, 400));
    assert.equal(requested.length, 44, 'one request per backup icon, no duplicates');
    assert.equal(new Set(requested).size, 44, 'no URL fetched twice');
    assert.equal(doc.querySelectorAll('#grid .dial:not(.dial-add)').length, before, 'merge created no duplicates');
    assert.ok(doc.querySelectorAll('#grid .dial img[src^="data:image/png;base64,"').length > 0, 'stored icons render in the grid');
  } finally {
    globalThis.fetch = original;
  }
  const report = lastDialog();
  if (report && report.getAttribute('aria-label') === 'Legacy import report') {
    [...report.querySelectorAll('button')].find((b) => b.textContent === 'Done')?.click();
    await waitFor(() => (lastDialog()?.getAttribute('aria-label') ?? '') !== 'Legacy import report', 3000, 'report closed');
  }
});

test('when every icon download fails, the import report shows zero downloaded and no conflict dialog ever appears (the false-conflict fix)', async () => {
  bindAppGlobals();
  await bootApp();
  const doc = dom.window.document;
  const fixture = readFileSync(new URL('./fixtures/legacy-backup-anonymised.json', import.meta.url), 'utf8');
  const revisionBefore = store['doc.v1']?.revision;
  const original = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: false,
    status: 500,
    headers: { get: () => null },
    arrayBuffer: async () => new ArrayBuffer(0),
  });
  try {
    const settings = await openSettingsDialog();
    const choice = await pickLegacyFile(settings, fixture);
    assert.ok(choice.querySelector('input[type="checkbox"]').checked, 'the download option is ticked by default');
    [...choice.querySelectorAll('button')].find((b) => b.textContent === 'Merge').click();

    const report = await waitFor(() => { const top = lastDialog(); return top && top.getAttribute('aria-label') === 'Legacy import report' ? top : null; }, 8000, 'import report');
    assert.ok(/Icons downloaded 0 of 44\./.test(report.textContent), report.textContent.slice(0, 400));
    assert.equal(/conflict/i.test(report.textContent), false, 'the report never mentions a conflict');
    // The completion step must not have called mutate at all for this case:
    // only the initial replaceDoc from the import itself should have bumped
    // the stored revision, never a second save for the (empty) icon attach.
    assert.equal(store['doc.v1'].revision, revisionBefore + 1, 'exactly one write happened: the import itself, no second save');
    [...report.querySelectorAll('button')].find((b) => b.textContent === 'Done').click();
    await waitFor(() => (lastDialog()?.getAttribute('aria-label') ?? '') !== 'Legacy import report', 3000, 'report closed');
    assert.equal(doc.querySelector('.dialog[aria-label="Your edit was not applied"]'), null, 'no conflict dialog ever opened');
    // One Escape closes one layer: close the Settings dialog opened for the
    // import, then lower the rail that opening it raised.
    for (let i = 0; i < 5 && doc.querySelector('.dialog'); i += 1) {
      pressKey('Escape');
      await new Promise((r) => setTimeout(r, 20));
    }
    if (doc.querySelector('.rail')?.classList.contains('open')) pressKey('Escape');
  } finally {
    globalThis.fetch = original;
  }
});

const setSidebarMode = async (label) => {
  const doc = dom.window.document;
  const expected = { 'Always visible': 'always', 'Auto-hide': 'auto', Hidden: 'hidden' }[label];
  const dialog = await openSettingsDialog();
  const group = dialog.querySelector('[aria-label="Sidebar visibility"]');
  assert.ok(group, 'Sidebar control exists under Appearance');
  assert.equal(group.querySelectorAll('.style-option').length, 3, 'three sidebar choices');
  [...group.querySelectorAll('.style-option')].find((b) => b.textContent.includes(label)).click();
  await waitFor(() => doc.body.dataset.sidebar === expected, 2000, `sidebar ${label}`);
  // One Escape closes one dialog: close every Settings layer the helper opened.
  for (let i = 0; i < 4 && doc.querySelector('.dialog.wide'); i += 1) {
    pressKey('Escape');
    await new Promise((r) => setTimeout(r, 20));
  }
  await waitFor(() => !doc.querySelector('.dialog.wide'), 2000, 'settings dialog closes');
};

const fire = (node, type) => node.dispatchEvent(new dom.window.Event(type));

test('sidebar defaults to auto-hide: rail hidden at rest, hot zone and summon reveal it, leave delay hides it', async () => {
  bindAppGlobals();
  await bootApp();
  const doc = dom.window.document;
  assert.equal(doc.body.dataset.sidebar, 'auto', 'auto-hide is the default');

  const rail = doc.querySelector('.rail');
  const summon = doc.querySelector('.rail-summon');
  const hotzone = doc.querySelector('.rail-hotzone');
  assert.ok(rail && summon && hotzone, 'rail, summon button and hot zone exist in auto mode');
  assert.equal(rail.classList.contains('open'), false, 'rail starts hidden');
  assert.equal(rail.getAttribute('aria-hidden'), 'true');
  assert.equal(summon.getAttribute('aria-expanded'), 'false');
  assert.ok(css.includes('body[data-sidebar="auto"] .rail:not(.open)'), 'auto mode slides the rail away in CSS');
  assert.ok(/\.rail-hotzone\s*\{[^}]*width:\s*14px/.test(css), 'hot zone is the last 14 px');
  assert.ok(css.includes('body[data-sidebar="always"] .shell'), 'page padding for the rail applies only in Always mode');
  assert.equal(/(^|\n)\s*\.shell\s*\{\s*padding-right/.test(css), false, 'the page never reserves rail width in every mode');

  fire(hotzone, 'pointerenter');
  assert.equal(rail.classList.contains('open'), true, 'hot zone entry reveals the rail');
  assert.equal(rail.getAttribute('aria-hidden'), 'false');

  fire(rail, 'pointerleave');
  await waitFor(() => !rail.classList.contains('open'), 3000, 'rail hides after the leave delay');

  summon.click();
  assert.equal(rail.classList.contains('open'), true, 'summon button opens the rail');
  assert.equal(summon.getAttribute('aria-expanded'), 'true');
  summon.click();
  assert.equal(rail.classList.contains('open'), false, 'summon button toggles it closed');

  summon.click();
  pressKey('Escape');
  assert.equal(rail.classList.contains('open'), false, 'Escape closes the rail');
});

test('an open rail panel keeps the rail visible until the panel closes', async () => {
  bindAppGlobals();
  await bootApp();
  const doc = dom.window.document;
  const rail = doc.querySelector('.rail');
  doc.querySelector('.rail [aria-label="To-dos"]').click();
  await waitFor(() => doc.querySelector('.panel').classList.contains('open'), 2000, 'todo panel opens');
  assert.equal(rail.classList.contains('open'), true);

  fire(rail, 'pointerenter');
  fire(rail, 'pointerleave');
  await waitFor(() => doc.querySelector('.panel').classList.contains('open'), 700, 'panel still open');
  assert.equal(rail.classList.contains('open'), true, 'rail stays visible while a panel is open');

  pressKey('Escape');
  await waitFor(() => !doc.querySelector('.panel').classList.contains('open'), 2000, 'panel closes');
  await waitFor(() => !rail.classList.contains('open'), 3000, 'rail hides after the panel closes');
});

test('Always visible keeps the rail out from load and removes the summon button and hot zone', async () => {
  bindAppGlobals();
  await bootApp();
  const doc = dom.window.document;
  await setSidebarMode('Always visible');
  assert.equal(doc.body.dataset.sidebar, 'always');
  const rail = doc.querySelector('.rail');
  assert.ok(rail, 'rail exists');
  assert.equal(rail.classList.contains('open'), true, 'rail is shown with no interaction');
  assert.equal(doc.querySelector('.rail-summon'), null, 'no summon button in Always mode');
  assert.equal(doc.querySelector('.rail-hotzone'), null, 'no hot zone in Always mode');

  await setSidebarMode('Auto-hide');
  assert.ok(doc.querySelector('.rail-summon'), 'summon returns in auto mode');
  assert.equal(dom.window.document.querySelector('.rail').classList.contains('open'), false, 'switching back starts hidden');
});

test('Hidden removes the rail, hot zone and summon button while keeping Settings reachable', async () => {
  bindAppGlobals();
  await bootApp();
  const doc = dom.window.document;
  await setSidebarMode('Hidden');
  assert.equal(doc.body.dataset.sidebar, 'hidden');
  assert.equal(doc.querySelector('.rail'), null, 'no rail in the DOM');
  assert.equal(doc.querySelector('.rail-summon'), null, 'no summon button in the DOM');
  assert.equal(doc.querySelector('.rail-hotzone'), null, 'no hot zone in the DOM');
  assert.ok(doc.querySelector('.topbar [aria-label="Settings"]'), 'header gear still reaches Settings');

  await setSidebarMode('Auto-hide');
  assert.ok(doc.querySelector('.rail'), 'rail returns when the mode changes back');
  assert.equal(doc.body.dataset.sidebar, 'auto');
});

test('no console or jsdom errors during the desktop and mobile scenarios', () => {
  assert.deepEqual(consoleErrors, [], consoleErrors.join('\n'));
});

test('a solid colour wallpaper renders flat: no gradient layer above the chosen colour', async () => {
  const { applyWallpaper } = await import('../.test-build/ui/wallpaper.js');
  const { createDefaultDoc } = await import('../.test-build/data/defaults.js');
  assert.doesNotMatch(css, /\.wp-glow/, 'no hardcoded blue wallpaper wash remains in styles');
  const flatDom = new JSDOM(
    `<!doctype html><html><head><style>${css}</style></head><body>
      <div id="wallpaper" aria-hidden="true">
        <div class="wp-layer"></div>
        <div class="wp-dim"></div>
      </div>
    </body></html>`,
    { pretendToBeVisual: true },
  );
  const flatDoc = flatDom.window.document;
  const layer = flatDoc.querySelector('.wp-layer');
  const settings = createDefaultDoc().settings;
  settings.wallpaper.mode = 'color';
  settings.wallpaper.color = '#1b1b1b';
  settings.wallpaper.dim = 30;
  settings.wallpaper.blur = 0;

  const prevDocument = globalThis.document;
  globalThis.document = flatDoc;
  try {
    await applyWallpaper(settings, { getBlob: async () => null });
  } finally {
    globalThis.document = prevDocument;
  }

  assert.equal(layer.style.backgroundImage, 'none', 'colour layer assigns no background image');
  assert.equal(/gradient/i.test(layer.style.backgroundImage), false, 'no gradient in the wallpaper layer');
  assert.equal(flatDom.window.getComputedStyle(layer).backgroundImage, 'none', 'no gradient computed on the layer');
  assert.equal(
    flatDom.window.getComputedStyle(layer).backgroundColor,
    'rgb(27, 27, 27)',
    'layer paints exactly the chosen colour',
  );

  // Preset wallpapers paint their bundled image cleanly.
  settings.wallpaper.mode = 'preset';
  globalThis.document = flatDoc;
  try {
    await applyWallpaper(settings, { getBlob: async () => null });
  } finally {
    globalThis.document = prevDocument;
  }
  assert.equal(/gradient/i.test(layer.style.backgroundImage), false, 'preset uses a bundled image, not a gradient');
  assert.match(layer.style.backgroundImage, /url\(/, 'preset layer still paints its image');
});

test('the dark theme styles native form chrome: color-scheme plus readable select options', () => {
  const rootBlock = css.match(/:root\s*\{([^}]*)\}/)?.[1] ?? '';
  assert.match(
    rootBlock,
    /color-scheme:\s*dark/,
    'the theme declares color-scheme: dark so opened select lists and other native chrome render dark',
  );

  const selectBlock = css.match(/\.select\s*\{([^}]*)\}/)?.[1] ?? '';
  assert.match(selectBlock, /color-scheme:\s*inherit/, 'the select follows the document colour scheme');

  const optionBlock = css.match(/\.select option\s*\{([^}]*)\}/)?.[1] ?? '';
  assert.match(optionBlock, /background-color:\s*var\(--surface-solid\)/, 'options paint an explicit dark background');
  assert.match(optionBlock, /color:\s*var\(--fg\)/, 'options paint explicit light text');

  // The token pair those rules point at must be readable and in the right direction.
  const token = (name) => {
    const found = rootBlock.match(new RegExp(`${name}\\s*:\\s*(#[0-9a-fA-F]{6})\\b`));
    assert.ok(found, `${name} is defined as a hex colour in :root`);
    return found[1];
  };
  const luminance = (hex) => {
    const channels = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
    const [r, g, b] = channels.map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const bgLum = luminance(token('--surface-solid'));
  const fgLum = luminance(token('--fg'));
  assert.ok(bgLum < 0.2, 'the option background token is dark');
  const ratio = (Math.max(bgLum, fgLum) + 0.05) / (Math.min(bgLum, fgLum) + 0.05);
  assert.ok(ratio >= 4.5, `option text contrast is ${ratio.toFixed(2)}:1, at least 4.5:1`);

  // Every native select in the UI must use the themed class, or none of the above reaches it.
  for (const file of ['../src/ui/settings.ts', '../src/ui/grid.ts', '../src/app.ts']) {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8');
    for (const call of source.matchAll(/el\('select'[^\n]*/g)) {
      assert.match(call[0], /class: 'select'/, `a native select is unthemed in ${file}: ${call[0]}`);
    }
  }
});

test('dial labels carry no underline, get a readable text-shadow, and the rail/header icon buttons share one shape with matching focus rings', () => {
  const dialBlock = css.match(/^\.dial\s*\{([^}]*)\}/m)?.[1] ?? '';
  assert.match(dialBlock, /text-decoration:\s*none/, '.dial resets the anchor default underline at its own level');

  const dialLabelBlock = css.match(/^\.dial-label\s*\{([^}]*)\}/m)?.[1] ?? '';
  assert.match(dialLabelBlock, /text-shadow:\s*0\s+1px\s+3px\s+rgba\(0,\s*0,\s*0,\s*0\.5\)/, 'dial labels get a readable text-shadow over a bright wallpaper');
  assert.match(dialLabelBlock, /color:\s*rgba\(242, 244, 246, 0\.82\)/, 'dark label colour stays readable');

  const railItemBlock = css.match(/^\.rail-item\s*\{([^}]*)\}/m)?.[1] ?? '';
  assert.match(railItemBlock, /border-radius:\s*50%/, '.rail-item is circular, matching .icon-btn');
  assert.doesNotMatch(railItemBlock, /border-radius:\s*10px/, 'the old rounded-square radius is gone');

  // Shape-matched focus-ring rule groups circular controls together.
  const focusRingMatch = css.match(/\.icon-btn:focus-visible[^{]*\{([^}]*)\}/);
  assert.ok(focusRingMatch, 'a focus-visible rule exists for .icon-btn');
  for (const selector of ['.icon-btn:focus-visible', '.rail-item:focus-visible', '.rail-summon:focus-visible', '.page-dot:focus-visible']) {
    assert.ok(focusRingMatch[0].includes(selector), `${selector} is part of the shape-matched focus-ring rule`);
  }
  assert.match(focusRingMatch[1], /border-radius:\s*50%/, 'the shape-matched ring uses a circular radius, not the flat 6px default');

  // A large desktop icon size is capped on narrow screens.
  const mobileBlock = css.match(/@media \(max-width: 720px\) \{([\s\S]*?)\n\}/)?.[1] ?? '';
  assert.match(mobileBlock, /--icon-size:\s*56px\s*!important/, 'a large desktop --icon-size is capped inside the mobile media query');
});

test('Export downloads the file even when the save that records it fails', async () => {
  bindAppGlobals();
  await bootApp();
  const doc = dom.window.document;
  const downloads = [];
  const anchorProto = dom.window.HTMLAnchorElement.prototype;
  const realClick = anchorProto.click;
  anchorProto.click = function () { downloads.push(this.download); };
  const local = globalThis.chrome.storage.local;
  const realSet = local.set;
  local.set = async () => { throw new Error('quota exceeded'); };
  try {
    doc.querySelector('.topbar [aria-label="Settings"]').click();
    const dialog = await waitFor(() => doc.querySelector('.dialog.wide'), 2000, 'settings dialog');
    [...dialog.querySelectorAll('button')].find((b) => b.textContent === 'Export').click();
    await waitFor(() => downloads.length === 1, 2000, 'backup download');
    assert.match(downloads[0], /^free-new-tab-backup-\d{4}-\d{2}-\d{2}\.json$/);
    const error = await waitFor(() => doc.body.textContent.includes('Could not save'), 2000, 'storage error shown');
    assert.ok(error, 'the failed save is still reported');
  } finally {
    anchorProto.click = realClick;
    local.set = realSet;
  }
  // Dialogs close one per Escape: clear them before the next test paints its own.
  for (let i = 0; i < 4 && doc.querySelector('.dialog'); i += 1) {
    pressKey('Escape');
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(doc.querySelector('.dialog'), null, 'every dialog is closed');
});

test('the folder overlay menu uses the positioned ctx-menu class', () => {
  const rule = css.match(/\.ctx-menu\s*\{([^}]*)\}/);
  assert.ok(rule, '.ctx-menu has a rule in styles.css');
  assert.match(rule[1], /position:\s*fixed/, '.ctx-menu is positioned fixed');
  const z = Number((rule[1].match(/z-index:\s*(\d+)/) || [])[1]);
  const panel = css.match(/\.folder-panel\s*\{([^}]*)\}/);
  const panelZ = Number((panel?.[1].match(/z-index:\s*(\d+)/) || [])[1]);
  assert.ok(Number.isFinite(z) && Number.isFinite(panelZ) && z > panelZ, `menu z-index ${z} above overlay z-index ${panelZ}`);
  const source = readFileSync(new URL('../src/app.ts', import.meta.url), 'utf8');
  assert.ok(source.includes("class: 'ctx-menu'"), 'the folder overlay menu uses the ctx-menu class');
  assert.equal(source.includes("'context-menu'"), false, 'no element uses the old unstyled class');
});

test('Escape over a dialog opened from the folder overlay closes only the dialog', async () => {
  bindAppGlobals();
  await bootApp();
  const doc = dom.window.document;
  const grid = doc.getElementById('grid');
  grid.dispatchEvent(new dom.window.MouseEvent('contextmenu', { bubbles: true, clientX: 20, clientY: 20 }));
  const menu = await waitFor(() => doc.querySelector('.ctx-menu'), 2000, 'grid menu');
  [...menu.querySelectorAll('button')].find((b) => b.textContent === 'New folder').click();
  await waitFor(() => doc.querySelector('.dialog'), 2000, 'new folder dialog');
  doc.querySelector('.dialog input').value = 'Escape check';
  [...doc.querySelectorAll('.dialog button')].find((b) => b.textContent === 'Create').click();
  const overlay = await waitFor(() => doc.querySelector('.folder-panel'), 2000, 'overlay');
  [...overlay.querySelectorAll('button')].find((b) => b.textContent === 'Rename').click();
  await waitFor(() => doc.querySelector('.dialog'), 2000, 'rename dialog over the overlay');
  pressKey('Escape');
  await waitFor(() => !doc.querySelector('.dialog'), 2000, 'Escape closes the dialog');
  assert.ok(doc.querySelector('.folder-panel'), 'the folder overlay stays open');
  pressKey('Escape');
  await waitFor(() => !doc.querySelector('.folder-panel'), 2000, 'second Escape closes the overlay');
});

test('Escape over a dialog on a rail panel closes only the dialog', async () => {
  bindAppGlobals();
  await bootApp();
  const doc = dom.window.document;
  doc.querySelector('.rail [aria-label="To-dos"]').click();
  const panel = await waitFor(() => doc.querySelector('.panel.open'), 2000, 'rail panel opens');
  const { openDialog } = await import('../.test-build/ui/dom.js');
  openDialog({ title: 'Dialog over the panel', lede: 'Escape closes this first', actions: [{ label: 'Close', kind: 'primary' }] });
  await waitFor(() => doc.querySelector('.dialog'), 2000, 'dialog opens over the panel');
  pressKey('Escape');
  await waitFor(() => !doc.querySelector('.dialog'), 2000, 'Escape closes the dialog');
  assert.ok(panel.classList.contains('open'), 'the rail panel stays open');
  pressKey('Escape');
  await waitFor(() => !doc.querySelector('.panel.open'), 2000, 'second Escape closes the panel');
});

test('the recovery screen reports a failed copy and holds Start fresh until a download succeeds', async () => {
  bindAppGlobals();
  const { showRecoveryScreen } = await import('../.test-build/ui/recovery.js');
  const doc = dom.window.document;
  // Give the screen its own container: the app's grid must stay intact for the
  // tests that come after this one.
  const appGrid = doc.getElementById('grid');
  appGrid?.removeAttribute('id');
  const testGrid = doc.createElement('div');
  testGrid.id = 'grid';
  doc.body.append(testGrid);
  let downloads = 0;
  let freshStarts = 0;
  showRecoveryScreen({
    error: 'This saved document could not be read.',
    preserveError: 'quota exceeded',
    onDownload: async () => { downloads += 1; return downloads > 1; },
    onRetry: () => {},
    onStartFresh: () => { freshStarts += 1; },
  });
  const screen = doc.querySelector('.recovery-screen');
  assert.ok(screen.textContent.includes('could not be kept'), 'the failed copy is reported');
  const startFresh = [...screen.querySelectorAll('button')].find((b) => b.textContent === 'Start fresh');
  startFresh.click();
  await waitFor(() => downloads === 1, 2000, 'download attempt');
  await waitFor(() => /stays paused/i.test(screen.textContent), 2000, 'paused notice');
  assert.equal(doc.querySelector('.dialog'), null, 'no Start fresh confirmation without a copy in hand');
  assert.equal(freshStarts, 0, 'Start fresh did not run');

  startFresh.click();
  await waitFor(() => doc.querySelector('.dialog'), 2000, 'confirmation once a copy exists');
  assert.equal(freshStarts, 0, 'still waiting for the confirmation click');
  [...doc.querySelectorAll('.dialog button')].find((b) => b.textContent === 'Keep my data').click();
  await waitFor(() => !doc.querySelector('.dialog'), 2000, 'confirmation dismissed');
  testGrid.remove();
  appGrid?.setAttribute('id', 'grid');
  assert.ok(screen, 'the screen was rendered for the test');
});


test('rendering the grid repeatedly keeps one context-menu listener', async () => {
  bindAppGlobals();
  const doc = dom.window.document;
  const { renderGrid } = await import('../.test-build/ui/grid.js');
  const { createDefaultDoc } = await import('../.test-build/data/defaults.js');
  const container = doc.createElement('div');
  doc.body.append(container);
  let adds = 0;
  const origAdd = container.addEventListener.bind(container);
  container.addEventListener = (type, fn, opts) => {
    if (type === 'contextmenu') adds += 1;
    return origAdd(type, fn, opts);
  };
  const ctx = {
    getDoc: () => createDefaultDoc(),
    mutate: async () => undefined,
    addDial: () => undefined,
    newFolder: () => undefined,
    editDial: () => undefined,
    openFolder: () => undefined,
  };
  for (let i = 0; i < 3; i += 1) renderGrid(container, ctx);
  assert.equal(adds, 1, 'one contextmenu listener per container across three renders');
  const event = new dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 });
  container.dispatchEvent(event);
  const menus = doc.querySelectorAll('.ctx-menu');
  assert.equal(menus.length, 1, `one menu opens from one right-click: ${menus.length}`);
  menus.forEach((m) => m.remove());
  container.remove();
});

test('retried boots add no duplicate document listeners and keep one external-change subscription', async () => {
  bindAppGlobals();
  await bootApp();
  await new Promise((resolve) => setTimeout(resolve, 40));
  const listenersBefore = storageListeners.size;
  const doc = dom.window.document;
  const { boot } = await import('../.test-build/app.js');
  const origAdd = doc.addEventListener.bind(doc);
  const addedTypes = [];
  doc.addEventListener = (type, fn, opts) => {
    addedTypes.push(type);
    return origAdd(type, fn, opts);
  };
  try {
    await boot();
    await boot();
  } finally {
    doc.addEventListener = origAdd;
  }
  await new Promise((resolve) => setTimeout(resolve, 60));
  const dup = addedTypes.filter((t) => t === 'keydown' || t === 'click');
  assert.deepEqual(dup, [], `a retried boot adds no document keydown or click listener: ${dup.join(',')}`);
  assert.ok(listenersBefore >= 1 && listenersBefore <= 2, `between one doc store and one sync state listener: ${listenersBefore}`);
  assert.equal(storageListeners.size, listenersBefore, `retried boots add no duplicate storage listeners: ${storageListeners.size} vs ${listenersBefore}`);
});

function dirtyLoadDoc(revision) {
  return {
    schemaVersion: 2,
    revision,
    dials: [
      { id: 'good-1', title: 'Example', url: 'https://example.com/', color: '#4F8DF7', iconType: 'letter', folderId: null, position: 0 },
      { id: 'bad-1', title: 'Script', url: 'javascript:alert(1)', color: '#4F8DF7', iconType: 'letter', folderId: null, position: 1 },
    ],
    folders: [],
    settings: {},
  };
}

test('a load that replaced values keeps the raw copy once, stores the cleaned document, and reports once', async () => {
  bindAppGlobals();
  const doc = dom.window.document;
  const { boot } = await import('../.test-build/app.js');
  const local = globalThis.chrome.storage.local;
  for (const k of Object.keys(store)) delete store[k];
  dom.window.localStorage.clear();
  store['doc.v1'] = dirtyLoadDoc(40);

  await boot();
  await waitFor(() => doc.querySelector('.toast')?.textContent.includes('A copy of what was stored was kept'), 3000, 'kept notice');
  const text = doc.querySelector('.toast').textContent;
  assert.match(text, /could not be used and were replaced/, 'the notice names the replaced values');
  const keptKeys = () => Object.keys(store).filter((k) => k === 'doc.v1.unreadable' || k.startsWith('doc.v1.unreadable.incident.'));
  assert.equal(keptKeys().length, 1, 'the raw document is kept as one single copy');
  assert.ok(store['doc.v1.unreadable'], 'the recovery key holds the first kept copy');
  await waitFor(() => store['doc.v1'].revision === 41, 3000, 'cleaned document persisted');
  assert.equal(store['doc.v1'].dials.some((d) => d.id === 'bad-1'), false, 'the stored document no longer holds the bad dial');
  assert.equal(store['doc.v1'].dials.some((d) => d.id === 'good-1'), true, 'the valid dial is kept');

  // The next boot reads the cleaned document: no notice and no second copy.
  await boot();
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(doc.querySelector('.toast'), null, 'no second notice after the cleaned document was stored');
  assert.equal(keptKeys().length, 1, 'still one kept raw copy');
});

test('when keeping the raw copy fails the notice says so and retries preservation on the next boot', async () => {
  bindAppGlobals();
  const doc = dom.window.document;
  const { boot } = await import('../.test-build/app.js');
  const local = globalThis.chrome.storage.local;
  for (const k of Object.keys(store)) delete store[k];
  dom.window.localStorage.clear();
  const dirty = dirtyLoadDoc(50);
  store['doc.v1'] = structuredClone(dirty);
  const origSet = local.set;
  let failPreserve = true;
  let preserveAttempts = 0;
  local.set = async (obj) => {
    if (Object.keys(obj).some((k) => k.startsWith('doc.v1.unreadable'))) {
      preserveAttempts += 1;
      if (failPreserve) throw new Error('quota exceeded');
    }
    return origSet(obj);
  };
  try {
    await boot();
    await waitFor(() => doc.querySelector('.toast')?.textContent.includes('could not be kept'), 3000, 'honest notice');
    const text = doc.querySelector('.toast').textContent;
    assert.match(text, /could not be kept: quota exceeded/, 'the failure is named');
    assert.equal(/was kept/.test(text), false, 'it never claims a copy was kept');
    assert.equal(store['doc.v1'].revision, 50, 'nothing was written over the stored document');
    assert.equal(store['doc.v1'].dials.some((d) => d.id === 'bad-1'), true, 'the raw stored document still holds the bad dial');

    // Boot 2 retries preservation once storage succeeds, then marks the revision reported.
    failPreserve = false;
    doc.querySelector('.toast')?.remove();
    await boot();
    await waitFor(() => doc.querySelector('.toast')?.textContent.includes('was kept'), 3000, 'retry preserved copy');
    assert.equal(preserveAttempts, 2, 'preservation retried on next boot after failure');
  } finally {
    local.set = origSet;
  }
});

test('boot: a save before the authoritative load is refused and a failed copy reaches the recovery screen', async () => {
  bindAppGlobals();
  const doc = dom.window.document;
  const { boot } = await import('../.test-build/app.js');
  const local = globalThis.chrome.storage.local;
  const origGet = local.get;
  const origSet = local.set;
  for (const k of Object.keys(store)) delete store[k];
  dom.window.localStorage.clear();
  const raw = { schemaVersion: 2, nonsense: 'not a document' };
  store['doc.v1'] = structuredClone(raw);
  const { SNAPSHOT_KEY } = await import('../.test-build/data/snapshot.js');
  const { createDefaultDoc } = await import('../.test-build/data/defaults.js');
  dom.window.localStorage.setItem(SNAPSHOT_KEY, JSON.stringify({
    appVersion: '__APP_VERSION__',
    schemaVersion: 2,
    doc: createDefaultDoc(),
    iconHints: {},
  }));
  let releaseRead;
  const readGate = new Promise((resolve) => { releaseRead = resolve; });
  let released = false;
  local.get = async (key) => {
    if (key === 'doc.v1' && !released) {
      await readGate;
      released = true;
    }
    return origGet(key);
  };
  local.set = async (obj) => {
    if (Object.keys(obj).some((k) => k.startsWith('doc.v1.unreadable'))) throw new Error('quota exceeded');
    return origSet(obj);
  };
  try {
    const bootPromise = boot();
    await waitFor(() => doc.querySelector('#grid .dial-add'), 2000, 'shell while the load is pending');
    doc.querySelector('#grid .dial-add').click();
    const dialog = await waitFor(() => doc.querySelector('.dialog'), 2000, 'dial editor');
    dialog.querySelector('#dial-url').value = 'https://example.org/';
    dialog.querySelector('#dial-title').value = 'Before load';
    [...dialog.querySelectorAll('button')].find((b) => b.textContent === 'Add dial').click();
    releaseRead();
    await bootPromise;
    const screen = await waitFor(() => doc.querySelector('.recovery-screen'), 3000, 'recovery screen');
    assert.match(screen.textContent, /could not be kept: quota exceeded/, 'preserveError reaches the screen');
    await waitFor(() => doc.querySelector('.toast')?.textContent.includes('changes are paused'), 3000, 'refused save reported');
    assert.match(doc.querySelector('.toast').textContent, /changes are paused/, 'the early save was refused, not written');
    assert.deepEqual(store['doc.v1'], raw, 'the stored document was not overwritten by the early save');
  } finally {
    local.get = origGet;
    local.set = origSet;
  }
});

test('a recovery download of a valid document is written in the backup envelope', async () => {
  bindAppGlobals();
  await bootApp();
  const { recoveryFileText } = await import('../.test-build/app.js');
  const { createDefaultDoc } = await import('../.test-build/data/defaults.js');
  const wrapped = JSON.parse(await recoveryFileText(createDefaultDoc()));
  assert.equal(wrapped.kind, 'backup', 'the recovery file is a backup envelope');
  assert.equal(wrapped.app, 'Free New Tab');
  assert.equal(wrapped.schemaVersion, 2);
  assert.ok(wrapped.doc && Array.isArray(wrapped.doc.dials), 'the envelope carries the document');
  const bare = await recoveryFileText({ nonsense: true });
  assert.equal(bare, JSON.stringify({ nonsense: true }, null, 2), 'a non-document raw value is written as-is');
});

test('the Settings recovery row counts every kept copy and its total size', async () => {
  bindAppGlobals();
  const { boot } = await import('../.test-build/app.js');
  for (const k of Object.keys(store)) delete store[k];
  dom.window.localStorage.clear();
  await boot();
  for (const key of Object.keys(store)) if (key.startsWith('doc.v1.unreadable')) delete store[key];
  const rawA = { schemaVersion: 1, padding: 'a'.repeat(4096) };
  const rawB = { schemaVersion: 1, padding: 'b'.repeat(2048) };
  store['doc.v1.unreadable'] = { preservedAt: '2026-12-17T10:00:00.000Z', error: 'first', raw: rawA };
  store['doc.v1.unreadable.incident.2026-12-18T10:00:00.000Z'] = { preservedAt: '2026-12-18T10:00:00.000Z', error: 'second', raw: rawB };
  const settings = await openSettingsDialog();
  const hint = await waitFor(() => {
    const node = [...settings.querySelectorAll('.setting-row')].find((r) => r.textContent.includes('Kept recovery copy'));
    const text = node?.querySelector('.hint')?.textContent ?? '';
    return text.includes('Kept 2 copies') ? text : null;
  }, 2000, 'recovery row shows count');
  assert.match(hint, /about \d+ KB in total/, 'the row shows the total size of every kept copy');
  pressKey('Escape');
  await waitFor(() => !dom.window.document.querySelector('.scrim'), 2000, 'settings closed');
});

test('a clean boot adopts the snapshot without rewriting or re-reading it', async () => {
  bindAppGlobals();
  const doc = dom.window.document;
  const { boot } = await import('../.test-build/app.js');
  const { createDefaultDoc } = await import('../.test-build/data/defaults.js');
  const { SNAPSHOT_KEY } = await import('../.test-build/data/snapshot.js');
  const { faviconHints } = await import('../.test-build/ui/grid.js');
  for (const k of Object.keys(store)) delete store[k];
  dom.window.localStorage.clear();
  // Flush idle callbacks left by earlier boots before measuring this one.
  await new Promise((resolve) => setTimeout(resolve, 350));
  const clean = createDefaultDoc();
  clean.revision = 3;
  const snapText = JSON.stringify({ appVersion: '__APP_VERSION__', schemaVersion: 2, savedAt: 1, doc: clean, iconHints: faviconHints() });
  dom.window.localStorage.setItem(SNAPSHOT_KEY, snapText);
  store['doc.v1'] = structuredClone(clean);
  const storage = globalThis.localStorage;
  let reads = 0;
  let writes = 0;
  const spy = {
    getItem: (key) => { if (key === SNAPSHOT_KEY) reads += 1; return storage.getItem(key); },
    setItem: (key, value) => { if (key === SNAPSHOT_KEY) writes += 1; return storage.setItem(key, value); },
    removeItem: (key) => storage.removeItem(key),
    clear: () => storage.clear(),
    key: (i) => storage.key(i),
    get length() { return storage.length; },
  };
  globalThis.localStorage = spy;
  try {
    await boot();
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(writes, 0, 'no snapshot write on a clean boot');
    assert.equal(reads, 1, 'the snapshot is parsed once at boot and never read again');
  } finally {
    globalThis.localStorage = storage;
  }
  assert.equal(storage.getItem(SNAPSHOT_KEY), snapText, 'the snapshot is untouched');
  assert.ok(doc.querySelector('#grid'), 'the page rendered');
});

test('custom colour picker popup stages preview and saves only on OK', async () => {
  bindAppGlobals();
  const domDoc = dom.window.document;
  const { boot } = await import('../.test-build/app.js');
  for (const k of Object.keys(store)) delete store[k];
  dom.window.localStorage.clear();
  await boot();
  const settings = await openSettingsDialog();
  assert.equal(settings.querySelectorAll('input[type="color"]').length, 0, 'no native color input remains in Settings');
  const swatch = settings.querySelector('button[aria-label="Solid background colour"]');
  assert.ok(swatch, 'swatch trigger button present');
  const before = store['doc.v1']?.settings?.wallpaper?.color ?? null;
  swatch.click();
  const popover = await waitFor(() => domDoc.querySelector('.color-popover'), 1000, 'custom colour popup opens');
  const hexInput = popover.querySelector('[data-role="color-hex"]');
  hexInput.value = '#123456';
  hexInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  assert.match(swatch.style.background, /(#123456|rgb\(18,\s*52,\s*86\))/i, 'swatch previews the picked colour');
  assert.match(popover.querySelector('[data-role="color-current"]').style.background, /(#123456|rgb\(18,\s*52,\s*86\))/i, 'current preview updates');
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(store['doc.v1']?.settings?.wallpaper?.color ?? null, before, 'staging inside popup does not save');
  popover.querySelector('[data-role="color-ok"]').click();
  await waitFor(() => store['doc.v1']?.settings?.wallpaper?.color === '#123456', 2000, 'OK saves the colour');
  assert.equal(domDoc.querySelector('.color-popover'), null, 'popup closes after OK');
  pressKey('Escape');
  await waitFor(() => !domDoc.querySelector('.scrim'), 2000, 'settings closed');
});

test('a to-do message is sent only when to-dos change', async () => {
  bindAppGlobals();
  const doc = dom.window.document;
  const { boot } = await import('../.test-build/app.js');
  for (const k of Object.keys(store)) delete store[k];
  dom.window.localStorage.clear();
  const calls = [];
  const origSend = globalThis.chrome.runtime.sendMessage;
  globalThis.chrome.runtime.sendMessage = async (msg) => { calls.push(msg?.type); return undefined; };
  try {
    await boot();
    await new Promise((resolve) => setTimeout(resolve, 120));
    const todoCalls = () => calls.filter((t) => t === 'todos:changed').length;
    assert.equal(todoCalls(), 0, 'boot sends no to-do message');
    // A save that leaves to-dos alone sends nothing.
    doc.querySelector('.topbar [aria-label="Settings"]').click();
    const settings = await waitFor(() => doc.querySelector('.dialog.wide'), 2000, 'settings dialog');
    const swatch = settings.querySelector('button[aria-label="Solid background colour"]');
    swatch.click();
    const popover = await waitFor(() => doc.querySelector('.color-popover'), 1000, 'colour popup');
    const hexInput = popover.querySelector('[data-role="color-hex"]');
    hexInput.value = '#654321';
    hexInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    popover.querySelector('[data-role="color-ok"]').click();
    await waitFor(() => store['doc.v1']?.settings?.wallpaper?.color === '#654321', 2000, 'colour saved');
    pressKey('Escape');
    await waitFor(() => !doc.querySelector('.scrim'), 2000, 'settings closed');
    assert.equal(todoCalls(), 0, 'a non-to-do save sends no to-do message');
    // Adding a to-do sends exactly one.
    const rails = [...doc.querySelectorAll('.rail')];
    const todoBtn = rails[rails.length - 1].querySelector('[aria-label="To-dos"]');
    todoBtn.click();
    const panel = await waitFor(() => {
      const open = [...doc.querySelectorAll('.panel.open')];
      return open[open.length - 1] ?? null;
    }, 2000, 'to-do panel');
    const input = await waitFor(() => panel.querySelector('input[type="text"]'), 2000, 'todo input loads');
    input.value = 'Message filter check';
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    input.form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await waitFor(() => todoCalls() >= 1, 3000, 'to-do message sent');
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(todoCalls(), 1, 'one message per to-do change');
    pressKey('Escape');
  } finally {
    globalThis.chrome.runtime.sendMessage = origSend;
  }
});

test('page shortcuts ignore keys while a dialog or the folder overlay is open', async () => {
  bindAppGlobals();
  const domDoc = dom.window.document;
  const { boot } = await import('../.test-build/app.js');
  for (const k of Object.keys(store)) delete store[k];
  dom.window.localStorage.clear();
  await boot();
  const dialogs = () => [...domDoc.querySelectorAll('.dialog')].filter((d) => d.isConnected);
  const searchInput = domDoc.querySelector('.search input');
  domDoc.querySelector('.topbar [aria-label="Settings"]').click();
  const settings = await waitFor(() => domDoc.querySelector('.dialog.wide'), 2000, 'settings dialog');
  const openDialogs = dialogs().length;
  pressKey('/');
  pressKey('n');
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(dialogs().length, openDialogs, 'no shortcut opens a second dialog');
  assert.notEqual(domDoc.activeElement, searchInput, 'slash does not steal focus from the dialog');
  assert.ok(settings.isConnected, 'the dialog stays open');
  pressKey('Escape');
  await waitFor(() => !domDoc.querySelector('.scrim'), 2000, 'settings closed');

  domDoc.querySelector('#grid').dispatchEvent(new dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 12, clientY: 12 }));
  const menu = await waitFor(() => domDoc.querySelector('.ctx-menu'), 1000, 'grid context menu');
  [...menu.querySelectorAll('button')].find((b) => b.textContent === 'New folder').click();
  const folderDialog = await waitFor(() => domDoc.querySelector('.dialog'), 2000, 'folder dialog');
  folderDialog.querySelector('input').value = 'Shortcut check';
  [...folderDialog.querySelectorAll('button')].find((b) => b.textContent === 'Create').click();
  const overlay = await waitFor(() => domDoc.querySelector('.folder-panel'), 2000, 'folder overlay');
  pressKey('/');
  pressKey('n');
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(dialogs().length, 0, 'no shortcut opens a dialog under the overlay');
  assert.notEqual(domDoc.activeElement, searchInput, 'slash does not steal focus from the overlay');
  assert.ok(overlay.isConnected, 'the overlay stays open');
  pressKey('Escape');
  await waitFor(() => !domDoc.querySelector('.folder-panel'), 2000, 'overlay closed');
});

test('the load-failed banner sits above the narrow bottom rail', () => {
  const start = css.lastIndexOf('@media', css.indexOf('height: 58px'));
  const block = css.slice(start, css.indexOf('.rail-spacer', start));
  assert.match(block, /height:\s*58px/, 'the narrow layout docks a 58px rail at the bottom');
  const match = block.match(/\.load-failed\s*\{[^}]*bottom:\s*(\d+)px/);
  assert.ok(match, '.load-failed overrides its bottom offset for the bottom rail');
  assert.ok(Number(match[1]) >= 58, 'the banner clears the rail instead of covering it');
});

test('the dial editor stays quiet when the storage error was already shown', async () => {
  const domDoc = dom.window.document;
  const gridMod = await import('../.test-build/ui/grid.js');
  const { StorageWriteError } = await import('../.test-build/data/store.js');
  const doc = { schemaVersion: 2, revision: 1, dials: [], folders: [], todos: [], weatherCities: [], searchEngines: [], settings: {} };
  let failure = new StorageWriteError('Storage is full');
  const ctx = {
    getDoc: () => doc,
    mutate: async () => { throw failure; },
    addDial() {}, newFolder() {}, editDial() {}, openFolder() {},
  };
  gridMod.openDialEditor(null, ctx);
  const dialog = await waitFor(() => domDoc.querySelector('.dialog'), 1000, 'dial editor');
  dialog.querySelector('#dial-url').value = 'https://example.org/';
  const add = [...dialog.querySelectorAll('button')].find((b) => b.textContent === 'Add dial');
  add.click();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(dialog.querySelector('.error').textContent, '', 'a storage error is not repeated inline');
  assert.ok(dialog.isConnected, 'the editor stays open for another try');
  failure = new Error('That address cannot be used.');
  add.click();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(dialog.querySelector('.error').textContent, 'That address cannot be used.', 'other errors still show inline');
  pressKey('Escape');
  await waitFor(() => !domDoc.querySelector('.scrim'), 1000, 'dial editor closed');
});

test('a keyboard-opened context menu anchors to the focused tile instead of the corner', async () => {
  const domDoc = dom.window.document;
  const gridMod = await import('../.test-build/ui/grid.js');
  const { createDefaultDoc } = await import('../.test-build/data/defaults.js');
  const doc = createDefaultDoc();
  const container = domDoc.createElement('div');
  domDoc.body.append(container);
  gridMod.renderGrid(container, { getDoc: () => doc, mutate: async () => {}, addDial() {}, newFolder() {}, editDial() {}, openFolder() {} });
  const dial = container.querySelector('[data-dial-id]');
  assert.ok(dial, 'a dial tile rendered');
  dial.getBoundingClientRect = () => ({ left: 120, top: 40, right: 208, bottom: 128, width: 88, height: 88, x: 120, y: 40 });
  dial.dispatchEvent(new dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 0, clientY: 0 }));
  const menu = domDoc.querySelector('.ctx-menu');
  assert.ok(menu, 'menu opened from the keyboard event');
  assert.equal(menu.style.left, '128px', 'anchored to the tile left edge');
  assert.equal(menu.style.top, '128px', 'anchored under the tile');
  pressKey('Escape');
  container.remove();
});

test('cancelling the colour picker restores the saved swatch and value', async () => {
  bindAppGlobals();
  const domDoc = dom.window.document;
  const { boot } = await import('../.test-build/app.js');
  for (const k of Object.keys(store)) delete store[k];
  dom.window.localStorage.clear();
  await boot();
  const settings = await openSettingsDialog();
  const swatch = settings.querySelector('button[aria-label="Solid background colour"]');
  const savedBackground = swatch.style.background;
  swatch.click();
  const popover = await waitFor(() => domDoc.querySelector('.color-popover'), 1000, 'colour popup');
  const hexInput = popover.querySelector('[data-role="color-hex"]');
  hexInput.value = '#abcdef';
  hexInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  assert.match(swatch.style.background, /(#abcdef|rgb\(171,\s*205,\s*239\))/i, 'input previews the pick');
  popover.querySelector('[data-role="color-cancel"]').click();
  assert.equal(swatch.style.background, savedBackground, 'Cancel restores the saved swatch');
  assert.equal(domDoc.querySelector('.color-popover'), null, 'popup closes after Cancel');
  pressKey('Escape');
  await waitFor(() => !domDoc.querySelector('.scrim'), 2000, 'settings closed');
});

test('custom in-page colour picker popup for background and glow colours', async () => {
  bindAppGlobals();
  const domDoc = dom.window.document;
  const { boot } = await import('../.test-build/app.js');
  for (const k of Object.keys(store)) delete store[k];
  dom.window.localStorage.clear();
  await boot();
  const settings = await openSettingsDialog();
  assert.equal(settings.querySelectorAll('input[type="color"]').length, 0, 'no native color inputs remain');

  for (const width of [1280, 390]) {
    dom.window.innerWidth = width;
    dom.window.innerHeight = 800;
    const bgSwatch = settings.querySelector('button[aria-label="Solid background colour"]');
    bgSwatch.click();
    const pop = await waitFor(() => domDoc.querySelector('.color-popover'), 1000, `popup opens at ${width}px`);
    const left = parseFloat(pop.style.left);
    const top = parseFloat(pop.style.top);
    assert.ok(left >= 8 && left <= width - 8, `popup left ${left} within viewport at ${width}px`);
    assert.ok(top >= 8 && top <= 800 - 8, `popup top ${top} within viewport at ${width}px`);
    pop.querySelector('[data-role="color-cancel"]').click();
  }
  dom.window.innerWidth = 1280;
  dom.window.innerHeight = 800;

  for (const cfg of [
    {
      label: 'Solid background colour',
      readSaved: () => store['doc.v1']?.settings?.wallpaper?.color ?? null,
    },
    {
      label: 'Hover glow colour',
      readSaved: () => store['doc.v1']?.settings?.hoverGlowColor ?? null,
    },
  ]) {
    const swatch = settings.querySelector(`button[aria-label="${cfg.label}"]`);
    assert.ok(swatch, `${cfg.label} trigger present`);
    const initialBg = swatch.style.background;
    const initialSaved = cfg.readSaved();

    // 1. Popup contains all controls inside the same popup, and staging via hex, RGB, hue, and SV keys never saves.
    swatch.click();
    let pop = await waitFor(() => domDoc.querySelector('.color-popover'), 1000, `${cfg.label}: popup opens`);
    const svPad = pop.querySelector('.color-sv-pad');
    const hueSlider = pop.querySelector('.color-hue-slider');
    const hexInput = pop.querySelector('[data-role="color-hex"]');
    const rInput = pop.querySelector('[data-role="color-r"]');
    const gInput = pop.querySelector('[data-role="color-g"]');
    const bInput = pop.querySelector('[data-role="color-b"]');
    const prevChip = pop.querySelector('[data-role="color-previous"]');
    const currChip = pop.querySelector('[data-role="color-current"]');
    const okBtn = pop.querySelector('[data-role="color-ok"]');
    const cancelBtn = pop.querySelector('[data-role="color-cancel"]');
    assert.ok(svPad && hueSlider && hexInput && rInput && gInput && bInput && prevChip && currChip && okBtn && cancelBtn, `${cfg.label}: all controls present inside one popup`);

    hexInput.value = '#aa2233';
    hexInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    assert.equal(rInput.value, '170', `${cfg.label}: hex syncs R`);
    assert.equal(gInput.value, '34', `${cfg.label}: hex syncs G`);
    assert.equal(bInput.value, '51', `${cfg.label}: hex syncs B`);
    assert.equal(cfg.readSaved(), initialSaved, `${cfg.label}: hex typing does not save`);

    rInput.value = '10';
    gInput.value = '120';
    bInput.value = '200';
    rInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    assert.equal(hexInput.value, '#0a78c8', `${cfg.label}: RGB syncs hex`);
    assert.equal(cfg.readSaved(), initialSaved, `${cfg.label}: RGB typing does not save`);

    hueSlider.value = '280';
    hueSlider.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    svPad.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
    assert.equal(cfg.readSaved(), initialSaved, `${cfg.label}: hue and SV arrow keys do not save`);

    // 2. Cancel restores previous colour without saving, closes popup, returns focus to swatch.
    cancelBtn.click();
    assert.equal(domDoc.querySelector('.color-popover'), null, `${cfg.label}: Cancel closes popup`);
    assert.equal(swatch.style.background, initialBg, `${cfg.label}: Cancel restores swatch`);
    assert.equal(cfg.readSaved(), initialSaved, `${cfg.label}: Cancel does not save`);
    assert.equal(domDoc.activeElement, swatch, `${cfg.label}: Cancel returns focus to swatch`);

    // 3. Escape restores previous colour, closes popup without closing Settings, returns focus to swatch.
    swatch.click();
    pop = await waitFor(() => domDoc.querySelector('.color-popover'), 1000, `${cfg.label}: popup reopens for Escape`);
    const escHex = pop.querySelector('[data-role="color-hex"]');
    escHex.value = '#33bb44';
    escHex.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    domDoc.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    assert.equal(domDoc.querySelector('.color-popover'), null, `${cfg.label}: Escape closes popup`);
    assert.ok(domDoc.querySelector('.dialog[aria-label="Settings"]'), `${cfg.label}: Escape does not close Settings`);
    assert.equal(swatch.style.background, initialBg, `${cfg.label}: Escape restores swatch`);
    assert.equal(cfg.readSaved(), initialSaved, `${cfg.label}: Escape does not save`);
    assert.equal(domDoc.activeElement, swatch, `${cfg.label}: Escape returns focus to swatch`);

    // 4. Clicking outside discards staged colour, closes popup, returns focus to swatch.
    swatch.click();
    pop = await waitFor(() => domDoc.querySelector('.color-popover'), 1000, `${cfg.label}: popup reopens for outside click`);
    const outHex = pop.querySelector('[data-role="color-hex"]');
    outHex.value = '#4455cc';
    outHex.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    settings.querySelector('h2')?.dispatchEvent(new dom.window.MouseEvent('mousedown', { bubbles: true }));
    assert.equal(domDoc.querySelector('.color-popover'), null, `${cfg.label}: outside click closes popup`);
    assert.equal(swatch.style.background, initialBg, `${cfg.label}: outside click restores swatch`);
    assert.equal(cfg.readSaved(), initialSaved, `${cfg.label}: outside click does not save`);
    assert.equal(domDoc.activeElement, swatch, `${cfg.label}: outside click returns focus to swatch`);

    // 5. OK saves the exact picked colour, closes popup, returns focus to swatch.
    swatch.click();
    pop = await waitFor(() => domDoc.querySelector('.color-popover'), 1000, `${cfg.label}: popup reopens for OK`);
    const okHex = pop.querySelector('[data-role="color-hex"]');
    okHex.value = '#1188aa';
    okHex.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    pop.querySelector('[data-role="color-ok"]').click();
    await waitFor(() => cfg.readSaved() === '#1188aa', 2000, `${cfg.label}: OK saves exact colour`);
    assert.equal(domDoc.querySelector('.color-popover'), null, `${cfg.label}: OK closes popup`);
    assert.equal(domDoc.activeElement, swatch, `${cfg.label}: OK returns focus to swatch`);

    // 6. Enter confirms and saves the exact picked colour, closes popup, returns focus to swatch.
    swatch.click();
    pop = await waitFor(() => domDoc.querySelector('.color-popover'), 1000, `${cfg.label}: popup reopens for Enter`);
    const enterHex = pop.querySelector('[data-role="color-hex"]');
    enterHex.value = '#cc7711';
    enterHex.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    enterHex.focus();
    domDoc.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await waitFor(() => cfg.readSaved() === '#cc7711', 2000, `${cfg.label}: Enter saves exact colour`);
    assert.equal(domDoc.querySelector('.color-popover'), null, `${cfg.label}: Enter closes popup`);
    assert.equal(domDoc.activeElement, swatch, `${cfg.label}: Enter returns focus to swatch`);
  }

  pressKey('Escape');
  await waitFor(() => !domDoc.querySelector('.scrim'), 2000, 'settings closed');
});

test('folder previews paint stored icon data and primed favicon hints', async () => {
  const domDoc = dom.window.document;
  const gridMod = await import('../.test-build/ui/grid.js');
  const { createDefaultDoc } = await import('../.test-build/data/defaults.js');
  gridMod.clearFaviconCache();
  gridMod.primeFaviconHints({ 'https://hint.example/': 'data:image/png;base64,HINT' });
  const doc = createDefaultDoc();
  doc.folders = [{ id: 'fold-up', title: 'Up', position: 0, createdAt: 1 }];
  doc.dials = [
    { id: 'up-dial', title: 'Uploaded', url: 'https://up.example/', folderId: 'fold-up', position: 0, iconType: 'upload', color: '#4F8DF7', iconData: 'data:image/png;base64,UPLOADICON', iconThumb: 'data:image/png;base64,UPLOADTHUMB', createdAt: 1 },
    { id: 'hint-dial', title: 'Hinted', url: 'https://hint.example/', folderId: 'fold-up', position: 1, iconType: 'favicon', color: '#4F8DF7', createdAt: 2 },
  ];
  const container = domDoc.createElement('div');
  domDoc.body.append(container);
  gridMod.renderGrid(container, { getDoc: () => doc, mutate: async () => {}, addDial() {}, newFolder() {}, editDial() {}, openFolder() {} });
  const folderEl = container.querySelector('[data-folder-id="fold-up"]');
  assert.ok(folderEl, 'folder tile rendered');
  const previews = [...folderEl.querySelectorAll('.mini img')];
  assert.ok(previews.some((img) => img.getAttribute('src') === 'data:image/png;base64,UPLOADICON'), 'stored icon painted in the folder preview');
  assert.ok(previews.some((img) => img.getAttribute('src') === 'data:image/png;base64,HINT'), 'primed favicon hint painted in the folder preview');
  gridMod.clearFaviconCache();
  container.remove();
});

test('README privacy text matches what Firefox actually contacts', () => {
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  assert.match(readme, /Firefox has no such endpoint and skips that step/, 'README says Firefox skips the favicon cache step');
  assert.equal(/then the browser's favicon service/.test(readme), false, 'the old unconditional favicon service wording is gone');
});

test('internal notes and tool directories are ignored by git', async () => {
  const { execFileSync } = await import('node:child_process');
  const ignore = readFileSync(new URL('../.gitignore', import.meta.url), 'utf8');
  for (const entry of [
    '.local-notes/',
    'reports/',
    'AUDIT*.md',
    'REVIEW*.md',
    'REAUDIT*.md',
    '*.code-workspace',
    '*-mlai-code-session.json',
    '.kiro/',
    '.mlai/',
    '.antigravity/',
    '.agents/',
    '.cursor/',
    '.codex/',
    '.claude/',
    '.gemini/',
    '.aider/',
    '.continue/',
    '.windsurf/',
    '.trae/',
  ]) {
    assert.ok(ignore.split(/\r?\n/).includes(entry), `.gitignore includes ${entry}`);
  }
  const tracked = execFileSync('git', ['ls-files'], { encoding: 'utf8' }).split(/\r?\n/).filter(Boolean);
  const leaked = tracked.filter((f) =>
    f.startsWith('reports/') ||
    f.startsWith('.local-notes/') ||
    /^(AUDIT|REVIEW|REAUDIT).+\.md$/i.test(f) ||
    f.endsWith('.code-workspace') ||
    f.endsWith('-mlai-code-session.json'),
  );
  assert.deepEqual(leaked, [], 'zero internal reports or session dumps are tracked in git');
});

test('restoring a backup while saves are paused succeeds and saves resume', async () => {
  bindAppGlobals();
  const domDoc = dom.window.document;
  const { boot } = await import('../.test-build/app.js');
  const { createDefaultDoc } = await import('../.test-build/data/defaults.js');
  const { SNAPSHOT_KEY } = await import('../.test-build/data/snapshot.js');
  const { exportDoc } = await import('../.test-build/data/backup.js');
  const local = globalThis.chrome.storage.local;
  const origGet = local.get;
  for (const k of Object.keys(store)) delete store[k];
  dom.window.localStorage.clear();
  dom.window.localStorage.setItem(SNAPSHOT_KEY, JSON.stringify({
    appVersion: '__APP_VERSION__',
    schemaVersion: 2,
    savedAt: 1,
    doc: createDefaultDoc(),
    iconHints: {},
  }));
  local.get = async (key) => {
    if (key === 'doc.v1') throw new Error('storage read failed');
    return origGet(key);
  };
  try {
    await boot();
    const banner = await waitFor(() => domDoc.querySelector('.load-failed'), 2000, 'paused banner');
    assert.match(banner.textContent, /Could not read your saved page/);
    assert.equal(store['doc.v1'], undefined, 'nothing overwrote the unreadable document');
    domDoc.querySelector('.topbar [aria-label="Settings"]').click();
    const settings = await waitFor(() => domDoc.querySelector('.dialog.wide'), 2000, 'settings dialog');
    const restored = createDefaultDoc();
    restored.dials.push({ ...restored.dials[0], id: 'd-restored', title: 'Restored', url: 'https://restored.example/' });
    const backing = await exportDoc(restored);
    assert.equal(typeof backing, 'string');
    assert.ok(backing.length > 0);
    const input = settings.querySelector('input[aria-label="Restore backup file"]')
      ?? domDoc.querySelector('input[aria-label="Restore backup file"]');
    assert.ok(input, 'restore file input present');
    Object.defineProperty(input, 'files', { configurable: true, value: [{ size: backing.length, text: async () => backing }] });
    input.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    const replace = await waitFor(
      () => [...domDoc.querySelectorAll('.dialog button')].find((b) => b.isConnected && b.textContent === 'Replace'),
      2000,
      'replace confirmation',
    );
    replace.click();
    await waitFor(() => (store['doc.v1']?.dials ?? []).some((d) => d.id === 'd-restored'), 2000, 'restored document saved while paused');
    assert.equal(domDoc.querySelector('.load-failed'), null, 'the paused banner is gone once saves resume');
    assert.ok(domDoc.querySelector('.toast')?.textContent.includes('Backup restored'), 'the restore is confirmed');
  } finally {
    local.get = origGet;
  }
});

test('folder overlay traps context menu keyboard focus and header Delete opens confirmation dialog', async () => {
  bindAppGlobals();
  const domDoc = dom.window.document;
  const { openFolderOverlay } = await import('../.test-build/app.js');
  const { createDefaultDoc } = await import('../.test-build/data/defaults.js');
  const { boot } = await import('../.test-build/app.js');

  for (const k of Object.keys(store)) delete store[k];
  const docWithFolder = createDefaultDoc();
  docWithFolder.folders = [{ id: 'f-kb', title: 'KB Folder', position: 0, createdAt: 1, updatedAt: 1 }];
  docWithFolder.dials = [
    { id: 'd-kb1', title: 'Inside One', url: 'https://inside1.example/', folderId: 'f-kb', position: 0, iconType: 'letter', color: '#4F8DF7', createdAt: 1, updatedAt: 1 },
  ];
  store['doc.v1'] = docWithFolder;
  await boot();

  const folderTile = await waitFor(() => domDoc.querySelector('[data-folder-id="f-kb"]'), 2000, 'folder tile');
  folderTile.click();
  const overlay = await waitFor(() => domDoc.querySelector('.folder-panel'), 2000, 'folder overlay');
  const innerDial = overlay.querySelector('[data-dial-id="d-kb1"]');
  assert.ok(innerDial, 'dial inside folder overlay');
  innerDial.focus();

  // Open context menu via Shift+F10 and trap Tab / Shift+Tab inside it.
  innerDial.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true, cancelable: true }));
  const menu = await waitFor(() => domDoc.querySelector('.ctx-menu'), 2000, 'ctx-menu opened via Shift+F10');
  const menuBtns = [...menu.querySelectorAll('button:not([disabled])')];
  assert.ok(menuBtns.length >= 2, 'context menu has multiple actions');
  assert.equal(domDoc.activeElement, menuBtns[0], 'focus enters first menu button');

  menuBtns[menuBtns.length - 1].focus();
  domDoc.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
  assert.equal(domDoc.activeElement, menuBtns[0], 'Tab wraps from last to first inside ctx-menu');

  domDoc.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }));
  assert.equal(domDoc.activeElement, menuBtns[menuBtns.length - 1], 'Shift+Tab wraps from first to last inside ctx-menu');

  // Escape closes only the context menu, keeping the folder overlay open and returning focus to the dial.
  domDoc.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  assert.equal(domDoc.querySelector('.ctx-menu'), null, 'ctx-menu closed on Escape');
  assert.ok(domDoc.querySelector('.folder-panel'), 'folder overlay remains open');
  assert.equal(domDoc.activeElement, innerDial, 'focus returned to opener dial');

  // Header Delete button opens confirmation dialog with Keep dials / Delete dials too choices.
  const delBtn = [...overlay.querySelectorAll('button')].find((b) => b.textContent === 'Delete');
  assert.ok(delBtn, 'folder header Delete button');
  delBtn.click();
  const dlg = await waitFor(() => domDoc.querySelector('.dialog[aria-label=\'Delete "KB Folder"?\']'), 2000, 'Delete folder confirm dialog');
  const labels = [...dlg.querySelectorAll('button')].map((b) => b.textContent);
  assert.ok(labels.includes('Move dials out'), 'Move dials out option present');
  assert.ok(labels.includes('Delete dials too'), 'Delete dials too option present');
  pressKey('Escape');
  await waitFor(() => !domDoc.querySelector('.dialog[aria-label=\'Delete "KB Folder"?\']'), 2000, 'confirm dialog closed');
  pressKey('Escape');
  await waitFor(() => !domDoc.querySelector('.folder-panel'), 2000, 'folder overlay closed');
  void openFolderOverlay;
});

test('outside click on .scrim closes only .color-popover, and 4/8-digit hex parses cleanly', async () => {
  bindAppGlobals();
  const domDoc = dom.window.document;
  const { boot } = await import('../.test-build/app.js');
  const { parseHex, createColorPickerControl } = await import('../.test-build/ui/color-picker.js');

  assert.deepEqual(parseHex('#ff5500ff'), { r: 255, g: 85, b: 0 });
  assert.deepEqual(parseHex('#f50f'), { r: 255, g: 85, b: 0 });

  for (const k of Object.keys(store)) delete store[k];
  dom.window.localStorage.clear();
  await boot();
  const settings = await openSettingsDialog();
  const bgSwatch = settings.querySelector('button[aria-label="Solid background colour"]');
  bgSwatch.click();
  await waitFor(() => domDoc.querySelector('.color-popover'), 1000, 'color popover opens');

  const scrim = domDoc.querySelector('.scrim');
  assert.ok(scrim, 'settings scrim exists');
  scrim.dispatchEvent(new dom.window.MouseEvent('mousedown', { bubbles: true, cancelable: true }));
  // Realistic human hold between pointer/mouse press and release + click.
  await new Promise((r) => setTimeout(r, 25));
  scrim.dispatchEvent(new dom.window.MouseEvent('mouseup', { bubbles: true, cancelable: true }));
  scrim.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));

  assert.equal(domDoc.querySelector('.color-popover'), null, 'color popover closed on scrim click');
  assert.ok(domDoc.querySelector('.dialog[aria-label="Settings"]'), 'Settings dialog stayed open on scrim click');
  pressKey('Escape');

  const host = domDoc.createElement('div');
  domDoc.body.append(host);
  const ctrl = createColorPickerControl({
    label: 'Test eight digit',
    initialColor: '#ff5500ff',
    onPreview: () => undefined,
    onCommit: () => undefined,
    onRevert: () => undefined,
  });
  host.append(ctrl);
  ctrl.querySelector('button').click();
  const pop = await waitFor(() => domDoc.querySelector('.color-popover'), 1000, 'eight digit popover');
  assert.equal(pop.querySelector('[data-role="color-hex"]').value, '#ff5500');
  pop.querySelector('[data-role="color-cancel"]').click();
  host.remove();
});

test('openUrl swallows rejected tabs.create promises and downloadText does not keep Node alive', async () => {
  // Bind globals locally so this test passes standalone under --test-name-pattern.
  bindAppGlobals();
  const { openUrl } = await import('../.test-build/platform/index.js');
  const prevTabs = globalThis.chrome?.tabs;
  let unhandled = 0;
  const onUnhandled = () => { unhandled += 1; };
  process.on('unhandledRejection', onUnhandled);
  try {
    if (globalThis.chrome) {
      globalThis.chrome.tabs = { create: () => Promise.reject(new Error('Illegal URL')) };
    }
    openUrl('about:config');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(unhandled, 0, 'openUrl must catch rejected tabs.create');
  } finally {
    process.off('unhandledRejection', onUnhandled);
    if (globalThis.chrome) globalThis.chrome.tabs = prevTabs;
  }

  const { spawnSync } = await import('node:child_process');
  const start = Date.now();
  const res = spawnSync(process.execPath, [
    '--input-type=module',
    '-e',
    `
    import { JSDOM } from 'jsdom';
    const d = new JSDOM('<!doctype html><html><body></body></html>');
    globalThis.window = d.window;
    globalThis.document = d.window.document;
    globalThis.Blob = d.window.Blob;
    globalThis.URL.createObjectURL = () => 'blob:test';
    globalThis.URL.revokeObjectURL = () => {};
    d.window.HTMLAnchorElement.prototype.click = () => {};
    const { downloadText } = await import('./.test-build/platform/index.js');
    downloadText('a.json', '{}');
    `,
  ], { timeout: 5000 });
  const elapsed = Date.now() - start;
  assert.equal(res.status, 0, `downloadText child exited cleanly: ${res.stderr?.toString()}`);
  assert.ok(elapsed < 4000, `downloadText timer must be unref'd (exited in ${elapsed}ms)`);
});

test('early mutation before afterPaint completes still triggers auto-sync once coordinator warms', async () => {
  bindAppGlobals();
  const domDoc = dom.window.document;
  const { createDefaultDoc } = await import('../.test-build/data/defaults.js');
  const { createEmptySyncState } = await import('../.test-build/sync/types.js');
  const { deriveMasterKey } = await import('../.test-build/sync/crypto.js');
  const { SYNC_KEY_STORAGE_KEY, SYNC_STATE_KEY } = await import('../.test-build/sync/state.js');
  const { WEBDAV_CONFIG_KEY } = await import('../.test-build/sync/webdav.js');

  const key = await deriveMasterKey('early-mutation-passphrase!');
  for (const k of Object.keys(store)) delete store[k];
  dom.window.localStorage.clear();
  store['doc.v1'] = createDefaultDoc();
  store[SYNC_STATE_KEY] = {
    ...createEmptySyncState(),
    webdavEnabled: true,
    primaryRoute: 'webdav',
    rememberKey: true,
    lastVaultSalt: key.vaultSalt,
    lastKdfIterations: key.iterations,
  };
  store[SYNC_KEY_STORAGE_KEY] = key;
  store[WEBDAV_CONFIG_KEY] = {
    url: 'https://dav.example.com/free-new-tab-sync.json',
    username: 'user',
    appPassword: 'app-password',
  };

  let putCalls = 0;
  const prevFetch = globalThis.fetch;
  const prevRic = globalThis.requestIdleCallback;
  const prevWinRic = dom.window.requestIdleCallback;
  const prevPerm = uiChrome.permissions.contains;
  const delayedRic = (cb) => {
    const t = setTimeout(() => cb({ didTimeout: false, timeRemaining: () => 50 }), 150);
    t.unref?.();
    return t;
  };
  globalThis.requestIdleCallback = delayedRic;
  dom.window.requestIdleCallback = delayedRic;
  uiChrome.permissions.contains = async () => true;
  globalThis.fetch = async (_url, init = {}) => {
    const m = (init.method ?? 'GET').toUpperCase();
    if (m === 'GET') return new Response('', { status: 404 });
    if (m === 'PUT') {
      putCalls += 1;
      return new Response('', { status: 201, headers: { ETag: '"e1"' } });
    }
    return new Response('', { status: 200 });
  };

  try {
    // Load a fresh module instance so syncCoordinator starts strictly null.
    const freshApp = await import(`../.test-build/app.js?fresh=${Date.now()}`);
    await freshApp.boot();
    await new Promise((r) => setTimeout(r, 20));
    const toggle = domDoc.querySelector('[data-role="focus-toggle"]');
    assert.ok(toggle, 'focus toggle rendered');
    toggle.click();
    await waitFor(() => putCalls >= 1, 4500, 'early mutation triggers outbound WebDAV PUT');
    assert.equal(putCalls, 1, 'exactly one outbound WebDAV PUT fired');
  } finally {
    globalThis.fetch = prevFetch;
    globalThis.requestIdleCallback = prevRic;
    dom.window.requestIdleCallback = prevWinRic;
    uiChrome.permissions.contains = prevPerm;
    for (const k of Object.keys(store)) delete store[k];
  }
});

test('built Chromium and Firefox manifests wire background scripts and module imports consistently', async () => {
  const { existsSync } = await import('node:fs');
  const { dirname, join, resolve } = await import('node:path');
  const { Script } = await import('node:vm');
  const { fileURLToPath } = await import('node:url');

  const root = fileURLToPath(new URL('..', import.meta.url));
  const esSyntaxRe = /(^|\n)\s*(import\s+[\s\S]*?from\s+['"]|import\s+['"]|export\s+(default|const|let|var|function|class|\{|\*))/;

  for (const browser of ['chromium', 'firefox']) {
    const dir = join(root, 'dist', browser);
    const manifestPath = join(dir, 'manifest.json');
    assert.equal(existsSync(manifestPath), true, `${browser} manifest exists in dist`);
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    const bgFiles = browser === 'chromium'
      ? [manifest.background?.service_worker].filter(Boolean)
      : (manifest.background?.scripts ?? []);
    assert.ok(bgFiles.length > 0, `${browser} manifest declares background script`);

    for (const rel of bgFiles) {
      const full = join(dir, rel);
      assert.equal(existsSync(full), true, `${browser} background file exists: ${rel}`);
      const code = readFileSync(full, 'utf8');
      assert.ok(code.trim().length > 0, `${browser} background file non-empty: ${rel}`);
      if (esSyntaxRe.test(code)) {
        assert.equal(
          manifest.background?.type,
          'module',
          `${browser} background script ${rel} uses ES module syntax, so manifest.background.type must be 'module'`,
        );
      } else {
        // Must parse cleanly as a classic script when type is not 'module'.
        assert.doesNotThrow(() => new Script(code, { filename: full }), `${browser} classic background parses cleanly`);
      }
    }

    // Verify newtab.html entry module and every relative ES import resolve inside dist/<browser>.
    const html = readFileSync(join(dir, 'newtab.html'), 'utf8');
    const entryMatch = html.match(/<script[^>]*type="module"[^>]*src="([^"]+)"/i);
    assert.ok(entryMatch, `${browser} newtab.html declares module entry script`);
    const visited = new Set();
    const queue = [resolve(dir, entryMatch[1].replace(/^\.\//, ''))];
    while (queue.length > 0) {
      const file = queue.pop();
      if (visited.has(file)) continue;
      visited.add(file);
      assert.equal(existsSync(file), true, `${browser} imported module exists: ${file}`);
      const src = readFileSync(file, 'utf8');
      for (const m of src.matchAll(/(?:from\s+|import\s*\(\s*)['"](\.{1,2}\/[^'"]+)['"]/g)) {
        queue.push(resolve(dirname(file), m[1]));
      }
    }
  }

  // Firefox strict_min_version must match declared MV3 keys (optional_host_permissions 128+, data_collection_permissions 140+).
  const ffManifest = JSON.parse(readFileSync(join(root, 'dist', 'firefox', 'manifest.json'), 'utf8'));
  const minVer = ffManifest.browser_specific_settings?.gecko?.strict_min_version ?? '0';
  const major = Number.parseInt(minVer, 10);
  assert.ok(major >= 140, `Firefox strict_min_version (${minVer}) must be >= 140.0 for data_collection_permissions and optional_host_permissions`);
});

test('Escape closes only one overlay layer at a time across engine menu, folder overlay, context menu, and rail panel', async () => {
  bindAppGlobals();
  const { createSearch } = await import('../.test-build/ui/search.js');
  const { createRail } = await import('../.test-build/ui/panels.js');
  const { createDefaultDoc } = await import('../.test-build/data/defaults.js');
  const { openDialog } = await import('../.test-build/ui/dom.js');

  const doc = dom.window.document;
  doc.body.replaceChildren();
  const panelHost = doc.createElement('div');
  const pageDoc = createDefaultDoc(false);
  pageDoc.settings.sidebarMode = 'always';
  doc.body.append(panelHost);
  const search = createSearch(() => pageDoc.settings, () => {});
  doc.body.append(search.element);
  const rail = createRail({ getDoc: () => pageDoc, mutate: async () => {} }, panelHost, () => {});
  doc.body.append(rail.element);

  // Open rail panel, then open engine menu: single Escape closes only engine menu.
  rail.open('todos');
  search.element.querySelector('.engine-btn').click();
  assert.equal(doc.querySelector('.engine-menu:not([hidden])') !== null, true, 'engine menu opened');
  pressKey('Escape');
  assert.equal(doc.querySelector('.engine-menu:not([hidden])'), null, 'engine menu closed on first Escape');
  assert.equal(rail.current(), 'todos', 'rail panel stays open on first Escape');

  // Open real folder overlay markup above rail panel: single Escape must leave rail panel open.
  const folderOverlay = doc.createElement('div');
  folderOverlay.className = 'folder-panel';
  folderOverlay.setAttribute('role', 'dialog');
  folderOverlay.setAttribute('aria-modal', 'true');
  const folderSheet = doc.createElement('div');
  folderSheet.className = 'folder-sheet';
  folderOverlay.append(folderSheet);
  const onFolderKey = (e) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      doc.removeEventListener('keydown', onFolderKey);
      folderOverlay.remove();
    }
  };
  doc.addEventListener('keydown', onFolderKey);
  doc.body.append(folderOverlay);
  pressKey('Escape');
  assert.equal(doc.querySelector('.folder-panel'), null, 'folder overlay closed on first Escape');
  assert.equal(rail.current(), 'todos', 'rail panel stays open while folder overlay owns Escape');
  pressKey('Escape');
  assert.equal(rail.current(), null, 'second Escape closes rail panel');

  // Context menu open underneath a dialog: single Escape closes dialog, not context menu.
  const ctxMenu = doc.createElement('div');
  ctxMenu.className = 'ctx-menu';
  ctxMenu.dataset.gridCtx = '1';
  doc.body.append(ctxMenu);
  const dlg = openDialog({ title: 'Modal over menu', body: doc.createElement('div') });
  pressKey('Escape');
  assert.equal(doc.body.contains(dlg.root), false, 'top dialog closes on Escape even if a background context menu exists');
  assert.equal(doc.body.contains(ctxMenu), true, 'background context menu stays untouched while dialog closes');
  ctxMenu.remove();
  await new Promise((r) => setTimeout(r, 30));
});

test('async panel renders never overwrite a newly selected panel and inline notes flush on close and keep autosave after failed delete', async () => {
  bindAppGlobals();
  const { createDefaultDoc } = await import('../.test-build/data/defaults.js');
  const { renderBookmarksPanel } = await import('../.test-build/ui/panels/bookmarks.js');
  const { renderAppsPanel } = await import('../.test-build/ui/panels/apps.js');
  const { renderNotesPanel } = await import('../.test-build/ui/panels/notes.js');

  const doc = dom.window.document;
  const body = doc.createElement('div');
  doc.body.append(body);

  // Stale async bookmarks/apps panels must not replace body once inactive.
  let resolveBm;
  let resolveApps;
  const prevBm = uiChrome.bookmarks;
  const prevMgmt = uiChrome.management;
  uiChrome.bookmarks = { getTree: () => new Promise((r) => { resolveBm = r; }) };
  uiChrome.management = { getAll: () => new Promise((r) => { resolveApps = r; }) };
  try {
    let active = true;
    const p1 = renderBookmarksPanel({ getDoc: () => createDefaultDoc(false), mutate: async () => {}, body, rerender: () => {}, isActive: () => active });
    const p2 = renderAppsPanel({ getDoc: () => createDefaultDoc(false), mutate: async () => {}, body, rerender: () => {}, isActive: () => active });
    active = false;
    body.textContent = 'Todos content';
    resolveBm([{ id: '0', children: [] }]);
    resolveApps([{ id: 'x', type: 'extension', name: 'Ext', enabled: true }]);
    await Promise.all([p1, p2]);
    assert.equal(body.textContent, 'Todos content', 'inactive async panels must not overwrite current panel');
  } finally {
    uiChrome.bookmarks = prevBm;
    uiChrome.management = prevMgmt;
  }

  // Inline note flushes pending debounced edit on cleanup and keeps autosave after a failed delete.
  const pageDoc = createDefaultDoc(false);
  pageDoc.notes = [{ id: 'n1', title: 'Initial', body: 'Hello', updatedAt: 1000 }];
  let cleanup = null;
  let failDelete = true;
  renderNotesPanel({
    getDoc: () => pageDoc,
    mutate: async (fn) => {
      const clone = structuredClone(pageDoc);
      fn(clone);
      if (failDelete && clone.notes.length < pageDoc.notes.length) {
        throw new Error('delete failed');
      }
      pageDoc.notes = clone.notes;
    },
    body,
    rerender: () => {},
    onCleanup: (fn) => { cleanup = fn; },
  });
  body.querySelector('.list-row-btn').click();
  const area = body.querySelector('.note-inline-area');
  area.value = 'Unsaved edit';
  area.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  cleanup?.();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(pageDoc.notes[0].body, 'Unsaved edit', 'closing inline note within debounce window flushes edits');

  // Reopen note, trigger failing delete, then verify autosave still works.
  renderNotesPanel({
    getDoc: () => pageDoc,
    mutate: async (fn) => {
      const clone = structuredClone(pageDoc);
      fn(clone);
      if (failDelete && clone.notes.length < pageDoc.notes.length) {
        throw new Error('delete failed');
      }
      pageDoc.notes = clone.notes;
    },
    body,
    rerender: () => {},
    onCleanup: (fn) => { cleanup = fn; },
  });
  body.querySelector('.list-row-btn').click();
  const delBtn = [...body.querySelectorAll('button')].find((b) => b.textContent === 'Delete note');
  delBtn.click();
  await new Promise((r) => setTimeout(r, 30));
  const area2 = body.querySelector('.note-inline-area');
  area2.value = 'Saved after failed delete';
  area2.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(pageDoc.notes[0].body, 'Saved after failed delete', 'failed delete must not permanently disable autosave');
  body.remove();
});

test('mobile CSS prevents summon overlap on open auto rail and wraps folder sheet header actions', () => {
  assert.match(css, /\.rail\.open\s*~\s*\.rail-summon|\.rail-summon\.is-obscured|\.rail\.open\s*\+\s*\.rail-summon/, 'mobile auto rail hides or offsets summon button when rail is open');
  assert.match(css, /\.folder-head\s*\{[^}]*flex-wrap\s*:\s*wrap/, 'folder sheet header wraps cleanly on narrow viewports');
});

test('To-dos Hide/Show completed toggle retains keyboard focus on the toggle button', async () => {
  bindAppGlobals();
  const { createRail } = await import('../.test-build/ui/panels.js');
  const { createDefaultDoc } = await import('../.test-build/data/defaults.js');
  const { addTodo } = await import('../.test-build/data/ops.js');

  const doc = dom.window.document;
  doc.body.replaceChildren();
  const panelHost = doc.createElement('div');
  const pageDoc = createDefaultDoc(false);
  pageDoc.settings.sidebarMode = 'always';
  const doneTodo = addTodo(pageDoc, 'Ship update');
  doneTodo.done = true;
  doc.body.append(panelHost);

  let rail;
  rail = createRail({
    getDoc: () => pageDoc,
    mutate: async (fn) => {
      fn(pageDoc);
      rail.refresh();
    },
  }, panelHost, () => {});
  doc.body.append(rail.element);
  rail.open('todos');
  await new Promise((r) => setTimeout(r, 20));

  const toggle = panelHost.querySelector('.todo-completed-toggle');
  assert.ok(toggle, 'completed toggle button rendered');
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  toggle.focus();
  toggle.click();
  await new Promise((r) => setTimeout(r, 30));

  assert.equal(doc.activeElement?.classList?.contains('todo-completed-toggle'), true, 'focus stays on completed toggle after label flips to Show');
  assert.equal(doc.activeElement?.getAttribute('aria-expanded'), 'false');
});

test('clicking New note keeps the inline editor mounted and saves typed edits', async () => {
  bindAppGlobals();
  const { createRail } = await import('../.test-build/ui/panels.js');
  const { createDefaultDoc } = await import('../.test-build/data/defaults.js');

  const doc = dom.window.document;
  doc.body.replaceChildren();
  const panelHost = doc.createElement('div');
  const pageDoc = createDefaultDoc(false);
  pageDoc.settings.sidebarMode = 'always';
  doc.body.append(panelHost);

  let rail;
  rail = createRail({
    getDoc: () => pageDoc,
    mutate: async (fn) => {
      fn(pageDoc);
      rail.refresh();
    },
  }, panelHost, () => {});
  doc.body.append(rail.element);
  rail.open('notes');
  await new Promise((r) => setTimeout(r, 30));

  const newBtn = [...panelHost.querySelectorAll('button')].find((b) => b.textContent === 'New note');
  assert.ok(newBtn, 'New note button rendered');
  newBtn.focus();
  newBtn.click();
  await new Promise((r) => setTimeout(r, 50));

  const area = panelHost.querySelector('.note-inline .note-inline-area');
  assert.ok(area, 'inline note editor stays mounted after New note triggers rail.refresh');
  area.value = 'Saved right after New note';
  area.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(pageDoc.notes[0]?.body, 'Saved right after New note', 'autosave persists typed edits in newly created note');
  rail.close();
});

test('deleting a to-do ending with backslash throws no unhandled SyntaxError, and checkbox/date edits retain panel focus', async () => {
  bindAppGlobals();
  const { createRail } = await import('../.test-build/ui/panels.js');
  const { createDefaultDoc } = await import('../.test-build/data/defaults.js');
  const { addTodo } = await import('../.test-build/data/ops.js');

  const rejections = [];
  const onRej = (err) => rejections.push(String(err?.message || err));
  process.on('unhandledRejection', onRej);
  const doc = dom.window.document;
  const panelHost = doc.createElement('div');
  let rail = null;
  try {
    const pageDoc = createDefaultDoc(false);
    pageDoc.settings.sidebarMode = 'always';
    addTodo(pageDoc, 'Keep focus on toggle');
    addTodo(pageDoc, 'Fix C:\\');
    doc.body.append(panelHost);

    rail = createRail({
      getDoc: () => pageDoc,
      mutate: async (fn) => {
        fn(pageDoc);
        rail.refresh();
      },
    }, panelHost, () => {});
    doc.body.append(rail.element);
    rail.open('todos');
    await new Promise((r) => setTimeout(r, 30));

    // Toggle checkbox and verify focus stays inside the To-dos panel instead of dropping to BODY.
    const cbx = panelHost.querySelector('.todo-row .cbx');
    assert.ok(cbx, 'todo checkbox rendered');
    cbx.focus();
    cbx.checked = true;
    cbx.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(panelHost.contains(doc.activeElement), true, 'checkbox change keeps focus inside To-dos panel');

    // Change inline due date and verify focus stays inside the To-dos panel.
    const dateInput = panelHost.querySelector('.todo-row .todo-date-inline');
    assert.ok(dateInput, 'todo inline date input rendered');
    dateInput.focus();
    dateInput.value = '2027-02-14';
    dateInput.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(panelHost.contains(doc.activeElement), true, 'inline date edit keeps focus inside To-dos panel');

    // Delete to-do ending with backslash: must NOT throw invalid CSS selector unhandled rejection.
    const delBackslash = [...panelHost.querySelectorAll('.mini-btn')].find((b) => (b.getAttribute('aria-label') || '').includes('C:\\'));
    assert.ok(delBackslash, 'backslash to-do delete button rendered');
    delBackslash.focus();
    delBackslash.click();
    await new Promise((r) => setTimeout(r, 60));
    assert.deepEqual(rejections, [], 'deleting a to-do ending with backslash throws no unhandled rejection');
    rail.close();
  } finally {
    rail?.dispose();
    rail?.element.remove();
    panelHost.remove();
    process.off('unhandledRejection', onRej);
  }
});

test('Escape closes topmost grid context menu before lower search engine menu, and newFolder keeps focus inside folder panel', async () => {
  bindAppGlobals();
  const { boot } = await import('../.test-build/app.js');
  await boot();
  const doc = dom.window.document;

  // Open search engine menu, then open grid context menu above it: first Escape closes context menu.
  doc.querySelector('.engine-btn').click();
  assert.ok(doc.querySelector('.engine-menu:not([hidden])'), 'engine menu opened');
  const firstDial = doc.querySelector('.dial:not(.dial-folder):not(.dial-add)');
  assert.ok(firstDial, 'dial rendered');
  firstDial.dispatchEvent(new dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 120, clientY: 120 }));
  assert.ok(doc.querySelector('.ctx-menu[data-grid-ctx="1"]'), 'grid context menu opened');
  pressKey('Escape');
  assert.equal(doc.querySelector('.ctx-menu[data-grid-ctx="1"]'), null, 'first Escape closes topmost grid context menu');

  // Create a new folder via grid context menu -> Create -> focus must land inside .folder-panel and Tab must stay inside.
  doc.getElementById('grid').dispatchEvent(new dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
  const newFolderItem = [...doc.querySelectorAll('.ctx-menu button')].find((b) => /New folder/i.test(b.textContent || ''));
  assert.ok(newFolderItem, 'New folder menu item present');
  newFolderItem.click();
  const nameInput = doc.querySelector('.dialog input[aria-label="Folder name"]');
  assert.ok(nameInput, 'folder name input opened');
  nameInput.value = 'Focus Folder';
  const createBtn = [...doc.querySelectorAll('.dialog-actions button')].find((b) => b.textContent === 'Create');
  createBtn.click();
  await waitFor(() => Boolean(doc.querySelector('.folder-panel')), 2000, 'folder overlay opened after Create');
  await new Promise((r) => setTimeout(r, 20));
  const overlay = doc.querySelector('.folder-panel');
  assert.equal(overlay.contains(doc.activeElement), true, 'focus lands inside newly opened folder overlay after Create dialog closes');

  // Even if focus moves to document.body, Tab must be pulled back inside .folder-panel.
  doc.body.focus();
  const tabEvt = new dom.window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
  doc.dispatchEvent(tabEvt);
  assert.equal(overlay.contains(doc.activeElement), true, 'Tab from outside is recaptured inside folder overlay');
  pressKey('Escape');
});

test('boot retry clears hideTimer, removes stale onboarding bar when completed, and outside-tap dismisses auto-hide rail', async () => {
  bindAppGlobals();
  const { createRail } = await import('../.test-build/ui/panels.js');
  const { createDefaultDoc } = await import('../.test-build/data/defaults.js');
  const { isLightWallpaper } = await import('../.test-build/ui/wallpaper.js');

  // Verify rail.dispose() cancels pending auto-hide timers even before DOM detachment.
  const origSet = globalThis.setTimeout;
  const origClear = globalThis.clearTimeout;
  const active500 = new Set();
  globalThis.setTimeout = (fn, ms, ...args) => {
    const id = origSet(() => { active500.delete(id); fn(...args); }, ms);
    if (ms === 500) active500.add(id);
    return id;
  };
  globalThis.clearTimeout = (id) => { active500.delete(id); return origClear(id); };
  const doc = dom.window.document;
  const host = doc.createElement('div');
  const outsideEl = doc.createElement('div');
  let rail = null;
  try {
    doc.body.append(host);
    const pageDoc = createDefaultDoc(false);
    pageDoc.settings.sidebarMode = 'auto';
    rail = createRail({ getDoc: () => pageDoc, mutate: async () => {} }, host, () => {});
    doc.body.append(rail.element);

    // Outside tap dismisses raised auto-hide rail when no panel is open.
    const summon = host.querySelector('.rail-summon');
    summon.click();
    assert.equal(rail.element.classList.contains('open'), true, 'summon raises auto-hide rail');
    doc.body.append(outsideEl);
    outsideEl.dispatchEvent(new dom.window.Event('pointerdown', { bubbles: true }));
    assert.equal(rail.element.classList.contains('open'), false, 'tapping outside dismisses raised auto-hide rail');

    rail.open('todos');
    await new Promise((r) => origSet(r, 30));
    assert.equal(typeof rail.dispose, 'function', 'rail exposes dispose() for boot teardown');
    rail.dispose();
    rail.element.remove();
    host.remove();
    outsideEl.remove();
    assert.equal(active500.size, 0, 'rail.dispose() leaves zero pending 500ms hideTimers');
  } finally {
    rail?.dispose();
    rail?.element.remove();
    host.remove();
    outsideEl.remove();
    globalThis.setTimeout = origSet;
    globalThis.clearTimeout = origClear;
  }

  // Uploaded bright image wallpaper is detected as light via avgColor.
  const brightImageWp = { ...createDefaultDoc(false).settings.wallpaper, mode: 'image', avgColor: '#f0eee9' };
  const darkImageWp = { ...createDefaultDoc(false).settings.wallpaper, mode: 'image', avgColor: '#182028' };
  assert.equal(isLightWallpaper(brightImageWp), true, 'bright uploaded image wallpaper reports light tone from avgColor');
  assert.equal(isLightWallpaper(darkImageWp), false, 'dark uploaded image wallpaper reports dark tone from avgColor');

  // Verify dark-on-light-wallpaper contrast rules, settings recordTombstone, bootGeneration guard, onboarding removal, and Open-Meteo docs wording.
  assert.match(css, /body\[data-wallpaper-tone="light"\]\s*\.rail-summon:not\(\.is-obscured\):not\(:hover\):not\(:focus-visible\)\s*\{[^}]*opacity\s*:\s*0\.9/, 'dark-on-light-wallpaper rail-summon raises opacity when not obscured');
  assert.match(css, /body\[data-wallpaper-tone="light"\]\s*\.dial-folder\s+\.dial-tile/, 'dark-on-light-wallpaper folder tile has dark backing scrim');
  assert.match(css, /body\[data-wallpaper-tone="light"\]\s*\.empty-state/, 'dark-on-light-wallpaper empty state has dark backing scrim');

  const settingsSrc = readFileSync(new URL('../src/ui/settings.ts', import.meta.url), 'utf8');
  assert.match(settingsSrc, /recordTombstone\(d,\s*'customEngine'/, 'settings custom engine deletion uses recordTombstone');
  const appSrc = readFileSync(new URL('../src/app.ts', import.meta.url), 'utf8');
  assert.match(appSrc, /bootGeneration/, 'boot guards afterPaint with bootGeneration');
  assert.match(appSrc, /onboardingCompleted[\s\S]{0,120}\.onboarding-card/, 'rerender removes onboarding card when onboardingCompleted becomes true');
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const listing = readFileSync(new URL('../STORE-LISTING.md', import.meta.url), 'utf8');
  assert.match(readme, /search for or add a city/i, 'README Open-Meteo wording matches PRIVACY.md');
  assert.match(listing, /search for or add a city/i, 'STORE-LISTING Open-Meteo wording matches PRIVACY.md');
});

test('visual polish rules suppress hidden rail shadow, group page dots in one pill, soften quiet-dusk horizon, wrap todo actions, and mount onboarding before first paint', () => {
  assert.match(
    css,
    /body\[data-sidebar="auto"\]\s*\.rail:not\(\.open\)\s*\{[^}]*box-shadow\s*:\s*none/,
    'closed auto-hide rail clears its box-shadow so nothing bleeds across light wallpaper',
  );
  assert.doesNotMatch(
    css,
    /body\[data-wallpaper-tone="light"\]\s*\.page-dots\s+button\s*\{[^}]*background\s*:/,
    'individual 28px page-dot buttons must not draw dark circular discs',
  );
  assert.match(
    css,
    /body\[data-wallpaper-tone="light"\]\s*\.page-dots\s*\{[^}]*border-radius\s*:\s*999px[^}]*background\s*:/,
    'page-dots renders as a single subtle pill on light wallpaper',
  );
  assert.match(
    css,
    /\.todo-row\s*\{[^}]*flex-wrap\s*:\s*wrap/,
    'todo rows wrap actions below the task text so narrow drawers avoid mid-word truncation',
  );
  assert.match(
    css,
    /\.todo-actions\s*\{[^}]*flex\s*:\s*1\s+0\s+100%/,
    'todo actions sit on a clean sub-row below the text input',
  );
  const svg = readFileSync(new URL('../assets/wallpapers/quiet-dusk.svg', import.meta.url), 'utf8');
  assert.match(svg, /<mask\b/, 'quiet-dusk horizon glow uses a vertical fade mask');
  assert.doesNotMatch(svg, /<line\b[^>]*stroke="#8ad4df"/, 'quiet-dusk avoids a hard un-faded full-width stroke line');

  const appSrc = readFileSync(new URL('../src/app.ts', import.meta.url), 'utf8');
  assert.match(
    appSrc,
    /pendingOnboarding/,
    'fresh-install onboarding loads before authoritative first paint so the grid does not jump down afterward',
  );
  const weatherSrc = readFileSync(new URL('../src/ui/weather.ts', import.meta.url), 'utf8');
  assert.match(weatherSrc, /recordTombstone\(/, 'weather city removal routes through recordTombstone');
  assert.doesNotMatch(weatherSrc, /d\.tombstones\.push\(/, 'weather city removal must not push tombstones directly');
  const panelsSrc = readFileSync(new URL('../src/ui/panels.ts', import.meta.url), 'utf8');
  assert.match(
    panelsSrc,
    /if\s*\(\s*!rail\.isConnected\s*\|\|\s*mode\s*!==\s*'auto'\s*\)\s*clearHide\(\)/,
    'rail.close clears hideTimer when detached or not in auto mode',
  );
});

test('source and test files contain no residual audit or group identifiers', async () => {
  const { readdirSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const root = fileURLToPath(new URL('..', import.meta.url));
  const tokens = [
    'C' + '13:',
    'n' + '5-',
    'f' + '12-',
    'f' + '23-',
    'm' + '4-',
    'k' + '3-',
    'm' + '2-',
    'm' + '5-',
    'group' + '-a-',
    'group' + '-b-',
    'group' + '-c-',
  ];
  const pattern = new RegExp(`\\b(${tokens.join('|')})`);
  const offenders = [];
  for (const dir of ['src', 'tests']) {
    const stack = [join(root, dir)];
    while (stack.length > 0) {
      const cur = stack.pop();
      for (const entry of readdirSync(cur, { withFileTypes: true })) {
        const full = join(cur, entry.name);
        if (entry.isDirectory()) stack.push(full);
        else if (/\.(ts|mjs|js|css|html)$/.test(entry.name)) {
          const text = readFileSync(full, 'utf8');
          if (pattern.test(text)) offenders.push(full.slice(root.length + 1).replace(/^[\\\/]/, ''));
        }
      }
    }
  }
  assert.deepEqual(offenders, [], `residual identifiers found: ${offenders.join(', ')}`);
});
});
