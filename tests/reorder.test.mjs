import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM, VirtualConsole } from 'jsdom';

const virtualConsole = new VirtualConsole();
const consoleErrors = [];
virtualConsole.on('jsdomError', (err) => consoleErrors.push(err.message));

const dom = new JSDOM('<!doctype html><html><body><nav id="page-dots"></nav></body></html>', {
  url: 'https://newtab.test/newtab.html',
  pretendToBeVisual: true,
  virtualConsole,
});
const REORDER_KEYS = ['window', 'document', 'HTMLElement', 'Element', 'Node', 'Event', 'KeyboardEvent', 'MouseEvent', 'getComputedStyle'];
const previousGlobals = new Map(REORDER_KEYS.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
const bindGlobals = () => {
  for (const key of REORDER_KEYS) {
    if (dom.window[key] === undefined) continue;
    Object.defineProperty(globalThis, key, { value: dom.window[key], configurable: true, writable: true });
  }
  globalThis.window = dom.window;
};
const restoreGlobals = () => {
  for (const [key, descriptor] of previousGlobals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else delete globalThis[key];
  }
};
bindGlobals();

const { insertionIndex, clampSlotForKind, dropTargetIndex } = await import('../.test-build/ui/reorder.js');
const { reorderRootDial } = await import('../.test-build/data/ops.js');
const { renderGrid } = await import('../.test-build/ui/grid.js');
// Restore immediately after imports so module collection never leaks chrome/DOM into sibling test files.
restoreGlobals();

describe('reorder', () => {
  before(bindGlobals);
  after(restoreGlobals);

const rect = (left, top, size = 100) => ({ left, top, right: left + size, bottom: top + size, width: size, height: size, x: left, y: top });

const cellRects = (count, cols = 4, size = 100, gap = 10) =>
  Array.from({ length: count }, (_, i) => rect(10 + (i % cols) * (size + gap), 10 + Math.floor(i / cols) * (size + gap), size));

test('insertion index: first, midpoints and end of a row', () => {
  bindGlobals();
  const cells = cellRects(6).map(({ left, top, right, bottom }) => ({ left, top, right, bottom }));
  assert.equal(insertionIndex(cells, 5, 40), 0, 'left of the first cell');
  assert.equal(insertionIndex(cells, 55, 40), 0, 'before the first midpoint');
  assert.equal(insertionIndex(cells, 70, 40), 1, 'after the first midpoint slides one right');
  assert.equal(insertionIndex(cells, 300, 40), 3, 'past the last cell in row one');
  assert.equal(insertionIndex(cells, 70, 160), 5, 'second row uses its own midpoints');
  assert.equal(insertionIndex(cells, 5, 160), 4, 'second row, before its first dial');
});

test('insertion index: empty space after the last dial appends', () => {
  bindGlobals();
  const cells = cellRects(5).map(({ left, top, right, bottom }) => ({ left, top, right, bottom }));
  assert.equal(insertionIndex(cells, 60, 500), cells.length, 'below the last row appends');
  assert.equal(insertionIndex([], 60, 500), 0, 'no cells means first slot');
  assert.equal(insertionIndex(cells, 5, 40), 0);
});

test('insertion index: shorter last row still counts correctly', () => {
  bindGlobals();
  const cells = cellRects(5).map(({ left, top, right, bottom }) => ({ left, top, right, bottom }));
  assert.equal(insertionIndex(cells, 400, 160), 5, 'right of the single cell in the last row');
});

const makeDoc = (count) => ({
  dials: Array.from({ length: count }, (_, i) => ({
    id: `d${i}`,
    title: `D${i}`,
    url: `https://e${i}.example`,
    folderId: null,
    position: i,
    iconType: 'letter',
    color: '#4F8DF7',
    createdAt: i,
  })),
  folders: [],
  settings: { columns: 4, rows: 3, dialStyle: 'icon', showLabels: true, hoverGlow: true },
});

const stubRects = (container) => {
  const cells = [...container.querySelectorAll('.dial')];
  cells.forEach((el, i) => {
    const r = rect(10 + (i % 4) * 110, 10 + Math.floor(i / 4) * 110);
    el.getBoundingClientRect = () => r;
  });
  return cells;
};

const pointer = (type, x, y) => {
  const ev = new dom.window.MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 });
  return ev;
};

const dragSetup = (docData, saves) => {
  bindGlobals();
  const container = dom.window.document.createElement('div');
  const host = dom.window.document.getElementById('page-dots');
  host.replaceChildren();
  container.id = 'grid';
  dom.window.document.body.append(container);
  let doc = docData;
  const ctx = {
    getDoc: () => doc,
    mutate: async (fn) => {
      saves.push(1);
      fn(doc);
    },
    addDial: () => {},
    newFolder: () => {},
    editDial: () => {},
    openFolder: () => {},
  };
  renderGrid(container, ctx);
  return { container, ctx };
};

test('a committed pointer drag writes once and commits the new order', async () => {
  const saves = [];
  const doc = makeDoc(4);
  const { container } = dragSetup(doc, saves);
  const cells = stubRects(container);
  const start = cells[0];
  start.dispatchEvent(pointer('pointerdown', 15, 15));
  dom.window.dispatchEvent(pointer('pointermove', 300, 15));
  assert.ok(container.querySelector('.dial-placeholder'), 'a placeholder gap opens during the drag');
  assert.equal(document.body.querySelector('.dial-dragging'), start, 'the dial is lifted into the body');
  assert.equal(saves.length, 0, 'nothing is persisted while dragging');
  dom.window.dispatchEvent(pointer('pointerup', 300, 15));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(saves.length, 1, 'exactly one write for the completed drag');
  assert.deepEqual(
    doc.dials.sort((a, b) => a.position - b.position).map((d) => d.id),
    ['d1', 'd2', 'd0', 'd3'],
  );
  assert.equal(consoleErrors.length, 0, consoleErrors.join('\n'));
});

test('after a drop an unrelated dial still gets its click', async () => {
  const saves = [];
  const doc = makeDoc(4);
  const { container } = dragSetup(doc, saves);
  const cells = stubRects(container);
  cells[0].dispatchEvent(pointer('pointerdown', 15, 15));
  dom.window.dispatchEvent(pointer('pointermove', 300, 15));
  dom.window.dispatchEvent(pointer('pointerup', 300, 15));
  await new Promise((resolve) => setTimeout(resolve, 20));
  const other = [...container.querySelectorAll('.dial')].find((n) => n.dataset.dialId !== 'd0');
  assert.ok(other, 'another dial is present after the drop');
  let heard = 0;
  other.addEventListener('click', () => (heard += 1));
  const event = new dom.window.MouseEvent('click', { bubbles: true, cancelable: true });
  other.dispatchEvent(event);
  assert.equal(heard, 1, 'the click reaches an unrelated dial right after a drop');
});

test('Escape cancels a drag: no write, order untouched, node restored', async () => {
  const saves = [];
  const doc = makeDoc(4);
  const { container } = dragSetup(doc, saves);
  const cells = stubRects(container);
  const start = cells[0];
  start.dispatchEvent(pointer('pointerdown', 15, 15));
  dom.window.dispatchEvent(pointer('pointermove', 300, 15));
  assert.equal(saves.length, 0);
  dom.window.document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  const deadline = Date.now() + 2000;
  while (document.body.querySelector('.dial-dragging') && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(document.body.querySelector('.dial-dragging'), null, 'lifted node is removed after cancel');
  assert.equal(saves.length, 0, 'cancel persists nothing');
  assert.deepEqual(doc.dials.map((d) => d.id), ['d0', 'd1', 'd2', 'd3']);
  assert.equal(document.body.querySelector('.dial-dragging'), null, 'lifted node is removed');
  assert.equal(container.querySelector('.dial-placeholder'), null, 'placeholder is removed');
});

test('hover glow setting drives the grid state and never applies by default', () => {
  const saves = [];
  const doc = makeDoc(2);
  doc.settings.hoverGlow = false;
  const { container } = dragSetup(doc, saves);
  assert.equal(container.dataset.hoverGlow, 'off');
  const doc2 = makeDoc(2);
  const { container: c2 } = dragSetup(doc2, saves);
  assert.equal(c2.dataset.hoverGlow, 'on');

  const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
  assert.match(css, /\.grid\[data-hover-glow="on"\]\[data-dial-style="icon"\] \.dial[^{]*hover[^{]*\.dial-tile img/);
  assert.ok(css.includes('drop-shadow(0 0 6px color-mix(in srgb, var(--glow-color, #468cff) 85%, transparent))'), 'tight rim shadow');
  assert.ok(css.includes('drop-shadow(0 0 20px color-mix(in srgb, var(--glow-color, #468cff) 45%, transparent))'), 'soft bloom shadow');
});

test('reorderRootDial is a stable pure operation', () => {
  bindGlobals();
  const doc = makeDoc(3);
  reorderRootDial(doc, 'd2', 0);
  assert.deepEqual(doc.dials.sort((a, b) => a.position - b.position).map((d) => d.id), ['d2', 'd0', 'd1']);
  reorderRootDial(doc, 'd2', 99);
  assert.deepEqual(doc.dials.sort((a, b) => a.position - b.position).map((d) => d.id), ['d0', 'd1', 'd2']);
});


test('U10/B17: a dial preview clamps before the first folder and the commit follows it', () => {
  const cells = [
    { kind: 'dial', id: 'd1' }, { kind: 'dial', id: 'd2' }, { kind: 'dial', id: 'd3' },
    { kind: 'folder', id: 'f1' }, { kind: 'folder', id: 'f2' },
  ];
  const filtered = cells.filter((c) => !(c.kind === 'dial' && c.id === 'd1'));
  const preview = clampSlotForKind(filtered, 4, 'dial');
  assert.equal(preview, 2, 'the preview stops just before the first folder');
  const commit = dropTargetIndex(cells, 'dial', 'd1', 4, 0, 20);
  assert.equal(commit, preview, 'the committed dial index equals the clamped preview slot');
  assert.equal(commit, 2, 'the dial lands after both remaining root dials');
});

test('U10/B17: a folder preview clamps after the last dial and the commit follows it', () => {
  const cells = [
    { kind: 'dial', id: 'd1' }, { kind: 'dial', id: 'd2' },
    { kind: 'folder', id: 'f1' }, { kind: 'folder', id: 'f2' },
  ];
  const filtered = cells.filter((c) => !(c.kind === 'folder' && c.id === 'f1'));
  assert.equal(clampSlotForKind(filtered, 0, 'folder'), 2, 'a folder preview cannot sit before the dials');
  assert.equal(dropTargetIndex(cells, 'folder', 'f1', 0, 0, 20), 0, 'f1 lands first among the folders');
  assert.equal(dropTargetIndex(cells, 'folder', 'f2', 4, 0, 20), 1, 'f2 lands after f1');
  assert.equal(dropTargetIndex(cells, 'dial', 'd1', 1, 0, 20), 1, 'a dial dropping on a folder stays at the end of the dials');
});
});
