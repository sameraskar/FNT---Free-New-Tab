import type { Doc, ImportReport, Settings } from '../types';
import { APP_NAME, APP_VERSION } from '../config';
import { recordTombstone } from '../data/ops';
import { BUILTIN_ENGINES, validateTemplate } from '../data/engines';
import { exportDoc, importDoc, backupAgeNudge } from '../data/backup';
import { collectionSlug, exportCollection, importCollectionAsFolder, parseCollectionFile } from '../data/collections';
import type { SaveOptions } from '../data/store';
import { applyLegacyImport, parseLegacyBackup } from '../data/legacy';
import { EMPTY_SANITIZE_COUNTS, type SanitizeCounts } from '../data/doc';
import { applyLegacyIconsInPlace, downloadIcons, pendingLegacyIconUrls, type IconDownload } from '../data/icon-import';
import { downloadText } from '../platform/index';
import { el, icon, openDialog, plural, toast, confirmDialog } from './dom';
import {
  GRADIENTS,
  PRESETS,
  averageColorForWallpaper,
  iconThumbFrom,
  resizeIconDataUrl,
} from './wallpaper';
import { clearWeatherCache } from './weather';
import { clearFaviconCache } from './grid';
import { clearIconCache, resolveDialIcon } from './icons';
import { DEFAULT_GLOW_COLOR } from '../data/defaults';
import { getLastBootTiming, readStoredTimings } from '../boot-timing';
import { buildDiagnosticsText } from '../data/diagnostics';
import { openImportFilePreview, readTextWithImporterCap } from './import-preview';
import { createColorPickerControl } from './color-picker';
import { buildSyncSection } from './sync-settings';
import type { createSyncCoordinator } from '../sync/coordinator';

interface SettingsCtx {
  getDoc: () => Doc;
  mutate: (fn: (doc: Doc) => void, msg?: string, options?: SaveOptions) => Promise<void>;
  /** Returns false (and has already shown an error) if the write failed. */
  replaceDoc: (doc: Doc) => Promise<boolean>;
  /** Full backup restore, allowed to override paused saves and resume saving. */
  restoreDoc?: (doc: Doc) => Promise<boolean>;
  /** Returns false (and has already shown an error) if the write failed. */
  reset: () => Promise<boolean>;
  pickWallpaper: (file: File) => Promise<string>;
  removeStoredWallpaper?: (key: string) => Promise<void>;
  rerenderAll: () => void;
  addDial: () => void;
  newFolder: () => void;
  /** The copy of an unreadable document kept in storage, when there is one. */
  readRecoveryCopy?: () => Promise<{ preservedAt: string; raw: unknown } | null>;
  readRecoveryCopies?: () => Promise<Array<{ preservedAt: string; raw: unknown }>>;
  /** Removes every kept copy. Resolves false when it could not be removed. */
  deleteRecoveryCopy?: () => Promise<boolean>;
  syncCoordinator?: ReturnType<typeof createSyncCoordinator> | null;
  scheduleAutoSync?: () => void;
  cancelAutoSync?: () => void;
}

type SettingsTabId = 'appearance' | 'wallpaper' | 'grid' | 'sync' | 'backup' | 'about';

const SETTINGS_TABS: Array<{ id: SettingsTabId; label: string }> = [
  { id: 'appearance', label: 'Appearance' },
  { id: 'wallpaper', label: 'Wallpaper' },
  { id: 'grid', label: 'Grid & Search' },
  { id: 'sync', label: 'Sync' },
  { id: 'backup', label: 'Backup' },
  { id: 'about', label: 'About' },
];

