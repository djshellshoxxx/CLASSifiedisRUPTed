import {
  appError,
  defineCommand,
  defineEvent,
  defineQuery,
  defineRepo,
  err,
  ok,
  timestamp,
  uuidv7,
  z,
  type AppError,
  type Result,
  isDecodableDid,
  decodableDid,
} from '@classrup/kernel';
import { type StatementSigner } from '@classrup/security';
import {
  DEFAULT_CHECKLIST_ITEMS,
  DEFAULT_CHECKLIST_VERSION,
  REPORT_REASONS,
  RETIRE_REASONS,
  SPOT_KINDS,
  assertSpotPublicCell,
  curatorListStatementSchema,
  hasHouseNumberOrAddress,
  hasStreetAddress,
  hoursEntrySchema,
  isValidTimeZone,
  safeSpotErrors,
  safeSpotRetirementStatementSchema,
  safeSpotStatementSchema,
  signCuratorList,
  signSafeSpot,
  signSafeSpotRetirement,
  verifySafeSpot,
  type CuratorListStatement,
  type HoursEntry,
  type SafeSpotStarterEntry,
  type SafeSpotStatement,
  type SpotKind,
} from './statement.ts';
export * from './statement.ts';

const MODULE = 'F08.S03.M01';

export interface SafeSpotOptions {
  localPrincipal(): string;
  signer(): StatementSigner;
  readonly relayId: string;
  readonly relaySigner: StatementSigner;
  isOperator(did: string): boolean;
  supportedCell(cell: string): boolean;
  readonly starterEntries?: readonly SafeSpotStarterEntry[];
}

export const spotDraftRepo = defineRepo({
  type: 'comms.safe_spot_draft',
  schema: z.strictObject({
    name: z.string().max(4096),
    kind: z.enum(SPOT_KINDS),
    l2Cell: z.string().max(256),
    accessNote: z.string().max(4096).optional(),
    hours: z.array(hoursEntrySchema).max(100000),
    venueTz: z.string().max(256),
    validUntil: timestamp().optional(),
    curatorDid: z.string().max(512),
    version: z.int().min(1),
    status: z.enum(['draft', 'signed', 'retired']),
    statement: safeSpotStatementSchema.optional(),
  }),
  indexes: { cell: d => d.l2Cell },
});

export const publishedSpotRepo = defineRepo({
  type: 'comms.safe_spot',
  schema: z.strictObject({
    l2Cell: z.string().max(256),
    curatorDid: z.string().max(512),
    venueKey: z.string().max(512),
    version: z.int().min(1),
    status: z.enum(['active', 'retired']),
    retiredReason: z.enum(RETIRE_REASONS).optional(),
    retirement: safeSpotRetirementStatementSchema.optional(),
    validUntil: timestamp().optional(),
    statement: safeSpotStatementSchema,
  }),
  indexes: { cell: d => d.l2Cell },
});

const curatorListRepo = defineRepo({
  type: 'comms.curator_list',
  schema: curatorListStatementSchema,
  indexes: {},
});

export const reportRepo = defineRepo({
  type: 'comms.safe_spot_report',
  schema: z.strictObject({
    spotId: uuidv7(),
    reporterDid: z.string().max(512),
    reason: z.enum(REPORT_REASONS),
    text: z.string().max(4096).optional(),
    createdAt: timestamp(),
  }),
  indexes: { spotReporter: d => `${d.spotId}/${d.reporterDid}` },
});

export const trustRepo = defineRepo({
  type: 'comms.safe_spot_trust',
  schema: z.strictObject({
    pinnedCurators: z.array(z.string().max(512)).max(100000),
    hiddenStarterEntries: z.array(z.string().max(512)).max(100000),
    acknowledgedListVersion: z.int().min(0),
    lastSeenListVersion: z.int().min(0),
  }),
  indexes: {},
});

const suggestedEvent = defineEvent(
  'comms.safe_spot.suggested',
  1,
  'P2',
  z.strictObject({
    l2Cell: z.string().max(256),
    spotIds: z.array(z.string().max(512)).max(5),
    windowStart: timestamp(),
    windowEnd: timestamp(),
  }),
);

