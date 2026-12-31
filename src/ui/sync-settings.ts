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
  computeKeyVerifier,
  loadRememberedSyncKey,
  loadSyncState,
  persistSyncKeyPreference,
  saveSyncState,
} from '../sync/state';
import { createSyncCoordinator } from '../sync/coordinator';
import { decryptSyncEnvelope, deriveMasterKey, parseEnvelopeShape } from '../sync/crypto';
import { previewRemoteEnvelope } from '../sync/engine';
import { countDocContent, isUntouchedStarterDoc, shouldPromptFirstSyncChoice } from '../sync/merge';
import { clearLocalBookmarksMap, getDefaultBookmarksApi, loadLocalBookmarksMap, readLocalBookmarks } from '../sync/bookmarks';
import { decodeBase64 } from '../data/base64';
import {
  SYNC_MAX_ENVELOPE_BYTES,
  SYNC_PBKDF2_ITERATIONS,
  type FirstSyncMode,
  type MergeReport,
  type SyncKeyMaterial,
  type SyncRouteKind,
  type SyncState,
} from '../sync/types';
import { originPatternFor, requestOriginPermission, requestPermission } from '../platform/index';
import { clearWebDavConfig, isValidWebDavUrl, loadWebDavConfig, saveWebDavConfig, webdavGet } from '../sync/webdav';
import { confirmDialog, el, showUndoToast, toast } from './dom';
import {
  openCreatePassphraseDialog,
  openFirstSyncChoiceDialog,
  openMergeReportDialog,
  openUnlockPassphraseDialog,
} from './sync-modals';

export type WebDavProviderId = 'koofr' | 'nextcloud' | 'other';

export const WEBDAV_PRESETS: Record<WebDavProviderId, {
  label: string;
  defaultUrl: string;
  placeholder: string;
}> = {
  koofr: {
    label: 'Koofr',
    defaultUrl: 'https://app.koofr.net/dav/Koofr/free-new-tab-sync.json',
    placeholder: 'https://app.koofr.net/dav/Koofr/free-new-tab-sync.json',
  },
  nextcloud: {
    label: 'Nextcloud',
    defaultUrl: 'https://your-server.example/remote.php/dav/files/YOUR-USERNAME/free-new-tab-sync.json',
    placeholder: 'https://cloud.example.com/remote.php/dav/files/alice/free-new-tab-sync.json',
  },
  other: {
    label: 'Other WebDAV',
    defaultUrl: '',
    placeholder: 'https://dav.example.com/folder/free-new-tab-sync.json',
  },
};

const KNOWN_TEMPLATE_URLS = new Set<string>(
  Object.values(WEBDAV_PRESETS).map((p) => p.defaultUrl).filter(Boolean),
);

function detectProvider(url: string): WebDavProviderId {
  if (!url) return 'koofr';
  if (/koofr\.net/i.test(url)) return 'koofr';
  if (/remote\.php\/dav/i.test(url)) return 'nextcloud';
  return 'other';
}

function externalLink(href: string, label: string): HTMLElement {
  return el('a', {
    href,
    text: label,
    target: '_blank',
    rel: 'noopener noreferrer',
  });
}

function buildProviderSteps(provider: WebDavProviderId): HTMLElement {
  const list = el('ol', { class: 'sync-steps', 'data-provider-steps': provider });
  if (provider === 'koofr') {
    list.append(
      el('li', {}, 'Create a free account at ', externalLink('https://koofr.eu', 'koofr.eu'), ' or sign in at ', externalLink('https://app.koofr.net', 'app.koofr.net'), '.'),
      el('li', { text: 'Click your profile picture, open Preferences, then Password.' }),
      el('li', { text: 'Under App passwords, type Free New Tab, click Generate, and copy it (shown once; your normal password will not work).' }),
      el('li', { text: 'Enter your Koofr email and that app password below. The link is already filled in.' }),
      el('li', { text: 'Click Enable WebDAV and allow the site permission.' }),
      el('li', { text: 'Use the same link, email, app password and sync passphrase in the other browser.' }),
    );
    return list;
  }
  if (provider === 'nextcloud') {
    list.append(
      el('li', { text: 'Replace your-server.example and YOUR-USERNAME in the link below with your Nextcloud server and username.' }),
      el('li', { text: 'In Nextcloud, open Personal settings, then Security, then Devices and sessions.' }),
      el('li', { text: 'Type Free New Tab, click Create new app password, and copy it (your normal password may not work).' }),
      el('li', { text: 'Enter your Nextcloud username and that app password below, then click Enable WebDAV and allow the permission.' }),
      el('li', { text: 'Use the same link, username, app password and sync passphrase in the other browser.' }),
    );
    return list;
  }
  list.append(
    el('li', { text: 'Enter the full https WebDAV link to your sync file. The parent folder must already exist.' }),
    el('li', { text: 'Enter your username and app password (or WebDAV password if your host does not use app passwords).' }),
    el('li', { text: 'Click Enable WebDAV and allow the site permission for that server.' }),
    el('li', { text: 'Use the same link, username, app password and sync passphrase in the other browser.' }),
  );
  return list;
}

export interface SyncSettingsCtx {
  getDoc: () => Doc;
  replaceDoc: (doc: Doc) => Promise<boolean>;
  getBlob?: (key: string) => Promise<Blob | null>;
  putBlob?: (key: string, blob: Blob) => Promise<void>;
  rerenderAll: () => void;
  coordinator?: ReturnType<typeof createSyncCoordinator>;
  scheduleAutoSync?: () => void;
  cancelAutoSync?: () => void;
}

function routeLabel(route: SyncState['status']['route']): string {
  if (route === 'file') return 'Sync file';
  if (route === 'manual') return 'Manual file';
  if (route === 'webdav') return 'WebDAV';
  return 'None';
}

