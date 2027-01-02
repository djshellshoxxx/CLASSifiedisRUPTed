// F12.S01.M03 (PS-092) Moderation appeals: 30-day relay-clock window, strict principal-level
// reviewer independence (decider, proposer, subject, and case reporters excluded), relay-only
// signed statements (reviewer anonymity), moot closure on revert/expiry, and EVT-9 vault derivation.
import {
  appError, boundedString, defineCommand, defineErrors, defineEvent, defineMachine, defineQuery, defineRepo,
  defineSubscriber, decodableDid, err, intakeQuarantineSchema, ok, timestamp, uuidv7String, z,
  type AppError, type CommandContext, type ConsumerContext, type MetricsRegistry, type QueryContext, type ReadScope,
  type Result, type StoredRecord, type WriteScope,
} from '@classrup/kernel';
import {
  decodeBase64url, ed25519VerifyStrict, encodeBase64url, jcs, publicKeyFromDid, sha256, sha256Base64url,
  type StatementSigner,
} from '@classrup/security';
import { readReportLedgerForCase } from '../flags/index.ts';
import { POLICY_ACTION_KINDS, RULE_REF_RE, checkCitableInStore, type PolicyActionKind } from '../../policy/abuse/index.ts';
import {
  ACTION_SEVERITY_ORDER, APPEAL_WINDOW_MS, enforcementActionRepo, isProtectedCapability, principalsOverlap,
  type PrincipalKeySetResolver,
} from '../../policy/enforcement/index.ts';

export const APPEALS_MODULE = 'F12.S01.M03';
export const APPEAL_STATEMENT_TYPE = 'classrup.moderation.appeal/v1';
export const APPEAL_WITHDRAWAL_TYPE = 'classrup.moderation.appealwithdrawal/v1';
export const APPEAL_RECEIPT_TYPE = 'classrup.moderation.appealreceipt/v1';
export const APPEAL_STATUS_TYPE = 'classrup.moderation.appealstatus/v1';
export const APPEAL_DECISION_TYPE = 'classrup.moderation.appealdecision/v1';
export const APPEAL_MOOT_TYPE = 'classrup.moderation.appealmoot/v1';

const DAY_MS = 86_400_000;
export const APPEAL_ESCALATION_MS = 10 * DAY_MS;
export const APPEAL_DECISION_TARGET_MS = 14 * DAY_MS;
export const MAX_ATTACHMENTS = 3;
export const MAX_REASSIGN_COUNT = 10;

const encoder = new TextEncoder();
const HEX64_RE = /^[0-9a-f]{64}$/;

export const appealErrors = defineErrors({
  MODERATION_APPEAL_WINDOW_CLOSED: { status: 409, retryable: false },
  MODERATION_APPEAL_DUPLICATE: { status: 409, retryable: false },
  MODERATION_APPEAL_REVIEWER_CONFLICT: { status: 409, retryable: false },
});

export const APPEAL_STATUSES = ['filed', 'awaiting_reviewer', 'in_review', 'decided', 'withdrawn', 'moot'] as const;
export type AppealStatus = (typeof APPEAL_STATUSES)[number];

export const APPEAL_VAULT_STATUSES = ['filed', 'under_review', 'decided', 'withdrawn', 'moot'] as const;
export type AppealVaultStatus = (typeof APPEAL_VAULT_STATUSES)[number];

export const APPEAL_OUTCOMES = ['upheld', 'overturned', 'reduced', 'moot'] as const;
export type AppealOutcome = (typeof APPEAL_OUTCOMES)[number];

export const APPEAL_DECIDED_OUTCOMES = ['upheld', 'overturned', 'reduced'] as const;
export type AppealDecidedOutcome = (typeof APPEAL_DECIDED_OUTCOMES)[number];

export const APPEAL_MOOT_REASONS = ['action_reverted', 'action_expired'] as const;
export type AppealMootReason = (typeof APPEAL_MOOT_REASONS)[number];

export const APPEAL_SYNC_STATES = ['local_committed', 'prepared', 'transport_acknowledged', 'peer_accepted'] as const;
export type AppealSyncState = (typeof APPEAL_SYNC_STATES)[number];

export const REASSIGN_REASONS = ['reviewer_unavailable', 'reviewer_role_lost', 'escalation'] as const;
export type ReassignReason = (typeof REASSIGN_REASONS)[number];

// ---------------------------------------------------------------------------------------------- state machines

export type AppealRelayEvent = 'assign' | 'queue' | 'unassign' | 'decide' | 'withdraw' | 'moot';
export const appealRelayMachine = defineMachine<AppealStatus, AppealRelayEvent>({
  initial: 'filed',
  terminal: ['decided', 'withdrawn', 'moot'],
  transitions: [
    { from: 'filed', to: 'in_review', on: 'assign' },
    { from: 'filed', to: 'awaiting_reviewer', on: 'queue' },
    { from: 'awaiting_reviewer', to: 'in_review', on: 'assign' },
    { from: 'in_review', to: 'awaiting_reviewer', on: 'unassign' },
    { from: 'in_review', to: 'decided', on: 'decide' },
    { from: 'filed', to: 'withdrawn', on: 'withdraw' },
    { from: 'awaiting_reviewer', to: 'withdrawn', on: 'withdraw' },
    { from: 'in_review', to: 'withdrawn', on: 'withdraw' },
    { from: 'filed', to: 'moot', on: 'moot' },
    { from: 'awaiting_reviewer', to: 'moot', on: 'moot' },
    { from: 'in_review', to: 'moot', on: 'moot' },
  ],
});

export type AppealVaultEvent = 'status_update' | 'decide' | 'moot' | 'withdraw';
export const appealVaultMachine = defineMachine<AppealVaultStatus, AppealVaultEvent>({
  initial: 'filed',
  terminal: ['decided', 'withdrawn', 'moot'],
  transitions: [
    { from: 'filed', to: 'under_review', on: 'status_update' },
    { from: 'under_review', to: 'under_review', on: 'status_update' },
    { from: 'filed', to: 'decided', on: 'decide' },
    { from: 'under_review', to: 'decided', on: 'decide' },
    { from: 'filed', to: 'moot', on: 'moot' },
    { from: 'under_review', to: 'moot', on: 'moot' },
    { from: 'filed', to: 'withdrawn', on: 'withdraw' },
    { from: 'under_review', to: 'withdrawn', on: 'withdraw' },
  ],
});

export type AppealSyncEvent = 'prepare' | 'transport_ack' | 'peer_ack';
export const appealSyncMachine = defineMachine<AppealSyncState, AppealSyncEvent>({
  initial: 'local_committed',
  terminal: ['peer_accepted'],
  transitions: [
    { from: 'local_committed', to: 'prepared', on: 'prepare' },
    { from: 'prepared', to: 'transport_acknowledged', on: 'transport_ack' },
    { from: 'transport_acknowledged', to: 'peer_accepted', on: 'peer_ack' },
  ],
});

// ---------------------------------------------------------------------------------------------- schemas & repos

export const reducedToSchema = z.strictObject({
  kind: z.enum(POLICY_ACTION_KINDS),
  expiresAt: timestamp().optional(),
  restrictedCapabilities: z.array(z.string().min(1).max(128)).min(1).max(20).optional(),
});
export type ReducedTo = z.output<typeof reducedToSchema>;

export const appealStatementSchema = z.strictObject({
  v: z.literal(1).default(1),
  type: z.literal(APPEAL_STATEMENT_TYPE),
  appealId: z.string().min(1).max(128),
  relayId: decodableDid(),
  actionId: z.string().min(1).max(128),
  appellantKey: decodableDid(),
  reasonsStatementCid: z.string().min(1).max(200),
  statement: boundedString({ min: 20, max: 2000 }),
  attachmentHashes: z.array(z.string().regex(HEX64_RE)).max(MAX_ATTACHMENTS).default([]),
  createdAt: timestamp(),
});
export type AppealStatementPayload = z.output<typeof appealStatementSchema>;

export const appealWithdrawalStatementSchema = z.strictObject({
  v: z.literal(1).default(1),
  type: z.literal(APPEAL_WITHDRAWAL_TYPE),
  appealId: z.string().min(1).max(128),
  relayId: decodableDid(),
  actionId: z.string().min(1).max(128),
  appellantKey: decodableDid(),
  withdrawnAt: timestamp(),
});
export type AppealWithdrawalPayload = z.output<typeof appealWithdrawalStatementSchema>;

export const appealReceiptSchema = z.strictObject({
  v: z.literal(1).default(1),
  type: z.literal(APPEAL_RECEIPT_TYPE),
  relayId: decodableDid(),
  appealId: z.string().min(1).max(128),
  receiptId: z.string().min(1).max(128),
  statementDigest: z.string().regex(HEX64_RE),
  relaySeq: z.int().min(1),
  relayReceivedAt: timestamp(),
  cid: z.string().min(1).max(200),
  sig: z.string().min(1).max(200),
});
export type AppealReceiptStatement = z.output<typeof appealReceiptSchema>;

