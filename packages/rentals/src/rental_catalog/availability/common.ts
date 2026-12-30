// Shared primitives, port interfaces, error catalogs, and statement helpers for F05 Rentals.
// Uses @classrup/security for Ed25519/JCS/hashing, @classrup/commerce for integer minor-unit money
// and statement envelope verification, and @classrup/privacy for geohash/metadata checks.
import {
  actorKey,
  appError,
  defineErrors,
  err,
  isDecodableDid,
  messageKeyFor,
  minorAmountPattern,
  ok,
  parseIso,
  timestamp,
  z,
  type Actor,
  type AppError,
  type AppErrorExtra,
  type CommandContext,
  type ErrorRegistry,
  type ErrorSpec,
  type ReadScope,
  type Result,
  type WriteScope,
} from '@classrup/kernel';
import {
  UUID_ANY_RE,
  add as addMoney,
  assertSameCurrency,
  capFee,
  cleanPlainText,
  cmp as cmpMoney,
  codePointLen,
  money as createMoney,
  parseMinor,
  statementBodyCid,
  storedStatementEnvelopeSchema,
  sub as subMoney,
  toWire,
  verifyStatementSignature,
  type DealContextRef,
  type DealObligation,
  type DealParty,
  type DealPort,
  type DealRecipient,
  type DisputeContextRef,
  type DisputeReason,
  type Money,
  type MoneyWire,
  type StoredStatementEnvelope,
} from '@classrup/commerce';
import { metadata } from '@classrup/privacy';
import {
  canonicalizeBytes,
  ed25519Sign,
  encodeBase64url,
  sha256Base64url,
} from '@classrup/security';

export const MINUTE_MS = 60_000;
export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;
export const RECEIPT_BOUND_MS = 72 * HOUR_MS;
export const CLOCK_SKEW_MS = 5 * MINUTE_MS;
export const MAX_PHOTO_BYTES = 5 * 1024 * 1024; // 5 MiB (5 242 880 bytes)
export const MAX_DECLARED_VALUE_MINOR = 1_000_000_000_000n;
export const RET_EVIDENCE_MS = 730 * DAY_MS;

export const CID_RE = /^sha256-[A-Za-z0-9_-]{43}$/;
export const MEDIA_BLOB_ID_RE = /^(?:blob:)?sha256-[A-Za-z0-9_-]{43}$/;
export const CURRENCY_CODE_RE = /^[A-Z][A-Z0-9]{2,9}$/;
export const GEOHASH_ALPHABET_RE = /^[0123456789bcdefghjkmnpqrstuvwxyz]+$/;
export const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const POSITIVE_DIGITS_RE = /^[1-9][0-9]{0,37}$/;
const NONNEG_DIGITS_RE = /^(?:0|[1-9][0-9]{0,37})$/;
const MINOR_GRAMMAR_RE = minorAmountPattern();

/**
 * Builds a kernel-compatible ErrorRegistry for RENTALS_* module codes (ERR-1).
 * Works cleanly even before 'RENTALS' is added to kernel's CODE_PREFIXES set.
 */
export function defineRentalsErrors<const C extends `RENTALS_${string}`>(
  table: Readonly<Record<C, ErrorSpec>>,
): ErrorRegistry<C> {
  return {
    codes: table,
    make: (code: C, extra?: AppErrorExtra): AppError => {
      const spec = table[code];
      const base = {
        code,
        status: spec.status,
        retryable: spec.retryable,
        messageKey: messageKeyFor(code),
        params: extra?.params ?? {},
      };
      const withFields = extra?.fields && extra.fields.length > 0 ? { ...base, fields: extra.fields } : base;
      return extra?.retryAfterMs !== undefined ? { ...withFields, retryAfterMs: extra.retryAfterMs } : withFields;
    },
    has: (code: string): code is C => Object.hasOwn(table, code),
  };
}

/** Cross-domain error specs referenced by F05 module specs (same HTTP statuses as their owning modules). */
export const rentalsCompatErrors = defineErrors({
  DISCOVERY_PRECISION_FORBIDDEN: { status: 422, retryable: false },
  COMMS_CONSENT_STATEMENT_UNKNOWN: { status: 422, retryable: false },
  COMMS_ATTACHMENT_TOO_LARGE: { status: 413, retryable: false },
});

