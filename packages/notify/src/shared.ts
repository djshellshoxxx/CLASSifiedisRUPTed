// Shared pure helpers for @classrup/notify (Layer 2 isomorphic: zero node:* imports, zero duplicate protocol primitives).
import { encodeBase64url, sha256 } from '@classrup/security';

const utf8 = new TextEncoder();
const HMAC_BLOCK_BYTES = 64;

/** Formats epoch milliseconds as RFC 3339 UTC timestamp. */
export const iso = (ms: number): string => new Date(ms).toISOString();

/** Synchronous RFC 2104 HMAC-SHA-256 built strictly over @classrup/security's single sha256 site. */
export function hmacBytes(key: Uint8Array, data: Uint8Array): Uint8Array {
  const k = key.length > HMAC_BLOCK_BYTES ? sha256(key) : key;
  const ipad = new Uint8Array(HMAC_BLOCK_BYTES);
  const opad = new Uint8Array(HMAC_BLOCK_BYTES);
  for (let i = 0; i < HMAC_BLOCK_BYTES; i++) {
    const b = i < k.length ? k[i]! : 0;
    ipad[i] = b ^ 0x36;
    opad[i] = b ^ 0x5c;
  }
  const inner = new Uint8Array(HMAC_BLOCK_BYTES + data.length);
  inner.set(ipad, 0);
  inner.set(data, HMAC_BLOCK_BYTES);
  const innerDigest = sha256(inner);
  const outer = new Uint8Array(HMAC_BLOCK_BYTES + innerDigest.length);
  outer.set(opad, 0);
  outer.set(innerDigest, HMAC_BLOCK_BYTES);
  return sha256(outer);
}

/** Computes an unpadded base64url HMAC-SHA-256 string over UTF-8 text. */
export function hmacToken(key: Uint8Array, text: string): string {
  return encodeBase64url(hmacBytes(key, utf8.encode(text)));
}

/** Computes lowercase 64-char hex digest of UTF-8 text using @classrup/security's sha256. */
export function hashHex(text: string): string {
  const digest = sha256(utf8.encode(text));
  let hex = '';
  for (let i = 0; i < digest.length; i++) hex += digest[i]!.toString(16).padStart(2, '0');
  return hex;
}

/** Constant-time string equality check (no early exit on mismatch). */
export function constantTimeEqual(a: string, b: string): boolean {
  let diff = a.length ^ b.length;
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

/** Masks an email address for display without exposing the full local part (e.g. alex@example.org -> a***@example.org). */
export function maskEmail(address: string): string {
  const at = address.indexOf('@');
  if (at <= 0) return '***';
  const local = address.slice(0, at);
  const domain = address.slice(at + 1);
  return local.length <= 1 ? `***@${domain}` : `${local[0]}***@${domain}`;
}

/** Returns true when an IPv4 or IPv6 literal is private, loopback, link-local, unique-local, unspecified, multicast, or CGNAT. */
export function isPrivateOrReservedIp(raw: string): boolean {
  const ip = raw.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!ip) return true;
  // IPv4-mapped IPv6 (e.g. ::ffff:10.0.0.1 or ::ffff:7f00:1)
  if (ip.startsWith('::ffff:')) {
    const tail = ip.slice('::ffff:'.length);
    if (tail.includes('.')) return isPrivateOrReservedIp(tail);
    const hexParts = tail.split(':');
    if (hexParts.length === 2) {
      const hi = Number.parseInt(hexParts[0]!, 16);
      const lo = Number.parseInt(hexParts[1]!, 16);
      if (Number.isFinite(hi) && Number.isFinite(lo)) {
        return isPrivateOrReservedIp(`${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`);
      }
    }
    return true;
  }
  // IPv4 dotted quad
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (v4) {
    const octets = v4.slice(1).map(n => Number.parseInt(n, 10));
    if (octets.some(o => o < 0 || o > 255)) return true;
    const [a, b] = octets as [number, number, number, number];
    if (a === 0) return true; // 0.0.0.0/8 unspecified
    if (a === 10) return true; // 10.0.0.0/8 RFC 1918
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
    if (a === 127) return true; // 127.0.0.0/8 loopback
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / metadata
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC 1918
    if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC 1918
    if (a === 192 && b === 0) return true; // 192.0.0.0/24 & 192.0.2.0/24
    if (a === 198 && (b === 18 || b === 19)) return true; // benchmark
    if (a >= 224) return true; // multicast & reserved
    return false;
  }
  // IPv6
  if (ip.includes(':')) {
    if (ip === '::' || ip === '::1') return true;
    if (/^0(:0)*(:[01])?$/.test(ip)) return true;
    const first = ip.split(':')[0] ?? '';
    const hi = first === '' ? 0 : Number.parseInt(first, 16);
    if (!Number.isFinite(hi)) return true;
    if ((hi & 0xfe00) === 0xfc00) return true; // fc00::/7 unique-local
    if ((hi & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((hi & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    if (hi === 0x0100) return true; // discard prefix
    return false;
  }
  return false;
}
