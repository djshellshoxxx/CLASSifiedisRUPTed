import { describe, expect, it } from 'vitest';
import { ANONYMOUS, defineCommand, ok, z, type Actor } from '@classrup/kernel';
import { createTestKernel, type TestKernel } from '@classrup/kernel/testing';
import { encodeBase64url } from '@classrup/security';
import { consentRepo, optedOut } from '../../preferences/opt/index.ts';
import {
  emailAddressRepo, emailBounced, emailDefinitions, emailDeliveryRepo, emailSent, emailTargetRepo,
  MAX_EMAILS_PER_ADDRESS_PER_DAY, normalizeAndValidateEmail, VERIFY_TOKEN_TTL_MS,
  type OutgoingEmailMessage,
} from './index.ts';

const val = <T>(r: { ok: boolean; value?: unknown; error?: { code: string } }): T => {
  if (!r.ok) throw new Error(r.error?.code);
  return (r.value as { value: T }).value;
};
const code = (r: { ok: boolean; error?: { code: string } }) => (r.ok ? 'ok' : r.error?.code);

interface Env {
  vault: TestKernel;
  relay: TestKernel;
  user: Actor;
  other: Actor;
  sys: Actor;
  sent: OutgoingEmailMessage[];
  withdrawnConsents: string[];
  deletionPending: boolean;
  seedConsent(k: TestKernel, userDid: string, consentId?: string): Promise<string>;
}

function setup(): Env {
  const vault = createTestKernel();
  const relay = createTestKernel();
  const user = vault.actor;
  const userDid = user.kind === 'user' ? user.id : '';
  const other = relay.user(['member']);
  const sys: Actor = { kind: 'system', id: 'relay:gate', roles: [] };
  const sent: OutgoingEmailMessage[] = [];
  const withdrawnConsents: string[] = [];
  let msgSeq = 0;

  const env: Env = {
    vault, relay, user, other, sys, sent, withdrawnConsents, deletionPending: false,
    seedConsent: async (k, did, consentId) => {
      const id = consentId ?? k.ids.next();
      const seed = defineCommand({
        name: `test.consent.email_${id.replace(/-/g, '').slice(-8)}`, module: 'F99.S01.M01', capability: 'test.consent.seed', idempotent: false,
        input: z.strictObject({}),
        handler(ctx) {
          return ctx.tx.repo(consentRepo).put(id, {
            userDid: did, relayId: 'relay.example', channel: 'email', status: 'granted',
            privacyConsentId: 'pc-email', grantedAtClaim: ctx.clock.iso(),
            expiresAt: new Date(ctx.clock.now() + 365 * 86_400_000).toISOString(),
            statementCid: `sha256-${'b'.repeat(64)}`,
          }, { expectedRevision: 0 });
        },
      });
      k.registry.add(seed);
      val(await k.cmd(seed.name, {}, { actor: sys }));
      return id;
    },
  };

  const rdefs = emailDefinitions({
    localPrincipal: () => 'did:key:relay',
    relay: {
      relayId: 'relay.example',
      mailDomain: 'mail.relay.example',
      appOrigin: 'https://app.example/',
      transport: {
        send: async msg => {
          sent.push(msg);
          msgSeq++;
          return { accepted: true, messageId: `<msg-${msgSeq}@mail.relay.example>` };
        },
      },
      addressHashKey: new Uint8Array(32).fill(11),
      verpKey: new Uint8Array(32).fill(22),
      storageCipher: {
        seal: async (text, id) => `enc:${id}:${encodeBase64url(new TextEncoder().encode(text))}`,
        open: async (ct, id) => new TextDecoder().decode(Uint8Array.from(atob(ct.slice(`enc:${id}:`.length).replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0))),
      },
      randomBytes: n => crypto.getRandomValues(new Uint8Array(n)),
      unsubscribeUrlFor: async (_ctx, consentId) => ok({ url: `https://relay.example/u/${consentId}.unsub-token-12345`, token: 'unsub-token-12345' }),
      withdrawConsent: async (_ctx, consentId) => { withdrawnConsents.push(consentId); return ok({ consentId }); },
      verifyWebhookSignature: r => r.providerSignature === 'valid-webhook-sig',
      isConfiguredFeedbackSource: r => r.providerSignature === 'fbl-trusted',
    },
  });

  const vdefs = emailDefinitions({
    localPrincipal: () => userDid,
    vault: {
      privacy: { check: () => ({ granted: true, consentId: 'pc-email' }) },
      defaultLocale: () => 'en-CA',
      isDeletionPending: () => env.deletionPending,
      submitAdd: async (_relayId, req) => {
        const res = await relay.cmd('notify.email.add', req, { actor: user });
        if (!res.ok) throw res.error;
        return (res.value as { value: { emailAddressId: string; status: 'unverified'; maskedAddress: string; verifyExpiresAt: string } }).value;
      },
      queueRelayRemove: async (_relayId, emailAddressId) => {
        await relay.cmd('notify.email.remove', { emailAddressId }, { actor: user });
        return 'done';
      },
      fetchRelayStatus: async () => {
        const out = val<{ emailAddressId?: string; status: 'unverified' | 'verified' | 'bouncing' | 'removed' }>(
          await relay.ask('notify.email.get_mine', {}, { actor: user }),
        );
        return out;
      },
    },
  });

  const emitOptedOut = defineCommand({
    name: 'test.event.email_opted_out', module: 'F99.S01.M01', capability: 'test.event.emit', idempotent: false,
    input: z.strictObject({ consentId: z.string(), userDid: z.string() }),
    handler(ctx, i) {
      ctx.emit(optedOut, { aggregate: { type: 'channel_consent', id: i.consentId }, revision: 2, payload: { consentId: i.consentId, userDid: i.userDid, relayId: 'relay.example', channel: 'email', via: 'settings' } });
      return ok(null);
    },
  });

  vault.registry.add(...vdefs.all, emitOptedOut);
  relay.registry.add(...rdefs.all, emitOptedOut);
  return env;
}

