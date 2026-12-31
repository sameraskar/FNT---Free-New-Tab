import type { Dial, Doc, Folder } from './types';
import { createStorage, DocStore, SaveBlockedError, StorageWriteError, type SanitizeNotice, type SaveOptions } from './data/store';
import { DEFAULT_GLOW_COLOR, createDefaultDoc } from './data/defaults';
import {
  addFolder,
  captureDialUndo,
  captureFolderUndo,
  deleteDial,
  deleteFolder,
  moveDial,
  renameFolder,
  restoreDialUndo,
  restoreFolderUndo,
} from './data/ops';
import { runBootSequence } from './data/boot-sequence';
import {
  loadAuthoritative,
  preserveUnreadableDocument,
  readPreservedDocument,
  recoveryFileText,
  UnreadableDocumentError,
} from './data/authoritative';
export { recoveryFileText };
import { clearBootSnapshot, readBootSnapshot, writeBootSnapshot } from './data/snapshot';
import {
  bootLog,
  finalizeBootTiming,
  logBootSummary,
  markAuthoritativeReady,
  markSnapshotPaint,
  recordBootTimings,
  startBootTiming,
} from './boot-timing';
import { createSearch } from './ui/search';
import { clearSkeleton, faviconHints, openDialEditor, primeFaviconHints, refreshDialTiles, renderGrid, renderSkeleton, dialTile } from './ui/grid';
import type { RailHandle } from './ui/panels';
import { applyWallpaper, compressImage, computeAverageColor, iconThumbFrom, resizeIconDataUrl, revokeAllWallpaperUrls, revokeWallpaperUrl, selectRotatedWallpaperKey } from './ui/wallpaper';
import { MAX_ICON_DATA_URL_CHARS, enforceIconCap } from './data/icon-cap';
import { resolveTheme } from './data/theme';
import { downloadText, extensionApi, notifyBackground, openUrl } from './platform/index';
import { closeAllDialogs, confirmDialog, el, icon, isDialogOpen, isOverlayOpen, openDialog, showUndoToast } from './ui/dom';

type SyncCoordinator = ReturnType<typeof import('./sync/coordinator').createSyncCoordinator>;
type ShortcutsModule = typeof import('./ui/shortcuts');
let syncCoordinator: SyncCoordinator | null = null;
let syncCoordinatorPromise: Promise<SyncCoordinator> | null = null;

async function hasSyncEnabledInStorage(): Promise<boolean> {
  try {
    const st = extensionApi('storage')?.storage?.local;
    if (!st?.get) return false;
    const got = await st.get('sync.state.v1');
    const raw = got?.['sync.state.v1'] as { fileEnabled?: unknown; webdavEnabled?: unknown } | undefined;
    return Boolean(raw && (raw.fileEnabled === true || raw.webdavEnabled === true));
  } catch {
    return false;
  }
}

function notifySyncOfLocalMutation(): void {
  if (syncCoordinator) {
    syncCoordinator.clearPendingUndo();
    syncCoordinator.scheduleAutoSync();
    return;
  }
  void hasSyncEnabledInStorage()
    .then((enabled) => {
      if (!enabled) return;
      return ensureSyncCoordinator().then((c) => {
        c.clearPendingUndo();
        c.scheduleAutoSync();
      });
    })
    .catch(() => undefined);
}

function ensureSyncCoordinator(): Promise<SyncCoordinator> {
  if (syncCoordinator) return Promise.resolve(syncCoordinator);
  if (syncCoordinatorPromise) return syncCoordinatorPromise;
  syncCoordinatorPromise = Promise.all([
    import('./sync/coordinator'),
    import('./sync/state'),
  ]).then(async ([{ createSyncCoordinator }, { loadSyncState }]) => {
    const coord = createSyncCoordinator({
      getDoc: () => store.get(),
      getBlob: (key) => adapter.getBlob(key),
      putBlob: (key, blob) => adapter.putBlob(key, blob),
      replaceDoc: async (doc) => {
        try {
          await store.replace(doc);
          rerender();
          return true;
        } catch {
          return false;
        }
      },
      onUndoAvailable: (_prev, _report, kind) => {
        const isReplace = kind === 'replace';
        showUndoToast(isReplace ? 'Replaced with synced copy' : 'Synced: merged changes', async () => {
          if (!syncCoordinator) return;
          const ok = await confirmDialog(
            isReplace ? 'Undo sync replace?' : 'Undo last sync merge?',
            isReplace
              ? 'This restores your local page to how it was before replacing it with the synced copy. Your remote sync file is not changed.'
              : 'This restores your page to how it was before the last merge. On your next sync, these changes will also revert on your other synced browsers, including removing items that arrived in that merge.',
            isReplace ? 'Restore local copy' : 'Undo merge',
            true,
          );
          if (!ok) return;
          const res = await syncCoordinator.undoLastMerge();
          const { toast } = await import('./ui/dom');
          toast(res.message);
          if (res.ok) rerender();
        });
      },
    });
    // Warm cachedSyncEnabled before resolving so early mutations trigger auto-sync.
    await loadSyncState().catch(() => undefined);
    syncCoordinator = coord;
    return coord;
  }).catch((err) => {
    syncCoordinatorPromise = null;
    throw err;
  });
  return syncCoordinatorPromise;
}

let store: DocStore;

let themeListenerBound = false;
function bindSystemThemeListener(): void {
  if (themeListenerBound || typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
  themeListenerBound = true;
  try {
    const mq = window.matchMedia('(prefers-color-scheme: light)');
    mq.addEventListener?.('change', () => {
      if (store && (store.get().settings.theme ?? 'system') === 'system') applyTheme();
    });
  } catch {
    /* ignore */
  }
}

function applyTheme(): void {
  const doc = store.get();
  const s = doc.settings;
  const root = document.documentElement;
  const prefersLight = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-color-scheme: light)').matches
    : false;
  const resolved = resolveTheme(s.theme ?? 'system', prefersLight);
  root.dataset.theme = resolved;
  const metaScheme = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
  if (metaScheme) metaScheme.content = resolved;

  const focusMode = Boolean(s.focusMode);
  if (document.body) document.body.dataset.focusMode = String(focusMode);
  if (focusMode) rail?.close();
  const focusBtn = document.querySelector<HTMLButtonElement>('[data-role="focus-toggle"]');
  if (focusBtn) {
    focusBtn.setAttribute('aria-pressed', String(focusMode));
    focusBtn.title = focusMode ? 'Exit focus mode (F)' : 'Focus mode (F)';
  }
  for (const selector of ['.topbar-actions [aria-label="Settings"]']) {
    const node = document.querySelector<HTMLElement>(selector);
    if (!node) continue;
    node.toggleAttribute('inert', focusMode);
    if (focusMode) node.setAttribute('aria-hidden', 'true');
    else node.removeAttribute('aria-hidden');
  }

  root.style.setProperty('--cols', String(s.columns));
  root.style.setProperty('--gap', `${s.spacing}px`);
  root.style.setProperty('--icon-size', `${s.iconSize}px`);
  root.style.setProperty('--icon-radius', s.roundedIcons ? '18px' : '6px');
  root.style.setProperty('--glow-color', s.hoverGlowColor || DEFAULT_GLOW_COLOR);
  const grid = document.getElementById('grid');
  if (grid) grid.style.setProperty('--cols', String(s.columns));
  const searchWrap = document.getElementById('search-slot');
  if (searchWrap) searchWrap.hidden = !s.showSearch;
}

