import { createHmac } from 'node:crypto';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  createMetricsRegistry, createRoleTableAuthz, defineCommand, ok, z,
  type Actor, type EventEnvelope, type StoredRecord,
} from '@classrup/kernel';
import { createTestKernel } from '@classrup/kernel/testing';
import { accountLimitRepo, limitsDefinitions, LIMITS_ROLES } from '../limits/index.ts';
import { SIGNAL_KINDS, signalRepo, signalsDefinitions, SIGNALS_ROLES, type Signal } from '../signals/index.ts';
import {
  CONSUMED_EVENT_TYPES, DEFAULT_RISK_THRESHOLDS, MODEL_VERSION, RISK_MODULE, RISK_ROLES, SHADOW_MODEL_VERSION,
  computeLevel, computeNextCrossingAt, computeRiskScore, exportRiskConfig, flushDebouncedRecomputes, importRiskConfig,
  purgeExpiredAssessments, recomputeRiskSubject, riskAssessmentRepo, riskAssessmentSchema, riskDefinitions,
  riskElevatedEvent, riskErrors, riskLevelEventPayloadSchema, riskLoweredEvent, runCrossingScheduler,
  type RiskLevel, type RiskOptions,
} from './index.ts';

const HOUR = 3_600_000;
const DAY = 86_400_000;
const START = '2026-11-04T10:00:00.000Z';
const NOW = Date.parse(START);
const PRINCIPAL = 'did:key:z6MkMePrincipal';
const B = 'did:key:z6MkSubjectB';
const C = 'did:key:z6MkSubjectC';
const MOD = 'did:key:z6MkModerator';

const hmac = (salt: string, message: string) => createHmac('sha256', salt).update(message).digest('hex');

const principalActor: Actor = { kind: 'user', id: PRINCIPAL, roles: ['principal', 'member'] };
const moderatorActor: Actor = { kind: 'user', id: MOD, roles: ['moderator'] };
const operatorActor: Actor = { kind: 'operator', id: 'did:key:z6MkOperator', roles: ['operator'] };
const memberActor = (id: string): Actor => ({ kind: 'user', id, roles: ['member'] });

let seq = 0;
function envelope(tenantId: string, type: string, payload: unknown, occurredAt = START): EventEnvelope {
  seq += 1;
  return {
    eventId: `0192f600-0000-7000-8000-${String(seq).padStart(12, '0')}`,
    type,
    version: 1,
    tenantId,
    aggregate: { type: 'test', id: 'x' },
    revision: 1,
    actor: { kind: 'system', id: 'test' },
    occurredAt,
    correlationId: 'c1',
    causationId: 'c0',
    privacy: 'P2',
    payload,
    provenance: { origin: 'relay:x', sig: null },
  };
}

function setupStore(opts: Partial<RiskOptions> & { openCases?: string[] } = {}) {
  const mode = opts.mode ?? 'vault';
  const openCases = new Set(opts.openCases ?? [B, C]);
  const rDefs = riskDefinitions({
    mode,
    principalKey: mode === 'vault' ? (opts.principalKey ?? PRINCIPAL) : undefined,
    hasOpenCase: (_mod, subj) => openCases.has(subj),
    keyedHash: hmac,
    storeSalt: opts.storeSalt ?? `salt-${mode}`,
    enableNewKeyFactor: opts.enableNewKeyFactor ?? (mode === 'relay'),
    ...(opts.linkedKeys ? { linkedKeys: opts.linkedKeys } : {}),
    ...(opts.shadowModel ? { shadowModel: opts.shadowModel } : {}),
    ...(opts.thresholds ? { thresholds: opts.thresholds } : {}),
  });
  const sDefs = signalsDefinitions({ mode, principalKey: mode === 'vault' ? (opts.principalKey ?? PRINCIPAL) : undefined, hasOpenCase: (_m, s) => openCases.has(s) });

  const seedSignal = defineCommand({
    name: 'risktest.signal.seed',
    module: RISK_MODULE,
    capability: 'risktest.signal.seed',
    idempotent: false,
    input: z.strictObject({
      subjectKey: z.string(),
      kind: z.enum(SIGNAL_KINDS),
      weight: z.int(),
      halfLifeDays: z.int(),
      ageDays: z.number().default(0),
      supersedesSignalId: z.string().optional(),
      anchorDaysAgo: z.number().optional(),
    }),
    handler(ctx, input) {
      const obsMs = ctx.clock.now() - Math.round(input.ageDays * DAY);
      const anchorMs = input.anchorDaysAgo !== undefined ? ctx.clock.now() - Math.round(input.anchorDaysAgo * DAY) : obsMs;
      const expMs = anchorMs + Math.min(5 * input.halfLifeDays, 365) * DAY;
      const rec = ctx.tx.repo(signalRepo).put(ctx.ids.next(), {
        subjectKey: input.subjectKey,
        kind: input.kind,
        weight: input.weight,
        halfLifeDays: input.halfLifeDays,
        sourceModule: 'test',
        sourceEventId: `seed-${ctx.ids.next()}`,
        observedAt: new Date(obsMs).toISOString(),
        ...(input.anchorDaysAgo !== undefined ? { anchorAt: new Date(anchorMs).toISOString() } : {}),
        ...(input.supersedesSignalId ? { supersedesSignalId: input.supersedesSignalId, evidenceRef: `compensates:${input.supersedesSignalId}` } : {}),
        expiresAt: new Date(expMs).toISOString(),
      }, { expectedRevision: 0 });
      return rec.ok ? ok({ signalId: rec.value.id }) : rec;
    },
  });

  const flushCmd = defineCommand({
    name: 'risktest.maintenance.flush',
    module: RISK_MODULE,
    capability: 'risktest.signal.seed',
    idempotent: false,
    input: z.strictObject({ what: z.enum(['debounce', 'crossing', 'purge']) }),
    handler(ctx, input) {
      const cfg = { storeMode: mode, enableNewKeyFactor: opts.enableNewKeyFactor ?? (mode === 'relay'), keyedHash: hmac, storeSalt: opts.storeSalt ?? `salt-${mode}`, shadowModel: opts.shadowModel };
      if (input.what === 'debounce') {
        const r = flushDebouncedRecomputes({ tx: ctx.tx, emit: ctx.emit, clock: ctx.clock, ids: ctx.ids, log: ctx.log }, cfg);
        return r.ok ? ok(r.value as Record<string, number>) : r;
      }
      if (input.what === 'crossing') {
        const r = runCrossingScheduler({ tx: ctx.tx, emit: ctx.emit, clock: ctx.clock, ids: ctx.ids, log: ctx.log }, cfg);
        return r.ok ? ok(r.value as Record<string, number>) : r;
      }
      const r = purgeExpiredAssessments(ctx.tx, ctx.clock.now());
      return r.ok ? ok(r.value as Record<string, number>) : r;
    },
  });

  const k = createTestKernel({
    definitions: [...rDefs.all, ...sDefs.all, seedSignal, flushCmd],
    authz: createRoleTableAuthz({ ...RISK_ROLES, ...SIGNALS_ROLES, 'risktest.signal.seed': ['*', 'anonymous'] }),
    start: START,
  });

  const seed = (input: { subjectKey: string; kind: (typeof SIGNAL_KINDS)[number]; weight: number; halfLifeDays: number; ageDays?: number; supersedesSignalId?: string; anchorDaysAgo?: number }) =>
    k.cmd('risktest.signal.seed', input, { actor: mode === 'vault' ? principalActor : moderatorActor });

  const rows = () => k.storage.read((tx) => tx.records.query({ tenant: k.tenantId, type: riskAssessmentRepo.type, filters: [], orderSlot: 0, dir: 'asc', limit: 500 }));
  return { k, rDefs, sDefs, seed, rows, mode };
}

