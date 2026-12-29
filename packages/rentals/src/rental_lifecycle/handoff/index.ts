// F05.S02.M01 Rental handoff — bilateral pickup condition checklist, stripped-metadata photo hashes,
// exact-CID attestation, offline-tolerant pickup window, and fork/owner-canonical merge rules.
import {
  appError,
  defineCommand,
  defineEvent,
  defineQuery,
  defineSubscriber,
  err,
  ok,
  parseIso,
  quarantiningIntake,
  receivedFrom,
  timestamp,
  uuidv7String,
  z,
  type Actor,
  type AnyDefinition,
  type AppError,
  type ReadScope,
  type Result,
  type StoredRecord,
  type WriteScope,
} from '@classrup/kernel';
import {
  CLOCK_SKEW_MS,
  HOUR_MS,
  RECEIPT_BOUND_MS,
  actorDidSchema,
  boundedPlainNote,
  buildAndPublishStatement,
  checklistItemSchema,
  cidSchema,
  isWithinReceiptBound,
  photoRefSchema,
  readingSchema,
  rentalReservationCancelledEvent,
  rentalReservationConfirmedEvent,
  rentalReservationRepo,
  rentalStatementRepo,
  rentalsBaseErrors,
  resolveLocalPrincipal,
  verifyInboundEnvelope,
  verifyPhotoBytes,
  type ChecklistItem,
  type PhotoRef,
  type RentalsCommonPorts,
  type StoredStatementEnvelope,
} from '../../rental_catalog/availability/index.ts';
import {
  rentalDepositAgreedEvent,
  rentalDepositFundedEvent,
} from '../../rental_catalog/deposits/index.ts';
import {
  HANDOFF_ATTESTATION_SCHEMA,
  HANDOFF_CHANGES_REQUEST_SCHEMA,
  HANDOFF_INBOUND_STATEMENT_TYPES,
  HANDOFF_MODULE,
  HANDOFF_REPORT_SCHEMA,
  computeChecklistDiff,
  rentalHandoffAttestedEvent,
  rentalHandoffQuarantineRepo,
  rentalHandoffRepo,
  rentalsHandoffErrors,
  type RentalHandoff,
} from './schema.ts';

export * from './schema.ts';

const PICKUP_BEFORE_MS = 2 * HOUR_MS;
const PICKUP_AFTER_MS = 24 * HOUR_MS;
const HANDOFF_EXPIRY_AFTER_MS = 96 * HOUR_MS;
const MAX_CHANGE_ROUNDS = 5;
const MAX_REPORT_REVISION = 6;

const HANDOFF_QUARANTINE_CODES: readonly AppError['code'][] = [
  'RENTALS_STATEMENT_INVALID',
  'UNSUPPORTED_SCHEMA_VERSION',
  'RENTALS_REPORT_STALE',
  'RENTALS_HANDOFF_WINDOW',
  'RENTALS_CHANGE_LIMIT',
  'RENTALS_PHOTO_METADATA',
  'COMMS_ATTACHMENT_TOO_LARGE',
  'CONFLICT_STATE',
  'VALIDATION_FAILED',
];

// ---------------- Consumed event views ----------------

const blockAddedView = defineEvent(
  'identity.block.added',
  1,
  'P3',
  z.object({ blockerDid: actorDidSchema, blockedDid: actorDidSchema }),
);

const privacyDeletionCompletedView = defineEvent(
  'privacy.deletion.completed',
  1,
  'P2',
  z.object({ deletedDid: actorDidSchema, pseudonymDid: actorDidSchema }),
);

// ---------------- Inbound payload schemas ----------------

const handoffReportPayloadSchema = z.strictObject({
  handoffId: uuidv7String(),
  reservationId: uuidv7String(),
  reportRevision: z.int().min(1).max(MAX_REPORT_REVISION),
  checklist: z.array(checklistItemSchema).min(1).max(30),
  readings: z.array(readingSchema).max(5).default([]),
  photos: z.array(photoRefSchema).max(20).default([]),
  notes: boundedPlainNote(1000).optional(),
  supersedesCids: z.array(cidSchema).max(10).optional(),
});

const handoffChangesRequestPayloadSchema = z.strictObject({
  handoffId: uuidv7String(),
  reservationId: uuidv7String(),
  reportCid: cidSchema,
  reason: boundedPlainNote(500),
});

const handoffAttestationPayloadSchema = z.strictObject({
  handoffId: uuidv7String(),
  reservationId: uuidv7String(),
  reportCid: cidSchema,
});

// ---------------- Helpers ----------------

function nextSeq(tx: ReadScope, handoffId: string, author: string): number {
  const res = tx.repo(rentalStatementRepo).query({ where: { subjectId: handoffId }, limit: 500 });
  if (!res.ok) return 1;
  let maxSeq = 0;
  for (const row of res.value.items) {
    if (row.data.author === author && row.data.seq > maxSeq) maxSeq = row.data.seq;
  }
  return maxSeq + 1;
}

function lastCid(tx: ReadScope, handoffId: string, author: string): string | null {
  const res = tx.repo(rentalStatementRepo).query({ where: { subjectId: handoffId }, limit: 500 });
  if (!res.ok) return null;
  let bestSeq = 0;
  let bestCid: string | null = null;
  for (const row of res.value.items) {
    if (row.data.author === author && row.data.seq > bestSeq) {
      bestSeq = row.data.seq;
      bestCid = row.data.cid;
    }
  }
  return bestCid;
}

function storeStmt(tx: WriteScope, handoffId: string, env: StoredStatementEnvelope, nowIso: string): Result<void, AppError> {
  if (tx.repo(rentalStatementRepo).get(env.cid)) return ok(undefined);
  const saved = tx.repo(rentalStatementRepo).put(
    env.cid,
    {
      cid: env.cid,
      subjectId: handoffId,
      type: env.type,
      author: env.author,
      seq: env.seq,
      prev: env.prev,
      receivedAt: nowIso,
      envelope: env,
    },
    { expectedRevision: 0 },
  );
  return saved.ok ? ok(undefined) : saved;
}

