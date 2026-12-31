export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<Record<string, unknown>> = {},
  ...children: Array<Node | string | null | undefined>
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null) continue;
    if (key === 'class') node.className = String(value);
    else if (key === 'text') node.textContent = String(value);
    else if (key.startsWith('on') && typeof value === 'function') {
      node.addEventListener(key.slice(2).toLowerCase(), value as EventListener);
    } else if (key === 'dataset' && typeof value === 'object') {
      Object.assign(node.dataset, value);
    } else if (value === true) node.setAttribute(key, '');
    else if (value === false) continue;
    else node.setAttribute(key, String(value));
  }
  for (const child of children) {
    if (child === null || child === undefined) continue;
    node.append(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

const ICONS: Record<string, string> = {
  chevronLeft: '<path d="m14.5 6-6 6 6 6"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  settings: '<circle cx="12" cy="12" r="3.2"/><path d="M19.4 15a1.6 1.6 0 0 0 .32 1.77l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.6 1.6 0 0 0-1.77-.32 1.6 1.6 0 0 0-1 1.47V21a2 2 0 1 1-4 0v-.09a1.6 1.6 0 0 0-1.05-1.47 1.6 1.6 0 0 0-1.77.32l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.6 1.6 0 0 0 .32-1.77 1.6 1.6 0 0 0-1.47-1H3a2 2 0 1 1 0-4h.09A1.6 1.6 0 0 0 4.56 9a1.6 1.6 0 0 0-.32-1.77l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.6 1.6 0 0 0 9 4.72a1.6 1.6 0 0 0 1-1.47V3a2 2 0 1 1 4 0v.09a1.6 1.6 0 0 0 1 1.47 1.6 1.6 0 0 0 1.77-.32l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.6 1.6 0 0 0 19.28 9v.09a1.6 1.6 0 0 0 1.47 1H21a2 2 0 1 1 0 4h-.09a1.6 1.6 0 0 0-1.51 1Z"/>',
  bookmark: '<path d="M6 4.5A1.5 1.5 0 0 1 7.5 3h9A1.5 1.5 0 0 1 18 4.5V21l-6-3.8L6 21Z"/>',
  history: '<path d="M3.5 12a8.5 8.5 0 1 0 2.6-6.1"/><path d="M3 4.5V10h5.5"/><path d="M12 8v4.5l3 2"/>',
  compass: '<circle cx="12" cy="12" r="9"/><path d="m15.4 8.6-2 5.4-5.4 2 2-5.4Z"/>',
  apps: '<rect x="3.5" y="3.5" width="7" height="7" rx="1.6"/><rect x="13.5" y="3.5" width="7" height="7" rx="1.6"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.6"/><rect x="13.5" y="13.5" width="7" height="7" rx="1.6"/>',
  todo: '<rect x="3.5" y="4" width="17" height="16" rx="2.5"/><path d="m7.5 11.5 2.5 2.5 5-5"/>',
  notes: '<path d="M6 3.5h8l4 4V20a1.5 1.5 0 0 1-1.5 1.5h-10A1.5 1.5 0 0 1 5 20V5A1.5 1.5 0 0 1 6.5 3.5Z"/><path d="M14 3.5V8h4"/><path d="M8.5 13h7M8.5 16.5h4.5"/>',
  weather: '<circle cx="12" cy="12" r="4"/><path d="M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.2 5.2l1.4 1.4M17.4 17.4l1.4 1.4M18.8 5.2l-1.4 1.4M6.6 17.4l-1.4 1.4"/>',
  close: '<path d="M6 6l12 12M18 6 6 18"/>',
  trash: '<path d="M4 7h16M9 7V4.5h6V7M6.5 7l1 13h9l1-13"/>',
  folder: '<path d="M3.5 6.5A1.5 1.5 0 0 1 5 5h4l2 2.5h8A1.5 1.5 0 0 1 20.5 9v9A1.5 1.5 0 0 1 19 19.5H5A1.5 1.5 0 0 1 3.5 18Z"/>',
  grip: '<circle cx="9" cy="7" r="1.2"/><circle cx="15" cy="7" r="1.2"/><circle cx="9" cy="12" r="1.2"/><circle cx="15" cy="12" r="1.2"/><circle cx="9" cy="17" r="1.2"/><circle cx="15" cy="17" r="1.2"/>',
  focus: '<path d="M4 9V5a1 1 0 0 1 1-1h4M20 9V5a1 1 0 0 0-1-1h-4M4 15v4a1 1 0 0 0 1 1h4M20 15v4a1 1 0 0 1-1 1h-4"/><circle cx="12" cy="12" r="2.2"/>',
};

export function icon(name: keyof typeof ICONS | string, extraClass?: string): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.6');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  if (extraClass) svg.setAttribute('class', extraClass);
  svg.innerHTML = ICONS[name] ?? ICONS.compass;
  return svg;
}

let toastTimer: ReturnType<typeof setTimeout> | null = null;
let activeUndo: (() => void | Promise<void>) | null = null;

function ensureToastNode(): HTMLElement {
  let node = document.querySelector<HTMLElement>('.toast');
  if (!node) {
    node = el('div', { class: 'toast', role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true' });
    document.body.appendChild(node);
  }
  return node;
}

export function toast(message: string): void {
  const node = ensureToastNode();
  activeUndo = null;
  node.classList.remove('toast-undo');
  node.replaceChildren(document.createTextNode(message));
  node.classList.add('show');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    node.classList.remove('show');
    node.classList.remove('toast-undo');
    activeUndo = null;
  }, 2600);
  (toastTimer as unknown as { unref?: () => void }).unref?.();
}

/**
 * Shows a single toast with one keyboard-accessible Undo action. Replaces any
 * prior toast cleanly and clears the undo callback when the timer expires.
 */
export function showUndoToast(
  message: string,
  onUndo: () => void | Promise<void>,
  durationMs = 6000,
): { dismiss: () => void } {
  const node = ensureToastNode();
  if (toastTimer) clearTimeout(toastTimer);
  let consumed = false;
  activeUndo = onUndo;

  const btn = el('button', {
    class: 'btn toast-undo-btn',
    type: 'button',
    text: 'Undo',
  });

  const dismiss = () => {
    if (toastTimer) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }
    consumed = true;
    activeUndo = null;
    btn.disabled = true;
    node.classList.remove('show', 'toast-undo');
    node.replaceChildren();
  };

  btn.addEventListener('click', () => {
    if (consumed || activeUndo !== onUndo) return;
    consumed = true;
    btn.disabled = true;
    const action = activeUndo;
    activeUndo = null;
    if (toastTimer) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }
    node.classList.remove('show', 'toast-undo');
    void Promise.resolve(action?.()).catch(() => undefined);
  });

  node.classList.add('toast-undo', 'show');
  node.replaceChildren(el('span', { class: 'toast-msg', text: message }), btn);
  toastTimer = setTimeout(dismiss, durationMs);
  (toastTimer as unknown as { unref?: () => void }).unref?.();
  return { dismiss };
}

