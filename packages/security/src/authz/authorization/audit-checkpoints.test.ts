// Signed checkpoint, purge boundary and held checkpoint behaviour of the PS-126 audit log
// (docs/protocol/AUDIT_EVIDENCE.md sections 3 and 5).
import { DatabaseSync } from 'node:sqlite';
import {
  collectingSink,
  createBus,
  createMemoryStorage,
  createRegistry,
  defineCommand,
  ok,
  z,
  type AppError,
  type Result,
  type WriteScope,
} from '@classrup/kernel';
import { createDeterministicIds, createFakeClock } from '@classrup/kernel/testing';
import { describe, expect, it } from 'vitest';
import { didFromPublicKey, ed25519GetPublicKey } from '../../cryptography/index.ts';
import {
  AUDIT_GENESIS_PREV_HASH,
  auditAnchorRepo,
  auditAnchorSchema,
  auditAnchorStatementSchema,
  auditEntryRepo,
  auditPurgeBoundaryRepo,
  auditTailRepo,
  computeAuditAnchorSigningBytes,
  computeAuditEntryHash,
  createAuditService,
  SECURITY_CLASSIFICATION_MAPS,
  SECURITY_SQL_MIGRATIONS,
  signAuditAnchorStatement,
  verifyAuditAnchorSignature,
  verifyAuditChain,
  type AuditAnchor,
  type AuditAnchorStatement,
  type AuditEntry,
  type AuditService,
  type VerifyChainResult,
} from './index.ts';

const DAY_MS = 86_400_000;
const PUBLISHED_AT = '2026-12-10T10:00:00.000Z';

function makeSigner(seedByte: number): { readonly signerDid: string; readonly privateKey: Uint8Array } {
  const privateKey = new Uint8Array(32).fill(seedByte);
  return { signerDid: didFromPublicKey(ed25519GetPublicKey(privateKey)), privateKey };
}

const RELAY = makeSigner(1);
const ROGUE = makeSigner(2);
const SUCCESSOR = makeSigner(3);
const PEPPER = 'audit-checkpoint-test';
const PIN = { expectedSignerDid: RELAY.signerDid };
const fakeHash = (digit: string): string => digit.repeat(64);

function makeEntries(count: number): AuditEntry[] {
  const out: AuditEntry[] = [];
  let prevHash = AUDIT_GENESIS_PREV_HASH;
  for (let seq = 1; seq <= count; seq += 1) {
    const base = {
      id: `aud_${seq}`,
      seq,
      occurredAt: PUBLISHED_AT,
      recordedAt: PUBLISHED_AT,
      actorKey: fakeHash('a'),
      capability: 'security.roleassignment.assign',
      outcome: 'allow' as const,
      coalescedCount: 1,
      prevHash,
    };
    prevHash = computeAuditEntryHash(base);
    out.push({ ...base, entryHash: prevHash });
  }
  return out;
}

type StatementFields = Pick<AuditAnchorStatement, 'seqFrom' | 'seqTo' | 'rootHash' | 'prevAnchorHash' | 'purgeBoundary'>;

function makeStatement(fields: StatementFields, signer = RELAY): AuditAnchorStatement {
  return signAuditAnchorStatement(
    {
      schema: 'classrup.security.audit_anchor/v1',
      id: `anc_${fields.seqFrom}_${fields.seqTo}_test`,
      ...fields,
      publishedAt: PUBLISHED_AT,
      signerDid: signer.signerDid,
    },
    signer.privateKey,
  );
}

function toStored(statement: AuditAnchorStatement): AuditAnchor {
  const { schema: _schema, ...rest } = statement;
  return { ...rest, statementId: statement.id };
}

function toStatement(anchor: AuditAnchor): Omit<AuditAnchorStatement, 'signature'> {
  const { statementId, signature: _signature, ...rest } = anchor;
  return { ...rest, id: statementId, schema: 'classrup.security.audit_anchor/v1' };
}

/** Checkpoint over [seqFrom, seqTo] whose hashes come from the given entries. */
function checkpoint(entries: readonly AuditEntry[], seqFrom: number, seqTo: number, over: Partial<StatementFields> = {}, signer = RELAY): AuditAnchor {
  return toStored(
    makeStatement(
      {
        seqFrom,
        seqTo,
        rootHash: entries[seqTo - 1]!.entryHash,
        ...(seqFrom > 1 ? { prevAnchorHash: entries[seqFrom - 2]!.entryHash } : {}),
        ...over,
      },
      signer,
    ),
  );
}

const boundaryAt = (entries: readonly AuditEntry[], seq: number) => ({ seq, entryHash: entries[seq - 1]!.entryHash });

function createStore(options: { readonly signer?: ReturnType<typeof makeSigner> | null } = {}) {
  const clock = createFakeClock(PUBLISHED_AT);
  const ids = createDeterministicIds({ seed: 7, now: () => clock.now() });
  const storage = createMemoryStorage();
  const signer = options.signer === undefined ? RELAY : options.signer;
  const audit = createAuditService({
    pepper: PEPPER,
    clock,
    nextId: () => ids.next(),
    ...(signer ? { anchorSigner: signer } : {}),
  });
  let runner: ((tx: WriteScope) => Result<unknown, AppError>) | undefined;
  const registry = createRegistry();
  registry.add(
    defineCommand({
      name: 'security.test.run_tx',
      module: 'F16.S01.M01',
      capability: 'security.roleassignment.assign',
      input: z.strictObject({}),
      idempotent: false,
      surface: 'both',
      handler: async (ctx) => runner!(ctx.tx),
    }),
  );
  const bus = createBus({ registry, storage, clock, ids, authz: { authorize: () => ({ allow: true }) }, eventSink: collectingSink() });

  const run = async <T>(fn: (tx: WriteScope) => Result<T, AppError>): Promise<T> => {
    runner = fn;
    const res = await bus.dispatch({ actor: { kind: 'system', id: 'system', roles: ['admin'] }, tenantId: 'default', origin: 'local' }, 'security.test.run_tx', {});
    if (!res.ok) throw new Error(`transaction failed: ${JSON.stringify(res.error)}`);
    return res.value.value as T;
  };

  /** `ageDays` is how long ago the rows were recorded. `occurredAt` defaults to that time. */
  const append = async (
    count: number,
    over: { readonly actor?: string; readonly ageDays?: number; readonly occurredAt?: string } = {},
  ): Promise<AuditEntry[]> => {
    const now = clock.now();
    clock.set(now - (over.ageDays ?? 0) * DAY_MS);
    const appended = await run((tx) => {
      const out: AuditEntry[] = [];
      for (let i = 0; i < count; i += 1) {
        const res = audit.appendEntry(tx, {
          actorIdentifier: over.actor ?? 'actor-a',
          capability: 'vault.item.write',
          outcome: 'allow',
          ...(over.occurredAt !== undefined ? { occurredAt: over.occurredAt } : {}),
        });
        if (!res.ok) return res;
        out.push(res.value);
      }
      return ok(out);
    });
    clock.set(now);
    return appended;
  };
  const publish = (): Promise<AuditAnchor | undefined> => run((tx) => audit.maybePublishAnchor(tx, { force: true }));
  const verify = (opts?: Parameters<AuditService['verifyStoredChain']>[1]): Promise<VerifyChainResult> => run((tx) => audit.verifyStoredChain(tx, opts));
  const purge = () => run((tx) => audit.enforceRetention(tx, { retentionDays: 365 }));
  const boundary = () => run((tx) => ok(tx.repo(auditPurgeBoundaryRepo).get('boundary')?.data));
  const setBoundary = (value: { readonly seq: number; readonly entryHash: string }) =>
    run((tx) => {
      const repo = tx.repo(auditPurgeBoundaryRepo);
      return repo.put('boundary', { id: 'boundary', ...value }, { expectedRevision: repo.get('boundary')?.revision ?? 0 });
    });
  const removeEntries = (match: (entry: AuditEntry) => boolean) =>
    run((tx) => {
      const repo = tx.repo(auditEntryRepo);
      const page = repo.query({ orderBy: 'seq', limit: 500 });
      if (!page.ok) return page;
      for (const rec of page.value.items) {
        if (!match(rec.data)) continue;
        const res = repo.remove(rec.id, { expectedRevision: rec.revision });
        if (!res.ok) return res;
      }
      return ok(undefined);
    });
  const putAnchor = (anchor: AuditAnchor) => run((tx) => tx.repo(auditAnchorRepo).put(anchor.id, anchor, { expectedRevision: 0 }));

  return { audit, clock, run, append, publish, verify, purge, boundary, setBoundary, removeEntries, putAnchor };
}

