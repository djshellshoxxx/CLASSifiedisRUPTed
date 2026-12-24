// Tamper-evident hash-chained audit log, HMAC-SHA256 actor key pseudonymization,
// 60s read-denial coalescing, idempotent writes, checkpoint anchors, and retention
// for F16.S01.M01 (PS-126). 100% isomorphic: zero node: imports.
import {
  appError,
  createSystemClock,
  defineRepo,
  err,
  ok,
  z,
  type AppError,
  type Clock,
  type Logger,
  type MetricsRegistry,
  type ReadScope,
  type Result,
  type WriteScope,
} from '@classrup/kernel';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 as nobleSha256 } from '@noble/hashes/sha2.js';
import {
  canonicalizeBytes,
  decodeBase64url,
  ed25519Sign,
  ed25519VerifyStrict,
  encodeBase64url,
  publicKeyFromDid,
} from '../../cryptography/index.ts';
import { bytesToHex, isSecret, type Secret } from '../secrets/index.ts';
import {
  AUDIT_ANCHOR_ENTRY_INTERVAL,
  AUDIT_ANCHOR_TIME_INTERVAL_MS,
  AUDIT_COALESCE_WINDOW_MS,
  AUDIT_GENESIS_PREV_HASH,
  AUDIT_MAX_COALESCE_KEYS,
  auditAnchorSchema,
  auditEntrySchema,
  auditPurgeBoundarySchema,
  MAX_AUDIT_QUERY_SPAN_MS,
  type AuditAnchor,
  type AuditAnchorStatement,
  type AuditEntry,
  type AuditOutcome,
  type AuditPurgeBoundary,
} from './types.ts';

const TEXT_ENCODER = new TextEncoder();

function padSeq(n: number): string {
  return String(n).padStart(12, '0');
}

export const auditEntryRepo = defineRepo({
  type: 'security.audit_entry',
  schema: auditEntrySchema,
  indexes: {
    seq: (r) => padSeq(r.seq),
    actorKey: (r) => r.actorKey,
    tenantId: (r) => r.tenantId,
    idempotencyKeyHash: (r) => r.idempotencyKeyHash,
  },
});

export const auditAnchorRepo = defineRepo({
  type: 'security.audit_anchor',
  schema: auditAnchorSchema,
  indexes: {
    seqTo: (r) => padSeq(r.seqTo),
    statementId: (r) => r.statementId,
  },
});

export const auditLegalHoldRepo = defineRepo({
  type: 'security.legal_hold',
  schema: z.strictObject({
    id: z.string().min(1),
    actorKey: z.string().regex(/^[0-9a-f]{64}$/),
    holdId: z.string().optional(),
    placedAt: z.string().min(1),
  }),
  indexes: {
    actorKey: (r) => r.actorKey,
  },
});

export const auditTailRepo = defineRepo({
  type: 'security.audit_tail',
  schema: z.strictObject({
    id: z.literal('tail'),
    seq: z.int().min(1),
    entryHash: z.string().regex(/^[0-9a-f]{64}$/),
  }),
  indexes: {},
});

/** Highest entry removed by retention. It proves nothing until a trusted checkpoint states it. */
export const auditPurgeBoundaryRepo = defineRepo({
  type: 'security.audit_purge_boundary',
  schema: auditPurgeBoundarySchema.extend({ id: z.literal('boundary') }),
  indexes: {},
});

export type PepperInput = Secret | Uint8Array | string;

function revealPepperBytes(pepper: PepperInput): Uint8Array {
  if (isSecret(pepper)) return pepper.revealBytes();
  if (pepper instanceof Uint8Array) return pepper;
  return TEXT_ENCODER.encode(pepper);
}

/**
 * Computes HMAC-SHA256 pseudonymized 64-hex `actorKey` using `AUDIT_PEPPER` (PS-126-07, T20).
 * Never emits raw IPs, DIDs, or OS usernames.
 */
export function computeActorKey(
  pepper: PepperInput,
  actorIdentifier: string,
  domain: string = 'classrup.security.actor.v1',
): string {
  const key = revealPepperBytes(pepper);
  try {
    const msg = TEXT_ENCODER.encode(`${domain}:${actorIdentifier}`);
    return bytesToHex(hmac(nobleSha256, key, msg));
  } finally {
    if (isSecret(pepper)) key.fill(0);
  }
}

export function hashIdempotencyKey(idempotencyKey: string): string {
  return bytesToHex(nobleSha256(TEXT_ENCODER.encode(idempotencyKey)));
}

export function hashScopedIdempotencyKey(
  actorKey: string,
  capability: string,
  idempotencyKey: string,
): string {
  return bytesToHex(
    nobleSha256(TEXT_ENCODER.encode(JSON.stringify([actorKey, capability, idempotencyKey]))),
  );
}

function jsonStrOrNull(v: string | undefined): string {
  return v === undefined ? 'null' : JSON.stringify(v);
}

/**
 * Deterministic canonical v1 JCS + SHA-256 entryHash computation (PS-126-03, T09, T13, T15).
 * Serializes keys in exact RFC 8785 sorted ASCII order without per-entry Object.keys().sort().
 */
export function computeAuditEntryHash(entry: Omit<AuditEntry, 'entryHash'>): string {
  const canonicalJson =
    `{"actorKey":${JSON.stringify(entry.actorKey)}` +
    `,"capability":${JSON.stringify(entry.capability)}` +
    `,"coalescedCount":${entry.coalescedCount}` +
    `,"errorCode":${jsonStrOrNull(entry.errorCode)}` +
    `,"id":${JSON.stringify(entry.id)}` +
    `,"idempotencyKeyHash":${jsonStrOrNull(entry.idempotencyKeyHash)}` +
    `,"occurredAt":${JSON.stringify(entry.occurredAt)}` +
    `,"outcome":${JSON.stringify(entry.outcome)}` +
    `,"prevHash":${JSON.stringify(entry.prevHash)}` +
    `,"reason":${jsonStrOrNull(entry.reason)}` +
    `,"recordedAt":${JSON.stringify(entry.recordedAt)}` +
    `,"resourceId":${jsonStrOrNull(entry.resourceId)}` +
    `,"resourceType":${jsonStrOrNull(entry.resourceType)}` +
    `,"seq":${entry.seq}` +
    `,"tenantId":${jsonStrOrNull(entry.tenantId)}` +
    `,"v":1}`;
  return bytesToHex(nobleSha256(TEXT_ENCODER.encode(canonicalJson)));
}

