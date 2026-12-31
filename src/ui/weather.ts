import type { Doc, WeatherCity } from '../types';
import { recordTombstone } from '../data/ops';
import { el, icon, openDialog, showUndoToast, toast } from './dom';
import type { PanelRendererCtx } from './panels/shared';

const GEO_URL = 'https://geocoding-api.open-meteo.com/v1/search';
const FORECAST_URL = 'https://api.open-meteo.com/v1/forecast';
const REQUEST_TIMEOUT_MS = 15000;

export function fetchWithTimeout(url: string): Promise<Response> {
  return fetch(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
}
const CACHE_TTL = 30 * 60 * 1000;

const WEATHER_TEXT: Record<number, string> = {
  0: 'Clear sky', 1: 'Mainly clear', 2: 'Partly cloudy', 3: 'Overcast',
  45: 'Fog', 48: 'Rime fog', 51: 'Light drizzle', 53: 'Drizzle', 55: 'Heavy drizzle',
  56: 'Freezing drizzle', 57: 'Freezing drizzle', 61: 'Light rain', 63: 'Rain', 65: 'Heavy rain',
  66: 'Freezing rain', 67: 'Freezing rain', 71: 'Light snow', 73: 'Snow', 75: 'Heavy snow',
  77: 'Snow grains', 80: 'Light showers', 81: 'Showers', 82: 'Violent showers',
  85: 'Snow showers', 86: 'Snow showers', 95: 'Thunderstorm', 96: 'Thunderstorm with hail', 99: 'Thunderstorm with hail',
};

interface CacheEntry {
  ts: number;
  data: any;
}

function cacheKey(cityId: string, unit: string): string {
  return `weather:${cityId}:${unit}`;
}

function readCache(cityId: string, unit: string): CacheEntry | null {
  try {
    const raw = localStorage.getItem(cacheKey(cityId, unit));
    return raw ? (JSON.parse(raw) as CacheEntry) : null;
  } catch {
    return null;
  }
}

function writeCache(cityId: string, unit: string, data: any): void {
  try {
    localStorage.setItem(cacheKey(cityId, unit), JSON.stringify({ ts: Date.now(), data }));
  } catch {
    /* storage full or unavailable */
  }
}

export function clearWeatherCache(): void {
  try {
    Object.keys(localStorage)
      .filter((k) => k.startsWith('weather:'))
      .forEach((k) => localStorage.removeItem(k));
  } catch {
    /* ignore */
  }
}

function mountWeatherView(
  body: HTMLElement,
  ctx: { getDoc: () => Doc; mutate: (fn: (doc: Doc) => void, msg?: string) => Promise<void> },
): void {
  let selectedId: string | null = ctx.getDoc().weatherCities[0]?.id ?? null;
  const viewRoot = el('div', { class: 'weather-view' });
  body.replaceChildren(viewRoot);

  const draw = async () => {
    if (!viewRoot.isConnected) return;
    viewRoot.replaceChildren();
    const doc = ctx.getDoc();
    const cities = doc.weatherCities;

    const search = el('input', { class: 'input', type: 'search', placeholder: 'City name, e.g. Lisbon', 'aria-label': 'Search for a city' });
    const addBtn = el('button', { class: 'btn btn-primary', type: 'submit', text: 'Add city' });
    const form = el('form', { class: 'todo-add' }, search, addBtn);
    const results = el('div', { class: 'list' });
    let searchSeq = 0;

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const q = search.value.trim();
      if (!q) return;
      const mySeq = ++searchSeq;
      results.replaceChildren(el('p', { class: 'panel-empty', text: 'Searching...' }));
      try {
        const res = await fetchWithTimeout(`${GEO_URL}?name=${encodeURIComponent(q)}&count=6&language=en&format=json`);
        if (mySeq !== searchSeq || !viewRoot.isConnected) return;
        if (!res.ok) throw new Error(`Weather service answered ${res.status}`);
        const data = await res.json();
        if (mySeq !== searchSeq || !viewRoot.isConnected) return;
        results.replaceChildren();
        const list = (data.results ?? []) as Array<{ id: number; name: string; country?: string; admin1?: string; latitude: number; longitude: number }>;
        if (list.length === 0) {
          results.append(el('p', { class: 'panel-empty', text: 'No city matched. Try a different spelling or include the country.' }));
          return;
        }
        for (const place of list) {
          results.append(
            el('button', {
              class: 'list-row',
              type: 'button',
              onclick: async () => {
                const city: WeatherCity = {
                  id: `city-${place.id}`,
                  name: [place.name, place.country].filter(Boolean).join(', '),
                  latitude: place.latitude,
                  longitude: place.longitude,
                };
                await ctx.mutate((d) => {
                  d.tombstones = d.tombstones.filter((t) => !(t.kind === 'weatherCity' && t.id === city.id));
                  if (!d.weatherCities.some((c) => c.id === city.id)) d.weatherCities.push(city);
                }, `${place.name} added`);
                if (!viewRoot.isConnected) return;
                selectedId = city.id;
                search.value = '';
                results.replaceChildren();
                await draw();
              },
            }, el('span', { class: 'row-main' }, el('span', { class: 'row-title', text: place.name }), el('span', { class: 'row-sub', text: [place.admin1, place.country].filter(Boolean).join(', ') }))),
          );
        }
      } catch (err) {
        if (mySeq !== searchSeq || !viewRoot.isConnected) return;
        results.replaceChildren(
          el('div', { class: 'permission-gate', role: 'alert' },
            el('p', { text: `Could not search for a city: ${(err as Error).message}` }),
            el('button', { class: 'btn', type: 'button', text: 'Try again', onclick: () => form.requestSubmit() })),
        );
      }
    });

    viewRoot.append(form, results);

    if (cities.length === 0) {
      viewRoot.append(
        el('p', { class: 'panel-empty', text: 'Search for a city above for current conditions and a 5-day forecast.' }),
        el('p', { class: 'row-sub', text: 'Forecast data from Open-Meteo.' }),
      );
      return;
    }

    const chips = el('div', { style: 'margin:14px 0 6px' });
    for (const city of cities) {
      const chip = el('button', {
        class: 'city-chip',
        type: 'button',
        'aria-pressed': String(city.id === selectedId),
        style: city.id === selectedId ? 'border-color:var(--accent);color:var(--fg)' : '',
        onclick: () => { selectedId = city.id; void draw(); },
      }, city.name);
      chips.append(chip);
    }
    chips.append(
      el('button', {
        class: 'mini-btn',
        type: 'button',
        'aria-label': 'Remove selected city',
        title: 'Remove selected city',
        onclick: async () => {
          if (!selectedId) return;
          const idx = cities.findIndex((c) => c.id === selectedId);
          const removed = idx >= 0 ? structuredClone(cities[idx]) : null;
          const removedId = selectedId;
          await ctx.mutate((d) => {
            d.weatherCities = d.weatherCities.filter((c) => c.id !== removedId);
            recordTombstone(d, 'weatherCity', removedId);
          });
          selectedId = ctx.getDoc().weatherCities[0]?.id ?? null;
          if (viewRoot.isConnected) await draw();
          if (removed) {
            showUndoToast('City removed', async () => {
              await ctx.mutate((d) => {
                d.tombstones = d.tombstones.filter((t) => !(t.kind === 'weatherCity' && t.id === removed.id));
                if (d.weatherCities.some((c) => c.id === removed.id)) return;
                const at = Math.max(0, Math.min(idx, d.weatherCities.length));
                d.weatherCities.splice(at, 0, structuredClone(removed));
              });
              selectedId = removed.id;
              if (viewRoot.isConnected) await draw();
            });
          }
        },
      }, icon('trash')),
    );
    viewRoot.append(chips);

    const output = el('div', {});
    viewRoot.append(output, el('p', { class: 'row-sub', style: 'margin-top:14px', text: 'Forecast data from Open-Meteo.' }));
    const activeCity = cities.find((c) => c.id === selectedId) ?? cities[0];
    if (!activeCity) return;
    void renderForecast(activeCity, output, ctx.getDoc().settings.temperatureUnit, () => void draw());
  };

  void draw();
}

