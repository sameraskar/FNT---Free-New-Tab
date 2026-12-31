import type { Dial, DialStyle, Doc, Folder } from '../types';
import {
  addDial as addDialOp,
  captureDialUndo,
  captureFolderUndo,
  deleteDial,
  deleteFolder,
  moveDial,
  normalizeUrl,
  renameFolder,
  reorderFolder,
  reorderRootDial,
  restoreDialUndo,
  restoreFolderUndo,
} from '../data/ops';
import { SaveBlockedError, SaveConflictError, StorageWriteError } from '../data/store';
import { dropTargetIndex } from './reorder';
import { attachGridDrag } from './drag';
import { downloadText, faviconUrl, openUrl } from '../platform/index';
import { confirmDialog, el, hostnameOf, icon, isDialogOpen, openDialog, plural, showUndoToast } from './dom';
import { compressIcon, iconThumbFrom, resizeIconDataUrl } from './wallpaper';
import { initialIconSrc, resolveDialIcon } from './icons';
import { markFirstIconRender } from '../boot-timing';

export interface GridContext {
  getDoc: () => Doc;
  mutate: (fn: (doc: Doc) => void, message?: string) => Promise<void>;
  addDial: () => void;
  newFolder: () => void;
  editDial: (dial: Dial) => void;
  openFolder: (folder: Folder) => void;
}

function buildImageGlow(src: string): HTMLElement {
  const glow = el('span', { class: 'dial-glow', 'aria-hidden': 'true' });
  const glowImg = el('img', {
    class: 'dial-glow-img',
    src,
    alt: '',
    'aria-hidden': 'true',
    draggable: 'false',
    decoding: 'async',
  });
  glow.append(glowImg);
  return glow;
}

function buildLetterGlow(letter: string): HTMLElement {
  const glow = el('span', { class: 'dial-glow', 'aria-hidden': 'true' });
  glow.append(el('span', { class: 'dial-glow-letter', 'data-letter': letter, 'aria-hidden': 'true' }));
  return glow;
}

function renderLetter(tile: HTMLElement, dial: Dial, mode: DialStyle, withGlow = true): void {
  const ch = (dial.title || '?').trim().charAt(0).toUpperCase();
  tile.replaceChildren();
  tile.classList.add('tile-letter');
  tile.style.setProperty('--tile-color', dial.color ?? '#4F8DF7');
  if (mode === 'boxed') {
    tile.style.background = `linear-gradient(155deg, ${dial.color ?? '#4F8DF7'}33, ${dial.color ?? '#4F8DF7'}14)`;
  }
  const letterEl = el('span', {
    class: 'letter',
    text: ch,
  });
  if (withGlow) tile.append(letterEl, buildLetterGlow(ch));
  else tile.append(letterEl);
}

function letterTile(dial: Dial, mode: DialStyle, withGlow = true): HTMLElement {
  const tile = el('div', { class: 'dial-tile', 'aria-hidden': 'true' });
  renderLetter(tile, dial, mode, withGlow);
  return tile;
}

const faviconCache = new Map<string, string | null>();

export function clearFaviconCache(): void {
  faviconCache.clear();
}

/**
 * Resolved favicon sources learned this session, cached in the boot snapshot so
 * the next start can use the winning URL directly instead of re-probing.
 */
export function faviconHints(): Record<string, string | null> {
  const hints: Record<string, string | null> = {};
  let count = 0;
  for (const [url, src] of faviconCache) {
    // A null is this session's failed probe, not a fact about the site: it must
    // not be persisted, or the next boot would trust it and never re-probe.
    if (src === null) continue;
    if (count >= 200) break;
    hints[url] = src;
    count += 1;
  }
  return hints;
}

export function primeFaviconHints(hints: Record<string, string | null> | undefined): void {
  if (!hints) return;
  for (const [url, src] of Object.entries(hints)) {
    if (typeof url !== 'string') continue;
    // Older snapshots may carry nulls from failed probes; ignoring them makes
    // every boot retry a dial whose probe failed last time.
    if (typeof src === 'string') faviconCache.set(url, src);
  }
}

/**
 * Swaps a snapshot thumbnail for the full icon on the same element, so tile
 * size, layout and scroll position cannot change. If the full icon fails to
 * decode, the smaller copy stays painted instead of leaving a blank tile.
 */
