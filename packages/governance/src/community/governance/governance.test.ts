import { describe, expect, it } from 'vitest';
import { canonicalJson, sha256Hex, type SignedEnvelope } from '@classrup/kernel';
import { createTestKernel, testDid } from '@classrup/kernel/testing';
import {
  DAY_MS,
  GOVERNANCE_MODULE,
  HOUR_MS,
  communityGovernanceDefinitions,
  computeContentDigest,
  computePublisherFingerprint,
  type CommunityGovernanceOptions,
  type CommunityRelayReceipt,
  type VerifiedGovernanceStatement,
} from './index.ts';

const KP = testDid('z6MkGovPublisherKeyAAAAAAAAAAAAAAAAAAAAAAAAAA');
const KD = testDid('z6MkGovDeciderKeyBBBBBBBBBBBBBBBBBBBBBBBBBBBB');
const KC = testDid('z6MkGovCosignerKeyCCCCCCCCCCCCCCCCCCCCCCCCCCC');
const KL = testDid('z6MkGovLateDeciderKeyDDDDDDDDDDDDDDDDDDDDDDDD');
const M1 = testDid('z6MkGovMemberOneEEEEEEEEEEEEEEEEEEEEEEEEEEEEE');
const M2 = testDid('z6MkGovMemberTwoFFFFFFFFFFFFFFFFFFFFFFFFFFFFF');
const RELAY = 'relay:berlin.example';
const START_MS = Date.parse('2026-11-04T10:00:00.000Z');

async function signEnv(author: string, type: string, payload: unknown, seq = 1, prev: string | null = null): Promise<SignedEnvelope> {
  const sig = await sha256Hex(`${author}|${type}|${canonicalJson(payload)}`);
  return { cid: `sha256-${sig.slice(0, 40)}`, type, author, payload, seq, prev, sig };
}

async function verifyEnv(envelope: unknown): Promise<VerifiedGovernanceStatement> {
  const e = envelope as { cid: string; type: string; author: string; payload: unknown; sig: string };
  const sig = await sha256Hex(`${e.author}|${e.type}|${canonicalJson(e.payload)}`);
  if (sig !== e.sig || e.cid !== `sha256-${sig.slice(0, 40)}`) throw new Error('invalid signature');
  return { type: e.type, author: e.author, cid: e.cid, payload: e.payload };
}

function makeVault(
  principalId: string | undefined,
  extra: Partial<CommunityGovernanceOptions> = {},
  clockStart = START_MS,
) {
  const k = createTestKernel({ start: clockStart });
  const signed: SignedEnvelope[] = [];
  const defs = communityGovernanceDefinitions({
    localPrincipalId: () => principalId,
    signStatement: async (type, payload, seq, prev) => {
      const env = await signEnv(principalId ?? KP, type, payload, seq, prev);
      signed.push(env);
      return env;
    },
    verifyStatement: verifyEnv,
    relayId: () => RELAY,
    ...extra,
  });
  k.registry.add(...defs.all);
  const cmd = (name: string, input: unknown, opts?: Parameters<typeof k.cmd>[2]) => k.cmd(name, input, opts);
  const val = async <T = Record<string, any>>(name: string, input: unknown, opts?: Parameters<typeof k.cmd>[2]): Promise<T> => {
    const r = await k.cmd(name, input, opts);
    if (!r.ok) throw new Error(`${name}: ${r.error.code} ${JSON.stringify(r.error.params)}`);
    return r.value.value as T;
  };
  const askVal = async <T = Record<string, any>>(name: string, input: unknown, opts?: Parameters<typeof k.ask>[2]): Promise<T> => {
    const r = await k.ask(name, input, opts);
    if (!r.ok) throw new Error(`${name}: ${r.error.code} ${JSON.stringify(r.error.params)}`);
    return r.value.value as T;
  };
  const code = (r: { ok: boolean; error?: { code: string } }) => (r.ok ? 'OK' : r.error!.code);
  return { k, defs, signed, cmd, val, askVal, code };
}

