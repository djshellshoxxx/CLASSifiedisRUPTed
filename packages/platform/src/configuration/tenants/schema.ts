// F15.S04.M03 Tenants: domain schemas, repositories, commands/queries I/O, events, state machine, and classifications.
import {
  boundedString,
  decodableDid,
  defineErrors,
  defineEvent,
  defineMachine,
  defineRepo,
  money,
  strictObject,
  timestamp,
  uuidv7String,
  z,
} from '@classrup/kernel';

export const TENANTS_MODULE_ID = 'F15.S04.M03';
export const TENANT_SCHEMA_ID = 'classrup.platform.tenant/v1';
export const TENANT_CONFIG_SCHEMA_ID = 'classrup.platform.tenant_config/v1';
export const LOCAL_SETTINGS_SCHEMA_ID = 'classrup.platform.local_settings/v1';
export const TENANT_CONFIG_SIGN_CONTEXT = 'classrup-tenant-config:v1';

export const TENANT_MAX_COUNT = 50;
export const TENANT_CACHE_TTL_MS = 30_000;
export const TENANT_ARCHIVE_MIN_SUSPEND_MS = 30 * 24 * 60 * 60 * 1000; // 2,592,000,000 ms (30 d)
export const TENANT_ARCHIVED_PURGE_MS = 90 * 24 * 60 * 60 * 1000; // 7,776,000,000 ms (90 d)
export const TENANT_OPERATOR_MAX_EXPIRY_MS = 365 * 24 * 60 * 60 * 1000; // 31,536,000,000 ms (365 d)
export const TENANT_CONFIGURE_RATE = { limit: 30, windowMs: 60_000 } as const;

export const TENANT_LIMIT_BOUNDS = Object.freeze({
  maxIndexedListingsPerPublisher: { min: 1, max: 1_000, default: 100 },
  maxUploadBytes: { min: 65_536, max: 5_242_880, default: 5_242_880 },
  maxMailboxBytesPerRecipient: { min: 1_048_576, max: 1_073_741_824, default: 52_428_800 },
  maxEnvelopeBytes: { min: 4_096, max: 262_144, default: 262_144 },
  maxCycleLength: { min: 3, max: 6, default: 5 },
  anonymousAllowed: { default: true },
  anonymousMinRadiusKm: { values: [25, 50, 100] as const, default: 25 as const },
  anonymousCenterLevel: { values: ['L1'] as const, default: 'L1' as const },
  maxDepth: { min: 1, max: 500, default: 500 },
} as const);

export const LOCAL_LIMIT_BOUNDS = Object.freeze({
  maxLocalAttachmentBytes: { min: 65_536, max: 5_242_880, default: 5_242_880 },
  maxOutboxEntries: { min: 10, max: 200, default: 200 },
} as const);

export const TENANT_STATUSES = ['active', 'suspended', 'archived'] as const;
export type TenantStatus = (typeof TENANT_STATUSES)[number];

export const A11Y_MOTION_VALUES = ['system', 'reduced'] as const;
export type A11yMotion = (typeof A11Y_MOTION_VALUES)[number];

export const MONEY_DISPLAY_VALUES = ['symbol', 'code', 'name'] as const;
export type MoneyDisplay = (typeof MONEY_DISPLAY_VALUES)[number];

export const PROMOTION_TIERS = ['boost_7d', 'boost_14d'] as const;
export type PromotionTierName = (typeof PROMOTION_TIERS)[number];

export const PROMOTION_METHODS = ['crypto', 'external'] as const;
export type PromotionMethod = (typeof PROMOTION_METHODS)[number];

export const TENANT_SLUG_RE = /^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/;
export const CURRENCY_CODE_RE = /^[A-Z0-9]{2,12}$/;
export const LOCALE_TAG_RE = /^[a-z]{2,3}(-[A-Z]{2})?$/;
export const PROFILE_CODE_RE = /^[a-z0-9_-]{2,40}$/;
export const RELAY_ID_RE = /^relay:[a-z2-7]{26}$/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

export const tenantErrors = defineErrors({
  PLATFORM_TENANT_SLUG_TAKEN: { status: 409, retryable: false },
  PLATFORM_TENANT_LAST_OPERATOR: { status: 409, retryable: false },
  PLATFORM_TENANT_SUSPENDED: { status: 403, retryable: false },
  PLATFORM_TENANT_LIMIT: { status: 409, retryable: false },
  SECURITY_BOOTSTRAP_REFUSED: { status: 409, retryable: false },
});

