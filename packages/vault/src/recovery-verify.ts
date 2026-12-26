import { type StoredRecord } from '@classrup/kernel';
import { unlockIdentity, unseal } from '@classrup/identity';
import { sha256Base64url } from '@classrup/security';
import { verifyVaultEnvelope } from './backup-envelope.ts';
import { type BackupCodec } from './vault.ts';

const MAX_BACKUP_BYTES = 16 * 1024 * 1024;
const MAX_RECORDS = 10_000;
const MAX_RECORD_TYPES = 256;
const KEY_TYPE = 'vault.identity';
const decoder = new TextDecoder('utf-8', { fatal: true });

export interface VerifyBackupRecoveryOptions {
  readonly codecs: readonly BackupCodec[];
  readonly expectedPrincipal?: string;
}

export interface VerifiedBackupRecovery {
  readonly principal: string;
  readonly recordTypes: readonly string[];
  readonly recordCount: number;
  readonly exportedAt: string;
  readonly envelopeCid: string;
  readonly checksum: string;
}

function bindCodecs(codecs: readonly BackupCodec[]): Map<string, BackupCodec> {
  if (!Array.isArray(codecs) || codecs.length > MAX_RECORD_TYPES) {
    throw new Error('Invalid backup codecs');
  }
  const byType = new Map<string, BackupCodec>();
  for (const codec of codecs) {
    if (!codec || typeof codec.type !== 'string' || !codec.type || codec.type === KEY_TYPE || typeof codec.parse !== 'function' || typeof codec.indexes !== 'function') {
      throw new Error('Invalid backup codecs');
    }
    if (byType.has(codec.type)) throw new Error('Invalid backup codecs');
    byType.set(codec.type, codec);
  }
  return byType;
}

/**
 * Read-only backup recovery verification: decrypts, verifies envelope signature and CID,
 * checks codec scope, confirms identity unlock and optional expected principal, and runs
 * full record preflight (parse, recordId, restoreData, validate) without mutating storage.
 */
export async function verifyBackupRecovery(
  input: unknown,
  passphrase: string,
  options: VerifyBackupRecoveryOptions,
): Promise<VerifiedBackupRecovery> {
  const byType = bindCodecs(options.codecs);
  const plaintext = await unseal(input, passphrase);
  let parsed: unknown;
  let checksum: string;
  try {
    if (plaintext.length > MAX_BACKUP_BYTES) throw new Error('Backup too large');
    checksum = `sha256-${sha256Base64url(plaintext)}`;
    parsed = JSON.parse(decoder.decode(plaintext)) as unknown;
  } finally {
    plaintext.fill(0);
  }

  const envelope = await verifyVaultEnvelope(parsed, {
    expectedType: 'classrup.vault.alpha_backup/v1',
    maxBytes: MAX_BACKUP_BYTES,
    maxNodes: 500_000,
  });

  const data = envelope.payload as Record<string, unknown>;
  if (
    !data ||
    typeof data !== 'object' ||
    Array.isArray(data) ||
    Object.keys(data).sort().join(',') !== 'principal,protectedIdentity,recordTypes,records' ||
    data.principal !== envelope.author ||
    !Array.isArray(data.records) ||
    data.records.length > MAX_RECORDS ||
    !Array.isArray(data.recordTypes) ||
    data.recordTypes.some(type => typeof type !== 'string' || !byType.has(type)) ||
    new Set(data.recordTypes).size !== data.recordTypes.length ||
    JSON.stringify(data.recordTypes) !== JSON.stringify([...data.recordTypes].sort())
  ) {
    throw new Error('Invalid or unsupported backup scope');
  }

  const recordTypes = data.recordTypes as string[];
  const identity = await unlockIdentity(data.protectedIdentity, passphrase);
  try {
    if (identity.principal !== envelope.author) throw new Error('Backup identity mismatch');
    if (options.expectedPrincipal !== undefined && identity.principal !== options.expectedPrincipal) {
      throw new Error('Backup principal mismatch');
    }

    const ids = new Set<string>();
    const prepared: Array<{ record: StoredRecord; codec: BackupCodec }> = [];
    for (const rawRow of data.records as unknown[]) {
      if (!rawRow || typeof rawRow !== 'object' || Array.isArray(rawRow)) {
        throw new Error('Invalid backup record');
      }
      const row = rawRow as Record<string, unknown>;
      if (
        Object.keys(row).sort().join(',') !== 'createdAt,data,id,revision,tenantId,type,updatedAt' ||
        row.tenantId !== identity.principal ||
        typeof row.type !== 'string' ||
        typeof row.id !== 'string' ||
        row.id.length < 1 ||
        row.id.length > 256 ||
        /[\u0000-\u001f\u007f]/u.test(row.id) ||
        !Number.isSafeInteger(row.revision) ||
        (row.revision as number) < 1 ||
        typeof row.createdAt !== 'string' ||
        typeof row.updatedAt !== 'string' ||
        !Number.isFinite(Date.parse(row.createdAt)) ||
        !Number.isFinite(Date.parse(row.updatedAt)) ||
        new Date(row.createdAt).toISOString() !== row.createdAt ||
        new Date(row.updatedAt).toISOString() !== row.updatedAt ||
        row.updatedAt < row.createdAt
      ) {
        throw new Error('Invalid backup record');
      }
      const codec = byType.get(row.type);
      if (!codec || !recordTypes.includes(row.type)) {
        throw new Error('Unsupported backup record type');
      }
      const key = `${row.type}\u0000${row.id}`;
      if (ids.has(key)) throw new Error('Duplicate backup record');
      ids.add(key);
      const parsedData = codec.parse(structuredClone(row.data));
      if (codec.recordId && codec.recordId(parsedData) !== row.id) {
        throw new Error('Backup record key mismatch');
      }
      codec.indexes(parsedData);
      prepared.push({ record: { ...row, data: parsedData } as unknown as StoredRecord, codec });
    }

    for (const entry of prepared) {
      let dataToValidate = entry.record.data;
      if (entry.codec.restoreData) {
        const normalized = entry.codec.parse(await entry.codec.restoreData(structuredClone(dataToValidate), identity.principal));
        entry.codec.indexes(normalized);
        if (entry.codec.recordId && entry.codec.recordId(normalized) !== entry.record.id) {
          throw new Error('Backup record key mismatch');
        }
        dataToValidate = normalized;
      }
      await entry.codec.validate?.(structuredClone(dataToValidate));
    }

    return Object.freeze({
      principal: identity.principal,
      recordTypes: Object.freeze([...recordTypes]),
      recordCount: prepared.length,
      exportedAt: envelope.createdAt,
      envelopeCid: envelope.cid,
      checksum,
    });
  } finally {
    identity.lock();
  }
}