function findHandoffByReservation(tx: ReadScope, reservationId: string): StoredRecord<RentalHandoff> | undefined {
  const res = tx.repo(rentalHandoffRepo).query({ where: { reservationId }, limit: 5 });
  return res.ok ? res.value.items[0] : undefined;
}

function isInsidePickupWindow(startsAtIso: string, atMs: number): boolean {
  const startsMs = parseIso(startsAtIso);
  return atMs >= startsMs - PICKUP_BEFORE_MS && atMs <= startsMs + PICKUP_AFTER_MS;
}

function evaluateHandoffExpiry(h: RentalHandoff, nowMs: number, nowIso: string): RentalHandoff {
  if (h.state === 'attested' || h.state === 'expired' || h.state === 'cancelled') return h;
  const startsMs = parseIso(h.startsAt);
  if (nowMs >= startsMs + HANDOFF_EXPIRY_AFTER_MS) {
    return {
      ...h,
      state: 'expired',
      expiryReason: h.signedReportHeld ? 'unattested' : 'no_report',
      updatedAt: nowIso,
    };
  }
  return h;
}

function validateChecklistAgainstTemplate(
  checklist: readonly ChecklistItem[],
  template: readonly { readonly id: string }[],
): boolean {
  if (checklist.length < 1 || checklist.length > 30) return false;
  const allowed = new Set(template.map((t) => t.id));
  const seen = new Set<string>();
  for (const item of checklist) {
    if (!allowed.has(item.id) || seen.has(item.id)) return false;
    seen.add(item.id);
  }
  return true;
}

/**
 * Fetch, decrypt, metadata-check (V11), size-check (V09), and SHA-256 verify every referenced photo.
 * Returns verified photo refs + any missing photo blobIds (V10).
 */
async function verifyAndHoldPhotos(
  tx: WriteScope,
  photos: readonly PhotoRef[],
  ports: RentalsCommonPorts,
): Promise<Result<{ readonly photos: readonly PhotoRef[]; readonly missingPhotos: readonly string[] }, AppError>> {
  const verified: PhotoRef[] = [];
  const missing: string[] = [];

  for (const p of photos) {
    if (p.heldLocally || ports.attachmentPort?.hasLocalCopy?.(tx, p.blobId)) {
      verified.push({ ...p, heldLocally: true });
      continue;
    }
    if (!ports.attachmentPort) {
      // Without an attachment port wired, rely on the stored heldLocally flag; require true before attest.
      verified.push({ ...p });
      if (!p.heldLocally) missing.push(p.blobId);
      continue;
    }
    const dl = await ports.attachmentPort.download(tx, p.attachmentId, p.blobId);
    if (!dl.ok) {
      if (dl.error.code === 'NOT_FOUND') {
        verified.push({ ...p, heldLocally: false });
        missing.push(p.blobId);
        continue;
      }
      return dl;
    }
    const checked = verifyPhotoBytes(dl.value.bytes, p.blobId);
    if (!checked.ok) return checked;
    if (ports.attachmentPort.storeLocalCopy) {
      const stored = ports.attachmentPort.storeLocalCopy(tx, checked.value.blobId, checked.value.bytes);
      if (!stored.ok) return stored;
    }
    verified.push({ ...p, blobId: checked.value.blobId, heldLocally: true });
  }
  return ok({ photos: verified, missingPhotos: missing });
}

function missingPhotoIds(tx: ReadScope, photos: readonly PhotoRef[], ports: RentalsCommonPorts): string[] {
  const missing: string[] = [];
  for (const p of photos) {
    if (!p.heldLocally && !ports.attachmentPort?.hasLocalCopy?.(tx, p.blobId)) {
      missing.push(p.blobId);
    }
  }
  return missing;
}

// ---------------- Command / Query Input Schemas ----------------

export type HandoffModuleOptions = RentalsCommonPorts;

const draftHandoffInput = z.strictObject({
  reservationId: uuidv7String(),
  checklist: z.array(checklistItemSchema).min(1).max(30),
  readings: z.array(readingSchema).max(5).optional(),
  photos: z.array(photoRefSchema).max(20).optional(),
  notes: boundedPlainNote(1000).optional(),
  expectedRevision: z.int().min(1).optional(),
});

const submitHandoffInput = z.strictObject({
  handoffId: uuidv7String(),
  expectedRevision: z.int().min(1),
});

const requestChangesInput = z.strictObject({
  handoffId: uuidv7String(),
  expectedRevision: z.int().min(1),
  reportCid: cidSchema,
  reason: boundedPlainNote(500),
});

const attestHandoffInput = z.strictObject({
  handoffId: uuidv7String(),
  expectedRevision: z.int().min(1),
  reportCid: cidSchema,
});

const receiveHandoffInput = z.strictObject({
  envelope: z.unknown(),
  via: z.string().min(1).max(256).optional(),
});

const getHandoffInput = z.strictObject({ handoffId: uuidv7String() });
const getForReservationInput = z.strictObject({ reservationId: uuidv7String() });