export const rentalsBaseErrors = defineRentalsErrors({
  RENTALS_STATEMENT_INVALID: { status: 422, retryable: false },
  RENTALS_EVIDENCE_MISSING: { status: 409, retryable: true },
  RENTALS_PHOTO_METADATA: { status: 422, retryable: false },
  RENTALS_REPORT_STALE: { status: 409, retryable: false },
});

export const actorDidSchema = z
  .string()
  .min(1)
  .max(256)
  .refine((v) => !v.startsWith('did:key:') || isDecodableDid(v), {
    message: 'INVALID_DID_KEY',
  });

export const cidSchema = z.string().regex(CID_RE);
export const mediaBlobIdSchema = z.string().regex(MEDIA_BLOB_ID_RE);
export const uuidAnySchema = z.string().regex(UUID_ANY_RE);

export const positiveMoneySchema = z.strictObject({
  amount: z.string().regex(POSITIVE_DIGITS_RE).refine((v) => MINOR_GRAMMAR_RE.test(v)),
  currency: z.string().regex(CURRENCY_CODE_RE),
});

export const nonNegativeMoneySchema = z.strictObject({
  amount: z.string().regex(NONNEG_DIGITS_RE).refine((v) => MINOR_GRAMMAR_RE.test(v)),
  currency: z.string().regex(CURRENCY_CODE_RE),
});

export const peerSyncStatusSchema = z.enum([
  'prepared',
  'transport_acknowledged',
  'peer_accepted',
]);
export type PeerSyncStatus = z.output<typeof peerSyncStatusSchema>;

export const peerSyncEntrySchema = z.strictObject({
  state: peerSyncStatusSchema,
  at: timestamp(),
});
export type PeerSyncEntry = z.output<typeof peerSyncEntrySchema>;

export const syncStateMapSchema = z.record(z.string().min(1).max(256), peerSyncEntrySchema);
export type SyncStateMap = z.output<typeof syncStateMapSchema>;

export const checklistConditionSchema = z.enum(['ok', 'worn', 'damaged', 'missing', 'na']);
export type ChecklistCondition = z.output<typeof checklistConditionSchema>;

export const checklistTemplateItemSchema = z.strictObject({
  id: z
    .string()
    .min(1)
    .max(40)
    .refine((s) => cleanPlainText(s), { message: 'INVALID_TEXT' }),
  label: z
    .string()
    .min(1)
    .max(240)
    .refine((s) => codePointLen(s) <= 80 && cleanPlainText(s), { message: 'INVALID_LABEL' }),
});
export type ChecklistTemplateItem = z.output<typeof checklistTemplateItemSchema>;

export const checklistItemSchema = z.strictObject({
  id: z
    .string()
    .min(1)
    .max(40)
    .refine((s) => cleanPlainText(s)),
  label: z
    .string()
    .min(1)
    .max(240)
    .refine((s) => codePointLen(s) <= 80 && cleanPlainText(s)),
  condition: checklistConditionSchema,
  note: z
    .string()
    .max(800)
    .refine((s) => codePointLen(s) <= 200 && cleanPlainText(s))
    .optional(),
  photoIds: z.array(mediaBlobIdSchema).max(3).optional(),
});
export type ChecklistItem = z.output<typeof checklistItemSchema>;

export const readingSchema = z.strictObject({
  label: z
    .string()
    .min(1)
    .max(160)
    .refine((s) => codePointLen(s) <= 40 && cleanPlainText(s)),
  value: z.number().finite(),
  unit: z
    .string()
    .min(1)
    .max(40)
    .refine((s) => codePointLen(s) <= 10 && cleanPlainText(s)),
});
export type Reading = z.output<typeof readingSchema>;

export const photoRefSchema = z.strictObject({
  blobId: mediaBlobIdSchema,
  attachmentId: z.string().min(1).max(128),
  takenAtClaim: timestamp().optional(),
  heldLocally: z.boolean().default(false),
});
export type PhotoRef = z.output<typeof photoRefSchema>;

export const boundedPlainNote = (maxCodePoints: number) =>
  z
    .string()
    .max(maxCodePoints * 4)
    .refine((s) => codePointLen(s) <= maxCodePoints && cleanPlainText(s), {
      message: 'INVALID_NOTE',
    });

/** Compute a content CID (`sha256-<base64url>`) over any JSON-serializable object via JCS. */
export function computeObjectCid(value: unknown): string {
  return `sha256-${sha256Base64url(canonicalizeBytes(value))}`;
}

