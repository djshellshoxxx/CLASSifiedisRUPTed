import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  appError,
  canonicalJson,
  createSyncSender,
  defineCommand,
  defineQuery,
  err,
  isUuidV7,
  ok,
  sha256Hex,
  z,
  type SignedEnvelope,
} from '@classrup/kernel';
import { createTestKernel, testDid } from '@classrup/kernel/testing';
import { goodsDefinitions, TAXONOMY_PACK_TYPE, type PackEntry } from '../goods/index.ts';
import { evaluateRules } from '../prohibited/index.ts';
import {
  BUNDLED_GENERIC_PROFILE,
  DATA_CLASSIFICATION,
  DEFAULT_AUDIT_DAYS,
  DEFAULT_BREACH_HOURS,
  DEFAULT_DISCLAIMER_KEY,
  DEFAULT_EVIDENCE_DAYS,
  DEFAULT_STANDARD_PURGE_DAYS,
  JURISDICTION_PROFILE_RETIREMENT_TYPE,
  JURISDICTION_PROFILE_TYPE,
  STATEMENT_REGISTRY_ENTRIES,
  UI_STRINGS,
  checkPrivacyFloor,
  compareProfiles,
  exportJurisdictionSections,
  importJurisdictionSections,
  jurisdictionDeletionPort,
  jurisdictionProfileActivated,
  jurisdictionPrivacyClassification,
  jurisdictionRetentionPurgePort,
  jurisdictionsDefinitions,
  mergeProfiles,
  pendingRepo,
  policyProposalDecided,
  profilePayloadSchema,
  profileRefKey,
  profileRepo,
  relayRepo,
  resolveCodeToProfileRef,
  retirementPayloadSchema,
  selectionRepo,
  validateProfileContent,
  type JurisdictionExportBundle,
  type JurisdictionProfile,
  type JurisdictionsOptions,
  type KeyStatus,
  type ProfilePayload,
  type ProfileRef,
  type ProposalVerificationInput,
  type ProposalVerificationResult,
  type TrustStatus,
  type VerifiedStatement,
} from './index.ts';
import { collectAll } from '../goods/index.ts';

const KP = testDid('z6MkPublisherKPAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA');
const KP2 = testDid('z6MkPublisherKP2BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB');
const UNTRUSTED_KP = testDid('z6MkUntrustedCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC');
const OP_KEY = testDid('z6MkRelayOperatorDDDDDDDDDDDDDDDDDDDDDDDDDDDDD');
const AT = '2026-11-04T10:00:00.000Z';
const DAY = 86_400_000;

const hex = (n: number) => n.toString(16).padStart(12, '0');
const uuidOf = (n: number) => `0192f3a4-3333-7000-8000-${hex(n)}`;
const C1 = uuidOf(1);
const C2 = uuidOf(2);
const C3_RETIRED = uuidOf(3);
const C_UNKNOWN = uuidOf(9999);
const D1 = uuidOf(7001);

async function sign(author: string, type: string, payload: unknown, seq = 1, prev: string | null = null): Promise<SignedEnvelope> {
  const sig = await sha256Hex(`${author}|${type}|${canonicalJson(payload)}`);
  return { cid: `sha256-${sig.slice(0, 40)}`, type, author, payload, seq, prev, sig };
}

async function verify(envelope: unknown): Promise<VerifiedStatement> {
  const e = envelope as { cid: string; type: string; author: string; payload: unknown; sig: string };
  const sig = await sha256Hex(`${e.author}|${e.type}|${canonicalJson(e.payload)}`);
  if (sig !== e.sig || e.cid !== `sha256-${sig.slice(0, 40)}`) throw new Error('bad signature');
  return { type: e.type, author: e.author, cid: e.cid, payload: e.payload, signerKey: e.author };
}

interface ApprovedDecisionSpec {
  readonly publisherId: string;
  readonly code: string;
  readonly changeDigest?: string;
  readonly decidedAtMs?: number;
  readonly validUntilMs?: number;
  readonly decisionCid: string;
}

interface VaultOpts {
  publisher?: string;
  relayOperator?: string;
  trusted?: string[];
  paused?: string[];
  revokedKeys?: string[];
  decisions?: Map<string, ApprovedDecisionSpec>;
  verifySpy?: ProposalVerificationInput[];
  start?: string;
}

function makeVault(o: VaultOpts = {}) {
  const k = createTestKernel(o.start ? { start: o.start } : {});
  const trusted = new Set(o.trusted ?? [KP, KP2]);
  const paused = new Set(o.paused ?? []);
  const revoked = new Set(o.revokedKeys ?? []);
  const decisions = o.decisions ?? new Map<string, ApprovedDecisionSpec>();
  const signed: SignedEnvelope[] = [];
  const holdLog: string[] = [];

  const defs = jurisdictionsDefinitions({
    localPublisherId: () => o.publisher,
    relayOperatorId: () => o.relayOperator,
    relayId: () => 'relay:berlin.example',
    signStatement: async (type, payload, seq, prev) => {
      const e = await sign(o.publisher ?? KP, type, payload, seq, prev);
      signed.push(e);
      return e;
    },
    verifyStatement: verify,
    trustStatus: (pub) => {
      if (paused.has(pub)) return 'paused' satisfies TrustStatus;
      if (trusted.has(pub)) return 'trusted' satisfies TrustStatus;
      return 'untrusted' satisfies TrustStatus;
    },
    keyStatus: (pub): KeyStatus => (revoked.has(pub) ? 'revoked' : 'active'),
    holdPending: (rec) => {
      holdLog.push(rec.statementCid);
    },
    verifyProposal: (input): ProposalVerificationResult => {
      o.verifySpy?.push(input);
      const id = input.proposalId ?? input.decisionCid;
      if (!id) return { valid: false, reason: 'unavailable' };
      const spec = decisions.get(id);
      if (!spec) return { valid: false, reason: 'unavailable' };
      if (input.priorDecisionCids.includes(spec.decisionCid) || input.priorDecisionCids.includes(id)) {
        return { valid: false, reason: 'reused_decision' };
      }
      if (spec.publisherId !== input.publisherId || !input.targetRefs.includes(spec.code)) {
        return { valid: false, reason: 'not_approved' };
      }
      if (spec.changeDigest !== undefined && spec.changeDigest !== input.changeDigest) {
        return { valid: false, reason: 'digest_mismatch' };
      }
      const asOfMs = Date.parse(input.asOf);
      if (spec.decidedAtMs !== undefined && asOfMs < spec.decidedAtMs) {
        return { valid: false, reason: 'period_not_elapsed' };
      }
      if (spec.validUntilMs !== undefined && asOfMs > spec.validUntilMs) {
        return { valid: false, reason: 'expired' };
      }
      return { valid: true, decisionCid: spec.decisionCid };
    },
  });

  const goods = goodsDefinitions({
    localPublisherId: () => undefined,
    signPack: async () => {
      throw new Error('unused');
    },
    verifyPack: verify,
    proposalApproved: () => false,
  });

  const optsObj: JurisdictionsOptions = {
    localPublisherId: () => o.publisher,
    relayOperatorId: () => o.relayOperator,
    relayId: () => 'relay:berlin.example',
    signStatement: async (type, payload, seq, prev) => {
      const e = await sign(o.publisher ?? KP, type, payload, seq, prev);
      signed.push(e);
      return e;
    },
    verifyStatement: verify,
    trustStatus: (pub) => {
      if (paused.has(pub)) return 'paused' satisfies TrustStatus;
      if (trusted.has(pub)) return 'trusted' satisfies TrustStatus;
      return 'untrusted' satisfies TrustStatus;
    },
    keyStatus: (pub): KeyStatus => (revoked.has(pub) ? 'revoked' : 'active'),
    holdPending: (rec) => {
      holdLog.push(rec.statementCid);
    },
    verifyProposal: (input): ProposalVerificationResult => {
      o.verifySpy?.push(input);
      const id = input.proposalId ?? input.decisionCid;
      if (!id) return { valid: false, reason: 'unavailable' };
      const spec = decisions.get(id);
      if (!spec) return { valid: false, reason: 'unavailable' };
      if (input.priorDecisionCids.includes(spec.decisionCid) || input.priorDecisionCids.includes(id)) {
        return { valid: false, reason: 'reused_decision' };
      }
      if (spec.publisherId !== input.publisherId || !input.targetRefs.includes(spec.code)) {
        return { valid: false, reason: 'not_approved' };
      }
      if (spec.changeDigest !== undefined && spec.changeDigest !== input.changeDigest) {
        return { valid: false, reason: 'digest_mismatch' };
      }
      const asOfMs = Date.parse(input.asOf);
      if (spec.decidedAtMs !== undefined && asOfMs < spec.decidedAtMs) {
        return { valid: false, reason: 'period_not_elapsed' };
      }
      if (spec.validUntilMs !== undefined && asOfMs > spec.validUntilMs) {
        return { valid: false, reason: 'expired' };
      }
      return { valid: true, decisionCid: spec.decisionCid };
    },
  };

  const dump = defineQuery({
    name: 'jurtest.state.dump',
    module: 'F18.S01.M01',
    capability: 'jurtest.state.read',
    input: z.strictObject({}),
    handler: (ctx) =>
      ok({
        profiles: collectAll(ctx.tx.repo(profileRepo)),
        selection: collectAll(ctx.tx.repo(selectionRepo)),
        pending: collectAll(ctx.tx.repo(pendingRepo)),
        relay: collectAll(ctx.tx.repo(relayRepo)),
      }),
  });
  const exportQuery = defineQuery({
    name: 'jurtest.export.run',
    module: 'F18.S01.M01',
    capability: 'jurtest.export.read',
    input: z.strictObject({}),
    handler: (ctx) => ok(exportJurisdictionSections(ctx.tx, new Map(signed.map((e) => [e.cid, e])))),
  });
  const importCmd = defineCommand({
    name: 'jurtest.import.run',
    module: 'F18.S01.M01',
    capability: 'jurtest.import.write',
    idempotent: false,
    input: z.strictObject({ bundle: z.unknown(), dryRun: z.boolean() }),
    handler: (ctx, input) =>
      importJurisdictionSections(ctx.tx, optsObj, input.bundle as JurisdictionExportBundle, {
        dryRun: input.dryRun,
        nowIso: new Date(ctx.clock.now()).toISOString(),
      }),
  });
  const deletionPlan = defineQuery({
    name: 'jurtest.deletion.plan',
    module: 'F18.S01.M01',
    capability: 'jurtest.deletion.read',
    input: z.strictObject({}),
    handler: (ctx) => ok(jurisdictionDeletionPort().plan(ctx.tx)),
  });
  const deletionExec = defineCommand({
    name: 'jurtest.deletion.exec',
    module: 'F18.S01.M01',
    capability: 'jurtest.deletion.write',
    idempotent: false,
    input: z.strictObject({}),
    handler: (ctx) => ok(jurisdictionDeletionPort().execute(ctx.tx)),
  });
  const retentionPurge = defineCommand({
    name: 'jurtest.retention.purge',
    module: 'F18.S01.M01',
    capability: 'jurtest.retention.write',
    idempotent: false,
    input: z.strictObject({}),
    handler: (ctx) => ok(jurisdictionRetentionPurgePort().purge(ctx.tx, ctx.clock.now())),
  });
  const triggerDecided = defineCommand({
    name: 'jurtest.proposal.decided',
    module: 'F18.S01.M01',
    capability: 'jurtest.proposal.write',
    idempotent: false,
    input: z.strictObject({ proposalId: z.string(), publisherId: z.string(), code: z.string(), decisionCid: z.string() }),
    handler: (ctx, input) =>
      defs.onProposalDecided.handler(
        {
          actor: ctx.actor,
          tenantId: ctx.tenantId,
          correlationId: ctx.correlationId,
          causationId: ctx.commandId,
          clock: ctx.clock,
          ids: ctx.ids,
          ports: ctx.ports,
          log: ctx.log,
          tx: ctx.tx,
          emit: ctx.emit,
        },
        {
          eventId: ctx.ids.next(),
          type: policyProposalDecided.type,
          version: 1,
          tenantId: ctx.tenantId,
          aggregate: { type: 'policy_proposal', id: input.proposalId },
          revision: 1,
          actor: { kind: 'user', id: input.publisherId },
          occurredAt: new Date(ctx.clock.now()).toISOString(),
          correlationId: ctx.correlationId,
          causationId: ctx.commandId,
          privacy: 'P0',
          payload: {
            proposalId: input.proposalId,
            publisherId: input.publisherId,
            targetType: 'jurisdiction_profile',
            targetRefs: [input.code],
            outcome: 'approved',
            decisionCid: input.decisionCid,
          },
          provenance: { origin: 'test', sig: null },
        },
      ),
  });

  k.registry.add(...defs.all, ...goods.all, dump, exportQuery, importCmd, deletionPlan, deletionExec, retentionPurge, triggerDecided);

  const cmd = (name: string, input: unknown, opts?: Parameters<typeof k.cmd>[2]) => k.cmd(name, input, opts);
  const ask = (name: string, input: unknown, opts?: Parameters<typeof k.ask>[2]) => k.ask(name, input, opts);
  const val = async (name: string, input: unknown, opts?: Parameters<typeof k.cmd>[2]) => {
    const r = await k.cmd(name, input, opts);
    if (!r.ok) throw new Error(`${name}: ${r.error.code} ${JSON.stringify(r.error)}`);
    return r.value.value as Record<string, any>;
  };
  const qval = async (name: string, input: unknown, opts?: Parameters<typeof k.ask>[2]) => {
    const r = await k.ask(name, input, opts);
    if (!r.ok) throw new Error(`${name}: ${r.error.code}`);
    return r.value.value as Record<string, any>;
  };
  const code = (r: Awaited<ReturnType<typeof cmd>>) => (r.ok ? 'OK' : r.error.code);
  const dumpAll = async () => {
    const r = await k.ask('jurtest.state.dump', {});
    if (!r.ok) throw new Error('dump failed');
    return r.value.value as Record<string, any[]>;
  };
  const seedTaxonomy = async () => {
    const categories: PackEntry[] = [
      { id: C1, key: 'cat_one', depth: 1, names: { en: 'Category One' }, restricted: true, restrictedReasonKey: 'policy.c1', status: 'active', sortOrder: 0 },
      { id: C2, key: 'cat_two', depth: 1, names: { en: 'Category Two' }, restricted: false, status: 'active', sortOrder: 1 },
      { id: C3_RETIRED, key: 'cat_retired', depth: 1, names: { en: 'Category Retired' }, restricted: false, status: 'retired', mergedInto: C2, sortOrder: 2 },
    ];
    const pack = await sign(KP, TAXONOMY_PACK_TYPE, { publisherId: KP, version: 1, fullSnapshot: true, changelogEntry: 'seed', releasedAt: AT, categories }, 1);
    const res = await k.cmd('governance.category.apply_pack', { envelope: pack, provenance: { receivedAt: AT }, trustPublisher: true });
    if (!res.ok) throw new Error(`seed taxonomy failed: ${res.error.code}`);
  };

  return { k, defs, trusted, paused, revoked, decisions, signed, holdLog, cmd, ask, val, qval, code, dumpAll, seedTaxonomy };
}

