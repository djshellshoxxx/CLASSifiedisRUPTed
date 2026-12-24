import { describe, expect, it, vi } from 'vitest';
import { canonicalJson, defineCommand, sha256Hex, z, type Actor } from '@classrup/kernel';
import { createTestKernel } from '@classrup/kernel/testing';
import { decodeBase64url, didFromPublicKey, encodeBase64url, publicKeyFromDid, type StatementSigner } from '@classrup/security';
import * as consentModule from './index.ts';
import * as commsApi from '../../index.ts';
import { consentDefinitions, consentRepo, consentSigningBytes, payloadSchema, signConsentStatement, statementSchema, verifyConsentStatement, type ConsentPayload, type ConsentStatement, type ConsentSubject } from './index.ts';

type Res = { ok: boolean; value?: unknown; error?: { code: string } };
function val<T>(r: Res): T { if (!r.ok) throw new Error(r.error?.code); return (r.value as { value: T }).value; }
const code = (r: Res) => r.ok ? 'ok' : r.error?.code;
async function signer(): Promise<StatementSigner> {
  const keys = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
  const principal = didFromPublicKey(new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey)));
  return { principal, sign: async bytes => new Uint8Array(await crypto.subtle.sign('Ed25519', keys.privateKey, new Uint8Array(bytes))), lock() {} };
}
async function setup(withKeyPolicy = false, extraParticipants: readonly string[] = []) {
  const k = createTestKernel();
  const alice = await signer(); const bob = await signer(); const outsider = await signer();
  const actor: Actor = { kind: 'user', id: alice.principal, roles: ['member'] };
  const ref = k.ids.next(); const hash = await sha256Hex(canonicalJson({ terms: 'Exact offer', revision: 1 }));
  const textHash = await sha256Hex('I agree with this exact offer revision.');
  const versions = new Map<number, ConsentSubject>();
  let current = 1;
  let committed = false;
  let keyCutoff = Infinity;
  const participants = [{ did: alice.principal, roles: ['buyer'] }, { did: bob.principal, roles: ['seller'] }, ...extraParticipants.map(did => ({ did, roles: ['seller'] }))];
  versions.set(1, { revision: 1, currentRevision: 1, hash, participants, committed: false });
  const defs = consentDefinitions({ localPrincipal: () => alice.principal, signer: alice,
    ...(withKeyPolicy ? { keyFor: async (p: ConsentPayload, at: string) => Date.parse(at) < keyCutoff && p.signerKeyId === p.signerDid ? publicKeyFromDid(p.signerDid) : undefined } : {}),
    subject: (_tx, type, id, revision = current) => { const s = versions.get(revision); return type === 'bazaar_offer' && id === ref && s ? { ...s, currentRevision: current, committed } : undefined; },
    wording: [{ key: 'consent.bazaar.offer.v1', subjectType: 'bazaar_offer', textHash, roles: ['buyer', 'seller'] }],
  });
  k.registry.add(...defs.all);
  const input = { subjectType: 'bazaar_offer' as const, subjectRef: ref, subjectRevision: 1, subjectRevisionHash: hash, statementKey: 'consent.bazaar.offer.v1', statementTextHash: textHash, kind: 'consent' as const, readConfirmed: true };
  const query = { subjectType: input.subjectType, subjectRef: ref, subjectRevisionHash: hash, signerDid: alice.principal, statementKey: input.statementKey };
  const cmd = (name: string, i: unknown, as = actor) => k.cmd(name, i, { actor: as });
  const ask = (name: string, i: unknown, as = actor) => k.ask(name, i, { actor: as });
  const sign = () => cmd('comms.consent.sign', input);
  const make = async (who: StatementSigner, over: Partial<ConsentPayload> = {}) => signConsentStatement(who, {
    signerDid: who.principal, signerKeyId: who.principal, subjectType: 'bazaar_offer', subjectRef: ref, subjectRevision: 1, subjectRevisionHash: hash,
    statementKey: input.statementKey, statementTextHash: textHash, signedAtClaim: k.clock.iso(), kind: 'consent', ...over,
  });
  return { k, alice, bob, outsider, actor, ref, hash, textHash, input, query, cmd, ask, sign, make,
    revise: async (next = current + 1) => { current = next; const hash = await sha256Hex(`revision ${next}`); versions.set(next, { revision: next, currentRevision: next, hash, participants, committed: false }); return { subjectRevision: next, subjectRevisionHash: hash }; },
    commit: () => { committed = true; },
    revokeKeysAfter: (at: number) => { keyCutoff = at; },
  };
}

