// The one base64url codec (DIV-08): unpadded, canonical only. Security delegates here; also used for cursors and tokens.
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

export function bytesToBase64url(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return globalThis.btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Strict decode: undefined for padding, foreign characters, non-canonical trailing bits or more than maxBytes.
 * Over-long text is refused before any decoding.
 */
export function base64urlToBytes(text: string, maxBytes?: number): Uint8Array<ArrayBuffer> | undefined {
  if (maxBytes !== undefined && text.length > Math.ceil((maxBytes * 4) / 3)) return undefined;
  if (text.length % 4 === 1 || !/^[A-Za-z0-9_-]*$/.test(text)) return undefined;
  const bin = globalThis.atob(text.replace(/-/g, '+').replace(/_/g, '/'));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  if (maxBytes !== undefined && bytes.length > maxBytes) return undefined;
  return bytesToBase64url(bytes) === text ? bytes : undefined;
}

export function encodeText(text: string): string {
  return bytesToBase64url(encoder.encode(text));
}

export function decodeText(b64: string): string | undefined {
  const bytes = base64urlToBytes(b64);
  if (!bytes) return undefined;
  try {
    return decoder.decode(bytes);
  } catch {
    return undefined;
  }
}