function mutate(fn: (doc: Doc) => void, message?: string, options?: SaveOptions): Promise<void> {
  return bootGate
    .then(() => store.save(fn, options))
    .then(() => {
      rerender();
      notifySyncOfLocalMutation();
      if (message) void import('./ui/dom').then(({ toast }) => toast(message));
    })
    .catch((err) => {
      rerender();
      if (err instanceof StorageWriteError) {
        void import('./ui/dom').then(({ showStorageError }) => showStorageError(err));
      } else if (err instanceof SaveBlockedError) {
        // The authoritative read has not succeeded, so this change was refused
        // rather than queued. Say so plainly instead of failing silently.
        void import('./ui/dom').then(({ toast }) => toast(err.reason));
      }
      // SaveConflictError already notifies via store's onExternalUpdate('conflict').
      throw err;
    });
}

function rerender(): void {
  applyTheme();
  if (store.get().settings.onboardingCompleted === true) {
    document.querySelector('.onboarding-card')?.remove();
  }
  renderGrid(document.getElementById('grid')!, gridCtx);
  search?.refresh(store.get().settings);
  rail?.refresh();
  rail?.applyMode();
  void applyWallpaper(store.get().settings, adapter);
  startRotationTimer();
}

const adapter = createStorage();

let search: ReturnType<typeof createSearch> | null = null;
let rail: RailHandle | null = null;
/** Held until the authoritative document is in memory, so a save can never overwrite it. */
let bootGate: Promise<void> = Promise.resolve();
let releaseBoot: () => void = () => undefined;

function openDialEditorFromGrid(): void {
  openDialEditor(null, gridCtx);
}

function newFolder(): void {
  const name = el('input', { class: 'input', placeholder: 'e.g. Work', 'aria-label': 'Folder name' });
  openDialog({
    title: 'New folder',
    lede: 'Folders hold dials and show a mini preview in the grid.',
    body: el('div', { class: 'field' }, el('label', { text: 'Folder name' }), name),
    actions: [
      { label: 'Cancel', kind: 'ghost', onClick: () => undefined },
      {
        label: 'Create',
        kind: 'primary',
        onClick: async () => {
          const title = name.value.trim();
          if (!title) return false;
          let created: Folder | null = null;
          await mutate((d) => { created = addFolder(d, title); }, 'Folder created');
          if (created) {
            const folderToOpen = created;
            queueMicrotask(() => openFolderOverlay(folderToOpen));
          }
          return true;
        },
      },
    ],
  });
}

const gridCtx = {
  getDoc: () => store.get(),
  mutate,
  addDial: () => openDialEditorFromGrid(),
  newFolder: () => newFolder(),
  editDial: (dial: Dial) => openDialEditor(dial, gridCtx),
  openFolder: (folder: Folder) => openFolderOverlay(folder),
};

