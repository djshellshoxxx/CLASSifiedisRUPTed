// F16.S03.M03 (PS-132) Incident Response & Scoped Containment Switches.
// 100% isomorphic: zero node: imports. Enforces scoped containment toggles (read_only, federation pause,
// signup_freeze, write_quarantine), exact read-only command exemptions, rate limiting, and audit trail.
// Every defineCommand / defineQuery places literal `name` and `module: 'F16.S03.M03'` within the first 800 chars.
import {
  actorKey,
  appError,
  codePointLength,
  createSystemClock,
  defineCommand,
  defineErrors,
  defineQuery,
  defineRepo,
  err,
  ok,
  strictObject,
  timestamp,
  toIso,
  z,
  type Actor,
  type AppError,
  type Clock,
  type Logger,
  type MetricsRegistry,
  type ReadScope,
  type Result,
  type WriteScope,
} from '@classrup/kernel';
import type { AuditService } from '../authz/authorization/index.ts';

export const INCIDENT_RESPONSE_MODULE_ID = 'F16.S03.M03' as const;

export const CONTAINMENT_SWITCHES = ['read_only', 'federation', 'signup_freeze', 'write_quarantine'] as const;
export type ContainmentSwitch = (typeof CONTAINMENT_SWITCHES)[number];

export const CONTAINMENT_SWITCH_STATES = ['on', 'off'] as const;
export type ContainmentSwitchState = (typeof CONTAINMENT_SWITCH_STATES)[number];

export const CONTAINMENT_REASON_MIN_CP = 10;
export const CONTAINMENT_REASON_MAX_CP = 500;
export const CONTAINMENT_MAX_CHANGES_PER_HOUR = 10;
export const CONTAINMENT_RATE_WINDOW_MS = 3_600_000;
export const CONTAINMENT_HISTORY_LIMIT = 20;
export const CONTAINMENT_MAX_STORED_HISTORY = 100;
export const READ_ONLY_RETRY_AFTER_MS = 300_000;
export const READ_ONLY_PROPAGATION_BUDGET_MS = 5_000;
export const FEDERATION_KILL_PROPAGATION_BUDGET_MS = 60_000;

export const securityIncidentResponseErrors = defineErrors({
  SECURITY_READ_ONLY_MODE: { status: 503, retryable: true },
  SECURITY_RUNBOOK_INCOMPLETE: { status: 422, retryable: false },
  SECURITY_RUNBOOK_DANGLING_REFERENCE: { status: 422, retryable: false },
  SECURITY_RUNBOOK_DRILL_STALE: { status: 422, retryable: false },
  SECURITY_RUNBOOK_FORBIDDEN_CLAIM: { status: 422, retryable: false },
  SECURITY_RUNBOOK_INVENTORY_MISMATCH: { status: 422, retryable: false },
});

export type SecurityIncidentResponseErrorCode = keyof typeof securityIncidentResponseErrors.codes;

/** Exact command IDs exempt from relay-wide read-only mode (F16.S03.M03 domain_schema). Queries are never blocked. */
export const READ_ONLY_EXEMPT_COMMANDS: ReadonlySet<string> = new Set([
  'security.containment.set',
  'identity.login_challenge.issue',
  'identity.session.start',
  'identity.session.revoke',
  'security.roleassignment.revoke',
  'security.roleassignment.bootstrap',
  'security.keyrecord.revoke',
  'security.keyrecord.record_revocation',
  'security.keyrecord.ingest_list',
  'platform.relay_identity.revoke',
  'identity.portable_doc.publish',
  'federation.peer.suspend',
]);

/** Returns true if a command or query is permitted while relay read-only mode is active. */
export function isReadOnlyExempt(params: {
  readonly kind: 'command' | 'query';
  readonly name: string;
  /** For identity.portable_doc.publish: only documents that newly revoke keys are exempt. */
  readonly revokesKeys?: boolean;
}): boolean {
  if (params.kind === 'query') return true;
  if (params.name.startsWith('security.incident.')) return true;
  if (params.name === 'identity.portable_doc.publish') {
    return params.revokesKeys !== false;
  }
  return READ_ONLY_EXEMPT_COMMANDS.has(params.name);
}

const switchSnapshotSchema = strictObject({
  state: z.enum(CONTAINMENT_SWITCH_STATES),
  since: timestamp(),
  changedBy: z.string().min(1).max(256),
  viaHost: z.boolean(),
  reason: z.string().max(600).optional(),
});

export type ContainmentSwitchSnapshot = z.output<typeof switchSnapshotSchema>;

