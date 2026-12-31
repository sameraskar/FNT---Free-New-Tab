import { APP_NAME } from '../config';
import { decodeBase64, encodeBase64 } from '../data/base64';
import { isObj, utf8ByteLength } from '../data/util';
export { utf8ByteLength };
import {
  SYNC_FORMAT_VERSION,
  SYNC_MAX_ENVELOPE_BYTES,
  SYNC_MAX_PBKDF2_ITERATIONS,
  SYNC_PASSPHRASE_MIN_LENGTH,
  SYNC_PBKDF2_ITERATIONS,
  type EncryptedSyncEnvelope,
  type SyncKeyMaterial,
} from './types';

function utf8Bytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

export function buildEnvelopeAad(formatVersion: number, generation: number): Uint8Array {
  return utf8Bytes(`fnt-sync:v${formatVersion}:gen:${generation}`);
}

export async function deriveMasterKey(
  passphrase: string,
  vaultSalt?: Uint8Array,
  iterations = SYNC_PBKDF2_ITERATIONS,
): Promise<SyncKeyMaterial> {
  if (!Number.isInteger(iterations) || iterations < SYNC_PBKDF2_ITERATIONS) {
    throw new Error(`Sync KDF iterations must be at least ${SYNC_PBKDF2_ITERATIONS}.`);
  }
  if (iterations > SYNC_MAX_PBKDF2_ITERATIONS) {
    throw new Error(`Sync KDF iterations must be at most ${SYNC_MAX_PBKDF2_ITERATIONS}.`);
  }
  const salt = vaultSalt ?? crypto.getRandomValues(new Uint8Array(16));
  const baseKey = await crypto.subtle.importKey(
    'raw',
    utf8Bytes(passphrase) as BufferSource,
    'PBKDF2',
    false,
    ['deriveBits'],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: salt as BufferSource, iterations, hash: 'SHA-256' },
    baseKey,
    256,
  );
  return {
    vaultSalt: encodeBase64(salt),
    masterKeyB64: encodeBase64(new Uint8Array(bits)),
    iterations,
  };
}

async function deriveEnvelopeKey(masterKeyBytes: Uint8Array, envelopeSalt: Uint8Array): Promise<CryptoKey> {
  const hkdfKey = await crypto.subtle.importKey(
    'raw',
    masterKeyBytes as BufferSource,
    'HKDF',
    false,
    ['deriveKey'],
  );
  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: envelopeSalt as BufferSource,
      info: utf8Bytes('fnt-sync-envelope-aes-256-gcm') as BufferSource,
    },
    hkdfKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export async function encryptSyncPayload(
  plaintext: string,
  keyMaterial: SyncKeyMaterial,
  meta: { generation: number; deviceId: string; updatedAt?: string },
): Promise<EncryptedSyncEnvelope> {
  if (!Number.isInteger(meta.generation) || meta.generation < 1) {
    throw new Error('Sync generation must be a positive integer.');
  }
  if (!Number.isInteger(keyMaterial.iterations) || keyMaterial.iterations < SYNC_PBKDF2_ITERATIONS) {
    throw new Error(`Sync KDF iterations must be at least ${SYNC_PBKDF2_ITERATIONS}.`);
  }
  if (keyMaterial.iterations > SYNC_MAX_PBKDF2_ITERATIONS) {
    throw new Error(`Sync KDF iterations must be at most ${SYNC_MAX_PBKDF2_ITERATIONS}.`);
  }
  const masterKeyBytes = decodeBase64(keyMaterial.masterKeyB64);
  if (masterKeyBytes.byteLength !== 32) {
    throw new Error('Invalid sync master key length.');
  }
  const envelopeSalt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const aesKey = await deriveEnvelopeKey(masterKeyBytes, envelopeSalt);
  const aad = buildEnvelopeAad(SYNC_FORMAT_VERSION, meta.generation);
  const encrypted = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: iv as BufferSource, additionalData: aad as BufferSource },
    aesKey,
    utf8Bytes(plaintext) as BufferSource,
  );
  return {
    app: APP_NAME,
    kind: 'sync-envelope',
    formatVersion: SYNC_FORMAT_VERSION,
    generation: meta.generation,
    deviceId: meta.deviceId,
    updatedAt: meta.updatedAt ?? new Date().toISOString(),
    kdf: {
      name: 'PBKDF2',
      hash: 'SHA-256',
      iterations: keyMaterial.iterations,
      vaultSalt: keyMaterial.vaultSalt,
    },
    cipher: 'AES-256-GCM',
    salt: encodeBase64(envelopeSalt),
    iv: encodeBase64(iv),
    ciphertext: encodeBase64(new Uint8Array(encrypted)),
  };
}

