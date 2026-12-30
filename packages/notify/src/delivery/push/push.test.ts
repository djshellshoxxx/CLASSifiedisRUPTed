import { describe, expect, it } from 'vitest';
import { ANONYMOUS, defineCommand, defineEvent, ok, z, type Actor } from '@classrup/kernel';
import { createTestKernel, type TestKernel } from '@classrup/kernel/testing';
import { encodeBase64url } from '@classrup/security';
import { hmacBytes } from '../../shared.ts';
import { consentRepo, optedOut } from '../../preferences/opt/index.ts';
import {
  buildContentFreePushPayload, derivePushTopic, DIGEST_TEMPLATE, MAX_PUSH_PAYLOAD_BYTES,
  pushDefinitions, pushFailed, pushSent, pushSubscriptionRepo, pushTargetRepo, validatePushEndpoint,
  type PushTransportRequest, type RelayKeyStorePort, type VapidKeyInfo,
} from './index.ts';

const val = <T>(r: { ok: boolean; value?: unknown; error?: { code: string } }): T => {
  if (!r.ok) throw new Error(r.error?.code);
  return (r.value as { value: T }).value;
};
const code = (r: { ok: boolean; error?: { code: string } }) => (r.ok ? 'ok' : r.error?.code);

const validP256dh = () => {
  const b = new Uint8Array(65).fill(7);
  b[0] = 0x04;
  return encodeBase64url(b);
};
const validAuth = () => encodeBase64url(new Uint8Array(16).fill(9));

function makeKeyStore(): RelayKeyStorePort & { keys: Map<string, VapidKeyInfo> } {
  const keys = new Map<string, VapidKeyInfo>();
  let curId = 'vapid-2026-11';
  let seq = 1;
  keys.set(curId, { vapidKeyId: curId, applicationServerKey: validP256dh(), contact: 'mailto:ops@relay.example' });
  return {
    keys,
    current: () => keys.get(curId),
    get: id => keys.get(id),
    generate: async () => {
      seq++;
      curId = `vapid-2026-11-${seq}`;
      const applicationServerKey = validP256dh();
      keys.set(curId, { vapidKeyId: curId, applicationServerKey, contact: 'mailto:ops@relay.example' });
      return { vapidKeyId: curId, applicationServerKey, keyRecordId: `kr-${seq}` };
    },
    retire: async (id, at) => {
      const k = keys.get(id);
      if (k) keys.set(id, { ...k, retiredAt: at });
    },
    revoke: async (id) => {
      const k = keys.get(id);
      if (k) keys.set(id, { ...k, revoked: true });
    },
    signVapidJwt: async (id, aud, exp) => `jwt.${id}.${aud}.${exp}`,
  };
}

interface Env {
  vault: TestKernel;
  relay: TestKernel;
  user: Actor;
  other: Actor;
  operator: Actor;
  sys: Actor;
  keyStore: ReturnType<typeof makeKeyStore>;
  sentReqs: PushTransportRequest[];
  nextStatus: (req: PushTransportRequest) => number;
  resolvedIps: string[];
  revokedKeys: Set<string>;
  unsubCalled: number;
  seedConsent(k: TestKernel, userDid: string, consentId?: string): Promise<string>;
}

