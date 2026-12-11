// Inbound statement verification, pending hold, supersession, selection upgrade check and relay hosting (F18.S01.M01).
import {
  appError,
  canonicalJson,
  err,
  ok,
  type AppError,
  type Clock,
  type Emit,
  type IdGen,
  type Logger,
  type Result,
  type WriteScope,
} from '@classrup/kernel';
import { collectAll } from '../goods/index.ts';
import { looserFieldsBetween } from './merge.ts';
import {
  BUNDLED_GENERIC_CODE,
  BUNDLED_GENERIC_PROFILE,
  BUNDLED_PROJECT_PUBLISHER_ID,
  JURISDICTION_PROFILE_RETIREMENT_TYPE,
  JURISDICTION_PROFILE_TYPE,
  KEEP_VERSIONS,
  MAX_PROFILE_BYTES,
  PENDING_TTL_MS,
  SELECTION_RECORD_ID,
  isVerifiedProfile,
  jurisdictionProfileActivated,
  pendingRepo,
  profileError,
  profilePayloadSchema,
  profileRefKey,
  profileRepo,
  retirementPayloadSchema,
  selectionRepo,
  type JurisdictionProfile,
  type JurisdictionProfileData,
  type PendingProfileRecord,
  type PendingReason,
  type ProfileRef,
} from './model.ts';
import {
  discardExpiredPendingProfiles,
  purgeOldProfileVersions,
  readPriorDecisionCids,
  recordUsedDecision,
  type JurisdictionsOptions,
  type VerifiedStatement,
} from './ports.ts';
import {
  checkPrivacyFloor,
  computeChangeDigest,
  governedEqual,
  resolveProfileCategories,
  validateProfileContent,
} from './validate.ts';

export interface ApplyScope {
  readonly tenantId: string;
  readonly correlationId: string;
  readonly clock: Clock;
  readonly ids: IdGen;
  readonly log: Logger;
  readonly tx: WriteScope;
  readonly emit: Emit;
}

export interface ReceiveInput {
  readonly envelope: { readonly cid: string; readonly type: string; readonly [field: string]: unknown };
  readonly receipt?: { readonly receivedAt: string; readonly [field: string]: unknown } | undefined;
  readonly provenance: { readonly originRelay?: string | undefined; readonly receivedAt: string; readonly bundled?: boolean | undefined };
  readonly ownerConfirmed?: boolean | undefined;
}

export interface ReceiveOutput {
  readonly profileId?: string;
  readonly profileRef?: ProfileRef;
  readonly stored: boolean;
  readonly pendingId?: string;
  readonly pendingReason?: PendingReason;
  readonly errorCode?: string;
  readonly selectionState?: 'current' | 'upgrade_pending';
}

export function utf8Length(value: unknown): number {
  return new TextEncoder().encode(canonicalJson(value)).length;
}

const nowIso = (ctx: Pick<ApplyScope, 'clock'>): string => new Date(ctx.clock.now()).toISOString();

async function holdInPending(
  ctx: ApplyScope,
  options: JurisdictionsOptions,
  rec: Omit<PendingProfileRecord, 'expiresAt' | 'status'>,
): Promise<Result<string, AppError>> {
  const pend = ctx.tx.repo(pendingRepo);
  const existing = pend.get(rec.statementCid);
  const expiresAt = new Date(Date.parse(rec.receivedAt) + PENDING_TTL_MS).toISOString();
  // Discard older pending versions for the same ProfileRef (PendingStatement invariant).
  const ref = `${rec.publisherId}|${rec.code}`;
  for (const row of collectAll(pend, { ref })) {
    if (row.id !== rec.statementCid && row.data.status === 'pending' && row.data.version <= rec.version) {
      pend.put(row.id, { ...row.data, status: 'discarded' }, { expectedRevision: row.revision });
    }
  }
  const full: PendingProfileRecord = { ...rec, expiresAt, status: 'pending' };
  const saved = pend.put(rec.statementCid, full, { expectedRevision: existing?.revision ?? 0 });
  if (!saved.ok) return saved;
  await options.holdPending?.(full);
  return ok(rec.statementCid);
}

/**
 * Shared inbound path for `governance.jurisdiction_profile.receive`, `statementHandlers`,
 * and `governance.policy_proposal.decided` retries.
 */
