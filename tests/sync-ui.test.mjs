import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'https://newtab.test/newtab.html',
  pretendToBeVisual: true,
});

const globalProps = [
  'window', 'document', 'HTMLElement', 'Element', 'Node', 'Event', 'KeyboardEvent',
  'MouseEvent', 'getComputedStyle', 'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLSelectElement',
];
function bindDom() {
  for (const key of globalProps) {
    if (dom.window[key] === undefined) continue;
    try {
      Object.defineProperty(globalThis, key, { value: dom.window[key], configurable: true, writable: true });
    } catch {
      /* read-only */
    }
  }
  globalThis.window = dom.window;
}

after(() => {
  document?.body?.replaceChildren?.();
});

function waitFor(pred, timeout = 2500, label = 'condition') {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      const val = pred();
      if (val) return resolve(val);
      if (Date.now() - start > timeout) return reject(new Error(`Timed out waiting for ${label}`));
      setTimeout(tick, 15);
    };
    tick();
  });
}

function makeChromeMock(localStore, sessionStore, perms = { grantOrigin: true }) {
  return {
    runtime: { id: 'test-ext', getURL: (p) => `https://newtab.test/${p}` },
    storage: {
      local: {
        get: async (k) => (typeof k === 'string' ? (k in localStore ? { [k]: structuredClone(localStore[k]) } : {}) : structuredClone(localStore)),
        set: async (obj) => { Object.assign(localStore, structuredClone(obj)); },
        remove: async (k) => { delete localStore[k]; },
      },
      session: {
        get: async (k) => (typeof k === 'string' ? (k in sessionStore ? { [k]: structuredClone(sessionStore[k]) } : {}) : structuredClone(sessionStore)),
        set: async (obj) => { Object.assign(sessionStore, structuredClone(obj)); },
        remove: async (k) => { delete sessionStore[k]; },
      },
    },
    permissions: {
      contains: async () => false,
      request: async () => perms.grantOrigin,
    },
  };
}

const { createDefaultDoc } = await import('../.test-build/data/defaults.js');
const { buildSyncSection, WEBDAV_PRESETS } = await import('../.test-build/ui/sync-settings.js');
const { clearRememberedSyncKey } = await import('../.test-build/sync/state.js');
const { clearWebDavConfig, saveWebDavConfig } = await import('../.test-build/sync/webdav.js');

