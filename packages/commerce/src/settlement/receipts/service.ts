import {
  appError,
  defineCommand,
  defineQuery,
  defineSubscriber,
  err,
  isTimestamp,
  ok,
  parseIso,
  type AppError,
  type CommandContext,
  type Id,
  type ReadScope,
  type Result,
  type Storage,
  type StoredRecord,
  type Tx,
  type WriteScope,
} from '@classrup/kernel';
import { jcs, parseStrictJson, sha256Base64url, sign, verify, type KeyStatusInput } from '@classrup/security';
import type { Deal, PaymentClaim, StatementHandlerPort } from '../../payments/noncustodial/index.ts';
import type { ReceiptDeviceLinkVerifierPort, ReceiptOptions, ReceiptRelayReceiptVerifierPort } from './ports.ts';
import {
  MAX_INGEST_PER_HOUR_PER_PARTY,
  MAX_QUARANTINE_BYTES,
  MAX_QUARANTINE_ENTRIES,
  MAX_RECEIPT_EXPORT_BYTES,
  MAX_RECEIPT_FILE_VERIFY_BYTES,
  MAX_RECEIPT_FUTURE_SKEW_MS,
  MAX_RECEIPTS_PER_DAY,
  RECEIPT_CLASSIFICATION_MAP,
  RECEIPT_DISCLAIMER,
  RECEIPT_EXPORT_FORMAT,
  RECEIPT_EXPORT_SECTION,
  RECEIPT_SCHEMA,
  RECEIPT_SIGN_CONTEXT,
  RECEIPTS_MODULE,
  buildReceiptLabel,
  deletionCompletedView,
  deriveKeyStatus,
  deriveReceiptId,
  deviceKeyRevokedView,
  exportReceiptInputSchema,
  exportReceiptOutputSchema,
  ingestReceiptInputSchema,
  ingestReceiptOutputSchema,
  issueReceiptInputSchema,
  issueReceiptOutputSchema,
  keyRevocationRepo,
  listReceiptsForClaimInputSchema,
  listReceiptsForClaimOutputSchema,
  paymentAcknowledgedView,
  paymentFinalizedView,
  receiptExportFileSchema,
  receiptIssuedEvent,
  receiptRepo,
  receiptSchema,
  receiptStatementSchema,
  receiptsErrors,
  registerReceiptClassifications,
  verifyReceiptInputSchema,
  verifyReceiptOutputSchema,
  type KeyLink,
  type KeyRevocationRecord,
  type Receipt,
  type ReceiptExportFile,
  type ReceiptKeyStatus,
  type ReceiptSecurityEnvelope,
  type ReceiptSignerRole,
  type ReceiptStatement,
  type ReceiptStatementType,
  type RelayReceipt,
  type TrustedReceiptTime,
  type VerifyReceiptOutput,
} from './schema.ts';

registerReceiptClassifications();

const ENCODER = new TextEncoder();
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const PAYEE_ALLOWED_CLAIM_STATUSES = new Set<string>(['acknowledged', 'confirmed', 'final']);

export interface QuarantineEntry {
  readonly cid: string;
  readonly bytes: number;
  readonly reason: string;
  readonly signerId: string;
  readonly storedAt: number;
}

export interface ReceiptRuntimeState {
  readonly quarantine: QuarantineEntry[];
  quarantineBytes: number;
  readonly partyHourWindows: Map<string, number[]>;
  readonly dailyIssueTimestamps: number[];
  readonly knownPartyDids: Set<string>;
}

export function createReceiptRuntimeState(): ReceiptRuntimeState {
  return {
    quarantine: [],
    quarantineBytes: 0,
    partyHourWindows: new Map(),
    dailyIssueTimestamps: [],
    knownPartyDids: new Set(),
  };
}

function byteLength(str: string): number {
  return ENCODER.encode(str).length;
}

function computeReceiptCid(envelope: ReceiptSecurityEnvelope, statement: ReceiptStatement): string {
  const canonical = jcs({ envelope, statement });
  return `sha256-${sha256Base64url(ENCODER.encode(canonical))}`;
}

function roleForStatementType(statementType: ReceiptStatementType): ReceiptSignerRole {
  return statementType === 'payer_asserts_paid' ? 'payer' : 'payee';
}

function roleMatchesClaim(claim: PaymentClaim, signerId: string, statementType: ReceiptStatementType): boolean {
  if (statementType === 'payer_asserts_paid') {
    return signerId === claim.payerId && claim.status !== 'expired';
  }
  return signerId === claim.payeeId && PAYEE_ALLOWED_CLAIM_STATUSES.has(claim.status);
}

function statementMatchesClaimAndDeal(statement: ReceiptStatement, claim: PaymentClaim, deal: Deal): boolean {
  return (
    statement.claimCid === claim.claimCid &&
    statement.dealId === claim.dealId &&
    statement.contextCid === deal.contextCid &&
    statement.amount.amount === claim.amount.amount &&
    statement.amount.currency === claim.amount.currency
  );
}

function getRecordedRevocation(scope: ReadScope, keyId: string, opts: ReceiptOptions): string | undefined {
  const stored = scope.repo(keyRevocationRepo).get(keyId);
  if (stored) return stored.data.effectiveFrom;
  const fromPort = opts.keyStatus?.getRevocation?.(keyId);
  return fromPort?.status === 'revoked' ? fromPort.revocationEffectiveFrom : undefined;
}

function recordQuarantine(state: ReceiptRuntimeState, entry: QuarantineEntry, isKnownParty: boolean): boolean {
  while (
    state.quarantine.length > 0 &&
    (state.quarantine.length >= MAX_QUARANTINE_ENTRIES || state.quarantineBytes + entry.bytes > MAX_QUARANTINE_BYTES)
  ) {
    if (!isKnownParty) return false;
    const evicted = state.quarantine.shift()!;
    state.quarantineBytes -= evicted.bytes;
  }
  if (state.quarantine.length >= MAX_QUARANTINE_ENTRIES || state.quarantineBytes + entry.bytes > MAX_QUARANTINE_BYTES) {
    return false;
  }
  state.quarantine.push(entry);
  state.quarantineBytes += entry.bytes;
  return true;
}

function checkRateWindow(buckets: number[], nowMs: number, windowMs: number, max: number): boolean {
  const cutoff = nowMs - windowMs;
  while (buckets.length > 0 && buckets[0]! <= cutoff) buckets.shift();
  if (buckets.length >= max) return false;
  buckets.push(nowMs);
  return true;
}

