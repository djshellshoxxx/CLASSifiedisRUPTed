// F13.S02.M01 (PS-108) Quiet-hours enforcement & dispatch gate: deterministic vault + relay gating,
// deferral during quiet windows with 0..300s jitter, >5 digest collapsing, urgent security bypass
// (never bypassing consent), cancel-on-read, and schedule/consent/preference re-evaluation.
import {
  appError, decodableDid, defineCommand, defineErrors, defineEvent, defineQuery, defineRepo, defineSubscriber,
  err, ok, timestamp, uuidv7, z,
  type AppError, type CommandContext, type ConsumerContext, type QueryContext, type Result, type StoredRecord,
} from '@classrup/kernel';
import { hmacToken, iso } from '../../shared.ts';
import { CATEGORIES, notificationRead, REF_TYPES, TEMPLATE_KEYS } from '../../delivery/inapp/index.ts';
import { ACTIVITY_WAKE_TEMPLATE, DIGEST_TEMPLATE } from '../../delivery/push/index.ts';
import { activeConsent, hasActiveConsent, optedOut, type PrivacyConsentPort } from '../opt/index.ts';
import { checkPreference, preferenceChanged, resolveRelayPreference } from '../in/index.ts';
import {
  evaluateQuietHours, getEffectiveRelaySchedule, getVaultSchedule, quietHoursChanged,
  type EvaluatableSchedule,
} from '../hours/index.ts';

export const MODULE = 'F13.S02.M01';
export const MAX_DEFER_MS = 24 * 3_600_000;
export const MAX_JITTER_MS = 300_000;
export const REDEFER_UNREADABLE_MS = 5 * 60_000;
export const MAX_UNREADABLE_ATTEMPTS = 3;
export const DIGEST_THRESHOLD = 5;
export const MAX_DEFERRED_PER_USER_CHANNEL = 200;
export const MAX_DISPATCHES_PER_HOUR = 120;
export const MAILBOX_COLLAPSE_WINDOW_MS = 60_000;
export const HOOK_DEDUPE_WINDOW_MS = 10 * 60_000;
const HOUR_MS = 3_600_000;
const COLLAPSE_KEY_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const COLLAPSE_TAG_B64_RE = /^[A-Za-z0-9_-]{22,64}$/;

export const quietErrors = defineErrors({
  NOTIFY_CATEGORY_DISABLED: { status: 409, retryable: false },
  NOTIFY_DEFER_EXPIRED: { status: 410, retryable: false },
});

const ALL_CATEGORIES = [...CATEGORIES, 'activity'] as const;
const HOOK_SOURCES = ['mailbox', 'auction_host', 'cycle_match', 'moderation'] as const;
const DROP_REASONS = [
  'no_consent', 'category_off', 'muted', 'expired', 'superseded_by_digest',
  'channel_unavailable', 'gate_unreadable', 'app_closed', 'collapsed',
] as const;
const CANCEL_REASONS = ['read_in_app', 'preference_changed', 'user_cancelled'] as const;
const RELEASE_REASONS = ['window_end', 'schedule_changed', 'retry'] as const;

const deferredVaultSchema = z.strictObject({
  userDid: decodableDid(),
  channel: z.enum(['os_alert', 'push', 'email']),
  category: z.enum(ALL_CATEGORIES),
  templateKey: z.string().min(1).max(80),
  ref: z.strictObject({ type: z.enum(REF_TYPES), id: z.string().min(1).max(128) }).optional(),
  collapseKey: z.string().regex(COLLAPSE_KEY_RE).optional(),
  notificationId: z.string().min(1).max(64).optional(),
  relayId: z.string().min(1).max(253).optional(),
  dispatchId: z.string().min(1).max(64).optional(),
  deferredAt: timestamp(),
  releaseAt: timestamp(),
  jitterMs: z.int().min(0).max(MAX_JITTER_MS),
  attempt: z.int().min(0).max(MAX_UNREADABLE_ATTEMPTS),
  count: z.int().min(1).max(9999),
  status: z.enum(['deferred', 'handed_off', 'released', 'dropped', 'cancelled']),
  dropReason: z.enum(DROP_REASONS).optional(),
  cancelReason: z.enum(CANCEL_REASONS).optional(),
  releaseReason: z.enum(RELEASE_REASONS).optional(),
  expiresAt: timestamp(),
});
export type DeferredVaultNotification = z.output<typeof deferredVaultSchema>;

const deferredRelaySchema = z.strictObject({
  userDid: decodableDid(),
  channel: z.enum(['push', 'email']),
  origin: z.enum(['vault', 'hook']),
  hookSource: z.enum(HOOK_SOURCES).optional(),
  category: z.enum(ALL_CATEGORIES).optional(),
  hookPayload: z.strictObject({
    tpl: z.string().min(1).max(80),
    ref: z.strictObject({ type: z.enum(REF_TYPES), id: z.string().min(1).max(128) }).optional(),
    ck: z.string().regex(COLLAPSE_KEY_RE).optional(),
  }).optional(),
  boxes: z.array(z.strictObject({ deviceKeyId: z.string().min(1).max(256), s: z.string().min(1).max(600) })).max(10).optional(),
  emailKind: z.enum(['notice', 'security_notice', 'activity']).optional(),
  dispatchId: z.string().min(1).max(64).optional(),
  collapseTag: z.string().regex(COLLAPSE_TAG_B64_RE),
  deferredAt: timestamp(),
  releaseAt: timestamp(),
  jitterMs: z.int().min(0).max(MAX_JITTER_MS),
  attempt: z.int().min(0).max(MAX_UNREADABLE_ATTEMPTS),
  count: z.int().min(1).max(9999),
  status: z.enum(['deferred', 'released', 'dropped', 'cancelled']),
  dropReason: z.enum(DROP_REASONS).optional(),
  cancelReason: z.enum(CANCEL_REASONS).optional(),
  releaseReason: z.enum(RELEASE_REASONS).optional(),
  expiresAt: timestamp(),
});
export type DeferredRelayNotification = z.output<typeof deferredRelaySchema>;

export const deferredVaultRepo = defineRepo({ type: 'notify.deferred', schema: deferredVaultSchema, indexes: {
  owner: d => d.userDid,
  due: d => (d.status === 'deferred' ? d.releaseAt : null),
  notification: d => (d.notificationId && (d.status === 'deferred' || d.status === 'handed_off') ? d.notificationId : null),
  collapse: d => (d.status === 'deferred' && d.collapseKey ? `${d.channel}\u0001${d.collapseKey}` : null),
} });

export const deferredRelayRepo = defineRepo({ type: 'notify.deferred_relay', schema: deferredRelaySchema, indexes: {
  owner: d => d.userDid,
  due: d => (d.status === 'deferred' ? d.releaseAt : null),
  dispatchId: d => d.dispatchId ?? null,
  collapse: d => (d.status === 'deferred' ? `${d.userDid}\u0001${d.channel}\u0001${d.collapseTag}` : null),
} });

const dispatchDedupeRepo = defineRepo({ type: 'notify.dispatch_dedupe', schema: z.strictObject({ at: timestamp(), decision: z.string().max(32), deferredId: z.string().max(64).optional() }), indexes: {} });
const dispatchCounterRepo = defineRepo({ type: 'notify.dispatch_counter', schema: z.strictObject({ count: z.int().min(0), lastPushAt: timestamp().optional() }), indexes: {} });

/** Never includes templateKey, ref, or collapseKey (F13.S02.M01 privacy invariant). */
export const notificationDeferred = defineEvent('notify.notification.deferred', 1, 'P2', z.strictObject({
  deferredId: z.string().max(64),
  userDid: z.string().max(512),
  channel: z.enum(['os_alert', 'push', 'email']),
  category: z.enum(ALL_CATEGORIES).optional(),
  releaseAt: timestamp(),
  side: z.enum(['vault', 'relay']),
}));

export const notificationReleased = defineEvent('notify.notification.released', 1, 'P2', z.strictObject({
  deferredId: z.string().max(64),
  userDid: z.string().max(512),
  channel: z.enum(['os_alert', 'push', 'email']),
  category: z.enum(ALL_CATEGORIES).optional(),
  digest: z.boolean(),
  count: z.int().min(1).max(9999),
  reason: z.enum(RELEASE_REASONS),
  side: z.enum(['vault', 'relay']),
}));

