// F15.S03.M02 digest helpers on WebCrypto (isomorphic: no node: imports). The backup key itself is only ever a function argument.
const subtle = (): SubtleCrypto => globalThis.crypto.subtle;
const hex = (buf: ArrayBuffer): string => {
  let out = '';
  for (const b of new Uint8Array(buf)) out += b.toString(16).padStart(2, '0');
  return out;
};

/** Lower-case hex SHA-256 of raw bytes (artifact checksums, restored-content hashes). */
export async function artifactChecksum(bytes: Uint8Array): Promise<string> {
  return hex(await subtle().digest('SHA-256', bytes as unknown as BufferSource));
}

/**
 * keyFingerprint: the first 16 hex characters of SHA-256(backup key). Stored in records and manifests so a wrong or missing key
 * is detected before any decrypt attempt (V04); it never reveals the key. RELAY_BACKUP_KEY_FILE must hold exactly 32 bytes (V01).
 */
export async function backupKeyFingerprint(key: Uint8Array): Promise<string> {
  if (key.length !== 32) throw new RangeError('backup key must be exactly 32 bytes');
  return (await artifactChecksum(key)).slice(0, 16);
}
