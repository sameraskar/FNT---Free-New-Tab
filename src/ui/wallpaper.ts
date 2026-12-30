import type { Settings } from '../types';
import type { StorageAdapter } from '../data/store';
import { MAX_ICON_DATA_URL_CHARS, MAX_ICON_DIMENSION } from '../data/icon-cap';
import { markWallpaperReady } from '../boot-timing';

export interface Preset {
  id: string;
  name: string;
  file: string;
  swatch: string;
  avgColor: string;
}

export interface GradientDef {
  id: string;
  name: string;
  css: string;
  avgColor: string;
}

export const PRESETS: Preset[] = [
  { id: 'quiet-dusk', name: 'Quiet dusk', file: 'wallpapers/quiet-dusk.svg', swatch: 'linear-gradient(160deg,#1b2430,#101317)', avgColor: '#161c24' },
  { id: 'slate-horizon', name: 'Slate horizon', file: 'wallpapers/slate-horizon.svg', swatch: 'linear-gradient(170deg,#2a3138,#14171a)', avgColor: '#1f2429' },
  { id: 'moss-light', name: 'Moss light', file: 'wallpapers/moss-light.svg', swatch: 'linear-gradient(150deg,#20302a,#101614)', avgColor: '#18231f' },
  { id: 'ember-ridge', name: 'Ember ridge', file: 'wallpapers/ember-ridge.svg', swatch: 'linear-gradient(155deg,#32221d,#141010)', avgColor: '#231917' },
  { id: 'tide', name: 'Tide', file: 'wallpapers/tide.svg', swatch: 'linear-gradient(165deg,#1b2a33,#0e1418)', avgColor: '#151f26' },
  { id: 'paper-night', name: 'Paper night', file: 'wallpapers/paper-night.svg', swatch: 'linear-gradient(180deg,#1d1f22,#111315)', avgColor: '#17191b' },
];

export const GRADIENTS: GradientDef[] = [
  { id: 'accent-fade', name: 'Accent fade', css: 'linear-gradient(150deg,#12305c 0%,#121417 62%)', avgColor: '#12223a' },
  { id: 'deep-sea', name: 'Deep sea', css: 'linear-gradient(160deg,#0d2b2f 0%,#121417 70%)', avgColor: '#102023' },
  { id: 'clay', name: 'Clay', css: 'linear-gradient(140deg,#3a2622 0%,#121417 68%)', avgColor: '#261d1d' },
  { id: 'violet-hush', name: 'Violet hush', css: 'linear-gradient(150deg,#2a1d3a 0%,#121417 66%)', avgColor: '#1e1929' },
  { id: 'graphite', name: 'Graphite', css: 'linear-gradient(135deg,#24272b 0%,#0e1013 80%)', avgColor: '#191c1f' },
];

export function averageColorForWallpaper(
  wp: Settings['wallpaper'],
  flags?: Pick<Settings, 'dailyWallpaper' | 'randomWallpaper'>,
): string {
  if (wp.mode === 'color') return wp.color || '#121417';
  if (wp.mode === 'preset') {
    let presetId = wp.presetId;
    if (flags?.dailyWallpaper) presetId = presetForDate().id;
    if (flags?.randomWallpaper) presetId = randomPreset().id;
    return (PRESETS.find((p) => p.id === presetId) ?? PRESETS[0]).avgColor;
  }
  if (wp.mode === 'gradient') {
    return (GRADIENTS.find((g) => g.id === wp.gradientId) ?? GRADIENTS[0]).avgColor;
  }
  return wp.avgColor || wp.color || '#121417';
}

export function computeAverageColor(source: CanvasImageSource): string {
  if (typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent ?? '')) return '#121417';
  try {
    const canvas = document.createElement('canvas');
    canvas.width = 8;
    canvas.height = 8;
    const ctx = canvas.getContext('2d');
    if (!ctx) return '#121417';
    ctx.drawImage(source, 0, 0, 8, 8);
    const { data } = ctx.getImageData(0, 0, 8, 8);
    let r = 0;
    let g = 0;
    let b = 0;
    let count = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] < 16) continue;
      r += data[i];
      g += data[i + 1];
      b += data[i + 2];
      count += 1;
    }
    if (count === 0) return '#121417';
    const hex = (n: number) => Math.max(0, Math.min(255, Math.round(n / count))).toString(16).padStart(2, '0');
    return `#${hex(r)}${hex(g)}${hex(b)}`;
  } catch {
    return '#121417';
  }
}

export function selectRotatedWallpaperKey(wp: Settings['wallpaper'], now = Date.now()): string | null {
  const interval = wp.rotateIntervalMinutes ?? 0;
  if (interval <= 0) return null;
  const pool = (wp.storedKeys ?? []).filter((k) => k.length > 0);
  if (pool.length < 2) return null;
  const last = wp.lastRotatedAt ?? 0;
  if (now - last < interval * 60_000) return null;
  const currentIdx = wp.imageKey ? pool.indexOf(wp.imageKey) : -1;
  return pool[(currentIdx + 1) % pool.length];
}

