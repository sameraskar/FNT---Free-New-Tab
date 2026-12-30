import type { Doc } from '../types';
import { decryptSyncEnvelope, encryptSyncPayload, parseEnvelopeShape, utf8ByteLength } from './crypto';
import { SYNC_MAX_ANCESTOR_HASHES, SYNC_MAX_ENVELOPE_BYTES } from './types';
import {
  computeBookmarkHashes,
  mergeBookmarkTrees,
} from './bookmarks';
import {
  buildSyncPayload,
  canonicalStringify,
  hydrateAndValidateSyncPayload,
  reconcileOrderKeys,
  sha256Hex,
  type LocalWallpaperPrep,
} from './payload';
import { buildReplacedDoc, computeBaseSnapshot, countDocContent, mergeDocuments } from './merge';
import { computeKeyVerifier } from './state';
import type {
  FirstSyncMode,
  MergeReport,
  SyncBaseSnapshot,
  SyncBookmarksPayload,
  SyncContentCounts,
  SyncKeyMaterial,
  SyncOrderKeys,
  SyncState,
  SyncWallpaperBlob,
} from './types';

export function mergeAncestorHashes(
  ...lists: Array<ReadonlyArray<string | null | undefined> | undefined>
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const list of lists) {
    if (!list) continue;
    for (const h of list) {
      if (typeof h !== 'string' || !h || seen.has(h)) continue;
      seen.add(h);
      out.push(h);
      if (out.length >= SYNC_MAX_ANCESTOR_HASHES) return out;
    }
  }
  return out;
}

export interface PackSyncResult {
  envelopeText: string;
  envelopeHash: string;
  generation: number;
  orderKeys: SyncOrderKeys;
  ancestorHashes: string[];
}

export async function packSyncEnvelope(
  doc: Doc,
  state: SyncState,
  keyMaterial: SyncKeyMaterial,
  orderKeys?: SyncOrderKeys,
  extraAncestors?: ReadonlyArray<string | null | undefined>,
  wallpaperPrep?: LocalWallpaperPrep,
  bookmarksPayload?: SyncBookmarksPayload,
): Promise<PackSyncResult> {
  const generation = Math.max(0, state.lastGeneration) + 1;
  const resolvedOrderKeys = orderKeys ?? reconcileOrderKeys(doc, state.base?.orderKeys);
  const ancestorHashes = mergeAncestorHashes([state.lastEnvelopeHash], state.knownAncestors, extraAncestors);
  const payload = await buildSyncPayload(doc, resolvedOrderKeys, ancestorHashes, wallpaperPrep, bookmarksPayload);
  const plaintext = canonicalStringify(payload);
  const envelope = await encryptSyncPayload(plaintext, keyMaterial, {
    generation,
    deviceId: doc.deviceId,
  });
  const envelopeText = JSON.stringify(envelope, null, 2);
  if (utf8ByteLength(envelopeText) > SYNC_MAX_ENVELOPE_BYTES) {
    throw new Error('Encrypted sync envelope exceeds the 16 MB limit. Reduce large custom icons or wallpaper and try again.');
  }
  const envelopeHash = await sha256Hex(envelopeText.trim());
  return { envelopeText, envelopeHash, generation, orderKeys: payload.orderKeys, ancestorHashes };
}