function upgradeThumbTile(img: HTMLImageElement, fullSrc: string): void {
  const thumbSrc = img.getAttribute('src');
  const glowImg = img.parentElement?.querySelector<HTMLImageElement>('.dial-glow-img') ?? null;
  img.decoding = 'async';
  img.src = fullSrc;
  if (glowImg) glowImg.src = fullSrc;
  delete img.dataset.iconThumb;
  if (!thumbSrc) return;
  img.addEventListener('error', () => {
    if (img.getAttribute('src') !== fullSrc) return;
    img.src = thumbSrc;
    if (glowImg) glowImg.src = thumbSrc;
    img.dataset.iconThumb = '1';
  }, { once: true });
}

/**
 * Fills in tiles whose icon the snapshot trimmed but the authoritative document
 * has: boot adopts the loaded document without a repaint when revisions match,
 * so each affected tile is replaced in place, keeping its position and size.
 * Tiles painted from a thumbnail are upgraded on the same img element.
 */
export function refreshDialTiles(container: HTMLElement, doc: Doc): number {
  const style: DialStyle = doc.settings.dialStyle ?? 'icon';
  const byId = new Map(doc.dials.map((d) => [d.id, d]));
  let filled = 0;
  for (const node of container.querySelectorAll<HTMLElement>('.dial[data-dial-id]')) {
    const dial = byId.get(node.dataset.dialId ?? '');
    const tile = node.querySelector<HTMLElement>('.dial-tile');
    if (!dial || !tile) continue;
    const wantsIcon = dial.iconType === 'upload' && typeof dial.iconData === 'string' && dial.iconData.length > 0;
    const img = tile.querySelector<HTMLImageElement>('img:not(.dial-glow-img)');
    const showingThumb = img?.dataset.iconThumb === '1';
    if (!wantsIcon || (img && !showingThumb)) continue;
    if (img) {
      upgradeThumbTile(img, dial.iconData!);
      filled += 1;
      continue;
    }
    node.replaceChildren(dialTile(dial, style), ...(node.querySelector('.dial-label') ? [node.querySelector('.dial-label')!] : []));
    filled += 1;
  }
  // Also fill any folder preview tiles whose member icons were trimmed in the snapshot.
  const folderById = new Map(doc.folders.map((f) => [f.id, f]));
  for (const fNode of container.querySelectorAll<HTMLElement>('.dial-folder[data-folder-id]')) {
    const folder = folderById.get(fNode.dataset.folderId ?? '');
    if (!folder) continue;
    const members = doc.dials
      .filter((d) => d.folderId === folder.id)
      .sort((a, b) => a.position - b.position)
      .slice(0, 4);
    const hasUploadIcon = members.some((m) => m.iconType === 'upload' && typeof m.iconData === 'string' && m.iconData.length > 0);
    if (!hasUploadIcon) continue;
    const miniImgs = fNode.querySelectorAll('.folder-preview img').length;
    const wantImgs = members.filter((m) => m.iconType === 'upload' && m.iconData).length;
    if (miniImgs >= wantImgs) continue;
    const oldTile = fNode.querySelector('.dial-tile');
    if (!oldTile) continue;
    const label = fNode.querySelector('.dial-label');
    const preview = el('div', { class: 'dial-tile' },
      el('div', { class: 'folder-preview' },
        ...members.map((m) => {
          const src = m.iconType === 'upload' && m.iconData ? m.iconData : m.iconThumb;
          return src
            ? el('img', { src, alt: '', decoding: 'async' })
            : el('span', { text: (m.title || '?').charAt(0).toUpperCase(), style: `color:${m.color ?? 'var(--accent)'}` });
        })));
    fNode.replaceChildren(preview, ...(label ? [label] : []));
    filled += 1;
  }
  return filled;
}

/** Paints a decoded image over the letter that is already in the tile. */
function swapInIcon(tile: HTMLElement, src: string, dial: Dial, mode: DialStyle, withGlow = true): void {
  const img = el('img', { src, alt: '', draggable: 'false', decoding: 'async' });
  img.addEventListener(
    'load',
    () => {
      faviconCache.set(dial.url, src);
      if (!tile.isConnected) return;
      tile.classList.remove('tile-letter');
      if (withGlow) tile.replaceChildren(img, buildImageGlow(src));
      else tile.replaceChildren(img);
      markFirstIconRender();
    },
    { once: true },
  );
  img.addEventListener(
    'error',
    () =>
      void resolveDialIcon(dial.url, { skipFaviconIco: src === initialIconSrc(dial.url) }).then((resolved) => {
        faviconCache.set(dial.url, resolved);
        if (!tile.isConnected) return;
        if (resolved && resolved !== src) swapInIcon(tile, resolved, dial, mode, withGlow);
        else if (!tile.querySelector('img:not(.dial-glow-img)')) renderLetter(tile, dial, mode, withGlow);
      }),
    { once: true },
  );
}