let closeActiveFolderOverlay: (() => void) | null = null;
function openFolderOverlay(folder: Folder): void {
  closeActiveFolderOverlay?.();
  const folderId = folder.id;
  const scrim = el('div', { class: 'folder-panel', role: 'dialog', 'aria-modal': 'true' });
  const sheet = el('div', { class: 'folder-sheet' });
  const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  let dragged: string | null = null;
  let menu: HTMLElement | null = null;
  let menuOpener: HTMLElement | null = null;

  // The title and the dials come from the store on every draw: a rename or a
  // delete that happened after this overlay opened must never leave it showing
  // a folder that no longer exists, or an old name.
  const liveFolder = () => store.get().folders.find((f) => f.id === folderId) ?? null;

  const closeMenu = (restoreFocus = false) => {
    const prev = menuOpener;
    menu?.remove();
    menu = null;
    menuOpener = null;
    if (restoreFocus && prev?.isConnected) prev.focus();
  };

  // The overlay follows the document while it is open: a rename, a delete or a
  // dial moved in from elsewhere redraws it instead of leaving a stale copy.
  const unsubscribe = store.subscribe(() => draw());

  const close = () => {
    closeActiveFolderOverlay = null;
    closeMenu();
    unsubscribe();
    document.removeEventListener('keydown', onKey);
    scrim.remove();
    opener?.focus();
  };

  const openMenu = (x: number, y: number, dial: Dial, trigger?: HTMLElement | null) => {
    closeMenu();
    menuOpener = trigger ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    const box = el('div', { class: 'ctx-menu', role: 'menu', 'aria-label': `Actions for ${dial.title}` });
    const item = (label: string, run: () => void, cls = '') => {
      const b = el('button', { class: cls, type: 'button', role: 'menuitem', text: label });
      b.addEventListener('click', () => { closeMenu(); run(); });
      box.append(b);
    };
    item('Edit', () => openDialEditor(dial, gridCtx));
    item('Move out of folder', () => {
      void mutate((d) => moveDial(d, dial.id, null, null), 'Moved out of the folder').then(draw, () => undefined);
    });
    item('Delete', () => {
      void confirmDialog(
        'Delete this dial?',
        `"${dial.title}" will be removed from your page. You can undo right after deleting.`,
        'Delete dial',
        true,
      ).then((ok) => {
        if (!ok) return;
        const snap = captureDialUndo(store.get(), dial.id);
        void mutate((d) => deleteDial(d, dial.id)).then(() => {
          if (snap) showUndoToast('Dial deleted', () => mutate((d) => restoreDialUndo(d, snap)));
          draw();
        }, () => undefined);
      });
    }, 'danger');
    document.body.append(box);
    const rect = box.getBoundingClientRect();
    box.style.left = `${Math.max(6, Math.min(x, window.innerWidth - rect.width - 6))}px`;
    box.style.top = `${Math.max(6, Math.min(y, window.innerHeight - rect.height - 6))}px`;
    menu = box;
    box.querySelector<HTMLElement>('button')?.focus();
  };

  const draw = () => {
    closeMenu();
    const live = liveFolder();
    if (!live) { close(); return; }
    const doc = store.get();
    const children = doc.dials.filter((d) => d.folderId === folderId).sort((a, b) => a.position - b.position);
    const grid = el('div', { class: 'grid' });
    grid.dataset.dialStyle = doc.settings.dialStyle ?? 'icon';
    grid.dataset.hoverGlow = doc.settings.hoverGlow === false ? 'off' : 'on';
    if (doc.settings.iconShadow !== false) grid.dataset.iconShadow = 'on';
    else delete grid.dataset.iconShadow;
    grid.classList.toggle('no-labels', doc.settings.showLabels === false);
    scrim.setAttribute('aria-label', `Folder ${live.title}`);
    const title = el('h2', { style: 'margin:0 0 16px;font-size:18px;font-weight:600', text: live.title });
    const closeBtn = el('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Close folder', onclick: () => close() }, icon('close'));
    const head = el('div', { class: 'folder-head' }, title,
      el('div', { class: 'folder-head-actions' },
        el('button', {
          class: 'btn', type: 'button', text: 'Rename',
          onclick: () => {
            const input = el('input', { class: 'input', value: live.title });
            openDialog({
              title: 'Rename folder',
              body: el('div', { class: 'field' }, input),
              actions: [
                { label: 'Cancel', kind: 'ghost', onClick: () => undefined },
                {
                  label: 'Save', kind: 'primary',
                  onClick: async () => {
                    const name = input.value.trim();
                    if (name) await mutate((d) => { renameFolder(d, folderId, name); }, 'Folder renamed');
                    draw();
                  },
                },
              ],
            });
          },
        }),
        el('button', {
          class: 'btn', type: 'button', text: 'Export',
          onclick: () => {
            void import('./data/collections').then(({ collectionSlug, exportCollection }) => {
              const members = store.get().dials.filter((d) => d.folderId === folderId).sort((a, b) => a.position - b.position);
              downloadText(`free-new-tab-collection-${collectionSlug(live.title)}.json`, exportCollection(live.title, members));
            });
          },
        }),
        el('button', {
          class: 'btn btn-danger', type: 'button', text: 'Delete',
          onclick: () => {
            openDialog({
              title: `Delete "${live.title}"?`,
              lede: 'Choose what happens to the dials inside.',
              actions: [
                { label: 'Cancel', kind: 'ghost', onClick: () => undefined },
                {
                  label: 'Move dials out',
                  onClick: () => {
                    const snap = captureFolderUndo(store.get(), folderId, true);
                    void mutate((d) => deleteFolder(d, folderId, true)).then(() => {
                      if (snap) showUndoToast('Folder deleted, dials kept', () => mutate((d) => restoreFolderUndo(d, snap)));
                    }, () => undefined);
                    close();
                  },
                },
                {
                  label: 'Delete dials too',
                  kind: 'danger',
                  onClick: () => {
                    const snap = captureFolderUndo(store.get(), folderId, false);
                    void mutate((d) => deleteFolder(d, folderId, false)).then(() => {
                      if (snap) showUndoToast('Folder and dials deleted', () => mutate((d) => restoreFolderUndo(d, snap)));
                    }, () => undefined);
                    close();
                  },
                },
              ],
            });
          },
        }),
        closeBtn));

    if (children.length === 0) {
      grid.append(el('div', { class: 'empty-state', text: 'This folder is empty. Drag a dial onto it, or edit a dial and choose this folder.' }));
    }
    for (const dial of children) {
      const node = el('a', { class: 'dial', href: dial.url, draggable: 'true', 'data-id': dial.id, 'data-dial-id': dial.id, 'aria-label': `${dial.title}: ${dial.url}` });
      node.append(dialTile(dial, doc.settings.dialStyle ?? 'icon'));
      if (doc.settings.showLabels !== false) node.append(el('span', { class: 'dial-label', text: dial.title }));
      node.addEventListener('click', (e) => {
        if (e.metaKey || e.ctrlKey) { e.preventDefault(); openUrl(dial.url); }
        else close();
      });
      node.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        openMenu(e.clientX, e.clientY, dial, node);
      });
      node.addEventListener('keydown', (e) => {
        if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
          e.preventDefault();
          const r = node.getBoundingClientRect();
          openMenu(r.left, r.top, dial, node);
        }
      });
      node.addEventListener('dragstart', (e) => {
        dragged = dial.id;
        e.dataTransfer?.setData('text/plain', dial.id);
        node.classList.add('dragging');
      });
      node.addEventListener('dragend', () => { dragged = null; node.classList.remove('dragging'); });
      node.addEventListener('dragover', (e) => { e.preventDefault(); node.classList.add('drop-target'); });
      node.addEventListener('dragleave', () => node.classList.remove('drop-target'));
      node.addEventListener('drop', async (e) => {
        e.preventDefault();
        node.classList.remove('drop-target');
        if (!dragged || dragged === dial.id) return;
        const from = dragged;
        await mutate((d) => moveDial(d, from, folderId, dial.id));
        draw();
      });
      grid.append(node);
    }

    sheet.replaceChildren(head, grid, el('p', { class: 'hint', style: 'color:var(--faint);font-size:12px;margin-top:18px', text: 'Drag to reorder. Right-click a dial here, or press Shift+F10, for edit, move out and delete.' }));
  };

  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      // A dialog above this overlay owns Escape until it is closed: one press
      // must not tear the dialog and the overlay down together.
      if (isDialogOpen()) return;
      if (menu) { e.stopPropagation(); closeMenu(true); return; }
      e.stopPropagation();
      close();
      return;
    }
    if (e.key !== 'Tab') return;
    if (isDialogOpen()) return;
    // Trap Tab inside the open context menu first so keyboard users stay inside it.
    if (menu) {
      const menuBtns = [...menu.querySelectorAll<HTMLElement>('button:not([disabled])')];
      if (menuBtns.length > 0) {
        const first = menuBtns[0];
        const last = menuBtns[menuBtns.length - 1];
        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); return; }
        if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); return; }
        if (!menu.contains(document.activeElement)) { e.preventDefault(); first.focus(); return; }
        return;
      }
    }
    // Focus stays inside the overlay while it is open, and returns to the dial
    // that opened it when it closes.
    const focusables = [...scrim.querySelectorAll<HTMLElement>('a[href], button, input, [tabindex]:not([tabindex="-1"])')]
      .filter((n) => !n.hasAttribute('disabled'));
    if (focusables.length === 0) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (!scrim.contains(document.activeElement)) {
      e.preventDefault();
      (e.shiftKey ? last : first).focus();
    } else if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  };
  document.addEventListener('keydown', onKey);
  closeActiveFolderOverlay = () => {
    close();
  };
  scrim.addEventListener('click', (e) => {
    if (e.target === scrim) close();
    else if (menu && !menu.contains(e.target as Node)) closeMenu();
  });

  draw();
  scrim.append(sheet);
  document.body.append(scrim);
  sheet.querySelector<HTMLElement>('button')?.focus();
}

