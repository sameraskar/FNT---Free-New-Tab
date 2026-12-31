import { api, faviconUrl, openUrl } from '../../platform/index';
import { el } from '../dom';
import { panelRow, type PanelRendererCtx } from './shared';

export async function renderTopSitesPanel(ctx: PanelRendererCtx): Promise<void> {
  const { body } = ctx;
  if (!api?.topSites?.get) {
    body.replaceChildren(el('p', { class: 'panel-empty', text: 'Top sites are not available in this browser.' }));
    return;
  }
  const sites = await api.topSites.get();
  if (ctx.isActive && !ctx.isActive()) return;
  const list = el('div', { class: 'list', role: 'list' });
  if (!sites.length) {
    body.replaceChildren(el('p', { class: 'panel-empty', text: 'The browser has not collected enough top sites yet. Browsing normally fills this list.' }));
    return;
  }
  for (const site of sites.slice(0, 30)) {
    list.append(panelRow(site.title || site.url, site.url.replace(/^https?:\/\//, ''), () => openUrl(site.url), faviconUrl(site.url, 32)));
  }
  body.replaceChildren(
    el('p', { class: 'muted', style: 'font-size:12px;color:var(--faint);margin:0 0 10px', text: 'Read-only list from your browser.' }),
    list,
  );
}
