// F08.S02.M01 In-Thread Structured Offer & Proposal Cards:
// - Signed references pinned to exact owning-module revision CIDs (bazaar_offer, bazaar_counter, mutiny_proposal)
// - Amounts, items, and terms are ALWAYS rendered from the verified pinned revision via OfferCardRecordPort
// - Poster note is strictly plain text (<= 280 code points, no P3 address fields) labelled as poster note
// - Monotonic display state transitions driven exclusively by verified owning-module events
import {
  appError,
  codePointLength,
  defineCommand,
  defineErrors,
  defineEvent,
  defineQuery,
  defineRepo,
  err,
  isDecodableDid,
  ok,
  timestamp,
  uuidv7String as uuidv7,
  z,
  type AppError,
  type CommandContext,
  type QueryContext,
  type ReadScope,
  type Result,
  type WriteScope,
} from '@classrup/kernel';
import {
  decodeBase64url,
  ed25519VerifyStrict,
  encodeBase64url,
  jcs,
  publicKeyFromDid,
  sha256Base64url,
  type StatementSigner,
} from '@classrup/security';
import { resolveEffectiveThread } from '../../messaging/threads/index.ts';
import { hasHouseNumberOrAddress } from '../../meetups/safe/index.ts';

export const OFFER_CARD_TYPE = 'classrup.comms.offer_card/v1';

export const OFFER_CARD_KINDS = ['bazaar_offer', 'bazaar_counter', 'mutiny_proposal'] as const;
export type OfferCardKind = (typeof OFFER_CARD_KINDS)[number];

export const OFFER_CARD_STATES = ['waiting', 'posted', 'superseded', 'closed', 'frozen', 'unverified'] as const;
export type OfferCardDisplayState = (typeof OFFER_CARD_STATES)[number];

export const OFFER_CARD_CLOSED_REASONS = [
  'accepted',
  'rejected',
  'withdrawn',
  'expired',
  'declined',
  'cancelled',
  'listing_unavailable',
  'blocked',
  'frozen',
] as const;
export type OfferCardClosedReason = (typeof OFFER_CARD_CLOSED_REASONS)[number];

export const OFFER_CARD_UNVERIFIED_REASONS = [
  'record_missing',
  'revision_mismatch',
  'signature_invalid',
  'role_mismatch',
  'record_removed',
] as const;
export type OfferCardUnverifiedReason = (typeof OFFER_CARD_UNVERIFIED_REASONS)[number];

export const MAX_POSTER_NOTE_CHARS = 280;
export const MAX_CARDS_PER_THREAD_PER_DAY_UX = 20;
export const MAX_WAITING_CARDS_PER_THREAD_POSTER = 50;
export const OFFER_CARD_WAITING_TTL_MS = 7 * 86_400_000;
const DAY_MS = 86_400_000;

export const offerCardErrors = defineErrors({
  COMMS_CARD_REVISION_MISMATCH: { status: 409, retryable: false },
  COMMS_CARD_SIGNATURE_INVALID: { status: 422, retryable: false },
});

const encoder = new TextEncoder();
const CID_RE = /^sha256-[A-Za-z0-9_-]{43}$/;
const B64URL_64_RE = /^[A-Za-z0-9_-]{86}$/;
const verifiedDid = z.string().max(128).refine(isDecodableDid, { params: { code: 'INVALID_DID_KEY' } });

export const offerCardPayloadSchema = z.strictObject({
  cardId: uuidv7(),
  threadId: z.string().min(1).max(128),
  kind: z.enum(OFFER_CARD_KINDS),
  refId: uuidv7(),
  rootOfferId: uuidv7().optional(),
  refRevision: z.int().min(1),
  refRevisionHash: z.string().regex(CID_RE),
  posterDid: verifiedDid,
  posterNote: z.string().max(MAX_POSTER_NOTE_CHARS * 4).optional(),
  postedAtClaim: timestamp(),
});
export type OfferCardPayload = z.output<typeof offerCardPayloadSchema>;