export function computeAuditAnchorSigningBytes(
  anchor: Omit<AuditAnchorStatement, 'signature'>,
): Uint8Array {
  return canonicalizeBytes({
    schema: anchor.schema,
    id: anchor.id,
    seqFrom: anchor.seqFrom,
    seqTo: anchor.seqTo,
    rootHash: anchor.rootHash,
    ...(anchor.prevAnchorHash !== undefined ? { prevAnchorHash: anchor.prevAnchorHash } : {}),
    ...(anchor.purgeBoundary !== undefined
      ? { purgeBoundary: { seq: anchor.purgeBoundary.seq, entryHash: anchor.purgeBoundary.entryHash } }
      : {}),
    publishedAt: anchor.publishedAt,
    signerDid: anchor.signerDid,
  });
}

export function signAuditAnchorStatement(
  payload: Omit<AuditAnchorStatement, 'signature'>,
  privateKey: Uint8Array,
): AuditAnchorStatement {
  const sig = ed25519Sign(computeAuditAnchorSigningBytes(payload), privateKey);
  return {
    ...payload,
    signature: encodeBase64url(sig),
  };
}

export const UNSIGNED_LOCAL_ANCHOR_SIGNATURE = 'unsigned-local-anchor-placeholder';

export interface VerifyAnchorSignerOptions {
  readonly expectedSignerDid?: string;
  readonly trustedSigners?: readonly string[] | ReadonlySet<string>;
}

function isTrustedAnchorSigner(signerDid: string, options?: VerifyAnchorSignerOptions): boolean {
  if (options?.expectedSignerDid !== undefined && signerDid !== options.expectedSignerDid) return false;
  if (options?.trustedSigners !== undefined) {
    const trusted = options.trustedSigners instanceof Set ? options.trustedSigners : new Set(options.trustedSigners);
    if (!trusted.has(signerDid)) return false;
  }
  return true;
}

export function verifyAuditAnchorSignature(
  statement: AuditAnchorStatement,
  options?: VerifyAnchorSignerOptions,
): boolean {
  if (!isTrustedAnchorSigner(statement.signerDid, options)) return false;
  try {
    const pub = publicKeyFromDid(statement.signerDid);
    const sig = decodeBase64url(statement.signature, 64);
    return ed25519VerifyStrict(sig, computeAuditAnchorSigningBytes(statement), pub);
  } catch {
    return false;
  }
}

export interface VerifyChainResult {
  readonly status: 'ok' | 'broken' | 'empty';
  readonly verifiedCount: number;
  readonly seqFrom?: number;
  readonly seqTo?: number;
  readonly headHash?: string;
  readonly anchorsVerified?: number;
  readonly residualWindow?: { readonly seqFrom: number; readonly seqTo: number; readonly count: number };
  readonly breakAtSeq?: number;
  readonly reason?: string;
}

export interface VerifyChainOptions {
  readonly seqFrom?: number;
  readonly seqTo?: number;
  readonly expectedFirstSeq?: number;
  readonly expectedPrevHash?: string;
  readonly anchors?: readonly AuditAnchor[];
  readonly verifyAnchorSignatures?: boolean;
  readonly allowUnsignedLocalAnchors?: boolean;
  readonly expectedSignerDid?: string;
  readonly trustedSigners?: readonly string[] | ReadonlySet<string>;
  readonly logger?: Logger;
}

/**
 * Pure, high-speed hash chain verifier (verifies 100k+ entries sequentially well within budget, T09/T13).
 */