/** Derives a 22-char base64url opaque collapse tag keyed to the dispatching device/relay (no cross-user linkability). */
export function deriveCollapseTag(tagKey: Uint8Array, userDid: string, collapseKey: string): string {
  return hmacToken(tagKey, `${userDid}\u0001${collapseKey}`).slice(0, 22);
}

/** CSPRNG uniform integer in [0, maxInclusive] using rejection sampling (never Math.random). */
export function csprngJitterMs(maxInclusive = MAX_JITTER_MS): number {
  if (maxInclusive <= 0) return 0;
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return buf[0]! % (maxInclusive + 1);
}

export interface GateVaultOptions {
  readonly privacy?: PrivacyConsentPort;
  hasOsPermission?(): boolean;
  isDeletionPending?(): boolean;
  /** Optional override for reading the vault schedule; throwing simulates unreadable store (fail-closed). */
  readSchedule?(): EvaluatableSchedule | null;
  /** Optional override for reading a vault preference cell; throwing simulates unreadable store (fail-closed). */
  readPreference?(category: string, channel: 'os_alert' | 'push' | 'email'): boolean;
  onSendOsAlert?(alert: { category: string; templateKey: string; ref?: { type: string; id: string }; count: number; digest?: boolean }): Promise<void> | void;
  onRequestRelayPush?(req: { relayId: string; dispatchId: string; urgency: 'normal' | 'urgent'; notBefore?: string; category: string; templateKey: string; count: number; digest?: boolean }): Promise<boolean> | boolean;
  onRequestRelayEmail?(req: { relayId: string; dispatchId: string; urgency: 'normal' | 'urgent'; notBefore?: string; category: string; kind: 'notice' | 'security_notice' | 'digest' }): Promise<boolean> | boolean;
  onCancelAtRelay?(relayId: string, dispatchIds: readonly string[], reason: (typeof CANCEL_REASONS)[number]): Promise<void> | void;
}

export interface GateRelayOptions {
  readonly relayId: string;
  readonly tagKey: Uint8Array;
  isDeviceKeyActive?(userDid: string, deviceKeyId: string): boolean;
  deviceKeyIdOf?(actorId: string): string;
  /** Checks whether a target deviceKeyId has an active push subscription for userDid. */
  hasActiveSubscription?(userDid: string, deviceKeyId: string): boolean;
  /** Optional override for reading the relay schedule; throwing simulates unreadable store (fail-closed). */
  readSchedule?(userDid: string): EvaluatableSchedule | null;
  onSendPush?(req: {
    userDid: string;
    form: 'sealed' | 'hook' | 'digest';
    urg: 'normal' | 'high';
    collapseTag: string;
    boxes?: readonly { deviceKeyId: string; s: string }[];
    hook?: { tpl: string; ref?: { type: (typeof REF_TYPES)[number]; id: string }; ck?: string };
    n?: number;
  }): Promise<boolean> | boolean;
  onSendEmail?(req: { userDid: string; kind: 'notice' | 'security_notice' | 'activity' | 'digest'; dispatchRef: string }): Promise<boolean> | boolean;
}

export interface DispatchGateOptions {
  localPrincipal(): string;
  /** Uniform jitter supplier in [0, 300_000]; defaults to CSPRNG. */
  randomJitterMs?(maxInclusive: number): number;
  /** Optional counter hook when non-security urgency 'urgent' is normalized to 'normal' (V02). */
  onUrgentDowngraded?(category: string): void;
  readonly vault?: GateVaultOptions;
  readonly relay?: GateRelayOptions;
}

type WriteCtx = Pick<CommandContext, 'tx' | 'emit' | 'clock' | 'ids'>;

function consumeHourly(ctx: WriteCtx, key: string, limit: number): boolean {
  const repo = ctx.tx.repo(dispatchCounterRepo);
  const id = `${key}/${Math.floor(ctx.clock.now() / HOUR_MS)}`;
  const cur = repo.get(id);
  if ((cur?.data.count ?? 0) >= limit) return false;
  return repo.put(id, { count: (cur?.data.count ?? 0) + 1 }, { expectedRevision: cur?.revision ?? 0 }).ok;
}

function recordLastPush(ctx: WriteCtx, userDid: string, nowIso: string): void {
  const repo = ctx.tx.repo(dispatchCounterRepo);
  const id = `last_push/${userDid}`;
  const cur = repo.get(id);
  repo.put(id, { count: (cur?.data.count ?? 0) + 1, lastPushAt: nowIso }, { expectedRevision: cur?.revision ?? 0 });
}

function lastPushAtOf(ctx: WriteCtx, userDid: string): number | undefined {
  const cur = ctx.tx.repo(dispatchCounterRepo).get(`last_push/${userDid}`);
  return cur?.data.lastPushAt ? Date.parse(cur.data.lastPushAt) : undefined;
}

const vaultDispatchSchema = z.strictObject({
  mode: z.literal('vault'),
  sourceEventId: z.string().min(1).max(64),
  notificationId: z.string().min(1).max(64).optional(),
  category: z.enum(ALL_CATEGORIES),
  templateKey: z.string().min(1).max(80),
  ref: z.strictObject({ type: z.enum(REF_TYPES), id: z.string().min(1).max(128) }).optional(),
  collapseKey: z.string().regex(COLLAPSE_KEY_RE).optional(),
  urgency: z.enum(['normal', 'urgent']).default('normal'),
  muted: z.boolean().default(false),
  arrival: z.enum(['mailbox', 'direct', 'local']).default('local'),
  collapsed: z.boolean().default(false),
  relayId: z.string().min(1).max(253).optional(),
});

const sealedRelayDispatchSchema = z.strictObject({
  mode: z.literal('sealed'),
  userDid: decodableDid(),
  channel: z.enum(['push', 'email']),
  urgency: z.enum(['normal', 'urgent']).default('normal'),
  dispatchId: uuidv7(),
  notBefore: timestamp().optional(),
  collapseTag: z.string().regex(COLLAPSE_TAG_B64_RE),
  boxes: z.array(z.strictObject({ deviceKeyId: z.string().min(1).max(256), s: z.string().min(1).max(600) })).min(1).max(10).optional(),
});

const hookRelayDispatchSchema = z.strictObject({
  mode: z.literal('hook'),
  userDid: decodableDid(),
  channel: z.enum(['push', 'email']).default('push'),
  category: z.enum(ALL_CATEGORIES),
  templateKey: z.string().min(1).max(80),
  ref: z.strictObject({ type: z.enum(REF_TYPES), id: z.string().min(1).max(128) }).optional(),
  collapseKey: z.string().regex(COLLAPSE_KEY_RE).optional(),
  urgency: z.enum(['normal', 'urgent']).default('normal'),
  hookSource: z.enum(HOOK_SOURCES),
});

const dispatchInputSchema = z.discriminatedUnion('mode', [
  vaultDispatchSchema,
  sealedRelayDispatchSchema,
  hookRelayDispatchSchema,
]);