/** A persistent dialog for a failed storage write. */
export function showStorageError(err: unknown): void {
  if (document.querySelector('.dialog[aria-label="Could not save"]')) return;
  const message = err instanceof Error ? err.message : 'An unknown storage error occurred.';
  openDialog({
    title: 'Could not save',
    lede: `Your last change could not be stored: ${message} The page kept its previous state, so nothing was lost, but that change was not saved. Try again, or free up some storage.`,
    actions: [{ label: 'Dismiss', kind: 'ghost', onClick: () => undefined }],
  });
}

/** A persistent dialog for a save that conflicted with another tab. */
export function showConflictError(): void {
  if (document.querySelector('.dialog[aria-label="Your edit was not applied"]')) return;
  openDialog({
    title: 'Your edit was not applied',
    lede: 'This page was showing an older version of your data. It has been updated to match what is saved elsewhere, but your last change conflicted with it and was not applied. Please try it again.',
    actions: [{ label: 'Dismiss', kind: 'ghost', onClick: () => undefined }],
  });
}

function createFocusTrapHandler(container: HTMLElement): (e: KeyboardEvent) => void {
  const selector =
    'a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), summary, [tabindex]:not([tabindex="-1"])';
  const isVisibleFocusable = (n: HTMLElement): boolean => {
    if (n.closest('[hidden], [inert]')) return false;
    const closedDetails = n.closest('details:not([open])');
    if (closedDetails && container.contains(closedDetails) && !n.closest('summary')) {
      return false;
    }
    if (n.getAttribute('tabindex') === '-1') return false;
    if (n === document.activeElement) return true;
    if (typeof getComputedStyle === 'function') {
      let cur: HTMLElement | null = n;
      while (cur) {
        const style = getComputedStyle(cur);
        if (style.display === 'none' || style.visibility === 'hidden') return false;
        if (cur === container) break;
        cur = cur.parentElement;
      }
      return true;
    }
    return n.offsetParent !== null;
  };
  return (e: KeyboardEvent) => {
    if (e.key !== 'Tab') return;
    if (!container.isConnected) return;
    const scrim = container.closest('.scrim');
    if (scrim) {
      const stack = dialogStacks.get(document);
      if (stack && stack.length > 0 && stack[stack.length - 1].root !== scrim) return;
    }
    const nodes = Array.from(container.querySelectorAll<HTMLElement>(selector)).filter(isVisibleFocusable);
    if (nodes.length === 0) return;
    const first = nodes[0];
    const last = nodes[nodes.length - 1];
    const active = document.activeElement as HTMLElement | null;
    if (!active || !nodes.includes(active)) {
      e.preventDefault();
      (e.shiftKey ? last : first).focus();
      return;
    }
    if (e.shiftKey && active === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && active === last) {
      e.preventDefault();
      first.focus();
    }
  };
}