function trustedTimeFrom(
  receivedAt: string | undefined,
  relayReceipt: RelayReceipt | undefined,
  relayVerifier: ReceiptRelayReceiptVerifierPort | undefined,
  expectedReceiptCid: string | undefined,
): TrustedReceiptTime | undefined {
  if (
    relayReceipt &&
    expectedReceiptCid &&
    relayReceipt.receiptCid === expectedReceiptCid &&
    relayVerifier?.verify(relayReceipt, expectedReceiptCid)
  ) {
    return { source: 'relay', at: relayReceipt.at, relayId: relayReceipt.relayId };
  }
  if (receivedAt && isTimestamp(receivedAt)) {
    return { source: 'local', at: receivedAt };
  }
  return undefined;
}

function findAllReceiptsByIndex(
  scope: ReadScope,
  where: { claim?: string; key?: string; signer?: string },
): Result<StoredRecord<Receipt>[], AppError> {
  const out: StoredRecord<Receipt>[] = [];
  let cursor: string | undefined;
  for (;;) {
    const res = scope.repo(receiptRepo).query({ where, limit: 500, ...(cursor ? { cursor } : {}) });
    if (!res.ok) return res;
    out.push(...res.value.items);
    if (!res.value.nextCursor) return ok(out);
    cursor = res.value.nextCursor;
  }
}

function findAllReceiptsForClaim(scope: ReadScope, claimId: string): StoredRecord<Receipt>[] {
  const res = findAllReceiptsByIndex(scope, { claim: claimId });
  return res.ok ? res.value : [];
}

function buildKeyStatusInput(publicKey: Uint8Array | undefined, keyId: string, keyStatus: ReceiptKeyStatus): KeyStatusInput | undefined {
  if (!publicKey) return undefined;
  return {
    status: keyStatus === 'revoked_before_receipt' ? 'revoked' : 'active',
    keyId,
    publicKey,
    freshnessClass: 'fresh',
  };
}

export interface OfflineVerifyInput {
  readonly envelope: ReceiptSecurityEnvelope;
  readonly payload?: unknown;
  readonly statementType: ReceiptStatementType;
  readonly signerId: string;
  readonly signingKeyId: string;
  readonly keyLink: KeyLink;
  readonly signerRole: ReceiptSignerRole;
  readonly receivedAt?: string;
  readonly relayReceipt?: RelayReceipt;
}

export interface OfflineVerifyOptions {
  readonly deviceLinkVerifier: ReceiptDeviceLinkVerifierPort;
  readonly relayReceiptVerifier?: ReceiptRelayReceiptVerifierPort;
  readonly publicKey?: Uint8Array;
  readonly revocationEffectiveFrom?: string;
  readonly expectedBinding?: Readonly<Record<string, unknown>>;
  readonly nowMs?: number;
}

/**
 * Pure offline verification of a receipt envelope/file. Never requires network or vault state.
 * Key status is derived strictly from trustedReceiptTime (local receivedAt or verified relayReceipt),
 * never from signer's claimed signedAt.
 */
export async function verifyReceiptOffline(
  input: OfflineVerifyInput,
  opts: OfflineVerifyOptions,
): Promise<VerifyReceiptOutput> {
  const reasons: string[] = [];
  const payloadToCheck = input.payload !== undefined ? input.payload : input.envelope.payload;
  const parsedStatement = receiptStatementSchema.safeParse(payloadToCheck);
  const expectedReceiptCid = parsedStatement.success ? computeReceiptCid(input.envelope, parsedStatement.data) : undefined;
  const trustedReceiptTime = trustedTimeFrom(input.receivedAt, input.relayReceipt, opts.relayReceiptVerifier, expectedReceiptCid);
  const keyStatus = deriveKeyStatus(trustedReceiptTime, opts.revocationEffectiveFrom);
  const linkRes = opts.deviceLinkVerifier.verifyLink({
    signerId: input.signerId,
    signingKeyId: input.signingKeyId,
    keyLink: input.keyLink,
  });
  const partyBinding = linkRes.verified ? 'verified' : 'unverified';
  const pubKey = linkRes.publicKey ?? opts.publicKey;

  const verifyResult = await verify(
    input.envelope,
    {
      expectedContext: RECEIPT_SIGN_CONTEXT,
      ...(opts.expectedBinding ? { expectedBinding: opts.expectedBinding } : {}),
    },
    buildKeyStatusInput(pubKey, input.signingKeyId, keyStatus),
    payloadToCheck,
    opts.nowMs !== undefined ? { now: opts.nowMs } : {},
  );

  if (input.envelope.kid !== input.signingKeyId) {
    reasons.push('COMMERCE_RECEIPT_SIGNATURE_INVALID');
  }
  if (!verifyResult.accepted) {
    if (verifyResult.reason) reasons.push(verifyResult.reason);
    reasons.push(
      verifyResult.reason === 'SECURITY_KEY_REVOKED'
        ? 'COMMERCE_RECEIPT_KEY_REVOKED'
        : 'COMMERCE_RECEIPT_SIGNATURE_INVALID',
    );
  }
  if (keyStatus === 'revoked_before_receipt' && !reasons.includes('COMMERCE_RECEIPT_KEY_REVOKED')) {
    reasons.push('COMMERCE_RECEIPT_KEY_REVOKED');
  }

  const accepted =
    verifyResult.accepted &&
    input.envelope.kid === input.signingKeyId &&
    keyStatus !== 'revoked_before_receipt';
  const result = accepted ? 'valid' : 'invalid';
  const label = buildReceiptLabel(result, partyBinding, keyStatus, input.signerRole, trustedReceiptTime);

  return {
    accepted,
    result,
    reasons: [...new Set(reasons)],
    signerId: input.signerId,
    signingKeyId: input.signingKeyId,
    partyBinding,
    signedAt: input.envelope.signedAt,
    keyStatus,
    ...(trustedReceiptTime ? { trustedReceiptTime } : {}),
    label,
    disclaimer: RECEIPT_DISCLAIMER,
  };
}

function makeReceiptExportFile(receipt: Receipt): ReceiptExportFile {
  return {
    format: RECEIPT_EXPORT_FORMAT,
    claimId: receipt.claimId,
    statementType: receipt.statementType,
    statement: receipt.statement,
    signerId: receipt.signerId,
    signingKeyId: receipt.signingKeyId,
    signerRole: receipt.signerRole,
    keyLink: receipt.keyLink,
    signedAt: receipt.signedAt,
    ...(receipt.relayReceipt ? { relayReceipt: receipt.relayReceipt } : {}),
    envelope: receipt.envelope,
    sig: receipt.sig,
    receiptCid: receipt.receiptCid,
    disclaimer: RECEIPT_DISCLAIMER,
  };
}