/**
 * The tile is painted with its letter at final size immediately; the favicon
 * decodes off the main thread and fills the same tile when it arrives, so a
 * slow or failing icon never leaves a blank tile or moves its neighbours.
 */
function paintFavicon(tile: HTMLElement, dial: Dial, mode: DialStyle, withGlow = true): void {
  renderLetter(tile, dial, mode, withGlow);
  const cached = faviconCache.get(dial.url);
  if (cached === null) return;
  const start = cached ?? initialIconSrc(dial.url);
  if (!start) return;
  if (typeof cached === 'string') {
    swapInIcon(tile, start, dial, mode, withGlow);
    return;
  }
  // Defer uncached favicon network probes off the first-paint frame.
  const g = globalThis as { requestAnimationFrame?: (cb: () => void) => number };
  const run = () => {
    if (typeof document === 'undefined' || !tile.isConnected) return;
    swapInIcon(tile, start, dial, mode, withGlow);
  };
  if (typeof g.requestAnimationFrame === 'function') g.requestAnimationFrame(run);
  else {
    const t = setTimeout(run, 0);
    (t as unknown as { unref?: () => void }).unref?.();
  }
}

export function dialTile(dial: Dial, mode: DialStyle = 'icon', withGlow = true): HTMLElement {
  if (dial.iconType === 'upload' && (dial.iconData || dial.iconThumb)) {
    const src = dial.iconData ?? dial.iconThumb ?? '';
    const tile = el('div', { class: 'dial-tile', 'aria-hidden': 'true' });
    const img = el('img', { src, alt: '', draggable: 'false', decoding: 'async' });
    // The snapshot drops the largest full icons but keeps their thumbnails, so a
    // tile can paint the small copy until the authoritative icon arrives.
    if (!dial.iconData) img.dataset.iconThumb = '1';
    img.addEventListener('load', () => markFirstIconRender(), { once: true });
    if (withGlow) tile.append(img, buildImageGlow(src));
    else tile.append(img);
    markFirstIconRender();
    return tile;
  }
  if (dial.iconType === 'favicon') {
    const tile = el('div', { class: 'dial-tile', 'aria-hidden': 'true' });
    paintFavicon(tile, dial, mode, withGlow);
    return tile;
  }
  return letterTile(dial, mode, withGlow);
}

/** Icon size (px) from which a folder preview shows a 3x3 grid instead of 2x2. */
export const FOLDER_PREVIEW_LARGE_ICON = 80;

export function folderPreviewSlots(iconSize: number | undefined): number {
  return (iconSize ?? 64) >= FOLDER_PREVIEW_LARGE_ICON ? 9 : 4;
}

function folderTile(children: Dial[], slots = 4): HTMLElement {
  const tile = el('div', { class: 'dial-tile folder-tile', 'aria-hidden': 'true' });
  const preview = el('div', { class: slots === 9 ? 'folder-preview fp-3' : 'folder-preview fp-2' });
  tile.append(preview);
  if (children.length === 0) {
    // An empty folder reads as a folder, not as a blank rounded square.
    preview.classList.add('is-empty');
    preview.append(el('span', { class: 'folder-empty-glyph' }, icon('folder')));
    return tile;
  }
  for (let i = 0; i < slots; i++) {
    const child = children[i];
    const mini = el('div', { class: child ? 'mini' : 'mini mini-empty' });
    if (child) {
      // Stored icons and primed favicon hints paint immediately (zero I/O).
      // Uncached favicon dials in hidden folder previews defer until idle or hover/open.
      const uploadSrc = child.iconType === 'upload' ? child.iconData ?? child.iconThumb ?? null : null;
      const cached = faviconCache.get(child.url);
      const immediateSrc = uploadSrc ?? (child.iconType === 'favicon' && typeof cached === 'string' ? cached : null);
      if (immediateSrc) {
        const img = el('img', { src: immediateSrc, alt: '', draggable: 'false', decoding: 'async' });
        img.addEventListener('error', () => {
          const browserSrc = !uploadSrc && child.iconType === 'favicon' ? faviconUrl(child.url, 32) : null;
          if (browserSrc && img.src !== browserSrc) {
            img.src = browserSrc;
            return;
          }
          mini.textContent = child.title.charAt(0).toUpperCase();
        });
        mini.append(img);
      } else {
        mini.textContent = child.title.charAt(0).toUpperCase();
        if (child.iconType === 'favicon' && cached !== null) {
          mini.dataset.deferIconUrl = child.url;
          mini.dataset.deferIconTitle = child.title;
        }
      }
    }
    preview.append(mini);
  }
  return tile;
}

