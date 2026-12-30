import type { Doc, WeatherCity } from '../types';
import { el, icon, openDialog, showUndoToast, toast } from './dom';

const GEO_URL = 'https://geocoding-api.open-meteo.com/v1/search';
const FORECAST_URL = 'https://api.open-meteo.com/v1/forecast';
/** A request that hangs would leave the panel on its skeleton forever. */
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

export function createWeatherPanel(ctx: {
  getDoc: () => Doc;
  mutate: (fn: (doc: Doc) => void, msg?: string) => Promise<void>;
}): () => void {
  return () => openWeatherDialog(ctx);
}

function openWeatherDialog(ctx: { getDoc: () => Doc; mutate: (fn: (doc: Doc) => void, msg?: string) => Promise<void> }): void {
  const body = el('div', {});
  let selectedId: string | null = ctx.getDoc().weatherCities[0]?.id ?? null;
  let dialog: { close: () => void; root: HTMLElement } | null = null;

  const draw = async () => {
    body.replaceChildren();
    const doc = ctx.getDoc();
    const cities = doc.weatherCities;

    const search = el('input', { class: 'input', type: 'search', placeholder: 'City name, e.g. Lisbon', 'aria-label': 'Search for a city' });
    const addBtn = el('button', { class: 'btn btn-primary', type: 'submit', text: 'Add city' });
    const form = el('form', { class: 'todo-add' }, search, addBtn);
    const results = el('div', { class: 'list' });

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const q = search.value.trim();
      if (!q) return;
      results.replaceChildren(el('p', { class: 'panel-empty', text: 'Searching Open-Meteo…' }));
      try {
        const res = await fetchWithTimeout(`${GEO_URL}?name=${encodeURIComponent(q)}&count=6&language=en&format=json`);
        if (!res.ok) throw new Error(`Weather service answered ${res.status}`);
        const data = await res.json();
        results.replaceChildren();
        const list = (data.results ?? []) as Array<{ id: number; name: string; country?: string; admin1?: string; latitude: number; longitude: number }>;
        if (list.length === 0) {
          results.append(el('p', { class: 'panel-empty', text: 'No city matched. Try a different spelling or add the country.' }));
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
                  if (!d.weatherCities.some((c) => c.id === city.id)) d.weatherCities.push(city);
                }, `${place.name} added`);
                selectedId = city.id;
                search.value = '';
                results.replaceChildren();
                await draw();
              },
            }, el('span', { class: 'row-main' }, el('span', { class: 'row-title', text: place.name }), el('span', { class: 'row-sub', text: [place.admin1, place.country].filter(Boolean).join(', ') }))),
          );
        }
      } catch (err) {
        results.replaceChildren(
          el('div', { class: 'permission-gate', role: 'alert' },
            el('p', { text: `Could not search for a city: ${(err as Error).message}` }),
            el('button', { class: 'btn', type: 'button', text: 'Try again', onclick: () => form.requestSubmit() })),
        );
      }
    });

    body.append(
      el('p', { class: 'lede', style: 'margin-bottom:12px', text: 'Weather comes from Open-Meteo, with no API key. This page never asks for your location; you choose cities yourself. Results are cached for 30 minutes.' }),
      form,
      results,
    );

    if (cities.length === 0) {
      body.append(el('p', { class: 'panel-empty', text: 'No cities saved yet. Search above to add one. No weather request is made until you do.' }));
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
          await ctx.mutate((d) => { d.weatherCities = d.weatherCities.filter((c) => c.id !== removedId); });
          selectedId = ctx.getDoc().weatherCities[0]?.id ?? null;
          await draw();
          if (removed) {
            showUndoToast('City removed', async () => {
              await ctx.mutate((d) => {
                if (d.weatherCities.some((c) => c.id === removed.id)) return;
                const at = Math.max(0, Math.min(idx, d.weatherCities.length));
                d.weatherCities.splice(at, 0, structuredClone(removed));
              });
              selectedId = removed.id;
              await draw();
            });
          }
        },
      }, icon('trash')),
    );
    body.append(chips);

    const output = el('div', {});
    body.append(output);
    const activeCity = cities.find((c) => c.id === selectedId) ?? cities[0];
    if (!activeCity) return;
    void renderForecast(activeCity, output, ctx.getDoc().settings.temperatureUnit, () => void draw());
  };

  dialog = openDialog({ title: 'Weather', body, wide: true });
  void dialog;
  void draw();
}

async function renderForecast(
  city: WeatherCity,
  container: HTMLElement,
  unit: 'c' | 'f',
  rerender: () => void,
): Promise<void> {
  const cached = readCache(city.id, unit);
  const fresh = cached && Date.now() - cached.ts < CACHE_TTL;
  container.replaceChildren(el('p', { class: 'panel-empty', text: fresh ? 'Updating…' : 'Loading the forecast…' }));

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
      wrap.append(el('p', { class: 'row-sub', style: 'margin-top:12px', text: `Showing cached weather from ${age} min ago.` }));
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
    if (!res.ok) throw new Error(`Open-Meteo answered ${res.status}`);
    const data = await res.json();
    writeCache(city.id, unit, data);
    paint(data, false);
  } catch (err) {
    if (cached) {
      paint(cached.data, true);
      toast('Offline. Showing cached weather');
      return;
    }
    container.replaceChildren(
      el('div', { class: 'permission-gate', role: 'alert' },
        el('p', { text: `Could not load weather: ${(err as Error).message}. Check the connection and try again.` }),
        el('button', { class: 'btn', type: 'button', text: 'Try again', onclick: () => rerender() })),
    );
  }
}