/** Entries 1..10 with checkpoints 1..5 and 6..10. */
async function createTwoCheckpointStore() {
  const s = createStore();
  const first = await s.append(5);
  const cp1 = (await s.publish())!;
  const second = await s.append(5);
  const cp2 = (await s.publish())!;
  return { ...s, entries: [...first, ...second], cp1, cp2 };
}

/** Entries 1..5 are past retention, 6..10 are recent; checkpoint 1..3 exists before the purge. */
async function createPurgedStore() {
  const s = createStore();
  const old = await s.append(3, { ageDays: 400 });
  await s.publish();
  old.push(...(await s.append(2, { ageDays: 400 })));
  const recent = await s.append(5);
  const purged = await s.purge();
  return { ...s, entries: [...old, ...recent], purged };
}

describe('checkpoint statement encoding', () => {
  const plain: Omit<AuditAnchorStatement, 'signature'> = {
    schema: 'classrup.security.audit_anchor/v1',
    id: 'anc_golden_0001',
    seqFrom: 6,
    seqTo: 10,
    rootHash: fakeHash('b'),
    prevAnchorHash: fakeHash('c'),
    publishedAt: PUBLISHED_AT,
    signerDid: RELAY.signerDid,
  };

  it('keeps the signed bytes and signature of a statement without a purge boundary', () => {
    expect(new TextDecoder().decode(computeAuditAnchorSigningBytes(plain))).toBe(
      `{"id":"anc_golden_0001","prevAnchorHash":"${fakeHash('c')}","publishedAt":"${PUBLISHED_AT}","rootHash":"${fakeHash('b')}",` +
        `"schema":"classrup.security.audit_anchor/v1","seqFrom":6,"seqTo":10,"signerDid":"${RELAY.signerDid}"}`,
    );
    const golden = '20nDCCvnggEQ7vOEw5iLTgmq38Do5Vt_T1kXBfczvSS2OJFSiRGMF39kwFXInCrFcgP8Q7hvABGRXnRnRBzbDw';
    expect(signAuditAnchorStatement(plain, RELAY.privateKey).signature).toBe(golden);
    expect(verifyAuditAnchorSignature({ ...plain, signature: golden }, PIN)).toBe(true);
  });

  it('covers the purge boundary with the signature when it is present', () => {
    const purgeBoundary = { seq: 4, entryHash: fakeHash('d') };
    const signed = signAuditAnchorStatement({ ...plain, purgeBoundary }, RELAY.privateKey);
    expect(new TextDecoder().decode(computeAuditAnchorSigningBytes(signed))).toContain(`"purgeBoundary":{"entryHash":"${fakeHash('d')}","seq":4}`);
    expect(auditAnchorStatementSchema.parse(signed)).toEqual(signed);
    expect(auditAnchorSchema.parse(toStored(signed)).purgeBoundary).toEqual(purgeBoundary);
    expect(verifyAuditAnchorSignature(signed, PIN)).toBe(true);
    expect(verifyAuditAnchorSignature({ ...signed, purgeBoundary: { ...purgeBoundary, seq: 5 } }, PIN)).toBe(false);
    const { purgeBoundary: _dropped, ...without } = signed;
    expect(verifyAuditAnchorSignature(without, PIN)).toBe(false);
    expect(auditAnchorStatementSchema.safeParse({ ...signed, purgeBoundary: { ...purgeBoundary, extra: 1 } }).success).toBe(false);
    // DIV-06: synthetic did:key strings matching regex length but not valid Ed25519 multicodec base58btc must be rejected.
    const syntheticNonDecodableDid = 'did:key:z6MkiY62766b1L4v9Q8L3k4x5B6c7D8e9F1g2H3j4K5m6N7';
    expect(auditAnchorStatementSchema.safeParse({ ...signed, signerDid: syntheticNonDecodableDid }).success).toBe(false);
  });

  it('adds the boundary columns to the canonical schema and the classification map', () => {
    const db = new DatabaseSync(':memory:');
    try {
      for (const m of SECURITY_SQL_MIGRATIONS) db.exec(m.sql);
      const columns = db.prepare('PRAGMA table_info(security_audit_anchor)').all().map((c) => c['name']);
      expect(columns).toEqual(expect.arrayContaining(['purge_boundary_seq', 'purge_boundary_entry_hash']));
    } finally {
      db.close();
    }
    expect(SECURITY_CLASSIFICATION_MAPS.AuditAnchor.purgeBoundary).toBe('PU');
  });
});