/** Validate coarse public geohash cell per F05.S01.M01 V14 (length 4 or 5, never finer). */
export function assertRentalPublicCell(cell: string): Result<string, AppError> {
  if (typeof cell !== 'string' || cell.length === 0) {
    return err(rentalsCompatErrors.make('DISCOVERY_PRECISION_FORBIDDEN', { fields: [{ path: 'pickupAreaCell', code: 'precision_forbidden' }] }));
  }
  if (!GEOHASH_ALPHABET_RE.test(cell)) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'pickupAreaCell', code: 'invalid_geohash' }] }));
  }
  if (cell.length < 4 || cell.length > 5) {
    return err(rentalsCompatErrors.make('DISCOVERY_PRECISION_FORBIDDEN', { fields: [{ path: 'pickupAreaCell', code: 'precision_forbidden' }] }));
  }
  return ok(cell);
}

/** Parse a MoneyWire into exact bigint Money via @classrup/commerce. */
export function parseMoneyWire(wire: MoneyWire): Result<Money, AppError> {
  const parsed = createMoney(wire.amount, wire.currency);
  if (!parsed.ok) return err(appError('VALIDATION_FAILED', { fields: [{ path: 'amount', code: parsed.error.code }] }));
  return parsed;
}

export function moneyWireToBigInt(wire: MoneyWire): Result<bigint, AppError> {
  const parsed = parseMinor(wire.amount);
  if (!parsed.ok) return err(appError('VALIDATION_FAILED', { fields: [{ path: 'amount', code: parsed.error.code }] }));
  return parsed;
}

export function moneyWireFromBigInt(amount: bigint, currency: string): Result<MoneyWire, AppError> {
  const m = createMoney(amount, currency);
  if (!m.ok) return err(appError('VALIDATION_FAILED'));
  const w = toWire(m.value);
  if (!w.ok) return err(appError('VALIDATION_FAILED'));
  return w;
}

export function addMoneyWires(a: MoneyWire, b: MoneyWire): Result<MoneyWire, AppError> {
  const ma = parseMoneyWire(a);
  if (!ma.ok) return ma;
  const mb = parseMoneyWire(b);
  if (!mb.ok) return mb;
  if (ma.value.currency !== mb.value.currency) return err(appError('VALIDATION_FAILED', { fields: [{ path: 'currency', code: 'currency_mismatch' }] }));
  assertSameCurrency(ma.value, mb.value);
  const sumRes = addMoney(ma.value, mb.value);
  if (!sumRes.ok) return err(appError('VALIDATION_FAILED'));
  const wire = toWire(sumRes.value);
  return wire.ok ? wire : err(appError('VALIDATION_FAILED'));
}

export function subMoneyWires(a: MoneyWire, b: MoneyWire): Result<MoneyWire, AppError> {
  const ma = parseMoneyWire(a);
  if (!ma.ok) return ma;
  const mb = parseMoneyWire(b);
  if (!mb.ok) return mb;
  if (ma.value.currency !== mb.value.currency) return err(appError('VALIDATION_FAILED', { fields: [{ path: 'currency', code: 'currency_mismatch' }] }));
  assertSameCurrency(ma.value, mb.value);
  const diffRes = subMoney(ma.value, mb.value);
  if (!diffRes.ok) return err(appError('VALIDATION_FAILED'));
  const wire = toWire(diffRes.value);
  return wire.ok ? wire : err(appError('VALIDATION_FAILED'));
}

export function cmpMoneyWires(a: MoneyWire, b: MoneyWire): Result<-1 | 0 | 1, AppError> {
  const ma = parseMoneyWire(a);
  if (!ma.ok) return ma;
  const mb = parseMoneyWire(b);
  if (!mb.ok) return mb;
  if (ma.value.currency !== mb.value.currency) return err(appError('VALIDATION_FAILED', { fields: [{ path: 'currency', code: 'currency_mismatch' }] }));
  assertSameCurrency(ma.value, mb.value);
  const c = cmpMoney(ma.value, mb.value);
  return c.ok ? c : err(appError('VALIDATION_FAILED'));
}

export function capMoneyWire(value: MoneyWire, cap: MoneyWire): Result<MoneyWire, AppError> {
  const mv = parseMoneyWire(value);
  if (!mv.ok) return mv;
  const mc = parseMoneyWire(cap);
  if (!mc.ok) return mc;
  if (mv.value.currency !== mc.value.currency) return err(appError('VALIDATION_FAILED', { fields: [{ path: 'currency', code: 'currency_mismatch' }] }));
  const capped = capFee(mv.value, mc.value);
  if (!capped.ok) return err(appError('VALIDATION_FAILED'));
  const wire = toWire(capped.value);
  return wire.ok ? wire : err(appError('VALIDATION_FAILED'));
}

