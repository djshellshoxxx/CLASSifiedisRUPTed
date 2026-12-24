import { appError, defineCommand, defineEvent, defineQuery, defineRepo, err, isUuidV7, ok, z, type CommandContext, intakeQuarantineSchema, quarantiningIntake } from '@classrup/kernel';
import { verifyEnvelope, type VerifiedEnvelope } from '@classrup/federation';
import { WANT_TYPE, parseWant } from '../cycle_matching/admission.ts';
import { VALUE_MINOR } from '../cycle_matching/index.ts';
import { CONSENT_TYPE, PROPOSAL_TYPE, RESERVATION_RELEASE_TYPE, WITHDRAWAL_TYPE, conflictingSubjects, evaluateCoordination, freezeConflict, ingestCoordination, openCoordination, reviseCoordination, type CoordinationState, type Feasibility, type Proposal } from './index.ts';

const safeInteger = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const identifier = z.string().min(1).max(512);
const subjectIdentifier = z.string().min(1).max(256).refine(v => !/[\u0000-\u001f\u007f]/u.test(v), 'Invalid subject identifier');
const edge = z.strictObject({ giverId: identifier, receiverId: identifier, inventoryItemId: identifier, listingCid: identifier, wantCid: identifier, receiverOfferingListingCid: identifier.optional(), valueMinor: z.string().regex(VALUE_MINOR), currency: z.string().regex(/^[A-Z]{3}$/), distanceBucket: z.int().min(0).max(4), wantCreatedAt: safeInteger });
const MAX_ORDINARY_EVIDENCE = 200;
// A terminal withdrawal, fork freeze, or reservation release must remain durable even when a participant fills the normal budget.
// Only one extra slot is needed: subsequent input cannot grow a terminal state's evidence.
function withinEvidenceBudget(state: { readonly evidence: readonly { readonly envelope: { readonly type: string } }[]; readonly status: string; readonly reason?: string | null }): boolean {
  const lastType = state.evidence.at(-1)?.envelope.type;
  return state.evidence.length <= MAX_ORDINARY_EVIDENCE
    || state.evidence.length === MAX_ORDINARY_EVIDENCE + 1
      && (
        ((state.status === 'cancelled' || state.status === 'declined') && lastType === WITHDRAWAL_TYPE)
        || (state.status === 'frozen' && lastType === RESERVATION_RELEASE_TYPE)
        || (state.status === 'frozen' && state.reason === 'fork_detected' && lastType === PROPOSAL_TYPE)
      );
}
const envelopeSchema = z.strictObject({ v: z.literal(1), type: identifier, cid: identifier, author: identifier, createdAt: identifier, seq: safeInteger, prev: identifier.nullable(), payload: z.unknown(), ext: z.record(z.string().max(512), z.unknown()), sig: identifier });
export const coordinationSchema = z.strictObject({
  proposal: z.strictObject({ snapshot: z.strictObject({ subjectId: subjectIdentifier, coordinatorId: identifier, revisionNo: z.int().min(1).max(20), previousHash: identifier.nullable(), legs: z.array(edge).min(2).max(8), createdAt: safeInteger, consentDeadline: safeInteger, executionWindowMs: safeInteger }), revisionHash: identifier }),
  status: z.enum(['proposed', 'committed', 'cancelled', 'declined', 'frozen']), reason: z.string().max(100).nullable(),
  evidence: z.array(z.strictObject({ envelope: envelopeSchema, receivedAtLocal: safeInteger })).min(1).max(MAX_ORDINARY_EVIDENCE + 1),
  consentCids: z.record(z.string().max(512), identifier), reservationCids: z.record(z.string().max(512), identifier), lastObservedAt: safeInteger, committedLocallyAt: safeInteger.nullable(), commitFeasibility: z.strictObject({ revisionHash: identifier, checkedAt: safeInteger, feasible: z.boolean() }).nullable(),
}).refine(withinEvidenceBudget, 'Evidence budget exceeded');
const recordSchema = z.strictObject({ ownerId: identifier, state: coordinationSchema });
export const coordinationRepo = defineRepo({ type: 'mutiny.coordination', schema: recordSchema, indexes: { owner: d => d.ownerId } });
export const wantRepo = defineRepo({ type: 'mutiny.want', schema: z.strictObject({ ownerId: identifier, envelope: envelopeSchema, receivedAtLocal: safeInteger }), indexes: { author: d => d.envelope.author } });
const changed = defineEvent('mutiny.coordination.changed', 1, 'P2', z.strictObject({ subjectId: identifier, status: identifier }));
// Emitted only for newly accepted signed evidence, never from a raw file or a UI action.
const observed = defineEvent('mutiny.coordination.observed', 1, 'P2', z.strictObject({
  subjectId: identifier, participantIds: z.array(identifier).min(2).max(8), actorId: identifier,
}));
const wantRetained = defineEvent('mutiny.want.retained', 1, 'P2', z.strictObject({ cid: identifier }));
export const barterQuarantineRepo = defineRepo({ type: 'mutiny.intake_quarantine', schema: intakeQuarantineSchema, indexes: { at: (d) => d.refusedAt } });
export interface MutinyOptions {
  /** Check the actual local inventory inside this same kernel transaction, never a UI boolean. */
  readonly hasLocalReservation: (ctx: CommandContext, proposal: Proposal, principal: string) => boolean;
  /** Fresh local signed-projection rechecking; a caller-supplied report cannot commit a cycle. */
  readonly checkFeasibility: (ctx: CommandContext, proposal: Proposal) => Promise<Feasibility>;
  /** Release own holds in this same transaction when coordination terminates. */
  readonly releaseLocalReservations: (ctx: CommandContext, subjectId: string) => void;
}
/** Reverify durable evidence before trusting cached state; imported backups cannot turn fake signatures into consent. */
async function reconstructCoordination(input: unknown, trustLocalVerdict: boolean): Promise<CoordinationState> {
  const parsed = coordinationSchema.parse(input);
  const evidence = [];
  for (const entry of parsed.evidence) {
    const envelope = await verifyEnvelope(entry.envelope, { now: Math.max(parsed.lastObservedAt, entry.receivedAtLocal) });
    evidence.push({ envelope, receivedAtLocal: entry.receivedAtLocal });
  }
  // Rebuild the proposal/head from signed coordinator evidence, not the untrusted cached snapshot.
  const revisions = evidence.filter(e => e.envelope.type === PROPOSAL_TYPE);
  if (!revisions[0]) throw new TypeError('Missing proposal evidence');
  let state = await openCoordination(revisions[0].envelope, parsed.proposal.snapshot.coordinatorId, revisions[0].receivedAtLocal);
  const allowUntrustedPostCommitReplay = !trustLocalVerdict
    && parsed.committedLocallyAt !== null
    && parsed.commitFeasibility !== null
    && (parsed.status === 'committed'
      || (parsed.status === 'frozen' && (parsed.reason === 'reservation_released' || parsed.reason === 'reservation_expired' || parsed.reason === 'local_reservation_lost' || parsed.reason === 'restore_requires_review')));
  function replayCommit(): void {
    if ((trustLocalVerdict || allowUntrustedPostCommitReplay) && parsed.committedLocallyAt !== null && parsed.commitFeasibility && state.status === 'proposed' && state.lastObservedAt <= parsed.committedLocallyAt) {
      state = evaluateCoordination(state, parsed.commitFeasibility, parsed.committedLocallyAt);
    }
  }
  let replayedClearedCommit = false;
  for (const entry of evidence.slice(1)) {
    // Re-verifying an already restored frozen reservation_released record (where committedLocallyAt was cleared)
    // still requires passing the pre-deadline consent+reservation gate before replaying a post-deadline signed release.
    if (parsed.status === 'frozen' && parsed.reason === 'reservation_released'
      && parsed.committedLocallyAt === null
      && entry.envelope.type === RESERVATION_RELEASE_TYPE && state.status === 'proposed'
      && entry.receivedAtLocal >= state.proposal.snapshot.consentDeadline
      && state.lastObservedAt < state.proposal.snapshot.consentDeadline) {
      state = evaluateCoordination(state, { revisionHash: state.proposal.revisionHash, checkedAt: state.lastObservedAt, feasible: true }, state.lastObservedAt);
      replayedClearedCommit = true;
    }
    if (entry.envelope.type === PROPOSAL_TYPE) state = await reviseCoordination(state, entry.envelope, entry.receivedAtLocal);
    else state = await ingestCoordination(state, entry.envelope, entry.receivedAtLocal);
    replayCommit();
  }
  replayCommit();
  if (trustLocalVerdict && parsed.committedLocallyAt !== null && state.committedLocallyAt === null) throw new TypeError('Unsupported cached commitment');
  if (state.proposal.revisionHash !== parsed.proposal.revisionHash) throw new TypeError('Cached proposal mismatch');
  // Local conflicts/terminal clock decisions are retained; committed status must be freshly re-evaluated.
  if (parsed.status === 'frozen' && (state.status === 'proposed' || state.status === 'committed')) {
    // Saved local decisions do not replace terminal outcomes from evidence replay.
    if (parsed.reason === 'restore_requires_review') {
      state = { ...state, status: 'frozen', reason: 'restore_requires_review', committedLocallyAt: null, commitFeasibility: null };
    } else if (parsed.reason === 'reservation_expired' || parsed.reason === 'local_reservation_lost' || parsed.reason === 'reservation_released') {
      state = { ...state, status: 'frozen', reason: parsed.reason };
    } else state = freezeConflict(state);
  }
  // Restore cannot prove historical feasibility. Keep previously committed exchanges frozen for explicit recovery
  // and clear unverified or synthetic local commit metadata.
  if (!trustLocalVerdict) {
    if (state.status === 'committed' || (parsed.committedLocallyAt !== null && parsed.status === 'committed')) {
      state = { ...state, status: 'frozen', reason: 'restore_requires_review', committedLocallyAt: null, commitFeasibility: null };
    } else if (state.committedLocallyAt !== null || state.commitFeasibility !== null) {
      state = { ...state, committedLocallyAt: null, commitFeasibility: null };
    }
  } else if (replayedClearedCommit && (state.committedLocallyAt !== null || state.commitFeasibility !== null)) {
    state = { ...state, committedLocallyAt: null, commitFeasibility: null };
  }
  const noCommit: Feasibility = { revisionHash: state.proposal.revisionHash, feasible: false, checkedAt: parsed.lastObservedAt };
  return evaluateCoordination(state, noCommit, parsed.lastObservedAt);
}
export function mutinyDefinitions(options: MutinyOptions) {
  // Feasibility can only promote a proposed state with all participant evidence.
  // Unrelated graph failures must not obstruct terminal evidence or release paths.
  // Keep evaluateCoordination, reservation checks and signed evidence validation authoritative.
  function checkCommitFeasibility(ctx: CommandContext, state: CoordinationState): Promise<Feasibility> {
    const needsGraph = state.status === 'proposed' && state.proposal.snapshot.legs.every(({ giverId }) =>
      Object.hasOwn(state.consentCids, giverId) && Object.hasOwn(state.reservationCids, giverId));
    return needsGraph ? options.checkFeasibility(ctx, state.proposal)
      : Promise.resolve({ revisionHash: state.proposal.revisionHash, checkedAt: ctx.clock.now(), feasible: false });
  }
  const retainWant = defineCommand({ name: 'mutiny.want.retain', module: 'F02.S02.M04', capability: 'mutiny.want.retain', idempotent: true,
    input: z.strictObject({ envelope: z.unknown() }),
    handler: quarantiningIntake(barterQuarantineRepo, 'mutiny.want.retain', ['VALIDATION_FAILED', 'PRECONDITION_FAILED'], async (ctx, input: { envelope?: unknown }) => {
      if (ctx.actor.kind !== 'user') return err(appError('FORBIDDEN'));
      try {
        const envelope = await verifyEnvelope(input.envelope, { expectedType: WANT_TYPE, now: ctx.clock.now() });
        const want = parseWant(envelope.payload);
        if (Date.parse(want.expiresAt) <= ctx.clock.now()) return err(appError('PRECONDITION_FAILED'));
        const repo = ctx.tx.repo(wantRepo);
        const previous = repo.get(envelope.cid);
        if (previous) return ok(previous);
        const count = repo.query({ limit: 500 });
        if (!count.ok) return count;
        if (count.value.items.length >= 500 || count.value.nextCursor) return err(appError('PRECONDITION_FAILED'));
        const stored = repo.put(envelope.cid, { ownerId: ctx.actor.id, envelope, receivedAtLocal: ctx.clock.now() }, { expectedRevision: 0 });
        if (!stored.ok) return stored;
        ctx.emit(wantRetained, { aggregate: { type: 'want', id: envelope.cid }, revision: stored.value.revision, payload: { cid: envelope.cid } });
        return ok(stored.value);
      } catch { return err(appError('VALIDATION_FAILED')); }
    }),
  });
  const ingest = defineCommand({ name: 'mutiny.coordination.ingest', module: 'F02.S03.M01', capability: 'mutiny.coordination.ingest', idempotent: true,
    input: z.strictObject({ envelope: z.unknown(), expectedRevision: z.int().min(0) }),
    handler: quarantiningIntake(barterQuarantineRepo, 'mutiny.coordination.ingest', ['VALIDATION_FAILED', 'PRECONDITION_FAILED', 'NOT_FOUND'], async (ctx, input: { envelope?: unknown; expectedRevision: number }) => {
      if (ctx.actor.kind !== 'user') return err(appError('FORBIDDEN'));
      try {
        const envelope = await verifyEnvelope(input.envelope, { now: ctx.clock.now() });
        const payload = envelope.payload as Record<string, unknown>;
        if (!payload || typeof payload !== 'object' || typeof payload.subjectId !== 'string') return err(appError('VALIDATION_FAILED'));
        const repo = ctx.tx.repo(coordinationRepo);
        const previous = repo.get(payload.subjectId);
        if ((previous?.revision ?? 0) !== input.expectedRevision) return err(appError('CONFLICT_REVISION', { params: { currentRevision: previous?.revision ?? 0 } }));
        if (previous && previous.data.ownerId !== ctx.actor.id) return err(appError('NOT_FOUND'));
        const all = repo.query({ where: { owner: ctx.actor.id }, limit: 500 });
        if (!all.ok) return all;
        if (all.value.nextCursor || (!previous && all.value.items.length >= 100)) return err(appError('PRECONDITION_FAILED'));
        if (!previous && all.value.items.filter(r => ['proposed', 'committed'].includes(r.data.state.status)).length >= 5) return err(appError('PRECONDITION_FAILED'));
        let state: CoordinationState;
        if (!previous) state = await openCoordination(envelope, ctx.actor.id, ctx.clock.now());
        else {
          const before = await reconstructCoordination(previous.data.state, true);
          if (envelope.author === ctx.actor.id && envelope.type === CONSENT_TYPE && !options.hasLocalReservation(ctx, before.proposal, ctx.actor.id)) return err(appError('PRECONDITION_FAILED'));
          state = envelope.type === PROPOSAL_TYPE ? await reviseCoordination(before, envelope, ctx.clock.now()) : await ingestCoordination(before, envelope, ctx.clock.now());
        }
        if (!withinEvidenceBudget(state)) return err(appError('PRECONDITION_FAILED'));
        const report = await checkCommitFeasibility(ctx, state);
        const ownsHold = options.hasLocalReservation(ctx, state.proposal, ctx.actor.id);
        if (state.status === 'committed' && !ownsHold) state = { ...freezeConflict(state), reason: 'local_reservation_lost' };
        state = evaluateCoordination(state, { ...report, feasible: report.feasible && ownsHold }, ctx.clock.now());
        const others = await Promise.all(all.value.items.filter(r => r.id !== payload.subjectId).map(async r => ({ record: r, state: await reconstructCoordination(r.data.state, true) })));
        const conflicts = new Set(conflictingSubjects([state, ...others.map(r => r.state)], ctx.clock.now()));
        if (conflicts.has(state.proposal.snapshot.subjectId)) state = freezeConflict(state);
        for (const other of others) {
          if (!conflicts.has(other.record.id)) continue;
          const frozen = freezeConflict(other.state);
          const saved = repo.put(other.record.id, { ownerId: ctx.actor.id, state: coordinationSchema.parse(frozen) }, { expectedRevision: other.record.revision });
          if (!saved.ok) return saved;
          options.releaseLocalReservations(ctx, other.record.id);
          ctx.emit(changed, { aggregate: { type: 'coordination', id: other.record.id }, revision: saved.value.revision, payload: { subjectId: other.record.id, status: frozen.status } });
        }
        const saved = repo.put(state.proposal.snapshot.subjectId, { ownerId: ctx.actor.id, state: coordinationSchema.parse(state) }, { expectedRevision: input.expectedRevision });
        if (!saved.ok) return saved;
        if (['cancelled', 'declined', 'frozen'].includes(state.status)) options.releaseLocalReservations(ctx, state.proposal.snapshot.subjectId);
        ctx.emit(changed, { aggregate: { type: 'coordination', id: saved.value.id }, revision: saved.value.revision, payload: { subjectId: saved.value.id, status: state.status } });
        const newEvidence = state.evidence.some(e => e.envelope.cid === envelope.cid)
          && !previous?.data.state.evidence.some(e => e.envelope.cid === envelope.cid);
        // The inbox uses UUID references. Older opaque subject IDs remain supported without alerts.
        if (newEvidence && isUuidV7(saved.value.id)) ctx.emit(observed, {
          aggregate: { type: 'coordination', id: saved.value.id }, revision: saved.value.revision,
          payload: { subjectId: saved.value.id, participantIds: state.proposal.snapshot.legs.map(leg => leg.giverId), actorId: envelope.author },
        });
        return ok(saved.value);
      } catch { return err(appError('VALIDATION_FAILED')); }
    }),
  });
  const refresh = defineCommand({ name: 'mutiny.coordination.refresh', module: 'F02.S03.M01', capability: 'mutiny.coordination.ingest', idempotent: true,
    input: z.strictObject({ recoveryOnly: z.boolean().optional() }),
    async handler(ctx, input) {
      if (ctx.actor.kind !== 'user') return err(appError('FORBIDDEN'));
      try {
        const repo = ctx.tx.repo(coordinationRepo);
        const all = repo.query({ where: { owner: ctx.actor.id }, limit: 100 });
        if (!all.ok) return all;
        if (all.value.nextCursor) return err(appError('PRECONDITION_FAILED'));
        const refreshed = [];
        for (const record of all.value.items) {
          const reconstructed = await reconstructCoordination(record.data.state, true);
          // Apply the monotonic consent deadline before consulting the matching graph.
          // An expired proposal cannot commit and must release its holds even if the graph is unavailable.
          const now = ctx.clock.now();
          const state = evaluateCoordination(reconstructed, { revisionHash: reconstructed.proposal.revisionHash, checkedAt: now, feasible: false }, now);
          // Recovery is a separate transaction: never promote a proposal or request graph data.
          // A previously committed state still requires its actual local hold.
          const report = input.recoveryOnly === true
            ? { revisionHash: state.proposal.revisionHash, checkedAt: ctx.clock.now(), feasible: false }
            : await checkCommitFeasibility(ctx, state);
          const ownsHold = input.recoveryOnly === true && state.status !== 'committed'
            ? false : options.hasLocalReservation(ctx, state.proposal, ctx.actor.id);
          const checked = evaluateCoordination(state, { ...report, feasible: report.feasible && ownsHold }, ctx.clock.now());
          const updated = checked.status === 'committed' && !ownsHold ? { ...freezeConflict(checked), reason: 'local_reservation_lost' } : checked;
          refreshed.push({ record, state: updated });
        }
        const conflicts = new Set(conflictingSubjects(refreshed.map(r => r.state), ctx.clock.now()));
        for (const item of refreshed) {
          const state = conflicts.has(item.record.id) ? freezeConflict(item.state) : item.state;
          const saved = repo.put(item.record.id, { ownerId: ctx.actor.id, state: coordinationSchema.parse(state) }, { expectedRevision: item.record.revision });
          if (!saved.ok) return saved;
          if (['cancelled', 'declined', 'frozen'].includes(state.status)) options.releaseLocalReservations(ctx, item.record.id);
          ctx.emit(changed, { aggregate: { type: 'coordination', id: item.record.id }, revision: saved.value.revision, payload: { subjectId: item.record.id, status: state.status } });
        }
        return ok({ refreshed: refreshed.length });
      } catch { return err(appError('VALIDATION_FAILED')); }
    },
  });
  const list = defineQuery({ name: 'mutiny.coordination.list', module: 'F02.S03.M01', capability: 'mutiny.coordination.read', input: z.strictObject({}),
    handler(ctx) { if (ctx.actor.kind !== 'user') return err(appError('FORBIDDEN')); return ctx.tx.repo(coordinationRepo).query({ where: { owner: ctx.actor.id }, limit: 100 }); },
  });
  const listWants = defineQuery({ name: 'mutiny.want.list', module: 'F02.S02.M04', capability: 'mutiny.want.read', input: z.strictObject({}),
    handler(ctx) { if (ctx.actor.kind !== 'user') return err(appError('FORBIDDEN')); return ctx.tx.repo(wantRepo).query({ limit: 500 }); },
  });
  return { retainWant, ingest, refresh, list, listWants, all: [retainWant, ingest, refresh, list, listWants] as const };
}

/** Backup codec normalization must persist this returned value, never just discard it after validation. */
export async function normalizeCoordinationRecord(input: unknown): Promise<z.output<typeof recordSchema>> {
  const record = recordSchema.parse(input);
  const state = await validateCoordinationRecord(record.state);
  return { ownerId: record.ownerId, state: coordinationSchema.parse(state) };
}
export async function validateWantRecord(input: unknown): Promise<void> {
  const record = wantRepo.schema.parse(input);
  const envelope = await verifyEnvelope(record.envelope, { expectedType: WANT_TYPE, now: record.receivedAtLocal });
  parseWant(envelope.payload);
}

/** Restore boundary: cached commit feasibility is not authority; previous commitments freeze for explicit recovery. */
export function validateCoordinationRecord(input: unknown): Promise<CoordinationState> {
  return reconstructCoordination(input, false);
}