export function openSettings(ctx: SettingsCtx): void {
  const body = el('div', { class: 'settings-root' });
  let activeTab: SettingsTabId = 'appearance';

  const draw = () => {
    const scrollHost = body.closest<HTMLElement>('.dialog-body');
    const prevScroll = scrollHost?.scrollTop ?? 0;
    const activeEl = document.activeElement instanceof HTMLElement && body.contains(document.activeElement)
      ? document.activeElement
      : null;
    const prevFocusKey = activeEl?.getAttribute('data-focus-key') ?? null;
    const prevFocusAria = activeEl?.getAttribute('aria-label') ?? null;
    const prevFocusText = activeEl?.tagName === 'BUTTON' ? activeEl.textContent : null;
    body.replaceChildren();
    const doc = ctx.getDoc();
    const s = doc.settings;

    const appearanceEl = section('Appearance', [
      themeRow(s.theme ?? 'system', async (v) => {
        await ctx.mutate((d) => { d.settings.theme = v; });
        ctx.rerenderAll();
      }),
      toggleRow('Focus mode', Boolean(s.focusMode), async (v) => {
        await ctx.mutate((d) => { d.settings.focusMode = v; });
        ctx.rerenderAll();
      }, 'Hides panels and top chrome. Shortcut: F.'),
      styleRow(s.dialStyle, async (v) => {
        await ctx.mutate((d) => { d.settings.dialStyle = v; });
        ctx.rerenderAll();
      }),
      toggleRow('Show search box', s.showSearch, async (v) => {
        await ctx.mutate((d) => { d.settings.showSearch = v; });
        ctx.rerenderAll();
      }),
      toggleRow('Show dial labels', s.showLabels, async (v) => {
        await ctx.mutate((d) => { d.settings.showLabels = v; });
        ctx.rerenderAll();
      }),
      toggleRow('Rounded icon tiles', s.roundedIcons, async (v) => {
        await ctx.mutate((d) => { d.settings.roundedIcons = v; });
        ctx.rerenderAll();
      }),
      toggleRow('Icon shadow', s.iconShadow !== false, async (v) => {
        await ctx.mutate((d) => { d.settings.iconShadow = v; });
        ctx.rerenderAll();
      }, 'Subtle drop shadow under dial and folder preview icons.'),
      toggleRow('Hover glow', s.hoverGlow !== false, async (v) => {
        await ctx.mutate((d) => { d.settings.hoverGlow = v; });
        ctx.rerenderAll();
      }, 'Glow behind icons on hover and keyboard focus.'),
      glowColorRow(ctx, s.hoverGlowColor ?? DEFAULT_GLOW_COLOR, draw),
      sidebarRow(s.sidebarMode, async (v) => {
        await ctx.mutate((d) => { d.settings.sidebarMode = v; });
        ctx.rerenderAll();
      }),
      rangeRow('Icon size', s.iconSize, 40, 96, 2, (v) => `${v}px`, async (v) => {
        await ctx.mutate((d) => { d.settings.iconSize = v; });
        ctx.rerenderAll();
      }, 'Applies to both icon-only and boxed dials.'),
      el('div', { class: 'setting-row' },
        el('div', {}, el('div', { text: 'Icons' }), el('div', { class: 'hint', text: 'Re-download backup icons and re-check site icons for your dials.' })),
        el('button', {
          class: 'btn',
          type: 'button',
          text: 'Refresh icons',
          onclick: async (e: MouseEvent) => {
            const btn = e.currentTarget as HTMLButtonElement;
            btn.disabled = true;
            btn.textContent = 'Refreshing...';
            try {
              clearFaviconCache();
              clearIconCache();
              const remote = ctx.getDoc().dials.filter((d) => d.sourceIconUrl && d.iconSource !== 'user');
              const downloads = await downloadIcons(remote.map((d) => d.sourceIconUrl as string), { resize: resizeIconDataUrl });
              const restored = new Map<string, string>();
              for (const dial of remote) {
                const result = downloads.get(dial.sourceIconUrl as string);
                if (result?.ok) restored.set(dial.id, result.dataUrl);
              }
              const thumbs = new Map<string, string>();
              for (const [id, data] of restored) {
                const thumb = await iconThumbFrom(data);
                if (thumb) thumbs.set(id, thumb);
              }
              if (restored.size > 0) {
                const now = Date.now();
                await ctx.mutate((d) => {
                  for (const dial of d.dials) {
                    const data = restored.get(dial.id);
                    if (!data || dial.iconSource === 'user') continue;
                    dial.iconType = 'upload';
                    dial.iconData = data;
                    dial.iconThumb = thumbs.get(dial.id);
                    dial.iconSource = 'backup';
                    dial.updatedAt = now;
                  }
                });
              }
              let fixed = 0;
              let total = 0;
              for (const dial of ctx.getDoc().dials) {
                if (dial.iconType !== 'favicon') continue;
                total += 1;
                if (await resolveDialIcon(dial.url)) fixed += 1;
              }
              ctx.rerenderAll();
              toast(`Re-downloaded ${plural(restored.size, 'backup icon')}; ${fixed + restored.size} of ${total + restored.size} dials now have an icon`);
            } finally {
              btn.disabled = false;
              btn.textContent = 'Refresh icons';
            }
          },
        })),
    ]);

    const gridEl = section('Grid', [
      rangeRow('Columns', s.columns, 3, 10, 1, (v) => `${v}`, async (v) => {
        await ctx.mutate((d) => { d.settings.columns = v; });
        ctx.rerenderAll();
      }),
      rangeRow('Rows', s.rows, 2, 8, 1, (v) => `${v}`, async (v) => {
        await ctx.mutate((d) => { d.settings.rows = v; });
        ctx.rerenderAll();
      }),
      rangeRow('Row gap', s.spacing, 8, 56, 2, (v) => `${v}px`, async (v) => {
        await ctx.mutate((d) => { d.settings.spacing = v; });
        ctx.rerenderAll();
      }),
      el('p', { class: 'hint', style: 'color:var(--faint);font-size:11px;margin:4px 0 0', text: 'Dials flow across pages of columns by rows; use the dots at the bottom to change page.' }),
    ]);

    const panels: Record<SettingsTabId, HTMLElement> = {
      appearance: el('div', { class: 'settings-panel', role: 'tabpanel', id: 'settings-panel-appearance', 'data-settings-panel': 'appearance' }, appearanceEl),
      wallpaper: el('div', { class: 'settings-panel', role: 'tabpanel', id: 'settings-panel-wallpaper', 'data-settings-panel': 'wallpaper' }, wallpaperSection(ctx, draw)),
      grid: el('div', { class: 'settings-panel', role: 'tabpanel', id: 'settings-panel-grid', 'data-settings-panel': 'grid' }, gridEl, searchSection(ctx, draw), weatherSection(ctx, draw)),
      sync: el('div', { class: 'settings-panel', role: 'tabpanel', id: 'settings-panel-sync', 'data-settings-panel': 'sync' }, buildSyncSection({
        getDoc: ctx.getDoc,
        replaceDoc: ctx.replaceDoc,
        rerenderAll: ctx.rerenderAll,
        coordinator: ctx.syncCoordinator ?? undefined,
        scheduleAutoSync: ctx.scheduleAutoSync,
        cancelAutoSync: ctx.cancelAutoSync,
      })),
      backup: el('div', { class: 'settings-panel', role: 'tabpanel', id: 'settings-panel-backup', 'data-settings-panel': 'backup' }, backupSection(ctx, draw)),
      about: el('div', { class: 'settings-panel', role: 'tabpanel', id: 'settings-panel-about', 'data-settings-panel': 'about' }, aboutSection(ctx)),
    };

    const tabBar = el('div', { class: 'settings-tabs', role: 'tablist', 'aria-label': 'Settings sections' });
    const tabButtons = new Map<SettingsTabId, HTMLButtonElement>();
    const activateTab = (id: SettingsTabId, focus = false) => {
      activeTab = id;
      for (const tab of SETTINGS_TABS) {
        const selected = tab.id === id;
        const btn = tabButtons.get(tab.id);
        if (btn) {
          btn.setAttribute('aria-selected', String(selected));
          btn.setAttribute('tabindex', selected ? '0' : '-1');
        }
        panels[tab.id].hidden = !selected;
      }
      if (focus) tabButtons.get(id)?.focus();
    };

    for (const tab of SETTINGS_TABS) {
      const btn = el('button', {
        class: 'settings-tab',
        type: 'button',
        role: 'tab',
        'data-settings-tab': tab.id,
        'aria-controls': `settings-panel-${tab.id}`,
        'aria-selected': String(tab.id === activeTab),
        tabindex: tab.id === activeTab ? '0' : '-1',
        text: tab.label,
        onclick: () => activateTab(tab.id),
      }) as HTMLButtonElement;
      tabButtons.set(tab.id, btn);
      tabBar.append(btn);
    }

    tabBar.addEventListener('keydown', (e) => {
      const ids = SETTINGS_TABS.map((t) => t.id);
      const idx = ids.indexOf(activeTab);
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        activateTab(ids[(idx + 1) % ids.length], true);
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        activateTab(ids[(idx - 1 + ids.length) % ids.length], true);
      } else if (e.key === 'Home') {
        e.preventDefault();
        activateTab(ids[0], true);
      } else if (e.key === 'End') {
        e.preventDefault();
        activateTab(ids[ids.length - 1], true);
      }
    });

    activateTab(activeTab);
    body.append(tabBar, ...SETTINGS_TABS.map((t) => panels[t.id]));
    if (scrollHost) scrollHost.scrollTop = prevScroll;
    if (activeEl) {
      const activePanel = panels[activeTab];
      const restore =
        (prevFocusKey
          ? [...activePanel.querySelectorAll<HTMLElement>('[data-focus-key]')].find((n) => n.getAttribute('data-focus-key') === prevFocusKey)
          : null) ??
        (prevFocusAria
          ? [...activePanel.querySelectorAll<HTMLElement>('[aria-label]')].find((n) => n.getAttribute('aria-label') === prevFocusAria)
          : null) ??
        (prevFocusText
          ? [...activePanel.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === prevFocusText)
          : null) ??
        tabButtons.get(activeTab);
      restore?.focus({ preventScroll: true });
    }
  };
  draw();
  openDialog({ title: 'Settings', body, wide: true });
}

function setWallpaper(ctx: SettingsCtx, patch: Partial<Settings['wallpaper']>, clearPresetRotation = false): Promise<void> {
  return ctx.mutate((d) => {
    if (clearPresetRotation) {
      d.settings.dailyWallpaper = false;
      d.settings.randomWallpaper = false;
    }
    Object.assign(d.settings.wallpaper, patch);
    d.settings.wallpaper.avgColor = averageColorForWallpaper(d.settings.wallpaper, d.settings);
    d.wallpaperMeta = { updatedAt: new Date().toISOString() };
  });
}

function bindRadioArrows(group: HTMLElement): void {
  group.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowDown' && e.key !== 'ArrowLeft' && e.key !== 'ArrowUp') return;
    const radios = [...group.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
    if (radios.length < 2) return;
    const idx = radios.indexOf(document.activeElement as HTMLButtonElement);
    if (idx < 0) return;
    e.preventDefault();
    const delta = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : -1;
    const next = radios[(idx + delta + radios.length) % radios.length];
    next.focus();
    next.click();
  });
}

function section(title: string, children: Array<HTMLElement>): HTMLElement {
  return el('section', { class: 'settings-section' }, el('h3', { text: title }), ...children);
}

function styleRow(value: Settings['dialStyle'], onChange: (v: Settings['dialStyle']) => Promise<void> | void): HTMLElement {
  let committed = value;
  const options: Array<{ id: Settings['dialStyle']; label: string; hint: string }> = [
    { id: 'icon', label: 'Icon only', hint: 'Just the site icon and its label' },
    { id: 'boxed', label: 'Boxed', hint: 'Icon inside a rounded tile' },
  ];
  const group = el('div', { class: 'style-choice', role: 'radiogroup', 'aria-label': 'Dial style' });
  const paintActive = (id: Settings['dialStyle']) => {
    group.querySelectorAll<HTMLButtonElement>('.style-option').forEach((b) => {
      const active = b.dataset.optionId === id;
      b.classList.toggle('is-active', active);
      b.setAttribute('aria-checked', String(active));
    });
  };
  for (const option of options) {
    const button = el('button', {
      class: `style-option${option.id === value ? ' is-active' : ''}`,
      type: 'button',
      role: 'radio',
      'data-option-id': option.id,
      'aria-checked': String(option.id === value),
      onclick: async () => {
        paintActive(option.id);
        try {
          await onChange(option.id);
          committed = option.id;
        } catch {
          paintActive(committed);
        }
      },
    },
      el('span', { class: `style-swatch style-${option.id}`, 'aria-hidden': 'true' }),
      el('span', {}, el('span', { style: 'display:block', text: option.label }), el('span', { class: 'hint', text: option.hint })));
    group.append(button);
  }
  bindRadioArrows(group);
  return el('div', { class: 'setting-row setting-row-stack' }, el('div', { text: 'Dial style' }), group);
}