export function verifyAuditChain(
  entries: Iterable<AuditEntry>,
  options: VerifyChainOptions = {},
): VerifyChainResult {
  let prevHash = options.expectedPrevHash ?? AUDIT_GENESIS_PREV_HASH;
  let expectedSeq: number | undefined = options.expectedFirstSeq ?? options.seqFrom;
  let verifiedCount = 0;
  let firstSeq: number | undefined;
  let lastSeq: number | undefined;
  let headHash: string | undefined;
  let skippedPrevSeq: number | undefined;
  let skippedPrevHash: string | undefined;
  const hashBySeq = new Map<number, string>();
  const shouldTrackHashesForAnchors = Boolean(options.anchors && options.anchors.length > 0);
  const reqFirstSeq = options.expectedFirstSeq ?? options.seqFrom ?? 1;

  for (const entry of entries) {
    if (options.seqFrom !== undefined && entry.seq < options.seqFrom) {
      skippedPrevSeq = entry.seq;
      skippedPrevHash = entry.entryHash;
      continue;
    }
    if (options.seqTo !== undefined && entry.seq > options.seqTo) break;

    if (firstSeq === undefined) {
      firstSeq = entry.seq;
      if (entry.seq !== reqFirstSeq) {
        options.logger?.error('audit.chain.broken', { breakAtSeq: reqFirstSeq, actualSeq: entry.seq, reason: 'prefix_truncated' });
        return {
          status: 'broken',
          verifiedCount: 0,
          breakAtSeq: reqFirstSeq,
          reason: 'prefix_truncated',
        };
      }
      expectedSeq = reqFirstSeq;
      if (options.expectedPrevHash !== undefined) {
        prevHash = options.expectedPrevHash;
      } else if (reqFirstSeq === 1) {
        prevHash = AUDIT_GENESIS_PREV_HASH;
      } else if (skippedPrevSeq === reqFirstSeq - 1 && skippedPrevHash !== undefined) {
        prevHash = skippedPrevHash;
      } else {
        options.logger?.error('audit.chain.broken', { breakAtSeq: reqFirstSeq, reason: 'prefix_truncated' });
        return {
          status: 'broken',
          verifiedCount: 0,
          breakAtSeq: reqFirstSeq,
          reason: 'prefix_truncated',
        };
      }
    }

    if (entry.seq !== expectedSeq) {
      options.logger?.error('audit.chain.broken', { breakAtSeq: entry.seq, expectedSeq, reason: 'sequence_gap' });
      return {
        status: 'broken',
        verifiedCount,
        ...(firstSeq !== undefined ? { seqFrom: firstSeq } : {}),
        ...(lastSeq !== undefined ? { seqTo: lastSeq } : {}),
        ...(headHash !== undefined ? { headHash } : {}),
        breakAtSeq: entry.seq,
        reason: entry.seq > expectedSeq! ? 'sequence_gap' : 'duplicate_or_out_of_order_seq',
      };
    }

    if (entry.prevHash !== prevHash) {
      options.logger?.error('audit.chain.broken', { breakAtSeq: entry.seq, reason: 'prev_hash_mismatch' });
      return {
        status: 'broken',
        verifiedCount,
        ...(firstSeq !== undefined ? { seqFrom: firstSeq } : {}),
        ...(lastSeq !== undefined ? { seqTo: lastSeq } : {}),
        ...(headHash !== undefined ? { headHash } : {}),
        breakAtSeq: entry.seq,
        reason: 'prev_hash_mismatch',
      };
    }

    const expectedEntryHash = computeAuditEntryHash(entry);
    if (entry.entryHash !== expectedEntryHash) {
      options.logger?.error('audit.chain.broken', { breakAtSeq: entry.seq, reason: 'entry_hash_mismatch' });
      return {
        status: 'broken',
        verifiedCount,
        ...(firstSeq !== undefined ? { seqFrom: firstSeq } : {}),
        ...(lastSeq !== undefined ? { seqTo: lastSeq } : {}),
        ...(headHash !== undefined ? { headHash } : {}),
        breakAtSeq: entry.seq,
        reason: 'entry_hash_mismatch',
      };
    }

    if (shouldTrackHashesForAnchors) {
      hashBySeq.set(entry.seq, entry.entryHash);
    }
    prevHash = entry.entryHash;
    headHash = entry.entryHash;
    lastSeq = entry.seq;
    expectedSeq = entry.seq + 1;
    verifiedCount += 1;
  }

  if (verifiedCount === 0) {
    if (options.anchors && options.anchors.length > 0) {
      const latestAnchor = [...options.anchors].sort((a, b) => b.seqTo - a.seqTo)[0]!;
      return {
        status: 'broken',
        verifiedCount: 0,
        breakAtSeq: latestAnchor.seqTo,
        reason: 'tail_truncated_before_anchor',
      };
    }
    return { status: 'empty', verifiedCount: 0 };
  }

  let anchorsVerified = 0;
  let lastAnchoredSeq = 0;
  if (options.anchors && options.anchors.length > 0) {
    const sorted = [...options.anchors].sort((a, b) => a.seqTo - b.seqTo);
    let prevAnchorRoot: string | undefined;
    for (const anchor of sorted) {
      if (anchor.seqFrom > anchor.seqTo) {
        return { status: 'broken', verifiedCount, seqFrom: firstSeq, seqTo: lastSeq, headHash, breakAtSeq: anchor.seqTo, reason: 'invalid_anchor_range' };
      }
      if (prevAnchorRoot !== undefined && anchor.prevAnchorHash !== prevAnchorRoot) {
        return { status: 'broken', verifiedCount, seqFrom: firstSeq, seqTo: lastSeq, headHash, breakAtSeq: anchor.seqTo, reason: 'anchor_chain_mismatch' };
      }
      if (firstSeq === undefined || firstSeq > anchor.seqFrom) {
        return {
          status: 'broken',
          verifiedCount,
          ...(firstSeq !== undefined ? { seqFrom: firstSeq } : {}),
          ...(lastSeq !== undefined ? { seqTo: lastSeq } : {}),
          ...(headHash !== undefined ? { headHash } : {}),
          breakAtSeq: anchor.seqFrom,
          reason: 'prefix_truncated',
        };
      }
      if (lastSeq === undefined || anchor.seqTo > lastSeq) {
        return { status: 'broken', verifiedCount, seqFrom: firstSeq, seqTo: lastSeq, headHash, breakAtSeq: anchor.seqTo, reason: 'tail_truncated_before_anchor' };
      }
      const rootAtSeqTo = hashBySeq.get(anchor.seqTo);
      if (rootAtSeqTo === undefined) {
        return { status: 'broken', verifiedCount, seqFrom: firstSeq, seqTo: lastSeq, headHash, breakAtSeq: anchor.seqTo, reason: 'anchor_entry_missing' };
      }
      if (rootAtSeqTo !== anchor.rootHash) {
        return { status: 'broken', verifiedCount, seqFrom: firstSeq, seqTo: lastSeq, headHash, breakAtSeq: anchor.seqTo, reason: 'anchor_root_mismatch' };
      }
      const shouldVerifySig = options.verifyAnchorSignatures !== false;
      if (shouldVerifySig) {
        if (!isTrustedAnchorSigner(anchor.signerDid, options)) {
          return { status: 'broken', verifiedCount, seqFrom: firstSeq, seqTo: lastSeq, headHash, breakAtSeq: anchor.seqTo, reason: 'anchor_signature_invalid' };
        }
        if (anchor.signature === UNSIGNED_LOCAL_ANCHOR_SIGNATURE) {
          if (options.allowUnsignedLocalAnchors !== true) {
            return { status: 'broken', verifiedCount, seqFrom: firstSeq, seqTo: lastSeq, headHash, breakAtSeq: anchor.seqTo, reason: 'anchor_signature_invalid' };
          }
        } else {
          const validSig = verifyAuditAnchorSignature(
            {
              schema: 'classrup.security.audit_anchor/v1',
              id: anchor.statementId,
              seqFrom: anchor.seqFrom,
              seqTo: anchor.seqTo,
              rootHash: anchor.rootHash,
              ...(anchor.prevAnchorHash !== undefined ? { prevAnchorHash: anchor.prevAnchorHash } : {}),
              publishedAt: anchor.publishedAt,
              signerDid: anchor.signerDid,
              signature: anchor.signature,
            },
            {
              ...(options.expectedSignerDid !== undefined ? { expectedSignerDid: options.expectedSignerDid } : {}),
              ...(options.trustedSigners !== undefined ? { trustedSigners: options.trustedSigners } : {}),
            },
          );
          if (!validSig) {
            return { status: 'broken', verifiedCount, seqFrom: firstSeq, seqTo: lastSeq, headHash, breakAtSeq: anchor.seqTo, reason: 'anchor_signature_invalid' };
          }
        }
      }
      prevAnchorRoot = anchor.rootHash;
      lastAnchoredSeq = Math.max(lastAnchoredSeq, anchor.seqTo);
      anchorsVerified += 1;
    }
  }

  const residualCount = lastSeq !== undefined && lastSeq > lastAnchoredSeq ? lastSeq - lastAnchoredSeq : 0;
  return {
    status: 'ok',
    verifiedCount,
    seqFrom: firstSeq,
    seqTo: lastSeq,
    headHash,
    ...(options.anchors ? { anchorsVerified } : {}),
    ...(residualCount > 0 && lastSeq !== undefined
      ? { residualWindow: { seqFrom: lastAnchoredSeq + 1, seqTo: lastSeq, count: residualCount } }
      : {}),
  };
}

