import type { Doc, ImportReport } from '../types';
import type { ParsedLegacy } from './legacy';
import { encodeBase64 } from './base64';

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

/**
 * Decodes and re-encodes a downloaded icon to a small capped thumbnail (the same
 * target size and approach as the UI's own `compressIcon`). Lives on the UI side
 * (canvas/DOM) and is injected here exactly like `fetchImpl`, so this module stays
 * free of DOM/canvas code and testable with a plain injected function. If resizing
 * fails for any reason, the caller keeps the original bytes.
 */
export type IconResize = (dataUrl: string) => Promise<string>;

export interface DownloadIconOptions {
  fetchImpl?: IconFetch;
  timeoutMs?: number;
  maxBytes?: number;
  resize?: IconResize;
}

export interface DownloadManyOptions extends DownloadIconOptions {
  concurrency?: number;
}

function toDataUrl(bytes: Uint8Array, mime: string): string {
  return `data:${mime};base64,${encodeBase64(bytes)}`;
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

    const dataUrl = toDataUrl(bytes, contentType);
    let finalDataUrl = dataUrl;
    if (options.resize) {
      try {
        finalDataUrl = await options.resize(dataUrl);
      } catch {
        // Could not decode/resize this one icon: keep the original bytes rather
        // than failing the import for it.
        finalDataUrl = dataUrl;
      }
    }

    return { ok: true, dataUrl: finalDataUrl, bytes: bytes.byteLength };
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

function remoteUrlsByDialUrl(parsed: ParsedLegacy): Map<string, string> {
  const remoteByUrl = new Map<string, string>();
  for (const dial of parsed.dials) {
    if (typeof dial.sourceIconUrl === 'string' && dial.sourceIconUrl.length > 0) {
      if (!remoteByUrl.has(urlKey(dial.url))) remoteByUrl.set(urlKey(dial.url), dial.sourceIconUrl);
    }
  }
  return remoteByUrl;
}

/**
 * The remote icon URLs that still need downloading for `doc` as it stands right
 * now: matched to `doc`'s dials by URL, skipping any dial that already carries a
 * user-uploaded icon (which a backup icon must never overwrite). Independent of
 * how long the resulting download takes, so it can be computed once up front and
 * the result applied later against whatever the current document has become
 * (see `applyLegacyIconsInPlace`), instead of forcing the whole import onto the
 * document as it existed when the download started.
 */
export function pendingLegacyIconUrls(doc: Doc, parsed: ParsedLegacy): string[] {
  const remoteByUrl = remoteUrlsByDialUrl(parsed);
  const pending = new Set<string>();
  for (const dial of doc.dials) {
    const sourceIconUrl = remoteByUrl.get(urlKey(dial.url));
    if (!sourceIconUrl) continue;
    if (dial.iconSource === 'user' && dial.iconData) continue;
    pending.add(sourceIconUrl);
  }
  return [...pending];
}

/**
 * Attaches already-downloaded icons to `doc`'s dials in place, matched by dial
 * URL against the backup's remote icon links, same matching rule as
 * `pendingLegacyIconUrls`. Mutates `doc` directly, so it can be used as a
 * `DocStore` mutator and applied against whichever document is current at
 * completion time -- never a document snapshot captured when the download
 * started.
 */
export function applyLegacyIconsInPlace(
  doc: Doc,
  parsed: ParsedLegacy,
  downloads: Map<string, IconDownload>,
  report: ImportReport,
): void {
  const remoteByUrl = remoteUrlsByDialUrl(parsed);
  const reportIcons = { total: 0, downloaded: 0, failed: [] as string[], keptExisting: [] as string[] };
  report.icons = reportIcons;

  for (const dial of doc.dials) {
    const sourceIconUrl = remoteByUrl.get(urlKey(dial.url));
    if (!sourceIconUrl) continue;
    reportIcons.total += 1;
    if (dial.iconSource === 'user' && dial.iconData) {
      reportIcons.keptExisting.push(dial.title);
      continue;
    }
    const result = downloads.get(sourceIconUrl);
    if (result?.ok) {
      dial.iconType = 'upload';
      dial.iconData = result.dataUrl;
      dial.iconSource = 'backup';
      dial.sourceIconUrl = sourceIconUrl;
      reportIcons.downloaded += 1;
    } else {
      reportIcons.failed.push(dial.title);
    }
  }
}

/** Same as `applyLegacyIconsInPlace`, but returns a new document rather than mutating. */
export function applyLegacyIcons(
  doc: Doc,
  parsed: ParsedLegacy,
  downloads: Map<string, IconDownload>,
  report: ImportReport,
): Doc {
  const next: Doc = structuredClone(doc);
  applyLegacyIconsInPlace(next, parsed, downloads, report);
  return next;
}

export interface AttachIconsOptions extends DownloadManyOptions {}

/**
 * Downloads the icons referenced by a legacy backup for `doc` as it stands right
 * now, and attaches them to the matching dials, returning a new document. A
 * convenience wrapper over `pendingLegacyIconUrls` + `downloadIcons` +
 * `applyLegacyIcons` for callers that don't need to defer the attach step to a
 * later, fresher document (see `applyLegacyIconsInPlace` for that case).
 */
export async function attachLegacyIcons(
  doc: Doc,
  parsed: ParsedLegacy,
  report: ImportReport,
  options: AttachIconsOptions = {},
): Promise<Doc> {
  const urls = pendingLegacyIconUrls(doc, parsed);
  const downloads = urls.length > 0 ? await downloadIcons(urls, options) : new Map<string, IconDownload>();
  return applyLegacyIcons(doc, parsed, downloads, report);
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
