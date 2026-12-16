// W4-PORT: behaviour of the three production callers that verify signed envelopes (publication backup codec, retained backup
// codec, BlindMatch local candidates), exercised with REAL signed envelopes and a REAL tamper. The composition point
// (apps/pwa/src/protocol.ts) is wrapped, not replaced: by default every call reaches the real live verifier and is recorded.
// A rejecting or accepting stub then proves the callers have no verification of their own (an accept-all verifier would
// let the tamper through, so the tamper tests below would fail). Synthetic data only.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createDeterministicIds, createFakeClock, createMemoryStorage, unwrap, type Storage } from '../../packages/kernel/src/index.ts';
import { didFromPublicKey, ed25519GetPublicKey, ed25519Sign, type StatementSigner } from '../../packages/security/src/index.ts';
import { signEnvelope } from '../../packages/federation/src/index.ts';
import { retainedListingId, retainedListingRepo, type PublicListingProjection, type RetainedListing } from '../../packages/discovery/src/index.ts';
import { publicationBackupCodec } from '../../apps/pwa/src/publication-backup.ts';
import { retainedBackupCodec } from '../../apps/pwa/src/retained-backup.ts';
import { createLocalCandidateLoader } from '../../apps/pwa/src/blindmatch-candidates.ts';

interface Call { readonly input: unknown; readonly options: unknown; error?: unknown }
const hooks = vi.hoisted(() => ({ verify: null as null | ((input: unknown, options?: unknown) => Promise<unknown>), calls: [] as Call[] }));
vi.mock('../../apps/pwa/src/protocol.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../apps/pwa/src/protocol.ts')>();
  const verifyEnvelope = async (input: unknown, options?: unknown) => {
    const call: Call = { input, options };
    hooks.calls.push(call);
    try { return await (hooks.verify ?? (original.appProtocol.verifyEnvelope as (i: unknown, o?: unknown) => Promise<unknown>))(input, options); }
    catch (error) { call.error = error; throw error; }
  };
  return { ...original, appProtocol: Object.freeze({ ...original.appProtocol, verifyEnvelope }) };
});
beforeEach(() => { hooks.verify = null; hooks.calls.length = 0; });

const secretKey = Uint8Array.from({ length: 32 }, (_, i) => i + 7);
const principal = didFromPublicKey(ed25519GetPublicKey(secretKey));
const signer: StatementSigner = { principal, sign: async (b) => ed25519Sign(b, secretKey), lock() {} };
const reader = 'did:key:synthetic-local-reader';
const clock = createFakeClock('2026-11-27T12:00:00.000Z');
const ids = createDeterministicIds({ seed: 160, now: () => clock.now() });
const listingId = ids.next();
const projection: PublicListingProjection = {
  ownerId: principal, listingId, revision: 1, kind: 'giveaway', title: 'Winter bicycle', description: 'A good winter bicycle for sharing.',
  categoryId: ids.next(), condition: 'good', tags: ['bicycle'], locale: 'en', regionCell: 'c2b2', barterOptIn: true,
  availability: 'available', expiresAt: new Date(clock.now() + 86_400_000).toISOString(),
};
const signed = () => signEnvelope(signer, { type: 'classrup.bazaar.listing/v1', payload: projection, createdAt: clock.iso(), seq: 1, prev: null });
/** Flip one byte of the signed payload, leave cid and signature alone. */
const tamper = <T extends object>(envelope: T): T => {
  const copy = structuredClone(envelope) as T & { payload: { title: string } };
  copy.payload.title = `X${copy.payload.title.slice(1)}`;
  return copy;
};
const retainedRecord = (envelope: { cid: string }): RetainedListing => ({
  ownerId: principal, listingId, remoteRevision: 1, cid: envelope.cid, envelopes: [envelope], projection,
  observedAt: clock.iso(), conflicted: false, evidenceCids: [envelope.cid],
});

async function storageWith(data: RetainedListing): Promise<Storage> {
  const storage = createMemoryStorage();
  unwrap(await storage.transaction((tx) => tx.records.put({ tenant: reader, type: retainedListingRepo.type,
    id: retainedListingId(data.ownerId, data.listingId), data, idx: [data.ownerId, null, null, null], expectedRevision: 0, now: clock.now() })));
  return storage;
}
const loaderFor = (storage: Storage) => {
  const controller = new AbortController();
  const load = createLocalCandidateLoader({ storage, principal: reader, clock, isCurrent: () => true });
  return () => load({ signal: controller.signal, limit: 128 });
};

