// F13.S01.M01 (PS-104) Web Push delivery: vault push targets, relay P3 service copies (CTR-PRV-001:PRV-10),
// content-free push wake payloads (sealed / hook / digest, <= 1024 bytes), allowlisted endpoints with DNS rebinding
// protection, opaque per-subscription Topic HMAC, VAPID key rotation, and multi-user origin pause.
import {
  appError, decodableDid, defineCommand, defineErrors, defineEvent, defineQuery, defineRepo, defineSubscriber,
  err, ok, timestamp, z,
  type AppError, type CommandContext, type ConsumerContext, type QueryContext, type Result, type StoredRecord,
} from '@classrup/kernel';
import { classification } from '@classrup/privacy';
import { decodeBase64url, encodeBase64url } from '@classrup/security';
import { hmacToken, isPrivateOrReservedIp, iso } from '../../shared.ts';
import { REF_TYPES, TEMPLATE_KEYS } from '../inapp/index.ts';
import { activeConsent, optedOut, type PrivacyConsentPort } from '../../preferences/opt/index.ts';

export const MODULE = 'F13.S01.M01';
export const MAX_PUSH_PAYLOAD_BYTES = 1024;
export const MAX_SUBSCRIPTIONS_PER_USER = 10;
export const MAX_SUBSCRIBES_PER_DAY = 10;
export const MAX_CONSECUTIVE_FAILURES = 5;
export const FAILURE_EXPIRE_WINDOW_MS = 24 * 3_600_000;
export const ORIGIN_PAUSE_DISTINCT_USERS = 5;
export const ORIGIN_PAUSE_WINDOW_MS = 5 * 60_000;
export const ORIGIN_PAUSE_DURATION_MS = 15 * 60_000;
export const SEND_DEDUPE_WINDOW_MS = 10 * 60_000;
export const DEFAULT_NORMAL_TTL_SECONDS = 86_400;
export const DEFAULT_HIGH_TTL_SECONDS = 3_600;
export const DIGEST_TEMPLATE = 'notify.tpl.system.digest';
export const ACTIVITY_WAKE_TEMPLATE = 'notify.tpl.activity.wake';
const DAY_MS = 86_400_000;
const COLLAPSE_TAG_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const TOPIC_RE = /^[A-Za-z0-9_-]{1,32}$/;
const utf8 = new TextEncoder();

export const DEFAULT_PUSH_ALLOWLIST_HOSTS: readonly string[] = Object.freeze([
  'fcm.googleapis.com',
  'updates.push.services.mozilla.com',
  'web.push.apple.com',
  'notify.windows.com',
]);

export const pushErrors = defineErrors({
  NOTIFY_PUSH_SUBSCRIPTION_LIMIT: { status: 409, retryable: false },
  NOTIFY_PUSH_ENDPOINT_REJECTED: { status: 422, retryable: false },
});

/** Validates an uncompressed 65-byte P-256 public key (0x04 prefix) in canonical base64url. */
export function isValidP256dh(encoded: string): boolean {
  try {
    const raw = decodeBase64url(encoded, 65);
    return raw.length === 65 && raw[0] === 0x04;
  } catch {
    return false;
  }
}

/** Validates a 16-byte RFC 8291 auth secret in canonical base64url. */
export function isValidPushAuth(encoded: string): boolean {
  try {
    return decodeBase64url(encoded, 16).length === 16;
  } catch {
    return false;
  }
}

/** Checks that a push endpoint is HTTPS, <= 2048 chars, not a private IP literal, and on the allowlist. */
export function validatePushEndpoint(
  endpoint: string,
  allowedOrigins?: readonly string[],
): { ok: true; origin: string; hostname: string } | { ok: false } {
  if (endpoint.length === 0 || endpoint.length > 2048) return { ok: false };
  let url: URL;
  try { url = new URL(endpoint); } catch { return { ok: false }; }
  if (url.protocol !== 'https:' || url.username || url.password) return { ok: false };
  const hostname = url.hostname.toLowerCase();
  if (!hostname || hostname === 'localhost' || hostname.endsWith('.local') || hostname.endsWith('.localhost')) {
    return { ok: false };
  }
  if (/^[\d.]+$/.test(hostname) || hostname.includes(':')) {
    if (isPrivateOrReservedIp(hostname)) return { ok: false };
  }
  const origin = url.origin.toLowerCase();
  if (allowedOrigins && allowedOrigins.length > 0) {
    const allowed = allowedOrigins.some(a => a.toLowerCase() === origin);
    return allowed ? { ok: true, origin, hostname } : { ok: false };
  }
  const hostAllowed = DEFAULT_PUSH_ALLOWLIST_HOSTS.some(h => hostname === h || (h === 'notify.windows.com' && hostname.endsWith('.notify.windows.com')));
  return hostAllowed ? { ok: true, origin, hostname } : { ok: false };
}

/** Derives the opaque RFC 8030 Topic header (first 32 base64url chars of HMAC-SHA-256(topicKey, collapseTag)). */
export function derivePushTopic(topicKey: Uint8Array, collapseTag: string): string {
  return hmacToken(topicKey, collapseTag).slice(0, 32);
}

/** Validates and serializes a content-free Web Push payload (strictly <= 1024 bytes, never truncated). */
export type PushPayloadInput =
  | { readonly form: 'sealed'; readonly urg: 'normal' | 'high'; readonly s: string }
  | { readonly form: 'hook'; readonly urg: 'normal' | 'high'; readonly tpl: string; readonly ref?: { readonly type: (typeof REF_TYPES)[number]; readonly id: string } | undefined; readonly ck?: string | undefined }
  | { readonly form: 'digest'; readonly urg: 'normal' | 'high'; readonly n: number };