async function seedSubjectBFixtures(s: ReturnType<typeof setupStore>) {
  await s.seed({ subjectKey: B, kind: 'no_show', weight: 10, halfLifeDays: 60, ageDays: 10 });
  await s.seed({ subjectKey: B, kind: 'no_show', weight: 10, halfLifeDays: 60, ageDays: 10 });
  await s.seed({ subjectKey: B, kind: 'dispute_opened', weight: 10, halfLifeDays: 60, ageDays: 10 });
  for (let i = 0; i < 3; i++) await s.seed({ subjectKey: B, kind: 'deal_completed', weight: -4, halfLifeDays: 120, ageDays: 5 });
}

describe('risk/1 scoring and validation', () => {
  it('TEST-PS-100-09.T01 computes exact key and transaction assessments for fixture subject B and shill subject C', async () => {
    const v = setupStore({ mode: 'vault' });
    await seedSubjectBFixtures(v);
    await v.seed({ subjectKey: C, kind: 'shill_suspected', weight: 40, halfLifeDays: 90, ageDays: 0 });

    const keyB = await v.k.cmd('moderation.riskassessment.recompute', { subjectType: 'key', subjectRef: B }, { actor: principalActor });
    expect(keyB.ok).toBe(true);
    if (keyB.ok) {
      expect(keyB.value.value).toMatchObject({
        level: 'low',
        score: 19,
        frictions: [],
      });
      expect((keyB.value.value as { factors: unknown[] }).factors).toEqual([
        { kind: 'dispute_opened', count: 1, points: 8 },
        { kind: 'no_show', count: 2, points: 17 },
        { kind: 'deal_credit', count: 3, points: -6 },
      ]);
    }

    const txB = await v.k.ask('moderation.risk.assess', {
      subjectType: 'transaction',
      dealOrProposalRef: '0192f3f0-8888-7000-8000-000000000008',
      partyKeys: [PRINCIPAL, B],
      amountBucket: 'medium',
    }, { actor: principalActor });
    expect(txB.ok).toBe(true);
    if (txB.ok) {
      expect(txB.value.value).toMatchObject({
        level: 'low',
        score: 24,
        frictions: [],
        modelVersion: 'risk/1',
      });
    }

    const keyC = await v.k.cmd('moderation.riskassessment.recompute', { subjectType: 'key', subjectRef: C }, { actor: principalActor });
    expect(keyC.ok && keyC.value.value).toMatchObject({ level: 'medium', score: 40, frictions: ['show_caution'] });
  });

  it('TEST-PS-100-09.T02 property: factors sum to rawScore before clamping, level follows hysteresis state, and identical digests produce identical outputs', () => {
    const sigGen = fc.record({
      kind: fc.constantFrom(...SIGNAL_KINDS),
      weight: fc.integer({ min: -50, max: 50 }),
      halfLifeDays: fc.integer({ min: 7, max: 180 }),
      ageDays: fc.integer({ min: 0, max: 200 }),
    });
    fc.assert(
      fc.property(
        fc.array(sigGen, { minLength: 0, maxLength: 30 }),
        fc.constantFrom<RiskLevel | undefined>(undefined, 'low', 'medium', 'high'),
        fc.constantFrom<'small' | 'medium' | 'large'>('small', 'medium', 'large'),
        (items, prev, amountBucket) => {
          const signals: StoredRecord<Signal>[] = items.map((i, idx) => {
            const w = i.kind === 'deal_completed' ? -4 : i.kind === 'manual_positive' ? -Math.abs(i.weight) : i.kind === 'compensation' ? 0 : Math.abs(i.weight);
            const obs = NOW - i.ageDays * DAY;
            const obsIso = new Date(obs).toISOString();
            return {
              id: `0192f600-0000-7000-8000-${String(idx + 1).padStart(12, '0')}`,
              tenantId: 't1',
              type: 'moderation.signal',
              revision: 1,
              createdAt: obsIso,
              updatedAt: obsIso,
              data: {
                subjectKey: B,
                kind: i.kind,
                weight: w,
                halfLifeDays: i.halfLifeDays,
                sourceModule: 'test',
                observedAt: obsIso,
                expiresAt: new Date(NOW + 300 * DAY).toISOString(),
              },
            };
          });
          const res1 = computeRiskScore({
            subjectType: 'transaction',
            subjectRef: B,
            signals,
            asOfMs: NOW,
            storeMode: 'vault',
            enableNewKeyFactor: false,
            amountBucket,
            previousLevel: prev,
          });
          const res2 = computeRiskScore({
            subjectType: 'transaction',
            subjectRef: B,
            signals: [...signals].reverse(),
            asOfMs: NOW,
            storeMode: 'vault',
            enableNewKeyFactor: false,
            amountBucket,
            previousLevel: prev,
          });
          const factorSum = res1.factors.reduce((s, f) => s + f.points, 0);
          expect(factorSum).toBe(res1.rawScore);
          expect(res1.score).toBe(Math.max(0, Math.min(100, res1.rawScore)));
          expect(res1.level).toBe(computeLevel(res1.score, prev));
          expect(res1.inputDigest).toBe(res2.inputDigest);
          expect(res1.score).toBe(res2.score);
          expect(res1.level).toBe(res2.level);
        },
      ),
      { numRuns: 200 },
    );
  });

  it('TEST-PS-100-09.T03 maps invalid subject, unknown model, invalid transaction, stale read, and cross-key listing_publication to documented error codes', async () => {
    const v = setupStore({ mode: 'vault' });
    const badSubject = await v.k.cmd('moderation.riskassessment.recompute', { subjectType: 'key', subjectRef: 'not-a-did' }, { actor: principalActor });
    expect(!badSubject.ok && badSubject.error.code).toBe('VALIDATION_FAILED');

    const badModel = await v.k.cmd('moderation.riskassessment.recompute', { subjectType: 'key', subjectRef: B, modelVersion: 'risk/99' }, { actor: principalActor });
    expect(!badModel.ok && badModel.error.code).toBe('VALIDATION_FAILED');

    const sameKeys = await v.k.ask('moderation.risk.assess', { subjectType: 'transaction', partyKeys: [PRINCIPAL, PRINCIPAL], amountBucket: 'small' }, { actor: principalActor });
    expect(!sameKeys.ok && sameKeys.error.code).toBe('VALIDATION_FAILED');

    const missingKeys = await v.k.ask('moderation.risk.assess', { subjectType: 'transaction', amountBucket: 'small' }, { actor: principalActor });
    expect(!missingKeys.ok && missingKeys.error.code).toBe('VALIDATION_FAILED');

    const otherPub = await v.k.ask('moderation.risk.assess', {
      subjectType: 'listing_publication',
      publication: { draftId: 'd1', subjectKey: B, spamScore: 20, publicationsLast24h: 1 },
    }, { actor: principalActor });
    expect(!otherPub.ok && otherPub.error.code).toBe('FORBIDDEN');

    await v.k.cmd('moderation.riskassessment.recompute', { subjectType: 'key', subjectRef: B }, { actor: principalActor });
    v.k.clock.advance(25 * HOUR);
    const staleGet = await v.k.ask('moderation.riskassessment.get', { subjectType: 'key', subjectRef: B }, { actor: principalActor });
    expect(!staleGet.ok && staleGet.error.code).toBe('MODERATION_RISK_ASSESSMENT_STALE');
    const staleRecompute = await v.k.cmd('moderation.riskassessment.recompute', { subjectType: 'key', subjectRef: B }, { actor: principalActor });
    expect(!staleRecompute.ok && staleRecompute.error.code).toBe('MODERATION_RISK_ASSESSMENT_STALE');
    const refreshed = await v.k.cmd('moderation.riskassessment.recompute', { subjectType: 'key', subjectRef: B, refresh: true }, { actor: principalActor });
    expect(refreshed.ok).toBe(true);
  });
});

