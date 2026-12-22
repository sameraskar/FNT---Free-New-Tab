import { api, isFirefox, openUrl } from '../../platform/index';
import { el, icon, toast } from '../dom';
import { panelRow, type PanelRendererCtx } from './shared';

export async function renderAppsPanel(ctx: PanelRendererCtx): Promise<void> {
  const { body } = ctx;
  const items = await api.management.getAll();
  const list = el('div', { class: 'list', role: 'list' });
  const shown = items.filter((a: any) => a.type === 'extension' || a.type === 'hosted_app' || a.type === 'packaged_app');
  for (const app of shown.sort((a: any, b: any) => a.name.localeCompare(b.name))) {
    const isSelf = app.id === api.runtime.id;
    const canToggle = !isSelf && !isFirefox() && api.management.setEnabled;
    const toggle = canToggle
      ? el('button', {
          class: 'mini-btn',
          type: 'button',
          'aria-label': `${app.enabled ? 'Disable' : 'Enable'} ${app.name}`,
          onclick: async (e: Event) => {
            e.stopPropagation();
            try {
              await api.management.setEnabled(app.id, !app.enabled);
              toast(`${app.name} ${app.enabled ? 'disabled' : 'enabled'}`);
              void renderAppsPanel(ctx);
            } catch {
              toast('The browser refused that change');
            }
          },
        }, icon(app.enabled ? 'check' : 'refresh'))
      : el('span', { class: 'row-sub', style: 'padding-right:6px', text: isSelf ? 'this page' : '' });
    list.append(panelRow(app.name, `${app.type} · ${app.enabled ? 'enabled' : 'disabled'}`, () => {
      if (app.homepageUrl) openUrl(app.homepageUrl);
      else if (app.optionsUrl) openUrl(app.optionsUrl);
      else toast('This item has no launch page');
    }, app.icons?.[0]?.url ?? null, toggle));
  }
  const note = isFirefox()
    ? 'Firefox does not let an extension enable or disable other add-ons here, so only the list and open actions are available.'
    : 'Web extensions cannot enable or disable each other on this browser version in all cases; where the browser refuses, a message is shown.';
  body.replaceChildren(
    el('p', { class: 'muted', style: 'font-size:12px;color:var(--faint);margin:0 0 10px', text: note }),
    list,
  );
}
