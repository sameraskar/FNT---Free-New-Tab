import type { Dial, Doc } from '../types';

/** Longest side of a stored icon thumbnail, in pixels. */
export const ICON_THUMB_SIZE = 64;

export type ThumbGenerator = (iconData: string) => Promise<string | null>;

export interface ThumbMigration {
  /** Ready thumbnails keyed by dial id. */
  thumbs: Map<string, string>;
  /** Dial ids whose icon threw or produced nothing usable this run. */
  failed: string[];
}

/**
 * A stable skip key for a dial's current icon: the same id and the same icon
 * data give the same key, so a recorded failure is skipped on later boots until
 * the icon itself changes.
 */
export function thumbSkipKey(dial: Dial): string {
  const data = dial.iconData ?? '';
  return `${dial.id}|${data.length}|${data.slice(0, 24)}|${data.slice(-16)}`;
}

/**
 * Generates thumbnails for dials that have a full icon but none yet. Dials
 * whose key is already recorded in `skip` (see `nextThumbSkips`) are left alone
 * so a failure is not retried on every boot. A dial whose generation fails or
 * yields nothing usable is reported in `failed`: thumbnails are an optimisation
 * for the first paint, never a requirement.
 */
export async function missingThumbs(
  dials: Dial[],
  generate: ThumbGenerator,
  skip: ReadonlySet<string> = new Set(),
): Promise<ThumbMigration> {
  const thumbs = new Map<string, string>();
  const failed: string[] = [];
  for (const dial of dials) {
    if (!dial.iconData || dial.iconThumb) continue;
    if (skip.has(thumbSkipKey(dial))) continue;
    try {
      const thumb = await generate(dial.iconData);
      if (thumb && thumb !== dial.iconData && thumb.length < dial.iconData.length) thumbs.set(dial.id, thumb);
      else failed.push(dial.id);
    } catch {
      // One unreadable icon must not stop the rest of the migration.
      failed.push(dial.id);
    }
  }
  return { thumbs, failed };
}

/**
 * Carries recorded failures forward: a key stays only while its dial still has
 * the same icon and still needs a thumbnail, and this run's failures are added.
 * A changed icon gets a new key, so it is retried once.
 */
export function nextThumbSkips(previous: Iterable<string>, dials: Dial[], failed: string[]): string[] {
  const pending = new Set(dials.filter((dial) => dial.iconData && !dial.iconThumb).map(thumbSkipKey));
  const keep = new Set<string>();
  for (const key of previous) if (pending.has(key)) keep.add(key);
  const byId = new Map(dials.map((dial) => [dial.id, dial]));
  for (const id of failed) {
    const dial = byId.get(id);
    if (dial) keep.add(thumbSkipKey(dial));
  }
  return [...keep];
}

/** Writes generated thumbnails onto a document; returns whether anything changed. */
export function applyThumbs(
  doc: Doc,
  thumbs: Map<string, string>,
  expectedIconData?: ReadonlyMap<string, string>,
): boolean {
  let changed = false;
  for (const dial of doc.dials) {
    const thumb = thumbs.get(dial.id);
    if (!thumb || !dial.iconData || dial.iconThumb) continue;
    if (expectedIconData && dial.iconData !== expectedIconData.get(dial.id)) continue;
    if (thumb.length >= dial.iconData.length) continue;
    dial.iconThumb = thumb;
    changed = true;
  }
  return changed;
}
