import { appError, defineErrors, err, ok, timestamp, uuidv7, z, type AppError, type Result, isDecodableDid } from '@classrup/kernel';
import {
  decodeBase64url,
  ed25519VerifyStrict,
  encodeBase64url,
  jcs,
  publicKeyFromDid,
  sha256Base64url,
  type StatementSigner,
} from '@classrup/security';

export const SAFE_SPOT_TYPE = 'classrup.comms.safe_spot/v1';
export const SAFE_SPOT_RETIREMENT_TYPE = 'classrup.comms.safe_spot_retirement/v1';
export const CURATOR_LIST_TYPE = 'classrup.comms.curator_list/v1';

export const SPOT_KINDS = [
  'police_station',
  'shopping_centre',
  'library',
  'transit_hub',
  'cafe',
  'community_centre',
] as const;
export type SpotKind = (typeof SPOT_KINDS)[number];

export const RETIRE_REASONS = ['closed', 'unsuitable', 'duplicate', 'policy', 'expired', 'discarded'] as const;
export type RetireReason = (typeof RETIRE_REASONS)[number];

export const REPORT_REASONS = ['closed', 'unsuitable', 'unsafe', 'wrong_hours', 'duplicate', 'other'] as const;
export type ReportReason = (typeof REPORT_REASONS)[number];

export const DEFAULT_CHECKLIST_VERSION = 1;
export const DEFAULT_CHECKLIST_ITEMS: readonly { readonly key: string; readonly defaultText: string }[] = Object.freeze([
  { key: 'comms.safe.checklist.public_place', defaultText: 'Choose a busy, well-lit public place.' },
  { key: 'comms.safe.checklist.tell_friend', defaultText: 'Tell a friend where and when you are meeting.' },
  { key: 'comms.safe.checklist.daylight', defaultText: 'Prefer daylight hours when possible.' },
  { key: 'comms.safe.checklist.inspect_first', defaultText: 'Inspect items carefully before paying.' },
  { key: 'comms.safe.checklist.payment_terms', defaultText: 'Confirm agreed payment terms before meeting.' },
  { key: 'comms.safe.checklist.no_home_address', defaultText: 'Do not share your exact home address.' },
  { key: 'comms.safe.checklist.trust_judgment', defaultText: 'Trust your judgment and leave if anything feels wrong.' },
  { key: 'comms.safe.checklist.bring_companion', defaultText: 'Bring a companion if you feel more comfortable.' },
  { key: 'comms.safe.checklist.keep_chat', defaultText: 'Keep conversation and confirmations in the app.' },
  { key: 'comms.safe.checklist.report_problems', defaultText: 'Report closed or unsuitable meetup spots.' },
]);

export const safeSpotErrors = defineErrors({
  COMMS_SAFE_SPOT_CURATOR_UNTRUSTED: { status: 403, retryable: false },
  DISCOVERY_PRECISION_FORBIDDEN: { status: 422, retryable: false },
});

const encoder = new TextEncoder();
const GEOHASH_RE = /^[0123456789bcdefghjkmnpqrstuvwxyz]+$/;
const HH_MM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const B64URL_64_RE = /^[A-Za-z0-9_-]{86}$/;
const CID_RE = /^sha256-[A-Za-z0-9_-]{43}$/;
const HOUSE_NUMBER_RE = /\b\d{1,5}\s+[A-Za-z]{2,}|\b[A-Za-z][A-Za-zäöüß-]{2,}\s+\d{1,5}\b/u;
const STREET_SUFFIX_RE = /\b(?:st|street|ave|avenue|rd|road|blvd|boulevard|ln|lane|dr|drive|str|strasse|straße|platz|way)\b\.?/iu;

/** Enforces F08.S03.M01 V08: exact 5-character L2 geohash cell only. */
export function assertSpotPublicCell(cell: string): Result<string, AppError> {
  if (typeof cell !== 'string') {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'l2Cell', code: 'invalid_geohash' }] }));
  }
  if (cell.length > 0 && !GEOHASH_RE.test(cell)) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'l2Cell', code: 'invalid_geohash' }] }));
  }
  if (cell.length !== 5) {
    return err(safeSpotErrors.make('DISCOVERY_PRECISION_FORBIDDEN', { fields: [{ path: 'l2Cell', code: 'precision_forbidden' }] }));
  }
  return ok(cell);
}

/** Rejects house numbers / street address patterns in free-text access notes (V02). */
export function hasHouseNumberOrAddress(note: string): boolean {
  if (HOUSE_NUMBER_RE.test(note)) return true;
  if (/\d/.test(note) && STREET_SUFFIX_RE.test(note)) return true;
  return false;
}

/** Rejects street-address patterns (digits plus street suffix) in spot names while permitting numbered civic buildings. */
export function hasStreetAddress(name: string): boolean {
  return /\d/.test(name) && STREET_SUFFIX_RE.test(name);
}