const UNDO_SYNC_CONFIRM_TITLE = 'Undo last sync merge?';
const UNDO_SYNC_CONFIRM_MESSAGE = 'This restores your page to how it was before the last merge. On your next sync, these changes will also revert on your other synced browsers, including removing items that arrived in that merge.';
const UNDO_REPLACE_CONFIRM_TITLE = 'Undo sync replace?';
const UNDO_REPLACE_CONFIRM_MESSAGE = 'This restores your local page to how it was before replacing it with the synced copy. Your remote sync file is not changed.';

function showSyncUndoToast(
  ctx: SyncSettingsCtx,
  coordinator: ReturnType<typeof createSyncCoordinator>,
  kind: 'merge' | 'replace' = 'merge',
): void {
  const isReplace = kind === 'replace';
  showUndoToast(isReplace ? 'Replaced with synced copy' : 'Synced: merged changes', async () => {
    const confirmed = await confirmDialog(
      isReplace ? UNDO_REPLACE_CONFIRM_TITLE : UNDO_SYNC_CONFIRM_TITLE,
      isReplace ? UNDO_REPLACE_CONFIRM_MESSAGE : UNDO_SYNC_CONFIRM_MESSAGE,
      isReplace ? 'Restore local copy' : 'Undo merge',
      true,
    );
    if (!confirmed) return;
    const res = await coordinator.undoLastMerge();
    toast(res.message);
    if (res.ok) ctx.rerenderAll();
  });
}

function sameOrigin(rawA: string, rawB: string): boolean {
  try {
    return new URL(rawA.trim()).origin === new URL(rawB.trim()).origin;
  } catch {
    return false;
  }
}

function reportErr(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback;
}

