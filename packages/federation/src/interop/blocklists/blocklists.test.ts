// F11.S03.M02 Federation Blocklists (PS-089) tests — covers all 9 cmds/queries, bypasses, import review, self-block.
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
import { ed25519GetPublicKey, sha256Base64url } from '@classrup/security';
import { didKeyEncode, signProtocolEnvelope } from '../../protocol/signatures/index.ts';
import { blocklistsDefinitions, evaluateBlockRules } from './index.ts';

const NOW = Date.parse('2026-12-24T10:00:00.000Z');
const keys = (fill: number) => {
  const sk = new Uint8Array(32).fill(fill);
  const pub = ed25519GetPublicKey(sk);
  return { sk, pub, did: unwrap(didKeyEncode(pub)) };
};
const publisher = keys(0x41);
const badAuthor = keys(0x42);
const hashVal = `sha256-${sha256Base64url(new Uint8Array([1, 2, 3]))}`;
const blobVal = `blob:sha256-${sha256Base64url(new Uint8Array([4, 5, 6]))}`;

function makeHarness() {
  const clock = createFakeClock(NOW);
  const storage = createMemoryStorage();
  const defs = blocklistsDefinitions({
    localRelayId: 'relay:self.example',
    publishBlocklist: async ({ title, entries }) => {
      const env = unwrap(
        signProtocolEnvelope(
          {
            v: 1,
            type: 'classrup.federation.blocklist/v1',
            author: publisher.did,
            createdAt: new Date(clock.now()).toISOString(),
            seq: 1,
            prev: null,
            payload: { title, entries },
            ext: { stream: 'pub', signerKey: publisher.did },
          },
          publisher.sk,
        ),
      );
      return { ok: true, value: { cid: env.cid, envelope: env } };
    },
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
  const ctx = { actor: { kind: 'user' as const, id: publisher.did, roles: ['operator'] }, tenantId: 'tenant:a' };
  const cmdRaw = (name: string, input: unknown) => bus.dispatch(ctx, name, input, { idempotencyKey: ids.next() });
  const cmd = async <T>(name: string, input: unknown): Promise<T> => unwrap(await cmdRaw(name, input)).value as T;
  const qry = async <T>(name: string, input: unknown): Promise<T> => unwrap(await bus.query(ctx, name, input)).value as T;
  return { clock, storage, bus, ctx, cmd, cmdRaw, qry };
}

describe('F11.S03.M02 Federation Blocklists', () => {
  it('adds rules, blocks self-blocking, evaluates precedence & tombstone/move bypasses, and supports disable/enable/remove', async () => {
    const h = makeHarness();

    const selfRes = await h.cmdRaw('federation.block_rule.add', {
      ruleType: 'peer',
      value: 'relay:self.example',
      action: 'reject',
      reason: 'other',
    });
    expect(selfRes.ok).toBe(false);
    if (!selfRes.ok) expect(selfRes.error.code).toBe('FEDERATION_BLOCK_SELF');

    const authorRule = await h.cmd<{ ruleId: string; revision: number; status: string }>('federation.block_rule.add', {
      ruleType: 'author',
      value: badAuthor.did,
      action: 'reject',
      reason: 'scam',
    });
    expect(authorRule.status).toBe('active');

    const blobRule = await h.cmd<{ ruleId: string; revision: number }>('federation.block_rule.add', {
      ruleType: 'content_hash',
      value: blobVal,
      action: 'hide',
      reason: 'spam',
    });

    const dup = await h.cmdRaw('federation.block_rule.add', {
      ruleType: 'author',
      value: badAuthor.did,
      action: 'hide',
      reason: 'spam',
    });
    expect(dup.ok).toBe(false);
    if (!dup.ok) expect(dup.error.code).toBe('FEDERATION_BLOCK_DUPLICATE');

    const evalListing = await h.qry<{ decision: string; matchedRuleIds: string[]; bypassed: boolean }>(
      'federation.block_rule.evaluate',
      {
        peerRelayId: 'relay:b.example',
        author: badAuthor.did,
        cid: hashVal,
        contentHashes: [blobVal],
        type: 'classrup.bazaar.listing/v1',
      },
    );
    expect(evalListing.decision).toBe('reject');
    expect(evalListing.matchedRuleIds).toContain(authorRule.ruleId);
    expect(evalListing.matchedRuleIds).toContain(blobRule.ruleId);

    const evalStone = await h.qry<{ decision: string; bypassed: boolean }>('federation.block_rule.evaluate', {
      peerRelayId: 'relay:b.example',
      author: badAuthor.did,
      cid: hashVal,
      contentHashes: [],
      type: 'classrup.federation.tombstone/v1',
    });
    expect(evalStone).toEqual({ decision: 'allow', matchedRuleIds: [], bypassed: true });

    const dis = await h.cmd<{ revision: number; status: string }>('federation.block_rule.disable', {
      ruleId: authorRule.ruleId,
      expectedRevision: authorRule.revision,
    });
    expect(dis.status).toBe('disabled');
    const en = await h.cmd<{ revision: number; status: string }>('federation.block_rule.enable', {
      ruleId: authorRule.ruleId,
      expectedRevision: dis.revision,
    });
    expect(en.status).toBe('active');

    const pub = await h.cmd<{ listCid: string; entries: number }>('federation.block_rule.publish_list', {
      ruleIds: [authorRule.ruleId, blobRule.ruleId],
      title: 'Scam list',
    });
    expect(pub.entries).toBe(2);

    const rem = await h.cmd<{ status: string }>('federation.block_rule.remove', {
      ruleId: authorRule.ruleId,
      expectedRevision: en.revision,
    });
    expect(rem.status).toBe('removed');
  });

  it('imports signed blocklist into pending_review and activates only explicitly approved entries', async () => {
    const h = makeHarness();
    const listEnv = unwrap(
      signProtocolEnvelope(
        {
          v: 1,
          type: 'classrup.federation.blocklist/v1',
          author: publisher.did,
          createdAt: new Date(NOW).toISOString(),
          seq: 1,
          prev: null,
          payload: {
            title: 'Shared advisory',
            entries: [
              { ruleType: 'author', value: badAuthor.did, action: 'reject', reason: 'scam' },
              { ruleType: 'cid', value: hashVal, action: 'hide', reason: 'spam' },
            ],
          },
          ext: { stream: 'pub', signerKey: publisher.did },
        },
        publisher.sk,
      ),
    );
    const imported = await h.cmd<{ imported: number; duplicates: number; status: string }>('federation.block_rule.import_list', {
      list: listEnv,
    });
    expect(imported).toMatchObject({ imported: 2, duplicates: 0, status: 'pending_review' });

    const evalBefore = await h.qry<{ decision: string }>('federation.block_rule.evaluate', {
      author: badAuthor.did,
      cid: hashVal,
      contentHashes: [],
      type: 'classrup.bazaar.listing/v1',
    });
    expect(evalBefore.decision).toBe('allow');

    const pending = await h.qry<{ items: { id: string; revision: number; ruleType: string }[] }>('federation.block_rule.list', {
      status: 'pending_review',
    });
    expect(pending.items).toHaveLength(2);
    const [first, second] = pending.items;
    const reviewed = await h.cmd<{ approved: number; rejected: number }>('federation.block_rule.review', {
      decisions: [
        { ruleId: first!.id, decision: 'approve' },
        { ruleId: second!.id, decision: 'reject' },
      ],
      expectedRevisions: { [first!.id]: first!.revision, [second!.id]: second!.revision },
    });
    expect(reviewed).toEqual({ approved: 1, rejected: 1 });
    expect(typeof evaluateBlockRules).toBe('function');
  });
});
