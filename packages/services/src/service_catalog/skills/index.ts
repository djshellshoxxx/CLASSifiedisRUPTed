// F03.S01.M01 Service skills catalog: P3 vault offerings and allowlisted P0 public projections.
// Never signs statements directly, holds keys, allocates envelope seqs, or issues tombstones:
// all projections go exclusively through F11.S01.M01 StatementPublisherPort.publish.
import {
  appError,
  defineCommand,
  defineQuery,
  defineSubscriber,
  err,
  ok,
  uuidv7String,
  z,
  type AnyDefinition,
  type AppError,
  type CommandContext,
  type ReadScope,
  type Result,
  type StoredRecord,
} from '@classrup/kernel';
import {
  allRows,
  asLocalCommandContext,
  checkAndRecordRateWindow,
  checkFederationPublishConsent,
  checkL2PublicCell,
  checkRegisteredCurrency,
  contentDigestCid,
  DAY_MS,
  HOUR_MS,
  isLocalPrincipal,
  MAX_RELAYS_PER_PUBLISH,
  positiveServiceMoneySchema,
  type PublicCellPort,
  type PublicStatementPublisherPort,
  type RelaySyncRecord,
  type ServicesConsentPort,
  type ServicesCurrencyPort,
  type StatementVerifyPort,
  verifyInboundStatementEnvelope,
} from '../../shared.ts';
import { findCalendarForProvider } from '../availability/index.ts';
import {
  credentialInputSchema,
  DEFAULT_MIN_BILLABLE_MINUTES,
  DRAFT_EXPIRY_DAYS,
  MAX_CREDENTIALS_PER_OFFERING,
  MAX_PUBLISHED_OFFERINGS,
  MAX_SKILLS_PER_OFFERING,
  OFFERING_SCHEMA,
  OFFERING_WRITES_PER_HOUR,
  offeringProjectionRepo,
  offeringPublishedEvent,
  offeringQuarantineRepo,
  offeringRateRepo,
  offeringRepo,
  offeringRevisedEvent,
  offeringStatusSchema,
  offeringWithdrawnEvent,
  publicOfferingProjectionSchema,
  rateTypeSchema,
  SKILLS_MODULE,
  skillsDeletionCompletedView,
  skillsDeviceKeyRevokedView,
  skillsErrors,
  skillsListingExpiredView,
  skillsListingUnpublishedView,
  type Credential,
  type PublicCredential,
  type PublicOfferingProjection,
  type ServiceOffering,
  type WithdrawReason,
} from './schema.ts';

export * from './schema.ts';

/** F18.S01.M03 skill taxonomy lookup port. */
export interface SkillTaxonomyPort {
  isValidSkill(tx: ReadScope, code: string): Result<boolean, AppError> | boolean;
}

/** F01.S01.M01 linked listing lookup port. */
export interface ServiceListingView {
  readonly id: string;
  readonly ownerId: string;
  readonly subtype: string;
  readonly status: 'draft' | 'published' | 'archived' | 'expired' | 'unpublished';
}

export interface ServiceListingPort {
  getListing(tx: ReadScope, listingId: string): Result<ServiceListingView | undefined, AppError> | ServiceListingView | undefined;
}

export interface SkillsOptions {
  localPrincipal(): string;
  /** F11.S01.M01 StatementPublisherPort implemented by F11.S01.M02. */
  readonly statementPublisher?: PublicStatementPublisherPort;
  readonly taxonomy?: SkillTaxonomyPort;
  readonly listings?: ServiceListingPort;
  readonly currency?: ServicesCurrencyPort;
  readonly publicCell?: PublicCellPort;
  readonly consent?: ServicesConsentPort;
  readonly verifyStatement?: StatementVerifyPort;
}

const DEFAULT_SKILL_RE = /^[a-z][a-z0-9_.-]{1,119}$/;

/** Builds the strict F11.S01.M01 P0 allowlist projection (drops P2 evidenceAttachmentId & all P3 fields). */
export function buildOfferingProjection(
  offering: ServiceOffering,
  providerTimeZone: string,
  seq: number,
  prev: string | null,
  publishedAt: string,
): PublicOfferingProjection {
  const credentials: PublicCredential[] = offering.credentials.map((c) => ({
    label: c.label,
    issuer: c.issuer,
    ...(c.year !== undefined ? { year: c.year } : {}),
    attestation: 'self' as const,
  }));
  return publicOfferingProjectionSchema.parse({
    offeringId: offering.id,
    providerId: offering.providerId,
    listingId: offering.listingId,
    skillCodes: [...offering.skillCodes],
    rateType: offering.rateType,
    rate: { amount: offering.rate.amount, currency: offering.rate.currency },
    ...(offering.minBillableMinutes !== undefined ? { minBillableMinutes: offering.minBillableMinutes } : {}),
    serviceAreaCell: offering.serviceAreaCell,
    providerTimeZone,
    remoteCapable: offering.remoteCapable,
    credentials,
    seq,
    prev,
    publishedAt,
  });
}