function emitIssued(ctx: CommandContext, receipt: Receipt, deal: Deal, provenance: 'local' | 'peer'): void {
  ctx.emit(receiptIssuedEvent, {
    aggregate: { type: 'commerce_receipt', id: receipt.id },
    revision: 1,
    payload: {
      receiptId: receipt.id,
      claimId: receipt.claimId,
      dealId: receipt.dealId,
      statementType: receipt.statementType,
      signerId: receipt.signerId,
      signingKeyId: receipt.signingKeyId,
      parties: deal.parties.map((p) => ({ did: p.did, role: p.role })),
      partyBinding: receipt.verification.partyBinding,
      provenance,
    },
  });
}

function resolveClaimForIngest(
  tx: ReadScope,
  opts: ReceiptOptions,
  claimId: string | undefined,
  statement: ReceiptStatement,
): PaymentClaim | undefined {
  if (claimId) return opts.claims.getClaim(tx, claimId);
  return opts.claims.getClaimByCid?.(tx, statement.claimCid);
}

function ingestError(code: 'COMMERCE_RECEIPT_SIGNATURE_INVALID' | 'COMMERCE_RECEIPT_ROLE' | 'COMMERCE_RECEIPT_MISMATCH' | 'COMMERCE_RECEIPT_PARTY_UNBOUND' | 'COMMERCE_RECEIPT_KEY_REVOKED' | 'COMMERCE_RECEIPT_SKEW', reason: string): AppError {
  return receiptsErrors.make(code, { params: { reason } });
}