describe('range verification against checkpoints', () => {
  it('ignores roots of checkpoints that end above seqTo', async () => {
    const s = await createTwoCheckpointStore();
    const upTo5 = await s.verify({ seqTo: 5 });
    expect(upTo5).toMatchObject({ status: 'ok', verifiedCount: 5, seqFrom: 1, seqTo: 5, anchorsVerified: 1 });
    expect(upTo5.residualWindow).toBeUndefined();
    // Row 6 and 7 are only covered by a checkpoint whose root lies outside the range.
    expect(await s.verify({ seqTo: 7 })).toMatchObject({ status: 'ok', residualWindow: { seqFrom: 6, seqTo: 7, count: 2 } });
  });

  it('accepts a checkpoint straddling seqFrom and compares its root', async () => {
    const s = await createTwoCheckpointStore();
    expect(await s.verify({ seqFrom: 3 })).toMatchObject({ status: 'ok', verifiedCount: 8, seqFrom: 3, seqTo: 10, anchorsVerified: 2 });
    expect(await s.verify({ seqFrom: 7, seqTo: 8 })).toMatchObject({
      status: 'ok',
      verifiedCount: 2,
      anchorsVerified: 0,
      residualWindow: { seqFrom: 7, seqTo: 8, count: 2 },
    });
    const wrongRoot = checkpoint(s.entries, 1, 5, { rootHash: fakeHash('e') });
    const linked = checkpoint(s.entries, 6, 10, { prevAnchorHash: fakeHash('e') });
    expect(verifyAuditChain(s.entries, { ...PIN, seqFrom: 3, anchors: [wrongRoot, linked] })).toMatchObject({ status: 'broken', reason: 'anchor_root_mismatch', breakAtSeq: 5 });
    // One below the range: compared with the first record's prevHash.
    expect(verifyAuditChain(s.entries, { ...PIN, seqFrom: 6, anchors: [wrongRoot, linked] })).toMatchObject({ status: 'broken', reason: 'anchor_root_mismatch', breakAtSeq: 5 });
  });

  it('validates linkage and signatures of checkpoints outside the range', () => {
    const entries = makeEntries(10);
    const cp1 = checkpoint(entries, 1, 5);
    const unlinked = checkpoint(entries, 6, 10, { prevAnchorHash: fakeHash('e') });
    expect(verifyAuditChain(entries, { ...PIN, seqTo: 5, anchors: [cp1, unlinked] })).toMatchObject({ status: 'broken', reason: 'anchor_chain_mismatch' });
    const rogue = checkpoint(entries, 6, 10, {}, ROGUE);
    expect(verifyAuditChain(entries, { ...PIN, seqTo: 5, anchors: [cp1, rogue] })).toMatchObject({ status: 'broken', reason: 'anchor_signature_invalid' });
  });

  it('still detects truncation when the log does not fill the requested range', () => {
    const entries = makeEntries(10);
    const anchors = [checkpoint(entries, 1, 5), checkpoint(entries, 6, 10)];
    expect(verifyAuditChain(entries.slice(0, 7), { ...PIN, seqTo: 9, anchors })).toMatchObject({ status: 'broken', reason: 'tail_truncated_before_anchor' });
    expect(verifyAuditChain(entries.slice(0, 7), { ...PIN, anchors })).toMatchObject({ status: 'broken', reason: 'tail_truncated_before_anchor' });
  });

  it('reports truncation that checkpoints prove, also when it lies outside the requested range', async () => {
    const entries = makeEntries(10);
    const anchors = [checkpoint(entries, 1, 5), checkpoint(entries, 6, 10)];
    expect(verifyAuditChain(entries.slice(0, 5), { ...PIN, seqTo: 5, anchors })).toMatchObject({ status: 'broken', reason: 'tail_truncated_before_anchor', breakAtSeq: 10 });
    expect(verifyAuditChain(entries.slice(5), { ...PIN, seqFrom: 8, anchors })).toMatchObject({ status: 'broken', reason: 'prefix_truncated', breakAtSeq: 1 });

    const s = await createTwoCheckpointStore();
    await s.removeEntries((e) => e.seq > 7);
    expect(await s.verify({ seqTo: 5 })).toMatchObject({ status: 'broken', reason: 'tail_truncated_before_anchor' });
    const purged = await createPurgedStore();
    await purged.publish();
    await purged.removeEntries(() => true);
    expect(await purged.verify({ seqTo: 4 })).toMatchObject({ status: 'broken', reason: 'tail_truncated_before_anchor' });
  });

  it('reports a gap at the end of the range instead of a shorter ok range', () => {
    const entries = makeEntries(10).filter((e) => e.seq !== 5);
    expect(verifyAuditChain(entries, { seqTo: 5 })).toMatchObject({ status: 'broken', reason: 'sequence_gap', breakAtSeq: 6 });
  });

  it('reports an empty range above the log as empty', async () => {
    const s = await createTwoCheckpointStore();
    expect(await s.verify({ seqFrom: 50 })).toMatchObject({ status: 'empty', verifiedCount: 0 });
  });
});

describe('checkpoint list rules', () => {
  const entries = makeEntries(10);
  const cp1 = checkpoint(entries, 1, 5);
  const cp2 = checkpoint(entries, 6, 10);
  const check = (anchors: readonly AuditAnchor[]) => verifyAuditChain(entries, { ...PIN, anchors });

  it('accepts a contiguous list', () => {
    expect(check([cp2, cp1])).toMatchObject({ status: 'ok', anchorsVerified: 2 });
  });

  it('reports a dropped first checkpoint', async () => {
    expect(check([cp2])).toMatchObject({ status: 'broken', reason: 'anchor_prefix_missing', breakAtSeq: 10 });
    const s = await createTwoCheckpointStore();
    await s.run((tx) => tx.repo(auditAnchorRepo).remove(s.cp1.id, { expectedRevision: 1 }));
    expect(await s.verify()).toMatchObject({ status: 'broken', reason: 'anchor_prefix_missing' });
    expect(await s.verify({ seqFrom: 7 })).toMatchObject({ status: 'broken', reason: 'anchor_prefix_missing' });
  });

  it('reports a gap and a duplicate', () => {
    const afterGap = checkpoint(entries, 8, 10, { prevAnchorHash: cp1.rootHash });
    expect(check([cp1, afterGap])).toMatchObject({ status: 'broken', reason: 'anchor_sequence_gap', breakAtSeq: 10 });
    const overlapping = checkpoint(entries, 4, 10, { prevAnchorHash: cp1.rootHash });
    expect(check([cp1, overlapping])).toMatchObject({ status: 'broken', reason: 'anchor_sequence_gap' });
    expect(check([cp1, { ...cp1, id: 'anc_1_5_copy', statementId: 'anc_1_5_copy' }, cp2])).toMatchObject({ status: 'broken', reason: 'anchor_duplicate', breakAtSeq: 5 });
  });

  it('reports an inverted range and an emptied log', () => {
    expect(check([checkpoint(entries, 6, 5)])).toMatchObject({ status: 'broken', reason: 'invalid_anchor_range', breakAtSeq: 5 });
    expect(verifyAuditChain([], { ...PIN, anchors: [cp1, cp2] })).toMatchObject({ status: 'broken', reason: 'tail_truncated_before_anchor', breakAtSeq: 10 });
  });

  it('ties prevAnchorHash of the first checkpoint to its seqFrom', () => {
    expect(check([checkpoint(entries, 1, 5, { prevAnchorHash: fakeHash('e') })])).toMatchObject({ status: 'broken', reason: 'anchor_chain_mismatch' });
    expect(check([checkpoint(entries, 6, 10, { prevAnchorHash: undefined })])).toMatchObject({ status: 'broken', reason: 'anchor_chain_mismatch' });
  });

  it('rejects an inconsistent purge boundary', () => {
    const at = (purgeBoundary: { readonly seq: number; readonly entryHash: string }) => check([checkpoint(entries, 1, 10, { purgeBoundary })]);
    expect(at(boundaryAt(entries, 4))).toMatchObject({ status: 'ok', verifiedCount: 10 });
    expect(at(boundaryAt(entries, 10))).toMatchObject({ status: 'broken', reason: 'purge_boundary_invalid', breakAtSeq: 10 });
    expect(at({ seq: 4, entryHash: fakeHash('e') })).toMatchObject({ status: 'broken', reason: 'purge_boundary_invalid' });
  });

  it('rejects a purge boundary that moves backwards', () => {
    const first = checkpoint(entries, 1, 5, { purgeBoundary: boundaryAt(entries, 4) });
    const second = checkpoint(entries, 6, 10, { purgeBoundary: boundaryAt(entries, 2) });
    // Row 4 is below the range, so only the first checkpoint contradicts the second.
    const contradicting = checkpoint(entries, 6, 10, { purgeBoundary: { seq: 4, entryHash: fakeHash('e') } });
    expect(verifyAuditChain(entries, { ...PIN, seqFrom: 7, anchors: [first, contradicting] })).toMatchObject({ status: 'broken', reason: 'purge_boundary_invalid', breakAtSeq: 10 });
    expect(check([first, second])).toMatchObject({ status: 'broken', reason: 'purge_boundary_invalid', breakAtSeq: 10 });
  });
});

