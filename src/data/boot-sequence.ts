import type { Doc } from '../types';

/**
 * Boot orchestration, kept free of DOM and storage so its ordering can be
 * tested directly: snapshot paints first, the authoritative document loads
 * after, and a skeleton is only ever shown once the load has been slow.
 */
export const SKELETON_DELAY_MS = 1000;

export interface BootSequenceHooks {
  readSnapshot: () => Doc | null;
  clearSnapshot?: () => void;
  loadAuthoritative: () => Promise<Doc>;
  /** Paints the grid from `doc`; called before the load resolves for a snapshot. */
  render: (doc: Doc, source: 'snapshot' | 'authoritative') => void;
  /** Called when the authoritative doc has the same content as the snapshot. */
  adopt: (doc: Doc, previous: Doc) => void;
  showSkeleton: () => void;
  hideSkeleton: () => void;
  log: (message: string) => void;
  now?: () => number;
  skeletonDelayMs?: number;
}

export interface BootOutcome {
  fromSnapshot: boolean;
  firstPaintMs: number | null;
  fullLoadMs: number;
  skeletonShown: boolean;
  /** True when the authoritative document had to replace the snapshot paint. */
  repainted: boolean;
}

function sameContent(a: Doc, b: Doc): boolean {
  return (
    a.revision === b.revision &&
    a.schemaVersion === b.schemaVersion &&
    a.deviceId === b.deviceId &&
    a.updatedAt === b.updatedAt &&
    (a.writeNonce ?? null) === (b.writeNonce ?? null)
  );
}

export async function runBootSequence(hooks: BootSequenceHooks): Promise<BootOutcome> {
  const now = hooks.now ?? (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));
  const start = now();
  const delay = hooks.skeletonDelayMs ?? SKELETON_DELAY_MS;

  let skeletonTimer: ReturnType<typeof setTimeout> | null = null;
  let skeletonShown = false;
  let snapshot: Doc | null = null;
  let firstPaintMs: number | null = null;

  snapshot = hooks.readSnapshot();
  if (snapshot) {
    try {
      hooks.render(snapshot, 'snapshot');
      firstPaintMs = Math.round((now() - start) * 10) / 10;
      hooks.log(`first dial paint ${firstPaintMs} ms from snapshot`);
    } catch (err) {
      hooks.clearSnapshot?.();
      snapshot = null;
      firstPaintMs = null;
      hooks.log(`snapshot render failed; cleared cache (${err instanceof Error ? err.message : String(err)})`);
    }
  }
  if (!snapshot) {
    skeletonTimer = setTimeout(() => {
      skeletonTimer = null;
      skeletonShown = true;
      hooks.showSkeleton();
      hooks.log(`no snapshot; skeleton shown after ${delay} ms`);
    }, delay);
  }

  let authoritative: Doc;
  try {
    authoritative = await hooks.loadAuthoritative();
  } finally {
    if (skeletonTimer !== null) {
      clearTimeout(skeletonTimer);
      skeletonTimer = null;
    }
    if (skeletonShown) hooks.hideSkeleton();
  }

  let repainted = false;
  if (!snapshot) {
    hooks.render(authoritative, 'authoritative');
    firstPaintMs = Math.round((now() - start) * 10) / 10;
  } else if (sameContent(snapshot, authoritative)) {
    hooks.adopt(authoritative, snapshot);
  } else {
    repainted = true;
    hooks.render(authoritative, 'authoritative');
  }

  const fullLoadMs = Math.round((now() - start) * 10) / 10;
  hooks.log(`full load ${fullLoadMs} ms (${snapshot ? (repainted ? 'snapshot replaced' : 'snapshot confirmed') : 'no snapshot'})`);
  return { fromSnapshot: snapshot !== null, firstPaintMs, fullLoadMs, skeletonShown, repainted };
}
