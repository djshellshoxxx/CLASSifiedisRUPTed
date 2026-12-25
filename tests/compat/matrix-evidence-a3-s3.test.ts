// Slice 3 compliance-matrix evidence tests for CAP-4/CAP-5/CAP-8/CAP-9 (relay-scoped suspension,
// owner-only P3 export/deletion, two-layer vault/relay authz & statement quarantine),
// COM-5/COM-6/COM-8 (crypto finality policies & ChainVerifierPort, signed receipts, payee-signed chain ack),
// ID-8 (hourly-floored P0 UUIDv7), MNY-2 (currency registry minor units & unknown currency error),
// FED-4/FED-5/PRV-6 (signed listing tombstones, 180-day retention, RFC 9421 relay HTTP signatures & replay),
// and DIV-01 (IR-013 strict Ed25519 verification on currency snapshots).
// Every test title names the exact matrix requirement ID it verifies (IR-017).
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CAPABILITY_ENTRIES,
  authorize,
  authorizeStatement,
  createCapabilityRegistry,
  createRelayAuthzPort,
  createVaultAuthzPort,
  type CapabilityDefinitionEntry,
} from '../../packages/security/src/authz/authorization/index.ts';
import {
  canonicalizeBytes,
  decodeBase64url,
  didFromPublicKey,
  ed25519GetPublicKey,
  ed25519Sign,
  ed25519VerifyStrict,
  encodeBase64url,
  jcs,
  sha256Base64url,
  type KeyHandle,
} from '../../packages/security/src/index.ts';
import {
  appError,
  defineCommand,
  defineQuery,
  err,
  isUuidV7,
  ok,
  unwrap,
  z,
  type Actor,
  type AuthzContext,
  type Id,
  type Logger,
} from '../../packages/kernel/src/index.ts';
import { createTestKernel } from '../../packages/kernel/src/testing/index.ts';
import {
  CHAIN_FINALITY_POLICIES,
  createUnconfiguredChainVerifier,
  evaluateChainFinality,
} from '../../packages/commerce/src/payments/crypto/chain-verifier.ts';
import {
  RECEIPT_DISCLAIMER,
  RECEIPT_EXPORT_FORMAT,
  RECEIPT_SCHEMA,
  receiptsDefinitions,
  verifyReceiptOffline,
  type KeyLink,
  type Receipt,
  type ReceiptSecurityEnvelope,
  type ReceiptStatement,
} from '../../packages/commerce/src/settlement/receipts/index.ts';
import {
  PAYMENT_ACK_SCHEMA,
  deriveDealStream,
  formatClaimLabel,
  type Deal,
  type PaymentClaim,
} from '../../packages/commerce/src/payments/noncustodial/index.ts';
import {
  createQuarantineState,
  ingestStatement,
  type IngestHooks,
} from '../../packages/commerce/src/payments/noncustodial/ingest.ts';
import {
  currencyDefinitions,
  currencySnapshotSigningBytes,
  resolveCurrency,
  verifyCurrencySnapshot,
  type CurrencyDef,
  type CurrencySnapshotPayload,
} from '../../packages/commerce/src/valuation/currency/index.ts';
import {
  createHourlyPublicUuidV7,
  isHourlyPublicUuidV7,
} from '../../packages/identity/src/accounts/recovery/index.ts';
import {
  REQUEST_WINDOW_SEC,
  createInMemoryNonceStore,
  signRequest,
  verifyRequest,
} from '../../packages/federation/src/protocol/signatures/http-sig.ts';
import { signEnvelope, verifyEnvelope } from '../../packages/federation/src/index.ts';
import { createIdentity } from '../../packages/identity/src/index.ts';
import { bazaarDefinitions } from '../../packages/bazaar/src/listings/index.ts';
import {
  RETENTION_POLICY,
  TOMBSTONE_RETENTION_DAYS,
  canExportRecord,
  evaluateDeletionEligibility,
  resolveBackupRestoreAction,
  validateLegalHoldGrant,
} from '../../packages/privacy/src/data_controls/retention/index.ts';

const NOW_ISO = '2026-12-21T10:00:00.000Z';
const NOW_MS = Date.parse(NOW_ISO);
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const USDC_CONTRACT = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';

function makeEd25519Identity(seedByte: number, kid: string): {
  seed: Uint8Array;
  publicKey: Uint8Array;
  did: string;
  kid: string;
  handle: KeyHandle;
} {
  const seed = Uint8Array.from({ length: 32 }, (_, i) => (seedByte + i) & 0xff);
  const publicKey = ed25519GetPublicKey(seed);
  const did = didFromPublicKey(publicKey);
  return {
    seed,
    publicKey,
    did,
    kid,
    handle: {
      kid,
      role: 'device',
      publicKey,
      sign: (bytes) => ed25519Sign(bytes, seed),
    },
  };
}

