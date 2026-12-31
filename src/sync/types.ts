import type { Doc, TombstoneKind } from '../types';

export const SYNC_FORMAT_VERSION = 1 as const;
export const SYNC_PBKDF2_ITERATIONS = 600_000;
export const SYNC_MAX_PBKDF2_ITERATIONS = 5_000_000;
export const SYNC_MAX_ENVELOPE_BYTES = 16 * 1024 * 1024;
export const SYNC_MAX_WALLPAPER_BYTES = 1_572_864; // 1.5 MB
export const WALLPAPER_TOO_LARGE_NOTE = 'Wallpaper too large to sync, limit 1.5 MB. Kept on this device only.';
export const SYNC_MAX_BOOKMARK_ITEMS = 20_000;
export const SYNC_PASSPHRASE_MIN_LENGTH = 12;
export const SYNC_MAX_ANCESTOR_HASHES = 64;

export type SyncRouteKind = 'file' | 'webdav';

export type FirstSyncMode = 'merge' | 'replace';

export interface SyncContentCounts {
  dials: number;
  folders: number;
  notes: number;
  todos: number;
  weatherCities: number;
  bookmarks?: number;
}

export interface EncryptedSyncEnvelope {
  app: string;
  kind: 'sync-envelope';
  formatVersion: 1;
  generation: number;
  deviceId: string;
  updatedAt: string;
  kdf: {
    name: 'PBKDF2';
    hash: 'SHA-256';
    iterations: number;
    vaultSalt: string;
  };
  cipher: 'AES-256-GCM';
  salt: string;
  iv: string;
  ciphertext: string;
}

/**
 * Locally cacheable key material derived from the passphrase via PBKDF2-SHA256.
 * Never holds the passphrase itself.
 */
export interface SyncKeyMaterial {
  vaultSalt: string;
  masterKeyB64: string;
  iterations: number;
}

export interface SyncOrderKeys {
  dials: Record<string, string>;
  folders: Record<string, string>;
  todos: Record<string, string>;
}

export interface StrippedSyncDial {
  id: string;
  title: string;
  url: string;
  folderId: string | null;
  position: number;
  iconType: Doc['dials'][number]['iconType'];
  iconHash?: string;
  iconSource?: Doc['dials'][number]['iconSource'];
  sourceIconUrl?: string;
  color?: string;
  createdAt: number;
  updatedAt: number;
}

export interface SyncWallpaperBlob {
  hash: string;
  mime: string;
  dataB64: string;
  byteSize: number;
  avgColor?: string;
}

export type SyncBookmarkRootId = 'toolbar' | 'other' | 'menu' | 'mobile';

export interface SyncBookmarkItem {
  id: string;
  parentId: string;
  kind: 'bookmark' | 'folder';
  title: string;
  url?: string;
  position: number;
  updatedAt: number;
}

export interface SyncBookmarkTombstone {
  id: string;
  deletedAt: number;
}

export interface SyncBookmarksPayload {
  items: SyncBookmarkItem[];
  tombstones: SyncBookmarkTombstone[];
  orderKeys: Record<string, string>;
}

export interface SyncPayload {
  formatVersion: 1;
  doc: Omit<Doc, 'dials' | 'wallpaperMeta'> & {
    dials: StrippedSyncDial[];
    wallpaperMeta: null;
  };
  icons: Record<string, string>;
  orderKeys: SyncOrderKeys;
  /** True when wallpaper settings (and optional <= 1.5 MB image blob) are intentionally synced. */
  wallpaperSynced?: boolean;
  /** Uploaded wallpaper image bytes (<= 1.5 MB) when wallpaper mode is 'image'. */
  wallpaperBlob?: SyncWallpaperBlob;
  /** Optional encrypted bookmarks tree when the user enables bookmarks sync. */
  bookmarks?: SyncBookmarksPayload;
  /** Optional bounded list of ancestor envelope SHA-256 hashes (newest first). */
  ancestorHashes?: string[];
}

export interface SyncBaseSnapshot {
  generation: number;
  envelopeHash?: string | null;
  dials: Record<string, string>;
  folders: Record<string, string>;
  todos: Record<string, string>;
  notes: Record<string, string>;
  orderKeys: SyncOrderKeys;
  settingsHash: string;
  wallpaperHash?: string;
  settingsFields?: Record<string, string>;
  customEngines?: Record<string, string>;
  weatherCitiesHash?: string;
  weatherCities?: Record<string, string>;
  bookmarks?: Record<string, string>;
  bookmarkOrderKeys?: Record<string, string>;
  /** Carried-forward deletion tombstones for weather cities and custom engines. */
  metaTombstones?: Array<{ id: string; kind: 'weatherCity' | 'customEngine'; deletedAt: number }>;
}

export interface SyncConflict {
  kind: TombstoneKind | 'settings' | 'bookmark';
  id: string;
  label: string;
  kept: 'local' | 'remote';
  localUpdatedAt: number;
  remoteUpdatedAt: number;
  reason: string;
}

export interface MergeReport {
  at: string;
  added: number;
  updated: number;
  deleted: number;
  conflictsKeptLocal: number;
  conflictsKeptRemote: number;
  conflicts: SyncConflict[];
}

export interface SyncRouteStatus {
  lastSyncedAt: string | null;
  route: SyncRouteKind | 'manual' | null;
  result: string;
  backupState?: string | null;
  wallpaperNote?: string | null;
  needsReconnect?: boolean;
  lastReport?: MergeReport | null;
}

export interface SyncState {
  lastGeneration: number;
  lastEnvelopeHash: string | null;
  lastEtag: string | null;
  base: SyncBaseSnapshot | null;
  previousBase?: SyncBaseSnapshot | null;
  knownAncestors?: string[];
  lastVaultSalt?: string | null;
  lastKdfIterations?: number | null;
  lastKeyVerifier?: string | null;
  fileEnabled: boolean;
  webdavEnabled: boolean;
  bookmarksEnabled: boolean;
  bookmarksInitialized: boolean;
  primaryRoute: SyncRouteKind;
  rememberKey: boolean;
  failedWallpaper?: { remoteHash: string; localHash: string } | null;
  pendingRemoteApply?: boolean;
  status: SyncRouteStatus;
}

export const EMPTY_SYNC_ORDER_KEYS: SyncOrderKeys = {
  dials: {},
  folders: {},
  todos: {},
};

export function createEmptySyncState(): SyncState {
  return {
    lastGeneration: 0,
    lastEnvelopeHash: null,
    lastEtag: null,
    base: null,
    previousBase: null,
    knownAncestors: [],
    lastVaultSalt: null,
    lastKdfIterations: null,
    lastKeyVerifier: null,
    fileEnabled: false,
    webdavEnabled: false,
    bookmarksEnabled: false,
    bookmarksInitialized: false,
    primaryRoute: 'file',
    rememberKey: false,
    failedWallpaper: null,
    status: {
      lastSyncedAt: null,
      route: null,
      result: 'Not synced yet.',
      backupState: null,
      wallpaperNote: null,
      needsReconnect: false,
      lastReport: null,
    },
  };
}