describe('purge boundary', () => {
  it('is recorded by retention, reported as unsigned, then trusted once a checkpoint states it', async () => {
    const s = await createPurgedStore();
    expect(s.purged).toEqual({ purgedCount: 5, skippedLegalHold: false });
    expect(await s.boundary()).toEqual({ id: 'boundary', ...boundaryAt(s.entries, 5) });
    expect(await s.verify()).toMatchObject({ status: 'broken', reason: 'purge_boundary_unsigned', breakAtSeq: 5 });

    const signed = (await s.publish())!;
    expect(signed).toMatchObject({ seqFrom: 4, seqTo: 10, purgeBoundary: boundaryAt(s.entries, 5) });
    const result = await s.verify();
    expect(result).toMatchObject({ status: 'ok', verifiedCount: 5, seqFrom: 6, seqTo: 10, purgeBoundary: boundaryAt(s.entries, 5), survivorsBelowBoundary: 0 });
    expect(result.externallyAnchoredThrough).toBeUndefined();
    expect(await s.verify({ verifyAnchors: false })).toMatchObject({ status: 'ok', verifiedCount: 5 });
    expect(await s.verify({ seqFrom: 3, seqTo: 8 })).toMatchObject({ status: 'ok', seqFrom: 6, seqTo: 8 });
    expect(await s.verify({ seqFrom: 8 })).toMatchObject({ status: 'ok', seqFrom: 8, verifiedCount: 3 });
    expect(await s.verify({ seqTo: 4 })).toMatchObject({ status: 'empty', verifiedCount: 0 });
  });

  it('does not take the root of a signed checkpoint for proof of a purge', async () => {
    const s = createStore();
    const entries = await s.append(5, { ageDays: 400 });
    await s.publish();
    await s.append(3);
    await s.purge();
    expect(await s.verify()).toMatchObject({ status: 'broken', reason: 'purge_boundary_unsigned', breakAtSeq: 5 });
    expect(await s.publish()).toMatchObject({ seqFrom: 6, purgeBoundary: boundaryAt(entries, 5) });
    expect(await s.verify()).toMatchObject({ status: 'ok', verifiedCount: 3, seqFrom: 6, purgeBoundary: boundaryAt(entries, 5), anchorsVerified: 2 });
  });

  it('catches deletion up to a signed checkpoint by someone who can write to the store but holds no key', () => {
    const entries = makeEntries(10);
    const cp1 = checkpoint(entries, 1, 5);
    const cp2 = checkpoint(entries, 6, 10, { prevAnchorHash: cp1.rootHash });
    for (const [seq, rest] of [[5, entries.slice(5)], [10, []]] as const) {
      const claim = { purgeBoundary: boundaryAt(entries, seq), anchors: [cp1, cp2] };
      expect(verifyAuditChain(rest, { ...PIN, ...claim })).toMatchObject({ status: 'broken', reason: 'purge_boundary_unsigned', breakAtSeq: seq });
    }
  });

  it('detects tampering and truncation next to the boundary', async () => {
    const s = await createPurgedStore();
    await s.publish();
    await s.removeEntries((e) => e.seq === 6);
    expect(await s.verify()).toMatchObject({ status: 'broken', reason: 'prefix_truncated', breakAtSeq: 6 });
    await s.removeEntries(() => true);
    expect(await s.verify()).toMatchObject({ status: 'broken', reason: 'tail_truncated_before_anchor' });
  });

  it('uses the signed boundary when the local record is missing or behind', async () => {
    const s = await createPurgedStore();
    await s.publish();
    await s.setBoundary(boundaryAt(s.entries, 2));
    expect(await s.verify()).toMatchObject({ status: 'ok', seqFrom: 6 });
    await s.run((tx) => tx.repo(auditPurgeBoundaryRepo).remove('boundary', { expectedRevision: 2 }));
    expect(await s.verify()).toMatchObject({ status: 'ok', seqFrom: 6 });
  });

  it('rejects a local record that contradicts the signed boundary', async () => {
    const s = await createPurgedStore();
    await s.publish();
    await s.setBoundary({ seq: 5, entryHash: fakeHash('e') });
    expect(await s.verify()).toMatchObject({ status: 'broken', reason: 'purge_boundary_invalid', breakAtSeq: 5 });
  });

  it('needs a new signature after every purge that moves the boundary', async () => {
    const s = await createPurgedStore();
    await s.publish();
    s.clock.advance(366 * DAY_MS);
    await s.append(2);
    await s.purge();
    expect(await s.boundary()).toMatchObject({ seq: 10 });
    // Boundary 10 is the root of the signed checkpoint 4..10, which does not state the purge.
    expect(await s.verify()).toMatchObject({ status: 'broken', reason: 'purge_boundary_unsigned', breakAtSeq: 10 });
    await s.publish();
    expect(await s.verify()).toMatchObject({ status: 'ok', seqFrom: 11, verifiedCount: 2 });
    s.clock.advance(366 * DAY_MS);
    await s.append(1);
    await s.purge();
    expect(await s.verify()).toMatchObject({ status: 'broken', reason: 'purge_boundary_unsigned', breakAtSeq: 12 });
    await s.publish();
    expect(await s.verify()).toMatchObject({ status: 'ok', seqFrom: 13, verifiedCount: 1 });
  });

  it('counts retention from recordedAt, so a caller cannot move the boundary with occurredAt', async () => {
    const s = createStore();
    const dayFromNow = (days: number) => new Date(s.clock.now() + days * DAY_MS).toISOString();
    const old = await s.append(1, { ageDays: 400, occurredAt: dayFromNow(1000) });
    await s.append(3);
    await s.append(1, { occurredAt: dayFromNow(-400) });
    expect(await s.purge()).toEqual({ purgedCount: 1, skippedLegalHold: false });
    expect(await s.boundary()).toMatchObject(boundaryAt(old, 1));
    await s.publish();
    expect(await s.verify()).toMatchObject({ status: 'ok', seqFrom: 2, seqTo: 5, verifiedCount: 4 });
  });

  it('keeps held and newer rows below the boundary and verifies them individually', async () => {
    const s = createStore();
    await s.run((tx) => s.audit.placeLegalHold(tx, 'held-actor', 'hold-1'));
    await s.append(1, { ageDays: 400 });
    await s.append(1, { ageDays: 400, actor: 'held-actor' });
    await s.append(1);
    const boundaryRow = (await s.append(1, { ageDays: 400 }))[0]!;
    await s.append(2);
    expect(await s.purge()).toEqual({ purgedCount: 2, skippedLegalHold: true });
    await s.publish();
    expect(await s.verify()).toMatchObject({ status: 'ok', verifiedCount: 2, seqFrom: 5, seqTo: 6, survivorsBelowBoundary: 2 });
    expect(await s.verify({ seqFrom: 3 })).toMatchObject({ status: 'ok', survivorsBelowBoundary: 1 });

    expect(await s.verify({ seqTo: 2 })).toMatchObject({ status: 'empty', survivorsBelowBoundary: 1 });

    // Releasing the hold purges a row below the boundary; the boundary stays.
    await s.run((tx) => s.audit.releaseLegalHold(tx, 'held-actor'));
    expect(await s.purge()).toMatchObject({ purgedCount: 1 });
    expect(await s.boundary()).toEqual({ id: 'boundary', seq: 4, entryHash: boundaryRow.entryHash });
    expect(await s.verify()).toMatchObject({ status: 'ok', survivorsBelowBoundary: 1 });

    await s.run((tx) => {
      const repo = tx.repo(auditEntryRepo);
      const page = repo.query({ orderBy: 'seq', limit: 1 });
      if (!page.ok) return page;
      const rec = page.value.items[0]!;
      return repo.put(rec.id, { ...rec.data, outcome: 'deny' }, { expectedRevision: rec.revision });
    });
    expect(await s.verify()).toMatchObject({ status: 'broken', reason: 'entry_hash_mismatch', breakAtSeq: 3 });
  });

  it('rejects duplicated, reordered, relinked and rewritten survivors', () => {
    const entries = makeEntries(10);
    const anchors = [checkpoint(entries, 1, 10, { purgeBoundary: boundaryAt(entries, 6) })];
    const check = (...survivors: readonly AuditEntry[]) => verifyAuditChain([...survivors, ...entries.slice(6)], { ...PIN, anchors });
    const rehashed = (entry: AuditEntry, over: Partial<AuditEntry>): AuditEntry => {
      const { entryHash: _old, ...base } = { ...entry, ...over };
      return { ...base, entryHash: computeAuditEntryHash(base) };
    };
    const [first, , third, fourth] = entries as [AuditEntry, AuditEntry, AuditEntry, AuditEntry];

    expect(check(first, third, fourth)).toMatchObject({ status: 'ok', survivorsBelowBoundary: 3 });
    expect(check(third, rehashed(third, { id: 'aud_copy' }))).toMatchObject({ status: 'broken', reason: 'duplicate_or_out_of_order_seq', breakAtSeq: 3 });
    expect(check(fourth, third)).toMatchObject({ status: 'broken', reason: 'duplicate_or_out_of_order_seq', breakAtSeq: 3 });
    expect(check(rehashed(third, { outcome: 'deny' }), fourth)).toMatchObject({ status: 'broken', reason: 'prev_hash_mismatch', breakAtSeq: 4 });
    expect(check(rehashed(first, { prevHash: fakeHash('e') }))).toMatchObject({ status: 'broken', reason: 'prev_hash_mismatch', breakAtSeq: 1 });
  });

  it('compares survivors with held checkpoints without claiming an external anchor for them', () => {
    const entries = makeEntries(10);
    const anchors = [checkpoint(entries, 1, 10, { purgeBoundary: boundaryAt(entries, 6) })];
    const rows = [entries[2]!, ...entries.slice(6)];
    const heldAt3 = (rootHash: string) => makeStatement({ seqFrom: 1, seqTo: 3, rootHash });
    const match = verifyAuditChain(rows, { ...PIN, anchors, heldAnchors: [heldAt3(entries[2]!.entryHash)] });
    expect(match.status).toBe('ok');
    expect('externallyAnchoredThrough' in match).toBe(false);
    expect(verifyAuditChain(rows, { ...PIN, anchors, heldAnchors: [heldAt3(fakeHash('e'))] })).toMatchObject({ status: 'broken', reason: 'history_rewritten', breakAtSeq: 3 });
  });

  it('compares held rows with the signed checkpoint that ends at one of them', () => {
    const entries = makeEntries(10);
    const cp1 = checkpoint(entries, 1, 3);
    const cp2 = checkpoint(entries, 4, 10, { purgeBoundary: boundaryAt(entries, 5) });
    const run = (kept: readonly AuditEntry[]) => verifyAuditChain([...kept, ...entries.slice(5)], { ...PIN, anchors: [cp1, cp2] });
    expect(run(entries.slice(0, 3))).toMatchObject({ status: 'ok', survivorsBelowBoundary: 3, anchorsVerified: 1 });
    let prevHash = AUDIT_GENESIS_PREV_HASH;
    const rewritten = entries.slice(0, 3).map((entry) => {
      const base = { ...entry, outcome: 'deny' as const, prevHash };
      prevHash = computeAuditEntryHash(base);
      return { ...base, entryHash: prevHash };
    });
    expect(run(rewritten)).toMatchObject({ status: 'broken', reason: 'anchor_root_mismatch', breakAtSeq: 3 });
  });

  it('compares held rows with an earlier signed purge boundary', () => {
    const entries = makeEntries(10);
    const cp1 = checkpoint(entries, 1, 4, { purgeBoundary: { seq: 2, entryHash: fakeHash('e') } });
    const cp2 = checkpoint(entries, 5, 10, { purgeBoundary: boundaryAt(entries, 6) });
    expect(verifyAuditChain([entries[1]!, ...entries.slice(6)], { ...PIN, anchors: [cp1, cp2] })).toMatchObject({ status: 'broken', reason: 'purge_boundary_invalid', breakAtSeq: 4 });
  });

  it('repeats the last signed boundary in a checkpoint over rows that are all purged', async () => {
    const s = await createPurgedStore();
    await s.publish();
    await s.append(1, { ageDays: 0 });
    s.clock.advance(366 * DAY_MS);
    await s.purge();
    expect(await s.boundary()).toMatchObject({ seq: 11 });
    expect(await s.publish()).toMatchObject({ seqTo: 11, purgeBoundary: boundaryAt(s.entries, 5) });
    await s.setBoundary({ seq: 2, entryHash: s.entries[1]!.entryHash });
    await s.append(1);
    // The lost record costs rows 6..11 their excuse, but the signed list stays sound and the next purge repairs it.
    expect(await s.publish()).toMatchObject({ seqTo: 12, purgeBoundary: boundaryAt(s.entries, 5) });
    expect(await s.verify()).toMatchObject({ status: 'broken' });
    s.clock.advance(366 * DAY_MS);
    await s.append(1);
    await s.purge();
    await s.publish();
    expect(await s.verify()).toMatchObject({ status: 'ok', seqFrom: 13 });
  });

  it('keeps the signed boundary in later checkpoints when the local record was lost or set back', async () => {
    for (const local of [undefined, 2, 5]) {
      const s = await createPurgedStore();
      await s.publish();
      if (local === undefined) await s.run((tx) => tx.repo(auditPurgeBoundaryRepo).remove('boundary', { expectedRevision: 1 }));
      else await s.setBoundary({ ...boundaryAt(s.entries, local), ...(local === 5 ? { entryHash: fakeHash('e') } : {}) });
      await s.append(1);
      expect((await s.publish())!.purgeBoundary).toEqual(boundaryAt(s.entries, 5));
    }
  });

  it('does not copy the boundary of a forged checkpoint into the next signed one', async () => {
    for (const forge of [
      (a: AuditAnchor): AuditAnchor => ({ ...a, signature: 'unsigned-local-anchor-placeholder' }),
      (a: AuditAnchor): AuditAnchor => toStored(signAuditAnchorStatement({ ...toStatement(a), signerDid: ROGUE.signerDid }, ROGUE.privateKey)),
    ]) {
      const s = createStore();
      const entries = await s.append(6);
      await s.putAnchor(forge(checkpoint(entries, 1, 6, { purgeBoundary: boundaryAt(entries, 4) })));
      await s.append(1);
      expect((await s.publish())!.purgeBoundary).toBeUndefined();
    }
  });

  it('is never supplied by a forged checkpoint', async () => {
    const entries = makeEntries(10);
    const rest = entries.slice(5);
    const over = { purgeBoundary: boundaryAt(entries, 5) };
    const signed = checkpoint(entries, 1, 10, over);
    const unsigned: AuditAnchor = { ...signed, signature: 'unsigned-local-anchor-placeholder' };
    const rogue = checkpoint(entries, 1, 10, over, ROGUE);
    const claim = { purgeBoundary: boundaryAt(entries, 5) };

    expect(verifyAuditChain(rest, { ...PIN, anchors: [signed] })).toMatchObject({ status: 'ok', seqFrom: 6 });
    for (const forged of [unsigned, rogue, { ...signed, signature: rogue.signature }]) {
      expect(verifyAuditChain(rest, { ...PIN, anchors: [forged] })).toMatchObject({ status: 'broken', reason: 'prefix_truncated' });
      expect(verifyAuditChain(rest, { ...PIN, ...claim, anchors: [forged] })).toMatchObject({ status: 'broken', reason: 'purge_boundary_unsigned' });
      expect(verifyAuditChain(rest, { ...PIN, ...claim, anchors: [forged], verifyAnchorSignatures: false })).toMatchObject({ status: 'broken', reason: 'purge_boundary_unsigned' });
    }
    // A valid signature proves nothing about a purge unless the caller pins the signer.
    expect(verifyAuditChain(rest, { ...claim, anchors: [rogue] })).toMatchObject({ status: 'broken', reason: 'purge_boundary_unsigned' });
    expect(verifyAuditChain(rest, { ...claim, anchors: [unsigned], allowUnsignedLocalAnchors: true })).toMatchObject({ status: 'ok', seqFrom: 6 });

    const s = await createPurgedStore();
    await s.putAnchor({ ...checkpoint(s.entries, 4, 10, { purgeBoundary: boundaryAt(s.entries, 5) }), signature: 'unsigned-local-anchor-placeholder' });
    expect(await s.verify()).toMatchObject({ status: 'broken', reason: 'purge_boundary_unsigned' });
    expect(await s.verify({ allowUnsignedLocalAnchors: false })).toMatchObject({ status: 'broken', reason: 'purge_boundary_unsigned' });
  });

  it('needs an authentic checkpoint also when the checkpoint list itself is not verified', async () => {
    const s = createStore();
    const entries = await s.append(6);
    const covering = checkpoint(entries, 1, 3);
    await s.putAnchor({ ...covering, signature: 'unsigned-local-anchor-placeholder' });
    await s.removeEntries((e) => e.seq <= 3);
    await s.setBoundary(boundaryAt(entries, 3));
    expect(await s.verify({ verifyAnchors: false })).toMatchObject({ status: 'broken', reason: 'purge_boundary_unsigned' });

    const outOfRange = createStore();
    await outOfRange.append(6);
    await outOfRange.putAnchor(checkpoint(entries, 1, 3, { purgeBoundary: boundaryAt(entries, 3) }));
    await outOfRange.removeEntries((e) => e.seq <= 3);
    expect(await outOfRange.verify({ verifyAnchors: false })).toMatchObject({ status: 'broken', reason: 'prefix_truncated' });
  });

  it('is ignored when the caller sets the start of the chain', () => {
    const entries = makeEntries(10);
    const start = { seqFrom: 6, expectedPrevHash: entries[4]!.entryHash };
    expect(verifyAuditChain(entries.slice(5), { ...start, purgeBoundary: { seq: 3, entryHash: fakeHash('e') } })).toMatchObject({ status: 'ok', seqFrom: 6, verifiedCount: 5 });
  });

  it('works for a store without a signer only when unsigned checkpoints are allowed', async () => {
    const s = createStore({ signer: null });
    await s.append(4, { ageDays: 400 });
    await s.append(2);
    await s.purge();
    await s.publish();
    expect(await s.verify()).toMatchObject({ status: 'broken', reason: 'purge_boundary_unsigned' });
    expect(await s.verify({ allowUnsignedLocalAnchors: true })).toMatchObject({ status: 'ok', seqFrom: 5, verifiedCount: 2 });
  });
});

