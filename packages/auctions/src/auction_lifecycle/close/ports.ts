// F04.S01.M03 Auction close: injected ports for signing, noncustodial Deal handoff, payment claims, blocks and push (PS-034).
import type { AppError, Result, WriteScope } from '@classrup/kernel';
import type { ProtocolEnvelope, ProtocolEnvelopeDraft } from '@classrup/federation';

export const CLOSE_PORTS = {
  hostSigner: 'auctions.close.host_signer',
  vaultSigner: 'auctions.close.vault_signer',
  dealOpener: 'auctions.close.deal_opener',
  dealPaymentState: 'auctions.close.deal_payment_state',
  blockCheck: 'auctions.close.block_check',
  notify: 'auctions.close.notify',
  readoptTransport: 'auctions.close.readopt_transport',
  metrics: 'auctions.close.metrics',
} as const;

export interface CloseEnvelopeSignerPort {
  readonly keyId: string;
  signEnvelope(draft: ProtocolEnvelopeDraft): Result<ProtocolEnvelope, AppError>;
}

export interface DealOpenerPort {
  openDeal(
    tx: WriteScope,
    input: {
      readonly contextRef: { readonly type: 'auction_result'; readonly id: string };
      readonly contextCid: string;
      readonly sellerId: string;
      readonly buyerId: string;
      readonly price: { readonly amount: string; readonly currency: string };
    },
  ): Result<{ readonly dealId: string }, AppError>;
}

export interface DealPaymentStatePort {
  /** True when any PaymentClaim on the deal is in `acknowledged` or `final` status. */
  hasAcknowledgedOrFinalClaim(dealId: string): boolean;
  /** True when any PaymentClaim on the deal is in `claimed`, `acknowledged`, or `final` status. */
  hasAnyActiveClaim(dealId: string): boolean;
}

export interface CloseBlockCheckPort {
  isBlockedEither(a: string, b: string): boolean;
}

export interface CloseNotifyPort {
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

export interface ReadoptTransportPort {
  sendReadopt(
    hostRelayId: string,
    input: { readonly resultEnvelope: ProtocolEnvelope; readonly disclosureEnvelope?: ProtocolEnvelope },
  ): void | Promise<unknown>;
}
