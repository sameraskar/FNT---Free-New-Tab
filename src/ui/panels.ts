import type { Doc, Note, Settings, Todo } from '../types';
import {
  addNote,
  addTodo,
  captureNoteUndo,
  captureTodoUndo,
  deleteNote,
  deleteTodo,
  openTodoCount,
  restoreNoteUndo,
  restoreTodoUndo,
} from '../data/ops';
import { api, faviconUrl, hasPermission, isFirefox, notifyBackground, openUrl, requestPermission, type PermName } from '../platform/index';
import { el, formatRelative, icon, isDialogOpen, openDialog, showUndoToast, toast } from './dom';

export interface PanelContext {
  getDoc: () => Doc;
  mutate: (fn: (doc: Doc) => void, message?: string) => Promise<void>;
  openWeather: () => void;
}

type PanelKind = 'bookmarks' | 'history' | 'topsites' | 'apps' | 'todos' | 'notes' | 'weather';

export interface RailHandle {
  element: HTMLElement;
  refresh: () => void;
  applyMode: () => void;
  open: (kind: PanelKind) => void;
  close: () => void;
  current: () => PanelKind | null;
}

export const SIDEBAR_HIDE_DELAY = 500;
export const SIDEBAR_HOT_ZONE = 14;

const PANEL_META: Record<Exclude<PanelKind, 'weather'>, { title: string; icon: string; perm?: PermName; reason?: string }> = {
  bookmarks: { title: 'Bookmarks', icon: 'bookmark', perm: 'bookmarks', reason: 'To show your browser bookmarks in this panel.' },
  history: { title: 'History', icon: 'history', perm: 'history', reason: 'To show your recent browsing and let you delete entries.' },
  topsites: { title: 'Top sites', icon: 'compass', perm: 'topSites', reason: 'To read the browser\'s own top sites list. It is read only when you open this panel, and nothing is stored.' },
  apps: { title: 'Apps & extensions', icon: 'apps', perm: 'management', reason: 'To list installed apps and extensions so you can open or disable them.' },
  todos: { title: 'To-dos', icon: 'todo' },
  notes: { title: 'Notes', icon: 'notes' },
};