describe('Explicit signed consent core', () => {
  it('checks stored first-seen key validity on exact replay while rejecting new statements after key revocation', async () => {
    const e = await setup(true); const peer = await e.make(e.bob);
    val(await e.cmd('comms.consent.accept', { statement: peer, provenance: {} }));
    e.k.clock.advance(1_000); e.revokeKeysAfter(e.k.clock.now());
    expect(code(await e.cmd('comms.consent.accept', { statement: peer, provenance: { via: ['file'] } }))).toBe('ok');
    expect(val(await e.ask('comms.consent.verify', { ...e.query, signerDid: e.bob.principal }))).toMatchObject({ result: 'valid' });
    const newStatement = await e.make(e.bob);
    expect(code(await e.cmd('comms.consent.accept', { statement: newStatement, provenance: {} }))).toBe('COMMS_CONSENT_SIGNATURE_INVALID');
    expect(e.k.events.filter(x => x.type === 'comms.consent.received')).toHaveLength(1);
    // CTR-EVT-001:EVT-9: a received statement's event is federated and carries the verified signature.
    expect(e.k.events.find(x => x.type === 'comms.consent.received')).toMatchObject({ actor: { kind: 'federated', id: peer.payload.signerDid }, provenance: { sig: peer.signature } });
    expect(val<{ items: unknown[] }>(await e.ask('comms.consent.list_for_subject', { subjectType: 'bazaar_offer', subjectRef: e.ref })).items).toHaveLength(1);
  });


  it('rolls back failed signing and detects altered stored signatures before reporting consent valid', async () => {
    const e = await setup();
    const actual = e.alice.sign;
    e.alice.sign = async () => new Uint8Array(64);
    expect(code(await e.sign())).toBe('COMMS_CONSENT_SIGNATURE_INVALID');
    expect(e.k.events).toEqual([]);
    expect(val<{ items: unknown[] }>(await e.ask('comms.consent.list_for_subject', { subjectType: 'bazaar_offer', subjectRef: e.ref })).items).toEqual([]);
    e.alice.sign = actual;
    const signed = val<{ consentId: string }>(await e.sign());
    const corrupt = defineCommand({ name: 'test.consent.corrupt', module: 'F99.S01.M01', capability: 'test.consent.corrupt', idempotent: false, input: z.strictObject({}), handler(ctx) {
      const repo = ctx.tx.repo(consentRepo); const row = repo.get(signed.consentId);
      if (!row) throw new Error('Missing fixture consent');
      return repo.put(row.id, { ...row.data, statement: { ...row.data.statement, signature: encodeBase64url(new Uint8Array(64)) } }, { expectedRevision: row.revision });
    } });
    e.k.registry.add(corrupt);
    val(await e.cmd('test.consent.corrupt', {}));
    expect(code(await e.ask('comms.consent.verify', e.query))).toBe('COMMS_CONSENT_SIGNATURE_INVALID');
  });

  it('retains distinct authenticated duplicate CIDs so a remote revocation can refer to the exact signed statement', async () => {
    const e = await setup();
    const first = await e.make(e.bob);
    e.k.clock.advance(1000);
    const duplicate = await e.make(e.bob);
    for (const statement of [first, duplicate]) val(await e.cmd('comms.consent.accept', { statement, provenance: { via: ['file'] } }));
    const revocation = await e.make(e.bob, { kind: 'revocation', revokes: duplicate.cid });
    val(await e.cmd('comms.consent.accept', { statement: revocation, provenance: { via: ['file'] } }));
    expect(val(await e.ask('comms.consent.verify', { ...e.query, signerDid: e.bob.principal }))).toMatchObject({ result: 'revoked' });
    expect(val<{ items: unknown[] }>(await e.ask('comms.consent.list_for_subject', { subjectType: 'bazaar_offer', subjectRef: e.ref })).items).toHaveLength(3);
  });

  it('binds exact consent bytes, content address, participant role, wording and revision; no text leaks into events', async () => {
    const e = await setup();
    const signed = val<{ consentId: string; statement: ConsentStatement; revision: number }>(await e.sign());
    const payload = signed.statement.payload;
    const bytes = new TextEncoder().encode(`classrup.consent.v1\0${canonicalJson(payload)}`);
    expect(consentSigningBytes(payload)).toEqual(bytes);
    expect(signed.statement.signature).toBe(encodeBase64url(await e.alice.sign(bytes)));
    expect(signed.consentId).toBe(`sha256-${await sha256Hex(canonicalJson({ payload, signature: signed.statement.signature }))}`);
    expect(await verifyConsentStatement(signed.statement)).toEqual(signed.statement);
    expect(val(await e.ask('comms.consent.verify', e.query))).toMatchObject({ result: 'valid', consentId: signed.consentId });
    expect(JSON.stringify(e.k.events)).not.toContain('Exact offer');
    expect(JSON.stringify(e.k.events)).not.toContain(signed.statement.signature);
    expect(e.k.events.filter(x => x.type === 'comms.consent.signed')).toHaveLength(1);
  });

  it('rejects stale or mismatched revisions, bad wording, missing confirmation and foreign users without writes', async () => {
    const e = await setup();
    for (const patch of [{ subjectRevisionHash: 'f'.repeat(64) }, { statementTextHash: 'f'.repeat(64) }, { readConfirmed: false }, { subjectRevision: 8 }]) {
      expect(code(await e.cmd('comms.consent.sign', { ...e.input, ...patch }))).not.toBe('ok');
    }
    expect(code(await e.cmd('comms.consent.sign', e.input, { kind: 'user', id: e.outsider.principal, roles: ['member'] }))).toBe('FORBIDDEN');
    expect(val<{ items: unknown[] }>(await e.ask('comms.consent.list_for_subject', { subjectType: 'bazaar_offer', subjectRef: e.ref })).items).toEqual([]);
    expect(e.k.events).toHaveLength(0);
    await e.revise();
    expect(code(await e.sign())).toBe('COMMS_CONSENT_STALE');
  });

  it('deduplicates signing despite clock changes and receiving the same content despite new idempotency keys', async () => {
    const e = await setup();
    const first = val<{ consentId: string; statement: ConsentStatement }>(await e.sign());
    e.k.clock.advance(10_000);
    expect(val(await e.sign())).toMatchObject({ consentId: first.consentId, statement: first.statement });
    const peer = await e.make(e.bob);
    for (let i = 0; i < 5; i++) expect(code(await e.cmd('comms.consent.accept', { statement: peer, provenance: { via: ['file'] } }))).toBe('ok');
    expect(e.k.events.filter(x => x.type === 'comms.consent.signed')).toHaveLength(1);
    expect(e.k.events.filter(x => x.type === 'comms.consent.received')).toHaveLength(1);
    expect(val<{ items: unknown[] }>(await e.ask('comms.consent.list_for_subject', { subjectType: 'bazaar_offer', subjectRef: e.ref })).items).toHaveLength(2);
  });

  it('rejects tampered, foreign-participant, wrong protocol and unregistered-key statements before persistence', async () => {
    const e = await setup(); const peer = await e.make(e.bob);
    const attempts = [
      { ...peer, payload: { ...peer.payload, kind: 'decline' } },
      await e.make(e.outsider),
      { ...peer, signature: encodeBase64url(await e.bob.sign(new TextEncoder().encode(canonicalJson(peer.payload)))) },
      await e.make(e.bob, { signerKeyId: e.outsider.principal }),
    ];
    for (const statement of attempts) expect(code(await e.cmd('comms.consent.accept', { statement, provenance: { via: ['file'] } }))).not.toBe('ok');
    expect(e.k.events).toHaveLength(0);
    expect(val<{ items: unknown[] }>(await e.ask('comms.consent.list_for_subject', { subjectType: 'bazaar_offer', subjectRef: e.ref })).items).toEqual([]);
  });

  it('refuses a consent naming a participant that someone else signed', async () => {
    const e = await setup(); const peer = await e.make(e.bob);
    const signature = encodeBase64url(await e.outsider.sign(consentSigningBytes(peer.payload)));
    const statement = { payload: peer.payload, signature, cid: `sha256-${await sha256Hex(canonicalJson({ payload: peer.payload, signature }))}` };
    expect(code(await e.cmd('comms.consent.accept', { statement, provenance: { via: ['file'] } }))).toBe('COMMS_CONSENT_SIGNATURE_INVALID');
    expect(e.k.events).toHaveLength(0);
  });

  it('keeps revocation monotonic and never orders consent, decline or revocation by time claims', async () => {
    const e = await setup(); const first = val<{ consentId: string; statement: ConsentStatement }>(await e.sign());
    const decline = await e.make(e.alice, { kind: 'decline', signedAtClaim: '2026-11-01T00:00:00.000Z' });
    expect(code(await e.cmd('comms.consent.accept', { statement: decline, provenance: { via: ['file'] } }))).toBe('ok');
    expect(val(await e.ask('comms.consent.verify', e.query))).toMatchObject({ result: 'conflicted' });
    expect(code(await e.cmd('comms.consent.revoke', { consentId: first.consentId, expectedRevision: 99 }))).toBe('CONFLICT_REVISION');
    val(await e.cmd('comms.consent.revoke', { consentId: first.consentId, expectedRevision: 1 }));
    expect(val(await e.ask('comms.consent.verify', e.query))).toMatchObject({ result: 'revoked' });
    e.k.clock.advance(1_000);
    val(await e.sign());
    expect(val(await e.ask('comms.consent.verify', e.query))).toMatchObject({ result: 'revoked' });
    expect(code(await e.cmd('comms.consent.revoke', { consentId: first.consentId, expectedRevision: 2 }))).toBe('COMMS_CONSENT_NOT_REVOCABLE');
  });

  it('reports old consent stale after subject revision and rejects revocation after the owner commits', async () => {
    const e = await setup(); const first = val<{ consentId: string }>(await e.sign());
    await e.revise();
    expect(val(await e.ask('comms.consent.verify', e.query))).toMatchObject({ result: 'stale' });
    e.commit();
    expect(code(await e.cmd('comms.consent.revoke', { consentId: first.consentId, expectedRevision: 1 }))).toBe('COMMS_CONSENT_NOT_REVOCABLE');
  });

  it('flags clock suspicion while keeping authenticated past/future claims and hides subject evidence from foreign users', async () => {
    const e = await setup();
    const peer = await e.make(e.bob, { signedAtClaim: '2020-01-01T00:00:00.000Z' });
    val(await e.cmd('comms.consent.accept', { statement: peer, provenance: { via: ['file'] } }));
    expect(val(await e.ask('comms.consent.verify', { ...e.query, signerDid: e.bob.principal }))).toMatchObject({ result: 'valid', clockSuspect: true });
    const outsider: Actor = { kind: 'user', id: e.outsider.principal, roles: ['member'] };
    expect(code(await e.ask('comms.consent.verify', e.query, outsider))).toBe('NOT_FOUND');
    expect(code(await e.ask('comms.consent.list_for_subject', { subjectType: 'bazaar_offer', subjectRef: e.ref }, outsider))).toBe('NOT_FOUND');
    expect(code(await e.cmd('comms.consent.accept', { statement: peer, provenance: {} }, outsider))).toBe('FORBIDDEN');
  });

  it('rejects new-CID repeated revocations without consuming another consent withdrawal reserve', async () => {
    const e = await setup(); const first = val<{ consentId: string }>(await e.sign());
    const revision = await e.revise();
    const second = val<{ consentId: string }>(await e.cmd('comms.consent.sign', { ...e.input, ...revision }));
    const revoked = val<{ statement: ConsentStatement }>(await e.cmd('comms.consent.revoke', { consentId: first.consentId, expectedRevision: 1 }));
    // Exact replay remains idempotent, even when the original row is terminal.
    expect(code(await e.cmd('comms.consent.accept', { statement: revoked.statement, provenance: {} }))).toBe('ok');
    e.k.clock.advance(1_000);
    const repeated = await e.make(e.alice, { kind: 'revocation', revokes: first.consentId });
    expect(code(await e.cmd('comms.consent.accept', { statement: repeated, provenance: {} }))).toBe('COMMS_CONSENT_NOT_REVOCABLE');
    expect(val<{ items: unknown[] }>(await e.ask('comms.consent.list_for_subject', { subjectType: 'bazaar_offer', subjectRef: e.ref })).items).toHaveLength(3);
    expect(code(await e.cmd('comms.consent.revoke', { consentId: second.consentId, expectedRevision: 1 }))).toBe('ok');
  });

  it('rejects mismatched revocation targets and reserves withdrawal capacity when normal evidence is full', async () => {
    const e = await setup(); const first = val<{ consentId: string }>(await e.sign());
    const wrong = await e.make(e.bob, { kind: 'revocation', revokes: first.consentId });
    expect(code(await e.cmd('comms.consent.accept', { statement: wrong, provenance: {} }))).toBe('COMMS_CONSENT_NOT_REVOCABLE');
    const originals = [first.consentId];
    for (let i = 2; i <= 10; i++) {
      const revision = await e.revise(i);
      originals.push(val<{ consentId: string }>(await e.cmd('comms.consent.sign', { ...e.input, ...revision })).consentId);
    }
    const eleventh = await e.revise(11);
    expect(code(await e.cmd('comms.consent.sign', { ...e.input, ...eleventh }))).toBe('RATE_LIMITED');
    for (const consentId of originals) expect(code(await e.cmd('comms.consent.revoke', { consentId, expectedRevision: 1 }))).toBe('ok');
    const rows = val<{ items: Array<{ data: { status: string; statement: ConsentStatement } }> }>(await e.ask('comms.consent.list_for_subject', { subjectType: 'bazaar_offer', subjectRef: e.ref })).items;
    expect(rows).toHaveLength(20);
    expect(rows.filter(r => r.data.status === 'revoked')).toHaveLength(10);
  });
});