/** Hydrates deferred folder preview favicons on idle time or when hovered/opened. */
export function hydrateFolderPreviews(root: ParentNode): number {
  let hydrated = 0;
  for (const mini of root.querySelectorAll<HTMLElement>('.mini[data-defer-icon-url]')) {
    const url = mini.dataset.deferIconUrl;
    const title = mini.dataset.deferIconTitle ?? '?';
    delete mini.dataset.deferIconUrl;
    delete mini.dataset.deferIconTitle;
    if (!url) continue;
    const cached = faviconCache.get(url);
    if (cached === null) continue;
    const src = cached ?? initialIconSrc(url) ?? faviconUrl(url, 32);
    if (!src) continue;
    const img = el('img', { src, alt: '', draggable: 'false', decoding: 'async' });
    img.addEventListener('error', () => {
      const browserSrc = faviconUrl(url, 32);
      if (browserSrc && img.src !== browserSrc) {
        img.src = browserSrc;
        return;
      }
      mini.textContent = title.charAt(0).toUpperCase();
    });
    mini.replaceChildren(img);
    hydrated += 1;
  }
  return hydrated;
}

function scheduleFolderPreviewHydration(container: HTMLElement): void {
  if (!container.querySelector('.mini[data-defer-icon-url]')) return;
  const g = globalThis as {
    requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
  };
  const run = () => hydrateFolderPreviews(container);
  if (typeof g.requestIdleCallback === 'function') g.requestIdleCallback(run, { timeout: 500 });
  else setTimeout(run, 120);
}