export const offerCardStatementSchema = z.strictObject({
  v: z.literal(1),
  type: z.literal(OFFER_CARD_TYPE),
  author: verifiedDid,
  payload: offerCardPayloadSchema,
  cid: z.string().regex(CID_RE),
  sig: z.string().regex(B64URL_64_RE),
});
export type OfferCardStatement = z.output<typeof offerCardStatementSchema>;

export const offerCardRecordSchema = z.strictObject({
  id: uuidv7(),
  tenantId: z.string().min(1).max(128),
  threadId: z.string().min(1).max(128),
  kind: z.enum(OFFER_CARD_KINDS),
  refId: uuidv7(),
  rootOfferId: uuidv7().optional(),
  refRevision: z.int().min(1),
  refRevisionHash: z.string().regex(CID_RE),
  posterDid: verifiedDid,
  posterNote: z.string().max(MAX_POSTER_NOTE_CHARS * 4).optional(),
  displayState: z.enum(OFFER_CARD_STATES),
  closedReason: z.enum(OFFER_CARD_CLOSED_REASONS).optional(),
  unverifiedReason: z.enum(OFFER_CARD_UNVERIFIED_REASONS).optional(),
  supersededBy: uuidv7().optional(),
  statementCid: z.string().regex(CID_RE),
  statement: offerCardStatementSchema,
  postedAtClaim: timestamp(),
  receivedAt: timestamp().optional(),
  frozenReadOnly: z.boolean().optional(),
});
export type OfferCardRecord = z.output<typeof offerCardRecordSchema>;

export const offerCardRepo = defineRepo({
  type: 'comms.offer_card',
  schema: offerCardRecordSchema,
  indexes: {
    thread: d => d.threadId,
    threadRef: d => `${d.threadId}/${d.refId}`,
    ref: d => d.refId,
    rootOffer: d => d.rootOfferId ?? d.refId,
  },
});

export const offerCardRateRepo = defineRepo({
  type: 'comms.offer_card_rate',
  schema: z.strictObject({
    count: z.int().min(0),
    windowStart: timestamp(),
  }),
  indexes: {},
});

export const offerCardPostedEvent = defineEvent(
  'comms.offer_card.posted',
  1,
  'P2',
  z.strictObject({
    cardId: uuidv7(),
    threadId: z.string().min(1).max(128),
    kind: z.enum(OFFER_CARD_KINDS),
    refId: uuidv7(),
    refRevision: z.int().min(1),
    refRevisionHash: z.string().regex(CID_RE),
    posterDid: verifiedDid,
    origin: z.enum(['local', 'federated']),
  }),
);

/** Rendered summary produced exclusively by the owning module from its verified pinned statement. */
export interface RenderedOfferTerms {
  readonly summary: string;
  readonly amount?: { readonly minor: string; readonly currency: string };
  readonly items?: readonly string[];
  readonly terms?: Readonly<Record<string, unknown>>;
}

export interface VerifiedOfferReference {
  readonly kind: OfferCardKind;
  readonly refId: string;
  readonly rootOfferId?: string;
  readonly revision: number;
  /** Exact ID-3 cid (sha256-<base64url> of JCS bytes) of the held statement revision. */
  readonly revisionHash: string;
  readonly parties: readonly string[];
  readonly terminal: boolean;
  readonly rendered: RenderedOfferTerms;
}

/** Port backed by owning modules (F01.S04.M01, F01.S04.M02, F02.S01.M01, F02.S01.M04). */
export interface OfferCardRecordPort {
  resolve(tx: ReadScope, kind: OfferCardKind, refId: string, refRevision: number): VerifiedOfferReference | undefined;
  /** Looks up rootOfferId for a negotiation counter (F01.S04.M02 bazaar.negotiation.get). */
  rootOfferIdForNegotiation?(tx: ReadScope, negotiationId: string): string | undefined;
}

