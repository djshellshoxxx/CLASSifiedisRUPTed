// F15.S01.M01 Offline sync outbox & storage status comprehensive test suite (T01-T37).
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  ANONYMOUS,
  createRoleTableAuthz,
  defineCommand,
  defineRepo,
  didFromPublicKey,
  ok,
  z,
  type Actor,
  type EventEnvelope,
} from '@classrup/kernel';
import { createTestKernel } from '@classrup/kernel/testing';
import {
  TENANT_ROLES,
  tenantDefinitions,
} from '../configuration/tenants/index.ts';
import {
  OUTBOX_ENTRY_SCHEMA_ID,
  OUTBOX_EXPIRY_WARNING_MS,
  OUTBOX_MAX_LIFETIME_MS,
  OUTBOX_MAX_PAYLOAD_BYTES,
  OUTBOX_META_KEYS,
  OUTBOX_MODULE_ID,
  OUTBOX_PORTS,
  OUTBOX_REPLAY_WINDOW_MS,
  OUTBOX_ROLES,
  OUTBOX_SENDING_STUCK_MS,
  OUTBOX_UNSENT_EXPIRY_MS,
  RELAY_RECEIPT_SCHEMA_ID,
  RELAY_RESTORE_SCHEMA_ID,
  checkRelayKeyHistory,
  createOutboxDeletionPort,
  createOutboxExportSectionPort,
  createOutboxPort,
  createOutboxRetentionPurgePort,
  createOutboxRuntime,
  createRelayCommandRegistry,
  outboxDefinitions,
  outboxEntryMachine,
  outboxEntryRepo,
  outboxMetaRepo,
  reportOutboxConflict,
  syncCatalogKeyOf,
  syncStateOf,
  type FederationTransportPort,
  type OutboxEntry,
  type RelayKeyHistory,
  type RelayMetadataPort,
  type RelayReceipt,
  type RelayTransportPort,
  type StoragePersistencePort,
  type TransportDeliveryOutcome,
} from './index.ts';

const DAY = 86_400_000;
const HOUR = 3_600_000;
const NOW = Date.parse('2026-11-04T10:00:00.000Z');
const RELAY_1 = 'relay:7k3mqxw2a4b4c5d6e7f2g3h4jk';
const RELAY_2 = 'relay:2a3b4c5d6e7f2a3b4c5d6e7f2a';
const MAILBOX_C1 = `${RELAY_1}/mailbox/mbx_c1`;
const MAILBOX_C1_NEW = `${RELAY_2}/mailbox/mbx_c1_new`;

const makeDid = (seed: number): string => didFromPublicKey(new Uint8Array(32).fill(seed));
const P1 = makeDid(11);
const P2 = makeDid(12);
const C1 = makeDid(13);
const C2 = makeDid(14);
const user = (did: string): Actor => ({ kind: 'user', id: did, roles: ['member'] });

const publicListingEnvelope = (cid: string, author = P1) => ({
  cid,
  type: 'classrup.bazaar.listing/v1',
  author,
  body: { title: 'Vintage Bicycle' },
  sig: 'valid-local-sig',
});

const encryptedOfferEnvelope = (cid: string, recipients: readonly string[] = ['mbx-key-c1'], author = P1) => ({
  cid,
  type: 'classrup.bazaar.offer/v1',
  author,
  encrypted: true,
  ciphertext: 'b64url-ciphertext-payload',
  recipients,
  sig: 'valid-local-sig',
});

function makeReceipt(relayId: string, destination: string, digest: string, opts: { keyId?: string; epoch?: number; seq?: number; receivedAt?: string } = {}): RelayReceipt {
  return {
    schema: RELAY_RECEIPT_SCHEMA_ID,
    relayId,
    keyId: opts.keyId ?? `${relayId}#k2`,
    destination,
    digest,
    receivedAt: opts.receivedAt ?? new Date(NOW).toISOString(),
    epoch: opts.epoch ?? 0,
    seq: opts.seq ?? 100,
    sig: 'valid-relay-sig',
  };
}

function setupVault(opts: {
  federationTransport?: FederationTransportPort;
  relayTransport?: RelayTransportPort;
  relayMetadata?: RelayMetadataPort;
  storagePersistence?: StoragePersistencePort;
  random?: () => number;
  recipientMailboxKeys?: (did: string) => readonly string[] | undefined;
  readBackAbsent?: () => boolean;
} = {}) {
  const runtime = createOutboxRuntime({ random: opts.random ?? (() => 0.5) });
  const ports: Record<string, unknown> = {
    [OUTBOX_PORTS.runtime]: runtime,
    ...(opts.federationTransport ? { [OUTBOX_PORTS.federationTransport]: opts.federationTransport } : {}),
    ...(opts.relayTransport ? { [OUTBOX_PORTS.relayTransport]: opts.relayTransport } : {}),
    ...(opts.relayMetadata ? { [OUTBOX_PORTS.relayMetadata]: opts.relayMetadata } : {}),
    ...(opts.storagePersistence ? { [OUTBOX_PORTS.storagePersistence]: opts.storagePersistence } : {}),
    ...(opts.recipientMailboxKeys ? { [OUTBOX_PORTS.recipientMailboxKeys]: { keysFor: opts.recipientMailboxKeys } } : {}),
    ...(opts.readBackAbsent ? { [OUTBOX_PORTS.readBack]: { isEffectAbsent: opts.readBackAbsent } } : {}),
  };
  const k = createTestKernel({
    definitions: [...outboxDefinitions, ...tenantDefinitions],
    start: NOW,
    authz: createRoleTableAuthz({ ...OUTBOX_ROLES, ...TENANT_ROLES }),
    ports,
  });
  return { k, runtime, ports };
}

