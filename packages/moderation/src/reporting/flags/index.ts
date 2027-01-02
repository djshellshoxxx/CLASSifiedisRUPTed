// F12.S01.M01 (PS-094) Local-first reporting, relay report intake/receipts/ledger,
// device-only LocalHide + LocalHidePort, and opt-in signed AdvisorySubscriptions.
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
import {
  EVIDENCE_TARGET_TYPES, P2_TARGET_TYPES, evidenceSnapshotRepo, verifyAuthorEnvelopeSignature,
  type DisclosureMode, type EvidenceTargetType,
} from '../evidence/index.ts';

export const FLAGS_MODULE = 'F12.S01.M01';
export const MAX_REPORT_STATEMENT_BYTES = 524_288; // 512 KiB (V08)
export const MAX_ACTIVE_ADVISORIES = 10_000;
export const REPORT_STATEMENT_TYPE = 'classrup.moderation.report/v1';
export const REPORT_WITHDRAWAL_TYPE = 'classrup.moderation.reportwithdrawal/v1';
export const REPORT_RECEIPT_TYPE = 'classrup.moderation.reportreceipt/v1';
export const REPORT_LINKED_TYPE = 'classrup.moderation.reportlinked/v1';
export const REPORT_OUTCOME_TYPE = 'classrup.moderation.reportoutcome/v1';
export const ADVISORY_TYPE = 'classrup.moderation.advisory/v1';
export const ADVISORY_RETRACTION_TYPE = 'classrup.moderation.advisoryretraction/v1';

const encoder = new TextEncoder();
const HEX64_RE = /^[0-9a-f]{64}$/;
const sep = '\u0001';

export const flagErrors = defineErrors({
  MODERATION_TARGET_UNAVAILABLE: { status: 409, retryable: false },
  MODERATION_REPORT_SELF: { status: 422, retryable: false },
  MODERATION_REPORT_DUPLICATE: { status: 409, retryable: false },
  MODERATION_EVIDENCE_FAILED: { status: 500, retryable: false },
  MODERATION_RELAY_UNKNOWN: { status: 404, retryable: false },
});

/** Frozen v1 12-code taxonomy bound by F18.S02.M02 transparency dimension `reports_received`. */
export const REPORT_REASON_CODES = [
  'spam',
  'scam_fraud',
  'prohibited_item',
  'harassment',
  'hate',
  'sexual_content',
  'violence',
  'counterfeit',
  'privacy_leak',
  'impersonation',
  'minor_safety',
  'other',
] as const;
export type ReportReasonCode = (typeof REPORT_REASON_CODES)[number];

export const REPORT_STATUSES = ['filed', 'linked', 'resolved', 'withdrawn'] as const;
export type ReportStatus = (typeof REPORT_STATUSES)[number];

export const REPORT_OUTCOMES = ['actioned', 'no_action', 'duplicate', 'content_removed_by_owner'] as const;
export type ReportOutcome = (typeof REPORT_OUTCOMES)[number];

export const REPORT_SYNC_STATES = ['local_committed', 'prepared', 'transport_acknowledged', 'peer_accepted'] as const;
export type ReportSyncState = (typeof REPORT_SYNC_STATES)[number];

export const ADVISORY_MODES = ['label', 'hide', 'ignore'] as const;
export type AdvisoryMode = (typeof ADVISORY_MODES)[number];

// ---------------------------------------------------------------------------------------------- ports (N32, LocalHidePort)

/**
 * Declared by F12.S01.M01 and registered by F12.S02.M01 at relay composition (no reverse depends_on edge).
 * F12.S01.M01 and F12.S01.M03 open sealed report/appeal bodies only through this port.
 */
export interface PublishedModerationKeyInfo {
  readonly relayId: string;
  readonly keyId: string;
  readonly x25519Pub: string;
  readonly ed25519Pub?: string;
  readonly notBefore: string;
  readonly notAfter: string;
}

export interface ModerationSealingPort {
  currentKey(atIso?: string): PublishedModerationKeyInfo | undefined;
  validKeyIds(atIso: string): readonly string[];
  open(keyId: string, sealedBody: string, receivedAt: string): Result<Record<string, unknown>, AppError>;
  noteRetention(keyId: string, retainUntilIso: string): void;
}

export interface LocalHideTargetRef {
  readonly type: EvidenceTargetType;
  readonly id: string;
  readonly cid?: string;
}

export interface LocalHideCheckResult {
  readonly hidden: boolean;
  readonly by?: 'local_hide' | 'advisory';
  readonly hideId?: string;
  readonly advisoryCid?: string;
}

export interface LocalHideFilterItem {
  readonly targetRef: LocalHideTargetRef;
  readonly authorDid: string;
}

export interface LocalHideFilterResult {
  readonly visible: readonly number[];
  readonly hiddenCount: number;
  readonly labels: readonly { readonly index: number; readonly advisoryCid: string; readonly label: string }[];
}

/** In-process vault read port behind moderation.localhide.check and moderation.localhide.filter. */
export interface LocalHidePort {
  isHidden(tx: ReadScope, nowMs: number, query: { readonly targetRef?: LocalHideTargetRef; readonly authorDid?: string }): Result<LocalHideCheckResult, AppError>;
  filterHidden(tx: ReadScope, nowMs: number, items: readonly LocalHideFilterItem[]): Result<LocalHideFilterResult, AppError>;
}

// ---------------------------------------------------------------------------------------------- state machines

export type ReportMachineEvent = 'link' | 'resolve' | 'withdraw';
export const reportMachine = defineMachine<ReportStatus, ReportMachineEvent>({
  initial: 'filed',
  terminal: ['resolved', 'withdrawn'],
  transitions: [
    { from: 'filed', to: 'linked', on: 'link' },
    { from: 'filed', to: 'withdrawn', on: 'withdraw' },
    { from: 'linked', to: 'resolved', on: 'resolve' },
    { from: 'linked', to: 'withdrawn', on: 'withdraw' },
    { from: 'filed', to: 'resolved', on: 'resolve' },
  ],
});

export type ReportSyncEvent = 'prepare' | 'transport_ack' | 'peer_ack';
export const reportSyncMachine = defineMachine<ReportSyncState, ReportSyncEvent>({
  initial: 'local_committed',
  terminal: ['peer_accepted'],
  transitions: [
    { from: 'local_committed', to: 'prepared', on: 'prepare' },
    { from: 'prepared', to: 'transport_acknowledged', on: 'transport_ack' },
    { from: 'transport_acknowledged', to: 'peer_accepted', on: 'peer_ack' },
  ],
});

export type LocalHideStatus = 'active' | 'removed';
export type LocalHideEvent = 'remove';
export const localHideMachine = defineMachine<LocalHideStatus, LocalHideEvent>({
  initial: 'active',
  terminal: ['removed'],
  transitions: [{ from: 'active', to: 'removed', on: 'remove' }],
});

// ---------------------------------------------------------------------------------------------- schemas & repos

export const targetRefSchema = z.strictObject({
  type: z.enum(EVIDENCE_TARGET_TYPES),
  id: z.string().min(1).max(128),
  cid: z.string().min(1).max(200).optional(),
});

export const reportHeaderSchema = z.strictObject({
  v: z.literal(1).default(1),
  type: z.literal(REPORT_STATEMENT_TYPE).default(REPORT_STATEMENT_TYPE),
  reportId: z.string().min(1).max(128),
  relayId: decodableDid(),
  moderationKeyId: z.string().min(1).max(200),
  reporterKey: decodableDid(),
  subjectKey: decodableDid(),
  targetType: z.enum(EVIDENCE_TARGET_TYPES),
  targetId: z.string().min(1).max(128),
  targetCid: z.string().min(1).max(200),
  targetRevision: z.int().min(1).default(1),
  reasonCode: z.enum(REPORT_REASON_CODES),
  evidenceSnapshotId: z.string().min(1).max(128),
  snapshotHash: z.string().regex(HEX64_RE),
  disclosure: z.enum(['public_target', 'metadata_only', 'participant_disclosure', 'reporter_claim']),
  messageKeyDisclosed: z.boolean().default(false),
  createdAt: timestamp(),
});
export type ReportHeader = z.output<typeof reportHeaderSchema>;

export const reportReceiptSchema = z.strictObject({
  v: z.literal(1).default(1),
  type: z.literal(REPORT_RECEIPT_TYPE),
  relayId: decodableDid(),
  reportId: z.string().min(1).max(128),
  receiptId: z.string().min(1).max(128),
  statementDigest: z.string().regex(HEX64_RE),
  relaySeq: z.int().min(1),
  relayReceivedAt: timestamp(),
  cid: z.string().min(1).max(200).optional(),
  sig: z.string().min(1).max(200),
});
export type ReportReceiptStatement = z.output<typeof reportReceiptSchema>;

export const reportLinkedSchema = z.strictObject({
  v: z.literal(1).default(1),
  type: z.literal(REPORT_LINKED_TYPE),
  relayId: decodableDid(),
  reportId: z.string().min(1).max(128),
  statementDigest: z.string().regex(HEX64_RE).optional(),
  caseRef: z.string().min(1).max(128),
  linkedAt: timestamp(),
  cid: z.string().min(1).max(200).optional(),
  sig: z.string().min(1).max(200),
});
export type ReportLinkedStatement = z.output<typeof reportLinkedSchema>;

export const reportOutcomeSchema = z.strictObject({
  v: z.literal(1).default(1),
  type: z.literal(REPORT_OUTCOME_TYPE),
  relayId: decodableDid(),
  reportId: z.string().min(1).max(128),
  statementDigest: z.string().regex(HEX64_RE).optional(),
  caseRef: z.string().min(1).max(128).optional(),
  outcome: z.enum(REPORT_OUTCOMES),
  resolvedAt: timestamp(),
  cid: z.string().min(1).max(200).optional(),
  sig: z.string().min(1).max(200),
});
export type ReportOutcomeStatement = z.output<typeof reportOutcomeSchema>;

export const advisoryStatementSchema = z.strictObject({
  v: z.literal(1).default(1),
  type: z.literal(ADVISORY_TYPE),
  advisoryId: z.string().min(1).max(128),
  publisherKey: decodableDid(),
  seq: z.int().min(1),
  targetCid: z.string().min(1).max(200),
  ruleRef: z.string().min(1).max(128),
  advice: z.enum(['label', 'hide_suggested']),
  label: z.string().min(1).max(200).optional(),
  issuedAt: timestamp(),
  expiresAt: timestamp().optional(),
  cid: z.string().min(1).max(200),
  sig: z.string().min(1).max(200),
});
export type AdvisoryStatement = z.output<typeof advisoryStatementSchema>;

