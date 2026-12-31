import type { Doc } from '../types';
import { createDefaultDoc } from './defaults';
import { EMPTY_SANITIZE_COUNTS, sanitizeCountTotal, validateDoc } from './doc';
import { migrateRawDoc } from './migrate';
import type { DocReadResult, RecoveryRecord, SanitizeNotice, StorageAdapter } from './store';

/**
 * Thrown when something is stored under the document key but it fails
 * validation. It carries the raw stored value so the caller can preserve it
 * verbatim before anything else touches storage.
 */
export class UnreadableDocumentError extends Error {
  readonly raw: unknown;

  constructor(error: string, raw: unknown) {
    super(error);
    this.name = 'UnreadableDocumentError';
    this.raw = raw;
  }
}

/** Reads the stored document, telling "nothing stored" apart from "unreadable". */
export async function readStoredDocument(adapter: StorageAdapter): Promise<DocReadResult> {
  if (adapter.read) return adapter.read();
  const doc = await adapter.get();
  return doc ? { state: 'valid', doc } : { state: 'empty' };
}

/** The authoritative load, with whatever had to be removed to make it valid. */
export interface AuthoritativeLoad {
  doc: Doc;
  /** Set when values were replaced or removed so the stored document could load. */
  notice: SanitizeNotice | null;
  /** Set when the stored document was migrated from an older schema version. */
  migratedFrom?: number;
  /** True only when nothing existed in storage (fresh install). */
  isFreshInstall?: boolean;
}

/**
 * The authoritative load. Returns a document only when storage is empty or the
 * stored document is valid (or cleanly migrated after storing a pre-migration
 * backup); an unreadable or corrupt document is surfaced, never replaced.
 * It reports what the strict validator had to remove: a load that
 * trims a stored value must never do so silently: the caller preserves the raw
 * document and tells the user which values were replaced.
 */
export async function loadAuthoritative(adapter: StorageAdapter): Promise<AuthoritativeLoad> {
  const result = await readStoredDocument(adapter);
  if (result.state === 'unreadable') throw new UnreadableDocumentError(result.error, result.raw);
  if (result.state === 'needs-migration') {
    try {
      await adapter.savePreMigrationBackup?.(result.fromVersion, result.raw);
    } catch (err) {
      const reason = err instanceof Error ? err.message : 'Unknown error.';
      throw new UnreadableDocumentError(`Could not save pre-migration backup: ${reason}`, result.raw);
    }
    const migrated = migrateRawDoc(result.raw);
    if (!migrated.ok) {
      throw new UnreadableDocumentError(migrated.error, result.raw);
    }
    const checked = validateDoc(migrated.doc);
    if (!checked.ok || !checked.doc) {
      throw new UnreadableDocumentError(checked.error ?? 'Migrated document failed validation.', result.raw);
    }
    const counts = checked.sanitized ?? EMPTY_SANITIZE_COUNTS;
    return {
      doc: checked.doc,
      notice: sanitizeCountTotal(counts) > 0 ? { counts, raw: result.raw } : null,
      migratedFrom: result.fromVersion,
      isFreshInstall: false,
    };
  }
  if (result.state !== 'valid') {
    const fresh = createDefaultDoc();
    const prefersLight = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: light)').matches
      : false;
    if (prefersLight) {
      fresh.settings.wallpaper.mode = 'preset';
      fresh.settings.wallpaper.presetId = 'warm-paper';
      fresh.settings.wallpaper.avgColor = '#f3f1ec';
      fresh.settings.wallpaper.color = '#f3f1ec';
      fresh.settings.wallpaper.dim = 0;
    }
    return { doc: fresh, notice: null, isFreshInstall: true };
  }
  const counts = result.sanitized ?? EMPTY_SANITIZE_COUNTS;
  return {
    doc: result.doc,
    notice: sanitizeCountTotal(counts) > 0 ? { counts, raw: result.raw } : null,
    isFreshInstall: false,
  };
}

/** Copies the unreadable value to the recovery key; keeps one copy per incident. */
export async function preserveUnreadableDocument(
  adapter: StorageAdapter,
  raw: unknown,
  error: string,
  revision?: number,
): Promise<void> {
  if (adapter.preserveUnreadable) await adapter.preserveUnreadable(raw, error, revision);
}

/** The copy kept under the recovery key, or null when nothing has been preserved. */
export async function readPreservedDocument(adapter: StorageAdapter): Promise<RecoveryRecord | null> {
  return adapter.readPreserved ? adapter.readPreserved() : null;
}

/**
 * Formats a preserved raw value for recovery download. Valid or migratable
 * documents wrap into the standard backup envelope so Settings > Import can
 * restore them directly; anything else downloads as plain JSON.
 */
export async function recoveryFileText(raw: unknown): Promise<string> {
  const migrated = migrateRawDoc(raw);
  const candidate = migrated.ok ? migrated.doc : raw;
  const checked = validateDoc(candidate, { enforceIconCap: true });
  const counts = checked.sanitized ?? EMPTY_SANITIZE_COUNTS;
  if (checked.ok && checked.doc && sanitizeCountTotal(counts) === 0) {
    const { exportDoc } = await import('./backup');
    return exportDoc(checked.doc);
  }
  return JSON.stringify(raw, null, 2);
}