function cardDigest(unsigned: Record<string, unknown>): string {
  return `sha256-${sha256Base64url(encoder.encode(jcs(unsigned)))}`;
}

/** Computes ID-3 cid (sha256-<base64url>) of JCS bytes of an owning-module revision statement. */
export function computeRevisionCid(statementValue: unknown): string {
  return `sha256-${sha256Base64url(encoder.encode(jcs(statementValue)))}`;
}

export function validatePosterNote(note: string | undefined): Result<string | undefined, AppError> {
  if (note === undefined) return ok(undefined);
  if (codePointLength(note) > MAX_POSTER_NOTE_CHARS) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'posterNote', code: 'too_long' }] }));
  }
  // Never accept exact home/street addresses in poster notes (P3 boundary).
  if (hasHouseNumberOrAddress(note)) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'posterNote', code: 'address_forbidden' }] }));
  }
  return ok(note);
}

export async function signOfferCardStatement(
  signer: StatementSigner,
  payloadInput: OfferCardPayload,
): Promise<OfferCardStatement> {
  const payload = offerCardPayloadSchema.parse(payloadInput);
  const noteOk = validatePosterNote(payload.posterNote);
  if (!noteOk.ok) throw new Error('VALIDATION_FAILED');
  if (signer.principal !== payload.posterDid) throw new Error('FORBIDDEN');
  const unsigned = { v: 1 as const, type: OFFER_CARD_TYPE as typeof OFFER_CARD_TYPE, author: signer.principal, payload };
  const cid = cardDigest(unsigned);
  const withCid = { ...unsigned, cid };
  const sig = encodeBase64url(await signer.sign(encoder.encode(jcs(withCid))));
  return Object.freeze({ ...withCid, sig });
}

export async function verifyOfferCardStatement(
  input: unknown,
  options: { readonly keyFor?: (stmt: OfferCardStatement) => Promise<Uint8Array | undefined> } = {},
): Promise<Result<OfferCardStatement, AppError>> {
  const parsed = offerCardStatementSchema.safeParse(input);
  if (!parsed.success) return err(offerCardErrors.make('COMMS_CARD_SIGNATURE_INVALID'));
  const stmt = parsed.data;
  const noteOk = validatePosterNote(stmt.payload.posterNote);
  if (!noteOk.ok) return err(appError('VALIDATION_FAILED'));
  try {
    const { cid: _cid, sig, ...unsigned } = stmt;
    if (cardDigest(unsigned) !== stmt.cid) return err(offerCardErrors.make('COMMS_CARD_SIGNATURE_INVALID'));
    const pub = options.keyFor
      ? await options.keyFor(stmt)
      : stmt.author === stmt.payload.posterDid
        ? publicKeyFromDid(stmt.payload.posterDid)
        : undefined;
    if (!pub || pub.length !== 32) return err(offerCardErrors.make('COMMS_CARD_SIGNATURE_INVALID'));
    const valid = ed25519VerifyStrict(decodeBase64url(sig, 64), encoder.encode(jcs({ ...unsigned, cid: stmt.cid })), pub);
    if (!valid) return err(offerCardErrors.make('COMMS_CARD_SIGNATURE_INVALID'));
  } catch {
    return err(offerCardErrors.make('COMMS_CARD_SIGNATURE_INVALID'));
  }
  return ok(stmt);
}

export interface OfferCardOptions {
  localPrincipal(): string;
  signer(): StatementSigner;
  readonly records: OfferCardRecordPort;
  isBlockedByLocal?(tx: ReadScope, did: string): boolean;
  keyFor?(stmt: OfferCardStatement): Promise<Uint8Array | undefined>;
  /** Optional delivery hook delegating card transport to F08.S01.M01 encrypted messages. */
  deliverCard?(tx: WriteScope, threadId: string, statement: OfferCardStatement): void;
}

