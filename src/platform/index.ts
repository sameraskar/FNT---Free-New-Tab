export type PermName = 'bookmarks' | 'history' | 'management' | 'topSites';

declare const browser: any;
declare const chrome: any;

function platform(): any {
  const g = globalThis as any;
  if (g.browser?.runtime) return g.browser;
  if (g.chrome?.runtime) return g.chrome;
  return null;
}

export const api: any = new Proxy({} as Record<string, unknown>, {
  get(_target, prop) {
    const host = platform();
    const value = host?.[prop as string];
    return typeof value === 'function' ? value.bind(host) : value;
  },
  has(_target, prop) {
    return prop in (platform() ?? {});
  },
});

export const isFirefox = (): boolean => {
  const g = globalThis as any;
  // Firefox exposes both `browser` and `chrome`, and the chrome side there does
  // have getPlatformInfo, so that test was always false. Only Firefox has
  // runtime.getBrowserInfo; the user agent covers a page without the polyfill.
  if (typeof g.browser?.runtime?.getBrowserInfo === 'function') return true;
  return /firefox/i.test(g.navigator?.userAgent ?? '');
};

// Granted permissions are remembered for this page: every panel open asks, and
// the answer only changes when this page requests a permission itself.
const granted = new Map<PermName, boolean>();

export async function hasPermission(name: PermName): Promise<boolean> {
  const cached = granted.get(name);
  if (cached !== undefined) return cached;
  if (!api?.permissions?.contains) return false;
  try {
    const result = Boolean(await api.permissions.contains({ permissions: [name] }));
    granted.set(name, result);
    return result;
  } catch {
    return false;
  }
}

export async function requestPermission(name: PermName): Promise<boolean> {
  if (!api?.permissions?.request) return false;
  try {
    const result = Boolean(await api.permissions.request({ permissions: [name] }));
    granted.set(name, result);
    return result;
  } catch {
    return false;
  }
}

export function faviconUrl(url: string, size = 64): string | null {
  // Firefox has no `favicon` permission or `_favicon` endpoint: a candidate built
  // from it would never resolve there, so never offer it on that browser.
  if (isFirefox()) return null;
  if (!api?.runtime?.getURL || !api.runtime.id) return null;
  try {
    return api.runtime.getURL(`/_favicon/?pageUrl=${encodeURIComponent(url)}&size=${size}`);
  } catch {
    return null;
  }
}

export function openUrl(url: string): void {
  if (api?.tabs?.create) void api.tabs.create({ url });
  else window.open(url, '_blank', 'noopener');
}

export function downloadText(filename: string, text: string, mime = 'application/json'): void {
  const blob = new Blob([text], { type: mime });
  const href = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = href;
  a.download = filename;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(href), 30_000);
}

export async function notifyBackground(type: string, payload?: unknown): Promise<void> {
  if (!api?.runtime?.sendMessage) return;
  try {
    await api.runtime.sendMessage({ type, payload });
  } catch {
    /* background not available (dev page) */
  }
}
