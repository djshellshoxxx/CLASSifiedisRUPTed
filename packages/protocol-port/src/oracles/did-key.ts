// independent test oracle: intentionally not shared with production code
// did:key:z<base58btc(bytes)> for ARBITRARY multicodec bytes. Used only to build deliberately unsupported DIDs
// (secp256k1 prefix, short key) and the DIDs of small-order test keys. Never used to decide a verdict.
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

export function didKeyFromMulticodec(bytes: Uint8Array): string {
  let n = 0n;
  for (const b of bytes) n = n * 256n + BigInt(b);
  let t = '';
  while (n > 0n) {
    t = B58[Number(n % 58n)]! + t;
    n /= 58n;
  }
  return `did:key:z${t}`;
}

/** Ed25519 did:key (multicodec 0xed01) of a raw 32-byte key, built without the production codec. */
export function ed25519DidFromKeyBytes(key: Uint8Array): string {
  return didKeyFromMulticodec(Uint8Array.from([0xed, 0x01, ...key]));
}
