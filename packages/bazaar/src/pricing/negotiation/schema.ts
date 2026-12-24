import { defineErrors, defineEvent, defineRepo, timestamp, uuidv7, z } from '@classrup/kernel';
import { UUID_ANY_RE } from '@classrup/commerce';
import { classification } from '@classrup/privacy';
import { amountSchema, cidSchema, didSchema, hexHashSchema, noteSchema, streamSchema } from '../offers/index.ts';

export const NEGOTIATION_SCHEMA = 'classrup.bazaar.negotiation/v1';
export const ROUND_RECORD_SCHEMA = 'classrup.bazaar.negotiation_round_record/v1';
export const ROUND_STATEMENT = 'classrup.bazaar.negotiation_round/v1';
export const CLOSE_STATEMENT = 'classrup.bazaar.negotiation_close/v1';
export const CONFIRM_STATEMENT = 'classrup.bazaar.negotiation_confirm/v1';
export const NEGOTIATION_CONSENT_KEY = 'consent.bazaar.negotiation.accept.v1';
export const MAX_ROUNDS = 10;

export const negotiationStatusSchema = z.enum(['open', 'frozen', 'accept_sent', 'accepted', 'rejected', 'withdrawn', 'expired']);
export type NegotiationStatus = z.output<typeof negotiationStatusSchema>;
export const closeOutcomeSchema = z.enum(['accepted', 'rejected', 'withdrawn', 'expired', 'superseded', 'listing_unavailable', 'blocked', 'frozen_discarded', 'timeout']);
export type CloseOutcome = z.output<typeof closeOutcomeSchema>;
/** `accepted` is a confirmation and `blocked` is never revealed, so neither appears in a close statement. */
export const statementOutcomeSchema = closeOutcomeSchema.exclude(['accepted', 'blocked']);
export type StatementOutcome = z.output<typeof statementOutcomeSchema>;

export const negotiationSchema = z.strictObject({
  localRole: z.enum(['buyer', 'seller']), listingId: uuidv7(), variantId: uuidv7().optional(),
  buyerId: didSchema, sellerId: didSchema, rootOfferId: uuidv7(), streamId: streamSchema,
  currency: z.string().max(32), quantity: z.int().min(1).max(100),
  status: negotiationStatusSchema, frozenReason: z.enum(['conflicting_rounds', 'hold_fork']).optional(),
  awaiting: didSchema, lastRoundNo: z.int().min(0).max(MAX_ROUNDS), lastRoundCid: cidSchema, listingRevision: z.int().min(1),
  listingChangedSinceRound: z.boolean(), closeOutcome: closeOutcomeSchema.optional(),
  acceptanceConsentCid: cidSchema.optional(), dealId: z.string().regex(UUID_ANY_RE).optional(), holdId: uuidv7().optional(),
  confirmationCid: cidSchema.optional(), expiresAt: timestamp(), graceUntil: timestamp().optional(), hardDeadline: timestamp(),
  createdAt: timestamp(), updatedAt: timestamp(),
});
export type Negotiation = z.output<typeof negotiationSchema>;

export const roundSchema = z.strictObject({
  negotiationId: uuidv7(), roundNo: z.int().min(1).max(MAX_ROUNDS), proposerId: didSchema, amount: amountSchema,
  quantity: z.int().min(1).max(100), note: noteSchema.optional(), listingRevision: z.int().min(1),
  claimedAt: timestamp(), expiresAt: timestamp(), prev: cidSchema, statementCid: cidSchema, subjectHash: hexHashSchema,
  receiptAt: timestamp().optional(), createdAt: timestamp(),
});
export type NegotiationRound = z.output<typeof roundSchema>;

export const negotiationRepo = defineRepo({ type: 'bazaar.negotiation', schema: negotiationSchema, indexes: {
  listing: (d) => d.listingId, offer: (d) => d.rootOfferId, status: (d) => d.status, deal: (d) => d.dealId ?? null,
} });
/** Keyed by statement cid: a round is never modified, and a fork keeps both signed rounds. */
export const roundRepo = defineRepo({ type: 'bazaar.negotiation_round', schema: roundSchema, indexes: {
  negotiation: (d) => d.negotiationId, proposer: (d) => d.proposerId,
} });

export const roundStatementSchema = z.strictObject({
  negotiationId: uuidv7(), rootOfferId: uuidv7(), roundNo: z.int().min(1).max(MAX_ROUNDS), amount: amountSchema,
  quantity: z.int().min(1).max(100), note: noteSchema.optional(), listingRevision: z.int().min(1),
  claimedAt: timestamp(), expiresAt: timestamp(), prev: cidSchema,
});
export const closeStatementSchema = z.strictObject({ negotiationId: uuidv7(), answersCid: cidSchema, outcome: statementOutcomeSchema });
export const confirmStatementSchema = z.strictObject({ negotiationId: uuidv7(), roundCid: cidSchema, acceptanceConsentCid: cidSchema, dealId: z.string().regex(UUID_ANY_RE) });

export const negotiationErrors = defineErrors({
  BAZAAR_NEGOTIATION_ROUND_LIMIT: { status: 409, retryable: false },
  BAZAAR_NEGOTIATION_NOT_CONVERGING: { status: 422, retryable: false },
  BAZAAR_NEGOTIATION_LISTING_CHANGED: { status: 409, retryable: false },
  BAZAAR_NEGOTIATION_HOLD_FAILED: { status: 409, retryable: false },
});

export const counteredEvent = defineEvent('bazaar.negotiation.countered', 1, 'P2', z.strictObject({
  negotiationId: uuidv7(), rootOfferId: uuidv7(), listingId: uuidv7(), variantId: uuidv7().optional(), roundNo: z.int(),
  proposerId: didSchema, recipientId: didSchema, amount: amountSchema, listingRevision: z.int(), expiresAt: timestamp(),
}));
export const closedEvent = defineEvent('bazaar.negotiation.closed', 1, 'P2', z.strictObject({
  negotiationId: uuidv7(), listingId: uuidv7(), variantId: uuidv7().optional(), buyerId: didSchema, sellerId: didSchema,
  outcome: closeOutcomeSchema, finalAmount: amountSchema.optional(), quantity: z.int(), dealId: z.string().max(128).optional(),
  holdId: uuidv7().optional(), localRole: z.enum(['buyer', 'seller']),
}));

/** All chain and round fields are P2 (F10.S02.M02). */
for (const [schema, shape] of [[NEGOTIATION_SCHEMA, negotiationSchema], [ROUND_RECORD_SCHEMA, roundSchema]] as const) {
  const map: classification.ClassificationMap = { schema,
    fields: Object.fromEntries(classification.fieldPathsOfZod(shape).map((path) => [path, { class: 'P2' as const }])) };
  try { classification.registerClassification(map); } catch { /* already registered by a reloaded module */ }
}