export function moneyWiresEqual(a: MoneyWire, b: MoneyWire): boolean {
  return a.currency === b.currency && a.amount === b.amount;
}

/** Verify decrypted photo bytes: <= 5 MiB, clean of EXIF/XMP/GPS metadata, and matching MediaBlob digest. */
export function verifyPhotoBytes(
  bytes: Uint8Array,
  expectedBlobId: string,
): Result<{ readonly blobId: string; readonly bytes: Uint8Array }, AppError> {
  if (bytes.byteLength > MAX_PHOTO_BYTES) {
    return err(rentalsCompatErrors.make('COMMS_ATTACHMENT_TOO_LARGE'));
  }
  const clean = metadata.verifyImageClean(bytes);
  if (!clean.clean) {
    return err(rentalsBaseErrors.make('RENTALS_PHOTO_METADATA', { params: { findings: clean.findings.length } }));
  }
  const digest = sha256Base64url(bytes);
  const canonicalBlobId = `blob:sha256-${digest}`;
  const bareId = `sha256-${digest}`;
  if (expectedBlobId !== canonicalBlobId && expectedBlobId !== bareId) {
    return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID', { params: { reason: 'photo_hash_mismatch' } }));
  }
  return ok({ blobId: canonicalBlobId, bytes });
}

/** Strip photo metadata via F10.S02.M03 before encryption and compute canonical MediaBlob id. */
export async function prepareCleanPhoto(
  bytes: Uint8Array,
): Promise<Result<{ readonly blobId: string; readonly bytes: Uint8Array }, AppError>> {
  if (bytes.byteLength > MAX_PHOTO_BYTES) {
    return err(rentalsCompatErrors.make('COMMS_ATTACHMENT_TOO_LARGE'));
  }
  const stripped = await metadata.stripImage(bytes, { maxBytes: MAX_PHOTO_BYTES });
  if (!stripped.ok) {
    if (stripped.error.code === 'PRIVACY_METADATA_IMAGE_TOO_LARGE') {
      return err(rentalsCompatErrors.make('COMMS_ATTACHMENT_TOO_LARGE'));
    }
    return err(rentalsBaseErrors.make('RENTALS_PHOTO_METADATA'));
  }
  if (stripped.value.bytes.byteLength > MAX_PHOTO_BYTES) {
    return err(rentalsCompatErrors.make('COMMS_ATTACHMENT_TOO_LARGE'));
  }
  const digest = sha256Base64url(stripped.value.bytes);
  return ok({ blobId: `blob:sha256-${digest}`, bytes: stripped.value.bytes });
}

// ---------------- Ports (injected by vault composition root) ----------------

export interface RentalsSignerPort {
  /** Return 32-byte Ed25519 private key or produce a 64-byte signature for the given canonical bytes. */
  sign(authorDid: string, bytes: Uint8Array): Uint8Array;
}

export interface RentalsStatementPublishInput {
  readonly type: string;
  readonly author: string;
  readonly createdAt: string;
  readonly seq: number;
  readonly prev: string | null;
  readonly payload: unknown;
  readonly recipients?: readonly string[];
  readonly relays?: readonly string[];
}

export interface RentalsStatementPublishResult {
  readonly cid: string;
  readonly envelope: StoredStatementEnvelope;
  readonly syncState: SyncStateMap;
}

export interface RentalsStatementPublisherPort {
  publish(tx: WriteScope, input: RentalsStatementPublishInput): Result<RentalsStatementPublishResult, AppError>;
}

export type CommsConsentVerifyStatus = 'valid' | 'stale' | 'revoked' | 'conflicted' | 'missing';

export interface RentalsConsentPort {
  sign(
    tx: WriteScope,
    input: {
      readonly signerId: string;
      readonly subjectType: 'rentals_reservation' | 'rentals_deposit';
      readonly subjectRef: string;
      readonly subjectRevision: number;
      readonly subjectRevisionHash: string;
      readonly statementKey:
        | 'consent.rentals.reservation.request.v1'
        | 'consent.rentals.reservation.confirm.v1'
        | 'consent.rentals.deposit.agree.v1';
      readonly statementTextHash: string;
    },
  ): Promise<Result<{ readonly consentCid: string }, AppError>> | Result<{ readonly consentCid: string }, AppError>;
  verify(
    tx: ReadScope,
    input: {
      readonly consentCid: string;
      readonly signerId: string;
      readonly subjectType: 'rentals_reservation' | 'rentals_deposit';
      readonly subjectRef: string;
      readonly subjectRevisionHash: string;
      readonly statementKey: string;
    },
  ): Promise<Result<{ readonly status: CommsConsentVerifyStatus }, AppError>> | Result<{ readonly status: CommsConsentVerifyStatus }, AppError>;
}