export const tenantStatusMachine = defineMachine({
  initial: 'active',
  terminal: ['archived'],
  transitions: [
    { from: 'active', to: 'suspended', on: 'suspend' },
    { from: 'suspended', to: 'active', on: 'resume' },
    { from: 'suspended', to: 'archived', on: 'archive' },
  ],
});

// ------------------------------------------------------------------ shared value schemas

export const tenantSlugSchema = z.string().max(40).refine((v) => TENANT_SLUG_RE.test(v), { params: { code: 'INVALID_SLUG' } });

export const tenantDisplayNameSchema = boundedString({ min: 1, max: 80 }).refine(
  (v) => v.trim().length > 0 && !CONTROL_CHAR_RE.test(v),
  { params: { code: 'INVALID_DISPLAY_NAME' } },
);

export const currencyCodeSchema = z.string().max(12).refine((v) => CURRENCY_CODE_RE.test(v), { params: { code: 'INVALID_CURRENCY_CODE' } });

export const allowedCurrenciesSchema = z.array(currencyCodeSchema).min(1).max(20).refine(
  (arr) => new Set(arr).size === arr.length,
  { params: { code: 'DUPLICATE_CURRENCY' } },
);

export const preferredCurrenciesSchema = z.array(currencyCodeSchema).min(0).max(20).refine(
  (arr) => new Set(arr).size === arr.length,
  { params: { code: 'DUPLICATE_CURRENCY' } },
);

export const localeTagSchema = z.string().max(10).refine((v) => LOCALE_TAG_RE.test(v), { params: { code: 'INVALID_LOCALE' } });

export const profileRefSchema = strictObject({
  publisherId: decodableDid().optional(),
  code: z.string().max(40).refine((v) => PROFILE_CODE_RE.test(v), { params: { code: 'INVALID_PROFILE_CODE' } }),
});
export type ProfileRef = z.output<typeof profileRefSchema>;

export const DEFAULT_JURISDICTION_PROFILE: ProfileRef = Object.freeze({ code: 'generic' });

export const tenantLimitsSchema = strictObject({
  maxIndexedListingsPerPublisher: z.int().min(TENANT_LIMIT_BOUNDS.maxIndexedListingsPerPublisher.min).max(TENANT_LIMIT_BOUNDS.maxIndexedListingsPerPublisher.max),
  maxUploadBytes: z.int().min(TENANT_LIMIT_BOUNDS.maxUploadBytes.min).max(TENANT_LIMIT_BOUNDS.maxUploadBytes.max),
  maxMailboxBytesPerRecipient: z.int().min(TENANT_LIMIT_BOUNDS.maxMailboxBytesPerRecipient.min).max(TENANT_LIMIT_BOUNDS.maxMailboxBytesPerRecipient.max),
  maxEnvelopeBytes: z.int().min(TENANT_LIMIT_BOUNDS.maxEnvelopeBytes.min).max(TENANT_LIMIT_BOUNDS.maxEnvelopeBytes.max),
  maxCycleLength: z.int().min(TENANT_LIMIT_BOUNDS.maxCycleLength.min).max(TENANT_LIMIT_BOUNDS.maxCycleLength.max),
  anonymousAllowed: z.boolean(),
  anonymousMinRadiusKm: z.union([z.literal(25), z.literal(50), z.literal(100)]),
  anonymousCenterLevel: z.literal('L1'),
  maxDepth: z.int().min(TENANT_LIMIT_BOUNDS.maxDepth.min).max(TENANT_LIMIT_BOUNDS.maxDepth.max),
});
export type TenantLimits = z.output<typeof tenantLimitsSchema>;