function sidebarRow(value: Settings['sidebarMode'], onChange: (v: Settings['sidebarMode']) => Promise<void> | void): HTMLElement {
  let committed = value;
  const options: Array<{ id: Settings['sidebarMode']; label: string; hint: string }> = [
    { id: 'always', label: 'Always visible', hint: 'Pinned on the right edge' },
    { id: 'auto', label: 'Auto-hide', hint: 'Slides in from the right edge' },
    { id: 'hidden', label: 'Hidden', hint: 'Off' },
  ];
  const group = el('div', { class: 'style-choice seg-choice', role: 'radiogroup', 'aria-label': 'Sidebar visibility' });
  const paintActive = (id: Settings['sidebarMode']) => {
    group.querySelectorAll<HTMLButtonElement>('.style-option').forEach((b) => {
      const active = b.dataset.optionId === id;
      b.classList.toggle('is-active', active);
      b.setAttribute('aria-checked', String(active));
    });
  };
  for (const option of options) {
    const button = el('button', {
      class: `style-option${option.id === value ? ' is-active' : ''}`,
      type: 'button',
      role: 'radio',
      'data-option-id': option.id,
      'aria-checked': String(option.id === value),
      'aria-label': option.label,
      onclick: async () => {
        paintActive(option.id);
        try {
          await onChange(option.id);
          committed = option.id;
        } catch {
          paintActive(committed);
        }
      },
    },
      el('span', {}, el('span', { style: 'display:block', text: option.label }), el('span', { class: 'hint', text: option.hint })));
    group.append(button);
  }
  bindRadioArrows(group);
  return el('div', { class: 'setting-row setting-row-stack' },
    el('div', {}, el('div', { text: 'Sidebar' }), el('div', { class: 'hint', text: 'Choose how the side panel rail behaves.' })),
    group);
}

function toggleRow(label: string, checked: boolean, onChange: (v: boolean) => Promise<void> | void, hint?: string): HTMLElement {
  const btn = el('button', {
    class: 'toggle',
    type: 'button',
    role: 'switch',
    'aria-checked': String(checked),
    'aria-label': label,
    onclick: async () => {
      const prev = btn.getAttribute('aria-checked') === 'true';
      const next = !prev;
      btn.setAttribute('aria-checked', String(next));
      try {
        await onChange(next);
      } catch {
        btn.setAttribute('aria-checked', String(prev));
      }
    },
  });
  return el('div', { class: 'setting-row' },
    el('div', {}, el('div', { text: label }), hint ? el('div', { class: 'hint', text: hint }) : null),
    btn);
}

function glowColorRow(ctx: SettingsCtx, savedColor: string, redraw: () => void): HTMLElement {
  let committed = savedColor;
  const control = createColorPickerControl({
    initialColor: savedColor,
    ariaLabel: 'Hover glow colour',
    previewRole: 'glow-color-preview',
    swatchTitle: 'Hover glow colour preview',
    swatchStyle: 'width:28px;height:28px;border-radius:7px',
    onPreview: (hex) => {
      document.documentElement.style.setProperty('--glow-color', hex);
    },
    onRevert: () => {
      document.documentElement.style.setProperty('--glow-color', committed);
    },
    onCommit: async (hex) => {
      committed = hex;
      await ctx.mutate((d) => { d.settings.hoverGlowColor = hex; });
      ctx.rerenderAll();
    },
  });
  const resetBtn = el('button', {
    class: 'btn',
    type: 'button',
    text: 'Reset',
    'aria-label': 'Reset hover glow colour to default',
    onclick: async () => {
      await ctx.mutate((d) => { d.settings.hoverGlowColor = DEFAULT_GLOW_COLOR; });
      ctx.rerenderAll();
      redraw();
    },
  });
  return el('div', { class: 'setting-row' },
    el('div', {}, el('div', { text: 'Hover glow colour' }), el('div', { class: 'hint', text: 'Applies live to the glow under icons only. Click the swatch to pick a colour.' })),
    el('div', { class: 'control' }, control, resetBtn));
}

function themeRow(
  value: NonNullable<Settings['theme']>,
  onChange: (v: NonNullable<Settings['theme']>) => Promise<void> | void,
): HTMLElement {
  let committed = value;
  const options: Array<{ id: NonNullable<Settings['theme']>; label: string; hint: string }> = [
    { id: 'system', label: 'System', hint: 'Follow OS theme' },
    { id: 'dark', label: 'Dark', hint: 'Always dark' },
    { id: 'light', label: 'Light', hint: 'Always light' },
  ];
  const group = el('div', { class: 'style-choice seg-choice', role: 'radiogroup', 'aria-label': 'Theme' });
  const paintActive = (id: NonNullable<Settings['theme']>) => {
    group.querySelectorAll<HTMLButtonElement>('.style-option').forEach((b) => {
      const active = b.dataset.optionId === id;
      b.classList.toggle('is-active', active);
      b.setAttribute('aria-checked', String(active));
    });
  };
  for (const option of options) {
    const button = el('button', {
      class: `style-option${option.id === value ? ' is-active' : ''}`,
      type: 'button',
      role: 'radio',
      'data-option-id': option.id,
      'aria-checked': String(option.id === value),
      'aria-label': option.label,
      onclick: async () => {
        paintActive(option.id);
        try {
          await onChange(option.id);
          committed = option.id;
        } catch {
          paintActive(committed);
        }
      },
    }, el('span', {}, el('span', { style: 'display:block', text: option.label }), el('span', { class: 'hint', text: option.hint })));
    group.append(button);
  }
  bindRadioArrows(group);
  return el('div', { class: 'setting-row setting-row-stack' }, el('div', { text: 'Theme' }), group);
}

function rangeRow(label: string, value: number, min: number, max: number, step: number, fmt: (n: number) => string, onChange: (v: number) => Promise<void> | void, hint?: string, onPreview?: (v: number) => void): HTMLElement {
  let committed = value;
  const input = el('input', { type: 'range', min: String(min), max: String(max), step: String(step), value: String(value), 'aria-label': label }) as HTMLInputElement;
  const valueEl = el('span', { class: 'row-sub', style: 'min-width:44px;text-align:right', text: fmt(value) });
  input.addEventListener('input', () => {
    const n = Number(input.value);
    valueEl.textContent = fmt(n);
    onPreview?.(n);
  });
  input.addEventListener('change', async () => {
    const next = Number(input.value);
    try {
      await onChange(next);
      committed = next;
    } catch {
      input.value = String(committed);
      valueEl.textContent = fmt(committed);
      onPreview?.(committed);
    }
  });
  return el('div', { class: 'setting-row' },
    el('div', {}, el('div', { text: label }), hint ? el('div', { class: 'hint', text: hint }) : null),
    el('div', { class: 'control' }, input, valueEl));
}

