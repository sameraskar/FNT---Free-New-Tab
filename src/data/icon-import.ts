import type { Dial, Doc, ImportReport } from '../types';
import type { ParsedInfinity } from './infinity';

export const ICON_MAX_BYTES = 512 * 1024;
export const ICON_TIMEOUT_MS = 10_000;
export const ICON_CONCURRENCY = 4;

export type IconFetch = (input: string, init?: RequestInit) => Promise<Response>;

export type IconFailureReason = 'invalid-url' | 'http' | 'content-type' | 'too-large' | 'timeout' | 'network' | 'empty';

export interface IconDownloadOk {
  ok: true;
  dataUrl: string;
  bytes: number;
}

export interface IconDownloadFail {
  ok: false;
  reason: IconFailureReason;
}

export type IconDownload = IconDownloadOk | IconDownloadFail;

export interface DownloadIconOptions {
  fetchImpl?: IconFetch;
  timeoutMs?: number;
  maxBytes?: number;
}

export interface DownloadManyOptions extends DownloadIconOptions {
  concurrency?: number;
}

function base64(bytes: Uint8Array): string {
  const buf = (globalThis as { Buffer?: { from(b: Uint8Array): { toString(encoding: string): string } } }).Buffer;
  if (buf) return buf.from(bytes).toString('base64');
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function toDataUrl(bytes: Uint8Array, mime: string): string {
  return `data:${mime};base64,${base64(bytes)}`;
}

function isHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

/**
 * Downloads one icon into a data URL. Never throws: every failure is reported as
 * an IconDownloadFail so a bad icon can only cost that one dial its picture.
 */
export async function downloadIcon(url: string, options: DownloadIconOptions = {}): Promise<IconDownload> {
  if (!isHttpUrl(url)) return { ok: false, reason: 'invalid-url' };
  const fetchImpl = options.fetchImpl ?? (typeof fetch === 'function' ? (fetch as IconFetch) : null);
  if (!fetchImpl) return { ok: false, reason: 'network' };

  const timeoutMs = options.timeoutMs ?? ICON_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? ICON_MAX_BYTES;
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      controller?.abort();
      reject(new Error('icon download timed out'));
    }, timeoutMs);
  });

  try {
    const request = fetchImpl(url, {
      credentials: 'omit',
      redirect: 'follow',
      referrerPolicy: 'no-referrer',
      signal: controller?.signal,
    });
    const response = await Promise.race([request, timeout]);
    if (!response.ok) return { ok: false, reason: 'http' };

    const contentType = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    if (!contentType.startsWith('image/')) return { ok: false, reason: 'content-type' };

    const declared = Number(response.headers.get('content-length') ?? '');
    if (Number.isFinite(declared) && declared > maxBytes) return { ok: false, reason: 'too-large' };

    const bytes = new Uint8Array(await Promise.race([response.arrayBuffer(), timeout]));
    if (bytes.byteLength === 0) return { ok: false, reason: 'empty' };
    if (bytes.byteLength > maxBytes) return { ok: false, reason: 'too-large' };

    return { ok: true, dataUrl: toDataUrl(bytes, contentType), bytes: bytes.byteLength };
  } catch {
    return { ok: false, reason: timedOut ? 'timeout' : 'network' };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Downloads a set of URLs with a bounded worker pool and no duplicate requests. */
export async function downloadIcons(
  urls: string[],
  options: DownloadManyOptions = {},
): Promise<Map<string, IconDownload>> {
  const unique = [...new Set(urls)];
  const results = new Map<string, IconDownload>();
  const limit = Math.max(1, Math.min(16, options.concurrency ?? ICON_CONCURRENCY));
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < unique.length) {
      const index = next;
      next += 1;
      const url = unique[index];
      results.set(url, await downloadIcon(url, options));
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, unique.length) }, worker));
  return results;
}

const urlKey = (url: string): string => (url.endsWith('/') ? url.slice(0, -1) : url).toLowerCase();

export interface AttachIconsOptions extends DownloadManyOptions {}

/**
 * Downloads the icons referenced by an Infinity backup and attaches them to the
 * matching dials in `doc`. Matching uses the importer's own URL normalisation, so
 * in merge mode an icon lands on the dial that already existed instead of a copy.
 * A user-supplied upload icon is never overwritten.
 */
export async function attachInfinityIcons(
  doc: Doc,
  parsed: ParsedInfinity,
  report: ImportReport,
  options: AttachIconsOptions = {},
): Promise<Doc> {
  const remoteByUrl = new Map<string, string>();
  for (const dial of parsed.dials) {
    if (typeof dial.sourceIconUrl === 'string' && dial.sourceIconUrl.length > 0) {
      if (!remoteByUrl.has(urlKey(dial.url))) remoteByUrl.set(urlKey(dial.url), dial.sourceIconUrl);
    }
  }

  const next: Doc = structuredClone(doc);
  const reportIcons = { total: 0, downloaded: 0, failed: [] as string[], keptExisting: [] as string[] };
  report.icons = reportIcons;

  const targets: Array<{ dial: Dial; url: string }> = [];
  const pendingUrls = new Set<string>();
  for (const dial of next.dials) {
    const sourceIconUrl = remoteByUrl.get(urlKey(dial.url));
    if (!sourceIconUrl) continue;
    reportIcons.total += 1;
    if (dial.iconSource === 'user' && dial.iconData) {
      reportIcons.keptExisting.push(dial.title);
      continue;
    }
    targets.push({ dial, url: sourceIconUrl });
    pendingUrls.add(sourceIconUrl);
  }
  if (targets.length === 0) return next;

  const downloads = await downloadIcons([...pendingUrls], options);

  for (const { dial, url } of targets) {
    const result = downloads.get(url);
    if (result?.ok) {
      dial.iconType = 'upload';
      dial.iconData = result.dataUrl;
      dial.iconSource = 'backup';
      dial.sourceIconUrl = url;
      reportIcons.downloaded += 1;
    } else {
      reportIcons.failed.push(dial.title);
    }
  }

  return next;
}

export function describeIconFailure(reason: IconFailureReason): string {
  switch (reason) {
    case 'invalid-url':
      return 'not a web address';
    case 'http':
      return 'the server refused it';
    case 'content-type':
      return 'not an image';
    case 'too-large':
      return 'larger than 512 KB';
    case 'timeout':
      return 'timed out';
    case 'empty':
      return 'empty response';
    default:
      return 'network error';
  }
}
