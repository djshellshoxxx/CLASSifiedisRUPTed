import { archiveDefinitions } from './archive.ts';
import { listingLifecycleDefinitions } from './lifecycle.ts';
export { archiveRecordRepo, archiveRecordSchema, RESTORE_WINDOW_MS, AUTO_ARCHIVE_AFTER_MS } from './archive.ts';
import { appError, canonicalJson, defineCommand, defineEvent, defineQuery, err, ok, timestamp, uuidv7, z, type AppError, type CommandContext, type QueryContext, type ReadScope, type Result, type SignedEnvelope, type StoredRecord } from '@classrup/kernel';
import { publicListingSchema, tombstoneSchema, type PublicListingProjection, type VerifiedStatement } from '@classrup/discovery';

import { fields, listingErrors, listingKindSchema, listingRepo, listingStatusSchema, mediaRefSchema, publicationRepo, inventoryHoldRepo, subtypeRefSchema, type Listing } from './model.ts';
export { fields, listingErrors, listingKindSchema, listingStatusSchema, listingSchema, listingRepo, mediaRefSchema, publicationRepo, inventoryHoldRepo, subtypeRefSchema, type Listing, type MediaRef, type SubtypeRef } from './model.ts';

import { listingHistoryDefinitions, recordListingRevision, changedPublicFields, unsentPublicFields, type ListingHistoryOptions } from './history.ts';
export { unsentPublicFields, changedPublicFields, recordListingRevision, listingHistoryDefinitions, editErrors, publicEditFields, revisionFields, revisionSourceSchema, type ListingEditLockPort, type ListingEditLockResult, type ListingHistoryOptions } from './history.ts';
export { listingRevisionRepo, listingRevisionSchema, listingRevisionId, validateListingRevision, type ListingRevision } from './history.ts';

const holdChanged = defineEvent('bazaar.inventory.changed', 1, 'P2', z.strictObject({ listingId: z.string().max(512), state: z.enum(['active', 'released']) }));
const changed = defineEvent('bazaar.listing.changed', 1, 'P3', z.strictObject({ listingId: z.string().max(512), action: z.string().max(256) }));
export const listingDeletedEvent = defineEvent('bazaar.listing.deleted', 1, 'P1', z.strictObject({
  listingId: uuidv7(), ownerId: z.string().max(512),
  reason: z.enum(['owner', 'draft_purge', 'archive_purge']),
  keepEvidence: z.boolean(),
}));

export const LISTING_STATUS_TRANSITIONS: Readonly<Record<Listing['status'], readonly Listing['status'][]>> = {
  draft: ['published', 'deleted'],
  published: ['unpublished', 'published', 'expired'],
  unpublished: ['published', 'closed', 'archived'],
  expired: ['published', 'closed', 'archived'],
  closed: ['archived'],
  archived: ['unpublished', 'deleted'],
  deleted: [],
};

/** F08.S01.M02 ThreadContextPort implementation for context type `listing` (F01.S01.M01). */
export function createListingThreadContextPort(tx: ReadScope) {
  return {
    exists(listingId: string): boolean {
      const row = tx.repo(listingRepo).get(listingId);
      return !!row && row.data.status !== 'deleted';
    },
    isParty(listingId: string, did: string): boolean {
      const row = tx.repo(listingRepo).get(listingId);
      return !!row && row.data.status !== 'deleted' && row.data.ownerId === did;
    },
    roster(listingId: string): readonly string[] {
      const row = tx.repo(listingRepo).get(listingId);
      return row && row.data.status !== 'deleted' ? [row.data.ownerId] : [];
    },
    isClosed(listingId: string): boolean {
      const row = tx.repo(listingRepo).get(listingId);
      return !row || row.data.status === 'closed' || row.data.status === 'archived' || row.data.status === 'deleted';
    },
  };
}

