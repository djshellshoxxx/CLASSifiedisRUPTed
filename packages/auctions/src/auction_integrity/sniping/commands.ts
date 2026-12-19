// F04.S02.M02 commands, queries and event consumers (PS-038-04). Handlers stay thin: host.ts decides and signs,
// vault.ts verifies and caches; this file wires them to the kernel bus with the capabilities of PS-038-05.
import {
  appError,
  defineCommand,
  defineQuery,
  defineSubscriber,
  err,
  ok,
  type AppError,
  type ConsumerContext,
  type MetricsRegistry,
  type RepoDef,
  type Result,
  type WriteScope,
} from '@classrup/kernel';
import { EXTENSION_ALERT_THRESHOLD, EXTENSION_PUSH_CATEGORY, EXTENSION_PUSH_REF_TYPE, EXTENSION_PUSH_TEMPLATE_KEY } from './constants.ts';
import { applyExtension } from './host.ts';
import { SNIPING_PORTS, type AuctionContextPort, type ExtensionNotifyPort, type HostAlertPort } from './ports.ts';
import {
  applyExtensionInput,
  applyExtensionOutput,
  auctionClosedView,
  auctionExtendedEvent,
  deletionCompletedView,
  extensionCapReachedEvent,
  extensionMetaRepo,
  extensionQuarantineRepo,
  extensionRepo,
  listExtensionsInput,
  previewExtensionInput,
  previewExtensionOutput,
  receiveExtensionInput,
  receiveExtensionOutput,
} from './schema.ts';
import { listExtensions, previewExtension, receiveExtension } from './vault.ts';

export const CAP_EXTENSION_APPLY = 'auctions.extension.apply';
export const CAP_EXTENSION_RECEIVE = 'auctions.extension.receive';
export const CAP_EXTENSION_READ_PUBLIC = 'auctions.extension.read_public';

/** Upper bound on push recipients handled in one consumer run (implementation-specific; the spec names no limit). */
export const MAX_PUSH_RECIPIENTS = 1000;
/** Buckets of the extensions-per-auction histogram: 0..30 used extensions. */
export const EXTENSIONS_PER_AUCTION_BUCKETS: readonly number[] = Object.freeze([0, 1, 2, 3, 5, 10, 15, 20, 25, 30]);

const isRelayOrigin = (origin: string): boolean => origin.startsWith('relay:');
const isVaultOrigin = (origin: string): boolean => origin.startsWith('vault:');

/** auctions.extension.apply: relay-internal, system-only, called by the bid transaction (PS-038-05.R01). */
export const applyExtensionCommand = defineCommand({
  name: 'auctions.extension.apply',
  module: 'F04.S02.M02',
  capability: CAP_EXTENSION_APPLY,
  input: applyExtensionInput,
  output: applyExtensionOutput,
  idempotent: true,
  surface: 'relay',
  auth: 'required',
  resource: (i) => ({ type: 'auction', id: i.auctionId }),
  handler(ctx, input) {
    // PS-038-05.R01: system-only; no principal, vault or relay access token can create an extension.
    if (ctx.actor.kind === 'anonymous') return err(appError('UNAUTHENTICATED'));
    if (ctx.actor.kind !== 'system') return err(appError('FORBIDDEN'));
    return applyExtension(ctx, input);
  },
});

/** auctions.extension.receive: vault-local ingestion of a host-signed envelope (PS-038-04.R02). */
export const receiveExtensionCommand = defineCommand({
  name: 'auctions.extension.receive',
  module: 'F04.S02.M02',
  capability: CAP_EXTENSION_RECEIVE,
  input: receiveExtensionInput,
  output: receiveExtensionOutput,
  idempotent: true,
  surface: 'vault',
  auth: 'required',
  handler: (ctx, input) => receiveExtension(ctx, input),
});

/** auctions.extension.list: public read of the verified history; no personal data (PS-038-05.R02). */
export const listExtensionsQuery = defineQuery({
  name: 'auctions.extension.list',
  module: 'F04.S02.M02',
  capability: CAP_EXTENSION_READ_PUBLIC,
  input: listExtensionsInput,
  // No runtime output validation on this hot, cacheable read (p95 <= 50 ms budget): rows were validated by their schema
  // when written, and the contract test parses every response against listExtensionsOutput.
  surface: 'both',
  auth: 'public',
  handler: (ctx, input) => listExtensions(ctx, input.auctionId),
});

