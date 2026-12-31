import type { SearchEngine, Settings } from '../types';
import { BUILTIN_ENGINES, buildSearchUrl, cycleEngine, engineById, matchEnginePrefix } from '../data/engines';
import { el, isDialogOpen, toast } from './dom';

export interface SearchHandle {
  element: HTMLElement;
  refresh: (settings: Settings) => void;
  focus: () => void;
}

// Document listeners are bound once per document. A retried boot replaces the
// active menu hooks instead of stacking another pair of listeners.
let searchDocBound: Document | null = null;
let searchDocClose: ((target: Node) => void) | null = null;
let searchDocEscape: (() => boolean) | null = null;
function bindSearchDoc(): void {
  if (searchDocBound === document) return;
  searchDocBound = document;
  document.addEventListener('click', (e) => { searchDocClose?.(e.target as Node); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !isDialogOpen() && searchDocEscape?.()) {
      e.stopImmediatePropagation();
    }
  });
}

export function createSearch(
  getSettings: () => Settings,
  onEngineChange: (id: string) => void,
): SearchHandle {
  const input = el('input', {
    type: 'text',
    name: 'q',
    placeholder: 'Search the web',
    autocomplete: 'off',
    spellcheck: 'false',
    'aria-label': 'Search query',
    enterkeyhint: 'search',
  });

  const engineBtn = el('button', { class: 'engine-btn', type: 'button', 'aria-haspopup': 'listbox', 'aria-expanded': 'false' });
  const submit = el('button', { class: 'search-submit', type: 'submit', text: 'Search' });
  const form = el('form', { class: 'search', role: 'search', novalidate: true });

  const menu = el('div', { class: 'engine-menu', role: 'listbox', hidden: true, 'aria-label': 'Search engines' });
  let menuOpen = false;
  const closeMenu = () => {
    menuOpen = false;
    menu.hidden = true;
    engineBtn.setAttribute('aria-expanded', 'false');
  };

  function engineList(): SearchEngine[] {
    return [...BUILTIN_ENGINES, ...getSettings().customEngines];
  }

  function renderEngineMenu() {
    menu.replaceChildren();
    const current = getSettings().searchEngineId;
    for (const engine of engineList()) {
      const item = el(
        'button',
        {
          type: 'button',
          role: 'option',
          'aria-selected': String(engine.id === current),
          onclick: () => {
            onEngineChange(engine.id);
            closeMenu();
            input.focus();
          },
        },
        el('span', { class: 'engine-mark', style: `background:${engine.color}`, text: engine.name.slice(0, 1).toUpperCase() }),
        el('span', { class: 'engine-name', text: engine.name }),
      );
      menu.append(item);
    }
  }

  function renderEngineButton() {
    const engine = engineById(getSettings().searchEngineId, getSettings().customEngines);
    engineBtn.replaceChildren(
      el('span', { class: 'engine-mark', style: `background:${engine.color}`, 'aria-hidden': 'true', text: engine.name.slice(0, 1).toUpperCase() }),
      el('span', { class: 'engine-name', text: engine.name }),
    );
    engineBtn.setAttribute('aria-label', `Search engine: ${engine.name}. Change search engine`);
  }

  engineBtn.addEventListener('click', () => {
    if (menuOpen) {
      closeMenu();
      return;
    }
    renderEngineMenu();
    menuOpen = true;
    menu.hidden = false;
    engineBtn.setAttribute('aria-expanded', 'true');
    const rect = engineBtn.getBoundingClientRect();
    menu.style.left = `${Math.min(rect.left, window.innerWidth - 210)}px`;
    menu.style.top = `${rect.bottom + 8}px`;
    menu.style.position = 'fixed';
    const selected = menu.querySelector<HTMLButtonElement>('button[aria-selected="true"]');
    (selected ?? menu.querySelector<HTMLButtonElement>('button'))?.focus();
  });

  menu.addEventListener('keydown', (e) => {
    const items = [...menu.querySelectorAll<HTMLButtonElement>('button')];
    if (items.length === 0) return;
    const idx = items.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      items[(idx + 1) % items.length].focus();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      items[(idx - 1 + items.length) % items.length].focus();
    } else if (e.key === 'Home') {
      e.preventDefault();
      items[0].focus();
    } else if (e.key === 'End') {
      e.preventDefault();
      items[items.length - 1].focus();
    }
  });

  searchDocClose = (target) => {
    if (menuOpen && !menu.contains(target) && !engineBtn.contains(target)) closeMenu();
  };
  searchDocEscape = () => {
    if (document.querySelector('.ctx-menu')) return false;
    if (menuOpen) {
      closeMenu();
      engineBtn.focus();
      return true;
    }
    return false;
  };
  bindSearchDoc();

  input.addEventListener('input', () => {
    const matched = matchEnginePrefix(input.value, getSettings().customEngines, true);
    if (!matched) return;
    if (matched.engine.id !== getSettings().searchEngineId) {
      onEngineChange(matched.engine.id);
      toast(`Search engine: ${matched.engine.name}`);
    }
    input.value = matched.remainder;
  });

  input.addEventListener('keydown', (e) => {
    if (!e.altKey || (e.key !== 'ArrowDown' && e.key !== 'ArrowUp')) return;
    e.preventDefault();
    const delta: 1 | -1 = e.key === 'ArrowDown' ? 1 : -1;
    const next = cycleEngine(getSettings().searchEngineId, getSettings().customEngines, delta);
    onEngineChange(next.id);
    toast(`Search engine: ${next.name}`);
  });

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const query = input.value.trim();
    if (!query) {
      input.focus();
      toast('Type something to search');
      return;
    }
    const engine = engineById(getSettings().searchEngineId, getSettings().customEngines);
    window.location.assign(buildSearchUrl(engine, query));
  });

  renderEngineButton();
  form.append(engineBtn, input, submit);
  document.body.append(menu);

  return {
    element: form,
    refresh: () => {
      renderEngineButton();
      if (menuOpen) renderEngineMenu();
    },
    focus: () => input.focus(),
  };
}
