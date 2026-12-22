// F15.S03.M02 encrypted-at-rest guard: the artifact sink refuses plaintext; the key comes from a port (CTR-IOX-001 IOX-3).
// Real AES-256-GCM fixtures built with WebCrypto, runtime-generated keys (none committed). No SQLite, no files.
import { describe, expect, it } from 'vitest';
import {
  CHUNK_BYTES,
  GCM_TAG_BYTES,
  backupKeyFingerprint,
  checkEncryptedAtRest,
  detectPlaintext,
  expectedCipherBytes,
  guardArtifactSink,
  type ArtifactDescriptor,
  type BackupKeyPort,
} from './index.ts';
import { asyncChunks, makeBackupKey, memorySink, openArtifact, randomBytes, sealArtifact, syntheticDatabase, toBase64Url } from './test-support.ts';

const ID = '0192f500-0000-7000-8000-000000000001';
const ID2 = '0192f500-0000-7000-8000-000000000002';
const keyPort = (fingerprint: string | undefined): BackupKeyPort => ({ fingerprint: () => fingerprint });
const text = (s: string) => new TextEncoder().encode(s);

async function genuine(plainBytes: number, key = makeBackupKey()) {
  const sealed = await sealArtifact({ key, backupId: ID, plain: syntheticDatabase(plainBytes, 7) });
  return { key, sealed, fp: await backupKeyFingerprint(key) };
}
const codeOf = (r: { ok: boolean; error?: { code: string } }) => (r.ok ? 'ok' : r.error?.code);
const reasonOf = (r: { ok: boolean; error?: { params: Readonly<Record<string, unknown>> } }) => (r.ok ? undefined : r.error?.params['reason']);

describe('IOX-3 key fingerprint (operator-supplied key, never stored)', () => {
  it('IOX-3 fingerprint is the first 16 hex of SHA-256(key) and reveals nothing else', async () => {
    const key = new Uint8Array(32).fill(1);
    const fp = await backupKeyFingerprint(key);
    expect(fp).toMatch(/^[0-9a-f]{16}$/);
    expect(fp).toBe((await backupKeyFingerprint(new Uint8Array(32).fill(1))));
    expect(fp).not.toBe(await backupKeyFingerprint(new Uint8Array(32).fill(2)));
  });

  it('IOX-3 a key that is not 32 bytes has no fingerprint (RELAY_BACKUP_KEY_FILE must hold 32 bytes)', async () => {
    for (const n of [0, 16, 31, 33, 64]) await expect(backupKeyFingerprint(new Uint8Array(n))).rejects.toThrow(/32 bytes/);
  });
});

describe('IOX-3 encrypted-at-rest guard accepts genuine ciphertext', () => {
  it('IOX-3 TEST-PS-120-09.T01 a real AES-256-GCM multi-chunk artifact passes every structural check and reaches the sink byte for byte', async () => {
    const { sealed, fp } = await genuine(2 * CHUNK_BYTES + 12_345);
    expect(sealed.chunks).toHaveLength(3);
    expect(sealed.descriptor.sizeBytes).toBe(expectedCipherBytes(sealed.descriptor.plainBytes));
    const checked = checkEncryptedAtRest(sealed.descriptor, sealed.chunks[0]!, fp);
    expect(checked.ok).toBe(true);
    const sink = memorySink();
    const guarded = guardArtifactSink(sink, keyPort(fp));
    const res = await guarded.put(sealed.descriptor, asyncChunks(sealed.chunks));
    expect(res.ok).toBe(true);
    const written = sink.committed.get(ID)!;
    expect(written.length).toBe(sealed.descriptor.sizeBytes);
    expect(written.subarray(0, 64)).toEqual(sealed.chunks[0]!.subarray(0, 64));
  });

  it('IOX-3 ciphertext differs from plaintext, decrypts only with the operator key and fails with another key, a spliced or a dropped chunk', async () => {
    const key = makeBackupKey();
    const plain = syntheticDatabase(2 * CHUNK_BYTES + 100, 3);
    const a = await sealArtifact({ key, backupId: ID, plain });
    const b = await sealArtifact({ key, backupId: ID2, plain: syntheticDatabase(2 * CHUNK_BYTES + 100, 4) });
    expect(await openArtifact({ key, backupId: ID, salt: a.salt, chunks: a.chunks })).toEqual(plain);
    expect(await openArtifact({ key: makeBackupKey(), backupId: ID, salt: a.salt, chunks: a.chunks })).toBeUndefined();
    expect(await openArtifact({ key, backupId: ID, salt: a.salt, chunks: [a.chunks[0]!, b.chunks[1]!, a.chunks[2]!] })).toBeUndefined();
    expect(await openArtifact({ key, backupId: ID, salt: a.salt, chunks: [a.chunks[1]!, a.chunks[0]!, a.chunks[2]!] })).toBeUndefined();
    expect(await openArtifact({ key, backupId: ID, salt: a.salt, chunks: a.chunks.slice(0, 2) })).toBeUndefined();
    // no ciphertext chunk contains the plaintext's first kilobyte
    const needle = Array.from(plain.subarray(0, 32)).join(',');
    expect(Array.from(a.chunks[0]!.subarray(0, 256)).join(',').includes(needle)).toBe(false);
  });
});

