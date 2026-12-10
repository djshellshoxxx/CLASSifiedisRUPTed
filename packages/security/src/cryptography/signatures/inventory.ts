// Frozen system-wide signing prefix and signature format inventory (F16.S02.M03).
// Changes to this table are repository-reviewed code changes, never runtime configuration.

export type InventoryEntryKind = 'envelope_context' | 'raw_prefix' | 'challenge' | 'request' | 'format';

export interface InventoryEntry {
  readonly id: string;
  readonly prefix: string;
  readonly kind: InventoryEntryKind;
  readonly owner: string;
  readonly signer: string;
  readonly leadingBytes: string;
  readonly payloadSchema?: string;
  readonly bindingFields?: readonly string[];
  readonly revisionBound?: boolean;
  readonly maxBytes?: number;
  readonly allowedKeyRoles?: readonly ('device' | 'relay' | 'release' | 'root')[];
  readonly isChallengeOrRequest?: boolean;
  readonly audience?: string;
  readonly nonce?: string;
  readonly expiry?: string;
  readonly maxExpirySeconds?: number;
}

export interface PrefixConflict {
  readonly reason: 'prefix_ambiguity' | 'leading_bytes_collision' | 'missing_challenge_binding' | 'invalid_grammar';
  readonly entries: readonly string[];
  readonly detail: string;
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const key of Object.keys(value)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
    Object.freeze(value);
  }
  return value;
}

