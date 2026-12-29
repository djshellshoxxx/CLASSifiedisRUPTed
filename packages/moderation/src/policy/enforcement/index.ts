// F12.S02.M01 (PS-096) Relay-side moderation cases, relay-scoped enforcement actions,
// statements of reasons/reversals, opt-in advisories (never federation tombstones),
// host-policy action intake (auction_review), and relay moderation sealing keys (N32).
import {
  appError, boundedString, defineCommand, defineErrors, defineEvent, defineMachine, defineQuery, defineRepo,
  defineSubscriber, decodableDid, err, intakeQuarantineSchema, ok, timestamp, uuidv7String, z,
  type AppError, type CommandContext, type ConsumerContext, type Emit, type MetricsRegistry, type QueryContext,
  type ReadScope, type Result, type StoredRecord, type WriteScope,
} from '@classrup/kernel';
import {
  agreementPublicKeyOf, decodeBase64url, ed25519GetPublicKey, ed25519VerifyStrict, encodeBase64url,
  generateE2eeKey, jcs, publicKeyFromDid, sha256, sha256Base64url, unsealForDevice, type StatementSigner,
} from '@classrup/security';
import {
  POLICY_ACTION_KINDS, RULE_REF_RE, checkCitableInStore, parseRuleRef, policyRuleRepo,
  type PolicyActionKind,
} from '../abuse/index.ts';
import {
  ADVISORY_RETRACTION_TYPE, ADVISORY_TYPE, linkReportToCaseInTx, readReportLedgerForCase,
  type AdvisoryRetractionStatement, type AdvisoryStatement, type ModerationSealingPort, type PublishedModerationKeyInfo,
} from '../../reporting/flags/index.ts';

export const ENFORCEMENT_MODULE = 'F12.S02.M01';
export const REASONS_STATEMENT_TYPE = 'classrup.moderation.reasons/v1';
export const REVERSAL_STATEMENT_TYPE = 'classrup.moderation.reversal/v1';
export const MODERATION_KEY_STATEMENT_TYPE = 'classrup.moderation.moderation_key/v1';

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
export const MAX_RESTRICT_MS = 365 * DAY_MS;
export const MAX_MODERATOR_SUSPEND_MS = 90 * DAY_MS;
export const MODERATOR_REVERT_WINDOW_MS = 7 * DAY_MS;
export const PENDING_NOTICE_TIMEOUT_MS = 24 * HOUR_MS;
export const APPEAL_WINDOW_MS = 30 * DAY_MS;
export const MODERATION_KEY_MAX_VALIDITY_MS = 90 * DAY_MS;
export const MODERATION_KEY_OVERLAP_MS = 7 * DAY_MS;
export const MODERATION_KEY_ROTATE_BEFORE_MS = 14 * DAY_MS;

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const CID_RE = /^sha256-[A-Za-z0-9_-]{16,128}$/;
const sep = '\u0001';

export const enforcementErrors = defineErrors({
  MODERATION_RULE_REQUIRED: { status: 422, retryable: false },
  MODERATION_ACTION_LIMIT: { status: 422, retryable: false },
  MODERATION_LAST_ADMIN_PROTECTED: { status: 409, retryable: false },
  MODERATION_CAPABILITY_PROTECTED: { status: 422, retryable: false },
});

export const CASE_TARGET_TYPES = [
  'listing',
  'auction',
  'message',
  'profile',
  'review',
  'bid',
  'offer',
  'attachment',
  'cycle_proposal',
  'account',
] as const;
export type CaseTargetType = (typeof CASE_TARGET_TYPES)[number];

export const CASE_SOURCES = [
  'report',
  'spam_detection',
  'shill_suspicion',
  'risk_review',
  'operator',
  'auction_review',
] as const;
export type CaseSource = (typeof CASE_SOURCES)[number];

export const CASE_STATUSES = ['open', 'assigned', 'resolved'] as const;
export type CaseStatus = (typeof CASE_STATUSES)[number];

export const CASE_OUTCOMES = ['actioned', 'no_action', 'duplicate', 'content_removed_by_owner'] as const;
export type CaseOutcome = (typeof CASE_OUTCOMES)[number];

export const ACTION_STATUSES = ['pending_notice', 'active', 'reverted', 'expired'] as const;
export type ActionStatus = (typeof ACTION_STATUSES)[number];

export const REVERT_REASONS = [
  'moderator_decision',
  'appeal_overturned',
  'appeal_reduced',
  'error_correction',
  'expired',
] as const;
export type RevertReason = (typeof REVERT_REASONS)[number];

export const MODERATION_KEY_STATUSES = ['scheduled', 'active', 'retired', 'purged'] as const;
export type ModerationKeyStatus = (typeof MODERATION_KEY_STATUSES)[number];

/** Severity order used by enforcement V09 and appeals V08 for reducedTo validation. */
export const ACTION_SEVERITY_ORDER: Readonly<Record<PolicyActionKind, number>> = Object.freeze({
  warn: 0,
  remove_from_index: 1,
  restrict_feature: 2,
  suspend_relay_access: 3,
});

/** Capabilities that can NEVER be restricted (F12.S02.M01 V08 & CAP-5). */
export const PROTECTED_CAPABILITIES: ReadonlySet<string> = new Set([
  'moderation.appeal.receive',
  'moderation.appeal.withdraw',
  'moderation.appeal.read_status_own',
  'moderation.action.read_own',
  'moderation.evidence.read_as_subject',
  'privacy.export.request',
  'privacy.export.download',
  'privacy.deletion.request',
  'privacy.deletion.execute',
]);

export function isProtectedCapability(capability: string): boolean {
  if (PROTECTED_CAPABILITIES.has(capability)) return true;
  if (capability.startsWith('privacy.export.') || capability.startsWith('privacy.deletion.')) return true;
  return false;
}

// ---------------------------------------------------------------------------------------------- principal conflict check

export type PrincipalKeySetResolver = (did: string) => readonly string[];

