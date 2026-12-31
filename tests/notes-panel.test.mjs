import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

function installDom() {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://newtab.test/' });
  const keys = ['window', 'document', 'HTMLElement', 'Element', 'Node', 'Event', 'KeyboardEvent', 'MouseEvent'];
  const saved = new Map(keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const key of keys) {
    if (dom.window[key] !== undefined) Object.defineProperty(globalThis, key, { value: dom.window[key], configurable: true, writable: true });
  }
  return () => {
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
    dom.window.close();
  };
}

test('New note only opens an active editor and handles a failed create without an unhandled rejection', async () => {
  const restore = installDom();
  try {
    const { renderNotesPanel } = await import('../.test-build/ui/panels/notes.js');
    const { createDefaultDoc } = await import('../.test-build/data/defaults.js');
    const doc = createDefaultDoc();
    const body = document.createElement('section');
    document.body.append(body);
    renderNotesPanel({ getDoc: () => doc, mutate: async (fn) => { fn(doc); }, body, rerender() {}, isActive: () => false });
    body.querySelector('button')?.click();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(body.querySelector('.note-inline-area'), null, 'a stale panel does not open a note editor');
    assert.equal(body.dataset.notesOpening, undefined);

    const failedBody = document.createElement('section');
    document.body.append(failedBody);
    renderNotesPanel({ getDoc: () => doc, mutate: async () => { throw new Error('storage unavailable'); }, body: failedBody, rerender() {}, isActive: () => true });
    failedBody.querySelector('button')?.click();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(failedBody.querySelector('.note-inline-area'), null, 'a failed create keeps the editor closed');
    assert.equal(failedBody.dataset.notesOpening, undefined, 'failed create clears opening state');
  } finally {
    restore();
  }
});