describe('CTR-CAP-001 owner-only P3 rights, relay suspension, two-layer authz, and relay scoping', () => {
  const alice = makeEd25519Identity(0x11, 'kid-alice');
  const bob = makeEd25519Identity(0x22, 'kid-bob');

  const listingCap: CapabilityDefinitionEntry = {
    name: 'bazaar.listing.relay_publish',
    module: 'F01.S01.M01',
    surface: 'relay',
    minRole: 'member',
    auditCategory: 'audit_required_write',
  };
  const extendedRegistry = createCapabilityRegistry([...DEFAULT_CAPABILITY_ENTRIES, listingCap]);

  it('CTR-CAP-001:CAP-4 enforces owner-only P3 export/deletion and two-person legal-hold export rules', () => {
    const aliceActor = { kind: 'user' as const, id: alice.did, roles: ['member'] };
    const ownResource = Object.assign({ type: 'export', id: 'exp-1' }, { ownerId: alice.did });

    expect(authorize(aliceActor, 'privacy.export.read', ownResource, { surface: 'relay' })).toEqual({ allow: true });
    expect(authorize(aliceActor, 'privacy.deletion.request', ownResource, { surface: 'relay' })).toEqual({ allow: true });

    for (const role of ['member', 'moderator', 'operator', 'relay_operator', 'admin'] as const) {
      const otherActor = { kind: 'user' as const, id: bob.did, roles: [role] };
      const denied = authorize(otherActor, 'privacy.export.read', ownResource, { surface: 'relay' });
      expect(denied).toEqual({ allow: false, code: 'FORBIDDEN', params: { reason: 'not_owner' } });
    }

    expect(canExportRecord('P4', { isOwner: true, legalHoldApproved: true })).toBe(false);
    expect(canExportRecord('P3', { isOwner: false })).toBe(false);
    expect(canExportRecord('P3', { isOwner: true })).toBe(true);
    expect(canExportRecord('P3', { isOwner: false, legalHoldApproved: true })).toBe(true);

    const selfApprove = validateLegalHoldGrant({ adminDid: bob.did, secondApproverDid: bob.did, reason: 'court order' });
    expect(selfApprove.ok).toBe(false);
    if (!selfApprove.ok) expect(selfApprove.error.code).toBe('FORBIDDEN');

    const dualApprove = validateLegalHoldGrant({ adminDid: bob.did, secondApproverDid: alice.did, reason: 'court order' });
    expect(dualApprove.ok).toBe(true);
  });

  const relayCtx = (tenantId: string): AuthzContext => ({
    tenantId,
    operation: 'test.op',
    kind: 'command',
    origin: 'remote',
    now: NOW_MS,
  });
  const vaultCtx = (tenantId: string): AuthzContext => ({
    tenantId,
    operation: 'test.op',
    kind: 'command',
    origin: 'local',
    now: NOW_MS,
  });

  it('CTR-CAP-001:CAP-5 preserves own-data export/deletion for suspended members while denying other member capabilities with FORBIDDEN reason=suspended', async () => {
    const member = { kind: 'user' as const, id: alice.did, roles: ['member'] };
    const ownExport = Object.assign({ type: 'export', id: 'exp-1' }, { ownerId: alice.did });
    const otherExport = Object.assign({ type: 'export', id: 'exp-2' }, { ownerId: bob.did });

    const relayAuthz = createRelayAuthzPort({
      registry: extendedRegistry,
      roleResolver: { roleFor: async () => 'member' as const },
      suspensionResolver: { isSuspended: async (did) => did === alice.did },
    });

    // Own export/deletion allowed while suspended
    expect(await relayAuthz.authorize(member, 'privacy.export.read', ownExport, relayCtx('relay-a'))).toEqual({ allow: true });
    expect(await relayAuthz.authorize(member, 'privacy.export.request', ownExport, relayCtx('relay-a'))).toEqual({ allow: true });
    expect(await relayAuthz.authorize(member, 'privacy.deletion.request', ownExport, relayCtx('relay-a'))).toEqual({ allow: true });

    // Non-exempt member action and other-user export denied with reason="suspended"
    expect(
      await relayAuthz.authorize(member, 'bazaar.listing.relay_publish', { type: 'listing', id: 'l-1' }, relayCtx('relay-a')),
    ).toEqual({ allow: false, code: 'FORBIDDEN', params: { reason: 'suspended' } });
    expect(await relayAuthz.authorize(member, 'privacy.export.read', otherExport, relayCtx('relay-a'))).toEqual({
      allow: false,
      code: 'FORBIDDEN',
      params: { reason: 'suspended' },
    });

    // Anti-spoofing: caller-injected suspended: false cannot bypass suspensionResolver
    const spoofedCtx = Object.assign(relayCtx('relay-a'), { suspended: false });
    expect(
      await relayAuthz.authorize(member, 'bazaar.listing.relay_publish', { type: 'listing', id: 'l-1' }, spoofedCtx),
    ).toEqual({ allow: false, code: 'FORBIDDEN', params: { reason: 'suspended' } });

    // Fail-closed when suspensionResolver throws
    const failingAuthz = createRelayAuthzPort({
      registry: extendedRegistry,
      roleResolver: { roleFor: async () => 'member' as const },
      suspensionResolver: { isSuspended: async () => { throw new Error('store unreachable'); } },
    });
    expect(
      await failingAuthz.authorize(member, 'bazaar.listing.relay_publish', { type: 'listing', id: 'l-1' }, relayCtx('relay-a')),
    ).toEqual({ allow: false, code: 'FORBIDDEN', params: { reason: 'suspension_check_failed' } });
  });

  it('CTR-CAP-001:CAP-8 enforces two-layer vault/relay policy and quarantines statements from unauthorized or revoked keys', async () => {
    const vaultAuthz = createVaultAuthzPort({ registry: extendedRegistry });
    const relayAuthz = createRelayAuthzPort({
      registry: extendedRegistry,
      roleResolver: { roleFor: async (did) => (did === alice.did ? ('relay_operator' as const) : ('member' as const)) },
    });

    const memberActor = { kind: 'user' as const, id: bob.did, roles: ['member'] };
    const ownAuditRef = Object.assign({ type: 'audit', id: 'a-1' }, { ownerId: bob.did });

    // Vault layer allows local owner audit read; relay layer denies non-operator member
    expect(await vaultAuthz.authorize(memberActor, 'security.auditentry.list', ownAuditRef, vaultCtx('vault-1'))).toEqual({ allow: true });
    const relayDenied = await relayAuthz.authorize(memberActor, 'security.auditentry.list', ownAuditRef, relayCtx('relay'));
    expect(relayDenied.allow).toBe(false);
    if (!relayDenied.allow) expect(relayDenied.code).toBe('FORBIDDEN');

    // Vault statement authorization accepts active authorized signer and quarantines revoked or under-privileged signers
    const accepted = await authorizeStatement(
      { issuerDid: alice.did, keyId: alice.kid, tenantScope: 'relay', capability: 'platform.relay.read_status' },
      { spoofedRole: 'admin' },
      {
        registry: extendedRegistry,
        roleResolverPort: { roleFor: async () => 'relay_operator' as const },
        keyStatusPort: { keyStatus: async () => 'active' as const, ownerDidForKey: async () => alice.did },
      },
    );
    expect(accepted).toEqual({ outcome: 'Accept' });

    const quarantinedRevoked = await authorizeStatement(
      { issuerDid: alice.did, keyId: alice.kid, tenantScope: 'relay', capability: 'platform.relay.read_status' },
      {},
      {
        registry: extendedRegistry,
        roleResolverPort: { roleFor: async () => 'relay_operator' as const },
        keyStatusPort: { keyStatus: async () => 'revoked' as const, ownerDidForKey: async () => alice.did },
      },
    );
    expect(quarantinedRevoked).toEqual({ outcome: 'Quarantine', statusReason: 'signer_key_revoked' });

    const quarantinedRole = await authorizeStatement(
      { issuerDid: bob.did, keyId: bob.kid, tenantScope: 'relay', capability: 'platform.relay.read_status' },
      { role: 'admin', roles: ['admin'] },
      {
        registry: extendedRegistry,
        roleResolverPort: { roleFor: async () => 'member' as const },
        keyStatusPort: { keyStatus: async () => 'active' as const, ownerDidForKey: async () => bob.did },
      },
    );
    expect(quarantinedRole).toEqual({ outcome: 'Quarantine', statusReason: 'signer_role_invalid' });
  });

  it('CTR-CAP-001:CAP-9 scopes roles and suspensions per relay/tenant and never blocks local vault access', async () => {
    const member = { kind: 'user' as const, id: alice.did, roles: ['member'] };
    const relayAuthz = createRelayAuthzPort({
      registry: extendedRegistry,
      roleResolver: { roleFor: async (_did, scope) => (scope === 'tenant:relay-a' ? ('moderator' as const) : ('member' as const)) },
      suspensionResolver: { isSuspended: async (_did, scope) => scope === 'tenant:relay-a' },
    });

    // Suspended on relay-a, unaffected on relay-b
    expect(
      await relayAuthz.authorize(member, 'bazaar.listing.relay_publish', { type: 'listing', id: 'l-1' }, relayCtx('relay-a')),
    ).toEqual({ allow: false, code: 'FORBIDDEN', params: { reason: 'suspended' } });
    expect(
      await relayAuthz.authorize(member, 'bazaar.listing.relay_publish', { type: 'listing', id: 'l-1' }, relayCtx('relay-b')),
    ).toEqual({ allow: true });

    // Local vault remains completely unaffected by relay suspension
    const vaultAuthz = createVaultAuthzPort({ registry: extendedRegistry });
    const ownVaultItem = Object.assign({ type: 'vault_item', id: 'v-1' }, { ownerId: alice.did });
    const spoofedVaultCtx = Object.assign(vaultCtx('relay-a'), { suspended: true });
    expect(await vaultAuthz.authorize(member, 'vault.item.write', ownVaultItem, spoofedVaultCtx)).toEqual({ allow: true });
  });
});

