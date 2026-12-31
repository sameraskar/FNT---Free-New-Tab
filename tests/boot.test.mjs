import { test } from 'node:test';
import assert from 'node:assert/strict';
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
/** Tests in other files share this process, so the DOM globals are scoped per test. */
async function withDom(fn) {
  capture();
  setDom();
  try {
    return await fn();
  } finally {
    restore();
  }
}

// grid.ts wires a document-level listener at import time, so bind while importing.
capture();
setDom();
const { createDefaultDoc } = await import('../.test-build/data/defaults.js');
const { runBootSequence, SKELETON_DELAY_MS } = await import('../.test-build/data/boot-sequence.js');
const { renderGrid } = await import('../.test-build/ui/grid.js');
restore();

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function gridContext(docHolder, onRender) {
  return {
    getDoc: () => docHolder.doc,
    mutate: async () => {},
    addDial: () => {},
    newFolder: () => {},
    editDial: () => {},
    openFolder: () => {},
    onRender,
  };
}

function resetGrid() {
  const grid = document.getElementById('grid');
  grid.replaceChildren();
  return grid;
}

test('the snapshot paints the real grid before the storage read resolves', () => withDom(async () => {
  const grid = resetGrid();
  const snapshot = createDefaultDoc();
  snapshot.dials[0].title = 'From Snapshot';
  const holder = { doc: snapshot };
  let resolveLoad;
  const pending = new Promise((r) => { resolveLoad = r; });
  const order = [];

  const run = runBootSequence({
    readSnapshot: () => snapshot,
    loadAuthoritative: () => pending,
    render: (doc) => {
      holder.doc = doc;
      order.push('render');
      renderGrid(grid, gridContext(holder));
    },
    adopt: () => order.push('adopt'),
    showSkeleton: () => order.push('skeleton'),
    hideSkeleton: () => {},
    log: () => {},
  });

  // Still synchronous: nothing has awaited the storage read yet.
  const tiles = grid.querySelectorAll('.dial:not(.dial-add)');
  assert.equal(tiles.length, snapshot.dials.length, 'every dial is on screen immediately');
  assert.equal(grid.textContent.includes('Loading'), false, 'no loading copy is rendered');
  assert.deepEqual(order, ['render'], 'render happened before the load');

  const firstTile = tiles[0];
  resolveLoad(structuredClone(snapshot)); // same revision, deviceId, updatedAt, writeNonce -> adopt, not repaint
  const outcome = await run;
  assert.equal(outcome.fromSnapshot, true);
  assert.equal(outcome.repainted, false);
  assert.ok(order.includes('adopt'), 'identical content is adopted without a repaint');
  assert.equal(grid.querySelector('.dial:not(.dial-add)'), firstTile, 'the painted tile survives reconciliation');
  assert.equal(grid.textContent.includes('Loading'), false);
}));

test('no skeleton on the fast path, even with no snapshot', () => withDom(async () => {
  const grid = resetGrid();
  const holder = { doc: createDefaultDoc() };
  let skeletonShown = 0;
  const doc = createDefaultDoc();

  const outcome = await runBootSequence({
    readSnapshot: () => null,
    loadAuthoritative: async () => doc,
    render: (d) => renderGrid(grid, gridContext({ doc: d })),
    adopt: () => {},
    showSkeleton: () => { skeletonShown += 1; },
    hideSkeleton: () => {},
    log: () => {},
    skeletonDelayMs: 50,
  });

  await wait(80);
  assert.equal(skeletonShown, 0, 'a quick load never shows a skeleton');
  assert.equal(outcome.skeletonShown, false);
  assert.equal(grid.querySelectorAll('.dial-skeleton').length, 0);
}));

test('a slow load without a snapshot shows placeholder tiles, never a text message', () => withDom(async () => {
  const grid = resetGrid();
  const doc = createDefaultDoc();
  let release;
  const pending = new Promise((r) => { release = r; });
  let skeletonAt = null;
  const started = Date.now();
  const renders = [];

  const run = runBootSequence({
    readSnapshot: () => null,
    loadAuthoritative: () => pending,
    render: (d) => { renders.push(Date.now()); renderGrid(grid, gridContext({ doc: d })); },
    adopt: () => {},
    showSkeleton: () => {
      skeletonAt = Date.now() - started;
      const g = document.getElementById('grid');
      g.dataset.skeleton = 'true';
      for (let i = 0; i < 8; i += 1) {
        const tile = document.createElement('div');
        tile.className = 'dial dial-skeleton';
        tile.append(Object.assign(document.createElement('div'), { className: 'dial-tile' }));
        g.append(tile);
      }
    },
    hideSkeleton: () => {
      document.querySelectorAll('.dial-skeleton').forEach((n) => n.remove());
      delete document.getElementById('grid').dataset.skeleton;
    },
    log: () => {},
    skeletonDelayMs: 40,
  });

  await wait(20);
  assert.equal(renders.length, 0, 'nothing is painted while the load is outstanding');
  assert.equal(document.querySelectorAll('.dial-skeleton').length, 0, 'no skeleton before the delay');

  await wait(60);
  assert.ok(skeletonAt !== null, 'skeleton appears once the load is slow');
  // Timers are not exact: a 40 ms timer can fire when Date.now() has advanced 39 ms.
  assert.ok(skeletonAt >= 30, `skeleton waited at least the delay within timer tolerance (${skeletonAt} ms)`);
  assert.equal(document.querySelectorAll('.dial-skeleton').length, 8, 'skeleton is a grid of empty tiles');
  assert.equal(document.getElementById('grid').textContent.trim(), '', 'skeleton has no text');

  release(doc);
  await run;
  assert.equal(document.querySelectorAll('.dial-skeleton').length, 0, 'skeleton is cleared by the real grid');
  assert.ok(document.querySelectorAll('.dial:not(.dial-add)').length > 0);
}));

