import type { Doc, Settings } from '../types';
import { openTodoCount } from '../data/ops';
import { api, hasPermission, requestPermission, type PermName } from '../platform/index';
import { el, icon, isDialogOpen, toast } from './dom';

export interface PanelContext {
  getDoc: () => Doc;
  mutate: (fn: (doc: Doc) => void, message?: string) => Promise<void>;
  openWeather?: () => void;
}

type PanelKind = 'bookmarks' | 'history' | 'topsites' | 'apps' | 'todos' | 'notes' | 'weather';

export interface RailHandle {
  element: HTMLElement;
  refresh: () => void;
  applyMode: () => void;
  open: (kind: PanelKind) => void;
  close: () => void;
  dispose: () => void;
  current: () => PanelKind | null;
}

export const SIDEBAR_HIDE_DELAY = 500;

const PANEL_META: Record<PanelKind, { title: string; icon: string; perm?: PermName; reason?: string }> = {
  bookmarks: { title: 'Bookmarks', icon: 'bookmark', perm: 'bookmarks', reason: 'Show your browser bookmarks in this panel.' },
  history: { title: 'History', icon: 'history', perm: 'history', reason: 'Show your recent browsing history and let you remove entries.' },
  topsites: { title: 'Top sites', icon: 'compass', perm: 'topSites', reason: 'Show your browser top sites list in this panel.' },
  apps: { title: 'Apps & extensions', icon: 'apps', perm: 'management', reason: 'List installed apps and extensions so you can open or toggle them.' },
  todos: { title: 'To-dos', icon: 'todo' },
  notes: { title: 'Notes', icon: 'notes' },
  weather: { title: 'Weather', icon: 'weather' },
};

// The rail's Escape handler is bound once per document. A retried boot swaps
// the active handler instead of stacking another document listener.
let railDocBound: Document | null = null;
let railDocEscape: (() => void) | null = null;
let railDocPointerDown: ((target: Node | null) => void) | null = null;
function bindRailDoc(): void {
  if (railDocBound === document) return;
  railDocBound = document;
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') railDocEscape?.();
  });
  document.addEventListener('pointerdown', (e) => {
    railDocPointerDown?.(e.target instanceof Node ? e.target : null);
  });
}