describe('sequence continuity across purges', () => {
  it('continues seq and prevHash after a purge that removes every entry', async () => {
    const s = createStore();
    const old = await s.append(3, { ageDays: 400 });
    await s.publish();
    old.push(...(await s.append(2, { ageDays: 400 })));
    expect((await s.purge()).purgedCount).toBe(5);
    // purgeBoundary must lie below seqTo, so the checkpoint over the purged rows cannot state it; the next one can.
    const covering = (await s.publish())!;
    expect(covering).toMatchObject({ seqFrom: 4, seqTo: 5, rootHash: old[4]!.entryHash });
    expect(covering.purgeBoundary).toBeUndefined();
    expect(await s.verify()).toMatchObject({ status: 'broken', reason: 'purge_boundary_unsigned', breakAtSeq: 5 });

    const next = (await s.append(1))[0]!;
    expect(next).toMatchObject({ seq: 6, prevHash: old[4]!.entryHash });
    expect(await s.publish()).toMatchObject({ seqFrom: 6, seqTo: 6, purgeBoundary: boundaryAt(old, 5) });
    expect(await s.verify()).toMatchObject({ status: 'ok', seqFrom: 6, verifiedCount: 1 });
  });

  it('restores a missing tail record before purging the last entry', async () => {
    const s = createStore();
    const old = await s.append(2, { ageDays: 400 });
    await s.run((tx) => tx.repo(auditTailRepo).remove('tail', { expectedRevision: 2 }));
    await s.purge();
    expect((await s.append(1))[0]).toMatchObject({ seq: 3, prevHash: old[1]!.entryHash });
  });

  it('removes the checkpoints on vault erase, so that a new log in the same store verifies', async () => {
    const s = await createPurgedStore();
    const old = (await s.publish())!;
    expect(await s.run((tx) => s.audit.purgeAllVaultEntries(tx))).toEqual({ erasedCount: 5 });
    expect(await s.run((tx) => tx.repo(auditAnchorRepo).query({ orderBy: 'seqTo', limit: 10 }))).toMatchObject({ items: [] });
    expect(await s.verify()).toMatchObject({ status: 'empty' });

    await s.append(12);
    const first = (await s.publish())!;
    expect(first).toMatchObject({ seqFrom: 1, seqTo: 12 });
    expect(first.prevAnchorHash).toBeUndefined();
    expect(first.purgeBoundary).toBeUndefined();
    expect(await s.verify()).toMatchObject({ status: 'ok', seqFrom: 1, seqTo: 12, anchorsVerified: 1 });
    // The erase stays visible to whoever kept a checkpoint of the erased log.
    expect(await s.verify({ heldAnchors: [old] })).toMatchObject({ status: 'broken', reason: 'history_rewritten', breakAtSeq: old.seqTo });
  });

  it('erases more checkpoints than fit in one page', async () => {
    const s = createStore();
    await s.append(1);
    const cp = (await s.publish())!;
    await s.run((tx) => {
      const repo = tx.repo(auditAnchorRepo);
      for (let i = 2; i <= 501; i += 1) {
        const res = repo.put(`anc_page_${i}`, { ...cp, id: `anc_page_${i}`, statementId: `anc_page_${i}`, seqFrom: i, seqTo: i }, { expectedRevision: 0 });
        if (!res.ok) return res;
      }
      return ok(undefined);
    });
    await s.run((tx) => s.audit.purgeAllVaultEntries(tx));
    expect(await s.run((tx) => tx.repo(auditAnchorRepo).query({ limit: 10 }))).toMatchObject({ items: [] });
  });

  it('removes the entries, the tail and the boundary on vault erase', async () => {
    const s = await createPurgedStore();
    expect(await s.run((tx) => s.audit.purgeAllVaultEntries(tx))).toEqual({ erasedCount: 5 });
    expect(await s.boundary()).toBeUndefined();
    expect(await s.run((tx) => ok(tx.repo(auditTailRepo).get('tail')))).toBeUndefined();
    expect((await s.append(1))[0]).toMatchObject({ seq: 1, prevHash: AUDIT_GENESIS_PREV_HASH });
  });
});

