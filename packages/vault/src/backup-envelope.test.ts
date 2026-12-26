import { describe, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { createMemoryStorage, defineRepo, ok, z } from '@classrup/kernel';
import { createIdentity, unseal } from '@classrup/identity';
import { signEnvelope, verifyEnvelope } from '@classrup/federation';
import { backupCodec, openVault, vaultFromStorage } from './vault.ts';
import { verifyBackupRecovery } from './recovery-verify.ts';
import {
  extractEd25519SeedFromPkcs8,
  signVaultEnvelope,
  unsealVerifiedSigningSeed,
  verifyVaultEnvelope,
} from './backup-envelope.ts';

const passphrase = 'webkit-libgcrypt-large-envelope-passphrase-2026';
const blobNote = defineRepo({
  type: 'test.large_note',
  schema: z.strictObject({ text: z.string() }),
  indexes: { kind: () => 'large' },
});

describe('vault envelope pure-JS RFC 8032 signing and verification', () => {
  it('parses RFC 8410 v1/v2 PKCS#8 Ed25519 private keys and rejects malformed DER', async () => {
    const pair = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']) as CryptoKeyPair;
    const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey));
    const rawPub = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
    const seed = extractEd25519SeedFromPkcs8(pkcs8);
    expect(seed).toHaveLength(32);
    expect(seed).toEqual(pkcs8.slice(16, 48));

    // Construct an RFC 8410 v2 PKCS#8 with an optional [1] publicKey BIT STRING field.
    const pubField = new Uint8Array([0x81, 0x21, 0x00, ...rawPub]);
    const bodyV2 = new Uint8Array([
      0x02, 0x01, 0x01,
      ...pkcs8.slice(5, 48),
      ...pubField,
    ]);
    const pkcs8V2 = new Uint8Array([0x30, bodyV2.length, ...bodyV2]);
    expect(extractEd25519SeedFromPkcs8(pkcs8V2)).toEqual(seed);

    // Reject truncated, wrong OID, trailing garbage on v1, and non-minimal DER lengths.
    expect(() => extractEd25519SeedFromPkcs8(pkcs8.slice(0, 47))).toThrow('Invalid identity');
    const wrongOid = pkcs8.slice();
    wrongOid[11] = 0x71;
    expect(() => extractEd25519SeedFromPkcs8(wrongOid)).toThrow('Invalid identity');
    const trailingV1 = new Uint8Array([...pkcs8, 0x00]);
    expect(() => extractEd25519SeedFromPkcs8(trailingV1)).toThrow('Invalid identity');
    const nonMinimalLen = new Uint8Array([0x30, 0x81, 0x2e, ...pkcs8.slice(2)]);
    expect(() => extractEd25519SeedFromPkcs8(nonMinimalLen)).toThrow('Invalid identity');
  });

  it('produces bit-for-bit identical envelopes to federation signEnvelope and matches verifyEnvelope errors', async () => {
    const created = await createIdentity(passphrase);
    const seed = await unsealVerifiedSigningSeed(created.protectedIdentity, passphrase, created.identity.principal);
    const input = {
      type: 'classrup.vault.alpha_backup/v1',
      createdAt: new Date().toISOString(),
      seq: 1,
      prev: null,
      payload: { hello: 'world', count: 42 },
    };
    try {
      const fromVault = await signVaultEnvelope(created.identity.principal, seed, input);
      const fromFederation = await signEnvelope(created.identity, input);
      expect(fromVault).toEqual(fromFederation);

      // Cross-verify in both directions.
      expect(await verifyEnvelope(fromVault, { expectedType: input.type })).toEqual(fromVault);
      expect(await verifyVaultEnvelope(fromFederation, { expectedType: input.type })).toEqual(fromFederation);

      // Tampering and constraint failures match federation error messages and codes.
      await expect(verifyVaultEnvelope({ ...fromVault, payload: { hello: 'tampered', count: 42 } })).rejects.toThrow('CID mismatch');
      await expect(verifyVaultEnvelope({ ...fromVault, sig: 'A'.repeat(86) })).rejects.toThrow('Invalid signature');
      await expect(verifyVaultEnvelope(fromVault, { expectedType: 'classrup.vault.other/v1' })).rejects.toThrow('Wrong statement type');
      await expect(verifyVaultEnvelope(fromVault, { expectedAuthor: 'did:key:z6MkrJVnaZkeFzdQyMZu1cgjg7k1pZZ6pvBQ7XJPt4swbTQ2' })).rejects.toThrow('Unauthorized author');
      await expect(verifyVaultEnvelope(fromVault, { now: Date.parse(input.createdAt) - 10 * 60_000 })).rejects.toThrow('Statement outside validity window');
    } finally {
      seed.fill(0);
      created.identity.lock();
    }
  }, 30000);

  it('exports, verifies, restores, and reopens backups exceeding WebKit libgcrypt 64 KiB limit without calling WebCrypto Ed25519 on large messages', async () => {
    const indexedDB = new IDBFactory();
    const codecs = [backupCodec(blobNote)];
    const source = await openVault({ name: 'large-webkit-source', indexedDB, codecs });
    const session = await source.create(passphrase);

    // Populate > 90 KiB of records so the signed backup envelope exceeds WPEWebKit's ~64 KiB libgcrypt sexp crash boundary.
    const chunk = 'k'.repeat(4000);
    const saved = await session.storage.transaction(tx => {
      for (let i = 0; i < 25; i += 1) {
        const res = tx.records.put({
          tenant: session.principal,
          type: blobNote.type,
          id: `note-${String(i).padStart(2, '0')}`,
          data: { text: `${i}:${chunk}` },
          idx: ['large', null, null, null],
          expectedRevision: 0,
          now: Date.now(),
        });
        if (!res.ok) return res;
      }
      return ok(undefined);
    });
    expect(saved.ok).toBe(true);

    // Guard against regressions that re-introduce SubtleCrypto Ed25519 calls on >= 64 KiB payloads.
    const origSign = crypto.subtle.sign.bind(crypto.subtle);
    const origVerify = crypto.subtle.verify.bind(crypto.subtle);
    const signSpy = vi.spyOn(crypto.subtle, 'sign').mockImplementation(async (alg, key, data) => {
      const algName = typeof alg === 'string' ? alg : alg.name;
      const byteLength = data instanceof ArrayBuffer ? data.byteLength : data.byteLength;
      if (algName.toLowerCase() === 'ed25519' && byteLength >= 65_000) {
        throw new Error(`Unexpected large WebCrypto Ed25519 sign (${byteLength} bytes)`);
      }
      return origSign(alg, key, data);
    });
    const verifySpy = vi.spyOn(crypto.subtle, 'verify').mockImplementation(async (alg, key, sig, data) => {
      const algName = typeof alg === 'string' ? alg : alg.name;
      const byteLength = data instanceof ArrayBuffer ? data.byteLength : data.byteLength;
      if (algName.toLowerCase() === 'ed25519' && byteLength >= 65_000) {
        throw new Error(`Unexpected large WebCrypto Ed25519 verify (${byteLength} bytes)`);
      }
      return origVerify(alg, key, sig, data);
    });

    try {
      const backup = await session.exportBackup(passphrase);
      const plaintext = await unseal(backup, passphrase);
      try {
        expect(plaintext.byteLength).toBeGreaterThan(95_000);
      } finally {
        plaintext.fill(0);
      }

      const verified = await verifyBackupRecovery(backup, passphrase, {
        codecs,
        expectedPrincipal: session.principal,
      });
      expect(verified.principal).toBe(session.principal);
      expect(verified.recordCount).toBe(25);

      const originalPrincipal = session.principal;
      await session.lock();

      const dest = await openVault({ name: 'large-webkit-dest', indexedDB, codecs });
      const restored = await dest.restoreBackup(backup, passphrase);
      expect(restored.principal).toBe(originalPrincipal);
      await restored.lock();

      const reopened = await openVault({ name: 'large-webkit-dest', indexedDB, codecs });
      const unlocked = await reopened.unlock(passphrase);
      try {
        const rows = await unlocked.storage.read(tx => tx.records.query({
          tenant: unlocked.principal,
          type: blobNote.type,
          filters: [{ slot: 1, op: 'eq', value: 'large' }],
          orderSlot: 0,
          dir: 'asc',
          limit: 50,
        }));
        expect(rows).toHaveLength(25);
        expect(rows[24]?.data).toEqual({ text: `24:${chunk}` });
      } finally {
        await unlocked.lock();
      }
    } finally {
      signSpy.mockRestore();
      verifySpy.mockRestore();
    }
  }, 60000);

  it('rejects wrong passphrase and mismatches before signing', async () => {
    const vault = vaultFromStorage(createMemoryStorage(), [backupCodec(blobNote)]);
    const session = await vault.create(passphrase);
    try {
      await expect(session.exportBackup('wrong passphrase of valid length')).rejects.toThrow('Incorrect passphrase or damaged encrypted data');
    } finally {
      await session.lock();
    }
  }, 30000);
});