export interface BazaarOptions {
  /** Resolve a category against an explicit local policy pack; there is deliberately no allow-all default. */
  readonly categoryAllowed: (categoryId: string) => boolean;
  readonly signProjection: (type: string, payload: unknown, revision: number, previousCid: string | null) => Promise<SignedEnvelope>;
  readonly verifyProjection: (envelope: unknown) => Promise<VerifiedStatement & { readonly prev: string | null }>;
  readonly history?: ListingHistoryOptions;
}
function owned(ctx: CommandContext | QueryContext, id: string) {
  const record = ctx.tx.repo(listingRepo).get(id);
  return record && ctx.actor.kind === 'user' && record.data.ownerId === ctx.actor.id ? ok(record) : err(appError('NOT_FOUND'));
}
function emitChange(ctx: CommandContext, record: StoredRecord<Listing>, action: string) {
  ctx.emit(changed, { aggregate: { type: 'listing', id: record.id }, revision: record.revision, payload: { listingId: record.id, action } });
}
function held(ctx: CommandContext, listingId: string): boolean {
  const page = ctx.tx.repo(inventoryHoldRepo).query({ where: { listing: listingId, state: 'active', expiry: { gt: new Date(ctx.clock.now()).toISOString() } }, limit: 1 });
  if (!page.ok) throw new Error('invalid hold query');
  // A bounded query that cannot prove absence must fail closed.
  return page.value.nextCursor !== undefined || page.value.items.some(r => r.data.state === 'active' && Date.parse(r.data.expiresAt) > ctx.clock.now());
}
export function publicProjection(record: StoredRecord<Listing>, expiresAt: string, available: boolean): PublicListingProjection {
  const d = record.data;
  return publicListingSchema.parse({ listingId: record.id, ownerId: d.ownerId, revision: record.revision + 1,
    kind: d.kind, title: d.title, description: d.description, categoryId: d.categoryId,
    ...(d.condition ? { condition: d.condition } : {}), tags: d.tags, locale: d.locale, regionCell: d.regionCell,
    barterOptIn: d.barterOptIn, availability: available ? 'available' : 'unavailable', ...(d.value ? { value: d.value } : {}), expiresAt });
}
function nextSeq(ctx: CommandContext, previousCid: string | undefined): Result<number, AppError> {
  if (!previousCid) return ok(1);
  const previous = ctx.tx.repo(publicationRepo).get(previousCid);
  const seq = previous?.data.envelope['seq'];
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 1) return err(appError('CONFLICT_STATE'));
  return ok(seq + 1);
}
export function bazaarDefinitions(options: BazaarOptions) {
  const create = defineCommand({ name: 'bazaar.listing.create', module: 'F01.S01.M01', capability: 'bazaar.listing.create', idempotent: true,
    input: z.strictObject({
      ...fields,
      listingId: uuidv7().optional(),
      id: uuidv7().optional(),
      kind: listingKindSchema,
      media: z.array(mediaRefSchema).max(10).optional(),
      subtypeRef: subtypeRefSchema.optional(),
    }).refine(d => !(d.listingId && d.id && d.listingId !== d.id), { path: ['id'], message: 'Conflicting listing ids.' })
      .refine(d => !d.media || new Set(d.media.map(m => m.ref)).size === d.media.length, { path: ['media'], message: 'Duplicate media refs.' }),
    handler(ctx, input) {
      if (ctx.actor.kind !== 'user') return err(appError('FORBIDDEN'));
      if (!options.categoryAllowed(input.categoryId)) return err(appError('PRECONDITION_FAILED'));
      const needsCondition = input.kind === 'sell' || input.kind === 'giveaway' || input.kind === 'rental';
      if (needsCondition && !input.condition) return err(appError('VALIDATION_FAILED'));
      const needsSubtype = input.kind === 'service' || input.kind === 'rental' || input.kind === 'auction';
      if (needsSubtype !== (input.subtypeRef !== undefined)) return err(appError('VALIDATION_FAILED'));
      const repo = ctx.tx.repo(listingRepo);
      const drafts = repo.query({ where: { owner: ctx.actor.id, status: 'draft' }, limit: 50 });
      if (!drafts.ok) return drafts;
      if (drafts.value.items.length >= 50) return err(appError('PRECONDITION_FAILED'));
      const { listingId: rawListingId, id: rawId, ...data } = input;
      const listingId = rawListingId ?? rawId ?? ctx.ids.next();
      const saved = repo.put(listingId, { ...data, ownerId: ctx.actor.id, status: 'draft', onHand: 1 }, { expectedRevision: 0 });
      if (!saved.ok) return saved;
      emitChange(ctx, saved.value, 'created');
      return ok(saved.value);
    },
  });
  const edit = defineCommand({ name: 'bazaar.listing.edit', module: 'F01.S01.M02', capability: 'bazaar.listing.edit', idempotent: true,
    input: z.strictObject({ ...fields, listingId: uuidv7(), expectedRevision: z.int().min(1), removeValue: z.boolean().optional() })
      .refine(input => !input.removeValue || input.value === undefined, { path: ['removeValue'], message: 'Remove or replace the declared value, not both.' }),
    async handler(ctx, input) {
      const found = owned(ctx, input.listingId); if (!found.ok) return found;
      const status = found.value.data.status;
      // A hold binds the revision an agreed Deal or proposal reviewed, so the listing stays unchanged under it.
      // Open offers without a hold are flagged and reconfirmed by the buyer instead (pricing/offers).
      if ((status !== 'draft' && status !== 'unpublished' && status !== 'published') || held(ctx, input.listingId)) return err(appError('CONFLICT_STATE'));
      // PS-003-02: edits are vault-local and never sign; the signed projection and publicationCid stay as published.
      // A published row past its expiry awaits the expiry command, so every edit to it fails closed, private-only included.
      if (status === 'published' && !(Date.parse(found.value.data.expiresAt ?? '') > ctx.clock.now())) return err(appError('CONFLICT_STATE'));
      if (!options.categoryAllowed(input.categoryId) || (found.value.data.kind !== 'wanted' && !input.condition)) return err(appError('PRECONDITION_FAILED'));
      const { listingId, expectedRevision, removeValue, value, ...data } = input;
      const next: Listing = { ...found.value.data, ...data };
      // Omission keeps the existing value; only explicit removal deletes it. Zero remains a value.
      if (removeValue) delete next.value;
      else if (value !== undefined) next.value = value;
      const saved = ctx.tx.repo(listingRepo).put(listingId, next, { expectedRevision });
      if (!saved.ok) return saved;
      const changedFields = changedPublicFields(found.value.data, saved.value.data);
      if (found.value.data.publicationCid && changedFields.length) {
        const revision = await recordListingRevision(ctx, saved.value, 'owner_edit', changedFields);
        if (!revision.ok) return revision;
      }
      emitChange(ctx, saved.value, 'edited'); return ok(saved.value);
    },
  });
  const publish = defineCommand({ name: 'bazaar.listing.publish', module: 'F01.S01.M03', capability: 'bazaar.listing.publish', idempotent: true,
    input: z.strictObject({ listingId: uuidv7(), expectedRevision: z.int().min(1), expiryDays: z.int().min(1).max(90).default(30) }),
    async handler(ctx, input) {
      const found = owned(ctx, input.listingId); if (!found.ok) return found;
      const record = found.value;
      if (record.revision !== input.expectedRevision) return err(appError('CONFLICT_REVISION', { params: { currentRevision: record.revision } }));
      const isRepublish = record.data.status === 'published';
      if (record.data.status !== 'draft' && record.data.status !== 'unpublished' && !isRepublish) return err(appError('CONFLICT_STATE'));
      if (isRepublish) {
        if (!(Date.parse(record.data.expiresAt ?? '') > ctx.clock.now()) || held(ctx, record.id)) return err(appError('CONFLICT_STATE'));
        const priorCid = record.data.publicationCid;
        const prior = priorCid ? ctx.tx.repo(publicationRepo).get(priorCid) : undefined;
        if (!prior || prior.data.listingId !== record.id || prior.data.envelope.cid !== priorCid) return err(appError('CONFLICT_STATE'));
        let verifiedPrior: VerifiedStatement & { readonly prev: string | null };
        try {
          await validatePublicationRecord(prior.data, options.verifyProjection);
          verifiedPrior = await options.verifyProjection(prior.data.envelope);
          if (verifiedPrior.author !== record.data.ownerId || verifiedPrior.type !== 'classrup.bazaar.listing/v1') return err(appError('VALIDATION_FAILED'));
        } catch { return err(appError('VALIDATION_FAILED')); }
        if (unsentPublicFields(record.data, verifiedPrior.payload).length === 0) return err(appError('CONFLICT_STATE'));
      }
      if (!options.categoryAllowed(record.data.categoryId)) return err(appError('PRECONDITION_FAILED'));
      const expiresAt = new Date(ctx.clock.now() + input.expiryDays * 86400000).toISOString();
      let projection: PublicListingProjection;
      try { projection = publicProjection(record, expiresAt, record.data.onHand === 1 && !held(ctx, record.id)); } catch { return err(appError('VALIDATION_FAILED')); }
      const seq = nextSeq(ctx, record.data.publicationCid);
      if (!seq.ok) return seq;
      const signed = await sign('classrup.bazaar.listing/v1', projection, seq.value, projection.ownerId, record.data.publicationCid ?? null);
      if (!signed.ok) return signed;
      const saved = ctx.tx.repo(listingRepo).put(record.id, { ...record.data, status: 'published', publicationCid: signed.value.cid, expiresAt }, { expectedRevision: input.expectedRevision });
      if (!saved.ok) return saved;
      const publication = ctx.tx.repo(publicationRepo).put(signed.value.cid, { envelope: signed.value, listingId: record.id }, { expectedRevision: 0 });
      if (!publication.ok) return publication;
      const history = await recordListingRevision(ctx, saved.value, 'system', []);
      if (!history.ok) return history;
      emitChange(ctx, saved.value, isRepublish ? 'republished' : 'published'); return ok({ listing: saved.value, envelope: signed.value, delivery: 'local-file-exchange' as const });
    },
  });
  async function sign(type: string, payload: unknown, revision: number, ownerId: string, prev: string | null) {
    try {
      const envelope = structuredClone(await options.signProjection(type, payload, revision, prev));
      const verified = await options.verifyProjection(envelope);
      // A valid signature must bind the exact chain position requested by this transaction.
      if (verified.author !== ownerId || verified.type !== type || verified.seq !== revision || verified.prev !== prev || canonicalJson(verified.payload) !== canonicalJson(payload) || verified.cid !== envelope.cid) return err(appError('FORBIDDEN'));
      return ok(envelope);
    } catch { return err(appError('VALIDATION_FAILED')); }
  }
  const unpublish = defineCommand({ name: 'bazaar.listing.unpublish', module: 'F01.S01.M03', capability: 'bazaar.listing.publish', idempotent: true,
    input: z.strictObject({ listingId: uuidv7(), expectedRevision: z.int().min(1) }),
    async handler(ctx, input) {
      const found = owned(ctx, input.listingId); if (!found.ok) return found;
      const record = found.value;
      if (record.revision !== input.expectedRevision) return err(appError('CONFLICT_REVISION', { params: { currentRevision: record.revision } }));
      if (record.data.status !== 'published' || held(ctx, record.id)) return err(appError('CONFLICT_STATE'));
      const seq = nextSeq(ctx, record.data.publicationCid);
      if (!seq.ok) return seq;
      const payload = { target: record.data.publicationCid, reason: 'owner', listingId: record.id, ownerId: record.data.ownerId, revision: record.revision + 1 };
      const signed = await sign('classrup.alpha.tombstone/v1', payload, seq.value, record.data.ownerId, record.data.publicationCid ?? null); if (!signed.ok) return signed;
      const { expiresAt: _expiresAt, ...data } = record.data;
      const saved = ctx.tx.repo(listingRepo).put(record.id, { ...data, status: 'unpublished', publicationCid: signed.value.cid }, { expectedRevision: input.expectedRevision });
      if (!saved.ok) return saved;
      const pub = ctx.tx.repo(publicationRepo).put(signed.value.cid, { envelope: signed.value, listingId: record.id }, { expectedRevision: 0 });
      if (!pub.ok) return pub; emitChange(ctx, saved.value, 'unpublished'); return ok({ listing: saved.value, envelope: signed.value });
    },
  });
  const endings = listingLifecycleDefinitions({ emitChange,
    endPublication: async (ctx, record, reason) => {
      const seq = nextSeq(ctx, record.data.publicationCid);
      if (!seq.ok) return seq;
      return sign('classrup.alpha.tombstone/v1',
        { target: record.data.publicationCid, reason, listingId: record.id, ownerId: record.data.ownerId, revision: record.revision + 1 },
        seq.value, record.data.ownerId, record.data.publicationCid ?? null);
    },
  });
  const { archive, close, expire, sweep } = endings;
  const get = defineQuery({ name: 'bazaar.listing.get', module: 'F01.S01.M01', capability: 'bazaar.listing.read', input: z.strictObject({ listingId: uuidv7() }), handler: (ctx, input) => owned(ctx, input.listingId) });
  const publication = defineQuery({ name: 'bazaar.listing.publication', module: 'F01.S01.M03', capability: 'bazaar.listing.read',
    input: z.strictObject({ listingId: uuidv7() }), async handler(ctx, input) {
      const found = owned(ctx, input.listingId); if (!found.ok) return found;
      const cid = found.value.data.publicationCid;
      if (!cid) return err(appError('NOT_FOUND'));
      const current = ctx.tx.repo(publicationRepo).get(cid);
      if (!current || current.data.listingId !== input.listingId || current.data.envelope.cid !== cid) return err(appError('VALIDATION_FAILED'));
      try {
        await validatePublicationRecord(current.data, options.verifyProjection);
        const verified = await options.verifyProjection(current.data.envelope);
        const expectedType = found.value.data.status === 'published' ? 'classrup.bazaar.listing/v1' : 'classrup.alpha.tombstone/v1';
        if (verified.author !== found.value.data.ownerId || verified.type !== expectedType) return err(appError('VALIDATION_FAILED'));
      } catch { return err(appError('VALIDATION_FAILED')); }
      return ok({ envelope: structuredClone(current.data.envelope) });
    } });
  const list = defineQuery({ name: 'bazaar.listing.list', module: 'F01.S01.M01', capability: 'bazaar.listing.read', input: z.strictObject({ cursor: z.string().max(2000).optional() }),
    handler(ctx, input) { if (ctx.actor.kind !== 'user') return err(appError('FORBIDDEN')); return ctx.tx.repo(listingRepo).query({ where: { owner: ctx.actor.id }, dir: 'desc', limit: 50, ...input }); },
  });
  const reserve = defineCommand({ name: 'bazaar.inventory.reserve', module: 'F01.S03.M01', capability: 'bazaar.inventory.reserve', idempotent: true,
    input: z.strictObject({ listingId: uuidv7(), expectedRevision: z.int().min(1), holdId: uuidv7(), subjectId: uuidv7(), revisionHash: z.string().min(16).max(200), expiresAt: timestamp() }),
    async handler(ctx, input) {
      const found = owned(ctx, input.listingId); if (!found.ok) return found;
      const r = found.value;
      if (r.revision !== input.expectedRevision) return err(appError('CONFLICT_REVISION', { params: { currentRevision: r.revision } }));
      const expiry = Date.parse(input.expiresAt);
      if (r.data.status !== 'published' || !r.data.barterOptIn || r.data.onHand !== 1 || expiry <= ctx.clock.now() || expiry > ctx.clock.now() + 30 * 86400000 || expiry > Date.parse(r.data.expiresAt ?? '') || held(ctx, r.id)) return err(appError('CONFLICT_STATE'));
      // A hold must not promise terms the signed projection no longer states; unsent local edits wait for re-publication.
      const projection = r.data.publicationCid ? ctx.tx.repo(publicationRepo).get(r.data.publicationCid) : undefined;
      if (!projection || projection.data.listingId !== r.id || unsentPublicFields(r.data, projection.data.envelope['payload']).length) return err(appError('CONFLICT_STATE'));
      const payload = { subjectId: input.subjectId, revisionHash: input.revisionHash, giverId: r.data.ownerId, itemId: r.id, expiresAt: input.expiresAt, holdId: input.holdId };
      const signed = await sign('classrup.alpha.reservation/v1', payload, 1, r.data.ownerId, null);
      if (!signed.ok) return signed;
      const saved = ctx.tx.repo(inventoryHoldRepo).put(input.holdId, { listingId: r.id, ownerId: r.data.ownerId, subjectId: input.subjectId, revisionHash: input.revisionHash, expiresAt: input.expiresAt, state: 'active' }, { expectedRevision: 0 });
      if (!saved.ok) return saved;
      const pub = ctx.tx.repo(publicationRepo).put(signed.value.cid, { envelope: signed.value, listingId: r.id }, { expectedRevision: 0 });
      if (!pub.ok) return pub;
      ctx.emit(holdChanged, { aggregate: { type: 'inventory_hold', id: input.holdId }, revision: saved.value.revision, payload: { listingId: r.id, state: 'active' } }); return ok({ hold: saved.value, envelope: signed.value });
    },
  });
  const release = defineCommand({ name: 'bazaar.inventory.release', module: 'F01.S03.M01', capability: 'bazaar.inventory.reserve', idempotent: true,
    input: z.strictObject({ holdId: uuidv7(), expectedRevision: z.int().min(1), reason: z.enum(['released', 'withdrawn', 'expired']).default('released') }),
    async handler(ctx, input) {
      const repo = ctx.tx.repo(inventoryHoldRepo); const hold = repo.get(input.holdId);
      if (!hold || ctx.actor.kind !== 'user' || hold.data.ownerId !== ctx.actor.id) return err(appError('NOT_FOUND'));
      if (hold.data.state !== 'active') return err(appError('CONFLICT_STATE'));
      if (hold.revision !== input.expectedRevision) return err(appError('CONFLICT_REVISION', { params: { currentRevision: hold.revision } }));
      const payload = { subjectId: hold.data.subjectId, revisionHash: hold.data.revisionHash, giverId: hold.data.ownerId, itemId: hold.data.listingId, holdId: hold.id, reason: input.reason };
      const signed = await sign('classrup.alpha.reservation_release/v1', payload, 1, hold.data.ownerId, null);
      if (!signed.ok) return signed;
      const saved = repo.put(input.holdId, { ...hold.data, state: 'released' }, { expectedRevision: input.expectedRevision });
      if (!saved.ok) return saved;
      const pub = ctx.tx.repo(publicationRepo).put(signed.value.cid, { envelope: signed.value, listingId: hold.data.listingId }, { expectedRevision: 0 });
      if (!pub.ok) return pub;
      ctx.emit(holdChanged, { aggregate: { type: 'inventory_hold', id: input.holdId }, revision: saved.value.revision, payload: { listingId: hold.data.listingId, state: 'released' } });
      return ok({ ...saved.value, hold: saved.value, envelope: signed.value });
    },
  });
  const unsentChanges = defineQuery({ name: 'bazaar.listing.unsent_changes', module: 'F01.S01.M03', capability: 'bazaar.listing.read',
    input: z.strictObject({ listingId: uuidv7() }), async handler(ctx, input) {
      const found = owned(ctx, input.listingId); if (!found.ok) return found;
      const cid = found.value.data.publicationCid;
      if (found.value.data.status !== 'published' || !cid) {
        return ok({ hasUnsentChanges: false, unsentFields: [] as ReturnType<typeof unsentPublicFields>, publishedCid: null as string | null });
      }
      const current = ctx.tx.repo(publicationRepo).get(cid);
      if (!current || current.data.listingId !== input.listingId || current.data.envelope.cid !== cid) return err(appError('VALIDATION_FAILED'));
      let verified: VerifiedStatement & { readonly prev: string | null };
      try {
        await validatePublicationRecord(current.data, options.verifyProjection);
        verified = await options.verifyProjection(current.data.envelope);
        if (verified.author !== found.value.data.ownerId || verified.type !== 'classrup.bazaar.listing/v1') return err(appError('VALIDATION_FAILED'));
      } catch { return err(appError('VALIDATION_FAILED')); }
      const diff = unsentPublicFields(found.value.data, verified.payload);
      return ok({ hasUnsentChanges: diff.length > 0, unsentFields: diff, publishedCid: cid as string | null });
    } });
  const deleteListing = defineCommand({ name: 'bazaar.listing.delete', module: 'F01.S01.M01', capability: 'bazaar.listing.delete', idempotent: true,
    input: z.strictObject({ listingId: uuidv7(), expectedRevision: z.int().min(1) }),
    handler(ctx, input) {
      const found = owned(ctx, input.listingId); if (!found.ok) return found;
      const record = found.value;
      if (record.data.status !== 'draft') return err(appError('CONFLICT_STATE'));
      if (record.revision !== input.expectedRevision) return err(appError('CONFLICT_REVISION', { params: { currentRevision: record.revision } }));
      const deletedAt = ctx.clock.iso();
      const { expiresAt: _expiresAt, ...rest } = record.data;
      const saved = ctx.tx.repo(listingRepo).put(record.id, { ...rest, status: 'deleted', deletedAt }, { expectedRevision: input.expectedRevision });
      if (!saved.ok) return saved;
      ctx.emit(listingDeletedEvent, { aggregate: { type: 'listing', id: record.id }, revision: saved.value.revision,
        payload: { listingId: uuidv7().parse(record.id), ownerId: record.data.ownerId, reason: 'owner', keepEvidence: false } });
      return ok({ listingId: record.id, deletedAt });
    },
  });
  const applyStatus = defineCommand({ name: 'bazaar.listing.apply_status', module: 'F01.S01.M01', capability: 'bazaar.listing.apply_status', idempotent: true,
    input: z.strictObject({
      listingId: uuidv7(),
      expectedRevision: z.int().min(1),
      to: listingStatusSchema,
      expiresAt: timestamp().optional(),
      publicationId: uuidv7().optional(),
      closeReason: z.enum(['sold', 'given', 'traded', 'fulfilled', 'sold_out', 'other']).optional(),
      keepEvidence: z.boolean().optional(),
      reason: z.enum(['owner', 'policy_changed', 'expiry', 'renew', 'deferral', 'close', 'archive', 'restore', 'purge']),
    }),
    handler(ctx, input) {
      const record = ctx.tx.repo(listingRepo).get(input.listingId);
      if (!record) return err(appError('NOT_FOUND'));
      if (ctx.actor.kind === 'user' && record.data.ownerId !== ctx.actor.id) return err(appError('NOT_FOUND'));
      if (ctx.actor.kind !== 'user' && ctx.actor.kind !== 'system') return err(appError('FORBIDDEN'));
      if (record.revision !== input.expectedRevision) return err(appError('CONFLICT_REVISION', { params: { currentRevision: record.revision } }));
      const allowed = LISTING_STATUS_TRANSITIONS[record.data.status];
      if (!allowed.includes(input.to)) return err(appError('CONFLICT_STATE'));
      if (input.to === 'published' && !input.expiresAt) return err(appError('VALIDATION_FAILED'));
      if (input.to === 'closed' && !input.closeReason) return err(appError('VALIDATION_FAILED'));
      const next: Listing = { ...record.data, status: input.to };
      if (input.to === 'published') {
        next.expiresAt = input.expiresAt;
        if (input.publicationId) next.currentPublicationId = input.publicationId;
        if (!next.publishedAt) next.publishedAt = ctx.clock.iso();
      } else if (input.to === 'unpublished' || input.to === 'expired' || input.to === 'closed' || input.to === 'archived' || input.to === 'deleted') {
        delete next.expiresAt;
      }
      if (input.to === 'closed') next.closeReason = input.closeReason;
      if (input.to === 'deleted') next.deletedAt = ctx.clock.iso();
      const saved = ctx.tx.repo(listingRepo).put(record.id, next, { expectedRevision: input.expectedRevision });
      if (!saved.ok) return saved;
      if (input.to === 'deleted') {
        ctx.emit(listingDeletedEvent, { aggregate: { type: 'listing', id: record.id }, revision: saved.value.revision,
          payload: {
            listingId: uuidv7().parse(record.id),
            ownerId: record.data.ownerId,
            reason: input.reason === 'purge' ? 'archive_purge' : input.reason === 'owner' ? 'owner' : 'draft_purge',
            keepEvidence: input.keepEvidence ?? false,
          } });
      }
      return ok({ listingId: saved.value.id, revision: saved.value.revision, status: saved.value.data.status });
    },
  });
  const applyEdit = defineCommand({ name: 'bazaar.listing.apply_edit', module: 'F01.S01.M01', capability: 'bazaar.listing.apply_edit', idempotent: true,
    input: z.strictObject({
      listingId: uuidv7(),
      expectedRevision: z.int().min(1),
      patch: z.strictObject({
        title: fields.title.optional(),
        description: fields.description.optional(),
        categoryId: fields.categoryId.optional(),
        condition: fields.condition,
        media: z.array(mediaRefSchema).max(10).optional(),
        tags: fields.tags.optional(),
        regionCell: fields.regionCell,
        value: fields.value,
      }),
    }),
    handler(ctx, input) {
      const record = ctx.tx.repo(listingRepo).get(input.listingId);
      if (!record) return err(appError('NOT_FOUND'));
      if (ctx.actor.kind === 'user' && record.data.ownerId !== ctx.actor.id) return err(appError('NOT_FOUND'));
      if (ctx.actor.kind !== 'user' && ctx.actor.kind !== 'system') return err(appError('FORBIDDEN'));
      if (record.data.status !== 'draft' && record.data.status !== 'published' && record.data.status !== 'unpublished') {
        return err(appError('CONFLICT_STATE'));
      }
      if (record.revision !== input.expectedRevision) return err(appError('CONFLICT_REVISION', { params: { currentRevision: record.revision } }));
      if (input.patch.categoryId !== undefined && !options.categoryAllowed(input.patch.categoryId)) {
        return err(listingErrors.make('BAZAAR_LISTING_CATEGORY_INVALID'));
      }
      if (input.patch.media && new Set(input.patch.media.map(m => m.ref)).size !== input.patch.media.length) {
        return err(listingErrors.make('BAZAAR_LISTING_MEDIA_INVALID'));
      }
      const next: Listing = { ...record.data };
      const changedKeys: string[] = [];
      for (const [k, v] of Object.entries(input.patch) as [keyof typeof input.patch, unknown][]) {
        if (v === undefined) continue;
        if (canonicalJson(record.data[k]) !== canonicalJson(v)) {
          (next as Record<string, unknown>)[k] = v;
          changedKeys.push(k);
        }
      }
      if (changedKeys.length === 0) return err(appError('VALIDATION_FAILED'));
      const saved = ctx.tx.repo(listingRepo).put(record.id, next, { expectedRevision: input.expectedRevision });
      if (!saved.ok) return saved;
      return ok({ listingId: saved.value.id, revision: saved.value.revision, changedFields: changedKeys });
    },
  });
  const listMine = defineQuery({ name: 'bazaar.listing.list_mine', module: 'F01.S01.M01', capability: 'bazaar.listing.read_own',
    input: z.strictObject({
      status: listingStatusSchema.optional(),
      kind: listingKindSchema.optional(),
      cursor: z.string().regex(/^\d{1,9}$/).optional(),
      limit: z.int().min(1).max(50).default(50),
    }),
    handler(ctx, input) {
      if (ctx.actor.kind !== 'user') return err(appError('FORBIDDEN'));
      const where: Record<string, string> = { owner: ctx.actor.id };
      if (input.status) where['status'] = input.status;
      const rows: StoredRecord<Listing>[] = [];
      let cursor: string | undefined;
      do {
        const page = ctx.tx.repo(listingRepo).query({ where, dir: 'desc', limit: 500, ...(cursor ? { cursor } : {}) });
        if (!page.ok) return page;
        rows.push(...page.value.items);
        cursor = page.value.nextCursor;
      } while (cursor);
      const filtered = input.kind ? rows.filter(r => r.data.kind === input.kind) : rows;
      const from = Number(input.cursor ?? 0);
      const items = filtered.slice(from, from + input.limit);
      return ok({ items, ...(from + input.limit < filtered.length ? { nextCursor: String(from + input.limit) } : {}) });
    },
  });
  const history = listingHistoryDefinitions(options.history);
  const lifecycle = archiveDefinitions();
  return { create, delete: deleteListing, applyStatus, applyEdit, edit, publish, unpublish, archive, close, expire, sweep, get, list, listMine, publication, unsentChanges, reserve, release, history, lifecycle,
    all: [create, deleteListing, applyStatus, applyEdit, edit, publish, unpublish, get, list, listMine, publication, unsentChanges, reserve, release, ...endings.all, ...history.all, ...lifecycle.all] as const };
}

