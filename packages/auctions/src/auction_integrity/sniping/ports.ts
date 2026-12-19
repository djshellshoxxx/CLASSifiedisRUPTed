// F04.S02.M02 injected ports. Everything the soft-close module needs from unimplemented siblings (F04.S01.M01 auction
// state, F11.S01.M01 registry, F13 notification hook, F10 privacy ports) arrives through these pure interfaces, so the
// core stays portable and the dependency graph stays acyclic.
import type { AppError, ReadScope, Result, WriteScope } from '@classrup/kernel';
import type { ProtocolEnvelope, ProtocolEnvelopeDraft } from '@classrup/federation';
import type { ExtensionClassificationMap } from './schema.ts';

export const SNIPING_PORTS = {
  /** AuctionContextPort: read model of F04.S01.M01 (host auction row, or the vault's verified terms). */
  auctions: 'auctions.extension.auctions',
  /** AuctionEndAdjusterPort: relay-only adjust_end of F04.S01.M01 inside the bid transaction. */
  endAdjuster: 'auctions.extension.end_adjuster',
  /** HostSignerPort: the relay signing service holding the host key named in the auction terms. */
  hostSigner: 'auctions.extension.host_signer',
  /** MetricsRegistry (relay exports metrics per OBS-1..6; vaults keep local counters only, OBS-7). */
  metrics: 'auctions.extension.metrics',
  /** HostAlertPort: operator alert when an auction uses many extensions. */
  alerts: 'auctions.extension.alerts',
  /** ExtensionNotifyPort: content-free push hook of F13 (N17). Absent on vaults. */
  notify: 'auctions.extension.notify',
} as const;

/** What this module needs to know about one auction; supplied by F04.S01.M01 on the host, by verified terms in a vault. */
export interface AuctionExtensionContext {
  readonly auctionId: string;
  /** F04.S01.M01 status; only `open` allows an extension on the host (V05). */
  readonly status: string;
  /** hostKeyId named in the terms (did:key of the host); every host statement of this auction verifies against it. */
  readonly hostKeyId: string;
  readonly termsCid: string;
  /** softCloseRulesVersion signed in the terms and echoed in host_acceptance. */
  readonly softCloseRulesVersion: string;
  readonly scheduledEndsAt: string;
  /** Host only: F04.S01.M01 projection, cross-checked against the stored extension chain. */
  readonly currentEndsAt?: string;
  readonly extensionCount?: number;
  /** Host only: host time of the newest bid ledger entry; hostTime never falls below it (PS-038-02.R01). */
  readonly lastLedgerAt?: string;
}

export interface AuctionContextPort {
  get(scope: ReadScope, auctionId: string): AuctionExtensionContext | undefined;
  /** Host only: seller and bidders that set pushOptIn (DIDs). Extensions themselves carry none. */
  pushRecipients?(scope: ReadScope, auctionId: string): readonly string[];
}

export interface AdjustEndRequest {
  readonly auctionId: string;
  readonly newEndsAt: string;
  /** Compare-and-set guard (PS-038-02.R02, V04). */
  readonly expectedExtensionCount: number;
  /** Per-auction lease fencing token held by the bid transaction (IDM-8). */
  readonly fenceToken: number;
}

export interface AdjustEndResult {
  readonly auctionId: string;
  readonly currentEndsAt: string;
  readonly extensionCount: number;
  /** Revision of the auction aggregate after the adjustment; events of this module carry it when supplied. */
  readonly revision?: number;
}

/** Mirrors auctions.auction.adjust_end of F04.S01.M01; runs inside the same unit of work as the bid (PS-038-06.R02). */
export interface AuctionEndAdjusterPort {
  adjustEnd(tx: WriteScope, request: AdjustEndRequest): Result<AdjustEndResult, AppError>;
}

/** Structurally compatible with createRelaySigningService() of @classrup/federation. */
export interface HostSignerPort {
  readonly keyId: string;
  signEnvelope(draft: ProtocolEnvelopeDraft): Result<ProtocolEnvelope, AppError>;
}

export interface HostAlertPort {
  raise(alert: { readonly kind: 'auctions.extension.high_count'; readonly auctionId: string; readonly seq: number; readonly extensionsLeft: number }): void;
}

/** In-process hook mode of notify.notification.dispatch (13_Notifications quiet module): content-free, collapsed per auction. */
export interface ExtensionPushInput {
  readonly userDid: string;
  readonly channel: 'push';
  readonly category: string;
  /** notify.tpl.<category>.<name> (F13 template registry shape). */
  readonly templateKey: string;
  /** F13 reference: { type: 'auction', id } (never a bare string). */
  readonly ref: { readonly type: 'auction'; readonly id: string };
  readonly collapseKey: string;
  readonly hookSource: 'auction_host';
}

/**
 * Runs inside the consumer's storage transaction, so it must only enqueue the notification in process (hook mode of
 * notify.notification.dispatch) and never perform network I/O; delivery happens later in the notification module.
 */
