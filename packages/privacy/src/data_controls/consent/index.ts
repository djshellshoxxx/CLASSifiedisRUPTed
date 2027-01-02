// F10.S01.M01 Privacy consent (ADR-0015, ADR-0016): purpose-based, revocable consent in the user's vault
// and relay-side consent statement registration & verification.
import {
  appError,
  canonicalJson,
  defineCommand,
  defineQuery,
  defineSubscriber,
  err,
  ok,
  sha256Hex,
  uuidv7String,
  z,
  type AnyDefinition,
  type AppError,
  type CommandContext,
  type QueryContext,
  type RateLimitPort,
  type ReadRepo,
  type ReadScope,
  type RepoDef,
  type Result,
  type SignedEnvelope,
  type Storage,
  type WriteScope,
} from '@classrup/kernel';
import {
  CONSENT_MAX_RECORD_KINDS,
  CONSENT_MODULE,
  CONSENT_PEER_SYNC_STATES,
  CONSENT_PURPOSES,
  CONSENT_RECORD_SCHEMA,
  CONSENT_RELAY_GRANTS_PER_HOUR,
  CONSENT_SOURCES,
  CONSENT_STATEMENT_TYPE,
  CONSENT_STATUSES,
  CONSENT_VAULT_GRANTS_PER_HOUR,
  CONSENT_WITHDRAWAL_TYPE,
  CONSENT_WITHDRAW_REASONS,
  CANONICAL_RELAY_ID_RE,
  LOCALE_RE,
  POLICY_HASH_RE,
  RECORD_KIND_RE,
  RELAY_SCOPED_PURPOSES,
  consentErrors,
  consentGrantWindowRepo,
  consentGrantedEvent,
  consentMachine,
  consentPurposeSchema,
  consentRelayChainRepo,
  consentRelayRecordRepo,
  consentRepo,
  consentScopeSchema,
  consentStatementPayloadSchema,
  consentStatusSchema,
  consentWithdrawalPayloadSchema,
  consentWithdrawnEvent,
  isCanonicalHttpsOrigin,
  isCanonicalRelayId,
  notifyChannelOptedOutView,
  privacyConsentSchema,
  scopeKeyFor,
  type ConsentPeerSyncState,
  type ConsentPurpose,
  type ConsentRelayRecord,
  type ConsentScope,
  type ConsentSource,
  type ConsentStatementPayload,
  type ConsentStatus,
  type ConsentWithdrawReason,
  type ConsentWithdrawalPayload,
  type PrivacyConsentRecord,
} from './model.ts';

export {
  CANONICAL_RELAY_ID_RE,
  CONSENT_MAX_RECORD_KINDS,
  CONSENT_MODULE,
  CONSENT_PEER_SYNC_STATES,
  CONSENT_PURPOSES,
  CONSENT_RECORD_SCHEMA,
  CONSENT_RELAY_GRANTS_PER_HOUR,
  CONSENT_SOURCES,
  CONSENT_STATEMENT_TYPE,
  CONSENT_STATUSES,
  CONSENT_VAULT_GRANTS_PER_HOUR,
  CONSENT_WITHDRAWAL_TYPE,
  CONSENT_WITHDRAW_REASONS,
  LOCALE_RE,
  POLICY_HASH_RE,
  RECORD_KIND_RE,
  RELAY_SCOPED_PURPOSES,
  consentErrors,
  consentGrantWindowRepo,
  consentGrantedEvent,
  consentMachine,
  consentPurposeSchema,
  consentRelayChainRepo,
  consentRelayRecordRepo,
  consentRepo,
  consentScopeSchema,
  consentStatementPayloadSchema,
  consentStatusSchema,
  consentWithdrawalPayloadSchema,
  consentWithdrawnEvent,
  isCanonicalHttpsOrigin,
  isCanonicalRelayId,
  notifyChannelOptedOutView,
  privacyConsentSchema,
  scopeKeyFor,
  type ConsentPeerSyncState,
  type ConsentPurpose,
  type ConsentRelayRecord,
  type ConsentScope,
  type ConsentSource,
  type ConsentStatementPayload,
  type ConsentStatus,
  type ConsentWithdrawReason,
  type ConsentWithdrawalPayload,
  type PrivacyConsentRecord,
};

const HOUR_MS = 3_600_000;

export interface ConsentPolicySpec {
  readonly policyId: string;
  readonly policyVersion: number;
  readonly policyHash: string;
  readonly materialChange?: boolean;
}

export interface ConsentPolicyProvider {
  currentPolicy(purpose: ConsentPurpose): ConsentPolicySpec | undefined;
}

export interface ConsentStatementSigner {
  signStatement(input: {
    readonly type: typeof CONSENT_STATEMENT_TYPE | typeof CONSENT_WITHDRAWAL_TYPE;
    readonly relayId: string;
    readonly payload: ConsentStatementPayload | ConsentWithdrawalPayload;
    readonly prevCid: string | null;
  }): Promise<{ readonly cid: string; readonly envelope: SignedEnvelope }>;
}

export interface VerifiedRelayConsentStatement {
  readonly valid: boolean;
  readonly cid: string;
  readonly type: string;
  readonly authorDid: string;
  readonly payload: unknown;
  readonly seq?: number;
  readonly prev?: string | null;
  readonly signerRole?: string;
}

export interface ConsentRelayVerifier {
  /** Verifies signature over JCS bytes, non-revoked registered device key of authorDid, and principal role (V08). */
  verify(statement: unknown): VerifiedRelayConsentStatement | Promise<VerifiedRelayConsentStatement>;
  /** Produces the relay's signed acknowledgement over the statement cid. */
  signAck(cid: string): string | Promise<string>;
}