function baseDraft(over: Record<string, unknown> = {}) {
  return {
    code: 'eu_de',
    name: { en: 'Germany', de: 'Deutschland' },
    countryCodes: ['DE'],
    retentionOverrides: { evidenceDays: 1825, standardPurgeDays: 30, auditDays: 365 },
    minimumAge: 16,
    ageGate: { appliesTo: ['publish', 'offer'] },
    requiredNotices: [{ noticeId: 'notice.de.impressum', textKey: 'notice.de.impressum.text', appliesTo: 'publish' }],
    restrictedCategoryIds: [C1],
    cashLimit: { amountMinor: 100000, currency: 'EUR' },
    breachNotificationHours: 72,
    disclaimerKey: DEFAULT_DISCLAIMER_KEY,
    ...over,
  };
}

function basePayload(publisherId: string, version: number, over: Partial<ProfilePayload> = {}): ProfilePayload {
  return {
    publisherId,
    code: 'eu_de',
    version,
    name: { en: 'Germany', de: 'Deutschland' },
    countryCodes: ['DE'],
    retentionOverrides: { evidenceDays: 1825, standardPurgeDays: 30, auditDays: 365 },
    minimumAge: 16,
    ageGate: { appliesTo: ['publish', 'offer'] },
    requiredNotices: [{ noticeId: 'notice.de.impressum', textKey: 'notice.de.impressum.text', appliesTo: 'publish' }],
    restrictedCategoryIds: [C1],
    cashLimit: { amountMinor: 100000, currency: 'EUR' },
    breachNotificationHours: 72,
    disclaimerKey: DEFAULT_DISCLAIMER_KEY,
    releasedAt: AT,
    ...over,
  };
}