// The rail's Escape handler is bound once per document. A retried boot swaps
// the active handler instead of stacking another document listener.
let railDocBound: Document | null = null;
let railDocEscape: (() => void) | null = null;
function bindRailDoc(): void {
  if (railDocBound === document) return;
  railDocBound = document;
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') railDocEscape?.();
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
    summon.setAttribute('aria-expanded', String(next));
    summon.setAttribute('aria-label', next ? 'Hide panel rail' : 'Show panel rail');
    summon.title = next ? 'Hide panels' : 'Show panels';
  };
  const scheduleHide = () => {
    if (mode !== 'auto') return;
    clearHide();
    hideTimer = setTimeout(() => {
      hideTimer = null;
      if (mode !== 'auto' || active || hovering) return;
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
    setMounted(rail, mode !== 'hidden');
    setMounted(hotzone, mode === 'auto');
    setMounted(summon, mode === 'auto');
    if (mode === 'always') {
      setRaised(true);
    } else {
      setRaised(railed);
    }
  }

  const panel = el('section', { class: 'panel', 'aria-label': 'Panel', 'aria-hidden': 'true' });
  const head = el('div', { class: 'panel-head' });
  const titleEl = el('h2', {});
  const closeBtn = el('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Close panel', onclick: () => close() }, icon('close'));
  head.append(el('div', {}, titleEl), closeBtn);
  const body = el('div', { class: 'panel-body' });
  panel.append(head, body);
  panelHost.append(panel);

  const buttons = new Map<PanelKind, HTMLElement>();
  let lastTrigger: HTMLElement | null = null;
  const renderRail = () => {
    rail.replaceChildren();
    for (const kind of order) {
      const meta = kind === 'weather' ? { title: 'Weather', icon: 'weather' } : PANEL_META[kind];
      const btn = el('button', {
        class: 'rail-item',
        type: 'button',
        'aria-label': meta.title,
        'aria-current': String(active === kind),
        onclick: (e: Event) => {
          lastTrigger = e.currentTarget as HTMLElement;
          if (active === kind) close();
          else open(kind);
        },
      });
      btn.append(icon(meta.icon));
      if (kind === 'todos') {
        const count = openTodoCount(ctx.getDoc());
        if (count > 0) btn.append(el('span', { class: 'badge', 'aria-label': `${count} open` , text: String(count) }));
      }
      btn.append(el('span', { class: 'rail-tip', 'aria-hidden': 'true', text: meta.title }));
      rail.append(btn);
      buttons.set(kind, btn);
    }
    rail.append(el('div', { class: 'rail-spacer' }));
    const settingsBtn = el('button', {
      class: 'rail-item',
      type: 'button',
      'aria-label': 'Settings',
      onclick: () => settingsOpen(),
    }, icon('settings'), el('span', { class: 'rail-tip', 'aria-hidden': 'true', text: 'Settings' }));
    rail.append(settingsBtn);
  };

  function close() {
    const hadFocus = panel.contains(document.activeElement);
    active = null;
    panel.classList.remove('open');
    panel.setAttribute('aria-hidden', 'true');
    renderRail();
    if (hadFocus && lastTrigger?.isConnected) lastTrigger.focus();
    if (!hovering) scheduleHide();
  }

  function open(kind: PanelKind) {
    if (mode === 'hidden') return;
    if (mode === 'auto') setRaised(true);
    if (kind === 'weather') {
      ctx.openWeather();
      return;
    }
    active = kind;
    panel.classList.add('open');
    panel.setAttribute('aria-hidden', 'false');
    void renderPanel(kind);
    renderRail();
    buttons.get(kind)?.setAttribute('aria-current', 'true');
    closeBtn.focus();
  }

  async function gate(perm: PermName, reason: string): Promise<boolean> {
    if (!api?.permissions) {
      body.replaceChildren(el('p', { class: 'panel-empty', text: 'This browser does not expose a permissions API, so this panel cannot be opened here.' }));
      return false;
    }
    if (await hasPermission(perm)) return true;
    const panelKind = (Object.keys(PANEL_META) as Array<keyof typeof PANEL_META>).find(
      (k) => PANEL_META[k].perm === perm,
    );
    return new Promise((resolve) => {
      const allowed = el('button', { class: 'btn btn-primary', type: 'button', text: 'Allow access' });
      const note = el('p', { text: 'Permission is requested only when you open this panel, and only for the browser data described here.' });
      const gateEl = el('div', { class: 'permission-gate' }, el('p', { text: reason }), note, allowed);
      body.replaceChildren(gateEl);
      titleEl.textContent = panelKind ? PANEL_META[panelKind].title : 'Permission needed';
      allowed.addEventListener('click', async () => {
        const granted = await requestPermission(perm);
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
  }

  async function renderPanel(kind: Exclude<PanelKind, 'weather'>) {
    const meta = PANEL_META[kind];
    titleEl.textContent = meta.title;
    body.replaceChildren(el('p', { class: 'panel-empty', text: 'Loading…' }));
    if (meta.perm) {
      const granted = await hasPermission(meta.perm);
      if (!granted) {
        await gate(meta.perm, meta.reason ?? 'This panel needs permission.');
        return;
      }
    }
    try {
      if (kind === 'bookmarks') await renderBookmarks();
      else if (kind === 'history') await renderHistory();
      else if (kind === 'topsites') await renderTopSites();
      else if (kind === 'apps') await renderApps();
      else if (kind === 'todos') renderTodos();
      else if (kind === 'notes') renderNotes();
    } catch (err) {
      body.replaceChildren(
        el('div', { class: 'permission-gate', role: 'alert' },
          el('p', { text: `Could not load this panel: ${(err as Error).message}` }),
          el('button', { class: 'btn', type: 'button', text: 'Try again', onclick: () => void renderPanel(kind) })),
      );
    }
  }

  function row(title: string, sub: string | null, onClick: () => void, iconSrc?: string | null, trailing?: HTMLElement): HTMLElement {
    const btn = el('button', { class: 'list-row', type: 'button', onclick: onClick });
    if (iconSrc) {
      const img = el('img', { class: 'row-icon', src: iconSrc, alt: '' });
      img.addEventListener('error', () => img.remove());
      btn.append(img);
    } else btn.append(el('span', { class: 'row-icon', style: 'background:rgba(255,255,255,.08);border-radius:50%' }));
    btn.append(el('span', { class: 'row-main' }, el('span', { class: 'row-title', text: title }), sub ? el('span', { class: 'row-sub', text: sub }) : null));
    if (trailing) btn.append(trailing);
    return btn;
  }

  async function renderBookmarks() {
    const tree = await api.bookmarks.getTree();
    const list = el('div', { class: 'list', role: 'tree', 'aria-label': 'Browser bookmarks' });
    const search = el('input', { class: 'input', type: 'search', placeholder: 'Filter bookmarks', 'aria-label': 'Filter bookmarks' });
    body.replaceChildren(search, list);
    const flatten = (nodes: any[]): Array<{ title: string; url: string }> => {
      const out: Array<{ title: string; url: string }> = [];
      for (const n of nodes) {
        if (n.url) out.push({ title: n.title || n.url, url: n.url });
        if (n.children) out.push(...flatten(n.children));
      }
      return out;
    };
    const all = flatten(tree);
    const bookmarkRow = (node: any): HTMLElement =>
      row(node.title || node.url, node.url.replace(/^https?:\/\//, ''), () => openUrl(node.url), faviconUrl(node.url, 32));
    const treeNodes = (nodes: any[], depth: number): HTMLElement[] => {
      const out: HTMLElement[] = [];
      for (const node of nodes) {
        if (node.url) {
          out.push(el('div', { style: `padding-left:${depth * 10}px`, role: 'treeitem' }, bookmarkRow(node)));
        } else if (node.children?.length) {
          const details = el('details', { class: 'bm-folder', open: depth < 1, role: 'group' });
          details.append(el('summary', { style: `padding-left:${depth * 10}px`, text: node.title || 'Bookmarks' }));
          const inner = el('div', {});
          inner.append(...treeNodes(node.children, depth + 1));
          details.append(inner);
          out.push(details);
        }
      }
      return out;
    };
    const draw = () => {
      const q = search.value.trim().toLowerCase();
      list.replaceChildren();
      if (q) {
        const hits = all.filter((b) => b.title.toLowerCase().includes(q) || b.url.toLowerCase().includes(q));
        if (hits.length === 0) list.append(el('p', { class: 'panel-empty', text: 'No bookmarks match.' }));
        for (const b of hits.slice(0, 300)) list.append(bookmarkRow(b));
        return;
      }
      const top = treeNodes(tree, 0);
      if (top.length === 0) list.append(el('p', { class: 'panel-empty', text: 'No bookmarks yet. Bookmarks you save in the browser appear here.' }));
      list.append(...top);
    };
    search.addEventListener('input', draw);
    draw();
  }

  async function renderHistory() {
    const items = await api.history.search({ text: '', maxResults: 200, startTime: Date.now() - 7 * 864e5 });
    const search = el('input', { class: 'input', type: 'search', placeholder: 'Search the last 7 days', 'aria-label': 'Search history' });
    const list = el('div', { class: 'list', role: 'list' });
    body.replaceChildren(search, list);
    const draw = (itemsToDraw: any[]) => {
      list.replaceChildren();
      if (itemsToDraw.length === 0) {
        list.append(el('p', { class: 'panel-empty', text: 'Nothing in the selected range.' }));
        return;
      }
      for (const item of itemsToDraw.slice(0, 200)) {
        const del = el('button', {
          class: 'mini-btn',
          type: 'button',
          'aria-label': `Delete ${item.title || item.url} from history`,
          onclick: async (e: Event) => {
            e.stopPropagation();
            await api.history.deleteUrl({ url: item.url });
            toast('Removed from history');
            void renderHistory();
          },
        });
        del.append(icon('trash'));
        list.append(row(item.title || item.url, formatRelative(item.lastVisitTime ?? Date.now()), () => openUrl(item.url), faviconUrl(item.url, 32), del));
      }
    };
    search.addEventListener('input', async () => {
      const found = await api.history.search({ text: search.value, maxResults: 200 });
      draw(found);
    });
    draw(items);
  }

  async function renderTopSites() {
    if (!api?.topSites?.get) {
      body.replaceChildren(el('p', { class: 'panel-empty', text: 'Top sites are not available in this browser.' }));
      return;
    }
    const sites = await api.topSites.get();
    const list = el('div', { class: 'list', role: 'list' });
    if (!sites.length) {
      body.replaceChildren(el('p', { class: 'panel-empty', text: 'The browser has not collected enough top sites yet. Browsing normally fills this list.' }));
      return;
    }
    for (const site of sites.slice(0, 30)) {
      list.append(row(site.title || site.url, site.url.replace(/^https?:\/\//, ''), () => openUrl(site.url), faviconUrl(site.url, 32)));
    }
    body.replaceChildren(el('p', { class: 'muted', style: 'font-size:12px;color:var(--faint);margin:0 0 10px', text: 'From the browser’s own top sites list. This page cannot edit it.' }), list);
  }

  async function renderApps() {
    const items = await api.management.getAll();
    const list = el('div', { class: 'list', role: 'list' });
    const shown = items.filter((a: any) => a.type === 'extension' || a.type === 'hosted_app' || a.type === 'packaged_app');
    for (const app of shown.sort((a: any, b: any) => a.name.localeCompare(b.name))) {
      const isSelf = app.id === api.runtime.id;
      const canToggle = !isSelf && !isFirefox() && api.management.setEnabled;
      const toggle = canToggle
        ? el('button', {
            class: 'mini-btn',
            type: 'button',
            'aria-label': `${app.enabled ? 'Disable' : 'Enable'} ${app.name}`,
            onclick: async (e: Event) => {
              e.stopPropagation();
              try {
                await api.management.setEnabled(app.id, !app.enabled);
                toast(`${app.name} ${app.enabled ? 'disabled' : 'enabled'}`);
                void renderApps();
              } catch {
                toast('The browser refused that change');
              }
            },
          }, icon(app.enabled ? 'check' : 'refresh'))
        : el('span', { class: 'row-sub', style: 'padding-right:6px', text: isSelf ? 'this page' : '' });
      list.append(row(app.name, `${app.type} · ${app.enabled ? 'enabled' : 'disabled'}`, () => {
        if (app.homepageUrl) openUrl(app.homepageUrl);
        else if (app.optionsUrl) openUrl(app.optionsUrl);
        else toast('This item has no launch page');
      }, app.icons?.[0]?.url ?? null, toggle));
    }
    const note = isFirefox()
      ? 'Firefox does not let an extension enable or disable other add-ons here, so only the list and open actions are available.'
      : 'Web extensions cannot enable or disable each other on this browser version in all cases; where the browser refuses, a message is shown.';
    body.replaceChildren(el('p', { class: 'muted', style: 'font-size:12px;color:var(--faint);margin:0 0 10px', text: note }), list);
  }

  function renderTodos() {
    const input = el('input', { class: 'input', type: 'text', placeholder: 'What needs doing?', 'aria-label': 'New to-do' });
    const addBtn = el('button', { class: 'btn btn-primary', type: 'button', text: 'Add' });
    const addForm = el('form', { class: 'todo-add' }, input, addBtn);
    const list = el('div', {});
    const footer = el('div', { style: 'display:flex;justify-content:space-between;align-items:center;margin-top:14px' });
    const bodyWrap = el('div', {}, addForm, list, footer);
    body.replaceChildren(bodyWrap);

    const commit = async (fn: (d: Doc) => void, msg?: string) => {
      await ctx.mutate(fn, msg);
      draw();
    };

    const draw = () => {
      const todos = [...ctx.getDoc().todos].sort((a, b) => a.position - b.position);
      list.replaceChildren();
      if (todos.length === 0) {
        list.append(el('p', { class: 'panel-empty', text: 'No to-dos yet. Add one above; the count shows on the rail badge.' }));
      }
      for (const todo of todos) list.append(todoRow(todo, commit));
      const open = openTodoCount(ctx.getDoc());
      footer.replaceChildren(
        el('span', { class: 'muted', style: 'font-size:12px;color:var(--faint)', text: `${open} open · ${todos.length - open} done` }),
        el('button', {
          class: 'btn',
          type: 'button',
          text: 'Clear completed',
          disabled: todos.every((t) => !t.done),
          onclick: () => void commit((d) => { d.todos = d.todos.filter((t) => !t.done); }, 'Completed to-dos cleared'),
        }),
      );
    };

    addForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!input.value.trim()) return;
      await commit((d) => { addTodo(d, input.value); });
      input.value = '';
      input.focus();
    });
    draw();
  }

  function todoRow(todo: Todo, commit: (fn: (d: Doc) => void, msg?: string) => Promise<void>): HTMLElement {
    const cb = el('input', { class: 'cbx', type: 'checkbox', 'aria-label': `Mark “${todo.text}” ${todo.done ? 'not done' : 'done'}` });
    cb.checked = todo.done;
    cb.addEventListener('change', () => void commit((d) => {
      const t = d.todos.find((x) => x.id === todo.id);
      if (t) {
        t.done = cb.checked;
        t.updatedAt = Date.now();
      }
    }));
    const text = el('input', { class: 'todo-text', type: 'text', value: todo.text, 'aria-label': 'To-do text' });
    const save = () => void commit((d) => {
      const t = d.todos.find((x) => x.id === todo.id);
      if (t) {
        t.text = text.value.trim() || t.text;
        t.updatedAt = Date.now();
      }
    });
    text.addEventListener('change', save);
    text.addEventListener('keydown', (e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); });
    const del = el('button', {
      class: 'mini-btn',
      type: 'button',
      'aria-label': `Delete “${todo.text}”`,
      onclick: () => {
        const snap = captureTodoUndo(ctx.getDoc(), todo.id);
        void commit((d) => { deleteTodo(d, todo.id); }).then(() => {
          if (snap) showUndoToast('To-do deleted', () => commit((d) => restoreTodoUndo(d, snap)));
        }, () => undefined);
      },
    }, icon('trash'));
    return el('div', { class: `todo-row${todo.done ? ' done' : ''}` }, cb, text, el('div', { class: 'todo-actions' }, del));
  }

  function renderNotes() {
    const doc = ctx.getDoc();
    const notes = [...doc.notes].sort((a, b) => b.updatedAt - a.updatedAt);
    const list = el('div', { class: 'list' });
    const newBtn = el('button', { class: 'btn btn-primary', type: 'button', text: 'New note' });
    newBtn.addEventListener('click', async () => {
      let created: Note | null = null;
      await ctx.mutate((d) => { created = addNote(d); });
      if (created) openNote((created as Note).id);
    });
    const toolbar = el('div', { style: 'display:flex;justify-content:space-between;align-items:center;margin-bottom:10px' }, el('span', { class: 'muted', style: 'font-size:12px;color:var(--faint)', text: `${notes.length} note${notes.length === 1 ? '' : 's'}` }), newBtn);
    body.replaceChildren(toolbar, list);
    if (notes.length === 0) {
      list.append(el('p', { class: 'panel-empty', text: 'No notes yet. Notes save automatically as you type.' }));
      return;
    }
    for (const note of notes) {
      list.append(row(note.title || 'Untitled note', `${formatRelative(note.updatedAt)} · ${note.body.slice(0, 60) || 'empty'}`, () => openNote(note.id)));
    }
  }

  function openNote(noteId: string) {
    const note = ctx.getDoc().notes.find((n) => n.id === noteId);
    if (!note) return;
    const title = el('input', { class: 'input', value: note.title, 'aria-label': 'Note title' });
    const area = el('textarea', { class: 'textarea', 'aria-label': 'Note body', placeholder: 'Write something. Changes save automatically.' });
    area.value = note.body;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let savedLabel = el('span', { class: 'row-sub', text: 'Saved' });
    const flush = async () => {
      if (timer) { clearTimeout(timer); timer = null; }
      await ctx.mutate((d) => {
        const n = d.notes.find((x) => x.id === note.id);
        if (n) {
          n.title = title.value.trim() || 'Untitled note';
          n.body = area.value;
          n.updatedAt = Date.now();
        }
      });
      savedLabel.textContent = 'Saved just now';
    };
    const schedule = () => {
      savedLabel.textContent = 'Saving…';
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => void flush(), 500);
    };
    title.addEventListener('input', schedule);
    area.addEventListener('input', schedule);

    let closed = false;
    const dialog = openDialog({
      title: 'Note',
      wide: true,
      body: el('div', { class: 'field' }, title, area, el('div', { style: 'display:flex;justify-content:space-between;align-items:center;margin-top:6px' }, savedLabel,
        el('button', {
          class: 'btn btn-danger',
          type: 'button',
          text: 'Delete note',
          onclick: async () => {
            await flush();
            const snap = captureNoteUndo(ctx.getDoc(), note.id);
            await ctx.mutate((d) => { deleteNote(d, note.id); });
            if (snap) showUndoToast('Note deleted', () => ctx.mutate((d) => restoreNoteUndo(d, snap)));
            closed = true;
            dialog.close();
            void renderPanel('notes');
          },
        }))),
      actions: [{
        label: 'Done',
        kind: 'primary',
        onClick: async () => {
          await flush();
          closed = true;
          void renderPanel('notes');
        },
      }],
      onClose: () => {
        if (!closed && timer) void flush();
        closed = true;
      },
    });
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
    // A dialog above the rail owns Escape until it is closed: one press must
    // not close the dialog and the panel together.
    if (isDialogOpen()) return;
    if (active) close();
    else if (mode === 'auto' && railed) {
      setRaised(false);
      summon.focus({ preventScroll: true });
    }
  };
  bindRailDoc();

  renderRail();
  applyMode();

  return {
    element: rail,
    refresh: renderRail,
    applyMode,
    open,
    close,
    current: () => active,
  };
}