export function trapFocus(container: HTMLElement): () => void {
  const onKey = createFocusTrapHandler(container);
  document.addEventListener('keydown', onKey);
  return () => document.removeEventListener('keydown', onKey);
}

/**
 * Open dialogs, innermost last. Escape closes only the top one: with a dialog
 * opened from a dialog (a confirm over the settings), one key press must not
 * tear down the whole stack.
 */
const dialogStacks = new WeakMap<Document, Array<{ close: () => void; root: HTMLElement }>>();
const popoverClosers = new Set<() => void>();

export function registerPopoverCloser(fn: () => void): () => void {
  popoverClosers.add(fn);
  return () => { popoverClosers.delete(fn); };
}

function closeRegisteredPopovers(): void {
  for (const fn of [...popoverClosers]) {
    try { fn(); } catch { /* ignore */ }
  }
}

/** One stack per document: two pages in one process never share a dialog stack. */
function dialogStack(): Array<{ close: () => void; root: HTMLElement }> {
  let stack = dialogStacks.get(document);
  if (!stack) {
    stack = [];
    dialogStacks.set(document, stack);
  }
  for (let i = stack.length - 1; i >= 0; i -= 1) {
    if (!stack[i].root.isConnected) {
      const [stale] = stack.splice(i, 1);
      stale.close();
    }
  }
  return stack;
}

export function closeAllDialogs(): void {
  closeRegisteredPopovers();
  const stack = dialogStacks.get(document);
  if (!stack) return;
  while (stack.length > 0) {
    stack[stack.length - 1].close();
  }
}

export interface DialogOptions {
  title: string;
  lede?: string;
  body?: HTMLElement;
  wide?: boolean;
  actions?: Array<{ label: string; kind?: 'primary' | 'danger' | 'ghost'; onClick: () => void | boolean | Promise<void | boolean> }>;
  onClose?: () => void;
}

/** True while any modal dialog is open: layers under a dialog must ignore Escape. */
export function isDialogOpen(): boolean {
  return dialogStack().length > 0;
}

/** True while the folder overlay is open: page shortcuts wait until it closes. */
export function isOverlayOpen(): boolean {
  return document.querySelector('.folder-panel') !== null;
}

export function plural(n: number, singular: string, pluralWord = `${singular}s`): string {
  return `${n} ${n === 1 ? singular : pluralWord}`;
}

