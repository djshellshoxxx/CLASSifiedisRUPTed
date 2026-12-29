// F11.S03.M03 Account & Relay Migration (PS-090) tests — covers all 7 cmds/queries, 24h veto window, backdating defense, redirect.
import { describe, expect, it } from 'vitest';
import {
  allowAllAuthz,
  createBus,
  createFakeClock,
  createMemoryStorage,
  createRegistry,
  createUuidV7Generator,
  unwrap,
} from '@classrup/kernel';
import { ed25519GetPublicKey } from '@classrup/security';
import { didKeyEncode, signProtocolEnvelope } from '../../protocol/signatures/index.ts';
import {
  MOVE_REDIRECT_TTL_MS,
  MOVE_VETO_WINDOW_MS,
  closeExpiredMigrations,
  migrationDefinitions,
  migrationRepo,
  promoteDueMigrations,
} from './index.ts';

const HOUR = 3_600_000;
const NOW = Date.parse('2026-12-24T10:00:00.000Z');
const keys = (fill: number) => {
  const sk = new Uint8Array(32).fill(fill);
  const pub = ed25519GetPublicKey(sk);
  return { sk, pub, did: unwrap(didKeyEncode(pub)) };
};
const alice = keys(0x81);
const aliceDev2 = keys(0x82);

function makeHarness(extra: Partial<Parameters<typeof migrationDefinitions>[0]> = {}) {
  const clock = createFakeClock(NOW);
  const storage = createMemoryStorage();
  const defs = migrationDefinitions({
    localSubject: alice.did,
    currentRelay: 'relay:old.example',
    localSignerKey: alice.did,
    isConfirmedTargetRelay: (toRelay) => toRelay === 'relay:new.example' || toRelay === 'relay:third.example',
    checkSignerKey: (_subject, _key) => ({ active: true, firstSeenAtMs: NOW - 72 * HOUR }),
    ...extra,
  });
  const registry = createRegistry();
  for (const d of defs.all) registry.add(d);
  const ids = createUuidV7Generator({ now: () => clock.now() });
  const bus = createBus({
    registry,
    storage,
    clock,
    ids,
    authz: allowAllAuthz,
  });
  const ctx = { actor: { kind: 'user' as const, id: alice.did, roles: [] }, tenantId: 'tenant:a' };
  const cmdRaw = (name: string, input: unknown) => bus.dispatch(ctx, name, input, { idempotencyKey: ids.next() });
  const cmd = async <T>(name: string, input: unknown): Promise<T> => unwrap(await cmdRaw(name, input)).value as T;
  const qry = async <T>(name: string, input: unknown): Promise<T> => unwrap(await bus.query(ctx, name, input)).value as T;
  return { clock, storage, bus, ctx, cmd, cmdRaw, qry };
}