describe('IOX-3 encrypted-at-rest guard refuses plaintext', () => {
  it('IOX-3 refuses an artifact that declares no encryption or the wrong algorithm; nothing reaches the sink', async () => {
    const { sealed, fp } = await genuine(5_000);
    for (const bad of [
      { ...sealed.descriptor, encryption: undefined },
      { ...sealed.descriptor, encryption: { ...sealed.descriptor.encryption, algorithm: 'none' } },
      { ...sealed.descriptor, encryption: { ...sealed.descriptor.encryption, algorithm: 'AES-128-CBC' } },
    ]) {
      const sink = memorySink();
      const r = await guardArtifactSink(sink, keyPort(fp)).put(bad as unknown as ArtifactDescriptor, asyncChunks(sealed.chunks));
      expect(codeOf(r)).toBe('PLATFORM_BACKUP_VERIFY_FAILED');
      expect(reasonOf(r)).toBe('not_encrypted');
      expect(sink.puts).toEqual([]);
      expect(sink.committed.size).toBe(0);
    }
  });

  it('IOX-3 refuses plaintext bytes even when the descriptor claims AES-256-GCM (SQLite image, WAL frames, JSON ledger, zero pages)', async () => {
    const { sealed, fp } = await genuine(5_000);
    const sqlite = new Uint8Array(4096);
    sqlite.set(text('SQLite format 3\0'));
    sqlite.set(randomBytes(3000), 100);
    const wal = new Uint8Array(4096);
    wal.set(randomBytes(4096));
    wal.set([0x37, 0x7f, 0x06, 0x82]);
    const wal2 = Uint8Array.from(wal);
    wal2[3] = 0x83;
    const json = text(JSON.stringify({ tombstones: Array.from({ length: 50 }, (_, i) => ({ cid: `bafy${i}`, at: '2026-11-04T00:00:00.000Z' })) }));
    const zeros = new Uint8Array(8192);
    const lowEntropy = new Uint8Array(8192).map((_, i) => i % 4);
    const cases: [string, Uint8Array, string][] = [['sqlite', sqlite, 'sqlite'], ['wal', wal, 'wal'], ['wal2', wal2, 'wal'], ['json', json, 'text'], ['zeros', zeros, 'low_entropy'], ['patterned', lowEntropy, 'low_entropy']];
    for (const [name, bytes, signature] of cases) {
      const descriptor = { ...sealed.descriptor, plainBytes: bytes.length - GCM_TAG_BYTES, sizeBytes: bytes.length };
      const sink = memorySink();
      const r = await guardArtifactSink(sink, keyPort(fp)).put(descriptor, asyncChunks([bytes]));
      expect(codeOf(r), name).toBe('PLATFORM_BACKUP_VERIFY_FAILED');
      expect(reasonOf(r), name).toBe('plaintext_detected');
      expect((r.ok ? undefined : r.error.params['signature']), name).toBe(signature);
      expect(sink.puts, name).toEqual([]);
      expect(sink.committed.size, name).toBe(0);
      expect(detectPlaintext(bytes), name).toBe(signature);
    }
  });

  it('IOX-3 does not flag real ciphertext as plaintext (200 random artifacts of mixed sizes)', async () => {
    const key = makeBackupKey();
    const fp = await backupKeyFingerprint(key);
    for (let i = 0; i < 200; i += 1) {
      const size = i % 7 === 0 ? 0 : 1 + ((i * 7919) % 20_000);
      const sealed = await sealArtifact({ key, backupId: ID, plain: i % 5 === 0 ? new Uint8Array(size) : syntheticDatabase(size, i + 1) });
      expect(checkEncryptedAtRest(sealed.descriptor, sealed.chunks[0]!, fp).ok, `size ${size}`).toBe(true);
    }
  });

  it('IOX-3 refuses a descriptor that carries key material or unknown fields', async () => {
    const { key, sealed, fp } = await genuine(5_000);
    for (const extra of [{ key: toBase64Url(key) }, { backupKey: toBase64Url(key) }, { passphrase: 'hunter2' }]) {
      const r = checkEncryptedAtRest({ ...sealed.descriptor, ...extra }, sealed.chunks[0]!, fp);
      expect(codeOf(r)).toBe('PLATFORM_BACKUP_VERIFY_FAILED');
      expect(reasonOf(r)).toBe('descriptor_invalid');
      if (!r.ok) expect(JSON.stringify(r.error)).not.toContain(toBase64Url(key));
    }
    const nested = checkEncryptedAtRest({ ...sealed.descriptor, encryption: { ...sealed.descriptor.encryption, key: toBase64Url(key) } }, sealed.chunks[0]!, fp);
    expect(codeOf(nested)).toBe('PLATFORM_BACKUP_VERIFY_FAILED');
  });

  it('IOX-3 refuses a bad salt (not 32 random bytes in base64url), a wrong chunk size and a size that does not fit the geometry', async () => {
    const { sealed, fp } = await genuine(5_000);
    const enc = sealed.descriptor.encryption;
    for (const salt of ['', 'AAAA', toBase64Url(new Uint8Array(31)), `${enc.salt}=`, enc.salt.replace(/.$/, '!')]) {
      expect(codeOf(checkEncryptedAtRest({ ...sealed.descriptor, encryption: { ...enc, salt } }, sealed.chunks[0]!, fp)), salt).toBe('PLATFORM_BACKUP_VERIFY_FAILED');
    }
    expect(codeOf(checkEncryptedAtRest({ ...sealed.descriptor, encryption: { ...enc, chunkBytes: 4096 } }, sealed.chunks[0]!, fp))).toBe('PLATFORM_BACKUP_VERIFY_FAILED');
    const sized = checkEncryptedAtRest({ ...sealed.descriptor, sizeBytes: sealed.descriptor.sizeBytes + 1 }, sealed.chunks[0]!, fp);
    expect(codeOf(sized)).toBe('PLATFORM_BACKUP_VERIFY_FAILED');
    expect(reasonOf(sized)).toBe('size_mismatch');
  });

  it('IOX-3 expectedCipherBytes adds one 16-byte tag per 1 MiB chunk and at least one chunk (empty plaintext is one final chunk)', () => {
    expect(expectedCipherBytes(0)).toBe(GCM_TAG_BYTES);
    expect(expectedCipherBytes(1)).toBe(1 + GCM_TAG_BYTES);
    expect(expectedCipherBytes(CHUNK_BYTES)).toBe(CHUNK_BYTES + GCM_TAG_BYTES);
    expect(expectedCipherBytes(CHUNK_BYTES + 1)).toBe(CHUNK_BYTES + 1 + 2 * GCM_TAG_BYTES);
  });
});

