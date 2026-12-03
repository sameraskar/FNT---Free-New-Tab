declare const chrome: any;
declare const browser: any;

const api: any = (globalThis as any).browser ?? (globalThis as any).chrome ?? null;

async function refreshTodoBadge(): Promise<void> {
  if (!api) return;
  try {
    const got = await api.storage.local.get('doc.v1');
    const doc = got?.['doc.v1'];
    const open = Array.isArray(doc?.todos) ? doc.todos.filter((t: { done?: boolean }) => !t.done).length : 0;
    await api.storage.local.set({ 'todos.open': open });
    if (api.action?.setBadgeText) {
      await api.action.setBadgeText({ text: open > 0 ? String(open) : '' });
      if (api.action.setBadgeBackgroundColor) {
        await api.action.setBadgeBackgroundColor({ color: '#4F8DF7' });
      }
    }
  } catch {
    /* storage unavailable */
  }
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
