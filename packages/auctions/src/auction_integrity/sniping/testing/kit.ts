// F04.S02.M02 shared test kit (not shipped: lives under testing/ and is only imported by tests). The bid transaction of
// F04.S01.M02 and the auction state of F04.S01.M01 are not implemented yet, so a test-only auction store, bid command and
// close worker model them on the real kernel bus, storage, outbox and federation signing.
import { expect } from 'vitest';
import {
  AppErrorException,
  appError,
  createBus,
  createLogger,
  createMetricsRegistry,
  createOutboxDispatcher,
  createRegistry,
  defineCommand,
  defineRepo,
  err,
  ok,
  parseIso,
  strictObject,
  z,
  type Actor,
  type AppError,
  type CommandOutcome,
  type EventEnvelope,
  type MetricsRegistry,
  type Result,
  type Storage,
} from '@classrup/kernel';
import {
  allowAllAuthz,
  collectingSink,
  createDeterministicIds,
  createFakeClock,
  createMemoryAudit,
  createMemoryStorage,
  createRingBufferSink,
  createStaticFlags,
} from '@classrup/kernel/testing';
import {
  createRelaySigningService,
  didFromPublicKey,
  ed25519GetPublicKey,
  signProtocolEnvelope,
  type ProtocolEnvelope,
} from '@classrup/federation';
import {
  EXTENSION_STATEMENT_TYPE,
  SNIPING_PORTS,
  SOFT_CLOSE_EXTENSION_MS,
  SOFT_CLOSE_RULES_VERSION,
  applyExtension,
  auctionClosedView,
  deletionCompletedView,
  snipingDefinitions,
  type AdjustEndRequest,
  type AuctionContextPort,
  type AuctionEndAdjusterPort,
  type AuctionExtensionContext,
  type ExtensionData,
  type ExtensionNotifyPort,
  type HostAlertPort,
  type HostSignerPort,
  type TriggerKind,
} from '../index.ts';

export const SK = new Uint8Array(32).fill(7);
export const SK2 = new Uint8Array(32).fill(9);
export const HOST = didFromPublicKey(ed25519GetPublicKey(SK));
export const HOST2 = didFromPublicKey(ed25519GetPublicKey(SK2));
export const A1 = '0192f400-0002-7000-8000-000000000001';
export const A2 = '0192f400-0002-7000-8000-000000000002';
export const TERMS = `sha256-${'A'.repeat(43)}`;
export const TERMS2 = `sha256-${'B'.repeat(43)}`;
export const END0 = '2026-11-12T10:00:00.000Z';
export const END0_MS = Date.parse(END0);
export const SELLER = 'did:key:z6MkSellerSeller0000000000000000000000000000';
export const BIDDER1 = 'did:key:z6MkBidderOne0000000000000000000000000000';
export const BIDDER2 = 'did:key:z6MkBidderTwo0000000000000000000000000000';
export const iso = (ms: number): string => new Date(ms).toISOString();

export const SYSTEM: Actor = { kind: 'system', id: 'system:bid-transaction', roles: [] };
export const USER: Actor = { kind: 'user', id: BIDDER1, roles: ['member'] };
export const ANON: Actor = { kind: 'anonymous' };

// Test-only stand-ins for F04.S01.M01 (auction state) and F04.S01.M02 (bid transaction).
export const auctionRowSchema = strictObject({
  id: z.string(),
  status: z.string(),
  hostKeyId: z.string(),
  termsCid: z.string(),
  rulesVersion: z.string(),
  scheduledEndsAt: z.string(),
  currentEndsAt: z.string(),
  extensionCount: z.int(),
  fence: z.int(),
  lastLedgerAt: z.string().optional(),
  recipients: z.array(z.string()),
});
export const auctionRepo = defineRepo({ type: 'testkit.auction', schema: auctionRowSchema });
export const ledgerRepo = defineRepo({
  type: 'testkit.ledger',
  schema: strictObject({ id: z.string(), auctionId: z.string(), seq: z.int(), at: z.string(), kind: z.string() }),
  indexes: { auction: (d) => d.auctionId },
});

