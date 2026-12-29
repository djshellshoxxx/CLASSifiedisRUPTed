// Shared domain helpers, schemas, and port types for @classrup/mutiny (Feature F02).
import {
  appError,
  boundedString,
  err,
  isTimestamp,
  money,
  ok,
  parseIso,
  timestamp,
  toIso,
  z,
  type AppError,
  type HandlerContext,
  type Result,
} from '@classrup/kernel';
import { jcs, sha256Base64url } from '@classrup/security';
import { verifyEnvelope, type VerifiedEnvelope } from '@classrup/federation';

const UTF8_ENCODER = new TextEncoder();

export const MINUTE_MS = 60_000;
export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;
export const FUTURE_SKEW_MS = 5 * MINUTE_MS;
export const MAX_MUTINY_AMOUNT_MINOR = 1_000_000_000_000n;
export const DEFAULT_CONSENT_WINDOW_MS = 72 * HOUR_MS;
export const DEFAULT_EXECUTION_WINDOW_MS = 14 * DAY_MS;
export const MAX_TOTAL_WINDOW_MS = 30 * DAY_MS;
export const MAX_CROSS_CURRENCY_WINDOW_MS = 24 * HOUR_MS;
export const MAX_OPEN_SUBJECTS = 5;
export const MAX_REVISIONS = 20;

export const ID3_CID_RE = /^sha256-[A-Za-z0-9_-]{43}$/;
export const CURRENCY_CODE_RE = /^[A-Z][A-Z0-9]{2,9}$/;
export const BLOB_REF_RE = /^blob:sha256-[A-Za-z0-9_-]{43}$/;

export const mutinyIdSchema = z
  .string()
  .min(1)
  .max(256)
  .refine((v) => !/[\u0000-\u001f\u007f]/u.test(v), { params: { code: 'INVALID_ID' } });

export const mutinyDidSchema = z
  .string()
  .min(1)
  .max(256)
  .refine((v) => !/[\u0000-\u001f\u007f]/u.test(v), { params: { code: 'INVALID_DID' } });

export const mutinyCidSchema = z.string().min(1).max(256);

export const id3CidSchema = z.string().regex(ID3_CID_RE, { message: 'Expected ID-3 sha256-<base64url> cid' });

export const positiveMoneySchema = money({ sign: 'positive' });
export const nonNegativeMoneySchema = money({ sign: 'nonNegative' });
export type MutinyMoney = z.output<typeof positiveMoneySchema>;

export const mailboxHintSchema = z.strictObject({
  relayId: mutinyIdSchema,
  mailboxId: mutinyIdSchema,
});
export type MailboxHint = z.output<typeof mailboxHintSchema>;

export const syncStateSchema = z.enum([
  'local_committed',
  'prepared',
  'transport_acknowledged',
  'peer_accepted',
]);
export type MutinySyncState = z.output<typeof syncStateSchema>;

export const provenanceSchema = z.strictObject({
  originRelay: mutinyIdSchema.optional(),
  receivedAt: timestamp().optional(),
  via: z.array(mutinyIdSchema).max(16).optional(),
  verifiedAt: timestamp().optional(),
});
export type StatementProvenance = z.output<typeof provenanceSchema>;

export const subjectTypeCoreSchema = z.enum(['trade_proposal', 'cycle']);
export type SubjectTypeCore = z.output<typeof subjectTypeCoreSchema>;

export const note280Schema = boundedString({ max: 280 });
export const note500Schema = boundedString({ max: 500 });

export const mutinyTimestampSchema = timestamp();

/** Computes an ID-3 CID (`sha256-<base64url>`) over RFC 8785 JCS bytes via `@classrup/security`. */
export function computeContentCid(value: unknown): string {
  return `sha256-${sha256Base64url(UTF8_ENCODER.encode(jcs(value)))}`;
}

/** Encodes RFC 8785 JCS UTF-8 bytes via `@classrup/security`. */
export function encodeJcsUtf8(value: unknown): Uint8Array {
  return UTF8_ENCODER.encode(jcs(value));
}

/** Stable UTF-8 byte length of a serialized payload. */
export function encodedUtf8ByteLength(value: unknown): number {
  return UTF8_ENCODER.encode(jcs(value)).byteLength;
}

/** Cross-vault item uniqueness key (N29): `(giverId, listingId, variantId?)`. */
export function itemIdentityKey(giverId: string, listingId: string, variantId?: string): string {
  return `${giverId}\u0000${listingId}\u0000${variantId ?? ''}`;
}

