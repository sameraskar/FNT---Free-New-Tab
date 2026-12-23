import type { Doc } from '../types';
import { applyRemoteEnvelope, packSyncEnvelope } from './engine';
import {
  inspectSyncFileText,
  loadSyncFileHandle,
  queryHandlePermission,
  readSyncFileFromHandle,
  writeSyncFileAtomic,
  type SyncFileHandleLike,
} from './file-route';
import { sha256Hex } from './payload';
import { computeBaseSnapshot } from './merge';
import { loadRememberedSyncKey, loadSyncState, saveSyncState } from './state';
import type { MergeReport, SyncKeyMaterial, SyncState } from './types';

export interface SyncCoordinatorDeps {
  getDoc: () => Doc;
  replaceDoc: (doc: Doc) => Promise<boolean>;
  getHandle?: () => Promise<SyncFileHandleLike | null>;
  loadState?: () => Promise<SyncState>;
  saveState?: (state: SyncState) => Promise<void>;
  getKeyMaterial?: () => Promise<SyncKeyMaterial | null>;
  onStatusChange?: (state: SyncState) => void;
  onUndoAvailable?: (previousDoc: Doc, report: MergeReport) => void;
  /** Optional secondary mirror writer (used in Group E for dual-route backup). */
  mirrorEnvelope?: (envelopeText: string, generation: number) => Promise<{ ok: boolean; detail: string }>;
  /** Optional WebDAV primary runner (used in Group E when primaryRoute === 'webdav'). */
  runWebDavPrimary?: (keyMaterial: SyncKeyMaterial) => Promise<SyncRunOutcome>;
}

export interface SyncRunOutcome {
  ok: boolean;
  code?: 'ok' | 'no-key' | 'no-file' | 'permission' | 'partial' | 'conflict-copy' | 'replay' | 'wrong-passphrase' | 'error';
  message: string;
  report?: MergeReport | null;
  changed?: boolean;
  envelopeText?: string;
}

const DEFAULT_DEBOUNCE_MS = 2500;

