// F05.S02.M01 Rental handoff — schemas, repos, events, state machine, and checklist diff helper.
import {
  defineEvent,
  defineMachine,
  defineRepo,
  intakeQuarantineSchema,
  timestamp,
  uuidv7String,
  z,
} from '@classrup/kernel';
import {
  actorDidSchema,
  boundedPlainNote,
  checklistConditionSchema,
  checklistItemSchema,
  checklistTemplateItemSchema,
  cidSchema,
  defineRentalsErrors,
  photoRefSchema,
  readingSchema,
  syncStateMapSchema,
  type ChecklistItem,
} from '../../rental_catalog/availability/index.ts';

export const HANDOFF_MODULE = 'F05.S02.M01' as const;

export const HANDOFF_REPORT_SCHEMA = 'classrup.rentals.handoff_report/v1' as const;
export const HANDOFF_CHANGES_REQUEST_SCHEMA = 'classrup.rentals.handoff_changes_request/v1' as const;
export const HANDOFF_ATTESTATION_SCHEMA = 'classrup.rentals.handoff_attestation/v1' as const;

export const HANDOFF_INBOUND_STATEMENT_TYPES = [
  HANDOFF_REPORT_SCHEMA,
  HANDOFF_CHANGES_REQUEST_SCHEMA,
  HANDOFF_ATTESTATION_SCHEMA,
] as const;

export const rentalsHandoffErrors = defineRentalsErrors({
  RENTALS_HANDOFF_WINDOW: { status: 409, retryable: false },
  RENTALS_REPORT_STALE: { status: 409, retryable: false },
  RENTALS_CHANGE_LIMIT: { status: 409, retryable: false },
  RENTALS_EVIDENCE_MISSING: { status: 409, retryable: true },
  RENTALS_PHOTO_METADATA: { status: 422, retryable: false },
});

export const handoffStateSchema = z.enum([
  'drafting',
  'awaiting_counterparty',
  'frozen',
  'attested',
  'expired',
  'cancelled',
]);
export type HandoffState = z.output<typeof handoffStateSchema>;

export const handoffExpiryReasonSchema = z.enum(['no_report', 'unattested']);
export type HandoffExpiryReason = z.output<typeof handoffExpiryReasonSchema>;

export const rentalHandoffMachine = defineMachine({
  initial: 'drafting',
  terminal: ['attested', 'expired', 'cancelled'],
  transitions: [
    { from: 'drafting', on: 'submit', to: 'awaiting_counterparty' },
    { from: 'awaiting_counterparty', on: 'request_changes', to: 'drafting' },
    { from: 'awaiting_counterparty', on: 'owner_canonical_merge', to: 'awaiting_counterparty' },
    { from: 'awaiting_counterparty', on: 'attest', to: 'attested' },
    { from: 'drafting', on: 'expire', to: 'expired' },
    { from: 'awaiting_counterparty', on: 'expire', to: 'expired' },
    { from: 'drafting', on: 'cancel', to: 'cancelled' },
    { from: 'awaiting_counterparty', on: 'cancel', to: 'cancelled' },
    { from: 'drafting', on: 'freeze', to: 'frozen' },
    { from: 'awaiting_counterparty', on: 'freeze', to: 'frozen' },
    { from: 'frozen', on: 'owner_new_revision', to: 'awaiting_counterparty' },
    { from: 'frozen', on: 'cancel', to: 'cancelled' },
    { from: 'frozen', on: 'expire', to: 'expired' },
  ],
});

export const handoffAttestationEntrySchema = z.strictObject({
  signerId: actorDidSchema,
  reportCid: cidSchema,
  attestationCid: cidSchema,
  createdAtClaim: timestamp(),
  receivedAt: timestamp(),
});
export type HandoffAttestationEntry = z.output<typeof handoffAttestationEntrySchema>;

export const handoffChangeRequestEntrySchema = z.strictObject({
  signerId: actorDidSchema,
  reportCid: cidSchema,
  reason: boundedPlainNote(500),
  requestCid: cidSchema,
  createdAt: timestamp(),
});

