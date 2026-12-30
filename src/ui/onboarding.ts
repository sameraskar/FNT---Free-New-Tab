import type { Doc } from '../types';
import { el, icon } from './dom';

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
  openSettings?: () => void;
}

/**
 * Mounts a slim, dismissible welcome bar for fresh installs only.
 * Passive on mount (writes nothing to storage) and stays gone once dismissed.
 */
export function mountOnboarding(host: HTMLElement, ctx: OnboardingCtx): HTMLElement {
  host.querySelector('.onboarding-card')?.remove();

  const bar = el('section', {
    class: 'onboarding-card onboarding-bar',
    role: 'region',
    'aria-label': 'Welcome',
  });

  const dismiss = async () => {
    try {
      localStorage.setItem(ONBOARDING_DISMISSED_KEY, '1');
    } catch {
      /* ignore */
    }
    bar.remove();
    try {
      await ctx.mutate((d) => {
        d.settings.onboardingCompleted = true;
      });
    } catch {
      /* local dismissal flag still prevents re-showing */
    }
  };

  const fileInput = el('input', {
    type: 'file',
    accept: '.html,.htm,.json,.csv,text/html,text/csv,application/json',
    hidden: true,
  });
  fileInput.addEventListener('change', async () => {
    const file = fileInput.files?.[0];
    fileInput.value = '';
    if (!file) return;
    const { openImportFilePreview } = await import('./import-preview');
    await openImportFilePreview(file, {
      getDoc: ctx.getDoc,
      replaceDoc: async (nextDoc) => {
        const nextWithDone: Doc = {
          ...nextDoc,
          settings: { ...nextDoc.settings, onboardingCompleted: true },
        };
        const ok = await ctx.replaceDoc(nextWithDone);
        if (ok) {
          try {
            localStorage.setItem(ONBOARDING_DISMISSED_KEY, '1');
          } catch {
            /* ignore */
          }
          bar.remove();
        }
        return ok;
      },
      rerenderAll: ctx.rerenderAll,
    });
  });

  const copy = el(
    'div',
    { class: 'onboarding-bar-copy' },
    el('h2', { text: 'Welcome to Free New Tab' }),
    el('p', {
      class: 'hint',
      text: 'Bring bookmarks, Bonjourr, CSV, or JSON here, or restore an Infinity New Tab backup in Settings.',
    }),
  );

  const actions = el(
    'div',
    { class: 'onboarding-bar-actions' },
    el('button', {
      class: 'btn btn-primary',
      type: 'button',
      text: 'Import bookmarks',
      onclick: () => fileInput.click(),
    }),
    ctx.openSettings
      ? el('button', {
          class: 'btn',
          type: 'button',
          text: 'Customize',
          onclick: () => ctx.openSettings?.(),
        })
      : null,
    el('button', {
      class: 'icon-btn',
      type: 'button',
      'aria-label': 'Dismiss welcome bar',
      title: 'Dismiss',
      onclick: () => void dismiss(),
    }, icon('close')),
    fileInput,
  );

  bar.append(copy, actions);
  host.prepend(bar);
  return bar;
}
