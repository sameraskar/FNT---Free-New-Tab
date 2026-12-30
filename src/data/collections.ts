import type { Dial, Doc, Folder } from '../types';
import { APP_NAME, SCHEMA_VERSION } from '../config';
import { letterColor } from './defaults';
import { sanitizeIconData, sanitizeUrl, validateDoc } from './doc';
import { MAX_ICON_DATA_URL_CHARS, enforceIconCap } from './icon-cap';
import { MAX_IMPORTER_BYTES, parseJsonDials, safeJsonParse, utf8ByteLength, type ParseImportResult, type ParsedImport } from './importers';

export interface CollectionFile {
  app: string;
  kind: 'dial-collection';
  schemaVersion: number;
  exportedAt: string;
  name: string;
  dials: Array<{
    title: string;
    url: string;
    color?: string;
    iconData?: string;
  }>;
}

const uid = (): string =>
  typeof crypto !== 'undefined' && crypto.randomUUID
    ? crypto.randomUUID()
    : `col-${Math.random().toString(36).slice(2)}-${Date.now().toString(36)}`;

export function collectionSlug(name: string): string {
  const clean = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return clean || 'collection';
}

export function exportCollection(name: string, dials: ReadonlyArray<Dial>): string {
  const cleanName = name.trim() || 'Collection';
  const safeDials = dials
    .map((d) => {
      const url = sanitizeUrl(d.url);
      if (!url) return null;
      const iconData = d.iconData ? sanitizeIconData(d.iconData) : null;
      const cappedIcon = iconData && iconData.length <= MAX_ICON_DATA_URL_CHARS ? iconData : undefined;
      return {
        title: d.title,
        url,
        ...(d.color ? { color: d.color } : {}),
        ...(cappedIcon ? { iconData: cappedIcon } : {}),
      };
    })
    .filter((d): d is NonNullable<typeof d> => d !== null);

  const payload: CollectionFile = {
    app: APP_NAME,
    kind: 'dial-collection',
    schemaVersion: SCHEMA_VERSION,
    exportedAt: new Date().toISOString(),
    name: cleanName,
    dials: safeDials,
  };
  return JSON.stringify(payload, null, 2);
}

export function parseCollectionFile(raw: string): (ParseImportResult & { name?: string }) {
  if (utf8ByteLength(raw) > MAX_IMPORTER_BYTES) {
    return { ok: false, error: 'Collection file exceeds the 10 MB limit.' };
  }
  const safe = safeJsonParse(raw);
  if (!safe.ok) return safe;
  if (typeof safe.value !== 'object' || safe.value === null || Array.isArray(safe.value)) {
    return { ok: false, error: 'Collection file is not a valid JSON object.' };
  }
  const obj = safe.value as Record<string, unknown>;
  if (obj.kind !== 'dial-collection') {
    return { ok: false, error: 'This file is not a Free New Tab dial collection.' };
  }
  const name = typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : 'Imported collection';
  const parsed = parseJsonDials(raw, 'collection');
  if (!parsed.ok) return parsed;
  return {
    ...parsed,
    folders: [name],
    dials: parsed.dials.map((d) => ({ ...d, folderName: name })),
    name,
  };
}

export async function importCollectionAsFolder(
  parsed: ParsedImport,
  folderName: string,
  base: Doc,
  resizeIcon?: (dataUrl: string) => Promise<string>,
): Promise<{ doc: Doc; folder: Folder; added: number; iconsDropped: number }> {
  const now = Date.now();
  const doc = structuredClone(base);
  const title = folderName.trim() || parsed.folders[0] || 'Imported collection';
  const folder: Folder = {
    id: uid(),
    title,
    position: doc.folders.length,
    updatedAt: now,
  };
  doc.folders.push(folder);

  let added = 0;
  let iconsDropped = 0;
  for (const item of parsed.dials) {
    const safeUrl = sanitizeUrl(item.url);
    if (!safeUrl) continue;
    let iconData: string | undefined;
    if (item.iconData) {
      const capped = await enforceIconCap(item.iconData, resizeIcon);
      if (capped) iconData = capped;
      else iconsDropped += 1;
    }
    doc.dials.push({
      id: uid(),
      title: item.title,
      url: safeUrl,
      folderId: folder.id,
      position: added,
      iconType: iconData ? 'upload' : 'favicon',
      iconData,
      iconSource: iconData ? 'backup' : undefined,
      color: item.color ?? letterColor(item.title),
      createdAt: now,
      updatedAt: now,
    });
    added += 1;
  }

  const checked = validateDoc(doc);
  return {
    doc: checked.ok && checked.doc ? checked.doc : doc,
    folder,
    added,
    iconsDropped,
  };
}