export interface RentalsPrivacyConsentPort {
  check(
    tx: ReadScope,
    input: { readonly purpose: 'federation_publish'; readonly relayId: string },
  ): Promise<Result<{ readonly granted: boolean }, AppError>> | Result<{ readonly granted: boolean }, AppError>;
}

export interface RentalsBlockPort {
  isBlockedEither(a: string, b: string): boolean;
  filterBlocked?(recipientDid: string, senderDid: string): boolean;
}

export interface RentalsCurrencyPort {
  isRegisteredCurrency(tx: ReadScope, code: string): boolean;
}

export interface RentalsAttachmentPort {
  /** Download and decrypt an attachment; returns NOT_FOUND when the relay blob expired or was deleted. */
  download(
    tx: ReadScope,
    attachmentId: string,
    expectedBlobId: string,
  ): Promise<Result<{ readonly bytes: Uint8Array }, AppError>> | Result<{ readonly bytes: Uint8Array }, AppError>;
  /** Check if a verified photo copy is already stored locally under RET-EVIDENCE. */
  hasLocalCopy?(tx: ReadScope, blobId: string): boolean;
  /** Store a verified clean photo copy locally under RET-EVIDENCE. */
  storeLocalCopy?(tx: WriteScope, blobId: string, bytes: Uint8Array): Result<void, AppError>;
}

export interface RentalsDisputePort {
  open(
    ctx: CommandContext,
    input: {
      readonly contextRef: DisputeContextRef;
      readonly contextCid: string;
      readonly parties: readonly { readonly did: string; readonly role: string }[];
      readonly reason: DisputeReason;
      readonly description: string;
      readonly evidenceRefs?: readonly string[];
    },
  ): Promise<Result<{ readonly caseId: string }, AppError>> | Result<{ readonly caseId: string }, AppError>;
}

export interface RentalsCommonPorts {
  readonly localPrincipal?: () => string;
  readonly vaultId?: string;
  readonly signer?: RentalsSignerPort;
  readonly statementPublisher?: RentalsStatementPublisherPort;
  readonly consentPort?: RentalsConsentPort;
  readonly privacyConsentPort?: RentalsPrivacyConsentPort;
  readonly blockPort?: RentalsBlockPort;
  readonly currencyPort?: RentalsCurrencyPort;
  readonly dealPort?: DealPort;
  readonly disputePort?: RentalsDisputePort;
  readonly attachmentPort?: RentalsAttachmentPort;
}

/** Build a signed statement envelope using Ed25519 (via @classrup/security) or an injected publisher port. */
export function buildAndPublishStatement(
  tx: WriteScope,
  ports: RentalsCommonPorts,
  input: RentalsStatementPublishInput,
): Result<RentalsStatementPublishResult, AppError> {
  if (ports.statementPublisher) {
    return ports.statementPublisher.publish(tx, input);
  }
  const body: Record<string, unknown> = {
    v: 1,
    type: input.type,
    author: input.author,
    createdAt: input.createdAt,
    seq: input.seq,
    prev: input.prev,
    payload: input.payload,
  };
  const cid = statementBodyCid(body);
  let sig: string;
  if (ports.signer) {
    try {
      const sigBytes = ports.signer.sign(input.author, canonicalizeBytes({ ...body, cid }));
      sig = encodeBase64url(sigBytes);
    } catch {
      return err(appError('INTERNAL'));
    }
  } else {
    // Deterministic placeholder signature when no device key is wired (e.g., offline draft/default harness).
    // Note: verifyInboundEnvelope ALWAYS requires a real Ed25519 signature via ed25519VerifyStrict!
    const raw = new Uint8Array(64);
    sig = encodeBase64url(raw);
  }
  const envelope: StoredStatementEnvelope = {
    v: 1,
    type: input.type,
    author: input.author,
    createdAt: input.createdAt,
    seq: input.seq,
    prev: input.prev,
    payload: input.payload,
    cid,
    sig,
  };
  const syncState: SyncStateMap = {};
  for (const recipient of input.recipients ?? []) {
    syncState[recipient] = { state: 'prepared', at: input.createdAt };
  }
  for (const relay of input.relays ?? []) {
    syncState[relay] = { state: 'prepared', at: input.createdAt };
  }
  return ok({ cid, envelope, syncState });
}