describe('CTR-COM-001 crypto finality, signed receipts, and payee-signed chain acknowledgements', () => {
  it('CTR-COM-001:COM-5 defines BTC 6-conf and ETH finalized-tag defaults, fails closed without verifier, and stays claimed', async () => {
    expect(CHAIN_FINALITY_POLICIES['bitcoin-mainnet']).toMatchObject({
      finalityPolicy: 'btc-6-conf',
      requiredConfirmations: 6,
      enabled: true,
    });
    expect(CHAIN_FINALITY_POLICIES['ethereum-mainnet']).toMatchObject({
      finalityPolicy: 'evm-finalized-tag',
      requiredConfirmations: 0,
      enabled: true,
    });

    const unconfigured = createUnconfiguredChainVerifier();
    const btcErr = await unconfigured.tip('bitcoin-mainnet');
    expect(btcErr.ok).toBe(false);
    if (!btcErr.ok) expect(btcErr.error.code).toBe('COMMERCE_CRYPTO_NO_VERIFIER');

    const disabledErr = await unconfigured.tip('solana-mainnet');
    expect(disabledErr.ok).toBe(false);
    if (!disabledErr.ok) expect(disabledErr.error.code).toBe('COMMERCE_CRYPTO_CHAIN_DISABLED');

    const unverifiedEval = evaluateChainFinality({
      chainId: 'bitcoin-mainnet',
      expectedAddress: 'bc1qexample',
      expectedAmount: '100000',
      expectedAsset: 'BTC',
      verifierConfigured: false,
    });
    expect(unverifiedEval.status).toBe('claimed');
    expect(unverifiedEval.verificationSource).toBe('self');

    // BTC 5 conf -> confirmed (not final); 6 conf -> final
    const btc5 = evaluateChainFinality({
      chainId: 'bitcoin-mainnet',
      expectedAddress: 'bc1qexample',
      expectedAmount: '100000',
      expectedAsset: 'BTC',
      verifierConfigured: true,
      tip: { height: 800_004, hash: '00'.repeat(32) },
      tx: { found: true, toAddress: 'bc1qexample', amount: '100000', asset: 'BTC', blockHeight: 800_000 },
    });
    expect(btc5.status).toBe('confirmed');
    expect(btc5.label).toBe('confirmed 5 of 6 per your verifier');

    const btc6 = evaluateChainFinality({
      chainId: 'bitcoin-mainnet',
      expectedAddress: 'bc1qexample',
      expectedAmount: '100000',
      expectedAsset: 'BTC',
      verifierConfigured: true,
      tip: { height: 800_005, hash: '00'.repeat(32) },
      tx: { found: true, toAddress: 'bc1qexample', amount: '100000', asset: 'BTC', blockHeight: 800_000 },
    });
    expect(btc6.status).toBe('final');
    expect(btc6.label).toBe('final per your verifier');

    // ETH finalized checkpoint required for finality
    const ethPending = evaluateChainFinality({
      chainId: 'ethereum-mainnet',
      expectedAddress: '0x1111111111111111111111111111111111111111',
      expectedAmount: '5000000',
      expectedAsset: 'USDC',
      expectedContract: USDC_CONTRACT,
      verifierConfigured: true,
      tip: { height: 21_000_010, hash: '11'.repeat(32) },
      finalizedCheckpoint: { height: 21_000_000, hash: '22'.repeat(32) },
      tx: {
        found: true,
        toAddress: '0x1111111111111111111111111111111111111111',
        amount: '5000000',
        asset: 'USDC',
        contract: USDC_CONTRACT.toLowerCase(),
        blockHeight: 21_000_005,
      },
    });
    expect(ethPending.status).toBe('confirmed');
    expect(ethPending.label).toBe('awaiting finalized checkpoint');

    const ethFinal = evaluateChainFinality({
      chainId: 'ethereum-mainnet',
      expectedAddress: '0x1111111111111111111111111111111111111111',
      expectedAmount: '5000000',
      expectedAsset: 'USDC',
      expectedContract: USDC_CONTRACT,
      verifierConfigured: true,
      tip: { height: 21_000_050, hash: '11'.repeat(32) },
      finalizedCheckpoint: { height: 21_000_020, hash: '22'.repeat(32) },
      tx: {
        found: true,
        toAddress: '0x1111111111111111111111111111111111111111',
        amount: '5000000',
        asset: 'USDC',
        contract: USDC_CONTRACT,
        blockHeight: 21_000_005,
      },
    });
    expect(ethFinal.status).toBe('final');
    expect(ethFinal.label).toBe('final per your verifier');
  });

  it('CTR-COM-001:COM-6 issues, exports, and verifies signed classrup.commerce.receipt/v1 assertion statements via receiptsDefinitions and rejects tampering or prior key revocation', async () => {
    expect(RECEIPT_SCHEMA).toBe('classrup.commerce.receipt/v1');
    expect(RECEIPT_DISCLAIMER).toMatch(/assert/i);
    expect(RECEIPT_DISCLAIMER).toMatch(/does not prove payment or delivery/i);

    const payerRoot = makeEd25519Identity(0x30, 'kid-payer-root');
    const payeeRoot = makeEd25519Identity(0x31, 'kid-payee-root');
    const payeeDev = makeEd25519Identity(0x32, 'kid-payee-dev');
    const linkBody = {
      type: 'classrup.identity.device_link/v1',
      principalDid: payeeRoot.did,
      deviceKid: payeeDev.kid,
      devicePublicKey: encodeBase64url(payeeDev.publicKey),
      issuedAt: '2026-12-01T00:00:00.000Z',
    };
    const linkBytes = new TextEncoder().encode(jcs(linkBody));
    const linkCid = `sha256-${sha256Base64url(linkBytes)}`;
    const linkSig = encodeBase64url(ed25519Sign(linkBytes, payeeRoot.seed));
    const keyLink: KeyLink = { deviceLinkCids: [linkCid], chain: [{ ...linkBody, cid: linkCid, sig: linkSig }] };

    const deviceLinkVerifier = {
      verifyLink: ({ signerId, signingKeyId, keyLink: link }: { signerId: string; signingKeyId: string; keyLink: KeyLink }) => {
        for (const entry of link.chain ?? []) {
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
          if (signerId === payeeRoot.did && ed25519VerifyStrict(decodeBase64url(sig, 64), bytes, payeeRoot.publicKey)) {
            return { verified: true, publicKey: decodeBase64url(rec['devicePublicKey'], 32) };
          }
        }
        return { verified: false, reason: 'invalid_device_link' };
      },
    };

    const vaultId = '0192f3a0-0000-7000-8000-000000000010' as Id<string>;
    const dealId = '0192f3a1-0000-8000-8000-000000000010' as Id<string>;
    const claimId = '0192f3a7-0000-7000-8000-000000000010' as Id<string>;
    const claimCid = `sha256-${'A'.repeat(43)}`;
    const contextCid = `sha256-${'B'.repeat(43)}`;
    const deal: Deal = {
      id: dealId,
      vaultId,
      contextRef: { type: 'offer', id: '0192f3a2-0000-7000-8000-000000000010' },
      contextCid,
      dealCid: `sha256-${'F'.repeat(43)}`,
      openerRole: 'payer',
      parties: [
        { did: payerRoot.did, role: 'payer' },
        { did: payeeRoot.did, role: 'payee' },
      ],
      recipients: [
        { did: payerRoot.did, mailboxId: 'mb-payer' },
        { did: payeeRoot.did, mailboxId: 'mb-payee' },
      ],
      obligations: [
        {
          obligationId: 'o1',
          payerId: payerRoot.did,
          payeeId: payeeRoot.did,
          amount: { amount: '4500', currency: 'USD' },
          allowedMethods: ['cash'],
          purpose: 'goods',
        },
      ],
      status: 'open',
      openCaseIds: [],
      disputeFlag: false,
      cancelSigners: [],
      lastActivityAt: NOW_ISO,
      createdAt: NOW_ISO,
      updatedAt: NOW_ISO,
      expiresAt: '2027-01-20T10:00:00.000Z',
      peerSync: {},
      revision: 1,
    };
    const claim: PaymentClaim = {
      id: claimId,
      vaultId,
      dealId,
      obligationId: 'o1',
      contextRef: { type: 'offer', id: '0192f3a2-0000-7000-8000-000000000010' },
      claimCid,
      payerId: payerRoot.did,
      payeeId: payeeRoot.did,
      amount: { amount: '4500', currency: 'USD' },
      method: 'cash',
      status: 'acknowledged',
      verification: { source: 'counterparty' },
      claimedAt: NOW_ISO,
      receivedAt: NOW_ISO,
      lastProgressAt: NOW_ISO,
      seq: 1,
      forkDetected: false,
      peerSync: 'peer_accepted',
      revision: 1,
    };

    const k = createTestKernel({
      start: NOW_ISO,
      definitions: receiptsDefinitions({
        vaultId,
        localPrincipal: () => payeeRoot.did,
        signer: { signerId: payeeRoot.did, keyHandle: payeeDev.handle, keyLink },
        claims: {
          getClaim: (_tx, id) => (id === claimId ? claim : undefined),
          getClaimByCid: (_tx, cid) => (cid === claimCid ? claim : undefined),
          getDeal: (_tx, id) => (id === dealId ? deal : undefined),
        },
        deviceLinkVerifier,
        keyStatus: {
          getRevocation: () => ({ status: 'active' }),
          getPublicKey: (kid) => (kid === payeeDev.kid ? payeeDev.publicKey : undefined),
        },
      }),
    });
    const payeeActor: Actor = { kind: 'user', id: payeeRoot.did, roles: ['member'] };

    // Issue receipt through receiptsDefinitions and inspect persisted Receipt fields {claimId, statement, signerId, signedAt, sig}
    const issued = unwrap(
      await k.cmd('commerce.receipt.issue', { claimId, statementType: 'payee_asserts_received', text: 'Handed over in person' }, { actor: payeeActor, tenantId: vaultId }),
    ).value as { receiptId: string };
    const listed = unwrap(
      await k.ask('commerce.receipt.list_for_claim', { claimId }, { actor: payeeActor, tenantId: vaultId }),
    ).value as { items: Receipt[] };
    expect(listed.items).toHaveLength(1);
    const receipt = listed.items[0]!;
    expect(receipt.claimId).toBe(claimId);
    expect(receipt.statement).toMatchObject({ claimCid, dealId, contextCid, amount: { amount: '4500', currency: 'USD' }, method: 'cash', text: 'Handed over in person' });
    expect(receipt.signerId).toBe(payeeRoot.did);
    expect(receipt.signedAt).toBe(NOW_ISO);
    expect(typeof receipt.sig).toBe('string');
    expect(receipt.sig.length).toBeGreaterThan(0);

    // Export and verify receipt file (including disclaimer) and reject a 1-byte tampered statement
    const exported = unwrap(
      await k.ask('commerce.receipt.export', { receiptId: issued.receiptId }, { actor: payeeActor, tenantId: vaultId }),
    ).value as { file: string };
    const parsedExport = JSON.parse(exported.file) as {
      format: string;
      disclaimer: string;
      statement: ReceiptStatement;
      envelope: ReceiptSecurityEnvelope;
    };
    expect(parsedExport.format).toBe(RECEIPT_EXPORT_FORMAT);
    expect(parsedExport.disclaimer).toBe(RECEIPT_DISCLAIMER);

    const verified = unwrap(
      await k.ask('commerce.receipt.verify', { file: exported.file }, { actor: payeeActor, tenantId: vaultId }),
    ).value as { accepted: boolean; result: string; partyBinding: string; keyStatus: string };
    expect(verified.accepted).toBe(true);
    expect(verified.result).toBe('valid');
    expect(verified.partyBinding).toBe('verified');
    expect(verified.keyStatus).toBe('active');

    const tamperedFile = structuredClone(parsedExport);
    tamperedFile.statement.amount = { amount: '9999', currency: 'USD' };
    if (tamperedFile.envelope.payload && typeof tamperedFile.envelope.payload === 'object') {
      (tamperedFile.envelope.payload as Record<string, unknown>)['amount'] = { amount: '9999', currency: 'USD' };
    }
    const tampered = unwrap(
      await k.ask('commerce.receipt.verify', { file: JSON.stringify(tamperedFile) }, { actor: payeeActor, tenantId: vaultId }),
    ).value as { accepted: boolean; result: string; reasons: string[] };
    expect(tampered.accepted).toBe(false);
    expect(tampered.result).toBe('invalid');
    expect(tampered.reasons).toContain('COMMERCE_RECEIPT_SIGNATURE_INVALID');

    // Offline verification also rejects a key revoked before receipt arrival
    const revokedOut = await verifyReceiptOffline(
      {
        envelope: receipt.envelope,
        statementType: 'payee_asserts_received',
        signerId: payeeRoot.did,
        signingKeyId: payeeDev.kid,
        signerRole: 'payee',
        keyLink,
        receivedAt: NOW_ISO,
      },
      {
        deviceLinkVerifier,
        revocationEffectiveFrom: '2026-12-21T09:00:00.000Z',
        nowMs: NOW_MS,
      },
    );
    expect(revokedOut.result).toBe('invalid');
    expect(revokedOut.keyStatus).toBe('revoked_before_receipt');
  });

  it('CTR-COM-001:COM-8 requires payee-signed classrup.commerce.payment_ack/v1 with verificationSource=chain for crypto claims and keeps viewer-relative labels', () => {
    expect(PAYMENT_ACK_SCHEMA).toBe('classrup.commerce.payment_ack/v1');

    const payer = makeEd25519Identity(0x41, 'kid-payer');
    const payee = makeEd25519Identity(0x42, 'kid-payee');
    const k = createTestKernel({ start: NOW_ISO, seed: 41 });
    const dealId = '0192f3a1-0000-8000-8000-000000000099' as Id<string>;
    const claimId = k.ids.next();
    const stream = deriveDealStream(dealId);
    const dealCid = `sha256-${'D'.repeat(43)}`;
    const claimCid = `sha256-${'C'.repeat(43)}`;

    let storedDeal: Deal = {
      id: dealId,
      vaultId: k.tenantId,
      contextRef: { type: 'offer', id: '0192f3a1-0000-8000-8000-000000000088' },
      contextCid: `sha256-${'E'.repeat(43)}`,
      parties: [
        { did: payer.did, role: 'payer' },
        { did: payee.did, role: 'payee' },
      ],
      recipients: [
        { did: payer.did, mailboxId: 'mb-payer' },
        { did: payee.did, mailboxId: 'mb-payee' },
      ],
      openerRole: 'payee',
      obligations: [{ obligationId: 'o1', purpose: 'goods', amount: { amount: '100000', currency: 'BTC' }, payerId: payer.did, payeeId: payee.did, allowedMethods: ['crypto'] }],
      status: 'open',
      openCaseIds: [],
      disputeFlag: false,
      expiresAt: '2027-01-20T10:00:00.000Z',
      dealCid,
      peerSync: { [payer.did]: 'peer_accepted', [payee.did]: 'peer_accepted' },
      cancelSigners: [],
      lastActivityAt: NOW_ISO,
      revision: 1,
      createdAt: NOW_ISO,
      updatedAt: NOW_ISO,
    };

    let storedClaim: PaymentClaim = {
      id: claimId,
      vaultId: k.tenantId,
      dealId,
      obligationId: 'o1',
      contextRef: { type: 'offer', id: '0192f3a1-0000-8000-8000-000000000088' },
      method: 'crypto',
      amount: { amount: '100000', currency: 'BTC' },
      payerId: payer.did,
      payeeId: payee.did,
      claimedAt: NOW_ISO,
      receivedAt: NOW_ISO,
      status: 'final',
      verification: {
        source: 'chain',
        chainId: 'bitcoin-mainnet',
        confirmations: 6,
        requiredConfirmations: 6,
        finalityPolicy: 'btc-6-conf',
      },
      lastProgressAt: NOW_ISO,
      claimCid,
      seq: 1,
      forkDetected: false,
      peerSync: 'peer_accepted',
      revision: 1,
    };

    // Viewer-relative label before payee chain ack arrives
    expect(formatClaimLabel(storedClaim)).toBe('final per your verifier; payee has not confirmed');

    const signAck = (seq: number, prev: string | null, verificationSource: 'counterparty' | 'chain') => {
      const body = {
        v: 1 as const,
        type: PAYMENT_ACK_SCHEMA,
        author: payee.did,
        createdAt: NOW_ISO,
        seq,
        prev,
        payload: {
          claimId,
          dealId,
          method: 'crypto',
          verificationSource,
          ...(verificationSource === 'chain'
            ? { verification: { chainId: 'bitcoin-mainnet', confirmations: 6, requiredConfirmations: 6, finalityPolicy: 'btc-6-conf' } }
            : {}),
        },
        ext: { signerKey: payee.did, stream },
      };
      const cid = `sha256-${sha256Base64url(canonicalizeBytes(body))}`;
      const withCid = { ...body, cid };
      const sig = encodeBase64url(ed25519Sign(canonicalizeBytes(withCid), payee.seed));
      return { ...withCid, sig };
    };

    const noopLogger: Logger = {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: () => {},
      child: () => noopLogger,
      dropped: () => 0,
    };
    const ctx = {
      tx: {} as never,
      clock: k.clock,
      ids: k.ids,
      emit: (() => undefined as never),
      log: noopLogger,
      correlationId: 'corr-com8',
    };
    const hooks: IngestHooks = {
      qState: createQuarantineState(),
      options: {
        localPrincipal: () => payer.did,
        vaultId: k.tenantId,
        contextTerms: {
          resolveContext: () => err(appError('NOT_FOUND')),
          verify: () => err(appError('NOT_FOUND')),
        },
        statementPublisher: { publish: () => err(appError('INTERNAL')) },
      },
      vaultId: k.tenantId,
      findDeal: (_tx, id) => (id === dealId ? storedDeal : undefined),
      putDeal: (_tx, deal) => { storedDeal = deal; return ok(deal); },
      findClaim: (_tx, id) => (id === claimId ? { data: storedClaim, revision: storedClaim.revision } : undefined),
      findClaimsForDeal: (_tx, id) => (id === dealId ? [storedClaim] : []),
      putClaim: (_tx, claim) => { storedClaim = claim; return ok(claim); },
      findAnyKnownPartyDeal: (_tx, did) => did === payer.did || did === payee.did,
      evaluateAndCompleteDeal: (_c, deal) => ok(deal),
      emitDealOpened: () => {},
      emitDealCancelled: () => {},
      emitClaimed: () => {},
      emitAcknowledged: () => {},
      emitDisputed: () => {},
      handlers: new Map(),
      metrics: {},
    };

    // Counterparty-only ack on a crypto claim MUST be quarantined
    const badAck = signAck(1, null, 'counterparty');
    const badRes = unwrap(ingestStatement(ctx, hooks, badAck));
    expect(badRes).toEqual({ outcome: 'quarantined', reason: 'COMMERCE_CLAIM_METHOD_NOT_ALLOWED' });
    expect(storedClaim.ackCid).toBeUndefined();

    // Payee-signed chain ack on the crypto claim MUST be applied
    const goodAck = signAck(1, null, 'chain');
    const goodRes = unwrap(ingestStatement(ctx, hooks, goodAck));
    expect(goodRes).toEqual({ outcome: 'applied' });
    expect(storedClaim.status).toBe('final');
    expect(storedClaim.verification.source).toBe('chain');
    expect(storedClaim.ackCid).toBe(goodAck.cid);
  });
});

