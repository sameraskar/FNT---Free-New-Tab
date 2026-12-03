import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><html><body><div class="grid" id="grid"></div></body></html>', {
  url: 'https://newtab.test/newtab.html', pretendToBeVisual: true,
});
// Later test files replace these globals with their own JSDOM; each test re-asserts
// this file's DOM before touching it (the module-level install is still needed so
// grid.js can be imported when `document` does not exist yet).
const KEYS = ['window','document','HTMLElement','Element','Node','Event','KeyboardEvent','MouseEvent','CustomEvent','getComputedStyle','navigator','HTMLInputElement','HTMLTextAreaElement','HTMLSelectElement','MutationObserver'];
for (const k of KEYS) {
  if (dom.window[k] !== undefined) Object.defineProperty(globalThis, k, { value: dom.window[k], configurable: true, writable: true });
}
function useThisDom() {
  for (const k of KEYS) {
    if (dom.window[k] !== undefined) Object.defineProperty(globalThis, k, { value: dom.window[k], configurable: true, writable: true });
  }
}

const { createDefaultDoc } = await import('../.test-build/data/defaults.js');
const { fitToBudget } = await import('../.test-build/data/snapshot.js');
const { renderGrid, faviconHints, primeFaviconHints } = await import('../.test-build/ui/grid.js');
const { refreshDialTiles } = await import('../.test-build/ui/grid.js');

function docWithBigIcons() {
  const doc = createDefaultDoc();
  doc.dials = ['Claude', 'Leonardo.Ai', 'Buffer'].map((t, i) => ({
    id: `d${i}`, title: t, url: `https://${t.toLowerCase().replace('.', '')}.example/`, folderId: null, position: i,
    iconType: 'upload', iconData: `data:image/png;base64,${'A'.repeat(800000)}`, iconSource: 'user', color: '#4F8DF7', createdAt: 1,
  }));
  return doc;
}

function ctx(holder) {
  return {
    getDoc: () => holder.doc, mutate: async () => {}, addDial() {}, newFolder() {}, editDial() {}, openFolder() {}, onRender() {},
  };
}

test('a dial trimmed out of the snapshot gets its real icon back when boot adopts the authoritative document', () => {
  useThisDom();
  const doc = docWithBigIcons();
  const { doc: snap, trimmed } = fitToBudget(doc);
  assert.ok(trimmed >= 1, 'the scenario requires the snapshot to trim icons');
  assert.ok(snap.dials.some((d) => !d.iconData), 'at least one dial lost its icon in the snapshot');
  assert.ok(doc.dials.every((d) => d.iconData), 'the authoritative document still has every icon');

  const holder = { doc: snap };
  const grid = document.getElementById('grid');
  renderGrid(grid, ctx(holder));
  const letterBefore = [...grid.querySelectorAll('.dial-tile')].filter((t) => !t.querySelector('img')).length;
  assert.ok(letterBefore >= 1, 'snapshot paint shows at least one letter tile');

  // adopt(): authoritative doc replaces the snapshot in memory, no full repaint
  holder.doc = doc;
  const filled = refreshDialTiles(grid, doc);
  assert.ok(filled >= 1, 'adopt filled in at least one tile');
  for (const dial of doc.dials) {
    const node = grid.querySelector(`.dial[data-dial-id="${dial.id}"]`);
    assert.ok(node, `tile for ${dial.title} still present`);
    assert.ok(node.querySelector('.dial-tile img'), `${dial.title} renders a real icon after adopt`);
  }
  const ids = [...grid.querySelectorAll('.dial[data-dial-id]')].map((n) => n.dataset.dialId);
  assert.deepEqual(ids, ['d0', 'd1', 'd2'], 'fill-in did not move or reorder tiles');
});

test('a failed probe (null hint) is not persisted into the next boot', () => {
  useThisDom();
  primeFaviconHints({ 'https://a.example/': null, 'https://b.example/': 'data:image/png;base64,B' });
  const hints = faviconHints();
  assert.equal(hints['https://a.example/'], undefined, 'failed probe is not written into the snapshot');
  assert.equal(hints['https://b.example/'], 'data:image/png;base64,B', 'successful probe hint is kept');
});
