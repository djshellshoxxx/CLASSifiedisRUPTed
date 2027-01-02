// F11.S03.M02 Federation Blocklists (PS-089): all 9 commands/queries + expiry & personal-block helpers.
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
  type Result,
  type WriteScope,
} from '@classrup/kernel';
import {
  federationSignatureErrors,
  verifyProtocolEnvelope,
  type ProtocolEnvelope,
} from '../../protocol/signatures/index.ts';
import {
  FEDERATION_BLOCKLIST_ERRORS,
  blocklistErr,
  blocklistError,
  type FederationBlocklistErrorCode,
} from './errors.ts';
import {
  BLOCKLISTS_MODULE,
  BLOCK_ACTIONS,
  BLOCK_BYPASS_STATEMENT_TYPES,
  BLOCK_CHANGES,
  BLOCK_REASONS,
  BLOCK_RULE_TYPES,
  BLOCK_SOURCES,
  BLOCK_STATUSES,
  IMPORTED_RULE_DEFAULT_TTL_MS,
  MAX_BLOCKLIST_IMPORTS_PER_DAY,
  MAX_BLOCKLIST_IMPORT_ENTRIES,
  MAX_BLOCKLIST_TITLE_CODE_POINTS,
  MAX_BLOCK_NOTE_CODE_POINTS,
  MAX_BLOCK_REVIEW_BATCH,
  MAX_BLOCK_RULES_PER_TENANT,
  PENDING_REVIEW_TTL_MS,
  blockImportLedgerSchema,
  blockImportRepo,
  blockRuleChangedEvent,
  blockRuleMachine,
  blockRuleRecordSchema,
  blockRuleRepo,
  collectAllBlockRules,
  evaluateBlockRules,
  isValidBlockNote,
  isValidBlockRuleValue,
  type BlockAction,
  type BlockChange,
  type BlockImportLedger,
  type BlockReason,
  type BlockRuleRecord,
  type BlockRuleType,
  type BlockSource,
  type BlockStatus,
  type EvaluateBlockInput,
  type EvaluateBlockOutput,
} from './model.ts';

export {
  FEDERATION_BLOCKLIST_ERRORS,
  blocklistErr,
  blocklistError,
  type FederationBlocklistErrorCode,
  BLOCKLISTS_MODULE,
  BLOCK_ACTIONS,
  BLOCK_BYPASS_STATEMENT_TYPES,
  BLOCK_CHANGES,
  BLOCK_REASONS,
  BLOCK_RULE_TYPES,
  BLOCK_SOURCES,
  BLOCK_STATUSES,
  IMPORTED_RULE_DEFAULT_TTL_MS,
  MAX_BLOCKLIST_IMPORTS_PER_DAY,
  MAX_BLOCKLIST_IMPORT_ENTRIES,
  MAX_BLOCKLIST_TITLE_CODE_POINTS,
  MAX_BLOCK_NOTE_CODE_POINTS,
  MAX_BLOCK_REVIEW_BATCH,
  MAX_BLOCK_RULES_PER_TENANT,
  PENDING_REVIEW_TTL_MS,
  blockImportLedgerSchema,
  blockImportRepo,
  blockRuleChangedEvent,
  blockRuleMachine,
  blockRuleRecordSchema,
  blockRuleRepo,
  evaluateBlockRules,
  isValidBlockNote,
  isValidBlockRuleValue,
  type BlockAction,
  type BlockChange,
  type BlockImportLedger,
  type BlockReason,
  type BlockRuleRecord,
  type BlockRuleType,
  type BlockSource,
  type BlockStatus,
  type EvaluateBlockInput,
  type EvaluateBlockOutput,
};

const DAY_MS = 86_400_000;

