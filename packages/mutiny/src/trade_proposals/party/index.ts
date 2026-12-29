// F02.S01.M02 Proposal party roster (ADR-0016 local-first).
import {
  appError,
  defineCommand,
  defineErrors,
  defineEvent,
  defineQuery,
  defineRepo,
  err,
  ok,
  z,
  type AppError,
  type Result,
} from '@classrup/kernel';
import { classification } from '@classrup/privacy';
import {
  MAX_OPEN_SUBJECTS,
  formatIsoMs,
  mailboxHintSchema,
  mutinyCidSchema,
  mutinyDidSchema,
  mutinyIdSchema,
  mutinyTimestampSchema,
  requireUserActor,
  subjectTypeCoreSchema,
  type MailboxHint,
  type MutinyBlockPort,
  type MutinyParticipationLimitPort,
  type SubjectTypeCore,
} from '../../shared.ts';

export const PARTY_ROSTER_MODULE = 'F02.S01.M02' as const;
export const PROPOSAL_PARTY_SCHEMA = 'classrup.mutiny.proposal_party/v1' as const;

export const partyRosterErrors = defineErrors({
  MUTINY_ROSTER_SIZE: { status: 422, retryable: false },
  MUTINY_PARTICIPANT_DUPLICATE: { status: 422, retryable: false },
  MUTINY_PARTY_UNREACHABLE: { status: 422, retryable: false },
  MUTINY_PARTY_LIMIT: { status: 409, retryable: false },
  MUTINY_ROSTER_MISMATCH: { status: 409, retryable: false },
});

export const partyRoleSchema = z.enum(['coordinator', 'participant']);
export type PartyRole = z.output<typeof partyRoleSchema>;

export const partyStatusSchema = z.enum(['active', 'left', 'removed']);
export type PartyStatus = z.output<typeof partyStatusSchema>;

export const partyLeftReasonSchema = z.enum([
  'declined',
  'withdrew',
  'unavailable',
  'timeout',
  'fork_frozen',
  'locally_removed',
]);
export type PartyLeftReason = z.output<typeof partyLeftReasonSchema>;

export const mailboxBasisSchema = z.enum(['verified_projection', 'snapshot_claim']);
export type MailboxBasis = z.output<typeof mailboxBasisSchema>;

export const proposalPartySchema = z.strictObject({
  id: mutinyIdSchema,
  tenantId: mutinyIdSchema,
  subjectType: subjectTypeCoreSchema,
  subjectId: mutinyIdSchema,
  actorId: mutinyDidSchema,
  position: z.int().min(0).max(7),
  role: partyRoleSchema,
  isLocal: z.boolean(),
  mailboxHints: z.array(mailboxHintSchema).min(1).max(3),
  mailboxBasis: mailboxBasisSchema,
  projectionCid: mutinyCidSchema.optional(),
  origin: z.enum(['local', 'peer']),
  status: partyStatusSchema,
  leftReason: partyLeftReasonSchema.optional(),
  joinedAt: mutinyTimestampSchema,
  leftAt: mutinyTimestampSchema.optional(),
  revision: z.int().min(1),
  createdAt: mutinyTimestampSchema,
  updatedAt: mutinyTimestampSchema,
});
export type ProposalParty = z.output<typeof proposalPartySchema>;

export const proposalPartyRepo = defineRepo({
  type: 'mutiny.proposal_party',
  schema: proposalPartySchema,
  indexes: {
    subject: (d) => d.subjectId,
    subjectActor: (d) => `${d.subjectId}\u0000${d.actorId}`,
    actorStatus: (d) => `${d.actorId}\u0000${d.status}`,
  },
});

export const PROPOSAL_PARTY_CLASSIFICATION_MAP: classification.ClassificationMap = Object.freeze({
  schema: PROPOSAL_PARTY_SCHEMA,
  fields: Object.fromEntries(
    classification.fieldPathsOfZod(proposalPartySchema).map((path) => [path, { class: 'P2' as const }]),
  ),
});
try {
  classification.registerClassification(PROPOSAL_PARTY_CLASSIFICATION_MAP);
} catch {
  // Idempotent across repeated module loads.
}