/**
 * Deal-linked hold on a published sell listing, placed inside the caller's acceptance transaction (F01.S03.M01).
 * Release it with releaseSubjectReservations. Statements for the hold are the caller's to publish.
 */
export function placeSaleHold(ctx: CommandContext, input: { readonly listingId: string; readonly holdId: string; readonly subjectId: string; readonly revisionHash: string; readonly expiresAt: string }) {
  const found = owned(ctx, input.listingId); if (!found.ok) return found;
  const listing = found.value;
  if (listing.data.status !== 'published' || listing.data.kind !== 'sell' || listing.data.onHand !== 1 || !(Date.parse(listing.data.expiresAt ?? '') > ctx.clock.now()) || !(Date.parse(input.expiresAt) > ctx.clock.now()) || held(ctx, listing.id)) return err(appError('CONFLICT_STATE'));
  const saved = ctx.tx.repo(inventoryHoldRepo).put(input.holdId, { listingId: listing.id, ownerId: listing.data.ownerId, subjectId: input.subjectId, revisionHash: input.revisionHash, expiresAt: input.expiresAt, state: 'active' }, { expectedRevision: 0 });
  if (!saved.ok) return saved;
  ctx.emit(holdChanged, { aggregate: { type: 'inventory_hold', id: input.holdId }, revision: saved.value.revision, payload: { listingId: listing.id, state: 'active' } });
  return saved;
}

