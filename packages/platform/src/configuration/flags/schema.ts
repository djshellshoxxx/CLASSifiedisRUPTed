// F15.S04.M02 Feature flags: domain schemas, repositories, commands/queries I/O, events, and privacy classifications.
import {
  boundedString,
  defineEvent,
  defineRepo,
  uuidv7String,
  strictObject,
  timestamp,
  z,
} from '@classrup/kernel';
import { FEATURE_ID_RE, MODULE_ID_RE } from '../feature/index.ts';


export const FLAGS_MODULE_ID = 'F15.S04.M02';
export const FLAG_SETTING_SCHEMA_ID = 'classrup.platform.flag_setting/v1';

export const FLAG_SCOPES = ['vault', 'relay'] as const;
export type FlagScope = (typeof FLAG_SCOPES)[number];

export const FLAG_VALUES = ['off', 'on', 'beta'] as const;
export type FlagValue = (typeof FLAG_VALUES)[number];

export const BETA_ROLES = ['member', 'moderator', 'operator', 'relay_operator', 'admin'] as const;
export type BetaRole = (typeof BETA_ROLES)[number];

export const EFFECTIVE_VALUES = ['on', 'off'] as const;
export type EffectiveValue = (typeof EFFECTIVE_VALUES)[number];

export const EVAL_SOURCES = ['committed', 'last_committed', 'fail_closed'] as const;
export type EvalSource = (typeof EVAL_SOURCES)[number];

export const FLAG_CACHE_TTL_MS = 30_000;
export const FLAG_FAIL_RETRY_MS = 5_000;
export const FLAG_MAX_CASCADE_KEYS = 200;
export const FLAG_CHANGE_RATE = { limit: 30, windowMs: 60_000 } as const;

export const flagScopeSchema = z.enum(FLAG_SCOPES);
export const flagValueSchema = z.enum(FLAG_VALUES);
export const betaRoleSchema = z.enum(BETA_ROLES);
export const effectiveValueSchema = z.enum(EFFECTIVE_VALUES);
export const evalSourceSchema = z.enum(EVAL_SOURCES);

export function isRegistryKeyFormat(v: string): boolean {
  return MODULE_ID_RE.test(v) || FEATURE_ID_RE.test(v);
}

/** Stored FlagSetting record (classrup.platform.flag_setting/v1). */
export const flagSettingSchema = strictObject({
  id: uuidv7String(),
  scope: flagScopeSchema,
  tenantId: uuidv7String(),
  key: z.string().min(1).max(64),
  value: flagValueSchema,
  betaRoles: z.array(betaRoleSchema).min(1).max(5).optional(),
  reason: boundedString({ max: 200 }).optional(),
  changedBy: z.string().min(1).max(256),
  revision: z.int().min(1),
  createdAt: timestamp(),
  updatedAt: timestamp(),
});
export type FlagSetting = z.output<typeof flagSettingSchema>;

/** Forward-compatible v1 reader that ignores additive optional fields (PS-124-10.R03 / T18). */
export const flagSettingCompatibleSchema = z.object({
  id: uuidv7String(),
  scope: flagScopeSchema,
  tenantId: z.string().min(1).max(128),
  key: z.string().min(1).max(64),
  value: z.string().max(256),
  betaRoles: z.array(z.string().max(4096)).max(64).optional(),
  reason: z.string().max(4096).optional(),
  changedBy: z.string().min(1).max(256),
  revision: z.int().min(1),
  createdAt: timestamp(),
  updatedAt: timestamp(),
});

export const flagMirrorRuleSchema = strictObject({
  value: flagValueSchema,
  betaRoles: z.array(betaRoleSchema).min(1).max(5).optional(),
});

/** Mirror of the last committed effective values per (scope, tenant), written in the same transaction. */
export const flagMirrorSchema = strictObject({
  scope: flagScopeSchema,
  tenantId: uuidv7String(),
  revision: z.int().min(1),
  effective: z.record(z.string().max(512), effectiveValueSchema),
  rules: z.record(z.string().max(512), flagMirrorRuleSchema).optional(),
});
export type FlagMirror = z.output<typeof flagMirrorSchema>;