export function receiptsDefinitions(opts: ReceiptOptions, sharedState?: ReceiptRuntimeState) {
  const state = sharedState ?? createReceiptRuntimeState();

  const issueCommand = defineCommand({
    name: 'commerce.receipt.issue',
    module: RECEIPTS_MODULE,
    capability: 'commerce.receipt.issue',
    input: issueReceiptInputSchema,
    output: issueReceiptOutputSchema,
    idempotent: true,
    surface: 'vault',
    auth: 'required',
    async handler(ctx, input) {
      const claim = opts.claims.getClaim(ctx.tx, input.claimId);
      if (!claim) return err(appError('NOT_FOUND'));
      const deal = opts.claims.getDeal(ctx.tx, claim.dealId);
      if (!deal) return err(appError('NOT_FOUND'));

      const signerId = opts.signer.signerId;
      if (signerId !== claim.payerId && signerId !== claim.payeeId) {
        return err(appError('NOT_FOUND'));
      }
      const otherParty = signerId === claim.payerId ? claim.payeeId : claim.payerId;
      if (opts.blockPort?.isBlockedEither(signerId, otherParty)) {
        return err(appError('BLOCKED_PARTY'));
      }
      if (!roleMatchesClaim(claim, signerId, input.statementType)) {
        return err(receiptsErrors.make('COMMERCE_RECEIPT_ROLE'));
      }
      if (!claim.claimCid) {
        return err(receiptsErrors.make('COMMERCE_RECEIPT_MISMATCH'));
      }
      const claimCid = claim.claimCid;

      const nowMs = ctx.clock.now();
      const signedAt = input.signedAt ?? ctx.clock.iso();
      if (parseIso(signedAt) - nowMs > MAX_RECEIPT_FUTURE_SKEW_MS) {
        return err(receiptsErrors.make('COMMERCE_RECEIPT_SKEW'));
      }
      if (!checkRateWindow(state.dailyIssueTimestamps, nowMs, DAY_MS, MAX_RECEIPTS_PER_DAY)) {
        return err(appError('RATE_LIMITED'));
      }

      const existing = findAllReceiptsForClaim(ctx.tx, input.claimId);
      if (existing.some((r) => r.data.signerId === signerId && r.data.statementType === input.statementType)) {
        return err(appError('CONFLICT_STATE'));
      }

      const statement: ReceiptStatement = {
        claimCid,
        dealId: claim.dealId,
        contextCid: deal.contextCid,
        amount: { amount: claim.amount.amount, currency: claim.amount.currency },
        method: claim.method,
        ...(input.text !== undefined ? { text: input.text } : {}),
      };

      const signedRes = await sign(RECEIPT_SIGN_CONTEXT, statement, opts.signer.keyHandle, {
        inline: true,
        signedAt,
        now: nowMs,
      });
      if (!signedRes.ok) return signedRes;
      const envelope = signedRes.value as ReceiptSecurityEnvelope;

      const revEffective = getRecordedRevocation(ctx.tx, opts.signer.keyHandle.kid, opts);
      const localTime: TrustedReceiptTime = { source: 'local', at: ctx.clock.iso() };
      const verified = await verifyReceiptOffline(
        {
          envelope,
          statementType: input.statementType,
          signerId,
          signingKeyId: opts.signer.keyHandle.kid,
          keyLink: opts.signer.keyLink,
          signerRole: roleForStatementType(input.statementType),
          receivedAt: localTime.at,
        },
        {
          deviceLinkVerifier: opts.deviceLinkVerifier,
          publicKey: opts.signer.keyHandle.publicKey,
          revocationEffectiveFrom: revEffective,
          expectedBinding: {
            claimCid,
            dealId: claim.dealId,
            contextCid: deal.contextCid,
          },
          nowMs,
        },
      );
      if (!verified.accepted) {
        return err(receiptsErrors.make(
          verified.keyStatus === 'revoked_before_receipt'
            ? 'COMMERCE_RECEIPT_KEY_REVOKED'
            : 'COMMERCE_RECEIPT_SIGNATURE_INVALID',
        ));
      }

      const receiptId = deriveReceiptId(claim.id, signerId, input.statementType);
      const receiptCid = computeReceiptCid(envelope, statement);
      const receipt: Receipt = {
        id: receiptId,
        vaultId: opts.vaultId as Id<string>,
        claimId: claim.id,
        dealId: claim.dealId,
        statementType: input.statementType,
        statement,
        signerId,
        signingKeyId: opts.signer.keyHandle.kid,
        keyLink: opts.signer.keyLink,
        signerRole: roleForStatementType(input.statementType),
        signedAt: envelope.signedAt,
        receivedAt: localTime.at,
        envelope,
        sig: envelope.sig,
        envelopeMode: 'inline',
        receiptCid,
        verification: {
          checkedAt: localTime.at,
          accepted: true,
          result: 'valid',
          partyBinding: verified.partyBinding,
          keyStatus: verified.keyStatus,
          trustedReceiptTime: localTime,
          ...(revEffective ? { revocationEffectiveFrom: revEffective } : {}),
          provenance: 'local',
        },
        peerSync: 'prepared',
        revision: 1,
      };

      const put = ctx.tx.repo(receiptRepo).put(receiptId, receipt, { expectedRevision: 0 });
      if (!put.ok) return put;
      state.knownPartyDids.add(claim.payerId);
      state.knownPartyDids.add(claim.payeeId);
      emitIssued(ctx, receipt, deal, 'local');

      return ok({
        receiptId,
        receiptCid,
        signerId,
        signingKeyId: receipt.signingKeyId,
        signedAt: receipt.signedAt,
        peerSync: receipt.peerSync,
      });
    },
  });

  const ingestCommand = defineCommand({
    name: 'commerce.receipt.ingest',
    module: RECEIPTS_MODULE,
    capability: 'commerce.receipt.ingest',
    input: ingestReceiptInputSchema,
    output: ingestReceiptOutputSchema,
    idempotent: true,
    surface: 'vault',
    auth: 'required',
    async handler(ctx, input) {
      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      const rawPayload = input.payload !== undefined ? input.payload : input.envelope.payload;
      const statementParsed = receiptStatementSchema.safeParse(rawPayload);
      if (!statementParsed.success) {
        const bytes = byteLength(JSON.stringify(input.envelope));
        recordQuarantine(state, { cid: input.envelope.payloadHash, bytes, reason: 'SECURITY_PAYLOAD_HASH_MISMATCH', signerId: input.signerId, storedAt: nowMs }, state.knownPartyDids.has(input.signerId));
        return err(ingestError('COMMERCE_RECEIPT_SIGNATURE_INVALID', rawPayload === undefined ? 'missing_payload' : 'invalid_statement'));
      }
      const statement = statementParsed.data;
      const receiptCid = computeReceiptCid(input.envelope, statement);

      const claim = resolveClaimForIngest(ctx.tx, opts, input.claimId, statement);
      if (!claim) {
        recordQuarantine(state, { cid: receiptCid, bytes: byteLength(JSON.stringify(input.envelope)), reason: 'claim_unknown', signerId: input.signerId, storedAt: nowMs }, false);
        return ok({ outcome: 'quarantined' as const, reason: 'claim_unknown' });
      }
      const deal = opts.claims.getDeal(ctx.tx, claim.dealId);
      if (!deal) {
        recordQuarantine(state, { cid: receiptCid, bytes: byteLength(JSON.stringify(input.envelope)), reason: 'claim_unknown', signerId: input.signerId, storedAt: nowMs }, false);
        return ok({ outcome: 'quarantined' as const, reason: 'claim_unknown' });
      }

      state.knownPartyDids.add(claim.payerId);
      state.knownPartyDids.add(claim.payeeId);

      // Deduplicate by receiptCid before rate limits or block side effects
      const existing = findAllReceiptsForClaim(ctx.tx, claim.id);
      if (existing.some((r) => r.data.receiptCid === receiptCid)) {
        return ok({ outcome: 'duplicate' as const });
      }

      // V10: blocked party dropped silently unless Deal has open dispute
      const receiver = opts.localPrincipal();
      const blocked = opts.blockPort?.isBlockedEither(receiver, input.signerId) ?? false;
      const openDispute = opts.disputePort?.hasOpenDispute(deal.id) ?? false;
      if (blocked && !openDispute) {
        return ok({ outcome: 'dropped' as const, reason: 'blocked' });
      }

      // Per-party hourly rate limit (20/hour)
      const isKnownParty = input.signerId === claim.payerId || input.signerId === claim.payeeId;
      if (isKnownParty) {
        const bucket = state.partyHourWindows.get(input.signerId) ?? [];
        state.partyHourWindows.set(input.signerId, bucket);
        if (!checkRateWindow(bucket, nowMs, HOUR_MS, MAX_INGEST_PER_HOUR_PER_PARTY)) {
          recordQuarantine(state, { cid: receiptCid, bytes: byteLength(JSON.stringify(input.envelope)), reason: 'rate_limited', signerId: input.signerId, storedAt: nowMs }, true);
          return ok({ outcome: 'quarantined' as const, reason: 'rate_limited' });
        }
      }

      // V01: signer must be a party to the claim
      if (!isKnownParty) {
        recordQuarantine(state, { cid: receiptCid, bytes: byteLength(JSON.stringify(input.envelope)), reason: 'signer_not_party', signerId: input.signerId, storedAt: nowMs }, false);
        return ok({ outcome: 'quarantined' as const, reason: 'signer_not_party' });
      }

      // V07: future clock skew check on signedAt
      if (parseIso(input.envelope.signedAt) - nowMs > MAX_RECEIPT_FUTURE_SKEW_MS) {
        recordQuarantine(state, { cid: receiptCid, bytes: byteLength(JSON.stringify(input.envelope)), reason: 'clock_skew', signerId: input.signerId, storedAt: nowMs }, true);
        return err(ingestError('COMMERCE_RECEIPT_SKEW', 'clock_skew'));
      }

      // V03: claim/deal/context/amount/currency binding check
      if (!statementMatchesClaimAndDeal(statement, claim, deal)) {
        recordQuarantine(state, { cid: receiptCid, bytes: byteLength(JSON.stringify(input.envelope)), reason: 'claim_mismatch', signerId: input.signerId, storedAt: nowMs }, true);
        return err(ingestError('COMMERCE_RECEIPT_MISMATCH', 'claim_mismatch'));
      }

      // V02: role matches statementType and claim state
      if (!roleMatchesClaim(claim, input.signerId, input.statementType)) {
        recordQuarantine(state, { cid: receiptCid, bytes: byteLength(JSON.stringify(input.envelope)), reason: 'wrong_role', signerId: input.signerId, storedAt: nowMs }, true);
        return err(ingestError('COMMERCE_RECEIPT_ROLE', 'wrong_role'));
      }

      const revEffective = getRecordedRevocation(ctx.tx, input.signingKeyId, opts);
      const trustedTime = trustedTimeFrom(nowIso, input.relayReceipt, opts.relayReceiptVerifier, receiptCid) ?? { source: 'local' as const, at: nowIso };
      const fallbackPub = opts.keyStatus?.getPublicKey?.(input.signingKeyId);
      const verified = await verifyReceiptOffline(
        {
          envelope: input.envelope,
          payload: input.payload,
          statementType: input.statementType,
          signerId: input.signerId,
          signingKeyId: input.signingKeyId,
          keyLink: input.keyLink,
          signerRole: roleForStatementType(input.statementType),
          receivedAt: nowIso,
          ...(input.relayReceipt ? { relayReceipt: input.relayReceipt } : {}),
        },
        {
          deviceLinkVerifier: opts.deviceLinkVerifier,
          relayReceiptVerifier: opts.relayReceiptVerifier,
          publicKey: fallbackPub,
          revocationEffectiveFrom: revEffective,
          expectedBinding: {
            claimCid: statement.claimCid,
            dealId: claim.dealId,
            contextCid: deal.contextCid,
          },
          nowMs,
        },
      );

      if (verified.keyStatus === 'revoked_before_receipt') {
        recordQuarantine(state, { cid: receiptCid, bytes: byteLength(JSON.stringify(input.envelope)), reason: 'key_revoked', signerId: input.signerId, storedAt: nowMs }, true);
        return err(ingestError('COMMERCE_RECEIPT_KEY_REVOKED', 'key_revoked'));
      }

      if (!verified.accepted) {
        const f16Reason = verified.reasons[0] ?? 'signature_invalid';
        recordQuarantine(state, { cid: receiptCid, bytes: byteLength(JSON.stringify(input.envelope)), reason: f16Reason, signerId: input.signerId, storedAt: nowMs }, true);
        return err(ingestError('COMMERCE_RECEIPT_SIGNATURE_INVALID', f16Reason));
      }

      if (verified.partyBinding !== 'verified') {
        recordQuarantine(state, { cid: receiptCid, bytes: byteLength(JSON.stringify(input.envelope)), reason: 'party_unbound', signerId: input.signerId, storedAt: nowMs }, true);
        return err(ingestError('COMMERCE_RECEIPT_PARTY_UNBOUND', 'party_unbound'));
      }

      // V06: unique (claimId, signerId, statementType)
      if (existing.some((r) => r.data.signerId === input.signerId && r.data.statementType === input.statementType)) {
        return err(appError('CONFLICT_STATE'));
      }

      const receiptId = deriveReceiptId(claim.id, input.signerId, input.statementType);
      const envelopeMode = input.envelope.payload !== undefined ? 'inline' : 'hash_only';
      const notificationsSuppressed = blocked && openDispute;
      const receipt: Receipt = {
        id: receiptId,
        vaultId: opts.vaultId as Id<string>,
        claimId: claim.id,
        dealId: claim.dealId,
        statementType: input.statementType,
        statement,
        signerId: input.signerId,
        signingKeyId: input.signingKeyId,
        keyLink: input.keyLink,
        signerRole: roleForStatementType(input.statementType),
        signedAt: input.envelope.signedAt,
        receivedAt: nowIso,
        ...(input.relayReceipt ? { relayReceipt: input.relayReceipt } : {}),
        envelope: input.envelope,
        sig: input.envelope.sig,
        envelopeMode,
        receiptCid,
        verification: {
          checkedAt: nowIso,
          accepted: true,
          result: 'valid',
          partyBinding: 'verified',
          keyStatus: verified.keyStatus,
          trustedReceiptTime: trustedTime,
          ...(revEffective ? { revocationEffectiveFrom: revEffective } : {}),
          provenance: 'peer',
        },
        peerSync: 'local_committed',
        ...(notificationsSuppressed ? { notificationsSuppressed: true } : {}),
        revision: 1,
      };

      const put = ctx.tx.repo(receiptRepo).put(receiptId, receipt, { expectedRevision: 0 });
      if (!put.ok) return put;
      emitIssued(ctx, receipt, deal, 'peer');

      return ok({
        outcome: 'stored' as const,
        receiptId,
        ...(notificationsSuppressed ? { notificationsSuppressed: true } : {}),
      });
    },
  });

  const verifyQuery = defineQuery({
    name: 'commerce.receipt.verify',
    module: RECEIPTS_MODULE,
    capability: 'commerce.receipt.read',
    input: verifyReceiptInputSchema,
    output: verifyReceiptOutputSchema,
    surface: 'vault',
    auth: 'public',
    async handler(ctx, input) {
      if ('file' in input) {
        if (byteLength(input.file) > MAX_RECEIPT_FILE_VERIFY_BYTES) {
          return err(appError('PAYLOAD_TOO_LARGE'));
        }
        let parsedJson: unknown;
        try {
          parsedJson = parseStrictJson(input.file, {
            maxBytes: MAX_RECEIPT_FILE_VERIFY_BYTES,
            maxRawBytes: MAX_RECEIPT_FILE_VERIFY_BYTES,
          });
        } catch {
          return err(appError('VALIDATION_FAILED', { fields: [{ path: 'file', code: 'INVALID_JSON' }] }));
        }
        const fileRes = receiptExportFileSchema.safeParse(parsedJson);
        if (!fileRes.success) {
          return err(appError('VALIDATION_FAILED', { fields: [{ path: 'file', code: 'INVALID_RECEIPT_FILE' }] }));
        }
        const file = fileRes.data;
        const mismatchReasons: string[] = [];
        if (file.signerRole !== roleForStatementType(file.statementType)) {
          mismatchReasons.push('COMMERCE_RECEIPT_ROLE');
        }
        if (file.sig !== file.envelope.sig) {
          mismatchReasons.push('COMMERCE_RECEIPT_SIGNATURE_INVALID');
        }
        if (file.signedAt !== file.envelope.signedAt) {
          mismatchReasons.push('COMMERCE_RECEIPT_MISMATCH');
        }
        if (file.receiptCid !== computeReceiptCid(file.envelope, file.statement)) {
          mismatchReasons.push('COMMERCE_RECEIPT_MISMATCH');
        }
        const revEffective = getRecordedRevocation(ctx.tx, file.signingKeyId, opts);
        const verified = await verifyReceiptOffline(
          {
            envelope: file.envelope,
            payload: file.statement,
            statementType: file.statementType,
            signerId: file.signerId,
            signingKeyId: file.signingKeyId,
            keyLink: file.keyLink,
            signerRole: file.signerRole,
            ...(file.relayReceipt ? { relayReceipt: file.relayReceipt } : {}),
          },
          {
            deviceLinkVerifier: opts.deviceLinkVerifier,
            relayReceiptVerifier: opts.relayReceiptVerifier,
            publicKey: opts.keyStatus?.getPublicKey?.(file.signingKeyId),
            revocationEffectiveFrom: revEffective,
            expectedBinding: {
              claimCid: file.statement.claimCid,
              dealId: file.statement.dealId,
              contextCid: file.statement.contextCid,
            },
            nowMs: ctx.clock.now(),
          },
        );
        if (mismatchReasons.length > 0) {
          return ok({
            ...verified,
            accepted: false,
            result: 'invalid' as const,
            reasons: [...new Set([...mismatchReasons, ...verified.reasons])],
            label: 'Invalid',
          });
        }
        return ok(verified);
      }

      const stored = ctx.tx.repo(receiptRepo).get(input.receiptId);
      if (!stored) return err(appError('NOT_FOUND'));
      const receipt = stored.data;
      const revEffective =
        getRecordedRevocation(ctx.tx, receipt.signingKeyId, opts) ??
        receipt.verification.revocationEffectiveFrom;
      const verified = await verifyReceiptOffline(
        {
          envelope: receipt.envelope,
          payload: receipt.statement,
          statementType: receipt.statementType,
          signerId: receipt.signerId,
          signingKeyId: receipt.signingKeyId,
          keyLink: receipt.keyLink,
          signerRole: receipt.signerRole,
          ...(receipt.receivedAt ? { receivedAt: receipt.receivedAt } : {}),
          ...(receipt.relayReceipt ? { relayReceipt: receipt.relayReceipt } : {}),
        },
        {
          deviceLinkVerifier: opts.deviceLinkVerifier,
          relayReceiptVerifier: opts.relayReceiptVerifier,
          publicKey: opts.keyStatus?.getPublicKey?.(receipt.signingKeyId),
          revocationEffectiveFrom: revEffective,
          expectedBinding: {
            claimCid: receipt.statement.claimCid,
            dealId: receipt.statement.dealId,
            contextCid: receipt.statement.contextCid,
          },
          nowMs: ctx.clock.now(),
        },
      );
      return ok(verified);
    },
  });

  const exportQuery = defineQuery({
    name: 'commerce.receipt.export',
    module: RECEIPTS_MODULE,
    capability: 'commerce.receipt.read',
    input: exportReceiptInputSchema,
    output: exportReceiptOutputSchema,
    surface: 'vault',
    auth: 'required',
    handler(ctx, input) {
      const stored = ctx.tx.repo(receiptRepo).get(input.receiptId);
      if (!stored) return err(appError('NOT_FOUND'));
      const fileObj = makeReceiptExportFile(stored.data);
      const file = jcs(fileObj);
      const sizeBytes = byteLength(file);
      if (sizeBytes > MAX_RECEIPT_EXPORT_BYTES) return err(appError('PAYLOAD_TOO_LARGE'));
      return ok({ file, sizeBytes });
    },
  });

  const listQuery = defineQuery({
    name: 'commerce.receipt.list_for_claim',
    module: RECEIPTS_MODULE,
    capability: 'commerce.receipt.read',
    input: listReceiptsForClaimInputSchema,
    output: listReceiptsForClaimOutputSchema,
    surface: 'vault',
    auth: 'required',
    handler(ctx, input) {
      const claim = opts.claims.getClaim(ctx.tx, input.claimId);
      if (!claim) return err(appError('NOT_FOUND'));
      const items = findAllReceiptsForClaim(ctx.tx, input.claimId).map((r) => r.data);
      return ok({ items });
    },
  });

  const onDeviceKeyRevoked = defineSubscriber({
    name: 'commerce.receipt_key_revoked',
    module: RECEIPTS_MODULE,
    events: [deviceKeyRevokedView],
    handler(ctx, env) {
      const { keyId, effectiveFrom } = env.payload;
      const revRepo = ctx.tx.repo(keyRevocationRepo);
      const existingRev = revRepo.get(keyId);
      if (existingRev && existingRev.data.effectiveFrom <= effectiveFrom) {
        return ok(undefined);
      }
      const record: KeyRevocationRecord = {
        keyId,
        effectiveFrom,
        recordedAt: ctx.clock.iso(),
      };
      const putRev = revRepo.put(keyId, record, { expectedRevision: existingRev?.revision ?? 0 });
      if (!putRev.ok) return err(putRev.error);

      const rowsRes = findAllReceiptsByIndex(ctx.tx, { key: keyId });
      if (!rowsRes.ok) return err(rowsRes.error);
      for (const row of rowsRes.value) {
        const trustedTime =
          row.data.verification.trustedReceiptTime ??
          trustedTimeFrom(row.data.receivedAt, row.data.relayReceipt, opts.relayReceiptVerifier, row.data.receiptCid);
        const keyStatus = deriveKeyStatus(trustedTime, effectiveFrom);
        const updated: Receipt = {
          ...row.data,
          verification: {
            ...row.data.verification,
            checkedAt: ctx.clock.iso(),
            keyStatus,
            revocationEffectiveFrom: effectiveFrom,
          },
          revision: row.data.revision + 1,
        };
        const put = ctx.tx.repo(receiptRepo).put(row.id, updated, { expectedRevision: row.revision });
        if (!put.ok) return err(put.error);
      }
      return ok(undefined);
    },
  });

  const onDeletionCompleted = defineSubscriber({
    name: 'commerce.receipt_deletion_completed',
    module: RECEIPTS_MODULE,
    events: [deletionCompletedView],
    handler(ctx, env) {
      const { did, pseudonym } = env.payload;
      if (!did || !pseudonym) return ok(undefined);
      const rowsRes = findAllReceiptsByIndex(ctx.tx, { signer: did });
      if (!rowsRes.ok) return err(rowsRes.error);
      for (const row of rowsRes.value) {
        const updated: Receipt = {
          ...row.data,
          signerId: pseudonym,
          unverifiableAfterPseudonymization: true,
          revision: row.data.revision + 1,
        };
        const put = ctx.tx.repo(receiptRepo).put(row.id, updated, { expectedRevision: row.revision });
        if (!put.ok) return err(put.error);
      }
      return ok(undefined);
    },
  });

  const onPaymentAcknowledged = defineSubscriber({
    name: 'commerce.receipt_payment_acknowledged',
    module: RECEIPTS_MODULE,
    events: [paymentAcknowledgedView],
    handler() {
      // Prompt-only event: receipts are never auto-signed.
      return ok(undefined);
    },
  });

  const onPaymentFinalized = defineSubscriber({
    name: 'commerce.receipt_payment_finalized',
    module: RECEIPTS_MODULE,
    events: [paymentFinalizedView],
    handler() {
      // Prompt-only event: receipts are never auto-signed.
      return ok(undefined);
    },
  });

  return [
    issueCommand,
    ingestCommand,
    verifyQuery,
    exportQuery,
    listQuery,
    onDeviceKeyRevoked,
    onDeletionCompleted,
    onPaymentAcknowledged,
    onPaymentFinalized,
  ] as const;
}