export function renderWeatherPanel(ctx: PanelRendererCtx): void {
  mountWeatherView(ctx.body, ctx);
}

export function createWeatherPanel(ctx: {
  getDoc: () => Doc;
  mutate: (fn: (doc: Doc) => void, msg?: string) => Promise<void>;
}): () => void {
  return () => {
    const body = el('div', {});
    openDialog({ title: 'Weather', body, wide: true });
    mountWeatherView(body, ctx);
  };
}

async function renderForecast(
  city: WeatherCity,
  container: HTMLElement,
  unit: 'c' | 'f',
  rerender: () => void,
): Promise<void> {
  const cached = readCache(city.id, unit);
  const fresh = cached && Date.now() - cached.ts < CACHE_TTL;
  container.replaceChildren(el('p', { class: 'panel-empty', text: fresh ? 'Updating...' : 'Loading forecast...' }));

  const paint = (data: any, fromCache: boolean) => {
    const current = data.current;
    const daily = data.daily;
    const deg = unit === 'c' ? '°C' : '°F';
    const windUnit = unit === 'c' ? 'km/h' : 'mph';
    const wrap = el('div', {});
    wrap.append(
      el('div', { class: 'weather-now' },
        el('span', { class: 'weather-temp', text: `${Math.round(current.temperature_2m)}${deg}` }),
        el('div', { class: 'weather-meta' },
          el('div', { text: `${WEATHER_TEXT[current.weather_code] ?? 'Weather'}` }),
          el('div', { text: `${city.name} · wind ${Math.round(current.wind_speed_10m)} ${windUnit}` }))),
    );
    if (daily?.time?.length) {
      const forecast = el('div', { class: 'forecast' });
      daily.time.slice(0, 5).forEach((day: string, i: number) => {
        const d = new Date(`${day}T12:00:00`);
        forecast.append(
          el('div', { class: 'forecast-day' },
            el('span', { text: d.toLocaleDateString(undefined, { weekday: 'short' }) }),
            el('strong', { text: `${Math.round(daily.temperature_2m_max[i])}°` }),
            el('span', { text: `${Math.round(daily.temperature_2m_min[i])}°` })),
        );
      });
      wrap.append(forecast);
    }
    if (fromCache) {
      const age = Math.round((Date.now() - cached!.ts) / 60000);
      wrap.append(el('p', { class: 'row-sub', style: 'margin-top:12px', text: `Updated ${age} min ago.` }));
    }
    container.replaceChildren(wrap);
  };

  if (fresh) {
    paint(cached!.data, true);
    return;
  }

  try {
    const windParam = unit === 'f' ? '&wind_speed_unit=mph' : '&wind_speed_unit=kmh';
    const url = `${FORECAST_URL}?latitude=${city.latitude}&longitude=${city.longitude}&current=temperature_2m,weather_code,wind_speed_10m&daily=weather_code,temperature_2m_max,temperature_2m_min&forecast_days=5&timezone=auto&temperature_unit=${unit === 'c' ? 'celsius' : 'fahrenheit'}${windParam}`;
    const res = await fetchWithTimeout(url);
    if (!container.isConnected) return;
    if (!res.ok) throw new Error(`Open-Meteo answered ${res.status}`);
    const data = await res.json();
    if (!container.isConnected) return;
    writeCache(city.id, unit, data);
    paint(data, false);
  } catch (err) {
    if (!container.isConnected) return;
    if (cached) {
      paint(cached.data, true);
      toast('Offline. Showing cached weather');
      return;
    }
    container.replaceChildren(
      el('div', { class: 'permission-gate', role: 'alert' },
        el('p', { text: `Could not load weather: ${(err as Error).message}. Check your connection and try again.` }),
        el('button', { class: 'btn', type: 'button', text: 'Try again', onclick: () => rerender() })),
    );
  }
}
