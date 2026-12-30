import { downloadText } from '../platform/index';
import {
  buildRecoveryNoteText,
  checkPassphraseStrength,
  deriveMasterKey,
} from '../sync/crypto';
import {
  SYNC_MAX_ENVELOPE_BYTES,
  type FirstSyncMode,
  type MergeReport,
  type SyncContentCounts,
  type SyncKeyMaterial,
} from '../sync/types';
import { el, openDialog, plural } from './dom';

export interface CreatePassphraseResult {
  keyMaterial: SyncKeyMaterial;
  rememberOnDevice: boolean;
}

export function openCreatePassphraseDialog(): Promise<CreatePassphraseResult | null> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (value: CreatePassphraseResult | null) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    const warning = el('p', {
      class: 'sync-warning-box',
      role: 'note',
      text: 'You create this passphrase yourself. Nobody gives it to you. Free New Tab never sees it and cannot recover it. Save it somewhere safe now. If you lose it, you will have no access to your synced and backed up data. Your local data stays, but the sync file becomes unreadable forever.',
    });

    const p1 = el('input', {
      class: 'input',
      type: 'password',
      autocomplete: 'new-password',
      'aria-label': 'New sync passphrase',
      placeholder: 'At least 12 characters',
    }) as HTMLInputElement;
    const p2 = el('input', {
      class: 'input',
      type: 'password',
      autocomplete: 'new-password',
      'aria-label': 'Repeat sync passphrase',
      placeholder: 'Type it again',
    }) as HTMLInputElement;
    const strengthEl = el('div', { class: 'hint', text: 'Use at least 12 characters.' });
    const errorEl = el('div', { class: 'error', role: 'alert' });

    const savedCb = el('input', { type: 'checkbox', class: 'cbx' }) as HTMLInputElement;
    const includeCb = el('input', { type: 'checkbox', class: 'cbx' }) as HTMLInputElement;
    const rememberCb = el('input', { type: 'checkbox', class: 'cbx' }) as HTMLInputElement;
    rememberCb.checked = false;

    const noteBtn = el('button', {
      class: 'btn',
      type: 'button',
      text: 'Download recovery note',
      onclick: () => {
        const text = buildRecoveryNoteText({
          includePassphrase: includeCb.checked,
          passphrase: includeCb.checked ? p1.value : undefined,
        });
        downloadText('free-new-tab-sync-recovery-note.txt', text, 'text/plain;charset=utf-8');
      },
    });

    let createBtn: HTMLButtonElement | null = null;
    const updateState = () => {
      const s = checkPassphraseStrength(p1.value);
      strengthEl.textContent = `${s.level.toUpperCase()}: ${s.hint}`;
      strengthEl.dataset.strength = s.level;
      const matches = p1.value.length > 0 && p1.value === p2.value;
      if (createBtn) createBtn.disabled = !(s.ok && matches && savedCb.checked);
      if (p2.value.length > 0 && !matches) errorEl.textContent = 'Passphrases do not match.';
      else errorEl.textContent = '';
    };
    p1.addEventListener('input', updateState);
    p2.addEventListener('input', updateState);
    savedCb.addEventListener('change', updateState);

    const body = el(
      'div',
      {},
      warning,
      el('div', { class: 'field' }, el('label', { text: 'Sync passphrase' }), p1, strengthEl),
      el('div', { class: 'field' }, el('label', { text: 'Repeat passphrase' }), p2),
      el('label', { class: 'sync-check-row' },
        savedCb,
        el('span', { text: 'I have saved this passphrase somewhere safe' })),
      el('label', { class: 'sync-check-row' },
        includeCb,
        el('span', { text: 'Include the passphrase in the downloaded recovery note (off by default)' })),
      el('div', { style: 'margin:8px 0 12px' }, noteBtn),
      el('label', { class: 'sync-check-row' },
        rememberCb,
        el('span', { text: 'Remember on this device (warning: anyone with this browser profile can then sync without entering the passphrase)' })),
      errorEl,
    );

    const dialog = openDialog({
      title: 'Create sync passphrase',
      wide: true,
      body,
      actions: [
        { label: 'Cancel', kind: 'ghost', onClick: () => done(null) },
        {
          label: 'Create',
          kind: 'primary',
          onClick: async () => {
            const s = checkPassphraseStrength(p1.value);
            if (!s.ok) {
              errorEl.textContent = s.hint;
              return false;
            }
            if (p1.value !== p2.value) {
              errorEl.textContent = 'Passphrases do not match.';
              return false;
            }
            if (!savedCb.checked) {
              errorEl.textContent = 'Confirm that you have saved your passphrase first.';
              return false;
            }
            const keyMaterial = await deriveMasterKey(p1.value);
            done({ keyMaterial, rememberOnDevice: rememberCb.checked });
            return true;
          },
        },
      ],
      onClose: () => done(null),
    });

    createBtn = [...dialog.root.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.textContent === 'Create',
    ) ?? null;
    updateState();
  });
}

