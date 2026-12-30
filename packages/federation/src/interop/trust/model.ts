// F11.S03.M01 Peer Allowlist, Quotas & Health (PS-091): domain model, state machine, URL & fingerprint helpers.
import { defineEvent, defineMachine, defineRepo, err, ok, timestamp, z, type AppError, type ReadRepo, type Result, type StoredRecord } from '@classrup/kernel';
import { didKeyDecode, sha256 } from '../../protocol/signatures/index.ts';
import { trustErr } from './errors.ts';

export const TRUST_MODULE = 'F11.S03.M01';
export const MAX_PEERS_PER_TENANT = 200;
export const MAX_LISTED_RELAYS_PER_VAULT = 5;
export const MAX_PEER_HANDSHAKE_BYTES = 8192;
export const MAX_INBOUND_OFFERS_PER_DAY = 5;
export const MAX_OUTBOUND_PROPOSALS_PER_HOUR = 10;
export const OFFER_EXPIRY_MS = 14 * 86_400_000;
export const KEY_ROTATION_OVERLAP_MS = 7 * 86_400_000;
export const INITIAL_PEER_HEALTH = 80;
export const MIN_ACTIVE_PEER_HEALTH = 40;
export const DEFAULT_BATCHES_PER_MINUTE = 10;
export const DEFAULT_STORED_BYTES = 2_147_483_648;
export const MIN_QUOTA_ENVELOPES_PER_HOUR = 100;
export const MAX_QUOTA_ENVELOPES_PER_HOUR = 60_000;
export const MIN_QUOTA_BATCHES_PER_MINUTE = 1;
export const MAX_QUOTA_BATCHES_PER_MINUTE = 60;
export const MIN_QUOTA_STORED_BYTES = 104_857_600;
export const MAX_QUOTA_STORED_BYTES = 21_474_836_480;

export const PEER_KINDS = ['peer_relay', 'selected_relay'] as const;
export type PeerKind = (typeof PEER_KINDS)[number];
export const PEER_ORIGINS = ['outbound', 'inbound'] as const;
export type PeerOrigin = (typeof PEER_ORIGINS)[number];
export const PEER_DIRECTIONS = ['inbound', 'outbound', 'both'] as const;
export type PeerDirection = (typeof PEER_DIRECTIONS)[number];
export const TRUST_LEVELS = ['observer', 'standard', 'trusted'] as const;
export type TrustLevel = (typeof TRUST_LEVELS)[number];
export const PEER_STATUSES = ['proposed', 'active', 'suspended', 'removed', 'expired'] as const;
export type PeerStatus = (typeof PEER_STATUSES)[number];
export const SUSPEND_REASONS = ['operator', 'health', 'key_mismatch', 'equivocation', 'compromise'] as const;
export type PeerSuspendReason = (typeof SUSPEND_REASONS)[number];

export function defaultEnvelopesPerHour(trustLevel: TrustLevel): number {
  if (trustLevel === 'observer') return 600;
  if (trustLevel === 'trusted') return 18_000;
  return 6_000;
}

export const peerQuotasSchema = z.strictObject({
  quotaEnvelopesPerHour: z.int().min(MIN_QUOTA_ENVELOPES_PER_HOUR).max(MAX_QUOTA_ENVELOPES_PER_HOUR),
  quotaBatchesPerMinute: z.int().min(MIN_QUOTA_BATCHES_PER_MINUTE).max(MAX_QUOTA_BATCHES_PER_MINUTE),
  quotaStoredBytes: z.int().min(MIN_QUOTA_STORED_BYTES).max(MAX_QUOTA_STORED_BYTES),
});
export type PeerQuotas = z.output<typeof peerQuotasSchema>;