/** A Deal-linked sale hold gets a new lease once less than this is left, of at most the first lease's length. */
const RENEW_WINDOW_MS = 86_400_000;
const RENEW_STEP_MS = 7 * 86_400_000;

/**
 * PS-008-03.R05: the holds of a subject that are due for a new lease while its Deal lives (`liveUntil`), each with its new
 * end. Only active holds, so a converted or released one never changes. A hold that lapsed while the app was closed comes
 * back, unless the item has since been sold or is held for someone else.
 */
export function dueSaleHoldRenewals(tx: ReadScope, subjectId: string, liveUntil: number, now: number) {
  const holds = tx.repo(inventoryHoldRepo);
  const page = holds.query({ where: { subject: subjectId, state: 'active' }, limit: 500 });
  if (!page.ok) throw new Error('invalid hold query');
  const next = Math.min(now + RENEW_STEP_MS, liveUntil);
  return page.value.items.flatMap((hold) => {
    const ends = Date.parse(hold.data.expiresAt);
    if (ends - now >= RENEW_WINDOW_MS || next <= ends || next <= now) return [];
    if (tx.repo(listingRepo).get(hold.data.listingId)?.data.onHand !== 1) return [];
    if (ends <= now) {
      const live = holds.query({ where: { listing: hold.data.listingId, state: 'active', expiry: { gt: new Date(now).toISOString() } }, limit: 500 });
      if (!live.ok || live.value.items.some((other) => other.data.subjectId !== subjectId)) return [];
    }
    return [{ hold, expiresAt: new Date(next).toISOString() }];
  });
}