export interface UnlockPassphraseResult {
  passphrase: string;
  rememberOnDevice: boolean;
  verifiedKey?: SyncKeyMaterial;
}

export function openUnlockPassphraseDialog(opts: {
  note?: string;
  requireConfirm?: boolean;
  onVerifyFile?: (text: string, passphrase: string) => Promise<{ ok: true; keyMaterial?: SyncKeyMaterial } | { ok: false; error: string }>;
} = {}): Promise<UnlockPassphraseResult | null> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (value: UnlockPassphraseResult | null) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    const warning = el('p', {
      class: 'sync-warning-box',
      role: 'note',
      text: opts.note ?? 'Enter the sync passphrase you created. Free New Tab never sees it and cannot recover it if lost.',
    });
    const input = el('input', {
      class: 'input',
      type: 'password',
      autocomplete: 'current-password',
      'aria-label': 'Sync passphrase',
    }) as HTMLInputElement;
    const confirmInput = opts.requireConfirm
      ? (el('input', {
          class: 'input',
          type: 'password',
          autocomplete: 'current-password',
          'aria-label': 'Confirm sync passphrase',
          'data-role': 'unlock-confirm',
        }) as HTMLInputElement)
      : null;

    let verifyState: 'none' | 'reading' | 'ready' | 'error' = 'none';
    let verifyFileText: string | null = null;
    let verifyError: string | null = null;
    let verifySeq = 0;
    const verifyStatus = el('div', { class: 'hint', style: 'margin-top:4px', text: '' });
    const verifyInput = opts.onVerifyFile
      ? (el('input', {
          type: 'file',
          accept: '.json,application/json',
          'aria-label': 'Verify against existing sync file',
          'data-role': 'unlock-verify-file',
        }) as HTMLInputElement)
      : null;
    if (verifyInput) {
      verifyInput.addEventListener('change', async () => {
        const seq = ++verifySeq;
        const file = verifyInput.files?.[0];
        if (!file) {
          verifyState = 'none';
          verifyFileText = null;
          verifyError = null;
          verifyStatus.textContent = '';
          return;
        }
        // Enforce size cap and block Unlock while reading or on read error.
        if (typeof file.size === 'number' && file.size > SYNC_MAX_ENVELOPE_BYTES) {
          verifyState = 'error';
          verifyFileText = null;
          verifyError = 'Selected sync file exceeds the 16 MB safety limit.';
          verifyStatus.textContent = verifyError;
          return;
        }
        verifyState = 'reading';
        verifyFileText = null;
        verifyError = null;
        verifyStatus.textContent = `Reading ${file.name}...`;
        try {
          const text = await file.text();
          if (seq !== verifySeq) return;
          verifyFileText = text;
          verifyState = 'ready';
          verifyStatus.textContent = `Selected: ${file.name}`;
        } catch {
          if (seq !== verifySeq) return;
          verifyState = 'error';
          verifyFileText = null;
          verifyError = 'Could not read the selected sync file. Choose a readable file or clear the selection.';
          verifyStatus.textContent = verifyError;
        }
      });
    }

    const rememberCb = el('input', { type: 'checkbox', class: 'cbx' }) as HTMLInputElement;
    rememberCb.checked = false;
    const errorEl = el('div', { class: 'error', role: 'alert' });

    const fields: HTMLElement[] = [
      warning,
      el('div', { class: 'field' }, el('label', { text: 'Passphrase' }), input),
    ];
    if (confirmInput) {
      fields.push(el('div', { class: 'field' }, el('label', { text: 'Confirm passphrase' }), confirmInput));
    }
    if (verifyInput) {
      fields.push(
        el('div', { class: 'field' },
          el('label', { text: 'Verify against existing sync file (optional)' }),
          verifyInput,
          verifyStatus),
      );
    }
    fields.push(
      el('label', { class: 'sync-check-row' },
        rememberCb,
        el('span', { text: 'Remember on this device (anyone with this browser profile can then sync)' })),
      errorEl,
    );

    openDialog({
      title: 'Unlock sync passphrase',
      body: el('div', {}, ...fields),
      actions: [
        { label: 'Cancel', kind: 'ghost', onClick: () => done(null) },
        {
          label: 'Unlock',
          kind: 'primary',
          onClick: async () => {
            if (!input.value) {
              errorEl.textContent = 'Enter your passphrase.';
              return false;
            }
            if (confirmInput && confirmInput.value !== input.value) {
              errorEl.textContent = 'Passphrases do not match. Check your spelling and try again.';
              return false;
            }
            let verifiedKey: SyncKeyMaterial | undefined;
            if (verifyState === 'reading') {
              errorEl.textContent = 'Still reading the selected sync file. Wait a moment and try again.';
              return false;
            }
            if (verifyState === 'error') {
              errorEl.textContent = verifyError ?? 'Could not read the selected sync file. Choose a readable file or clear the selection.';
              return false;
            }
            if (verifyState === 'ready' && verifyFileText !== null && opts.onVerifyFile) {
              const checked = await opts.onVerifyFile(verifyFileText, input.value);
              if (!checked.ok) {
                errorEl.textContent = checked.error;
                return false;
              }
              verifiedKey = checked.keyMaterial;
            }
            done({
              passphrase: input.value,
              rememberOnDevice: rememberCb.checked,
              ...(verifiedKey ? { verifiedKey } : {}),
            });
            return true;
          },
        },
      ],
      onClose: () => done(null),
    });
  });
}

