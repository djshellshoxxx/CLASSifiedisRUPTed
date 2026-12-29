// F11.S02.M03 Conflict Detection & Resolution (PS-086): domain model, state machine, diff helper, events.
import {
  defineEvent,
  defineMachine,
  defineRepo,
  timestamp,
  z,
  type ReadRepo,
  type StoredRecord,
} from '@classrup/kernel';

export const CONFLICTS_MODULE = 'F11.S02.M03';
export const MAX_OPEN_CONFLICTS_PER_AUTHOR = 20;
export const MAX_CONFLICT_CANDIDATES = 5;
export const MAX_CONFLICT_NOTE_CODE_POINTS = 280;
export const PUBLIC_CONFLICT_REVIEW_WINDOW_MS = 7 * 86_400_000;

export const CONFLICT_KINDS = ['fork_seq', 'prev_mismatch', 'commitment_conflict', 'key_compromise'] as const;
export type ConflictKind = (typeof CONFLICT_KINDS)[number];
export const CONFLICT_CLASSES = ['public_projection', 'commitment'] as const;
export type ConflictStatementClass = (typeof CONFLICT_CLASSES)[number];
export const CONFLICT_STATUSES = ['open', 'resolved', 'auto_resolved', 'superseded'] as const;
export type ConflictStatus = (typeof CONFLICT_STATUSES)[number];
export const CONFLICT_DECISIONS = ['keep', 'drop_all', 'origin_wins', 'superseded'] as const;
export type ConflictDecision = (typeof CONFLICT_DECISIONS)[number];
export const CONFLICT_DECIDERS = ['principal', 'operator', 'policy'] as const;
export type ConflictDecider = (typeof CONFLICT_DECIDERS)[number];

export const conflictCandidateSchema = z.strictObject({
  cid: z.string().min(1).max(200),
  claimedAt: timestamp(),
  receivedAt: timestamp(),
  receivedFromRelay: z.string().max(200).optional(),
  fromListedRelay: z.boolean(),
  relayReceipt: z.unknown().optional(),
  payload: z.unknown().optional(),
});
export type ConflictCandidate = z.output<typeof conflictCandidateSchema>;

export const conflictResolutionSchema = z.strictObject({
  decision: z.enum(CONFLICT_DECISIONS),
  keptCid: z.string().max(200).optional(),
  decidedBy: z.enum(CONFLICT_DECIDERS),
  decidedAt: timestamp(),
  note: z.string().max(1120).optional(),
  listedRelaysAtDecision: z.array(z.string().max(200)).max(16).optional(),
});
export type ConflictResolution = z.output<typeof conflictResolutionSchema>;

export const conflictRecordSchema = z.strictObject({
  id: z.string().min(1).max(128),
  tenantId: z.string().min(1).max(128),
  kind: z.enum(CONFLICT_KINDS),
  statementClass: z.enum(CONFLICT_CLASSES),
  author: z.string().min(1).max(200),
  chainKey: z.strictObject({ signerKey: z.string().min(1).max(200), stream: z.string().min(1).max(64) }).optional(),
  seq: z.int().min(1).optional(),
  subjectRef: z.string().min(1).max(256).optional(),
  candidates: z.array(conflictCandidateSchema).min(1).max(MAX_CONFLICT_CANDIDATES),
  freezeScope: z.array(z.string().min(1).max(256)).max(64),
  requiredSigners: z.array(z.string().min(1).max(200)).max(32).optional(),
  status: z.enum(CONFLICT_STATUSES),
  resolution: conflictResolutionSchema.optional(),
  supersededByCid: z.string().max(200).optional(),
  detectedAt: timestamp(),
  reviewDeadlineAt: timestamp().optional(),
  createdAt: timestamp(),
  updatedAt: timestamp(),
});
export type ConflictRecord = z.output<typeof conflictRecordSchema>;

export const conflictRepo = defineRepo({
  type: 'federation.conflict',
  schema: conflictRecordSchema,
  indexes: {
    status: (d) => d.status,
    author: (d) => d.author,
    subjectRef: (d) => d.subjectRef ?? null,
    statementClass: (d) => d.statementClass,
  },
});

export const conflictMachine = defineMachine({
  initial: 'open',
  terminal: ['resolved', 'auto_resolved', 'superseded'],
  transitions: [
    { from: 'open', to: 'resolved', on: 'resolve' },
    { from: 'open', to: 'auto_resolved', on: 'auto_resolve' },
    { from: 'open', to: 'superseded', on: 'supersede' },
  ],
});

export const conflictDetectedEvent = defineEvent(
  'federation.conflict.detected',
  1,
  'P2',
  z.strictObject({
    conflictId: z.string(),
    kind: z.enum(CONFLICT_KINDS),
    statementClass: z.enum(CONFLICT_CLASSES),
    author: z.string(),
    chainKey: z.strictObject({ signerKey: z.string(), stream: z.string() }).optional(),
    seq: z.int().optional(),
    subjectRef: z.string().optional(),
    candidates: z.array(
      z.strictObject({
        cid: z.string(),
        receivedFromRelay: z.string().optional(),
      }),
    ),
    freezeScope: z.array(z.string()),
    authorQuarantined: z.boolean(),
  }),
);

export const conflictResolvedEvent = defineEvent(
  'federation.conflict.resolved',
  1,
  'P2',
  z.strictObject({
    conflictId: z.string(),
    decision: z.enum(CONFLICT_DECISIONS),
    statementClass: z.enum(CONFLICT_CLASSES),
    candidateCids: z.array(z.string()),
    keptCid: z.string().optional(),
    supersededByCid: z.string().optional(),
    freezeScope: z.array(z.string()),
    decidedBy: z.enum(CONFLICT_DECIDERS),
  }),
);

export interface FieldDiff {
  readonly path: string;
  readonly values: readonly { readonly cid: string; readonly value: unknown }[];
}

function flattenObject(value: unknown, prefix = '', out: Record<string, unknown> = {}): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    out[prefix || '$'] = value;
    return out;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  if (keys.length === 0) {
    out[prefix || '$'] = {};
    return out;
  }
  for (const key of keys) {
    const nextPath = prefix ? `${prefix}.${key}` : key;
    flattenObject(obj[key], nextPath, out);
  }
  return out;
}

/** Computes field-by-field payload diffs across conflict candidates for side-by-side review. */
export function computeCandidateDiff(candidates: readonly ConflictCandidate[]): FieldDiff[] {
  if (candidates.length < 2) return [];
  const maps = candidates.map((c) => ({ cid: c.cid, fields: flattenObject(c.payload ?? null) }));
  const paths = new Set<string>();
  for (const m of maps) for (const k of Object.keys(m.fields)) paths.add(k);

  const diffs: FieldDiff[] = [];
  for (const path of [...paths].sort()) {
    const serialized = maps.map((m) => JSON.stringify(m.fields[path]));
    if (new Set(serialized).size > 1) {
      diffs.push({
        path,
        values: maps.map((m) => ({ cid: m.cid, value: m.fields[path] })),
      });
    }
  }
  return diffs;
}

export function collectAllConflicts(
  repo: ReadRepo<ConflictRecord, 'status' | 'author' | 'subjectRef' | 'statementClass'>,
): StoredRecord<ConflictRecord>[] {
  const out: StoredRecord<ConflictRecord>[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = repo.query({ limit: 500, ...(cursor ? { cursor } : {}) });
    if (!page.ok) break;
    out.push(...page.value.items);
    if (!page.value.nextCursor) break;
    cursor = page.value.nextCursor;
  }
  return out;
}
