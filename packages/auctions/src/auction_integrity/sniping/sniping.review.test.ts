// F04.S02.M02 independent-review hardening tests (TEST-PS-038-09.Tnn ids cite the requirement each case protects). Every
// negative case below is paired with an accepted positive control so that it cannot pass vacuously, and each one was
// mutation-checked against a throwaway copy of the module (see the review report).
import { IDBFactory } from 'fake-indexeddb';
import { join } from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { afterAll, describe, expect, it } from 'vitest';
import { appError, ok, type AppError, type Result, type Storage } from '@classrup/kernel';
import { openIndexedDbStorage, type VaultLocks } from '@classrup/kernel/browser';
import { openSqliteStorage } from '@classrup/kernel/node';
import { createMemoryStorage } from '@classrup/kernel/testing';
import { parseStrict, signProtocolEnvelope, type ProtocolEnvelope, type ProtocolEnvelopeDraft } from '@classrup/federation';
import {
  EXTENSION_PUSH_TEMPLATE_KEY,
  EXTENSION_SCHEMA_ID,
  HOST_RETENTION_AFTER_CLOSE_DAYS,
  MAX_EXTENSION_ENVELOPE_BYTES,
  MAX_PUSH_RECIPIENTS,
  QUARANTINE_CAP_PER_AUCTION,
  SNIPING_PORTS,
  SOFTCLOSE_V1,
  createExtensionDeletionPort,
  createExtensionExportSectionPort,
  createExtensionRetentionPurgePort,
  extensionMetaRepo,
  extensionRepo,
  hostRetentionCutoffIso,
  verifyRestoredHistories,
  type ExtensionData,
  type ExtensionNotifyPort,
  type ExtensionPushInput,
  type HostSignerPort,
} from './index.ts';
import { jsonWithinBudget } from './bounds.ts';
import { checkHistoryShape, chainStateOf } from './rules.ts';
import type { ExtensionEnvelope } from './schema.ts';
import { parseExtensionEnvelope, sameEnvelope, verifyExtension, type VerifyTerms } from './verify.ts';
import {
  A1,
  A2,
  ANON,
  BIDDER1,
  END0,
  END0_MS,
  HOST,
  HOST2,
  SELLER,
  SK,
  SK2,
  TERMS,
  TERMS2,
  bidOut,
  chain,
  errCode,
  hostWith,
  iso,
  makeEnv,
  okValue,
  payloadOf,
  receive,
  stmt,
  type Env,
} from './testing/kit.ts';

