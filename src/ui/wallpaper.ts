import type { Settings } from '../types';
import type { StorageAdapter } from '../data/store';
import { ICON_THUMB_SIZE } from '../data/icon-thumb';

export interface Preset {
  id: string;
  name: string;
  file: string;
  swatch: string;
}

export interface GradientDef {
  id: string;
  name: string;
  css: string;
}

export const PRESETS: Preset[] = [
  { id: 'quiet-dusk', name: 'Quiet dusk', file: 'wallpapers/quiet-dusk.svg', swatch: 'linear-gradient(160deg,#1b2430,#101317)' },
  { id: 'slate-horizon', name: 'Slate horizon', file: 'wallpapers/slate-horizon.svg', swatch: 'linear-gradient(170deg,#2a3138,#14171a)' },
  { id: 'moss-light', name: 'Moss light', file: 'wallpapers/moss-light.svg', swatch: 'linear-gradient(150deg,#20302a,#101614)' },
  { id: 'ember-ridge', name: 'Ember ridge', file: 'wallpapers/ember-ridge.svg', swatch: 'linear-gradient(155deg,#32221d,#141010)' },
  { id: 'tide', name: 'Tide', file: 'wallpapers/tide.svg', swatch: 'linear-gradient(165deg,#1b2a33,#0e1418)' },
  { id: 'paper-night', name: 'Paper night', file: 'wallpapers/paper-night.svg', swatch: 'linear-gradient(180deg,#1d1f22,#111315)' },
];

export const GRADIENTS: GradientDef[] = [
  { id: 'accent-fade', name: 'Accent fade', css: 'linear-gradient(150deg,#12305c 0%,#121417 62%)' },
  { id: 'deep-sea', name: 'Deep sea', css: 'linear-gradient(160deg,#0d2b2f 0%,#121417 70%)' },
  { id: 'clay', name: 'Clay', css: 'linear-gradient(140deg,#3a2622 0%,#121417 68%)' },
  { id: 'violet-hush', name: 'Violet hush', css: 'linear-gradient(150deg,#2a1d3a 0%,#121417 66%)' },
  { id: 'graphite', name: 'Graphite', css: 'linear-gradient(135deg,#24272b 0%,#0e1013 80%)' },
];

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

export async function resolveWallpaperBackground(
  settings: Settings,
  adapter: StorageAdapter,
): Promise<{ image?: string; color?: string }> {
  const wp = settings.wallpaper;
  let mode = wp.mode;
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
  if (mode === 'image' && wp.imageKey) {
    const cached = objectUrlCache.get(wp.imageKey);
    if (cached) return { image: `url("${cached}")` };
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
  const root = document.getElementById('wallpaper');
  if (!root) return;
  const layer = root.querySelector<HTMLElement>('.wp-layer');
  const dim = root.querySelector<HTMLElement>('.wp-dim');
  if (!layer || !dim) return;
  const resolved = await resolveWallpaperBackground(settings, adapter);
  const flatColor = !resolved.image;
  root.dataset.wallpaperMode = settings.wallpaper.mode;
  root.dataset.wallpaperFlat = String(flatColor);
  layer.style.backgroundImage = flatColor ? 'none' : (resolved.image as string);
  layer.style.backgroundColor = resolved.color ?? '#121417';
  layer.style.filter = settings.wallpaper.blur > 0 ? `blur(${settings.wallpaper.blur}px)` : 'none';
  dim.style.opacity = String(settings.wallpaper.dim / 100);
}

export function clearObjectUrls(): void {
  objectUrlCache.forEach((url) => URL.revokeObjectURL(url));
  objectUrlCache = new Map();
}

export async function compressImage(file: File): Promise<Blob> {
  const bitmap = await createImageBitmap(file);
  const maxW = 1920;
  const scale = Math.min(1, maxW / bitmap.width);
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas not available');
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('Could not compress image'))),
      'image/jpeg',
      0.82,
    );
  });
}

export async function compressIcon(file: File): Promise<string> {
  const bitmap = await createImageBitmap(file);
  const size = 128;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas not available');
  const side = Math.min(bitmap.width, bitmap.height);
  ctx.drawImage(
    bitmap,
    (bitmap.width - side) / 2,
    (bitmap.height - side) / 2,
    side,
    side,
    0,
    0,
    size,
    size,
  );
  return canvas.toDataURL('image/png');
}

const ICON_RESIZE_TARGET = 128;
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
          const canvas = document.createElement('canvas');
          canvas.width = size;
          canvas.height = size;
          const context = canvas.getContext('2d');
          if (!context || !img.naturalWidth || !img.naturalHeight) {
            finish(dataUrl);
            return;
          }
          const side = Math.min(img.naturalWidth, img.naturalHeight);
          context.drawImage(
            img,
            (img.naturalWidth - side) / 2,
            (img.naturalHeight - side) / 2,
            side,
            side,
            0,
            0,
            size,
            size,
          );
          finish(canvas.toDataURL('image/png'));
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
    const thumb = await resizeIconDataUrl(iconData, ICON_THUMB_SIZE);
    return thumb && thumb !== iconData ? thumb : null;
  } catch {
    return null;
  }
}