// P1: raw crypto.subtle.verify('Ed25519') is engine dependent. Small-order / non-canonical did:key public keys
// make R=identity,S=0 verify for ANY message on cofactorless engines (Node 22.23 accepts it, Node 24.22 rejects it, both
// on OpenSSL 3.5.9), so anyone could mint consent "signed" by that DID. A mixed-order key (A = P + T8) is accepted by both.
// Verification must use the strict verifier from @classrup/security. Engine verdicts are pinned only in
// packages/federation/src/envelope.test.ts (ENGINE-CANARY); nothing here asserts engine behaviour.
describe('Consent verification is strict Ed25519, independent of the WebCrypto engine', () => {
  const identityKey = Uint8Array.from({ length: 32 }, (_, i) => (i === 0 ? 1 : 0));
  // 0x01 00..00 with the sign bit set: non-canonical encoding of the identity point.
  const identitySignBit = Uint8Array.from({ length: 32 }, (_, i) => (i === 0 ? 1 : i === 31 ? 0x80 : 0));
  // y = p + 1 (p = 2^255 - 19) aliases y = 1 (identity): non-canonical y >= p.
  const identityYPlusP = Uint8Array.from({ length: 32 }, (_, i) => (i === 0 ? 0xee : i === 31 ? 0x7f : 0xff));
  const SMALL_ORDER_KEYS: ReadonlyArray<readonly [string, Uint8Array]> = [
    ['small-order key A=identity', identityKey],
    ['non-canonical key A=identity with sign bit', identitySignBit],
    ['non-canonical key A=identity with y=p+1', identityYPlusP],
  ];
  // R = identity (0x01 00..00), S = 0: satisfies [S]B == R + [k]A for every message when A has small order.
  const universalSig = encodeBase64url(Uint8Array.from({ length: 64 }, (_, i) => (i === 0 ? 1 : 0)));
  const forge = async (e: Awaited<ReturnType<typeof setup>>, key: Uint8Array, signature = universalSig): Promise<ConsentStatement> => {
    const signerDid = didFromPublicKey(key);
    const payload: ConsentPayload = {
      signerDid, signerKeyId: signerDid, subjectType: 'bazaar_offer', subjectRef: e.ref, subjectRevision: 1, subjectRevisionHash: e.hash,
      statementKey: e.input.statementKey, statementTextHash: e.textHash, signedAtClaim: e.k.clock.iso(), kind: 'consent',
    };
    return { payload, signature, cid: `sha256-${await sha256Hex(canonicalJson({ payload, signature }))}` };
  };
  const invalid = new Error('Consent signature invalid');

  for (const [name, key] of SMALL_ORDER_KEYS) {
    it(`verifyConsentStatement rejects universal forgery: ${name}`, async () => {
      const e = await setup();
      await expect(verifyConsentStatement(await forge(e, key))).rejects.toThrowError(invalid);
    });

    it(`comms.consent.accept rejects universal forgery by a listed participant: ${name}`, async () => {
      const e = await setup(false, [didFromPublicKey(key)]);
      const statement = await forge(e, key);
      expect(code(await e.cmd('comms.consent.accept', { statement, provenance: { via: ['file'] } }))).toBe('COMMS_CONSENT_SIGNATURE_INVALID');
      expect(e.k.events).toHaveLength(0);
      expect(val<{ items: unknown[] }>(await e.ask('comms.consent.list_for_subject', { subjectType: 'bazaar_offer', subjectRef: e.ref })).items).toEqual([]);
    });
  }

  // Synthetic vector, generated offline with noble Point math (scratch generator, not in repo): A = [a]B + T8 (order-8 point),
  // R = [r]B + [m]T8 with (m + k) % 8 == 0, S = r + k*a mod L, over consentSigningBytes(payload) below. Cofactorless engines
  // accept it (observed: Node 22.23.5 and Node 24.22.3, OpenSSL 3.5.9); the strict verifier rejects it (mixed-order A).
  it('verifyConsentStatement rejects mixed-order key forgery (accepted by platform WebCrypto on Node 22 and 24)', async () => {
    const signerDid = 'did:key:z6Mks3a315Y8KayfKoAfzjFeTDWh4QfbcRegCsqWhYL2W8pF';
    const signature = 'rEkzDEb9TqSKfASx27Py5ti3GW-4YaphtGxozNZGur500HBIcO4dH3XSVpvN0WIcO2oVQ2l5S_0cEgBMlkShAw';
    const payload: ConsentPayload = {
      signerDid, signerKeyId: signerDid, subjectType: 'bazaar_offer', subjectRef: '0192f430-0000-7000-8000-000000000001' as ConsentPayload['subjectRef'], subjectRevision: 1,
      subjectRevisionHash: 'a'.repeat(64), statementKey: 'consent.bazaar.offer.v1', statementTextHash: 'b'.repeat(64),
      signedAtClaim: '2026-11-09T12:00:00.000Z', kind: 'consent',
    };
    const statement: ConsentStatement = { payload, signature, cid: `sha256-${await sha256Hex(canonicalJson({ payload, signature }))}` };
    await expect(verifyConsentStatement(statement)).rejects.toThrowError(invalid);
  });

  it('engine independent: engine verify forced true, tampered signature still rejected', async () => {
    const e = await setup();
    const honest = await e.make(e.bob);
    const raw = decodeBase64url(honest.signature, 64).slice();
    raw[40] = (raw[40] ?? 0) ^ 1;
    const signature = encodeBase64url(raw);
    const tampered = { ...honest, signature, cid: `sha256-${await sha256Hex(canonicalJson({ payload: honest.payload, signature }))}` };
    const spy = vi.spyOn(crypto.subtle, 'verify').mockResolvedValue(true);
    try {
      await expect(verifyConsentStatement(tampered)).rejects.toThrowError(invalid);
    } finally { spy.mockRestore(); }
  });

  it('engine independent: engine without Ed25519 importKey (old WebKit) still verifies an honest statement', async () => {
    const e = await setup();
    const honest = await e.make(e.bob);
    const spy = vi.spyOn(crypto.subtle, 'importKey').mockRejectedValue(new DOMException('unsupported', 'NotSupportedError'));
    try {
      await expect(verifyConsentStatement(honest)).resolves.toEqual(honest);
    } finally { spy.mockRestore(); }
  });
});

