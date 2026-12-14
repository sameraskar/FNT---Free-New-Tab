import { el, openDialog } from './dom';

export interface RecoveryOptions {
  /** The validation error, in plain words, as reported by the store. */
  error: string;
  /** Set when the copy could not be kept; Start fresh then needs a download first. */
  preserveError?: string | null;
  /** Downloads a copy of the user's data; resolves true when a copy reached the user. */
  onDownload: () => Promise<boolean>;
  onRetry: () => void;
  onStartFresh: () => void;
}

/**
 * Shown instead of the grid when something is stored but cannot be read. The
 * page stays read-only: nothing is written over the stored document from here.
 */
export function showRecoveryScreen(opts: RecoveryOptions): void {
  document.querySelector('.recovery-screen')?.remove();
  const button = (label: string, cls: string, handler: () => void) =>
    el('button', { class: cls, type: 'button', text: label, onclick: handler });

  // Start fresh is blocked until a copy of the data exists in the user's hands:
  // either the kept copy from storage, or, when that copy could not be made,
  // the boot snapshot downloaded on the spot.
  let copyInHand = !opts.preserveError;
  const status = el('p', {
    class: 'hint',
    text: opts.preserveError
      ? `A copy of the saved data could not be kept: ${opts.preserveError} Start fresh stays paused until you have downloaded a copy below.`
      : 'A copy of the saved data was kept before this screen appeared. Download that copy to keep it safe, try again, or start fresh.',
  });

  const startFresh = async () => {
    if (!copyInHand) {
      copyInHand = await opts.onDownload();
      if (!copyInHand) {
        status.textContent = 'No copy of your data could be made, so Start fresh stays paused. Try again, or use Try again later.';
        return;
      }
    }
    confirmStartFresh(opts.onStartFresh);
  };

  const screen = el(
    'section',
    { class: 'recovery-screen', role: 'alert' },
    el('h2', { text: 'Your saved data could not be read' }),
    el('p', {
      class: 'recovery-lede',
      text: `Free New Tab found your saved page but could not read it: ${opts.error} Nothing has been deleted, and nothing will be saved over it.`,
    }),
    status,
    el(
      'div',
      { class: 'recovery-actions' },
      button('Download the saved data', 'btn btn-primary', () => {
        void Promise.resolve(opts.onDownload()).then((saved) => {
          if (saved && opts.preserveError) {
            copyInHand = true;
            status.textContent = 'A copy has been downloaded. Start fresh is available again if you want it.';
          }
        });
      }),
      button('Try again', 'btn', opts.onRetry),
      button('Start fresh', 'btn', () => void startFresh()),
    ),
  );

  const grid = document.getElementById('grid');
  if (grid) grid.replaceChildren(screen);
  else document.body.append(screen);
  screen.querySelector('button')?.focus();
}

function confirmStartFresh(onConfirm: () => void): void {
  openDialog({
    title: 'Start fresh?',
    lede: 'This replaces the saved page with a new, empty one. The copy kept for you stays in storage and can still be downloaded afterwards.',
    actions: [
      { label: 'Keep my data', kind: 'ghost', onClick: () => undefined },
      {
        label: 'Start fresh',
        kind: 'danger',
        onClick: () => {
          onConfirm();
        },
      },
    ],
  });
}

export interface LoadFailedOptions {
  message: string;
  onRetry: () => void;
}

/**
 * Shown when the authoritative read failed for a transient reason (a storage
 * error, not a validation failure). The snapshot stays on screen, but every
 * write is refused until the authoritative document loads.
 */
export function showLoadFailedBanner(opts: LoadFailedOptions): void {
  document.querySelector('.load-failed')?.remove();
  const banner = el(
    'div',
    { class: 'load-failed', role: 'alert' },
    el('span', {
      text: `${opts.message} Changes are paused until your saved data loads, so nothing can overwrite it in the meantime.`,
    }),
    el('button', { class: 'btn', type: 'button', text: 'Try again', onclick: opts.onRetry }),
  );
  document.body.append(banner);
}

export function clearLoadFailedBanner(): void {
  document.querySelector('.load-failed')?.remove();
}
