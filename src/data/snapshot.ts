import type { Doc } from '../types';
import { APP_VERSION, SCHEMA_VERSION } from '../config';

/**
 * A derived, synchronously readable cache of the last persisted document.
 *
 * It exists only so the first frame can paint the real grid before
 * chrome.storage.local answers. It is never read as an authority: boot always
 * loads the real document and reconciles against it.
 *
 * localStorage is the only web storage that is synchronous and shared with the
 * new tab document's own origin, so it is the only place a first-paint read can
 * come from. Its quota is a few megabytes; icons are the only large field, so
 * the writer trims icon data (largest first) once the payload passes the budget.
 */
export const SNAPSHOT_KEY = 'fnt.snapshot.v1';
/** Safe under the ~5 MB per-origin localStorage quota, in UTF-16 code units.
 * Kept tight so synchronous boot-time JSON.parse stays well under one frame. */
export const SNAPSHOT_MAX_CHARS = 350_000;

export interface BootSnapshot {
  appVersion: string;
  schemaVersion: number;
  savedAt: number;
  doc: Doc;
  /** Favicon sources resolved in the previous session, keyed by dial URL. */
  iconHints: Record<string, string | null>;
}

function storage(): Storage | null {
  try {
    const s = (globalThis as { localStorage?: Storage }).localStorage;
    return s ?? null;
  } catch {
    return null;
  }
}

/** Drops full icon payloads when thumbnails exist, then trims largest-first
 * until the serialised snapshot fits the budget. */
export function fitToBudget(doc: Doc, maxChars = SNAPSHOT_MAX_CHARS): { doc: Doc; trimmed: number } {
  const copy = structuredClone(doc);
  // Tombstones, notes and to-dos never render on frame 1 and should not consume the first-paint budget.
  copy.tombstones = [];
  copy.notes = [];
  copy.todos = [];
  let trimmed = 0;
  // Pass 1: dials that already carry an iconThumb paint instantly from the
  // thumbnail on frame 1 and upgrade to full iconData after authoritative load.
  for (const dial of copy.dials) {
    if (
      typeof dial.iconThumb === 'string' && dial.iconThumb.length > 0 &&
      typeof dial.iconData === 'string' && dial.iconData.length > 0
    ) {
      delete dial.iconData;
      trimmed += 1;
    }
  }
  const withIcons = copy.dials.filter((d) => typeof d.iconData === 'string' && d.iconData.length > 0);
  let size = JSON.stringify(copy).length;
  if (size <= maxChars) return { doc: copy, trimmed };
  withIcons.sort((a, b) => (b.iconData?.length ?? 0) - (a.iconData?.length ?? 0));
  for (const dial of withIcons) {
    if (size <= maxChars) break;
    // Only the full icon is trimmed first so thumbnails keep instant paint intact.
    const before = dial.iconData?.length ?? 0;
    delete dial.iconData;
    size -= before;
    trimmed += 1;
  }
  if (size > maxChars) {
    // Last resort: if thumbnails themselves exceed the budget, trim the largest
    // ones so the snapshot still fits and warm boots remain active.
    const withThumbs = copy.dials.filter((d) => typeof d.iconThumb === 'string' && d.iconThumb.length > 0);
    withThumbs.sort((a, b) => (b.iconThumb?.length ?? 0) - (a.iconThumb?.length ?? 0));
    for (const dial of withThumbs) {
      if (size <= maxChars) break;
      const before = dial.iconThumb?.length ?? 0;
      delete dial.iconThumb;
      size -= before;
      trimmed += 1;
    }
  }
  return { doc: copy, trimmed };
}

export function isSnapshotValid(raw: unknown): raw is BootSnapshot {
  if (!raw || typeof raw !== 'object') return false;
  const s = raw as Partial<BootSnapshot>;
  if (s.appVersion !== APP_VERSION) return false;
  if (s.schemaVersion !== SCHEMA_VERSION) return false;
  const doc = s.doc;
  if (!doc || typeof doc !== 'object') return false;
  if (doc.schemaVersion !== SCHEMA_VERSION) return false;
  if (!Array.isArray(doc.dials) || !Array.isArray(doc.folders)) return false;
  if (!Array.isArray(doc.todos) || !Array.isArray(doc.notes)) return false;
  if (!doc.settings || typeof doc.settings !== 'object') return false;
  const wp = (doc.settings as { wallpaper?: unknown }).wallpaper;
  if (!wp || typeof wp !== 'object' || typeof (wp as { mode?: unknown }).mode !== 'string') return false;
  if (!doc.dials.every((d) => Boolean(d) && typeof d === 'object' && typeof d.id === 'string' && typeof d.title === 'string' && typeof d.url === 'string')) return false;
  if (!doc.folders.every((f) => Boolean(f) && typeof f === 'object' && typeof f.id === 'string' && typeof f.title === 'string')) return false;
  return true;
}