/** auctions.extension.preview: what a qualifying bid would do now; informational only. */
export const previewExtensionQuery = defineQuery({
  name: 'auctions.extension.preview',
  module: 'F04.S02.M02',
  capability: CAP_EXTENSION_READ_PUBLIC,
  input: previewExtensionInput,
  output: previewExtensionOutput,
  surface: 'both',
  auth: 'public',
  handler: (ctx, input) => previewExtension(ctx, input.auctionId, input.hostTime),
});

function dependency(port: string): AppError {
  return appError('DEPENDENCY_UNAVAILABLE', { params: { port } });
}

/** auctions.auction.closed: stop applying extensions (the gate lives in apply) and mark the history final (PS-038-04.R03). */
export const onAuctionClosedSubscriber = defineSubscriber({
  name: 'auctions.extension_closed',
  module: 'F04.S02.M02',
  events: [auctionClosedView],
  handler(ctx: ConsumerContext, env) {
    const { auctionId } = env.payload;
    const repo = ctx.tx.repo(extensionMetaRepo);
    const meta = repo.get(auctionId);
    if (meta?.data.final) return ok(undefined); // redelivery: already final
    const nowIso = ctx.clock.iso();
    if (meta) {
      const anchorAt = meta.data.anchorAt > nowIso ? meta.data.anchorAt : nowIso;
      const put = repo.put(auctionId, { ...meta.data, final: true, finalizedAt: nowIso, anchorAt }, { expectedRevision: meta.revision });
      if (!put.ok) return err(put.error);
    }
    // Histogram at close is a host metric; vaults keep local counters only (OBS-7).
    if (isRelayOrigin(env.provenance.origin)) {
      (ctx.ports[SNIPING_PORTS.metrics] as MetricsRegistry | undefined)
        ?.histogram({
          name: 'classrup_auctions_extensions_per_auction',
          help: 'Extensions used by an auction at close.',
          buckets: EXTENSIONS_PER_AUCTION_BUCKETS,
        })
        .observe({}, meta?.data.extensionCount ?? 0);
    }
    return ok(undefined);
  },
});

/** Removes every row of one repository of this tenant, page by page (bounded: each page removes at least one row). */
function wipeRepo<T, K extends string>(tx: WriteScope, def: RepoDef<T, K>): Result<void, AppError> {
  const repo = tx.repo(def);
  for (;;) {
    const page = repo.query({ limit: 200 });
    if (!page.ok) return err(page.error);
    if (page.value.items.length === 0) return ok(undefined);
    for (const row of page.value.items) {
      const rm = repo.remove(row.id, { expectedRevision: row.revision });
      if (!rm.ok) return err(rm.error);
    }
  }
}

function wipeAll(tx: WriteScope): Result<void, AppError> {
  for (const wipe of [wipeRepo(tx, extensionRepo), wipeRepo(tx, extensionQuarantineRepo), wipeRepo(tx, extensionMetaRepo)]) {
    if (!wipe.ok) return wipe;
  }
  return ok(undefined);
}

/**
 * privacy.deletion.completed: delete the cached histories of a vault. Extensions carry no DIDs, so nothing is
 * pseudonymized; the host's copy is public evidence and follows host retention, so relay-origin events are ignored.
 */
export const onDeletionCompletedSubscriber = defineSubscriber({
  name: 'auctions.extension_deletion_completed',
  module: 'F04.S02.M02',
  events: [deletionCompletedView],
  handler(ctx: ConsumerContext, env) {
    if (!isVaultOrigin(env.provenance.origin)) return ok(undefined);
    return wipeAll(ctx.tx);
  },
});

/**
 * Post-commit host observability for auctions.auction.extended (relay origin only): the extensions counter, the
 * auction.extended info log (no bidder data) and the operator alert from the 25th extension on. Running after commit means
 * a rolled-back bid transaction leaves no count, log line or alert behind.
 */