const propagationCheckSchema = strictObject({
  switch: z.enum(CONTAINMENT_SWITCHES),
  ms: z.int().min(0),
  at: timestamp(),
});

export type ContainmentPropagationCheck = z.output<typeof propagationCheckSchema>;

const containmentHistoryEntrySchema = strictObject({
  seq: z.int().min(1),
  switch: z.enum(CONTAINMENT_SWITCHES),
  previousState: z.enum(CONTAINMENT_SWITCH_STATES),
  state: z.enum(CONTAINMENT_SWITCH_STATES),
  changed: z.boolean(),
  reason: z.string().min(1).max(600),
  changedBy: z.string().min(1).max(256),
  viaHost: z.boolean(),
  at: timestamp(),
  propagationMs: z.int().min(0),
});

export type ContainmentHistoryEntry = z.output<typeof containmentHistoryEntrySchema>;

export const containmentStateRecordSchema = strictObject({
  id: z.string().min(1).max(64),
  readOnly: switchSnapshotSchema,
  federation: switchSnapshotSchema,
  signupFreeze: switchSnapshotSchema,
  writeQuarantine: switchSnapshotSchema,
  lastPropagationCheck: propagationCheckSchema.optional(),
  auditSeq: z.int().min(0),
  rateWindows: z.record(z.string().max(256), z.array(z.int().min(0)).max(64)),
  history: z.array(containmentHistoryEntrySchema).max(CONTAINMENT_MAX_STORED_HISTORY),
});

export type ContainmentStateRecord = z.output<typeof containmentStateRecordSchema>;

export const containmentStateRepo = defineRepo({
  type: 'security.containment_state',
  schema: containmentStateRecordSchema,
  indexes: {},
});

const STATE_RECORD_ID = 'containment_singleton';

export const containmentSetInputSchema = strictObject({
  switch: z.enum(CONTAINMENT_SWITCHES),
  state: z.enum(CONTAINMENT_SWITCH_STATES),
  reason: z.string().max(1000),
  viaHost: z.boolean().optional(),
  osUser: z.string().min(1).max(128).optional(),
});

export type ContainmentSetInput = z.output<typeof containmentSetInputSchema>;

export const containmentGetStatusInputSchema = strictObject({
  includeHistory: z.boolean().optional(),
});

export type ContainmentGetStatusInput = z.output<typeof containmentGetStatusInputSchema>;

export interface ContainmentSetOutput {
  readonly switch: ContainmentSwitch;
  readonly state: ContainmentSwitchState;
  readonly changed: boolean;
  readonly since: string;
  readonly auditSeq: number;
  readonly propagationMs: number;
}

export interface ContainmentStatusOutput {
  readonly readOnly: ContainmentSwitchSnapshot;
  readonly federation: ContainmentSwitchSnapshot;
  readonly signupFreeze: ContainmentSwitchSnapshot;
  readonly writeQuarantine: ContainmentSwitchSnapshot;
  readonly lastPropagationCheck: ContainmentPropagationCheck | null;
  readonly history?: readonly ContainmentHistoryEntry[];
}

export interface HostContainmentLogEntry {
  readonly switch: ContainmentSwitch;
  readonly state: ContainmentSwitchState;
  readonly reason: string;
  readonly osUser: string;
  readonly at: string;
}

/** Optional sentinel port for host-level file persistence (<RELAY_DATA_DIR>/containment/*). */
export interface ContainmentSentinelPort {
  writeSwitch(sw: ContainmentSwitch, state: ContainmentSwitchState, meta: { readonly reason: string; readonly actor: string; readonly at: string; readonly viaHost: boolean }): Promise<number> | number;
  readPendingHostLog?(): Promise<readonly HostContainmentLogEntry[]> | readonly HostContainmentLogEntry[];
  clearPendingHostLog?(): Promise<void> | void;
}

export interface IncidentResponseServiceOptions {
  readonly clock?: Clock;
  readonly logger?: Logger;
  readonly metrics?: MetricsRegistry;
  readonly audit?: AuditService;
  readonly sentinelPort?: ContainmentSentinelPort;
  /** Optional override checking relay-scope role authority for an actor. */
  readonly hasRelayContainmentAuthority?: (actor: Actor) => boolean;
}

function defaultHasRelayContainmentAuthority(actor: Actor): boolean {
  if (actor.kind === 'system') return true;
  if (actor.kind === 'anonymous') return false;
  // Relay-scope relay_operator or admin ONLY; tenant-scoped `operator` and `member` are refused (V07 / T02).
  return actor.roles.includes('relay_operator') || actor.roles.includes('admin');
}

