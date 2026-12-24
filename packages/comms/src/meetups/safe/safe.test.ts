import { describe, expect, it } from 'vitest';
import { type Actor } from '@classrup/kernel';
import { createTestKernel } from '@classrup/kernel/testing';
import { didFromPublicKey, ed25519GetPublicKey, ed25519Sign, encodeBase64url, jcs, type StatementSigner } from '@classrup/security';
import * as commsApi from '../../index.ts';
import {
  DEFAULT_CHECKLIST_ITEMS,
  assertSpotPublicCell,
  hasHouseNumberOrAddress,
  safeSpotDefinitions,
  signCuratorList,
  signSafeSpot,
  signSafeSpotRetirement,
  verifyCuratorList,
  verifySafeSpot,
  verifySafeSpotRetirement,
  type SafeSpotStarterEntry,
} from './index.ts';

type Res = { ok: boolean; value?: unknown; error?: { code: string } };
function val<T>(r: Res): T {
  if (!r.ok) throw new Error(r.error?.code ?? 'error');
  return (r.value as { value: T }).value;
}
const code = (r: Res) => (r.ok ? 'ok' : r.error?.code);

function makeSigner(seedByte: number): StatementSigner {
  const seed = new Uint8Array(32).fill(seedByte);
  const pub = ed25519GetPublicKey(seed);
  const principal = didFromPublicKey(pub);
  return {
    principal,
    sign: async bytes => ed25519Sign(bytes, seed),
    lock() {},
  };
}

function setupSafe(opts?: { starterEntries?: readonly SafeSpotStarterEntry[]; relayId?: string }) {
  const k = createTestKernel();
  k.clock.advance(Date.parse('2026-11-07T10:00:00.000Z') - k.clock.now());
  const relayId = opts?.relayId ?? 'relay.example';
  const curator1 = makeSigner(1);
  const curator2 = makeSigner(2);
  const relay = makeSigner(3);
  const operator = makeSigner(4);
  const member = makeSigner(5);
  const rogue = makeSigner(6);
  const actors = {
    curator1: { kind: 'user', id: curator1.principal, roles: ['member'] } satisfies Actor,
    operator: { kind: 'user', id: operator.principal, roles: ['operator'] } satisfies Actor,
    member: { kind: 'user', id: member.principal, roles: ['member'] } satisfies Actor,
    rogue: { kind: 'user', id: rogue.principal, roles: ['member'] } satisfies Actor,
  };
  const supportedCells = new Set(['u33db', 'u33dc']);
  let activeSigner = curator1;
  const defs = safeSpotDefinitions({
    localPrincipal: () => activeSigner.principal,
    signer: () => activeSigner,
    relayId,
    relaySigner: relay,
    isOperator: did => did === operator.principal,
    supportedCell: cell => supportedCells.has(cell),
    starterEntries: opts?.starterEntries ?? [],
  });
  k.registry.add(...defs.all);
  const cmd = (name: string, input: unknown, as: Actor = actors.member) => k.cmd(name, input, { actor: as });
  const ask = (name: string, input: unknown, as: Actor = actors.member) => k.ask(name, input, { actor: as });
  return {
    k,
    relayId,
    curator1,
    curator2,
    relay,
    operator,
    member,
    rogue,
    actors,
    setSigner: (s: StatementSigner) => { activeSigner = s; },
    cmd,
    ask,
  };
}