export function openDialEditor(dial: Dial | null, ctx: GridContext, folderId: string | null = null): void {
  const isNew = !dial;
  const doc = ctx.getDoc();
  const urlInput = el('input', { class: 'input', type: 'url', placeholder: 'example.com', value: dial?.url ?? '', autocomplete: 'off' });
  const titleInput = el('input', { class: 'input', type: 'text', placeholder: 'Optional, defaults to the site name', value: dial?.title ?? '' });
  const error = el('div', { class: 'error', role: 'alert' });
  const iconRow = el('div', { class: 'setting-row' });
  let iconData = dial?.iconData;
  let iconThumb = dial?.iconThumb;
  let iconType = dial?.iconType ?? 'favicon';
  // Provenance only changes when the user actually picks a new image: saving a
  // renamed dial must not turn a backup icon into a user upload, or the source
  // link is lost and Refresh icons can never update it again.
  let pickedIcon = false;
  const iconPreview = el('div', { class: 'dial-tile', style: 'width:44px;height:44px;border-radius:12px' });
  if (dial) iconPreview.append(dialTile({ ...dial, iconType }, doc.settings.dialStyle ?? 'icon', false));
  else iconPreview.append(el('span', { style: 'color:var(--faint);font-size:18px', text: '+' }));
  const upload = el('input', { type: 'file', accept: 'image/*', hidden: true });
  upload.addEventListener('change', async () => {
    const file = upload.files?.[0];
    if (!file) return;
    try {
      const compressed = await compressIcon(file);
      const { enforceIconCap } = await import('../data/icon-cap');
      const capped = await enforceIconCap(compressed, resizeIconDataUrl);
      if (!capped) {
        error.textContent = 'That icon is too large to store. Choose a smaller image.';
        return;
      }
      iconData = capped;
      iconThumb = (await iconThumbFrom(iconData)) ?? undefined;
      iconType = 'upload';
      pickedIcon = true;
      iconPreview.replaceChildren(el('img', { src: iconData, alt: '', decoding: 'async', style: 'width:70%;height:70%' }));
    } catch {
      error.textContent = 'Could not read that image.';
    }
  });
  iconRow.append(
    el('div', {}, el('div', { text: 'Custom icon' }), el('div', { class: 'hint', text: 'Square images work best.' })),
    el('div', { class: 'control' }, iconPreview, el('button', { class: 'btn', type: 'button', text: 'Upload', onclick: () => upload.click() }), upload),
  );

  const folderSelect = el('select', { class: 'select', id: 'dial-folder' });
  folderSelect.append(el('option', { value: '', text: 'No folder' }));
  for (const f of doc.folders) folderSelect.append(el('option', { value: f.id, text: f.title }));
  folderSelect.value = dial?.folderId ?? folderId ?? '';

  const body = el(
    'div',
    {},
    el('div', { class: 'field' }, el('label', { for: 'dial-url', text: 'Address' }), urlInput),
    el('div', { class: 'field' }, el('label', { for: 'dial-title', text: 'Label' }), titleInput),
    el('div', { class: 'field' }, el('label', { for: 'dial-folder', text: 'Folder' }), folderSelect),
    iconRow,
    isNew ? el('p', { class: 'hint', style: 'margin:4px 0 12px;color:var(--faint);font-size:12px;line-height:1.5', text: 'Defaults to the site name. Uses the site icon or a letter tile.' }) : null,
    error,
  );
  urlInput.id = 'dial-url';
  titleInput.id = 'dial-title';

  const dialog = openDialog({
    title: isNew ? 'Add dial' : 'Edit dial',
    body,
    actions: [
      { label: 'Cancel', kind: 'ghost', onClick: () => undefined },
      {
        label: isNew ? 'Add dial' : 'Save',
        kind: 'primary',
        onClick: async () => {
          const url = urlInput.value.trim();
          const title = titleInput.value.trim();
          if (!url) {
            error.textContent = 'Enter an address.';
            urlInput.focus();
            return false;
          }
          try {
            // Thumbnails are derived at save time, never on the boot path. A
            // failure only means this dial paints from its full icon as before.
            const thumb = iconData ? (iconThumb ?? (await iconThumbFrom(iconData)) ?? undefined) : undefined;
            await ctx.mutate((d) => {
              const clean = normalizeUrl(url);
              if (!clean) throw new Error('Enter a valid http(s) address.');
              if (isNew) {
                const created = addDialOp(d, clean, title);
                created.iconType = iconType;
                created.iconData = iconData;
                created.iconThumb = thumb;
                created.iconSource = iconData ? 'user' : undefined;
                created.sourceIconUrl = undefined;
                const requestedFolder = folderSelect.value || folderId;
                created.folderId = requestedFolder && d.folders.some((f) => f.id === requestedFolder) ? requestedFolder : null;
                if (created.folderId) {
                  let max = -1;
                  for (const x of d.dials) {
                    if (x.folderId === created.folderId && x.position > max) max = x.position;
                  }
                  created.position = max + 1;
                }
              } else {
                const target = d.dials.find((x) => x.id === dial.id);
                if (!target) return;
                target.url = clean;
                target.title = title || target.title;
                target.iconType = iconType;
                target.updatedAt = Date.now();
                if (pickedIcon) {
                  target.iconData = iconData;
                  target.iconThumb = thumb;
                  target.iconSource = iconData ? 'user' : undefined;
                  target.sourceIconUrl = undefined;
                }
                const requestedFolder = folderSelect.value || null;
                const nextFolder = requestedFolder && d.folders.some((f) => f.id === requestedFolder) ? requestedFolder : null;
                if (target.folderId !== nextFolder) {
                  moveDial(d, target.id, nextFolder, null);
                }
              }
            }, isNew ? 'Dial added' : 'Dial saved');
          } catch (err) {
            // Storage errors were already shown by mutate (toast or dialog);
            // repeat only validation messages inline.
            if (!(err instanceof StorageWriteError) && !(err instanceof SaveBlockedError) && !(err instanceof SaveConflictError)) {
              error.textContent = (err as Error).message;
            }
            return false;
          }
          return true;
        },
      },
    ],
  });
  void dialog;
}

let ctxMenuOpener: HTMLElement | null = null;
let ctxDocBound: Document | null = null;

function closeContextMenus(restoreFocus = false): void {
  const opener = ctxMenuOpener;
  ctxMenuOpener = null;
  document.querySelectorAll('.ctx-menu[data-grid-ctx="1"]').forEach((m) => m.remove());
  if (restoreFocus && opener?.isConnected) opener.focus();
}

function bindContextMenuDoc(): void {
  if (ctxDocBound === document) return;
  ctxDocBound = document;
  document.addEventListener('click', () => closeContextMenus(false));
  document.addEventListener('keydown', (e) => {
    const menu = document.querySelector<HTMLElement>('.ctx-menu[data-grid-ctx="1"]');
    if (!menu) return;
    if (e.key === 'Escape') {
      if (isDialogOpen()) return;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      closeContextMenus(true);
      return;
    }
    const btns = [...menu.querySelectorAll<HTMLButtonElement>('button:not([disabled])')];
    if (btns.length === 0) return;
    const idx = btns.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === 'Tab') {
      e.preventDefault();
      if (e.shiftKey) btns[(idx <= 0 ? btns.length - 1 : idx - 1)].focus();
      else btns[(idx + 1) % btns.length].focus();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      btns[(idx + 1) % btns.length].focus();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      btns[(idx <= 0 ? btns.length - 1 : idx - 1)].focus();
    } else if (e.key === 'Home') {
      e.preventDefault();
      btns[0].focus();
    } else if (e.key === 'End') {
      e.preventDefault();
      btns[btns.length - 1].focus();
    }
  });
}

