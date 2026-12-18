import { clampSlotForKind, insertionIndex, type CellRect } from './reorder';

export type DragKind = 'dial' | 'folder';

export interface DragCommit {
  kind: DragKind;
  id: string;
  /** Insertion slot among the cells rendered on `page` (the dragged item excluded). */
  slot: number;
  page: number;
}

export interface DragHooks {
  page: () => number;
  pageCount: () => number;
  /** Switch page and re-render; the dragged element lives in <body> and survives. */
  switchPage: (page: number) => void;
  rerender: () => void;
  commit: (move: DragCommit) => void;
  intoFolder: (dialId: string, folderId: string) => void;
}

interface CachedCell {
  el: HTMLElement;
  kind: DragKind;
  id: string;
  rect: CellRect;
}

interface Session {
  pointerId: number;
  startX: number;
  startY: number;
  lastX: number;
  lastY: number;
  kind: DragKind;
  id: string;
  node: HTMLElement;
  container: HTMLElement;
  hooks: DragHooks;
  started: boolean;
  offsetX: number;
  offsetY: number;
  width: number;
  height: number;
  cells: CachedCell[];
  slot: number;
  placeholder: HTMLElement | null;
  folderCandidate: string | null;
  folderTarget: string | null;
  folderTimer: number | null;
  pageTimer: number | null;
  pageTarget: number | null;
  raf: number;
}

const attached = new WeakSet<HTMLElement>();
const MOVE_THRESHOLD = 5;
const FOLDER_DWELL = 600;
const PAGE_DWELL = 500;
const EDGE = 28;

let session: Session | null = null;
let suppressClick: { id: string; until: number } | null = null;

function suppressClickFor(s: Session): void {
  suppressClick = { id: s.id, until: Date.now() + 350 };
}

function swallowClick(e: Event): void {
  e.preventDefault();
  e.stopPropagation();
}