export function flagSettingRecordId(scope: FlagScope, key: string): string {
  return `${scope}:${key}`;
}

export function flagMirrorRecordId(scope: FlagScope): string {
  return scope;
}

export const flagSettingRepo = defineRepo({
  type: 'platform.flag_setting',
  schema: flagSettingSchema,
  indexes: {
    scope: (d) => d.scope,
    key: (d) => d.key,
    scopeKey: (d) => `${d.scope}\u0001${d.key}`,
  },
});

export const flagMirrorRepo = defineRepo({
  type: 'platform.flag_mirror',
  schema: flagMirrorSchema,
  indexes: {
    scope: (d) => d.scope,
  },
});

// ------------------------------------------------------------------ command & query schemas

const keyInputSchema = z.string().min(1).max(64);
const betaRolesInputSchema = z.array(z.string().min(1).max(64)).max(16);
const reasonInputSchema = boundedString({ max: 200 });

export const setFlagInput = strictObject({
  scope: z.string().max(256).optional(),
  key: keyInputSchema,
  value: z.string().max(256),
  betaRoles: betaRolesInputSchema.optional(),
  cascade: z.boolean().optional(),
  reason: reasonInputSchema.optional(),
  expectedRevision: z.int().min(0).optional(),
});
export type SetFlagInput = z.input<typeof setFlagInput>;

export const setRelayFlagInput = strictObject({
  tenantId: uuidv7String(),
  key: keyInputSchema,
  value: z.string().max(256),
  betaRoles: betaRolesInputSchema.optional(),
  cascade: z.boolean().optional(),
  reason: reasonInputSchema,
  expectedRevision: z.int().min(0).optional(),
});
export type SetRelayFlagInput = z.input<typeof setRelayFlagInput>;

export const resetFlagInput = strictObject({
  scope: z.string().max(256).optional(),
  key: keyInputSchema,
  cascade: z.boolean().optional(),
  expectedRevision: z.int().min(0),
});
export type ResetFlagInput = z.input<typeof resetFlagInput>;

export const resetRelayFlagInput = strictObject({
  tenantId: uuidv7String(),
  key: keyInputSchema,
  cascade: z.boolean().optional(),
  expectedRevision: z.int().min(0),
  reason: reasonInputSchema,
});
export type ResetRelayFlagInput = z.input<typeof resetRelayFlagInput>;

export const flagChangeItemSchema = strictObject({
  key: z.string().max(512),
  previous: flagValueSchema,
  value: flagValueSchema,
  revision: z.int().min(0),
});
export type FlagChangeItem = z.output<typeof flagChangeItemSchema>;

export const flagMutationOutput = strictObject({
  changed: z.array(flagChangeItemSchema).max(100000),
});
export type FlagMutationOutput = z.output<typeof flagMutationOutput>;

export const evaluateFlagsInput = strictObject({
  scope: flagScopeSchema,
  tenantId: uuidv7String().optional(),
  keys: z.array(z.string().max(64)).max(500).optional(),
  roles: z.array(z.string().max(64)).max(32).optional(),
});
export type EvaluateFlagsInput = z.input<typeof evaluateFlagsInput>;

export const evaluateFlagsOutput = strictObject({
  values: z.record(z.string().max(512), effectiveValueSchema),
  cachedUntil: timestamp(),
  registryHash: z.string().max(512),
  source: evalSourceSchema,
});
export type EvaluateFlagsOutput = z.output<typeof evaluateFlagsOutput>;

export const listFlagsInput = strictObject({
  scope: flagScopeSchema,
  tenantId: uuidv7String().optional(),
  cursor: z.string().max(256).optional(),
  limit: z.int().min(1).max(200).default(200),
});
export type ListFlagsInput = z.input<typeof listFlagsInput>;