/** Sign an envelope directly with a 32-byte Ed25519 secret key via @classrup/security. */
export function signRentalEnvelopeWithKey(
  privateKey: Uint8Array,
  input: Omit<RentalsStatementPublishInput, 'recipients' | 'relays'>,
): StoredStatementEnvelope {
  const body: Record<string, unknown> = {
    v: 1,
    type: input.type,
    author: input.author,
    createdAt: input.createdAt,
    seq: input.seq,
    prev: input.prev,
    payload: input.payload,
  };
  const cid = statementBodyCid(body);
  const sigBytes = ed25519Sign(canonicalizeBytes({ ...body, cid }), privateKey);
  return {
    v: 1,
    type: input.type,
    author: input.author,
    createdAt: input.createdAt,
    seq: input.seq,
    prev: input.prev,
    payload: input.payload,
    cid,
    sig: encodeBase64url(sigBytes),
  };
}

/**
 * Validate inbound envelope schema + strict Ed25519 signature + CID binding (V01).
 * Never accepts non-strict or unsigned envelopes.
 */
export function verifyInboundEnvelope(
  rawEnvelope: unknown,
  allowedTypes: readonly string[],
): Result<StoredStatementEnvelope, AppError> {
  if (rawEnvelope === null || typeof rawEnvelope !== 'object') {
    return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID', { params: { reason: 'malformed_envelope' } }));
  }
  const version = (rawEnvelope as Record<string, unknown>)['v'];
  if (version !== 1) {
    return err(appError('UNSUPPORTED_SCHEMA_VERSION'));
  }
  const parsed = storedStatementEnvelopeSchema.safeParse(rawEnvelope);
  if (!parsed.success) {
    return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID', { params: { reason: 'schema_invalid' } }));
  }
  const env = parsed.data;
  if (!allowedTypes.includes(env.type)) {
    return err(appError('UNSUPPORTED_SCHEMA_VERSION'));
  }
  if (!isDecodableDid(env.author) || !verifyStatementSignature(env)) {
    return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID', { params: { reason: 'signature_invalid' } }));
  }
  return ok(env);
}

/** Check receipt bound: statement createdAt <= now + 5 min and now - createdAt <= 72 h. */
export function isWithinReceiptBound(createdAtIso: string, nowMs: number): boolean {
  const createdMs = parseIso(createdAtIso);
  if (!Number.isFinite(createdMs)) return false;
  if (createdMs > nowMs + CLOCK_SKEW_MS) return false;
  if (nowMs - createdMs > RECEIPT_BOUND_MS) return false;
  return true;
}

export function resolveLocalPrincipal(
  ports: RentalsCommonPorts,
  actor: Actor,
): string {
  return ports.localPrincipal ? ports.localPrincipal() : actorKey(actor);
}

export function makeDealRecipients(ownerId: string, renterId: string): readonly DealRecipient[] {
  return [
    { did: ownerId, mailboxId: ownerId },
    { did: renterId, mailboxId: renterId },
  ];
}

export function makeDealParties(payerDid: string, payeeDid: string): readonly DealParty[] {
  return [
    { did: payeeDid, role: 'payee' },
    { did: payerDid, role: 'payer' },
  ];
}

export function makeRentalEventParties(ownerId: string, renterId: string): readonly { readonly did: string; readonly role: 'owner' | 'renter' }[] {
  return [
    { did: ownerId, role: 'owner' },
    { did: renterId, role: 'renter' },
  ];
}

export function makeSingleObligation(input: {
  readonly obligationId: string;
  readonly payerId: string;
  readonly payeeId: string;
  readonly amount: MoneyWire;
  readonly purpose: DealObligation['purpose'];
  readonly allowedMethods?: readonly ('cash' | 'external' | 'crypto')[];
}): readonly DealObligation[] {
  return [
    {
      obligationId: input.obligationId,
      payerId: input.payerId,
      payeeId: input.payeeId,
      amount: input.amount,
      purpose: input.purpose,
      allowedMethods: [...(input.allowedMethods ?? ['cash', 'external', 'crypto'])],
    },
  ];
}

export type { DealContextRef, DealObligation, DealParty, DealPort, DealRecipient, MoneyWire, StoredStatementEnvelope };