function buildShell(): void {
  const wallpaper = el('div', { id: 'wallpaper', 'aria-hidden': 'true' },
    el('div', { class: 'wp-layer' }),
    el('div', { class: 'wp-dim' }));

  const spacer = el('div', { class: 'topbar-spacer', 'aria-hidden': 'true' });
  const searchSlot = el('div', { id: 'search-slot' });
  const focusBtn = el('button', {
    class: 'icon-btn',
    type: 'button',
    'data-role': 'focus-toggle',
    'aria-label': 'Toggle focus mode',
    'aria-pressed': 'false',
    title: 'Focus mode (F)',
    onclick: () => {
      void mutate((d) => { d.settings.focusMode = !d.settings.focusMode; }).catch(() => undefined);
    },
  }, icon('focus'));
  const topbar = el('header', { class: 'topbar' },
    spacer,
    searchSlot,
    el('div', { class: 'topbar-actions' },
      focusBtn,
      el('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Settings', title: 'Settings', onclick: () => openSettingsPanel() }, icon('settings'))));

  const grid = el('div', { class: 'grid', id: 'grid', 'aria-busy': 'true' });
  const dots = el('nav', { class: 'page-dots', id: 'page-dots', 'aria-label': 'Grid pages', hidden: true });

  const content = el('main', {}, el('div', { class: 'grid-wrap' }, grid));

  const shell = el('div', { class: 'shell' }, topbar, content, dots);
  document.body.replaceChildren(wallpaper, shell);
}

let settingsLoading = false;
let shellWired = false;
function wireInteractiveShell(): void {
  if (shellWired) return;
  shellWired = true;
  const searchSlot = document.getElementById('search-slot');
  if (searchSlot && searchSlot.childElementCount === 0) {
    search = createSearch(
      () => store.get().settings,
      async (id) => { await mutate((d) => { d.settings.searchEngineId = id; }); },
    );
    searchSlot.append(search.element);
  }
  store.listenForExternalChanges();
  void import('./ui/panels').then(({ createRail }) => {
    if (rail) return;
    rail = createRail(
      {
        getDoc: () => store.get(),
        mutate,
      },
      document.body,
      () => openSettingsPanel(),
    );
    rail.refresh();
    rail.applyMode();
  });
  bindSystemThemeListener();
  void import('./ui/shortcuts').then((mod) => bindGlobalShortcuts(mod));
  checkWallpaperRotation();
  startRotationTimer();
}
function openSettingsPanel(): void {
  if (settingsLoading || document.querySelector('.dialog[aria-label="Settings"]')) return;
  settingsLoading = true;
  void Promise.all([
    import('./ui/settings'),
    ensureSyncCoordinator(),
  ]).then(([{ openSettings }, coordinator]) => {
    settingsLoading = false;
    if (document.querySelector('.dialog[aria-label="Settings"]')) return;
    openSettings({
    getDoc: () => store.get(),
    mutate,
    replaceDoc: async (doc) => {
      try {
        await store.replace(doc);
      } catch (err) {
        if (err instanceof StorageWriteError) void import('./ui/dom').then(({ showStorageError }) => showStorageError(err));
        if (err instanceof SaveBlockedError) void import('./ui/dom').then(({ toast }) => toast(err.reason));
        rerender();
        return false;
      }
      notifySyncOfLocalMutation();
      rerender();
      return true;
    },
    restoreDoc: async (doc) => {
      try {
        // Only a full backup restore overrides paused saves and resumes saving.
        await store.replace(doc, { allowWhileBlocked: true });
        store.allowSaves();
        document.querySelector('.load-failed')?.remove();
        document.querySelector('.recovery-screen')?.remove();
      } catch (err) {
        if (err instanceof StorageWriteError) void import('./ui/dom').then(({ showStorageError }) => showStorageError(err));
        if (err instanceof SaveBlockedError) void import('./ui/dom').then(({ toast }) => toast(err.reason));
        rerender();
        return false;
      }
      revokeAllWallpaperUrls();
      notifySyncOfLocalMutation();
      document.getElementById('grid')?.setAttribute('aria-busy', 'false');
      wireInteractiveShell();
      rerender();
      return true;
    },
    reset: async () => {
      try {
        await store.reset();
      } catch (err) {
        if (err instanceof StorageWriteError) void import('./ui/dom').then(({ showStorageError }) => showStorageError(err));
        if (err instanceof SaveBlockedError) void import('./ui/dom').then(({ toast }) => toast(err.reason));
        rerender();
        return false;
      }
      revokeAllWallpaperUrls();
      notifySyncOfLocalMutation();
      rerender();
      return true;
    },
    pickWallpaper: async (file) => {
      const blob = await compressImage(file);
      let avgColor = '#121417';
      if (typeof createImageBitmap === 'function') {
        try {
          const bitmap = await createImageBitmap(blob);
          try {
            avgColor = computeAverageColor(bitmap);
          } finally {
            bitmap.close?.();
          }
        } catch {
          avgColor = '#121417';
        }
      }
      const key = `wallpaper-${Date.now()}`;
      await adapter.putBlob(key, blob);
      const evictedKeys: string[] = [];
      try {
        // Through mutate, so a paused or failed save reports itself the way
        // every other change does, and a pick made before the authoritative
        // load resolves waits for it instead of writing over it.
        await mutate((d) => {
          const wp = d.settings.wallpaper;
          const allKeys = [...new Set([...(wp.storedKeys ?? []), key])];
          const pool = allKeys.slice(-12);
          const poolSet = new Set(pool);
          for (const k of allKeys) {
            if (!poolSet.has(k)) evictedKeys.push(k);
          }
          const prevAvg = wp.storedAvgColors ?? null;
          const avgMap: Record<string, string> = Object.create(null);
          if (prevAvg) {
            for (const k of Object.keys(prevAvg)) {
              if (poolSet.has(k) && Object.hasOwn(prevAvg, k)) avgMap[k] = prevAvg[k];
            }
          }
          avgMap[key] = avgColor;
          wp.storedKeys = pool;
          wp.storedAvgColors = avgMap;
          wp.mode = 'image';
          wp.imageKey = key;
          wp.avgColor = avgColor;
          wp.lastRotatedAt = Date.now();
          d.settings.dailyWallpaper = false;
          d.settings.randomWallpaper = false;
          d.wallpaperMeta = { updatedAt: new Date().toISOString() };
        });
      } catch (err) {
        // The new blob was never referenced by a saved document, so it is
        // removed here instead of waiting for the next start to reclaim it.
        await adapter.deleteBlob(key).catch(() => undefined);
        rerender();
        throw err;
      }
      for (const evicted of evictedKeys) revokeWallpaperUrl(evicted);
      rerender();
      return key;
    },
    removeStoredWallpaper: async (key) => {
      await mutate((d) => {
        const wp = d.settings.wallpaper;
        wp.storedKeys = (wp.storedKeys ?? []).filter((k) => k !== key);
        if (wp.storedAvgColors) delete wp.storedAvgColors[key];
        if (wp.imageKey === key) {
          wp.imageKey = wp.storedKeys[0] ?? null;
          wp.mode = wp.imageKey ? 'image' : 'preset';
          wp.avgColor = wp.imageKey
            ? (wp.storedAvgColors && Object.hasOwn(wp.storedAvgColors, wp.imageKey) ? wp.storedAvgColors[wp.imageKey] : '#121417')
            : '#161c24';
        }
      });
      revokeWallpaperUrl(key);
      await adapter.deleteBlob(key).catch(() => undefined);
      rerender();
    },
    rerenderAll: rerender,
    addDial: () => openDialEditor(null, gridCtx),
    newFolder: () => gridCtx.newFolder(),
    readRecoveryCopy: () => readPreservedDocument(adapter),
    readRecoveryCopies: async () => (adapter.readAllPreserved ? adapter.readAllPreserved() : []),
    deleteRecoveryCopy: async () => {
      try {
        await adapter.clearPreserved?.();
        return true;
      } catch (err) {
        void import('./ui/dom').then(({ toast }) => toast(`Could not delete the kept copy: ${(err as Error).message}`));
        return false;
      }
    },
    syncCoordinator: coordinator,
    scheduleAutoSync: () => syncCoordinator?.scheduleAutoSync(),
    cancelAutoSync: () => syncCoordinator?.cancelScheduledSync(),
  });
  }, () => { settingsLoading = false; });
}

