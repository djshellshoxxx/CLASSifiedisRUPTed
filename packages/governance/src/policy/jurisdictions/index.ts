// F18.S01.M01 Jurisdiction profiles (PS-145): configurable regional/community policy profiles,
// privacy-floor enforcement, governed-change verification, merge-table resolution and relay hosting.
import {
  appError,
  canonicalJson,
  defineCommand,
  defineQuery,
  defineSubscriber,
  err,
  ok,
  sha256Hex,
  timestamp,
  z,
  type AppError,
  type CommandContext,
  type Result,
} from '@classrup/kernel';
import { categoryChanged, categoryRepo, collectAll, nodeOf, resolveIn } from '../goods/index.ts';
import { compareProfiles, mergeProfiles, type MergeCandidate } from './merge.ts';
import {
  BUNDLED_GENERIC_CODE,
  BUNDLED_GENERIC_PROFILE,
  BUNDLED_PROJECT_PUBLISHER_ID,
  DAY_MS,
  JURISDICTION_MODULE,
  JURISDICTION_PROFILE_RETIREMENT_TYPE,
  JURISDICTION_PROFILE_TYPE,
  MAX_PROFILE_BYTES,
  MAX_PUBLISHER_PROFILES,
  MAX_RELAY_UPLOADS_PER_DAY,
  MAX_SELECTED_PROFILES,
  RELAY_LOG_ID,
  RELAY_RECEIPT_SCHEMA,
  SELECTION_RECORD_ID,
  countryCodeSchema,
  didKeySchema,
  isVerifiedProfile,
  jurisdictionProfileActivated,
  pendingRepo,
  policyProposalDecided,
  profileCodeSchema,
  profileError,
  profileMachine,
  profilePayloadSchema,
  profileRefKey,
  profileRefSchema,
  profileRepo,
  profileStatusSchema,
  relayLogRepo,
  relayRepo,
  resolveActionSchema,
  selectionRepo,
  uuid,
  type JurisdictionProfile,
  type JurisdictionProfileData,
  type ProfileRef,
  type RelayReceipt,
  type RetentionFloorSnapshot,
} from './model.ts';
import {
  readPriorDecisionCids,
  recordUsedDecision,
  type JurisdictionsOptions,
} from './ports.ts';
import { receiveProfileStatement, utf8Length, type ReceiveInput, type ReceiveOutput } from './receive.ts';
import {
  checkPrivacyFloor,
  computeChangeDigest,
  governedEqual,
  resolveProfileCategories,
  validateProfileContent,
} from './validate.ts';

export * from './model.ts';
export * from './validate.ts';
export * from './merge.ts';
export * from './ports.ts';
export { receiveProfileStatement, utf8Length, type ApplyScope, type ReceiveInput, type ReceiveOutput } from './receive.ts';

const ENVELOPE = z.looseObject({ cid: z.string().min(1).max(200), type: z.string().min(1).max(200) });
const PROVENANCE = z.strictObject({
  originRelay: z.string().max(200).optional(),
  receivedAt: timestamp(),
  bundled: z.boolean().optional(),
});
const nowIso = (ctx: { readonly clock: { now(): number } }): string => new Date(ctx.clock.now()).toISOString();

function toProfile(id: string, revision: number, data: JurisdictionProfileData): JurisdictionProfile {
  return { id, revision, ...data };
}

function isBundledRef(ref: ProfileRef): boolean {
  return ref.publisherId === BUNDLED_PROJECT_PUBLISHER_ID && ref.code === BUNDLED_GENERIC_CODE;
}

/** Resolves a code-only reference to the pinned profiles publisher of F18.S02.M01, then the bundled project publisher. */
export function resolveCodeToProfileRef(code: string, options?: Pick<JurisdictionsOptions, 'pinnedProfilesPublisherId'>): ProfileRef {
  const pinned = options?.pinnedProfilesPublisherId?.();
  return { publisherId: pinned ?? BUNDLED_PROJECT_PUBLISHER_ID, code };
}

