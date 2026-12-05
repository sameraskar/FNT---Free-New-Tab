/**
 * Shared base64 helpers. Previously `backup.ts` and `icon-import.ts` each had their
 * own implementation; this is the single place both now use.
 */

export function encodeBase64(bytes: Uint8Array): string {
  const buf = (globalThis as { Buffer?: { from(b: Uint8Array): { toString(encoding: string): string } } }).Buffer;
  if (buf) return buf.from(bytes).toString('base64');
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function decodeBase64(b64: string): Uint8Array {
  const buf = (globalThis as { Buffer?: { from(s: string, enc: string): Iterable<number> } }).Buffer;
  if (buf) return new Uint8Array(buf.from(b64, 'base64'));
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}