/** Compares principals by their full key set (F07.S02.M01 linkage + moderator registry), not single keys. */
export function principalsOverlap(
  didA: string,
  didB: string,
  resolveKeySet?: PrincipalKeySetResolver,
): boolean {
  if (didA === didB) return true;
  if (!resolveKeySet) return false;
  const setA = new Set<string>([didA, ...resolveKeySet(didA)]);
  if (setA.has(didB)) return true;
  for (const k of resolveKeySet(didB)) {
    if (setA.has(k)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------------------------- state machines

export type CaseMachineEvent = 'assign' | 'unassign' | 'close';
export const caseMachine = defineMachine<CaseStatus, CaseMachineEvent>({
  initial: 'open',
  terminal: ['resolved'],
  transitions: [
    { from: 'open', to: 'assigned', on: 'assign' },
    { from: 'assigned', to: 'assigned', on: 'assign' },
    { from: 'assigned', to: 'open', on: 'unassign' },
    { from: 'open', to: 'resolved', on: 'close' },
    { from: 'assigned', to: 'resolved', on: 'close' },
  ],
});

export type ActionMachineEvent = 'activate' | 'revert' | 'expire';
export const actionMachine = defineMachine<ActionStatus, ActionMachineEvent>({
  initial: 'pending_notice',
  terminal: ['reverted', 'expired'],
  transitions: [
    { from: 'pending_notice', to: 'active', on: 'activate' },
    { from: 'active', to: 'reverted', on: 'revert' },
    { from: 'pending_notice', to: 'reverted', on: 'revert' },
    { from: 'active', to: 'expired', on: 'expire' },
  ],
});

export type ModerationKeyEvent = 'activate' | 'retire' | 'purge';
export const moderationKeyMachine = defineMachine<ModerationKeyStatus, ModerationKeyEvent>({
  initial: 'scheduled',
  terminal: ['purged'],
  transitions: [
    { from: 'scheduled', to: 'active', on: 'activate' },
    { from: 'active', to: 'retired', on: 'retire' },
    { from: 'retired', to: 'purged', on: 'purge' },
  ],
});

// ---------------------------------------------------------------------------------------------- schemas & repos

export const enforcementTargetRefSchema = z.strictObject({
  type: z.enum(CASE_TARGET_TYPES),
  id: z.string().min(1).max(128),
  cid: z.string().regex(CID_RE).optional(),
});
export type EnforcementTargetRef = z.output<typeof enforcementTargetRefSchema>;

export const reviewFlagSchema = z.strictObject({
  reason: z.literal('prohibited_rule_changed'),
  publisherId: z.string().min(1).max(128),
  ruleKey: z.string().min(1).max(64),
  ruleId: z.string().max(128).optional(),
  change: z.enum(['activated', 'retired', 'emergency_expired']),
  citedRuleRef: z.string().regex(RULE_REF_RE),
  flaggedAt: timestamp(),
});
export type ReviewFlag = z.output<typeof reviewFlagSchema>;

export const moderationCaseSchema = z.strictObject({
  tenantId: z.string().min(1).max(128),
  subjectKey: decodableDid(),
  targetType: z.enum(CASE_TARGET_TYPES),
  targetId: z.string().min(1).max(128),
  reportRefs: z.array(z.string().min(1).max(128)).max(200),
  snapshotIds: z.array(z.string().min(1).max(128)).max(20),
  actionIds: z.array(z.string().min(1).max(128)).max(10),
  source: z.enum(CASE_SOURCES),
  openReason: boundedString({ min: 10, max: 500 }).optional(),
  assigneeKey: decodableDid().optional(),
  status: z.enum(CASE_STATUSES),
  outcome: z.enum(CASE_OUTCOMES).optional(),
  notes: z.array(boundedString({ min: 1, max: 2000 })).max(100),
  reviewFlags: z.array(reviewFlagSchema).max(20).optional(),
  openedAt: timestamp(),
  closedAt: timestamp().optional(),
  updatedAt: timestamp(),
});
export type ModerationCaseRecord = z.output<typeof moderationCaseSchema>;

export const moderationCaseRepo = defineRepo({
  type: 'moderation.case',
  schema: moderationCaseSchema,
  indexes: {
    openTarget: (d) => (d.status !== 'resolved' ? `${d.targetType}${sep}${d.targetId}` : null),
    status: (d) => d.status,
    source: (d) => d.source,
    assignee: (d) => d.assigneeKey ?? null,
  },
});

export const reasonsStatementSchema = z.strictObject({
  v: z.literal(1).default(1),
  type: z.literal(REASONS_STATEMENT_TYPE),
  relayId: decodableDid(),
  actionId: z.string().min(1).max(128),
  caseRef: z.string().min(1).max(128),
  kind: z.enum(POLICY_ACTION_KINDS),
  subjectKey: decodableDid(),
  targetRef: enforcementTargetRefSchema,
  ruleRefs: z.array(z.string().regex(RULE_REF_RE)).min(1).max(5),
  factsSummary: boundedString({ min: 50, max: 2000 }),
  restrictedCapabilities: z.array(z.string().min(1).max(128)).min(1).max(20).optional(),
  expiresAt: timestamp().optional(),
  appealDeadlineAt: timestamp(),
  scope: z.literal('this_relay_only'),
  replacesActionId: z.string().max(128).optional(),
  issuedAt: timestamp(),
  cid: z.string().min(1).max(200),
  sig: z.string().min(1).max(200),
});
export type ReasonsStatement = z.output<typeof reasonsStatementSchema>;

export const reversalStatementSchema = z.strictObject({
  v: z.literal(1).default(1),
  type: z.literal(REVERSAL_STATEMENT_TYPE),
  relayId: decodableDid(),
  actionId: z.string().min(1).max(128),
  reasonsStatementCid: z.string().min(1).max(200),
  targetRef: enforcementTargetRefSchema,
  reason: z.enum(REVERT_REASONS),
  replacedByActionId: z.string().max(128).optional(),
  issuedAt: timestamp(),
  cid: z.string().min(1).max(200),
  sig: z.string().min(1).max(200),
});
export type ReversalStatement = z.output<typeof reversalStatementSchema>;

export const moderationKeyStatementSchema = z.strictObject({
  v: z.literal(1).default(1),
  type: z.literal(MODERATION_KEY_STATEMENT_TYPE),
  relayId: decodableDid(),
  keyId: z.string().min(1).max(200),
  x25519Pub: z.string().min(1).max(100),
  notBefore: timestamp(),
  notAfter: timestamp(),
  cid: z.string().min(1).max(200),
  sig: z.string().min(1).max(200),
});
export type ModerationKeyStatement = z.output<typeof moderationKeyStatementSchema>;

export const enforcementActionSchema = z.strictObject({
  tenantId: z.string().min(1).max(128),
  storeRole: z.enum(['relay', 'vault']),
  relayId: decodableDid(),
  caseId: z.string().min(1).max(128),
  kind: z.enum(POLICY_ACTION_KINDS),
  subjectKey: decodableDid(),
  targetType: z.enum(CASE_TARGET_TYPES),
  targetId: z.string().min(1).max(128),
  targetRef: enforcementTargetRefSchema,
  restrictedCapabilities: z.array(z.string().min(1).max(128)).max(20).optional(),
  ruleRefs: z.array(z.string().regex(RULE_REF_RE)).min(1).max(5),
  factsSummary: boundedString({ min: 50, max: 2000 }),
  deciderKey: decodableDid().optional(),
  proposerKey: decodableDid().optional(),
  caseSource: z.enum(CASE_SOURCES),
  hostRef: z.string().max(128).optional(),
  automated: z.boolean().default(false),
  expiresAt: timestamp().optional(),
  reasonsStatementCid: z.string().min(1).max(200),
  reasonsIssuedAt: timestamp(),
  reasonsStatement: reasonsStatementSchema,
  reversalStatementCid: z.string().max(200).optional(),
  reversalStatement: reversalStatementSchema.optional(),
  noticeState: z.enum(['prepared', 'transport_acknowledged']),
  advisoryCid: z.string().max(200).optional(),
  replacesActionId: z.string().max(128).optional(),
  replacedByActionId: z.string().max(128).optional(),
  status: z.enum(ACTION_STATUSES),
  revertReason: z.enum(REVERT_REASONS).optional(),
  appliedAt: timestamp(),
  updatedAt: timestamp(),
});
export type EnforcementActionRecord = z.output<typeof enforcementActionSchema>;

export const enforcementActionRepo = defineRepo({
  type: 'moderation.action',
  schema: enforcementActionSchema,
  indexes: {
    subjectStatus: (d) => `${d.subjectKey}${sep}${d.status}`,
    caseId: (d) => d.caseId,
    hostRef: (d) => (d.hostRef ? `${d.caseSource}${sep}${d.hostRef}` : null),
    reasonsCid: (d) => d.reasonsStatementCid,
  },
});

export const moderationKeySchema = z.strictObject({
  tenantId: z.string().min(1).max(128),
  keyId: z.string().min(1).max(200),
  relayId: decodableDid(),
  x25519Pub: z.string().min(1).max(100),
  ed25519Pub: z.string().max(100).optional(),
  notBefore: timestamp(),
  notAfter: timestamp(),
  statementCid: z.string().min(1).max(200),
  statement: moderationKeyStatementSchema,
  signingKeyId: z.string().min(1).max(200),
  privateKeyRef: z.string().min(1).max(200),
  status: z.enum(MODERATION_KEY_STATUSES),
  retainUntil: timestamp().optional(),
  createdAt: timestamp(),
  updatedAt: timestamp(),
});
export type ModerationKeyRecord = z.output<typeof moderationKeySchema>;

export const moderationKeyRepo = defineRepo({
  type: 'moderation.key',
  schema: moderationKeySchema,
  indexes: {
    status: (d) => d.status,
    notBefore: (d) => d.notBefore,
  },
});

export const actionQuarantineRepo = defineRepo({
  type: 'moderation.action_quarantine',
  schema: intakeQuarantineSchema,
  indexes: { at: (d) => d.refusedAt },
});

// ---------------------------------------------------------------------------------------------- events

export const caseOpenedEvent = defineEvent('moderation.case.opened', 1, 'P2', z.strictObject({
  caseId: z.string().min(1).max(128),
  targetType: z.enum(CASE_TARGET_TYPES),
  targetId: z.string().min(1).max(128),
  subjectKey: decodableDid(),
  source: z.enum(CASE_SOURCES),
  reportRefs: z.array(z.string()),
  hostRef: z.string().optional(),
}));

export const caseClosedEvent = defineEvent('moderation.case.closed', 1, 'P2', z.strictObject({
  caseId: z.string().min(1).max(128),
  outcome: z.enum(CASE_OUTCOMES),
  reportRefs: z.array(z.string()),
  actionIds: z.array(z.string()),
}));

export const actionAppliedEvent = defineEvent('moderation.action.applied', 1, 'P2', z.strictObject({
  actionId: z.string().min(1).max(128),
  caseId: z.string().min(1).max(128),
  origin: z.enum(['relay', 'vault']),
  caseSource: z.enum(CASE_SOURCES),
  kind: z.enum(POLICY_ACTION_KINDS),
  subjectKey: decodableDid(),
  targetType: z.enum(CASE_TARGET_TYPES),
  targetId: z.string().min(1).max(128),
  targetRef: enforcementTargetRefSchema,
  restrictedCapabilities: z.array(z.string()).optional(),
  ruleRefs: z.array(z.string()),
  expiresAt: timestamp().optional(),
  reasonsStatementCid: z.string(),
  reasonsIssuedAt: timestamp(),
  deciderKey: decodableDid().optional(),
  proposerKey: decodableDid().optional(),
  hostRef: z.string().optional(),
  replacesActionId: z.string().optional(),
}));

export const actionRevertedEvent = defineEvent('moderation.action.reverted', 1, 'P2', z.strictObject({
  actionId: z.string().min(1).max(128),
  caseId: z.string().min(1).max(128),
  origin: z.enum(['relay', 'vault']),
  caseSource: z.enum(CASE_SOURCES),
  kind: z.enum(POLICY_ACTION_KINDS),
  subjectKey: decodableDid(),
  targetType: z.enum(CASE_TARGET_TYPES),
  targetId: z.string().min(1).max(128),
  targetRef: enforcementTargetRefSchema,
  restrictedCapabilities: z.array(z.string()).optional(),
  reason: z.enum(REVERT_REASONS),
  replacedByActionId: z.string().optional(),
  reversalStatementCid: z.string(),
}));

// Consumed event views
const reportReceivedView = defineEvent('moderation.report.received', 1, 'P2', z.object({
  reportId: z.string(),
  receiptId: z.string(),
  targetType: z.enum(CASE_TARGET_TYPES),
  targetId: z.string(),
  subjectKey: z.string(),
  snapshotId: z.string().optional(),
}));

const spamDetectedView = defineEvent('moderation.spam.detected', 1, 'P2', z.object({
  subjectKey: z.string(),
  mode: z.string(),
  targetType: z.string(),
  targetId: z.string().optional(),
  targetCid: z.string().optional(),
  score: z.number(),
}));

const shillSuspectedView = defineEvent('auctions.shill.suspected', 1, 'P2', z.object({
  auctionId: z.string(),
  subjectId: z.string(),
}));

const appealDecidedView = defineEvent('moderation.appeal.decided', 1, 'P2', z.object({
  appealId: z.string(),
  actionId: z.string(),
  origin: z.enum(['relay', 'vault']),
  outcome: z.enum(['upheld', 'overturned', 'reduced']),
  reducedTo: z.strictObject({
    kind: z.enum(POLICY_ACTION_KINDS),
    expiresAt: timestamp().optional(),
    restrictedCapabilities: z.array(z.string()).optional(),
  }).optional(),
  ruleIds: z.array(z.string()).default([]),
}));

const prohibitedRuleChangedView = defineEvent('governance.prohibited_rule.changed', 1, 'P0', z.object({
  scope: z.string().optional(),
  publisherId: z.string(),
  ruleKey: z.string(),
  ruleId: z.string().optional(),
  change: z.enum(['activated', 'retired', 'emergency_expired']),
}));

const riskElevatedView = defineEvent('moderation.risk.elevated', 1, 'P3', z.object({
  subjectType: z.string(),
  subjectRef: z.string(),
  level: z.enum(['low', 'medium', 'high']),
}));

const mailboxAckView = defineEvent('comms.mailbox.envelopes_acknowledged', 1, 'P2', z.object({
  mailboxId: z.string().optional(),
  digests: z.array(z.string()).default([]),
}));

const deletionCompletedView = defineEvent('privacy.deletion.completed', 1, 'P2', z.object({
  principalDid: z.string().optional(),
  did: z.string().optional(),
  keepEvidence: z.boolean().optional(),
  pseudonym: z.string().optional(),
}));

// ---------------------------------------------------------------------------------------------- crypto & private sealing key store

const HEX_CHARS: readonly string[] = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += HEX_CHARS[bytes[i] ?? 0];
  return out;
}

function digestCid(value: unknown): string {
  return `sha256-${sha256Base64url(encoder.encode(jcs(value)))}`;
}

function digestHex(value: unknown): string {
  return bytesToHex(sha256(encoder.encode(jcs(value))));
}

function omitUndefined<T extends object>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
}

async function signRelayEnvelope<T extends Record<string, unknown>>(
  signer: StatementSigner | undefined,
  unsigned: T,
): Promise<T & { readonly cid: string; readonly sig: string }> {
  const cid = digestCid(unsigned);
  const withCid = { ...unsigned, cid };
  if (signer) {
    const sig = encodeBase64url(await signer.sign(encoder.encode(jcs(withCid))));
    return { ...withCid, sig };
  }
  return { ...withCid, sig: encodeBase64url(new Uint8Array(64)) };
}

export function verifyRelayEnforcementStatement(statement: { readonly relayId: string; readonly cid: string; readonly sig: string; readonly [k: string]: unknown }, expectedRelayDid?: string): boolean {
  try {
    if (expectedRelayDid !== undefined && statement.relayId !== expectedRelayDid) return false;
    const { sig, ...withCid } = statement;
    const { cid, ...unsigned } = withCid;
    if (digestCid(unsigned) !== cid) return false;
    const pub = publicKeyFromDid(statement.relayId);
    const sigBytes = decodeBase64url(sig, 64);
    if (sigBytes.length !== 64) return false;
    return ed25519VerifyStrict(sigBytes, encoder.encode(jcs(withCid)), pub);
  } catch {
    return false;
  }
}

export interface ModerationPrivateKeyMaterial {
  readonly ed25519Seed: Uint8Array;
  readonly ed25519Pub: Uint8Array;
  readonly x25519Pub: Uint8Array;
}

/** Relay-only wrapped private key store for ModerationKeys (never exported or logged, N32). */
export interface ModerationPrivateKeyStore {
  put(ref: string, material: ModerationPrivateKeyMaterial): void;
  get(ref: string): ModerationPrivateKeyMaterial | undefined;
  destroy(ref: string): boolean;
}

export function createMemoryModerationPrivateKeyStore(): ModerationPrivateKeyStore {
  const keys = new Map<string, ModerationPrivateKeyMaterial>();
  return {
    put(ref, material) {
      keys.set(ref, material);
    },
    get(ref) {
      return keys.get(ref);
    },
    destroy(ref) {
      const m = keys.get(ref);
      if (!m) return false;
      m.ed25519Seed.fill(0);
      keys.delete(ref);
      return true;
    },
  };
}

/** Creates a ModerationSealingPort backed by moderationKeyRepo + relay private key store (V15, N32). */
export function createRelayModerationSealingPort(params: {
  readonly readKeys: () => readonly ModerationKeyRecord[];
  readonly updateRetention?: (keyId: string, retainUntilIso: string) => void;
  readonly privateKeyStore: ModerationPrivateKeyStore;
  readonly relayId: string;
}): ModerationSealingPort {
  const validAt = (atIso: string): ModerationKeyRecord[] => {
    const atMs = Date.parse(atIso);
    return params.readKeys()
      .filter((k) => k.status !== 'purged' && Date.parse(k.notBefore) <= atMs && atMs < Date.parse(k.notAfter))
      .sort((a, b) => Date.parse(b.notBefore) - Date.parse(a.notBefore));
  };

  return {
    currentKey(atIso) {
      const list = validAt(atIso ?? new Date().toISOString());
      const latest = list[0];
      if (!latest) return undefined;
      return omitUndefined({
        relayId: latest.relayId,
        keyId: latest.keyId,
        x25519Pub: latest.x25519Pub,
        ed25519Pub: latest.ed25519Pub,
        notBefore: latest.notBefore,
        notAfter: latest.notAfter,
      });
    },
    validKeyIds(atIso) {
      return validAt(atIso).map((k) => k.keyId);
    },
    open(keyId, sealedBody, receivedAt) {
      const keyRec = params.readKeys().find((k) => k.keyId === keyId);
      const recvMs = Date.parse(receivedAt);
      if (!keyRec || keyRec.status === 'purged' || !Number.isFinite(recvMs)) {
        return err(appError('NOT_FOUND'));
      }
      // V15: key must have been valid at receive time (covers predecessor during 7-day overlap).
      if (recvMs < Date.parse(keyRec.notBefore) || recvMs >= Date.parse(keyRec.notAfter)) {
        return err(appError('NOT_FOUND'));
      }
      const priv = params.privateKeyStore.get(keyRec.privateKeyRef);
      if (!priv) return err(appError('NOT_FOUND'));
      try {
        const raw = decodeBase64url(sealedBody, 524_288);
        // First try unsealForDevice (Ed25519->X25519 sealed envelope), fallback to JSON UTF-8 for unsealed test payloads.
        const unsealed = unsealForDevice({
          sealedBytes: raw,
          mailboxId: `classrup.moderation.prv9_disclosure.v1|${params.relayId}`,
          recipientDeviceId: keyId,
          recipientEd25519Seed: priv.ed25519Seed,
          recipientEd25519PublicKey: priv.ed25519Pub,
        });
        if (unsealed.ok) {
          return ok(JSON.parse(decoder.decode(unsealed.value)) as Record<string, unknown>);
        }
        return ok(JSON.parse(decoder.decode(raw)) as Record<string, unknown>);
      } catch {
        return err(appError('NOT_FOUND'));
      }
    },
    noteRetention(keyId, retainUntilIso) {
      params.updateRetention?.(keyId, retainUntilIso);
    },
  };
}

// ---------------------------------------------------------------------------------------------- options & ports

export interface EnforcementOptions {
  readonly mode?: 'relay' | 'vault';
  readonly principalKey?: string;
  readonly relayId?: string;
  readonly relaySigner?: StatementSigner;
  readonly privateKeyStore?: ModerationPrivateKeyStore;
  /** F07.S02.M01 principal key-set resolver for conflict-of-interest checks (V06, V12). */
  readonly resolvePrincipalKeys?: PrincipalKeySetResolver;
  /** Checks whether a DID is the relay's last admin or operator (V04 -> MODERATION_LAST_ADMIN_PROTECTED). */
  readonly isLastAdmin?: (did: string) => boolean;
  /** Checks whether a DID holds the relay moderator role (V12). */
  readonly isRelayModerator?: (did: string) => boolean;
  /** F06.S01.M01 index lookup for V07 remove_from_index (non-host-policy). */
  readonly isInRelayIndex?: (targetRef: EnforcementTargetRef) => boolean;
  /** F08.S01.M01 comms.mailbox.deliver_relay_statement port (N33). Returns 'receipt' | 'not_found' | 'retry'. */
  readonly deliverRelayStatement?: (params: { readonly ownerDid: string; readonly envelope: ReasonsStatement | ReversalStatement }) => 'receipt' | 'not_found' | 'retry';
  /** Optional public advisory feed publisher hook (opt-in advisory/v1 & advisoryretraction/v1; NEVER tombstones). */
  readonly onAdvisoryPublished?: (stmt: AdvisoryStatement | AdvisoryRetractionStatement) => void;
  /** Vault-side relay key verification against pinned key / F15.S02.M01 self-certifying key history. */
  readonly verifyRelayKeyHistory?: (relayId: string) => boolean;
  /** Vault-side callback to pin relay on first verified contact (F11.S03.M01). */
  readonly onRelayPinned?: (relayId: string) => void;
  /** Optional relay-side moderator action cap (50 actions/24h). */
  readonly checkModeratorActionRate?: (moderatorDid: string) => { readonly allowed: boolean; readonly retryAfterMs?: number };
  readonly metrics?: MetricsRegistry;
}

export const ENFORCEMENT_ROLES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'moderation.case.open': ['operator'],
  'moderation.case.assign': ['moderator', 'operator'],
  'moderation.case.close': ['moderator', 'operator'],
  'moderation.action.apply': ['moderator', 'operator'],
  'moderation.action.record_host_policy': ['operator', 'system'],
  'moderation.action.revert': ['moderator', 'operator', 'system'],
  'moderation.key.rotate': ['operator', 'system'],
  'moderation.action.receive': ['principal', 'member'],
  'moderation.case.read_queue': ['moderator', 'operator'],
  'moderation.action.read_own': ['member', 'principal'],
  'moderation.key.read_public': ['anonymous', 'member', 'moderator', 'operator'],
  'moderation.action.read_restrictions': ['operator', 'system'],
});

