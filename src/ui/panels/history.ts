import { api, faviconUrl, openUrl } from '../../platform/index';
import { el, formatRelative, icon, toast } from '../dom';
import { panelRow, type PanelRendererCtx } from './shared';

export async function renderHistoryPanel(ctx: PanelRendererCtx): Promise<void> {
  const { body } = ctx;
  const search = el('input', { class: 'input', type: 'search', placeholder: 'Search history', 'aria-label': 'Search history' }) as HTMLInputElement;
  const list = el('div', { class: 'list', role: 'list' });
  body.replaceChildren(search, list);
  let searchSeq = 0;

  const queryItems = async (text: string) => {
    const trimmed = text.trim();
    if (trimmed) {
      return api.history.search({ text: trimmed, maxResults: 200 });
    }
    return api.history.search({ text: '', maxResults: 200, startTime: Date.now() - 7 * 864e5 });
  };

  const runSearch = async () => {
    const seq = ++searchSeq;
    const found = await queryItems(search.value);
    if (seq !== searchSeq) return;
    draw(found);
  };

  const draw = (itemsToDraw: any[]) => {
    list.replaceChildren();
    if (itemsToDraw.length === 0) {
      list.append(el('p', { class: 'panel-empty', text: search.value.trim() ? 'No matching history entries.' : 'Nothing in the last 7 days.' }));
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
          await runSearch();
        },
      });
      del.append(icon('trash'));
      list.append(
        panelRow(item.title || item.url, formatRelative(item.lastVisitTime ?? Date.now()), () => openUrl(item.url), faviconUrl(item.url, 32), del),
      );
    }
  };
  search.addEventListener('input', () => {
    void runSearch();
  });
  await runSearch();
}