export function jurisdictionsDefinitions(options: JurisdictionsOptions) {
  const publisherOf = (ctx: CommandContext): Result<string, AppError> => {
    const publisher = options.localPublisherId();
    return ctx.actor.kind === 'user' && publisher !== undefined ? ok(publisher) : err(appError('FORBIDDEN'));
  };

  const draft = defineCommand({
    name: 'governance.jurisdiction_profile.draft',
    module: JURISDICTION_MODULE,
    capability: 'governance.jurisdiction_profile.author',
    idempotent: true,
    input: z.looseObject({
      profileId: uuid().optional(),
      expectedRevision: z.int().min(1).optional(),
    }),
    handler(ctx, rawInput) {
      const who = publisherOf(ctx);
      if (!who.ok) return who;

      const { profileId, expectedRevision, ...contentRaw } = rawInput as Record<string, unknown>;
      const validated = validateProfileContent(contentRaw, { mode: 'draft' });
      if (!validated.ok) return validated;
      const content = validated.value;

      const repo = ctx.tx.repo(profileRepo);
      const ref: ProfileRef = { publisherId: who.value, code: content.code };
      const sameRef = collectAll(repo, { ref: profileRefKey(ref) });
      const now = nowIso(ctx);

      const { unresolved } = resolveProfileCategories(ctx.tx, content.restrictedCategoryIds, content.taxonomyRef?.publisherId);

      // Determine baseline for governedChange flag (verified priors only, excluding discarded drafts).
      const priorVerified = sameRef.filter((r) => isVerifiedProfile(r.data)).sort((a, b) => b.data.version - a.data.version);
      const baseline = priorVerified[0]?.data ?? BUNDLED_GENERIC_PROFILE;
      const governedChange = !governedEqual(content, baseline);

      if (profileId !== undefined) {
        if (typeof profileId !== 'string') return err(appError('VALIDATION_FAILED'));
        const rec = repo.get(profileId);
        if (!rec || rec.data.publisherId !== who.value) return err(appError('NOT_FOUND'));
        if (expectedRevision === undefined) return err(appError('VALIDATION_FAILED', { fields: [{ path: 'expectedRevision', code: 'REQUIRED' }] }));
        if (rec.revision !== expectedRevision) return err(appError('CONFLICT_REVISION', { params: { currentRevision: rec.revision } }));
        if (rec.data.status !== 'draft') return err(appError('CONFLICT_STATE'));
        if (rec.data.code !== content.code) return err(appError('VALIDATION_FAILED', { fields: [{ path: 'code', code: 'IMMUTABLE' }] }));

        const updated: JurisdictionProfileData = {
          tenantId: ctx.tenantId,
          publisherId: who.value,
          code: content.code,
          version: rec.data.version,
          name: content.name,
          countryCodes: content.countryCodes,
          retentionOverrides: content.retentionOverrides,
          ...(content.minimumAge !== undefined ? { minimumAge: content.minimumAge } : {}),
          ...(content.ageGate !== undefined ? { ageGate: content.ageGate } : {}),
          requiredNotices: content.requiredNotices,
          restrictedCategoryIds: content.restrictedCategoryIds,
          ...(content.taxonomyRef !== undefined ? { taxonomyRef: content.taxonomyRef } : {}),
          unresolvedCategoryIds: unresolved,
          ...(content.cashLimit !== undefined ? { cashLimit: content.cashLimit } : {}),
          ...(content.breachNotificationHours !== undefined ? { breachNotificationHours: content.breachNotificationHours } : {}),
          disclaimerKey: content.disclaimerKey,
          status: 'draft',
          ...(content.effectiveFrom !== undefined ? { effectiveFrom: content.effectiveFrom } : {}),
          provenance: rec.data.provenance,
          createdAt: rec.data.createdAt,
          updatedAt: now,
        };
        const saved = repo.put(rec.id, updated, { expectedRevision });
        if (!saved.ok) return saved;
        return ok({
          profileId: rec.id,
          profileRef: ref,
          revision: saved.value.revision,
          version: rec.data.version,
          status: 'draft' as const,
          governedChange,
        });
      }

      if (sameRef.some((r) => r.data.status === 'draft')) return err(appError('CONFLICT_STATE'));
      const distinctCodes = new Set(collectAll(repo, { publisher: who.value }).map((r) => r.data.code));
      if (!distinctCodes.has(content.code) && distinctCodes.size >= MAX_PUBLISHER_PROFILES) {
        return err(appError('PRECONDITION_FAILED', { params: { reason: 'publisher_profile_limit' } }));
      }
      const version = sameRef.reduce((m, r) => Math.max(m, r.data.version), 0) + 1;
      const newId = ctx.ids.next();
      const created: JurisdictionProfileData = {
        tenantId: ctx.tenantId,
        publisherId: who.value,
        code: content.code,
        version,
        name: content.name,
        countryCodes: content.countryCodes,
        retentionOverrides: content.retentionOverrides,
        ...(content.minimumAge !== undefined ? { minimumAge: content.minimumAge } : {}),
        ...(content.ageGate !== undefined ? { ageGate: content.ageGate } : {}),
        requiredNotices: content.requiredNotices,
        restrictedCategoryIds: content.restrictedCategoryIds,
        ...(content.taxonomyRef !== undefined ? { taxonomyRef: content.taxonomyRef } : {}),
        unresolvedCategoryIds: unresolved,
        ...(content.cashLimit !== undefined ? { cashLimit: content.cashLimit } : {}),
        ...(content.breachNotificationHours !== undefined ? { breachNotificationHours: content.breachNotificationHours } : {}),
        disclaimerKey: content.disclaimerKey,
        status: 'draft',
        ...(content.effectiveFrom !== undefined ? { effectiveFrom: content.effectiveFrom } : {}),
        provenance: {
          receivedAt: now,
          verifiedAt: now,
          statementCid: `draft-${newId}`,
          bundled: false,
        },
        createdAt: now,
        updatedAt: now,
      };
      const saved = repo.put(newId, created, { expectedRevision: 0 });
      if (!saved.ok) return saved;
      return ok({
        profileId: newId,
        profileRef: ref,
        revision: saved.value.revision,
        version,
        status: 'draft' as const,
        governedChange,
      });
    },
  });

  const release = defineCommand({
    name: 'governance.jurisdiction_profile.release',
    module: JURISDICTION_MODULE,
    capability: 'governance.jurisdiction_profile.release',
    idempotent: true,
    deliveryEligible: true,
    input: z.strictObject({
      profileId: uuid(),
      expectedRevision: z.int().min(1),
      proposalId: uuid().optional(),
      relayIds: z.array(z.string().min(1).max(200)).max(20),
    }),
    async handler(ctx, input) {
      const who = publisherOf(ctx);
      if (!who.ok) return who;

      const keyState = options.keyStatus ? await options.keyStatus(who.value) : 'active';
      if (keyState !== 'active') return err(profileError('GOVERNANCE_PROFILE_UNTRUSTED'));

      const repo = ctx.tx.repo(profileRepo);
      const rec = repo.get(input.profileId);
      if (!rec || rec.data.publisherId !== who.value) return err(appError('NOT_FOUND'));
      if (rec.revision !== input.expectedRevision) return err(appError('CONFLICT_REVISION', { params: { currentRevision: rec.revision } }));
      if (rec.data.status !== 'draft') return err(appError('CONFLICT_STATE'));

      const validated = validateProfileContent(
        {
          code: rec.data.code,
          name: rec.data.name,
          countryCodes: rec.data.countryCodes,
          retentionOverrides: rec.data.retentionOverrides,
          ...(rec.data.minimumAge !== undefined ? { minimumAge: rec.data.minimumAge } : {}),
          ...(rec.data.ageGate !== undefined ? { ageGate: rec.data.ageGate } : {}),
          requiredNotices: rec.data.requiredNotices,
          restrictedCategoryIds: rec.data.restrictedCategoryIds,
          ...(rec.data.taxonomyRef !== undefined ? { taxonomyRef: rec.data.taxonomyRef } : {}),
          ...(rec.data.cashLimit !== undefined ? { cashLimit: rec.data.cashLimit } : {}),
          ...(rec.data.breachNotificationHours !== undefined ? { breachNotificationHours: rec.data.breachNotificationHours } : {}),
          disclaimerKey: rec.data.disclaimerKey,
          ...(rec.data.effectiveFrom !== undefined ? { effectiveFrom: rec.data.effectiveFrom } : {}),
        },
        { mode: 'draft' },
      );
      if (!validated.ok) return validated;

      const ref: ProfileRef = { publisherId: who.value, code: rec.data.code };
      const allVersions = collectAll(repo, { ref: profileRefKey(ref) });
      const priorVerified = allVersions.filter((r) => isVerifiedProfile(r.data)).sort((a, b) => b.data.version - a.data.version);
      const previous = priorVerified[0];
      const baseline = previous?.data ?? BUNDLED_GENERIC_PROFILE;
      const governedDiffers = !governedEqual(rec.data, baseline);

      const now = nowIso(ctx);
      const proposalId = input.proposalId ?? rec.data.proposalId;
      let decisionCid: string | undefined;

      if (governedDiffers) {
        const priorDecisionCids = readPriorDecisionCids(ctx.tx, ref);
        if (proposalId === undefined || priorDecisionCids.includes(proposalId)) {
          return err(profileError('GOVERNANCE_PROFILE_PROPOSAL_REQUIRED'));
        }
        const changeDigest = await computeChangeDigest(rec.data.code, rec.data);
        const res = await options.verifyProposal({
          publisherId: who.value,
          targetType: 'jurisdiction_profile',
          targetRefs: [rec.data.code],
          changeDigest,
          asOf: now,
          asOfSource: 'publisher_claim',
          proposalId,
          priorDecisionCids,
        });
        if (!res.valid) return err(profileError('GOVERNANCE_PROFILE_PROPOSAL_REQUIRED'));
        decisionCid = res.decisionCid;
      }

      const payload = {
        publisherId: who.value,
        code: rec.data.code,
        version: rec.data.version,
        name: rec.data.name,
        countryCodes: rec.data.countryCodes,
        retentionOverrides: rec.data.retentionOverrides,
        ...(rec.data.minimumAge !== undefined ? { minimumAge: rec.data.minimumAge } : {}),
        ...(rec.data.ageGate !== undefined ? { ageGate: rec.data.ageGate } : {}),
        requiredNotices: rec.data.requiredNotices,
        restrictedCategoryIds: rec.data.restrictedCategoryIds,
        ...(rec.data.taxonomyRef !== undefined ? { taxonomyRef: rec.data.taxonomyRef } : {}),
        ...(rec.data.cashLimit !== undefined ? { cashLimit: rec.data.cashLimit } : {}),
        ...(rec.data.breachNotificationHours !== undefined ? { breachNotificationHours: rec.data.breachNotificationHours } : {}),
        disclaimerKey: rec.data.disclaimerKey,
        ...(rec.data.effectiveFrom !== undefined ? { effectiveFrom: rec.data.effectiveFrom } : {}),
        releasedAt: now,
        ...(proposalId !== undefined ? { proposalId } : {}),
        ...(decisionCid !== undefined ? { decisionCid } : {}),
      };

      const parsedPayload = profilePayloadSchema.safeParse(payload);
      if (!parsedPayload.success) return err(appError('VALIDATION_FAILED'));

      let envelope;
      try {
        envelope = structuredClone(
          await options.signStatement(
            JURISDICTION_PROFILE_TYPE,
            parsedPayload.data,
            rec.data.version,
            previous?.data.provenance.statementCid ?? null,
          ),
        );
        const verified = await options.verifyStatement(envelope);
        if (
          verified.author !== who.value ||
          verified.type !== JURISDICTION_PROFILE_TYPE ||
          verified.cid !== envelope.cid ||
          canonicalJson(verified.payload) !== canonicalJson(parsedPayload.data)
        ) {
          return err(appError('FORBIDDEN'));
        }
      } catch {
        return err(appError('VALIDATION_FAILED'));
      }

      const nextStatus = profileMachine.next('draft', 'release');
      if (!nextStatus.ok) return nextStatus;

      // Supersede active version atomically in the same transaction.
      for (const prior of priorVerified) {
        if (prior.data.status === 'active') {
          const r = repo.put(prior.id, { ...prior.data, status: 'retired', updatedAt: now }, { expectedRevision: prior.revision });
          if (!r.ok) return r;
        }
      }

      const saved = repo.put(
        rec.id,
        {
          ...rec.data,
          status: nextStatus.value,
          ...(proposalId !== undefined ? { proposalId } : {}),
          ...(decisionCid !== undefined ? { decisionCid } : {}),
          activatedAt: now,
          activatedAtSource: 'publisher_claim',
          provenance: {
            receivedAt: now,
            verifiedAt: now,
            statementCid: envelope.cid,
            bundled: false,
          },
          updatedAt: now,
        },
        { expectedRevision: input.expectedRevision },
      );
      if (!saved.ok) return saved;

      const decRec = recordUsedDecision(ctx.tx, ref, proposalId, decisionCid);
      if (!decRec.ok) return decRec;

      for (const relay of new Set(input.relayIds)) {
        ctx.tx.sync.enqueue(relay, envelope);
      }

      ctx.emit(jurisdictionProfileActivated, {
        aggregate: { type: 'jurisdiction_profile', id: rec.id },
        revision: saved.value.revision,
        payload: {
          profileRef: ref,
          profileId: rec.id,
          version: rec.data.version,
          change: 'released',
          status: 'active',
          scope: 'vault',
          statementCid: envelope.cid,
        },
      });
      ctx.log.info('jurisdiction_profile.activated', {
        profileRef: ref,
        version: rec.data.version,
        change: 'released',
        correlationId: ctx.correlationId,
      });

      return ok({
        profileId: rec.id,
        profileRef: ref,
        version: rec.data.version,
        status: 'active' as const,
        statementCid: envelope.cid,
        syncState: 'prepared' as const,
      });
    },
  });

  const retire = defineCommand({
    name: 'governance.jurisdiction_profile.retire',
    module: JURISDICTION_MODULE,
    capability: 'governance.jurisdiction_profile.release',
    idempotent: true,
    deliveryEligible: true,
    input: z.strictObject({
      profileId: uuid(),
      expectedRevision: z.int().min(1),
      relayIds: z.array(z.string().min(1).max(200)).max(20),
    }),
    async handler(ctx, input) {
      const who = publisherOf(ctx);
      if (!who.ok) return who;

      const repo = ctx.tx.repo(profileRepo);
      const rec = repo.get(input.profileId);
      if (!rec || rec.data.publisherId !== who.value) return err(appError('NOT_FOUND'));
      if (rec.revision !== input.expectedRevision) return err(appError('CONFLICT_REVISION', { params: { currentRevision: rec.revision } }));
      if (rec.data.status === 'retired') return err(appError('CONFLICT_STATE'));

      const now = nowIso(ctx);
      const ref: ProfileRef = { publisherId: who.value, code: rec.data.code };

      if (rec.data.status === 'draft') {
        const next = profileMachine.next('draft', 'discard');
        if (!next.ok) return next;
        const saved = repo.put(rec.id, { ...rec.data, status: next.value, updatedAt: now }, { expectedRevision: input.expectedRevision });
        if (!saved.ok) return saved;
        return ok({
          profileId: rec.id,
          profileRef: ref,
          status: 'retired' as const,
          statementCid: rec.data.provenance.statementCid,
          syncState: 'prepared' as const,
        });
      }

      const payload = {
        publisherId: who.value,
        code: rec.data.code,
        version: rec.data.version,
        retiredAt: now,
      };
      let envelope;
      try {
        envelope = structuredClone(
          await options.signStatement(
            JURISDICTION_PROFILE_RETIREMENT_TYPE,
            payload,
            rec.data.version,
            rec.data.provenance.statementCid,
          ),
        );
        const verified = await options.verifyStatement(envelope);
        if (verified.author !== who.value || verified.type !== JURISDICTION_PROFILE_RETIREMENT_TYPE || verified.cid !== envelope.cid) {
          return err(appError('FORBIDDEN'));
        }
      } catch {
        return err(appError('VALIDATION_FAILED'));
      }

      const next = profileMachine.next('active', 'retire');
      if (!next.ok) return next;
      const saved = repo.put(rec.id, { ...rec.data, status: next.value, updatedAt: now }, { expectedRevision: input.expectedRevision });
      if (!saved.ok) return saved;

      for (const relay of new Set(input.relayIds)) {
        ctx.tx.sync.enqueue(relay, envelope);
      }

      ctx.emit(jurisdictionProfileActivated, {
        aggregate: { type: 'jurisdiction_profile', id: rec.id },
        revision: saved.value.revision,
        payload: {
          profileRef: ref,
          profileId: rec.id,
          version: rec.data.version,
          change: 'retired',
          status: 'retired',
          scope: 'vault',
          statementCid: envelope.cid,
        },
      });
      ctx.log.info('jurisdiction_profile.activated', {
        profileRef: ref,
        version: rec.data.version,
        change: 'retired',
        correlationId: ctx.correlationId,
      });

      return ok({
        profileId: rec.id,
        profileRef: ref,
        status: 'retired' as const,
        statementCid: envelope.cid,
        syncState: 'prepared' as const,
      });
    },
  });

  const receive = defineCommand({
    name: 'governance.jurisdiction_profile.receive',
    module: JURISDICTION_MODULE,
    capability: 'governance.jurisdiction_profile.apply',
    idempotent: true,
    input: z.strictObject({
      envelope: ENVELOPE,
      receipt: z.looseObject({ receivedAt: timestamp() }).optional(),
      provenance: PROVENANCE,
      ownerConfirmed: z.boolean().optional(),
    }),
    handler(ctx, input) {
      if (ctx.actor.kind !== 'user') return err(appError('FORBIDDEN'));
      return receiveProfileStatement(ctx, options, input);
    },
  });

  const select = defineCommand({
    name: 'governance.jurisdiction_profile.select',
    module: JURISDICTION_MODULE,
    capability: 'governance.jurisdiction_profile.select',
    idempotent: true,
    input: z.strictObject({
      profileRefs: z.array(profileRefSchema).min(1).max(MAX_SELECTED_PROFILES),
      declaredAgeAtLeast: z.int().min(0).max(150).optional(),
    }),
    async handler(ctx, input) {
      if (ctx.actor.kind !== 'user') return err(appError('FORBIDDEN'));

      // V12: distinct ProfileRefs
      const seenKeys = new Set<string>();
      for (const ref of input.profileRefs) {
        const key = profileRefKey(ref);
        if (seenKeys.has(key)) return err(appError('CONFLICT_STATE'));
        seenKeys.add(key);
      }

      const pRepo = ctx.tx.repo(profileRepo);
      const pendRepo = ctx.tx.repo(pendingRepo);
      const resolvedProfiles: JurisdictionProfile[] = [];

      for (const ref of input.profileRefs) {
        if (isBundledRef(ref)) {
          const rows = collectAll(pRepo, { ref: profileRefKey(ref) });
          const active = rows.find((r) => r.data.status === 'active');
          resolvedProfiles.push(active ? toProfile(active.id, active.revision, active.data) : BUNDLED_GENERIC_PROFILE);
          continue;
        }

        const keyState = options.keyStatus ? await options.keyStatus(ref.publisherId) : 'active';
        if (keyState !== 'active') return err(profileError('GOVERNANCE_PROFILE_UNTRUSTED'));

        const trust = options.trustStatus ? await options.trustStatus(ref.publisherId, 'profiles') : 'untrusted';
        if (trust !== 'trusted') return err(profileError('GOVERNANCE_PROFILE_UNTRUSTED'));

        const rows = collectAll(pRepo, { ref: profileRefKey(ref) }).filter((r) => r.data.status !== 'draft');
        if (rows.length === 0) {
          const pendRows = collectAll(pendRepo, { ref: profileRefKey(ref) }).filter((r) => r.data.status === 'pending');
          if (pendRows.some((r) => r.data.reason === 'untrusted_publisher' || r.data.reason === 'paused_publisher')) {
            return err(profileError('GOVERNANCE_PROFILE_UNTRUSTED'));
          }
          return err(appError('NOT_FOUND'));
        }
        const active = rows.find((r) => r.data.status === 'active');
        if (!active) return err(appError('CONFLICT_STATE')); // retired
        if (active.data.readOnlyHistory) return err(appError('CONFLICT_STATE'));
        resolvedProfiles.push(toProfile(active.id, active.revision, active.data));
      }

      const sRepo = ctx.tx.repo(selectionRepo);
      const prior = sRepo.get(SELECTION_RECORD_ID);
      const oldMap = new Map((prior?.data.entries ?? []).map((e) => [profileRefKey(e.profileRef), e] as const));
      const now = nowIso(ctx);

      const effectiveProfilesInUse: JurisdictionProfile[] = [];
      const newEntries = resolvedProfiles.map((p) => {
        const ref: ProfileRef = { publisherId: p.publisherId, code: p.code };
        const key = profileRefKey(ref);
        const prev = oldMap.get(key);
        const keepPending =
          prev !== undefined &&
          prev.versionInUse < p.version &&
          (prev.upgradePending !== undefined || prev.declinedVersion === p.version);
        if (keepPending) {
          const prevRec = collectAll(pRepo, { ref: key }).find((r) => r.data.version === prev.versionInUse);
          effectiveProfilesInUse.push(prevRec ? toProfile(prevRec.id, prevRec.revision, prevRec.data) : p);
          return {
            profileRef: ref,
            versionInUse: prev.versionInUse,
            ...(prev.upgradePending ? { upgradePending: prev.upgradePending } : {}),
            ...(prev.declinedVersion !== undefined ? { declinedVersion: prev.declinedVersion } : {}),
            ...(prev.retentionFloorBeforeUpgrade ? { retentionFloorBeforeUpgrade: prev.retentionFloorBeforeUpgrade } : {}),
            ...(prev.retentionFloorHistory ? { retentionFloorHistory: prev.retentionFloorHistory } : {}),
          };
        }
        effectiveProfilesInUse.push(p);
        return {
          profileRef: ref,
          versionInUse: p.version,
          ...(prev?.retentionFloorBeforeUpgrade ? { retentionFloorBeforeUpgrade: prev.retentionFloorBeforeUpgrade } : {}),
          ...(prev?.retentionFloorHistory ? { retentionFloorHistory: prev.retentionFloorHistory } : {}),
        };
      });

      const saved = sRepo.put(
        SELECTION_RECORD_ID,
        {
          entries: newEntries,
          ...(input.declaredAgeAtLeast !== undefined ? { declaredAgeAtLeast: input.declaredAgeAtLeast } : {}),
          updatedAt: now,
        },
        { expectedRevision: prior?.revision ?? 0 },
      );
      if (!saved.ok) return saved;

      // Emit deselected for removed profiles and selected for newly added profiles.
      const newKeys = new Set(newEntries.map((e) => profileRefKey(e.profileRef)));
      for (const oldEntry of prior?.data.entries ?? []) {
        const key = profileRefKey(oldEntry.profileRef);
        if (!newKeys.has(key)) {
          const oldRows = collectAll(pRepo, { ref: key }).sort((a, b) => b.data.version - a.data.version);
          const oldRec = oldRows.find((r) => r.data.version === oldEntry.versionInUse) ?? oldRows[0];
          const profileId = oldRec?.id ?? (isBundledRef(oldEntry.profileRef) ? BUNDLED_GENERIC_PROFILE.id : ctx.ids.next());
          const status = oldRec?.data.status === 'retired' ? ('retired' as const) : ('active' as const);
          ctx.emit(jurisdictionProfileActivated, {
            aggregate: { type: 'jurisdiction_profile', id: profileId },
            revision: saved.value.revision,
            payload: {
              profileRef: oldEntry.profileRef,
              profileId,
              version: oldEntry.versionInUse,
              change: 'deselected',
              status,
              scope: 'vault',
            },
          });
          ctx.log.info('jurisdiction_profile.activated', {
            profileRef: oldEntry.profileRef,
            version: oldEntry.versionInUse,
            change: 'deselected',
            correlationId: ctx.correlationId,
          });
        }
      }

      for (const p of resolvedProfiles) {
        const ref: ProfileRef = { publisherId: p.publisherId, code: p.code };
        if (!oldMap.has(profileRefKey(ref))) {
          ctx.emit(jurisdictionProfileActivated, {
            aggregate: { type: 'jurisdiction_profile', id: p.id },
            revision: saved.value.revision,
            payload: {
              profileRef: ref,
              profileId: p.id,
              version: p.version,
              change: 'selected',
              status: 'active',
              scope: 'vault',
            },
          });
          ctx.log.info('jurisdiction_profile.activated', {
            profileRef: ref,
            version: p.version,
            change: 'selected',
            correlationId: ctx.correlationId,
          });
        }
      }

      const ages = effectiveProfilesInUse.map((p) => p.minimumAge).filter((a): a is number => a !== undefined);
      const effectiveMinimumAge = ages.length > 0 ? Math.max(...ages) : undefined;

      return ok({
        selected: newEntries.map((e) => e.profileRef),
        versions: newEntries.map((e) => e.versionInUse),
        ...(effectiveMinimumAge !== undefined ? { effectiveMinimumAge } : {}),
      });
    },
  });

  const confirmUpgrade = defineCommand({
    name: 'governance.jurisdiction_profile.confirm_upgrade',
    module: JURISDICTION_MODULE,
    capability: 'governance.jurisdiction_profile.select',
    idempotent: true,
    input: z.strictObject({
      profileRef: profileRefSchema,
      version: z.int().min(1),
      accept: z.boolean(),
    }),
    handler(ctx, input) {
      if (ctx.actor.kind !== 'user') return err(appError('FORBIDDEN'));
      const sRepo = ctx.tx.repo(selectionRepo);
      const sel = sRepo.get(SELECTION_RECORD_ID);
      if (!sel) return err(appError('NOT_FOUND'));

      const key = profileRefKey(input.profileRef);
      const idx = sel.data.entries.findIndex((e) => profileRefKey(e.profileRef) === key);
      if (idx < 0) return err(appError('NOT_FOUND'));

      const entry = sel.data.entries[idx]!;
      const pRepo = ctx.tx.repo(profileRepo);
      const rows = collectAll(pRepo, { ref: key });
      const targetRec = rows.find((r) => r.data.version === input.version && isVerifiedProfile(r.data));
      if (!targetRec) return err(appError('NOT_FOUND'));

      if (!entry.upgradePending || entry.upgradePending.version !== input.version) {
        return err(appError('CONFLICT_STATE'));
      }

      const now = nowIso(ctx);
      const nextEntries = [...sel.data.entries];
      if (!input.accept) {
        const { upgradePending: _up, ...rest } = entry;
        nextEntries[idx] = { ...rest, declinedVersion: input.version };
        const saved = sRepo.put(SELECTION_RECORD_ID, { ...sel.data, entries: nextEntries, updatedAt: now }, { expectedRevision: sel.revision });
        if (!saved.ok) return saved;
        return ok({
          profileRef: input.profileRef,
          versionInUse: entry.versionInUse,
          looserFieldsApplied: [] as string[],
        });
      }

      const looserFields = [...entry.upgradePending.looserFields];
      const prevRec = rows.find((r) => r.data.version === entry.versionInUse);
      let retentionFloorBeforeUpgrade: RetentionFloorSnapshot | undefined = entry.retentionFloorBeforeUpgrade;
      let retentionFloorHistory: RetentionFloorSnapshot[] = entry.retentionFloorHistory ? [...entry.retentionFloorHistory] : [];
      if (
        prevRec &&
        (looserFields.includes('evidenceDays') || looserFields.includes('standardPurgeDays') || looserFields.includes('auditDays'))
      ) {
        const newSnap: RetentionFloorSnapshot = {
          effectiveFrom: entry.upgradePending.effectiveFrom,
          evidenceDays: prevRec.data.retentionOverrides.evidenceDays ?? 730,
          standardPurgeDays: prevRec.data.retentionOverrides.standardPurgeDays ?? 30,
          auditDays: prevRec.data.retentionOverrides.auditDays ?? 365,
        };
        if (retentionFloorHistory.length === 0 && retentionFloorBeforeUpgrade) {
          retentionFloorHistory.push(retentionFloorBeforeUpgrade);
        }
        retentionFloorHistory = [...retentionFloorHistory, newSnap].sort(
          (a, b) => Date.parse(a.effectiveFrom) - Date.parse(b.effectiveFrom),
        );
        retentionFloorBeforeUpgrade = retentionFloorBeforeUpgrade
          ? {
              effectiveFrom:
                Date.parse(newSnap.effectiveFrom) > Date.parse(retentionFloorBeforeUpgrade.effectiveFrom)
                  ? newSnap.effectiveFrom
                  : retentionFloorBeforeUpgrade.effectiveFrom,
              evidenceDays: Math.max(retentionFloorBeforeUpgrade.evidenceDays, newSnap.evidenceDays),
              standardPurgeDays: Math.min(retentionFloorBeforeUpgrade.standardPurgeDays, newSnap.standardPurgeDays),
              auditDays: Math.max(retentionFloorBeforeUpgrade.auditDays, newSnap.auditDays),
            }
          : newSnap;
      }

      const { upgradePending: _up, declinedVersion: _dv, ...rest } = entry;
      nextEntries[idx] = {
        ...rest,
        versionInUse: input.version,
        ...(retentionFloorBeforeUpgrade ? { retentionFloorBeforeUpgrade } : {}),
        ...(retentionFloorHistory.length > 0 ? { retentionFloorHistory } : {}),
      };
      const saved = sRepo.put(SELECTION_RECORD_ID, { ...sel.data, entries: nextEntries, updatedAt: now }, { expectedRevision: sel.revision });
      if (!saved.ok) return saved;

      ctx.emit(jurisdictionProfileActivated, {
        aggregate: { type: 'jurisdiction_profile', id: targetRec.id },
        revision: saved.value.revision,
        payload: {
          profileRef: input.profileRef,
          profileId: targetRec.id,
          version: input.version,
          change: 'upgraded',
          status: targetRec.data.status === 'retired' ? 'retired' : 'active',
          scope: 'vault',
          statementCid: targetRec.data.provenance.statementCid,
        },
      });
      ctx.log.info('jurisdiction_profile.activated', {
        profileRef: input.profileRef,
        version: input.version,
        change: 'upgraded',
        correlationId: ctx.correlationId,
      });

      return ok({
        profileRef: input.profileRef,
        versionInUse: input.version,
        looserFieldsApplied: looserFields,
      });
    },
  });

  const relayUpload = defineCommand({
    name: 'governance.jurisdiction_profile.relay_upload',
    module: JURISDICTION_MODULE,
    capability: 'governance.jurisdiction_profile.relay_publish',
    idempotent: true,
    surface: 'relay',
    input: z.strictObject({
      envelope: ENVELOPE,
    }),
    async handler(ctx, input) {
      let size: number;
      try {
        size = utf8Length(input.envelope);
      } catch {
        return err(appError('VALIDATION_FAILED'));
      }
      if (size > MAX_PROFILE_BYTES) return err(appError('PAYLOAD_TOO_LARGE'));

      const envType = input.envelope.type;
      if (envType !== JURISDICTION_PROFILE_TYPE) {
        if (envType.startsWith('classrup.governance.jurisdiction_profile/')) {
          return err(appError('UNSUPPORTED_SCHEMA_VERSION'));
        }
        return err(appError('VALIDATION_FAILED'));
      }

      let verified;
      try {
        verified = await options.verifyStatement(structuredClone(input.envelope));
      } catch {
        return err(appError('FORBIDDEN'));
      }
      if (verified.type !== envType || verified.cid !== input.envelope.cid) {
        return err(appError('FORBIDDEN'));
      }

      // CAP-9: relay accepts profile uploads only from its operator key.
      const operatorId = options.relayOperatorId?.();
      if (
        !operatorId ||
        verified.author !== operatorId ||
        ctx.actor.kind === 'anonymous' ||
        (ctx.actor.kind !== 'system' && ctx.actor.id !== operatorId)
      ) {
        return err(appError('FORBIDDEN'));
      }

      // Privacy floor & content validation.
      const floor = checkPrivacyFloor(verified.payload);
      if (!floor.ok) return floor;

      const contentRes = validateProfileContent(verified.payload, { mode: 'payload' });
      if (!contentRes.ok) return contentRes;

      const payloadParsed = profilePayloadSchema.safeParse(verified.payload);
      if (!payloadParsed.success) return err(appError('VALIDATION_FAILED'));
      const payload = payloadParsed.data;
      if (payload.publisherId !== verified.author) return err(appError('FORBIDDEN'));

      const rRepo = ctx.tx.repo(relayRepo);
      const profileRef: ProfileRef = { publisherId: payload.publisherId, code: payload.code };
      const existingByCode = collectAll(rRepo, { ref: profileRefKey(profileRef) });

      // Idempotent by statementCid.
      const replay = existingByCode.find((r) => r.data.statementCid === verified.cid);
      if (replay) {
        return ok({
          profileRef,
          version: replay.data.version,
          relayReceipt: replay.data.receipt,
        });
      }

      // Rate limit: 10 uploads per day per operator key.
      const logRepo = ctx.tx.repo(relayLogRepo);
      const logRec = logRepo.get(RELAY_LOG_ID);
      const recentUploads = (logRec?.data.uploads ?? []).filter((t) => Date.parse(t) > ctx.clock.now() - DAY_MS);
      if (recentUploads.length >= MAX_RELAY_UPLOADS_PER_DAY) {
        return err(appError('RATE_LIMITED', { retryAfterMs: Math.max(1, Date.parse(recentUploads[0]!) + DAY_MS - ctx.clock.now()) }));
      }

      // Version monotonicity & conflict check.
      for (const r of existingByCode) {
        if (payload.version <= r.data.version) return err(appError('CONFLICT_STATE'));
      }

      const content = contentRes.value;
      const sortedPrior = [...existingByCode].sort((a, b) => b.data.version - a.data.version);
      const baseline = sortedPrior[0]?.data.profile ?? BUNDLED_GENERIC_PROFILE;
      const governedDiffers = !governedEqual(content, baseline);
      const now = nowIso(ctx);

      let verifiedDecisionCid = payload.decisionCid;
      if (governedDiffers) {
        const priorDecisionCids: string[] = [];
        for (const r of sortedPrior) {
          if (r.data.profile.decisionCid) priorDecisionCids.push(r.data.profile.decisionCid);
          if (r.data.profile.proposalId) priorDecisionCids.push(r.data.profile.proposalId);
        }
        if (
          (payload.proposalId !== undefined && priorDecisionCids.includes(payload.proposalId)) ||
          (payload.decisionCid !== undefined && priorDecisionCids.includes(payload.decisionCid))
        ) {
          return err(profileError('GOVERNANCE_PROFILE_PROPOSAL_REQUIRED'));
        }
        const changeDigest = await computeChangeDigest(payload.code, content);
        const dec = await options.verifyProposal({
          publisherId: payload.publisherId,
          targetType: 'jurisdiction_profile',
          targetRefs: [payload.code],
          changeDigest,
          asOf: now,
          asOfSource: 'relay_receipt',
          ...(payload.proposalId ? { proposalId: payload.proposalId } : {}),
          ...(payload.decisionCid ? { decisionCid: payload.decisionCid } : {}),
          ...(payload.decision ? { decision: payload.decision } : {}),
          priorDecisionCids,
        });
        if (!dec.valid) return err(profileError('GOVERNANCE_PROFILE_PROPOSAL_REQUIRED'));
        verifiedDecisionCid = dec.decisionCid;
      }

      const relayId = options.relayId?.() ?? 'relay:local';
      let relayReceipt: RelayReceipt;
      if (options.signRelayReceipt) {
        relayReceipt = await options.signRelayReceipt(verified.cid, now);
      } else {
        const receiptSig = await sha256Hex(`${relayId}|${verified.cid}|${now}`);
        relayReceipt = {
          schema: RELAY_RECEIPT_SCHEMA,
          relayId,
          receivedAt: now,
          cid: verified.cid,
          keyId: operatorId,
          sig: `sig-${receiptSig.slice(0, 40)}`,
        };
      }

      // Supersede active relay profile for the same ProfileRef.
      for (const r of existingByCode) {
        if (r.data.status === 'active') {
          const retired = rRepo.put(
            r.id,
            { ...r.data, status: 'retired', profile: { ...r.data.profile, status: 'retired', updatedAt: now } },
            { expectedRevision: r.revision },
          );
          if (!retired.ok) return retired;
        }
      }

      const recordId = ctx.ids.next();
      const { unresolved } = resolveProfileCategories(ctx.tx, content.restrictedCategoryIds, content.taxonomyRef?.publisherId);
      const profileData: JurisdictionProfileData = {
        tenantId: ctx.tenantId,
        publisherId: payload.publisherId,
        code: content.code,
        version: payload.version,
        name: content.name,
        countryCodes: content.countryCodes,
        retentionOverrides: content.retentionOverrides,
        ...(content.minimumAge !== undefined ? { minimumAge: content.minimumAge } : {}),
        ...(content.ageGate !== undefined ? { ageGate: content.ageGate } : {}),
        requiredNotices: content.requiredNotices,
        restrictedCategoryIds: content.restrictedCategoryIds,
        ...(content.taxonomyRef !== undefined ? { taxonomyRef: content.taxonomyRef } : {}),
        unresolvedCategoryIds: unresolved,
        ...(content.cashLimit !== undefined ? { cashLimit: content.cashLimit } : {}),
        ...(content.breachNotificationHours !== undefined ? { breachNotificationHours: content.breachNotificationHours } : {}),
        disclaimerKey: content.disclaimerKey,
        status: 'active',
        ...(payload.proposalId !== undefined ? { proposalId: payload.proposalId } : {}),
        ...(verifiedDecisionCid !== undefined ? { decisionCid: verifiedDecisionCid } : {}),
        ...(content.effectiveFrom !== undefined ? { effectiveFrom: content.effectiveFrom } : {}),
        activatedAt: now,
        activatedAtSource: 'relay_receipt',
        provenance: {
          originRelay: relayId,
          receivedAt: now,
          verifiedAt: now,
          statementCid: verified.cid,
          bundled: false,
        },
        createdAt: now,
        updatedAt: now,
      };

      const saved = rRepo.put(
        recordId,
        {
          publisherId: payload.publisherId,
          code: content.code,
          version: payload.version,
          status: 'active',
          statementCid: verified.cid,
          envelope: input.envelope,
          receipt: relayReceipt,
          profile: profileData,
        },
        { expectedRevision: 0 },
      );
      if (!saved.ok) return saved;

      const logSaved = logRepo.put(RELAY_LOG_ID, { uploads: [...recentUploads, now] }, { expectedRevision: logRec?.revision ?? 0 });
      if (!logSaved.ok) return logSaved;

      ctx.emit(jurisdictionProfileActivated, {
        aggregate: { type: 'jurisdiction_profile', id: recordId },
        revision: saved.value.revision,
        payload: {
          profileRef,
          profileId: recordId,
          version: payload.version,
          change: 'released',
          status: 'active',
          scope: 'relay',
          statementCid: verified.cid,
        },
      });
      ctx.log.info('jurisdiction_profile.activated', {
        profileRef,
        version: payload.version,
        change: 'released',
        correlationId: ctx.correlationId,
      });

      return ok({
        profileRef,
        version: payload.version,
        relayReceipt,
      });
    },
  });

  const get = defineQuery({
    name: 'governance.jurisdiction_profile.get',
    module: JURISDICTION_MODULE,
    capability: 'governance.jurisdiction_profile.read',
    input: z.union([
      z.strictObject({ profileRef: profileRefSchema, version: z.int().min(1).optional() }),
      z.strictObject({ profileId: uuid() }),
    ]),
    handler(ctx, input) {
      const repo = ctx.tx.repo(profileRepo);
      if ('profileId' in input) {
        const rec = repo.get(input.profileId);
        if (rec) return ok({ profile: toProfile(rec.id, rec.revision, rec.data) });
        if (input.profileId === BUNDLED_GENERIC_PROFILE.id) return ok({ profile: BUNDLED_GENERIC_PROFILE });
        return err(appError('NOT_FOUND'));
      }
      const lookupRef =
        input.profileRef.publisherId === BUNDLED_PROJECT_PUBLISHER_ID && options.pinnedProfilesPublisherId?.()
          ? resolveCodeToProfileRef(input.profileRef.code, options)
          : input.profileRef;
      const rows = collectAll(repo, { ref: profileRefKey(lookupRef) });
      if (input.version !== undefined) {
        const exact = rows.find((r) => r.data.version === input.version);
        if (exact) return ok({ profile: toProfile(exact.id, exact.revision, exact.data) });
        if (isBundledRef(input.profileRef) && input.version === 1) return ok({ profile: BUNDLED_GENERIC_PROFILE });
        return err(appError('NOT_FOUND'));
      }
      const verified = rows.filter((r) => isVerifiedProfile(r.data));
      const pick =
        verified.find((r) => r.data.status === 'active') ??
        [...verified].sort((a, b) => b.data.version - a.data.version)[0] ??
        rows.find((r) => r.data.status === 'draft');
      if (pick) return ok({ profile: toProfile(pick.id, pick.revision, pick.data) });
      if (isBundledRef(input.profileRef)) return ok({ profile: BUNDLED_GENERIC_PROFILE });
      return err(appError('NOT_FOUND'));
    },
  });

  const list = defineQuery({
    name: 'governance.jurisdiction_profile.list',
    module: JURISDICTION_MODULE,
    capability: 'governance.jurisdiction_profile.read',
    input: z.strictObject({
      publisherId: didKeySchema.optional(),
      status: profileStatusSchema.optional(),
      cursor: z.string().max(500).optional(),
      limit: z.int().min(1).max(50).default(50),
    }),
    handler(ctx, input) {
      const repo = ctx.tx.repo(profileRepo);
      if (input.publisherId !== undefined && input.status !== undefined) {
        // Both filters provided: page via publisher index and filter status.
        const filtered = collectAll(repo, { publisher: input.publisherId })
          .filter((r) => r.data.status === input.status)
          .sort((a, b) => a.id.localeCompare(b.id));
        const start = input.cursor ? filtered.findIndex((r) => r.id > input.cursor!) : 0;
        const offset = start < 0 ? filtered.length : start;
        const slice = filtered.slice(offset, offset + input.limit);
        const last = slice[slice.length - 1];
        const nextCursor = offset + input.limit < filtered.length && last ? last.id : undefined;
        return ok({
          items: slice.map((r) => toProfile(r.id, r.revision, r.data)),
          ...(nextCursor ? { nextCursor } : {}),
        });
      }
      const where =
        input.publisherId !== undefined
          ? { publisher: input.publisherId }
          : input.status !== undefined
            ? { status: input.status }
            : undefined;
      const page = repo.query({
        ...(where ? { where } : {}),
        limit: input.limit,
        ...(input.cursor ? { cursor: input.cursor } : {}),
      });
      if (!page.ok) return page;
      return ok({
        items: page.value.items.map((r) => toProfile(r.id, r.revision, r.data)),
        ...(page.value.nextCursor ? { nextCursor: page.value.nextCursor } : {}),
      });
    },
  });

  const resolve = defineQuery({
    name: 'governance.jurisdiction_profile.resolve',
    module: JURISDICTION_MODULE,
    capability: 'governance.jurisdiction_profile.read',
    surface: 'both',
    input: z.strictObject({
      profileRefs: z.array(profileRefSchema).min(1).max(MAX_SELECTED_PROFILES).optional(),
      regionCountry: countryCodeSchema.optional(),
      categoryId: uuid().optional(),
      action: resolveActionSchema.optional(),
      recordCreatedAt: timestamp().optional(),
    }),
    handler(ctx, input) {
      const pRepo = ctx.tx.repo(profileRepo);
      const sel = ctx.tx.repo(selectionRepo).get(SELECTION_RECORD_ID)?.data;
      const rRepo = ctx.tx.repo(relayRepo);

      // Resolve category aliases through F18.S01.M03 taxonomy if loaded.
      const cats = ctx.tx.repo(categoryRepo);
      const getCat = (id: string) => {
        const c = cats.get(id);
        return c ? nodeOf(c.id, c.data) : undefined;
      };
      const resolveCatId = (id: string): string | undefined => resolveIn(getCat, id)?.resolvedId;
      const resolvedCategoryId = input.categoryId !== undefined ? resolveCatId(input.categoryId) : undefined;

      const candidates: MergeCandidate[] = [];
      let forceFallback = false;

      if (input.profileRefs !== undefined) {
        const selMap = new Map((sel?.entries ?? []).map((e) => [profileRefKey(e.profileRef), e] as const));
        for (const rawRef of input.profileRefs) {
          const ref =
            rawRef.publisherId === BUNDLED_PROJECT_PUBLISHER_ID && options.pinnedProfilesPublisherId?.()
              ? resolveCodeToProfileRef(rawRef.code, options)
              : rawRef;
          const key = profileRefKey(ref);
          const selEntry = selMap.get(key) ?? selMap.get(profileRefKey(rawRef));
          const rows = collectAll(pRepo, { ref: key });
          const rec =
            (selEntry ? rows.find((r) => r.data.version === selEntry.versionInUse && isVerifiedProfile(r.data)) : undefined) ??
            rows.find((r) => r.data.status === 'active' && isVerifiedProfile(r.data));
          if (rec) {
            candidates.push({
              profile: toProfile(rec.id, rec.revision, rec.data),
              ...(selEntry?.retentionFloorBeforeUpgrade ? { retentionFloor: selEntry.retentionFloorBeforeUpgrade } : {}),
              ...(selEntry?.retentionFloorHistory ? { retentionFloorHistory: selEntry.retentionFloorHistory } : {}),
            });
          } else if (isBundledRef(rawRef)) {
            candidates.push({ profile: BUNDLED_GENERIC_PROFILE });
            forceFallback = true;
          } else {
            // Check relay hosting profiles as well when running on a relay.
            const relayRec = collectAll(rRepo, { ref: key }).find((r) => r.data.status === 'active');
            if (relayRec) {
              candidates.push({ profile: toProfile(relayRec.id, relayRec.revision, relayRec.data.profile) });
            }
          }
        }
      } else if (sel && sel.entries.length > 0) {
        for (const e of sel.entries) {
          const key = profileRefKey(e.profileRef);
          const rows = collectAll(pRepo, { ref: key });
          const rec =
            rows.find((r) => r.data.version === e.versionInUse && isVerifiedProfile(r.data)) ??
            rows.find((r) => r.data.status === 'active' && isVerifiedProfile(r.data));
          if (rec) {
            candidates.push({
              profile: toProfile(rec.id, rec.revision, rec.data),
              ...(e.retentionFloorBeforeUpgrade ? { retentionFloor: e.retentionFloorBeforeUpgrade } : {}),
              ...(e.retentionFloorHistory ? { retentionFloorHistory: e.retentionFloorHistory } : {}),
            });
          } else if (isBundledRef(e.profileRef)) {
            candidates.push({ profile: BUNDLED_GENERIC_PROFILE });
            forceFallback = true;
          }
        }
      } else {
        // Relay hosting fallback when no vault selection exists.
        const relayActive = collectAll(rRepo, { status: 'active' });
        for (const rr of relayActive) {
          candidates.push({ profile: toProfile(rr.id, rr.revision, rr.data.profile) });
        }
      }

      const result = mergeProfiles(candidates, {
        ...(input.regionCountry !== undefined ? { regionCountry: input.regionCountry } : {}),
        ...(input.categoryId !== undefined ? { categoryId: input.categoryId } : {}),
        ...(resolvedCategoryId !== undefined ? { resolvedCategoryId } : {}),
        resolveCategoryId: resolveCatId,
        ...(input.action !== undefined ? { action: input.action } : {}),
        ...(sel?.declaredAgeAtLeast !== undefined ? { declaredAgeAtLeast: sel.declaredAgeAtLeast } : {}),
        ...(input.recordCreatedAt !== undefined ? { recordCreatedAt: input.recordCreatedAt } : {}),
        ...(forceFallback && candidates.length === 0 ? { forceFallback: true } : {}),
      });

      return ok(result);
    },
  });

  const compare = defineQuery({
    name: 'governance.jurisdiction_profile.compare',
    module: JURISDICTION_MODULE,
    capability: 'governance.jurisdiction_profile.read',
    input: z.strictObject({
      profileRef: profileRefSchema,
      fromVersion: z.int().min(1).optional(),
      toVersion: z.int().min(1),
    }),
    handler(ctx, input) {
      const rows = collectAll(ctx.tx.repo(profileRepo), { ref: profileRefKey(input.profileRef) });
      const toRec = rows.find((r) => r.data.version === input.toVersion);
      if (!toRec) return err(appError('NOT_FOUND'));

      let fromProfile: JurisdictionProfile;
      if (input.fromVersion !== undefined) {
        const fromRec = rows.find((r) => r.data.version === input.fromVersion);
        if (!fromRec) return err(appError('NOT_FOUND'));
        fromProfile = toProfile(fromRec.id, fromRec.revision, fromRec.data);
      } else {
        const prior = rows
          .filter((r) => r.data.version < input.toVersion && isVerifiedProfile(r.data))
          .sort((a, b) => b.data.version - a.data.version)[0];
        fromProfile = prior ? toProfile(prior.id, prior.revision, prior.data) : BUNDLED_GENERIC_PROFILE;
      }

      return ok({
        fields: compareProfiles(fromProfile, toProfile(toRec.id, toRec.revision, toRec.data)),
      });
    },
  });

  const relayLatest = defineQuery({
    name: 'governance.jurisdiction_profile.relay_latest',
    module: JURISDICTION_MODULE,
    capability: 'governance.jurisdiction_profile.relay_read',
    surface: 'relay',
    auth: 'public',
    input: z.strictObject({
      code: profileCodeSchema.optional(),
    }),
    handler(ctx, input) {
      const rRepo = ctx.tx.repo(relayRepo);
      const rows =
        input.code !== undefined
          ? collectAll(rRepo, { code: input.code }).filter((r) => r.data.status === 'active')
          : collectAll(rRepo, { status: 'active' });
      if (input.code !== undefined && rows.length === 0) return err(appError('NOT_FOUND'));
      rows.sort((a, b) => a.data.code.localeCompare(b.data.code) || b.data.version - a.data.version);
      return ok({
        items: rows.map((r) => ({ envelope: r.data.envelope, receipt: r.data.receipt })),
      });
    },
  });

  const onCategoryChanged = defineSubscriber({
    name: 'governance.jurisdiction_category_changed',
    module: JURISDICTION_MODULE,
    events: [categoryChanged],
    handler(ctx, envelope) {
      const repo = ctx.tx.repo(profileRepo);
      const changedId = envelope.payload.categoryId;
      const mergedInto = envelope.payload.mergedInto;
      const now = nowIso(ctx);
      for (const rec of collectAll(repo)) {
        if (rec.data.status === 'retired') continue;
        let ids = rec.data.restrictedCategoryIds;
        let touched = ids.includes(changedId) || rec.data.unresolvedCategoryIds.includes(changedId);
        if (mergedInto && ids.includes(changedId)) {
          ids = [...new Set(ids.map((id) => (id === changedId ? mergedInto : id)))];
          touched = true;
        }
        if (!touched && rec.data.unresolvedCategoryIds.length === 0) continue;
        const { unresolved } = resolveProfileCategories(ctx.tx, ids, rec.data.taxonomyRef?.publisherId);
        const changedIds = ids.length !== rec.data.restrictedCategoryIds.length || ids.some((v, i) => v !== rec.data.restrictedCategoryIds[i]);
        const changedUnresolved =
          unresolved.length !== rec.data.unresolvedCategoryIds.length ||
          unresolved.some((v, i) => v !== rec.data.unresolvedCategoryIds[i]);
        if (changedIds || changedUnresolved) {
          const saved = repo.put(
            rec.id,
            { ...rec.data, restrictedCategoryIds: ids, unresolvedCategoryIds: unresolved, updatedAt: now },
            { expectedRevision: rec.revision },
          );
          if (!saved.ok) return saved;
        }
      }
      return ok(undefined);
    },
  });

  const onProposalDecided = defineSubscriber({
    name: 'governance.jurisdiction_proposal_decided',
    module: JURISDICTION_MODULE,
    events: [policyProposalDecided],
    async handler(ctx, envelope) {
      if (envelope.payload.outcome !== 'approved') return ok(undefined);
      const pendRepo = ctx.tx.repo(pendingRepo);
      const pending = collectAll(pendRepo, { status: 'pending' }).filter((r) => r.data.reason === 'decision_unavailable');
      for (const p of pending) {
        const matchesProposal = p.data.proposalId !== undefined && p.data.proposalId === envelope.payload.proposalId;
        const matchesTarget =
          p.data.publisherId === envelope.payload.publisherId &&
          envelope.payload.targetType === 'jurisdiction_profile' &&
          envelope.payload.targetRefs.includes(p.data.code);
        if (!matchesProposal && !matchesTarget) continue;

        await receiveProfileStatement(ctx, options, {
          envelope: p.data.envelope,
          ...(p.data.receipt ? { receipt: p.data.receipt } : {}),
          provenance: {
            ...(p.data.originRelay ? { originRelay: p.data.originRelay } : {}),
            receivedAt: p.data.receivedAt,
          },
        });
      }
      return ok(undefined);
    },
  });

  /** Statement type to handler for F18.S02.M01 PendingApplyPort and F11 inbound router. */
  const statementHandlers = {
    [JURISDICTION_PROFILE_TYPE]: (ctx: CommandContext, statement: ReceiveInput): Promise<Result<ReceiveOutput, AppError>> =>
      receiveProfileStatement(ctx, options, statement),
    [JURISDICTION_PROFILE_RETIREMENT_TYPE]: (ctx: CommandContext, statement: ReceiveInput): Promise<Result<ReceiveOutput, AppError>> =>
      receiveProfileStatement(ctx, options, statement),
  } as const;

  return {
    draft,
    release,
    retire,
    receive,
    select,
    confirmUpgrade,
    relayUpload,
    get,
    list,
    resolve,
    compare,
    relayLatest,
    onCategoryChanged,
    onProposalDecided,
    statementHandlers,
    all: [
      draft,
      release,
      retire,
      receive,
      select,
      confirmUpgrade,
      relayUpload,
      get,
      list,
      resolve,
      compare,
      relayLatest,
      onCategoryChanged,
      onProposalDecided,
    ] as const,
  };
}
