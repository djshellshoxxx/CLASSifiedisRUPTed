import { describe, expect, it } from 'vitest';
import { defineCommand } from '@classrup/kernel';
import { createTestKernel, testDid } from '@classrup/kernel/testing';
import { z } from '@classrup/kernel';
import {
  LOCATION_SHARE_REVOKE_STATEMENT_TYPE,
  LOCATION_SHARE_STATEMENT_TYPE,
  locationDefinitions,
  locationShareKeyRepo,
  locationShareRepo,
  sweepExpiredLocationShares,
  type AcceptedLocationRecord,
  type LocationShareView,
  type LocationView,
} from './index.ts';

const PEER_Q = testDid('peerQ');
const PEER_R = testDid('peerR');
const PEER_BLOCKED = testDid('peerBlocked');
const MEETUP_1 = '0195aaaa-0000-7000-8000-000000000201';
const MEETUP_2 = '0195aaaa-0000-7000-8000-000000000202';
const SHARE_IN_1 = '0195aaaa-0000-7000-8000-000000000301';
const SHARE_IN_2 = '0195aaaa-0000-7000-8000-000000000302';

function val<T>(res: { ok: boolean; value?: { value: unknown }; error?: unknown }): T {
  if (!res.ok) throw new Error(JSON.stringify(res.error));
  return res.value!.value as T;
}
const code = (res: { ok: boolean; error?: { code: string } }) => (res.ok ? 'ok' : res.error?.code);

function fixture(opts: { consent?: boolean; records?: Map<string, AcceptedLocationRecord> } = {}) {
  const k = createTestKernel({ start: '2026-11-04T10:00:00.000Z' });
  const principal = k.actor.kind === 'user' ? k.actor.id : '';
  let hasConsent = opts.consent ?? true;
  const records = opts.records ?? new Map<string, AcceptedLocationRecord>();
  const defs = locationDefinitions({
    localPrincipal: () => principal,
    checkPreciseConsent: () => hasConsent,
    isBlockedEither: (_a, b) => b === PEER_BLOCKED,
    loadAcceptedRecord: (cid) => records.get(cid),
  });
  const sweepCmd = defineCommand({
    name: 'test.location_share.sweep',
    module: 'F06.S02.M02',
    capability: 'discovery.location_share.revoke',
    idempotent: false,
    input: z.strictObject({}),
    handler(ctx) {
      return sweepExpiredLocationShares(ctx.tx, ctx);
    },
  });
  k.registry.add(...defs.allWithShares, sweepCmd);
  const call = { actor: k.actor, tenantId: principal };
  return {
    k,
    principal,
    call,
    records,
    setConsent(v: boolean) { hasConsent = v; },
  };
}