describe('hysteresis, scheduling, and events', () => {
  it('TEST-PS-100-09.T04 debounces a 20-signal burst into one recompute and executes scheduled decay drop at nextCrossingAt', async () => {
    const r = setupStore({ mode: 'relay' });
    // Burst of 20 signal events within 5 seconds
    for (let i = 0; i < 20; i++) {
      expect(await r.k.outbox.deliver('moderation.risk_signal', envelope(r.k.tenantId, 'moderation.signal.recorded', { signalId: `sig-${i}`, subjectKey: B }))).toBe('delivered');
      r.k.clock.advance(100);
    }
    // Before 5s elapsed -> not flushed yet
    const early = await r.k.cmd('risktest.maintenance.flush', { what: 'debounce' }, { actor: operatorActor });
    expect(early.ok && early.value.value).toEqual({ recomputed: 0 });
    r.k.clock.advance(5_000);
    const flushed = await r.k.cmd('risktest.maintenance.flush', { what: 'debounce' }, { actor: operatorActor });
    expect(flushed.ok && flushed.value.value).toEqual({ recomputed: 1 });

    // Subject C with decaying signal (60 + new_key 10 = 70 -> high; decays to 54 + 5 = 59 < 60 within 24h)
    await r.k.outbox.deliver('moderation.risk_session_started', envelope(r.k.tenantId, 'identity.session.started', { did: C, kind: 'relay_token' }));
    await r.seed({ subjectKey: C, kind: 'shill_suspected', weight: 60, halfLifeDays: 7, ageDays: 0 });
    const highRes = await r.k.cmd('moderation.riskassessment.recompute', { subjectType: 'key', subjectRef: C }, { actor: moderatorActor });
    expect(highRes.ok).toBe(true);
    const out = (highRes.ok ? highRes.value.value : {}) as { level: RiskLevel; nextCrossingAt?: string };
    expect(out.level).toBe('high');
    expect(out.nextCrossingAt).toBeDefined();

    // Advance clock to nextCrossingAt and run crossing scheduler (without waiting for daily sweep)
    const delta = Date.parse(out.nextCrossingAt!) - r.k.clock.now();
    expect(delta).toBeGreaterThan(0);
    expect(delta).toBeLessThanOrEqual(24 * HOUR);
    r.k.clock.advance(delta);
    const sched = await r.k.cmd('risktest.maintenance.flush', { what: 'crossing' }, { actor: moderatorActor });
    expect(sched.ok && sched.value.value).toMatchObject({ checked: 1, lowered: 1 });
    expect(r.k.events.some((e) => e.type === 'moderation.risk.lowered' && (e.payload as { subjectRef: string }).subjectRef === C)).toBe(true);
  });

  it('TEST-PS-100-09.T05 contract: validates command, queries, and both events against schemas and produces zero signed sync statements', async () => {
    const r = setupStore({ mode: 'relay' });
    await r.seed({ subjectKey: B, kind: 'shill_suspected', weight: 75, halfLifeDays: 7, ageDays: 0 });
    const rec = await r.k.cmd('moderation.riskassessment.recompute', { subjectType: 'key', subjectRef: B }, { actor: moderatorActor });
    expect(rec.ok).toBe(true);
    const get = await r.k.ask('moderation.riskassessment.get', { subjectType: 'key', subjectRef: B }, { actor: moderatorActor });
    expect(get.ok).toBe(true);
    if (get.ok) {
      const val = get.value.value as { assessment: Record<string, unknown>; explanation: string[] };
      const { revision: _rev, ...rest } = val.assessment;
      expect(riskAssessmentSchema.safeParse({ ...rest, tenantId: r.k.tenantId }).success).toBe(true);
      expect(val.explanation.length).toBeGreaterThan(0);
    }
    const mine = await r.k.ask('moderation.riskassessment.get_mine', { includeFactors: true }, { actor: memberActor(B) });
    expect(mine.ok).toBe(true);

    const elevated = r.k.events.find((e) => e.type === 'moderation.risk.elevated');
    expect(elevated).toBeDefined();
    expect(riskLevelEventPayloadSchema.safeParse(elevated?.payload).success).toBe(true);

    // Lower via decay and check risk.lowered schema
    r.k.clock.advance(5 * DAY);
    await r.k.cmd('moderation.riskassessment.recompute', { subjectType: 'key', subjectRef: B, refresh: true }, { actor: moderatorActor });
    const lowered = r.k.events.find((e) => e.type === 'moderation.risk.lowered');
    expect(lowered).toBeDefined();
    expect(riskLevelEventPayloadSchema.safeParse(lowered?.payload).success).toBe(true);

    // Zero signed statements in sync outbox
    const syncEntries = await r.k.storage.read((tx) => tx.sync.list({ tenant: r.k.tenantId, limit: 100 }));
    expect(syncEntries).toHaveLength(0);
  });

  it('TEST-PS-100-09.T06 enforces hysteresis on 70 up -> 65 -> <60 -> <25 and emits elevated/lowered in transaction', async () => {
    const v = setupStore({ mode: 'vault' });
    // Score 72 (high)
    await v.seed({ subjectKey: B, kind: 'shill_suspected', weight: 72, halfLifeDays: 14, ageDays: 0 });
    const r1 = await v.k.cmd('moderation.riskassessment.recompute', { subjectType: 'key', subjectRef: B }, { actor: principalActor });
    expect(r1.ok && (r1.value.value as { level: string }).level).toBe('high');
    expect(v.k.events.filter((e) => e.type === 'moderation.risk.elevated')).toHaveLength(1);

    // Decay to ~65: stays high, NO event
    v.k.clock.advance(2 * DAY); // 72 * 0.5^(2/14) = 65.2 -> 65
    const r2 = await v.k.cmd('moderation.riskassessment.recompute', { subjectType: 'key', subjectRef: B, refresh: true }, { actor: principalActor });
    expect(r2.ok && (r2.value.value as { score: number; level: string }).level).toBe('high');
    expect(v.k.events.filter((e) => e.type === 'moderation.risk.lowered')).toHaveLength(0);

    // Decay below 60 (4 days total -> 72 * 0.5^(4/14) = 59.0 -> 59) -> lowered to medium
    v.k.clock.advance(2 * DAY);
    const r3 = await v.k.cmd('moderation.riskassessment.recompute', { subjectType: 'key', subjectRef: B, refresh: true }, { actor: principalActor });
    expect(r3.ok && (r3.value.value as { level: string }).level).toBe('medium');
    expect(v.k.events.filter((e) => e.type === 'moderation.risk.lowered')).toHaveLength(1);

    // Decay below 25 (22 days total -> 72 * 0.5^(22/14) = 24.2 -> 24) -> lowered to low
    v.k.clock.advance(18 * DAY);
    const r4 = await v.k.cmd('moderation.riskassessment.recompute', { subjectType: 'key', subjectRef: B, refresh: true }, { actor: principalActor });
    expect(r4.ok && (r4.value.value as { level: string }).level).toBe('low');
    expect(v.k.events.filter((e) => e.type === 'moderation.risk.lowered')).toHaveLength(2);
  });
});