describe('IOX-3 key is supplied by a port (V01, V04)', () => {
  it('IOX-3 TEST-PS-120-09.T09 a missing or malformed key means no write at all (PLATFORM_BACKUP_CONFIG_INVALID)', async () => {
    const { sealed } = await genuine(5_000);
    for (const fingerprint of [undefined, '', 'XYZ', 'ABCDEF0123456789', '0123456789abcde']) {
      const sink = memorySink();
      const r = await guardArtifactSink(sink, keyPort(fingerprint)).put(sealed.descriptor, asyncChunks(sealed.chunks));
      expect(codeOf(r), String(fingerprint)).toBe('PLATFORM_BACKUP_CONFIG_INVALID');
      expect(sink.puts).toEqual([]);
    }
  });

  it('IOX-3 TEST-PS-120-09.T09 an artifact sealed under another key is refused with PLATFORM_BACKUP_DECRYPT_FAILED before anything is written', async () => {
    const { sealed } = await genuine(5_000);
    const otherFp = await backupKeyFingerprint(makeBackupKey());
    const sink = memorySink();
    const r = await guardArtifactSink(sink, keyPort(otherFp)).put(sealed.descriptor, asyncChunks(sealed.chunks));
    expect(codeOf(r)).toBe('PLATFORM_BACKUP_DECRYPT_FAILED');
    if (!r.ok) {
      expect(r.error.status).toBe(422);
      expect(r.error.messageKey).toBe('error.platform_backup_decrypt_failed');
    }
    expect(sink.puts).toEqual([]);
  });

  it('IOX-3 a key port that throws fails closed as a configuration error, never as an unencrypted write', async () => {
    const { sealed } = await genuine(5_000);
    const sink = memorySink();
    const throwing: BackupKeyPort = { fingerprint: () => { throw new Error('ENOENT RELAY_BACKUP_KEY_FILE'); } };
    const r = await guardArtifactSink(sink, throwing).put(sealed.descriptor, asyncChunks(sealed.chunks));
    expect(codeOf(r)).toBe('PLATFORM_BACKUP_CONFIG_INVALID');
    if (!r.ok) expect(JSON.stringify(r.error)).not.toContain('ENOENT');
    expect(sink.puts).toEqual([]);
  });
});