export interface BlocklistsOptions {
  /** Local relay identifier (so V03 can refuse blocking self). */
  readonly localRelayId?: string;
  /** Optional publisher callback used by `federation.block_rule.publish_list` to sign `classrup.federation.blocklist/v1`. */
  readonly publishBlocklist?: (input: {
    readonly title: string;
    readonly entries: readonly {
      readonly ruleType: BlockRuleType;
      readonly value: string;
      readonly action: BlockAction;
      readonly reason: BlockReason;
      readonly note?: string;
    }[];
  }) => Promise<Result<{ readonly cid: string; readonly envelope?: ProtocolEnvelope }, AppError>>;
}

const blocklistEntrySchema = z.strictObject({
  ruleType: z.enum(BLOCK_RULE_TYPES),
  value: z.string().min(1).max(200),
  action: z.enum(BLOCK_ACTIONS).default('hide'),
  reason: z.enum(BLOCK_REASONS).default('other'),
  note: z.string().max(1120).optional(),
});

/** Sweeps active rules past `expiresAt` to `expired`, and unreviewed `pending_review` rules past 30 days to `removed`. */
export function expireBlockRules(
  tx: WriteScope,
  nowMs: number,
  emitChanged?: (payload: {
    ruleId: string;
    ruleType: BlockRuleType;
    value: string;
    action: BlockAction;
    change: BlockChange;
  }) => void,
): Result<{ readonly expired: number; readonly pendingRemoved: number }, AppError> {
  const repo = tx.repo(blockRuleRepo);
  let expired = 0;
  let pendingRemoved = 0;
  const now = toIso(nowMs);

  for (const row of collectAllBlockRules(repo)) {
    const r = row.data;
    if (r.status === 'active' && r.expiresAt !== undefined && Date.parse(r.expiresAt) <= nowMs) {
      const saved = repo.put(row.id, { ...r, status: 'expired', updatedAt: now }, { expectedRevision: row.revision });
      if (!saved.ok) return saved;
      emitChanged?.({ ruleId: row.id, ruleType: r.ruleType, value: r.value, action: r.action, change: 'expired' });
      expired += 1;
    } else if (r.status === 'pending_review' && Date.parse(r.createdAt) + PENDING_REVIEW_TTL_MS <= nowMs) {
      const saved = repo.put(row.id, { ...r, status: 'removed', updatedAt: now }, { expectedRevision: row.revision });
      if (!saved.ok) return saved;
      emitChanged?.({ ruleId: row.id, ruleType: r.ruleType, value: r.value, action: r.action, change: 'removed' });
      pendingRemoved += 1;
    }
  }
  return ok({ expired, pendingRemoved });
}

/** Mirrors `identity.block.added` into a reversible `personal_block` hide rule for federated content. */
export function applyPersonalBlockAdded(
  tx: WriteScope,
  tenantId: string,
  createdBy: string,
  authorDid: string,
  idGen: () => string,
  nowMs: number,
  emitChanged?: (payload: {
    ruleId: string;
    ruleType: BlockRuleType;
    value: string;
    action: BlockAction;
    change: BlockChange;
  }) => void,
): Result<string | undefined, AppError> {
  if (!isValidBlockRuleValue('author', authorDid)) return ok(undefined);
  const repo = tx.repo(blockRuleRepo);
  const existing = collectAllBlockRules(repo).find(
    (r) => r.data.ruleType === 'author' && r.data.value === authorDid && r.data.status !== 'removed',
  );
  if (existing) return ok(existing.id);

  const now = toIso(nowMs);
  const ruleId = idGen();
  const record: BlockRuleRecord = {
    id: ruleId,
    tenantId,
    ruleType: 'author',
    value: authorDid,
    action: 'hide',
    reason: 'other',
    source: 'personal_block',
    status: 'active',
    createdBy,
    createdAt: now,
    updatedAt: now,
  };
  const saved = repo.put(ruleId, record, { expectedRevision: 0 });
  if (!saved.ok) return saved;
  emitChanged?.({ ruleId, ruleType: 'author', value: authorDid, action: 'hide', change: 'added' });
  return ok(ruleId);
}

