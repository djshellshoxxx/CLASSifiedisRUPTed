// Vault-local plumbing shared by F01.S04.M01 and F01.S04.M02.
import { appError, canonicalJson, err, ok, sha256Hex, type AppError, type CommandContext, type ConsumerContext, type ReadScope, type Result, type WriteScope } from '@classrup/kernel';
import { signerIsAuthor, storedStatementEnvelopeSchema, type StoredStatementEnvelope, type UnilateralCancelReason } from '@classrup/commerce';
import { consentRepo } from '@classrup/comms';
import { releaseSubjectReservations, renewSaleHolds } from '../../listings/index.ts';
import { pricingQuarantineRepo, pricingStatementRepo, type ListingTerms, type Mailbox } from './schema.ts';
import type { PricingPorts } from './ports.ts';
import type { OfferContextTerms } from './terms.ts';

export type QuarantineReason = 'signature_invalid' | 'role_mismatch' | 'binding_mismatch' | 'unknown_offer';
export interface Inbound { offerId?: string; negotiationId?: string; accepted: boolean; status?: string; quarantineReason?: QuarantineReason | 'duplicate'; replyStatementCid?: string }

export const listingTerms = (source: { readonly categoryId: string; readonly condition?: string | undefined; readonly value?: { readonly amount: string; readonly currency: string } | undefined }): ListingTerms => ({
  categoryId: source.categoryId,
  ...(source.condition ? { condition: source.condition } : {}),
  ...(source.value ? { value: { amount: source.value.amount, currency: source.value.currency } } : {}),
});
export const termsDiffer = (a: ListingTerms, b: ListingTerms): boolean => canonicalJson(a) !== canonicalJson(b);

/** ID-3 hash of the signed statement without its signature and cid (F08.S02.M02 canonicalBytes). */
export async function subjectHashOf(envelope: StoredStatementEnvelope): Promise<string> {
  const { sig: _sig, cid: _cid, ...body } = envelope;
  return sha256Hex(canonicalJson(body));
}

/** Pages through a whole index; pricing volumes are bounded by the open and rate caps. */
export function allRows<T>(query: (cursor?: string) => Result<{ readonly items: readonly T[]; readonly nextCursor?: string }, AppError>): T[] {
  const rows: T[] = [];
  let cursor: string | undefined;
  do {
    const page = query(cursor);
    if (!page.ok) throw new Error('invalid pricing query');
    rows.push(...page.value.items);
    cursor = page.value.nextCursor;
  } while (cursor);
  return rows;
}

