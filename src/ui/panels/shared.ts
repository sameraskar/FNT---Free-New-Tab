import type { Doc } from '../../types';
import { el } from '../dom';

export interface PanelRendererCtx {
  getDoc: () => Doc;
  mutate: (fn: (doc: Doc) => void, message?: string) => Promise<void>;
  body: HTMLElement;
  rerender: () => void;
}

export function panelRow(
  title: string,
  sub: string | null,
  onClick: () => void,
  iconSrc?: string | null,
  trailing?: HTMLElement,
): HTMLElement {
  const btn = el('button', { class: 'list-row', type: 'button', onclick: onClick });
  if (iconSrc) {
    const img = el('img', { class: 'row-icon', src: iconSrc, alt: '', decoding: 'async' });
    img.addEventListener('error', () => img.remove());
    btn.append(img);
  } else {
    btn.append(el('span', { class: 'row-icon', style: 'background:rgba(255,255,255,.08);border-radius:50%' }));
  }
  btn.append(
    el('span', { class: 'row-main' },
      el('span', { class: 'row-title', text: title }),
      sub ? el('span', { class: 'row-sub', text: sub }) : null),
  );
  if (trailing) btn.append(trailing);
  return btn;
}