// T-08 (DIV-06): did:key fields are decoded by the authoritative decoder (security publicKeyFromDid), not only prefix-checked.
// Only ordinary valid keys and clearly malformed DIDs are used here; small-order key handling is the decoder's own contract.
describe('did:key fields in consent statements and queries use the authoritative decoder', () => {
  const MALFORMED: ReadonlyArray<readonly [string, string]> = [
    ['not base58', 'did:key:z6MkNotBase58Because0OIlAreExcluded000000000000'],
    ['too short', 'did:key:zabc'],
    ['a plausible string that is not an Ed25519 multicodec key', `did:key:z6Mk${'a'.repeat(44)}`],
    ['a secp256k1 did:key', 'did:key:zQ3shokFTS3brHcDQrn82RUDfCZESWL1ZdCEJwekUDPQiYBme'],
  ];

  it('accepts statements and queries carrying ordinary generated did:key signers', async () => {
    const e = await setup();
    const honest = await e.make(e.bob);
    expect(payloadSchema.safeParse(honest.payload).success).toBe(true);
    expect(statementSchema.safeParse(honest).success).toBe(true);
    expect(val(await e.ask('comms.consent.verify', { ...e.query, signerDid: e.bob.principal }))).toMatchObject({ result: 'missing' });
  });

  for (const [name, did] of MALFORMED) {
    it(`rejects ${name} as signerDid and as signerKeyId`, async () => {
      const e = await setup();
      const honest = await e.make(e.bob);
      for (const field of ['signerDid', 'signerKeyId'] as const) {
        const parsed = payloadSchema.safeParse({ ...honest.payload, [field]: did });
        expect(parsed.success).toBe(false);
        expect(parsed.error?.issues.some(i => i.path[0] === field)).toBe(true);
      }
      expect(statementSchema.safeParse({ ...honest, payload: { ...honest.payload, signerDid: did } }).success).toBe(false);
    });

    it(`comms.consent.verify rejects ${name} as signerDid input`, async () => {
      const e = await setup();
      expect(code(await e.ask('comms.consent.verify', { ...e.query, signerDid: did }))).toBe('VALIDATION_FAILED');
    });
  }
});

