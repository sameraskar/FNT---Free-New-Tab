import type { Doc } from '../types';
import { createDefaultDoc } from './defaults';
import { EMPTY_SANITIZE_COUNTS, sanitizeCountTotal } from './doc';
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
}

/**
 * The authoritative load. Returns a document only when storage is empty or the
 * stored document is valid; an unreadable document is surfaced, never replaced.
 */
export async function loadAuthoritativeDoc(adapter: StorageAdapter): Promise<Doc> {
  return (await loadAuthoritative(adapter)).doc;
}

/**
 * The same read, reporting what the strict validator had to remove. A load that
 * trims a stored value must never do so silently: the caller preserves the raw
 * document and tells the user which values were replaced.
 */
export async function loadAuthoritative(adapter: StorageAdapter): Promise<AuthoritativeLoad> {
  const result = await readStoredDocument(adapter);
  if (result.state === 'unreadable') throw new UnreadableDocumentError(result.error, result.raw);
  if (result.state !== 'valid') return { doc: createDefaultDoc(), notice: null };
  const counts = result.sanitized ?? EMPTY_SANITIZE_COUNTS;
  return {
    doc: result.doc,
    notice: sanitizeCountTotal(counts) > 0 ? { counts, raw: result.raw } : null,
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