/** Resolves an offering for booking (F03.S02.M01): published local offering OR verified foreign projection. */
export function resolveBookableOffering(
  tx: ReadScope,
  offeringId: string,
):
  | {
      readonly offeringId: string;
      readonly providerId: string;
      readonly rateType: 'hourly' | 'fixed';
      readonly rate: { readonly amount: string; readonly currency: string };
      readonly providerTimeZone: string;
      readonly projectionCid: string;
    }
  | undefined {
  const own = tx.repo(offeringRepo).get(offeringId);
  if (own && own.data.status === 'published' && own.data.projectionCid && own.data.providerTimeZone) {
    return {
      offeringId: own.id,
      providerId: own.data.providerId,
      rateType: own.data.rateType,
      rate: own.data.rate,
      providerTimeZone: own.data.providerTimeZone,
      projectionCid: own.data.projectionCid,
    };
  }
  const proj = tx.repo(offeringProjectionRepo).get(offeringId);
  if (proj && proj.data.verified && !proj.data.tombstoned) {
    return {
      offeringId: proj.data.offeringId,
      providerId: proj.data.providerId,
      rateType: proj.data.projection.rateType,
      rate: proj.data.projection.rate,
      providerTimeZone: proj.data.projection.providerTimeZone,
      projectionCid: proj.data.projectionCid,
    };
  }
  return undefined;
}

/** Records a relay refusal or removal in syncState ONLY; local offering remains published (ADR-0016 §8). */
export function recordOfferingRelayRefusal(
  ctx: CommandContext,
  offeringId: string,
  relayId: string,
  relayStatement?: string,
): Result<StoredRecord<ServiceOffering>, AppError> {
  const row = ctx.tx.repo(offeringRepo).get(offeringId);
  if (!row) return err(appError('NOT_FOUND'));
  const syncState: Record<string, RelaySyncRecord> = {
    ...row.data.syncState,
    [relayId]: {
      state: 'refused',
      at: ctx.clock.iso(),
      ...(relayStatement ? { relayStatement: relayStatement.slice(0, 1000) } : {}),
    },
  };
  return ctx.tx.repo(offeringRepo).put(
    row.id,
    { ...row.data, syncState, revision: row.revision + 1, updatedAt: ctx.clock.iso() },
    { expectedRevision: row.revision },
  );
}

/** Verifies and stores a foreign offering projection (keeps highest seq; quarantines invalid signatures). */
export async function ingestForeignOfferingProjection(
  ctx: CommandContext,
  rawEnvelope: unknown,
  verifyPort?: StatementVerifyPort,
): Promise<Result<{ readonly accepted: boolean; readonly quarantined?: boolean; readonly reason?: string }, AppError>> {
  const verified = await verifyInboundStatementEnvelope(rawEnvelope, verifyPort);
  if (!verified.ok) {
    ctx.tx.repo(offeringQuarantineRepo).put(
      ctx.ids.next(),
      { reason: 'signature_invalid', at: ctx.clock.iso() },
      { expectedRevision: 0 },
    );
    return ok({ accepted: false, quarantined: true, reason: 'signature_invalid' });
  }
  const env = verified.value;
  if (env.type !== OFFERING_SCHEMA) {
    ctx.tx.repo(offeringQuarantineRepo).put(
      ctx.ids.next(),
      { cid: env.cid, author: env.author, reason: 'wrong_statement_type', at: ctx.clock.iso() },
      { expectedRevision: 0 },
    );
    return ok({ accepted: false, quarantined: true, reason: 'wrong_statement_type' });
  }
  const parsed = publicOfferingProjectionSchema.safeParse(env.payload);
  if (!parsed.success) {
    ctx.tx.repo(offeringQuarantineRepo).put(
      ctx.ids.next(),
      { cid: env.cid, author: env.author, reason: 'schema_invalid', at: ctx.clock.iso() },
      { expectedRevision: 0 },
    );
    return ok({ accepted: false, quarantined: true, reason: 'schema_invalid' });
  }
  const proj = parsed.data;
  if (proj.providerId !== env.author || checkL2PublicCell(proj.serviceAreaCell) !== 'ok') {
    ctx.tx.repo(offeringQuarantineRepo).put(
      ctx.ids.next(),
      { cid: env.cid, author: env.author, reason: 'author_or_area_invalid', at: ctx.clock.iso() },
      { expectedRevision: 0 },
    );
    return ok({ accepted: false, quarantined: true, reason: 'author_or_area_invalid' });
  }
  const existing = ctx.tx.repo(offeringProjectionRepo).get(proj.offeringId);
  if (existing && existing.data.seq >= proj.seq) {
    return ok({ accepted: false, reason: 'stale_seq' });
  }
  const saved = ctx.tx.repo(offeringProjectionRepo).put(
    proj.offeringId,
    {
      offeringId: proj.offeringId,
      providerId: proj.providerId,
      projectionCid: env.cid,
      seq: proj.seq,
      projection: proj,
      envelope: env.envelope,
      provenanceDid: env.author,
      verified: true,
      tombstoned: false,
      receivedAt: ctx.clock.iso(),
    },
    { expectedRevision: existing?.revision ?? 0 },
  );
  return saved.ok ? ok({ accepted: true }) : saved;
}

/** 90-day local draft sweep: withdraws stale drafts vault-locally with NO event, NO statement, NO tombstone. */
export function sweepExpiredDraftOfferings(
  ctx: CommandContext,
): Result<{ readonly withdrawnIds: readonly string[] }, AppError> {
  const cutoffMs = ctx.clock.now() - DRAFT_EXPIRY_DAYS * DAY_MS;
  const nowIso = ctx.clock.iso();
  const drafts = allRows((cursor) =>
    ctx.tx.repo(offeringRepo).query({ where: { status: 'draft' }, limit: 500, ...(cursor ? { cursor } : {}) }),
  );
  const withdrawnIds: string[] = [];
  for (const row of drafts) {
    if (Date.parse(row.data.updatedAt) > cutoffMs) continue;
    const saved = ctx.tx.repo(offeringRepo).put(
      row.id,
      {
        ...row.data,
        status: 'withdrawn',
        withdrawReason: 'draft_expired',
        revision: row.revision + 1,
        updatedAt: nowIso,
      },
      { expectedRevision: row.revision },
    );
    if (!saved.ok) return saved;
    withdrawnIds.push(row.id);
  }
  return ok({ withdrawnIds });
}

