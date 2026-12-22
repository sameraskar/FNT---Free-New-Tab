/**
 * Rules for reclaiming wallpaper blobs nobody points at anymore. Kept free of
 * DOM and storage so the rules can be tested directly.
 */
export const WALLPAPER_PREFIX = 'wallpaper-';
export const WALLPAPER_UPLOAD_GRACE_MS = 10 * 60 * 1000;

function imageKeysOf(doc: unknown): string[] {
  if (typeof doc !== 'object' || doc === null) return [];
  const settings = (doc as { settings?: unknown }).settings;
  if (typeof settings !== 'object' || settings === null) return [];
  const wallpaper = (settings as { wallpaper?: unknown }).wallpaper;
  if (typeof wallpaper !== 'object' || wallpaper === null) return [];
  const out: string[] = [];
  const key = (wallpaper as { imageKey?: unknown }).imageKey;
  if (typeof key === 'string' && key.length > 0) out.push(key);
  const stored = (wallpaper as { storedKeys?: unknown }).storedKeys;
  if (Array.isArray(stored)) {
    for (const item of stored) {
      if (typeof item === 'string' && item.length > 0) out.push(item);
    }
  }
  return out;
}

/**
 * Wallpaper keys still referenced by the live document (including the local
 * rotation pool) or by any kept recovery copy. A kept copy is downloadable and
 * may be restored, so its image stays.
 */
export function referencedWallpaperKeys(currentDoc: unknown, keptRawDocs: unknown[]): Set<string> {
  const keys = new Set<string>();
  const add = (doc: unknown): void => {
    for (const key of imageKeysOf(doc)) keys.add(key);
  };
  add(currentDoc);
  for (const raw of keptRawDocs) add(raw);
  return keys;
}

/**
 * Blob keys safe to delete: wallpaper uploads no document points at, older than
 * the grace window (a younger key may be an upload still being saved).
 */
export function reclaimableWallpaperKeys(
  keys: string[],
  inUse: Iterable<string>,
  now: number,
  graceMs = WALLPAPER_UPLOAD_GRACE_MS,
): string[] {
  const keep = new Set(inUse);
  const cutoff = now - graceMs;
  return keys.filter((key) => {
    if (!key.startsWith(WALLPAPER_PREFIX) || keep.has(key)) return false;
    const stamp = Number(key.slice(WALLPAPER_PREFIX.length).split('-')[0]);
    return !(Number.isFinite(stamp) && stamp > cutoff);
  });
}