describe('CTR-ID-001 hourly public UUIDv7 and CTR-MNY-001 currency registry', () => {
  it('CTR-ID-001:ID-8 floors P0 public UUIDv7 timestamps to the UTC hour while rejecting sub-hour UUIDv7s', () => {
    const sampleMs = Date.parse('2026-12-21T10:47:23.456Z');
    const expectedHourMs = Date.parse('2026-12-21T10:00:00.000Z');
    const hourlyId = createHourlyPublicUuidV7(sampleMs);

    expect(isUuidV7(hourlyId)).toBe(true);
    expect(isHourlyPublicUuidV7(hourlyId)).toBe(true);
    const embeddedMs = Number.parseInt(hourlyId.replace(/-/g, '').slice(0, 12), 16);
    expect(embeddedMs).toBe(expectedHourMs);
    expect(embeddedMs % HOUR_MS).toBe(0);

    // Non-floored UUIDv7 (47 minutes past the hour) fails isHourlyPublicUuidV7
    const hexMs = sampleMs.toString(16).padStart(12, '0');
    const nonHourlyId = `${hexMs.slice(0, 8)}-${hexMs.slice(8, 12)}-7000-8000-000000000001`;
    expect(isUuidV7(nonHourlyId)).toBe(true);
    expect(isHourlyPublicUuidV7(nonHourlyId)).toBe(false);
  });

  it('CTR-MNY-001:MNY-2 seeds ISO 4217 and crypto minor units (BTC 8, ETH 18, USDC 6) and returns COMMERCE_CURRENCY_UNKNOWN for unknown codes', async () => {
    const signer = makeEd25519Identity(0x55, 'kid-currency-signer');
    const payload: CurrencySnapshotPayload = {
      schema: 'classrup.commerce.currency_snapshot/v1',
      version: '2026-12-21',
      sourceUrl: 'https://example.test/currency-snapshot.json',
      assets: [
        { code: 'USD', kind: 'fiat', name: 'US Dollar', decimals: 2 },
        { code: 'JPY', kind: 'fiat', name: 'Japanese Yen', decimals: 0 },
        { code: 'BTC', kind: 'crypto', name: 'Bitcoin', decimals: 8, chainId: 'bitcoin-mainnet' },
        { code: 'ETH', kind: 'crypto', name: 'Ether', decimals: 18, chainId: 'ethereum-mainnet' },
        { code: 'USDC', kind: 'crypto', name: 'USD Coin', decimals: 6, chainId: 'ethereum-mainnet', contract: USDC_CONTRACT },
      ],
    };
    const sig = encodeBase64url(ed25519Sign(currencySnapshotSigningBytes(payload), signer.seed));
    const snapshot = unwrap(await verifyCurrencySnapshot({ payload, signerDid: signer.did, signature: sig }, signer.did));

    const k = createTestKernel({ start: NOW_ISO, seed: 55 });
    const defs = currencyDefinitions({
      localPrincipal: () => (k.actor.kind === 'user' ? k.actor.id : ''),
      snapshot,
      vaultId: k.tenantId,
      configuredChains: ['bitcoin-mainnet', 'ethereum-mainnet'],
      allowedCurrencies: ['USD', 'JPY', 'BTC', 'ETH', 'USDC'],
      cryptoEnabled: () => true,
    });
    k.registry.add(
      ...defs.all,
      defineCommand({
        name: 'test.currency.seed',
        module: 'F09.S03.M01',
        capability: 'test.currency.seed',
        idempotent: true,
        input: z.strictObject({}),
        handler: (ctx) => defs.seed(ctx),
      }),
      defineQuery({
        name: 'test.currency.resolve',
        module: 'F09.S03.M01',
        capability: 'test.currency.resolve',
        input: z.strictObject({ code: z.string() }),
        handler: (ctx, input) => resolveCurrency(ctx.tx, input.code, true),
      }),
    );

    expect((await k.cmd('test.currency.seed', {})).ok).toBe(true);

    const resolveDecimals = async (code: string) => {
      const r = await k.ask('test.currency.resolve', { code });
      expect(r.ok).toBe(true);
      return r.ok ? (r.value.value as CurrencyDef).decimals : -1;
    };
    expect(await resolveDecimals('USD')).toBe(2);
    expect(await resolveDecimals('JPY')).toBe(0);
    expect(await resolveDecimals('BTC')).toBe(8);
    expect(await resolveDecimals('ETH')).toBe(18);
    expect(await resolveDecimals('USDC')).toBe(6);

    const unknown = await k.ask('test.currency.resolve', { code: 'ZZZ' });
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.error.code).toBe('COMMERCE_CURRENCY_UNKNOWN');
  });
});

