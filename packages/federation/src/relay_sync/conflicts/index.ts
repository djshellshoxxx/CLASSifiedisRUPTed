// F11.S02.M03 Conflict Detection & Resolution (PS-086): all 5 commands/queries + origin-wins sweep & freeze check.
import {
  appError,
  codePointLength,
  defineCommand,
  defineQuery,
  err,
  ok,
  toIso,
  z,
  type AppError,
  type CommandContext,
  type QueryContext,
  type ReadScope,
  type Result,
  type WriteScope,
} from '@classrup/kernel';
import {
  federationSignatureErrors,
  verifyProtocolEnvelope,
  type ProtocolEnvelope,
} from '../../protocol/signatures/index.ts';
import {
  FEDERATION_CONFLICT_ERRORS,
  conflictErr,
  conflictError,
  type FederationConflictErrorCode,
} from './errors.ts';
import {
  CONFLICTS_MODULE,
  CONFLICT_CLASSES,
  CONFLICT_DECIDERS,
  CONFLICT_DECISIONS,
  CONFLICT_KINDS,
  CONFLICT_STATUSES,
  MAX_CONFLICT_CANDIDATES,
  MAX_CONFLICT_NOTE_CODE_POINTS,
  MAX_OPEN_CONFLICTS_PER_AUTHOR,
  PUBLIC_CONFLICT_REVIEW_WINDOW_MS,
  collectAllConflicts,
  computeCandidateDiff,
  conflictCandidateSchema,
  conflictDetectedEvent,
  conflictMachine,
  conflictRecordSchema,
  conflictRepo,
  conflictResolutionSchema,
  conflictResolvedEvent,
  type ConflictCandidate,
  type ConflictDecider,
  type ConflictDecision,
  type ConflictKind,
  type ConflictRecord,
  type ConflictResolution,
  type ConflictStatementClass,
  type ConflictStatus,
  type FieldDiff,
} from './model.ts';

export {
  FEDERATION_CONFLICT_ERRORS,
  conflictErr,
  conflictError,
  type FederationConflictErrorCode,
  CONFLICTS_MODULE,
  CONFLICT_CLASSES,
  CONFLICT_DECIDERS,
  CONFLICT_DECISIONS,
  CONFLICT_KINDS,
  CONFLICT_STATUSES,
  MAX_CONFLICT_CANDIDATES,
  MAX_CONFLICT_NOTE_CODE_POINTS,
  MAX_OPEN_CONFLICTS_PER_AUTHOR,
  PUBLIC_CONFLICT_REVIEW_WINDOW_MS,
  computeCandidateDiff,
  conflictCandidateSchema,
  conflictDetectedEvent,
  conflictMachine,
  conflictRecordSchema,
  conflictRepo,
  conflictResolutionSchema,
  conflictResolvedEvent,
  type ConflictCandidate,
  type ConflictDecider,
  type ConflictDecision,
  type ConflictKind,
  type ConflictRecord,
  type ConflictResolution,
  type ConflictStatementClass,
  type ConflictStatus,
  type FieldDiff,
};

export interface ConflictsOptions {
  /** 'vault' allows both public_projection and commitment; 'relay' holds public_projection only (V07). */
  readonly mode?: 'vault' | 'relay';
  /** Resolves relays currently listed in an author's latest verified portable identity document. */
  readonly listedRelaysFor?: (author: string) => readonly string[] | Promise<readonly string[]>;
  /**
   * Optional verifier for a superseding statement during `resolve` with `decision = 'superseded'`.
   * When omitted, `supersedingEnvelope` / `supersedingEnvelopes` passed in resolve input are verified directly.
   */
  readonly verifySuperseding?: (input: {
    readonly conflict: ConflictRecord;
    readonly supersededByCid: string;
    readonly envelopes?: readonly unknown[];
  }) => Promise<boolean> | boolean;
}

function verifyCandidateEnvelope(raw: unknown): Result<ProtocolEnvelope, AppError> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return err(federationSignatureErrors.make('FED_SIGNATURE_INVALID'));
  }
  const verified = verifyProtocolEnvelope(JSON.stringify(raw));
  if (!verified.ok) return err(federationSignatureErrors.make('FED_SIGNATURE_INVALID'));
  return ok(raw as ProtocolEnvelope);
}