export function isValidTimeZone(tz: string): boolean {
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export const hoursEntrySchema = z
  .strictObject({
    dayOfWeek: z.int().min(1).max(7),
    open: z.string().regex(HH_MM_RE),
    close: z.string().regex(HH_MM_RE),
  })
  .refine(h => h.open < h.close, { message: 'open must be earlier than close' });
export type HoursEntry = z.output<typeof hoursEntrySchema>;

export const curatorEntrySchema = z.strictObject({
  curatorDid: z.string().startsWith('did:key:').max(128),
  label: z.string().min(1).max(80),
  addedAt: timestamp(),
});
export type CuratorEntry = z.output<typeof curatorEntrySchema>;

export const curatorListPayloadSchema = z.strictObject({
  relayId: z.string().min(1).max(253),
  version: z.int().min(1),
  curators: z.array(curatorEntrySchema).max(200),
  issuedAt: timestamp(),
});
export type CuratorListPayload = z.output<typeof curatorListPayloadSchema>;

export const curatorListStatementSchema = z.strictObject({
  v: z.literal(1),
  type: z.literal(CURATOR_LIST_TYPE),
  author: z.string().max(128).refine(isDecodableDid, { params: { code: 'INVALID_DID_KEY' } }),
  payload: curatorListPayloadSchema,
  cid: z.string().regex(CID_RE),
  sig: z.string().regex(B64URL_64_RE),
});
export type CuratorListStatement = z.output<typeof curatorListStatementSchema>;

export const safeSpotPayloadSchema = z.strictObject({
  spotId: uuidv7(),
  l2Cell: z.string(),
  name: z.string().min(2).max(80),
  kind: z.enum(SPOT_KINDS),
  accessNote: z.string().max(160).optional(),
  hours: z.array(hoursEntrySchema).min(1).max(14),
  venueTz: z.string().min(1).max(64).refine(isValidTimeZone),
  curatorDid: z.string().startsWith('did:key:').max(128),
  hostRelayId: z.string().min(1).max(253),
  version: z.int().min(1),
  validUntil: timestamp().optional(),
  issuedAt: timestamp(),
});
export type SafeSpotPayload = z.output<typeof safeSpotPayloadSchema>;

export const safeSpotStatementSchema = z.strictObject({
  v: z.literal(1),
  type: z.literal(SAFE_SPOT_TYPE),
  author: z.string().max(128).refine(isDecodableDid, { params: { code: 'INVALID_DID_KEY' } }),
  payload: safeSpotPayloadSchema,
  cid: z.string().regex(CID_RE),
  sig: z.string().regex(B64URL_64_RE),
});
export type SafeSpotStatement = z.output<typeof safeSpotStatementSchema>;

export const safeSpotRetirementPayloadSchema = z.strictObject({
  spotId: uuidv7(),
  hostRelayId: z.string().min(1).max(253),
  reason: z.enum(RETIRE_REASONS),
  issuedAt: timestamp(),
});
export type SafeSpotRetirementPayload = z.output<typeof safeSpotRetirementPayloadSchema>;

export const safeSpotRetirementStatementSchema = z.strictObject({
  v: z.literal(1),
  type: z.literal(SAFE_SPOT_RETIREMENT_TYPE),
  author: z.string().max(128).refine(isDecodableDid, { params: { code: 'INVALID_DID_KEY' } }),
  payload: safeSpotRetirementPayloadSchema,
  cid: z.string().regex(CID_RE),
  sig: z.string().regex(B64URL_64_RE),
});
export type SafeSpotRetirementStatement = z.output<typeof safeSpotRetirementStatementSchema>;

export interface SafeSpotStarterEntry {
  readonly id: string;
  readonly l2Cell: string;
  readonly name: string;
  readonly kind: SpotKind;
  readonly accessNote?: string;
  readonly hours: readonly HoursEntry[];
  readonly venueTz: string;
}

function statementCid(unsigned: Record<string, unknown>): string {
  return `sha256-${sha256Base64url(encoder.encode(jcs(unsigned)))}`;
}

async function signStatement<TType extends string, TPayload extends Record<string, unknown>>(
  signer: StatementSigner,
  type: TType,
  payload: TPayload,
): Promise<{ v: 1; type: TType; author: string; payload: TPayload; cid: string; sig: string }> {
  publicKeyFromDid(signer.principal);
  const unsigned = { v: 1 as const, type, author: signer.principal, payload };
  const cid = statementCid(unsigned);
  const withCid = { ...unsigned, cid };
  const sig = encodeBase64url(await signer.sign(encoder.encode(jcs(withCid))));
  return Object.freeze({ ...withCid, sig });
}

function verifyStatementSignature(doc: { author: string; cid: string; sig: string } & Record<string, unknown>): boolean {
  try {
    const pub = publicKeyFromDid(doc.author);
    const { cid: _cid, sig: _sig, ...unsigned } = doc;
    if (statementCid(unsigned) !== doc.cid) return false;
    const { sig: _sig2, ...withCid } = doc;
    return ed25519VerifyStrict(decodeBase64url(doc.sig, 64), encoder.encode(jcs(withCid)), pub);
  } catch {
    return false;
  }
}

export async function signCuratorList(
  relaySigner: StatementSigner,
  payload: CuratorListPayload,
): Promise<CuratorListStatement> {
  const valid = curatorListPayloadSchema.parse(payload);
  return curatorListStatementSchema.parse(await signStatement(relaySigner, CURATOR_LIST_TYPE, valid));
}

export async function verifyCuratorList(
  input: unknown,
  expectedRelayDid: string,
): Promise<Result<CuratorListStatement, AppError>> {
  const parsed = curatorListStatementSchema.safeParse(input);
  if (!parsed.success) return err(appError('VALIDATION_FAILED'));
  const doc = parsed.data;
  if (doc.author !== expectedRelayDid || !verifyStatementSignature(doc)) {
    return err(appError('UNAUTHENTICATED'));
  }
  return ok(doc);
}

export async function signSafeSpot(
  curatorSigner: StatementSigner,
  payload: SafeSpotPayload,
): Promise<SafeSpotStatement> {
  const valid = safeSpotPayloadSchema.parse(payload);
  const cellCheck = assertSpotPublicCell(valid.l2Cell);
  if (!cellCheck.ok) throw new Error(cellCheck.error.code);
  if (valid.accessNote && hasHouseNumberOrAddress(valid.accessNote)) {
    throw new Error('VALIDATION_FAILED');
  }
  if (hasStreetAddress(valid.name)) {
    throw new Error('VALIDATION_FAILED');
  }
  if (curatorSigner.principal !== valid.curatorDid) {
    throw new Error('FORBIDDEN');
  }
  return safeSpotStatementSchema.parse(await signStatement(curatorSigner, SAFE_SPOT_TYPE, valid));
}

export async function verifySafeSpot(
  input: unknown,
  curatorList: CuratorListStatement,
): Promise<Result<SafeSpotStatement, AppError>> {
  const parsed = safeSpotStatementSchema.safeParse(input);
  if (!parsed.success) return err(appError('VALIDATION_FAILED'));
  const doc = parsed.data;
  const cellCheck = assertSpotPublicCell(doc.payload.l2Cell);
  if (!cellCheck.ok) return cellCheck;
  if (doc.payload.accessNote && hasHouseNumberOrAddress(doc.payload.accessNote)) {
    return err(appError('VALIDATION_FAILED'));
  }
  if (hasStreetAddress(doc.payload.name)) {
    return err(appError('VALIDATION_FAILED'));
  }
  if (doc.author !== doc.payload.curatorDid || !verifyStatementSignature(doc)) {
    return err(safeSpotErrors.make('COMMS_SAFE_SPOT_CURATOR_UNTRUSTED'));
  }
  if (doc.payload.hostRelayId !== curatorList.payload.relayId) {
    return err(safeSpotErrors.make('COMMS_SAFE_SPOT_CURATOR_UNTRUSTED'));
  }
  const listed = curatorList.payload.curators.some(c => c.curatorDid === doc.author);
  if (!listed) {
    return err(safeSpotErrors.make('COMMS_SAFE_SPOT_CURATOR_UNTRUSTED'));
  }
  return ok(doc);
}

export async function signSafeSpotRetirement(
  signer: StatementSigner,
  payload: SafeSpotRetirementPayload,
): Promise<SafeSpotRetirementStatement> {
  const valid = safeSpotRetirementPayloadSchema.parse(payload);
  return safeSpotRetirementStatementSchema.parse(await signStatement(signer, SAFE_SPOT_RETIREMENT_TYPE, valid));
}

export async function verifySafeSpotRetirement(
  input: unknown,
  authorized: {
    readonly curatorDid: string;
    readonly relayDid: string;
    readonly expectedSpotId?: string;
    readonly expectedHostRelayId?: string;
  },
): Promise<Result<SafeSpotRetirementStatement, AppError>> {
  const parsed = safeSpotRetirementStatementSchema.safeParse(input);
  if (!parsed.success) return err(appError('VALIDATION_FAILED'));
  const doc = parsed.data;
  if (
    (authorized.expectedSpotId !== undefined && doc.payload.spotId !== authorized.expectedSpotId) ||
    (authorized.expectedHostRelayId !== undefined && doc.payload.hostRelayId !== authorized.expectedHostRelayId)
  ) {
    return err(appError('VALIDATION_FAILED'));
  }
  if (doc.author !== authorized.curatorDid && doc.author !== authorized.relayDid) {
    return err(appError('FORBIDDEN'));
  }
  if (!verifyStatementSignature(doc)) {
    return err(appError('UNAUTHENTICATED'));
  }
  return ok(doc);
}
