import type { Doc } from '../types';
import { APP_VERSION, SCHEMA_VERSION } from '../config';
import { SNAPSHOT_KEY } from './snapshot';
import { isFirefox } from '../platform/index';
import type { BootTimingEntry, StoredTimings } from '../boot-timing';

export type BrowserFamily = 'firefox' | 'chromium' | 'unknown';

export function detectBrowserFamily(ua?: string, ffOverride?: boolean): BrowserFamily {
  if (ffOverride === true || (ffOverride === undefined && isFirefox())) return 'firefox';
  const agent = ua ?? (typeof navigator !== 'undefined' ? navigator.userAgent ?? '' : '');
  if (/firefox/i.test(agent)) return 'firefox';
  if (/chrome|chromium|edg|brave|opera|vivaldi/i.test(agent)) return 'chromium';
  return 'unknown';
}

export function snapshotByteSize(storage?: Storage | null): number {
  const s = storage !== undefined
    ? storage
    : (() => {
        try {
          return (globalThis as { localStorage?: Storage }).localStorage ?? null;
        } catch {
          return null;
        }
      })();
  if (!s) return 0;
  try {
    const raw = s.getItem(SNAPSHOT_KEY);
    if (!raw) return 0;
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(raw).length;
    return raw.length;
  } catch {
    return 0;
  }
}

function fmtMs(value: number | null | undefined): string {
  return typeof value === 'number' && Number.isFinite(value) ? `${value}ms` : 'n/a';
}

function fmtTimingLine(entry: BootTimingEntry): string {
  return [
    entry.kind,
    `snapshot=${fmtMs(entry.snapshotPaintMs)}`,
    `auth=${fmtMs(entry.authoritativeReadyMs)}`,
    `icon=${fmtMs(entry.firstIconRenderMs)}`,
    `wp=${fmtMs(entry.wallpaperReadyMs)}`,
    `full=${fmtMs(entry.fullLoadMs)}`,
  ].join(' ');
}

export interface DiagnosticsInput {
  doc: Doc;
  version?: string;
  schemaVersion?: number;
  browser?: BrowserFamily;
  snapshotBytes?: number;
  lastTiming?: BootTimingEntry | null;
  storedTimings?: StoredTimings | null;
}

/**
 * Produces a scrubbed plain-text diagnostic report with counts, byte sizes,
 * browser family, version and local performance marks only. Never includes
 * URLs, titles, notes, to-dos, city names, custom engines or device IDs.
 */
export function buildDiagnosticsText(input: DiagnosticsInput): string {
  const { doc } = input;
  const version = input.version ?? APP_VERSION;
  const schemaVersion = input.schemaVersion ?? SCHEMA_VERSION;
  const browser = input.browser ?? detectBrowserFamily();
  const snapshotBytes = input.snapshotBytes ?? snapshotByteSize();
  const openTodos = doc.todos.filter((t) => !t.done).length;

  const lines: string[] = [
    'Free New Tab Diagnostics',
    `version: ${version}`,
    `schemaVersion: ${schemaVersion}`,
    `browser: ${browser}`,
    `counts: dials=${doc.dials.length} folders=${doc.folders.length} notes=${doc.notes.length} todos=${doc.todos.length} todosOpen=${openTodos}`,
    `snapshotBytes: ${snapshotBytes}`,
  ];

  if (input.lastTiming) {
    lines.push(`lastTiming: ${fmtTimingLine(input.lastTiming)}`);
  } else {
    lines.push('lastTiming: none');
  }

  const stored = input.storedTimings;
  if (stored) {
    lines.push(`storedTimings: cold=${stored.cold.length} warm=${stored.warm.length}`);
    for (const entry of stored.cold) {
      lines.push(`  ${fmtTimingLine(entry)}`);
    }
    for (const entry of stored.warm) {
      lines.push(`  ${fmtTimingLine(entry)}`);
    }
  } else {
    lines.push('storedTimings: cold=0 warm=0');
  }

  return lines.join('\n');
}
