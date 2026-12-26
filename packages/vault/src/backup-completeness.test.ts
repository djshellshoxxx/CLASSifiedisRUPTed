import { describe, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { createDeterministicIds, ok, type RepoDef } from '@classrup/kernel';
import { canonicalizeBytes, encodeBase64url, auditEntryRepo, auditPurgeBoundaryRepo, auditTailRepo } from '@classrup/security';
import { createIdentity } from '@classrup/identity';
import {
  listingRepo,
  negotiationRepo,
  offerIntakeQuarantineRepo,
  offerRepo,
  pricingQuarantineRepo,
  pricingStatementRepo,
  roundRepo,
} from '@classrup/bazaar';
import {
  chainObservationRepo,
  cryptoRequestRepo,
  currencyRepo,
  currencySeedRepo,
  dealRepo,
  paymentClaimRepo,
  statementBodyCid,
  verifyStatementSignature,
  type StoredStatementEnvelope,
} from '@classrup/commerce';
import { consent, consentCounterRepo, consentRepo } from '@classrup/comms';
import { listingQuarantineRepo } from '@classrup/discovery';
import { barterQuarantineRepo } from '@classrup/mutiny';
import { inApp, localNotificationBackupCodecs, preferences } from '@classrup/notify';
import { backupCodec, openVault, type BackupCodec } from './vault.ts';
import { verifyBackupRecovery } from './recovery-verify.ts';

const passphrase = 'pr257-backup-completeness-passphrase-2026';
const otherPassphrase = 'other-vault-completeness-passphrase-2026';

function owned<T, K extends string>(repo: RepoDef<T, K>, parties: (data: T) => readonly string[]): BackupCodec {
  return {
    ...backupCodec(repo),
    async restoreData(input: unknown, principal: string) {
      const data = repo.schema.parse(input);
      if (!parties(data).includes(principal)) throw new Error('Backup record belongs to another principal');
      return data;
    },
  };
}

const signed = (envelope: StoredStatementEnvelope) => {
  if (!verifyStatementSignature(envelope)) throw new Error('Invalid signature');
};
const signedAll = (envelopes: readonly (StoredStatementEnvelope | undefined)[]) => {
  for (const envelope of envelopes) if (envelope) signed(envelope);
};

const legacyCodecs: readonly BackupCodec[] = [
  ...localNotificationBackupCodecs(backupCodec),
  {
    ...backupCodec(listingRepo),
    async restoreData(input: unknown, principal: string) {
      const data = listingRepo.schema.parse(input);
      if (data.ownerId !== principal) throw new Error('Backup listing belongs to another principal');
      return data;
    },
  },
];

const pr252Codecs: readonly BackupCodec[] = [
  ...legacyCodecs,
  owned(offerRepo, offer => [offer.localRole === 'buyer' ? offer.buyerId : offer.sellerId]),
  owned(negotiationRepo, chain => [chain.localRole === 'buyer' ? chain.buyerId : chain.sellerId]),
  { ...backupCodec(roundRepo), recordId: input => roundRepo.schema.parse(input).statementCid },
  {
    ...backupCodec(pricingStatementRepo),
    recordId: input => pricingStatementRepo.schema.parse(input).envelope.cid,
    async validate(input: unknown) { signed(pricingStatementRepo.schema.parse(input).envelope); },
  },
  backupCodec(pricingQuarantineRepo),
  backupCodec(offerIntakeQuarantineRepo),
  backupCodec(listingQuarantineRepo),
  backupCodec(barterQuarantineRepo),
  {
    ...owned(dealRepo, deal => deal.parties.map(party => party.did)),
    recordId: input => dealRepo.schema.parse(input).id,
    async validate(input: unknown) {
      const deal = dealRepo.schema.parse(input);
      if (deal.signatureUnverifiableAfterPseudonymization) return;
      signedAll([deal.dealEnvelope, ...Object.values(deal.cancelEnvelopes ?? {}), ...Object.values(deal.completionEnvelopes ?? {})]);
    },
  },
  {
    ...owned(paymentClaimRepo, claim => [claim.payerId, claim.payeeId]),
    recordId: input => paymentClaimRepo.schema.parse(input).id,
    async validate(input: unknown) {
      const claim = paymentClaimRepo.schema.parse(input);
      if (claim.signatureUnverifiableAfterPseudonymization) return;
      signedAll([claim.claimEnvelope, claim.ackEnvelope, claim.disputeEnvelope]);
    },
  },
  {
    ...owned(cryptoRequestRepo, request => [request.payerId, request.payeeId]),
    recordId: input => cryptoRequestRepo.schema.parse(input).id,
    async validate(input: unknown) {
      const request = cryptoRequestRepo.schema.parse(input);
      signedAll([request.requestEnvelope, request.cancelEnvelope]);
    },
  },
  { ...backupCodec(chainObservationRepo), recordId: input => chainObservationRepo.schema.parse(input).id },
  backupCodec(currencyRepo),
  { ...backupCodec(currencySeedRepo), recordId: () => 'seed' },
  {
    ...backupCodec(consentRepo),
    recordId: input => consentRepo.schema.parse(input).statement.cid,
    async validate(input: unknown) {
      try { await consent.verifyConsentStatement(consentRepo.schema.parse(input).statement); }
      catch { throw new Error('Invalid signature'); }
    },
  },
  backupCodec(consentCounterRepo),
];

function codecFor(codecs: readonly BackupCodec[], type: string): BackupCodec {
  const found = codecs.find(item => item.type === type);
  if (!found) throw new Error(`Missing codec for ${type}`);
  return found;
}

async function signStatement(
  signer: { readonly principal: string; sign(bytes: Uint8Array): Promise<Uint8Array> },
  type: string,
  payload: unknown,
  createdAt: string,
  seq = 1,
  prev: string | null = null,
): Promise<StoredStatementEnvelope> {
  const body = { v: 1 as const, type, author: signer.principal, createdAt, seq, prev, payload };
  const cid = statementBodyCid(body);
  const sig = encodeBase64url(await signer.sign(canonicalizeBytes({ ...body, cid })));
  return { ...body, cid, sig };
}

describe('PR #257 vault backup and restore completeness', () => {
  it('roundtrips all PR #252/#256 record types across encrypted backup, clean-profile restore, and reopen while excluding audit purge boundary', async () => {
    const indexedDB = new IDBFactory();
    const peerCreated = await createIdentity(otherPassphrase);
    const peer = peerCreated.identity;
    const source = await openVault({ name: 'pr257-complete-source', indexedDB, codecs: pr252Codecs });
    const session = await source.create(passphrase);
    const me = session.principal;
    const now = Date.parse('2026-12-25T12:00:00.000Z');
    const at = new Date(now).toISOString();
    const later = new Date(now + 86_400_000).toISOString();
    const ids = createDeterministicIds({ seed: 25701, now: () => now });
    const vaultId = ids.next();
    const categoryId = ids.next();
    const listingId = ids.next();
    const offerId = ids.next();
    const negotiationId = ids.next();
    const dealId = ids.next();
    const claimId = ids.next();
    const requestId = ids.next();
    const observationId = ids.next();
    const currencyId = ids.next();
    const notificationId = ids.next();
    const streamId = 'thr:AAAAAAAAAAAAAAAAAAAAAA';
    const hash64 = 'a'.repeat(64);
    const cidA = `sha256-${'1'.repeat(64)}`;
    const cidB = `sha256-${'2'.repeat(64)}`;

    try {
      const offerEnv = await signStatement(peer, 'classrup.bazaar.offer/v1', { offerId, listingId }, at, 1, null);
      const roundEnv = await signStatement(session.identity, 'classrup.bazaar.negotiation_round/v1', { negotiationId, roundNo: 1 }, at, 1, null);
      const dealEnv = await signStatement(session.identity, 'classrup.commerce.deal/v1', { dealId }, at, 1, null);
      const claimEnv = await signStatement(peer, 'classrup.commerce.payment_claim/v1', { claimId, dealId }, at, 1, null);
      const reqEnv = await signStatement(session.identity, 'classrup.commerce.crypto_request/v1', { requestId, dealId }, at, 1, null);
      const consentStmt = await consent.signConsentStatement(session.identity, {
        signerDid: me,
        signerKeyId: me,
        subjectType: 'bazaar_offer',
        subjectRef: offerId,
        subjectRevision: 1,
        subjectRevisionHash: hash64,
        statementKey: 'consent.bazaar.offer.accept.v1',
        statementTextHash: hash64,
        signedAtClaim: at,
        kind: 'consent',
      });

      const entries: ReadonlyArray<{ readonly type: string; readonly id: string; readonly data: unknown }> = [
        {
          type: listingRepo.type,
          id: listingId,
          data: {
            ownerId: me,
            title: 'Complete backup camera',
            description: 'Persisted listing for backup completeness audit.',
            kind: 'sell',
            status: 'published',
            onHand: 1,
            categoryId,
            condition: 'good',
            tags: ['camera'],
            locale: 'en',
            regionCell: 'c2b2',
            value: { amount: '50000', currency: 'BTC' },
            barterOptIn: false,
            privateNotes: '',
            publicationCid: cidA,
            expiresAt: later,
          },
        },
        {
          type: offerRepo.type,
          id: offerId,
          data: {
            localRole: 'seller',
            listingId,
            listingCid: cidA,
            buyerId: peer.principal,
            sellerId: me,
            quantity: 1,
            amount: { amount: '40000', currency: 'BTC' },
            expiresAt: later,
            status: 'accepted',
            hiddenFromSeller: false,
            listingRevisionAtOffer: 1,
            listingTerms: { categoryId, condition: 'good', value: { amount: '50000', currency: 'BTC' } },
            listingChangedSinceOffer: false,
            listingUnavailable: false,
            offerCid: offerEnv.cid,
            subjectHash: hash64,
            streamId,
            paymentMethods: ['crypto'],
            asset: { kind: 'crypto', code: 'BTC', decimals: 8, chainId: 'bitcoin-mainnet' },
            replyMailboxes: [{ relayId: 'signed-file', mailboxId: me }],
            peerMailboxes: [{ relayId: 'signed-file', mailboxId: peer.principal }],
            consentCid: consentStmt.cid,
            dealId,
            createdAt: at,
            updatedAt: at,
          },
        },
        {
          type: negotiationRepo.type,
          id: negotiationId,
          data: {
            localRole: 'seller',
            listingId,
            buyerId: peer.principal,
            sellerId: me,
            rootOfferId: offerId,
            streamId,
            currency: 'BTC',
            quantity: 1,
            status: 'accepted',
            awaiting: peer.principal,
            lastRoundNo: 1,
            lastRoundCid: roundEnv.cid,
            listingRevision: 1,
            listingChangedSinceRound: false,
            closeOutcome: 'accepted',
            acceptanceConsentCid: consentStmt.cid,
            dealId,
            expiresAt: later,
            hardDeadline: later,
            createdAt: at,
            updatedAt: at,
          },
        },
        {
          type: roundRepo.type,
          id: roundEnv.cid,
          data: {
            negotiationId,
            roundNo: 1,
            proposerId: me,
            amount: { amount: '50000', currency: 'BTC' },
            quantity: 1,
            listingRevision: 1,
            claimedAt: at,
            expiresAt: later,
            prev: offerEnv.cid,
            statementCid: roundEnv.cid,
            subjectHash: hash64,
            createdAt: at,
          },
        },
        {
          type: pricingStatementRepo.type,
          id: offerEnv.cid,
          data: { subjectId: offerId, envelope: offerEnv },
        },
        {
          type: pricingQuarantineRepo.type,
          id: ids.next(),
          data: { cid: cidB, reason: 'signature_invalid', at },
        },
        {
          type: offerIntakeQuarantineRepo.type,
          id: ids.next(),
          data: { operation: 'bazaar.offer.receive', reason: 'VALIDATION_FAILED', refusedAt: at },
        },
        {
          type: listingQuarantineRepo.type,
          id: ids.next(),
          data: { operation: 'discovery.listing.retain', reason: 'VALIDATION_FAILED', refusedAt: at },
        },
        {
          type: barterQuarantineRepo.type,
          id: ids.next(),
          data: { operation: 'mutiny.want.retain', reason: 'VALIDATION_FAILED', refusedAt: at },
        },
        {
          type: dealRepo.type,
          id: dealId,
          data: {
            id: dealId,
            vaultId,
            contextRef: { type: 'bazaar_offer', id: offerId },
            contextCid: offerEnv.cid,
            parties: [
              { did: peer.principal, role: 'payer' },
              { did: me, role: 'payee' },
            ],
            recipients: [{ did: peer.principal, mailboxId: peer.principal }],
            openerRole: 'payee',
            obligations: [{
              obligationId: 'ob-1',
              payerId: peer.principal,
              payeeId: me,
              amount: { amount: '50000', currency: 'BTC' },
              purpose: 'goods',
              allowedMethods: ['crypto'],
              asset: { kind: 'crypto', code: 'BTC', decimals: 8, chainId: 'bitcoin-mainnet' },
            }],
            status: 'open',
            openCaseIds: [],
            disputeFlag: false,
            expiresAt: later,
            dealCid: dealEnv.cid,
            peerSync: { [peer.principal]: 'peer_accepted' },
            cancelSigners: [],
            dealEnvelope: dealEnv,
            lastActivityAt: at,
            revision: 1,
            createdAt: at,
            updatedAt: at,
          },
        },
        {
          type: paymentClaimRepo.type,
          id: claimId,
          data: {
            id: claimId,
            vaultId,
            dealId,
            obligationId: 'ob-1',
            contextRef: { type: 'bazaar_offer', id: offerId },
            method: 'crypto',
            amount: { amount: '50000', currency: 'BTC' },
            asset: { kind: 'crypto', code: 'BTC', decimals: 8, chainId: 'bitcoin-mainnet' },
            methodRef: { requestId, requestCid: reqEnv.cid },
            payerId: peer.principal,
            payeeId: me,
            claimedAt: at,
            receivedAt: at,
            txRef: 'b'.repeat(64),
            status: 'claimed',
            verification: { source: 'counterparty' },
            lastProgressAt: at,
            claimCid: claimEnv.cid,
            seq: 1,
            forkDetected: false,
            claimEnvelope: claimEnv,
            peerSync: 'peer_accepted',
            revision: 1,
          },
        },
        {
          type: cryptoRequestRepo.type,
          id: requestId,
          data: {
            id: requestId,
            vaultId,
            dealId,
            obligationId: 'ob-1',
            contextRef: { type: 'bazaar_offer', id: offerId },
            payeeId: me,
            payerId: peer.principal,
            chainId: 'bitcoin-mainnet',
            asset: 'BTC',
            assetDescriptor: { kind: 'crypto', code: 'BTC', decimals: 8, chainId: 'bitcoin-mainnet' },
            address: 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq',
            amount: { amount: '50000', currency: 'BTC' },
            coveredAmount: { amount: '0', currency: 'BTC' },
            claimIds: [claimId],
            origin: 'local',
            expiresAt: later,
            status: 'claimed',
            requestCid: reqEnv.cid,
            requestEnvelope: reqEnv,
            peerSync: 'peer_accepted',
            revision: 1,
            createdAt: at,
          },
        },
        {
          type: chainObservationRepo.type,
          id: observationId,
          data: {
            id: observationId,
            vaultId,
            requestId,
            claimId,
            chainId: 'bitcoin-mainnet',
            txid: 'b'.repeat(64),
            status: 'pending',
            matchResult: 'match',
            receivedAmount: { amount: '50000', currency: 'BTC' },
            confirmations: 1,
            requiredConfirmations: 6,
            finalityPolicy: 'btc-6-conf',
            verifierId: 'local-node',
            verifierTrust: 'user-node',
            observerRole: 'payee',
            checkedAt: at,
            lastTipSeen: 880000,
            lastProgressAt: at,
            reorgCount: 0,
            disagreement: false,
            revision: 1,
          },
        },
        {
          type: currencyRepo.type,
          id: currencyId,
          data: {
            code: 'BTC',
            kind: 'crypto',
            name: 'Bitcoin',
            decimals: 8,
            chainId: 'bitcoin-mainnet',
            status: 'active',
          },
        },
        {
          type: currencySeedRepo.type,
          id: 'seed',
          data: {
            version: '2026-12-01',
            digest: hash64,
            signerDid: me,
            sourceUrl: 'https://classrup.example/currencies.json',
          },
        },
        {
          type: consentRepo.type,
          id: consentStmt.cid,
          data: {
            statement: consentStmt,
            status: 'valid',
            clockSuspect: false,
            receivedAt: at,
            verifiedAt: at,
            provenance: { via: [] },
          },
        },
        {
          type: consentCounterRepo.type,
          id: me,
          data: { count: 1, startedAt: at },
        },
        {
          type: inApp.notificationRepo.type,
          id: notificationId,
          data: {
            userDid: me,
            category: 'offers',
            templateKey: 'offer.made',
            ref: { type: 'offer', id: offerId },
            count: 1,
            urgency: 'normal',
            muted: false,
            sourceEventIds: [ids.next()],
            status: 'unread',
            createdAt: at,
            updatedAt: at,
          },
        },
        {
          type: preferences.preferenceRepo.type,
          id: 'offers',
          data: {
            userDid: me,
            category: 'offers',
            inApp: true,
            email: false,
            push: false,
            inAppLocked: false,
            defaultsVersion: 1,
            mirrorSeq: 0,
            updatedAtClaim: at,
          },
        },
        {
          type: inApp.seenRepo.type,
          id: 'evt-1',
          data: { notificationId, at },
        },
        {
          type: inApp.dayRepo.type,
          id: '2026-12-25',
          data: { count: 1 },
        },
        {
          type: inApp.diagRepo.type,
          id: 'diag',
          data: { created: 1, collapsed: 0, read: 0, dropped: 0, hidden: 0, total: 1 },
        },
        {
          type: preferences.counterRepo.type,
          id: 'pref',
          data: { count: 1 },
        },
      ];

      const written = await session.storage.transaction(tx => {
        for (const entry of entries) {
          const codec = codecFor(pr252Codecs, entry.type);
          const parsed = codec.parse(entry.data);
          const putRes = tx.records.put({
            tenant: me,
            type: entry.type,
            id: entry.id,
            data: parsed,
            idx: codec.indexes(parsed),
            expectedRevision: 0,
            now,
          });
          if (!putRes.ok) return putRes;
        }
        // Audit purge boundary and audit log live in the isolated `audit:<principal>` tenant
        // and device backup status lives in `device:<principal>`; neither may enter or block backups.
        const auditTenant = `audit:${me}`;
        const boundaryPut = tx.records.put({
          tenant: auditTenant,
          type: auditPurgeBoundaryRepo.type,
          id: 'boundary',
          data: { id: 'boundary', seq: 10, entryHash: hash64 },
          idx: [null, null, null, null],
          expectedRevision: 0,
          now,
        });
        if (!boundaryPut.ok) return boundaryPut;
        const tailPut = tx.records.put({
          tenant: auditTenant,
          type: auditTailRepo.type,
          id: 'tail',
          data: { id: 'tail', seq: 11, entryHash: 'c'.repeat(64) },
          idx: [null, null, null, null],
          expectedRevision: 0,
          now,
        });
        if (!tailPut.ok) return tailPut;
        const devicePut = tx.records.put({
          tenant: `device:${me}`,
          type: 'pwa.backup_status',
          id: 'last',
          data: { at },
          idx: [null, null, null, null],
          expectedRevision: 0,
          now,
        });
        return devicePut.ok ? ok(undefined) : devicePut;
      });
      expect(written.ok).toBe(true);

      // Verify backup completeness reporting and explicit exclusion disclosures.
      const inspected = await session.backupInspection!();
      expect(inspected.records.recordCount).toBe(entries.length);
      expect(inspected.records.unsupportedRecordTypes).toEqual([]);
      expect(inspected.records.typeLimitExceeded).toBe(false);
      expect(inspected.records.recordLimitExceeded).toBe(false);
      expect(inspected.records.recordTypes.map(row => row.type)).toEqual(entries.map(entry => entry.type).sort());
      expect(inspected.records.recordTypes.map(row => row.type)).not.toContain(auditPurgeBoundaryRepo.type);
      expect(inspected.records.recordTypes.map(row => row.type)).not.toContain('pwa.backup_status');
      expect(inspected.records.excludedStores).toEqual(
        expect.arrayContaining(['blobs', 'blob_refs', 'outbox', 'inbox', 'idempotency', 'leases', 'dead_letter', 'sync_outbox']),
      );
      expect(inspected.attachments).toEqual({
        referencedBlobs: 0,
        missingBlobs: 0,
        excludedStoredReferences: 0,
        holderRows: 0,
        limitExceeded: false,
        holderAuthorityVerified: false,
        includedInV1Backup: false,
      });

      const backup = await session.exportBackup(passphrase);
      const verified = await verifyBackupRecovery(backup, passphrase, {
        codecs: pr252Codecs,
        expectedPrincipal: me,
      });
      expect(verified.recordCount).toBe(entries.length);
      expect(verified.recordTypes).not.toContain(auditPurgeBoundaryRepo.type);

      // If an audit purge boundary ever leaked into the principal tenant, coverage & export MUST fail closed.
      const leaked = await session.storage.transaction(tx => tx.records.put({
        tenant: me,
        type: auditPurgeBoundaryRepo.type,
        id: 'boundary',
        data: { id: 'boundary', seq: 10, entryHash: hash64 },
        idx: [null, null, null, null],
        expectedRevision: 0,
        now,
      }));
      expect(leaked.ok).toBe(true);
      expect((await session.backupCoverage()).unsupportedRecordTypes).toEqual([auditPurgeBoundaryRepo.type]);
      await expect(session.exportBackup(passphrase)).rejects.toThrow('unsupported record types');
      await session.lock();

      // Clean-profile restore -> lock -> reopen -> verify every record & index survived, and excluded tenants did not.
      const dest = await openVault({ name: 'pr257-complete-dest', indexedDB, codecs: pr252Codecs });
      const restored = await dest.restoreBackup(backup, passphrase);
      expect(restored.principal).toBe(me);
      await restored.lock();

      const reopened = await openVault({ name: 'pr257-complete-dest', indexedDB, codecs: pr252Codecs });
      const unlocked = await reopened.unlock(passphrase);
      try {
        expect(unlocked.principal).toBe(me);
        const coverage = await unlocked.backupCoverage();
        expect(coverage.recordCount).toBe(entries.length);
        expect(coverage.unsupportedRecordTypes).toEqual([]);

        for (const entry of entries) {
          const row = await unlocked.storage.read(tx => tx.records.get(me, entry.type, entry.id));
          expect(row, `missing restored record ${entry.type}/${entry.id}`).toBeDefined();
          expect(row?.data).toEqual(codecFor(pr252Codecs, entry.type).parse(entry.data));
        }

        // Verify rebuilt canonical indexes across new PR #252 types.
        const dealByStatus = await unlocked.storage.read(tx => tx.records.query({
          tenant: me, type: dealRepo.type,
          filters: [{ slot: dealRepo.slots.status, op: 'eq', value: 'open' }],
          orderSlot: 0, dir: 'asc', limit: 5,
        }));
        expect(dealByStatus.map(row => row.id)).toEqual([dealId]);

        const claimsByDeal = await unlocked.storage.read(tx => tx.records.query({
          tenant: me, type: paymentClaimRepo.type,
          filters: [{ slot: paymentClaimRepo.slots.dealId, op: 'eq', value: dealId }],
          orderSlot: 0, dir: 'asc', limit: 5,
        }));
        expect(claimsByDeal.map(row => row.id)).toEqual([claimId]);

        const reqByAddress = await unlocked.storage.read(tx => tx.records.query({
          tenant: me, type: cryptoRequestRepo.type,
          filters: [{ slot: cryptoRequestRepo.slots.dealId, op: 'eq', value: dealId }],
          orderSlot: 0, dir: 'asc', limit: 5,
        }));
        expect(reqByAddress.map(row => row.id)).toEqual([requestId]);

        const unreadNotifications = await unlocked.storage.read(tx => tx.records.query({
          tenant: me, type: inApp.notificationRepo.type,
          filters: [{ slot: inApp.notificationRepo.slots.status, op: 'eq', value: 'unread' }],
          orderSlot: 0, dir: 'asc', limit: 5,
        }));
        expect(unreadNotifications.map(row => row.id)).toEqual([notificationId]);

        // Excluded audit/device tenants must NOT exist in the clean restored profile.
        expect(await unlocked.storage.read(tx => tx.records.get(`audit:${me}`, auditPurgeBoundaryRepo.type, 'boundary'))).toBeUndefined();
        expect(await unlocked.storage.read(tx => tx.records.get(`audit:${me}`, auditEntryRepo.type, '1'))).toBeUndefined();
        expect(await unlocked.storage.read(tx => tx.records.get(`device:${me}`, 'pwa.backup_status', 'last'))).toBeUndefined();
      } finally {
        await unlocked.lock();
      }
    } finally {
      peer.lock();
    }
  }, 60000);

  it('restores legacy pre-PR #252 backups (without offer/payment codecs) cleanly under the full codec registry without discarding records', async () => {
    const indexedDB = new IDBFactory();
    const now = Date.parse('2026-11-01T00:00:00.000Z');
    const at = new Date(now).toISOString();
    const ids = createDeterministicIds({ seed: 25702, now: () => now });
    const listingId = ids.next();
    const categoryId = ids.next();

    const legacyVault = await openVault({ name: 'legacy-pre-252-source', indexedDB, codecs: legacyCodecs });
    const session = await legacyVault.create(passphrase);
    const principal = session.principal;
    const listingData = {
      ownerId: principal,
      title: 'Legacy shelf',
      description: 'Saved before offers and payment codecs existed.',
      kind: 'sell' as const,
      status: 'draft' as const,
      onHand: 1,
      categoryId,
      condition: 'good' as const,
      tags: [],
      locale: 'en',
      regionCell: 'c2b2',
      barterOptIn: false,
      privateNotes: '',
    };
    const prefData = {
      userDid: principal,
      category: 'cycles' as const,
      inApp: false,
      email: false,
      push: false,
      inAppLocked: false,
      defaultsVersion: 1,
      mirrorSeq: 0,
      updatedAtClaim: at,
    };

    const written = await session.storage.transaction(tx => {
      const a = tx.records.put({
        tenant: principal, type: listingRepo.type, id: listingId,
        data: listingData, idx: codecFor(legacyCodecs, listingRepo.type).indexes(listingData),
        expectedRevision: 0, now,
      });
      if (!a.ok) return a;
      return tx.records.put({
        tenant: principal, type: preferences.preferenceRepo.type, id: 'cycles',
        data: prefData, idx: codecFor(legacyCodecs, preferences.preferenceRepo.type).indexes(prefData),
        expectedRevision: 0, now,
      });
    });
    expect(written.ok).toBe(true);
    const legacyBackup = await session.exportBackup(passphrase);
    await session.lock();

    // Restore under the expanded PR #252 codec set.
    const dest = await openVault({ name: 'legacy-pre-252-dest', indexedDB, codecs: pr252Codecs });
    const restored = await dest.restoreBackup(legacyBackup, passphrase);
    expect(restored.principal).toBe(principal);
    await restored.lock();

    const reopened = await openVault({ name: 'legacy-pre-252-dest', indexedDB, codecs: pr252Codecs });
    const unlocked = await reopened.unlock(passphrase);
    try {
      const cov = await unlocked.backupCoverage();
      expect(cov.recordCount).toBe(2);
      expect(cov.unsupportedRecordTypes).toEqual([]);
      expect(cov.registeredRecordTypes).toContain(offerRepo.type);
      expect(cov.registeredRecordTypes).toContain(dealRepo.type);
      expect((await unlocked.storage.read(tx => tx.records.get(principal, listingRepo.type, listingId)))?.data).toEqual(listingData);
      expect((await unlocked.storage.read(tx => tx.records.get(principal, preferences.preferenceRepo.type, 'cycles')))?.data).toEqual(prefData);
    } finally {
      await unlocked.lock();
    }
  }, 60000);

  it('never replaces or corrupts an existing vault on failed restore and leaves an empty vault clean after an interrupted restore commit', async () => {
    const indexedDB = new IDBFactory();
    const now = Date.parse('2026-12-25T15:00:00.000Z');
    const ids = createDeterministicIds({ seed: 25703, now: () => now });
    const existingListingId = ids.next();
    const otherListingId = ids.next();
    const categoryId = ids.next();

    // Create existing vault with saved data.
    const existing = await openVault({ name: 'existing-protected', indexedDB, codecs: pr252Codecs });
    const existingSession = await existing.create(passphrase);
    const existingPrincipal = existingSession.principal;
    const message = new TextEncoder().encode('existing-vault-identity-canary');
    const existingSig = await existingSession.identity.sign(message);
    const existingListing = {
      ownerId: existingPrincipal,
      title: 'Existing vault heirloom',
      description: 'Must survive any rejected restore attempt untouched.',
      kind: 'sell' as const,
      status: 'draft' as const,
      onHand: 1,
      categoryId,
      condition: 'good' as const,
      tags: [],
      locale: 'en',
      regionCell: 'c2b2',
      barterOptIn: false,
      privateNotes: '',
    };
    const putExisting = await existingSession.storage.transaction(tx => tx.records.put({
      tenant: existingPrincipal, type: listingRepo.type, id: existingListingId,
      data: existingListing, idx: codecFor(pr252Codecs, listingRepo.type).indexes(existingListing),
      expectedRevision: 0, now,
    }));
    expect(putExisting.ok).toBe(true);
    await existingSession.lock();

    // Create a second independent vault and export its valid backup.
    const other = await openVault({ name: 'other-source', indexedDB, codecs: pr252Codecs });
    const otherSession = await other.create(otherPassphrase);
    const otherPrincipal = otherSession.principal;
    const otherListing = { ...existingListing, ownerId: otherPrincipal, title: 'Other vault item' };
    const putOther = await otherSession.storage.transaction(tx => tx.records.put({
      tenant: otherPrincipal, type: listingRepo.type, id: otherListingId,
      data: otherListing, idx: codecFor(pr252Codecs, listingRepo.type).indexes(otherListing),
      expectedRevision: 0, now,
    }));
    expect(putOther.ok).toBe(true);
    const otherBackup = await otherSession.exportBackup(otherPassphrase);
    await otherSession.lock();

    // Attempting restore onto the already-initialized vault MUST fail closed before modifying anything.
    const target = await openVault({ name: 'existing-protected', indexedDB, codecs: pr252Codecs });
    try {
      await expect(target.restoreBackup(otherBackup, otherPassphrase)).rejects.toThrow('Restore requires a new empty vault');
      await expect(target.restoreBackup({ format: 'corrupt' }, passphrase)).rejects.toThrow('Restore requires a new empty vault');
      await expect(target.restoreBackup(otherBackup, 'wrong passphrase of valid length')).rejects.toThrow('Restore requires a new empty vault');
    } finally {
      await target.close();
    }

    // Reopen existing vault and verify identity + records are 100% untouched.
    const verifyExisting = await openVault({ name: 'existing-protected', indexedDB, codecs: pr252Codecs });
    const unlockedExisting = await verifyExisting.unlock(passphrase);
    try {
      expect(unlockedExisting.principal).toBe(existingPrincipal);
      expect(await unlockedExisting.identity.sign(message)).toEqual(existingSig);
      expect((await unlockedExisting.storage.read(tx => tx.records.get(existingPrincipal, listingRepo.type, existingListingId)))?.data).toEqual(existingListing);
      expect(await unlockedExisting.storage.read(tx => tx.records.get(otherPrincipal, listingRepo.type, otherListingId))).toBeUndefined();
    } finally {
      await unlockedExisting.lock();
    }

    // Interrupted commit on an empty encrypted IndexedDB vault must leave it uninitialized and cleanly restorable.
    const interruptedVault = await openVault({ name: 'interrupted-empty', indexedDB, codecs: pr252Codecs });
    const encryptSpy = vi.spyOn(crypto.subtle, 'encrypt').mockRejectedValueOnce(new Error('injected restore encryption failure'));
    try {
      await expect(interruptedVault.restoreBackup(otherBackup, otherPassphrase)).rejects.toThrow('injected restore encryption failure');
      expect(await interruptedVault.isInitialized()).toBe(false);
    } finally {
      encryptSpy.mockRestore();
      await interruptedVault.close();
    }

    const cleanRetry = await openVault({ name: 'interrupted-empty', indexedDB, codecs: pr252Codecs });
    expect(await cleanRetry.isInitialized()).toBe(false);
    const recovered = await cleanRetry.restoreBackup(otherBackup, otherPassphrase);
    try {
      expect(recovered.principal).toBe(otherPrincipal);
      expect((await recovered.storage.read(tx => tx.records.get(otherPrincipal, listingRepo.type, otherListingId)))?.data).toEqual(otherListing);
    } finally {
      await recovered.lock();
    }
  }, 60000);
});