function wallpaperSection(ctx: SettingsCtx, redraw: () => void): HTMLElement {
  const s = ctx.getDoc().settings;
  const wp = s.wallpaper;
  const presetBtns: Array<{ id: string; btn: HTMLButtonElement }> = [];
  const gradientBtns: Array<{ id: string; btn: HTMLButtonElement }> = [];
  const storedChips: Array<{ key: string; chip: HTMLElement }> = [];
  let dailyToggleBtn: HTMLButtonElement | null = null;
  let randomToggleBtn: HTMLButtonElement | null = null;

  const syncSelectionState = () => {
    const cur = ctx.getDoc().settings;
    const curWp = cur.wallpaper;
    for (const item of presetBtns) {
      item.btn.setAttribute('aria-pressed', String(curWp.mode === 'preset' && curWp.presetId === item.id));
    }
    for (const item of gradientBtns) {
      item.btn.setAttribute('aria-pressed', String(curWp.mode === 'gradient' && curWp.gradientId === item.id));
    }
    for (const item of storedChips) {
      item.chip.classList.toggle('is-active', curWp.mode === 'image' && curWp.imageKey === item.key);
    }
    dailyToggleBtn?.setAttribute('aria-checked', String(Boolean(cur.dailyWallpaper)));
    randomToggleBtn?.setAttribute('aria-checked', String(Boolean(cur.randomWallpaper)));
  };

  const presets = el('div', { class: 'swatches' });
  for (const preset of PRESETS) {
    const btn = el('button', {
      class: 'swatch',
      type: 'button',
      title: preset.name,
      'aria-label': `Wallpaper: ${preset.name}`,
      'aria-pressed': String(wp.mode === 'preset' && wp.presetId === preset.id),
      style: `background:${preset.swatch};width:44px;height:30px`,
      onclick: async () => {
        await setWallpaper(ctx, { mode: 'preset', presetId: preset.id }, true);
        ctx.rerenderAll();
        syncSelectionState();
      },
    }) as HTMLButtonElement;
    presetBtns.push({ id: preset.id, btn });
    presets.append(btn);
  }
  const gradients = el('div', { class: 'swatches' });
  for (const g of GRADIENTS) {
    const btn = el('button', {
      class: 'swatch',
      type: 'button',
      title: g.name,
      'aria-label': `Gradient: ${g.name}`,
      'aria-pressed': String(wp.mode === 'gradient' && wp.gradientId === g.id),
      style: `background:${g.css};width:44px;height:30px`,
      onclick: async () => {
        await setWallpaper(ctx, { mode: 'gradient', gradientId: g.id }, true);
        ctx.rerenderAll();
        syncSelectionState();
      },
    }) as HTMLButtonElement;
    gradientBtns.push({ id: g.id, btn });
    gradients.append(btn);
  }
  let savedWpLayer: { bgImage: string; bgColor: string; flat: string | undefined } | null = null;
  const colorControl = createColorPickerControl({
    initialColor: wp.color,
    ariaLabel: 'Solid background colour',
    previewRole: 'color-preview',
    swatchTitle: 'Flat colour preview',
    swatchStyle: 'width:44px;height:30px',
    onPreview: (hex) => {
      const wpRoot = document.getElementById('wallpaper');
      const layer = wpRoot?.querySelector<HTMLElement>('.wp-layer') ?? null;
      if (!wpRoot || !layer) return;
      if (!savedWpLayer) {
        savedWpLayer = {
          bgImage: layer.style.backgroundImage,
          bgColor: layer.style.backgroundColor,
          flat: wpRoot.dataset.wallpaperFlat,
        };
      }
      wpRoot.dataset.wallpaperFlat = 'true';
      layer.style.backgroundImage = 'none';
      layer.style.backgroundColor = hex;
    },
    onRevert: () => {
      const wpRoot = document.getElementById('wallpaper');
      const layer = wpRoot?.querySelector<HTMLElement>('.wp-layer') ?? null;
      if (wpRoot && layer && savedWpLayer) {
        layer.style.backgroundImage = savedWpLayer.bgImage;
        layer.style.backgroundColor = savedWpLayer.bgColor;
        if (savedWpLayer.flat === undefined) delete wpRoot.dataset.wallpaperFlat;
        else wpRoot.dataset.wallpaperFlat = savedWpLayer.flat;
      }
      savedWpLayer = null;
    },
    onCommit: async (hex) => {
      savedWpLayer = null;
      await setWallpaper(ctx, { mode: 'color', color: hex }, true);
      ctx.rerenderAll();
      syncSelectionState();
    },
  });

  const upload = el('input', { type: 'file', accept: 'image/*', hidden: true });
  upload.addEventListener('change', async () => {
    const file = upload.files?.[0];
    if (!file) return;
    try {
      await ctx.pickWallpaper(file);
      toast('Wallpaper saved');
      ctx.rerenderAll();
      redraw();
    } catch (err) {
      toast(`Could not use that image: ${(err as Error).message}`);
    }
  });

  const storedKeys = wp.storedKeys ?? [];
  const storedList = el('div', { class: 'stored-wp-list' });
  if (storedKeys.length > 0) {
    storedKeys.forEach((key, idx) => {
      const avg = wp.storedAvgColors && Object.hasOwn(wp.storedAvgColors, key) ? wp.storedAvgColors[key] : '#1f2429';
      const chip = el('div', { class: `stored-wp-chip${wp.mode === 'image' && wp.imageKey === key ? ' is-active' : ''}` },
        el('button', {
          type: 'button',
          class: 'stored-wp-select',
          'aria-label': `Use uploaded wallpaper ${idx + 1}`,
          onclick: async () => {
            await setWallpaper(ctx, { mode: 'image', imageKey: key, avgColor: avg }, true);
            ctx.rerenderAll();
            syncSelectionState();
          },
        }, el('span', { class: 'swatch', style: `background:${avg};width:22px;height:16px` }), el('span', { text: `Photo ${idx + 1}` })),
        ctx.removeStoredWallpaper
          ? el('button', {
              type: 'button',
              class: 'mini-btn',
              'aria-label': `Remove uploaded wallpaper ${idx + 1}`,
              onclick: async () => {
                await ctx.removeStoredWallpaper?.(key);
                redraw();
              },
            }, icon('close'))
          : null);
      storedChips.push({ key, chip });
      storedList.append(chip);
    });
  }

  const rotateSelect = el('select', { class: 'select', 'aria-label': 'Rotate local wallpapers', style: 'max-width:170px' },
    el('option', { value: '0', text: 'Off' }),
    el('option', { value: '15', text: 'Every 15 minutes' }),
    el('option', { value: '30', text: 'Every 30 minutes' }),
    el('option', { value: '60', text: 'Every hour' }),
    el('option', { value: '360', text: 'Every 6 hours' }),
    el('option', { value: '1440', text: 'Every 24 hours' }));
  rotateSelect.value = String(wp.rotateIntervalMinutes ?? 0);
  rotateSelect.addEventListener('change', async () => {
    const mins = Number(rotateSelect.value) || 0;
    await ctx.mutate((d) => {
      d.settings.wallpaper.rotateIntervalMinutes = mins;
      d.settings.wallpaper.lastRotatedAt = Date.now();
    });
  });

  const dailyRow = toggleRow('Change daily', s.dailyWallpaper, async (v) => {
    await ctx.mutate((d) => {
      d.settings.dailyWallpaper = v;
      if (v) {
        d.settings.randomWallpaper = false;
        d.settings.wallpaper.mode = 'preset';
        d.settings.wallpaper.avgColor = averageColorForWallpaper(d.settings.wallpaper, d.settings);
      }
    });
    ctx.rerenderAll();
    syncSelectionState();
  }, 'Picks a bundled preset once a day.');
  dailyToggleBtn = dailyRow.querySelector<HTMLButtonElement>('[role="switch"]');

  const randomRow = toggleRow('Random preset each open', s.randomWallpaper, async (v) => {
    await ctx.mutate((d) => {
      d.settings.randomWallpaper = v;
      if (v) {
        d.settings.dailyWallpaper = false;
        d.settings.wallpaper.mode = 'preset';
        d.settings.wallpaper.avgColor = averageColorForWallpaper(d.settings.wallpaper, d.settings);
      }
    });
    ctx.rerenderAll();
    syncSelectionState();
  });
  randomToggleBtn = randomRow.querySelector<HTMLButtonElement>('[role="switch"]');

  return section('Wallpaper', [
    el('div', { class: 'setting-row' }, el('div', { text: 'Bundled presets' }), presets),
    el('div', { class: 'setting-row' }, el('div', { text: 'Gradients' }), gradients),
    el('div', { class: 'setting-row' },
      el('div', {}, el('div', { text: 'Solid colour' }), el('div', { class: 'hint', text: 'Click the swatch to pick a colour, then click OK.' })),
      el('div', { class: 'control', style: 'flex-wrap:wrap;justify-content:flex-end' }, colorControl,
        el('button', { class: 'btn', type: 'button', text: 'Upload image', onclick: () => upload.click() }), upload)),
    ...(storedKeys.length > 0
      ? [el('div', { class: 'setting-row setting-row-stack' }, el('div', { text: 'Uploaded photos' }), storedList)]
      : []),
    rangeRow('Blur', wp.blur, 0, 40, 1, (v) => `${v}px`,
      async (v) => { await setWallpaper(ctx, { blur: v }); ctx.rerenderAll(); },
      undefined,
      (v) => {
        const layer = document.querySelector<HTMLElement>('#wallpaper .wp-layer');
        if (layer) layer.style.filter = v > 0 ? `blur(${v}px)` : 'none';
      }),
    rangeRow('Background tint', wp.dim, 0, 80, 1, (v) => `${v}%`,
      async (v) => { await setWallpaper(ctx, { dim: v }); ctx.rerenderAll(); },
      undefined,
      (v) => {
        const dim = document.querySelector<HTMLElement>('#wallpaper .wp-dim');
        if (dim) dim.style.opacity = String(v / 100);
      }),
    el('div', { class: 'setting-row' },
      el('div', {}, el('div', { text: 'Rotate local wallpapers' }), el('div', { class: 'hint', text: 'Cycles through your uploaded images.' })),
      rotateSelect),
    dailyRow,
    randomRow,
    el('p', { class: 'hint', style: 'color:var(--faint);font-size:11px;margin:4px 0 0', text: 'Uploaded images stay local in your browser.' }),
  ]);
}

