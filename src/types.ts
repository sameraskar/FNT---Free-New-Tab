export type IconType = 'favicon' | 'upload' | 'letter';

export type TombstoneKind = 'dial' | 'folder' | 'todo' | 'note' | 'weatherCity' | 'customEngine';

export interface Tombstone {
  id: string;
  kind: TombstoneKind;
  deletedAt: number;
}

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
  updatedAt: number;
}

export interface Folder {
  id: string;
  title: string;
  position: number;
  updatedAt: number;
}

export interface Todo {
  id: string;
  text: string;
  done: boolean;
  position: number;
  createdAt: number;
  updatedAt: number;
  dueDate?: string | null;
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
  avgColor?: string;
  imageKey: string | null;
  blur: number;
  dim: number;
  storedKeys?: string[];
  storedAvgColors?: Record<string, string>;
  rotateIntervalMinutes?: number;
  lastRotatedAt?: number | null;
}

export type DialStyle = 'icon' | 'boxed';

export type SidebarMode = 'always' | 'auto' | 'hidden';

export type ThemePreference = 'system' | 'dark' | 'light';

export type WeekStart = 'monday' | 'sunday';

export type TodoSortMode = 'manual' | 'dueDate' | 'createdAt';

export interface Settings {
  columns: number;
  rows: number;
  iconSize: number;
  spacing: number;
  dialStyle: DialStyle;
  showLabels: boolean;
  roundedIcons: boolean;
  iconShadow: boolean;
  hoverGlow: boolean;
  hoverGlowColor?: string;
  sidebarMode: SidebarMode;
  showSearch: boolean;
  searchEngineId: string;
  customEngines: SearchEngine[];
  wallpaper: WallpaperSettings;
  dailyWallpaper: boolean;
  randomWallpaper: boolean;
  temperatureUnit: 'c' | 'f';
  lastExportAt: string | null;
  onboardingCompleted?: boolean;
  theme?: ThemePreference;
  focusMode?: boolean;
  weekStart?: WeekStart;
  todoSort?: TodoSortMode;
  todoCompletedCollapsed?: boolean;
}

export interface Doc {
  schemaVersion: 2;
  settings: Settings;
  dials: Dial[];
  folders: Folder[];
  todos: Todo[];
  notes: Note[];
  tombstones: Tombstone[];
  weatherCities: WeatherCity[];
  wallpaperMeta: { updatedAt: string } | null;
  updatedAt: string;
  deviceId: string;
  revision: number;
  /** Per-write unique token for same-millisecond multi-tab conflict detection. */
  writeNonce?: string;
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