function prefersReducedMotion(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function rectOf(el: HTMLElement): CellRect {
  const r = el.getBoundingClientRect();
  return { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
}

function collectCells(container: HTMLElement, exclude: HTMLElement): CachedCell[] {
  const cells: CachedCell[] = [];
  for (const el of Array.from(container.querySelectorAll<HTMLElement>('.dial'))) {
    if (el === exclude || el.classList.contains('dial-add')) continue;
    const id = el.dataset.dialId ?? el.dataset.folderId;
    if (!id) continue;
    cells.push({ el, id, kind: el.dataset.dialId ? 'dial' : 'folder', rect: rectOf(el) });
  }
  return cells;
}

function addTile(container: HTMLElement): HTMLElement | null {
  return container.querySelector<HTMLElement>('.dial-add');
}

function makePlaceholder(width: number, height: number): HTMLElement {
  const ph = document.createElement('div');
  ph.className = 'dial-placeholder';
  ph.setAttribute('aria-hidden', 'true');
  ph.style.width = `${width}px`;
  ph.style.height = `${height}px`;
  return ph;
}

function setNodeFixed(s: Session): void {
  const node = s.node;
  node.classList.add('dial-dragging');
  node.style.position = 'fixed';
  node.style.left = '0';
  node.style.top = '0';
  node.style.width = `${s.width}px`;
  node.style.height = `${s.height}px`;
  node.style.margin = '0';
  node.style.zIndex = '80';
  node.style.pointerEvents = 'none';
  node.style.transition = 'none';
  node.style.transform = `translate3d(${s.lastX - s.offsetX}px, ${s.lastY - s.offsetY}px, 0) scale(1.05)`;
}

function beginDrag(s: Session): void {
  if (s.started) return;
  const rect = s.node.getBoundingClientRect();
  s.offsetX = s.startX - rect.left;
  s.offsetY = s.startY - rect.top;
  s.width = rect.width || 88;
  s.height = rect.height || 88;
  s.cells = collectCells(s.container, s.node);
  s.slot = clampSlotForKind(s.cells, insertionIndex(s.cells.map((c) => c.rect), s.startX, s.startY), s.kind);
  s.placeholder = makePlaceholder(s.width, s.height);
  s.node.parentElement?.insertBefore(s.placeholder, s.node);
  s.node.addEventListener('click', swallowClick, true);
  document.body.append(s.node);
  setNodeFixed(s);
  document.body.classList.add('is-reordering');
  s.started = true;
}

function paint(s: Session): void {
  s.raf = 0;
  if (!s.node.isConnected) return;
  s.node.style.transform = `translate3d(${s.lastX - s.offsetX}px, ${s.lastY - s.offsetY}px, 0) scale(1.05)`;
}

function movePlaceholder(s: Session, slot: number): void {
  const ph = s.placeholder;
  if (!ph) return;
  const others = s.cells;
  const index = Math.max(0, Math.min(slot, others.length));
  const animate = !prefersReducedMotion();
  const first = animate ? others.map((c) => ({ el: c.el, rect: c.el.getBoundingClientRect() })) : null;
  const before = others[index]?.el ?? addTile(s.container);
  s.container.insertBefore(ph, before);
  if (!first) return;
  for (const item of first) {
    const now = item.el.getBoundingClientRect();
    const dx = item.rect.left - now.left;
    const dy = item.rect.top - now.top;
    if (!dx && !dy) continue;
    item.el.style.transition = 'none';
    item.el.style.transform = `translate(${dx}px, ${dy}px)`;
    void item.el.offsetWidth;
    item.el.style.transition = 'transform 150ms var(--ease)';
    item.el.style.transform = '';
  }
}

function clearFolderTarget(s: Session): void {
  if (s.folderTimer !== null) {
    window.clearTimeout(s.folderTimer);
    s.folderTimer = null;
  }
  s.folderCandidate = null;
  if (s.folderTarget) {
    s.cells.find((c) => c.id === s.folderTarget)?.el.classList.remove('drop-target');
    s.folderTarget = null;
  }
}

function updateFolderTarget(s: Session, x: number, y: number): void {
  if (s.kind !== 'dial') return;
  const hit = s.cells.find((c) => c.kind === 'folder' && x >= c.rect.left && x <= c.rect.right && y >= c.rect.top && y <= c.rect.bottom);
  if (!hit) {
    clearFolderTarget(s);
    return;
  }
  if (s.folderCandidate === hit.id) return;
  clearFolderTarget(s);
  s.folderCandidate = hit.id;
  s.folderTimer = window.setTimeout(() => {
    if (!session || session !== s) return;
    s.folderTimer = null;
    s.folderTarget = hit.id;
    hit.el.classList.add('drop-target');
  }, FOLDER_DWELL);
}

function requestPage(s: Session, target: number): void {
  if (target === s.pageTarget) return;
  if (s.pageTimer !== null) window.clearTimeout(s.pageTimer);
  s.pageTarget = target;
  if (target < 0 || target >= s.hooks.pageCount() || target === s.hooks.page()) return;
  s.pageTimer = window.setTimeout(() => {
    s.pageTimer = null;
    if (!session || session !== s) return;
    s.hooks.switchPage(target);
    afterPageSwitch(s);
  }, PAGE_DWELL);
}

function afterPageSwitch(s: Session): void {
  const duplicate = Array.from(s.container.querySelectorAll<HTMLElement>('.dial')).find(
    (el) => (el.dataset.dialId ?? el.dataset.folderId) === s.id,
  );
  duplicate?.remove();
  s.cells = collectCells(s.container, s.node);
  s.slot = clampSlotForKind(s.cells, insertionIndex(s.cells.map((c) => c.rect), s.lastX, s.lastY), s.kind);
  s.placeholder = makePlaceholder(s.width, s.height);
  const before = s.cells[Math.min(s.slot, s.cells.length)]?.el ?? addTile(s.container);
  s.container.insertBefore(s.placeholder, before);
  clearFolderTarget(s);
}

function updateSlot(s: Session): void {
  const slot = clampSlotForKind(s.cells, insertionIndex(s.cells.map((c) => c.rect), s.lastX, s.lastY), s.kind);
  if (slot !== s.slot) {
    s.slot = slot;
    movePlaceholder(s, slot);
  }
  updateFolderTarget(s, s.lastX, s.lastY);
}

function checkPageIntent(s: Session, x: number, y: number): void {
  let dot: HTMLElement | null = null;
  try {
    dot = typeof document.elementFromPoint === 'function' ? (document.elementFromPoint(x, y)?.closest<HTMLElement>('.page-dot') ?? null) : null;
  } catch {
    dot = null;
  }
  if (dot?.dataset.page !== undefined) {
    requestPage(s, Number(dot.dataset.page));
    return;
  }
  if (x <= EDGE) requestPage(s, s.hooks.page() - 1);
  else if (x >= window.innerWidth - EDGE) requestPage(s, s.hooks.page() + 1);
  else {
    if (s.pageTimer !== null) {
      window.clearTimeout(s.pageTimer);
      s.pageTimer = null;
    }
    s.pageTarget = null;
  }
}

function detachListeners(): void {
  window.removeEventListener('pointermove', onMove);
  window.removeEventListener('pointerup', onUp);
  window.removeEventListener('pointercancel', onCancel);
  window.removeEventListener('pointerout', onPointerOut);
  window.removeEventListener('blur', onCancel);
  document.removeEventListener('keydown', onKey);
}

function clearTransient(s: Session): void {
  clearFolderTarget(s);
  if (s.pageTimer !== null) window.clearTimeout(s.pageTimer);
  s.pageTimer = null;
  if (s.raf) cancelAnimationFrame(s.raf);
  s.raf = 0;
  s.placeholder?.remove();
  s.placeholder = null;
  document.body.classList.remove('is-reordering');
}

function resetNode(node: HTMLElement): void {
  node.remove();
}

function commitDrag(s: Session): void {
  const move: DragCommit = { kind: s.kind, id: s.id, slot: s.slot, page: s.hooks.page() };
  const folderId = s.folderTarget;
  const node = s.node;
  const hooks = s.hooks;
  detachListeners();
  clearTransient(s);
  resetNode(node);
  session = null;
  if (folderId && s.kind === 'dial') hooks.intoFolder(s.id, folderId);
  else hooks.commit(move);
}

function cancelDrag(): void {
  const s = session;
  if (!s) return;
  detachListeners();
  session = null;
  if (!s.started) {
    s.node.classList.remove('dial-dragging');
    return;
  }
  const ph = s.placeholder;
  const destLeft = ph ? ph.getBoundingClientRect().left : s.startX - s.offsetX;
  const destTop = ph ? ph.getBoundingClientRect().top : s.startY - s.offsetY;
  clearTransient(s);
  suppressClickFor(s);
  const node = s.node;
  if (prefersReducedMotion()) {
    resetNode(node);
    s.hooks.rerender();
    return;
  }
  node.style.transition = 'transform 180ms var(--ease)';
  node.style.transform = `translate3d(${destLeft}px, ${destTop}px, 0) scale(1)`;
  window.setTimeout(() => {
    resetNode(node);
    s.hooks.rerender();
  }, 190);
}

function onMove(e: PointerEvent): void {
  const s = session;
  if (!s) return;
  if (e.pointerId !== undefined && s.pointerId !== undefined && e.pointerId !== s.pointerId) return;
  s.lastX = e.clientX;
  s.lastY = e.clientY;
  if (!s.started) {
    if (Math.hypot(s.lastX - s.startX, s.lastY - s.startY) < MOVE_THRESHOLD) return;
    beginDrag(s);
    updateSlot(s);
    checkPageIntent(s, s.lastX, s.lastY);
    return;
  }
  if (!s.raf) s.raf = requestAnimationFrame(() => paint(s));
  updateSlot(s);
  checkPageIntent(s, s.lastX, s.lastY);
}

function onUp(e: PointerEvent): void {
  const s = session;
  if (!s) return;
  if (e.pointerId !== undefined && e.pointerId !== s.pointerId) return;
  if (!s.started) {
    detachListeners();
    session = null;
    return;
  }
  s.lastX = e.clientX;
  s.lastY = e.clientY;
  updateSlot(s);
  suppressClickFor(s);
  commitDrag(s);
}

function onCancel(): void {
  cancelDrag();
}

/** The pointer left the window entirely (outside the viewport), not just the grid. */
function onPointerOut(e: PointerEvent): void {
  if (!session || !session.started) return;
  if (e.relatedTarget) return;
  const outside = e.clientX < 0 || e.clientY < 0 || e.clientX > window.innerWidth || e.clientY > window.innerHeight;
  if (outside) cancelDrag();
}

function onKey(e: KeyboardEvent): void {
  if (e.key === 'Escape') {
    e.preventDefault();
    cancelDrag();
  }
}

export function attachGridDrag(container: HTMLElement, hooks: DragHooks): void {
  if (attached.has(container)) return;
  attached.add(container);
  container.addEventListener('pointerdown', (e) => {
    if (session) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const target = (e.target as HTMLElement | null)?.closest<HTMLElement>('.dial');
    if (!target || target.classList.contains('dial-add')) return;
    const id = target.dataset.dialId ?? target.dataset.folderId;
    if (!id) return;
    session = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      lastX: e.clientX,
      lastY: e.clientY,
      kind: target.dataset.dialId ? 'dial' : 'folder',
      id,
      node: target,
      container,
      hooks,
      started: false,
      offsetX: 0,
      offsetY: 0,
      width: 0,
      height: 0,
      cells: [],
      slot: 0,
      placeholder: null,
      folderCandidate: null,
      folderTarget: null,
      folderTimer: null,
      pageTimer: null,
      pageTarget: null,
      raf: 0,
    };
    try {
      target.setPointerCapture(e.pointerId);
    } catch {
      /* capture is an optimisation; window listeners carry the drag */
    }
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('pointerout', onPointerOut);
    window.addEventListener('blur', onCancel);
    document.addEventListener('keydown', onKey);
  });
  container.addEventListener(
    'click',
    (e) => {
      const sup = suppressClick;
      if (!sup || Date.now() >= sup.until) return;
      const target = e.target as HTMLElement | null;
      const cell = target && typeof target.closest === 'function' ? target.closest<HTMLElement>('.dial, .folder') : null;
      const id = cell?.dataset.dialId ?? cell?.dataset.folderId;
      if (id !== sup.id) return;
      e.preventDefault();
      e.stopPropagation();
    },
    true,
  );
}
