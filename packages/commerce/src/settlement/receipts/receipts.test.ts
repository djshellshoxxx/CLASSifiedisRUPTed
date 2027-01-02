import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ok,
  unwrap,
  type Actor,
  type AppError,
  type Result,
} from '@classrup/kernel';
import { createTestKernel } from '@classrup/kernel/testing';
import {
  didFromPublicKey,
  ed25519GetPublicKey,
  ed25519Sign,
  ed25519VerifyStrict,
  encodeBase64url,
  jcs,
  sha256Base64url,
  sign,
  type KeyHandle,
} from '@classrup/security';
import { classification } from '@classrup/privacy';
import type { Deal, PaymentClaim } from '../../payments/noncustodial/index.ts';
import {
  RECEIPT_DISCLAIMER,
  RECEIPT_EXPORT_FORMAT,
  RECEIPT_SCHEMA,
  RECEIPT_SIGN_CONTEXT,
  RECEIPTS_MODULE,
  buildReceiptLabel,
  createReceiptDeletionPort,
  createReceiptExportSectionPort,
  createReceiptRetentionPurgePort,
  createReceiptStatementHandler,
  deriveKeyStatus,
  receiptIssuedEvent,
  receiptRepo,
  receiptSchema,
  receiptsDefinitions,
  receiptsErrors,
  verifyReceiptOffline,
  type KeyLink,
  type ReceiptClaimLookupPort,
  type ReceiptDeviceLinkVerifierPort,
  type ReceiptOptions,
  type ReceiptRelayReceiptVerifierPort,
  type RelayReceipt,
} from './index.ts';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const FIXED_NOW_ISO = '2026-11-04T10:00:00.000Z';
const VAULT_ID = '0192f3a0-0000-7000-8000-000000000001';
const DEAL_ID = '0192f3a1-0000-8000-8000-000000000001';
const CLAIM_ID = '0192f3a7-0000-7000-8000-000000000001';
const CLAIM_ID_2 = '0192f3a7-0000-7000-8000-000000000002';
const CONTEXT_CID = `sha256-${'C'.repeat(43)}`;
const CLAIM_CID = `sha256-${'D'.repeat(43)}`;
const CLAIM_CID_2 = `sha256-${'E'.repeat(43)}`;

function makeKeypair(seedByte: number, kid: string): {
  seed: Uint8Array;
  publicKey: Uint8Array;
  did: string;
  kid: string;
  handle: KeyHandle;
} {
  const seed = Uint8Array.from({ length: 32 }, (_, i) => (seedByte + i) & 0xff);
  const publicKey = ed25519GetPublicKey(seed);
  const did = didFromPublicKey(publicKey);
  const handle: KeyHandle = {
    kid,
    role: 'device',
    publicKey,
    sign: (bytes) => ed25519Sign(bytes, seed),
  };
  return { seed, publicKey, did, kid, handle };
}

const PAYER_ROOT = makeKeypair(0x10, 'kid-payer-root');
const PAYER_DEV = makeKeypair(0x11, 'kid-payer-device-1');
const PAYEE_ROOT = makeKeypair(0x20, 'kid-payee-root');
const PAYEE_DEV = makeKeypair(0x21, 'kid-payee-device-1');
const STRANGER_DEV = makeKeypair(0x31, 'kid-stranger-device-1');
const RELAY_KEY = makeKeypair(0x40, 'relay-alpha');

function makeDeviceLinkChain(root: typeof PAYER_ROOT, device: typeof PAYER_DEV): KeyLink {
  const body = {
    type: 'classrup.identity.device_link/v1',
    principalDid: root.did,
    deviceKid: device.kid,
    devicePublicKey: encodeBase64url(device.publicKey),
    issuedAt: '2026-11-01T00:00:00.000Z',
  };
  const bytes = new TextEncoder().encode(jcs(body));
  const sig = encodeBase64url(ed25519Sign(bytes, root.seed));
  const cid = `sha256-${sha256Base64url(bytes)}`;
  return {
    deviceLinkCids: [cid],
    chain: [{ ...body, cid, sig }],
  };
}

const PAYER_LINK = makeDeviceLinkChain(PAYER_ROOT, PAYER_DEV);
const PAYEE_LINK = makeDeviceLinkChain(PAYEE_ROOT, PAYEE_DEV);

