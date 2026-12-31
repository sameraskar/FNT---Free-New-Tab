import type { SearchEngine } from '../types';

export const BUILTIN_ENGINES: SearchEngine[] = [
  { id: 'google', name: 'Google', urlTemplate: 'https://www.google.com/search?q=%s', color: '#4285F4', builtin: true },
  { id: 'bing', name: 'Bing', urlTemplate: 'https://www.bing.com/search?q=%s', color: '#008373', builtin: true },
  { id: 'duckduckgo', name: 'DuckDuckGo', urlTemplate: 'https://duckduckgo.com/?q=%s', color: '#DE5833', builtin: true },
  { id: 'yahoo', name: 'Yahoo', urlTemplate: 'https://search.yahoo.com/search?p=%s', color: '#6001D2', builtin: true },
  { id: 'baidu', name: 'Baidu', urlTemplate: 'https://www.baidu.com/s?wd=%s', color: '#2932E1', builtin: true },
  { id: 'yandex', name: 'Yandex', urlTemplate: 'https://yandex.com/search/?text=%s', color: '#FC3F1D', builtin: true },
  { id: 'ecosia', name: 'Ecosia', urlTemplate: 'https://www.ecosia.org/search?q=%s', color: '#2D6A4F', builtin: true },
  { id: 'brave', name: 'Brave', urlTemplate: 'https://search.brave.com/search?q=%s', color: '#FB542B', builtin: true },
  { id: 'startpage', name: 'Startpage', urlTemplate: 'https://www.startpage.com/sp/search?query=%s', color: '#6E6E6E', builtin: true },
  { id: 'so', name: '360 Search', urlTemplate: 'https://www.so.com/s?q=%s', color: '#1B9AF7', builtin: true },
  { id: 'sogou', name: 'Sogou', urlTemplate: 'https://www.sogou.com/web?query=%s', color: '#FF6A00', builtin: true },
];

export const ENGINE_PREFIXES: Record<string, string> = {
  g: 'google',
  b: 'bing',
  ddg: 'duckduckgo',
  d: 'duckduckgo',
  yh: 'yahoo',
  bd: 'baidu',
  ya: 'yandex',
  ec: 'ecosia',
  br: 'brave',
  sp: 'startpage',
  so: 'so',
  sg: 'sogou',
};

export function engineById(id: string, custom: SearchEngine[] = []): SearchEngine {
  return (
    BUILTIN_ENGINES.find((e) => e.id === id) ??
    custom.find((e) => e.id === id) ??
    BUILTIN_ENGINES[0]
  );
}

export function matchEnginePrefix(
  input: string,
  custom: SearchEngine[] = [],
  requireTrailingSpace = true,
): { engine: SearchEngine; remainder: string } | null {
  const m = requireTrailingSpace
    ? input.match(/^!([a-z0-9]+)\s+(.*)$/i)
    : input.match(/^!([a-z0-9]+)(?:\s+(.*))?$/i);
  if (!m) return null;
  const token = m[1].toLowerCase();
  const remainder = m[2] ?? '';
  const all = [...BUILTIN_ENGINES, ...custom];
  const mappedId = ENGINE_PREFIXES[token];
  if (mappedId) {
    const found = all.find((e) => e.id === mappedId);
    if (found) return { engine: found, remainder };
  }
  const byIdOrName = all.find((e) => e.id.toLowerCase() === token || e.name.toLowerCase() === token);
  if (byIdOrName) return { engine: byIdOrName, remainder };
  return null;
}

export function cycleEngine(currentId: string, custom: SearchEngine[] = [], delta: 1 | -1 = 1): SearchEngine {
  const all = [...BUILTIN_ENGINES, ...custom];
  const idx = Math.max(0, all.findIndex((e) => e.id === currentId));
  const nextIdx = (idx + delta + all.length) % all.length;
  return all[nextIdx];
}

export function buildSearchUrl(engine: SearchEngine, query: string): string {
  return engine.urlTemplate.replace('%s', encodeURIComponent(query.trim()));
}

export function validateTemplate(template: string): boolean {
  const trimmed = template.trim();
  if (!/^https:\/\/[^\s]+%s/.test(trimmed)) return false;
  try {
    const sample = new URL(trimmed.replace(/%s/g, 'query-placeholder'));
    if (sample.protocol !== 'https:') return false;
    if (sample.username || sample.password) return false;
    if (!sample.hostname || sample.hostname.includes('query-placeholder')) return false;
    return true;
  } catch {
    return false;
  }
}
