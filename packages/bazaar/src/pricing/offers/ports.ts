import { ok, type AppError, type CommandContext, type ReadScope, type Result } from '@classrup/kernel';
import type { DealAssetDescriptor, DealPort, PaymentMethod, StatementPublisherPort } from '@classrup/commerce';
import type { consent } from '@classrup/comms';
import type { VerifiedStatement } from '@classrup/discovery';
import type { Mailbox } from './schema.ts';

/** Seller-vault SellTerms of an own listing (F01.S01.M01). No module owns them yet, so there is no permissive default. */
export interface SellTerms {
  readonly acceptedCurrencies: readonly string[];
  readonly minOffer?: { readonly amount: string; readonly currency: string };
  readonly negotiable: boolean;
  readonly paymentMethods: readonly PaymentMethod[];
  /** F09.S03.M01 descriptor per crypto or non-snapshot currency. */
  readonly assets?: Readonly<Record<string, DealAssetDescriptor>>;
}

/** Buyer-vault view of a verified, mirrored listing projection (F11.S01.M02). */
export interface ListingView {
  readonly sellerId: string;
  readonly listingCid: string;
  readonly revision: number;
  readonly kind: 'sell' | 'wanted' | 'giveaway';
  readonly categoryId: string;
  readonly condition?: string;
  readonly value?: { readonly amount: string; readonly currency: string };
  readonly acceptedCurrencies: readonly string[];
  readonly negotiable: boolean;
  readonly paymentMethods: readonly PaymentMethod[];
  readonly assets?: Readonly<Record<string, DealAssetDescriptor>>;
  readonly inStock: boolean;
  readonly expiresAt: string;
  readonly tombstoned: boolean;
  readonly mailboxes: readonly Mailbox[];
}

export type ConsentSignInput = Omit<consent.ConsentPayload, 'signerDid' | 'signerKeyId' | 'signedAtClaim' | 'kind' | 'revokes'>
  & { readonly kind: 'consent'; readonly readConfirmed: true };
export type ConsentVerifyInput = Pick<consent.ConsentPayload, 'subjectType' | 'subjectRef' | 'subjectRevisionHash' | 'signerDid' | 'statementKey'>;
export interface PricingConsentPort {
  sign(ctx: CommandContext, input: ConsentSignInput): Promise<Result<{ readonly consentId: string }, AppError>>;
  verify(ctx: CommandContext, input: ConsentVerifyInput): Promise<Result<{ readonly result: 'valid' | 'stale' | 'revoked' | 'conflicted' | 'missing'; readonly consentId?: string }, AppError>>;
}

/** Binds the F08.S02.M02 handlers so that signing shares the acceptance transaction. */
export function consentPortFrom(definitions: ReturnType<typeof consent.consentDefinitions>): PricingConsentPort {
  return {
    async sign(ctx, input) {
      const result = await definitions.sign.handler(ctx, definitions.sign.input.parse(input));
      return result.ok ? ok({ consentId: result.value.consentId }) : result;
    },
    async verify(ctx, input) { return definitions.verify.handler(ctx, definitions.verify.input.parse(input)); },
  };
}

export interface PricingPorts {
  localPrincipal(): string;
  /** F11.S01.M02 federation.record.publish; this package never signs statements itself. */
  readonly publisher: StatementPublisherPort;
  verifyStatement(envelope: unknown): Promise<VerifiedStatement>;
  /** F11.S02.M03. An error or throw refuses the action (fail closed). */
  readonly conflicts: { isFrozen(tx: ReadScope, subjectRef: string): Result<{ readonly frozen: boolean }, AppError> };
  readonly blocks: { isBlockedEither(a: string, b: string): boolean };
  /** Largest minor-unit amount of a registered currency (F09.S03.M01/M03); undefined when unregistered. */
  maxAmount(currency: string): bigint | undefined;
  sellTerms(tx: ReadScope, listingId: string): SellTerms | undefined;
  /**
   * The buyer's view of one peer's listing. A listingId is chosen by whoever publishes it, so two peers can use the
   * same one: `of` names the seller, or the exact published revision, and the host must not return any other.
   */
  listingView(tx: ReadScope, listingId: string, of: { readonly sellerId: string } | { readonly listingCid: string }): ListingView | undefined;
  /** federation.record.receive for a relay search result that is not mirrored yet. */
  importListing?(ctx: CommandContext, envelope: unknown, relayId: string): Promise<Result<{ readonly cid: string }, AppError>>;
  /** comms.mailbox.list_own */
  ownMailboxes(tx: ReadScope): readonly Mailbox[];
  /**
   * `liveUntil` is commerce's dealLiveUntil: how long a Deal is still open or disputed. The sweeps renew its sale hold
   * from it (PS-008-03.R05); a host without it renews nothing.
   */
  readonly deals: Pick<DealPort, 'open' | 'cancel'> & Partial<Pick<DealPort, 'unfreeze'>>
    & { liveUntil?(ctx: CommandContext, dealId: string): number | undefined };
  readonly consent: PricingConsentPort;
  /** SHA-256 (hex) of the localized consent wording shown to the user. */
  consentTextHash(statementKey: string): string | undefined;
}