export const auctionPort: AuctionContextPort = {
  get(scope, id) {
    const r = scope.repo(auctionRepo).get(id);
    if (!r) return undefined;
    const a = r.data;
    return {
      auctionId: a.id,
      status: a.status,
      hostKeyId: a.hostKeyId,
      termsCid: a.termsCid,
      softCloseRulesVersion: a.rulesVersion,
      scheduledEndsAt: a.scheduledEndsAt,
      currentEndsAt: a.currentEndsAt,
      extensionCount: a.extensionCount,
      ...(a.lastLedgerAt ? { lastLedgerAt: a.lastLedgerAt } : {}),
    };
  },
  pushRecipients: (scope, id) => scope.repo(auctionRepo).get(id)?.data.recipients ?? [],
};

export interface Controls {
  failAdjust?: AppError;
  crashAfterAdjust?: boolean;
  adjustCalls: AdjustEndRequest[];
}

export function makeAdjuster(c: Controls): AuctionEndAdjusterPort {
  return {
    adjustEnd(tx, req) {
      c.adjustCalls.push(req);
      if (c.failAdjust) return err(c.failAdjust);
      const repo = tx.repo(auctionRepo);
      const r = repo.get(req.auctionId);
      if (!r) return err(appError('NOT_FOUND'));
      // no status check here on purpose: V05 must be enforced by this module itself, not by the auction store
      if (r.data.fence !== req.fenceToken) return err(appError('CONFLICT_REVISION'));
      if (r.data.extensionCount !== req.expectedExtensionCount) return err(appError('CONFLICT_REVISION'));
      const next = { ...r.data, currentEndsAt: req.newEndsAt, extensionCount: r.data.extensionCount + 1 };
      const put = repo.put(req.auctionId, next, { expectedRevision: r.revision });
      if (!put.ok) return put;
      if (c.crashAfterAdjust) throw new Error('simulated crash after adjust_end');
      return ok({ auctionId: req.auctionId, currentEndsAt: next.currentEndsAt, extensionCount: next.extensionCount, revision: put.value.revision });
    },
  };
}

export const createAuction = defineCommand({
  name: 'testkit.auction.create',
  module: 'F04.S01.M01',
  capability: 'testkit.auction.create',
  idempotent: false,
  input: z.object({
    id: z.string(),
    status: z.string().optional(),
    hostKeyId: z.string().optional(),
    termsCid: z.string().optional(),
    rulesVersion: z.string().optional(),
    scheduledEndsAt: z.string().optional(),
    recipients: z.array(z.string()).optional(),
  }),
  handler(ctx, i) {
    const end = i.scheduledEndsAt ?? END0;
    const put = ctx.tx.repo(auctionRepo).put(i.id, {
      id: i.id,
      status: i.status ?? 'open',
      hostKeyId: i.hostKeyId ?? HOST,
      termsCid: i.termsCid ?? TERMS,
      rulesVersion: i.rulesVersion ?? SOFT_CLOSE_RULES_VERSION,
      scheduledEndsAt: end,
      currentEndsAt: end,
      extensionCount: 0,
      fence: 1,
      recipients: i.recipients ?? [],
    }, { expectedRevision: 0 });
    return put.ok ? ok({ id: i.id }) : put;
  },
});

/** Models the bid transaction: ledger entry, apply (own CAS and fence), ledger time update; failures roll everything back. */
export const placeBid = defineCommand({
  name: 'testkit.bid.place',
  module: 'F04.S01.M02',
  capability: 'testkit.bid.place',
  idempotent: false,
  input: z.object({
    auctionId: z.string(),
    kind: z.enum(['manual', 'proxy', 'auto', 'retraction']),
    visible: z.boolean().optional(),
    at: z.string().optional(),
    fence: z.number().optional(),
    rejectLow: z.boolean().optional(),
    failAfterApply: z.boolean().optional(),
    throwAfterApply: z.boolean().optional(),
  }),
  handler(ctx, i) {
    const auctions = ctx.tx.repo(auctionRepo);
    const a = auctions.get(i.auctionId);
    if (!a) return err(appError('NOT_FOUND'));
    if (i.rejectLow) return err(appError('VALIDATION_FAILED', { fields: [{ path: 'amount', code: 'BELOW_MINIMUM' }] }));
    const at = i.at ?? ctx.clock.iso();
    const ledger = ctx.tx.repo(ledgerRepo);
    const last = ledger.query({ where: { auction: i.auctionId }, orderBy: 'id', dir: 'desc', limit: 1 });
    const seq = (last.ok ? (last.value.items[0]?.data.seq ?? 0) : 0) + 1;
    const ledgerId = `${i.auctionId}:${String(seq).padStart(8, '0')}`;
    const put = ledger.put(ledgerId, { id: ledgerId, auctionId: i.auctionId, seq, at, kind: i.kind }, { expectedRevision: 0 });
    if (!put.ok) return put;
    const t0 = performance.now();
    const res = applyExtension(ctx, {
      auctionId: i.auctionId,
      triggerBidSeq: seq,
      triggerKind: i.kind,
      hasVisibleAmount: i.visible ?? true,
      hostTime: at,
      fenceToken: i.fence ?? a.data.fence,
    });
    const applyMs = performance.now() - t0;
    if (!res.ok) return res;
    const fresh = auctions.get(i.auctionId);
    if (fresh) {
      const prev = fresh.data.lastLedgerAt;
      auctions.put(i.auctionId, { ...fresh.data, lastLedgerAt: prev !== undefined && prev > at ? prev : at }, { expectedRevision: fresh.revision });
    }
    if (i.throwAfterApply) throw new Error('simulated crash after extension insert');
    if (i.failAfterApply) return err(appError('DEPENDENCY_UNAVAILABLE'));
    return ok({ seq, applyMs, ...res.value });
  },
});

