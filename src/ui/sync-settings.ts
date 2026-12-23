import type { Doc } from '../types';
import {
  clearSyncFileHandle,
  createNewSyncFile,
  downloadManualSyncFile,
  loadSyncFileHandle,
  pickExistingSyncFile,
  queryHandlePermission,
  readManualSyncFile,
  requestHandlePermission,
  saveSyncFileHandle,
  supportsFileSystemAccess,
} from '../sync/file-route';
import {
  clearRememberedSyncKey,
  getSessionSyncKey,
  loadRememberedSyncKey,
  loadSyncState,
  persistSyncKeyPreference,
  saveSyncState,
} from '../sync/state';
import { createSyncCoordinator } from '../sync/coordinator';
import { decryptSyncEnvelope } from '../sync/crypto';
import type { MergeReport, SyncKeyMaterial, SyncState } from '../sync/types';
import { el, showUndoToast, toast } from './dom';
import {
  openCreatePassphraseDialog,
  openMergeReportDialog,
  openUnlockPassphraseDialog,
} from './sync-modals';

export interface SyncSettingsCtx {
  getDoc: () => Doc;
  replaceDoc: (doc: Doc) => Promise<boolean>;
  rerenderAll: () => void;
  scheduleAutoSync?: () => void;
  cancelAutoSync?: () => void;
  /** Optional Group E extension: renders Route 2 below Route 1. */
  renderWebDavRoute?: (container: HTMLElement, state: SyncState, redraw: () => void) => void;
}

function routeLabel(route: SyncState['status']['route']): string {
  if (route === 'file') return 'Sync file';
  if (route === 'manual') return 'Manual file';
  if (route === 'webdav') return 'WebDAV';
  return 'None';
}

function showSyncUndoToast(ctx: SyncSettingsCtx, preMerge: Doc): void {
  showUndoToast('Sync merged changes', async () => {
    const ok = await ctx.replaceDoc(preMerge);
    if (ok) {
      ctx.rerenderAll();
      toast('Reverted last sync merge');
    }
  });
}

