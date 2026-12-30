// F13.S02.M03 (PS-107) Channel opt-in/opt-out: signed per-channel consent for push and email, one-click unsubscribe.
// ADR-0016: the vault records the consent and signs the statement; a relay only registers statements it verified and never
// creates a consent for a user. Withdrawal always wins over a grant.
import { appError, canonicalJson, defineCommand, defineErrors, defineEvent, defineQuery, defineRepo, defineSubscriber, err, ok, timestamp, z,
  type AppError, type CommandContext, type ConsumerContext, type QueryContext, type ReadScope, type Result, type SignedEnvelope, type StoredRecord,
  decodableDid,
} from '@classrup/kernel';
import { encodeBase64url } from '@classrup/security';
import { constantTimeEqual, hashHex, hmacToken, iso } from '../../shared.ts';
import { CHANNEL_IDENTIFIERS_STATEMENT, CHANNEL_PURGE_MAX_INTERVAL_MS, CHANNEL_WITHDRAWAL_PURGE_HOURS, channelIdentifiersSchema, channelIdentifiersStatementSchema, dropChannelIdentifiers, identifierRepo,
  type ChannelIdentifiers, type ChannelIdentifiersStatement } from './identifiers.ts';

export { CHANNEL_IDENTIFIERS_STATEMENT, CHANNEL_PURGE_MAX_INTERVAL_MS, CHANNEL_WITHDRAWAL_PURGE_HOURS, channelIdentifiersSchema, channelIdentifiersStatementSchema, identifierRepo, type ChannelIdentifiers, type ChannelIdentifiersStatement } from './identifiers.ts';

export const MODULE = 'F13.S02.M03';
export const CHANNEL_CONSENT_STATEMENT = 'classrup.notify.channel_consent/v1';
export const CHANNEL_WITHDRAWAL_RECEIPT_STATEMENT = 'classrup.notify.channel_withdrawal_receipt/v1';
export const CHANNELS = ['push', 'email'] as const;
export type Channel = (typeof CHANNELS)[number];
const WITHDRAWN_VIA = ['settings', 'unsubscribe_link', 'privacy_withdrawal', 'account_deletion', 'relay_policy'] as const;
export type WithdrawnVia = (typeof WITHDRAWN_VIA)[number];
const RELAY_RECEIPT_VIA = ['unsubscribe_link', 'relay_policy', 'expired'] as const;
export type RelayReceiptVia = (typeof RELAY_RECEIPT_VIA)[number];
const DAY_MS = 86_400_000;
export const CONSENT_TTL_MS = 365 * DAY_MS;
export const RECONFIRM_LEAD_MS = 14 * DAY_MS;
export const MAX_CHANGES_PER_DAY = 20;
/** Allowance for a vault clock ahead of the relay (the federation inbox allows the same). */
const CLOCK_SKEW_MS = 5 * 60_000;
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

export const optErrors = defineErrors({
  NOTIFY_CHANNEL_UNSUPPORTED: { status: 422, retryable: false },
  NOTIFY_UNSUBSCRIBE_TOKEN_INVALID: { status: 404, retryable: false },
  NOTIFY_CHANNEL_RECEIPT_INVALID: { status: 422, retryable: false },
});

const consentSchema = z.strictObject({
  userDid: decodableDid(), relayId: z.string().min(1).max(253), channel: z.enum(CHANNELS), status: z.enum(['granted', 'withdrawn', 'expired']),
  privacyConsentId: z.string().max(64).optional(), grantedAtClaim: timestamp(), relayRegisteredAt: timestamp().optional(),
  withdrawnAtClaim: timestamp().optional(), withdrawnVia: z.enum(WITHDRAWN_VIA).optional(), expiresAt: timestamp(),
  statementCid: z.string().min(1).max(200), withdrawalCid: z.string().min(1).max(200).optional(),
  unsubscribeTokenHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
});
export type ChannelConsent = z.output<typeof consentSchema>;
const slotKey = (userDid: string, relayId: string, channel: string) => `${userDid}\u0001${relayId}\u0001${channel}`;
export const consentRepo = defineRepo({ type: 'notify.channel_consent', schema: consentSchema, indexes: {
  owner: d => d.userDid,
  granted: d => (d.status === 'granted' ? slotKey(d.userDid, d.relayId, d.channel) : null),
  token: d => d.unsubscribeTokenHash ?? null,
  expiry: d => (d.status === 'granted' ? d.expiresAt : null),
} });
const changeRepo = defineRepo({ type: 'notify.consent_change', schema: z.strictObject({ count: z.int().min(0) }), indexes: {} });

/** Relay-side per-user change feed of relay-signed withdrawal/expiry receipts for notify.channel.list_changes. */
const changeFeedEntrySchema = z.strictObject({
  userDid: decodableDid(),
  consentId: z.string().min(1).max(64),
  changeSeq: z.int().min(1),
  via: z.enum(RELAY_RECEIPT_VIA),
  effectiveAt: timestamp(),
  receipt: z.looseObject({ cid: z.string().min(1).max(200) }),
});
export type ChannelChangeEntry = z.output<typeof changeFeedEntrySchema>;
export const changeFeedRepo = defineRepo({ type: 'notify.channel_change', schema: changeFeedEntrySchema, indexes: {
  owner: d => d.userDid,
} });
const changeSeqRepo = defineRepo({ type: 'notify.channel_change_seq', schema: z.strictObject({ seq: z.int().min(0) }), indexes: {} });

/** Canonical statement body of classrup.notify.channel_consent/v1. The channel is a string so a relay can answer unknown channels as unsupported. */
export const consentStatementSchema = z.strictObject({
  consentId: z.string().min(1).max(64), userDid: decodableDid(), relayId: z.string().min(1).max(253), channel: z.string().min(1).max(32), status: z.enum(['granted', 'withdrawn']),
  privacyConsentId: z.string().max(64).optional(), grantedAtClaim: timestamp(), expiresAt: timestamp(),
  withdrawnAtClaim: timestamp().optional(), withdrawnVia: z.enum(WITHDRAWN_VIA).optional(),
}).refine(v => (v.status === 'granted' ? v.withdrawnAtClaim === undefined && v.withdrawnVia === undefined : v.withdrawnAtClaim !== undefined && v.withdrawnVia !== undefined));
export type ConsentStatement = z.output<typeof consentStatementSchema>;

/** Relay-signed withdrawal/expiry receipt body (classrup.notify.channel_withdrawal_receipt/v1). */
export const withdrawalReceiptSchema = z.strictObject({
  consentId: z.string().min(1).max(64),
  targetCid: z.string().min(1).max(200),
  userDid: decodableDid(),
  channel: z.enum(CHANNELS),
  relayId: z.string().min(1).max(253),
  via: z.enum(RELAY_RECEIPT_VIA),
  effectiveAt: timestamp(),
  changeSeq: z.int().min(1),
});
export type WithdrawalReceipt = z.output<typeof withdrawalReceiptSchema>;

