export const MAX_ICON_DIMENSION = 128;
/** Maximum length of a stored icon data URL in characters (~24 KB raw binary). */
export const MAX_ICON_DATA_URL_CHARS = 32_768;

const DATA_IMAGE = /^data:image\/[a-z0-9.+-]+(?:;[^,]*)?,[\s\S]+$/i;

export function isIconDataWithinCap(dataUrl: unknown, maxChars = MAX_ICON_DATA_URL_CHARS): dataUrl is string {
  if (typeof dataUrl !== 'string') return false;
  const trimmed = dataUrl.trim();
  if (!DATA_IMAGE.test(trimmed)) return false;
  return trimmed.length <= maxChars;
}

/**
 * Enforces the icon size cap on any data URL entering storage.
 * If oversized, calls `resize` to shrink and re-encode it. If no resizer is
 * available or the resized result is still over the cap, returns null so
 * unbounded base64 is never persisted.
 */
export async function enforceIconCap(
  dataUrl: string,
  resize?: (dataUrl: string) => Promise<string>,
  maxChars = MAX_ICON_DATA_URL_CHARS,
): Promise<string | null> {
  if (typeof dataUrl !== 'string') return null;
  const trimmed = dataUrl.trim();
  if (!DATA_IMAGE.test(trimmed)) return null;

  let candidate = trimmed;
  if (candidate.length > maxChars) {
    if (!resize) return null;
    try {
      candidate = await resize(trimmed);
    } catch {
      return null;
    }
  } else if (resize) {
    try {
      const shrunk = await resize(trimmed);
      if (DATA_IMAGE.test(shrunk.trim()) && shrunk.length < trimmed.length && shrunk.length <= maxChars) {
        candidate = shrunk;
      }
    } catch {
      // Keep the already-capped original if resizing fails.
    }
  }

  return isIconDataWithinCap(candidate, maxChars) ? candidate : null;
}