/** Load-test variant of the bid command: no ledger row, the caller supplies the ledger sequence (keeps the hot loop O(1)). */
export const placeBidLean = defineCommand({
  name: 'testkit.bid.lean',
  module: 'F04.S01.M02',
  capability: 'testkit.bid.lean',
  idempotent: false,
  input: z.object({ auctionId: z.string(), seq: z.number(), at: z.string() }),
  handler(ctx, i) {
    const a = ctx.tx.repo(auctionRepo).get(i.auctionId);
    if (!a) return err(appError('NOT_FOUND'));
    const t0 = performance.now();
    const res = applyExtension(ctx, { auctionId: i.auctionId, triggerBidSeq: i.seq, triggerKind: 'manual', hasVisibleAmount: true, hostTime: i.at, fenceToken: a.data.fence });
    const applyMs = performance.now() - t0;
    return res.ok ? ok({ extended: res.value.extended, applyMs }) : res;
  },
});

/** Models the F04.S01.M03 close worker: lease, re-read of the end under the lease, close only when the end has passed. */
export const closeAuction = defineCommand({
  name: 'testkit.auction.close',
  module: 'F04.S01.M03',
  capability: 'testkit.auction.close',
  idempotent: false,
  input: z.object({ auctionId: z.string() }),
  handler(ctx, i) {
    const lease = ctx.tx.leases.acquire(`auction:${i.auctionId}`, 'close-worker', 5_000);
    if (!lease.ok) return lease;
    const repo = ctx.tx.repo(auctionRepo);
    const a = repo.get(i.auctionId);
    if (!a) return err(appError('NOT_FOUND'));
    if (ctx.clock.now() < parseIso(a.data.currentEndsAt)) {
      ctx.tx.leases.release(`auction:${i.auctionId}`, 'close-worker');
      return ok({ closed: false, endsAt: a.data.currentEndsAt });
    }
    const put = repo.put(i.auctionId, { ...a.data, status: 'closed' }, { expectedRevision: a.revision });
    if (!put.ok) return put;
    ctx.emit(auctionClosedView, { aggregate: { type: 'auction', id: i.auctionId }, revision: put.value.revision, payload: { auctionId: i.auctionId } });
    ctx.tx.leases.release(`auction:${i.auctionId}`, 'close-worker');
    return ok({ closed: true, endsAt: a.data.currentEndsAt });
  },
});

/** Emits auctions.auction.closed without flipping the status: the event can overtake the F04.S01.M01 projection. */
export const announceClosed = defineCommand({
  name: 'testkit.auction.announce_closed',
  module: 'F04.S01.M03',
  capability: 'testkit.auction.announce_closed',
  idempotent: false,
  input: z.object({ auctionId: z.string() }),
  handler(ctx, i) {
    ctx.emit(auctionClosedView, { aggregate: { type: 'auction', id: i.auctionId }, revision: 99, payload: { auctionId: i.auctionId } });
    return ok({});
  },
});

export const completeDeletion = defineCommand({
  name: 'testkit.deletion.complete',
  module: 'F10.S01.M04',
  capability: 'testkit.deletion.complete',
  idempotent: false,
  input: z.object({}),
  handler(ctx) {
    ctx.emit(deletionCompletedView, { aggregate: { type: 'deletion', id: 'req-1' }, revision: 1, payload: { requestId: 'req-1' } });
    return ok({});
  },
});