export const peerRecordSchema = z.strictObject({
  id: z.string().min(1).max(128),
  tenantId: z.string().min(1).max(128),
  relayId: z.string().min(1).max(200),
  kind: z.enum(PEER_KINDS),
  origin: z.enum(PEER_ORIGINS),
  baseUrl: z.string().min(8).max(200),
  relayKey: z.string().min(8).max(200),
  previousKey: z.string().min(8).max(200).optional(),
  previousKeyUntil: timestamp().optional(),
  localOptIn: z.boolean(),
  remoteOptIn: z.boolean(),
  fingerprintConfirmedAt: timestamp().optional(),
  direction: z.enum(PEER_DIRECTIONS),
  trustLevel: z.enum(TRUST_LEVELS),
  quotaEnvelopesPerHour: z.int().min(MIN_QUOTA_ENVELOPES_PER_HOUR).max(MAX_QUOTA_ENVELOPES_PER_HOUR),
  quotaBatchesPerMinute: z.int().min(MIN_QUOTA_BATCHES_PER_MINUTE).max(MAX_QUOTA_BATCHES_PER_MINUTE),
  quotaStoredBytes: z.int().min(MIN_QUOTA_STORED_BYTES).max(MAX_QUOTA_STORED_BYTES),
  healthScore: z.int().min(0).max(100),
  status: z.enum(PEER_STATUSES),
  suspendReason: z.enum(SUSPEND_REASONS).optional(),
  offerStatementCid: z.string().max(200).optional(),
  peerStatement: z.unknown().optional(),
  offerExpiresAt: timestamp().optional(),
  listInIdentityDoc: z.boolean(),
  createdAt: timestamp(),
  updatedAt: timestamp(),
});
export type PeerRecord = z.output<typeof peerRecordSchema>;

export const peerQuotaUseSchema = z.strictObject({
  peerId: z.string().min(1).max(128),
  envelopesLastHour: z.int().min(0),
  hourWindowStartMs: z.int().min(0),
  batchesLastMinute: z.int().min(0),
  minuteWindowStartMs: z.int().min(0),
  storedBytes: z.int().min(0),
  sigPenaltyThisHour: z.int().min(0).default(0),
  reqPenaltyThisHour: z.int().min(0).default(0),
  transportPenaltyThisHour: z.int().min(0).default(0),
  penaltyWindowStartMs: z.int().min(0).default(0),
  quotaBreaches: z.int().min(0).default(0),
  equivocationTimestampsMs: z.array(z.int().min(0)).max(32).default([]),
});
export type PeerQuotaUseRecord = z.output<typeof peerQuotaUseSchema>;

export const peerRateWindowSchema = z.strictObject({
  count: z.int().min(0),
  windowStartMs: z.int().min(0),
});
export type PeerRateWindow = z.output<typeof peerRateWindowSchema>;

export const peerRepo = defineRepo({
  type: 'federation.peer',
  schema: peerRecordSchema,
  indexes: {
    relayId: (d) => d.relayId,
    relayKey: (d) => d.relayKey,
    status: (d) => d.status,
    kind: (d) => d.kind,
  },
});

export const peerQuotaUseRepo = defineRepo({
  type: 'federation.peer_quota',
  schema: peerQuotaUseSchema,
  indexes: {},
});

export const peerRateRepo = defineRepo({
  type: 'federation.peer_rate',
  schema: peerRateWindowSchema,
  indexes: {},
});

export const peerMachine = defineMachine({
  initial: 'proposed',
  terminal: ['removed', 'expired'],
  transitions: [
    { from: 'proposed', to: 'active', on: 'activate' },
    { from: 'proposed', to: 'expired', on: 'expire' },
    { from: 'proposed', to: 'removed', on: 'remove' },
    { from: 'active', to: 'suspended', on: 'suspend' },
    { from: 'suspended', to: 'active', on: 'reinstate' },
    { from: 'active', to: 'removed', on: 'remove' },
    { from: 'suspended', to: 'removed', on: 'remove' },
  ],
});

export const peerAddedEvent = defineEvent(
  'federation.peer.added',
  1,
  'P1',
  z.strictObject({
    peerId: z.string(),
    relayId: z.string(),
    relayKey: z.string(),
    kind: z.enum(PEER_KINDS),
    direction: z.enum(PEER_DIRECTIONS),
    trustLevel: z.enum(TRUST_LEVELS),
  }),
);

export const peerKeyRotatedEvent = defineEvent(
  'federation.peer.key_rotated',
  1,
  'P1',
  z.strictObject({
    peerId: z.string(),
    relayId: z.string(),
    kind: z.enum(PEER_KINDS),
    oldRelayKey: z.string(),
    newRelayKey: z.string(),
    effectiveAt: timestamp(),
    previousKeyUntil: timestamp(),
    rotationCid: z.string(),
  }),
);

export const peerSuspendedEvent = defineEvent(
  'federation.peer.suspended',
  1,
  'P1',
  z.strictObject({
    peerId: z.string(),
    relayId: z.string(),
    reason: z.enum(SUSPEND_REASONS),
  }),
);

export const peerReinstatedEvent = defineEvent(
  'federation.peer.reinstated',
  1,
  'P1',
  z.strictObject({
    peerId: z.string(),
    relayId: z.string(),
  }),
);