const retiredEvent = defineEvent(
  'comms.safe_spot.retired',
  1,
  'P0',
  z.strictObject({
    spotId: uuidv7(),
    reason: z.enum(RETIRE_REASONS),
    retirement: safeSpotRetirementStatementSchema,
  }),
);

const MAX_SUGGEST_WINDOW_MS = 7 * 86_400_000;
const WEEKDAY_TO_ISO: Readonly<Record<string, number>> = {
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
  Sun: 7,
};

function venueKeyOf(name: string, l2Cell: string): string {
  return `${name.trim().toLowerCase().slice(0, 48)}@${l2Cell}`;
}

function parseMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':');
  return Number(h) * 60 + Number(m);
}

function localDayAndMinute(formatter: Intl.DateTimeFormat, ms: number): { dayOfWeek: number; minute: number } {
  const parts = formatter.formatToParts(new Date(ms));
  let weekday = '';
  let hour = 0;
  let minute = 0;
  for (const part of parts) {
    if (part.type === 'weekday') weekday = part.value;
    else if (part.type === 'hour') hour = Number(part.value) % 24;
    else if (part.type === 'minute') minute = Number(part.value);
  }
  return { dayOfWeek: WEEKDAY_TO_ISO[weekday] ?? 0, minute: hour * 60 + minute };
}

function windowCovered(hours: readonly HoursEntry[], startIso: string, endIso: string, venueTz: string): boolean {
  const startMs = Date.parse(startIso);
  const endMs = Date.parse(endIso);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs || endMs - startMs > MAX_SUGGEST_WINDOW_MS) {
    return false;
  }
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: venueTz,
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
  } catch {
    return false;
  }
  const coverEndFor = (ms: number): number | undefined => {
    const { dayOfWeek, minute } = localDayAndMinute(formatter, ms);
    let best: number | undefined;
    for (const h of hours) {
      if (h.dayOfWeek !== dayOfWeek) continue;
      const openMin = parseMinutes(h.open);
      const rawClose = parseMinutes(h.close);
      // Treat 23:59 close as end-of-day (1440) so contiguous 23:59 -> 00:00 spans midnight cleanly.
      const closeMin = h.close === '23:59' ? 1440 : rawClose;
      if (openMin <= minute && minute < closeMin) {
        if (best === undefined || closeMin > best) best = closeMin;
      }
    }
    return best;
  };
  let cursor = startMs;
  while (cursor < endMs) {
    const coverEnd = coverEndFor(cursor);
    if (coverEnd === undefined) return false;
    const { minute } = localDayAndMinute(formatter, cursor);
    const stepMs = Math.max(60_000, Math.min(endMs - cursor, (coverEnd - minute) * 60_000));
    cursor += stepMs;
  }
  return coverEndFor(endMs - 1) !== undefined;
}

function checkCell(options: SafeSpotOptions, cell: string): Result<string, AppError> {
  const precision = assertSpotPublicCell(cell);
  if (!precision.ok) return precision;
  if (!options.supportedCell(cell)) return err(appError('NOT_FOUND'));
  return ok(cell);
}

