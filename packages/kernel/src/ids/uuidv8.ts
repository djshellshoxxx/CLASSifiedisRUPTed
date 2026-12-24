// Deterministic ids for aggregates that several vaults create independently (CTR-ID-001 ID-10): UUIDv8 from
// SHA-256(JCS(seed)). Never use them where ordering by time is assumed.
import { canonicalJson, digestBytes } from '../hash/canonical.ts';

/** RFC 9562 section 5.8 layout of the first 16 digest bytes; for callers that already hold a SHA-256 digest. */
export function uuidV8FromDigest(digest: Uint8Array): string {
  if (digest.length < 16) throw new RangeError('uuidV8FromDigest needs at least 16 bytes');
  const b = new Uint8Array(digest.subarray(0, 16));
  b[6] = (b[6]! & 0x0f) | 0x80;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const hex = Array.from(b, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** The seed names the aggregate kind and the cid of the creating statement, and must be plain JSON. */
export async function deterministicId(seed: unknown): Promise<string> {
  return uuidV8FromDigest(await digestBytes(canonicalJson(seed)));
}