/**
 * Wallpaper blobs no document points at anymore, left by a reset, a restore or
 * a save that failed after its upload, are removed once the page is idle. A key
 * younger than ten minutes is skipped: it may be an upload still being saved.
 * Any key a kept recovery copy still references stays, because that copy can
 * be downloaded and restored later.
 */
async function reclaimWallpaperBlobs(): Promise<void> {
  if (!adapter.listBlobs) return;
  let keptRaw: unknown[] = [];
  try {
    const kept = adapter.readAllPreserved ? await adapter.readAllPreserved() : [];
    keptRaw = kept.map((record) => record.raw);
    const preMig = adapter.readPreMigrationBackup ? await adapter.readPreMigrationBackup(1) : null;
    if (preMig) keptRaw.push(preMig.raw);
  } catch {
    // Without the list of kept copies nothing can be proven unreferenced.
    return;
  }
  const { reclaimableWallpaperKeys, referencedWallpaperKeys } = await import('./data/reclaim');
  const inUse = referencedWallpaperKeys(store.get(), keptRaw);
  let keys: string[];
  try {
    keys = await adapter.listBlobs();
  } catch {
    return;
  }
  for (const key of reclaimableWallpaperKeys(keys, inUse, Date.now())) {
    try {
      revokeWallpaperUrl(key);
      await adapter.deleteBlob(key);
    } catch {
      // A blob that cannot be removed now is tried again on the next start.
    }
  }
}

/** Defers non-grid wiring until after the first frame, so it cannot delay paint. */
function afterPaint(fn: () => void): void {
  const g = globalThis as {
    requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
  };
  if (typeof g.requestIdleCallback === 'function') g.requestIdleCallback(fn, { timeout: 300 });
  else setTimeout(fn, 0);
}

/**
 * Dials saved before thumbnails existed keep painting from the full icon. Once
 * the page is up, give each one a small copy and persist it through the normal
 * save path, so the next cold start paints it instantly. A failure here is an
 * optimisation missed, never a boot failure.
 */
const THUMB_SKIPS_STORAGE = 'fnt.iconThumbSkips';

function readThumbSkips(): Set<string> {
  try {
    const raw = localStorage.getItem(THUMB_SKIPS_STORAGE);
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    return new Set(Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : []);
  } catch {
    return new Set();
  }
}

function writeThumbSkips(skips: string[]): void {
  try {
    if (skips.length === 0) localStorage.removeItem(THUMB_SKIPS_STORAGE);
    else localStorage.setItem(THUMB_SKIPS_STORAGE, JSON.stringify(skips));
  } catch {
    // Without local storage a failed thumbnail is retried on the next boot.
  }
}