export interface EnvOptions {
  readonly origin?: string;
  readonly storage?: Storage;
  readonly signer?: HostSignerPort;
  readonly notify?: ExtensionNotifyPort;
  readonly withAlerts?: boolean;
  readonly withMetrics?: boolean;
  readonly start?: string;
  readonly seed?: number;
  /** Wraps the test adjuster (for adjusters that lie about the result). */
  readonly adjuster?: (base: AuctionEndAdjusterPort) => AuctionEndAdjusterPort;
}

export interface AlertRecord {
  readonly kind: string;
  readonly auctionId: string;
  readonly seq: number;
  readonly extensionsLeft: number;
}

export function makeEnv(o: EnvOptions = {}) {
  const origin = o.origin ?? 'relay:test';
  const clock = createFakeClock(o.start ?? '2026-11-12T09:50:00.000Z');
  const ids = createDeterministicIds({ seed: o.seed ?? 5, now: () => clock.now() });
  const storage = o.storage ?? createMemoryStorage();
  const metrics: MetricsRegistry = createMetricsRegistry();
  const sink = collectingSink();
  const logs = createRingBufferSink(50_000);
  const logger = createLogger({ sink: logs.sink, clock, level: 'debug' });
  const flags = createStaticFlags([]);
  const controls: Controls = { adjustCalls: [] };
  const alerts: AlertRecord[] = [];
  const alertPort: HostAlertPort = { raise: (a) => void alerts.push(a) };
  const signer = o.signer ?? createRelaySigningService({ privateKey: SK });
  const ports: Record<string, unknown> = {
    [SNIPING_PORTS.auctions]: auctionPort,
    [SNIPING_PORTS.endAdjuster]: o.adjuster ? o.adjuster(makeAdjuster(controls)) : makeAdjuster(controls),
    [SNIPING_PORTS.hostSigner]: signer,
    ...(o.withMetrics === false ? {} : { [SNIPING_PORTS.metrics]: metrics }),
    ...(o.withAlerts === false ? {} : { [SNIPING_PORTS.alerts]: alertPort }),
    ...(o.notify ? { [SNIPING_PORTS.notify]: o.notify } : {}),
  };
  const registry = createRegistry().add(...snipingDefinitions, createAuction, placeBid, placeBidLean, closeAuction, announceClosed, completeDeletion);
  const bus = createBus({ registry, storage, clock, ids, authz: allowAllAuthz, audit: createMemoryAudit(), flags, eventSink: sink, logger, metrics, ports, origin });
  const outbox = createOutboxDispatcher({ storage, registry, clock, ids, flags, logger, metrics, eventSink: sink, ports, origin, random: () => 0.5 });
  const tenantId = ids.next();
  const events = sink.events as EventEnvelope[];

  const call = (name: string, input: unknown, actor: Actor = SYSTEM, extra: { origin?: 'local' | 'remote' } = {}): Promise<Result<CommandOutcome, AppError>> => {
    const def = registry.command(name);
    return bus.dispatch({ actor, tenantId, ...(extra.origin ? { origin: extra.origin } : {}) }, name, input, def?.idempotent ? { idempotencyKey: ids.next() } : {});
  };
  const ask = (name: string, input: unknown, actor: Actor = ANON, extra: { origin?: 'local' | 'remote' } = {}) => bus.query({ actor, tenantId, ...(extra.origin ? { origin: extra.origin } : {}) }, name, input);

  const env = {
    origin, clock, ids, storage, metrics, logs, events, controls, alerts, signer, ports, registry, bus, outbox, tenantId, call, ask,
    async seed(extra: Record<string, unknown> = {}) {
      const r = await call('testkit.auction.create', { id: A1, ...extra });
      expect(r.ok).toBe(true);
    },
    bid(kind: TriggerKind, atMs: number | undefined, extra: Record<string, unknown> = {}, auctionId = A1) {
      return call('testkit.bid.place', { auctionId, kind, ...(atMs === undefined ? {} : { at: iso(atMs) }), ...extra });
    },
    async auction(id = A1) {
      return storage.read((tx) => tx.records.get<z.output<typeof auctionRowSchema>>(tenantId, 'testkit.auction', id)?.data);
    },
    async rows(auctionId = A1): Promise<ExtensionData[]> {
      const r = await ask('auctions.extension.list', { auctionId });
      if (!r.ok) throw new AppErrorException(r.error);
      return (r.value.value as { items: ExtensionData[] }).items;
    },
    async count(type: string): Promise<number> {
      return storage.read((tx) => tx.records.query({ tenant: tenantId, type, filters: [], orderSlot: 0, dir: 'asc', limit: 1000 }).length);
    },
    termsOf(id = A1): Promise<AuctionExtensionContext | undefined> {
      return storage.read((tx) => {
        const a = tx.records.get<z.output<typeof auctionRowSchema>>(tenantId, 'testkit.auction', id)?.data;
        return a ? { auctionId: a.id, status: a.status, hostKeyId: a.hostKeyId, termsCid: a.termsCid, softCloseRulesVersion: a.rulesVersion, scheduledEndsAt: a.scheduledEndsAt } : undefined;
      });
    },
  };
  return env;
}
export type Env = ReturnType<typeof makeEnv>;