function searchSection(ctx: SettingsCtx, redraw: () => void): HTMLElement {
  const s = ctx.getDoc().settings;
  const select = el('select', { class: 'select', 'aria-label': 'Default search engine', style: 'max-width:200px' });
  for (const engine of [...BUILTIN_ENGINES, ...s.customEngines]) {
    const option = el('option', { value: engine.id, text: engine.name });
    select.append(option);
  }
  select.value = s.searchEngineId;
  select.addEventListener('change', async () => {
    await ctx.mutate((d) => { d.settings.searchEngineId = select.value; });
    ctx.rerenderAll();
  });

  const name = el('input', { class: 'input', placeholder: 'Engine name', 'aria-label': 'New engine name' });
  const template = el('input', { class: 'input', placeholder: 'https://example.com/search?q=%s', 'aria-label': 'New engine URL template' });
  const error = el('div', { class: 'error', role: 'alert' });
  const add = el('button', {
    class: 'btn',
    type: 'button',
    text: 'Add engine',
    onclick: async () => {
      error.textContent = '';
      if (!name.value.trim()) { error.textContent = 'Enter a name.'; return; }
      if (!validateTemplate(template.value)) { error.textContent = 'Use an https address containing %s where the query goes.'; return; }
      await ctx.mutate((d) => {
        const id = `custom-${Date.now().toString(36)}`;
        d.settings.customEngines.push({ id, name: name.value.trim(), urlTemplate: template.value.trim(), color: '#4F8DF7' });
        d.settings.searchEngineId = id;
      }, 'Search engine added');
      ctx.rerenderAll();
      redraw();
    },
  });
  const custom = el('div', {});
  for (const engine of s.customEngines) {
    custom.append(
      el('div', { class: 'setting-row' },
        el('span', { text: engine.name }),
        el('button', {
          class: 'mini-btn',
          type: 'button',
          'aria-label': `Remove ${engine.name}`,
          onclick: async () => {
            await ctx.mutate((d) => {
              d.settings.customEngines = d.settings.customEngines.filter((e) => e.id !== engine.id);
              recordTombstone(d, 'customEngine', engine.id);
              if (d.settings.searchEngineId === engine.id) d.settings.searchEngineId = 'google';
            }, 'Engine removed');
            ctx.rerenderAll();
            redraw();
          },
        }, icon('trash'))),
    );
  }

  return section('Search', [
    el('div', { class: 'setting-row' }, el('div', { text: 'Default engine' }), select),
    el('p', { class: 'hint', style: 'color:var(--faint);font-size:11px;margin:0 0 10px', text: 'No search suggestions are fetched while typing.' }),
    el('div', { class: 'field' }, el('label', { text: 'Custom engine' }), name, template, error),
    add,
    custom,
  ]);
}

function weatherSection(ctx: SettingsCtx, redraw: () => void): HTMLElement {
  const s = ctx.getDoc().settings;
  const unit = el('select', { class: 'select', 'aria-label': 'Temperature unit', style: 'max-width:130px' },
    el('option', { value: 'c', text: 'Celsius' }),
    el('option', { value: 'f', text: 'Fahrenheit' }));
  unit.value = s.temperatureUnit;
  unit.addEventListener('change', async () => {
    await ctx.mutate((d) => { d.settings.temperatureUnit = unit.value as 'c' | 'f'; });
    clearWeatherCache();
    redraw();
  });
  return section('Weather', [
    el('div', { class: 'setting-row' }, el('div', { text: 'Temperature unit' }), unit),
    el('p', { class: 'hint', style: 'color:var(--faint);font-size:11px;margin:4px 0 0', text: 'Forecast data from Open-Meteo after you add a city.' }),
  ]);
}

/**
 * A copy of an unreadable saved document is kept so it can be downloaded from
 * the recovery screen. Nothing removed it until now, so this row shows what is
 * held and deletes it on a confirmation, which releases the space it takes.
 */
function recoveryCopyRow(ctx: SettingsCtx): HTMLElement {
  const hint = el('div', { class: 'hint', text: 'Checking for a kept copy.' });
  const row = el('div', { class: 'setting-row', style: 'display:none' },
    el('div', {}, el('div', { text: 'Kept recovery copy' }), hint),
    el('div', { class: 'control' },
      el('button', {
        class: 'btn btn-danger',
        type: 'button',
        text: 'Delete copy',
        onclick: () => {
          void (async () => {
            const ok = await confirmDialog(
              'Delete the kept copy?',
              'The kept copy is offered on the recovery screen when a saved page cannot be read. Delete it only if you have it saved elsewhere or no longer need it.',
              'Delete copy',
              true,
            );
            if (!ok) return;
            const done = await ctx.deleteRecoveryCopy?.();
            if (!done) return;
            row.style.display = 'none';
            toast('Kept recovery copy deleted');
          })();
        },
      })));
  void (async () => {
    const listed = ctx.readRecoveryCopies ? await ctx.readRecoveryCopies().catch(() => null) : null;
    let copies = listed && listed.length ? listed : null;
    if (!copies) {
      const copy = await ctx.readRecoveryCopy?.().catch(() => null);
      if (!copy) {
        hint.textContent = 'No copy is kept.';
        return;
      }
      copies = [copy];
    }
    const newest = copies.reduce((a, b) => (a.preservedAt > b.preservedAt ? a : b));
    const kb = Math.max(1, Math.round(
      copies.reduce((sum, c) => sum + JSON.stringify(c.raw ?? null).length, 0) / 1024,
    ));
    hint.textContent = copies.length === 1
      ? `Kept ${new Date(newest.preservedAt).toLocaleString()}, about ${kb} KB. It is offered when a saved page cannot be read.`
      : `Kept ${copies.length} copies, about ${kb} KB in total. Newest kept ${new Date(newest.preservedAt).toLocaleString()}. The newest is offered when a saved page cannot be read.`;
    row.style.display = '';
  })();
  return row;
}

/**
 * Largest import accepted, read as one string. A document stored in chromium's
 * 10 MB local quota, exported pretty-printed and encrypted (base64 adds a
 * third), stays well under 24 MB, so 32 MB covers any backup this extension
 * can produce. Anything over this is warned about at export time too.
 */
export const MAX_IMPORT_BYTES = 32 * 1024 * 1024;
const MAX_IMPORT_MB = MAX_IMPORT_BYTES / (1024 * 1024);

/**
 * Reads an import file, refusing one over the limit with a message that names
 * the size and the limit. Resolves null when the file was refused.
 */
export async function readImportFile(file: File): Promise<string | null> {
  if (file.size > MAX_IMPORT_BYTES) {
    const mb = (file.size / (1024 * 1024)).toFixed(1);
    openDialog({
      title: 'File too large',
      lede: `That file is ${mb} MB. Imports are limited to ${MAX_IMPORT_MB} MB, more than any backup this extension can produce. Check that you picked the right file.`,
      actions: [{ label: 'Close', kind: 'ghost', onClick: () => undefined }],
    });
    return null;
  }
  return file.text();
}

/**
 * Warns after an export when the file is larger than the import limit: the
 * download still happens, but the user is told it cannot be imported back.
 */
export function exportOversizeWarning(bytes: number): string | null {
  if (bytes <= MAX_IMPORT_BYTES) return null;
  const mb = (bytes / (1024 * 1024)).toFixed(1);
  return `The backup was downloaded, but it is ${mb} MB, larger than the ${MAX_IMPORT_MB} MB import limit, so this page would refuse to import it. Keep the file, and reduce large custom icons before relying on it to restore.`;
}

