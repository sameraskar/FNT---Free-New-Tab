function backgroundApi(): any {
  const g = globalThis as Record<string, any>;
  if (g.browser?.runtime || g.browser?.storage) return g.browser;
  if (g.chrome?.runtime || g.chrome?.storage) return g.chrome;
  return g.browser ?? g.chrome ?? null;
}

const api: any = backgroundApi();

async function refreshTodoBadge(): Promise<void> {
  if (!api) return;
  try {
    const got = await api.storage.local.get('doc.v1');
    const doc = got?.['doc.v1'];
    const open = Array.isArray(doc?.todos) ? doc.todos.filter((t: { done?: boolean } | null) => t && !t.done).length : 0;
    if (api.action?.setBadgeText) {
      await api.action.setBadgeText({ text: open > 0 ? String(open) : '' });
      if (api.action.setBadgeBackgroundColor) {
        await api.action.setBadgeBackgroundColor({ color: '#0f7688' });
      }
    }
  } catch {
    /* storage unavailable */
  }
}

if (api?.storage?.onChanged) {
  api.storage.onChanged.addListener((changes: Record<string, unknown>, area: string) => {
    if (area === 'local' && 'doc.v1' in changes) void refreshTodoBadge();
  });
}

if (api?.runtime?.onInstalled) {
  api.runtime.onInstalled.addListener(() => {
    void refreshTodoBadge();
  });
}

if (api?.action?.onClicked) {
  api.action.onClicked.addListener(() => {
    void api.tabs?.create({ url: api.runtime.getURL('newtab.html') });
  });
}

if (api?.runtime?.onMessage) {
  api.runtime.onMessage.addListener((msg: { type?: string }) => {
    if (msg?.type === 'todos:changed') void refreshTodoBadge();
  });
}

void refreshTodoBadge();