export function buildContentFreePushPayload(input: PushPayloadInput): Result<string, AppError> {
  let obj: Record<string, unknown>;
  if (input.form === 'sealed') {
    if (!input.s || input.s.length > 1024) return err(appError('VALIDATION_FAILED', { fields: [{ path: 's', code: 'INVALID_SEALED_BOX' }] }));
    obj = { v: 1, urg: input.urg, s: input.s };
  } else if (input.form === 'hook') {
    if (!TEMPLATE_KEYS.has(input.tpl) && input.tpl !== ACTIVITY_WAKE_TEMPLATE) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'hook.tpl', code: 'UNKNOWN_TEMPLATE' }] }));
    }
    if (input.ck !== undefined && !COLLAPSE_TAG_RE.test(input.ck)) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'hook.ck', code: 'INVALID_COLLAPSE_KEY' }] }));
    }
    obj = { v: 1, urg: input.urg, tpl: input.tpl, ...(input.ref ? { ref: { type: input.ref.type, id: input.ref.id } } : {}), ...(input.ck ? { ck: input.ck } : {}) };
  } else {
    if (!Number.isInteger(input.n) || input.n < 1 || input.n > 9999) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'n', code: 'INVALID_COUNT' }] }));
    }
    obj = { v: 1, urg: input.urg, tpl: DIGEST_TEMPLATE, n: input.n };
  }
  const serialized = JSON.stringify(obj);
  if (utf8.encode(serialized).byteLength > MAX_PUSH_PAYLOAD_BYTES) {
    return err(appError('PAYLOAD_TOO_LARGE', { params: { maxBytes: MAX_PUSH_PAYLOAD_BYTES } }));
  }
  return ok(serialized);
}

const pushTargetSchema = z.strictObject({
  userDid: decodableDid(),
  relayId: z.string().min(1).max(253),
  relayHost: z.string().min(1).max(253),
  deviceKeyId: z.string().min(1).max(256),
  deviceLabel: z.string().min(1).max(60),
  enabled: z.boolean(),
  subscriptionId: z.string().min(1).max(64).optional(),
  vapidKeyId: z.string().min(1).max(128).optional(),
  consentId: z.string().min(1).max(64),
  status: z.enum(['pending', 'active', 'disabled', 'expired']),
  lastSyncedAt: timestamp().optional(),
  endedAt: timestamp().optional(),
});
export type PushTarget = z.output<typeof pushTargetSchema>;

const pushSubscriptionSchema = z.strictObject({
  userDid: decodableDid(),
  createdByKeyId: z.string().min(1).max(256),
  /** Encrypted { endpoint, p256dh, auth, topicKey } (P3 PRV-10); absent once expired or revoked. */
  secret: z.string().min(1).max(8192).optional(),
  endpointHash: z.string().min(1).max(128),
  pushOrigin: z.string().min(1).max(256),
  contentEncoding: z.literal('aes128gcm'),
  expirationTime: timestamp().optional(),
  consentId: z.string().min(1).max(64),
  consentStatementCid: z.string().min(1).max(200),
  vapidKeyId: z.string().min(1).max(128),
  status: z.enum(['active', 'expired', 'revoked']),
  failureCount: z.int().min(0),
  firstFailureAt: timestamp().optional(),
  lastSuccessAt: timestamp().optional(),
  endedAt: timestamp().optional(),
  createdAt: timestamp(),
});
export type PushSubscription = z.output<typeof pushSubscriptionSchema>;

const originPauseSchema = z.strictObject({
  rejections: z.array(z.strictObject({ userDid: z.string().max(512), at: timestamp() })).max(100),
  pausedUntil: timestamp().optional(),
});

export const pushTargetRepo = defineRepo({ type: 'notify.push_target', schema: pushTargetSchema, indexes: {
  owner: d => d.userDid,
  relay: d => d.relayId,
  slot: d => (d.status === 'pending' || d.status === 'active' ? `${d.relayId}\u0001${d.deviceKeyId}` : null),
} });

export const pushSubscriptionRepo = defineRepo({ type: 'notify.push_subscription', schema: pushSubscriptionSchema, indexes: {
  owner: d => d.userDid,
  activeOwner: d => (d.status === 'active' ? d.userDid : null),
  endpoint: d => (d.status === 'active' ? `${d.userDid}\u0001${d.endpointHash}` : null),
  deviceKey: d => (d.status === 'active' ? d.createdByKeyId : null),
} });

const pushOriginPauseRepo = defineRepo({ type: 'notify.push_origin_pause', schema: originPauseSchema, indexes: {} });
const pushCounterRepo = defineRepo({ type: 'notify.push_counter', schema: z.strictObject({ count: z.int().min(0) }), indexes: {} });
const pushDedupeRepo = defineRepo({ type: 'notify.push_dedupe', schema: z.strictObject({ at: timestamp() }), indexes: {} });

classification.registerClassification({
  schema: 'notify.push_subscription',
  fields: {
    userDid: { class: 'P3', redact: 'drop' },
    secret: { class: 'P3', redact: 'drop' },
    endpointHash: { class: 'P3', redact: 'drop' },
  },
});

export const pushSent = defineEvent('notify.push.sent', 1, 'P2', z.strictObject({
  subscriptionId: z.string().max(64),
  userDid: z.string().max(512),
  form: z.enum(['sealed', 'hook', 'digest']),
  tpl: z.string().max(80).optional(),
  httpStatus: z.int().min(100).max(599),
  attempt: z.int().min(1).max(10),
}));

export const pushFailed = defineEvent('notify.push.failed', 1, 'P2', z.strictObject({
  subscriptionId: z.string().max(64),
  userDid: z.string().max(512),
  form: z.enum(['sealed', 'hook', 'digest']),
  tpl: z.string().max(80).optional(),
  reason: z.enum(['gone', 'throttled', 'transient', 'rejected', 'endpoint_rejected', 'origin_paused', 'too_large', 'no_subscription']),
  httpStatus: z.int().min(100).max(599).optional(),
  attempt: z.int().min(1).max(10),
}));

const keyRevokedEvent = defineEvent('security.key.revoked', 1, 'P2', z.looseObject({
  keyId: z.string().min(1).max(256),
  purpose: z.string().max(64).optional(),
  relationship: z.string().max(64).optional(),
}));

export interface PushSecretPayload {
  readonly endpoint: string;
  readonly p256dh: string;
  readonly auth: string;
  readonly topicKey: string;
}

export interface VapidKeyInfo {
  readonly vapidKeyId: string;
  readonly applicationServerKey: string;
  readonly contact: string;
  readonly retiredAt?: string;
  readonly revoked?: boolean;
}

export interface RelayKeyStorePort {
  current(): VapidKeyInfo | undefined;
  get(vapidKeyId: string): VapidKeyInfo | undefined;
  generate(): Promise<{ readonly vapidKeyId: string; readonly applicationServerKey: string; readonly keyRecordId: string }>;
  retire(vapidKeyId: string, atIso: string): Promise<void>;
  revoke(vapidKeyId: string, atIso: string): Promise<void>;
  signVapidJwt(vapidKeyId: string, audience: string, expUnixSec: number): Promise<string>;
}

