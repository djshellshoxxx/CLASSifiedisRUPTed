import { appError, canonicalJson, defineCommand, defineErrors, defineEvent, defineQuery, defineRepo, err, ok, sha256Hex, timestamp, uuidv7, z, type AppError, type CommandContext, type QueryContext, type Result, type StoredRecord } from '@classrup/kernel';
import { publicListingSchema } from '@classrup/discovery';
import { listingRepo, listingSchema, type Listing } from './model.ts';

export const publicEditFields = ['title', 'description', 'categoryId', 'condition', 'tags', 'locale', 'regionCell', 'barterOptIn', 'value'] as const;
export const revisionFields = [...publicEditFields, 'price', 'variant_price', 'media', 'keywords', 'budgetVisible', 'minCondition'] as const;
const fieldSchema = z.enum(revisionFields);
const materialFields = new Set<string>(['categoryId', 'condition', 'value', 'price', 'variant_price']);
const snapshotSchema = listingSchema.omit({
  privateNotes: true, status: true, onHand: true, publicationCid: true, expiresAt: true,
  currentPublicationId: true, publishedAt: true, closeReason: true, deletedAt: true,
});
export const revisionSourceSchema = z.enum(['system', 'owner_edit', 'sell_terms', 'variant', 'wanted_spec']);
export const listingRevisionSchema = z.strictObject({
  listingId: uuidv7(), revisionNo: z.int().min(1), ownerId: z.string().max(512), editorId: z.string().max(512),
  source: revisionSourceSchema, changedFields: z.array(fieldSchema).max(20),
  material: z.boolean(), snapshot: snapshotSchema, snapshotHash: z.string().regex(/^sha256-[a-f0-9]{64}$/),
  wasPublic: z.boolean(), createdAt: timestamp(),
}).superRefine((data, ctx) => {
  if (data.ownerId !== data.editorId || data.ownerId !== data.snapshot.ownerId) ctx.addIssue({ code: 'custom', message: 'Revision owner mismatch' });
  if (new Set(data.changedFields).size !== data.changedFields.length) ctx.addIssue({ code: 'custom', message: 'Duplicate changed fields' });
  if (data.material !== data.changedFields.some(field => materialFields.has(field))) ctx.addIssue({ code: 'custom', message: 'Invalid material marker' });
});
export type ListingRevision = z.output<typeof listingRevisionSchema>;
export const listingRevisionRepo = defineRepo({ type: 'bazaar.listing_revision', schema: listingRevisionSchema,
  indexes: { listing: data => data.listingId, number: data => String(data.revisionNo).padStart(16, '0') } });
export const editErrors = defineErrors({
  BAZAAR_EDIT_REVISION_LIMIT: { status: 409, retryable: false },
  BAZAAR_EDIT_POLICY_BLOCKED: { status: 422, retryable: false },
  BAZAAR_EDIT_AUCTION_HAS_BIDS: { status: 409, retryable: false },
});
const edited = defineEvent('bazaar.listing.edited', 1, 'P1', z.strictObject({
  listingId: uuidv7(), ownerId: z.string().max(512), revision: z.int(), status: listingSchema.shape.status,
  material: z.boolean(), changedFields: z.array(fieldSchema).max(100000),
  source: z.enum(['owner_edit', 'sell_terms', 'variant', 'wanted_spec', 'system', 'host_projection']),
  projectionCid: z.string().max(512).optional(),
  auctionId: uuidv7().optional(),
}));

export interface ListingEditLockResult {
  readonly locked: boolean;
  readonly bidCount: number;
  readonly lastKnownAt: string;
  readonly auctionId?: string;
}

export interface ListingEditLockPort {
  editLock(input: { readonly listingId: string }): Result<ListingEditLockResult, AppError>;
}

export interface ListingHistoryOptions {
  readonly editLock?: ListingEditLockPort;
}

export function changedPublicFields(before: Listing, after: Listing): Array<typeof publicEditFields[number]> {
  return publicEditFields.filter(field => canonicalJson(before[field]) !== canonicalJson(after[field]));
}
/**
 * Public fields whose vault value differs from a signed listing projection. Barter and reservations identify an item by
 * its publication CID, so any difference means that CID no longer describes what the owner holds locally. Private-only
 * edits never count; an unparsable projection reports every field so callers fail closed.
 */
