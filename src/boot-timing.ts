/** Local-only boot timing, enabled by setting localStorage `fntDebug` to "1". */
export const DEBUG_KEY = 'fntDebug';
export const TIMINGS_KEY = 'fnt.timings.v1';
export const TIMINGS_MAX_ENTRIES = 10;

export interface BootTimingEntry {
  kind: 'cold' | 'warm';
  recordedAt: string;
  pageStartMs: number;
  snapshotPaintMs: number | null;
  authoritativeReadyMs: number | null;
  firstIconRenderMs: number | null;
  wallpaperReadyMs: number | null;
  fullLoadMs: number;
}

export interface StoredTimings {
  cold: BootTimingEntry[];
  warm: BootTimingEntry[];
}

interface ActiveMarks {
  startPerf: number;
  snapshotPaintMs: number | null;
  authoritativeReadyMs: number | null;
  firstIconRenderMs: number | null;
  wallpaperReadyMs: number | null;
}

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function perfMark(name: string): void {
  try {
    if (typeof performance !== 'undefined' && typeof performance.mark === 'function') {
      performance.mark(name);
    }
  } catch {
    /* ignore */
  }
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function getLocalStorage(): Storage | null {
  try {
    return (globalThis as { localStorage?: Storage }).localStorage ?? null;
  } catch {
    return null;
  }
}

let activeMarks: ActiveMarks = {
  startPerf: 0,
  snapshotPaintMs: null,
  authoritativeReadyMs: null,
  firstIconRenderMs: null,
  wallpaperReadyMs: null,
};

let lastBootTiming: BootTimingEntry | null = null;

export function debugEnabled(): boolean {
  try {
    return getLocalStorage()?.getItem(DEBUG_KEY) === '1';
  } catch {
    return false;
  }
}

export function startBootTiming(): void {
  activeMarks = {
    startPerf: nowMs(),
    snapshotPaintMs: null,
    authoritativeReadyMs: null,
    firstIconRenderMs: null,
    wallpaperReadyMs: null,
  };
  perfMark('fnt:page-start');
}

function elapsedSinceStart(): number {
  return round1(Math.max(0, nowMs() - activeMarks.startPerf));
}

export function markSnapshotPaint(): void {
  if (activeMarks.snapshotPaintMs !== null) return;
  activeMarks.snapshotPaintMs = elapsedSinceStart();
  perfMark('fnt:snapshot-paint');
}

export function markAuthoritativeReady(): void {
  if (activeMarks.authoritativeReadyMs !== null) return;
  activeMarks.authoritativeReadyMs = elapsedSinceStart();
  perfMark('fnt:authoritative-ready');
}

export function markFirstIconRender(): void {
  if (activeMarks.firstIconRenderMs !== null) return;
  activeMarks.firstIconRenderMs = elapsedSinceStart();
  perfMark('fnt:first-icon-render');
}

export function markWallpaperReady(): void {
  if (activeMarks.wallpaperReadyMs !== null) return;
  activeMarks.wallpaperReadyMs = elapsedSinceStart();
  perfMark('fnt:wallpaper-ready');
}

function isTimingEntry(v: unknown): v is BootTimingEntry {
  if (typeof v !== 'object' || v === null) return false;
  const e = v as Partial<BootTimingEntry>;
  return (e.kind === 'cold' || e.kind === 'warm') && typeof e.fullLoadMs === 'number' && typeof e.recordedAt === 'string';
}

export function readStoredTimings(): StoredTimings {
  const s = getLocalStorage();
  if (!s) return { cold: [], warm: [] };
  try {
    const raw = s.getItem(TIMINGS_KEY);
    if (!raw) return { cold: [], warm: [] };
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return { cold: [], warm: [] };
    const obj = parsed as Partial<StoredTimings>;
    const cold = Array.isArray(obj.cold) ? obj.cold.filter(isTimingEntry).slice(-TIMINGS_MAX_ENTRIES) : [];
    const warm = Array.isArray(obj.warm) ? obj.warm.filter(isTimingEntry).slice(-TIMINGS_MAX_ENTRIES) : [];
    return { cold, warm };
  } catch {
    return { cold: [], warm: [] };
  }
}

export function getLastBootTiming(): BootTimingEntry | null {
  return lastBootTiming;
}

export function finalizeBootTiming(kind: 'cold' | 'warm', fullLoadMs: number): BootTimingEntry {
  const entry: BootTimingEntry = {
    kind,
    recordedAt: new Date().toISOString(),
    pageStartMs: 0,
    snapshotPaintMs: activeMarks.snapshotPaintMs,
    authoritativeReadyMs: activeMarks.authoritativeReadyMs,
    firstIconRenderMs: activeMarks.firstIconRenderMs,
    wallpaperReadyMs: activeMarks.wallpaperReadyMs,
    fullLoadMs: round1(fullLoadMs),
  };
  lastBootTiming = entry;
  if (debugEnabled()) {
    const s = getLocalStorage();
    if (s) {
      try {
        const stored = readStoredTimings();
        const nextList = [...stored[kind], entry].slice(-TIMINGS_MAX_ENTRIES);
        stored[kind] = nextList;
        s.setItem(TIMINGS_KEY, JSON.stringify(stored));
      } catch {
        /* local storage unavailable or full */
      }
    }
  }
  return entry;
}

export function bootLog(message: string): void {
  if (!debugEnabled()) return;
  console.info(`[fnt] ${message}`);
}

/** One-line summary for the developer console, only under the debug flag. */
export function logBootSummary(outcome: {
  firstPaintMs: number | null;
  fullLoadMs: number;
  fromSnapshot: boolean;
  skeletonShown: boolean;
}): void {
  if (!debugEnabled()) return;
  const paint = outcome.firstPaintMs === null ? 'n/a' : `${outcome.firstPaintMs} ms`;
  console.info(
    `[fnt] boot: first dial paint ${paint} (${outcome.fromSnapshot ? 'snapshot' : 'authoritative'}), ` +
      `full load ${outcome.fullLoadMs} ms, skeleton ${outcome.skeletonShown ? 'shown' : 'not shown'}`,
  );
}

/** Exposes timings on <html> so they can be read from devtools without the console flag. */
export function recordBootTimings(outcome: BootOutcomeLike): void {
  try {
    const root = (globalThis as { document?: Document }).document?.documentElement;
    if (!root) return;
    if (outcome.firstPaintMs !== null) root.dataset.bootFirstPaint = String(outcome.firstPaintMs);
    root.dataset.bootFullLoad = String(outcome.fullLoadMs);
  } catch {
    /* ignore */
  }
}

interface BootOutcomeLike {
  firstPaintMs: number | null;
  fullLoadMs: number;
}