export interface ConsentCheckInput {
  readonly purpose: ConsentPurpose;
  readonly relayId?: string | undefined;
  readonly endpoint?: string | undefined;
  readonly recordKind?: string | undefined;
}

export interface ConsentCheckOutput {
  readonly granted: boolean;
  readonly consentId?: string;
  readonly policyVersion?: number;
  readonly reason?: 'none' | 'withdrawn' | 'lapsed' | 'scope';
}

export interface ConsentCheckPort {
  check(input: ConsentCheckInput): ConsentCheckOutput | Promise<ConsentCheckOutput>;
}

export interface ConsentModuleOptions {
  /** Bundled current policy versions/hashes per purpose (V03 & lapse evaluation). */
  readonly policies?: ConsentPolicyProvider;
  /** User-selected canonical relayIds for V02 verification (optional). */
  readonly selectedRelays?: (vaultId: string) => ReadonlySet<string> | readonly string[] | undefined;
  /** Known record kinds for V06 validation (optional). */
  readonly knownRecordKinds?: ReadonlySet<string>;
  /** Feature-flag check per purpose (V04). Returns false => FEATURE_DISABLED. */
  readonly isPurposeEnabled?: (purpose: ConsentPurpose) => boolean;
  /** Optional custom vault grant rate limiter (defaults to 30/hour per vault in storage; withdrawals never limited). */
  readonly grantRateLimiter?: RateLimitPort;
  /** Optional custom relay grant rate limiter (defaults to 20/hour per authorDid; withdrawals always accepted). */
  readonly relayGrantRateLimiter?: RateLimitPort;
  /** Principal signer for federation_publish consent/withdrawal statements. */
  readonly statementSigner?: ConsentStatementSigner;
  /** Receiving relay's canonical relayId for privacy.consent.relay_register & privacy.consent.relay_check. */
  readonly relayId?: string;
  /** Relay-side verifier & ack signer for privacy.consent.relay_register (V08). */
  readonly relayVerifier?: ConsentRelayVerifier;
}

const validation = (path: string, code: string): AppError =>
  appError('VALIDATION_FAILED', { fields: [{ path, code }] });

const statementInvalid = (reason: string): AppError =>
  consentErrors.make('PRIVACY_CONSENT_STATEMENT_INVALID', { params: { reason } });

function collectAll<T, K extends string>(repo: ReadRepo<T, K>, where?: Partial<Readonly<Record<K, string>>>): { id: string; revision: number; data: T }[] {
  const out: { id: string; revision: number; data: T }[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = repo.query({ ...(where ? { where } : {}), limit: 200, ...(cursor ? { cursor } : {}) });
    if (!page.ok) break;
    out.push(...page.value.items);
    if (!page.value.nextCursor) break;
    cursor = page.value.nextCursor;
  }
  return out;
}

function validateScope(
  purpose: ConsentPurpose,
  scope: ConsentScope | undefined,
  vaultId: string,
  options: ConsentModuleOptions,
): Result<ConsentScope, AppError> {
  const normalized: ConsentScope = scope ?? {};
  const isRelayPurpose = RELAY_SCOPED_PURPOSES.has(purpose);

  if (isRelayPurpose) {
    if (!normalized.relayId || !isCanonicalRelayId(normalized.relayId)) {
      return err(validation('scope.relayId', 'INVALID_RELAY_ID'));
    }
    if (normalized.endpoint !== undefined) {
      return err(validation('scope.endpoint', 'UNEXPECTED_ENDPOINT'));
    }
    const selected = options.selectedRelays?.(vaultId);
    if (selected !== undefined) {
      const set = selected instanceof Set ? selected : new Set(selected);
      if (!set.has(normalized.relayId)) {
        return err(validation('scope.relayId', 'RELAY_NOT_SELECTED'));
      }
    }
  } else if (purpose === 'chain_lookup') {
    if (!normalized.endpoint || !isCanonicalHttpsOrigin(normalized.endpoint)) {
      return err(validation('scope.endpoint', 'INVALID_HTTPS_ORIGIN'));
    }
    if (normalized.relayId !== undefined) {
      return err(validation('scope.relayId', 'UNEXPECTED_RELAY_ID'));
    }
  } else {
    if (normalized.relayId !== undefined) {
      return err(validation('scope.relayId', 'UNEXPECTED_RELAY_ID'));
    }
    if (normalized.endpoint !== undefined) {
      return err(validation('scope.endpoint', 'UNEXPECTED_ENDPOINT'));
    }
  }

  if (normalized.recordKinds !== undefined) {
    if (normalized.recordKinds.length > CONSENT_MAX_RECORD_KINDS) {
      return err(validation('scope.recordKinds', 'TOO_MANY_RECORD_KINDS'));
    }
    for (const kind of normalized.recordKinds) {
      if (!RECORD_KIND_RE.test(kind)) {
        return err(validation('scope.recordKinds', 'INVALID_RECORD_KIND'));
      }
      if (options.knownRecordKinds && !options.knownRecordKinds.has(kind)) {
        return err(validation('scope.recordKinds', 'UNKNOWN_RECORD_KIND'));
      }
    }
  }

  return ok({
    ...(normalized.relayId !== undefined ? { relayId: normalized.relayId } : {}),
    ...(normalized.endpoint !== undefined ? { endpoint: normalized.endpoint } : {}),
    ...(normalized.recordKinds !== undefined ? { recordKinds: [...normalized.recordKinds] } : {}),
  });
}

function recordKindsEqual(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  const left = a ?? [];
  const right = b ?? [];
  if (left.length !== right.length) return false;
  return left.every((item, i) => item === right[i]);
}

