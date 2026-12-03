/** Local-only boot timing, enabled by setting localStorage `fntDebug` to "1". */
export const DEBUG_KEY = 'fntDebug';

export function debugEnabled(): boolean {
  try {
    return (globalThis as { localStorage?: Storage }).localStorage?.getItem(DEBUG_KEY) === '1';
  } catch {
    return false;
  }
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