export const advisoryRetractionStatementSchema = z.strictObject({
  v: z.literal(1).default(1),
  type: z.literal(ADVISORY_RETRACTION_TYPE),
  publisherKey: decodableDid(),
  seq: z.int().min(1),
  retractsAdvisoryCid: z.string().min(1).max(200),
  reason: z.string().min(1).max(500),
  issuedAt: timestamp(),
  cid: z.string().min(1).max(200),
  sig: z.string().min(1).max(200),
});
export type AdvisoryRetractionStatement = z.output<typeof advisoryRetractionStatementSchema>;

export const reportRecordSchema = z.strictObject({
  tenantId: z.string().min(1).max(128),
  storeRole: z.enum(['vault', 'relay']),
  referenceCode: z.string().min(1).max(32),
  reporterKey: z.string().min(1).max(128),
  relayId: decodableDid(),
  moderationKeyId: z.string().min(1).max(200),
  subjectKey: decodableDid(),
  targetType: z.enum(EVIDENCE_TARGET_TYPES),
  targetId: z.string().min(1).max(128),
  targetCid: z.string().min(1).max(200),
  targetRevision: z.int().min(1),
  reasonCode: z.enum(REPORT_REASON_CODES),
  details: boundedString({ min: 0, max: 1000 }).optional(),
  sealedBody: z.string().optional(),
  evidenceSnapshotId: z.string().min(1).max(128),
  snapshotHash: z.string().regex(HEX64_RE),
  disclosure: z.enum(['public_target', 'metadata_only', 'participant_disclosure', 'reporter_claim']),
  statementDigest: z.string().regex(HEX64_RE),
  syncState: z.enum(REPORT_SYNC_STATES).optional(),
  relayReceivedAt: timestamp().optional(),
  receiptId: z.string().max(128).optional(),
  receiptStatement: reportReceiptSchema.optional(),
  linkedStatement: reportLinkedSchema.optional(),
  outcomeStatement: reportOutcomeSchema.optional(),
  caseRef: z.string().max(128).optional(),
  status: z.enum(REPORT_STATUSES),
  outcome: z.enum(REPORT_OUTCOMES).optional(),
  hideLocally: z.boolean().default(false),
  messageKeyDisclosed: z.boolean().default(false),
  createdAt: timestamp(),
  updatedAt: timestamp(),
});
export type ReportRecord = z.output<typeof reportRecordSchema>;

const openKeyOf = (d: ReportRecord): string | null =>
  d.status === 'filed' || d.status === 'linked'
    ? `${d.reporterKey}${sep}${d.relayId}${sep}${d.targetType}${sep}${d.targetId}${sep}${d.reasonCode}`
    : null;

export const reportRepo = defineRepo({
  type: 'moderation.report',
  schema: reportRecordSchema,
  indexes: {
    openKey: openKeyOf,
    target: (d) => `${d.targetType}${sep}${d.targetId}`,
    caseRef: (d) => d.caseRef ?? null,
    receiptId: (d) => d.receiptId ?? null,
  },
});

export const localHideSchema = z.strictObject({
  tenantId: z.string().min(1).max(128),
  ownerKey: decodableDid(),
  targetRef: targetRefSchema.optional(),
  authorDid: decodableDid().optional(),
  reportId: z.string().max(128).optional(),
  createdAt: timestamp(),
});
export type LocalHideRecord = z.output<typeof localHideSchema>;

export const localHideRepo = defineRepo({
  type: 'moderation.local_hide',
  schema: localHideSchema,
  indexes: {
    target: (d) => (d.targetRef ? `${d.targetRef.type}${sep}${d.targetRef.id}` : null),
    author: (d) => d.authorDid ?? null,
    owner: (d) => d.ownerKey,
    kind: (d) => (d.targetRef ? 'target' : 'author'),
  },
});

export const activeAdvisoryEntrySchema = z.strictObject({
  advisoryCid: z.string().min(1).max(200),
  seq: z.int().min(1),
  targetCid: z.string().min(1).max(200),
  ruleRef: z.string().min(1).max(128),
  label: z.string().min(1).max(200),
  expiresAt: timestamp().optional(),
});
export type ActiveAdvisoryEntry = z.output<typeof activeAdvisoryEntrySchema>;

export const advisorySubscriptionSchema = z.strictObject({
  tenantId: z.string().min(1).max(128),
  ownerKey: decodableDid(),
  publisherKey: decodableDid(),
  mode: z.enum(ADVISORY_MODES),
  lastSeq: z.int().min(0),
  publisherStatus: z.enum(['active', 'revoked', 'unreachable']),
  activeAdvisories: z.array(activeAdvisoryEntrySchema).max(MAX_ACTIVE_ADVISORIES),
  createdAt: timestamp(),
  updatedAt: timestamp(),
});
export type AdvisorySubscriptionRecord = z.output<typeof advisorySubscriptionSchema>;

export const advisorySubscriptionRepo = defineRepo({
  type: 'moderation.advisory_subscription',
  schema: advisorySubscriptionSchema,
  indexes: {
    publisher: (d) => d.publisherKey,
    owner: (d) => d.ownerKey,
    status: (d) => d.publisherStatus,
  },
});

export const reportQuarantineRepo = defineRepo({
  type: 'moderation.report_quarantine',
  schema: intakeQuarantineSchema,
  indexes: { at: (d) => d.refusedAt },
});

// ---------------------------------------------------------------------------------------------- events

/** Vault-local P3 event (EVT-8): NEVER contains reporterKey or details. */
export const reportFiledPayloadSchema = z.strictObject({
  reportId: z.string().min(1).max(128),
  relayId: decodableDid(),
  targetType: z.enum(EVIDENCE_TARGET_TYPES),
  targetId: z.string().min(1).max(128),
  targetCid: z.string().min(1).max(200),
  subjectKey: decodableDid(),
  reasonCode: z.enum(REPORT_REASON_CODES),
  snapshotId: z.string().min(1).max(128),
  snapshotHash: z.string().regex(HEX64_RE),
  disclosure: z.enum(['public_target', 'metadata_only', 'participant_disclosure', 'reporter_claim']),
});
export type ReportFiledPayload = z.output<typeof reportFiledPayloadSchema>;
export const reportFiledEvent = defineEvent('moderation.report.filed', 1, 'P3', reportFiledPayloadSchema);

/** Relay-local P2 event (EVT-8): NEVER contains reporterKey or details; drives F12.S02.M01 case intake. */
export const reportReceivedPayloadSchema = z.strictObject({
  reportId: z.string().min(1).max(128),
  receiptId: z.string().min(1).max(128),
  relayId: decodableDid(),
  targetType: z.enum(EVIDENCE_TARGET_TYPES),
  targetId: z.string().min(1).max(128),
  targetCid: z.string().min(1).max(200),
  subjectKey: decodableDid(),
  reasonCode: z.enum(REPORT_REASON_CODES),
  snapshotId: z.string().min(1).max(128),
  snapshotHash: z.string().regex(HEX64_RE),
  disclosure: z.enum(['public_target', 'metadata_only', 'participant_disclosure', 'reporter_claim']),
  relayReceivedAt: timestamp(),
});
export type ReportReceivedPayload = z.output<typeof reportReceivedPayloadSchema>;
export const reportReceivedEvent = defineEvent('moderation.report.received', 1, 'P2', reportReceivedPayloadSchema);

/** Relay-local in-process P3 event consumed only by F12.S03.M02 bad-faith tracking; minor_safety carries exempt: true. */
export const reportDismissedPayloadSchema = z.strictObject({
  reportId: z.string().min(1).max(128),
  reporterKey: z.string().min(1).max(128),
  relayId: decodableDid(),
  reasonCode: z.enum(REPORT_REASON_CODES),
  caseId: z.string().min(1).max(128),
  exempt: z.boolean(),
});
export type ReportDismissedPayload = z.output<typeof reportDismissedPayloadSchema>;
export const reportDismissedEvent = defineEvent('moderation.report.dismissed', 1, 'P3', reportDismissedPayloadSchema);

// Consumed event views
const caseOpenedView = defineEvent('moderation.case.opened', 1, 'P2', z.object({
  caseId: z.string().min(1),
  reportRefs: z.array(z.string()).default([]),
}));

const caseClosedView = defineEvent('moderation.case.closed', 1, 'P2', z.object({
  caseId: z.string().min(1),
  outcome: z.enum(REPORT_OUTCOMES),
  reportRefs: z.array(z.string()).default([]),
}));

const deletionCompletedView = defineEvent('privacy.deletion.completed', 1, 'P2', z.object({
  principalDid: z.string().optional(),
  did: z.string().optional(),
  keepEvidence: z.boolean().optional(),
  pseudonym: z.string().optional(),
}));

// ---------------------------------------------------------------------------------------------- crypto & signing helpers

const HEX_CHARS: readonly string[] = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += HEX_CHARS[bytes[i] ?? 0];
  return out;
}

function digestValueHex(value: unknown): string {
  return bytesToHex(sha256(encoder.encode(jcs(value))));
}

function digestCid(value: unknown): string {
  return `sha256-${sha256Base64url(encoder.encode(jcs(value)))}`;
}

function omitUndefined<T extends object>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
}