/** Returns true when a raw snapshot string is present and fits the boot size cap. */
export function isSnapshotCompact(rawText: string | null): boolean {
  return rawText !== null && rawText.length <= SNAPSHOT_MAX_CHARS;
}

export function readBootSnapshot(): { doc: Doc; iconHints: Record<string, string | null> } | null {
  const s = storage();
  if (!s) return null;
  let parsed: unknown;
  try {
    const text = s.getItem(SNAPSHOT_KEY);
    if (!text) return null;
    // Purge oversized snapshots immediately so boot stops parsing them synchronously.
    if (!isSnapshotCompact(text)) {
      s.removeItem(SNAPSHOT_KEY);
      return null;
    }
    parsed = JSON.parse(text);
  } catch {
    try { s.removeItem(SNAPSHOT_KEY); } catch { /* ignore */ }
    return null;
  }
  if (!isSnapshotValid(parsed)) {
    s.removeItem(SNAPSHOT_KEY);
    return null;
  }
  const hints = parsed.iconHints && typeof parsed.iconHints === 'object' ? parsed.iconHints : {};
  return { doc: parsed.doc, iconHints: hints };
}

export function writeBootSnapshot(
  doc: Doc,
  iconHints: Record<string, string | null> = {},
): { written: boolean; chars: number; trimmed: number } {
  const s = storage();
  if (!s) return { written: false, chars: 0, trimmed: 0 };
  // Account for iconHints and snapshot wrapper overhead so writeBootSnapshot
  // never writes a payload over SNAPSHOT_MAX_CHARS that readBootSnapshot would purge.
  let hints: Record<string, string | null> = { ...iconHints };
  const savedAt = Date.now();
  const wrapperAndHintsLen = JSON.stringify({
    appVersion: APP_VERSION,
    schemaVersion: SCHEMA_VERSION,
    savedAt,
    doc: null,
    iconHints: hints,
  }).length;
  const docBudget = Math.max(0, SNAPSHOT_MAX_CHARS - wrapperAndHintsLen);
  let { doc: fitted, trimmed } = fitToBudget(doc, docBudget);
  let payload: BootSnapshot = {
    appVersion: APP_VERSION,
    schemaVersion: SCHEMA_VERSION,
    savedAt,
    doc: fitted,
    iconHints: hints,
  };
  let text = JSON.stringify(payload);
  if (text.length > SNAPSHOT_MAX_CHARS) {
    // Drop icon hints first if hints pushed the wrapped payload over the cap.
    hints = {};
    const docOnlyBudget = Math.max(
      0,
      SNAPSHOT_MAX_CHARS -
        JSON.stringify({ appVersion: APP_VERSION, schemaVersion: SCHEMA_VERSION, savedAt, doc: null, iconHints: {} }).length,
    );
    const refitted = fitToBudget(doc, docOnlyBudget);
    fitted = refitted.doc;
    trimmed = refitted.trimmed;
    payload = {
      appVersion: APP_VERSION,
      schemaVersion: SCHEMA_VERSION,
      savedAt,
      doc: fitted,
      iconHints: hints,
    };
    text = JSON.stringify(payload);
  }
  if (text.length > SNAPSHOT_MAX_CHARS) {
    try { s.removeItem(SNAPSHOT_KEY); } catch { /* ignore */ }
    return { written: false, chars: text.length, trimmed };
  }
  try {
    s.setItem(SNAPSHOT_KEY, text);
    return { written: true, chars: text.length, trimmed };
  } catch {
    // Quota or a disabled store: drop the snapshot rather than grow it.
    try { s.removeItem(SNAPSHOT_KEY); } catch { /* ignore */ }
    return { written: false, chars: text.length, trimmed };
  }
}

export function clearBootSnapshot(): void {
  const s = storage();
  if (!s) return;
  try { s.removeItem(SNAPSHOT_KEY); } catch { /* ignore */ }
}
