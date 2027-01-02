// F03.S01.M01 Service skills catalog domain model, schemas, state machine, errors, events, and repositories.
import {
  defineEvent,
  defineMachine,
  defineRepo,
  timestamp,
  uuidv7String,
  z,
} from '@classrup/kernel';
import { storedStatementEnvelopeSchema } from '@classrup/commerce';
import {
  actorDidSchema,
  cidSchema,
  defineServicesErrors,
  plainTextField,
  positiveServiceMoneySchema,
  rateWindowRecordSchema,
  relaySyncRecordSchema,
} from '../../shared.ts';

export const SKILLS_MODULE = 'F03.S01.M01' as const;
export const OFFERING_SCHEMA = 'classrup.services.offering/v1' as const;

export const MAX_SKILLS_PER_OFFERING = 10;
export const MAX_CREDENTIALS_PER_OFFERING = 10;
export const MAX_PUBLISHED_OFFERINGS = 20;
export const OFFERING_WRITES_PER_HOUR = 30;
export const DRAFT_EXPIRY_DAYS = 90;
export const DEFAULT_MIN_BILLABLE_MINUTES = 60;

export const skillsErrors = defineServicesErrors({
  SERVICES_SKILL_INVALID: { status: 422, retryable: false },
  SERVICES_AREA_TOO_PRECISE: { status: 422, retryable: false },
  SERVICES_LISTING_NOT_SERVICE: { status: 409, retryable: false },
  SERVICES_OFFERING_LIMIT: { status: 409, retryable: false },
  SERVICES_RATE_IMMUTABLE: { status: 409, retryable: false },
  SERVICES_PUBLISH_CONSENT_MISSING: { status: 412, retryable: false },
});

export const rateTypeSchema = z.enum(['hourly', 'fixed']);
export type RateType = z.output<typeof rateTypeSchema>;

export const offeringStatusSchema = z.enum(['draft', 'published', 'withdrawn']);
export type OfferingStatus = z.output<typeof offeringStatusSchema>;

/** Only provider, listing_unavailable, and draft_expired exist — never suspension or policy takedown (ADR-0016 §8). */
export const withdrawReasonSchema = z.enum(['provider', 'listing_unavailable', 'draft_expired']);
export type WithdrawReason = z.output<typeof withdrawReasonSchema>;

export const offeringMachine = defineMachine({
  initial: 'draft' as const,
  terminal: ['withdrawn'] as const,
  transitions: [
    { from: 'draft', on: 'revise', to: 'draft' },
    { from: 'draft', on: 'publish', to: 'published' },
    { from: 'draft', on: 'withdraw', to: 'withdrawn' },
    { from: 'published', on: 'revise', to: 'published' },
    { from: 'published', on: 'resign', to: 'published' },
    { from: 'published', on: 'withdraw', to: 'withdrawn' },
  ],
});

/** Vault-side credential input: attestation is always fixed 'self'; no verified flag exists anywhere. */
export const credentialInputSchema = z.strictObject({
  label: plainTextField(1, 80),
  issuer: plainTextField(1, 80),
  year: z.int().min(1950).max(2100).optional(),
  evidenceAttachmentId: uuidv7String().optional(),
  attestation: z.literal('self').default('self'),
});
export type CredentialInput = z.output<typeof credentialInputSchema>;

export const credentialSchema = z.strictObject({
  label: plainTextField(1, 80),
  issuer: plainTextField(1, 80),
  year: z.int().min(1950).max(2100).optional(),
  evidenceAttachmentId: uuidv7String().optional(),
  attestation: z.literal('self'),
});
export type Credential = z.output<typeof credentialSchema>;

/** Public P0 credential projection: NEVER carries evidenceAttachmentId (P2) and always carries attestation: 'self'. */
export const publicCredentialSchema = z.strictObject({
  label: plainTextField(1, 80),
  issuer: plainTextField(1, 80),
  year: z.int().min(1950).max(2100).optional(),
  attestation: z.literal('self'),
});
export type PublicCredential = z.output<typeof publicCredentialSchema>;

export const serviceOfferingSchema = z.strictObject({
  id: uuidv7String(),
  tenantId: z.string().min(1).max(128),
  providerId: actorDidSchema,
  listingId: uuidv7String(),
  skillCodes: z.array(z.string().min(1).max(120)).min(1).max(MAX_SKILLS_PER_OFFERING),
  rateType: rateTypeSchema,
  rate: positiveServiceMoneySchema,
  minBillableMinutes: z.int().min(15).max(480).optional(),
  serviceAreaCell: z.string().length(5),
  remoteCapable: z.boolean(),
  providerTimeZone: z.string().min(1).max(64).optional(),
  credentials: z.array(credentialSchema).max(MAX_CREDENTIALS_PER_OFFERING),
  status: offeringStatusSchema,
  projectionCid: cidSchema.optional(),
  projectionSeq: z.int().min(0),
  projectionSignerKeyId: z.string().min(1).max(256).optional(),
  selectedRelayIds: z.array(z.string().min(1).max(256)).max(5).optional(),
  syncState: z.record(z.string().max(256), relaySyncRecordSchema),
  withdrawReason: withdrawReasonSchema.optional(),
  publishedAt: timestamp().optional(),
  revision: z.int().min(1),
  createdAt: timestamp(),
  updatedAt: timestamp(),
});
export type ServiceOffering = z.output<typeof serviceOfferingSchema>;

