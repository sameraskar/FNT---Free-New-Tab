import type { Doc, Settings } from '../types';
import { BUILTIN_ENGINES } from '../data/engines';
import { GRADIENTS, PRESETS, averageColorForWallpaper } from './wallpaper';
import { openImportFilePreview } from './import-preview';
import { el } from './dom';

export const ONBOARDING_DISMISSED_KEY = 'fnt.onboardingDismissed';

export function shouldShowOnboarding(doc: Doc, isFreshInstall: boolean, storage?: Storage | null): boolean {
  if (!isFreshInstall) return false;
  if (doc.settings.onboardingCompleted === true) return false;
  const s = storage !== undefined
    ? storage
    : (() => {
        try {
          return (globalThis as { localStorage?: Storage }).localStorage ?? null;
        } catch {
          return null;
        }
      })();
  if (s) {
    try {
      if (s.getItem(ONBOARDING_DISMISSED_KEY) === '1') return false;
    } catch {
      /* ignore */
    }
  }
  return true;
}

export interface OnboardingCtx {
  getDoc: () => Doc;
  mutate: (fn: (doc: Doc) => void, message?: string) => Promise<void>;
  replaceDoc: (doc: Doc) => Promise<boolean>;
  rerenderAll: () => void;
}

/**
 * Mounts a skippable 3-step onboarding card for fresh installs only.
 * Uses <section role="region"> and <h2> (never <h1> or a modal .dialog) so it
 * stays lightweight and non-blocking. Passive mount performs zero storage writes.
 */
