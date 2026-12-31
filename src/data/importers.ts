import type { Dial, Doc, Folder } from '../types';
import { letterColor } from './defaults';
import { sanitizeColor, sanitizeIconData, sanitizeUrl, validateDoc } from './doc';
import { MAX_ICON_DATA_URL_CHARS, enforceIconCap } from './icon-cap';
import { isObj as isPlainObj, uid as makeUid, utf8ByteLength } from './util';
export { utf8ByteLength };

export const MAX_IMPORTER_BYTES = 10 * 1024 * 1024;
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export type ImportSourceKind = 'netscape' | 'bonjourr' | 'csv' | 'json' | 'legacy' | 'collection';

export interface ImportedDialCandidate {
  title: string;
  url: string;
  folderName: string | null;
  iconData?: string;
  color?: string;
}

export interface ImportSkipReason {
  reason: string;
  detail: string;
}

export interface ParsedImport {
  ok: true;
  source: ImportSourceKind;
  dials: ImportedDialCandidate[];
  folders: string[];
  skipped: ImportSkipReason[];
  duplicatesInFile: number;
  unsafeUrlsDropped: number;
  iconsDropped: number;
  protoKeysStripped: number;
}

export interface ParsedImportFail {
  ok: false;
  error: string;
}

export type ParseImportResult = ParsedImport | ParsedImportFail;

export interface ImportPreview {
  source: ImportSourceKind;
  mode: 'merge' | 'replace';
  dialsFound: number;
  dialsToAdd: number;
  foldersToAdd: number;
  duplicatesSkipped: number;
  unsafeUrlsDropped: number;
  iconsDropped: number;
  protoKeysStripped: number;
  skipped: ImportSkipReason[];
}

const uid = (): string => makeUid('imp');

function checkByteSize(raw: string, maxBytes = MAX_IMPORTER_BYTES): string | null {
  const bytes = utf8ByteLength(raw);
  if (bytes > maxBytes) {
    const mb = (bytes / (1024 * 1024)).toFixed(1);
    const limitMb = (maxBytes / (1024 * 1024)).toFixed(0);
    return `File is ${mb} MB, exceeding the ${limitMb} MB import limit.`;
  }
  return null;
}

function canonicalUrlKey(url: string): string {
  return url.trim().replace(/\/+$/, '').toLowerCase();
}

function fallbackTitle(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '') || 'Untitled';
  } catch {
    return 'Untitled';
  }
}

function sanitizeImportedIcon(
  rawIcon: unknown,
  skipped: ImportSkipReason[],
  label: string,
): { iconData?: string; dropped: number } {
  if (typeof rawIcon !== 'string' || rawIcon.trim().length === 0) return { dropped: 0 };
  const trimmed = rawIcon.trim();
  const safe = sanitizeIconData(trimmed);
  if (!safe) {
    skipped.push({ reason: 'icon-rejected', detail: `Icon for "${label}" skipped: only inline data:image icons are allowed.` });
    return { dropped: 1 };
  }
  if (trimmed.length > MAX_ICON_DATA_URL_CHARS * 16) {
    skipped.push({ reason: 'icon-too-large', detail: `Icon for "${label}" skipped: exceeds maximum accepted size.` });
    return { dropped: 1 };
  }
  return { iconData: trimmed, dropped: 0 };
}

/**
 * Safe JSON parser that guards against prototype pollution by stripping
 * `__proto__`, `constructor`, and `prototype` keys during parsing.
 */
export function safeJsonParse(
  raw: string,
  maxBytes = MAX_IMPORTER_BYTES,
): { ok: true; value: unknown; protoKeysStripped: number } | { ok: false; error: string } {
  const sizeError = checkByteSize(raw, maxBytes);
  if (sizeError) return { ok: false, error: sizeError };

  let protoKeysStripped = 0;
  try {
    const cleanRaw = raw.replace(/^\uFEFF/, '');
    const parsed: unknown = JSON.parse(cleanRaw, function (key, value) {
      if (DANGEROUS_KEYS.has(key)) {
        protoKeysStripped += 1;
        return undefined;
      }
      return value;
    });
    return { ok: true, value: stripDangerousKeys(parsed), protoKeysStripped };
  } catch {
    return { ok: false, error: 'That file is not valid JSON.' };
  }
}

function stripDangerousKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripDangerousKeys);
  if (!isPlainObj(value)) return value;
  const clean: Record<string, unknown> = Object.create(null);
  for (const key of Object.keys(value)) {
    if (DANGEROUS_KEYS.has(key)) continue;
    clean[key] = stripDangerousKeys(value[key]);
  }
  return { ...clean };
}

/* Netscape bookmarks HTML (pure string tokenizer, zero innerHTML) */

function decodeHtmlEntities(input: string): string {
  return input.replace(/&(?:(amp)|(lt)|(gt)|(quot)|(apos|#39)|#(\d+)|#x([0-9a-f]+));/gi, (match, amp, lt, gt, quot, apos, dec, hex) => {
    if (amp) return '&';
    if (lt) return '<';
    if (gt) return '>';
    if (quot) return '"';
    if (apos) return "'";
    if (dec) {
      const code = Number(dec);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : '';
    }
    if (hex) {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : '';
    }
    return match;
  });
}

function parseTagAttributes(src: string, start: number): { attrs: Map<string, string>; end: number } {
  const attrs = new Map<string, string>();
  let i = start;
  const len = src.length;
  while (i < len) {
    while (i < len && /\s/.test(src[i])) i += 1;
    if (i >= len) return { attrs, end: len };
    if (src[i] === '>') return { attrs, end: i + 1 };
    if (src[i] === '/' && src[i + 1] === '>') return { attrs, end: i + 2 };

    const nameStart = i;
    while (i < len && !/[\s=/>]/.test(src[i])) i += 1;
    const name = src.slice(nameStart, i).toLowerCase();
    if (!name) {
      i += 1;
      continue;
    }
    while (i < len && /\s/.test(src[i])) i += 1;
    let value = '';
    if (i < len && src[i] === '=') {
      i += 1;
      while (i < len && /\s/.test(src[i])) i += 1;
      if (i < len && (src[i] === '"' || src[i] === "'")) {
        const quote = src[i++];
        const valStart = i;
        while (i < len && src[i] !== quote) i += 1;
        value = decodeHtmlEntities(src.slice(valStart, i));
        if (i < len && src[i] === quote) i += 1;
      } else {
        const valStart = i;
        while (i < len && !/[\s>]/.test(src[i])) i += 1;
        value = decodeHtmlEntities(src.slice(valStart, i));
      }
    }
    if (!attrs.has(name)) attrs.set(name, value);
  }
  return { attrs, end: len };
}

export function parseNetscapeBookmarks(raw: string): ParseImportResult {
  const sizeError = checkByteSize(raw);
  if (sizeError) return { ok: false, error: sizeError };

  const dials: ImportedDialCandidate[] = [];
  const folders = new Set<string>();
  const skipped: ImportSkipReason[] = [];
  const seen = new Set<string>();
  const folderStack: Array<string | null> = [];
  const activeFolders: string[] = [];
  let pendingFolder: string | null = null;
  let duplicatesInFile = 0;
  let unsafeUrlsDropped = 0;
  let iconsDropped = 0;

  let i = 0;
  const len = raw.length;
  let matchedAny = false;
  while (i < len) {
    const lt = raw.indexOf('<', i);
    if (lt === -1) break;
    if (raw.startsWith('<!--', lt)) {
      const commentEnd = raw.indexOf('-->', lt + 4);
      i = commentEnd === -1 ? len : commentEnd + 3;
      continue;
    }
    let pos = lt + 1;
    let isClose = false;
    if (pos < len && raw[pos] === '/') {
      isClose = true;
      pos += 1;
    }
    const tagStart = pos;
    while (pos < len && /[A-Za-z0-9:-]/.test(raw[pos])) pos += 1;
    const tag = raw.slice(tagStart, pos).toLowerCase();
    if (!tag) {
      i = lt + 1;
      continue;
    }
    const { attrs, end } = parseTagAttributes(raw, pos);
    i = end;

    let textRaw = '';
    if (!isClose && (tag === 'h3' || tag === 'a')) {
      let textPos = i;
      while (textPos < len) {
        const nextLt = raw.indexOf('<', textPos);
        if (nextLt === -1) {
          textRaw += raw.slice(textPos);
          textPos = len;
          break;
        }
        textRaw += raw.slice(textPos, nextLt);
        if (raw.startsWith('<!--', nextLt)) {
          const cEnd = raw.indexOf('-->', nextLt + 4);
          textPos = cEnd === -1 ? len : cEnd + 3;
          continue;
        }
        textPos = nextLt;
        break;
      }
      i = textPos;
    }
    const textAfter = decodeHtmlEntities(textRaw.trim());

    if (tag === 'dl') {
      matchedAny = true;
      if (!isClose) {
        folderStack.push(pendingFolder);
        if (pendingFolder !== null) activeFolders.push(pendingFolder);
        pendingFolder = null;
      } else {
        const popped = folderStack.pop();
        if (popped !== null && popped !== undefined) activeFolders.pop();
        pendingFolder = null;
      }
      continue;
    }
    if (tag === 'h3' && !isClose) {
      matchedAny = true;
      const folderName = textAfter || 'Folder';
      pendingFolder = folderName;
      folders.add(folderName);
      continue;
    }
    if (tag === 'a' && !isClose) {
      matchedAny = true;
      pendingFolder = null;
      const rawUrl = attrs.get('href') ?? '';
      const safeUrl = sanitizeUrl(rawUrl.trim());
      const title = textAfter || (safeUrl ? fallbackTitle(safeUrl) : 'Untitled');
      if (!safeUrl) {
        unsafeUrlsDropped += 1;
        skipped.push({ reason: 'unsafe-url', detail: `Bookmark "${title}" skipped: URL is not http or https.` });
        continue;
      }
      const key = canonicalUrlKey(safeUrl);
      if (seen.has(key)) {
        duplicatesInFile += 1;
        skipped.push({ reason: 'duplicate', detail: `Bookmark "${title}" skipped: duplicate URL in file.` });
        continue;
      }
      seen.add(key);
      const currentFolder = activeFolders.length > 0 ? activeFolders[activeFolders.length - 1] : null;
      const iconRaw = attrs.get('icon') ?? null;
      const iconRes = sanitizeImportedIcon(iconRaw, skipped, title);
      iconsDropped += iconRes.dropped;
      dials.push({ title, url: safeUrl, folderName: currentFolder, iconData: iconRes.iconData });
      continue;
    }
    if (!isClose && tag !== 'p' && tag !== 'dd' && tag !== 'dt') {
      pendingFolder = null;
    }
  }

  if (!matchedAny) {
    return { ok: false, error: 'File does not look like a Netscape bookmarks HTML export.' };
  }

  return {
    ok: true,
    source: 'netscape',
    dials,
    folders: [...folders],
    skipped,
    duplicatesInFile,
    unsafeUrlsDropped,
    iconsDropped,
    protoKeysStripped: 0,
  };
}

/* Bonjourr JSON */

export function parseBonjourrJson(raw: string): ParseImportResult {
  const parsed = safeJsonParse(raw);
  if (!parsed.ok) return parsed;
  if (!isPlainObj(parsed.value)) return { ok: false, error: 'Bonjourr export root must be a JSON object.' };

  const root = parsed.value;
  const dials: ImportedDialCandidate[] = [];
  const folders = new Set<string>();
  const skipped: ImportSkipReason[] = [];
  const seen = new Set<string>();
  let duplicatesInFile = 0;
  let unsafeUrlsDropped = 0;
  let iconsDropped = 0;

  const pushCandidate = (titleRaw: unknown, urlRaw: unknown, folderName: string | null, iconRaw: unknown) => {
    const safeUrl = sanitizeUrl(typeof urlRaw === 'string' ? urlRaw.trim() : '');
    const title = (typeof titleRaw === 'string' ? titleRaw.trim() : '') || (safeUrl ? fallbackTitle(safeUrl) : 'Untitled');
    if (!safeUrl) {
      unsafeUrlsDropped += 1;
      skipped.push({ reason: 'unsafe-url', detail: `Link "${title}" skipped: URL is not http or https.` });
      return;
    }
    const key = canonicalUrlKey(safeUrl);
    if (seen.has(key)) {
      duplicatesInFile += 1;
      skipped.push({ reason: 'duplicate', detail: `Link "${title}" skipped: duplicate URL in file.` });
      return;
    }
    seen.add(key);
    if (folderName) folders.add(folderName);
    const iconRes = sanitizeImportedIcon(iconRaw, skipped, title);
    iconsDropped += iconRes.dropped;
    dials.push({ title, url: safeUrl, folderName, iconData: iconRes.iconData });
  };

  // Format A: Bonjourr v18+ keyed entries ("link*", optional folder: true and parent)
  const linkEntries = Object.entries(root).filter(([k, v]) => k.startsWith('link') && isPlainObj(v));
  if (linkEntries.length > 0) {
    const folderNames = new Map<string, string>();
    for (const [k, v] of linkEntries) {
      const entry = v as Record<string, unknown>;
      if (entry.folder === true) {
        const name = (typeof entry.title === 'string' ? entry.title.trim() : '') || 'Folder';
        folderNames.set(k, name);
        if (typeof entry._id === 'string') folderNames.set(entry._id, name);
        folders.add(name);
      }
    }
    for (const [, v] of linkEntries) {
      const entry = v as Record<string, unknown>;
      if (entry.folder === true) continue;
      const parentId = typeof entry.parent === 'string' ? entry.parent : null;
      const folderName = parentId ? folderNames.get(parentId) ?? null : null;
      pushCandidate(entry.title, entry.url, folderName, entry.icon);
    }
  } else if (Array.isArray(root.links)) {
    // Format B: Legacy Bonjourr `links: [...]` array
    for (const item of root.links) {
      if (!isPlainObj(item)) {
        skipped.push({ reason: 'invalid-entry', detail: 'Skipped non-object link entry.' });
        continue;
      }
      const folderName = typeof item.folder === 'string' && item.folder.trim() ? item.folder.trim() : null;
      pushCandidate(item.title ?? item.name, item.url ?? item.href, folderName, item.icon);
    }
  } else {
    return { ok: false, error: 'File does not look like a Bonjourr JSON export.' };
  }

  return {
    ok: true,
    source: 'bonjourr',
    dials,
    folders: [...folders],
    skipped,
    duplicatesInFile,
    unsafeUrlsDropped,
    iconsDropped,
    protoKeysStripped: parsed.protoKeysStripped,
  };
}

/* Generic CSV */

function parseCsvRows(raw: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (inQuotes) {
      if (ch === '"') {
        if (raw[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field.trim());
      field = '';
    } else if (ch === '\r') {
      if (raw[i + 1] === '\n') i += 1;
      row.push(field.trim());
      if (row.some((c) => c.length > 0)) rows.push(row);
      row = [];
      field = '';
    } else if (ch === '\n') {
      row.push(field.trim());
      if (row.some((c) => c.length > 0)) rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  row.push(field.trim());
  if (row.some((c) => c.length > 0)) rows.push(row);
  return rows;
}

export function parseCsvDials(raw: string): ParseImportResult {
  const sizeError = checkByteSize(raw);
  if (sizeError) return { ok: false, error: sizeError };

  const clean = raw.replace(/^\uFEFF/, '');
  const rows = parseCsvRows(clean);
  if (rows.length === 0) return { ok: false, error: 'CSV file is empty.' };

  const firstLower = rows[0].map((c) => c.toLowerCase());
  const urlHeaders = ['url', 'href', 'link', 'address'];
  const titleHeaders = ['title', 'name', 'label'];
  const folderHeaders = ['folder', 'group', 'category'];
  const iconHeaders = ['icon', 'icondata', 'image'];

  let urlIdx = firstLower.findIndex((c) => urlHeaders.includes(c));
  let titleIdx = firstLower.findIndex((c) => titleHeaders.includes(c));
  let folderIdx = firstLower.findIndex((c) => folderHeaders.includes(c));
  let iconIdx = firstLower.findIndex((c) => iconHeaders.includes(c));
  let startRow = 1;

  if (urlIdx === -1) {
    // Headerless CSV: infer URL column from first row without colliding folderIdx with urlIdx.
    urlIdx = rows[0].findIndex((c) => /^https?:\/\//i.test(c));
    if (urlIdx === -1) urlIdx = 0;
    titleIdx = rows[0].length >= 2 ? (urlIdx === 0 ? 1 : 0) : -1;
    folderIdx = rows[0].length >= 3
      ? ([0, 1, 2].find((idx) => idx !== urlIdx && idx !== titleIdx) ?? -1)
      : -1;
    iconIdx = -1;
    startRow = 0;
  }

  const dials: ImportedDialCandidate[] = [];
  const folders = new Set<string>();
  const skipped: ImportSkipReason[] = [];
  const seen = new Set<string>();
  let duplicatesInFile = 0;
  let unsafeUrlsDropped = 0;
  let iconsDropped = 0;

  for (let i = startRow; i < rows.length; i += 1) {
    const r = rows[i];
    const rawUrl = r[urlIdx] ?? '';
    const rawTitle = titleIdx >= 0 ? r[titleIdx] ?? '' : '';
    const rawFolder = folderIdx >= 0 ? r[folderIdx] ?? '' : '';
    const rawIcon = iconIdx >= 0 ? r[iconIdx] ?? '' : '';
    const safeUrl = sanitizeUrl(rawUrl.trim());
    const title = rawTitle.trim() || (safeUrl ? fallbackTitle(safeUrl) : `Row ${i + 1}`);
    if (!safeUrl) {
      unsafeUrlsDropped += 1;
      skipped.push({ reason: 'unsafe-url', detail: `Row ${i + 1} ("${title}") skipped: URL is not http or https.` });
      continue;
    }
    const key = canonicalUrlKey(safeUrl);
    if (seen.has(key)) {
      duplicatesInFile += 1;
      skipped.push({ reason: 'duplicate', detail: `Row ${i + 1} ("${title}") skipped: duplicate URL in file.` });
      continue;
    }
    seen.add(key);
    const folderName = rawFolder.trim() || null;
    if (folderName) folders.add(folderName);
    const iconRes = sanitizeImportedIcon(rawIcon, skipped, title);
    iconsDropped += iconRes.dropped;
    dials.push({ title, url: safeUrl, folderName, iconData: iconRes.iconData });
  }

  return {
    ok: true,
    source: 'csv',
    dials,
    folders: [...folders],
    skipped,
    duplicatesInFile,
    unsafeUrlsDropped,
    iconsDropped,
    protoKeysStripped: 0,
  };
}

/* Generic JSON dial list */

export function parseJsonDials(raw: string, source: ImportSourceKind = 'json'): ParseImportResult {
  const parsed = safeJsonParse(raw);
  if (!parsed.ok) return parsed;

  let items: unknown[] | null = null;
  const folderNameById = new Map<string, string>();
  const folders = new Set<string>();

  if (Array.isArray(parsed.value)) {
    items = parsed.value;
  } else if (isPlainObj(parsed.value)) {
    const obj = parsed.value;
    if (Array.isArray(obj.folders)) {
      for (const f of obj.folders) {
        if (isPlainObj(f) && typeof f.title === 'string' && f.title.trim()) {
          const name = f.title.trim();
          folders.add(name);
          if (typeof f.id === 'string') folderNameById.set(f.id, name);
        }
      }
    }
    if (Array.isArray(obj.dials)) items = obj.dials;
    else if (Array.isArray(obj.links)) items = obj.links;
    else if (Array.isArray(obj.bookmarks)) items = obj.bookmarks;
  }

  if (!items) return { ok: false, error: 'JSON file does not contain a dial list.' };

  const dials: ImportedDialCandidate[] = [];
  const skipped: ImportSkipReason[] = [];
  const seen = new Set<string>();
  let duplicatesInFile = 0;
  let unsafeUrlsDropped = 0;
  let iconsDropped = 0;

  for (const item of items) {
    if (!isPlainObj(item)) {
      skipped.push({ reason: 'invalid-entry', detail: 'Skipped non-object dial entry.' });
      continue;
    }
    const rawUrl = typeof item.url === 'string' ? item.url : typeof item.href === 'string' ? item.href : '';
    const safeUrl = sanitizeUrl(rawUrl.trim());
    const rawTitle = typeof item.title === 'string' ? item.title : typeof item.name === 'string' ? item.name : '';
    const title = rawTitle.trim() || (safeUrl ? fallbackTitle(safeUrl) : 'Untitled');
    if (!safeUrl) {
      unsafeUrlsDropped += 1;
      skipped.push({ reason: 'unsafe-url', detail: `Dial "${title}" skipped: URL is not http or https.` });
      continue;
    }
    const key = canonicalUrlKey(safeUrl);
    if (seen.has(key)) {
      duplicatesInFile += 1;
      skipped.push({ reason: 'duplicate', detail: `Dial "${title}" skipped: duplicate URL in file.` });
      continue;
    }
    seen.add(key);
    let folderName: string | null = null;
    if (typeof item.folder === 'string' && item.folder.trim()) folderName = item.folder.trim();
    else if (typeof item.folderName === 'string' && item.folderName.trim()) folderName = item.folderName.trim();
    else if (typeof item.folderId === 'string' && folderNameById.has(item.folderId)) {
      folderName = folderNameById.get(item.folderId) ?? null;
    }
    if (folderName) folders.add(folderName);
    const iconRes = sanitizeImportedIcon(item.iconData ?? item.icon, skipped, title);
    iconsDropped += iconRes.dropped;
    const rawColor = typeof item.color === 'string' ? item.color.trim() : '';
    const safeColor = rawColor ? sanitizeColor(rawColor, '') : '';
    dials.push({
      title,
      url: safeUrl,
      folderName,
      iconData: iconRes.iconData,
      ...(safeColor ? { color: safeColor } : {}),
    });
  }

  return {
    ok: true,
    source,
    dials,
    folders: [...folders],
    skipped,
    duplicatesInFile,
    unsafeUrlsDropped,
    iconsDropped,
    protoKeysStripped: parsed.protoKeysStripped,
  };
}

/* Auto-detect, preview and commit */

export function detectAndParseImport(raw: string, filename = ''): ParseImportResult {
  const sizeError = checkByteSize(raw);
  if (sizeError) return { ok: false, error: sizeError };

  const lowerName = filename.toLowerCase();
  const trimmed = raw.trimStart();

  if (
    lowerName.endsWith('.html') ||
    lowerName.endsWith('.htm') ||
    /<!doctype\s+netscape-bookmark-file-1|<dl>/i.test(trimmed.slice(0, 512))
  ) {
    return parseNetscapeBookmarks(raw);
  }
  if (lowerName.endsWith('.csv')) {
    return parseCsvDials(raw);
  }
  if (trimmed.startsWith('{') || trimmed.startsWith('[') || lowerName.endsWith('.json')) {
    const safe = safeJsonParse(raw);
    if (!safe.ok) return safe;
    if (isPlainObj(safe.value)) {
      const hasBonjourrKeys = Object.keys(safe.value).some((k) => k.startsWith('link') && isPlainObj((safe.value as Record<string, unknown>)[k]));
      if (hasBonjourrKeys || (typeof safe.value.about === 'object' && Array.isArray(safe.value.links))) {
        return parseBonjourrJson(raw);
      }
      if (safe.value.kind === 'dial-collection') {
        return parseJsonDials(raw, 'collection');
      }
    }
    return parseJsonDials(raw, 'json');
  }
  return parseCsvDials(raw);
}

export function previewImport(parsed: ParsedImport, base: Doc, mode: 'merge' | 'replace'): ImportPreview {
  const existingUrls = mode === 'merge'
    ? new Set(base.dials.map((d) => canonicalUrlKey(d.url)))
    : new Set<string>();
  const existingFolders = mode === 'merge'
    ? new Set(base.folders.map((f) => f.title.trim().toLowerCase()))
    : new Set<string>();

  let dialsToAdd = 0;
  let duplicatesSkipped = parsed.duplicatesInFile;
  const skipped = [...parsed.skipped];

  for (const dial of parsed.dials) {
    const key = canonicalUrlKey(dial.url);
    if (existingUrls.has(key)) {
      duplicatesSkipped += 1;
      skipped.push({ reason: 'duplicate', detail: `Dial "${dial.title}" skipped: already exists.` });
      continue;
    }
    existingUrls.add(key);
    dialsToAdd += 1;
  }

  let foldersToAdd = 0;
  for (const name of parsed.folders) {
    const key = name.trim().toLowerCase();
    if (!key || existingFolders.has(key)) continue;
    existingFolders.add(key);
    foldersToAdd += 1;
  }

  return {
    source: parsed.source,
    mode,
    dialsFound: parsed.dials.length + parsed.duplicatesInFile,
    dialsToAdd,
    foldersToAdd,
    duplicatesSkipped,
    unsafeUrlsDropped: parsed.unsafeUrlsDropped,
    iconsDropped: parsed.iconsDropped,
    protoKeysStripped: parsed.protoKeysStripped,
    skipped,
  };
}

export async function commitImport(
  parsed: ParsedImport,
  base: Doc,
  mode: 'merge' | 'replace',
  resizeIcon?: (dataUrl: string) => Promise<string>,
): Promise<{ doc: Doc; preview: ImportPreview }> {
  const now = Date.now();
  const doc = structuredClone(base);
  const preview = previewImport(parsed, base, mode);

  if (mode === 'replace') {
    for (const oldDial of doc.dials) {
      doc.tombstones.push({ id: oldDial.id, kind: 'dial', deletedAt: now });
    }
    for (const oldFolder of doc.folders) {
      doc.tombstones.push({ id: oldFolder.id, kind: 'folder', deletedAt: now });
    }
    doc.dials = [];
    doc.folders = [];
  }

  const folderByLower = new Map<string, Folder>();
  for (const f of doc.folders) folderByLower.set(f.title.trim().toLowerCase(), f);

  for (const name of parsed.folders) {
    const clean = name.trim();
    const key = clean.toLowerCase();
    if (!clean || folderByLower.has(key)) continue;
    const folder: Folder = { id: uid(), title: clean, position: doc.folders.length, updatedAt: now };
    doc.folders.push(folder);
    folderByLower.set(key, folder);
  }

  const existingUrls = new Set(doc.dials.map((d) => canonicalUrlKey(d.url)));
  const countByFolder = new Map<string | null, number>();
  for (const d of doc.dials) {
    countByFolder.set(d.folderId, (countByFolder.get(d.folderId) ?? 0) + 1);
  }
  let extraIconsDropped = 0;

  for (const item of parsed.dials) {
    const key = canonicalUrlKey(item.url);
    if (existingUrls.has(key)) continue;
    existingUrls.add(key);

    let cappedIcon: string | undefined;
    if (item.iconData) {
      const capped = await enforceIconCap(item.iconData, resizeIcon);
      if (capped) cappedIcon = capped;
      else extraIconsDropped += 1;
    }

    const folderId = item.folderName ? folderByLower.get(item.folderName.trim().toLowerCase())?.id ?? null : null;
    const position = countByFolder.get(folderId) ?? 0;
    countByFolder.set(folderId, position + 1);
    const dial: Dial = {
      id: uid(),
      title: item.title,
      url: item.url,
      folderId,
      position,
      iconType: cappedIcon ? 'upload' : 'favicon',
      iconData: cappedIcon,
      iconSource: cappedIcon ? 'backup' : undefined,
      color: item.color ? sanitizeColor(item.color, letterColor(item.title)) : letterColor(item.title),
      createdAt: now,
      updatedAt: now,
    };
    doc.dials.push(dial);
  }

  const checked = validateDoc(doc);
  preview.iconsDropped += extraIconsDropped;
  return { doc: checked.ok && checked.doc ? checked.doc : doc, preview };
}