/** Mirrors `identity.block.removed`: removes the matching `personal_block` hide rule. */
export function applyPersonalBlockRemoved(
  tx: WriteScope,
  authorDid: string,
  nowMs: number,
  emitChanged?: (payload: {
    ruleId: string;
    ruleType: BlockRuleType;
    value: string;
    action: BlockAction;
    change: BlockChange;
  }) => void,
): Result<boolean, AppError> {
  const repo = tx.repo(blockRuleRepo);
  const existing = collectAllBlockRules(repo).find(
    (r) => r.data.ruleType === 'author' && r.data.value === authorDid && r.data.source === 'personal_block' && r.data.status !== 'removed',
  );
  if (!existing) return ok(false);
  const saved = repo.put(
    existing.id,
    { ...existing.data, status: 'removed', updatedAt: toIso(nowMs) },
    { expectedRevision: existing.revision },
  );
  if (!saved.ok) return saved;
  emitChanged?.({
    ruleId: existing.id,
    ruleType: 'author',
    value: authorDid,
    action: existing.data.action,
    change: 'removed',
  });
  return ok(true);
}

/** Builds all 9 F11.S03.M02 commands and queries for registration on the kernel Bus. */
export function blocklistsDefinitions(options: BlocklistsOptions = {}) {
  const emitRuleChanged = (
    ctx: CommandContext,
    rule: BlockRuleRecord,
    revision: number,
    change: BlockChange,
  ): void => {
    ctx.emit(blockRuleChangedEvent, {
      aggregate: { type: 'block_rule', id: rule.id },
      revision,
      payload: {
        ruleId: rule.id,
        ruleType: rule.ruleType,
        value: rule.value,
        action: rule.action,
        change,
      },
    });
  };

  const add = defineCommand({
    name: 'federation.block_rule.add',
    module: BLOCKLISTS_MODULE,
    capability: 'federation.block_rule.add',
    idempotent: true,
    input: z.strictObject({
      ruleType: z.enum(BLOCK_RULE_TYPES),
      value: z.string().min(1).max(200),
      action: z.enum(BLOCK_ACTIONS),
      reason: z.enum(BLOCK_REASONS),
      note: z.string().max(1120).optional(),
      expiresAt: z.string().optional(),
    }),
    handler(ctx: CommandContext, input) {
      if (!isValidBlockRuleValue(input.ruleType, input.value)) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'value', code: 'invalid_format' }] }));
      }
      if (!isValidBlockNote(input.note)) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'note', code: 'invalid_note' }] }));
      }
      if (input.ruleType === 'peer' && options.localRelayId !== undefined && input.value === options.localRelayId) {
        return blocklistErr('FEDERATION_BLOCK_SELF');
      }
      const nowMs = ctx.clock.now();
      if (input.expiresAt !== undefined) {
        const expMs = Date.parse(input.expiresAt);
        if (Number.isNaN(expMs) || expMs <= nowMs) {
          return err(appError('VALIDATION_FAILED', { fields: [{ path: 'expiresAt', code: 'must_be_future' }] }));
        }
      }

      const repo = ctx.tx.repo(blockRuleRepo);
      const all = collectAllBlockRules(repo);
      const nonRemoved = all.filter((r) => r.data.status !== 'removed');
      if (nonRemoved.some((r) => r.data.ruleType === input.ruleType && r.data.value === input.value)) {
        return blocklistErr('FEDERATION_BLOCK_DUPLICATE');
      }
      if (nonRemoved.length >= MAX_BLOCK_RULES_PER_TENANT) {
        return blocklistErr('FEDERATION_BLOCK_LIMIT', { limit: MAX_BLOCK_RULES_PER_TENANT });
      }

      const nextStatus = blockRuleMachine.next('created', 'activate_local');
      if (!nextStatus.ok) return nextStatus;

      const now = toIso(nowMs);
      const ruleId = ctx.ids.next();
      const record: BlockRuleRecord = {
        id: ruleId,
        tenantId: ctx.tenantId,
        ruleType: input.ruleType,
        value: input.value,
        action: input.action,
        reason: input.reason,
        ...(input.note !== undefined ? { note: input.note } : {}),
        source: 'local',
        status: nextStatus.value,
        ...(input.expiresAt !== undefined ? { expiresAt: toIso(Date.parse(input.expiresAt)) } : {}),
        createdBy: ctx.actor.kind === 'anonymous' ? 'anonymous' : ctx.actor.id,
        createdAt: now,
        updatedAt: now,
      };
      const saved = repo.put(ruleId, record, { expectedRevision: 0 });
      if (!saved.ok) return saved;
      emitRuleChanged(ctx, record, saved.value.revision, 'added');
      return ok({ ruleId, revision: saved.value.revision, status: 'active' as const });
    },
  });

  const importList = defineCommand({
    name: 'federation.block_rule.import_list',
    module: BLOCKLISTS_MODULE,
    capability: 'federation.block_rule.import',
    idempotent: true,
    input: z.strictObject({
      list: z.unknown(),
    }),
    handler(ctx: CommandContext, input) {
      if (input.list === null || typeof input.list !== 'object' || Array.isArray(input.list)) {
        return err(federationSignatureErrors.make('FED_SIGNATURE_INVALID'));
      }
      const verified = verifyProtocolEnvelope(JSON.stringify(input.list));
      if (!verified.ok) return verified;
      const env = input.list as ProtocolEnvelope;
      if (env.type !== 'classrup.federation.blocklist/v1') {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'list.type', code: 'wrong_type' }] }));
      }

      // Idempotent by listCid: re-importing the same signed blocklist returns the first result.
      const importRepo = ctx.tx.repo(blockImportRepo);
      const priorImport = importRepo.get(env.cid);
      if (priorImport) {
        return ok({
          listCid: priorImport.data.listCid,
          publisher: priorImport.data.publisher,
          imported: priorImport.data.imported,
          duplicates: priorImport.data.duplicates,
          status: 'pending_review' as const,
        });
      }

      const nowMs = ctx.clock.now();
      const importsPage = importRepo.query({ limit: 500 });
      if (!importsPage.ok) return importsPage;
      const recentImports = importsPage.value.items.filter((i) => nowMs - Date.parse(i.data.importedAt) < DAY_MS);
      if (recentImports.length >= MAX_BLOCKLIST_IMPORTS_PER_DAY) {
        return err(appError('RATE_LIMITED', { retryAfterMs: DAY_MS }));
      }

      const payload = (env.payload ?? {}) as Record<string, unknown>;
      const rawEntries = payload['entries'];
      if (!Array.isArray(rawEntries)) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'list.payload.entries', code: 'must_be_array' }] }));
      }
      if (rawEntries.length > MAX_BLOCKLIST_IMPORT_ENTRIES) {
        return blocklistErr('FEDERATION_BLOCKLIST_TOO_LARGE', { maxEntries: MAX_BLOCKLIST_IMPORT_ENTRIES });
      }

      const parsedEntries: z.output<typeof blocklistEntrySchema>[] = [];
      for (let i = 0; i < rawEntries.length; i += 1) {
        const parsed = blocklistEntrySchema.safeParse(rawEntries[i]);
        if (!parsed.success || !isValidBlockRuleValue(parsed.data.ruleType, parsed.data.value) || !isValidBlockNote(parsed.data.note)) {
          return err(appError('VALIDATION_FAILED', { fields: [{ path: `list.payload.entries[${i}]`, code: 'invalid_entry' }] }));
        }
        if (parsed.data.ruleType === 'peer' && options.localRelayId !== undefined && parsed.data.value === options.localRelayId) {
          return blocklistErr('FEDERATION_BLOCK_SELF');
        }
        parsedEntries.push(parsed.data);
      }

      const repo = ctx.tx.repo(blockRuleRepo);
      const all = collectAllBlockRules(repo);
      const nonRemoved = all.filter((r) => r.data.status !== 'removed');
      const existingKeys = new Set(nonRemoved.map((r) => `${r.data.ruleType}:${r.data.value}`));

      const toInsert: z.output<typeof blocklistEntrySchema>[] = [];
      let duplicates = 0;
      for (const entry of parsedEntries) {
        const key = `${entry.ruleType}:${entry.value}`;
        if (existingKeys.has(key)) {
          duplicates += 1;
          continue;
        }
        existingKeys.add(key);
        toInsert.push(entry);
      }
      if (nonRemoved.length + toInsert.length > MAX_BLOCK_RULES_PER_TENANT) {
        return blocklistErr('FEDERATION_BLOCK_LIMIT', { limit: MAX_BLOCK_RULES_PER_TENANT });
      }

      const nextStatus = blockRuleMachine.next('created', 'stage_import');
      if (!nextStatus.ok) return nextStatus;

      const now = toIso(nowMs);
      const defaultExpiry = toIso(nowMs + IMPORTED_RULE_DEFAULT_TTL_MS);
      const actorId = ctx.actor.kind === 'anonymous' ? 'anonymous' : ctx.actor.id;
      for (const entry of toInsert) {
        const ruleId = ctx.ids.next();
        const record: BlockRuleRecord = {
          id: ruleId,
          tenantId: ctx.tenantId,
          ruleType: entry.ruleType,
          value: entry.value,
          action: entry.action,
          reason: entry.reason,
          ...(entry.note !== undefined ? { note: entry.note } : {}),
          source: 'imported',
          listCid: env.cid,
          publisher: env.author,
          status: nextStatus.value,
          expiresAt: defaultExpiry,
          createdBy: actorId,
          createdAt: now,
          updatedAt: now,
        };
        const saved = repo.put(ruleId, record, { expectedRevision: 0 });
        if (!saved.ok) return saved;
      }

      const ledgerSaved = importRepo.put(
        env.cid,
        { listCid: env.cid, publisher: env.author, imported: toInsert.length, duplicates, importedAt: now },
        { expectedRevision: 0 },
      );
      if (!ledgerSaved.ok) return ledgerSaved;

      return ok({
        listCid: env.cid,
        publisher: env.author,
        imported: toInsert.length,
        duplicates,
        status: 'pending_review' as const,
      });
    },
  });

  const review = defineCommand({
    name: 'federation.block_rule.review',
    module: BLOCKLISTS_MODULE,
    capability: 'federation.block_rule.review',
    idempotent: true,
    input: z.strictObject({
      decisions: z
        .array(
          z.strictObject({
            ruleId: z.string().min(1).max(128),
            decision: z.enum(['approve', 'reject']),
          }),
        )
        .min(1)
        .max(MAX_BLOCK_REVIEW_BATCH),
      expectedRevisions: z.record(z.string(), z.int().min(1)),
    }),
    handler(ctx: CommandContext, input) {
      const repo = ctx.tx.repo(blockRuleRepo);
      const seenIds = new Set<string>();
      const planned: {
        row: NonNullable<ReturnType<typeof repo.get>>;
        decision: 'approve' | 'reject';
        expectedRevision: number;
      }[] = [];

      for (const item of input.decisions) {
        if (seenIds.has(item.ruleId)) {
          return err(appError('VALIDATION_FAILED', { fields: [{ path: 'decisions', code: 'duplicate_rule_id' }] }));
        }
        seenIds.add(item.ruleId);
        const row = repo.get(item.ruleId);
        if (!row) return err(appError('NOT_FOUND'));
        const expectedRevision = input.expectedRevisions[item.ruleId];
        if (expectedRevision === undefined) {
          return err(appError('VALIDATION_FAILED', { fields: [{ path: `expectedRevisions.${item.ruleId}`, code: 'required' }] }));
        }
        if (row.revision !== expectedRevision) {
          return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
        }
        if (row.data.status !== 'pending_review') {
          return err(appError('CONFLICT_STATE', { params: { status: row.data.status } }));
        }
        planned.push({ row, decision: item.decision, expectedRevision });
      }

      const now = toIso(ctx.clock.now());
      let approved = 0;
      let rejected = 0;
      for (const { row, decision, expectedRevision } of planned) {
        const nextStatus = blockRuleMachine.next(row.data.status, decision);
        if (!nextStatus.ok) return nextStatus;
        const updated: BlockRuleRecord = { ...row.data, status: nextStatus.value, updatedAt: now };
        const saved = repo.put(row.id, updated, { expectedRevision });
        if (!saved.ok) return saved;
        emitRuleChanged(ctx, updated, saved.value.revision, decision === 'approve' ? 'activated' : 'removed');
        if (decision === 'approve') approved += 1;
        else rejected += 1;
      }
      return ok({ approved, rejected });
    },
  });

  const disable = defineCommand({
    name: 'federation.block_rule.disable',
    module: BLOCKLISTS_MODULE,
    capability: 'federation.block_rule.update',
    idempotent: true,
    input: z.strictObject({
      ruleId: z.string().min(1).max(128),
      expectedRevision: z.int().min(1),
    }),
    handler(ctx: CommandContext, input) {
      const repo = ctx.tx.repo(blockRuleRepo);
      const row = repo.get(input.ruleId);
      if (!row) return err(appError('NOT_FOUND'));
      if (row.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      }
      const nextStatus = blockRuleMachine.next(row.data.status, 'disable');
      if (!nextStatus.ok) return nextStatus;
      const updated: BlockRuleRecord = { ...row.data, status: nextStatus.value, updatedAt: toIso(ctx.clock.now()) };
      const saved = repo.put(row.id, updated, { expectedRevision: input.expectedRevision });
      if (!saved.ok) return saved;
      emitRuleChanged(ctx, updated, saved.value.revision, 'disabled');
      return ok({ ruleId: row.id, revision: saved.value.revision, status: 'disabled' as const });
    },
  });

  const enable = defineCommand({
    name: 'federation.block_rule.enable',
    module: BLOCKLISTS_MODULE,
    capability: 'federation.block_rule.update',
    idempotent: true,
    input: z.strictObject({
      ruleId: z.string().min(1).max(128),
      expectedRevision: z.int().min(1),
    }),
    handler(ctx: CommandContext, input) {
      const repo = ctx.tx.repo(blockRuleRepo);
      const row = repo.get(input.ruleId);
      if (!row) return err(appError('NOT_FOUND'));
      if (row.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      }
      const nextStatus = blockRuleMachine.next(row.data.status, 'enable');
      if (!nextStatus.ok) return nextStatus;
      const updated: BlockRuleRecord = { ...row.data, status: nextStatus.value, updatedAt: toIso(ctx.clock.now()) };
      const saved = repo.put(row.id, updated, { expectedRevision: input.expectedRevision });
      if (!saved.ok) return saved;
      emitRuleChanged(ctx, updated, saved.value.revision, 'activated');
      return ok({ ruleId: row.id, revision: saved.value.revision, status: 'active' as const });
    },
  });

  const remove = defineCommand({
    name: 'federation.block_rule.remove',
    module: BLOCKLISTS_MODULE,
    capability: 'federation.block_rule.update',
    idempotent: true,
    input: z.strictObject({
      ruleId: z.string().min(1).max(128),
      expectedRevision: z.int().min(1),
    }),
    handler(ctx: CommandContext, input) {
      const repo = ctx.tx.repo(blockRuleRepo);
      const row = repo.get(input.ruleId);
      if (!row) return err(appError('NOT_FOUND'));
      if (row.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      }
      const nextStatus = blockRuleMachine.next(row.data.status, 'remove');
      if (!nextStatus.ok) return nextStatus;
      const updated: BlockRuleRecord = { ...row.data, status: nextStatus.value, updatedAt: toIso(ctx.clock.now()) };
      const saved = repo.put(row.id, updated, { expectedRevision: input.expectedRevision });
      if (!saved.ok) return saved;
      emitRuleChanged(ctx, updated, saved.value.revision, 'removed');
      return ok({ ruleId: row.id, revision: saved.value.revision, status: 'removed' as const });
    },
  });

  const publishList = defineCommand({
    name: 'federation.block_rule.publish_list',
    module: BLOCKLISTS_MODULE,
    capability: 'federation.block_rule.publish',
    idempotent: true,
    input: z.strictObject({
      ruleIds: z.array(z.string().min(1).max(128)).min(1),
      title: z.string().min(1).max(320),
    }),
    async handler(ctx: CommandContext, input) {
      if (input.ruleIds.length > MAX_BLOCKLIST_IMPORT_ENTRIES) {
        return blocklistErr('FEDERATION_BLOCKLIST_TOO_LARGE', { maxEntries: MAX_BLOCKLIST_IMPORT_ENTRIES });
      }
      if (codePointLength(input.title) > MAX_BLOCKLIST_TITLE_CODE_POINTS) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'title', code: 'too_long' }] }));
      }
      const repo = ctx.tx.repo(blockRuleRepo);
      const entries: {
        ruleType: BlockRuleType;
        value: string;
        action: BlockAction;
        reason: BlockReason;
        note?: string;
      }[] = [];
      for (const id of input.ruleIds) {
        const row = repo.get(id);
        if (!row || row.data.status === 'removed' || row.data.status === 'expired') {
          return err(appError('NOT_FOUND', { params: { ruleId: id } }));
        }
        entries.push({
          ruleType: row.data.ruleType,
          value: row.data.value,
          action: row.data.action,
          reason: row.data.reason,
          ...(row.data.note !== undefined ? { note: row.data.note } : {}),
        });
      }
      if (!options.publishBlocklist) {
        return err(appError('DEPENDENCY_UNAVAILABLE', { params: { dependency: 'statement_publisher' } }));
      }
      const published = await options.publishBlocklist({ title: input.title, entries });
      if (!published.ok) return published;
      return ok({ listCid: published.value.cid, entries: entries.length });
    },
  });

  const list = defineQuery({
    name: 'federation.block_rule.list',
    module: BLOCKLISTS_MODULE,
    capability: 'federation.block_rule.read',
    input: z.strictObject({
      ruleType: z.enum(BLOCK_RULE_TYPES).optional(),
      status: z.enum(BLOCK_STATUSES).optional(),
      source: z.enum(BLOCK_SOURCES).optional(),
      cursor: z.string().max(2000).optional(),
      limit: z.int().min(1).max(100).default(100),
    }),
    handler(ctx: QueryContext, input) {
      const repo = ctx.tx.repo(blockRuleRepo);
      const where: Partial<Record<'ruleType' | 'status' | 'source', string>> = {};
      if (input.ruleType !== undefined) where.ruleType = input.ruleType;
      if (input.status !== undefined) where.status = input.status;
      if (input.source !== undefined) where.source = input.source;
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

  const evaluate = defineQuery({
    name: 'federation.block_rule.evaluate',
    module: BLOCKLISTS_MODULE,
    capability: 'federation.block_rule.evaluate',
    input: z.strictObject({
      peerRelayId: z.string().min(1).max(200).optional(),
      author: z.string().min(1).max(200),
      cid: z.string().min(1).max(200),
      contentHashes: z.array(z.string().min(1).max(200)).max(64).default([]),
      type: z.string().min(1).max(200),
    }),
    handler(ctx: QueryContext, input) {
      const repo = ctx.tx.repo(blockRuleRepo);
      const active = collectAllBlockRules(repo)
        .filter((r) => r.data.status === 'active')
        .map((r) => r.data);
      return ok(evaluateBlockRules(active, input, ctx.clock.now()));
    },
  });

  return {
    add,
    importList,
    review,
    disable,
    enable,
    remove,
    publishList,
    list,
    evaluate,
    all: [add, importList, review, disable, enable, remove, publishList, list, evaluate] as const,
  };
}
