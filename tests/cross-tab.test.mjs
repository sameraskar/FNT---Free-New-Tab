import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDefaultDoc } from '../.test-build/data/defaults.js';
import { DocStore, StorageWriteError, SaveConflictError } from '../.test-build/data/store.js';
import { addDial, addFolder } from '../.test-build/data/ops.js';

/**
 * A fake storage shared by several `StorageAdapter` instances, modelling several
 * open tabs writing to one `chrome.storage.local`. Each call to `.adapter()`
 * returns an independent adapter (its own `onExternalChange` subscription) that
 * reads and writes the same backing document.
 */
function sharedBackingStore() {
  let doc = null;
  const listeners = new Set();
  return {
    adapter() {
      return {
        async get() {
          return doc;
        },
        async set(next) {
          doc = structuredClone(next);
          for (const fn of [...listeners]) fn(structuredClone(doc));
        },
        async clear() {
          doc = null;
        },
        async getBlob() {
          return null;
        },
        async putBlob() {},
        async deleteBlob() {},
        onExternalChange(fn) {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
      };
    },
    current() {
      return doc;
    },
  };
}

test('an edit in tab A survives a later save from tab B', async () => {
  const backing = sharedBackingStore();
  const storeA = new DocStore(backing.adapter(), createDefaultDoc());
  // Establish a shared baseline in storage.
  await storeA.save(() => {});

  const storeB = new DocStore(backing.adapter(), structuredClone(storeA.get()));

  // Tab A adds a dial and saves.
  await storeA.save((d) => addDial(d, 'https://a.example/', 'A'));

  // Tab B, still holding its older in-memory copy, makes an unrelated edit.
  await storeB.save((d) => {
    d.settings.showLabels = false;
  });

  const finalDoc = backing.current();
  assert.ok(finalDoc.dials.some((d) => d.url === 'https://a.example/'), "A's dial survives B's later save");
  assert.equal(finalDoc.settings.showLabels, false, "B's edit was still applied");
  // Both stores converge on the same final document.
  assert.deepEqual(storeB.get().dials.map((d) => d.url).sort(), finalDoc.dials.map((d) => d.url).sort());
});

test('an idle tab adopts another tab\u2019s write and repaints', async () => {
  const backing = sharedBackingStore();
  const storeA = new DocStore(backing.adapter(), createDefaultDoc());
  const events = [];
  const storeB = new DocStore(backing.adapter(), structuredClone(storeA.get()), undefined, (doc, reason) => {
    events.push(reason);
  });
  storeB.listenForExternalChanges();

  await storeA.save((d) => addDial(d, 'https://a.example/', 'A'));

  assert.deepEqual(events, ['adopted'], 'the idle tab was notified to adopt and repaint');
  assert.ok(storeB.get().dials.some((d) => d.url === 'https://a.example/'), 'the idle tab adopted the new dial');
  assert.equal(storeB.get().revision, storeA.get().revision, 'both tabs now report the same revision');
});

test('a save that cannot be reapplied cleanly against a newer document is reported as a conflict, not silently dropped', async () => {
  const backing = sharedBackingStore();
  const storeA = new DocStore(backing.adapter(), createDefaultDoc());
  await storeA.save(() => {});
  let folder;
  await storeA.save((d) => {
    folder = addFolder(d, 'Work');
  });

  const storeB = new DocStore(backing.adapter(), structuredClone(storeA.get()));

  // Tab A deletes the folder.
  await storeA.save((d) => {
    d.folders = d.folders.filter((f) => f.id !== folder.id);
  });

  // Tab B, unaware, tries to rename the folder A just deleted; this mutator
  // has no effect once reapplied against the fresher document.
  await assert.rejects(
    () => storeB.save((d) => {
      const f = d.folders.find((x) => x.id === folder.id);
      if (f) f.title = 'Renamed';
    }),
    (err) => err instanceof SaveConflictError,
  );
  assert.equal(storeB.get().folders.length, 0, 'tab B adopted the newer document (folder stays deleted)');
  assert.equal(backing.current().folders.length, 0, 'nothing further was written for the conflicting edit');
});

test('a failed write during reconciliation does not adopt the unsaved change, and surfaces as a storage error', async () => {
  const backing = sharedBackingStore();
  const storeA = new DocStore(backing.adapter(), createDefaultDoc());
  await storeA.save(() => {});
  const storeB = new DocStore(backing.adapter(), structuredClone(storeA.get()));

  // Tab A writes something newer first, so tab B's save below must reconcile.
  await storeA.save((d) => addDial(d, 'https://a.example/', 'A'));

  // Tab B's own write then fails (e.g. quota exceeded), after reconciling
  // cleanly against A's newer document.
  const flakyAdapter = backing.adapter();
  flakyAdapter.set = async () => {
    throw new Error('disk full');
  };
  const storeC = new DocStore(flakyAdapter, structuredClone(storeB.get()));
  const before = structuredClone(storeC.get());
  await assert.rejects(
    () => storeC.save((d) => {
      d.settings.showLabels = false;
    }),
    (err) => err instanceof StorageWriteError,
  );
  assert.deepEqual(storeC.get(), before, 'the in-memory document is unchanged after the failed reconciled write');
});

test('a declared no-op mutator (acceptNoChange) replayed over a newer document resolves silently: no SaveConflictError, newer document adopted, no extra write', async () => {
  const backing = sharedBackingStore();
  const storeA = new DocStore(backing.adapter(), createDefaultDoc());
  await storeA.save(() => {});
  let folder;
  await storeA.save((d) => {
    folder = addFolder(d, 'Work');
  });

  const events = [];
  const storeB = new DocStore(backing.adapter(), structuredClone(storeA.get()), undefined, (doc, reason) => {
    events.push(reason);
  });

  // Tab A deletes the folder, becoming the newer document in storage.
  await storeA.save((d) => {
    d.folders = d.folders.filter((f) => f.id !== folder.id);
  });
  const revisionBeforeB = backing.current().revision;

  // Tab B's mutator would have no effect against the newer document (the
  // folder it would touch is already gone), declaring that outcome
  // as acceptable, so this must NOT raise SaveConflictError.
  const result = await storeB.save((d) => {
    const f = d.folders.find((x) => x.id === folder.id);
    if (f) f.title = 'Renamed';
  }, { acceptNoChange: true });

  assert.equal(result.folders.length, 0, 'the newer document (folder already deleted) was adopted');
  assert.deepEqual(events, ['adopted'], 'reported as an adoption, never a conflict');
  assert.equal(backing.current().revision, revisionBeforeB, 'no extra write was made for the no-op save');
  assert.equal(storeB.get().revision, revisionBeforeB, "tab B's in-memory revision now matches storage");
});

test('acceptNoChange does not change behaviour on the normal path (no newer document in storage)', async () => {
  const backing = sharedBackingStore();
  const store = new DocStore(backing.adapter(), createDefaultDoc());
  await store.save(() => {}, { acceptNoChange: true });
  const before = store.get().revision;
  // An ordinary, effective edit still writes and bumps the revision normally,
  // whether or not acceptNoChange is set; it only changes what happens when
  // a replay against a NEWER document turns out to have no effect.
  await store.save((d) => addDial(d, 'https://a.example/', 'A'), { acceptNoChange: true });
  assert.equal(store.get().revision, before + 1);
  assert.ok(store.get().dials.some((d) => d.url === 'https://a.example/'));
});

// Contrast case for the test above: a mutator that does NOT declare
// acceptNoChange keeps the existing behaviour: a no-effect replay
// against a newer document is still a genuine, reported conflict. See
// 'a save that cannot be reapplied cleanly against a newer document is
// reported as a conflict, not silently dropped' earlier in this file.

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

function plainAdapter(handlers) {
  return {
    get: handlers.get,
    set: handlers.set,
    async clear() { await handlers.clear?.(); },
    async getBlob() { return null; },
    async putBlob() {},
    async deleteBlob() {},
    onExternalChange() { return () => undefined; },
  };
}

test('two tabs writing the same revision: the loser detects the overwrite and reports a conflict', async () => {
  const base = createDefaultDoc();
  let stored = structuredClone(base);
  const aWrote = deferred();
  const bWrote = deferred();
  let aGets = 0;
  let bGets = 0;
  const adapter = (which) => plainAdapter({
    async get() {
      if (which === 'a') {
        aGets += 1;
        if (aGets === 1) return structuredClone(base);
        // Read-back waits for B's same-revision overwrite to land.
        await bWrote.promise;
        return structuredClone(stored);
      }
      bGets += 1;
      if (bGets === 1) return structuredClone(base);
      return structuredClone(stored);
    },
    async set(next) {
      stored = structuredClone(next);
      if (which === 'a') aWrote.resolve();
      else bWrote.resolve();
    },
  });
  const storeA = new DocStore(adapter('a'), structuredClone(base));
  const storeB = new DocStore(adapter('b'), structuredClone(base));

  const saveA = storeA.save((d) => { addDial(d, 'https://a.example/', 'A'); });
  await aWrote.promise;
  await new Promise((r) => setTimeout(r, 5));
  const savedB = await storeB.save((d) => { addDial(d, 'https://b.example/', 'B'); });

  assert.equal(savedB.revision, base.revision + 1, 'B wrote the same revision A wrote');
  await assert.rejects(
    () => saveA,
    (err) => {
      assert.ok(err instanceof SaveConflictError, 'the loser reports a conflict, not a save');
      return true;
    },
  );
  assert.ok(storeA.get().dials.some((d) => d.title === 'B'), 'A adopted what is actually stored');
  assert.ok(stored.dials.some((d) => d.title === 'B'), 'B is the document in storage');
});

test('a third tab that built on top of this write is adopted without a false conflict', async () => {
  const base = createDefaultDoc();
  let stored = structuredClone(base);
  let gets = 0;
  const storeA = new DocStore(plainAdapter({
    async get() {
      gets += 1;
      if (gets === 1) return structuredClone(base);
      // Read-back: another tab read revision 1 (with A's dial) and wrote
      // revision 2 with its own dial added on top.
      const topped = structuredClone(stored);
      addDial(topped, 'https://c.example/', 'C');
      topped.revision += 1;
      topped.updatedAt = new Date(Date.parse(topped.updatedAt) + 1000).toISOString();
      stored = structuredClone(topped);
      return structuredClone(stored);
    },
    async set(next) { stored = structuredClone(next); },
  }), structuredClone(base));

  const saved = await storeA.save((d) => { addDial(d, 'https://a.example/', 'A'); });
  assert.equal(saved.revision, base.revision + 2);
  assert.deepEqual(saved.dials.filter((d) => d.title === 'A' || d.title === 'C').map((d) => d.title).sort(), ['A', 'C']);
  assert.equal(storeA.get().revision, base.revision + 2);
});

test('a replace that another tab overwrote at the same revision is reported, and the stored document is adopted', async () => {
  const base = createDefaultDoc();
  let stored = structuredClone(base);
  const rWrote = deferred();
  const aWrote = deferred();
  let rGets = 0;
  let aGets = 0;
  const restored = createDefaultDoc();
  restored.dials = [{ ...restored.dials[0], id: 'restored-1', title: 'Restored', url: 'https://restored.example/' }];

  const storeR = new DocStore(plainAdapter({
    async get() {
      rGets += 1;
      if (rGets === 1) return structuredClone(base);
      await aWrote.promise;
      return structuredClone(stored);
    },
    async set(next) { stored = structuredClone(next); rWrote.resolve(); },
  }), structuredClone(base));
  const storeA = new DocStore(plainAdapter({
    async get() {
      aGets += 1;
      if (aGets === 1) return structuredClone(base);
      return structuredClone(stored);
    },
    async set(next) { stored = structuredClone(next); aWrote.resolve(); },
  }), structuredClone(base));

  const replacePromise = storeR.replace(restored);
  await rWrote.promise;
  await new Promise((r) => setTimeout(r, 5));
  const savedA = await storeA.save((d) => { d.settings.showLabels = false; });
  assert.equal(savedA.revision, base.revision + 1, 'the save landed on the same revision the replace wrote');
  await assert.rejects(
    () => replacePromise,
    (err) => {
      assert.ok(err instanceof SaveConflictError, 'the lost replace is reported');
      return true;
    },
  );
  assert.equal(storeR.get().settings.showLabels, false, 'the replace adopted the document actually stored');
  assert.ok(stored.dials.some((d) => d.title !== 'Restored'), 'storage holds the save, not the replaced restore');
});

test('external clear during an in-flight save is not resurrected and idle clear notifies as cleared without persisting a default snapshot', async () => {
  let listener = null;
  let stored = createDefaultDoc();
  let persists = 0;
  let lastAction = null;
  const setStarted = deferred();
  const releaseSet = deferred();

  const adapter = {
    async get() { return stored ? structuredClone(stored) : null; },
    async set(next) {
      setStarted.resolve();
      await releaseSet.promise;
      stored = structuredClone(next);
    },
    async clear() { stored = null; },
    async getBlob() { return null; },
    async putBlob() {},
    async deleteBlob() {},
    onExternalChange(cb) {
      listener = cb;
      return () => { listener = null; };
    },
  };

  const store = new DocStore(adapter, structuredClone(stored), () => { persists += 1; }, (_d, action) => { lastAction = action; });
  store.listenForExternalChanges();

  // Idle external clear must notify as cleared and must NOT re-persist a default snapshot.
  persists = 0;
  listener(null);
  assert.equal(persists, 0, 'idle external clear must not write a fresh default snapshot');
  assert.equal(lastAction, 'cleared', 'external clear reports cleared action');

  // External clear arriving while a save is in flight must not be overwritten.
  stored = createDefaultDoc();
  const savePromise = store.save((d) => { addDial(d, 'https://inflight.example/', 'InFlight'); });
  await setStarted.promise;
  listener(null);
  stored = null;
  releaseSet.resolve();
  await assert.rejects(() => savePromise, (err) => err instanceof SaveConflictError);
  assert.equal(stored, null, 'cleared storage stays cleared after aborted in-flight save');
});

test('external clear during an in-flight replace is not resurrected and notifies as cleared', async () => {
  let listener = null;
  let stored = createDefaultDoc();
  let lastAction = null;
  const setStarted = deferred();
  const releaseSet = deferred();

  const adapter = {
    async get() { return stored ? structuredClone(stored) : null; },
    async read() { return stored ? { state: 'valid', doc: structuredClone(stored) } : { state: 'empty' }; },
    async set(next) {
      setStarted.resolve();
      await releaseSet.promise;
      stored = structuredClone(next);
    },
    async clear() { stored = null; },
    async getBlob() { return null; },
    async putBlob() {},
    async deleteBlob() {},
    onExternalChange(cb) {
      listener = cb;
      return () => { listener = null; };
    },
  };

  const store = new DocStore(adapter, structuredClone(stored), undefined, (_d, action) => { lastAction = action; });
  store.listenForExternalChanges();

  const replacement = createDefaultDoc(false);
  addDial(replacement, 'https://replace-inflight.example/', 'ReplaceInFlight');
  const replacePromise = store.replace(replacement);
  await setStarted.promise;
  listener(null);
  stored = null;
  releaseSet.resolve();
  await assert.rejects(() => replacePromise, (err) => err instanceof SaveConflictError);
  assert.equal(stored, null, 'cleared storage stays cleared after aborted in-flight replace');
  assert.equal(lastAction, 'cleared', 'aborted in-flight replace reports cleared action');
});

test('a newer replacement written after an external clear remains in memory', async () => {
  let stored = createDefaultDoc();
  let listener = null;
  const adapter = {
    async get() { return structuredClone(stored); },
    async set(next) {
      stored = structuredClone(next);
      listener?.(null);
      const replacement = createDefaultDoc();
      replacement.revision = next.revision + 1;
      replacement.writeNonce = 'other-tab-replacement';
      addDial(replacement, 'https://replacement.example/', 'Replacement');
      stored = replacement;
    },
    async clear() { stored = null; },
    async getBlob() { return null; },
    async putBlob() {},
    async deleteBlob() {},
    onExternalChange(cb) { listener = cb; return () => { listener = null; }; },
  };
  const store = new DocStore(adapter, structuredClone(stored));
  store.listenForExternalChanges();
  await assert.rejects(() => store.save((d) => addDial(d, 'https://local.example/', 'Local')), (err) => err instanceof SaveConflictError);
  assert.ok(store.get().dials.some((d) => d.title === 'Replacement'), 'newer replacement is adopted instead of resetting memory to defaults');
  assert.equal(store.get().dials.some((d) => d.title === 'Local'), false, 'the in-flight local save remains rejected');
});

test('external clear during post-write readBack window resets state, notifies cleared, and does not resurrect on follow-up save or replace', async () => {
  for (const mode of ['save', 'replace']) {
    let stored = createDefaultDoc();
    addDial(stored, 'https://before-clear.example/', 'BeforeClear');
    const staleReadBack = structuredClone(stored);
    let listener = null;
    let lastAction = null;
    let triggerClearOnNextGet = false;
    let armed = true;

    const adapter = {
      async get() {
        if (triggerClearOnNextGet) {
          triggerClearOnNextGet = false;
          stored = null;
          listener?.(null);
          return structuredClone(staleReadBack);
        }
        return stored ? structuredClone(stored) : null;
      },
      async set(doc) {
        stored = structuredClone(doc);
        if (armed) {
          armed = false;
          triggerClearOnNextGet = true;
        }
      },
      async clear() { stored = null; },
      async getBlob() { return null; },
      async putBlob() {},
      async deleteBlob() {},
      onExternalChange(cb) {
        listener = cb;
        return () => { listener = null; };
      },
    };

    const store = new DocStore(adapter, structuredClone(stored), undefined, (_d, action) => { lastAction = action; });
    store.listenForExternalChanges();

    if (mode === 'save') {
      await assert.rejects(
        () => store.save((d) => { addDial(d, 'https://during-save.example/', 'DuringSave'); }),
        (err) => err instanceof SaveConflictError,
      );
    } else {
      const replacement = createDefaultDoc(false);
      addDial(replacement, 'https://during-replace.example/', 'DuringReplace');
      await assert.rejects(
        () => store.replace(replacement),
        (err) => err instanceof SaveConflictError,
      );
    }

    assert.equal(lastAction, 'cleared', `${mode}: readBack-window clear notifies cleared`);
    assert.equal(store.get().dials.some((d) => d.title === 'BeforeClear'), false, `${mode}: in-memory doc resets to default`);
    await store.save((d) => { d.settings.theme = 'light'; });
    assert.equal(stored.dials.some((d) => d.title === 'BeforeClear'), false, `${mode}: follow-up save does not resurrect cleared dials`);
  }
});

test('external clear during readBack echoing in-flight writeNonce calls adapter.clear() in save and replace', async () => {
  for (const mode of ['save', 'replace']) {
    let stored = createDefaultDoc();
    addDial(stored, 'https://before.example/', 'Before');
    let listener = null;
    let lastAction = null;
    let clearCount = 0;
    let writtenSnap = null;
    let armed = true;

    const adapter = {
      async get() {
        if (writtenSnap) {
          const snap = structuredClone(writtenSnap);
          writtenSnap = null;
          stored = null;
          listener?.(null);
          return snap;
        }
        return stored ? structuredClone(stored) : null;
      },
      async set(doc) {
        stored = structuredClone(doc);
        if (armed) {
          armed = false;
          writtenSnap = structuredClone(doc);
        }
      },
      async clear() {
        clearCount += 1;
        stored = null;
      },
      async getBlob() { return null; },
      async putBlob() {},
      async deleteBlob() {},
      onExternalChange(cb) {
        listener = cb;
        return () => { listener = null; };
      },
    };

    const store = new DocStore(adapter, structuredClone(stored), undefined, (_d, action) => { lastAction = action; });
    store.listenForExternalChanges();

    if (mode === 'save') {
      await assert.rejects(
        () => store.save((d) => { addDial(d, 'https://in-flight.example/', 'InFlight'); }),
        (err) => err instanceof SaveConflictError,
      );
    } else {
      const replacement = createDefaultDoc(false);
      addDial(replacement, 'https://in-flight.example/', 'InFlight');
      await assert.rejects(
        () => store.replace(replacement),
        (err) => err instanceof SaveConflictError,
      );
    }

    assert.equal(clearCount, 1, `${mode}: matching in-flight writeNonce readBack triggers adapter.clear()`);
    assert.equal(stored, null, `${mode}: cleared storage stays null`);
    assert.equal(lastAction, 'cleared', `${mode}: notifies cleared`);
    assert.equal(store.get().dials.some((d) => d.title === 'InFlight'), false, `${mode}: in-flight write is not kept in memory`);
    assert.equal(store.get().dials.some((d) => d.title === 'Before'), false, `${mode}: pre-clear doc is not kept in memory`);
  }
});

test('lower-revision peer doc recreated after an external clear is adopted instead of discarded', async () => {
  for (const mode of ['save', 'replace']) {
    for (const window of ['set', 'readBack']) {
      let stored = createDefaultDoc();
      stored.revision = 5;
      stored.writeNonce = 'before-nonce';
      let listener = null;
      let lastAction = null;
      let fireInGet = false;
      let armed = true;

      const makeFreshPeer = () => {
        const fresh = createDefaultDoc(false);
        fresh.revision = 1;
        fresh.writeNonce = `peer-fresh-${mode}-${window}`;
        addDial(fresh, 'https://peer-fresh.example/', 'PeerFresh');
        return fresh;
      };

      const adapter = {
        async get() {
          if (fireInGet) {
            fireInGet = false;
            listener?.(null);
            const fresh = makeFreshPeer();
            stored = structuredClone(fresh);
            return fresh;
          }
          return stored ? structuredClone(stored) : null;
        },
        async set(next) {
          stored = structuredClone(next);
          if (armed) {
            armed = false;
            if (window === 'set') {
              listener?.(null);
              stored = makeFreshPeer();
            } else {
              fireInGet = true;
            }
          }
        },
        async clear() { stored = null; },
        async getBlob() { return null; },
        async putBlob() {},
        async deleteBlob() {},
        onExternalChange(cb) {
          listener = cb;
          return () => { listener = null; };
        },
      };

      const store = new DocStore(adapter, structuredClone(stored), undefined, (_d, action) => { lastAction = action; });
      store.listenForExternalChanges();

      if (mode === 'save') {
        await assert.rejects(
          () => store.save((d) => { addDial(d, 'https://local.example/', 'Local'); }),
          (err) => err instanceof SaveConflictError,
        );
      } else {
        const replacement = createDefaultDoc(false);
        addDial(replacement, 'https://local.example/', 'Local');
        await assert.rejects(
          () => store.replace(replacement),
          (err) => err instanceof SaveConflictError,
        );
      }

      assert.equal(lastAction, 'conflict', `${mode}/${window}: reports conflict when peer recreated doc after clear`);
      assert.equal(store.get().dials.some((d) => d.title === 'PeerFresh'), true, `${mode}/${window}: adopts peer fresh lower-revision doc`);
      assert.equal(store.get().dials.some((d) => d.title === 'Local'), false, `${mode}/${window}: rejects in-flight local write`);
    }
  }
});