function supersedeOlderPostedCards(
  tx: WriteScope,
  threadId: string,
  refId: string,
  rootOfferId: string | undefined,
  newCardId: string,
  newRevision: number,
): Result<void, AppError> {
  const repo = tx.repo(offerCardRepo);
  const page = repo.query({ where: { thread: threadId }, limit: 200 });
  if (!page.ok) return page;
  for (const row of page.value.items) {
    if (row.id === newCardId) continue;
    const sameRef = row.data.refId === refId || (rootOfferId !== undefined && (row.data.refId === rootOfferId || row.data.rootOfferId === rootOfferId));
    if (!sameRef) continue;
    if ((row.data.displayState === 'posted' || row.data.displayState === 'frozen') && row.data.refRevision < newRevision) {
      const saved = repo.put(
        row.id,
        { ...row.data, displayState: 'superseded', supersededBy: newCardId },
        { expectedRevision: row.revision },
      );
      if (!saved.ok) return saved;
    }
  }
  return ok(undefined);
}

export function offerCardDefinitions(options: OfferCardOptions) {
  const isLocal = (ctx: CommandContext | QueryContext) =>
    ctx.actor.kind === 'user' && ctx.actor.id === options.localPrincipal();

  // ------------------------------------------------------------------ 1. comms.offer_card.post
  const post = defineCommand({
    name: 'comms.offer_card.post',
    module: 'F08.S02.M01',
    capability: 'comms.offer_card.post',
    surface: 'vault',
    idempotent: true,
    deliveryEligible: true,
    input: z.strictObject({
      threadId: z.string().min(1).max(128),
      kind: z.enum(OFFER_CARD_KINDS),
      refId: uuidv7(),
      refRevision: z.int().min(1),
      expectedRevisionHash: z.string().regex(CID_RE).optional(),
      posterNote: z.string().max(MAX_POSTER_NOTE_CHARS * 4).optional(),
    }),
    async handler(ctx, input) {
      if (!isLocal(ctx)) return err(appError('FORBIDDEN'));
      const me = options.localPrincipal();

      // V06: posterNote validation.
      const noteCheck = validatePosterNote(input.posterNote);
      if (!noteCheck.ok) return noteCheck;

      // V05: thread must be active and actor must be a participant.
      const threadRow = resolveEffectiveThread(ctx.tx, input.threadId, ctx.clock.now());
      if (!threadRow || threadRow.data.status !== 'active') {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'threadId', code: 'thread_not_active' }] }));
      }
      const activeParticipants = new Set(threadRow.data.participants.filter(p => p.leftAt === undefined).map(p => p.did));
      if (!activeParticipants.has(me)) {
        return err(appError('VALIDATION_FAILED'));
      }

      // V01: resolve owning-module record & verified revision.
      const ref = options.records.resolve(ctx.tx, input.kind, input.refId, input.refRevision);
      if (!ref) return err(appError('NOT_FOUND'));

      // V02: poster must be a party of the referenced record.
      if (!ref.parties.includes(me)) return err(appError('FORBIDDEN'));

      // V05: all parties of the referenced record must be participants of the thread.
      for (const party of ref.parties) {
        if (!activeParticipants.has(party)) {
          return err(appError('VALIDATION_FAILED', { fields: [{ path: 'refId', code: 'party_not_in_thread' }] }));
        }
      }

      // V03: pinned revision hash check if caller supplied expectedRevisionHash.
      if (input.expectedRevisionHash !== undefined && input.expectedRevisionHash !== ref.revisionHash) {
        return err(offerCardErrors.make('COMMS_CARD_REVISION_MISMATCH'));
      }

      // V04: referenced record must not be in a terminal state at posting.
      if (ref.terminal) return err(appError('CONFLICT_STATE'));

      // Idempotency on (threadId, refId, refRevision).
      const repo = ctx.tx.repo(offerCardRepo);
      const existingPage = repo.query({ where: { threadRef: `${threadRow.id}/${input.refId}` }, limit: 50 });
      if (!existingPage.ok) return existingPage;
      const duplicate = existingPage.value.items.find(r => r.data.refRevision === input.refRevision);
      if (duplicate) {
        return ok({
          cardId: duplicate.id,
          revision: duplicate.revision,
          displayState: duplicate.data.displayState,
          refRevisionHash: duplicate.data.refRevisionHash,
        });
      }

      // V07: UX guard — max 20 cards per thread per day.
      const rateKey = `${threadRow.id}/${me}`;
      const rRepo = ctx.tx.repo(offerCardRateRepo);
      const rate = rRepo.get(rateKey);
      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      const reset = !rate || nowMs - Date.parse(rate.data.windowStart) >= DAY_MS;
      const used = reset ? 0 : rate.data.count;
      if (used >= MAX_CARDS_PER_THREAD_PER_DAY_UX) {
        return err(appError('RATE_LIMITED', { retryAfterMs: DAY_MS }));
      }
      const savedRate = rRepo.put(
        rateKey,
        { count: used + 1, windowStart: reset ? nowIso : rate.data.windowStart },
        { expectedRevision: rate?.revision ?? 0 },
      );
      if (!savedRate.ok) return savedRate;

      const cardId = ctx.ids.next();
      const statement = await signOfferCardStatement(options.signer(), {
        cardId,
        threadId: threadRow.id,
        kind: input.kind,
        refId: input.refId,
        ...(ref.rootOfferId !== undefined ? { rootOfferId: ref.rootOfferId } : {}),
        refRevision: input.refRevision,
        refRevisionHash: ref.revisionHash,
        posterDid: me,
        ...(input.posterNote !== undefined ? { posterNote: input.posterNote } : {}),
        postedAtClaim: nowIso,
      });

      // Supersede older posted cards of same refId / rootOfferId only because this card is verified `posted`.
      const sup = supersedeOlderPostedCards(ctx.tx, threadRow.id, input.refId, ref.rootOfferId, cardId, input.refRevision);
      if (!sup.ok) return sup;

      const saved = repo.put(
        cardId,
        {
          id: cardId,
          tenantId: ctx.tenantId,
          threadId: threadRow.id,
          kind: input.kind,
          refId: input.refId,
          ...(ref.rootOfferId !== undefined ? { rootOfferId: ref.rootOfferId } : {}),
          refRevision: input.refRevision,
          refRevisionHash: ref.revisionHash,
          posterDid: me,
          ...(input.posterNote !== undefined ? { posterNote: input.posterNote } : {}),
          displayState: 'posted',
          statementCid: statement.cid,
          statement,
          postedAtClaim: nowIso,
        },
        { expectedRevision: 0 },
      );
      if (!saved.ok) return saved;

      if (options.deliverCard) {
        options.deliverCard(ctx.tx, threadRow.id, statement);
      } else {
        for (const p of threadRow.data.participants) {
          if (p.did === me || p.leftAt !== undefined) continue;
          for (const mb of p.replyMailboxes ?? []) {
            ctx.tx.sync.enqueue(`${mb.relayId}/mailbox/${mb.mailboxId}`, statement);
          }
        }
      }

      ctx.emit(offerCardPostedEvent, {
        aggregate: { type: 'offer_card', id: cardId },
        revision: saved.value.revision,
        payload: {
          cardId,
          threadId: threadRow.id,
          kind: input.kind,
          refId: input.refId,
          refRevision: input.refRevision,
          refRevisionHash: ref.revisionHash,
          posterDid: me,
          origin: 'local',
        },
      });

      return ok({
        cardId,
        revision: saved.value.revision,
        displayState: 'posted' as const,
        refRevisionHash: ref.revisionHash,
      });
    },
  });

  // ------------------------------------------------------------------ 2. comms.offer_card.list_thread
  const listThread = defineQuery({
    name: 'comms.offer_card.list_thread',
    module: 'F08.S02.M01',
    capability: 'comms.offer_card.read',
    surface: 'vault',
    input: z.strictObject({
      threadId: z.string().min(1).max(128),
      includeClosed: z.boolean().default(true),
      limit: z.int().min(1).max(50).default(50),
    }),
    handler(ctx, input) {
      if (!isLocal(ctx)) return err(appError('FORBIDDEN'));
      const me = options.localPrincipal();
      const threadRow = resolveEffectiveThread(ctx.tx, input.threadId, ctx.clock.now());
      if (!threadRow || !threadRow.data.participants.some(p => p.did === me)) {
        return err(appError('NOT_FOUND'));
      }
      const page = ctx.tx.repo(offerCardRepo).query({ where: { thread: threadRow.id }, limit: 200 });
      if (!page.ok) return page;

      const items = page.value.items
        .map(r => r.data)
        .filter(c => input.includeClosed || c.displayState !== 'closed')
        .sort((a, b) => (a.postedAtClaim < b.postedAtClaim ? -1 : a.postedAtClaim > b.postedAtClaim ? 1 : a.id < b.id ? -1 : 1))
        .slice(0, input.limit)
        .map(card => {
          // Render amounts, items, and terms ONLY from the verified owning-module pinned revision.
          const resolved = options.records.resolve(ctx.tx, card.kind, card.refId, card.refRevision);
          const hashMatches = resolved !== undefined && resolved.revisionHash === card.refRevisionHash;
          const roleMatches = resolved !== undefined && resolved.parties.includes(card.posterDid);
          if (card.displayState === 'posted' && (!resolved || !hashMatches || !roleMatches)) {
            return {
              ...card,
              displayState: 'unverified' as const,
              unverifiedReason: !resolved
                ? ('record_removed' as const)
                : !hashMatches
                  ? ('revision_mismatch' as const)
                  : ('role_mismatch' as const),
              rendered: undefined,
            };
          }
          return {
            ...card,
            rendered: hashMatches && roleMatches ? resolved.rendered : undefined,
          };
        });

      return ok({ items });
    },
  });

  return {
    post,
    listThread,
    all: [post, listThread] as const,
  };
}

