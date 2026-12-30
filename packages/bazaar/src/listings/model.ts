import { boundedString, defineErrors, defineRepo, money, timestamp, uuidv7, z, type SignedEnvelope } from '@classrup/kernel';

const text = (min: number, max: number) => boundedString({ min, max }).refine(v => v === v.normalize('NFC') && !/[\p{Cc}\p{Cf}]/u.test(v));
const plainText = (min: number, max: number) => boundedString({ min, max }).refine(v => v === v.normalize('NFC') && !/[\p{Cc}\p{Cf}\u200B-\u200D\uFEFF]/u.test(v));

export const mediaRefSchema = z.strictObject({
  ref: z.string().regex(/^blob:sha256-[A-Za-z0-9_-]{43}$/),
  alt: plainText(1, 140).optional(),
  decorative: z.boolean().optional(),
}).refine(v => !(v.decorative && v.alt !== undefined), { path: ['alt'], message: 'Decorative media must not carry alt text.' });
export type MediaRef = z.output<typeof mediaRefSchema>;

export const subtypeRefSchema = z.strictObject({
  slug: z.enum(['services', 'rentals', 'auctions']),
  entity: z.string().min(1).max(64),
  id: uuidv7(),
});
export type SubtypeRef = z.output<typeof subtypeRefSchema>;

export const listingErrors = defineErrors({
  BAZAAR_LISTING_LOCATION_TOO_PRECISE: { status: 422, retryable: false },
  BAZAAR_LISTING_CATEGORY_INVALID: { status: 422, retryable: false },
  BAZAAR_LISTING_MEDIA_INVALID: { status: 422, retryable: false },
  BAZAAR_LISTING_DRAFT_LIMIT: { status: 409, retryable: false },
});

export const fields = {
  title: text(3, 120), description: boundedString({ max: 5000 }), categoryId: uuidv7(),
  condition: z.enum(['new', 'like_new', 'good', 'fair', 'poor', 'for_parts']).optional(),
  tags: z.array(text(2, 30)).max(10).default([]), locale: z.string().min(2).max(35).default('en'),
  regionCell: z.string().regex(/^[0123456789bcdefghjkmnpqrstuvwxyz]{4,5}$/).optional(),
  barterOptIn: z.boolean().default(false), value: money({ sign: 'nonNegative' }).optional(),
  privateNotes: boundedString({ max: 2000 }).default(''),
};
export const listingKindSchema = z.enum(['sell', 'wanted', 'giveaway', 'service', 'rental', 'auction']);
export const listingStatusSchema = z.enum(['draft', 'published', 'unpublished', 'expired', 'closed', 'archived', 'deleted']);
export const listingSchema = z.strictObject({ ...fields, ownerId: z.string().max(512), kind: listingKindSchema,
  status: listingStatusSchema, onHand: z.int().min(0).max(1),
  publicationCid: z.string().max(512).optional(), expiresAt: timestamp().optional(),
  media: z.array(mediaRefSchema).max(10).optional(),
  subtypeRef: subtypeRefSchema.optional(),
  currentPublicationId: uuidv7().optional(),
  publishedAt: timestamp().optional(),
  closeReason: z.enum(['sold', 'given', 'traded', 'fulfilled', 'sold_out', 'other']).optional(),
  deletedAt: timestamp().optional(),
});
export type Listing = z.output<typeof listingSchema>;
export const listingRepo = defineRepo({ type: 'bazaar.listing', schema: listingSchema, indexes: { owner: d => d.ownerId, status: d => d.status } });
export const publicationRepo = defineRepo({ type: 'bazaar.publication', schema: z.strictObject({ envelope: z.custom<SignedEnvelope>(v => typeof v === 'object' && v !== null), listingId: z.string().max(512) }), indexes: { listing: d => d.listingId } });
const holdSchema = z.strictObject({ listingId: z.string().max(512), ownerId: z.string().max(512), subjectId: z.string().max(512), revisionHash: z.string().max(512), expiresAt: timestamp(), state: z.enum(['active', 'released', 'converted']) });
export const inventoryHoldRepo = defineRepo({ type: 'bazaar.inventory_hold', schema: holdSchema, indexes: { listing: d => d.listingId, state: d => d.state, expiry: d => d.expiresAt, subject: d => d.subjectId } });