export function openMergeReportDialog(report: MergeReport): void {
  const cell = (n: number, label: string) =>
    el('div', { class: 'report-cell' }, el('div', { class: 'n', text: String(n) }), el('div', { class: 'k', text: label }));

  const grid = el(
    'div',
    { class: 'report-grid' },
    cell(report.added, 'Added'),
    cell(report.updated, 'Updated'),
    cell(report.deleted, 'Deleted'),
    cell(report.conflictsKeptLocal, 'Conflicts kept local'),
    cell(report.conflictsKeptRemote, 'Conflicts kept remote'),
  );

  const list = el('ul', { class: 'report-skipped import-skip-list' });
  if (report.conflicts.length === 0) {
    list.append(el('li', { text: 'No conflicts.' }));
  } else {
    for (const c of report.conflicts) {
      list.append(el('li', { text: `${c.kind} "${c.label}" (kept ${c.kept}): ${c.reason}` }));
    }
  }

  openDialog({
    title: 'Sync merge report',
    lede: `Completed ${new Date(report.at).toLocaleString()}. Wallpapers sync up to 1.5 MB; larger images stay local.`,
    wide: true,
    body: el('div', {}, grid, el('h3', { style: 'font-size:12px;letter-spacing:.1em;text-transform:uppercase;color:var(--faint);margin:14px 0 4px', text: 'Conflicts' }), list),
    actions: [{ label: 'Done', kind: 'primary', onClick: () => undefined }],
  });
}

export interface FirstSyncChoiceOptions {
  localCounts: SyncContentCounts;
  remoteCounts: SyncContentCounts;
  defaultChoice: FirstSyncMode;
  starterOnly: boolean;
  scope?: 'all' | 'bookmarks';
}

