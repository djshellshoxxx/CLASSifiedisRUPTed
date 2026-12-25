// Encrypted backup artifacts (CTR-IOX-001 IOX-3): AES-256-GCM in 1 MiB chunks under a per-artifact key derived from the
// operator key. The chunk number and a final-chunk mark are in the nonce, so chunks cannot be dropped or reordered.
import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync } from 'node:crypto';
import { closeSync, fsyncSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeSync } from 'node:fs';
import { CHUNK_BYTES, GCM_TAG_BYTES, type ArtifactSinkPort } from '@classrup/platform/backups';
import { appError, err, ok } from '@classrup/kernel';

const KEY_BYTES = 32;

/**
 * The operator's backup key: exactly 32 raw bytes in the file named by RELAY_BACKUP_KEY_FILE, or 64 hex characters in
 * RELAY_BACKUP_KEY (set only one). It is never part of the config or of a backup.
 */
export function loadBackupKey(env: Readonly<Record<string, string | undefined>> = process.env): Buffer {
  const inline = env['RELAY_BACKUP_KEY'];
  const file = env['RELAY_BACKUP_KEY_FILE'];
  const fail = (why: string): never => {
    throw new Error(`backup key: ${why}`);
  };
  if ((inline === undefined) === (file === undefined)) fail('set exactly one of RELAY_BACKUP_KEY_FILE or RELAY_BACKUP_KEY');
  if (inline !== undefined) return /^[0-9a-fA-F]{64}$/.test(inline) ? Buffer.from(inline, 'hex') : fail('RELAY_BACKUP_KEY must be 64 hex characters');
  let key: Buffer;
  try {
    if (process.platform !== 'win32' && (statSync(file as string).mode & 0o077) !== 0) fail('the key file must be readable by its owner only');
    key = readFileSync(file as string);
  } catch (error) {
    // A file system error would name the path.
    if (error instanceof Error && error.message.startsWith('backup key:')) throw error;
    return fail('the key file cannot be read');
  }
  return key.length === KEY_BYTES ? key : fail('the key file must hold exactly 32 bytes');
}

const derive = (key: Buffer, salt: Buffer, use: string): Buffer => Buffer.from(hkdfSync('sha256', key, salt, `classrup.relay.backup.v1:${use}`, KEY_BYTES));

export const manifestMac = (key: Buffer, text: string): string =>
  createHmac('sha256', derive(key, Buffer.alloc(0), 'manifest')).update(text).digest('hex');

function nonce(index: number, final: boolean): Buffer {
  const iv = Buffer.alloc(12);
  iv.writeUInt32BE(index, 7);
  iv[11] = final ? 1 : 0;
  return iv;
}

/** Plaintext in chunks of at most CHUNK_BYTES, from memory or a file. */
export function* chunksOf(source: Uint8Array | string): Generator<Buffer> {
  if (typeof source !== 'string') {
    for (let at = 0; at === 0 || at < source.length; at += CHUNK_BYTES) yield Buffer.from(source.subarray(at, at + CHUNK_BYTES));
    return;
  }
  const size = statSync(source).size;
  const fd = openSync(source, 'r');
  try {
    for (let at = 0; at === 0 || at < size; at += CHUNK_BYTES) {
      const chunk = Buffer.alloc(Math.min(CHUNK_BYTES, size - at));
      for (let got = 0; got < chunk.length; ) {
        const read = readSync(fd, chunk, got, chunk.length - got, at + got);
        if (read === 0) throw new Error('backup source shrank while it was read');
        got += read;
      }
      yield chunk;
    }
  } finally {
    closeSync(fd);
  }
}

export interface Digests {
  plain: string;
  cipher: string;
}

/** Encrypts `source` chunk by chunk; `digests` is filled in once the stream has been consumed. */
export async function* seal(
  key: Buffer,
  salt: Buffer,
  binding: string,
  source: Uint8Array | string,
  plainBytes: number,
  digests: Digests,
): AsyncGenerator<Uint8Array> {
  const fileKey = derive(key, salt, 'artifact');
  const plain = createHash('sha256');
  const cipherHash = createHash('sha256');
  const last = Math.max(0, Math.ceil(plainBytes / CHUNK_BYTES) - 1);
  let index = 0;
  for (const chunk of chunksOf(source)) {
    const cipher = createCipheriv('aes-256-gcm', fileKey, nonce(index, index === last));
    cipher.setAAD(Buffer.from(binding));
    const out = Buffer.concat([cipher.update(chunk), cipher.final(), cipher.getAuthTag()]);
    plain.update(chunk);
    cipherHash.update(out);
    index += 1;
    yield out;
  }
  digests.plain = plain.digest('hex');
  digests.cipher = cipherHash.digest('hex');
}

/** Writes the decrypted artifact to a new file (never over an existing one). Throws when a chunk does not authenticate. */
export function unseal(key: Buffer, salt: Buffer, binding: string, artifact: string, target: string): Digests {
  const fileKey = derive(key, salt, 'artifact');
  const plain = createHash('sha256');
  const cipherHash = createHash('sha256');
  const size = statSync(artifact).size;
  const full = CHUNK_BYTES + GCM_TAG_BYTES;
  const input = openSync(artifact, 'r');
  let output: number | undefined;
  try {
    output = openSync(target, 'wx', 0o600);
    for (let at = 0, index = 0; at < size; at += full, index += 1) {
      const chunk = Buffer.alloc(Math.min(full, size - at));
      if (readSync(input, chunk, 0, chunk.length, at) !== chunk.length || chunk.length < GCM_TAG_BYTES) throw new Error('truncated artifact');
      const decipher = createDecipheriv('aes-256-gcm', fileKey, nonce(index, at + full >= size));
      decipher.setAAD(Buffer.from(binding));
      decipher.setAuthTag(chunk.subarray(chunk.length - GCM_TAG_BYTES));
      const out = Buffer.concat([decipher.update(chunk.subarray(0, chunk.length - GCM_TAG_BYTES)), decipher.final()]);
      plain.update(out);
      cipherHash.update(chunk);
      writeSync(output, out);
    }
  } catch (error) {
    if (output !== undefined) rmSync(target, { force: true });
    throw error;
  } finally {
    closeSync(input);
    if (output !== undefined) closeSync(output);
  }
  return { plain: plain.digest('hex'), cipher: cipherHash.digest('hex') };
}

/** Writes to a `.partial` name, syncs and renames, so a failed stream leaves nothing that looks like a backup. */
export function fileSink(pathOf: (backupId: string) => string): ArtifactSinkPort {
  return {
    async put(descriptor, chunks) {
      const target = pathOf(descriptor.backupId);
      const partial = `${target}.partial`;
      const fd = openSync(partial, 'wx', 0o600);
      try {
        for await (const chunk of chunks) writeSync(fd, chunk);
        fsyncSync(fd);
        renameSync(partial, target);
        return ok();
      } catch {
        rmSync(partial, { force: true });
        return err(appError('INTERNAL', { params: { reason: 'artifact_write_failed' } }));
      } finally {
        closeSync(fd);
      }
    },
  };
}