export const rentalHandoffRecordSchema = z.strictObject({
  id: uuidv7String(),
  tenantId: z.string().min(1).max(128),
  reservationId: uuidv7String(),
  ownerId: actorDidSchema,
  renterId: actorDidSchema,
  startsAt: timestamp(),
  checklistTemplate: z.array(checklistTemplateItemSchema).min(1).max(30),
  reportRevision: z.int().min(1).max(6),
  checklist: z.array(checklistItemSchema).max(30),
  previousChecklist: z.array(checklistItemSchema).max(30).optional(),
  readings: z.array(readingSchema).max(5).default([]),
  photos: z.array(photoRefSchema).max(20).default([]),
  notes: boundedPlainNote(1000).optional(),
  reportCid: cidSchema.optional(),
  authorId: actorDidSchema.optional(),
  signedReportHeld: z.boolean().default(false),
  attestations: z.array(handoffAttestationEntrySchema).max(2).default([]),
  changeRequests: z.array(handoffChangeRequestEntrySchema).max(10).default([]),
  changeRounds: z.int().min(0).max(5).default(0),
  forkedCids: z.array(cidSchema).max(10).default([]),
  attestedAt: timestamp().optional(),
  expiryReason: handoffExpiryReasonSchema.optional(),
  depositStatusNote: z.enum(['none', 'agreed_unfunded', 'funded']).default('none'),
  state: handoffStateSchema,
  notificationsSuppressed: z.boolean().optional(),
  syncState: syncStateMapSchema.default({}),
  revision: z.int().min(1),
  createdAt: timestamp(),
  updatedAt: timestamp(),
});
export type RentalHandoff = z.output<typeof rentalHandoffRecordSchema>;

export const checklistDiffItemSchema = z.strictObject({
  id: z.string().min(1).max(40),
  label: z.string().min(1).max(240),
  beforeCondition: checklistConditionSchema.optional(),
  afterCondition: checklistConditionSchema.optional(),
  beforeNote: z.string().max(800).optional(),
  afterNote: z.string().max(800).optional(),
  changed: z.boolean(),
});
export type ChecklistDiffItem = z.output<typeof checklistDiffItemSchema>;

export interface ChecklistDiff {
  readonly items: readonly ChecklistDiffItem[];
  readonly changedCount: number;
}

export function computeChecklistDiff(
  before: readonly ChecklistItem[],
  after: readonly ChecklistItem[],
): ChecklistDiff {
  const beforeMap = new Map<string, ChecklistItem>();
  for (const item of before) beforeMap.set(item.id, item);
  const afterMap = new Map<string, ChecklistItem>();
  for (const item of after) afterMap.set(item.id, item);

  const ids = new Set<string>([...beforeMap.keys(), ...afterMap.keys()]);
  const items: ChecklistDiffItem[] = [];
  let changedCount = 0;
  for (const id of ids) {
    const b = beforeMap.get(id);
    const a = afterMap.get(id);
    const changed = b?.condition !== a?.condition || (b?.note ?? '') !== (a?.note ?? '');
    if (changed) changedCount++;
    items.push({
      id,
      label: a?.label ?? b?.label ?? id,
      ...(b ? { beforeCondition: b.condition } : {}),
      ...(a ? { afterCondition: a.condition } : {}),
      ...(b?.note !== undefined ? { beforeNote: b.note } : {}),
      ...(a?.note !== undefined ? { afterNote: a.note } : {}),
      changed,
    });
  }
  return { items, changedCount };
}

// ---------------- Repositories (single-quoted literal type strings) ----------------

export const rentalHandoffRepo = defineRepo({
  type: 'rentals.handoff',
  schema: rentalHandoffRecordSchema,
  indexes: {
    reservationId: (h) => h.reservationId,
    state: (h) => h.state,
    ownerId: (h) => h.ownerId,
    renterId: (h) => h.renterId,
  },
});

export const rentalHandoffQuarantineRepo = defineRepo({
  type: 'rentals.handoff_quarantine',
  schema: intakeQuarantineSchema,
  indexes: {
    at: (q) => q.refusedAt,
  },
});

// ---------------- Events Produced (F05.S02.M01) ----------------

export const rentalHandoffAttestedEvent = defineEvent(
  'rentals.handoff.attested',
  1,
  'P2',
  z.strictObject({
    handoffId: uuidv7String(),
    reservationId: uuidv7String(),
    ownerId: actorDidSchema,
    renterId: actorDidSchema,
    reportCid: cidSchema,
    reportRevision: z.int().min(1).max(6),
    attestationCids: z.array(cidSchema).min(1).max(2),
    attestedAt: timestamp(),
  }),
);