function formatCountsSummary(counts: SyncContentCounts, scope: 'all' | 'bookmarks', starterOnly = false): string {
  if (scope === 'bookmarks') {
    return plural(counts.bookmarks ?? 0, 'bookmark item');
  }
  if (starterOnly) {
    return `${plural(counts.dials, 'starter dial')}`;
  }
  const parts: string[] = [];
  if (counts.dials > 0) parts.push(plural(counts.dials, 'dial'));
  if (counts.folders > 0) parts.push(plural(counts.folders, 'folder'));
  if (counts.notes > 0) parts.push(plural(counts.notes, 'note'));
  if (counts.todos > 0) parts.push(plural(counts.todos, 'to-do'));
  if (counts.weatherCities > 0) parts.push(plural(counts.weatherCities, 'weather city', 'weather cities'));
  if ((counts.bookmarks ?? 0) > 0) parts.push(plural(counts.bookmarks ?? 0, 'bookmark item'));
  return parts.length > 0 ? parts.join(', ') : 'no saved items';
}

export function openFirstSyncChoiceDialog(opts: FirstSyncChoiceOptions): Promise<FirstSyncMode | null> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (value: FirstSyncMode | null) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    const scope = opts.scope ?? 'all';
    const isBookmarks = scope === 'bookmarks';
    let selected: FirstSyncMode = opts.defaultChoice;
    let step: 'choose' | 'confirm-replace' = 'choose';

    const localSummary = formatCountsSummary(opts.localCounts, scope, opts.starterOnly);
    const remoteSummary = formatCountsSummary(opts.remoteCounts, scope, false);

    const body = el('div', { 'data-role': 'first-sync-body', 'data-step': 'choose' });
    let dialogHandle: { close: () => void; root: HTMLElement } | null = null;

    const renderStep = () => {
      body.dataset.step = step;
      body.replaceChildren();
      const actionsBar = dialogHandle?.root.querySelector<HTMLElement>('.dialog-actions') ?? null;

      if (step === 'choose') {
        const intro = el('p', {
          class: 'hint',
          style: 'margin:0 0 12px;line-height:1.55',
          text: isBookmarks
            ? `This browser has ${localSummary}. Your synced copy has ${remoteSummary}. Choose how to combine them on this first connection.`
            : `This browser has ${localSummary}. Your synced copy has ${remoteSummary}. Choose how to connect on this first sync.`,
        });

        const starterNote = opts.starterOnly && !isBookmarks
          ? el('p', {
              class: 'sync-warning-box',
              role: 'note',
              text: 'This browser currently has only the default starter dials. Replacing this browser with your synced copy is selected by default.',
            })
          : null;

        const mergeRadio = el('input', {
          type: 'radio',
          name: 'first-sync-mode',
          value: 'merge',
          checked: selected === 'merge',
        }) as HTMLInputElement;
        mergeRadio.checked = selected === 'merge';
        const replaceRadio = el('input', {
          type: 'radio',
          name: 'first-sync-mode',
          value: 'replace',
          checked: selected === 'replace',
        }) as HTMLInputElement;
        replaceRadio.checked = selected === 'replace';

        const mergeLabel = el('label', { class: `sync-choice-card${selected === 'merge' ? ' is-active' : ''}` },
          mergeRadio,
          el('span', {},
            el('strong', { text: 'Merge (keep both)' }),
            el('span', {
              class: 'hint',
              style: 'display:block;margin-top:2px',
              text: isBookmarks
                ? 'Combine bookmarks from this browser and the synced copy. Nothing is deleted.'
                : 'Combine items from this browser and the synced copy. Nothing is deleted.',
            })));

        const replaceLabel = el('label', { class: `sync-choice-card${selected === 'replace' ? ' is-active' : ''}` },
          replaceRadio,
          el('span', {},
            el('strong', { text: isBookmarks ? "Replace this browser's bookmarks with the synced copy" : 'Replace this browser with the synced copy' }),
            el('span', {
              class: 'hint',
              style: 'display:block;margin-top:2px',
              text: isBookmarks
                ? "Replace this browser's bookmarks with the exact synced bookmark tree."
                : 'Local dials, folders, notes, to-dos and settings become the exact synced copy. You can undo right after.',
            })));

        const syncActiveClass = () => {
          mergeLabel.classList.toggle('is-active', selected === 'merge');
          replaceLabel.classList.toggle('is-active', selected === 'replace');
        };
        mergeRadio.addEventListener('change', () => {
          if (mergeRadio.checked) { selected = 'merge'; syncActiveClass(); }
        });
        replaceRadio.addEventListener('change', () => {
          if (replaceRadio.checked) { selected = 'replace'; syncActiveClass(); }
        });

        const group = el('div', {
          class: 'sync-choice-list',
          role: 'radiogroup',
          'aria-label': 'First sync mode',
        }, mergeLabel, replaceLabel);

        body.append(intro, ...(starterNote ? [starterNote] : []), group);

        if (actionsBar) {
          actionsBar.replaceChildren(
            el('button', {
              class: 'btn',
              type: 'button',
              text: 'Cancel',
              onclick: () => { done(null); dialogHandle?.close(); },
            }),
            el('button', {
              class: 'btn btn-primary',
              type: 'button',
              text: 'Continue',
              onclick: () => {
                if (selected === 'merge') {
                  done('merge');
                  dialogHandle?.close();
                } else {
                  step = 'confirm-replace';
                  renderStep();
                }
              },
            }),
          );
        }
        return;
      }

      // Step 2: Explicit confirm step naming what will be removed locally, with counts.
      const removeList = el('ul', { class: 'report-skipped', 'data-role': 'replace-remove-counts' });
      if (isBookmarks) {
        removeList.append(el('li', { text: `${plural(opts.localCounts.bookmarks ?? 0, 'local bookmark item')} will be replaced by ${plural(opts.remoteCounts.bookmarks ?? 0, 'synced bookmark item')}.` }));
      } else {
        if (opts.starterOnly) {
          removeList.append(el('li', { text: `${plural(opts.localCounts.dials, 'default starter dial')}` }));
        } else {
          removeList.append(
            el('li', { text: plural(opts.localCounts.dials, 'dial') }),
            el('li', { text: plural(opts.localCounts.folders, 'folder') }),
            el('li', { text: plural(opts.localCounts.notes, 'note') }),
            el('li', { text: plural(opts.localCounts.todos, 'to-do') }),
          );
          if (opts.localCounts.weatherCities > 0) {
            removeList.append(el('li', { text: plural(opts.localCounts.weatherCities, 'weather city', 'weather cities') }));
          }
          if ((opts.localCounts.bookmarks ?? 0) > 0) {
            removeList.append(el('li', { text: plural(opts.localCounts.bookmarks ?? 0, 'local bookmark item') }));
          }
        }
        removeList.append(el('li', { text: 'Local layout, theme and synced settings will match the synced copy.' }));
      }

      body.append(
        el('div', { class: 'sync-warning-box', role: 'alert' },
          el('strong', { text: isBookmarks ? 'Confirm replacing local bookmarks' : 'Confirm replacing this browser' }),
          el('p', {
            style: 'margin:6px 0 4px',
            text: isBookmarks
              ? 'This will replace your current browser bookmarks with the synced copy:'
              : 'This will remove the following local data on this browser and replace it with the synced copy:',
          }),
          removeList,
          el('p', {
            style: 'margin:8px 0 0',
            text: isBookmarks
              ? 'Your synced file is not modified.'
              : 'You can undo right after from the undo toast or Settings to restore this local copy.',
          })),
      );

      if (actionsBar) {
        actionsBar.replaceChildren(
          el('button', {
            class: 'btn',
            type: 'button',
            text: 'Back',
            onclick: () => {
              step = 'choose';
              renderStep();
            },
          }),
          el('button', {
            class: 'btn',
            type: 'button',
            text: 'Cancel',
            onclick: () => { done(null); dialogHandle?.close(); },
          }),
          el('button', {
            class: 'btn btn-danger',
            type: 'button',
            text: isBookmarks ? 'Replace bookmarks' : 'Replace this browser',
            onclick: () => {
              done('replace');
              dialogHandle?.close();
            },
          }),
        );
        actionsBar.querySelector<HTMLElement>('.btn-danger')?.focus();
      }
    };

    dialogHandle = openDialog({
      title: isBookmarks ? 'First bookmarks sync: merge or replace?' : 'First sync: merge or replace?',
      body,
      actions: [{ label: 'Cancel', kind: 'ghost', onClick: () => done(null) }],
      onClose: () => done(null),
    });
    renderStep();
  });
}