function backupSection(ctx: SettingsCtx, redraw: () => void): HTMLElement {
  const s = ctx.getDoc().settings;
  const input = el('input', { type: 'file', accept: '.json,application/json', 'aria-label': 'Restore backup file', hidden: true });
  const legacyInput = el('input', { type: 'file', accept: '.infinity,application/json', hidden: true });
  const listInput = el('input', { type: 'file', accept: '.html,.htm,.json,.csv,text/html,text/csv,application/json', hidden: true });

  input.addEventListener('change', async () => {
    const file = input.files?.[0];
    if (!file) return;
    const text = await readImportFile(file);
    input.value = '';
    if (text === null) return;
    await runOwnImport(ctx, text, redraw);
  });
  legacyInput.addEventListener('change', async () => {
    const file = legacyInput.files?.[0];
    if (!file) return;
    const text = await readImportFile(file);
    legacyInput.value = '';
    if (text === null) return;
    await runLegacyImport(ctx, text, redraw);
  });
  listInput.addEventListener('change', async () => {
    const file = listInput.files?.[0];
    listInput.value = '';
    if (!file) return;
    await openImportFilePreview(file, {
      getDoc: ctx.getDoc,
      replaceDoc: ctx.replaceDoc,
      rerenderAll: ctx.rerenderAll,
      onAfterImport: redraw,
    });
  });

  const collectionInput = el('input', { type: 'file', accept: '.json,application/json', hidden: true });
  collectionInput.addEventListener('change', async () => {
    const file = collectionInput.files?.[0];
    collectionInput.value = '';
    if (!file) return;
    const text = await readTextWithImporterCap(file);
    if (text === null) return;
    const parsed = parseCollectionFile(text);
    if (!parsed.ok) {
      openDialog({
        title: 'Could not read collection',
        lede: parsed.error,
        actions: [{ label: 'Close', kind: 'ghost', onClick: () => undefined }],
      });
      return;
    }
    const nameInput = el('input', { class: 'input', value: parsed.name ?? 'Imported collection', 'aria-label': 'New folder name' });
    const dropParts: string[] = [];
    if (parsed.unsafeUrlsDropped > 0) dropParts.push(`${plural(parsed.unsafeUrlsDropped, 'unsupported link')} skipped`);
    if (parsed.iconsDropped > 0) dropParts.push(`${plural(parsed.iconsDropped, 'icon')} skipped`);
    const dropSuffix = dropParts.length > 0 ? ` (${dropParts.join(', ')})` : '';
    openDialog({
      title: 'Import dial collection',
      lede: `Found ${plural(parsed.dials.length, 'valid dial')}${dropSuffix}.`,
      body: el('div', { class: 'field' }, el('label', { text: 'New folder name' }), nameInput),
      actions: [
        { label: 'Cancel', kind: 'ghost', onClick: () => undefined },
        {
          label: 'Import as folder',
          kind: 'primary',
          onClick: async () => {
            const { doc: next, added } = await importCollectionAsFolder(parsed, nameInput.value, ctx.getDoc(), resizeIconDataUrl);
            const ok = await ctx.replaceDoc(next);
            if (!ok) return false;
            ctx.rerenderAll();
            redraw();
            toast(`Imported collection (${plural(added, 'dial')})`);
            return true;
          },
        },
      ],
    });
  });

  const last = s.lastExportAt ? new Date(s.lastExportAt).toLocaleString() : 'Never';
  const nudgeText = backupAgeNudge(s.lastExportAt);

  return section('Backup', [
    ...(nudgeText ? [el('p', { class: 'settings-nudge', role: 'status', text: nudgeText })] : []),
    el('div', { class: 'setting-row' },
      el('div', {},
        el('div', { text: 'Export data' }),
        el('div', { class: 'hint', text: `Last export: ${last}. Plain JSON is unencrypted; use Export encrypted for private notes or links.` })),
      el('div', { class: 'control' },
        el('button', { class: 'btn', type: 'button', text: 'Export', onclick: () => void runExport(ctx, false, redraw) }),
        el('button', { class: 'btn', type: 'button', text: 'Export encrypted', onclick: () => void runExport(ctx, true, redraw) }))),
    el('div', { class: 'setting-row' },
      el('div', {}, el('div', { text: 'Restore' }), el('div', { class: 'hint', text: 'Plain or encrypted Free New Tab backup.' })),
      el('div', { class: 'control' },
        el('button', { class: 'btn', type: 'button', text: 'Import', onclick: () => input.click() }), input)),
    el('div', { class: 'setting-row' },
      el('div', {}, el('div', { text: 'Dial collections' }), el('div', { class: 'hint', text: 'Export selected dials or import a collection JSON file as a folder.' })),
      el('div', { class: 'control' },
        el('button', { class: 'btn', type: 'button', text: 'Export selection', onclick: () => openExportSelectionDialog(ctx) }),
        el('button', { class: 'btn', type: 'button', text: 'Import collection', onclick: () => collectionInput.click() }),
        collectionInput)),
    el('div', { class: 'setting-row' },
      el('div', {}, el('div', { text: 'Import bookmarks or dials' }), el('div', { class: 'hint', text: 'Netscape HTML, Bonjourr JSON, CSV or JSON dial list.' })),
      el('div', { class: 'control' },
        el('button', { class: 'btn', type: 'button', text: 'Choose file', onclick: () => listInput.click() }), listInput)),
    el('div', { class: 'setting-row' },
      el('div', {}, el('div', { text: 'Import from Infinity New Tab' }), el('div', { class: 'hint', text: 'Imports dials, folders, to-dos and notes from an Infinity New Tab backup.' })),
      el('div', { class: 'control' },
        el('button', { class: 'btn', type: 'button', text: 'Choose file', onclick: () => legacyInput.click() }), legacyInput)),
    recoveryCopyRow(ctx),
    el('div', { class: 'setting-row' },
      el('div', {}, el('div', { text: 'Reset to defaults' }), el('div', { class: 'hint', text: 'Removes dials, folders, to-dos and notes on this device.' })),
      el('button', {
        class: 'btn btn-danger',
        type: 'button',
        text: 'Reset',
        onclick: () => {
          openDialog({
            title: 'Reset everything?',
            lede: 'This clears the local document and restores the four starter dials. It cannot be undone unless you exported a backup first.',
            actions: [
              { label: 'Cancel', kind: 'ghost', onClick: () => undefined },
              {
                label: 'Reset',
                kind: 'danger',
                onClick: async () => {
                  const ok = await ctx.reset();
                  if (!ok) return;
                  ctx.rerenderAll();
                  redraw();
                  toast('Reset to defaults');
                },
              },
            ],
          });
        },
      })),
  ]);
}

function copyDiagnostics(ctx: SettingsCtx): void {
  const text = buildDiagnosticsText({
    doc: ctx.getDoc(),
    lastTiming: getLastBootTiming(),
    storedTimings: readStoredTimings(),
  });
  const showFallback = () => {
    const area = el('textarea', {
      class: 'textarea',
      readonly: true,
      'aria-label': 'Diagnostics text',
      style: 'font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:12px',
    });
    area.value = text;
    openDialog({
      title: 'Diagnostics',
      lede: 'No URLs, titles or personal data are included. Select and copy the text below.',
      body: area,
      actions: [{ label: 'Close', kind: 'primary', onClick: () => undefined }],
    });
    area.focus();
    area.select();
  };
  const clip = (globalThis as { navigator?: Navigator }).navigator?.clipboard;
  if (clip && typeof clip.writeText === 'function') {
    void clip.writeText(text).then(
      () => toast('Diagnostics copied'),
      () => showFallback(),
    );
    return;
  }
  showFallback();
}

