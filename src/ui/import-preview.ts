import type { Doc } from '../types';
import {
  MAX_IMPORTER_BYTES,
  commitImport,
  detectAndParseImport,
  previewImport,
  type ImportSourceKind,
  type ParsedImport,
} from '../data/importers';
import { el, openDialog, plural, toast } from './dom';
import { resizeIconDataUrl } from './wallpaper';

const SOURCE_LABELS: Record<ImportSourceKind, string> = {
  netscape: 'Netscape bookmarks HTML',
  bonjourr: 'Bonjourr JSON',
  csv: 'CSV dial list',
  json: 'JSON dial list',
  legacy: 'Infinity New Tab backup',
  collection: 'Dial collection',
};

const SKIP_REASON_LABELS: Record<string, string> = {
  duplicate: 'Duplicate',
  'unsafe-url': 'Unsupported link',
  'icon-rejected': 'Icon skipped',
  'icon-too-large': 'Icon too large',
  'invalid-entry': 'Invalid entry',
};

export interface ImportPreviewCtx {
  getDoc: () => Doc;
  replaceDoc: (doc: Doc) => Promise<boolean>;
  rerenderAll: () => void;
  onAfterImport?: () => void;
}

export async function readTextWithImporterCap(file: File): Promise<string | null> {
  if (file.size > MAX_IMPORTER_BYTES) {
    const mb = (file.size / (1024 * 1024)).toFixed(1);
    const maxMb = (MAX_IMPORTER_BYTES / (1024 * 1024)).toFixed(0);
    openDialog({
      title: 'File too large',
      lede: `That file is ${mb} MB. Bookmark and dial imports are limited to ${maxMb} MB.`,
      actions: [{ label: 'Close', kind: 'ghost', onClick: () => undefined }],
    });
    return null;
  }
  return file.text();
}

export async function openImportFilePreview(file: File, ctx: ImportPreviewCtx): Promise<void> {
  const text = await readTextWithImporterCap(file);
  if (text === null) return;
  const parsed = detectAndParseImport(text, file.name);
  if (!parsed.ok) {
    openDialog({
      title: 'Could not read import file',
      lede: parsed.error,
      actions: [{ label: 'Close', kind: 'ghost', onClick: () => undefined }],
    });
    return;
  }
  openImportPreviewDialog(parsed, ctx);
}

export function openImportPreviewDialog(parsed: ParsedImport, ctx: ImportPreviewCtx): void {
  let mode: 'merge' | 'replace' = 'merge';
  const summaryHost = el('div', { class: 'import-preview-summary' });
  const skipList = el('ul', { class: 'report-skipped import-skip-list' });

  const renderStats = () => {
    const preview = previewImport(parsed, ctx.getDoc(), mode);
    const statItems: HTMLElement[] = [
      statCell(String(preview.dialsToAdd), 'Dials to add'),
      statCell(String(preview.foldersToAdd), 'Folders to add'),
      statCell(String(preview.duplicatesSkipped), 'Duplicates skipped'),
    ];
    if (preview.unsafeUrlsDropped > 0) {
      statItems.push(statCell(String(preview.unsafeUrlsDropped), 'Unsupported links'));
    }
    if (preview.iconsDropped > 0) {
      statItems.push(statCell(String(preview.iconsDropped), 'Icons skipped'));
    }
    if (preview.protoKeysStripped > 0) {
      statItems.push(statCell(String(preview.protoKeysStripped), 'Unsafe keys removed'));
    }
    const cells = el('div', { class: 'report-grid' }, ...statItems);
    summaryHost.replaceChildren(
      el('p', { class: 'hint', text: `Detected format: ${SOURCE_LABELS[preview.source]} (${plural(preview.dialsFound, 'dial')} in file).` }),
      cells,
    );

    skipList.replaceChildren();
    if (preview.skipped.length === 0) {
      skipList.append(el('li', { text: 'Nothing skipped.' }));
    } else {
      for (const item of preview.skipped.slice(0, 50)) {
        const label = SKIP_REASON_LABELS[item.reason] ?? item.reason;
        skipList.append(el('li', { text: `${label}: ${item.detail}` }));
      }
      if (preview.skipped.length > 50) {
        skipList.append(el('li', { text: `And ${plural(preview.skipped.length - 50, 'more skipped item')}.` }));
      }
    }
  };

  const modeGroup = el('div', { class: 'style-choice', role: 'radiogroup', 'aria-label': 'Import mode' });
  const makeModeBtn = (value: 'merge' | 'replace', label: string, hint: string) => {
    const btn = el(
      'button',
      {
        class: `style-option${mode === value ? ' is-active' : ''}`,
        type: 'button',
        role: 'radio',
        'aria-checked': String(mode === value),
        onclick: () => {
          mode = value;
          modeGroup.querySelectorAll('.style-option').forEach((node) => {
            const active = node === btn;
            node.classList.toggle('is-active', active);
            node.setAttribute('aria-checked', String(active));
          });
          renderStats();
        },
      },
      el('span', {}, el('span', { style: 'display:block', text: label }), el('span', { class: 'hint', text: hint })),
    );
    return btn;
  };
  modeGroup.append(
    makeModeBtn('merge', 'Merge', 'Keep existing dials and skip duplicate URLs'),
    makeModeBtn('replace', 'Replace', 'Replace current dials and folders with this file'),
  );
  modeGroup.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight' && e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    const radios = [...modeGroup.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
    const idx = radios.indexOf(document.activeElement as HTMLButtonElement);
    if (idx < 0 || radios.length < 2) return;
    e.preventDefault();
    const delta = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : -1;
    const next = radios[(idx + delta + radios.length) % radios.length];
    next.focus();
    next.click();
  });

  renderStats();

  const body = el(
    'div',
    {},
    el('div', { class: 'setting-row setting-row-stack' }, el('div', { text: 'How to import' }), modeGroup),
    summaryHost,
    el('h3', { style: 'font-size:12px;letter-spacing:.1em;text-transform:uppercase;color:var(--faint);margin:14px 0 4px', text: 'Skip reasons' }),
    skipList,
    el('p', { class: 'hint', style: 'margin-top:10px', text: 'Nothing is saved until you click Import. Only http and https links are allowed.' }),
  );

  openDialog({
    title: 'Preview import',
    body,
    wide: true,
    actions: [
      { label: 'Cancel', kind: 'ghost', onClick: () => undefined },
      {
        label: 'Import',
        kind: 'primary',
        onClick: async () => {
          const { doc: next, preview } = await commitImport(parsed, ctx.getDoc(), mode, resizeIconDataUrl);
          const ok = await ctx.replaceDoc(next);
          if (!ok) return false;
          ctx.rerenderAll();
          ctx.onAfterImport?.();
          toast(`Imported ${plural(preview.dialsToAdd, 'dial')} (${plural(preview.duplicatesSkipped, 'duplicate')} skipped)`);
          return true;
        },
      },
    ],
  });
}

function statCell(n: string, k: string): HTMLElement {
  return el('div', { class: 'report-cell' }, el('div', { class: 'n', text: n }), el('div', { class: 'k', text: k }));
}
