import { boundedString, decodableDid, defineErrors, defineEvent, defineRepo, intakeQuarantineSchema, money, timestamp, uuidv7, z } from '@classrup/kernel';
import { dealAssetDescriptorSchema, moneyWireSchema, paymentMethodSchema, storedStatementEnvelopeSchema, UUID_ANY_RE } from '@classrup/commerce';
import { classification } from '@classrup/privacy';

export const OFFER_SCHEMA = 'classrup.bazaar.offer_record/v1';
export const OFFER_STATEMENT = 'classrup.bazaar.offer/v1';
export const WITHDRAWAL_STATEMENT = 'classrup.bazaar.offer_withdrawal/v1';
export const DECISION_STATEMENT = 'classrup.bazaar.offer_decision/v1';
export const RESERVATION_STATEMENT = 'classrup.bazaar.reservation/v1';
export const OFFER_CONSENT_KEY = 'consent.bazaar.offer.accept.v1';
export const HOUR_MS = 3_600_000;
export const DAY_MS = 24 * HOUR_MS;

/** A decodable did:key (DIV-06), or the pseudonym account deletion writes over a deleted party in stored records. */
export const didSchema = z.union([decodableDid(), z.string().min(1).max(200).regex(/^(?!did:)/)]);
export const cidSchema = z.string().min(1).max(200);
export const hexHashSchema = z.string().regex(/^[a-f0-9]{64}$/);
export const streamSchema = z.string().regex(/^thr:[A-Za-z0-9_-]{22}$/);
export const noteSchema = boundedString({ max: 280 });
export const amountSchema = moneyWireSchema;
export const mailboxSchema = z.strictObject({ relayId: z.string().min(1).max(253), mailboxId: z.string().min(1).max(200) });
export type Mailbox = z.output<typeof mailboxSchema>;
export const lifetimeSchema = z.int().min(HOUR_MS).max(7 * DAY_MS).default(2 * DAY_MS);

/** The listing terms a counterparty reviewed; a difference in any of them is material (PS-003-02). */
export const listingTermsSchema = z.strictObject({
  categoryId: z.string().max(512), condition: z.string().max(64).optional(), value: money({ sign: 'nonNegative' }).optional(),
});
export type ListingTerms = z.output<typeof listingTermsSchema>;

export const offerStatusSchema = z.enum(['made', 'accepted', 'frozen', 'rejected', 'withdrawn', 'expired']);
export type OfferStatus = z.output<typeof offerStatusSchema>;
export const offerReasonSchema = z.enum(['seller_rejected', 'countered', 'below_minimum', 'listing_full', 'blocked', 'listing_unavailable', 'superseded', 'timeout', 'conflict_resolved', 'buyer_withdrew']);
export type OfferReason = z.output<typeof offerReasonSchema>;
export const decisionReasonSchema = z.enum(['seller_rejected', 'listing_full', 'listing_unavailable', 'superseded', 'conflict_resolved']);
export type DecisionReason = z.output<typeof decisionReasonSchema>;

export const offerSchema = z.strictObject({
  localRole: z.enum(['buyer', 'seller']),
  listingId: uuidv7(), listingCid: cidSchema, variantId: uuidv7().optional(),
  buyerId: didSchema, sellerId: didSchema,
  quantity: z.int().min(1).max(100), amount: amountSchema, note: noteSchema.optional(),
  expiresAt: timestamp(), status: offerStatusSchema, decisionReason: offerReasonSchema.optional(),
  hiddenFromSeller: z.boolean(),
  listingRevisionAtOffer: z.int().min(1), listingTerms: listingTermsSchema,
  listingChangedSinceOffer: z.boolean(), listingUnavailable: z.boolean(),
  offerCid: cidSchema, subjectHash: hexHashSchema, streamId: streamSchema,
  paymentMethods: z.array(paymentMethodSchema).min(1).max(3), asset: dealAssetDescriptorSchema.optional(),
  replyMailboxes: z.array(mailboxSchema).min(1).max(3), peerMailboxes: z.array(mailboxSchema).min(1).max(3),
  consentCid: cidSchema.optional(), decisionCid: cidSchema.optional(), withdrawalCid: cidSchema.optional(),
  dealId: z.string().regex(UUID_ANY_RE).optional(), holdId: uuidv7().optional(), reservationCid: cidSchema.optional(),
  createdAt: timestamp(), updatedAt: timestamp(),
});
export type Offer = z.output<typeof offerSchema>;

