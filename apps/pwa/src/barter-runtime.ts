import { canonicalJson, decodableDid, defineCommand, defineEvent, defineQuery, defineRepo, appError, err, ok, timestamp, z, type ReadScope, type RepoDef, type StoredRecord, type CommandContext } from '../../../packages/kernel/src/index.ts';
import { listingRepo, publicationRepo, inventoryHoldRepo, ownReservationExists, releaseSubjectReservations, unsentPublicFields } from '../../../packages/bazaar/src/index.ts';
import { retainedListingRepo } from '../../../packages/discovery/src/index.ts';
import { signEnvelope, strictCanonicalJson, verifyEnvelope } from '../../../packages/federation/src/index.ts';
import { backupCodec, type UnlockedVault } from '../../../packages/vault/src/index.ts';
import { coordinationRepo, wantRepo, mutinyDefinitions, validateCoordinationRecord, normalizeCoordinationRecord, parseWant, WANT_TYPE, CONSENT_TYPE, admitSignedGraph, type Proposal } from '../../../packages/mutiny/src/index.ts';

export const blockedOwnersRepo = defineRepo({
  type: 'pwa.blocked_owners',
  schema: z.strictObject({
    ownerId: decodableDid(),
    blockedOwners: z.array(decodableDid()).max(2000),
    updatedAt: timestamp(),
  }),
  indexes: {},
});

const blockAddedEvent = defineEvent('identity.block.added', 1, 'P3', z.strictObject({
  blockerDid: decodableDid(),
  blockedDid: decodableDid(),
}));

function records<T, K extends string>(scope: ReadScope, repo: RepoDef<T, K>, maximum: number): StoredRecord<T>[] {
  const output: StoredRecord<T>[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = scope.repo(repo).query({ limit: 500, ...(cursor ? { cursor } : {}) });
    if (!page.ok) throw new Error('Could not read barter records');
    const { items, nextCursor } = page.value;
    // The repository emits a continuation only for a full page. Reject broken
    // pagination instead of collecting partial evidence or looping indefinitely.
    if (items.length > 500 || (nextCursor !== undefined &&
      (typeof nextCursor !== 'string' || nextCursor.length === 0 || items.length !== 500 || seenCursors.has(nextCursor)))) {
      throw new Error('Invalid barter pagination');
    }
    if (output.length + items.length > maximum || (nextCursor !== undefined && output.length + items.length === maximum)) {
      throw new Error('Barter record limit exceeded');
    }
    output.push(...items);
    if (nextCursor !== undefined) seenCursors.add(nextCursor);
    cursor = nextCursor;
  } while (cursor !== undefined);
  return output;
}
/** Bounded local management read, independent of signed matching evidence. */
export function recoveryHolds(scope: ReadScope, principal: string, now: number) {
  const output: StoredRecord<ReturnType<typeof inventoryHoldRepo.schema.parse>>[] = [];
  const expiry = new Date(now).toISOString();
  let cursor: string | undefined;
  const seenCursors = new Set<string>();
  // Keep the existing 10,000-hold ceiling. Bound pagination itself as well as
  // retained output so a failed or incomplete scan cannot imply an empty vault.
  for (let pageNo = 0; pageNo < 20; pageNo++) {
    const page = scope.repo(inventoryHoldRepo).query({ where: { state: 'active', expiry: { gt: expiry } }, limit: 500, ...(cursor ? { cursor } : {}) });
    if (!page.ok) return page;
    const { items, nextCursor } = page.value;
    if (items.length > 500 || (nextCursor !== undefined &&
      (typeof nextCursor !== 'string' || nextCursor.length === 0 || items.length !== 500 || seenCursors.has(nextCursor) || pageNo === 19))) {
      return err(appError('PRECONDITION_FAILED'));
    }
    for (const row of items) {
      if (row.data.ownerId === principal && row.data.state === 'active' && Date.parse(row.data.expiresAt) > now) output.push(row);
    }
    if (nextCursor === undefined) return ok(output);
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }
  return err(appError('PRECONDITION_FAILED'));
}