export function buildSyncSection(ctx: SyncSettingsCtx): HTMLElement {
  const wrap = el('section', { class: 'settings-section', 'data-section': 'sync' }, el('h3', { text: 'Sync' }));
  const content = el('div', { class: 'hint', text: 'Loading sync settings...' });
  wrap.append(content);

  // Share the app-level coordinator so auto-sync and manual Sync now share one mutex.
  const coordinator: ReturnType<typeof createSyncCoordinator> = ctx.coordinator ?? createSyncCoordinator({
    getDoc: ctx.getDoc,
    replaceDoc: ctx.replaceDoc,
    getBlob: ctx.getBlob,
    putBlob: ctx.putBlob,
    onUndoAvailable: (_prev, _report, kind) => showSyncUndoToast(ctx, coordinator, kind ?? 'merge'),
  });

  // Draft UI state preserved across re-renders.
  let draftInitialized = false;
  let draftProvider: WebDavProviderId = 'koofr';
  let draftUrl = WEBDAV_PRESETS.koofr.defaultUrl;
  let draftUrlEdited = false;
  let draftUsername = '';
  let draftPassword = '';
  let davDetailsOpen = false;
  let inlineDavError = '';
  let inlineSyncError = '';

  const safeSaveState = async (next: SyncState): Promise<boolean> => {
    try {
      await saveSyncState(next);
      return true;
    } catch (err) {
      const msg = reportErr(err, 'Could not save sync state.');
      inlineSyncError = msg;
      toast(msg);
      return false;
    }
  };

  const reportSyncOutcome = (out: { ok: boolean; changed?: boolean; message: string }) => {
    // Keep the Undo toast intact whenever a Replace or merge already mutated local state.
    if (coordinator.canUndo()) {
      if (!out.ok) inlineSyncError = out.message;
      return;
    }
    toast(out.message);
  };

  const readAnyActiveEnvelopeText = async (
    state: SyncState,
    handleOverride?: Awaited<ReturnType<typeof loadSyncFileHandle>>,
  ): Promise<string | undefined> => {
    const readFileEnv = async (): Promise<string | undefined> => {
      if (!state.fileEnabled && !handleOverride) return undefined;
      const handle = handleOverride ?? await loadSyncFileHandle();
      if (!handle) return undefined;
      const perm = await queryHandlePermission(handle, 'readwrite');
      if (perm !== 'granted') return undefined;
      const f = await handle.getFile();
      if (f.size > SYNC_MAX_ENVELOPE_BYTES) return undefined;
      const text = await f.text().catch(() => '');
      return text.trim().length > 0 ? text : undefined;
    };
    const readDavEnv = async (): Promise<string | undefined> => {
      if (!state.webdavEnabled) return undefined;
      const cfg = await loadWebDavConfig();
      if (!cfg) return undefined;
      const got = await webdavGet(cfg);
      return got.ok && !got.empty ? got.text : undefined;
    };
    if (state.primaryRoute === 'webdav' && state.webdavEnabled) {
      // Never fall back to the secondary mirror when primary WebDAV is active,
      // so a stale mirror cannot unlock or overwrite primary key/salt state.
      return readDavEnv();
    }
    if (state.fileEnabled) {
      return readFileEnv();
    }
    return readDavEnv();
  };

  const ensureKeyForFile = async (envelopeText?: string): Promise<SyncKeyMaterial | null> => {
    const existing = await loadRememberedSyncKey();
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
      try {
        await persistSyncKeyPreference(dec.keyMaterial, unlocked.rememberOnDevice);
        const st = await loadSyncState();
        await safeSaveState({
          ...st,
          rememberKey: unlocked.rememberOnDevice,
          lastVaultSalt: dec.keyMaterial.vaultSalt,
          lastKdfIterations: dec.keyMaterial.iterations,
          lastKeyVerifier: unlocked.rememberOnDevice ? await computeKeyVerifier(dec.keyMaterial) : null,
        });
      } catch (err) {
        toast(reportErr(err, 'Could not save sync key preference.'));
      }
      return dec.keyMaterial;
    }

    if (existing) return existing;

    // Never offer Create when a passphrase already exists in state.
    const st = await loadSyncState();
    if (st.lastVaultSalt) {
      // When rememberKey is off, storage.local keeps no verifier.
      // Require double-entry confirmation and offer optional verification against
      // an existing sync file so single-keystroke typos cannot slip into exports.
      const unlocked = await openUnlockPassphraseDialog(
        st.lastKeyVerifier
          ? { note: 'A sync passphrase already exists on this browser. Enter it to unlock.' }
          : {
              note: 'A sync passphrase already exists on this browser. Because Remember on this device is off, no saved verifier is stored; enter your passphrase twice to prevent typos, or select an existing sync file to verify it.',
              requireConfirm: true,
              onVerifyFile: async (text, passphrase) => {
                const dec = await decryptSyncEnvelope(text, { passphrase });
                if (!dec.ok) return { ok: false, error: dec.error };
                if (st.lastVaultSalt && dec.keyMaterial.vaultSalt !== st.lastVaultSalt) {
                  return { ok: false, error: 'That sync file belongs to a different vault passphrase.' };
                }
                return { ok: true, keyMaterial: dec.keyMaterial };
              },
            },
      );
      if (!unlocked) return null;
      // Reuse keyMaterial derived during file verification to avoid a second 600k PBKDF2 run.
      const derived = unlocked.verifiedKey ?? await deriveMasterKey(
        unlocked.passphrase,
        decodeBase64(st.lastVaultSalt),
        st.lastKdfIterations ?? SYNC_PBKDF2_ITERATIONS,
      );
      const verifier = await computeKeyVerifier(derived);
      // Verify derived key against stored non-secret verifier so typos cannot be saved or exported.
      if (st.lastKeyVerifier && verifier !== st.lastKeyVerifier) {
        toast('Wrong passphrase. Check your spelling and try again.');
        return null;
      }
      try {
        await persistSyncKeyPreference(derived, unlocked.rememberOnDevice);
        const latest = await loadSyncState();
        await safeSaveState({
          ...latest,
          rememberKey: unlocked.rememberOnDevice,
          lastVaultSalt: derived.vaultSalt,
          lastKdfIterations: derived.iterations,
          lastKeyVerifier: unlocked.rememberOnDevice ? verifier : null,
        });
      } catch (err) {
        toast(reportErr(err, 'Could not save sync key preference.'));
      }
      return derived;
    }

    const created = await openCreatePassphraseDialog();
    if (!created) return null;
    try {
      await persistSyncKeyPreference(created.keyMaterial, created.rememberOnDevice);
      const latest = await loadSyncState();
      await safeSaveState({
        ...latest,
        rememberKey: created.rememberOnDevice,
        lastVaultSalt: created.keyMaterial.vaultSalt,
        lastKdfIterations: created.keyMaterial.iterations,
        lastKeyVerifier: created.rememberOnDevice ? await computeKeyVerifier(created.keyMaterial) : null,
      });
    } catch (err) {
      toast(reportErr(err, 'Could not save sync key preference.'));
    }
    return created.keyMaterial;
  };

  const resolveFirstSyncMode = async (
    envelopeText: string | undefined,
    key: SyncKeyMaterial,
    state: SyncState,
  ): Promise<FirstSyncMode | null> => {
    const trimmed = envelopeText?.trim() ?? '';
    if (!trimmed) return 'merge';
    if (state.lastGeneration > 0 || state.lastEnvelopeHash !== null) return 'merge';
    const preview = await previewRemoteEnvelope(trimmed, { keyMaterial: key });
    if (!preview.ok) return 'merge';
    const localDoc = ctx.getDoc();
    const localCounts = countDocContent(localDoc);
    let localBookmarkCount = 0;
    if (state.bookmarksEnabled) {
      try {
        const bmApi = getDefaultBookmarksApi();
        if (bmApi) {
          const localMap = await loadLocalBookmarksMap();
          const snap = await readLocalBookmarks(bmApi, localMap);
          localBookmarkCount = snap.payload.items.length;
          if (localBookmarkCount > 0) localCounts.bookmarks = localBookmarkCount;
        }
      } catch {
        /* ignore bookmark count error during preview */
      }
    }
    const shouldPromptDoc = shouldPromptFirstSyncChoice(localDoc, preview.doc, state);
    const shouldPromptBookmarks = localBookmarkCount > 0 && preview.hasBookmarks;
    if (!shouldPromptDoc && !shouldPromptBookmarks) return 'merge';
    const starterOnly = isUntouchedStarterDoc(localDoc) && localBookmarkCount === 0;
    return openFirstSyncChoiceDialog({
      localCounts,
      remoteCounts: preview.counts,
      defaultChoice: starterOnly ? 'replace' : 'merge',
      starterOnly,
      scope: 'all',
    });
  };

  const render = async () => {
    const state = await loadSyncState();
    const key = await loadRememberedSyncKey();
    const fsa = supportsFileSystemAccess();
    const handle = fsa ? await loadSyncFileHandle() : null;
    let needsReconnect = Boolean(state.status.needsReconnect);
    if (fsa && handle && state.fileEnabled) {
      const perm = await queryHandlePermission(handle, 'readwrite');
      needsReconnect = perm !== 'granted';
    }

    const existingDav = await loadWebDavConfig();
    if (!draftInitialized) {
      draftInitialized = true;
      if (existingDav) {
        draftProvider = detectProvider(existingDav.url);
        draftUrl = existingDav.url;
        draftUrlEdited = !KNOWN_TEMPLATE_URLS.has(existingDav.url);
        draftUsername = existingDav.username;
      } else {
        draftProvider = 'koofr';
        draftUrl = WEBDAV_PRESETS.koofr.defaultUrl;
        draftUrlEdited = false;
        draftUsername = '';
      }
      draftPassword = '';
    }

    content.className = '';
    content.replaceChildren();

    // Route 1: Synced folder (recommended)
    const route1 = el('div', { class: 'sync-route-card', 'data-route': 'file' });
    route1.append(
      el('div', { class: 'sync-route-head' },
        el('div', { class: 'sync-route-title' },
          el('strong', { text: 'Synced folder' }),
          el('span', { class: 'sync-badge sync-badge-rec', text: 'Recommended' })),
        el('span', { class: 'hint', text: fsa ? (state.fileEnabled ? (needsReconnect ? 'Reconnect needed' : 'Ready') : 'Off') : 'Manual on Firefox' })),
      el('p', {
        class: 'hint',
        text: 'Sync through a folder you already have, like Google Drive, OneDrive or Dropbox. Pick the same file in another browser to merge.',
      }),
      el('p', {
        class: 'hint',
        text: 'Encrypted with AES-256-GCM before saving. Wallpapers sync up to 1.5 MB; larger images stay local.',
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
            try {
              const perm = await requestHandlePermission(handle, 'readwrite');
              if (perm !== 'granted') {
                toast('Permission was not granted. Sync remains paused.');
                await render();
                return;
              }
              const nextState = await loadSyncState();
              await safeSaveState({
                ...nextState,
                status: { ...nextState.status, needsReconnect: false, result: 'Reconnected. Ready to sync.' },
              });
              const existingText = await readAnyActiveEnvelopeText(nextState, handle);
              const k = await ensureKeyForFile(existingText);
              if (k) {
                const latestAfterReconnect = await loadSyncState();
                const out = latestAfterReconnect.webdavEnabled && latestAfterReconnect.primaryRoute === 'webdav'
                  ? await coordinator.runSyncNow(k, { forceMirror: true })
                  : await coordinator.runFileSync(k, 'file');
                reportSyncOutcome(out);
                if (out.ok && out.changed) ctx.rerenderAll();
              }
            } catch (err) {
              toast(reportErr(err, 'Could not reconnect sync file.'));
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
            try {
              const picked = await createNewSyncFile();
              if (!picked) return;
              const cur = await loadSyncState();
              const otherEnvelope = await readAnyActiveEnvelopeText(cur);
              const k = await ensureKeyForFile(otherEnvelope);
              if (!k) return;
              await saveSyncFileHandle(picked);
              const latest = await loadSyncState();
              const nextPrimary: SyncRouteKind = latest.webdavEnabled ? latest.primaryRoute : 'file';
              const saved = await safeSaveState({ ...latest, fileEnabled: true, primaryRoute: nextPrimary });
              if (!saved) { await render(); return; }
              const out = await coordinator.runSyncNow(k, { forceMirror: nextPrimary === 'webdav' });
              reportSyncOutcome(out);
            } catch (err) {
              toast(reportErr(err, 'Could not create sync file.'));
            }
            await render();
          },
        }),
        el('button', {
          class: 'btn',
          type: 'button',
          text: 'Choose existing file',
          onclick: async () => {
            try {
              const picked = await pickExistingSyncFile();
              if (!picked) return;
              const pickedFile = await picked.getFile();
              if (pickedFile.size > SYNC_MAX_ENVELOPE_BYTES) {
                inlineSyncError = 'The selected sync file exceeds the 16 MB safety limit.';
                toast(inlineSyncError);
                await render();
                return;
              }
              const fileText = await pickedFile.text().catch(() => '');
              const cur = await loadSyncState();
              const actingAsMirror = cur.webdavEnabled && cur.primaryRoute === 'webdav';
              const envText = actingAsMirror
                ? await readAnyActiveEnvelopeText(cur)
                : (fileText.trim().length > 0 ? fileText : await readAnyActiveEnvelopeText(cur));
              const k = await ensureKeyForFile(envText);
              if (!k) return;
              if (actingAsMirror && fileText.trim().length > 0) {
                const secondaryShape = parseEnvelopeShape(fileText);
                if (secondaryShape.ok && secondaryShape.envelope.kdf.vaultSalt !== k.vaultSalt) {
                  inlineSyncError = 'That secondary sync file uses a different passphrase than your primary sync target. Pick an empty file or one from the same sync vault.';
                  toast(inlineSyncError);
                  await render();
                  return;
                }
              }
              const firstMode = actingAsMirror ? 'merge' : await resolveFirstSyncMode(fileText, k, cur);
              if (!firstMode) return;
              await saveSyncFileHandle(picked);
              const latest = await loadSyncState();
              const nextPrimary: SyncRouteKind = latest.webdavEnabled ? latest.primaryRoute : 'file';
              const saved = await safeSaveState({ ...latest, fileEnabled: true, primaryRoute: nextPrimary });
              if (!saved) { await render(); return; }
              const out = await coordinator.runSyncNow(
                k,
                actingAsMirror ? { forceMirror: true } : { firstSyncMode: firstMode },
              );
              reportSyncOutcome(out);
              if (out.ok && out.changed) ctx.rerenderAll();
            } catch (err) {
              toast(reportErr(err, 'Could not open sync file.'));
            }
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
            try {
              ctx.cancelAutoSync?.();
              coordinator.resetSessionCaches?.();
              await clearSyncFileHandle();
              const cur = await loadSyncState();
              await safeSaveState({
                ...cur,
                fileEnabled: false,
                primaryRoute: cur.webdavEnabled ? 'webdav' : cur.primaryRoute,
                status: { ...cur.status, backupState: null, needsReconnect: false, result: 'File sync turned off.' },
              });
            } catch (err) {
              toast(reportErr(err, 'Could not turn off file sync.'));
            }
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
        try {
          const read = await readManualSyncFile(file);
          if (!read.ok) {
            toast(read.error);
            return;
          }
          const cur = await loadSyncState();
          const k = await ensureKeyForFile(read.text);
          if (!k) return;
          const firstMode = await resolveFirstSyncMode(read.text, k, cur);
          if (!firstMode) return;
          const out = await coordinator.importManualEnvelope(read.text, k, { firstSyncMode: firstMode });
          reportSyncOutcome(out);
          if (out.ok && out.changed) ctx.rerenderAll();
        } catch (err) {
          toast(reportErr(err, 'Could not import sync file.'));
        }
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
              try {
                const cur = await loadSyncState();
                const otherEnvelope = await readAnyActiveEnvelopeText(cur);
                const k = await ensureKeyForFile(otherEnvelope);
                if (!k) return;
                const out = await coordinator.exportManualEnvelope(k);
                if (out.ok && out.envelopeText) {
                  downloadManualSyncFile(out.envelopeText);
                  toast('Encrypted sync file exported (manual)');
                } else {
                  toast(out.message);
                }
              } catch (err) {
                toast(reportErr(err, 'Could not export sync file.'));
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
    const hasExistingPassphrase = Boolean(
      state.fileEnabled || state.webdavEnabled || state.lastGeneration > 0 || state.lastVaultSalt,
    );
    const keyRow = el('div', { class: 'setting-row', style: 'margin-top:10px' },
      el('div', {},
        el('div', { text: 'Sync passphrase' }),
        el('div', {
          class: 'hint',
          text: key
            ? (state.rememberKey ? 'Unlocked (derived key remembered on this device).' : 'Unlocked for this browser session only.')
            : (hasExistingPassphrase ? 'Locked. Unlock your passphrase to sync.' : 'Locked. Create or unlock your passphrase to sync.'),
        })),
      el('div', { class: 'control' },
        el('button', {
          class: 'btn',
          type: 'button',
          text: key ? 'Change passphrase' : (hasExistingPassphrase ? 'Unlock passphrase' : 'Set up passphrase'),
          onclick: async () => {
            try {
              const cur = await loadSyncState();
              const hasActiveTarget = cur.fileEnabled || cur.webdavEnabled;
              // When locked with an existing target/passphrase, unlock instead of offering Create.
              if (!key && (hasActiveTarget || cur.lastGeneration > 0 || cur.lastVaultSalt)) {
                const existingText = await readAnyActiveEnvelopeText(cur);
                const unlocked = await ensureKeyForFile(existingText);
                if (unlocked) toast('Sync passphrase unlocked');
                await render();
                return;
              }
              const prevKey = await loadRememberedSyncKey();
              let effectivePrevKey = prevKey;
              const prevRemember = cur.rememberKey;
              if (key && hasActiveTarget) {
                const existingText = await readAnyActiveEnvelopeText(cur);
                if (existingText) {
                  const unlockedOld = await ensureKeyForFile(existingText);
                  if (!unlockedOld) return;
                  effectivePrevKey = unlockedOld;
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
              // Re-encrypt remote before persisting new key material or salt locally so
              // any failure or tab close mid-request never strands local storage on a mismatched key.
              if (key && hasActiveTarget) {
                const reenc = await coordinator.reencryptActiveTarget(created.keyMaterial, {
                  previousKey: effectivePrevKey,
                  rememberKey: created.rememberOnDevice,
                });
                if (!reenc.ok && !reenc.wrotePrimary) {
                  inlineSyncError = `Passphrase not changed: ${reenc.message}`;
                  toast(inlineSyncError);
                  await render();
                  return;
                }
                try {
                  await persistSyncKeyPreference(created.keyMaterial, created.rememberOnDevice);
                } catch (persistErr) {
                  const detail = reportErr(persistErr, 'Could not save new key preference.');
                  inlineSyncError = `The remote sync file was re-encrypted with your new passphrase, but this browser could not save it locally: ${detail}`;
                  toast(inlineSyncError);
                  await render();
                  return;
                }
                if (!reenc.ok) {
                  inlineSyncError = reenc.message;
                }
                toast(reenc.message);
                await render();
                return;
              }
              const postSyncState = await loadSyncState();
              const newVerifier = await computeKeyVerifier(created.keyMaterial);
              const saved = await safeSaveState({
                ...postSyncState,
                rememberKey: created.rememberOnDevice,
                lastVaultSalt: created.keyMaterial.vaultSalt,
                lastKdfIterations: created.keyMaterial.iterations,
                lastKeyVerifier: created.rememberOnDevice ? newVerifier : null,
              });
              if (!saved) {
                await render();
                return;
              }
              try {
                await persistSyncKeyPreference(created.keyMaterial, created.rememberOnDevice);
              } catch (persistErr) {
                const latest = await loadSyncState();
                await safeSaveState({
                  ...latest,
                  rememberKey: prevRemember,
                  lastVaultSalt: effectivePrevKey?.vaultSalt ?? postSyncState.lastVaultSalt ?? null,
                  lastKdfIterations: effectivePrevKey?.iterations ?? postSyncState.lastKdfIterations ?? null,
                  lastKeyVerifier: prevRemember && effectivePrevKey ? await computeKeyVerifier(effectivePrevKey) : (prevRemember ? (postSyncState.lastKeyVerifier ?? null) : null),
                });
                toast(reportErr(persistErr, 'Could not save sync key preference.'));
                await render();
                return;
              }
              toast('Sync passphrase ready');
            } catch (err) {
              toast(reportErr(err, 'Could not update passphrase.'));
            }
            await render();
          },
        }),
        key
          ? el('button', {
              class: 'btn',
              type: 'button',
              text: 'Forget key',
              onclick: async () => {
                let clearErr: unknown = null;
                try {
                  await clearRememberedSyncKey();
                } catch (err) {
                  clearErr = err;
                }
                try {
                  const cur = await loadSyncState();
                  await safeSaveState({ ...cur, rememberKey: false, lastKeyVerifier: null });
                } catch (err) {
                  if (!clearErr) clearErr = err;
                }
                if (clearErr) {
                  toast(reportErr(clearErr, 'Could not clear remembered key.'));
                } else {
                  toast('Derived key cleared from this device');
                }
                await render();
              },
            })
          : null));

    // Status line with inline Undo and merge report actions
    const lastTime = state.status.lastSyncedAt ? new Date(state.status.lastSyncedAt).toLocaleString() : 'Never';
    const lastReport: MergeReport | null | undefined = state.status.lastReport;
    const statusBox = el('div', { class: 'sync-status-line', role: 'status' },
      el('div', {},
        el('div', {
          text: `Last synced: ${lastTime} | Route: ${routeLabel(state.status.route)} | ${state.status.result}`,
        }),
        state.status.backupState
          ? el('div', { class: 'hint', text: state.status.backupState })
          : null,
        state.status.wallpaperNote
          ? el('div', { class: 'hint', 'data-role': 'wallpaper-sync-note', text: state.status.wallpaperNote })
          : null,
        inlineSyncError
          ? el('div', { class: 'error', role: 'alert', text: inlineSyncError })
          : null),
      el('div', { class: 'control' },
        coordinator.canUndo()
          ? el('button', {
              class: 'btn',
              type: 'button',
              text: coordinator.lastUndoKind() === 'replace' ? 'Undo replace' : 'Undo last merge',
              onclick: async () => {
                const isReplace = coordinator.lastUndoKind() === 'replace';
                const confirmed = await confirmDialog(
                  isReplace ? UNDO_REPLACE_CONFIRM_TITLE : UNDO_SYNC_CONFIRM_TITLE,
                  isReplace ? UNDO_REPLACE_CONFIRM_MESSAGE : UNDO_SYNC_CONFIRM_MESSAGE,
                  isReplace ? 'Restore local copy' : 'Undo merge',
                  true,
                );
                if (!confirmed) return;
                const res = await coordinator.undoLastMerge();
                toast(res.message);
                if (res.ok) ctx.rerenderAll();
                await render();
              },
            })
          : null,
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
            inlineSyncError = '';
            try {
              if (!fsa && !state.webdavEnabled) {
                toast('On Firefox, use Export sync file (manual) or Import sync file (manual).');
                return;
              }
              const cur = await loadSyncState();
              const existingText = await readAnyActiveEnvelopeText(cur);
              const k = await ensureKeyForFile(existingText);
              if (!k) return;
              const out = await coordinator.runSyncNow(k);
              reportSyncOutcome(out);
              if (out.ok && out.changed) ctx.rerenderAll();
            } catch (err) {
              const msg = reportErr(err, 'Sync failed.');
              inlineSyncError = msg;
              toast(msg);
            }
            await render();
          },
        })));

    // WebDAV route card (below Synced folder)
    const providerSelect = el('select', {
      class: 'select',
      'aria-label': 'WebDAV provider',
    }) as HTMLSelectElement;
    for (const [id, preset] of Object.entries(WEBDAV_PRESETS) as Array<[WebDavProviderId, { label: string }]>) {
      providerSelect.append(el('option', { value: id, text: preset.label }));
    }
    providerSelect.value = draftProvider;

    const urlInput = el('input', {
      class: 'input',
      type: 'url',
      placeholder: WEBDAV_PRESETS[draftProvider].placeholder,
      value: draftUrl,
      'aria-label': 'WebDAV file URL',
    }) as HTMLInputElement;
    const hasSavedPassForCurrentUrl = () => Boolean(existingDav?.appPassword && sameOrigin(urlInput.value, existingDav.url));
    urlInput.addEventListener('input', () => {
      draftUrl = urlInput.value;
      draftUrlEdited = draftUrl.trim().length > 0 && !KNOWN_TEMPLATE_URLS.has(draftUrl.trim());
      passInput.placeholder = hasSavedPassForCurrentUrl()
        ? 'Saved (leave blank to keep current)'
        : 'App password (stored locally only)';
    });

    const userInput = el('input', {
      class: 'input',
      type: 'text',
      autocomplete: 'username',
      placeholder: draftProvider === 'koofr' ? 'Koofr email' : 'Username or email',
      value: draftUsername,
      'aria-label': 'WebDAV username',
    }) as HTMLInputElement;
    userInput.addEventListener('input', () => {
      draftUsername = userInput.value;
    });

    // Never place the stored app password in the HTML value attribute.
    const passInput = el('input', {
      class: 'input',
      type: 'password',
      autocomplete: 'current-password',
      placeholder: existingDav?.appPassword && sameOrigin(draftUrl, existingDav.url)
        ? 'Saved (leave blank to keep current)'
        : 'App password (stored locally only)',
      'aria-label': 'WebDAV app password',
    }) as HTMLInputElement;
    passInput.value = draftPassword;
    passInput.addEventListener('input', () => {
      draftPassword = passInput.value;
    });

    const stepsContainer = el('div', { 'data-role': 'webdav-steps' }, buildProviderSteps(draftProvider));

    providerSelect.addEventListener('change', () => {
      const nextProvider = (providerSelect.value as WebDavProviderId) || 'other';
      draftProvider = nextProvider;
      const preset = WEBDAV_PRESETS[nextProvider];
      // Preserve hand-edited URLs, typed usernames, and typed passwords.
      if (!draftUrlEdited) {
        draftUrl = preset.defaultUrl;
        urlInput.value = draftUrl;
      }
      urlInput.placeholder = preset.placeholder;
      userInput.placeholder = nextProvider === 'koofr' ? 'Koofr email' : 'Username or email';
      stepsContainer.replaceChildren(buildProviderSteps(nextProvider));
    });

    const davError = el('div', { class: 'error', role: 'alert', text: inlineDavError });

    const davFormDetails = el('details', { class: 'sync-dav-details' },
      el('summary', { class: 'sync-dav-summary', text: state.webdavEnabled ? 'WebDAV settings' : 'Configure WebDAV server' }),
      el('div', { class: 'sync-dav-body' },
        el('div', { class: 'field' }, el('label', { text: 'Provider' }), providerSelect),
        stepsContainer,
        el('p', {
          class: 'hint',
          text: 'Your app password stays local in this browser and is never written into the sync file.',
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
              inlineDavError = '';
              davError.textContent = '';
              const rawUrl = urlInput.value.trim();
              const username = userInput.value.trim();
              const enteredPass = passInput.value;
              const canReuseSavedPass = Boolean(existingDav?.appPassword && sameOrigin(rawUrl, existingDav.url));
              const effectivePass = enteredPass || (canReuseSavedPass ? existingDav!.appPassword : '');
              draftUrl = rawUrl;
              draftUsername = username;
              draftPassword = enteredPass;

              if (!originPatternFor(rawUrl) || !isValidWebDavUrl(rawUrl)) {
                inlineDavError = 'Enter a valid https:// WebDAV file URL (plain http:// is allowed only for localhost).';
                davError.textContent = inlineDavError;
                return;
              }
              if (!username || !effectivePass) {
                inlineDavError = existingDav?.appPassword && !canReuseSavedPass && !enteredPass
                  ? 'The WebDAV server address changed. Enter the app password for the new server.'
                  : 'Enter both your username and app password.';
                davError.textContent = inlineDavError;
                return;
              }
              try {
                // Request origin permission ONLY at enable time, for this exact origin.
                const granted = await requestOriginPermission(rawUrl);
                if (!granted) {
                  inlineDavError = 'Site permission was denied. WebDAV sync was not enabled.';
                  davError.textContent = inlineDavError;
                  return;
                }
                const cfg = { url: rawUrl, username, appPassword: effectivePass };
                const probe = await webdavGet(cfg);
                if (!probe.ok) {
                  inlineDavError = probe.error;
                  davError.textContent = inlineDavError;
                  await render();
                  return;
                }
                const cur = await loadSyncState();
                const actingAsMirror = cur.fileEnabled && cur.primaryRoute === 'file';
                const envForKey = actingAsMirror
                  ? await readAnyActiveEnvelopeText(cur)
                  : (probe.empty ? await readAnyActiveEnvelopeText(cur) : probe.text);
                const k = await ensureKeyForFile(envForKey);
                if (!k) {
                  inlineDavError = 'WebDAV was not enabled because passphrase setup was cancelled.';
                  davError.textContent = inlineDavError;
                  await render();
                  return;
                }
                if (actingAsMirror && !probe.empty) {
                  const secondaryShape = parseEnvelopeShape(probe.text);
                  if (!secondaryShape.ok) {
                    inlineDavError = 'That WebDAV file is not a Free New Tab sync file. Choose a new file path or an existing sync file so unrelated data is not overwritten.';
                    davError.textContent = inlineDavError;
                    await render();
                    return;
                  }
                  if (secondaryShape.envelope.kdf.vaultSalt !== k.vaultSalt) {
                    inlineDavError = 'That secondary WebDAV file uses a different passphrase than your primary sync target. Use an empty file or one from the same sync vault.';
                    davError.textContent = inlineDavError;
                    await render();
                    return;
                  }
                }
                const firstMode = probe.empty || actingAsMirror ? 'merge' : await resolveFirstSyncMode(probe.text, k, cur);
                if (!firstMode) {
                  inlineDavError = 'WebDAV was not enabled because first sync was cancelled.';
                  davError.textContent = inlineDavError;
                  await render();
                  return;
                }
                await saveWebDavConfig(cfg);
                draftPassword = '';
                const latest = await loadSyncState();
                const nextPrimary: SyncRouteKind = latest.fileEnabled ? latest.primaryRoute : 'webdav';
                const saved = await safeSaveState({ ...latest, webdavEnabled: true, primaryRoute: nextPrimary });
                if (!saved) {
                  inlineDavError = inlineSyncError || 'Could not save WebDAV sync state.';
                  await render();
                  return;
                }
                const out = latest.fileEnabled && latest.primaryRoute === 'file'
                  ? await coordinator.runFileSync(k, 'file', { forceMirror: true })
                  : await coordinator.runWebDavSync(k, { firstSyncMode: firstMode });
                reportSyncOutcome(out);
                if (out.ok && out.changed) ctx.rerenderAll();
              } catch (err) {
                inlineDavError = reportErr(err, 'Could not enable WebDAV sync.');
                davError.textContent = inlineDavError;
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
                  try {
                    inlineDavError = '';
                    ctx.cancelAutoSync?.();
                    coordinator.resetSessionCaches?.();
                    await clearWebDavConfig();
                    draftPassword = '';
                    const cur = await loadSyncState();
                    await safeSaveState({
                      ...cur,
                      webdavEnabled: false,
                      primaryRoute: cur.fileEnabled ? 'file' : cur.primaryRoute,
                      status: { ...cur.status, backupState: null, result: 'WebDAV sync turned off.' },
                    });
                    toast('WebDAV sync turned off');
                  } catch (err) {
                    inlineDavError = reportErr(err, 'Could not turn off WebDAV sync.');
                  }
                  await render();
                },
              })
            : null))) as HTMLDetailsElement;

    davFormDetails.open = Boolean(state.webdavEnabled || inlineDavError || draftPassword || davDetailsOpen);
    davFormDetails.addEventListener('toggle', () => {
      davDetailsOpen = davFormDetails.open;
    });

    const route2 = el('div', { class: 'sync-route-card', 'data-route': 'webdav' },
      el('div', { class: 'sync-route-head' },
        el('div', { class: 'sync-route-title' },
          el('strong', { text: 'WebDAV server' }),
          el('span', { class: 'sync-badge', text: state.webdavEnabled ? 'Enabled' : 'Advanced' }))),
      el('p', {
        class: 'hint',
        text: 'Sync through your own WebDAV server, such as Koofr or Nextcloud. Requires an account and an app password.',
      }),
      davFormDetails);

    // Primary route selector shown only when both routes are enabled.
    let primaryRow: HTMLElement | null = null;
    if (state.fileEnabled && state.webdavEnabled) {
      const select = el('select', { class: 'select', 'aria-label': 'Primary sync route', style: 'max-width:200px' },
        el('option', { value: 'file', text: 'Synced folder' }),
        el('option', { value: 'webdav', text: 'WebDAV server' }));
      select.value = state.primaryRoute;
      select.addEventListener('change', async () => {
        const cur = await loadSyncState();
        await safeSaveState({ ...cur, primaryRoute: select.value === 'webdav' ? 'webdav' : 'file' });
        await render();
      });
      primaryRow = el('div', { class: 'setting-row' },
        el('div', {},
          el('div', { text: 'Primary sync route' }),
          el('div', { class: 'hint', text: 'The primary route merges changes. The second route mirrors the same encrypted envelope as a backup.' })),
        select);
    }

    // Optional Bookmarks sync toggle (off by default; requests optional bookmarks permission only on enable).
    const bookmarksToggle = el('button', {
      class: 'toggle',
      type: 'button',
      role: 'switch',
      'aria-label': 'Also sync bookmarks',
      'aria-checked': String(state.bookmarksEnabled),
      onclick: async () => {
        inlineSyncError = '';
        const cur = await loadSyncState();
        if (cur.bookmarksEnabled) {
          await clearLocalBookmarksMap();
          const stripBmBase = (b: SyncState['base']): SyncState['base'] => {
            if (!b) return null;
            const { bookmarks: _bm, bookmarkOrderKeys: _bo, ...rest } = b;
            return rest;
          };
          const saved = await safeSaveState({
            ...cur,
            bookmarksEnabled: false,
            bookmarksInitialized: false,
            base: stripBmBase(cur.base),
            previousBase: stripBmBase(cur.previousBase ?? null),
            status: { ...cur.status, result: 'Bookmarks sync turned off. Nothing was deleted.' },
          });
          if (saved) toast('Bookmarks sync turned off. Nothing was deleted.');
          await render();
          return;
        }
        try {
          const granted = await requestPermission('bookmarks');
          if (!granted) {
            inlineSyncError = 'Bookmarks permission was not granted. Bookmarks sync stays off.';
            toast(inlineSyncError);
            await render();
            return;
          }
          const bmApi = getDefaultBookmarksApi();
          if (!bmApi) {
            inlineSyncError = 'Browser bookmarks API is not available in this context.';
            toast(inlineSyncError);
            await render();
            return;
          }
          const localMap = await loadLocalBookmarksMap();
          const localSnap = await readLocalBookmarks(bmApi, localMap);
          const localCount = localSnap.payload.items.length;

          const hasActiveRoute = cur.fileEnabled || cur.webdavEnabled;
          if (!hasActiveRoute) {
            const saved = await safeSaveState({ ...cur, bookmarksEnabled: true, bookmarksInitialized: false });
            if (saved) toast('Bookmarks sync enabled. Your bookmarks will sync once you connect a sync route.');
            await render();
            return;
          }

          const existingEnv = await readAnyActiveEnvelopeText(cur);
          const k = await ensureKeyForFile(existingEnv);
          if (!k) {
            inlineSyncError = 'Bookmarks sync was not enabled because passphrase unlock was cancelled.';
            await render();
            return;
          }

          let bmChoice: FirstSyncMode = 'merge';
          if (existingEnv) {
            const preview = await previewRemoteEnvelope(existingEnv, { keyMaterial: k });
            if (preview.ok && preview.hasBookmarks && localCount > 0) {
              const picked = await openFirstSyncChoiceDialog({
                scope: 'bookmarks',
                localCounts: { dials: 0, folders: 0, notes: 0, todos: 0, weatherCities: 0, bookmarks: localCount },
                remoteCounts: { dials: 0, folders: 0, notes: 0, todos: 0, weatherCities: 0, bookmarks: preview.bookmarkCount },
                defaultChoice: 'merge',
                starterOnly: false,
              });
              if (!picked) {
                inlineSyncError = 'Bookmarks sync was not enabled because first sync was cancelled.';
                await render();
                return;
              }
              bmChoice = picked;
            }
          }

          const latest = await loadSyncState();
          const saved = await safeSaveState({ ...latest, bookmarksEnabled: true, bookmarksInitialized: false });
          if (!saved) { await render(); return; }
          let out;
          try {
            out = await coordinator.runSyncNow(k, { bookmarksFirstSyncMode: bmChoice });
          } catch (syncErr) {
            const curAfter = await loadSyncState();
            await safeSaveState({ ...curAfter, bookmarksEnabled: false, bookmarksInitialized: false });
            throw syncErr;
          }
          if (!out.ok) {
            const curAfter = await loadSyncState();
            await safeSaveState({ ...curAfter, bookmarksEnabled: false, bookmarksInitialized: false });
            inlineSyncError = out.message;
            if (!coordinator.canUndo()) toast(out.message);
          } else {
            reportSyncOutcome(out);
          }
          if (out.ok && out.changed) ctx.rerenderAll();
        } catch (err) {
          const msg = reportErr(err, 'Could not enable bookmarks sync.');
          inlineSyncError = msg;
          toast(msg);
        }
        await render();
      },
    });
    const bookmarksRow = el('div', { class: 'setting-row', 'data-role': 'bookmarks-sync-row', style: 'margin-top:8px' },
      el('div', {},
        el('div', { text: 'Also sync bookmarks' }),
        el('div', {
          class: 'hint',
          text: "Optional and off by default. Writes into this browser's bookmarks, encrypted inside the same sync file. Turn off any time and nothing is deleted.",
        })),
      bookmarksToggle);

    content.append(route1, route2, bookmarksRow, ...(primaryRow ? [primaryRow] : []), keyRow, statusBox);
  };

  void render();
  return wrap;
}
