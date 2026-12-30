import { describe, expect, it } from 'vitest';
import { ANONYMOUS, canonicalJson, defineCommand, defineEvent, ok, sha256Hex, z, type Actor, type SignedEnvelope } from '@classrup/kernel';
import { createTestKernel, type TestKernel } from '@classrup/kernel/testing';
import { decodeBase64url, didFromPublicKey, encodeBase64url, publicKeyFromDid } from '@classrup/security';
import { consentRepo, optedOut, type VerifiedStatement } from '../opt/index.ts';
import {
  evaluateQuietHours, isCanonicalTimeZone, isQuiet, isValidTimeZone, nextQuietEnd,
  QUIET_HOURS_MIRROR_STATEMENT, quietHoursChanged, quietHoursDefinitions, quietHoursMirrorStatementSchema,
  quietHoursRelayRepo, resolveCanonicalTimeZone, validateQuietWindows,
} from './index.ts';

const enc = new TextEncoder();
interface Ident { did: string; sign(type: string, payload: unknown, seq: number, prev: string | null, at: string, deviceKeyId?: string): Promise<SignedEnvelope> }
async function makeIdent(): Promise<Ident> {
  const kp = (await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])) as CryptoKeyPair;
  const did = didFromPublicKey(new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey)));
  return {
    did,
    sign: async (type, payload, seq, prev, at, deviceKeyId) => {
      const body = { type, author: did, seq, prev, payload, createdAt: at, ...(deviceKeyId ? { ext: { signerKey: deviceKeyId } } : {}) };
      const cid = `sha256-${await sha256Hex(canonicalJson(body))}`;
      const sig = encodeBase64url(new Uint8Array(await crypto.subtle.sign('Ed25519', kp.privateKey, enc.encode(canonicalJson({ ...body, cid })))));
      return { ...body, cid, sig };
    },
  };
}
async function verify(input: unknown): Promise<VerifiedStatement> {
  const { sig, cid, ...body } = input as Record<string, unknown> & { sig: string; cid: string };
  if (cid !== `sha256-${await sha256Hex(canonicalJson(body))}`) throw new Error('cid');
  const key = await crypto.subtle.importKey('raw', publicKeyFromDid(body['author'] as string), 'Ed25519', false, ['verify']);
  if (!(await crypto.subtle.verify('Ed25519', key, decodeBase64url(sig, 64), enc.encode(canonicalJson({ ...body, cid }))))) throw new Error('sig');
  return { author: body['author'] as string, type: body['type'] as string, payload: body['payload'], cid, seq: body['seq'] as number };
}

const val = <T>(r: { ok: boolean; value?: unknown; error?: { code: string } }): T => {
  if (!r.ok) throw new Error(r.error?.code);
  return (r.value as { value: T }).value;
};
const code = (r: { ok: boolean; error?: { code: string } }) => (r.ok ? 'ok' : r.error?.code);
const ALL_DAYS = [1, 2, 3, 4, 5, 6, 7];