export function barterInputs(scope: ReadScope) {
  const listings = records(scope, listingRepo, 2000);
  const publications = records(scope, publicationRepo, 4000);
  const retained = records(scope, retainedListingRepo, 2000);
  const wants = records(scope, wantRepo, 500);
  const holds = records(scope, inventoryHoldRepo, 10000);
  const signedById = new Map(publications.map(r => [r.id, r.data]));
  // Retain all distinct signed evidence. A claimed CID is only a comparison hint:
  // the complete canonical envelope (including signature) must agree before a copy
  // can be omitted. The remaining representative still goes through admission.
  // Keep at most one comparison representative per CID; conflicting variants are
  // retained rather than searching an unbounded collision bucket.
  const firstByCid = new Map<string, unknown>();
  const listingStatements: unknown[] = [];
  function append(input: unknown): void {
    const cid = input !== null && typeof input === 'object'
      ? Object.getOwnPropertyDescriptor(input, 'cid')?.value : undefined;
    if (typeof cid === 'string' && /^sha256-[a-f0-9]{64}$/.test(cid)) {
      if (firstByCid.has(cid)) {
        if (strictCanonicalJson(firstByCid.get(cid)) === strictCanonicalJson(input)) return;
      } else {
        firstByCid.set(cid, input);
      }
    }
    listingStatements.push(input);
  }
  for (const r of publications) {
    const e = r.data.envelope;
    if (e.type === 'classrup.bazaar.listing/v1' || e.type === 'classrup.alpha.tombstone/v1') append(e);
  }
  for (const r of retained) {
    // The retained repository schema permits at most two signed evidence records.
    // Combined with the existing row caps this bounds raw comparison work to 8,000
    // inputs; the graph and worker's existing 4,000 emitted-input cap is unchanged.
    if (r.data.envelopes.length > 2) throw new Error('Barter retained evidence limit exceeded');
    for (const e of r.data.envelopes) append(e);
  }
  // Published rows whose public fields differ from their signed projection: their CID no longer names the local terms.
  const unsentListingIds = listings.filter(r => {
    if (r.data.status !== 'published') return false;
    const signed = r.data.publicationCid ? signedById.get(r.data.publicationCid) : undefined;
    return !signed || signed.listingId !== r.id || unsentPublicFields(r.data, signed.envelope['payload']).length > 0;
  }).map(r => r.id);
  return { listings, retained, wants, holds, listingStatements, wantStatements: wants.map(r => r.data.envelope), unsentListingIds };
}
export type BarterInputs = ReturnType<typeof barterInputs>;

