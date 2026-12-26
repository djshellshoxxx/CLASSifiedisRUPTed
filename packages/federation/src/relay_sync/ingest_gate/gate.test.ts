import { describe, expect, it, vi } from 'vitest';
import { createFakeClock, unwrap } from '@classrup/kernel';
import { ed25519GetPublicKey, type StatementAuthzDeps } from '@classrup/security';
import { didKeyEncode, signProtocolEnvelope, type ProtocolEnvelopeDraft } from '../../protocol/signatures/index.ts';
import { verifyChainEnvelope, type ChainView, type DecideContext, type DedupVerifiedEnvelope } from '../dedup/index.ts';
import {
  authorizeIngest,
  createStatementAuthzPort,
  decideWithAuthz,
  statementRefFromEnvelope,
  type StatementAuthzPort,
} from './index.ts';

const BASE_ISO = '2026-11-04T10:00:00.000Z';
const BASE_NOW_MS = Date.parse(BASE_ISO);
const SCOPE = 'tenant:relay-a';

const ALICE_SK = new Uint8Array(32).fill(7);
const BOB_SK = new Uint8Array(32).fill(9);
const ALICE = unwrap(didKeyEncode(ed25519GetPublicKey(ALICE_SK)));
const BOB = unwrap(didKeyEncode(ed25519GetPublicKey(BOB_SK)));

function envelope(
  sk: Uint8Array,
  author: string,
  overrides: Partial<ProtocolEnvelopeDraft> = {},
  signerKey: string = author,
): DedupVerifiedEnvelope {
  const draft: ProtocolEnvelopeDraft = {
    v: 1,
    type: 'classrup.bazaar.listing/v1',
    author,
    createdAt: BASE_ISO,
    seq: 1,
    prev: null,
    payload: { title: 'Road bike' },
    ext: { stream: 'pub', audience: 'public', signerKey },
    ...overrides,
  };
  return unwrap(verifyChainEnvelope(unwrap(signProtocolEnvelope(draft, sk))));
}

interface AuthzFixture {
  readonly role?: 'member' | 'moderator' | 'admin' | null;
  readonly requiredRole?: 'member' | 'moderator' | 'admin' | 'author';
  readonly keyStatus?: 'active' | 'revoked' | 'unknown';
  readonly keyOwner?: string;
}

function authzDeps(f: AuthzFixture = {}): StatementAuthzDeps {
  return {
    roleResolverPort: { roleFor: async () => (f.role === undefined ? 'member' : f.role) },
    statementRoleResolverPort: { roleFor: async () => f.requiredRole ?? 'member' },
    keyStatusPort: {
      keyStatus: async () => (f.keyStatus ?? 'active') as 'active' | 'revoked',
      ownerDidForKey: async (keyId: string) => f.keyOwner ?? keyId,
    },
  };
}

const emptyChain: ChainView = { head: null, knownCids: [] };
const decideCtx = (): DecideContext => ({ source: 'relay-b', nowMs: createFakeClock(BASE_NOW_MS).now() });

