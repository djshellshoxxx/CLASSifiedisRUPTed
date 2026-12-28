// Which sweeps have work. Every dispatched command is audited (CAP-7), so the app asks first and dispatches a sweep only
// when a record is due. A query is not audited. Each rule below is at least as wide as its sweep: the sweep still decides.
import { appError, defineQuery, err, ok, z, type ReadScope, type RepoDef, type StoredRecord } from '../../../packages/kernel/src/index.ts';
import { allRows, archiveRecordRepo, AUTO_ARCHIVE_AFTER_MS, dueSaleHoldRenewals, inventoryHoldRepo, listingRepo, negotiationRepo, offerRepo } from '../../../packages/bazaar/src/index.ts';
import {
  CLAIM_EXPIRY_MS, cryptoRequestRepo, dealLiveUntil, dealRepo, DISPUTED_DEAL_GRACE_MS, HOLD_TTL_MS, paymentClaimRepo,
} from '../../../packages/commerce/src/index.ts';
import { coordinationRepo } from '../../../packages/mutiny/src/index.ts';
import { inApp } from '../../../packages/notify/src/index.ts';

/** The proposer's (offer: the buyer's) extra day before a timeout close; the pricing modules' GRACE_MS. */
const GRACE_MS = 86_400_000;

export interface MaintenanceDue {
  readonly listings: boolean;
  readonly offers: boolean;
  readonly negotiations: boolean;
  readonly payments: boolean;
  readonly coordinations: boolean;
  readonly notifications: boolean;
}

export function allTableRows<T, K extends string>(tx: ReadScope, repo: RepoDef<T, K>, where?: Record<string, unknown>): StoredRecord<T>[] {
  return allRows((cursor) => tx.repo(repo).query({ ...(where ? { where: where as never } : {}), limit: 500, ...(cursor ? { cursor } : {}) }));
}
const rows = allTableRows;
function any<T, K extends string>(tx: ReadScope, repo: RepoDef<T, K>, where: Record<string, unknown>): boolean {
  const page = tx.repo(repo).query({ where: where as never, limit: 1 });
  // A read failure counts as due, so the sweep runs and reports it.
  return !page.ok || page.value.items.length > 0;
}

function listingsDue(tx: ReadScope, owner: string, now: number): boolean {
  // The sweep leaves a listing with a live hold alone.
  const held = (id: string) => any(tx, inventoryHoldRepo, { listing: id, state: 'active', expiry: { gt: new Date(now).toISOString() } });
  return rows(tx, listingRepo, { owner }).some(({ id, data }) => {
    if (data.status === 'published') return !!data.expiresAt && Date.parse(data.expiresAt) <= now && !held(id);
    if (data.status !== 'expired' && data.status !== 'closed') return false;
    const active = rows(tx, archiveRecordRepo, { listing: id }).filter((record) => record.data.status !== 'restored');
    return active.length !== 1 || (Date.parse(active[0]!.data.endedAt) + AUTO_ARCHIVE_AFTER_MS <= now && !held(id));
  });
}

/** A seller's sale hold whose Deal still lives and whose lease needs extending (PS-008-03.R05). */
function renewalDue(tx: ReadScope, records: (status: 'accepted' | 'frozen') => StoredRecord<{ localRole: 'buyer' | 'seller'; dealId?: string | undefined }>[], now: number): boolean {
  return (['accepted', 'frozen'] as const).some((status) => records(status).some(({ id, data }) => {
    const liveUntil = data.localRole === 'seller' && data.dealId ? dealLiveUntil(tx, data.dealId, now) : undefined;
    return liveUntil !== undefined && dueSaleHoldRenewals(tx, id, liveUntil, now).length > 0;
  }));
}

function offersDue(tx: ReadScope, now: number): boolean {
  return rows(tx, offerRepo, { status: 'made' })
    .some(({ data }) => Date.parse(data.expiresAt) + (data.localRole === 'buyer' ? GRACE_MS : 0) <= now)
    || renewalDue(tx, (status) => rows(tx, offerRepo, { status }), now);
}

function negotiationsDue(tx: ReadScope, me: string, now: number): boolean {
  return renewalDue(tx, (status) => rows(tx, negotiationRepo, { status }), now) || ['open', 'accept_sent', 'frozen'].some((status) => rows(tx, negotiationRepo, { status }).some(({ data: chain }) => {
    if (Date.parse(chain.hardDeadline) <= now) return true;
    if (chain.status === 'frozen') {
      const hold = chain.frozenReason === 'hold_fork' && chain.holdId ? tx.repo(inventoryHoldRepo).get(chain.holdId) : undefined;
      return !!hold && Date.parse(hold.data.expiresAt) <= now;
    }
    if (chain.status === 'accept_sent') return Date.parse(chain.graceUntil ?? chain.expiresAt) <= now;
    return Date.parse(chain.expiresAt) + (chain.awaiting !== me ? GRACE_MS : 0) <= now;
  }));
}

function paymentsDue(tx: ReadScope, now: number): boolean {
  const claims = rows(tx, paymentClaimRepo, { expiring: { lte: new Date(now - CLAIM_EXPIRY_MS).toISOString() } });
  if (claims.some(({ data }) => !data.sendHold || now - Date.parse(data.receivedAt) >= HOLD_TTL_MS)) return true;
  if (rows(tx, cryptoRequestRepo, { status: 'open' }).some(({ data }) => Date.parse(data.expiresAt) <= now)) return true;
  const deals = rows(tx, dealRepo, { expires: { lte: new Date(now).toISOString() } });
  if (!deals.length) return false;
  const all = rows(tx, paymentClaimRepo);
  return deals.some(({ data: deal }) => !(deal.status === 'disputed' && now < Date.parse(deal.expiresAt) + DISPUTED_DEAL_GRACE_MS)
    // The sweep never expires a deal whose final crypto observation still awaits the payee's acknowledgement.
    && !all.some(({ data }) => data.dealId === deal.id && data.method === 'crypto' && data.status === 'final' && !data.ackCid));
}

/** Refresh applies consent deadlines to live proposals and releases the holds of ended ones. */
function coordinationsDue(tx: ReadScope, owner: string): boolean {
  return rows(tx, coordinationRepo, { owner }).some(({ id, data }) => data.state.status === 'proposed' || data.state.status === 'committed'
    || any(tx, inventoryHoldRepo, { subject: id, state: 'active' }));
}

function notificationsDue(tx: ReadScope, now: number): boolean {
  const cutoff = new Date(now - inApp.RETENTION_MS).toISOString();
  return any(tx, inApp.notificationRepo, { created: { lt: cutoff } }) || any(tx, inApp.seenRepo, { at: { lt: cutoff } });
}

export function maintenanceDefinitions() {
  return [defineQuery({ name: 'pwa.maintenance.due', module: 'F15.S01.M01', capability: 'market.pwa.read', input: z.strictObject({}),
    handler(ctx) {
      if (ctx.actor.kind !== 'user') return err(appError('FORBIDDEN'));
      const me = ctx.actor.id;
      const now = ctx.clock.now();
      const due: MaintenanceDue = { listings: listingsDue(ctx.tx, me, now), offers: offersDue(ctx.tx, now),
        negotiations: negotiationsDue(ctx.tx, me, now), payments: paymentsDue(ctx.tx, now),
        coordinations: coordinationsDue(ctx.tx, me), notifications: notificationsDue(ctx.tx, now) };
      return ok(due);
    } })];
}