export const peerRemovedEvent = defineEvent(
  'federation.peer.removed',
  1,
  'P1',
  z.strictObject({
    peerId: z.string(),
    relayId: z.string(),
  }),
);

/** Formats an Ed25519 relay did:key into 8 groups of 4 uppercase hex characters for out-of-band comparison. */
export function peerKeyFingerprint(relayKey: string): string {
  const bytes = sha256(new TextEncoder().encode(relayKey));
  const hex = Array.from(bytes.slice(0, 16), (b) => b.toString(16).padStart(2, '0').toUpperCase()).join('');
  return hex.match(/.{1,4}/g)?.join(' ') ?? hex;
}

/** Checks whether an IPv4 or IPv6 literal lies in loopback, private, link-local, or unspecified ranges. */
export function isNonPublicAddress(host: string): boolean {
  const clean = host.toLowerCase().replace(/^\[|\]$/g, '');
  if (!clean || clean === 'localhost' || clean.endsWith('.localhost') || clean.endsWith('.local') || clean.endsWith('.internal')) {
    return true;
  }
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(clean);
  if (ipv4) {
    const a = Number(ipv4[1]);
    const b = Number(ipv4[2]);
    const c = Number(ipv4[3]);
    const d = Number(ipv4[4]);
    if (a > 255 || b > 255 || c > 255 || d > 255) return true;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a === 169 && b === 254) return true; // link-local
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a >= 224) return true; // multicast / reserved
    return false;
  }
  if (clean.includes(':')) {
    if (clean === '::1' || clean === '::' || clean.startsWith('fc') || clean.startsWith('fd') || clean.startsWith('fe8') || clean.startsWith('fe9') || clean.startsWith('fea') || clean.startsWith('feb') || clean.startsWith('ff') || clean.startsWith('::ffff:')) {
      return true;
    }
    return false;
  }
  return false;
}

export interface PeerUrlCheckOptions {
  readonly resolveHost?: (hostname: string) => readonly string[] | Promise<readonly string[]>;
}

/** V01: baseUrl is https on port 443, <= 200 chars, no credentials/query/hash, and resolves only to public addresses. */
export async function validatePeerBaseUrl(baseUrl: string, options: PeerUrlCheckOptions = {}): Promise<Result<string, AppError>> {
  if (typeof baseUrl !== 'string' || baseUrl.length === 0 || baseUrl.length > 200) {
    return trustErr('FEDERATION_PEER_URL_INVALID', { params: { reason: 'length' } });
  }
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return trustErr('FEDERATION_PEER_URL_INVALID', { params: { reason: 'parse' } });
  }
  if (url.protocol !== 'https:' || (url.port !== '' && url.port !== '443')) {
    return trustErr('FEDERATION_PEER_URL_INVALID', { params: { reason: 'scheme_or_port' } });
  }
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
    return trustErr('FEDERATION_PEER_URL_INVALID', { params: { reason: 'disallowed_parts' } });
  }
  if (url.pathname !== '/' && url.pathname !== '') {
    return trustErr('FEDERATION_PEER_URL_INVALID', { params: { reason: 'non_origin_path' } });
  }
  if (isNonPublicAddress(url.hostname)) {
    return trustErr('FEDERATION_PEER_URL_INVALID', { params: { reason: 'non_public_host' } });
  }
  if (options.resolveHost) {
    let addresses: readonly string[];
    try {
      addresses = await options.resolveHost(url.hostname);
    } catch {
      return trustErr('FEDERATION_PEER_URL_INVALID', { params: { reason: 'dns_failed' } });
    }
    if (addresses.length === 0 || addresses.some((addr) => isNonPublicAddress(addr))) {
      return trustErr('FEDERATION_PEER_URL_INVALID', { params: { reason: 'non_public_ip' } });
    }
  }
  return ok(url.origin);
}

/** Validates that a key string is an Ed25519 did:key. */
export function isValidRelayKey(key: string): boolean {
  return typeof key === 'string' && didKeyDecode(key).ok;
}

/** Collects all stored rows from a kernel repo. */
export function collectAllPeers(repo: ReadRepo<PeerRecord, 'relayId' | 'relayKey' | 'status' | 'kind'>): StoredRecord<PeerRecord>[] {
  const out: StoredRecord<PeerRecord>[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = repo.query({ limit: 500, ...(cursor ? { cursor } : {}) });
    if (!page.ok) break;
    out.push(...page.value.items);
    if (!page.value.nextCursor) break;
    cursor = page.value.nextCursor;
  }
  return out;
}