export const optedIn = defineEvent('notify.channel.opted_in', 1, 'P2', z.strictObject({ consentId: z.string().max(512), userDid: z.string().max(512), relayId: z.string().max(512), channel: z.enum(CHANNELS), expiresAt: timestamp() }));
export const optedOut = defineEvent('notify.channel.opted_out', 1, 'P2', z.strictObject({ consentId: z.string().max(512), userDid: z.string().max(512), relayId: z.string().max(512), channel: z.enum(CHANNELS), via: z.enum([...WITHDRAWN_VIA, 'expired']) }));
// Consumed events are declared by their spec names; payloads are read leniently because the producers are other packages.
const privacyWithdrawn = defineEvent('privacy.consent.withdrawn', 1, 'P2', z.looseObject({ consentId: z.string().min(1).max(64) }));
const deletionRequested = defineEvent('privacy.deletion.requested', 1, 'P2', z.looseObject({}));

/** Statement as accepted by a verifier: author is the signer's DID; the payload is what was signed. */
export interface VerifiedStatement { readonly author: string; readonly type: string; readonly payload: unknown; readonly cid: string; readonly seq: number }
export interface PrivacyConsentPort {
  /** privacy.consent.check for the notify_push / notify_email purpose (N6); consentId narrows the check to one F10 consent. */
  check(input: { purpose: 'notify_push' | 'notify_email'; consentId?: string }): { granted: boolean; consentId?: string };
}
export interface ChannelRelayOptions {
  /** Hostname identity of this relay. */
  readonly relayId: string;
  /** Channels this relay offers. */
  readonly offers: readonly string[];
  /** Relay-signed receipt over the registration (evidence of the relay clock only). */
  signReceipt(payload: unknown): Promise<string>;
  /** CSPRNG bytes; module code never uses Math.random. */
  randomBytes(length: number): Uint8Array;
  /** Mailbox destination for relay-signed statements addressed to the user's vault. */
  returnDestination?(userDid: string): string;
  /** Optional relay HMAC key for stateless RFC 8058 one-click unsubscribe tokens (rotated yearly). */
  readonly unsubscribeKey?: Uint8Array;
  /** Optional retained previous unsubscribe HMAC keys during rotation overlap. */
  readonly previousUnsubscribeKeys?: readonly Uint8Array[];
  /** Optional base URL for one-click unsubscribe links (e.g. https://relay.example/u). */
  readonly unsubscribeBaseUrl?: string;
  /** Relay storage-key encryption for PRV-10 identifiers, bound to `consentId`. Without it none are accepted. */
  readonly identifierCipher?: {
    seal(plaintext: string, consentId: string): Promise<string>;
    open(sealed: string, consentId: string): Promise<string>;
  };
}
export interface ChannelOptions {
  /** The unlocked local principal of this vault (or the relay's own identity on the relay). */
  localPrincipal(): string;
  /** Channels a relay advertises in its capability list (V01). */
  relayChannels(relayId: string): readonly string[];
  readonly privacy: PrivacyConsentPort;
  /** Whether this vault has verified the address. Without it no email identifier leaves the vault. */
  isVerifiedEmail?(address: string): boolean;
  /** Signs a statement with the local identity (or the relay identity), like BazaarOptions.signProjection. */
  signStatement(type: string, payload: unknown, seq: number, previousCid: string | null): Promise<SignedEnvelope>;
  /** Verifies signature, envelope and signer key; throws when invalid. */
  verifyStatement(envelope: unknown): Promise<VerifiedStatement>;
  /** True when `author` is the signing identity of the relay named `relayId`. */
  isRelaySigner?(relayId: string, author: string): boolean;
  /** Present only in a relay process. */
  readonly relay?: ChannelRelayOptions;
}

type WriteCtx = Pick<CommandContext, 'tx' | 'emit' | 'clock' | 'ids'>;
const effective = (d: ChannelConsent, now: number): ChannelConsent['status'] => (d.status === 'granted' && Date.parse(d.expiresAt) <= now ? 'expired' : d.status);

/**
 * PRV-10 purge job: removes every identifier whose consent is no longer active (missing, withdrawn, or expired),
 * and cleans up cleared removal tombstones older than CHANNEL_PURGE_MAX_INTERVAL_MS (24 h).
 * The composition root runs it in a transaction with the expiry sweep; it must run at least once every 24 h.
 */
export function purgeChannelIdentifiers(ctx: Pick<WriteCtx, 'tx' | 'clock'>, nowMs = ctx.clock.now()): number {
  let purged = 0;
  let cursor: string | undefined;
  do {
    const page = ctx.tx.repo(identifierRepo).query({ limit: 500, ...(cursor ? { cursor } : {}) });
    if (!page.ok) throw new Error(`channel identifier purge failed: ${page.error.code}`);
    for (const rec of page.value.items) {
      const consent = ctx.tx.repo(consentRepo).get(rec.id);
      const consentActive = consent !== undefined && consent.data.userDid === rec.data.userDid && effective(consent.data, nowMs) === 'granted';
      const staleTombstone = rec.data.sealed === undefined && nowMs - Date.parse(rec.data.issuedAt) >= CHANNEL_PURGE_MAX_INTERVAL_MS;
      if (consentActive && !staleTombstone) continue;
      if (dropChannelIdentifiers(ctx.tx, rec.id)) purged++;
    }
    cursor = page.value.nextCursor;
  } while (cursor);
  return purged;
}

/** Derives a stateless RFC 8058 one-click unsubscribe token for a consent under a relay HMAC key. */
export function deriveUnsubscribeToken(key: Uint8Array, consentId: string, channel: Channel): string {
  return hmacToken(key, `${consentId}\u0001${channel}`);
}

/** Granted, unexpired consent a relay may send on (T02 of the specification: no consent, no send). */
export function activeConsent(tx: ReadScope, userDid: string, relayId: string, channel: string, nowMs: number): StoredRecord<ChannelConsent> | undefined {
  const page = tx.repo(consentRepo).query({ where: { granted: slotKey(userDid, relayId, channel) }, limit: 2 });
  if (!page.ok) return undefined;
  return page.value.items.find(r => effective(r.data, nowMs) === 'granted');
}
export function hasActiveConsent(tx: ReadScope, userDid: string, relayId: string, channel?: Channel, nowMs = Date.now()): boolean {
  return (channel ? [channel] : CHANNELS).some(c => activeConsent(tx, userDid, relayId, c, nowMs) !== undefined);
}