describe('F18.S02.M01 Community governance (PS-147)', () => {
  it('registers all 34 commands and queries with module F18.S02.M01', () => {
    const v = makeVault(KP);
    const ops = [...v.k.registry.commands(), ...v.k.registry.queries()].filter((d) => d.module === GOVERNANCE_MODULE);
    expect(ops).toHaveLength(34);
    expect(v.k.registry.commands().filter((d) => d.module === GOVERNANCE_MODULE)).toHaveLength(24);
    expect(v.k.registry.queries().filter((d) => d.module === GOVERNANCE_MODULE)).toHaveLength(10);
  });

  it('authority list enforces V12 (no self-delegation, distinct keys, monotonic versions), preserves tenure, and feeds immutable changelog', async () => {
    const pub = makeVault(KP, {}, START_MS - 30 * DAY_MS);
    const relay = makeVault(undefined, { relayOperatorId: () => KP }, START_MS - 30 * DAY_MS);

    // Self-delegation and duplicates rejected with GOVERNANCE_AUTHORITY_LIST_INVALID.
    expect(pub.code(await pub.cmd('governance.authority_list.draft', { entries: [{ key: KP, role: 'decider' }], expectedVersion: 0 }))).toBe(
      'GOVERNANCE_AUTHORITY_LIST_INVALID',
    );
    expect(
      pub.code(
        await pub.cmd('governance.authority_list.draft', {
          entries: [
            { key: KD, role: 'decider' },
            { key: KD, role: 'cosigner' },
          ],
          expectedVersion: 0,
        }),
      ),
    ).toBe('GOVERNANCE_AUTHORITY_LIST_INVALID');

    // Draft & release v1 with KD (decider) and KC (cosigner).
    const d1 = await pub.val('governance.authority_list.draft', {
      entries: [
        { key: KD, role: 'decider' },
        { key: KC, role: 'cosigner' },
      ],
      expectedVersion: 0,
    });
    expect(d1).toMatchObject({ version: 1, status: 'draft' });
    const r1 = await pub.val('governance.authority_list.release', { expectedVersion: 1, relayIds: [RELAY] });
    expect(r1).toMatchObject({ version: 1, syncState: 'prepared' });
    const list1Env = pub.signed.at(-1)!;

    // Upload to relay and fetch via public relay_get.
    const up1 = await relay.val<{ statementCid: string; relayReceipt: CommunityRelayReceipt }>(
      'governance.policy_proposal.relay_upload',
      { envelope: list1Env },
      { actor: { kind: 'user', id: KP, roles: ['operator'] } },
    );
    expect(up1.statementCid).toBe(list1Env.cid);
    const fetched = await relay.askVal<{ items: { envelope: SignedEnvelope; receipt: CommunityRelayReceipt }[] }>(
      'governance.policy_proposal.relay_get',
      { publisherId: KP, kind: 'authority_list' },
      { actor: { kind: 'anonymous' } },
    );
    expect(fetched.items).toHaveLength(1);
    expect(fetched.items[0]!.envelope.cid).toBe(list1Env.cid);

    // Advance 27 days, add KL (listed only 3 days before proposal) -> changelog records addedKeys/removedKeys.
    pub.k.clock.advance(27 * DAY_MS);
    await pub.val('governance.authority_list.draft', {
      entries: [
        { key: KD, role: 'decider' },
        { key: KC, role: 'cosigner' },
        { key: KL, role: 'decider' },
      ],
      expectedVersion: 1,
    });
    await pub.val('governance.authority_list.release', { expectedVersion: 2, relayIds: [RELAY] });

    const changelog = await pub.askVal<{ items: { kind: string; authorityListVersion?: number; addedKeys?: string[] }[] }>(
      'governance.policy_proposal.changelog',
      { publisherId: KP },
    );
    expect(changelog.items).toHaveLength(2);
    expect(changelog.items[0]).toMatchObject({ kind: 'authority_list', authorityListVersion: 1 });
    expect(changelog.items[1]).toMatchObject({ kind: 'authority_list', authorityListVersion: 2, addedKeys: [KL] });
  });

  it('enforces multi-party cosigning for expedited proposals, relay-anchored comment periods, delegated decider 14d tenure, and full verify checks', async () => {
    const t0 = START_MS - 30 * DAY_MS;
    const pub = makeVault(KP, {}, t0);
    const cosigner = makeVault(KC, {}, t0);
    const decider = makeVault(KD, {}, t0);
    const lateDecider = makeVault(KL, {}, t0);
    const reader = makeVault(M1, {}, t0);
    const relay = makeVault(undefined, { relayOperatorId: () => KP }, t0);

    // Trust KP in all non-publisher vaults.
    const fp = await computePublisherFingerprint(KP);
    for (const v of [cosigner, decider, lateDecider, reader]) {
      await v.val('governance.trusted_publisher.add', {
        publisherDid: KP,
        scopes: ['proposals'],
        fingerprintConfirmed: fp,
      });
    }

    // Release authority list v1 at t0 (KD + KC).
    await pub.val('governance.authority_list.draft', {
      entries: [
        { key: KD, role: 'decider' },
        { key: KC, role: 'cosigner' },
      ],
      expectedVersion: 0,
    });
    await pub.val('governance.authority_list.release', { expectedVersion: 1, relayIds: [RELAY] });
    const list1 = pub.signed.at(-1)!;
    const upList1 = await relay.val<{ relayReceipt: CommunityRelayReceipt }>(
      'governance.policy_proposal.relay_upload',
      { envelope: list1 },
      { actor: { kind: 'user', id: KP, roles: ['operator'] } },
    );
    for (const v of [cosigner, decider, lateDecider, reader]) {
      await v.val('governance.authority_list.receive', {
        envelope: list1,
        receipt: upList1.relayReceipt,
        provenance: { originRelay: RELAY, receivedAt: upList1.relayReceipt.receivedAt },
      });
    }

    // Advance 27 days (3 days before proposal) and add late decider KL.
    for (const v of [pub, cosigner, decider, lateDecider, reader, relay]) v.k.clock.advance(27 * DAY_MS);
    await pub.val('governance.authority_list.draft', {
      entries: [
        { key: KD, role: 'decider' },
        { key: KC, role: 'cosigner' },
        { key: KL, role: 'decider' },
      ],
      expectedVersion: 1,
    });
    await pub.val('governance.authority_list.release', { expectedVersion: 2, relayIds: [RELAY] });
    const list2 = pub.signed.at(-1)!;
    const upList2 = await relay.val<{ relayReceipt: CommunityRelayReceipt }>(
      'governance.policy_proposal.relay_upload',
      { envelope: list2 },
      { actor: { kind: 'user', id: KP, roles: ['operator'] } },
    );
    for (const v of [cosigner, decider, lateDecider, reader]) {
      await v.val('governance.authority_list.receive', {
        envelope: list2,
        receipt: upList2.relayReceipt,
        provenance: { originRelay: RELAY, receivedAt: upList2.relayReceipt.receivedAt },
      });
    }

    // Advance 3 days to START_MS (KD has 30d tenure, KL has only 3d tenure < 14d).
    for (const v of [pub, cosigner, decider, lateDecider, reader, relay]) v.k.clock.advance(3 * DAY_MS);

    const proposedChange = { counterfeit_goods: { action: 'block', keywords: ['replica'] } };
    const changeDigest = await computeContentDigest(proposedChange);

    // Normal proposal < 72h without expedited is rejected.
    expect(
      pub.code(
        await pub.cmd('governance.policy_proposal.draft', {
          title: 'Too short period',
          summary: 'Attempting a 24 hour comment period without expedited flag.',
          targetType: 'prohibited_rule',
          targetRefs: ['counterfeit_goods'],
          proposedChange,
          changelogEntry: 'Block counterfeit replica goods.',
          commentPeriodHours: 24,
        }),
      ),
    ).toBe('GOVERNANCE_PROPOSAL_PERIOD_INVALID');

    // Expedited 24h proposal requires cosign before open!
    const drafted = await pub.val<{ proposalId: string; revision: number; changeDigest: string }>('governance.policy_proposal.draft', {
      title: 'Block counterfeit listings',
      summary: 'Urgent scam wave requires blocking counterfeit replica listings across the relay.',
      targetType: 'prohibited_rule',
      targetRefs: ['counterfeit_goods'],
      proposedChange,
      changelogEntry: 'Add counterfeit goods blocking rule.',
      commentPeriodHours: 24,
      expedited: true,
      expeditedReason: 'Active counterfeit scam wave harming local buyers.',
      coSignerId: KC,
    });
    expect(drafted.changeDigest).toBe(changeDigest);

    // Opening before request_cosign + cosign fails with GOVERNANCE_PROPOSAL_PERIOD_INVALID.
    expect(
      pub.code(
        await pub.cmd('governance.policy_proposal.open', {
          proposalId: drafted.proposalId,
          expectedRevision: drafted.revision,
          relayIds: [RELAY],
        }),
      ),
    ).toBe('GOVERNANCE_PROPOSAL_PERIOD_INVALID');

    // Request cosign -> cosigner receives draft & signs cosign -> publisher receives cosign & opens!
    const req = await pub.val<{ proposalCid: string; revision: number }>('governance.policy_proposal.request_cosign', {
      proposalId: drafted.proposalId,
      expectedRevision: drafted.revision,
    });
    const draftEnv = pub.signed.at(-1)!;
    await cosigner.val('governance.policy_proposal.receive', {
      envelope: draftEnv,
      provenance: { receivedAt: cosigner.k.clock.iso() },
    });
    const cs = await cosigner.val<{ cosignCid: string }>('governance.policy_proposal.cosign', {
      proposalCid: req.proposalCid,
      relayIds: [RELAY],
    });
    const cosignEnv = cosigner.signed.at(-1)!;
    expect(cs.cosignCid).toBe(cosignEnv.cid);

    await pub.val('governance.policy_proposal.receive', {
      envelope: cosignEnv,
      provenance: { receivedAt: pub.k.clock.iso() },
    });

    const opened = await pub.val<{ proposalCid: string; revision: number }>('governance.policy_proposal.open', {
      proposalId: drafted.proposalId,
      expectedRevision: req.revision,
      relayIds: [RELAY],
    });
    expect(opened.proposalCid).toBe(req.proposalCid);

    // Relay anchors the proposal receipt.
    const upProp = await relay.val<{ relayReceipt: CommunityRelayReceipt }>(
      'governance.policy_proposal.relay_upload',
      { envelope: draftEnv },
      { actor: { kind: 'user', id: KP, roles: ['operator'] } },
    );

    for (const v of [decider, lateDecider, reader]) {
      await v.val('governance.policy_proposal.receive', {
        envelope: draftEnv,
        receipt: upProp.relayReceipt,
        provenance: { originRelay: RELAY, receivedAt: upProp.relayReceipt.receivedAt },
      });
    }

    // Deciding BEFORE 24h comment period elapses fails with CONFLICT_STATE.
    expect(
      decider.code(
        await decider.cmd('governance.policy_proposal.decide', {
          proposalCid: opened.proposalCid,
          outcome: 'approved',
          rationale: 'Attempted premature approval before comment period.',
          relayIds: [RELAY],
        }),
      ),
    ).toBe('CONFLICT_STATE');

    // Advance 25 hours so anchored comment period ends.
    for (const v of [pub, cosigner, decider, lateDecider, reader, relay]) v.k.clock.advance(25 * HOUR_MS);

    // Self-decision by publisher (KP) fails, co-signer (KC) fails, late decider (KL, <14d tenure) fails!
    await pub.val('governance.policy_proposal.receive', {
      envelope: draftEnv,
      receipt: upProp.relayReceipt,
      provenance: { originRelay: RELAY, receivedAt: upProp.relayReceipt.receivedAt },
    });
    expect(
      pub.code(
        await pub.cmd('governance.policy_proposal.decide', {
          proposalCid: opened.proposalCid,
          outcome: 'approved',
          rationale: 'Publisher trying to approve own proposal.',
          relayIds: [RELAY],
        }),
      ),
    ).toBe('GOVERNANCE_PROPOSAL_SELF_DECISION');

    await cosigner.val('governance.policy_proposal.receive', {
      envelope: draftEnv,
      receipt: upProp.relayReceipt,
      provenance: { originRelay: RELAY, receivedAt: upProp.relayReceipt.receivedAt },
    });
    expect(
      cosigner.code(
        await cosigner.cmd('governance.policy_proposal.decide', {
          proposalCid: opened.proposalCid,
          outcome: 'approved',
          rationale: 'Co-signer trying to decide same proposal.',
          relayIds: [RELAY],
        }),
      ),
    ).toBe('GOVERNANCE_PROPOSAL_SELF_DECISION');

    expect(
      lateDecider.code(
        await lateDecider.cmd('governance.policy_proposal.decide', {
          proposalCid: opened.proposalCid,
          outcome: 'approved',
          rationale: 'Late decider with only 3 days tenure trying to decide.',
          relayIds: [RELAY],
        }),
      ),
    ).toBe('GOVERNANCE_PROPOSAL_SELF_DECISION');

    // Delegated decider KD (30d tenure) approves!
    const dec = await decider.val<{ decisionCid: string; status: string }>('governance.policy_proposal.decide', {
      proposalCid: opened.proposalCid,
      outcome: 'approved',
      rationale: 'Community feedback confirmed counterfeit scam risk; rule approved.',
      relayIds: [RELAY],
    });
    expect(dec.status).toBe('approved');
    const decEnv = decider.signed.at(-1)!;

    // Upload decision to relay (delegated decider accepted by CAP-9!) -> relay receipt anchors V11.
    const upDec = await relay.val<{ relayReceipt: CommunityRelayReceipt }>(
      'governance.policy_proposal.relay_upload',
      { envelope: decEnv },
      { actor: { kind: 'user', id: KD, roles: ['member'] } },
    );

    // Reader receives decision WITHOUT receipt -> verify returns period_not_elapsed (V11).
    await reader.val('governance.policy_proposal.receive', {
      envelope: decEnv,
      provenance: { originRelay: RELAY, receivedAt: reader.k.clock.iso() },
    });
    const noReceiptVerify = await reader.askVal('governance.policy_proposal.verify', {
      proposalId: drafted.proposalId,
      publisherId: KP,
      targetType: 'prohibited_rule',
      targetRefs: ['counterfeit_goods'],
      changeDigest,
      asOf: reader.k.clock.iso(),
      asOfSource: 'relay_receipt',
    });
    expect(noReceiptVerify).toMatchObject({ valid: false, reason: 'period_not_elapsed' });

    // Reader receives decision WITH relay receipt -> verify succeeds!
    await reader.val('governance.policy_proposal.receive', {
      envelope: decEnv,
      receipt: upDec.relayReceipt,
      provenance: { originRelay: RELAY, receivedAt: upDec.relayReceipt.receivedAt },
    });
    const asOfValid = new Date(Date.parse(upDec.relayReceipt.receivedAt) + DAY_MS).toISOString();
    const okVerify = await reader.askVal('governance.policy_proposal.verify', {
      proposalId: drafted.proposalId,
      publisherId: KP,
      targetType: 'prohibited_rule',
      targetRefs: ['counterfeit_goods'],
      changeDigest,
      asOf: asOfValid,
      asOfSource: 'relay_receipt',
    });
    expect(okVerify).toMatchObject({ valid: true, decisionCid: dec.decisionCid, asOfIsClaim: false });

    // Check negative verify reasons: publisher_mismatch, target_mismatch, content_mismatch, already_used, expired.
    expect(
      await reader.askVal('governance.policy_proposal.verify', {
        proposalId: drafted.proposalId,
        publisherId: M2,
        targetType: 'prohibited_rule',
        targetRefs: ['counterfeit_goods'],
        changeDigest,
        asOf: asOfValid,
        asOfSource: 'relay_receipt',
      }),
    ).toMatchObject({ valid: false, reason: 'publisher_mismatch' });

    expect(
      await reader.askVal('governance.policy_proposal.verify', {
        proposalId: drafted.proposalId,
        publisherId: KP,
        targetType: 'prohibited_rule',
        targetRefs: ['other_rule'],
        changeDigest,
        asOf: asOfValid,
        asOfSource: 'relay_receipt',
      }),
    ).toMatchObject({ valid: false, reason: 'target_mismatch' });

    expect(
      await reader.askVal('governance.policy_proposal.verify', {
        proposalId: drafted.proposalId,
        publisherId: KP,
        targetType: 'prohibited_rule',
        targetRefs: ['counterfeit_goods'],
        changeDigest: 'sha256-0000000000000000000000000000000000000000',
        asOf: asOfValid,
        asOfSource: 'relay_receipt',
      }),
    ).toMatchObject({ valid: false, reason: 'content_mismatch' });

    expect(
      await reader.askVal('governance.policy_proposal.verify', {
        proposalId: drafted.proposalId,
        publisherId: KP,
        targetType: 'prohibited_rule',
        targetRefs: ['counterfeit_goods'],
        changeDigest,
        asOf: asOfValid,
        asOfSource: 'relay_receipt',
        priorDecisionCids: [dec.decisionCid],
      }),
    ).toMatchObject({ valid: false, reason: 'already_used' });

    expect(
      await reader.askVal('governance.policy_proposal.verify', {
        proposalId: drafted.proposalId,
        publisherId: KP,
        targetType: 'prohibited_rule',
        targetRefs: ['counterfeit_goods'],
        changeDigest,
        asOf: new Date(Date.parse(upDec.relayReceipt.receivedAt) + 31 * DAY_MS).toISOString(),
        asOfSource: 'relay_receipt',
      }),
    ).toMatchObject({ valid: false, reason: 'expired' });

    // Queries get, list, changelog all return the approved proposal cleanly.
    const got = await reader.askVal('governance.policy_proposal.get', { proposalId: drafted.proposalId });
    expect(got['proposal']).toMatchObject({ status: 'approved', decisionCid: dec.decisionCid });
    const listed = await reader.askVal('governance.policy_proposal.list', { publisherId: KP, status: 'approved' });
    expect(listed['items']).toHaveLength(1);
    const log = await reader.askVal<{ items: { kind: string; proposalId?: string }[] }>('governance.policy_proposal.changelog', {
      publisherId: KP,
      targetType: 'prohibited_rule',
    });
    expect(log.items).toHaveLength(1);
    expect(log.items[0]!.proposalId).toBe(drafted.proposalId);
  });

  it('detects offline withdrawal + decision conflict in either delivery order and refuses verification', async () => {
    const t0 = START_MS - 20 * DAY_MS;
    const pub = makeVault(KP, {}, t0);
    const decider = makeVault(KD, {}, t0);
    const vOrderA = makeVault(M1, {}, t0);
    const vOrderB = makeVault(M2, {}, t0);
    const relay = makeVault(undefined, { relayOperatorId: () => KP }, t0);

    const fp = await computePublisherFingerprint(KP);
    for (const v of [decider, vOrderA, vOrderB]) {
      await v.val('governance.trusted_publisher.add', { publisherDid: KP, scopes: ['proposals'], fingerprintConfirmed: fp });
    }
    await pub.val('governance.authority_list.draft', { entries: [{ key: KD, role: 'decider' }], expectedVersion: 0 });
    await pub.val('governance.authority_list.release', { expectedVersion: 1, relayIds: [RELAY] });
    const listEnv = pub.signed.at(-1)!;
    const upList = await relay.val<{ relayReceipt: CommunityRelayReceipt }>(
      'governance.policy_proposal.relay_upload',
      { envelope: listEnv },
      { actor: { kind: 'user', id: KP, roles: ['operator'] } },
    );
    for (const v of [decider, vOrderA, vOrderB]) {
      await v.val('governance.authority_list.receive', {
        envelope: listEnv,
        receipt: upList.relayReceipt,
        provenance: { originRelay: RELAY, receivedAt: upList.relayReceipt.receivedAt },
      });
    }

    for (const v of [pub, decider, vOrderA, vOrderB, relay]) v.k.clock.advance(20 * DAY_MS);
    const proposedChange = { eu_de: { minimumAge: 16 } };
    const changeDigest = await computeContentDigest(proposedChange);
    const d = await pub.val<{ proposalId: string; revision: number }>('governance.policy_proposal.draft', {
      title: 'Update EU profile',
      summary: 'Update minimum age setting for the regional jurisdiction profile.',
      targetType: 'jurisdiction_profile',
      targetRefs: ['eu_de'],
      proposedChange,
      changelogEntry: 'Set EU profile minimum age to 16.',
      commentPeriodHours: 72,
    });
    const op = await pub.val<{ proposalCid: string; revision: number }>('governance.policy_proposal.open', {
      proposalId: d.proposalId,
      expectedRevision: d.revision,
      relayIds: [RELAY],
    });
    const propEnv = pub.signed.at(-1)!;
    const upProp = await relay.val<{ relayReceipt: CommunityRelayReceipt }>(
      'governance.policy_proposal.relay_upload',
      { envelope: propEnv },
      { actor: { kind: 'user', id: KP, roles: ['operator'] } },
    );
    for (const v of [decider, vOrderA, vOrderB]) {
      await v.val('governance.policy_proposal.receive', {
        envelope: propEnv,
        receipt: upProp.relayReceipt,
        provenance: { originRelay: RELAY, receivedAt: upProp.relayReceipt.receivedAt },
      });
    }

    for (const v of [pub, decider, vOrderA, vOrderB, relay]) v.k.clock.advance(73 * HOUR_MS);

    // Publisher withdraws offline while decider approves offline!
    await pub.val('governance.policy_proposal.withdraw', { proposalId: d.proposalId, expectedRevision: op.revision, relayIds: [RELAY] });
    const withdrawEnv = pub.signed.at(-1)!;

    await decider.val('governance.policy_proposal.decide', {
      proposalCid: op.proposalCid,
      outcome: 'approved',
      rationale: 'Offline approval signed independently.',
      relayIds: [RELAY],
    });
    const decEnv = decider.signed.at(-1)!;
    const upDec = await relay.val<{ relayReceipt: CommunityRelayReceipt }>(
      'governance.policy_proposal.relay_upload',
      { envelope: decEnv },
      { actor: { kind: 'user', id: KD, roles: ['member'] } },
    );

    // Order A: withdrawal first, then decision -> conflicted!
    await vOrderA.val('governance.policy_proposal.receive', {
      envelope: withdrawEnv,
      provenance: { receivedAt: vOrderA.k.clock.iso() },
    });
    const resA = await vOrderA.val('governance.policy_proposal.receive', {
      envelope: decEnv,
      receipt: upDec.relayReceipt,
      provenance: { receivedAt: vOrderA.k.clock.iso() },
    });
    expect(resA).toMatchObject({ status: 'conflicted', conflicted: true });

    // Order B: decision first, then withdrawal -> conflicted!
    await vOrderB.val('governance.policy_proposal.receive', {
      envelope: decEnv,
      receipt: upDec.relayReceipt,
      provenance: { receivedAt: vOrderB.k.clock.iso() },
    });
    const resB = await vOrderB.val('governance.policy_proposal.receive', {
      envelope: withdrawEnv,
      provenance: { receivedAt: vOrderB.k.clock.iso() },
    });
    expect(resB).toMatchObject({ status: 'conflicted', conflicted: true });

    // Both vaults return valid: false, reason: conflicted on verify!
    for (const v of [vOrderA, vOrderB]) {
      const ver = await v.askVal('governance.policy_proposal.verify', {
        proposalId: d.proposalId,
        publisherId: KP,
        targetType: 'jurisdiction_profile',
        targetRefs: ['eu_de'],
        changeDigest,
        asOf: v.k.clock.iso(),
        asOfSource: 'relay_receipt',
      });
      expect(ver).toMatchObject({ valid: false, reason: 'conflicted' });
    }
  });

  it('supports member comments, 5-comment limit, tombstone withdrawal wiping body, relay_list auth, moderator hiding, and block filtering', async () => {
    const pub = makeVault(KP);
    const member = makeVault(M1);
    const blockedSet = new Set<string>([M2]);
    const reader = makeVault(M1, { isAuthorBlocked: (did) => blockedSet.has(did) });
    const relay = makeVault(undefined, { relayOperatorId: () => KP });

    const fp = await computePublisherFingerprint(KP);
    await member.val('governance.trusted_publisher.add', { publisherDid: KP, scopes: ['proposals'], fingerprintConfirmed: fp });
    await reader.val('governance.trusted_publisher.add', { publisherDid: KP, scopes: ['proposals'], fingerprintConfirmed: fp });

    const d = await pub.val<{ proposalId: string; revision: number }>('governance.policy_proposal.draft', {
      title: 'Category change',
      summary: 'Proposal open for public comment from relay members.',
      targetType: 'category',
      targetRefs: ['cat_1'],
      proposedChange: { cat_1: { restricted: true } },
      changelogEntry: 'Mark cat_1 as restricted.',
      commentPeriodHours: 72,
    });
    const op = await pub.val<{ proposalCid: string }>('governance.policy_proposal.open', {
      proposalId: d.proposalId,
      expectedRevision: d.revision,
      relayIds: [RELAY],
    });
    const propEnv = pub.signed.at(-1)!;
    const upProp = await relay.val<{ relayReceipt: CommunityRelayReceipt }>(
      'governance.policy_proposal.relay_upload',
      { envelope: propEnv },
      { actor: { kind: 'user', id: KP, roles: ['operator'] } },
    );

    for (const v of [member, reader]) {
      await v.val('governance.policy_proposal.receive', {
        envelope: propEnv,
        receipt: upProp.relayReceipt,
        provenance: { originRelay: RELAY, receivedAt: upProp.relayReceipt.receivedAt },
      });
    }

    // Post 5 comments (6th fails with GOVERNANCE_COMMENT_LIMIT).
    const commentIds: string[] = [];
    for (let i = 0; i < 5; i++) {
      const c = await member.val<{ commentId: string }>('governance.policy_comment.post', {
        proposalCid: op.proposalCid,
        body: `Member comment number ${i + 1}`,
        relayId: RELAY,
      });
      commentIds.push(c.commentId);
      const env = member.signed.at(-1)!;
      const acc = await relay.val<{ relayReceipt: CommunityRelayReceipt }>('governance.policy_comment.accept', { envelope: env });
      await reader.val('governance.policy_comment.receive', {
        envelope: env,
        receipt: acc.relayReceipt,
        provenance: { originRelay: RELAY, receivedAt: acc.relayReceipt.receivedAt },
      });
    }
    expect(
      member.code(await member.cmd('governance.policy_comment.post', { proposalCid: op.proposalCid, body: 'Sixth comment', relayId: RELAY })),
    ).toBe('GOVERNANCE_COMMENT_LIMIT');

    // Blocked author M2 comment is dropped silently in reader.
    const m2 = makeVault(M2);
    await m2.val('governance.trusted_publisher.add', { publisherDid: KP, scopes: ['proposals'], fingerprintConfirmed: fp });
    await m2.val('governance.policy_proposal.receive', {
      envelope: propEnv,
      receipt: upProp.relayReceipt,
      provenance: { originRelay: RELAY, receivedAt: upProp.relayReceipt.receivedAt },
    });
    await m2.val('governance.policy_comment.post', { proposalCid: op.proposalCid, body: 'Blocked author comment', relayId: RELAY });
    const m2Env = m2.signed.at(-1)!;
    const dropped = await reader.val('governance.policy_comment.receive', {
      envelope: m2Env,
      provenance: { originRelay: RELAY, receivedAt: reader.k.clock.iso() },
    });
    expect(dropped).toEqual({ stored: false });

    // Anonymous relay_list returns UNAUTHENTICATED; authenticated member gets items.
    const anonList = await relay.k.ask('governance.policy_comment.relay_list', { proposalCid: op.proposalCid }, { actor: { kind: 'anonymous' } });
    expect(anonList.ok ? 'OK' : anonList.error.code).toBe('UNAUTHENTICATED');

    // Withdraw first comment -> tombstone wipes body on vault, relay and reader!
    await member.val('governance.policy_comment.withdraw', { commentId: commentIds[0]!, relayIds: [RELAY] });
    const tombEnv = member.signed.at(-1)!;
    await relay.val('governance.policy_comment.relay_withdraw', { tombstoneEnvelope: tombEnv });
    await reader.val('governance.policy_comment.receive', {
      envelope: tombEnv,
      provenance: { originRelay: RELAY, receivedAt: reader.k.clock.iso() },
    });

    // Moderator hides second comment on relay (audit preserved, hidden from visible list).
    await relay.val(
      'governance.policy_comment.hide',
      { commentId: commentIds[1]!, reasonKey: 'moderation.abuse.harassment' },
      { actor: { kind: 'user', id: KP, roles: ['moderator'] } },
    );

    const relayListed = await relay.askVal<{ items: { status: string }[]; tombstones: { commentCid: string }[] }>(
      'governance.policy_comment.relay_list',
      { proposalCid: op.proposalCid },
      { actor: { kind: 'user', id: M1, roles: ['member'] } },
    );
    expect(relayListed.tombstones).toHaveLength(1);
    expect(relayListed.items).toHaveLength(4);
    expect(relayListed.items.some((i) => i.status === 'hidden')).toBe(true);

    const readerListed = await reader.askVal<{ items: { id: string }[] }>('governance.policy_comment.list', { proposalId: d.proposalId });
    expect(readerListed.items).toHaveLength(4);
  });

  it('enforces user-controlled publisher trust lists (fingerprint check, 10-publisher cap, pause/resume) and pending_statement lifecycle', async () => {
    const appliedCids: string[] = [];
    const owner = makeVault(M1, {
      pendingApplyHandlers: {
        'classrup.governance.rule_pack/v1': (_ctx, input) => {
          appliedCids.push(input.envelope.cid);
          return { applied: true };
        },
      },
    });

    const fp = await computePublisherFingerprint(KP);

    // Sync/system callers cannot add trust (V14).
    expect(
      owner.code(
        await owner.cmd(
          'governance.trusted_publisher.add',
          { publisherDid: KP, scopes: ['rules'], fingerprintConfirmed: fp },
          { actor: { kind: 'system', id: 'sync-ingest', roles: ['system'] } },
        ),
      ),
    ).toBe('FORBIDDEN');

    // Wrong fingerprint rejected.
    expect(
      owner.code(
        await owner.cmd('governance.trusted_publisher.add', {
          publisherDid: KP,
          scopes: ['rules'],
          fingerprintConfirmed: 'AAAAAAAAAAAAAAAA',
        }),
      ),
    ).toBe('VALIDATION_FAILED');

    // Hold untrusted statement in pending inbox.
    const held1 = await owner.val<{ pendingId: string }>('governance.pending_statement.hold', {
      envelope: { cid: 'sha256-pack1', type: 'classrup.governance.rule_pack/v1' },
      scope: 'rules',
      publisherDid: KP,
      reason: 'untrusted_publisher',
      ownerModule: 'F18.S01.M02',
    });
    expect(held1.pendingId).toBeTruthy();

    // Trusting KP with confirmed fingerprint releases held pending statement!
    const added = await owner.val<{ releasedPendingCount: number }>('governance.trusted_publisher.add', {
      publisherDid: KP,
      scopes: ['rules', 'taxonomy'],
      fingerprintConfirmed: fp,
      pinned: true,
    });
    expect(added.releasedPendingCount).toBe(1);
    expect(appliedCids).toEqual(['sha256-pack1']);

    // Check trust status, pause, hold while paused, resume releases it.
    expect(await owner.askVal('governance.trusted_publisher.check', { publisherDid: KP, scope: 'rules' })).toEqual({
      trusted: true,
      paused: false,
      pinned: true,
      fingerprint: fp,
    });
    await owner.val('governance.trusted_publisher.pause', { publisherDid: KP });
    expect(await owner.askVal('governance.trusted_publisher.check', { publisherDid: KP, scope: 'rules' })).toMatchObject({
      trusted: false,
      paused: true,
    });
    await owner.val('governance.pending_statement.hold', {
      envelope: { cid: 'sha256-pack2', type: 'classrup.governance.rule_pack/v1' },
      scope: 'rules',
      publisherDid: KP,
      reason: 'paused_publisher',
      ownerModule: 'F18.S01.M02',
    });
    const resumed = await owner.val<{ releasedPendingCount: number }>('governance.trusted_publisher.resume', { publisherDid: KP });
    expect(resumed.releasedPendingCount).toBe(1);
    expect(appliedCids).toEqual(['sha256-pack1', 'sha256-pack2']);

    // Owner explicit pending_statement.apply and pending_statement.refuse.
    const reviewItem = await owner.val<{ pendingId: string }>('governance.pending_statement.hold', {
      envelope: { cid: 'sha256-pack3', type: 'classrup.governance.rule_pack/v1' },
      scope: 'rules',
      publisherDid: KP,
      reason: 'owner_review',
      ownerModule: 'F18.S01.M02',
    });
    const appRes = await owner.val('governance.pending_statement.apply', { pendingId: reviewItem.pendingId });
    expect(appRes).toMatchObject({ status: 'applied' });

    const refuseItem = await owner.val<{ pendingId: string }>('governance.pending_statement.hold', {
      envelope: { cid: 'sha256-pack4', type: 'classrup.governance.rule_pack/v1' },
      scope: 'rules',
      publisherDid: KP,
      reason: 'owner_review',
      ownerModule: 'F18.S01.M02',
    });
    const refRes = await owner.val('governance.pending_statement.refuse', { pendingId: refuseItem.pendingId });
    expect(refRes).toEqual({ pendingId: refuseItem.pendingId, status: 'refused' });

    const pendList = await owner.askVal<{ items: { status: string }[] }>('governance.pending_statement.list', { status: 'refused' });
    expect(pendList.items).toHaveLength(1);

    // Partial scope removal + 10 user-trusted publisher cap.
    const rem = await owner.val('governance.trusted_publisher.remove', { publisherDid: KP, scopes: ['taxonomy'] });
    expect(rem).toEqual({ publisherDid: KP, remainingScopes: ['rules'] });
    const listRes = await owner.askVal<{ items: { publisherDid: string }[] }>('governance.trusted_publisher.list', { scope: 'rules' });
    expect(listRes.items.map((i) => i.publisherDid)).toEqual([KP]);

    for (let i = 0; i < 9; i++) {
      const extraDid = testDid(`z6MkExtraPub${String(i).padStart(2, '0')}AAAAAAAAAAAAAAAAAAAAAAAAAAA`);
      const extraFp = await computePublisherFingerprint(extraDid);
      await owner.val('governance.trusted_publisher.add', {
        publisherDid: extraDid,
        scopes: ['rules'],
        fingerprintConfirmed: extraFp,
      });
    }
    const eleventhDid = testDid('z6MkExtraPub11AAAAAAAAAAAAAAAAAAAAAAAAAAAAA');
    const eleventhFp = await computePublisherFingerprint(eleventhDid);
    expect(
      owner.code(
        await owner.cmd('governance.trusted_publisher.add', {
          publisherDid: eleventhDid,
          scopes: ['rules'],
          fingerprintConfirmed: eleventhFp,
        }),
      ),
    ).toBe('GOVERNANCE_TRUST_LIMIT');
  });
});
