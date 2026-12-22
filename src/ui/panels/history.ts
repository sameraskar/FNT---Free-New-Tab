import { api, faviconUrl, openUrl } from '../../platform/index';
import { el, formatRelative, icon, toast } from '../dom';
import { panelRow, type PanelRendererCtx } from './shared';

export async function renderHistoryPanel(ctx: PanelRendererCtx): Promise<void> {
  const { body } = ctx;
  const items = await api.history.search({ text: '', maxResults: 200, startTime: Date.now() - 7 * 864e5 });
  const search = el('input', { class: 'input', type: 'search', placeholder: 'Search the last 7 days', 'aria-label': 'Search history' });
  const list = el('div', { class: 'list', role: 'list' });
  body.replaceChildren(search, list);
  const draw = (itemsToDraw: any[]) => {
    list.replaceChildren();
    if (itemsToDraw.length === 0) {
      list.append(el('p', { class: 'panel-empty', text: 'Nothing in the selected range.' }));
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
          void renderHistoryPanel(ctx);
        },
      });
      del.append(icon('trash'));
      list.append(
        panelRow(item.title || item.url, formatRelative(item.lastVisitTime ?? Date.now()), () => openUrl(item.url), faviconUrl(item.url, 32), del),
      );
    }
  };
  search.addEventListener('input', async () => {
    const found = await api.history.search({ text: search.value, maxResults: 200 });
    draw(found);
  });
  draw(items);
}
