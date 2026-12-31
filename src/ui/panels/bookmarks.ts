import { api, faviconUrl, openUrl } from '../../platform/index';
import { el } from '../dom';
import { panelRow, type PanelRendererCtx } from './shared';

export async function renderBookmarksPanel(ctx: PanelRendererCtx): Promise<void> {
  const { body } = ctx;
  const tree = await api.bookmarks.getTree();
  if (ctx.isActive && !ctx.isActive()) return;
  const list = el('div', { class: 'list', 'aria-label': 'Browser bookmarks' });
  const search = el('input', { class: 'input', type: 'search', placeholder: 'Filter bookmarks', 'aria-label': 'Filter bookmarks' });
  body.replaceChildren(search, list);
  const flatten = (nodes: any[]): Array<{ title: string; url: string }> => {
    const out: Array<{ title: string; url: string }> = [];
    for (const n of nodes) {
      if (n.url) out.push({ title: n.title || n.url, url: n.url });
      if (n.children) out.push(...flatten(n.children));
    }
    return out;
  };
  const all = flatten(tree);
  const bookmarkRow = (node: any): HTMLElement =>
    panelRow(node.title || node.url, node.url.replace(/^https?:\/\//, ''), () => openUrl(node.url), faviconUrl(node.url, 32));
  const treeNodes = (nodes: any[], depth: number): HTMLElement[] => {
    const out: HTMLElement[] = [];
    for (const node of nodes) {
      if (node.url) {
        out.push(el('div', { style: `padding-left:${depth * 10}px`, role: 'list' }, bookmarkRow(node)));
      } else if (node.children?.length) {
        const details = el('details', { class: 'bm-folder', open: depth < 1 });
        details.append(el('summary', { style: `padding-left:${depth * 10}px`, text: node.title || 'Bookmarks' }));
        const inner = el('div', {});
        inner.append(...treeNodes(node.children, depth + 1));
        details.append(inner);
        out.push(details);
      }
    }
    return out;
  };
  const draw = () => {
    const q = search.value.trim().toLowerCase();
    list.replaceChildren();
    if (q) {
      list.setAttribute('role', 'list');
      const hits = all.filter((b) => b.title.toLowerCase().includes(q) || b.url.toLowerCase().includes(q));
      if (hits.length === 0) list.append(el('p', { class: 'panel-empty', text: 'No bookmarks match.' }));
      for (const b of hits.slice(0, 300)) list.append(bookmarkRow(b));
      return;
    }
    list.removeAttribute('role');
    const top = treeNodes(tree, 0);
    if (top.length === 0) list.append(el('p', { class: 'panel-empty', text: 'No bookmarks yet. Bookmarks you save in the browser appear here.' }));
    list.append(...top);
  };
  search.addEventListener('input', draw);
  draw();
}