export type DecryptEnvelopeResult =
  | { ok: true; plaintext: string; envelope: EncryptedSyncEnvelope; keyMaterial: SyncKeyMaterial }
  | {
      ok: false;
      error: string;
      code: 'oversized' | 'malformed' | 'unsupported' | 'wrong-passphrase' | 'corrupted';
    };

export function parseEnvelopeShape(raw: string):
  | { ok: true; envelope: EncryptedSyncEnvelope }
  | { ok: false; error: string; code: 'oversized' | 'malformed' | 'unsupported' } {
  if (utf8ByteLength(raw) > SYNC_MAX_ENVELOPE_BYTES) {
    return {
      ok: false,
      code: 'oversized',
      error: 'Sync file exceeds the 16 MB limit and was rejected.',
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      ok: false,
      code: 'malformed',
      error: 'Sync file is incomplete or not valid JSON.',
    };
  }
  if (!isObj(parsed) || parsed.kind !== 'sync-envelope') {
    return {
      ok: false,
      code: 'malformed',
      error: 'File is not a Free New Tab encrypted sync envelope.',
    };
  }
  if (parsed.formatVersion !== SYNC_FORMAT_VERSION) {
    return {
      ok: false,
      code: 'unsupported',
      error: `Unsupported sync format version: ${String(parsed.formatVersion)}.`,
    };
  }
  if (parsed.cipher !== 'AES-256-GCM') {
    return {
      ok: false,
      code: 'unsupported',
      error: `Unsupported sync cipher: ${String(parsed.cipher)}.`,
    };
  }
  if (typeof parsed.generation !== 'number' || !Number.isInteger(parsed.generation) || parsed.generation < 1) {
    return {
      ok: false,
      code: 'malformed',
      error: 'Sync envelope is missing a valid generation counter.',
    };
  }
  if (!isObj(parsed.kdf) || parsed.kdf.name !== 'PBKDF2' || parsed.kdf.hash !== 'SHA-256') {
    return {
      ok: false,
      code: 'malformed',
      error: 'Sync envelope has an invalid KDF header.',
    };
  }
  if (
    typeof parsed.kdf.iterations !== 'number' ||
    !Number.isInteger(parsed.kdf.iterations) ||
    parsed.kdf.iterations < SYNC_PBKDF2_ITERATIONS ||
    parsed.kdf.iterations > SYNC_MAX_PBKDF2_ITERATIONS
  ) {
    return {
      ok: false,
      code: 'unsupported',
      error: `Sync envelope KDF iterations must be between ${SYNC_PBKDF2_ITERATIONS} and ${SYNC_MAX_PBKDF2_ITERATIONS}.`,
    };
  }
  for (const field of ['salt', 'iv', 'ciphertext'] as const) {
    if (typeof parsed[field] !== 'string' || (parsed[field] as string).length === 0) {
      return {
        ok: false,
        code: 'malformed',
        error: `Sync envelope is missing ${field}.`,
      };
    }
  }
  if (typeof parsed.kdf.vaultSalt !== 'string' || parsed.kdf.vaultSalt.length === 0) {
    return {
      ok: false,
      code: 'malformed',
      error: 'Sync envelope is missing kdf.vaultSalt.',
    };
  }
  return { ok: true, envelope: parsed as unknown as EncryptedSyncEnvelope };
}