export function unsentPublicFields(listing: Listing, signedPayload: unknown): Array<typeof publicEditFields[number]> {
  const signed = publicListingSchema.safeParse(signedPayload);
  if (!signed.success) return [...publicEditFields];
  const projected: Record<string, unknown> = signed.data;
  return publicEditFields.filter(field => canonicalJson(listing[field]) !== canonicalJson(projected[field]));
}
function snapshot(data: Listing) {
  const {
    privateNotes: _notes, status: _status, onHand: _onHand, publicationCid: _cid, expiresAt: _expiry,
    currentPublicationId: _pubId, publishedAt: _pubAt, closeReason: _closeReason, deletedAt: _deletedAt,
    ...publicData
  } = data;
  return snapshotSchema.parse(publicData);
}
/** Stable alpha storage key makes (listing, revision) unique and prevents accidental overwrite. */
export const listingRevisionId = (listingId: string, revision: number): string => `${listingId}:${String(revision).padStart(16, '0')}`;

export async function recordListingRevision(
  ctx: CommandContext,
  record: StoredRecord<Listing>,
  source: ListingRevision['source'],
  changedFields: ListingRevision['changedFields'],
  options?: ListingHistoryOptions,
) {
  const actorAllowed = (ctx.actor.kind === 'user' && ctx.actor.id === record.data.ownerId)
    || (ctx.actor.kind === 'system' && source !== 'owner_edit');
  if (!actorAllowed) return err(appError('FORBIDDEN'));
  const material = changedFields.some(field => materialFields.has(field));
  if (record.data.kind === 'auction' && material && options?.editLock) {
    let lock: Result<ListingEditLockResult, AppError>;
    try { lock = options.editLock.editLock({ listingId: record.id }); } catch { return err(appError('DEPENDENCY_UNAVAILABLE')); }
    if (!lock.ok) return err(appError('DEPENDENCY_UNAVAILABLE'));
    if (lock.value.locked) {
      return err(editErrors.make('BAZAAR_EDIT_AUCTION_HAS_BIDS', {
        params: { bidCount: lock.value.bidCount, lastKnownAt: lock.value.lastKnownAt, ...(lock.value.auctionId ? { auctionId: lock.value.auctionId } : {}) },
      }));
    }
  }
  const repo = ctx.tx.repo(listingRevisionRepo);
  const existing = repo.query({ where: { listing: record.id }, limit: 100 });
  if (!existing.ok) return existing;
  if (existing.value.items.length >= 100 || existing.value.nextCursor) return err(editErrors.make('BAZAAR_EDIT_REVISION_LIMIT'));
  if (source === 'owner_edit' && existing.value.items.filter(row => row.data.source === 'owner_edit' && Date.parse(row.data.createdAt) > ctx.clock.now() - 3600000).length >= 20) return err(appError('RATE_LIMITED', { retryAfterMs: 3600000 }));
  const listingId = uuidv7().parse(record.id);
  const publicData = snapshot(record.data);
  const saved = repo.put(listingRevisionId(record.id, record.revision), { listingId, revisionNo: record.revision,
    ownerId: record.data.ownerId, editorId: record.data.ownerId, source, changedFields, material, snapshot: publicData,
    snapshotHash: `sha256-${await sha256Hex(canonicalJson(publicData))}`, wasPublic: record.data.status === 'published', createdAt: ctx.clock.iso() }, { expectedRevision: 0 });
  if (!saved.ok) return saved;
  if (source !== 'system') ctx.emit(edited, { aggregate: { type: 'listing', id: record.id }, revision: record.revision,
    payload: { listingId, ownerId: record.data.ownerId, revision: record.revision, status: record.data.status, material, changedFields, source } });
  return ok(saved.value);
}
export async function validateListingRevision(input: unknown): Promise<void> {
  const row = listingRevisionSchema.parse(input);
  if (row.snapshotHash !== `sha256-${await sha256Hex(canonicalJson(row.snapshot))}`) throw new Error('Listing revision snapshot hash mismatch');
}

async function verifyStored(record: StoredRecord<ListingRevision>, listingId: string, ownerId: string): Promise<void> {
  if (record.id !== listingRevisionId(record.data.listingId, record.data.revisionNo) || record.data.listingId !== listingId || record.data.ownerId !== ownerId) throw new Error('Listing revision key or owner mismatch');
  await validateListingRevision(record.data);
}