/** Parses an RFC 3339 timestamp string into epoch milliseconds, returning `null` if invalid. */
export function tryParseIsoMs(value: string): number | null {
  if (!isTimestamp(value)) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Formats epoch milliseconds as RFC 3339 UTC timestamp string. */
export function formatIsoMs(ms: number): string {
  return toIso(ms);
}

/** Returns true if `claimedIso` is more than 5 minutes ahead of `nowMs`. */
export function isClaimedTimeFromFuture(claimedIso: string, nowMs: number): boolean {
  const ms = tryParseIsoMs(claimedIso);
  if (ms === null) return true;
  return ms > nowMs + FUTURE_SKEW_MS;
}

/** Checks that a positive Money amount is in `[1, 1_000_000_000_000]`. */
export function isBoundedPositiveMinor(amount: string): boolean {
  try {
    const n = BigInt(amount);
    return n >= 1n && n <= MAX_MUTINY_AMOUNT_MINOR;
  } catch {
    return false;
  }
}

/** Checks that a non-negative Money amount is in `[0, 1_000_000_000_000]`. */
export function isBoundedNonNegativeMinor(amount: string): boolean {
  try {
    const n = BigInt(amount);
    return n >= 0n && n <= MAX_MUTINY_AMOUNT_MINOR;
  } catch {
    return false;
  }
}

export function requireUserActor(ctx: HandlerContext): Result<string, AppError> {
  if (ctx.actor.kind !== 'user' || !ctx.actor.id) {
    return err(appError('FORBIDDEN'));
  }
  return ok(ctx.actor.id);
}

export function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Deterministic offset-encoded pagination for local queries. */
export function paginateItems<T>(
  items: readonly T[],
  cursor: string | undefined,
  limit: number,
): { readonly items: T[]; readonly nextCursor?: string } {
  const start = cursor !== undefined && /^\d+$/.test(cursor) ? Number(cursor) : 0;
  const safeStart = Number.isSafeInteger(start) && start >= 0 ? start : 0;
  const page = items.slice(safeStart, safeStart + limit);
  const nextOffset = safeStart + page.length;
  return nextOffset < items.length
    ? { items: page, nextCursor: String(nextOffset) }
    : { items: page };
}

/** Verifies an inbound signed federation envelope using `@classrup/federation`. */
export async function verifyInboundEnvelope(
  envelope: unknown,
  options: { readonly expectedType?: string; readonly expectedAuthor?: string; readonly now: number },
): Promise<Result<VerifiedEnvelope, AppError>> {
  try {
    const verified = await verifyEnvelope(envelope, options);
    return ok(verified);
  } catch {
    return err(appError('VALIDATION_FAILED'));
  }
}

/** Local block-list lookup port (F07.S02.M02). Never queries remote or counterparty block lists. */
export interface MutinyBlockPort {
  isBlocked(localDid: string, otherDid: string): boolean;
  filterBlocked?(localDid: string, candidateDids: readonly string[]): readonly string[];
}

/** Local rate/participation limit port (F12.S03.M04). */
export interface MutinyParticipationLimitPort {
  maxOpenSubjects?(actorDid: string): number;
  checkAllowed?(actorDid: string, action: string): boolean;
}

/** Privacy consent lookup port (F10.S01.M01). */
export interface MutinyFederationConsentPort {
  isFederationPublishGranted(relayId: string): boolean;
  selectedRelays?(): readonly string[];
}

/** Outbound statement publish port (F11.S01.M02 StatementPublisherPort wrapper). */
export interface MutinyPublishPort {
  publish(input: {
    readonly type: string;
    readonly audience: 'public' | 'participants' | 'direct';
    readonly payload: Readonly<Record<string, unknown>>;
    readonly recipients?: readonly { readonly did: string; readonly relayId: string; readonly mailboxId: string }[];
    readonly relays?: readonly string[];
    readonly stream?: string;
  }): Promise<Result<{ readonly cid: string; readonly seq: number; readonly sig: string; readonly syncState: MutinySyncState }, AppError>>
    | Result<{ readonly cid: string; readonly seq: number; readonly sig: string; readonly syncState: MutinySyncState }, AppError>;
}

/** Safe ISO ms parse wrapper using kernel `parseIso`. */
export function parseIsoStrictMs(value: string): number | null {
  try {
    return parseIso(value);
  } catch {
    return null;
  }
}
