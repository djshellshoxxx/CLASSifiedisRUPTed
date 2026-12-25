// W3C did:key for Ed25519 (unsigned-varint multicodec ed25519-pub 0xed 0x01, base58btc). The one codec (DIV-06): security
// re-exports it, and layer-1 packages that may not import security decode through it. Encoding only: curve-point checks
// (small-order, non-canonical) stay in strict signature verification.
const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const CACHE = new Map<string, Uint8Array>();
const CACHE_LIMIT = 256;

export function didFromPublicKey(key: Uint8Array): string {
  if (!(key instanceof Uint8Array) || key.length !== 32) throw new Error('Ed25519 public key must have 32 bytes');
  let n = 0n;
  for (const b of new Uint8Array([0xed, 0x01, ...key])) n = n * 256n + BigInt(b);
  let text = '';
  while (n > 0n) {
    text = (BASE58_ALPHABET[Number(n % 58n)] ?? '') + text;
    n /= 58n;
  }
  return `did:key:z${text}`;
}

export function publicKeyFromDid(did: string): Uint8Array<ArrayBuffer> {
  if (typeof did !== 'string' || !/^did:key:z[1-9A-HJ-NP-Za-km-z]{46,48}$/.test(did)) {
    throw new Error('Unsupported DID');
  }
  const hit = CACHE.get(did);
  if (hit) return new Uint8Array(hit);
  let n = 0n;
  for (const c of did.slice(9)) n = n * 58n + BigInt(BASE58_ALPHABET.indexOf(c));
  const bytes: number[] = [];
  while (n > 0n) {
    bytes.unshift(Number(n % 256n));
    n /= 256n;
  }
  if (bytes.length !== 34 || bytes[0] !== 0xed || bytes[1] !== 1) throw new Error('Unsupported DID codec');
  const key = new Uint8Array(bytes.slice(2));
  if (didFromPublicKey(key) !== did) throw new Error('Noncanonical DID');
  if (CACHE.size >= CACHE_LIMIT) {
    const oldest = CACHE.keys().next().value;
    if (oldest !== undefined) CACHE.delete(oldest);
  }
  CACHE.set(did, key);
  return new Uint8Array(key);
}

/** True when publicKeyFromDid accepts the value. */
export function isDecodableDid(value: string): boolean {
  try {
    publicKeyFromDid(value);
    return true;
  } catch {
    return false;
  }
}
