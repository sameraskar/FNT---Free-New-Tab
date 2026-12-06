import type { Dial, Doc } from '../types';

/** Longest side of a stored icon thumbnail, in pixels. */
export const ICON_THUMB_SIZE = 64;

export type ThumbGenerator = (iconData: string) => Promise<string | null>;

/**
 * Generates thumbnails for dials that have a full icon but none yet. A dial
 * whose generation fails is simply left out: thumbnails are an optimisation
 * for the first paint, never a requirement.
 */
export async function missingThumbs(dials: Dial[], generate: ThumbGenerator): Promise<Map<string, string>> {
  const thumbs = new Map<string, string>();
  for (const dial of dials) {
    if (!dial.iconData || dial.iconThumb) continue;
    try {
      const thumb = await generate(dial.iconData);
      if (thumb && thumb !== dial.iconData) thumbs.set(dial.id, thumb);
    } catch {
      // One unreadable icon must not stop the rest of the migration.
    }
  }
  return thumbs;
}

/** Writes generated thumbnails onto a document; returns whether anything changed. */
export function applyThumbs(doc: Doc, thumbs: Map<string, string>): boolean {
  let changed = false;
  for (const dial of doc.dials) {
    const thumb = thumbs.get(dial.id);
    if (!thumb || !dial.iconData || dial.iconThumb) continue;
    dial.iconThumb = thumb;
    changed = true;
  }
  return changed;
}
