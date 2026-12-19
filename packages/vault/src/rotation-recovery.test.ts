import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it, vi } from 'vitest';
import { z } from '@classrup/kernel';
import { createIdentity } from '@classrup/identity';
import { openEncryptedStorage } from './encrypted-storage.ts';
import { openVault, verifyBackupRecovery, type BackupCodec } from './index.ts';

const oldPassphrase = 'original strong vault passphrase';
const newPassphrase = 'rotated stronger vault passphrase';
const wrongPassphrase = 'wrong candidate vault passphrase';

const secretCodec: BackupCodec = {
  type: 'test.note',
  parse: input => z.strictObject({ text: z.string().min(1) }).parse(input),
  recordId: () => 'note-1',
  indexes: input => [(input as { text: string }).text, null, null, null],
};

async function rawRows(factory: IDBFactory, name: string): Promise<Record<string, unknown[]>> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = factory.open(`classrup-vault:${name}`);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  try {
    const pairs = await Promise.all(Array.from(db.objectStoreNames).map(async table => {
      const vals = await new Promise<unknown[]>((resolve, reject) => {
        const req = db.transaction(table).objectStore(table).getAll();
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      const keys = await new Promise<IDBValidKey[]>((resolve, reject) => {
        const req = db.transaction(table).objectStore(table).getAllKeys();
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      return [[table, vals], [`${table}.keys`, keys]] as const;
    }));
    return Object.fromEntries(pairs.flat());
  } finally {
    db.close();
  }
}

describe('vault passphrase/key rotation and recovery verification', () => {
  it('rotates storage DEK, row addresses, inventory, and identity wrapper atomically while preserving data and identity', async () => {
    const indexedDB = new IDBFactory();
    const vault = await openVault({ name: 'rotate-ok', indexedDB, codecs: [secretCodec] });
    const session = await vault.create(oldPassphrase);
    const principal = session.principal;

    await session.storage.transaction(tx =>
      tx.records.put({
        tenant: principal,
        type: 'test.note',
        id: 'note-1',
        data: { text: 'rotation-canary-value' },
        idx: ['rotation-canary-value', null, null, null],
        expectedRevision: 0,
        now: Date.now(),
      }),
    );

    const before = await rawRows(indexedDB, 'rotate-ok');
    const beforeKeys = (before['records.keys'] as string[]).filter(k => !k.startsWith('local-vault'));
    const beforeDump = JSON.stringify(before);
    expect(beforeDump).not.toContain('rotation-canary-value');

    expect(session.rotatePassphrase).toBeDefined();
    await session.rotatePassphrase!(oldPassphrase, newPassphrase);

    // Subsequent writes work under rotated keys
    await session.storage.transaction(tx =>
      tx.records.put({
        tenant: principal,
        type: 'test.note',
        id: 'note-2',
        data: { text: 'post-rotation-canary' },
        idx: ['post-rotation-canary', null, null, null],
        expectedRevision: 0,
        now: Date.now(),
      }),
    );

    const after = await rawRows(indexedDB, 'rotate-ok');
    const afterKeys = (after['records.keys'] as string[]).filter(k => !k.startsWith('local-vault'));
    const afterDump = JSON.stringify(after);
    expect(afterDump).not.toContain('rotation-canary-value');
    expect(afterDump).not.toContain('post-rotation-canary');
    // Old HMAC-addressed row keys must be replaced, not left orphaned
    expect(afterKeys.some(k => beforeKeys.includes(k))).toBe(false);
    expect(afterKeys).toHaveLength(2);

    await session.lock();

    const reopened = await openVault({ name: 'rotate-ok', indexedDB, codecs: [secretCodec] });
    await expect(reopened.unlock(oldPassphrase)).rejects.toThrow();
    const unlocked = await reopened.unlock(newPassphrase);
    expect(unlocked.principal).toBe(principal);
    expect(await unlocked.storage.read(tx => tx.records.get(principal, 'test.note', 'note-1')?.data)).toEqual({
      text: 'rotation-canary-value',
    });
    expect(await unlocked.storage.read(tx => tx.records.get(principal, 'test.note', 'note-2')?.data)).toEqual({
      text: 'post-rotation-canary',
    });
    await unlocked.lock();
  }, 60_000);

  it('rejects wrong current passphrase or weak next passphrase without mutating storage or invalidating old passphrase', async () => {
    const indexedDB = new IDBFactory();
    const vault = await openVault({ name: 'rotate-reject', indexedDB, codecs: [secretCodec] });
    const session = await vault.create(oldPassphrase);
    const principal = session.principal;

    await session.storage.transaction(tx =>
      tx.records.put({
        tenant: principal,
        type: 'test.note',
        id: 'note-1',
        data: { text: 'stay-intact' },
        idx: ['stay-intact', null, null, null],
        expectedRevision: 0,
        now: Date.now(),
      }),
    );

    const snapshotBefore = JSON.stringify(await rawRows(indexedDB, 'rotate-reject'));

    await expect(session.rotatePassphrase!(wrongPassphrase, newPassphrase)).rejects.toThrow();
    await expect(session.rotatePassphrase!(oldPassphrase, 'short')).rejects.toThrow();

    expect(JSON.stringify(await rawRows(indexedDB, 'rotate-reject'))).toBe(snapshotBefore);

    await session.lock();
    const reopened = await openVault({ name: 'rotate-reject', indexedDB, codecs: [secretCodec] });
    const unlocked = await reopened.unlock(oldPassphrase);
    expect(unlocked.principal).toBe(principal);
    expect(await unlocked.storage.read(tx => tx.records.get(principal, 'test.note', 'note-1')?.data)).toEqual({
      text: 'stay-intact',
    });
    await unlocked.lock();
  }, 60_000);

  it('verifies backup recovery read-only and rejects wrong passphrase, principal mismatch, tampering, and unknown codec', async () => {
    const indexedDB = new IDBFactory();
    const vault = await openVault({ name: 'recovery-verify', indexedDB, codecs: [secretCodec] });
    const session = await vault.create(oldPassphrase);
    const principal = session.principal;

    await session.storage.transaction(tx =>
      tx.records.put({
        tenant: principal,
        type: 'test.note',
        id: 'note-1',
        data: { text: 'backup-payload' },
        idx: ['backup-payload', null, null, null],
        expectedRevision: 0,
        now: Date.now(),
      }),
    );

    const backup = await session.exportBackup(oldPassphrase);
    await session.lock();

    const verified = await verifyBackupRecovery(backup, oldPassphrase, {
      codecs: [secretCodec],
      expectedPrincipal: principal,
    });
    expect(verified.principal).toBe(principal);
    expect(verified.recordCount).toBe(1);
    expect(verified.recordTypes).toEqual(['test.note']);
    expect(verified.envelopeCid).toMatch(/^sha256-/);

    // Wrong passphrase
    await expect(
      verifyBackupRecovery(backup, wrongPassphrase, { codecs: [secretCodec] }),
    ).rejects.toThrow();

    // Principal mismatch
    await expect(
      verifyBackupRecovery(backup, oldPassphrase, {
        codecs: [secretCodec],
        expectedPrincipal: 'did:key:z6Mkffffffffffffffffffffffffffffffffffffffffffff',
      }),
    ).rejects.toThrow();

    // Unknown codec
    await expect(
      verifyBackupRecovery(backup, oldPassphrase, { codecs: [] }),
    ).rejects.toThrow();

    // Tampered ciphertext
    const tampered = { ...backup, ciphertext: backup.ciphertext.slice(0, -2) + (backup.ciphertext.endsWith('AA') ? 'BB' : 'AA') };
    await expect(
      verifyBackupRecovery(tampered, oldPassphrase, { codecs: [secretCodec] }),
    ).rejects.toThrow();

    // Codec validate hook runs and rejects invalid content
    const rejectingCodec: BackupCodec = {
      ...secretCodec,
      validate: vi.fn(async () => { throw new Error('Domain validation failed'); }),
    };
    await expect(
      verifyBackupRecovery(backup, oldPassphrase, { codecs: [rejectingCodec] }),
    ).rejects.toThrow('Domain validation failed');
    expect(rejectingCodec.validate).toHaveBeenCalledTimes(1);
  }, 60_000);

  it('drains an in-flight persist before rotate() snapshots and preserves the write under the rotated key', async () => {
    const indexedDB = new IDBFactory();
    const name = 'rotate-inflight';
    const vault = await openVault({ name, indexedDB, codecs: [secretCodec] });
    const session = await vault.create(oldPassphrase);
    const principal = session.principal;

    await session.storage.transaction(tx =>
      tx.records.put({
        tenant: principal,
        type: 'test.note',
        id: 'note-1',
        data: { text: 'before-race' },
        idx: ['before-race', null, null, null],
        expectedRevision: 0,
        now: Date.now(),
      }),
    );
    await session.lock();

    const enc = await openEncryptedStorage({ name: `classrup-vault:${name}`, indexedDB });
    await enc.unlock(oldPassphrase, true);

    let enteredResolve!: () => void;
    let releaseResolve!: () => void;
    const entered = new Promise<void>(resolve => { enteredResolve = resolve; });
    const release = new Promise<void>(resolve => { releaseResolve = resolve; });

    const origEncrypt = crypto.subtle.encrypt;
    const decoder = new TextDecoder();
    let armed = true;
    const spy = vi.spyOn(crypto.subtle, 'encrypt').mockImplementation(async (...args) => {
      const result = await origEncrypt.apply(crypto.subtle, args);
      const aad = (args[0] as AesGcmParams).additionalData;
      if (armed && aad && decoder.decode(aad).includes('vault.inventory/v1')) {
        armed = false;
        enteredResolve();
        await release;
      }
      return result;
    });

    const inFlightWrite = enc.storage.transaction(tx =>
      tx.records.put({
        tenant: principal,
        type: 'test.note',
        id: 'note-inflight',
        data: { text: 'inflight-canary' },
        idx: ['inflight-canary', null, null, null],
        expectedRevision: 0,
        now: Date.now(),
      }),
    );

    let rotatePromise: Promise<void> | undefined;
    try {
      await entered;
      rotatePromise = enc.rotate(oldPassphrase, newPassphrase);
      // rotate() sets state = 'rotating' synchronously before awaiting passphrase checks / drain.
      expect(() =>
        enc.storage.transaction(tx =>
          tx.records.put({
            tenant: principal,
            type: 'test.note',
            id: 'note-during',
            data: { text: 'should-reject' },
            idx: ['should-reject', null, null, null],
            expectedRevision: 0,
            now: Date.now(),
          }),
        ),
      ).toThrow('Vault storage rotating');

      releaseResolve();
      await Promise.all([inFlightWrite, rotatePromise]);
    } finally {
      releaseResolve();
      await Promise.allSettled([inFlightWrite, ...(rotatePromise ? [rotatePromise] : [])]);
      spy.mockRestore();
      await enc.storage.close();
    }

    const reopened = await openEncryptedStorage({ name: `classrup-vault:${name}`, indexedDB });
    try {
      await reopened.unlock(newPassphrase, true);
      expect(await reopened.storage.read(tx => tx.records.get(principal, 'test.note', 'note-1')?.data)).toEqual({
        text: 'before-race',
      });
      expect(await reopened.storage.read(tx => tx.records.get(principal, 'test.note', 'note-inflight')?.data)).toEqual({
        text: 'inflight-canary',
      });
    } finally {
      await reopened.storage.close();
    }
  }, 60_000);

  it('persists replacement identity and updates inventory atomically when header already exists on unlock()', async () => {
    const indexedDB = new IDBFactory();
    const name = 'unlock-replacement-header';
    const vault = await openVault({ name, indexedDB, codecs: [secretCodec] });
    const session = await vault.create(oldPassphrase);
    const originalPrincipal = session.principal;
    await session.lock();

    const fresh = await createIdentity(oldPassphrase);
    const replacement = { format: 'replaced-identity-marker', principal: fresh.identity.principal };
    fresh.identity.lock();

    const enc = await openEncryptedStorage({ name: `classrup-vault:${name}`, indexedDB });
    try {
      await enc.unlock(oldPassphrase, true, replacement);
      const inMem = await enc.storage.read(tx => tx.records.get('local-vault', 'vault.identity', 'root'));
      expect(inMem?.data).toEqual(replacement);
    } finally {
      await enc.storage.close();
    }

    const reopened = await openEncryptedStorage({ name: `classrup-vault:${name}`, indexedDB });
    try {
      await reopened.unlock(oldPassphrase, true);
      const persisted = await reopened.storage.read(tx => tx.records.get('local-vault', 'vault.identity', 'root'));
      expect(persisted?.data).toEqual(replacement);
      expect((persisted?.data as { principal?: string } | undefined)?.principal).not.toBe(originalPrincipal);
    } finally {
      await reopened.storage.close();
    }
  }, 60_000);
});
