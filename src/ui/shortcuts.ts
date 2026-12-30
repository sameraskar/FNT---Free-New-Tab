export function shouldIgnorePageShortcut(
  target: EventTarget | null,
  dialogOpen: boolean,
  overlayOpen: boolean,
): boolean {
  if (dialogOpen || overlayOpen) return true;
  if (typeof document !== 'undefined') {
    if (document.querySelector('.ctx-menu, .engine-menu:not([hidden])')) return true;
  }
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (target.isContentEditable) return true;
  if (target.getAttribute('role') === 'textbox') return true;
  if (target.closest('.dialog, .folder-panel, .panel.open, .ctx-menu, .engine-menu')) return true;
  return false;
}

export function nextGridIndex(
  current: number,
  total: number,
  cols: number,
  key: 'ArrowLeft' | 'ArrowRight' | 'ArrowUp' | 'ArrowDown',
): number {
  if (total <= 0) return -1;
  const safeCols = Math.max(1, cols);
  if (current < 0 || current >= total) return 0;
  if (key === 'ArrowRight') return Math.min(total - 1, current + 1);
  if (key === 'ArrowLeft') return Math.max(0, current - 1);
  if (key === 'ArrowDown') return Math.min(total - 1, current + safeCols);
  if (key === 'ArrowUp') return Math.max(0, current - safeCols);
  return current;
}