async function migrateIconThumbs(): Promise<void> {
  const dials = store.get().dials;
  const previous = readThumbSkips();
  const { missingThumbs, nextThumbSkips, thumbSkipKey, applyThumbs } = await import('./data/icon-thumb');
  const capSkipKey = (d: Dial): string => `cap|${thumbSkipKey(d)}`;
  const needsThumbs = dials.some((d) => d.iconData && !d.iconThumb && !previous.has(thumbSkipKey(d)));
  const needsCap = typeof document !== 'undefined' && dials.some(
    (d) => d.iconType === 'upload' && typeof d.iconData === 'string' && d.iconData.length > MAX_ICON_DATA_URL_CHARS && !previous.has(capSkipKey(d)),
  );
  if (!needsThumbs && !needsCap) return;

  const sourceByDialId = new Map<string, string>();
  for (const d of dials) {
    if (typeof d.iconData === 'string') sourceByDialId.set(d.id, d.iconData);
  }

  const shrunk = new Map<string, { original: string; next: string }>();
  const failedCaps: string[] = [];
  if (needsCap) {
    for (const d of dials) {
      if (d.iconType !== 'upload' || typeof d.iconData !== 'string' || d.iconData.length <= MAX_ICON_DATA_URL_CHARS) continue;
      if (previous.has(capSkipKey(d))) continue;
      const original = d.iconData;
      const capped = await enforceIconCap(original, resizeIconDataUrl, MAX_ICON_DATA_URL_CHARS);
      if (capped && capped.length < original.length) {
        shrunk.set(d.id, { original, next: capped });
      } else {
        failedCaps.push(capSkipKey(d));
      }
    }
  }

  let thumbs = new Map<string, string>();
  let failed: string[] = [];
  if (needsThumbs) {
    const res = await missingThumbs(dials, iconThumbFrom, previous);
    thumbs = res.thumbs;
    failed = res.failed;
  }

  let settled = dials;
  if (thumbs.size > 0 || shrunk.size > 0) {
    try {
      await store.save((doc) => {
        if (shrunk.size > 0) {
          for (const d of doc.dials) {
            const entry = shrunk.get(d.id);
            // Skip stale resize results if the user changed this dial's icon concurrently.
            if (entry && d.iconType === 'upload' && d.iconData === entry.original) {
              d.iconData = entry.next;
              delete d.iconThumb;
              d.updatedAt = Date.now();
            }
          }
        }
        if (thumbs.size > 0) applyThumbs(doc, thumbs, sourceByDialId);
      }, { acceptNoChange: true });
      settled = dials.map((d) => {
        const entry = shrunk.get(d.id);
        const shrunkApplied = Boolean(entry && d.iconType === 'upload' && d.iconData === entry.original);
        return {
          ...d,
          ...(shrunkApplied ? { iconData: entry!.next, iconThumb: undefined } : {}),
          ...(!shrunkApplied && thumbs.has(d.id) ? { iconThumb: thumbs.get(d.id) } : {}),
        };
      });
    } catch (err) {
      bootLog(`icon thumbnails not saved: ${(err as Error).message}`);
    }
  }
  const thumbSkips = needsThumbs
    ? nextThumbSkips([...previous].filter((k) => !k.startsWith('cap|')), settled, failed)
    : [...previous].filter((k) => !k.startsWith('cap|'));
  const pendingCapKeys = new Set(
    settled
      .filter((d) => d.iconType === 'upload' && typeof d.iconData === 'string' && d.iconData.length > MAX_ICON_DATA_URL_CHARS)
      .map(capSkipKey),
  );
  const capSkips = new Set<string>();
  for (const k of previous) if (k.startsWith('cap|') && pendingCapKeys.has(k)) capSkips.add(k);
  for (const k of failedCaps) if (pendingCapKeys.has(k)) capSkips.add(k);
  const next = [...thumbSkips, ...capSkips];
  if (next.length !== previous.size || next.some((k) => !previous.has(k))) writeThumbSkips(next);
}

/**
 * Two kinds of failure can stop the authoritative document from loading, and
 * neither may end in a write. A stored document that fails validation is the
 * user's real data in a shape this build cannot read: keep it, say so, and show
 * the recovery screen. A read that simply failed (a storage error) leaves the
 * stored document intact but unknown, so saves are paused until a read works.
 */
async function handleUnavailableData(err: unknown, gridEl: HTMLElement): Promise<void> {
  if (err instanceof UnreadableDocumentError) {
    store.blockSaves(
      'Your saved page could not be read, so changes are paused. Nothing will be saved over it.',
    );
    let preserveError: string | null = null;
    try {
      await preserveUnreadableDocument(adapter, err.raw, err.message);
    } catch (preserveErr) {
      // The user must know their copy was not kept: the recovery screen now
      // reports it and holds Start fresh until a download has succeeded.
      preserveError = (preserveErr as Error).message;
      bootLog(`unreadable document not preserved: ${preserveError}`);
    }
    const { showRecoveryScreen } = await import('./ui/recovery');
    showRecoveryScreen({
      error: err.message,
      preserveError,
      onDownload: () => downloadPreservedData(err.raw),
      onRetry: () => void boot(),
      onStartFresh: () => void startFresh(),
    });
    return;
  }

  const message = err instanceof Error ? err.message : 'Unknown storage error.';
  store.blockSaves(
    'Your saved page has not loaded yet, so changes are paused. Nothing can be saved over it until it does.',
  );
  console.warn('[fnt] authoritative load failed:', err);

  if (gridEl.querySelector('.dial:not(.dial-skeleton)')) {
    // The snapshot already painted a usable page; keep it and put the pause on a
    // bar the user can act on, instead of a dead end.
    const { showLoadFailedBanner } = await import('./ui/recovery');
    showLoadFailedBanner({
      message: `Could not read your saved page: ${message}.`,
      onRetry: () => void boot(),
    });
    return;
  }

  gridEl.replaceChildren(
    el('div', { class: 'empty-state', role: 'alert' },
      el('p', { text: `Could not read your saved page: ${message}. Nothing was deleted, and changes are paused so nothing overwrites it.` }),
      el('p', { text: 'Try again once the browser has settled. If it keeps failing, your data is still there, untouched.' }),
      el('button', {
        class: 'btn', type: 'button', text: 'Try again',
        onclick: () => void boot(),
      })),
  );
}

let snapshotQueued = false;
let snapshotGeneration = 0;
let bootSnapshot: { doc: Doc; iconHints: Record<string, string | null> } | null = null;
function scheduleBootSnapshot(): void {
  if (snapshotQueued) return;
  snapshotQueued = true;
  const gen = snapshotGeneration;
  afterPaint(() => {
    if (gen !== snapshotGeneration) return;
    snapshotQueued = false;
    const doc = store.get();
    const hints = faviconHints();
    const existing = bootSnapshot;
    const hasRedundantThumb = Boolean(
      existing?.doc.dials.some((d) => typeof d.iconData === 'string' && d.iconData.length > 0 && typeof d.iconThumb === 'string' && d.iconThumb.length > 0),
    );
    if (
      existing &&
      !hasRedundantThumb &&
      existing.doc.revision === doc.revision &&
      JSON.stringify(existing.iconHints ?? {}) === JSON.stringify(hints)
    ) {
      return;
    }
    writeBootSnapshot(doc, hints);
    bootSnapshot = { doc, iconHints: hints };
  });
}

/**
 * A load that had to replace stored values says so, and keeps the original
 * document under a recovery key first, so a strict validator can never quietly
 * rewrite something the user saved.
 */
const LOAD_NOTICE_KEY = 'fnt.loadNoticeRevision';

function noticeReported(revision: number): boolean {
  try {
    return localStorage.getItem(LOAD_NOTICE_KEY) === String(revision);
  } catch {
    return false;
  }
}

function markNoticeReported(revision: number): void {
  try {
    localStorage.setItem(LOAD_NOTICE_KEY, String(revision));
  } catch {
    // Without local storage the notice may show again on the next boot.
  }
}