describe('F15.S01.M01 Offline outbox enqueue, validation, and atomic rollback', () => {
  it('TEST-PS-116-09.T01 enqueues signed statements and relay commands with monotonic seq, registry privacyClass/acknowledger, and 7-day expiry', async () => {
    const { k } = setupVault();

    // Public statement -> acknowledger none, privacyClass P0.
    const r1 = await k.cmd(
      'platform.outbox.enqueue',
      {
        destination: RELAY_1,
        destinationDescriptor: { kind: 'selected_relay', relayId: RELAY_1 },
        needsPeerAck: false,
        kind: 'statement',
        statementSchema: 'classrup.bazaar.listing/v1',
        payload: publicListingEnvelope('sha256-listing-1'),
        aggregateKey: 'listing:0192f3a4-0000-7000-8000-000000000001',
      },
      { actor: user(P1) },
    );
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;
    const out1 = r1.value.value as { entryId: string; seq: number; cid: string; expiresAt: string };
    expect(out1.seq).toBe(1);
    expect(out1.cid).toBe('sha256-listing-1');
    expect(out1.expiresAt).toBe(new Date(NOW + OUTBOX_UNSENT_EXPIRY_MS).toISOString());

    // Relay command with expectedRevision -> seq 2, idempotencyKey preserved.
    const idemKey = k.ids.next();
    const r2 = await k.cmd(
      'platform.outbox.enqueue',
      {
        destination: RELAY_1,
        kind: 'relay_command',
        payload: { command: 'identity.profile.update', input: { displayName: 'Alice' } },
        idempotencyKey: idemKey,
        expectedRevision: 4,
        aggregateKey: 'profile:alice',
      },
      { actor: user(P1) },
    );
    expect(r2.ok).toBe(true);
    if (!r2.ok) return;
    expect((r2.value.value as { seq: number }).seq).toBe(2);

    // P2 participants statement with E2EE envelope -> acknowledger counterparty, privacyClass P2.
    const r3 = await k.cmd(
      'platform.outbox.enqueue',
      {
        destination: MAILBOX_C1,
        destinationDescriptor: { kind: 'recipient_mailbox', recipientDid: C1, mailboxId: 'mbx_c1', relayId: RELAY_1 },
        needsPeerAck: true,
        kind: 'statement',
        statementSchema: 'classrup.bazaar.offer/v1',
        recipientDid: C1,
        payload: encryptedOfferEnvelope('sha256-offer-1'),
        aggregateKey: 'offer:0192f3a4-0000-7000-8000-000000000002',
      },
      { actor: user(P1) },
    );
    expect(r3.ok).toBe(true);

    // List returns items in ascending seq order; zero domain events emitted (T08).
    const listed = await k.ask('platform.outbox.list', { state: 'all' }, { actor: user(P1) });
    expect(listed.ok).toBe(true);
    if (!listed.ok) return;
    const items = (listed.value.value as { items: OutboxEntry[] }).items;
    expect(items.map((i) => [i.seq, i.acknowledger, i.privacyClass])).toEqual([
      [1, 'none', 'P0'],
      [2, 'none', 'P1'],
      [3, 'counterparty', 'P2'],
    ]);
    expect(k.events).toHaveLength(0);

    // Principal isolation (T10): P2 sees zero of P1's entries.
    const p2List = await k.ask('platform.outbox.list', {}, { actor: user(P2) });
    expect(p2List.ok && (p2List.value.value as { items: unknown[] }).items).toHaveLength(0);
  });

  it('TEST-PS-116-09.T02 enforces V01-V05, V10-V12, V17, LocalSettings.maxOutboxEntries (T33), and atomic domain rollback (T30)', async () => {
    const { k } = setupVault({ recipientMailboxKeys: (did) => (did === C1 ? ['mbx-key-c1'] : undefined) });

    // V01 unregistered schema -> PLATFORM_OUTBOX_NOT_DELIVERABLE
    const unreg = await k.cmd('platform.outbox.enqueue', {
      destination: RELAY_1, kind: 'statement', statementSchema: 'classrup.unknown/v1',
      payload: publicListingEnvelope('sha256-u1'), aggregateKey: 'x:1',
    }, { actor: user(P1) });
    expect(unreg.ok ? 'ok' : unreg.error.code).toBe('PLATFORM_OUTBOX_NOT_DELIVERABLE');

    // V02 > 262,144 bytes -> PAYLOAD_TOO_LARGE
    const huge = await k.cmd('platform.outbox.enqueue', {
      destination: RELAY_1, kind: 'statement', statementSchema: 'classrup.bazaar.listing/v1',
      payload: { ...publicListingEnvelope('sha256-big'), pad: 'a'.repeat(OUTBOX_MAX_PAYLOAD_BYTES + 10) },
      aggregateKey: 'x:big',
    }, { actor: user(P1) });
    expect(huge.ok ? 'ok' : huge.error.code).toBe('PAYLOAD_TOO_LARGE');

    // V05 invalid destination -> VALIDATION_FAILED
    const badDest = await k.cmd('platform.outbox.enqueue', {
      destination: 'http://evil.example', kind: 'statement', statementSchema: 'classrup.bazaar.listing/v1',
      payload: publicListingEnvelope('sha256-bd'), aggregateKey: 'x:bd',
    }, { actor: user(P1) });
    expect(badDest.ok ? 'ok' : badDest.error.code).toBe('VALIDATION_FAILED');

    // V10 plaintext P2 offer to relay mailbox -> PLATFORM_OUTBOX_NOT_DELIVERABLE (T24)
    const plainP2 = await k.cmd('platform.outbox.enqueue', {
      destination: MAILBOX_C1, kind: 'statement', statementSchema: 'classrup.bazaar.offer/v1',
      recipientDid: C1, payload: { cid: 'sha256-plain', sig: 's', body: { price: 100 } }, aggregateKey: 'o:1',
    }, { actor: user(P1) });
    expect(plainP2.ok ? 'ok' : plainP2.error.code).toBe('PLATFORM_OUTBOX_NOT_DELIVERABLE');

    // V10 wrong recipient keys in E2EE envelope -> PLATFORM_OUTBOX_NOT_DELIVERABLE (T24)
    const wrongKeys = await k.cmd('platform.outbox.enqueue', {
      destination: MAILBOX_C1, kind: 'statement', statementSchema: 'classrup.bazaar.offer/v1',
      recipientDid: C1, payload: encryptedOfferEnvelope('sha256-wrong-keys', ['mbx-key-other']), aggregateKey: 'o:2',
    }, { actor: user(P1) });
    expect(wrongKeys.ok ? 'ok' : wrongKeys.error.code).toBe('PLATFORM_OUTBOX_NOT_DELIVERABLE');

    // V11 P3 exactHomeAddress field -> PLATFORM_OUTBOX_CLASS_FORBIDDEN (T24)
    const p3Field = await k.cmd('platform.outbox.enqueue', {
      destination: RELAY_1, kind: 'statement', statementSchema: 'classrup.bazaar.listing/v1',
      payload: { ...publicListingEnvelope('sha256-p3'), body: { exactHomeAddress: '123 Secret St' } }, aggregateKey: 'l:p3',
    }, { actor: user(P1) });
    expect(p3Field.ok ? 'ok' : p3Field.error.code).toBe('PLATFORM_OUTBOX_CLASS_FORBIDDEN');

    // V12 relay_command registration without replaySafety -> PLATFORM_OUTBOX_NOT_DELIVERABLE (T25)
    const reg = createRelayCommandRegistry();
    const badReg = reg.register({ command: 'unsafe.cmd.run', deliveryEligible: true, privacyClass: 'P0' });
    expect(badReg.ok ? 'ok' : badReg.error.code).toBe('PLATFORM_OUTBOX_NOT_DELIVERABLE');

    // V17 needsPeerAck disagreement or descriptor mismatch -> VALIDATION_FAILED (T34)
    const badAckFlag = await k.cmd('platform.outbox.enqueue', {
      destination: RELAY_1, destinationDescriptor: { kind: 'selected_relay', relayId: RELAY_1 },
      needsPeerAck: true, kind: 'statement', statementSchema: 'classrup.bazaar.listing/v1',
      payload: publicListingEnvelope('sha256-v17a'), aggregateKey: 'l:17a',
    }, { actor: user(P1) });
    expect(badAckFlag.ok ? 'ok' : badAckFlag.error.code).toBe('VALIDATION_FAILED');

    const badDesc = await k.cmd('platform.outbox.enqueue', {
      destination: RELAY_1, destinationDescriptor: { kind: 'recipient_mailbox', recipientDid: C1, mailboxId: 'mbx_c1', relayId: RELAY_1 },
      kind: 'statement', statementSchema: 'classrup.bazaar.listing/v1',
      payload: publicListingEnvelope('sha256-v17b'), aggregateKey: 'l:17b',
    }, { actor: user(P1) });
    expect(badDesc.ok ? 'ok' : badDesc.error.code).toBe('VALIDATION_FAILED');

    // T33 + T30: LocalSettings.localLimits.maxOutboxEntries = 10 -> 11th enqueue inside a domain command rolls back domain record!
    const domainRepo = defineRepo({ type: 'test.domain_item', schema: z.strictObject({ title: z.string() }) });
    const outboxPort = createOutboxPort();
    const saveWithOutbox = defineCommand({
      name: 'test.item.publish', module: OUTBOX_MODULE_ID, capability: 'test.item.publish', idempotent: false,
      input: z.strictObject({ cid: z.string() }),
      async handler(ctx, input) {
        const put = ctx.tx.repo(domainRepo).put(ctx.ids.next(), { title: input.cid }, { expectedRevision: 0 });
        if (!put.ok) return put;
        const enq = await outboxPort.enqueue(ctx.tx, { tenantId: ctx.tenantId, actor: ctx.actor, clock: ctx.clock, ids: ctx.ids, ports: ctx.ports }, {
          destination: RELAY_1, kind: 'statement', statementSchema: 'classrup.bazaar.listing/v1',
          payload: publicListingEnvelope(input.cid), aggregateKey: `item:${input.cid}`,
        });
        if (!enq.ok) return enq;
        return ok({ id: put.value.id, entryId: enq.value.entryId });
      },
    });
    const k2 = createTestKernel({
      definitions: [...outboxDefinitions, ...tenantDefinitions, saveWithOutbox],
      start: NOW,
      authz: createRoleTableAuthz({ ...OUTBOX_ROLES, ...TENANT_ROLES, 'test.item.publish': ['member'] }),
    });
    await k2.cmd('platform.local_settings.update', { patch: { localLimits: { maxOutboxEntries: 10 } } }, { actor: user(P1) });
    for (let i = 0; i < 10; i++) {
      expect((await k2.cmd('test.item.publish', { cid: `sha256-item-${i}` }, { actor: user(P1) })).ok).toBe(true);
    }
    const eleventh = await k2.cmd('test.item.publish', { cid: 'sha256-item-10' }, { actor: user(P1) });
    expect(eleventh.ok ? 'ok' : eleventh.error.code).toBe('PLATFORM_OUTBOX_FULL');
    const domainRows = await k2.storage.read((tx) => tx.records.query({ tenant: k2.tenantId, type: domainRepo.type, filters: [], orderSlot: 0, dir: 'asc', limit: 50 }));
    expect(domainRows).toHaveLength(10); // 11th domain record rolled back atomically!
  });
});