describe('checkpoint key rotation', () => {
  /** Checkpoint 1..3 by the old key, then the relay rotates and the new key signs 4..6. */
  async function createRotatedStore() {
    const before = createStore();
    const entries = await before.append(3);
    const cp1 = (await before.publish())!;
    const after = createAuditService({ pepper: PEPPER, clock: before.clock, anchorSigner: SUCCESSOR, previousAnchorSigners: [RELAY.signerDid] });
    for (let i = 0; i < 3; i += 1) {
      entries.push(await before.run((tx) => after.appendEntry(tx, { actorIdentifier: 'actor-a', capability: 'vault.item.write', outcome: 'allow' })));
    }
    const cp2 = (await before.run((tx) => after.maybePublishAnchor(tx, { force: true })))!;
    return { before, after, entries, cp1, cp2 };
  }

  it('verifies a store whose checkpoints were signed before and after the rotation', async () => {
    const { before, after, cp1, cp2 } = await createRotatedStore();
    expect(cp2).toMatchObject({ seqFrom: 4, seqTo: 6, signerDid: SUCCESSOR.signerDid });
    expect(await before.run((tx) => after.verifyStoredChain(tx))).toMatchObject({ status: 'ok', verifiedCount: 6, anchorsVerified: 2 });
    expect(await before.run((tx) => after.verifyStoredChain(tx, { heldAnchors: [cp1] }))).toMatchObject({ status: 'ok', externallyAnchoredThrough: 3 });
  });

  it('refuses the old key when it is not pinned, and lets the caller pin other keys', async () => {
    const { before } = await createRotatedStore();
    const forgetful = createAuditService({ pepper: PEPPER, clock: before.clock, anchorSigner: SUCCESSOR });
    const verify = (opts?: Parameters<AuditService['verifyStoredChain']>[1]) => before.run((tx) => forgetful.verifyStoredChain(tx, opts));
    expect(await verify()).toMatchObject({ status: 'broken', reason: 'anchor_signature_invalid', breakAtSeq: 3 });
    expect(await verify({ trustedSigners: [RELAY.signerDid, SUCCESSOR.signerDid] })).toMatchObject({ status: 'ok', anchorsVerified: 2 });
    expect(await verify({ trustedSigners: [RELAY.signerDid] })).toMatchObject({ status: 'broken', reason: 'anchor_signature_invalid', breakAtSeq: 6 });
  });

  it('refuses a retired key after its successor has signed', () => {
    const entries = makeEntries(9);
    const signerHistory = [RELAY.signerDid, SUCCESSOR.signerDid];
    const old = checkpoint(entries, 1, 3);
    const next = checkpoint(entries, 4, 6, {}, SUCCESSOR);
    const back = checkpoint(entries, 7, 9);
    expect(verifyAuditChain(entries, { signerHistory, anchors: [old, next] })).toMatchObject({ status: 'ok' });
    expect(verifyAuditChain(entries, { signerHistory, anchors: [old, next, back] })).toMatchObject({ status: 'broken', reason: 'anchor_signer_regressed', breakAtSeq: 9 });
    expect(verifyAuditChain(entries, { signerHistory: [SUCCESSOR.signerDid], anchors: [old, next] })).toMatchObject({ status: 'broken', reason: 'anchor_signature_invalid', breakAtSeq: 3 });
  });

  it('pins the previous keys also in a service that has no signer of its own', async () => {
    const s = await createPurgedStore();
    await s.publish();
    const reader = createAuditService({ pepper: PEPPER, clock: s.clock, previousAnchorSigners: [RELAY.signerDid] });
    const stranger = createAuditService({ pepper: PEPPER, clock: s.clock, previousAnchorSigners: [SUCCESSOR.signerDid] });
    expect(await s.run((tx) => reader.verifyStoredChain(tx))).toMatchObject({ status: 'ok', seqFrom: 6 });
    expect(await s.run((tx) => stranger.verifyStoredChain(tx))).toMatchObject({ status: 'broken', reason: 'purge_boundary_unsigned' });
    const { cp1, before } = await createRotatedStore();
    expect(cp1.signerDid).toBe(RELAY.signerDid);
    const onlyNew = createAuditService({ pepper: PEPPER, clock: before.clock, previousAnchorSigners: [SUCCESSOR.signerDid] });
    expect(await before.run((tx) => onlyNew.verifyStoredChain(tx))).toMatchObject({ status: 'broken', reason: 'anchor_signature_invalid', breakAtSeq: 3 });
  });

  it('takes no purge boundary from a retired key after its successor has signed', () => {
    const entries = makeEntries(10);
    const signerHistory = [RELAY.signerDid, SUCCESSOR.signerDid];
    const anchors = [
      checkpoint(entries, 1, 3),
      checkpoint(entries, 4, 8, {}, SUCCESSOR),
      checkpoint(entries, 9, 10, { purgeBoundary: boundaryAt(entries, 9) }),
    ];
    const claim = { purgeBoundary: boundaryAt(entries, 9), signerHistory, anchors };
    for (const verifyAnchorSignatures of [true, false]) {
      expect(verifyAuditChain(entries.slice(9), { ...claim, verifyAnchorSignatures })).toMatchObject({ status: 'broken', reason: 'purge_boundary_unsigned' });
    }
  });

  it('carries the purge boundary across a rotation when the local record is lost', async () => {
    const s = await createPurgedStore();
    await s.publish();
    await s.setBoundary({ seq: 1, entryHash: s.entries[0]!.entryHash });
    const after = createAuditService({ pepper: PEPPER, clock: s.clock, anchorSigner: SUCCESSOR, previousAnchorSigners: [RELAY.signerDid] });
    await s.append(1);
    expect(await s.run((tx) => after.maybePublishAnchor(tx, { force: true }))).toMatchObject({ purgeBoundary: boundaryAt(s.entries, 5) });
    expect(await s.run((tx) => after.verifyStoredChain(tx))).toMatchObject({ status: 'ok', seqFrom: 6 });
  });
});