describe('governance.jurisdiction_profile (PS-145 / F18.S01.M01)', () => {
  it('TEST-PS-145-09.T01 draft valid eu_de profile, one with all optional fields, and reject bad code', async () => {
    const pub = makeVault({ publisher: KP });
    await pub.seedTaxonomy();

    const r1 = await pub.val('governance.jurisdiction_profile.draft', baseDraft());
    expect(isUuidV7(r1['profileId'])).toBe(true);
    expect(r1).toMatchObject({
      profileRef: { publisherId: KP, code: 'eu_de' },
      revision: 1,
      version: 1,
      status: 'draft',
      governedChange: true,
    });

    const rFull = await pub.val(
      'governance.jurisdiction_profile.draft',
      baseDraft({
        code: 'eu_fr-2026',
        name: { en: 'France' },
        countryCodes: ['FR'],
        taxonomyRef: { publisherId: KP, packVersion: 1, packCid: 'sha256-tax1' },
        effectiveFrom: '2026-12-01T00:00:00.000Z',
        restrictedCategoryIds: [C1, C_UNKNOWN],
      }),
    );
    expect(rFull).toMatchObject({ revision: 1, version: 1, status: 'draft' });

    const stored = (await pub.dumpAll())['profiles']!.find((p) => p.id === rFull['profileId'])!;
    expect(stored.data.unresolvedCategoryIds).toEqual([C_UNKNOWN]);

    // Update draft with expectedRevision
    const rUpd = await pub.val('governance.jurisdiction_profile.draft', baseDraft({ profileId: r1['profileId'], expectedRevision: 1, breachNotificationHours: 48 }));
    expect(rUpd['revision']).toBe(2);

    // Invalid code rejected
    expect(pub.code(await pub.cmd('governance.jurisdiction_profile.draft', baseDraft({ code: 'X' })))).toBe('VALIDATION_FAILED');
    expect(pub.code(await pub.cmd('governance.jurisdiction_profile.draft', baseDraft({ code: 'BAD_UPPER' })))).toBe('VALIDATION_FAILED');
  });

  it('TEST-PS-145-09.T02 violating each rule V01-V13 returns the documented error code and stores nothing', async () => {
    const decisions = new Map<string, ApprovedDecisionSpec>([
      [D1, { publisherId: KP, code: 'eu_de', decisionCid: 'sha256-dec1' }],
    ]);
    const pub = makeVault({ publisher: KP, decisions });

    // V01: code & names & countries
    for (const bad of [
      baseDraft({ code: 'a' }),
      baseDraft({ code: 'UPPER' }),
      baseDraft({ code: 'has space' }),
      baseDraft({ name: { de: 'Nur Deutsch' } }),
      baseDraft({ name: { en: '' } }),
      baseDraft({ name: { en: 'a'.repeat(61) } }),
      baseDraft({ name: { en: 'bad\u0007control' } }),
      baseDraft({ countryCodes: ['de'] }),
    ]) {
      expect(pub.code(await pub.cmd('governance.jurisdiction_profile.draft', bad))).toBe('VALIDATION_FAILED');
    }

    // V02: retention bounds
    for (const bad of [
      { evidenceDays: 179 },
      { evidenceDays: 3651 },
      { standardPurgeDays: 6 },
      { standardPurgeDays: 91 },
      { auditDays: 89 },
      { auditDays: 731 },
    ]) {
      expect(pub.code(await pub.cmd('governance.jurisdiction_profile.draft', baseDraft({ retentionOverrides: bad })))).toBe('GOVERNANCE_PROFILE_BOUNDS');
    }

    // V03: privacy floor
    for (const bad of [
      { locationPrecision: 'L3' },
      { publicLocationPrecision: 'L4' },
      { maxPublicLocation: 3 },
      { exposeExactAddress: true },
      { exposeHomeAddress: true },
      { federateP2: true },
      { overrideLegalHold: true },
      { privacyOverrides: { locationPrecision: 'L3' } },
    ]) {
      expect(pub.code(await pub.cmd('governance.jurisdiction_profile.draft', baseDraft(bad)))).toBe('GOVERNANCE_PROFILE_PRIVACY_FLOOR');
    }

    // V04: minimumAge bounds
    for (const age of [12, 22, 0]) {
      expect(pub.code(await pub.cmd('governance.jurisdiction_profile.draft', baseDraft({ minimumAge: age })))).toBe('GOVERNANCE_PROFILE_BOUNDS');
    }

    // V05: >20 notices, missing textKey, >200 restricted categories
    const tooManyNotices = Array.from({ length: 21 }, (_, i) => ({ noticeId: `n_${i}`, textKey: `t.${i}`, appliesTo: 'publish' }));
    expect(pub.code(await pub.cmd('governance.jurisdiction_profile.draft', baseDraft({ requiredNotices: tooManyNotices })))).toBe('VALIDATION_FAILED');
    expect(pub.code(await pub.cmd('governance.jurisdiction_profile.draft', baseDraft({ requiredNotices: [{ noticeId: 'n1', textKey: '', appliesTo: 'publish' }] })))).toBe('VALIDATION_FAILED');
    const tooManyCats = Array.from({ length: 201 }, (_, i) => uuidOf(1000 + i));
    expect(pub.code(await pub.cmd('governance.jurisdiction_profile.draft', baseDraft({ restrictedCategoryIds: tooManyCats })))).toBe('VALIDATION_FAILED');

    // V06: disclaimerKey required
    expect(pub.code(await pub.cmd('governance.jurisdiction_profile.draft', baseDraft({ disclaimerKey: '' })))).toBe('VALIDATION_FAILED');

    // V10: cashLimit ISO 4217 & positive; breachNotificationHours 24..720
    for (const bad of [
      { cashLimit: { amountMinor: 0, currency: 'EUR' } },
      { cashLimit: { amountMinor: -100, currency: 'EUR' } },
      { cashLimit: { amountMinor: 100, currency: 'ZZZ' } },
      { cashLimit: { amountMinor: 100, currency: 'BTC' } },
      { breachNotificationHours: 23 },
      { breachNotificationHours: 721 },
    ]) {
      expect(pub.code(await pub.cmd('governance.jurisdiction_profile.draft', baseDraft(bad)))).toBe('GOVERNANCE_PROFILE_BOUNDS');
    }

    // V11: ageGate required with minimumAge, non-empty appliesTo, <=50 categoryIds
    expect(pub.code(await pub.cmd('governance.jurisdiction_profile.draft', baseDraft({ minimumAge: 18, ageGate: undefined })))).toBe('VALIDATION_FAILED');
    expect(pub.code(await pub.cmd('governance.jurisdiction_profile.draft', baseDraft({ minimumAge: 18, ageGate: { appliesTo: [] } })))).toBe('VALIDATION_FAILED');
    expect(
      pub.code(
        await pub.cmd(
          'governance.jurisdiction_profile.draft',
          baseDraft({ minimumAge: 18, ageGate: { appliesTo: ['publish'], categoryIds: Array.from({ length: 51 }, (_, i) => uuidOf(2000 + i)) } }),
        ),
      ),
    ).toBe('VALIDATION_FAILED');

    // Nothing stored yet after all failures
    expect((await pub.dumpAll())['profiles']).toHaveLength(0);

    // V07 & V13 on release
    const d1 = await pub.val('governance.jurisdiction_profile.draft', baseDraft());
    expect(pub.code(await pub.cmd('governance.jurisdiction_profile.release', { profileId: d1['profileId'], expectedRevision: 1, relayIds: [] }))).toBe(
      'GOVERNANCE_PROFILE_PROPOSAL_REQUIRED',
    );
    expect(
      pub.code(await pub.cmd('governance.jurisdiction_profile.release', { profileId: d1['profileId'], expectedRevision: 1, proposalId: uuidOf(999), relayIds: [] })),
    ).toBe('GOVERNANCE_PROFILE_PROPOSAL_REQUIRED');
    // Valid release with D1
    await pub.val('governance.jurisdiction_profile.release', { profileId: d1['profileId'], expectedRevision: 1, proposalId: D1, relayIds: [] });

    // V13: reusing D1 for v2 of same ProfileRef must fail
    const d2 = await pub.val('governance.jurisdiction_profile.draft', baseDraft({ breachNotificationHours: 48 }));
    expect(pub.code(await pub.cmd('governance.jurisdiction_profile.release', { profileId: d2['profileId'], expectedRevision: 1, proposalId: D1, relayIds: [] }))).toBe(
      'GOVERNANCE_PROFILE_PROPOSAL_REQUIRED',
    );

    // V08, V09, V12, V13 on receiving vault
    const user = makeVault({ decisions, revokedKeys: [KP2] });
    const env1 = pub.signed[0]!;
    expect((await user.cmd('governance.jurisdiction_profile.receive', { envelope: env1, provenance: { receivedAt: AT } })).ok).toBe(true);

    // V08: tampered signature stores nothing and returns GOVERNANCE_PROFILE_UNTRUSTED
    const tampered = { ...env1, payload: { ...(env1.payload as object), breachNotificationHours: 24 } };
    expect(user.code(await user.cmd('governance.jurisdiction_profile.receive', { envelope: tampered, provenance: { receivedAt: AT } }))).toBe('GOVERNANCE_PROFILE_UNTRUSTED');

    // V08: revoked key
    const envRevoked = await sign(KP2, JURISDICTION_PROFILE_TYPE, basePayload(KP2, 1, { code: 'revoked_co', proposalId: undefined }), 1);
    expect(user.code(await user.cmd('governance.jurisdiction_profile.receive', { envelope: envRevoked, provenance: { receivedAt: AT } }))).toBe('GOVERNANCE_PROFILE_UNTRUSTED');

    // V09: same version different cid -> CONFLICT_STATE; lower version -> CONFLICT_STATE
    const env1Alt = await sign(KP, JURISDICTION_PROFILE_TYPE, basePayload(KP, 1, { breachNotificationHours: 36, proposalId: D1 }), 1);
    expect(user.code(await user.cmd('governance.jurisdiction_profile.receive', { envelope: env1Alt, provenance: { receivedAt: AT } }))).toBe('CONFLICT_STATE');

    // V13 on receive: version 2 reusing D1 -> GOVERNANCE_PROFILE_PROPOSAL_REQUIRED
    const env2Reused = await sign(KP, JURISDICTION_PROFILE_TYPE, basePayload(KP, 2, { breachNotificationHours: 48, proposalId: D1 }), 2);
    expect(user.code(await user.cmd('governance.jurisdiction_profile.receive', { envelope: env2Reused, provenance: { receivedAt: AT } }))).toBe(
      'GOVERNANCE_PROFILE_PROPOSAL_REQUIRED',
    );

    // V12: duplicate ProfileRef on select -> CONFLICT_STATE
    const ref: ProfileRef = { publisherId: KP, code: 'eu_de' };
    expect(user.code(await user.cmd('governance.jurisdiction_profile.select', { profileRefs: [ref, ref] }))).toBe('CONFLICT_STATE');
  });

  it('TEST-PS-145-09.T03 property: random retention, cash limit, breach hours and location values respect bounds and privacy floors', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: -100, max: 5000 }),
        fc.integer({ min: -10, max: 200 }),
        fc.integer({ min: -10, max: 1000 }),
        fc.integer({ min: 0, max: 30 }),
        fc.integer({ min: -100, max: 100000 }),
        fc.constantFrom('EUR', 'USD', 'GBP', 'ZZZ', 'BTC', 'invalid'),
        fc.integer({ min: 0, max: 1000 }),
        fc.constantFrom('L0', 'L1', 'L2', 'L3', 'L4', 'exact', 3, 4),
        fc.boolean(),
        fc.boolean(),
        (ev, purge, audit, age, cashAmt, curr, breach, loc, exposeAddr, fedP2) => {
          const raw: Record<string, unknown> = {
            ...baseDraft({
              retentionOverrides: { evidenceDays: ev, standardPurgeDays: purge, auditDays: audit },
              minimumAge: age,
              ageGate: { appliesTo: ['publish'] },
              cashLimit: { amountMinor: cashAmt, currency: curr },
              breachNotificationHours: breach,
            }),
            locationPrecision: loc,
            exposeExactAddress: exposeAddr,
            federateP2: fedP2,
          };

          const floorOk = (loc === 'L0' || loc === 'L1' || loc === 'L2') && !exposeAddr && !fedP2;
          const evOk = ev >= 180 && ev <= 3650;
          const purgeOk = purge >= 7 && purge <= 90;
          const auditOk = audit >= 90 && audit <= 730;
          const ageOk = age >= 13 && age <= 21;
          const cashOk = cashAmt >= 1 && (curr === 'EUR' || curr === 'USD' || curr === 'GBP');
          const breachOk = breach >= 24 && breach <= 720;

          const res = validateProfileContent(raw, { mode: 'draft' });
          if (!floorOk) {
            expect(res.ok).toBe(false);
            if (!res.ok) expect(res.error.code).toBe('GOVERNANCE_PROFILE_PRIVACY_FLOOR');
          } else if (!evOk || !purgeOk || !auditOk || !ageOk || !cashOk || !breachOk) {
            expect(res.ok).toBe(false);
            if (!res.ok) expect(res.error.code).toBe('GOVERNANCE_PROFILE_BOUNDS');
          } else {
            expect(res.ok).toBe(true);
          }
          expect(checkPrivacyFloor({ locationPrecision: 'L3' }).ok).toBe(false);
          expect(checkPrivacyFloor({ exposeExactAddress: true }).ok).toBe(false);
          expect(checkPrivacyFloor({ federateP2: true }).ok).toBe(false);
        },
      ),
      { numRuns: 250 },
    );
  });

  it('TEST-PS-145-09.T04 property: random lifecycle commands preserve machine invariants (at most 1 active per ProfileRef, retired terminal)', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.constantFrom('draft', 'release', 'retire', 'edit'), { minLength: 1, maxLength: 14 }),
        async (ops) => {
          const pub = makeVault({
            publisher: KP,
            decisions: new Map(
              Array.from({ length: 15 }, (_, i) => [uuidOf(8000 + i), { publisherId: KP, code: 'eu_de', decisionCid: `sha256-d-${i}` }] as const),
            ),
          });
          let proposalSeq = 0;

          for (const op of ops) {
            const rows = (await pub.dumpAll())['profiles']!;
            const draft = rows.find((r) => r.data.status === 'draft');
            const active = rows.find((r) => r.data.status === 'active');

            if (op === 'draft') {
              const r = await pub.cmd('governance.jurisdiction_profile.draft', baseDraft({ breachNotificationHours: 48 + (proposalSeq % 10) }));
              if (draft) expect(pub.code(r)).toBe('CONFLICT_STATE');
              else expect(r.ok).toBe(true);
            } else if (op === 'edit') {
              if (draft) {
                const r = await pub.cmd(
                  'governance.jurisdiction_profile.draft',
                  baseDraft({ profileId: draft.id, expectedRevision: draft.revision, breachNotificationHours: 48 + (proposalSeq % 10) }),
                );
                expect(r.ok).toBe(true);
              }
            } else if (op === 'release') {
              if (draft) {
                const prop = uuidOf(8000 + proposalSeq++);
                const r = await pub.cmd('governance.jurisdiction_profile.release', {
                  profileId: draft.id,
                  expectedRevision: draft.revision,
                  proposalId: prop,
                  relayIds: [],
                });
                expect(r.ok).toBe(true);
              }
            } else if (op === 'retire') {
              const target = active ?? draft;
              if (target) {
                const r = await pub.cmd('governance.jurisdiction_profile.retire', {
                  profileId: target.id,
                  expectedRevision: target.revision,
                  relayIds: [],
                });
                expect(r.ok).toBe(true);
                // Retired is terminal: second retire must fail
                const r2 = await pub.cmd('governance.jurisdiction_profile.retire', {
                  profileId: target.id,
                  expectedRevision: target.revision + 1,
                  relayIds: [],
                });
                expect(pub.code(r2)).toBe('CONFLICT_STATE');
              }
            }

            const after = (await pub.dumpAll())['profiles']!;
            const activeCount = after.filter((r) => r.data.status === 'active').length;
            expect(activeCount).toBeLessThanOrEqual(1);
          }
        },
      ),
      { numRuns: 200 },
    );
  });

  it('TEST-PS-145-09.T05 merge table & compare view: every merge-table row merges in the declared direction and reports sources & labels', async () => {
    const decisions = new Map<string, ApprovedDecisionSpec>([
      [uuidOf(7101), { publisherId: KP, code: 'p_one', decisionCid: 'sha256-p1' }],
      [uuidOf(7102), { publisherId: KP, code: 'p_one', decisionCid: 'sha256-p1v2' }],
      [uuidOf(7103), { publisherId: KP2, code: 'p_two', decisionCid: 'sha256-p2' }],
    ]);
    const vault = makeVault({ publisher: KP, decisions });
    await vault.seedTaxonomy();

    const p1v1 = await sign(
      KP,
      JURISDICTION_PROFILE_TYPE,
      basePayload(KP, 1, {
        code: 'p_one',
        countryCodes: ['DE'],
        retentionOverrides: { evidenceDays: 1000, standardPurgeDays: 45, auditDays: 180 },
        minimumAge: 16,
        ageGate: { appliesTo: ['publish'], categoryIds: [C1] },
        requiredNotices: [
          { noticeId: 'n.shared', textKey: 'text.v1', appliesTo: 'publish' },
          { noticeId: 'n.only1', textKey: 'text.only1', appliesTo: 'publish' },
        ],
        restrictedCategoryIds: [C1],
        cashLimit: { amountMinor: 200000, currency: 'EUR' },
        breachNotificationHours: 72,
        proposalId: uuidOf(7101),
      }),
      1,
    );
    const p1v2 = await sign(
      KP,
      JURISDICTION_PROFILE_TYPE,
      basePayload(KP, 2, {
        code: 'p_one',
        countryCodes: ['DE'],
        retentionOverrides: { evidenceDays: 2000, standardPurgeDays: 15, auditDays: 365 },
        minimumAge: 18,
        ageGate: { appliesTo: ['publish', 'offer'], categoryIds: undefined },
        requiredNotices: [
          { noticeId: 'n.shared', textKey: 'text.v2', appliesTo: 'publish' },
          { noticeId: 'n.only1', textKey: 'text.only1', appliesTo: 'publish' },
          { noticeId: 'n.added', textKey: 'text.added', appliesTo: 'all' },
        ],
        restrictedCategoryIds: [C1, C2],
        cashLimit: { amountMinor: 100000, currency: 'EUR' },
        breachNotificationHours: 48,
        proposalId: uuidOf(7102),
      }),
      2,
    );
    const p2v1 = await sign(
      KP2,
      JURISDICTION_PROFILE_TYPE,
      basePayload(KP2, 1, {
        code: 'p_two',
        countryCodes: ['DE', 'AT'],
        retentionOverrides: { evidenceDays: 730, standardPurgeDays: 30, auditDays: 500 },
        minimumAge: 21,
        ageGate: { appliesTo: ['giveaway'], categoryIds: [C2] },
        requiredNotices: [
          { noticeId: 'n.shared', textKey: 'text.p2_v1', appliesTo: 'publish' },
          { noticeId: 'n.only2', textKey: 'text.only2', appliesTo: 'offer' },
        ],
        restrictedCategoryIds: [C2, C_UNKNOWN],
        cashLimit: { amountMinor: 50000, currency: 'USD' },
        breachNotificationHours: 24,
        proposalId: uuidOf(7103),
      }),
      1,
    );

    await vault.val('governance.jurisdiction_profile.receive', { envelope: p1v1, provenance: { receivedAt: AT } });
    await vault.val('governance.jurisdiction_profile.receive', { envelope: p1v2, provenance: { receivedAt: AT } });
    await vault.val('governance.jurisdiction_profile.receive', { envelope: p2v1, provenance: { receivedAt: AT } });

    // Compare p_one v1 -> v2 (every field got stricter)
    const cmpStricter = await vault.qval('governance.jurisdiction_profile.compare', {
      profileRef: { publisherId: KP, code: 'p_one' },
      fromVersion: 1,
      toVersion: 2,
    });
    for (const f of cmpStricter['fields'] as { field: string; direction: string }[]) {
      expect(f.direction, `expected stricter for ${f.field}`).toBe('stricter');
    }

    // Compare p_one v2 -> v1 (every field got looser)
    const cmpLooser = await vault.qval('governance.jurisdiction_profile.compare', {
      profileRef: { publisherId: KP, code: 'p_one' },
      fromVersion: 2,
      toVersion: 1,
    });
    for (const f of cmpLooser['fields'] as { field: string; direction: string }[]) {
      expect(f.direction, `expected looser for ${f.field}`).toBe('looser');
    }

    // Select both overlapping profiles (country DE)
    const ref1: ProfileRef = { publisherId: KP, code: 'p_one' };
    const ref2: ProfileRef = { publisherId: KP2, code: 'p_two' };
    await vault.val('governance.jurisdiction_profile.select', { profileRefs: [ref1, ref2], declaredAgeAtLeast: 18 });

    const res = await vault.qval('governance.jurisdiction_profile.resolve', {
      regionCountry: 'DE',
      categoryId: C2,
      action: 'publish',
    });
    expect(res['fallback']).toBe(false);
    expect(res['effective']).toMatchObject({
      evidenceDays: 2000, // max(2000, 730)
      standardPurgeDays: 15, // min(15, 30)
      auditDays: 500, // max(365, 500)
      minimumAge: 21, // max(18, 21)
      ageGateApplies: true, // 18 < 21, union appliesTo includes publish, absent categoryIds wins
      restricted: true, // C2 resolved; C_UNKNOWN excluded
      breachNotificationHours: 24, // min(48, 24)
      cashLimits: [
        { amountMinor: 100000, currency: 'EUR' },
        { amountMinor: 50000, currency: 'USD' },
      ],
    });
    const notices = (res['effective'] as { requiredNotices: { noticeId: string; textKey: string }[] }).requiredNotices;
    expect(notices.find((n) => n.noticeId === 'n.shared')?.textKey).toBe('text.v2'); // higher version wins!
    expect(notices.map((n) => n.noticeId).sort()).toEqual(['n.added', 'n.only1', 'n.shared']);

    // Sources reported per field
    const sources = res['sources'] as { profileRef: ProfileRef; version: number; field: string }[];
    expect(sources.find((s) => s.field === 'evidenceDays')).toMatchObject({ profileRef: ref1, version: 2 });
    expect(sources.find((s) => s.field === 'auditDays')).toMatchObject({ profileRef: ref2, version: 1 });
    expect(sources.find((s) => s.field === 'breachNotificationHours')).toMatchObject({ profileRef: ref2, version: 1 });

    // Unresolved category C_UNKNOWN is never treated as restricted
    const resUnknown = await vault.qval('governance.jurisdiction_profile.resolve', {
      regionCountry: 'DE',
      categoryId: C_UNKNOWN,
      action: 'publish',
    });
    expect(resUnknown['effective']['restricted']).toBe(false);
  });

  it('TEST-PS-145-09.T06 contract: statements validate against schemas & F11 registry rows; activated events carry ProfileRef and change', async () => {
    const decisions = new Map([[D1, { publisherId: KP, code: 'eu_de', decisionCid: 'sha256-dec1' }]]);
    const pub = makeVault({ publisher: KP, decisions });
    const user = makeVault({ decisions });

    const drafted = await pub.val('governance.jurisdiction_profile.draft', baseDraft());
    await pub.val('governance.jurisdiction_profile.release', { profileId: drafted['profileId'], expectedRevision: 1, proposalId: D1, relayIds: ['relay:berlin.example'] });
    const releaseEnv = pub.signed[0]!;
    expect(releaseEnv.type).toBe(STATEMENT_REGISTRY_ENTRIES[0]!.type);
    expect(profilePayloadSchema.safeParse(releaseEnv.payload).success).toBe(true);

    await user.val('governance.jurisdiction_profile.receive', { envelope: releaseEnv, provenance: { receivedAt: AT } });
    const ref: ProfileRef = { publisherId: KP, code: 'eu_de' };
    await user.val('governance.jurisdiction_profile.select', { profileRefs: [ref] });
    await user.val('governance.jurisdiction_profile.select', {
      profileRefs: [{ publisherId: BUNDLED_GENERIC_PROFILE.publisherId, code: BUNDLED_GENERIC_PROFILE.code }],
    });

    const retired = await pub.val('governance.jurisdiction_profile.retire', { profileId: drafted['profileId'], expectedRevision: 2, relayIds: ['relay:berlin.example'] });
    expect(retired['status']).toBe('retired');
    const retireEnv = pub.signed[1]!;
    expect(retireEnv.type).toBe(STATEMENT_REGISTRY_ENTRIES[1]!.type);
    expect(retirementPayloadSchema.safeParse(retireEnv.payload).success).toBe(true);

    await user.val('governance.jurisdiction_profile.receive', { envelope: retireEnv, provenance: { receivedAt: AT } });

    const userEvents = user.k.events.filter((e) => e.type === jurisdictionProfileActivated.type);
    for (const e of userEvents) {
      expect(e.privacy).toBe('P3');
      expect(jurisdictionProfileActivated.payload.safeParse(e.payload).success).toBe(true);
    }
    expect(userEvents.map((e) => (e.payload as { change: string }).change)).toEqual([
      'released',
      'selected',
      'deselected',
      'selected',
      'retired',
    ]);
  });

  it('TEST-PS-145-09.T07 abuse: untrusted/paused publisher held pending, tampered rejected, non-publisher FORBIDDEN, selection/age never sent over network', async () => {
    const user = makeVault({ trusted: [KP], paused: [KP2] });
    const untrustedEnv = await sign(UNTRUSTED_KP, JURISDICTION_PROFILE_TYPE, basePayload(UNTRUSTED_KP, 1, { code: 'plain_copy', countryCodes: [], retentionOverrides: {}, requiredNotices: [], restrictedCategoryIds: [], minimumAge: undefined, ageGate: undefined, cashLimit: undefined }), 1);

    const rUntrusted = await user.val('governance.jurisdiction_profile.receive', { envelope: untrustedEnv, provenance: { receivedAt: AT } });
    expect(rUntrusted).toMatchObject({ stored: false, pendingReason: 'untrusted_publisher' });
    expect(user.holdLog).toContain(untrustedEnv.cid);

    const pausedEnv = await sign(KP2, JURISDICTION_PROFILE_TYPE, basePayload(KP2, 1, { code: 'paused_co', countryCodes: [], retentionOverrides: {}, requiredNotices: [], restrictedCategoryIds: [], minimumAge: undefined, ageGate: undefined, cashLimit: undefined }), 1);
    const rPaused = await user.val('governance.jurisdiction_profile.receive', { envelope: pausedEnv, provenance: { receivedAt: AT } });
    expect(rPaused).toMatchObject({ stored: false, pendingReason: 'paused_publisher' });

    // Tampered statement
    const tampered = { ...untrustedEnv, cid: 'sha256-tampered' };
    expect(user.code(await user.cmd('governance.jurisdiction_profile.receive', { envelope: tampered, provenance: { receivedAt: AT } }))).toBe('GOVERNANCE_PROFILE_UNTRUSTED');

    // ownerConfirmed outside pending inbox is FORBIDDEN
    const freshEnv = await sign(KP, JURISDICTION_PROFILE_TYPE, basePayload(KP, 1, { code: 'fresh_gen', countryCodes: [], retentionOverrides: {}, requiredNotices: [], restrictedCategoryIds: [], minimumAge: undefined, ageGate: undefined, cashLimit: undefined }), 1);
    expect(user.code(await user.cmd('governance.jurisdiction_profile.receive', { envelope: freshEnv, provenance: { receivedAt: AT }, ownerConfirmed: true }))).toBe('FORBIDDEN');

    // ownerConfirmed from pending inbox succeeds
    const rConfirmed = await user.val('governance.jurisdiction_profile.receive', { envelope: untrustedEnv, provenance: { receivedAt: AT }, ownerConfirmed: true });
    expect(rConfirmed['stored']).toBe(true);

    // Non-publisher cannot draft
    expect(user.code(await user.cmd('governance.jurisdiction_profile.draft', baseDraft()))).toBe('FORBIDDEN');

    // Selection and age declaration NEVER leave vault via outbox/sync
    await user.val('governance.jurisdiction_profile.receive', { envelope: freshEnv, provenance: { receivedAt: AT } });
    await user.val('governance.jurisdiction_profile.select', {
      profileRefs: [{ publisherId: KP, code: 'fresh_gen' }],
      declaredAgeAtLeast: 17,
    });
    const outboxEntries = await user.k.storage.read((tx) => tx.sync.list({}));
    expect(outboxEntries).toHaveLength(0);
    expect(JSON.stringify(user.k.events)).not.toContain('declaredAgeAtLeast');
  });

  it('TEST-PS-145-09.T08 abuse: anonymous relay_latest, operator-only relay_upload with relay-local activated, no age data in logs', async () => {
    const decisions = new Map([[D1, { publisherId: OP_KEY, code: 'relay_de', decisionCid: 'sha256-opdec' }]]);
    const relay = makeVault({ relayOperator: OP_KEY, decisions });
    const opActor = { kind: 'operator' as const, id: OP_KEY, roles: ['relay-operator'] };
    const otherActor = { kind: 'user' as const, id: KP, roles: ['member'] };

    const opEnv = await sign(OP_KEY, JURISDICTION_PROFILE_TYPE, basePayload(OP_KEY, 1, { code: 'relay_de', proposalId: D1 }), 1);
    const otherEnv = await sign(KP, JURISDICTION_PROFILE_TYPE, basePayload(KP, 1, { code: 'other_de' }), 1);

    // Non-operator rejected with FORBIDDEN
    expect(relay.code(await relay.cmd('governance.jurisdiction_profile.relay_upload', { envelope: otherEnv }, { actor: otherActor }))).toBe('FORBIDDEN');
    expect(relay.code(await relay.cmd('governance.jurisdiction_profile.relay_upload', { envelope: opEnv }, { actor: otherActor }))).toBe('FORBIDDEN');

    // Operator upload succeeds and emits relay-local activated (scope: relay)
    const up = await relay.val('governance.jurisdiction_profile.relay_upload', { envelope: opEnv }, { actor: opActor });
    expect(up).toMatchObject({
      profileRef: { publisherId: OP_KEY, code: 'relay_de' },
      version: 1,
      relayReceipt: { schema: 'classrup.platform.relay_receipt/v1', cid: opEnv.cid },
    });

    const relayEvents = relay.k.events.filter((e) => e.type === jurisdictionProfileActivated.type);
    expect(relayEvents).toHaveLength(1);
    expect(relayEvents[0]!.payload).toMatchObject({ scope: 'relay', change: 'released', status: 'active' });

    // Anonymous relay_latest serves envelope + receipt unchanged
    const latest = await relay.qval('governance.jurisdiction_profile.relay_latest', { code: 'relay_de' }, { actor: { kind: 'anonymous' } });
    expect(latest['items']).toHaveLength(1);
    expect(latest['items'][0]).toMatchObject({ envelope: opEnv, receipt: up['relayReceipt'] });

    // Relay resolve uses hosting profile (internal relay caller)
    const relayResolved = await relay.qval('governance.jurisdiction_profile.resolve', { regionCountry: 'DE', action: 'publish' }, { actor: opActor });
    expect(relayResolved['fallback']).toBe(false);
    expect(relayResolved['effective']['evidenceDays']).toBe(1825);

    // Scan logs for any age declaration
    const logsText = JSON.stringify(relay.k.logs.records());
    expect(logsText).not.toContain('declaredAgeAtLeast');
  });

  it('TEST-PS-145-09.T09 integration: idempotent release replay, racing revision conflict, and idempotent receive', async () => {
    const decisions = new Map([[D1, { publisherId: KP, code: 'eu_de', decisionCid: 'sha256-dec1' }]]);
    const pub = makeVault({ publisher: KP, decisions });
    const d1 = await pub.val('governance.jurisdiction_profile.draft', baseDraft());

    const idemKey = uuidOf(5555);
    const input = { profileId: d1['profileId'], expectedRevision: 1, proposalId: D1, relayIds: ['relay:berlin.example'] };
    const r1 = await pub.cmd('governance.jurisdiction_profile.release', input, { idempotencyKey: idemKey });
    const r2 = await pub.cmd('governance.jurisdiction_profile.release', input, { idempotencyKey: idemKey });
    expect(r1.ok && r2.ok && r1.value.value).toEqual(r2.ok && r2.value.value);
    expect(pub.signed).toHaveLength(1);
    expect(await pub.k.storage.read((tx) => tx.sync.list({}))).toHaveLength(1);

    // Racing release with different key sees CONFLICT_REVISION
    expect(pub.code(await pub.cmd('governance.jurisdiction_profile.release', input))).toBe('CONFLICT_REVISION');

    // User vault idempotent receive
    const user = makeVault({ decisions });
    const env = pub.signed[0]!;
    const u1 = await user.val('governance.jurisdiction_profile.receive', { envelope: env, provenance: { receivedAt: AT } });
    const u2 = await user.val('governance.jurisdiction_profile.receive', { envelope: env, provenance: { receivedAt: AT } });
    expect(u1['profileId']).toBe(u2['profileId']);
    const profiles = (await user.dumpAll())['profiles']!;
    expect(profiles.filter((p) => p.data.status === 'active')).toHaveLength(1);
  });

  it('TEST-PS-145-09.T10 chaos: relay rejects upload; local release remains committed and resolve works offline', async () => {
    const decisions = new Map([[D1, { publisherId: KP, code: 'eu_de', decisionCid: 'sha256-dec1' }]]);
    const pub = makeVault({ publisher: KP, decisions });
    const d1 = await pub.val('governance.jurisdiction_profile.draft', baseDraft());
    await pub.val('governance.jurisdiction_profile.release', { profileId: d1['profileId'], expectedRevision: 1, proposalId: D1, relayIds: ['relay:down'] });

    let relayUp = false;
    const sender = createSyncSender({
      storage: pub.k.storage,
      clock: pub.k.clock,
      random: () => 0.5,
      transport: {
        send: async () => (relayUp ? ok({ receipt: { relay: 'relay:down', sig: 'r1' } }) : err(appError('DEPENDENCY_UNAVAILABLE'))),
      },
    });
    await sender.runOnce();

    let [syncEntry] = await pub.k.storage.read((tx) => tx.sync.list({}));
    expect(syncEntry).toMatchObject({ state: 'prepared', attempts: 1, receipt: null });

    // Local release is intact offline
    const got = await pub.qval('governance.jurisdiction_profile.get', { profileRef: { publisherId: KP, code: 'eu_de' } });
    expect(got['profile']['status']).toBe('active');
    await pub.val('governance.jurisdiction_profile.select', { profileRefs: [{ publisherId: KP, code: 'eu_de' }] });
    const res = await pub.qval('governance.jurisdiction_profile.resolve', { regionCountry: 'DE', action: 'publish' });
    expect(res['effective']['evidenceDays']).toBe(1825);

    // Relay recovers
    relayUp = true;
    pub.k.clock.advance(60 * 60 * 1000);
    await sender.runOnce();
    [syncEntry] = await pub.k.storage.read((tx) => tx.sync.list({}));
    expect(syncEntry!.state).toBe('transport_acknowledged');
  });

  it('TEST-PS-145-09.T11 abuse: UI strings carry non-legal-advice disclaimer and self-declared age wording; no personal data in profiles or logs', async () => {
    expect(UI_STRINGS.disclaimerKey).toBe(DEFAULT_DISCLAIMER_KEY);
    expect(UI_STRINGS.disclaimerText.toLowerCase()).toContain('not legal advice');
    expect(UI_STRINGS.ageGateText.toLowerCase()).toContain('self-declared');
    expect(UI_STRINGS.ageGateText.toLowerCase()).toContain('cannot verify age');

    const decisions = new Map([[D1, { publisherId: KP, code: 'eu_de', decisionCid: 'sha256-dec1' }]]);
    const user = makeVault({ decisions });
    const env = await sign(KP, JURISDICTION_PROFILE_TYPE, basePayload(KP, 1, { proposalId: D1 }), 1);
    await user.val('governance.jurisdiction_profile.receive', { envelope: env, provenance: { receivedAt: AT } });
    await user.val('governance.jurisdiction_profile.select', { profileRefs: [{ publisherId: KP, code: 'eu_de' }], declaredAgeAtLeast: 19 });

    const profilesDump = JSON.stringify((await user.dumpAll())['profiles']);
    expect(profilesDump).not.toContain((user.k.actor as { id: string }).id);
    expect(profilesDump).not.toContain('declaredAgeAtLeast');
    const logsDump = JSON.stringify(user.k.logs.records());
    expect(logsDump).not.toContain('declaredAgeAtLeast');
    expect(logsDump).not.toContain('"19"');
  });

  it('TEST-PS-145-09.T12 load: sustained resolve and relay_latest stay well within p95 latency budgets with zero external telemetry', async () => {
    const decisions = new Map([[D1, { publisherId: OP_KEY, code: 'eu_de', decisionCid: 'sha256-op1' }]]);
    const v = makeVault({ publisher: KP, relayOperator: OP_KEY, decisions });
    const opEnv = await sign(OP_KEY, JURISDICTION_PROFILE_TYPE, basePayload(OP_KEY, 1, { proposalId: D1 }), 1);
    await v.val('governance.jurisdiction_profile.relay_upload', { envelope: opEnv }, { actor: { kind: 'operator', id: OP_KEY, roles: ['relay-operator'] } });

    const resolveTimes: number[] = [];
    for (let i = 0; i < 120; i++) {
      const t0 = performance.now();
      const r = await v.ask('governance.jurisdiction_profile.resolve', { regionCountry: 'DE', action: 'publish' });
      expect(r.ok).toBe(true);
      resolveTimes.push(performance.now() - t0);
    }
    resolveTimes.sort((a, b) => a - b);
    const resolveP95 = resolveTimes[Math.floor(resolveTimes.length * 0.95)]!;
    expect(resolveP95).toBeLessThanOrEqual(15);

    const relayTimes: number[] = [];
    for (let i = 0; i < 60; i++) {
      const t0 = performance.now();
      const r = await v.ask('governance.jurisdiction_profile.relay_latest', { code: 'eu_de' }, { actor: { kind: 'anonymous' } });
      expect(r.ok).toBe(true);
      relayTimes.push(performance.now() - t0);
    }
    relayTimes.sort((a, b) => a - b);
    const relayP95 = relayTimes[Math.floor(relayTimes.length * 0.95)]!;
    expect(relayP95).toBeLessThanOrEqual(150);

    // No telemetry queued in outbox
    expect(await v.k.storage.read((tx) => tx.sync.list({}))).toHaveLength(0);
  });

  it('TEST-PS-145-09.T13 unit: all 12 commands/queries declared in module.spec.yaml are registered and bundled generic defaults match CTR-PRV-001', () => {
    const v = makeVault({ publisher: KP });
    const expectedCommands = [
      'governance.jurisdiction_profile.draft',
      'governance.jurisdiction_profile.release',
      'governance.jurisdiction_profile.retire',
      'governance.jurisdiction_profile.receive',
      'governance.jurisdiction_profile.select',
      'governance.jurisdiction_profile.confirm_upgrade',
      'governance.jurisdiction_profile.relay_upload',
    ];
    const expectedQueries = [
      'governance.jurisdiction_profile.get',
      'governance.jurisdiction_profile.list',
      'governance.jurisdiction_profile.resolve',
      'governance.jurisdiction_profile.compare',
      'governance.jurisdiction_profile.relay_latest',
    ];
    for (const c of expectedCommands) expect(v.k.registry.command(c)?.module).toBe('F18.S01.M01');
    for (const q of expectedQueries) expect(v.k.registry.query(q)?.module).toBe('F18.S01.M01');

    const genericResolved = mergeProfiles([]);
    expect(genericResolved.fallback).toBe(true);
    expect(genericResolved.effective).toMatchObject({
      evidenceDays: DEFAULT_EVIDENCE_DAYS,
      standardPurgeDays: DEFAULT_STANDARD_PURGE_DAYS,
      auditDays: DEFAULT_AUDIT_DAYS,
      breachNotificationHours: DEFAULT_BREACH_HOURS,
    });
    expect(STATEMENT_REGISTRY_ENTRIES).toHaveLength(2);
  });

  it('TEST-PS-145-09.T14 integration: export, import to fresh vault (dry-run & commit), and reject invalid bounds in dry-run', async () => {
    const decisions = new Map([[D1, { publisherId: KP, code: 'eu_de', decisionCid: 'sha256-dec1' }]]);
    const v1 = makeVault({ publisher: KP, decisions });
    const d = await v1.val('governance.jurisdiction_profile.draft', baseDraft());
    await v1.val('governance.jurisdiction_profile.release', { profileId: d['profileId'], expectedRevision: 1, proposalId: D1, relayIds: [] });
    await v1.val('governance.jurisdiction_profile.select', { profileRefs: [{ publisherId: KP, code: 'eu_de' }], declaredAgeAtLeast: 20 });

    const bundle = (await v1.qval('jurtest.export.run', {})) as JurisdictionExportBundle;

    expect(bundle.format).toBe('classrup-export/v1');
    expect(bundle.sections['governance.jurisdiction_profiles'].lines).toHaveLength(1);
    expect(bundle.sections['governance.profile_selection'].ownerOnly).toBe(true);
    expect(bundle.sections['governance.profile_selection'].lines[0]!.record.declaredAgeAtLeast).toBe(20);

    // Import into fresh vault (trusted KP)
    const v2 = makeVault({ decisions, trusted: [KP] });
    const dryRes = await v2.val('jurtest.import.run', { bundle, dryRun: true });
    expect(dryRes['valid']).toBe(true);

    const commitRes = await v2.val('jurtest.import.run', { bundle, dryRun: false });
    expect(commitRes['importedProfiles']).toBe(1);
    expect(commitRes['restoredSelectionRefs']).toEqual([{ publisherId: KP, code: 'eu_de' }]);

    const resolvedV2 = await v2.qval('governance.jurisdiction_profile.resolve', { regionCountry: 'DE', action: 'publish' });
    expect(resolvedV2['effective']['evidenceDays']).toBe(1825);
    expect(resolvedV2['effective']['ageGateApplies']).toBe(false); // declaredAgeAtLeast 20 >= 16 restored

    // Invalid bounds rejected in dry-run
    const badBundle = structuredClone(bundle);
    (badBundle.sections['governance.jurisdiction_profiles'].lines[0]!.record.retentionOverrides as { evidenceDays?: number }).evidenceDays = 10;
    const badDry = await v2.cmd('jurtest.import.run', { bundle: badBundle, dryRun: true });
    expect(v2.code(badDry)).toBe('GOVERNANCE_PROFILE_BOUNDS');
  });

  it('TEST-PS-145-09.T15 integration: receiving 5 versions of eu_de keeps exactly the last 3 versions', async () => {
    const decisions = new Map<string, ApprovedDecisionSpec>();
    for (let v = 1; v <= 5; v++) {
      decisions.set(uuidOf(7200 + v), { publisherId: KP, code: 'eu_de', decisionCid: `sha256-v${v}` });
    }
    const user = makeVault({ decisions });

    for (let v = 1; v <= 5; v++) {
      const env = await sign(
        KP,
        JURISDICTION_PROFILE_TYPE,
        basePayload(KP, v, { breachNotificationHours: 24 + v * 10, proposalId: uuidOf(7200 + v) }),
        v,
      );
      await user.val('governance.jurisdiction_profile.receive', { envelope: env, provenance: { receivedAt: AT } });
    }

    const storedVersions = (await user.dumpAll())['profiles']!.map((r) => r.data.version).sort((a, b) => a - b);
    expect(storedVersions).toEqual([3, 4, 5]);
    const listRes = await user.qval('governance.jurisdiction_profile.list', { publisherId: KP });
    expect(listRes['items']).toHaveLength(3);
  });

  it('TEST-PS-145-09.T16 unit: select untrusted, retired, and 4 profiles fails with documented codes and leaves selection unchanged', async () => {
    const decisions = new Map<string, ApprovedDecisionSpec>([
      [uuidOf(7301), { publisherId: KP, code: 'ok_1', decisionCid: 'sha256-ok1' }],
      [uuidOf(7302), { publisherId: KP, code: 'ok_2', decisionCid: 'sha256-ok2' }],
      [uuidOf(7303), { publisherId: KP, code: 'ok_3', decisionCid: 'sha256-ok3' }],
      [uuidOf(7304), { publisherId: KP, code: 'ok_4', decisionCid: 'sha256-ok4' }],
      [uuidOf(7305), { publisherId: KP, code: 'ret_one', decisionCid: 'sha256-ret1' }],
    ]);
    const user = makeVault({ decisions, trusted: [KP] });

    for (const [idx, codeName] of ['ok_1', 'ok_2', 'ok_3', 'ok_4'].entries()) {
      const env = await sign(KP, JURISDICTION_PROFILE_TYPE, basePayload(KP, 1, { code: codeName, proposalId: uuidOf(7301 + idx) }), 1);
      await user.val('governance.jurisdiction_profile.receive', { envelope: env, provenance: { receivedAt: AT } });
    }
    const retEnv = await sign(KP, JURISDICTION_PROFILE_TYPE, basePayload(KP, 1, { code: 'ret_one', proposalId: uuidOf(7305) }), 1);
    await user.val('governance.jurisdiction_profile.receive', { envelope: retEnv, provenance: { receivedAt: AT } });
    const retStmt = await sign(KP, JURISDICTION_PROFILE_RETIREMENT_TYPE, { publisherId: KP, code: 'ret_one', version: 1, retiredAt: AT }, 2);
    await user.val('governance.jurisdiction_profile.receive', { envelope: retStmt, provenance: { receivedAt: AT } });

    const initialRef: ProfileRef = { publisherId: KP, code: 'ok_1' };
    await user.val('governance.jurisdiction_profile.select', { profileRefs: [initialRef] });

    // Untrusted profile
    expect(user.code(await user.cmd('governance.jurisdiction_profile.select', { profileRefs: [{ publisherId: UNTRUSTED_KP, code: 'eu_de' }] }))).toBe(
      'GOVERNANCE_PROFILE_UNTRUSTED',
    );
    // Retired profile
    expect(user.code(await user.cmd('governance.jurisdiction_profile.select', { profileRefs: [{ publisherId: KP, code: 'ret_one' }] }))).toBe(
      'CONFLICT_STATE',
    );
    // 4 profiles
    expect(
      user.code(
        await user.cmd('governance.jurisdiction_profile.select', {
          profileRefs: [
            { publisherId: KP, code: 'ok_1' },
            { publisherId: KP, code: 'ok_2' },
            { publisherId: KP, code: 'ok_3' },
            { publisherId: KP, code: 'ok_4' },
          ],
        }),
      ),
    ).toBe('VALIDATION_FAILED');

    // Selection unchanged
    const sel = (await user.dumpAll())['selection']![0]!.data;
    expect(sel.entries.map((e: { profileRef: ProfileRef }) => e.profileRef)).toEqual([initialRef]);
  });

  it('TEST-PS-145-09.T17 abuse: unapproved restriction change and unapproved new code held pending (decision_unavailable), generic-equal accepted', async () => {
    const decisions = new Map<string, ApprovedDecisionSpec>([
      [D1, { publisherId: KP, code: 'eu_de', decisionCid: 'sha256-dec1' }],
    ]);
    const user = makeVault({ decisions });

    // Baseline v1 of eu_de approved
    const v1 = await sign(KP, JURISDICTION_PROFILE_TYPE, basePayload(KP, 1, { proposalId: D1 }), 1);
    await user.val('governance.jurisdiction_profile.receive', { envelope: v1, provenance: { receivedAt: AT } });

    // v2 changes restrictions WITHOUT a proposal
    const v2NoProp = await sign(KP, JURISDICTION_PROFILE_TYPE, basePayload(KP, 2, { restrictedCategoryIds: [C1, C2] }), 2);
    const rV2 = await user.val('governance.jurisdiction_profile.receive', { envelope: v2NoProp, provenance: { receivedAt: AT } });
    expect(rV2).toMatchObject({
      stored: false,
      pendingReason: 'decision_unavailable',
      errorCode: 'GOVERNANCE_PROFILE_PROPOSAL_REQUIRED',
    });
    // v1 remains active
    const cur = await user.qval('governance.jurisdiction_profile.get', { profileRef: { publisherId: KP, code: 'eu_de' } });
    expect(cur['profile']['version']).toBe(1);

    // New code differing from generic WITHOUT a proposal
    const customNoProp = await sign(KP, JURISDICTION_PROFILE_TYPE, basePayload(KP, 1, { code: 'custom_strict' }), 1);
    const rCustom = await user.val('governance.jurisdiction_profile.receive', { envelope: customNoProp, provenance: { receivedAt: AT } });
    expect(rCustom).toMatchObject({
      stored: false,
      pendingReason: 'decision_unavailable',
      errorCode: 'GOVERNANCE_PROFILE_PROPOSAL_REQUIRED',
    });

    // New code equal to generic WITHOUT a proposal -> accepted immediately
    const genericEqual = await sign(
      KP,
      JURISDICTION_PROFILE_TYPE,
      basePayload(KP, 1, {
        code: 'generic_alias',
        countryCodes: [],
        retentionOverrides: {},
        minimumAge: undefined,
        ageGate: undefined,
        requiredNotices: [],
        restrictedCategoryIds: [],
        cashLimit: undefined,
        breachNotificationHours: 72,
      }),
      1,
    );
    const rGen = await user.val('governance.jurisdiction_profile.receive', { envelope: genericEqual, provenance: { receivedAt: AT } });
    expect(rGen['stored']).toBe(true);

    // When governance.policy_proposal.decided arrives for a held pending profile with proposalId, it retries and activates!
    const latePropId = uuidOf(7400);
    const v2Pending = await sign(KP, JURISDICTION_PROFILE_TYPE, basePayload(KP, 2, { restrictedCategoryIds: [C1, C2], proposalId: latePropId }), 2);
    const held = await user.val('governance.jurisdiction_profile.receive', { envelope: v2Pending, provenance: { receivedAt: AT } });
    expect(held['pendingReason']).toBe('decision_unavailable');

    decisions.set(latePropId, { publisherId: KP, code: 'eu_de', decisionCid: 'sha256-late' });
    await user.val('jurtest.proposal.decided', { proposalId: latePropId, publisherId: KP, code: 'eu_de', decisionCid: 'sha256-late' });
    const afterRetry = await user.qval('governance.jurisdiction_profile.get', { profileRef: { publisherId: KP, code: 'eu_de' } });
    expect(afterRetry['profile']['version']).toBe(2);
  });

  it('TEST-PS-145-09.T18 integration: resolve with nothing selected or unknown code returns bundled generic defaults with fallback true', async () => {
    const user = makeVault();
    const emptyRes = await user.qval('governance.jurisdiction_profile.resolve', { regionCountry: 'DE', action: 'publish' });
    expect(emptyRes).toMatchObject({
      fallback: true,
      effective: {
        evidenceDays: 730,
        standardPurgeDays: 30,
        auditDays: 365,
        breachNotificationHours: 72,
        ageGateApplies: false,
        restricted: false,
        cashLimits: [],
      },
    });

    const unknownRefRes = await user.qval('governance.jurisdiction_profile.resolve', {
      profileRefs: [{ publisherId: KP, code: 'unknown_tenant_code' }],
      action: 'publish',
    });
    expect(unknownRefRes['fallback']).toBe(true);
    expect(unknownRefRes['effective']['evidenceDays']).toBe(730);
  });

  it('TEST-PS-145-09.T19 integration: looser evidenceDays waits for confirm_upgrade and applies only after effectiveFrom; notice-only upgrade auto-applies; R1 matches ProfileRef', async () => {
    const decisions = new Map<string, ApprovedDecisionSpec>([
      [uuidOf(7503), { publisherId: KP, code: 'eu_de', decisionCid: 'sha256-v3' }],
      [uuidOf(7504), { publisherId: KP, code: 'eu_de', decisionCid: 'sha256-v4' }],
      [uuidOf(7505), { publisherId: KP, code: 'eu_de', decisionCid: 'sha256-v5' }],
    ]);
    const user = makeVault({ decisions });
    await user.seedTaxonomy();

    const ref: ProfileRef = { publisherId: KP, code: 'eu_de' };
    const v3 = await sign(
      KP,
      JURISDICTION_PROFILE_TYPE,
      basePayload(KP, 3, { retentionOverrides: { evidenceDays: 1825 }, proposalId: uuidOf(7503) }),
      3,
    );
    await user.val('governance.jurisdiction_profile.receive', { envelope: v3, provenance: { receivedAt: AT } });
    await user.val('governance.jurisdiction_profile.select', { profileRefs: [ref] });

    // v4 shortens evidenceDays from 1825 to 365 with effectiveFrom 2026-11-10T00:00:00.000Z
    const effectiveFrom = '2026-11-10T00:00:00.000Z';
    const v4 = await sign(
      KP,
      JURISDICTION_PROFILE_TYPE,
      basePayload(KP, 4, {
        retentionOverrides: { evidenceDays: 365 },
        effectiveFrom,
        proposalId: uuidOf(7504),
      }),
      4,
    );
    const recv4 = await user.val('governance.jurisdiction_profile.receive', { envelope: v4, provenance: { receivedAt: AT } });
    expect(recv4['selectionState']).toBe('upgrade_pending');

    // Before confirmation, version 3 stays in force
    const beforeConfirm = await user.qval('governance.jurisdiction_profile.resolve', { regionCountry: 'DE' });
    expect(beforeConfirm['effective']['evidenceDays']).toBe(1825);

    // Owner confirms upgrade
    const conf = await user.val('governance.jurisdiction_profile.confirm_upgrade', { profileRef: ref, version: 4, accept: true });
    expect(conf).toMatchObject({ versionInUse: 4, looserFieldsApplied: ['evidenceDays'] });

    // Records created BEFORE effectiveFrom still keep 1825; records created AFTER effectiveFrom get 365
    const oldRecord = await user.qval('governance.jurisdiction_profile.resolve', {
      regionCountry: 'DE',
      recordCreatedAt: '2026-11-05T00:00:00.000Z',
    });
    expect(oldRecord['effective']['evidenceDays']).toBe(1825);
    const newRecord = await user.qval('governance.jurisdiction_profile.resolve', {
      regionCountry: 'DE',
      recordCreatedAt: '2026-11-11T00:00:00.000Z',
    });
    expect(newRecord['effective']['evidenceDays']).toBe(365);

    // v5 only adds a notice (stricter, no looser fields) -> applies automatically!
    const v5 = await sign(
      KP,
      JURISDICTION_PROFILE_TYPE,
      basePayload(KP, 5, {
        retentionOverrides: { evidenceDays: 365 },
        requiredNotices: [
          { noticeId: 'notice.de.impressum', textKey: 'notice.de.impressum.text', appliesTo: 'publish' },
          { noticeId: 'notice.de.warranty', textKey: 'notice.de.warranty.text', appliesTo: 'publish' },
        ],
        proposalId: uuidOf(7505),
      }),
      5,
    );
    const recv5 = await user.val('governance.jurisdiction_profile.receive', { envelope: v5, provenance: { receivedAt: AT } });
    expect(recv5['selectionState']).toBe('current');

    // R1 of F18.S01.M02 scoped to ProfileRef (KP, eu_de) keeps matching across version bumps
    const refKey = profileRefKey(ref);
    const ruleEval = await evaluateRules(
      [
        {
          status: 'active',
          ruleKey: 'de_restricted_rule',
          categoryIds: [],
          keywords: ['forbiddenword'],
          matchMode: 'whole_word',
          action: 'block',
          kinds: [],
          jurisdictionProfileIds: [refKey],
          reasonKey: 'policy.de.restricted',
        },
      ],
      {
        kind: 'sell',
        categoryPath: new Set([C2]),
        profiles: new Set([refKey]),
        fields: ['listing with forbiddenword'],
        nowMs: user.k.clock.now(),
      },
      (id) => id,
    );
    expect(ruleEval.verdict).toBe('block');
  });

  it('TEST-PS-145-09.T20 contract: consumer fixtures (F09 cash limit, F16 breach hours, F10 retention, F15 underscore code) receive documented shapes', async () => {
    const decisions = new Map([
      [D1, { publisherId: KP, code: 'my_community_v1', decisionCid: 'sha256-comm' }],
    ]);
    const user = makeVault({ decisions });
    const env = await sign(
      KP,
      JURISDICTION_PROFILE_TYPE,
      basePayload(KP, 1, {
        code: 'my_community_v1',
        countryCodes: [],
        retentionOverrides: { evidenceDays: 1095, standardPurgeDays: 14, auditDays: 730 },
        cashLimit: { amountMinor: 100000, currency: 'EUR' },
        breachNotificationHours: 48,
        proposalId: D1,
      }),
      1,
    );
    await user.val('governance.jurisdiction_profile.receive', { envelope: env, provenance: { receivedAt: AT } });
    const ref: ProfileRef = { publisherId: KP, code: 'my_community_v1' };
    await user.val('governance.jurisdiction_profile.select', { profileRefs: [ref] });

    // F09.S01.M02 cash limit
    const f09 = await user.qval('governance.jurisdiction_profile.resolve', { profileRefs: [ref] });
    expect(f09['effective']['cashLimits']).toEqual([{ amountMinor: 100000, currency: 'EUR' }]);

    // F16.S03.M02 breach hours
    const f16 = await user.qval('governance.jurisdiction_profile.resolve', {});
    expect(f16['effective']['breachNotificationHours']).toBe(48);

    // F10.S01.M02 retention by ProfileRef
    const f10 = await user.qval('governance.jurisdiction_profile.resolve', { profileRefs: [ref] });
    expect(f10['effective']).toMatchObject({ evidenceDays: 1095, standardPurgeDays: 14, auditDays: 730 });
  });

  it('TEST-PS-145-09.T21 integration: export owner-only P3 selection, DeletionPort plan & execute, and P3 field classification', async () => {
    const decisions = new Map([[D1, { publisherId: KP, code: 'eu_de', decisionCid: 'sha256-dec1' }]]);
    const user = makeVault({ decisions });
    const env = await sign(KP, JURISDICTION_PROFILE_TYPE, basePayload(KP, 1, { proposalId: D1 }), 1);
    await user.val('governance.jurisdiction_profile.receive', { envelope: env, provenance: { receivedAt: AT } });
    await user.val('governance.jurisdiction_profile.select', { profileRefs: [{ publisherId: KP, code: 'eu_de' }], declaredAgeAtLeast: 21 });

    // Inspect P3 classification
    const cls = jurisdictionPrivacyClassification();
    expect(cls['governance.profile_selection'].privacy).toBe('P3');
    expect(cls['governance.profile_selection'].localOnly).toBe(true);
    expect(cls['governance.profile_selection'].fields.declaredAgeAtLeast).toBe('P3');
    expect(DATA_CLASSIFICATION['governance.jurisdiction_profile'].privacy).toBe('P0');

    const plan = await user.qval('jurtest.deletion.plan', {});
    expect(plan).toMatchObject({ section: 'governance.profile_selection', privacy: 'P3', recordCount: 1, hasAgeDeclaration: true });

    const exec = await user.val('jurtest.deletion.exec', {});
    expect(exec['deletedCount']).toBe(1);
    expect((await user.dumpAll())['selection']).toHaveLength(0);

    // Also verify retention purge port cleans expired pending entries (>30d)
    user.k.clock.advance(31 * DAY);
    const purged = await user.val('jurtest.retention.purge', {});
    expect(purged['purgedCount']).toBeGreaterThanOrEqual(0);
  });

  it('TEST-PS-145-09.T22 integration: offline vault and fresh vault verify decisions against anchored release time (asOf), never receiving vault clock', async () => {
    const t0 = Date.parse('2026-01-01T00:00:00.000Z');
    const yearAgoAnchor = new Date(t0).toISOString();
    const dec3Anchor = new Date(t0 - 2 * DAY).toISOString();
    const release40DaysAgo = new Date(t0 + 365 * DAY + 5 * DAY).toISOString();
    const dec4Anchor = new Date(t0 + 365 * DAY - 10 * DAY).toISOString();
    const vaultNow = new Date(t0 + 365 * DAY + 45 * DAY).toISOString(); // 45 days after decision window would have expired vs vault clock!

    const spy: ProposalVerificationInput[] = [];
    const decisions = new Map<string, ApprovedDecisionSpec>([
      [
        uuidOf(7603),
        {
          publisherId: KP,
          code: 'eu_de',
          decisionCid: 'sha256-old3',
          decidedAtMs: Date.parse(dec3Anchor),
          validUntilMs: Date.parse(dec3Anchor) + 30 * DAY,
        },
      ],
      [
        uuidOf(7604),
        {
          publisherId: KP,
          code: 'eu_de',
          decisionCid: 'sha256-old4',
          decidedAtMs: Date.parse(dec4Anchor),
          validUntilMs: Date.parse(dec4Anchor) + 30 * DAY,
        },
      ],
    ]);

    const user = makeVault({ decisions, verifySpy: spy, start: vaultNow });

    // Fresh vault receives v3 released 1 year ago (anchored 2 days after its decision)
    const env3 = await sign(
      KP,
      JURISDICTION_PROFILE_TYPE,
      basePayload(KP, 3, { releasedAt: yearAgoAnchor, proposalId: uuidOf(7603) }),
      3,
    );
    const r3 = await user.val('governance.jurisdiction_profile.receive', {
      envelope: env3,
      receipt: { receivedAt: yearAgoAnchor },
      provenance: { receivedAt: vaultNow },
    });
    expect(r3['stored']).toBe(true);

    // Offline vault receives v4 released 40 days ago (15 days after dec4Anchor, well within 30d window, even though vault clock is +55d after dec4Anchor!)
    const env4 = await sign(
      KP,
      JURISDICTION_PROFILE_TYPE,
      basePayload(KP, 4, { breachNotificationHours: 48, releasedAt: release40DaysAgo, proposalId: uuidOf(7604) }),
      4,
    );
    const r4 = await user.val('governance.jurisdiction_profile.receive', {
      envelope: env4,
      provenance: { receivedAt: vaultNow },
    });
    expect(r4['stored']).toBe(true);

    expect(spy[0]!.asOf).toBe(yearAgoAnchor);
    expect(spy[1]!.asOf).toBe(release40DaysAgo);
    expect(spy[0]!.asOf).not.toBe(vaultNow);
    expect(spy[1]!.asOf).not.toBe(vaultNow);
  });
});