const INVENTORY_ENTRIES: readonly InventoryEntry[] = deepFreeze([
  // F16.S02.M03 classrup.security.envelope/v1 header-signed contexts
  {
    id: 'ctx-consent-v1',
    prefix: 'classrup/consent/v1',
    kind: 'envelope_context',
    owner: 'F08.S02.M02',
    signer: 'device key of the signing principal',
    leadingBytes: '{"alg":"ed25519","ctx":"classrup/consent/v1"',
    payloadSchema: 'classrup.comms.consent/v1',
    bindingFields: ['subjectType', 'subjectRef', 'subjectRevision', 'subjectRevisionHash', 'statementKey'],
    revisionBound: true,
    maxBytes: 65536,
    allowedKeyRoles: ['device'],
  },
  {
    id: 'ctx-receipt-v1',
    prefix: 'classrup/receipt/v1',
    kind: 'envelope_context',
    owner: 'F09.S02.M01',
    signer: 'device key of the issuing claim party, linked to its principal',
    leadingBytes: '{"alg":"ed25519","ctx":"classrup/receipt/v1"',
    payloadSchema: 'classrup.commerce.receipt/v1',
    bindingFields: ['claimCid', 'dealId', 'contextCid'],
    revisionBound: false,
    maxBytes: 65536,
    allowedKeyRoles: ['device'],
  },
  {
    id: 'ctx-revocation-list-v1',
    prefix: 'classrup/revocation-list/v1',
    kind: 'envelope_context',
    owner: 'F16.S02.M02',
    signer: 'relay key of the publishing relay',
    leadingBytes: '{"alg":"ed25519","ctx":"classrup/revocation-list/v1"',
    payloadSchema: 'classrup.security.revocation_list_head/v1',
    bindingFields: [],
    revisionBound: false,
    maxBytes: 4096,
    allowedKeyRoles: ['relay'],
  },
  {
    id: 'ctx-release-hold-v1',
    prefix: 'classrup/release-hold/v1',
    kind: 'envelope_context',
    owner: 'F16.S03.M03',
    signer: 'release key pinned in the running build',
    leadingBytes: '{"alg":"ed25519","ctx":"classrup/release-hold/v1"',
    payloadSchema: 'classrup.security.release_hold/v1',
    bindingFields: [],
    revisionBound: false,
    maxBytes: 4096,
    allowedKeyRoles: ['release'],
  },

  // Raw string prefixes owned by other modules (signed bytes begin with the prefix)
  {
    id: 'raw-login-v1',
    prefix: 'classrup-login:v1',
    kind: 'challenge',
    owner: 'F07.S01.M02',
    signer: 'device key of the authenticating user',
    leadingBytes: 'classrup-login:v1:',
    isChallengeOrRequest: true,
    audience: 'relayId',
    nonce: 'nonce',
    expiry: 'issuer-recorded expiry of at most 120 s',
    maxExpirySeconds: 120,
  },
  {
    id: 'raw-device-link-v1',
    prefix: 'classrup-device-link:v1',
    kind: 'raw_prefix',
    owner: 'F07.S01.M01',
    signer: 'new device key proving possession',
    leadingBytes: 'classrup-device-link:v1:',
    audience: 'did',
    nonce: 'nonce',
  },
  {
    id: 'raw-device-link-auth-v1',
    prefix: 'classrup-device-link-auth:v1',
    kind: 'raw_prefix',
    owner: 'F07.S01.M01',
    signer: 'account root key or authorizing device key',
    leadingBytes: 'classrup-device-link-auth:v1',
  },
  {
    id: 'raw-handle-v1',
    prefix: 'classrup-handle:v1',
    kind: 'raw_prefix',
    owner: 'F07.S01.M01',
    signer: 'account device key',
    leadingBytes: 'classrup-handle:v1',
  },
  {
    id: 'raw-recovery-notice-v1',
    prefix: 'classrup-recovery-notice:v1',
    kind: 'raw_prefix',
    owner: 'F07.S01.M03',
    signer: 'recovery key (root role from recovery kit)',
    leadingBytes: 'classrup-recovery-notice:v1',
  },
  {
    id: 'raw-recovery-dispute-v1',
    prefix: 'classrup-recovery-dispute:v1',
    kind: 'raw_prefix',
    owner: 'F07.S01.M03',
    signer: 'account root or active device key',
    leadingBytes: 'classrup-recovery-dispute:v1',
  },
  {
    id: 'raw-review-v1',
    prefix: 'classrup-review:v1',
    kind: 'raw_prefix',
    owner: 'F07.S03.M01',
    signer: 'review author device key',
    leadingBytes: 'classrup-review:v1',
  },
  {
    id: 'raw-review-ticket-v1',
    prefix: 'classrup-review-ticket:v1',
    kind: 'raw_prefix',
    owner: 'F07.S03.M01',
    signer: 'counterparty device key issuing review capability',
    leadingBytes: 'classrup-review-ticket:v1',
  },
  {
    id: 'raw-attestation-v1',
    prefix: 'classrup-attestation:v1',
    kind: 'raw_prefix',
    owner: 'F07.S03.M02',
    signer: 'attestation issuer key',
    leadingBytes: 'classrup-attestation:v1',
  },
  {
    id: 'raw-attestation-cosign-v1',
    prefix: 'classrup-attestation-cosign:v1',
    kind: 'raw_prefix',
    owner: 'F07.S03.M02',
    signer: 'cosigner device key',
    leadingBytes: 'classrup-attestation-cosign:v1',
  },
  {
    id: 'raw-attestation-endorsement-v1',
    prefix: 'classrup-attestation-endorsement:v1',
    kind: 'raw_prefix',
    owner: 'F07.S03.M02',
    signer: 'endorser device key',
    leadingBytes: 'classrup-attestation-endorsement:v1',
  },
  {
    id: 'raw-relay-receipt-v1',
    prefix: 'classrup-relay-receipt:v1',
    kind: 'raw_prefix',
    owner: 'F15.S02.M01',
    signer: 'relay signing key',
    leadingBytes: 'classrup-relay-receipt:v1',
  },
  {
    id: 'raw-relay-rotate-v1',
    prefix: 'classrup-relay-rotate:v1',
    kind: 'raw_prefix',
    owner: 'F15.S02.M01',
    signer: 'relay root/operator signing key',
    leadingBytes: 'classrup-relay-rotate:v1',
  },
  {
    id: 'raw-relay-revoke-v1',
    prefix: 'classrup-relay-revoke:v1',
    kind: 'raw_prefix',
    owner: 'F15.S02.M01',
    signer: 'relay root/operator signing key',
    leadingBytes: 'classrup-relay-revoke:v1',
  },
  {
    id: 'raw-relay-restore-v1',
    prefix: 'classrup-relay-restore:v1',
    kind: 'raw_prefix',
    owner: 'F15.S03.M03',
    signer: 'relay operator key',
    leadingBytes: 'classrup-relay-restore:v1',
  },
  {
    id: 'raw-backup-v1',
    prefix: 'classrup-backup:v1',
    kind: 'raw_prefix',
    owner: 'F15.S03.M02',
    signer: 'operator backup key',
    leadingBytes: 'classrup-backup:v1',
  },
  {
    id: 'raw-backup-manifest-v1',
    prefix: 'classrup-backup-manifest:v1',
    kind: 'raw_prefix',
    owner: 'F15.S03.M02',
    signer: 'operator backup key',
    leadingBytes: 'classrup-backup-manifest:v1',
  },
  {
    id: 'raw-tenant-config-v1',
    prefix: 'classrup-tenant-config:v1',
    kind: 'raw_prefix',
    owner: 'F15.S04.M03',
    signer: 'relay tenant administrator key',
    leadingBytes: 'classrup-tenant-config:v1',
  },
  {
    id: 'raw-release-v1',
    prefix: 'classrup-release:v1',
    kind: 'raw_prefix',
    owner: 'F15.S01.M03',
    signer: 'release signing key',
    leadingBytes: 'classrup-release:v1',
  },

  // Other canonical formats (CTR-FED-001 and RFC 9421 HTTP Message Signatures)
  {
    id: 'fmt-ctr-fed-001',
    prefix: 'ctr-fed-001',
    kind: 'format',
    owner: 'F11.S01.M03',
    signer: 'author root key, device key (ext.signerKey), or relay key',
    leadingBytes: '{"author":',
    maxBytes: 262144,
  },
  {
    id: 'req-relay-request-v1',
    prefix: 'classrup/relay-request/v1',
    kind: 'request',
    owner: 'F11.S01.M03',
    signer: 'user device key',
    leadingBytes: '"@method":',
    isChallengeOrRequest: true,
    audience: '@target-uri',
    nonce: 'nonce',
    expiry: 'RFC 9421 expires <= created + 300 s',
    maxExpirySeconds: 300,
  },
  {
    id: 'req-fed-10-relay',
    prefix: 'fed-10-relay-request',
    kind: 'request',
    owner: 'F11.S01.M03',
    signer: 'peer relay key',
    leadingBytes: '"@method":',
    isChallengeOrRequest: true,
    audience: '@target-uri',
    nonce: 'nonce',
    expiry: 'RFC 9421 created ± 300 s (expires <= created + 300 s when present)',
    maxExpirySeconds: 300,
  },
]);