describe('F13.S01.M02 Email delivery', () => {
  it('validates syntax, rejects disposable/reserved domains, and punycode-normalizes IDN addresses', () => {
    expect(normalizeAndValidateEmail('alex@example.org')).toMatchObject({ ok: true, value: { normalized: 'alex@example.org' } });
    expect(normalizeAndValidateEmail('alex@münchen.de')).toMatchObject({ ok: true, value: { normalized: 'alex@xn--mnchen-3ya.de' } });
    for (const bad of ['bad', 'a b@example.org', 'Alex <a@example.org>', 'a@localhost', 'a@host.local', 'a@mailinator.com', `${'a'.repeat(65)}@example.org`]) {
      const r = normalizeAndValidateEmail(bad);
      expect(r.ok ? 'ok' : r.error.code, bad).toBe('NOTIFY_EMAIL_ADDRESS_INVALID');
    }
  });

  it('enforces explicit opt-in verification (24h token), content-free templates, RFC 8058 one-click unsubscribe, and VERP return path', async () => {
    const e = setup();
    const userDid = e.user.kind === 'user' ? e.user.id : '';
    const consentId = await e.seedConsent(e.vault, userDid);
    await e.seedConsent(e.relay, userDid, consentId);

    const enabled = val<{ emailTargetId: string; emailAddressId: string; status: string; maskedAddress: string }>(
      await e.vault.cmd('notify.email.enable', { relayId: 'relay.example', address: 'alex@example.org' }, { actor: e.user }),
    );
    expect(enabled).toMatchObject({ status: 'unverified', maskedAddress: 'a***@example.org' });
    expect(e.sent).toHaveLength(1);
    expect(e.sent[0]!.kind).toBe('verify');
    const verifyToken = e.sent[0]!.verifyUrl!.split('/').pop()!;

    // Relay never exposes cleartext address in storage or get_mine
    const relayRow = await e.relay.storage.read(tx => tx.records.get(e.relay.tenantId, emailAddressRepo.type, enabled.emailAddressId));
    expect(JSON.stringify(relayRow)).not.toContain('alex@example.org');
    const mine = val<{ maskedAddress: string; status: string }>(await e.relay.ask('notify.email.get_mine', {}, { actor: e.user }));
    expect(mine).toMatchObject({ maskedAddress: 'a***@example.org', status: 'unverified' });

    // Sending BEFORE verification is refused with NOTIFY_EMAIL_NOT_DELIVERABLE
    expect(code(await e.relay.cmd('notify.email.send', { userDid, kind: 'notice', dispatchRef: 'd-pre' }, { actor: e.sys }))).toBe('NOTIFY_EMAIL_NOT_DELIVERABLE');

    // Wrong token -> NOT_FOUND
    expect(code(await e.relay.cmd('notify.email.verify', { token: 'unknown-token' }, { actor: ANONYMOUS }))).toBe('NOT_FOUND');

    // Valid verification transitions unverified -> verified (and double-click is idempotent)
    expect(val(await e.relay.cmd('notify.email.verify', { token: verifyToken }, { actor: ANONYMOUS }))).toEqual({ emailAddressId: enabled.emailAddressId, status: 'verified' });
    expect(val(await e.relay.cmd('notify.email.verify', { token: verifyToken }, { actor: ANONYMOUS }))).toEqual({ emailAddressId: enabled.emailAddressId, status: 'verified' });

    // Sync status reflects verified in vault
    const synced = val<{ status: string; changed: boolean }>(await e.vault.cmd('notify.email.sync_status', { relayId: 'relay.example' }, { actor: e.user }));
    expect(synced).toEqual({ emailTargetId: enabled.emailTargetId, status: 'verified', changed: true });

    // Send generic content-free notice with RFC 8058 List-Unsubscribe + VERP Return-Path
    const sentOut = val<{ deliveryId: string; status: string }>(
      await e.relay.cmd('notify.email.send', { userDid, kind: 'notice', dispatchRef: 'd-1' }, { actor: e.sys }),
    );
    expect(sentOut.status).toBe('sent');
    const msg = e.sent[1]!;
    expect(msg.templateKey).toBe('notify.tpl.email.notice');
    expect(msg.listUnsubscribe).toBe(`<https://relay.example/u/${consentId}.unsub-token-12345>`);
    expect(msg.listUnsubscribePost).toBe('List-Unsubscribe=One-Click');
    expect(msg.returnPath).toMatch(/^bounce\+.+\..{16}@mail\.relay\.example$/);
    // Delivery record and sent event hold zero cleartext address
    const delRow = await e.relay.storage.read(tx => tx.records.get(e.relay.tenantId, emailDeliveryRepo.type, sentOut.deliveryId));
    expect(JSON.stringify([delRow, e.relay.events])).not.toContain('alex@example.org');
    expect(emailSent.payload.safeParse(e.relay.events.at(-1)?.payload).success).toBe(true);

    // Duplicate dispatchRef within 10 min does not send a second email
    const dup = val<{ deliveryId: string }>(await e.relay.cmd('notify.email.send', { userDid, kind: 'notice', dispatchRef: 'd-1' }, { actor: e.sys }));
    expect(dup.deliveryId).toBe(sentOut.deliveryId);
    expect(e.sent).toHaveLength(2);

    // Expired verification token returns EXPIRED
    const u2 = e.relay.user(['member']);
    const u2Did = u2.kind === 'user' ? u2.id : '';
    const c2 = await e.seedConsent(e.relay, u2Did);
    val(await e.relay.cmd('notify.email.add', { consentId: c2, sealed: { address: 'late@example.org', locale: 'en' } }, { actor: u2 }));
    const lateToken = e.sent.at(-1)!.verifyUrl!.split('/').pop()!;
    e.relay.clock.advance(VERIFY_TOKEN_TTL_MS + 1000);
    expect(code(await e.relay.cmd('notify.email.verify', { token: lateToken }, { actor: ANONYMOUS }))).toBe('EXPIRED');
  });

  it('authenticates bounce reports (refusing forged DSNs), enforces hard-bounce suppression, turns complaints into withdrawal, and erases on remove/opted_out', async () => {
    const e = setup();
    const userDid = e.user.kind === 'user' ? e.user.id : '';
    const consentId = await e.seedConsent(e.vault, userDid);
    await e.seedConsent(e.relay, userDid, consentId);

    const enabled = val<{ emailTargetId: string; emailAddressId: string }>(
      await e.vault.cmd('notify.email.enable', { relayId: 'relay.example', address: 'member@example.org' }, { actor: e.user }),
    );
    const verifyToken = e.sent[0]!.verifyUrl!.split('/').pop()!;
    val(await e.relay.cmd('notify.email.verify', { token: verifyToken }, { actor: ANONYMOUS }));
    val(await e.vault.cmd('notify.email.sync_status', { relayId: 'relay.example' }, { actor: e.user }));

    const d1 = val<{ deliveryId: string }>(await e.relay.cmd('notify.email.send', { userDid, kind: 'notice', dispatchRef: 'b-1' }, { actor: e.sys }));
    const d2 = val<{ deliveryId: string }>(await e.relay.cmd('notify.email.send', { userDid, kind: 'notice', dispatchRef: 'b-2' }, { actor: e.sys }));
    const del1 = (await e.relay.storage.read(tx => tx.records.get<{ verpTag: string; transportMessageId: string }>(e.relay.tenantId, emailDeliveryRepo.type, d1.deliveryId)))!.data;
    const del2 = (await e.relay.storage.read(tx => tx.records.get<{ verpTag: string; transportMessageId: string }>(e.relay.tenantId, emailDeliveryRepo.type, d2.deliveryId)))!.data;

    // Forged DSN (wrong VERP tag) & unverified webhook rejected with NOTIFY_EMAIL_REPORT_UNVERIFIED
    expect(code(await e.relay.cmd('notify.email.report_bounce', {
      transportMessageId: del1.transportMessageId, verpTag: 'forged-tag-00000', kind: 'hard', source: 'dsn',
    }, { actor: e.sys }))).toBe('NOTIFY_EMAIL_REPORT_UNVERIFIED');
    expect(code(await e.relay.cmd('notify.email.report_bounce', {
      transportMessageId: del1.transportMessageId, kind: 'hard', source: 'provider_webhook', providerSignature: 'bad-sig',
    }, { actor: e.sys }))).toBe('NOTIFY_EMAIL_REPORT_UNVERIFIED');

    // First authenticated hard DSN bounce increments counter, stays verified
    const b1 = val<{ addressStatus: string }>(await e.relay.cmd('notify.email.report_bounce', {
      transportMessageId: del1.transportMessageId, verpTag: del1.verpTag, kind: 'hard', source: 'dsn',
    }, { actor: e.sys }));
    expect(b1.addressStatus).toBe('verified');

    // Second authenticated hard DSN bounce within 72h transitions verified -> bouncing (suppresses sends!)
    const b2 = val<{ addressStatus: string }>(await e.relay.cmd('notify.email.report_bounce', {
      transportMessageId: del2.transportMessageId, verpTag: del2.verpTag, kind: 'hard', source: 'dsn',
    }, { actor: e.sys }));
    expect(b2.addressStatus).toBe('bouncing');
    expect(code(await e.relay.cmd('notify.email.send', { userDid, kind: 'notice', dispatchRef: 'b-3' }, { actor: e.sys }))).toBe('NOTIFY_EMAIL_NOT_DELIVERABLE');

    // Vault sync_status discovers bouncing and emits vault-local notify.email.bounced
    const syncOut = val<{ status: string; changed: boolean }>(await e.vault.cmd('notify.email.sync_status', { relayId: 'relay.example' }, { actor: e.user }));
    expect(syncOut).toMatchObject({ status: 'bouncing', changed: true });
    const vaultBounce = e.vault.events.find(ev => ev.type === 'notify.email.bounced');
    expect(emailBounced.payload.safeParse(vaultBounce?.payload).success).toBe(true);
    expect((vaultBounce?.payload as { origin: string }).origin).toBe('vault');

    // get_local reflects paused state derived from pending deletion
    e.deletionPending = true;
    const local = val<{ items: Array<{ paused: boolean; maskedAddress: string }> }>(
      await e.vault.ask('notify.email.get_local', {}, { actor: e.user }),
    );
    expect(local.items[0]).toMatchObject({ paused: true, maskedAddress: 'm***@example.org' });

    // Verified feedback-loop complaint withdraws consent & erases addressCipher + locale (PRV-10)
    const d3User = e.relay.user(['member']);
    const d3Did = d3User.kind === 'user' ? d3User.id : '';
    const c3 = await e.seedConsent(e.relay, d3Did);
    const added3 = val<{ emailAddressId: string }>(await e.relay.cmd('notify.email.add', { consentId: c3, sealed: { address: 'comp@example.org', locale: 'en' } }, { actor: d3User }));
    val(await e.relay.cmd('notify.email.verify', { token: e.sent.at(-1)!.verifyUrl!.split('/').pop()! }, { actor: ANONYMOUS }));
    const sent3 = val<{ deliveryId: string }>(await e.relay.cmd('notify.email.send', { userDid: d3Did, kind: 'notice', dispatchRef: 'c-1' }, { actor: e.sys }));
    const del3 = (await e.relay.storage.read(tx => tx.records.get<{ transportMessageId: string }>(e.relay.tenantId, emailDeliveryRepo.type, sent3.deliveryId)))!.data;
    const compOut = val<{ addressStatus: string }>(await e.relay.cmd('notify.email.report_bounce', {
      transportMessageId: del3.transportMessageId, kind: 'complaint', source: 'feedback_loop', providerSignature: 'fbl-trusted',
    }, { actor: e.sys }));
    expect(compOut.addressStatus).toBe('removed');
    expect(e.withdrawnConsents).toContain(c3);
    const erased3 = await e.relay.storage.read(tx => tx.records.get<{ status: string; addressCipher?: string; locale?: string }>(e.relay.tenantId, emailAddressRepo.type, added3.emailAddressId));
    expect(erased3?.data.addressCipher).toBeUndefined();
    expect(erased3?.data.locale).toBeUndefined();

    // Disable removes vault target and erases relay copy
    val(await e.vault.cmd('notify.email.disable', { emailTargetId: enabled.emailTargetId, expectedRevision: 3 }, { actor: e.user }));
    const targetAfter = await e.vault.storage.read(tx => tx.records.get<{ status: string }>(e.vault.tenantId, emailTargetRepo.type, enabled.emailTargetId));
    expect(targetAfter?.data.status).toBe('removed');
    const addrAfter = await e.relay.storage.read(tx => tx.records.get<{ status: string; addressCipher?: string; locale?: string }>(e.relay.tenantId, emailAddressRepo.type, enabled.emailAddressId));
    expect(addrAfter?.data.status).toBe('removed');
    expect(addrAfter?.data.addressCipher).toBeUndefined();
    expect(addrAfter?.data.locale).toBeUndefined();

    // Daily send cap of 20 emails per address enforced
    const uCap = e.relay.user(['member']);
    const uCapDid = uCap.kind === 'user' ? uCap.id : '';
    const cCap = await e.seedConsent(e.relay, uCapDid);
    val(await e.relay.cmd('notify.email.add', { consentId: cCap, sealed: { address: 'cap@example.org', locale: 'en' } }, { actor: uCap }));
    val(await e.relay.cmd('notify.email.verify', { token: e.sent.at(-1)!.verifyUrl!.split('/').pop()! }, { actor: ANONYMOUS }));
    for (let i = 0; i < MAX_EMAILS_PER_ADDRESS_PER_DAY; i++) {
      expect(code(await e.relay.cmd('notify.email.send', { userDid: uCapDid, kind: 'notice', dispatchRef: `cap-${i}` }, { actor: e.sys }))).toBe('ok');
    }
    expect(code(await e.relay.cmd('notify.email.send', { userDid: uCapDid, kind: 'notice', dispatchRef: 'cap-21' }, { actor: e.sys }))).toBe('NOTIFY_EMAIL_NOT_DELIVERABLE');
  });
});