const createOfferingInput = z.strictObject({
  listingId: uuidv7String(),
  skillCodes: z.array(z.string().min(1).max(120)).max(MAX_SKILLS_PER_OFFERING + 1),
  rateType: rateTypeSchema,
  rate: positiveServiceMoneySchema,
  minBillableMinutes: z.int().optional(),
  serviceAreaCell: z.string().min(1).max(32),
  remoteCapable: z.boolean(),
  credentials: z.array(credentialInputSchema).max(MAX_CREDENTIALS_PER_OFFERING + 1).optional(),
});

const revisePatchSchema = z.strictObject({
  skillCodes: z.array(z.string().min(1).max(120)).max(MAX_SKILLS_PER_OFFERING + 1).optional(),
  rateType: rateTypeSchema.optional(),
  rate: positiveServiceMoneySchema.optional(),
  minBillableMinutes: z.int().optional(),
  serviceAreaCell: z.string().min(1).max(32).optional(),
  remoteCapable: z.boolean().optional(),
  credentials: z.array(credentialInputSchema).max(MAX_CREDENTIALS_PER_OFFERING + 1).optional(),
});

const reviseOfferingInput = z.strictObject({
  offeringId: uuidv7String(),
  expectedRevision: z.int().min(1),
  patch: revisePatchSchema,
});

const publishOfferingInput = z.strictObject({
  offeringId: uuidv7String(),
  expectedRevision: z.int().min(1),
  relayIds: z.array(z.string().min(1).max(256)).max(MAX_RELAYS_PER_PUBLISH).optional(),
  prv6Acknowledged: z.boolean(),
});

const withdrawOfferingInput = z.strictObject({
  offeringId: uuidv7String(),
  expectedRevision: z.int().min(1),
});

const getOfferingInput = z.strictObject({
  offeringId: uuidv7String(),
});

const listMineInput = z.strictObject({
  status: offeringStatusSchema.optional(),
  cursor: z.string().max(512).optional(),
  limit: z.int().min(1).max(50).optional(),
});