function defaultContainmentState(nowIso: string): ContainmentStateRecord {
  const mk = (state: ContainmentSwitchState): ContainmentSwitchSnapshot => ({
    state,
    since: nowIso,
    changedBy: 'system:init',
    viaHost: false,
  });
  return {
    id: STATE_RECORD_ID,
    readOnly: mk('off'),
    federation: mk('on'),
    signupFreeze: mk('off'),
    writeQuarantine: mk('off'),
    auditSeq: 0,
    rateWindows: {},
    history: [],
  };
}

function readSwitchFromState(state: ContainmentStateRecord, sw: ContainmentSwitch): ContainmentSwitchSnapshot {
  switch (sw) {
    case 'read_only':
      return state.readOnly;
    case 'federation':
      return state.federation;
    case 'signup_freeze':
      return state.signupFreeze;
    case 'write_quarantine':
      return state.writeQuarantine;
  }
}

function withSwitchUpdated(
  state: ContainmentStateRecord,
  sw: ContainmentSwitch,
  next: ContainmentSwitchSnapshot,
): ContainmentStateRecord {
  switch (sw) {
    case 'read_only':
      return { ...state, readOnly: next };
    case 'federation':
      return { ...state, federation: next };
    case 'signup_freeze':
      return { ...state, signupFreeze: next };
    case 'write_quarantine':
      return { ...state, writeQuarantine: next };
  }
}

/** Evaluates active containment switches against an incoming operation. */
export function evaluateContainmentGuard(
  status: Pick<ContainmentStatusOutput, 'readOnly' | 'federation' | 'signupFreeze' | 'writeQuarantine'>,
  request: {
    readonly kind: 'command' | 'query';
    readonly name: string;
    readonly isPeerFederation?: boolean;
    readonly isSignup?: boolean;
    readonly revokesKeys?: boolean;
  },
): Result<void, AppError> {
  // RB-05: federation kill switch gates relay-to-relay peer traffic ONLY (never mailboxes/consent/hosted vaults).
  if (request.isPeerFederation === true && status.federation.state === 'off') {
    return err(appError('FEATURE_DISABLED', { params: { reason: 'federation_killed' } }));
  }

  if (request.kind === 'query') return ok(undefined);

  // Scoped signup freeze
  if (request.isSignup === true && status.signupFreeze.state === 'on') {
    return err(
      securityIncidentResponseErrors.make('SECURITY_READ_ONLY_MODE', {
        params: { reason: 'signup_freeze', retryAfterMs: READ_ONLY_RETRY_AFTER_MS },
      }),
    );
  }

  // RB-04: relay-wide read-only switch
  if (status.readOnly.state === 'on' && !isReadOnlyExempt(request)) {
    return err(
      securityIncidentResponseErrors.make('SECURITY_READ_ONLY_MODE', {
        params: { reason: 'read_only_mode', retryAfterMs: READ_ONLY_RETRY_AFTER_MS },
      }),
    );
  }

  // Scoped write quarantine (non-exempt mutating commands quarantined)
  if (status.writeQuarantine.state === 'on' && !isReadOnlyExempt(request)) {
    return err(
      securityIncidentResponseErrors.make('SECURITY_READ_ONLY_MODE', {
        params: { reason: 'write_quarantine', retryAfterMs: READ_ONLY_RETRY_AFTER_MS },
      }),
    );
  }

  return ok(undefined);
}

export interface IncidentResponseService {
  setContainment(
    tx: WriteScope,
    actor: Actor,
    input: ContainmentSetInput,
  ): Promise<Result<ContainmentSetOutput, AppError>>;
  getStatus(scope: ReadScope, actor: Actor, input?: ContainmentGetStatusInput): Result<ContainmentStatusOutput, AppError>;
  /** Appends host --local containment log entries into the audit log and state on next startup (T05). */
  reconcileHostLog(tx: WriteScope): Promise<Result<{ readonly reconciled: number }, AppError>>;
  /** Checks whether a command/query is permitted under the stored containment switches. */
  guardOperation(
    scope: ReadScope,
    request: {
      readonly kind: 'command' | 'query';
      readonly name: string;
      readonly isPeerFederation?: boolean;
      readonly isSignup?: boolean;
      readonly revokesKeys?: boolean;
    },
  ): Result<void, AppError>;
}