function reportLoadNotice(notice: SanitizeNotice): void {
  const revision = store.get().revision;
  if (noticeReported(revision)) return;
  void (async () => {
    const [{ sanitizeSummary }, { toast }] = await Promise.all([
      import('./ui/settings'),
      import('./ui/dom'),
    ]);
    const summary = sanitizeSummary(notice.counts) ?? 'some saved values';
    try {
      await preserveUnreadableDocument(
        adapter,
        notice.raw,
        `Values replaced on load: ${summary}`,
        revision,
      );
    } catch (err) {
      const reason = (err as Error).message;
      bootLog(`copy of the untrimmed document not kept: ${reason}`);
      toast(`Some saved values could not be used and were replaced: ${summary}. A copy of what was stored could not be kept: ${reason}`);
      return;
    }
    markNoticeReported(revision);
    // Only once the original is kept: store the cleaned document so the next
    // boot does not remove and report the same values again.
    try {
      await store.save(() => undefined, { acceptNoChange: true });
    } catch (err) {
      bootLog(`cleaned document not saved after load: ${(err as Error).message}`);
    }
    toast(`Some saved values could not be used and were replaced: ${summary}. A copy of what was stored was kept.`);
  })();
}

/** Hands the user a copy of the saved data as a JSON file: the kept copy when
 * there is one, the last boot snapshot when preservation failed. Resolves true
 * only when a file was written, because Start fresh waits for that.
 */
async function downloadPreservedData(inMemoryRaw?: unknown): Promise<boolean> {
  try {
    if (inMemoryRaw !== undefined) {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      downloadText(`free-new-tab-saved-data-${stamp}.json`, await recoveryFileText(inMemoryRaw));
      return true;
    }
    const kept = await readPreservedDocument(adapter);
    if (kept) {
      const stamp = kept.preservedAt.replace(/[:.]/g, '-').slice(0, 19);
      downloadText(`free-new-tab-saved-data-${stamp}.json`, await recoveryFileText(kept.raw));
      return true;
    }
    let snapshot = readBootSnapshot();
    if (snapshot) {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      downloadText(`free-new-tab-last-saved-copy-${stamp}.json`, await recoveryFileText(snapshot.doc));
      void import('./ui/dom').then(({ toast }) =>
        toast('Downloaded the copy kept for the last start. It may be one change behind the saved page.'),
      );
      return true;
    }
    void import('./ui/dom').then(({ toast }) => toast('There is no copy of your data to download.'));
    return false;
  } catch (err) {
    void import('./ui/dom').then(({ toast }) => toast(`Could not read the kept copy: ${(err as Error).message}`));
    return false;
  }
}

/**
 * The confirmed "start fresh" path. It clears only the document key; the copy
 * under the recovery key stays, so the unreadable data is still downloadable.
 */
async function startFresh(): Promise<void> {
  try {
    await adapter.clear();
  } catch (err) {
    void import('./ui/dom').then(({ toast }) => toast(`Could not clear the saved page: ${(err as Error).message}`));
    return;
  }
  clearBootSnapshot();
  revokeAllWallpaperUrls();
  void notifyBackground('todos:changed');
  await boot();
}

let bootGeneration = 0;

export async function boot(): Promise<void> {
  const myBootGen = ++bootGeneration;
  // A retry replaces the previous store; release its storage subscription so
  // one external write never reaches two stores.
  startBootTiming();
  stopRotationTimer();
  snapshotGeneration += 1;
  snapshotQueued = false;
  closeActiveFolderOverlay?.();
  store?.dispose();
  closeAllDialogs();
  rail?.dispose();
  rail = null;
  shellWired = false;
  buildShell();
  const gridEl = document.getElementById('grid')!;
  let snapshot = readBootSnapshot();
  bootSnapshot = snapshot;
  store = new DocStore(adapter, snapshot?.doc ?? createDefaultDoc(), (doc) => {
    // Derived cache, refreshed on every save, import (replace) and reset.
    writeBootSnapshot(doc, faviconHints());
  }, (_doc, reason) => {
    // A write or clear from another open tab: idle, this tab adopts it and repaints so
    // every open tab converges on the same state. On clear, purge the boot snapshot so
    // a concurrent fresh boot does not paint stale default data from this tab.
    if (reason === 'cleared') {
      clearBootSnapshot();
    }
    rerender();
    if (reason === 'conflict') {
      void import('./ui/dom').then(({ showConflictError }) => showConflictError());
    }
  });
  if (snapshot) primeFaviconHints(snapshot.iconHints);
  // Writes start paused. Until the authoritative read has resolved and been
  // adopted, a save would persist a trimmed snapshot, or a default page, over
  // the stored document. Saves are released by the render or adopt callback.
  store.blockSaves('Your saved page has not loaded yet, so changes are paused. Nothing can be saved over it until it does.');
  bootGate = new Promise<void>((resolve) => { releaseBoot = resolve; });
  // The badge follows the to-dos, not every save: a wallpaper or a dial change
  // must not wake the worker or rewrite anything in storage.
  let lastTodos = JSON.stringify(store.get().todos);
  store.subscribe((doc) => {
    const todos = JSON.stringify(doc.todos);
    if (todos === lastTodos) return;
    lastTodos = todos;
    void notifyBackground('todos:changed');
  });

  let searchWired = false;
  const ensureSearch = () => {
    if (searchWired) return;
    searchWired = true;
    search = createSearch(
      () => store.get().settings,
      async (id) => { await mutate((d) => { d.settings.searchEngineId = id; }); },
    );
    document.getElementById('search-slot')!.append(search.element);
  };

  const skeletonTiles = () => {
    const s = createDefaultDoc().settings;
    return s.columns * s.rows;
  };

  let outcome;
  let loadNotice: SanitizeNotice | null = null;
  let migratedFrom: number | undefined;
  let isFreshInstall = false;
  let pendingOnboarding: typeof import('./ui/onboarding') | null = null;
  const mountFreshOnboarding = (mod: typeof import('./ui/onboarding')) => {
    const main = document.querySelector('main');
    if (!main || !mod.shouldShowOnboarding(store.get(), isFreshInstall)) return;
    mod.mountOnboarding(main, {
      getDoc: () => store.get(),
      mutate,
      replaceDoc: async (doc) => {
        try {
          await store.replace(doc);
          rerender();
          return true;
        } catch (err) {
          if (err instanceof StorageWriteError) void import('./ui/dom').then(({ showStorageError }) => showStorageError(err));
          rerender();
          return false;
        }
      },
      rerenderAll: rerender,
      openSettings: () => openSettingsPanel(),
    });
  };
  try {
    outcome = await runBootSequence({
      readSnapshot: () => snapshot?.doc ?? null,
      clearSnapshot: () => {
        snapshot = null;
        bootSnapshot = null;
        clearBootSnapshot();
      },
      loadAuthoritative: async () => {
        const loaded = await loadAuthoritative(adapter);
        markAuthoritativeReady();
        loadNotice = loaded.notice;
        migratedFrom = loaded.migratedFrom;
        isFreshInstall = loaded.isFreshInstall === true;
        if (isFreshInstall) {
          pendingOnboarding = await import('./ui/onboarding').catch(() => null);
        }
        return loaded.doc;
      },
      render: (doc, source) => {
        store.adopt(doc);
        applyTheme();
        if (source === 'authoritative' && pendingOnboarding) {
          mountFreshOnboarding(pendingOnboarding);
          pendingOnboarding = null;
        }
        renderGrid(gridEl, gridCtx);
        if (source === 'snapshot') markSnapshotPaint();
        gridEl.setAttribute('aria-busy', 'false');
        ensureSearch();
        void applyWallpaper(store.get().settings, adapter);
        // Seed the cache for the next cold start (a snapshot already equals the doc).
        if (source === 'authoritative') {
          store.allowSaves();
          scheduleBootSnapshot();
        }
      },
      adopt: (doc) => {
        store.adopt(doc);
        store.allowSaves();
        if (pendingOnboarding) {
          mountFreshOnboarding(pendingOnboarding);
          pendingOnboarding = null;
        }
        // A trimmed snapshot may have painted letter tiles for icons that exist
        // in the authoritative document; fill those in without a repaint.
        refreshDialTiles(gridEl, doc);
        scheduleBootSnapshot();
      },
      showSkeleton: () => {
        renderSkeleton(gridEl, skeletonTiles());
        gridEl.setAttribute('aria-busy', 'true');
      },
      hideSkeleton: () => {
        clearSkeleton(gridEl);
        gridEl.setAttribute('aria-busy', 'false');
      },
      log: bootLog,
    });
  } catch (err) {
    releaseBoot();
    await handleUnavailableData(err, gridEl);
    return;
  }

  releaseBoot();
  // Listen for a write made by another open tab only after boot has adopted the authoritative document.
  store.listenForExternalChanges();
  if (loadNotice) reportLoadNotice(loadNotice);

  // Everything below needs the loaded document but not the first frame: rail,
  // settings wiring and listener hookup run after paint. Panel data itself loads
  // when a panel is first opened.
  afterPaint(() => {
    if (myBootGen !== bootGeneration) return;
    if (migratedFrom !== undefined && !loadNotice) {
      void store.save(() => undefined, { acceptNoChange: true }).catch((err) => {
        bootLog(`migrated document not saved: ${(err as Error).message}`);
      });
    }
    if (pendingOnboarding) {
      mountFreshOnboarding(pendingOnboarding);
      pendingOnboarding = null;
    }
    void migrateIconThumbs();
    void reclaimWallpaperBlobs();
    wireInteractiveShell();
    void hasSyncEnabledInStorage()
      .then((enabled) => {
        if (enabled) return ensureSyncCoordinator();
        return undefined;
      })
      .catch(() => undefined);

    recordBootTimings(outcome);
    finalizeBootTiming(outcome.fromSnapshot ? 'warm' : 'cold', outcome.fullLoadMs);
    logBootSummary(outcome);

    if (document.documentElement.dataset.readyFlag !== '1') {
      document.documentElement.dataset.readyFlag = '1';
      document.documentElement.dataset.appReady = 'true';
    }
  });
}

