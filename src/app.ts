import type { Dial, Doc, Folder } from './types';
import { APP_NAME } from './config';
import { createStorage, DocStore } from './data/store';
import { addFolder, deleteFolder, moveDial } from './data/ops';
import { createSearch } from './ui/search';
import { openDialEditor, renderGrid, dialTile } from './ui/grid';
import { openSettings } from './ui/settings';
import { createRail } from './ui/panels';
import { createWeatherPanel } from './ui/weather';
import { applyWallpaper, compressImage } from './ui/wallpaper';
import { notifyBackground, openUrl } from './platform/index';
import { el, icon, openDialog } from './ui/dom';

let store: DocStore;

function applyTheme(): void {
  const doc = store.get();
  const s = doc.settings;
  const root = document.documentElement;
  root.style.setProperty('--cols', String(s.columns));
  root.style.setProperty('--gap', `${s.spacing}px`);
  root.style.setProperty('--icon-size', `${s.iconSize}px`);
  root.style.setProperty('--icon-radius', s.roundedIcons ? '18px' : '6px');
  const grid = document.getElementById('grid');
  if (grid) grid.style.setProperty('--cols', String(s.columns));
  const searchWrap = document.getElementById('search-slot');
  if (searchWrap) searchWrap.hidden = !s.showSearch;
}

function mutate(fn: (doc: Doc) => void, message?: string): Promise<void> {
  return store.save(fn).then(() => {
    rerender();
    if (message) void import('./ui/dom').then(({ toast }) => toast(message));
  });
}

function rerender(): void {
  applyTheme();
  renderGrid(document.getElementById('grid')!, gridCtx);
  search?.refresh(store.get().settings);
  rail?.refresh();
  rail?.applyMode();
  void applyWallpaper(store.get().settings, adapter);
}

const adapter = createStorage();

let search: ReturnType<typeof createSearch> | null = null;
let rail: ReturnType<typeof createRail> | null = null;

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
          if (created) openFolderOverlay(created);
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

function openFolderOverlay(folder: Folder): void {
  const scrim = el('div', { class: 'folder-panel', role: 'dialog', 'aria-modal': 'true', 'aria-label': `Folder ${folder.title}` });
  const sheet = el('div', { class: 'folder-sheet' });
  let dragged: string | null = null;

  const draw = () => {
    const doc = store.get();
    const children = doc.dials.filter((d) => d.folderId === folder.id).sort((a, b) => a.position - b.position);
    const grid = el('div', { class: 'grid' });
    grid.dataset.dialStyle = doc.settings.dialStyle ?? 'icon';
    const title = el('h2', { style: 'margin:0 0 16px;font-size:18px;font-weight:600', text: folder.title });
    const closeBtn = el('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Close folder', onclick: () => close() }, icon('close'));
    const head = el('div', { style: 'display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:16px' }, title,
      el('div', { style: 'display:flex;gap:6px' },
        el('button', {
          class: 'btn', type: 'button', text: 'Rename',
          onclick: () => {
            const input = el('input', { class: 'input', value: folder.title });
            openDialog({
              title: 'Rename folder',
              body: el('div', { class: 'field' }, input),
              actions: [
                { label: 'Cancel', kind: 'ghost', onClick: () => undefined },
                {
                  label: 'Save', kind: 'primary',
                  onClick: async () => {
                    const name = input.value.trim();
                    if (name) await mutate((d) => { const f = d.folders.find((x) => x.id === folder.id); if (f) f.title = name; }, 'Folder renamed');
                    draw();
                  },
                },
              ],
            });
          },
        }),
        el('button', {
          class: 'btn btn-danger', type: 'button', text: 'Delete',
          onclick: async () => {
            await mutate((d) => deleteFolder(d, folder.id, true), 'Folder deleted, dials moved out');
            close();
          },
        }),
        closeBtn));

    if (children.length === 0) {
      grid.append(el('div', { class: 'empty-state', text: 'This folder is empty. Drag a dial onto it, or edit a dial and choose this folder.' }));
    }
    for (const dial of children) {
      const node = el('a', { class: 'dial', href: dial.url, draggable: 'true', 'data-id': dial.id, 'aria-label': `${dial.title} — ${dial.url}` });
      node.append(dialTile(dial, doc.settings.dialStyle ?? 'icon'));
      node.append(el('span', { class: 'dial-label', text: dial.title }));
      node.addEventListener('click', (e) => {
        if (e.metaKey || e.ctrlKey) { e.preventDefault(); openUrl(dial.url); }
        else close();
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
        await mutate((d) => moveDial(d, from, folder.id, dial.id));
        draw();
      });
      grid.append(node);
    }

    sheet.replaceChildren(head, grid, el('p', { class: 'hint', style: 'color:var(--faint);font-size:12px;margin-top:18px', text: 'Drag to reorder. Right-click a dial on the main grid for more actions.' }));
  };

  const close = () => {
    document.removeEventListener('keydown', onKey);
    scrim.remove();
  };
  const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);
  scrim.addEventListener('click', (e) => { if (e.target === scrim) close(); });

  draw();
  scrim.append(sheet);
  document.body.append(scrim);
  sheet.querySelector<HTMLElement>('button')?.focus();
}

