import { SYNC_MAX_ENVELOPE_BYTES } from './types';
import { parseEnvelopeShape } from './crypto';
import { extensionApi } from '../platform/index';

export const WEBDAV_CONFIG_KEY = 'sync.webdav.v1';
export const DEFAULT_WEBDAV_TIMEOUT_MS = 20_000;

export interface WebDavConfig {
  url: string;
  username: string;
  /** Stored only in local extension storage; never placed in envelopes, docs or logs. */
  appPassword: string;
}

function getExtStorage(): {
  get: (k: string) => Promise<Record<string, unknown>>;
  set: (obj: Record<string, unknown>) => Promise<void>;
  remove: (k: string) => Promise<void>;
} | null {
  return extensionApi('storage')?.storage?.local ?? null;
}

let memoryConfig: WebDavConfig | null = null;

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1' || h.endsWith('.localhost');
}

export function isValidWebDavUrl(raw: string): boolean {
  try {
    const u = new URL(raw.trim());
    if (u.username || u.password) return false;
    if (!u.hostname || u.hostname.includes('*')) return false;
    if (u.protocol === 'https:') return true;
    if (u.protocol === 'http:' && isLoopbackHost(u.hostname)) return true;
    return false;
  } catch {
    return false;
  }
}

function normalizeConfig(raw: unknown): WebDavConfig | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.url !== 'string' || !isValidWebDavUrl(obj.url)) return null;
  if (typeof obj.username !== 'string' || typeof obj.appPassword !== 'string') return null;
  if (obj.username.trim().length === 0 || obj.appPassword.length === 0) return null;
  return {
    url: obj.url.trim(),
    username: obj.username,
    appPassword: obj.appPassword,
  };
}

export async function loadWebDavConfig(): Promise<WebDavConfig | null> {
  const st = getExtStorage();
  if (st) {
    const got = await st.get(WEBDAV_CONFIG_KEY);
    return normalizeConfig(got?.[WEBDAV_CONFIG_KEY]);
  }
  return memoryConfig ? { ...memoryConfig } : null;
}

export async function saveWebDavConfig(cfg: WebDavConfig): Promise<void> {
  const clean = normalizeConfig(cfg);
  if (!clean) throw new Error('Enter a valid https WebDAV file URL (or http://localhost for local testing), username and app password.');
  const st = getExtStorage();
  if (st) {
    try {
      await st.set({ [WEBDAV_CONFIG_KEY]: clean });
    } catch (err) {
      const name = (err as { name?: string } | null)?.name;
      const msg = String((err as Error | null)?.message ?? '');
      if (name === 'QuotaExceededError' || /quota/i.test(msg)) {
        throw new Error('Browser storage is full. Could not save WebDAV settings.');
      }
      throw new Error(msg || 'Could not save WebDAV settings.');
    }
    return;
  }
  memoryConfig = { ...clean };
}

export async function clearWebDavConfig(): Promise<void> {
  memoryConfig = null;
  const st = getExtStorage();
  if (st) await st.remove(WEBDAV_CONFIG_KEY);
}

function encodeBasicAuth(username: string, appPassword: string): string {
  const bytes = new TextEncoder().encode(`${username}:${appPassword}`);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
  return `Basic ${btoa(bin)}`;
}

export type WebDavErrorCode = 'auth' | 'url' | 'precondition' | 'tls' | 'cors' | 'timeout' | 'oversized' | 'error';

export type WebDavGetResult =
  | { ok: true; empty: boolean; text: string; etag: string | null }
  | { ok: false; code: WebDavErrorCode; status?: number; error: string };

export type WebDavPutResult =
  | { ok: true; etag: string | null; usedFallback: boolean }
  | { ok: false; code: WebDavErrorCode; status?: number; error: string };

async function fetchWithTimeout<T>(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  consume: (res: Response) => Promise<T>,
  timeoutMs = DEFAULT_WEBDAV_TIMEOUT_MS,
): Promise<{ res: Response; body: T }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  (timer as unknown as { unref?: () => void }).unref?.();
  try {
    const res = await fetchImpl(url, { ...init, signal: controller.signal });
    // Keep the abort timer active through body read so stalled streams time out.
    const body = await consume(res);
    return { res, body };
  } finally {
    clearTimeout(timer);
  }
}