export function createSyncCoordinator(deps: SyncCoordinatorDeps) {
  const getHandle = deps.getHandle ?? loadSyncFileHandle;
  const loadState = deps.loadState ?? loadSyncState;
  const saveState = deps.saveState ?? saveSyncState;
  const getKeyMaterial = deps.getKeyMaterial ?? loadRememberedSyncKey;

  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let running = false;

  const updateStatus = async (state: SyncState, patch: Partial<SyncState['status']>): Promise<SyncState> => {
    const next: SyncState = {
      ...state,
      status: {
        ...state.status,
        ...patch,
      },
    };
    await saveState(next);
    deps.onStatusChange?.(next);
    return next;
  };

  const cancelScheduledSync = () => {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
  };

  const scheduleAutoSync = (delayMs = DEFAULT_DEBOUNCE_MS) => {
    cancelScheduledSync();
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void (async () => {
        const state = await loadState();
        if (!state.fileEnabled && !state.webdavEnabled) return;
        const key = await getKeyMaterial();
        if (!key) return;
        if (state.primaryRoute === 'webdav' && state.webdavEnabled && deps.runWebDavPrimary) {
          await deps.runWebDavPrimary(key);
          return;
        }
        if (state.fileEnabled) {
          const handle = await getHandle();
          if (!handle) return;
          const perm = await queryHandlePermission(handle, 'readwrite');
          if (perm !== 'granted') {
            await updateStatus(state, {
              route: 'file',
              needsReconnect: true,
              result: 'Write permission lost. Click Reconnect sync file.',
            });
            return;
          }
          await runFileSync(key, 'file');
        }
      })();
    }, delayMs);
    (debounceTimer as unknown as { unref?: () => void }).unref?.();
  };

  const runFileSync = async (
    keyOverride?: SyncKeyMaterial,
    routeLabel: 'file' | 'manual' = 'file',
  ): Promise<SyncRunOutcome> => {
    if (running) return { ok: false, code: 'error', message: 'A sync is already running.' };
    running = true;
    try {
      const state = await loadState();
      const key = keyOverride ?? await getKeyMaterial();
      if (!key) {
        await updateStatus(state, { route: routeLabel, result: 'Enter your sync passphrase to continue.' });
        return { ok: false, code: 'no-key', message: 'Enter your sync passphrase to continue.' };
      }
      const handle = await getHandle();
      if (!handle) {
        await updateStatus(state, { route: routeLabel, result: 'No sync file selected yet.' });
        return { ok: false, code: 'no-file', message: 'No sync file selected yet.' };
      }

      const read = await readSyncFileFromHandle(handle);
      if (!read.ok) {
        await updateStatus(state, {
          route: routeLabel,
          needsReconnect: read.code === 'permission',
          result: read.error,
        });
        return {
          ok: false,
          code: read.code === 'permission' ? 'permission' : 'error',
          message: read.error,
        };
      }

      const check = await inspectSyncFileText(read.text, state.lastGeneration, state.lastEnvelopeHash);
      if (check.kind === 'partial') {
        const msg = check.reason ?? 'Sync file is incomplete; skipped merge.';
        await updateStatus(state, { route: routeLabel, needsReconnect: false, result: msg });
        return { ok: false, code: 'partial', message: msg };
      }
      if (check.kind === 'conflict-copy') {
        const msg = check.reason ?? 'Detected a conflict copy in the sync file.';
        await updateStatus(state, { route: routeLabel, needsReconnect: false, result: msg });
        return { ok: false, code: 'conflict-copy', message: msg };
      }

      const localDoc = deps.getDoc();
      const now = Date.now();
      let nextDoc = localDoc;
      let nextState = structuredClone(state);
      let report: MergeReport | null = null;
      let changed = false;

      if (check.kind === 'valid-envelope') {
        const isSameAsLast = state.lastEnvelopeHash !== null && check.hash === state.lastEnvelopeHash;
        if (!isSameAsLast) {
          const applied = await applyRemoteEnvelope(read.text, localDoc, state, { keyMaterial: key }, { now });
          if (!applied.ok) {
            await updateStatus(state, { route: routeLabel, needsReconnect: false, result: applied.error });
            return {
              ok: false,
              code: applied.code === 'replay' ? 'replay' : applied.code === 'wrong-passphrase' ? 'wrong-passphrase' : 'error',
              message: applied.error,
            };
          }
          report = applied.report;
          changed = applied.changed;
          nextDoc = applied.doc;
          nextState = structuredClone(applied.nextState);
          if (changed) {
            const preMerge = structuredClone(localDoc);
            const saved = await deps.replaceDoc(nextDoc);
            if (!saved) {
              const msg = 'Could not save the merged document locally.';
              await updateStatus(state, { route: routeLabel, needsReconnect: false, result: msg });
              return { ok: false, code: 'error', message: msg };
            }
            deps.onUndoAvailable?.(preMerge, report);
          }
        }
      }

      const packed = await packSyncEnvelope(nextDoc, nextState, key, nextState.base?.orderKeys);
      await writeSyncFileAtomic(handle, packed.envelopeText);
      const envHash = await sha256Hex(packed.envelopeText);
      nextState.lastGeneration = packed.generation;
      nextState.lastEnvelopeHash = envHash;
      nextState.base = await computeBaseSnapshot(nextDoc, packed.generation, packed.orderKeys);

      let backupState: string | null = null;
      if (nextState.webdavEnabled && deps.mirrorEnvelope) {
        const mirrored = await deps.mirrorEnvelope(packed.envelopeText, packed.generation);
        backupState = mirrored.ok ? `Backup mirror updated (${mirrored.detail}).` : `Backup mirror failed: ${mirrored.detail}`;
      }

      const summary = report
        ? `Synced: +${report.added} added, ${report.updated} updated, ${report.deleted} deleted${report.conflicts.length ? `, ${report.conflicts.length} conflict(s)` : ''}.`
        : 'Synced.';
      nextState.status = {
        lastSyncedAt: new Date(now).toISOString(),
        route: routeLabel,
        result: summary,
        backupState,
        needsReconnect: false,
        lastReport: report ?? state.status.lastReport ?? null,
      };
      await saveState(nextState);
      deps.onStatusChange?.(nextState);
      return { ok: true, code: 'ok', message: summary, report, changed, envelopeText: packed.envelopeText };
    } catch (err) {
      const msg = (err as Error).message || 'Sync failed.';
      const state = await loadState();
      await updateStatus(state, { route: routeLabel, result: msg });
      return { ok: false, code: 'error', message: msg };
    } finally {
      running = false;
    }
  };

  const exportManualEnvelope = async (keyOverride?: SyncKeyMaterial): Promise<SyncRunOutcome> => {
    const state = await loadState();
    const key = keyOverride ?? await getKeyMaterial();
    if (!key) return { ok: false, code: 'no-key', message: 'Set up or unlock your sync passphrase first.' };
    const now = Date.now();
    const doc = deps.getDoc();
    const packed = await packSyncEnvelope(doc, state, key, state.base?.orderKeys);
    const envHash = await sha256Hex(packed.envelopeText);
    const nextState: SyncState = {
      ...state,
      lastGeneration: packed.generation,
      lastEnvelopeHash: envHash,
      base: await computeBaseSnapshot(doc, packed.generation, packed.orderKeys),
      status: {
        ...state.status,
        lastSyncedAt: new Date(now).toISOString(),
        route: 'manual',
        result: 'Exported encrypted sync file (manual).',
        needsReconnect: false,
      },
    };
    await saveState(nextState);
    deps.onStatusChange?.(nextState);
    return { ok: true, code: 'ok', message: 'Exported encrypted sync file.', envelopeText: packed.envelopeText };
  };

  const importManualEnvelope = async (text: string, keyOverride?: SyncKeyMaterial): Promise<SyncRunOutcome> => {
    const state = await loadState();
    const key = keyOverride ?? await getKeyMaterial();
    if (!key) return { ok: false, code: 'no-key', message: 'Enter your sync passphrase to unlock this file.' };
    const check = await inspectSyncFileText(text, state.lastGeneration, state.lastEnvelopeHash);
    if (check.kind === 'empty') return { ok: false, code: 'partial', message: 'The selected sync file is empty.' };
    if (check.kind === 'partial') return { ok: false, code: 'partial', message: check.reason ?? 'Sync file is incomplete.' };
    if (check.kind === 'conflict-copy') {
      return { ok: false, code: 'conflict-copy', message: check.reason ?? 'Conflict copy detected.' };
    }
    const localDoc = deps.getDoc();
    const now = Date.now();
    const applied = await applyRemoteEnvelope(text, localDoc, state, { keyMaterial: key }, { now });
    if (!applied.ok) {
      await updateStatus(state, { route: 'manual', result: applied.error });
      return {
        ok: false,
        code: applied.code === 'replay' ? 'replay' : applied.code === 'wrong-passphrase' ? 'wrong-passphrase' : 'error',
        message: applied.error,
      };
    }
    if (applied.changed) {
      const preMerge = structuredClone(localDoc);
      const saved = await deps.replaceDoc(applied.doc);
      if (!saved) {
        return { ok: false, code: 'error', message: 'Could not save merged document locally.' };
      }
      deps.onUndoAvailable?.(preMerge, applied.report);
    }
    const nextState: SyncState = {
      ...state,
      lastGeneration: Math.max(state.lastGeneration, applied.generation),
      lastEnvelopeHash: check.hash,
      base: applied.nextState.base,
      status: {
        lastSyncedAt: new Date(now).toISOString(),
        route: 'manual',
        result: `Merged (manual): +${applied.report.added} added, ${applied.report.updated} updated, ${applied.report.deleted} deleted${applied.report.conflicts.length ? `, ${applied.report.conflicts.length} conflict(s)` : ''}.`,
        needsReconnect: false,
        lastReport: applied.report,
      },
    };
    await saveState(nextState);
    deps.onStatusChange?.(nextState);
    return {
      ok: true,
      code: 'ok',
      message: nextState.status.result,
      report: applied.report,
      changed: applied.changed,
    };
  };

  return {
    runFileSync,
    exportManualEnvelope,
    importManualEnvelope,
    scheduleAutoSync,
    cancelScheduledSync,
  };
}
