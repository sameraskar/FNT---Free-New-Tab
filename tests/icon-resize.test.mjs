import { test } from 'node:test';
import assert from 'node:assert/strict';

/**
 * `resizeIconDataUrl` lives on the UI side (canvas/DOM) specifically so
 * `data/icon-import.ts` can stay free of it. It follows the same jsdom-detection
 * convention `ui/icons.ts`'s `probesIconsHere` already uses: jsdom's
 * `getContext('2d')` doesn't throw, it just logs an "unimplemented feature"
 * warning and returns null, so this file controls `navigator.userAgent`
 * directly rather than relying on canvas mocking to exercise both paths
 * deterministically and without ever triggering that jsdom warning.
 */

async function withFakeEnv({ jsdomUserAgent, imageBehavior }, fn) {
  const originalDocument = globalThis.document;
  const originalImage = globalThis.Image;
  const originalNavigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const toDataURLCalls = [];
  const fakeCanvas = {
    width: 0,
    height: 0,
    getContext: () => ({ drawImage() {} }),
    toDataURL: () => {
      toDataURLCalls.push(true);
      return 'data:image/png;base64,RESIZED';
    },
  };
  globalThis.document = { createElement: () => fakeCanvas };
  Object.defineProperty(globalThis, 'navigator', {
    value: { userAgent: jsdomUserAgent ? 'Mozilla/5.0 (jsdom)' : 'Mozilla/5.0 (real browser)' },
    configurable: true,
    writable: true,
  });
  function FakeImage() {
    this.naturalWidth = 256;
    this.naturalHeight = 256;
  }
  Object.defineProperty(FakeImage.prototype, 'src', {
    set() {
      queueMicrotask(() => {
        if (imageBehavior === 'load') this.onload?.();
        else if (imageBehavior === 'error') this.onerror?.();
        // imageBehavior === 'hang': never calls onload/onerror.
      });
    },
  });
  globalThis.Image = FakeImage;
  try {
    return await fn({ toDataURLCalls });
  } finally {
    globalThis.document = originalDocument;
    globalThis.Image = originalImage;
    if (originalNavigatorDescriptor) Object.defineProperty(globalThis, 'navigator', originalNavigatorDescriptor);
    else delete globalThis.navigator;
  }
}

test('under jsdom (as detected by its user agent): resolves immediately with the original data URL, canvas is never touched', async () => {
  const { resizeIconDataUrl } = await import('../.test-build/ui/wallpaper.js');
  const original = 'data:image/png;base64,ORIGINAL';
  await withFakeEnv({ jsdomUserAgent: true, imageBehavior: 'hang' }, async ({ toDataURLCalls }) => {
    const result = await resizeIconDataUrl(original);
    assert.equal(result, original, 'kept the original without waiting on an Image event');
    assert.equal(toDataURLCalls.length, 0, 'canvas.getContext/toDataURL were never reached under jsdom');
  });
});

test('in a real browser and the image decodes: returns the resized canvas output', async () => {
  const { resizeIconDataUrl } = await import('../.test-build/ui/wallpaper.js');
  await withFakeEnv({ jsdomUserAgent: false, imageBehavior: 'load' }, async ({ toDataURLCalls }) => {
    const result = await resizeIconDataUrl('data:image/png;base64,ORIGINAL');
    assert.equal(result, 'data:image/png;base64,RESIZED');
    assert.equal(toDataURLCalls.length, 1);
  });
});

test('in a real browser, the image fails to decode: falls back to the original data URL', async () => {
  const { resizeIconDataUrl } = await import('../.test-build/ui/wallpaper.js');
  const original = 'data:image/png;base64,ORIGINAL';
  await withFakeEnv({ jsdomUserAgent: false, imageBehavior: 'error' }, async () => {
    const result = await resizeIconDataUrl(original);
    assert.equal(result, original);
  });
});
