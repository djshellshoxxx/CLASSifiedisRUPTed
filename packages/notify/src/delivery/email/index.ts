// F13.S01.M02 (PS-102) Optional email delivery: explicit opt-in verification (128-bit 24h token), fixed content-free
// template registry, RFC 8058 one-click unsubscribe headers, VERP return paths, authenticated bounce suppression,
// complaint-to-withdrawal, and CTR-PRV-001:PRV-10 encrypted relay service copies erased on removal/withdrawal.
import {
  appError, decodableDid, defineCommand, defineErrors, defineEvent, defineQuery, defineRepo, defineSubscriber,
  err, ok, timestamp, z,
  type AppError, type CommandContext, type ConsumerContext, type QueryContext, type Result, type StoredRecord,
} from '@classrup/kernel';
import { classification } from '@classrup/privacy';
import { encodeBase64url } from '@classrup/security';
import { constantTimeEqual, hashHex, hmacToken, iso, maskEmail } from '../../shared.ts';
import { activeConsent, optedOut, type PrivacyConsentPort } from '../../preferences/opt/index.ts';

export const MODULE = 'F13.S01.M02';
export const VERIFY_TOKEN_TTL_MS = 24 * 3_600_000;
export const UNVERIFIED_PURGE_MS = 7 * 86_400_000;
export const HARD_BOUNCE_WINDOW_MS = 72 * 3_600_000;
export const HARD_BOUNCE_THRESHOLD = 2;
export const SOFT_BOUNCE_WINDOW_MS = 7 * 86_400_000;
export const SOFT_BOUNCE_THRESHOLD = 3;
export const MAX_EMAILS_PER_ADDRESS_PER_DAY = 20;
export const MAX_VERIFY_PER_USER_ADDRESS_PER_HOUR = 1;
export const MAX_VERIFY_PER_USER_ADDRESS_PER_DAY = 5;
export const MAX_VERIFY_PER_USER_PER_DAY = 5;
export const MAX_DISTINCT_ADDRESSES_PER_USER_PER_DAY = 3;
export const MAX_VERIFY_PER_RELAY_PER_HOUR = 500;
export const SEND_DEDUPE_WINDOW_MS = 10 * 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const LOCALE_RE = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8}){0,3}$/;
const RESERVED_DOMAINS = new Set(['localhost', 'local', 'internal', 'invalid', 'example', 'arpa']);
export const DEFAULT_DISPOSABLE_DOMAINS: ReadonlySet<string> = new Set([
  'mailinator.com',
  'guerrillamail.com',
  'tempmail.com',
  '10minutemail.com',
  'yopmail.com',
  'throwaway.email',
]);

export const EMAIL_KINDS = ['verify', 'notice', 'security_notice', 'activity', 'digest'] as const;
export type EmailKind = (typeof EMAIL_KINDS)[number];
export const SENDABLE_EMAIL_KINDS = ['notice', 'security_notice', 'activity', 'digest'] as const;
export type SendableEmailKind = (typeof SENDABLE_EMAIL_KINDS)[number];

/** Fixed generic content-free email template registry (never carries listing, message, amount, or counterparty text). */
export const EMAIL_TEMPLATES: Readonly<Record<EmailKind, Readonly<{ templateKey: string; subject: string; bodyLine: string }>>> = Object.freeze({
  verify: {
    templateKey: 'notify.tpl.email.verify',
    subject: 'Confirm your email for ClassRup notifications',
    bodyLine: 'Use the verification link to confirm your notification email address.',
  },
  notice: {
    templateKey: 'notify.tpl.email.notice',
    subject: 'You have a new notification on ClassRup',
    bodyLine: 'Open the ClassRup app to see it.',
  },
  security_notice: {
    templateKey: 'notify.tpl.email.security_notice',
    subject: 'Security alert on your ClassRup account',
    bodyLine: 'Open the ClassRup app to review a security update.',
  },
  activity: {
    templateKey: 'notify.tpl.email.activity',
    subject: 'New activity on ClassRup',
    bodyLine: 'Open the ClassRup app to view recent activity.',
  },
  digest: {
    templateKey: 'notify.tpl.email.digest',
    subject: 'Notifications waiting on ClassRup',
    bodyLine: 'Open the ClassRup app to see your notifications.',
  },
});

export const emailErrors = defineErrors({
  NOTIFY_EMAIL_ADDRESS_INVALID: { status: 422, retryable: false },
  NOTIFY_EMAIL_NOT_DELIVERABLE: { status: 409, retryable: false },
  NOTIFY_EMAIL_REPORT_UNVERIFIED: { status: 422, retryable: false },
});