function checkWindowRateLimit(tx: WriteScope, key: string, limit: number, nowMs: number): Result<void, AppError> {
  const repo = tx.repo(consentGrantWindowRepo);
  const existing = repo.get(key);
  const cutoff = nowMs - HOUR_MS;
  const recent = (existing?.data.timestamps ?? []).filter((ts) => ts > cutoff);
  if (recent.length >= limit) {
    const oldest = recent[0] ?? nowMs;
    return err(appError('RATE_LIMITED', { params: { retryAfterMs: Math.max(1, oldest + HOUR_MS - nowMs) } }));
  }
  const saved = repo.put(key, { timestamps: [...recent, nowMs] }, { expectedRevision: existing?.revision ?? 0 });
  if (!saved.ok) return saved;
  return ok(undefined);
}

/** Fail-closed evaluation of local consent state (V12). */
export function evaluateConsentCheck(
  tx: ReadScope,
  input: ConsentCheckInput,
  options: Pick<ConsentModuleOptions, 'policies'> = {},
): ConsentCheckOutput {
  try {
    const parsedPurpose = consentPurposeSchema.safeParse(input.purpose);
    if (!parsedPurpose.success) return { granted: false, reason: 'none' };
    const purpose = parsedPurpose.data;

    if (RELAY_SCOPED_PURPOSES.has(purpose)) {
      if (!input.relayId || !isCanonicalRelayId(input.relayId)) {
        return { granted: false, reason: 'scope' };
      }
    } else if (purpose === 'chain_lookup') {
      if (!input.endpoint || !isCanonicalHttpsOrigin(input.endpoint)) {
        return { granted: false, reason: 'scope' };
      }
    }

    const scopeKey = scopeKeyFor(purpose, {
      ...(input.relayId !== undefined ? { relayId: input.relayId } : {}),
      ...(input.endpoint !== undefined ? { endpoint: input.endpoint } : {}),
    });

    const repo = tx.repo(consentRepo);
    const activeRows = collectAll(repo, { activeKey: `${purpose}\u0001${scopeKey}` });
    const active = activeRows[0];

    if (active) {
      const currentPolicy = options.policies?.currentPolicy(purpose);
      if (currentPolicy && currentPolicy.policyHash !== active.data.policyHash && currentPolicy.materialChange !== false) {
        return {
          granted: false,
          consentId: active.id,
          policyVersion: active.data.policyVersion,
          reason: 'lapsed',
        };
      }
      const allowedKinds = active.data.scope.recordKinds;
      if (input.recordKind !== undefined && allowedKinds !== undefined && allowedKinds.length > 0 && !allowedKinds.includes(input.recordKind)) {
        return {
          granted: false,
          consentId: active.id,
          policyVersion: active.data.policyVersion,
          reason: 'scope',
        };
      }
      return {
        granted: true,
        consentId: active.id,
        policyVersion: active.data.policyVersion,
      };
    }

    // No active grant for exact (purpose, scopeKey) — determine reason from history.
    const samePurpose = collectAll(repo, { purpose });
    const sameScope = samePurpose
      .filter((r) => r.data.scopeKey === scopeKey)
      .sort((a, b) => (a.data.grantedAt > b.data.grantedAt ? -1 : a.data.grantedAt < b.data.grantedAt ? 1 : 0));

    if (sameScope[0]) {
      const latest = sameScope[0].data;
      if (latest.status === 'lapsed') {
        return { granted: false, consentId: latest.id, policyVersion: latest.policyVersion, reason: 'lapsed' };
      }
      if (latest.status === 'withdrawn') {
        return { granted: false, consentId: latest.id, policyVersion: latest.policyVersion, reason: 'withdrawn' };
      }
    }

    if (samePurpose.some((r) => r.data.status === 'granted')) {
      return { granted: false, reason: 'scope' };
    }

    return { granted: false, reason: 'none' };
  } catch {
    return { granted: false, reason: 'none' };
  }
}

async function buildSignedFederationStatement(
  options: ConsentModuleOptions,
  input: {
    readonly type: typeof CONSENT_STATEMENT_TYPE | typeof CONSENT_WITHDRAWAL_TYPE;
    readonly relayId: string;
    readonly payload: ConsentStatementPayload | ConsentWithdrawalPayload;
    readonly prevCid: string | null;
  },
): Promise<{ readonly cid: string; readonly envelope?: SignedEnvelope }> {
  if (options.statementSigner) {
    return options.statementSigner.signStatement(input);
  }
  const digest = await sha256Hex(canonicalJson({ type: input.type, payload: input.payload, prev: input.prevCid }));
  return { cid: `sha256-${digest}` };
}

async function withdrawConsentRow(
  ctx: Pick<CommandContext, 'tx' | 'clock' | 'emit'>,
  record: { readonly id: string; readonly revision: number; readonly data: PrivacyConsentRecord },
  opts: {
    readonly source: ConsentSource;
    readonly reason: ConsentWithdrawReason;
    readonly nextStatus: 'withdrawn' | 'lapsed';
    readonly moduleOptions: ConsentModuleOptions;
    readonly enqueueOutbox: boolean;
  },
): Promise<Result<{ readonly record: PrivacyConsentRecord; readonly revision: number }, AppError>> {
  const transitionEvent = opts.nextStatus === 'lapsed' ? 'lapse' : 'withdraw';
  const next = consentMachine.next(record.data.status, transitionEvent);
  if (!next.ok) return next;

  const nowIso = new Date(ctx.clock.now()).toISOString();
  let withdrawalCid: string | undefined;
  let peerSync: ConsentPeerSyncState | undefined = record.data.peerSync;

  if (record.data.purpose === 'federation_publish' && record.data.scope.relayId && record.data.statementCid) {
    const withdrawalPayload: ConsentWithdrawalPayload = {
      consentId: record.id,
      targetCid: record.data.statementCid,
      purpose: 'federation_publish',
      relayId: record.data.scope.relayId,
      withdrawnAt: nowIso,
      reason: opts.reason,
    };
    const signed = await buildSignedFederationStatement(opts.moduleOptions, {
      type: CONSENT_WITHDRAWAL_TYPE,
      relayId: record.data.scope.relayId,
      payload: withdrawalPayload,
      prevCid: record.data.statementCid,
    });
    withdrawalCid = signed.cid;
    peerSync = 'prepared';
    if (opts.enqueueOutbox && signed.envelope) {
      ctx.tx.sync.enqueue(record.data.scope.relayId, signed.envelope);
    }
  }

  const nextRevision = record.revision + 1;
  const updated: PrivacyConsentRecord = {
    ...record.data,
    status: next.value,
    source: opts.source,
    withdrawnAt: nowIso,
    ...(withdrawalCid !== undefined ? { withdrawalCid } : {}),
    ...(peerSync !== undefined ? { peerSync } : {}),
    revision: nextRevision,
  };

  const saved = ctx.tx.repo(consentRepo).put(record.id, updated, { expectedRevision: record.revision });
  if (!saved.ok) return saved;

  ctx.emit(consentWithdrawnEvent, {
    aggregate: { type: 'privacy.consent', id: record.id },
    revision: saved.value.revision,
    payload: {
      consentId: record.id,
      purpose: record.data.purpose,
      scope: record.data.scope,
      reason: opts.reason,
    },
  });

  return ok({ record: saved.value.data, revision: saved.value.revision });
}