export async function receiveProfileStatement(
  ctx: ApplyScope,
  options: JurisdictionsOptions,
  input: ReceiveInput,
): Promise<Result<ReceiveOutput, AppError>> {
  discardExpiredPendingProfiles(ctx.tx, ctx.clock.now());

  let size: number;
  try {
    size = utf8Length(input.envelope);
  } catch {
    return err(appError('VALIDATION_FAILED'));
  }
  if (size > MAX_PROFILE_BYTES) return err(appError('PAYLOAD_TOO_LARGE'));

  const envType = input.envelope.type;
  if (envType !== JURISDICTION_PROFILE_TYPE && envType !== JURISDICTION_PROFILE_RETIREMENT_TYPE) {
    if (
      envType.startsWith('classrup.governance.jurisdiction_profile/') ||
      envType.startsWith('classrup.governance.jurisdiction_profile_retirement/')
    ) {
      return err(appError('UNSUPPORTED_SCHEMA_VERSION'));
    }
    return err(appError('VALIDATION_FAILED'));
  }

  let verified: VerifiedStatement;
  try {
    verified = await options.verifyStatement(structuredClone(input.envelope));
  } catch {
    return err(profileError('GOVERNANCE_PROFILE_UNTRUSTED'));
  }
  if (verified.type !== envType || verified.cid !== input.envelope.cid) {
    return err(profileError('GOVERNANCE_PROFILE_UNTRUSTED'));
  }

  if (verified.type === JURISDICTION_PROFILE_RETIREMENT_TYPE) {
    return receiveRetirement(ctx, options, input, verified);
  }

  // V03 privacy floor & content bounds BEFORE storing anything.
  const floor = checkPrivacyFloor(verified.payload);
  if (!floor.ok) return floor;

  const contentRes = validateProfileContent(verified.payload, { mode: 'payload' });
  if (!contentRes.ok) return contentRes;

  const payloadParsed = profilePayloadSchema.safeParse(verified.payload);
  if (!payloadParsed.success) return err(appError('VALIDATION_FAILED'));
  const payload = payloadParsed.data;
  const content = contentRes.value;

  if (verified.author !== payload.publisherId) {
    return err(profileError('GOVERNANCE_PROFILE_UNTRUSTED'));
  }

  // F07 key status check at first sight; revoked keys quarantined.
  const keyState = options.keyStatus ? await options.keyStatus(verified.author, verified.signerKey) : 'active';
  if (keyState !== 'active') {
    return err(profileError('GOVERNANCE_PROFILE_UNTRUSTED'));
  }

  const profileRef: ProfileRef = { publisherId: payload.publisherId, code: payload.code };
  const pRepo = ctx.tx.repo(profileRepo);
  const pendRepo = ctx.tx.repo(pendingRepo);

  // Idempotent by statementCid.
  const byCid = collectAll(pRepo, { cid: verified.cid });
  if (byCid.length > 0) {
    const existing = byCid[0]!;
    return ok({
      profileId: existing.id,
      profileRef,
      stored: true,
    });
  }

  // V09 version monotonicity & equivocation check.
  const existingVersions = collectAll(pRepo, { ref: profileRefKey(profileRef) }).filter((r) => isVerifiedProfile(r.data));
  for (const r of existingVersions) {
    if (r.data.version === payload.version) {
      if (r.data.provenance.statementCid !== verified.cid) return err(appError('CONFLICT_STATE'));
    }
    if (payload.version < r.data.version) {
      return err(appError('CONFLICT_STATE'));
    }
  }

  // Verify ownerConfirmed comes strictly from pending inbox (CAP / authz rule).
  if (input.ownerConfirmed === true) {
    const inLocalPending = pendRepo.get(verified.cid)?.data.status === 'pending';
    const inExternalPending = options.isPendingInInbox ? await options.isPendingInInbox(verified.cid) : false;
    if (!inLocalPending && !inExternalPending) {
      return err(appError('FORBIDDEN'));
    }
  }

  const isBundledGeneric =
    input.provenance.bundled === true &&
    payload.publisherId === BUNDLED_PROJECT_PUBLISHER_ID &&
    payload.code === BUNDLED_GENERIC_CODE;

  // V08 trusted-publisher check.
  if (!isBundledGeneric && input.ownerConfirmed !== true) {
    const trust = options.trustStatus ? await options.trustStatus(payload.publisherId, 'profiles') : 'untrusted';
    if (trust === 'untrusted' || trust === 'paused') {
      const reason: PendingReason = trust === 'paused' ? 'paused_publisher' : 'untrusted_publisher';
      const held = await holdInPending(ctx, options, {
        statementCid: verified.cid,
        statementType: JURISDICTION_PROFILE_TYPE,
        publisherId: payload.publisherId,
        code: payload.code,
        version: payload.version,
        ...(payload.proposalId ? { proposalId: payload.proposalId } : {}),
        envelope: input.envelope,
        ...(input.receipt ? { receipt: input.receipt } : {}),
        ...(input.provenance.originRelay ? { originRelay: input.provenance.originRelay } : {}),
        receivedAt: input.provenance.receivedAt,
        reason,
      });
      if (!held.ok) return held;
      return ok({ profileRef, stored: false, pendingId: held.value, pendingReason: reason });
    }
  }

  // V07 / V13 governed-field diff & proposal decision verification.
  const sortedPrior = [...existingVersions].sort((a, b) => b.data.version - a.data.version);
  const previous = sortedPrior[0];
  const baseline = previous?.data ?? BUNDLED_GENERIC_PROFILE;
  const governedDiffers = !isBundledGeneric && !governedEqual(content, baseline);

  // Anchored release time (relay receipt preferred, else publisher claim; NEVER receiver clock).
  const activatedAt = input.receipt?.receivedAt ?? payload.releasedAt;
  const activatedAtSource = input.receipt?.receivedAt ? ('relay_receipt' as const) : ('publisher_claim' as const);

  let verifiedDecisionCid = payload.decisionCid;
  if (governedDiffers) {
    const priorDecisionCids = readPriorDecisionCids(ctx.tx, profileRef);
    // V13: a decision already recorded for an earlier version of the same ProfileRef cannot approve a later version.
    if (
      (payload.proposalId !== undefined && priorDecisionCids.includes(payload.proposalId)) ||
      (payload.decisionCid !== undefined && priorDecisionCids.includes(payload.decisionCid))
    ) {
      return err(profileError('GOVERNANCE_PROFILE_PROPOSAL_REQUIRED'));
    }

    const changeDigest = await computeChangeDigest(payload.code, content);
    const check = await options.verifyProposal({
      publisherId: payload.publisherId,
      targetType: 'jurisdiction_profile',
      targetRefs: [payload.code],
      changeDigest,
      asOf: activatedAt,
      asOfSource: activatedAtSource,
      ...(payload.proposalId ? { proposalId: payload.proposalId } : {}),
      ...(payload.decisionCid ? { decisionCid: payload.decisionCid } : {}),
      ...(payload.decision ? { decision: payload.decision } : {}),
      priorDecisionCids,
    });
    if (!check.valid) {
      if (check.reason === 'reused_decision') {
        return err(profileError('GOVERNANCE_PROFILE_PROPOSAL_REQUIRED'));
      }
      const held = await holdInPending(ctx, options, {
        statementCid: verified.cid,
        statementType: JURISDICTION_PROFILE_TYPE,
        publisherId: payload.publisherId,
        code: payload.code,
        version: payload.version,
        ...(payload.proposalId ? { proposalId: payload.proposalId } : {}),
        envelope: input.envelope,
        ...(input.receipt ? { receipt: input.receipt } : {}),
        ...(input.provenance.originRelay ? { originRelay: input.provenance.originRelay } : {}),
        receivedAt: input.provenance.receivedAt,
        reason: 'decision_unavailable',
      });
      if (!held.ok) return held;
      return ok({
        profileRef,
        stored: false,
        pendingId: held.value,
        pendingReason: 'decision_unavailable',
        errorCode: 'GOVERNANCE_PROFILE_PROPOSAL_REQUIRED',
      });
    }
    verifiedDecisionCid = check.decisionCid;
  }

  // Apply verified profile version atomically.
  const now = nowIso(ctx);
  const { unresolved } = resolveProfileCategories(ctx.tx, content.restrictedCategoryIds, content.taxonomyRef?.publisherId);

  for (const r of sortedPrior) {
    if (r.data.status === 'active') {
      const retired = pRepo.put(r.id, { ...r.data, status: 'retired', updatedAt: now }, { expectedRevision: r.revision });
      if (!retired.ok) return retired;
    }
  }

  const profileId = ctx.ids.next();
  const data: JurisdictionProfileData = {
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
    activatedAt,
    activatedAtSource,
    provenance: {
      ...(input.provenance.originRelay ? { originRelay: input.provenance.originRelay } : {}),
      receivedAt: input.provenance.receivedAt,
      verifiedAt: now,
      statementCid: verified.cid,
      bundled: input.provenance.bundled ?? false,
    },
    createdAt: now,
    updatedAt: now,
  };

  const saved = pRepo.put(profileId, data, { expectedRevision: 0 });
  if (!saved.ok) return saved;

  const decRec = recordUsedDecision(ctx.tx, profileRef, payload.proposalId, verifiedDecisionCid);
  if (!decRec.ok) return decRec;

  // Update pending records if this was previously held.
  const pendRow = pendRepo.get(verified.cid);
  if (pendRow) {
    pendRepo.put(verified.cid, { ...pendRow.data, status: 'applied' }, { expectedRevision: pendRow.revision });
  }
  for (const row of collectAll(pendRepo, { ref: profileRefKey(profileRef) })) {
    if (row.id !== verified.cid && row.data.status === 'pending' && row.data.version <= payload.version) {
      pendRepo.put(row.id, { ...row.data, status: 'discarded' }, { expectedRevision: row.revision });
    }
  }

  // Enforce RET-STANDARD last-3-versions retention per ProfileRef.
  purgeOldProfileVersions(ctx.tx, KEEP_VERSIONS);

  // Check if selected in local ProfileSelection and whether upgrade has looser fields.
  const newProfile: JurisdictionProfile = { id: profileId, revision: saved.value.revision, ...data };
  const sRepo = ctx.tx.repo(selectionRepo);
  const sel = sRepo.get(SELECTION_RECORD_ID);
  let selectionState: 'current' | 'upgrade_pending' | undefined;
  let emitChange: 'released' | 'upgrade_pending' | 'upgraded' = 'released';

  if (sel) {
    const idx = sel.data.entries.findIndex(
      (e) => e.profileRef.publisherId === profileRef.publisherId && e.profileRef.code === profileRef.code,
    );
    if (idx >= 0) {
      const entry = sel.data.entries[idx]!;
      const inUseRec = existingVersions.find((r) => r.data.version === entry.versionInUse);
      const looser = inUseRec
        ? looserFieldsBetween({ id: inUseRec.id, revision: inUseRec.revision, ...inUseRec.data }, newProfile)
        : [];
      const nextEntries = [...sel.data.entries];
      if (looser.length > 0) {
        nextEntries[idx] = {
          ...entry,
          upgradePending: {
            profileRef,
            version: payload.version,
            looserFields: looser,
            effectiveFrom: payload.effectiveFrom ?? activatedAt,
          },
        };
        selectionState = 'upgrade_pending';
        emitChange = 'upgrade_pending';
      } else {
        const { upgradePending: _up, declinedVersion: _dv, ...restEntry } = entry;
        nextEntries[idx] = { ...restEntry, versionInUse: payload.version };
        selectionState = 'current';
        emitChange = 'upgraded';
      }
      const sPut = sRepo.put(SELECTION_RECORD_ID, { ...sel.data, entries: nextEntries, updatedAt: now }, { expectedRevision: sel.revision });
      if (!sPut.ok) return sPut;
    }
  }

  ctx.emit(jurisdictionProfileActivated, {
    aggregate: { type: 'jurisdiction_profile', id: profileId },
    revision: saved.value.revision,
    payload: {
      profileRef,
      profileId,
      version: payload.version,
      change: emitChange,
      status: 'active',
      scope: 'vault',
      statementCid: verified.cid,
    },
  });
  ctx.log.info('jurisdiction_profile.activated', {
    profileRef,
    version: payload.version,
    change: emitChange,
    correlationId: ctx.correlationId,
  });

  return ok({
    profileId,
    profileRef,
    stored: true,
    ...(selectionState ? { selectionState } : {}),
  });
}