function mapNetworkError(err: unknown): { code: WebDavErrorCode; error: string } {
  const name = (err as { name?: string } | null)?.name;
  const msg = String((err as Error | null)?.message ?? err ?? '');
  if (name === 'AbortError' || /abort|timed out|timeout/i.test(msg)) {
    return {
      code: 'timeout',
      error: 'WebDAV request timed out. Check your connection and server, then try again.',
    };
  }
  if (/cert|ssl|tls|self.signed|handshake/i.test(msg)) {
    return {
      code: 'tls',
      error: 'HTTPS/TLS connection failed. Check that the server certificate is valid and the URL starts with https://.',
    };
  }
  if (/redirect/i.test(msg)) {
    return {
      code: 'url',
      error: 'WebDAV server redirected the request. Enter the final https:// file URL directly so credentials are never forwarded.',
    };
  }
  if (/cors|failed to fetch|networkerror|network request failed|load failed/i.test(msg) || err instanceof TypeError) {
    return {
      code: 'cors',
      error: 'Could not reach the WebDAV server (CORS or network error). Check the URL, server CORS headers, and site permission.',
    };
  }
  return {
    code: 'error',
    error: 'WebDAV request failed. Check your server URL and connection.',
  };
}

function mapHttpError(status: number, action: 'read' | 'write'): { code: WebDavErrorCode; error: string } {
  if (status === 401 || status === 403) {
    return {
      code: 'auth',
      error: 'WebDAV rejected the login (wrong username or app password). Check your credentials and make sure you used an app password.',
    };
  }
  if (status === 412) {
    return {
      code: 'precondition',
      error: 'The remote sync file changed on the server before upload finished. Sync again to merge the latest copy.',
    };
  }
  if (status === 404 || status === 405 || status === 409) {
    return {
      code: 'url',
      error: `WebDAV ${action} failed (HTTP ${status}). Check that the full file URL is correct and its parent folder already exists.`,
    };
  }
  return {
    code: 'error',
    error: `WebDAV ${action} failed with HTTP ${status}. Check the server status and WebDAV URL.`,
  };
}

