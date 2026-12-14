export type IconType = 'favicon' | 'upload' | 'letter';

export interface Dial {
  id: string;
  title: string;
  url: string;
  folderId: string | null;
  position: number;
  iconType: IconType;
  iconData?: string;
  /**
   * Downscaled copy of `iconData` (at most 64x64) used only for the boot
   * snapshot's first paint. Never used in place of `iconData` once loaded.
   */
  iconThumb?: string;
  /** Where iconData came from: a user upload, or a downloaded backup icon. */
  iconSource?: 'user' | 'backup';
  /** Remote URL an imported icon was downloaded from; locally stored, used by Refresh icons. */
  sourceIconUrl?: string;
  color?: string;
  createdAt: number;
}

export interface Folder {
  id: string;
  title: string;
  position: number;
}

export interface Todo {
  id: string;
  text: string;
  done: boolean;
  position: number;
  createdAt: number;
}

export interface Note {
  id: string;
  title: string;
  body: string;
  updatedAt: number;
}

export interface WeatherCity {
  id: string;
  name: string;
  latitude: number;
  longitude: number;
}

export interface SearchEngine {
  id: string;
  name: string;
  urlTemplate: string;
  color: string;
  builtin?: boolean;
}

export type WallpaperMode = 'preset' | 'color' | 'gradient' | 'image';

export interface WallpaperSettings {
  mode: WallpaperMode;
  presetId: string | null;
  gradientId: string | null;
  color: string;
  imageKey: string | null;
  blur: number;
  dim: number;
}

export type DialStyle = 'icon' | 'boxed';

export type SidebarMode = 'always' | 'auto' | 'hidden';

export interface Settings {
  columns: number;
  rows: number;
  iconSize: number;
  spacing: number;
  dialStyle: DialStyle;
  showLabels: boolean;
  roundedIcons: boolean;
  hoverGlow: boolean;
  sidebarMode: SidebarMode;
  showSearch: boolean;
  searchEngineId: string;
  customEngines: SearchEngine[];
  wallpaper: WallpaperSettings;
  dailyWallpaper: boolean;
  randomWallpaper: boolean;
  temperatureUnit: 'c' | 'f';
  lastExportAt: string | null;
}

export interface Doc {
  schemaVersion: 1;
  settings: Settings;
  dials: Dial[];
  folders: Folder[];
  todos: Todo[];
  notes: Note[];
  weatherCities: WeatherCity[];
  wallpaperMeta: { updatedAt: string } | null;
  updatedAt: string;
  deviceId: string;
  revision: number;
}

export interface ImportReport {
  source: 'legacy';
  mode: 'replace' | 'merge';
  /** Dials found in the chosen file (before duplicates or safety drops). */
  dialsFound: number;
  foldersFound: number;
  dials: number;
  folders: number;
  todos: number;
  notes: number;
  weatherCities: number;
  settings: string[];
  skipped: Array<{ group: string; detail: string }>;
  duplicatesSkipped: number;
  pagesFlattened: number;
  safety: { dialsDropped: number; iconsDropped: number; colorsSanitised: number; enginesDropped: number };
  icons?: {
    total: number;
    downloaded: number;
    failed: string[];
    keptExisting: string[];
  };
}