describe('F11.S02.M02 ingest gate: CAP-8 vault policy on federated statement ingest', () => {
  it('CAP-8 accepts a statement signed by an active, role-authorized key', async () => {
    const env = envelope(ALICE_SK, ALICE);
    const authz = createStatementAuthzPort(authzDeps());
    const verdict = await authorizeIngest(env, { authz, tenantScope: SCOPE });
    expect(verdict).toEqual({ kind: 'accept', cid: env.cid, author: ALICE });
  });

  it('CAP-8 maps the envelope to a signed statement ref using ext.signerKey as key id and never trusts payload role hints', () => {
    const env = envelope(ALICE_SK, ALICE, { payload: { role: 'admin', roles: ['admin'] } });
    const ref = statementRefFromEnvelope(env, { tenantScope: SCOPE, capability: 'bazaar.listing.publish' });
    expect(ref).toEqual({
      id: env.cid,
      type: 'classrup.bazaar.listing/v1',
      issuerDid: ALICE,
      keyId: ALICE,
      tenantScope: SCOPE,
      capability: 'bazaar.listing.publish',
    });
    const delegated = envelope(BOB_SK, ALICE, {}, BOB);
    expect(statementRefFromEnvelope(delegated, { tenantScope: SCOPE }).keyId).toBe(BOB);
  });

  it('CAP-8 quarantines a forged signer whose key belongs to a different owner (signer_role_invalid)', async () => {
    const env = envelope(ALICE_SK, ALICE);
    const authz = createStatementAuthzPort(authzDeps({ keyOwner: BOB }));
    const verdict = await authorizeIngest(env, { authz, tenantScope: SCOPE });
    expect(verdict).toMatchObject({ kind: 'quarantine', statusReason: 'signer_role_invalid', cid: env.cid, author: ALICE });
  });

  it('CAP-8 quarantines a forged author claim when the listing owner context names someone else', async () => {
    const env = envelope(BOB_SK, BOB);
    const authz = createStatementAuthzPort(authzDeps({ requiredRole: 'author' }));
    const verdict = await authorizeIngest(env, { authz, tenantScope: SCOPE, context: { listingAuthor: ALICE } });
    expect(verdict).toMatchObject({ kind: 'quarantine', statusReason: 'signer_role_invalid' });
    const own = await authorizeIngest(env, { authz, tenantScope: SCOPE, context: { listingAuthor: BOB } });
    expect(own.kind).toBe('accept');
  });

  it('CAP-8 quarantines a statement signed by a revoked key (signer_key_revoked)', async () => {
    const env = envelope(ALICE_SK, ALICE);
    const authz = createStatementAuthzPort(authzDeps({ keyStatus: 'revoked' }));
    const verdict = await authorizeIngest(env, { authz, tenantScope: SCOPE });
    expect(verdict).toMatchObject({ kind: 'quarantine', statusReason: 'signer_key_revoked', cid: env.cid });
  });

  it('CAP-8 quarantines an unknown or unresolved key and a signer with no role (signer_role_invalid)', async () => {
    const env = envelope(ALICE_SK, ALICE);
    const unknownKey = createStatementAuthzPort(authzDeps({ keyStatus: 'unknown' }));
    expect(await authorizeIngest(env, { authz: unknownKey, tenantScope: SCOPE })).toMatchObject({
      kind: 'quarantine',
      statusReason: 'signer_role_invalid',
    });
    const noRole = createStatementAuthzPort(authzDeps({ role: null }));
    expect(await authorizeIngest(env, { authz: noRole, tenantScope: SCOPE })).toMatchObject({
      kind: 'quarantine',
      statusReason: 'signer_role_invalid',
    });
  });

  it('CAP-8 quarantines a wrong-role signer even when the payload and context claim admin', async () => {
    const env = envelope(ALICE_SK, ALICE, { payload: { role: 'admin' } });
    const authz = createStatementAuthzPort(authzDeps({ role: 'member', requiredRole: 'moderator' }));
    const verdict = await authorizeIngest(env, {
      authz,
      tenantScope: SCOPE,
      context: { role: 'admin', roles: ['admin'] },
    });
    expect(verdict).toMatchObject({ kind: 'quarantine', statusReason: 'signer_role_invalid' });
  });

  it('CAP-8 fails closed with signer_role_invalid when the authz port rejects or throws synchronously', async () => {
    const env = envelope(ALICE_SK, ALICE);
    const rejecting: StatementAuthzPort = { authorize: () => Promise.reject(new Error('role store down')) };
    const throwing: StatementAuthzPort = {
      authorize: () => {
        throw new Error('boom');
      },
    };
    for (const authz of [rejecting, throwing]) {
      const verdict = await authorizeIngest(env, { authz, tenantScope: SCOPE });
      expect(verdict).toEqual({
        kind: 'quarantine',
        cid: env.cid,
        author: ALICE,
        statusReason: 'signer_role_invalid',
        detail: 'authz_port_error',
      });
    }
  });

  it('CAP-8 fails closed when the authz port returns anything other than an exact Accept outcome', async () => {
    const env = envelope(ALICE_SK, ALICE);
    const bad: unknown[] = [undefined, null, 'Accept', {}, { outcome: 'accept' }, { outcome: 'Allow' }, { allow: true }];
    for (const value of bad) {
      const authz = { authorize: async () => value } as unknown as StatementAuthzPort;
      const verdict = await authorizeIngest(env, { authz, tenantScope: SCOPE });
      expect(verdict).toMatchObject({ kind: 'quarantine', statusReason: 'signer_role_invalid', detail: 'authz_port_malformed' });
    }
    const badReason = {
      authorize: async () => ({ outcome: 'Quarantine', statusReason: 'whatever' }),
    } as unknown as StatementAuthzPort;
    expect(await authorizeIngest(env, { authz: badReason, tenantScope: SCOPE })).toMatchObject({
      kind: 'quarantine',
      statusReason: 'signer_role_invalid',
      detail: 'authz_port_malformed',
    });
  });

  it('CAP-8 requires an explicit authz port: omitted port is a type error and fails closed at runtime', async () => {
    const env = envelope(ALICE_SK, ALICE);
    // @ts-expect-error authz is a required dependency of the gate
    const verdict = await authorizeIngest(env, { tenantScope: SCOPE });
    expect(verdict).toMatchObject({ kind: 'quarantine', statusReason: 'signer_role_invalid', detail: 'authz_port_missing' });
  });

  it('CAP-8 quarantines when the relay scope is empty or the envelope carries no author', async () => {
    const env = envelope(ALICE_SK, ALICE);
    const authorize = vi.fn(async () => ({ outcome: 'Accept' as const }));
    const authz: StatementAuthzPort = { authorize };
    expect(await authorizeIngest(env, { authz, tenantScope: '' })).toMatchObject({
      kind: 'quarantine',
      statusReason: 'signer_role_invalid',
    });
    const noAuthor = { ...env, author: '' } as unknown as DedupVerifiedEnvelope;
    expect(await authorizeIngest(noAuthor, { authz, tenantScope: SCOPE })).toMatchObject({
      kind: 'quarantine',
      statusReason: 'signer_role_invalid',
    });
    expect(authorize).not.toHaveBeenCalled();
  });

  it('CAP-8 passes the untrusted context through unchanged and lets the port see exactly one call per statement', async () => {
    const env = envelope(ALICE_SK, ALICE);
    const authorize = vi.fn(async () => ({ outcome: 'Accept' as const }));
    const context = { listingAuthor: ALICE };
    await authorizeIngest(env, { authz: { authorize }, tenantScope: SCOPE, capability: 'bazaar.listing.publish', context });
    expect(authorize).toHaveBeenCalledTimes(1);
    expect(authorize).toHaveBeenCalledWith(
      expect.objectContaining({ issuerDid: ALICE, keyId: ALICE, tenantScope: SCOPE, capability: 'bazaar.listing.publish' }),
      context,
    );
  });

  it('CAP-8 decideWithAuthz routes an authorized statement into the dedup decision path', async () => {
    const env = envelope(ALICE_SK, ALICE);
    const authz = createStatementAuthzPort(authzDeps());
    const result = await decideWithAuthz(env, emptyChain, decideCtx(), { authz, tenantScope: SCOPE });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toMatchObject({ kind: 'decided', decision: { kind: 'anchor', cid: env.cid } });
  });

  it('CAP-8 decideWithAuthz quarantines an unauthorized signer and never reaches dedup (no accept, anchor or buffer)', async () => {
    const env = envelope(ALICE_SK, ALICE);
    for (const fixture of [{ keyStatus: 'revoked' as const }, { role: null }, { keyOwner: BOB }]) {
      const authz = createStatementAuthzPort(authzDeps(fixture));
      const result = await decideWithAuthz(env, emptyChain, decideCtx(), { authz, tenantScope: SCOPE });
      expect(result.ok).toBe(true);
      if (!result.ok) continue;
      expect(result.value.kind).toBe('quarantine');
    }
  });

  it('CAP-8 decideWithAuthz quarantines when the port throws instead of accepting', async () => {
    const env = envelope(ALICE_SK, ALICE);
    const authz: StatementAuthzPort = { authorize: async () => Promise.reject(new Error('down')) };
    const result = await decideWithAuthz(env, emptyChain, decideCtx(), { authz, tenantScope: SCOPE });
    expect(result.ok && result.value).toMatchObject({ kind: 'quarantine', detail: 'authz_port_error' });
  });

  it('CAP-8 replay: an accepted statement replays as dedup duplicate, a revoked-signer replay is quarantined every time', async () => {
    const env = envelope(ALICE_SK, ALICE);
    const known: ChainView = { head: { seq: 1, cid: env.cid }, knownCids: [env.cid] };

    const active = createStatementAuthzPort(authzDeps());
    const replayOk = await decideWithAuthz(env, known, decideCtx(), { authz: active, tenantScope: SCOPE });
    expect(replayOk.ok && replayOk.value).toMatchObject({ kind: 'decided', decision: { kind: 'duplicate', cid: env.cid } });

    // Key revoked after first acceptance: replay must be quarantined, not silently reported as a duplicate.
    const revoked = createStatementAuthzPort(authzDeps({ keyStatus: 'revoked' }));
    for (let i = 0; i < 3; i += 1) {
      const replay = await decideWithAuthz(env, known, decideCtx(), { authz: revoked, tenantScope: SCOPE });
      expect(replay.ok && replay.value).toMatchObject({ kind: 'quarantine', statusReason: 'signer_key_revoked' });
    }
  });

  it('CAP-8 decideWithAuthz surfaces dedup validation errors for an authorized but malformed statement', async () => {
    const env = envelope(ALICE_SK, ALICE);
    const authz = createStatementAuthzPort(authzDeps());
    const result = await decideWithAuthz(env, emptyChain, { source: '  ', nowMs: BASE_NOW_MS }, { authz, tenantScope: SCOPE });
    expect(result.ok).toBe(false);
  });
});
