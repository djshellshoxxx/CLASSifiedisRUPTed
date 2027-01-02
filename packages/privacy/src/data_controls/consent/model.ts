// F10.S01.M01 Privacy consent domain model, schemas, state machine, errors, events, and repositories.
import {
  defineErrors,
  defineEvent,
  defineMachine,
  defineRepo,
  timestamp,
  uuidv7String,
  z,
} from '@classrup/kernel';

export const CONSENT_MODULE = 'F10.S01.M01';

export const CONSENT_PURPOSES = [
  'federation_publish',
  'notify_email',
  'notify_push',
  'analytics_share',
  'location_precise',
  'chain_lookup',
] as const;

export type ConsentPurpose = (typeof CONSENT_PURPOSES)[number];

export const RELAY_SCOPED_PURPOSES: ReadonlySet<ConsentPurpose> = new Set([
  'federation_publish',
  'notify_email',
  'notify_push',
]);

export const CONSENT_STATUSES = ['granted', 'withdrawn', 'superseded', 'lapsed'] as const;
export type ConsentStatus = (typeof CONSENT_STATUSES)[number];

export const CONSENT_SOURCES = ['ui', 'unsubscribe', 'deletion', 'import'] as const;
export type ConsentSource = (typeof CONSENT_SOURCES)[number];

export const CONSENT_WITHDRAW_REASONS = ['user', 'unsubscribe', 'account_deletion', 'policy_changed'] as const;
export type ConsentWithdrawReason = (typeof CONSENT_WITHDRAW_REASONS)[number];

export const CONSENT_PEER_SYNC_STATES = [
  'local_committed',
  'prepared',
  'transport_acknowledged',
  'peer_accepted',
] as const;
export type ConsentPeerSyncState = (typeof CONSENT_PEER_SYNC_STATES)[number];

export const CONSENT_RECORD_SCHEMA = 'classrup.privacy.consent/v1';
export const CONSENT_STATEMENT_TYPE = 'classrup.privacy.consent_statement/v1';
export const CONSENT_WITHDRAWAL_TYPE = 'classrup.privacy.consent_withdrawal/v1';

export const CONSENT_VAULT_GRANTS_PER_HOUR = 30;
export const CONSENT_RELAY_GRANTS_PER_HOUR = 20;
export const CONSENT_MAX_RECORD_KINDS = 20;

/** Canonical self-certifying relayId (F15.S02.M01): 'relay:' + 26 lowercase RFC 4648 base32 chars. */
export const CANONICAL_RELAY_ID_RE = /^relay:[a-z2-7]{26}$/;
export const POLICY_HASH_RE = /^[0-9a-f]{64}$/;
export const LOCALE_RE = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8}){0,4}$/;
export const RECORD_KIND_RE = /^[a-z0-9_.-]{1,120}$/;

export function isCanonicalRelayId(value: string): boolean {
  return CANONICAL_RELAY_ID_RE.test(value);
}

/** Validates a bare HTTPS origin (scheme, host, optional port; no path, query, fragment, or user info). */
export function isCanonicalHttpsOrigin(value: string): boolean {
  if (value.length === 0 || value.length > 256) return false;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'https:') return false;
    if (parsed.username !== '' || parsed.password !== '') return false;
    if (parsed.search !== '' || parsed.hash !== '') return false;
    if (parsed.pathname !== '/') return false;
    return parsed.origin === value;
  } catch {
    return false;
  }
}

export const consentErrors = defineErrors({
  PRIVACY_POLICY_STALE: { status: 409, retryable: false },
  PRIVACY_CONSENT_STATEMENT_INVALID: { status: 422, retryable: false },
  PRIVACY_CONSENT_REQUIRED: { status: 412, retryable: false },
});

export const consentPurposeSchema = z.enum(CONSENT_PURPOSES);
export const consentStatusSchema = z.enum(CONSENT_STATUSES);
export const consentSourceSchema = z.enum(CONSENT_SOURCES);
export const consentWithdrawReasonSchema = z.enum(CONSENT_WITHDRAW_REASONS);
export const consentPeerSyncSchema = z.enum(CONSENT_PEER_SYNC_STATES);

export const consentScopeSchema = z.strictObject({
  relayId: z.string().min(1).max(128).optional(),
  endpoint: z.string().min(1).max(256).optional(),
  recordKinds: z.array(z.string().min(1).max(120)).max(CONSENT_MAX_RECORD_KINDS).optional(),
});

export type ConsentScope = z.output<typeof consentScopeSchema>;

export const privacyConsentSchema = z.strictObject({
  id: uuidv7String(),
  vaultId: z.string().min(1).max(128),
  purpose: consentPurposeSchema,
  scope: consentScopeSchema,
  scopeKey: z.string().max(256),
  policyId: z.string().min(1).max(120),
  policyVersion: z.int().min(1),
  policyHash: z.string().regex(POLICY_HASH_RE),
  locale: z.string().regex(LOCALE_RE),
  status: consentStatusSchema,
  source: consentSourceSchema,
  grantedAt: timestamp(),
  withdrawnAt: timestamp().optional(),
  statementCid: z.string().min(1).max(200).optional(),
  withdrawalCid: z.string().min(1).max(200).optional(),
  peerSync: consentPeerSyncSchema.optional(),
  revision: z.int().min(1),
});

export type PrivacyConsentRecord = z.output<typeof privacyConsentSchema>;