export async function inspectRemoteBookmarks(
  rawText: string,
  keyMaterial: SyncKeyMaterial,
): Promise<{ ok: true; bookmarks?: SyncBookmarksPayload } | { ok: false; error: string }> {
  const decrypted = await decryptSyncEnvelope(rawText, { keyMaterial });
  if (!decrypted.ok) {
    return { ok: false, error: decrypted.error || 'Could not decrypt existing sync envelope.' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(decrypted.plaintext);
  } catch {
    return { ok: false, error: 'Existing sync payload is not valid JSON.' };
  }
  const hydrated = await hydrateAndValidateSyncPayload(parsed);
  if (!hydrated.ok) {
    return { ok: false, error: hydrated.error };
  }
  return { ok: true, bookmarks: hydrated.bookmarks };
}

export async function extractRemoteBookmarks(
  rawText: string,
  keyMaterial: SyncKeyMaterial,
): Promise<SyncBookmarksPayload | undefined> {
  const inspected = await inspectRemoteBookmarks(rawText, keyMaterial);
  return inspected.ok ? inspected.bookmarks : undefined;
}

export type PreviewRemoteResult =
  | {
      ok: true;
      doc: Doc;
      counts: SyncContentCounts;
      hasBookmarks: boolean;
      bookmarkCount: number;
      generation: number;
      envelopeHash: string;
      keyMaterial: SyncKeyMaterial;
    }
  | {
      ok: false;
      error: string;
      code: 'oversized' | 'malformed' | 'unsupported' | 'wrong-passphrase' | 'corrupted' | 'invalid-payload';
    };

export async function previewRemoteEnvelope(
  rawText: string,
  resolver: { passphrase?: string; keyMaterial?: SyncKeyMaterial | null },
): Promise<PreviewRemoteResult> {
  const shape = parseEnvelopeShape(rawText);
  if (!shape.ok) return shape;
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
  const envelopeHash = await sha256Hex(rawText.trim());
  const bookmarkCount = hydrated.bookmarks?.items.length ?? 0;
  const counts = countDocContent(hydrated.doc);
  if (bookmarkCount > 0) counts.bookmarks = bookmarkCount;
  return {
    ok: true,
    doc: hydrated.doc,
    counts,
    hasBookmarks: bookmarkCount > 0,
    bookmarkCount,
    generation: decrypted.envelope.generation,
    envelopeHash,
    keyMaterial: decrypted.keyMaterial,
  };
}

export type ApplyRemoteResult =
  | {
      ok: true;
      doc: Doc;
      nextState: SyncState;
      remoteBase: SyncBaseSnapshot;
      report: MergeReport;
      changed: boolean;
      docChanged: boolean;
      bookmarksChanged: boolean;
      diverged: boolean;
      replaced: boolean;
      adoptedWallpaperBlob?: SyncWallpaperBlob;
      mergedBookmarks?: SyncBookmarksPayload;
      adoptedBookmarkIds?: Record<string, string>;
      remoteBookmarks?: SyncBookmarksPayload;
      remoteAncestors: string[];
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
  options: {
    allowSameGeneration?: boolean;
    now?: number;
    baseOverride?: SyncBaseSnapshot | null;
    diverged?: boolean;
    mode?: FirstSyncMode;
    localWallpaperPrep?: LocalWallpaperPrep;
    bookmarksEnabled?: boolean;
    localBookmarks?: SyncBookmarksPayload;
    bookmarksMode?: FirstSyncMode;
  } = {},
): Promise<ApplyRemoteResult> {
  const shape = parseEnvelopeShape(rawText);
  if (!shape.ok) return shape;

  const incomingHash = await sha256Hex(rawText.trim());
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
  // Ancestry proof for safe 3-way merge:
  // 1. If the caller passes an explicit baseOverride, honour it directly.
  // 2. If there is no prior local base/envelopeHash, merge with base null (first sync).
  // 3. If the remote envelope lists our lastEnvelopeHash in its ancestorHashes, the
  //    remote envelope is a proven descendant of our last synced state: state.base is
  //    the true common ancestor and fast-forward is safe when !localDirty.
  // 4. Otherwise (either multi-step/asymmetric divergence where remote branched off an
  //    earlier revision, OR an older 1.2.0 envelope lacking ancestorHashes so ancestry
  //    cannot be proven), mark diverged = true (never fast-forward over local state!).
  //    Only reuse state.previousBase when its envelopeHash is provably present in the
  //    remote envelope's ancestorHashes; otherwise fall back safely to base = null so
  //    both sides count as changed, conflicts are reported, and no local edit/addition
  //    is silently reverted or deleted.
  let effectiveBase: SyncBaseSnapshot | null;
  let diverged = false;
  if ('baseOverride' in options) {
    effectiveBase = options.baseOverride ?? null;
    diverged = options.diverged ?? false;
  } else if (!state.base || !state.lastEnvelopeHash) {
    effectiveBase = null;
    diverged = false;
  } else if (incomingHash === state.lastEnvelopeHash || hydrated.ancestorHashes.includes(state.lastEnvelopeHash)) {
    effectiveBase = state.base;
    diverged = false;
  } else {
    diverged = true;
    const prevHash = state.previousBase?.envelopeHash ?? null;
    if (prevHash && hydrated.ancestorHashes.includes(prevHash)) {
      effectiveBase = state.previousBase ?? null;
    } else {
      effectiveBase = null;
    }
  }

  const replaceMode = options.mode === 'replace';
  const merged = replaceMode
    ? await buildReplacedDoc(localDoc, hydrated.doc, hydrated.orderKeys, options.now, {
        remoteWallpaperSynced: hydrated.wallpaperSynced,
        remoteWallpaperBlob: hydrated.wallpaperBlob,
        localWallpaperBlobHash: options.localWallpaperPrep?.blobHash ?? null,
      })
    : await mergeDocuments(localDoc, hydrated.doc, effectiveBase, {
        localOrderKeys,
        remoteOrderKeys: hydrated.orderKeys,
        now: options.now,
        remoteWallpaperSynced: hydrated.wallpaperSynced,
        remoteWallpaperBlob: hydrated.wallpaperBlob,
        localWallpaperBlobHash: options.localWallpaperPrep?.blobHash ?? null,
        localWallpaperOversized: options.localWallpaperPrep?.oversized ?? false,
      });

  const remoteBase: SyncBaseSnapshot = {
    ...(await computeBaseSnapshot(
      hydrated.doc,
      decrypted.envelope.generation,
      hydrated.orderKeys,
      hydrated.wallpaperBlob?.hash ?? null,
    )),
    envelopeHash: incomingHash,
    ...(hydrated.bookmarks
      ? {
          bookmarks: await computeBookmarkHashes(hydrated.bookmarks.items),
          bookmarkOrderKeys: hydrated.bookmarks.orderKeys,
        }
      : {}),
  };

  let mergedBookmarks: SyncBookmarksPayload | undefined;
  let adoptedBookmarkIds: Record<string, string> | undefined;
  let bookmarksChanged = false;
  if (options.bookmarksEnabled && options.localBookmarks) {
    if (hydrated.bookmarks) {
      const bmMode: FirstSyncMode = options.bookmarksMode ?? (replaceMode ? 'replace' : 'merge');
      const bmBase = effectiveBase?.bookmarks ? effectiveBase : null;
      try {
        const bmRes = await mergeBookmarkTrees(options.localBookmarks, hydrated.bookmarks, bmBase, {
          mode: bmMode,
          now: options.now,
        });
        mergedBookmarks = bmRes.payload;
        adoptedBookmarkIds = bmRes.adoptedIdMap;
        bookmarksChanged = bmRes.changed;
        merged.report.added += bmRes.added;
        merged.report.updated += bmRes.updated;
        merged.report.deleted += bmRes.deleted;
        merged.report.conflictsKeptLocal += bmRes.conflictsKeptLocal;
        merged.report.conflictsKeptRemote += bmRes.conflictsKeptRemote;
        merged.report.conflicts.push(...bmRes.conflicts);
      } catch (err) {
        return {
          ok: false,
          code: 'invalid-payload',
          error: (err as Error).message || 'Could not merge synced bookmarks.',
        };
      }
    } else {
      // Old 1.2.0 envelope or envelope from a browser with bookmarks sync off:
      // keep local bookmarks untouched (never delete them).
      mergedBookmarks = options.localBookmarks;
      bookmarksChanged = false;
    }
  }

  const nextWallpaperHash = merged.adoptedWallpaperBlob?.hash ?? options.localWallpaperPrep?.blobHash ?? null;
  const nextBase = await computeBaseSnapshot(merged.doc, decrypted.envelope.generation, merged.orderKeys, nextWallpaperHash);
  if (mergedBookmarks) {
    nextBase.bookmarks = await computeBookmarkHashes(mergedBookmarks.items);
    nextBase.bookmarkOrderKeys = mergedBookmarks.orderKeys;
  }
  const nextState: SyncState = {
    ...state,
    lastGeneration: Math.max(state.lastGeneration, decrypted.envelope.generation),
    lastEnvelopeHash: incomingHash,
    base: { ...nextBase, envelopeHash: incomingHash },
    knownAncestors: mergeAncestorHashes([incomingHash, state.lastEnvelopeHash], state.knownAncestors, hydrated.ancestorHashes),
    lastVaultSalt: decrypted.keyMaterial.vaultSalt,
    lastKdfIterations: decrypted.keyMaterial.iterations,
    lastKeyVerifier: state.rememberKey ? await computeKeyVerifier(decrypted.keyMaterial) : null,
    status: {
      ...state.status,
      lastReport: merged.report,
    },
  };

  return {
    ok: true,
    doc: merged.doc,
    nextState,
    remoteBase,
    report: merged.report,
    changed: merged.changed || bookmarksChanged,
    docChanged: merged.changed,
    bookmarksChanged,
    diverged: replaceMode ? false : diverged,
    replaced: replaceMode,
    ...(merged.adoptedWallpaperBlob ? { adoptedWallpaperBlob: merged.adoptedWallpaperBlob } : {}),
    ...(mergedBookmarks ? { mergedBookmarks } : {}),
    ...(adoptedBookmarkIds ? { adoptedBookmarkIds } : {}),
    ...(hydrated.bookmarks ? { remoteBookmarks: hydrated.bookmarks } : {}),
    remoteAncestors: hydrated.ancestorHashes,
    keyMaterial: decrypted.keyMaterial,
    envelopeHash: incomingHash,
    generation: decrypted.envelope.generation,
  };
}