/** Relay-signed status statement: NEVER contains reviewerKey. */
export const appealStatusStatementSchema = z.strictObject({
  v: z.literal(1).default(1),
  type: z.literal(APPEAL_STATUS_TYPE),
  relayId: decodableDid(),
  appealId: z.string().min(1).max(128),
  status: z.enum(['awaiting_reviewer', 'in_review']),
  updatedAt: timestamp(),
  cid: z.string().min(1).max(200),
  sig: z.string().min(1).max(200),
});
export type AppealStatusStatement = z.output<typeof appealStatusStatementSchema>;

/** Relay-signed decision statement: signed by relay key ONLY, NEVER contains reviewerKey. */
export const appealDecisionStatementSchema = z.strictObject({
  v: z.literal(1).default(1),
  type: z.literal(APPEAL_DECISION_TYPE),
  relayId: decodableDid(),
  appealId: z.string().min(1).max(128),
  actionId: z.string().min(1).max(128),
  outcome: z.enum(APPEAL_DECIDED_OUTCOMES),
  reducedTo: reducedToSchema.optional(),
  reasons: boundedString({ min: 50, max: 2000 }),
  ruleIds: z.array(z.string().regex(RULE_REF_RE)).min(1).max(5),
  decidedAt: timestamp(),
  cid: z.string().min(1).max(200),
  sig: z.string().min(1).max(200),
});
export type AppealDecisionStatement = z.output<typeof appealDecisionStatementSchema>;

/** Relay-signed moot closure statement: NEVER labelled overturned and NEVER emits decided. */
export const appealMootStatementSchema = z.strictObject({
  v: z.literal(1).default(1),
  type: z.literal(APPEAL_MOOT_TYPE),
  relayId: decodableDid(),
  appealId: z.string().min(1).max(128),
  actionId: z.string().min(1).max(128),
  mootReason: z.enum(APPEAL_MOOT_REASONS),
  closedAt: timestamp(),
  cid: z.string().min(1).max(200),
  sig: z.string().min(1).max(200),
});
export type AppealMootStatement = z.output<typeof appealMootStatementSchema>;

export const appealRecordSchema = z.strictObject({
  tenantId: z.string().min(1).max(128),
  storeRole: z.enum(['relay', 'vault']),
  relayId: decodableDid(),
  actionId: z.string().min(1).max(128),
  caseId: z.string().max(128).optional(),
  appellantKey: z.string().min(1).max(128),
  statement: boundedString({ min: 20, max: 2000 }),
  statementHash: z.string().regex(HEX64_RE),
  attachmentHashes: z.array(z.string().regex(HEX64_RE)).max(MAX_ATTACHMENTS),
  reasonsStatementCid: z.string().min(1).max(200),
  reasonsIssuedAt: timestamp(),
  deadlineAt: timestamp(),
  statementDigest: z.string().regex(HEX64_RE),
  relayReceivedAt: timestamp().optional(),
  receiptId: z.string().max(128).optional(),
  status: z.enum(['filed', 'awaiting_reviewer', 'in_review', 'under_review', 'decided', 'withdrawn', 'moot']),
  mootReason: z.enum(APPEAL_MOOT_REASONS).optional(),
  /** Relay copy ONLY; NEVER serialized in vault copy, statements, or events. */
  reviewerKey: decodableDid().optional(),
  reassignCount: z.int().min(0).max(MAX_REASSIGN_COUNT),
  outcome: z.enum(APPEAL_OUTCOMES).optional(),
  reducedTo: reducedToSchema.optional(),
  decisionReasons: boundedString({ min: 50, max: 2000 }).optional(),
  decisionRuleIds: z.array(z.string().regex(RULE_REF_RE)).max(5).optional(),
  decisionStatementCid: z.string().max(200).optional(),
  mootNoticeCid: z.string().max(200).optional(),
  receiptStatement: appealReceiptSchema.optional(),
  statusStatement: appealStatusStatementSchema.optional(),
  decisionStatement: appealDecisionStatementSchema.optional(),
  mootStatement: appealMootStatementSchema.optional(),
  syncState: z.enum(APPEAL_SYNC_STATES).optional(),
  assignedAt: timestamp().optional(),
  createdAt: timestamp(),
  updatedAt: timestamp(),
});
export type AppealRecord = z.output<typeof appealRecordSchema>;

export const appealRepo = defineRepo({
  type: 'moderation.appeal',
  schema: appealRecordSchema,
  indexes: {
    actionId: (d) => d.actionId,
    status: (d) => d.status,
    deadlineAt: (d) => d.deadlineAt,
    reviewer: (d) => d.reviewerKey ?? null,
  },
});

/** Cached metadata about contested actions populated from moderation.action.applied (or read from enforcementActionRepo). */
export const appealActionMetaSchema = z.strictObject({
  tenantId: z.string().min(1).max(128),
  actionId: z.string().min(1).max(128),
  caseId: z.string().min(1).max(128),
  relayId: decodableDid().optional(),
  kind: z.enum(POLICY_ACTION_KINDS),
  subjectKey: decodableDid(),
  deciderKey: decodableDid().optional(),
  proposerKey: decodableDid().optional(),
  restrictedCapabilities: z.array(z.string()).optional(),
  expiresAt: timestamp().optional(),
  reasonsStatementCid: z.string().min(1).max(200),
  reasonsIssuedAt: timestamp(),
  deadlineAt: timestamp(),
});
export type AppealActionMetaRecord = z.output<typeof appealActionMetaSchema>;

export const appealActionMetaRepo = defineRepo({
  type: 'moderation.appeal_action_meta',
  schema: appealActionMetaSchema,
  indexes: {
    subject: (d) => d.subjectKey,
    caseId: (d) => d.caseId,
  },
});

export const appealQuarantineRepo = defineRepo({
  type: 'moderation.appeal_quarantine',
  schema: intakeQuarantineSchema,
  indexes: { at: (d) => d.refusedAt },
});

// ---------------------------------------------------------------------------------------------- events

/** Relay-local P2 event (EVT-8), bound by F18.S02.M02 transparency dimension `appeals_filed`. */
export const appealFiledEvent = defineEvent('moderation.appeal.filed', 1, 'P2', z.strictObject({
  appealId: z.string().min(1).max(128),
  actionId: z.string().min(1).max(128),
  appellantKey: decodableDid(),
  deadlineAt: timestamp(),
  relayReceivedAt: timestamp(),
}));

/**
 * Frozen v1 vocabulary bound by F18.S02.M02 `appeals_decided`.
 * NEVER contains reviewerKey; NEVER emitted on moot closures.
 */
export const appealDecidedEvent = defineEvent('moderation.appeal.decided', 1, 'P2', z.strictObject({
  appealId: z.string().min(1).max(128),
  actionId: z.string().min(1).max(128),
  origin: z.enum(['relay', 'vault']),
  appellantKey: decodableDid(),
  outcome: z.enum(APPEAL_DECIDED_OUTCOMES),
  reducedTo: reducedToSchema.optional(),
  ruleIds: z.array(z.string().regex(RULE_REF_RE)).min(1).max(5),
  decisionStatementCid: z.string().min(1).max(200),
  decidedAt: timestamp(),
}));

// Consumed event views
const actionAppliedView = defineEvent('moderation.action.applied', 1, 'P2', z.object({
  actionId: z.string(),
  caseId: z.string(),
  origin: z.enum(['relay', 'vault']).optional(),
  kind: z.enum(POLICY_ACTION_KINDS),
  subjectKey: z.string(),
  restrictedCapabilities: z.array(z.string()).optional(),
  expiresAt: timestamp().optional(),
  reasonsStatementCid: z.string(),
  reasonsIssuedAt: timestamp(),
  deciderKey: z.string().optional(),
  proposerKey: z.string().optional(),
}));

const actionRevertedView = defineEvent('moderation.action.reverted', 1, 'P2', z.object({
  actionId: z.string(),
  origin: z.enum(['relay', 'vault']).optional(),
  reason: z.enum(['moderator_decision', 'appeal_overturned', 'appeal_reduced', 'error_correction', 'expired']),
}));

const roleRevokedView = defineEvent('security.role.revoked', 1, 'P2', z.object({
  did: z.string().optional(),
  subjectDid: z.string().optional(),
  role: z.string(),
}));

const deletionCompletedView = defineEvent('privacy.deletion.completed', 1, 'P2', z.object({
  principalDid: z.string().optional(),
  did: z.string().optional(),
  keepEvidence: z.boolean().optional(),
  pseudonym: z.string().optional(),
}));

// ---------------------------------------------------------------------------------------------- crypto & independence helpers

const HEX_CHARS: readonly string[] = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += HEX_CHARS[bytes[i] ?? 0];
  return out;
}

function digestHex(value: unknown): string {
  return bytesToHex(sha256(encoder.encode(jcs(value))));
}

function digestCid(value: unknown): string {
  return `sha256-${sha256Base64url(encoder.encode(jcs(value)))}`;
}

function omitUndefined<T extends object>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
}

function verifyDidSig(signerDid: string, sigB64: string, unsignedPayload: Record<string, unknown>): boolean {
  try {
    const pub = publicKeyFromDid(signerDid);
    const sigBytes = decodeBase64url(sigB64, 64);
    if (sigBytes.length !== 64) return false;
    return ed25519VerifyStrict(sigBytes, encoder.encode(jcs(unsignedPayload)), pub);
  } catch {
    return false;
  }
}