/** Exact allowlisted payload for classrup.privacy.consent_statement/v1 (V08). */
export const consentStatementPayloadSchema = z.strictObject({
  consentId: uuidv7String(),
  purpose: z.literal('federation_publish'),
  relayId: z.string().regex(CANONICAL_RELAY_ID_RE),
  recordKinds: z.array(z.string().regex(RECORD_KIND_RE)).max(CONSENT_MAX_RECORD_KINDS),
  policyId: z.string().min(1).max(120),
  policyVersion: z.int().min(1),
  policyHash: z.string().regex(POLICY_HASH_RE),
  grantedAt: timestamp(),
});

export type ConsentStatementPayload = z.output<typeof consentStatementPayloadSchema>;

/** Exact allowlisted payload for classrup.privacy.consent_withdrawal/v1 (V08). */
export const consentWithdrawalPayloadSchema = z.strictObject({
  consentId: uuidv7String(),
  targetCid: z.string().min(1).max(200),
  purpose: z.literal('federation_publish'),
  relayId: z.string().regex(CANONICAL_RELAY_ID_RE),
  withdrawnAt: timestamp(),
  reason: consentWithdrawReasonSchema,
});

export type ConsentWithdrawalPayload = z.output<typeof consentWithdrawalPayloadSchema>;

export const consentRelayRecordSchema = z.strictObject({
  cid: z.string().min(1).max(200),
  kind: z.enum(['grant', 'withdrawal']),
  authorDid: z.string().min(1).max(128),
  relayId: z.string().regex(CANONICAL_RELAY_ID_RE),
  consentId: uuidv7String(),
  purpose: z.literal('federation_publish'),
  recordKinds: z.array(z.string().min(1).max(120)).max(CONSENT_MAX_RECORD_KINDS).optional(),
  policyVersion: z.int().min(1).optional(),
  targetCid: z.string().min(1).max(200).optional(),
  seq: z.int().min(1).optional(),
  prev: z.string().min(1).max(200).nullable().optional(),
  withdrawnByCid: z.string().min(1).max(200).optional(),
  relayReceivedAt: timestamp(),
  relayAckSig: z.string().min(1).max(512),
  payloadHash: z.string().regex(POLICY_HASH_RE),
  tombstoneOnly: z.boolean().optional(),
});

export type ConsentRelayRecord = z.output<typeof consentRelayRecordSchema>;

export const consentRelayChainSchema = z.strictObject({
  authorDid: z.string().min(1).max(128),
  relayId: z.string().regex(CANONICAL_RELAY_ID_RE),
  lastSeq: z.int().min(1),
  lastCid: z.string().min(1).max(200),
});

export const consentGrantWindowSchema = z.strictObject({
  timestamps: z.array(z.int().min(0)).max(128),
});

export const consentMachine = defineMachine({
  initial: 'granted',
  terminal: ['withdrawn', 'superseded', 'lapsed'],
  transitions: [
    { from: 'granted', to: 'withdrawn', on: 'withdraw' },
    { from: 'granted', to: 'superseded', on: 'supersede' },
    { from: 'granted', to: 'lapsed', on: 'lapse' },
  ],
});

export const consentGrantedEvent = defineEvent(
  'privacy.consent.granted',
  1,
  'P3',
  z.strictObject({
    consentId: uuidv7String(),
    purpose: consentPurposeSchema,
    scope: consentScopeSchema,
    policyId: z.string().min(1).max(120),
    policyVersion: z.int().min(1),
  }),
);

export const consentWithdrawnEvent = defineEvent(
  'privacy.consent.withdrawn',
  1,
  'P3',
  z.strictObject({
    consentId: uuidv7String(),
    purpose: consentPurposeSchema,
    scope: consentScopeSchema,
    reason: consentWithdrawReasonSchema,
  }),
);

export const notifyChannelOptedOutView = defineEvent(
  'notify.channel.opted_out',
  1,
  'P2',
  z.looseObject({
    channel: z.enum(['email', 'push']),
    relayId: z.string().max(128).optional(),
    via: z.string().min(1).max(64),
  }),
);

export const consentRepo = defineRepo({
  type: 'privacy.consent',
  schema: privacyConsentSchema,
  indexes: {
    purpose: (d) => d.purpose,
    scopeKey: (d) => d.scopeKey,
    status: (d) => d.status,
    activeKey: (d) => (d.status === 'granted' ? `${d.purpose}\u0001${d.scopeKey}` : null),
  },
});

export const consentRelayRecordRepo = defineRepo({
  type: 'privacy.consent_relay_record',
  schema: consentRelayRecordSchema,
  indexes: {
    authorDid: (d) => d.authorDid,
    kind: (d) => d.kind,
    targetCid: (d) => d.targetCid ?? null,
    authorRelay: (d) => `${d.authorDid}\u0001${d.relayId}`,
  },
});

export const consentRelayChainRepo = defineRepo({
  type: 'privacy.consent_relay_chain',
  schema: consentRelayChainSchema,
  indexes: {
    authorDid: (d) => d.authorDid,
  },
});

export const consentGrantWindowRepo = defineRepo({
  type: 'privacy.consent_grant_window',
  schema: consentGrantWindowSchema,
  indexes: {},
});

export function scopeKeyFor(purpose: ConsentPurpose, scope: ConsentScope): string {
  if (RELAY_SCOPED_PURPOSES.has(purpose)) return scope.relayId ?? '';
  if (purpose === 'chain_lookup') return scope.endpoint ?? '';
  return '';
}