function openExportSelectionDialog(ctx: SettingsCtx): void {
  const dials = ctx.getDoc().dials;
  const nameInput = el('input', { class: 'input', value: 'My collection', 'aria-label': 'Collection name' });
  const selected = new Set(dials.map((d) => d.id));
  const list = el('div', { class: 'collection-picker-list' });
  for (const dial of dials) {
    const cb = el('input', { type: 'checkbox', class: 'cbx' }) as HTMLInputElement;
    cb.checked = true;
    cb.addEventListener('change', () => {
      if (cb.checked) selected.add(dial.id);
      else selected.delete(dial.id);
    });
    list.append(el('label', { class: 'collection-picker-row' }, cb, el('span', { text: dial.title })));
  }
  const error = el('div', { class: 'error', role: 'alert' });
  openDialog({
    title: 'Export selected dials',
    lede: 'Creates a validated JSON collection file you can share or import as a folder.',
    body: el('div', {},
      el('div', { class: 'field' }, el('label', { text: 'Collection name' }), nameInput),
      dials.length > 0 ? list : el('p', { class: 'hint', text: 'No dials available to export.' }),
      error),
    actions: [
      { label: 'Cancel', kind: 'ghost', onClick: () => undefined },
      {
        label: 'Download file',
        kind: 'primary',
        onClick: () => {
          const picked = dials.filter((d) => selected.has(d.id));
          if (picked.length === 0) {
            error.textContent = 'Select at least one dial.';
            return false;
          }
          const name = nameInput.value.trim() || 'Collection';
          downloadText(`free-new-tab-collection-${collectionSlug(name)}.json`, exportCollection(name, picked));
          toast(`Collection exported (${picked.length} dial${picked.length === 1 ? '' : 's'})`);
          return true;
        },
      },
    ],
  });
}

function aboutSection(ctx: SettingsCtx): HTMLElement {
  const endpoints = el('details', { class: 'about-details' },
    el('summary', { text: 'Network endpoints used' }),
    el('ul', { class: 'about-list' },
      el('li', { text: 'geocoding-api.open-meteo.com: city search, only after you search in Weather.' }),
      el('li', { text: 'api.open-meteo.com: forecast, only after you add a city. Cached for 30 minutes.' }),
      el('li', { text: 'Sites behind dials in site-icon mode: fetches site favicon files on demand; starter dials use local letter tiles.' }),
      el('li', { text: 'Your own WebDAV server: only when WebDAV sync is enabled and permission is granted for that origin.' }),
      el('li', { text: 'Backup icon links: fetched once only when you choose to download icons during Infinity import or click Refresh icons.' })),
    el('p', { class: 'hint', style: 'color:var(--faint);font-size:11px;margin:8px 0 0', text: 'Bookmarks, history, top sites and installed apps are read only after you grant the matching optional permission.' }));

  return section('About', [
    el('div', { class: 'about-brand' },
      el('img', { class: 'about-icon', src: 'icons/icon-48.png', alt: `${APP_NAME} icon`, width: 40, height: 40 }),
      el('div', {},
        el('div', { class: 'about-title', text: `${APP_NAME} ${APP_VERSION}` }),
        el('div', { class: 'hint', text: 'Local-first new tab page.' }))),
    el('div', { class: 'setting-row' },
      el('div', {}, el('div', { text: 'Diagnostics' }), el('div', { class: 'hint', text: 'Copies version, browser family, counts, snapshot size and recent timings. No URLs or titles.' })),
      el('button', { class: 'btn', type: 'button', text: 'Copy diagnostics', onclick: () => copyDiagnostics(ctx) })),
    endpoints,
  ]);
}

async function runExport(ctx: SettingsCtx, encrypted: boolean, redraw: () => void): Promise<void> {
  let passphrase: string | null = null;
  if (encrypted) {
    const pass = el('input', { class: 'input', type: 'password', autocomplete: 'new-password', 'aria-label': 'Passphrase' });
    const confirm = el('input', { class: 'input', type: 'password', autocomplete: 'new-password', 'aria-label': 'Repeat passphrase' });
    const error = el('div', { class: 'error', role: 'alert' });
    const ok = await new Promise<boolean>((resolve) => {
      openDialog({
        title: 'Encrypt this export',
        lede: 'The file is protected with AES-GCM and a key derived from your passphrase. If you lose the passphrase, that exported file cannot be recovered. Data in the browser is unaffected.',
        body: el('div', {}, el('div', { class: 'field' }, el('label', { text: 'Passphrase (at least 8 characters)' }), pass),
          el('div', { class: 'field' }, el('label', { text: 'Repeat passphrase' }), confirm), error),
        actions: [
          { label: 'Cancel', kind: 'ghost', onClick: () => { resolve(false); } },
          {
            label: 'Export',
            kind: 'primary',
            onClick: () => {
              if (pass.value.length < 8) { error.textContent = 'Use at least 8 characters.'; return false; }
              if (pass.value !== confirm.value) { error.textContent = 'The passphrases do not match.'; return false; }
              resolve(true);
            },
          },
        ],
        onClose: () => resolve(false),
      });
    });
    if (!ok) return;
    passphrase = pass.value;
  }

  const doc = ctx.getDoc();
  const exportedAt = new Date().toISOString();
  const text = await exportDoc(doc, { passphrase });
  const name = `free-new-tab-backup-${exportedAt.slice(0, 10)}${encrypted ? '-encrypted' : ''}.json`;
  // The download comes first. A full disk, a paused save, or a failed write must
  // never cost the user their backup: recording the export time is a convenience
  // that may fail quietly, after the file is already in their hands.
  downloadText(name, text);
  const oversize = exportOversizeWarning(new TextEncoder().encode(text).length);
  try {
    await ctx.mutate((d) => { d.settings.lastExportAt = exportedAt; });
  } catch {
    // mutate has already reported why the time could not be saved.
  }
  toast(encrypted ? 'Encrypted backup downloaded' : 'Backup downloaded');
  if (oversize) {
    openDialog({
      title: 'Backup larger than the import limit',
      lede: oversize,
      actions: [{ label: 'Close', kind: 'primary', onClick: () => undefined }],
    });
  }
  redraw();
}

async function runOwnImport(ctx: SettingsCtx, text: string, redraw: () => void): Promise<void> {
  let passphrase: string | undefined;
  const first = await importDoc(text);
  if (!first.ok && first.encrypted) {
    const pass = el('input', { class: 'input', type: 'password', autocomplete: 'current-password', 'aria-label': 'Backup passphrase' });
    const error = el('div', { class: 'error', role: 'alert', text: first.error ?? '' });
    const submitted = await new Promise<boolean>((resolve) => {
      openDialog({
        title: 'Backup passphrase',
        lede: 'This backup is encrypted. Enter the passphrase used when it was exported.',
        body: el('div', {}, el('div', { class: 'field' }, pass), error),
        actions: [
          { label: 'Cancel', kind: 'ghost', onClick: () => { resolve(false); } },
          { label: 'Unlock', kind: 'primary', onClick: () => { resolve(true); } },
        ],
        onClose: () => resolve(false),
      });
    });
    if (!submitted) return;
    passphrase = pass.value;
  }
  const result = await importDoc(text, passphrase);
  if (!result.ok || !result.doc) {
    openDialog({ title: 'Could not import', lede: result.error ?? 'The file could not be read.', actions: [{ label: 'Close', kind: 'ghost', onClick: () => undefined }] });
    return;
  }
  const hasData = ctx.getDoc().dials.length > 0 || ctx.getDoc().folders.length > 0 || ctx.getDoc().todos.length > 0 || ctx.getDoc().notes.length > 0;
  const proceed = hasData ? await confirmReplace('Restore this backup?', 'This replaces every dial, folder, to-do, note and setting on this device with the contents of the file.') : true;
  if (!proceed) return;
  const ok = await (ctx.restoreDoc ?? ctx.replaceDoc)(result.doc);
  if (!ok) return; // the failure has already been shown
  ctx.rerenderAll();
  redraw();
  const safeNote = result.sanitized ? sanitizeSummary(result.sanitized) : null;
  toast(safeNote ? `Backup restored. ${safeNote}` : 'Backup restored');
}

function confirmReplace(title: string, message: string): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v: boolean) => { if (!done) { done = true; resolve(v); } };
    openDialog({
      title,
      lede: message,
      actions: [
        { label: 'Cancel', kind: 'ghost', onClick: () => finish(false) },
        { label: 'Replace', kind: 'danger', onClick: () => finish(true) },
      ],
      onClose: () => finish(false),
    });
  });
}

