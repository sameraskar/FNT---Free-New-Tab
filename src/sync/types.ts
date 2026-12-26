import type { Doc, TombstoneKind } from '../types';

export const SYNC_FORMAT_VERSION = 1 as const;
export const SYNC_PBKDF2_ITERATIONS = 600_000;
export const SYNC_MAX_ENVELOPE_BYTES = 16 * 1024 * 1024;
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

export interface SyncPayload {
  formatVersion: 1;
  doc: Omit<Doc, 'dials' | 'wallpaperMeta'> & {
    dials: StrippedSyncDial[];
    wallpaperMeta: null;
  };
  icons: Record<string, string>;
  orderKeys: SyncOrderKeys;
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
  settingsFields?: Record<string, string>;
  customEngines?: Record<string, string>;
  weatherCitiesHash?: string;
  weatherCities?: Record<string, string>;
}

export interface SyncConflict {
  kind: TombstoneKind | 'settings';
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
  primaryRoute: SyncRouteKind;
  rememberKey: boolean;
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
    primaryRoute: 'file',
    rememberKey: false,
    status: {
      lastSyncedAt: null,
      route: null,
      result: 'Not synced yet.',
      backupState: null,
      needsReconnect: false,
      lastReport: null,
    },
  };
}