export const partyJoinedEvent = defineEvent(
  'mutiny.party.joined',
  1,
  'P2',
  z.strictObject({
    subjectType: subjectTypeCoreSchema,
    subjectId: mutinyIdSchema,
    actorId: mutinyDidSchema,
    position: z.int().min(0).max(7),
    role: partyRoleSchema,
    origin: z.enum(['local', 'peer']),
  }),
);

export const partyLeftEvent = defineEvent(
  'mutiny.party.left',
  1,
  'P2',
  z.strictObject({
    subjectType: subjectTypeCoreSchema,
    subjectId: mutinyIdSchema,
    actorId: mutinyDidSchema,
    position: z.int().min(0).max(7),
    reason: partyLeftReasonSchema,
  }),
);

export interface JoinPartyEntry {
  readonly actorId: string;
  readonly position: number;
  readonly role: PartyRole;
  readonly mailboxHints?: readonly MailboxHint[];
  readonly projectionCid?: string;
}

/** Pure validation of roster size, uniqueness, positions, single coordinator, and mailbox reachability. */
export function validateRosterInput(
  subjectType: SubjectTypeCore,
  parties: readonly JoinPartyEntry[],
): Result<void, AppError> {
  if (parties.length < 2 || parties.length > 8) {
    return err(partyRosterErrors.make('MUTINY_ROSTER_SIZE'));
  }
  if (subjectType === 'trade_proposal' && parties.length !== 2) {
    return err(partyRosterErrors.make('MUTINY_ROSTER_SIZE'));
  }
  const seenActors = new Set<string>();
  const seenPositions = new Set<number>();
  let coordinators = 0;
  for (const p of parties) {
    if (seenActors.has(p.actorId)) {
      return err(partyRosterErrors.make('MUTINY_PARTICIPANT_DUPLICATE'));
    }
    seenActors.add(p.actorId);
    if (!Number.isInteger(p.position) || p.position < 0 || p.position >= parties.length || seenPositions.has(p.position)) {
      return err(partyRosterErrors.make('MUTINY_ROSTER_SIZE'));
    }
    seenPositions.add(p.position);
    if (p.role === 'coordinator') coordinators += 1;
    if (!p.mailboxHints || p.mailboxHints.length < 1 || p.mailboxHints.length > 3) {
      return err(partyRosterErrors.make('MUTINY_PARTY_UNREACHABLE'));
    }
  }
  if (coordinators !== 1) {
    return err(partyRosterErrors.make('MUTINY_ROSTER_SIZE'));
  }
  return ok(undefined);
}

export interface PartyRosterOptions {
  readonly blockPort?: MutinyBlockPort;
  readonly limitPort?: MutinyParticipationLimitPort;
  readonly resolveVerifiedHints?: (actorId: string) => { readonly hints: readonly MailboxHint[]; readonly projectionCid?: string } | undefined;
  readonly headPartiesForSubject?: (subjectId: string) => readonly { readonly actorId: string; readonly position: number; readonly role: PartyRole }[] | undefined;
}

