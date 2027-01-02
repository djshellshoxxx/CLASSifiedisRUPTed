// F04.S02.M03 Auction fraud review: injected ports for evidence snapshots, F12 enforcement, signing and push (PS-037).
import type { AppError, Result, WriteScope } from '@classrup/kernel';
import type { ProtocolEnvelope, ProtocolEnvelopeDraft } from '@classrup/federation';
import type { VoidReason } from './constants.ts';

export const FRAUD_PORTS = {
  hostSigner: 'auctions.fraud.host_signer',
  evidenceSnapshots: 'auctions.fraud.evidence_snapshots',
  hostPolicyEnforcement: 'auctions.fraud.host_policy_enforcement',
  notify: 'auctions.fraud.notify',
  alerts: 'auctions.fraud.alerts',
  metrics: 'auctions.fraud.metrics',
} as const;

export interface FraudEnvelopeSignerPort {
  readonly keyId: string;
  signEnvelope(draft: ProtocolEnvelopeDraft): Result<ProtocolEnvelope, AppError>;
}

/** In-process port to F12.S01.M02 evidence snapshot capture for listings and bids. */
export interface EvidenceSnapshotPort {
  captureListingAndBids(
    tx: WriteScope,
    input: { readonly auctionId: string; readonly listingId?: string; readonly bidIds: readonly string[] },
  ): Result<{ readonly snapshotIds: readonly string[] }, AppError>;
}

/** In-process port to F12.S02.M01 `moderation.action.record_host_policy`. */
export interface HostPolicyEnforcementPort {
  recordHostPolicy(
    tx: WriteScope,
    input: {
      readonly source: 'auction_review';
      readonly hostRef: string;
      readonly kind: 'remove_from_index';
      readonly targetRef: string;
      readonly subject: string;
      readonly proposerKey: string;
      readonly deciderKey: string;
      readonly reason: VoidReason;
      readonly ruleRefs: readonly string[];
      readonly factsSummary: string;
    },
  ): Result<{ readonly actionId: string; readonly caseId: string }, AppError>;
}

export interface FraudNotifyPort {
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

export interface FraudAlertPort {
  raise(alert: {
    readonly kind: 'auctions.fraud.moderator_high_void_proposals' | 'auctions.fraud.high_priority_unassigned';
    readonly actorId?: string;
    readonly reviewId?: string;
    readonly count?: number;
  }): void;
}