export const errCode = (r: Result<unknown, AppError>): string => (r.ok ? 'OK' : r.error.code);
export function okValue<T = Record<string, unknown>>(r: Result<{ value: unknown }, AppError>): T {
  if (!r.ok) throw new Error(`expected ok, got ${r.error.code} ${JSON.stringify(r.error.params ?? {})}`);
  return r.value.value as T;
}

export interface StmtOpts {
  seq: number;
  prev: string | null;
  prevEnd: string;
  hostTime?: string;
  newEnd?: string;
  auctionId?: string;
  termsCid?: string;
  rules?: string;
  sk?: Uint8Array;
  author?: string;
  stream?: string;
  trigger?: number;
  createdAt?: string;
  payloadSeq?: number;
  /** Extra ext members signed with the statement (forward-compatibility cases). */
  ext?: Record<string, unknown>;
}

/** A host-signed extension statement built independently of applyExtension so that vault tests can forge variants. */
export function stmt(o: StmtOpts): ProtocolEnvelope {
  const auctionId = o.auctionId ?? A1;
  const hostTime = o.hostTime ?? iso(Date.parse(o.prevEnd) - 60_000);
  const draft = {
    v: 1,
    type: EXTENSION_STATEMENT_TYPE,
    author: o.author ?? HOST,
    createdAt: o.createdAt ?? hostTime,
    seq: o.seq,
    prev: o.prev,
    payload: {
      auctionId,
      termsCid: o.termsCid ?? TERMS,
      seq: o.payloadSeq ?? o.seq,
      triggerBidSeq: o.trigger ?? o.seq * 10,
      previousEndsAt: o.prevEnd,
      newEndsAt: o.newEnd ?? iso(Date.parse(o.prevEnd) + SOFT_CLOSE_EXTENSION_MS),
      hostTime,
      rulesVersion: o.rules ?? SOFT_CLOSE_RULES_VERSION,
    },
    ext: { stream: o.stream ?? `auction:${auctionId}`, ...(o.ext ?? {}) },
  };
  const r = signProtocolEnvelope(draft, o.sk ?? SK);
  if (!r.ok) throw new Error(`cannot sign test statement: ${r.error.code}`);
  return r.value;
}

export function chain(n: number, auctionId = A1, termsCid = TERMS): ProtocolEnvelope[] {
  const out: ProtocolEnvelope[] = [];
  let prev: string | null = null;
  let prevEnd = END0;
  for (let i = 1; i <= n; i++) {
    const e = stmt({ seq: i, prev, prevEnd, auctionId, termsCid });
    out.push(e);
    prev = e.cid;
    prevEnd = (e.payload as { newEndsAt: string }).newEndsAt;
  }
  return out;
}

export const payloadOf = (e: ProtocolEnvelope): Record<string, unknown> => e.payload as Record<string, unknown>;
export const receive = (env: Env, e: unknown, actor: Actor = USER) => env.call('auctions.extension.receive', { envelope: e }, actor);

/** Host-side env that already holds `n` applied extensions for A1 (auction end moves 120 s each). */
export async function hostWith(n: number, o: EnvOptions = {}): Promise<Env> {
  const env = makeEnv(o);
  await env.seed();
  for (let i = 0; i < n; i++) {
    const a = await env.auction();
    const r = await env.bid('manual', Date.parse(a!.currentEndsAt) - 60_000);
    expect(okValue<{ extended: boolean }>(r.ok ? { ok: true, value: r.value } : r).extended).toBe(true);
  }
  return env;
}

export const bidOut = (r: Result<CommandOutcome, AppError>): { extended: boolean; seq?: number; newEndsAt?: string; extensionsLeft: number; extension?: ProtocolEnvelope; applyMs: number } =>
  okValue(r.ok ? { ok: true, value: r.value } : r);