async function signRelayStatement<T extends Record<string, unknown>>(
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

function verifyRelayStatement(statement: { readonly relayId: string; readonly cid: string; readonly sig: string; readonly [k: string]: unknown }, expectedRelayDid: string): boolean {
  if (statement.relayId !== expectedRelayDid) return false;
  const { sig, ...withCid } = statement;
  const { cid, ...unsigned } = withCid;
  if (digestCid(unsigned) !== cid) return false;
  return verifyDidSig(expectedRelayDid, sig, withCid);
}

export interface ContestedActionContext {
  readonly actionId: string;
  readonly caseId: string;
  readonly relayId?: string;
  readonly kind: PolicyActionKind;
  readonly subjectKey: string;
  readonly deciderKey?: string;
  readonly proposerKey?: string;
  readonly restrictedCapabilities?: readonly string[];
  readonly expiresAt?: string;
  readonly reasonsStatementCid: string;
  readonly reasonsIssuedAt: string;
  readonly deadlineAt: string;
}

function resolveActionContext(tx: ReadScope, actionId: string): ContestedActionContext | undefined {
  const meta = tx.repo(appealActionMetaRepo).get(actionId);
  if (meta) return meta.data;
  const actionRec = tx.repo(enforcementActionRepo).get(actionId);
  if (!actionRec) return undefined;
  const d = actionRec.data;
  const deadlineAt = new Date(Date.parse(d.reasonsIssuedAt) + APPEAL_WINDOW_MS).toISOString();
  return omitUndefined({
    actionId: actionRec.id,
    caseId: d.caseId,
    relayId: d.relayId,
    kind: d.kind,
    subjectKey: d.subjectKey,
    deciderKey: d.deciderKey,
    proposerKey: d.proposerKey,
    restrictedCapabilities: d.restrictedCapabilities,
    expiresAt: d.expiresAt,
    reasonsStatementCid: d.reasonsStatementCid,
    reasonsIssuedAt: d.reasonsIssuedAt,
    deadlineAt,
  });
}

/**
 * Enforces F12.S01.M03 V05 reviewer independence by principal (never single-key only):
 * Reviewer principal MUST differ from:
 * 1. Original deciderKey principal (original actor cannot decide appeal!)
 * 2. Host-policy proposerKey principal (when set)
 * 3. Action subjectKey / appellantKey principal
 * 4. Every reporterKey principal linked to the action's case in F12.S01.M01 report ledger!
 */
export function checkReviewerIndependence(
  tx: ReadScope,
  reviewerKey: string,
  action: ContestedActionContext,
  resolveKeySet?: PrincipalKeySetResolver,
): Result<true, AppError> {
  if (principalsOverlap(reviewerKey, action.subjectKey, resolveKeySet)) {
    return err(appealErrors.make('MODERATION_APPEAL_REVIEWER_CONFLICT', { params: { conflict: 'subject' } }));
  }
  if (action.deciderKey && principalsOverlap(reviewerKey, action.deciderKey, resolveKeySet)) {
    return err(appealErrors.make('MODERATION_APPEAL_REVIEWER_CONFLICT', { params: { conflict: 'decider' } }));
  }
  if (action.proposerKey && principalsOverlap(reviewerKey, action.proposerKey, resolveKeySet)) {
    return err(appealErrors.make('MODERATION_APPEAL_REVIEWER_CONFLICT', { params: { conflict: 'proposer' } }));
  }
  const ledger = readReportLedgerForCase(tx, action.caseId);
  for (const entry of ledger) {
    if (principalsOverlap(reviewerKey, entry.reporterKey, resolveKeySet)) {
      return err(appealErrors.make('MODERATION_APPEAL_REVIEWER_CONFLICT', { params: { conflict: 'reporter' } }));
    }
  }
  return ok(true);
}

/** Validates V08: reducedTo is never more severe, longer, or broader than contested action and protects appeal/read/privacy caps. */
export function validateReducedTo(reducedTo: ReducedTo, contested: ContestedActionContext): Result<true, AppError> {
  if (ACTION_SEVERITY_ORDER[reducedTo.kind] > ACTION_SEVERITY_ORDER[contested.kind]) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'reducedTo.kind', code: 'MORE_SEVERE' }] }));
  }
  if (contested.expiresAt !== undefined) {
    if (reducedTo.expiresAt === undefined || Date.parse(reducedTo.expiresAt) > Date.parse(contested.expiresAt)) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'reducedTo.expiresAt', code: 'LATER_EXPIRY' }] }));
    }
  }
  if (reducedTo.restrictedCapabilities !== undefined) {
    for (const cap of reducedTo.restrictedCapabilities) {
      if (isProtectedCapability(cap)) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'reducedTo.restrictedCapabilities', code: 'PROTECTED_CAPABILITY' }] }));
      }
      if (contested.kind === 'restrict_feature' && contested.restrictedCapabilities && !contested.restrictedCapabilities.includes(cap)) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'reducedTo.restrictedCapabilities', code: 'CAPABILITY_NOT_SUBSET' }] }));
      }
    }
  }
  return ok(true);
}

function stripReviewerForAppellant(rec: StoredRecord<AppealRecord>) {
  const { reviewerKey: _rk, ...safe } = rec.data;
  return { id: rec.id, revision: rec.revision, ...safe };
}

// ---------------------------------------------------------------------------------------------- options & ports

export interface AppealsOptions {
  readonly mode?: 'relay' | 'vault';
  readonly principalKey?: string;
  readonly relayId?: string;
  readonly relaySigner?: StatementSigner;
  readonly appellantSigner?: StatementSigner;
  /** F07.S02.M01 principal key-set resolver for V05 conflict-of-interest checks. */
  readonly resolvePrincipalKeys?: PrincipalKeySetResolver;
  /** Returns active relay moderator DIDs eligible for automatic reviewer assignment. */
  readonly listRelayModerators?: () => readonly string[];
  /** Optional relay rate-limit check (5/day, 20/30d per key). */
  readonly checkAppealRateLimit?: (appellantKey: string) => { readonly allowed: boolean; readonly retryAfterMs?: number };
  /** Optional relay audit callback recording reviewer assignment/reassignment/decision (relay audit log only). */
  readonly onReviewerAudit?: (entry: { readonly appealId: string; readonly reviewerKey: string; readonly action: 'assigned' | 'reassigned' | 'decided'; readonly at: string }) => void;
  /** Optional relay mailbox queue hook for status/decision/moot statements to appellant. */
  readonly queueAppellantStatement?: (appellantKey: string, statement: AppealStatusStatement | AppealDecisionStatement | AppealMootStatement) => void;
  readonly metrics?: MetricsRegistry;
}

export const APPEALS_ROLES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'moderation.appeal.file': ['principal', 'member'],
  'moderation.appeal.receive': ['member', 'principal', 'anonymous'],
  'moderation.appeal.decide': ['moderator'],
  'moderation.appeal.reassign': ['operator', 'system'],
  'moderation.appeal.withdraw': ['principal', 'member'],
  'moderation.appeal.receive_relay_statement': ['principal', 'member'],
  'moderation.appeal.read_own': ['principal', 'member'],
  'moderation.appeal.read_status_own': ['member', 'principal'],
  'moderation.appeal.read_queue': ['moderator', 'operator'],
});

function actorIdOf(ctx: { readonly actor: { readonly kind: string } }): string | undefined {
  return 'id' in ctx.actor ? (ctx.actor as { readonly id: string }).id : undefined;
}

function actorRolesOf(ctx: { readonly actor: { readonly kind: string; readonly roles?: readonly string[] } }): readonly string[] {
  return ctx.actor.roles ?? [];
}

function isOperatorOrSystem(ctx: { readonly actor: { readonly kind: string; readonly roles?: readonly string[] } }): boolean {
  return ctx.actor.kind === 'operator' || ctx.actor.kind === 'system' || actorRolesOf(ctx).includes('operator');
}

function isModeratorOrOperator(ctx: { readonly actor: { readonly kind: string; readonly roles?: readonly string[] } }): boolean {
  return isOperatorOrSystem(ctx) || actorRolesOf(ctx).includes('moderator');
}

// ---------------------------------------------------------------------------------------------- definitions

