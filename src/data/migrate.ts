import { SCHEMA_VERSION } from '../config';

export const PRE_MIGRATION_BACKUP_PREFIX = 'doc.v1.pre-migration.';

const PRESET_AVG_COLORS: Record<string, string> = {
  'quiet-dusk': '#161c24',
  'slate-horizon': '#1f2429',
  'moss-light': '#18231f',
  'ember-ridge': '#231917',
  tide: '#151f26',
  'paper-night': '#17191b',
};

const GRADIENT_AVG_COLORS: Record<string, string> = {
  'accent-fade': '#12223a',
  'deep-sea': '#102023',
  clay: '#261d1d',
  'violet-hush': '#1e1929',
  graphite: '#191c1f',
};

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function validTimestamp(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function inferAvgColor(wp: Record<string, unknown>): string {
  if (typeof wp.avgColor === 'string' && wp.avgColor.trim().length > 0) return wp.avgColor.trim();
  const mode = wp.mode;
  if (mode === 'preset' && typeof wp.presetId === 'string' && PRESET_AVG_COLORS[wp.presetId]) {
    return PRESET_AVG_COLORS[wp.presetId];
  }
  if (mode === 'gradient' && typeof wp.gradientId === 'string' && GRADIENT_AVG_COLORS[wp.gradientId]) {
    return GRADIENT_AVG_COLORS[wp.gradientId];
  }
  if (typeof wp.color === 'string' && wp.color.trim().length > 0) return wp.color.trim();
  return '#121417';
}

/**
 * Deterministically upgrades a schema v1 document (1.0.8 and earlier) to v2.
 * Never mutates the input object. Throws on corrupt structure so the runner
 * can fail cleanly and leave the stored document untouched.
 */
export function migrateV1ToV2(raw: Record<string, unknown>, now = Date.now()): Record<string, unknown> {
  if (!Array.isArray(raw.dials) || !Array.isArray(raw.folders)) {
    throw new Error('Cannot migrate v1 document: missing dials or folders array.');
  }
  const copy = structuredClone(raw);
  const parsedDocTs = typeof copy.updatedAt === 'string' ? Date.parse(copy.updatedAt) : NaN;
  const docTs = Number.isFinite(parsedDocTs) && parsedDocTs >= 0 ? parsedDocTs : now;

  copy.dials = (copy.dials as unknown[]).map((item) => {
    if (!isObj(item)) return item;
    const createdAt = validTimestamp(item.createdAt, docTs);
    return {
      ...item,
      createdAt,
      updatedAt: validTimestamp(item.updatedAt, createdAt),
    };
  });

  copy.folders = (copy.folders as unknown[]).map((item) => {
    if (!isObj(item)) return item;
    return {
      ...item,
      updatedAt: validTimestamp(item.updatedAt, docTs),
    };
  });

  copy.todos = Array.isArray(copy.todos)
    ? copy.todos.map((item) => {
        if (!isObj(item)) return item;
        const createdAt = validTimestamp(item.createdAt, docTs);
        return {
          ...item,
          createdAt,
          updatedAt: validTimestamp(item.updatedAt, createdAt),
        };
      })
    : [];

  copy.notes = Array.isArray(copy.notes)
    ? copy.notes.map((item) => {
        if (!isObj(item)) return item;
        return {
          ...item,
          updatedAt: validTimestamp(item.updatedAt, docTs),
        };
      })
    : [];

  copy.tombstones = Array.isArray(copy.tombstones) ? copy.tombstones : [];

  const settings = isObj(copy.settings) ? { ...copy.settings } : {};
  // Existing 1.0.8 upgraders should never be shown fresh-install onboarding.
  settings.onboardingCompleted = true;
  if (isObj(settings.wallpaper)) {
    settings.wallpaper = {
      ...settings.wallpaper,
      avgColor: inferAvgColor(settings.wallpaper),
    };
  }
  copy.settings = settings;
  copy.schemaVersion = 2;
  return copy;
}

export type MigrationStep = (raw: Record<string, unknown>, now: number) => Record<string, unknown>;

const DEFAULT_STEPS: Record<number, MigrationStep> = {
  1: migrateV1ToV2,
};

export type MigrationResult =
  | { ok: true; doc: Record<string, unknown>; migrated: boolean; fromVersion: number }
  | { ok: false; error: string; fromVersion?: number };

export function migrateRawDoc(
  raw: unknown,
  options: { now?: number; targetVersion?: number; steps?: Record<number, MigrationStep> } = {},
): MigrationResult {
  if (!isObj(raw)) {
    return { ok: false, error: 'File is not a JSON object.' };
  }
  const fromVersion = raw.schemaVersion;
  const targetVersion = options.targetVersion ?? SCHEMA_VERSION;
  if (typeof fromVersion !== 'number' || !Number.isInteger(fromVersion) || fromVersion < 1) {
    return { ok: false, error: `Unsupported schema version: ${String(fromVersion)}` };
  }
  if (fromVersion > targetVersion) {
    return { ok: false, error: `Unsupported schema version: ${fromVersion}`, fromVersion };
  }
  if (fromVersion === targetVersion) {
    return { ok: true, doc: raw, migrated: false, fromVersion };
  }

  const now = options.now ?? Date.now();
  const steps = options.steps ?? DEFAULT_STEPS;
  let current = structuredClone(raw);
  let version = fromVersion;
  try {
    while (version < targetVersion) {
      const step = steps[version];
      if (!step) {
        return { ok: false, error: `No migration path from schema version ${version}.`, fromVersion };
      }
      current = step(current, now);
      version += 1;
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Migration failed.';
    return { ok: false, error: message, fromVersion };
  }
  return { ok: true, doc: current, migrated: true, fromVersion };
}
