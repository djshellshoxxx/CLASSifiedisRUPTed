// Jurisdiction profiles (F18.S01.M01 / PS-145): schemas, repos, errors, events, state machines and constants.
import {
  boundedString,
  defineErrors,
  defineEvent,
  defineMachine,
  defineRepo,
  timestamp,
  z,
  type AppError,
  uuidv7String,
  decodableDid,
} from '@classrup/kernel';

export const JURISDICTION_MODULE = 'F18.S01.M01';
export const JURISDICTION_PROFILE_TYPE = 'classrup.governance.jurisdiction_profile/v1';
export const JURISDICTION_PROFILE_RETIREMENT_TYPE = 'classrup.governance.jurisdiction_profile_retirement/v1';
export const RELAY_RECEIPT_SCHEMA = 'classrup.platform.relay_receipt/v1';

export const BUNDLED_PROJECT_PUBLISHER_ID = 'did:key:z6MkClassrupProjectProfilesBundledKey000000000001';
export const BUNDLED_GENERIC_CODE = 'generic';
export const DEFAULT_DISCLAIMER_KEY = 'governance.jurisdiction_profile.disclaimer.not_legal_advice';
export const AGE_GATE_SELF_DECLARED_KEY = 'governance.jurisdiction_profile.age_gate.self_declared_only';

// Bounds (V02, V04, V05, V10, V11, V12) and CTR-PRV-001 defaults.
export const MIN_EVIDENCE_DAYS = 180;
export const MAX_EVIDENCE_DAYS = 3650;
export const DEFAULT_EVIDENCE_DAYS = 730;

export const MIN_STANDARD_PURGE_DAYS = 7;
export const MAX_STANDARD_PURGE_DAYS = 90;
export const DEFAULT_STANDARD_PURGE_DAYS = 30;

export const MIN_AUDIT_DAYS = 90;
export const MAX_AUDIT_DAYS = 730;
export const DEFAULT_AUDIT_DAYS = 365;

export const MIN_AGE = 13;
export const MAX_AGE = 21;

export const MIN_BREACH_HOURS = 24;
export const MAX_BREACH_HOURS = 720;
export const DEFAULT_BREACH_HOURS = 72;

export const MAX_COUNTRIES = 30;
export const MAX_NOTICES = 20;
export const MAX_RESTRICTED_CATEGORIES = 200;
export const MAX_AGE_GATE_CATEGORIES = 50;
export const MAX_SELECTED_PROFILES = 3;
export const KEEP_VERSIONS = 3;
export const MAX_PUBLISHER_PROFILES = 50;
export const MAX_RELAY_UPLOADS_PER_DAY = 10;
export const MAX_PROFILE_BYTES = 256 * 1024;
export const DAY_MS = 86_400_000;
export const PENDING_TTL_MS = 30 * DAY_MS;
export const UPGRADE_REMINDER_MS = 7 * DAY_MS;

export const jurisdictionErrors = defineErrors({
  GOVERNANCE_PROFILE_BOUNDS: { status: 422, retryable: false },
  GOVERNANCE_PROFILE_PRIVACY_FLOOR: { status: 422, retryable: false },
  GOVERNANCE_PROFILE_PROPOSAL_REQUIRED: { status: 412, retryable: false },
  GOVERNANCE_PROFILE_UNTRUSTED: { status: 403, retryable: false },
});
export type JurisdictionErrorCode = keyof typeof jurisdictionErrors.codes;
export const profileError = (code: JurisdictionErrorCode, params?: Readonly<Record<string, unknown>>): AppError =>
  jurisdictionErrors.make(code, params ? { params } : undefined);

export const uuid = uuidv7String;
// The bundled publisher is a reserved name, not a key: its profiles are never signature checked.
export const didKeySchema = z.union([z.literal(BUNDLED_PROJECT_PUBLISHER_ID), decodableDid()]);
export const profileCodeSchema = z.string().regex(/^[a-z0-9_-]{2,40}$/);
export const countryCodeSchema = z.string().regex(/^[A-Z]{2}$/);
export const localeKeySchema = z.string().regex(/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8}){0,3}$/);
export const displayNameSchema = boundedString({ min: 1, max: 60 }).refine((v) => !/[\p{Cc}\p{Cf}]/u.test(v), {
  params: { code: 'CONTROL_CHARACTER' },
});
export const namesMapSchema = z
  .record(localeKeySchema, displayNameSchema)
  .refine((n) => Object.keys(n).length >= 1 && Object.keys(n).length <= 30, { params: { code: 'LOCALE_COUNT' } })
  .refine((n) => typeof n['en'] === 'string', { params: { code: 'EN_REQUIRED' } });