export const flagListItemSchema = strictObject({
  key: z.string().max(512),
  value: flagValueSchema,
  betaRoles: z.array(betaRoleSchema).max(64).optional(),
  effective: effectiveValueSchema,
  blockedBy: z.array(z.string().max(512)).max(100000).optional(),
  revision: z.int().min(0),
  reason: z.string().max(4096).optional(),
  changedBy: z.string().max(512).optional(),
  updatedAt: z.string().max(64).optional(),
});
export type FlagListItem = z.output<typeof flagListItemSchema>;

export const listFlagsOutput = strictObject({
  items: z.array(flagListItemSchema).max(100000),
  nextCursor: z.string().max(4096).optional(),
});
export type ListFlagsOutput = z.output<typeof listFlagsOutput>;

// ------------------------------------------------------------------ events

export const flagChangedPayloadSchema = strictObject({
  scope: flagScopeSchema,
  tenantId: uuidv7String(),
  key: z.string().max(512),
  previous: flagValueSchema,
  value: flagValueSchema,
  betaRoles: z.array(betaRoleSchema).max(64).optional(),
  cascadeOf: z.string().max(4096).optional(),
  changedBy: z.string().max(512),
  changedAt: timestamp(),
  revision: z.int().min(1),
});
export type FlagChangedPayload = z.output<typeof flagChangedPayloadSchema>;

export const flagChangedEvent = defineEvent('platform.flag.changed', 1, 'P1', flagChangedPayloadSchema);

/** Consumed event view from F15.S04.M03 (platform.tenant.created). */
export const tenantCreatedView = defineEvent(
  'platform.tenant.created',
  1,
  'P0',
  z.object({ tenantId: z.string().max(512) }),
);

/** Consumed event view from F10.S01.M04 (privacy.deletion.completed). */
export const deletionCompletedView = defineEvent(
  'privacy.deletion.completed',
  1,
  'P1',
  z.object({ requestId: z.string().max(512).optional() }),
);

// ------------------------------------------------------------------ field classifications (F10.S02.M02)

export interface FlagFieldClassification {
  readonly class: 'P0' | 'P1' | 'P2' | 'P3' | 'P4';
  readonly level?: 'L0' | 'L1' | 'L2' | 'L3' | 'L4';
  readonly redact?: 'drop' | 'hash' | 'truncate' | 'snap';
}

export interface FlagClassificationMap {
  readonly schema: string;
  readonly fields: Readonly<Record<string, FlagFieldClassification>>;
  readonly libraryMajor?: number;
}

/** Vault-scope FlagSetting rows are P3 device-only configuration field by field (PS-124-07.R04). */
export const VAULT_FLAG_SETTING_CLASSIFICATION: FlagClassificationMap = Object.freeze({
  schema: FLAG_SETTING_SCHEMA_ID,
  fields: Object.freeze({
    id: { class: 'P3' },
    scope: { class: 'P3' },
    tenantId: { class: 'P3' },
    key: { class: 'P3' },
    value: { class: 'P3' },
    'betaRoles[]': { class: 'P3' },
    reason: { class: 'P3' },
    changedBy: { class: 'P3' },
    revision: { class: 'P3' },
    createdAt: { class: 'P3' },
    updatedAt: { class: 'P3' },
  } as const),
});

/** Relay-scope FlagSetting rows are P0 public community hosting policy (PS-124-01.R02). */
export const RELAY_FLAG_SETTING_CLASSIFICATION: FlagClassificationMap = Object.freeze({
  schema: FLAG_SETTING_SCHEMA_ID,
  fields: Object.freeze({
    id: { class: 'P0' },
    scope: { class: 'P0' },
    tenantId: { class: 'P0' },
    key: { class: 'P0' },
    value: { class: 'P0' },
    'betaRoles[]': { class: 'P0' },
    reason: { class: 'P0' },
    changedBy: { class: 'P0' },
    revision: { class: 'P0' },
    createdAt: { class: 'P0' },
    updatedAt: { class: 'P0' },
  } as const),
});