export const offerRepo = defineRepo({ type: 'bazaar.offer', schema: offerSchema, indexes: {
  listing: (d) => d.listingId,
  buyer: (d) => d.buyerId,
  status: (d) => d.status,
  deal: (d) => d.dealId ?? null,
} });

/** Signed statements this vault authored or accepted, keyed by cid: evidence, export and replay protection. */
export const pricingStatementRepo = defineRepo({ type: 'bazaar.pricing_statement',
  schema: z.strictObject({ subjectId: z.string().min(1).max(64), envelope: storedStatementEnvelopeSchema }),
  indexes: { subject: (d) => d.subjectId } });
export const pricingQuarantineRepo = defineRepo({ type: 'bazaar.pricing_quarantine',
  schema: z.strictObject({ cid: cidSchema.optional(), reason: z.enum(['signature_invalid', 'role_mismatch', 'binding_mismatch', 'unknown_offer']), at: timestamp() }),
  indexes: {} });
/** CAP-8: offer intake that is refused outright, with the error code; the content is never kept. */
export const offerIntakeQuarantineRepo = defineRepo({ type: 'bazaar.intake_quarantine', schema: intakeQuarantineSchema, indexes: { at: (d) => d.refusedAt } });

export const offerStatementSchema = z.strictObject({
  offerId: uuidv7(), listingId: uuidv7(), listingCid: cidSchema, listingRevision: z.int().min(1), variantId: uuidv7().optional(),
  quantity: z.int().min(1).max(100), amount: amountSchema, expiresAt: timestamp(), note: noteSchema.optional(),
  streamId: streamSchema, replyMailboxes: z.array(mailboxSchema).min(1).max(3),
});
export const withdrawalStatementSchema = z.strictObject({ offerId: uuidv7(), offerCid: cidSchema, reason: z.enum(['buyer_withdrew', 'timeout']) });
export const decisionStatementSchema = z.strictObject({ offerId: uuidv7(), offerCid: cidSchema, outcome: z.enum(['rejected', 'expired']), reason: decisionReasonSchema });

export const offerErrors = defineErrors({
  BAZAAR_LISTING_NOT_OFFERABLE: { status: 409, retryable: false },
  BAZAAR_OFFER_CURRENCY_NOT_ACCEPTED: { status: 422, retryable: false },
  BAZAAR_OFFER_SELF: { status: 422, retryable: false },
  BAZAAR_OFFER_DUPLICATE: { status: 409, retryable: false },
  BAZAAR_OFFER_LIMIT: { status: 409, retryable: false },
  BAZAAR_OFFER_HOLD_FAILED: { status: 409, retryable: false },
  BAZAAR_OFFER_BELOW_MINIMUM: { status: 422, retryable: false },
});

const base = { offerId: uuidv7(), listingId: uuidv7(), buyerId: didSchema, sellerId: didSchema };
const role = z.enum(['buyer', 'seller']);
const terms = { variantId: uuidv7().optional(), quantity: z.int().min(1), amount: amountSchema };
export const offerMadeEvent = defineEvent('bazaar.offer.made', 1, 'P2', z.strictObject({ ...base, ...terms, expiresAt: timestamp(), localRole: role }));
export const offerAcceptedEvent = defineEvent('bazaar.offer.accepted', 1, 'P2', z.strictObject({ ...base, ...terms, dealId: z.string().max(128), holdId: uuidv7().optional(), localRole: role }));
export const offerRejectedEvent = defineEvent('bazaar.offer.rejected', 1, 'P2', z.strictObject({ ...base, reason: offerReasonSchema, localRole: role }));
export const offerWithdrawnEvent = defineEvent('bazaar.offer.withdrawn', 1, 'P2', z.strictObject({ ...base, reason: z.enum(['buyer_withdrew', 'blocked']), dealId: z.string().max(128).optional(), localRole: role }));
export const offerExpiredEvent = defineEvent('bazaar.offer.expired', 1, 'P2', z.strictObject({ ...base, reason: offerReasonSchema, dealId: z.string().max(128).optional(), localRole: role }));

/** Every offer field is P2: known to the two parties only, never public (PS-011-07.R01, F10.S02.M02). */
const OFFER_CLASSIFICATION: classification.ClassificationMap = {
  schema: OFFER_SCHEMA,
  fields: Object.fromEntries(classification.fieldPathsOfZod(offerSchema).map((path) => [path, { class: 'P2' as const }])),
};
try { classification.registerClassification(OFFER_CLASSIFICATION); } catch { /* already registered by a reloaded module */ }