export function openDialog(opts: DialogOptions): { close: () => void; root: HTMLElement } {
  const previous = document.activeElement as HTMLElement | null;
  const scrim = el('div', { class: 'scrim', role: 'presentation' });
  const dialog = el('div', {
    class: `dialog${opts.wide ? ' wide' : ''}`,
    role: 'dialog',
    'aria-modal': 'true',
    'aria-label': opts.title,
  });

  let closed = false;
  let onKey: (e: KeyboardEvent) => void = () => undefined;

  const entry = { close: () => undefined as void, root: scrim };
  /** The single teardown every close path runs: listener, focus, onClose once. */
  const close = () => {
    if (closed) return;
    closed = true;
    closeRegisteredPopovers();
    const stack = dialogStacks.get(document);
    if (stack) {
      const stackIndex = stack.indexOf(entry);
      if (stackIndex >= 0) stack.splice(stackIndex, 1);
    }
    document.removeEventListener('keydown', onKey);
    scrim.remove();
    opts.onClose?.();
    previous?.focus();
  };
  entry.close = close;

  const headerCloseBtn = el('button', {
    class: 'icon-btn dialog-close',
    type: 'button',
    'aria-label': 'Close dialog',
    title: 'Close',
    onclick: close,
  }, icon('close'));
  const head = el('div', { class: 'dialog-head' }, el('h2', { text: opts.title }), headerCloseBtn);
  const bodyWrap = el('div', { class: 'dialog-body' });
  if (opts.lede) bodyWrap.append(el('p', { class: 'lede', text: opts.lede }));
  if (opts.body) bodyWrap.append(opts.body);
  dialog.append(head, bodyWrap);

  const onTab = createFocusTrapHandler(dialog);
  onKey = (e: KeyboardEvent) => {
    // Only the dialog on top answers: each open dialog has one listener, and
    // a lower one must survive Escape or Tab meant for the one above it.
    const stack = dialogStack();
    if (stack.length === 0 || stack[stack.length - 1] !== entry) return;
    if (e.key === 'Tab') {
      onTab(e);
      return;
    }
    if (e.key !== 'Escape') return;
    e.preventDefault();
    close();
  };

  const actions = el('div', { class: 'dialog-actions' });
  let primaryBtn: HTMLButtonElement | null = null;
  if (opts.actions?.length) {
    for (const action of opts.actions) {
      const btn = el('button', {
        class: `btn${action.kind === 'primary' ? ' btn-primary' : action.kind === 'danger' ? ' btn-danger' : ''}`,
        type: 'button',
        text: action.label,
        onclick: async () => {
          try {
            const result = await action.onClick();
            if (result !== false) close();
          } catch {
            // Keep the dialog open when an action rejects; caller reports the error.
          }
        },
      }) as HTMLButtonElement;
      if (action.kind === 'primary' && !primaryBtn) primaryBtn = btn;
      actions.append(btn);
    }
  } else {
    actions.append(el('button', { class: 'btn', type: 'button', text: 'Close', onclick: close }));
  }

  // Pressing Enter in a single-line input submits the primary dialog action.
  bodyWrap.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || !primaryBtn || primaryBtn.disabled) return;
    const t = e.target;
    if (!(t instanceof HTMLInputElement)) return;
    if (t.type === 'checkbox' || t.type === 'radio' || t.type === 'file' || t.type === 'range') return;
    if (t.closest('form')) return;
    e.preventDefault();
    primaryBtn.click();
  });

  dialog.append(actions);
  scrim.append(dialog);
  document.body.append(scrim);
  dialogStack().push(entry);
  document.addEventListener('keydown', onKey);
  scrim.addEventListener('click', (e) => {
    if (e.target === scrim) close();
  });
  const first =
    bodyWrap.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]') ??
    bodyWrap.querySelector<HTMLElement>('input:not([hidden]):not([disabled]):not([type="range"]), textarea:not([disabled]), select:not([disabled])') ??
    actions.querySelector<HTMLElement>('button.btn-primary:not([disabled]), button:not([disabled])') ??
    headerCloseBtn;
  first?.focus();
  return { close, root: dialog };
}

export function confirmDialog(title: string, message: string, confirmLabel = 'Confirm', danger = false): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (value: boolean) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const { close } = openDialog({
      title,
      lede: message,
      actions: [
        { label: 'Cancel', kind: 'ghost', onClick: () => done(false) },
        {
          label: confirmLabel,
          kind: danger ? 'danger' : 'primary',
          onClick: () => done(true),
        },
      ],
      onClose: () => done(false),
    });
    void close;
  });
}

export function formatRelative(ts: number): string {
  const diff = Date.now() - ts;
  const mins = Math.round(diff / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.round(hours / 24);
  return `${days} d ago`;
}

export function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}