/**
 * Verifies and ingests an inbound `classrup.comms.offer_card/v1` statement into the local vault.
 * Cards whose referenced owning-module record has not yet arrived start in `waiting` (up to 7 days);
 * invalid signatures, mismatched hashes, or non-party signers become `unverified` and supersede nothing.
 */
export async function ingestOfferCard(
  tx: WriteScope,
  params: {
    readonly tenantId: string;
    readonly localDid: string;
    readonly statement: unknown;
    readonly records: OfferCardRecordPort;
    readonly nowIso: string;
    readonly isBlockedByLocal?: (tx: ReadScope, did: string) => boolean;
    readonly keyFor?: (stmt: OfferCardStatement) => Promise<Uint8Array | undefined>;
    readonly emit?: CommandContext['emit'];
  },
): Promise<Result<{ readonly cardId: string; readonly displayState: OfferCardDisplayState | 'dropped' }, AppError>> {
  const verified = await verifyOfferCardStatement(params.statement, {
    ...(params.keyFor ? { keyFor: params.keyFor } : {}),
  });
  if (!verified.ok) return verified;
  const stmt = verified.value;
  const p = stmt.payload;

  // V09: silently drop cards from DIDs the local principal blocked.
  if (p.posterDid !== params.localDid && params.isBlockedByLocal?.(tx, p.posterDid)) {
    return ok({ cardId: p.cardId, displayState: 'dropped' });
  }

  const repo = tx.repo(offerCardRepo);
  const existing = repo.get(p.cardId);
  if (existing) {
    return ok({ cardId: existing.id, displayState: existing.data.displayState });
  }

  const ref = params.records.resolve(tx, p.kind, p.refId, p.refRevision);
  let displayState: OfferCardDisplayState = 'waiting';
  let unverifiedReason: OfferCardUnverifiedReason | undefined;

  if (!ref) {
    // V07 receiver cap: at most 50 waiting cards per thread and poster.
    const tPage = repo.query({ where: { thread: p.threadId }, limit: 200 });
    if (!tPage.ok) return tPage;
    const waitingByPoster = tPage.value.items.filter(
      r => r.data.posterDid === p.posterDid && r.data.displayState === 'waiting',
    ).length;
    if (waitingByPoster >= MAX_WAITING_CARDS_PER_THREAD_POSTER) {
      return ok({ cardId: p.cardId, displayState: 'dropped' });
    }
    displayState = 'waiting';
  } else if (ref.revisionHash !== p.refRevisionHash) {
    displayState = 'unverified';
    unverifiedReason = 'revision_mismatch';
  } else if (!ref.parties.includes(p.posterDid)) {
    displayState = 'unverified';
    unverifiedReason = 'role_mismatch';
  } else {
    displayState = 'posted';
  }

  // Only a card that reached `posted` supersedes older posted cards (T15).
  if (displayState === 'posted') {
    const sup = supersedeOlderPostedCards(tx, p.threadId, p.refId, ref?.rootOfferId ?? p.rootOfferId, p.cardId, p.refRevision);
    if (!sup.ok) return sup;
  }

  const saved = repo.put(
    p.cardId,
    {
      id: p.cardId,
      tenantId: params.tenantId,
      threadId: p.threadId,
      kind: p.kind,
      refId: p.refId,
      ...(ref?.rootOfferId !== undefined
        ? { rootOfferId: ref.rootOfferId }
        : p.rootOfferId !== undefined
          ? { rootOfferId: p.rootOfferId }
          : {}),
      refRevision: p.refRevision,
      refRevisionHash: p.refRevisionHash,
      posterDid: p.posterDid,
      ...(p.posterNote !== undefined ? { posterNote: p.posterNote } : {}),
      displayState,
      ...(unverifiedReason !== undefined ? { unverifiedReason } : {}),
      statementCid: stmt.cid,
      statement: stmt,
      postedAtClaim: p.postedAtClaim,
      receivedAt: params.nowIso,
    },
    { expectedRevision: 0 },
  );
  if (!saved.ok) return saved;

  if (displayState === 'posted') {
    params.emit?.(offerCardPostedEvent, {
      aggregate: { type: 'offer_card', id: p.cardId },
      revision: saved.value.revision,
      payload: {
        cardId: p.cardId,
        threadId: p.threadId,
        kind: p.kind,
        refId: p.refId,
        refRevision: p.refRevision,
        refRevisionHash: p.refRevisionHash,
        posterDid: p.posterDid,
        origin: 'federated',
      },
    });
  }

  return ok({ cardId: p.cardId, displayState });
}