export function mountOnboarding(host: HTMLElement, ctx: OnboardingCtx): HTMLElement {
  host.querySelector('.onboarding-card')?.remove();
  let step = 0;

  const card = el('section', {
    class: 'onboarding-card',
    role: 'region',
    'aria-label': 'Welcome setup',
  });

  const dismiss = async () => {
    try {
      localStorage.setItem(ONBOARDING_DISMISSED_KEY, '1');
    } catch {
      /* ignore */
    }
    card.remove();
    try {
      await ctx.mutate((d) => {
        d.settings.onboardingCompleted = true;
      });
    } catch {
      /* local dismissal flag still prevents re-showing */
    }
  };

  const render = () => {
    const s = ctx.getDoc().settings;
    const stepTitles = [
      'Step 1 of 3: Bring your links',
      'Step 2 of 3: Layout basics',
      'Step 3 of 3: Search and wallpaper',
    ];
    const progress = el('div', { class: 'onboarding-progress', 'aria-hidden': 'true' });
    for (let i = 0; i < 3; i += 1) {
      progress.append(el('span', { class: `onboarding-dot${i === step ? ' is-active' : i < step ? ' is-done' : ''}` }));
    }

    const header = el(
      'div',
      { class: 'onboarding-head' },
      el('div', {},
        el('div', { class: 'onboarding-step-label', text: stepTitles[step] }),
        el('h2', {
          text: step === 0
            ? 'Start with your bookmarks or dials'
            : step === 1
              ? 'Tune how your grid looks'
              : 'Pick search and background',
        })),
      progress,
    );

    const content = el('div', { class: 'onboarding-body' });

    if (step === 0) {
      const fileInput = el('input', {
        type: 'file',
        accept: '.html,.htm,.json,.csv,text/html,text/csv,application/json',
        hidden: true,
      });
      fileInput.addEventListener('change', async () => {
        const file = fileInput.files?.[0];
        fileInput.value = '';
        if (!file) return;
        await openImportFilePreview(file, {
          getDoc: ctx.getDoc,
          replaceDoc: ctx.replaceDoc,
          rerenderAll: ctx.rerenderAll,
        });
      });
      content.append(
        el('p', {
          class: 'hint',
          text: 'Import Netscape bookmarks HTML, Bonjourr JSON, CSV, or a JSON dial list. You will see a full preview before anything is saved.',
        }),
        el('div', { class: 'onboarding-inline-actions' },
          el('button', {
            class: 'btn',
            type: 'button',
            text: 'Choose import file',
            onclick: () => fileInput.click(),
          }),
          fileInput),
      );
    } else if (step === 1) {
      const styleGroup = el('div', { class: 'style-choice', role: 'radiogroup', 'aria-label': 'Onboarding dial style' });
      const styleBtn = (id: Settings['dialStyle'], label: string) => el('button', {
        class: `style-option${s.dialStyle === id ? ' is-active' : ''}`,
        type: 'button',
        role: 'radio',
        'aria-checked': String(s.dialStyle === id),
        text: label,
        onclick: async () => {
          await ctx.mutate((d) => { d.settings.dialStyle = id; });
          render();
        },
      });
      styleGroup.append(styleBtn('icon', 'Icon only'), styleBtn('boxed', 'Boxed'));

      const colsInput = el('input', {
        type: 'range',
        min: '3',
        max: '10',
        step: '1',
        value: String(s.columns),
        'aria-label': 'Columns',
      });
      const colsVal = el('span', { class: 'row-sub', text: String(s.columns) });
      colsInput.addEventListener('input', () => { colsVal.textContent = colsInput.value; });
      colsInput.addEventListener('change', () => {
        void ctx.mutate((d) => { d.settings.columns = Number(colsInput.value); });
      });

      const labelsBtn = el('button', {
        class: 'toggle',
        type: 'button',
        role: 'switch',
        'aria-checked': String(s.showLabels),
        'aria-label': 'Show dial labels',
        onclick: async () => {
          await ctx.mutate((d) => { d.settings.showLabels = !d.settings.showLabels; });
          render();
        },
      });

      content.append(
        styleGroup,
        el('div', { class: 'setting-row' },
          el('span', { text: 'Columns' }),
          el('div', { class: 'control' }, colsInput, colsVal)),
        el('div', { class: 'setting-row' },
          el('span', { text: 'Show dial labels' }),
          labelsBtn),
      );
    } else {
      const engineSelect = el('select', { class: 'select', 'aria-label': 'Default search engine' });
      for (const engine of BUILTIN_ENGINES) {
        engineSelect.append(el('option', { value: engine.id, text: engine.name }));
      }
      engineSelect.value = s.searchEngineId;
      engineSelect.addEventListener('change', () => {
        void ctx.mutate((d) => { d.settings.searchEngineId = engineSelect.value; });
      });

      const swatches = el('div', { class: 'swatches' });
      for (const preset of PRESETS.slice(0, 4)) {
        swatches.append(el('button', {
          class: 'swatch',
          type: 'button',
          title: preset.name,
          'aria-label': `Preset ${preset.name}`,
          'aria-pressed': String(s.wallpaper.mode === 'preset' && s.wallpaper.presetId === preset.id),
          style: `background:${preset.swatch};width:40px;height:28px`,
          onclick: async () => {
            await ctx.mutate((d) => {
              d.settings.wallpaper.mode = 'preset';
              d.settings.wallpaper.presetId = preset.id;
              d.settings.wallpaper.avgColor = preset.avgColor;
            });
            render();
          },
        }));
      }
      for (const g of GRADIENTS.slice(0, 2)) {
        swatches.append(el('button', {
          class: 'swatch',
          type: 'button',
          title: g.name,
          'aria-label': `Gradient ${g.name}`,
          'aria-pressed': String(s.wallpaper.mode === 'gradient' && s.wallpaper.gradientId === g.id),
          style: `background:${g.css};width:40px;height:28px`,
          onclick: async () => {
            await ctx.mutate((d) => {
              d.settings.wallpaper.mode = 'gradient';
              d.settings.wallpaper.gradientId = g.id;
              d.settings.wallpaper.avgColor = averageColorForWallpaper(d.settings.wallpaper);
            });
            render();
          },
        }));
      }

      content.append(
        el('div', { class: 'field' }, el('label', { text: 'Search engine' }), engineSelect),
        el('div', { class: 'setting-row setting-row-stack' }, el('span', { text: 'Wallpaper' }), swatches),
      );
    }

    const actions = el(
      'div',
      { class: 'onboarding-actions' },
      el('button', { class: 'btn', type: 'button', text: 'Skip', onclick: () => void dismiss() }),
      el('div', { class: 'onboarding-nav' },
        step > 0
          ? el('button', { class: 'btn', type: 'button', text: 'Back', onclick: () => { step -= 1; render(); } })
          : null,
        step < 2
          ? el('button', { class: 'btn btn-primary', type: 'button', text: 'Next', onclick: () => { step += 1; render(); } })
          : el('button', { class: 'btn btn-primary', type: 'button', text: 'Finish', onclick: () => void dismiss() })),
    );

    card.replaceChildren(header, content, actions);
  };

  render();
  host.prepend(card);
  return card;
}