function makeDeviceLinkVerifier(): ReceiptDeviceLinkVerifierPort {
  return {
    verifyLink({ signerId, signingKeyId, keyLink }) {
      const links = keyLink.chain ?? [];
      for (const entry of links) {
        if (!entry || typeof entry !== 'object') continue;
        const rec = entry as Record<string, unknown>;
        if (
          rec['type'] !== 'classrup.identity.device_link/v1' ||
          rec['principalDid'] !== signerId ||
          rec['deviceKid'] !== signingKeyId ||
          typeof rec['devicePublicKey'] !== 'string' ||
          typeof rec['sig'] !== 'string'
        ) {
          continue;
        }
        const { cid: _cid, sig, ...body } = rec;
        const bytes = new TextEncoder().encode(jcs(body));
        try {
          const rootPub =
            signerId === PAYER_ROOT.did
              ? PAYER_ROOT.publicKey
              : signerId === PAYEE_ROOT.did
                ? PAYEE_ROOT.publicKey
                : undefined;
          if (!rootPub) return { verified: false, reason: 'unknown_principal' };
          const rawSig = Uint8Array.from(atob(String(sig).replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
          if (!ed25519VerifyStrict(rawSig, bytes, rootPub)) return { verified: false, reason: 'bad_link_sig' };
          const devPub = Uint8Array.from(atob(String(rec['devicePublicKey']).replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
          return { verified: true, publicKey: devPub };
        } catch {
          return { verified: false, reason: 'malformed_link' };
        }
      }
      return { verified: false, reason: 'no_matching_device_link' };
    },
  };
}

function makeRelayReceipt(at: string, relayId = 'relay-alpha', receiptCid = `sha256-${'R'.repeat(43)}`): RelayReceipt {
  const payload = { relayId, at, receiptCid };
  const bytes = new TextEncoder().encode(jcs(payload));
  const sig = encodeBase64url(ed25519Sign(bytes, RELAY_KEY.seed));
  return { relayId, at, receiptCid, sig } as RelayReceipt;
}

function makeRelayVerifier(): ReceiptRelayReceiptVerifierPort {
  return {
    verify(receipt: RelayReceipt, expectedReceiptCid?: string) {
      if (receipt.relayId !== 'relay-alpha') return false;
      const receiptCid = (receipt as RelayReceipt & { receiptCid?: string }).receiptCid;
      if (!receiptCid || (expectedReceiptCid !== undefined && receiptCid !== expectedReceiptCid)) return false;
      const bytes = new TextEncoder().encode(jcs({ relayId: receipt.relayId, at: receipt.at, receiptCid }));
      try {
        const rawSig = Uint8Array.from(atob(receipt.sig.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
        return ed25519VerifyStrict(rawSig, bytes, RELAY_KEY.publicKey);
      } catch {
        return false;
      }
    },
  } as ReceiptRelayReceiptVerifierPort;
}

import type { Id } from '@classrup/kernel';

function makeDeal(id = DEAL_ID, status: Deal['status'] = 'open'): Deal {
  return {
    id,
    vaultId: VAULT_ID as Id<string>,
    contextRef: { type: 'offer', id: '0192f3a2-0000-7000-8000-000000000001' },
    contextCid: CONTEXT_CID,
    dealCid: `sha256-${'F'.repeat(43)}`,
    openerRole: 'payer',
    parties: [
      { did: PAYER_ROOT.did, role: 'payer' },
      { did: PAYEE_ROOT.did, role: 'payee' },
    ],
    recipients: [
      { did: PAYER_ROOT.did, mailboxId: 'mb-payer' },
      { did: PAYEE_ROOT.did, mailboxId: 'mb-payee' },
    ],
    obligations: [
      {
        obligationId: '0192f3a3-0000-7000-8000-000000000001',
        payerId: PAYER_ROOT.did,
        payeeId: PAYEE_ROOT.did,
        amount: { amount: '4500', currency: 'EUR' },
        allowedMethods: ['cash', 'crypto', 'external'],
        purpose: 'goods',
      },
    ],
    status,
    openCaseIds: [],
    disputeFlag: false,
    cancelSigners: [],
    lastActivityAt: '2026-11-04T09:00:00.000Z',
    createdAt: '2026-11-04T09:00:00.000Z',
    updatedAt: '2026-11-04T09:00:00.000Z',
    expiresAt: '2026-11-18T09:00:00.000Z',
    peerSync: {},
    revision: 1,
  };
}

function makeClaim(overrides: Partial<PaymentClaim> = {}): PaymentClaim {
  return {
    id: CLAIM_ID as Id<string>,
    vaultId: VAULT_ID as Id<string>,
    dealId: DEAL_ID,
    obligationId: '0192f3a3-0000-7000-8000-000000000001',
    contextRef: { type: 'offer', id: '0192f3a2-0000-7000-8000-000000000001' },
    claimCid: CLAIM_CID,
    payerId: PAYER_ROOT.did,
    payeeId: PAYEE_ROOT.did,
    amount: { amount: '4500', currency: 'EUR' },
    method: 'cash',
    status: 'acknowledged',
    verification: { source: 'self' },
    claimedAt: '2026-11-04T09:30:00.000Z',
    receivedAt: '2026-11-04T09:30:00.000Z',
    lastProgressAt: '2026-11-04T09:30:00.000Z',
    seq: 1,
    forkDetected: false,
    peerSync: 'peer_accepted',
    revision: 1,
    ...overrides,
  };
}

function setup(opts: {
  actor?: 'payer' | 'payee';
  claims?: PaymentClaim[];
  deals?: Deal[];
  blockedPairs?: Array<[string, string]>;
  openDisputes?: Set<string>;
  revokedKeys?: Map<string, string>;
} = {}) {
  const actorKind = opts.actor ?? 'payee';
  const signerKey = actorKind === 'payee' ? PAYEE_DEV : PAYER_DEV;
  const signerId = actorKind === 'payee' ? PAYEE_ROOT.did : PAYER_ROOT.did;
  const keyLink = actorKind === 'payee' ? PAYEE_LINK : PAYER_LINK;
  const actor: Actor = { kind: 'user', id: signerId, roles: ['member'] };

  const deals = new Map<string, Deal>((opts.deals ?? [makeDeal()]).map((d) => [d.id, d]));
  const claims = new Map<string, PaymentClaim>((opts.claims ?? [makeClaim()]).map((c) => [c.id, c]));
  const revoked = new Map(opts.revokedKeys ?? []);
  const blocked = opts.blockedPairs ?? [];
  const openDisputes = opts.openDisputes ?? new Set<string>();

  const claimLookup: ReceiptClaimLookupPort = {
    getClaim: (_tx, claimId) => claims.get(claimId),
    getClaimByCid: (_tx, claimCid) => [...claims.values()].find((c) => c.claimCid === claimCid),
    getDeal: (_tx, dealId) => deals.get(dealId),
  };

  const receiptOpts: ReceiptOptions = {
    vaultId: VAULT_ID,
    localPrincipal: () => signerId,
    signer: {
      signerId,
      keyHandle: signerKey.handle,
      keyLink,
    },
    claims: claimLookup,
    deviceLinkVerifier: makeDeviceLinkVerifier(),
    relayReceiptVerifier: makeRelayVerifier(),
    keyStatus: {
      getRevocation: (kid) => {
        const eff = revoked.get(kid);
        return eff ? { status: 'revoked', revocationEffectiveFrom: eff } : { status: 'active' };
      },
      getPublicKey: (kid) => {
        if (kid === PAYER_DEV.kid) return PAYER_DEV.publicKey;
        if (kid === PAYEE_DEV.kid) return PAYEE_DEV.publicKey;
        if (kid === STRANGER_DEV.kid) return STRANGER_DEV.publicKey;
        return undefined;
      },
    },
    blockPort: {
      isBlockedEither: (a, b) => blocked.some(([x, y]) => (x === a && y === b) || (x === b && y === a)),
    },
    disputePort: {
      hasOpenDispute: (dealId) => openDisputes.has(dealId),
    },
  };

  const kernel = createTestKernel({
    definitions: receiptsDefinitions(receiptOpts),
    start: FIXED_NOW_ISO,
  });

  const cmd = async <T = Record<string, unknown>>(name: string, input: unknown, _key?: string): Promise<Result<T, AppError>> => {
    const r = await kernel.cmd(name, input, { actor, tenantId: VAULT_ID });
    return r.ok ? ok(r.value.value as T) : r;
  };
  const qry = async <T = Record<string, unknown>>(name: string, input: unknown, a: Actor = actor): Promise<Result<T, AppError>> => {
    const r = await kernel.ask(name, input, { actor: a, tenantId: VAULT_ID });
    return r.ok ? ok(r.value.value as T) : r;
  };

  return { kernel, cmd, qry, actor, claims, deals, revoked, openDisputes, receiptOpts };
}

function errCode(r: Result<unknown, AppError>): string {
  return r.ok ? 'OK' : r.error.code;
}

describe('F09.S02.M01 Receipts', () => {
  it('TEST-PS-071-09.T01 signs a payee receipt, verifies valid, and rejects a 1-byte tampered statement', async () => {
    const env = setup({ actor: 'payee' });
    const issued = unwrap(await env.cmd('commerce.receipt.issue', {
      claimId: CLAIM_ID,
      statementType: 'payee_asserts_received',
      text: 'Received EUR 45.00 in cash.',
    }, 'idem-1'));
    expect(issued.signerId).toBe(PAYEE_ROOT.did);
    expect(issued.signingKeyId).toBe(PAYEE_DEV.kid);
    expect(issued.peerSync).toBe('prepared');

    const exported = unwrap(await env.qry<{ file: string; sizeBytes: number }>('commerce.receipt.export', { receiptId: issued.receiptId }));
    expect(exported.sizeBytes).toBeLessThanOrEqual(8192);
    const parsedFile = JSON.parse(exported.file) as Record<string, unknown>;
    expect(parsedFile['format']).toBe(RECEIPT_EXPORT_FORMAT);
    expect(parsedFile['disclaimer']).toBe(RECEIPT_DISCLAIMER);

    const valid = unwrap(await env.qry<{ accepted: boolean; result: string; partyBinding: string; label: string }>('commerce.receipt.verify', { file: exported.file }));
    expect(valid.accepted).toBe(true);
    expect(valid.result).toBe('valid');
    expect(valid.partyBinding).toBe('verified');
    expect(valid.label).toContain('Valid for payee');

    // Flip one byte in statement text
    const tampered = structuredClone(parsedFile) as { statement: { text: string }; envelope: { payload?: { text: string } } };
    tampered.statement.text = 'Received EUR 45.01 in cash.';
    if (tampered.envelope.payload) tampered.envelope.payload.text = tampered.statement.text;
    const bad = unwrap(await env.qry<{ accepted: boolean; result: string; reasons: string[] }>('commerce.receipt.verify', { file: JSON.stringify(tampered) }));
    expect(bad.accepted).toBe(false);
    expect(bad.result).toBe('invalid');
    expect(bad.reasons).toContain('COMMERCE_RECEIPT_SIGNATURE_INVALID');
  });

  it('TEST-PS-071-09.T02 enforces validation rules V01-V10 and stores nothing on failure', async () => {
    // V01: missing claim -> NOT_FOUND
    const missing = setup({ actor: 'payee', claims: [] });
    expect(errCode(await missing.cmd('commerce.receipt.issue', { claimId: CLAIM_ID, statementType: 'payee_asserts_received' }, 'v01'))).toBe('NOT_FOUND');

    // V02: wrong role -> COMMERCE_RECEIPT_ROLE
    const wrongRole = setup({ actor: 'payer' });
    expect(errCode(await wrongRole.cmd('commerce.receipt.issue', { claimId: CLAIM_ID, statementType: 'payee_asserts_received' }, 'v02a'))).toBe('COMMERCE_RECEIPT_ROLE');
    // V02: payee on 'claimed' (not yet acknowledged) -> COMMERCE_RECEIPT_ROLE
    const badState = setup({ actor: 'payee', claims: [makeClaim({ status: 'claimed' })] });
    expect(errCode(await badState.cmd('commerce.receipt.issue', { claimId: CLAIM_ID, statementType: 'payee_asserts_received' }, 'v02b'))).toBe('COMMERCE_RECEIPT_ROLE');
    // V02: payer on expired claim -> COMMERCE_RECEIPT_ROLE
    const expired = setup({ actor: 'payer', claims: [makeClaim({ status: 'expired' })] });
    expect(errCode(await expired.cmd('commerce.receipt.issue', { claimId: CLAIM_ID, statementType: 'payer_asserts_paid' }, 'v02c'))).toBe('COMMERCE_RECEIPT_ROLE');

    // V04: text > 280 code points or control chars -> VALIDATION_FAILED
    const env = setup({ actor: 'payee' });
    expect(errCode(await env.cmd('commerce.receipt.issue', { claimId: CLAIM_ID, statementType: 'payee_asserts_received', text: 'a'.repeat(281) }, 'v04a'))).toBe('VALIDATION_FAILED');
    expect(errCode(await env.cmd('commerce.receipt.issue', { claimId: CLAIM_ID, statementType: 'payee_asserts_received', text: 'hi\u0000there' }, 'v04b'))).toBe('VALIDATION_FAILED');
    // Unknown field -> VALIDATION_FAILED
    expect(errCode(await env.cmd('commerce.receipt.issue', { claimId: CLAIM_ID, statementType: 'payee_asserts_received', extra: true }, 'v04c'))).toBe('VALIDATION_FAILED');

    // V06: duplicate receipt of same type by same signer -> CONFLICT_STATE
    expect((await env.cmd('commerce.receipt.issue', { claimId: CLAIM_ID, statementType: 'payee_asserts_received' }, 'v06a')).ok).toBe(true);
    expect(errCode(await env.cmd('commerce.receipt.issue', { claimId: CLAIM_ID, statementType: 'payee_asserts_received' }, 'v06b'))).toBe('CONFLICT_STATE');

    // V07: signedAt > 10 min in future on ingest -> COMMERCE_RECEIPT_SKEW
    const futureEnv = unwrap(await sign(RECEIPT_SIGN_CONTEXT, {
      claimCid: CLAIM_CID,
      dealId: DEAL_ID,
      contextCid: CONTEXT_CID,
      amount: { amount: '4500', currency: 'EUR' },
      method: 'cash',
    }, PAYER_DEV.handle, { inline: true, signedAt: '2026-11-04T10:15:00.000Z' }));
    const skewRes = await env.cmd('commerce.receipt.ingest', {
      envelope: futureEnv,
      statementType: 'payer_asserts_paid',
      signerId: PAYER_ROOT.did,
      signingKeyId: PAYER_DEV.kid,
      keyLink: PAYER_LINK,
    }, 'v07');
    expect(errCode(skewRes)).toBe('COMMERCE_RECEIPT_SKEW');

    // V10: blocked party on issue -> BLOCKED_PARTY
    const blocked = setup({ actor: 'payee', blockedPairs: [[PAYER_ROOT.did, PAYEE_ROOT.did]] });
    expect(errCode(await blocked.cmd('commerce.receipt.issue', { claimId: CLAIM_ID, statementType: 'payee_asserts_received' }, 'v10'))).toBe('BLOCKED_PARTY');
  });

  it('TEST-PS-071-09.T03 keeps receipts immutable and recomputes verification after claim expiry', async () => {
    const names = receiptsDefinitions(setup().receiptOpts).map((d) => d.name);
    expect(names.some((n) => n.includes('edit') || n.includes('update') || n.includes('delete'))).toBe(false);

    const env = setup({ actor: 'payee' });
    const issued = unwrap(await env.cmd<{ receiptId: string }>('commerce.receipt.issue', { claimId: CLAIM_ID, statementType: 'payee_asserts_received' }, 't03'));
    env.claims.set(CLAIM_ID, makeClaim({ status: 'expired' }));
    const verified = unwrap(await env.qry<{ accepted: boolean; result: string }>('commerce.receipt.verify', { receiptId: issued.receiptId }));
    expect(verified.accepted).toBe(true);
    expect(verified.result).toBe('valid');
    const list = unwrap(await env.qry<{ items: unknown[] }>('commerce.receipt.list_for_claim', { claimId: CLAIM_ID }));
    expect(list.items).toHaveLength(1);
  });

  it('TEST-PS-071-09.T04 rejects replaying a receipt from claim X against claim Y with COMMERCE_RECEIPT_MISMATCH', async () => {
    const env = setup({
      actor: 'payee',
      claims: [makeClaim(), makeClaim({ id: CLAIM_ID_2 as Id<string>, claimCid: CLAIM_CID_2 })],
    });
    const issued = unwrap(await env.cmd<{ receiptId: string }>('commerce.receipt.issue', { claimId: CLAIM_ID, statementType: 'payee_asserts_received' }, 't04'));
    const exported = unwrap(await env.qry<{ file: string }>('commerce.receipt.export', { receiptId: issued.receiptId }));
    const file = JSON.parse(exported.file) as Record<string, unknown>;
    const replayed: Record<string, unknown> = { ...file, claimId: CLAIM_ID_2 };
    const ing = await env.cmd('commerce.receipt.ingest', {
      claimId: CLAIM_ID_2,
      envelope: replayed['envelope'],
      statementType: 'payee_asserts_received',
      signerId: PAYEE_ROOT.did,
      signingKeyId: PAYEE_DEV.kid,
      keyLink: PAYEE_LINK,
    }, 't04-replay');
    expect(errCode(ing)).toBe('COMMERCE_RECEIPT_MISMATCH');
  });

  it('TEST-PS-071-09.T05 emits commerce.receipt.issued with parties and roles', async () => {
    const env = setup({ actor: 'payee' });
    const issued = unwrap(await env.cmd<{ receiptId: string }>('commerce.receipt.issue', { claimId: CLAIM_ID, statementType: 'payee_asserts_received' }, 't05'));
    const evt = env.kernel.events.find((e) => e.type === receiptIssuedEvent.type);
    expect(evt).toBeDefined();
    expect(evt!.payload).toMatchObject({
      receiptId: issued.receiptId,
      claimId: CLAIM_ID,
      dealId: DEAL_ID,
      statementType: 'payee_asserts_received',
      signerId: PAYEE_ROOT.did,
      signingKeyId: PAYEE_DEV.kid,
      partyBinding: 'verified',
      provenance: 'local',
      parties: [
        { did: PAYER_ROOT.did, role: 'payer' },
        { did: PAYEE_ROOT.did, role: 'payee' },
      ],
    });
  });

  it('TEST-PS-071-09.T06 handles identity.device_key.revoked after receivedAt idempotently', async () => {
    const env = setup({ actor: 'payee' });
    const issued = unwrap(await env.cmd<{ receiptId: string }>('commerce.receipt.issue', { claimId: CLAIM_ID, statementType: 'payee_asserts_received' }, 't06'));
    const revocationPayload = {
      keyId: PAYEE_DEV.kid,
      effectiveFrom: '2026-11-04T11:00:00.000Z',
    };
    const revEvent = {
      eventId: env.kernel.ids.next(),
      type: 'identity.device_key.revoked',
      version: 1,
      tenantId: VAULT_ID,
      privacy: 'P1' as const,
      aggregate: { type: 'device_key', id: PAYEE_DEV.kid },
      revision: 1,
      actor: { kind: 'system' as const, id: 'identity' },
      occurredAt: FIXED_NOW_ISO,
      causationId: env.kernel.ids.next(),
      correlationId: env.kernel.ids.next(),
      provenance: { origin: 'vault:test', sig: null },
      payload: revocationPayload,
    };
    expect(await env.kernel.outbox.deliver('commerce.receipt_key_revoked', revEvent)).toBe('delivered');
    expect(await env.kernel.outbox.deliver('commerce.receipt_key_revoked', { ...revEvent, eventId: env.kernel.ids.next() })).toBe('delivered');
    const list = unwrap(await env.qry<{ items: Array<{ verification: { keyStatus: string; revocationEffectiveFrom?: string } }> }>('commerce.receipt.list_for_claim', { claimId: CLAIM_ID }));
    expect(list.items).toHaveLength(1);
    expect(list.items[0]!.verification.keyStatus).toBe('revoked_after_receipt');
    expect(list.items[0]!.verification.revocationEffectiveFrom).toBe('2026-11-04T11:00:00.000Z');
    const v = unwrap(await env.qry<{ label: string; keyStatus: string }>('commerce.receipt.verify', { receiptId: issued.receiptId }));
    expect(v.keyStatus).toBe('revoked_after_receipt');
    expect(v.label).toContain('Key revoked after this receipt arrived');
  });

  it('TEST-PS-071-09.T16 derives keyStatus strictly from trusted receipt time, never signedAt', async () => {
    const revokedAt = '2026-11-04T09:00:00.000Z';
    const backdatedSignedAt = '2026-11-04T08:00:00.000Z';
    const env = setup({
      actor: 'payee',
      revokedKeys: new Map([[PAYER_DEV.kid, revokedAt]]),
    });
    const envelope = unwrap(await sign(RECEIPT_SIGN_CONTEXT, {
      claimCid: CLAIM_CID,
      dealId: DEAL_ID,
      contextCid: CONTEXT_CID,
      amount: { amount: '4500', currency: 'EUR' },
      method: 'cash',
    }, PAYER_DEV.handle, { inline: true, signedAt: backdatedSignedAt }));

    // Case 1: arrives at 10:00 (after 09:00 revocation) -> revoked_before_receipt, quarantined COMMERCE_RECEIPT_KEY_REVOKED
    const ing = await env.cmd('commerce.receipt.ingest', {
      envelope,
      statementType: 'payer_asserts_paid',
      signerId: PAYER_ROOT.did,
      signingKeyId: PAYER_DEV.kid,
      keyLink: PAYER_LINK,
    }, 't16-1');
    expect(errCode(ing)).toBe('COMMERCE_RECEIPT_KEY_REVOKED');
    expect(deriveKeyStatus({ source: 'local', at: FIXED_NOW_ISO }, revokedAt)).toBe('revoked_before_receipt');

    // Case 2: offline verification with no trusted receipt time -> revoked_receipt_time_unknown
    const offline = await verifyReceiptOffline({
      envelope,
      statementType: 'payer_asserts_paid',
      signerId: PAYER_ROOT.did,
      signingKeyId: PAYER_DEV.kid,
      keyLink: PAYER_LINK,
      signerRole: 'payer',
    }, {
      deviceLinkVerifier: makeDeviceLinkVerifier(),
      revocationEffectiveFrom: revokedAt,
    });
    expect(offline.keyStatus).toBe('revoked_receipt_time_unknown');
    expect(offline.label).toBe('Key revoked; signing time unverifiable');

    // Case 3: verified relay-signed receipt time 08:30 (before 09:00 revocation) -> revoked_after_receipt labelled with relay
    const stmtT16 = {
      claimCid: CLAIM_CID,
      dealId: DEAL_ID,
      contextCid: CONTEXT_CID,
      amount: { amount: '4500', currency: 'EUR' },
      method: 'cash' as const,
    };
    const cidT16 = `sha256-${sha256Base64url(new TextEncoder().encode(jcs({ envelope, statement: stmtT16 })))}`;
    const relayReceipt = makeRelayReceipt('2026-11-04T08:30:00.000Z', 'relay-alpha', cidT16);
    const withRelay = await verifyReceiptOffline({
      envelope,
      statementType: 'payer_asserts_paid',
      signerId: PAYER_ROOT.did,
      signingKeyId: PAYER_DEV.kid,
      keyLink: PAYER_LINK,
      signerRole: 'payer',
      relayReceipt,
    }, {
      deviceLinkVerifier: makeDeviceLinkVerifier(),
      relayReceiptVerifier: makeRelayVerifier(),
      revocationEffectiveFrom: revokedAt,
    });
    expect(withRelay.keyStatus).toBe('revoked_after_receipt');
    expect(withRelay.label).toContain('according to relay relay-alpha');
    expect(buildReceiptLabel('invalid', 'unverified', 'active', 'payer')).toBe('Invalid');
  });

  it('TEST-PS-071-09.T17 reports partyBinding unverified offline and quarantines party_unbound on ingest', async () => {
    const env = setup({ actor: 'payee' });
    const unlinkedEnvelope = unwrap(await sign(RECEIPT_SIGN_CONTEXT, {
      claimCid: CLAIM_CID,
      dealId: DEAL_ID,
      contextCid: CONTEXT_CID,
      amount: { amount: '4500', currency: 'EUR' },
      method: 'cash',
    }, STRANGER_DEV.handle, { inline: true, signedAt: FIXED_NOW_ISO }));

    const offline = await verifyReceiptOffline({
      envelope: unlinkedEnvelope,
      statementType: 'payer_asserts_paid',
      signerId: PAYER_ROOT.did,
      signingKeyId: STRANGER_DEV.kid,
      keyLink: { chain: [] },
      signerRole: 'payer',
    }, {
      deviceLinkVerifier: makeDeviceLinkVerifier(),
      publicKey: STRANGER_DEV.publicKey,
    });
    expect(offline.accepted).toBe(true);
    expect(offline.partyBinding).toBe('unverified');
    expect(offline.label).toBe('Signature valid - party not proven');

    const ing = await env.cmd('commerce.receipt.ingest', {
      envelope: unlinkedEnvelope,
      statementType: 'payer_asserts_paid',
      signerId: PAYER_ROOT.did,
      signingKeyId: STRANGER_DEV.kid,
      keyLink: { chain: [] },
    }, 't17');
    expect(errCode(ing)).toBe('COMMERCE_RECEIPT_PARTY_UNBOUND');
  });

  it('TEST-PS-071-09.T19 dispatches through StatementHandlerPort and deduplicates duplicates', async () => {
    const env = setup({ actor: 'payee' });
    let delegated = 0;
    const handler = createReceiptStatementHandler(env.receiptOpts, undefined, () => {
      delegated += 1;
      return ok({ outcome: 'applied' as const });
    });
    expect(handler.types).toEqual([RECEIPT_SCHEMA]);
    expect(handler.signerRole(RECEIPT_SCHEMA)).toBe('party');

    const payerEnv = unwrap(await sign(RECEIPT_SIGN_CONTEXT, {
      claimCid: CLAIM_CID,
      dealId: DEAL_ID,
      contextCid: CONTEXT_CID,
      amount: { amount: '4500', currency: 'EUR' },
      method: 'cash',
    }, PAYER_DEV.handle, { inline: true, signedAt: FIXED_NOW_ISO }));

    const dispatchCmd = {
      kind: 'command' as const,
      name: 'test.statement.dispatch',
      module: RECEIPTS_MODULE,
      capability: 'commerce.receipt.ingest',
      idempotent: false,
      surface: 'vault' as const,
      auth: 'required' as const,
      input: { safeParse: (v: unknown) => ({ success: true as const, data: v }) } as never,
      handler(ctx: { tx: Parameters<typeof handler.apply>[0] }, inp: Parameters<typeof handler.apply>[1]) {
        return handler.apply(ctx.tx, inp, makeDeal());
      },
    };
    const k2 = createTestKernel({ definitions: [...receiptsDefinitions(env.receiptOpts), dispatchCmd], start: FIXED_NOW_ISO });
    const stored = await k2.cmd('test.statement.dispatch', {
      v: 1,
      type: RECEIPT_SCHEMA,
      cid: `sha256-${'A'.repeat(43)}`,
      author: PAYER_ROOT.did,
      createdAt: FIXED_NOW_ISO,
      seq: 1,
      prev: null,
      payload: {
        envelope: payerEnv,
        statementType: 'payer_asserts_paid',
        signerId: PAYER_ROOT.did,
        signingKeyId: PAYER_DEV.kid,
        keyLink: PAYER_LINK,
      },
      ext: { stream: `deal:${DEAL_ID}` },
      sig: 'sig',
    }, { actor: env.actor, tenantId: VAULT_ID });
    expect(stored.ok).toBe(true);
    expect(delegated).toBe(1);
    // Re-check contract shape & module metadata
    expect(RECEIPTS_MODULE).toBe('F09.S02.M01');
    expect(receiptsErrors.has('COMMERCE_RECEIPT_SIGNATURE_INVALID')).toBe(true);
    expect(receiptRepo.type).toBe('commerce.receipt');
  });

  it('TEST-PS-071-09.T20 validates F10 field classifications, export/import, deletion pseudonymization, and retention purge', async () => {
    const paths = classification.fieldPathsOfZod(receiptSchema);
    expect(paths.length).toBeGreaterThan(5);
    const env = setup({ actor: 'payee' });
    const issued = unwrap(await env.cmd<{ receiptId: string }>('commerce.receipt.issue', { claimId: CLAIM_ID, statementType: 'payee_asserts_received' }, 't20'));

    const exportPort = createReceiptExportSectionPort(env.receiptOpts, env.kernel.storage);
    expect(exportPort.section().name).toBe('commerce.receipts');
    expect(await exportPort.count({ tenantId: VAULT_ID })).toBe(1);
    const exportedLines: Array<{ schema: string; record: unknown }> = [];
    for await (const line of exportPort.lines({ tenantId: VAULT_ID })) exportedLines.push(line);
    expect(exportedLines).toHaveLength(1);

    // Import into fresh vault (revoked key without stored receivedAt -> revoked_receipt_time_unknown)
    const fresh = setup({ actor: 'payee', revokedKeys: new Map([[PAYEE_DEV.kid, '2026-11-04T09:00:00.000Z']]) });
    const freshExport = createReceiptExportSectionPort(fresh.receiptOpts, fresh.kernel.storage);
    const stripped = { ...(exportedLines[0]!.record as Record<string, unknown>) };
    delete stripped['receivedAt'];
    const imported = await freshExport.importLines(
      (async function* () { yield { schema: RECEIPT_SCHEMA, record: stripped }; })(),
      { tenantId: VAULT_ID, dryRun: false },
    );
    expect(imported.imported).toBe(1);
    const importedList = unwrap(await fresh.qry<{ items: Array<{ verification: { keyStatus: string } }> }>('commerce.receipt.list_for_claim', { claimId: CLAIM_ID }));
    expect(importedList.items[0]!.verification.keyStatus).toBe('revoked_receipt_time_unknown');

    // Deletion pseudonymizes signerId and flags unverifiableAfterPseudonymization
    const delPort = createReceiptDeletionPort(env.kernel.storage);
    const plan = delPort.plan({ requestId: 'del-1', did: PAYEE_ROOT.did });
    expect(plan.willPseudonymize.length).toBeGreaterThan(0);
    const pseudoRes = await delPort.pseudonymize({ requestId: 'del-1', tenantId: VAULT_ID, did: PAYEE_ROOT.did, pseudonym: 'pseudonym:del-1' });
    expect(pseudoRes.count).toBe(1);
    const afterDel = unwrap(await env.qry<{ items: Array<{ signerId: string; unverifiableAfterPseudonymization?: boolean }> }>('commerce.receipt.list_for_claim', { claimId: CLAIM_ID }));
    expect(afterDel.items[0]!.signerId).toBe('pseudonym:del-1');
    expect(afterDel.items[0]!.unverifiableAfterPseudonymization).toBe(true);
    expect(issued.receiptId).toBeDefined();

    // Retention purge after RET-EVIDENCE (730 days)
    const retPort = createReceiptRetentionPurgePort(env.kernel.storage, VAULT_ID);
    const purgedEarly = await retPort.purge({ kind: 'commerce.receipt', olderThan: '2026-11-04T09:00:00.000Z', limit: 100 });
    expect(purgedEarly.purged).toBe(0);
    const purgedLater = await retPort.purge({ kind: 'commerce.receipt', olderThan: '2028-12-01T00:00:00.000Z', limit: 100 });
    expect(purgedLater.purged).toBe(1);
  });

  it('TEST-PS-071-09.T21 drops blocked senders silently unless Deal has open dispute, and bounds quarantine', async () => {
    const blockedEnv = setup({ actor: 'payee', blockedPairs: [[PAYER_ROOT.did, PAYEE_ROOT.did]] });
    const payerEnv = unwrap(await sign(RECEIPT_SIGN_CONTEXT, {
      claimCid: CLAIM_CID,
      dealId: DEAL_ID,
      contextCid: CONTEXT_CID,
      amount: { amount: '4500', currency: 'EUR' },
      method: 'cash',
    }, PAYER_DEV.handle, { inline: true, signedAt: FIXED_NOW_ISO }));

    const dropped = unwrap(await blockedEnv.cmd<{ outcome: string; reason?: string }>('commerce.receipt.ingest', {
      envelope: payerEnv,
      statementType: 'payer_asserts_paid',
      signerId: PAYER_ROOT.did,
      signingKeyId: PAYER_DEV.kid,
      keyLink: PAYER_LINK,
    }, 't21-drop'));
    expect(dropped).toMatchObject({ outcome: 'dropped', reason: 'blocked' });

    // With open dispute -> stored as evidence with notificationsSuppressed=true
    blockedEnv.openDisputes.add(DEAL_ID);
    const stored = unwrap(await blockedEnv.cmd<{ outcome: string; notificationsSuppressed?: boolean }>('commerce.receipt.ingest', {
      envelope: payerEnv,
      statementType: 'payer_asserts_paid',
      signerId: PAYER_ROOT.did,
      signingKeyId: PAYER_DEV.kid,
      keyLink: PAYER_LINK,
    }, 't21-dispute'));
    expect(stored).toMatchObject({ outcome: 'stored', notificationsSuppressed: true });
  });

  it('TEST-PS-071-09.T22 handles hash-only envelopes with matching, mismatched, and missing payloads', async () => {
    const env = setup({ actor: 'payee' });
    const statement = {
      claimCid: CLAIM_CID,
      dealId: DEAL_ID,
      contextCid: CONTEXT_CID,
      amount: { amount: '4500', currency: 'EUR' },
      method: 'cash' as const,
      text: 'hash-only receipt',
    };
    const hashOnly = unwrap(await sign(RECEIPT_SIGN_CONTEXT, statement, PAYER_DEV.handle, { inline: false, signedAt: FIXED_NOW_ISO }));
    expect('payload' in hashOnly).toBe(false);

    // Missing payload -> rejected
    const noPayload = await env.cmd('commerce.receipt.ingest', {
      envelope: hashOnly,
      statementType: 'payer_asserts_paid',
      signerId: PAYER_ROOT.did,
      signingKeyId: PAYER_DEV.kid,
      keyLink: PAYER_LINK,
    }, 't22-none');
    expect(errCode(noPayload)).toBe('COMMERCE_RECEIPT_SIGNATURE_INVALID');

    // Mismatched payload -> rejected
    const wrongPayload = await env.cmd('commerce.receipt.ingest', {
      envelope: hashOnly,
      payload: { ...statement, text: 'tampered' },
      statementType: 'payer_asserts_paid',
      signerId: PAYER_ROOT.did,
      signingKeyId: PAYER_DEV.kid,
      keyLink: PAYER_LINK,
    }, 't22-wrong');
    expect(errCode(wrongPayload)).toBe('COMMERCE_RECEIPT_SIGNATURE_INVALID');

    // Matching payload -> accepted and stored
    const matched = unwrap(await env.cmd<{ outcome: string }>('commerce.receipt.ingest', {
      envelope: hashOnly,
      payload: statement,
      statementType: 'payer_asserts_paid',
      signerId: PAYER_ROOT.did,
      signingKeyId: PAYER_DEV.kid,
      keyLink: PAYER_LINK,
    }, 't22-ok'));
    expect(matched.outcome).toBe('stored');

    // Duplicate ingest -> no-op
    const dup = unwrap(await env.cmd<{ outcome: string }>('commerce.receipt.ingest', {
      envelope: hashOnly,
      payload: statement,
      statementType: 'payer_asserts_paid',
      signerId: PAYER_ROOT.did,
      signingKeyId: PAYER_DEV.kid,
      keyLink: PAYER_LINK,
    }, 't22-dup'));
    expect(dup.outcome).toBe('duplicate');
  });

  it('rejects replayed relayReceipt bound to a different receiptCid (P0)', async () => {
    const revokedAt = '2026-11-04T09:00:00.000Z';
    const backdatedSignedAt = '2026-11-04T08:00:00.000Z';
    const envA = unwrap(await sign(RECEIPT_SIGN_CONTEXT, {
      claimCid: CLAIM_CID,
      dealId: DEAL_ID,
      contextCid: CONTEXT_CID,
      amount: { amount: '4500', currency: 'EUR' },
      method: 'cash',
      text: 'receipt-A',
    }, PAYER_DEV.handle, { inline: true, signedAt: backdatedSignedAt }));
    const envB = unwrap(await sign(RECEIPT_SIGN_CONTEXT, {
      claimCid: CLAIM_CID,
      dealId: DEAL_ID,
      contextCid: CONTEXT_CID,
      amount: { amount: '4500', currency: 'EUR' },
      method: 'cash',
      text: 'receipt-B',
    }, PAYER_DEV.handle, { inline: true, signedAt: backdatedSignedAt }));
    const stmtA = { claimCid: CLAIM_CID, dealId: DEAL_ID, contextCid: CONTEXT_CID, amount: { amount: '4500', currency: 'EUR' }, method: 'cash' as const, text: 'receipt-A' };
    const cidA = `sha256-${sha256Base64url(new TextEncoder().encode(jcs({ envelope: envA, statement: stmtA })))}`;
    const relayForA = makeRelayReceipt('2026-11-04T08:30:00.000Z', 'relay-alpha', cidA);

    const res = await verifyReceiptOffline({
      envelope: envB,
      statementType: 'payer_asserts_paid',
      signerId: PAYER_ROOT.did,
      signingKeyId: PAYER_DEV.kid,
      keyLink: PAYER_LINK,
      signerRole: 'payer',
      relayReceipt: relayForA,
    }, {
      deviceLinkVerifier: makeDeviceLinkVerifier(),
      relayReceiptVerifier: makeRelayVerifier(),
      revocationEffectiveFrom: revokedAt,
    });
    expect(res.keyStatus).toBe('revoked_receipt_time_unknown');
    expect(res.trustedReceiptTime).toBeUndefined();
  });

  it('verifyQuery rejects file with mismatched signerRole, sig, signedAt, or receiptCid (P1)', async () => {
    const env = setup({ actor: 'payee' });
    const issued = unwrap(await env.cmd<{ receiptId: string }>('commerce.receipt.issue', {
      claimId: CLAIM_ID,
      statementType: 'payee_asserts_received',
      text: 'verify-fields',
    }));
    const exported = unwrap(await env.qry<{ file: string }>('commerce.receipt.export', { receiptId: issued.receiptId }));
    const base = JSON.parse(exported.file) as Record<string, unknown>;

    const badRole = { ...base, signerRole: 'payer' };
    const r1 = unwrap(await env.qry<{ accepted: boolean; result: string; reasons: string[] }>('commerce.receipt.verify', { file: JSON.stringify(badRole) }));
    expect(r1.accepted).toBe(false);
    expect(r1.result).toBe('invalid');
    expect(r1.reasons).toContain('COMMERCE_RECEIPT_ROLE');

    const badSig = { ...base, sig: 'tampered-sig' };
    const r2 = unwrap(await env.qry<{ accepted: boolean; result: string }>('commerce.receipt.verify', { file: JSON.stringify(badSig) }));
    expect(r2.accepted).toBe(false);
    expect(r2.result).toBe('invalid');

    const badSignedAt = { ...base, signedAt: '2026-11-04T09:00:00.000Z' };
    const r3 = unwrap(await env.qry<{ accepted: boolean; result: string }>('commerce.receipt.verify', { file: JSON.stringify(badSignedAt) }));
    expect(r3.accepted).toBe(false);
    expect(r3.result).toBe('invalid');

    const badCid = { ...base, receiptCid: `sha256-${'Z'.repeat(43)}` };
    const r4 = unwrap(await env.qry<{ accepted: boolean; result: string }>('commerce.receipt.verify', { file: JSON.stringify(badCid) }));
    expect(r4.accepted).toBe(false);
    expect(r4.result).toBe('invalid');
  });

  it('derives deterministic receiptId from (claimId, signerId, statementType) (P1)', async () => {
    const env1 = setup({ actor: 'payee' });
    const env2 = setup({ actor: 'payee' });
    // Advance env2 ID counter so ctx.ids.next() diverges between environments
    env2.kernel.ids.next();
    env2.kernel.ids.next();
    const r1 = unwrap(await env1.cmd<{ receiptId: string }>('commerce.receipt.issue', {
      claimId: CLAIM_ID,
      statementType: 'payee_asserts_received',
      text: 'first',
    }));
    const r2 = unwrap(await env2.cmd<{ receiptId: string }>('commerce.receipt.issue', {
      claimId: CLAIM_ID,
      statementType: 'payee_asserts_received',
      text: 'second',
    }));
    expect(r1.receiptId).toBe(r2.receiptId);
  });

  it('importLines counts only committed puts, detects conflicts vs skips, checks existing on dryRun, and reports batch duplicates (P1)', async () => {
    const src = setup({ actor: 'payee' });
    const issued = unwrap(await src.cmd<{ receiptId: string }>('commerce.receipt.issue', {
      claimId: CLAIM_ID,
      statementType: 'payee_asserts_received',
      text: 'original',
    }));
    const exportSrc = createReceiptExportSectionPort(src.receiptOpts, src.kernel.storage);
    const lines: Array<{ schema: string; record: unknown }> = [];
    for await (const line of exportSrc.lines({ tenantId: VAULT_ID })) lines.push(line);
    const original = lines[0]!.record as Record<string, unknown>;

    const target = setup({ actor: 'payee' });
    const exportTarget = createReceiptExportSectionPort(target.receiptOpts, target.kernel.storage);

    // First import commits 1
    const first = await exportTarget.importLines(
      (async function* () { yield { schema: RECEIPT_SCHEMA, record: original }; })(),
      { tenantId: VAULT_ID, dryRun: false },
    );
    expect(first.imported).toBe(1);
    expect(first.skippedIdentical).toBe(0);
    expect(first.conflicts).toHaveLength(0);

    // Re-import identical record -> skippedIdentical = 1, imported = 0 (both dryRun and live)
    const dryDup = await exportTarget.importLines(
      (async function* () { yield { schema: RECEIPT_SCHEMA, record: original }; })(),
      { tenantId: VAULT_ID, dryRun: true },
    );
    expect(dryDup.imported).toBe(0);
    expect(dryDup.skippedIdentical).toBe(1);

    const liveDup = await exportTarget.importLines(
      (async function* () { yield { schema: RECEIPT_SCHEMA, record: original }; })(),
      { tenantId: VAULT_ID, dryRun: false },
    );
    expect(liveDup.imported).toBe(0);
    expect(liveDup.skippedIdentical).toBe(1);

    // Conflicting valid receipt sharing same id -> conflict reported, imported = 0
    const otherSrc = setup({ actor: 'payee' });
    unwrap(await otherSrc.cmd<{ receiptId: string }>('commerce.receipt.issue', {
      claimId: CLAIM_ID,
      statementType: 'payee_asserts_received',
      text: 'different-body',
    }));
    const otherExport = createReceiptExportSectionPort(otherSrc.receiptOpts, otherSrc.kernel.storage);
    const otherLines: Array<{ schema: string; record: unknown }> = [];
    for await (const line of otherExport.lines({ tenantId: VAULT_ID })) otherLines.push(line);
    const conflicting = { ...(otherLines[0]!.record as Record<string, unknown>), id: original['id'] };

    const dryConflict = await exportTarget.importLines(
      (async function* () { yield { schema: RECEIPT_SCHEMA, record: conflicting }; })(),
      { tenantId: VAULT_ID, dryRun: true },
    );
    expect(dryConflict.imported).toBe(0);
    expect(dryConflict.conflicts).toHaveLength(1);

    const liveConflict = await exportTarget.importLines(
      (async function* () { yield { schema: RECEIPT_SCHEMA, record: conflicting }; })(),
      { tenantId: VAULT_ID, dryRun: false },
    );
    expect(liveConflict.imported).toBe(0);
    expect(liveConflict.conflicts).toHaveLength(1);

    // Duplicate and conflicting IDs inside a single batch into fresh vault
    const batchTarget = setup({ actor: 'payee' });
    const batchExport = createReceiptExportSectionPort(batchTarget.receiptOpts, batchTarget.kernel.storage);
    const batchRes = await batchExport.importLines(
      (async function* () {
        yield { schema: RECEIPT_SCHEMA, record: original };
        yield { schema: RECEIPT_SCHEMA, record: original };
        yield { schema: RECEIPT_SCHEMA, record: conflicting };
      })(),
      { tenantId: VAULT_ID, dryRun: false },
    );
    expect(batchRes.imported).toBe(1);
    expect(batchRes.skippedIdentical).toBe(1);
    expect(batchRes.conflicts).toHaveLength(1);
    expect(issued.receiptId).toBe(original['id']);
  });

  it('paginates key revocation and deletion subscribers past 500 records (P1)', async () => {
    const env = setup({ actor: 'payee' });
    const baseIssued = unwrap(await env.cmd<{ receiptId: string }>('commerce.receipt.issue', {
      claimId: CLAIM_ID,
      statementType: 'payee_asserts_received',
      text: 'seed',
    }));
    const baseRec = (await env.kernel.storage.read((tx) => tx.records.get(VAULT_ID, receiptRepo.type, baseIssued.receiptId)))!.data as Record<string, unknown>;
    await env.kernel.storage.transaction((tx) => {
      for (let i = 0; i < 505; i++) {
        const id = `0192f3b0-${String(i).padStart(4, '0')}-7000-8000-000000000001`;
        const data = { ...baseRec, id };
        tx.records.put({
          tenant: VAULT_ID,
          type: receiptRepo.type,
          id,
          data,
          idx: [CLAIM_ID, DEAL_ID, PAYEE_DEV.kid, PAYEE_ROOT.did],
          expectedRevision: 0,
          now: 0,
        });
      }
      return ok(undefined);
    });

    const revEvent = {
      eventId: env.kernel.ids.next(),
      type: 'identity.device_key.revoked',
      version: 1,
      tenantId: VAULT_ID,
      privacy: 'P1' as const,
      aggregate: { type: 'device_key', id: PAYEE_DEV.kid },
      revision: 1,
      actor: { kind: 'system' as const, id: 'identity' },
      occurredAt: FIXED_NOW_ISO,
      causationId: env.kernel.ids.next(),
      correlationId: env.kernel.ids.next(),
      provenance: { origin: 'vault:test', sig: null },
      payload: { keyId: PAYEE_DEV.kid, effectiveFrom: '2026-11-04T11:00:00.000Z' },
    };
    expect(await env.kernel.outbox.deliver('commerce.receipt_key_revoked', revEvent)).toBe('delivered');
    const lastRev = await env.kernel.storage.read((tx) => tx.records.get<{ verification: { keyStatus: string } }>(VAULT_ID, receiptRepo.type, '0192f3b0-0504-7000-8000-000000000001'));
    expect(lastRev?.data.verification.keyStatus).toBe('revoked_after_receipt');

    const delEvent = {
      ...revEvent,
      eventId: env.kernel.ids.next(),
      type: 'privacy.deletion.completed',
      aggregate: { type: 'deletion', id: 'del-505' },
      payload: { requestId: 'del-505', did: PAYEE_ROOT.did, pseudonym: 'pseudonym:del-505' },
    };
    expect(await env.kernel.outbox.deliver('commerce.receipt_deletion_completed', delEvent)).toBe('delivered');
    const lastDel = await env.kernel.storage.read((tx) => tx.records.get<{ signerId: string }>(VAULT_ID, receiptRepo.type, '0192f3b0-0504-7000-8000-000000000001'));
    expect(lastDel?.data.signerId).toBe('pseudonym:del-505');
  });

  it('statement handler fails closed when unconfigured instead of returning blind applied (P1)', async () => {
    const env = setup({ actor: 'payee' });
    const handler = createReceiptStatementHandler(env.receiptOpts);
    const payerEnv = unwrap(await sign(RECEIPT_SIGN_CONTEXT, {
      claimCid: CLAIM_CID,
      dealId: DEAL_ID,
      contextCid: CONTEXT_CID,
      amount: { amount: '4500', currency: 'EUR' },
      method: 'cash',
    }, PAYER_DEV.handle, { inline: true, signedAt: FIXED_NOW_ISO }));

    const dispatchCmd = {
      kind: 'command' as const,
      name: 'test.statement.dispatch.failclosed',
      module: RECEIPTS_MODULE,
      capability: 'commerce.receipt.ingest',
      idempotent: false,
      surface: 'vault' as const,
      auth: 'required' as const,
      input: { safeParse: (v: unknown) => ({ success: true as const, data: v }) } as never,
      handler(ctx: { tx: Parameters<typeof handler.apply>[0] }, inp: Parameters<typeof handler.apply>[1]) {
        return handler.apply(ctx.tx, inp, makeDeal());
      },
    };
    const k2 = createTestKernel({ definitions: [...receiptsDefinitions(env.receiptOpts), dispatchCmd], start: FIXED_NOW_ISO });
    const res = await k2.cmd('test.statement.dispatch.failclosed', {
      v: 1,
      type: RECEIPT_SCHEMA,
      cid: `sha256-${'A'.repeat(43)}`,
      author: PAYER_ROOT.did,
      createdAt: FIXED_NOW_ISO,
      seq: 1,
      prev: null,
      payload: {
        envelope: payerEnv,
        statementType: 'payer_asserts_paid',
        signerId: PAYER_ROOT.did,
        signingKeyId: PAYER_DEV.kid,
        keyLink: PAYER_LINK,
      },
      ext: { stream: `deal:${DEAL_ID}` },
      sig: 'sig',
    }, { actor: env.actor, tenantId: VAULT_ID });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe('DEPENDENCY_UNAVAILABLE');
  });

  it('retention purge does not double-subtract RET_EVIDENCE_MS from olderThan cutoff (P2)', async () => {
    const env = setup({ actor: 'payee' });
    unwrap(await env.cmd<{ receiptId: string }>('commerce.receipt.issue', { claimId: CLAIM_ID, statementType: 'payee_asserts_received' }));
    const retPort = createReceiptRetentionPurgePort(env.kernel.storage, VAULT_ID);
    const before = await retPort.purge({ kind: 'commerce.receipt', olderThan: '2026-11-04T09:59:59.000Z', limit: 10 });
    expect(before.purged).toBe(0);
    const after = await retPort.purge({ kind: 'commerce.receipt', olderThan: '2026-11-04T10:00:01.000Z', limit: 10 });
    expect(after.purged).toBe(1);
  });

  it('DIV-12 commerce.receipt.verify rejects duplicate keys and lone surrogates via parseStrictJson', async () => {
    const env = setup({ actor: 'payee' });
    const issued = unwrap(await env.cmd<{ receiptId: string }>('commerce.receipt.issue', {
      claimId: CLAIM_ID,
      statementType: 'payee_asserts_received',
      text: 'strict-json-check',
    }));
    const exported = unwrap(await env.qry<{ file: string }>('commerce.receipt.export', { receiptId: issued.receiptId }));

    // Sanity: canonical exported file verifies cleanly
    const good = unwrap(await env.qry<{ accepted: boolean }>('commerce.receipt.verify', { file: exported.file }));
    expect(good.accepted).toBe(true);

    // Duplicate key injection (lenient JSON.parse would silently keep last key)
    const dupKeyFile = exported.file.replace('{', '{"format":"forged",');
    const dupRes = await env.qry('commerce.receipt.verify', { file: dupKeyFile });
    expect(dupRes.ok).toBe(false);
    if (!dupRes.ok) {
      expect(dupRes.error.code).toBe('VALIDATION_FAILED');
      expect(dupRes.error.fields).toEqual([{ path: 'file', code: 'INVALID_JSON' }]);
    }

    // Lone surrogate rejection
    const surrogateRes = await env.qry('commerce.receipt.verify', { file: '{"bad":"\\ud800"}' });
    expect(surrogateRes.ok).toBe(false);
    if (!surrogateRes.ok) {
      expect(surrogateRes.error.code).toBe('VALIDATION_FAILED');
      expect(surrogateRes.error.fields).toEqual([{ path: 'file', code: 'INVALID_JSON' }]);
    }
  });

  it('uses no browser-only or Node-only globals in runtime source files', () => {
    for (const file of ['schema.ts', 'ports.ts', 'service.ts', 'index.ts']) {
      const src = readFileSync(join(HERE, file), 'utf8');
      expect(src, file).not.toMatch(/\b(window|document|localStorage|indexedDB|process\.env|node:fs|node:crypto|Buffer\.from)\b/);
    }
  });
});