function buildShell(): void {
  const wallpaper = el('div', { id: 'wallpaper', 'aria-hidden': 'true' },
    el('div', { class: 'wp-layer' }),
    el('div', { class: 'wp-dim' }),
    el('div', { class: 'wp-glow' }));

  const brand = el('div', { class: 'brand' },
    el('span', { class: 'dot', 'aria-hidden': 'true' }),
    el('span', { class: 'brand-code', text: 'Local workspace' }),
    el('span', { class: 'brand-name', text: APP_NAME }));
  const searchSlot = el('div', { id: 'search-slot' });
  const addBtn = el('button', { class: 'btn btn-compact', type: 'button', 'aria-label': 'Add dial' },
    icon('plus'), el('span', { class: 'btn-label', text: 'Add dial' }));
  addBtn.addEventListener('click', () => gridCtx.addDial());
  const topbar = el('header', { class: 'topbar' },
    brand,
    searchSlot,
    el('div', { class: 'topbar-actions' },
      addBtn,
      el('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Settings', title: 'Settings', onclick: () => openSettingsPanel() }, icon('settings'))));

  const grid = el('div', { class: 'grid', id: 'grid', 'aria-busy': 'true' });
  const dots = el('nav', { class: 'page-dots', id: 'page-dots', 'aria-label': 'Grid pages', hidden: true });

  const content = el('main', {}, el('div', { class: 'grid-wrap' }, grid));

  const shell = el('div', { class: 'shell' }, topbar, content, dots);
  document.body.replaceChildren(wallpaper, shell);
}

function openSettingsPanel(): void {
  openSettings({
    getDoc: () => store.get(),
    mutate,
    replaceDoc: async (doc) => { await store.replace(doc); rerender(); },
    reset: async () => { await store.reset(); rerender(); },
    pickWallpaper: async (file) => {
      const blob = await compressImage(file);
      const key = `wallpaper-${Date.now()}`;
      const previous = store.get().settings.wallpaper.imageKey;
      await adapter.putBlob(key, blob);
      await store.save((d) => {
        d.settings.wallpaper.mode = 'image';
        d.settings.wallpaper.imageKey = key;

        d.wallpaperMeta = { updatedAt: new Date().toISOString() };
      });
      if (previous && previous !== key) await adapter.deleteBlob(previous);
      rerender();
      return key;
    },
    rerenderAll: rerender,
    addDial: () => openDialEditor(null, gridCtx),
    newFolder: () => gridCtx.newFolder(),
  });
}

async function boot(): Promise<void> {
  buildShell();
  const grid = document.getElementById('grid')!;
  grid.append(el('p', { class: 'empty-state', text: 'Loading your grid…' }));

  try {
    store = await DocStore.load(adapter);
  } catch (err) {
    grid.replaceChildren(
      el('div', { class: 'empty-state', role: 'alert' },
        el('p', { text: `Could not read local data: ${(err as Error).message}` }),
        el('button', {
          class: 'btn', type: 'button', text: 'Retry',
          onclick: () => void boot(),
        })),
    );
    return;
  }

  search = createSearch(
    () => store.get().settings,
    async (id) => { await mutate((d) => { d.settings.searchEngineId = id; }); },
  );
  document.getElementById('search-slot')!.append(search.element);

  const weatherPanel = createWeatherPanel({
    getDoc: () => store.get(),
    mutate,
  });

  rail = createRail(
    {
      getDoc: () => store.get(),
      mutate,
      openWeather: () => weatherPanel(),
    },
    document.body,
    () => openSettingsPanel(),
  );

  // keyboard shortcuts
  document.addEventListener('keydown', (e) => {
    const target = e.target as HTMLElement;
    const typing = ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) || target.isContentEditable;
    if (typing) return;
    if (e.key === '/') {
      e.preventDefault();
      search?.focus();
    } else if (e.key.toLowerCase() === 'n' && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      gridCtx.addDial();
    }
  });

  grid.setAttribute('aria-busy', 'false');
  rerender();
  store.subscribe(() => void notifyBackground('todos:changed'));

  if (document.documentElement.dataset.readyFlag !== '1') {
    document.documentElement.dataset.readyFlag = '1';
    document.documentElement.dataset.appReady = 'true';
  }
}

void boot();