export const gateActionSchema = z.enum(['publish', 'offer', 'giveaway', 'all']);
export type GateAction = z.output<typeof gateActionSchema>;
export const resolveActionSchema = z.enum(['publish', 'offer', 'giveaway']);
export type ResolveAction = z.output<typeof resolveActionSchema>;

export const profileRefSchema = z.strictObject({
  publisherId: didKeySchema,
  code: profileCodeSchema,
});
export type ProfileRef = z.output<typeof profileRefSchema>;

export const profileRefKey = (ref: ProfileRef): string => `${ref.publisherId}|${ref.code}`;

export const retentionOverridesSchema = z.strictObject({
  evidenceDays: z.int().min(MIN_EVIDENCE_DAYS).max(MAX_EVIDENCE_DAYS).optional(),
  standardPurgeDays: z.int().min(MIN_STANDARD_PURGE_DAYS).max(MAX_STANDARD_PURGE_DAYS).optional(),
  auditDays: z.int().min(MIN_AUDIT_DAYS).max(MAX_AUDIT_DAYS).optional(),
});
export type RetentionOverrides = z.output<typeof retentionOverridesSchema>;

export const ageGateSchema = z.strictObject({
  appliesTo: z.array(gateActionSchema).min(1).max(4),
  categoryIds: z.array(uuid()).max(MAX_AGE_GATE_CATEGORIES).optional(),
});
export type AgeGate = z.output<typeof ageGateSchema>;

export const requiredNoticeSchema = z.strictObject({
  noticeId: boundedString({ min: 1, max: 120 }),
  textKey: boundedString({ min: 1, max: 160 }),
  appliesTo: gateActionSchema,
  categoryIds: z.array(uuid()).max(MAX_AGE_GATE_CATEGORIES).optional(),
});
export type RequiredNotice = z.output<typeof requiredNoticeSchema>;

export const taxonomyRefSchema = z.strictObject({
  publisherId: didKeySchema,
  packVersion: z.int().min(1).optional(),
  packCid: z.string().min(1).max(200).optional(),
});
export type TaxonomyRef = z.output<typeof taxonomyRefSchema>;

export const cashLimitSchema = z.strictObject({
  amountMinor: z.int().min(1),
  currency: z.string().regex(/^[A-Z]{3}$/),
});
export type CashLimit = z.output<typeof cashLimitSchema>;

export const provenanceSchema = z.strictObject({
  originRelay: z.string().max(200).optional(),
  receivedAt: timestamp(),
  verifiedAt: timestamp(),
  statementCid: z.string().min(1).max(200),
  bundled: z.boolean(),
});
export type ProfileProvenance = z.output<typeof provenanceSchema>;

export const profileStatusSchema = z.enum(['draft', 'active', 'retired']);
export type ProfileStatus = z.output<typeof profileStatusSchema>;

export const embeddedDecisionSchema = z.strictObject({
  envelope: z.looseObject({ cid: z.string().min(1).max(200), type: z.string().min(1).max(200) }),
  receipt: z.looseObject({ receivedAt: timestamp() }).optional(),
});

export const profilePayloadSchema = z.strictObject({
  publisherId: didKeySchema,
  code: profileCodeSchema,
  version: z.int().min(1),
  name: namesMapSchema,
  countryCodes: z.array(countryCodeSchema).max(MAX_COUNTRIES),
  retentionOverrides: retentionOverridesSchema,
  minimumAge: z.int().min(MIN_AGE).max(MAX_AGE).optional(),
  ageGate: ageGateSchema.optional(),
  requiredNotices: z.array(requiredNoticeSchema).max(MAX_NOTICES),
  restrictedCategoryIds: z.array(uuid()).max(MAX_RESTRICTED_CATEGORIES),
  taxonomyRef: taxonomyRefSchema.optional(),
  cashLimit: cashLimitSchema.optional(),
  breachNotificationHours: z.int().min(MIN_BREACH_HOURS).max(MAX_BREACH_HOURS).optional(),
  disclaimerKey: boundedString({ min: 1, max: 160 }),
  effectiveFrom: timestamp().optional(),
  releasedAt: timestamp(),
  proposalId: uuid().optional(),
  decisionCid: z.string().min(1).max(200).optional(),
  decision: embeddedDecisionSchema.optional(),
});
export type ProfilePayload = z.output<typeof profilePayloadSchema>;

