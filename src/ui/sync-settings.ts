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
import { decryptSyncEnvelope, parseEnvelopeShape } from '../sync/crypto';
import type { MergeReport, SyncKeyMaterial, SyncRouteKind, SyncState } from '../sync/types';
import { originPatternFor, requestOriginPermission } from '../platform/index';
import { clearWebDavConfig, loadWebDavConfig, saveWebDavConfig, webdavGet } from '../sync/webdav';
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

  const readActiveEnvelopeText = async (
    state: SyncState,
    handleOverride?: Awaited<ReturnType<typeof loadSyncFileHandle>>,
  ): Promise<string | undefined> => {
    if (state.primaryRoute === 'webdav' && state.webdavEnabled) {
      const cfg = await loadWebDavConfig();
      if (cfg) {
        const got = await webdavGet(cfg);
        if (got.ok && !got.empty) return got.text;
      }
      return undefined;
    }
    if (state.fileEnabled) {
      const handle = handleOverride ?? await loadSyncFileHandle();
      if (handle) {
        const perm = await queryHandlePermission(handle, 'readwrite');
        if (perm === 'granted') {
          const text = await (await handle.getFile()).text().catch(() => '');
          if (text.trim().length > 0) return text;
        }
      }
    }
    if (state.webdavEnabled) {
      const cfg = await loadWebDavConfig();
      if (cfg) {
        const got = await webdavGet(cfg);
        if (got.ok && !got.empty) return got.text;
      }
    }
    return undefined;
  };

  const ensureKeyForFile = async (envelopeText?: string): Promise<SyncKeyMaterial | null> => {
    const existing = getSessionSyncKey() ?? await loadRememberedSyncKey();
    const trimmed = envelopeText?.trim() ?? '';
    const parsedShape = trimmed.length > 0 ? parseEnvelopeShape(trimmed) : null;

    if (parsedShape?.ok) {
      const env = parsedShape.envelope;
      const matchesSalt =
        existing !== null &&
        existing.vaultSalt === env.kdf.vaultSalt &&
        existing.iterations === env.kdf.iterations;
      if (matchesSalt && existing) return existing;

      const mismatchNote = existing
        ? 'Your current session key does not match this sync file. Enter the passphrase that created this sync file to unlock it.'
        : undefined;
      const unlocked = await openUnlockPassphraseDialog(mismatchNote ? { note: mismatchNote } : undefined);
      if (!unlocked) return null;
      const dec = await decryptSyncEnvelope(trimmed, { passphrase: unlocked.passphrase });
      if (!dec.ok) {
        toast(dec.error);
        return null;
      }
      await persistSyncKeyPreference(dec.keyMaterial, unlocked.rememberOnDevice);
      const st = await loadSyncState();
      await saveSyncState({ ...st, rememberKey: unlocked.rememberOnDevice });
      return dec.keyMaterial;
    }

    if (existing) return existing;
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
            const existingText = await readActiveEnvelopeText(nextState, handle);
            const k = await ensureKeyForFile(existingText);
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
            const cur = await loadSyncState();
            const hasActiveTarget = cur.fileEnabled || cur.webdavEnabled;
            const prevKey = getSessionSyncKey() ?? await loadRememberedSyncKey();
            const prevRemember = cur.rememberKey;
            if (key && hasActiveTarget) {
              const existingText = await readActiveEnvelopeText(cur);
              if (existingText) {
                const unlockedOld = await ensureKeyForFile(existingText);
                if (!unlockedOld) return;
                const syncFirst = await coordinator.runSyncNow(unlockedOld);
                if (!syncFirst.ok) {
                  toast(`Could not sync before changing passphrase: ${syncFirst.message}`);
                  await render();
                  return;
                }
              }
            }
            const created = await openCreatePassphraseDialog();
            if (!created) return;
            await persistSyncKeyPreference(created.keyMaterial, created.rememberOnDevice);
            await saveSyncState({ ...cur, rememberKey: created.rememberOnDevice });
            if (key && hasActiveTarget) {
              const reenc = await coordinator.reencryptActiveTarget(created.keyMaterial);
              if (!reenc.ok) {
                // Restore previous key so the remote file is never stranded.
                await persistSyncKeyPreference(prevKey, prevRemember);
                await saveSyncState({ ...cur, rememberKey: prevRemember });
                toast(`Passphrase not changed: ${reenc.message}`);
                await render();
                return;
              }
              toast(reenc.message);
              await render();
              return;
            }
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
            const cur = await loadSyncState();
            const existingText = await readActiveEnvelopeText(cur);
            const k = await ensureKeyForFile(existingText);
            if (!k) return;
            const out = await coordinator.runSyncNow(k);
            toast(out.message);
            if (out.ok && out.changed) ctx.rerenderAll();
            await render();
          },
        })));

    // Route 2: WebDAV (optional extra), directly below Route 1
    const existingDav = await loadWebDavConfig();
    const urlInput = el('input', {
      class: 'input',
      type: 'url',
      placeholder: 'https://app.koofr.net/dav/Koofr/free-new-tab-sync.json',
      value: existingDav?.url ?? '',
      'aria-label': 'WebDAV file URL',
    }) as HTMLInputElement;
    const userInput = el('input', {
      class: 'input',
      type: 'text',
      autocomplete: 'username',
      placeholder: 'Username or email',
      value: existingDav?.username ?? '',
      'aria-label': 'WebDAV username',
    }) as HTMLInputElement;
    const passInput = el('input', {
      class: 'input',
      type: 'password',
      autocomplete: 'current-password',
      placeholder: 'App password (stored locally only)',
      value: existingDav?.appPassword ?? '',
      'aria-label': 'WebDAV app password',
    }) as HTMLInputElement;
    const davError = el('div', { class: 'error', role: 'alert' });

    const route2 = el('div', { class: 'sync-route-card', 'data-route': 'webdav' },
      el('div', { class: 'sync-route-head' },
        el('strong', { text: 'Route 2: WebDAV (optional extra)' }),
        el('span', { class: 'sync-badge', text: state.webdavEnabled ? 'Enabled' : 'Optional extra' })),
      el('p', {
        class: 'hint',
        text: 'Sync through your own WebDAV server, for example Koofr or Nextcloud. You need an account there and an app password. Nobody has to add this.',
      }),
      el('p', {
        class: 'hint',
        text: 'Your app password is stored locally in this browser only. It is never placed inside the encrypted sync file and never logged.',
      }),
      el('div', { class: 'field' }, el('label', { text: 'WebDAV file URL' }), urlInput),
      el('div', { class: 'field' }, el('label', { text: 'Username' }), userInput),
      el('div', { class: 'field' }, el('label', { text: 'App password' }), passInput),
      davError,
      el('div', { class: 'sync-actions-row' },
        el('button', {
          class: 'btn',
          type: 'button',
          text: state.webdavEnabled ? 'Save & sync WebDAV' : 'Enable WebDAV',
          onclick: async () => {
            davError.textContent = '';
            const rawUrl = urlInput.value.trim();
            if (!originPatternFor(rawUrl)) {
              davError.textContent = 'Enter a valid https:// or http:// WebDAV file URL.';
              return;
            }
            if (!userInput.value.trim() || !passInput.value) {
              davError.textContent = 'Enter both your username and app password.';
              return;
            }
            // Request origin permission ONLY at enable time, for this exact origin.
            const granted = await requestOriginPermission(rawUrl);
            if (!granted) {
              davError.textContent = 'Site permission was denied. WebDAV sync was not enabled.';
              return;
            }
            const cfg = { url: rawUrl, username: userInput.value.trim(), appPassword: passInput.value };
            await saveWebDavConfig(cfg);
            const cur = await loadSyncState();
            const nextPrimary: SyncRouteKind = cur.fileEnabled ? cur.primaryRoute : 'webdav';
            await saveSyncState({ ...cur, webdavEnabled: true, primaryRoute: nextPrimary });

            const probe = await webdavGet(cfg);
            if (!probe.ok) {
              davError.textContent = probe.error;
              await render();
              return;
            }
            const k = await ensureKeyForFile(probe.empty ? undefined : probe.text);
            if (k) {
              const out = cur.fileEnabled && cur.primaryRoute === 'file'
                ? await coordinator.runFileSync(k, 'file')
                : await coordinator.runWebDavSync(k);
              toast(out.message);
              if (out.ok && out.changed) ctx.rerenderAll();
            }
            await render();
          },
        }),
        state.webdavEnabled
          ? el('button', {
              class: 'btn btn-danger',
              type: 'button',
              text: 'Turn off WebDAV',
              onclick: async () => {
                ctx.cancelAutoSync?.();
                await clearWebDavConfig();
                const cur = await loadSyncState();
                await saveSyncState({
                  ...cur,
                  webdavEnabled: false,
                  primaryRoute: cur.fileEnabled ? 'file' : cur.primaryRoute,
                  status: { ...cur.status, backupState: null, result: 'WebDAV sync turned off.' },
                });
                toast('WebDAV sync turned off');
                await render();
              },
            })
          : null));

    // Primary route selector shown only when both routes are enabled.
    let primaryRow: HTMLElement | null = null;
    if (state.fileEnabled && state.webdavEnabled) {
      const select = el('select', { class: 'select', 'aria-label': 'Primary sync route', style: 'max-width:200px' },
        el('option', { value: 'file', text: 'Sync file (Route 1)' }),
        el('option', { value: 'webdav', text: 'WebDAV (Route 2)' }));
      select.value = state.primaryRoute;
      select.addEventListener('change', async () => {
        const cur = await loadSyncState();
        await saveSyncState({ ...cur, primaryRoute: select.value === 'webdav' ? 'webdav' : 'file' });
        await render();
      });
      primaryRow = el('div', { class: 'setting-row' },
        el('div', {},
          el('div', { text: 'Primary sync route' }),
          el('div', { class: 'hint', text: 'The primary route merges changes. The second route mirrors the same encrypted envelope as a backup.' })),
        select);
    }

    content.append(route1, route2, ...(primaryRow ? [primaryRow] : []), keyRow, statusBox);
    if (ctx.renderWebDavRoute) ctx.renderWebDavRoute(content, state, () => void render());
  };

  void render();
  return wrap;
}