function contextMenu(
  x: number,
  y: number,
  items: Array<{ label: string; onClick: () => void; danger?: boolean }>,
  ariaLabel = 'Context menu',
  opener?: HTMLElement | null,
): void {
  bindContextMenuDoc();
  closeContextMenus(false);
  ctxMenuOpener = opener ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
  const menu = el('div', { class: 'ctx-menu', role: 'menu', 'aria-label': ariaLabel, 'data-grid-ctx': '1' });
  for (const item of items) {
    menu.append(el('button', {
      type: 'button',
      role: 'menuitem',
      text: item.label,
      class: item.danger ? 'danger' : '',
      onclick: () => {
        closeContextMenus(false);
        item.onClick();
      },
    }));
  }
  document.body.append(menu);
  const rect = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(8, Math.min(x, window.innerWidth - rect.width - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(y, window.innerHeight - rect.height - 8))}px`;
  menu.querySelector<HTMLButtonElement>('button')?.focus();
}

const pageState = new WeakMap<HTMLElement, number>();

function renderDots(container: HTMLElement, pageCount: number, page: number, ctx: GridContext): void {
  const host = document.getElementById('page-dots');
  if (!host) return;
  host.replaceChildren();
  host.hidden = pageCount <= 1;
  for (let i = 0; i < pageCount; i++) {
    const dot = el('button', {
      class: `page-dot${i === page ? ' is-active' : ''}`,
      type: 'button',
      'aria-label': `Page ${i + 1} of ${pageCount}`,
      'data-page': String(i),
      'aria-current': i === page ? 'true' : 'false',
      onclick: () => {
        pageState.set(container, i);
        renderGrid(container, ctx);
      },
    });
    host.append(dot);
  }
}

/** Neutral placeholder tiles shown only when no snapshot exists and the load is slow. */
export function renderSkeleton(container: HTMLElement, tiles: number): void {
  container.dataset.skeleton = 'true';
  for (let i = 0; i < Math.max(0, tiles); i += 1) {
    container.append(el('div', { class: 'dial dial-skeleton', 'aria-hidden': 'true' }, el('div', { class: 'dial-tile' })));
  }
}

export function clearSkeleton(container: HTMLElement): void {
  container.querySelectorAll('.dial-skeleton').forEach((node) => node.remove());
  delete container.dataset.skeleton;
}

export function renderGrid(container: HTMLElement, ctx: GridContext): void {
  const doc = ctx.getDoc();
  const settings = doc.settings;
  const style: DialStyle = settings.dialStyle ?? 'icon';
  container.dataset.dialStyle = style;
  container.dataset.hoverGlow = settings.hoverGlow === false ? 'off' : 'on';
  if (settings.iconShadow !== false) container.dataset.iconShadow = 'on';
  else delete container.dataset.iconShadow;
  container.classList.toggle('no-labels', settings.showLabels === false);
  const rootDials = doc.dials.filter((d) => d.folderId === null).sort((a, b) => a.position - b.position);
  const folders = [...doc.folders].sort((a, b) => a.position - b.position);
  const pageSize = Math.max(1, settings.columns * settings.rows);
  const items: Array<{ kind: 'dial'; dial: Dial } | { kind: 'folder'; folder: Folder }> = [
    ...rootDials.map((dial) => ({ kind: 'dial' as const, dial })),
    ...folders.map((folder) => ({ kind: 'folder' as const, folder })),
  ];
  const focusMode = Boolean(settings.focusMode);
  const pageCount = Math.max(1, Math.ceil((items.length + (focusMode ? 0 : 1)) / pageSize));
  let page = pageState.get(container) ?? 0;
  if (page > pageCount - 1) page = pageCount - 1;
  if (page < 0) page = 0;
  pageState.set(container, page);
  const visible = items.slice(page * pageSize, page * pageSize + pageSize);
  container.replaceChildren();

  if (items.length === 0) {
    container.append(
      el(
        'div',
        { class: 'empty-state' },
        el('p', { style: 'margin:0;color:var(--fg);font-size:14px', text: 'Add a dial to get started.' }),
      ),
    );
  }

  const makeDialEl = (dial: Dial): HTMLElement => {
    const node = el('a', {
      class: 'dial',
      href: dial.url,
      draggable: 'false',
      'data-dial-id': dial.id,
      title: hostnameOf(dial.url),
      'aria-label': `${dial.title} (${hostnameOf(dial.url)})`,
    });
    node.addEventListener('click', (e) => {
      if (e.metaKey || e.ctrlKey) {
        e.preventDefault();
        openUrl(dial.url);
      }
    });
    node.append(dialTile(dial, style));
    if (ctx.getDoc().settings.showLabels !== false) node.append(el('span', { class: 'dial-label', text: dial.title }));
    return node;
  };

  const makeFolderEl = (folder: Folder): HTMLElement => {
    const children = doc.dials.filter((d) => d.folderId === folder.id).sort((a, b) => a.position - b.position);
    const node = el('button', {
      class: 'dial dial-folder',
      type: 'button',
      'data-folder-id': folder.id,
      'aria-label': `Folder ${folder.title}, ${plural(children.length, 'dial')}`,
    });
    node.append(folderTile(children, folderPreviewSlots(settings.iconSize)));
    node.append(el('span', { class: 'dial-label', text: folder.title }));
    node.addEventListener('pointerenter', () => hydrateFolderPreviews(node), { once: true });
    node.addEventListener('click', () => {
      hydrateFolderPreviews(node);
      ctx.openFolder(folder);
    });
    return node;
  };

  for (const item of visible) {
    if (item.kind === 'dial') container.append(makeDialEl(item.dial));
    else container.append(makeFolderEl(item.folder));
  }

  const addTile = el('button', {
    class: 'dial dial-add',
    type: 'button',
    'aria-label': 'Add dial',
    title: 'Add dial',
  }, el('div', { class: 'dial-tile', 'aria-hidden': 'true' }, el('span', { class: 'add-plus' }, icon('plus'))));
  addTile.append(el('span', { class: 'dial-label', text: 'Add dial' }));
  addTile.addEventListener('click', () => ctx.addDial());
  if (page === pageCount - 1 && !focusMode) container.append(addTile);

  renderDots(container, pageCount, page, ctx);

  const pageSizeOf = (): number => Math.max(1, ctx.getDoc().settings.columns * ctx.getDoc().settings.rows);
  attachGridDrag(container, {
    page: () => pageState.get(container) ?? 0,
    pageCount: () => {
      const current = ctx.getDoc();
      const extra = current.settings.focusMode ? 0 : 1;
      const total = current.dials.filter((d) => d.folderId === null).length + current.folders.length + extra;
      return Math.max(1, Math.ceil(total / pageSizeOf()));
    },
    switchPage: (target) => {
      pageState.set(container, target);
      renderGrid(container, ctx);
    },
    rerender: () => renderGrid(container, ctx),
    intoFolder: (dialId, folderId) => {
      void ctx.mutate((d) => moveDial(d, dialId, folderId, null), 'Moved into folder').catch(() => undefined);
    },
    commit: (move) => {
      const current = ctx.getDoc();
      const size = pageSizeOf();
      const root = current.dials.filter((d) => d.folderId === null).sort((a, b) => a.position - b.position);
      const folderList = [...current.folders].sort((a, b) => a.position - b.position);
      const items: Array<{ kind: 'dial' | 'folder'; id: string }> = [
        ...root.map((d) => ({ kind: 'dial' as const, id: d.id })),
        ...folderList.map((f) => ({ kind: 'folder' as const, id: f.id })),
      ];
      const targetIndex = dropTargetIndex(items, move.kind, move.id, move.slot, move.page, size);
      void ctx.mutate((d) => {
        if (move.kind === 'dial') reorderRootDial(d, move.id, Math.min(targetIndex, root.length - 1));
        else reorderFolder(d, move.id, Math.min(targetIndex, folderList.length - 1));
      }, move.kind === 'dial' ? 'Dials reordered' : 'Folders reordered').catch(() => undefined);
    },
  });

  attachGridContextMenu(container, ctx);
  scheduleFolderPreviewHydration(container);
}

// The context menu listener is attached once per container; each render only
// updates which context that single listener reads from.
const ctxMenuContainers = new WeakSet<HTMLElement>();
const ctxMenuContext = new WeakMap<HTMLElement, GridContext>();
function attachGridContextMenu(container: HTMLElement, initial: GridContext): void {
  ctxMenuContext.set(container, initial);
  if (ctxMenuContainers.has(container)) return;
  ctxMenuContainers.add(container);
  container.addEventListener('contextmenu', (e) => {
    const ctx = ctxMenuContext.get(container);
    if (!ctx) return;
    const dialEl = (e.target as HTMLElement).closest<HTMLElement>('[data-dial-id]');
    const folderEl = (e.target as HTMLElement).closest<HTMLElement>('[data-folder-id]');
    // A keyboard-opened menu reports (0, 0); anchor it under the focused tile.
    const fromKeyboard = e.clientX === 0 && e.clientY === 0;
    const pointFor = (host: HTMLElement | null): [number, number] => {
      if (!fromKeyboard) return [e.clientX, e.clientY];
      const rect = host?.getBoundingClientRect() ?? container.getBoundingClientRect();
      return [rect.left + 8, rect.bottom];
    };
    if (folderEl?.dataset.folderId) {
      e.preventDefault();
      const folder = ctx.getDoc().folders.find((f) => f.id === folderEl.dataset.folderId);
      if (!folder) return;
      contextMenu(...pointFor(folderEl), [
        { label: 'Open folder', onClick: () => ctx.openFolder(folder) },
        {
          label: 'Export folder',
          onClick: () => {
            void import('../data/collections').then(({ collectionSlug, exportCollection }) => {
              const members = ctx.getDoc().dials.filter((d) => d.folderId === folder.id).sort((a, b) => a.position - b.position);
              downloadText(`free-new-tab-collection-${collectionSlug(folder.title)}.json`, exportCollection(folder.title, members));
            });
          },
        },
        {
          label: 'Rename folder',
          onClick: () =>
            openDialog({
              title: 'Rename folder',
              body: el('div', { class: 'field' }, el('label', { for: 'folder-name', text: 'Name' }), el('input', { class: 'input', id: 'folder-name', value: folder.title })),
              actions: [
                { label: 'Cancel', kind: 'ghost', onClick: () => undefined },
                {
                  label: 'Save',
                  kind: 'primary',
                  onClick: async () => {
                    const value = (document.getElementById('folder-name') as HTMLInputElement).value.trim();
                    await ctx.mutate((d) => {
                      if (value) renameFolder(d, folder.id, value);
                    }, 'Folder renamed');
                  },
                },
              ],
            }),
        },
        {
          label: 'Delete folder',
          danger: true,
          onClick: () =>
            openDialog({
              title: `Delete “${folder.title}”?`,
              lede: 'Choose what happens to the dials inside.',
              actions: [
                { label: 'Cancel', kind: 'ghost', onClick: () => undefined },
                {
                  label: 'Move dials out',
                  onClick: () => {
                    const snap = captureFolderUndo(ctx.getDoc(), folder.id, true);
                    void ctx.mutate((d) => deleteFolder(d, folder.id, true)).then(() => {
                      if (snap) showUndoToast('Folder deleted, dials kept', () => ctx.mutate((d) => restoreFolderUndo(d, snap)));
                    }, () => undefined);
                  },
                },
                {
                  label: 'Delete dials too',
                  kind: 'danger',
                  onClick: () => {
                    const snap = captureFolderUndo(ctx.getDoc(), folder.id, false);
                    void ctx.mutate((d) => deleteFolder(d, folder.id, false)).then(() => {
                      if (snap) showUndoToast('Folder and dials deleted', () => ctx.mutate((d) => restoreFolderUndo(d, snap)));
                    }, () => undefined);
                  },
                },
              ],
            }),
        },
      ], `Actions for folder ${folder.title}`, folderEl);
      return;
    }
    if (dialEl?.dataset.dialId) {
      e.preventDefault();
      const dial = ctx.getDoc().dials.find((d) => d.id === dialEl.dataset.dialId);
      if (!dial) return;
      contextMenu(...pointFor(dialEl), [
        { label: 'Open in new tab', onClick: () => openUrl(dial.url) },
        { label: 'Edit dial', onClick: () => ctx.editDial(dial) },
        {
          label: 'Delete dial',
          danger: true,
          onClick: async () => {
            const ok = await confirmDialog(
              'Delete this dial?',
              `"${dial.title}" will be removed from your page. You can undo right after deleting.`,
              'Delete dial',
              true,
            );
            if (!ok) return;
            const snap = captureDialUndo(ctx.getDoc(), dial.id);
            await ctx.mutate((d) => deleteDial(d, dial.id));
            if (snap) showUndoToast('Dial deleted', () => ctx.mutate((d) => restoreDialUndo(d, snap)));
          },
        },
      ], `Actions for ${dial.title}`, dialEl);
      return;
    }
    e.preventDefault();
    contextMenu(...pointFor(null), [
      { label: 'Add dial', onClick: () => ctx.addDial() },
      { label: 'New folder', onClick: () => ctx.newFolder() },
    ], 'Grid actions');
  });
}