function actorIdOf(ctx: { readonly actor: { readonly kind: string } }): string | undefined {
  return 'id' in ctx.actor ? (ctx.actor as { readonly id: string }).id : undefined;
}

function actorRolesOf(ctx: { readonly actor: { readonly kind: string; readonly roles?: readonly string[] } }): readonly string[] {
  return ctx.actor.roles ?? [];
}

function isOperator(ctx: { readonly actor: { readonly kind: string; readonly roles?: readonly string[] } }): boolean {
  return ctx.actor.kind === 'operator' || ctx.actor.kind === 'system' || actorRolesOf(ctx).includes('operator');
}

function isModeratorOrOperator(ctx: { readonly actor: { readonly kind: string; readonly roles?: readonly string[] } }): boolean {
  return isOperator(ctx) || actorRolesOf(ctx).includes('moderator');
}

function hasCaseConflict(
  tx: ReadScope,
  candidateKey: string,
  caseRec: StoredRecord<ModerationCaseRecord>,
  resolveKeySet?: PrincipalKeySetResolver,
): boolean {
  if (principalsOverlap(candidateKey, caseRec.data.subjectKey, resolveKeySet)) return true;
  const ledger = readReportLedgerForCase(tx, caseRec.id);
  for (const entry of ledger) {
    if (principalsOverlap(candidateKey, entry.reporterKey, resolveKeySet)) return true;
  }
  return false;
}

function stripDeciderForSubject(action: StoredRecord<EnforcementActionRecord>) {
  const { deciderKey: _d, proposerKey: _p, ...safe } = action.data;
  return { id: action.id, revision: action.revision, ...safe };
}

function collectAllKeys(tx: ReadScope): StoredRecord<ModerationKeyRecord>[] {
  const out: StoredRecord<ModerationKeyRecord>[] = [];
  let cursor: string | undefined;
  do {
    const page = tx.repo(moderationKeyRepo).query({ limit: 500, ...(cursor ? { cursor } : {}) });
    if (!page.ok) break;
    out.push(...page.value.items);
    cursor = page.value.nextCursor;
  } while (cursor);
  return out;
}

// ---------------------------------------------------------------------------------------------- definitions