export function partyRosterDefinitions(options: PartyRosterOptions = {}) {
  const join = defineCommand({
    name: 'mutiny.party.join',
    module: PARTY_ROSTER_MODULE,
    capability: 'mutiny.party.join',
    idempotent: true,
    input: z.strictObject({
      subjectType: subjectTypeCoreSchema,
      subjectId: mutinyIdSchema,
      origin: z.enum(['local', 'peer']).optional(),
      parties: z
        .array(
          z.strictObject({
            actorId: mutinyDidSchema,
            position: z.int().min(0).max(7),
            role: partyRoleSchema,
            mailboxHints: z.array(mailboxHintSchema).min(1).max(3).optional(),
            projectionCid: mutinyCidSchema.optional(),
          }),
        )
        .min(2)
        .max(8),
    }),
    handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const localPrincipal = actor.value;
      const origin = input.origin ?? 'local';
      const nowIso = formatIsoMs(ctx.clock.now());

      // Resolve mailbox hints from verified projections if omitted on input.
      const resolvedParties = input.parties.map((p) => {
        const verified = options.resolveVerifiedHints?.(p.actorId);
        const hints = p.mailboxHints ?? verified?.hints;
        const basis: MailboxBasis =
          verified && (!p.mailboxHints || origin === 'local')
            ? 'verified_projection'
            : origin === 'peer' && !verified
              ? 'snapshot_claim'
              : 'verified_projection';
        return {
          ...p,
          mailboxHints: hints,
          mailboxBasis: basis,
          projectionCid: p.projectionCid ?? verified?.projectionCid,
        };
      });

      const valid = validateRosterInput(input.subjectType, resolvedParties);
      if (!valid.ok) return valid;

      if (!resolvedParties.some((p) => p.actorId === localPrincipal)) {
        return err(appError('FORBIDDEN'));
      }

      // V04: Check principal's own local block list; never disclose which DID is blocked.
      if (options.blockPort) {
        const hasBlocked = resolvedParties.some(
          (p) => p.actorId !== localPrincipal && options.blockPort!.isBlocked(localPrincipal, p.actorId),
        );
        if (hasBlocked) {
          return err(appError('BLOCKED_PARTY'));
        }
      }

      // V07: If head revision exists, roster must match in DIDs, positions, and roles.
      const headParties = options.headPartiesForSubject?.(input.subjectId);
      if (headParties) {
        const matches =
          headParties.length === resolvedParties.length &&
          headParties.every((hp) =>
            resolvedParties.some((rp) => rp.actorId === hp.actorId && rp.position === hp.position && rp.role === hp.role),
          );
        if (!matches) {
          return err(partyRosterErrors.make('MUTINY_ROSTER_MISMATCH'));
        }
      }

      const repo = ctx.tx.repo(proposalPartyRepo);
      const existingRes = repo.query({ where: { subject: input.subjectId }, limit: 20 });
      if (!existingRes.ok) return existingRes;
      const existingRows = existingRes.value.items;

      if (existingRows.length > 0) {
        // Idempotent repeat: verify same roster and allow upgrading snapshot_claim hints to verified_projection.
        const sameRoster =
          existingRows.length === resolvedParties.length &&
          existingRows.every((row) =>
            resolvedParties.some(
              (rp) =>
                rp.actorId === row.data.actorId &&
                rp.position === row.data.position &&
                rp.role === row.data.role,
            ),
          );
        if (!sameRoster) {
          return err(partyRosterErrors.make('MUTINY_ROSTER_MISMATCH'));
        }
        const partyIds: string[] = [];
        for (const row of existingRows) {
          const match = resolvedParties.find((rp) => rp.actorId === row.data.actorId)!;
          partyIds.push(row.id);
          if (match.mailboxHints && (row.data.mailboxBasis === 'snapshot_claim' || match.mailboxBasis === 'verified_projection')) {
            const upgraded: ProposalParty = {
              ...row.data,
              mailboxHints: [...match.mailboxHints],
              mailboxBasis: match.mailboxBasis,
              ...(match.projectionCid !== undefined ? { projectionCid: match.projectionCid } : {}),
              revision: row.revision + 1,
              updatedAt: nowIso,
            };
            const putRes = repo.put(row.id, upgraded, { expectedRevision: row.revision });
            if (!putRes.ok) return putRes;
          }
        }
        return ok({ partyIds, count: partyIds.length });
      }

      // V06: Principal open subject limit (≤ 5 or limitPort).
      const activeOwn = repo.query({ where: { actorStatus: `${localPrincipal}\u0000active` }, limit: 50 });
      if (!activeOwn.ok) return activeOwn;
      const distinctOpenSubjects = new Set(activeOwn.value.items.map((r) => r.data.subjectId));
      const maxSubjects = options.limitPort?.maxOpenSubjects?.(localPrincipal) ?? MAX_OPEN_SUBJECTS;
      if (!distinctOpenSubjects.has(input.subjectId) && distinctOpenSubjects.size >= maxSubjects) {
        return err(partyRosterErrors.make('MUTINY_PARTY_LIMIT'));
      }

      const sorted = [...resolvedParties].sort((a, b) => a.position - b.position);
      const partyIds: string[] = [];
      for (const p of sorted) {
        const partyId = ctx.ids.next();
        const record: ProposalParty = {
          id: partyId,
          tenantId: ctx.tenantId,
          subjectType: input.subjectType,
          subjectId: input.subjectId,
          actorId: p.actorId,
          position: p.position,
          role: p.role,
          isLocal: p.actorId === localPrincipal,
          mailboxHints: [...p.mailboxHints!],
          mailboxBasis: p.mailboxBasis,
          ...(p.projectionCid !== undefined ? { projectionCid: p.projectionCid } : {}),
          origin,
          status: 'active',
          joinedAt: nowIso,
          revision: 1,
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        const saved = repo.put(partyId, record, { expectedRevision: 0 });
        if (!saved.ok) return saved;
        partyIds.push(partyId);

        ctx.emit(partyJoinedEvent, {
          aggregate: { type: 'proposal_party', id: partyId },
          revision: saved.value.revision,
          payload: {
            subjectType: input.subjectType,
            subjectId: input.subjectId,
            actorId: p.actorId,
            position: p.position,
            role: p.role,
            origin,
          },
        });
      }

      return ok({ partyIds, count: partyIds.length });
    },
  });

  const leave = defineCommand({
    name: 'mutiny.party.leave',
    module: PARTY_ROSTER_MODULE,
    capability: 'mutiny.party.leave',
    idempotent: true,
    input: z.strictObject({
      subjectId: mutinyIdSchema,
      actorId: mutinyDidSchema,
      reason: partyLeftReasonSchema,
      expectedRevision: z.int().min(1),
      verifiedNotice: z.boolean().optional(),
    }),
    handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const localPrincipal = actor.value;

      const repo = ctx.tx.repo(proposalPartyRepo);
      const foundQuery = repo.query({ where: { subjectActor: `${input.subjectId}\u0000${input.actorId}` }, limit: 2 });
      if (!foundQuery.ok) return foundQuery;
      const rec = foundQuery.value.items[0];
      if (!rec) return err(appError('NOT_FOUND'));

      if (rec.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: rec.revision } }));
      }

      // Only own party can leave explicitly unless backed by verified notice or local removal rule.
      const isLocalRuleRemoval =
        input.reason === 'locally_removed' ||
        input.reason === 'timeout' ||
        input.reason === 'fork_frozen' ||
        input.reason === 'unavailable';
      if (input.actorId !== localPrincipal && input.verifiedNotice !== true && !isLocalRuleRemoval) {
        return err(appError('FORBIDDEN'));
      }

      if (rec.data.status !== 'active') {
        return err(appError('CONFLICT_STATE', { params: { status: rec.data.status } }));
      }

      const nowIso = formatIsoMs(ctx.clock.now());
      const nextStatus: PartyStatus =
        input.reason === 'locally_removed' || input.reason === 'timeout' || input.reason === 'fork_frozen'
          ? 'removed'
          : 'left';

      const updated: ProposalParty = {
        ...rec.data,
        status: nextStatus,
        leftReason: input.reason,
        leftAt: nowIso,
        revision: rec.revision + 1,
        updatedAt: nowIso,
      };
      const saved = repo.put(rec.id, updated, { expectedRevision: rec.revision });
      if (!saved.ok) return saved;

      ctx.emit(partyLeftEvent, {
        aggregate: { type: 'proposal_party', id: rec.id },
        revision: saved.value.revision,
        payload: {
          subjectType: rec.data.subjectType,
          subjectId: rec.data.subjectId,
          actorId: rec.data.actorId,
          position: rec.data.position,
          reason: input.reason,
        },
      });

      return ok({ partyId: rec.id, revision: saved.value.revision, status: nextStatus });
    },
  });

  const listForSubject = defineQuery({
    name: 'mutiny.party.list_for_subject',
    module: PARTY_ROSTER_MODULE,
    capability: 'mutiny.party.read',
    input: z.strictObject({
      subjectType: subjectTypeCoreSchema,
      subjectId: mutinyIdSchema,
    }),
    handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const res = ctx.tx.repo(proposalPartyRepo).query({ where: { subject: input.subjectId }, limit: 16 });
      if (!res.ok) return res;
      const items = res.value.items
        .map((r) => r.data)
        .filter((p) => p.subjectType === input.subjectType)
        .sort((a, b) => a.position - b.position);
      if (items.length === 0) return err(appError('NOT_FOUND'));

      const coordinator = items.find((p) => p.role === 'coordinator');
      const headParties = options.headPartiesForSubject?.(input.subjectId);
      const matchesHeadRevision = headParties
        ? headParties.length === items.length &&
          headParties.every((hp) => items.some((p) => p.actorId === hp.actorId && p.position === hp.position && p.role === hp.role))
        : true;

      return ok({
        items,
        coordinatorId: coordinator?.actorId ?? items[0]!.actorId,
        matchesHeadRevision,
      });
    },
  });

  const checkRoster = defineQuery({
    name: 'mutiny.party.check_roster',
    module: PARTY_ROSTER_MODULE,
    capability: 'mutiny.party.read',
    input: z.strictObject({
      actorIds: z.array(mutinyDidSchema).min(1).max(16),
    }),
    handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const localPrincipal = actor.value;
      const failures: { readonly code: string }[] = [];

      if (input.actorIds.length < 2 || input.actorIds.length > 8) {
        failures.push({ code: 'MUTINY_ROSTER_SIZE' });
      }
      if (new Set(input.actorIds).size !== input.actorIds.length) {
        failures.push({ code: 'MUTINY_PARTICIPANT_DUPLICATE' });
      }
      if (
        options.blockPort &&
        input.actorIds.some((id) => id !== localPrincipal && options.blockPort!.isBlocked(localPrincipal, id))
      ) {
        // Generic error with no identifying DID parameter (T03 privacy requirement).
        failures.push({ code: 'BLOCKED_PARTY' });
      }
      return ok({ ok: failures.length === 0, failures });
    },
  });

  const recipients = defineQuery({
    name: 'mutiny.party.recipients',
    module: PARTY_ROSTER_MODULE,
    capability: 'mutiny.party.read',
    input: z.strictObject({
      subjectType: subjectTypeCoreSchema,
      subjectId: mutinyIdSchema,
      includeLeft: z.boolean().optional(),
    }),
    handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const localPrincipal = actor.value;
      const res = ctx.tx.repo(proposalPartyRepo).query({ where: { subject: input.subjectId }, limit: 16 });
      if (!res.ok) return res;
      const parties = res.value.items
        .map((r) => r.data)
        .filter((p) => p.subjectType === input.subjectType)
        .sort((a, b) => a.position - b.position);
      if (parties.length === 0) return err(appError('NOT_FOUND'));

      const includeLeft = input.includeLeft ?? false;
      const targetParties = parties.filter(
        (p) => p.actorId !== localPrincipal && (includeLeft || p.status === 'active'),
      );

      const out: {
        readonly did: string;
        readonly relayId: string;
        readonly mailboxId: string;
        readonly basis: MailboxBasis;
      }[] = [];

      for (const p of targetParties) {
        const primaryHint = p.mailboxHints[0];
        if (!primaryHint) {
          return err(partyRosterErrors.make('MUTINY_PARTY_UNREACHABLE'));
        }
        out.push({
          did: p.actorId,
          relayId: primaryHint.relayId,
          mailboxId: primaryHint.mailboxId,
          basis: p.mailboxBasis,
        });
      }

      return ok({ recipients: out });
    },
  });

  return {
    join,
    leave,
    listForSubject,
    checkRoster,
    recipients,
    all: [join, leave, listForSubject, checkRoster, recipients] as const,
  };
}