describe('publicationBackupCodec.validate', () => {
  it('accepts a genuinely signed record, verifying exactly the stored envelope', async () => {
    const envelope = await signed();
    await expect(publicationBackupCodec.validate!({ envelope, listingId })).resolves.toBeUndefined();
    expect(hooks.calls.map((c) => c.input)).toEqual([envelope]);
  });
  it('rejects a payload byte flipped after signing with CID mismatch', async () => {
    const envelope = await signed();
    await expect(publicationBackupCodec.validate!({ envelope: tamper(envelope), listingId })).rejects.toThrow('CID mismatch');
  });
  it('rejects a flipped signature', async () => {
    const envelope = await signed();
    await expect(publicationBackupCodec.validate!({ envelope: { ...envelope, sig: (envelope.sig[0] === 'A' ? 'B' : 'A') + envelope.sig.slice(1) }, listingId })).rejects.toThrow('Invalid signature');
  });
});

describe('retainedBackupCodec.validate', () => {
  it('accepts genuinely signed retained evidence', async () => {
    const envelope = await signed();
    await expect(retainedBackupCodec.validate!(retainedRecord(envelope))).resolves.toBeUndefined();
    expect(hooks.calls.map((c) => c.input)).toEqual([envelope]);
  });
  it('rejects a payload byte flipped after signing with CID mismatch', async () => {
    const envelope = await signed();
    await expect(retainedBackupCodec.validate!(retainedRecord(tamper(envelope)))).rejects.toThrow('CID mismatch');
  });
});

describe('BlindMatch local candidate loader', () => {
  it('returns genuinely signed candidates and verifies each with the loader clock as `now`', async () => {
    const envelope = await signed();
    const data = retainedRecord(envelope);
    const candidates = await loaderFor(await storageWith(data))();
    expect(candidates).toEqual([data]);
    expect(hooks.calls.length).toBeGreaterThan(0);
    for (const call of hooks.calls) expect(call.options).toEqual({ now: clock.now() });
  });
  it('conceals the cause but really rejects a tampered payload (the verifier said CID mismatch)', async () => {
    const envelope = await signed();
    const data = retainedRecord(tamper(envelope));
    await expect(loaderFor(await storageWith(data))()).rejects.toThrow('Local candidates unavailable');
    expect((hooks.calls[0]?.error as Error | undefined)?.message).toBe('CID mismatch');
  });
  it('rejects evidence dated beyond the clock skew window', async () => {
    const future = await signEnvelope(signer, { type: 'classrup.bazaar.listing/v1', payload: projection, createdAt: new Date(clock.now() + 6 * 60_000).toISOString(), seq: 1, prev: null });
    await expect(loaderFor(await storageWith(retainedRecord(future)))()).rejects.toThrow('Local candidates unavailable');
    expect((hooks.calls[0]?.error as Error | undefined)?.message).toBe('Statement outside validity window');
  });
});

describe('the callers have no verification of their own: they follow the composition point', () => {
  it('a rejecting verifier rejects genuine records in all three callers', async () => {
    const envelope = await signed();
    hooks.verify = async () => { throw new Error('stub-reject'); };
    await expect(publicationBackupCodec.validate!({ envelope, listingId })).rejects.toThrow('stub-reject');
    await expect(retainedBackupCodec.validate!(retainedRecord(envelope))).rejects.toThrow('stub-reject');
    await expect(loaderFor(await storageWith(retainedRecord(envelope)))()).rejects.toThrow('Local candidates unavailable');
    expect(hooks.calls.every((c) => (c.error as Error).message === 'stub-reject')).toBe(true);
  });
  it('an accepting verifier would let the tamper through (so the tamper tests above depend on real verification)', async () => {
    const forged = tamper(await signed());
    hooks.verify = async (input) => input;
    await expect(publicationBackupCodec.validate!({ envelope: forged, listingId })).resolves.toBeUndefined();
  });
});
