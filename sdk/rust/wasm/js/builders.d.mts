/** Types for the statement builders (`builders.mjs`). */

/** A time on the hour: a `Date`, or a UTC ISO 8601 string ending in `Z`. See `publicHour`. */
export type PublicTime = string | Date;

/** The last envelope this author signed, on any of the three types: they share one chain. */
export interface PreviousEnvelope {
  seq: number;
  cid: string;
}

export interface StatementHeader {
  /** Ed25519 `did:key` of the author, whose seed must sign the draft. */
  author: string;
  /** `null` for the author's very first envelope. */
  previous: PreviousEnvelope | null;
  /** Default: the current hour. */
  createdAt?: PublicTime;
}

export interface Money {
  /** Whole minor units, for example `"2500"` for 25.00 EUR. */
  amount: string;
  currency: string;
}

export interface MailboxHint {
  relayId: string;
  mailboxId: string;
}

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

export interface SellTerms {
  askingPrice: Money;
  acceptedCurrencies: string[];
  paymentMethods: string[];
  cryptoAssets?: Json;
  negotiable: boolean;
  pickup: boolean;
  delivery: boolean;
  deliveryNote?: string;
}

export interface WantTerms {
  categoryId: string;
  keywords: string[];
  minCondition: string;
  /** Default 1. */
  quantityWanted?: number;
  barterAcceptable: boolean;
  barterNote?: string;
  maxDistanceBucket?: Json;
  neededBy?: PublicTime;
  /** Published to everyone, so it needs `budgetVisible: true`. */
  maxBudget?: Money;
  budgetVisible?: boolean;
}

export interface GiveawayTerms {
  selectionMode: string;
  queueLimit: number;
  closesAt?: PublicTime;
}

export interface ListingVariant {
  variantId: string;
  label: string;
  attributes?: { [key: string]: Json };
  price?: Money;
  inStock: boolean;
}

interface ListingCommon {
  listingId: string;
  title: string;
  description: string;
  categoryId: string;
  condition?: string;
  /** Each entry needs `alt` text or `decorative: true`. */
  media?: Array<{ ref: string; alt?: string; decorative?: boolean }>;
  tags?: string[];
  locale: string;
  /** L2: a geohash cell of 4 or 5 characters. */
  regionCell: string;
  subtypeRef?: string;
  tenantId: string;
  /** Default 1. Raise it each time you publish a change. */
  listingRevision?: number;
  /** Default: `createdAt`. */
  publishedAt?: PublicTime;
  expiresAt: PublicTime;
  /** Default true. */
  inStock?: boolean;
  /** Default false. */
  barterAcceptable?: boolean;
  /** 1 to 3. */
  mailboxHints: MailboxHint[];
  /** The owner's consent to publish this record beyond the home relay. */
  federationOptIn: true;
  variants?: ListingVariant[];
}

export type ListingFields = ListingCommon &
  (
    | { kind: 'sell'; sell: SellTerms; want?: never; giveaway?: never }
    | { kind: 'want' | 'wanted'; want: WantTerms; sell?: never; giveaway?: never }
    | { kind: 'giveaway'; giveaway: GiveawayTerms; sell?: never; want?: never }
  );

export interface ProfileFields {
  displayPseudonym: string;
  bio?: string;
  avatar?: { ref: string; mime: string; widthPx?: number; heightPx?: number; bytes?: number; sha256?: string };
  languages?: string[];
  /** L2: a geohash cell of 4 or 5 characters. */
  regionCell?: string;
  /** At most 5. */
  mailboxes?: MailboxHint[];
  publishedAt?: PublicTime;
  /** The owner's consent to publish the profile. Checked here, not sent. */
  federationOptIn: true;
}

export type ListingInput = StatementHeader & { listing: ListingFields };
export type ProfileInput = StatementHeader & { profile: ProfileFields };
export type TombstoneInput = StatementHeader & {
  /** A cid, or the record key: the `listingId`, or the author's did for the profile. */
  target: string;
  reason: string;
};

/** An unsigned envelope, ready for `signEnvelope`. */
export interface StatementDraft {
  type: string;
  author: string;
  createdAt: string;
  seq: number;
  prev: string | null;
  payload: Record<string, unknown>;
  ext: { stream: 'pub'; signerKey: string; audience?: 'public'; locationLevel?: 'L2' };
}

export interface BuildIssue {
  /** Where in your input, for example `listing.sell.askingPrice.amount`. */
  path: string;
  /** The code the relay would have answered with. */
  code:
    | 'VALIDATION_FAILED'
    | 'FEDERATION_PAYLOAD_INVALID'
    | 'FEDERATION_NOT_OPTED_IN'
    | 'FEDERATION_RECORD_TIME_INVALID';
  reason: string;
  message: string;
}

export type BuildResult =
  | { ok: true; value: StatementDraft }
  | { ok: false; error: { code: BuildIssue['code']; reason: string; message: string; issues: BuildIssue[] } };

export interface BuildOptions {
  /** Clock in milliseconds. Default `Date.now()`. */
  now?: number;
}

export function publicHour(time?: number | string | Date): string;
export function buildListing(input: ListingInput, options?: BuildOptions): BuildResult;
export function buildProfile(input: ProfileInput, options?: BuildOptions): BuildResult;
export function buildTombstone(input: TombstoneInput, options?: BuildOptions): BuildResult;