export const tenantLimitsPatchSchema = strictObject({
  maxIndexedListingsPerPublisher: z.int().min(TENANT_LIMIT_BOUNDS.maxIndexedListingsPerPublisher.min).max(TENANT_LIMIT_BOUNDS.maxIndexedListingsPerPublisher.max).optional(),
  maxUploadBytes: z.int().min(TENANT_LIMIT_BOUNDS.maxUploadBytes.min).max(TENANT_LIMIT_BOUNDS.maxUploadBytes.max).optional(),
  maxMailboxBytesPerRecipient: z.int().min(TENANT_LIMIT_BOUNDS.maxMailboxBytesPerRecipient.min).max(TENANT_LIMIT_BOUNDS.maxMailboxBytesPerRecipient.max).optional(),
  maxEnvelopeBytes: z.int().min(TENANT_LIMIT_BOUNDS.maxEnvelopeBytes.min).max(TENANT_LIMIT_BOUNDS.maxEnvelopeBytes.max).optional(),
  maxCycleLength: z.int().min(TENANT_LIMIT_BOUNDS.maxCycleLength.min).max(TENANT_LIMIT_BOUNDS.maxCycleLength.max).optional(),
  anonymousAllowed: z.boolean().optional(),
  anonymousMinRadiusKm: z.union([z.literal(25), z.literal(50), z.literal(100)]).optional(),
  anonymousCenterLevel: z.literal('L1').optional(),
  maxDepth: z.int().min(TENANT_LIMIT_BOUNDS.maxDepth.min).max(TENANT_LIMIT_BOUNDS.maxDepth.max).optional(),
});
export type TenantLimitsPatch = z.output<typeof tenantLimitsPatchSchema>;

export const DEFAULT_TENANT_LIMITS: TenantLimits = Object.freeze({
  maxIndexedListingsPerPublisher: TENANT_LIMIT_BOUNDS.maxIndexedListingsPerPublisher.default,
  maxUploadBytes: TENANT_LIMIT_BOUNDS.maxUploadBytes.default,
  maxMailboxBytesPerRecipient: TENANT_LIMIT_BOUNDS.maxMailboxBytesPerRecipient.default,
  maxEnvelopeBytes: TENANT_LIMIT_BOUNDS.maxEnvelopeBytes.default,
  maxCycleLength: TENANT_LIMIT_BOUNDS.maxCycleLength.default,
  anonymousAllowed: TENANT_LIMIT_BOUNDS.anonymousAllowed.default,
  anonymousMinRadiusKm: TENANT_LIMIT_BOUNDS.anonymousMinRadiusKm.default,
  anonymousCenterLevel: TENANT_LIMIT_BOUNDS.anonymousCenterLevel.default,
  maxDepth: TENANT_LIMIT_BOUNDS.maxDepth.default,
});

export const promotionTierSchema = strictObject({
  tier: z.enum(PROMOTION_TIERS),
  days: z.union([z.literal(7), z.literal(14)]),
  price: money({ sign: 'positive' }),
}).refine((t) => (t.tier === 'boost_7d' ? t.days === 7 : t.days === 14), {
  path: ['days'],
  params: { code: 'TIER_DAYS_MISMATCH' },
});
export type PromotionTier = z.output<typeof promotionTierSchema>;

export const tenantPromotionSchema = strictObject({
  operatorDid: decodableDid(),
  operatorMailbox: strictObject({
    relayId: z.string().max(64).refine((v) => RELAY_ID_RE.test(v), { params: { code: 'INVALID_RELAY_ID' } }),
    mailboxId: z.string().min(1).max(128),
  }),
  tiers: z.array(promotionTierSchema).min(1).max(2).refine(
    (tiers) => new Set(tiers.map((t) => t.tier)).size === tiers.length,
    { params: { code: 'DUPLICATE_PROMOTION_TIER' } },
  ),
  methods: z.array(z.enum(PROMOTION_METHODS)).min(1).max(2).refine(
    (methods) => new Set(methods).size === methods.length,
    { params: { code: 'DUPLICATE_PROMOTION_METHOD' } },
  ),
});
export type TenantPromotion = z.output<typeof tenantPromotionSchema>;

export const localLimitsSchema = strictObject({
  maxLocalAttachmentBytes: z.int().min(LOCAL_LIMIT_BOUNDS.maxLocalAttachmentBytes.min).max(LOCAL_LIMIT_BOUNDS.maxLocalAttachmentBytes.max),
  maxOutboxEntries: z.int().min(LOCAL_LIMIT_BOUNDS.maxOutboxEntries.min).max(LOCAL_LIMIT_BOUNDS.maxOutboxEntries.max),
});
export type LocalLimits = z.output<typeof localLimitsSchema>;