/**
 * Policy sweep evaluated at vault unlock and every 24 h: lapses any granted consent whose bundled
 * policy hash materially changed, emits privacy.consent.withdrawn (reason policy_changed), and queues
 * federation withdrawal statements.
 */
export async function sweepLapsedConsents(
  ctx: Pick<CommandContext, 'tx' | 'clock' | 'emit'>,
  options: ConsentModuleOptions,
  enqueueOutbox = false,
): Promise<Result<{ readonly lapsedIds: readonly string[] }, AppError>> {
  if (!options.policies) return ok({ lapsedIds: [] });
  const granted = collectAll(ctx.tx.repo(consentRepo), { status: 'granted' });
  const lapsedIds: string[] = [];
  for (const row of granted) {
    const current = options.policies.currentPolicy(row.data.purpose);
    if (!current || current.policyHash === row.data.policyHash || current.materialChange === false) continue;
    const res = await withdrawConsentRow(ctx, row, {
      source: row.data.source,
      reason: 'policy_changed',
      nextStatus: 'lapsed',
      moduleOptions: options,
      enqueueOutbox,
    });
    if (!res.ok) return res;
    lapsedIds.push(row.id);
  }
  return ok({ lapsedIds });
}

/** Inverted-registration ConsentCheckPort bound into the kernel port registry at vault composition. */
export function createConsentCheckPort(
  storage: Storage,
  tenantId: string,
  options: Pick<ConsentModuleOptions, 'policies'> = {},
): ConsentCheckPort {
  return {
    async check(input: ConsentCheckInput): Promise<ConsentCheckOutput> {
      try {
        return await storage.read((tx) => {
          const scope: ReadScope = {
            repo: <T, K extends string>(def: RepoDef<T, K>) => ({
              get: (id) => tx.records.get<T>(tenantId, def.type, id),
              require: (id) => {
                const rec = tx.records.get<T>(tenantId, def.type, id);
                return rec ? ok(rec) : err(appError('NOT_FOUND'));
              },
              query: (q = {}) => {
                const filters = Object.entries(q.where ?? {}).flatMap(([k, cond]) => {
                  const slot = def.slots[k as K];
                  if (slot === undefined || cond === undefined) return [];
                  return typeof cond === 'string' ? [{ slot, op: 'eq' as const, value: cond }] : [];
                });
                const rows = tx.records.query<T>({
                  tenant: tenantId,
                  type: def.type,
                  filters,
                  orderSlot: 0,
                  dir: q.dir ?? 'asc',
                  limit: q.limit ?? 200,
                });
                return ok({ items: rows });
              },
            }),
            blobs: {
              get: (ref) => tx.blobs.get(tenantId, ref),
              info: (ref) => tx.blobs.info(tenantId, ref),
            },
          };
          return evaluateConsentCheck(scope, input, options);
        });
      } catch {
        return { granted: false, reason: 'none' };
      }
    },
  };
}