export function presetForDate(date = new Date()): Preset {
  const day = Math.floor(date.getTime() / 86_400_000);
  return PRESETS[day % PRESETS.length];
}

let sessionRandom: Preset | null = null;
export function randomPreset(): Preset {
  if (!sessionRandom) sessionRandom = PRESETS[Math.floor(Math.random() * PRESETS.length)];
  return sessionRandom;
}

let objectUrlCache: Map<string, string> = new Map();
let wallpaperApplySeq = 0;

export function revokeWallpaperUrl(key: string): void {
  const url = objectUrlCache.get(key);
  if (url) {
    try {
      URL.revokeObjectURL(url);
    } catch {
      /* ignore */
    }
    objectUrlCache.delete(key);
  }
}

export function resolveSyncWallpaper(settings: Settings): { image?: string; color?: string } | null {
  const wp = settings.wallpaper;
  const mode = wp.mode;
  let presetId = wp.presetId;

  if (mode === 'preset' && settings.dailyWallpaper) {
    presetId = presetForDate().id;
  }
  if (mode === 'preset' && settings.randomWallpaper) {
    presetId = randomPreset().id;
  }

  if (mode === 'preset') {
    const preset = PRESETS.find((p) => p.id === presetId) ?? PRESETS[0];
    return { image: `url("${preset.file}")` };
  }
  if (mode === 'gradient') {
    const g = GRADIENTS.find((x) => x.id === wp.gradientId) ?? GRADIENTS[0];
    return { image: g.css };
  }
  if (mode === 'color') {
    return { color: wp.color || '#121417' };
  }
  if (mode === 'image' && wp.imageKey) {
    const cached = objectUrlCache.get(wp.imageKey);
    if (cached) return { image: `url("${cached}")` };
    return null;
  }
  return { color: wp.color || '#121417' };
}

export async function resolveWallpaperBackground(
  settings: Settings,
  adapter: StorageAdapter,
): Promise<{ image?: string; color?: string }> {
  const sync = resolveSyncWallpaper(settings);
  if (sync) return sync;
  const wp = settings.wallpaper;
  if (wp.mode === 'image' && wp.imageKey) {
    const blob = await adapter.getBlob(wp.imageKey);
    if (blob) {
      const url = URL.createObjectURL(blob);
      objectUrlCache.set(wp.imageKey, url);
      return { image: `url("${url}")` };
    }
  }
  return { color: wp.color || '#121417' };
}

export async function applyWallpaper(settings: Settings, adapter: StorageAdapter): Promise<void> {
  const seq = ++wallpaperApplySeq;
  const root = document.getElementById('wallpaper');
  if (!root) return;
  const layer = root.querySelector<HTMLElement>('.wp-layer');
  const dim = root.querySelector<HTMLElement>('.wp-dim');
  if (!layer || !dim) return;
  // First paint uses the stored average colour synchronously before any IndexedDB blob resolves.
  const avgColor = averageColorForWallpaper(settings.wallpaper, settings);
  root.dataset.wallpaperMode = settings.wallpaper.mode;
  root.style.backgroundColor = avgColor;
  layer.style.backgroundColor = avgColor;
  layer.style.filter = settings.wallpaper.blur > 0 ? `blur(${settings.wallpaper.blur}px)` : 'none';
  dim.style.opacity = String(settings.wallpaper.dim / 100);

  // Solid, gradient, preset, and cached image wallpapers paint synchronously with zero IndexedDB hit.
  const sync = resolveSyncWallpaper(settings);
  if (sync) {
    const flatColor = !sync.image;
    root.dataset.wallpaperFlat = String(flatColor);
    layer.style.backgroundImage = flatColor ? 'none' : (sync.image as string);
    layer.style.backgroundColor = sync.color ?? avgColor;
    markWallpaperReady();
    return;
  }

  // Defer IndexedDB wallpaper blob read off frame 1 so it never blocks dials
  // or contends with the authoritative chrome.storage.local read.
  await new Promise((r) => setTimeout(r, 0));
  if (seq !== wallpaperApplySeq) return;
  const resolved = await resolveWallpaperBackground(settings, adapter);
  if (seq !== wallpaperApplySeq) return;
  const flatColor = !resolved.image;
  root.dataset.wallpaperFlat = String(flatColor);
  layer.style.backgroundImage = flatColor ? 'none' : (resolved.image as string);
  layer.style.backgroundColor = resolved.color ?? avgColor;
  markWallpaperReady();
}

