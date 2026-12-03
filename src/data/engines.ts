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

export function engineById(id: string, custom: SearchEngine[] = []): SearchEngine {
  return (
    BUILTIN_ENGINES.find((e) => e.id === id) ??
    custom.find((e) => e.id === id) ??
    BUILTIN_ENGINES[0]
  );
}

export function buildSearchUrl(engine: SearchEngine, query: string): string {
  return engine.urlTemplate.replace('%s', encodeURIComponent(query.trim()));
}

export function validateTemplate(template: string): boolean {
  return /^https:\/\/[^\s]+%s/.test(template.trim());
}