test('the production skeleton delay is 1000 ms and is honoured with real timers', () => withDom(async () => {
  assert.equal(SKELETON_DELAY_MS, 1000);
  resetGrid();
  const doc = createDefaultDoc();
  const started = Date.now();
  let shownAt = null;

  const outcome = await runBootSequence({
    readSnapshot: () => null,
    loadAuthoritative: async () => { await wait(1150); return doc; },
    render: () => {},
    adopt: () => {},
    showSkeleton: () => { shownAt = Date.now() - started; },
    hideSkeleton: () => {},
    log: () => {},
  });

  assert.ok(shownAt !== null, 'skeleton shown for a >1 s load');
  assert.ok(shownAt >= 990, `not shown early (${shownAt} ms)`);
  assert.equal(outcome.skeletonShown, true);
}));

test('a snapshot from another device is repainted once, not left stale', () => withDom(async () => {
  resetGrid();
  const snapshot = createDefaultDoc();
  const newer = createDefaultDoc();
  newer.revision = snapshot.revision + 3;
  newer.dials[0].title = 'Changed Elsewhere';
  const order = [];

  const outcome = await runBootSequence({
    readSnapshot: () => snapshot,
    loadAuthoritative: async () => newer,
    render: (d) => { order.push('render'); renderGrid(document.getElementById('grid'), gridContext({ doc: d })); },
    adopt: () => order.push('adopt'),
    showSkeleton: () => {},
    hideSkeleton: () => {},
    log: () => {},
  });

  assert.equal(outcome.repainted, true);
  assert.deepEqual(order, ['render', 'render']);
  assert.ok(document.getElementById('grid').textContent.includes('Changed Elsewhere'));
}));

test('a throw while painting the boot snapshot clears the snapshot and falls back to authoritative load', () => withDom(async () => {
  resetGrid();
  const snapshot = createDefaultDoc();
  const authoritative = createDefaultDoc();
  authoritative.dials[0].title = 'Recovered After Snapshot Throw';
  let cleared = 0;
  let authoritativeLoaded = false;

  const outcome = await runBootSequence({
    readSnapshot: () => snapshot,
    clearSnapshot: () => { cleared += 1; },
    loadAuthoritative: async () => { authoritativeLoaded = true; return authoritative; },
    render: (d, source) => {
      if (source === 'snapshot') throw new TypeError('Corrupt snapshot dial');
      renderGrid(document.getElementById('grid'), gridContext({ doc: d }));
    },
    adopt: () => {},
    showSkeleton: () => {},
    hideSkeleton: () => {},
    log: () => {},
  });

  assert.equal(cleared, 1, 'corrupt snapshot cleared when render throws');
  assert.equal(authoritativeLoaded, true, 'boot falls back to authoritative load');
  assert.equal(outcome.fromSnapshot, false);
  assert.ok(document.getElementById('grid').textContent.includes('Recovered After Snapshot Throw'));
}));

test('a same-revision authoritative doc with a different writeNonce or deviceId repaints the snapshot', () => withDom(async () => {
  resetGrid();
  const snapshot = createDefaultDoc();
  snapshot.revision = 1;
  snapshot.deviceId = 'dev-a';
  snapshot.writeNonce = 'nonce-1';
  const authoritative = createDefaultDoc();
  authoritative.revision = 1;
  authoritative.deviceId = 'dev-b';
  authoritative.writeNonce = 'nonce-2';
  authoritative.dials[0].title = 'Fresh Light Boot';

  const outcome = await runBootSequence({
    readSnapshot: () => snapshot,
    loadAuthoritative: async () => authoritative,
    render: (d) => renderGrid(document.getElementById('grid'), gridContext({ doc: d })),
    adopt: () => {},
    showSkeleton: () => {},
    hideSkeleton: () => {},
    log: () => {},
  });
  assert.equal(outcome.repainted, true, 'different deviceId/writeNonce at same revision must repaint');
  assert.ok(document.getElementById('grid').textContent.includes('Fresh Light Boot'));
}));