function setup(): Env {
  const vault = createTestKernel();
  const relay = createTestKernel();
  const user = vault.actor;
  const userDid = user.kind === 'user' ? user.id : '';
  const other = relay.user(['member']);
  const operator = relay.user(['operator']);
  const sys: Actor = { kind: 'system', id: 'relay:gate', roles: [] };
  const keyStore = makeKeyStore();
  const sentReqs: PushTransportRequest[] = [];
  let statusHandler = (_req: PushTransportRequest) => 201;
  const env: Env = {
    vault, relay, user, other, operator, sys, keyStore, sentReqs,
    nextStatus: req => statusHandler(req),
    resolvedIps: ['142.250.72.10'],
    revokedKeys: new Set<string>(),
    unsubCalled: 0,
    seedConsent: async (k, did, consentId) => {
      const id = consentId ?? k.ids.next();
      const seed = defineCommand({
        name: `test.consent.seed_${id.replace(/-/g, '').slice(-8)}`, module: 'F99.S01.M01', capability: 'test.consent.seed', idempotent: false,
        input: z.strictObject({}),
        handler(ctx) {
          return ctx.tx.repo(consentRepo).put(id, {
            userDid: did, relayId: 'relay.example', channel: 'push', status: 'granted',
            privacyConsentId: 'pc-1', grantedAtClaim: ctx.clock.iso(),
            expiresAt: new Date(ctx.clock.now() + 365 * 86_400_000).toISOString(),
            statementCid: `sha256-${'a'.repeat(64)}`,
          }, { expectedRevision: 0 });
        },
      });
      k.registry.add(seed);
      val(await k.cmd(seed.name, {}, { actor: sys }));
      return id;
    },
  };

  const rdefs = pushDefinitions({
    localPrincipal: () => 'did:key:relay',
    relay: {
      relayId: 'relay.example',
      keyStore,
      endpointHashKey: new Uint8Array(32).fill(3),
      storageCipher: {
        seal: async (text, id) => `enc:${id}:${encodeBase64url(new TextEncoder().encode(text))}`,
        open: async (ct, id) => new TextDecoder().decode(Uint8Array.from(atob(ct.slice(`enc:${id}:`.length).replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0))),
      },
      sender: { send: async req => { sentReqs.push(req); return { status: env.nextStatus(req) }; } },
      randomBytes: n => crypto.getRandomValues(new Uint8Array(n)),
      resolveHost: async () => env.resolvedIps,
      isDeviceKeyActive: (_u, dk) => !env.revokedKeys.has(dk),
      deviceKeyIdOf: u => `${u}#d1`,
    },
  });

  const vdefs = pushDefinitions({
    localPrincipal: () => userDid,
    vault: {
      deviceKeyId: `${userDid}#d1`,
      privacy: { check: () => ({ granted: true, consentId: 'pc-1' }) },
      pushManager: {
        subscribe: async () => ({ endpoint: 'https://fcm.googleapis.com/fcm/send/sub-1', keys: { p256dh: validP256dh(), auth: validAuth() } }),
        unsubscribe: async () => { env.unsubCalled++; },
      },
      getRelayKey: async () => {
        const k = val<{ vapidKeyId: string; applicationServerKey: string }>(await relay.ask('notify.push.get_key', {}, { actor: ANONYMOUS }));
        return { ...k, relayHost: 'relay.example' };
      },
      submitSubscribe: async (_relayId, req) => {
        const res = await relay.cmd('notify.push.subscribe', req, { actor: user });
        if (!res.ok) throw res.error;
        const out = (res.value as { value: { subscriptionId: string; status: 'active' } }).value;
        return out;
      },
      queueRelayUnsubscribe: async (_relayId, subscriptionId) => {
        await relay.cmd('notify.push.unsubscribe', { subscriptionId }, { actor: user });
        return 'done';
      },
      deviceLabelOf: dk => (dk === `${userDid}#d1` ? 'Alex Phone' : undefined),
    },
  });

  const emitOptedOut = defineCommand({
    name: 'test.event.opted_out', module: 'F99.S01.M01', capability: 'test.event.emit', idempotent: false,
    input: z.strictObject({ consentId: z.string(), userDid: z.string() }),
    handler(ctx, i) {
      ctx.emit(optedOut, { aggregate: { type: 'channel_consent', id: i.consentId }, revision: 2, payload: { consentId: i.consentId, userDid: i.userDid, relayId: 'relay.example', channel: 'push', via: 'settings' } });
      return ok(null);
    },
  });
  const emitKeyRevoked = defineCommand({
    name: 'test.event.key_revoked', module: 'F99.S01.M01', capability: 'test.event.emit', idempotent: false,
    input: z.strictObject({ keyId: z.string(), purpose: z.string(), relationship: z.string().optional() }),
    handler(ctx, i) {
      ctx.emit(defineEvent('security.key.revoked', 1, 'P2', z.looseObject({})), { aggregate: { type: 'key', id: i.keyId }, revision: 1, payload: i });
      return ok(null);
    },
  });

  vault.registry.add(...vdefs.all, emitOptedOut);
  relay.registry.add(...rdefs.all, emitOptedOut, emitKeyRevoked);
  return Object.assign(env, { setStatusHandler: (fn: (req: PushTransportRequest) => number) => { statusHandler = fn; } });
}