export interface MatchingPolicy { readonly enabled: boolean; readonly blockedOwners: readonly string[] }
async function feasibility(ctx: CommandContext, proposal: Proposal, principal: string, policy: MatchingPolicy) {
  if (!policy.enabled) return { revisionHash: proposal.revisionHash, checkedAt: ctx.clock.now(), feasible: false };
  const input = barterInputs(ctx.tx);
  const graph = await admitSignedGraph(input.listingStatements, input.wantStatements, { now: ctx.clock.now(), localPrincipal: principal, optedIn: true, includeUnknownIdentities: true, blockedOwners: policy.blockedOwners });
  const edges = new Set((graph.allEdges ?? graph.edges).map(e => canonicalJson(e)));
  const localLeg = proposal.snapshot.legs.find(leg => leg.giverId === principal);
  const localListing = localLeg && input.listings.find(r => r.id === localLeg.inventoryItemId);
  const ownItemUsable = !!localLeg && !!localListing && localListing.data.ownerId === principal && localListing.data.status === 'published'
    && localListing.data.onHand === 1 && localListing.data.barterOptIn && localListing.data.publicationCid === localLeg.listingCid
    && !input.unsentListingIds.includes(localListing.id)
    && Date.parse(localListing.data.expiresAt ?? '') >= proposal.snapshot.consentDeadline + proposal.snapshot.executionWindowMs
    && ownReservationExists(ctx, proposal.snapshot.subjectId, proposal.revisionHash, localLeg.inventoryItemId, proposal.snapshot.consentDeadline + proposal.snapshot.executionWindowMs)
    && !input.holds.some(r => r.data.listingId === localLeg.inventoryItemId && r.data.state === 'active' && Date.parse(r.data.expiresAt) > ctx.clock.now() && (r.data.subjectId !== proposal.snapshot.subjectId || r.data.revisionHash !== proposal.revisionHash));
  return { revisionHash: proposal.revisionHash, checkedAt: ctx.clock.now(), feasible: ownItemUsable && proposal.snapshot.legs.every(leg => edges.has(canonicalJson(leg))) };
}
export function createBarterRuntime(session: Pick<UnlockedVault, 'principal' | 'identity'>) {
  const principal = session.principal;
  let policy: MatchingPolicy = { enabled: false, blockedOwners: [] };
  const domains = mutinyDefinitions({
    hasLocalReservation(ctx, proposal, actor) {
      const leg = proposal.snapshot.legs.find(l => l.giverId === actor);
      return actor === principal && !!leg && ownReservationExists(ctx, proposal.snapshot.subjectId, proposal.revisionHash, leg.inventoryItemId, proposal.snapshot.consentDeadline + proposal.snapshot.executionWindowMs);
    },
    checkFeasibility: (ctx, proposal) => feasibility(ctx, proposal, principal, policy),
    releaseLocalReservations(ctx, subjectId) {
      const result = releaseSubjectReservations(ctx, subjectId);
      if (!result.ok) throw new Error('Could not release local reservations');
    },
  });
  const consent = defineCommand({ name: 'mutiny.alpha.consent', module: 'F02.S03.M01', capability: 'mutiny.coordination.ingest', idempotent: true,
    input: z.strictObject({ subjectId: z.string().min(1).max(512), revisionHash: z.string().min(1).max(512), expectedRevision: z.int().positive() }),
    async handler(ctx, input) {
      if (ctx.actor.kind !== 'user' || ctx.actor.id !== principal || !policy.enabled) return err(appError('FORBIDDEN'));
      const record = ctx.tx.repo(coordinationRepo).get(input.subjectId);
      if (!record || record.data.ownerId !== principal || record.revision !== input.expectedRevision) return err(appError('CONFLICT_REVISION'));
      const state = await validateCoordinationRecord(record.data.state);
      if (state.status !== 'proposed' || state.proposal.revisionHash !== input.revisionHash || state.proposal.snapshot.consentDeadline <= ctx.clock.now()) return err(appError('CONFLICT_STATE'));
      if (!(await feasibility(ctx, state.proposal, principal, policy)).feasible) return err(appError('PRECONDITION_FAILED'));
      const envelope = await signEnvelope(session.identity, { type: CONSENT_TYPE, createdAt: new Date(ctx.clock.now()).toISOString(), seq: 1, prev: null, payload: { subjectId: input.subjectId, revisionHash: input.revisionHash, revisionNo: state.proposal.snapshot.revisionNo } });
      const saved = await domains.ingest.handler(ctx, { envelope, expectedRevision: input.expectedRevision });
      if (!saved.ok) return saved;
      return ok({ envelope, coordination: saved.value });
    },
  });
  const setBlockList = defineCommand({ name: 'pwa.blocklist.set', module: 'F07.S02.M02', capability: 'mutiny.coordination.ingest', idempotent: true,
    input: z.strictObject({ blockedOwners: z.array(decodableDid()).max(2000) }),
    handler(ctx, input) {
      if (ctx.actor.kind !== 'user' || ctx.actor.id !== principal) return err(appError('FORBIDDEN'));
      const next = [...new Set(input.blockedOwners)];
      const existing = ctx.tx.repo(blockedOwnersRepo).get(principal);
      const previous = new Set(existing?.data.blockedOwners ?? []);
      const added = next.filter(did => !previous.has(did));
      const saved = ctx.tx.repo(blockedOwnersRepo).put(
        principal,
        { ownerId: principal, blockedOwners: next, updatedAt: new Date(ctx.clock.now()).toISOString() },
        { expectedRevision: existing?.revision ?? 0 },
      );
      if (!saved.ok) return saved;
      policy = { ...policy, blockedOwners: next };
      for (const blockedDid of added) {
        ctx.emit(blockAddedEvent, {
          aggregate: { type: 'identity', id: principal },
          revision: saved.value.revision,
          payload: { blockerDid: principal, blockedDid },
        });
      }
      return ok({ blockedOwners: next, added });
    },
  });
  const getBlockList = defineQuery({ name: 'pwa.blocklist.get', module: 'F07.S02.M02', capability: 'mutiny.coordination.read', input: z.strictObject({}),
    handler(ctx) {
      if (ctx.actor.kind !== 'user' || ctx.actor.id !== principal) return err(appError('FORBIDDEN'));
      const row = ctx.tx.repo(blockedOwnersRepo).get(principal);
      return ok({ blockedOwners: row ? [...row.data.blockedOwners] : [] });
    },
  });
  const inputs = defineQuery({ name: 'mutiny.alpha.inputs', module: 'F02.S02.M04', capability: 'mutiny.coordination.read', input: z.strictObject({}), handler(ctx) { return ok(barterInputs(ctx.tx)); } });
  const recovery = defineQuery({ name: 'mutiny.alpha.recovery_holds', module: 'F02.S02.M04', capability: 'mutiny.coordination.read', input: z.strictObject({}),
    handler(ctx) {
      if (ctx.actor.kind !== 'user' || ctx.actor.id !== principal) return err(appError('FORBIDDEN'));
      return recoveryHolds(ctx.tx, principal, ctx.clock.now());
    },
  });
  return {
    definitions: [...domains.all, inputs, recovery, consent, setBlockList, getBlockList],
    isBlocked: (did: string) => policy.blockedOwners.includes(did),
    blockedOwners: (): readonly string[] => [...policy.blockedOwners],
    setMatchingPolicy(next: MatchingPolicy) {
      if (typeof next.enabled !== 'boolean' || next.blockedOwners.length > 2000) throw new Error('Invalid matching policy');
      policy = { enabled: next.enabled, blockedOwners: [...new Set(next.blockedOwners)] };
    },
  };
}