export const retirementPayloadSchema = z.strictObject({
  publisherId: didKeySchema,
  code: profileCodeSchema,
  version: z.int().min(1),
  retiredAt: timestamp(),
});
export type RetirementPayload = z.output<typeof retirementPayloadSchema>;

export const jurisdictionProfileSchema = z.strictObject({
  tenantId: z.string().max(512),
  publisherId: didKeySchema,
  code: profileCodeSchema,
  version: z.int().min(1),
  name: namesMapSchema,
  countryCodes: z.array(countryCodeSchema).max(MAX_COUNTRIES),
  retentionOverrides: retentionOverridesSchema,
  minimumAge: z.int().min(MIN_AGE).max(MAX_AGE).optional(),
  ageGate: ageGateSchema.optional(),
  requiredNotices: z.array(requiredNoticeSchema).max(MAX_NOTICES),
  restrictedCategoryIds: z.array(uuid()).max(MAX_RESTRICTED_CATEGORIES),
  taxonomyRef: taxonomyRefSchema.optional(),
  unresolvedCategoryIds: z.array(uuid()).max(MAX_RESTRICTED_CATEGORIES),
  cashLimit: cashLimitSchema.optional(),
  breachNotificationHours: z.int().min(MIN_BREACH_HOURS).max(MAX_BREACH_HOURS).optional(),
  disclaimerKey: boundedString({ min: 1, max: 160 }),
  status: profileStatusSchema,
  proposalId: uuid().optional(),
  decisionCid: z.string().min(1).max(200).optional(),
  effectiveFrom: timestamp().optional(),
  activatedAt: timestamp().optional(),
  activatedAtSource: z.enum(['relay_receipt', 'publisher_claim']).optional(),
  provenance: provenanceSchema,
  readOnlyHistory: z.boolean().optional(),
  createdAt: timestamp(),
  updatedAt: timestamp(),
});
export type JurisdictionProfileData = z.output<typeof jurisdictionProfileSchema>;
export type JurisdictionProfile = JurisdictionProfileData & { readonly id: string; readonly revision: number };

export const profileRepo = defineRepo({
  type: 'governance.jurisdiction_profile',
  schema: jurisdictionProfileSchema,
  indexes: {
    ref: (d) => `${d.publisherId}|${d.code}`,
    publisher: (d) => d.publisherId,
    status: (d) => d.status,
    cid: (d) => d.provenance.statementCid,
  },
});

export const retentionFloorSnapshotSchema = z.strictObject({
  effectiveFrom: timestamp(),
  evidenceDays: z.int().min(MIN_EVIDENCE_DAYS).max(MAX_EVIDENCE_DAYS),
  standardPurgeDays: z.int().min(MIN_STANDARD_PURGE_DAYS).max(MAX_STANDARD_PURGE_DAYS),
  auditDays: z.int().min(MIN_AUDIT_DAYS).max(MAX_AUDIT_DAYS),
});
export type RetentionFloorSnapshot = z.output<typeof retentionFloorSnapshotSchema>;

export const upgradePendingSchema = z.strictObject({
  profileRef: profileRefSchema,
  version: z.int().min(1),
  looserFields: z.array(z.string().max(4096)).max(100000),
  effectiveFrom: timestamp(),
});
export type UpgradePending = z.output<typeof upgradePendingSchema>;

export const selectionEntrySchema = z.strictObject({
  profileRef: profileRefSchema,
  versionInUse: z.int().min(1),
  upgradePending: upgradePendingSchema.optional(),
  declinedVersion: z.int().min(1).optional(),
  retentionFloorBeforeUpgrade: retentionFloorSnapshotSchema.optional(),
  retentionFloorHistory: z.array(retentionFloorSnapshotSchema).max(100000).optional(),
});
export type SelectionEntry = z.output<typeof selectionEntrySchema>;

export const profileSelectionSchema = z.strictObject({
  entries: z.array(selectionEntrySchema).max(MAX_SELECTED_PROFILES),
  declaredAgeAtLeast: z.int().min(0).max(150).optional(),
  updatedAt: timestamp(),
});
export type ProfileSelection = z.output<typeof profileSelectionSchema>;

export const SELECTION_RECORD_ID = 'vault_selection';
export const selectionRepo = defineRepo({
  type: 'governance.profile_selection',
  schema: profileSelectionSchema,
  indexes: {},
});