describe('externally held checkpoints', () => {
  const entries = makeEntries(10);
  const held = (seqTo: number, over: Partial<StatementFields> = {}, signer = RELAY) =>
    makeStatement({ seqFrom: 1, seqTo, rootHash: entries[seqTo - 1]?.entryHash ?? fakeHash('f'), ...over }, signer);

  it('reports how far a matching held checkpoint reaches', () => {
    expect(verifyAuditChain(entries, { ...PIN, heldAnchors: [held(7), held(4)] })).toMatchObject({ status: 'ok', externallyAnchoredThrough: 7 });
    expect(verifyAuditChain(entries, { ...PIN, heldAnchors: [toStored(held(7))] })).toMatchObject({ status: 'ok', externallyAnchoredThrough: 7 });
    expect(verifyAuditChain(entries, { ...PIN, seqFrom: 5, heldAnchors: [held(4)] }).externallyAnchoredThrough).toBe(4);
  });

  it('claims nothing without a comparable held checkpoint', () => {
    expect('externallyAnchoredThrough' in verifyAuditChain(entries, { ...PIN, anchors: [checkpoint(entries, 1, 10)] })).toBe(false);
    expect('externallyAnchoredThrough' in verifyAuditChain(entries, { ...PIN, heldAnchors: [] })).toBe(false);
    const outside = verifyAuditChain(entries, { ...PIN, seqTo: 5, heldAnchors: [held(8)] });
    expect(outside.status).toBe('ok');
    expect('externallyAnchoredThrough' in outside).toBe(false);
  });

  it('detects rollback, rewriting and invalid held checkpoints', () => {
    const check = (heldAnchors: readonly AuditAnchorStatement[], rows = entries) => verifyAuditChain(rows, { ...PIN, heldAnchors });
    expect(check([held(10)], entries.slice(0, 8))).toMatchObject({ status: 'broken', reason: 'rollback_detected', breakAtSeq: 10 });
    expect(check([held(10)], [])).toMatchObject({ status: 'broken', reason: 'rollback_detected', breakAtSeq: 10 });
    expect(check([held(6, { rootHash: fakeHash('e') })])).toMatchObject({ status: 'broken', reason: 'history_rewritten', breakAtSeq: 6 });
    expect(check([held(6, {}, ROGUE)])).toMatchObject({ status: 'broken', reason: 'held_checkpoint_invalid', breakAtSeq: 6 });
    expect(check([held(6, { seqFrom: 7 })])).toMatchObject({ status: 'broken', reason: 'held_checkpoint_invalid', breakAtSeq: 6 });
    expect(check([{ ...held(6), seqTo: 7 }])).toMatchObject({ status: 'broken', reason: 'held_checkpoint_invalid' });
    expect(check([{ ...held(6), extra: true } as AuditAnchorStatement])).toMatchObject({ status: 'broken', reason: 'held_checkpoint_invalid' });
    const unsigned = { ...held(6), signature: 'unsigned-local-anchor-placeholder' };
    expect(verifyAuditChain(entries, { heldAnchors: [unsigned], allowUnsignedLocalAnchors: true })).toMatchObject({ status: 'broken', reason: 'held_checkpoint_invalid' });
  });

  it('rejects malformed held checkpoints without throwing or echoing their content', () => {
    for (const malformed of [null, 'text', 7, {}, { seqTo: 'private text' }, { statementId: 'x', seqTo: 1.5 }]) {
      const result = verifyAuditChain(entries, { ...PIN, heldAnchors: [malformed as unknown as AuditAnchorStatement] });
      expect(result).toMatchObject({ status: 'broken', reason: 'held_checkpoint_invalid' });
      expect('breakAtSeq' in result).toBe(false);
    }
    for (const unknownMember of [{ schema: 'classrup.security.audit_anchor/v2' }, { extra: 'x' }]) {
      const stored = { ...toStored(held(6)), ...unknownMember };
      expect(verifyAuditChain(entries, { ...PIN, heldAnchors: [stored] })).toMatchObject({ status: 'broken', reason: 'held_checkpoint_invalid', breakAtSeq: 6 });
    }
  });

  it('catches an operator who rewrites and signs the whole stored log again', async () => {
    const honest = await createTwoCheckpointStore();
    const rewritten = createStore();
    await rewritten.append(10, { actor: 'someone-else' });
    await rewritten.publish();
    expect(await rewritten.verify()).toMatchObject({ status: 'ok' });
    expect(await rewritten.verify({ heldAnchors: [honest.cp2] })).toMatchObject({ status: 'broken', reason: 'history_rewritten' });
    expect(await honest.verify({ heldAnchors: [honest.cp1, honest.cp2] })).toMatchObject({ status: 'ok', externallyAnchoredThrough: 10 });
    expect(await honest.verify({ verifyAnchors: false, heldAnchors: [honest.cp1] })).toMatchObject({ status: 'ok', externallyAnchoredThrough: 5 });
    expect(await rewritten.verify({ verifyAnchors: false, heldAnchors: [toStored(held(5, {}, ROGUE))] })).toMatchObject({ status: 'broken', reason: 'held_checkpoint_invalid' });
  });

  it('compares a held checkpoint at the purge boundary', async () => {
    const s = createStore();
    await s.append(5, { ageDays: 400 });
    const cp = (await s.publish())!;
    await s.append(1);
    await s.purge();
    await s.publish();
    expect(await s.verify({ heldAnchors: [cp] })).toMatchObject({ status: 'ok', externallyAnchoredThrough: 5 });
  });
});