async function receiveRetirement(
  ctx: ApplyScope,
  options: JurisdictionsOptions,
  input: ReceiveInput,
  verified: VerifiedStatement,
): Promise<Result<ReceiveOutput, AppError>> {
  const parsed = retirementPayloadSchema.safeParse(verified.payload);
  if (!parsed.success) return err(appError('VALIDATION_FAILED'));
  const payload = parsed.data;
  if (verified.author !== payload.publisherId) return err(profileError('GOVERNANCE_PROFILE_UNTRUSTED'));

  const keyState = options.keyStatus ? await options.keyStatus(verified.author, verified.signerKey) : 'active';
  if (keyState !== 'active') return err(profileError('GOVERNANCE_PROFILE_UNTRUSTED'));

  const pendRepo = ctx.tx.repo(pendingRepo);
  if (input.ownerConfirmed === true) {
    const inLocalPending = pendRepo.get(verified.cid)?.data.status === 'pending';
    const inExternalPending = options.isPendingInInbox ? await options.isPendingInInbox(verified.cid) : false;
    if (!inLocalPending && !inExternalPending) {
      return err(appError('FORBIDDEN'));
    }
  }

  const profileRef: ProfileRef = { publisherId: payload.publisherId, code: payload.code };
  if (input.ownerConfirmed !== true) {
    const trust = options.trustStatus ? await options.trustStatus(payload.publisherId, 'profiles') : 'untrusted';
    if (trust === 'untrusted' || trust === 'paused') {
      const reason: PendingReason = trust === 'paused' ? 'paused_publisher' : 'untrusted_publisher';
      const held = await holdInPending(ctx, options, {
        statementCid: verified.cid,
        statementType: JURISDICTION_PROFILE_RETIREMENT_TYPE,
        publisherId: payload.publisherId,
        code: payload.code,
        version: payload.version,
        envelope: input.envelope,
        ...(input.receipt ? { receipt: input.receipt } : {}),
        ...(input.provenance.originRelay ? { originRelay: input.provenance.originRelay } : {}),
        receivedAt: input.provenance.receivedAt,
        reason,
      });
      if (!held.ok) return held;
      return ok({ profileRef, stored: false, pendingId: held.value, pendingReason: reason });
    }
  }

  const markPendingApplied = () => {
    const pendRow = pendRepo.get(verified.cid);
    if (pendRow && pendRow.data.status === 'pending') {
      pendRepo.put(verified.cid, { ...pendRow.data, status: 'applied' }, { expectedRevision: pendRow.revision });
    }
  };

  const pRepo = ctx.tx.repo(profileRepo);
  const rows = collectAll(pRepo, { ref: profileRefKey(profileRef) }).filter((r) => isVerifiedProfile(r.data));
  const target = rows.find((r) => r.data.version === payload.version && r.data.status === 'active');
  if (!target) {
    const alreadyRetired = rows.find((r) => r.data.version === payload.version && r.data.status === 'retired');
    if (alreadyRetired) {
      markPendingApplied();
      return ok({ profileId: alreadyRetired.id, profileRef, stored: true });
    }
    const superseded = [...rows].filter((r) => r.data.version > payload.version).sort((a, b) => b.data.version - a.data.version)[0];
    if (superseded) {
      markPendingApplied();
      return ok({ profileId: superseded.id, profileRef, stored: true });
    }
    return err(appError('NOT_FOUND'));
  }

  const now = nowIso(ctx);
  const saved = pRepo.put(target.id, { ...target.data, status: 'retired', updatedAt: now }, { expectedRevision: target.revision });
  if (!saved.ok) return saved;
  markPendingApplied();

  ctx.emit(jurisdictionProfileActivated, {
    aggregate: { type: 'jurisdiction_profile', id: target.id },
    revision: saved.value.revision,
    payload: {
      profileRef,
      profileId: target.id,
      version: target.data.version,
      change: 'retired',
      status: 'retired',
      scope: 'vault',
      statementCid: verified.cid,
    },
  });
  ctx.log.info('jurisdiction_profile.activated', {
    profileRef,
    version: target.data.version,
    change: 'retired',
    correlationId: ctx.correlationId,
  });

  return ok({ profileId: target.id, profileRef, stored: true });
}