/** Synchronous fail-closed freeze check directly over a transaction ReadScope. */
export function isSubjectFrozen(
  tx: ReadScope,
  subjectRef: string,
): Result<{ readonly frozen: boolean; readonly conflictIds: readonly string[] }, AppError> {
  try {
    const repo = tx.repo(conflictRepo);
    const open = collectAllConflicts(repo).filter(
      (r) =>
        r.data.status === 'open' &&
        (r.data.subjectRef === subjectRef || r.data.freezeScope.includes(subjectRef)),
    );
    return ok({ frozen: open.length > 0, conflictIds: open.map((r) => r.id) });
  } catch {
    return err(appError('DEPENDENCY_UNAVAILABLE', { params: { dependency: 'conflict_store' } }));
  }
}

/**
 * 7-day auto-resolution sweep for open `public_projection` conflicts (origin-wins from author's listed relays,
 * or `drop_all` if none came from a listed relay). Commitment conflicts are NEVER auto-resolved.
 */
export async function sweepPublicProjectionConflicts(
  tx: WriteScope,
  nowMs: number,
  options: Pick<ConflictsOptions, 'listedRelaysFor'> = {},
  emitResolved?: (payload: {
    conflictId: string;
    decision: ConflictDecision;
    statementClass: ConflictStatementClass;
    candidateCids: readonly string[];
    keptCid?: string;
    freezeScope: readonly string[];
    decidedBy: ConflictDecider;
  }) => void,
): Promise<Result<string[], AppError>> {
  const repo = tx.repo(conflictRepo);
  const now = toIso(nowMs);
  const resolvedIds: string[] = [];

  for (const row of collectAllConflicts(repo)) {
    const c = row.data;
    if (c.status !== 'open' || c.statementClass !== 'public_projection') continue;
    const deadlineMs = c.reviewDeadlineAt ? Date.parse(c.reviewDeadlineAt) : Date.parse(c.detectedAt) + PUBLIC_CONFLICT_REVIEW_WINDOW_MS;
    if (nowMs < deadlineMs) continue;

    const listedRelays = options.listedRelaysFor ? [...(await options.listedRelaysFor(c.author))] : [];
    const listedSet = new Set(listedRelays);
    const updatedCandidates = c.candidates.map((cand) => ({
      ...cand,
      fromListedRelay:
        listedRelays.length > 0
          ? cand.receivedFromRelay !== undefined && listedSet.has(cand.receivedFromRelay)
          : cand.fromListedRelay,
    }));
    const listedMatches = updatedCandidates
      .filter((cand) => cand.fromListedRelay)
      .sort((a, b) => Date.parse(a.receivedAt) - Date.parse(b.receivedAt));

    const winner = listedMatches[0];
    const decision: ConflictDecision = winner ? 'origin_wins' : 'drop_all';
    const nextStatus = conflictMachine.next(c.status, 'auto_resolve');
    if (!nextStatus.ok) return nextStatus;

    const resolution: ConflictResolution = {
      decision,
      ...(winner ? { keptCid: winner.cid } : {}),
      decidedBy: 'policy',
      decidedAt: now,
      listedRelaysAtDecision: listedRelays,
    };
    const updated: ConflictRecord = {
      ...c,
      candidates: updatedCandidates,
      status: nextStatus.value,
      resolution,
      updatedAt: now,
    };
    const saved = repo.put(row.id, updated, { expectedRevision: row.revision });
    if (!saved.ok) return saved;
    resolvedIds.push(row.id);
    emitResolved?.({
      conflictId: row.id,
      decision,
      statementClass: c.statementClass,
      candidateCids: updatedCandidates.map((cand) => cand.cid),
      ...(winner ? { keptCid: winner.cid } : {}),
      freezeScope: c.freezeScope,
      decidedBy: 'policy',
    });
  }

  return ok(resolvedIds);
}