export type OfferCardLifecycleEvent =
  | { readonly type: 'close'; readonly refId: string; readonly reason: OfferCardClosedReason }
  | { readonly type: 'supersede'; readonly refId: string; readonly rootOfferId?: string; readonly newRevision?: number }
  | { readonly type: 'fork'; readonly refId: string }
  | { readonly type: 'thread_archived'; readonly threadId: string };

/** Applies verified owning-module lifecycle events to local offer cards monotonically. */
export function applyOfferCardLifecycleEvent(
  tx: WriteScope,
  event: OfferCardLifecycleEvent,
): Result<{ readonly updated: number }, AppError> {
  const repo = tx.repo(offerCardRepo);
  let updated = 0;

  if (event.type === 'thread_archived') {
    const page = repo.query({ where: { thread: event.threadId }, limit: 200 });
    if (!page.ok) return page;
    for (const row of page.value.items) {
      if (row.data.frozenReadOnly) continue;
      const saved = repo.put(row.id, { ...row.data, frozenReadOnly: true }, { expectedRevision: row.revision });
      if (!saved.ok) return saved;
      updated += 1;
    }
    return ok({ updated });
  }

  const page = repo.query({ limit: 500 });
  if (!page.ok) return page;
  for (const row of page.value.items) {
    const matches =
      row.data.refId === event.refId ||
      (event.type === 'supersede' && event.rootOfferId !== undefined && (row.data.refId === event.rootOfferId || row.data.rootOfferId === event.rootOfferId)) ||
      (event.type === 'close' && row.data.rootOfferId === event.refId);
    if (!matches) continue;
    if (row.data.displayState === 'closed' || row.data.displayState === 'superseded' || row.data.displayState === 'unverified') {
      continue;
    }

    if (event.type === 'close') {
      const saved = repo.put(
        row.id,
        { ...row.data, displayState: 'closed', closedReason: event.reason },
        { expectedRevision: row.revision },
      );
      if (!saved.ok) return saved;
      updated += 1;
    } else if (event.type === 'fork' && row.data.displayState === 'posted') {
      const saved = repo.put(row.id, { ...row.data, displayState: 'frozen' }, { expectedRevision: row.revision });
      if (!saved.ok) return saved;
      updated += 1;
    } else if (event.type === 'supersede' && (row.data.displayState === 'posted' || row.data.displayState === 'frozen')) {
      if (event.newRevision === undefined || row.data.refRevision < event.newRevision) {
        const saved = repo.put(row.id, { ...row.data, displayState: 'superseded' }, { expectedRevision: row.revision });
        if (!saved.ok) return saved;
        updated += 1;
      }
    }
  }
  return ok({ updated });
}

