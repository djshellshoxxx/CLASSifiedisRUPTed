// The in-app router reads fields that the domain modules really emit (F13.S01.M03 against F01.S04 and F09.S01.M01).
import { describe, expect, it } from 'vitest';
import { counteredEvent, offerAcceptedEvent, offerExpiredEvent, offerMadeEvent, offerRejectedEvent } from '../../packages/bazaar/src/index.ts';
import { dealOpenedEvent, paymentAcknowledgedEvent, paymentClaimedEvent, paymentDisputedEvent } from '../../packages/commerce/src/index.ts';
import { defineCommand, deterministicId, ok, z, type EventDef } from '../../packages/kernel/src/index.ts';
import { createTestKernel } from '../../packages/kernel/src/testing/harness.ts';
import { localNotificationDefinitions, inApp } from '../../packages/notify/src/index.ts';

const PRODUCERS = [offerMadeEvent, offerAcceptedEvent, offerRejectedEvent, offerExpiredEvent, counteredEvent,
  dealOpenedEvent, paymentClaimedEvent, paymentAcknowledgedEvent, paymentDisputedEvent];

function setup() {
  const k = createTestKernel();
  const me = k.actor.kind === 'user' ? k.actor.id : '';
  k.registry.add(...localNotificationDefinitions({ localPrincipal: () => me, isThreadMuted: () => false, isBlocked: () => false }).all);
  k.registry.add(defineCommand({ name: 'test.notice.emit', module: 'F99.S01.M01', capability: 'test.notice.emit', idempotent: false,
    input: z.strictObject({ type: z.string(), payload: z.record(z.string(), z.unknown()) }),
    handler(ctx, input) {
      const def = PRODUCERS.find(event => event.type === input.type) as EventDef;
      ctx.emit(def, { aggregate: { type: 'source', id: ctx.ids.next() }, revision: 1, payload: def.payload.parse(input.payload) });
      return ok(null);
    } }));
  return { k, me };
}

describe('notification routing against the producer event schemas', () => {
  it('routes every offer, deal and payment event on fields its producer declares', () => {
    const routes = inApp.ROUTES.filter(row => /^(bazaar|commerce)\./.test(row.type));
    expect(routes.map(row => row.type).sort()).toEqual(PRODUCERS.map(event => event.type).sort());
    for (const row of routes) {
      const shape = (PRODUCERS.find(event => event.type === row.type)!.payload as unknown as { shape: object }).shape;
      const read = [...row.to, row.collapse, ...(row.actor ? [row.actor] : []), ...(row.ref ? [row.ref.idField] : [])];
      expect(Object.keys(shape), row.type).toEqual(expect.arrayContaining(read));
    }
  });

  it('notifies a party of a deal and a claimed payment with a UUIDv8 reference and no amount', async () => {
    const { k, me } = setup();
    const peer = 'did:key:z6MkPeer';
    const dealId = await deterministicId({ kind: 'commerce.deal', cid: 'sha256-test' });
    const parties = [{ did: me, role: 'payee' }, { did: peer, role: 'payer' }];
    const contextRef = { type: 'offer', id: k.ids.next() };
    const emit = (type: string, payload: Record<string, unknown>) => k.cmd('test.notice.emit', { type, payload });
    expect((await emit('commerce.deal.opened', { dealId, contextRef, contextCid: 'c', dealCid: 'd', parties,
      obligationCount: 1, expiresAt: k.clock.iso(), openedById: peer })).ok).toBe(true);
    expect((await emit('commerce.payment.claimed', { claimId: k.ids.next(), dealId, contextRef, obligationId: 'o1', method: 'cash',
      amount: { amount: '4200', currency: 'EUR' }, payerId: peer, payeeId: me, parties })).ok).toBe(true);
    await k.drainOutbox();
    const list = await k.ask('notify.notification.list_mine', { limit: 50 });
    const items = (list as unknown as { value: { value: { items: Array<{ templateKey: string; ref: unknown }> } } }).value.value.items;
    expect(items.map(item => item.templateKey).sort()).toEqual(['notify.tpl.offers.deal_opened', 'notify.tpl.offers.payment_claimed']);
    for (const item of items) expect(item.ref).toEqual({ type: 'deal', id: dealId });
    expect(JSON.stringify(items)).not.toMatch(/4200|EUR/);
  });

  it('gives up on a mismatched event after the delivery limit instead of retrying it forever', async () => {
    const { k } = setup();
    k.registry.add(defineCommand({ name: 'test.notice.broken', module: 'F99.S01.M01', capability: 'test.notice.broken', idempotent: false,
      // No recipient fields at all: the event can never route.
      input: z.strictObject({}), handler(ctx) {
        ctx.emit({ ...dealOpenedEvent, payload: z.looseObject({}) }, { aggregate: { type: 'source', id: ctx.ids.next() }, revision: 1, payload: {} });
        return ok(null);
      } }));
    expect((await k.cmd('test.notice.broken', {})).ok).toBe(true);
    let attempts = 0;
    for (let pass = 0; pass < 20; pass++) {
      const stats = await k.outbox.runOnce();
      attempts += stats.retried + stats.deadLettered;
      k.clock.advance(60_000);
    }
    expect(attempts).toBe(8);
    expect(await k.storage.read(tx => tx.deadLetters.list('notify.inapp_router', 5).length)).toBe(1);
  });
});