export const localLimitsPatchSchema = strictObject({
  maxLocalAttachmentBytes: z.int().min(LOCAL_LIMIT_BOUNDS.maxLocalAttachmentBytes.min).max(LOCAL_LIMIT_BOUNDS.maxLocalAttachmentBytes.max).optional(),
  maxOutboxEntries: z.int().min(LOCAL_LIMIT_BOUNDS.maxOutboxEntries.min).max(LOCAL_LIMIT_BOUNDS.maxOutboxEntries.max).optional(),
});
export type LocalLimitsPatch = z.output<typeof localLimitsPatchSchema>;

export const DEFAULT_LOCAL_LIMITS: LocalLimits = Object.freeze({
  maxLocalAttachmentBytes: LOCAL_LIMIT_BOUNDS.maxLocalAttachmentBytes.default,
  maxOutboxEntries: LOCAL_LIMIT_BOUNDS.maxOutboxEntries.default,
});

// ------------------------------------------------------------------ entities & repositories

export const tenantConfigStatementSchema = strictObject({
  schema: z.literal(TENANT_CONFIG_SCHEMA_ID),
  relayId: z.string().min(1).max(64),
  tenantId: uuidv7String(),
  slug: tenantSlugSchema,
  displayName: tenantDisplayNameSchema,
  revision: z.int().min(1),
  status: z.enum(TENANT_STATUSES),
  suspendedReason: boundedString({ max: 200 }).optional(),
  allowedCurrencies: allowedCurrenciesSchema,
  jurisdictionProfile: profileRefSchema,
  defaultLocale: localeTagSchema,
  limits: tenantLimitsSchema,
  promotion: tenantPromotionSchema.optional(),
  operatorKeys: z.array(decodableDid()).max(50),
  issuedAt: timestamp(),
  keyId: z.string().min(1).max(160),
  cid: z.string().min(1).max(128),
  sig: z.string().min(1).max(256),
});
export type TenantConfigStatement = z.output<typeof tenantConfigStatementSchema>;

export const tenantSchema = strictObject({
  id: uuidv7String(),
  slug: tenantSlugSchema,
  displayName: tenantDisplayNameSchema,
  status: z.enum(TENANT_STATUSES),
  allowedCurrencies: allowedCurrenciesSchema,
  jurisdictionProfile: profileRefSchema,
  defaultLocale: localeTagSchema,
  limits: tenantLimitsSchema,
  promotion: tenantPromotionSchema.optional(),
  suspendedReason: boundedString({ max: 200 }).optional(),
  suspendedAt: timestamp().optional(),
  archivedAt: timestamp().optional(),
  configStatementCid: z.string().min(1).max(128),
  revision: z.int().min(1),
  createdAt: timestamp(),
  updatedAt: timestamp(),
});
export type TenantRecord = z.output<typeof tenantSchema>;

export interface TenantView extends TenantRecord {
  readonly operatorKeys: readonly string[];
}

export const tenantConfigRecordSchema = strictObject({
  tenantId: uuidv7String(),
  revision: z.int().min(1),
  cid: z.string().min(1).max(128),
  statement: tenantConfigStatementSchema,
});
export type TenantConfigRecord = z.output<typeof tenantConfigRecordSchema>;

export const knownRelayConfigEntrySchema = strictObject({
  tenantId: uuidv7String(),
  revision: z.int().min(1),
  cid: z.string().min(1).max(128),
  statement: tenantConfigStatementSchema,
});
export type KnownRelayConfigEntry = z.output<typeof knownRelayConfigEntrySchema>;

export const localSettingsSchema = strictObject({
  id: uuidv7String(),
  vaultId: uuidv7String(),
  defaultLocale: localeTagSchema,
  preferredCurrencies: preferredCurrenciesSchema,
  localLimits: localLimitsSchema,
  a11yMotion: z.enum(A11Y_MOTION_VALUES).optional(),
  moneyDisplay: z.enum(MONEY_DISPLAY_VALUES).optional(),
  knownRelayConfigs: z.record(z.string().max(128), knownRelayConfigEntrySchema).optional(),
  revision: z.int().min(1),
  updatedAt: timestamp(),
});
export type LocalSettings = z.output<typeof localSettingsSchema>;

export const LOCAL_SETTINGS_RECORD_ID = 'vault_local_settings';

export function tenantConfigRecordId(tenantId: string, rev: number): string {
  return `${tenantId}:${String(rev).padStart(12, '0')}`;
}

export const tenantRepo = defineRepo({
  type: 'platform.tenant',
  schema: tenantSchema,
  indexes: {
    slug: (d) => d.slug,
    status: (d) => d.status,
  },
});