export const decisionHistorySchema = z.strictObject({
  publisherId: didKeySchema,
  code: profileCodeSchema,
  decisionCids: z.array(z.string().min(1).max(200)).max(100000),
  proposalIds: z.array(uuid()).max(100000),
});
export type DecisionHistory = z.output<typeof decisionHistorySchema>;

export const decisionHistoryRepo = defineRepo({
  type: 'governance.jurisdiction_decision_history',
  schema: decisionHistorySchema,
  indexes: {},
});

/** True only for released/received profiles (excludes un-released and discarded local drafts). */
export function isVerifiedProfile(d: {
  readonly status: ProfileStatus;
  readonly provenance: { readonly statementCid: string };
  readonly activatedAt?: string | undefined;
}): boolean {
  return d.status !== 'draft' && !d.provenance.statementCid.startsWith('draft-') && d.activatedAt !== undefined;
}

export const pendingReasonSchema = z.enum(['untrusted_publisher', 'paused_publisher', 'decision_unavailable']);
export type PendingReason = z.output<typeof pendingReasonSchema>;

export const pendingProfileRecordSchema = z.strictObject({
  statementCid: z.string().min(1).max(200),
  statementType: z.string().min(1).max(200),
  publisherId: didKeySchema,
  code: profileCodeSchema,
  version: z.int().min(1),
  proposalId: uuid().optional(),
  envelope: z.looseObject({ cid: z.string().max(512), type: z.string().max(256) }),
  receipt: z.looseObject({ receivedAt: timestamp() }).optional(),
  originRelay: z.string().max(200).optional(),
  receivedAt: timestamp(),
  expiresAt: timestamp(),
  reason: pendingReasonSchema,
  status: z.enum(['pending', 'applied', 'discarded', 'refused']),
});
export type PendingProfileRecord = z.output<typeof pendingProfileRecordSchema>;

export const pendingRepo = defineRepo({
  type: 'governance.jurisdiction_pending',
  schema: pendingProfileRecordSchema,
  indexes: {
    publisher: (d) => d.publisherId,
    status: (d) => d.status,
    proposal: (d) => d.proposalId ?? '',
    ref: (d) => `${d.publisherId}|${d.code}`,
  },
});

export const relayReceiptSchema = z.strictObject({
  schema: z.literal(RELAY_RECEIPT_SCHEMA),
  relayId: z.string().min(1).max(200),
  receivedAt: timestamp(),
  cid: z.string().min(1).max(200),
  keyId: z.string().min(1).max(200),
  sig: z.string().min(1).max(500),
});
export type RelayReceipt = z.output<typeof relayReceiptSchema>;

export const relayProfileRecordSchema = z.strictObject({
  publisherId: didKeySchema,
  code: profileCodeSchema,
  version: z.int().min(1),
  status: z.enum(['active', 'retired']),
  statementCid: z.string().min(1).max(200),
  envelope: z.looseObject({ cid: z.string().max(512), type: z.string().max(256) }),
  receipt: relayReceiptSchema,
  profile: jurisdictionProfileSchema,
});
export type RelayProfileRecord = z.output<typeof relayProfileRecordSchema>;

export const relayRepo = defineRepo({
  type: 'governance.jurisdiction_relay',
  schema: relayProfileRecordSchema,
  indexes: {
    code: (d) => d.code,
    status: (d) => d.status,
    ref: (d) => `${d.publisherId}|${d.code}`,
  },
});

export const relayUploadLogSchema = z.strictObject({
  uploads: z.array(timestamp()).max(100000),
});
export const RELAY_LOG_ID = 'relay_uploads';
export const relayLogRepo = defineRepo({
  type: 'governance.jurisdiction_relay_log',
  schema: relayUploadLogSchema,
  indexes: {},
});

// Events
export const jurisdictionProfileActivated = defineEvent(
  'governance.jurisdiction_profile.activated',
  1,
  'P3',
  z.strictObject({
    profileRef: profileRefSchema,
    profileId: z.string().max(512).min(1),
    version: z.int().min(1),
    change: z.enum(['released', 'retired', 'selected', 'deselected', 'upgrade_pending', 'upgraded']),
    status: z.enum(['active', 'retired']),
    scope: z.enum(['vault', 'relay']),
    statementCid: z.string().max(512).optional(),
  }),
);