export interface PushTransportRequest {
  readonly endpoint: string;
  readonly pinnedAddress?: string;
  readonly p256dh: string;
  readonly auth: string;
  readonly payloadJson: string;
  readonly ttlSeconds: number;
  readonly urgency: 'normal' | 'high';
  readonly topic: string;
  readonly contentEncoding: 'aes128gcm';
  readonly vapidJwt: string;
  readonly applicationServerKey: string;
}

export interface PushTransportResponse {
  readonly status: number;
  readonly retryAfterSeconds?: number;
}

export interface PushRelayOptions {
  readonly relayId: string;
  readonly keyStore: RelayKeyStorePort;
  readonly endpointHashKey: Uint8Array;
  readonly storageCipher: {
    seal(plaintext: string, subscriptionId: string): Promise<string>;
    open(ciphertext: string, subscriptionId: string): Promise<string>;
  };
  readonly sender: {
    send(req: PushTransportRequest): Promise<PushTransportResponse>;
  };
  randomBytes(length: number): Uint8Array;
  /** Opens the subscribe request body sealed to this relay's published key. */
  unsealSubscribe?(sealed: unknown): Promise<{ endpoint: string; keys: { p256dh: string; auth: string }; expirationTime?: string }>;
  /** Operator override for allowed push-service origins (e.g. ['https://push.test']). */
  readonly allowedOrigins?: readonly string[];
  /** DNS resolver for SSRF / DNS-rebinding defense (V01/V10). */
  resolveHost?(hostname: string): Promise<readonly string[]>;
  /** Active device key check (F16.S02.M02, V07). */
  isDeviceKeyActive?(userDid: string, deviceKeyId: string): boolean;
  /** Extracts signing device key ID for the current request. */
  deviceKeyIdOf?(actorId: string): string;
}

export interface PushVaultOptions {
  readonly deviceKeyId: string;
  readonly privacy: PrivacyConsentPort;
  /** Optional browser PushManager adapter. */
  readonly pushManager?: {
    subscribe(applicationServerKey: string): Promise<{ endpoint: string; keys: { p256dh: string; auth: string }; expirationTime?: string }>;
    unsubscribe(): Promise<void>;
  };
  /** Optional fetch of relay VAPID key & subscribe RPC. */
  getRelayKey?(relayId: string): Promise<{ vapidKeyId: string; applicationServerKey: string; relayHost?: string }>;
  sealForRelay?(relayId: string, body: { endpoint: string; keys: { p256dh: string; auth: string }; expirationTime?: string }): Promise<unknown>;
  submitSubscribe?(relayId: string, req: { consentId: string; vapidKeyId: string; sealed: unknown }): Promise<{ subscriptionId: string; status: 'active' }>;
  queueRelayUnsubscribe?(relayId: string, subscriptionId: string): Promise<'prepared' | 'transport_acknowledged' | 'done'>;
  /** Optional local device label lookup for get_local. */
  deviceLabelOf?(deviceKeyId: string): string | undefined;
}

export interface PushOptions {
  localPrincipal(): string;
  readonly vault?: PushVaultOptions;
  readonly relay?: PushRelayOptions;
}

type WriteCtx = Pick<CommandContext, 'tx' | 'emit' | 'clock' | 'ids'>;

function consumeDaily(ctx: WriteCtx, key: string, limit: number): boolean {
  const repo = ctx.tx.repo(pushCounterRepo);
  const id = `${key}/${Math.floor(ctx.clock.now() / DAY_MS)}`;
  const cur = repo.get(id);
  if ((cur?.data.count ?? 0) >= limit) return false;
  return repo.put(id, { count: (cur?.data.count ?? 0) + 1 }, { expectedRevision: cur?.revision ?? 0 }).ok;
}

const sealedBodySchema = z.strictObject({
  endpoint: z.string().min(1).max(2048),
  keys: z.strictObject({ p256dh: z.string().min(1).max(128), auth: z.string().min(1).max(64) }),
  expirationTime: timestamp().optional(),
});