describe('F08.S03.M01 safe meetup guidance', () => {
  it('re-exports safe module from comms package root index', () => {
    expect(commsApi.safe.DEFAULT_CHECKLIST_ITEMS).toHaveLength(10);
    expect(commsApi.safe.safeSpotDefinitions).toBe(safeSpotDefinitions);
  });

  it('enforces exact 5-character L2 geohash cell and rejects house numbers/addresses', () => {
    expect(assertSpotPublicCell('u33db').ok).toBe(true);
    expect(code(assertSpotPublicCell('u33d'))).toBe('DISCOVERY_PRECISION_FORBIDDEN');
    expect(code(assertSpotPublicCell('u33dbc'))).toBe('DISCOVERY_PRECISION_FORBIDDEN');
    expect(code(assertSpotPublicCell(''))).toBe('DISCOVERY_PRECISION_FORBIDDEN');
    expect(code(assertSpotPublicCell('U33DB'))).toBe('VALIDATION_FAILED');

    expect(hasHouseNumberOrAddress('main lobby, open to the public')).toBe(false);
    expect(hasHouseNumberOrAddress('123 Main Street')).toBe(true);
    expect(hasHouseNumberOrAddress('Alexanderplatz 5')).toBe(true);
    expect(hasHouseNumberOrAddress('42 Oak Ave, lobby')).toBe(true);
  });

  it('signs and verifies SafeSpot, CuratorList, and SafeSpotRetirement statements with tamper rejection', async () => {
    const t0 = '2026-11-07T10:00:00.000Z';
    const curator = makeSigner(10);
    const relay = makeSigner(11);
    const list = await signCuratorList(relay, {
      relayId: 'relay.example',
      version: 1,
      curators: [{ curatorDid: curator.principal, label: 'Community curator C1', addedAt: t0 }],
      issuedAt: t0,
    });
    expect((await verifyCuratorList(list, relay.principal)).ok).toBe(true);
    expect((await verifyCuratorList({ ...list, payload: { ...list.payload, version: 2 } }, relay.principal)).ok).toBe(false);

    const spot = await signSafeSpot(curator, {
      spotId: createTestKernel().ids.next(),
      l2Cell: 'u33db',
      name: 'Polizeiabschnitt 53 lobby',
      kind: 'police_station',
      accessNote: 'main lobby, open to the public',
      hours: [{ dayOfWeek: 6, open: '08:00', close: '20:00' }],
      venueTz: 'UTC',
      curatorDid: curator.principal,
      hostRelayId: 'relay.example',
      version: 1,
      issuedAt: t0,
    });
    expect((await verifySafeSpot(spot, list)).ok).toBe(true);
    // Tampered name rejected
    expect((await verifySafeSpot({ ...spot, payload: { ...spot.payload, name: 'Fake Station' } }, list)).ok).toBe(false);
    // Untrusted curator rejected
    const emptyList = await signCuratorList(relay, { relayId: 'relay.example', version: 2, curators: [], issuedAt: t0 });
    expect(code(await verifySafeSpot(spot, emptyList))).toBe('COMMS_SAFE_SPOT_CURATOR_UNTRUSTED');

    const ret = await signSafeSpotRetirement(curator, {
      spotId: spot.payload.spotId,
      hostRelayId: 'relay.example',
      reason: 'closed',
      issuedAt: t0,
    });
    expect((await verifySafeSpotRetirement(ret, { curatorDid: curator.principal, relayDid: relay.principal })).ok).toBe(true);
    expect((await verifySafeSpotRetirement(ret, { curatorDid: makeSigner(99).principal, relayDid: relay.principal })).ok).toBe(false);
  });

  it('refuses a SafeSpot and a retirement naming the curator that another key signed', async () => {
    const curator = makeSigner(10);
    const relay = makeSigner(11);
    const other = makeSigner(12);
    const at = '2026-11-07T10:00:00.000Z';
    const list = await signCuratorList(relay, { relayId: 'relay.example', version: 1, curators: [{ curatorDid: curator.principal, label: 'C1', addedAt: at }], issuedAt: at });
    const spot = await signSafeSpot(curator, { spotId: createTestKernel().ids.next(), l2Cell: 'u33db', name: 'Station lobby', kind: 'police_station',
      hours: [{ dayOfWeek: 6, open: '08:00', close: '20:00' }], venueTz: 'UTC', curatorDid: curator.principal, hostRelayId: 'relay.example', version: 1, issuedAt: at });
    const retirement = await signSafeSpotRetirement(curator, { spotId: spot.payload.spotId, hostRelayId: 'relay.example', reason: 'closed', issuedAt: at });
    const resigned = async <T extends { sig: string }>({ sig: _sig, ...signed }: T) => ({ ...signed, sig: encodeBase64url(await other.sign(new TextEncoder().encode(jcs(signed)))) });
    expect(code(await verifySafeSpot(await resigned(spot), list))).toBe('COMMS_SAFE_SPOT_CURATOR_UNTRUSTED');
    expect(code(await verifySafeSpotRetirement(await resigned(retirement), { curatorDid: curator.principal, relayDid: relay.principal }))).toBe('UNAUTHENTICATED');
  });

  it('runs draft -> sign -> publish -> list -> retire lifecycle and rejects bad cells, addresses, and untrusted curators', async () => {
    const e = setupSafe();

    // Update curator list as operator
    val(await e.cmd('comms.curator_list.update', {
      add: [{ curatorDid: e.curator1.principal, label: 'Curator C1' }],
      remove: [],
      expectedVersion: 0,
    }, e.actors.operator));

    // Rejects non-operator curator list update
    expect(code(await e.cmd('comms.curator_list.update', {
      add: [{ curatorDid: e.rogue.principal, label: 'Rogue' }],
      remove: [],
      expectedVersion: 1,
    }, e.actors.rogue))).toBe('FORBIDDEN');

    // Rejects 6-char cell
    expect(code(await e.cmd('comms.safe_spot.draft', {
      name: 'Central Library',
      kind: 'library',
      l2Cell: 'u33dbc',
      accessNote: 'front desk',
      hours: [{ dayOfWeek: 6, open: '09:00', close: '18:00' }],
      venueTz: 'UTC',
    }, e.actors.curator1))).toBe('DISCOVERY_PRECISION_FORBIDDEN');

    // Rejects house number in accessNote
    expect(code(await e.cmd('comms.safe_spot.draft', {
      name: 'Central Library',
      kind: 'library',
      l2Cell: 'u33db',
      accessNote: '123 Main Street',
      hours: [{ dayOfWeek: 6, open: '09:00', close: '18:00' }],
      venueTz: 'UTC',
    }, e.actors.curator1))).toBe('VALIDATION_FAILED');

    // Valid draft -> sign -> publish
    const draft = val<{ spotId: string; revision: number; status: string }>(await e.cmd('comms.safe_spot.draft', {
      name: 'Polizeiabschnitt 53 lobby',
      kind: 'police_station',
      l2Cell: 'u33db',
      accessNote: 'main lobby, open to the public',
      hours: [{ dayOfWeek: 6, open: '08:00', close: '20:00' }],
      venueTz: 'UTC',
    }, e.actors.curator1));
    expect(draft.status).toBe('draft');

    const signed = val<{ spotId: string; version: number; status: string; statement: unknown }>(await e.cmd('comms.safe_spot.sign', {
      spotId: draft.spotId,
      expectedRevision: draft.revision,
    }, e.actors.curator1));
    expect(signed.status).toBe('signed');

    const published = val<{ spotId: string; status: string }>(await e.cmd('comms.safe_spot.publish', {
      statement: signed.statement,
    }, e.actors.curator1));
    expect(published.status).toBe('active');

    // Rogue curator statement rejected
    const rogueSpot = await signSafeSpot(e.rogue, {
      spotId: e.k.ids.next(),
      l2Cell: 'u33db',
      name: 'Rogue Spot',
      kind: 'cafe',
      hours: [{ dayOfWeek: 6, open: '08:00', close: '20:00' }],
      venueTz: 'UTC',
      curatorDid: e.rogue.principal,
      hostRelayId: e.relayId,
      version: 1,
      issuedAt: e.k.clock.iso(),
    });
    expect(code(await e.cmd('comms.safe_spot.publish', { statement: rogueSpot }, e.actors.rogue))).toBe(
      'COMMS_SAFE_SPOT_CURATOR_UNTRUSTED',
    );

    // Public list returns active spot
    const listed = val<{ items: unknown[]; tombstones: unknown[] }>(
      await e.ask('comms.safe_spot.list_for_cell', { l2Cell: 'u33db' }),
    );
    expect(listed.items).toHaveLength(1);
    expect(listed.tombstones).toHaveLength(0);

    // Retire spot creates tombstone and removes from active list
    const retired = val<{ status: string }>(await e.cmd('comms.safe_spot.retire', {
      spotId: draft.spotId,
      reason: 'closed',
      expectedRevision: 1,
    }, e.actors.curator1));
    expect(retired.status).toBe('retired');
    const afterRetire = val<{ items: unknown[]; tombstones: unknown[] }>(
      await e.ask('comms.safe_spot.list_for_cell', { l2Cell: 'u33db' }),
    );
    expect(afterRetire.items).toHaveLength(0);
    expect(afterRetire.tombstones).toHaveLength(1);
  });

  it('suggests max 5 spots, filters expired and hidden starter entries, ranks pinned > starter > relay_delegated, and warns on curator-list change', async () => {
    const starter: SafeSpotStarterEntry[] = [
      {
        id: '0192f3a4-0000-7000-8000-000000000091',
        l2Cell: 'u33db',
        name: 'Starter Library',
        kind: 'library',
        accessNote: 'reading room entrance',
        hours: [{ dayOfWeek: 6, open: '09:00', close: '17:00' }],
        venueTz: 'UTC',
      },
      {
        id: '0192f3a4-0000-7000-8000-000000000092',
        l2Cell: 'u33db',
        name: 'Starter Transit Hub',
        kind: 'transit_hub',
        accessNote: 'main concourse',
        hours: [{ dayOfWeek: 6, open: '06:00', close: '23:00' }],
        venueTz: 'UTC',
      },
    ];
    const e = setupSafe({ starterEntries: starter });

    // Operator lists curator1
    val(await e.cmd('comms.curator_list.update', {
      add: [{ curatorDid: e.curator1.principal, label: 'C1' }],
      remove: [],
      expectedVersion: 0,
    }, e.actors.operator));

    // Member pins curator1
    val(await e.cmd('comms.safe_spot.set_trust', {
      relayId: e.relayId,
      action: 'pin_curator',
      curatorDid: e.curator1.principal,
    }, e.actors.member));

    // Curator1 publishes an in-hours spot and an expired spot (via clock advance)
    const d1 = val<{ spotId: string; revision: number }>(await e.cmd('comms.safe_spot.draft', {
      name: 'Pinned Police Lobby',
      kind: 'police_station',
      l2Cell: 'u33db',
      accessNote: 'main lobby',
      hours: [{ dayOfWeek: 6, open: '10:00', close: '18:00' }],
      venueTz: 'UTC',
      validUntil: '2026-11-08T00:00:00.000Z',
    }, e.actors.curator1));
    const s1 = val<{ statement: unknown }>(await e.cmd('comms.safe_spot.sign', { spotId: d1.spotId, expectedRevision: d1.revision }, e.actors.curator1));
    val(await e.cmd('comms.safe_spot.publish', { statement: s1.statement }, e.actors.curator1));

    // Operator adds curator2 -> triggers curatorListWarnings
    val(await e.cmd('comms.curator_list.update', {
      add: [{ curatorDid: e.curator2.principal, label: 'C2' }],
      remove: [],
      expectedVersion: 1,
    }, e.actors.operator));

    // Curator2 publishes an in-hours spot (delegated, unpinned)
    e.setSigner(e.curator2);
    const d2 = val<{ spotId: string; revision: number }>(await e.cmd('comms.safe_spot.draft', {
      name: 'Delegated Cafe',
      kind: 'cafe',
      l2Cell: 'u33db',
      accessNote: 'front counter',
      hours: [{ dayOfWeek: 6, open: '08:00', close: '20:00' }],
      venueTz: 'UTC',
    }, { kind: 'user', id: e.curator2.principal, roles: ['member'] }));
    const s2 = val<{ statement: unknown }>(await e.cmd('comms.safe_spot.sign', { spotId: d2.spotId, expectedRevision: d2.revision }, { kind: 'user', id: e.curator2.principal, roles: ['member'] }));
    val(await e.cmd('comms.safe_spot.publish', { statement: s2.statement }, { kind: 'user', id: e.curator2.principal, roles: ['member'] }));

    // Hide starter entry 2
    val(await e.cmd('comms.safe_spot.set_trust', {
      relayId: e.relayId,
      action: 'hide_starter_entry',
      entryId: starter[1]!.id,
    }, e.actors.member));

    // 2026-11-07 is Saturday (dayOfWeek = 6)
    const suggested = val<{
      items: Array<{ name: string; withinHours: boolean; trustSource: { kind: string } }>;
      curatorListWarnings: unknown[];
      checklistVersion: number;
    }>(await e.cmd('comms.safe_spot.suggest', {
      l2Cell: 'u33db',
      windowStart: '2026-11-07T14:00:00.000Z',
      windowEnd: '2026-11-07T15:00:00.000Z',
    }, e.actors.member));

    expect(suggested.items.map(i => i.name)).toEqual([
      'Pinned Police Lobby',
      'Starter Library',
      'Delegated Cafe',
    ]);
    expect(suggested.items[0]!.trustSource.kind).toBe('pinned_curator');
    expect(suggested.items[1]!.trustSource.kind).toBe('app_starter_list');
    expect(suggested.items[2]!.trustSource.kind).toBe('relay_delegated');
    expect(suggested.curatorListWarnings.length).toBeGreaterThan(0);

    // Rejects coordinate leakage in suggest input
    expect(code(await e.cmd('comms.safe_spot.suggest', {
      l2Cell: 'u33db',
      windowStart: '2026-11-07T14:00:00.000Z',
      windowEnd: '2026-11-07T15:00:00.000Z',
      lat: 52.52,
    }, e.actors.member))).not.toBe('ok');

    // Checklist query returns 10 items
    const checklist = val<{ version: number; items: unknown[] }>(
      await e.ask('comms.safe_spot.checklist', { locale: 'en' }),
    );
    expect(checklist.items).toHaveLength(10);
    expect(DEFAULT_CHECKLIST_ITEMS).toHaveLength(10);

    // Local event emitted is P2 with exact minimal payload
    const ev = e.k.events.find(x => x.type === 'comms.safe_spot.suggested');
    expect(ev?.payload).toMatchObject({
      l2Cell: 'u33db',
      windowStart: '2026-11-07T14:00:00.000Z',
      windowEnd: '2026-11-07T15:00:00.000Z',
    });

    // Advance clock past validUntil -> expired spot filtered out immediately
    e.k.clock.advance(48 * 3_600_000);
    const afterExpiry = val<{ items: Array<{ name: string }> }>(await e.cmd('comms.safe_spot.suggest', {
      l2Cell: 'u33db',
      windowStart: '2026-11-09T14:00:00.000Z',
      windowEnd: '2026-11-09T15:00:00.000Z',
    }, e.actors.member));
    expect(afterExpiry.items.some(i => i.name === 'Pinned Police Lobby')).toBe(false);
  });

  it('enforces report text length and one open report per device per spot', async () => {
    const e = setupSafe();
    val(await e.cmd('comms.curator_list.update', {
      add: [{ curatorDid: e.curator1.principal, label: 'C1' }],
      remove: [],
      expectedVersion: 0,
    }, e.actors.operator));
    const d = val<{ spotId: string; revision: number }>(await e.cmd('comms.safe_spot.draft', {
      name: 'Reportable Cafe',
      kind: 'cafe',
      l2Cell: 'u33db',
      hours: [{ dayOfWeek: 6, open: '08:00', close: '20:00' }],
      venueTz: 'UTC',
    }, e.actors.curator1));
    const s = val<{ statement: unknown }>(await e.cmd('comms.safe_spot.sign', { spotId: d.spotId, expectedRevision: d.revision }, e.actors.curator1));
    val(await e.cmd('comms.safe_spot.publish', { statement: s.statement }, e.actors.curator1));

    expect(code(await e.cmd('comms.safe_spot.report', {
      spotId: d.spotId,
      reason: 'other',
      text: 'x'.repeat(281),
    }, e.actors.member))).toBe('VALIDATION_FAILED');

    expect(code(await e.cmd('comms.safe_spot.report', {
      spotId: d.spotId,
      reason: 'closed',
      text: 'permanently shut down',
    }, e.actors.member))).toBe('ok');

    // Second open report from same device for same spot rejected
    expect(code(await e.cmd('comms.safe_spot.report', {
      spotId: d.spotId,
      reason: 'unsafe',
    }, e.actors.member))).toBe('RATE_LIMITED');
  });

  it('converts suggest window to venueTz, handles midnight-crossing windows, and rejects overly long windows', async () => {
    const e = setupSafe();
    val(await e.cmd('comms.curator_list.update', {
      add: [{ curatorDid: e.curator1.principal, label: 'C1' }],
      remove: [],
      expectedVersion: 0,
    }, e.actors.operator));

    // Spot in America/New_York (UTC-5 on 2026-11-09, Monday dayOfWeek=1)
    const dNy = val<{ spotId: string; revision: number }>(await e.cmd('comms.safe_spot.draft', {
      name: 'Midtown Public Library',
      kind: 'library',
      l2Cell: 'u33db',
      hours: [{ dayOfWeek: 1, open: '09:00', close: '17:00' }],
      venueTz: 'America/New_York',
    }, e.actors.curator1));
    const sNy = val<{ statement: unknown }>(await e.cmd('comms.safe_spot.sign', { spotId: dNy.spotId, expectedRevision: dNy.revision }, e.actors.curator1));
    val(await e.cmd('comms.safe_spot.publish', { statement: sNy.statement }, e.actors.curator1));

    // 15:00-16:00 UTC = 10:00-11:00 EST -> withinHours: true
    const inNy = val<{ items: Array<{ id: string; withinHours: boolean }> }>(await e.cmd('comms.safe_spot.suggest', {
      l2Cell: 'u33db',
      windowStart: '2026-11-09T15:00:00.000Z',
      windowEnd: '2026-11-09T16:00:00.000Z',
    }, e.actors.member));
    expect(inNy.items.find(i => i.id === dNy.spotId)?.withinHours).toBe(true);

    // 23:00 UTC Mon - 00:00 UTC Tue = 18:00-19:00 EST -> withinHours: false
    const outNy = val<{ items: Array<{ id: string; withinHours: boolean }> }>(await e.cmd('comms.safe_spot.suggest', {
      l2Cell: 'u33db',
      windowStart: '2026-11-09T23:00:00.000Z',
      windowEnd: '2026-11-10T00:00:00.000Z',
    }, e.actors.member));
    expect(outNy.items.find(i => i.id === dNy.spotId)?.withinHours).toBe(false);

    // Overnight crossing window Sat 22:00Z -> Sun 01:00Z across adjacent UTC days
    const dNight = val<{ spotId: string; revision: number }>(await e.cmd('comms.safe_spot.draft', {
      name: 'Central Night Transit',
      kind: 'transit_hub',
      l2Cell: 'u33db',
      hours: [
        { dayOfWeek: 6, open: '20:00', close: '23:59' },
        { dayOfWeek: 7, open: '00:00', close: '02:00' },
      ],
      venueTz: 'UTC',
    }, e.actors.curator1));
    const sNight = val<{ statement: unknown }>(await e.cmd('comms.safe_spot.sign', { spotId: dNight.spotId, expectedRevision: dNight.revision }, e.actors.curator1));
    val(await e.cmd('comms.safe_spot.publish', { statement: sNight.statement }, e.actors.curator1));

    const overnight = val<{ items: Array<{ id: string; withinHours: boolean }> }>(await e.cmd('comms.safe_spot.suggest', {
      l2Cell: 'u33db',
      windowStart: '2026-11-07T22:00:00.000Z',
      windowEnd: '2026-11-08T01:00:00.000Z',
    }, e.actors.member));
    expect(overnight.items.find(i => i.id === dNight.spotId)?.withinHours).toBe(true);

    // Window spanning > 7 days rejected
    expect(code(await e.cmd('comms.safe_spot.suggest', {
      l2Cell: 'u33db',
      windowStart: '2026-11-07T10:00:00.000Z',
      windowEnd: '2026-11-20T10:00:00.000Z',
    }, e.actors.member))).toBe('VALIDATION_FAILED');
  });

  it('CTR-ERR-001:ERR-4 enforces curator ownership on draft/publish, rejects street addresses in name, and returns signed retirement proof', async () => {
    const e = setupSafe();
    val(await e.cmd('comms.curator_list.update', {
      add: [
        { curatorDid: e.curator1.principal, label: 'C1' },
        { curatorDid: e.curator2.principal, label: 'C2' },
      ],
      remove: [],
      expectedVersion: 0,
    }, e.actors.operator));

    // Street address in spot name rejected
    expect(code(await e.cmd('comms.safe_spot.draft', {
      name: '123 Main Street Cafe',
      kind: 'cafe',
      l2Cell: 'u33db',
      hours: [{ dayOfWeek: 6, open: '08:00', close: '20:00' }],
      venueTz: 'UTC',
    }, e.actors.curator1))).toBe('VALIDATION_FAILED');

    const d = val<{ spotId: ReturnType<typeof e.k.ids.next>; revision: number }>(await e.cmd('comms.safe_spot.draft', {
      name: 'Community Hub North',
      kind: 'community_centre',
      l2Cell: 'u33db',
      hours: [{ dayOfWeek: 6, open: '08:00', close: '20:00' }],
      venueTz: 'UTC',
    }, e.actors.curator1));

    // Curator2 cannot overwrite curator1's draft
    expect(code(await e.cmd('comms.safe_spot.draft', {
      spotId: d.spotId,
      name: 'Hijacked Hub',
      kind: 'community_centre',
      l2Cell: 'u33db',
      hours: [{ dayOfWeek: 6, open: '08:00', close: '20:00' }],
      venueTz: 'UTC',
    }, { kind: 'user', id: e.curator2.principal, roles: ['member'] }))).toBe('NOT_FOUND');

    const s = val<{ statement: unknown }>(await e.cmd('comms.safe_spot.sign', { spotId: d.spotId, expectedRevision: d.revision }, e.actors.curator1));
    val(await e.cmd('comms.safe_spot.publish', { statement: s.statement }, e.actors.curator1));

    // Curator2 cannot overwrite curator1's published spot with higher version
    const hijackStmt = await signSafeSpot(e.curator2, {
      spotId: d.spotId,
      l2Cell: 'u33db',
      name: 'Hijacked Published',
      kind: 'cafe',
      hours: [{ dayOfWeek: 6, open: '08:00', close: '20:00' }],
      venueTz: 'UTC',
      curatorDid: e.curator2.principal,
      hostRelayId: e.relayId,
      version: 2,
      issuedAt: e.k.clock.iso(),
    });
    expect(code(await e.cmd('comms.safe_spot.publish', { statement: hijackStmt }, { kind: 'user', id: e.curator2.principal, roles: ['member'] }))).toBe('FORBIDDEN');

    // Retire returns verifiable signed retirement proof
    const retired = val<{ status: string; retirement: unknown }>(await e.cmd('comms.safe_spot.retire', {
      spotId: d.spotId,
      reason: 'closed',
      expectedRevision: 1,
    }, e.actors.curator1));
    expect(retired.status).toBe('retired');
    expect(retired.retirement).toBeDefined();
    expect(
      (await verifySafeSpotRetirement(retired.retirement, {
        curatorDid: e.curator1.principal,
        relayDid: e.relay.principal,
        expectedSpotId: d.spotId,
        expectedHostRelayId: e.relayId,
      })).ok,
    ).toBe(true);
    expect(
      (await verifySafeSpotRetirement(retired.retirement, {
        curatorDid: e.curator1.principal,
        relayDid: e.relay.principal,
        expectedSpotId: '0192f3a4-0000-7000-8000-0000000000ff',
        expectedHostRelayId: e.relayId,
      })).ok,
    ).toBe(false);
    expect(
      (await verifySafeSpotRetirement(retired.retirement, {
        curatorDid: e.curator1.principal,
        relayDid: e.relay.principal,
        expectedSpotId: d.spotId,
        expectedHostRelayId: 'other.relay',
      })).ok,
    ).toBe(false);
  });
});