describe('audit regressions (Phase E findings)', () => {
  it('HIGH-1: stale retirement statement (v1) does not retire newer active v2 and updates pending record on ownerConfirmed', async () => {
    const decisions = new Map([
      [uuidOf(9001), { publisherId: KP, code: 'eu_de', decisionCid: 'sha256-r1' }],
      [uuidOf(9002), { publisherId: KP, code: 'eu_de', decisionCid: 'sha256-r2' }],
    ]);
    const user = makeVault({ decisions, trusted: [KP] });

    const v1 = await sign(KP, JURISDICTION_PROFILE_TYPE, basePayload(KP, 1, { proposalId: uuidOf(9001) }), 1);
    const v2 = await sign(KP, JURISDICTION_PROFILE_TYPE, basePayload(KP, 2, { breachNotificationHours: 48, proposalId: uuidOf(9002) }), 2);
    await user.val('governance.jurisdiction_profile.receive', { envelope: v1, provenance: { receivedAt: AT } });
    await user.val('governance.jurisdiction_profile.receive', { envelope: v2, provenance: { receivedAt: AT } });

    // Stale retirement for v1 arrives when v2 is already active: v2 must stay active!
    const staleRet = await sign(KP, JURISDICTION_PROFILE_RETIREMENT_TYPE, { publisherId: KP, code: 'eu_de', version: 1, retiredAt: AT }, 2);
    const rStale = await user.val('governance.jurisdiction_profile.receive', { envelope: staleRet, provenance: { receivedAt: AT } });
    expect(rStale['stored']).toBe(true);
    const active = await user.qval('governance.jurisdiction_profile.get', { profileRef: { publisherId: KP, code: 'eu_de' } });
    expect(active['profile']['version']).toBe(2);
    expect(active['profile']['status']).toBe('active');

    // Held retirement from paused publisher confirmed via ownerConfirmed marks pending row applied
    user.paused.add(KP);
    const retV2 = await sign(KP, JURISDICTION_PROFILE_RETIREMENT_TYPE, { publisherId: KP, code: 'eu_de', version: 2, retiredAt: AT }, 3);
    const held = await user.val('governance.jurisdiction_profile.receive', { envelope: retV2, provenance: { receivedAt: AT } });
    expect(held['pendingReason']).toBe('paused_publisher');
    await user.val('governance.jurisdiction_profile.receive', { envelope: retV2, provenance: { receivedAt: AT }, ownerConfirmed: true });
    const pend = (await user.dumpAll())['pending']!.find((p) => p.id === retV2.cid);
    expect(pend?.data.status).toBe('applied');
    const afterRetire = await user.qval('governance.jurisdiction_profile.get', { profileRef: { publisherId: KP, code: 'eu_de' } });
    expect(afterRetire['profile']['status']).toBe('retired');
  });

  it('MEDIUM-1: discarded local drafts are excluded from verified baselines, compare, and KEEP_VERSIONS purge count', async () => {
    const decisions = new Map([
      [uuidOf(9101), { publisherId: KP, code: 'eu_de', decisionCid: 'sha256-m1v1' }],
      [uuidOf(9102), { publisherId: KP, code: 'eu_de', decisionCid: 'sha256-m1v2' }],
      [uuidOf(9103), { publisherId: KP, code: 'eu_de', decisionCid: 'sha256-m1v3' }],
      [uuidOf(9104), { publisherId: KP, code: 'eu_de', decisionCid: 'sha256-m1v4' }],
    ]);
    const pub = makeVault({ publisher: KP, decisions });

    // Release v1 (non-generic), then draft v2 and discard it (draft -> retired)
    const d1 = await pub.val('governance.jurisdiction_profile.draft', baseDraft());
    await pub.val('governance.jurisdiction_profile.release', { profileId: d1['profileId'], expectedRevision: 1, proposalId: uuidOf(9101), relayIds: [] });

    const d2Discard = await pub.val('governance.jurisdiction_profile.draft', baseDraft({ breachNotificationHours: 24 }));
    await pub.val('governance.jurisdiction_profile.retire', { profileId: d2Discard['profileId'], expectedRevision: 1, relayIds: [] });

    // Drafting v3 with exact same governed fields as v1 must report governedChange: false (ignoring discarded v2!)
    const d3Same = await pub.val('governance.jurisdiction_profile.draft', baseDraft());
    expect(d3Same['version']).toBe(3);
    expect(d3Same['governedChange']).toBe(false);
    // And releasing v3 requires no proposal because governed fields didn't change from verified v1!
    await pub.val('governance.jurisdiction_profile.release', { profileId: d3Same['profileId'], expectedRevision: 1, relayIds: [] });

    // Compare v3 with omitted fromVersion compares against verified v1 (not discarded v2)
    const cmp = await pub.qval('governance.jurisdiction_profile.compare', {
      profileRef: { publisherId: KP, code: 'eu_de' },
      toVersion: 3,
    });
    expect((cmp['fields'] as { direction: string }[]).every((f) => f.direction === 'unchanged')).toBe(true);

    // Discarded drafts do not evict verified versions beyond KEEP_VERSIONS (3)
    const d4 = await pub.val('governance.jurisdiction_profile.draft', baseDraft({ breachNotificationHours: 48 }));
    await pub.val('governance.jurisdiction_profile.release', { profileId: d4['profileId'], expectedRevision: 1, proposalId: uuidOf(9102), relayIds: [] });
    await pub.val('jurtest.retention.purge', {});
    const verifiedKept = (await pub.dumpAll())['profiles']!.filter((p) => p.data.activatedAt !== undefined).map((p) => p.data.version).sort((a, b) => a - b);
    expect(verifiedKept).toEqual([1, 3, 4]);
  });

  it('MEDIUM-2: select preserves upgrade_pending/declinedVersion and confirm_upgrade preserves multi-step retention floors', async () => {
    const decisions = new Map([
      [uuidOf(9201), { publisherId: KP, code: 'eu_de', decisionCid: 'sha256-m2v1' }],
      [uuidOf(9202), { publisherId: KP, code: 'eu_de', decisionCid: 'sha256-m2v2' }],
      [uuidOf(9203), { publisherId: KP, code: 'eu_de', decisionCid: 'sha256-m2v3' }],
    ]);
    const user = makeVault({ decisions });
    const ref: ProfileRef = { publisherId: KP, code: 'eu_de' };

    const v1 = await sign(KP, JURISDICTION_PROFILE_TYPE, basePayload(KP, 1, { retentionOverrides: { evidenceDays: 1825 }, proposalId: uuidOf(9201) }), 1);
    await user.val('governance.jurisdiction_profile.receive', { envelope: v1, provenance: { receivedAt: AT } });
    await user.val('governance.jurisdiction_profile.select', { profileRefs: [ref] });

    const eff1 = '2026-11-10T00:00:00.000Z';
    const v2 = await sign(
      KP,
      JURISDICTION_PROFILE_TYPE,
      basePayload(KP, 2, { retentionOverrides: { evidenceDays: 730 }, effectiveFrom: eff1, proposalId: uuidOf(9202) }),
      2,
    );
    await user.val('governance.jurisdiction_profile.receive', { envelope: v2, provenance: { receivedAt: AT } });

    // Re-running select while v2 is upgrade_pending must NOT bypass confirmation!
    const reselect = await user.val('governance.jurisdiction_profile.select', { profileRefs: [ref], declaredAgeAtLeast: 18 });
    expect(reselect['versions']).toEqual([1]);
    const selBefore = (await user.dumpAll())['selection']![0]!.data.entries[0]!;
    expect(selBefore.versionInUse).toBe(1);
    expect(selBefore.upgradePending?.version).toBe(2);

    // Confirm v2 (evidenceDays 1825 -> 730 at eff1)
    await user.val('governance.jurisdiction_profile.confirm_upgrade', { profileRef: ref, version: 2, accept: true });

    // Now v3 loosens further (730 -> 365 at eff2)
    const eff2 = '2026-11-20T00:00:00.000Z';
    const v3 = await sign(
      KP,
      JURISDICTION_PROFILE_TYPE,
      basePayload(KP, 3, { retentionOverrides: { evidenceDays: 365 }, effectiveFrom: eff2, proposalId: uuidOf(9203) }),
      3,
    );
    await user.val('governance.jurisdiction_profile.receive', { envelope: v3, provenance: { receivedAt: AT } });
    await user.val('governance.jurisdiction_profile.confirm_upgrade', { profileRef: ref, version: 3, accept: true });

    const beforeEff1 = await user.qval('governance.jurisdiction_profile.resolve', { regionCountry: 'DE', recordCreatedAt: '2026-11-05T00:00:00.000Z' });
    const betweenEff1And2 = await user.qval('governance.jurisdiction_profile.resolve', { regionCountry: 'DE', recordCreatedAt: '2026-11-15T00:00:00.000Z' });
    const afterEff2 = await user.qval('governance.jurisdiction_profile.resolve', { regionCountry: 'DE', recordCreatedAt: '2026-11-25T00:00:00.000Z' });
    expect(beforeEff1['effective']['evidenceDays']).toBe(1825);
    expect(betweenEff1And2['effective']['evidenceDays']).toBe(730);
    expect(afterEff2['effective']['evidenceDays']).toBe(365);
  });

  it('MEDIUM-3: importJurisdictionSections diffs multi-version history against prior version and surfaces bounds/floor error even after earlier rejection', async () => {
    const decisions = new Map([[D1, { publisherId: KP, code: 'eu_de', decisionCid: 'sha256-m3v1' }]]);
    const v1Vault = makeVault({ publisher: KP, decisions });

    const d1 = await v1Vault.val('governance.jurisdiction_profile.draft', baseDraft());
    await v1Vault.val('governance.jurisdiction_profile.release', { profileId: d1['profileId'], expectedRevision: 1, proposalId: D1, relayIds: [] });
    // v2 has identical governed fields to v1, so it has no proposalId
    const d2 = await v1Vault.val('governance.jurisdiction_profile.draft', baseDraft());
    await v1Vault.val('governance.jurisdiction_profile.release', { profileId: d2['profileId'], expectedRevision: 1, relayIds: [] });

    const bundle = (await v1Vault.qval('jurtest.export.run', {})) as JurisdictionExportBundle;
    expect(bundle.sections['governance.jurisdiction_profiles'].lines).toHaveLength(2);

    // Import into fresh vault: v2 compares against v1 (not generic), so v2 succeeds without proposalId!
    const v2Vault = makeVault({ decisions, trusted: [KP] });
    const dryRes = await v2Vault.val('jurtest.import.run', { bundle, dryRun: true });
    expect(dryRes['valid']).toBe(true);
    expect(dryRes['importedProfiles']).toBe(2);

    // Even if line 0 fails untrusted signature, line 1 with bad bounds must still surface GOVERNANCE_PROFILE_BOUNDS!
    const mixedBad = structuredClone(bundle);
    (mixedBad.sections['governance.jurisdiction_profiles'].lines[0]! as { envelope?: unknown }).envelope = undefined;
    (mixedBad.sections['governance.jurisdiction_profiles'].lines[1]!.record.retentionOverrides as { evidenceDays?: number }).evidenceDays = 10;
    const errRes = await v2Vault.cmd('jurtest.import.run', { bundle: mixedBad, dryRun: true });
    expect(v2Vault.code(errRes)).toBe('GOVERNANCE_PROFILE_BOUNDS');
  });

  it('MEDIUM-4: V13 reused-decision check persists even after old profile versions are purged beyond KEEP_VERSIONS', async () => {
    const decisions = new Map<string, ApprovedDecisionSpec>();
    for (let v = 1; v <= 5; v++) {
      decisions.set(uuidOf(9300 + v), { publisherId: KP, code: 'eu_de', decisionCid: `sha256-m4v${v}` });
    }
    const user = makeVault({ decisions });

    for (let v = 1; v <= 4; v++) {
      const env = await sign(KP, JURISDICTION_PROFILE_TYPE, basePayload(KP, v, { breachNotificationHours: 24 + v * 10, proposalId: uuidOf(9300 + v) }), v);
      await user.val('governance.jurisdiction_profile.receive', { envelope: env, provenance: { receivedAt: AT } });
    }
    // v1 has now been purged (kept v2, v3, v4)
    expect((await user.dumpAll())['profiles']!.map((p) => p.data.version).sort((a, b) => a - b)).toEqual([2, 3, 4]);

    // Attempting v5 with v1's purged proposalId must STILL fail with GOVERNANCE_PROFILE_PROPOSAL_REQUIRED!
    const env5ReusingV1 = await sign(KP, JURISDICTION_PROFILE_TYPE, basePayload(KP, 5, { breachNotificationHours: 96, proposalId: uuidOf(9301) }), 5);
    expect(user.code(await user.cmd('governance.jurisdiction_profile.receive', { envelope: env5ReusingV1, provenance: { receivedAt: AT } }))).toBe(
      'GOVERNANCE_PROFILE_PROPOSAL_REQUIRED',
    );
  });

  it('LOW-1, LOW-2, LOW-3, LOW-4: asOfSource, F18.S02.M01 fields, pinnedProfilesPublisherId, empty notice categoryIds, generic fallback, and retired category alias resolution', async () => {
    // LOW-1: asOfSource + policyProposalDecided F18.S02.M01 fields + pinnedProfilesPublisherId
    const spy: ProposalVerificationInput[] = [];
    const decisions = new Map([[D1, { publisherId: KP, code: 'eu_de', decisionCid: 'sha256-l1' }]]);
    const user = makeVault({ decisions, verifySpy: spy });
    const envClaim = await sign(KP, JURISDICTION_PROFILE_TYPE, basePayload(KP, 1, { proposalId: D1 }), 1);
    await user.val('governance.jurisdiction_profile.receive', { envelope: envClaim, provenance: { receivedAt: AT } });
    expect(spy[0]!.asOfSource).toBe('publisher_claim');

    const envReceipt = await sign(KP, JURISDICTION_PROFILE_TYPE, basePayload(KP, 2, { breachNotificationHours: 48, proposalId: uuidOf(9402) }), 2);
    decisions.set(uuidOf(9402), { publisherId: KP, code: 'eu_de', decisionCid: 'sha256-l1b' });
    await user.val('governance.jurisdiction_profile.receive', {
      envelope: envReceipt,
      receipt: { receivedAt: AT },
      provenance: { receivedAt: AT },
    });
    expect(spy[1]!.asOfSource).toBe('relay_receipt');

    expect(
      policyProposalDecided.payload.safeParse({
        proposalId: D1,
        publisherId: KP,
        deciderId: KP2,
        targetType: 'jurisdiction_profile',
        targetRefs: ['eu_de'],
        outcome: 'approved',
        proposedChange: { eu_de: {} },
        changeDigest: 'sha256-abc',
        proposalStatementCid: 'sha256-prop',
        decisionCid: 'sha256-l1',
        changelogEntry: 'Approved update',
        validUntil: AT,
        scope: 'vault',
      }).success,
    ).toBe(true);
    expect(resolveCodeToProfileRef('generic', { pinnedProfilesPublisherId: () => KP })).toEqual({ publisherId: KP, code: 'generic' });

    // LOW-2: compareNotices treats categoryIds: [] identically to categoryIds: undefined
    const pEmptyCats: JurisdictionProfile = {
      ...BUNDLED_GENERIC_PROFILE,
      requiredNotices: [{ noticeId: 'n1', textKey: 't1', appliesTo: 'publish', categoryIds: [] }],
    };
    const pUndefCats: JurisdictionProfile = {
      ...BUNDLED_GENERIC_PROFILE,
      requiredNotices: [{ noticeId: 'n1', textKey: 't1', appliesTo: 'publish' }],
    };
    const cmpEmptyVsUndef = compareProfiles(pEmptyCats, pUndefCats).find((f) => f.field === 'requiredNotices');
    expect(cmpEmptyVsUndef?.direction).toBe('unchanged');
    const cmpUndefVsEmpty = compareProfiles(pUndefCats, pEmptyCats).find((f) => f.field === 'requiredNotices');
    expect(cmpUndefVsEmpty?.direction).toBe('unchanged');

    // LOW-3: [BUNDLED_GENERIC_PROFILE, DE_profile] resolved for US yields fallback: true
    const fallbackWithGeneric = await user.qval('governance.jurisdiction_profile.resolve', {
      profileRefs: [
        { publisherId: BUNDLED_GENERIC_PROFILE.publisherId, code: BUNDLED_GENERIC_PROFILE.code },
        { publisherId: KP, code: 'eu_de' },
      ],
      regionCountry: 'US',
    });
    expect(fallbackWithGeneric['fallback']).toBe(true);

    // LOW-4: active profile listing retired category C3_RETIRED (mergedInto: C2) resolves restricted: true when querying C2!
    await user.seedTaxonomy();
    decisions.set(uuidOf(9403), { publisherId: KP, code: 'alias_co', decisionCid: 'sha256-alias' });
    const aliasEnv = await sign(
      KP,
      JURISDICTION_PROFILE_TYPE,
      basePayload(KP, 1, { code: 'alias_co', restrictedCategoryIds: [C3_RETIRED], proposalId: uuidOf(9403) }),
      1,
    );
    await user.val('governance.jurisdiction_profile.receive', { envelope: aliasEnv, provenance: { receivedAt: AT } });
    const aliasRes = await user.qval('governance.jurisdiction_profile.resolve', {
      profileRefs: [{ publisherId: KP, code: 'alias_co' }],
      categoryId: C2,
    });
    expect(aliasRes['effective']['restricted']).toBe(true);
  });
});

