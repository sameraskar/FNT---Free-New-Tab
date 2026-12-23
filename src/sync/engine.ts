import type { Doc } from '../types';
import { decryptSyncEnvelope, encryptSyncPayload, parseEnvelopeShape } from './crypto';
import { buildSyncPayload, canonicalStringify, hydrateAndValidateSyncPayload, sha256Hex } from './payload';
import { computeBaseSnapshot, mergeDocuments } from './merge';
import type { MergeReport, SyncKeyMaterial, SyncOrderKeys, SyncState } from './types';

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
  const payload = await buildSyncPayload(doc, orderKeys ?? state.base?.orderKeys);
  const plaintext = canonicalStringify(payload);
  const envelope = await encryptSyncPayload(plaintext, keyMaterial, {
    generation,
    deviceId: doc.deviceId,
  });
  const envelopeText = JSON.stringify(envelope, null, 2);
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
      code: 'oversized' | 'malformed' | 'unsupported' | 'wrong-passphrase' | 'corrupted' | 'replay' | 'invalid-payload';
    };

export async function applyRemoteEnvelope(
  rawText: string,
  localDoc: Doc,
  state: SyncState,
  resolver: { passphrase?: string; keyMaterial?: SyncKeyMaterial | null },
  options: { allowSameGeneration?: boolean; now?: number } = {},
): Promise<ApplyRemoteResult> {
  const shape = parseEnvelopeShape(rawText);
  if (!shape.ok) return shape;

  // Reject replayed older envelopes before decrypting or merging.
  if (
    shape.envelope.generation < state.lastGeneration ||
    (!options.allowSameGeneration &&
      shape.envelope.generation === state.lastGeneration &&
      state.lastEnvelopeHash !== null &&
      (await sha256Hex(rawText)) !== state.lastEnvelopeHash)
  ) {
    if (shape.envelope.generation < state.lastGeneration) {
      return {
        ok: false,
        code: 'replay',
        error: `Rejected older sync envelope (generation ${shape.envelope.generation}, expected at least ${state.lastGeneration}).`,
      };
    }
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

  const merged = await mergeDocuments(localDoc, hydrated.doc, state.base, {
    localOrderKeys: state.base?.orderKeys,
    remoteOrderKeys: hydrated.orderKeys,
    now: options.now,
  });

  const envelopeHash = await sha256Hex(rawText);
  const nextBase = await computeBaseSnapshot(merged.doc, decrypted.envelope.generation, merged.orderKeys);
  const nextState: SyncState = {
    ...state,
    lastGeneration: Math.max(state.lastGeneration, decrypted.envelope.generation),
    lastEnvelopeHash: envelopeHash,
    base: nextBase,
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
    envelopeHash,
    generation: decrypted.envelope.generation,
  };
}
