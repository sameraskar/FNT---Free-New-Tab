import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><html><body><div class="grid" id="grid"></div></body></html>', {
  url: 'https://newtab.test/newtab.html', pretendToBeVisual: true,
});
// Later test files replace these globals with their own JSDOM; each test re-asserts
// this file's DOM before touching it (the module-level install is still needed so
// grid.js can be imported when `document` does not exist yet).
const KEYS = ['window','document','HTMLElement','Element','Node','Event','KeyboardEvent','MouseEvent','CustomEvent','getComputedStyle','navigator','HTMLInputElement','HTMLTextAreaElement','HTMLSelectElement','MutationObserver'];
const previousGlobals = new Map(KEYS.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
for (const k of KEYS) {
  if (dom.window[k] !== undefined) Object.defineProperty(globalThis, k, { value: dom.window[k], configurable: true, writable: true });
}
function useThisDom() {
  for (const k of KEYS) {
    if (dom.window[k] !== undefined) Object.defineProperty(globalThis, k, { value: dom.window[k], configurable: true, writable: true });
  }
}
const restoreGlobals = () => {
  for (const [k, d] of previousGlobals) {
    if (d) Object.defineProperty(globalThis, k, d);
    else delete globalThis[k];
  }
};

const { createDefaultDoc } = await import('../.test-build/data/defaults.js');
const { fitToBudget } = await import('../.test-build/data/snapshot.js');
const { renderGrid, faviconHints, primeFaviconHints } = await import('../.test-build/ui/grid.js');
const { refreshDialTiles } = await import('../.test-build/ui/grid.js');
const { missingThumbs, applyThumbs, nextThumbSkips, thumbSkipKey } = await import('../.test-build/data/icon-thumb.js');
// Restore immediately after imports so module collection never leaks DOM globals into sibling test files.
restoreGlobals();

describe('boot-icons', () => {
  before(useThisDom);
  after(restoreGlobals);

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

function docWithThumbs() {
  const doc = docWithBigIcons();
  doc.dials.forEach((d, i) => { d.iconThumb = `data:image/png;base64,thumb${i}`; });
  return doc;
}


test('a dial whose full icon is trimmed still paints its thumbnail on the snapshot paint', () => {
  useThisDom();
  const doc = docWithThumbs();
  const { doc: snap, trimmed } = fitToBudget(doc);
  assert.ok(trimmed >= 1, 'the scenario requires the snapshot to trim full icons');
  const grid = document.getElementById('grid');
  renderGrid(grid, ctx({ doc: snap }));
  let paintedThumbs = 0;
  for (const dial of doc.dials) {
    const tile = grid.querySelector(`.dial[data-dial-id="${dial.id}"] .dial-tile`);
    assert.ok(tile, `tile for ${dial.title} exists`);
    const img = tile.querySelector('img');
    assert.ok(img, `${dial.title} paints an image, not a letter tile`);
    const keptFullIcon = snap.dials.find((d) => d.id === dial.id).iconData;
    if (keptFullIcon) {
      assert.equal(img.getAttribute('src'), keptFullIcon, `${dial.title} paints the full icon the snapshot kept`);
      assert.equal(img.dataset.iconThumb, undefined, `${dial.title} is not marked as a thumbnail`);
    } else {
      assert.equal(img.getAttribute('src'), dial.iconThumb, `${dial.title} paints its thumbnail`);
      assert.equal(img.dataset.iconThumb, '1', `${dial.title} is marked as a thumbnail`);
      paintedThumbs += 1;
    }
  }
  assert.equal(paintedThumbs, trimmed, 'every trimmed icon is covered by a thumbnail paint');
});

test('adopt upgrades a thumbnail tile to the full icon in place', () => {
  useThisDom();
  const doc = docWithThumbs();
  const { doc: snap } = fitToBudget(doc);
  assert.equal(snap.dials[0].iconData, undefined, 'the first icon is trimmed, so its tile starts as a thumbnail');
  const grid = document.getElementById('grid');
  renderGrid(grid, ctx({ doc: snap }));
  const tile = grid.querySelector('.dial[data-dial-id="d0"] .dial-tile');
  const img = tile.querySelector('img');
  assert.equal(img.dataset.iconThumb, '1', 'starts as a thumbnail');

  refreshDialTiles(grid, doc);
  const after = grid.querySelector('.dial[data-dial-id="d0"] .dial-tile img');
  assert.equal(after, img, 'the same img element is upgraded, so nothing moves');
  assert.equal(after.getAttribute('src'), doc.dials[0].iconData, 'the full icon is painted');
  assert.equal(after.dataset.iconThumb, undefined, 'the thumbnail marker is cleared');
  assert.equal(grid.querySelector('.dial[data-dial-id="d0"] .dial-tile'), tile, 'the tile element is unchanged');
  const ids = [...grid.querySelectorAll('.dial[data-dial-id]')].map((n) => n.dataset.dialId);
  assert.deepEqual(ids, ['d0', 'd1', 'd2'], 'order is unchanged');
});

test('a dial with no icon at all still paints a letter tile', () => {
  useThisDom();
  const doc = createDefaultDoc();
  doc.dials = ['Plain'].map((t, i) => ({
    id: `p${i}`, title: t, url: 'https://plain.example/', folderId: null, position: i,
    iconType: 'upload', color: '#4F8DF7', createdAt: 1,
  }));
  const grid = document.getElementById('grid');
  renderGrid(grid, ctx({ doc }));
  const tile = grid.querySelector('.dial[data-dial-id="p0"] .dial-tile');
  assert.ok(tile, 'the tile exists');
  assert.equal(tile.querySelector('img'), null, 'no image is painted');
  assert.ok(tile.textContent.trim().length > 0, 'the letter tile is painted');
});

test('stored icons without a thumbnail get one generated and saved exactly once', async () => {
  const doc = docWithBigIcons();
  let stored = structuredClone(doc);
  let writes = 0;
  const save = async (fn) => {
    const next = structuredClone(stored);
    fn(next);
    stored = next;
    writes += 1;
  };
  const generate = async (iconData) => `data:image/png;base64,thumb-${iconData.length}`;

  const first = (await missingThumbs(stored.dials, generate)).thumbs;
  assert.equal(first.size, 3, 'every icon without a thumbnail is queued');
  await save((d) => { applyThumbs(d, first); });
  assert.equal(writes, 1, 'one migration write');
  for (const dial of stored.dials) {
    assert.equal(dial.iconThumb, `data:image/png;base64,thumb-${dial.iconData.length}`, 'thumbnail persisted');
    assert.equal(dial.iconData.length, doc.dials[0].iconData.length, 'the full icon is untouched');
  }

  const second = (await missingThumbs(stored.dials, generate)).thumbs;
  assert.equal(second.size, 0, 'a second load has nothing to migrate');
  assert.equal(writes, 1, 'and performs no further write');
});

test('a dial whose thumbnail cannot be generated is left as it is today', async () => {
  const doc = docWithBigIcons();
  let call = 0;
  const { thumbs, failed } = await missingThumbs(doc.dials, async () => {
    call += 1;
    if (call === 2) throw new Error('corrupt icon');
    return 'data:image/png;base64,thumb';
  });
  assert.equal(thumbs.size, 2, 'the readable icons still get thumbnails');
  assert.equal(failed.length, 1, 'the failing dial is reported for skip memory');
  assert.ok(!thumbs.has('d1'), 'the failing dial is skipped, not fatal');
  const changed = applyThumbs(doc, thumbs);
  assert.equal(changed, true);
  assert.equal(doc.dials[1].iconThumb, undefined, 'the failing dial keeps its current behaviour');
  assert.ok(doc.dials[1].iconData, 'its full icon is untouched');
});

test('a failed probe (null hint) is not persisted into the next boot', () => {
  useThisDom();
  primeFaviconHints({ 'https://a.example/': null, 'https://b.example/': 'data:image/png;base64,B' });
  const hints = faviconHints();
  assert.equal(hints['https://a.example/'], undefined, 'failed probe is not written into the snapshot');
  assert.equal(hints['https://b.example/'], 'data:image/png;base64,B', 'successful probe hint is kept');
});

test('P6: a thumbnail that failed once is skipped on later boots until its icon changes', async () => {
  useThisDom();
  const doc = createDefaultDoc();
  const data = (label) => `data:image/png;base64,${label}`;
  doc.dials.forEach((dial, i) => { dial.iconData = data(`icon-${i}`); dial.iconThumb = undefined; });
  let calls = 0;
  const first = await missingThumbs(doc.dials, async () => {
    calls += 1;
    if (calls === 2) throw new Error('corrupt icon');
    return data('thumb');
  });
  assert.equal(first.thumbs.size, 3, 'the readable icons still get thumbnails');
  const failedId = doc.dials[1].id;
  assert.deepEqual(first.failed, [failedId], 'the failing dial id is reported');

  applyThumbs(doc, first.thumbs);
  const failedKey = thumbSkipKey(doc.dials[1]);
  let secondCalls = 0;
  const second = await missingThumbs(doc.dials, async () => {
    secondCalls += 1;
    return data('thumb');
  }, new Set(first.failed.map(() => failedKey)));
  assert.equal(secondCalls, 0, 'the remembered failure is not retried on the next boot');
  assert.equal(second.thumbs.size, 0);

  assert.deepEqual(
    nextThumbSkips(new Set([failedKey]), doc.dials, first.failed.map(() => failedKey)),
    [failedKey],
    'the skip key stays while the same dial still needs a thumbnail',
  );
  assert.deepEqual(nextThumbSkips(new Set([failedKey]), doc.dials, []), [failedKey], 'a skipped dial stays skipped while it still needs a thumbnail');
  doc.dials[1].iconThumb = data('later-thumb');
  assert.deepEqual(nextThumbSkips(new Set([failedKey]), doc.dials, []), [], 'a skip key is dropped once the dial has a thumbnail');
  doc.dials[1].iconThumb = undefined;
  doc.dials[1].iconData = data('new-icon');
  assert.notEqual(thumbSkipKey(doc.dials[1]), failedKey, 'a different icon data yields a different skip key');
  const retried = await missingThumbs(doc.dials, async () => data('fresh-thumb'), new Set([failedKey]));
  assert.ok(retried.thumbs.has(failedId), 'the changed icon is retried despite the old skip key');
});

test('C-05: fresh install starter dials use local letter tiles and emit zero external image requests', async () => {
  useThisDom();
  const doc = createDefaultDoc();
  assert.ok(doc.dials.length > 0);
  assert.ok(doc.dials.every((d) => d.iconType === 'letter'), 'every starter dial uses letter iconType');
  const grid = document.getElementById('grid');
  renderGrid(grid, ctx({ doc }));
  await new Promise((r) => setTimeout(r, 20));
  const externalImgs = [...grid.querySelectorAll('img')].filter((img) => /^https?:/i.test(img.getAttribute('src') ?? ''));
  assert.equal(externalImgs.length, 0, 'zero external http(s) image requests on fresh install render');
});
});
