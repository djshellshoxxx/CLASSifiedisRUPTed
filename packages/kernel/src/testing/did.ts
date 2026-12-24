import { didFromPublicKey } from '../ids/did-key.ts';

/** A deterministic, decodable did:key for fixtures (DIV-06). No private key exists for it. */
export function testDid(label: string): string {
  const key = new Uint8Array(32);
  let hash = 2166136261;
  for (let i = 0; i < key.length; i++) {
    for (const c of `${i}:${label}`) hash = Math.imul(hash ^ c.charCodeAt(0), 16777619) >>> 0;
    key[i] = hash & 0xff;
  }
  return didFromPublicKey(key);
}