export function listingHistoryDefinitions(options: ListingHistoryOptions = {}) {
  function owner(ctx: QueryContext, listingId: string): boolean {
    const listing = ctx.tx.repo(listingRepo).get(listingId);
    return !!listing && ctx.actor.kind === 'user' && listing.data.ownerId === ctx.actor.id;
  }
  const record = defineCommand({ name: 'bazaar.listing_revision.record', module: 'F01.S01.M02', capability: 'bazaar.listing_revision.record', idempotent: true,
    input: z.strictObject({
      listingId: uuidv7(),
      expectedRevision: z.int().min(1),
      source: revisionSourceSchema,
      changedFields: z.array(fieldSchema).min(1).max(20),
      snapshotPatch: z.record(z.string().max(64), z.unknown()).optional(),
    }).refine(d => new Set(d.changedFields).size === d.changedFields.length, { path: ['changedFields'], message: 'Duplicate changed fields.' }),
    async handler(ctx, input) {
      const listing = ctx.tx.repo(listingRepo).get(input.listingId);
      if (!listing) return err(appError('NOT_FOUND'));
      if (ctx.actor.kind === 'user' && listing.data.ownerId !== ctx.actor.id) return err(appError('NOT_FOUND'));
      if (ctx.actor.kind !== 'user' && ctx.actor.kind !== 'system') return err(appError('FORBIDDEN'));
      if (listing.data.status !== 'draft' && listing.data.status !== 'published' && listing.data.status !== 'unpublished') {
        return err(appError('CONFLICT_STATE'));
      }
      if (listing.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: listing.revision } }));
      }
      const material = input.changedFields.some(field => materialFields.has(field));
      if (listing.data.kind === 'auction' && material && options.editLock) {
        let lock: Result<ListingEditLockResult, AppError>;
        try { lock = options.editLock.editLock({ listingId: listing.id }); } catch { return err(appError('DEPENDENCY_UNAVAILABLE')); }
        if (!lock.ok) return err(appError('DEPENDENCY_UNAVAILABLE'));
        if (lock.value.locked) {
          return err(editErrors.make('BAZAAR_EDIT_AUCTION_HAS_BIDS', {
            params: { bidCount: lock.value.bidCount, lastKnownAt: lock.value.lastKnownAt, ...(lock.value.auctionId ? { auctionId: lock.value.auctionId } : {}) },
          }));
        }
      }
      const nextListing = ctx.tx.repo(listingRepo).put(listing.id, listing.data, { expectedRevision: input.expectedRevision });
      if (!nextListing.ok) return nextListing;
      const shouldRecord = listing.data.status !== 'draft' || listing.data.publicationCid !== undefined || listing.data.publishedAt !== undefined;
      if (shouldRecord) {
        const saved = await recordListingRevision(ctx, nextListing.value, input.source, input.changedFields, options);
        if (!saved.ok) return saved;
      }
      return ok({ listingId: nextListing.value.id, revision: nextListing.value.revision, material, unsentChanges: nextListing.value.data.status === 'published' });
    } });
  const list = defineQuery({ name: 'bazaar.listing_revision.list', module: 'F01.S01.M02', capability: 'bazaar.listing_revision.read',
    input: z.strictObject({ listingId: uuidv7(), cursor: z.string().max(2000).optional(), limit: z.int().min(1).max(50).default(50) }),
    async handler(ctx, input) {
      if (!owner(ctx, input.listingId)) return err(appError('NOT_FOUND'));
      const page = ctx.tx.repo(listingRevisionRepo).query({ where: { listing: input.listingId }, orderBy: 'number', dir: 'desc', limit: input.limit, ...(input.cursor ? { cursor: input.cursor } : {}) });
      if (!page.ok) return page;
      try { for (const row of page.value.items) await verifyStored(row, input.listingId, ctx.actor.kind === 'user' ? ctx.actor.id : ''); }
      catch { return err(appError('VALIDATION_FAILED')); }
      return page;
    } });
  const get = defineQuery({ name: 'bazaar.listing_revision.get', module: 'F01.S01.M02', capability: 'bazaar.listing_revision.read',
    input: z.strictObject({ listingId: uuidv7(), revisionNo: z.int().min(1) }),
    async handler(ctx, input) {
      if (!owner(ctx, input.listingId)) return err(appError('NOT_FOUND'));
      const revision = ctx.tx.repo(listingRevisionRepo).get(listingRevisionId(input.listingId, input.revisionNo));
      if (!revision) return err(appError('NOT_FOUND'));
      try { await verifyStored(revision, input.listingId, ctx.actor.kind === 'user' ? ctx.actor.id : ''); }
      catch { return err(appError('VALIDATION_FAILED')); }
      return ok({ revision });
    } });
  return { record, list, get, all: [record, list, get] as const };
}