/**
 * Registers classrup.commerce.receipt/v1 with F09.S01.M01's commerce.statement.ingest dispatcher.
 */
export function createReceiptStatementHandler(
  opts: ReceiptOptions,
  sharedState?: ReceiptRuntimeState,
  onApply?: StatementHandlerPort['apply'],
): StatementHandlerPort {
  const state = sharedState ?? createReceiptRuntimeState();
  return {
    types: [RECEIPT_SCHEMA],
    signerRole: () => 'party',
    apply(tx: WriteScope, envelope, deal) {
      const parsed = ingestReceiptInputSchema.safeParse(envelope.payload);
      if (!parsed.success) {
        recordQuarantine(
          state,
          { cid: envelope.cid, bytes: byteLength(JSON.stringify(envelope)), reason: 'invalid_statement', signerId: envelope.author, storedAt: Date.parse(envelope.createdAt) || 0 },
          false,
        );
        return ok({ outcome: 'quarantined', reason: 'invalid_statement' });
      }
      const input = parsed.data;
      const rawPayload = input.payload !== undefined ? input.payload : input.envelope.payload;
      const stmtParsed = receiptStatementSchema.safeParse(rawPayload);
      if (!stmtParsed.success) {
        return ok({ outcome: 'quarantined', reason: 'invalid_statement' });
      }
      const receiptCid = computeReceiptCid(input.envelope, stmtParsed.data);
      const claim = resolveClaimForIngest(tx, opts, input.claimId, stmtParsed.data);
      if (!claim) {
        return ok({ outcome: 'quarantined', reason: 'claim_unknown' });
      }
      const existing = findAllReceiptsForClaim(tx, claim.id);
      if (existing.some((r) => r.data.receiptCid === receiptCid)) {
        return ok({ outcome: 'duplicate' });
      }
      if (deal.id !== claim.dealId || !statementMatchesClaimAndDeal(stmtParsed.data, claim, deal)) {
        return ok({ outcome: 'quarantined', reason: 'claim_mismatch' });
      }
      if (!roleMatchesClaim(claim, input.signerId, input.statementType)) {
        return ok({ outcome: 'quarantined', reason: 'wrong_role' });
      }
      if (!onApply) {
        return err(appError('DEPENDENCY_UNAVAILABLE', { params: { reason: 'receipt_ingest_unconfigured' } }));
      }
      return onApply(tx, envelope, deal);
    },
  };
}