export function buildSyncSection(ctx: SyncSettingsCtx): HTMLElement {
  const wrap = el('section', { class: 'settings-section', 'data-section': 'sync' }, el('h3', { text: 'Sync' }));
  const content = el('div', { class: 'hint', text: 'Loading sync settings...' });
  wrap.append(content);

  const coordinator = createSyncCoordinator({
    getDoc: ctx.getDoc,
    replaceDoc: ctx.replaceDoc,
    onUndoAvailable: (prevDoc) => showSyncUndoToast(ctx, prevDoc),
  });

  const ensureKeyForFile = async (envelopeText?: string): Promise<SyncKeyMaterial | null> => {
    const existing = getSessionSyncKey() ?? await loadRememberedSyncKey();
    if (existing) return existing;
    if (envelopeText && envelopeText.trim().length > 0) {
      const unlocked = await openUnlockPassphraseDialog();
      if (!unlocked) return null;
      const dec = await decryptSyncEnvelope(envelopeText, { passphrase: unlocked.passphrase });
      if (!dec.ok) {
        toast(dec.error);
        return null;
      }
      await persistSyncKeyPreference(dec.keyMaterial, unlocked.rememberOnDevice);
      const st = await loadSyncState();
      await saveSyncState({ ...st, rememberKey: unlocked.rememberOnDevice });
      return dec.keyMaterial;
    }
    const created = await openCreatePassphraseDialog();
    if (!created) return null;
    await persistSyncKeyPreference(created.keyMaterial, created.rememberOnDevice);
    const st = await loadSyncState();
    await saveSyncState({ ...st, rememberKey: created.rememberOnDevice });
    return created.keyMaterial;
  };

  const render = async () => {
    const state = await loadSyncState();
    const key = getSessionSyncKey() ?? await loadRememberedSyncKey();
    const fsa = supportsFileSystemAccess();
    const handle = fsa ? await loadSyncFileHandle() : null;
    let needsReconnect = Boolean(state.status.needsReconnect);
    if (fsa && handle && state.fileEnabled) {
      const perm = await queryHandlePermission(handle, 'readwrite');
      needsReconnect = perm !== 'granted';
    }

    content.className = '';
    content.replaceChildren();

    // Route 1: Sync file (default route)
    const route1 = el('div', { class: 'sync-route-card', 'data-route': 'file' });
    route1.append(
      el('div', { class: 'sync-route-head' },
        el('strong', { text: 'Route 1: Sync file (default)' }),
        el('span', { class: 'hint', text: fsa ? (state.fileEnabled ? (needsReconnect ? 'Reconnect needed' : 'Ready') : 'Off') : 'Manual on Firefox' })),
      el('p', {
        class: 'hint',
        text: 'Sync through a folder you already have, like Google Drive, OneDrive or Dropbox. No account, no sign-in. The other browser picks the same file and merges.',
      }),
      el('p', {
        class: 'hint',
        text: 'All sync data is end-to-end encrypted with AES-256-GCM before it leaves the browser. Wallpapers stay local on each device and are not synced.',
      }),
    );

    if (fsa) {
      const actions = el('div', { class: 'control', style: 'flex-wrap:wrap;margin-top:8px' });
      if (handle && state.fileEnabled && needsReconnect) {
        route1.append(
          el('p', {
            class: 'sync-warning-box',
            role: 'status',
            text: 'Write permission was lost after restarting the browser. Automatic sync is paused until you reconnect.',
          }),
        );
        actions.append(el('button', {
          class: 'btn btn-primary',
          type: 'button',
          text: 'Reconnect sync file',
          onclick: async () => {
            const perm = await requestHandlePermission(handle, 'readwrite');
            if (perm !== 'granted') {
              toast('Permission was not granted. Sync remains paused.');
              await render();
              return;
            }
            const nextState = await loadSyncState();
            await saveSyncState({
              ...nextState,
              status: { ...nextState.status, needsReconnect: false, result: 'Reconnected. Ready to sync.' },
            });
            const k = await ensureKeyForFile();
            if (k) {
              const out = await coordinator.runFileSync(k, 'file');
              toast(out.message);
            }
            await render();
          },
        }));
      }

      actions.append(
        el('button', {
          class: 'btn',
          type: 'button',
          text: 'Create sync file',
          onclick: async () => {
            const picked = await createNewSyncFile();
            if (!picked) return;
            const k = await ensureKeyForFile();
            if (!k) return;
            await saveSyncFileHandle(picked);
            const cur = await loadSyncState();
            await saveSyncState({ ...cur, fileEnabled: true, primaryRoute: 'file' });
            const out = await coordinator.runFileSync(k, 'file');
            toast(out.message);
            await render();
          },
        }),
        el('button', {
          class: 'btn',
          type: 'button',
          text: 'Choose existing file',
          onclick: async () => {
            const picked = await pickExistingSyncFile();
            if (!picked) return;
            const fileText = await (await picked.getFile()).text().catch(() => '');
            const k = await ensureKeyForFile(fileText);
            if (!k) return;
            await saveSyncFileHandle(picked);
            const cur = await loadSyncState();
            await saveSyncState({ ...cur, fileEnabled: true, primaryRoute: 'file' });
            const out = await coordinator.runFileSync(k, 'file');
            toast(out.message);
            await render();
          },
        }),
      );

      if (state.fileEnabled) {
        actions.append(el('button', {
          class: 'btn btn-danger',
          type: 'button',
          text: 'Turn off file sync',
          onclick: async () => {
            ctx.cancelAutoSync?.();
            await clearSyncFileHandle();
            const cur = await loadSyncState();
            await saveSyncState({
              ...cur,
              fileEnabled: false,
              status: { ...cur.status, needsReconnect: false, result: 'File sync turned off.' },
            });
            await render();
          },
        }));
      }
      route1.append(actions);
    } else {
      const importInput = el('input', { type: 'file', accept: '.json,application/json', 'aria-label': 'Import sync file', hidden: true });
      importInput.addEventListener('change', async () => {
        const file = importInput.files?.[0];
        importInput.value = '';
        if (!file) return;
        const read = await readManualSyncFile(file);
        if (!read.ok) {
          toast(read.error);
          return;
        }
        const k = await ensureKeyForFile(read.text);
        if (!k) return;
        const out = await coordinator.importManualEnvelope(read.text, k);
        toast(out.message);
        if (out.ok && out.changed) ctx.rerenderAll();
        await render();
      });

      route1.append(
        el('p', {
          class: 'hint',
          text: 'Manual mode on Firefox: Firefox does not support automatic writes to a chosen folder file, so use export and import with the same encrypted sync file.',
        }),
        el('div', { class: 'control', style: 'flex-wrap:wrap;margin-top:8px' },
          el('button', {
            class: 'btn btn-primary',
            type: 'button',
            text: 'Export sync file (manual)',
            onclick: async () => {
              const k = await ensureKeyForFile();
              if (!k) return;
              const out = await coordinator.exportManualEnvelope(k);
              if (out.ok && out.envelopeText) {
                downloadManualSyncFile(out.envelopeText);
                toast('Encrypted sync file exported (manual)');
              } else {
                toast(out.message);
              }
              await render();
            },
          }),
          el('button', {
            class: 'btn',
            type: 'button',
            text: 'Import sync file (manual)',
            onclick: () => importInput.click(),
          }),
          importInput),
      );
    }

    // Passphrase controls
    const keyRow = el('div', { class: 'setting-row', style: 'margin-top:10px' },
      el('div', {},
        el('div', { text: 'Sync passphrase' }),
        el('div', {
          class: 'hint',
          text: key
            ? (state.rememberKey ? 'Unlocked (derived key remembered on this device).' : 'Unlocked for this browser session only.')
            : 'Locked. Create or unlock your passphrase to sync.',
        })),
      el('div', { class: 'control' },
        el('button', {
          class: 'btn',
          type: 'button',
          text: key ? 'Change passphrase' : 'Set up passphrase',
          onclick: async () => {
            const created = await openCreatePassphraseDialog();
            if (!created) return;
            await persistSyncKeyPreference(created.keyMaterial, created.rememberOnDevice);
            const cur = await loadSyncState();
            await saveSyncState({ ...cur, rememberKey: created.rememberOnDevice });
            toast('Sync passphrase ready');
            await render();
          },
        }),
        key
          ? el('button', {
              class: 'btn',
              type: 'button',
              text: 'Forget key',
              onclick: async () => {
                await clearRememberedSyncKey();
                const cur = await loadSyncState();
                await saveSyncState({ ...cur, rememberKey: false });
                toast('Derived key cleared from this device');
                await render();
              },
            })
          : null));

    // Status line
    const lastTime = state.status.lastSyncedAt ? new Date(state.status.lastSyncedAt).toLocaleString() : 'Never';
    const lastReport: MergeReport | null | undefined = state.status.lastReport;
    const statusBox = el('div', { class: 'sync-status-line', role: 'status' },
      el('div', {},
        el('div', {
          text: `Last synced: ${lastTime} | Route: ${routeLabel(state.status.route)} | ${state.status.result}`,
        }),
        state.status.backupState
          ? el('div', { class: 'hint', text: state.status.backupState })
          : null),
      el('div', { class: 'control' },
        lastReport
          ? el('button', {
              class: 'btn',
              type: 'button',
              text: 'View merge report',
              onclick: () => openMergeReportDialog(lastReport),
            })
          : null,
        el('button', {
          class: 'btn btn-primary',
          type: 'button',
          text: 'Sync now',
          onclick: async () => {
            if (!fsa && !state.webdavEnabled) {
              toast('On Firefox, use Export sync file (manual) or Import sync file (manual).');
              return;
            }
            const k = await ensureKeyForFile();
            if (!k) return;
            const out = await coordinator.runFileSync(k, 'file');
            toast(out.message);
            if (out.ok && out.changed) ctx.rerenderAll();
            await render();
          },
        })));

    content.append(route1, keyRow, statusBox);
    if (ctx.renderWebDavRoute) ctx.renderWebDavRoute(content, state, () => void render());
  };

  void render();
  return wrap;
}