export function pushDefinitions(options: PushOptions) {
  const localActor = (ctx: Pick<CommandContext, 'actor'>) =>
    ctx.actor.kind === 'user' && ctx.actor.id === options.localPrincipal() ? ctx.actor.id : undefined;

  function terminateSubscription(ctx: WriteCtx, rec: StoredRecord<PushSubscription>, status: 'expired' | 'revoked'): Result<StoredRecord<PushSubscription>, AppError> {
    if (rec.data.status !== 'active') return ok(rec);
    const { secret: _erased, ...rest } = rec.data;
    return ctx.tx.repo(pushSubscriptionRepo).put(
      rec.id,
      { ...rest, status, endedAt: iso(ctx.clock.now()) },
      { expectedRevision: rec.revision },
    );
  }

  /** Vault command: checks notify_push privacy + channel consent, subscribes via PushManager, seals for relay, stores target without endpoint/keys. */
  const enable = defineCommand({
    name: 'notify.push.enable',
    module: MODULE,
    capability: 'notify.push.enable',
    idempotent: true,
    input: z.strictObject({
      relayId: z.string().min(1).max(253),
      deviceLabel: z.string().min(1).max(60),
      relayHost: z.string().min(1).max(253).optional(),
    }),
    async handler(ctx, input) {
      const principal = localActor(ctx);
      if (!principal) return err(appError('FORBIDDEN'));
      const vault = options.vault;
      if (!vault) return err(appError('FEATURE_DISABLED'));
      const privacy = vault.privacy.check({ purpose: 'notify_push' });
      if (!privacy.granted) return err(appError('PRECONDITION_FAILED'));
      const now = ctx.clock.now();
      const consent = activeConsent(ctx.tx, principal, input.relayId, 'push', now);
      if (!consent) return err(appError('PRECONDITION_FAILED'));
      const repo = ctx.tx.repo(pushTargetRepo);
      const existingPage = repo.query({ where: { slot: `${input.relayId}\u0001${vault.deviceKeyId}` }, limit: 2 });
      if (!existingPage.ok) return existingPage;
      const existing = existingPage.value.items[0];
      if (existing && existing.data.status === 'active') {
        return ok({ pushTargetId: existing.id, ...(existing.data.subscriptionId ? { subscriptionId: existing.data.subscriptionId } : {}), status: 'active' as const });
      }
      let status: 'pending' | 'active' = 'pending';
      let subscriptionId: string | undefined;
      let vapidKeyId: string | undefined;
      let relayHost = input.relayHost ?? input.relayId;
      if (vault.getRelayKey && vault.pushManager && vault.submitSubscribe) {
        try {
          const key = await vault.getRelayKey(input.relayId);
          vapidKeyId = key.vapidKeyId;
          if (key.relayHost) relayHost = key.relayHost;
          const browserSub = await vault.pushManager.subscribe(key.applicationServerKey);
          const sealed = vault.sealForRelay ? await vault.sealForRelay(input.relayId, browserSub) : browserSub;
          const accepted = await vault.submitSubscribe(input.relayId, { consentId: consent.id, vapidKeyId, sealed });
          subscriptionId = accepted.subscriptionId;
          status = accepted.status;
        } catch (e) {
          if (typeof e === 'object' && e !== null && 'code' in e && typeof (e as { code: unknown }).code === 'string') {
            return err(e as AppError);
          }
          return err(appError('DEPENDENCY_UNAVAILABLE'));
        }
      }
      const targetId = existing?.id ?? ctx.ids.next();
      const data: PushTarget = {
        userDid: principal,
        relayId: input.relayId,
        relayHost,
        deviceKeyId: vault.deviceKeyId,
        deviceLabel: input.deviceLabel,
        enabled: true,
        ...(subscriptionId ? { subscriptionId } : {}),
        ...(vapidKeyId ? { vapidKeyId } : {}),
        consentId: consent.id,
        status,
        ...(status === 'active' ? { lastSyncedAt: iso(now) } : {}),
      };
      const saved = repo.put(targetId, data, { expectedRevision: existing?.revision ?? 0 });
      if (!saved.ok) return saved;
      return ok({ pushTargetId: targetId, ...(subscriptionId ? { subscriptionId } : {}), status });
    },
  });

  /** Vault command: unsubscribes browser PushManager, marks target disabled, queues relay unsubscribe. */
  const disable = defineCommand({
    name: 'notify.push.disable',
    module: MODULE,
    capability: 'notify.push.disable',
    idempotent: true,
    input: z.strictObject({ pushTargetId: z.string().min(1).max(64), expectedRevision: z.int().min(1) }),
    async handler(ctx, input) {
      const principal = localActor(ctx);
      const repo = ctx.tx.repo(pushTargetRepo);
      const rec = principal ? repo.get(input.pushTargetId) : undefined;
      if (!principal || !rec || rec.data.userDid !== principal) return err(appError('NOT_FOUND'));
      if (rec.data.status === 'disabled') {
        return ok({ pushTargetId: rec.id, status: 'disabled' as const, revision: rec.revision, relaySync: 'done' as const });
      }
      if (rec.data.status === 'expired') return err(appError('CONFLICT_STATE'));
      if (rec.revision !== input.expectedRevision) return err(appError('CONFLICT_REVISION', { params: { currentRevision: rec.revision } }));
      if (options.vault?.pushManager) {
        try { await options.vault.pushManager.unsubscribe(); } catch { /* browser may already have cleared */ }
      }
      let relaySync: 'prepared' | 'transport_acknowledged' | 'done' = 'prepared';
      if (rec.data.subscriptionId && options.vault?.queueRelayUnsubscribe) {
        relaySync = await options.vault.queueRelayUnsubscribe(rec.data.relayId, rec.data.subscriptionId);
      } else if (!rec.data.subscriptionId) {
        relaySync = 'done';
      }
      const saved = repo.put(
        rec.id,
        { ...rec.data, enabled: false, status: 'disabled', endedAt: iso(ctx.clock.now()) },
        { expectedRevision: rec.revision },
      );
      if (!saved.ok) return saved;
      return ok({ pushTargetId: rec.id, status: 'disabled' as const, revision: saved.value.revision, relaySync });
    },
  });

  /** Relay command: stores encrypted PushSubscription service copy after consent, key, allowlist, DNS, and cap checks. */
  const subscribe = defineCommand({
    name: 'notify.push.subscribe',
    module: MODULE,
    capability: 'notify.push.subscribe',
    surface: 'relay',
    idempotent: true,
    input: z.strictObject({
      consentId: z.string().min(1).max(64),
      vapidKeyId: z.string().min(1).max(128),
      sealed: z.unknown(),
    }),
    async handler(ctx, input) {
      if (ctx.actor.kind === 'anonymous') return err(appError('UNAUTHENTICATED'));
      const relay = options.relay;
      if (!relay) return err(appError('FEATURE_DISABLED'));
      if (ctx.actor.kind !== 'user') return err(appError('FORBIDDEN'));
      const userDid = ctx.actor.id;
      const deviceKeyId = relay.deviceKeyIdOf?.(userDid) ?? `${userDid}#default`;
      if (relay.isDeviceKeyActive && !relay.isDeviceKeyActive(userDid, deviceKeyId)) {
        return err(appError('UNAUTHENTICATED'));
      }
      const vapid = relay.keyStore.get(input.vapidKeyId);
      if (!vapid || vapid.revoked) return err(appError('UNAUTHENTICATED'));
      const now = ctx.clock.now();
      const consent = activeConsent(ctx.tx, userDid, relay.relayId, 'push', now);
      if (!consent || consent.id !== input.consentId) return err(appError('PRECONDITION_FAILED'));
      let body: unknown;
      try {
        body = relay.unsealSubscribe ? await relay.unsealSubscribe(structuredClone(input.sealed)) : structuredClone(input.sealed);
      } catch {
        return err(appError('VALIDATION_FAILED'));
      }
      const parsed = sealedBodySchema.safeParse(body);
      if (!parsed.success) return err(appError('VALIDATION_FAILED'));
      const ep = validatePushEndpoint(parsed.data.endpoint, relay.allowedOrigins);
      if (!ep.ok) return err(pushErrors.make('NOTIFY_PUSH_ENDPOINT_REJECTED'));
      if (relay.resolveHost) {
        let addrs: readonly string[];
        try { addrs = await relay.resolveHost(ep.hostname); } catch { return err(pushErrors.make('NOTIFY_PUSH_ENDPOINT_REJECTED')); }
        if (addrs.length === 0 || addrs.some(isPrivateOrReservedIp)) {
          return err(pushErrors.make('NOTIFY_PUSH_ENDPOINT_REJECTED'));
        }
      }
      if (!isValidP256dh(parsed.data.keys.p256dh) || !isValidPushAuth(parsed.data.keys.auth)) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'keys', code: 'INVALID_RFC8291_KEYS' }] }));
      }
      const endpointHash = hmacToken(relay.endpointHashKey, parsed.data.endpoint);
      const repo = ctx.tx.repo(pushSubscriptionRepo);
      const dup = repo.query({ where: { endpoint: `${userDid}\u0001${endpointHash}` }, limit: 2 });
      if (dup.ok && dup.value.items[0]) {
        const existing = dup.value.items[0];
        return ok({ subscriptionId: existing.id, status: 'active' as const, relayReceiptAt: existing.data.createdAt });
      }
      const activePage = repo.query({ where: { activeOwner: userDid }, limit: MAX_SUBSCRIPTIONS_PER_USER + 1 });
      if (!activePage.ok) return activePage;
      if (activePage.value.items.length >= MAX_SUBSCRIPTIONS_PER_USER) {
        return err(pushErrors.make('NOTIFY_PUSH_SUBSCRIPTION_LIMIT'));
      }
      if (!consumeDaily(ctx, `sub/${userDid}`, MAX_SUBSCRIBES_PER_DAY)) {
        return err(appError('RATE_LIMITED', { retryAfterMs: DAY_MS }));
      }
      const subscriptionId = ctx.ids.next();
      const topicKey = encodeBase64url(relay.randomBytes(32));
      const secretPayload: PushSecretPayload = {
        endpoint: parsed.data.endpoint,
        p256dh: parsed.data.keys.p256dh,
        auth: parsed.data.keys.auth,
        topicKey,
      };
      const secret = await relay.storageCipher.seal(JSON.stringify(secretPayload), subscriptionId);
      const nowIso = iso(now);
      const data: PushSubscription = {
        userDid,
        createdByKeyId: deviceKeyId,
        secret,
        endpointHash,
        pushOrigin: ep.origin,
        contentEncoding: 'aes128gcm',
        ...(parsed.data.expirationTime ? { expirationTime: parsed.data.expirationTime } : {}),
        consentId: consent.id,
        consentStatementCid: consent.data.statementCid,
        vapidKeyId: input.vapidKeyId,
        status: 'active',
        failureCount: 0,
        createdAt: nowIso,
      };
      const saved = repo.put(subscriptionId, data, { expectedRevision: 0 });
      if (!saved.ok) return saved;
      return ok({ subscriptionId, status: 'active' as const, relayReceiptAt: nowIso });
    },
  });

  /** Relay command: revokes a push subscription and erases its secret in the same transaction. */
  const unsubscribe = defineCommand({
    name: 'notify.push.unsubscribe',
    module: MODULE,
    capability: 'notify.push.unsubscribe',
    surface: 'relay',
    idempotent: true,
    input: z.strictObject({ subscriptionId: z.string().min(1).max(64) }),
    handler(ctx, input) {
      if (ctx.actor.kind === 'anonymous') return err(appError('UNAUTHENTICATED'));
      const relay = options.relay;
      if (!relay) return err(appError('FEATURE_DISABLED'));
      if (ctx.actor.kind !== 'user') return err(appError('FORBIDDEN'));
      const deviceKeyId = relay.deviceKeyIdOf?.(ctx.actor.id) ?? `${ctx.actor.id}#default`;
      if (relay.isDeviceKeyActive && !relay.isDeviceKeyActive(ctx.actor.id, deviceKeyId)) {
        return err(appError('UNAUTHENTICATED'));
      }
      const rec = ctx.tx.repo(pushSubscriptionRepo).get(input.subscriptionId);
      if (!rec || rec.data.userDid !== ctx.actor.id) return err(appError('NOT_FOUND'));
      if (rec.data.status === 'revoked') return ok({ subscriptionId: rec.id, status: 'revoked' as const });
      const saved = terminateSubscription(ctx, rec, 'revoked');
      return saved.ok ? ok({ subscriptionId: rec.id, status: 'revoked' as const }) : saved;
    },
  });

  /** Relay internal command (callable ONLY by the F13.S02.M01 gate): sends content-free push wakes. */
  const send = defineCommand({
    name: 'notify.push.send',
    module: MODULE,
    capability: 'notify.push.send',
    surface: 'relay',
    idempotent: true,
    input: z.strictObject({
      userDid: decodableDid(),
      form: z.enum(['sealed', 'hook', 'digest']),
      boxes: z.array(z.strictObject({ deviceKeyId: z.string().min(1).max(256), s: z.string().min(1).max(1024) })).min(1).max(MAX_SUBSCRIPTIONS_PER_USER).optional(),
      hook: z.strictObject({
        tpl: z.string().min(1).max(80),
        ref: z.strictObject({ type: z.enum(REF_TYPES), id: z.string().min(1).max(128) }).optional(),
        ck: z.string().regex(COLLAPSE_TAG_RE).optional(),
      }).optional(),
      n: z.int().min(1).max(9999).optional(),
      collapseTag: z.string().regex(COLLAPSE_TAG_RE),
      urg: z.enum(['normal', 'high']).default('normal'),
      ttlSeconds: z.int().min(60).max(86_400).optional(),
    }),
    async handler(ctx, input) {
      if (ctx.actor.kind !== 'system' && ctx.actor.kind !== 'relay') return err(appError('FORBIDDEN'));
      const relay = options.relay;
      if (!relay) return err(appError('FEATURE_DISABLED'));
      // Strict V09 form checking: no cross-form fields, no plaintext.
      if (input.form === 'sealed' && (!input.boxes || input.hook !== undefined || input.n !== undefined)) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'boxes', code: 'SEALED_FORM_INVALID' }] }));
      }
      if (input.form === 'hook' && (!input.hook || input.boxes !== undefined || input.n !== undefined)) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'hook', code: 'HOOK_FORM_INVALID' }] }));
      }
      if (input.form === 'digest' && (input.n === undefined || input.boxes !== undefined || input.hook !== undefined)) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'n', code: 'DIGEST_FORM_INVALID' }] }));
      }
      const now = ctx.clock.now();
      const consent = activeConsent(ctx.tx, input.userDid, relay.relayId, 'push', now);
      if (!consent) return err(appError('PRECONDITION_FAILED'));
      // Pre-validate hook/digest payload size before touching subscriptions.
      let sharedPayloadJson: string | undefined;
      if (input.form === 'hook' && input.hook) {
        const built = buildContentFreePushPayload({ form: 'hook', urg: input.urg, tpl: input.hook.tpl, ref: input.hook.ref, ck: input.hook.ck });
        if (!built.ok) return built;
        sharedPayloadJson = built.value;
      } else if (input.form === 'digest' && input.n !== undefined) {
        const built = buildContentFreePushPayload({ form: 'digest', urg: input.urg, n: input.n });
        if (!built.ok) return built;
        sharedPayloadJson = built.value;
      } else if (input.form === 'sealed' && input.boxes) {
        for (const box of input.boxes) {
          const built = buildContentFreePushPayload({ form: 'sealed', urg: input.urg, s: box.s });
          if (!built.ok) return built;
        }
      }
      const page = ctx.tx.repo(pushSubscriptionRepo).query({ where: { activeOwner: input.userDid }, limit: MAX_SUBSCRIPTIONS_PER_USER + 1 });
      if (!page.ok) return page;
      const ttlSeconds = input.ttlSeconds ?? (input.urg === 'high' ? DEFAULT_HIGH_TTL_SECONDS : DEFAULT_NORMAL_TTL_SECONDS);
      const tplForEvent = input.form === 'hook' ? input.hook?.tpl : input.form === 'digest' ? DIGEST_TEMPLATE : undefined;
      let attempted = 0;
      let delivered = 0;
      let expired = 0;
      const boxByDevice = input.form === 'sealed' && input.boxes ? new Map(input.boxes.map(b => [b.deviceKeyId, b.s])) : undefined;

      for (const rec of page.value.items) {
        const d = rec.data;
        if (d.status !== 'active' || !d.secret) continue;
        // Skip subscriptions not targeted by sealed boxes.
        let payloadJson = sharedPayloadJson;
        if (boxByDevice) {
          const s = boxByDevice.get(d.createdByKeyId);
          if (s === undefined) continue;
          const built = buildContentFreePushPayload({ form: 'sealed', urg: input.urg, s });
          if (!built.ok) return built;
          payloadJson = built.value;
        }
        if (payloadJson === undefined) continue;
        // Check browser expirationTime or revoked/retired > 30d VAPID key.
        const vapid = relay.keyStore.get(d.vapidKeyId);
        const vapidExpired = !vapid || Boolean(vapid.revoked) || (vapid.retiredAt !== undefined && now - Date.parse(vapid.retiredAt) >= 30 * DAY_MS);
        if ((d.expirationTime && Date.parse(d.expirationTime) <= now) || vapidExpired) {
          terminateSubscription(ctx, rec, 'expired');
          expired++;
          ctx.emit(pushFailed, { aggregate: { type: 'push_subscription', id: rec.id }, revision: rec.revision + 1, payload: {
            subscriptionId: rec.id, userDid: input.userDid, form: input.form, ...(tplForEvent ? { tpl: tplForEvent } : {}), reason: 'gone', attempt: 1,
          } });
          continue;
        }
        // Check 10-minute send deduplication per (subscriptionId, collapseTag).
        const dedupeId = `${rec.id}\u0001${input.collapseTag}`;
        const prevSend = ctx.tx.repo(pushDedupeRepo).get(dedupeId);
        if (prevSend && now - Date.parse(prevSend.data.at) < SEND_DEDUPE_WINDOW_MS) {
          continue;
        }
        // Check per-origin multi-user VAPID pause.
        const pauseRepo = ctx.tx.repo(pushOriginPauseRepo);
        const pauseRec = pauseRepo.get(d.pushOrigin);
        if (pauseRec?.data.pausedUntil && Date.parse(pauseRec.data.pausedUntil) > now) {
          ctx.emit(pushFailed, { aggregate: { type: 'push_subscription', id: rec.id }, revision: rec.revision, payload: {
            subscriptionId: rec.id, userDid: input.userDid, form: input.form, ...(tplForEvent ? { tpl: tplForEvent } : {}), reason: 'origin_paused', attempt: 1,
          } });
          continue;
        }
        // Decrypt secret only at send time and re-validate endpoint + DNS (V10).
        let secretData: PushSecretPayload;
        try {
          secretData = JSON.parse(await relay.storageCipher.open(d.secret, rec.id)) as PushSecretPayload;
        } catch {
          terminateSubscription(ctx, rec, 'expired');
          expired++;
          continue;
        }
        const ep = validatePushEndpoint(secretData.endpoint, relay.allowedOrigins);
        let pinnedAddress: string | undefined;
        let endpointRejected = !ep.ok;
        if (ep.ok && relay.resolveHost) {
          try {
            const addrs = await relay.resolveHost(ep.hostname);
            if (addrs.length === 0 || addrs.some(isPrivateOrReservedIp)) endpointRejected = true;
            else pinnedAddress = addrs[0];
          } catch {
            endpointRejected = true;
          }
        }
        if (endpointRejected) {
          const nextFailures = d.failureCount + 1;
          const firstFailureAt = d.firstFailureAt ?? iso(now);
          if (nextFailures >= MAX_CONSECUTIVE_FAILURES && now - Date.parse(firstFailureAt) >= FAILURE_EXPIRE_WINDOW_MS) {
            terminateSubscription(ctx, rec, 'expired');
            expired++;
          } else {
            ctx.tx.repo(pushSubscriptionRepo).put(rec.id, { ...d, failureCount: nextFailures, firstFailureAt }, { expectedRevision: rec.revision });
          }
          ctx.emit(pushFailed, { aggregate: { type: 'push_subscription', id: rec.id }, revision: rec.revision + 1, payload: {
            subscriptionId: rec.id, userDid: input.userDid, form: input.form, ...(tplForEvent ? { tpl: tplForEvent } : {}), reason: 'endpoint_rejected', attempt: 1,
          } });
          continue;
        }
        const topic = derivePushTopic(decodeBase64url(secretData.topicKey, 32), input.collapseTag);
        if (!TOPIC_RE.test(topic)) return err(appError('VALIDATION_FAILED'));
        const expUnixSec = Math.floor(now / 1000) + 12 * 3600;
        const vapidJwt = await relay.keyStore.signVapidJwt(d.vapidKeyId, d.pushOrigin, expUnixSec);
        attempted++;
        const resp = await relay.sender.send({
          endpoint: secretData.endpoint,
          ...(pinnedAddress ? { pinnedAddress } : {}),
          p256dh: secretData.p256dh,
          auth: secretData.auth,
          payloadJson,
          ttlSeconds,
          urgency: input.urg,
          topic,
          contentEncoding: 'aes128gcm',
          vapidJwt,
          applicationServerKey: vapid.applicationServerKey,
        });
        const nowIso = iso(now);
        if (resp.status >= 200 && resp.status < 300) {
          delivered++;
          const { firstFailureAt: _cleared, ...keep } = d;
          const saved = ctx.tx.repo(pushSubscriptionRepo).put(rec.id, { ...keep, failureCount: 0, lastSuccessAt: nowIso }, { expectedRevision: rec.revision });
          ctx.tx.repo(pushDedupeRepo).put(dedupeId, { at: nowIso }, { expectedRevision: prevSend?.revision ?? 0 });
          ctx.emit(pushSent, { aggregate: { type: 'push_subscription', id: rec.id }, revision: saved.ok ? saved.value.revision : rec.revision, payload: {
            subscriptionId: rec.id, userDid: input.userDid, form: input.form, ...(tplForEvent ? { tpl: tplForEvent } : {}), httpStatus: resp.status, attempt: 1,
          } });
        } else if (resp.status === 404 || resp.status === 410) {
          terminateSubscription(ctx, rec, 'expired');
          expired++;
          ctx.emit(pushFailed, { aggregate: { type: 'push_subscription', id: rec.id }, revision: rec.revision + 1, payload: {
            subscriptionId: rec.id, userDid: input.userDid, form: input.form, ...(tplForEvent ? { tpl: tplForEvent } : {}), reason: 'gone', httpStatus: resp.status, attempt: 1,
          } });
        } else {
          const reason = resp.status === 429 ? 'throttled' : (resp.status === 401 || resp.status === 403) ? 'rejected' : 'transient';
          const nextFailures = d.failureCount + 1;
          const firstFailureAt = d.firstFailureAt ?? nowIso;
          if (nextFailures >= MAX_CONSECUTIVE_FAILURES && now - Date.parse(firstFailureAt) >= FAILURE_EXPIRE_WINDOW_MS) {
            terminateSubscription(ctx, rec, 'expired');
            expired++;
          } else {
            ctx.tx.repo(pushSubscriptionRepo).put(rec.id, { ...d, failureCount: nextFailures, firstFailureAt }, { expectedRevision: rec.revision });
          }
          // Track multi-user 401/403 pattern per origin (5 distinct users within 5 min pauses origin 15 min).
          if (resp.status === 401 || resp.status === 403) {
            const recent = (pauseRec?.data.rejections ?? []).filter(r => now - Date.parse(r.at) <= ORIGIN_PAUSE_WINDOW_MS);
            const updated = [...recent, { userDid: input.userDid, at: nowIso }].slice(-100);
            const distinctUsers = new Set(updated.map(r => r.userDid)).size;
            const pausedUntil = distinctUsers >= ORIGIN_PAUSE_DISTINCT_USERS ? iso(now + ORIGIN_PAUSE_DURATION_MS) : pauseRec?.data.pausedUntil;
            pauseRepo.put(d.pushOrigin, { rejections: updated, ...(pausedUntil ? { pausedUntil } : {}) }, { expectedRevision: pauseRec?.revision ?? 0 });
          }
          ctx.emit(pushFailed, { aggregate: { type: 'push_subscription', id: rec.id }, revision: rec.revision + 1, payload: {
            subscriptionId: rec.id, userDid: input.userDid, form: input.form, ...(tplForEvent ? { tpl: tplForEvent } : {}), reason, httpStatus: resp.status, attempt: 1,
          } });
        }
      }
      return ok({ attempted, delivered, expired });
    },
  });

  /** Relay operator command: rotates the relay VAPID key pair (retiring old for 30d or revoking immediately if compromised). */
  const rotateKey = defineCommand({
    name: 'notify.push.rotate_key',
    module: MODULE,
    capability: 'notify.push.rotate_key',
    surface: 'relay',
    idempotent: true,
    input: z.strictObject({ reason: z.enum(['scheduled', 'compromised']) }),
    async handler(ctx, input) {
      if (ctx.actor.kind === 'anonymous') return err(appError('UNAUTHENTICATED'));
      const isOperator = ctx.actor.kind === 'system' || ctx.actor.roles.includes('operator') || ctx.actor.roles.includes('admin');
      if (!isOperator) return err(appError('FORBIDDEN'));
      const relay = options.relay;
      if (!relay) return err(appError('FEATURE_DISABLED'));
      const prev = relay.keyStore.current();
      const previousVapidKeyId = prev?.vapidKeyId ?? '';
      let created: { vapidKeyId: string; applicationServerKey: string; keyRecordId: string };
      try { created = await relay.keyStore.generate(); } catch { return err(appError('DEPENDENCY_UNAVAILABLE')); }
      const nowIso = iso(ctx.clock.now());
      if (prev) {
        if (input.reason === 'compromised') {
          await relay.keyStore.revoke(prev.vapidKeyId, nowIso);
          // Expire all active subscriptions bound to the compromised VAPID key and erase their secrets.
          let cursor: string | undefined;
          do {
            const page = ctx.tx.repo(pushSubscriptionRepo).query({ limit: 500, ...(cursor ? { cursor } : {}) });
            if (!page.ok) break;
            for (const rec of page.value.items) {
              if (rec.data.status === 'active' && rec.data.vapidKeyId === prev.vapidKeyId) {
                terminateSubscription(ctx, rec, 'expired');
              }
            }
            cursor = page.value.nextCursor;
          } while (cursor);
        } else {
          await relay.keyStore.retire(prev.vapidKeyId, nowIso);
        }
      }
      return ok({ vapidKeyId: created.vapidKeyId, previousVapidKeyId, keyRecordId: created.keyRecordId });
    },
  });

  /** Relay public query: returns the relay's current public VAPID applicationServerKey. */
  const getKey = defineQuery({
    name: 'notify.push.get_key',
    module: MODULE,
    capability: 'notify.push.read_key',
    surface: 'relay',
    auth: 'public',
    input: z.strictObject({}),
    handler() {
      const relay = options.relay;
      const cur = relay?.keyStore.current();
      if (!relay || !cur || cur.revoked) return err(appError('FEATURE_DISABLED'));
      return ok({ vapidKeyId: cur.vapidKeyId, applicationServerKey: cur.applicationServerKey, contact: cur.contact });
    },
  });

  /** Relay query: lists the user's subscriptions without endpoints, keys, or labels. */
  const listMine = defineQuery({
    name: 'notify.push.list_mine',
    module: MODULE,
    capability: 'notify.push.read_own',
    surface: 'relay',
    input: z.strictObject({}),
    handler(ctx: QueryContext) {
      if (ctx.actor.kind === 'anonymous') return err(appError('UNAUTHENTICATED'));
      const relay = options.relay;
      if (!relay) return err(appError('FEATURE_DISABLED'));
      if (ctx.actor.kind !== 'user') return err(appError('FORBIDDEN'));
      const deviceKeyId = relay.deviceKeyIdOf?.(ctx.actor.id) ?? `${ctx.actor.id}#default`;
      if (relay.isDeviceKeyActive && !relay.isDeviceKeyActive(ctx.actor.id, deviceKeyId)) {
        return err(appError('UNAUTHENTICATED'));
      }
      const page = ctx.tx.repo(pushSubscriptionRepo).query({ where: { owner: ctx.actor.id }, limit: 100 });
      if (!page.ok) return page;
      const items = page.value.items.map(r => ({
        subscriptionId: r.id,
        deviceKeyId: r.data.createdByKeyId,
        status: r.data.status,
        ...(r.data.lastSuccessAt ? { lastSuccessAt: r.data.lastSuccessAt } : {}),
      }));
      return ok({ items });
    },
  });

  /** Vault query: lists this vault's push targets joined with local device labels (never endpoints or keys). */
  const getLocal = defineQuery({
    name: 'notify.push.get_local',
    module: MODULE,
    capability: 'notify.push.read_local',
    input: z.strictObject({ relayId: z.string().min(1).max(253).optional() }),
    handler(ctx: QueryContext, input) {
      if (ctx.actor.kind !== 'user' || ctx.actor.id !== options.localPrincipal()) return err(appError('FORBIDDEN'));
      const page = ctx.tx.repo(pushTargetRepo).query({ where: { owner: ctx.actor.id }, limit: 100 });
      if (!page.ok) return page;
      const items = page.value.items
        .filter(r => !input.relayId || r.data.relayId === input.relayId)
        .map(r => ({
          pushTargetId: r.id,
          relayId: r.data.relayId,
          deviceKeyId: r.data.deviceKeyId,
          deviceLabel: options.vault?.deviceLabelOf?.(r.data.deviceKeyId) ?? r.data.deviceLabel,
          status: r.data.status,
          ...(r.data.lastSyncedAt ? { lastSuccessAt: r.data.lastSyncedAt } : {}),
        }));
      return ok({ items });
    },
  });

  /** Consumes notify.channel.opted_out (push): relay revokes & erases secrets; vault disables push target. */
  const onChannelOptedOut = defineSubscriber({
    name: 'notify.push_channel_opted_out',
    module: MODULE,
    events: [optedOut],
    async handler(ctx: ConsumerContext, env) {
      if (env.payload.channel !== 'push') return ok(undefined);
      if (options.relay && env.payload.relayId === options.relay.relayId) {
        const page = ctx.tx.repo(pushSubscriptionRepo).query({ where: { activeOwner: env.payload.userDid }, limit: 100 });
        if (!page.ok) return page;
        for (const rec of page.value.items) {
          const res = terminateSubscription(ctx, rec, 'revoked');
          if (!res.ok) return res;
        }
        return ok(undefined);
      }
      if (!options.relay && env.payload.userDid === options.localPrincipal()) {
        const page = ctx.tx.repo(pushTargetRepo).query({ where: { relay: env.payload.relayId }, limit: 100 });
        if (!page.ok) return page;
        for (const rec of page.value.items) {
          if (rec.data.status === 'pending' || rec.data.status === 'active') {
            if (options.vault?.pushManager) {
              try { await options.vault.pushManager.unsubscribe(); } catch { /* ignore */ }
            }
            const saved = ctx.tx.repo(pushTargetRepo).put(
              rec.id,
              { ...rec.data, enabled: false, status: 'disabled', endedAt: iso(ctx.clock.now()) },
              { expectedRevision: rec.revision },
            );
            if (!saved.ok) return saved;
          }
        }
      }
      return ok(undefined);
    },
  });

  /** Relay subscriber: revokes subscriptions created by a revoked device key, or expires those bound to a revoked VAPID key. */
  const onKeyRevoked = defineSubscriber({
    name: 'notify.push_key_revoked',
    module: MODULE,
    events: [keyRevokedEvent],
    handler(ctx: ConsumerContext, env) {
      if (!options.relay) return ok(undefined);
      const { keyId, purpose, relationship } = env.payload;
      if (purpose === 'device_signing' || purpose === undefined) {
        const page = ctx.tx.repo(pushSubscriptionRepo).query({ where: { deviceKey: keyId }, limit: 100 });
        if (!page.ok) return page;
        for (const rec of page.value.items) {
          const res = terminateSubscription(ctx, rec, 'revoked');
          if (!res.ok) return res;
        }
      }
      if (purpose === 'vapid' && relationship === 'relay_owned') {
        let cursor: string | undefined;
        do {
          const page = ctx.tx.repo(pushSubscriptionRepo).query({ limit: 500, ...(cursor ? { cursor } : {}) });
          if (!page.ok) return page;
          for (const rec of page.value.items) {
            if (rec.data.status === 'active' && rec.data.vapidKeyId === keyId) {
              const res = terminateSubscription(ctx, rec, 'expired');
              if (!res.ok) return res;
            }
          }
          cursor = page.value.nextCursor;
        } while (cursor);
      }
      return ok(undefined);
    },
  });

  return {
    enable, disable, subscribe, unsubscribe, send, rotateKey, getKey, listMine, getLocal,
    onChannelOptedOut, onKeyRevoked,
    all: [enable, disable, subscribe, unsubscribe, send, rotateKey, getKey, listMine, getLocal, onChannelOptedOut, onKeyRevoked] as const,
  };
}