/** Build all 7 F05.S02.M01 handoff commands & queries plus 6 lifecycle subscribers. */
export function handoffDefinitions(options: HandoffModuleOptions = {}) {
  const me = (actor: Actor) => resolveLocalPrincipal(options, actor);

  // ---------------- 1. rentals.handoff.draft ----------------
  const handoffDraft = defineCommand({
    name: 'rentals.handoff.draft',
    module: HANDOFF_MODULE,
    capability: 'rentals.handoff.edit',
    input: draftHandoffInput,
    idempotent: true,
    async handler(ctx, input) {
      const principal = me(ctx.actor);
      const resRow = ctx.tx.repo(rentalReservationRepo).get(input.reservationId);
      if (!resRow) return err(appError('NOT_FOUND'));
      const res = resRow.data;
      if (res.ownerId !== principal && res.renterId !== principal) return err(appError('FORBIDDEN'));
      if (res.status !== 'confirmed' && res.status !== 'handoff_pending') {
        return err(appError('CONFLICT_STATE'));
      }

      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      if (!isInsidePickupWindow(res.startsAt, nowMs)) {
        return err(rentalsHandoffErrors.make('RENTALS_HANDOFF_WINDOW'));
      }
      if (!validateChecklistAgainstTemplate(input.checklist, res.checklistTemplate)) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'checklist', code: 'invalid_template_items' }] }));
      }

      const existing = findHandoffByReservation(ctx.tx, res.id);
      if (existing) {
        const current = evaluateHandoffExpiry(existing.data, nowMs, nowIso);
        if (current.state === 'attested' || current.state === 'expired' || current.state === 'cancelled') {
          return err(appError('CONFLICT_STATE'));
        }
        if (input.expectedRevision !== undefined && existing.revision !== input.expectedRevision) {
          return err(appError('CONFLICT_REVISION', { params: { currentRevision: existing.revision } }));
        }
        // Only owner can draft a new revision out of frozen.
        if (current.state === 'frozen' && principal !== current.ownerId) {
          return err(appError('FORBIDDEN'));
        }
        const photos: PhotoRef[] = (input.photos ?? current.photos).map((p) => ({
          ...p,
          heldLocally: true, // Draft author holds their own stripped photos locally.
        }));
        const nextReportRevision =
          current.signedReportHeld && current.state !== 'drafting'
            ? current.reportRevision + 1
            : current.reportRevision;
        if (nextReportRevision > MAX_REPORT_REVISION) {
          return err(rentalsHandoffErrors.make('RENTALS_CHANGE_LIMIT'));
        }
        const next: RentalHandoff = {
          ...current,
          reportRevision: nextReportRevision,
          ...(current.checklist.length > 0 ? { previousChecklist: current.checklist } : {}),
          checklist: [...input.checklist],
          readings: [...(input.readings ?? current.readings)],
          photos,
          ...(input.notes !== undefined ? { notes: input.notes } : {}),
          state: current.state === 'frozen' ? 'frozen' : 'drafting',
          revision: existing.revision + 1,
          updatedAt: nowIso,
        };
        const saved = ctx.tx.repo(rentalHandoffRepo).put(existing.id, next, { expectedRevision: existing.revision });
        if (!saved.ok) return saved;
        return ok({
          handoffId: existing.id,
          revision: saved.value.revision,
          reportRevision: next.reportRevision,
        });
      }

      const handoffId = ctx.ids.next();
      const photos: PhotoRef[] = (input.photos ?? []).map((p) => ({ ...p, heldLocally: true }));
      const record: RentalHandoff = {
        id: handoffId,
        tenantId: ctx.tenantId,
        reservationId: res.id,
        ownerId: res.ownerId,
        renterId: res.renterId,
        startsAt: res.startsAt,
        checklistTemplate: [...res.checklistTemplate],
        reportRevision: 1,
        checklist: [...input.checklist],
        readings: [...(input.readings ?? [])],
        photos,
        ...(input.notes !== undefined ? { notes: input.notes } : {}),
        signedReportHeld: false,
        attestations: [],
        changeRequests: [],
        changeRounds: 0,
        forkedCids: [],
        depositStatusNote: 'none',
        state: 'drafting',
        syncState: {},
        revision: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      const saved = ctx.tx.repo(rentalHandoffRepo).put(handoffId, record, { expectedRevision: 0 });
      if (!saved.ok) return saved;
      return ok({ handoffId, revision: saved.value.revision, reportRevision: 1 });
    },
  });

  // ---------------- 2. rentals.handoff.submit ----------------
  const handoffSubmit = defineCommand({
    name: 'rentals.handoff.submit',
    module: HANDOFF_MODULE,
    capability: 'rentals.handoff.edit',
    input: submitHandoffInput,
    idempotent: true,
    deliveryEligible: true,
    handler(ctx, input) {
      const principal = me(ctx.actor);
      const row = ctx.tx.repo(rentalHandoffRepo).get(input.handoffId);
      if (!row) return err(appError('NOT_FOUND'));
      if (row.data.ownerId !== principal && row.data.renterId !== principal) return err(appError('FORBIDDEN'));
      if (row.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      }
      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      const current = evaluateHandoffExpiry(row.data, nowMs, nowIso);
      if (current.state === 'frozen' && principal !== current.ownerId) {
        return err(appError('FORBIDDEN'));
      }
      if (current.state !== 'drafting' && current.state !== 'frozen') {
        return err(appError('CONFLICT_STATE'));
      }
      if (!isInsidePickupWindow(current.startsAt, nowMs)) {
        return err(rentalsHandoffErrors.make('RENTALS_HANDOFF_WINDOW'));
      }
      if (!validateChecklistAgainstTemplate(current.checklist, current.checklistTemplate)) {
        return err(appError('VALIDATION_FAILED'));
      }

      const nextRev =
        current.signedReportHeld && current.reportCid
          ? Math.min(MAX_REPORT_REVISION, current.reportRevision + 1)
          : current.reportRevision;
      const counterparty = principal === current.ownerId ? current.renterId : current.ownerId;
      const payload = {
        handoffId: row.id,
        reservationId: current.reservationId,
        reportRevision: nextRev,
        checklist: [...current.checklist],
        readings: [...current.readings],
        photos: current.photos.map((p) => ({
          blobId: p.blobId,
          attachmentId: p.attachmentId,
          ...(p.takenAtClaim ? { takenAtClaim: p.takenAtClaim } : {}),
          heldLocally: false,
        })),
        ...(current.notes !== undefined ? { notes: current.notes } : {}),
        ...(current.forkedCids.length > 0 ? { supersedesCids: [...current.forkedCids] } : {}),
      };
      const pub = buildAndPublishStatement(ctx.tx, options, {
        type: HANDOFF_REPORT_SCHEMA,
        author: principal,
        createdAt: nowIso,
        seq: nextSeq(ctx.tx, row.id, principal),
        prev: lastCid(ctx.tx, row.id, principal),
        payload,
        recipients: [counterparty],
      });
      if (!pub.ok) return pub;
      const rec = storeStmt(ctx.tx, row.id, pub.value.envelope, nowIso);
      if (!rec.ok) return rec;

      // Author's signature on the report counts as the author's attestation; any prior attestations on earlier CIDs are cleared!
      const authorAttestation = {
        signerId: principal,
        reportCid: pub.value.cid,
        attestationCid: pub.value.cid,
        createdAtClaim: nowIso,
        receivedAt: nowIso,
      };
      const next: RentalHandoff = {
        ...current,
        reportRevision: nextRev,
        reportCid: pub.value.cid,
        authorId: principal,
        signedReportHeld: true,
        attestations: [authorAttestation],
        forkedCids: [],
        state: 'awaiting_counterparty',
        syncState: { ...current.syncState, ...pub.value.syncState },
        revision: row.revision + 1,
        updatedAt: nowIso,
      };
      const saved = ctx.tx.repo(rentalHandoffRepo).put(row.id, next, { expectedRevision: row.revision });
      if (!saved.ok) return saved;
      return ok({
        handoffId: row.id,
        revision: saved.value.revision,
        reportCid: pub.value.cid,
        syncState: next.syncState,
      });
    },
  });

  // ---------------- 3. rentals.handoff.request_changes ----------------
  const handoffRequestChanges = defineCommand({
    name: 'rentals.handoff.request_changes',
    module: HANDOFF_MODULE,
    capability: 'rentals.handoff.attest',
    input: requestChangesInput,
    idempotent: true,
    deliveryEligible: true,
    async handler(ctx, input) {
      const principal = me(ctx.actor);
      const row = ctx.tx.repo(rentalHandoffRepo).get(input.handoffId);
      if (!row) return err(appError('NOT_FOUND'));
      if (row.data.ownerId !== principal && row.data.renterId !== principal) return err(appError('FORBIDDEN'));
      if (row.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      }
      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      const current = evaluateHandoffExpiry(row.data, nowMs, nowIso);
      if (current.state !== 'awaiting_counterparty' || !current.reportCid) {
        return err(appError('CONFLICT_STATE'));
      }
      // V08: counterparty of author only
      if (current.authorId === principal) return err(appError('FORBIDDEN'));
      // V04: exact latest reportCid
      if (input.reportCid !== current.reportCid) {
        return err(rentalsHandoffErrors.make('RENTALS_REPORT_STALE'));
      }
      // V05: changeRounds < 5
      if (current.changeRounds >= MAX_CHANGE_ROUNDS) {
        return err(rentalsHandoffErrors.make('RENTALS_CHANGE_LIMIT'));
      }
      // V10: every photo fetched, verified, held locally
      const photoCheck = await verifyAndHoldPhotos(ctx.tx, current.photos, options);
      if (!photoCheck.ok) return photoCheck;
      if (photoCheck.value.missingPhotos.length > 0) {
        return err(rentalsHandoffErrors.make('RENTALS_EVIDENCE_MISSING', { params: { missing: photoCheck.value.missingPhotos.length } }));
      }

      const counterparty = principal === current.ownerId ? current.renterId : current.ownerId;
      const pub = buildAndPublishStatement(ctx.tx, options, {
        type: HANDOFF_CHANGES_REQUEST_SCHEMA,
        author: principal,
        createdAt: nowIso,
        seq: nextSeq(ctx.tx, row.id, principal),
        prev: lastCid(ctx.tx, row.id, principal),
        payload: {
          handoffId: row.id,
          reservationId: current.reservationId,
          reportCid: input.reportCid,
          reason: input.reason,
        },
        recipients: [counterparty],
      });
      if (!pub.ok) return pub;
      const rec = storeStmt(ctx.tx, row.id, pub.value.envelope, nowIso);
      if (!rec.ok) return rec;

      const next: RentalHandoff = {
        ...current,
        photos: [...photoCheck.value.photos],
        changeRounds: current.changeRounds + 1,
        changeRequests: [
          ...current.changeRequests,
          {
            signerId: principal,
            reportCid: input.reportCid,
            reason: input.reason,
            requestCid: pub.value.cid,
            createdAt: nowIso,
          },
        ],
        state: 'drafting',
        syncState: { ...current.syncState, ...pub.value.syncState },
        revision: row.revision + 1,
        updatedAt: nowIso,
      };
      const saved = ctx.tx.repo(rentalHandoffRepo).put(row.id, next, { expectedRevision: row.revision });
      if (!saved.ok) return saved;
      return ok({
        handoffId: row.id,
        revision: saved.value.revision,
        syncState: next.syncState,
      });
    },
  });

  // ---------------- 4. rentals.handoff.attest ----------------
  const handoffAttest = defineCommand({
    name: 'rentals.handoff.attest',
    module: HANDOFF_MODULE,
    capability: 'rentals.handoff.attest',
    input: attestHandoffInput,
    idempotent: true,
    deliveryEligible: true,
    async handler(ctx, input) {
      const principal = me(ctx.actor);
      const row = ctx.tx.repo(rentalHandoffRepo).get(input.handoffId);
      if (!row) return err(appError('NOT_FOUND'));
      if (row.data.ownerId !== principal && row.data.renterId !== principal) return err(appError('FORBIDDEN'));
      if (row.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      }
      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      const current = evaluateHandoffExpiry(row.data, nowMs, nowIso);

      // Idempotent return if this signer already attested this exact reportCid.
      const existingAtt = current.attestations.find(
        (a) => a.signerId === principal && a.reportCid === input.reportCid,
      );
      if (existingAtt && current.state === 'attested') {
        return ok({
          handoffId: row.id,
          revision: row.revision,
          attestationCid: existingAtt.attestationCid,
          state: current.state,
          syncState: current.syncState,
        });
      }
      if (current.state !== 'awaiting_counterparty' || !current.reportCid) {
        return err(appError('CONFLICT_STATE'));
      }
      // V08: counterparty of author only
      if (current.authorId === principal) return err(appError('FORBIDDEN'));
      // V04: exact latest reportCid
      if (input.reportCid !== current.reportCid) {
        return err(rentalsHandoffErrors.make('RENTALS_REPORT_STALE'));
      }
      // V02: pickup window check on local clock
      if (!isInsidePickupWindow(current.startsAt, nowMs)) {
        return err(rentalsHandoffErrors.make('RENTALS_HANDOFF_WINDOW'));
      }
      // V07: duplicate attestation check
      if (existingAtt) return err(appError('CONFLICT_STATE'));

      // V10 + V11: every referenced photo must be fetched, metadata-clean, hash-verified, and stored locally!
      const photoCheck = await verifyAndHoldPhotos(ctx.tx, current.photos, options);
      if (!photoCheck.ok) return photoCheck;
      if (photoCheck.value.missingPhotos.length > 0) {
        return err(rentalsHandoffErrors.make('RENTALS_EVIDENCE_MISSING', { params: { missing: photoCheck.value.missingPhotos.length } }));
      }

      const counterparty = principal === current.ownerId ? current.renterId : current.ownerId;
      const pub = buildAndPublishStatement(ctx.tx, options, {
        type: HANDOFF_ATTESTATION_SCHEMA,
        author: principal,
        createdAt: nowIso,
        seq: nextSeq(ctx.tx, row.id, principal),
        prev: lastCid(ctx.tx, row.id, principal),
        payload: {
          handoffId: row.id,
          reservationId: current.reservationId,
          reportCid: input.reportCid,
        },
        recipients: [counterparty],
      });
      if (!pub.ok) return pub;
      const rec = storeStmt(ctx.tx, row.id, pub.value.envelope, nowIso);
      if (!rec.ok) return rec;

      const attestations = [
        ...current.attestations.filter((a) => a.reportCid === input.reportCid),
        {
          signerId: principal,
          reportCid: input.reportCid,
          attestationCid: pub.value.cid,
          createdAtClaim: nowIso,
          receivedAt: nowIso,
        },
      ];
      const hasOwner = attestations.some((a) => a.signerId === current.ownerId);
      const hasRenter = attestations.some((a) => a.signerId === current.renterId);
      const bothHeld = hasOwner && hasRenter;

      const next: RentalHandoff = {
        ...current,
        photos: [...photoCheck.value.photos],
        attestations,
        ...(bothHeld ? { attestedAt: nowIso, state: 'attested' as const } : {}),
        syncState: { ...current.syncState, ...pub.value.syncState },
        revision: row.revision + 1,
        updatedAt: nowIso,
      };
      const saved = ctx.tx.repo(rentalHandoffRepo).put(row.id, next, { expectedRevision: row.revision });
      if (!saved.ok) return saved;

      if (bothHeld) {
        ctx.emit(rentalHandoffAttestedEvent, {
          aggregate: { type: 'rental_handoff', id: row.id },
          revision: saved.value.revision,
          payload: {
            handoffId: row.id,
            reservationId: next.reservationId,
            ownerId: next.ownerId,
            renterId: next.renterId,
            reportCid: input.reportCid,
            reportRevision: next.reportRevision,
            attestationCids: attestations.map((a) => a.attestationCid),
            attestedAt: nowIso,
          },
        });
      }
      return ok({
        handoffId: row.id,
        revision: saved.value.revision,
        attestationCid: pub.value.cid,
        state: next.state,
        syncState: next.syncState,
      });
    },
  });

  // ---------------- 5. rentals.handoff.receive ----------------
  const handoffReceive = defineCommand({
    name: 'rentals.handoff.receive',
    module: HANDOFF_MODULE,
    capability: 'rentals.handoff.receive',
    input: receiveHandoffInput,
    idempotent: true,
    handler: quarantiningIntake(
      rentalHandoffQuarantineRepo,
      'rentals.handoff.receive',
      HANDOFF_QUARANTINE_CODES,
      async (ctx, input) => {
        // Fixed validation order: schema -> signature -> signer role -> referenced cids -> staleness -> window -> evidence -> business rules.
        const verified = verifyInboundEnvelope(input.envelope, HANDOFF_INBOUND_STATEMENT_TYPES);
        if (!verified.ok) return verified;
        const env = verified.value;
        const nowMs = ctx.clock.now();
        const nowIso = ctx.clock.iso();

        if (ctx.tx.repo(rentalStatementRepo).get(env.cid)) {
          return ok({ accepted: true, appliedIds: [] as string[], missingPhotos: [] as string[] });
        }

        const createdMs = parseIso(env.createdAt);

        // 1) handoff_report
        if (env.type === HANDOFF_REPORT_SCHEMA) {
          const parsed = handoffReportPayloadSchema.safeParse(env.payload);
          if (!parsed.success) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          const p = parsed.data;
          const resRow = ctx.tx.repo(rentalReservationRepo).get(p.reservationId);
          if (!resRow) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          const res = resRow.data;
          if (env.author !== res.ownerId && env.author !== res.renterId) {
            return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          }
          // V02: inbound createdAt in pickup window, <= now + 5m, and within 72h receipt bound.
          if (
            !isInsidePickupWindow(res.startsAt, createdMs) ||
            createdMs > nowMs + CLOCK_SKEW_MS ||
            !isWithinReceiptBound(env.createdAt, nowMs)
          ) {
            return err(rentalsHandoffErrors.make('RENTALS_HANDOFF_WINDOW'));
          }
          if (!validateChecklistAgainstTemplate(p.checklist, res.checklistTemplate)) {
            return err(appError('VALIDATION_FAILED'));
          }

          // Fetch & verify referenced photos (V09, V10, V11); missing photos are recorded in missingPhotos[].
          const photoResult = await verifyAndHoldPhotos(ctx.tx, p.photos, options);
          if (!photoResult.ok) return photoResult;

          const existing = findHandoffByReservation(ctx.tx, res.id);
          const rec = storeStmt(ctx.tx, existing?.id ?? p.handoffId, env, nowIso);
          if (!rec.ok) return rec;

          if (!existing) {
            const record: RentalHandoff = {
              id: p.handoffId,
              tenantId: ctx.tenantId,
              reservationId: res.id,
              ownerId: res.ownerId,
              renterId: res.renterId,
              startsAt: res.startsAt,
              checklistTemplate: [...res.checklistTemplate],
              reportRevision: p.reportRevision,
              checklist: [...p.checklist],
              readings: [...p.readings],
              photos: [...photoResult.value.photos],
              ...(p.notes !== undefined ? { notes: p.notes } : {}),
              reportCid: env.cid,
              authorId: env.author,
              signedReportHeld: true,
              attestations: [
                {
                  signerId: env.author,
                  reportCid: env.cid,
                  attestationCid: env.cid,
                  createdAtClaim: env.createdAt,
                  receivedAt: nowIso,
                },
              ],
              changeRequests: [],
              changeRounds: 0,
              forkedCids: [],
              depositStatusNote: 'none',
              state: 'awaiting_counterparty',
              syncState: { [env.author]: { state: 'peer_accepted', at: nowIso } },
              revision: 1,
              createdAt: env.createdAt,
              updatedAt: nowIso,
            };
            const saved = ctx.tx.repo(rentalHandoffRepo).put(p.handoffId, record, { expectedRevision: 0 });
            if (!saved.ok) return saved;
            return ok({
              accepted: true,
              appliedIds: [p.handoffId],
              missingPhotos: [...photoResult.value.missingPhotos],
            });
          }

          const current = existing.data;
          if (current.state === 'attested' || current.state === 'cancelled') {
            return err(appError('CONFLICT_STATE'));
          }

          // Same revision conflict handling:
          if (current.reportCid && current.reportRevision === p.reportRevision && current.reportCid !== env.cid) {
            if (current.authorId === env.author) {
              // Forked devices of SAME party -> freeze!
              const saved = ctx.tx.repo(rentalHandoffRepo).put(
                existing.id,
                {
                  ...current,
                  forkedCids: [...new Set([...current.forkedCids, current.reportCid, env.cid])],
                  state: 'frozen',
                  revision: existing.revision + 1,
                  updatedAt: nowIso,
                },
                { expectedRevision: existing.revision },
              );
              if (!saved.ok) return saved;
              return ok({ accepted: true, appliedIds: [existing.id], missingPhotos: [...photoResult.value.missingPhotos] });
            }
            if (current.authorId === current.ownerId && env.author === current.renterId) {
              // Concurrent reports by owner and renter -> owner-canonical; renter's becomes a changes request!
              const saved = ctx.tx.repo(rentalHandoffRepo).put(
                existing.id,
                {
                  ...current,
                  changeRequests: [
                    ...current.changeRequests,
                    {
                      signerId: env.author,
                      reportCid: current.reportCid,
                      reason: p.notes ?? 'Concurrent renter handoff report converted to changes request.',
                      requestCid: env.cid,
                      createdAt: env.createdAt,
                    },
                  ],
                  revision: existing.revision + 1,
                  updatedAt: nowIso,
                },
                { expectedRevision: existing.revision },
              );
              if (!saved.ok) return saved;
              return ok({ accepted: true, appliedIds: [existing.id], missingPhotos: [...photoResult.value.missingPhotos] });
            }
          }

          // Frozen exit only by owner-signed revision superseding forked CIDs.
          if (current.state === 'frozen' && env.author !== current.ownerId) {
            return err(appError('CONFLICT_STATE'));
          }

          // Newer revision (or owner replacing concurrent renter report) clears prior attestations!
          const next: RentalHandoff = {
            ...current,
            reportRevision: p.reportRevision,
            ...(current.checklist.length > 0 ? { previousChecklist: current.checklist } : {}),
            checklist: [...p.checklist],
            readings: [...p.readings],
            photos: [...photoResult.value.photos],
            ...(p.notes !== undefined ? { notes: p.notes } : {}),
            reportCid: env.cid,
            authorId: env.author,
            signedReportHeld: true,
            attestations: [
              {
                signerId: env.author,
                reportCid: env.cid,
                attestationCid: env.cid,
                createdAtClaim: env.createdAt,
                receivedAt: nowIso,
              },
            ],
            forkedCids: [],
            state: 'awaiting_counterparty',
            revision: existing.revision + 1,
            updatedAt: nowIso,
          };
          const saved = ctx.tx.repo(rentalHandoffRepo).put(existing.id, next, { expectedRevision: existing.revision });
          if (!saved.ok) return saved;
          return ok({
            accepted: true,
            appliedIds: [existing.id],
            missingPhotos: [...photoResult.value.missingPhotos],
          });
        }

        // 2) handoff_changes_request
        if (env.type === HANDOFF_CHANGES_REQUEST_SCHEMA) {
          const parsed = handoffChangesRequestPayloadSchema.safeParse(env.payload);
          if (!parsed.success) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          const p = parsed.data;
          const row = ctx.tx.repo(rentalHandoffRepo).get(p.handoffId) ?? findHandoffByReservation(ctx.tx, p.reservationId);
          if (!row) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          const current = row.data;
          if (env.author !== current.ownerId && env.author !== current.renterId) {
            return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          }
          // V08: must be counterparty of report author
          if (env.author === current.authorId) {
            return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          }
          if (p.reportCid !== current.reportCid) {
            return err(rentalsHandoffErrors.make('RENTALS_REPORT_STALE'));
          }
          if (current.changeRounds >= MAX_CHANGE_ROUNDS) {
            return err(rentalsHandoffErrors.make('RENTALS_CHANGE_LIMIT'));
          }
          if (
            !isInsidePickupWindow(current.startsAt, createdMs) ||
            !isWithinReceiptBound(env.createdAt, nowMs)
          ) {
            return err(rentalsHandoffErrors.make('RENTALS_HANDOFF_WINDOW'));
          }

          const rec = storeStmt(ctx.tx, row.id, env, nowIso);
          if (!rec.ok) return rec;
          const saved = ctx.tx.repo(rentalHandoffRepo).put(
            row.id,
            {
              ...current,
              changeRounds: current.changeRounds + 1,
              changeRequests: [
                ...current.changeRequests,
                {
                  signerId: env.author,
                  reportCid: p.reportCid,
                  reason: p.reason,
                  requestCid: env.cid,
                  createdAt: env.createdAt,
                },
              ],
              state: 'drafting',
              revision: row.revision + 1,
              updatedAt: nowIso,
            },
            { expectedRevision: row.revision },
          );
          if (!saved.ok) return saved;
          return ok({ accepted: true, appliedIds: [row.id], missingPhotos: [] as string[] });
        }

        // 3) handoff_attestation
        if (env.type === HANDOFF_ATTESTATION_SCHEMA) {
          const parsed = handoffAttestationPayloadSchema.safeParse(env.payload);
          if (!parsed.success) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          const p = parsed.data;
          const row = ctx.tx.repo(rentalHandoffRepo).get(p.handoffId) ?? findHandoffByReservation(ctx.tx, p.reservationId);
          if (!row) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          const current = row.data;
          if (env.author !== current.ownerId && env.author !== current.renterId) {
            return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          }
          // V08 checked BEFORE staleness/window per T16!
          if (env.author === current.authorId) {
            return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          }
          // V04: exact latest reportCid
          if (p.reportCid !== current.reportCid) {
            // Check if same party attested two different CIDs -> freeze!
            const otherCidAtt = current.attestations.find(
              (a) => a.signerId === env.author && a.reportCid !== p.reportCid,
            );
            if (otherCidAtt) {
              const rec = storeStmt(ctx.tx, row.id, env, nowIso);
              if (!rec.ok) return rec;
              const fSaved = ctx.tx.repo(rentalHandoffRepo).put(
                row.id,
                {
                  ...current,
                  forkedCids: [...new Set([...current.forkedCids, otherCidAtt.attestationCid, env.cid])],
                  state: 'frozen',
                  revision: row.revision + 1,
                  updatedAt: nowIso,
                },
                { expectedRevision: row.revision },
              );
              if (!fSaved.ok) return fSaved;
              return ok({ accepted: true, appliedIds: [row.id], missingPhotos: [] as string[] });
            }
            return err(rentalsHandoffErrors.make('RENTALS_REPORT_STALE'));
          }
          // V02: pickup window on signed createdAt + 72h receipt bound
          if (
            !isInsidePickupWindow(current.startsAt, createdMs) ||
            createdMs > nowMs + CLOCK_SKEW_MS ||
            !isWithinReceiptBound(env.createdAt, nowMs)
          ) {
            return err(rentalsHandoffErrors.make('RENTALS_HANDOFF_WINDOW'));
          }
          if (current.state === 'cancelled') return err(appError('CONFLICT_STATE'));

          const rec = storeStmt(ctx.tx, row.id, env, nowIso);
          if (!rec.ok) return rec;

          if (current.attestations.some((a) => a.signerId === env.author && a.reportCid === p.reportCid)) {
            return ok({ accepted: true, appliedIds: [] as string[], missingPhotos: [] as string[] });
          }

          const photoResult = await verifyAndHoldPhotos(ctx.tx, current.photos, options);
          if (!photoResult.ok) return photoResult;

          const attestations = [
            ...current.attestations.filter((a) => a.reportCid === p.reportCid),
            {
              signerId: env.author,
              reportCid: p.reportCid,
              attestationCid: env.cid,
              createdAtClaim: env.createdAt,
              receivedAt: nowIso,
            },
          ];
          const hasOwner = attestations.some((a) => a.signerId === current.ownerId);
          const hasRenter = attestations.some((a) => a.signerId === current.renterId);
          const canAttest = hasOwner && hasRenter && photoResult.value.missingPhotos.length === 0;

          const next: RentalHandoff = {
            ...current,
            photos: [...photoResult.value.photos],
            attestations,
            ...(canAttest ? { attestedAt: nowIso, state: 'attested' as const } : {}),
            revision: row.revision + 1,
            updatedAt: nowIso,
          };
          const saved = ctx.tx.repo(rentalHandoffRepo).put(row.id, next, { expectedRevision: row.revision });
          if (!saved.ok) return saved;
          if (canAttest && current.state !== 'attested') {
            receivedFrom(ctx, env, me(ctx.actor)).emit(rentalHandoffAttestedEvent, {
              aggregate: { type: 'rental_handoff', id: row.id },
              revision: saved.value.revision,
              payload: {
                handoffId: row.id,
                reservationId: next.reservationId,
                ownerId: next.ownerId,
                renterId: next.renterId,
                reportCid: p.reportCid,
                reportRevision: next.reportRevision,
                attestationCids: attestations.map((a) => a.attestationCid),
                attestedAt: nowIso,
              },
            });
          }
          return ok({
            accepted: true,
            appliedIds: [row.id],
            missingPhotos: [...photoResult.value.missingPhotos],
          });
        }

        return err(appError('UNSUPPORTED_SCHEMA_VERSION'));
      },
    ),
  });

  // ---------------- 6. rentals.handoff.get ----------------
  const handoffGet = defineQuery({
    name: 'rentals.handoff.get',
    module: HANDOFF_MODULE,
    capability: 'rentals.handoff.read_own',
    input: getHandoffInput,
    handler(ctx, input) {
      const principal = me(ctx.actor);
      const row = ctx.tx.repo(rentalHandoffRepo).get(input.handoffId);
      if (!row || (row.data.ownerId !== principal && row.data.renterId !== principal)) {
        return err(appError('NOT_FOUND'));
      }
      const handoff = evaluateHandoffExpiry(row.data, ctx.clock.now(), ctx.clock.iso());
      const diffFromPrevious = handoff.previousChecklist
        ? computeChecklistDiff(handoff.previousChecklist, handoff.checklist)
        : undefined;
      const missingPhotos = missingPhotoIds(ctx.tx, handoff.photos, options);
      return ok({
        handoff,
        ...(diffFromPrevious ? { diffFromPrevious } : {}),
        missingPhotos,
      });
    },
  });

  // ---------------- 7. rentals.handoff.get_for_reservation ----------------
  const handoffGetForReservation = defineQuery({
    name: 'rentals.handoff.get_for_reservation',
    module: HANDOFF_MODULE,
    capability: 'rentals.handoff.read_own',
    input: getForReservationInput,
    handler(ctx, input) {
      const principal = me(ctx.actor);
      const resRow = ctx.tx.repo(rentalReservationRepo).get(input.reservationId);
      const row = findHandoffByReservation(ctx.tx, input.reservationId);
      if (!resRow && !row) return err(appError('NOT_FOUND'));
      if (resRow && resRow.data.ownerId !== principal && resRow.data.renterId !== principal) {
        return err(appError('NOT_FOUND'));
      }
      if (!row) return ok({});
      if (row.data.ownerId !== principal && row.data.renterId !== principal) {
        return err(appError('NOT_FOUND'));
      }
      const handoff = evaluateHandoffExpiry(row.data, ctx.clock.now(), ctx.clock.iso());
      return ok({ handoff });
    },
  });

  // ---------------- Subscribers (6 consumed events) ----------------

  const onReservationConfirmed = defineSubscriber({
    name: 'rentals.handoff.on_reservation_confirmed',
    module: HANDOFF_MODULE,
    events: [rentalReservationConfirmedEvent],
    handler(ctx, env) {
      if (findHandoffByReservation(ctx.tx, env.payload.reservationId)) return ok(undefined);
      const nowIso = ctx.clock.iso();
      const handoffId = ctx.ids.next();
      const record: RentalHandoff = {
        id: handoffId,
        tenantId: ctx.tenantId,
        reservationId: env.payload.reservationId,
        ownerId: env.payload.ownerId,
        renterId: env.payload.renterId,
        startsAt: env.payload.startsAt,
        checklistTemplate: [...env.payload.checklistTemplate],
        reportRevision: 1,
        checklist: [],
        readings: [],
        photos: [],
        signedReportHeld: false,
        attestations: [],
        changeRequests: [],
        changeRounds: 0,
        forkedCids: [],
        depositStatusNote: 'none',
        state: 'drafting',
        syncState: {},
        revision: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      const saved = ctx.tx.repo(rentalHandoffRepo).put(handoffId, record, { expectedRevision: 0 });
      return saved.ok ? ok(undefined) : saved;
    },
  });

  const onReservationCancelled = defineSubscriber({
    name: 'rentals.handoff.on_reservation_cancelled',
    module: HANDOFF_MODULE,
    events: [rentalReservationCancelledEvent],
    handler(ctx, env) {
      const row = findHandoffByReservation(ctx.tx, env.payload.reservationId);
      if (!row || row.data.state === 'attested' || row.data.state === 'cancelled') return ok(undefined);
      const saved = ctx.tx.repo(rentalHandoffRepo).put(
        row.id,
        { ...row.data, state: 'cancelled', revision: row.revision + 1, updatedAt: ctx.clock.iso() },
        { expectedRevision: row.revision },
      );
      return saved.ok ? ok(undefined) : saved;
    },
  });

  const onDepositAgreed = defineSubscriber({
    name: 'rentals.handoff.on_deposit_agreed',
    module: HANDOFF_MODULE,
    events: [rentalDepositAgreedEvent],
    handler(ctx, env) {
      const row = findHandoffByReservation(ctx.tx, env.payload.reservationId);
      if (!row || row.data.depositStatusNote === 'funded') return ok(undefined);
      const saved = ctx.tx.repo(rentalHandoffRepo).put(
        row.id,
        { ...row.data, depositStatusNote: 'agreed_unfunded', revision: row.revision + 1, updatedAt: ctx.clock.iso() },
        { expectedRevision: row.revision },
      );
      return saved.ok ? ok(undefined) : saved;
    },
  });

  const onDepositFunded = defineSubscriber({
    name: 'rentals.handoff.on_deposit_funded',
    module: HANDOFF_MODULE,
    events: [rentalDepositFundedEvent],
    handler(ctx, env) {
      const row = findHandoffByReservation(ctx.tx, env.payload.reservationId);
      if (!row) return ok(undefined);
      const saved = ctx.tx.repo(rentalHandoffRepo).put(
        row.id,
        { ...row.data, depositStatusNote: 'funded', revision: row.revision + 1, updatedAt: ctx.clock.iso() },
        { expectedRevision: row.revision },
      );
      return saved.ok ? ok(undefined) : saved;
    },
  });

  const onBlockAdded = defineSubscriber({
    name: 'rentals.handoff.on_block_added',
    module: HANDOFF_MODULE,
    events: [blockAddedView],
    handler(ctx, env) {
      const { blockerDid, blockedDid } = env.payload;
      const all = ctx.tx.repo(rentalHandoffRepo).query({ limit: 500 });
      if (!all.ok) return all;
      for (const row of all.value.items) {
        const match =
          (row.data.ownerId === blockerDid && row.data.renterId === blockedDid) ||
          (row.data.ownerId === blockedDid && row.data.renterId === blockerDid);
        if (!match) continue;
        const saved = ctx.tx.repo(rentalHandoffRepo).put(
          row.id,
          { ...row.data, notificationsSuppressed: true, revision: row.revision + 1, updatedAt: ctx.clock.iso() },
          { expectedRevision: row.revision },
        );
        if (!saved.ok) return saved;
      }
      return ok(undefined);
    },
  });

  const onPrivacyDeletion = defineSubscriber({
    name: 'rentals.handoff.on_privacy_deletion',
    module: HANDOFF_MODULE,
    events: [privacyDeletionCompletedView],
    handler(ctx, env) {
      const { deletedDid, pseudonymDid } = env.payload;
      const all = ctx.tx.repo(rentalHandoffRepo).query({ limit: 500 });
      if (!all.ok) return all;
      for (const row of all.value.items) {
        if (row.data.ownerId !== deletedDid && row.data.renterId !== deletedDid) continue;
        const saved = ctx.tx.repo(rentalHandoffRepo).put(
          row.id,
          {
            ...row.data,
            ownerId: row.data.ownerId === deletedDid ? pseudonymDid : row.data.ownerId,
            renterId: row.data.renterId === deletedDid ? pseudonymDid : row.data.renterId,
            ...(row.data.authorId === deletedDid ? { authorId: pseudonymDid } : {}),
            revision: row.revision + 1,
            updatedAt: ctx.clock.iso(),
          },
          { expectedRevision: row.revision },
        );
        if (!saved.ok) return saved;
      }
      return ok(undefined);
    },
  });

  const commands = [
    handoffDraft,
    handoffSubmit,
    handoffRequestChanges,
    handoffAttest,
    handoffReceive,
  ] as const;

  const queries = [handoffGet, handoffGetForReservation] as const;

  const subscribers = [
    onReservationConfirmed,
    onReservationCancelled,
    onDepositAgreed,
    onDepositFunded,
    onBlockAdded,
    onPrivacyDeletion,
  ] as const;

  const all: readonly AnyDefinition[] = [...commands, ...queries, ...subscribers];
  return { commands, queries, subscribers, all };
}