async function runLegacyImport(ctx: SettingsCtx, text: string, redraw: () => void): Promise<void> {
  const parsed = parseLegacyBackup(text);
  if (!parsed.ok || !parsed.data) {
    openDialog({
      title: 'Could not read this legacy backup',
      lede: parsed.error ?? 'The file could not be read.',
      actions: [{ label: 'Close', kind: 'ghost', onClick: () => undefined }],
    });
    return;
  }
  // Narrow once, into a const: TypeScript cannot carry the `parsed.data` check
  // above into the `ctx.mutate` callback below, but a const keeps its type there.
  const data = parsed.data;
  const doc = ctx.getDoc();
  const hasData = doc.dials.length > 0 || doc.folders.length > 0 || doc.todos.length > 0 || doc.notes.length > 0;
  const iconChoice = el('input', { type: 'checkbox' }) as HTMLInputElement;
  iconChoice.checked = true;
  const iconToggle = el('label', { style: 'display:flex;gap:8px;align-items:flex-start;font-size:12px;line-height:1.55;margin-top:14px;cursor:pointer' },
    iconChoice,
    el('span', { text: 'Download the icons linked in this backup, shrink them to small thumbnails, and store them locally (one-time download, about 250 KB for a typical backup)' }));

  const choice = await new Promise<{ mode: 'replace' | 'merge'; downloadIcons: boolean } | null>((resolve) => {
    let done = false;
    const finish = (v: { mode: 'replace' | 'merge'; downloadIcons: boolean } | null) => {
      if (!done) {
        done = true;
        resolve(v);
      }
    };
    const pick = (mode: 'replace' | 'merge') => finish({ mode, downloadIcons: iconChoice.checked });
    const body = el('div', {},
      el('p', { class: 'hint', text: `The backup contains ${data.dials.length} dials, ${data.todos.length} to-dos and ${data.notes.length} notes.` }),
      iconToggle,
      el('p', { class: 'hint', style: 'color:var(--faint);font-size:11px;margin:8px 0 0', text: 'The images are requested once, now, from the links in this file, which must be public https hosts, and stored in this browser. Unticked, nothing is downloaded. Wallpaper links are never fetched.' }),
      hasData
        ? el('ul', { class: 'about-list', style: 'margin-top:12px' },
            el('li', { text: 'Merge: add the backup’s dials, to-dos and notes; skip dials whose URL is already present, and attach downloaded icons to those existing dials.' }),
            el('li', { text: 'Replace: clear this profile first, then import the backup.' }))
        : null,
    );
    openDialog({
      title: 'Import a legacy backup',
      body,
      actions: hasData
        ? [
            { label: 'Cancel', kind: 'ghost', onClick: () => finish(null) },
            { label: 'Merge', onClick: () => pick('merge') },
            { label: 'Replace everything', kind: 'danger', onClick: () => pick('replace') },
          ]
        : [
            { label: 'Cancel', kind: 'ghost', onClick: () => finish(null) },
            { label: 'Import', kind: 'primary', onClick: () => pick('replace') },
          ],
      onClose: () => finish(null),
    });
  });
  if (!choice) return;

  const { doc: next, report } = applyLegacyImport(data, doc, choice.mode);
  const replaced = await ctx.replaceDoc(next);
  if (!replaced) return; // the failure has already been shown
  ctx.rerenderAll();
  redraw();

  if (choice.downloadIcons) {
    const total = data.dials.filter((d) => d.sourceIconUrl).length;
    if (total > 0) {
      toast(`Downloading ${total} icon${total === 1 ? '' : 's'}…`);
      // Decide which URLs are worth fetching from the document right after the
      // import (an unrelated edit elsewhere doesn't change what this backup needs
      // downloaded), but attach the results to whatever the CURRENT document is
      // when the downloads finish, matched by dial URL, never the document as
      // it stood when the download started. That way an edit made in this tab,
      // or saved from another tab, while the download was in flight survives.
      const urls = pendingLegacyIconUrls(next, data);
      const downloads = urls.length > 0
        ? await downloadIcons(urls, { resize: resizeIconDataUrl })
        : new Map<string, IconDownload>();
      const anyDownloaded = [...downloads.values()].some((d) => d.ok);
      if (anyDownloaded) {
        try {
          // acceptNoChange: even though at least one icon downloaded here, the
          // dials it would attach to may have been removed by the time this
          // save reconciles against a newer document; that is not a conflict
          // for this operation, only a reason to attach nothing. Backstop for
          // the all-failed case below, in case this branch is ever reached
          // with an empty result set by a future change.
          await ctx.mutate((d) => { applyLegacyIconsInPlace(d, data, downloads, report); }, undefined, { acceptNoChange: true });
          ctx.rerenderAll();
          redraw();
        } catch {
          // mutate() has already shown a storage-error dialog; still show the
          // import report below for what did succeed.
        }
      } else {
        // Every download failed: there is nothing to merge, so no save is
        // attempted at all. Still compute the report's icon counts (on a
        // throwaway clone, never saved) so the report stays accurate.
        applyLegacyIconsInPlace(structuredClone(next), data, downloads, report);
      }
    }
  }
  showImportReport(report);
}

export function sanitizeSummary(counts: SanitizeCounts): string | null {
  const parts: string[] = [];
  if (counts.dialsDropped > 0) {
    parts.push(`${counts.dialsDropped} dial${counts.dialsDropped === 1 ? '' : 's'} dropped because the address was not http or https`);
  }
  if (counts.iconsDropped > 0) {
    parts.push(`${counts.iconsDropped} icon${counts.iconsDropped === 1 ? '' : 's'} removed because it was not an inline image`);
  }
  if (counts.colorsSanitised > 0) {
    parts.push(`${counts.colorsSanitised} colo${counts.colorsSanitised === 1 ? 'ur' : 'urs'} replaced with a safe default`);
  }
  if (counts.enginesDropped > 0) {
    parts.push(`${counts.enginesDropped} custom search engine${counts.enginesDropped === 1 ? '' : 's'} dropped because the address was not a safe https one with %s`);
  }
  if (parts.length === 0) return null;
  return `Removed or replaced for safety: ${parts.join('; ')}.`;
}

export function showImportReport(report: ImportReport): void {
  const cells = el('div', { class: 'report-grid' },
    cell(String(report.dialsFound), 'Dials in the file'),
    cell(String(report.foldersFound), 'Folders in the file'),
    cell(String(report.dials), 'Dials imported'),
    cell(String(report.todos), 'To-dos'),
    cell(String(report.notes), 'Notes'),
    cell(String(report.settings.length), 'Settings'),
    cell(String(report.duplicatesSkipped), 'Duplicates skipped'),
  );
  const safetyCounts: SanitizeCounts = report.safety ?? EMPTY_SANITIZE_COUNTS;
  const safetyLine = el('p', { class: 'hint', text: sanitizeSummary(safetyCounts) ?? 'Nothing was removed or changed for safety.' });

  const skipped = el('ul', { class: 'report-skipped' });
  if (report.skipped.length === 0) skipped.append(el('li', { text: 'Nothing was skipped.' }));
  for (const item of report.skipped) skipped.append(el('li', { text: `${item.group}: ${item.detail}` }));

  const icons = report.icons;
  const iconLine = icons
    ? el('p', { class: 'hint' },
        `Icons downloaded ${icons.downloaded} of ${icons.total}.` +
          (icons.failed.length ? ` Download failed for: ${icons.failed.join(', ')}. Those dials keep their favicon or letter tile.` : '') +
          (icons.keptExisting.length ? ` Kept your own icon on: ${icons.keptExisting.join(', ')}.` : ''))
    : el('p', { class: 'hint', text: 'Icons linked in the backup were not downloaded. Dials use the browser favicon or a letter tile.' });

  const body = el('div', {},
    el('p', { class: 'lede', text: `Mode: ${report.mode === 'replace' ? 'replaced this profile' : 'merged with existing data'}. ${plural(report.pagesFlattened, 'imported grid page')} flattened into one growing grid.` }),
    cells,
    safetyLine,
    el('h3', { style: 'font-size:12px;letter-spacing:.1em;text-transform:uppercase;color:var(--faint);margin:16px 0 4px', text: 'Skipped' }),
    skipped,
    iconLine,
    el('p', { class: 'hint', text: 'Wallpaper URLs from the backup are never fetched.' }),
  );
  openDialog({ title: 'Legacy import report', body, wide: true, actions: [{ label: 'Done', kind: 'primary', onClick: () => undefined }] });
}

function cell(n: string, k: string): HTMLElement {
  return el('div', { class: 'report-cell' }, el('div', { class: 'n', text: n }), el('div', { class: 'k', text: k }));
}