const READ_PAGE_SIZE = 500;

function readAllReceipts(tx: Tx, tenantId: string): StoredRecord<Receipt>[] {
  const out: StoredRecord<Receipt>[] = [];
  let after: { value: null; id: string } | undefined;
  for (;;) {
    const rows = tx.records.query<Receipt>({
      tenant: tenantId,
      type: receiptRepo.type,
      filters: [],
      orderSlot: 0,
      dir: 'asc',
      limit: READ_PAGE_SIZE,
      ...(after ? { after } : {}),
    });
    out.push(...rows);
    if (rows.length < READ_PAGE_SIZE) return out;
    const last = rows[rows.length - 1]!;
    after = { value: null, id: last.id };
  }
}

function idxOfReceipt(r: Receipt): [string | null, string | null, string | null, string | null] {
  return [r.claimId, r.dealId, r.signingKeyId, r.signerId];
}

function sameReceiptRecord(a: Receipt, b: Receipt): boolean {
  return jcs(a) === jcs(b);
}

export function createReceiptExportSectionPort(opts: ReceiptOptions, storage: Storage) {
  return {
    section() {
      return {
        name: RECEIPT_EXPORT_SECTION,
        moduleId: RECEIPTS_MODULE,
        schemas: [RECEIPT_SCHEMA],
        media: false,
        classifications: { [RECEIPT_SCHEMA]: RECEIPT_CLASSIFICATION_MAP.fields },
      };
    },
    async count(snapshot: { readonly tenantId: string }): Promise<number> {
      return storage.read((tx) => readAllReceipts(tx, snapshot.tenantId).length);
    },
    async *lines(snapshot: { readonly tenantId: string }): AsyncIterable<{ readonly schema: string; readonly record: unknown }> {
      const rows = await storage.read((tx) => readAllReceipts(tx, snapshot.tenantId));
      for (const r of rows) yield { schema: RECEIPT_SCHEMA, record: r.data };
    },
    async importLines(
      lines: AsyncIterable<{ readonly schema: string; readonly record: unknown }>,
      ctx: { readonly tenantId: string; readonly dryRun: boolean },
    ): Promise<{ imported: number; skippedIdentical: number; conflicts: Array<{ id: string; reason: string }>; skippedInvalid: Array<{ reason: string }> }> {
      let imported = 0;
      let skippedIdentical = 0;
      const conflicts: Array<{ id: string; reason: string }> = [];
      const skippedInvalid: Array<{ reason: string }> = [];
      const seenInBatch = new Map<string, Receipt>();
      const toWrite: Receipt[] = [];
      for await (const line of lines) {
        if (line.schema !== RECEIPT_SCHEMA) continue;
        const parsed = receiptSchema.safeParse(line.record);
        if (!parsed.success) {
          skippedInvalid.push({ reason: 'INVALID_RECORD' });
          continue;
        }
        const rec = parsed.data;
        const revEffective =
          opts.keyStatus?.getRevocation?.(rec.signingKeyId)?.revocationEffectiveFrom ??
          rec.verification.revocationEffectiveFrom;
        // Import time is NEVER a trusted receipt time: revoked keys without stored receivedAt read revoked_receipt_time_unknown.
        const verified = await verifyReceiptOffline(
          {
            envelope: rec.envelope,
            payload: rec.statement,
            statementType: rec.statementType,
            signerId: rec.signerId,
            signingKeyId: rec.signingKeyId,
            keyLink: rec.keyLink,
            signerRole: rec.signerRole,
            ...(rec.receivedAt ? { receivedAt: rec.receivedAt } : {}),
            ...(rec.relayReceipt ? { relayReceipt: rec.relayReceipt } : {}),
          },
          {
            deviceLinkVerifier: opts.deviceLinkVerifier,
            relayReceiptVerifier: opts.relayReceiptVerifier,
            publicKey: opts.keyStatus?.getPublicKey?.(rec.signingKeyId),
            revocationEffectiveFrom: revEffective,
            expectedBinding: {
              claimCid: rec.statement.claimCid,
              dealId: rec.statement.dealId,
              contextCid: rec.statement.contextCid,
            },
          },
        );
        if (!verified.accepted && verified.keyStatus !== 'revoked_receipt_time_unknown') {
          skippedInvalid.push({ reason: verified.reasons[0] ?? 'SIGNATURE_INVALID' });
          continue;
        }
        const normalized: Receipt = {
          ...rec,
          vaultId: ctx.tenantId as Id<string>,
          verification: {
            ...rec.verification,
            accepted: verified.accepted,
            result: verified.result,
            partyBinding: verified.partyBinding,
            keyStatus: verified.keyStatus,
            ...(revEffective ? { revocationEffectiveFrom: revEffective } : {}),
          },
        };
        const prev = seenInBatch.get(normalized.id);
        if (prev) {
          if (sameReceiptRecord(prev, normalized)) {
            skippedIdentical += 1;
          } else {
            conflicts.push({ id: normalized.id, reason: 'CONFLICT_BATCH_DUPLICATE' });
          }
          continue;
        }
        seenInBatch.set(normalized.id, normalized);
        toWrite.push(normalized);
      }
      if (toWrite.length > 0) {
        if (ctx.dryRun) {
          await storage.read((tx) => {
            for (const rec of toWrite) {
              const existing = tx.records.get<Receipt>(ctx.tenantId, receiptRepo.type, rec.id);
              if (existing) {
                if (sameReceiptRecord(existing.data, rec)) {
                  skippedIdentical += 1;
                } else {
                  conflicts.push({ id: rec.id, reason: 'CONFLICT_EXISTING' });
                }
                continue;
              }
              imported += 1;
            }
          });
        } else {
          const txRes = await storage.transaction((tx) => {
            let txImported = 0;
            let txSkipped = 0;
            const txConflicts: Array<{ id: string; reason: string }> = [];
            const txInvalid: Array<{ reason: string }> = [];
            for (const rec of toWrite) {
              const existing = tx.records.get<Receipt>(ctx.tenantId, receiptRepo.type, rec.id);
              if (existing) {
                if (sameReceiptRecord(existing.data, rec)) {
                  txSkipped += 1;
                } else {
                  txConflicts.push({ id: rec.id, reason: 'CONFLICT_EXISTING' });
                }
                continue;
              }
              const put = tx.records.put({
                tenant: ctx.tenantId,
                type: receiptRepo.type,
                id: rec.id,
                data: rec,
                idx: idxOfReceipt(rec),
                expectedRevision: 0,
                now: 0,
              });
              if (!put.ok) {
                if (put.error.code === 'CONFLICT_REVISION' || put.error.code === 'CONFLICT_STATE') {
                  txConflicts.push({ id: rec.id, reason: put.error.code });
                } else {
                  txInvalid.push({ reason: put.error.code });
                }
                continue;
              }
              txImported += 1;
            }
            return ok({ txImported, txSkipped, txConflicts, txInvalid });
          });
          if (txRes.ok) {
            imported += txRes.value.txImported;
            skippedIdentical += txRes.value.txSkipped;
            conflicts.push(...txRes.value.txConflicts);
            skippedInvalid.push(...txRes.value.txInvalid);
          } else {
            const code =
              txRes.error && typeof txRes.error === 'object' && 'code' in txRes.error && typeof txRes.error.code === 'string'
                ? txRes.error.code
                : 'INTERNAL';
            skippedInvalid.push({ reason: code });
          }
        }
      }
      return { imported, skippedIdentical, conflicts, skippedInvalid };
    },
  };
}

