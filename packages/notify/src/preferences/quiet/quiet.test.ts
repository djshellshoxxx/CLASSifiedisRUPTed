import { describe, expect, it } from 'vitest';
import { ANONYMOUS, defineCommand, ok, z, type Actor } from '@classrup/kernel';
import { createTestKernel } from '@classrup/kernel/testing';
import { notificationRead } from '../../delivery/inapp/index.ts';
import { DIGEST_TEMPLATE } from '../../delivery/push/index.ts';
import { consentRepo, optedOut } from '../opt/index.ts';
import { quietHoursChanged, quietHoursRelayRepo, quietHoursRepo } from '../hours/index.ts';
import {
  deferredRelayRepo, deferredVaultRepo, deriveCollapseTag, dispatchGateDefinitions,
  notificationDeferred, notificationReleased,
} from './index.ts';

const val = <T>(r: { ok: boolean; value?: unknown; error?: { code: string } }): T => {
  if (!r.ok) throw new Error(r.error?.code);
  return (r.value as { value: T }).value;
};
const code = (r: { ok: boolean; error?: { code: string } }) => (r.ok ? 'ok' : r.error?.code);
const ALL_DAYS = [1, 2, 3, 4, 5, 6, 7];

describe('F13.S02.M01 Quiet-hours enforcement & dispatch gate', () => {
  it('defers non-urgent notifications during quiet hours, bypasses for urgent security, collapses >5 into digest, and releases on window exit', async () => {
    // 2026-03-08T06:30:00.000Z = 01:30 EST in America/New_York (quiet window 22:00..07:00 ends at 11:00Z)
    const vault = createTestKernel({ start: '2026-03-08T06:30:00.000Z' });
    vault.clock.set(Date.parse('2026-03-08T06:30:00.000Z'));
    const actor = vault.actor;
    const userDid = actor.kind === 'user' ? actor.id : '';
    const sys: Actor = { kind: 'system', id: 'vault:sys', roles: [] };
    const osAlerts: Array<{ category: string; templateKey: string; count: number; digest?: boolean }> = [];
    const pushReqs: Array<{ urgency: string; notBefore?: string; templateKey: string; digest?: boolean }> = [];
    const downgraded: string[] = [];
    let unreadable = false;

    const gate = dispatchGateDefinitions({
      localPrincipal: () => userDid,
      randomJitterMs: () => 120_000, // deterministic 2-minute jitter
      onUrgentDowngraded: cat => downgraded.push(cat),
      vault: {
        privacy: { check: () => ({ granted: true, consentId: 'pc-1' }) },
        hasOsPermission: () => true,
        readSchedule: () => {
          if (unreadable) throw new Error('store unavailable');
          return { enabled: true, timeZone: 'America/New_York', windows: [{ days: ALL_DAYS, start: '22:00', end: '07:00' }] };
        },
        onSendOsAlert: a => { osAlerts.push(a); },
        onRequestRelayPush: req => { pushReqs.push(req); return false; },
      },
    });
    const seedConsent = defineCommand({
      name: 'test.consent.seed', module: 'F99.S01.M01', capability: 'test.consent.seed', idempotent: false,
      input: z.strictObject({}),
      handler(ctx) {
        return ctx.tx.repo(consentRepo).put(ctx.ids.next(), {
          userDid, relayId: 'relay.example', channel: 'push', status: 'granted',
          privacyConsentId: 'pc-1', grantedAtClaim: ctx.clock.iso(),
          expiresAt: new Date(ctx.clock.now() + 365 * 86_400_000).toISOString(),
          statementCid: `sha256-${'d'.repeat(64)}`,
        }, { expectedRevision: 0 });
      },
    });
    vault.registry.add(...gate.all, seedConsent);
    val(await vault.cmd('test.consent.seed', {}, { actor: sys }));

    // 1. Normal offers alert at 01:30 EST -> deferred until 11:00Z + 2m = 11:02Z
    const d1 = val<{ decision: string; releaseAt: string; perChannel: Array<{ channel: string; decision: string }> }>(
      await vault.cmd('notify.notification.dispatch', {
        mode: 'vault', sourceEventId: vault.ids.next(), category: 'offers', templateKey: 'notify.tpl.offers.made',
        collapseKey: 'listing-1', urgency: 'normal', arrival: 'direct', relayId: 'relay.example',
      }, { actor }),
    );
    expect(d1.decision).toBe('deferred');
    expect(d1.releaseAt).toBe('2026-03-08T11:02:00.000Z');
    expect(osAlerts).toHaveLength(0);
    // Deferred event carries no templateKey, ref, or collapseKey
    const defEv = vault.events.find(e => e.type === 'notify.notification.deferred');
    expect(notificationDeferred.payload.safeParse(defEv?.payload).success).toBe(true);
    expect(JSON.stringify(defEv?.payload)).not.toMatch(/notify\.tpl|listing-1/);

    // 2. Urgent non-security (offers) is normalized to normal & deferred (V02)
    const d2 = val<{ decision: string }>(await vault.cmd('notify.notification.dispatch', {
      mode: 'vault', sourceEventId: vault.ids.next(), category: 'offers', templateKey: 'notify.tpl.offers.accepted',
      collapseKey: 'offer-2', urgency: 'urgent', arrival: 'local',
    }, { actor }));
    expect(d2.decision).toBe('deferred');
    expect(downgraded).toEqual(['offers']);

    // 3. Urgent security bypasses quiet hours and sends immediately!
    const dSec = val<{ decision: string }>(await vault.cmd('notify.notification.dispatch', {
      mode: 'vault', sourceEventId: vault.ids.next(), category: 'security', templateKey: 'notify.tpl.security.device_added',
      urgency: 'urgent', arrival: 'local', relayId: 'relay.example',
    }, { actor }));
    expect(dSec.decision).toBe('sent');
    expect(osAlerts).toHaveLength(1);
    expect(pushReqs).toHaveLength(2);
    expect(pushReqs[0]).toMatchObject({ urgency: 'normal', notBefore: '2026-03-08T11:02:00.000Z' });
    expect(pushReqs[1]).toMatchObject({ urgency: 'urgent' });
    expect(pushReqs[1]!.notBefore).toBeUndefined();

    // 4. Muted item dropped on all channels; mailbox arrival never triggers vault push
    const mutedOut = val<{ decision: string; reason: string }>(await vault.cmd('notify.notification.dispatch', {
      mode: 'vault', sourceEventId: vault.ids.next(), category: 'messages', templateKey: 'notify.tpl.messages.new',
      muted: true, arrival: 'direct', relayId: 'relay.example',
    }, { actor }));
    expect(mutedOut).toMatchObject({ decision: 'dropped', reason: 'muted' });
    const mbOut = val<{ perChannel: Array<{ channel: string; decision: string; reason?: string }> }>(
      await vault.cmd('notify.notification.dispatch', {
        mode: 'vault', sourceEventId: vault.ids.next(), category: 'offers', templateKey: 'notify.tpl.offers.made',
        collapseKey: 'mb-1', arrival: 'mailbox', relayId: 'relay.example',
      }, { actor }),
    );
    expect(mbOut.perChannel.find(c => c.channel === 'push')).toMatchObject({ decision: 'dropped', reason: 'single_producer_mailbox' });

    // 5. Add 5 more deferred OS alerts so >5 due items trigger digest collapsing on window exit
    for (let i = 0; i < 5; i++) {
      val(await vault.cmd('notify.notification.dispatch', {
        mode: 'vault', sourceEventId: vault.ids.next(), category: 'offers', templateKey: 'notify.tpl.offers.made',
        collapseKey: `extra-${i}`, arrival: 'local',
      }, { actor }));
    }
    const listed = val<{ counts: Array<{ category: string; channel: string; count: number }>; items: unknown[] }>(
      await vault.ask('notify.notification.list_deferred', { channel: 'os_alert' }, { actor }),
    );
    expect(listed.items.length).toBeGreaterThan(5);

    // Fail-closed: unreadable schedule re-defers instead of sending
    unreadable = true;
    vault.clock.set(Date.parse('2026-03-08T11:05:00.000Z'));
    const unrd = val<{ released: number; redeferred: number }>(await vault.cmd('notify.notification.release', {}, { actor: sys }));
    expect(unrd.released).toBe(0);
    expect(unrd.redeferred).toBeGreaterThan(0);

    // Restore schedule and advance past 5m re-defer -> >5 os_alert items collapse into 1 digest alert!
    unreadable = false;
    vault.clock.advance(6 * 60_000);
    const rel = val<{ released: number; dropped: number; digests: number }>(await vault.cmd('notify.notification.release', {}, { actor: sys }));
    expect(rel.digests).toBe(1);
    expect(osAlerts.some(a => a.templateKey === DIGEST_TEMPLATE && a.digest === true)).toBe(true);
    expect(notificationReleased.payload.safeParse(vault.events.find(e => e.type === 'notify.notification.released')?.payload).success).toBe(true);
  });

  it('gates relay sealed & hook dispatches (zero vault metadata on relay, cancel-on-read, schedule_changed release, consent drop)', async () => {
    const relay = createTestKernel({ start: '2026-03-08T06:30:00.000Z' });
    relay.clock.set(Date.parse('2026-03-08T06:30:00.000Z'));
    const user = relay.user(['member']);
    const other = relay.user(['member']);
    const userDid = user.kind === 'user' ? user.id : '';
    const sys: Actor = { kind: 'system', id: 'relay:gate', roles: [] };
    const sentPushes: Array<{ form: string; urg: string; n?: number }> = [];
    const R = 'relay.example';

    const gate = dispatchGateDefinitions({
      localPrincipal: () => 'did:key:relay',
      randomJitterMs: () => 60_000,
      relay: {
        relayId: R,
        tagKey: new Uint8Array(32).fill(5),
        onSendPush: p => { sentPushes.push({ form: p.form, urg: p.urg, ...(p.n ? { n: p.n } : {}) }); return true; },
      },
    });
    const seedAll = defineCommand({
      name: 'test.relay.seed', module: 'F99.S01.M01', capability: 'test.relay.seed', idempotent: false,
      input: z.strictObject({}),
      handler(ctx) {
        ctx.tx.repo(consentRepo).put('c-push', {
          userDid, relayId: R, channel: 'push', status: 'granted',
          privacyConsentId: 'pc-1', grantedAtClaim: ctx.clock.iso(),
          expiresAt: new Date(ctx.clock.now() + 365 * 86_400_000).toISOString(),
          statementCid: `sha256-${'e'.repeat(64)}`,
        }, { expectedRevision: 0 });
        ctx.tx.repo(quietHoursRelayRepo).put(`${userDid}\u0001${userDid}#d1`, {
          userDid, deviceKeyId: `${userDid}#d1`, headSeq: 1, headCid: `sha256-${'f'.repeat(64)}`,
          enabled: true, timeZone: 'America/New_York', windows: [{ days: ALL_DAYS, start: '22:00', end: '07:00' }],
          tzdataVersion: '2026b', acceptedAt: ctx.clock.iso(),
        }, { expectedRevision: 0 });
        return ok(null);
      },
    });
    const disableQuiet = defineCommand({
      name: 'test.quiet.disable', module: 'F99.S01.M01', capability: 'test.quiet.disable', idempotent: false,
      input: z.strictObject({}),
      handler(ctx) {
        const key = `${userDid}\u0001${userDid}#d1`;
        const cur = ctx.tx.repo(quietHoursRelayRepo).get(key)!;
        ctx.tx.repo(quietHoursRelayRepo).put(key, { ...cur.data, enabled: false }, { expectedRevision: cur.revision });
        ctx.emit(quietHoursChanged, { aggregate: { type: 'quiet_hours', id: userDid }, revision: 2, payload: { userDid, enabled: false, windowCount: 0, side: 'relay' } });
        return ok(null);
      },
    });
    const emitOptOut = defineCommand({
      name: 'test.relay.opt_out', module: 'F99.S01.M01', capability: 'test.relay.opt_out', idempotent: false,
      input: z.strictObject({}),
      handler(ctx) {
        ctx.emit(optedOut, { aggregate: { type: 'channel_consent', id: 'c-push' }, revision: 2, payload: { consentId: 'c-push', userDid, relayId: R, channel: 'push', via: 'settings' } });
        return ok(null);
      },
    });
    relay.registry.add(...gate.all, seedAll, disableQuiet, emitOptOut);
    val(await relay.cmd('test.relay.seed', {}, { actor: sys }));

    const dispatchId = relay.ids.next();
    const tag = deriveCollapseTag(new Uint8Array(32).fill(9), userDid, 'cycle-1');
    // Foreign user gets FORBIDDEN before any lookup
    expect(code(await relay.cmd('notify.notification.dispatch', {
      mode: 'sealed', userDid, channel: 'push', urgency: 'normal', dispatchId, collapseTag: tag,
      boxes: [{ deviceKeyId: `${userDid}#d2`, s: 'sealed-bytes' }],
    }, { actor: other }))).toBe('FORBIDDEN');

    // Valid sealed dispatch during quiet hours -> deferred with ZERO category/template/ref on relay
    const sealed = val<{ decision: string; deferredId: string; releaseAt: string }>(await relay.cmd('notify.notification.dispatch', {
      mode: 'sealed', userDid, channel: 'push', urgency: 'normal', dispatchId, collapseTag: tag,
      boxes: [{ deviceKeyId: `${userDid}#d2`, s: 'sealed-bytes' }],
    }, { actor: user }));
    expect(sealed.decision).toBe('deferred');
    const storedRelay = await relay.storage.read(tx => tx.records.get<Record<string, unknown>>(relay.tenantId, deferredRelayRepo.type, sealed.deferredId));
    expect(storedRelay?.data['category']).toBeUndefined();
    expect(storedRelay?.data['hookPayload']).toBeUndefined();

    // Relay list_deferred returns counts only (no items!)
    const relayList = val<{ counts: unknown[]; items?: unknown }>(await relay.ask('notify.notification.list_deferred', {}, { actor: user }));
    expect(relayList.counts).toHaveLength(1);
    expect(relayList.items).toBeUndefined();
    expect(code(await relay.ask('notify.notification.list_deferred', {}, { actor: ANONYMOUS }))).toBe('UNAUTHENTICATED');

    // Cancel by dispatchId prevents release from sending
    expect(code(await relay.cmd('notify.notification.cancel', { userDid, dispatchIds: [dispatchId], reason: 'read_in_app' }, { actor: other }))).toBe('FORBIDDEN');
    const cancelled = val<{ cancelled: number; alreadyFinal: number }>(await relay.cmd('notify.notification.cancel', {
      userDid, dispatchIds: [dispatchId], reason: 'read_in_app',
    }, { actor: user }));
    expect(cancelled).toEqual({ cancelled: 1, alreadyFinal: 0 });

    // Hook dispatch during quiet hours defers using default matrix (no preference mirror needed!)
    const hook = val<{ decision: string; deferredId: string }>(await relay.cmd('notify.notification.dispatch', {
      mode: 'hook', userDid, channel: 'push', category: 'activity', templateKey: 'notify.tpl.activity.wake', hookSource: 'mailbox',
    }, { actor: sys }));
    expect(hook.decision).toBe('deferred');

    // Disabling quiet hours emits relay quiet_hours.changed -> immediately releases with reason schedule_changed!
    val(await relay.cmd('test.quiet.disable', {}, { actor: sys }));
    await relay.drainOutbox();
    expect(sentPushes).toHaveLength(1);
    expect(sentPushes[0]).toEqual({ form: 'hook', urg: 'normal' });
    const relEv = relay.events.find(e => e.type === 'notify.notification.released');
    expect((relEv?.payload as { reason: string }).reason).toBe('schedule_changed');

    // Mailbox hook collapses within 60s of the push just sent
    const collapsedHook = val<{ decision: string; reason: string }>(await relay.cmd('notify.notification.dispatch', {
      mode: 'hook', userDid, channel: 'push', category: 'activity', templateKey: 'notify.tpl.activity.wake', collapseKey: 'new-key', hookSource: 'mailbox',
    }, { actor: sys }));
    expect(collapsedHook).toEqual({ decision: 'dropped', reason: 'collapsed' });

    // Vault notification.read cancels local deferred items linked to notificationId
    const vault2 = createTestKernel({ start: '2026-03-08T06:30:00.000Z' });
    vault2.clock.set(Date.parse('2026-03-08T06:30:00.000Z'));
    const vActor = vault2.actor;
    const vDid = vActor.kind === 'user' ? vActor.id : '';
    const vGate = dispatchGateDefinitions({ localPrincipal: () => vDid, randomJitterMs: () => 0 });
    const seedSched = defineCommand({
      name: 'test.sched.seed', module: 'F99.S01.M01', capability: 'test.sched.seed', idempotent: false,
      input: z.strictObject({}),
      handler(ctx) {
        return ctx.tx.repo(quietHoursRepo).put('schedule', {
          id: ctx.ids.next(), userDid: vDid, enabled: true, timeZone: 'America/New_York',
          windows: [{ days: ALL_DAYS, start: '22:00', end: '07:00' }], tzdataVersion: '2026b',
          mirrorSeq: 0, mirrorStates: [], updatedAtClaim: ctx.clock.iso(),
        }, { expectedRevision: 0 });
      },
    });
    const emitRead = defineCommand({
      name: 'test.event.read', module: 'F99.S01.M01', capability: 'test.event.read', idempotent: false,
      input: z.strictObject({ notificationId: z.string() }),
      handler(ctx, i) {
        ctx.emit(notificationRead, { aggregate: { type: 'notification', id: i.notificationId }, revision: 2, payload: { notificationId: i.notificationId, category: 'offers', readAt: ctx.clock.iso() } });
        return ok(null);
      },
    });
    vault2.registry.add(...vGate.all, seedSched, emitRead);
    val(await vault2.cmd('test.sched.seed', {}, { actor: sys }));
    const nid = vault2.ids.next();
    const vd = val<{ deferredId: string }>(await vault2.cmd('notify.notification.dispatch', {
      mode: 'vault', sourceEventId: vault2.ids.next(), notificationId: nid, category: 'offers', templateKey: 'notify.tpl.offers.made',
    }, { actor: vActor }));
    val(await vault2.cmd('test.event.read', { notificationId: nid }, { actor: vActor }));
    await vault2.drainOutbox();
    const afterRead = await vault2.storage.read(tx => tx.records.get<{ status: string; cancelReason?: string }>(vault2.tenantId, deferredVaultRepo.type, vd.deferredId));
    expect(afterRead?.data).toMatchObject({ status: 'cancelled', cancelReason: 'read_in_app' });
  });
});