/** Extends the 7-day review window by 7 days for open public_projection conflicts involving a suspended peer. */
export function extendConflictWindowForSuspendedPeer(
  tx: WriteScope,
  relayId: string,
  nowMs: number,
): Result<number, AppError> {
  const repo = tx.repo(conflictRepo);
  let extended = 0;
  for (const row of collectAllConflicts(repo)) {
    const c = row.data;
    if (c.status !== 'open' || c.statementClass !== 'public_projection') continue;
    if (!c.candidates.some((cand) => cand.receivedFromRelay === relayId)) continue;
    const baseMs = c.reviewDeadlineAt ? Date.parse(c.reviewDeadlineAt) : Date.parse(c.detectedAt) + PUBLIC_CONFLICT_REVIEW_WINDOW_MS;
    const saved = repo.put(
      row.id,
      { ...c, reviewDeadlineAt: toIso(baseMs + PUBLIC_CONFLICT_REVIEW_WINDOW_MS), updatedAt: toIso(nowMs) },
      { expectedRevision: row.revision },
    );
    if (!saved.ok) return saved;
    extended += 1;
  }
  return ok(extended);
}

/** Builds all 5 F11.S02.M03 commands and queries for registration on the kernel Bus. */
export function conflictsDefinitions(options: ConflictsOptions = {}) {
  const mode = options.mode ?? 'vault';

  const detect = defineCommand({
    name: 'federation.conflict.detect',
    module: CONFLICTS_MODULE,
    capability: 'federation.conflict.detect',
    idempotent: true,
    input: z.strictObject({
      kind: z.enum(CONFLICT_KINDS),
      author: z.string().min(1).max(200),
      chainKey: z.strictObject({ signerKey: z.string().min(1).max(200), stream: z.string().min(1).max(64) }).optional(),
      seq: z.int().min(1).optional(),
      subjectRef: z.string().min(1).max(256).optional(),
      candidates: z.array(z.unknown()).min(1).max(MAX_CONFLICT_CANDIDATES),
      candidateProvenance: z
        .array(
          z.strictObject({
            receivedAt: z.string().optional(),
            receivedFromRelay: z.string().max(200).optional(),
            relayReceipt: z.unknown().optional(),
          }),
        )
        .optional(),
      statementClass: z.enum(CONFLICT_CLASSES),
      freezeScope: z.array(z.string().min(1).max(256)).max(64).optional(),
      requiredSigners: z.array(z.string().min(1).max(200)).max(32).optional(),
    }),
    async handler(ctx: CommandContext, input) {
      if (mode === 'relay' && input.statementClass === 'commitment') {
        return err(appError('FORBIDDEN', { params: { reason: 'relay_public_projection_only' } }));
      }
      if (input.kind === 'key_compromise') {
        if (input.statementClass !== 'commitment' || input.candidates.length !== 1) {
          return err(appError('VALIDATION_FAILED', { fields: [{ path: 'candidates', code: 'key_compromise_requires_one' }] }));
        }
      } else if (input.candidates.length < 2 || input.candidates.length > MAX_CONFLICT_CANDIDATES) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'candidates', code: 'requires_two_to_five' }] }));
      }

      const nowMs = ctx.clock.now();
      const now = toIso(nowMs);
      const listedRelays = options.listedRelaysFor ? new Set(await options.listedRelaysFor(input.author)) : new Set<string>();

      const parsedCandidates: ConflictCandidate[] = [];
      const seenCids = new Set<string>();
      for (let i = 0; i < input.candidates.length; i += 1) {
        const verified = verifyCandidateEnvelope(input.candidates[i]);
        if (!verified.ok) return verified;
        const env = verified.value;
        if (seenCids.has(env.cid)) continue;
        seenCids.add(env.cid);
        const prov = input.candidateProvenance?.[i];
        const receivedFromRelay = prov?.receivedFromRelay;
        parsedCandidates.push({
          cid: env.cid,
          claimedAt: env.createdAt,
          receivedAt: prov?.receivedAt ?? now,
          ...(receivedFromRelay !== undefined ? { receivedFromRelay } : {}),
          fromListedRelay: receivedFromRelay !== undefined && listedRelays.has(receivedFromRelay),
          ...(prov?.relayReceipt !== undefined ? { relayReceipt: prov.relayReceipt } : {}),
          payload: env.payload,
        });
      }

      if (input.kind !== 'key_compromise' && parsedCandidates.length < 2) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'candidates', code: 'distinct_cids_required' }] }));
      }

      const repo = ctx.tx.repo(conflictRepo);
      const all = collectAllConflicts(repo);
      const isForkKind = input.kind === 'fork_seq' || input.kind === 'prev_mismatch';

      // Idempotent merge into existing open ConflictRecord for the same chain position or subjectRef.
      const existing = all.find((r) => {
        if (r.data.status !== 'open') return false;
        if (isForkKind && input.chainKey && input.seq !== undefined) {
          return (
            r.data.author === input.author &&
            r.data.chainKey?.signerKey === input.chainKey.signerKey &&
            r.data.chainKey?.stream === input.chainKey.stream &&
            r.data.seq === input.seq
          );
        }
        return input.subjectRef !== undefined && r.data.subjectRef === input.subjectRef;
      });

      if (existing) {
        const merged = [...existing.data.candidates];
        const have = new Set(merged.map((c) => c.cid));
        let addedAny = false;
        for (const cand of parsedCandidates) {
          if (have.has(cand.cid) || merged.length >= MAX_CONFLICT_CANDIDATES) continue;
          merged.push(cand);
          have.add(cand.cid);
          addedAny = true;
        }
        if (addedAny) {
          const saved = repo.put(
            existing.id,
            { ...existing.data, candidates: merged, updatedAt: now },
            { expectedRevision: existing.revision },
          );
          if (!saved.ok) return saved;
        }
        const openByAuthor = all.filter((r) => r.data.status === 'open' && r.data.author === input.author).length;
        return ok({
          conflictId: existing.id,
          status: 'open' as const,
          freezeScope: existing.data.freezeScope,
          authorQuarantined: openByAuthor >= MAX_OPEN_CONFLICTS_PER_AUTHOR,
        });
      }

      // V08: max 20 open conflicts per author per tenant.
      const openByAuthor = all.filter((r) => r.data.status === 'open' && r.data.author === input.author).length;
      if (openByAuthor >= MAX_OPEN_CONFLICTS_PER_AUTHOR) {
        return conflictErr('FEDERATION_CONFLICT_AUTHOR_LIMIT', { limit: MAX_OPEN_CONFLICTS_PER_AUTHOR });
      }

      const freezeScope =
        input.statementClass === 'commitment'
          ? [...new Set([...(input.freezeScope ?? []), ...(input.subjectRef ? [input.subjectRef] : [])])]
          : [];

      const conflictId = ctx.ids.next();
      const record: ConflictRecord = {
        id: conflictId,
        tenantId: ctx.tenantId,
        kind: input.kind,
        statementClass: input.statementClass,
        author: input.author,
        ...(input.chainKey ? { chainKey: input.chainKey } : {}),
        ...(input.seq !== undefined ? { seq: input.seq } : {}),
        ...(input.subjectRef !== undefined ? { subjectRef: input.subjectRef } : {}),
        candidates: parsedCandidates,
        freezeScope,
        ...(input.requiredSigners ? { requiredSigners: input.requiredSigners } : {}),
        status: 'open',
        detectedAt: now,
        ...(input.statementClass === 'public_projection'
          ? { reviewDeadlineAt: toIso(nowMs + PUBLIC_CONFLICT_REVIEW_WINDOW_MS) }
          : {}),
        createdAt: now,
        updatedAt: now,
      };
      const saved = repo.put(conflictId, record, { expectedRevision: 0 });
      if (!saved.ok) return saved;

      const authorQuarantined = openByAuthor + 1 >= MAX_OPEN_CONFLICTS_PER_AUTHOR;
      ctx.emit(conflictDetectedEvent, {
        aggregate: { type: 'conflict', id: conflictId },
        revision: saved.value.revision,
        payload: {
          conflictId,
          kind: record.kind,
          statementClass: record.statementClass,
          author: record.author,
          ...(record.chainKey ? { chainKey: record.chainKey } : {}),
          ...(record.seq !== undefined ? { seq: record.seq } : {}),
          ...(record.subjectRef !== undefined ? { subjectRef: record.subjectRef } : {}),
          candidates: record.candidates.map((c) => ({
            cid: c.cid,
            ...(c.receivedFromRelay !== undefined ? { receivedFromRelay: c.receivedFromRelay } : {}),
          })),
          freezeScope: record.freezeScope,
          authorQuarantined,
        },
      });

      return ok({
        conflictId,
        status: 'open' as const,
        freezeScope: record.freezeScope,
        authorQuarantined,
      });
    },
  });

  const resolve = defineCommand({
    name: 'federation.conflict.resolve',
    module: CONFLICTS_MODULE,
    capability: 'federation.conflict.resolve',
    idempotent: true,
    input: z.strictObject({
      conflictId: z.string().min(1).max(128),
      expectedRevision: z.int().min(1),
      decision: z.enum(['keep', 'drop_all', 'superseded']),
      keptCid: z.string().min(1).max(200).optional(),
      supersededByCid: z.string().min(1).max(200).optional(),
      supersedingEnvelopes: z.array(z.unknown()).max(32).optional(),
      note: z.string().max(1120).optional(),
    }),
    async handler(ctx: CommandContext, input) {
      if (input.note !== undefined && codePointLength(input.note) > MAX_CONFLICT_NOTE_CODE_POINTS) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'note', code: 'too_long' }] }));
      }
      const repo = ctx.tx.repo(conflictRepo);
      const row = repo.get(input.conflictId);
      if (!row) return err(appError('NOT_FOUND'));
      if (row.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      }
      const c = row.data;
      if (c.status !== 'open') return err(appError('CONFLICT_STATE', { params: { status: c.status } }));

      // V07: relay operators may resolve public_projection conflicts only.
      if (mode === 'relay' && c.statementClass === 'commitment') {
        return err(appError('FORBIDDEN', { params: { reason: 'commitment_vault_only' } }));
      }

      const candidateCids = c.candidates.map((cand) => cand.cid);

      if (c.statementClass === 'commitment') {
        // V04: commitments NEVER allow keep; only drop_all or superseded signed by every required signer.
        if (input.decision === 'keep') {
          return conflictErr('FEDERATION_CONFLICT_NOT_AUTO_RESOLVABLE');
        }
        if (input.decision === 'superseded') {
          if (!input.supersededByCid) {
            return conflictErr('FEDERATION_CONFLICT_INVALID_RESOLUTION');
          }
          if (options.verifySuperseding) {
            const verified = await options.verifySuperseding({
              conflict: c,
              supersededByCid: input.supersededByCid,
              ...(input.supersedingEnvelopes ? { envelopes: input.supersedingEnvelopes } : {}),
            });
            if (!verified) return conflictErr('FEDERATION_CONFLICT_NOT_AUTO_RESOLVABLE');
          } else {
            const envs = input.supersedingEnvelopes ?? [];
            const verifiedEnvs: ProtocolEnvelope[] = [];
            for (const raw of envs) {
              const v = verifyCandidateEnvelope(raw);
              if (!v.ok) return conflictErr('FEDERATION_CONFLICT_INVALID_RESOLUTION');
              verifiedEnvs.push(v.value);
            }
            const required = c.requiredSigners ?? [c.author];
            const signersPresent = new Set(verifiedEnvs.map((e) => e.author));
            const matchesCid = verifiedEnvs.some((e) => e.cid === input.supersededByCid);
            if (!matchesCid || !required.every((signer) => signersPresent.has(signer))) {
              return conflictErr('FEDERATION_CONFLICT_NOT_AUTO_RESOLVABLE');
            }
          }
        }
      } else {
        // V03: public_projection allows keep (keptCid in candidates), drop_all, or superseded.
        if (input.decision === 'keep') {
          if (!input.keptCid || !candidateCids.includes(input.keptCid)) {
            return conflictErr('FEDERATION_CONFLICT_INVALID_RESOLUTION');
          }
        } else if (input.decision === 'superseded') {
          if (!input.supersededByCid) return conflictErr('FEDERATION_CONFLICT_INVALID_RESOLUTION');
          if (options.verifySuperseding) {
            const verified = await options.verifySuperseding({
              conflict: c,
              supersededByCid: input.supersededByCid,
              ...(input.supersedingEnvelopes ? { envelopes: input.supersedingEnvelopes } : {}),
            });
            if (!verified) return conflictErr('FEDERATION_CONFLICT_INVALID_RESOLUTION');
          } else if (input.supersedingEnvelopes && input.supersedingEnvelopes.length > 0) {
            const v = verifyCandidateEnvelope(input.supersedingEnvelopes[0]);
            if (!v.ok || v.value.cid !== input.supersededByCid) {
              return conflictErr('FEDERATION_CONFLICT_INVALID_RESOLUTION');
            }
            const extSupersedes = v.value.ext?.['supersedes'];
            const supersedes = Array.isArray(extSupersedes) ? extSupersedes.map(String) : [];
            const seqOk = c.seq === undefined || v.value.seq > c.seq;
            if (!seqOk || !candidateCids.every((cid) => supersedes.includes(cid))) {
              return conflictErr('FEDERATION_CONFLICT_INVALID_RESOLUTION');
            }
          } else {
            return conflictErr('FEDERATION_CONFLICT_INVALID_RESOLUTION');
          }
        }
      }

      const eventAction = input.decision === 'superseded' ? 'supersede' : 'resolve';
      const nextStatus = conflictMachine.next(c.status, eventAction);
      if (!nextStatus.ok) return nextStatus;

      const decidedBy: ConflictDecider = mode === 'relay' ? 'operator' : 'principal';
      const now = toIso(ctx.clock.now());
      const resolution: ConflictResolution = {
        decision: input.decision,
        ...(input.decision === 'keep' && input.keptCid ? { keptCid: input.keptCid } : {}),
        decidedBy,
        decidedAt: now,
        ...(input.note !== undefined ? { note: input.note } : {}),
      };

      const updated: ConflictRecord = {
        ...c,
        status: nextStatus.value,
        resolution,
        ...(input.decision === 'superseded' && input.supersededByCid ? { supersededByCid: input.supersededByCid } : {}),
        updatedAt: now,
      };
      const saved = repo.put(row.id, updated, { expectedRevision: input.expectedRevision });
      if (!saved.ok) return saved;

      ctx.emit(conflictResolvedEvent, {
        aggregate: { type: 'conflict', id: row.id },
        revision: saved.value.revision,
        payload: {
          conflictId: row.id,
          decision: input.decision,
          statementClass: c.statementClass,
          candidateCids,
          ...(input.decision === 'keep' && input.keptCid ? { keptCid: input.keptCid } : {}),
          ...(input.decision === 'superseded' && input.supersededByCid ? { supersededByCid: input.supersededByCid } : {}),
          freezeScope: c.freezeScope,
          decidedBy,
        },
      });

      return ok({ conflictId: row.id, revision: saved.value.revision, status: nextStatus.value });
    },
  });

  const list = defineQuery({
    name: 'federation.conflict.list',
    module: CONFLICTS_MODULE,
    capability: 'federation.conflict.read',
    input: z.strictObject({
      status: z.enum(['open', 'all']).default('open'),
      statementClass: z.enum(CONFLICT_CLASSES).optional(),
      cursor: z.string().max(2000).optional(),
      limit: z.int().min(1).max(50).default(50),
    }),
    handler(ctx: QueryContext, input) {
      const repo = ctx.tx.repo(conflictRepo);
      const where: Partial<Record<'status' | 'statementClass', string>> = {};
      if (input.status === 'open') where.status = 'open';
      if (input.statementClass !== undefined) where.statementClass = input.statementClass;
      const page = repo.query({
        where,
        limit: input.limit,
        ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
      });
      if (!page.ok) return page;
      return ok({
        items: page.value.items.map((r) => ({ ...r.data, revision: r.revision })),
        ...(page.value.nextCursor ? { nextCursor: page.value.nextCursor } : {}),
      });
    },
  });

  const get = defineQuery({
    name: 'federation.conflict.get',
    module: CONFLICTS_MODULE,
    capability: 'federation.conflict.read',
    input: z.strictObject({
      conflictId: z.string().min(1).max(128),
    }),
    handler(ctx: QueryContext, input) {
      const row = ctx.tx.repo(conflictRepo).get(input.conflictId);
      if (!row) return err(appError('NOT_FOUND'));
      return ok({
        conflict: { ...row.data, revision: row.revision },
        diff: computeCandidateDiff(row.data.candidates),
      });
    },
  });

  const isFrozen = defineQuery({
    name: 'federation.conflict.is_frozen',
    module: CONFLICTS_MODULE,
    capability: 'federation.conflict.check',
    input: z.strictObject({
      subjectRef: z.string().min(1).max(256),
    }),
    handler(ctx: QueryContext, input) {
      return isSubjectFrozen(ctx.tx, input.subjectRef);
    },
  });

  return {
    detect,
    resolve,
    list,
    get,
    isFrozen,
    all: [detect, resolve, list, get, isFrozen] as const,
  };
}
