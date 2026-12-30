import { faviconUrl } from '../platform/index';

export interface IconCandidate {
  url: string;
  source: 'favicon.ico' | 'apple-touch-icon' | 'browser';
}

export function originOf(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export function iconCandidates(rawUrl: string, browserSrc: string | null): IconCandidate[] {
  const origin = originOf(rawUrl);
  if (!origin) return [];
  const list: IconCandidate[] = [
    { url: `${origin}/favicon.ico`, source: 'favicon.ico' },
    { url: `${origin}/apple-touch-icon.png`, source: 'apple-touch-icon' },
    { url: `${origin}/apple-touch-icon-precomposed.png`, source: 'apple-touch-icon' },
  ];
  if (browserSrc) list.push({ url: browserSrc, source: 'browser' });
  return list;
}

const TIMEOUT_MS = 1200;

function probesIconsHere(): boolean {
  return typeof Image === 'function' && typeof navigator !== 'undefined' && !/jsdom/i.test(navigator.userAgent ?? '');
}

function probe(src: string): Promise<boolean> {
  return new Promise((resolve) => {
    const img = new Image();
    const done = (ok: boolean) => {
      img.onload = null;
      img.onerror = null;
      resolve(ok);
    };
    const timer = setTimeout(() => done(false), TIMEOUT_MS);
    img.onload = () => {
      clearTimeout(timer);
      done(true);
    };
    img.onerror = () => {
      clearTimeout(timer);
      done(false);
    };
    img.src = src;
  });
}

const resolved = new Map<string, string | null>();
const pending = new Map<string, Promise<string | null>>();

export function clearIconCache(): void {
  resolved.clear();
  pending.clear();
}

async function resolve(rawUrl: string, skipFaviconIco = false): Promise<string | null> {
  if (!probesIconsHere()) return null;
  const candidates = iconCandidates(rawUrl, faviconUrl(rawUrl, 64));
  for (const candidate of candidates) {
    if (candidate.source === 'browser') continue;
    if (skipFaviconIco && candidate.source === 'favicon.ico') continue;
    if (await probe(candidate.url)) return candidate.url;
  }
  const browserSrc = candidates.find((c) => c.source === 'browser')?.url;
  if (!browserSrc) return null;
  // The browser's favicon service paints a generic globe when it has nothing.
  // Load it through a real <img> and inspect its pixels so a globe can never win over a letter tile.
  const img = new Image();
  await new Promise<void>((done) => {
    const finish = () => done();
    const timer = setTimeout(finish, TIMEOUT_MS);
    img.onload = () => { clearTimeout(timer); finish(); };
    img.onerror = () => { clearTimeout(timer); finish(); };
    img.src = browserSrc;
  });
  if (!img.naturalWidth) return null;
  return isGenericPlaceholder(img) ? null : browserSrc;
}

export function isGenericPlaceholder(img: HTMLImageElement): boolean {
  try {
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    const context = canvas.getContext('2d');
    if (!context) return false;
    context.drawImage(img, 0, 0);
    const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
    let opaque = 0;
    let midGrey = 0;
    let minLum = 255;
    let maxLum = 0;
    for (let i = 0; i < data.length; i += 4) {
      const [r, g, b, a] = [data[i], data[i + 1], data[i + 2], data[i + 3]];
      if (a < 24) continue;
      opaque += 1;
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      if (lum < minLum) minLum = lum;
      if (lum > maxLum) maxLum = lum;
      const isLowChroma = Math.max(r, g, b) - Math.min(r, g, b) <= 12;
      const isChromeLightGlobe = lum >= 90 && lum <= 112 && b >= r;
      const isClassicMidGrey = lum >= 135 && lum <= 190;
      const isChromeDarkGlobe = lum >= 226 && lum <= 242 && b >= r;
      if (isLowChroma && (isChromeLightGlobe || isClassicMidGrey || isChromeDarkGlobe)) midGrey += 1;
    }
    return opaque > 0 && midGrey / opaque > 0.9 && maxLum - minLum <= 35;
  } catch {
    return false;
  }
}

export function resolveDialIcon(rawUrl: string, opts?: { skipFaviconIco?: boolean }): Promise<string | null> {
  if (resolved.has(rawUrl)) return Promise.resolve(resolved.get(rawUrl) ?? null);
  const running = pending.get(rawUrl);
  if (running) return running;
  const task = resolve(rawUrl, Boolean(opts?.skipFaviconIco)).then((src) => {
    resolved.set(rawUrl, src);
    pending.delete(rawUrl);
    return src;
  });
  pending.set(rawUrl, task);
  return task;
}

export function initialIconSrc(rawUrl: string): string | null {
  const origin = originOf(rawUrl);
  return origin ? `${origin}/favicon.ico` : null;
}