describe('F06.S02.M02 canonical location settings and crypto-shredded location shares', () => {
  it('supports canonical location_setting.set_home / clear_home with consent check and confirmFrequentChange guard', async () => {
    const f = fixture({ consent: false });

    // GPS-once requires location_precise consent (V08).
    expect(code(await f.k.cmd('discovery.location_setting.set_home', {
      cell5: 'u4pru',
      publicLevel: 'L1',
      entryMode: 'device_gps_once',
      fromGpsOnce: true,
    }, f.call))).toBe('PRECONDITION_FAILED');

    f.setConsent(true);
    const created = val<LocationView>(await f.k.cmd('discovery.location_setting.set_home', {
      cell5: 'u4pru',
      publicLevel: 'L1',
      entryMode: 'device_gps_once',
      fromGpsOnce: true,
    }, f.call));
    expect(created).toMatchObject({ publicLevel: 'L1', publicCell: 'u4pr', revision: 1 });
    expect(created).not.toHaveProperty('homeCell5');

    // Rejects address/coordinate fields and 6-char cells.
    expect(code(await f.k.cmd('discovery.location_setting.set_home', {
      cell5: 'u4pruy',
      publicLevel: 'L2',
      entryMode: 'map_tile',
      expectedRevision: 1,
    }, f.call))).toBe('DISCOVERY_PRECISION_FORBIDDEN');
    expect(code(await f.k.cmd('discovery.location_setting.set_home', {
      cell5: 'c2b2q',
      publicLevel: 'L2',
      entryMode: 'map_tile',
      address: '123 Secret St',
      expectedRevision: 1,
    }, f.call))).toBe('VALIDATION_FAILED');

    // 4th home change within 24h requires confirmFrequentChange: true (V02).
    f.k.clock.advance(1000);
    expect(code(await f.k.cmd('discovery.location_setting.set_home', { cell5: 'c2b2q', publicLevel: 'L2', entryMode: 'map_tile', expectedRevision: 1 }, f.call))).toBe('ok');
    f.k.clock.advance(1000);
    expect(code(await f.k.cmd('discovery.location_setting.set_home', { cell5: 'dr5ru', publicLevel: 'L2', entryMode: 'map_tile', expectedRevision: 2 }, f.call))).toBe('ok');
    f.k.clock.advance(1000);
    expect(code(await f.k.cmd('discovery.location_setting.set_home', { cell5: 's0000', publicLevel: 'L2', entryMode: 'map_tile', expectedRevision: 3 }, f.call))).toBe('DISCOVERY_HOME_CHANGE_CONFIRM_REQUIRED');
    const confirmed = val<LocationView>(await f.k.cmd('discovery.location_setting.set_home', {
      cell5: 's0000',
      publicLevel: 'L2',
      entryMode: 'map_tile',
      confirmFrequentChange: true,
      expectedRevision: 3,
    }, f.call));
    expect(confirmed).toMatchObject({ publicLevel: 'L2', publicCell: 's0000', revision: 4 });

    // Clear home via canonical command.
    const cleared = val<LocationView>(await f.k.cmd('discovery.location_setting.clear_home', { expectedRevision: 4 }, f.call));
    expect(cleared).toMatchObject({ publicLevel: 'L0', revision: 5 });
    expect(cleared).not.toHaveProperty('publicCell');
  });

  it('grants encrypted L3/L4 shares, hides coordinates from raw storage & events, and crypto-shreds on revoke and expiry', async () => {
    const f = fixture({ consent: false });

    // Without location_precise consent, grant fails closed.
    expect(code(await f.k.cmd('discovery.location_share.grant', {
      recipientDid: PEER_Q,
      precision: 'L4',
      ttlMs: 7_200_000,
      source: 'gps_once',
      position: { lat: 57.649113, lon: 10.407442 },
    }, f.call))).toBe('PRECONDITION_FAILED');

    f.setConsent(true);

    // Reject blocked party, self, invalid TTL, and invalid coords.
    expect(code(await f.k.cmd('discovery.location_share.grant', {
      recipientDid: PEER_BLOCKED,
      precision: 'L3',
      ttlMs: 3_600_000,
      source: 'map_point',
      cell6: 'u4pruy',
    }, f.call))).toBe('BLOCKED_PARTY');
    expect(code(await f.k.cmd('discovery.location_share.grant', {
      recipientDid: f.principal,
      precision: 'L3',
      ttlMs: 3_600_000,
      source: 'map_point',
      cell6: 'u4pruy',
    }, f.call))).toBe('BLOCKED_PARTY');
    expect(code(await f.k.cmd('discovery.location_share.grant', {
      recipientDid: PEER_Q,
      precision: 'L3',
      ttlMs: 1_200_000, // 20 min not in allowed set
      source: 'map_point',
      cell6: 'u4pruy',
    }, f.call))).toBe('DISCOVERY_SHARE_TTL_INVALID');
    expect(code(await f.k.cmd('discovery.location_share.grant', {
      recipientDid: PEER_Q,
      precision: 'L4',
      ttlMs: 90_000_000, // 25 h > 24 h
      source: 'gps_once',
      position: { lat: 57.64911, lon: 10.40744 },
    }, f.call))).toBe('DISCOVERY_SHARE_TTL_INVALID');
    expect(code(await f.k.cmd('discovery.location_share.grant', {
      recipientDid: PEER_Q,
      precision: 'L4',
      ttlMs: 3_600_000,
      source: 'gps_once',
      position: { lat: 95, lon: 10 },
    }, f.call))).toBe('DISCOVERY_COORD_INVALID');

    // Grant L4 share: stored encrypted under per-share key, rounded to 5 decimals on decrypt, absent from events & raw record.
    const granted = val<{ shareId: string; effectiveExpiresAt: string; syncState: string; statement: { type: string } }>(
      await f.k.cmd('discovery.location_share.grant', {
        recipientDid: PEER_Q,
        contextRef: { type: 'meetup', id: MEETUP_1 },
        precision: 'L4',
        ttlMs: 7_200_000,
        source: 'gps_once',
        position: { lat: 57.649114, lon: 10.407446 },
      }, f.call),
    );
    expect(granted.syncState).toBe('local_committed');
    expect(granted.statement.type).toBe(LOCATION_SHARE_STATEMENT_TYPE);

    const rawRow = await f.k.storage.read((tx) => tx.records.get(f.principal, locationShareRepo.type, granted.shareId));
    expect(JSON.stringify(rawRow)).not.toContain('57.64911');
    expect(JSON.stringify(rawRow)).not.toContain('10.40745');
    expect(JSON.stringify(f.k.events)).not.toContain('57.64911');

    // Duplicate active share for same recipient & context rejected.
    expect(code(await f.k.cmd('discovery.location_share.grant', {
      recipientDid: PEER_Q,
      contextRef: { type: 'meetup', id: MEETUP_1 },
      precision: 'L3',
      ttlMs: 3_600_000,
      source: 'map_point',
      cell6: 'u4pruy',
    }, f.call))).toBe('DISCOVERY_SHARE_LIMIT');

    // Active share decrypts cleanly in location_share.list.
    const listed1 = val<{ items: LocationShareView[] }>(await f.k.ask('discovery.location_share.list', { status: 'active' }, f.call));
    expect(listed1.items).toHaveLength(1);
    expect(listed1.items[0]!.position).toEqual({ lat: 57.64911, lon: 10.40745 });
    expect(listed1.items[0]!.remainingMs).toBe(7_200_000);

    // Revoke crypto-shreds per-share key and ciphertext atomically.
    const revoked = val<{ shareId: string; revision: number; statement: { type: string } }>(
      await f.k.cmd('discovery.location_share.revoke', { shareId: granted.shareId, expectedRevision: 1 }, f.call),
    );
    expect(revoked.revision).toBe(2);
    expect(revoked.statement.type).toBe(LOCATION_SHARE_REVOKE_STATEMENT_TYPE);
    const keyAfter = await f.k.storage.read((tx) => tx.records.get(f.principal, locationShareKeyRepo.type, `share-key:${granted.shareId}`));
    expect(keyAfter).toBeUndefined();
    const rowAfter = await f.k.storage.read((tx) => tx.records.get(f.principal, locationShareRepo.type, granted.shareId));
    expect(rowAfter?.data).not.toHaveProperty('positionCiphertext');
    expect(rowAfter?.data).not.toHaveProperty('shareKeyId');

    // Grant L3 share and advance past expiry: list hides cell6 immediately and sweep shreds key.
    const l3 = val<{ shareId: string }>(await f.k.cmd('discovery.location_share.grant', {
      recipientDid: PEER_R,
      contextRef: { type: 'meetup', id: MEETUP_2 },
      precision: 'L3',
      ttlMs: 900_000,
      source: 'map_point',
      cell6: 'u4pruy',
    }, f.call));
    f.k.clock.advance(900_001);
    const afterExp = val<{ items: LocationShareView[] }>(await f.k.ask('discovery.location_share.list', { direction: 'outgoing', status: 'ended' }, f.call));
    const expView = afterExp.items.find((i) => i.shareId === l3.shareId);
    expect(expView?.status).toBe('expired');
    expect(expView?.remainingMs).toBe(0);
    expect(expView?.cell6).toBeUndefined();
    expect(val<number>(await f.k.cmd('test.location_share.sweep', {}, f.call))).toBe(1);
    expect(await f.k.storage.read((tx) => tx.records.get(f.principal, locationShareKeyRepo.type, `share-key:${l3.shareId}`))).toBeUndefined();
  });

  it('handles incoming receive & receive_revoke: clamping 5d expiry, pre-grant pending revoke markers, replay blocking, and signer checks', async () => {
    const records = new Map<string, AcceptedLocationRecord>();
    const f = fixture({ records });

    // Bad signature / unaccepted record refused.
    records.set('rec-bad-sig', {
      accepted: true,
      signatureValid: false,
      type: LOCATION_SHARE_STATEMENT_TYPE,
      author: PEER_Q,
      cid: 'cid-bad-sig',
      payload: {},
    });
    expect(code(await f.k.cmd('discovery.location_share.receive', { recordCid: 'rec-bad-sig' }, f.call))).toBe('DISCOVERY_SHARE_SIGNATURE_INVALID');

    // Claimed issuedAt 11 minutes in the future refused (V09).
    records.set('rec-future', {
      accepted: true,
      signatureValid: true,
      type: LOCATION_SHARE_STATEMENT_TYPE,
      author: PEER_Q,
      cid: 'cid-future',
      payload: {
        shareId: SHARE_IN_1,
        sharerDid: PEER_Q,
        recipientDid: f.principal,
        precision: 'L3',
        cell6: 'u4pruy',
        claimedIssuedAt: '2026-11-04T10:11:00.000Z',
        claimedExpiresAt: '2026-11-04T12:00:00.000Z',
      },
    });
    expect(code(await f.k.cmd('discovery.location_share.receive', { recordCid: 'rec-future' }, f.call))).toBe('DISCOVERY_SHARE_TIME_INVALID');

    // Claimed expiry 5 days ahead is clamped to receipt + 24h (clamped: true).
    records.set('rec-clamped', {
      accepted: true,
      signatureValid: true,
      type: LOCATION_SHARE_STATEMENT_TYPE,
      author: PEER_Q,
      cid: 'cid-clamped',
      payload: {
        shareId: SHARE_IN_1,
        sharerDid: PEER_Q,
        recipientDid: f.principal,
        precision: 'L3',
        cell6: 'u4pruy',
        claimedIssuedAt: '2026-11-04T09:59:00.000Z',
        claimedExpiresAt: '2026-11-09T10:00:00.000Z',
      },
    });
    const received = val<{ shareId: string; effectiveExpiresAt: string; clamped: boolean }>(
      await f.k.cmd('discovery.location_share.receive', { recordCid: 'rec-clamped' }, f.call),
    );
    expect(received.clamped).toBe(true);
    expect(received.effectiveExpiresAt).toBe('2026-11-05T10:00:00.000Z');

    // Revoke signed by R for Q's share is rejected (V11).
    records.set('rec-forged-revoke', {
      accepted: true,
      signatureValid: true,
      type: LOCATION_SHARE_REVOKE_STATEMENT_TYPE,
      author: PEER_R,
      cid: 'cid-forged-revoke',
      payload: {
        shareId: SHARE_IN_1,
        sharerDid: PEER_R,
        recipientDid: f.principal,
        revokedAt: '2026-11-04T10:05:00.000Z',
      },
    });
    expect(code(await f.k.cmd('discovery.location_share.receive_revoke', { recordCid: 'rec-forged-revoke' }, f.call))).toBe('DISCOVERY_SHARE_SIGNATURE_INVALID');

    // Valid revoke from Q ends share and crypto-shreds its key; replaying the grant is refused (V12).
    records.set('rec-valid-revoke', {
      accepted: true,
      signatureValid: true,
      type: LOCATION_SHARE_REVOKE_STATEMENT_TYPE,
      author: PEER_Q,
      cid: 'cid-valid-revoke',
      payload: {
        shareId: SHARE_IN_1,
        sharerDid: PEER_Q,
        recipientDid: f.principal,
        revokedAt: '2026-11-04T10:05:00.000Z',
      },
    });
    const revOut = val<{ shareId: string; outcome: string }>(
      await f.k.cmd('discovery.location_share.receive_revoke', { recordCid: 'rec-valid-revoke' }, f.call),
    );
    expect(revOut.outcome).toBe('ended');
    expect(code(await f.k.cmd('discovery.location_share.receive', { recordCid: 'rec-clamped' }, f.call))).toBe('CONFLICT_STATE');

    // Revoke arriving BEFORE grant stores 8-day pending_revoke marker and refuses later grant!
    records.set('rec-early-revoke', {
      accepted: true,
      signatureValid: true,
      type: LOCATION_SHARE_REVOKE_STATEMENT_TYPE,
      author: PEER_Q,
      cid: 'cid-early-revoke',
      payload: {
        shareId: SHARE_IN_2,
        sharerDid: PEER_Q,
        recipientDid: f.principal,
        revokedAt: '2026-11-04T10:06:00.000Z',
      },
    });
    const early = val<{ outcome: string }>(
      await f.k.cmd('discovery.location_share.receive_revoke', { recordCid: 'rec-early-revoke' }, f.call),
    );
    expect(early.outcome).toBe('pending_marker_stored');

    records.set('rec-late-grant', {
      accepted: true,
      signatureValid: true,
      type: LOCATION_SHARE_STATEMENT_TYPE,
      author: PEER_Q,
      cid: 'cid-late-grant',
      payload: {
        shareId: SHARE_IN_2,
        sharerDid: PEER_Q,
        recipientDid: f.principal,
        precision: 'L3',
        cell6: 'u4pruy',
        claimedIssuedAt: '2026-11-04T10:00:00.000Z',
        claimedExpiresAt: '2026-11-04T12:00:00.000Z',
      },
    });
    expect(code(await f.k.cmd('discovery.location_share.receive', { recordCid: 'rec-late-grant' }, f.call))).toBe('CONFLICT_STATE');
  });
});