describe('CTR-FED-001 and CTR-PRV-001 tombstones and RFC 9421 relay HTTP signatures', () => {
  it('CTR-FED-001:FED-5 enforces 300s window, RFC 9530 Content-Digest, Ed25519 signature, and nonce anti-replay on relay requests', async () => {
    expect(REQUEST_WINDOW_SEC).toBe(300);

    const peerRelay = makeEd25519Identity(0x66, 'relay-peer-1');
    const targetUri = 'https://relay-b.example/fed/v1/inbox';
    const body = JSON.stringify({ items: [] });
    const headers = unwrap(
      signRequest(
        { method: 'POST', targetUri, body },
        peerRelay.seed,
        peerRelay.kid,
        'nonce-unique-1',
        NOW_MS,
        { profile: 'relay' },
      ),
    );

    const resolveKey = async (keyid: string) =>
      keyid === peerRelay.kid ? { publicKey: peerRelay.publicKey, kind: 'peer_relay' as const } : null;
    const nonceStore = createInMemoryNonceStore();

    const first = await verifyRequest(
      { method: 'POST', targetUri, body, headers },
      resolveKey,
      nonceStore,
      NOW_MS,
      { profile: 'relay' },
    );
    expect(first.ok).toBe(true);
    if (first.ok) {
      expect(first.value.keyid).toBe(peerRelay.kid);
      expect(first.value.kind).toBe('peer_relay');
    }

    // Immediate replay with identical nonce is rejected
    const replay = await verifyRequest(
      { method: 'POST', targetUri, body, headers },
      resolveKey,
      nonceStore,
      NOW_MS,
      { profile: 'relay' },
    );
    expect(replay.ok).toBe(false);
    if (!replay.ok) expect(replay.error.params?.['reason']).toBe('replay');

    // Tampered body fails Content-Digest check
    const tamperedBody = await verifyRequest(
      { method: 'POST', targetUri, body: JSON.stringify({ items: [{ id: 1 }] }), headers },
      resolveKey,
      createInMemoryNonceStore(),
      NOW_MS,
      { profile: 'relay' },
    );
    expect(tamperedBody.ok).toBe(false);
    if (!tamperedBody.ok) expect(tamperedBody.error.params?.['reason']).toBe('content_digest');

    // Request older than REQUEST_WINDOW_SEC (300s) fails created_window
    const stale = await verifyRequest(
      { method: 'POST', targetUri, body, headers },
      resolveKey,
      createInMemoryNonceStore(),
      NOW_MS + (REQUEST_WINDOW_SEC + 1) * 1000,
      { profile: 'relay' },
    );
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.error.params?.['reason']).toBe('created_window');
  });

  it('CTR-FED-001:FED-4 and CTR-PRV-001:PRV-6 emit author-signed chained tombstones on listing withdrawal and enforce 180-day tombstone retention', async () => {
    // 180-day tombstone retention policy & backup reconciliation
    expect(TOMBSTONE_RETENTION_DAYS).toBe(180);
    expect(RETENTION_POLICY['RET-STANDARD'].tombstoneDays).toBe(180);
    const deletion = evaluateDeletionEligibility({
      retentionClass: 'RET-STANDARD',
      nowMs: NOW_MS,
      deletedAtMs: NOW_MS - 31 * DAY_MS,
      federated: true,
    });
    expect(deletion.action).toBe('purge');
    expect(deletion.tombstoneRequired).toBe(true);
    expect(deletion.tombstoneTtlMs).toBe(180 * DAY_MS);

    const tombstones = new Map<string, number>([['listing-1', NOW_MS - DAY_MS]]);
    expect(
      resolveBackupRestoreAction(
        { recordId: 'listing-1', retentionClass: 'RET-STANDARD', backupCreatedAtMs: NOW_MS - 5 * DAY_MS },
        tombstones,
      ),
    ).toBe('reconcile_delete');

    // Author-signed chained tombstone emitted on bazaar.listing.close
    const identity = (await createIdentity('correct horse battery staple')).identity;
    const k = createTestKernel({ start: NOW_ISO, seed: 77 });
    const actor = { kind: 'user' as const, id: identity.principal, roles: ['member'] };
    k.registry.add(
      ...bazaarDefinitions({
        categoryAllowed: () => true,
        signProjection: async (type, payload, seq, prev) => ({
          ...(await signEnvelope(identity, { type, payload, seq, prev, createdAt: new Date(k.clock.now()).toISOString() })),
        }),
        verifyProjection: (envelope) => verifyEnvelope(envelope, { now: k.clock.now() }),
      }).all,
    );

    const listingId = k.ids.next();
    expect(
      (
        await k.cmd(
          'bazaar.listing.create',
          {
            listingId,
            kind: 'sell',
            title: 'Road bike',
            description: 'Well kept steel road bike',
            categoryId: k.ids.next(),
            condition: 'good',
            regionCell: 'c2b2',
            barterOptIn: true,
            value: { amount: '12000', currency: 'CAD' },
          },
          { actor },
        )
      ).ok,
    ).toBe(true);

    const pubVal = unwrap(await k.cmd('bazaar.listing.publish', { listingId, expectedRevision: 1, expiryDays: 7 }, { actor }));
    const pubEnv = (pubVal.value as { envelope: { cid: string } }).envelope;

    const closeVal = unwrap(await k.cmd('bazaar.listing.close', { listingId, expectedRevision: 2, closeReason: 'sold' }, { actor }));
    const closeOut = closeVal.value as { envelope: unknown; listingStatus: string };
    expect(closeOut.listingStatus).toBe('closed');

    const verifiedTombstone = await verifyEnvelope(closeOut.envelope, { now: k.clock.now() });
    expect(verifiedTombstone.type).toBe('classrup.alpha.tombstone/v1');
    expect(verifiedTombstone.author).toBe(identity.principal);
    expect(verifiedTombstone.prev).toBe(pubEnv.cid);
    expect(verifiedTombstone.seq).toBe(2);
  });
});

