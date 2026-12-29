import { describe, expect, it } from 'vitest';
import {
  allowAllAuthz,
  createBus,
  createDeterministicIds,
  createFakeClock,
  createMemoryStorage,
  createRegistry,
  collectingSink,
  ok,
} from '@classrup/kernel';
import {
  didFromPublicKey,
  ed25519GetPublicKey,
  ed25519Sign,
  encodeBase64url,
} from '@classrup/security';
import {
  activateReviewWindow,
  computeReputationSummary,
  openPendingReviewWindow,
  pairRefOf,
  reputationDefinitions,
  signReviewEnvelope,
  signReviewTicketEnvelope,
  type ReviewEnvelope,
  type ScoringReviewInput,
} from './index.ts';

function makeKey(seedByte: number) {
  const seed = new Uint8Array(32).fill(seedByte);
  const pub = ed25519GetPublicKey(seed);
  return {
    seed,
    pub,
    pubB64: encodeBase64url(pub),
    did: didFromPublicKey(pub),
    sign: (bytes: Uint8Array) => ed25519Sign(bytes, seed),
  };
}

describe('F07.S03.M01 local reputation scoring (rep-1) and all 8 review/reputation commands & queries', () => {
  it('dampens sybil islands, resists 500-review burial, keeps no-show weight 0, and computes deterministic Bayesian averages', () => {
    const nowMs = Date.parse('2026-11-04T10:00:00.000Z');
    const subject = makeKey(1).did;

    // 1. Sybil ring of 5 new DIDs posting 30 five-star reviews (6 each) inside a closed island
    const sybils = [2, 3, 4, 5, 6].map(b => makeKey(b).did);
    const islandReviews: ScoringReviewInput[] = [];
    const authorFirstSeen = new Map<string, number>();
    for (const s of sybils) authorFirstSeen.set(s, nowMs - 2 * 86_400_000); // 2 days old

    let idx = 0;
    for (const author of sybils) {
      for (let k = 0; k < 6; k++) {
        idx++;
        islandReviews.push({
          cid: `sha256-${String(idx).padStart(43, 'a')}`,
          contextType: 'deal',
          pairRef: pairRefOf(`sha256-${String(idx).padStart(43, 'b')}`, author, subject),
          authorDid: author,
          subjectDid: subject,
          outcome: 'completed',
          rating: 5,
          firstSeenAt: new Date(nowMs - (30 - idx) * 60_000).toISOString(),
          origin: 'received',
          provenance: { originRelay: 'https://relay1.example.org' },
        });
      }
    }

    const islandSummary = computeReputationSummary({
      subjectDid: subject,
      allVaultReviews: islandReviews,
      authorFirstSeenMs: authorFirstSeen,
      noShowClaims: [
        {
          meetupRefHash: 'ref-1',
          reportedByDid: sybils[0]!,
          reportStatementCid: `sha256-${'c'.repeat(43)}`,
          firstSeenAt: new Date(nowMs).toISOString(),
          contradicted: true,
          checkinStatementCid: `sha256-${'d'.repeat(43)}`,
        },
      ],
      nowMs,
    });
    expect(islandSummary.reviewCount).toBe(30);
    // Effective weight is well under 15% of raw (30 * 0.15 = 4.5)
    expect(islandSummary.effectiveWeight).toBeLessThan(30 * 0.15);
    expect(islandSummary.dampeningNotice).toBe('island');
    expect(islandSummary.noShowClaims).toBe(1);
    expect(islandSummary.contradictedNoShowClaims).toBe(1);

    // Determinism: recompute yields identical result
    const again = computeReputationSummary({
      subjectDid: subject,
      allVaultReviews: islandReviews,
      authorFirstSeenMs: authorFirstSeen,
      noShowClaims: [],
      nowMs,
    });
    // No-show claims leave bayesianAvg completely unchanged (weight 0 in rep-1)
    expect(again.bayesianAvg).toBe(islandSummary.bayesianAvg);

    // 2. Anti-burial test (T20): 40 genuine veteran 1-star reviews + 500 sybil 5-star reviews
    const burialReviews: ScoringReviewInput[] = [];
    const firstSeen2 = new Map<string, number>();
    const completed2 = new Map<string, number>();

    for (let g = 0; g < 40; g++) {
      const author = makeKey(10 + g).did;
      firstSeen2.set(author, nowMs - 120 * 86_400_000); // 120 days old -> wAge = 1.0
      completed2.set(author, 4); // wExp = 1.0
      burialReviews.push({
        cid: `sha256-g${String(g).padStart(42, '0')}`,
        contextType: 'deal',
        pairRef: pairRefOf(`ctx-g-${g}`, author, subject),
        authorDid: author,
        subjectDid: subject,
        outcome: 'completed',
        rating: 1,
        firstSeenAt: new Date(nowMs - 10 * 86_400_000).toISOString(),
        origin: 'received',
      });
    }
    const genuineOnly = computeReputationSummary({
      subjectDid: subject,
      allVaultReviews: burialReviews,
      authorFirstSeenMs: firstSeen2,
      authorCompletedCount: completed2,
      nowMs,
    });

    // Add 500 sybil 5-star reviews from 10 brand-new sybil authors (50 each)
    for (let s = 0; s < 10; s++) {
      const syb = makeKey(100 + s).did;
      firstSeen2.set(syb, nowMs - 1 * 86_400_000);
      for (let r = 0; r < 50; r++) {
        burialReviews.push({
          cid: `sha256-s${String(s).padStart(2, '0')}${String(r).padStart(40, '0')}`,
          contextType: 'deal',
          pairRef: pairRefOf(`ctx-s-${s}-${r}`, syb, subject),
          authorDid: syb,
          subjectDid: subject,
          outcome: 'completed',
          rating: 5,
          firstSeenAt: new Date(nowMs - r * 1_000).toISOString(),
          origin: 'received',
        });
      }
    }
    const buried = computeReputationSummary({
      subjectDid: subject,
      allVaultReviews: burialReviews,
      authorFirstSeenMs: firstSeen2,
      authorCompletedCount: completed2,
      nowMs,
    });
    // Every genuine review (weight 1.0 >= 0.5) stayed selected; at most 3 per sybil author -> 40 + 30 = 70 selected
    expect(buried.selectedReviewCount).toBe(70);
    expect(Math.abs(buried.bayesianAvg - genuineOnly.bayesianAvg)).toBeLessThan(0.3);
  });

  it('executes all 8 commands/queries with bilateral tickets, anti-self-rating, public privacy stripping, hide, and withdraw', async () => {
    const clock = createFakeClock(Date.parse('2026-11-04T10:00:00.000Z'));
    const ids = createDeterministicIds({ now: () => clock.now() });
    const storage = createMemoryStorage();
    const sink = collectingSink();

    const alice = makeKey(61);
    const aliceDev = makeKey(62);
    const bob = makeKey(63);
    const bobDev = makeKey(64);
    const carol = makeKey(65);
    const carolDev = makeKey(66);

    const defs = reputationDefinitions({
      localDid: () => alice.did,
      deviceSigner: () => ({ publicKey: aliceDev.pubB64, sign: aliceDev.sign }),
      keyStatus: {
        isActive: (did, pub) =>
          (did === alice.did && pub === aliceDev.pubB64) ||
          (did === bob.did && pub === bobDev.pubB64) ||
          (did === carol.did && pub === carolDev.pubB64),
        keyStatus: () => undefined,
      },
    });
    expect(defs.all).toHaveLength(8);

    const bus = createBus({
      registry: createRegistry().add(...defs.all),
      storage,
      clock,
      ids,
      authz: allowAllAuthz,
      eventSink: sink,
    });
    const ctxAlice = { actor: { kind: 'user' as const, id: alice.did, roles: [] }, tenantId: 'v1' };

    const contextId = ids.next();
    const contextCid = `sha256-${encodeBase64url(new Uint8Array(32).fill(7))}`;
    const completionCid = `sha256-${encodeBase64url(new Uint8Array(32).fill(8))}`;

    // Open and activate a deal window in storage
    await storage.transaction(tx => {
      const ws = {
        repo: <T, K extends string>(def: any) => ({
          get: (id: string) => tx.records.get<T>('v1', def.type, id),
          query: (q: any = {}) => {
            const filters = Object.entries(q.where ?? {}).map(([k, v]) => ({ slot: def.slots[k], op: 'eq' as const, value: v as string }));
            return ok({ items: tx.records.query<T>({ tenant: 'v1', type: def.type, filters, orderSlot: 0, dir: 'asc', limit: q.limit ?? 500 }) });
          },
          put: (id: string, data: T, opts: { expectedRevision: number }) => {
            const idx: [string | null, string | null, string | null, string | null] = [null, null, null, null];
            for (const name of Object.keys(def.slots)) idx[def.slots[name] - 1] = def.indexes[name](data) ?? null;
            return tx.records.put<T>({ tenant: 'v1', type: def.type, id, data, idx, expectedRevision: opts.expectedRevision, now: clock.now() });
          },
        }),
      } as any;
      openPendingReviewWindow(
        { tx: ws, clock, ids },
        {
          contextType: 'deal',
          contextId,
          contextCid,
          localDid: alice.did,
          parties: [
            { did: alice.did, role: 'buyer' },
            { did: bob.did, role: 'seller' },
          ],
        },
      );
      activateReviewWindow(
        { tx: ws, clock, ids },
        {
          contextType: 'deal',
          contextId,
          completionCid,
          outcome: 'completed',
          localDid: alice.did,
          parties: [
            { did: alice.did, role: 'buyer' },
            { did: bob.did, role: 'seller' },
          ],
        },
      );
      return ok(undefined);
    });

    // 1. Receive Bob's review ticket naming Alice as holder
    const pairRef = pairRefOf(contextCid, alice.did, bob.did);
    const bobTicket = await signReviewTicketEnvelope({
      authorDid: bob.did,
      signerKeyPublic: bobDev.pubB64,
      sign: bobDev.sign,
      createdAt: clock.iso(),
      seq: 1,
      prev: null,
      payload: {
        contextType: 'deal',
        pairRef,
        issuer: bob.did,
        holder: alice.did,
        phase: 'opening',
        claimedAt: clock.iso(),
      },
    });
    const recTicket = await bus.dispatch(
      ctxAlice,
      'identity.review_ticket.receive',
      { ticket: bobTicket, provenance: { receivedAt: clock.iso() } },
      { idempotencyKey: ids.next() },
    );
    expect(recTicket).toMatchObject({ ok: true, value: { value: { status: 'stored', phase: 'opening' } } });

    // 2. list_eligible shows Bob with publicAllowed: true
    const eligible = await bus.query(ctxAlice, 'identity.review.list_eligible', {});
    expect(eligible.ok).toBe(true);
    if (eligible.ok) {
      expect((eligible.value.value as { items: Array<{ subjectDid: string; publicAllowed: boolean }> }).items).toMatchObject([
        { subjectDid: bob.did, publicAllowed: true },
      ]);
    }

    // 3. Anti-self-rating rejected (V08)
    expect(
      await bus.dispatch(
        ctxAlice,
        'identity.review.post',
        { contextType: 'deal', contextId, subjectDid: alice.did, rating: 5, audience: 'public' },
        { idempotencyKey: ids.next() },
      ),
    ).toMatchObject({ ok: false, error: { code: 'VALIDATION_FAILED' } });

    // 4. Post public review about Bob — strips contextId & completionCid from statement (V09)
    const posted = await bus.dispatch(
      ctxAlice,
      'identity.review.post',
      {
        contextType: 'deal',
        contextId,
        subjectDid: bob.did,
        rating: 5,
        tags: ['on_time', 'as_described'],
        comment: 'Smooth handover.',
        audience: 'public',
      },
      { idempotencyKey: ids.next() },
    );
    expect(posted.ok).toBe(true);
    if (!posted.ok) throw new Error(posted.error.code);
    const postVal = posted.value.value as { reviewId: string; statement: ReviewEnvelope; pairRef: string };
    expect(postVal.pairRef).toBe(pairRef);
    expect(postVal.statement.payload.contextId).toBeUndefined();
    expect(postVal.statement.payload.completionCid).toBeUndefined();

    // Duplicate review for same pair rejected (V05)
    expect(
      await bus.dispatch(
        ctxAlice,
        'identity.review.post',
        { contextType: 'deal', contextId, subjectDid: bob.did, rating: 4, audience: 'public' },
        { idempotencyKey: ids.next() },
      ),
    ).toMatchObject({ ok: false, error: { code: 'IDENTITY_REVIEW_DUPLICATE' } });

    // 5. Receive Carol's valid review about Bob (with Bob's ticket for Carol)
    const carolPairRef = pairRefOf(`sha256-${'9'.repeat(43)}`, carol.did, bob.did);
    const bobTicketForCarol = await signReviewTicketEnvelope({
      authorDid: bob.did,
      signerKeyPublic: bobDev.pubB64,
      sign: bobDev.sign,
      createdAt: clock.iso(),
      seq: 2,
      prev: null,
      payload: {
        contextType: 'deal',
        pairRef: carolPairRef,
        issuer: bob.did,
        holder: carol.did,
        phase: 'opening',
        claimedAt: clock.iso(),
      },
    });
    const carolReview = await signReviewEnvelope({
      authorDid: carol.did,
      signerKeyPublic: carolDev.pubB64,
      sign: carolDev.sign,
      createdAt: clock.iso(),
      seq: 1,
      prev: null,
      payload: {
        contextType: 'deal',
        pairRef: carolPairRef,
        authorDid: carol.did,
        subjectDid: bob.did,
        authorRole: 'buyer',
        outcome: 'completed',
        disputeFlag: false,
        audience: 'public',
        rating: 4,
        proof: { ticket: bobTicketForCarol },
        claimedPostedAt: clock.iso(),
      },
    });
    const recRev = await bus.dispatch(
      ctxAlice,
      'identity.review.receive',
      { statement: carolReview, provenance: { originRelay: 'https://relay1.example.org', via: ['https://relay1.example.org'], receivedAt: clock.iso() } },
      { idempotencyKey: ids.next() },
    );
    expect(recRev).toMatchObject({ ok: true, value: { value: { status: 'posted' } } });

    // 6. reputation.get & review.list_for_subject
    const rep = await bus.query(ctxAlice, 'identity.reputation.get', { subjectDid: bob.did });
    expect(rep.ok).toBe(true);
    if (rep.ok) {
      expect(rep.value.value).toMatchObject({
        summary: { reviewCount: 2, positiveCount: 2 },
        note: 'based on reviews seen by this device',
      });
    }

    const listBob = await bus.query(ctxAlice, 'identity.review.list_for_subject', { subjectDid: bob.did });
    expect(listBob.ok).toBe(true);
    if (listBob.ok) {
      expect((listBob.value.value as { items: unknown[] }).items).toHaveLength(2);
    }

    // 7. hide & unhide review recomputes summary
    const hidden = await bus.dispatch(
      ctxAlice,
      'identity.review.hide',
      { reviewId: postVal.reviewId, hidden: true, expectedRevision: 1 },
      { idempotencyKey: ids.next() },
    );
    expect(hidden.ok).toBe(true);

    const repAfterHide = await bus.query(ctxAlice, 'identity.reputation.get', { subjectDid: bob.did });
    expect(repAfterHide).toMatchObject({ ok: true, value: { value: { summary: { reviewCount: 1 } } } });

    // 8. withdraw own review issues tombstone and recomputes summary
    const withdrawn = await bus.dispatch(
      ctxAlice,
      'identity.review.withdraw',
      { reviewId: postVal.reviewId, expectedRevision: 2 },
      { idempotencyKey: ids.next() },
    );
    expect(withdrawn.ok).toBe(true);
  });
});