/** Validates address syntax (V01), rejects reserved/disposable domains (V02), and normalizes IDN domain to punycode. */
export function normalizeAndValidateEmail(
  raw: string,
  extraDisposableDomains?: ReadonlySet<string>,
): Result<{ normalized: string; domain: string }, AppError> {
  const invalid = () => err(emailErrors.make('NOTIFY_EMAIL_ADDRESS_INVALID'));
  if (!raw || raw.length > 254) return invalid();
  // Reject control chars, whitespace, angle brackets (display names), quotes.
  if (/[\x00-\x20\x7f<>(),:;[\]\\"]/.test(raw)) return invalid();
  const at = raw.indexOf('@');
  if (at <= 0 || at !== raw.lastIndexOf('@')) return invalid();
  const local = raw.slice(0, at);
  const rawDomain = raw.slice(at + 1);
  if (local.length === 0 || local.length > 64 || local.startsWith('.') || local.endsWith('.') || local.includes('..')) return invalid();
  if (!rawDomain || !rawDomain.includes('.') || rawDomain.startsWith('.') || rawDomain.endsWith('.') || rawDomain.includes('..')) return invalid();
  let domain: string;
  try {
    domain = new URL(`https://${rawDomain}`).hostname.toLowerCase();
  } catch {
    return invalid();
  }
  if (!domain || !domain.includes('.') || domain.length > 253) return invalid();
  const normalized = `${local}@${domain}`;
  if (normalized.length > 254) return invalid();
  const labels = domain.split('.');
  const tld = labels[labels.length - 1] ?? '';
  if (RESERVED_DOMAINS.has(domain) || RESERVED_DOMAINS.has(tld) || labels.some(l => l.length === 0 || l.length > 63 || l.startsWith('-') || l.endsWith('-'))) {
    return invalid();
  }
  if (DEFAULT_DISPOSABLE_DOMAINS.has(domain) || extraDisposableDomains?.has(domain)) return invalid();
  return ok({ normalized, domain });
}

/** Computes the 16-char base64url VERP HMAC tag bound to a specific deliveryId. */
export function deriveVerpTag(verpKey: Uint8Array, deliveryId: string): string {
  return hmacToken(verpKey, deliveryId).slice(0, 16);
}

const emailTargetSchema = z.strictObject({
  userDid: decodableDid(),
  relayId: z.string().min(1).max(253),
  relayHost: z.string().min(1).max(253),
  address: z.string().min(3).max(254),
  locale: z.string().regex(LOCALE_RE),
  emailAddressId: z.string().min(1).max(64).optional(),
  status: z.enum(['pending', 'unverified', 'verified', 'bouncing', 'removed']),
  consentId: z.string().min(1).max(64),
  lastStatusSyncAt: timestamp().optional(),
  endedAt: timestamp().optional(),
});
export type EmailTarget = z.output<typeof emailTargetSchema>;

const emailAddressSchema = z.strictObject({
  userDid: decodableDid(),
  createdByKeyId: z.string().min(1).max(256),
  /** Encrypted normalized address (P3 PRV-10); absent after removal/withdrawal. */
  addressCipher: z.string().min(1).max(4096).optional(),
  addressHash: z.string().min(1).max(128),
  maskedAddress: z.string().min(3).max(260),
  /** BCP 47 locale (PRV-10 channel identifier); absent after removal/withdrawal. */
  locale: z.string().regex(LOCALE_RE).optional(),
  status: z.enum(['unverified', 'verified', 'bouncing', 'removed']),
  consentId: z.string().min(1).max(64),
  consentStatementCid: z.string().min(1).max(200),
  verifyTokenHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  verifyExpiresAt: timestamp().optional(),
  hardBounceAts: z.array(timestamp()).max(20),
  softBounceAts: z.array(timestamp()).max(20),
  hardBounces72h: z.int().min(0),
  softBounces7d: z.int().min(0),
  verifiedAt: timestamp().optional(),
  removedAt: timestamp().optional(),
  lastDeliveryAt: timestamp().optional(),
  createdAt: timestamp(),
});
export type EmailAddress = z.output<typeof emailAddressSchema>;

const emailDeliverySchema = z.strictObject({
  emailAddressId: z.string().min(1).max(64),
  userDid: decodableDid(),
  kind: z.enum(EMAIL_KINDS),
  templateKey: z.string().min(1).max(80),
  dispatchRef: z.string().min(1).max(128).optional(),
  status: z.enum(['queued', 'sent', 'settled', 'bounced', 'failed', 'cancelled']),
  attempts: z.int().min(0).max(3),
  transportMessageId: z.string().min(1).max(255).optional(),
  verpTag: z.string().min(1).max(32),
  bounceKind: z.enum(['hard', 'soft', 'complaint']).optional(),
  bounceSource: z.enum(['dsn', 'provider_webhook', 'feedback_loop']).optional(),
  cancelReason: z.enum(['address_removed', 'consent_withdrawn', 'deletion']).optional(),
  queuedAt: timestamp(),
  sentAt: timestamp().optional(),
});
export type EmailDelivery = z.output<typeof emailDeliverySchema>;

export const emailTargetRepo = defineRepo({ type: 'notify.email_target', schema: emailTargetSchema, indexes: {
  owner: d => d.userDid,
  relay: d => (d.status !== 'removed' ? `${d.userDid}\u0001${d.relayId}` : null),
} });

export const emailAddressRepo = defineRepo({ type: 'notify.email_address', schema: emailAddressSchema, indexes: {
  owner: d => d.userDid,
  activeOwner: d => (d.status !== 'removed' ? d.userDid : null),
  verifyHash: d => d.verifyTokenHash ?? null,
} });

export const emailDeliveryRepo = defineRepo({ type: 'notify.email_delivery', schema: emailDeliverySchema, indexes: {
  address: d => d.emailAddressId,
  messageId: d => d.transportMessageId ?? null,
  dispatchRef: d => (d.dispatchRef ? `${d.userDid}\u0001${d.dispatchRef}` : null),
} });

const emailCounterRepo = defineRepo({ type: 'notify.email_counter', schema: z.strictObject({ count: z.int().min(0), seen: z.array(z.string().max(128)).max(50).optional() }), indexes: {} });

classification.registerClassification({
  schema: 'notify.email_address',
  fields: {
    userDid: { class: 'P3', redact: 'drop' },
    addressCipher: { class: 'P3', redact: 'drop' },
    addressHash: { class: 'P3', redact: 'drop' },
    locale: { class: 'P3', redact: 'drop' },
    verifyTokenHash: { class: 'P3', redact: 'drop' },
  },
});

export const emailSent = defineEvent('notify.email.sent', 1, 'P2', z.strictObject({
  deliveryId: z.string().max(64),
  userDid: z.string().max(512),
  kind: z.enum(EMAIL_KINDS),
  attempt: z.int().min(1).max(3),
}));

export const emailBounced = defineEvent('notify.email.bounced', 1, 'P2', z.strictObject({
  emailAddressId: z.string().max(64),
  userDid: z.string().max(512),
  relayId: z.string().max(253),
  kind: z.enum(['hard', 'soft', 'complaint', 'unknown']),
  addressStatus: z.enum(['unverified', 'verified', 'bouncing', 'removed']),
  deliveryId: z.string().max(64).optional(),
  origin: z.enum(['relay', 'vault']),
}));

export interface OutgoingEmailMessage {
  readonly to: string;
  readonly locale: string;
  readonly kind: EmailKind;
  readonly templateKey: string;
  readonly subject: string;
  readonly textBody: string;
  readonly returnPath: string;
  readonly appOrigin: string;
  readonly verifyUrl?: string;
  readonly listUnsubscribe?: string;
  readonly listUnsubscribePost?: 'List-Unsubscribe=One-Click';
}

export interface EmailTransportPort {
  send(message: OutgoingEmailMessage): Promise<{ readonly accepted: boolean; readonly messageId?: string; readonly temporary?: boolean }>;
}

export interface EmailRelayOptions {
  readonly relayId: string;
  readonly mailDomain: string;
  readonly appOrigin: string;
  readonly verifyBaseUrl?: string;
  readonly transport?: EmailTransportPort;
  readonly addressHashKey: Uint8Array;
  readonly verpKey: Uint8Array;
  readonly storageCipher: {
    seal(plaintext: string, emailAddressId: string): Promise<string>;
    open(ciphertext: string, emailAddressId: string): Promise<string>;
  };
  randomBytes(length: number): Uint8Array;
  /** Opens sealed { address, locale } body of notify.email.add. */
  unsealAdd?(sealed: unknown): Promise<{ address: string; locale: string }>;
  /** UnsubscribeTokenPort from F13.S02.M03. */
  unsubscribeUrlFor(ctx: Pick<CommandContext, 'tx' | 'emit' | 'clock' | 'ids'>, consentId: string): Promise<Result<{ url: string; token: string }, AppError>>;
  /** RelayWithdrawalPort from F13.S02.M03 for verified complaints. */
  withdrawConsent(ctx: Pick<CommandContext, 'tx' | 'emit' | 'clock' | 'ids'>, consentId: string, via: 'unsubscribe_link' | 'relay_policy'): Promise<Result<unknown, AppError>>;
  /** Optional extra disposable domain blocklist. */
  readonly disposableDomains?: ReadonlySet<string>;
  /** Authenticates provider webhook bounce reports (V11). */
  verifyWebhookSignature?(report: { transportMessageId: string; kind: string; providerSignature?: string }): boolean;
  /** Checks whether a feedback-loop complaint came from a configured source (V11). */
  isConfiguredFeedbackSource?(report: { transportMessageId: string; providerSignature?: string }): boolean;
  /** Active device key check (V10). */
  isDeviceKeyActive?(userDid: string, deviceKeyId: string): boolean;
  deviceKeyIdOf?(actorId: string): string;
}

export interface EmailVaultOptions {
  readonly privacy: PrivacyConsentPort;
  defaultLocale(): string;
  isDeletionPending?(): boolean;
  sealForRelay?(relayId: string, body: { address: string; locale: string }): Promise<unknown>;
  submitAdd?(relayId: string, req: { consentId: string; sealed: unknown }): Promise<{ emailAddressId: string; status: 'unverified'; maskedAddress: string; verifyExpiresAt: string }>;
  queueRelayRemove?(relayId: string, emailAddressId: string): Promise<'prepared' | 'transport_acknowledged' | 'done'>;
  fetchRelayStatus?(relayId: string): Promise<{ emailAddressId?: string; status: 'unverified' | 'verified' | 'bouncing' | 'removed' }>;
}

export interface EmailOptions {
  localPrincipal(): string;
  readonly vault?: EmailVaultOptions;
  readonly relay?: EmailRelayOptions;
}

type WriteCtx = Pick<CommandContext, 'tx' | 'emit' | 'clock' | 'ids'>;

function consumeCounter(ctx: WriteCtx, key: string, limit: number, windowMs: number): boolean {
  const repo = ctx.tx.repo(emailCounterRepo);
  const id = `${key}/${Math.floor(ctx.clock.now() / windowMs)}`;
  const cur = repo.get(id);
  if ((cur?.data.count ?? 0) >= limit) return false;
  return repo.put(id, { count: (cur?.data.count ?? 0) + 1 }, { expectedRevision: cur?.revision ?? 0 }).ok;
}

function trackDistinctAddress(ctx: WriteCtx, userDid: string, addressHash: string): boolean {
  const repo = ctx.tx.repo(emailCounterRepo);
  const id = `distinct/${userDid}/${Math.floor(ctx.clock.now() / DAY_MS)}`;
  const cur = repo.get(id);
  const seen = cur?.data.seen ?? [];
  if (seen.includes(addressHash)) return true;
  if (seen.length >= MAX_DISTINCT_ADDRESSES_PER_USER_PER_DAY) return false;
  return repo.put(id, { count: seen.length + 1, seen: [...seen, addressHash] }, { expectedRevision: cur?.revision ?? 0 }).ok;
}

const addBodySchema = z.strictObject({
  address: z.string().min(3).max(254),
  locale: z.string().regex(LOCALE_RE),
});

export function emailDefinitions(options: EmailOptions) {
  const localActor = (ctx: Pick<CommandContext, 'actor'>) =>
    ctx.actor.kind === 'user' && ctx.actor.id === options.localPrincipal() ? ctx.actor.id : undefined;

  function cancelQueuedDeliveries(ctx: WriteCtx, emailAddressId: string, reason: 'address_removed' | 'consent_withdrawn' | 'deletion'): void {
    const repo = ctx.tx.repo(emailDeliveryRepo);
    const page = repo.query({ where: { address: emailAddressId }, limit: 200 });
    if (!page.ok) return;
    for (const del of page.value.items) {
      if (del.data.status === 'queued') {
        repo.put(del.id, { ...del.data, status: 'cancelled', cancelReason: reason }, { expectedRevision: del.revision });
      }
    }
  }

  function eraseRelayAddress(ctx: WriteCtx, rec: StoredRecord<EmailAddress>, cancelReason: 'address_removed' | 'consent_withdrawn' | 'deletion'): Result<StoredRecord<EmailAddress>, AppError> {
    if (rec.data.status === 'removed' && rec.data.addressCipher === undefined && rec.data.locale === undefined) return ok(rec);
    cancelQueuedDeliveries(ctx, rec.id, cancelReason);
    const { addressCipher: _c, locale: _l, verifyTokenHash: _th, verifyExpiresAt: _te, ...rest } = rec.data;
    return ctx.tx.repo(emailAddressRepo).put(
      rec.id,
      { ...rest, status: 'removed', removedAt: iso(ctx.clock.now()) },
      { expectedRevision: rec.revision },
    );
  }

  /** Vault command: validates address, checks notify_email privacy + channel consent, stores vault target, seals & calls relay add. */
  const enable = defineCommand({
    name: 'notify.email.enable',
    module: MODULE,
    capability: 'notify.email.enable',
    idempotent: true,
    input: z.strictObject({
      relayId: z.string().min(1).max(253),
      address: z.string().min(3).max(254),
      relayHost: z.string().min(1).max(253).optional(),
    }),
    async handler(ctx, input): Promise<Result<{
      emailTargetId: string;
      emailAddressId?: string;
      status: 'pending' | 'unverified';
      maskedAddress: string;
      verifyExpiresAt?: string;
    }, AppError>> {
      const principal = localActor(ctx);
      if (!principal) return err(appError('FORBIDDEN'));
      const vault = options.vault;
      if (!vault) return err(appError('FEATURE_DISABLED'));
      const validated = normalizeAndValidateEmail(input.address);
      if (!validated.ok) return validated;
      const { normalized } = validated.value;
      const privacy = vault.privacy.check({ purpose: 'notify_email' });
      if (!privacy.granted) return err(appError('PRECONDITION_FAILED'));
      const now = ctx.clock.now();
      const consent = activeConsent(ctx.tx, principal, input.relayId, 'email', now);
      if (!consent) return err(appError('PRECONDITION_FAILED'));
      const locale = vault.defaultLocale();
      if (!LOCALE_RE.test(locale)) return err(appError('VALIDATION_FAILED'));
      const repo = ctx.tx.repo(emailTargetRepo);
      const existingPage = repo.query({ where: { relay: `${principal}\u0001${input.relayId}` }, limit: 2 });
      if (!existingPage.ok) return existingPage;
      const existing = existingPage.value.items[0];
      const masked = maskEmail(normalized);
      if (existing && existing.data.address === normalized && (existing.data.status === 'unverified' || existing.data.status === 'verified')) {
        return ok({
          emailTargetId: existing.id,
          ...(existing.data.emailAddressId ? { emailAddressId: existing.data.emailAddressId } : {}),
          status: existing.data.status === 'verified' ? ('unverified' as const) : ('unverified' as const),
          maskedAddress: masked,
        });
      }
      let status: 'pending' | 'unverified' = 'pending';
      let emailAddressId: string | undefined;
      let verifyExpiresAt: string | undefined;
      if (vault.submitAdd) {
        try {
          const sealed = vault.sealForRelay ? await vault.sealForRelay(input.relayId, { address: normalized, locale }) : { address: normalized, locale };
          const accepted = await vault.submitAdd(input.relayId, { consentId: consent.id, sealed });
          emailAddressId = accepted.emailAddressId;
          status = accepted.status;
          verifyExpiresAt = accepted.verifyExpiresAt;
        } catch (e) {
          if (typeof e === 'object' && e !== null && 'code' in e && typeof (e as { code: unknown }).code === 'string') {
            return err(e as AppError);
          }
          return err(appError('DEPENDENCY_UNAVAILABLE'));
        }
      }
      const targetId = existing?.id ?? ctx.ids.next();
      const data: EmailTarget = {
        userDid: principal,
        relayId: input.relayId,
        relayHost: input.relayHost ?? input.relayId,
        address: normalized,
        locale,
        ...(emailAddressId ? { emailAddressId } : {}),
        status,
        consentId: consent.id,
        ...(status === 'unverified' ? { lastStatusSyncAt: iso(now) } : {}),
      };
      const saved = repo.put(targetId, data, { expectedRevision: existing?.revision ?? 0 });
      if (!saved.ok) return saved;
      return ok({
        emailTargetId: targetId,
        ...(emailAddressId ? { emailAddressId } : {}),
        status,
        maskedAddress: masked,
        ...(verifyExpiresAt ? { verifyExpiresAt } : {}),
      });
    },
  });

  /** Vault command: marks email target removed and queues relay removal. */
  const disable = defineCommand({
    name: 'notify.email.disable',
    module: MODULE,
    capability: 'notify.email.disable',
    idempotent: true,
    input: z.strictObject({ emailTargetId: z.string().min(1).max(64), expectedRevision: z.int().min(1) }),
    async handler(ctx, input) {
      const principal = localActor(ctx);
      const repo = ctx.tx.repo(emailTargetRepo);
      const rec = principal ? repo.get(input.emailTargetId) : undefined;
      if (!principal || !rec || rec.data.userDid !== principal) return err(appError('NOT_FOUND'));
      if (rec.data.status === 'removed') {
        return ok({ emailTargetId: rec.id, status: 'removed' as const, revision: rec.revision, relaySync: 'done' as const });
      }
      if (rec.revision !== input.expectedRevision) return err(appError('CONFLICT_REVISION', { params: { currentRevision: rec.revision } }));
      let relaySync: 'prepared' | 'transport_acknowledged' | 'done' = 'prepared';
      if (rec.data.emailAddressId && options.vault?.queueRelayRemove) {
        relaySync = await options.vault.queueRelayRemove(rec.data.relayId, rec.data.emailAddressId);
      } else if (!rec.data.emailAddressId) {
        relaySync = 'done';
      }
      const saved = repo.put(
        rec.id,
        { ...rec.data, status: 'removed', endedAt: iso(ctx.clock.now()) },
        { expectedRevision: rec.revision },
      );
      if (!saved.ok) return saved;
      return ok({ emailTargetId: rec.id, status: 'removed' as const, revision: saved.value.revision, relaySync });
    },
  });

  /** Vault command: mirrors relay status into the vault email target and emits vault-local notify.email.bounced on bouncing. */
  const syncStatus = defineCommand({
    name: 'notify.email.sync_status',
    module: MODULE,
    capability: 'notify.email.sync_status',
    idempotent: true,
    input: z.strictObject({ relayId: z.string().min(1).max(253) }),
    async handler(ctx, input) {
      const principal = localActor(ctx);
      if (!principal) return err(appError('FORBIDDEN'));
      const vault = options.vault;
      if (!vault?.fetchRelayStatus) return err(appError('DEPENDENCY_UNAVAILABLE'));
      const repo = ctx.tx.repo(emailTargetRepo);
      const page = repo.query({ where: { relay: `${principal}\u0001${input.relayId}` }, limit: 2 });
      if (!page.ok) return page;
      const rec = page.value.items[0];
      if (!rec) return err(appError('NOT_FOUND'));
      let remote: { emailAddressId?: string; status: 'unverified' | 'verified' | 'bouncing' | 'removed' };
      try { remote = await vault.fetchRelayStatus(input.relayId); } catch { return err(appError('DEPENDENCY_UNAVAILABLE')); }
      const changed = remote.status !== rec.data.status;
      const nowIso = iso(ctx.clock.now());
      const saved = repo.put(
        rec.id,
        {
          ...rec.data,
          ...(remote.emailAddressId ? { emailAddressId: remote.emailAddressId } : {}),
          status: remote.status,
          lastStatusSyncAt: nowIso,
          ...(remote.status === 'removed' ? { endedAt: nowIso } : {}),
        },
        { expectedRevision: rec.revision },
      );
      if (!saved.ok) return saved;
      if (changed && remote.status === 'bouncing') {
        ctx.emit(emailBounced, {
          aggregate: { type: 'email_target', id: rec.id },
          revision: saved.value.revision,
          payload: {
            emailAddressId: remote.emailAddressId ?? rec.data.emailAddressId ?? rec.id,
            userDid: principal,
            relayId: input.relayId,
            kind: 'unknown',
            addressStatus: 'bouncing',
            origin: 'vault',
          },
        });
      }
      return ok({ emailTargetId: rec.id, status: remote.status, changed });
    },
  });

  /** Relay command: stores encrypted EmailAddress copy, issues 128-bit 24h verification token, and sends verification mail. */
  const add = defineCommand({
    name: 'notify.email.add',
    module: MODULE,
    capability: 'notify.email.add',
    surface: 'relay',
    idempotent: true,
    input: z.strictObject({ consentId: z.string().min(1).max(64), sealed: z.unknown() }),
    async handler(ctx, input) {
      if (ctx.actor.kind === 'anonymous') return err(appError('UNAUTHENTICATED'));
      const relay = options.relay;
      if (!relay || !relay.transport) return err(appError('FEATURE_DISABLED'));
      if (ctx.actor.kind !== 'user') return err(appError('FORBIDDEN'));
      const userDid = ctx.actor.id;
      const deviceKeyId = relay.deviceKeyIdOf?.(userDid) ?? `${userDid}#default`;
      if (relay.isDeviceKeyActive && !relay.isDeviceKeyActive(userDid, deviceKeyId)) {
        return err(appError('UNAUTHENTICATED'));
      }
      const now = ctx.clock.now();
      const consent = activeConsent(ctx.tx, userDid, relay.relayId, 'email', now);
      if (!consent || consent.id !== input.consentId) return err(appError('PRECONDITION_FAILED'));
      let rawBody: unknown;
      try {
        rawBody = relay.unsealAdd ? await relay.unsealAdd(structuredClone(input.sealed)) : structuredClone(input.sealed);
      } catch {
        return err(appError('VALIDATION_FAILED'));
      }
      const parsed = addBodySchema.safeParse(rawBody);
      if (!parsed.success) return err(appError('VALIDATION_FAILED'));
      const validated = normalizeAndValidateEmail(parsed.data.address, relay.disposableDomains);
      if (!validated.ok) return validated;
      const { normalized } = validated.value;
      const addressHash = hmacToken(relay.addressHashKey, normalized);
      const masked = maskEmail(normalized);
      const repo = ctx.tx.repo(emailAddressRepo);
      const existingPage = repo.query({ where: { activeOwner: userDid }, limit: 2 });
      if (!existingPage.ok) return existingPage;
      const existing = existingPage.value.items[0];
      // Idempotent if same verified/unverified address is already stored and not bouncing (and not expired token).
      if (existing && existing.data.addressHash === addressHash && existing.data.status === 'verified') {
        return ok({
          emailAddressId: existing.id,
          status: 'unverified' as const,
          maskedAddress: masked,
          verifyExpiresAt: iso(now + VERIFY_TOKEN_TTL_MS),
        });
      }
      // Rate limits (V05 & V09): per (user, address) 1/hr & 5/day, per user 3 distinct & 5/day, relay-wide 500/hr.
      if (!trackDistinctAddress(ctx, userDid, addressHash) ||
        !consumeCounter(ctx, `verify_ua_h/${userDid}/${addressHash}`, MAX_VERIFY_PER_USER_ADDRESS_PER_HOUR, HOUR_MS) ||
        !consumeCounter(ctx, `verify_ua_d/${userDid}/${addressHash}`, MAX_VERIFY_PER_USER_ADDRESS_PER_DAY, DAY_MS) ||
        !consumeCounter(ctx, `verify_u_d/${userDid}`, MAX_VERIFY_PER_USER_PER_DAY, DAY_MS) ||
        !consumeCounter(ctx, 'verify_relay_h', MAX_VERIFY_PER_RELAY_PER_HOUR, HOUR_MS)) {
        return err(appError('RATE_LIMITED', { retryAfterMs: HOUR_MS }));
      }
      // If user previously had another active address, remove and erase it first (invariant: <= 1 non-removed per user/relay).
      let targetId: string;
      let expectedRevision = 0;
      if (existing && existing.data.addressHash === addressHash && (existing.data.status === 'bouncing' || existing.data.status === 'unverified')) {
        targetId = existing.id;
        expectedRevision = existing.revision;
      } else {
        if (existing) eraseRelayAddress(ctx, existing, 'address_removed');
        targetId = ctx.ids.next();
      }
      const verifyToken = encodeBase64url(relay.randomBytes(16)); // 128-bit verification token
      const verifyTokenHash = hashHex(verifyToken);
      const verifyExpiresAt = iso(now + VERIFY_TOKEN_TTL_MS);
      const addressCipher = await relay.storageCipher.seal(normalized, targetId);
      const nowIso = iso(now);
      const data: EmailAddress = {
        userDid,
        createdByKeyId: deviceKeyId,
        addressCipher,
        addressHash,
        maskedAddress: masked,
        locale: parsed.data.locale,
        status: 'unverified',
        consentId: consent.id,
        consentStatementCid: consent.data.statementCid,
        verifyTokenHash,
        verifyExpiresAt,
        hardBounceAts: [],
        softBounceAts: [],
        hardBounces72h: 0,
        softBounces7d: 0,
        createdAt: existing && targetId === existing.id ? existing.data.createdAt : nowIso,
      };
      const saved = repo.put(targetId, data, { expectedRevision });
      if (!saved.ok) return saved;
      // Send verification email through EmailTransportPort (never leaks token into logs/events).
      const deliveryId = ctx.ids.next();
      const verpTag = deriveVerpTag(relay.verpKey, deliveryId);
      const tpl = EMAIL_TEMPLATES.verify;
      const verifyBase = (relay.verifyBaseUrl ?? `https://${relay.relayId}/verify`).replace(/\/+$/, '');
      const verifyUrl = `${verifyBase}/${verifyToken}`;
      const sent = await relay.transport.send({
        to: normalized,
        locale: parsed.data.locale,
        kind: 'verify',
        templateKey: tpl.templateKey,
        subject: tpl.subject,
        textBody: `${tpl.bodyLine} ${verifyUrl}`,
        returnPath: `bounce+${deliveryId}.${verpTag}@${relay.mailDomain}`,
        appOrigin: relay.appOrigin,
        verifyUrl,
      });
      ctx.tx.repo(emailDeliveryRepo).put(deliveryId, {
        emailAddressId: targetId,
        userDid,
        kind: 'verify',
        templateKey: tpl.templateKey,
        status: sent.accepted ? 'sent' : 'failed',
        attempts: 1,
        ...(sent.messageId ? { transportMessageId: sent.messageId } : {}),
        verpTag,
        queuedAt: nowIso,
        ...(sent.accepted ? { sentAt: nowIso } : {}),
      }, { expectedRevision: 0 });
      return ok({ emailAddressId: targetId, status: 'unverified' as const, maskedAddress: masked, verifyExpiresAt });
    },
  });

  /** Relay public command: verifies a 128-bit token within 24h, transitioning unverified -> verified. */
  const verify = defineCommand({
    name: 'notify.email.verify',
    module: MODULE,
    capability: 'notify.email.verify',
    surface: 'relay',
    auth: 'public',
    idempotent: true,
    input: z.strictObject({ token: z.string().min(1).max(256) }),
    handler(ctx, input) {
      const relay = options.relay;
      if (!relay || !relay.transport) return err(appError('FEATURE_DISABLED'));
      const tokenHash = hashHex(input.token);
      const repo = ctx.tx.repo(emailAddressRepo);
      const page = repo.query({ where: { verifyHash: tokenHash }, limit: 2 });
      const rec = page.ok ? page.value.items.find(r => r.data.verifyTokenHash !== undefined && constantTimeEqual(r.data.verifyTokenHash, tokenHash)) : undefined;
      if (!rec) return err(appError('NOT_FOUND'));
      if (rec.data.status === 'verified') return ok({ emailAddressId: rec.id, status: 'verified' as const });
      if (rec.data.status !== 'unverified') return err(appError('NOT_FOUND'));
      const now = ctx.clock.now();
      if (!rec.data.verifyExpiresAt || Date.parse(rec.data.verifyExpiresAt) <= now) return err(appError('EXPIRED'));
      // Keep verifyTokenHash cleared only? Wait: spec says "Verification link clicked twice; the second click returns success without change."
      // Storing a verified state while retaining the hash would keep it idempotent, OR clearing token prevents reuse after expiry.
      // Wait: spec edge_cases says: "Verification link clicked twice; the second click returns success without change."
      // Let's keep verifyTokenHash on the verified record (as a non-secret SHA-256 hash) while clearing verifyExpiresAt, and erasing verifyTokenHash on removal!
      const { verifyExpiresAt: _exp, ...rest } = rec.data;
      const saved = repo.put(rec.id, { ...rest, status: 'verified', verifiedAt: iso(now) }, { expectedRevision: rec.revision });
      return saved.ok ? ok({ emailAddressId: rec.id, status: 'verified' as const }) : saved;
    },
  });

  /** Relay command: removes address, erases addressCipher & locale immediately (PRV-10), and cancels queued deliveries. */
  const remove = defineCommand({
    name: 'notify.email.remove',
    module: MODULE,
    capability: 'notify.email.remove',
    surface: 'relay',
    idempotent: true,
    input: z.strictObject({ emailAddressId: z.string().min(1).max(64) }),
    handler(ctx, input) {
      if (ctx.actor.kind === 'anonymous') return err(appError('UNAUTHENTICATED'));
      const relay = options.relay;
      if (!relay) return err(appError('FEATURE_DISABLED'));
      if (ctx.actor.kind !== 'user') return err(appError('FORBIDDEN'));
      const deviceKeyId = relay.deviceKeyIdOf?.(ctx.actor.id) ?? `${ctx.actor.id}#default`;
      if (relay.isDeviceKeyActive && !relay.isDeviceKeyActive(ctx.actor.id, deviceKeyId)) {
        return err(appError('UNAUTHENTICATED'));
      }
      const rec = ctx.tx.repo(emailAddressRepo).get(input.emailAddressId);
      if (!rec || rec.data.userDid !== ctx.actor.id) return err(appError('NOT_FOUND'));
      const erased = eraseRelayAddress(ctx, rec, 'address_removed');
      return erased.ok ? ok({ emailAddressId: rec.id, status: 'removed' as const }) : erased;
    },
  });

  /** Relay internal command (callable ONLY by F13.S02.M01 gate): sends generic content-free email with RFC 8058 unsubscribe & VERP. */
  const send = defineCommand({
    name: 'notify.email.send',
    module: MODULE,
    capability: 'notify.email.send',
    surface: 'relay',
    idempotent: true,
    input: z.strictObject({
      userDid: decodableDid(),
      kind: z.enum(SENDABLE_EMAIL_KINDS),
      dispatchRef: z.string().min(1).max(128),
    }),
    async handler(ctx, input) {
      if (ctx.actor.kind !== 'system' && ctx.actor.kind !== 'relay') return err(appError('FORBIDDEN'));
      const relay = options.relay;
      if (!relay || !relay.transport) return err(appError('FEATURE_DISABLED'));
      const now = ctx.clock.now();
      const consent = activeConsent(ctx.tx, input.userDid, relay.relayId, 'email', now);
      if (!consent) return err(appError('PRECONDITION_FAILED'));
      // Deduplicate on dispatchRef within 10 minutes.
      const delRepo = ctx.tx.repo(emailDeliveryRepo);
      const dupPage = delRepo.query({ where: { dispatchRef: `${input.userDid}\u0001${input.dispatchRef}` }, limit: 2 });
      if (dupPage.ok && dupPage.value.items[0] && now - Date.parse(dupPage.value.items[0].data.queuedAt) < SEND_DEDUPE_WINDOW_MS) {
        const prev = dupPage.value.items[0];
        return ok({ deliveryId: prev.id, status: prev.data.status === 'sent' ? ('sent' as const) : ('queued' as const) });
      }
      // Require a verified, non-bouncing address (V07).
      const addrPage = ctx.tx.repo(emailAddressRepo).query({ where: { activeOwner: input.userDid }, limit: 2 });
      if (!addrPage.ok) return addrPage;
      const addr = addrPage.value.items[0];
      if (!addr || addr.data.status !== 'verified' || !addr.data.addressCipher || !addr.data.locale) {
        return err(emailErrors.make('NOTIFY_EMAIL_NOT_DELIVERABLE'));
      }
      if (!consumeCounter(ctx, `send_day/${addr.id}`, MAX_EMAILS_PER_ADDRESS_PER_DAY, DAY_MS)) {
        return err(emailErrors.make('NOTIFY_EMAIL_NOT_DELIVERABLE'));
      }
      const unsub = await relay.unsubscribeUrlFor(ctx, consent.id);
      if (!unsub.ok) return unsub;
      let addressPlain: string;
      try { addressPlain = await relay.storageCipher.open(addr.data.addressCipher, addr.id); } catch {
        return err(appError('DEPENDENCY_UNAVAILABLE'));
      }
      const deliveryId = ctx.ids.next();
      const verpTag = deriveVerpTag(relay.verpKey, deliveryId);
      const tpl = EMAIL_TEMPLATES[input.kind];
      const nowIso = iso(now);
      const transportResp = await relay.transport.send({
        to: addressPlain,
        locale: addr.data.locale,
        kind: input.kind,
        templateKey: tpl.templateKey,
        subject: tpl.subject,
        textBody: `${tpl.bodyLine} ${relay.appOrigin}`,
        returnPath: `bounce+${deliveryId}.${verpTag}@${relay.mailDomain}`,
        appOrigin: relay.appOrigin,
        listUnsubscribe: `<${unsub.value.url}>`,
        listUnsubscribePost: 'List-Unsubscribe=One-Click',
      });
      const status = transportResp.accepted ? 'sent' : transportResp.temporary ? 'queued' : 'failed';
      const delivery: EmailDelivery = {
        emailAddressId: addr.id,
        userDid: input.userDid,
        kind: input.kind,
        templateKey: tpl.templateKey,
        dispatchRef: input.dispatchRef,
        status,
        attempts: 1,
        ...(transportResp.messageId ? { transportMessageId: transportResp.messageId } : {}),
        verpTag,
        queuedAt: nowIso,
        ...(status === 'sent' ? { sentAt: nowIso } : {}),
      };
      const savedDel = delRepo.put(deliveryId, delivery, { expectedRevision: 0 });
      if (!savedDel.ok) return savedDel;
      if (status === 'sent') {
        ctx.tx.repo(emailAddressRepo).put(addr.id, { ...addr.data, lastDeliveryAt: nowIso }, { expectedRevision: addr.revision });
        ctx.emit(emailSent, {
          aggregate: { type: 'email_delivery', id: deliveryId },
          revision: savedDel.value.revision,
          payload: { deliveryId, userDid: input.userDid, kind: input.kind, attempt: 1 },
        });
      }
      if (status === 'failed') return err(appError('DEPENDENCY_UNAVAILABLE'));
      return ok({ deliveryId, status: status === 'sent' ? ('sent' as const) : ('queued' as const) });
    },
  });

  /** Relay internal command: authenticates bounce/complaint reports, enforces bounce thresholds, and withdraws consent on complaints. */
  const reportBounce = defineCommand({
    name: 'notify.email.report_bounce',
    module: MODULE,
    capability: 'notify.email.report_bounce',
    surface: 'relay',
    idempotent: true,
    input: z.strictObject({
      transportMessageId: z.string().min(1).max(255),
      verpTag: z.string().min(1).max(32).optional(),
      kind: z.enum(['hard', 'soft', 'complaint']),
      source: z.enum(['dsn', 'provider_webhook', 'feedback_loop']),
      providerSignature: z.string().min(1).max(512).optional(),
      diagnosticCode: z.string().max(256).optional(),
    }),
    async handler(ctx, input) {
      if (ctx.actor.kind !== 'system' && ctx.actor.kind !== 'relay') return err(appError('FORBIDDEN'));
      const relay = options.relay;
      if (!relay) return err(appError('FEATURE_DISABLED'));
      const delRepo = ctx.tx.repo(emailDeliveryRepo);
      const page = delRepo.query({ where: { messageId: input.transportMessageId }, limit: 2 });
      const delivery = page.ok ? page.value.items[0] : undefined;
      if (!delivery) return err(appError('NOT_FOUND'));
      // V11: authenticate bounce/complaint report strictly before changing any state.
      if (input.source === 'dsn') {
        if (!input.verpTag || !constantTimeEqual(delivery.data.verpTag, input.verpTag)) {
          return err(emailErrors.make('NOTIFY_EMAIL_REPORT_UNVERIFIED'));
        }
      } else if (input.source === 'provider_webhook') {
        if (!relay.verifyWebhookSignature?.({ transportMessageId: input.transportMessageId, kind: input.kind, ...(input.providerSignature ? { providerSignature: input.providerSignature } : {}) })) {
          return err(emailErrors.make('NOTIFY_EMAIL_REPORT_UNVERIFIED'));
        }
      } else if (input.source === 'feedback_loop') {
        if (!relay.isConfiguredFeedbackSource?.({ transportMessageId: input.transportMessageId, ...(input.providerSignature ? { providerSignature: input.providerSignature } : {}) })) {
          return err(emailErrors.make('NOTIFY_EMAIL_REPORT_UNVERIFIED'));
        }
      }
      const addrRepo = ctx.tx.repo(emailAddressRepo);
      const addr = addrRepo.get(delivery.data.emailAddressId);
      if (!addr) return err(appError('NOT_FOUND'));
      // Idempotency on (transportMessageId, kind, source).
      if (delivery.data.status === 'bounced' && delivery.data.bounceKind === input.kind && delivery.data.bounceSource === input.source) {
        return ok({ deliveryId: delivery.id, deliveryStatus: delivery.data.status, addressStatus: addr.data.status });
      }
      // Settled deliveries remain settled, while address bounce counters still apply (spec requirement).
      let deliveryStatus = delivery.data.status;
      if (delivery.data.status === 'sent' || delivery.data.status === 'queued') {
        const updatedDel = delRepo.put(
          delivery.id,
          { ...delivery.data, status: 'bounced', bounceKind: input.kind, bounceSource: input.source },
          { expectedRevision: delivery.revision },
        );
        if (!updatedDel.ok) return updatedDel;
        deliveryStatus = 'bounced';
      }
      const now = ctx.clock.now();
      const nowIso = iso(now);
      let addressStatus = addr.data.status;
      if (input.kind === 'complaint') {
        // Verified complaint acts as one-click unsubscribe -> withdraws consent & erases address.
        await relay.withdrawConsent(ctx, addr.data.consentId, 'unsubscribe_link');
        const erased = eraseRelayAddress(ctx, addr, 'consent_withdrawn');
        if (!erased.ok) return erased;
        addressStatus = 'removed';
      } else if (addr.data.status === 'verified') {
        const hardAts = addr.data.hardBounceAts.filter(t => now - Date.parse(t) <= HARD_BOUNCE_WINDOW_MS);
        const softAts = addr.data.softBounceAts.filter(t => now - Date.parse(t) <= SOFT_BOUNCE_WINDOW_MS);
        if (input.kind === 'hard') hardAts.push(nowIso);
        if (input.kind === 'soft') softAts.push(nowIso);
        const triggerBouncing =
          (input.kind === 'hard' && (hardAts.length >= HARD_BOUNCE_THRESHOLD || input.source === 'provider_webhook')) ||
          (input.kind === 'soft' && softAts.length >= SOFT_BOUNCE_THRESHOLD);
        addressStatus = triggerBouncing ? 'bouncing' : 'verified';
        const savedAddr = addrRepo.put(
          addr.id,
          {
            ...addr.data,
            hardBounceAts: hardAts.slice(-20),
            softBounceAts: softAts.slice(-20),
            hardBounces72h: hardAts.length,
            softBounces7d: softAts.length,
            status: addressStatus,
          },
          { expectedRevision: addr.revision },
        );
        if (!savedAddr.ok) return savedAddr;
      }
      ctx.emit(emailBounced, {
        aggregate: { type: 'email_address', id: addr.id },
        revision: addr.revision + 1,
        payload: {
          emailAddressId: addr.id,
          userDid: addr.data.userDid,
          relayId: relay.relayId,
          kind: input.kind,
          addressStatus,
          deliveryId: delivery.id,
          origin: 'relay',
        },
      });
      return ok({ deliveryId: delivery.id, deliveryStatus, addressStatus });
    },
  });

  /** Relay query: returns masked address & status for the authenticated user (never cleartext address). */
  const getMine = defineQuery({
    name: 'notify.email.get_mine',
    module: MODULE,
    capability: 'notify.email.read_own',
    surface: 'relay',
    input: z.strictObject({}),
    handler(ctx: QueryContext): Result<{
      emailAddressId?: string;
      maskedAddress?: string;
      status: EmailAddress['status'];
      lastDeliveryAt?: string;
    }, AppError> {
      if (ctx.actor.kind === 'anonymous') return err(appError('UNAUTHENTICATED'));
      const relay = options.relay;
      if (!relay || !relay.transport) return err(appError('FEATURE_DISABLED'));
      if (ctx.actor.kind !== 'user') return err(appError('FORBIDDEN'));
      const deviceKeyId = relay.deviceKeyIdOf?.(ctx.actor.id) ?? `${ctx.actor.id}#default`;
      if (relay.isDeviceKeyActive && !relay.isDeviceKeyActive(ctx.actor.id, deviceKeyId)) {
        return err(appError('UNAUTHENTICATED'));
      }
      const page = ctx.tx.repo(emailAddressRepo).query({ where: { activeOwner: ctx.actor.id }, limit: 2 });
      if (!page.ok) return page;
      const rec = page.value.items[0];
      if (!rec) return ok({ status: 'removed' as const });
      return ok({
        emailAddressId: rec.id,
        maskedAddress: rec.data.maskedAddress,
        status: rec.data.status,
        ...(rec.data.lastDeliveryAt ? { lastDeliveryAt: rec.data.lastDeliveryAt } : {}),
      });
    },
  });

  /** Vault query: lists the user's local email targets (masked) with paused derived from pending deletion. */
  const getLocal = defineQuery({
    name: 'notify.email.get_local',
    module: MODULE,
    capability: 'notify.email.read_local',
    input: z.strictObject({ relayId: z.string().min(1).max(253).optional() }),
    handler(ctx: QueryContext, input) {
      if (ctx.actor.kind !== 'user' || ctx.actor.id !== options.localPrincipal()) return err(appError('FORBIDDEN'));
      const page = ctx.tx.repo(emailTargetRepo).query({ where: { owner: ctx.actor.id }, limit: 50 });
      if (!page.ok) return page;
      const paused = options.vault?.isDeletionPending?.() ?? false;
      const items = page.value.items
        .filter(r => !input.relayId || r.data.relayId === input.relayId)
        .map(r => ({
          emailTargetId: r.id,
          relayId: r.data.relayId,
          relayHost: r.data.relayHost,
          maskedAddress: maskEmail(r.data.address),
          status: r.data.status,
          ...(r.data.lastStatusSyncAt ? { lastStatusSyncAt: r.data.lastStatusSyncAt } : {}),
          paused,
        }));
      return ok({ items });
    },
  });

  /** Consumes notify.channel.opted_out (email): relay erases ciphertext & cancels queued sends; vault marks target removed. */
  const onChannelOptedOut = defineSubscriber({
    name: 'notify.email_channel_opted_out',
    module: MODULE,
    events: [optedOut],
    handler(ctx: ConsumerContext, env) {
      if (env.payload.channel !== 'email') return ok(undefined);
      if (options.relay && env.payload.relayId === options.relay.relayId) {
        const page = ctx.tx.repo(emailAddressRepo).query({ where: { activeOwner: env.payload.userDid }, limit: 10 });
        if (!page.ok) return page;
        for (const rec of page.value.items) {
          const res = eraseRelayAddress(ctx, rec, 'consent_withdrawn');
          if (!res.ok) return res;
        }
        return ok(undefined);
      }
      if (!options.relay && env.payload.userDid === options.localPrincipal()) {
        const page = ctx.tx.repo(emailTargetRepo).query({ where: { relay: `${env.payload.userDid}\u0001${env.payload.relayId}` }, limit: 10 });
        if (!page.ok) return page;
        for (const rec of page.value.items) {
          const saved = ctx.tx.repo(emailTargetRepo).put(
            rec.id,
            { ...rec.data, status: 'removed', endedAt: iso(ctx.clock.now()) },
            { expectedRevision: rec.revision },
          );
          if (!saved.ok) return saved;
        }
      }
      return ok(undefined);
    },
  });

  return {
    enable, disable, syncStatus, add, verify, remove, send, reportBounce, getMine, getLocal,
    onChannelOptedOut,
    all: [enable, disable, syncStatus, add, verify, remove, send, reportBounce, getMine, getLocal, onChannelOptedOut] as const,
  };
}