/** Public P0 projection allowlist (F11.S01.M01): strictly excludes P2 evidenceAttachmentId and P3 vault fields. */
export const publicOfferingProjectionSchema = z.strictObject({
  offeringId: uuidv7String(),
  providerId: actorDidSchema,
  listingId: uuidv7String(),
  skillCodes: z.array(z.string().min(1).max(120)).min(1).max(MAX_SKILLS_PER_OFFERING),
  rateType: rateTypeSchema,
  rate: positiveServiceMoneySchema,
  minBillableMinutes: z.int().min(15).max(480).optional(),
  serviceAreaCell: z.string().length(5),
  providerTimeZone: z.string().min(1).max(64),
  remoteCapable: z.boolean(),
  credentials: z.array(publicCredentialSchema).max(MAX_CREDENTIALS_PER_OFFERING),
  seq: z.int().min(1),
  prev: cidSchema.nullable(),
  publishedAt: timestamp(),
});
export type PublicOfferingProjection = z.output<typeof publicOfferingProjectionSchema>;

export const storedOfferingProjectionSchema = z.strictObject({
  offeringId: uuidv7String(),
  providerId: actorDidSchema,
  projectionCid: cidSchema,
  seq: z.int().min(1),
  projection: publicOfferingProjectionSchema,
  envelope: storedStatementEnvelopeSchema.optional(),
  provenanceDid: actorDidSchema,
  verified: z.boolean(),
  tombstoned: z.boolean().default(false),
  receivedAt: timestamp(),
});
export type StoredOfferingProjection = z.output<typeof storedOfferingProjectionSchema>;

export const offeringQuarantineSchema = z.strictObject({
  cid: z.string().max(200).optional(),
  author: z.string().max(200).optional(),
  reason: z.string().min(1).max(120),
  at: timestamp(),
});
export type OfferingQuarantineRecord = z.output<typeof offeringQuarantineSchema>;

export const offeringRepo = defineRepo({
  type: 'services.offering',
  schema: serviceOfferingSchema,
  indexes: {
    provider: (o) => o.providerId,
    listing: (o) => o.listingId,
    providerStatus: (o) => `${o.providerId}\u0001${o.status}`,
    status: (o) => o.status,
  },
});

export const offeringProjectionRepo = defineRepo({
  type: 'services.offering_projection',
  schema: storedOfferingProjectionSchema,
  indexes: {
    provider: (p) => p.providerId,
    cid: (p) => p.projectionCid,
    provenance: (p) => p.provenanceDid,
  },
});

export const offeringQuarantineRepo = defineRepo({
  type: 'services.offering_quarantine',
  schema: offeringQuarantineSchema,
  indexes: {
    at: (q) => q.at,
  },
});

export const offeringRateRepo = defineRepo({
  type: 'services.offering_rate',
  schema: rateWindowRecordSchema,
  indexes: {},
});

// Events produced by F03.S01.M01
export const offeringPublishedEvent = defineEvent(
  'services.offering.published',
  1,
  'P0',
  z.strictObject({
    offeringId: uuidv7String(),
    providerId: actorDidSchema,
    listingId: uuidv7String(),
    skillCodes: z.array(z.string().min(1).max(120)).min(1).max(MAX_SKILLS_PER_OFFERING),
    rateType: rateTypeSchema,
    rate: positiveServiceMoneySchema,
    serviceAreaCell: z.string().length(5),
    providerTimeZone: z.string().min(1).max(64),
    remoteCapable: z.boolean(),
    projectionCid: cidSchema,
    seq: z.int().min(1),
    publishedAt: timestamp(),
  }),
);

export const offeringWithdrawnEvent = defineEvent(
  'services.offering.withdrawn',
  1,
  'P0',
  z.strictObject({
    offeringId: uuidv7String(),
    providerId: actorDidSchema,
    listingId: uuidv7String(),
    reason: z.enum(['provider', 'listing_unavailable']),
    tombstoneReason: z.enum(['owner_withdrawn', 'listing_expired']),
    projectionCid: cidSchema,
  }),
);

export const offeringRevisedEvent = defineEvent(
  'services.offering.revised',
  1,
  'P3',
  z.strictObject({
    offeringId: uuidv7String(),
    providerId: actorDidSchema,
    changedFields: z.array(z.string().min(1).max(64)).max(32),
    published: z.boolean(),
    projectionCid: cidSchema.optional(),
    seq: z.int().min(1).optional(),
  }),
);

// Inbound event views consumed by F03.S01.M01
export const skillsListingUnpublishedView = defineEvent(
  'bazaar.listing.unpublished',
  1,
  'P0',
  z.looseObject({
    listingId: uuidv7String(),
    reason: z.string().max(128).optional(),
  }),
);

export const skillsListingExpiredView = defineEvent(
  'bazaar.listing.expired',
  1,
  'P0',
  z.looseObject({
    listingId: uuidv7String(),
  }),
);

export const skillsDeviceKeyRevokedView = defineEvent(
  'identity.device_key.revoked',
  1,
  'P1',
  z.looseObject({
    keyId: z.string().max(256).optional(),
    did: z.string().max(256).optional(),
  }),
);

export const skillsDeletionCompletedView = defineEvent(
  'privacy.deletion.completed',
  1,
  'P1',
  z.looseObject({
    requestId: z.string().max(256).optional(),
    did: z.string().max(256).optional(),
    pseudonym: z.string().max(256).optional(),
  }),
);