function verifyDidSignature(signerDid: string, sigB64: string, unsignedPayload: Record<string, unknown>): boolean {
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

function verifyRelaySignedStatement(
  statement: Record<string, unknown>,
  expectedRelayDid: string,
): boolean {
  const sig = statement['sig'];
  const relayId = statement['relayId'];
  if (typeof sig !== 'string' || relayId !== expectedRelayDid) return false;
  const { sig: _s, ...withoutSig } = statement;
  if (typeof withoutSig['cid'] === 'string') {
    const { cid, ...unsignedCore } = withoutSig;
    if (digestCid(unsignedCore) !== cid) return false;
  }
  return verifyDidSignature(expectedRelayDid, sig, withoutSig);
}

// ---------------------------------------------------------------------------------------------- in-process helpers (LocalHidePort + ledger + link_case)

function queryLocalHides(tx: ReadScope): StoredRecord<LocalHideRecord>[] {
  const out: StoredRecord<LocalHideRecord>[] = [];
  let cursor: string | undefined;
  do {
    const page = tx.repo(localHideRepo).query({ limit: 500, ...(cursor ? { cursor } : {}) });
    if (!page.ok) break;
    out.push(...page.value.items);
    cursor = page.value.nextCursor;
  } while (cursor);
  return out;
}

function queryActiveSubscriptions(tx: ReadScope): StoredRecord<AdvisorySubscriptionRecord>[] {
  const out: StoredRecord<AdvisorySubscriptionRecord>[] = [];
  let cursor: string | undefined;
  do {
    const page = tx.repo(advisorySubscriptionRepo).query({ where: { status: 'active' }, limit: 500, ...(cursor ? { cursor } : {}) });
    if (!page.ok) break;
    out.push(...page.value.items);
    cursor = page.value.nextCursor;
  } while (cursor);
  return out;
}

function isAdvisoryUnexpired(entry: ActiveAdvisoryEntry, nowMs: number): boolean {
  return entry.expiresAt === undefined || Date.parse(entry.expiresAt) > nowMs;
}

export function createLocalHidePort(): LocalHidePort {
  return {
    isHidden(tx, nowMs, query) {
      if (!query.targetRef && !query.authorDid) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'targetRef', code: 'TARGET_OR_AUTHOR_REQUIRED' }] }));
      }
      if (query.targetRef) {
        const page = tx.repo(localHideRepo).query({ where: { target: `${query.targetRef.type}${sep}${query.targetRef.id}` }, limit: 1 });
        if (!page.ok) return page;
        const hit = page.value.items[0];
        if (hit) return ok({ hidden: true, by: 'local_hide', hideId: hit.id });
      }
      if (query.authorDid) {
        const page = tx.repo(localHideRepo).query({ where: { author: query.authorDid }, limit: 1 });
        if (!page.ok) return page;
        const hit = page.value.items[0];
        if (hit) return ok({ hidden: true, by: 'local_hide', hideId: hit.id });
      }
      if (query.targetRef?.cid) {
        const subs = queryActiveSubscriptions(tx);
        for (const sub of subs) {
          if (sub.data.mode !== 'hide') continue;
          const adv = sub.data.activeAdvisories.find(
            (a) => a.targetCid === query.targetRef!.cid && isAdvisoryUnexpired(a, nowMs),
          );
          if (adv) return ok({ hidden: true, by: 'advisory', advisoryCid: adv.advisoryCid });
        }
      }
      return ok({ hidden: false });
    },
    filterHidden(tx, nowMs, items) {
      if (items.length > 500) return err(appError('VALIDATION_FAILED', { fields: [{ path: 'items', code: 'TOO_MANY_ITEMS' }] }));
      const hides = queryLocalHides(tx);
      const hiddenTargets = new Set<string>();
      const hiddenAuthors = new Set<string>();
      for (const h of hides) {
        if (h.data.targetRef) hiddenTargets.add(`${h.data.targetRef.type}${sep}${h.data.targetRef.id}`);
        if (h.data.authorDid) hiddenAuthors.add(h.data.authorDid);
      }

      const hideByCid = new Set<string>();
      const labelsByCid = new Map<string, Array<{ readonly advisoryCid: string; readonly label: string }>>();
      for (const sub of queryActiveSubscriptions(tx)) {
        if (sub.data.mode === 'ignore') continue;
        for (const adv of sub.data.activeAdvisories) {
          if (!isAdvisoryUnexpired(adv, nowMs)) continue;
          if (sub.data.mode === 'hide') {
            hideByCid.add(adv.targetCid);
          } else if (sub.data.mode === 'label') {
            const list = labelsByCid.get(adv.targetCid) ?? [];
            list.push({ advisoryCid: adv.advisoryCid, label: adv.label });
            labelsByCid.set(adv.targetCid, list);
          }
        }
      }

      const visible: number[] = [];
      let hiddenCount = 0;
      const labels: Array<{ readonly index: number; readonly advisoryCid: string; readonly label: string }> = [];

      for (let i = 0; i < items.length; i++) {
        const item = items[i]!;
        const targetKey = `${item.targetRef.type}${sep}${item.targetRef.id}`;
        const isHiddenItem = hiddenTargets.has(targetKey)
          || hiddenAuthors.has(item.authorDid)
          || (item.targetRef.cid !== undefined && hideByCid.has(item.targetRef.cid));
        if (isHiddenItem) {
          hiddenCount += 1;
          continue;
        }
        visible.push(i);
        if (item.targetRef.cid !== undefined) {
          const matched = labelsByCid.get(item.targetRef.cid);
          if (matched) {
            for (const l of matched) {
              labels.push({ index: i, advisoryCid: l.advisoryCid, label: l.label });
            }
          }
        }
      }
      return ok({ visible, hiddenCount, labels });
    },
  };
}

export interface ReportLedgerEntry {
  readonly reportId: string;
  readonly receiptId: string;
  readonly reporterKey: string;
  readonly reasonCode: ReportReasonCode;
  readonly status: ReportStatus;
  readonly outcome?: ReportOutcome;
}

/** In-process relay ledger reader for F12.S02.M01 and F12.S01.M03 conflict-of-interest checks. */
export function readReportLedgerForCase(tx: ReadScope, caseRef: string): readonly ReportLedgerEntry[] {
  const page = tx.repo(reportRepo).query({ where: { caseRef }, limit: 200 });
  if (!page.ok) return [];
  return page.value.items.map((r) => omitUndefined({
    reportId: r.id,
    receiptId: r.data.receiptId ?? r.id,
    reporterKey: r.data.reporterKey,
    reasonCode: r.data.reasonCode,
    status: r.data.status,
    outcome: r.data.outcome,
  }));
}

/** In-process helper called by F12.S02.M01 case intake in its transaction to link a received report to a case. */
export async function linkReportToCaseInTx(
  tx: WriteScope,
  params: { readonly receiptId: string; readonly caseRef: string; readonly nowIso: string; readonly relaySigner?: StatementSigner; readonly queueMailbox?: (reporterKey: string, statement: ReportLinkedStatement) => void },
): Promise<Result<{ readonly reportId: string; readonly status: 'linked'; readonly statementQueued: boolean }, AppError>> {
  const repo = tx.repo(reportRepo);
  const found = repo.query({ where: { receiptId: params.receiptId }, limit: 1 });
  if (!found.ok) return found;
  const rec = found.value.items[0];
  if (!rec) return err(appError('NOT_FOUND'));

  // Idempotent when already linked to the same caseRef.
  if (rec.data.status === 'linked' && rec.data.caseRef === params.caseRef) {
    return ok({ reportId: rec.id, status: 'linked', statementQueued: false });
  }
  const nextStatus = reportMachine.next(rec.data.status, 'link');
  if (!nextStatus.ok) return nextStatus;

  const unsignedLinked = {
    v: 1 as const,
    type: REPORT_LINKED_TYPE as typeof REPORT_LINKED_TYPE,
    relayId: rec.data.relayId,
    reportId: rec.id,
    statementDigest: rec.data.statementDigest,
    caseRef: params.caseRef,
    linkedAt: params.nowIso,
  };
  const signedLinked = await signRelayStatement(params.relaySigner, unsignedLinked);

  const saved = repo.put(rec.id, {
    ...rec.data,
    status: nextStatus.value,
    caseRef: params.caseRef,
    linkedStatement: signedLinked,
    updatedAt: params.nowIso,
  }, { expectedRevision: rec.revision });
  if (!saved.ok) return saved;

  params.queueMailbox?.(rec.data.reporterKey, signedLinked);
  return ok({ reportId: rec.id, status: 'linked', statementQueued: true });
}

// ---------------------------------------------------------------------------------------------- options & ports

export interface ReportTargetCheck {
  readonly subjectKey: string;
  readonly targetCid: string;
  readonly targetRevision: number;
  readonly authorSignature?: string;
  readonly authorSignedPayload?: Record<string, unknown>;
  readonly snapshotId?: string;
  readonly snapshotHash?: string;
}

export interface FlagsOptions {
  readonly mode?: 'vault' | 'relay';
  readonly principalKey?: string;
  readonly relayId?: string;
  readonly relaySigner?: StatementSigner;
  readonly reporterSigner?: StatementSigner;
  /** Vault lookup of a relay's published unexpired moderation key (V06). */
  readonly lookupRelayModerationKey?: (relayId: string, nowIso: string) => PublishedModerationKeyInfo | undefined;
  /** Relay moderation sealing port (registered by F12.S02.M01) for opening sealed report bodies. */
  readonly sealingPort?: ModerationSealingPort;
  /** Vault lookup for target envelope/author verification (V02). */
  readonly lookupTarget?: (query: { readonly targetType: EvidenceTargetType; readonly targetId: string }) => ReportTargetCheck | undefined;
  /** Relay hosting blocklist check. */
  readonly isKeyBlockedByRelay?: (did: string) => boolean;
  /** Relay rate-limit check (V05); minor_safety is always passed exempt=true. */
  readonly checkReceiveRateLimit?: (params: { readonly reporterKey: string; readonly reasonCode: ReportReasonCode; readonly exempt: boolean }) => { readonly allowed: boolean; readonly retryAfterMs?: number };
  /** Vault check if an advisory publisher key is revoked. */
  readonly isPublisherRevoked?: (publisherKey: string) => boolean;
  /** Vault advisory feed fetcher for moderation.advisorysubscription.sync. */
  readonly fetchAdvisoryFeed?: (publisherKey: string, afterSeq: number) => Promise<{
    readonly advisories?: readonly AdvisoryStatement[];
    readonly retractions?: readonly AdvisoryRetractionStatement[];
    readonly publisherRevoked?: boolean;
  }>;
  /** Optional relay mailbox queue callback for reportlinked/v1 & reportoutcome/v1 statements. */
  readonly queueReporterStatement?: (reporterKey: string, statement: ReportLinkedStatement | ReportOutcomeStatement) => void;
  /** Optional access-log hook when a relay moderator opens a sealed report body. */
  readonly onModeratorBodyOpened?: (info: { readonly moderatorDid: string; readonly reportId: string; readonly at: string }) => void;
  readonly metrics?: MetricsRegistry;
}

export const FLAGS_ROLES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'moderation.report.file': ['principal', 'member'],
  'moderation.report.withdraw': ['principal', 'member'],
  'moderation.report.receive': ['member', 'principal', 'anonymous'],
  'moderation.report.link_case': ['operator', 'system'],
  'moderation.report.receive_relay_statement': ['principal', 'member'],
  'moderation.report.read_own': ['principal', 'member'],
  'moderation.report.read_as_relay_moderator': ['moderator', 'operator'],
  'moderation.report.read_status_own': ['member', 'principal'],
  'moderation.report.read_ledger': ['operator', 'system'],
  'moderation.localhide.add': ['principal', 'member'],
  'moderation.localhide.remove': ['principal', 'member'],
  'moderation.localhide.read_own': ['principal', 'member'],
  'moderation.localhide.filter': ['principal', 'member'],
  'moderation.advisorysubscription.set': ['principal', 'member'],
  'moderation.advisorysubscription.sync': ['principal', 'member'],
  'moderation.advisorysubscription.read_own': ['principal', 'member'],
});

function actorIdOf(ctx: { readonly actor: { readonly kind: string } }): string | undefined {
  return 'id' in ctx.actor ? (ctx.actor as { readonly id: string }).id : undefined;
}

function actorRolesOf(ctx: { readonly actor: { readonly kind: string; readonly roles?: readonly string[] } }): readonly string[] {
  return ctx.actor.roles ?? [];
}

// ---------------------------------------------------------------------------------------------- definitions