async function withSyncUiEnv(perms, fetchFn, fn) {
  const prevWin = new Map(globalProps.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  const prevChrome = Object.getOwnPropertyDescriptor(globalThis, 'chrome');
  const prevFetch = Object.getOwnPropertyDescriptor(globalThis, 'fetch');
  bindDom();
  const localStore = {};
  const sessionStore = {};
  globalThis.chrome = makeChromeMock(localStore, sessionStore, perms);
  if (fetchFn) globalThis.fetch = fetchFn;
  try {
    await fn({ localStore, sessionStore });
  } finally {
    await clearRememberedSyncKey();
    await clearWebDavConfig();
    document.body.replaceChildren();
    if (prevChrome) Object.defineProperty(globalThis, 'chrome', prevChrome);
    else delete globalThis.chrome;
    if (prevFetch) Object.defineProperty(globalThis, 'fetch', prevFetch);
    else delete globalThis.fetch;
    for (const [k, d] of prevWin) {
      if (d) Object.defineProperty(globalThis, k, d);
      else delete globalThis[k];
    }
  }
}

test('F-18 and F-19 and F-21: WebDAV presets, steps, error persistence, and no plaintext password in DOM value', async () => {
  await withSyncUiEnv(
    { grantOrigin: true },
    async () => new Response('', { status: 401 }),
    async ({ localStore }) => {
      await clearRememberedSyncKey();
      await clearWebDavConfig();
      document.body.replaceChildren();

      let doc = createDefaultDoc(false);
      const section = buildSyncSection({
        getDoc: () => doc,
        replaceDoc: async (next) => { doc = next; return true; },
        rerenderAll: () => undefined,
      });
      document.body.append(section);

      // F-19: Koofr preselected, exact prefilled URL, numbered steps, links open in new tab.
      const provider = await waitFor(() => section.querySelector('select[aria-label="WebDAV provider"]'), 2000, 'provider select');
      assert.equal(provider.value, 'koofr');
      const urlInput = section.querySelector('input[aria-label="WebDAV file URL"]');
      assert.equal(urlInput.value, WEBDAV_PRESETS.koofr.defaultUrl);
      assert.equal(urlInput.value, 'https://app.koofr.net/dav/Koofr/free-new-tab-sync.json');
      const stepsText = section.querySelector('[data-role="webdav-steps"]').textContent;
      assert.match(stepsText, /Free New Tab/);
      assert.match(stepsText, /normal password will not work/i);
      const links = [...section.querySelectorAll('[data-role="webdav-steps"] a')];
      assert.ok(links.length >= 2);
      for (const a of links) {
        assert.equal(a.getAttribute('target'), '_blank');
        assert.match(a.getAttribute('rel') ?? '', /noopener/);
      }

      // Typing credentials and switching provider preserves username/password and updates unedited URL.
      const userInput = section.querySelector('input[aria-label="WebDAV username"]');
      const passInput = section.querySelector('input[aria-label="WebDAV app password"]');
      userInput.value = 'alice@koofr.eu';
      userInput.dispatchEvent(new dom.window.Event('input'));
      passInput.value = 'app-pass-xyz';
      passInput.dispatchEvent(new dom.window.Event('input'));

      provider.value = 'nextcloud';
      provider.dispatchEvent(new dom.window.Event('change'));
      assert.equal(urlInput.value, WEBDAV_PRESETS.nextcloud.defaultUrl);
      assert.equal(userInput.value, 'alice@koofr.eu');
      assert.equal(passInput.value, 'app-pass-xyz');

      // Hand-editing URL prevents provider switch from overwriting it.
      urlInput.value = 'https://custom.example.org/dav/my-sync.json';
      urlInput.dispatchEvent(new dom.window.Event('input'));
      provider.value = 'other';
      provider.dispatchEvent(new dom.window.Event('change'));
      assert.equal(urlInput.value, 'https://custom.example.org/dav/my-sync.json');

      // F-18: Enable WebDAV with 401 keeps error visible after render and keeps webdavEnabled false.
      const enableBtn = [...section.querySelectorAll('button')].find((b) => b.textContent === 'Enable WebDAV');
      enableBtn.click();
      const alertEl = await waitFor(
        () => {
          const el = section.querySelector('[data-route="webdav"] [role="alert"]');
          return el && /app password/i.test(el.textContent ?? '') ? el : null;
        },
        2000,
        'WebDAV 401 error persists',
      );
      assert.match(alertEl.textContent, /app password/i);
      assert.equal(localStore['sync.state.v1']?.webdavEnabled ?? false, false, 'WebDAV stays disabled on probe failure');

      // F-21: Saved app password is never written into the HTML value attribute.
      await saveWebDavConfig({
        url: 'https://custom.example.org/dav/my-sync.json',
        username: 'alice@koofr.eu',
        appPassword: 'super-secret-stored-password',
      });
      document.body.replaceChildren();
      const section2 = buildSyncSection({
        getDoc: () => doc,
        replaceDoc: async (next) => { doc = next; return true; },
        rerenderAll: () => undefined,
      });
      document.body.append(section2);
      const pass2 = await waitFor(() => section2.querySelector('input[aria-label="WebDAV app password"]'), 2000, 'reopened pass input');
      assert.equal(pass2.getAttribute('value'), null, 'no plaintext password in DOM value attribute');
      assert.equal(pass2.value, '');
      assert.match(pass2.placeholder, /Saved/i);
    },
  );
});