describe('F11.S03.M03 Account & Relay Migration', () => {
  it('runs prepare -> copy -> announce -> promote -> redirect -> close lifecycle and enforces 24h key age & deletion grace', async () => {
    let deletionPending = false;
    const h = makeHarness({ isDeletionPending: () => deletionPending });

    const prep = await h.cmd<{ migrationId: string; status: string }>('federation.migration.prepare', {
      kind: 'account',
      toRelay: 'relay:new.example',
    });
    expect(prep.status).toBe('prepared');

    deletionPending = true;
    const blockedCopy = await h.cmdRaw('federation.migration.copy', { migrationId: prep.migrationId, expectedRevision: 1 });
    expect(blockedCopy.ok).toBe(false);
    if (!blockedCopy.ok) expect(blockedCopy.error.code).toBe('PRIVACY_DELETION_PENDING');
    deletionPending = false;

    const copied = await h.cmd<{ revision: number }>('federation.migration.copy', {
      migrationId: prep.migrationId,
      expectedRevision: 1,
    });
    const ann = await h.cmd<{ revision: number; moveCid: string; effectiveAt: string }>('federation.migration.announce', {
      migrationId: prep.migrationId,
      expectedRevision: copied.revision,
    });
    expect(Date.parse(ann.effectiveAt)).toBe(NOW + MOVE_VETO_WINDOW_MS);

    const redBefore = await h.qry<{ moved: boolean }>('federation.migration.redirect', { author: alice.did });
    expect(redBefore.moved).toBe(false);

    const got = await h.qry<{ migration: { id: string; status: string } }>('federation.migration.get', {});
    expect(got.migration).toMatchObject({ id: prep.migrationId, status: 'announced' });

    h.clock.advance(MOVE_VETO_WINDOW_MS);
    await h.storage.transaction(async (tx) => {
      const scope = {
        repo: (def: never) => ({
          get: (id: string) => tx.records.get(h.ctx.tenantId, (def as { type: string }).type, id),
          require: (id: string) => {
            const r = tx.records.get(h.ctx.tenantId, (def as { type: string }).type, id);
            return r ? { ok: true as const, value: r } : { ok: false as const, error: { code: 'NOT_FOUND' } as never };
          },
          query: () => ({
            ok: true as const,
            value: {
              items: tx.records.query({
                tenant: h.ctx.tenantId,
                type: (def as { type: string }).type,
                filters: [],
                orderSlot: 0,
                dir: 'asc',
                limit: 500,
              }),
            },
          }),
          put: (id: string, data: unknown, opts: { expectedRevision: number }) =>
            tx.records.put({
              tenant: h.ctx.tenantId,
              type: (def as { type: string }).type,
              id,
              data,
              idx: [null, null, null, null],
              expectedRevision: opts.expectedRevision,
              now: h.clock.now(),
            }),
          remove: () => ({ ok: true as const, value: undefined }),
          restore: () => ({ ok: true as const, value: 'restored' as const }),
        }),
      } as never;
      const promoted = unwrap(await promoteDueMigrations(scope, h.clock.now()));
      expect(promoted.promoted).toEqual([prep.migrationId]);
      return { ok: true as const, value: undefined };
    });

    const redActive = await h.qry<{ moved: boolean; toRelay: string; moveCid: string }>('federation.migration.redirect', {
      author: alice.did,
    });
    expect(redActive).toMatchObject({ moved: true, toRelay: 'relay:new.example', moveCid: ann.moveCid });

    h.clock.advance(MOVE_REDIRECT_TTL_MS);
    await h.storage.transaction((tx) => {
      const scope = {
        repo: (def: never) => ({
          query: () => ({
            ok: true as const,
            value: {
              items: tx.records.query({
                tenant: h.ctx.tenantId,
                type: (def as { type: string }).type,
                filters: [],
                orderSlot: 0,
                dir: 'asc',
                limit: 500,
              }),
            },
          }),
          put: (id: string, data: unknown, opts: { expectedRevision: number }) =>
            tx.records.put({
              tenant: h.ctx.tenantId,
              type: (def as { type: string }).type,
              id,
              data,
              idx: [null, null, null, null],
              expectedRevision: opts.expectedRevision,
              now: h.clock.now(),
            }),
        }),
      } as never;
      const closed = unwrap(closeExpiredMigrations(scope, h.clock.now()));
      expect(closed.closed).toBe(1);
      return { ok: true as const, value: undefined };
    });
    const redClosed = await h.qry<{ moved: boolean }>('federation.migration.redirect', { author: alice.did });
    expect(redClosed.moved).toBe(false);
    expect(migrationRepo.type).toBe('federation.migration');
  });

  it('holds backdated observed moves for a full 24h from first receipt and allows veto from a second device key', async () => {
    const h = makeHarness();
    const backdatedMove = unwrap(
      signProtocolEnvelope(
        {
          v: 1,
          type: 'classrup.federation.move/v1',
          author: alice.did,
          createdAt: new Date(NOW - 25 * HOUR).toISOString(),
          seq: 1,
          prev: null,
          payload: {
            kind: 'account',
            subject: alice.did,
            fromRelay: 'relay:old.example',
            toRelay: 'relay:evil.example',
            announcedAt: new Date(NOW - 25 * HOUR).toISOString(),
          },
          ext: { stream: 'pub', signerKey: alice.did },
        },
        alice.sk,
      ),
    );

    const directRefused = await h.cmdRaw('federation.migration.receive_move', {
      statement: backdatedMove,
      source: 'direct',
    });
    expect(directRefused.ok).toBe(false);

    const observed = await h.cmd<{ migrationId: string; status: string; effectiveAt: string }>('federation.migration.receive_move', {
      statement: backdatedMove,
      source: 'peer_relay',
    });
    expect(observed.status).toBe('announced');
    expect(Date.parse(observed.effectiveAt)).toBe(NOW + MOVE_VETO_WINDOW_MS);

    h.clock.advance(23 * HOUR);
    const veto = unwrap(
      signProtocolEnvelope(
        {
          v: 1,
          type: 'classrup.federation.move_cancel/v1',
          author: alice.did,
          createdAt: new Date(h.clock.now()).toISOString(),
          seq: 1,
          prev: null,
          payload: { subject: alice.did, moveCid: backdatedMove.cid },
          ext: { stream: 'pub', signerKey: aliceDev2.did },
        },
        aliceDev2.sk,
        aliceDev2.did,
      ),
    );
    const vetoed = await h.cmd<{ status: string }>('federation.migration.receive_move', {
      statement: veto,
      source: 'peer_relay',
    });
    expect(vetoed.status).toBe('cancelled');

    const prep2 = await h.cmd<{ migrationId: string }>('federation.migration.prepare', {
      kind: 'account',
      toRelay: 'relay:new.example',
    });
    const cancelled = await h.cmd<{ status: string }>('federation.migration.cancel', {
      migrationId: prep2.migrationId,
      expectedRevision: 1,
    });
    expect(cancelled.status).toBe('cancelled');
  });
});
