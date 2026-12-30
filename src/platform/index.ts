export type PermName = 'bookmarks' | 'history' | 'management' | 'topSites';

export function extensionApi(capability?: string): any {
  const g = globalThis as Record<string, any>;
  if (capability) {
    if (g.browser?.[capability]) return g.browser;
    if (g.chrome?.[capability]) return g.chrome;
    return null;
  }
  if (g.browser?.runtime || g.browser?.storage) return g.browser;
  if (g.chrome?.runtime || g.chrome?.storage) return g.chrome;
  return g.browser ?? g.chrome ?? null;
}

function platform(): any {
  return extensionApi('runtime');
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
  if (typeof g.browser?.runtime?.getBrowserInfo === 'function') return true;
  return /firefox/i.test(g.navigator?.userAgent ?? '');
};

// No cache: a permission revoked in the browser's extension page must be seen
// on the next check, not remembered for the life of this tab.
export async function hasPermission(name: PermName): Promise<boolean> {
  if (!api?.permissions?.contains) return false;
  try {
    return Boolean(await api.permissions.contains({ permissions: [name] }));
  } catch {
    return false;
  }
}

export async function requestPermission(name: PermName): Promise<boolean> {
  if (!api?.permissions?.request) return false;
  try {
    return Boolean(await api.permissions.request({ permissions: [name] }));
  } catch {
    return false;
  }
}

export function originPatternFor(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    if (parsed.username || parsed.password) return null;
    if (!parsed.hostname || parsed.hostname.includes('*')) return null;
    return `${parsed.protocol}//${parsed.hostname}/*`;
  } catch {
    return null;
  }
}

export async function hasOriginPermission(rawUrl: string): Promise<boolean> {
  const pattern = originPatternFor(rawUrl);
  if (!pattern || !api?.permissions?.contains) return false;
  try {
    return Boolean(await api.permissions.contains({ origins: [pattern] }));
  } catch {
    return false;
  }
}

export async function requestOriginPermission(rawUrl: string): Promise<boolean> {
  const pattern = originPatternFor(rawUrl);
  if (!pattern || !api?.permissions?.request) return false;
  try {
    return Boolean(await api.permissions.request({ origins: [pattern] }));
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
  let safe: string | null = null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') safe = parsed.href;
  } catch {
    safe = null;
  }
  if (!safe) return;
  if (api?.tabs?.create) void Promise.resolve(api.tabs.create({ url: safe })).catch(() => undefined);
  else window.open(safe, '_blank', 'noopener');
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
  const revokeTimer = setTimeout(() => URL.revokeObjectURL(href), 30_000);
  (revokeTimer as unknown as { unref?: () => void }).unref?.();
}

export async function notifyBackground(type: string, payload?: unknown): Promise<void> {
  if (!api?.runtime?.sendMessage) return;
  try {
    await api.runtime.sendMessage({ type, payload });
  } catch {
    /* background not available (dev page) */
  }
}