// The consent did:key schema is an implementation detail: exporting it would put a second, differently strict
// `didKeySchema` (governance's is prefix-only) on the comms public API. It must stay module-private (W9-DEPS item 5).
describe('consent did:key schema is not part of the comms public API', () => {
  const didKeyNames = (api: object) => Object.keys(api).filter(name => /didkey/i.test(name));

  it('is exported neither by the consent module, the consent namespace nor the comms package entry point', () => {
    expect(didKeyNames(consentModule)).toEqual([]);
    expect(didKeyNames(commsApi.consent)).toEqual([]);
    expect(didKeyNames(commsApi)).toEqual([]);
  });

  it('still exposes the schemas that embed it', () => {
    expect(typeof consentModule.payloadSchema.safeParse).toBe('function');
    expect(typeof consentModule.statementSchema.safeParse).toBe('function');
  });
});

// Deliberate behaviour (kept from T-08): every violated rule is reported, in a fixed order -
// format, then size, then the authoritative decoder (INVALID_DID_KEY). Callers therefore see BOTH the generic reason
// (INVALID_FORMAT / TOO_BIG) and INVALID_DID_KEY for a non-did:key or oversize value; a value with a valid prefix that
// the decoder rejects reports INVALID_DID_KEY alone; wrong-typed input stops at the type error (no decoder run).
describe('comms.consent.verify signerDid VALIDATION_FAILED field issues are pinned', () => {
  type Failure = { ok: boolean; error?: { code: string; fields?: readonly { path: string; code: string }[] } };
  const fieldsFor = async (signerDid: unknown, omit = false) => {
    const e = await setup();
    const { signerDid: _unused, ...rest } = e.query;
    const r = await e.ask('comms.consent.verify', omit ? rest : { ...rest, signerDid }) as unknown as Failure;
    expect(r.ok).toBe(false);
    expect(r.error?.code).toBe('VALIDATION_FAILED');
    return r.error?.fields;
  };

  it('reports INVALID_FORMAT and INVALID_DID_KEY for a value without the did:key: prefix', async () => {
    expect(await fieldsFor('not-a-did')).toEqual([{ path: 'signerDid', code: 'INVALID_FORMAT' }, { path: 'signerDid', code: 'INVALID_DID_KEY' }]);
  });

  it('reports TOO_BIG and INVALID_DID_KEY for an oversize did:key value', async () => {
    expect(await fieldsFor(`did:key:${'z'.repeat(130)}`)).toEqual([{ path: 'signerDid', code: 'TOO_BIG' }, { path: 'signerDid', code: 'INVALID_DID_KEY' }]);
  });

  it('reports all three for a value that has neither the prefix nor the size', async () => {
    expect(await fieldsFor(`x${'z'.repeat(130)}`)).toEqual([
      { path: 'signerDid', code: 'INVALID_FORMAT' }, { path: 'signerDid', code: 'TOO_BIG' }, { path: 'signerDid', code: 'INVALID_DID_KEY' },
    ]);
  });

  it('reports INVALID_DID_KEY alone when only the authoritative decoder rejects the value', async () => {
    expect(await fieldsFor('did:key:zabc')).toEqual([{ path: 'signerDid', code: 'INVALID_DID_KEY' }]);
  });

  it('stops at the type error for wrong-typed or missing input (the decoder never runs)', async () => {
    expect(await fieldsFor(5)).toEqual([{ path: 'signerDid', code: 'INVALID_TYPE' }]);
    expect(await fieldsFor(undefined, true)).toEqual([{ path: 'signerDid', code: 'REQUIRED' }]);
  });

  it('applies the same rules to payload signerDid and signerKeyId', async () => {
    const e = await setup();
    const honest = await e.make(e.bob);
    for (const field of ['signerDid', 'signerKeyId'] as const) {
      const parsed = payloadSchema.safeParse({ ...honest.payload, [field]: 'not-a-did' });
      expect(parsed.success).toBe(false);
      expect(parsed.error?.issues.filter(i => i.path[0] === field).map(i => i.code)).toEqual(['invalid_format', 'custom']);
    }
  });
});