describe('F13.S02.M02 Quiet-hours schedule', () => {
  it('evaluates golden DST transitions (New York spring/fall/gap, Lord Howe 30m, London, Auckland, Kolkata) accurately', () => {
    // 1. America/New_York spring forward 2026-03-08: 22:00 Sat EST (03:00Z) -> 07:00 Sun EDT (11:00Z) = 8 real hours
    const ny = { enabled: true, timeZone: 'America/New_York', windows: [{ days: ALL_DAYS, start: '22:00', end: '07:00' }] };
    expect(isQuiet(Date.parse('2026-03-08T02:59:59Z'), ny)).toBe(false);
    expect(evaluateQuietHours(Date.parse('2026-03-08T03:00:00Z'), ny)).toEqual({ quiet: true, quietEndsAt: '2026-03-08T11:00:00.000Z' });
    expect(evaluateQuietHours(Date.parse('2026-03-08T06:30:00Z'), ny)).toEqual({ quiet: true, quietEndsAt: '2026-03-08T11:00:00.000Z' });
    expect(isQuiet(Date.parse('2026-03-08T11:00:00Z'), ny)).toBe(false); // end exclusive

    // 2. America/New_York fall back 2026-11-01: 22:00 Sat EDT (02:00Z) -> 07:00 Sun EST (12:00Z) = 10 real hours; both 01:30 occurrences quiet
    expect(evaluateQuietHours(Date.parse('2026-11-01T02:00:00Z'), ny)).toEqual({ quiet: true, quietEndsAt: '2026-11-01T12:00:00.000Z' });
    expect(isQuiet(Date.parse('2026-11-01T05:30:00Z'), ny)).toBe(true); // 01:30 EDT
    expect(isQuiet(Date.parse('2026-11-01T06:30:00Z'), ny)).toBe(true); // 01:30 EST
    expect(isQuiet(Date.parse('2026-11-01T12:00:00Z'), ny)).toBe(false);

    // 3. Spring-forward gap start 02:30 -> moves forward by 60m gap to 03:30 EDT (07:30Z)
    const nyGap = { enabled: true, timeZone: 'America/New_York', windows: [{ days: [7], start: '02:30', end: '04:00' }] };
    expect(isQuiet(Date.parse('2026-03-08T07:29:00Z'), nyGap)).toBe(false);
    expect(evaluateQuietHours(Date.parse('2026-03-08T07:30:00Z'), nyGap)).toEqual({ quiet: true, quietEndsAt: '2026-03-08T08:00:00.000Z' });
    // Empty gap window (02:15 -> 02:45 both shift to 03:15..03:45 or 02:30 -> 03:00 where start >= end)
    const nyEmpty = { enabled: true, timeZone: 'America/New_York', windows: [{ days: [7], start: '02:30', end: '03:00' }] };
    expect(isQuiet(Date.parse('2026-03-08T07:00:00Z'), nyEmpty)).toBe(false);
    expect(isQuiet(Date.parse('2026-03-08T07:30:00Z'), nyEmpty)).toBe(false);

    // 4. Australia/Lord_Howe 30-minute DST shift (2026-04-05 fall back +11:00 -> +10:30, 2026-10-04 spring forward +10:30 -> +11:00)
    const lh = { enabled: true, timeZone: 'Australia/Lord_Howe', windows: [{ days: ALL_DAYS, start: '22:00', end: '07:00' }] };
    // Sat 2026-04-04 22:00 +11:00 = 2026-04-04T11:00:00Z; Sun 2026-04-05 07:00 +10:30 = 2026-04-04T20:30:00Z (9.5 real hours)
    expect(nextQuietEnd(Date.parse('2026-04-04T12:00:00Z'), lh)).toBe('2026-04-04T20:30:00.000Z');
    // Sat 2026-10-03 22:00 +10:30 = 2026-10-03T11:30:00Z; Sun 2026-10-04 07:00 +11:00 = 2026-10-03T20:00:00Z (8.5 real hours)
    expect(nextQuietEnd(Date.parse('2026-10-03T12:00:00Z'), lh)).toBe('2026-10-03T20:00:00.000Z');

    // 5. Europe/London spring forward 2026-03-29 & Asia/Kolkata (no DST +05:30)
    const lon = { enabled: true, timeZone: 'Europe/London', windows: [{ days: ALL_DAYS, start: '22:00', end: '07:00' }] };
    expect(nextQuietEnd(Date.parse('2026-03-29T00:30:00Z'), lon)).toBe('2026-03-29T06:00:00.000Z');
    const kol = { enabled: true, timeZone: 'Asia/Kolkata', windows: [{ days: ALL_DAYS, start: '22:00', end: '07:00' }] };
    expect(nextQuietEnd(Date.parse('2026-06-01T18:00:00Z'), kol)).toBe('2026-06-02T01:30:00.000Z');
  });

  it('maps micro-municipality zones to canonical rule-equivalent zones and validates window rules V01..V04', () => {
    expect(isValidTimeZone('Mars/Olympus')).toBe(false);
    expect(isValidTimeZone('+05:00')).toBe(false);
    expect(resolveCanonicalTimeZone('Europe/Busingen')).toBe('Europe/Zurich');
    expect(resolveCanonicalTimeZone('America/Indiana/Tell_City')).toBe('America/Chicago');
    expect(isCanonicalTimeZone('Europe/Busingen')).toBe(false);
    expect(isCanonicalTimeZone('Europe/Zurich')).toBe(true);

    // Identical evaluation between Europe/Busingen and Europe/Zurich
    const w = [{ days: ALL_DAYS, start: '22:00', end: '07:00' }];
    for (const ts of ['2026-03-29T00:30:00Z', '2026-03-29T05:30:00Z', '2026-10-25T01:30:00Z', '2026-07-15T20:30:00Z']) {
      expect(evaluateQuietHours(Date.parse(ts), { enabled: true, timeZone: 'Europe/Busingen', windows: w }))
        .toEqual(evaluateQuietHours(Date.parse(ts), { enabled: true, timeZone: 'Europe/Zurich', windows: w }));
    }

    // Window validation errors
    expect(code(validateQuietWindows([{ days: [1], start: '22:00', end: '22:00' }]))).toBe('NOTIFY_QUIET_WINDOW_INVALID');
    expect(code(validateQuietWindows([{ days: [1], start: '22:00', end: '22:10' }]))).toBe('NOTIFY_QUIET_WINDOW_INVALID'); // < 15m
    expect(code(validateQuietWindows([{ days: [1], start: '20:00', end: '09:00' }]))).toBe('NOTIFY_QUIET_WINDOW_INVALID'); // 13h > 12h
    expect(code(validateQuietWindows([
      { days: [1], start: '22:00', end: '06:00' },
      { days: [2], start: '05:00', end: '08:00' }, // overlaps Mon overnight
    ]))).toBe('NOTIFY_QUIET_WINDOW_INVALID');
  });

  it('runs all 5 ops (set, get, evaluate, mirror, get_mirror), enforces canonical TZ, forks, multi-device chains, and consent/key cleanup', async () => {
    const user = await makeIdent();
    const vault = createTestKernel();
    const relay = createTestKernel();
    const actor: Actor = { kind: 'user', id: user.did, roles: ['member'] };
    const sys: Actor = { kind: 'system', id: 'relay:sys', roles: [] };
    const R = 'relay.example';
    const revoked = new Set<string>();

    const seedConsent = (k: TestKernel) => {
      const id = k.ids.next();
      const cmd = defineCommand({
        name: `test.consent.seed_${id.replace(/-/g, '').slice(-8)}`, module: 'F99.S01.M01', capability: 'test.consent.seed', idempotent: false,
        input: z.strictObject({}),
        handler(ctx) {
          return ctx.tx.repo(consentRepo).put(id, {
            userDid: user.did, relayId: R, channel: 'push', status: 'granted',
            privacyConsentId: 'pc-1', grantedAtClaim: ctx.clock.iso(),
            expiresAt: new Date(ctx.clock.now() + 365 * 86_400_000).toISOString(),
            statementCid: `sha256-${'c'.repeat(64)}`,
          }, { expectedRevision: 0 });
        },
      });
      k.registry.add(cmd);
      return { id, run: () => k.cmd(cmd.name, {}, { actor: sys }) };
    };

    const vdefs = quietHoursDefinitions({
      localPrincipal: () => user.did,
      signStatement: (t, p, s, prev) => user.sign(t, p, s, prev, vault.clock.iso(), `${user.did}#devA`),
      verifyStatement: verify,
    });
    const rdefs = quietHoursDefinitions({
      localPrincipal: () => 'did:key:relay',
      signStatement: (t, p, s, prev) => user.sign(t, p, s, prev, relay.clock.iso()),
      verifyStatement: verify,
      relay: {
        relayId: R,
        signAcceptance: async p => `acc:${await sha256Hex(canonicalJson(p))}`,
        isDeviceKeyActive: (_u, dk) => !revoked.has(dk),
        deviceKeyIdOf: (env) => ((env as { ext?: { signerKey?: string } }).ext?.signerKey) ?? `${user.did}#devA`,
      },
    });
    const emitOptOut = defineCommand({
      name: 'test.event.opt_out', module: 'F99.S01.M01', capability: 'test.event.emit', idempotent: false,
      input: z.strictObject({ consentId: z.string() }),
      handler(ctx, i) {
        const rec = ctx.tx.repo(consentRepo).get(i.consentId)!;
        ctx.tx.repo(consentRepo).put(i.consentId, { ...rec.data, status: 'withdrawn', withdrawnAtClaim: ctx.clock.iso(), withdrawnVia: 'settings' }, { expectedRevision: rec.revision });
        ctx.emit(optedOut, { aggregate: { type: 'channel_consent', id: i.consentId }, revision: rec.revision + 1, payload: { consentId: i.consentId, userDid: user.did, relayId: R, channel: 'push', via: 'settings' } });
        return ok(null);
      },
    });
    const emitKeyRev = defineCommand({
      name: 'test.event.key_rev', module: 'F99.S01.M01', capability: 'test.event.emit', idempotent: false,
      input: z.strictObject({ keyId: z.string() }),
      handler(ctx, i) {
        revoked.add(i.keyId);
        ctx.emit(defineEvent('security.key.revoked', 1, 'P2', z.looseObject({})), { aggregate: { type: 'key', id: i.keyId }, revision: 1, payload: { keyId: i.keyId } });
        return ok(null);
      },
    });
    vault.registry.add(...vdefs.all);
    relay.registry.add(...rdefs.all, emitOptOut, emitKeyRev);
    val(await seedConsent(vault).run());
    const relayConsent = seedConsent(relay);
    val(await relayConsent.run());

    // Vault set with Europe/Busingen queues canonical Europe/Zurich mirror & emits changed without TZ/windows
    const saved = val<{ scheduleId: string; revision: number; mirrorStates: Array<{ relayId: string; syncState: string }> }>(
      await vault.cmd('notify.quiet_hours.set', {
        enabled: true, timeZone: 'Europe/Busingen', windows: [{ days: ALL_DAYS, start: '22:00', end: '07:00' }],
      }, { actor }),
    );
    expect(saved.revision).toBe(1);
    expect(saved.mirrorStates).toEqual([{ relayId: R, syncState: 'prepared' }]);
    const vaultEv = vault.events.find(ev => ev.type === 'notify.quiet_hours.changed');
    expect(quietHoursChanged.payload.safeParse(vaultEv?.payload).success).toBe(true);
    expect(JSON.stringify(vaultEv?.payload)).not.toMatch(/Europe|22:00|07:00/);

    // Vault get & evaluate queries
    const got = val<{ schedule: { timeZone: string; revision: number } }>(await vault.ask('notify.quiet_hours.get', {}, { actor }));
    expect(got.schedule).toMatchObject({ timeZone: 'Europe/Busingen', revision: 1 });
    const evalOut = val<{ quiet: boolean; quietEndsAt?: string }>(await vault.ask('notify.quiet_hours.evaluate', {
      at: '2026-03-08T06:30:00.000Z',
      schedule: { enabled: true, timeZone: 'America/New_York', windows: [{ days: ALL_DAYS, start: '22:00', end: '07:00' }] },
    }, { actor }));
    expect(evalOut).toEqual({ quiet: true, quietEndsAt: '2026-03-08T11:00:00.000Z' });

    // Synced statement has canonical zone Europe/Zurich
    const [syncEntry] = await vault.storage.read(tx => tx.sync.list({}));
    const mirrorPayload = quietHoursMirrorStatementSchema.parse((await verify(syncEntry!.envelope)).payload);
    expect(mirrorPayload.timeZone).toBe('Europe/Zurich');

    // Non-canonical TZ directly submitted to relay mirror is refused with NOTIFY_QUIET_TZ_UNKNOWN
    const badMirror = await user.sign(QUIET_HOURS_MIRROR_STATEMENT, { ...mirrorPayload, timeZone: 'Europe/Busingen' }, 1, null, relay.clock.iso(), `${user.did}#devA`);
    expect(code(await relay.cmd('notify.quiet_hours.mirror', { statement: badMirror }, { actor }))).toBe('NOTIFY_QUIET_TZ_UNKNOWN');

    // Valid mirror applied on relay with acceptance signature
    const applied = val<{ outcome: string; effectiveDeviceKeyId: string; acceptance?: { cid: string; sig: string } }>(
      await relay.cmd('notify.quiet_hours.mirror', { statement: syncEntry!.envelope }, { actor }),
    );
    expect(applied.outcome).toBe('applied');
    expect(applied.effectiveDeviceKeyId).toBe(`${user.did}#devA`);
    expect(applied.acceptance?.cid).toBe(syncEntry!.envelope.cid);

    // Replay same statement returns stale without acceptance
    const replayed = val<{ outcome: string; acceptance?: unknown }>(
      await relay.cmd('notify.quiet_hours.mirror', { statement: syncEntry!.envelope }, { actor }),
    );
    expect(replayed.outcome).toBe('stale');
    expect(replayed.acceptance).toBeUndefined();

    // Fork (same seq 1, different content/cid) refused with CONFLICT_STATE naming currentCid
    const forked = await user.sign(QUIET_HOURS_MIRROR_STATEMENT, { ...mirrorPayload, enabled: false }, 1, null, relay.clock.iso(), `${user.did}#devA`);
    const forkRes = await relay.cmd('notify.quiet_hours.mirror', { statement: forked }, { actor });
    expect(code(forkRes)).toBe('CONFLICT_STATE');
    expect((forkRes as { error?: { params?: { currentCid?: string } } }).error?.params?.currentCid).toBe(syncEntry!.envelope.cid);

    // Second device devB becomes effective when accepted later; revoking devB falls back to devA
    relay.clock.advance(5_000);
    const devBStmt = await user.sign(QUIET_HOURS_MIRROR_STATEMENT, { ...mirrorPayload, timeZone: 'America/New_York' }, 1, null, relay.clock.iso(), `${user.did}#devB`);
    val(await relay.cmd('notify.quiet_hours.mirror', { statement: devBStmt }, { actor }));
    const gm1 = val<{ effectiveDeviceKeyId: string; chains: unknown[] }>(await relay.ask('notify.quiet_hours.get_mirror', {}, { actor }));
    expect(gm1.effectiveDeviceKeyId).toBe(`${user.did}#devB`);
    expect(gm1.chains).toHaveLength(2);
    expect(code(await relay.ask('notify.quiet_hours.get_mirror', {}, { actor: ANONYMOUS }))).toBe('UNAUTHENTICATED');

    val(await relay.cmd('test.event.key_rev', { keyId: `${user.did}#devB` }, { actor: sys }));
    await relay.drainOutbox();
    const gm2 = val<{ effectiveDeviceKeyId: string }>(await relay.ask('notify.quiet_hours.get_mirror', {}, { actor }));
    expect(gm2.effectiveDeviceKeyId).toBe(`${user.did}#devA`);

    // Opting out last consent deletes all relay mirror rows
    val(await relay.cmd('test.event.opt_out', { consentId: relayConsent.id }, { actor: sys }));
    await relay.drainOutbox();
    const remaining = await relay.storage.read(tx => tx.records.query({ tenant: relay.tenantId, type: quietHoursRelayRepo.type, filters: [], orderSlot: 0, dir: 'asc', limit: 20 }));
    expect(remaining).toEqual([]);
  });
});