export const tenantConfigRepo = defineRepo({
  type: 'platform.tenant_config',
  schema: tenantConfigRecordSchema,
  indexes: {
    tenantId: (d) => d.tenantId,
    tenantRev: (d) => tenantConfigRecordId(d.tenantId, d.revision),
    cid: (d) => d.cid,
  },
});

export const localSettingsRepo = defineRepo({
  type: 'platform.local_settings',
  schema: localSettingsSchema,
  indexes: {
    vaultId: (d) => d.vaultId,
  },
});

// ------------------------------------------------------------------ command & query schemas

export const operatorKeysInputSchema = z.array(decodableDid()).min(1).max(10).refine(
  (keys) => new Set(keys).size === keys.length,
  { params: { code: 'DUPLICATE_OPERATOR_KEY' } },
);

export const createTenantInput = strictObject({
  slug: tenantSlugSchema,
  displayName: tenantDisplayNameSchema,
  allowedCurrencies: allowedCurrenciesSchema,
  jurisdictionProfile: profileRefSchema.optional(),
  defaultLocale: localeTagSchema.optional(),
  limits: tenantLimitsPatchSchema.optional(),
  promotion: tenantPromotionSchema.optional(),
  operatorKeys: operatorKeysInputSchema,
  adminKey: decodableDid().optional(),
  breakGlassReason: boundedString({ min: 1, max: 500 }).optional(),
  osUser: boundedString({ min: 1, max: 128 }).optional(),
});
export type CreateTenantInput = z.input<typeof createTenantInput>;

export const createTenantOutput = strictObject({
  tenantId: uuidv7String(),
  revision: z.int().min(1),
  status: z.enum(TENANT_STATUSES),
  configStatementCid: z.string().min(1).max(128),
  roleAssignmentIds: z.array(z.string().min(1).max(128)).max(32),
});
export type CreateTenantOutput = z.output<typeof createTenantOutput>;

export const configureTenantPatchSchema = strictObject({
  displayName: tenantDisplayNameSchema.optional(),
  allowedCurrencies: allowedCurrenciesSchema.optional(),
  jurisdictionProfile: profileRefSchema.optional(),
  defaultLocale: localeTagSchema.optional(),
  limits: tenantLimitsPatchSchema.optional(),
  promotion: tenantPromotionSchema.nullable().optional(),
});
export type ConfigureTenantPatch = z.output<typeof configureTenantPatchSchema>;

export const configureTenantInput = strictObject({
  tenantId: uuidv7String(),
  expectedRevision: z.int().min(1),
  patch: configureTenantPatchSchema,
});
export type ConfigureTenantInput = z.input<typeof configureTenantInput>;

export const configureTenantOutput = strictObject({
  tenantId: uuidv7String(),
  revision: z.int().min(1),
  changed: z.array(z.string().max(64)).max(32),
  configStatementCid: z.string().min(1).max(128),
});
export type ConfigureTenantOutput = z.output<typeof configureTenantOutput>;

export const assignOperatorInput = strictObject({
  tenantId: uuidv7String(),
  expectedRevision: z.int().min(1),
  add: z.array(strictObject({
    key: decodableDid(),
    expiresInMs: z.int().min(1).max(TENANT_OPERATOR_MAX_EXPIRY_MS),
  })).max(10).optional(),
  remove: z.array(z.string().min(1).max(128)).max(20).optional(),
});
export type AssignOperatorInput = z.input<typeof assignOperatorInput>;

export const assignOperatorOutput = strictObject({
  tenantId: uuidv7String(),
  revision: z.int().min(1),
  operatorKeys: z.array(decodableDid()).max(50),
  roleAssignmentIds: z.array(z.string().min(1).max(128)).max(50),
  configStatementCid: z.string().min(1).max(128),
});
export type AssignOperatorOutput = z.output<typeof assignOperatorOutput>;

export const changeTenantStatusInput = strictObject({
  tenantId: uuidv7String(),
  expectedRevision: z.int().min(1),
  status: z.enum(TENANT_STATUSES),
  reason: boundedString({ min: 1, max: 200 }).optional(),
});
export type ChangeTenantStatusInput = z.input<typeof changeTenantStatusInput>;