export interface AppendAuditInput {
  readonly id?: string;
  readonly actorIdentifier?: string;
  readonly actorKey?: string;
  readonly capability: string;
  readonly resourceType?: string;
  readonly resourceId?: string;
  readonly outcome: AuditOutcome;
  readonly errorCode?: string;
  readonly reason?: string;
  readonly tenantId?: string;
  readonly idempotencyKey?: string;
  readonly occurredAt?: string;
  readonly coalescedCount?: number;
}

export interface BufferedReadDenial {
  readonly key: string;
  readonly actorKey: string;
  readonly capability: string;
  readonly resourceType?: string;
  readonly resourceId?: string;
  readonly tenantId?: string;
  readonly errorCode: string;
  readonly reason?: string;
  readonly firstSeenMs: number;
  readonly lastOccurredAt: string;
  coalescedCount: number;
}

export interface AuditSigner {
  readonly signerDid: string;
  readonly privateKey: Uint8Array;
}

export interface AuditServiceOptions {
  readonly pepper: PepperInput;
  readonly clock?: Clock;
  readonly logger?: Logger;
  readonly metrics?: MetricsRegistry;
  readonly anchorSigner?: AuditSigner;
  readonly nextId?: () => string;
  readonly coalesceWindowMs?: number;
  readonly maxCoalesceKeys?: number;
}

export interface AuditService {
  actorKeyFor(identifier: string): string;
  appendEntry(tx: WriteScope, input: AppendAuditInput): Result<AuditEntry, AppError>;
  bufferReadDenial(input: {
    readonly actorIdentifier?: string;
    readonly actorKey?: string;
    readonly capability: string;
    readonly resourceType?: string;
    readonly resourceId?: string;
    readonly tenantId?: string;
    readonly errorCode: string;
    readonly reason?: string;
    readonly occurredAtMs?: number;
  }): { readonly bufferedKeys: number; readonly evicted?: BufferedReadDenial };
  flushBufferedDenials(tx: WriteScope, options?: { readonly onlyExpired?: boolean }): Result<readonly AuditEntry[], AppError>;
  pendingCoalesceCount(): number;
  maybePublishAnchor(tx: WriteScope, options?: { readonly force?: boolean }): Result<AuditAnchor | undefined, AppError>;
  listEntries(
    scope: ReadScope,
    filter?: {
      readonly tenantId?: string;
      readonly actorKey?: string;
      readonly capability?: string;
      readonly outcome?: AuditOutcome;
      readonly seqFrom?: number;
      readonly seqTo?: number;
      readonly from?: string;
      readonly to?: string;
      readonly cursor?: string;
      readonly limit?: number;
    },
  ): Result<{ readonly items: readonly AuditEntry[]; readonly nextCursor?: string }, AppError>;
  listAnchors(
    scope: ReadScope,
    filter?: { readonly cursor?: string; readonly limit?: number },
  ): Result<{ readonly items: readonly AuditAnchor[]; readonly nextCursor?: string }, AppError>;
  verifyStoredChain(
    scope: ReadScope,
    options?: {
      readonly seqFrom?: number;
      readonly seqTo?: number;
      readonly verifyAnchors?: boolean;
      readonly allowUnsignedLocalAnchors?: boolean;
      readonly expectedSignerDid?: string;
      readonly trustedSigners?: readonly string[] | ReadonlySet<string>;
    },
  ): Result<VerifyChainResult, AppError>;
  enforceRetention(
    tx: WriteScope,
    options?: { readonly retentionDays?: number; readonly hasLegalHold?: boolean },
  ): Result<{ readonly purgedCount: number; readonly skippedLegalHold: boolean }, AppError>;
  placeLegalHold(tx: WriteScope, actorIdentifier: string, holdId?: string): Result<void, AppError>;
  releaseLegalHold(tx: WriteScope, actorIdentifier: string): Result<void, AppError>;
  purgeAllVaultEntries(tx: WriteScope): Result<{ readonly erasedCount: number }, AppError>;
  exportEntries(scope: ReadScope): Result<readonly AuditEntry[], AppError>;
}