export async function decryptSyncEnvelope(
  raw: string,
  resolver: { passphrase?: string; keyMaterial?: SyncKeyMaterial | null },
): Promise<DecryptEnvelopeResult> {
  const shape = parseEnvelopeShape(raw);
  if (!shape.ok) return shape;
  const env = shape.envelope;

  let vaultSaltBytes: Uint8Array;
  let envelopeSalt: Uint8Array;
  let iv: Uint8Array;
  let ciphertext: Uint8Array;
  try {
    vaultSaltBytes = decodeBase64(env.kdf.vaultSalt);
    envelopeSalt = decodeBase64(env.salt);
    iv = decodeBase64(env.iv);
    ciphertext = decodeBase64(env.ciphertext);
  } catch {
    return {
      ok: false,
      code: 'corrupted',
      error: 'Sync envelope is corrupted (invalid encoding or header length).',
    };
  }
  if (
    vaultSaltBytes.byteLength !== 16 ||
    envelopeSalt.byteLength !== 16 ||
    iv.byteLength !== 12 ||
    ciphertext.byteLength < 16
  ) {
    return {
      ok: false,
      code: 'corrupted',
      error: 'Sync envelope is corrupted (invalid encoding or header length).',
    };
  }

  let keyMaterial: SyncKeyMaterial | null = null;
  if (
    resolver.keyMaterial &&
    resolver.keyMaterial.vaultSalt === env.kdf.vaultSalt &&
    resolver.keyMaterial.iterations === env.kdf.iterations
  ) {
    keyMaterial = resolver.keyMaterial;
  } else if (typeof resolver.passphrase === 'string' && resolver.passphrase.length > 0) {
    try {
      keyMaterial = await deriveMasterKey(resolver.passphrase, vaultSaltBytes, env.kdf.iterations);
    } catch {
      return { ok: false, code: 'corrupted', error: 'Sync envelope salt could not be decoded.' };
    }
  } else {
    return {
      ok: false,
      code: 'wrong-passphrase',
      error: 'Enter your sync passphrase to unlock this sync file.',
    };
  }

  try {
    const masterKeyBytes = decodeBase64(keyMaterial.masterKeyB64);
    const aesKey = await deriveEnvelopeKey(masterKeyBytes, envelopeSalt);
    const aad = buildEnvelopeAad(env.formatVersion, env.generation);
    const plainBytes = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: iv as BufferSource, additionalData: aad as BufferSource },
      aesKey,
      ciphertext as BufferSource,
    );
    const plaintext = new TextDecoder().decode(plainBytes);
    return { ok: true, plaintext, envelope: env, keyMaterial };
  } catch {
    return {
      ok: false,
      code: 'wrong-passphrase',
      error: 'Wrong passphrase, or the sync file was corrupted or tampered with.',
    };
  }
}

export interface PassphraseStrength {
  ok: boolean;
  level: 'weak' | 'fair' | 'strong';
  hint: string;
}

export function checkPassphraseStrength(passphrase: string): PassphraseStrength {
  const len = passphrase.length;
  if (len < SYNC_PASSPHRASE_MIN_LENGTH) {
    return {
      ok: false,
      level: 'weak',
      hint: `Use at least ${SYNC_PASSPHRASE_MIN_LENGTH} characters (${SYNC_PASSPHRASE_MIN_LENGTH - len} more needed).`,
    };
  }
  const hasLower = /[a-z]/.test(passphrase);
  const hasUpper = /[A-Z]/.test(passphrase);
  const hasDigit = /\d/.test(passphrase);
  const hasSymbol = /[^a-zA-Z0-9]/.test(passphrase);
  const classes = [hasLower, hasUpper, hasDigit, hasSymbol].filter(Boolean).length;
  if (len >= 18 || classes >= 3) {
    return { ok: true, level: 'strong', hint: 'Strong passphrase.' };
  }
  return { ok: true, level: 'fair', hint: 'Fair passphrase. Longer phrases are even stronger.' };
}

export function buildRecoveryNoteText(options: {
  includePassphrase: boolean;
  passphrase?: string;
  createdAt?: string;
}): string {
  const stamp = options.createdAt ?? new Date().toISOString();
  const lines = [
    'Free New Tab - Sync Passphrase Recovery Note',
    `Created: ${stamp}`,
    '',
    'What this passphrase is for:',
    'This passphrase unlocks your encrypted Free New Tab sync file and WebDAV sync copy.',
    '',
    'Important warning:',
    'You created this passphrase yourself. Nobody gives it to you.',
    'Free New Tab never sees it and cannot recover it.',
    'If you lose it, your local browser data stays safe, but the encrypted sync file becomes unreadable forever.',
    '',
  ];
  if (options.includePassphrase && options.passphrase) {
    lines.push('Saved passphrase (you explicitly chose to include this):');
    lines.push(options.passphrase);
    lines.push('');
    lines.push('Store this file offline in a safe place and delete any temporary copy.');
  } else {
    lines.push('Passphrase: [NOT INCLUDED - write it down separately in your password manager]');
  }
  return lines.join('\n');
}