export const changeTenantStatusOutput = strictObject({
  tenantId: uuidv7String(),
  revision: z.int().min(1),
  status: z.enum(TENANT_STATUSES),
  configStatementCid: z.string().min(1).max(128),
});
export type ChangeTenantStatusOutput = z.output<typeof changeTenantStatusOutput>;

export const localSettingsPatchSchema = strictObject({
  defaultLocale: localeTagSchema.optional(),
  preferredCurrencies: preferredCurrenciesSchema.optional(),
  localLimits: localLimitsPatchSchema.optional(),
  a11yMotion: z.enum(A11Y_MOTION_VALUES).optional(),
  moneyDisplay: z.enum(MONEY_DISPLAY_VALUES).optional(),
});
export type LocalSettingsPatch = z.output<typeof localSettingsPatchSchema>;

export const updateLocalSettingsInput = strictObject({
  expectedRevision: z.int().min(0).optional(),
  patch: localSettingsPatchSchema,
});
export type UpdateLocalSettingsInput = z.input<typeof updateLocalSettingsInput>;

export const updateLocalSettingsOutput = strictObject({
  revision: z.int().min(0),
});
export type UpdateLocalSettingsOutput = z.output<typeof updateLocalSettingsOutput>;

export const getTenantInput = strictObject({
  tenantId: uuidv7String().optional(),
  slug: tenantSlugSchema.optional(),
  revision: z.int().min(1).optional(),
});
export type GetTenantInput = z.input<typeof getTenantInput>;

export const getTenantOutput = strictObject({
  statement: tenantConfigStatementSchema,
});
export type GetTenantOutput = z.output<typeof getTenantOutput>;

export const listTenantsInput = strictObject({
  status: z.enum(TENANT_STATUSES).optional(),
  cursor: z.string().max(256).optional(),
  limit: z.int().min(1).max(TENANT_MAX_COUNT).default(TENANT_MAX_COUNT),
});
export type ListTenantsInput = z.input<typeof listTenantsInput>;

export const tenantViewSchema = strictObject({
  id: uuidv7String(),
  slug: tenantSlugSchema,
  displayName: tenantDisplayNameSchema,
  status: z.enum(TENANT_STATUSES),
  allowedCurrencies: allowedCurrenciesSchema,
  jurisdictionProfile: profileRefSchema,
  defaultLocale: localeTagSchema,
  limits: tenantLimitsSchema,
  promotion: tenantPromotionSchema.optional(),
  operatorKeys: z.array(decodableDid()).max(50),
  suspendedReason: boundedString({ max: 200 }).optional(),
  suspendedAt: timestamp().optional(),
  archivedAt: timestamp().optional(),
  configStatementCid: z.string().min(1).max(128),
  revision: z.int().min(1),
  createdAt: timestamp(),
  updatedAt: timestamp(),
});

export const listTenantsOutput = strictObject({
  items: z.array(tenantViewSchema).max(TENANT_MAX_COUNT),
  nextCursor: z.string().max(256).optional(),
});
export type ListTenantsOutput = z.output<typeof listTenantsOutput>;

export const getLocalSettingsInput = strictObject({});
export type GetLocalSettingsInput = z.input<typeof getLocalSettingsInput>;

export const getLocalSettingsOutput = strictObject({
  vaultId: uuidv7String(),
  defaultLocale: localeTagSchema,
  preferredCurrencies: preferredCurrenciesSchema,
  localLimits: localLimitsSchema,
  a11yMotion: z.enum(A11Y_MOTION_VALUES),
  moneyDisplay: z.enum(MONEY_DISPLAY_VALUES),
  knownRelayConfigs: z.record(z.string().max(128), knownRelayConfigEntrySchema).optional(),
  revision: z.int().min(0),
});
export type GetLocalSettingsOutput = z.output<typeof getLocalSettingsOutput>;

// ------------------------------------------------------------------ events

export const tenantCreatedPayloadSchema = strictObject({
  tenantId: uuidv7String(),
  slug: tenantSlugSchema,
  revision: z.int().min(1),
  allowedCurrencies: allowedCurrenciesSchema,
  defaultLocale: localeTagSchema,
  jurisdictionProfile: profileRefSchema,
  limits: tenantLimitsSchema,
  promotion: tenantPromotionSchema.optional(),
  operatorKeys: z.array(decodableDid()).max(50),
  configStatementCid: z.string().min(1).max(128),
});
export type TenantCreatedPayload = z.output<typeof tenantCreatedPayloadSchema>;

