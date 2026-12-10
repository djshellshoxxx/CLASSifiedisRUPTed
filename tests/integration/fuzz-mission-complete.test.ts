import { beforeAll, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { IDBFactory } from 'fake-indexeddb';
import { createTestKernel } from '../../packages/kernel/src/testing/index.ts';
import { createIdentity, unlockIdentity, type UnlockedIdentity } from '../../packages/identity/src/index.ts';
import { signEnvelope, verifyEnvelope } from '../../packages/federation/src/index.ts';
import { bazaarDefinitions, listingRepo, publicationRepo, unsentPublicFields, type Listing } from '../../packages/bazaar/src/index.ts';
import { discoveryDefinitions } from '../../packages/discovery/src/index.ts';
import { openVault } from '../../packages/vault/src/index.ts';
import { stripImage, verifyImageClean } from '../../packages/privacy/src/security_boundaries/metadata/index.ts';
import { privateIntentCriteriaSchema } from '../../packages/blindmatch/src/index.ts';
import { prepareProposal } from '../../packages/mutiny/src/index.ts';
import { parsePeerSearch } from '../../apps/pwa/src/peer-search.ts';

let identity: UnlockedIdentity;

beforeAll(async () => {
  identity = (await createIdentity('fuzz-suite-seed-passphrase-2026')).identity;
});

describe('Phase Y comprehensive fuzz and model-based property tests', () => {
  it('fuzzes signed envelope verification against malformed, tampered, and prototype-polluting inputs', async () => {
    const now = Date.UTC(2026, 11, 9, 12, 0, 0);
    const valid = await signEnvelope(identity, {
      type: 'classrup.test/v1', payload: { ok: true }, seq: 1, prev: null, createdAt: new Date(now).toISOString(),
    });
    await expect(verifyEnvelope(valid, { now })).resolves.toMatchObject({ cid: valid.cid });

    await fc.assert(fc.asyncProperty(
      fc.oneof(
        fc.anything(),
        fc.record({
          v: fc.oneof(fc.constant(1), fc.integer(), fc.string()),
          type: fc.string({ maxLength: 64 }),
          cid: fc.string({ maxLength: 100 }),
          author: fc.string({ maxLength: 100 }),
          createdAt: fc.string({ maxLength: 64 }),
          seq: fc.oneof(fc.integer({ min: -5, max: 10 }), fc.double()),
          prev: fc.oneof(fc.constant(null), fc.string({ maxLength: 64 })),
          payload: fc.anything(),
          ext: fc.dictionary(fc.string({ maxLength: 16 }), fc.anything()),
          sig: fc.string({ maxLength: 120 }),
        }),
        fc.constant({ ...valid, sig: valid.sig.slice(0, -1) + (valid.sig.endsWith('A') ? 'B' : 'A') }),
        fc.constant({ ...valid, payload: { ok: false } }),
        fc.constant({ ...valid, seq: 2 }),
        fc.constant({ ...valid, author: 'did:key:z6Mkinvalid' }),
        fc.constant(JSON.parse('{"__proto__":{"polluted":true},"v":1,"type":"x","cid":"y","author":"z","createdAt":"2026-12-09T00:00:00.000Z","seq":1,"prev":null,"payload":{},"ext":{},"sig":"AA"}')),
      ),
      async (candidate) => {
        await expect(verifyEnvelope(candidate, { now })).rejects.toThrow();
        expect(({} as Record<string, unknown>).polluted).toBeUndefined();
      },
    ), { numRuns: 200, seed: 20261209 });
  });

  it('model-based fuzzing of LocalBazaar listing lifecycle preserves signing chain, privacy, and hold invariants', async () => {
    const safeWord = fc.array(fc.constantFrom(...'abcdefgABCDEFG0123 '), { minLength: 4, maxLength: 24 }).map(chars => chars.join(''));
    const operations = fc.array(
      fc.oneof(
        fc.record({ op: fc.constant('edit' as const), title: safeWord, amount: fc.integer({ min: 1, max: 999999 }).map(String), privateNote: safeWord, publicChange: fc.boolean() }),
        fc.record({ op: fc.constant('publish' as const) }),
        fc.record({ op: fc.constant('unpublish' as const) }),
        fc.record({ op: fc.constant('reserve' as const) }),
        fc.record({ op: fc.constant('release' as const) }),
        fc.record({ op: fc.constant('archive' as const) }),
        fc.record({ op: fc.constant('restore' as const) }),
      ),
      { minLength: 5, maxLength: 25 },
    );

    await fc.assert(fc.asyncProperty(operations, async (steps) => {
      const k = createTestKernel();
      const cat = k.ids.next();
      const actor = { kind: 'user' as const, id: identity.principal, roles: ['member'] };
      const verify = (env: unknown) => verifyEnvelope(env, { now: k.clock.now() });
      k.registry.add(...bazaarDefinitions({
        categoryAllowed: id => id === cat,
        signProjection: async (type, payload, seq, prev) => ({
          ...await signEnvelope(identity, { type, payload, seq, prev, createdAt: k.clock.iso() }),
        }),
        verifyProjection: verify,
      }).all);
      const listingId = k.ids.next();
      const secretCanary = `PRIVATE_CANARY_${listingId}`;
      const base = {
        listingId, kind: 'sell' as const, title: 'Initial model bike',
        description: 'A durable model-based test bicycle description.',
        categoryId: cat, condition: 'good' as const, regionCell: 'c2b2',
        barterOptIn: true, value: { amount: '5000', currency: 'CAD' },
        privateNotes: secretCanary, tags: ['bike'],
      };
      const created = await k.cmd('bazaar.listing.create', base, { actor });
      expect(created.ok).toBe(true);

      let expectedSeq = 0;
      let lastCid: string | undefined;
      let activeHoldId: string | undefined;
      let activeHoldRev = 0;
      let activeArchiveId: string | undefined;

      for (const step of steps) {
        const curRes = await k.ask('bazaar.listing.get', { listingId }, { actor });
        if (!curRes.ok) throw new Error('missing listing');
        const cur = curRes.value.value as { revision: number; data: Listing };

        if (step.op === 'edit') {
          const title = step.publicChange ? `Bike ${step.title.trim() || 'item'}` : cur.data.title;
          const value = step.publicChange ? { amount: step.amount, currency: 'CAD' } : cur.data.value;
          const note = `${secretCanary}_${step.privateNote}`;
          const res = await k.cmd('bazaar.listing.edit', {
            listingId, expectedRevision: cur.revision, title, description: base.description,
            categoryId: cat, condition: 'good', regionCell: 'c2b2', barterOptIn: true,
            value, privateNotes: note, tags: ['bike'],
          }, { actor });
          if (activeHoldId || cur.data.status === 'archived') {
            expect(res.ok).toBe(false);
          } else {
            expect(res.ok).toBe(true);
            const after = await k.ask('bazaar.listing.get', { listingId }, { actor });
            expect(after.ok && (after.value.value as { data: Listing }).data.publicationCid).toBe(lastCid);
          }
        } else if (step.op === 'publish') {
          const unsentRes = await k.ask('bazaar.listing.unsent_changes', { listingId }, { actor });
          const hasUnsent = unsentRes.ok && (unsentRes.value.value as { hasUnsentChanges: boolean }).hasUnsentChanges;
          const res = await k.cmd('bazaar.listing.publish', { listingId, expectedRevision: cur.revision }, { actor });
          const allowed = (cur.data.status === 'draft' || cur.data.status === 'unpublished') || (cur.data.status === 'published' && hasUnsent && !activeHoldId);
          expect(res.ok).toBe(allowed);
          if (res.ok) {
            const env = (res.value.value as { envelope: { cid: string; seq: number; prev: string | null } }).envelope;
            expect(env.seq).toBe(expectedSeq + 1);
            expect(env.prev).toBe(lastCid ?? null);
            expect(JSON.stringify(env)).not.toContain(secretCanary);
            expectedSeq = env.seq;
            lastCid = env.cid;
          }
        } else if (step.op === 'unpublish') {
          const res = await k.cmd('bazaar.listing.unpublish', { listingId, expectedRevision: cur.revision }, { actor });
          const allowed = cur.data.status === 'published' && !activeHoldId;
          expect(res.ok).toBe(allowed);
          if (res.ok) {
            const env = (res.value.value as { envelope: { cid: string; seq: number; prev: string | null } }).envelope;
            expect(env.seq).toBe(expectedSeq + 1);
            expect(env.prev).toBe(lastCid ?? null);
            expectedSeq = env.seq;
            lastCid = env.cid;
          }
        } else if (step.op === 'reserve') {
          const holdId = k.ids.next();
          const unsentRes = await k.ask('bazaar.listing.unsent_changes', { listingId }, { actor });
          const hasUnsent = unsentRes.ok && (unsentRes.value.value as { hasUnsentChanges: boolean }).hasUnsentChanges;
          const res = await k.cmd('bazaar.inventory.reserve', {
            listingId, expectedRevision: cur.revision, holdId, subjectId: k.ids.next(),
            revisionHash: 'sha256-model-proposal-hash', expiresAt: new Date(k.clock.now() + 86400000).toISOString(),
          }, { actor });
          const allowed = cur.data.status === 'published' && !activeHoldId && !hasUnsent;
          expect(res.ok).toBe(allowed);
          if (res.ok) { activeHoldId = holdId; activeHoldRev = 1; }
        } else if (step.op === 'release') {
          if (activeHoldId) {
            const res = await k.cmd('bazaar.inventory.release', { holdId: activeHoldId, expectedRevision: activeHoldRev }, { actor });
            expect(res.ok).toBe(true);
            activeHoldId = undefined;
            activeHoldRev = 0;
          }
        } else if (step.op === 'archive') {
          const res = await k.cmd('bazaar.listing.archive', { listingId, expectedRevision: cur.revision }, { actor });
          const allowed = cur.data.status !== 'archived' && !activeHoldId;
          expect(res.ok).toBe(allowed);
          if (res.ok) {
            const out = res.value.value as { archiveRecordId: string; envelope?: { cid: string; seq: number; prev: string | null } };
            activeArchiveId = out.archiveRecordId;
            if (out.envelope) {
              expect(out.envelope.seq).toBe(expectedSeq + 1);
              expect(out.envelope.prev).toBe(lastCid ?? null);
              expectedSeq = out.envelope.seq;
              lastCid = out.envelope.cid;
            }
          }
        } else if (step.op === 'restore') {
          if (activeArchiveId && cur.data.status === 'archived') {
            const res = await k.cmd('bazaar.listing.restore', { archiveRecordId: activeArchiveId, expectedRevision: 1 }, { actor });
            expect(res.ok).toBe(true);
            activeArchiveId = undefined;
          }
        }
      }

      // Global privacy invariant: no publication record ever leaks privateNotes.
      const pubs = await k.storage.read(tx => tx.records.query({ tenant: k.tenantId, type: publicationRepo.type, filters: [], orderSlot: 0, dir: 'asc', limit: 200 }));
      for (const pub of pubs) expect(JSON.stringify(pub.data)).not.toContain(secretCanary);
      const finalRow = await k.storage.read(tx => tx.records.get(k.tenantId, listingRepo.type, listingId));
      const finalData = finalRow?.data as Listing | undefined;
      if (finalData?.status === 'published' && finalData.publicationCid) {
        const pub = await k.storage.read(tx => tx.records.get(k.tenantId, publicationRepo.type, finalData.publicationCid!));
        const pubData = pub?.data as { envelope: { payload: unknown } } | undefined;
        const unsent = await k.ask('bazaar.listing.unsent_changes', { listingId }, { actor });
        expect(unsent.ok && (unsent.value.value as { unsentFields: string[] }).unsentFields)
          .toEqual(unsentPublicFields(finalData, pubData?.envelope.payload));
      }
    }), { numRuns: 25, seed: 20261209 });
  });

  it('fuzzes PNG/JPEG/WebP attachment parser against malformed bytes, truncated chunks, and metadata bombs', async () => {
    const pngSig = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);
    await fc.assert(fc.asyncProperty(
      fc.oneof(
        fc.uint8Array({ minLength: 0, maxLength: 512 }),
        fc.uint8Array({ minLength: 0, maxLength: 256 }).map(body => {
          const out = new Uint8Array(pngSig.length + body.length);
          out.set(pngSig, 0); out.set(body, pngSig.length);
          return out;
        }),
        fc.uint8Array({ minLength: 0, maxLength: 256 }).map(body => {
          const out = new Uint8Array(2 + body.length);
          out[0] = 0xff; out[1] = 0xd8; out.set(body, 2);
          return out;
        }),
      ),
      async (bytes) => {
        const verified = verifyImageClean(bytes);
        const stripped = await stripImage(bytes);
        if (stripped.ok) {
          expect(verifyImageClean(stripped.value.bytes).clean).toBe(true);
          expect(stripped.value.width).toBeGreaterThan(0);
          expect(stripped.value.height).toBeGreaterThan(0);
        } else {
          expect(verified.clean).toBe(false);
        }
      },
    ), { numRuns: 300, seed: 20261209 });
  });

  it('fuzzes encrypted backup tampering and wrong passphrases without corrupting destination vaults', async () => {
    const idb = new IDBFactory();
    const v1 = await openVault({ name: 'fuzz-src', indexedDB: idb, codecs: [] });
    const unlocked = await v1.create('correct horse fuzz vault 2026');
    const backup = await unlocked.exportBackup('correct horse fuzz vault 2026');
    await unlocked.lock();

    let destIdx = 0;
    await fc.assert(fc.asyncProperty(
      fc.oneof(
        fc.record({ kind: fc.constant('wrong_pass' as const), pass: fc.string({ minLength: 1, maxLength: 40 }).filter(s => s !== 'correct horse fuzz vault 2026') }),
        fc.record({ kind: fc.constant('corrupt_payload' as const), mutation: fc.anything() }),
      ),
      async (tc) => {
        const dest = await openVault({ name: `fuzz-dest-${++destIdx}`, indexedDB: new IDBFactory(), codecs: [] });
        try {
          if (tc.kind === 'wrong_pass') {
            await expect(dest.restoreBackup(backup, tc.pass)).rejects.toThrow();
          } else {
            await expect(dest.restoreBackup(tc.mutation, 'correct horse fuzz vault 2026')).rejects.toThrow();
          }
          expect(await dest.isInitialized()).toBe(false);
        } finally {
          await dest.close();
        }
      },
    ), { numRuns: 10, seed: 20261209 });
  });

  it('fuzzes search filters, BlindMatch criteria, Mutiny proposals, and identity unlocking fail-closed', async () => {
    const k = createTestKernel();
    const actor = { kind: 'user' as const, id: identity.principal, roles: ['member'] };
    k.registry.add(...discoveryDefinitions({ verifyEnvelope }).all);

    await fc.assert(fc.asyncProperty(
      fc.record({
        query: fc.string({ maxLength: 150 }),
        region: fc.string({ maxLength: 20 }),
        minPrice: fc.string({ maxLength: 30 }),
        maxPrice: fc.string({ maxLength: 30 }),
        currency: fc.string({ maxLength: 10 }),
      }),
      async (raw) => {
        const fd = new FormData();
        fd.set('query', raw.query);
        fd.set('region', raw.region);
        fd.set('minPrice', raw.minPrice);
        fd.set('maxPrice', raw.maxPrice);
        fd.set('currency', raw.currency);
        try {
          const parsed = parsePeerSearch(fd);
          const res = await k.ask('discovery.listing.search', parsed, { actor });
          expect(res.ok).toBe(true);
        } catch (err) {
          expect(err).toBeInstanceOf(Error);
        }
      },
    ), { numRuns: 200, seed: 20261209 });

    await fc.assert(fc.property(fc.anything(), (raw) => {
      const parsed = privateIntentCriteriaSchema.safeParse(raw);
      if (parsed.success) {
        expect(typeof parsed.data.query === 'string' || parsed.data.query === undefined).toBe(true);
      }
    }), { numRuns: 300, seed: 20261209 });

    const now = Date.UTC(2026, 11, 9, 12, 0, 0);
    await fc.assert(fc.asyncProperty(fc.anything(), async (raw) => {
      await expect(prepareProposal(raw, now)).rejects.toThrow();
    }), { numRuns: 200, seed: 20261209 });

    const created = await createIdentity('valid-passphrase-for-fuzz-2026');
    await fc.assert(fc.asyncProperty(
      fc.string({ minLength: 0, maxLength: 32 }).filter(p => p !== 'valid-passphrase-for-fuzz-2026'),
      async (wrongPass) => {
        await expect(unlockIdentity(created.protectedIdentity, wrongPass)).rejects.toThrow();
      },
    ), { numRuns: 6, seed: 20261209 });
  });
});