export function createReceiptDeletionPort(storage: Storage) {
  return {
    plan(_ctx: { readonly requestId: string; readonly did: string }) {
      return {
        moduleId: RECEIPTS_MODULE,
        willDelete: [],
        willPseudonymize: ['commerce.receipt.signerId'],
        blockers: [],
        steps: [],
      };
    },
    async execute(_ctx: { readonly requestId: string; readonly tenantId: string; readonly step: string }) {
      return { done: true, counts: {} };
    },
    async pseudonymize(ctx: { readonly requestId: string; readonly tenantId: string; readonly did: string; readonly pseudonym: string }): Promise<{ count: number }> {
      const res = await storage.transaction((tx) => {
        let count = 0;
        const rows = readAllReceipts(tx, ctx.tenantId);
        for (const row of rows) {
          if (row.data.signerId !== ctx.did) continue;
          const updated: Receipt = {
            ...row.data,
            signerId: ctx.pseudonym,
            unverifiableAfterPseudonymization: true,
            revision: row.data.revision + 1,
          };
          const put = tx.records.put({
            tenant: ctx.tenantId,
            type: receiptRepo.type,
            id: row.id,
            data: updated,
            idx: idxOfReceipt(updated),
            expectedRevision: row.revision,
            now: 0,
          });
          if (!put.ok) return put;
          count += 1;
        }
        return ok(count);
      });
      return res.ok ? { count: res.value } : { count: 0 };
    },
  };
}

export function createReceiptRetentionPurgePort(storage: Storage, tenantId: string) {
  return {
    kinds() {
      return [{ kind: receiptRepo.type, class: 'RET-EVIDENCE' as const, anchorField: 'receivedAt' }];
    },
    async purge(q: { readonly kind: string; readonly olderThan: string; readonly limit: number }) {
      if (q.kind !== receiptRepo.type || !isTimestamp(q.olderThan)) {
        return { purged: 0, rolledUp: 0, skippedHeld: 0 };
      }
      const thresholdMs = parseIso(q.olderThan);
      const res = await storage.transaction((tx) => {
        let purged = 0;
        for (const row of readAllReceipts(tx, tenantId)) {
          if (purged >= q.limit) break;
          const anchor = row.data.receivedAt ?? row.data.signedAt;
          if (parseIso(anchor) < thresholdMs) {
            const rm = tx.records.remove(tenantId, receiptRepo.type, row.id, row.revision);
            if (!rm.ok) return rm;
            purged += 1;
          }
        }
        return ok(purged);
      });
      return { purged: res.ok ? res.value : 0, rolledUp: 0, skippedHeld: 0 };
    },
  };
}