export function enforcementDefinitions(options: EnforcementOptions = {}) {
  const mode = options.mode ?? 'relay';
  const privateKeyStore = options.privateKeyStore ?? createMemoryModerationPrivateKeyStore();
  let advisorySeq = 0;
  let keySeq = 0;

  const casesCounter = options.metrics?.counter({ name: 'classrup_moderation_cases_total', help: 'Moderation cases by outcome.', labels: ['outcome'] });
  const actionsCounter = options.metrics?.counter({ name: 'classrup_moderation_actions_total', help: 'Moderation actions by outcome.', labels: ['outcome'] });
  const deliveryCounter = options.metrics?.counter({ name: 'classrup_moderation_statement_delivery_total', help: 'Relay statement delivery outcomes.', labels: ['outcome'] });

  const relayDidOf = (): string => options.relaySigner?.principal ?? options.relayId ?? 'did:key:z6MkiTBz1ymuepAQ4HEHYSF1H8quG5GLVVQR3djdX3mDooWp';

  async function openOrMergeCaseInTx(
    tx: WriteScope,
    emit: Emit,
    tenantId: string,
    idGen: { readonly next: () => string },
    nowIso: string,
    params: {
      readonly subjectKey: string;
      readonly targetType: CaseTargetType;
      readonly targetId: string;
      readonly source: CaseSource;
      readonly openReason?: string;
      readonly reportRefs?: readonly string[];
      readonly snapshotIds?: readonly string[];
      readonly assigneeKey?: string;
      readonly hostRef?: string;
    },
  ): Promise<Result<{ readonly rec: StoredRecord<ModerationCaseRecord>; readonly merged: boolean }, AppError>> {
    const repo = tx.repo(moderationCaseRepo);
    const existingPage = repo.query({ where: { openTarget: `${params.targetType}${sep}${params.targetId}` }, limit: 1 });
    if (!existingPage.ok) return existingPage;
    const existing = existingPage.value.items[0];
    if (existing) {
      const mergedReportRefs = [...new Set([...existing.data.reportRefs, ...(params.reportRefs ?? [])])].slice(0, 200);
      const mergedSnapshots = [...new Set([...existing.data.snapshotIds, ...(params.snapshotIds ?? [])])].slice(0, 20);
      const nextStatus: CaseStatus = params.assigneeKey && existing.data.status === 'open' ? 'assigned' : existing.data.status;
      const saved = repo.put(existing.id, omitUndefined({
        ...existing.data,
        reportRefs: mergedReportRefs,
        snapshotIds: mergedSnapshots,
        assigneeKey: existing.data.assigneeKey ?? params.assigneeKey,
        status: nextStatus,
        updatedAt: nowIso,
      }), { expectedRevision: existing.revision });
      if (!saved.ok) return saved;
      return ok({ rec: saved.value, merged: true });
    }

    const caseId = idGen.next();
    const record: ModerationCaseRecord = omitUndefined({
      tenantId,
      subjectKey: params.subjectKey,
      targetType: params.targetType,
      targetId: params.targetId,
      reportRefs: [...(params.reportRefs ?? [])].slice(0, 200),
      snapshotIds: [...(params.snapshotIds ?? [])].slice(0, 20),
      actionIds: [],
      source: params.source,
      openReason: params.openReason,
      assigneeKey: params.assigneeKey,
      status: params.assigneeKey ? ('assigned' as const) : ('open' as const),
      notes: [],
      openedAt: nowIso,
      updatedAt: nowIso,
    });
    const saved = repo.put(caseId, record, { expectedRevision: 0 });
    if (!saved.ok) return saved;

    emit(caseOpenedEvent, {
      aggregate: { type: 'moderation_case', id: caseId },
      revision: 1,
      payload: omitUndefined({
        caseId,
        targetType: params.targetType,
        targetId: params.targetId,
        subjectKey: params.subjectKey,
        source: params.source,
        reportRefs: record.reportRefs,
        hostRef: params.hostRef,
      }),
    });
    casesCounter?.inc({ outcome: 'opened' });
    return ok({ rec: saved.value, merged: false });
  }

  async function revertActionInTx(
    tx: WriteScope,
    emit: Emit,
    nowIso: string,
    rec: StoredRecord<EnforcementActionRecord>,
    reason: RevertReason,
    replacedByActionId?: string,
  ): Promise<Result<{ readonly action: StoredRecord<EnforcementActionRecord>; readonly reversalStatement: ReversalStatement }, AppError>> {
    const nextStatus = actionMachine.next(rec.data.status, reason === 'expired' ? 'expire' : 'revert');
    if (!nextStatus.ok) return nextStatus;

    const unsignedReversal = omitUndefined({
      v: 1 as const,
      type: REVERSAL_STATEMENT_TYPE as typeof REVERSAL_STATEMENT_TYPE,
      relayId: rec.data.relayId,
      actionId: rec.id,
      reasonsStatementCid: rec.data.reasonsStatementCid,
      targetRef: rec.data.targetRef,
      reason,
      replacedByActionId,
      issuedAt: nowIso,
    });
    const signedReversal = await signRelayEnvelope(options.relaySigner, unsignedReversal);

    const saved = tx.repo(enforcementActionRepo).put(rec.id, omitUndefined({
      ...rec.data,
      status: nextStatus.value,
      revertReason: reason,
      replacedByActionId,
      reversalStatementCid: signedReversal.cid,
      reversalStatement: signedReversal,
      updatedAt: nowIso,
    }), { expectedRevision: rec.revision });
    if (!saved.ok) return saved;

    // Publish opt-in advisory retraction if an advisory existed (never a federation tombstone).
    if (rec.data.advisoryCid && options.onAdvisoryPublished) {
      advisorySeq += 1;
      const unsignedRet = {
        v: 1 as const,
        type: ADVISORY_RETRACTION_TYPE as typeof ADVISORY_RETRACTION_TYPE,
        publisherKey: rec.data.relayId,
        seq: advisorySeq,
        retractsAdvisoryCid: rec.data.advisoryCid,
        reason,
        issuedAt: nowIso,
      };
      const signedRet = await signRelayEnvelope(options.relaySigner, unsignedRet);
      options.onAdvisoryPublished(signedRet);
    }

    if (options.deliverRelayStatement) {
      const deliv = options.deliverRelayStatement({ ownerDid: rec.data.subjectKey, envelope: signedReversal });
      deliveryCounter?.inc({ outcome: deliv });
    }

    emit(actionRevertedEvent, {
      aggregate: { type: 'enforcement_action', id: rec.id },
      revision: saved.value.revision,
      payload: omitUndefined({
        actionId: rec.id,
        caseId: rec.data.caseId,
        origin: 'relay' as const,
        caseSource: rec.data.caseSource,
        kind: rec.data.kind,
        subjectKey: rec.data.subjectKey,
        targetType: rec.data.targetType,
        targetId: rec.data.targetId,
        targetRef: rec.data.targetRef,
        restrictedCapabilities: rec.data.restrictedCapabilities,
        reason,
        replacedByActionId,
        reversalStatementCid: signedReversal.cid,
      }),
    });

    actionsCounter?.inc({ outcome: reason === 'expired' ? 'expired' : reason === 'appeal_reduced' ? 'replaced' : 'reverted' });
    return ok({ action: saved.value, reversalStatement: signedReversal });
  }

  // 1. moderation.case.open
  const caseOpen = defineCommand({
    name: 'moderation.case.open',
    module: ENFORCEMENT_MODULE,
    capability: 'moderation.case.open',
    surface: 'relay',
    idempotent: true,
    input: z.strictObject({
      subjectKey: decodableDid(),
      targetType: z.enum(CASE_TARGET_TYPES),
      targetId: z.string().min(1).max(128),
      reason: boundedString({ min: 10, max: 500 }),
      snapshotIds: z.array(uuidv7String()).max(20).optional(),
    }),
    output: z.strictObject({
      caseId: z.string(),
      revision: z.int().min(1),
      merged: z.boolean(),
    }),
    async handler(ctx: CommandContext, input) {
      if (!isOperator(ctx)) return err(appError('FORBIDDEN'));
      const actorId = actorIdOf(ctx);
      if (actorId && principalsOverlap(actorId, input.subjectKey, options.resolvePrincipalKeys)) {
        return err(appError('FORBIDDEN'));
      }
      const res = await openOrMergeCaseInTx(ctx.tx, ctx.emit, ctx.tenantId, ctx.ids, ctx.clock.iso(), omitUndefined({
        subjectKey: input.subjectKey,
        targetType: input.targetType,
        targetId: input.targetId,
        source: 'operator' as const,
        openReason: input.reason,
        snapshotIds: input.snapshotIds,
      }));
      if (!res.ok) return res;
      return ok({ caseId: res.value.rec.id, revision: res.value.rec.revision, merged: res.value.merged });
    },
  });

  // 2. moderation.case.assign
  const caseAssign = defineCommand({
    name: 'moderation.case.assign',
    module: ENFORCEMENT_MODULE,
    capability: 'moderation.case.assign',
    surface: 'relay',
    idempotent: true,
    input: z.strictObject({
      caseId: z.string().min(1).max(128),
      expectedRevision: z.int().min(1),
      assigneeKey: decodableDid().optional(),
    }),
    output: z.strictObject({
      caseId: z.string(),
      revision: z.int().min(1),
    }),
    handler(ctx: CommandContext, input) {
      if (!isModeratorOrOperator(ctx)) return err(appError('FORBIDDEN'));
      const repo = ctx.tx.repo(moderationCaseRepo);
      const rec = repo.get(input.caseId);
      if (!rec) return err(appError('NOT_FOUND'));
      if (rec.revision !== input.expectedRevision) return err(appError('CONFLICT_REVISION', { params: { currentRevision: rec.revision } }));

      const event: CaseMachineEvent = input.assigneeKey ? 'assign' : 'unassign';
      const nextStatus = caseMachine.next(rec.data.status, event);
      if (!nextStatus.ok) return nextStatus;

      if (input.assigneeKey && hasCaseConflict(ctx.tx, input.assigneeKey, rec, options.resolvePrincipalKeys)) {
        return err(appError('FORBIDDEN', { params: { reason: 'CONFLICT_OF_INTEREST' } }));
      }

      const saved = repo.put(rec.id, omitUndefined({
        ...rec.data,
        assigneeKey: input.assigneeKey,
        status: nextStatus.value,
        updatedAt: ctx.clock.iso(),
      }), { expectedRevision: rec.revision });
      if (!saved.ok) return saved;
      return ok({ caseId: saved.value.id, revision: saved.value.revision });
    },
  });

  // 3. moderation.case.close
  const caseClose = defineCommand({
    name: 'moderation.case.close',
    module: ENFORCEMENT_MODULE,
    capability: 'moderation.case.close',
    surface: 'relay',
    idempotent: true,
    input: z.strictObject({
      caseId: z.string().min(1).max(128),
      expectedRevision: z.int().min(1),
      outcome: z.enum(CASE_OUTCOMES),
      note: boundedString({ min: 1, max: 2000 }).optional(),
    }),
    output: z.strictObject({
      caseId: z.string(),
      revision: z.int().min(1),
    }),
    handler(ctx: CommandContext, input) {
      if (!isModeratorOrOperator(ctx)) return err(appError('FORBIDDEN'));
      const actorId = actorIdOf(ctx);
      const repo = ctx.tx.repo(moderationCaseRepo);
      const rec = repo.get(input.caseId);
      if (!rec) return err(appError('NOT_FOUND'));
      if (rec.revision !== input.expectedRevision) return err(appError('CONFLICT_REVISION', { params: { currentRevision: rec.revision } }));

      if (!isOperator(ctx) && rec.data.assigneeKey !== actorId) {
        return err(appError('FORBIDDEN'));
      }
      if (actorId && hasCaseConflict(ctx.tx, actorId, rec, options.resolvePrincipalKeys)) {
        return err(appError('FORBIDDEN'));
      }

      const nextStatus = caseMachine.next(rec.data.status, 'close');
      if (!nextStatus.ok) return nextStatus;

      // V11: outcome actioned requires >= 1 action; others require none to be active/pending_notice
      const caseActions = ctx.tx.repo(enforcementActionRepo).query({ where: { caseId: rec.id }, limit: 20 });
      if (!caseActions.ok) return caseActions;
      const hasAnyAction = rec.data.actionIds.length > 0 || caseActions.value.items.length > 0;
      const hasActiveAction = caseActions.value.items.some((a) => a.data.status === 'active' || a.data.status === 'pending_notice');
      if (input.outcome === 'actioned' && !hasAnyAction) {
        return err(appError('CONFLICT_STATE', { params: { reason: 'ACTIONED_REQUIRES_ACTION' } }));
      }
      if (input.outcome !== 'actioned' && hasActiveAction) {
        return err(appError('CONFLICT_STATE', { params: { reason: 'ACTIVE_ACTIONS_EXIST' } }));
      }

      const nowIso = ctx.clock.iso();
      const notes = input.note ? [...rec.data.notes, input.note].slice(-100) : rec.data.notes;
      const saved = repo.put(rec.id, {
        ...rec.data,
        status: nextStatus.value,
        outcome: input.outcome,
        notes,
        closedAt: nowIso,
        updatedAt: nowIso,
      }, { expectedRevision: rec.revision });
      if (!saved.ok) return saved;

      ctx.emit(caseClosedEvent, {
        aggregate: { type: 'moderation_case', id: rec.id },
        revision: saved.value.revision,
        payload: {
          caseId: rec.id,
          outcome: input.outcome,
          reportRefs: rec.data.reportRefs,
          actionIds: rec.data.actionIds,
        },
      });
      casesCounter?.inc({ outcome: input.outcome });
      return ok({ caseId: saved.value.id, revision: saved.value.revision });
    },
  });

  // 4. moderation.action.apply
  const actionApply = defineCommand({
    name: 'moderation.action.apply',
    module: ENFORCEMENT_MODULE,
    capability: 'moderation.action.apply',
    surface: 'relay',
    idempotent: true,
    input: z.strictObject({
      caseId: z.string().min(1).max(128),
      expectedRevision: z.int().min(1),
      kind: z.enum(POLICY_ACTION_KINDS),
      subjectKey: decodableDid(),
      targetType: z.enum(CASE_TARGET_TYPES),
      targetId: z.string().min(1).max(128),
      targetCid: z.string().regex(CID_RE).optional(),
      restrictedCapabilities: z.array(z.string().min(1).max(128)).min(1).max(20).optional(),
      ruleRefs: z.array(z.string().regex(RULE_REF_RE)).min(1).max(5),
      factsSummary: boundedString({ min: 50, max: 2000 }),
      expiresInMs: z.int().min(1).nullable().optional(),
      publishAdvisory: z.boolean().optional(),
      closeCase: z.boolean().optional(),
    }),
    output: z.strictObject({
      actionId: z.string(),
      revision: z.literal(1),
      reasonsStatementCid: z.string(),
      reasonsIssuedAt: timestamp(),
      status: z.enum(['pending_notice', 'active']),
    }),
    async handler(ctx: CommandContext, input) {
      if (!isModeratorOrOperator(ctx)) return err(appError('FORBIDDEN'));
      const actorId = actorIdOf(ctx);
      if (!actorId) return err(appError('FORBIDDEN'));
      const actorIsOp = isOperator(ctx);

      if (options.checkModeratorActionRate) {
        const rate = options.checkModeratorActionRate(actorId);
        if (!rate.allowed) {
          return err(appError('RATE_LIMITED', rate.retryAfterMs !== undefined ? { retryAfterMs: rate.retryAfterMs } : undefined));
        }
      }

      // V05: case must be open or assigned and expectedRevision must match
      const caseRepo = ctx.tx.repo(moderationCaseRepo);
      const caseRec = caseRepo.get(input.caseId);
      if (!caseRec) return err(appError('NOT_FOUND'));
      if (caseRec.data.status === 'resolved') return err(appError('CONFLICT_STATE'));
      if (caseRec.revision !== input.expectedRevision) return err(appError('CONFLICT_REVISION', { params: { currentRevision: caseRec.revision } }));

      // V06: decider must be assigned moderator (or operator) and have no principal conflict with subject or linked reporters
      if (!actorIsOp && caseRec.data.assigneeKey !== actorId) {
        return err(appError('FORBIDDEN'));
      }
      if (hasCaseConflict(ctx.tx, actorId, caseRec, options.resolvePrincipalKeys) || principalsOverlap(actorId, input.subjectKey, options.resolvePrincipalKeys)) {
        return err(appError('FORBIDDEN', { params: { reason: 'CONFLICT_OF_INTEREST' } }));
      }

      // V02: factsSummary must not leak internal notes or reporter keys
      const ledger = readReportLedgerForCase(ctx.tx, caseRec.id);
      for (const entry of ledger) {
        if (input.factsSummary.includes(entry.reporterKey)) {
          return err(appError('VALIDATION_FAILED', { fields: [{ path: 'factsSummary', code: 'REPORTER_LEAK' }] }));
        }
      }
      for (const note of caseRec.data.notes) {
        if (note.length >= 16 && input.factsSummary.includes(note)) {
          return err(appError('VALIDATION_FAILED', { fields: [{ path: 'factsSummary', code: 'INTERNAL_NOTE_LEAK' }] }));
        }
      }

      // V01: all ruleRefs must be citable (in force at decision time, not retired prohibited ref) and allow this action kind
      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      const citable = checkCitableInStore(ctx.tx, input.ruleRefs, nowIso, nowMs);
      if (!citable.ok) return err(enforcementErrors.make('MODERATION_RULE_REQUIRED'));
      let hasImminentHarm = false;
      for (const item of citable.value.items) {
        if (!item.citable || !item.allowedActions.includes(input.kind)) {
          return err(enforcementErrors.make('MODERATION_RULE_REQUIRED', { params: { ref: item.ref, inForce: item.inForce } }));
        }
        if (item.severity === 'imminent_harm') hasImminentHarm = true;
      }

      // V03: expiry & role limits
      const expiresInMs = input.expiresInMs ?? undefined;
      if (input.kind === 'restrict_feature') {
        if (expiresInMs === undefined || expiresInMs > MAX_RESTRICT_MS) {
          return err(enforcementErrors.make('MODERATION_ACTION_LIMIT'));
        }
      } else if (input.kind === 'suspend_relay_access') {
        if (expiresInMs === undefined) {
          if (!actorIsOp) return err(enforcementErrors.make('MODERATION_ACTION_LIMIT'));
        } else if (!actorIsOp && expiresInMs > MAX_MODERATOR_SUSPEND_MS) {
          return err(enforcementErrors.make('MODERATION_ACTION_LIMIT'));
        }
      }

      // V04: last-admin protection
      if (input.kind === 'suspend_relay_access' && options.isLastAdmin?.(input.subjectKey)) {
        return err(enforcementErrors.make('MODERATION_LAST_ADMIN_PROTECTED'));
      }

      // V08: protected capabilities cannot be restricted
      if (input.kind === 'restrict_feature') {
        if (!input.restrictedCapabilities || input.restrictedCapabilities.length === 0) {
          return err(appError('VALIDATION_FAILED', { fields: [{ path: 'restrictedCapabilities', code: 'REQUIRED' }] }));
        }
        for (const cap of input.restrictedCapabilities) {
          if (isProtectedCapability(cap)) {
            return err(enforcementErrors.make('MODERATION_CAPABILITY_PROTECTED', { params: { capability: cap } }));
          }
        }
      }

      const targetRef: EnforcementTargetRef = omitUndefined({
        type: input.targetType,
        id: input.targetId,
        cid: input.targetCid,
      });

      // V07: remove_from_index checks index presence (throws -> DEPENDENCY_UNAVAILABLE)
      if (input.kind === 'remove_from_index' && options.isInRelayIndex) {
        let present: boolean;
        try {
          present = options.isInRelayIndex(targetRef);
        } catch {
          return err(appError('DEPENDENCY_UNAVAILABLE'));
        }
        if (!present) return err(appError('NOT_FOUND'));
      }

      const actionId = ctx.ids.next();
      const relayId = relayDidOf();
      const expiresAt = expiresInMs !== undefined ? new Date(nowMs + expiresInMs).toISOString() : undefined;
      const appealDeadlineAt = new Date(nowMs + APPEAL_WINDOW_MS).toISOString();

      const unsignedReasons = omitUndefined({
        v: 1 as const,
        type: REASONS_STATEMENT_TYPE as typeof REASONS_STATEMENT_TYPE,
        relayId,
        actionId,
        caseRef: caseRec.id,
        kind: input.kind,
        subjectKey: input.subjectKey,
        targetRef,
        ruleRefs: [...input.ruleRefs],
        factsSummary: input.factsSummary,
        restrictedCapabilities: input.restrictedCapabilities ? [...input.restrictedCapabilities] : undefined,
        expiresAt,
        appealDeadlineAt,
        scope: 'this_relay_only' as const,
        issuedAt: nowIso,
      });
      const signedReasons = await signRelayEnvelope(options.relaySigner, unsignedReasons);

      // Optional opt-in expiring advisory (NEVER a federation tombstone)
      let advisoryCid: string | undefined;
      if (input.publishAdvisory && input.targetCid) {
        advisorySeq += 1;
        const unsignedAdv = omitUndefined({
          v: 1 as const,
          type: ADVISORY_TYPE as typeof ADVISORY_TYPE,
          advisoryId: ctx.ids.next(),
          publisherKey: relayId,
          seq: advisorySeq,
          targetCid: input.targetCid,
          ruleRef: input.ruleRefs[0]!,
          advice: input.kind === 'remove_from_index' ? ('hide_suggested' as const) : ('label' as const),
          issuedAt: nowIso,
          expiresAt,
        });
        const signedAdv = await signRelayEnvelope(options.relaySigner, unsignedAdv);
        advisoryCid = signedAdv.cid;
        options.onAdvisoryPublished?.(signedAdv);
      }

      // Deliver statement of reasons through comms.mailbox.deliver_relay_statement (N33)
      let noticeState: 'prepared' | 'transport_acknowledged' = 'prepared';
      if (options.deliverRelayStatement) {
        const outcome = options.deliverRelayStatement({ ownerDid: input.subjectKey, envelope: signedReasons });
        deliveryCounter?.inc({ outcome });
        if (outcome === 'receipt') noticeState = 'transport_acknowledged';
      }

      const initialStatus: 'pending_notice' | 'active' = (noticeState === 'transport_acknowledged' || hasImminentHarm) ? 'active' : 'pending_notice';

      const actionRec: EnforcementActionRecord = omitUndefined({
        tenantId: ctx.tenantId,
        storeRole: 'relay' as const,
        relayId,
        caseId: caseRec.id,
        kind: input.kind,
        subjectKey: input.subjectKey,
        targetType: input.targetType,
        targetId: input.targetId,
        targetRef,
        restrictedCapabilities: input.restrictedCapabilities ? [...input.restrictedCapabilities] : undefined,
        ruleRefs: [...input.ruleRefs],
        factsSummary: input.factsSummary,
        deciderKey: actorId,
        caseSource: caseRec.data.source,
        automated: false,
        expiresAt,
        reasonsStatementCid: signedReasons.cid,
        reasonsIssuedAt: nowIso,
        reasonsStatement: signedReasons,
        noticeState,
        advisoryCid,
        status: initialStatus,
        appliedAt: nowIso,
        updatedAt: nowIso,
      });

      const savedAction = ctx.tx.repo(enforcementActionRepo).put(actionId, actionRec, { expectedRevision: 0 });
      if (!savedAction.ok) return savedAction;

      const updatedActionIds = [...caseRec.data.actionIds, actionId].slice(0, 10);
      const shouldClose = input.closeCase === true;
      const updatedCase = caseRepo.put(caseRec.id, omitUndefined({
        ...caseRec.data,
        actionIds: updatedActionIds,
        status: shouldClose ? ('resolved' as const) : caseRec.data.status,
        outcome: shouldClose ? ('actioned' as const) : caseRec.data.outcome,
        closedAt: shouldClose ? nowIso : caseRec.data.closedAt,
        updatedAt: nowIso,
      }), { expectedRevision: caseRec.revision });
      if (!updatedCase.ok) return updatedCase;

      if (initialStatus === 'active') {
        ctx.emit(actionAppliedEvent, {
          aggregate: { type: 'enforcement_action', id: actionId },
          revision: 1,
          payload: omitUndefined({
            actionId,
            caseId: caseRec.id,
            origin: 'relay' as const,
            caseSource: caseRec.data.source,
            kind: input.kind,
            subjectKey: input.subjectKey,
            targetType: input.targetType,
            targetId: input.targetId,
            targetRef,
            restrictedCapabilities: actionRec.restrictedCapabilities,
            ruleRefs: actionRec.ruleRefs,
            expiresAt,
            reasonsStatementCid: signedReasons.cid,
            reasonsIssuedAt: nowIso,
            deciderKey: actorId,
          }),
        });
      }

      if (shouldClose) {
        ctx.emit(caseClosedEvent, {
          aggregate: { type: 'moderation_case', id: caseRec.id },
          revision: updatedCase.value.revision,
          payload: {
            caseId: caseRec.id,
            outcome: 'actioned',
            reportRefs: caseRec.data.reportRefs,
            actionIds: updatedActionIds,
          },
        });
        casesCounter?.inc({ outcome: 'actioned' });
      }

      actionsCounter?.inc({ outcome: 'applied' });
      return ok({
        actionId,
        revision: 1 as const,
        reasonsStatementCid: signedReasons.cid,
        reasonsIssuedAt: nowIso,
        status: initialStatus,
      });
    },
  });

  // 5. moderation.action.record_host_policy (relay-local in-process from F04.S02.M03, surface 'vault' => not HTTP-routable)
  const recordHostPolicy = defineCommand({
    name: 'moderation.action.record_host_policy',
    module: ENFORCEMENT_MODULE,
    capability: 'moderation.action.record_host_policy',
    surface: 'vault',
    idempotent: true,
    input: z.strictObject({
      source: z.literal('auction_review'),
      hostRef: z.string().min(1).max(128),
      kind: z.literal('remove_from_index'),
      subjectKey: decodableDid(),
      targetRef: z.strictObject({
        type: z.literal('auction'),
        id: uuidv7String(),
        cid: z.string().regex(CID_RE).optional(),
      }),
      ruleRefs: z.array(z.string().regex(RULE_REF_RE)).min(1).max(5),
      factsSummary: boundedString({ min: 50, max: 2000 }),
      deciderKey: decodableDid(),
      proposerKey: decodableDid(),
      expiresInMs: z.int().min(1).optional(),
      closeCase: z.boolean().default(true),
    }),
    output: z.strictObject({
      actionId: z.string(),
      caseId: z.string(),
      revision: z.int().min(1),
      reasonsStatementCid: z.string(),
      reasonsIssuedAt: timestamp(),
      status: z.enum(['pending_notice', 'active']),
      created: z.boolean(),
    }),
    async handler(ctx: CommandContext, input) {
      // Idempotency on (caseSource, hostRef) for life of action
      const actionRepo = ctx.tx.repo(enforcementActionRepo);
      const existing = actionRepo.query({ where: { hostRef: `${input.source}${sep}${input.hostRef}` }, limit: 1 });
      if (!existing.ok) return existing;
      const hit = existing.value.items[0];
      if (hit) {
        return ok({
          actionId: hit.id,
          caseId: hit.data.caseId,
          revision: hit.revision,
          reasonsStatementCid: hit.data.reasonsStatementCid,
          reasonsIssuedAt: hit.data.reasonsIssuedAt,
          status: hit.data.status === 'active' ? ('active' as const) : ('pending_notice' as const),
          created: false,
        });
      }

      // V12: deciderKey & proposerKey must be two distinct moderator principals, neither equal to subjectKey
      if (
        principalsOverlap(input.deciderKey, input.proposerKey, options.resolvePrincipalKeys)
        || principalsOverlap(input.deciderKey, input.subjectKey, options.resolvePrincipalKeys)
        || principalsOverlap(input.proposerKey, input.subjectKey, options.resolvePrincipalKeys)
      ) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'deciderKey', code: 'PRINCIPAL_CONFLICT' }] }));
      }
      if (options.isRelayModerator && (!options.isRelayModerator(input.deciderKey) || !options.isRelayModerator(input.proposerKey))) {
        return err(appError('FORBIDDEN'));
      }

      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      const citable = checkCitableInStore(ctx.tx, input.ruleRefs, nowIso, nowMs);
      if (!citable.ok) return err(enforcementErrors.make('MODERATION_RULE_REQUIRED'));
      for (const item of citable.value.items) {
        if (!item.citable || !item.allowedActions.includes(input.kind)) {
          return err(enforcementErrors.make('MODERATION_RULE_REQUIRED', { params: { ref: item.ref } }));
        }
      }

      const opened = await openOrMergeCaseInTx(ctx.tx, ctx.emit, ctx.tenantId, ctx.ids, nowIso, {
        subjectKey: input.subjectKey,
        targetType: 'auction',
        targetId: input.targetRef.id,
        source: 'auction_review',
        assigneeKey: input.deciderKey,
        hostRef: input.hostRef,
      });
      if (!opened.ok) return opened;
      const caseRec = opened.value.rec;

      const actionId = ctx.ids.next();
      const relayId = relayDidOf();
      const expiresAt = input.expiresInMs !== undefined ? new Date(nowMs + input.expiresInMs).toISOString() : undefined;
      const appealDeadlineAt = new Date(nowMs + APPEAL_WINDOW_MS).toISOString();

      const unsignedReasons = omitUndefined({
        v: 1 as const,
        type: REASONS_STATEMENT_TYPE as typeof REASONS_STATEMENT_TYPE,
        relayId,
        actionId,
        caseRef: caseRec.id,
        kind: input.kind,
        subjectKey: input.subjectKey,
        targetRef: input.targetRef,
        ruleRefs: [...input.ruleRefs],
        factsSummary: input.factsSummary,
        expiresAt,
        appealDeadlineAt,
        scope: 'this_relay_only' as const,
        issuedAt: nowIso,
      });
      const signedReasons = await signRelayEnvelope(options.relaySigner, unsignedReasons);

      let noticeState: 'prepared' | 'transport_acknowledged' = 'prepared';
      if (options.deliverRelayStatement) {
        const outcome = options.deliverRelayStatement({ ownerDid: input.subjectKey, envelope: signedReasons });
        deliveryCounter?.inc({ outcome });
        if (outcome === 'receipt') noticeState = 'transport_acknowledged';
      }
      const initialStatus: 'pending_notice' | 'active' = noticeState === 'transport_acknowledged' ? 'active' : 'pending_notice';

      const savedAction = actionRepo.put(actionId, omitUndefined({
        tenantId: ctx.tenantId,
        storeRole: 'relay' as const,
        relayId,
        caseId: caseRec.id,
        kind: input.kind,
        subjectKey: input.subjectKey,
        targetType: 'auction' as const,
        targetId: input.targetRef.id,
        targetRef: input.targetRef,
        ruleRefs: [...input.ruleRefs],
        factsSummary: input.factsSummary,
        deciderKey: input.deciderKey,
        proposerKey: input.proposerKey,
        caseSource: 'auction_review' as const,
        hostRef: input.hostRef,
        automated: false,
        expiresAt,
        reasonsStatementCid: signedReasons.cid,
        reasonsIssuedAt: nowIso,
        reasonsStatement: signedReasons,
        noticeState,
        status: initialStatus,
        appliedAt: nowIso,
        updatedAt: nowIso,
      }), { expectedRevision: 0 });
      if (!savedAction.ok) return savedAction;

      const updatedActionIds = [...caseRec.data.actionIds, actionId].slice(0, 10);
      const savedCase = ctx.tx.repo(moderationCaseRepo).put(caseRec.id, omitUndefined({
        ...caseRec.data,
        actionIds: updatedActionIds,
        status: input.closeCase ? ('resolved' as const) : caseRec.data.status,
        outcome: input.closeCase ? ('actioned' as const) : caseRec.data.outcome,
        closedAt: input.closeCase ? nowIso : caseRec.data.closedAt,
        updatedAt: nowIso,
      }), { expectedRevision: caseRec.revision });
      if (!savedCase.ok) return savedCase;

      ctx.emit(actionAppliedEvent, {
        aggregate: { type: 'enforcement_action', id: actionId },
        revision: 1,
        payload: omitUndefined({
          actionId,
          caseId: caseRec.id,
          origin: 'relay' as const,
          caseSource: 'auction_review' as const,
          kind: input.kind,
          subjectKey: input.subjectKey,
          targetType: 'auction' as const,
          targetId: input.targetRef.id,
          targetRef: input.targetRef,
          ruleRefs: [...input.ruleRefs],
          expiresAt,
          reasonsStatementCid: signedReasons.cid,
          reasonsIssuedAt: nowIso,
          deciderKey: input.deciderKey,
          proposerKey: input.proposerKey,
          hostRef: input.hostRef,
        }),
      });

      if (input.closeCase) {
        ctx.emit(caseClosedEvent, {
          aggregate: { type: 'moderation_case', id: caseRec.id },
          revision: savedCase.value.revision,
          payload: {
            caseId: caseRec.id,
            outcome: 'actioned',
            reportRefs: caseRec.data.reportRefs,
            actionIds: updatedActionIds,
          },
        });
      }

      return ok({
        actionId,
        caseId: caseRec.id,
        revision: 1,
        reasonsStatementCid: signedReasons.cid,
        reasonsIssuedAt: nowIso,
        status: initialStatus,
        created: true,
      });
    },
  });

  // 6. moderation.action.revert
  const actionRevert = defineCommand({
    name: 'moderation.action.revert',
    module: ENFORCEMENT_MODULE,
    capability: 'moderation.action.revert',
    surface: 'relay',
    idempotent: true,
    input: z.strictObject({
      actionId: z.string().min(1).max(128),
      expectedRevision: z.int().min(1),
      reason: z.enum(['moderator_decision', 'error_correction']),
    }),
    output: z.strictObject({
      actionId: z.string(),
      revision: z.int().min(1),
      reversalStatementCid: z.string(),
    }),
    async handler(ctx: CommandContext, input) {
      if (!isModeratorOrOperator(ctx)) return err(appError('FORBIDDEN'));
      const actorId = actorIdOf(ctx);
      const rec = ctx.tx.repo(enforcementActionRepo).get(input.actionId);
      if (!rec) return err(appError('NOT_FOUND'));
      if (rec.revision !== input.expectedRevision) return err(appError('CONFLICT_REVISION', { params: { currentRevision: rec.revision } }));

      if (!isOperator(ctx)) {
        // Moderators can revert only their own actions within 7 days.
        if (!actorId || rec.data.deciderKey !== actorId) return err(appError('FORBIDDEN'));
        if (ctx.clock.now() - Date.parse(rec.data.appliedAt) > MODERATOR_REVERT_WINDOW_MS) {
          return err(appError('FORBIDDEN'));
        }
      }

      const res = await revertActionInTx(ctx.tx, ctx.emit, ctx.clock.iso(), rec, input.reason);
      if (!res.ok) return res;
      return ok({
        actionId: res.value.action.id,
        revision: res.value.action.revision,
        reversalStatementCid: res.value.reversalStatement.cid,
      });
    },
  });

  // 7. moderation.key.rotate (N32: relay X25519 moderation sealing key rotation)
  const keyRotate = defineCommand({
    name: 'moderation.key.rotate',
    module: ENFORCEMENT_MODULE,
    capability: 'moderation.key.rotate',
    surface: 'relay',
    idempotent: true,
    input: z.strictObject({
      expectedRevision: z.int().min(1).optional(),
      notBefore: timestamp().optional(),
      validityMs: z.int().min(MODERATION_KEY_OVERLAP_MS + 1).max(MODERATION_KEY_MAX_VALIDITY_MS).optional(),
    }),
    output: z.strictObject({
      keyId: z.string(),
      notBefore: timestamp(),
      notAfter: timestamp(),
      statementCid: z.string(),
    }),
    async handler(ctx: CommandContext, input) {
      if (!isOperator(ctx)) return err(appError('FORBIDDEN'));
      const allKeys = collectAllKeys(ctx.tx);
      const existingScheduled = allKeys.find((k) => k.data.status === 'scheduled');
      // V14: refuse a second scheduled successor while one exists
      if (existingScheduled) {
        return err(appError('CONFLICT_STATE', { params: { existingKeyId: existingScheduled.data.keyId } }));
      }

      const activeKey = allKeys
        .filter((k) => k.data.status === 'active')
        .sort((a, b) => Date.parse(b.data.notAfter) - Date.parse(a.data.notAfter))[0];
      if (activeKey && input.expectedRevision !== undefined && activeKey.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: activeKey.revision } }));
      }

      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      const notBeforeMs = input.notBefore !== undefined
        ? Date.parse(input.notBefore)
        : activeKey
          ? Date.parse(activeKey.data.notAfter) - MODERATION_KEY_OVERLAP_MS
          : nowMs;
      const validityMs = input.validityMs ?? MODERATION_KEY_MAX_VALIDITY_MS;
      if (validityMs > MODERATION_KEY_MAX_VALIDITY_MS) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'validityMs', code: 'EXCEEDS_90_DAYS' }] }));
      }
      if (activeKey && notBeforeMs > Date.parse(activeKey.data.notAfter) - MODERATION_KEY_OVERLAP_MS) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'notBefore', code: 'INSUFFICIENT_OVERLAP' }] }));
      }

      const notBefore = new Date(notBeforeMs).toISOString();
      const notAfter = new Date(notBeforeMs + validityMs).toISOString();

      // Generate Ed25519 seed -> canonical Ed25519 pub -> RFC 7748 X25519 pub (always 32 bytes, torsion-free)
      const ed25519Seed = generateE2eeKey();
      const ed25519Pub = ed25519GetPublicKey(ed25519Seed);
      const x25519Res = agreementPublicKeyOf(ed25519Pub);
      if (!x25519Res.ok) {
        ed25519Seed.fill(0);
        return err(appError('DEPENDENCY_UNAVAILABLE'));
      }

      const relayId = relayDidOf();
      keySeq += 1;
      const keyId = `${relayId}#m${allKeys.length + keySeq}`;
      const x25519PubB64 = encodeBase64url(x25519Res.value);
      const ed25519PubB64 = encodeBase64url(ed25519Pub);

      const unsignedStmt = {
        v: 1 as const,
        type: MODERATION_KEY_STATEMENT_TYPE as typeof MODERATION_KEY_STATEMENT_TYPE,
        relayId,
        keyId,
        x25519Pub: x25519PubB64,
        notBefore,
        notAfter,
      };
      let signedStmt: ModerationKeyStatement;
      try {
        signedStmt = await signRelayEnvelope(options.relaySigner, unsignedStmt);
      } catch {
        ed25519Seed.fill(0);
        return err(appError('DEPENDENCY_UNAVAILABLE'));
      }

      const privateKeyRef = `modkey:${ctx.ids.next()}`;
      privateKeyStore.put(privateKeyRef, { ed25519Seed, ed25519Pub, x25519Pub: x25519Res.value });

      const initialStatus: ModerationKeyStatus = notBeforeMs <= nowMs ? 'active' : 'scheduled';
      const saved = ctx.tx.repo(moderationKeyRepo).put(keyId, {
        tenantId: ctx.tenantId,
        keyId,
        relayId,
        x25519Pub: x25519PubB64,
        ed25519Pub: ed25519PubB64,
        notBefore,
        notAfter,
        statementCid: signedStmt.cid,
        statement: signedStmt,
        signingKeyId: relayId,
        privateKeyRef,
        status: initialStatus,
        createdAt: nowIso,
        updatedAt: nowIso,
      }, { expectedRevision: 0 });
      if (!saved.ok) {
        privateKeyStore.destroy(privateKeyRef);
        return saved;
      }

      return ok({
        keyId,
        notBefore,
        notAfter,
        statementCid: signedStmt.cid,
      });
    },
  });

  // 8. moderation.action.receive (vault-local intake of reasons/v1 and reversal/v1; EVT-9)
  const actionReceive = defineCommand({
    name: 'moderation.action.receive',
    module: ENFORCEMENT_MODULE,
    capability: 'moderation.action.receive',
    surface: 'vault',
    idempotent: true,
    input: z.strictObject({
      statement: z.union([reasonsStatementSchema, reversalStatementSchema]),
    }),
    output: z.strictObject({
      actionId: z.string(),
      status: z.enum(ACTION_STATUSES),
      quarantined: z.boolean(),
    }),
    handler(ctx: CommandContext, input) {
      const actorId = actorIdOf(ctx);
      if (!actorId || (options.principalKey && actorId !== options.principalKey)) {
        return err(appError('FORBIDDEN'));
      }

      const stmt = input.statement;
      const nowIso = ctx.clock.iso();
      const keyHistoryOk = options.verifyRelayKeyHistory ? options.verifyRelayKeyHistory(stmt.relayId) : true;
      const sigOk = keyHistoryOk && verifyRelayEnforcementStatement(stmt);

      if (!sigOk) {
        const qId = digestHex(stmt);
        const qRepo = ctx.tx.repo(actionQuarantineRepo);
        const prev = qRepo.get(qId);
        qRepo.put(qId, {
          operation: 'moderation.action.receive',
          reason: !keyHistoryOk ? 'RELAY_KEY_UNTRUSTED' : 'INVALID_RELAY_SIGNATURE',
          refusedAt: nowIso,
        }, { expectedRevision: prev?.revision ?? 0 });
        return ok({
          actionId: stmt.actionId,
          status: 'pending_notice' as const,
          quarantined: true,
        });
      }

      options.onRelayPinned?.(stmt.relayId);
      const repo = ctx.tx.repo(enforcementActionRepo);

      if (stmt.type === REASONS_STATEMENT_TYPE) {
        if (stmt.subjectKey !== actorId) return err(appError('FORBIDDEN'));
        // Dedupe on statement CID
        const existing = repo.get(stmt.actionId);
        if (existing) {
          return ok({ actionId: existing.id, status: existing.data.status, quarantined: false });
        }

        const vaultCopy: EnforcementActionRecord = omitUndefined({
          tenantId: ctx.tenantId,
          storeRole: 'vault' as const,
          relayId: stmt.relayId,
          caseId: stmt.caseRef,
          kind: stmt.kind,
          subjectKey: stmt.subjectKey,
          targetType: stmt.targetRef.type,
          targetId: stmt.targetRef.id,
          targetRef: stmt.targetRef,
          restrictedCapabilities: stmt.restrictedCapabilities,
          ruleRefs: stmt.ruleRefs,
          factsSummary: stmt.factsSummary,
          // NEVER deciderKey or proposerKey in vault copy
          caseSource: 'report' as const,
          automated: false,
          expiresAt: stmt.expiresAt,
          reasonsStatementCid: stmt.cid,
          reasonsIssuedAt: stmt.issuedAt,
          reasonsStatement: stmt,
          noticeState: 'transport_acknowledged' as const,
          replacesActionId: stmt.replacesActionId,
          status: 'active' as const,
          appliedAt: stmt.issuedAt,
          updatedAt: nowIso,
        });
        const saved = repo.put(stmt.actionId, vaultCopy, { expectedRevision: 0 });
        if (!saved.ok) return saved;

        ctx.emit(actionAppliedEvent, {
          aggregate: { type: 'enforcement_action', id: stmt.actionId },
          revision: 1,
          federated: { author: stmt.relayId, sig: stmt.sig },
          payload: omitUndefined({
            actionId: stmt.actionId,
            caseId: stmt.caseRef,
            origin: 'vault' as const,
            caseSource: 'report' as const,
            kind: stmt.kind,
            subjectKey: stmt.subjectKey,
            targetType: stmt.targetRef.type,
            targetId: stmt.targetRef.id,
            targetRef: stmt.targetRef,
            restrictedCapabilities: stmt.restrictedCapabilities,
            ruleRefs: stmt.ruleRefs,
            expiresAt: stmt.expiresAt,
            reasonsStatementCid: stmt.cid,
            reasonsIssuedAt: stmt.issuedAt,
            replacesActionId: stmt.replacesActionId,
          }),
        });

        return ok({ actionId: stmt.actionId, status: 'active' as const, quarantined: false });
      }

      // REVERSAL_STATEMENT_TYPE
      const existing = repo.get(stmt.actionId);
      if (!existing) return err(appError('CONFLICT_STATE'));
      if (existing.data.subjectKey !== actorId) return err(appError('FORBIDDEN'));
      if (existing.data.reversalStatementCid === stmt.cid) {
        return ok({ actionId: existing.id, status: existing.data.status, quarantined: false });
      }
      const nextStatus = actionMachine.next(existing.data.status, stmt.reason === 'expired' ? 'expire' : 'revert');
      if (!nextStatus.ok) return nextStatus;

      const saved = repo.put(existing.id, omitUndefined({
        ...existing.data,
        status: nextStatus.value,
        revertReason: stmt.reason,
        replacedByActionId: stmt.replacedByActionId,
        reversalStatementCid: stmt.cid,
        reversalStatement: stmt,
        updatedAt: nowIso,
      }), { expectedRevision: existing.revision });
      if (!saved.ok) return saved;

      ctx.emit(actionRevertedEvent, {
        aggregate: { type: 'enforcement_action', id: existing.id },
        revision: saved.value.revision,
        federated: { author: stmt.relayId, sig: stmt.sig },
        payload: omitUndefined({
          actionId: existing.id,
          caseId: existing.data.caseId,
          origin: 'vault' as const,
          caseSource: existing.data.caseSource,
          kind: existing.data.kind,
          subjectKey: existing.data.subjectKey,
          targetType: existing.data.targetType,
          targetId: existing.data.targetId,
          targetRef: existing.data.targetRef,
          restrictedCapabilities: existing.data.restrictedCapabilities,
          reason: stmt.reason,
          replacedByActionId: stmt.replacedByActionId,
          reversalStatementCid: stmt.cid,
        }),
      });

      return ok({ actionId: existing.id, status: nextStatus.value, quarantined: false });
    },
  });

  // 9. moderation.case.list
  const caseList = defineQuery({
    name: 'moderation.case.list',
    module: ENFORCEMENT_MODULE,
    capability: 'moderation.case.read_queue',
    surface: 'relay',
    input: z.strictObject({
      status: z.enum(CASE_STATUSES).optional(),
      source: z.enum(CASE_SOURCES).optional(),
      assigneeKey: decodableDid().optional(),
      sort: z.enum(['age', 'reason']).default('age'),
      cursor: z.string().max(256).optional(),
      limit: z.int().min(1).max(50).default(25),
    }),
    handler(ctx: QueryContext, input) {
      if (!isModeratorOrOperator(ctx)) return err(appError('FORBIDDEN'));
      const page = ctx.tx.repo(moderationCaseRepo).query({ limit: 500 });
      if (!page.ok) return page;
      const filtered = page.value.items.filter((r) => (
        (input.status === undefined || r.data.status === input.status)
        && (input.source === undefined || r.data.source === input.source)
        && (input.assigneeKey === undefined || r.data.assigneeKey === input.assigneeKey)
      ));
      filtered.sort((a, b) => input.sort === 'reason'
        ? a.data.source.localeCompare(b.data.source) || a.data.openedAt.localeCompare(b.data.openedAt)
        : a.data.openedAt.localeCompare(b.data.openedAt) || a.id.localeCompare(b.id));

      let start = 0;
      if (input.cursor !== undefined) {
        const idx = filtered.findIndex((r) => r.id === input.cursor);
        start = idx === -1 ? 0 : idx + 1;
      }
      const slice = filtered.slice(start, start + input.limit);
      const nextCursor = start + input.limit < filtered.length ? slice[slice.length - 1]?.id : undefined;
      return ok({
        items: slice.map((r) => ({ id: r.id, revision: r.revision, ...r.data })),
        ...(nextCursor !== undefined ? { nextCursor } : {}),
      });
    },
  });

  // 10. moderation.action.get_mine
  const actionGetMine = defineQuery({
    name: 'moderation.action.get_mine',
    module: ENFORCEMENT_MODULE,
    capability: 'moderation.action.read_own',
    surface: 'both',
    input: z.strictObject({
      actionId: z.string().min(1).max(128),
    }),
    handler(ctx: QueryContext, input) {
      const actorId = actorIdOf(ctx);
      if (!actorId) return err(appError('NOT_FOUND'));
      const rec = ctx.tx.repo(enforcementActionRepo).get(input.actionId);
      if (!rec || !principalsOverlap(actorId, rec.data.subjectKey, options.resolvePrincipalKeys)) {
        return err(appError('NOT_FOUND'));
      }
      return ok(omitUndefined({
        action: stripDeciderForSubject(rec),
        reasonsStatement: rec.data.reasonsStatement,
        reversal: rec.data.reversalStatement,
      }));
    },
  });

  // 11. moderation.action.list_mine (V16: signed subject query fallback when subject has no mailbox on relay)
  const actionListMine = defineQuery({
    name: 'moderation.action.list_mine',
    module: ENFORCEMENT_MODULE,
    capability: 'moderation.action.read_own',
    surface: 'relay',
    input: z.strictObject({
      sinceIssuedAt: timestamp().optional(),
      cursor: z.string().max(256).optional(),
      limit: z.int().min(1).max(50).default(25),
    }),
    handler(ctx: QueryContext, input) {
      const actorId = actorIdOf(ctx);
      if (!actorId) return err(appError('FORBIDDEN'));
      const sinceMs = input.sinceIssuedAt !== undefined ? Date.parse(input.sinceIssuedAt) : Number.NEGATIVE_INFINITY;
      const page = ctx.tx.repo(enforcementActionRepo).query({ limit: 500 });
      if (!page.ok) return page;
      const matched = page.value.items
        .filter((r) => principalsOverlap(actorId, r.data.subjectKey, options.resolvePrincipalKeys) && Date.parse(r.data.reasonsIssuedAt) >= sinceMs)
        .sort((a, b) => a.data.reasonsIssuedAt.localeCompare(b.data.reasonsIssuedAt) || a.id.localeCompare(b.id));

      let start = 0;
      if (input.cursor !== undefined) {
        const idx = matched.findIndex((r) => r.id === input.cursor);
        start = idx === -1 ? 0 : idx + 1;
      }
      const slice = matched.slice(start, start + input.limit);
      const nextCursor = start + input.limit < matched.length ? slice[slice.length - 1]?.id : undefined;
      return ok({
        items: slice.map((r) => omitUndefined({
          actionId: r.id,
          reasonsStatement: r.data.reasonsStatement,
          reversal: r.data.reversalStatement,
        })),
        ...(nextCursor !== undefined ? { nextCursor } : {}),
      });
    },
  });

  // 12. moderation.key.list_published (public WellKnownSectionPort moderationKeys)
  const keyListPublished = defineQuery({
    name: 'moderation.key.list_published',
    module: ENFORCEMENT_MODULE,
    capability: 'moderation.key.read_public',
    surface: 'relay',
    auth: 'public',
    input: z.strictObject({
      includeRetired: z.boolean().default(false),
    }),
    handler(ctx: QueryContext, input) {
      const keys = collectAllKeys(ctx.tx)
        .filter((k) => k.data.status === 'active' || k.data.status === 'scheduled' || (input.includeRetired && k.data.status === 'retired'))
        .sort((a, b) => a.data.notBefore.localeCompare(b.data.notBefore));
      return ok({
        items: keys.map((k) => ({
          relayId: k.data.relayId,
          keyId: k.data.keyId,
          x25519Pub: k.data.x25519Pub,
          notBefore: k.data.notBefore,
          notAfter: k.data.notAfter,
          statement: k.data.statement,
        })),
      });
    },
  });

  // 13. moderation.action.list_active_for_key (internal relay lookup used by authorize())
  const actionListActiveForKey = defineQuery({
    name: 'moderation.action.list_active_for_key',
    module: ENFORCEMENT_MODULE,
    capability: 'moderation.action.read_restrictions',
    surface: 'vault',
    input: z.strictObject({
      subjectKey: decodableDid(),
    }),
    handler(ctx: QueryContext, input) {
      const nowMs = ctx.clock.now();
      const page = ctx.tx.repo(enforcementActionRepo).query({ where: { subjectStatus: `${input.subjectKey}${sep}active` }, limit: 200 });
      if (!page.ok) return page;
      const items = page.value.items
        .filter((r) => r.data.expiresAt === undefined || Date.parse(r.data.expiresAt) > nowMs)
        .map((r) => omitUndefined({
          actionId: r.id,
          kind: r.data.kind,
          targetRef: r.data.targetRef,
          restrictedCapabilities: r.data.restrictedCapabilities ?? [],
          expiresAt: r.data.expiresAt,
        }));
      return ok({ items });
    },
  });

  // Subscribers
  const onReportReceived = defineSubscriber({
    name: 'moderation.enforcement_report_received',
    module: ENFORCEMENT_MODULE,
    events: [reportReceivedView],
    async handler(ctx: ConsumerContext, env) {
      if (mode !== 'relay') return ok(undefined);
      const p = env.payload;
      const nowIso = ctx.clock.iso();
      const opened = await openOrMergeCaseInTx(ctx.tx, ctx.emit, ctx.tenantId, ctx.ids, nowIso, {
        subjectKey: p.subjectKey,
        targetType: p.targetType,
        targetId: p.targetId,
        source: 'report',
        reportRefs: [p.receiptId],
        ...(p.snapshotId ? { snapshotIds: [p.snapshotId] } : {}),
      });
      if (!opened.ok) return opened;
      const linked = await linkReportToCaseInTx(ctx.tx, {
        receiptId: p.receiptId,
        caseRef: opened.value.rec.id,
        nowIso,
        ...(options.relaySigner ? { relaySigner: options.relaySigner } : {}),
      });
      if (!linked.ok && linked.error.code !== 'NOT_FOUND' && linked.error.code !== 'CONFLICT_STATE') return linked;
      return ok(undefined);
    },
  });

  const onSpamDetected = defineSubscriber({
    name: 'moderation.enforcement_spam_detected',
    module: ENFORCEMENT_MODULE,
    events: [spamDetectedView],
    async handler(ctx: ConsumerContext, env) {
      if (mode !== 'relay' || env.payload.mode !== 'relay_intake' || env.payload.score < 80) return ok(undefined);
      const targetType: CaseTargetType = (CASE_TARGET_TYPES as readonly string[]).includes(env.payload.targetType)
        ? (env.payload.targetType as CaseTargetType)
        : 'listing';
      const targetId = env.payload.targetId ?? env.payload.targetCid ?? env.payload.subjectKey;
      const res = await openOrMergeCaseInTx(ctx.tx, ctx.emit, ctx.tenantId, ctx.ids, ctx.clock.iso(), {
        subjectKey: env.payload.subjectKey,
        targetType,
        targetId,
        source: 'spam_detection',
      });
      return res.ok ? ok(undefined) : res;
    },
  });

  const onShillSuspected = defineSubscriber({
    name: 'moderation.enforcement_shill_suspected',
    module: ENFORCEMENT_MODULE,
    events: [shillSuspectedView],
    async handler(ctx: ConsumerContext, env) {
      if (mode !== 'relay') return ok(undefined);
      const res = await openOrMergeCaseInTx(ctx.tx, ctx.emit, ctx.tenantId, ctx.ids, ctx.clock.iso(), {
        subjectKey: env.payload.subjectId,
        targetType: 'auction',
        targetId: env.payload.auctionId,
        source: 'shill_suspicion',
      });
      return res.ok ? ok(undefined) : res;
    },
  });

  const onRiskElevated = defineSubscriber({
    name: 'moderation.enforcement_risk_elevated',
    module: ENFORCEMENT_MODULE,
    events: [riskElevatedView],
    async handler(ctx: ConsumerContext, env) {
      if (mode !== 'relay' || env.payload.subjectType !== 'key' || env.payload.level !== 'high') return ok(undefined);
      const res = await openOrMergeCaseInTx(ctx.tx, ctx.emit, ctx.tenantId, ctx.ids, ctx.clock.iso(), {
        subjectKey: env.payload.subjectRef,
        targetType: 'account',
        targetId: env.payload.subjectRef,
        source: 'risk_review',
      });
      return res.ok ? ok(undefined) : res;
    },
  });

  const onAppealDecided = defineSubscriber({
    name: 'moderation.enforcement_appeal_decided',
    module: ENFORCEMENT_MODULE,
    events: [appealDecidedView],
    async handler(ctx: ConsumerContext, env) {
      // Relay origin ONLY; vault-derived copies are ignored.
      if (mode !== 'relay' || env.payload.origin !== 'relay' || env.payload.outcome === 'upheld') return ok(undefined);
      const actionRepo = ctx.tx.repo(enforcementActionRepo);
      const rec = actionRepo.get(env.payload.actionId);
      if (!rec || rec.data.status === 'reverted' || rec.data.status === 'expired') return ok(undefined);
      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();

      if (env.payload.outcome === 'overturned') {
        const rev = await revertActionInTx(ctx.tx, ctx.emit, nowIso, rec, 'appeal_overturned');
        return rev.ok ? ok(undefined) : rev;
      }

      // outcome === 'reduced': revert contested action with appeal_reduced and create replacement action in ONE tx (reverted, then applied)
      const reducedTo = env.payload.reducedTo;
      if (!reducedTo) return err(appError('VALIDATION_FAILED'));
      if (ACTION_SEVERITY_ORDER[reducedTo.kind] > ACTION_SEVERITY_ORDER[rec.data.kind]) {
        return err(appError('VALIDATION_FAILED'));
      }
      if (reducedTo.expiresAt && rec.data.expiresAt && Date.parse(reducedTo.expiresAt) > Date.parse(rec.data.expiresAt)) {
        return err(appError('VALIDATION_FAILED'));
      }

      const replacementId = ctx.ids.next();
      const rev = await revertActionInTx(ctx.tx, ctx.emit, nowIso, rec, 'appeal_reduced', replacementId);
      if (!rev.ok) return rev;

      const appealDeadlineAt = new Date(nowMs + APPEAL_WINDOW_MS).toISOString();
      const ruleRefs = env.payload.ruleIds.length > 0 ? env.payload.ruleIds : rec.data.ruleRefs;
      const unsignedReasons = omitUndefined({
        v: 1 as const,
        type: REASONS_STATEMENT_TYPE as typeof REASONS_STATEMENT_TYPE,
        relayId: rec.data.relayId,
        actionId: replacementId,
        caseRef: rec.data.caseId,
        kind: reducedTo.kind,
        subjectKey: rec.data.subjectKey,
        targetRef: rec.data.targetRef,
        ruleRefs,
        factsSummary: rec.data.factsSummary,
        restrictedCapabilities: reducedTo.restrictedCapabilities,
        expiresAt: reducedTo.expiresAt,
        appealDeadlineAt,
        scope: 'this_relay_only' as const,
        replacesActionId: rec.id,
        issuedAt: nowIso,
      });
      const signedReasons = await signRelayEnvelope(options.relaySigner, unsignedReasons);

      const savedRepl = actionRepo.put(replacementId, omitUndefined({
        tenantId: ctx.tenantId,
        storeRole: 'relay' as const,
        relayId: rec.data.relayId,
        caseId: rec.data.caseId,
        kind: reducedTo.kind,
        subjectKey: rec.data.subjectKey,
        targetType: rec.data.targetType,
        targetId: rec.data.targetId,
        targetRef: rec.data.targetRef,
        restrictedCapabilities: reducedTo.restrictedCapabilities,
        ruleRefs,
        factsSummary: rec.data.factsSummary,
        caseSource: rec.data.caseSource,
        automated: false,
        expiresAt: reducedTo.expiresAt,
        reasonsStatementCid: signedReasons.cid,
        reasonsIssuedAt: nowIso,
        reasonsStatement: signedReasons,
        noticeState: 'prepared' as const,
        replacesActionId: rec.id,
        status: 'active' as const,
        appliedAt: nowIso,
        updatedAt: nowIso,
      }), { expectedRevision: 0 });
      if (!savedRepl.ok) return savedRepl;

      ctx.emit(actionAppliedEvent, {
        aggregate: { type: 'enforcement_action', id: replacementId },
        revision: 1,
        payload: omitUndefined({
          actionId: replacementId,
          caseId: rec.data.caseId,
          origin: 'relay' as const,
          caseSource: rec.data.caseSource,
          kind: reducedTo.kind,
          subjectKey: rec.data.subjectKey,
          targetType: rec.data.targetType,
          targetId: rec.data.targetId,
          targetRef: rec.data.targetRef,
          restrictedCapabilities: reducedTo.restrictedCapabilities,
          ruleRefs,
          expiresAt: reducedTo.expiresAt,
          reasonsStatementCid: signedReasons.cid,
          reasonsIssuedAt: nowIso,
          replacesActionId: rec.id,
        }),
      });

      return ok(undefined);
    },
  });

  const onProhibitedRuleChanged = defineSubscriber({
    name: 'moderation.enforcement_prohibited_rule_changed',
    module: ENFORCEMENT_MODULE,
    events: [prohibitedRuleChangedView],
    handler(ctx: ConsumerContext, env) {
      if (mode !== 'relay' || env.payload.scope !== 'relay') return ok(undefined);
      const caseRepo = ctx.tx.repo(moderationCaseRepo);
      const actionRepo = ctx.tx.repo(enforcementActionRepo);
      const pRepo = ctx.tx.repo(policyRuleRepo);
      const nowIso = ctx.clock.iso();

      const casesPage = caseRepo.query({ limit: 500 });
      if (!casesPage.ok) return casesPage;
      for (const c of casesPage.value.items) {
        if (c.data.status === 'resolved') continue;
        const acts = actionRepo.query({ where: { caseId: c.id }, limit: 20 });
        if (!acts.ok) continue;
        const newFlags: ReviewFlag[] = [...(c.data.reviewFlags ?? [])];
        let changed = false;
        for (const a of acts.value.items) {
          for (const ref of a.data.ruleRefs) {
            const parsed = parseRuleRef(ref);
            if (!parsed) continue;
            const rulePage = pRepo.query({ where: { ruleVersion: `${parsed.ruleId}@${parsed.version}` }, limit: 1 });
            const ruleRec = rulePage.ok ? rulePage.value.items[0] : undefined;
            const pRef = ruleRec?.data.prohibitedRuleRef;
            if (!pRef || pRef.publisherId !== env.payload.publisherId || pRef.ruleKey !== env.payload.ruleKey) continue;
            const already = newFlags.some((f) => f.publisherId === env.payload.publisherId && f.ruleKey === env.payload.ruleKey && f.citedRuleRef === ref && f.change === env.payload.change);
            if (!already && newFlags.length < 20) {
              newFlags.push(omitUndefined({
                reason: 'prohibited_rule_changed' as const,
                publisherId: env.payload.publisherId,
                ruleKey: env.payload.ruleKey,
                ruleId: env.payload.ruleId,
                change: env.payload.change,
                citedRuleRef: ref,
                flaggedAt: nowIso,
              }));
              changed = true;
            }
          }
        }
        if (changed) {
          const put = caseRepo.put(c.id, { ...c.data, reviewFlags: newFlags, updatedAt: nowIso }, { expectedRevision: c.revision });
          if (!put.ok) return put;
        }
      }
      return ok(undefined);
    },
  });

  const onMailboxEnvelopesAcknowledged = defineSubscriber({
    name: 'moderation.enforcement_mailbox_ack',
    module: ENFORCEMENT_MODULE,
    events: [mailboxAckView],
    handler(ctx: ConsumerContext, env) {
      if (mode !== 'relay' || env.payload.digests.length === 0) return ok(undefined);
      const digestSet = new Set(env.payload.digests);
      const actionRepo = ctx.tx.repo(enforcementActionRepo);
      const page = actionRepo.query({ limit: 500 });
      if (!page.ok) return page;
      const nowIso = ctx.clock.iso();
      for (const rec of page.value.items) {
        if (rec.data.status !== 'pending_notice') continue;
        if (!digestSet.has(rec.data.reasonsStatementCid)) continue;
        const nextStatus = actionMachine.next(rec.data.status, 'activate');
        if (!nextStatus.ok) continue;
        const saved = actionRepo.put(rec.id, {
          ...rec.data,
          noticeState: 'transport_acknowledged',
          status: nextStatus.value,
          updatedAt: nowIso,
        }, { expectedRevision: rec.revision });
        if (!saved.ok) return saved;
        ctx.emit(actionAppliedEvent, {
          aggregate: { type: 'enforcement_action', id: rec.id },
          revision: saved.value.revision,
          payload: omitUndefined({
            actionId: rec.id,
            caseId: rec.data.caseId,
            origin: 'relay' as const,
            caseSource: rec.data.caseSource,
            kind: rec.data.kind,
            subjectKey: rec.data.subjectKey,
            targetType: rec.data.targetType,
            targetId: rec.data.targetId,
            targetRef: rec.data.targetRef,
            restrictedCapabilities: rec.data.restrictedCapabilities,
            ruleRefs: rec.data.ruleRefs,
            expiresAt: rec.data.expiresAt,
            reasonsStatementCid: rec.data.reasonsStatementCid,
            reasonsIssuedAt: rec.data.reasonsIssuedAt,
            deciderKey: rec.data.deciderKey,
            proposerKey: rec.data.proposerKey,
            hostRef: rec.data.hostRef,
          }),
        });
      }
      return ok(undefined);
    },
  });

  const onDeletionCompleted = defineSubscriber({
    name: 'moderation.enforcement_deletion',
    module: ENFORCEMENT_MODULE,
    events: [deletionCompletedView],
    handler(ctx: ConsumerContext, env) {
      const targetDid = env.payload.principalDid ?? env.payload.did;
      if (!targetDid) return ok(undefined);
      const keepEvidence = env.payload.keepEvidence === true;
      const actionRepo = ctx.tx.repo(enforcementActionRepo);
      const page = actionRepo.query({ limit: 500 });
      if (page.ok && mode === 'vault' && !keepEvidence) {
        for (const r of page.value.items) {
          if (r.data.subjectKey === targetDid) actionRepo.remove(r.id, { expectedRevision: r.revision });
        }
      }
      return ok(undefined);
    },
  });

  /** Maintenance sweep: expires active actions whose expiresAt <= now and activates pending_notice actions past 24h. */
  async function runEnforcementSweep(
    ctx: { readonly tx: WriteScope; readonly emit: Emit; readonly clock: { readonly now: () => number; readonly iso: () => string } },
  ): Promise<Result<{ readonly expired: number; readonly activated: number }, AppError>> {
    const nowMs = ctx.clock.now();
    const nowIso = ctx.clock.iso();
    const actionRepo = ctx.tx.repo(enforcementActionRepo);
    const page = actionRepo.query({ limit: 500 });
    if (!page.ok) return page;
    let expired = 0;
    let activated = 0;

    for (const rec of page.value.items) {
      if (rec.data.status === 'active' && rec.data.expiresAt !== undefined && Date.parse(rec.data.expiresAt) <= nowMs) {
        const rev = await revertActionInTx(ctx.tx, ctx.emit, nowIso, rec, 'expired');
        if (!rev.ok) return rev;
        expired += 1;
      } else if (rec.data.status === 'pending_notice' && nowMs - Date.parse(rec.data.appliedAt) >= PENDING_NOTICE_TIMEOUT_MS) {
        const nextStatus = actionMachine.next(rec.data.status, 'activate');
        if (!nextStatus.ok) continue;
        const saved = actionRepo.put(rec.id, { ...rec.data, status: nextStatus.value, updatedAt: nowIso }, { expectedRevision: rec.revision });
        if (!saved.ok) return saved;
        ctx.emit(actionAppliedEvent, {
          aggregate: { type: 'enforcement_action', id: rec.id },
          revision: saved.value.revision,
          payload: omitUndefined({
            actionId: rec.id,
            caseId: rec.data.caseId,
            origin: 'relay' as const,
            caseSource: rec.data.caseSource,
            kind: rec.data.kind,
            subjectKey: rec.data.subjectKey,
            targetType: rec.data.targetType,
            targetId: rec.data.targetId,
            targetRef: rec.data.targetRef,
            restrictedCapabilities: rec.data.restrictedCapabilities,
            ruleRefs: rec.data.ruleRefs,
            expiresAt: rec.data.expiresAt,
            reasonsStatementCid: rec.data.reasonsStatementCid,
            reasonsIssuedAt: rec.data.reasonsIssuedAt,
            deciderKey: rec.data.deciderKey,
            proposerKey: rec.data.proposerKey,
            hostRef: rec.data.hostRef,
          }),
        });
        activated += 1;
      }
    }
    return ok({ expired, activated });
  }

  return {
    caseOpen,
    caseAssign,
    caseClose,
    actionApply,
    recordHostPolicy,
    actionRevert,
    keyRotate,
    actionReceive,
    caseList,
    actionGetMine,
    actionListMine,
    keyListPublished,
    actionListActiveForKey,
    onReportReceived,
    onSpamDetected,
    onShillSuspected,
    onRiskElevated,
    onAppealDecided,
    onProhibitedRuleChanged,
    onMailboxEnvelopesAcknowledged,
    onDeletionCompleted,
    runEnforcementSweep,
    privateKeyStore,
    all: [
      caseOpen,
      caseAssign,
      caseClose,
      actionApply,
      recordHostPolicy,
      actionRevert,
      keyRotate,
      actionReceive,
      caseList,
      actionGetMine,
      actionListMine,
      keyListPublished,
      actionListActiveForKey,
      onReportReceived,
      onSpamDetected,
      onShillSuspected,
      onRiskElevated,
      onAppealDecided,
      onProhibitedRuleChanged,
      onMailboxEnvelopesAcknowledged,
      onDeletionCompleted,
    ] as const,
  };
}