export async function webdavGet(
  cfg: WebDavConfig,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = DEFAULT_WEBDAV_TIMEOUT_MS,
): Promise<WebDavGetResult> {
  if (!isValidWebDavUrl(cfg.url)) {
    return { ok: false, code: 'url', error: 'WebDAV URL must use https:// (plain http:// is allowed only for localhost).' };
  }
  let result: { res: Response; body: string | null };
  try {
    result = await fetchWithTimeout(
      fetchImpl,
      cfg.url,
      {
        method: 'GET',
        headers: {
          Authorization: encodeBasicAuth(cfg.username, cfg.appPassword),
          Accept: 'application/json',
        },
        cache: 'no-store',
        redirect: 'error',
      },
      async (res) => {
        if (res.status === 404 || !res.ok) return '';
        const lenHeader = res.headers.get('content-length') ?? res.headers.get('Content-Length');
        const declaredLen = lenHeader ? Number.parseInt(lenHeader, 10) : NaN;
        if (Number.isFinite(declaredLen) && declaredLen > SYNC_MAX_ENVELOPE_BYTES) {
          await res.body?.cancel().catch(() => undefined);
          return null;
        }
        if (res.body && typeof res.body.getReader === 'function') {
          const reader = res.body.getReader();
          const chunks: Uint8Array[] = [];
          let total = 0;
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              if (value && value.byteLength > 0) {
                total += value.byteLength;
                if (total > SYNC_MAX_ENVELOPE_BYTES) {
                  await reader.cancel().catch(() => undefined);
                  return null;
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
          return new TextDecoder().decode(merged);
        }
        const rawText = await res.text();
        if (new TextEncoder().encode(rawText).byteLength > SYNC_MAX_ENVELOPE_BYTES) return null;
        return rawText;
      },
      timeoutMs,
    );
  } catch (err) {
    const mapped = mapNetworkError(err);
    return { ok: false, code: mapped.code, error: mapped.error };
  }

  const { res, body: text } = result;
  if (res.status === 404) {
    return { ok: true, empty: true, text: '', etag: null };
  }
  if (!res.ok) {
    const mapped = mapHttpError(res.status, 'read');
    return { ok: false, code: mapped.code, status: res.status, error: mapped.error };
  }
  if (text === null || new TextEncoder().encode(text).byteLength > SYNC_MAX_ENVELOPE_BYTES) {
    return { ok: false, code: 'oversized', error: 'Remote WebDAV sync file exceeds the 16 MB safety limit.' };
  }
  return {
    ok: true,
    empty: text.trim().length === 0,
    text,
    etag: res.headers.get('etag') ?? res.headers.get('ETag') ?? null,
  };
}

export async function webdavPut(
  cfg: WebDavConfig,
  envelopeText: string,
  opts: {
    etag?: string | null;
    expectedGeneration?: number;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
  } = {},
): Promise<WebDavPutResult> {
  if (!isValidWebDavUrl(cfg.url)) {
    return { ok: false, code: 'url', error: 'WebDAV URL must use https:// (plain http:// is allowed only for localhost).' };
  }
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_WEBDAV_TIMEOUT_MS;
  const auth = encodeBasicAuth(cfg.username, cfg.appPassword);

  const doPut = async (includeIfMatch: boolean): Promise<Response> => {
    const headers: Record<string, string> = {
      Authorization: auth,
      'Content-Type': 'application/json',
    };
    if (includeIfMatch && opts.etag) headers['If-Match'] = opts.etag;
    const { res } = await fetchWithTimeout(
      fetchImpl,
      cfg.url,
      {
        method: 'PUT',
        headers,
        body: envelopeText,
        redirect: 'error',
      },
      async (response) => {
        // Drain a small bounded prefix of the PUT response body and cancel any oversized stream.
        const MAX_PUT_DRAIN_BYTES = 64 * 1024;
        if (response.body && typeof response.body.getReader === 'function') {
          const reader = response.body.getReader();
          let total = 0;
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              if (value) total += value.byteLength;
              if (total > MAX_PUT_DRAIN_BYTES) {
                try { await reader.cancel(); } catch { /* ignore */ }
                break;
              }
            }
          } catch {
            try { await reader.cancel(); } catch { /* ignore */ }
          } finally {
            try { reader.releaseLock(); } catch { /* ignore */ }
          }
          return '';
        }
        await response.text?.().catch(() => '');
        return '';
      },
      timeoutMs,
    );
    return res;
  };

  if (opts.etag) {
    let res: Response;
    try {
      res = await doPut(true);
    } catch (err) {
      const mapped = mapNetworkError(err);
      return { ok: false, code: mapped.code, error: mapped.error };
    }
    if (res.ok) {
      return {
        ok: true,
        etag: res.headers.get('etag') ?? res.headers.get('ETag') ?? null,
        usedFallback: false,
      };
    }
    if (res.status === 412) {
      const mapped = mapHttpError(412, 'write');
      return { ok: false, code: mapped.code, status: 412, error: mapped.error };
    }
    if (res.status !== 400 && res.status !== 501) {
      const mapped = mapHttpError(res.status, 'write');
      return { ok: false, code: mapped.code, status: res.status, error: mapped.error };
    }
    // Server rejected If-Match (400/501): fall through to generation check.
  }

  // Fallback: verify remote generation before issuing plain PUT.
  if (typeof opts.expectedGeneration === 'number') {
    const check = await webdavGet(cfg, fetchImpl, timeoutMs);
    if (!check.ok) {
      return { ok: false, code: check.code, status: check.status, error: check.error };
    }
    if (!check.empty) {
      const shape = parseEnvelopeShape(check.text);
      if (!shape.ok) {
        return {
          ok: false,
          code: 'precondition',
          error: 'Remote WebDAV file is not a Free New Tab sync file. Choose a new file path or an existing sync file so unrelated data is not overwritten.',
        };
      }
      if (shape.envelope.generation > opts.expectedGeneration) {
        return {
          ok: false,
          code: 'precondition',
          error: `Remote WebDAV file already has a newer generation (${shape.envelope.generation}). Sync again to merge before uploading.`,
        };
      }
    }
  }

  let fallbackRes: Response;
  try {
    fallbackRes = await doPut(false);
  } catch (err) {
    const mapped = mapNetworkError(err);
    return { ok: false, code: mapped.code, error: mapped.error };
  }
  if (!fallbackRes.ok) {
    const mapped = mapHttpError(fallbackRes.status, 'write');
    return { ok: false, code: mapped.code, status: fallbackRes.status, error: mapped.error };
  }
  return {
    ok: true,
    etag: fallbackRes.headers.get('etag') ?? fallbackRes.headers.get('ETag') ?? null,
    usedFallback: true,
  };
}