export const onExtensionObservedSubscriber = defineSubscriber({
  name: 'auctions.extension_observed',
  module: 'F04.S02.M02',
  events: [auctionExtendedEvent],
  handler(ctx: ConsumerContext, env) {
    if (!isRelayOrigin(env.provenance.origin)) return ok(undefined);
    const { auctionId, seq, extensionsLeft } = env.payload;
    (ctx.ports[SNIPING_PORTS.metrics] as MetricsRegistry | undefined)
      ?.counter({ name: 'classrup_auctions_extensions_total', help: 'Host-signed soft-close extensions applied.' })
      .inc();
    ctx.log.info('auction.extended', { auctionId, seq, correlationId: env.correlationId });
    if (seq >= EXTENSION_ALERT_THRESHOLD) {
      ctx.log.warn('auction.extension.high_count', { auctionId, seq, correlationId: env.correlationId });
      (ctx.ports[SNIPING_PORTS.alerts] as HostAlertPort | undefined)?.raise({ kind: 'auctions.extension.high_count', auctionId, seq, extensionsLeft });
    }
    return ok(undefined);
  },
});

/**
 * Post-commit counter of qualifying bids that were refused an extension at the cap (relay origin only). The event is
 * emitted by apply inside the bid transaction, so a rolled back bid never counts.
 */
export const onExtensionCapReachedSubscriber = defineSubscriber({
  name: 'auctions.extension_cap_observed',
  module: 'F04.S02.M02',
  events: [extensionCapReachedEvent],
  handler(ctx: ConsumerContext, env) {
    if (!isRelayOrigin(env.provenance.origin)) return ok(undefined);
    (ctx.ports[SNIPING_PORTS.metrics] as MetricsRegistry | undefined)
      ?.counter({ name: 'classrup_auctions_extension_cap_reached_total', help: 'Qualifying bids refused an extension because the cap was reached.' })
      .inc();
    return ok(undefined);
  },
});

/**
 * auctions.auction.extended on the host: content-free push to the seller and to bidders with pushOptIn, collapsed per
 * auction (N17). The notification names a template key and the auction reference only. A failing hook returns an
 * error so the outbox retries; it can never affect the already committed bid.
 */
export const onExtensionPushSubscriber = defineSubscriber({
  name: 'auctions.extension_push',
  module: 'F04.S02.M02',
  events: [auctionExtendedEvent],
  async handler(ctx: ConsumerContext, env) {
    if (!isRelayOrigin(env.provenance.origin)) return ok(undefined);
    const notify = ctx.ports[SNIPING_PORTS.notify] as ExtensionNotifyPort | undefined;
    const auctions = ctx.ports[SNIPING_PORTS.auctions] as AuctionContextPort | undefined;
    if (!notify || !auctions?.pushRecipients) return ok(undefined); // push is optional; nothing to send without the hook
    const { auctionId } = env.payload;
    const recipients = [...new Set(auctions.pushRecipients(ctx.tx, auctionId))].slice(0, MAX_PUSH_RECIPIENTS);
    for (const userDid of recipients) {
      try {
        await notify.dispatch({
          userDid,
          channel: 'push',
          category: EXTENSION_PUSH_CATEGORY,
          templateKey: EXTENSION_PUSH_TEMPLATE_KEY,
          ref: { type: EXTENSION_PUSH_REF_TYPE, id: auctionId },
          collapseKey: auctionId,
          hookSource: 'auction_host',
        });
      } catch {
        return err(dependency('notify'));
      }
    }
    return ok(undefined);
  },
});

const commands = [applyExtensionCommand, receiveExtensionCommand] as const;
const queries = [listExtensionsQuery, previewExtensionQuery] as const;
const subscribers = [onAuctionClosedSubscriber, onDeletionCompletedSubscriber, onExtensionObservedSubscriber, onExtensionCapReachedSubscriber, onExtensionPushSubscriber] as const;

export const snipingCommands = commands;
export const snipingQueries = queries;
export const snipingSubscribers = subscribers;
export const snipingDefinitions = [...snipingCommands, ...snipingQueries, ...snipingSubscribers] as const;
