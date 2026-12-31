import type { Doc, ImportReport } from '../types';
import type { ParsedLegacy } from './legacy';
import { encodeBase64 } from './base64';
import { MAX_ICON_DATA_URL_CHARS } from './icon-cap';
import { DATA_IMAGE_RE } from './util';

export const ICON_MAX_BYTES = 512 * 1024;
export const ICON_TIMEOUT_MS = 10_000;
export const ICON_CONCURRENCY = 4;

export type IconFetch = (input: string, init?: RequestInit) => Promise<Response>;

export type IconFailureReason = 'invalid-url' | 'http' | 'content-type' | 'too-large' | 'cap-exceeded' | 'timeout' | 'network' | 'empty';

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

const IMAGE_MIME_RE = /^image\/[a-z0-9.+-]+$/i;
const MAX_ICON_REDIRECTS = 3;

function isPrivateOrLocalHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!h || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true;
  if (!h.includes('.') && !h.includes(':')) return true;
  // Block ::/96 (unspecified, loopback, IPv4-compatible, IPv4-mapped), link-local/site-local (fe80::/9), ULA (fc00::/7), multicast (ff00::/8).
  if (h.startsWith('::') || /^fe[89a-f][0-9a-f]:/i.test(h) || /^f[cd][0-9a-f]{2}:/i.test(h) || /^ff[0-9a-f]{2}:/i.test(h)) return true;
  // NAT64 well-known (64:ff9b::/96) and local-use (64:ff9b:1::/48), plus 6to4 (2002::/16).
  if (h.startsWith('64:ff9b::') || h.startsWith('64:ff9b:1:') || h.startsWith('2002:')) return true;
  const ipv4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
  }
  return false;
}

function isSafeIconUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    if (isPrivateOrLocalHost(parsed.hostname)) return false;
    return true;
  } catch {
    return false;
  }
}

async function readBytesBounded(response: Response, maxBytes: number, timeout: Promise<never>): Promise<Uint8Array | 'too-large'> {
  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await Promise.race([reader.read(), timeout]);
        if (done) break;
        if (value && value.byteLength > 0) {
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => undefined);
            return 'too-large';
          }
          chunks.push(value);
        }
      }
    } finally {
      reader.releaseLock();
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return merged;
  }
  const bytes = new Uint8Array(await Promise.race([response.arrayBuffer(), timeout]));
  return bytes.byteLength > maxBytes ? 'too-large' : bytes;
}

/**
 * Downloads one icon into a data URL. Never throws: every failure is reported as
 * an IconDownloadFail so a bad icon can only cost that one dial its picture.
 */
export async function downloadIcon(url: string, options: DownloadIconOptions = {}): Promise<IconDownload> {
  if (!isSafeIconUrl(url)) return { ok: false, reason: 'invalid-url' };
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
    let currentUrl = url;
    let response: Response | null = null;
    for (let hop = 0; hop <= MAX_ICON_REDIRECTS; hop += 1) {
      const request = fetchImpl(currentUrl, {
        credentials: 'omit',
        redirect: 'manual',
        referrerPolicy: 'no-referrer',
        signal: controller?.signal,
      });
      response = await Promise.race([request, timeout]);
      if (response.status >= 300 && response.status < 400) {
        const loc = response.headers.get('location');
        if (!loc || hop === MAX_ICON_REDIRECTS) return { ok: false, reason: 'http' };
        let nextUrl: string;
        try {
          nextUrl = new URL(loc, currentUrl).toString();
        } catch {
          return { ok: false, reason: 'invalid-url' };
        }
        if (!isSafeIconUrl(nextUrl)) return { ok: false, reason: 'invalid-url' };
        currentUrl = nextUrl;
        continue;
      }
      break;
    }
    if (!response || !response.ok) return { ok: false, reason: 'http' };

    const contentType = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    if (!IMAGE_MIME_RE.test(contentType)) return { ok: false, reason: 'content-type' };

    const declared = Number(response.headers.get('content-length') ?? '');
    if (Number.isFinite(declared) && declared > maxBytes) return { ok: false, reason: 'too-large' };

    const readResult = await readBytesBounded(response, maxBytes, timeout);
    if (readResult === 'too-large') return { ok: false, reason: 'too-large' };
    const bytes = readResult;
    if (bytes.byteLength === 0) return { ok: false, reason: 'empty' };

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
    if (!DATA_IMAGE_RE.test(finalDataUrl)) {
      return { ok: false, reason: 'content-type' };
    }
    if (finalDataUrl.length > MAX_ICON_DATA_URL_CHARS) {
      return { ok: false, reason: 'cap-exceeded' };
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
 * completion time, never a document snapshot captured when the download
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
      // Clear the previous thumbnail so it regenerates from the new icon.
      delete dial.iconThumb;
      dial.iconSource = 'backup';
      dial.sourceIconUrl = sourceIconUrl;
      dial.updatedAt = Date.now();
      reportIcons.downloaded += 1;
    } else {
      reportIcons.failed.push(dial.title);
    }
  }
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
    case 'cap-exceeded':
      return 'exceeds the 32 KB icon limit';
    case 'timeout':
      return 'timed out';
    case 'empty':
      return 'empty response';
    default:
      return 'network error';
  }
}