export function appealsDefinitions(options: AppealsOptions = {}) {
  const mode = options.mode ?? 'relay';
  let relaySeqCounter = 0;

  const appealsCounter = options.metrics?.counter({ name: 'classrup_moderation_appeals_total', help: 'Moderation appeals by outcome.', labels: ['outcome'] });
  const reassignmentsCounter = options.metrics?.counter({ name: 'classrup_moderation_appeal_reassignments_total', help: 'Appeal reassignments by reason.', labels: ['outcome'] });

  function pickIndependentReviewer(
    tx: ReadScope,
    action: ContestedActionContext,
    excludeKey?: string,
  ): string | undefined {
    const candidates = options.listRelayModerators?.() ?? [];
    for (const candidate of candidates) {
      if (excludeKey && principalsOverlap(candidate, excludeKey, options.resolvePrincipalKeys)) continue;
      if (checkReviewerIndependence(tx, candidate, action, options.resolvePrincipalKeys).ok) {
        return candidate;
      }
    }
    return undefined;
  }

  // 1. moderation.appeal.file (vault-local statement creation)
  const file = defineCommand({
    name: 'moderation.appeal.file',
    module: APPEALS_MODULE,
    capability: 'moderation.appeal.file',
    surface: 'vault',
    deliveryEligible: true,
    idempotent: true,
    input: z.strictObject({
      actionId: uuidv7String(),
      relayId: decodableDid(),
      reasonsStatementCid: z.string().min(1).max(200),
      statement: boundedString({ min: 20, max: 2000 }),
      attachmentHashes: z.array(z.string().regex(HEX64_RE)).max(MAX_ATTACHMENTS).optional(),
    }),
    output: z.strictObject({
      appealId: z.string(),
      deadlineAt: timestamp(),
      syncState: z.literal('local_committed'),
      revision: z.literal(1),
    }),
    async handler(ctx: CommandContext, input) {
      const actorId = actorIdOf(ctx);
      if (!actorId || (options.principalKey && actorId !== options.principalKey)) return err(appError('FORBIDDEN'));
      if (input.statement.trim().length === 0) return err(appError('VALIDATION_FAILED', { fields: [{ path: 'statement', code: 'EMPTY' }] }));

      // V02: verified statement of reasons must exist and appellant must be subject
      const actionCtx = resolveActionContext(ctx.tx, input.actionId);
      if (!actionCtx || actionCtx.reasonsStatementCid !== input.reasonsStatementCid) {
        return err(appError('NOT_FOUND'));
      }
      if (!principalsOverlap(actorId, actionCtx.subjectKey, options.resolvePrincipalKeys)) {
        return err(appError('FORBIDDEN'));
      }

      // V04: one appeal per action
      const repo = ctx.tx.repo(appealRepo);
      const dup = repo.query({ where: { actionId: input.actionId }, limit: 1 });
      if (!dup.ok) return dup;
      if (dup.value.items[0]) {
        return err(appealErrors.make('MODERATION_APPEAL_DUPLICATE', { params: { appealId: dup.value.items[0].id } }));
      }

      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      if (nowMs > Date.parse(actionCtx.deadlineAt)) {
        return err(appealErrors.make('MODERATION_APPEAL_WINDOW_CLOSED', { params: { deadlineAt: actionCtx.deadlineAt } }));
      }

      const appealId = ctx.ids.next();
      const attachmentHashes = input.attachmentHashes ?? [];
      const stmtPayload: AppealStatementPayload = {
        v: 1,
        type: APPEAL_STATEMENT_TYPE,
        appealId,
        relayId: input.relayId,
        actionId: input.actionId,
        appellantKey: actorId,
        reasonsStatementCid: input.reasonsStatementCid,
        statement: input.statement,
        attachmentHashes,
        createdAt: nowIso,
      };
      const statementDigest = digestHex(stmtPayload);
      const statementHash = digestHex(input.statement.trim());

      const saved = repo.put(appealId, {
        tenantId: ctx.tenantId,
        storeRole: 'vault',
        relayId: input.relayId,
        actionId: input.actionId,
        caseId: actionCtx.caseId,
        appellantKey: actorId,
        statement: input.statement,
        statementHash,
        attachmentHashes,
        reasonsStatementCid: input.reasonsStatementCid,
        reasonsIssuedAt: actionCtx.reasonsIssuedAt,
        deadlineAt: actionCtx.deadlineAt,
        statementDigest,
        status: 'filed',
        reassignCount: 0,
        syncState: 'local_committed',
        createdAt: nowIso,
        updatedAt: nowIso,
      }, { expectedRevision: 0 });
      if (!saved.ok) return saved;

      const sig = options.appellantSigner
        ? encodeBase64url(await options.appellantSigner.sign(encoder.encode(jcs(stmtPayload))))
        : encodeBase64url(new Uint8Array(64));
      ctx.tx.sync.enqueue(input.relayId, {
        cid: digestCid(stmtPayload),
        type: APPEAL_STATEMENT_TYPE,
        statement: stmtPayload,
        signature: sig,
      });

      return ok({
        appealId,
        deadlineAt: actionCtx.deadlineAt,
        syncState: 'local_committed' as const,
        revision: 1 as const,
      });
    },
  });

  // 2. moderation.appeal.receive (relay intake of appeal/v1 or appealwithdrawal/v1; stays allowed while suspended!)
  const receive = defineCommand({
    name: 'moderation.appeal.receive',
    module: APPEALS_MODULE,
    capability: 'moderation.appeal.receive',
    surface: 'relay',
    idempotent: true,
    input: z.strictObject({
      statement: z.union([appealStatementSchema, appealWithdrawalStatementSchema]),
      signature: z.string().min(1).max(200),
    }),
    output: z.strictObject({
      receiptId: z.string(),
      receipt: appealReceiptSchema,
      status: z.enum(APPEAL_STATUSES),
    }),
    async handler(ctx: CommandContext, input) {
      const stmt = input.statement;
      const expectedRelay = options.relayId ?? options.relaySigner?.principal;

      // V09: signed relayId must equal receiving relay DID
      if (expectedRelay !== undefined && stmt.relayId !== expectedRelay) {
        return err(appError('FORBIDDEN', { params: { reason: 'RELAY_BINDING_MISMATCH' } }));
      }

      // V07: signature must verify strictly against appellantKey
      if (!verifyDidSig(stmt.appellantKey, input.signature, stmt)) {
        return err(appError('FORBIDDEN', { params: { reason: 'INVALID_APPELLANT_SIGNATURE' } }));
      }

      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      const repo = ctx.tx.repo(appealRepo);

      // Handle appealwithdrawal/v1
      if (stmt.type === APPEAL_WITHDRAWAL_TYPE) {
        const rec = repo.get(stmt.appealId);
        if (!rec || rec.data.appellantKey !== stmt.appellantKey) return err(appError('NOT_FOUND'));
        const nextStatus = appealRelayMachine.next(rec.data.status as AppealStatus, 'withdraw');
        if (!nextStatus.ok) return nextStatus;

        const saved = repo.put(rec.id, omitUndefined({
          ...rec.data,
          status: nextStatus.value,
          reviewerKey: undefined,
          updatedAt: nowIso,
        }), { expectedRevision: rec.revision });
        if (!saved.ok) return saved;

        relaySeqCounter += 1;
        const receiptId = ctx.ids.next();
        const signedReceipt = await signRelayStatement(options.relaySigner, {
          v: 1 as const,
          type: APPEAL_RECEIPT_TYPE as typeof APPEAL_RECEIPT_TYPE,
          relayId: stmt.relayId,
          appealId: rec.id,
          receiptId,
          statementDigest: digestHex(stmt),
          relaySeq: relaySeqCounter,
          relayReceivedAt: nowIso,
        });
        appealsCounter?.inc({ outcome: 'withdrawn' });
        return ok({ receiptId, receipt: signedReceipt, status: nextStatus.value });
      }

      // Handle appeal/v1
      if (stmt.statement.trim().length === 0) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'statement', code: 'EMPTY' }] }));
      }

      const statementDigest = digestHex(stmt);

      // V10: dedupe on appealId for life of appeal (same digest returns stored receipt EVEN after 30-day window!)
      const existingById = repo.get(stmt.appealId);
      if (existingById) {
        if (existingById.data.statementDigest !== statementDigest) {
          return err(appError('IDEMPOTENCY_KEY_REUSED'));
        }
        if (existingById.data.receiptId && existingById.data.receiptStatement) {
          return ok({
            receiptId: existingById.data.receiptId,
            receipt: existingById.data.receiptStatement,
            status: existingById.data.status as AppealStatus,
          });
        }
      }

      // V02: action must exist and appellantKey must match action subjectKey
      const actionCtx = resolveActionContext(ctx.tx, stmt.actionId);
      if (!actionCtx || actionCtx.reasonsStatementCid !== stmt.reasonsStatementCid) {
        return err(appError('NOT_FOUND'));
      }
      if (!principalsOverlap(stmt.appellantKey, actionCtx.subjectKey, options.resolvePrincipalKeys)) {
        return err(appError('FORBIDDEN'));
      }

      // V04: no appeal with a different appealId exists for this action
      const existingForAction = repo.query({ where: { actionId: stmt.actionId }, limit: 1 });
      if (!existingForAction.ok) return existingForAction;
      if (existingForAction.value.items[0] && existingForAction.value.items[0].id !== stmt.appealId) {
        return err(appealErrors.make('MODERATION_APPEAL_DUPLICATE', { params: { appealId: existingForAction.value.items[0].id } }));
      }

      // V03: relay receive time <= deadlineAt (reasonsIssuedAt + 30 days on relay clock; appellant createdAt is IGNORED!)
      if (nowMs > Date.parse(actionCtx.deadlineAt)) {
        return err(appealErrors.make('MODERATION_APPEAL_WINDOW_CLOSED', { params: { deadlineAt: actionCtx.deadlineAt } }));
      }

      // Rate limit check (5/day, 20/30d per key)
      if (options.checkAppealRateLimit) {
        const rate = options.checkAppealRateLimit(stmt.appellantKey);
        if (!rate.allowed) {
          return err(appError('RATE_LIMITED', rate.retryAfterMs !== undefined ? { retryAfterMs: rate.retryAfterMs } : undefined));
        }
      }

      // Reject duplicate statement text by hash from same appellant (abuse control)
      const statementHash = digestHex(stmt.statement.trim());
      const allAppeals = repo.query({ limit: 500 });
      if (allAppeals.ok && allAppeals.value.items.some((r) => r.data.appellantKey === stmt.appellantKey && r.data.statementHash === statementHash)) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'statement', code: 'DUPLICATE_STATEMENT' }] }));
      }

      // Automatic assignment of an independent reviewer (V05)
      const assignedReviewer = pickIndependentReviewer(ctx.tx, actionCtx);
      const status: AppealStatus = assignedReviewer ? 'in_review' : 'awaiting_reviewer';

      relaySeqCounter += 1;
      const receiptId = ctx.ids.next();
      const signedReceipt = await signRelayStatement(options.relaySigner, {
        v: 1 as const,
        type: APPEAL_RECEIPT_TYPE as typeof APPEAL_RECEIPT_TYPE,
        relayId: stmt.relayId,
        appealId: stmt.appealId,
        receiptId,
        statementDigest,
        relaySeq: relaySeqCounter,
        relayReceivedAt: nowIso,
      });

      const signedStatus = await signRelayStatement(options.relaySigner, {
        v: 1 as const,
        type: APPEAL_STATUS_TYPE as typeof APPEAL_STATUS_TYPE,
        relayId: stmt.relayId,
        appealId: stmt.appealId,
        status: status as 'awaiting_reviewer' | 'in_review',
        updatedAt: nowIso,
      });

      const saved = repo.put(stmt.appealId, omitUndefined({
        tenantId: ctx.tenantId,
        storeRole: 'relay' as const,
        relayId: stmt.relayId,
        actionId: stmt.actionId,
        caseId: actionCtx.caseId,
        appellantKey: stmt.appellantKey,
        statement: stmt.statement,
        statementHash,
        attachmentHashes: [...stmt.attachmentHashes],
        reasonsStatementCid: stmt.reasonsStatementCid,
        reasonsIssuedAt: actionCtx.reasonsIssuedAt,
        deadlineAt: actionCtx.deadlineAt,
        statementDigest,
        relayReceivedAt: nowIso,
        receiptId,
        status,
        reviewerKey: assignedReviewer,
        reassignCount: 0,
        receiptStatement: signedReceipt,
        statusStatement: signedStatus,
        assignedAt: assignedReviewer ? nowIso : undefined,
        createdAt: stmt.createdAt,
        updatedAt: nowIso,
      }), { expectedRevision: 0 });
      if (!saved.ok) return saved;

      if (assignedReviewer) {
        options.onReviewerAudit?.({ appealId: stmt.appealId, reviewerKey: assignedReviewer, action: 'assigned', at: nowIso });
      }
      options.queueAppellantStatement?.(stmt.appellantKey, signedStatus);

      ctx.emit(appealFiledEvent, {
        aggregate: { type: 'moderation_appeal', id: stmt.appealId },
        revision: 1,
        payload: {
          appealId: stmt.appealId,
          actionId: stmt.actionId,
          appellantKey: stmt.appellantKey,
          deadlineAt: actionCtx.deadlineAt,
          relayReceivedAt: nowIso,
        },
      });

      appealsCounter?.inc({ outcome: 'filed' });
      return ok({ receiptId, receipt: signedReceipt, status });
    },
  });

  // 3. moderation.appeal.decide (relay command; distinct independent reviewer ONLY!)
  const decide = defineCommand({
    name: 'moderation.appeal.decide',
    module: APPEALS_MODULE,
    capability: 'moderation.appeal.decide',
    surface: 'relay',
    idempotent: true,
    input: z.strictObject({
      appealId: z.string().min(1).max(128),
      expectedRevision: z.int().min(1),
      outcome: z.enum(APPEAL_DECIDED_OUTCOMES),
      reasons: boundedString({ min: 50, max: 2000 }),
      ruleIds: z.array(z.string().regex(RULE_REF_RE)).min(1).max(5),
      reducedTo: reducedToSchema.optional(),
    }),
    output: z.strictObject({
      appealId: z.string(),
      revision: z.int().min(1),
      decisionStatementCid: z.string(),
    }),
    async handler(ctx: CommandContext, input) {
      const reviewerId = actorIdOf(ctx);
      if (!reviewerId || !isModeratorOrOperator(ctx)) return err(appError('FORBIDDEN'));

      const repo = ctx.tx.repo(appealRepo);
      const rec = repo.get(input.appealId);
      if (!rec) return err(appError('NOT_FOUND'));
      if (rec.revision !== input.expectedRevision) return err(appError('CONFLICT_REVISION', { params: { currentRevision: rec.revision } }));

      const nextStatus = appealRelayMachine.next(rec.data.status as AppealStatus, 'decide');
      if (!nextStatus.ok) return nextStatus;

      const actionCtx = resolveActionContext(ctx.tx, rec.data.actionId);
      if (!actionCtx) return err(appError('NOT_FOUND'));

      // V05: STRICT reviewer independence — original actor (decider), proposer, subject, and case reporters CANNOT decide!
      const ind = checkReviewerIndependence(ctx.tx, reviewerId, actionCtx, options.resolvePrincipalKeys);
      if (!ind.ok) return ind;

      // Must be the assigned reviewer for this appeal
      if (rec.data.reviewerKey !== reviewerId) {
        return err(appError('FORBIDDEN'));
      }

      // V06: all ruleIds must be citable (in force at decision time)
      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      const citable = checkCitableInStore(ctx.tx, input.ruleIds, nowIso, nowMs);
      if (!citable.ok || citable.value.items.some((i) => !i.citable)) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'ruleIds', code: 'RULE_NOT_CITABLE' }] }));
      }

      // V08: outcome === 'reduced' requires valid reducedTo
      if (input.outcome === 'reduced') {
        if (!input.reducedTo) {
          return err(appError('VALIDATION_FAILED', { fields: [{ path: 'reducedTo', code: 'REQUIRED' }] }));
        }
        const reducedCheck = validateReducedTo(input.reducedTo, actionCtx);
        if (!reducedCheck.ok) return reducedCheck;
      } else if (input.reducedTo !== undefined) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'reducedTo', code: 'UNEXPECTED' }] }));
      }

      // Decision statement signed by RELAY KEY ONLY (never includes reviewerKey!)
      const unsignedDecision = omitUndefined({
        v: 1 as const,
        type: APPEAL_DECISION_TYPE as typeof APPEAL_DECISION_TYPE,
        relayId: rec.data.relayId,
        appealId: rec.id,
        actionId: rec.data.actionId,
        outcome: input.outcome,
        reducedTo: input.reducedTo,
        reasons: input.reasons,
        ruleIds: [...input.ruleIds],
        decidedAt: nowIso,
      });
      const signedDecision = await signRelayStatement(options.relaySigner, unsignedDecision);

      const saved = repo.put(rec.id, omitUndefined({
        ...rec.data,
        status: nextStatus.value,
        outcome: input.outcome,
        reducedTo: input.reducedTo,
        decisionReasons: input.reasons,
        decisionRuleIds: [...input.ruleIds],
        decisionStatementCid: signedDecision.cid,
        decisionStatement: signedDecision,
        updatedAt: nowIso,
      }), { expectedRevision: rec.revision });
      if (!saved.ok) return saved;

      options.onReviewerAudit?.({ appealId: rec.id, reviewerKey: reviewerId, action: 'decided', at: nowIso });
      options.queueAppellantStatement?.(rec.data.appellantKey, signedDecision);

      ctx.emit(appealDecidedEvent, {
        aggregate: { type: 'moderation_appeal', id: rec.id },
        revision: saved.value.revision,
        payload: omitUndefined({
          appealId: rec.id,
          actionId: rec.data.actionId,
          origin: 'relay' as const,
          appellantKey: rec.data.appellantKey,
          outcome: input.outcome,
          reducedTo: input.reducedTo,
          ruleIds: [...input.ruleIds],
          decisionStatementCid: signedDecision.cid,
          decidedAt: nowIso,
        }),
      });

      appealsCounter?.inc({ outcome: input.outcome });
      return ok({
        appealId: saved.value.id,
        revision: saved.value.revision,
        decisionStatementCid: signedDecision.cid,
      });
    },
  });

  // 4. moderation.appeal.reassign
  const reassign = defineCommand({
    name: 'moderation.appeal.reassign',
    module: APPEALS_MODULE,
    capability: 'moderation.appeal.reassign',
    surface: 'relay',
    idempotent: true,
    input: z.strictObject({
      appealId: z.string().min(1).max(128),
      expectedRevision: z.int().min(1),
      reason: z.enum(REASSIGN_REASONS),
      newReviewerKey: decodableDid().optional(),
    }),
    output: z.strictObject({
      appealId: z.string(),
      revision: z.int().min(1),
      status: z.enum(['awaiting_reviewer', 'in_review']),
    }),
    async handler(ctx: CommandContext, input) {
      if (!isOperatorOrSystem(ctx)) return err(appError('FORBIDDEN'));
      const repo = ctx.tx.repo(appealRepo);
      const rec = repo.get(input.appealId);
      if (!rec) return err(appError('NOT_FOUND'));
      if (rec.revision !== input.expectedRevision) return err(appError('CONFLICT_REVISION', { params: { currentRevision: rec.revision } }));

      const currentStatus = rec.data.status as AppealStatus;
      if (currentStatus !== 'in_review' && currentStatus !== 'awaiting_reviewer') {
        return err(appError('CONFLICT_STATE'));
      }
      if (rec.data.reassignCount >= MAX_REASSIGN_COUNT) {
        return err(appError('CONFLICT_STATE', { params: { reason: 'MAX_REASSIGNMENTS_REACHED' } }));
      }

      const actionCtx = resolveActionContext(ctx.tx, rec.data.actionId);
      if (!actionCtx) return err(appError('NOT_FOUND'));

      // Validate named newReviewerKey or auto-pick a fresh independent reviewer
      let nextReviewer: string | undefined;
      if (input.newReviewerKey !== undefined) {
        const ind = checkReviewerIndependence(ctx.tx, input.newReviewerKey, actionCtx, options.resolvePrincipalKeys);
        if (!ind.ok) return ind;
        nextReviewer = input.newReviewerKey;
      } else {
        nextReviewer = pickIndependentReviewer(ctx.tx, actionCtx, rec.data.reviewerKey);
      }

      const nextStatus: 'awaiting_reviewer' | 'in_review' = nextReviewer ? 'in_review' : 'awaiting_reviewer';
      const nowIso = ctx.clock.iso();
      const signedStatus = await signRelayStatement(options.relaySigner, {
        v: 1 as const,
        type: APPEAL_STATUS_TYPE as typeof APPEAL_STATUS_TYPE,
        relayId: rec.data.relayId,
        appealId: rec.id,
        status: nextStatus,
        updatedAt: nowIso,
      });

      const saved = repo.put(rec.id, omitUndefined({
        ...rec.data,
        status: nextStatus,
        reviewerKey: nextReviewer,
        reassignCount: rec.data.reassignCount + 1,
        statusStatement: signedStatus,
        assignedAt: nextReviewer ? nowIso : undefined,
        updatedAt: nowIso,
      }), { expectedRevision: rec.revision });
      if (!saved.ok) return saved;

      if (rec.data.reviewerKey) {
        options.onReviewerAudit?.({ appealId: rec.id, reviewerKey: rec.data.reviewerKey, action: 'reassigned', at: nowIso });
      }
      if (nextReviewer) {
        options.onReviewerAudit?.({ appealId: rec.id, reviewerKey: nextReviewer, action: 'assigned', at: nowIso });
      }
      options.queueAppellantStatement?.(rec.data.appellantKey, signedStatus);
      reassignmentsCounter?.inc({ outcome: input.reason });

      return ok({
        appealId: saved.value.id,
        revision: saved.value.revision,
        status: nextStatus,
      });
    },
  });

  // 5. moderation.appeal.withdraw (vault-local)
  const withdraw = defineCommand({
    name: 'moderation.appeal.withdraw',
    module: APPEALS_MODULE,
    capability: 'moderation.appeal.withdraw',
    surface: 'vault',
    deliveryEligible: true,
    idempotent: true,
    input: z.strictObject({
      appealId: z.string().min(1).max(128),
      expectedRevision: z.int().min(1),
    }),
    output: z.strictObject({
      appealId: z.string(),
      revision: z.int().min(1),
    }),
    async handler(ctx: CommandContext, input) {
      const actorId = actorIdOf(ctx);
      if (!actorId || (options.principalKey && actorId !== options.principalKey)) return err(appError('FORBIDDEN'));
      const repo = ctx.tx.repo(appealRepo);
      const rec = repo.get(input.appealId);
      if (!rec || rec.data.appellantKey !== actorId) return err(appError('NOT_FOUND'));
      if (rec.revision !== input.expectedRevision) return err(appError('CONFLICT_REVISION', { params: { currentRevision: rec.revision } }));

      const st = rec.data.status;
      if (st === 'decided' || st === 'withdrawn' || st === 'moot') return err(appError('CONFLICT_STATE'));

      const nowIso = ctx.clock.iso();
      const saved = repo.put(rec.id, { ...rec.data, status: 'withdrawn', updatedAt: nowIso }, { expectedRevision: rec.revision });
      if (!saved.ok) return saved;

      const withdrawalStmt: AppealWithdrawalPayload = {
        v: 1,
        type: APPEAL_WITHDRAWAL_TYPE,
        appealId: rec.id,
        relayId: rec.data.relayId,
        actionId: rec.data.actionId,
        appellantKey: actorId,
        withdrawnAt: nowIso,
      };
      const sig = options.appellantSigner
        ? encodeBase64url(await options.appellantSigner.sign(encoder.encode(jcs(withdrawalStmt))))
        : encodeBase64url(new Uint8Array(64));
      ctx.tx.sync.enqueue(rec.data.relayId, {
        cid: digestCid(withdrawalStmt),
        type: APPEAL_WITHDRAWAL_TYPE,
        statement: withdrawalStmt,
        signature: sig,
      });

      return ok({ appealId: saved.value.id, revision: saved.value.revision });
    },
  });

  // 6. moderation.appeal.receive_relay_statement (vault-local intake of receipt/status/decision/moot; EVT-9)
  const receiveRelayStatement = defineCommand({
    name: 'moderation.appeal.receive_relay_statement',
    module: APPEALS_MODULE,
    capability: 'moderation.appeal.receive_relay_statement',
    surface: 'vault',
    idempotent: true,
    input: z.strictObject({
      statement: z.union([
        appealReceiptSchema,
        appealStatusStatementSchema,
        appealDecisionStatementSchema,
        appealMootStatementSchema,
      ]),
    }),
    output: z.strictObject({
      appealId: z.string(),
      status: z.enum(['filed', 'awaiting_reviewer', 'in_review', 'under_review', 'decided', 'withdrawn', 'moot']),
      syncState: z.enum(APPEAL_SYNC_STATES),
      outcome: z.enum(APPEAL_OUTCOMES).optional(),
      quarantined: z.boolean(),
    }),
    handler(ctx: CommandContext, input) {
      const actorId = actorIdOf(ctx);
      if (!actorId || (options.principalKey && actorId !== options.principalKey)) return err(appError('FORBIDDEN'));

      const stmt = input.statement;
      const repo = ctx.tx.repo(appealRepo);
      const rec = repo.get(stmt.appealId);
      if (!rec) return err(appError('NOT_FOUND'));
      if (rec.data.appellantKey !== actorId) return err(appError('FORBIDDEN'));

      const nowIso = ctx.clock.iso();
      const validSig = verifyRelayStatement(stmt, rec.data.relayId);
      const receiptDigestOk = stmt.type !== APPEAL_RECEIPT_TYPE || stmt.statementDigest === rec.data.statementDigest;

      if (!validSig || !receiptDigestOk) {
        const qId = digestHex(stmt);
        const qRepo = ctx.tx.repo(appealQuarantineRepo);
        const prev = qRepo.get(qId);
        qRepo.put(qId, {
          operation: 'moderation.appeal.receive_relay_statement',
          reason: !validSig ? 'INVALID_RELAY_SIGNATURE' : 'RECEIPT_DIGEST_MISMATCH',
          refusedAt: nowIso,
        }, { expectedRevision: prev?.revision ?? 0 });
        return ok({
          appealId: rec.id,
          status: rec.data.status,
          syncState: rec.data.syncState ?? 'local_committed',
          ...(rec.data.outcome !== undefined ? { outcome: rec.data.outcome } : {}),
          quarantined: true,
        });
      }

      if (stmt.type === APPEAL_RECEIPT_TYPE) {
        let sync: AppealSyncState = rec.data.syncState ?? 'local_committed';
        if (sync === 'local_committed') {
          const s1 = appealSyncMachine.next(sync, 'prepare');
          if (!s1.ok) return s1;
          sync = s1.value;
        }
        if (sync === 'prepared') {
          const s2 = appealSyncMachine.next(sync, 'transport_ack');
          if (!s2.ok) return s2;
          sync = s2.value;
        }
        if (sync === 'transport_acknowledged') {
          const s3 = appealSyncMachine.next(sync, 'peer_ack');
          if (!s3.ok) return s3;
          sync = s3.value;
        }
        const saved = repo.put(rec.id, {
          ...rec.data,
          syncState: sync,
          receiptId: stmt.receiptId,
          relayReceivedAt: stmt.relayReceivedAt,
          receiptStatement: stmt,
          updatedAt: nowIso,
        }, { expectedRevision: rec.revision });
        if (!saved.ok) return saved;
        return ok({
          appealId: rec.id,
          status: saved.value.data.status,
          syncState: sync,
          ...(saved.value.data.outcome !== undefined ? { outcome: saved.value.data.outcome } : {}),
          quarantined: false,
        });
      }

      if (stmt.type === APPEAL_STATUS_TYPE) {
        const vaultSt = (rec.data.status === 'awaiting_reviewer' || rec.data.status === 'in_review' ? 'under_review' : rec.data.status) as AppealVaultStatus;
        const nextSt = appealVaultMachine.next(vaultSt, 'status_update');
        if (!nextSt.ok) return nextSt;
        const saved = repo.put(rec.id, {
          ...rec.data,
          status: nextSt.value,
          statusStatement: stmt,
          updatedAt: nowIso,
        }, { expectedRevision: rec.revision });
        if (!saved.ok) return saved;
        return ok({
          appealId: rec.id,
          status: nextSt.value,
          syncState: saved.value.data.syncState ?? 'peer_accepted',
          quarantined: false,
        });
      }

      if (stmt.type === APPEAL_MOOT_TYPE) {
        if (rec.data.status === 'moot' && rec.data.mootNoticeCid === stmt.cid) {
          return ok({
            appealId: rec.id,
            status: 'moot' as const,
            syncState: rec.data.syncState ?? 'peer_accepted',
            outcome: 'moot' as const,
            quarantined: false,
          });
        }
        const vaultSt = (rec.data.status === 'awaiting_reviewer' || rec.data.status === 'in_review' ? 'under_review' : rec.data.status) as AppealVaultStatus;
        const nextSt = appealVaultMachine.next(vaultSt, 'moot');
        if (!nextSt.ok) return nextSt;
        const saved = repo.put(rec.id, {
          ...rec.data,
          status: nextSt.value,
          outcome: 'moot',
          mootReason: stmt.mootReason,
          mootNoticeCid: stmt.cid,
          mootStatement: stmt,
          updatedAt: nowIso,
        }, { expectedRevision: rec.revision });
        if (!saved.ok) return saved;
        // Moot closures NEVER emit moderation.appeal.decided!
        return ok({
          appealId: rec.id,
          status: nextSt.value,
          syncState: saved.value.data.syncState ?? 'peer_accepted',
          outcome: 'moot' as const,
          quarantined: false,
        });
      }

      // APPEAL_DECISION_TYPE
      if (rec.data.status === 'decided' && rec.data.decisionStatementCid === stmt.cid) {
        return ok({
          appealId: rec.id,
          status: 'decided' as const,
          syncState: rec.data.syncState ?? 'peer_accepted',
          outcome: rec.data.outcome,
          quarantined: false,
        });
      }
      const vaultSt = (rec.data.status === 'awaiting_reviewer' || rec.data.status === 'in_review' ? 'under_review' : rec.data.status) as AppealVaultStatus;
      const nextSt = appealVaultMachine.next(vaultSt, 'decide');
      if (!nextSt.ok) return nextSt;

      const saved = repo.put(rec.id, omitUndefined({
        ...rec.data,
        status: nextSt.value,
        outcome: stmt.outcome,
        reducedTo: stmt.reducedTo,
        decisionReasons: stmt.reasons,
        decisionRuleIds: stmt.ruleIds,
        decisionStatementCid: stmt.cid,
        decisionStatement: stmt,
        updatedAt: nowIso,
      }), { expectedRevision: rec.revision });
      if (!saved.ok) return saved;

      // Derive local moderation.appeal.decided (EVT-9, actor.kind federated, origin: 'vault')
      ctx.emit(appealDecidedEvent, {
        aggregate: { type: 'moderation_appeal', id: rec.id },
        revision: saved.value.revision,
        federated: { author: stmt.relayId, sig: stmt.sig },
        payload: omitUndefined({
          appealId: rec.id,
          actionId: rec.data.actionId,
          origin: 'vault' as const,
          appellantKey: rec.data.appellantKey,
          outcome: stmt.outcome,
          reducedTo: stmt.reducedTo,
          ruleIds: stmt.ruleIds,
          decisionStatementCid: stmt.cid,
          decidedAt: stmt.decidedAt,
        }),
      });

      return ok({
        appealId: rec.id,
        status: nextSt.value,
        syncState: saved.value.data.syncState ?? 'peer_accepted',
        outcome: stmt.outcome,
        quarantined: false,
      });
    },
  });

  // 7. moderation.appeal.get_mine (vault-local; reviewerKey NEVER included)
  const getMine = defineQuery({
    name: 'moderation.appeal.get_mine',
    module: APPEALS_MODULE,
    capability: 'moderation.appeal.read_own',
    surface: 'vault',
    input: z.strictObject({
      appealId: z.string().min(1).max(128),
    }),
    handler(ctx: QueryContext, input) {
      const actorId = actorIdOf(ctx);
      if (!actorId) return err(appError('NOT_FOUND'));
      const rec = ctx.tx.repo(appealRepo).get(input.appealId);
      if (!rec || rec.data.appellantKey !== actorId) return err(appError('NOT_FOUND'));
      return ok(omitUndefined({
        appeal: stripReviewerForAppellant(rec),
        decisionStatement: rec.data.decisionStatement,
        mootNotice: rec.data.mootStatement,
      }));
    },
  });

  // 8. moderation.appeal.status_for_appellant (relay query; allowed while suspended/restricted; NO reviewer identity!)
  const statusForAppellant = defineQuery({
    name: 'moderation.appeal.status_for_appellant',
    module: APPEALS_MODULE,
    capability: 'moderation.appeal.read_status_own',
    surface: 'relay',
    input: z.strictObject({
      appealId: z.string().min(1).max(128),
    }),
    handler(ctx: QueryContext, input) {
      const actorId = actorIdOf(ctx);
      if (!actorId) return err(appError('NOT_FOUND'));
      const rec = ctx.tx.repo(appealRepo).get(input.appealId);
      if (!rec || !principalsOverlap(actorId, rec.data.appellantKey, options.resolvePrincipalKeys) || !rec.data.receiptStatement) {
        return err(appError('NOT_FOUND'));
      }
      return ok(omitUndefined({
        receipt: rec.data.receiptStatement,
        status: rec.data.statusStatement,
        decision: rec.data.decisionStatement,
        moot: rec.data.mootStatement,
      }));
    },
  });

  // 9. moderation.appeal.list_queue (relay moderators & operators; hides conflicted appeals of reader's principal)
  const listQueue = defineQuery({
    name: 'moderation.appeal.list_queue',
    module: APPEALS_MODULE,
    capability: 'moderation.appeal.read_queue',
    surface: 'relay',
    input: z.strictObject({
      status: z.enum(['awaiting_reviewer', 'in_review']).optional(),
      cursor: z.string().max(256).optional(),
      limit: z.int().min(1).max(50).default(25),
    }),
    handler(ctx: QueryContext, input) {
      const actorId = actorIdOf(ctx);
      if (!actorId || !isModeratorOrOperator(ctx)) return err(appError('FORBIDDEN'));
      const readerIsOp = isOperatorOrSystem(ctx);

      const page = ctx.tx.repo(appealRepo).query({ limit: 500 });
      if (!page.ok) return page;
      const filtered = page.value.items.filter((r) => {
        if (input.status !== undefined) {
          if (r.data.status !== input.status) return false;
        } else if (r.data.status !== 'awaiting_reviewer' && r.data.status !== 'in_review') {
          return false;
        }
        // Hide appeals about decisions of the reader's own principal (unless operator viewing queue).
        if (!readerIsOp) {
          const actionCtx = resolveActionContext(ctx.tx, r.data.actionId);
          if (actionCtx && !checkReviewerIndependence(ctx.tx, actorId, actionCtx, options.resolvePrincipalKeys).ok) {
            return false;
          }
        }
        return true;
      });
      filtered.sort((a, b) => a.data.deadlineAt.localeCompare(b.data.deadlineAt) || a.id.localeCompare(b.id));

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

  // Subscribers
  const onActionApplied = defineSubscriber({
    name: 'moderation.appeals_action_applied',
    module: APPEALS_MODULE,
    events: [actionAppliedView],
    handler(ctx: ConsumerContext, env) {
      const p = env.payload;
      const deadlineAt = new Date(Date.parse(p.reasonsIssuedAt) + APPEAL_WINDOW_MS).toISOString();
      const repo = ctx.tx.repo(appealActionMetaRepo);
      const existing = repo.get(p.actionId);
      const put = repo.put(p.actionId, omitUndefined({
        tenantId: ctx.tenantId,
        actionId: p.actionId,
        caseId: p.caseId,
        kind: p.kind,
        subjectKey: p.subjectKey,
        deciderKey: p.deciderKey,
        proposerKey: p.proposerKey,
        restrictedCapabilities: p.restrictedCapabilities,
        expiresAt: p.expiresAt,
        reasonsStatementCid: p.reasonsStatementCid,
        reasonsIssuedAt: p.reasonsIssuedAt,
        deadlineAt,
      }), { expectedRevision: existing?.revision ?? 0 });
      return put.ok ? ok(undefined) : put;
    },
  });

  const onActionReverted = defineSubscriber({
    name: 'moderation.appeals_action_reverted',
    module: APPEALS_MODULE,
    events: [actionRevertedView],
    async handler(ctx: ConsumerContext, env) {
      if (mode !== 'relay' || env.payload.origin === 'vault') return ok(undefined);
      const r = env.payload.reason;
      // appeal_overturned and appeal_reduced came from this module's decision -> change nothing.
      if (r === 'appeal_overturned' || r === 'appeal_reduced') return ok(undefined);

      const mootReason: AppealMootReason = r === 'expired' ? 'action_expired' : 'action_reverted';
      const repo = ctx.tx.repo(appealRepo);
      const found = repo.query({ where: { actionId: env.payload.actionId }, limit: 1 });
      if (!found.ok) return found;
      const rec = found.value.items[0];
      if (!rec) return ok(undefined);
      const nextStatus = appealRelayMachine.next(rec.data.status as AppealStatus, 'moot');
      if (!nextStatus.ok) return ok(undefined); // already terminal

      const nowIso = ctx.clock.iso();
      const signedMoot = await signRelayStatement(options.relaySigner, {
        v: 1 as const,
        type: APPEAL_MOOT_TYPE as typeof APPEAL_MOOT_TYPE,
        relayId: rec.data.relayId,
        appealId: rec.id,
        actionId: rec.data.actionId,
        mootReason,
        closedAt: nowIso,
      });

      const saved = repo.put(rec.id, omitUndefined({
        ...rec.data,
        status: nextStatus.value,
        outcome: 'moot' as const,
        mootReason,
        reviewerKey: undefined,
        mootNoticeCid: signedMoot.cid,
        mootStatement: signedMoot,
        updatedAt: nowIso,
      }), { expectedRevision: rec.revision });
      if (!saved.ok) return saved;

      options.queueAppellantStatement?.(rec.data.appellantKey, signedMoot);
      appealsCounter?.inc({ outcome: 'moot' });
      // NEVER emit moderation.appeal.decided for moot closures!
      return ok(undefined);
    },
  });

  const onRoleRevoked = defineSubscriber({
    name: 'moderation.appeals_role_revoked',
    module: APPEALS_MODULE,
    events: [roleRevokedView],
    async handler(ctx: ConsumerContext, env) {
      if (mode !== 'relay' || env.payload.role !== 'moderator') return ok(undefined);
      const revokedDid = env.payload.did ?? env.payload.subjectDid;
      if (!revokedDid) return ok(undefined);

      const repo = ctx.tx.repo(appealRepo);
      const assigned = repo.query({ where: { reviewer: revokedDid }, limit: 200 });
      if (!assigned.ok) return assigned;
      const nowIso = ctx.clock.iso();

      for (const rec of assigned.value.items) {
        if (rec.data.status !== 'in_review') continue;
        const actionCtx = resolveActionContext(ctx.tx, rec.data.actionId);
        const nextReviewer = actionCtx ? pickIndependentReviewer(ctx.tx, actionCtx, revokedDid) : undefined;
        const nextStatus: 'awaiting_reviewer' | 'in_review' = nextReviewer ? 'in_review' : 'awaiting_reviewer';
        const signedStatus = await signRelayStatement(options.relaySigner, {
          v: 1 as const,
          type: APPEAL_STATUS_TYPE as typeof APPEAL_STATUS_TYPE,
          relayId: rec.data.relayId,
          appealId: rec.id,
          status: nextStatus,
          updatedAt: nowIso,
        });
        const saved = repo.put(rec.id, omitUndefined({
          ...rec.data,
          status: nextStatus,
          reviewerKey: nextReviewer,
          reassignCount: Math.min(MAX_REASSIGN_COUNT, rec.data.reassignCount + 1),
          statusStatement: signedStatus,
          assignedAt: nextReviewer ? nowIso : undefined,
          updatedAt: nowIso,
        }), { expectedRevision: rec.revision });
        if (!saved.ok) return saved;
        options.onReviewerAudit?.({ appealId: rec.id, reviewerKey: revokedDid, action: 'reassigned', at: nowIso });
        if (nextReviewer) options.onReviewerAudit?.({ appealId: rec.id, reviewerKey: nextReviewer, action: 'assigned', at: nowIso });
        options.queueAppellantStatement?.(rec.data.appellantKey, signedStatus);
        reassignmentsCounter?.inc({ outcome: 'reviewer_role_lost' });
      }
      return ok(undefined);
    },
  });

  const onDeletionCompleted = defineSubscriber({
    name: 'moderation.appeals_deletion',
    module: APPEALS_MODULE,
    events: [deletionCompletedView],
    handler(ctx: ConsumerContext, env) {
      const targetDid = env.payload.principalDid ?? env.payload.did;
      if (!targetDid) return ok(undefined);
      const keepEvidence = env.payload.keepEvidence === true;
      const pseudonym = env.payload.pseudonym ?? 'did:key:pseudonymized';
      const nowIso = ctx.clock.iso();
      const repo = ctx.tx.repo(appealRepo);
      const page = repo.query({ limit: 500 });
      if (!page.ok) return page;
      for (const r of page.value.items) {
        if (r.data.appellantKey !== targetDid) continue;
        if (mode === 'vault' && !keepEvidence) {
          repo.remove(r.id, { expectedRevision: r.revision });
        } else {
          repo.put(r.id, { ...r.data, appellantKey: pseudonym, updatedAt: nowIso }, { expectedRevision: r.revision });
        }
      }
      return ok(undefined);
    },
  });

  /** Day-10 escalation & hourly awaiting_reviewer assignment retry sweep. */
  async function runAppealEscalationSweep(
    ctx: { readonly tx: WriteScope; readonly clock: { readonly now: () => number; readonly iso: () => string } },
  ): Promise<Result<{ readonly escalated: number; readonly assigned: number }, AppError>> {
    const nowMs = ctx.clock.now();
    const nowIso = ctx.clock.iso();
    const repo = ctx.tx.repo(appealRepo);
    const page = repo.query({ limit: 500 });
    if (!page.ok) return page;
    let escalated = 0;
    let assigned = 0;

    for (const rec of page.value.items) {
      const actionCtx = resolveActionContext(ctx.tx, rec.data.actionId);
      if (!actionCtx) continue;

      if (rec.data.status === 'in_review') {
        const sinceMs = Date.parse(rec.data.assignedAt ?? rec.data.relayReceivedAt ?? rec.data.createdAt);
        if (nowMs - sinceMs >= APPEAL_ESCALATION_MS && rec.data.reassignCount < MAX_REASSIGN_COUNT) {
          const nextReviewer = pickIndependentReviewer(ctx.tx, actionCtx, rec.data.reviewerKey);
          const nextStatus: 'awaiting_reviewer' | 'in_review' = nextReviewer ? 'in_review' : 'awaiting_reviewer';
          const signedStatus = await signRelayStatement(options.relaySigner, {
            v: 1 as const,
            type: APPEAL_STATUS_TYPE as typeof APPEAL_STATUS_TYPE,
            relayId: rec.data.relayId,
            appealId: rec.id,
            status: nextStatus,
            updatedAt: nowIso,
          });
          const saved = repo.put(rec.id, omitUndefined({
            ...rec.data,
            status: nextStatus,
            reviewerKey: nextReviewer,
            reassignCount: rec.data.reassignCount + 1,
            statusStatement: signedStatus,
            assignedAt: nextReviewer ? nowIso : undefined,
            updatedAt: nowIso,
          }), { expectedRevision: rec.revision });
          if (!saved.ok) return saved;
          if (rec.data.reviewerKey) {
            options.onReviewerAudit?.({ appealId: rec.id, reviewerKey: rec.data.reviewerKey, action: 'reassigned', at: nowIso });
          }
          if (nextReviewer) {
            options.onReviewerAudit?.({ appealId: rec.id, reviewerKey: nextReviewer, action: 'assigned', at: nowIso });
          }
          options.queueAppellantStatement?.(rec.data.appellantKey, signedStatus);
          reassignmentsCounter?.inc({ outcome: 'escalation' });
          escalated += 1;
        }
      } else if (rec.data.status === 'awaiting_reviewer') {
        const nextReviewer = pickIndependentReviewer(ctx.tx, actionCtx);
        if (nextReviewer) {
          const signedStatus = await signRelayStatement(options.relaySigner, {
            v: 1 as const,
            type: APPEAL_STATUS_TYPE as typeof APPEAL_STATUS_TYPE,
            relayId: rec.data.relayId,
            appealId: rec.id,
            status: 'in_review' as const,
            updatedAt: nowIso,
          });
          const saved = repo.put(rec.id, {
            ...rec.data,
            status: 'in_review',
            reviewerKey: nextReviewer,
            statusStatement: signedStatus,
            assignedAt: nowIso,
            updatedAt: nowIso,
          }, { expectedRevision: rec.revision });
          if (!saved.ok) return saved;
          options.onReviewerAudit?.({ appealId: rec.id, reviewerKey: nextReviewer, action: 'assigned', at: nowIso });
          options.queueAppellantStatement?.(rec.data.appellantKey, signedStatus);
          assigned += 1;
        }
      }
    }
    return ok({ escalated, assigned });
  }

  return {
    file,
    receive,
    decide,
    reassign,
    withdraw,
    receiveRelayStatement,
    getMine,
    statusForAppellant,
    listQueue,
    onActionApplied,
    onActionReverted,
    onRoleRevoked,
    onDeletionCompleted,
    runAppealEscalationSweep,
    all: [
      file,
      receive,
      decide,
      reassign,
      withdraw,
      receiveRelayStatement,
      getMine,
      statusForAppellant,
      listQueue,
      onActionApplied,
      onActionReverted,
      onRoleRevoked,
      onDeletionCompleted,
    ] as const,
  };
}