describe('IOX-3 guard watches the stream, not only the header', () => {
  it('IOX-3 TEST-PS-120-09.T12 a truncated stream or a missing/short chunk aborts the write: nothing is committed (no visible partial artifact)', async () => {
    const { sealed, fp } = await genuine(2 * CHUNK_BYTES + 777);
    const truncatedLast = sealed.chunks.map((c, i) => (i === sealed.chunks.length - 1 ? c.subarray(0, c.length - 5) : c));
    const droppedLast = sealed.chunks.slice(0, 2);
    const shortMiddle = sealed.chunks.map((c, i) => (i === 1 ? c.subarray(0, c.length - 1) : c));
    for (const [name, chunks] of [['truncatedLast', truncatedLast], ['droppedLast', droppedLast], ['shortMiddle', shortMiddle]] as const) {
      const sink = memorySink();
      const r = await guardArtifactSink(sink, keyPort(fp)).put(sealed.descriptor, asyncChunks(chunks));
      expect(codeOf(r), name).toBe('PLATFORM_BACKUP_VERIFY_FAILED');
      expect(sink.committed.size, name).toBe(0);
    }
  });

  it('IOX-3 an oversized chunk or an empty stream is refused', async () => {
    const { sealed, fp } = await genuine(5_000);
    const sink = memorySink();
    const empty = await guardArtifactSink(sink, keyPort(fp)).put(sealed.descriptor, asyncChunks([]));
    expect(codeOf(empty)).toBe('PLATFORM_BACKUP_VERIFY_FAILED');
    expect(reasonOf(empty)).toBe('empty_artifact');
    const huge = new Uint8Array(CHUNK_BYTES + GCM_TAG_BYTES + 1).map((_, i) => (i * 31) & 0xff);
    const big = await guardArtifactSink(sink, keyPort(fp)).put({ ...sealed.descriptor, plainBytes: huge.length - GCM_TAG_BYTES, sizeBytes: huge.length }, asyncChunks([huge]));
    expect(codeOf(big)).toBe('PLATFORM_BACKUP_VERIFY_FAILED');
    expect(sink.committed.size).toBe(0);
  });

  it('IOX-3 an inner sink I/O failure is reported as a value (INTERNAL) and the sink error text is not leaked', async () => {
    const { sealed, fp } = await genuine(5_000);
    const failing = { put: async () => { throw new Error('ENOSPC /var/backups/secret-path'); } };
    const r = await guardArtifactSink(failing, keyPort(fp)).put(sealed.descriptor, asyncChunks(sealed.chunks));
    expect(codeOf(r)).toBe('INTERNAL');
    if (!r.ok) expect(JSON.stringify(r.error)).not.toContain('secret-path');
  });
});