export function safeSpotDefinitions(options: SafeSpotOptions) {
  const starterEntries = options.starterEntries ?? [];

  const updateCuratorList = defineCommand({
    name: 'comms.curator_list.update',
    module: MODULE,
    capability: 'comms.curator_list.update',
    idempotent: true,
    input: z.strictObject({
      add: z.array(z.strictObject({ curatorDid: z.string().max(128).refine(isDecodableDid, { params: { code: 'INVALID_DID_KEY' } }), label: z.string().min(1).max(80) })).max(50),
      remove: z.array(decodableDid()).max(50),
      expectedVersion: z.int().min(0),
    }),
    async handler(ctx, input) {
      if (ctx.actor.kind !== 'user' || !options.isOperator(ctx.actor.id)) {
        return err(appError('FORBIDDEN'));
      }
      const repo = ctx.tx.repo(curatorListRepo);
      const current = repo.get(options.relayId);
      const currentVersion = current?.data.payload.version ?? 0;
      if (currentVersion !== input.expectedVersion) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: currentVersion } }));
      }
      const nowIso = ctx.clock.iso();
      const map = new Map((current?.data.payload.curators ?? []).map(c => [c.curatorDid, c]));
      for (const did of input.remove) map.delete(did);
      for (const entry of input.add) {
        map.set(entry.curatorDid, { curatorDid: entry.curatorDid, label: entry.label, addedAt: nowIso });
      }
      const nextVersion = currentVersion + 1;
      const statement = await signCuratorList(options.relaySigner, {
        relayId: options.relayId,
        version: nextVersion,
        curators: [...map.values()],
        issuedAt: nowIso,
      });
      const saved = repo.put(options.relayId, statement, { expectedRevision: current?.revision ?? 0 });
      if (!saved.ok) return saved;
      return ok({ version: nextVersion, statementCid: statement.cid });
    },
  });

  const getCuratorList = defineQuery({
    name: 'comms.curator_list.get',
    module: MODULE,
    capability: 'comms.curator_list.read_public',
    input: z.strictObject({ sinceVersion: z.int().min(0).optional() }),
    handler(ctx) {
      const current = ctx.tx.repo(curatorListRepo).get(options.relayId);
      if (!current) return err(appError('NOT_FOUND'));
      return ok({ statement: current.data, relaySig: current.data.sig });
    },
  });

  const draft = defineCommand({
    name: 'comms.safe_spot.draft',
    module: MODULE,
    capability: 'comms.safe_spot.author',
    idempotent: true,
    input: z.strictObject({
      spotId: uuidv7().optional(),
      name: z.string().max(4096),
      kind: z.enum(SPOT_KINDS),
      l2Cell: z.string().max(256),
      accessNote: z.string().max(160).optional(),
      hours: z.array(hoursEntrySchema).min(1).max(14),
      venueTz: z.string().min(1).max(64),
      validUntil: timestamp().optional(),
    }),
    handler(ctx, input) {
      if (ctx.actor.kind !== 'user') return err(appError('FORBIDDEN'));
      const cellRes = checkCell(options, input.l2Cell);
      if (!cellRes.ok) return cellRes;
      if (input.name.length < 2 || input.name.length > 80 || hasStreetAddress(input.name) || !isValidTimeZone(input.venueTz)) {
        return err(appError('VALIDATION_FAILED'));
      }
      if (input.accessNote && hasHouseNumberOrAddress(input.accessNote)) {
        return err(appError('VALIDATION_FAILED'));
      }
      if (input.validUntil && Date.parse(input.validUntil) <= ctx.clock.now()) {
        return err(appError('EXPIRED'));
      }
      const spotId = input.spotId ?? ctx.ids.next();
      const repo = ctx.tx.repo(spotDraftRepo);
      const existing = repo.get(spotId);
      if (existing) {
        // ERR-4: drafts are private, so another curator's draft looks absent.
        if (existing.data.curatorDid !== ctx.actor.id) return err(appError('NOT_FOUND'));
        if (existing.data.status === 'retired') return err(appError('CONFLICT_STATE'));
      }
      const version = (existing?.data.version ?? 0) + 1;
      const saved = repo.put(
        spotId,
        {
          name: input.name,
          kind: input.kind,
          l2Cell: input.l2Cell,
          ...(input.accessNote !== undefined ? { accessNote: input.accessNote } : {}),
          hours: input.hours,
          venueTz: input.venueTz,
          ...(input.validUntil !== undefined ? { validUntil: input.validUntil } : {}),
          curatorDid: ctx.actor.id,
          version,
          status: 'draft',
        },
        { expectedRevision: existing?.revision ?? 0 },
      );
      if (!saved.ok) return saved;
      return ok({ spotId, status: 'draft' as const, revision: saved.value.revision });
    },
  });

  const sign = defineCommand({
    name: 'comms.safe_spot.sign',
    module: MODULE,
    capability: 'comms.safe_spot.author',
    idempotent: true,
    input: z.strictObject({ spotId: uuidv7(), expectedRevision: z.int().min(1) }),
    async handler(ctx, input) {
      const repo = ctx.tx.repo(spotDraftRepo);
      const existing = repo.get(input.spotId);
      if (!existing) return err(appError('NOT_FOUND'));
      if (existing.revision !== input.expectedRevision) return err(appError('CONFLICT_REVISION', { params: { currentRevision: existing.revision } }));
      if (existing.data.status !== 'draft') return err(appError('CONFLICT_STATE'));
      const cellRes = checkCell(options, existing.data.l2Cell);
      if (!cellRes.ok) return cellRes;
      if (existing.data.validUntil && Date.parse(existing.data.validUntil) <= ctx.clock.now()) {
        return err(appError('EXPIRED'));
      }
      const curatorSigner = options.signer();
      if (curatorSigner.principal !== existing.data.curatorDid) return err(appError('NOT_FOUND'));
      const statement = await signSafeSpot(curatorSigner, {
        spotId: input.spotId,
        l2Cell: existing.data.l2Cell,
        name: existing.data.name,
        kind: existing.data.kind,
        ...(existing.data.accessNote !== undefined ? { accessNote: existing.data.accessNote } : {}),
        hours: existing.data.hours,
        venueTz: existing.data.venueTz,
        curatorDid: existing.data.curatorDid,
        hostRelayId: options.relayId,
        version: existing.data.version,
        ...(existing.data.validUntil !== undefined ? { validUntil: existing.data.validUntil } : {}),
        issuedAt: ctx.clock.iso(),
      });
      const saved = repo.put(
        input.spotId,
        { ...existing.data, status: 'signed', statement },
        { expectedRevision: existing.revision },
      );
      if (!saved.ok) return saved;
      return ok({ spotId: input.spotId, version: existing.data.version, statementCid: statement.cid, status: 'signed' as const, statement });
    },
  });

  const publish = defineCommand({
    name: 'comms.safe_spot.publish',
    module: MODULE,
    capability: 'comms.safe_spot.publish',
    idempotent: true,
    input: z.strictObject({ statement: z.unknown() }),
    async handler(ctx, input) {
      const curatorList = ctx.tx.repo(curatorListRepo).get(options.relayId)?.data;
      if (!curatorList) return err(safeSpotErrors.make('COMMS_SAFE_SPOT_CURATOR_UNTRUSTED'));
      const verified = await verifySafeSpot(input.statement, curatorList);
      if (!verified.ok) return verified;
      const statement: SafeSpotStatement = verified.value;
      if (!options.supportedCell(statement.payload.l2Cell)) return err(appError('NOT_FOUND'));
      if (statement.payload.validUntil && Date.parse(statement.payload.validUntil) <= ctx.clock.now()) {
        return err(appError('EXPIRED'));
      }
      const repo = ctx.tx.repo(publishedSpotRepo);
      const existing = repo.get(statement.payload.spotId);
      if (existing) {
        if (existing.data.curatorDid !== statement.payload.curatorDid) return err(appError('FORBIDDEN'));
        if (existing.data.status === 'retired') return err(appError('CONFLICT_STATE'));
        if (statement.payload.version <= existing.data.version) {
          return ok({ spotId: existing.id, version: existing.data.version, status: existing.data.status });
        }
      }
      const saved = repo.put(
        statement.payload.spotId,
        {
          l2Cell: statement.payload.l2Cell,
          curatorDid: statement.payload.curatorDid,
          venueKey: venueKeyOf(statement.payload.name, statement.payload.l2Cell),
          version: statement.payload.version,
          status: 'active',
          ...(statement.payload.validUntil ? { validUntil: statement.payload.validUntil } : {}),
          statement,
        },
        { expectedRevision: existing?.revision ?? 0 },
      );
      if (!saved.ok) return saved;
      return ok({ spotId: statement.payload.spotId, version: statement.payload.version, status: 'active' as const });
    },
  });

  const retire = defineCommand({
    name: 'comms.safe_spot.retire',
    module: MODULE,
    capability: 'comms.safe_spot.retire',
    idempotent: true,
    input: z.strictObject({
      spotId: uuidv7(),
      reason: z.enum(RETIRE_REASONS),
      expectedRevision: z.int().min(1),
    }),
    async handler(ctx, input) {
      if (ctx.actor.kind !== 'user') return err(appError('FORBIDDEN'));
      const repo = ctx.tx.repo(publishedSpotRepo);
      const existing = repo.get(input.spotId);
      if (!existing) return err(appError('NOT_FOUND'));
      if (existing.revision !== input.expectedRevision) return err(appError('CONFLICT_REVISION', { params: { currentRevision: existing.revision } }));
      if (existing.data.status === 'retired') return err(appError('CONFLICT_STATE'));
      if (ctx.actor.id !== existing.data.curatorDid && !options.isOperator(ctx.actor.id)) {
        return err(appError('FORBIDDEN'));
      }
      const retirementSigner = options.isOperator(ctx.actor.id) ? options.relaySigner : options.signer();
      const retirement = await signSafeSpotRetirement(retirementSigner, {
        spotId: input.spotId,
        hostRelayId: options.relayId,
        reason: input.reason,
        issuedAt: ctx.clock.iso(),
      });
      const saved = repo.put(
        input.spotId,
        { ...existing.data, status: 'retired', retiredReason: input.reason, retirement },
        { expectedRevision: existing.revision },
      );
      if (!saved.ok) return saved;
      ctx.emit(retiredEvent, {
        aggregate: { type: 'safe_spot', id: input.spotId },
        revision: saved.value.revision,
        payload: { spotId: input.spotId, reason: input.reason, retirement },
      });
      return ok({ spotId: input.spotId, revision: saved.value.revision, status: 'retired' as const, retirement });
    },
  });

  const report = defineCommand({
    name: 'comms.safe_spot.report',
    module: MODULE,
    capability: 'comms.safe_spot.report',
    idempotent: true,
    input: z.strictObject({
      spotId: uuidv7(),
      reason: z.enum(REPORT_REASONS),
      text: z.string().max(4096).optional(),
    }),
    handler(ctx, input) {
      if (ctx.actor.kind !== 'user') return err(appError('FORBIDDEN'));
      if (input.text !== undefined && input.text.length > 280) {
        return err(appError('VALIDATION_FAILED'));
      }
      const existing = ctx.tx.repo(publishedSpotRepo).get(input.spotId);
      if (!existing) return err(appError('NOT_FOUND'));
      const reports = ctx.tx.repo(reportRepo);
      const dup = reports.query({ where: { spotReporter: `${input.spotId}/${ctx.actor.id}` }, limit: 1 });
      if (!dup.ok) return dup;
      if (dup.value.items.length > 0) return err(appError('RATE_LIMITED'));
      const reportId = ctx.ids.next();
      const saved = reports.put(
        reportId,
        {
          spotId: input.spotId,
          reporterDid: ctx.actor.id,
          reason: input.reason,
          ...(input.text !== undefined ? { text: input.text } : {}),
          createdAt: ctx.clock.iso(),
        },
        { expectedRevision: 0 },
      );
      if (!saved.ok) return saved;
      return ok({ reportId, status: 'received' as const });
    },
  });

  const setTrust = defineCommand({
    name: 'comms.safe_spot.set_trust',
    module: MODULE,
    capability: 'comms.safe_spot.manage_trust',
    idempotent: true,
    input: z.strictObject({
      relayId: z.string().min(1).max(253),
      action: z.enum([
        'pin_curator',
        'unpin_curator',
        'acknowledge_list_change',
        'hide_starter_entry',
        'restore_starter_entry',
      ]),
      curatorDid: decodableDid().optional(),
      entryId: z.string().min(1).max(128).optional(),
    }),
    handler(ctx, input) {
      if (ctx.actor.kind !== 'user') return err(appError('FORBIDDEN'));
      const repo = ctx.tx.repo(trustRepo);
      const key = `${ctx.actor.id}/${input.relayId}`;
      const existing = repo.get(key);
      const listVersion = ctx.tx.repo(curatorListRepo).get(input.relayId)?.data.payload.version ?? 0;
      const pinned = new Set(existing?.data.pinnedCurators ?? []);
      const hidden = new Set(existing?.data.hiddenStarterEntries ?? []);
      let acknowledged = existing?.data.acknowledgedListVersion ?? listVersion;

      if (input.action === 'pin_curator') {
        if (!input.curatorDid || !isDecodableDid(input.curatorDid)) return err(appError('VALIDATION_FAILED'));
        pinned.add(input.curatorDid);
        acknowledged = listVersion;
      } else if (input.action === 'unpin_curator') {
        if (!input.curatorDid) return err(appError('VALIDATION_FAILED'));
        pinned.delete(input.curatorDid);
      } else if (input.action === 'hide_starter_entry') {
        if (!input.entryId) return err(appError('VALIDATION_FAILED'));
        hidden.add(input.entryId);
      } else if (input.action === 'restore_starter_entry') {
        if (!input.entryId) return err(appError('VALIDATION_FAILED'));
        hidden.delete(input.entryId);
      } else if (input.action === 'acknowledge_list_change') {
        acknowledged = listVersion;
      }

      const saved = repo.put(
        key,
        {
          pinnedCurators: [...pinned],
          hiddenStarterEntries: [...hidden],
          acknowledgedListVersion: acknowledged,
          lastSeenListVersion: listVersion,
        },
        { expectedRevision: existing?.revision ?? 0 },
      );
      if (!saved.ok) return saved;
      return ok({ pinnedCurators: [...pinned], hiddenStarterEntries: [...hidden] });
    },
  });

  const listForCell = defineQuery({
    name: 'comms.safe_spot.list_for_cell',
    module: MODULE,
    capability: 'comms.safe_spot.read_public',
    input: z.strictObject({
      l2Cell: z.string().max(256),
      sinceVersion: z.int().min(0).optional(),
      limit: z.int().min(1).max(100).default(100),
    }),
    handler(ctx, input) {
      const cellRes = checkCell(options, input.l2Cell);
      if (!cellRes.ok) return cellRes;
      const page = ctx.tx.repo(publishedSpotRepo).query({ where: { cell: input.l2Cell }, limit: input.limit });
      if (!page.ok) return page;
      const nowMs = ctx.clock.now();
      const items = [];
      const tombstones = [];
      for (const row of page.value.items) {
        const expired = row.data.validUntil !== undefined && Date.parse(row.data.validUntil) <= nowMs;
        if (row.data.status === 'retired' || expired) {
          tombstones.push({ spotId: row.id, reason: expired ? 'expired' : row.data.retiredReason });
        } else {
          items.push(row.data.statement);
        }
      }
      const list = ctx.tx.repo(curatorListRepo).get(options.relayId)?.data;
      return ok({ items, tombstones, curatorListCid: list?.cid ?? null });
    },
  });

  const suggest = defineCommand({
    name: 'comms.safe_spot.suggest',
    module: MODULE,
    capability: 'comms.safe_spot.suggest',
    idempotent: true,
    input: z.strictObject({
      l2Cell: z.string().max(256),
      windowStart: timestamp(),
      windowEnd: timestamp(),
      kinds: z.array(z.enum(SPOT_KINDS)).max(SPOT_KINDS.length).optional(),
    }),
    handler(ctx, input) {
      if (ctx.actor.kind !== 'user') return err(appError('FORBIDDEN'));
      const cellRes = checkCell(options, input.l2Cell);
      if (!cellRes.ok) return cellRes;
      const windowStartMs = Date.parse(input.windowStart);
      const windowEndMs = Date.parse(input.windowEnd);
      if (
        !Number.isFinite(windowStartMs) ||
        !Number.isFinite(windowEndMs) ||
        windowEndMs <= windowStartMs ||
        windowEndMs - windowStartMs > MAX_SUGGEST_WINDOW_MS
      ) {
        return err(appError('VALIDATION_FAILED'));
      }
      const nowMs = ctx.clock.now();
      const trust = ctx.tx.repo(trustRepo).get(`${ctx.actor.id}/${options.relayId}`)?.data;
      const pinned = new Set(trust?.pinnedCurators ?? []);
      const hidden = new Set(trust?.hiddenStarterEntries ?? []);
      const list: CuratorListStatement | undefined = ctx.tx.repo(curatorListRepo).get(options.relayId)?.data;
      const curatorLabels = new Map((list?.payload.curators ?? []).map(c => [c.curatorDid, c.label]));
      const warnings: string[] = [];
      if (list && trust && list.payload.version > trust.acknowledgedListVersion) {
        warnings.push(`Curator list on ${options.relayId} changed to version ${list.payload.version}`);
      }

      const page = ctx.tx.repo(publishedSpotRepo).query({ where: { cell: input.l2Cell }, limit: 100 });
      if (!page.ok) return page;

      type Candidate = {
        id: string;
        name: string;
        kind: SpotKind;
        l2Cell: string;
        accessNote?: string;
        hours: readonly HoursEntry[];
        withinHours: boolean;
        rank: number;
        trustSource:
          | { kind: 'pinned_curator'; relayId: string; curatorDid: string; curatorLabel?: string }
          | { kind: 'app_starter_list' }
          | { kind: 'relay_delegated'; relayId: string; curatorDid: string; curatorLabel?: string };
      };
      const candidates: Candidate[] = [];
      for (const row of page.value.items) {
        if (row.data.status !== 'active') continue;
        if (row.data.validUntil && Date.parse(row.data.validUntil) <= nowMs) continue;
        const p = row.data.statement.payload;
        if (input.kinds && !input.kinds.includes(p.kind)) continue;
        const isPinned = pinned.has(p.curatorDid);
        const label = curatorLabels.get(p.curatorDid);
        candidates.push({
          id: p.spotId,
          name: p.name,
          kind: p.kind,
          l2Cell: p.l2Cell,
          ...(p.accessNote !== undefined ? { accessNote: p.accessNote } : {}),
          hours: p.hours,
          withinHours: windowCovered(p.hours, input.windowStart, input.windowEnd, p.venueTz),
          rank: isPinned ? 0 : 2,
          trustSource: isPinned
            ? { kind: 'pinned_curator', relayId: options.relayId, curatorDid: p.curatorDid, ...(label ? { curatorLabel: label } : {}) }
            : { kind: 'relay_delegated', relayId: options.relayId, curatorDid: p.curatorDid, ...(label ? { curatorLabel: label } : {}) },
        });
      }

      for (const entry of starterEntries) {
        if (entry.l2Cell !== input.l2Cell || hidden.has(entry.id)) continue;
        if (input.kinds && !input.kinds.includes(entry.kind)) continue;
        candidates.push({
          id: entry.id,
          name: entry.name,
          kind: entry.kind,
          l2Cell: entry.l2Cell,
          ...(entry.accessNote !== undefined ? { accessNote: entry.accessNote } : {}),
          hours: entry.hours,
          withinHours: windowCovered(entry.hours, input.windowStart, input.windowEnd, entry.venueTz),
          rank: 1,
          trustSource: { kind: 'app_starter_list' },
        });
      }

      candidates.sort((a, b) => {
        if (a.withinHours !== b.withinHours) return a.withinHours ? -1 : 1;
        return a.rank - b.rank;
      });
      const items = candidates.slice(0, 5).map(({ rank: _rank, ...rest }) => rest);
      const cacheAgeMs = list ? Math.max(0, nowMs - Date.parse(list.payload.issuedAt)) : 0;

      ctx.emit(suggestedEvent, {
        aggregate: { type: 'safe_spot_suggest', id: input.l2Cell },
        revision: 1,
        payload: {
          l2Cell: input.l2Cell,
          spotIds: items.map(i => i.id),
          windowStart: input.windowStart,
          windowEnd: input.windowEnd,
        },
      });

      return ok({
        items,
        cacheAgeMs,
        checklistVersion: DEFAULT_CHECKLIST_VERSION,
        curatorListWarnings: warnings,
      });
    },
  });

  const checklist = defineQuery({
    name: 'comms.safe_spot.checklist',
    module: MODULE,
    capability: 'comms.safe_spot.suggest',
    input: z.strictObject({ locale: z.string().min(2).max(16).default('en') }),
    handler() {
      return ok({ version: DEFAULT_CHECKLIST_VERSION, items: DEFAULT_CHECKLIST_ITEMS });
    },
  });

  return {
    draft,
    sign,
    publish,
    retire,
    report,
    updateCuratorList,
    suggest,
    setTrust,
    listForCell,
    getCuratorList,
    checklist,
    all: [
      draft,
      sign,
      publish,
      retire,
      report,
      updateCuratorList,
      suggest,
      setTrust,
      listForCell,
      getCuratorList,
      checklist,
    ] as const,
  };
}