export interface ExtensionNotifyPort {
  dispatch(input: ExtensionPushInput): void | Promise<unknown>;
}

// ------------------------------------------------------------------ pure F10 privacy port interfaces (N6)
// Structurally match F10.S01.M02 RetentionPurgePort, F10.S01.M03 ExportSectionPort and F10.S01.M04 DeletionPort; F10 is
// not implemented yet and this package is a higher layer, so the shapes are declared here instead of imported.

export interface ExportSectionInfo {
  readonly name: string;
  readonly moduleId: string;
  readonly schemas: readonly string[];
  readonly media: boolean;
  readonly classifications: Readonly<Record<string, ExtensionClassificationMap>>;
}

export interface ExportSectionSnapshot {
  readonly tenantId: string;
  readonly exportedAt?: string;
}

export interface ExportSectionContext {
  readonly includeMedia: boolean;
  readonly mediaFrom?: string;
  readonly mediaTo?: string;
  readonly ownerDid: string;
}

export interface ExportLine {
  readonly schema: string;
  readonly record: unknown;
}

export interface ImportSectionContext {
  readonly dryRun: boolean;
  readonly ownerDid: string;
  readonly tenantId: string;
}

export interface ImportConflict {
  readonly key: string;
  readonly id: string;
  readonly reason: string;
}

export interface ImportSkipped {
  readonly key?: string;
  readonly reason: string;
}

export interface ImportResult {
  readonly imported: number;
  readonly skippedIdentical: number;
  readonly conflicts: readonly ImportConflict[];
  readonly skippedInvalid: readonly ImportSkipped[];
}

export interface ExportSectionPort {
  section(): ExportSectionInfo;
  count(snapshot: ExportSectionSnapshot): number | Promise<number>;
  lines(snapshot: ExportSectionSnapshot, ctx: ExportSectionContext): AsyncIterable<ExportLine>;
  importLines(lines: AsyncIterable<{ readonly schema: string; readonly record: unknown }>, ctx: ImportSectionContext): Promise<ImportResult>;
}

export interface DeletionPlanContext {
  readonly requestId: string;
  readonly did: string;
  readonly keepEvidence: boolean;
}

export interface DeletionBlocker {
  readonly kind: string;
  readonly ref: string;
  readonly counterparties: readonly string[];
}

export interface DeletionPlan {
  readonly moduleId: string;
  readonly willDelete: readonly string[];
  readonly willPseudonymize: readonly string[];
  readonly blockers: readonly DeletionBlocker[];
  readonly steps: readonly string[];
}

export interface DeletionExecuteContext {
  readonly requestId: string;
  readonly tenantId: string;
  readonly step: string;
}

export interface DeletionExecuteResult {
  readonly done: boolean;
  readonly counts: Readonly<Record<string, number>>;
}

export interface DeletionPseudonymizeContext {
  readonly requestId: string;
  readonly tenantId: string;
  readonly pseudonym: string;
}

export interface DeletionPseudonymizeResult {
  readonly count: number;
}

export interface DeletionPort {
  plan(ctx: DeletionPlanContext): DeletionPlan | Promise<DeletionPlan>;
  execute(ctx: DeletionExecuteContext): DeletionExecuteResult | Promise<DeletionExecuteResult>;
  pseudonymize(ctx: DeletionPseudonymizeContext): DeletionPseudonymizeResult | Promise<DeletionPseudonymizeResult>;
}

export interface RetentionKindSpec {
  readonly kind: string;
  readonly class: 'RET-EPHEMERAL' | 'RET-SHORT' | 'RET-STANDARD' | 'RET-EVIDENCE' | 'RET-AUDIT' | 'RET-SIGNAL';
  readonly anchorField: string;
  readonly createdField?: string;
}

export interface RetentionPurgeQuery {
  readonly kind: string;
  readonly olderThan: string;
  readonly cursor?: string;
  readonly limit?: number;
}

export interface RetentionPurgeResult {
  readonly purged: number;
  readonly rolledUp: number;
  readonly skippedHeld: number;
  readonly nextCursor?: string;
}

export interface RetentionPurgeSubjectQuery {
  readonly subject: { readonly kind: 'author' | 'record' | 'mailbox'; readonly ref: string };
  readonly cursor?: string;
  readonly limit?: number;
}

export interface RetentionPurgeSubjectResult {
  readonly purged: number;
  readonly sealed: number;
  readonly nextCursor?: string;
}

export interface RetentionPurgePort {
  kinds(): readonly RetentionKindSpec[];
  purge(q: RetentionPurgeQuery): RetentionPurgeResult | Promise<RetentionPurgeResult>;
  purgeSubject(q: RetentionPurgeSubjectQuery): RetentionPurgeSubjectResult | Promise<RetentionPurgeSubjectResult>;
}
