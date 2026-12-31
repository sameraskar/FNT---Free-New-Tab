import type { Doc } from '../../types';
import { el } from '../dom';

export interface PanelRendererCtx {
  getDoc: () => Doc;
  mutate: (fn: (doc: Doc) => void, message?: string) => Promise<void>;
  body: HTMLElement;
  rerender: () => void;
  isActive?: () => boolean;
  onCleanup?: (fn: () => void) => void;
}

export function panelRow(
  title: string,
  sub: string | null,
  onClick: () => void,
  iconSrc?: string | null,
  trailing?: HTMLElement,
): HTMLElement {
  const mainBtn = el('button', { class: 'list-row-btn', type: 'button', onclick: onClick });
  if (iconSrc) {
    const img = el('img', { class: 'row-icon', src: iconSrc, alt: '', decoding: 'async' });
    img.addEventListener('error', () => img.remove());
    mainBtn.append(img);
  } else {
    mainBtn.append(el('span', { class: 'row-icon', style: 'background:rgba(255,255,255,.08);border-radius:50%' }));
  }
  mainBtn.append(
    el('span', { class: 'row-main' },
      el('span', { class: 'row-title', text: title }),
      sub ? el('span', { class: 'row-sub', text: sub }) : null),
  );
  return el('div', { class: 'list-row', role: 'listitem' }, mainBtn, trailing ?? null);
}