export const tenantCreatedEvent = defineEvent('platform.tenant.created', 1, 'P0', tenantCreatedPayloadSchema);

export const tenantConfiguredPayloadSchema = strictObject({
  tenantId: uuidv7String(),
  revision: z.int().min(1),
  changed: z.array(z.string().max(64)).max(32),
  status: z.enum(TENANT_STATUSES),
  allowedCurrencies: allowedCurrenciesSchema,
  removedCurrencies: z.array(currencyCodeSchema).max(20),
  jurisdictionProfile: profileRefSchema,
  defaultLocale: localeTagSchema,
  limits: tenantLimitsSchema,
  promotion: tenantPromotionSchema.optional(),
  operatorKeys: z.array(decodableDid()).max(50),
  configStatementCid: z.string().min(1).max(128),
});
export type TenantConfiguredPayload = z.output<typeof tenantConfiguredPayloadSchema>;

export const tenantConfiguredEvent = defineEvent('platform.tenant.configured', 1, 'P0', tenantConfiguredPayloadSchema);

export const tenantStatusChangedPayloadSchema = strictObject({
  tenantId: uuidv7String(),
  from: z.enum(TENANT_STATUSES),
  to: z.enum(TENANT_STATUSES),
  reason: boundedString({ max: 200 }).optional(),
  revision: z.int().min(1),
  configStatementCid: z.string().min(1).max(128),
});
export type TenantStatusChangedPayload = z.output<typeof tenantStatusChangedPayloadSchema>;

export const tenantStatusChangedEvent = defineEvent('platform.tenant.status_changed', 1, 'P0', tenantStatusChangedPayloadSchema);

// Consumed event views (F16.S01.M01, F10.S01.M04)
export const roleAssignedView = defineEvent(
  'security.role.assigned',
  1,
  'P1',
  z.object({
    assignmentId: z.string().max(128).optional(),
    role: z.string().max(64),
    scope: z.string().max(128),
    subjectKey: z.string().max(128).optional(),
    subjectDid: z.string().max(128).optional(),
  }),
);

export const roleRevokedView = defineEvent(
  'security.role.revoked',
  1,
  'P1',
  z.object({
    assignmentId: z.string().max(128).optional(),
    role: z.string().max(64),
    scope: z.string().max(128),
    subjectKey: z.string().max(128).optional(),
    subjectDid: z.string().max(128).optional(),
  }),
);

export const tenantDeletionCompletedView = defineEvent(
  'privacy.deletion.completed',
  1,
  'P1',
  z.object({ requestId: z.string().max(512).optional() }),
);

// ------------------------------------------------------------------ field classifications (F10.S02.M02)

export interface TenantFieldClassification {
  readonly class: 'P0' | 'P1' | 'P2' | 'P3' | 'P4';
  readonly redact?: 'drop' | 'hash' | 'truncate';
}

export type TenantClassificationMap = Readonly<Record<string, TenantFieldClassification>>;

export const TENANT_FIELD_CLASSIFICATION: TenantClassificationMap = Object.freeze({
  id: { class: 'P0' },
  slug: { class: 'P0' },
  displayName: { class: 'P0' },
  status: { class: 'P0' },
  allowedCurrencies: { class: 'P0' },
  jurisdictionProfile: { class: 'P0' },
  defaultLocale: { class: 'P0' },
  limits: { class: 'P0' },
  promotion: { class: 'P0' },
  operatorKeys: { class: 'P0' },
  suspendedReason: { class: 'P0' },
  suspendedAt: { class: 'P0' },
  archivedAt: { class: 'P0' },
  configStatementCid: { class: 'P0' },
  revision: { class: 'P0' },
  createdAt: { class: 'P0' },
  updatedAt: { class: 'P0' },
});

export const LOCAL_SETTINGS_FIELD_CLASSIFICATION: TenantClassificationMap = Object.freeze({
  id: { class: 'P3' },
  vaultId: { class: 'P3', redact: 'drop' },
  defaultLocale: { class: 'P3' },
  preferredCurrencies: { class: 'P3' },
  localLimits: { class: 'P3' },
  a11yMotion: { class: 'P3' },
  moneyDisplay: { class: 'P3' },
  knownRelayConfigs: { class: 'P3' },
  revision: { class: 'P3' },
  updatedAt: { class: 'P3' },
});
