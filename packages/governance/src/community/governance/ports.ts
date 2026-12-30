// Port interfaces for F18.S02.M01 Community governance (PS-147).
import type { CommandContext, SignedEnvelope } from '@classrup/kernel';
import type { CommunityRelayReceipt, PendingStatementReason, TargetType, TrustScope } from './model.ts';

export interface VerifiedGovernanceStatement {
  readonly type: string;
  /** Principal did:key that signed the statement. */
  readonly author: string;
  readonly cid: string;
  readonly payload: unknown;
  readonly signerKey?: string;
}

export type KeyStatus = 'active' | 'revoked' | 'unknown';

export interface PendingApplyOutcome {
  readonly applied: boolean;
  readonly pendingReason?: PendingStatementReason;
  readonly details?: Readonly<Record<string, unknown>>;
}

export type PendingApplyHandler = (
  ctx: CommandContext,
  input: {
    readonly envelope: { readonly cid: string; readonly type: string; readonly [k: string]: unknown };
    readonly receipt?: CommunityRelayReceipt;
    readonly ownerConfirmed: boolean;
  },
) => PendingApplyOutcome | Promise<PendingApplyOutcome>;

export type PendingDiffSummarizer = (
  envelope: { readonly cid: string; readonly type: string; readonly [k: string]: unknown },
) => Readonly<Record<string, unknown>> | undefined;

export interface RelayReceiptCheckResult {
  readonly valid: boolean;
}

export interface CommunityGovernanceOptions {
  /** Principal did:key of this local vault (publisher, decider, co-signer, or member). */
  readonly localPrincipalId: () => string | undefined;
  /** Optional publisher did:key if distinct from localPrincipalId (defaults to localPrincipalId). */
  readonly localPublisherId?: () => string | undefined;
  /** Relay operator did:key when running on a relay (CAP-9). */
  readonly relayOperatorId?: () => string | undefined;
  /** Canonical relay identifier used in relay receipts. */
  readonly relayId?: () => string;
  /** Signs a statement with the vault principal key (Ed25519 over JCS). */
  readonly signStatement: (type: string, payload: unknown, version: number, previousCid: string | null) => Promise<SignedEnvelope>;
  /** Verifies signature and envelope integrity; throws when invalid. */
  readonly verifyStatement: (envelope: unknown) => Promise<VerifiedGovernanceStatement>;
  /** Optional relay receipt signer on relay commands. */
  readonly signRelayReceipt?: (cid: string, receivedAt: string) => Promise<CommunityRelayReceipt>;
  /** Optional relay receipt verifier (F15.S02.M01 ReceiptPort). */
  readonly verifyRelayReceipt?: (receipt: CommunityRelayReceipt, cid: string) => boolean | Promise<boolean>;
  /** Optional F07.S02.M01 key status check. */
  readonly keyStatus?: (principalDid: string, signerKey?: string) => KeyStatus | Promise<KeyStatus>;
  /** Optional F07.S02.M02 blocked author filter (returns true if author is blocked by the local owner). */
  readonly isAuthorBlocked?: (authorDid: string) => boolean | Promise<boolean>;
  /** Optional relay policy: is author key registered on this relay? */
  readonly isRegisteredRelayKey?: (authorDid: string) => boolean | Promise<boolean>;
  /** Optional relay policy: key registration timestamp (ms) for V15 7-day new-key cap. */
  readonly relayKeyRegisteredAt?: (authorDid: string) => number | undefined | Promise<number | undefined>;
  /** Optional relay policy: caller network prefix (/24 IPv4 or /48 IPv6) for V15 per-prefix rate limits. */
  readonly callerNetworkPrefix?: (ctx: CommandContext) => string | undefined;
  /** Optional relay policy: is actor a moderator of this relay? */
  readonly isRelayModerator?: (actorId: string) => boolean | Promise<boolean>;
  /** PendingApplyPort handlers registered by F18.S01.M01, F18.S01.M02, F18.S01.M03, F18.S02.M02. */
  readonly pendingApplyHandlers?: Readonly<Record<string, PendingApplyHandler>>;
  /** Optional diff summary generators by statement type for pending_statement.list. */
  readonly pendingDiffSummarizers?: Readonly<Record<string, PendingDiffSummarizer>>;
  /** Optional release-pinned bundled publisher DID (automatically trusted with addedVia: bundled). */
  readonly bundledPublisherId?: () => string | undefined;
}

export type VerifyProposalReason =
  | 'not_approved'
  | 'expired'
  | 'target_mismatch'
  | 'untrusted_publisher'
  | 'conflicted'
  | 'publisher_mismatch'
  | 'content_mismatch'
  | 'period_not_elapsed'
  | 'decider_unauthorized'
  | 'already_used'
  | 'decision_unavailable';

export interface VerifyProposalInput {
  readonly proposalId: string;
  readonly publisherId: string;
  readonly targetType: TargetType;
  readonly targetRefs: readonly string[];
  readonly changeDigest: string;
  readonly asOf: string;
  readonly asOfSource: 'relay_receipt' | 'publisher_claim';
  readonly priorDecisionCids?: readonly string[];
}

export interface VerifyProposalOutput {
  readonly valid: boolean;
  readonly reason?: VerifyProposalReason;
  readonly decisionCid?: string;
  readonly validUntil?: string;
  readonly asOfIsClaim: boolean;
}

export interface TrustCheckOutput {
  readonly trusted: boolean;
  readonly paused: boolean;
  readonly pinned: boolean;
  readonly fingerprint: string;
}

export interface TrustPort {
  check(publisherDid: string, scope: TrustScope): Promise<TrustCheckOutput>;
}