/** Extends what dueSaleHoldRenewals names, inside the caller's sweep. The signed reservation is not re-issued. */
export function renewSaleHolds(ctx: CommandContext, subjectId: string, liveUntil: number): Result<number, AppError> {
  if (ctx.actor.kind !== 'user') return err(appError('FORBIDDEN'));
  const due = dueSaleHoldRenewals(ctx.tx, subjectId, liveUntil, ctx.clock.now());
  for (const { hold, expiresAt } of due) {
    if (hold.data.ownerId !== ctx.actor.id) return err(appError('FORBIDDEN'));
    const saved = ctx.tx.repo(inventoryHoldRepo).put(hold.id, { ...hold.data, expiresAt }, { expectedRevision: hold.revision });
    if (!saved.ok) return saved;
    ctx.emit(holdChanged, { aggregate: { type: 'inventory_hold', id: hold.id }, revision: saved.value.revision, payload: { listingId: hold.data.listingId, state: 'active' } });
  }
  return ok(due.length);
}

/**
 * The Deal behind a sale hold has completed (PS-008-03.R05): the hold converts and the single item leaves stock, so it
 * cannot be offered or held again. Stock is taken even when the hold has already lapsed or was released.
 */
export function completeSale(ctx: CommandContext, input: { readonly listingId: string; readonly subjectId: string }): Result<void, AppError> {
  if (ctx.actor.kind !== 'user') return err(appError('FORBIDDEN'));
  const holds = ctx.tx.repo(inventoryHoldRepo);
  const page = holds.query({ where: { subject: input.subjectId, state: 'active' }, limit: 500 });
  if (!page.ok) return page;
  if (page.value.nextCursor) return err(appError('PRECONDITION_FAILED'));
  for (const hold of page.value.items) {
    if (hold.data.listingId !== input.listingId) continue;
    if (hold.data.ownerId !== ctx.actor.id) return err(appError('FORBIDDEN'));
    const saved = holds.put(hold.id, { ...hold.data, state: 'converted' }, { expectedRevision: hold.revision });
    if (!saved.ok) return saved;
    // The inventory event only says whether a hold is still live; a converted one is not.
    ctx.emit(holdChanged, { aggregate: { type: 'inventory_hold', id: hold.id }, revision: saved.value.revision, payload: { listingId: hold.data.listingId, state: 'released' } });
  }
  const listing = owned(ctx, input.listingId);
  // A listing that no longer exists has no stock left to take.
  if (!listing.ok || listing.value.data.onHand === 0) return ok(undefined);
  const saved = ctx.tx.repo(listingRepo).put(listing.value.id, { ...listing.value.data, onHand: 0 }, { expectedRevision: listing.value.revision });
  if (!saved.ok) return saved;
  emitChange(ctx, saved.value, 'sold');
  return ok(undefined);
}