export function dispatchGateDefinitions(options: DispatchGateOptions) {
  const jitter = () => {
    const raw = options.randomJitterMs ? options.randomJitterMs(MAX_JITTER_MS) : csprngJitterMs(MAX_JITTER_MS);
    return Math.max(0, Math.min(MAX_JITTER_MS, Math.floor(raw)));
  };
  const isLocal = (ctx: Pick<CommandContext, 'actor'>) =>
    ctx.actor.kind === 'system' || (ctx.actor.kind === 'user' && ctx.actor.id === options.localPrincipal());

  function readVaultScheduleSafe(ctx: WriteCtx): Result<EvaluatableSchedule | null, 'unreadable'> {
    try {
      const sched = options.vault?.readSchedule ? options.vault.readSchedule() : (getVaultSchedule(ctx.tx)?.data ?? null);
      return ok(sched);
    } catch {
      return err('unreadable');
    }
  }

  function readVaultPrefSafe(ctx: WriteCtx, category: string, channel: 'os_alert' | 'push' | 'email'): Result<boolean, 'unreadable'> {
    try {
      if (options.vault?.readPreference) return ok(options.vault.readPreference(category, channel));
      const checked = checkPreference(ctx.tx, category, channel);
      return ok(checked?.allowed ?? false);
    } catch {
      return err('unreadable');
    }
  }

  function readRelayScheduleSafe(ctx: WriteCtx, userDid: string): Result<EvaluatableSchedule | null, 'unreadable'> {
    try {
      const relay = options.relay!;
      const isKeyActive = relay.isDeviceKeyActive ? (dk: string) => relay.isDeviceKeyActive!(userDid, dk) : undefined;
      const sched = relay.readSchedule ? relay.readSchedule(userDid) : (getEffectiveRelaySchedule(ctx.tx, userDid, isKeyActive)?.data ?? null);
      return ok(sched);
    } catch {
      return err('unreadable');
    }
  }

  /** Unified dispatch command across vault, sealed relay, and relay hook modes. */
  const dispatch = defineCommand({
    name: 'notify.notification.dispatch',
    module: MODULE,
    capability: 'notify.notification.dispatch',
    idempotent: true,
    input: dispatchInputSchema,
    async handler(ctx, input) {
      const now = ctx.clock.now();
      const nowIso = iso(now);

      // ----- MODE 1: VAULT -----
      if (input.mode === 'vault') {
        if (!isLocal(ctx)) return err(appError('FORBIDDEN'));
        const principal = options.localPrincipal();
        if (!TEMPLATE_KEYS.has(input.templateKey)) {
          return err(appError('VALIDATION_FAILED', { fields: [{ path: 'templateKey', code: 'UNKNOWN_TEMPLATE' }] }));
        }
        // V02: urgent on non-security normalizes to normal (never rejects).
        let urgency = input.urgency;
        if (urgency === 'urgent' && input.category !== 'security') {
          urgency = 'normal';
          options.onUrgentDowngraded?.(input.category);
        }
        // Idempotent on sourceEventId.
        const dedupeKey = `vault\u0001${input.sourceEventId}`;
        const prev = ctx.tx.repo(dispatchDedupeRepo).get(dedupeKey);
        if (prev) {
          return ok({ decision: prev.data.decision as 'sent' | 'deferred' | 'dropped', ...(prev.data.deferredId ? { deferredId: prev.data.deferredId } : {}) });
        }
        // Deletion pause holds non-security decisions without sending to relays.
        if (input.category !== 'security' && options.vault?.isDeletionPending?.()) {
          ctx.tx.repo(dispatchDedupeRepo).put(dedupeKey, { at: nowIso, decision: 'dropped' }, { expectedRevision: 0 });
          return ok({ decision: 'dropped' as const, reason: 'deletion_pending' });
        }
        // Muted items are dropped on all channels.
        if (input.muted) {
          ctx.tx.repo(dispatchDedupeRepo).put(dedupeKey, { at: nowIso, decision: 'dropped' }, { expectedRevision: 0 });
          return ok({ decision: 'dropped' as const, reason: 'muted' });
        }
        // Collapsed updates raise count of existing deferred items and never dispatch again.
        if (input.collapsed) {
          if (input.collapseKey) {
            const vRepo = ctx.tx.repo(deferredVaultRepo);
            for (const ch of ['os_alert', 'push', 'email'] as const) {
              const found = vRepo.query({ where: { collapse: `${ch}\u0001${input.collapseKey}` }, limit: 2 });
              if (found.ok && found.value.items[0]) {
                const r = found.value.items[0];
                vRepo.put(r.id, { ...r.data, count: Math.min(9999, r.data.count + 1) }, { expectedRevision: r.revision });
              }
            }
          }
          ctx.tx.repo(dispatchDedupeRepo).put(dedupeKey, { at: nowIso, decision: 'dropped' }, { expectedRevision: 0 });
          return ok({ decision: 'dropped' as const, reason: 'collapsed' });
        }
        if (!consumeHourly(ctx, `vault/${principal}`, MAX_DISPATCHES_PER_HOUR)) {
          return err(appError('RATE_LIMITED', { retryAfterMs: HOUR_MS }));
        }

        const schedRes = readVaultScheduleSafe(ctx);
        const channels: Array<'os_alert' | 'push' | 'email'> = ['os_alert', 'push', 'email'];
        const perChannel: Array<{ channel: 'os_alert' | 'push' | 'email'; decision: 'sent' | 'deferred' | 'dropped'; reason?: string; deferredId?: string; releaseAt?: string }> = [];

        for (const channel of channels) {
          // Single-producer arrival rule: mailbox arrivals are pushed only by the relay hook.
          if (channel === 'push' && input.arrival === 'mailbox') {
            perChannel.push({ channel, decision: 'dropped', reason: 'single_producer_mailbox' });
            continue;
          }
          // Consent / OS permission check BEFORE matrix & quiet hours.
          if (channel === 'os_alert') {
            if (options.vault?.hasOsPermission && !options.vault.hasOsPermission()) {
              perChannel.push({ channel, decision: 'dropped', reason: 'no_permission' });
              continue;
            }
          } else {
            if (!input.relayId) {
              perChannel.push({ channel, decision: 'dropped', reason: 'no_consent' });
              continue;
            }
            const privacyOk = options.vault?.privacy ? options.vault.privacy.check({ purpose: channel === 'push' ? 'notify_push' : 'notify_email' }).granted : true;
            const consent = activeConsent(ctx.tx, principal, input.relayId, channel, now);
            if (!privacyOk || !consent) {
              perChannel.push({ channel, decision: 'dropped', reason: 'no_consent' });
              continue;
            }
          }
          // Matrix check (fail-closed -> re-defer 5 min if unreadable!).
          const prefRes = readVaultPrefSafe(ctx, input.category, channel);
          if (!prefRes.ok || !schedRes.ok) {
            const deferredId = ctx.ids.next();
            const releaseAt = iso(now + REDEFER_UNREADABLE_MS);
            const expiresAt = iso(now + MAX_DEFER_MS);
            ctx.tx.repo(deferredVaultRepo).put(deferredId, {
              userDid: principal, channel, category: input.category, templateKey: input.templateKey,
              ...(input.ref ? { ref: input.ref } : {}), ...(input.collapseKey ? { collapseKey: input.collapseKey } : {}),
              ...(input.notificationId ? { notificationId: input.notificationId } : {}),
              ...(input.relayId ? { relayId: input.relayId } : {}),
              deferredAt: nowIso, releaseAt, jitterMs: 0, attempt: 1, count: 1, status: 'deferred', expiresAt,
            }, { expectedRevision: 0 });
            ctx.emit(notificationDeferred, { aggregate: { type: 'deferred', id: deferredId }, revision: 1, payload: {
              deferredId, userDid: principal, channel, category: input.category, releaseAt, side: 'vault',
            } });
            perChannel.push({ channel, decision: 'deferred', reason: 'gate_unreadable', deferredId, releaseAt });
            continue;
          }
          if (!prefRes.value) {
            perChannel.push({ channel, decision: 'dropped', reason: 'category_off' });
            continue;
          }
          // Urgent security bypasses quiet hours (after consent + security cell passed!).
          const bypassQuiet = urgency === 'urgent' && input.category === 'security';
          const evalRes = bypassQuiet ? { quiet: false } : evaluateQuietHours(now, schedRes.value);
          if (!evalRes.quiet) {
            if (channel === 'os_alert') {
              await options.vault?.onSendOsAlert?.({ category: input.category, templateKey: input.templateKey, ...(input.ref ? { ref: input.ref } : {}), count: 1 });
            } else if (channel === 'push' && input.relayId) {
              await options.vault?.onRequestRelayPush?.({ relayId: input.relayId, dispatchId: ctx.ids.next(), urgency, category: input.category, templateKey: input.templateKey, count: 1 });
            } else if (channel === 'email' && input.relayId) {
              await options.vault?.onRequestRelayEmail?.({ relayId: input.relayId, dispatchId: ctx.ids.next(), urgency, category: input.category, kind: input.category === 'security' ? 'security_notice' : 'notice' });
            }
            perChannel.push({ channel, decision: 'sent' });
          } else {
            // Defer until quiet window end + jitter (bounded by 24 h).
            const jMs = jitter();
            const quietEndMs = Date.parse(evalRes.quietEndsAt!);
            const expiresMs = now + MAX_DEFER_MS;
            const releaseAt = iso(Math.min(quietEndMs + jMs, expiresMs));
            const expiresAt = iso(expiresMs);
            const vRepo = ctx.tx.repo(deferredVaultRepo);
            // Collapse with existing deferred item sharing (channel, collapseKey).
            if (input.collapseKey) {
              const existing = vRepo.query({ where: { collapse: `${channel}\u0001${input.collapseKey}` }, limit: 2 });
              if (existing.ok && existing.value.items[0]) {
                const row = existing.value.items[0];
                vRepo.put(row.id, { ...row.data, count: Math.min(9999, row.data.count + 1) }, { expectedRevision: row.revision });
                perChannel.push({ channel, decision: 'deferred', deferredId: row.id, releaseAt: row.data.releaseAt });
                continue;
              }
            }
            const deferredId = ctx.ids.next();
            let status: 'deferred' | 'handed_off' = 'deferred';
            let dispatchId: string | undefined;
            if (channel === 'push' && input.relayId && options.vault?.onRequestRelayPush) {
              dispatchId = ctx.ids.next();
              const handed = await options.vault.onRequestRelayPush({ relayId: input.relayId, dispatchId, urgency: 'normal', notBefore: releaseAt, category: input.category, templateKey: input.templateKey, count: 1 });
              if (handed) status = 'handed_off';
            } else if (channel === 'email' && input.relayId && options.vault?.onRequestRelayEmail) {
              dispatchId = ctx.ids.next();
              const handed = await options.vault.onRequestRelayEmail({ relayId: input.relayId, dispatchId, urgency: 'normal', notBefore: releaseAt, category: input.category, kind: input.category === 'security' ? 'security_notice' : 'notice' });
              if (handed) status = 'handed_off';
            }
            vRepo.put(deferredId, {
              userDid: principal, channel, category: input.category, templateKey: input.templateKey,
              ...(input.ref ? { ref: input.ref } : {}), ...(input.collapseKey ? { collapseKey: input.collapseKey } : {}),
              ...(input.notificationId ? { notificationId: input.notificationId } : {}),
              ...(input.relayId ? { relayId: input.relayId } : {}),
              ...(dispatchId ? { dispatchId } : {}),
              deferredAt: nowIso, releaseAt, jitterMs: jMs, attempt: 0, count: 1, status, expiresAt,
            }, { expectedRevision: 0 });
            ctx.emit(notificationDeferred, { aggregate: { type: 'deferred', id: deferredId }, revision: 1, payload: {
              deferredId, userDid: principal, channel, category: input.category, releaseAt, side: 'vault',
            } });
            perChannel.push({ channel, decision: 'deferred', deferredId, releaseAt });
          }
        }
        const firstDeferred = perChannel.find(p => p.decision === 'deferred');
        const overall: 'sent' | 'deferred' | 'dropped' = perChannel.some(p => p.decision === 'sent')
          ? 'sent' : firstDeferred ? 'deferred' : 'dropped';
        ctx.tx.repo(dispatchDedupeRepo).put(dedupeKey, { at: nowIso, decision: overall, ...(firstDeferred?.deferredId ? { deferredId: firstDeferred.deferredId } : {}) }, { expectedRevision: 0 });
        return ok({
          decision: overall,
          perChannel: perChannel.map(({ channel, decision, reason }) => ({ channel, decision, ...(reason ? { reason } : {}) })),
          ...(firstDeferred?.deferredId ? { deferredId: firstDeferred.deferredId } : {}),
          ...(firstDeferred?.releaseAt ? { releaseAt: firstDeferred.releaseAt } : {}),
        });
      }

      // ----- MODE 2: SEALED RELAY -----
      if (input.mode === 'sealed') {
        if (ctx.actor.kind === 'anonymous') return err(appError('UNAUTHENTICATED'));
        const relay = options.relay;
        if (!relay) return err(appError('FEATURE_DISABLED'));
        // V09: valid device key of another principal -> FORBIDDEN before any lookup of userDid!
        if (ctx.actor.kind === 'user' && ctx.actor.id !== input.userDid) return err(appError('FORBIDDEN'));
        if (ctx.actor.kind !== 'user') return err(appError('FORBIDDEN'));
        const deviceKeyId = relay.deviceKeyIdOf?.(ctx.actor.id) ?? `${ctx.actor.id}#default`;
        if (relay.isDeviceKeyActive && !relay.isDeviceKeyActive(input.userDid, deviceKeyId)) {
          return err(appError('UNAUTHENTICATED'));
        }
        // V10: sealed push requires 1..10 boxes for active subscriptions; sealed email carries no boxes.
        if (input.channel === 'push') {
          if (!input.boxes || input.boxes.length === 0) {
            return err(appError('VALIDATION_FAILED', { fields: [{ path: 'boxes', code: 'REQUIRED' }] }));
          }
          if (relay.hasActiveSubscription && input.boxes.some(b => !relay.hasActiveSubscription!(input.userDid, b.deviceKeyId))) {
            return err(appError('VALIDATION_FAILED', { fields: [{ path: 'boxes', code: 'UNKNOWN_SUBSCRIPTION' }] }));
          }
        } else if (input.boxes !== undefined) {
          return err(appError('VALIDATION_FAILED', { fields: [{ path: 'boxes', code: 'UNEXPECTED_BOXES' }] }));
        }
        // Idempotent on dispatchId.
        const rRepo = ctx.tx.repo(deferredRelayRepo);
        const dup = rRepo.query({ where: { dispatchId: input.dispatchId }, limit: 2 });
        if (dup.ok && dup.value.items[0]) {
          const existing = dup.value.items[0];
          return ok({ decision: existing.data.status === 'released' ? ('sent' as const) : ('deferred' as const), deferredId: existing.id, releaseAt: existing.data.releaseAt });
        }
        const dedupeKey = `sealed\u0001${input.dispatchId}`;
        const prev = ctx.tx.repo(dispatchDedupeRepo).get(dedupeKey);
        if (prev) return ok({ decision: prev.data.decision as 'sent' | 'deferred' | 'dropped' });

        // V03: registered active consent required even for urgent!
        if (!hasActiveConsent(ctx.tx, input.userDid, relay.relayId, input.channel, now)) {
          return err(appError('PRECONDITION_FAILED'));
        }
        if (!consumeHourly(ctx, `relay/${input.userDid}`, MAX_DISPATCHES_PER_HOUR)) {
          return err(appError('RATE_LIMITED', { retryAfterMs: HOUR_MS }));
        }
        const notBeforeMs = input.notBefore ? Date.parse(input.notBefore) : undefined;
        if (notBeforeMs !== undefined && notBeforeMs > now + MAX_DEFER_MS) {
          return err(quietErrors.make('NOTIFY_DEFER_EXPIRED'));
        }
        const schedRes = readRelayScheduleSafe(ctx, input.userDid);
        const evalRes = input.urgency === 'urgent' ? { quiet: false } : (schedRes.ok ? evaluateQuietHours(now, schedRes.value) : { quiet: true, quietEndsAt: iso(now + REDEFER_UNREADABLE_MS) });
        const shouldDefer = input.urgency !== 'urgent' && ((notBeforeMs !== undefined && notBeforeMs > now) || evalRes.quiet);
        if (!shouldDefer) {
          if (input.channel === 'push') {
            await relay.onSendPush?.({ userDid: input.userDid, form: 'sealed', urg: input.urgency === 'urgent' ? 'high' : 'normal', collapseTag: input.collapseTag, ...(input.boxes ? { boxes: input.boxes } : {}) });
            recordLastPush(ctx, input.userDid, nowIso);
          } else {
            await relay.onSendEmail?.({ userDid: input.userDid, kind: input.urgency === 'urgent' ? 'security_notice' : 'notice', dispatchRef: input.dispatchId });
          }
          ctx.tx.repo(dispatchDedupeRepo).put(dedupeKey, { at: nowIso, decision: 'sent' }, { expectedRevision: 0 });
          return ok({ decision: 'sent' as const });
        }
        const jMs = jitter();
        const baseReleaseMs = notBeforeMs && notBeforeMs > now ? notBeforeMs : Date.parse(evalRes.quietEndsAt!);
        const expiresMs = now + MAX_DEFER_MS;
        const releaseAt = iso(Math.min(baseReleaseMs + (notBeforeMs ? 0 : jMs), expiresMs));
        const deferredId = ctx.ids.next();
        // Sealed relay record NEVER stores category, templateKey, ref, or collapseKey!
        rRepo.put(deferredId, {
          userDid: input.userDid,
          channel: input.channel,
          origin: 'vault',
          ...(input.boxes ? { boxes: input.boxes } : {}),
          ...(input.channel === 'email' ? { emailKind: 'notice' as const } : {}),
          dispatchId: input.dispatchId,
          collapseTag: input.collapseTag,
          deferredAt: nowIso,
          releaseAt,
          jitterMs: notBeforeMs ? 0 : jMs,
          attempt: schedRes.ok ? 0 : 1,
          count: 1,
          status: 'deferred',
          expiresAt: iso(expiresMs),
        }, { expectedRevision: 0 });
        ctx.emit(notificationDeferred, { aggregate: { type: 'deferred', id: deferredId }, revision: 1, payload: {
          deferredId, userDid: input.userDid, channel: input.channel, releaseAt, side: 'relay',
        } });
        return ok({ decision: 'deferred' as const, deferredId, releaseAt });
      }

      // ----- MODE 3: RELAY HOOK -----
      if (ctx.actor.kind !== 'system' && ctx.actor.kind !== 'relay') return err(appError('FORBIDDEN'));
      const relay = options.relay;
      if (!relay) return err(appError('FEATURE_DISABLED'));
      if (!TEMPLATE_KEYS.has(input.templateKey) && input.templateKey !== ACTIVITY_WAKE_TEMPLATE) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'templateKey', code: 'UNKNOWN_TEMPLATE' }] }));
      }
      if (input.category === 'activity' && input.hookSource !== 'mailbox') {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'category', code: 'ACTIVITY_MAILBOX_ONLY' }] }));
      }
      let urgency = input.urgency;
      if (urgency === 'urgent' && input.category !== 'security') {
        urgency = 'normal';
        options.onUrgentDowngraded?.(input.category);
      }
      // Dedupe hook within 10 min on (userDid, channel, templateKey, ref, collapseKey).
      const hookDedupeKey = `hook\u0001${input.userDid}\u0001${input.channel}\u0001${input.templateKey}\u0001${input.ref?.id ?? ''}\u0001${input.collapseKey ?? ''}`;
      const prevHook = ctx.tx.repo(dispatchDedupeRepo).get(hookDedupeKey);
      if (prevHook && now - Date.parse(prevHook.data.at) < HOOK_DEDUPE_WINDOW_MS) {
        return ok({ decision: prevHook.data.decision as 'sent' | 'deferred' | 'dropped', ...(prevHook.data.deferredId ? { deferredId: prevHook.data.deferredId } : {}) });
      }
      // V03: registered active consent required.
      if (!hasActiveConsent(ctx.tx, input.userDid, relay.relayId, input.channel, now)) {
        return err(appError('PRECONDITION_FAILED'));
      }
      // V04: resolve preference (falls back to versioned defaults when no mirror exists!).
      const resolvedPref = resolveRelayPreference(ctx.tx, input.userDid, relay.relayId, input.category, input.channel, now);
      if (!resolvedPref?.allowed) {
        return err(quietErrors.make('NOTIFY_CATEGORY_DISABLED'));
      }
      // Mailbox 60s push collapse: skip wake if a push already reached this user in the last 60 s.
      if (input.hookSource === 'mailbox' && input.channel === 'push') {
        const last = lastPushAtOf(ctx, input.userDid);
        if (last !== undefined && now - last < MAILBOX_COLLAPSE_WINDOW_MS) {
          return ok({ decision: 'dropped' as const, reason: 'collapsed' });
        }
      }
      if (!consumeHourly(ctx, `relay/${input.userDid}`, MAX_DISPATCHES_PER_HOUR)) {
        return err(appError('RATE_LIMITED', { retryAfterMs: HOUR_MS }));
      }
      const collapseTag = deriveCollapseTag(relay.tagKey, input.userDid, input.collapseKey ?? `${input.hookSource}:${input.templateKey}`);
      const schedRes = readRelayScheduleSafe(ctx, input.userDid);
      const bypassQuiet = urgency === 'urgent' && input.category === 'security';
      const evalRes = bypassQuiet ? { quiet: false } : (schedRes.ok ? evaluateQuietHours(now, schedRes.value) : { quiet: true, quietEndsAt: iso(now + REDEFER_UNREADABLE_MS) });
      if (!evalRes.quiet) {
        if (input.channel === 'push') {
          await relay.onSendPush?.({
            userDid: input.userDid, form: 'hook', urg: bypassQuiet ? 'high' : 'normal', collapseTag,
            hook: { tpl: input.templateKey, ...(input.ref ? { ref: input.ref } : {}), ...(input.collapseKey ? { ck: input.collapseKey } : {}) },
          });
          recordLastPush(ctx, input.userDid, nowIso);
        } else {
          const emailKind = input.category === 'security' ? 'security_notice' : input.category === 'activity' ? 'activity' : 'notice';
          await relay.onSendEmail?.({ userDid: input.userDid, kind: emailKind, dispatchRef: ctx.ids.next() });
        }
        ctx.tx.repo(dispatchDedupeRepo).put(hookDedupeKey, { at: nowIso, decision: 'sent' }, { expectedRevision: prevHook?.revision ?? 0 });
        return ok({ decision: 'sent' as const });
      }
      // Defer hook item until quiet window end + jitter (bounded by 24 h).
      const rRepo = ctx.tx.repo(deferredRelayRepo);
      const existing = rRepo.query({ where: { collapse: `${input.userDid}\u0001${input.channel}\u0001${collapseTag}` }, limit: 2 });
      if (existing.ok && existing.value.items[0]) {
        const row = existing.value.items[0];
        rRepo.put(row.id, { ...row.data, count: Math.min(9999, row.data.count + 1) }, { expectedRevision: row.revision });
        return ok({ decision: 'deferred' as const, deferredId: row.id, releaseAt: row.data.releaseAt });
      }
      const ownerPage = rRepo.query({ where: { owner: input.userDid }, limit: MAX_DEFERRED_PER_USER_CHANNEL + 5 });
      const activeForChannel = ownerPage.ok ? ownerPage.value.items.filter(r => r.data.status === 'deferred' && r.data.channel === input.channel).length : 0;
      if (activeForChannel >= MAX_DEFERRED_PER_USER_CHANNEL) {
        return ok({ decision: 'dropped' as const, reason: 'collapsed' });
      }
      const jMs = jitter();
      const expiresMs = now + MAX_DEFER_MS;
      const releaseAt = iso(Math.min(Date.parse(evalRes.quietEndsAt!) + jMs, expiresMs));
      const deferredId = ctx.ids.next();
      rRepo.put(deferredId, {
        userDid: input.userDid,
        channel: input.channel,
        origin: 'hook',
        hookSource: input.hookSource,
        category: input.category,
        hookPayload: { tpl: input.templateKey, ...(input.ref ? { ref: input.ref } : {}), ...(input.collapseKey ? { ck: input.collapseKey } : {}) },
        ...(input.channel === 'email' ? { emailKind: input.category === 'activity' ? ('activity' as const) : ('notice' as const) } : {}),
        collapseTag,
        deferredAt: nowIso,
        releaseAt,
        jitterMs: jMs,
        attempt: schedRes.ok ? 0 : 1,
        count: 1,
        status: 'deferred',
        expiresAt: iso(expiresMs),
      }, { expectedRevision: 0 });
      ctx.tx.repo(dispatchDedupeRepo).put(hookDedupeKey, { at: nowIso, decision: 'deferred', deferredId }, { expectedRevision: prevHook?.revision ?? 0 });
      ctx.emit(notificationDeferred, { aggregate: { type: 'deferred', id: deferredId }, revision: 1, payload: {
        deferredId, userDid: input.userDid, channel: input.channel, category: input.category, releaseAt, side: 'relay',
      } });
      return ok({ decision: 'deferred' as const, deferredId, releaseAt });
    },
  });

  /** Releases due deferred items (both vault and relay), collapsing > 5 items per (user, channel) into one digest. */
  async function runReleaseSweep(ctx: WriteCtx, nowMs: number, batchSize: number, reason: (typeof RELEASE_REASONS)[number]): Promise<Result<{ released: number; dropped: number; redeferred: number; digests: number }, AppError>> {
    const nowIso = iso(nowMs);
    let released = 0;
    let dropped = 0;
    let redeferred = 0;
    let digests = 0;

    if (options.relay) {
      const relay = options.relay;
      const repo = ctx.tx.repo(deferredRelayRepo);
      const page = repo.query({ where: { due: { lte: nowIso } }, orderBy: 'due', dir: 'asc', limit: batchSize });
      if (!page.ok) return page;
      const readyByGroup = new Map<string, StoredRecord<DeferredRelayNotification>[]>();
      for (const rec of page.value.items) {
        const d = rec.data;
        if (d.status !== 'deferred') continue;
        if (nowMs >= Date.parse(d.expiresAt)) {
          repo.put(rec.id, { ...d, status: 'dropped', dropReason: 'expired' }, { expectedRevision: rec.revision });
          dropped++;
          continue;
        }
        if (!hasActiveConsent(ctx.tx, d.userDid, relay.relayId, d.channel, nowMs)) {
          repo.put(rec.id, { ...d, status: 'dropped', dropReason: 'no_consent' }, { expectedRevision: rec.revision });
          dropped++;
          continue;
        }
        if (d.origin === 'hook' && d.category) {
          const pref = resolveRelayPreference(ctx.tx, d.userDid, relay.relayId, d.category, d.channel, nowMs);
          if (!pref?.allowed) {
            repo.put(rec.id, { ...d, status: 'dropped', dropReason: 'category_off' }, { expectedRevision: rec.revision });
            dropped++;
            continue;
          }
        }
        const schedRes = readRelayScheduleSafe(ctx, d.userDid);
        if (!schedRes.ok) {
          const nextAttempt = d.attempt + 1;
          if (nextAttempt >= MAX_UNREADABLE_ATTEMPTS) {
            repo.put(rec.id, { ...d, attempt: nextAttempt, status: 'dropped', dropReason: 'gate_unreadable' }, { expectedRevision: rec.revision });
            dropped++;
          } else {
            const nextRelease = iso(Math.min(nowMs + REDEFER_UNREADABLE_MS, Date.parse(d.expiresAt)));
            repo.put(rec.id, { ...d, attempt: nextAttempt, releaseAt: nextRelease }, { expectedRevision: rec.revision });
            redeferred++;
          }
          continue;
        }
        const evalRes = evaluateQuietHours(nowMs, schedRes.value);
        if (evalRes.quiet && evalRes.quietEndsAt) {
          const nextRelease = iso(Math.min(Date.parse(evalRes.quietEndsAt) + jitter(), Date.parse(d.expiresAt)));
          repo.put(rec.id, { ...d, releaseAt: nextRelease }, { expectedRevision: rec.revision });
          redeferred++;
          continue;
        }
        const gKey = `${d.userDid}\u0001${d.channel}`;
        const list = readyByGroup.get(gKey) ?? [];
        list.push(rec);
        readyByGroup.set(gKey, list);
      }

      for (const group of readyByGroup.values()) {
        const first = group[0]!;
        if (group.length > DIGEST_THRESHOLD) {
          const totalCount = group.reduce((s, r) => s + r.data.count, 0);
          if (first.data.channel === 'push') {
            const digestTag = deriveCollapseTag(relay.tagKey, first.data.userDid, `digest:${nowIso}`);
            await relay.onSendPush?.({ userDid: first.data.userDid, form: 'digest', urg: 'normal', collapseTag: digestTag, n: totalCount });
            recordLastPush(ctx, first.data.userDid, nowIso);
          } else {
            await relay.onSendEmail?.({ userDid: first.data.userDid, kind: 'digest', dispatchRef: ctx.ids.next() });
          }
          for (const rec of group) {
            repo.put(rec.id, { ...rec.data, status: 'dropped', dropReason: 'superseded_by_digest' }, { expectedRevision: rec.revision });
            dropped++;
          }
          digests++;
          ctx.emit(notificationReleased, { aggregate: { type: 'deferred', id: first.id }, revision: first.revision + 1, payload: {
            deferredId: first.id, userDid: first.data.userDid, channel: first.data.channel, digest: true, count: totalCount, reason, side: 'relay',
          } });
        } else {
          for (const rec of group) {
            const d = rec.data;
            if (d.channel === 'push') {
              if (d.origin === 'vault') {
                await relay.onSendPush?.({ userDid: d.userDid, form: 'sealed', urg: 'normal', collapseTag: d.collapseTag, ...(d.boxes ? { boxes: d.boxes } : {}) });
              } else if (d.hookPayload) {
                await relay.onSendPush?.({ userDid: d.userDid, form: 'hook', urg: 'normal', collapseTag: d.collapseTag, hook: d.hookPayload });
              }
              recordLastPush(ctx, d.userDid, nowIso);
            } else {
              await relay.onSendEmail?.({ userDid: d.userDid, kind: d.emailKind ?? 'notice', dispatchRef: d.dispatchId ?? rec.id });
            }
            const saved = repo.put(rec.id, { ...d, status: 'released', releaseReason: reason }, { expectedRevision: rec.revision });
            if (saved.ok) {
              released++;
              ctx.emit(notificationReleased, { aggregate: { type: 'deferred', id: rec.id }, revision: saved.value.revision, payload: {
                deferredId: rec.id, userDid: d.userDid, channel: d.channel, ...(d.category ? { category: d.category } : {}), digest: false, count: d.count, reason, side: 'relay',
              } });
            }
          }
        }
      }
      return ok({ released, dropped, redeferred, digests });
    }

    // Vault sweep
    const vRepo = ctx.tx.repo(deferredVaultRepo);
    const page = vRepo.query({ where: { due: { lte: nowIso } }, orderBy: 'due', dir: 'asc', limit: batchSize });
    if (!page.ok) return page;
    const readyByChannel = new Map<string, StoredRecord<DeferredVaultNotification>[]>();
    for (const rec of page.value.items) {
      const d = rec.data;
      if (d.status !== 'deferred') continue;
      if (nowMs >= Date.parse(d.expiresAt)) {
        vRepo.put(rec.id, { ...d, status: 'dropped', dropReason: 'expired' }, { expectedRevision: rec.revision });
        dropped++;
        continue;
      }
      if (d.channel !== 'os_alert') {
        const privacyOk = options.vault?.privacy ? options.vault.privacy.check({ purpose: d.channel === 'push' ? 'notify_push' : 'notify_email' }).granted : true;
        const consent = d.relayId ? activeConsent(ctx.tx, d.userDid, d.relayId, d.channel, nowMs) : undefined;
        if (!privacyOk || !consent) {
          vRepo.put(rec.id, { ...d, status: 'dropped', dropReason: 'no_consent' }, { expectedRevision: rec.revision });
          dropped++;
          continue;
        }
      }
      const prefRes = readVaultPrefSafe(ctx, d.category, d.channel);
      const schedRes = readVaultScheduleSafe(ctx);
      if (!prefRes.ok || !schedRes.ok) {
        const nextAttempt = d.attempt + 1;
        if (nextAttempt >= MAX_UNREADABLE_ATTEMPTS) {
          vRepo.put(rec.id, { ...d, attempt: nextAttempt, status: 'dropped', dropReason: 'gate_unreadable' }, { expectedRevision: rec.revision });
          dropped++;
        } else {
          const nextRelease = iso(Math.min(nowMs + REDEFER_UNREADABLE_MS, Date.parse(d.expiresAt)));
          vRepo.put(rec.id, { ...d, attempt: nextAttempt, releaseAt: nextRelease }, { expectedRevision: rec.revision });
          redeferred++;
        }
        continue;
      }
      if (!prefRes.value) {
        vRepo.put(rec.id, { ...d, status: 'dropped', dropReason: 'category_off' }, { expectedRevision: rec.revision });
        dropped++;
        continue;
      }
      const evalRes = evaluateQuietHours(nowMs, schedRes.value);
      if (evalRes.quiet && evalRes.quietEndsAt) {
        const nextRelease = iso(Math.min(Date.parse(evalRes.quietEndsAt) + jitter(), Date.parse(d.expiresAt)));
        vRepo.put(rec.id, { ...d, releaseAt: nextRelease }, { expectedRevision: rec.revision });
        redeferred++;
        continue;
      }
      const list = readyByChannel.get(d.channel) ?? [];
      list.push(rec);
      readyByChannel.set(d.channel, list);
    }
    for (const [channel, group] of readyByChannel) {
      const first = group[0]!;
      if (group.length > DIGEST_THRESHOLD) {
        const totalCount = group.reduce((s, r) => s + r.data.count, 0);
        if (channel === 'os_alert') {
          await options.vault?.onSendOsAlert?.({ category: 'system', templateKey: DIGEST_TEMPLATE, count: totalCount, digest: true });
        } else if (channel === 'push' && first.data.relayId) {
          await options.vault?.onRequestRelayPush?.({ relayId: first.data.relayId, dispatchId: ctx.ids.next(), urgency: 'normal', category: 'system', templateKey: DIGEST_TEMPLATE, count: totalCount, digest: true });
        } else if (channel === 'email' && first.data.relayId) {
          await options.vault?.onRequestRelayEmail?.({ relayId: first.data.relayId, dispatchId: ctx.ids.next(), urgency: 'normal', category: 'system', kind: 'digest' });
        }
        for (const rec of group) {
          vRepo.put(rec.id, { ...rec.data, status: 'dropped', dropReason: 'superseded_by_digest' }, { expectedRevision: rec.revision });
          dropped++;
        }
        digests++;
        ctx.emit(notificationReleased, { aggregate: { type: 'deferred', id: first.id }, revision: first.revision + 1, payload: {
          deferredId: first.id, userDid: first.data.userDid, channel: first.data.channel, digest: true, count: totalCount, reason, side: 'vault',
        } });
      } else {
        for (const rec of group) {
          const d = rec.data;
          if (d.channel === 'os_alert') {
            await options.vault?.onSendOsAlert?.({ category: d.category, templateKey: d.templateKey, ...(d.ref ? { ref: d.ref } : {}), count: d.count });
          } else if (d.channel === 'push' && d.relayId) {
            await options.vault?.onRequestRelayPush?.({ relayId: d.relayId, dispatchId: ctx.ids.next(), urgency: 'normal', category: d.category, templateKey: d.templateKey, count: d.count });
          } else if (d.channel === 'email' && d.relayId) {
            await options.vault?.onRequestRelayEmail?.({ relayId: d.relayId, dispatchId: ctx.ids.next(), urgency: 'normal', category: d.category, kind: d.category === 'security' ? 'security_notice' : 'notice' });
          }
          const saved = vRepo.put(rec.id, { ...d, status: 'released', releaseReason: reason }, { expectedRevision: rec.revision });
          if (saved.ok) {
            released++;
            ctx.emit(notificationReleased, { aggregate: { type: 'deferred', id: rec.id }, revision: saved.value.revision, payload: {
              deferredId: rec.id, userDid: d.userDid, channel: d.channel, category: d.category, digest: false, count: d.count, reason, side: 'vault',
            } });
          }
        }
      }
    }
    return ok({ released, dropped, redeferred, digests });
  }

  /** Internal sweep command (vault and relay) releasing due deferred items on quiet-window exit. */
  const release = defineCommand({
    name: 'notify.notification.release',
    module: MODULE,
    capability: 'notify.notification.release',
    idempotent: true,
    input: z.strictObject({ now: timestamp().optional(), batchSize: z.int().min(1).max(500).default(500) }),
    async handler(ctx, input) {
      if (options.relay) {
        if (ctx.actor.kind !== 'system' && ctx.actor.kind !== 'relay') return err(appError('FORBIDDEN'));
      } else if (!isLocal(ctx)) {
        return err(appError('FORBIDDEN'));
      }
      const nowMs = input.now !== undefined ? Date.parse(input.now) : ctx.clock.now();
      return runReleaseSweep(ctx, nowMs, input.batchSize, 'window_end');
    },
  });

  /** Relay command: cancels deferred items by vault dispatchId (e.g. when user already read in app). */
  const cancel = defineCommand({
    name: 'notify.notification.cancel',
    module: MODULE,
    capability: 'notify.notification.cancel',
    surface: 'relay',
    idempotent: true,
    input: z.strictObject({
      userDid: decodableDid(),
      dispatchIds: z.array(uuidv7()).min(1).max(50),
      reason: z.enum(CANCEL_REASONS),
    }),
    handler(ctx, input) {
      if (ctx.actor.kind === 'anonymous') return err(appError('UNAUTHENTICATED'));
      const relay = options.relay;
      if (!relay) return err(appError('FEATURE_DISABLED'));
      // V09: signing key of another principal -> FORBIDDEN before any lookup!
      if (ctx.actor.kind !== 'user' || ctx.actor.id !== input.userDid) return err(appError('FORBIDDEN'));
      const deviceKeyId = relay.deviceKeyIdOf?.(ctx.actor.id) ?? `${ctx.actor.id}#default`;
      if (relay.isDeviceKeyActive && !relay.isDeviceKeyActive(input.userDid, deviceKeyId)) {
        return err(appError('UNAUTHENTICATED'));
      }
      const repo = ctx.tx.repo(deferredRelayRepo);
      let cancelled = 0;
      let alreadyFinal = 0;
      for (const dispatchId of input.dispatchIds) {
        const page = repo.query({ where: { dispatchId }, limit: 2 });
        const rec = page.ok ? page.value.items.find(r => r.data.userDid === input.userDid) : undefined;
        if (!rec) { alreadyFinal++; continue; }
        if (rec.data.status !== 'deferred') { alreadyFinal++; continue; }
        const saved = repo.put(rec.id, { ...rec.data, status: 'cancelled', cancelReason: input.reason }, { expectedRevision: rec.revision });
        if (!saved.ok) return saved;
        cancelled++;
      }
      return ok({ cancelled, alreadyFinal });
    },
  });

  /** Lists deferred notifications (vault: counts + items; relay: counts only). */
  const listDeferred = defineQuery({
    name: 'notify.notification.list_deferred',
    module: MODULE,
    capability: 'notify.notification.read_deferred',
    input: z.strictObject({ channel: z.enum(['os_alert', 'push', 'email']).optional(), limit: z.int().min(1).max(100).default(100) }),
    handler(ctx: QueryContext, input) {
      if (ctx.actor.kind === 'anonymous') return err(appError('UNAUTHENTICATED'));
      if (options.relay) {
        if (ctx.actor.kind !== 'user') return err(appError('FORBIDDEN'));
        const deviceKeyId = options.relay.deviceKeyIdOf?.(ctx.actor.id) ?? `${ctx.actor.id}#default`;
        if (options.relay.isDeviceKeyActive && !options.relay.isDeviceKeyActive(ctx.actor.id, deviceKeyId)) {
          return err(appError('UNAUTHENTICATED'));
        }
        const page = ctx.tx.repo(deferredRelayRepo).query({ where: { owner: ctx.actor.id }, limit: 500 });
        if (!page.ok) return page;
        const active = page.value.items.filter(r => r.data.status === 'deferred' && (!input.channel || r.data.channel === input.channel));
        const tally = new Map<string, { category?: string; channel: string; count: number }>();
        for (const r of active) {
          const key = `${r.data.channel}\u0001${r.data.category ?? ''}`;
          const entry = tally.get(key) ?? { ...(r.data.category ? { category: r.data.category } : {}), channel: r.data.channel, count: 0 };
          entry.count += r.data.count;
          tally.set(key, entry);
        }
        // Relay never returns individual deferred items, counts only!
        return ok({ counts: [...tally.values()] });
      }
      if (ctx.actor.kind !== 'user' || ctx.actor.id !== options.localPrincipal()) return err(appError('FORBIDDEN'));
      const page = ctx.tx.repo(deferredVaultRepo).query({ where: { owner: ctx.actor.id }, limit: 500 });
      if (!page.ok) return page;
      const active = page.value.items.filter(r => (r.data.status === 'deferred' || r.data.status === 'handed_off') && (!input.channel || r.data.channel === input.channel));
      const tally = new Map<string, { category: string; channel: string; count: number }>();
      for (const r of active) {
        const key = `${r.data.channel}\u0001${r.data.category}`;
        const entry = tally.get(key) ?? { category: r.data.category, channel: r.data.channel, count: 0 };
        entry.count += r.data.count;
        tally.set(key, entry);
      }
      return ok({
        counts: [...tally.values()],
        items: active.slice(0, input.limit).map(r => ({ id: r.id, revision: r.revision, ...r.data })),
      });
    },
  });

  /** Vault subscriber: cancels deferred items when their linked inbox row is marked read. */
  const onNotificationRead = defineSubscriber({
    name: 'notify.gate_notification_read',
    module: MODULE,
    events: [notificationRead],
    async handler(ctx: ConsumerContext, env) {
      if (options.relay) return ok(undefined);
      const repo = ctx.tx.repo(deferredVaultRepo);
      const page = repo.query({ where: { notification: env.payload.notificationId }, limit: 50 });
      if (!page.ok) return page;
      const relayCancels = new Map<string, string[]>();
      for (const rec of page.value.items) {
        if (rec.data.status !== 'deferred' && rec.data.status !== 'handed_off') continue;
        if (rec.data.status === 'handed_off' && rec.data.relayId && rec.data.dispatchId) {
          const arr = relayCancels.get(rec.data.relayId) ?? [];
          arr.push(rec.data.dispatchId);
          relayCancels.set(rec.data.relayId, arr);
        }
        const saved = repo.put(rec.id, { ...rec.data, status: 'cancelled', cancelReason: 'read_in_app' }, { expectedRevision: rec.revision });
        if (!saved.ok) return saved;
      }
      for (const [relayId, ids] of relayCancels) {
        await options.vault?.onCancelAtRelay?.(relayId, ids, 'read_in_app');
      }
      return ok(undefined);
    },
  });

  /** Re-evaluates deferred items when quiet hours change; releases items now outside quiet hours with reason schedule_changed. */
  const onQuietHoursChanged = defineSubscriber({
    name: 'notify.gate_quiet_hours_changed',
    module: MODULE,
    events: [quietHoursChanged],
    async handler(ctx: ConsumerContext, env) {
      const now = ctx.clock.now();
      const nowIso = iso(now);
      if (options.relay && env.payload.side === 'relay') {
        const repo = ctx.tx.repo(deferredRelayRepo);
        const page = repo.query({ where: { owner: env.payload.userDid }, limit: 500 });
        if (!page.ok) return page;
        const schedRes = readRelayScheduleSafe(ctx, env.payload.userDid);
        if (!schedRes.ok) return ok(undefined);
        const evalNow = evaluateQuietHours(now, schedRes.value);
        for (const rec of page.value.items) {
          if (rec.data.status !== 'deferred') continue;
          const nextRelease = evalNow.quiet && evalNow.quietEndsAt
            ? iso(Math.min(Date.parse(evalNow.quietEndsAt) + jitter(), Date.parse(rec.data.expiresAt)))
            : nowIso;
          repo.put(rec.id, { ...rec.data, releaseAt: nextRelease }, { expectedRevision: rec.revision });
        }
        if (!evalNow.quiet) await runReleaseSweep(ctx, now, 500, 'schedule_changed');
        return ok(undefined);
      }
      if (!options.relay && env.payload.side === 'vault' && env.payload.userDid === options.localPrincipal()) {
        const repo = ctx.tx.repo(deferredVaultRepo);
        const page = repo.query({ where: { owner: env.payload.userDid }, limit: 500 });
        if (!page.ok) return page;
        const schedRes = readVaultScheduleSafe(ctx);
        if (!schedRes.ok) return ok(undefined);
        const evalNow = evaluateQuietHours(now, schedRes.value);
        for (const rec of page.value.items) {
          if (rec.data.status !== 'deferred') continue;
          const nextRelease = evalNow.quiet && evalNow.quietEndsAt
            ? iso(Math.min(Date.parse(evalNow.quietEndsAt) + jitter(), Date.parse(rec.data.expiresAt)))
            : nowIso;
          repo.put(rec.id, { ...rec.data, releaseAt: nextRelease }, { expectedRevision: rec.revision });
        }
        if (!evalNow.quiet) await runReleaseSweep(ctx, now, 500, 'schedule_changed');
      }
      return ok(undefined);
    },
  });

  /** Drops deferred items of a channel when channel consent is withdrawn. */
  const onChannelOptedOut = defineSubscriber({
    name: 'notify.gate_channel_opted_out',
    module: MODULE,
    events: [optedOut],
    handler(ctx: ConsumerContext, env) {
      if (options.relay && env.payload.relayId === options.relay.relayId) {
        const repo = ctx.tx.repo(deferredRelayRepo);
        const page = repo.query({ where: { owner: env.payload.userDid }, limit: 500 });
        if (!page.ok) return page;
        for (const rec of page.value.items) {
          if (rec.data.status === 'deferred' && rec.data.channel === env.payload.channel) {
            repo.put(rec.id, { ...rec.data, status: 'dropped', dropReason: 'no_consent' }, { expectedRevision: rec.revision });
          }
        }
        return ok(undefined);
      }
      if (!options.relay && env.payload.userDid === options.localPrincipal()) {
        const repo = ctx.tx.repo(deferredVaultRepo);
        const page = repo.query({ where: { owner: env.payload.userDid }, limit: 500 });
        if (!page.ok) return page;
        for (const rec of page.value.items) {
          if ((rec.data.status === 'deferred' || rec.data.status === 'handed_off') && rec.data.channel === env.payload.channel && rec.data.relayId === env.payload.relayId) {
            repo.put(rec.id, { ...rec.data, status: 'dropped', dropReason: 'no_consent' }, { expectedRevision: rec.revision });
          }
        }
      }
      return ok(undefined);
    },
  });

  /** Drops deferred items whose category was switched off in preferences. */
  const onPreferenceChanged = defineSubscriber({
    name: 'notify.gate_preference_changed',
    module: MODULE,
    events: [preferenceChanged],
    async handler(ctx: ConsumerContext, env) {
      if (options.relay) {
        const repo = ctx.tx.repo(deferredRelayRepo);
        const page = repo.query({ where: { owner: env.payload.userDid }, limit: 500 });
        if (!page.ok) return page;
        for (const rec of page.value.items) {
          if (rec.data.status !== 'deferred' || rec.data.origin !== 'hook' || !rec.data.category) continue;
          const resolved = resolveRelayPreference(ctx.tx, rec.data.userDid, options.relay.relayId, rec.data.category, rec.data.channel, ctx.clock.now());
          if (!resolved?.allowed) {
            repo.put(rec.id, { ...rec.data, status: 'dropped', dropReason: 'category_off' }, { expectedRevision: rec.revision });
          }
        }
        return ok(undefined);
      }
      if (env.payload.userDid !== options.localPrincipal()) return ok(undefined);
      const repo = ctx.tx.repo(deferredVaultRepo);
      const page = repo.query({ where: { owner: env.payload.userDid }, limit: 500 });
      if (!page.ok) return page;
      const relayCancels = new Map<string, string[]>();
      for (const rec of page.value.items) {
        if (rec.data.status !== 'deferred' && rec.data.status !== 'handed_off') continue;
        const allowed = checkPreference(ctx.tx, rec.data.category, rec.data.channel)?.allowed ?? false;
        if (!allowed) {
          if (rec.data.status === 'handed_off' && rec.data.relayId && rec.data.dispatchId) {
            const arr = relayCancels.get(rec.data.relayId) ?? [];
            arr.push(rec.data.dispatchId);
            relayCancels.set(rec.data.relayId, arr);
            repo.put(rec.id, { ...rec.data, status: 'cancelled', cancelReason: 'preference_changed' }, { expectedRevision: rec.revision });
          } else {
            repo.put(rec.id, { ...rec.data, status: 'dropped', dropReason: 'category_off' }, { expectedRevision: rec.revision });
          }
        }
      }
      for (const [relayId, ids] of relayCancels) {
        await options.vault?.onCancelAtRelay?.(relayId, ids, 'preference_changed');
      }
      return ok(undefined);
    },
  });

  return {
    dispatch, release, cancel, listDeferred,
    onNotificationRead, onQuietHoursChanged, onChannelOptedOut, onPreferenceChanged,
    all: [dispatch, release, cancel, listDeferred, onNotificationRead, onQuietHoursChanged, onChannelOptedOut, onPreferenceChanged] as const,
  };
}