/** All F10.S01.M01 commands, queries, and subscribers. */
export function consentDefinitions(options: ConsentModuleOptions = {}) {
  const grant = defineCommand({
    name: 'privacy.consent.grant',
    module: 'F10.S01.M01',
    capability: 'privacy.consent.grant',
    idempotent: true,
    deliveryEligible: true,
    input: z.strictObject({
      purpose: consentPurposeSchema,
      scope: consentScopeSchema.optional(),
      policyId: z.string().min(1).max(120),
      policyVersion: z.int().min(1),
      policyHash: z.string().regex(POLICY_HASH_RE),
      locale: z.string().regex(LOCALE_RE),
    }),
    async handler(ctx, input) {
      // V04: feature flag check
      if (options.isPurposeEnabled && !options.isPurposeEnabled(input.purpose)) {
        return err(appError('FEATURE_DISABLED', { params: { purpose: input.purpose } }));
      }

      // V02, V06, V11: scope validation
      const scopeRes = validateScope(input.purpose, input.scope, ctx.tenantId, options);
      if (!scopeRes.ok) return scopeRes;
      const scope = scopeRes.value;

      // V03: policy hash matches currently bundled policy version
      const currentPolicy = options.policies?.currentPolicy(input.purpose);
      if (currentPolicy) {
        if (
          currentPolicy.policyHash !== input.policyHash ||
          currentPolicy.policyId !== input.policyId ||
          currentPolicy.policyVersion !== input.policyVersion
        ) {
          return err(
            consentErrors.make('PRIVACY_POLICY_STALE', {
              params: {
                purpose: input.purpose,
                expectedPolicyId: currentPolicy.policyId,
                expectedPolicyVersion: currentPolicy.policyVersion,
                expectedPolicyHash: currentPolicy.policyHash,
              },
            }),
          );
        }
      }

      const scopeKey = scopeKeyFor(input.purpose, scope);
      const repo = ctx.tx.repo(consentRepo);
      const existingActive = collectAll(repo, { activeKey: `${input.purpose}\u0001${scopeKey}` })[0];

      // Idempotent grant: same purpose, scope, recordKinds, and policyHash while already granted returns existing row.
      if (
        existingActive &&
        existingActive.data.policyHash === input.policyHash &&
        existingActive.data.policyId === input.policyId &&
        existingActive.data.policyVersion === input.policyVersion &&
        recordKindsEqual(existingActive.data.scope.recordKinds, scope.recordKinds)
      ) {
        return ok({
          consentId: existingActive.id,
          revision: existingActive.revision,
          status: 'granted' as const,
          ...(existingActive.data.statementCid ? { statementCid: existingActive.data.statementCid } : {}),
          ...(existingActive.data.peerSync ? { peerSync: existingActive.data.peerSync } : {}),
        });
      }

      // V07: grant rate limit (30/hour per vault; withdrawals are never limited)
      if (options.grantRateLimiter) {
        const decision = await options.grantRateLimiter.check({
          tenantId: ctx.tenantId,
          actor: ctx.actor,
          operation: 'privacy.consent.grant',
          capability: 'privacy.consent.grant',
          kind: 'command',
          now: ctx.clock.now(),
        });
        if (!decision.allowed) {
          return err(appError('RATE_LIMITED', { params: { retryAfterMs: decision.retryAfterMs } }));
        }
      } else {
        const limited = checkWindowRateLimit(ctx.tx, `vault:${ctx.tenantId}`, CONSENT_VAULT_GRANTS_PER_HOUR, ctx.clock.now());
        if (!limited.ok) return limited;
      }

      const prevCid = existingActive?.data.statementCid ?? null;

      // Supersede prior granted row if present (append-only history: new grant is always a new row)
      if (existingActive) {
        const nextStatus = consentMachine.next(existingActive.data.status, 'supersede');
        if (!nextStatus.ok) return nextStatus;
        const sup = repo.put(
          existingActive.id,
          { ...existingActive.data, status: nextStatus.value, revision: existingActive.revision + 1 },
          { expectedRevision: existingActive.revision },
        );
        if (!sup.ok) return sup;
      }

      const consentId = ctx.ids.next();
      const grantedAt = new Date(ctx.clock.now()).toISOString();
      let statementCid: string | undefined;
      let peerSync: ConsentPeerSyncState | undefined;

      // Only federation_publish produces a relay-facing F10 consent statement.
      if (input.purpose === 'federation_publish' && scope.relayId) {
        const payload: ConsentStatementPayload = {
          consentId,
          purpose: 'federation_publish',
          relayId: scope.relayId,
          recordKinds: scope.recordKinds ? [...scope.recordKinds] : [],
          policyId: input.policyId,
          policyVersion: input.policyVersion,
          policyHash: input.policyHash,
          grantedAt,
        };
        const signed = await buildSignedFederationStatement(options, {
          type: CONSENT_STATEMENT_TYPE,
          relayId: scope.relayId,
          payload,
          prevCid,
        });
        statementCid = signed.cid;
        peerSync = 'prepared';
        if (signed.envelope) {
          ctx.tx.sync.enqueue(scope.relayId, signed.envelope);
        }
      }

      const record: PrivacyConsentRecord = {
        id: consentId,
        vaultId: ctx.tenantId,
        purpose: input.purpose,
        scope,
        scopeKey,
        policyId: input.policyId,
        policyVersion: input.policyVersion,
        policyHash: input.policyHash,
        locale: input.locale,
        status: 'granted',
        source: 'ui',
        grantedAt,
        ...(statementCid !== undefined ? { statementCid } : {}),
        ...(peerSync !== undefined ? { peerSync } : {}),
        revision: 1,
      };

      const saved = repo.put(consentId, record, { expectedRevision: 0 });
      if (!saved.ok) return saved;

      ctx.emit(consentGrantedEvent, {
        aggregate: { type: 'privacy.consent', id: consentId },
        revision: saved.value.revision,
        payload: {
          consentId,
          purpose: input.purpose,
          scope,
          policyId: input.policyId,
          policyVersion: input.policyVersion,
        },
      });

      ctx.log.info('consent.changed', {
        consentId,
        purpose: input.purpose,
        action: 'granted',
        correlationId: ctx.correlationId,
      });

      return ok({
        consentId,
        revision: saved.value.revision,
        status: 'granted' as const,
        ...(statementCid !== undefined ? { statementCid } : {}),
        ...(peerSync !== undefined ? { peerSync } : {}),
      });
    },
  });

  const withdraw = defineCommand({
    name: 'privacy.consent.withdraw',
    module: 'F10.S01.M01',
    capability: 'privacy.consent.withdraw',
    idempotent: true,
    deliveryEligible: true,
    input: z.strictObject({
      consentId: uuidv7String(),
      expectedRevision: z.int().min(1),
    }),
    async handler(ctx, input) {
      // Withdrawals are NEVER rate-limited (V07 / T05 / T18).
      const repo = ctx.tx.repo(consentRepo);
      const existing = repo.get(input.consentId);
      if (!existing) return err(appError('NOT_FOUND'));
      if (existing.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: existing.revision } }));
      }
      if (existing.data.status !== 'granted') {
        return err(appError('CONFLICT_STATE', { params: { status: existing.data.status } }));
      }

      const res = await withdrawConsentRow(ctx, existing, {
        source: 'ui',
        reason: 'user',
        nextStatus: 'withdrawn',
        moduleOptions: options,
        enqueueOutbox: true,
      });
      if (!res.ok) return res;

      ctx.log.info('consent.changed', {
        consentId: existing.id,
        purpose: existing.data.purpose,
        action: 'withdrawn',
        correlationId: ctx.correlationId,
      });

      return ok({
        consentId: existing.id,
        revision: res.value.revision,
        status: 'withdrawn' as const,
        ...(res.value.record.withdrawalCid ? { withdrawalCid: res.value.record.withdrawalCid } : {}),
        ...(res.value.record.peerSync ? { peerSync: res.value.record.peerSync } : {}),
      });
    },
  });

  const relayRegister = defineCommand({
    name: 'privacy.consent.relay_register',
    module: 'F10.S01.M01',
    capability: 'privacy.consent.relay_register',
    surface: 'relay',
    idempotent: true,
    input: z.strictObject({
      statement: z.unknown(),
    }),
    async handler(
      ctx,
      input,
    ): Promise<
      Result<
        {
          readonly cid: string;
          readonly status: 'registered' | 'withdrawn' | 'duplicate';
          readonly relayReceivedAt: string;
          readonly relayAckSig: string;
        },
        AppError
      >
    > {
      if (options.isPurposeEnabled && !options.isPurposeEnabled('federation_publish')) {
        return err(appError('FEATURE_DISABLED', { params: { purpose: 'federation_publish' } }));
      }
      if (input.statement === null || input.statement === undefined || typeof input.statement !== 'object') {
        return err(validation('statement', 'INVALID_STATEMENT'));
      }
      if (!options.relayVerifier) {
        return err(statementInvalid('verifier_unconfigured'));
      }

      // V08: verify signature over JCS bytes, non-revoked registered device key, and signer role principal.
      let verified: VerifiedRelayConsentStatement;
      try {
        verified = await options.relayVerifier.verify(input.statement);
      } catch {
        return err(statementInvalid('signature_verification_failed'));
      }
      if (!verified.valid || !verified.cid || !verified.authorDid) {
        return err(statementInvalid('signature_invalid'));
      }
      if (verified.signerRole !== undefined && verified.signerRole !== 'principal') {
        return err(statementInvalid('invalid_signer_role'));
      }

      const isGrant = verified.type === CONSENT_STATEMENT_TYPE;
      const isWithdrawal = verified.type === CONSENT_WITHDRAWAL_TYPE;
      if (!isGrant && !isWithdrawal) {
        return err(statementInvalid('unknown_statement_type'));
      }

      const payloadHash = await sha256Hex(canonicalJson(verified.payload));
      const relayRepo = ctx.tx.repo(consentRelayRecordRepo);
      const chainRepo = ctx.tx.repo(consentRelayChainRepo);
      const nowIso = new Date(ctx.clock.now()).toISOString();

      // Dedupe by cid (idempotent replay returns stored acknowledgement)
      const duplicate = relayRepo.get(verified.cid);
      if (duplicate && !duplicate.data.tombstoneOnly) {
        if (duplicate.data.payloadHash !== payloadHash || duplicate.data.authorDid !== verified.authorDid) {
          return err(statementInvalid('cid_content_mismatch'));
        }
        return ok({
          cid: duplicate.data.cid,
          status: 'duplicate' as const,
          relayReceivedAt: duplicate.data.relayReceivedAt,
          relayAckSig: duplicate.data.relayAckSig,
        });
      }

      if (isGrant) {
        const parsed = consentStatementPayloadSchema.safeParse(verified.payload);
        if (!parsed.success) return err(statementInvalid('payload_allowlist_failed'));
        const payload = parsed.data;

        // V09: audience relayId must match receiving relay
        if (options.relayId !== undefined && payload.relayId !== options.relayId) {
          return err(statementInvalid('relay_audience_mismatch'));
        }

        // Relay rate limit: 20 grant statements per hour per DID (withdrawals are never limited)
        if (options.relayGrantRateLimiter) {
          const decision = await options.relayGrantRateLimiter.check({
            tenantId: ctx.tenantId,
            actor: { kind: 'federated', id: verified.authorDid, roles: [] },
            operation: 'privacy.consent.relay_register',
            capability: 'privacy.consent.relay_register',
            kind: 'command',
            now: ctx.clock.now(),
          });
          if (!decision.allowed) {
            return err(appError('RATE_LIMITED', { params: { retryAfterMs: decision.retryAfterMs } }));
          }
        } else {
          const limited = checkWindowRateLimit(
            ctx.tx,
            `relay:${payload.relayId}:${verified.authorDid}`,
            CONSENT_RELAY_GRANTS_PER_HOUR,
            ctx.clock.now(),
          );
          if (!limited.ok) return limited;
        }

        // V09/V10: refuse grant if its cid already has a recorded withdrawal (incl. early withdrawal tombstone)
        const existingWithdrawals = collectAll(relayRepo, { targetCid: verified.cid }).filter(
          (r) => r.data.kind === 'withdrawal',
        );
        if (existingWithdrawals.length > 0) {
          return err(statementInvalid('grant_already_withdrawn'));
        }

        // V09: per-author seq & prev chain check when provided
        const chainKey = `${verified.authorDid}\u0001${payload.relayId}`;
        const chain = chainRepo.get(chainKey);
        if (verified.seq !== undefined) {
          if (chain) {
            if (verified.seq <= chain.data.lastSeq) return err(statementInvalid('chain_seq_regression'));
            if (verified.prev !== undefined && verified.prev !== chain.data.lastCid) {
              return err(statementInvalid('chain_prev_mismatch'));
            }
          } else if (verified.prev !== undefined && verified.prev !== null) {
            return err(statementInvalid('chain_unexpected_prev'));
          }
        }

        const relayAckSig = await options.relayVerifier.signAck(verified.cid);
        const rec: ConsentRelayRecord = {
          cid: verified.cid,
          kind: 'grant',
          authorDid: verified.authorDid,
          relayId: payload.relayId,
          consentId: payload.consentId,
          purpose: 'federation_publish',
          recordKinds: [...payload.recordKinds],
          policyVersion: payload.policyVersion,
          ...(verified.seq !== undefined ? { seq: verified.seq } : {}),
          ...(verified.prev !== undefined ? { prev: verified.prev } : {}),
          relayReceivedAt: nowIso,
          relayAckSig,
          payloadHash,
        };
        const saved = relayRepo.put(verified.cid, rec, { expectedRevision: duplicate?.revision ?? 0 });
        if (!saved.ok) return saved;

        if (verified.seq !== undefined) {
          const chSaved = chainRepo.put(
            chainKey,
            { authorDid: verified.authorDid, relayId: payload.relayId, lastSeq: verified.seq, lastCid: verified.cid },
            { expectedRevision: chain?.revision ?? 0 },
          );
          if (!chSaved.ok) return chSaved;
        }

        return ok({
          cid: verified.cid,
          status: 'registered' as const,
          relayReceivedAt: nowIso,
          relayAckSig,
        });
      }

      // Withdrawal statement (never rate-limited)
      const parsed = consentWithdrawalPayloadSchema.safeParse(verified.payload);
      if (!parsed.success) return err(statementInvalid('payload_allowlist_failed'));
      const payload = parsed.data;

      if (options.relayId !== undefined && payload.relayId !== options.relayId) {
        return err(statementInvalid('relay_audience_mismatch'));
      }

      // V10: targetCid must name a grant of the same author, purpose, and relay.
      // Unknown targetCid is recorded so that grant is refused if it arrives later, and refused with PRIVACY_CONSENT_STATEMENT_INVALID.
      const target = relayRepo.get(payload.targetCid);
      if (!target || target.data.kind !== 'grant') {
        const earlyAck = await options.relayVerifier.signAck(verified.cid);
        const tombstone: ConsentRelayRecord = {
          cid: verified.cid,
          kind: 'withdrawal',
          authorDid: verified.authorDid,
          relayId: payload.relayId,
          consentId: payload.consentId,
          purpose: 'federation_publish',
          targetCid: payload.targetCid,
          relayReceivedAt: nowIso,
          relayAckSig: earlyAck,
          payloadHash,
          tombstoneOnly: true,
        };
        if (ctx.afterRefusal) {
          ctx.afterRefusal((tx) => {
            const r = tx.repo(consentRelayRecordRepo);
            if (!r.get(verified.cid)) {
              r.put(verified.cid, tombstone, { expectedRevision: 0 });
            }
          });
        }
        return err(statementInvalid('unknown_target_cid'));
      }

      if (
        target.data.authorDid !== verified.authorDid ||
        target.data.purpose !== payload.purpose ||
        target.data.relayId !== payload.relayId
      ) {
        return err(statementInvalid('target_grant_mismatch'));
      }

      const chainKey = `${verified.authorDid}\u0001${payload.relayId}`;
      const chain = chainRepo.get(chainKey);
      if (verified.seq !== undefined && chain) {
        if (verified.seq <= chain.data.lastSeq) return err(statementInvalid('chain_seq_regression'));
        if (verified.prev !== undefined && verified.prev !== chain.data.lastCid) {
          return err(statementInvalid('chain_prev_mismatch'));
        }
      }

      const relayAckSig = await options.relayVerifier.signAck(verified.cid);
      const rec: ConsentRelayRecord = {
        cid: verified.cid,
        kind: 'withdrawal',
        authorDid: verified.authorDid,
        relayId: payload.relayId,
        consentId: payload.consentId,
        purpose: 'federation_publish',
        targetCid: payload.targetCid,
        ...(verified.seq !== undefined ? { seq: verified.seq } : {}),
        ...(verified.prev !== undefined ? { prev: verified.prev } : {}),
        relayReceivedAt: nowIso,
        relayAckSig,
        payloadHash,
      };
      const saved = relayRepo.put(verified.cid, rec, { expectedRevision: 0 });
      if (!saved.ok) return saved;

      if (!target.data.withdrawnByCid) {
        const updatedTarget = relayRepo.put(
          target.id,
          { ...target.data, withdrawnByCid: verified.cid },
          { expectedRevision: target.revision },
        );
        if (!updatedTarget.ok) return updatedTarget;
      }

      if (verified.seq !== undefined) {
        const chSaved = chainRepo.put(
          chainKey,
          { authorDid: verified.authorDid, relayId: payload.relayId, lastSeq: verified.seq, lastCid: verified.cid },
          { expectedRevision: chain?.revision ?? 0 },
        );
        if (!chSaved.ok) return chSaved;
      }

      return ok({
        cid: verified.cid,
        status: 'withdrawn' as const,
        relayReceivedAt: nowIso,
        relayAckSig,
      });
    },
  });

  const check = defineQuery({
    name: 'privacy.consent.check',
    module: 'F10.S01.M01',
    capability: 'privacy.consent.check',
    input: z.strictObject({
      purpose: consentPurposeSchema,
      relayId: z.string().min(1).max(128).optional(),
      endpoint: z.string().min(1).max(256).optional(),
      recordKind: z.string().min(1).max(120).optional(),
    }),
    handler(ctx: QueryContext, input) {
      return ok(evaluateConsentCheck(ctx.tx, input, options));
    },
  });

  const requireConsent = defineQuery({
    name: 'privacy.consent.require',
    module: 'F10.S01.M01',
    capability: 'privacy.consent.check',
    input: z.strictObject({
      purpose: consentPurposeSchema,
      relayId: z.string().min(1).max(128).optional(),
      endpoint: z.string().min(1).max(256).optional(),
      recordKind: z.string().min(1).max(120).optional(),
    }),
    handler(ctx: QueryContext, input) {
      if (RELAY_SCOPED_PURPOSES.has(input.purpose) && input.relayId !== undefined && !isCanonicalRelayId(input.relayId)) {
        return err(validation('relayId', 'INVALID_RELAY_ID'));
      }
      if (input.purpose === 'chain_lookup' && input.endpoint !== undefined && !isCanonicalHttpsOrigin(input.endpoint)) {
        return err(validation('endpoint', 'INVALID_HTTPS_ORIGIN'));
      }
      const res = evaluateConsentCheck(ctx.tx, input, options);
      if (res.granted && res.consentId !== undefined && res.policyVersion !== undefined) {
        return ok({ ok: true as const, consentId: res.consentId, policyVersion: res.policyVersion });
      }
      return err(
        consentErrors.make('PRIVACY_CONSENT_REQUIRED', {
          params: {
            purpose: input.purpose,
            ...(input.relayId !== undefined ? { relayId: input.relayId } : {}),
            ...(input.endpoint !== undefined ? { endpoint: input.endpoint } : {}),
            reason: res.reason ?? 'none',
          },
        }),
      );
    },
  });

  const listMine = defineQuery({
    name: 'privacy.consent.list_mine',
    module: 'F10.S01.M01',
    capability: 'privacy.consent.read',
    input: z.strictObject({
      purpose: consentPurposeSchema.optional(),
      status: consentStatusSchema.optional(),
      cursor: z.string().max(500).optional(),
      limit: z.int().min(1).max(100).default(50),
    }),
    handler(ctx: QueryContext, input) {
      const where: { purpose?: ConsentPurpose; status?: ConsentStatus } = {};
      if (input.purpose !== undefined) where.purpose = input.purpose;
      if (input.status !== undefined) where.status = input.status;
      const page = ctx.tx.repo(consentRepo).query({
        ...(Object.keys(where).length > 0 ? { where } : {}),
        limit: input.limit,
        ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
      });
      if (!page.ok) return page;
      return ok({
        items: page.value.items.map((item) => ({ ...item.data, revision: item.revision })),
        ...(page.value.nextCursor !== undefined ? { nextCursor: page.value.nextCursor } : {}),
      });
    },
  });

  const relayCheck = defineQuery({
    name: 'privacy.consent.relay_check',
    module: 'F10.S01.M01',
    capability: 'privacy.consent.relay_check',
    surface: 'relay',
    input: z.strictObject({
      authorDid: z.string().min(1).max(128),
      recordKind: z.string().min(1).max(120).optional(),
    }),
    handler(ctx: QueryContext, input) {
      const repo = ctx.tx.repo(consentRelayRecordRepo);
      const rows = options.relayId
        ? collectAll(repo, { authorRelay: `${input.authorDid}\u0001${options.relayId}` })
        : collectAll(repo, { authorDid: input.authorDid });

      const withdrawnGrantCids = new Set(
        rows.filter((r) => r.data.kind === 'withdrawal' && r.data.targetCid).map((r) => r.data.targetCid!),
      );

      const activeGrants = rows
        .filter(
          (r) =>
            r.data.kind === 'grant' &&
            !r.data.tombstoneOnly &&
            !r.data.withdrawnByCid &&
            !withdrawnGrantCids.has(r.data.cid),
        )
        .sort((a, b) => (a.data.relayReceivedAt > b.data.relayReceivedAt ? -1 : a.data.relayReceivedAt < b.data.relayReceivedAt ? 1 : 0));

      const latest = activeGrants[0]?.data;
      if (!latest) return ok({ granted: false });

      if (
        input.recordKind !== undefined &&
        latest.recordKinds !== undefined &&
        latest.recordKinds.length > 0 &&
        !latest.recordKinds.includes(input.recordKind)
      ) {
        return ok({ granted: false });
      }

      return ok({
        granted: true,
        grantCid: latest.cid,
        ...(latest.policyVersion !== undefined ? { policyVersion: latest.policyVersion } : {}),
      });
    },
  });

  const onChannelOptedOut = defineSubscriber({
    name: 'privacy.consent_channel_opt_out',
    module: 'F10.S01.M01',
    events: [notifyChannelOptedOutView],
    deliveryEligible: true,
    async handler(ctx, envelope) {
      const { channel, relayId, via } = envelope.payload;
      if (via !== 'unsubscribe_link' && via !== 'settings') {
        return ok(undefined);
      }
      if (!relayId || !isCanonicalRelayId(relayId)) {
        return ok(undefined);
      }
      const purpose: ConsentPurpose = channel === 'email' ? 'notify_email' : 'notify_push';
      const active = collectAll(ctx.tx.repo(consentRepo), { activeKey: `${purpose}\u0001${relayId}` })[0];
      if (!active) return ok(undefined);

      const res = await withdrawConsentRow(ctx, active, {
        source: via === 'unsubscribe_link' ? 'unsubscribe' : 'ui',
        reason: via === 'unsubscribe_link' ? 'unsubscribe' : 'user',
        nextStatus: 'withdrawn',
        moduleOptions: options,
        enqueueOutbox: false,
      });
      return res.ok ? ok(undefined) : res;
    },
  });

  const all: readonly AnyDefinition[] = [
    grant,
    withdraw,
    relayRegister,
    check,
    requireConsent,
    listMine,
    relayCheck,
    onChannelOptedOut,
  ];

  return {
    grant,
    withdraw,
    relayRegister,
    check,
    require: requireConsent,
    listMine,
    relayCheck,
    onChannelOptedOut,
    all,
  };
}