export function flagsDefinitions(options: FlagsOptions = {}) {
  const mode = options.mode ?? 'vault';
  const localHidePort = createLocalHidePort();
  let relaySeqCounter = 0;

  const reportsCounter = options.metrics?.counter({ name: 'classrup_moderation_reports_total', help: 'Reports processed by outcome.', labels: ['outcome'] });
  const statementsCounter = options.metrics?.counter({ name: 'classrup_moderation_report_statements_total', help: 'Report relay statements issued.', labels: ['outcome'] });

  function requireVaultPrincipal(ctx: { readonly actor: { readonly kind: string } }): Result<string, AppError> {
    const id = actorIdOf(ctx);
    if (!id) return err(appError('FORBIDDEN'));
    if (options.principalKey && id !== options.principalKey) return err(appError('FORBIDDEN'));
    return ok(id);
  }

  // 1. moderation.report.file
  const file = defineCommand({
    name: 'moderation.report.file',
    module: FLAGS_MODULE,
    capability: 'moderation.report.file',
    surface: 'vault',
    deliveryEligible: true,
    idempotent: true,
    input: z.strictObject({
      targetType: z.enum(EVIDENCE_TARGET_TYPES),
      targetId: uuidv7String(),
      relayId: decodableDid(),
      reasonCode: z.enum(REPORT_REASON_CODES),
      details: boundedString({ min: 0, max: 1000 }).optional(),
      reporterClaim: z.boolean().optional(),
      disclosureSnapshotId: uuidv7String().optional(),
      hideLocally: z.boolean().optional(),
      blockAuthor: z.boolean().optional(),
      /** Optional target metadata when lookupTarget port is not wired. */
      target: z.strictObject({
        subjectKey: decodableDid(),
        targetCid: z.string().min(1).max(200),
        targetRevision: z.int().min(1).default(1),
        authorSignature: z.string().max(200).optional(),
        authorSignedPayload: z.record(z.string(), z.unknown()).optional(),
        snapshotId: uuidv7String().optional(),
        snapshotHash: z.string().regex(HEX64_RE).optional(),
      }).optional(),
    }),
    output: z.strictObject({
      reportId: z.string(),
      referenceCode: z.string(),
      revision: z.literal(1),
      syncState: z.literal('local_committed'),
      evidenceSnapshotId: z.string(),
      disclosure: z.enum(['public_target', 'metadata_only', 'participant_disclosure', 'reporter_claim']),
    }),
    async handler(ctx: CommandContext, input) {
      const principal = requireVaultPrincipal(ctx);
      if (!principal.ok) return principal;
      const reporterKey = principal.value;
      const nowIso = ctx.clock.iso();

      // V06: relay must be known with an unexpired moderation key
      const relayKey = options.lookupRelayModerationKey
        ? options.lookupRelayModerationKey(input.relayId, nowIso)
        : { relayId: input.relayId, keyId: `${input.relayId}#m1`, x25519Pub: '', notBefore: nowIso, notAfter: new Date(ctx.clock.now() + 86_400_000).toISOString() };
      if (!relayKey || Date.parse(relayKey.notAfter) <= ctx.clock.now()) {
        return err(flagErrors.make('MODERATION_RELAY_UNKNOWN', { params: { relayId: input.relayId } }));
      }

      // V02: vault holds target with verifiable author signature, or reporterClaim on unsigned message
      const targetInfo: ReportTargetCheck | undefined = options.lookupTarget?.({ targetType: input.targetType, targetId: input.targetId }) ?? input.target;
      if (!targetInfo) {
        return err(flagErrors.make('MODERATION_TARGET_UNAVAILABLE'));
      }
      if (input.reporterClaim === true && input.targetType !== 'message') {
        return err(flagErrors.make('MODERATION_TARGET_UNAVAILABLE'));
      }
      const isReporterClaim = input.reporterClaim === true && input.targetType === 'message' && !targetInfo.authorSignature;
      if (!isReporterClaim) {
        if (targetInfo.authorSignature && targetInfo.authorSignedPayload) {
          const sigValid = verifyAuthorEnvelopeSignature({
            authorKey: targetInfo.subjectKey,
            signature: targetInfo.authorSignature,
            signedPayload: targetInfo.authorSignedPayload,
          });
          if (!sigValid) return err(flagErrors.make('MODERATION_TARGET_UNAVAILABLE'));
        } else if (!targetInfo.authorSignature && !targetInfo.snapshotId) {
          return err(flagErrors.make('MODERATION_TARGET_UNAVAILABLE'));
        }
      }

      // V03: reporter cannot report own content
      if (reporterKey === targetInfo.subjectKey) {
        return err(flagErrors.make('MODERATION_REPORT_SELF'));
      }

      // V04: dedupe open report per (reporterKey, relayId, targetType, targetId, reasonCode)
      const openKey = `${reporterKey}${sep}${input.relayId}${sep}${input.targetType}${sep}${input.targetId}${sep}${input.reasonCode}`;
      const rRepo = ctx.tx.repo(reportRepo);
      const dup = rRepo.query({ where: { openKey }, limit: 1 });
      if (!dup.ok) return dup;
      if (dup.value.items[0]) {
        return err(flagErrors.make('MODERATION_REPORT_DUPLICATE', { params: { reportId: dup.value.items[0].id } }));
      }

      // V11 & V12: P2 disclosure and messageKeyDisclosed checks against F12.S01.M02 snapshot
      const isP2 = P2_TARGET_TYPES.has(input.targetType);
      let disclosure: DisclosureMode = isReporterClaim ? 'reporter_claim' : isP2 ? 'metadata_only' : 'public_target';
      let evidenceSnapshotId = input.disclosureSnapshotId ?? targetInfo.snapshotId;
      let snapshotHash = targetInfo.snapshotHash;
      let messageKeyDisclosed = false;

      if (input.disclosureSnapshotId !== undefined) {
        const snap = ctx.tx.repo(evidenceSnapshotRepo).get(input.disclosureSnapshotId);
        if (!snap || snap.data.disclosure !== 'participant_disclosure' || snap.data.disclosureState !== 'export_prepared' || !snap.data.consentRecord?.explicitConsent) {
          return err(appError('PRECONDITION_FAILED', { params: { reason: 'DISCLOSURE_NOT_EXPORT_PREPARED' } }));
        }
        disclosure = 'participant_disclosure';
        evidenceSnapshotId = snap.id;
        snapshotHash = snap.data.contentHash;
        const anyRedacted = (snap.data.redactions ?? []).some((r) => r.count > 0);
        if (snap.data.messageKeyIncluded === true) {
          if (input.targetType !== 'message' || anyRedacted || snap.data.commitmentStatus !== 'verified') {
            return err(appError('PRECONDITION_FAILED', { params: { reason: 'MESSAGE_KEY_INELIGIBLE' } }));
          }
          messageKeyDisclosed = true;
        }
      } else if (evidenceSnapshotId) {
        const snap = ctx.tx.repo(evidenceSnapshotRepo).get(evidenceSnapshotId);
        if (snap) {
          snapshotHash = snap.data.contentHash;
        }
      }

      if (!evidenceSnapshotId) {
        evidenceSnapshotId = ctx.ids.next();
      }
      if (!snapshotHash) {
        snapshotHash = digestValueHex({
          targetType: input.targetType,
          targetId: input.targetId,
          targetCid: targetInfo.targetCid,
          targetRevision: targetInfo.targetRevision,
          subjectKey: targetInfo.subjectKey,
          disclosure,
        });
      }

      const reportId = ctx.ids.next();
      const referenceCode = reportId.slice(0, 8);
      const header: ReportHeader = {
        v: 1,
        type: REPORT_STATEMENT_TYPE,
        reportId,
        relayId: input.relayId,
        moderationKeyId: relayKey.keyId,
        reporterKey,
        subjectKey: targetInfo.subjectKey,
        targetType: input.targetType,
        targetId: input.targetId,
        targetCid: targetInfo.targetCid,
        targetRevision: targetInfo.targetRevision,
        reasonCode: input.reasonCode,
        evidenceSnapshotId,
        snapshotHash,
        disclosure,
        messageKeyDisclosed,
        createdAt: nowIso,
      };
      const bodyPayload = omitUndefined({
        details: input.details,
        evidenceSnapshotId,
        snapshotHash,
        disclosure,
        messageKeyDisclosed,
      });
      const statementObj = { header, body: bodyPayload };
      const statementBytes = encoder.encode(jcs(statementObj));
      // V08: <= 512 KiB
      if (statementBytes.length > MAX_REPORT_STATEMENT_BYTES) {
        return err(appError('PAYLOAD_TOO_LARGE', { params: { maxBytes: MAX_REPORT_STATEMENT_BYTES } }));
      }
      const statementDigest = digestValueHex(statementObj);

      const record: ReportRecord = omitUndefined({
        tenantId: ctx.tenantId,
        storeRole: 'vault' as const,
        referenceCode,
        reporterKey,
        relayId: input.relayId,
        moderationKeyId: relayKey.keyId,
        subjectKey: targetInfo.subjectKey,
        targetType: input.targetType,
        targetId: input.targetId,
        targetCid: targetInfo.targetCid,
        targetRevision: targetInfo.targetRevision,
        reasonCode: input.reasonCode,
        details: input.details,
        evidenceSnapshotId,
        snapshotHash,
        disclosure,
        statementDigest,
        syncState: 'local_committed' as const,
        status: 'filed' as const,
        hideLocally: input.hideLocally === true,
        messageKeyDisclosed,
        createdAt: nowIso,
        updatedAt: nowIso,
      });

      const saved = rRepo.put(reportId, record, { expectedRevision: 0 });
      if (!saved.ok) return saved;

      // Atomic LocalHide insert when hideLocally: true
      if (input.hideLocally === true) {
        const lhRepo = ctx.tx.repo(localHideRepo);
        const existingHide = lhRepo.query({ where: { target: `${input.targetType}${sep}${input.targetId}` }, limit: 1 });
        if (!existingHide.ok) return existingHide;
        if (existingHide.value.items.length === 0) {
          const putHide = lhRepo.put(ctx.ids.next(), {
            tenantId: ctx.tenantId,
            ownerKey: reporterKey,
            targetRef: { type: input.targetType, id: input.targetId, cid: targetInfo.targetCid },
            reportId,
            createdAt: nowIso,
          }, { expectedRevision: 0 });
          if (!putHide.ok) return putHide;
        }
      }

      // Queue signed statement to sync outbox (prepared envelope)
      const sig = options.reporterSigner
        ? encodeBase64url(await options.reporterSigner.sign(encoder.encode(jcs(header))))
        : encodeBase64url(new Uint8Array(64));
      ctx.tx.sync.enqueue(input.relayId, {
        cid: digestCid(header),
        type: REPORT_STATEMENT_TYPE,
        header,
        sealedBody: encodeBase64url(encoder.encode(jcs(bodyPayload))),
        signature: sig,
      });

      // Vault-local P3 event (NEVER includes reporterKey or details)
      ctx.emit(reportFiledEvent, {
        aggregate: { type: 'moderation_report', id: reportId },
        revision: 1,
        payload: {
          reportId,
          relayId: input.relayId,
          targetType: input.targetType,
          targetId: input.targetId,
          targetCid: targetInfo.targetCid,
          subjectKey: targetInfo.subjectKey,
          reasonCode: input.reasonCode,
          snapshotId: evidenceSnapshotId,
          snapshotHash,
          disclosure,
        },
      });

      return ok({
        reportId,
        referenceCode,
        revision: 1 as const,
        syncState: 'local_committed' as const,
        evidenceSnapshotId,
        disclosure,
      });
    },
  });

  // 2. moderation.report.withdraw
  const withdraw = defineCommand({
    name: 'moderation.report.withdraw',
    module: FLAGS_MODULE,
    capability: 'moderation.report.withdraw',
    surface: 'vault',
    deliveryEligible: true,
    idempotent: true,
    input: z.strictObject({
      reportId: z.string().min(1).max(128),
      expectedRevision: z.int().min(1),
    }),
    output: z.strictObject({
      reportId: z.string(),
      revision: z.int().min(1),
    }),
    async handler(ctx: CommandContext, input) {
      const principal = requireVaultPrincipal(ctx);
      if (!principal.ok) return principal;
      const repo = ctx.tx.repo(reportRepo);
      const rec = repo.get(input.reportId);
      if (!rec) return err(appError('NOT_FOUND'));
      if (rec.data.reporterKey !== principal.value) return err(appError('NOT_FOUND'));
      if (rec.revision !== input.expectedRevision) return err(appError('CONFLICT_REVISION', { params: { currentRevision: rec.revision } }));

      const nextStatus = reportMachine.next(rec.data.status, 'withdraw');
      if (!nextStatus.ok) return nextStatus;

      const nowIso = ctx.clock.iso();
      const saved = repo.put(rec.id, { ...rec.data, status: nextStatus.value, updatedAt: nowIso }, { expectedRevision: rec.revision });
      if (!saved.ok) return saved;

      // Queue signed withdrawal statement (does NOT unhide LocalHide).
      const withdrawalCore = {
        v: 1,
        type: REPORT_WITHDRAWAL_TYPE,
        reportId: rec.id,
        relayId: rec.data.relayId,
        reporterKey: rec.data.reporterKey,
        statementDigest: rec.data.statementDigest,
        withdrawnAt: nowIso,
      };
      const sig = options.reporterSigner
        ? encodeBase64url(await options.reporterSigner.sign(encoder.encode(jcs(withdrawalCore))))
        : encodeBase64url(new Uint8Array(64));
      ctx.tx.sync.enqueue(rec.data.relayId, {
        cid: digestCid(withdrawalCore),
        ...withdrawalCore,
        sig,
      });

      reportsCounter?.inc({ outcome: 'withdrawn' });
      return ok({ reportId: saved.value.id, revision: saved.value.revision });
    },
  });

  // 3. moderation.report.receive (relay intake)
  const receive = defineCommand({
    name: 'moderation.report.receive',
    module: FLAGS_MODULE,
    capability: 'moderation.report.receive',
    surface: 'relay',
    idempotent: true,
    input: z.strictObject({
      header: reportHeaderSchema,
      sealedBody: z.string().min(1),
      signature: z.string().min(1).max(200),
    }),
    output: z.strictObject({
      receiptId: z.string(),
      receipt: reportReceiptSchema,
    }),
    async handler(ctx: CommandContext, input) {
      // V08: <= 512 KiB
      const totalBytes = encoder.encode(jcs(input)).length;
      if (totalBytes > MAX_REPORT_STATEMENT_BYTES) {
        reportsCounter?.inc({ outcome: 'rejected' });
        return err(appError('PAYLOAD_TOO_LARGE', { params: { maxBytes: MAX_REPORT_STATEMENT_BYTES } }));
      }

      const h = input.header;
      const expectedRelay = options.relayId ?? options.relaySigner?.principal;

      // V09: signed relayId must equal receiving relay DID and moderationKeyId must be valid for this relay
      if (expectedRelay !== undefined && h.relayId !== expectedRelay) {
        reportsCounter?.inc({ outcome: 'forwarded_refused' });
        return err(appError('FORBIDDEN', { params: { reason: 'RELAY_BINDING_MISMATCH' } }));
      }
      const nowIso = ctx.clock.iso();
      if (options.sealingPort) {
        const validIds = options.sealingPort.validKeyIds(nowIso);
        if (!validIds.includes(h.moderationKeyId)) {
          reportsCounter?.inc({ outcome: 'forwarded_refused' });
          return err(appError('FORBIDDEN', { params: { reason: 'MODERATION_KEY_INVALID' } }));
        }
      }

      // Blocked key check
      if (options.isKeyBlockedByRelay?.(h.reporterKey)) {
        reportsCounter?.inc({ outcome: 'rejected' });
        return err(appError('FORBIDDEN'));
      }

      // Verify reporter Ed25519 signature over header
      if (!verifyDidSignature(h.reporterKey, input.signature, h)) {
        reportsCounter?.inc({ outcome: 'rejected' });
        return err(appError('FORBIDDEN', { params: { reason: 'INVALID_REPORTER_SIGNATURE' } }));
      }

      // V03: reporter cannot report self
      if (h.reporterKey === h.subjectKey) {
        reportsCounter?.inc({ outcome: 'rejected' });
        return err(flagErrors.make('MODERATION_REPORT_SELF'));
      }

      // V12: messageKeyDisclosed only allowed on message + participant_disclosure
      if (h.messageKeyDisclosed && (h.targetType !== 'message' || h.disclosure !== 'participant_disclosure')) {
        reportsCounter?.inc({ outcome: 'rejected' });
        return err(appError('PRECONDITION_FAILED'));
      }

      const statementDigest = digestValueHex({ header: h, sealedBody: input.sealedBody });
      const repo = ctx.tx.repo(reportRepo);

      // V10: dedupe on reportId for life of retention (same digest returns stored receipt; different digest -> IDEMPOTENCY_KEY_REUSED)
      const existingById = repo.get(h.reportId);
      if (existingById) {
        if (existingById.data.statementDigest !== statementDigest) {
          reportsCounter?.inc({ outcome: 'rejected' });
          return err(appError('IDEMPOTENCY_KEY_REUSED'));
        }
        if (existingById.data.receiptStatement && existingById.data.receiptId) {
          return ok({ receiptId: existingById.data.receiptId, receipt: existingById.data.receiptStatement });
        }
      }

      // V05: relay rate limit (minor_safety is exempt from reduced bad-faith class)
      if (options.checkReceiveRateLimit) {
        const rate = options.checkReceiveRateLimit({
          reporterKey: h.reporterKey,
          reasonCode: h.reasonCode,
          exempt: h.reasonCode === 'minor_safety',
        });
        if (!rate.allowed) {
          reportsCounter?.inc({ outcome: 'rejected' });
          return err(appError('RATE_LIMITED', rate.retryAfterMs !== undefined ? { retryAfterMs: rate.retryAfterMs } : undefined));
        }
      }

      // V04: dedupe open report for same (reporterKey, relayId, targetType, targetId, reasonCode)
      const openKey = `${h.reporterKey}${sep}${h.relayId}${sep}${h.targetType}${sep}${h.targetId}${sep}${h.reasonCode}`;
      const dupOpen = repo.query({ where: { openKey }, limit: 1 });
      if (!dupOpen.ok) return dupOpen;
      if (dupOpen.value.items[0]) {
        reportsCounter?.inc({ outcome: 'duplicate' });
        return err(flagErrors.make('MODERATION_REPORT_DUPLICATE', { params: { reportId: dupOpen.value.items[0].id } }));
      }

      const receiptId = ctx.ids.next();
      relaySeqCounter += 1;
      const unsignedReceipt = {
        v: 1 as const,
        type: REPORT_RECEIPT_TYPE as typeof REPORT_RECEIPT_TYPE,
        relayId: h.relayId,
        reportId: h.reportId,
        receiptId,
        statementDigest,
        relaySeq: relaySeqCounter,
        relayReceivedAt: nowIso,
      };
      const signedReceipt = await signRelayStatement(options.relaySigner, unsignedReceipt);

      const stored: ReportRecord = {
        tenantId: ctx.tenantId,
        storeRole: 'relay',
        referenceCode: h.reportId.slice(0, 8),
        reporterKey: h.reporterKey,
        relayId: h.relayId,
        moderationKeyId: h.moderationKeyId,
        subjectKey: h.subjectKey,
        targetType: h.targetType,
        targetId: h.targetId,
        targetCid: h.targetCid,
        targetRevision: h.targetRevision,
        reasonCode: h.reasonCode,
        sealedBody: input.sealedBody,
        evidenceSnapshotId: h.evidenceSnapshotId,
        snapshotHash: h.snapshotHash,
        disclosure: h.disclosure,
        statementDigest,
        relayReceivedAt: nowIso,
        receiptId,
        receiptStatement: signedReceipt,
        status: 'filed',
        hideLocally: false,
        messageKeyDisclosed: h.messageKeyDisclosed,
        createdAt: h.createdAt,
        updatedAt: nowIso,
      };

      const saved = repo.put(h.reportId, stored, { expectedRevision: 0 });
      if (!saved.ok) return saved;

      // Relay-local moderation.report.received (NEVER reporterKey or details)
      ctx.emit(reportReceivedEvent, {
        aggregate: { type: 'moderation_report', id: h.reportId },
        revision: 1,
        payload: {
          reportId: h.reportId,
          receiptId,
          relayId: h.relayId,
          targetType: h.targetType,
          targetId: h.targetId,
          targetCid: h.targetCid,
          subjectKey: h.subjectKey,
          reasonCode: h.reasonCode,
          snapshotId: h.evidenceSnapshotId,
          snapshotHash: h.snapshotHash,
          disclosure: h.disclosure,
          relayReceivedAt: nowIso,
        },
      });

      reportsCounter?.inc({ outcome: 'received' });
      statementsCounter?.inc({ outcome: 'receipt' });
      return ok({ receiptId, receipt: signedReceipt });
    },
  });

  // 4. moderation.report.link_case (relay-local in-process from F12.S02.M01, surface 'vault' => not HTTP-routable)
  const linkCase = defineCommand({
    name: 'moderation.report.link_case',
    module: FLAGS_MODULE,
    capability: 'moderation.report.link_case',
    surface: 'vault',
    idempotent: true,
    input: z.strictObject({
      receiptId: z.string().min(1).max(128),
      caseRef: z.string().min(1).max(128),
    }),
    output: z.strictObject({
      reportId: z.string(),
      status: z.literal('linked'),
      statementQueued: z.boolean(),
    }),
    async handler(ctx: CommandContext, input) {
      const res = await linkReportToCaseInTx(ctx.tx, {
        receiptId: input.receiptId,
        caseRef: input.caseRef,
        nowIso: ctx.clock.iso(),
        ...(options.relaySigner ? { relaySigner: options.relaySigner } : {}),
        ...(options.queueReporterStatement ? { queueMailbox: options.queueReporterStatement } : {}),
      });
      if (res.ok && res.value.statementQueued) statementsCounter?.inc({ outcome: 'linked' });
      return res;
    },
  });

  // 5. moderation.report.receive_relay_statement (vault-local intake of receipt/linked/outcome)
  const receiveRelayStatement = defineCommand({
    name: 'moderation.report.receive_relay_statement',
    module: FLAGS_MODULE,
    capability: 'moderation.report.receive_relay_statement',
    surface: 'vault',
    idempotent: true,
    input: z.strictObject({
      statement: z.union([reportReceiptSchema, reportLinkedSchema, reportOutcomeSchema]),
    }),
    output: z.strictObject({
      reportId: z.string(),
      status: z.enum(REPORT_STATUSES),
      syncState: z.enum(REPORT_SYNC_STATES),
      outcome: z.enum(REPORT_OUTCOMES).optional(),
      quarantined: z.boolean(),
    }),
    handler(ctx: CommandContext, input) {
      const principal = requireVaultPrincipal(ctx);
      if (!principal.ok) return principal;

      const stmt = input.statement;
      const repo = ctx.tx.repo(reportRepo);
      const rec = repo.get(stmt.reportId);
      if (!rec) return err(appError('NOT_FOUND'));
      if (rec.data.reporterKey !== principal.value) return err(appError('FORBIDDEN'));

      const nowIso = ctx.clock.iso();
      const validSig = verifyRelaySignedStatement(stmt, rec.data.relayId);
      const digestMatches = stmt.statementDigest === undefined || stmt.statementDigest === rec.data.statementDigest;

      if (!validSig || !digestMatches) {
        // Quarantine invalid relay statement and keep report state unchanged (never show 'actioned').
        const qId = digestValueHex(stmt);
        const qRepo = ctx.tx.repo(reportQuarantineRepo);
        const prevQ = qRepo.get(qId);
        qRepo.put(qId, {
          operation: 'moderation.report.receive_relay_statement',
          reason: !validSig ? 'INVALID_RELAY_SIGNATURE' : 'STATEMENT_DIGEST_MISMATCH',
          refusedAt: nowIso,
        }, { expectedRevision: prevQ?.revision ?? 0 });
        return ok({
          reportId: rec.id,
          status: rec.data.status,
          syncState: rec.data.syncState ?? 'local_committed',
          ...(rec.data.outcome !== undefined ? { outcome: rec.data.outcome } : {}),
          quarantined: true,
        });
      }

      if (stmt.type === REPORT_RECEIPT_TYPE) {
        // Advance syncState honestly through prepared -> transport_acknowledged -> peer_accepted.
        let currentSync: ReportSyncState = rec.data.syncState ?? 'local_committed';
        if (currentSync === 'local_committed') {
          const s1 = reportSyncMachine.next(currentSync, 'prepare');
          if (!s1.ok) return s1;
          currentSync = s1.value;
        }
        if (currentSync === 'prepared') {
          const s2 = reportSyncMachine.next(currentSync, 'transport_ack');
          if (!s2.ok) return s2;
          currentSync = s2.value;
        }
        if (currentSync === 'transport_acknowledged') {
          const s3 = reportSyncMachine.next(currentSync, 'peer_ack');
          if (!s3.ok) return s3;
          currentSync = s3.value;
        }
        const saved = repo.put(rec.id, {
          ...rec.data,
          syncState: currentSync,
          receiptId: stmt.receiptId,
          relayReceivedAt: stmt.relayReceivedAt,
          receiptStatement: stmt,
          updatedAt: nowIso,
        }, { expectedRevision: rec.revision });
        if (!saved.ok) return saved;
        return ok({
          reportId: rec.id,
          status: saved.value.data.status,
          syncState: currentSync,
          ...(saved.value.data.outcome !== undefined ? { outcome: saved.value.data.outcome } : {}),
          quarantined: false,
        });
      }

      if (stmt.type === REPORT_LINKED_TYPE) {
        if (rec.data.status === 'linked' && rec.data.caseRef === stmt.caseRef) {
          return ok({
            reportId: rec.id,
            status: 'linked' as const,
            syncState: rec.data.syncState ?? 'peer_accepted',
            ...(rec.data.outcome !== undefined ? { outcome: rec.data.outcome } : {}),
            quarantined: false,
          });
        }
        const nextStatus = reportMachine.next(rec.data.status, 'link');
        if (!nextStatus.ok) return nextStatus;
        const saved = repo.put(rec.id, {
          ...rec.data,
          status: nextStatus.value,
          caseRef: stmt.caseRef,
          linkedStatement: stmt,
          updatedAt: nowIso,
        }, { expectedRevision: rec.revision });
        if (!saved.ok) return saved;
        return ok({
          reportId: rec.id,
          status: nextStatus.value,
          syncState: saved.value.data.syncState ?? 'peer_accepted',
          quarantined: false,
        });
      }

      // REPORT_OUTCOME_TYPE
      if (rec.data.status === 'resolved' && rec.data.outcome === stmt.outcome) {
        return ok({
          reportId: rec.id,
          status: 'resolved' as const,
          syncState: rec.data.syncState ?? 'peer_accepted',
          outcome: rec.data.outcome,
          quarantined: false,
        });
      }
      // filed -> resolved without caseRef is only allowed for duplicate / content_removed_by_owner
      if (rec.data.status === 'filed' && !stmt.caseRef && stmt.outcome !== 'duplicate' && stmt.outcome !== 'content_removed_by_owner') {
        return err(appError('CONFLICT_STATE'));
      }
      const nextStatus = reportMachine.next(rec.data.status, 'resolve');
      if (!nextStatus.ok) return nextStatus;
      const saved = repo.put(rec.id, omitUndefined({
        ...rec.data,
        status: nextStatus.value,
        outcome: stmt.outcome,
        caseRef: stmt.caseRef ?? rec.data.caseRef,
        outcomeStatement: stmt,
        updatedAt: nowIso,
      }), { expectedRevision: rec.revision });
      if (!saved.ok) return saved;
      return ok({
        reportId: rec.id,
        status: nextStatus.value,
        syncState: saved.value.data.syncState ?? 'peer_accepted',
        outcome: stmt.outcome,
        quarantined: false,
      });
    },
  });

  // 6. moderation.localhide.add (vault-local P3; never leaves device)
  const localHideAdd = defineCommand({
    name: 'moderation.localhide.add',
    module: FLAGS_MODULE,
    capability: 'moderation.localhide.add',
    surface: 'vault',
    idempotent: true,
    input: z.strictObject({
      targetRef: targetRefSchema.optional(),
      authorDid: decodableDid().optional(),
    }),
    output: z.strictObject({
      hideId: z.string(),
      createdAt: timestamp(),
    }),
    handler(ctx: CommandContext, input) {
      const principal = requireVaultPrincipal(ctx);
      if (!principal.ok) return principal;
      // V13: exactly one of targetRef or authorDid, and authorDid !== local principal
      const hasTarget = input.targetRef !== undefined;
      const hasAuthor = input.authorDid !== undefined;
      if (hasTarget === hasAuthor) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'targetRef', code: 'EXACTLY_ONE_REQUIRED' }] }));
      }
      if (input.authorDid !== undefined && input.authorDid === principal.value) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'authorDid', code: 'CANNOT_HIDE_SELF' }] }));
      }

      const repo = ctx.tx.repo(localHideRepo);
      const existing = input.targetRef
        ? repo.query({ where: { target: `${input.targetRef.type}${sep}${input.targetRef.id}` }, limit: 1 })
        : repo.query({ where: { author: input.authorDid! }, limit: 1 });
      if (!existing.ok) return existing;
      const hit = existing.value.items[0];
      if (hit) {
        return ok({ hideId: hit.id, createdAt: hit.data.createdAt });
      }

      const hideId = ctx.ids.next();
      const nowIso = ctx.clock.iso();
      const saved = repo.put(hideId, omitUndefined({
        tenantId: ctx.tenantId,
        ownerKey: principal.value,
        targetRef: input.targetRef,
        authorDid: input.authorDid,
        createdAt: nowIso,
      }), { expectedRevision: 0 });
      if (!saved.ok) return saved;
      return ok({ hideId, createdAt: nowIso });
    },
  });

  // 7. moderation.localhide.remove (explicit unhide)
  const localHideRemove = defineCommand({
    name: 'moderation.localhide.remove',
    module: FLAGS_MODULE,
    capability: 'moderation.localhide.remove',
    surface: 'vault',
    idempotent: true,
    input: z.strictObject({
      hideId: z.string().min(1).max(128),
    }),
    output: z.strictObject({
      hideId: z.string(),
      removed: z.literal(true),
    }),
    handler(ctx: CommandContext, input) {
      const principal = requireVaultPrincipal(ctx);
      if (!principal.ok) return principal;
      const repo = ctx.tx.repo(localHideRepo);
      const rec = repo.get(input.hideId);
      if (!rec || rec.data.ownerKey !== principal.value) return err(appError('NOT_FOUND'));
      const removed = repo.remove(rec.id, { expectedRevision: rec.revision });
      if (!removed.ok) return removed;
      return ok({ hideId: rec.id, removed: true as const });
    },
  });

  // 8. moderation.advisorysubscription.set
  const advisorySubscriptionSet = defineCommand({
    name: 'moderation.advisorysubscription.set',
    module: FLAGS_MODULE,
    capability: 'moderation.advisorysubscription.set',
    surface: 'vault',
    idempotent: true,
    input: z.strictObject({
      publisherKey: decodableDid(),
      mode: z.enum(ADVISORY_MODES),
    }),
    output: z.strictObject({
      subscriptionId: z.string(),
      revision: z.int().min(1),
    }),
    handler(ctx: CommandContext, input) {
      const principal = requireVaultPrincipal(ctx);
      if (!principal.ok) return principal;
      if (options.isPublisherRevoked?.(input.publisherKey)) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'publisherKey', code: 'PUBLISHER_REVOKED' }] }));
      }

      const repo = ctx.tx.repo(advisorySubscriptionRepo);
      const found = repo.query({ where: { publisher: input.publisherKey }, limit: 1 });
      if (!found.ok) return found;
      const nowIso = ctx.clock.iso();
      const existing = found.value.items[0];
      if (existing) {
        if (existing.data.publisherStatus === 'revoked') {
          return err(appError('VALIDATION_FAILED', { fields: [{ path: 'publisherKey', code: 'PUBLISHER_REVOKED' }] }));
        }
        const saved = repo.put(existing.id, {
          ...existing.data,
          mode: input.mode,
          updatedAt: nowIso,
        }, { expectedRevision: existing.revision });
        if (!saved.ok) return saved;
        return ok({ subscriptionId: saved.value.id, revision: saved.value.revision });
      }

      const subId = ctx.ids.next();
      const saved = repo.put(subId, {
        tenantId: ctx.tenantId,
        ownerKey: principal.value,
        publisherKey: input.publisherKey,
        mode: input.mode,
        lastSeq: 0,
        publisherStatus: 'active',
        activeAdvisories: [],
        createdAt: nowIso,
        updatedAt: nowIso,
      }, { expectedRevision: 0 });
      if (!saved.ok) return saved;
      return ok({ subscriptionId: saved.value.id, revision: saved.value.revision });
    },
  });

  // 9. moderation.advisorysubscription.sync
  const advisorySubscriptionSync = defineCommand({
    name: 'moderation.advisorysubscription.sync',
    module: FLAGS_MODULE,
    capability: 'moderation.advisorysubscription.sync',
    surface: 'vault',
    idempotent: true,
    input: z.strictObject({
      subscriptionId: z.string().min(1).max(128).optional(),
      /** Optional inline feed batch for local/offline verification without HTTP fetch. */
      advisories: z.array(advisoryStatementSchema).max(500).optional(),
      retractions: z.array(advisoryRetractionStatementSchema).max(500).optional(),
      publisherRevoked: z.boolean().optional(),
    }),
    output: z.strictObject({
      applied: z.int().min(0),
      retracted: z.int().min(0),
      expired: z.int().min(0),
      quarantined: z.int().min(0),
      lastSeq: z.int().min(0),
    }),
    async handler(ctx: CommandContext, input) {
      const principal = requireVaultPrincipal(ctx);
      if (!principal.ok) return principal;
      const repo = ctx.tx.repo(advisorySubscriptionRepo);

      const targets: StoredRecord<AdvisorySubscriptionRecord>[] = [];
      if (input.subscriptionId !== undefined) {
        const rec = repo.get(input.subscriptionId);
        if (!rec || rec.data.ownerKey !== principal.value) return err(appError('NOT_FOUND'));
        targets.push(rec);
      } else {
        const page = repo.query({ where: { owner: principal.value }, limit: 100 });
        if (!page.ok) return page;
        targets.push(...page.value.items);
      }

      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      let applied = 0;
      let retracted = 0;
      let expired = 0;
      let quarantined = 0;
      let highestSeq = 0;

      for (const rec of targets) {
        let fetchedAdvisories: readonly AdvisoryStatement[] = input.advisories ?? [];
        let fetchedRetractions: readonly AdvisoryRetractionStatement[] = input.retractions ?? [];
        let revoked = input.publisherRevoked === true || options.isPublisherRevoked?.(rec.data.publisherKey) === true;

        if (!input.advisories && !input.retractions && options.fetchAdvisoryFeed) {
          try {
            const batch = await options.fetchAdvisoryFeed(rec.data.publisherKey, rec.data.lastSeq);
            fetchedAdvisories = batch.advisories ?? [];
            fetchedRetractions = batch.retractions ?? [];
            if (batch.publisherRevoked) revoked = true;
          } catch {
            return err(appError('DEPENDENCY_UNAVAILABLE'));
          }
        }

        if (revoked) {
          const saved = repo.put(rec.id, {
            ...rec.data,
            publisherStatus: 'revoked',
            activeAdvisories: [],
            updatedAt: nowIso,
          }, { expectedRevision: rec.revision });
          if (!saved.ok) return saved;
          continue;
        }

        const activeMap = new Map<string, ActiveAdvisoryEntry>();
        for (const existing of rec.data.activeAdvisories) {
          if (!isAdvisoryUnexpired(existing, nowMs)) {
            expired += 1;
            continue;
          }
          activeMap.set(existing.advisoryCid, existing);
        }

        let lastSeq = rec.data.lastSeq;
        for (const adv of fetchedAdvisories) {
          if (adv.publisherKey !== rec.data.publisherKey) continue;
          const { sig, ...unsignedWithCid } = adv;
          const { cid, ...unsignedCore } = unsignedWithCid;
          const sigOk = digestCid(unsignedCore) === cid && verifyDidSignature(rec.data.publisherKey, sig, unsignedWithCid);
          if (!sigOk) {
            quarantined += 1;
            continue;
          }
          if (adv.seq > lastSeq) lastSeq = adv.seq;
          if (adv.expiresAt !== undefined && Date.parse(adv.expiresAt) <= nowMs) {
            expired += 1;
            continue;
          }
          if (!activeMap.has(adv.cid) && activeMap.size < MAX_ACTIVE_ADVISORIES) {
            activeMap.set(adv.cid, omitUndefined({
              advisoryCid: adv.cid,
              seq: adv.seq,
              targetCid: adv.targetCid,
              ruleRef: adv.ruleRef,
              label: adv.label ?? adv.ruleRef,
              expiresAt: adv.expiresAt,
            }));
            applied += 1;
          }
        }

        for (const ret of fetchedRetractions) {
          if (ret.publisherKey !== rec.data.publisherKey) continue;
          const { sig, ...unsignedWithCid } = ret;
          const { cid, ...unsignedCore } = unsignedWithCid;
          const sigOk = digestCid(unsignedCore) === cid && verifyDidSignature(rec.data.publisherKey, sig, unsignedWithCid);
          if (!sigOk) {
            quarantined += 1;
            continue;
          }
          if (ret.seq > lastSeq) lastSeq = ret.seq;
          if (activeMap.delete(ret.retractsAdvisoryCid)) {
            retracted += 1;
          }
        }

        const saved = repo.put(rec.id, {
          ...rec.data,
          lastSeq,
          activeAdvisories: [...activeMap.values()],
          updatedAt: nowIso,
        }, { expectedRevision: rec.revision });
        if (!saved.ok) return saved;
        if (lastSeq > highestSeq) highestSeq = lastSeq;
      }

      return ok({ applied, retracted, expired, quarantined, lastSeq: highestSeq });
    },
  });

  // 10. moderation.report.list_mine
  const listMine = defineQuery({
    name: 'moderation.report.list_mine',
    module: FLAGS_MODULE,
    capability: 'moderation.report.read_own',
    surface: 'vault',
    input: z.strictObject({
      status: z.enum(REPORT_STATUSES).optional(),
      cursor: z.string().max(256).optional(),
      limit: z.int().min(1).max(50).default(25),
    }),
    handler(ctx: QueryContext, input) {
      const principal = requireVaultPrincipal(ctx);
      if (!principal.ok) return principal;
      const page = ctx.tx.repo(reportRepo).query({ limit: 500 });
      if (!page.ok) return page;
      const filtered = page.value.items
        .filter((r) => r.data.reporterKey === principal.value && (input.status === undefined || r.data.status === input.status))
        .sort((a, b) => b.data.createdAt.localeCompare(a.data.createdAt) || b.id.localeCompare(a.id));

      let start = 0;
      if (input.cursor !== undefined) {
        const idx = filtered.findIndex((r) => r.id === input.cursor);
        start = idx === -1 ? 0 : idx + 1;
      }
      const slice = filtered.slice(start, start + input.limit);
      const nextCursor = start + input.limit < filtered.length ? slice[slice.length - 1]?.id : undefined;
      return ok({
        items: slice.map((r) => omitUndefined({
          reportId: r.id,
          referenceCode: r.data.referenceCode,
          reasonCode: r.data.reasonCode,
          status: r.data.status,
          syncState: r.data.syncState ?? 'local_committed',
          outcome: r.data.outcome,
          disclosure: r.data.disclosure,
          createdAt: r.data.createdAt,
        })),
        ...(nextCursor !== undefined ? { nextCursor } : {}),
      });
    },
  });

  // 11. moderation.report.list_for_target (relay moderators only; NOT_FOUND for non-moderators)
  const listForTarget = defineQuery({
    name: 'moderation.report.list_for_target',
    module: FLAGS_MODULE,
    capability: 'moderation.report.read_as_relay_moderator',
    surface: 'relay',
    input: z.strictObject({
      targetType: z.enum(EVIDENCE_TARGET_TYPES),
      targetId: z.string().min(1).max(128),
      status: z.enum(REPORT_STATUSES).optional(),
      cursor: z.string().max(256).optional(),
      limit: z.int().min(1).max(50).default(25),
    }),
    handler(ctx: QueryContext, input) {
      const actorId = actorIdOf(ctx);
      const roles = actorRolesOf(ctx);
      const isMod = roles.includes('moderator') || roles.includes('operator') || ctx.actor.kind === 'operator';
      if (!actorId || !isMod) return err(appError('NOT_FOUND'));

      const page = ctx.tx.repo(reportRepo).query({
        where: { target: `${input.targetType}${sep}${input.targetId}` },
        limit: 500,
      });
      if (!page.ok) return page;
      const filtered = page.value.items.filter((r) => input.status === undefined || r.data.status === input.status);
      if (filtered.length === 0) return err(appError('NOT_FOUND'));

      let start = 0;
      if (input.cursor !== undefined) {
        const idx = filtered.findIndex((r) => r.id === input.cursor);
        start = idx === -1 ? 0 : idx + 1;
      }
      const slice = filtered.slice(start, start + input.limit);
      const nextCursor = start + input.limit < filtered.length ? slice[slice.length - 1]?.id : undefined;

      const items = slice.map((r) => {
        const d = r.data;
        let openedBody: Record<string, unknown> | undefined;
        if (d.sealedBody && options.sealingPort) {
          const opened = options.sealingPort.open(d.moderationKeyId, d.sealedBody, d.relayReceivedAt ?? d.createdAt);
          if (opened.ok) openedBody = opened.value;
        }
        options.onModeratorBodyOpened?.({ moderatorDid: actorId, reportId: r.id, at: ctx.clock.iso() });
        const includeReporter = d.status === 'filed' || d.status === 'linked';
        return omitUndefined({
          header: omitUndefined({
            reportId: r.id,
            relayId: d.relayId,
            moderationKeyId: d.moderationKeyId,
            reporterKey: includeReporter ? d.reporterKey : undefined,
            subjectKey: d.subjectKey,
            targetType: d.targetType,
            targetId: d.targetId,
            targetCid: d.targetCid,
            targetRevision: d.targetRevision,
            reasonCode: d.reasonCode,
            evidenceSnapshotId: d.evidenceSnapshotId,
            snapshotHash: d.snapshotHash,
            disclosure: d.disclosure,
          }),
          body: openedBody ?? (d.details !== undefined ? { details: d.details } : {}),
          receiptId: d.receiptId ?? r.id,
          caseRef: d.caseRef,
        });
      });

      return ok({ items, ...(nextCursor !== undefined ? { nextCursor } : {}) });
    },
  });

  // 12. moderation.report.status_for_reporter
  const statusForReporter = defineQuery({
    name: 'moderation.report.status_for_reporter',
    module: FLAGS_MODULE,
    capability: 'moderation.report.read_status_own',
    surface: 'relay',
    input: z.strictObject({
      reportId: z.string().min(1).max(128),
    }),
    handler(ctx: QueryContext, input) {
      const actorId = actorIdOf(ctx);
      if (!actorId) return err(appError('NOT_FOUND'));
      const rec = ctx.tx.repo(reportRepo).get(input.reportId);
      if (!rec || rec.data.reporterKey !== actorId || !rec.data.receiptStatement) {
        return err(appError('NOT_FOUND'));
      }
      return ok(omitUndefined({
        receipt: rec.data.receiptStatement,
        linked: rec.data.linkedStatement,
        outcome: rec.data.outcomeStatement,
      }));
    },
  });

  // 13. moderation.report.ledger_for_case (in-process relay call, surface 'vault' => not HTTP-routable)
  const ledgerForCase = defineQuery({
    name: 'moderation.report.ledger_for_case',
    module: FLAGS_MODULE,
    capability: 'moderation.report.read_ledger',
    surface: 'vault',
    input: z.strictObject({
      caseRef: z.string().min(1).max(128),
    }),
    handler(ctx: QueryContext, input) {
      return ok({ items: readReportLedgerForCase(ctx.tx, input.caseRef) });
    },
  });

  // 14. moderation.localhide.list
  const localHideList = defineQuery({
    name: 'moderation.localhide.list',
    module: FLAGS_MODULE,
    capability: 'moderation.localhide.read_own',
    surface: 'vault',
    input: z.strictObject({
      kind: z.enum(['target', 'author']).optional(),
      cursor: z.string().max(256).optional(),
      limit: z.int().min(1).max(100).default(50),
    }),
    handler(ctx: QueryContext, input) {
      const principal = requireVaultPrincipal(ctx);
      if (!principal.ok) return principal;
      const page = ctx.tx.repo(localHideRepo).query({
        where: { owner: principal.value, ...(input.kind ? { kind: input.kind } : {}) },
        limit: input.limit,
        ...(input.cursor ? { cursor: input.cursor } : {}),
      });
      if (!page.ok) return page;
      return ok({
        items: page.value.items.map((r) => omitUndefined({
          hideId: r.id,
          targetRef: r.data.targetRef,
          authorDid: r.data.authorDid,
          reportId: r.data.reportId,
          createdAt: r.data.createdAt,
        })),
        ...(page.value.nextCursor !== undefined ? { nextCursor: page.value.nextCursor } : {}),
      });
    },
  });

  // 15. moderation.localhide.check (in-process LocalHidePort.isHidden)
  const localHideCheck = defineQuery({
    name: 'moderation.localhide.check',
    module: FLAGS_MODULE,
    capability: 'moderation.localhide.filter',
    surface: 'vault',
    input: z.strictObject({
      targetRef: targetRefSchema.optional(),
      authorDid: decodableDid().optional(),
    }),
    handler(ctx: QueryContext, input) {
      return localHidePort.isHidden(ctx.tx, ctx.clock.now(), omitUndefined({
        targetRef: input.targetRef,
        authorDid: input.authorDid,
      }));
    },
  });

  // 16. moderation.localhide.filter (in-process LocalHidePort.filterHidden)
  const localHideFilter = defineQuery({
    name: 'moderation.localhide.filter',
    module: FLAGS_MODULE,
    capability: 'moderation.localhide.filter',
    surface: 'vault',
    input: z.strictObject({
      items: z.array(z.strictObject({
        targetRef: targetRefSchema,
        authorDid: decodableDid(),
      })).max(500),
    }),
    handler(ctx: QueryContext, input) {
      return localHidePort.filterHidden(ctx.tx, ctx.clock.now(), input.items);
    },
  });

  // 17. moderation.advisorysubscription.list
  const advisorySubscriptionList = defineQuery({
    name: 'moderation.advisorysubscription.list',
    module: FLAGS_MODULE,
    capability: 'moderation.advisorysubscription.read_own',
    surface: 'vault',
    input: z.strictObject({
      includeRevoked: z.boolean().default(false),
    }),
    handler(ctx: QueryContext, input) {
      const principal = requireVaultPrincipal(ctx);
      if (!principal.ok) return principal;
      const page = ctx.tx.repo(advisorySubscriptionRepo).query({ where: { owner: principal.value }, limit: 200 });
      if (!page.ok) return page;
      const nowMs = ctx.clock.now();
      const items = page.value.items
        .filter((r) => input.includeRevoked || r.data.publisherStatus !== 'revoked')
        .map((r) => ({
          id: r.id,
          revision: r.revision,
          ...r.data,
          activeAdvisories: r.data.activeAdvisories.filter((a) => isAdvisoryUnexpired(a, nowMs)),
        }));
      return ok({ items });
    },
  });

  // Subscribers: case.opened (idempotent link fallback), case.closed (resolve + outcome + dismissed), deletion.completed
  const onCaseOpened = defineSubscriber({
    name: 'moderation.flags_case_opened',
    module: FLAGS_MODULE,
    events: [caseOpenedView],
    async handler(ctx: ConsumerContext, env) {
      if (mode !== 'relay') return ok(undefined);
      const nowIso = ctx.clock.iso();
      for (const receiptId of env.payload.reportRefs) {
        const res = await linkReportToCaseInTx(ctx.tx, {
          receiptId,
          caseRef: env.payload.caseId,
          nowIso,
          ...(options.relaySigner ? { relaySigner: options.relaySigner } : {}),
          ...(options.queueReporterStatement ? { queueMailbox: options.queueReporterStatement } : {}),
        });
        if (!res.ok && res.error.code !== 'NOT_FOUND' && res.error.code !== 'CONFLICT_STATE') return res;
      }
      return ok(undefined);
    },
  });

  const onCaseClosed = defineSubscriber({
    name: 'moderation.flags_case_closed',
    module: FLAGS_MODULE,
    events: [caseClosedView],
    async handler(ctx: ConsumerContext, env) {
      if (mode !== 'relay') return ok(undefined);
      const repo = ctx.tx.repo(reportRepo);
      const linked = repo.query({ where: { caseRef: env.payload.caseId }, limit: 200 });
      if (!linked.ok) return linked;
      const nowIso = ctx.clock.iso();

      for (const rec of linked.value.items) {
        if (rec.data.status === 'resolved' || rec.data.status === 'withdrawn') continue;
        const nextStatus = reportMachine.next(rec.data.status, 'resolve');
        if (!nextStatus.ok) continue;

        const unsignedOutcome = {
          v: 1 as const,
          type: REPORT_OUTCOME_TYPE as typeof REPORT_OUTCOME_TYPE,
          relayId: rec.data.relayId,
          reportId: rec.id,
          statementDigest: rec.data.statementDigest,
          caseRef: env.payload.caseId,
          outcome: env.payload.outcome,
          resolvedAt: nowIso,
        };
        const signedOutcome = await signRelayStatement(options.relaySigner, unsignedOutcome);
        const saved = repo.put(rec.id, {
          ...rec.data,
          status: nextStatus.value,
          outcome: env.payload.outcome,
          outcomeStatement: signedOutcome,
          updatedAt: nowIso,
        }, { expectedRevision: rec.revision });
        if (!saved.ok) return saved;
        options.queueReporterStatement?.(rec.data.reporterKey, signedOutcome);
        statementsCounter?.inc({ outcome: 'outcome' });

        if (env.payload.outcome === 'no_action') {
          ctx.emit(reportDismissedEvent, {
            aggregate: { type: 'moderation_report', id: rec.id },
            revision: saved.value.revision,
            payload: {
              reportId: rec.id,
              reporterKey: rec.data.reporterKey,
              relayId: rec.data.relayId,
              reasonCode: rec.data.reasonCode,
              caseId: env.payload.caseId,
              exempt: rec.data.reasonCode === 'minor_safety',
            },
          });
        }
      }
      return ok(undefined);
    },
  });

  const onDeletionCompleted = defineSubscriber({
    name: 'moderation.flags_deletion',
    module: FLAGS_MODULE,
    events: [deletionCompletedView],
    handler(ctx: ConsumerContext, env) {
      const targetDid = env.payload.principalDid ?? env.payload.did;
      if (!targetDid) return ok(undefined);
      const keepEvidence = env.payload.keepEvidence === true;
      const pseudonym = env.payload.pseudonym ?? 'did:key:pseudonymized';
      const nowIso = ctx.clock.iso();

      if (mode === 'vault') {
        const lhRepo = ctx.tx.repo(localHideRepo);
        const hides = lhRepo.query({ where: { owner: targetDid }, limit: 500 });
        if (hides.ok) {
          for (const h of hides.value.items) lhRepo.remove(h.id, { expectedRevision: h.revision });
        }
        const subRepo = ctx.tx.repo(advisorySubscriptionRepo);
        const subs = subRepo.query({ where: { owner: targetDid }, limit: 200 });
        if (subs.ok) {
          for (const s of subs.value.items) subRepo.remove(s.id, { expectedRevision: s.revision });
        }
      }

      const rRepo = ctx.tx.repo(reportRepo);
      const reports = rRepo.query({ limit: 500 });
      if (reports.ok) {
        for (const r of reports.value.items) {
          if (r.data.reporterKey !== targetDid) continue;
          if (mode === 'vault' && (!keepEvidence || r.data.status !== 'resolved')) {
            rRepo.remove(r.id, { expectedRevision: r.revision });
          } else {
            rRepo.put(r.id, { ...r.data, reporterKey: pseudonym, updatedAt: nowIso }, { expectedRevision: r.revision });
          }
        }
      }
      return ok(undefined);
    },
  });

  return {
    file,
    withdraw,
    receive,
    linkCase,
    receiveRelayStatement,
    localHideAdd,
    localHideRemove,
    advisorySubscriptionSet,
    advisorySubscriptionSync,
    listMine,
    listForTarget,
    statusForReporter,
    ledgerForCase,
    localHideList,
    localHideCheck,
    localHideFilter,
    advisorySubscriptionList,
    onCaseOpened,
    onCaseClosed,
    onDeletionCompleted,
    localHidePort,
    all: [
      file,
      withdraw,
      receive,
      linkCase,
      receiveRelayStatement,
      localHideAdd,
      localHideRemove,
      advisorySubscriptionSet,
      advisorySubscriptionSync,
      listMine,
      listForTarget,
      statusForReporter,
      ledgerForCase,
      localHideList,
      localHideCheck,
      localHideFilter,
      advisorySubscriptionList,
      onCaseOpened,
      onCaseClosed,
      onDeletionCompleted,
    ] as const,
  };
}