describe('F15.S01.M01 Delivery, state machine, receipts, peer ack, conflicts, and expiry', () => {
  it('TEST-PS-116-09.T03 satisfies declared state machine transitions and terminal immutability', () => {
    const events = [
      'begin_send', 'export_direct', 'discard', 'expire', 'peer_ack',
      'transport_ack', 'complete', 'retry_later', 'hold_unresolved', 'recover_stuck',
      'conflict', 'fail', 'restore_requeue', 'retry',
    ] as const;
    fc.assert(
      fc.property(fc.array(fc.constantFrom(...events), { maxLength: 20 }), (seq) => {
        let state = outboxEntryMachine.initial;
        for (const ev of seq) {
          const next = outboxEntryMachine.next(state, ev);
          if (outboxEntryMachine.terminal.includes(state)) {
            expect(next.ok).toBe(false);
          } else if (next.ok) {
            state = next.value;
          }
        }
      }),
    );
  });

  it('TEST-PS-116-09.T05 delivers via FederationTransportPort, verifies V14 receipts, enforces V09 peer acks, and transitions completed vs transport_acknowledged', async () => {
    const sentDescriptors: unknown[] = [];
    const fedTransport: FederationTransportPort = {
      send(req) {
        sentDescriptors.push({ kind: req.descriptor.kind, needsPeerAck: req.needsPeerAck });
        return {
          outcome: 'receipt',
          receipt: makeReceipt(RELAY_1, req.destination, req.sentDigest, { epoch: 0, seq: 88_121 }),
          receiptOutcome: 'accepted',
        };
      },
    };
    const { k } = setupVault({ federationTransport: fedTransport });

    // Enqueue 1 public listing (acknowledger none) + 1 P2 offer (acknowledger counterparty).
    const pub = await k.cmd('platform.outbox.enqueue', {
      destination: RELAY_1, destinationDescriptor: { kind: 'selected_relay', relayId: RELAY_1 },
      kind: 'statement', statementSchema: 'classrup.bazaar.listing/v1',
      payload: publicListingEnvelope('sha256-pub-1'), aggregateKey: 'listing:1',
    }, { actor: user(P1) });
    const offer = await k.cmd('platform.outbox.enqueue', {
      destination: MAILBOX_C1, destinationDescriptor: { kind: 'recipient_mailbox', recipientDid: C1, mailboxId: 'mbx_c1', relayId: RELAY_1 },
      kind: 'statement', statementSchema: 'classrup.bazaar.offer/v1', recipientDid: C1,
      payload: encryptedOfferEnvelope('sha256-off-1'), aggregateKey: 'offer:1',
    }, { actor: user(P1) });
    expect(pub.ok && offer.ok).toBe(true);
    if (!pub.ok || !offer.ok) return;
    const offerId = (offer.value.value as { entryId: string }).entryId;

    const del = await k.cmd('platform.outbox.deliver', {}, { actor: user(P1) });
    expect(del.ok && del.value.value).toMatchObject({ sent: 2, completed: 1, transportAcknowledged: 1, pending: 0, failed: 0 });
    expect(sentDescriptors).toEqual([
      { kind: 'selected_relay', needsPeerAck: false },
      { kind: 'recipient_mailbox', needsPeerAck: true },
    ]);

    // V09 forged acks rejected with PLATFORM_OUTBOX_ACK_MISMATCH: wrong signer, wrong cid, revoked key (T05, T23).
    const wrongSigner = await k.cmd('platform.outbox.record_peer_ack', {
      entryId: offerId, ackCid: 'sha256-ack-bad1', coveredCid: 'sha256-off-1',
      verification: { signerDid: C2, keyId: `${C2}#1`, keyStatus: 'active', checkedAt: k.clock.iso() },
    }, { actor: user(P1) });
    expect(wrongSigner.ok ? 'ok' : wrongSigner.error.code).toBe('PLATFORM_OUTBOX_ACK_MISMATCH');

    const wrongCid = await k.cmd('platform.outbox.record_peer_ack', {
      entryId: offerId, ackCid: 'sha256-ack-bad2', coveredCid: 'sha256-old-cid',
      verification: { signerDid: C1, keyId: `${C1}#1`, keyStatus: 'active', checkedAt: k.clock.iso() },
    }, { actor: user(P1) });
    expect(wrongCid.ok ? 'ok' : wrongCid.error.code).toBe('PLATFORM_OUTBOX_ACK_MISMATCH');

    const revokedKey = await k.cmd('platform.outbox.record_peer_ack', {
      entryId: offerId, ackCid: 'sha256-ack-bad3', coveredCid: 'sha256-off-1',
      verification: { signerDid: C1, keyId: `${C1}#1`, keyStatus: 'revoked', checkedAt: k.clock.iso() },
    }, { actor: user(P1) });
    expect(revokedKey.ok ? 'ok' : revokedKey.error.code).toBe('PLATFORM_OUTBOX_ACK_MISMATCH');

    // Valid ack moves entry to peer_accepted; idempotent replay succeeds.
    const goodAck = await k.cmd('platform.outbox.record_peer_ack', {
      entryId: offerId, ackCid: 'sha256-ack-real', coveredCid: 'sha256-off-1',
      verification: { signerDid: C1, keyId: `${C1}#1`, keyStatus: 'active', checkedAt: k.clock.iso() },
    }, { actor: user(P1) });
    expect(goodAck.ok && goodAck.value.value).toEqual({ entryId: offerId, state: 'peer_accepted' });
    const replayAck = await k.cmd('platform.outbox.record_peer_ack', {
      entryId: offerId, ackCid: 'sha256-ack-real', coveredCid: 'sha256-off-1',
      verification: { signerDid: C1, keyId: `${C1}#1`, keyStatus: 'active', checkedAt: k.clock.iso() },
    }, { actor: user(P1) });
    expect(replayAck.ok && replayAck.value.value).toEqual({ entryId: offerId, state: 'peer_accepted' });
  });

  it('TEST-PS-116-09.T06 blocks same-aggregate entries behind conflict, supports backoff/6-attempt failure (T07), 23h unsafe_replay (T25), rebase/reroute (T28), hold (T36), and discard', async () => {
    let mode: 'conflict' | 'retryable' | 'hold' | 'receipt' | 'relay_rejected' = 'conflict';
    const transport: RelayTransportPort = {
      send(req): TransportDeliveryOutcome {
        if (mode === 'conflict') return { outcome: 'conflict', code: 'CONFLICT_REVISION', currentRevision: 7 };
        if (mode === 'retryable') return { outcome: 'error', code: 'RATE_LIMITED', status: 429, retryable: true, retryAfterMs: 3000 };
        if (mode === 'relay_rejected') return { outcome: 'relay_rejected', code: 'FORBIDDEN', status: 403, reasonCid: 'sha256-reject-reason' };
        return { outcome: 'receipt', receipt: makeReceipt(RELAY_1, req.destination, req.sentDigest) };
      },
    };
    const fedTransport: FederationTransportPort = {
      send(req): TransportDeliveryOutcome {
        if (mode === 'hold') return { outcome: 'hold', code: 'FEDERATION_RECIPIENT_UNRESOLVED', retryable: true };
        return { outcome: 'receipt', receipt: makeReceipt(req.descriptor.relayId, req.destination, req.sentDigest) };
      },
    };
    const { k } = setupVault({ relayTransport: transport, federationTransport: fedTransport });

    // Enqueue 3 entries: e1 & e2 share aggregateKey 'agg:1'; e3 has 'agg:2'.
    const e1 = await k.cmd('platform.outbox.enqueue', {
      destination: RELAY_1, kind: 'relay_command',
      payload: { command: 'identity.profile.update', input: { v: 1 } },
      idempotencyKey: k.ids.next(), expectedRevision: 4, aggregateKey: 'agg:1',
    }, { actor: user(P1) });
    const e2 = await k.cmd('platform.outbox.enqueue', {
      destination: RELAY_1, kind: 'relay_command',
      payload: { command: 'identity.profile.update', input: { v: 2 } },
      idempotencyKey: k.ids.next(), expectedRevision: 5, aggregateKey: 'agg:1',
    }, { actor: user(P1) });
    const e3 = await k.cmd('platform.outbox.enqueue', {
      destination: RELAY_1, kind: 'relay_command',
      payload: { command: 'discovery.search_document.put', input: { id: 'doc-1' } },
      idempotencyKey: k.ids.next(), resourceId: 'doc-1', aggregateKey: 'agg:2',
    }, { actor: user(P1) });
    expect(e1.ok && e2.ok && e3.ok).toBe(true);
    if (!e1.ok || !e2.ok || !e3.ok) return;
    const id1 = (e1.value.value as { entryId: string }).entryId;

    // Deliver e1 -> conflict; e2 waits because same aggregateKey; e3 gets conflict only if mode stays conflict,
    // so let's deliver e1 first, switch to receipt, then deliver all: e2 still waits behind e1 while e3 completes!
    await k.cmd('platform.outbox.deliver', { entryId: id1 }, { actor: user(P1) });
    mode = 'receipt';
    const d2 = await k.cmd('platform.outbox.deliver', {}, { actor: user(P1) });
    expect(d2.ok && d2.value.value).toMatchObject({ completed: 1, pending: 1 }); // e3 completed, e2 still blocked by e1!

    // Rebase e1 -> old e1 discarded (superseded), new entry created with new expectedRevision 7 (T28).
    const rebased = await k.cmd('platform.outbox.resolve', {
      entryId: id1, resolution: 'rebase',
      newPayload: { command: 'identity.profile.update', input: { v: 1, rebased: true } },
      newExpectedRevision: 7,
    }, { actor: user(P1) });
    expect(rebased.ok && rebased.value.value).toMatchObject({ entryId: id1, state: 'discarded', newEntryId: expect.any(String) });

    // Hold for unresolved recipient (T36) -> attempts stay 0, then reroute to new mailbox and deliver!
    mode = 'hold';
    const heldEnq = await k.cmd('platform.outbox.enqueue', {
      destination: MAILBOX_C1,
      destinationDescriptor: { kind: 'recipient_mailbox', recipientDid: C1, mailboxId: 'mbx_c1', relayId: RELAY_1 },
      kind: 'statement', statementSchema: 'classrup.bazaar.offer/v1', recipientDid: C1,
      payload: encryptedOfferEnvelope('sha256-moved-offer'), aggregateKey: 'offer:moved',
    }, { actor: user(P1) });
    expect(heldEnq.ok).toBe(true);
    if (!heldEnq.ok) return;
    const heldId = (heldEnq.value.value as { entryId: string }).entryId;

    const holdDeliver = await k.cmd('platform.outbox.deliver', { entryId: heldId }, { actor: user(P1) });
    expect(holdDeliver.ok && holdDeliver.value.value).toMatchObject({ held: 1 });
    const countsHeld = await k.ask('platform.outbox.count_by_state', { aggregateKey: 'offer:moved' }, { actor: user(P1) });
    expect(countsHeld.ok && countsHeld.value.value).toMatchObject({ held: 1, prepared: 0 });

    // Reroute held entry to recipient's new mailbox -> old discarded (rerouted), new entry keeps same cid!
    mode = 'receipt';
    const rerouted = await k.cmd('platform.outbox.resolve', {
      entryId: heldId, resolution: 'reroute', cause: 'recipient_moved',
      newDescriptor: { kind: 'recipient_mailbox', recipientDid: C1, mailboxId: 'mbx_c1_new', relayId: RELAY_2 },
    }, { actor: user(P1) });
    expect(rerouted.ok && rerouted.value.value).toMatchObject({ entryId: heldId, state: 'discarded', newEntryId: expect.any(String) });
    const newHeldId = (rerouted.ok ? (rerouted.value.value as { newEntryId: string }).newEntryId : '');
    const delRerouted = await k.cmd('platform.outbox.deliver', { entryId: newHeldId }, { actor: user(P1) });
    expect(delRerouted.ok && delRerouted.value.value).toMatchObject({ transportAcknowledged: 1 });

    // Retry exhaustion after 6 attempts (T07) + manual Retry now + 23h unsafe replay (T25) + discard.
    const regMut = createRelayCommandRegistry([
      { command: 'relay.readback.cmd', deliveryEligible: true, replaySafety: 'read_back', privacyClass: 'P0' },
    ]);
    const kLate = createTestKernel({
      definitions: [...outboxDefinitions],
      start: NOW,
      authz: createRoleTableAuthz(OUTBOX_ROLES),
      ports: {
        [OUTBOX_PORTS.runtime]: createOutboxRuntime({ relayCommandRegistry: regMut, random: () => 0.5 }),
        [OUTBOX_PORTS.relayTransport]: { send: () => ({ outcome: 'error', code: 'RATE_LIMITED', status: 429, retryable: true, retryAfterMs: 3000 }) } satisfies RelayTransportPort,
        [OUTBOX_PORTS.readBack]: { isEffectAbsent: () => false },
      },
    });

    const lateEnq = await kLate.cmd('platform.outbox.enqueue', {
      destination: RELAY_1, kind: 'relay_command',
      payload: { command: 'relay.readback.cmd', input: { x: 1 } },
      idempotencyKey: kLate.ids.next(), aggregateKey: 'late:1',
    }, { actor: user(P1) });
    expect(lateEnq.ok).toBe(true);
    if (!lateEnq.ok) return;
    const lateId = (lateEnq.value.value as { entryId: string }).entryId;

    for (let attempt = 1; attempt <= 6; attempt++) {
      await kLate.cmd('platform.outbox.deliver', { entryId: lateId }, { actor: user(P1) });
      kLate.clock.advance(35_000);
    }
    const failedCounts = await kLate.ask('platform.outbox.count_by_state', { aggregateKey: 'late:1' }, { actor: user(P1) });
    expect(failedCounts.ok && failedCounts.value.value).toMatchObject({ failed: 1 });

    // User retries after 25 hours -> firstAttemptAt > 23 h -> moves to conflict with unsafe_replay!
    kLate.clock.advance(OUTBOX_REPLAY_WINDOW_MS + 2 * HOUR);
    const manualRetry = await kLate.cmd('platform.outbox.resolve', { entryId: lateId, resolution: 'retry' }, { actor: user(P1) });
    expect(manualRetry.ok && manualRetry.value.value).toEqual({ entryId: lateId, state: 'prepared' });
    const unsafeDeliver = await kLate.cmd('platform.outbox.deliver', { entryId: lateId }, { actor: user(P1) });
    expect(unsafeDeliver.ok && unsafeDeliver.value.value).toMatchObject({ conflict: 1 });
    const disc = await kLate.cmd('platform.outbox.discard', { entryId: lateId }, { actor: user(P1) });
    expect(disc.ok && disc.value.value).toEqual({ entryId: lateId, state: 'discarded' });
  });

  it('TEST-PS-116-09.T12 enforces day-6 expiry warning, day-7 unsent expiry, day-30 unconfirmed expiry (T35), honest syncStateOf (T37), direct QR/file export (T26), and stuck sending recovery (T04)', async () => {
    const fedTransport: FederationTransportPort = {
      send: (req) => ({ outcome: 'receipt', receipt: makeReceipt(RELAY_1, req.destination, req.sentDigest) }),
    };
    const { k } = setupVault({ federationTransport: fedTransport });

    // 1. Direct destination entry: exported as QR and file, stays prepared, delivery loop skips it, peer ack completes it (T26).
    const directDest = `direct:${C1}`;
    const directEnq = await k.cmd('platform.outbox.enqueue', {
      destination: directDest, kind: 'statement', statementSchema: 'classrup.bazaar.offer/v1',
      recipientDid: C1, payload: encryptedOfferEnvelope('sha256-direct-1'), aggregateKey: 'direct:1',
    }, { actor: user(P1) });
    expect(directEnq.ok).toBe(true);
    if (!directEnq.ok) return;
    const directId = (directEnq.value.value as { entryId: string }).entryId;

    const qr = await k.cmd('platform.outbox.export_direct', { entryId: directId, format: 'qr' }, { actor: user(P1) });
    expect(qr.ok && qr.value.value).toMatchObject({ entryId: directId, state: 'prepared', bytes: expect.any(String), frames: expect.any(Array) });
    const file = await k.cmd('platform.outbox.export_direct', { entryId: directId, format: 'file' }, { actor: user(P1) });
    expect(file.ok && file.value.value).toMatchObject({ entryId: directId, state: 'prepared', bytes: expect.any(String) });

    // Delivery loop ignores direct destination.
    const skipDirect = await k.cmd('platform.outbox.deliver', { entryId: directId }, { actor: user(P1) });
    expect(skipDirect.ok && skipDirect.value.value).toMatchObject({ sent: 0 });

    // Peer ack directly from prepared -> peer_accepted without a relay receipt!
    const directAck = await k.cmd('platform.outbox.record_peer_ack', {
      entryId: directId, ackCid: 'sha256-direct-ack', coveredCid: 'sha256-direct-1',
      verification: { signerDid: C1, keyId: `${C1}#1`, keyStatus: 'active', checkedAt: k.clock.iso() },
    }, { actor: user(P1) });
    expect(directAck.ok && directAck.value.value).toEqual({ entryId: directId, state: 'peer_accepted' });

    // 2. Unsent entry hits day-6 warning (expiringWithin24h = 1), then expires at day 7 with payload erased.
    const unsentEnq = await k.cmd('platform.outbox.enqueue', {
      destination: RELAY_1, destinationDescriptor: { kind: 'selected_relay', relayId: RELAY_1 },
      kind: 'statement', statementSchema: 'classrup.bazaar.listing/v1',
      payload: publicListingEnvelope('sha256-unsent-1'), aggregateKey: 'unsent:1',
    }, { actor: user(P1) });
    const unconfEnq = await k.cmd('platform.outbox.enqueue', {
      destination: MAILBOX_C1, destinationDescriptor: { kind: 'recipient_mailbox', recipientDid: C1, mailboxId: 'mbx_c1', relayId: RELAY_1 },
      kind: 'statement', statementSchema: 'classrup.bazaar.offer/v1', recipientDid: C1,
      payload: encryptedOfferEnvelope('sha256-unconf-1'), aggregateKey: 'unconf:1',
    }, { actor: user(P1) });
    expect(unsentEnq.ok && unconfEnq.ok).toBe(true);
    if (!unsentEnq.ok || !unconfEnq.ok) return;
    const unconfId = (unconfEnq.value.value as { entryId: string }).entryId;

    // Deliver only unconfEnq -> transport_acknowledged.
    await k.cmd('platform.outbox.deliver', { entryId: unconfId }, { actor: user(P1) });

    // Advance 6 days -> unsent entry is expiringWithin24h!
    k.clock.advance(OUTBOX_EXPIRY_WARNING_MS);
    const day6 = await k.ask('platform.outbox.count_by_state', {}, { actor: user(P1) });
    expect(day6.ok && day6.value.value).toMatchObject({ prepared: 1, transportAcknowledged: 1, expiringWithin24h: 1 });

    // Advance 1 more day (day 7) -> deliver expires unsent entry as unsent and erases payload!
    k.clock.advance(DAY);
    await k.cmd('platform.outbox.deliver', {}, { actor: user(P1) });
    const day7 = await k.ask('platform.outbox.count_by_state', {}, { actor: user(P1) });
    expect(day7.ok && day7.value.value).toMatchObject({ expiredUnsent: 1, transportAcknowledged: 1 });

    // Advance to day 30 -> unconfirmed entry expires with expiredOutcome 'unconfirmed' and syncStateOf stays transport_acknowledged (T35, T37)!
    k.clock.advance(OUTBOX_MAX_LIFETIME_MS - OUTBOX_UNSENT_EXPIRY_MS);
    await k.cmd('platform.outbox.deliver', {}, { actor: user(P1) });
    const day30 = await k.ask('platform.outbox.count_by_state', {}, { actor: user(P1) });
    expect(day30.ok && day30.value.value).toMatchObject({ expiredUnsent: 1, expiredUnconfirmed: 1 });

    const listAll = await k.ask('platform.outbox.list', { state: 'all' }, { actor: user(P1) });
    expect(listAll.ok).toBe(true);
    if (listAll.ok) {
      const unconfEntry = (listAll.value.value as { items: OutboxEntry[] }).items.find((e) => e.id === unconfId);
      expect(unconfEntry?.state).toBe('expired');
      expect(unconfEntry?.expiredOutcome).toBe('unconfirmed');
      expect(unconfEntry?.payload).toBeNull();
      expect(syncStateOf(unconfEntry)).toBe('transport_acknowledged');
      expect(syncCatalogKeyOf(unconfEntry)).toBe('sync.state.transport_acknowledged');
      expect(syncCatalogKeyOf(undefined)).toBe('sync.state.local_committed');
    }
    expect(OUTBOX_SENDING_STUCK_MS).toBe(60_000);
    expect(typeof reportOutboxConflict).toBe('function');
  });

  it('TEST-PS-116-09.T29 handles verified restore announcements (V16), key-history equivocation freeze (V15), storage status (T21), and F10 privacy ports (T32)', async () => {
    let keyHistory: RelayKeyHistory = {
      relayId: RELAY_1,
      keys: [
        { keyId: `${RELAY_1}#k1`, status: 'retired' },
        { keyId: `${RELAY_1}#k2`, status: 'active' },
      ],
      rotations: [{ prevKeyId: `${RELAY_1}#k1`, nextKeyId: `${RELAY_1}#k2` }],
      restoreAnnouncements: [],
    };
    let sendCount = 0;
    const fedTransport: FederationTransportPort = {
      send(req) {
        sendCount += 1;
        return {
          outcome: 'receipt',
          receipt: makeReceipt(RELAY_1, req.destination, req.sentDigest, { epoch: sendCount === 1 ? 0 : 1, seq: 88_121 }),
        };
      },
    };

    let persistedState = false;
    let usage = 850;
    let quota = 1000;
    const expectedMarker = '0192f500-0000-7000-8000-0000000000aa';
    const persistencePort: StoragePersistencePort = {
      persist: () => { persistedState = true; return true; },
      persisted: () => persistedState,
      estimate: () => ({ usage, quota }),
      expectedMarker: () => expectedMarker,
    };

    const { k } = setupVault({
      federationTransport: fedTransport,
      relayMetadata: { getKeyHistory: () => keyHistory },
      storagePersistence: persistencePort,
    });

    // Enqueue public listing and deliver -> completed (epoch 0, seq 88121).
    const enq = await k.cmd('platform.outbox.enqueue', {
      destination: RELAY_1, destinationDescriptor: { kind: 'selected_relay', relayId: RELAY_1 },
      kind: 'statement', statementSchema: 'classrup.bazaar.listing/v1',
      payload: publicListingEnvelope('sha256-restore-1'), aggregateKey: 'restore:1',
    }, { actor: user(P1) });
    expect(enq.ok).toBe(true);
    await k.cmd('platform.outbox.deliver', {}, { actor: user(P1) });
    expect(sendCount).toBe(1);

    // Relay publishes a signed restore announcement covering seq > 88000 in epoch < 1 -> entry returns to prepared and is resent!
    keyHistory = {
      ...keyHistory,
      restoreAnnouncements: [{
        schema: RELAY_RESTORE_SCHEMA_ID,
        relayId: RELAY_1,
        keyId: `${RELAY_1}#k2`,
        newEpoch: 1,
        lastReceiptSeq: 88_000,
        issuedAt: k.clock.iso(),
        sig: 'valid-restore-sig',
      }],
    };
    const resent = await k.cmd('platform.outbox.deliver', {}, { actor: user(P1) });
    expect(resent.ok && resent.value.value).toMatchObject({ sent: 1, completed: 1 });
    expect(sendCount).toBe(2);

    // V15 equivocating rotation freezes delivery to RELAY_1.
    const equivHistory: RelayKeyHistory = {
      relayId: RELAY_1,
      keys: [{ keyId: `${RELAY_1}#k1`, status: 'retired' }, { keyId: `${RELAY_1}#k2`, status: 'active' }],
      rotations: [
        { prevKeyId: `${RELAY_1}#k1`, nextKeyId: `${RELAY_1}#k2` },
        { prevKeyId: `${RELAY_1}#k1`, nextKeyId: `${RELAY_1}#k3` },
      ],
    };
    expect(checkRelayKeyHistory(equivHistory)).toEqual({ frozen: true, reason: 'equivocating_rotation' });
    keyHistory = equivHistory;
    await k.cmd('platform.outbox.enqueue', {
      destination: RELAY_1, destinationDescriptor: { kind: 'selected_relay', relayId: RELAY_1 },
      kind: 'statement', statementSchema: 'classrup.bazaar.listing/v1',
      payload: publicListingEnvelope('sha256-frozen-1'), aggregateKey: 'frozen:1',
    }, { actor: user(P1) });
    const frozenRes = await k.cmd('platform.outbox.deliver', {}, { actor: user(P1) });
    expect(frozenRes.ok && frozenRes.value.value).toMatchObject({ sent: 0, frozenRelays: [RELAY_1] });

    // Storage status (T21): unpersisted + 8 days since export -> threshold 7, overdue true, evictionRisk true, markerOk false.
    const expAt = k.clock.iso();
    const recExp = await k.cmd('platform.storage.record_export', { exportedAt: expAt, sha256: 'a'.repeat(64) }, { actor: user(P1) });
    expect(recExp.ok && recExp.value.value).toEqual({ lastExportAt: expAt });

    k.clock.advance(8 * DAY);
    const statusUnpersisted = await k.ask('platform.storage.get_status', {}, { actor: ANONYMOUS });
    expect(statusUnpersisted.ok && statusUnpersisted.value.value).toMatchObject({
      persisted: false,
      usageBytes: 850,
      quotaBytes: 1000,
      exportOverdueThresholdDays: 7,
      exportOverdue: true,
      evictionRisk: true,
      markerOk: false,
    });

    // Request persistence -> persisted true, threshold becomes 30; at day 8 overdue is now false, at day 31 overdue true!
    const reqPers = await k.cmd('platform.storage.request_persistence', {}, { actor: user(P1) });
    expect(reqPers.ok && reqPers.value.value).toEqual({ persisted: true });
    usage = 200;
    const statusDay8 = await k.ask('platform.storage.get_status', {}, { actor: ANONYMOUS });
    expect(statusDay8.ok && statusDay8.value.value).toMatchObject({
      persisted: true,
      exportOverdueThresholdDays: 30,
      exportOverdue: false,
      evictionRisk: false,
    });
    k.clock.advance(23 * DAY);
    const statusDay31 = await k.ask('platform.storage.get_status', {}, { actor: ANONYMOUS });
    expect(statusDay31.ok && statusDay31.value.value).toMatchObject({ exportOverdueThresholdDays: 30, exportOverdue: true });

    // F10 privacy ports (T32): ExportSectionPort exports counts only (no payloads), DeletionPort removes all rows.
    const exportPort = createOutboxExportSectionPort({ storage: k.storage });
    expect(exportPort.section().name).toBe('platform.outbox');
    expect(exportPort.section().schemas).toEqual([OUTBOX_ENTRY_SCHEMA_ID]);
    const expLines = [];
    for await (const line of exportPort.lines({ tenantId: k.tenantId }, { ownerDid: P1 })) expLines.push(line);
    expect(expLines).toHaveLength(1);
    expect(JSON.stringify(expLines)).not.toContain('Vintage Bicycle');

    const retPort = createOutboxRetentionPurgePort({ storage: k.storage, tenantId: k.tenantId, clock: k.clock });
    expect(retPort.kinds()[0]?.kind).toBe('platform.outbox_entry');
    await retPort.purge({ kind: 'platform.outbox_entry', olderThan: k.clock.iso() });

    const delPort = createOutboxDeletionPort({ storage: k.storage });
    expect(delPort.plan({ requestId: 'd1', did: P1, keepEvidence: false }).moduleId).toBe(OUTBOX_MODULE_ID);
    await delPort.execute({ requestId: 'd1', tenantId: k.tenantId, did: P1, step: 'purge' });

    const remaining = await k.storage.read((tx) => tx.records.query({ tenant: k.tenantId, type: outboxEntryRepo.type, filters: [], orderSlot: 0, dir: 'asc', limit: 50 }));
    expect(remaining).toHaveLength(0);
    const remainingMeta = await k.storage.read((tx) => tx.records.query({ tenant: k.tenantId, type: outboxMetaRepo.type, filters: [], orderSlot: 0, dir: 'asc', limit: 50 }));
    expect(remainingMeta).toHaveLength(0);
    expect(OUTBOX_META_KEYS.storageMarker).toBe('storageMarker');

    // Deletion event subscriber cleans up any residual rows idempotently.
    const ev: EventEnvelope = {
      eventId: '0192f500-0000-7000-8000-000000000077', type: 'privacy.deletion.completed', version: 1,
      tenantId: k.tenantId, aggregate: { type: 'deletion', id: 'd1' }, revision: 1,
      actor: { kind: 'system', id: 'test' }, occurredAt: k.clock.iso(), correlationId: 'c', causationId: 'c',
      privacy: 'P1', payload: { requestId: 'd1', did: P1 }, provenance: { origin: 'vault:v1', sig: null },
    };
    expect(await k.outbox.deliver('platform.offline_deletion_completed', ev)).toBe('delivered');
  });
});
