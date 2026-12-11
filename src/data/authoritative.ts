import type { Doc } from '../types';
import { createDefaultDoc } from './defaults';
import type { DocReadResult, RecoveryRecord, StorageAdapter } from './store';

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

/**
 * The authoritative load. Returns a document only when storage is empty or the
 * stored document is valid; an unreadable document is surfaced, never replaced.
 */
export async function loadAuthoritativeDoc(adapter: StorageAdapter): Promise<Doc> {
  const result = await readStoredDocument(adapter);
  if (result.state === 'unreadable') throw new UnreadableDocumentError(result.error, result.raw);
  return result.state === 'valid' ? result.doc : createDefaultDoc();
}

/** Copies the unreadable value to the recovery key; keeps the first copy. */
export async function preserveUnreadableDocument(
  adapter: StorageAdapter,
  raw: unknown,
  error: string,
): Promise<void> {
  if (adapter.preserveUnreadable) await adapter.preserveUnreadable(raw, error);
}

/** The copy kept under the recovery key, or null when nothing has been preserved. */
export async function readPreservedDocument(adapter: StorageAdapter): Promise<RecoveryRecord | null> {
  return adapter.readPreserved ? adapter.readPreserved() : null;
}