let rotationTimer: ReturnType<typeof setInterval> | null = null;
let rotationTimerKey: string | null = null;
function stopRotationTimer(): void {
  if (rotationTimer !== null) {
    clearInterval(rotationTimer);
    rotationTimer = null;
  }
  rotationTimerKey = null;
}

function checkWallpaperRotation(): void {
  const wp = store?.get().settings.wallpaper;
  if (!wp) return;
  const nextKey = selectRotatedWallpaperKey(wp, Date.now());
  if (!nextKey) return;
  void mutate((d) => {
    d.settings.wallpaper.mode = 'image';
    d.settings.wallpaper.imageKey = nextKey;
    const avgMap = d.settings.wallpaper.storedAvgColors;
    d.settings.wallpaper.avgColor = avgMap && Object.hasOwn(avgMap, nextKey) ? avgMap[nextKey] : '#121417';
    d.settings.wallpaper.lastRotatedAt = Date.now();
  }).catch(() => undefined);
}

function startRotationTimer(): void {
  const wp = store?.get().settings.wallpaper;
  const mins = wp?.rotateIntervalMinutes ?? 0;
  const poolLen = wp?.storedKeys?.length ?? 0;
  if (mins <= 0 || poolLen < 2) {
    stopRotationTimer();
    return;
  }
  const key = `${mins}:${poolLen}`;
  if (rotationTimer !== null && rotationTimerKey === key) return;
  stopRotationTimer();
  rotationTimerKey = key;
  rotationTimer = setInterval(checkWallpaperRotation, 60_000);
  (rotationTimer as unknown as { unref?: () => void }).unref?.();
}

// The shortcut listener is bound once per document; a retried boot reuses it.
let shortcutsBoundOn: Document | null = null;
function bindGlobalShortcuts(mod: ShortcutsModule): void {
  if (shortcutsBoundOn === document) return;
  shortcutsBoundOn = document;
  document.addEventListener('keydown', (e) => {
    // Shortcuts never fire while typing in inputs, notes, dialogs, overlays, menus or open panels.
    if (mod.shouldIgnorePageShortcut(e.target, isDialogOpen(), isOverlayOpen())) return;
    if (e.key === '/') {
      e.preventDefault();
      search?.focus();
    } else if (e.key.toLowerCase() === 'n' && !e.metaKey && !e.ctrlKey && !e.altKey) {
      if (store.get().settings.focusMode) return;
      e.preventDefault();
      gridCtx.addDial();
    } else if (e.key.toLowerCase() === 'f' && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      void mutate((d) => { d.settings.focusMode = !d.settings.focusMode; }).catch(() => undefined);
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      const tiles = Array.from(document.querySelectorAll<HTMLElement>('#grid .dial'));
      if (tiles.length === 0) return;
      const active = document.activeElement as HTMLElement | null;
      const current = active ? tiles.indexOf(active) : -1;
      if (current < 0 && active && active !== document.body && active !== document.documentElement) return;
      const cols = Math.max(1, store.get().settings.columns || 6);
      const next = mod.nextGridIndex(current, tiles.length, cols, e.key);
      if (next >= 0 && tiles[next]) {
        e.preventDefault();
        tiles[next].focus();
      }
    }
  });
}

void boot();

