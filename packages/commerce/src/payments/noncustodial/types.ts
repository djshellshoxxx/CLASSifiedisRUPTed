import type { AppError, CommandContext, MetricsRegistry, ReadScope, Result, WriteScope } from '@classrup/kernel';
import type {
  CancelMode,
  CancelReason,
  ClaimMethodRef,
  Deal,
  DealContextRef,
  DealObligation,
  DealParty,
  DealRecipient,
  PaymentClaim,
  PaymentMethod,
  PeerSyncState,
  StoredStatementEnvelope,
  UnilateralCancelReason,
} from './schema.ts';

export interface PublishStatementRequest {
  readonly type: string;
  readonly body: unknown;
  readonly audience: 'participants';
  readonly recipients: readonly DealRecipient[];
  readonly stream: string;
  readonly maxCiphertextBytes: 12288;
}

export interface PublishStatementResult {
  readonly cid: string;
  readonly seq: number;
  readonly prev: string | null;
  readonly ciphertextBytes: number;
  readonly envelope: StoredStatementEnvelope;
}

export interface StatementPublisherPort {
  publish(tx: WriteScope, req: PublishStatementRequest): Result<PublishStatementResult, AppError>;
}

export interface ContextTermsPort {
  registeredTypes?(): readonly string[];
  openerRole?(contextType: string): string;
  ownerRole?(contextType: string): string;
  /** `tx` is the caller's transaction, so a module that stores its contexts can resolve them. */
  resolveContext(
    contextRef: DealContextRef,
    contextCid: string,
    tx?: ReadScope,
  ): Result<{ readonly openerDid: string; readonly ownerDid: string }, AppError>;
  verify(
    contextRef: DealContextRef,
    contextCid: string,
    parties: readonly DealParty[],
    obligations: readonly DealObligation[],
    tx?: ReadScope,
  ): Result<void, AppError>;
  blockExempt?(contextRef: DealContextRef, contextCid: string, blockedDid: string): boolean;
}

export interface MethodCheckInput {
  readonly dealId: string;
  readonly obligationId: string;
  readonly method: PaymentMethod;
  readonly amount: { readonly amount: string; readonly currency: string };
  readonly txRef?: string;
  readonly note?: string;
  readonly cryptoRequestId?: string;
  readonly txidAttested?: boolean;
  /** The claim command's own transaction and clock, so a rule can read this vault's records. */
  readonly tx?: ReadScope;
  readonly nowMs?: number;
}

export type MethodCheckDecision =
  | { readonly status: 'pass'; readonly methodRef?: ClaimMethodRef }
  | { readonly status: 'hold'; readonly reason: 'txid_lookup_pending'; readonly methodRef?: ClaimMethodRef }
  | { readonly status: 'fail'; readonly code: string };

export interface MethodRulePort {
  check(input: MethodCheckInput): Result<MethodCheckDecision, AppError>;
}

export interface StatementHandlerPort {
  readonly types: readonly string[];
  signerRole(type: string): 'payer' | 'payee' | 'party' | 'owner' | 'opener' | 'mediator_or_party';
  apply(
    tx: WriteScope,
    envelope: StoredStatementEnvelope,
    deal: Deal,
  ): Result<{ readonly outcome: 'applied' | 'duplicate' | 'quarantined'; readonly reason?: string }, AppError>;
}

export interface NoncustodialKeyStatusPort {
  isActive(did: string, keyId?: string, atMs?: number): boolean;
}

export interface NoncustodialBlockPort {
  isBlockedEither(a: string, b: string): boolean;
}

export interface NoncustodialPseudonymPort {
  displayName(did: string): string;
}

export interface TenantPromotionConfig {
  readonly promotion: {
    readonly operatorDid: string;
    readonly operatorMailbox?: string;
  };
  readonly operatorKeys: readonly string[];
}

export interface NoncustodialTenantConfigPort {
  get(relayHost?: string): TenantPromotionConfig | undefined;
}

export interface NoncustodialReferenceTrackerPort {
  isLegalHold?(dealId: string): boolean;
}

export interface DealPort {
  open(
    ctx: CommandContext,
    input: {
      readonly contextRef: DealContextRef;
      readonly contextCid: string;
      readonly parties: readonly DealParty[];
      readonly obligations: readonly DealObligation[];
      readonly recipients: readonly DealRecipient[];
      readonly expiresInDays?: number;
    },
  ): Promise<Result<{ readonly dealId: string; readonly revision: number; readonly dealCid: string; readonly peerSync: Record<string, PeerSyncState> }, AppError>>
    | Result<{ readonly dealId: string; readonly revision: number; readonly dealCid: string; readonly peerSync: Record<string, PeerSyncState> }, AppError>;
  cancel(
    ctx: CommandContext,
    dealId: string,
    reason: UnilateralCancelReason,
  ): Result<{ readonly dealId: string; readonly revision: number; readonly status: string; readonly mode: CancelMode; readonly cancelSigners: readonly string[] }, AppError>;
  unfreeze(
    ctx: CommandContext,
    dealId: string,
  ): Result<{ readonly dealId: string; readonly unfrozen: boolean; readonly dealStatus: string }, AppError>;
}

export interface NoncustodialOptions {
  localPrincipal(): string;
  readonly vaultId: string;
  readonly statementPublisher: StatementPublisherPort;
  readonly contextTerms: ContextTermsPort;
  readonly methodRule?: MethodRulePort;
  readonly keyStatus?: NoncustodialKeyStatusPort;
  readonly blockPort?: NoncustodialBlockPort;
  readonly pseudonymPort?: NoncustodialPseudonymPort;
  readonly tenantConfig?: NoncustodialTenantConfigPort;
  readonly referenceTracker?: NoncustodialReferenceTrackerPort;
  readonly statementHandlers?: readonly StatementHandlerPort[];
  readonly metrics?: MetricsRegistry;
  readonly relayHost?: string;
}

export interface StatementIngestResult {
  readonly outcome: 'applied' | 'dispatched' | 'buffered' | 'quarantined' | 'duplicate' | 'dropped';
  readonly handler?: string;
  readonly reason?: string;
  readonly notificationsSuppressed?: boolean;
}

export interface QuarantineState {
  readonly entries: Array<{
    readonly cid: string;
    readonly bytes: number;
    readonly reason: string;
    readonly author: string;
    readonly storedAt: number;
    readonly envelope: StoredStatementEnvelope;
  }>;
  totalBytes: number;
  readonly buffered: Array<{
    readonly cid: string;
    readonly dealId: string;
    readonly reason: 'deal_unknown' | 'parent_unknown' | 'context_unavailable';
    readonly receivedAt: number;
    readonly envelope: StoredStatementEnvelope;
  }>;
  readonly seenCids: Set<string>;
  readonly knownPartyDids: Set<string>;
  readonly chainMap: Map<string, { readonly bySeq: Map<number, string>; readonly byPrev: Map<string, string> }>;
  readonly partyHourWindows: Map<string, number[]>;
  readonly partyDayWindows: Map<string, number[]>;
  quarantinedCount: number;
  forksCount: number;
  droppedCount: number;
  evictedCount: number;
  readonly byReason: Map<string, number>;
}