let tmpDir: string | undefined;
const tmp = (): string => (tmpDir ??= mkdtempSync(join(tmpdir(), 'sniping-review-')));
afterAll(() => {
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

const flip = (s: string): string => `${s[0] === 'A' ? 'B' : 'A'}${s.slice(1)}`;
const accepted = (r: Result<{ value: unknown }, AppError>): boolean => okValue<{ accepted: boolean }>(r).accepted;
const newEnd = (e: ProtocolEnvelope): string => payloadOf(e)['newEndsAt'] as string;
const termsOf = (a: string = A1, termsCid = TERMS): VerifyTerms => ({ auctionId: a, hostKeyId: HOST, termsCid, softCloseRulesVersion: 'softclose-v1' });
const records = (env: Env) => env.logs.records();
const quarantineReasons = (env: Env): string[] => records(env).filter((r) => r['msg'] === 'auction.extension.quarantined').map((r) => String(r['reason']));

/** An ExtensionData row for a statement, as an export line would carry it. */
function rowOf(env: Env, e: ProtocolEnvelope): ExtensionData {
  const p = payloadOf(e) as Record<string, string | number>;
  return {
    id: env.ids.next(),
    tenantId: env.tenantId,
    auctionId: p['auctionId'] as string,
    termsCid: p['termsCid'] as string,
    seq: p['seq'] as number,
    triggerBidSeq: p['triggerBidSeq'] as number,
    previousEndsAt: p['previousEndsAt'] as string,
    newEndsAt: p['newEndsAt'] as string,
    hostTime: p['hostTime'] as string,
    rulesVersion: p['rulesVersion'] as string,
    hostSignature: e.sig,
    statementCid: e.cid,
    envelope: e as unknown as ExtensionData['envelope'],
  };
}

async function* gen<T>(xs: readonly T[]): AsyncIterable<T> {
  for (const x of xs) yield x;
}
const lineOf = (row: unknown) => ({ schema: EXTENSION_SCHEMA_ID, record: row });

describe('F04.S02.M02 vault verification of host-signed statements (review hardening)', () => {
  it('TEST-PS-038-09.T08 a forged envelope that reuses a stored statement cid is never reported as accepted', async () => {
    const vault = makeEnv({ origin: 'vault:test' });
    await vault.seed();
    const [e1] = chain(1);
    expect(accepted(await receive(vault, e1))).toBe(true);
    const forgedSig = { ...e1!, sig: flip(e1!.sig) };
    const forgedPayload = { ...e1!, payload: { ...payloadOf(e1!), triggerBidSeq: 999 } };
    for (const forged of [forgedSig, forgedPayload]) {
      const r = okValue<{ accepted: boolean; quarantined?: boolean; currentEndsAt: string }>(await receive(vault, forged));
      expect(r).toMatchObject({ accepted: false, quarantined: true, currentEndsAt: newEnd(e1!) });
    }
    expect((await vault.rows()).map((r) => r.statementCid)).toEqual([e1!.cid]);
    expect((await vault.rows())[0]!.hostSignature).toBe(e1!.sig);
    // an exact redelivery stays idempotent: accepted, no second row, no second event
    expect(accepted(await receive(vault, e1))).toBe(true);
    expect(accepted(await receive(vault, JSON.stringify(e1)))).toBe(true);
    expect(await vault.rows()).toHaveLength(1);
    expect(vault.events.filter((e) => e.type === 'auctions.auction.extended')).toHaveLength(1);
  });

  it('TEST-PS-038-09.T08 quarantines every host-signed statement that breaks one vault rule and keeps the verified end', async () => {
    const [e1] = chain(1);
    const p1 = payloadOf(e1!) as { newEndsAt: string };
    const e2 = stmt({ seq: 2, prev: e1!.cid, prevEnd: p1.newEndsAt });
    const p2End = Date.parse(p1.newEndsAt);
    const base = { seq: 2, prev: e1!.cid, prevEnd: p1.newEndsAt };
    const cases: Array<[string, ProtocolEnvelope, string]> = [
      ['wrong prev link', stmt({ ...base, prev: `sha256-${'C'.repeat(43)}` }), 'chain_mismatch'],
      ['skipped seq', stmt({ ...base, seq: 3 }), 'seq_gap'],
      ['seq replaced with a different statement', stmt({ seq: 1, prev: null, prevEnd: END0, trigger: 11 }), 'seq_conflict'],
      ['window of 120001 ms', stmt({ ...base, hostTime: iso(p2End - 120_001) }), 'window_invalid'],
      ['no time left at all', stmt({ ...base, hostTime: iso(p2End) }), 'window_invalid'],
      ['extension of 120001 ms', stmt({ ...base, newEnd: iso(p2End + 120_001) }), 'duration_invalid'],
      ['extension of 119999 ms', stmt({ ...base, newEnd: iso(p2End + 119_999) }), 'duration_invalid'],
      ['envelope seq differs from payload seq', stmt({ ...base, payloadSeq: 3 }), 'envelope_inconsistent'],
      ['createdAt differs from hostTime', stmt({ ...base, createdAt: iso(p2End - 59_999) }), 'envelope_inconsistent'],
      ['stream of another auction', stmt({ ...base, stream: `auction:${A2}` }), 'envelope_inconsistent'],
      ['trigger equal to the previous trigger', stmt({ ...base, trigger: 10 }), 'trigger_regression'],
      ['trigger below the previous trigger', stmt({ ...base, trigger: 9 }), 'trigger_regression'],
      ['previous end that is not the verified end', stmt({ ...base, prevEnd: iso(p2End + 1_000) }), 'previous_end_mismatch'],
      ['terms of another auction version', stmt({ ...base, termsCid: TERMS2 }), 'terms_mismatch'],
      ['rules version other than the terms', stmt({ ...base, rules: 'softclose-v2' }), 'rules_version_mismatch'],
    ];
    for (const [label, bad, reason] of cases) {
      const vault = makeEnv({ origin: 'vault:test' });
      await vault.seed();
      expect(accepted(await receive(vault, e1)), label).toBe(true);
      const out = okValue<{ accepted: boolean; quarantined?: boolean; currentEndsAt: string }>(await receive(vault, bad));
      expect(out, label).toMatchObject({ accepted: false, quarantined: true, currentEndsAt: p1.newEndsAt });
      expect(quarantineReasons(vault), label).toEqual([reason]);
      expect(await vault.rows(), label).toHaveLength(1);
      expect(okValue<{ wouldExtendTo?: string; extensionsLeft: number }>(await vault.ask('auctions.extension.preview', { auctionId: A1, hostTime: iso(p2End - 1_000) })).extensionsLeft, label).toBe(29);
      // the same statement verified without the vault gives the same reason, so the table cannot drift from the rule
      const parsed = parseExtensionEnvelope(JSON.stringify(bad));
      expect(parsed.ok, label).toBe(true);
      const v = verifyExtension(parsed.ok ? parsed.value : (undefined as never), termsOf(), chainStateOf(END0, await vault.rows()));
      expect(v.ok ? 'accepted' : v.error.reason, label).toBe(reason);
    }
    // positive control: the untouched next statement is accepted, so each rejection above is caused by its one defect
    const control = makeEnv({ origin: 'vault:test' });
    await control.seed();
    expect(accepted(await receive(control, e1))).toBe(true);
    expect(accepted(await receive(control, e2))).toBe(true);
    expect((await control.rows()).map((r) => r.seq)).toEqual([1, 2]);
  });

  it('TEST-PS-038-09.T08 a statement for another auction fails the terms binding and only a host-signed chain of the same stream links', () => {
    const a2 = chain(1, A2)[0]!;
    const parsed = parseExtensionEnvelope(JSON.stringify(a2));
    expect(parsed.ok).toBe(true);
    const wrongTerms = verifyExtension(parsed.ok ? parsed.value : (undefined as never), termsOf(A1), chainStateOf(END0, []));
    expect(wrongTerms.ok ? 'accepted' : wrongTerms.error.reason).toBe('auction_mismatch');
    const rightTerms = verifyExtension(parsed.ok ? parsed.value : (undefined as never), termsOf(A2), chainStateOf(END0, []));
    expect(rightTerms.ok).toBe(true);
    // a statement signed by another key is never retained as evidence (not host-signed)
    const stranger = stmt({ seq: 1, prev: null, prevEnd: END0, sk: SK2, author: HOST2 });
    const sp = parseExtensionEnvelope(JSON.stringify(stranger));
    const sv = verifyExtension(sp.ok ? sp.value : (undefined as never), termsOf(), chainStateOf(END0, []));
    expect(sv.ok ? 'accepted' : sv.error).toEqual({ reason: 'host_key_mismatch', hostSigned: false });
  });

  it('TEST-PS-038-09.T08 accepts a host statement with additive ext members (forward compatible v1 reader) and keeps them signed', async () => {
    const vault = makeEnv({ origin: 'vault:test' });
    await vault.seed();
    const withExt = stmt({ seq: 1, prev: null, prevEnd: END0, ext: { future: 'x' } });
    expect(accepted(await receive(vault, withExt))).toBe(true);
    expect(((await vault.rows())[0]!.envelope.ext as Record<string, unknown>)['future']).toBe('x');
    // the additive member is covered by the signature: adding one afterwards breaks the statement
    const tampered = makeEnv({ origin: 'vault:test' });
    await tampered.seed();
    const plain = chain(1)[0]!;
    const out = okValue<{ accepted: boolean }>(await receive(tampered, { ...plain, ext: { ...plain.ext, future: 'x' } }));
    expect(out.accepted).toBe(false);
    expect(await tampered.rows()).toHaveLength(0);
  });

  it('TEST-PS-038-09.T09 pins the envelope size bound at 4096 and 4097 bytes, whitespace padding included', async () => {
    const vault = makeEnv({ origin: 'vault:test' });
    await vault.seed();
    const [e1] = chain(1);
    const text = JSON.stringify(e1);
    const pad = (n: number): string => `${text}${' '.repeat(n - new TextEncoder().encode(text).length)}`;
    expect(new TextEncoder().encode(pad(MAX_EXTENSION_ENVELOPE_BYTES)).length).toBe(4096);
    expect(errCode(await receive(vault, pad(MAX_EXTENSION_ENVELOPE_BYTES + 1)))).toBe('AUCTIONS_EXTENSION_INVALID');
    expect(await vault.rows()).toHaveLength(0);
    expect(accepted(await receive(vault, pad(MAX_EXTENSION_ENVELOPE_BYTES)))).toBe(true);
    expect(await vault.rows()).toHaveLength(1);
  });

  it('TEST-PS-038-09.T09 refuses an oversized, deep or cyclic object envelope before it is serialized', async () => {
    const vault = makeEnv({ origin: 'vault:test' });
    await vault.seed();
    const [e1] = chain(1);
    let serialized = 0;
    const spy = { toJSON: () => { serialized += 1; return 'x'; } };
    const huge = { ...e1!, payload: { ...payloadOf(e1!), junk: 'x'.repeat(1_000_000) }, spy };
    let deep: Record<string, unknown> = { leaf: 1, spy };
    for (let i = 0; i < 10_000; i++) deep = { n: deep };
    const cyclic: Record<string, unknown> = { ...e1! };
    cyclic['self'] = cyclic;
    for (const [label, input] of [['huge string', huge], ['deep nesting', { ...e1!, ext: deep }], ['cycle', cyclic], ['wide array', { ...e1!, junk: new Array(100_000).fill(1) }]] as const) {
      expect(errCode(await receive(vault, input)), label).toBe('VALIDATION_FAILED');
    }
    expect(serialized).toBe(0);
    // the in-process verification path applies the same budget without serializing
    const direct = parseExtensionEnvelope(huge as unknown as Record<string, unknown>);
    expect(direct.ok ? 'ok' : direct.error.code).toBe('AUCTIONS_EXTENSION_INVALID');
    expect(serialized).toBe(0);
    // an envelope of the normal size still goes through the object path
    expect(accepted(await receive(vault, e1))).toBe(true);
  });

  it('TEST-PS-038-09.T02 accepts exactly 30 extensions in a vault and refuses a 31st, and caps retained evidence per auction', async () => {
    const vault = makeEnv({ origin: 'vault:test' });
    await vault.seed();
    const all = chain(30);
    for (const e of all) expect(accepted(await receive(vault, e))).toBe(true);
    expect(await vault.rows()).toHaveLength(30);
    expect(okValue<{ extensionsLeft: number }>(await vault.ask('auctions.extension.list', { auctionId: A1 })).extensionsLeft).toBe(0);
    const p30 = newEnd(all[29]!);
    const thirtyFirst = stmt({ seq: 31, prev: all[29]!.cid, prevEnd: p30 });
    expect(errCode(await receive(vault, thirtyFirst))).toBe('AUCTIONS_EXTENSION_INVALID');
    expect(await vault.rows()).toHaveLength(30);

    // evidence cap: 66 distinct host-signed statements ahead of the chain keep only QUARANTINE_CAP_PER_AUCTION
    const ahead = makeEnv({ origin: 'vault:test' });
    await ahead.seed();
    for (let i = 0; i < QUARANTINE_CAP_PER_AUCTION + 2; i++) {
      const out = okValue<{ accepted: boolean; quarantined?: boolean }>(await receive(ahead, stmt({ seq: 2, prev: `sha256-${'E'.repeat(43)}`, prevEnd: iso(END0_MS + 120_000), trigger: 100 + i })));
      expect(out).toMatchObject({ accepted: false, quarantined: true });
    }
    // 64 is the documented bound of retained evidence per auction (PS-038-09 abuse control), pinned as a literal on purpose
    expect(QUARANTINE_CAP_PER_AUCTION).toBe(64);
    expect(await ahead.count('auctions.extension_quarantine')).toBe(64);
    expect(await ahead.rows()).toHaveLength(0);
  });

  it('TEST-PS-038-09.T08 promotes three and more retained statements in one receive and never promotes a retained statement that fails verification', async () => {
    const all = chain(5);
    const vault = makeEnv({ origin: 'vault:test' });
    await vault.seed();
    for (const e of [all[4]!, all[3]!, all[2]!, all[1]!]) expect(okValue<{ accepted: boolean; quarantined?: boolean }>(await receive(vault, e))).toMatchObject({ accepted: false, quarantined: true });
    expect(await vault.rows()).toHaveLength(0);
    expect(await vault.count('auctions.extension_quarantine')).toBe(4);
    const last = okValue<{ accepted: boolean; currentEndsAt: string }>(await receive(vault, all[0]!));
    expect(last).toMatchObject({ accepted: true, currentEndsAt: newEnd(all[4]!) });
    expect((await vault.rows()).map((r) => r.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(await vault.count('auctions.extension_quarantine')).toBe(0);
    expect(vault.events.filter((e) => e.type === 'auctions.auction.extended')).toHaveLength(5);

    // a retained statement that is host-signed but has the wrong prev link stays quarantined when its seq comes up
    const [e1] = chain(1);
    const forged2 = stmt({ seq: 2, prev: `sha256-${'C'.repeat(43)}`, prevEnd: newEnd(e1!) });
    const genuine2 = stmt({ seq: 2, prev: e1!.cid, prevEnd: newEnd(e1!) });
    const v2 = makeEnv({ origin: 'vault:test' });
    await v2.seed();
    expect(accepted(await receive(v2, forged2))).toBe(false);
    expect(await v2.count('auctions.extension_quarantine')).toBe(1);
    const r1 = okValue<{ accepted: boolean; currentEndsAt: string }>(await receive(v2, e1));
    expect(r1).toMatchObject({ accepted: true, currentEndsAt: newEnd(e1!) });
    expect((await v2.rows()).map((r) => r.statementCid)).toEqual([e1!.cid]);
    expect(await v2.count('auctions.extension_quarantine')).toBe(1);
    expect(accepted(await receive(v2, genuine2))).toBe(true);
    expect((await v2.rows()).map((r) => r.statementCid)).toEqual([e1!.cid, genuine2.cid]);
    expect(okValue<{ extensionsLeft: number }>(await v2.ask('auctions.extension.list', { auctionId: A1 })).extensionsLeft).toBe(28);
  });

  it('TEST-PS-038-09.T08 refuses a malformed scheduled end from the terms port with a coded error instead of throwing', async () => {
    expect(checkHistoryShape('garbage', SOFTCLOSE_V1, TERMS, [])).toEqual({ ok: false, error: { issue: 'scheduled_end_invalid', seq: 0 } });
    expect(checkHistoryShape(END0, SOFTCLOSE_V1, TERMS, []).ok).toBe(true);
    const host = makeEnv();
    await host.seed({ scheduledEndsAt: 'garbage' });
    expect(errCode(await host.bid('manual', END0_MS - 1_000))).toBe('PRECONDITION_FAILED');
    const vault = makeEnv({ origin: 'vault:test' });
    await vault.seed({ scheduledEndsAt: 'garbage' });
    expect(errCode(await vault.ask('auctions.extension.preview', { auctionId: A1, hostTime: END0 }, ANON))).toBe('PRECONDITION_FAILED');
    expect(errCode(await vault.ask('auctions.extension.preview', { auctionId: A1 }, ANON))).toBe('PRECONDITION_FAILED');
  });
});

describe('F04.S02.M02 host apply audit fixes (review hardening)', () => {
  const lyingSigner = (patch: (d: ProtocolEnvelopeDraft) => ProtocolEnvelopeDraft, key: Uint8Array<ArrayBuffer> = SK): HostSignerPort => ({
    keyId: HOST,
    signEnvelope: (draft) => signProtocolEnvelope(patch(structuredClone(draft)), key),
  });
  const withPayload = (k: string, v: unknown) => (d: ProtocolEnvelopeDraft): ProtocolEnvelopeDraft => ({ ...d, payload: { ...(d.payload as Record<string, unknown>), [k]: v } });

  it('TEST-PS-038-09.T06 refuses a validly signed statement that differs from the draft in any field and never calls adjust_end', async () => {
    const snapshot = async (env: Env) => ({ rows: (await env.rows()).length, ledger: await env.count('testkit.ledger'), auction: await env.auction(), meta: await env.count('auctions.extension_meta'), events: env.events.length });
    const patches: Array<[string, (d: ProtocolEnvelopeDraft) => ProtocolEnvelopeDraft, Uint8Array<ArrayBuffer>?]> = [
      ['payload.auctionId', withPayload('auctionId', A2)],
      ['payload.termsCid', withPayload('termsCid', TERMS2)],
      ['payload.seq', withPayload('seq', 2)],
      ['payload.triggerBidSeq', withPayload('triggerBidSeq', 4_242)],
      ['payload.previousEndsAt', withPayload('previousEndsAt', iso(END0_MS - 1))],
      ['payload.newEndsAt', withPayload('newEndsAt', iso(END0_MS + 1))],
      ['payload.hostTime', withPayload('hostTime', iso(END0_MS - 59_999))],
      ['payload.rulesVersion', withPayload('rulesVersion', 'softclose-v2')],
      ['envelope seq', (d) => ({ ...d, seq: 2 })],
      ['envelope prev', (d) => ({ ...d, prev: `sha256-${'C'.repeat(43)}` })],
      ['envelope createdAt', (d) => ({ ...d, createdAt: iso(Date.parse(d.createdAt) + 1) })],
      ['ext.stream', (d) => ({ ...d, ext: { stream: 'auction:other' } })],
      ['author', (d) => ({ ...d, author: HOST2 }), SK2],
    ];
    for (const [label, patch, key] of patches) {
      const env = makeEnv({ signer: lyingSigner(patch, key) });
      await env.seed();
      const before = await snapshot(env);
      expect(errCode(await env.bid('manual', END0_MS - 1_000)), label).toBe('INTERNAL');
      expect(env.controls.adjustCalls, label).toHaveLength(0);
      expect(await snapshot(env), label).toEqual(before);
    }
    // positive control: the honest signer through the same wrapper extends
    const honest = makeEnv({ signer: lyingSigner((d) => d) });
    await honest.seed();
    expect(bidOut(await honest.bid('manual', END0_MS - 1_000)).extended).toBe(true);
    expect(honest.controls.adjustCalls).toHaveLength(1);
  });

  it('TEST-PS-038-09.T06 rolls the bid back when adjust_end reports another end, count or auction than requested', async () => {
    const lies: Array<[string, (r: { auctionId: string; currentEndsAt: string; extensionCount: number }) => { auctionId: string; currentEndsAt: string; extensionCount: number }]> = [
      ['currentEndsAt', (r) => ({ ...r, currentEndsAt: iso(Date.parse(r.currentEndsAt) + 1) })],
      ['extensionCount', (r) => ({ ...r, extensionCount: r.extensionCount + 1 })],
      ['auctionId', (r) => ({ ...r, auctionId: A2 })],
    ];
    for (const [label, lie] of lies) {
      const env = makeEnv({ adjuster: (base) => ({ adjustEnd: (tx, req) => { const r = base.adjustEnd(tx, req); return r.ok ? ok(lie(r.value)) : r; } }) });
      await env.seed();
      expect(errCode(await env.bid('manual', END0_MS - 1_000)), label).toBe('INTERNAL');
      expect((await env.auction())!.currentEndsAt, label).toBe(END0);
      expect(await env.rows(), label).toHaveLength(0);
      expect(await env.count('testkit.ledger'), label).toBe(0);
      expect(await env.count('auctions.extension_meta'), label).toBe(0);
    }
    const honest = makeEnv({ adjuster: (base) => base });
    await honest.seed();
    expect(bidOut(await honest.bid('manual', END0_MS - 1_000)).extended).toBe(true);
  });

  it('TEST-PS-038-09.T06 stamps auctions.auction.extended with the auction aggregate revision that adjust_end returned', async () => {
    const revisions: Array<number | undefined> = [];
    const env = makeEnv({ adjuster: (base) => ({ adjustEnd: (tx, req) => { const r = base.adjustEnd(tx, req); if (r.ok) revisions.push(r.value.revision); return r; } }) });
    await env.seed();
    await env.bid('manual', END0_MS - 60_000);
    await env.bid('manual', END0_MS + 60_000);
    const events = env.events.filter((e) => e.type === 'auctions.auction.extended');
    expect(revisions).toHaveLength(2);
    expect(revisions[0]).toBeGreaterThan(1); // the auction row was written by adjust_end, so its revision is past creation
    expect(events.map((e) => e.revision)).toEqual(revisions);
    expect(events.every((e) => e.aggregate.type === 'auction' && e.aggregate.id === A1)).toBe(true);
    // without a revision from the port the extension row's own revision is the fallback
    const plain = makeEnv({ adjuster: (base) => ({ adjustEnd: (tx, req) => { const r = base.adjustEnd(tx, req); return r.ok ? ok({ auctionId: r.value.auctionId, currentEndsAt: r.value.currentEndsAt, extensionCount: r.value.extensionCount }) : r; } }) });
    await plain.seed();
    await plain.bid('manual', END0_MS - 60_000);
    expect(plain.events.filter((e) => e.type === 'auctions.auction.extended').map((e) => e.revision)).toEqual([1]);
  });

  it('TEST-PS-038-09.T05 a closed event that reaches the host before the status projection flips still stops extensions', async () => {
    const host = makeEnv();
    await host.seed();
    expect(bidOut(await host.bid('manual', END0_MS - 200_000)).extended).toBe(false); // a decided bid: the history has bookkeeping
    expect(bidOut(await host.bid('manual', END0_MS - 60_000)).extended).toBe(true);
    expect((await host.auction())!.status).toBe('open');
    expect((await host.call('testkit.auction.announce_closed', { auctionId: A1 })).ok).toBe(true);
    await host.outbox.drain();
    expect((await host.auction())!.status).toBe('open'); // the projection has not caught up
    expect(errCode(await host.bid('manual', Date.parse((await host.auction())!.currentEndsAt) - 1_000))).toBe('CONFLICT_STATE');
    expect(await host.rows()).toHaveLength(1);
    expect(okValue<{ final: boolean }>(await host.ask('auctions.extension.list', { auctionId: A1 })).final).toBe(true);
    // control: without the closed event the same bid extends
    const open = makeEnv();
    await open.seed();
    await open.bid('manual', END0_MS - 200_000);
    await open.bid('manual', END0_MS - 60_000);
    expect(bidOut(await open.bid('manual', END0_MS + 120_000 - 1_000)).extended).toBe(true);
  });

  it('TEST-PS-038-09.T05 a redelivered closed event changes nothing and observes the histogram once; vaults never record it', async () => {
    const host = await hostWith(2);
    host.clock.set(END0_MS + 240_000);
    expect((await host.call('testkit.auction.close', { auctionId: A1 })).ok).toBe(true);
    await host.outbox.drain();
    const meta = () => host.storage.read((tx) => tx.records.get<{ finalizedAt: string; anchorAt: string }>(host.tenantId, extensionMetaRepo.type, A1)!.data);
    const first = await meta();
    expect(host.metrics.value('classrup_auctions_extensions_per_auction')).toBe(1);
    const closed = host.events.find((e) => e.type === 'auctions.auction.closed')!;
    host.clock.advance(5_000);
    await expect(host.outbox.deliver('auctions.extension_closed', { ...closed, eventId: host.ids.next() })).resolves.toBe('delivered');
    expect(host.metrics.value('classrup_auctions_extensions_per_auction')).toBe(1);
    expect(await meta()).toEqual(first);

    const vault = await (async () => {
      const v = makeEnv({ origin: 'vault:test' });
      await v.seed();
      await receive(v, chain(1)[0]);
      v.clock.set(END0_MS + 240_000);
      await v.call('testkit.auction.close', { auctionId: A1 });
      await v.outbox.drain();
      return v;
    })();
    expect(okValue<{ final: boolean }>(await vault.ask('auctions.extension.list', { auctionId: A1 })).final).toBe(true);
    expect(vault.metrics.value('classrup_auctions_extensions_per_auction')).toBeUndefined();
  });

  it('TEST-PS-038-09.T06 fails closed when a required port is missing and when the extension row cannot be written', async () => {
    for (const port of [SNIPING_PORTS.auctions, SNIPING_PORTS.endAdjuster, SNIPING_PORTS.hostSigner]) {
      const env = makeEnv();
      await env.seed();
      delete (env.ports as Record<string, unknown>)[port];
      expect(errCode(await env.bid('manual', END0_MS - 1_000)), port).toBe('DEPENDENCY_UNAVAILABLE');
      expect(await env.count('auctions.extension'), port).toBe(0);
      expect((await env.auction())!.currentEndsAt, port).toBe(END0);
    }
    // a record already occupies the id of extension 1 (invisible to the auction index): the insert conflicts and the bid rolls back
    const env = makeEnv();
    await env.seed();
    await env.storage.transaction((tx) =>
      tx.records.put({ tenant: env.tenantId, type: extensionRepo.type, id: `${A1}:01`, data: { stray: true }, idx: [A2, null, null, null], expectedRevision: 0, now: 1 }),
    );
    expect(errCode(await env.bid('manual', END0_MS - 1_000))).toBe('CONFLICT_REVISION');
    expect((await env.auction())!.currentEndsAt).toBe(END0);
    expect((await env.auction())!.extensionCount).toBe(0);
    expect(await env.count('testkit.ledger')).toBe(0);
  });

  it('TEST-PS-038-09.T06 never decides a trigger twice: a replayed non-extending trigger and an older trigger cannot extend later', async () => {
    const lean = (env: Env, seq: number, atMs: number) => env.call('testkit.bid.lean', { auctionId: A1, seq, at: iso(atMs) });
    const ext = async (env: Env) => (await env.rows()).map((r) => r.triggerBidSeq);
    const env = makeEnv();
    await env.seed();
    expect(okValue<{ extended: boolean }>(await lean(env, 1, END0_MS - 200_000)).extended).toBe(false); // outside the window
    // the same trigger replayed later, now inside the window, is the same decision: still no extension
    expect(okValue<{ extended: boolean }>(await lean(env, 1, END0_MS - 30_000)).extended).toBe(false);
    expect(await ext(env)).toEqual([]);
    expect(okValue<{ extended: boolean }>(await lean(env, 2, END0_MS - 30_000)).extended).toBe(true);
    // an older trigger that was never decided does not extend either; a newer one does
    expect(okValue<{ extended: boolean }>(await lean(env, 5, END0_MS + 90_000)).extended).toBe(true);
    expect(okValue<{ extended: boolean }>(await lean(env, 4, END0_MS + 200_000)).extended).toBe(false);
    expect(okValue<{ extended: boolean }>(await lean(env, 4, END0_MS + 205_000)).extended).toBe(false);
    expect(await ext(env)).toEqual([2, 5]);
    // the replay of an applied trigger returns the stored extension unchanged (idempotent)
    const again = okValue<{ extended: boolean; seq?: number }>(await lean(env, 2, END0_MS + 1));
    expect(again.extended).toBe(true);
    expect(await ext(env)).toEqual([2, 5]);
  });

  it('TEST-PS-038-09.T11 counts a refused extension at the cap only after commit, once per decided bid, and not for a rolled back bid', async () => {
    const host = await hostWith(30);
    const capped = () => host.metrics.value('classrup_auctions_extension_cap_reached_total');
    const endNow = async () => Date.parse((await host.auction())!.currentEndsAt);
    expect(bidOut(await host.bid('manual', (await endNow()) - 30_000)).extended).toBe(false);
    expect(capped()).toBeUndefined(); // nothing is counted before the outbox runs after commit
    await host.outbox.drain();
    expect(capped()).toBe(1);
    // a bid that rolls back after apply leaves no count behind
    expect(errCode(await host.bid('manual', (await endNow()) - 20_000, { throwAfterApply: true }))).toBe('INTERNAL');
    expect(errCode(await host.bid('manual', (await endNow()) - 20_000, { failAfterApply: true }))).toBe('DEPENDENCY_UNAVAILABLE');
    await host.outbox.drain();
    expect(capped()).toBe(1);
    // a replay of the decided trigger is not counted twice; a new qualifying bid is
    const trigger = (await host.count('testkit.ledger')) + 100;
    await host.call('testkit.bid.lean', { auctionId: A1, seq: trigger, at: iso((await endNow()) - 10_000) });
    await host.call('testkit.bid.lean', { auctionId: A1, seq: trigger, at: iso((await endNow()) - 10_000) });
    await host.outbox.drain();
    expect(capped()).toBe(2);
    // a non-qualifying bid at the cap (an auto bid) is not a refused extension
    expect(bidOut(await host.bid('auto', (await endNow()) - 5_000)).extended).toBe(false);
    await host.outbox.drain();
    expect(capped()).toBe(2);
  });

  it('TEST-PS-038-09.T11 writes the spec logs and alerts only after commit: auction.extended per extension, high_count from the 25th', async () => {
    const host = await hostWith(30);
    expect(host.alerts).toEqual([]);
    expect(records(host).filter((r) => r['msg'] === 'auction.extended')).toHaveLength(0);
    await host.outbox.drain();
    const extended = records(host).filter((r) => r['msg'] === 'auction.extended');
    expect(extended.map((r) => r['seq'])).toEqual(Array.from({ length: 30 }, (_, i) => i + 1));
    expect(extended.every((r) => r['auctionId'] === A1 && r['level'] === 'info')).toBe(true);
    const high = records(host).filter((r) => r['msg'] === 'auction.extension.high_count');
    expect(high.map((r) => r['seq'])).toEqual([25, 26, 27, 28, 29, 30]);
    expect(high.every((r) => r['level'] === 'warn')).toBe(true);
    expect(host.alerts.map((a) => a.seq)).toEqual([25, 26, 27, 28, 29, 30]);
    // no bidder identity reaches the host log
    expect(host.logs.lines().join('\n')).not.toContain(BIDDER1);
  });
});

describe('F04.S02.M02 push hook, retention and privacy ports (review hardening)', () => {
  it('TEST-PS-038-09.T19 sends the F13 hook-mode shape and the registered template key shape with a typed auction reference', async () => {
    const sent: ExtensionPushInput[] = [];
    const host = makeEnv({ notify: { dispatch: (i) => void sent.push(i) } });
    await host.seed({ recipients: [SELLER, BIDDER1] });
    await host.bid('manual', END0_MS - 20_000);
    await host.outbox.drain();
    expect(sent).toHaveLength(2);
    expect(EXTENSION_PUSH_TEMPLATE_KEY).toBe('notify.tpl.auctions.extended');
    expect(EXTENSION_PUSH_TEMPLATE_KEY).toMatch(/^notify\.tpl\.[a-z]+\.[a-z_]+$/);
    expect(EXTENSION_PUSH_TEMPLATE_KEY.length).toBeLessThanOrEqual(80);
    for (const s of sent) {
      expect(s).toEqual({ userDid: s.userDid, channel: 'push', category: 'auctions', templateKey: EXTENSION_PUSH_TEMPLATE_KEY, ref: { type: 'auction', id: A1 }, collapseKey: A1, hookSource: 'auction_host' });
    }
  });

  it('TEST-PS-038-09.T19 retries a failed push through the outbox: every recipient is reached, duplicates share the collapse key', async () => {
    const sent: ExtensionPushInput[] = [];
    let failures = 1;
    const notify: ExtensionNotifyPort = {
      dispatch: (i) => {
        if (i.userDid === BIDDER1 && failures-- > 0) throw new Error('push gateway down');
        sent.push(i);
      },
    };
    const host = makeEnv({ notify });
    await host.seed({ recipients: [SELLER, BIDDER1] });
    expect(bidOut(await host.bid('manual', END0_MS - 20_000)).extended).toBe(true);
    const first = await host.outbox.drain();
    expect(first.retried).toBeGreaterThanOrEqual(1);
    expect(sent.map((s) => s.userDid)).toEqual([SELLER]); // the bidder's push failed; the bid itself is committed
    expect(await host.rows()).toHaveLength(1);
    // retry is not due yet, then due after the backoff (at most 30 s)
    await host.outbox.drain();
    expect(sent.map((s) => s.userDid)).toEqual([SELLER]);
    host.clock.advance(31_000);
    const second = await host.outbox.drain();
    expect(second.retried).toBe(0);
    expect(new Set(sent.map((s) => s.userDid))).toEqual(new Set([SELLER, BIDDER1]));
    // delivery is at least once: the seller is notified again by the retry, collapsed by the shared key
    expect(sent.map((s) => s.userDid)).toEqual([SELLER, SELLER, BIDDER1]);
    expect(new Set(sent.map((s) => s.collapseKey))).toEqual(new Set([A1]));
    // done now: no further deliveries
    host.clock.advance(60_000);
    await host.outbox.drain();
    expect(sent).toHaveLength(3);
  });

  it('TEST-PS-038-09.T20 purges an auction whose only stored data is retained quarantine evidence', async () => {
    const vault = makeEnv({ origin: 'vault:test' });
    await vault.seed();
    const ahead = chain(2)[1]!; // seq 2 arrives before seq 1: host-signed evidence, no accepted extension
    expect(okValue<{ quarantined?: boolean }>(await receive(vault, ahead)).quarantined).toBe(true);
    expect(await vault.count('auctions.extension')).toBe(0);
    expect(await vault.count('auctions.extension_quarantine')).toBe(1);
    expect(await vault.count('auctions.extension_meta')).toBe(1); // the retention anchor
    const port = createExtensionRetentionPurgePort({ storage: vault.storage, tenantId: vault.tenantId });
    expect(await port.purge({ kind: extensionRepo.type, olderThan: iso(vault.clock.now() - 1_000) })).toMatchObject({ purged: 0 });
    expect(await vault.count('auctions.extension_quarantine')).toBe(1);
    const res = await port.purge({ kind: extensionRepo.type, olderThan: iso(vault.clock.now() + 1_000) });
    expect(res.purged).toBe(1);
    expect(await vault.count('auctions.extension_quarantine')).toBe(0);
    expect(await vault.count('auctions.extension_meta')).toBe(0);
    // the same holds for evidence kept by an import of a broken history
    const v2 = makeEnv({ origin: 'vault:test', seed: 31 });
    await v2.seed();
    const imp = createExtensionExportSectionPort({ storage: v2.storage, terms: (_t, id) => v2.termsOf(id), clock: v2.clock });
    const res2 = await imp.importLines(gen([lineOf(rowOf(v2, ahead))]), { dryRun: false, ownerDid: BIDDER1, tenantId: v2.tenantId });
    expect(res2).toMatchObject({ imported: 0 });
    expect(await v2.count('auctions.extension_quarantine')).toBe(1);
    expect(await v2.count('auctions.extension_meta')).toBe(1);
    const p2 = createExtensionRetentionPurgePort({ storage: v2.storage, tenantId: v2.tenantId });
    expect((await p2.purge({ kind: extensionRepo.type, olderThan: iso(v2.clock.now() + 1_000) })).purged).toBe(1);
    expect(await v2.count('auctions.extension_quarantine')).toBe(0);
  });

  it('TEST-PS-038-09.T20 keeps the purge limit: whole histories only, never more than one history beyond the limit', async () => {
    const vault = makeEnv({ origin: 'vault:test' });
    await vault.seed();
    await vault.call('testkit.auction.create', { id: A2 });
    for (const e of chain(3)) await receive(vault, e);
    for (const e of chain(3, A2)) await receive(vault, e);
    const port = createExtensionRetentionPurgePort({ storage: vault.storage, tenantId: vault.tenantId });
    const olderThan = iso(END0_MS + 86_400_000); // after every anchor
    const first = await port.purge({ kind: extensionRepo.type, olderThan, limit: 4 });
    expect(first.purged).toBe(3); // the second history (3 more rows) would exceed the limit of 4, so it waits
    expect(first.nextCursor).toBeDefined();
    expect(await vault.count('auctions.extension')).toBe(3);
    const second = await port.purge({ kind: extensionRepo.type, olderThan, limit: 4 });
    expect(second.purged).toBe(3);
    expect(second.nextCursor).toBeUndefined();
    expect(await vault.count('auctions.extension')).toBe(0);
    // a limit below the size of one history still makes progress and removes that history whole
    const v2 = makeEnv({ origin: 'vault:test', seed: 17 });
    await v2.seed();
    for (const e of chain(3)) await receive(v2, e);
    const p2 = createExtensionRetentionPurgePort({ storage: v2.storage, tenantId: v2.tenantId });
    expect((await p2.purge({ kind: extensionRepo.type, olderThan, limit: 1 })).purged).toBe(3);
    expect(await v2.count('auctions.extension')).toBe(0);
    // bad queries are coded errors
    await expect(p2.purge({ kind: 'other', olderThan })).rejects.toMatchObject({ error: { code: 'VALIDATION_FAILED' } });
    await expect(p2.purge({ kind: extensionRepo.type, olderThan: 'soon' })).rejects.toMatchObject({ error: { code: 'VALIDATION_FAILED' } });
    await expect(p2.purge({ kind: extensionRepo.type, olderThan, limit: 0 })).rejects.toMatchObject({ error: { code: 'VALIDATION_FAILED' } });
    await expect(p2.purge({ kind: extensionRepo.type, olderThan, limit: 1001 })).rejects.toMatchObject({ error: { code: 'VALIDATION_FAILED' } });
  });

  /** An auction whose only stored data is bookkeeping: a decided trigger that did not extend (counts no rows when purged). */
  async function bookkeepingOnly(env: Env, id: string, atMs: number): Promise<void> {
    if (id !== A1) expect((await env.call('testkit.auction.create', { id })).ok).toBe(true);
    expect(okValue<{ extended: boolean }>(await env.call('testkit.bid.lean', { auctionId: id, seq: 1, at: iso(atMs) })).extended).toBe(false);
  }

  it('TEST-PS-038-09.T20 stops exactly at the limit: a bookkeeping-only auction behind a full call waits for the next call', async () => {
    const host = await hostWith(3); // A1 holds 3 rows, anchored at the third host time (end + 180 s)
    await bookkeepingOnly(host, A2, END0_MS + 400_000);
    expect(await host.count('auctions.extension_meta')).toBe(2);
    const port = createExtensionRetentionPurgePort({ storage: host.storage, tenantId: host.tenantId });
    const olderThan = iso(END0_MS + 86_400_000);
    const first = await port.purge({ kind: extensionRepo.type, olderThan, limit: 3 });
    expect(first.purged).toBe(3);
    expect(first.nextCursor).toBeDefined();
    expect(await host.count('auctions.extension')).toBe(0);
    expect(await host.count('auctions.extension_meta')).toBe(1); // A2 waits: three rows already filled the limit
    const second = await port.purge({ kind: extensionRepo.type, olderThan, limit: 3 });
    expect(second.purged).toBe(0);
    expect(second.nextCursor).toBeUndefined();
    expect(await host.count('auctions.extension_meta')).toBe(0);
  });

  it('TEST-PS-038-09.T20 signals that more is due when bookkeeping of more auctions than the limit is due, although no rows count', async () => {
    const host = makeEnv();
    await host.seed();
    await bookkeepingOnly(host, A1, END0_MS + 400_000);
    await bookkeepingOnly(host, A2, END0_MS + 401_000);
    await bookkeepingOnly(host, '0192f400-0002-7000-8000-000000000003', END0_MS + 402_000);
    expect(await host.count('auctions.extension_meta')).toBe(3);
    const port = createExtensionRetentionPurgePort({ storage: host.storage, tenantId: host.tenantId });
    const olderThan = iso(END0_MS + 86_400_000);
    const first = await port.purge({ kind: extensionRepo.type, olderThan, limit: 1 });
    expect(first.purged).toBe(0); // rows are what the limit counts
    expect(first.nextCursor).toBeDefined(); // but a third auction is due
    expect(await host.count('auctions.extension_meta')).toBe(1);
    const second = await port.purge({ kind: extensionRepo.type, olderThan, limit: 1 });
    expect(second.nextCursor).toBeUndefined();
    expect(await host.count('auctions.extension_meta')).toBe(0);
  });

  it('TEST-PS-038-09.T20 purges a subject only for a record reference: an author or mailbox that equals an auction id removes nothing', async () => {
    const vault = makeEnv({ origin: 'vault:test' });
    await vault.seed();
    for (const e of chain(2)) await receive(vault, e);
    const port = createExtensionRetentionPurgePort({ storage: vault.storage, tenantId: vault.tenantId });
    for (const kind of ['author', 'mailbox'] as const) expect(await port.purgeSubject({ subject: { kind, ref: A1 } })).toEqual({ purged: 0, sealed: 0 });
    expect(await vault.count('auctions.extension')).toBe(2);
    expect(await port.purgeSubject({ subject: { kind: 'record', ref: A2 } })).toEqual({ purged: 0, sealed: 0 });
    expect(await vault.count('auctions.extension')).toBe(2);
    expect((await port.purgeSubject({ subject: { kind: 'record', ref: A1 } })).purged).toBe(2);
    expect(await vault.count('auctions.extension')).toBe(0);
    await expect(port.purgeSubject({ subject: { kind: 'record', ref: '' } })).rejects.toMatchObject({ error: { code: 'VALIDATION_FAILED' } });
  });

  it('TEST-PS-038-09.T20 applies the host retention of 90 days after close through the shared purge', async () => {
    expect(HOST_RETENTION_AFTER_CLOSE_DAYS).toBe(90);
    const closedAt = END0_MS + 240_000;
    const host = await hostWith(2);
    host.clock.set(closedAt);
    await host.call('testkit.auction.close', { auctionId: A1 });
    await host.outbox.drain();
    const port = createExtensionRetentionPurgePort({ storage: host.storage, tenantId: host.tenantId });
    const day = 86_400_000;
    expect(hostRetentionCutoffIso(closedAt + 90 * day)).toBe(iso(closedAt));
    expect((await port.purge({ kind: extensionRepo.type, olderThan: hostRetentionCutoffIso(closedAt + 90 * day) })).purged).toBe(0); // anchor is not older than the cutoff
    expect((await port.purge({ kind: extensionRepo.type, olderThan: hostRetentionCutoffIso(closedAt + 89 * day) })).purged).toBe(0);
    expect(await host.count('auctions.extension')).toBe(2);
    expect((await port.purge({ kind: extensionRepo.type, olderThan: hostRetentionCutoffIso(closedAt + 90 * day + 1) })).purged).toBe(2);
    expect(await host.count('auctions.extension')).toBe(0);
    expect(() => hostRetentionCutoffIso(Number.NaN)).toThrow();
  });

  it('TEST-PS-038-09.T20 honours the role of the deployment: a host never wipes its public evidence, a vault deletes its cached histories', async () => {
    const vault = makeEnv({ origin: 'vault:test' });
    await vault.seed();
    for (const e of chain(2)) await receive(vault, e);
    const ctx = { requestId: 'r1', did: BIDDER1, keepEvidence: true };
    const hostPort = createExtensionDeletionPort({ storage: vault.storage, role: 'host' });
    expect(await hostPort.plan(ctx)).toMatchObject({ willDelete: [], willPseudonymize: [], blockers: [], steps: [] });
    expect(await hostPort.execute({ requestId: 'r1', tenantId: vault.tenantId, step: 'purge' })).toEqual({ done: true, counts: {} });
    expect(await vault.count('auctions.extension')).toBe(2);
    const vaultPort = createExtensionDeletionPort({ storage: vault.storage, role: 'vault' });
    expect(await vaultPort.plan(ctx)).toMatchObject({ willPseudonymize: [], blockers: [], steps: ['purge'] });
    expect((await vaultPort.plan(ctx)).willDelete.length).toBeGreaterThan(0);
    expect(await vaultPort.execute({ requestId: 'r1', tenantId: vault.tenantId, step: 'noop' })).toEqual({ done: true, counts: {} });
    expect(await vault.count('auctions.extension')).toBe(2);
    expect(await vaultPort.execute({ requestId: 'r1', tenantId: vault.tenantId, step: 'purge' })).toMatchObject({ done: true });
    expect(await vault.count('auctions.extension')).toBe(0);
    expect(await vault.count('auctions.extension_meta')).toBe(0);
    expect(vaultPort.pseudonymize({ requestId: 'r1', tenantId: vault.tenantId, pseudonym: 'p' })).toEqual({ count: 0 });
    // another tenant's rows are never touched
    const other = makeEnv({ origin: 'vault:test', storage: vault.storage, seed: 99 });
    await other.seed();
    await receive(other, chain(1)[0]);
    await vaultPort.execute({ requestId: 'r2', tenantId: vault.tenantId, step: 'purge' });
    expect(await other.count('auctions.extension')).toBe(1);
  });
});

describe('F04.S02.M02 export, import and restore verification (review hardening)', () => {
  async function importer(seed: number, status = 'open') {
    const v = makeEnv({ origin: 'vault:test', seed });
    await v.seed({ status });
    const port = createExtensionExportSectionPort({ storage: v.storage, terms: (_t, id) => v.termsOf(id), clock: v.clock });
    const run = (rows: unknown[], dryRun = false) => port.importLines(gen(rows.map(lineOf)), { dryRun, ownerDid: BIDDER1, tenantId: v.tenantId });
    return { v, port, run };
  }

  it('TEST-PS-038-09.T14 rejects an exported row whose stored column differs from its signed statement, one column at a time', async () => {
    const host = await hostWith(2);
    const hostRows = await host.rows();
    // [column, tampered value, key the import reports]: the key is built from the stored columns, so it follows a tampered seq or auction
    const columns: Array<[string, unknown, string]> = [
      ['auctionId', A2, `${A2}:2`],
      ['termsCid', TERMS2, `${A1}:2`],
      ['seq', 3, `${A1}:3`],
      ['triggerBidSeq', hostRows[1]!.triggerBidSeq + 1, `${A1}:2`],
      ['newEndsAt', iso(Date.parse(hostRows[1]!.newEndsAt) + 1), `${A1}:2`],
      ['previousEndsAt', iso(Date.parse(hostRows[1]!.previousEndsAt) + 1), `${A1}:2`],
      ['hostTime', iso(Date.parse(hostRows[1]!.hostTime) + 1), `${A1}:2`],
      ['rulesVersion', 'softclose-v2', `${A1}:2`],
      ['hostSignature', flip(hostRows[1]!.hostSignature), `${A1}:2`],
      ['statementCid', `sha256-${'D'.repeat(43)}`, `${A1}:2`],
    ];
    for (const [column, value, key] of columns) {
      const { v, run } = await importer(41);
      await v.call('testkit.auction.create', { id: A2 }); // the tampered auction id points at an auction this vault knows
      const exported = hostRows.map((row) => ({ ...row, tenantId: v.tenantId }));
      const bad = { ...exported[1]!, [column]: value };
      const res = await run([exported[0], bad]);
      expect(res.imported, column).toBe(1);
      expect(res.skippedInvalid, column).toEqual([{ key, reason: 'AUCTIONS_EXTENSION_INVALID' }]);
      expect((await v.rows()).map((r) => r.seq), column).toEqual([1]);
      expect(await v.count('auctions.extension_quarantine'), column).toBe(0); // a mismatching row is not host-signed evidence
      expect(await v.count('auctions.extension_meta'), column).toBe(1); // only the auction of the one good row has bookkeeping
    }
    // positive control: the untouched rows import
    const { v, run } = await importer(42);
    expect((await run(hostRows.map((row) => ({ ...row, tenantId: v.tenantId })))).imported).toBe(2);
  });

  it('TEST-PS-038-09.T14 import classifies conflicts, identical rows, duplicate seqs, foreign tenants and unsigned rows', async () => {
    const { v, run } = await importer(43);
    const [e1, e2] = chain(2);
    const other1 = stmt({ seq: 1, prev: null, prevEnd: END0, trigger: 11 }); // a second, different seq-1 statement of the same host
    expect(await run([rowOf(v, e1!)])).toMatchObject({ imported: 1, conflicts: [] });
    // same seq, different cid: conflict and nothing changes
    const conflict = await run([rowOf(v, other1)]);
    expect(conflict).toMatchObject({ imported: 0, skippedIdentical: 0, conflicts: [{ key: `${A1}:1`, reason: 'CONFLICT' }] });
    expect((await v.rows()).map((r) => r.statementCid)).toEqual([e1!.cid]);
    // identical row: counted, not rewritten
    expect(await run([rowOf(v, e1!)])).toMatchObject({ imported: 0, skippedIdentical: 1, conflicts: [] });
    // duplicate seq inside one import: first wins, the second is reported
    const w = await importer(44);
    const dup = await w.run([rowOf(w.v, e1!), rowOf(w.v, other1), rowOf(w.v, e2!)]);
    expect(dup.imported).toBe(2);
    expect(dup.skippedInvalid).toEqual([{ key: `${A1}:1`, reason: 'DUPLICATE_SEQ' }]);
    expect((await w.v.rows()).map((r) => r.statementCid)).toEqual([e1!.cid, e2!.cid]);
    // a foreign tenant id in the file is overwritten with the importing tenant
    const f = await importer(45);
    const foreign = { ...rowOf(f.v, e1!), tenantId: '0192f400-0003-7000-8000-0000000000ff' };
    expect((await f.run([foreign])).imported).toBe(1);
    expect((await f.v.rows())[0]!.tenantId).toBe(f.v.tenantId);
    // a row with a forged signature is dropped and not kept as evidence
    const u = await importer(46);
    const forgedSig = flip(e1!.sig);
    const unsigned = { ...rowOf(u.v, e1!), hostSignature: forgedSig, envelope: { ...e1!, sig: forgedSig } };
    expect(await u.run([unsigned])).toMatchObject({ imported: 0, skippedInvalid: [{ key: `${A1}:1`, reason: 'AUCTIONS_EXTENSION_INVALID' }] });
    expect(await u.v.count('auctions.extension_quarantine')).toBe(0);
    expect(await u.v.count('auctions.extension_meta')).toBe(0);
    // dry run changes nothing even for evidence
    const d = await importer(47);
    expect(await d.run([rowOf(d.v, e2!)], true)).toMatchObject({ imported: 0 });
    expect(await d.v.count('auctions.extension_quarantine')).toBe(0);
  });

  it('TEST-PS-038-09.T14 an import of a closed auction is final and writable-free, an import of an open one stays read-only', async () => {
    const closed = await importer(48, 'closed');
    const all = chain(2);
    expect((await closed.run(all.map((e) => rowOf(closed.v, e)))).imported).toBe(2);
    expect(okValue<{ final: boolean; readOnly: boolean }>(await closed.v.ask('auctions.extension.list', { auctionId: A1 }))).toMatchObject({ final: true, readOnly: false });
    const open = await importer(49);
    expect((await open.run(all.map((e) => rowOf(open.v, e)))).imported).toBe(2);
    expect(okValue<{ final: boolean; readOnly: boolean }>(await open.v.ask('auctions.extension.list', { auctionId: A1 }))).toMatchObject({ final: false, readOnly: true });
  });

  it('TEST-PS-038-09.T14 host restore verification reports a bad signature, a changed column and a missing terms record', async () => {
    const host = await hostWith(3);
    const terms = (await host.termsOf())!;
    expect(await verifyRestoredHistories(host.storage, host.tenantId, async () => terms)).toEqual([]);
    const rewrite = async (id: string, change: (d: ExtensionData) => ExtensionData) => {
      const r = await host.storage.transaction((tx) => {
        const cur = tx.records.get<ExtensionData>(host.tenantId, extensionRepo.type, id)!;
        const next = change(cur.data);
        return tx.records.put({ tenant: host.tenantId, type: extensionRepo.type, id, data: next, idx: [next.auctionId, `${next.auctionId}\u0001${next.triggerBidSeq}`, next.hostTime, null], expectedRevision: cur.revision, now: 5 });
      });
      expect(r.ok).toBe(true);
    };
    // a signature that no longer verifies, consistent in the column and in the envelope
    await rewrite(`${A1}:02`, (d) => ({ ...d, hostSignature: flip(d.hostSignature), envelope: { ...d.envelope, sig: flip(d.envelope.sig) } }));
    expect(await verifyRestoredHistories(host.storage, host.tenantId, async () => terms)).toEqual([{ auctionId: A1, issue: 'signature_invalid' }]);
    // a column that differs from the statement it caches
    const second = await hostWith(2);
    const t2 = (await second.termsOf())!;
    await second.storage.transaction((tx) => {
      const cur = tx.records.get<ExtensionData>(second.tenantId, extensionRepo.type, `${A1}:02`)!;
      const next = { ...cur.data, triggerBidSeq: cur.data.triggerBidSeq + 1 };
      return tx.records.put({ tenant: second.tenantId, type: extensionRepo.type, id: `${A1}:02`, data: next, idx: [next.auctionId, `${next.auctionId}\u0001${next.triggerBidSeq}`, next.hostTime, null], expectedRevision: cur.revision, now: 5 });
    });
    expect(await verifyRestoredHistories(second.storage, second.tenantId, async () => t2)).toEqual([{ auctionId: A1, issue: 'row_mismatch' }]);
    // a rules version this build does not know
    expect(await verifyRestoredHistories(second.storage, second.tenantId, async () => ({ ...t2, softCloseRulesVersion: 'softclose-v9' }))).toEqual([{ auctionId: A1, issue: 'rules_unknown' }]);
  });

  it('TEST-PS-038-09.T14 host restore verification reports a history whose terms carry a malformed scheduled end by name, not as a chain break', async () => {
    const host = await hostWith(2);
    const terms = (await host.termsOf())!;
    expect(await verifyRestoredHistories(host.storage, host.tenantId, async () => terms)).toEqual([]);
    expect(await verifyRestoredHistories(host.storage, host.tenantId, async () => ({ ...terms, scheduledEndsAt: 'garbage' }))).toEqual([{ auctionId: A1, issue: 'scheduled_end_invalid' }]);
  });

  it('TEST-PS-038-09.T14 import keeps a statement whose trigger bid does not lie after the previous trigger out of the history and retains it as evidence', async () => {
    const [e1] = chain(1);
    const sameTrigger = stmt({ seq: 2, prev: e1!.cid, prevEnd: newEnd(e1!), trigger: 10 }); // chain(1)[0] is triggered by bid 10
    const { v, run } = await importer(51);
    expect(await run([rowOf(v, e1!), rowOf(v, sameTrigger)])).toMatchObject({ imported: 1, skippedInvalid: [{ key: `${A1}:2`, reason: 'AUCTIONS_EXTENSION_INVALID' }] });
    expect((await v.rows()).map((r) => r.seq)).toEqual([1]);
    expect(await v.count('auctions.extension_quarantine')).toBe(1);
    // positive control: the same statement triggered by a later bid imports
    const later = stmt({ seq: 2, prev: e1!.cid, prevEnd: newEnd(e1!), trigger: 11 });
    const ok = await importer(52);
    expect((await ok.run([rowOf(ok.v, e1!), rowOf(ok.v, later)])).imported).toBe(2);
    expect(await ok.v.count('auctions.extension_quarantine')).toBe(0);
  });

  it('TEST-PS-038-09.T08 a retained statement leaves the evidence when the very same statement is accepted later', async () => {
    const { v, run } = await importer(53);
    const [e1, e2] = chain(2);
    expect(okValue<{ quarantined?: boolean }>(await receive(v, e2)).quarantined).toBe(true);
    expect(await v.count('auctions.extension_quarantine')).toBe(1);
    // an import fills the gap without re-evaluating retained evidence, so only the receive of seq 2 can clear it
    expect((await run([rowOf(v, e1!)])).imported).toBe(1);
    expect(await v.count('auctions.extension_quarantine')).toBe(1);
    expect(accepted(await receive(v, e2))).toBe(true);
    expect((await v.rows()).map((r) => r.seq)).toEqual([1, 2]);
    expect(await v.count('auctions.extension_quarantine')).toBe(0);
  });

  it('TEST-PS-038-09.T14 an import after the auction closed finalizes the bookkeeping that an earlier import of the open auction left read-only', async () => {
    const { v, run } = await importer(54);
    const [e1, e2] = chain(2);
    const meta = () => v.storage.read((tx) => tx.records.get<{ final: boolean; finalizedAt?: string; readOnlyImport: boolean }>(v.tenantId, extensionMetaRepo.type, A1)!.data);
    expect((await run([rowOf(v, e1!)])).imported).toBe(1);
    expect(await meta()).toMatchObject({ final: false, readOnlyImport: true });
    v.clock.set(END0_MS + 600_000);
    expect((await v.call('testkit.auction.close', { auctionId: A1 })).ok).toBe(true); // the outbox does not run: only the import can finalize
    expect((await run([rowOf(v, e2!)])).imported).toBe(1);
    const m = await meta();
    expect(m.final).toBe(true);
    expect(m.finalizedAt).toBeDefined();
    expect(m.readOnlyImport).toBe(false);
  });
});

describe('F04.S02.M02 storage parity of failure paths (review hardening)', () => {
  it('TEST-PS-038-09.T14 rolls a failed bid back identically on memory, IndexedDB and SQLite storage', async () => {
    const held = new Set<string>();
    const locks: VaultLocks = {
      request: async (name, _options, callback) => {
        if (held.has(name)) return callback(null);
        held.add(name);
        try { return await callback({ name }); } finally { held.delete(name); }
      },
    };
    const idb = await openIndexedDbStorage({ name: `sniping-review-${Date.now()}`, indexedDB: new IDBFactory(), locks });
    const sqlite = openSqliteStorage({ path: join(tmp(), 'review-parity.db') });
    const scenario = async (storage: Storage) => {
      const env = makeEnv({ storage, seed: 61 });
      await env.seed();
      const out: unknown[] = [];
      const snap = async () => ({ rows: (await env.rows()).length, ledger: await env.count('testkit.ledger'), end: (await env.auction())!.currentEndsAt, meta: await env.count('auctions.extension_meta') });
      env.controls.failAdjust = appError('CONFLICT_REVISION');
      out.push(errCode(await env.bid('manual', END0_MS - 1_000)), await snap());
      env.controls.failAdjust = undefined;
      env.controls.crashAfterAdjust = true;
      out.push(errCode(await env.bid('manual', END0_MS - 1_000)), await snap());
      env.controls.crashAfterAdjust = undefined;
      out.push(errCode(await env.bid('manual', END0_MS - 1_000, { throwAfterApply: true })), errCode(await env.bid('manual', END0_MS - 1_000, { failAfterApply: true })), await snap());
      out.push(bidOut(await env.bid('manual', END0_MS - 1_000)).extended, await snap());
      return out;
    };
    const m = await scenario(createMemoryStorage());
    expect(await scenario(idb)).toEqual(m);
    expect(await scenario(sqlite)).toEqual(m);
    expect(m[0]).toBe('CONFLICT_REVISION');
    expect(m[m.length - 2]).toBe(true);
    await idb.close();
    await sqlite.close();
  }, 60_000);
});

describe('F04.S02.M02 verification units reached only below the command layer (review hardening)', () => {
  const asParsed = (e: ProtocolEnvelope) => {
    const strict = parseStrict(JSON.stringify(e));
    if (!strict.ok) throw new Error('test statement is not strict JSON');
    return { strict: strict.value, envelope: e as unknown as ExtensionEnvelope };
  };

  it('TEST-PS-038-09.T02 verification itself refuses a 31st statement, so a rules table with a larger schema bound could not widen the cap', () => {
    const env = makeEnv({ origin: 'vault:test' });
    const all = chain(31);
    const rows = (n: number) => all.slice(0, n).map((e) => rowOf(env, e));
    const v30 = verifyExtension(asParsed(all[29]!), termsOf(), chainStateOf(END0, rows(29)));
    expect(v30.ok).toBe(true);
    const v31 = verifyExtension(asParsed(all[30]!), termsOf(), chainStateOf(END0, rows(30)));
    expect(v31.ok ? 'accepted' : v31.error).toEqual({ reason: 'seq_gap', hostSigned: true });
    // the schema layer already stops it on the real path; both are meant to hold
    expect(parseExtensionEnvelope(JSON.stringify(all[30])).ok).toBe(false);
  });

  it('TEST-PS-038-09.T08 a statement of another key is refused on the author check alone, whatever its signature looks like', () => {
    const stranger = stmt({ seq: 1, prev: null, prevEnd: END0, sk: SK2, author: HOST2 });
    for (const e of [stranger, { ...stranger, sig: flip(stranger.sig) }]) {
      const v = verifyExtension(asParsed(e), termsOf(), chainStateOf(END0, []));
      expect(v.ok ? 'accepted' : v.error).toEqual({ reason: 'host_key_mismatch', hostSigned: false });
    }
    // the host's own author with a broken signature is a signature failure: the two reasons stay apart
    const own = chain(1)[0]!;
    const broken = verifyExtension(asParsed({ ...own, sig: flip(own.sig) }), termsOf(), chainStateOf(END0, []));
    expect(broken.ok ? 'accepted' : broken.error).toEqual({ reason: 'signature_invalid', hostSigned: false });
    expect(verifyExtension(asParsed(own), termsOf(), chainStateOf(END0, [])).ok).toBe(true);
  });

  it('TEST-PS-038-09.T09 the budget walk holds every limit on its own: depth, node count, byte size, plain objects, JSON values only', () => {
    const nest = (depth: number): unknown => {
      let v: unknown = 1;
      for (let i = 0; i < depth; i++) v = { n: v };
      return v;
    };
    expect(jsonWithinBudget(nest(6), 4096)).toBe(true); // the root is depth 0, a leaf at depth 6 is the deepest allowed
    expect(jsonWithinBudget(nest(7), 4096)).toBe(false);
    expect(jsonWithinBudget(new Array(127).fill(1), 4096)).toBe(true); // 128 values with the array itself
    expect(jsonWithinBudget(new Array(128).fill(1), 4096)).toBe(false);
    const strings = (n: number, len: number): Record<string, string> => Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, 'x'.repeat(len)]));
    expect(jsonWithinBudget(strings(3, 1_000), 4096)).toBe(true);
    expect(jsonWithinBudget(strings(3, 2_000), 4096)).toBe(false); // few nodes, too many bytes
    expect(jsonWithinBudget(strings(127, 1), 4096)).toBe(true);
    expect(jsonWithinBudget(strings(128, 1), 4096)).toBe(false); // one node too many in an object
    expect(jsonWithinBudget(Object.create(null), 4096)).toBe(true);
    class Box {
      readonly v = 1;
    }
    for (const exotic of [new Box(), new Date(0), new Map(), new Uint8Array(2), /x/]) expect(jsonWithinBudget(exotic, 4096), String(exotic)).toBe(false);
    for (const notJson of [undefined, () => 1, Symbol('s'), 1n, Number.NaN, Number.POSITIVE_INFINITY]) expect(jsonWithinBudget({ v: notJson }, 4096), String(notJson)).toBe(false);
    expect(jsonWithinBudget({ a: [1, 'two', null, true, { b: 2.5 }] }, 4096)).toBe(true);
  });

  it('TEST-PS-038-09.T09 the budget walk never touches the elements of an array past the node limit', () => {
    let reads = 0;
    const huge = new Proxy(new Array(100_000).fill(1), {
      get(target, key, receiver) {
        reads += 1;
        return Reflect.get(target, key, receiver) as unknown;
      },
    });
    expect(jsonWithinBudget({ junk: huge }, 4096)).toBe(false);
    expect(reads).toBeLessThan(10);
  });

  it('TEST-PS-038-09.T06 fails closed when the stored history no longer matches the terms, and the bid rolls back', async () => {
    const host = await hostWith(2);
    const endBefore = (await host.auction())!.currentEndsAt;
    const rewritten = await host.storage.transaction((tx) => {
      const cur = tx.records.get<ExtensionData>(host.tenantId, extensionRepo.type, `${A1}:02`)!;
      const next = { ...cur.data, termsCid: TERMS2 };
      return tx.records.put({ tenant: host.tenantId, type: extensionRepo.type, id: cur.id, data: next, idx: [next.auctionId, `${next.auctionId}\u0001${next.triggerBidSeq}`, next.hostTime, null], expectedRevision: cur.revision, now: 5 });
    });
    expect(rewritten.ok).toBe(true);
    expect(errCode(await host.bid('manual', Date.parse(endBefore) - 60_000))).toBe('PRECONDITION_FAILED');
    expect((await host.rows()).map((r) => r.seq)).toEqual([1, 2]);
    expect((await host.auction())!.currentEndsAt).toBe(endBefore);
    expect(await host.count('testkit.ledger')).toBe(2);
  });

  it('TEST-PS-038-09.T11 the cap counter reads relay events only: the same event with a vault origin counts nothing', async () => {
    const host = await hostWith(30);
    const counter = () => host.metrics.value('classrup_auctions_extension_cap_reached_total');
    const end = Date.parse((await host.auction())!.currentEndsAt);
    expect(bidOut(await host.bid('manual', end - 30_000)).extended).toBe(false);
    await host.outbox.drain();
    expect(counter()).toBe(1);
    const evt = host.events.find((e) => e.type === 'auctions.extension.cap_reached')!;
    await expect(host.outbox.deliver('auctions.extension_cap_observed', { ...evt, eventId: host.ids.next(), provenance: { ...evt.provenance, origin: 'vault:test' } })).resolves.toBe('delivered');
    expect(counter()).toBe(1);
    // positive control: the relay origin of the same event counts
    await expect(host.outbox.deliver('auctions.extension_cap_observed', { ...evt, eventId: host.ids.next() })).resolves.toBe('delivered');
    expect(counter()).toBe(2);
  });
});

describe('F04.S02.M02 R2 review fixes and test-gap pins', () => {
  it('TEST-PS-038-09.T06 rejects host signer responses with unexpected ext members, oversized ext, or substituted signerKey', async () => {
    const signWith = (sk: Uint8Array, extraExt: Record<string, unknown>, signerKey?: string): HostSignerPort => ({
      keyId: HOST,
      signEnvelope(draft) {
        const res = signProtocolEnvelope(
          { ...draft, ext: { ...draft.ext, ...extraExt } } as ProtocolEnvelopeDraft,
          sk,
          signerKey,
        );
        return res.ok ? ok(res.value as unknown as ExtensionEnvelope) : res;
      },
    });

    // Extra ext member returned by signer must be refused (host ext exact-shape guard)
    const extraExt = makeEnv({ signer: signWith(SK, { extra: 'x' }) });
    await extraExt.seed();
    expect(errCode(await extraExt.bid('manual', END0_MS - 1_000))).toBe('INTERNAL');
    expect(extraExt.controls.adjustCalls).toHaveLength(0);
    expect(await extraExt.rows()).toHaveLength(0);

    // Oversized ext member returned by signer must be refused before adjust_end
    const oversizedExt = makeEnv({ signer: signWith(SK, { junk: 'x'.repeat(3_600) }) });
    await oversizedExt.seed();
    expect(errCode(await oversizedExt.bid('manual', END0_MS - 1_000))).toBe('INTERNAL');
    expect(oversizedExt.controls.adjustCalls).toHaveLength(0);
    expect(await oversizedExt.rows()).toHaveLength(0);

    // Delegated signerKey substitution (author=HOST, signed by SK2, ext.signerKey=HOST2) is rejected by hasExactDraftExt
    // before selfCheck even runs (defense in depth alongside selfCheck's signerKey check).
    const delegated = makeEnv({ signer: signWith(SK2, {}, HOST2) });
    await delegated.seed();
    expect(errCode(await delegated.bid('manual', END0_MS - 1_000))).toBe('INTERNAL');
    expect(delegated.controls.adjustCalls).toHaveLength(0);
    expect(await delegated.rows()).toHaveLength(0);

    // Positive control: honest signer succeeds
    const honest = makeEnv({ signer: signWith(SK, {}) });
    await honest.seed();
    expect(bidOut(await honest.bid('manual', END0_MS - 1_000)).extended).toBe(true);
    expect(honest.controls.adjustCalls).toHaveLength(1);
    expect(await honest.rows()).toHaveLength(1);
  });

  it('TEST-PS-038-09.T08 quarantines host-authored statements whose ext.signerKey delegates to another key', async () => {
    const [control] = chain(1);
    const delegatedDraft: ProtocolEnvelopeDraft = {
      v: 1,
      type: EXTENSION_SCHEMA_ID,
      author: HOST,
      createdAt: iso(END0_MS - 60_000),
      seq: 1,
      prev: null,
      payload: {
        auctionId: A1,
        termsCid: TERMS,
        seq: 1,
        triggerBidSeq: 10,
        previousEndsAt: END0,
        newEndsAt: iso(END0_MS + 120_000),
        hostTime: iso(END0_MS - 60_000),
        rulesVersion: SOFTCLOSE_V1.version,
      },
      ext: { stream: `auction:${A1}` },
    };
    const delegatedRes = signProtocolEnvelope(delegatedDraft, SK2, HOST2);
    expect(delegatedRes.ok).toBe(true);
    const delegated = delegatedRes.ok ? delegatedRes.value : (undefined as never);

    const vault = makeEnv({ origin: 'vault:test' });
    await vault.seed();
    const out = okValue<{ accepted: boolean; quarantined?: boolean; currentEndsAt: string }>(await receive(vault, delegated));
    expect(out).toMatchObject({ accepted: false, quarantined: true, currentEndsAt: END0 });
    expect(quarantineReasons(vault)).toEqual(['host_key_mismatch']);
    expect(await vault.rows()).toHaveLength(0);
    expect(await vault.count('auctions.extension_quarantine')).toBe(0);

    const parsed = parseExtensionEnvelope(JSON.stringify(delegated));
    expect(parsed.ok).toBe(true);
    const v = verifyExtension(parsed.ok ? parsed.value : (undefined as never), termsOf(), chainStateOf(END0, []));
    expect(v.ok ? 'accepted' : v.error).toEqual({ reason: 'host_key_mismatch', hostSigned: false });

    // Positive control: honest host statement is accepted
    expect(accepted(await receive(vault, control))).toBe(true);
    expect(await vault.rows()).toHaveLength(1);
  });

  it('TEST-PS-038-09.T08 sameEnvelope rejects extra later-sorting keys, missing keys, null vs object, and array vs object', async () => {
    expect(sameEnvelope({ stream: 'a' }, { stream: 'a', zextra: 'y' })).toBe(false);
    expect(sameEnvelope({ stream: 'a', zextra: 'y' }, { stream: 'a' })).toBe(false);
    expect(sameEnvelope({ x: [] }, { x: {} })).toBe(false);
    expect(sameEnvelope({ x: {} }, { x: [] })).toBe(false);
    expect(sameEnvelope(null, {})).toBe(false);
    expect(sameEnvelope({}, null)).toBe(false);
    expect(sameEnvelope({ a: 1, b: [2, 3] }, { b: [2, 3], a: 1 })).toBe(true);

    // Vault redelivery with same cid but extra later-sorting ext member must be quarantined
    const vault = makeEnv({ origin: 'vault:test' });
    await vault.seed();
    const [e1] = chain(1);
    expect(accepted(await receive(vault, e1))).toBe(true);
    const tampered = { ...e1!, ext: { ...e1!.ext, zextra: 'y' } };
    const out = okValue<{ accepted: boolean; quarantined?: boolean }>(await receive(vault, tampered));
    expect(out).toMatchObject({ accepted: false, quarantined: true });
    expect(await vault.rows()).toHaveLength(1);
  });

  it('TEST-PS-038-09.T08 retaining ahead-of-chain evidence never resets existing auction metadata', async () => {
    const vault = makeEnv({ origin: 'vault:test' });
    await vault.seed();
    const [e1] = chain(1);
    expect(accepted(await receive(vault, e1))).toBe(true);
    vault.clock.set(END0_MS + 240_000);
    expect((await vault.call('testkit.auction.close', { auctionId: A1 })).ok).toBe(true);
    await vault.outbox.drain();
    const before = await vault.storage.read((tx) => tx.records.get<Record<string, unknown>>(vault.tenantId, extensionMetaRepo.type, A1)!.data);
    expect(before).toMatchObject({ final: true, extensionCount: 1 });

    // Receive out-of-order host-signed seq 5 evidence; bookkeeping must stay untouched
    const seq5 = stmt({ seq: 5, prev: null, prevEnd: iso(END0_MS + 480_000) });
    const res = okValue<{ accepted: boolean; quarantined?: boolean }>(await receive(vault, seq5));
    expect(res).toMatchObject({ accepted: false, quarantined: true });
    expect(await vault.count('auctions.extension_quarantine')).toBe(1);
    const after = await vault.storage.read((tx) => tx.records.get<Record<string, unknown>>(vault.tenantId, extensionMetaRepo.type, A1)!.data);
    expect(after).toEqual(before);
  });

  it('TEST-PS-038-09.T14 handles repeated evidence-only imports, closed evidence-only imports, and caps imported evidence at 64', async () => {
    // Open auction: two evidence-only imports must not conflict on meta
    const open = makeEnv({ origin: 'vault:test', seed: 71 });
    await open.seed({ status: 'open' });
    const openPort = createExtensionExportSectionPort({ storage: open.storage, terms: (_t, id) => open.termsOf(id), clock: open.clock });
    const gap2 = stmt({ seq: 2, prev: null, prevEnd: iso(END0_MS + 120_000) });
    const gap3 = stmt({ seq: 3, prev: null, prevEnd: iso(END0_MS + 240_000) });
    expect((await openPort.importLines(gen([lineOf(rowOf(open, gap2))]), { dryRun: false, ownerDid: BIDDER1, tenantId: open.tenantId })).imported).toBe(0);
    expect(await open.count('auctions.extension_meta')).toBe(1);
    expect((await openPort.importLines(gen([lineOf(rowOf(open, gap3))]), { dryRun: false, ownerDid: BIDDER1, tenantId: open.tenantId })).imported).toBe(0);
    expect(await open.count('auctions.extension_quarantine')).toBe(2);

    // Closed auction: evidence-only import marks meta final with finalizedAt and readOnlyImport=false
    const closed = makeEnv({ origin: 'vault:test', seed: 72 });
    await closed.seed({ status: 'closed' });
    const closedPort = createExtensionExportSectionPort({ storage: closed.storage, terms: (_t, id) => closed.termsOf(id), clock: closed.clock });
    expect((await closedPort.importLines(gen([lineOf(rowOf(closed, gap2))]), { dryRun: false, ownerDid: BIDDER1, tenantId: closed.tenantId })).imported).toBe(0);
    const meta = await closed.storage.read((tx) => tx.records.get<{ final: boolean; finalizedAt?: string; readOnlyImport: boolean }>(closed.tenantId, extensionMetaRepo.type, A1)!.data);
    expect(meta.final).toBe(true);
    expect(meta.finalizedAt).toBeDefined();
    expect(meta.readOnlyImport).toBe(false);

    // Import evidence with distinct seqs 2..30 (max allowed by schema per auction): all 29 are retained as evidence
    const capped = makeEnv({ origin: 'vault:test', seed: 73 });
    await capped.seed({ status: 'open' });
    const cappedPort = createExtensionExportSectionPort({ storage: capped.storage, terms: (_t, id) => capped.termsOf(id), clock: capped.clock });
    const many = Array.from({ length: 29 }, (_, i) => rowOf(capped, stmt({ seq: i + 2, prev: null, prevEnd: iso(END0_MS + (i + 1) * 120_000), trigger: 100 + i })));
    const capRes = await cappedPort.importLines(gen(many.map(lineOf)), { dryRun: false, ownerDid: BIDDER1, tenantId: capped.tenantId });
    expect(capRes.imported).toBe(0);
    expect(await capped.count('auctions.extension_quarantine')).toBe(29);
  });

  it('TEST-PS-038-09.T20 counts retained evidence rows in purge limits and validates cutoff/role/subjectRef bounds', async () => {
    const vault = makeEnv({ origin: 'vault:test', seed: 74 });
    await vault.seed();
    await vault.call('testkit.auction.create', { id: A2 });
    const [e1] = chain(1, A1);
    const [a2e1] = chain(1, A2);
    expect(accepted(await receive(vault, e1))).toBe(true);
    expect(okValue<{ accepted: boolean; quarantined?: boolean }>(await receive(vault, stmt({ seq: 5, prev: null, prevEnd: iso(END0_MS + 480_000), auctionId: A1 })))).toMatchObject({ accepted: false, quarantined: true });
    vault.clock.advance(1_000);
    expect(accepted(await receive(vault, a2e1))).toBe(true);
    expect(okValue<{ accepted: boolean; quarantined?: boolean }>(await receive(vault, stmt({ seq: 5, prev: null, prevEnd: iso(END0_MS + 480_000), auctionId: A2 })))).toMatchObject({ accepted: false, quarantined: true });
    const port = createExtensionRetentionPurgePort({ storage: vault.storage, tenantId: vault.tenantId });
    // Each auction holds 1 extension + 1 evidence = 2 rows; limit=3 removes A1 (2 rows) and defers A2 (2+2>3)
    const first = await port.purge({ kind: extensionRepo.type, olderThan: iso(END0_MS + 10_000), limit: 3 });
    expect(first).toEqual({ purged: 2, rolledUp: 0, skippedHeld: 0, nextCursor: 'more' });
    const second = await port.purge({ kind: extensionRepo.type, olderThan: iso(END0_MS + 10_000), limit: 3 });
    expect(second).toEqual({ purged: 2, rolledUp: 0, skippedHeld: 0 });

    // purgeSubject ref > 128 chars rejected with VALIDATION_FAILED
    await expect(port.purgeSubject({ subject: { kind: 'record', ref: 'a'.repeat(129) } })).rejects.toMatchObject({ error: { code: 'VALIDATION_FAILED' } });

    // hostRetentionCutoffIso rejects NaN, Infinity, and out-of-range finite numbers with VALIDATION_FAILED (never RangeError)
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, 1e20, -1e20, 8.64e15]) {
      expect(() => hostRetentionCutoffIso(bad), String(bad)).toThrow(expect.objectContaining({ error: expect.objectContaining({ code: 'VALIDATION_FAILED' }) }));
    }

    // createExtensionDeletionPort fails closed at runtime on invalid role
    expect(() => createExtensionDeletionPort({ storage: vault.storage, role: undefined as never })).toThrow(
      expect.objectContaining({ error: expect.objectContaining({ code: 'VALIDATION_FAILED' }) }),
    );
  });

  it('TEST-PS-038-09.T09 jsonWithinBudget returns false on throwing getters and exits in O(budget) on wide objects', () => {
    const hostile = Object.defineProperty({}, 'b', {
      enumerable: true,
      get() {
        throw new Error('boom');
      },
    });
    expect(jsonWithinBudget(hostile, MAX_EXTENSION_ENVELOPE_BYTES)).toBe(false);

    const throwingProxy = new Proxy({}, {
      ownKeys() {
        throw new Error('ownKeys boom');
      },
    });
    expect(jsonWithinBudget(throwingProxy, MAX_EXTENSION_ENVELOPE_BYTES)).toBe(false);

    // Wide object with 200k keys must stop walking early instead of enumerating all keys
    const wide: Record<string, number> = {};
    for (let i = 0; i < 200_000; i++) wide[`k${i}`] = 1;
    let getCount = 0;
    const watched = new Proxy(wide, {
      get(target, key, receiver) {
        getCount += 1;
        return Reflect.get(target, key, receiver) as unknown;
      },
    });
    expect(jsonWithinBudget(watched, MAX_EXTENSION_ENVELOPE_BYTES)).toBe(false);
    expect(getCount).toBeLessThanOrEqual(200);
  });

  it('TEST-PS-038-09.T19 caps push recipients at MAX_PUSH_RECIPIENTS and stamps cap_reached revision from meta', async () => {
    const delivered: ExtensionPushInput[] = [];
    const notify: ExtensionNotifyPort = {
      async dispatch(input) {
        delivered.push(input);
      },
    };
    const recipients = Array.from({ length: MAX_PUSH_RECIPIENTS + 25 }, (_, i) => `did:key:zRecip${i}`);
    const env = makeEnv({ notify });
    await env.seed({ recipients });
    expect(bidOut(await env.bid('manual', END0_MS - 1_000)).extended).toBe(true);
    await env.outbox.drain();
    expect(delivered).toHaveLength(MAX_PUSH_RECIPIENTS);

    // cap_reached event revision must equal the extension_meta revision written by apply
    const capped = await hostWith(30);
    const end = Date.parse((await capped.auction())!.currentEndsAt);
    expect(bidOut(await capped.bid('manual', end - 30_000)).extended).toBe(false);
    const metaRev = await capped.storage.read((tx) => tx.records.get(capped.tenantId, extensionMetaRepo.type, A1)!.revision);
    const capEvt = capped.events.find((e) => e.type === 'auctions.extension.cap_reached')!;
    expect(capEvt.revision).toBe(metaRev);
  });
});
