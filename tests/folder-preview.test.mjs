import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><html><body><div class="grid" id="grid"></div></body></html>', {
  url: 'https://newtab.test/newtab.html',
  pretendToBeVisual: true,
});

const DOM_PROPS = ['window', 'document', 'HTMLElement', 'Element', 'Node', 'Event', 'KeyboardEvent',
  'MouseEvent', 'CustomEvent', 'getComputedStyle', 'navigator', 'HTMLInputElement', 'HTMLTextAreaElement',
  'HTMLSelectElement', 'MutationObserver'];

const saved = new Map();
function setDom() {
  for (const key of DOM_PROPS) {
    if (dom.window[key] === undefined) continue;
    try {
      Object.defineProperty(globalThis, key, { value: dom.window[key], configurable: true, writable: true });
    } catch {
      /* read-only global */
    }
  }
}
function capture() {
  for (const key of DOM_PROPS) saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
}
function restore() {
  for (const [key, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else delete globalThis[key];
  }
}
async function withDom(fn) {
  capture();
  setDom();
  try {
    return await fn();
  } finally {
    restore();
  }
}

capture();
setDom();
const { createDefaultDoc } = await import('../.test-build/data/defaults.js');
const { addFolder, moveDial } = await import('../.test-build/data/ops.js');
const { renderGrid, folderPreviewSlots } = await import('../.test-build/ui/grid.js');
restore();

const ICON = (n) => `data:image/png;base64,SUNPTi${n}`;

function makeDoc(count, { iconSize = 64, withIcons = true } = {}) {
  const doc = createDefaultDoc();
  doc.dials = [];
  doc.settings.iconSize = iconSize;
  const folder = addFolder(doc, 'Home');
  for (let i = 0; i < count; i += 1) {
    doc.dials.push({
      id: `d${i}`, title: `${String.fromCharCode(65 + i)} site`, url: `https://s${i}.example/`,
      folderId: folder.id, position: count - 1 - i, // stored out of order on purpose
      iconType: withIcons ? 'upload' : 'letter', ...(withIcons ? { iconData: ICON(i) } : {}),
      color: '#4F8DF7', createdAt: 1,
    });
  }
  return { doc, folder };
}

function render(doc) {
  const grid = document.getElementById('grid');
  grid.replaceChildren();
  renderGrid(grid, {
    getDoc: () => doc, mutate: async () => {}, addDial() {}, newFolder() {}, editDial() {}, openFolder() {},
  });
  return grid;
}

const previewOf = (grid, folderId) => grid.querySelector(`[data-folder-id="${folderId}"] .dial-tile .folder-preview`);

test('folder preview: dials render as icons in folder order, filling the whole tile', () => withDom(() => {
  const { doc, folder } = makeDoc(3);
  const preview = previewOf(render(doc), folder.id);
  assert.ok(preview, 'one preview grid inside the folder tile');
  assert.equal(preview.parentElement.children.length, 1, 'the preview is the only child, so it fills the tile');
  assert.ok(preview.classList.contains('fp-2'));
  const minis = [...preview.querySelectorAll('.mini')];
  assert.equal(minis.length, 4, '2x2 slots at the default icon size');
  // position ascending: d2 (0), d1 (1), d0 (2)
  assert.deepEqual(minis.slice(0, 3).map((m) => m.querySelector('img')?.getAttribute('src')), [ICON(2), ICON(1), ICON(0)]);
  assert.ok(minis[3].classList.contains('mini-empty'), 'unused slot is a faint placeholder');
  assert.equal(preview.getAttribute('style'), null, 'layout comes from CSS classes, not inline style');
}));

test('folder preview: up to 4 or 9 icons depending on tile size', () => withDom(() => {
  assert.equal(folderPreviewSlots(64), 4);
  assert.equal(folderPreviewSlots(79), 4);
  assert.equal(folderPreviewSlots(80), 9);
  assert.equal(folderPreviewSlots(undefined), 4);
  const small = makeDoc(12, { iconSize: 64 });
  assert.equal(previewOf(render(small.doc), small.folder.id).querySelectorAll('.mini img').length, 4);
  const large = makeDoc(12, { iconSize: 88 });
  const preview = previewOf(render(large.doc), large.folder.id);
  assert.ok(preview.classList.contains('fp-3'));
  const srcs = [...preview.querySelectorAll('.mini img')].map((i) => i.getAttribute('src'));
  assert.equal(srcs.length, 9);
  assert.deepEqual(srcs, [11, 10, 9, 8, 7, 6, 5, 4, 3].map(ICON), 'first nine in folder order');
}));

test('folder preview: dials without icons fall back to letter tiles, with no image request', () => withDom(() => {
  const { doc, folder } = makeDoc(2, { withIcons: false });
  const preview = previewOf(render(doc), folder.id);
  const minis = [...preview.querySelectorAll('.mini:not(.mini-empty)')];
  assert.deepEqual(minis.map((m) => m.textContent), ['B', 'A']);
  assert.equal(preview.querySelector('img'), null, 'letter slots create no <img>');
}));

test('folder preview: a stored thumbnail is used when the full icon is absent', () => withDom(() => {
  const { doc, folder } = makeDoc(1);
  delete doc.dials[0].iconData;
  doc.dials[0].iconThumb = 'data:image/png;base64,VEhVTUI=';
  const img = previewOf(render(doc), folder.id).querySelector('.mini img');
  assert.equal(img.getAttribute('src'), 'data:image/png;base64,VEhVTUI=');
}));

test('empty folder preview spans both tile columns and centers its glyph', () => {
  const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
  assert.match(css, /\.dial-folder \.folder-preview\.is-empty\s*\{[^}]*grid-template-columns:\s*1fr/);
  assert.match(css, /\.dial-folder \.folder-preview\.is-empty\s*\{[^}]*grid-template-rows:\s*1fr/);
  assert.match(css, /\.dial-folder \.folder-preview\.is-empty\s*\{[^}]*place-items:\s*center/);
});

test('folder preview: an empty folder shows a clear empty state, not a blank tile', () => withDom(() => {
  const { doc, folder } = makeDoc(0);
  const preview = previewOf(render(doc), folder.id);
  assert.ok(preview.classList.contains('is-empty'));
  assert.equal(preview.querySelectorAll('.mini').length, 0);
  assert.ok(preview.querySelector('.folder-empty-glyph svg'), 'folder glyph drawn');
  const node = render(doc).querySelector(`[data-folder-id="${folder.id}"]`);
  assert.match(node.getAttribute('aria-label'), /0 dials/);
}));

test('folder preview: updates after a dial moves in and out', () => withDom(() => {
  const { doc, folder } = makeDoc(1);
  doc.dials.push({ id: 'root', title: 'Zed', url: 'https://zed.example/', folderId: null, position: 0, iconType: 'upload', iconData: ICON('Z'), color: '#4F8DF7', createdAt: 1 });
  let srcs = [...previewOf(render(doc), folder.id).querySelectorAll('.mini img')].map((i) => i.getAttribute('src'));
  assert.deepEqual(srcs, [ICON(0)]);

  moveDial(doc, 'root', folder.id, null);
  srcs = [...previewOf(render(doc), folder.id).querySelectorAll('.mini img')].map((i) => i.getAttribute('src'));
  assert.equal(srcs.length, 2, 'moved-in dial appears');
  assert.ok(srcs.includes(ICON('Z')));

  moveDial(doc, 'root', null, null);
  moveDial(doc, 'd0', null, null);
  const preview = previewOf(render(doc), folder.id);
  assert.ok(preview.classList.contains('is-empty'), 'moving every dial out shows the empty state');
}));

test('folder preview: CSS fills the tile, keeps glow on the tile only, and respects reduced motion', () => {
  const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
  assert.doesNotMatch(css, /\.dial-folder \.dial-tile \{[^}]*grid-template-columns/, 'tile is no longer a 2-column grid');
  assert.match(css, /\.dial-folder \.folder-preview \{[^}]*width: 100%;[^}]*height: 100%/);
  assert.match(css, /\.dial-folder \.folder-preview\.fp-3 \{[^}]*repeat\(3/);
  assert.match(css, /\.dial-folder:hover:not\(\.drop-target\) \{ background: transparent; \}/, 'no rounded square painted around the folder on hover');
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{\s*\.dial-folder \.dial-tile \{ transition: none; \}/);
  assert.doesNotMatch(css, /\.dial-folder[^{]*\.mini[^{]*\{[^}]*(animation|transition)/, 'preview icons never animate');
});
