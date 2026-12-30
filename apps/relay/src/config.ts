// Relay configuration: one JSON file, strictly validated. An unknown key is an error, so a misspelled
// "blocklist" or "federationOff" cannot silently disable a protection.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { MAX_INBOX_BODY_BYTES, didKeyDecode, type RelayPeer } from '@classrup/federation';
import * as z from 'zod';

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const INBOX_PATH = '/fed/v1/inbox';

const didKey = z.string().refine((value) => didKeyDecode(value).ok, 'must be an Ed25519 did:key');
const positiveInt = z.int().min(1);

const inboxUri = z.string().refine((value) => {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  const transport = url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname));
  return transport && url.pathname.endsWith(INBOX_PATH) && !url.search && !url.hash;
}, `must be the public https URL ending in ${INBOX_PATH} (http only on loopback)`);

const peer = z.strictObject({
  keyId: z.string().min(1),
  relayId: z.string().min(1),
  requestPublicKey: didKey,
  statementKeys: z.array(didKey),
  quota: z.strictObject({ windowSeconds: positiveInt, maxBatches: positiveInt, maxEnvelopes: positiveInt }),
  inboxUri: inboxUri.optional(),
});

const signingKeySchema = z.strictObject({
  keyId: z.string().min(1),
  privateKeyHex: z.string().regex(/^[0-9a-fA-F]{64}$/, 'must be a 32-byte hex Ed25519 private key').optional(),
});

const schema = z.strictObject({
  listen: z
    .strictObject({ host: z.string().min(1).default('127.0.0.1'), port: z.int().min(0).max(65_535).default(8787) })
    .prefault({}),
  inboxUri,
  tenantScope: z.string().min(1),
  databasePath: z.string().min(1),
  maintenanceIntervalSeconds: z.int().min(1).max(3600).default(60),
  federationOff: z.boolean().default(false),
  maxBodyBytes: positiveInt.max(MAX_INBOX_BODY_BYTES).default(MAX_INBOX_BODY_BYTES),
  maxConcurrentBatches: positiveInt.max(256).default(8),
  /** Off when absent: relay retention of public records is the operator's published policy (PRV-6). */
  recordRetentionDays: positiveInt.max(36_500).optional(),
  /** Off when absent. The key comes from the environment (RELAY_BACKUP_KEY_FILE), never from this file. */
  backups: z.strictObject({ directory: z.string().min(1) }).optional(),
  /** Optional local Ed25519 signing identity used for outbound RFC 9421 peer sync pushes. */
  signingKey: signingKeySchema.optional(),
  /** Max envelopes pushed per outbound batch to a peer inbox (default 100). */
  outboundBatchSize: positiveInt.max(100).optional(),
  peers: z.array(peer),
  blocklist: z
    .strictObject({
      relayIds: z.array(z.string()).default([]),
      dids: z.array(z.string()).default([]),
      cids: z.array(z.string()).default([]),
    })
    .prefault({}),
});

export interface RelaySigningKeyConfig {
  readonly keyId: string;
  readonly privateKey: Uint8Array;
}

export interface RelayConfig {
  readonly host: string;
  readonly port: number;
  /** Public URL of the inbox exactly as peers sign it; TLS ends at the reverse proxy in front of this process. */
  readonly inboxUri: string;
  readonly tenantScope: string;
  readonly databasePath: string;
  readonly maintenanceIntervalMs: number;
  readonly federationOff: boolean;
  readonly maxBodyBytes: number;
  readonly maxConcurrentBatches: number;
  /** How long record content is kept after receipt; absent means no limit. */
  readonly recordRetentionMs?: number;
  /** Where encrypted backups go; absent means no backups. */
  readonly backupDirectory?: string;
  /** Optional local signing identity for outbound RFC 9421 peer sync. */
  readonly signingKey?: RelaySigningKeyConfig;
  /** Max envelopes per outbound batch (default 100). */
  readonly outboundBatchSize?: number;
  /** Allowlisted peers by request key id. */
  readonly peers: Readonly<Record<string, RelayPeer>>;
  readonly blocklist: {
    readonly relayIds: readonly string[];
    readonly dids: readonly string[];
    readonly cids: readonly string[];
  };
}

function decodeHexPrivateKey(hex: string): Uint8Array {
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i += 1) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/** `baseDir` anchors a relative `databasePath`. Throws with the offending field paths, never their values. */
export function parseRelayConfig(input: unknown, baseDir: string): RelayConfig {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`);
    throw new Error(`invalid relay config\n  ${issues.join('\n  ')}`);
  }
  const value = parsed.data;
  const peers: Record<string, RelayPeer> = Object.create(null) as Record<string, RelayPeer>;
  for (const p of value.peers) {
    if (peers[p.keyId]) throw new Error('invalid relay config\n  peers: duplicate keyId');
    const key = didKeyDecode(p.requestPublicKey);
    if (!key.ok) throw new Error('invalid relay config\n  peers: requestPublicKey');
    peers[p.keyId] = {
      relayId: p.relayId,
      requestPublicKey: key.value,
      statementKeys: p.statementKeys,
      quota: { windowMs: p.quota.windowSeconds * 1000, maxBatches: p.quota.maxBatches, maxEnvelopes: p.quota.maxEnvelopes },
      ...(p.inboxUri !== undefined ? { inboxUri: p.inboxUri } : {}),
    };
  }
  let signingKey: RelaySigningKeyConfig | undefined;
  if (value.signingKey !== undefined) {
    const hex = value.signingKey.privateKeyHex ?? process.env['RELAY_SECRET_SIGNING_KEY'];
    if (hex && /^[0-9a-fA-F]{64}$/.test(hex)) {
      signingKey = { keyId: value.signingKey.keyId, privateKey: decodeHexPrivateKey(hex) };
    }
  }
  return {
    host: value.listen.host,
    port: value.listen.port,
    inboxUri: value.inboxUri,
    tenantScope: value.tenantScope,
    databasePath: resolve(baseDir, value.databasePath),
    maintenanceIntervalMs: value.maintenanceIntervalSeconds * 1000,
    federationOff: value.federationOff,
    maxBodyBytes: value.maxBodyBytes,
    maxConcurrentBatches: value.maxConcurrentBatches,
    ...(value.recordRetentionDays === undefined ? {} : { recordRetentionMs: value.recordRetentionDays * 86_400_000 }),
    ...(value.backups === undefined ? {} : { backupDirectory: resolve(baseDir, value.backups.directory) }),
    ...(signingKey !== undefined ? { signingKey } : {}),
    ...(value.outboundBatchSize !== undefined ? { outboundBatchSize: value.outboundBatchSize } : {}),
    peers,
    blocklist: value.blocklist,
  };
}

export function loadRelayConfig(path: string): RelayConfig {
  return parseRelayConfig(JSON.parse(readFileSync(path, 'utf8')), dirname(resolve(path)));
}