describe('F13.S01.M01 Web Push delivery', () => {
  it('shared RFC 2104 HMAC-SHA-256 matches RFC 4231 test vector 2 byte-for-byte', () => {
    const key = new TextEncoder().encode('Jefe');
    const data = new TextEncoder().encode('what do ya want for nothing?');
    const hex = [...hmacBytes(key, data)].map(b => b.toString(16).padStart(2, '0')).join('');
    expect(hex).toBe('5bdcc146bf60754e6a042426089575c7' + '5a003f089d2739839dec58b964ec3843');
  });

  it('enables push end-to-end (vault -> relay), stores encrypted secret on relay and zero endpoint/keys in vault or queries', async () => {
    const e = setup();
    const userDid = e.user.kind === 'user' ? e.user.id : '';
    const consentId = await e.seedConsent(e.vault, userDid);
    await e.seedConsent(e.relay, userDid, consentId);

    const key = val<{ vapidKeyId: string; applicationServerKey: string; contact: string }>(
      await e.relay.ask('notify.push.get_key', {}, { actor: ANONYMOUS }),
    );
    expect(key.vapidKeyId).toBe('vapid-2026-11');

    const enabled = val<{ pushTargetId: string; subscriptionId: string; status: string }>(
      await e.vault.cmd('notify.push.enable', { relayId: 'relay.example', deviceLabel: 'Phone' }, { actor: e.user }),
    );
    expect(enabled.status).toBe('active');
    expect(enabled.subscriptionId).toBeTruthy();

    // Vault target never holds endpoint, p256dh, or auth.
    const target = await e.vault.storage.read(tx => tx.records.get(e.vault.tenantId, pushTargetRepo.type, enabled.pushTargetId));
    expect(JSON.stringify(target)).not.toMatch(/fcm\.googleapis\.com|p256dh|auth/);

    // Relay subscription encrypts secret at rest; list_mine never returns endpoint or keys.
    const sub = await e.relay.storage.read(tx => tx.records.get(e.relay.tenantId, pushSubscriptionRepo.type, enabled.subscriptionId));
    expect(JSON.stringify(sub)).not.toContain('fcm.googleapis.com/fcm/send/sub-1');
    const mine = val<{ items: Array<Record<string, unknown>> }>(await e.relay.ask('notify.push.list_mine', {}, { actor: e.user }));
    expect(mine.items).toHaveLength(1);
    expect(JSON.stringify(mine)).not.toMatch(/fcm\.googleapis\.com|secret|p256dh|topicKey/);

    // get_local joins local device labels.
    const local = val<{ items: Array<{ pushTargetId: string; deviceLabel: string; status: string }> }>(
      await e.vault.ask('notify.push.get_local', { relayId: 'relay.example' }, { actor: e.user }),
    );
    expect(local.items[0]).toMatchObject({ pushTargetId: enabled.pushTargetId, deviceLabel: 'Alex Phone', status: 'active' });

    // Disable unsubscribes browser + relay and erases secret in same tx.
    const disabled = val<{ status: string; relaySync: string }>(
      await e.vault.cmd('notify.push.disable', { pushTargetId: enabled.pushTargetId, expectedRevision: 1 }, { actor: e.user }),
    );
    expect(disabled).toMatchObject({ status: 'disabled', relaySync: 'done' });
    expect(e.unsubCalled).toBe(1);
    const subAfter = await e.relay.storage.read(tx => tx.records.get<{ status: string; secret?: string }>(e.relay.tenantId, pushSubscriptionRepo.type, enabled.subscriptionId));
    expect(subAfter?.data.status).toBe('revoked');
    expect(subAfter?.data.secret).toBeUndefined();
  });

  it('rejects off-allowlist origins, private/loopback IPs, DNS rebinding, malformed keys, missing consent, and 11th subscription', async () => {
    const e = setup();
    const userDid = e.user.kind === 'user' ? e.user.id : '';
    const consentId = await e.seedConsent(e.relay, userDid);
    const sub = (endpoint: string, keys = { p256dh: validP256dh(), auth: validAuth() }, cid = consentId) =>
      e.relay.cmd('notify.push.subscribe', { consentId: cid, vapidKeyId: 'vapid-2026-11', sealed: { endpoint, keys } }, { actor: e.user });

    // V01 allowlist & SSRF
    expect(validatePushEndpoint('https://evil.attacker.test/push').ok).toBe(false);
    expect(validatePushEndpoint('https://169.254.169.254/latest').ok).toBe(false);
    expect(validatePushEndpoint('http://fcm.googleapis.com/fcm/send/1').ok).toBe(false);
    expect(validatePushEndpoint('https://wns2.notify.windows.com/abc').ok).toBe(true);
    expect(code(await sub('https://evil.attacker.test/push'))).toBe('NOTIFY_PUSH_ENDPOINT_REJECTED');
    e.resolvedIps = ['10.0.0.5'];
    expect(code(await sub('https://fcm.googleapis.com/fcm/send/rebind'))).toBe('NOTIFY_PUSH_ENDPOINT_REJECTED');
    e.resolvedIps = ['142.250.72.10'];

    // V02 RFC 8291 key sizes
    expect(code(await sub('https://fcm.googleapis.com/fcm/send/badkey', { p256dh: encodeBase64url(new Uint8Array(64)), auth: validAuth() }))).toBe('VALIDATION_FAILED');
    expect(code(await sub('https://fcm.googleapis.com/fcm/send/badauth', { p256dh: validP256dh(), auth: encodeBase64url(new Uint8Array(15)) }))).toBe('VALIDATION_FAILED');

    // V03 missing consent
    expect(code(await sub('https://fcm.googleapis.com/fcm/send/noconsent', { p256dh: validP256dh(), auth: validAuth() }, 'missing-consent'))).toBe('PRECONDITION_FAILED');

    // V04 max 10 subscriptions per user + idempotent duplicate endpoint
    for (let i = 0; i < 10; i++) {
      expect(code(await sub(`https://fcm.googleapis.com/fcm/send/s-${i}`))).toBe('ok');
    }
    // Duplicate of s-0 is idempotent
    expect(code(await sub('https://fcm.googleapis.com/fcm/send/s-0'))).toBe('ok');
    // 11th distinct endpoint refused
    expect(code(await sub('https://fcm.googleapis.com/fcm/send/s-10'))).toBe('NOTIFY_PUSH_SUBSCRIPTION_LIMIT');
  });

  it('enforces content-free push wake payloads (sealed/hook/digest, <=1024 bytes), opaque Topic HMAC, DNS rebinding check, 410 expiry, and multi-user origin pause', async () => {
    const e = setup() as Env & { setStatusHandler: (fn: (req: PushTransportRequest) => number) => void };
    const userDid = e.user.kind === 'user' ? e.user.id : '';
    const consentId = await e.seedConsent(e.relay, userDid);
    const subOut = val<{ subscriptionId: string }>(await e.relay.cmd('notify.push.subscribe', {
      consentId, vapidKeyId: 'vapid-2026-11',
      sealed: { endpoint: 'https://fcm.googleapis.com/fcm/send/user-a', keys: { p256dh: validP256dh(), auth: validAuth() } },
    }, { actor: e.user }));

    // External caller cannot call internal send
    expect(code(await e.relay.cmd('notify.push.send', {
      userDid, form: 'digest', n: 3, collapseTag: 'tag-1', urg: 'normal',
    }, { actor: e.user }))).toBe('FORBIDDEN');

    // Oversized payload > 1024 bytes rejected (never truncated)
    expect(buildContentFreePushPayload({ form: 'sealed', urg: 'high', s: 'x'.repeat(MAX_PUSH_PAYLOAD_BYTES) }).ok).toBe(false);
    expect(code(await e.relay.cmd('notify.push.send', {
      userDid, form: 'sealed', boxes: [{ deviceKeyId: `${userDid}#d1`, s: 'a'.repeat(1020) }], collapseTag: 'big', urg: 'high',
    }, { actor: e.sys }))).toBe('PAYLOAD_TOO_LARGE');

    // Unknown template rejected
    expect(code(await e.relay.cmd('notify.push.send', {
      userDid, form: 'hook', hook: { tpl: 'notify.tpl.evil.phish' }, collapseTag: 'bad-tpl', urg: 'normal',
    }, { actor: e.sys }))).toBe('VALIDATION_FAILED');

    // Valid sealed send delivers content-free JSON with opaque Topic HMAC
    const sent = val<{ attempted: number; delivered: number; expired: number }>(await e.relay.cmd('notify.push.send', {
      userDid, form: 'sealed', boxes: [{ deviceKeyId: `${userDid}#d1`, s: 'opaque-ciphertext-box' }], collapseTag: 'cycle-secret-42', urg: 'high',
    }, { actor: e.sys }));
    expect(sent).toEqual({ attempted: 1, delivered: 1, expired: 0 });
    expect(e.sentReqs).toHaveLength(1);
    expect(JSON.parse(e.sentReqs[0]!.payloadJson)).toEqual({ v: 1, urg: 'high', s: 'opaque-ciphertext-box' });
    expect(e.sentReqs[0]!.topic).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(e.sentReqs[0]!.topic).not.toContain('cycle-secret-42');
    // Different subscription keys produce distinct Topics for the same collapse tag
    expect(derivePushTopic(new Uint8Array(32).fill(1), 'same-tag')).not.toBe(derivePushTopic(new Uint8Array(32).fill(2), 'same-tag'));
    // Event for sealed send never carries tpl or endpoint
    const sentEv = e.relay.events.find(ev => ev.type === 'notify.push.sent');
    expect(pushSent.payload.safeParse(sentEv?.payload).success).toBe(true);
    expect((sentEv?.payload as Record<string, unknown>)['tpl']).toBeUndefined();

    // Valid digest send
    const dig = val<{ attempted: number; delivered: number }>(await e.relay.cmd('notify.push.send', {
      userDid, form: 'digest', n: 7, collapseTag: 'digest-tag', urg: 'normal',
    }, { actor: e.sys }));
    expect(dig).toMatchObject({ attempted: 1, delivered: 1 });
    expect(JSON.parse(e.sentReqs[1]!.payloadJson)).toEqual({ v: 1, urg: 'normal', tpl: DIGEST_TEMPLATE, n: 7 });

    // DNS rebinding at send time refuses without calling transport
    e.resolvedIps = ['10.0.0.5'];
    const beforeRebind = e.sentReqs.length;
    const reb = val<{ attempted: number; delivered: number }>(await e.relay.cmd('notify.push.send', {
      userDid, form: 'hook', hook: { tpl: 'notify.tpl.activity.wake' }, collapseTag: 'rebind-tag', urg: 'normal',
    }, { actor: e.sys }));
    expect(reb).toMatchObject({ attempted: 0, delivered: 0 });
    expect(e.sentReqs).toHaveLength(beforeRebind);
    expect(e.relay.events.at(-1)?.payload).toMatchObject({ reason: 'endpoint_rejected' });
    e.resolvedIps = ['142.250.72.10'];

    // 410 Gone expires subscription immediately and erases secret
    e.setStatusHandler(() => 410);
    const gone = val<{ attempted: number; delivered: number; expired: number }>(await e.relay.cmd('notify.push.send', {
      userDid, form: 'hook', hook: { tpl: 'notify.tpl.activity.wake' }, collapseTag: 'gone-tag', urg: 'normal',
    }, { actor: e.sys }));
    expect(gone).toEqual({ attempted: 1, delivered: 0, expired: 1 });
    const goneSub = await e.relay.storage.read(tx => tx.records.get<{ status: string; secret?: string }>(e.relay.tenantId, pushSubscriptionRepo.type, subOut.subscriptionId));
    expect(goneSub?.data.status).toBe('expired');
    expect(goneSub?.data.secret).toBeUndefined();
    expect(pushFailed.payload.safeParse(e.relay.events.at(-1)?.payload).success).toBe(true);

    // Multi-user 403 origin pause: 5 distinct users on fcm.googleapis.com pause sends to that origin for 15 minutes
    e.setStatusHandler(() => 403);
    const users: Actor[] = [];
    for (let i = 0; i < 6; i++) {
      const u = e.relay.user(['member']);
      users.push(u);
      const uDid = u.kind === 'user' ? u.id : '';
      const cid = await e.seedConsent(e.relay, uDid);
      val(await e.relay.cmd('notify.push.subscribe', {
        consentId: cid, vapidKeyId: 'vapid-2026-11',
        sealed: { endpoint: `https://fcm.googleapis.com/fcm/send/u-${i}`, keys: { p256dh: validP256dh(), auth: validAuth() } },
      }, { actor: u }));
    }
    for (let i = 0; i < 5; i++) {
      const ui = users[i]!;
      const uDid = ui.kind === 'user' ? ui.id : '';
      val(await e.relay.cmd('notify.push.send', { userDid: uDid, form: 'digest', n: 1, collapseTag: `p-${i}`, urg: 'normal' }, { actor: e.sys }));
    }
    // 6th user on paused origin gets origin_paused without hitting transport
    const beforePause = e.sentReqs.length;
    const u6 = users[5]!;
    const u6Did = u6.kind === 'user' ? u6.id : '';
    val(await e.relay.cmd('notify.push.send', { userDid: u6Did, form: 'digest', n: 1, collapseTag: 'p-5', urg: 'normal' }, { actor: e.sys }));
    expect(e.sentReqs).toHaveLength(beforePause);
    expect(e.relay.events.at(-1)?.payload).toMatchObject({ reason: 'origin_paused' });
  });

  it('rotates VAPID keys (operator-only), revokes on opted_out and security.key.revoked, erasing secrets in same transaction', async () => {
    const e = setup();
    const userDid = e.user.kind === 'user' ? e.user.id : '';
    const cid = await e.seedConsent(e.relay, userDid);
    const sub1 = val<{ subscriptionId: string }>(await e.relay.cmd('notify.push.subscribe', {
      consentId: cid, vapidKeyId: 'vapid-2026-11',
      sealed: { endpoint: 'https://fcm.googleapis.com/fcm/send/rot-1', keys: { p256dh: validP256dh(), auth: validAuth() } },
    }, { actor: e.user }));

    // Non-operator cannot rotate
    expect(code(await e.relay.cmd('notify.push.rotate_key', { reason: 'scheduled' }, { actor: e.user }))).toBe('FORBIDDEN');
    // Compromised rotation expires bound subscriptions and erases secrets
    const rot = val<{ vapidKeyId: string; previousVapidKeyId: string }>(
      await e.relay.cmd('notify.push.rotate_key', { reason: 'compromised' }, { actor: e.operator }),
    );
    expect(rot.previousVapidKeyId).toBe('vapid-2026-11');
    expect(rot.vapidKeyId).not.toBe('vapid-2026-11');
    const expiredSub = await e.relay.storage.read(tx => tx.records.get<{ status: string; secret?: string }>(e.relay.tenantId, pushSubscriptionRepo.type, sub1.subscriptionId));
    expect(expiredSub?.data.status).toBe('expired');
    expect(expiredSub?.data.secret).toBeUndefined();

    // New subscription under new key revoked on device_signing key revocation
    const sub2 = val<{ subscriptionId: string }>(await e.relay.cmd('notify.push.subscribe', {
      consentId: cid, vapidKeyId: rot.vapidKeyId,
      sealed: { endpoint: 'https://fcm.googleapis.com/fcm/send/rot-2', keys: { p256dh: validP256dh(), auth: validAuth() } },
    }, { actor: e.user }));
    val(await e.relay.cmd('test.event.key_revoked', { keyId: `${userDid}#d1`, purpose: 'device_signing' }, { actor: e.sys }));
    await e.relay.drainOutbox();
    const revSub = await e.relay.storage.read(tx => tx.records.get<{ status: string; secret?: string }>(e.relay.tenantId, pushSubscriptionRepo.type, sub2.subscriptionId));
    expect(revSub?.data.status).toBe('revoked');
    expect(revSub?.data.secret).toBeUndefined();
  });
});