function consumeChange(ctx: WriteCtx, userDid: string, relayId: string): boolean {
  const repo = ctx.tx.repo(changeRepo);
  const id = `${userDid}/${relayId}/${Math.floor(ctx.clock.now() / DAY_MS)}`;
  const cur = repo.get(id);
  if ((cur?.data.count ?? 0) >= MAX_CHANGES_PER_DAY) return false;
  return repo.put(id, { count: (cur?.data.count ?? 0) + 1 }, { expectedRevision: cur?.revision ?? 0 }).ok;
}

export function optDefinitions(options: ChannelOptions) {
  const localActor = (ctx: Pick<CommandContext, 'actor'>) => ctx.actor.kind === 'user' && ctx.actor.id === options.localPrincipal() ? ctx.actor.id : undefined;

  async function sign(payload: ConsentStatement, seq: number, previous: string | null, signer: string): Promise<Result<SignedEnvelope, AppError>> {
    try {
      const envelope = structuredClone(await options.signStatement(CHANNEL_CONSENT_STATEMENT, payload, seq, previous));
      const verified = await options.verifyStatement(envelope);
      if (verified.author !== signer || verified.seq !== seq || envelope['prev'] !== previous || verified.type !== CHANNEL_CONSENT_STATEMENT || canonicalJson(verified.payload) !== canonicalJson(payload) || verified.cid !== envelope.cid) return err(appError('FORBIDDEN'));
      return ok(envelope);
    } catch { return err(appError('VALIDATION_FAILED')); }
  }
  const statementOf = (id: string, d: ChannelConsent, status: 'granted' | 'withdrawn', via?: WithdrawnVia, at?: string): ConsentStatement => ({
    consentId: id, userDid: d.userDid, relayId: d.relayId, channel: d.channel, status,
    ...(d.privacyConsentId ? { privacyConsentId: d.privacyConsentId } : {}), grantedAtClaim: d.grantedAtClaim, expiresAt: d.expiresAt,
    ...(status === 'withdrawn' && via && at ? { withdrawnAtClaim: at, withdrawnVia: via } : {}),
  });
  const optedOutPayload = (id: string, d: ChannelConsent, via: WithdrawnVia | 'expired') => ({ consentId: id, userDid: d.userDid, relayId: d.relayId, channel: d.channel, via });

  /** Vault side: sign and queue a withdrawal, record it, emit the event. */
  async function withdrawLocal(ctx: WriteCtx, rec: StoredRecord<ChannelConsent>, via: WithdrawnVia): Promise<Result<StoredRecord<ChannelConsent>, AppError>> {
    const at = iso(ctx.clock.now());
    const signed = await sign(statementOf(rec.id, rec.data, 'withdrawn', via, at), 2, rec.data.statementCid, rec.data.userDid);
    if (!signed.ok) return signed;
    const { unsubscribeTokenHash: _hash, ...rest } = rec.data;
    const saved = ctx.tx.repo(consentRepo).put(rec.id, { ...rest, status: 'withdrawn', withdrawnAtClaim: at, withdrawnVia: via, withdrawalCid: signed.value.cid }, { expectedRevision: rec.revision });
    if (!saved.ok) return saved;
    ctx.tx.sync.enqueue(rec.data.relayId, signed.value);
    ctx.emit(optedOut, { aggregate: { type: 'channel_consent', id: rec.id }, revision: saved.value.revision, payload: optedOutPayload(rec.id, rec.data, via) });
    return ok(saved.value);
  }
  function expireRecord(ctx: WriteCtx, rec: StoredRecord<ChannelConsent>): Result<StoredRecord<ChannelConsent>, AppError> {
    const { unsubscribeTokenHash: _hash, ...rest } = rec.data;
    const saved = ctx.tx.repo(consentRepo).put(rec.id, { ...rest, status: 'expired' }, { expectedRevision: rec.revision });
    if (!saved.ok) return saved;
    dropChannelIdentifiers(ctx.tx, rec.id);
    ctx.emit(optedOut, { aggregate: { type: 'channel_consent', id: rec.id }, revision: saved.value.revision, payload: optedOutPayload(rec.id, rec.data, 'expired') });
    return ok(saved.value);
  }

  const optIn = defineCommand({ name: 'notify.channel.opt_in', module: MODULE, capability: 'notify.channel.opt_in', idempotent: true, deliveryEligible: true,
    input: z.strictObject({ channel: z.string().min(1).max(32), relayId: z.string().min(1).max(253), privacyConsentId: z.string().min(1).max(64).optional() }),
    async handler(ctx, input) {
      const principal = localActor(ctx);
      if (!principal) return err(appError('FORBIDDEN'));
      if (input.channel !== 'push' && input.channel !== 'email') return err(optErrors.make('NOTIFY_CHANNEL_UNSUPPORTED'));
      const channel: Channel = input.channel;
      if (!options.relayChannels(input.relayId).includes(channel)) return err(optErrors.make('NOTIFY_CHANNEL_UNSUPPORTED'));
      const privacy = options.privacy.check({ purpose: channel === 'push' ? 'notify_push' : 'notify_email', ...(input.privacyConsentId ? { consentId: input.privacyConsentId } : {}) });
      if (!privacy.granted) return err(appError('PRECONDITION_FAILED'));
      const privacyConsentId = input.privacyConsentId ?? privacy.consentId;
      const repo = ctx.tx.repo(consentRepo);
      const slot = repo.query({ where: { granted: slotKey(principal, input.relayId, channel) }, limit: 2 });
      if (!slot.ok) return slot;
      for (const existing of slot.value.items) {
        if (effective(existing.data, ctx.clock.now()) === 'granted') return ok({ consentId: existing.id, status: 'granted' as const, expiresAt: existing.data.expiresAt, syncState: 'local_committed' as const });
        const expired = expireRecord(ctx, existing);
        if (!expired.ok) return expired;
      }
      if (!consumeChange(ctx, principal, input.relayId)) return err(appError('RATE_LIMITED', { retryAfterMs: DAY_MS }));
      const consentId = ctx.ids.next();
      const now = ctx.clock.now();
      const data: ChannelConsent = { userDid: principal, relayId: input.relayId, channel, status: 'granted', ...(privacyConsentId ? { privacyConsentId } : {}),
        grantedAtClaim: iso(now), expiresAt: iso(now + CONSENT_TTL_MS), statementCid: 'pending' };
      const signed = await sign(statementOf(consentId, data, 'granted'), 1, null, principal);
      if (!signed.ok) return signed;
      const saved = repo.put(consentId, { ...data, statementCid: signed.value.cid }, { expectedRevision: 0 });
      if (!saved.ok) return saved;
      ctx.tx.sync.enqueue(input.relayId, signed.value);
      ctx.emit(optedIn, { aggregate: { type: 'channel_consent', id: consentId }, revision: saved.value.revision, payload: { consentId, userDid: principal, relayId: input.relayId, channel, expiresAt: data.expiresAt } });
      return ok({ consentId, status: 'granted' as const, expiresAt: data.expiresAt, syncState: 'local_committed' as const });
    },
  });

  const optOut = defineCommand({ name: 'notify.channel.opt_out', module: MODULE, capability: 'notify.channel.opt_out', idempotent: true, deliveryEligible: true,
    input: z.strictObject({ consentId: z.string().min(1).max(64), expectedRevision: z.int().min(1) }),
    async handler(ctx, input) {
      const principal = localActor(ctx);
      const rec = ctx.tx.repo(consentRepo).get(input.consentId);
      if (!principal || !rec || rec.data.userDid !== principal) return err(appError('NOT_FOUND'));
      if (rec.data.status === 'withdrawn') return ok({ consentId: rec.id, status: 'withdrawn' as const, revision: rec.revision });
      if (effective(rec.data, ctx.clock.now()) === 'expired') return err(appError('CONFLICT_STATE'));
      if (rec.revision !== input.expectedRevision) return err(appError('CONFLICT_REVISION', { params: { currentRevision: rec.revision } }));
      // Consent withdrawal must remain possible after the grant/edit budget is exhausted.
      consumeChange(ctx, principal, rec.data.relayId);
      const saved = await withdrawLocal(ctx, rec, 'settings');
      return saved.ok ? ok({ consentId: rec.id, status: 'withdrawn' as const, revision: saved.value.revision }) : saved;
    },
  });

  const register = defineCommand({ name: 'notify.channel.register', module: MODULE, capability: 'notify.channel.register', surface: 'relay', idempotent: true,
    input: z.strictObject({ statement: z.unknown() }),
    async handler(ctx, input) {
      if (ctx.actor.kind === 'anonymous') return err(appError('UNAUTHENTICATED'));
      const relay = options.relay;
      if (!relay) return err(appError('FEATURE_DISABLED'));
      let verified: VerifiedStatement;
      let snapshot: unknown;
      try { snapshot = structuredClone(input.statement); verified = await options.verifyStatement(snapshot); } catch { return err(appError('VALIDATION_FAILED')); }
      const parsed = verified.type === CHANNEL_CONSENT_STATEMENT ? consentStatementSchema.safeParse(verified.payload) : undefined;
      if (!parsed?.success) return err(appError('VALIDATION_FAILED'));
      const p = parsed.data;
      // V02/T03: the relay receives only the user's own statements for this relay; the signer must be the consenting user.
      if (p.relayId !== relay.relayId || verified.author !== p.userDid) return err(appError('VALIDATION_FAILED'));
      if (p.channel !== 'push' && p.channel !== 'email') return err(optErrors.make('NOTIFY_CHANNEL_UNSUPPORTED'));
      const channel: Channel = p.channel;
      if (!relay.offers.includes(channel)) return err(optErrors.make('NOTIFY_CHANNEL_UNSUPPORTED'));
      const now = ctx.clock.now();
      if (p.status === 'granted' && (Date.parse(p.grantedAtClaim) > now + CLOCK_SKEW_MS || Date.parse(p.expiresAt) <= now || Date.parse(p.expiresAt) <= Date.parse(p.grantedAtClaim) || Date.parse(p.expiresAt) > Date.parse(p.grantedAtClaim) + CONSENT_TTL_MS)) return err(appError('VALIDATION_FAILED'));
      const repo = ctx.tx.repo(consentRepo);
      const receipt = async (rec: StoredRecord<ChannelConsent>) => {
        const registeredAt = rec.data.relayRegisteredAt ?? iso(now);
        const status = effective(rec.data, now);
        return ok({ consentId: rec.id, status, relayRegisteredAt: registeredAt, relayReceiptSig: await relay.signReceipt({ consentId: rec.id, status, statementCid: verified.cid, relayRegisteredAt: registeredAt }) });
      };
      const existing = repo.get(p.consentId);
      if (existing) {
        const d = existing.data;
        if (d.userDid !== p.userDid || d.relayId !== p.relayId || d.channel !== channel) return err(appError('CONFLICT_STATE'));
        if (d.statementCid === verified.cid || d.withdrawalCid === verified.cid) return receipt(existing);
        if (p.status === 'granted') return d.status === 'granted' ? err(appError('CONFLICT_STATE')) : receipt(existing); // a late grant never revives a withdrawn record
        if (d.status !== 'granted') return receipt(existing);
        consumeChange(ctx, p.userDid, p.relayId); // Revocation is never blocked by the change budget.
        const { unsubscribeTokenHash: _hash, ...rest } = d;
        const saved = repo.put(existing.id, { ...rest, status: 'withdrawn', withdrawnAtClaim: p.withdrawnAtClaim ?? iso(now), withdrawnVia: p.withdrawnVia ?? 'settings', withdrawalCid: verified.cid, relayRegisteredAt: iso(now) }, { expectedRevision: existing.revision });
        if (!saved.ok) return saved;
        dropChannelIdentifiers(ctx.tx, existing.id);
        return receipt(saved.value);
      }
      if (p.status === 'granted' && activeConsent(ctx.tx, p.userDid, p.relayId, channel, now)) return err(appError('CONFLICT_STATE'));
      const withinBudget = consumeChange(ctx, p.userDid, p.relayId);
      if (!withinBudget && p.status === 'granted') return err(appError('RATE_LIMITED', { retryAfterMs: DAY_MS }));
      const base = { userDid: p.userDid, relayId: p.relayId, channel, ...(p.privacyConsentId ? { privacyConsentId: p.privacyConsentId } : {}), grantedAtClaim: p.grantedAtClaim, relayRegisteredAt: iso(now), expiresAt: p.expiresAt, statementCid: verified.cid };
      // A withdrawal that arrives before its grant is stored as a withdrawn record, so the late grant cannot revive it.
      const data: ChannelConsent = p.status === 'granted' ? { ...base, status: 'granted' } : { ...base, status: 'withdrawn', withdrawnAtClaim: p.withdrawnAtClaim ?? iso(now), withdrawnVia: p.withdrawnVia ?? 'settings', withdrawalCid: verified.cid };
      const saved = repo.put(p.consentId, data, { expectedRevision: 0 });
      return saved.ok ? receipt(saved.value) : saved;
    },
  });

  /** Signs and appends a relay-side withdrawal/expiry receipt to the user's change feed for notify.channel.list_changes. */
  async function issueRelayChangeReceipt(ctx: WriteCtx, rec: StoredRecord<ChannelConsent>, via: RelayReceiptVia, effectiveAt: string): Promise<Result<{ changeSeq: number; receipt: SignedEnvelope }, AppError>> {
    const relay = options.relay;
    if (!relay) return err(appError('FEATURE_DISABLED'));
    const seqRepo = ctx.tx.repo(changeSeqRepo);
    const curSeq = seqRepo.get(rec.data.userDid);
    const changeSeq = (curSeq?.data.seq ?? 0) + 1;
    const savedSeq = seqRepo.put(rec.data.userDid, { seq: changeSeq }, { expectedRevision: curSeq?.revision ?? 0 });
    if (!savedSeq.ok) return savedSeq;
    const payload: WithdrawalReceipt = {
      consentId: rec.id,
      targetCid: rec.data.statementCid,
      userDid: rec.data.userDid,
      channel: rec.data.channel,
      relayId: relay.relayId,
      via,
      effectiveAt,
      changeSeq,
    };
    let receipt: SignedEnvelope;
    try {
      receipt = structuredClone(await options.signStatement(CHANNEL_WITHDRAWAL_RECEIPT_STATEMENT, payload, changeSeq, null));
      const verified = await options.verifyStatement(receipt);
      if (verified.author !== options.localPrincipal() || verified.type !== CHANNEL_WITHDRAWAL_RECEIPT_STATEMENT || canonicalJson(verified.payload) !== canonicalJson(payload) || verified.cid !== receipt.cid) {
        return err(appError('FORBIDDEN'));
      }
    } catch { return err(appError('VALIDATION_FAILED')); }
    const entryId = `${rec.data.userDid}\u0001${String(changeSeq).padStart(12, '0')}`;
    const stored = ctx.tx.repo(changeFeedRepo).put(entryId, {
      userDid: rec.data.userDid, consentId: rec.id, changeSeq, via, effectiveAt, receipt,
    }, { expectedRevision: 0 });
    if (!stored.ok) return stored;
    return ok({ changeSeq, receipt });
  }

  /** Relay-side in-process withdrawal port (RelayWithdrawalPort): verified complaints & operator policy withdrawals. */
  async function recordRelayWithdrawal(ctx: WriteCtx, consentId: string, via: RelayReceiptVia): Promise<Result<{ consentId: string; status: 'withdrawn' | 'expired'; changeSeq: number }, AppError>> {
    const relay = options.relay;
    if (!relay) return err(appError('FEATURE_DISABLED'));
    const repo = ctx.tx.repo(consentRepo);
    const rec = repo.get(consentId);
    if (!rec || rec.data.relayId !== relay.relayId) return err(appError('NOT_FOUND'));
    const now = ctx.clock.now();
    const at = iso(now);
    const targetStatus: 'withdrawn' | 'expired' = via === 'expired' ? 'expired' : 'withdrawn';
    if (rec.data.status === targetStatus) {
      const existing = ctx.tx.repo(changeFeedRepo).query({ where: { owner: rec.data.userDid }, limit: 500 });
      const prev = existing.ok ? existing.value.items.find(e => e.data.consentId === rec.id) : undefined;
      return ok({ consentId: rec.id, status: targetStatus, changeSeq: prev?.data.changeSeq ?? 0 });
    }
    const { unsubscribeTokenHash: _hash, ...rest } = rec.data;
    const nextData: ChannelConsent = targetStatus === 'expired'
      ? { ...rest, status: 'expired' }
      : { ...rest, status: 'withdrawn', withdrawnAtClaim: at, withdrawnVia: via as WithdrawnVia };
    const saved = repo.put(rec.id, nextData, { expectedRevision: rec.revision });
    if (!saved.ok) return saved;
    dropChannelIdentifiers(ctx.tx, rec.id);
    const issued = await issueRelayChangeReceipt(ctx, saved.value, via, at);
    if (!issued.ok) return issued;
    ctx.emit(optedOut, { aggregate: { type: 'channel_consent', id: rec.id }, revision: saved.value.revision, payload: optedOutPayload(rec.id, rec.data, via) });
    return ok({ consentId: rec.id, status: targetStatus, changeSeq: issued.value.changeSeq });
  }

  /** Relay-side in-process token port (UnsubscribeTokenPort) for RFC 8058 List-Unsubscribe headers. */
  async function unsubscribeUrlFor(ctx: WriteCtx, consentId: string): Promise<Result<{ url: string; token: string }, AppError>> {
    const relay = options.relay;
    if (!relay) return err(appError('FEATURE_DISABLED'));
    const rec = ctx.tx.repo(consentRepo).get(consentId);
    if (!rec || effective(rec.data, ctx.clock.now()) !== 'granted') return err(appError('NOT_FOUND'));
    let token: string;
    if (relay.unsubscribeKey) {
      token = deriveUnsubscribeToken(relay.unsubscribeKey, rec.id, rec.data.channel);
    } else {
      const minted = await mintUnsubscribeToken(ctx, consentId);
      if (!minted.ok) return minted;
      token = minted.value;
    }
    const base = (relay.unsubscribeBaseUrl ?? `https://${relay.relayId}/u`).replace(/\/+$/, '');
    return ok({ url: `${base}/${rec.id}.${token}`, token });
  }

  const unsubscribe = defineCommand({ name: 'notify.channel.unsubscribe', module: MODULE, capability: 'notify.channel.unsubscribe', surface: 'relay', auth: 'public', idempotent: true, deliveryEligible: true,
    input: z.strictObject({ token: z.string().max(512), consentId: z.string().min(1).max(64).optional() }),
    async handler(ctx, input) {
      const invalid = () => err(optErrors.make('NOTIFY_UNSUBSCRIBE_TOKEN_INVALID'));
      if (!TOKEN_RE.test(input.token)) return invalid();
      let rec: StoredRecord<ChannelConsent> | undefined;
      const relay = options.relay;
      if (input.consentId !== undefined && relay?.unsubscribeKey) {
        const candidate = ctx.tx.repo(consentRepo).get(input.consentId);
        if (candidate && candidate.data.relayId === relay.relayId) {
          const keys = [relay.unsubscribeKey, ...(relay.previousUnsubscribeKeys ?? [])];
          const matched = keys.some(k => constantTimeEqual(deriveUnsubscribeToken(k, candidate.id, candidate.data.channel), input.token));
          if (matched) rec = candidate;
        }
      }
      if (!rec) {
        const hash = hashHex(input.token);
        const page = ctx.tx.repo(consentRepo).query({ where: { token: hash }, limit: 2 });
        rec = page.ok ? page.value.items.find(r => r.data.unsubscribeTokenHash !== undefined && constantTimeEqual(r.data.unsubscribeTokenHash, hash)) : undefined;
      }
      if (!rec) return invalid();
      const d = rec.data;
      if (d.status === 'withdrawn' && d.withdrawnVia === 'unsubscribe_link') return ok({ channel: d.channel, status: 'withdrawn' as const });
      if (effective(d, ctx.clock.now()) !== 'granted') return invalid();
      const at = iso(ctx.clock.now());
      // The hash stays on a record withdrawn by its own link so a second click is an idempotent success.
      const saved = ctx.tx.repo(consentRepo).put(rec.id, { ...d, status: 'withdrawn', withdrawnAtClaim: at, withdrawnVia: 'unsubscribe_link' }, { expectedRevision: rec.revision });
      if (!saved.ok) return saved;
      dropChannelIdentifiers(ctx.tx, rec.id);
      if (relay) await issueRelayChangeReceipt(ctx, saved.value, 'unsubscribe_link', at);
      ctx.emit(optedOut, { aggregate: { type: 'channel_consent', id: rec.id }, revision: saved.value.revision, payload: optedOutPayload(rec.id, d, 'unsubscribe_link') });
      const destination = relay?.returnDestination?.(d.userDid);
      if (destination) {
        const signed = await sign(statementOf(rec.id, d, 'withdrawn', 'unsubscribe_link', at), 2, d.statementCid, options.localPrincipal());
        if (!signed.ok) return signed;
        ctx.tx.sync.enqueue(destination, signed.value);
      }
      return ok({ channel: d.channel, status: 'withdrawn' as const });
    },
  });

  /** Vault command: ingests one relay-signed withdrawal/expiry receipt fetched via notify.channel.list_changes. */
  const applyRelayChange = defineCommand({ name: 'notify.channel.apply_relay_change', module: MODULE, capability: 'notify.channel.apply_relay_change', idempotent: true,
    input: z.strictObject({ relayId: z.string().min(1).max(253), receipt: z.unknown() }),
    async handler(ctx, input) {
      const principal = localActor(ctx);
      if (!principal) return err(appError('FORBIDDEN'));
      let verified: VerifiedStatement;
      try { verified = await options.verifyStatement(structuredClone(input.receipt)); } catch { return err(optErrors.make('NOTIFY_CHANNEL_RECEIPT_INVALID')); }
      if (!options.isRelaySigner?.(input.relayId, verified.author)) return err(optErrors.make('NOTIFY_CHANNEL_RECEIPT_INVALID'));

      const repo = ctx.tx.repo(consentRepo);
      if (verified.type === CHANNEL_WITHDRAWAL_RECEIPT_STATEMENT) {
        const parsed = withdrawalReceiptSchema.safeParse(verified.payload);
        if (!parsed.success) return err(appError('VALIDATION_FAILED'));
        const p = parsed.data;
        if (p.relayId !== input.relayId) return err(optErrors.make('NOTIFY_CHANNEL_RECEIPT_INVALID'));
        const rec = repo.get(p.consentId);
        if (!rec || rec.data.userDid !== principal || rec.data.relayId !== input.relayId || rec.data.userDid !== p.userDid || rec.data.channel !== p.channel) return err(appError('NOT_FOUND'));
        if (rec.data.statementCid !== p.targetCid) return err(optErrors.make('NOTIFY_CHANNEL_RECEIPT_INVALID'));
        if (rec.data.status !== 'granted') {
          return ok({ consentId: rec.id, status: rec.data.status, via: rec.data.withdrawnVia ?? 'expired', applied: false });
        }
        const { unsubscribeTokenHash: _hash, ...rest } = rec.data;
        const nextStatus: 'withdrawn' | 'expired' = p.via === 'expired' ? 'expired' : 'withdrawn';
        const nextData: ChannelConsent = p.via === 'expired'
          ? { ...rest, status: 'expired', withdrawalCid: verified.cid }
          : { ...rest, status: 'withdrawn', withdrawnAtClaim: p.effectiveAt, withdrawnVia: p.via, withdrawalCid: verified.cid };
        const saved = repo.put(rec.id, nextData, { expectedRevision: rec.revision });
        if (!saved.ok) return saved;
        ctx.emit(optedOut, { aggregate: { type: 'channel_consent', id: rec.id }, revision: saved.value.revision, payload: optedOutPayload(rec.id, rec.data, p.via) });
        return ok({ consentId: rec.id, status: nextStatus, via: p.via, applied: true });
      }
      if (verified.type === CHANNEL_CONSENT_STATEMENT) {
        const parsed = consentStatementSchema.safeParse(verified.payload);
        if (!parsed.success) return err(appError('VALIDATION_FAILED'));
        const p = parsed.data;
        if (p.status !== 'withdrawn' || p.relayId !== input.relayId) return err(optErrors.make('NOTIFY_CHANNEL_RECEIPT_INVALID'));
        const rec = repo.get(p.consentId);
        if (!rec || rec.data.userDid !== principal || rec.data.relayId !== input.relayId || rec.data.userDid !== p.userDid || rec.data.channel !== p.channel) return err(appError('NOT_FOUND'));
        if (rec.data.status !== 'granted') {
          return ok({ consentId: rec.id, status: rec.data.status, via: rec.data.withdrawnVia ?? 'expired', applied: false });
        }
        const via: WithdrawnVia = p.withdrawnVia === 'relay_policy' ? 'relay_policy' : 'unsubscribe_link';
        const { unsubscribeTokenHash: _hash, ...rest } = rec.data;
        const saved = repo.put(rec.id, { ...rest, status: 'withdrawn', withdrawnAtClaim: p.withdrawnAtClaim ?? iso(ctx.clock.now()), withdrawnVia: via, withdrawalCid: verified.cid }, { expectedRevision: rec.revision });
        if (!saved.ok) return saved;
        ctx.emit(optedOut, { aggregate: { type: 'channel_consent', id: rec.id }, revision: saved.value.revision, payload: optedOutPayload(rec.id, rec.data, via) });
        return ok({ consentId: rec.id, status: 'withdrawn' as const, via, applied: true });
      }
      return err(optErrors.make('NOTIFY_CHANNEL_RECEIPT_INVALID'));
    },
  });

  /** Relay internal command (5-min expiry sweep + CTR-PRV-001:PRV-10 24-hour channel identifier purge job). */
  const expireSweep = defineCommand({ name: 'notify.channel.expire_sweep', module: MODULE, capability: 'notify.channel.expire', surface: 'relay', idempotent: true,
    input: z.strictObject({ now: timestamp().optional(), batchSize: z.int().min(1).max(1000).default(500) }),
    async handler(ctx, input) {
      if (ctx.actor.kind !== 'system' && ctx.actor.kind !== 'relay') return err(appError('FORBIDDEN'));
      const relay = options.relay;
      if (!relay) return err(appError('FEATURE_DISABLED'));
      const nowMs = input.now !== undefined ? Date.parse(input.now) : ctx.clock.now();
      const nowIso = iso(nowMs);
      const page = ctx.tx.repo(consentRepo).query({ where: { expiry: { lte: nowIso } }, limit: input.batchSize });
      if (!page.ok) return page;
      let expired = 0;
      let receipts = 0;
      for (const rec of page.value.items) {
        if (rec.data.relayId !== relay.relayId) continue;
        const res = expireRecord(ctx, rec);
        if (!res.ok) return res;
        expired++;
        const issued = await issueRelayChangeReceipt(ctx, res.value, 'expired', nowIso);
        if (issued.ok) receipts++;
      }
      // PRV-10: purge every remaining identifier whose consent is withdrawn/expired or stale cleared tombstone (> 24 h).
      const identifiersPurged = purgeChannelIdentifiers(ctx, nowMs);
      return ok({ expired, receipts, identifiersPurged });
    },
  });

  /** Relay query: lists relay-signed withdrawal/expiry receipts for the authenticated user since sinceSeq. */
  const listChanges = defineQuery({ name: 'notify.channel.list_changes', module: MODULE, capability: 'notify.channel.read_changes', surface: 'relay',
    input: z.strictObject({ sinceSeq: z.int().min(0).default(0), limit: z.int().min(1).max(100).default(100) }),
    handler(ctx: QueryContext, input) {
      if (ctx.actor.kind === 'anonymous') return err(appError('UNAUTHENTICATED'));
      if (!options.relay) return err(appError('FEATURE_DISABLED'));
      if (ctx.actor.kind !== 'user') return err(appError('FORBIDDEN'));
      const page = ctx.tx.repo(changeFeedRepo).query({ where: { owner: ctx.actor.id }, limit: 500 });
      if (!page.ok) return page;
      const filtered = page.value.items
        .map(r => r.data)
        .filter(e => e.changeSeq > input.sinceSeq)
        .sort((a, b) => a.changeSeq - b.changeSeq)
        .slice(0, input.limit);
      const nextSeq = filtered.length > 0 ? filtered[filtered.length - 1]!.changeSeq : input.sinceSeq;
      return ok({ items: filtered.map(e => e.receipt), nextSeq });
    },
  });

  /** Vault side (PRV-10): disclose this channel's identifiers, or their removal, to the one relay named in the consent. */
  const shareIdentifiers = defineCommand({ name: 'notify.channel.share_identifiers', module: MODULE, capability: 'notify.channel.share_identifiers', idempotent: true, deliveryEligible: true,
    input: z.strictObject({ consentId: z.string().min(1).max(64), identifiers: channelIdentifiersSchema.nullable() }),
    async handler(ctx, input) {
      const principal = localActor(ctx);
      const rec = ctx.tx.repo(consentRepo).get(input.consentId);
      if (!principal || !rec || rec.data.userDid !== principal) return err(appError('NOT_FOUND'));
      const ids = input.identifiers;
      if (ids) {
        if (effective(rec.data, ctx.clock.now()) !== 'granted') return err(appError('PRECONDITION_FAILED'));
        if (ids.channel !== rec.data.channel) return err(appError('VALIDATION_FAILED'));
        if (ids.channel === 'email' && options.isVerifiedEmail?.(ids.address) !== true) return err(appError('PRECONDITION_FAILED'));
      }
      const payload: ChannelIdentifiersStatement = { consentId: rec.id, userDid: principal, relayId: rec.data.relayId, issuedAt: iso(ctx.clock.now()), identifiers: ids };
      let envelope: SignedEnvelope;
      try {
        envelope = structuredClone(await options.signStatement(CHANNEL_IDENTIFIERS_STATEMENT, payload, 1, null));
        const verified = await options.verifyStatement(envelope);
        if (verified.author !== principal || verified.type !== CHANNEL_IDENTIFIERS_STATEMENT || canonicalJson(verified.payload) !== canonicalJson(payload) || verified.cid !== envelope.cid) return err(appError('VALIDATION_FAILED'));
      } catch { return err(appError('VALIDATION_FAILED')); }
      ctx.tx.sync.enqueue(rec.data.relayId, envelope);
      return ok({ consentId: rec.id, syncState: 'local_committed' as const });
    },
  });

  /** Relay side (PRV-10): accept identifiers only from the consenting user, for an active consent naming this relay. */
  const setIdentifiers = defineCommand({ name: 'notify.channel.set_identifiers', module: MODULE, capability: 'notify.channel.set_identifiers', surface: 'relay', idempotent: true,
    input: z.strictObject({ statement: z.unknown() }),
    async handler(ctx, input) {
      if (ctx.actor.kind === 'anonymous') return err(appError('UNAUTHENTICATED'));
      const relay = options.relay;
      const cipher = relay?.identifierCipher;
      if (!relay || !cipher) return err(appError('FEATURE_DISABLED'));
      let verified: VerifiedStatement;
      try { verified = await options.verifyStatement(structuredClone(input.statement)); } catch { return err(appError('VALIDATION_FAILED')); }
      const parsed = verified.type === CHANNEL_IDENTIFIERS_STATEMENT ? channelIdentifiersStatementSchema.safeParse(verified.payload) : undefined;
      if (!parsed?.success) return err(appError('VALIDATION_FAILED'));
      const p = parsed.data;
      const now = ctx.clock.now();
      if (p.relayId !== relay.relayId || verified.author !== p.userDid || Date.parse(p.issuedAt) > now + CLOCK_SKEW_MS) return err(appError('VALIDATION_FAILED'));
      const consent = ctx.tx.repo(consentRepo).get(p.consentId);
      // A missing and a foreign consent answer alike, so consent ids cannot be probed (ERR-4).
      if (!consent || consent.data.userDid !== p.userDid || consent.data.relayId !== p.relayId) return err(appError('NOT_FOUND'));
      if (effective(consent.data, now) !== 'granted') {
        // An error rolls the transaction back, so only a removal (which succeeds) deletes here; the purge job covers the rest.
        if (p.identifiers !== null) return err(appError('PRECONDITION_FAILED'));
        dropChannelIdentifiers(ctx.tx, p.consentId);
        return ok({ consentId: p.consentId, stored: false });
      }
      const repo = ctx.tx.repo(identifierRepo);
      const current = repo.get(p.consentId);
      if (current && Date.parse(current.data.issuedAt) >= Date.parse(p.issuedAt)) return ok({ consentId: p.consentId, stored: current.data.sealed !== undefined });
      if (p.identifiers && p.identifiers.channel !== consent.data.channel) return err(appError('VALIDATION_FAILED'));
      const sealed = p.identifiers ? await cipher.seal(canonicalJson(p.identifiers), p.consentId) : undefined;
      const saved = repo.put(p.consentId, { userDid: p.userDid, issuedAt: p.issuedAt, ...(sealed !== undefined ? { sealed } : {}) }, { expectedRevision: current?.revision ?? 0 });
      return saved.ok ? ok({ consentId: p.consentId, stored: sealed !== undefined }) : saved;
    },
  });

  /** Relay send path, for content-free notifications only: identifiers of a consent that is active right now. */
  async function identifiersForSend(tx: ReadScope, consentId: string, nowMs: number): Promise<ChannelIdentifiers | undefined> {
    const cipher = options.relay?.identifierCipher;
    const consent = tx.repo(consentRepo).get(consentId);
    const sealed = tx.repo(identifierRepo).get(consentId)?.data.sealed;
    if (!cipher || !consent || sealed === undefined || effective(consent.data, nowMs) !== 'granted') return undefined;
    return channelIdentifiersSchema.parse(JSON.parse(await cipher.open(sealed, consentId)));
  }

  const getMine = defineQuery({ name: 'notify.channel.get_mine', module: MODULE, capability: 'notify.channel.read_own',
    input: z.strictObject({ channel: z.enum(CHANNELS).optional() }),
    handler(ctx: QueryContext, input) {
      if (ctx.actor.kind !== 'user' || ctx.actor.id !== options.localPrincipal()) return err(appError('FORBIDDEN'));
      const page = ctx.tx.repo(consentRepo).query({ where: { owner: ctx.actor.id }, limit: 500 });
      if (!page.ok) return page;
      const now = ctx.clock.now();
      const items = page.value.items.filter(r => !input.channel || r.data.channel === input.channel).map(r => {
        const { unsubscribeTokenHash: _hash, ...data } = r.data;
        const status = effective(r.data, now);
        return { id: r.id, revision: r.revision, ...data, status, needsReconfirmation: status === 'granted' && Date.parse(r.data.expiresAt) - now <= RECONFIRM_LEAD_MS };
      });
      return ok({ items });
    },
  });

  /** Relay sweep (every 5 minutes): marks consents past expiresAt as expired; run by the composition root inside a transaction. */
  function sweepExpiredConsents(ctx: WriteCtx, limit = 500): number {
    const page = ctx.tx.repo(consentRepo).query({ where: { expiry: { lte: iso(ctx.clock.now()) } }, limit });
    if (!page.ok) return 0;
    let n = 0;
    for (const rec of page.value.items) if (expireRecord(ctx, rec).ok) n++;
    return n;
  }
  /** Relay send path: mints (or rotates) the 256-bit unsubscribe token of a granted consent and stores only its SHA-256 hash. */
  async function mintUnsubscribeToken(ctx: WriteCtx, consentId: string): Promise<Result<string, AppError>> {
    const relay = options.relay;
    if (!relay) return err(appError('FEATURE_DISABLED'));
    const rec = ctx.tx.repo(consentRepo).get(consentId);
    if (!rec || effective(rec.data, ctx.clock.now()) !== 'granted') return err(appError('NOT_FOUND'));
    const token = encodeBase64url(relay.randomBytes(32));
    const saved = ctx.tx.repo(consentRepo).put(rec.id, { ...rec.data, unsubscribeTokenHash: hashHex(token) }, { expectedRevision: rec.revision });
    return saved.ok ? ok(token) : saved;
  }

  /**
   * Inbound statement handlers for the composition root router (statement already verified by the router). The vault accepts a
   * relay-signed withdrawal of its own consent and never a relay-signed grant; withdrawal wins over a late grant.
   */
  const statementHandlers = {
    [CHANNEL_CONSENT_STATEMENT]: (ctx: WriteCtx, statement: VerifiedStatement): Result<{ consentId: string; status: ChannelConsent['status'] }, AppError> => {
      const parsed = statement.type === CHANNEL_CONSENT_STATEMENT ? consentStatementSchema.safeParse(statement.payload) : undefined;
      if (!parsed?.success) return err(appError('VALIDATION_FAILED'));
      const p = parsed.data;
      if (p.status !== 'withdrawn' || !options.isRelaySigner?.(p.relayId, statement.author)) return err(appError('FORBIDDEN'));
      const repo = ctx.tx.repo(consentRepo);
      const rec = repo.get(p.consentId);
      if (!rec || rec.data.userDid !== options.localPrincipal() || rec.data.relayId !== p.relayId || rec.data.userDid !== p.userDid || rec.data.channel !== p.channel) return err(appError('NOT_FOUND'));
      if (rec.data.status !== 'granted') return ok({ consentId: rec.id, status: rec.data.status });
      const via: WithdrawnVia = p.withdrawnVia === 'relay_policy' ? 'relay_policy' : 'unsubscribe_link';
      const saved = repo.put(rec.id, { ...rec.data, status: 'withdrawn', withdrawnAtClaim: p.withdrawnAtClaim ?? iso(ctx.clock.now()), withdrawnVia: via, withdrawalCid: statement.cid }, { expectedRevision: rec.revision });
      if (!saved.ok) return saved;
      ctx.emit(optedOut, { aggregate: { type: 'channel_consent', id: rec.id }, revision: saved.value.revision, payload: optedOutPayload(rec.id, rec.data, via) });
      return ok({ consentId: rec.id, status: 'withdrawn' as const });
    },
  };

  async function withdrawMatching(ctx: ConsumerContext, via: WithdrawnVia, pick: (d: ChannelConsent) => boolean): Promise<Result<void, AppError>> {
    let cursor: string | undefined;
    do {
      // Owner and ID ordering are stable while withdrawal changes status: historical rows
      // must not hide an active consent beyond the first page.
      const page = ctx.tx.repo(consentRepo).query({ where: { owner: options.localPrincipal() }, limit: 500, ...(cursor ? { cursor } : {}) });
      if (!page.ok) return page;
      for (const rec of page.value.items) {
        if (effective(rec.data, ctx.clock.now()) !== 'granted' || !pick(rec.data)) continue;
        const done = await withdrawLocal(ctx, rec, via);
        if (!done.ok) return done;
      }
      cursor = page.value.nextCursor;
    } while (cursor);
    return ok(undefined);
  }
  const onPrivacyWithdrawn = defineSubscriber({ name: 'notify.channel_privacy_withdrawn', module: MODULE, events: [privacyWithdrawn], deliveryEligible: true,
    handler: (ctx, env) => withdrawMatching(ctx, 'privacy_withdrawal', d => d.privacyConsentId === env.payload.consentId) });
  const onDeletionRequested = defineSubscriber({ name: 'notify.channel_deletion_requested', module: MODULE, events: [deletionRequested], deliveryEligible: true,
    handler: ctx => withdrawMatching(ctx, 'account_deletion', () => true) });

  return { optIn, optOut, applyRelayChange, register, unsubscribe, expireSweep, shareIdentifiers, setIdentifiers, getMine, listChanges,
    onPrivacyWithdrawn, onDeletionRequested, statementHandlers,
    sweepExpiredConsents, mintUnsubscribeToken, unsubscribeUrlFor, recordRelayWithdrawal, identifiersForSend, purgeChannelIdentifiers,
    all: [optIn, optOut, applyRelayChange, register, unsubscribe, expireSweep, shareIdentifiers, setIdentifiers, getMine, listChanges, onPrivacyWithdrawn, onDeletionRequested] as const };
}