/** Re-verifies waiting cards against newly arrived records and expires > 7d waiting cards to `unverified`. */
export function reconcileWaitingOfferCards(
  tx: WriteScope,
  params: { readonly records: OfferCardRecordPort; readonly nowMs: number; readonly emit?: CommandContext['emit'] },
): Result<{ readonly promoted: number; readonly expired: number }, AppError> {
  const repo = tx.repo(offerCardRepo);
  const page = repo.query({ limit: 500 });
  if (!page.ok) return page;
  let promoted = 0;
  let expired = 0;

  for (const row of page.value.items) {
    if (row.data.displayState !== 'waiting') continue;
    const ref = params.records.resolve(tx, row.data.kind, row.data.refId, row.data.refRevision);
    if (ref) {
      if (ref.revisionHash !== row.data.refRevisionHash || !ref.parties.includes(row.data.posterDid)) {
        const saved = repo.put(
          row.id,
          {
            ...row.data,
            displayState: 'unverified',
            unverifiedReason: ref.revisionHash !== row.data.refRevisionHash ? 'revision_mismatch' : 'role_mismatch',
          },
          { expectedRevision: row.revision },
        );
        if (!saved.ok) return saved;
      } else {
        const sup = supersedeOlderPostedCards(tx, row.data.threadId, row.data.refId, ref.rootOfferId, row.id, row.data.refRevision);
        if (!sup.ok) return sup;
        const saved = repo.put(row.id, { ...row.data, displayState: 'posted' }, { expectedRevision: row.revision });
        if (!saved.ok) return saved;
        params.emit?.(offerCardPostedEvent, {
          aggregate: { type: 'offer_card', id: row.id },
          revision: saved.value.revision,
          payload: {
            cardId: row.id,
            threadId: row.data.threadId,
            kind: row.data.kind,
            refId: row.data.refId,
            refRevision: row.data.refRevision,
            refRevisionHash: row.data.refRevisionHash,
            posterDid: row.data.posterDid,
            origin: 'federated',
          },
        });
        promoted += 1;
      }
    } else {
      const baseMs = Date.parse(row.data.receivedAt ?? row.data.postedAtClaim);
      if (Number.isFinite(baseMs) && params.nowMs - baseMs >= OFFER_CARD_WAITING_TTL_MS) {
        const saved = repo.put(
          row.id,
          { ...row.data, displayState: 'unverified', unverifiedReason: 'record_missing' },
          { expectedRevision: row.revision },
        );
        if (!saved.ok) return saved;
        expired += 1;
      }
    }
  }
  return ok({ promoted, expired });
}
