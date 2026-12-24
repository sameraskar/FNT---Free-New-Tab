import type { Doc } from '../types';
import { decryptSyncEnvelope, encryptSyncPayload, parseEnvelopeShape, utf8ByteLength } from './crypto';
import { SYNC_MAX_ENVELOPE_BYTES } from './types';
import {
  buildSyncPayload,
  canonicalStringify,
  hydrateAndValidateSyncPayload,
  reconcileOrderKeys,
  sha256Hex,
} from './payload';
import { computeBaseSnapshot, mergeDocuments } from './merge';
import type { MergeReport, SyncBaseSnapshot, SyncKeyMaterial, SyncOrderKeys, SyncState } from './types';

export interface PackSyncResult {
  envelopeText: string;
  envelopeHash: string;
  generation: number;
  orderKeys: SyncOrderKeys;
}

export async function packSyncEnvelope(
  doc: Doc,
  state: SyncState,
  keyMaterial: SyncKeyMaterial,
  orderKeys?: SyncOrderKeys,
): Promise<PackSyncResult> {
  const generation = Math.max(0, state.lastGeneration) + 1;
  const resolvedOrderKeys = orderKeys ?? reconcileOrderKeys(doc, state.base?.orderKeys);
  const payload = await buildSyncPayload(doc, resolvedOrderKeys);
  const plaintext = canonicalStringify(payload);
  const envelope = await encryptSyncPayload(plaintext, keyMaterial, {
    generation,
    deviceId: doc.deviceId,
  });
  const envelopeText = JSON.stringify(envelope, null, 2);
  if (utf8ByteLength(envelopeText) > SYNC_MAX_ENVELOPE_BYTES) {
    throw new Error('Encrypted sync envelope exceeds the 16 MB limit. Reduce large custom icons and try again.');
  }
  const envelopeHash = await sha256Hex(envelopeText);
  return { envelopeText, envelopeHash, generation, orderKeys: payload.orderKeys };
}

export type ApplyRemoteResult =
  | {
      ok: true;
      doc: Doc;
      nextState: SyncState;
      report: MergeReport;
      changed: boolean;
      keyMaterial: SyncKeyMaterial;
      envelopeHash: string;
      generation: number;
    }
  | {
      ok: false;
      error: string;
      code: 'oversized' | 'malformed' | 'unsupported' | 'wrong-passphrase' | 'corrupted' | 'replay' | 'same-generation-conflict' | 'invalid-payload';
    };

export async function applyRemoteEnvelope(
  rawText: string,
  localDoc: Doc,
  state: SyncState,
  resolver: { passphrase?: string; keyMaterial?: SyncKeyMaterial | null },
  options: { allowSameGeneration?: boolean; now?: number; baseOverride?: SyncBaseSnapshot | null } = {},
): Promise<ApplyRemoteResult> {
  const shape = parseEnvelopeShape(rawText);
  if (!shape.ok) return shape;

  const incomingHash = await sha256Hex(rawText);
  // Reject replayed older envelopes before decrypting or merging.
  if (shape.envelope.generation < state.lastGeneration) {
    return {
      ok: false,
      code: 'replay',
      error: `Rejected older sync envelope (generation ${shape.envelope.generation}, expected at least ${state.lastGeneration}).`,
    };
  }
  // Explicit guard when caller disallows merging a diverged same-generation envelope.
  if (
    options.allowSameGeneration === false &&
    shape.envelope.generation === state.lastGeneration &&
    state.lastEnvelopeHash !== null &&
    incomingHash !== state.lastEnvelopeHash
  ) {
    return {
      ok: false,
      code: 'same-generation-conflict',
      error: `Remote envelope has the same generation (${shape.envelope.generation}) with different contents.`,
    };
  }

  const decrypted = await decryptSyncEnvelope(rawText, resolver);
  if (!decrypted.ok) return decrypted;

  let parsedPayload: unknown;
  try {
    parsedPayload = JSON.parse(decrypted.plaintext);
  } catch {
    return {
      ok: false,
      code: 'invalid-payload',
      error: 'Decrypted sync payload is not valid JSON.',
    };
  }

  const hydrated = await hydrateAndValidateSyncPayload(parsedPayload);
  if (!hydrated.ok) {
    return { ok: false, code: 'invalid-payload', error: hydrated.error };
  }

  const localOrderKeys = reconcileOrderKeys(localDoc, state.base?.orderKeys);
  const effectiveBase = 'baseOverride' in options ? (options.baseOverride ?? null) : state.base;
  const merged = await mergeDocuments(localDoc, hydrated.doc, effectiveBase, {
    localOrderKeys,
    remoteOrderKeys: hydrated.orderKeys,
    now: options.now,
  });

  const nextBase = await computeBaseSnapshot(merged.doc, decrypted.envelope.generation, merged.orderKeys);
  const nextState: SyncState = {
    ...state,
    lastGeneration: Math.max(state.lastGeneration, decrypted.envelope.generation),
    lastEnvelopeHash: incomingHash,
    base: nextBase,
    lastVaultSalt: decrypted.keyMaterial.vaultSalt,
    lastKdfIterations: decrypted.keyMaterial.iterations,
    status: {
      ...state.status,
      lastReport: merged.report,
    },
  };

  return {
    ok: true,
    doc: merged.doc,
    nextState,
    report: merged.report,
    changed: merged.changed,
    keyMaterial: decrypted.keyMaterial,
    envelopeHash: incomingHash,
    generation: decrypted.envelope.generation,
  };
}