export async function compressImage(file: File): Promise<Blob> {
  const bitmap = await createImageBitmap(file);
  try {
    const maxW = 1920;
    const scale = Math.min(1, maxW / bitmap.width);
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas not available');
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (blob) => (blob ? resolve(blob) : reject(new Error('Could not compress image'))),
        'image/jpeg',
        0.82,
      );
    });
  } finally {
    bitmap.close?.();
  }
}

function encodeSquareWithinCap(
  source: CanvasImageSource,
  srcW: number,
  srcH: number,
  targetSize: number,
  maxChars = MAX_ICON_DATA_URL_CHARS,
): string {
  const side = Math.min(srcW, srcH);
  const sx = (srcW - side) / 2;
  const sy = (srcH - side) / 2;
  const sizes = [targetSize, 96, 64, 48].filter((s, i, arr) => s > 0 && s <= targetSize && arr.indexOf(s) === i);
  let last = '';
  for (const dim of sizes) {
    const canvas = document.createElement('canvas');
    canvas.width = dim;
    canvas.height = dim;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas not available');
    ctx.drawImage(source, sx, sy, side, side, 0, 0, dim, dim);
    const png = canvas.toDataURL('image/png');
    if (png.length <= maxChars) return png;
    last = png;
    const webp = canvas.toDataURL('image/webp', 0.8);
    if (webp.length <= maxChars) return webp;
    const jpeg = canvas.toDataURL('image/jpeg', 0.78);
    if (jpeg.length <= maxChars) return jpeg;
    last = jpeg;
  }
  return last;
}

export async function compressIcon(file: File): Promise<string> {
  const bitmap = await createImageBitmap(file);
  try {
    const encoded = encodeSquareWithinCap(bitmap, bitmap.width, bitmap.height, MAX_ICON_DIMENSION);
    if (encoded.length > MAX_ICON_DATA_URL_CHARS) {
      throw new Error('Could not shrink this icon under the size limit.');
    }
    return encoded;
  } finally {
    bitmap.close?.();
  }
}

const ICON_RESIZE_TARGET = MAX_ICON_DIMENSION;
/** Safety ceiling only -- in a real browser, decoding a small inline data URL is
 * fast; this exists so a stuck decode can never hang an import. */
const ICON_RESIZE_TIMEOUT_MS = 2000;

/** Same jsdom-detection convention as `ui/icons.ts`'s `probesIconsHere`: jsdom's
 * `getContext('2d')` doesn't throw, it logs an unimplemented-feature warning and
 * returns null, so this must be ruled out before ever calling it, not caught after. */
function canvasResizeAvailable(): boolean {
  if (typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent ?? '')) return false;
  try {
    return Boolean(document.createElement('canvas').getContext('2d'));
  } catch {
    return false;
  }
}

/**
 * Decodes and re-encodes a downloaded icon (a data: URL) to the same capped
 * thumbnail size and approach as `compressIcon`, for icons that arrive as raw
 * downloaded bytes rather than a `File`. Injected into `data/icon-import.ts` as
 * its `resize` option, so that module can stay free of DOM/canvas code.
 *
 * Falls back to the original data URL -- never throws and never hangs -- when
 * this environment cannot draw to a canvas (for example, a test runner's DOM
 * with no canvas backend), when decoding fails, or if nothing happens within
 * the safety timeout.
 */
export function resizeIconDataUrl(dataUrl: string, size = ICON_RESIZE_TARGET): Promise<string> {
  if (!canvasResizeAvailable()) return Promise.resolve(dataUrl);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: string) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const timer = setTimeout(() => finish(dataUrl), ICON_RESIZE_TIMEOUT_MS);
    try {
      const img = new Image();
      img.onload = () => {
        clearTimeout(timer);
        try {
          if (!img.naturalWidth || !img.naturalHeight) {
            finish(dataUrl);
            return;
          }
          finish(encodeSquareWithinCap(img, img.naturalWidth, img.naturalHeight, size));
        } catch {
          finish(dataUrl);
        }
      };
      img.onerror = () => {
        clearTimeout(timer);
        finish(dataUrl);
      };
      img.src = dataUrl;
    } catch {
      clearTimeout(timer);
      finish(dataUrl);
    }
  });
}

/**
 * Builds the snapshot-only thumbnail for a stored icon. Returns null when the
 * environment has no canvas, when decoding fails, or when no smaller copy
 * could be produced, so callers keep the existing behaviour for that dial.
 */
export async function iconThumbFrom(iconData: string): Promise<string | null> {
  try {
    const { ICON_THUMB_SIZE } = await import('../data/icon-thumb');
    const thumb = await resizeIconDataUrl(iconData, ICON_THUMB_SIZE);
    return thumb && thumb !== iconData ? thumb : null;
  } catch {
    return null;
  }
}