describe('DIV-01 strict Ed25519 verification on currency snapshots (IR-013)', () => {
  it('DIV-01 verifyCurrencySnapshot rejects identity-key small-order Ed25519 forgery via ed25519VerifyStrict', async () => {
    const payload: CurrencySnapshotPayload = {
      schema: 'classrup.commerce.currency_snapshot/v1',
      version: '2026-12-21',
      sourceUrl: 'https://example.test/currency-snapshot.json',
      assets: [{ code: 'USD', kind: 'fiat', name: 'US Dollar', decimals: 2 }],
    };

    // Ed25519 identity point (0x01, 0x00 * 31) with R = identity, S = 0: accepted by raw Node 22 WebCrypto, rejected by strict RFC 8032.
    const identityPoint = new Uint8Array(32);
    identityPoint[0] = 0x01;
    const forgedSig = new Uint8Array(64);
    forgedSig[0] = 0x01; // R = identity, S = 0

    const forgedDid = didFromPublicKey(identityPoint);
    const forgedRes = await verifyCurrencySnapshot(
      { payload, signerDid: forgedDid, signature: encodeBase64url(forgedSig) },
      forgedDid,
    );
    expect(forgedRes.ok).toBe(false);
    if (!forgedRes.ok) expect(forgedRes.error.code).toBe('PRECONDITION_FAILED');

    // Valid Ed25519 signature over the same payload still verifies cleanly
    const legit = makeEd25519Identity(0x88, 'kid-legit-snap');
    const legitSig = encodeBase64url(ed25519Sign(currencySnapshotSigningBytes(payload), legit.seed));
    const legitRes = await verifyCurrencySnapshot(
      { payload, signerDid: legit.did, signature: legitSig },
      legit.did,
    );
    expect(legitRes.ok).toBe(true);
  });
});