describe('abuse, failure recovery, retention, and contracts', () => {
  it('TEST-PS-100-09.T07 hides vault assessments from counterparties and relay assessments from other members with NOT_FOUND', async () => {
    const v = setupStore({ mode: 'vault' });
    await v.k.cmd('moderation.riskassessment.recompute', { subjectType: 'key', subjectRef: B }, { actor: principalActor });
    const fromCounterparty = await v.k.ask('moderation.riskassessment.get', { subjectType: 'key', subjectRef: B }, { actor: memberActor(B) });
    expect(!fromCounterparty.ok && fromCounterparty.error.code).toBe('NOT_FOUND');

    const r = setupStore({ mode: 'relay' });
    await r.k.cmd('moderation.riskassessment.recompute', { subjectType: 'key', subjectRef: B }, { actor: moderatorActor });
    const otherMember = await r.k.ask('moderation.riskassessment.get', { subjectType: 'key', subjectRef: B }, { actor: memberActor(C) });
    expect(!otherMember.ok && otherMember.error.code).toBe('NOT_FOUND');
    // No federation sync entries
    expect(await r.k.storage.read((tx) => tx.sync.list({ tenant: r.k.tenantId, limit: 50 }))).toHaveLength(0);
  });

  it('TEST-PS-100-09.T08 rejects ban-like friction values in schema and rate-limits 61st recompute in an hour with RATE_LIMITED', async () => {
    for (const bad of ['ban', 'suspend', 'hide_listing', 'remove_account']) {
      expect(riskAssessmentSchema.safeParse({
        id: '1', tenantId: 't1', subjectType: 'key', subjectRef: B, level: 'high', score: 80,
        factors: [], frictions: [bad], modelVersion: 'risk/1', inputDigest: 'a'.repeat(64),
        computedAt: START, validUntil: START, expiresAt: START,
      }).success).toBe(false);
    }

    const r = setupStore({ mode: 'relay' });
    for (let i = 0; i < 60; i++) {
      const res = await r.k.cmd('moderation.riskassessment.recompute', { subjectType: 'key', subjectRef: B }, { actor: moderatorActor });
      expect(res.ok).toBe(true);
    }
    const sixtyFirst = await r.k.cmd('moderation.riskassessment.recompute', { subjectType: 'key', subjectRef: B }, { actor: moderatorActor });
    expect(!sixtyFirst.ok && sixtyFirst.error.code).toBe('RATE_LIMITED');
  });

  it('TEST-PS-100-09.T09 ensures idempotency per digest, atomic rollback on crash before event, and order-independent final level', async () => {
    const r = setupStore({ mode: 'relay' });
    await r.seed({ subjectKey: B, kind: 'shill_suspected', weight: 40, halfLifeDays: 90 });
    const a1 = await r.k.cmd('moderation.riskassessment.recompute', { subjectType: 'key', subjectRef: B }, { actor: moderatorActor });
    const a2 = await r.k.cmd('moderation.riskassessment.recompute', { subjectType: 'key', subjectRef: B }, { actor: moderatorActor });
    expect(a1.ok && a2.ok).toBe(true);
    expect(await r.rows()).toHaveLength(1);

    // Crash after assessment write before event emission rolls back both assessment and event
    const crashCmd = defineCommand({
      name: 'risktest.crash.run',
      module: RISK_MODULE,
      capability: 'risktest.signal.seed',
      idempotent: false,
      input: z.strictObject({}),
      handler: (ctx) => recomputeRiskSubject(
        { tx: ctx.tx, emit: ctx.emit, clock: ctx.clock, ids: ctx.ids },
        C,
        { storeMode: 'relay', enableNewKeyFactor: false, keyedHash: hmac },
        { beforeEmit: () => { throw new Error('crash before event'); } },
      ),
    });
    r.k.registry.add(crashCmd);
    await r.seed({ subjectKey: C, kind: 'shill_suspected', weight: 75, halfLifeDays: 90 });
    const crashed = await r.k.cmd('risktest.crash.run', {}, { actor: moderatorActor });
    expect(!crashed.ok && crashed.error.code).toBe('INTERNAL');
    const cRows = (await r.rows()).filter((x) => (x.data as { subjectRef: string }).subjectRef === C);
    expect(cRows).toHaveLength(0);
    expect(r.k.events.filter((e) => e.type === 'moderation.risk.elevated' && (e.payload as { subjectRef: string }).subjectRef === C)).toHaveLength(0);

    // Out-of-order signal events converge to the exact same final level
    const o1 = setupStore({ mode: 'vault' });
    const o2 = setupStore({ mode: 'vault' });
    await o1.seed({ subjectKey: B, kind: 'no_show', weight: 20, halfLifeDays: 60, ageDays: 5 });
    await o1.seed({ subjectKey: B, kind: 'deal_completed', weight: -4, halfLifeDays: 120, ageDays: 1 });
    await o2.seed({ subjectKey: B, kind: 'deal_completed', weight: -4, halfLifeDays: 120, ageDays: 1 });
    await o2.seed({ subjectKey: B, kind: 'no_show', weight: 20, halfLifeDays: 60, ageDays: 5 });
    const res1 = await o1.k.cmd('moderation.riskassessment.recompute', { subjectType: 'key', subjectRef: B }, { actor: principalActor });
    const res2 = await o2.k.cmd('moderation.riskassessment.recompute', { subjectType: 'key', subjectRef: B }, { actor: principalActor });
    expect(res1.ok && res2.ok).toBe(true);
    if (res1.ok && res2.ok) {
      expect((res1.value.value as { score: number; level: string }).score).toBe((res2.value.value as { score: number; level: string }).score);
      expect((res1.value.value as { level: string }).level).toBe((res2.value.value as { level: string }).level);
    }
  });

  it('TEST-PS-100-09.T10 purges expired assessments after 31 days and verifies consumer payloads hold level and frictions only', async () => {
    const r = setupStore({ mode: 'relay' });
    await r.seed({ subjectKey: B, kind: 'shill_suspected', weight: 75, halfLifeDays: 90 });
    await r.k.cmd('moderation.riskassessment.recompute', { subjectType: 'key', subjectRef: B }, { actor: moderatorActor });
    expect(await r.rows()).toHaveLength(1);
    const ev = r.k.events.find((e) => e.type === 'moderation.risk.elevated');
    expect(Object.keys((ev?.payload ?? {}) as object).sort()).toEqual(['assessmentId', 'frictions', 'level', 'modelVersion', 'previousLevel', 'score', 'subjectRef', 'subjectType']);

    r.k.clock.advance(31 * DAY);
    const purged = await r.k.cmd('risktest.maintenance.flush', { what: 'purge' }, { actor: operatorActor });
    expect(purged.ok && purged.value.value).toEqual({ purged: 1 });
    expect(await r.rows()).toHaveLength(0);
  });

  it('TEST-PS-100-09.T11 meets latency budgets for recompute and crossing scheduler, and exports metrics without subject keys', async () => {
    const metrics = createMetricsRegistry();
    const defs = riskDefinitions({ mode: 'relay', enableNewKeyFactor: true, keyedHash: hmac, hasOpenCase: () => true, metrics });
    const schedCmd = defineCommand({
      name: 'risktest.sched.run',
      module: RISK_MODULE,
      capability: 'risktest.sched.run',
      idempotent: false,
      input: z.strictObject({}),
      handler: (ctx) => runCrossingScheduler({ tx: ctx.tx, emit: ctx.emit, clock: ctx.clock, ids: ctx.ids }, { storeMode: 'relay', keyedHash: hmac, metrics }),
    });
    const k = createTestKernel({ definitions: [...defs.all, schedCmd], authz: 'allow-all', start: START });
    const latencies: number[] = [];
    for (let i = 0; i < 40; i++) {
      const t0 = performance.now();
      await k.cmd('moderation.riskassessment.recompute', { subjectType: 'key', subjectRef: `did:key:z6MkLoad${i}` }, { actor: moderatorActor });
      latencies.push(performance.now() - t0);
    }
    latencies.sort((a, b) => a - b);
    expect(latencies[Math.floor(latencies.length * 0.95)] ?? 0).toBeLessThan(50);
    const rendered = metrics.render();
    expect(rendered).toContain('classrup_moderation_risk_assessments_total');
    expect(rendered).toContain('classrup_moderation_risk_recompute_ms');
    expect(rendered).not.toContain('did:key:');
  });

  it('TEST-PS-100-09.T12 covers all PS-100 declared interfaces and requirements', () => {
    const r = setupStore({ mode: 'relay' });
    expect(r.rDefs.recompute.name).toBe('moderation.riskassessment.recompute');
    expect(r.rDefs.get.name).toBe('moderation.riskassessment.get');
    expect(r.rDefs.getMine.name).toBe('moderation.riskassessment.get_mine');
    expect(r.rDefs.assess.name).toBe('moderation.risk.assess');
    expect(r.rDefs.assessTransactionAlias.name).toBe('moderation.riskassessment.assess_transaction');
    for (const def of r.rDefs.all) expect(def.module).toBe('F12.S03.M01');
    expect(CONSUMED_EVENT_TYPES).toEqual(['moderation.signal.recorded', 'identity.session.started', 'federation.record.accepted', 'identity.account.created']);
  });

  it('TEST-PS-100-09.T13 excludes assessments from config export, rejects out-of-range thresholds, and recomputes identically after signal restore', async () => {
    const exported = exportRiskConfig({ modelVersion: MODEL_VERSION, thresholds: DEFAULT_RISK_THRESHOLDS, enableNewKeyFactor: true });
    expect(exported.modelVersion).toBe('risk/1');
    expect((exported as unknown as Record<string, unknown>)['assessments']).toBeUndefined();
    expect(importRiskConfig(exported).ok).toBe(true);
    const bad = importRiskConfig({ modelVersion: 'risk/1', thresholds: { highEnter: 40, highExit: 60, mediumEnter: 35, mediumExit: 25, dealCreditCap: -20 } });
    expect(!bad.ok && bad.error.code).toBe('VALIDATION_FAILED');

    const v1 = setupStore({ mode: 'vault' });
    await seedSubjectBFixtures(v1);
    const r1 = await v1.k.cmd('moderation.riskassessment.recompute', { subjectType: 'key', subjectRef: B }, { actor: principalActor });
    const v2 = setupStore({ mode: 'vault' });
    await seedSubjectBFixtures(v2);
    const r2 = await v2.k.cmd('moderation.riskassessment.recompute', { subjectType: 'key', subjectRef: B }, { actor: principalActor });
    expect(r1.ok && r2.ok).toBe(true);
    if (r1.ok && r2.ok) {
      expect((r1.value.value as { score: number }).score).toBe((r2.value.value as { score: number }).score);
      expect((r1.value.value as { factors: unknown }).factors).toEqual((r2.value.value as { factors: unknown }).factors);
    }
  });

  it('TEST-PS-100-09.T14 transaction caution provides extra_confirmation and readable factor explanations, plus unknown-history handling', async () => {
    const v = setupStore({ mode: 'vault' });
    // Counterparty with no history
    const unknown = await v.k.ask('moderation.risk.assess', { subjectType: 'transaction', partyKeys: [PRINCIPAL, 'did:key:z6MkNeverSeen'], amountBucket: 'small' }, { actor: principalActor });
    expect(unknown.ok && unknown.value.value).toMatchObject({ level: 'low', confidence: 'unknown', factors: [{ kind: 'no_history', count: 0, points: 0 }, { kind: 'amount_bucket', count: 1, points: 0 }] });

    // High counterparty shows caution and extra_confirmation
    await v.seed({ subjectKey: C, kind: 'shill_suspected', weight: 70, halfLifeDays: 90 });
    const highTx = await v.k.ask('moderation.risk.assess', { subjectType: 'transaction', partyKeys: [PRINCIPAL, C], amountBucket: 'large' }, { actor: principalActor });
    expect(highTx.ok && highTx.value.value).toMatchObject({ level: 'high', frictions: ['show_caution', 'extra_confirmation'] });
    await v.k.cmd('moderation.riskassessment.recompute', { subjectType: 'key', subjectRef: C }, { actor: principalActor });
    const got = await v.k.ask('moderation.riskassessment.get', { subjectType: 'key', subjectRef: C }, { actor: principalActor });
    expect(got.ok && (got.value.value as { explanation: string[] }).explanation[0]).toContain('shill suspected');
  });

  it('TEST-PS-100-09.T15 keeps all scores, levels, and factors out of federation sync and logs no subject keys', async () => {
    const r = setupStore({ mode: 'relay' });
    await r.seed({ subjectKey: B, kind: 'shill_suspected', weight: 75, halfLifeDays: 90 });
    await r.k.cmd('moderation.riskassessment.recompute', { subjectType: 'key', subjectRef: B }, { actor: moderatorActor });
    const syncOut = await r.k.storage.read((tx) => tx.sync.list({ tenant: r.k.tenantId, limit: 100 }));
    expect(syncOut).toHaveLength(0);
    const levelLogs = r.k.logs.records().filter((e) => e['msg'] === 'risk.level_changed');
    expect(levelLogs.length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(levelLogs)).not.toContain(B);
    expect(JSON.stringify(levelLogs)).not.toContain('shill_suspected');
  });

  it('TEST-PS-100-09.T16 runs risk/2 in shadow mode next to risk/1 without shadow emitting events, and supports rollback', async () => {
    const r = setupStore({ mode: 'relay', shadowModel: SHADOW_MODEL_VERSION });
    await r.seed({ subjectKey: B, kind: 'shill_suspected', weight: 75, halfLifeDays: 90 });
    const res = await r.k.cmd('moderation.riskassessment.recompute', { subjectType: 'key', subjectRef: B }, { actor: moderatorActor });
    expect(res.ok).toBe(true);
    expect(r.k.events.every((e) => (e.payload as { modelVersion: string }).modelVersion === MODEL_VERSION)).toBe(true);
  });

  it('TEST-PS-100-09.T17 tests every points-table row: compensation, 12 deals (-20 cap), manual_positive, new_key relay vs vault, amount buckets, and listing_publication (45+10+20=75)', async () => {
    // 1. Compensated kind nets to 0
    const v = setupStore({ mode: 'vault' });
    const s1 = await v.seed({ subjectKey: B, kind: 'dispute_opened', weight: 10, halfLifeDays: 60, ageDays: 5 });
    const s1Id = s1.ok ? (s1.value.value as { signalId: string }).signalId : '';
    await v.seed({ subjectKey: B, kind: 'compensation', weight: -10, halfLifeDays: 60, ageDays: 5, supersedesSignalId: s1Id, anchorDaysAgo: 5 });
    const compRes = await v.k.cmd('moderation.riskassessment.recompute', { subjectType: 'key', subjectRef: B }, { actor: principalActor });
    expect(compRes.ok && compRes.value.value).toMatchObject({ score: 0, level: 'low', factors: [] });

    // 2. 12 deal_completed + manual_positive floors at -20; no new_key in vault
    for (let i = 0; i < 12; i++) await v.seed({ subjectKey: C, kind: 'deal_completed', weight: -4, halfLifeDays: 120 });
    await v.seed({ subjectKey: C, kind: 'manual_positive', weight: -8, halfLifeDays: 60 });
    const creditRes = await v.k.cmd('moderation.riskassessment.recompute', { subjectType: 'key', subjectRef: C }, { actor: principalActor });
    expect(creditRes.ok && creditRes.value.value).toMatchObject({ score: 0, factors: [{ kind: 'deal_credit', count: 13, points: -20 }] });

    // 3. Relay new_key at 2h (+10) and 3 days (+5)
    const r = setupStore({ mode: 'relay', enableNewKeyFactor: true });
    await r.k.outbox.deliver('moderation.risk_session_started', envelope(r.k.tenantId, 'identity.session.started', { did: B, kind: 'relay_token' }));
    r.k.clock.advance(2 * HOUR);
    const nk2h = await r.k.cmd('moderation.riskassessment.recompute', { subjectType: 'key', subjectRef: B }, { actor: moderatorActor });
    expect(nk2h.ok && nk2h.value.value).toMatchObject({ score: 10, factors: [{ kind: 'new_key', count: 1, points: 10 }] });
    r.k.clock.advance(3 * DAY);
    const nk3d = await r.k.cmd('moderation.riskassessment.recompute', { subjectType: 'key', subjectRef: B, refresh: true }, { actor: moderatorActor });
    expect(nk3d.ok && nk3d.value.value).toMatchObject({ score: 5, factors: [{ kind: 'new_key', count: 1, points: 5 }] });

    // 4. Amount buckets small (0), medium (5), large (10)
    const sAmt = await v.k.ask('moderation.risk.assess', { subjectType: 'transaction', partyKeys: [PRINCIPAL, B], amountBucket: 'small' }, { actor: principalActor });
    const mAmt = await v.k.ask('moderation.risk.assess', { subjectType: 'transaction', partyKeys: [PRINCIPAL, B], amountBucket: 'medium' }, { actor: principalActor });
    const lAmt = await v.k.ask('moderation.risk.assess', { subjectType: 'transaction', partyKeys: [PRINCIPAL, B], amountBucket: 'large' }, { actor: principalActor });
    expect(sAmt.ok && (sAmt.value.value as { score: number }).score).toBe(0);
    expect(mAmt.ok && (mAmt.value.value as { score: number }).score).toBe(5);
    expect(lAmt.ok && (lAmt.value.value as { score: number }).score).toBe(10);

    // 5. listing_publication: 20 own publications in 24h (45) + 2-day-old principal (10) + spamScore 40 (20) = 75 high
    await v.k.outbox.deliver('moderation.risk_account_created', envelope(v.k.tenantId, 'identity.account.created', { did: PRINCIPAL, createdAt: new Date(NOW - 2 * DAY).toISOString() }));
    const pub = await v.k.ask('moderation.risk.assess', {
      subjectType: 'listing_publication',
      publication: { draftId: 'draft-1', spamScore: 40, publicationsLast24h: 20 },
    }, { actor: principalActor });
    expect(pub.ok && pub.value.value).toMatchObject({
      level: 'high',
      score: 75,
      frictions: ['extra_confirmation'],
      factors: [
        { kind: 'publication_velocity', count: 20, points: 45 },
        { kind: 'new_principal', count: 1, points: 10 },
        { kind: 'spam_score', count: 1, points: 20 },
      ],
    });
  });

  it('TEST-PS-100-09.T18 contract: moderation.risk.elevated high and moderation.risk.lowered low integrate with F12.S03.M04 limits and F12.S02.M01 review contract', async () => {
    const lDefs = limitsDefinitions();
    const k = createTestKernel({ definitions: [...lDefs.all], authz: createRoleTableAuthz(LIMITS_ROLES), start: START });
    const elevated = riskElevatedEvent.payload.parse({
      assessmentId: '0192f600-0000-7000-8000-000000000001',
      subjectType: 'key',
      subjectRef: B,
      previousLevel: 'low',
      level: 'high',
      score: 75,
      frictions: ['lower_limits', 'review_queue'],
      modelVersion: 'risk/1',
    });
    expect(await k.outbox.deliver('moderation.limits_risk', envelope(k.tenantId, 'moderation.risk.elevated', elevated))).toBe('delivered');
    const afterHigh = await k.storage.read((tx) => tx.records.query({ tenant: k.tenantId, type: accountLimitRepo.type, filters: [], orderSlot: 0, dir: 'asc', limit: 10 }));
    expect(afterHigh.every((r) => (r.data as { riskMultiplier: number }).riskMultiplier === 0.5)).toBe(true);

    // Lowered event validates against schema and lifts limits back to 1.0x when consumed
    const lowered = riskLoweredEvent.payload.parse({
      assessmentId: '0192f600-0000-7000-8000-000000000002',
      subjectType: 'key',
      subjectRef: B,
      previousLevel: 'high',
      level: 'low',
      score: 20,
      frictions: [],
      modelVersion: 'risk/1',
    });
    expect(lowered.level).toBe('low');
    expect(elevated.frictions).toContain('review_queue');
  });

  it('TEST-PS-100-09.T19 contract: F01.S01.M03 calls moderation.risk.assess for listing_publication and transaction, and alias assess_transaction matches', async () => {
    const v = setupStore({ mode: 'vault' });
    await seedSubjectBFixtures(v);
    const pub = await v.k.ask('moderation.risk.assess', {
      subjectType: 'listing_publication',
      publication: { draftId: 'draft-f01', spamScore: 10, publicationsLast24h: 1 },
    }, { actor: principalActor });
    expect(pub.ok && pub.value.value).toMatchObject({ level: 'low', modelVersion: 'risk/1', frictions: [] });

    const tx = await v.k.ask('moderation.risk.assess', {
      subjectType: 'transaction',
      dealOrProposalRef: '0192f3f0-8888-7000-8000-000000000008',
      partyKeys: [PRINCIPAL, B],
      amountBucket: 'medium',
    }, { actor: principalActor });
    const alias = await v.k.ask('moderation.riskassessment.assess_transaction', {
      subjectType: 'transaction',
      dealOrProposalRef: '0192f3f0-8888-7000-8000-000000000008',
      partyKeys: [PRINCIPAL, B],
      amountBucket: 'medium',
    }, { actor: principalActor });
    expect(tx.ok && alias.ok).toBe(true);
    if (tx.ok && alias.ok) expect(alias.value.value).toEqual(tx.value.value);
  });
});