export function pricingKit(options: PricingPorts & { readonly contextTerms: OfferContextTerms }) {
  const me = () => options.localPrincipal();
  const isLocal = (ctx: { readonly actor: CommandContext['actor'] }) => ctx.actor.kind === 'user' && ctx.actor.id === me();
  /** Subscribers run as the system actor but act for the unlocked owner of this vault. */
  const asLocal = (ctx: ConsumerContext): CommandContext => ({ ...ctx, actor: { kind: 'user', id: me(), roles: ['member'] }, commandId: ctx.causationId, expectedRevision: undefined });

  function guard(tx: ReadScope, ...subjects: string[]): Result<void, AppError> {
    for (const subject of subjects) {
      let answer: ReturnType<PricingPorts['conflicts']['isFrozen']>;
      try { answer = options.conflicts.isFrozen(tx, subject); } catch { return err(appError('DEPENDENCY_UNAVAILABLE')); }
      if (!answer.ok) return err(appError('DEPENDENCY_UNAVAILABLE'));
      if (answer.value.frozen) return err(appError('CONFLICT_STATE', { params: { state: 'frozen' } }));
    }
    return ok(undefined);
  }

  function publish(tx: WriteScope, subjectId: string, type: string, body: unknown, stream: string, to: { readonly did: string; readonly mailboxes: readonly Mailbox[] }): Result<StoredStatementEnvelope, AppError> {
    const sent = options.publisher.publish(tx, { type, body, audience: 'participants', stream, maxCiphertextBytes: 12288,
      recipients: to.mailboxes.map((mailbox) => ({ did: to.did, mailboxId: mailbox.mailboxId })) });
    if (!sent.ok) return sent;
    const saved = tx.repo(pricingStatementRepo).put(sent.value.cid, { subjectId, envelope: sent.value.envelope }, { expectedRevision: 0 });
    return saved.ok ? ok(sent.value.envelope) : saved;
  }

  function remember(tx: WriteScope, subjectId: string, envelope: StoredStatementEnvelope): Result<void, AppError> {
    const saved = tx.repo(pricingStatementRepo).put(envelope.cid, { subjectId, envelope }, { expectedRevision: 0 });
    return saved.ok ? ok(undefined) : saved;
  }

  /** Delivers (or echoes, N13) a consent statement held by F08.S02.M02 to the other participant. */
  function sendConsent(ctx: CommandContext, subjectId: string, consentId: string, stream: string, to: { readonly did: string; readonly mailboxes: readonly Mailbox[] }): Result<void, AppError> {
    const record = ctx.tx.repo(consentRepo).get(consentId);
    if (!record) return err(appError('DEPENDENCY_UNAVAILABLE'));
    const sent = publish(ctx.tx, subjectId, 'classrup.comms.consent/v1', record.data.statement, stream, to);
    return sent.ok ? ok(undefined) : sent;
  }

  /** Fail-closed read of the conflict store for actions that are allowed on frozen subjects (V17). */
  function answers(tx: ReadScope, subject: string): Result<void, AppError> {
    try {
      return options.conflicts.isFrozen(tx, subject).ok ? ok(undefined) : err(appError('DEPENDENCY_UNAVAILABLE'));
    } catch { return err(appError('DEPENDENCY_UNAVAILABLE')); }
  }

  function quarantine(ctx: CommandContext, reason: QuarantineReason, cid?: string): Result<Inbound, AppError> {
    const saved = ctx.tx.repo(pricingQuarantineRepo).put(ctx.ids.next(), { ...(cid ? { cid } : {}), reason, at: ctx.clock.iso() }, { expectedRevision: 0 });
    return saved.ok ? ok({ accepted: false, quarantineReason: reason }) : saved;
  }

  /** Signature, author binding and cid replay checks. A settled outcome is returned as `done`. */
  async function inbound(ctx: CommandContext, input: unknown): Promise<Result<{ done: Inbound } | { envelope: StoredStatementEnvelope }, AppError>> {
    const parsed = storedStatementEnvelopeSchema.safeParse(input);
    if (!parsed.success) return err(appError('VALIDATION_FAILED'));
    const envelope = parsed.data;
    let verified;
    try { verified = await options.verifyStatement(structuredClone(input)); } catch { verified = undefined; }
    // signerIsAuthor again here: a host's verifier may accept a delegated key, and nothing in pricing can check one.
    if (!verified || verified.cid !== envelope.cid || verified.author !== envelope.author || verified.type !== envelope.type || !signerIsAuthor(envelope)) {
      const held = quarantine(ctx, 'signature_invalid');
      return held.ok ? ok({ done: held.value }) : held;
    }
    if (ctx.tx.repo(pricingStatementRepo).get(envelope.cid)) return ok({ done: { accepted: false, quarantineReason: 'duplicate' as const } });
    return ok({ envelope });
  }

  /** Cancels a Deal, releases its local hold and tells the buyer, all in the caller's transaction. */
  function voidDeal(ctx: CommandContext, subjectId: string, dealId: string, reason: UnilateralCancelReason,
    notice: { readonly holdId?: string | undefined; readonly listingId: string; readonly streamId: string; readonly to: { readonly did: string; readonly mailboxes: readonly Mailbox[] } }): Result<void, AppError> {
    const cancelled = options.contextTerms.within(ctx.tx, () => options.deals.cancel(ctx, dealId, reason));
    if (!cancelled.ok) return cancelled;
    const released = releaseSubjectReservations(ctx, subjectId);
    if (!released.ok) return released;
    if (!notice.holdId) return ok(undefined);
    const sent = publish(ctx.tx, subjectId, 'classrup.bazaar.reservation_release/v1',
      { subjectId, holdId: notice.holdId, itemId: notice.listingId, giverId: me(), reason: 'deal_cancelled' }, notice.streamId, notice.to);
    return sent.ok ? ok(undefined) : sent;
  }

  /** Keeps the seller's sale hold alive while its Deal is. A frozen reservation is the owner's to decide (V16). */
  function renewHold(ctx: CommandContext, record: { readonly subjectId: string; readonly listingId: string; readonly dealId?: string | undefined }): Result<number, AppError> {
    const liveUntil = record.dealId ? options.deals.liveUntil?.(ctx, record.dealId) : undefined;
    if (liveUntil === undefined || !guard(ctx.tx, `reservation:bazaar_listing:${record.listingId}`).ok) return ok(0);
    return renewSaleHolds(ctx, record.subjectId, liveUntil);
  }

  function withinLimit(amount: { readonly amount: string; readonly currency: string }): boolean {
    const max = options.maxAmount(amount.currency);
    return max !== undefined && BigInt(amount.amount) <= max;
  }

  return { me, isLocal, asLocal, guard, answers, publish, sendConsent, remember, quarantine, inbound, voidDeal, renewHold, withinLimit };
}
export type PricingKit = ReturnType<typeof pricingKit>;
