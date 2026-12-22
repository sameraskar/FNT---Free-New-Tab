import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEBUG_KEY,
  TIMINGS_KEY,
  TIMINGS_MAX_ENTRIES,
  finalizeBootTiming,
  markAuthoritativeReady,
  markFirstIconRender,
  markSnapshotPaint,
  markWallpaperReady,
  readStoredTimings,
  startBootTiming,
} from '../.test-build/boot-timing.js';
import { buildDiagnosticsText, detectBrowserFamily, snapshotByteSize } from '../.test-build/data/diagnostics.js';
import { createDefaultDoc } from '../.test-build/data/defaults.js';
import { SNAPSHOT_KEY } from '../.test-build/data/snapshot.js';

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    clear: () => map.clear(),
    key: (i) => [...map.keys()][i] ?? null,
    get length() { return map.size; },
    _map: map,
  };
}

async function withLocalStorage(storage, fn) {
  const prev = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true, writable: true });
  try {
    return await fn();
  } finally {
    if (prev) Object.defineProperty(globalThis, 'localStorage', prev);
    else delete globalThis.localStorage;
  }
}

test('diagnostics text scrubs all URLs, titles, personal data and device IDs', () => {
  const doc = createDefaultDoc(false);
  doc.deviceId = 'secret-device-id-999';
  doc.dials = [
    { id: 'd1', title: 'Private Bank Login', url: 'https://secret-bank.example/account', folderId: 'f1', position: 0, iconType: 'letter', createdAt: 1 },
    { id: 'd2', title: 'Medical Portal', url: 'http://health.private.example/records', folderId: null, position: 1, iconType: 'letter', createdAt: 2 },
  ];
  doc.folders = [{ id: 'f1', title: 'Sensitive Folder', position: 0 }];
  doc.notes = [{ id: 'n1', title: 'Secret Note Title', body: 'My private note body', updatedAt: 3 }];
  doc.todos = [
    { id: 't1', text: 'Call private doctor', done: false, position: 0, createdAt: 4 },
    { id: 't2', text: 'Completed personal task', done: true, position: 1, createdAt: 5 },
  ];
  doc.weatherCities = [{ id: 'w1', name: 'Hometown Secret City', latitude: 12.34, longitude: 56.78 }];
  doc.settings.customEngines = [{ id: 'c1', name: 'Intranet Search', urlTemplate: 'https://internal.corp/?q=%s', color: '#112233' }];

  const text = buildDiagnosticsText({
    doc,
    version: '1.1.0',
    schemaVersion: 2,
    browser: 'chromium',
    snapshotBytes: 4096,
    lastTiming: {
      kind: 'warm',
      recordedAt: '2026-12-22T12:00:00.000Z',
      pageStartMs: 0,
      snapshotPaintMs: 4.2,
      authoritativeReadyMs: 18.5,
      firstIconRenderMs: 7.1,
      wallpaperReadyMs: 2.3,
      fullLoadMs: 22.4,
    },
    storedTimings: { cold: [], warm: [] },
  });

  const forbidden = [
    'Private Bank Login',
    'secret-bank.example',
    'Medical Portal',
    'health.private.example',
    'Sensitive Folder',
    'Secret Note Title',
    'My private note body',
    'Call private doctor',
    'Completed personal task',
    'Hometown Secret City',
    'Intranet Search',
    'internal.corp',
    'secret-device-id-999',
    'http://',
    'https://',
  ];
  for (const leak of forbidden) {
    assert.equal(text.includes(leak), false, `diagnostics leaked "${leak}"`);
  }

  assert.match(text, /version: 1\.1\.0/);
  assert.match(text, /schemaVersion: 2/);
  assert.match(text, /browser: chromium/);
  assert.match(text, /dials=2 folders=1 notes=1 todos=2 todosOpen=1/);
  assert.match(text, /snapshotBytes: 4096/);
  assert.match(text, /snapshot=4\.2ms/);
  assert.match(text, /auth=18\.5ms/);
  assert.match(text, /icon=7\.1ms/);
  assert.match(text, /wp=2\.3ms/);
  assert.match(text, /full=22\.4ms/);
});

test('timings are not persisted when debug flag is off', async () => {
  const storage = createMemoryStorage();
  await withLocalStorage(storage, async () => {
    startBootTiming();
    markSnapshotPaint();
    markAuthoritativeReady();
    markFirstIconRender();
    markWallpaperReady();
    const entry = finalizeBootTiming('warm', 12.3);
    assert.equal(entry.kind, 'warm');
    assert.equal(typeof entry.snapshotPaintMs, 'number');
    assert.equal(typeof entry.authoritativeReadyMs, 'number');
    assert.equal(typeof entry.firstIconRenderMs, 'number');
    assert.equal(typeof entry.wallpaperReadyMs, 'number');
    assert.equal(storage.getItem(TIMINGS_KEY), null, 'nothing stored without fntDebug=1');
  });
});

test('debug timing storage caps cold and warm arrays to the last 10 entries each', async () => {
  const storage = createMemoryStorage();
  storage.setItem(DEBUG_KEY, '1');
  await withLocalStorage(storage, async () => {
    for (let i = 1; i <= 15; i += 1) {
      startBootTiming();
      finalizeBootTiming('cold', i * 10);
    }
    for (let i = 1; i <= 14; i += 1) {
      startBootTiming();
      finalizeBootTiming('warm', i);
    }
    const stored = readStoredTimings();
    assert.equal(stored.cold.length, TIMINGS_MAX_ENTRIES);
    assert.equal(stored.warm.length, TIMINGS_MAX_ENTRIES);
    assert.deepEqual(stored.cold.map((e) => e.fullLoadMs), [60, 70, 80, 90, 100, 110, 120, 130, 140, 150]);
    assert.deepEqual(stored.warm.map((e) => e.fullLoadMs), [5, 6, 7, 8, 9, 10, 11, 12, 13, 14]);
  });
});

test('corrupt stored timings JSON recovers cleanly without throwing', async () => {
  const storage = createMemoryStorage();
  storage.setItem(TIMINGS_KEY, '{not valid json');
  await withLocalStorage(storage, async () => {
    assert.deepEqual(readStoredTimings(), { cold: [], warm: [] });
  });
});

test('snapshotByteSize measures UTF-8 bytes and browser family detection handles Firefox and Chromium', () => {
  const storage = createMemoryStorage();
  storage.setItem(SNAPSHOT_KEY, '{"a":"é"}');
  assert.equal(snapshotByteSize(storage), 10);
  assert.equal(detectBrowserFamily('Mozilla/5.0 Firefox/130.0', false), 'firefox');
  assert.equal(detectBrowserFamily('Mozilla/5.0 Chrome/130.0', false), 'chromium');
  assert.equal(detectBrowserFamily('UnknownAgent', false), 'unknown');
});