export function createRail(ctx: PanelContext, panelHost: HTMLElement, settingsOpen: () => void): RailHandle {
  const rail = el('nav', { class: 'rail', 'aria-label': 'Quick panels' });
  const order: PanelKind[] = ['bookmarks', 'history', 'topsites', 'apps', 'todos', 'notes', 'weather'];
  let active: PanelKind | null = null;

  const summon = el('button', {
    class: 'rail-summon',
    type: 'button',
    'aria-label': 'Show panel rail',
    'aria-expanded': 'false',
    title: 'Show panels',
  }, icon('chevronLeft'));
  const hotzone = el('div', { class: 'rail-hotzone', 'aria-hidden': 'true' });

  let mode: Settings['sidebarMode'] = 'auto';
  let railed = false;
  let hovering = false;
  let hideTimer: ReturnType<typeof setTimeout> | null = null;

  const clearHide = () => {
    if (hideTimer !== null) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
  };
  const shown = () => mode === 'always' || (mode === 'auto' && railed);
  const setRaised = (next: boolean) => {
    railed = next;
    const visible = shown();
    rail.classList.toggle('open', visible);
    rail.setAttribute('aria-hidden', String(!visible));
    rail.toggleAttribute('inert', !visible);
    summon.classList.toggle('is-obscured', mode === 'auto' && visible);
    summon.setAttribute('aria-expanded', String(next));
    summon.setAttribute('aria-label', next ? 'Hide panel rail' : 'Show panel rail');
    summon.title = next ? 'Hide panels' : 'Show panels';
  };
  const scheduleHide = () => {
    if (mode !== 'auto') return;
    clearHide();
    hideTimer = setTimeout(() => {
      hideTimer = null;
      if (!rail.isConnected || mode !== 'auto' || active || hovering) return;
      if (rail.contains(document.activeElement)) return;
      setRaised(false);
    }, SIDEBAR_HIDE_DELAY);
  };
  const setMounted = (node: HTMLElement, present: boolean) => {
    if (present && !node.isConnected) panelHost.append(node);
    if (!present && node.isConnected) node.remove();
  };

  function applyMode() {
    const next = ctx.getDoc().settings.sidebarMode;
    const changed = next !== mode;
    mode = next;
    if (document.body) document.body.dataset.sidebar = mode;
    clearHide();
    if (changed) {
      railed = false;
      if (active) close();
    }
    // Mount summon before rail so Tab moves from the toggle directly into the rail.
    setMounted(summon, mode === 'auto');
    setMounted(hotzone, mode === 'auto');
    setMounted(rail, mode !== 'hidden');
    if (mode === 'always') {
      setRaised(true);
    } else {
      setRaised(railed);
    }
  }

  const panel = el('section', { class: 'panel', 'aria-label': 'Panel', 'aria-hidden': 'true', inert: true });
  const head = el('div', { class: 'panel-head' });
  const titleEl = el('h2', {});
  const closeBtn = el('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Close panel', onclick: () => close() }, icon('close'));
  head.append(el('div', {}, titleEl), closeBtn);
  const body = el('div', { class: 'panel-body' });
  panel.append(head, body);
  panelHost.append(panel);

  const buttons = new Map<PanelKind, HTMLElement>();
  let lastTrigger: HTMLElement | null = null;
  let lastTriggerKind: PanelKind | null = null;
  let panelRenderSeq = 0;
  let panelCleanup: (() => void) | null = null;
  const runPanelCleanup = () => {
    const fn = panelCleanup;
    panelCleanup = null;
    if (fn) {
      try { fn(); } catch { /* ignore */ }
    }
  };
  const renderRail = () => {
    rail.replaceChildren();
    for (const kind of order) {
      const meta = PANEL_META[kind];
      const btn = el('button', {
        class: 'rail-item',
        type: 'button',
        'aria-label': meta.title,
        'aria-current': String(active === kind),
        onclick: (e: Event) => {
          lastTrigger = e.currentTarget as HTMLElement;
          lastTriggerKind = kind;
          if (active === kind) close();
          else open(kind);
        },
      });
      btn.append(icon(meta.icon));
      if (kind === 'todos') {
        const count = openTodoCount(ctx.getDoc());
        if (count > 0) btn.append(el('span', { class: 'badge', 'aria-label': `${count} open`, text: String(count) }));
      }
      btn.append(el('span', { class: 'rail-tip', 'aria-hidden': 'true', text: meta.title }));
      rail.append(btn);
      buttons.set(kind, btn);
    }
    if (mode !== 'always') {
      rail.append(el('div', { class: 'rail-spacer' }));
      const settingsBtn = el('button', {
        class: 'rail-item',
        type: 'button',
        'aria-label': 'Settings',
        onclick: () => settingsOpen(),
      }, icon('settings'), el('span', { class: 'rail-tip', 'aria-hidden': 'true', text: 'Settings' }));
      rail.append(settingsBtn);
    }
  };

  function close() {
    runPanelCleanup();
    const hadFocus = panel.contains(document.activeElement);
    const prevKind = active ?? lastTriggerKind;
    active = null;
    panelRenderSeq += 1;
    panel.classList.remove('open');
    panel.setAttribute('aria-hidden', 'true');
    panel.toggleAttribute('inert', true);
    renderRail();
    if (hadFocus) {
      if (mode === 'auto' && !hovering && summon.isConnected) {
        summon.focus({ preventScroll: true });
      } else {
        const target = (prevKind ? buttons.get(prevKind) : null) ?? (lastTrigger?.isConnected ? lastTrigger : null);
        if (target?.isConnected && !rail.hasAttribute('inert')) target.focus();
        else if (summon.isConnected) summon.focus();
      }
    }
    if (!rail.isConnected || mode !== 'auto') clearHide();
    else if (!hovering) scheduleHide();
  }

  function open(kind: PanelKind) {
    if (mode === 'hidden') return;
    if (mode === 'auto') setRaised(true);
    active = kind;
    lastTriggerKind = kind;
    panel.classList.add('open');
    panel.setAttribute('aria-hidden', 'false');
    panel.toggleAttribute('inert', false);
    void renderPanel(kind);
    renderRail();
    buttons.get(kind)?.setAttribute('aria-current', 'true');
    closeBtn.focus();
  }

  async function gate(perm: PermName, reason: string, seq: number): Promise<boolean> {
    if (!api?.permissions) {
      if (seq === panelRenderSeq) {
        body.replaceChildren(el('p', { class: 'panel-empty', text: 'This browser does not expose a permissions API, so this panel cannot be opened here.' }));
      }
      return false;
    }
    if (await hasPermission(perm)) return true;
    if (seq !== panelRenderSeq) return false;
    const panelKind = (Object.keys(PANEL_META) as Array<keyof typeof PANEL_META>).find(
      (k) => PANEL_META[k].perm === perm,
    );
    return new Promise((resolve) => {
      const allowed = el('button', { class: 'btn btn-primary', type: 'button', text: 'Allow access' });
      const note = el('p', { text: 'Permission is requested only when you open this panel, and only for the browser data described here.' });
      const gateEl = el('div', { class: 'permission-gate' }, el('p', { text: reason }), note, allowed);
      body.replaceChildren(gateEl);
      titleEl.textContent = panelKind ? PANEL_META[panelKind].title : 'Permission needed';
      allowed.addEventListener('click', () => {
        // Call requestPermission synchronously inside the click handler to keep Firefox's user gesture alive.
        const req = requestPermission(perm);
        void req.then((granted) => {
          if (seq !== panelRenderSeq || active !== panelKind) {
            resolve(false);
            return;
          }
          if (granted && panelKind) {
            active = panelKind;
            void renderPanel(panelKind);
          } else {
            note.textContent = 'Access was declined. Nothing was read. You can try again below, or allow it later from the extension details page.';
            allowed.textContent = 'Try again';
            toast('Permission declined');
          }
          resolve(granted);
        });
      });
    });
  }

  async function renderPanel(kind: PanelKind) {
    runPanelCleanup();
    const seq = ++panelRenderSeq;
    const meta = PANEL_META[kind];
    titleEl.textContent = meta.title;
    body.replaceChildren(el('p', { class: 'panel-empty', text: 'Loading...' }));
    if (meta.perm) {
      const granted = await hasPermission(meta.perm);
      if (seq !== panelRenderSeq || active !== kind) return;
      if (!granted) {
        await gate(meta.perm, meta.reason ?? 'This panel needs permission.', seq);
        return;
      }
    }
    if (seq !== panelRenderSeq || active !== kind) return;
    const rCtx = {
      getDoc: ctx.getDoc,
      mutate: ctx.mutate,
      body,
      rerender: () => {
        if (active === kind) void renderPanel(kind);
      },
      isActive: () => seq === panelRenderSeq && active === kind,
      onCleanup: (fn: () => void) => {
        if (seq !== panelRenderSeq || active !== kind) {
          try { fn(); } catch { /* ignore */ }
          return;
        }
        const prev = panelCleanup;
        panelCleanup = () => {
          prev?.();
          fn();
        };
      },
    };
    try {
      // Lazy-load each panel module only when the user opens that panel.
      if (kind === 'bookmarks') {
        const { renderBookmarksPanel } = await import('./panels/bookmarks');
        if (seq !== panelRenderSeq || active !== kind) return;
        await renderBookmarksPanel(rCtx);
      } else if (kind === 'history') {
        const { renderHistoryPanel } = await import('./panels/history');
        if (seq !== panelRenderSeq || active !== kind) return;
        await renderHistoryPanel(rCtx);
      } else if (kind === 'topsites') {
        const { renderTopSitesPanel } = await import('./panels/topsites');
        if (seq !== panelRenderSeq || active !== kind) return;
        await renderTopSitesPanel(rCtx);
      } else if (kind === 'apps') {
        const { renderAppsPanel } = await import('./panels/apps');
        if (seq !== panelRenderSeq || active !== kind) return;
        await renderAppsPanel(rCtx);
      } else if (kind === 'todos') {
        const { renderTodosPanel } = await import('./panels/todos');
        if (seq !== panelRenderSeq || active !== kind) return;
        renderTodosPanel(rCtx);
      } else if (kind === 'notes') {
        const { renderNotesPanel } = await import('./panels/notes');
        if (seq !== panelRenderSeq || active !== kind) return;
        renderNotesPanel(rCtx);
      } else if (kind === 'weather') {
        const { renderWeatherPanel } = await import('./weather');
        if (seq !== panelRenderSeq || active !== kind) return;
        renderWeatherPanel(rCtx);
      }
    } catch (err) {
      if (seq !== panelRenderSeq || active !== kind) return;
      body.replaceChildren(
        el('div', { class: 'permission-gate', role: 'alert' },
          el('p', { text: `Could not load this panel: ${(err as Error).message}` }),
          el('button', { class: 'btn', type: 'button', text: 'Try again', onclick: () => void renderPanel(kind) })),
      );
    }
  }

  rail.addEventListener('pointerenter', () => {
    hovering = true;
    clearHide();
    if (mode === 'auto') setRaised(true);
  });
  rail.addEventListener('pointerleave', () => {
    hovering = false;
    if (!active) scheduleHide();
  });
  rail.addEventListener('focusin', () => {
    clearHide();
    if (mode === 'auto') setRaised(true);
  });
  rail.addEventListener('focusout', (event) => {
    const next = (event as FocusEvent).relatedTarget as Node | null;
    if (next && rail.contains(next)) return;
    if (!active) scheduleHide();
  });
  hotzone.addEventListener('pointerenter', () => {
    if (mode !== 'auto') return;
    clearHide();
    setRaised(true);
  });
  summon.addEventListener('click', () => {
    if (mode !== 'auto') return;
    clearHide();
    setRaised(!railed);
  });

  railDocEscape = () => {
    // A dialog or popup menu above the rail owns Escape until it is closed: one
    // press must not close the menu/dialog and the panel together.
    if (isDialogOpen() || document.querySelector('.folder-panel, .ctx-menu, .engine-menu:not([hidden])')) return;
    if (active) close();
    else if (mode === 'auto' && railed) {
      setRaised(false);
      summon.focus({ preventScroll: true });
    }
  };
  railDocPointerDown = (target) => {
    if (mode !== 'auto' || !railed || active) return;
    if (target && (rail.contains(target) || panel.contains(target) || summon.contains(target))) return;
    clearHide();
    setRaised(false);
  };
  bindRailDoc();

  const refresh = () => {
    renderRail();
    if (active === 'todos' || active === 'notes') {
      if (active === 'notes' && (panel.querySelector('.note-inline') || body.dataset.notesOpening === '1')) return;
      const focused = document.activeElement;
      const interactingInsidePanel = focused instanceof HTMLElement
        && panel.contains(focused)
        && (focused.tagName === 'INPUT' || focused.tagName === 'TEXTAREA' || focused.tagName === 'SELECT');
      if (interactingInsidePanel) return;
      const focusKey = focused instanceof HTMLElement && panel.contains(focused) ? focused.getAttribute('data-focus-key') : null;
      const focusAria = focused instanceof HTMLElement && panel.contains(focused) ? focused.getAttribute('aria-label') : null;
      const focusText = focused instanceof HTMLElement && panel.contains(focused) && focused.tagName === 'BUTTON' ? focused.textContent : null;
      void renderPanel(active).then(() => {
        if (!focusKey && !focusAria && !focusText) return;
        const restore = focusKey
          ? [...panel.querySelectorAll<HTMLElement>('[data-focus-key]')].find((node) => node.getAttribute('data-focus-key') === focusKey)
          : focusAria
            ? [...panel.querySelectorAll<HTMLElement>('[aria-label]')].find((node) => node.getAttribute('aria-label') === focusAria)
            : [...panel.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === focusText);
        restore?.focus({ preventScroll: true });
      });
    }
  };

  function dispose() {
    clearHide();
    runPanelCleanup();
    active = null;
    panelRenderSeq += 1;
    panel.classList.remove('open');
    panel.setAttribute('aria-hidden', 'true');
    panel.toggleAttribute('inert', true);
    railDocEscape = null;
    railDocPointerDown = null;
  }

  applyMode();
  renderRail();

  return {
    element: rail,
    refresh,
    applyMode,
    open,
    close,
    dispose,
    current: () => active,
  };
}
