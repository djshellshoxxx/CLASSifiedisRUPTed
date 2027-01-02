// F04.S01.M01 Auction setup and reserve: injected ports and sniping bridge (PS-035).
import type { AppError, ReadScope, Result, WriteScope } from '@classrup/kernel';
import type { ProtocolEnvelope, ProtocolEnvelopeDraft } from '@classrup/federation';
import type {
  AdjustEndRequest,
  AdjustEndResult,
  AuctionContextPort,
  AuctionEndAdjusterPort,
  AuctionExtensionContext,
} from '../../auction_integrity/sniping/index.ts';
import { auctionRepo, type SealedReservePayload } from './schema.ts';

export const RESERVE_PORTS = {
  hostDirectory: 'auctions.reserve.host_directory',
  listingCheck: 'auctions.reserve.listing_check',
  sellerSigner: 'auctions.reserve.seller_signer',
  hostSigner: 'auctions.reserve.host_signer',
  reserveCipher: 'auctions.reserve.reserve_cipher',
  consent: 'auctions.reserve.consent',
  sellerLimits: 'auctions.reserve.seller_limits',
  hostPolicy: 'auctions.reserve.host_policy',
  currencyDecimals: 'auctions.reserve.currency_decimals',
  relayKeyHistory: 'auctions.reserve.relay_key_history',
  notify: 'auctions.reserve.notify',
  metrics: 'auctions.reserve.metrics',
} as const;

export interface SelectedHostInfo {
  readonly relayId: string;
  readonly hostKeyId: string;
  readonly name: string;
  readonly policyUrl?: string;
}

export interface HostDirectoryPort {
  getSelectedHost(hostRelayId: string): SelectedHostInfo | undefined;
}

export interface ListingEligibilityInfo {
  readonly listingId: string;
  readonly ownerId: string;
  readonly kind: string;
  readonly published: boolean;
  readonly projectionCid?: string;
  readonly subtypeRef?: { readonly slug: string; readonly entity: string; readonly id: string };
}

export interface ListingCheckPort {
  get(scope: ReadScope, listingId: string): ListingEligibilityInfo | undefined;
}

export interface EnvelopeSignerPort {
  readonly keyId: string;
  signEnvelope(draft: ProtocolEnvelopeDraft): Result<ProtocolEnvelope, AppError>;
}

export interface ReserveCipherPort {
  encryptToHost(hostKeyId: string, payload: SealedReservePayload): Result<unknown, AppError>;
  decryptForHost(hostKeyId: string, sealed: unknown): Result<SealedReservePayload, AppError>;
}

export interface ReserveConsentPort {
  check(purpose: 'federation_publish' | 'notify_push', hostRelayId: string): boolean;
}

export interface SellerLimitPort {
  checkAuctionLimit(sellerId: string, hostRelayId: string): Result<{ readonly allowed: boolean; readonly resetsAt?: string }, AppError>;
}

export interface HostHostingPolicyPort {
  acceptsSeller(sellerId: string, auctionId: string): { readonly accepted: boolean; readonly detail?: string };
}

export interface CurrencyDecimalsPort {
  decimalsFor(scope: ReadScope, currency: string): number | undefined;
}

export interface RelayKeyHistoryPort {
  isNonRevokedRelayKey(hostRelayId: string, keyId: string, atIso: string): boolean;
}

export interface ReserveNotifyPort {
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

/**
 * Bridges F04.S01.M01 `auctionRepo` into F04.S02.M02 `AuctionContextPort` so `sniping.applyExtension`
 * reads authoritative auction state inside the same transaction without circular imports.
 */
export function createSnipingAuctionContextPort(opts: {
  readonly lastLedgerAt?: (scope: ReadScope, auctionId: string) => string | undefined;
  readonly pushRecipients?: (scope: ReadScope, auctionId: string) => readonly string[];
} = {}): AuctionContextPort {
  return {
    get(scope: ReadScope, auctionId: string): AuctionExtensionContext | undefined {
      const row = scope.repo(auctionRepo).get(auctionId);
      const termsCid = row?.data.termsCid;
      if (!row || !termsCid) return undefined;
      const d = row.data;
      const lastLedgerAt = opts.lastLedgerAt?.(scope, auctionId);
      return {
        auctionId: d.id,
        status: d.status,
        hostKeyId: d.hostKeyId,
        termsCid,
        softCloseRulesVersion: d.softCloseRulesVersion,
        scheduledEndsAt: d.scheduledEndsAt,
        currentEndsAt: d.currentEndsAt,
        extensionCount: d.extensionCount,
        ...(lastLedgerAt !== undefined ? { lastLedgerAt } : {}),
      };
    },
    ...(opts.pushRecipients ? { pushRecipients: opts.pushRecipients } : {}),
  };
}

export type AdjustEndHandler = (tx: WriteScope, req: AdjustEndRequest) => Result<AdjustEndResult, AppError>;

export function createSnipingEndAdjusterPort(adjust: AdjustEndHandler): AuctionEndAdjusterPort {
  return {
    adjustEnd(tx: WriteScope, request: AdjustEndRequest): Result<AdjustEndResult, AppError> {
      return adjust(tx, request);
    },
  };
}