function defaultIdGen(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

/** Creates an isomorphic tamper-evident audit log service backed by Kernel storage repos. */
export function createAuditService(options: AuditServiceOptions): AuditService {
  const clock = options.clock ?? createSystemClock();
  const nextId = options.nextId ?? defaultIdGen;
  const coalesceWindowMs = options.coalesceWindowMs ?? AUDIT_COALESCE_WINDOW_MS;
  const maxCoalesceKeys = options.maxCoalesceKeys ?? AUDIT_MAX_COALESCE_KEYS;

  const entryCounter = options.metrics?.counter({
    name: 'classrup_security_audit_entry_total',
    help: 'Audit entries appended by outcome.',
    labels: ['outcome'],
  });
  const coalesceCounter = options.metrics?.counter({
    name: 'classrup_security_audit_coalesced_total',
    help: 'Read denials absorbed into coalesced audit rows.',
    labels: ['outcome'],
  });
  const entriesSinceAnchorGauge = options.metrics?.gauge({
    name: 'classrup_security_audit_entries_since_anchor',
    help: 'Audit entries appended since the last checkpoint anchor.',
    labels: [],
  });

  const pendingCoalesced = new Map<string, BufferedReadDenial>();

  const actorKeyFor = (identifier: string): string => computeActorKey(options.pepper, identifier);

  const readLatestEntry = (
    scope: ReadScope,
  ): Result<{ readonly seq: number; readonly entryHash: string } | undefined, AppError> => {
    const tailRec = scope.repo(auditTailRepo).get('tail');
    if (tailRec) {
      return ok({ seq: tailRec.data.seq, entryHash: tailRec.data.entryHash });
    }
    const page = scope.repo(auditEntryRepo).query({
      orderBy: 'seq',
      dir: 'desc',
      limit: 1,
    });
    if (!page.ok) return page;
    const latest = page.value.items[0]?.data;
    return ok(latest ? { seq: latest.seq, entryHash: latest.entryHash } : undefined);
  };

  const appendEntry: AuditService['appendEntry'] = (tx, input) => {
    const repo = tx.repo(auditEntryRepo);
    const actorKey = input.actorKey ?? actorKeyFor(input.actorIdentifier ?? 'anonymous');
    const idempotencyKeyHash = input.idempotencyKey
      ? hashScopedIdempotencyKey(actorKey, input.capability, input.idempotencyKey)
      : undefined;

    if (idempotencyKeyHash) {
      const existing = repo.query({
        where: { idempotencyKeyHash },
        limit: 1,
      });
      if (!existing.ok) return existing;
      if (existing.value.items[0]) {
        return ok(existing.value.items[0].data);
      }
    }

    const tailRepo = tx.repo(auditTailRepo);
    const tailRec = tailRepo.get('tail');
    let seq: number;
    let prevHash: string;
    let tailRev = 0;
    if (tailRec) {
      seq = tailRec.data.seq + 1;
      prevHash = tailRec.data.entryHash;
      tailRev = tailRec.revision;
    } else {
      const fallback = readLatestEntry(tx);
      if (!fallback.ok) return fallback;
      seq = fallback.value ? fallback.value.seq + 1 : 1;
      prevHash = fallback.value ? fallback.value.entryHash : AUDIT_GENESIS_PREV_HASH;
    }
    const nowIso = clock.iso();

    const base: Omit<AuditEntry, 'entryHash'> = {
      id: input.id ?? `aud_${seq}_${nextId()}`,
      seq,
      occurredAt: input.occurredAt ?? nowIso,
      recordedAt: nowIso,
      actorKey,
      capability: input.capability,
      ...(input.resourceType !== undefined ? { resourceType: input.resourceType } : {}),
      ...(input.resourceId !== undefined ? { resourceId: input.resourceId } : {}),
      outcome: input.outcome,
      ...(input.errorCode !== undefined ? { errorCode: input.errorCode } : {}),
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
      ...(input.tenantId !== undefined ? { tenantId: input.tenantId } : {}),
      ...(idempotencyKeyHash !== undefined ? { idempotencyKeyHash } : {}),
      coalescedCount: Math.max(1, input.coalescedCount ?? 1),
      prevHash,
    };

    const entryHash = computeAuditEntryHash(base);
    const fullEntry: AuditEntry = { ...base, entryHash };
    const putRes = repo.put(fullEntry.id, fullEntry, { expectedRevision: 0 });
    if (!putRes.ok) return putRes;
    const putTail = tailRepo.put('tail', { id: 'tail', seq, entryHash }, { expectedRevision: tailRev });
    if (!putTail.ok) return putTail;

    entryCounter?.inc({ outcome: input.outcome });
    entriesSinceAnchorGauge?.inc();
    return ok(fullEntry);
  };

  const bufferReadDenial: AuditService['bufferReadDenial'] = (input) => {
    const nowMs = input.occurredAtMs ?? clock.now();
    const occurredIso = new Date(nowMs).toISOString();
    const aKey = input.actorKey ?? actorKeyFor(input.actorIdentifier ?? 'anonymous');
    const composite = [
      aKey,
      input.capability,
      input.resourceType ?? '',
      input.resourceId ?? '',
      input.tenantId ?? '',
      input.errorCode,
    ].join('\0');

    const existing = pendingCoalesced.get(composite);
    if (existing) {
      if (nowMs - existing.firstSeenMs < coalesceWindowMs) {
        existing.coalescedCount += 1;
        pendingCoalesced.delete(composite);
        pendingCoalesced.set(composite, { ...existing, lastOccurredAt: occurredIso });
        coalesceCounter?.inc({ outcome: 'ok' });
        return { bufferedKeys: pendingCoalesced.size };
      }
    }

    let evicted: BufferedReadDenial | undefined;
    if (pendingCoalesced.size >= maxCoalesceKeys) {
      const oldestKey = pendingCoalesced.keys().next().value;
      if (oldestKey !== undefined) {
        evicted = pendingCoalesced.get(oldestKey);
        pendingCoalesced.delete(oldestKey);
        options.logger?.warn('audit.coalesce_eviction', { bufferedKeys: maxCoalesceKeys });
      }
    }

    pendingCoalesced.set(composite, {
      key: composite,
      actorKey: aKey,
      capability: input.capability,
      ...(input.resourceType !== undefined ? { resourceType: input.resourceType } : {}),
      ...(input.resourceId !== undefined ? { resourceId: input.resourceId } : {}),
      ...(input.tenantId !== undefined ? { tenantId: input.tenantId } : {}),
      errorCode: input.errorCode,
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
      firstSeenMs: nowMs,
      lastOccurredAt: occurredIso,
      coalescedCount: existing ? existing.coalescedCount + 1 : 1,
    });

    return {
      bufferedKeys: pendingCoalesced.size,
      ...(evicted ? { evicted } : {}),
    };
  };

  const flushBufferedDenials: AuditService['flushBufferedDenials'] = (tx, flushOpts = {}) => {
    const nowMs = clock.now();
    const flushed: AuditEntry[] = [];
    for (const [k, item] of [...pendingCoalesced.entries()]) {
      if (flushOpts.onlyExpired && nowMs - item.firstSeenMs < coalesceWindowMs) {
        continue;
      }
      const res = appendEntry(tx, {
        actorKey: item.actorKey,
        capability: item.capability,
        ...(item.resourceType !== undefined ? { resourceType: item.resourceType } : {}),
        ...(item.resourceId !== undefined ? { resourceId: item.resourceId } : {}),
        outcome: 'deny',
        errorCode: item.errorCode,
        ...(item.reason !== undefined ? { reason: item.reason } : {}),
        ...(item.tenantId !== undefined ? { tenantId: item.tenantId } : {}),
        occurredAt: item.lastOccurredAt,
        coalescedCount: item.coalescedCount,
      });
      if (!res.ok) return res;
      pendingCoalesced.delete(k);
      flushed.push(res.value);
    }
    return ok(flushed);
  };

  const maybePublishAnchor: AuditService['maybePublishAnchor'] = (tx, anchorOpts = {}) => {
    const tailRes = readLatestEntry(tx);
    if (!tailRes.ok) return tailRes;
    const tail = tailRes.value;
    if (!tail) return ok(undefined);

    const anchorRepo = tx.repo(auditAnchorRepo);
    const lastAnchorPage = anchorRepo.query({ orderBy: 'seqTo', dir: 'desc', limit: 1 });
    if (!lastAnchorPage.ok) return lastAnchorPage;
    const lastAnchor = lastAnchorPage.value.items[0]?.data;
    const nextFrom = lastAnchor ? lastAnchor.seqTo + 1 : 1;
    if (tail.seq < nextFrom) return ok(undefined);

    const entryCount = tail.seq - nextFrom + 1;
    const elapsedMs = lastAnchor ? clock.now() - Date.parse(lastAnchor.publishedAt) : Number.POSITIVE_INFINITY;
    if (!anchorOpts.force && entryCount < AUDIT_ANCHOR_ENTRY_INTERVAL && elapsedMs < AUDIT_ANCHOR_TIME_INTERVAL_MS) {
      return ok(undefined);
    }

    const publishedAt = clock.iso();
    const statementId = `anc_${nextFrom}_${tail.seq}_${nextId()}`;
    // A boundary at the tail is stated by rootHash itself; purgeBoundary must lie below seqTo.
    const purged = tx.repo(auditPurgeBoundaryRepo).get('boundary')?.data;
    const purgeBoundary = purged && purged.seq < tail.seq ? { seq: purged.seq, entryHash: purged.entryHash } : undefined;
    const signerDid = options.anchorSigner?.signerDid ?? 'did:key:z6MkiY62766b1L4v9Q8L3k4x5B6c7D8e9F1g2H3j4K5m6N7';
    let signature = UNSIGNED_LOCAL_ANCHOR_SIGNATURE;
    if (options.anchorSigner) {
      const signed = signAuditAnchorStatement(
        {
          schema: 'classrup.security.audit_anchor/v1',
          id: statementId,
          seqFrom: nextFrom,
          seqTo: tail.seq,
          rootHash: tail.entryHash,
          ...(lastAnchor ? { prevAnchorHash: lastAnchor.rootHash } : {}),
          ...(purgeBoundary ? { purgeBoundary } : {}),
          publishedAt,
          signerDid,
        },
        options.anchorSigner.privateKey,
      );
      signature = signed.signature;
    }

    const anchor: AuditAnchor = {
      id: statementId,
      seqFrom: nextFrom,
      seqTo: tail.seq,
      rootHash: tail.entryHash,
      ...(lastAnchor ? { prevAnchorHash: lastAnchor.rootHash } : {}),
      ...(purgeBoundary ? { purgeBoundary } : {}),
      publishedAt,
      signerDid,
      signature,
      statementId,
    };

    const putRes = anchorRepo.put(anchor.id, anchor, { expectedRevision: 0 });
    if (!putRes.ok) return putRes;
    entriesSinceAnchorGauge?.set({}, 0);
    return ok(anchor);
  };

  const listEntries: AuditService['listEntries'] = (scope, filter = {}) => {
    if (filter.from !== undefined && filter.to !== undefined) {
      const fromMs = Date.parse(filter.from);
      const toMs = Date.parse(filter.to);
      if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs < fromMs || toMs - fromMs > MAX_AUDIT_QUERY_SPAN_MS) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'from', code: 'INVALID_AUDIT_RANGE' }] }));
      }
    }

    const repo = scope.repo(auditEntryRepo);
    const limit = Math.max(1, Math.min(200, filter.limit ?? 50));
    const where: Partial<Record<'seq' | 'actorKey' | 'tenantId' | 'idempotencyKeyHash', string>> = {};
    if (filter.tenantId !== undefined) where['tenantId'] = filter.tenantId;
    if (filter.actorKey !== undefined) where['actorKey'] = filter.actorKey;

    const needsInMemoryFilter =
      filter.capability !== undefined ||
      filter.outcome !== undefined ||
      filter.seqFrom !== undefined ||
      filter.seqTo !== undefined ||
      filter.from !== undefined ||
      filter.to !== undefined;

    if (!needsInMemoryFilter) {
      const page = repo.query({
        ...(Object.keys(where).length > 0 ? { where } : {}),
        orderBy: 'seq',
        dir: 'asc',
        cursor: filter.cursor,
        limit,
      });
      if (!page.ok) return page;
      return ok({
        items: page.value.items.map((r) => r.data),
        ...(page.value.nextCursor !== undefined ? { nextCursor: page.value.nextCursor } : {}),
      });
    }

    const fromMs = filter.from !== undefined ? Date.parse(filter.from) : undefined;
    const toMs = filter.to !== undefined ? Date.parse(filter.to) : undefined;

    const matches: AuditEntry[] = [];
    let cursor = filter.cursor;
    while (matches.length < limit) {
      const page = repo.query({
        ...(Object.keys(where).length > 0 ? { where } : {}),
        orderBy: 'seq',
        dir: 'asc',
        cursor,
        limit: 200,
      });
      if (!page.ok) return page;
      for (const rec of page.value.items) {
        const item = rec.data;
        if (filter.capability !== undefined && item.capability !== filter.capability) continue;
        if (filter.outcome !== undefined && item.outcome !== filter.outcome) continue;
        if (filter.seqFrom !== undefined && item.seq < filter.seqFrom) continue;
        if (filter.seqTo !== undefined && item.seq > filter.seqTo) continue;
        if (fromMs !== undefined && Date.parse(item.occurredAt) < fromMs) continue;
        if (toMs !== undefined && Date.parse(item.occurredAt) > toMs) continue;
        matches.push(item);
        if (matches.length >= limit) break;
      }
      if (!page.value.nextCursor || matches.length >= limit) {
        return ok({
          items: matches,
          ...(page.value.nextCursor !== undefined && matches.length >= limit ? { nextCursor: page.value.nextCursor } : {}),
        });
      }
      cursor = page.value.nextCursor;
    }
    return ok({ items: matches });
  };

  const listAnchors: AuditService['listAnchors'] = (scope, filter = {}) => {
    const limit = Math.max(1, Math.min(200, filter.limit ?? 50));
    const page = scope.repo(auditAnchorRepo).query({
      orderBy: 'seqTo',
      dir: 'asc',
      cursor: filter.cursor,
      limit,
    });
    if (!page.ok) return page;
    return ok({
      items: page.value.items.map((r) => r.data),
      ...(page.value.nextCursor !== undefined ? { nextCursor: page.value.nextCursor } : {}),
    });
  };

  const verifyStoredChain: AuditService['verifyStoredChain'] = (scope, verifyOpts = {}) => {
    const entries: AuditEntry[] = [];
    let cursor: string | undefined;
    while (true) {
      const page = scope.repo(auditEntryRepo).query({
        orderBy: 'seq',
        dir: 'asc',
        cursor,
        limit: 500,
      });
      if (!page.ok) return page;
      for (const rec of page.value.items) entries.push(rec.data);
      if (!page.value.nextCursor) break;
      cursor = page.value.nextCursor;
    }

    let anchors: AuditAnchor[] | undefined;
    if (verifyOpts.verifyAnchors !== false) {
      anchors = [];
      let aCursor: string | undefined;
      while (true) {
        const page = scope.repo(auditAnchorRepo).query({
          orderBy: 'seqTo',
          dir: 'asc',
          cursor: aCursor,
          limit: 500,
        });
        if (!page.ok) return page;
        for (const rec of page.value.items) anchors.push(rec.data);
        if (!page.value.nextCursor) break;
        aCursor = page.value.nextCursor;
      }
    }

    if (verifyOpts.seqFrom !== undefined && anchors) {
      anchors = anchors.filter((a) => a.seqFrom >= verifyOpts.seqFrom!);
    }

    return ok(
      verifyAuditChain(entries, {
        ...(verifyOpts.seqFrom !== undefined ? { seqFrom: verifyOpts.seqFrom } : {}),
        ...(verifyOpts.seqTo !== undefined ? { seqTo: verifyOpts.seqTo } : {}),
        ...(anchors
          ? {
              anchors,
              verifyAnchorSignatures: true,
              ...(verifyOpts.allowUnsignedLocalAnchors === true ? { allowUnsignedLocalAnchors: true } : {}),
              ...(verifyOpts.expectedSignerDid !== undefined
                ? { expectedSignerDid: verifyOpts.expectedSignerDid }
                : options.anchorSigner
                  ? { expectedSignerDid: options.anchorSigner.signerDid }
                  : {}),
              ...(verifyOpts.trustedSigners !== undefined ? { trustedSigners: verifyOpts.trustedSigners } : {}),
            }
          : {}),
        logger: options.logger,
      }),
    );
  };

  const placeLegalHold: AuditService['placeLegalHold'] = (tx, actorIdentifier, holdId) => {
    const aKey = actorKeyFor(actorIdentifier);
    const repo = tx.repo(auditLegalHoldRepo);
    const existing = repo.get(aKey);
    const putRes = repo.put(
      aKey,
      { id: aKey, actorKey: aKey, ...(holdId !== undefined ? { holdId } : {}), placedAt: clock.iso() },
      { expectedRevision: existing ? existing.revision : 0 },
    );
    return putRes.ok ? ok(undefined) : putRes;
  };

  const releaseLegalHold: AuditService['releaseLegalHold'] = (tx, actorIdentifier) => {
    const aKey = actorKeyFor(actorIdentifier);
    const repo = tx.repo(auditLegalHoldRepo);
    const existing = repo.get(aKey);
    if (!existing) return ok(undefined);
    return repo.remove(aKey, { expectedRevision: existing.revision });
  };

  const enforceRetention: AuditService['enforceRetention'] = (tx, retOpts = {}) => {
    if (retOpts.hasLegalHold) {
      return ok({ purgedCount: 0, skippedLegalHold: true });
    }
    const days = retOpts.retentionDays ?? 365;
    if (!Number.isFinite(days) || days < 1) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'retentionDays', code: 'OUT_OF_RANGE' }] }));
    }

    const heldActorKeys = new Set<string>();
    let holdCursor: string | undefined;
    while (true) {
      const holdsPage = tx.repo(auditLegalHoldRepo).query({ cursor: holdCursor, limit: 500 });
      if (!holdsPage.ok) return holdsPage;
      for (const r of holdsPage.value.items) {
        heldActorKeys.add(r.data.actorKey);
      }
      if (!holdsPage.value.nextCursor) break;
      holdCursor = holdsPage.value.nextCursor;
    }

    const cutoffMs = clock.now() - days * 86_400_000;
    const repo = tx.repo(auditEntryRepo);
    const toRemove: Array<{ readonly id: string; readonly revision: number; readonly seq: number; readonly entryHash: string }> = [];
    let skippedLegalHold = false;
    let entryCursor: string | undefined;

    while (true) {
      const page = repo.query({ orderBy: 'seq', dir: 'asc', cursor: entryCursor, limit: 500 });
      if (!page.ok) return page;
      for (const rec of page.value.items) {
        if (heldActorKeys.has(rec.data.actorKey)) {
          skippedLegalHold = true;
          continue;
        }
        if (Date.parse(rec.data.occurredAt) < cutoffMs) {
          toRemove.push({ id: rec.id, revision: rec.revision, seq: rec.data.seq, entryHash: rec.data.entryHash });
        }
      }
      if (!page.value.nextCursor) break;
      entryCursor = page.value.nextCursor;
    }

    if (toRemove.length === 0) return ok({ purgedCount: 0, skippedLegalHold });

    // seq and prevHash continue from the tail record, so it must exist before the last entry can go.
    const tailRepo = tx.repo(auditTailRepo);
    if (!tailRepo.get('tail')) {
      const latest = readLatestEntry(tx);
      if (!latest.ok) return latest;
      if (latest.value) {
        const putTail = tailRepo.put('tail', { id: 'tail', ...latest.value }, { expectedRevision: 0 });
        if (!putTail.ok) return putTail;
      }
    }

    let highest = toRemove[0]!;
    for (const item of toRemove) {
      const rmRes = repo.remove(item.id, { expectedRevision: item.revision });
      if (!rmRes.ok) return rmRes;
      if (item.seq > highest.seq) highest = item;
    }

    const boundaryRepo = tx.repo(auditPurgeBoundaryRepo);
    const boundaryRec = boundaryRepo.get('boundary');
    if (!boundaryRec || highest.seq > boundaryRec.data.seq) {
      const putBoundary = boundaryRepo.put(
        'boundary',
        { id: 'boundary', seq: highest.seq, entryHash: highest.entryHash },
        { expectedRevision: boundaryRec?.revision ?? 0 },
      );
      if (!putBoundary.ok) return putBoundary;
    }

    return ok({ purgedCount: toRemove.length, skippedLegalHold });
  };

  const purgeAllVaultEntries: AuditService['purgeAllVaultEntries'] = (tx) => {
    const repo = tx.repo(auditEntryRepo);
    let erasedCount = 0;
    while (true) {
      const page = repo.query({ orderBy: 'seq', dir: 'asc', limit: 500 });
      if (!page.ok) return page;
      if (page.value.items.length === 0) break;
      for (const rec of page.value.items) {
        const rm = repo.remove(rec.id, { expectedRevision: rec.revision });
        if (!rm.ok) return rm;
        erasedCount += 1;
      }
    }
    const tailRepo = tx.repo(auditTailRepo);
    const tailRec = tailRepo.get('tail');
    if (tailRec) {
      const rmTail = tailRepo.remove('tail', { expectedRevision: tailRec.revision });
      if (!rmTail.ok) return rmTail;
    }
    const boundaryRepo = tx.repo(auditPurgeBoundaryRepo);
    const boundaryRec = boundaryRepo.get('boundary');
    if (boundaryRec) {
      const rmBoundary = boundaryRepo.remove('boundary', { expectedRevision: boundaryRec.revision });
      if (!rmBoundary.ok) return rmBoundary;
    }
    return ok({ erasedCount });
  };

  const exportEntries: AuditService['exportEntries'] = (scope) => {
    const out: AuditEntry[] = [];
    let cursor: string | undefined;
    while (true) {
      const page = scope.repo(auditEntryRepo).query({ orderBy: 'seq', dir: 'asc', cursor, limit: 500 });
      if (!page.ok) return page;
      for (const rec of page.value.items) out.push(rec.data);
      if (!page.value.nextCursor) break;
      cursor = page.value.nextCursor;
    }
    return ok(out);
  };

  return {
    actorKeyFor,
    appendEntry,
    bufferReadDenial,
    flushBufferedDenials,
    pendingCoalesceCount: () => pendingCoalesced.size,
    maybePublishAnchor,
    listEntries,
    listAnchors,
    verifyStoredChain,
    enforceRetention,
    placeLegalHold,
    releaseLegalHold,
    purgeAllVaultEntries,
    exportEntries,
  };
}
