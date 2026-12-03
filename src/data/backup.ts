import type { Doc } from '../types';
import { APP_NAME, LEGACY_APP_NAMES, SCHEMA_VERSION } from '../config';
import { validateDoc } from './doc';

const ITERATIONS = 250_000;

function toB64(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}
function fromB64(b64: string): Uint8Array {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

async function deriveKey(passphrase: string, salt: Uint8Array): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(passphrase),
    'PBKDF2',
    false,
    ['deriveKey'],
  );
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: salt as BufferSource, iterations: ITERATIONS, hash: 'SHA-256' },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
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
}

export async function importDoc(raw: string, passphrase?: string): Promise<ImportResult> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, error: 'That file is not valid JSON.' };
  }
  if (typeof parsed !== 'object' || parsed === null) return { ok: false, error: 'Unrecognised backup file.' };
  const env = parsed as Record<string, unknown>;
  if (env.kind === 'infinity-backup' || env.version === 'v2') {
    return { ok: false, error: 'This is an Infinity New Tab backup. Use Settings › Backup › Import Infinity backup.' };
  }
  if ((env.app !== APP_NAME && !LEGACY_APP_NAMES.includes(env.app as (typeof LEGACY_APP_NAMES)[number])) || env.kind !== 'backup') {
    return { ok: false, error: 'This file was not exported by this extension.' };
  }
  if (env.encrypted) {
    if (!passphrase) return { ok: false, encrypted: true, error: 'This backup is encrypted. Enter its passphrase.' };
    try {
      const salt = fromB64(String(env.salt));
      const iv = fromB64(String(env.iv));
      const key = await deriveKey(passphrase, salt);
      const plain = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: iv as BufferSource },
        key,
        fromB64(String(env.ciphertext)) as BufferSource,
      );
      const doc = JSON.parse(new TextDecoder().decode(plain));
      const checked = validateDoc(doc);
      return checked.ok ? { ok: true, doc: checked.doc } : { ok: false, error: checked.error };
    } catch {
      return { ok: false, encrypted: true, error: 'Wrong passphrase, or the file is damaged.' };
    }
  }
  const checked = validateDoc(env.doc);
  return checked.ok ? { ok: true, doc: checked.doc } : { ok: false, error: checked.error };
}
