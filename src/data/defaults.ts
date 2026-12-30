import type { Doc, Settings, Dial } from '../types';
import { SCHEMA_VERSION } from '../config';

export const DEFAULT_GLOW_COLOR = '#38a8b8';

export const DEFAULT_SETTINGS: Settings = {
  columns: 6,
  rows: 3,
  iconSize: 64,
  spacing: 28,
  dialStyle: 'icon',
  showLabels: true,
  roundedIcons: true,
  iconShadow: true,
  hoverGlow: true,
  hoverGlowColor: DEFAULT_GLOW_COLOR,
  sidebarMode: 'auto',
  showSearch: true,
  searchEngineId: 'google',
  customEngines: [],
  wallpaper: {
    mode: 'preset',
    presetId: 'quiet-dusk',
    gradientId: null,
    color: '#121417',
    avgColor: '#161c24',
    imageKey: null,
    blur: 0,
    dim: 28,
    storedKeys: [],
    storedAvgColors: {},
    rotateIntervalMinutes: 0,
    lastRotatedAt: null,
  },
  dailyWallpaper: false,
  randomWallpaper: false,
  temperatureUnit: 'c',
  lastExportAt: null,
  onboardingCompleted: false,
  theme: 'system',
  focusMode: false,
  weekStart: 'monday',
  todoSort: 'manual',
  todoCompletedCollapsed: false,
};

const LETTER_COLORS = ['#4F8DF7', '#3FBF9B', '#E0685D', '#B27CE0', '#E0A24F'];
export function letterColor(seed: string): string {
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) >>> 0;
  return LETTER_COLORS[h % LETTER_COLORS.length];
}

export function makeStarterDials(): Dial[] {
  const starters = [
    { title: 'Google', url: 'https://www.google.com/' },
    { title: 'YouTube', url: 'https://www.youtube.com/' },
    { title: 'Gmail', url: 'https://mail.google.com/' },
    { title: 'Wikipedia', url: 'https://www.wikipedia.org/' },
  ];
  const now = Date.now();
  return starters.map((s, i) => ({
    id: `starter-${i}`,
    title: s.title,
    url: s.url,
    folderId: null,
    position: i,
    iconType: 'letter' as const,
    color: letterColor(s.title),
    createdAt: now,
    updatedAt: now,
  }));
}

export function newDeviceId(): string {
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) crypto.getRandomValues(bytes);
  else for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function createDefaultDoc(withStarters = true): Doc {
  return {
    schemaVersion: SCHEMA_VERSION,
    settings: structuredClone(DEFAULT_SETTINGS),
    dials: withStarters ? makeStarterDials() : [],
    folders: [],
    todos: [],
    notes: [],
    tombstones: [],
    weatherCities: [],
    wallpaperMeta: null,
    updatedAt: new Date().toISOString(),
    deviceId: newDeviceId(),
    revision: 1,
  };
}