export function skillsDefinitions(options: SkillsOptions) {
  const me = () => options.localPrincipal();

  function validateSkills(tx: ReadScope, skillCodes: readonly string[]): Result<string[], AppError> {
    if (skillCodes.length < 1 || skillCodes.length > MAX_SKILLS_PER_OFFERING) {
      return err(skillsErrors.make('SERVICES_SKILL_INVALID'));
    }
    const seen = new Set<string>();
    for (const code of skillCodes) {
      if (seen.has(code)) return err(skillsErrors.make('SERVICES_SKILL_INVALID', { params: { code } }));
      seen.add(code);
      if (options.taxonomy) {
        const checked = options.taxonomy.isValidSkill(tx, code);
        if (typeof checked === 'boolean') {
          if (!checked) return err(skillsErrors.make('SERVICES_SKILL_INVALID', { params: { code } }));
        } else {
          if (!checked.ok) return checked;
          if (!checked.value) return err(skillsErrors.make('SERVICES_SKILL_INVALID', { params: { code } }));
        }
      } else if (!DEFAULT_SKILL_RE.test(code)) {
        return err(skillsErrors.make('SERVICES_SKILL_INVALID', { params: { code } }));
      }
    }
    return ok([...skillCodes]);
  }

  function validateServiceArea(cell: string): Result<string, AppError> {
    const check = checkL2PublicCell(cell);
    if (check === 'too_precise') {
      return err(skillsErrors.make('SERVICES_AREA_TOO_PRECISE'));
    }
    if (check === 'invalid') {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'serviceAreaCell', code: 'INVALID_L2_CELL' }] }));
    }
    if (options.publicCell) {
      const ext = options.publicCell.assertPublicCell(cell);
      if (typeof ext === 'boolean') {
        if (!ext) return err(skillsErrors.make('SERVICES_AREA_TOO_PRECISE'));
      } else if (!ext.ok) {
        return ext;
      }
    }
    return ok(cell);
  }

  function validateMinBillable(rateType: 'hourly' | 'fixed', value: number | undefined): Result<number | undefined, AppError> {
    if (rateType === 'fixed') {
      if (value !== undefined) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'minBillableMinutes', code: 'HOURLY_ONLY' }] }));
      }
      return ok(undefined);
    }
    const mins = value ?? DEFAULT_MIN_BILLABLE_MINUTES;
    if (!Number.isInteger(mins) || mins < 15 || mins > 480) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'minBillableMinutes', code: 'OUT_OF_RANGE' }] }));
    }
    return ok(mins);
  }

  function validateCredentials(raw: readonly z.output<typeof credentialInputSchema>[] | undefined): Result<Credential[], AppError> {
    const list = raw ?? [];
    if (list.length > MAX_CREDENTIALS_PER_OFFERING) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'credentials', code: 'MAX_EXCEEDED' }] }));
    }
    return ok(
      list.map((c) => ({
        label: c.label,
        issuer: c.issuer,
        ...(c.year !== undefined ? { year: c.year } : {}),
        ...(c.evidenceAttachmentId !== undefined ? { evidenceAttachmentId: c.evidenceAttachmentId } : {}),
        attestation: 'self' as const,
      })),
    );
  }

  function validateLinkedListing(
    tx: ReadScope,
    listingId: string,
    providerId: string,
    requirePublished: boolean,
  ): Result<void, AppError> {
    if (!options.listings) return ok(undefined);
    const res = options.listings.getListing(tx, listingId);
    let view: ServiceListingView | undefined;
    if (res && typeof res === 'object' && 'ok' in res) {
      if (!res.ok) return res;
      view = res.value;
    } else {
      view = res;
    }
    if (!view || view.subtype !== 'service' || view.ownerId !== providerId || view.status === 'archived') {
      return err(skillsErrors.make('SERVICES_LISTING_NOT_SERVICE'));
    }
    if (requirePublished && view.status !== 'published') {
      return err(skillsErrors.make('SERVICES_LISTING_NOT_SERVICE'));
    }
    return ok(undefined);
  }

  function publishProjectionThroughPort(
    ctx: CommandContext,
    offering: ServiceOffering,
    providerTimeZone: string,
    relayIds: readonly string[],
    publishedAt: string,
  ): Result<
    {
      readonly projectionCid: string;
      readonly seq: number;
      readonly signerKeyId?: string;
      readonly syncState: Record<string, RelaySyncRecord>;
      readonly projection: PublicOfferingProjection;
    },
    AppError
  > {
    // V10: check federation_publish consent for EVERY selected relay BEFORE calling StatementPublisherPort.publish.
    for (const relayId of relayIds) {
      const consentRes = checkFederationPublishConsent(ctx.tx, relayId, options.consent);
      if (!consentRes.ok) return consentRes;
      if (!consentRes.value) {
        return err(skillsErrors.make('SERVICES_PUBLISH_CONSENT_MISSING', { params: { relayId } }));
      }
    }

    const nextSeq = offering.projectionSeq + 1;
    const prev = offering.projectionCid ?? null;
    const projection = buildOfferingProjection(offering, providerTimeZone, nextSeq, prev, publishedAt);

    let projectionCid: string;
    let signerKeyId: string | undefined;
    let storedEnvelope: StoredRecord<unknown>['data'] | undefined;

    if (options.statementPublisher) {
      const pub = options.statementPublisher.publish(ctx.tx, {
        type: OFFERING_SCHEMA,
        audience: 'public',
        payload: projection,
        relayIds,
      });
      if (!pub.ok) return pub;
      projectionCid = pub.value.cid;
      signerKeyId = pub.value.signerKeyId;
      storedEnvelope = pub.value.envelope;
    } else {
      projectionCid = contentDigestCid({ type: OFFERING_SCHEMA, payload: projection });
    }

    const nowIso = ctx.clock.iso();
    const syncState: Record<string, RelaySyncRecord> = { ...offering.syncState };
    for (const relayId of relayIds) {
      syncState[relayId] = { state: 'prepared', at: nowIso };
    }

    // Mirror verified own projection into offeringProjectionRepo for read_public & booking lookup.
    const existingProj = ctx.tx.repo(offeringProjectionRepo).get(offering.id);
    const savedProj = ctx.tx.repo(offeringProjectionRepo).put(
      offering.id,
      {
        offeringId: offering.id,
        providerId: offering.providerId,
        projectionCid,
        seq: nextSeq,
        projection,
        ...(storedEnvelope ? { envelope: storedEnvelope as never } : {}),
        provenanceDid: offering.providerId,
        verified: true,
        tombstoned: false,
        receivedAt: nowIso,
      },
      { expectedRevision: existingProj?.revision ?? 0 },
    );
    if (!savedProj.ok) return savedProj;

    return ok({
      projectionCid,
      seq: nextSeq,
      ...(signerKeyId ? { signerKeyId } : {}),
      syncState,
      projection,
    });
  }

  function withdrawOfferingInternal(
    ctx: CommandContext,
    row: StoredRecord<ServiceOffering>,
    reason: WithdrawReason,
    tombstoneReason: 'owner_withdrawn' | 'listing_expired',
  ): Result<{ readonly offeringId: string; readonly revision: number; readonly withdrawReason: WithdrawReason }, AppError> {
    const offering = row.data;
    if (offering.status === 'withdrawn') {
      return err(appError('CONFLICT_STATE'));
    }
    const wasPublished = offering.status === 'published' && offering.publishedAt !== undefined && offering.projectionCid !== undefined;
    const saved = ctx.tx.repo(offeringRepo).put(
      row.id,
      {
        ...offering,
        status: 'withdrawn',
        withdrawReason: reason,
        revision: row.revision + 1,
        updatedAt: ctx.clock.iso(),
      },
      { expectedRevision: row.revision },
    );
    if (!saved.ok) return saved;

    // Draft withdrawal stays strictly inside the vault: NO event, NO tombstone, NO outbound statement.
    if (wasPublished && offering.projectionCid && reason !== 'draft_expired') {
      const proj = ctx.tx.repo(offeringProjectionRepo).get(row.id);
      if (proj) {
        const tomb = ctx.tx.repo(offeringProjectionRepo).put(
          proj.id,
          { ...proj.data, tombstoned: true },
          { expectedRevision: proj.revision },
        );
        if (!tomb.ok) return tomb;
      }
      ctx.emit(offeringWithdrawnEvent, {
        aggregate: { type: 'service_offering', id: row.id },
        revision: saved.value.revision,
        payload: {
          offeringId: row.id,
          providerId: offering.providerId,
          listingId: offering.listingId,
          reason,
          tombstoneReason,
          projectionCid: offering.projectionCid,
        },
      });
    }

    return ok({ offeringId: row.id, revision: saved.value.revision, withdrawReason: reason });
  }

  // 1. services.offering.create
  const create = defineCommand({
    name: 'services.offering.create',
    module: SKILLS_MODULE,
    capability: 'services.offering.create',
    idempotent: true,
    input: createOfferingInput,
    handler(ctx, input) {
      if (!isLocalPrincipal(ctx, me)) return err(appError('FORBIDDEN'));
      const providerId = me();

      const rateLimit = checkAndRecordRateWindow(
        ctx.tx,
        ctx.tx.repo(offeringRateRepo),
        `writes:${providerId}`,
        ctx.clock.now(),
        HOUR_MS,
        OFFERING_WRITES_PER_HOUR,
      );
      if (!rateLimit.ok) return rateLimit;

      const skills = validateSkills(ctx.tx, input.skillCodes);
      if (!skills.ok) return skills;
      const currencyOk = checkRegisteredCurrency(ctx.tx, input.rate.currency, 'rate.currency', options.currency);
      if (!currencyOk.ok) return currencyOk;
      const area = validateServiceArea(input.serviceAreaCell);
      if (!area.ok) return area;
      const minBillable = validateMinBillable(input.rateType, input.minBillableMinutes);
      if (!minBillable.ok) return minBillable;
      const credentials = validateCredentials(input.credentials);
      if (!credentials.ok) return credentials;
      const listingOk = validateLinkedListing(ctx.tx, input.listingId, providerId, false);
      if (!listingOk.ok) return listingOk;

      // Invariant: listingId is linked to at most one non-withdrawn offering.
      const existingByListing = allRows((cursor) =>
        ctx.tx.repo(offeringRepo).query({ where: { listing: input.listingId }, limit: 50, ...(cursor ? { cursor } : {}) }),
      );
      if (existingByListing.some((r) => r.data.status !== 'withdrawn')) {
        return err(skillsErrors.make('SERVICES_LISTING_NOT_SERVICE', { params: { reason: 'listing_already_linked' } }));
      }

      const offeringId = ctx.ids.next();
      const nowIso = ctx.clock.iso();
      const offering: ServiceOffering = {
        id: offeringId,
        tenantId: ctx.tenantId,
        providerId,
        listingId: input.listingId,
        skillCodes: skills.value,
        rateType: input.rateType,
        rate: input.rate,
        ...(minBillable.value !== undefined ? { minBillableMinutes: minBillable.value } : {}),
        serviceAreaCell: area.value,
        remoteCapable: input.remoteCapable,
        credentials: credentials.value,
        status: 'draft',
        projectionSeq: 0,
        syncState: {},
        revision: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      const saved = ctx.tx.repo(offeringRepo).put(offeringId, offering, { expectedRevision: 0 });
      if (!saved.ok) return saved;
      return ok({ offeringId, revision: saved.value.revision });
    },
  });

  // 2. services.offering.revise
  const revise = defineCommand({
    name: 'services.offering.revise',
    module: SKILLS_MODULE,
    capability: 'services.offering.revise',
    idempotent: true,
    deliveryEligible: true,
    input: reviseOfferingInput,
    handler(ctx, input) {
      if (!isLocalPrincipal(ctx, me)) return err(appError('FORBIDDEN'));
      const providerId = me();
      const row = ctx.tx.repo(offeringRepo).get(input.offeringId);
      if (!row) return err(appError('NOT_FOUND'));
      if (row.data.providerId !== providerId) return err(appError('FORBIDDEN'));
      if (row.data.status === 'withdrawn') return err(appError('CONFLICT_STATE'));
      if (row.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      }

      const rateLimit = checkAndRecordRateWindow(
        ctx.tx,
        ctx.tx.repo(offeringRateRepo),
        `writes:${providerId}`,
        ctx.clock.now(),
        HOUR_MS,
        OFFERING_WRITES_PER_HOUR,
      );
      if (!rateLimit.ok) return rateLimit;

      const cur = row.data;
      const p = input.patch;

      // V08: rateType and rate.currency are immutable after publication.
      if (cur.status === 'published') {
        if (p.rateType !== undefined && p.rateType !== cur.rateType) {
          return err(skillsErrors.make('SERVICES_RATE_IMMUTABLE'));
        }
        if (p.rate !== undefined && p.rate.currency !== cur.rate.currency) {
          return err(skillsErrors.make('SERVICES_RATE_IMMUTABLE'));
        }
      }

      const nextSkillCodesRaw = p.skillCodes ?? cur.skillCodes;
      const nextRateType = p.rateType ?? cur.rateType;
      const nextRate = p.rate ?? cur.rate;
      const nextMinBillableRaw = p.minBillableMinutes !== undefined ? p.minBillableMinutes : nextRateType === 'fixed' ? undefined : cur.minBillableMinutes;
      const nextAreaRaw = p.serviceAreaCell ?? cur.serviceAreaCell;
      const nextRemote = p.remoteCapable ?? cur.remoteCapable;
      const nextCredsRaw = p.credentials !== undefined ? p.credentials : cur.credentials;

      const skills = validateSkills(ctx.tx, nextSkillCodesRaw);
      if (!skills.ok) return skills;
      const currencyOk = checkRegisteredCurrency(ctx.tx, nextRate.currency, 'rate.currency', options.currency);
      if (!currencyOk.ok) return currencyOk;
      const area = validateServiceArea(nextAreaRaw);
      if (!area.ok) return area;
      const minBillable = validateMinBillable(nextRateType, nextMinBillableRaw);
      if (!minBillable.ok) return minBillable;
      const credentials = validateCredentials(nextCredsRaw);
      if (!credentials.ok) return credentials;

      const changedFields = Object.keys(p).filter((k) => (p as Record<string, unknown>)[k] !== undefined);
      const nowIso = ctx.clock.iso();

      if (cur.status === 'draft') {
        const updated: ServiceOffering = {
          ...cur,
          skillCodes: skills.value,
          rateType: nextRateType,
          rate: nextRate,
          ...(minBillable.value !== undefined ? { minBillableMinutes: minBillable.value } : {}),
          serviceAreaCell: area.value,
          remoteCapable: nextRemote,
          credentials: credentials.value,
          revision: row.revision + 1,
          updatedAt: nowIso,
        };
        if (nextRateType === 'fixed') delete (updated as { minBillableMinutes?: number }).minBillableMinutes;
        const saved = ctx.tx.repo(offeringRepo).put(row.id, updated, { expectedRevision: row.revision });
        if (!saved.ok) return saved;

        ctx.emit(offeringRevisedEvent, {
          aggregate: { type: 'service_offering', id: row.id },
          revision: saved.value.revision,
          payload: {
            offeringId: row.id,
            providerId,
            changedFields,
            published: false,
          },
        });
        return ok({ offeringId: row.id, revision: saved.value.revision });
      }

      // Published revision: refresh providerTimeZone from calendar and republish seq+1 through StatementPublisherPort.
      const cal = findCalendarForProvider(ctx.tx, providerId, row.id);
      const providerTimeZone = cal?.data.timeZone ?? cur.providerTimeZone;
      if (!providerTimeZone) return err(appError('PRECONDITION_FAILED', { params: { reason: 'calendar_missing' } }));

      const candidate: ServiceOffering = {
        ...cur,
        skillCodes: skills.value,
        rateType: nextRateType,
        rate: nextRate,
        ...(minBillable.value !== undefined ? { minBillableMinutes: minBillable.value } : {}),
        serviceAreaCell: area.value,
        remoteCapable: nextRemote,
        providerTimeZone,
        credentials: credentials.value,
        revision: row.revision + 1,
        updatedAt: nowIso,
      };
      const relayIds = cur.selectedRelayIds ?? Object.keys(cur.syncState);
      const publishedAt = cur.publishedAt ?? nowIso;
      const pub = publishProjectionThroughPort(ctx, candidate, providerTimeZone, relayIds, publishedAt);
      if (!pub.ok) return pub;

      const updated: ServiceOffering = {
        ...candidate,
        projectionCid: pub.value.projectionCid,
        projectionSeq: pub.value.seq,
        ...(pub.value.signerKeyId ? { projectionSignerKeyId: pub.value.signerKeyId } : {}),
        syncState: pub.value.syncState,
      };
      const saved = ctx.tx.repo(offeringRepo).put(row.id, updated, { expectedRevision: row.revision });
      if (!saved.ok) return saved;

      ctx.emit(offeringRevisedEvent, {
        aggregate: { type: 'service_offering', id: row.id },
        revision: saved.value.revision,
        payload: {
          offeringId: row.id,
          providerId,
          changedFields,
          published: true,
          projectionCid: pub.value.projectionCid,
          seq: pub.value.seq,
        },
      });
      ctx.emit(offeringPublishedEvent, {
        aggregate: { type: 'service_offering', id: row.id },
        revision: saved.value.revision,
        payload: {
          offeringId: row.id,
          providerId,
          listingId: updated.listingId,
          skillCodes: updated.skillCodes,
          rateType: updated.rateType,
          rate: updated.rate,
          serviceAreaCell: updated.serviceAreaCell,
          providerTimeZone,
          remoteCapable: updated.remoteCapable,
          projectionCid: pub.value.projectionCid,
          seq: pub.value.seq,
          publishedAt,
        },
      });

      return ok({
        offeringId: row.id,
        revision: saved.value.revision,
        projectionCid: pub.value.projectionCid,
        seq: pub.value.seq,
      });
    },
  });

  // 3. services.offering.publish
  const publish = defineCommand({
    name: 'services.offering.publish',
    module: SKILLS_MODULE,
    capability: 'services.offering.publish',
    idempotent: true,
    deliveryEligible: true,
    input: publishOfferingInput,
    handler(ctx, input) {
      if (!isLocalPrincipal(ctx, me)) return err(appError('FORBIDDEN'));
      if (!input.prv6Acknowledged) {
        return err(appError('PRECONDITION_FAILED', { params: { reason: 'prv6_not_acknowledged' } }));
      }
      const providerId = me();
      const row = ctx.tx.repo(offeringRepo).get(input.offeringId);
      if (!row) return err(appError('NOT_FOUND'));
      if (row.data.providerId !== providerId) return err(appError('FORBIDDEN'));
      if (row.data.status !== 'draft') return err(appError('CONFLICT_STATE'));
      if (row.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      }

      const rateLimit = checkAndRecordRateWindow(
        ctx.tx,
        ctx.tx.repo(offeringRateRepo),
        `writes:${providerId}`,
        ctx.clock.now(),
        HOUR_MS,
        OFFERING_WRITES_PER_HOUR,
      );
      if (!rateLimit.ok) return rateLimit;

      // V06: provider has fewer than 20 published offerings.
      const published = allRows((cursor) =>
        ctx.tx.repo(offeringRepo).query({
          where: { providerStatus: `${providerId}\u0001published` },
          limit: 50,
          ...(cursor ? { cursor } : {}),
        }),
      );
      if (published.length >= MAX_PUBLISHED_OFFERINGS) {
        return err(skillsErrors.make('SERVICES_OFFERING_LIMIT'));
      }

      const cur = row.data;
      // Re-run all validations before publish.
      const skills = validateSkills(ctx.tx, cur.skillCodes);
      if (!skills.ok) return skills;
      const currencyOk = checkRegisteredCurrency(ctx.tx, cur.rate.currency, 'rate.currency', options.currency);
      if (!currencyOk.ok) return currencyOk;
      const area = validateServiceArea(cur.serviceAreaCell);
      if (!area.ok) return area;
      const minBillable = validateMinBillable(cur.rateType, cur.minBillableMinutes);
      if (!minBillable.ok) return minBillable;
      const listingOk = validateLinkedListing(ctx.tx, cur.listingId, providerId, true);
      if (!listingOk.ok) return listingOk;

      // V11: publish finds a provider-wide or offering calendar in F03.S01.M02 to copy providerTimeZone from.
      const cal = findCalendarForProvider(ctx.tx, providerId, row.id);
      if (!cal) {
        return err(appError('PRECONDITION_FAILED', { params: { reason: 'calendar_missing' } }));
      }

      const relayIds = input.relayIds ?? [];
      const publishedAt = ctx.clock.iso();
      const pub = publishProjectionThroughPort(ctx, cur, cal.data.timeZone, relayIds, publishedAt);
      if (!pub.ok) return pub;

      const updated: ServiceOffering = {
        ...cur,
        providerTimeZone: cal.data.timeZone,
        status: 'published',
        projectionCid: pub.value.projectionCid,
        projectionSeq: pub.value.seq,
        ...(pub.value.signerKeyId ? { projectionSignerKeyId: pub.value.signerKeyId } : {}),
        selectedRelayIds: [...relayIds],
        syncState: pub.value.syncState,
        publishedAt,
        revision: row.revision + 1,
        updatedAt: publishedAt,
      };
      const saved = ctx.tx.repo(offeringRepo).put(row.id, updated, { expectedRevision: row.revision });
      if (!saved.ok) return saved;

      ctx.emit(offeringPublishedEvent, {
        aggregate: { type: 'service_offering', id: row.id },
        revision: saved.value.revision,
        payload: {
          offeringId: row.id,
          providerId,
          listingId: updated.listingId,
          skillCodes: updated.skillCodes,
          rateType: updated.rateType,
          rate: updated.rate,
          serviceAreaCell: updated.serviceAreaCell,
          providerTimeZone: cal.data.timeZone,
          remoteCapable: updated.remoteCapable,
          projectionCid: pub.value.projectionCid,
          seq: pub.value.seq,
          publishedAt,
        },
      });

      return ok({
        offeringId: row.id,
        revision: saved.value.revision,
        publishedAt,
        projectionCid: pub.value.projectionCid,
        seq: pub.value.seq,
        syncState: pub.value.syncState,
      });
    },
  });

  // 4. services.offering.withdraw
  const withdraw = defineCommand({
    name: 'services.offering.withdraw',
    module: SKILLS_MODULE,
    capability: 'services.offering.withdraw',
    idempotent: true,
    input: withdrawOfferingInput,
    handler(ctx, input) {
      if (!isLocalPrincipal(ctx, me)) return err(appError('FORBIDDEN'));
      const providerId = me();
      const row = ctx.tx.repo(offeringRepo).get(input.offeringId);
      if (!row) return err(appError('NOT_FOUND'));
      if (row.data.providerId !== providerId) return err(appError('FORBIDDEN'));
      if (row.data.status === 'withdrawn') return err(appError('CONFLICT_STATE'));
      if (row.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      }
      return withdrawOfferingInternal(ctx, row, 'provider', 'owner_withdrawn');
    },
  });

  // 5. services.offering.get
  const get = defineQuery({
    name: 'services.offering.get',
    module: SKILLS_MODULE,
    capability: 'services.offering.read_public',
    auth: 'public',
    input: getOfferingInput,
    handler(ctx, input): Result<{ readonly offering: ServiceOffering | PublicOfferingProjection }, AppError> {
      const own = ctx.tx.repo(offeringRepo).get(input.offeringId);
      if (own && isLocalPrincipal(ctx, me) && own.data.providerId === me()) {
        return ok({ offering: own.data });
      }
      const proj = ctx.tx.repo(offeringProjectionRepo).get(input.offeringId);
      if (proj && proj.data.verified && !proj.data.tombstoned) {
        return ok({ offering: proj.data.projection });
      }
      return err(appError('NOT_FOUND'));
    },
  });

  // 6. services.offering.list_mine
  const listMine = defineQuery({
    name: 'services.offering.list_mine',
    module: SKILLS_MODULE,
    capability: 'services.offering.read_own',
    input: listMineInput,
    handler(ctx, input) {
      if (!isLocalPrincipal(ctx, me)) return err(appError('FORBIDDEN'));
      const providerId = me();
      const where = input.status
        ? { providerStatus: `${providerId}\u0001${input.status}` }
        : { provider: providerId };
      const page = ctx.tx.repo(offeringRepo).query({
        where,
        limit: input.limit ?? 50,
        ...(input.cursor ? { cursor: input.cursor } : {}),
      });
      if (!page.ok) return page;
      return ok({
        items: page.value.items.map((r) => r.data),
        ...(page.value.nextCursor ? { nextCursor: page.value.nextCursor } : {}),
      });
    },
  });

  // Subscribers (4 consumed events)
  const onListingUnpublished = defineSubscriber({
    name: 'services.skills_listing_unpublished',
    module: SKILLS_MODULE,
    events: [skillsListingUnpublishedView],
    handler(ctx, env) {
      const localCtx = asLocalCommandContext(ctx, me);
      const rows = allRows((cursor) =>
        ctx.tx.repo(offeringRepo).query({ where: { listing: env.payload.listingId }, limit: 50, ...(cursor ? { cursor } : {}) }),
      );
      for (const row of rows) {
        if (row.data.status === 'withdrawn') continue;
        const res = withdrawOfferingInternal(localCtx, row, 'listing_unavailable', 'owner_withdrawn');
        if (!res.ok) return res;
      }
      return ok(undefined);
    },
  });

  const onListingExpired = defineSubscriber({
    name: 'services.skills_listing_expired',
    module: SKILLS_MODULE,
    events: [skillsListingExpiredView],
    handler(ctx, env) {
      const localCtx = asLocalCommandContext(ctx, me);
      const rows = allRows((cursor) =>
        ctx.tx.repo(offeringRepo).query({ where: { listing: env.payload.listingId }, limit: 50, ...(cursor ? { cursor } : {}) }),
      );
      for (const row of rows) {
        if (row.data.status === 'withdrawn') continue;
        const res = withdrawOfferingInternal(localCtx, row, 'listing_unavailable', 'listing_expired');
        if (!res.ok) return res;
      }
      return ok(undefined);
    },
  });

  const onDeviceKeyRevoked = defineSubscriber({
    name: 'services.skills_key_revoked',
    module: SKILLS_MODULE,
    events: [skillsDeviceKeyRevokedView],
    deliveryEligible: true,
    handler(ctx, env) {
      const localCtx = asLocalCommandContext(ctx, me);
      const providerId = me();
      const published = allRows((cursor) =>
        ctx.tx.repo(offeringRepo).query({
          where: { providerStatus: `${providerId}\u0001published` },
          limit: 50,
          ...(cursor ? { cursor } : {}),
        }),
      );
      for (const row of published) {
        const cur = row.data;
        if (env.payload.keyId && cur.projectionSignerKeyId && cur.projectionSignerKeyId !== env.payload.keyId) {
          continue;
        }
        const providerTimeZone = cur.providerTimeZone ?? findCalendarForProvider(ctx.tx, providerId, row.id)?.data.timeZone;
        if (!providerTimeZone) continue;
        const relayIds = cur.selectedRelayIds ?? Object.keys(cur.syncState);
        const publishedAt = cur.publishedAt ?? ctx.clock.iso();
        const pub = publishProjectionThroughPort(localCtx, cur, providerTimeZone, relayIds, publishedAt);
        if (!pub.ok) return pub;
        const saved = ctx.tx.repo(offeringRepo).put(
          row.id,
          {
            ...cur,
            projectionCid: pub.value.projectionCid,
            projectionSeq: pub.value.seq,
            ...(pub.value.signerKeyId ? { projectionSignerKeyId: pub.value.signerKeyId } : {}),
            syncState: pub.value.syncState,
            revision: row.revision + 1,
            updatedAt: ctx.clock.iso(),
          },
          { expectedRevision: row.revision },
        );
        if (!saved.ok) return saved;
        ctx.emit(offeringPublishedEvent, {
          aggregate: { type: 'service_offering', id: row.id },
          revision: saved.value.revision,
          payload: {
            offeringId: row.id,
            providerId,
            listingId: cur.listingId,
            skillCodes: cur.skillCodes,
            rateType: cur.rateType,
            rate: cur.rate,
            serviceAreaCell: cur.serviceAreaCell,
            providerTimeZone,
            remoteCapable: cur.remoteCapable,
            projectionCid: pub.value.projectionCid,
            seq: pub.value.seq,
            publishedAt,
          },
        });
      }
      return ok(undefined);
    },
  });

  const onDeletionCompleted = defineSubscriber({
    name: 'services.skills_deletion_completed',
    module: SKILLS_MODULE,
    events: [skillsDeletionCompletedView],
    handler(ctx, env) {
      const erasedDid = env.payload.did;
      const pseudonym = env.payload.pseudonym ?? `deleted:${env.payload.requestId ?? 'principal'}`;
      if (!erasedDid) return ok(undefined);
      const foreign = allRows((cursor) =>
        ctx.tx.repo(offeringProjectionRepo).query({ where: { provenance: erasedDid }, limit: 500, ...(cursor ? { cursor } : {}) }),
      );
      for (const row of foreign) {
        if (row.data.providerId === me()) continue;
        const saved = ctx.tx.repo(offeringProjectionRepo).put(
          row.id,
          {
            ...row.data,
            provenanceDid: pseudonym,
            providerId: row.data.providerId === erasedDid ? pseudonym : row.data.providerId,
            verified: false,
          },
          { expectedRevision: row.revision },
        );
        if (!saved.ok) return saved;
      }
      return ok(undefined);
    },
  });

  const all: readonly AnyDefinition[] = [
    create,
    revise,
    publish,
    withdraw,
    get,
    listMine,
    onListingUnpublished,
    onListingExpired,
    onDeviceKeyRevoked,
    onDeletionCompleted,
  ];

  return {
    create,
    revise,
    publish,
    withdraw,
    get,
    listMine,
    onListingUnpublished,
    onListingExpired,
    onDeviceKeyRevoked,
    onDeletionCompleted,
    all,
  };
}