/** Backup validation is mandatory, even for locally encrypted signed archives. */
export const barterCodecs = [
  { ...backupCodec(blockedOwnersRepo), recordId(input: unknown) {
    return blockedOwnersRepo.schema.parse(input).ownerId;
  }, async restoreData(input: unknown, principal: string) {
    const data = blockedOwnersRepo.schema.parse(input);
    if (data.ownerId !== principal) throw new Error('Backup block list belongs to another local principal');
    return { ...data, blockedOwners: [...new Set(data.blockedOwners)] };
  } },
  { ...backupCodec(wantRepo), recordId(input: unknown) {
    return wantRepo.schema.parse(input).envelope.cid;
  }, async restoreData(input: unknown, principal: string) {
    const data = wantRepo.schema.parse(input);
    if (data.ownerId !== principal) throw new Error('Backup want belongs to another local principal');
    return data;
  }, async validate(input: unknown) {
    const data = wantRepo.schema.parse(input);
    const envelope = await verifyEnvelope(data.envelope, { expectedType: WANT_TYPE, now: Math.max(Date.now(), data.receivedAtLocal) });
    parseWant(envelope.payload);
  } },
  { ...backupCodec(coordinationRepo), recordId(input: unknown) {
    return coordinationRepo.schema.parse(input).state.proposal.snapshot.subjectId;
  }, async restoreData(input: unknown, principal: string) {
    const data = coordinationRepo.schema.parse(input);
    if (data.ownerId !== principal) throw new Error('Backup coordination belongs to another local principal');
    return normalizeCoordinationRecord(data);
  }, async validate(input: unknown) {
    const data = coordinationRepo.schema.parse(input);
    const state = await validateCoordinationRecord(data.state);
    if (!state.proposal.snapshot.legs.some(leg => leg.giverId === data.ownerId)) throw new Error('Backup coordination owner is not a participant');
  } },
];
