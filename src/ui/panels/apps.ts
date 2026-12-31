import { api, isFirefox, openUrl } from '../../platform/index';
import { el, toast } from '../dom';
import { panelRow, type PanelRendererCtx } from './shared';

function appTypeLabel(type: string): string {
  if (type === 'extension') return 'Extension';
  if (type === 'hosted_app' || type === 'packaged_app') return 'App';
  return 'Add-on';
}

export async function renderAppsPanel(ctx: PanelRendererCtx): Promise<void> {
  const { body } = ctx;
  const items = await api.management.getAll();
  if (ctx.isActive && !ctx.isActive()) return;
  const list = el('div', { class: 'list', role: 'list' });
  const shown = items.filter((a: any) => a.type === 'extension' || a.type === 'hosted_app' || a.type === 'packaged_app');
  for (const app of shown.sort((a: any, b: any) => a.name.localeCompare(b.name))) {
    const isSelf = app.id === api.runtime.id;
    const canToggle = !isSelf && !isFirefox() && api.management.setEnabled;
    const toggle = canToggle
      ? el('button', {
          class: 'toggle',
          type: 'button',
          role: 'switch',
          'aria-checked': String(Boolean(app.enabled)),
          'aria-label': `${app.enabled ? 'Disable' : 'Enable'} ${app.name}`,
          onclick: async (e: Event) => {
            e.stopPropagation();
            const btn = e.currentTarget as HTMLButtonElement;
            const prev = Boolean(app.enabled);
            btn.setAttribute('aria-checked', String(!prev));
            try {
              await api.management.setEnabled(app.id, !prev);
              toast(`${app.name} ${prev ? 'disabled' : 'enabled'}`);
              ctx.rerender();
            } catch {
              btn.setAttribute('aria-checked', String(prev));
              toast('The browser refused that change');
            }
          },
        })
      : el('span', { class: 'row-sub', style: 'padding-right:6px', text: isSelf ? 'This page' : '' });
    list.append(panelRow(app.name, `${appTypeLabel(app.type)} · ${app.enabled ? 'Enabled' : 'Disabled'}`, () => {
      if (app.homepageUrl) openUrl(app.homepageUrl);
      else if (app.optionsUrl) openUrl(app.optionsUrl);
      else toast('This item has no launch page');
    }, app.icons?.[0]?.url ?? null, toggle));
  }
  const note = isFirefox()
    ? 'Firefox only allows viewing and opening add-ons from here.'
    : 'Some browsers restrict toggling other extensions from a new tab page.';
  body.replaceChildren(
    el('p', { class: 'muted', style: 'font-size:12px;color:var(--faint);margin:0 0 10px', text: note }),
    list,
  );
}