export const INVENTORY_BY_CONTEXT: ReadonlyMap<string, InventoryEntry> = new Map(
  INVENTORY_ENTRIES.filter((e) => e.kind === 'envelope_context').map((e) => [e.prefix, e]),
);

export function inventory(): readonly InventoryEntry[] {
  return INVENTORY_ENTRIES;
}

const CONTEXT_RE = /^classrup\/[a-z0-9-]+\/v\d+$/;
const RAW_PREFIX_RE = /^classrup-[a-z0-9-]+:v\d+:?$/;

export function findPrefixConflicts(entries: readonly InventoryEntry[]): readonly PrefixConflict[] {
  const conflicts: PrefixConflict[] = [];

  for (const entry of entries) {
    if (entry.kind === 'envelope_context' && !CONTEXT_RE.test(entry.prefix)) {
      conflicts.push({
        reason: 'invalid_grammar',
        entries: [entry.id],
        detail: `Envelope context ${entry.prefix} must match classrup/<purpose>/v<major>`,
      });
    }
    if ((entry.kind === 'raw_prefix' || entry.kind === 'challenge') && !RAW_PREFIX_RE.test(entry.prefix)) {
      conflicts.push({
        reason: 'invalid_grammar',
        entries: [entry.id],
        detail: `Raw prefix ${entry.prefix} must match classrup-<purpose>:v<n>`,
      });
    }
    const needsChallengeBinding =
      entry.kind === 'challenge' ||
      entry.kind === 'request' ||
      entry.isChallengeOrRequest === true ||
      entry.prefix.includes('login') ||
      entry.prefix.includes('challenge') ||
      entry.prefix.includes('request');
    if (needsChallengeBinding) {
      const missing: string[] = [];
      if (!entry.audience) missing.push('audience');
      if (!entry.nonce) missing.push('nonce');
      if (
        !entry.expiry ||
        entry.maxExpirySeconds === undefined ||
        !Number.isFinite(entry.maxExpirySeconds) ||
        entry.maxExpirySeconds <= 0
      ) {
        missing.push('expiry');
      } else {
        const isRequest = entry.kind === 'request' || entry.prefix.includes('request');
        const limit = isRequest ? 300 : 120;
        if (entry.maxExpirySeconds > limit) {
          missing.push(`maxExpirySeconds<=${limit}`);
        }
      }
      if (missing.length > 0) {
        conflicts.push({
          reason: 'missing_challenge_binding',
          entries: [entry.id],
          detail: `Challenge/request entry ${entry.prefix} is missing required bindings: ${missing.join(', ')}`,
        });
      }
    }
  }

  for (let i = 0; i < entries.length; i++) {
    const a = entries[i]!;
    for (let j = i + 1; j < entries.length; j++) {
      const b = entries[j]!;
      if (a.prefix === b.prefix || a.prefix.startsWith(b.prefix) || b.prefix.startsWith(a.prefix)) {
        conflicts.push({
          reason: 'prefix_ambiguity',
          entries: [a.id, b.id],
          detail: `Prefix ambiguity between ${a.id} (${a.prefix}) and ${b.id} (${b.prefix})`,
        });
      }
      const bothRequests = a.kind === 'request' && b.kind === 'request';
      if (
        !bothRequests &&
        (a.leadingBytes === b.leadingBytes ||
          a.leadingBytes.startsWith(b.leadingBytes) ||
          b.leadingBytes.startsWith(a.leadingBytes))
      ) {
        conflicts.push({
          reason: 'leading_bytes_collision',
          entries: [a.id, b.id],
          detail: `Leading bytes collision between ${a.id} and ${b.id}`,
        });
      }
    }
  }

  return conflicts;
}
