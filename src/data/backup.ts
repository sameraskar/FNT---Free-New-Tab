import type { Doc } from '../types';
import { APP_NAME, SCHEMA_VERSION } from '../config';
import { validateDoc, type SanitizeCounts } from './doc';
import { safeJsonParse } from './importers';
import { migrateRawDoc } from './migrate';
import { encodeBase64 as toB64, decodeBase64 as fromB64 } from './base64';

const ITERATIONS = 250_000;
/** Envelope-declared iteration counts must sit in this band; anything else falls back to the export default. */
const MIN_ITERATIONS = 10_000;
const MAX_ITERATIONS = 2_000_000;

function declaredIterations(env: Record<string, unknown>): number {
  const kdf = env.kdf;
  if (typeof kdf !== 'object' || kdf === null) return ITERATIONS;
  const declared = (kdf as Record<string, unknown>).iterations;
  if (typeof declared !== 'number' || !Number.isInteger(declared)) return ITERATIONS;
  if (declared < MIN_ITERATIONS || declared > MAX_ITERATIONS) return ITERATIONS;
  return declared;
}

async function deriveKey(passphrase: string, salt: Uint8Array, iterations: number = ITERATIONS): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(passphrase),
    'PBKDF2',
    false,
    ['deriveKey'],
  );
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: salt as BufferSource, iterations, hash: 'SHA-256' },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export const BACKUP_NUDGE_DAYS = 30;

/**
 * Returns a quiet reminder string when the last backup is missing or older
 * than `maxDays`, or null when a recent backup exists. Shown inline in Settings only.
 */
export function backupAgeNudge(lastExportAt: string | null, now = Date.now(), maxDays = BACKUP_NUDGE_DAYS): string | null {
  if (!lastExportAt) {
    return 'You have not exported a backup yet. Save an encrypted copy below.';
  }
  const ts = Date.parse(lastExportAt);
  if (!Number.isFinite(ts)) {
    return 'Your last backup date could not be read. Consider exporting a fresh backup.';
  }
  const ageDays = Math.floor((now - ts) / 86_400_000);
  if (ageDays >= maxDays) {
    return `Last backup was ${ageDays} days ago. Consider saving an encrypted copy.`;
  }
  return null;
}

export interface ExportOptions {
  passphrase?: string | null;
}

export async function exportDoc(doc: Doc, options: ExportOptions = {}): Promise<string> {
  const payload = {
    app: APP_NAME,
    kind: 'backup',
    schemaVersion: SCHEMA_VERSION,
    exportedAt: new Date().toISOString(),
    encrypted: false,
    doc,
  };
  if (!options.passphrase) return JSON.stringify(payload, null, 2);

  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(options.passphrase, salt);
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: iv as BufferSource },
    key,
    new TextEncoder().encode(JSON.stringify(doc)),
  );
  return JSON.stringify(
    {
      app: APP_NAME,
      kind: 'backup',
      schemaVersion: SCHEMA_VERSION,
      exportedAt: new Date().toISOString(),
      encrypted: true,
      kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations: ITERATIONS },
      salt: toB64(salt),
      iv: toB64(iv),
      ciphertext: toB64(new Uint8Array(ciphertext)),
    },
    null,
    2,
  );
}

export interface ImportResult {
  ok: boolean;
  doc?: Doc;
  error?: string;
  encrypted?: boolean;
  sanitized?: SanitizeCounts;
}

export const MAX_BACKUP_BYTES = 32 * 1024 * 1024;

export async function importDoc(raw: string, passphrase?: string): Promise<ImportResult> {
  const parsedRes = safeJsonParse(raw, MAX_BACKUP_BYTES);
  if (!parsedRes.ok) return { ok: false, error: parsedRes.error };
  const parsed: unknown = parsedRes.value;
  if (typeof parsed !== 'object' || parsed === null) return { ok: false, error: 'Unrecognised backup file.' };
  const env = parsed as Record<string, unknown>;
  if (env.version === 'v2') {
    return { ok: false, error: 'This looks like a backup from another new tab page. Use Settings › Backup › Import a legacy backup.' };
  }
  if (env.kind !== 'backup') {
    return { ok: false, error: 'This file was not exported by this extension.' };
  }
  if (env.encrypted) {
    if (!passphrase) return { ok: false, encrypted: true, error: 'This backup is encrypted. Enter its passphrase.' };
    try {
      const salt = fromB64(String(env.salt));
      const iv = fromB64(String(env.iv));
      const key = await deriveKey(passphrase, salt, declaredIterations(env));
      const plain = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: iv as BufferSource },
        key,
        fromB64(String(env.ciphertext)) as BufferSource,
      );
      const plainRes = safeJsonParse(new TextDecoder().decode(plain), MAX_BACKUP_BYTES);
      if (!plainRes.ok) return { ok: false, error: plainRes.error };
      const doc = plainRes.value;
      const migrated = migrateRawDoc(doc);
      if (!migrated.ok) return { ok: false, error: migrated.error };
      const checked = validateDoc(migrated.doc, { enforceIconCap: true });
      return checked.ok
        ? { ok: true, doc: checked.doc, sanitized: checked.sanitized }
        : { ok: false, error: checked.error };
    } catch {
      return { ok: false, encrypted: true, error: 'Wrong passphrase, or the file is damaged.' };
    }
  }
  const migrated = migrateRawDoc(env.doc);
  if (!migrated.ok) return { ok: false, error: migrated.error };
  const checked = validateDoc(migrated.doc, { enforceIconCap: true });
  return checked.ok
    ? { ok: true, doc: checked.doc, sanitized: checked.sanitized }
    : { ok: false, error: checked.error };
}