/** Local single-item promise only; never implies a remote/global inventory lock. */
export function ownReservationExists(ctx: CommandContext, subjectId: string, revisionHash: string, itemId: string, requiredExpiry: number): boolean {
  if (ctx.actor.kind !== 'user') return false;
  const principal = ctx.actor.id;
  const page = ctx.tx.repo(inventoryHoldRepo).query({ where: { listing: itemId, state: 'active', expiry: { gt: new Date(ctx.clock.now()).toISOString() } }, limit: 500 });
  return page.ok && page.value.items.some(r => r.data.ownerId === principal && r.data.subjectId === subjectId
    && r.data.revisionHash === revisionHash && r.data.state === 'active' && Date.parse(r.data.expiresAt) >= requiredExpiry && Date.parse(r.data.expiresAt) > ctx.clock.now());
}
/** Validate signed publication records before rebuilding an export/import cache. */
export async function validatePublicationRecord(input: unknown, verify: BazaarOptions['verifyProjection']): Promise<void> {
  const data = publicationRepo.schema.parse(input);
  const envelope = await verify(data.envelope);
  if (envelope.type === 'classrup.bazaar.listing/v1') {
    const p = publicListingSchema.parse(envelope.payload);
    if (p.ownerId !== envelope.author || p.listingId !== data.listingId) throw new Error('Publication author or subject mismatch');
  } else if (envelope.type === 'classrup.alpha.tombstone/v1') {
    const p = tombstoneSchema.parse(envelope.payload);
    if (p.ownerId !== envelope.author || p.listingId !== data.listingId) throw new Error('Tombstone author or subject mismatch');
  } else if (envelope.type === 'classrup.alpha.reservation/v1') {
    const p = z.strictObject({ subjectId: uuidv7(), revisionHash: z.string().min(16).max(200), giverId: z.string().max(512), itemId: uuidv7(), expiresAt: timestamp(), holdId: uuidv7() }).parse(envelope.payload);
    if (p.giverId !== envelope.author || p.itemId !== data.listingId) throw new Error('Reservation author or subject mismatch');
  } else if (envelope.type === 'classrup.alpha.reservation_release/v1') {
    const p = z.strictObject({ subjectId: uuidv7(), revisionHash: z.string().min(16).max(200), giverId: z.string().max(512), itemId: uuidv7(), holdId: uuidv7(), reason: z.enum(['released', 'withdrawn', 'expired']) }).parse(envelope.payload);
    if (p.giverId !== envelope.author || p.itemId !== data.listingId) throw new Error('Reservation release author or subject mismatch');
  } else throw new Error('Unsupported publication type');
}

/** Called inside the coordinator's transaction on explicit cancel/expiry/recovery. */
export function releaseSubjectReservations(ctx: CommandContext, subjectId: string) {
  if (ctx.actor.kind !== 'user') return err(appError('FORBIDDEN'));
  const principal = ctx.actor.id;
  const repo = ctx.tx.repo(inventoryHoldRepo);
  const page = repo.query({ where: { subject: subjectId, state: 'active' }, limit: 500 });
  if (!page.ok) return page;
  if (page.value.nextCursor) return err(appError('PRECONDITION_FAILED'));
  let released = 0;
  for (const hold of page.value.items) {
    if (hold.data.ownerId !== principal) return err(appError('FORBIDDEN'));
    const saved = repo.put(hold.id, { ...hold.data, state: 'released' }, { expectedRevision: hold.revision });
    if (!saved.ok) return saved;
    ctx.emit(holdChanged, { aggregate: { type: 'inventory_hold', id: hold.id }, revision: saved.value.revision, payload: { listingId: hold.data.listingId, state: 'released' } });
    released++;
  }
  return ok(released);
}