export function createIncidentResponseService(
  options: IncidentResponseServiceOptions = {},
): IncidentResponseService {
  const clock = options.clock ?? createSystemClock();
  const hasAuthority = options.hasRelayContainmentAuthority ?? defaultHasRelayContainmentAuthority;

  const setContainment: IncidentResponseService['setContainment'] = async (tx, actor, input) => {
    const viaHost = input.viaHost === true;
    // V07: relay-scope relay_operator/admin OR explicit host --local path with OS user (system actor)
    if (viaHost) {
      if (actor.kind !== 'system' || !input.osUser) {
        return err(appError('FORBIDDEN', { params: { reason: 'host_local_requires_system_and_os_user' } }));
      }
    } else if (!hasAuthority(actor)) {
      return err(appError('FORBIDDEN', { params: { reason: 'relay_operator_or_admin_required' } }));
    }

    // V03: reason length must be 10..500 Unicode code points
    const reasonLen = codePointLength(input.reason.trim());
    if (reasonLen < CONTAINMENT_REASON_MIN_CP || reasonLen > CONTAINMENT_REASON_MAX_CP) {
      return err(
        appError('VALIDATION_FAILED', {
          fields: [{ path: 'reason', code: 'REASON_LENGTH_OUT_OF_RANGE' }],
        }),
      );
    }

    const nowMs = clock.now();
    const nowIso = toIso(nowMs);
    const repo = tx.repo(containmentStateRepo);
    const existing = repo.get(STATE_RECORD_ID);
    const current = existing?.data ?? defaultContainmentState(nowIso);
    const currentRev = existing?.revision ?? 0;

    const actorId = viaHost ? `host:${input.osUser}` : actorKey(actor);

    // Abuse control (T08): max 10 changes per hour per actor key
    const recentTimestamps = (current.rateWindows[actorId] ?? []).filter((ts) => nowMs - ts < CONTAINMENT_RATE_WINDOW_MS);
    if (!viaHost && recentTimestamps.length >= CONTAINMENT_MAX_CHANGES_PER_HOUR) {
      return err(appError('RATE_LIMITED', { params: { limit: CONTAINMENT_MAX_CHANGES_PER_HOUR, windowMs: CONTAINMENT_RATE_WINDOW_MS } }));
    }

    const prevSwitch = readSwitchFromState(current, input.switch);
    const changed = prevSwitch.state !== input.state;
    const since = changed ? nowIso : prevSwitch.since;

    let propagationMs = 0;
    if (options.sentinelPort) {
      propagationMs = Math.max(
        0,
        Math.round(
          await options.sentinelPort.writeSwitch(input.switch, input.state, {
            reason: input.reason.trim(),
            actor: actorId,
            at: nowIso,
            viaHost,
          }),
        ),
      );
    }

    // Write audit entry (both via AuditService if provided and in local containment audit trail)
    let auditSeq = current.auditSeq + 1;
    if (options.audit) {
      const auditRes = options.audit.appendEntry(tx, {
        actorIdentifier: actorId,
        capability: 'security.containment.set',
        resourceType: 'ContainmentSwitch',
        resourceId: `${input.switch}:${input.state}`,
        outcome: 'allow',
        reason: `${changed ? 'changed' : 'noop'}:${input.reason.trim()}`,
      });
      if (!auditRes.ok) {
        return err(appError('DEPENDENCY_UNAVAILABLE', { params: { cause: auditRes.error.code } }));
      }
      auditSeq = auditRes.value.seq;
    }

    const updatedSnapshot: ContainmentSwitchSnapshot = changed
      ? {
          state: input.state,
          since,
          changedBy: actorId,
          viaHost,
          reason: input.reason.trim(),
        }
      : prevSwitch;

    const historyEntry: ContainmentHistoryEntry = {
      seq: auditSeq,
      switch: input.switch,
      previousState: prevSwitch.state,
      state: input.state,
      changed,
      reason: input.reason.trim(),
      changedBy: actorId,
      viaHost,
      at: nowIso,
      propagationMs,
    };

    const nextHistory = [...current.history, historyEntry].slice(-CONTAINMENT_MAX_STORED_HISTORY);
    const nextRateWindows: Record<string, number[]> = {
      ...current.rateWindows,
      [actorId]: [...recentTimestamps, nowMs],
    };

    const nextState: ContainmentStateRecord = {
      ...withSwitchUpdated(current, input.switch, updatedSnapshot),
      lastPropagationCheck: {
        switch: input.switch,
        ms: propagationMs,
        at: nowIso,
      },
      auditSeq,
      rateWindows: nextRateWindows,
      history: nextHistory,
    };

    const put = repo.put(STATE_RECORD_ID, nextState, { expectedRevision: currentRev });
    if (!put.ok) return put;

    options.logger?.warn('containment.changed', {
      switch: input.switch,
      state: input.state,
      via: viaHost ? 'host' : 'command',
      reasonLength: reasonLen,
    });
    if (options.metrics) {
      options.metrics
        .gauge({ name: 'classrup_security_read_only', help: 'Relay read-only switch state.' })
        .set({}, nextState.readOnly.state === 'on' ? 1 : 0);
      options.metrics
        .gauge({ name: 'classrup_security_federation_enabled', help: 'Relay federation enabled state.' })
        .set({}, nextState.federation.state === 'on' ? 1 : 0);
      options.metrics
        .counter({
          name: 'classrup_security_containment_change_total',
          help: 'Containment switch changes.',
          labels: ['module', 'outcome'],
        })
        .inc({ module: 'F16.S03.M03', outcome: `${input.switch}:${input.state}:${viaHost ? 'host' : 'command'}` });
      options.metrics
        .histogram({
          name: 'classrup_security_containment_propagation_ms',
          help: 'Containment propagation duration in milliseconds.',
          labels: ['module'],
        })
        .observe({ module: 'F16.S03.M03' }, propagationMs);
    }

    return ok({
      switch: input.switch,
      state: input.state,
      changed,
      since,
      auditSeq,
      propagationMs,
    });
  };

  const getStatus: IncidentResponseService['getStatus'] = (scope, actor, input = {}) => {
    if (!hasAuthority(actor)) {
      return err(appError('FORBIDDEN', { params: { reason: 'relay_operator_or_admin_required' } }));
    }
    const existing = scope.repo(containmentStateRepo).get(STATE_RECORD_ID);
    const state = existing?.data ?? defaultContainmentState(clock.iso());
    return ok({
      readOnly: state.readOnly,
      federation: state.federation,
      signupFreeze: state.signupFreeze,
      writeQuarantine: state.writeQuarantine,
      lastPropagationCheck: state.lastPropagationCheck ?? null,
      ...(input.includeHistory === true ? { history: state.history.slice(-CONTAINMENT_HISTORY_LIMIT) } : {}),
    });
  };

  const reconcileHostLog: IncidentResponseService['reconcileHostLog'] = async (tx) => {
    if (!options.sentinelPort?.readPendingHostLog) return ok({ reconciled: 0 });
    const pending = await options.sentinelPort.readPendingHostLog();
    if (pending.length === 0) return ok({ reconciled: 0 });
    let reconciled = 0;
    const hostActor: Actor = { kind: 'system', id: 'host:local', roles: [] };
    for (const entry of pending) {
      const res = await setContainment(tx, hostActor, {
        switch: entry.switch,
        state: entry.state,
        reason: entry.reason,
        viaHost: true,
        osUser: entry.osUser,
      });
      if (!res.ok) return res;
      reconciled += 1;
    }
    if (options.sentinelPort.clearPendingHostLog) {
      await options.sentinelPort.clearPendingHostLog();
    }
    return ok({ reconciled });
  };

  const guardOperation: IncidentResponseService['guardOperation'] = (scope, request) => {
    const existing = scope.repo(containmentStateRepo).get(STATE_RECORD_ID);
    const state = existing?.data ?? defaultContainmentState(clock.iso());
    return evaluateContainmentGuard(
      {
        readOnly: state.readOnly,
        federation: state.federation,
        signupFreeze: state.signupFreeze,
        writeQuarantine: state.writeQuarantine,
      },
      request,
    );
  };

  return {
    setContainment,
    getStatus,
    reconcileHostLog,
    guardOperation,
  };
}

export interface IncidentResponseBundle {
  readonly service: IncidentResponseService;
  readonly commands: readonly [ReturnType<typeof defineCommand>];
  readonly queries: readonly [ReturnType<typeof defineQuery>];
}

export function createIncidentResponseBundle(
  options: IncidentResponseServiceOptions = {},
): IncidentResponseBundle {
  const service = createIncidentResponseService(options);

  const setContainmentCmd = defineCommand({
    name: 'security.containment.set',
    module: 'F16.S03.M03',
    capability: 'security.containment.set',
    input: containmentSetInputSchema,
    idempotent: true,
    surface: 'relay',
    handler: async (ctx, input) => service.setContainment(ctx.tx, ctx.actor, input),
  });

  const getContainmentStatusQuery = defineQuery({
    name: 'security.containment.get_status',
    module: 'F16.S03.M03',
    capability: 'security.containment.read',
    input: containmentGetStatusInputSchema,
    surface: 'relay',
    handler: async (ctx, input) => service.getStatus(ctx.tx, ctx.actor, input),
  });

  return {
    service,
    commands: [setContainmentCmd],
    queries: [getContainmentStatusQuery],
  };
}
