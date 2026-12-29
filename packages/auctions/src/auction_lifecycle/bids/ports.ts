// F04.S01.M02 Bidding: injected ports (PS-033).
import type { AppError, RateLimitPort, Result } from '@classrup/kernel';
import type { ProtocolEnvelope, ProtocolEnvelopeDraft } from '@classrup/federation';
import type { RelayReceipt } from './schema.ts';

export const BIDS_PORTS = {
  bidderSigner: 'auctions.bids.bidder_signer',
  hostSigner: 'auctions.bids.host_signer',
  bidCipher: 'auctions.bids.bid_cipher',
  blockCheck: 'auctions.bids.block_check',
  rateLimit: 'auctions.bids.rate_limit',
  accountLimit: 'auctions.bids.account_limit',
  relayReceipt: 'auctions.bids.relay_receipt',
  consent: 'auctions.bids.consent',
  hostTransport: 'auctions.bids.host_transport',
  notify: 'auctions.bids.notify',
  metrics: 'auctions.bids.metrics',
} as const;

export interface BidEnvelopeSignerPort {
  readonly keyId: string;
  signEnvelope(draft: ProtocolEnvelopeDraft): Result<ProtocolEnvelope, AppError>;
}

export interface BidPrivatePart {
  readonly bidderId: string;
  readonly maxAmount?: { readonly amount: string; readonly currency: string };
  readonly clientNonce: string;
}

export interface BidCipherPort {
  encryptToHost(hostKeyId: string, privatePart: BidPrivatePart): Result<unknown, AppError>;
  decryptForHost(hostKeyId: string, sealed: unknown): Result<BidPrivatePart, AppError>;
}

export interface BidBlockCheckPort {
  isBlockedEither(a: string, b: string): boolean;
}

export interface BidAccountLimitPort {
  check(input: { readonly subjectKey: string; readonly limitKey: 'bids_per_day' }): Result<
    { readonly allowed: boolean; readonly resetsAt?: string },
    AppError
  >;
}

export interface RelayReceiptPort {
  issue(input: {
    readonly relayId: string;
    readonly destination: string;
    readonly requestBytes: Uint8Array;
  }): Result<RelayReceipt, AppError>;
  verify?(receipt: RelayReceipt, requestBytes: Uint8Array): boolean;
}

export interface BidConsentPort {
  check(purpose: 'notify_push', hostRelayId: string): boolean;
}

export interface BidHostTransportPort {
  placeBid(hostRelayId: string, bidEnvelope: ProtocolEnvelope): Promise<Result<{
    readonly receipt: ProtocolEnvelope;
    readonly relayReceipt?: RelayReceipt;
    readonly minNextBid: { readonly amount: string; readonly currency: string };
  }, AppError>>;
  applyRetraction?(hostRelayId: string, retractionEnvelope: ProtocolEnvelope): Promise<Result<{
    readonly receipt: ProtocolEnvelope;
    readonly relayReceipt?: RelayReceipt;
  }, AppError>>;
}

export interface BidNotifyPort {
  dispatch(input: {
    readonly userDid: string;
    readonly channel: 'push';
    readonly category: 'auctions';
    readonly templateKey: string;
    readonly ref: { readonly type: 'auction'; readonly id: string };
    readonly collapseKey: string;
    readonly hookSource: 'auction_host';
  }): void | Promise<unknown>;
}

export interface BidRateLimitPort {
  consume(input: {
    readonly key: string;
    readonly limit: number;
    readonly windowMs: number;
    readonly now: number;
  }): { readonly allowed: boolean } | Promise<{ readonly allowed: boolean }>;
}