export const policyProposalDecided = defineEvent(
  'governance.policy_proposal.decided',
  1,
  'P0',
  z.strictObject({
    proposalId: z.string().max(512),
    publisherId: z.string().max(512),
    deciderId: z.string().max(512).optional(),
    targetType: z.string().max(256),
    targetRefs: z.array(z.string().max(4096)).max(100000),
    outcome: z.enum(['approved', 'rejected', 'conflicted', 'withdrawn']),
    proposedChange: z.record(z.string().max(512), z.unknown()).optional(),
    proposedChangeCid: z.string().max(512).optional(),
    changeDigest: z.string().max(4096).optional(),
    proposalStatementCid: z.string().max(512).optional(),
    decisionCid: z.string().max(512).optional(),
    changelogEntry: z.string().max(4096).optional(),
    validUntil: z.string().max(64).optional(),
    scope: z.enum(['vault', 'relay']).optional(),
  }),
);

// State machines (PS-145-03)
export const profileMachine = defineMachine({
  initial: 'draft',
  terminal: ['retired'],
  transitions: [
    { from: 'draft', to: 'active', on: 'release' },
    { from: 'active', to: 'retired', on: 'retire' },
    { from: 'draft', to: 'retired', on: 'discard' },
  ],
});

export const selectionMachine = defineMachine({
  initial: 'current',
  terminal: ['deselected'],
  transitions: [
    { from: 'current', to: 'upgrade_pending', on: 'looser_available' },
    { from: 'upgrade_pending', to: 'current', on: 'confirm' },
    { from: 'current', to: 'current', on: 'auto_upgrade' },
    { from: 'current', to: 'deselected', on: 'deselect' },
    { from: 'upgrade_pending', to: 'deselected', on: 'deselect' },
  ],
});

export const BUNDLED_GENERIC_PROFILE_ID = '0192f3a4-0000-7000-8000-000000000001';
export const BUNDLED_GENERIC_TIMESTAMP = '2026-01-01T00:00:00.000Z';

export const BUNDLED_GENERIC_PROFILE: JurisdictionProfile = Object.freeze({
  id: BUNDLED_GENERIC_PROFILE_ID,
  revision: 1,
  tenantId: 'bundled',
  publisherId: BUNDLED_PROJECT_PUBLISHER_ID,
  code: BUNDLED_GENERIC_CODE,
  version: 1,
  name: { en: 'Generic (CTR-PRV-001 defaults)' },
  countryCodes: [],
  retentionOverrides: {},
  requiredNotices: [],
  restrictedCategoryIds: [],
  unresolvedCategoryIds: [],
  breachNotificationHours: DEFAULT_BREACH_HOURS,
  disclaimerKey: DEFAULT_DISCLAIMER_KEY,
  status: 'active',
  effectiveFrom: BUNDLED_GENERIC_TIMESTAMP,
  activatedAt: BUNDLED_GENERIC_TIMESTAMP,
  activatedAtSource: 'publisher_claim',
  provenance: {
    receivedAt: BUNDLED_GENERIC_TIMESTAMP,
    verifiedAt: BUNDLED_GENERIC_TIMESTAMP,
    statementCid: 'sha256-bundled-generic-v1',
    bundled: true,
  },
  createdAt: BUNDLED_GENERIC_TIMESTAMP,
  updatedAt: BUNDLED_GENERIC_TIMESTAMP,
});

export const STATEMENT_REGISTRY_ENTRIES = Object.freeze([
  {
    type: JURISDICTION_PROFILE_TYPE,
    audience: 'public' as const,
    signerRole: 'publisher' as const,
    maxAgeMs: null,
  },
  {
    type: JURISDICTION_PROFILE_RETIREMENT_TYPE,
    audience: 'public' as const,
    signerRole: 'publisher' as const,
    maxAgeMs: null,
  },
]);

export const DATA_CLASSIFICATION = Object.freeze({
  'governance.jurisdiction_profile': {
    privacy: 'P0' as const,
    retention: 'RET-STANDARD' as const,
    localOnly: false,
  },
  'governance.profile_selection': {
    privacy: 'P3' as const,
    retention: 'RET-STANDARD' as const,
    localOnly: true,
    fields: {
      entries: 'P3' as const,
      profileRefs: 'P3' as const,
      versionInUse: 'P3' as const,
      declaredAgeAtLeast: 'P3' as const,
      upgradePending: 'P3' as const,
    },
  },
});

export const UI_STRINGS = Object.freeze({
  disclaimerKey: DEFAULT_DISCLAIMER_KEY,
  disclaimerText: 'Jurisdiction profiles are user- or operator-selected configuration, not legal advice and not a legal determination.',
  ageGateKey: AGE_GATE_SELF_DECLARED_KEY,
  ageGateText: 'Self-declared minimum age confirmation. The platform does not and cannot verify age or identity.',
});
