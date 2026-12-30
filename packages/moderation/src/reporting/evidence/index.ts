// F12.S01.M02 (PS-093) Evidence capture, encrypted evidence blobs, append-only access logs,
// and CTR-PRV-001:PRV-9 single reporter disclosure exception (redact/1 + explicit consent +
// Ed25519->X25519 sealed disclosure + message key K commitment/decryption verification).
import {
  appError, defineCommand, defineErrors, defineEvent, defineMachine, defineQuery, defineRepo, defineSubscriber,
  decodableDid, err, ok, timestamp, uuidv7String, z,
  type AppError, type CommandContext, type ConsumerContext, type MetricsRegistry, type QueryContext, type ReadScope,
  type Result, type StoredRecord, type WriteScope,
} from '@classrup/kernel';
import {
  E2EE_KEY_BYTES, E2EE_NONCE_BYTES, aeadDecrypt, aeadEncrypt, agreeX25519, decodeBase64url, ed25519VerifyStrict,
  encodeBase64url, generateE2eeKey, jcs, publicKeyFromDid, sealForDevices, sha256, unpadFromBucket, unsealForDevice,
  wrapKeyForDevice, type WrappedKeyMaterial,
} from '@classrup/security';
import { retention } from '@classrup/privacy';

export const EVIDENCE_MODULE = 'F12.S01.M02';
export const REDACT_RULES_VERSION = 'redact/1' as const;
export const MAX_BODY_BYTES = 262_144;
export const MAX_MEDIA_ITEMS = 10;
export const MAX_MEDIA_ITEM_BYTES = 5_242_880;
export const PREVIEW_TTL_MS = 24 * 3_600_000;
export const EVIDENCE_RETENTION_MS = retention.RETENTION_POLICY['RET-EVIDENCE'].defaultMs ?? 730 * 86_400_000;

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const HEX64_RE = /^[0-9a-f]{64}$/;
const BLOB_REF_RE = /^blob:sha256-[A-Za-z0-9_-]{43}$/;
const DISCLOSURE_SEAL_CONTEXT = 'classrup.moderation.prv9_disclosure.v1';
const MSG_COMMIT_PREFIX = 'classrup.comms.msg.commit.v1';

export const evidenceErrors = defineErrors({
  MODERATION_EVIDENCE_SOURCE_MISSING: { status: 409, retryable: false },
  MODERATION_EVIDENCE_SIGNATURE_INVALID: { status: 422, retryable: false },
  MODERATION_EVIDENCE_COMMITMENT_MISMATCH: { status: 422, retryable: false },
});

export const EVIDENCE_TARGET_TYPES = [
  'listing',
  'auction',
  'message',
  'profile',
  'review',
  'bid',
  'offer',
  'attachment',
  'cycle_proposal',
] as const;
export type EvidenceTargetType = (typeof EVIDENCE_TARGET_TYPES)[number];

export const P2_TARGET_TYPES: ReadonlySet<EvidenceTargetType> = new Set<EvidenceTargetType>([
  'message',
  'offer',
  'cycle_proposal',
]);

export const CAPTURE_REASONS = ['report', 'automated_detection', 'appeal_review', 'legal_request'] as const;
export type CaptureReason = (typeof CAPTURE_REASONS)[number];

export const DISCLOSURE_MODES = ['public_target', 'metadata_only', 'participant_disclosure', 'reporter_claim'] as const;
export type DisclosureMode = (typeof DISCLOSURE_MODES)[number];

export const ACCESSOR_ROLES = ['local_principal', 'reporter', 'moderator', 'operator', 'subject', 'system'] as const;
export type AccessorRole = (typeof ACCESSOR_ROLES)[number];

export const ACCESS_ACTIONS = ['read', 'verify', 'export', 'capture', 'purge'] as const;
export type AccessAction = (typeof ACCESS_ACTIONS)[number];

export const ACCESS_PURPOSES = ['case_review', 'appeal_review', 'subject_view', 'audit', 'legal_request', 'system'] as const;
export type AccessPurpose = (typeof ACCESS_PURPOSES)[number];

// ---------------------------------------------------------------------------------------------- state machines

export type EvidenceLifecycle = 'active' | 'purged';
export type EvidenceLifecycleEvent = 'purge';
export const evidenceLifecycleMachine = defineMachine<EvidenceLifecycle, EvidenceLifecycleEvent>({
  initial: 'active',
  terminal: ['purged'],
  transitions: [{ from: 'active', to: 'purged', on: 'purge' }],
});

export type EvidenceIntegrity = 'verified' | 'failed';
export type EvidenceIntegrityEvent = 'fail';
export const evidenceIntegrityMachine = defineMachine<EvidenceIntegrity, EvidenceIntegrityEvent>({
  initial: 'verified',
  terminal: ['failed'],
  transitions: [{ from: 'verified', to: 'failed', on: 'fail' }],
});

export type EvidenceDisclosureState = 'metadata_only' | 'previewed' | 'export_prepared';
export type EvidenceDisclosureEvent = 'prepare' | 'discard' | 'approve';
export const evidenceDisclosureMachine = defineMachine<EvidenceDisclosureState, EvidenceDisclosureEvent>({
  initial: 'metadata_only',
  terminal: ['export_prepared'],
  transitions: [
    { from: 'metadata_only', to: 'previewed', on: 'prepare' },
    { from: 'previewed', to: 'previewed', on: 'prepare' },
    { from: 'previewed', to: 'metadata_only', on: 'discard' },
    { from: 'previewed', to: 'export_prepared', on: 'approve' },
  ],
});

// ---------------------------------------------------------------------------------------------- schemas & repos

export const evidenceMediaRefSchema = z.strictObject({
  ref: z.string().min(1).max(200),
  sha256: z.string().regex(HEX64_RE),
  bytes: z.int().min(0).max(MAX_MEDIA_ITEM_BYTES),
  alt: z.string().max(500).optional(),
  copiedBlobId: z.string().max(128).optional(),
});
export type EvidenceMediaRef = z.output<typeof evidenceMediaRefSchema>;

export const redactionCountSchema = z.strictObject({
  rule: z.enum(['location_l3_l4', 'geohash_gt5', 'email', 'phone', 'attachment', 'manual']),
  count: z.int().min(0),
});
export type RedactionCount = z.output<typeof redactionCountSchema>;

/** Immutable CTR-PRV-001:PRV-9 explicit reporter disclosure consent record. */
export const disclosureConsentSchema = z.strictObject({
  consentId: z.string().min(1).max(128),
  snapshotId: z.string().min(1).max(128),
  reporterKey: decodableDid(),
  previewDigest: z.string().regex(HEX64_RE),
  rulesVersion: z.literal(REDACT_RULES_VERSION),
  explicitConsent: z.literal(true),
  immutableScope: z.strictObject({
    targetType: z.enum(EVIDENCE_TARGET_TYPES),
    targetId: z.string().min(1).max(128),
    targetCid: z.string().min(1).max(200),
    relayId: decodableDid().optional(),
    moderationKeyId: z.string().min(1).max(200).optional(),
    redactions: z.array(redactionCountSchema),
    includesMessageKey: z.boolean(),
  }),
  consentedAt: timestamp(),
  reporterSig: z.string().max(200).optional(),
});
export type DisclosureConsentRecord = z.output<typeof disclosureConsentSchema>;

export const evidenceSnapshotSchema = z.strictObject({
  tenantId: z.string().min(1).max(128),
  targetType: z.enum(EVIDENCE_TARGET_TYPES),
  targetId: z.string().min(1).max(128),
  targetCid: z.string().min(1).max(200),
  targetRevision: z.int().min(1),
  authorKey: decodableDid(),
  authorSignatureStatus: z.enum(['valid', 'invalid', 'absent_reporter_claim']),
  captureReason: z.enum(CAPTURE_REASONS),
  disclosure: z.enum(DISCLOSURE_MODES),
  disclosureState: z.enum(['previewed', 'export_prepared']).optional(),
  redactionRulesVersion: z.literal(REDACT_RULES_VERSION).optional(),
  redactions: z.array(redactionCountSchema).optional(),
  commitmentStatus: z.enum(['verified', 'not_checkable']).optional(),
  messageKeyIncluded: z.boolean().optional(),
  consentRecord: disclosureConsentSchema.optional(),
  contentHash: z.string().regex(HEX64_RE),
  bodyBlobId: z.string().max(128).nullable(),
  mediaRefs: z.array(evidenceMediaRefSchema).max(MAX_MEDIA_ITEMS),
  capturedBy: z.string().min(1).max(128),
  sourceRef: z.string().max(128).optional(),
  capturedAt: timestamp(),
  integrity: z.enum(['verified', 'failed']),
  lifecycle: z.enum(['active', 'purged']),
  legalHold: z.boolean(),
  updatedAt: timestamp(),
});
export type EvidenceSnapshotRecord = z.output<typeof evidenceSnapshotSchema>;

export const evidenceSnapshotRepo = defineRepo({
  type: 'moderation.evidence_snapshot',
  schema: evidenceSnapshotSchema,
  indexes: {
    target: (d) => `${d.targetType}\u0001${d.targetId}`,
    author: (d) => d.authorKey,
    sourceHash: (d) => (d.sourceRef ? `${d.sourceRef}\u0001${d.contentHash}` : null),
    lifecycle: (d) => d.lifecycle,
  },
});

export const evidenceBlobSchema = z.strictObject({
  tenantId: z.string().min(1).max(128),
  sha256: z.string().regex(HEX64_RE),
  bytes: z.int().min(0).max(MAX_MEDIA_ITEM_BYTES),
  keyId: z.string().max(128).nullable(),
  nonce: z.string().max(64),
  ciphertext: z.string(),
  refCount: z.int().min(0),
  createdAt: timestamp(),
});
export type EvidenceBlobRecord = z.output<typeof evidenceBlobSchema>;

export const evidenceBlobRepo = defineRepo({
  type: 'moderation.evidence_blob',
  schema: evidenceBlobSchema,
  indexes: {
    hash: (d) => d.sha256,
    refCount: (d) => String(d.refCount),
  },
});

export const evidenceAccessSchema = z.strictObject({
  tenantId: z.string().min(1).max(128),
  snapshotId: z.string().min(1).max(128),
  accessorId: z.string().min(1).max(128),
  accessorRole: z.enum(ACCESSOR_ROLES),
  action: z.enum(ACCESS_ACTIONS),
  purpose: z.enum(ACCESS_PURPOSES),
  caseId: z.string().max(128).optional(),
  occurredAt: timestamp(),
  stub: z.boolean().optional(),
});
export type EvidenceAccessRecord = z.output<typeof evidenceAccessSchema>;

export const evidenceAccessRepo = defineRepo({
  type: 'moderation.evidence_access',
  schema: evidenceAccessSchema,
  indexes: {
    snapshot: (d) => d.snapshotId,
    occurredAt: (d) => d.occurredAt,
  },
});

export const evidencePreviewSchema = z.strictObject({
  tenantId: z.string().min(1).max(128),
  snapshotId: z.string().min(1).max(128),
  ownerKey: decodableDid(),
  previewDigest: z.string().regex(HEX64_RE),
  rulesVersion: z.literal(REDACT_RULES_VERSION),
  redactedObject: z.record(z.string(), z.unknown()),
  redactions: z.array(redactionCountSchema),
  createdAt: timestamp(),
  expiresAt: timestamp(),
});
export type EvidencePreviewRecord = z.output<typeof evidencePreviewSchema>;

export const evidencePreviewRepo = defineRepo({
  type: 'moderation.evidence_preview',
  schema: evidencePreviewSchema,
  indexes: {
    snapshot: (d) => d.snapshotId,
    expiresAt: (d) => d.expiresAt,
  },
});

// ---------------------------------------------------------------------------------------------- events

export const evidenceCapturedPayloadSchema = z.strictObject({
  snapshotId: z.string().min(1).max(128),
  targetType: z.enum(EVIDENCE_TARGET_TYPES),
  targetId: z.string().min(1).max(128),
  targetCid: z.string().min(1).max(200),
  targetRevision: z.int().min(1),
  contentHash: z.string().regex(HEX64_RE),
  captureReason: z.enum(CAPTURE_REASONS),
  disclosure: z.enum(DISCLOSURE_MODES),
});
export type EvidenceCapturedPayload = z.output<typeof evidenceCapturedPayloadSchema>;

export const evidenceCapturedEvent = defineEvent('moderation.evidence.captured', 1, 'P2', evidenceCapturedPayloadSchema);

const legalHoldPlacedView = defineEvent('privacy.legal_hold.placed', 1, 'P2', z.object({ holdId: z.string().optional() }));
const legalHoldReleasedView = defineEvent('privacy.legal_hold.released', 1, 'P2', z.object({ holdId: z.string().optional() }));
const deletionCompletedView = defineEvent('privacy.deletion.completed', 1, 'P2', z.object({
  principalDid: z.string().optional(),
  did: z.string().optional(),
  keepEvidence: z.boolean().optional(),
  pseudonym: z.string().optional(),
}));

// ---------------------------------------------------------------------------------------------- crypto & redaction helpers

const HEX_CHARS: readonly string[] = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += HEX_CHARS[bytes[i] ?? 0];
  return out;
}

function digestBytesHex(bytes: Uint8Array): string {
  return bytesToHex(sha256(bytes));
}

function digestValueHex(value: unknown): string {
  return digestBytesHex(encoder.encode(jcs(value)));
}

function omitUndefined<T extends object>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

/** Synchronous RFC 2104 HMAC using @classrup/security sha256 (isomorphic, zero node: imports). */
function computeMacBytes(keyBytes: Uint8Array, messageBytes: Uint8Array): Uint8Array {
  const blockSize = 64;
  const k = keyBytes.length > blockSize ? sha256(keyBytes) : keyBytes;
  const ipad = new Uint8Array(blockSize);
  const opad = new Uint8Array(blockSize);
  ipad.fill(0x36);
  opad.fill(0x5c);
  for (let i = 0; i < k.length; i++) {
    const b = k[i] ?? 0;
    ipad[i] = b ^ 0x36;
    opad[i] = b ^ 0x5c;
  }
  const inner = new Uint8Array(blockSize + messageBytes.length);
  inner.set(ipad, 0);
  inner.set(messageBytes, blockSize);
  const innerDigest = sha256(inner);
  const outer = new Uint8Array(blockSize + innerDigest.length);
  outer.set(opad, 0);
  outer.set(innerDigest, blockSize);
  return sha256(outer);
}

/**
 * Deterministic PRV-9 redaction engine (`redact/1`):
 * - Removes L3/L4 location share objects
 * - Truncates geohash strings longer than 5 characters to 5
 * - Replaces email addresses with `[email]`
 * - Replaces phone numbers (7+ digits with optional +, spaces, dots, parens, dashes) with `[phone]`
 * - Drops attachments and replaces with `[attachment n of m]`
 * - Applies optional manual redaction phrases as `[redacted]`
 */
export interface RedactV1Result {
  readonly redactedObject: Record<string, unknown>;
  readonly redactions: readonly RedactionCount[];
  readonly totalRedactions: number;
  readonly rulesVersion: typeof REDACT_RULES_VERSION;
  readonly previewDigest: string;
}

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const PHONE_RE = /(?<!\w)(?:\+?\d[\d\s().-]{5,}\d)(?!\w)/g;
const GEOHASH_VAL_RE = /^[0-9b-hjkmnp-z]{6,12}$/;

function isLocationL3L4Object(value: Record<string, unknown>): boolean {
  const level = value['level'] ?? value['precision'];
  if (level === 'L3' || level === 'L4') return true;
  const hasLat = typeof value['lat'] === 'number' || typeof value['latitude'] === 'number';
  const hasLon = typeof value['lon'] === 'number' || typeof value['lng'] === 'number' || typeof value['longitude'] === 'number';
  return hasLat && hasLon;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function applyRedactV1(
  input: Record<string, unknown>,
  manualRedactions?: readonly string[],
): RedactV1Result {
  const counts: Record<RedactionCount['rule'], number> = {
    location_l3_l4: 0,
    geohash_gt5: 0,
    email: 0,
    phone: 0,
    attachment: 0,
    manual: 0,
  };
  const manuals = (manualRedactions ?? []).map((s) => s.trim()).filter((s) => s.length > 0);

  function redactString(raw: string, keyHint?: string): string {
    let text = raw;
    if (keyHint !== undefined && /geohash/i.test(keyHint) && text.length > 5) {
      counts.geohash_gt5 += 1;
      text = text.slice(0, 5);
    }
    text = text.replace(EMAIL_RE, () => {
      counts.email += 1;
      return '[email]';
    });
    text = text.replace(PHONE_RE, (match) => {
      const digits = match.replace(/\D/g, '');
      if (digits.length < 7) return match;
      counts.phone += 1;
      return '[phone]';
    });
    if (keyHint === undefined || !/geohash/i.test(keyHint)) {
      text = text.replace(/\bgeohash[:\s=]+([0-9b-hjkmnp-z]{6,12})\b/gi, (full, cell: string) => {
        counts.geohash_gt5 += 1;
        return full.slice(0, full.length - cell.length) + cell.slice(0, 5);
      });
    }
    for (const phrase of manuals) {
      const re = new RegExp(escapeRegExp(phrase), 'g');
      text = text.replace(re, () => {
        counts.manual += 1;
        return '[redacted]';
      });
    }
    return text;
  }

  function walk(val: unknown, keyHint?: string): unknown {
    if (val === null || typeof val === 'boolean' || typeof val === 'number') return val;
    if (typeof val === 'string') {
      if (keyHint !== undefined && /geohash/i.test(keyHint) && val.length > 5) {
        return redactString(val, keyHint);
      }
      if (keyHint !== undefined && keyHint === 'cell' && GEOHASH_VAL_RE.test(val)) {
        counts.geohash_gt5 += 1;
        return val.slice(0, 5);
      }
      return redactString(val, keyHint);
    }
    if (Array.isArray(val)) {
      if (keyHint === 'attachments' || keyHint === 'attachmentIds') {
        const total = val.length;
        if (total === 0) return [];
        counts.attachment += total;
        return val.map((_, idx) => `[attachment ${idx + 1} of ${total}]`);
      }
      const out: unknown[] = [];
      let attTotal = 0;
      for (const item of val) {
        if (item && typeof item === 'object' && !Array.isArray(item) && (item as Record<string, unknown>)['type'] === 'attachment') {
          attTotal += 1;
        }
      }
      let attIdx = 0;
      for (const item of val) {
        if (item && typeof item === 'object' && !Array.isArray(item)) {
          const rec = item as Record<string, unknown>;
          if (isLocationL3L4Object(rec)) {
            counts.location_l3_l4 += 1;
            continue;
          }
          if (rec['type'] === 'attachment') {
            attIdx += 1;
            counts.attachment += 1;
            out.push(`[attachment ${attIdx} of ${attTotal}]`);
            continue;
          }
        }
        out.push(walk(item));
      }
      return out;
    }
    if (typeof val === 'object') {
      const obj = val as Record<string, unknown>;
      if (isLocationL3L4Object(obj)) {
        counts.location_l3_l4 += 1;
        return '[location_removed]';
      }
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(obj)) {
        if (v === undefined) continue;
        if (v && typeof v === 'object' && !Array.isArray(v) && isLocationL3L4Object(v as Record<string, unknown>)) {
          counts.location_l3_l4 += 1;
          continue;
        }
        if ((k === 'attachment' || k === 'media') && v && typeof v === 'object' && !Array.isArray(v) && (v as Record<string, unknown>)['type'] === 'attachment') {
          counts.attachment += 1;
          out[k] = '[attachment 1 of 1]';
          continue;
        }
        out[k] = walk(v, k);
      }
      return out;
    }
    return val;
  }

  const redactedObject = walk(input) as Record<string, unknown>;
  const redactions: RedactionCount[] = (Object.entries(counts) as Array<[RedactionCount['rule'], number]>)
    .filter(([, count]) => count > 0)
    .map(([rule, count]) => ({ rule, count }));
  const totalRedactions = redactions.reduce((acc, r) => acc + r.count, 0);
  const previewDigest = digestValueHex(redactedObject);
  return {
    redactedObject,
    redactions,
    totalRedactions,
    rulesVersion: REDACT_RULES_VERSION,
    previewDigest,
  };
}

// ---------------------------------------------------------------------------------------------- PRV-9 crypto (commitment + Ed25519->X25519 disclosure sealing)

export interface MessageEnvelopeForCommitment {
  readonly id: string;
  readonly threadId: string;
  readonly senderDeviceId: string;
  readonly nonce: string;
  readonly ciphertext: string;
  readonly keyCommitment: string;
}

/**
 * Verifies F12.S01.M02 V09 & CTR-PRV-001:PRV-9 message key K:
 * 1. Recomputes HMAC-SHA256(K, 'classrup.comms.msg.commit.v1' || messageId) and checks equality with keyCommitment.
 * 2. Decrypts signed ciphertext with XChaCha20-Poly1305 (AAD = threadId|messageId|senderDeviceId), unpads bucket,
 *    and verifies exact equality with disclosed plaintext!
 */
export function verifyMessageKeyCommitment(params: {
  readonly messageKey: Uint8Array;
  readonly envelope: MessageEnvelopeForCommitment;
  readonly disclosedPlaintext: string | Record<string, unknown>;
  readonly aad?: Uint8Array;
}): Result<true, AppError> {
  if (params.messageKey.length !== E2EE_KEY_BYTES) {
    return err(evidenceErrors.make('MODERATION_EVIDENCE_COMMITMENT_MISMATCH'));
  }
  try {
    const expectedCommit = decodeBase64url(params.envelope.keyCommitment, 32);
    if (expectedCommit.length !== 32) {
      return err(evidenceErrors.make('MODERATION_EVIDENCE_COMMITMENT_MISMATCH'));
    }
    const actualCommit = computeMacBytes(
      params.messageKey,
      encoder.encode(`${MSG_COMMIT_PREFIX}${params.envelope.id}`),
    );
    if (!constantTimeEqual(expectedCommit, actualCommit)) {
      return err(evidenceErrors.make('MODERATION_EVIDENCE_COMMITMENT_MISMATCH'));
    }

    const nonce = decodeBase64url(params.envelope.nonce, E2EE_NONCE_BYTES);
    const ciphertext = decodeBase64url(params.envelope.ciphertext, MAX_BODY_BYTES);
    const aadCandidates: Uint8Array[] = params.aad
      ? [params.aad]
      : [
          encoder.encode(`${params.envelope.threadId}|${params.envelope.id}|${params.envelope.senderDeviceId}`),
          encoder.encode(jcs({ threadId: params.envelope.threadId, messageId: params.envelope.id, senderDeviceId: params.envelope.senderDeviceId })),
        ];

    let decryptedBytes: Uint8Array | undefined;
    for (const aad of aadCandidates) {
      const dec = aeadDecrypt(params.messageKey, nonce, ciphertext, aad);
      if (dec.ok) {
        decryptedBytes = dec.value;
        break;
      }
    }
    if (!decryptedBytes) {
      return err(evidenceErrors.make('MODERATION_EVIDENCE_COMMITMENT_MISMATCH'));
    }

    const unpadded = unpadFromBucket(decryptedBytes);
    const plainBytes = unpadded.ok ? unpadded.value : decryptedBytes;
    const decodedText = decoder.decode(plainBytes);

    if (typeof params.disclosedPlaintext === 'string') {
      if (decodedText !== params.disclosedPlaintext) {
        return err(evidenceErrors.make('MODERATION_EVIDENCE_COMMITMENT_MISMATCH'));
      }
      return ok(true);
    }

    // Structured plaintext object: compare canonical JCS bytes or text field equality.
    try {
      const parsedPlain = JSON.parse(decodedText) as unknown;
      if (jcs(parsedPlain) === jcs(params.disclosedPlaintext)) return ok(true);
    } catch {
      if (typeof params.disclosedPlaintext['text'] === 'string' && params.disclosedPlaintext['text'] === decodedText) {
        return ok(true);
      }
    }
    return err(evidenceErrors.make('MODERATION_EVIDENCE_COMMITMENT_MISMATCH'));
  } catch {
    return err(evidenceErrors.make('MODERATION_EVIDENCE_COMMITMENT_MISMATCH'));
  }
}

export interface SealedDisclosureEnvelope {
  readonly v: 1;
  readonly type: 'classrup.moderation.prv9_disclosure/v1';
  readonly relayId: string;
  readonly moderationKeyId: string;
  readonly consentId: string;
  readonly snapshotId: string;
  readonly previewDigest: string;
  readonly sealedBytes: string; // base64url
  readonly wrappedKey?: WrappedKeyMaterial;
}

/**
 * PRV-9 single reporter disclosure sealing:
 * Strictly refuses sealing unless an explicit, approved `DisclosureConsentRecord` is present and matches
 * `snapshot.disclosure === 'participant_disclosure'` and `snapshot.disclosureState === 'export_prepared'`.
 * Encrypts the redacted payload (and optional verified messageKey K) to the relay's moderation Ed25519->X25519
 * key via @classrup/security `sealForDevices` / `wrapKeyForDevice`.
 */
export function sealReporterDisclosure(params: {
  readonly snapshot: EvidenceSnapshotRecord & { readonly id: string };
  readonly consent: DisclosureConsentRecord | undefined;
  readonly disclosedPayload: Record<string, unknown>;
  readonly relayId: string;
  readonly moderationKeyId: string;
  readonly relayModerationEd25519Pub: Uint8Array;
  readonly messageKey?: Uint8Array;
}): Result<SealedDisclosureEnvelope, AppError> {
  if (!params.consent || params.consent.explicitConsent !== true) {
    return err(appError('PRECONDITION_FAILED', { params: { reason: 'PRV9_EXPLICIT_CONSENT_REQUIRED' } }));
  }
  if (params.snapshot.disclosure !== 'participant_disclosure' || params.snapshot.disclosureState !== 'export_prepared') {
    return err(appError('PRECONDITION_FAILED', { params: { reason: 'PRV9_DISCLOSURE_NOT_PREPARED' } }));
  }
  if (params.consent.snapshotId !== params.snapshot.id) {
    return err(appError('PRECONDITION_FAILED', { params: { reason: 'PRV9_CONSENT_SNAPSHOT_MISMATCH' } }));
  }
  if (params.consent.immutableScope.relayId && params.consent.immutableScope.relayId !== params.relayId) {
    return err(appError('PRECONDITION_FAILED', { params: { reason: 'PRV9_CONSENT_RELAY_MISMATCH' } }));
  }
  if (params.consent.reporterSig) {
    try {
      const { reporterSig, ...unsignedConsent } = params.consent;
      const sigBytes = decodeBase64url(reporterSig, 64);
      const pub = publicKeyFromDid(params.consent.reporterKey);
      if (!ed25519VerifyStrict(sigBytes, encoder.encode(jcs(unsignedConsent)), pub)) {
        return err(evidenceErrors.make('MODERATION_EVIDENCE_SIGNATURE_INVALID'));
      }
    } catch {
      return err(evidenceErrors.make('MODERATION_EVIDENCE_SIGNATURE_INVALID'));
    }
  }
  if (params.messageKey !== undefined) {
    const anyRedacted = (params.snapshot.redactions ?? []).some((r) => r.count > 0);
    if (params.snapshot.targetType !== 'message' || anyRedacted || params.snapshot.commitmentStatus !== 'verified') {
      return err(evidenceErrors.make('MODERATION_EVIDENCE_COMMITMENT_MISMATCH'));
    }
  }

  const envelopeBody = omitUndefined({
    snapshotId: params.snapshot.id,
    consent: params.consent,
    disclosedObject: params.disclosedPayload,
    messageKey: params.messageKey ? encodeBase64url(params.messageKey) : undefined,
  });
  const payloadBytes = encoder.encode(jcs(envelopeBody));
  const sealed = sealForDevices({
    payloadBytes,
    recipients: [{ deviceId: params.moderationKeyId, ed25519PublicKey: params.relayModerationEd25519Pub }],
    mailboxId: `${DISCLOSURE_SEAL_CONTEXT}|${params.relayId}`,
    maxBytes: MAX_BODY_BYTES * 2,
  });
  if (!sealed.ok) return sealed;

  // Also allow explicit single-key wrap check when a verified messageKey K is carried separately if needed.
  let wrappedKey: WrappedKeyMaterial | undefined;
  if (params.messageKey) {
    const wrapped = wrapKeyForDevice({
      messageKey: params.messageKey,
      recipientDeviceId: params.moderationKeyId,
      recipientEd25519PublicKey: params.relayModerationEd25519Pub,
      context: `${DISCLOSURE_SEAL_CONTEXT}|msgkey|${params.relayId}`,
    });
    if (!wrapped.ok) return wrapped;
    wrappedKey = wrapped.value;
  }

  return ok(omitUndefined({
    v: 1 as const,
    type: 'classrup.moderation.prv9_disclosure/v1' as const,
    relayId: params.relayId,
    moderationKeyId: params.moderationKeyId,
    consentId: params.consent.consentId,
    snapshotId: params.snapshot.id,
    previewDigest: params.consent.previewDigest,
    sealedBytes: encodeBase64url(sealed.value),
    wrappedKey,
  }));
}

/** Opens a PRV-9 sealed disclosure envelope on the addressed relay using its Ed25519->X25519 moderation keypair. */
export function openReporterDisclosure(params: {
  readonly envelope: SealedDisclosureEnvelope;
  readonly expectedRelayId: string;
  readonly moderationKeyId: string;
  readonly moderationEd25519Seed: Uint8Array;
  readonly moderationEd25519PublicKey: Uint8Array;
}): Result<{ readonly snapshotId: string; readonly consent: DisclosureConsentRecord; readonly disclosedObject: Record<string, unknown>; readonly messageKey?: Uint8Array }, AppError> {
  if (params.envelope.relayId !== params.expectedRelayId || params.envelope.moderationKeyId !== params.moderationKeyId) {
    return err(appError('FORBIDDEN'));
  }
  let sealedBytes: Uint8Array;
  try {
    sealedBytes = decodeBase64url(params.envelope.sealedBytes, MAX_BODY_BYTES * 2);
  } catch {
    return err(appError('VALIDATION_FAILED'));
  }
  const opened = unsealForDevice({
    sealedBytes,
    mailboxId: `${DISCLOSURE_SEAL_CONTEXT}|${params.expectedRelayId}`,
    recipientDeviceId: params.moderationKeyId,
    recipientEd25519Seed: params.moderationEd25519Seed,
    recipientEd25519PublicKey: params.moderationEd25519PublicKey,
  });
  if (!opened.ok) return opened;
  try {
    const parsed = JSON.parse(decoder.decode(opened.value)) as {
      snapshotId?: unknown;
      consent?: unknown;
      disclosedObject?: unknown;
      messageKey?: unknown;
    };
    const consentParsed = disclosureConsentSchema.safeParse(parsed.consent);
    if (!consentParsed.success || typeof parsed.snapshotId !== 'string' || !parsed.disclosedObject || typeof parsed.disclosedObject !== 'object') {
      return err(appError('VALIDATION_FAILED'));
    }
    const consent = consentParsed.data;
    if (consent.reporterSig) {
      const { reporterSig, ...unsignedConsent } = consent;
      const pub = publicKeyFromDid(consent.reporterKey);
      if (!ed25519VerifyStrict(decodeBase64url(reporterSig, 64), encoder.encode(jcs(unsignedConsent)), pub)) {
        return err(evidenceErrors.make('MODERATION_EVIDENCE_SIGNATURE_INVALID'));
      }
    }
    const messageKey = typeof parsed.messageKey === 'string' ? decodeBase64url(parsed.messageKey, E2EE_KEY_BYTES) : undefined;
    return ok({
      snapshotId: parsed.snapshotId,
      consent,
      disclosedObject: parsed.disclosedObject as Record<string, unknown>,
      ...(messageKey !== undefined ? { messageKey } : {}),
    });
  } catch {
    return err(appError('VALIDATION_FAILED'));
  }
}

/** Verifies an author's signed envelope strictly via @classrup/security ed25519VerifyStrict. */
export function verifyAuthorEnvelopeSignature(envelope: {
  readonly authorKey: string;
  readonly signature?: string;
  readonly signedPayload: Record<string, unknown>;
}): boolean {
  if (!envelope.signature) return false;
  try {
    const pub = publicKeyFromDid(envelope.authorKey);
    const sigBytes = decodeBase64url(envelope.signature, 64);
    if (sigBytes.length !== 64) return false;
    return ed25519VerifyStrict(sigBytes, encoder.encode(jcs(envelope.signedPayload)), pub);
  } catch {
    return false;
  }
}

/** Helper to derive a shared X25519 encryption key for raw X25519 sealing (interoperates with ModerationKey.x25519Pub). */
export function sealBytesForX25519Key(
  recipientX25519Pub: Uint8Array,
  ephemeralPrivateScalar: Uint8Array,
  plaintext: Uint8Array,
  aad: Uint8Array,
): Result<{ readonly nonce: string; readonly ciphertext: string }, AppError> {
  const agreed = agreeX25519(ephemeralPrivateScalar, recipientX25519Pub);
  if (!agreed.ok) return agreed;
  const key = sha256(agreed.value);
  agreed.value.fill(0);
  try {
    const enc = aeadEncrypt(key, plaintext, aad);
    if (!enc.ok) return enc;
    return ok({ nonce: encodeBase64url(enc.value.nonce), ciphertext: encodeBase64url(enc.value.ciphertext) });
  } finally {
    key.fill(0);
  }
}

// ---------------------------------------------------------------------------------------------- key store & encrypted blobs

export interface EvidenceKeyStore {
  createKey(keyId: string): Uint8Array;
  getKey(keyId: string): Uint8Array | undefined;
  destroyKey(keyId: string): boolean;
}

export function createMemoryEvidenceKeyStore(): EvidenceKeyStore {
  const keys = new Map<string, Uint8Array>();
  return {
    createKey(keyId) {
      const k = generateE2eeKey();
      keys.set(keyId, k);
      return k;
    },
    getKey(keyId) {
      return keys.get(keyId);
    },
    destroyKey(keyId) {
      const existing = keys.get(keyId);
      if (!existing) return false;
      existing.fill(0);
      keys.delete(keyId);
      return true;
    },
  };
}

/** Append-only access log sink used so read queries (ReadScope) still record immutable EvidenceAccess rows. */
export interface EvidenceAccessLogPort {
  append(entry: EvidenceAccessRecord & { readonly id: string }): void;
  listForSnapshot(tenantId: string, snapshotId: string): readonly (EvidenceAccessRecord & { readonly id: string })[];
  reduceToStubs(tenantId: string, snapshotId: string): void;
}

export function createMemoryEvidenceAccessLog(): EvidenceAccessLogPort {
  const entries: Array<EvidenceAccessRecord & { readonly id: string }> = [];
  return {
    append(entry) {
      entries.push(Object.freeze({ ...entry }));
    },
    listForSnapshot(tenantId, snapshotId) {
      return entries.filter((e) => e.tenantId === tenantId && e.snapshotId === snapshotId);
    },
    reduceToStubs(tenantId, snapshotId) {
      for (let i = 0; i < entries.length; i++) {
        const e = entries[i]!;
        if (e.tenantId === tenantId && e.snapshotId === snapshotId) {
          entries[i] = Object.freeze({
            id: e.id,
            tenantId: e.tenantId,
            snapshotId: e.snapshotId,
            accessorId: e.accessorId,
            accessorRole: e.accessorRole,
            action: e.action,
            purpose: e.purpose,
            occurredAt: e.occurredAt,
            stub: true,
          });
        }
      }
    },
  };
}

function storeEncryptedBodyBlob(
  tx: WriteScope,
  tenantId: string,
  keyStore: EvidenceKeyStore,
  blobId: string,
  keyId: string,
  nowIso: string,
  canonicalObj: Record<string, unknown>,
): Result<{ readonly blobId: string; readonly contentHash: string; readonly bytes: number }, AppError> {
  let canonicalText: string;
  try {
    canonicalText = jcs(canonicalObj);
  } catch {
    return err(appError('VALIDATION_FAILED'));
  }
  const plainBytes = encoder.encode(canonicalText);
  if (plainBytes.length > MAX_BODY_BYTES) {
    return err(appError('PAYLOAD_TOO_LARGE', { params: { maxBytes: MAX_BODY_BYTES, actualBytes: plainBytes.length } }));
  }
  const contentHash = digestBytesHex(plainBytes);
  const blobRepo = tx.repo(evidenceBlobRepo);
  const existing = blobRepo.query({ where: { hash: contentHash }, limit: 1 });
  if (!existing.ok) return existing;
  const hit = existing.value.items[0];
  if (hit && hit.data.keyId !== null && keyStore.getKey(hit.data.keyId) !== undefined) {
    const updated = blobRepo.put(hit.id, { ...hit.data, refCount: hit.data.refCount + 1 }, { expectedRevision: hit.revision });
    if (!updated.ok) return updated;
    return ok({ blobId: hit.id, contentHash, bytes: plainBytes.length });
  }

  const key = keyStore.createKey(keyId);
  const aad = encoder.encode(`${tenantId}|${contentHash}`);
  const enc = aeadEncrypt(key, plainBytes, aad);
  if (!enc.ok) {
    keyStore.destroyKey(keyId);
    return err(appError('DEPENDENCY_UNAVAILABLE'));
  }
  const saved = blobRepo.put(blobId, {
    tenantId,
    sha256: contentHash,
    bytes: plainBytes.length,
    keyId,
    nonce: encodeBase64url(enc.value.nonce),
    ciphertext: encodeBase64url(enc.value.ciphertext),
    refCount: 1,
    createdAt: nowIso,
  }, { expectedRevision: 0 });
  if (!saved.ok) {
    keyStore.destroyKey(keyId);
    return saved;
  }
  return ok({ blobId: saved.value.id, contentHash, bytes: plainBytes.length });
}

function decryptEvidenceBlob(
  tx: ReadScope,
  keyStore: EvidenceKeyStore,
  blobId: string,
): Result<{ readonly rawBytes: Uint8Array; readonly parsed: Record<string, unknown>; readonly recomputedHash: string }, AppError> {
  const blobRec = tx.repo(evidenceBlobRepo).get(blobId);
  if (!blobRec || blobRec.data.keyId === null) return err(appError('EXPIRED'));
  const key = keyStore.getKey(blobRec.data.keyId);
  if (!key) return err(appError('DEPENDENCY_UNAVAILABLE'));
  try {
    const nonce = decodeBase64url(blobRec.data.nonce, E2EE_NONCE_BYTES);
    const ciphertext = decodeBase64url(blobRec.data.ciphertext, MAX_BODY_BYTES + 64);
    const aad = encoder.encode(`${blobRec.data.tenantId}|${blobRec.data.sha256}`);
    const dec = aeadDecrypt(key, nonce, ciphertext, aad);
    if (!dec.ok) return err(appError('INTERNAL'));
    const recomputedHash = digestBytesHex(dec.value);
    const parsed = JSON.parse(decoder.decode(dec.value)) as Record<string, unknown>;
    return ok({ rawBytes: dec.value, parsed, recomputedHash });
  } catch {
    return err(appError('INTERNAL'));
  }
}

function decrementBlobAndShred(
  tx: WriteScope,
  keyStore: EvidenceKeyStore,
  blobId: string | null,
): Result<{ readonly shredded: boolean }, AppError> {
  if (!blobId) return ok({ shredded: false });
  const repo = tx.repo(evidenceBlobRepo);
  const rec = repo.get(blobId);
  if (!rec) return ok({ shredded: false });
  const nextCount = Math.max(0, rec.data.refCount - 1);
  if (nextCount === 0) {
    if (rec.data.keyId) keyStore.destroyKey(rec.data.keyId);
    const updated = repo.put(rec.id, { ...rec.data, refCount: 0, keyId: null, ciphertext: '' }, { expectedRevision: rec.revision });
    if (!updated.ok) return updated;
    const removed = repo.remove(rec.id, { expectedRevision: updated.value.revision });
    if (!removed.ok) return removed;
    return ok({ shredded: true });
  }
  const updated = repo.put(rec.id, { ...rec.data, refCount: nextCount }, { expectedRevision: rec.revision });
  if (!updated.ok) return updated;
  return ok({ shredded: false });
}

// ---------------------------------------------------------------------------------------------- ports & options

export interface CapturedTargetSource {
  readonly targetType: EvidenceTargetType;
  readonly targetId: string;
  readonly targetCid: string;
  readonly targetRevision: number;
  readonly authorKey: string;
  readonly authorSignature?: string;
  /** Signed canonical payload used to verify authorSignature. */
  readonly authorSignedPayload: Record<string, unknown>;
  /** Full content object (for public targets or P2 plaintext during prepare_disclosure). */
  readonly content: Record<string, unknown>;
  /** Metadata-only view for P2 targets (e.g., messageCid + sender-signed envelope without wrappedKeys). */
  readonly metadata?: Record<string, unknown>;
  /** Optional message envelope fields for PRV-9 message key commitment check. */
  readonly messageEnvelope?: MessageEnvelopeForCommitment;
  readonly mediaRefs?: readonly EvidenceMediaRef[];
}

export interface EvidenceSourcePort {
  resolve(query: { readonly targetType: EvidenceTargetType; readonly targetId: string; readonly targetRevision?: number }): CapturedTargetSource | undefined;
}

export interface EvidenceOptions {
  readonly mode?: 'vault' | 'relay';
  readonly principalKey?: string;
  readonly keyStore?: EvidenceKeyStore;
  readonly accessLog?: EvidenceAccessLogPort;
  readonly sourceStore?: EvidenceSourcePort;
  /** Optional custom signature verifier (defaults to strict Ed25519 over authorSignedPayload). */
  readonly verifySignature?: (envelope: { readonly authorKey: string; readonly signature?: string; readonly signedPayload: Record<string, unknown> }) => boolean;
  /** Relay authorization check: is moderator assigned to caseId? */
  readonly isModeratorAssignedToCase?: (moderatorDid: string, caseId: string) => boolean;
  /** Subject authorization check: does an appeal exist for appealId belonging to authorKey citing snapshotId? */
  readonly hasSubjectAppealForSnapshot?: (authorKey: string, appealId: string, snapshotId: string) => boolean;
  /** P0 media resolver on relay ingest_bundle; returns true if P0 blob:sha256 exists. */
  readonly hasPublicMediaBlob?: (ref: string) => boolean;
  /** Relay legal hold check (privacy.legal_hold.check). */
  readonly isUnderLegalHold?: (query: { readonly authorKey: string; readonly targetCid: string }) => boolean;
  readonly metrics?: MetricsRegistry;
}

export const EVIDENCE_ROLES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'moderation.evidence.capture': ['principal', 'member', 'moderator', 'operator'],
  'moderation.evidence.ingest_bundle': ['operator', 'system'],
  'moderation.evidence.verify': ['principal', 'member', 'moderator', 'operator'],
  'moderation.evidence.disclose': ['principal', 'member'],
  'moderation.evidence.read_as_reviewer': ['principal', 'member', 'moderator', 'operator'],
  'moderation.evidence.read_as_subject': ['member', 'principal'],
  'moderation.evidence.read_access_log': ['principal', 'member', 'operator'],
});

function actorIdOf(ctx: { readonly actor: { readonly kind: string } }): string | undefined {
  return 'id' in ctx.actor ? (ctx.actor as { readonly id: string }).id : undefined;
}

function actorRolesOf(ctx: { readonly actor: { readonly kind: string; readonly roles?: readonly string[] } }): readonly string[] {
  return ctx.actor.roles ?? [];
}

function resolveAccessorRole(ctx: { readonly actor: { readonly kind: string; readonly roles?: readonly string[] } }, mode: 'vault' | 'relay'): AccessorRole {
  if (ctx.actor.kind === 'system') return 'system';
  const roles = actorRolesOf(ctx);
  if (ctx.actor.kind === 'operator' || roles.includes('operator')) return 'operator';
  if (roles.includes('moderator')) return 'moderator';
  return mode === 'vault' ? 'local_principal' : 'subject';
}

function writeAccessRowInTx(
  tx: WriteScope,
  id: string,
  row: EvidenceAccessRecord,
  accessLog?: EvidenceAccessLogPort,
): Result<void, AppError> {
  const saved = tx.repo(evidenceAccessRepo).put(id, row, { expectedRevision: 0 });
  if (!saved.ok) return saved;
  accessLog?.append({ ...row, id });
  return ok(undefined);
}

// ---------------------------------------------------------------------------------------------- purge port helper

export interface PurgeSnapshotResult {
  readonly snapshotId: string;
  readonly purged: boolean;
  readonly deferredLegalHold: boolean;
  readonly blobsShredded: number;
}

/** RetentionPurgePort implementation for F12.S01.M02 (re-checks legal holds before cryptographic shredding). */
export function purgeEvidenceSnapshot(
  ctx: { readonly tx: WriteScope; readonly tenantId: string; readonly clock: { readonly iso: () => string; readonly now: () => number }; readonly ids: { readonly next: () => string } },
  snapshotId: string,
  opts: { readonly mode?: 'vault' | 'relay'; readonly keyStore: EvidenceKeyStore; readonly accessLog?: EvidenceAccessLogPort; readonly isUnderLegalHold?: (q: { readonly authorKey: string; readonly targetCid: string }) => boolean },
): Result<PurgeSnapshotResult, AppError> {
  const repo = ctx.tx.repo(evidenceSnapshotRepo);
  const rec = repo.get(snapshotId);
  if (!rec) return err(appError('NOT_FOUND'));
  if (rec.data.lifecycle === 'purged') {
    return ok({ snapshotId, purged: false, deferredLegalHold: false, blobsShredded: 0 });
  }
  const mode = opts.mode ?? 'vault';
  const held = mode === 'relay' && (opts.isUnderLegalHold?.({ authorKey: rec.data.authorKey, targetCid: rec.data.targetCid }) ?? rec.data.legalHold);
  if (held) {
    if (!rec.data.legalHold) {
      const flagged = repo.put(rec.id, { ...rec.data, legalHold: true, updatedAt: ctx.clock.iso() }, { expectedRevision: rec.revision });
      if (!flagged.ok) return flagged;
    }
    return ok({ snapshotId, purged: false, deferredLegalHold: true, blobsShredded: 0 });
  }

  const nextLife = evidenceLifecycleMachine.next(rec.data.lifecycle, 'purge');
  if (!nextLife.ok) return nextLife;

  let blobsShredded = 0;
  const bodyDec = decrementBlobAndShred(ctx.tx, opts.keyStore, rec.data.bodyBlobId);
  if (!bodyDec.ok) return bodyDec;
  if (bodyDec.value.shredded) blobsShredded += 1;

  for (const m of rec.data.mediaRefs) {
    if (m.copiedBlobId) {
      const mDec = decrementBlobAndShred(ctx.tx, opts.keyStore, m.copiedBlobId);
      if (!mDec.ok) return mDec;
      if (mDec.value.shredded) blobsShredded += 1;
    }
  }

  const nowIso = ctx.clock.iso();
  const purged = repo.put(rec.id, {
    ...rec.data,
    lifecycle: nextLife.value,
    legalHold: false,
    bodyBlobId: null,
    mediaRefs: [],
    updatedAt: nowIso,
  }, { expectedRevision: rec.revision });
  if (!purged.ok) return purged;

  // Reduce existing access log entries to stubs (in-memory mirror) and append purge access row.
  opts.accessLog?.reduceToStubs(ctx.tenantId, snapshotId);
  const acc = writeAccessRowInTx(ctx.tx, ctx.ids.next(), {
    tenantId: ctx.tenantId,
    snapshotId,
    accessorId: 'system:retention_purge',
    accessorRole: 'system',
    action: 'purge',
    purpose: 'system',
    occurredAt: nowIso,
  }, opts.accessLog);
  if (!acc.ok) return acc;

  return ok({ snapshotId, purged: true, deferredLegalHold: false, blobsShredded });
}

// ---------------------------------------------------------------------------------------------- definitions

const inlineSourceSchema = z.strictObject({
  targetCid: z.string().min(1).max(200),
  targetRevision: z.int().min(1).default(1),
  authorKey: decodableDid(),
  authorSignature: z.string().max(200).optional(),
  authorSignedPayload: z.record(z.string(), z.unknown()).optional(),
  content: z.record(z.string(), z.unknown()),
  metadata: z.record(z.string(), z.unknown()).optional(),
  messageEnvelope: z.strictObject({
    id: z.string().min(1).max(128),
    threadId: z.string().min(1).max(128),
    senderDeviceId: z.string().min(1).max(128),
    nonce: z.string().min(1).max(64),
    ciphertext: z.string().min(1),
    keyCommitment: z.string().min(1).max(64),
  }).optional(),
  mediaRefs: z.array(evidenceMediaRefSchema).max(MAX_MEDIA_ITEMS).optional(),
});

export function evidenceDefinitions(options: EvidenceOptions = {}) {
  const mode = options.mode ?? 'vault';
  const keyStore = options.keyStore ?? createMemoryEvidenceKeyStore();
  const accessLog = options.accessLog ?? createMemoryEvidenceAccessLog();
  const verifySig = options.verifySignature ?? verifyAuthorEnvelopeSignature;

  const capturesCounter = options.metrics?.counter({ name: 'classrup_moderation_evidence_captures_total', help: 'Evidence captures by outcome.', labels: ['outcome'] });
  const integrityFailCounter = options.metrics?.counter({ name: 'classrup_moderation_evidence_integrity_failures_total', help: 'Evidence integrity failures.', labels: ['outcome'] });
  const readsCounter = options.metrics?.counter({ name: 'classrup_moderation_evidence_reads_total', help: 'Evidence reads by purpose.', labels: ['outcome'] });

  // Internal vault-local cache of original P2 plaintext for prepare_disclosure when sourceStore is not injected.
  const vaultPlaintextSources = new Map<string, { readonly content: Record<string, unknown>; readonly messageEnvelope?: MessageEnvelopeForCommitment }>();

  // 1. moderation.evidence.capture
  const capture = defineCommand({
    name: 'moderation.evidence.capture',
    module: EVIDENCE_MODULE,
    capability: 'moderation.evidence.capture',
    surface: 'both',
    idempotent: true,
    input: z.strictObject({
      targetType: z.enum(EVIDENCE_TARGET_TYPES),
      targetId: uuidv7String(),
      targetRevision: z.int().min(1).optional(),
      captureReason: z.enum(CAPTURE_REASONS),
      caseId: uuidv7String().optional(),
      reporterClaim: z.boolean().optional(),
      /** Optional inline target envelope when no external EvidenceSourcePort is wired. */
      source: inlineSourceSchema.optional(),
    }),
    output: z.strictObject({
      snapshotId: z.string(),
      contentHash: z.string().regex(HEX64_RE),
      authorSignatureStatus: z.enum(['valid', 'invalid', 'absent_reporter_claim']),
      disclosure: z.enum(DISCLOSURE_MODES),
      capturedAt: timestamp(),
      revision: z.literal(1),
    }),
    handler(ctx: CommandContext, input) {
      const actorId = actorIdOf(ctx);
      if (!actorId) return err(appError('FORBIDDEN'));
      if (mode === 'vault' && options.principalKey && actorId !== options.principalKey) {
        return err(appError('FORBIDDEN'));
      }
      if (mode === 'relay') {
        const roles = actorRolesOf(ctx);
        const isMod = roles.includes('moderator') || roles.includes('operator') || ctx.actor.kind === 'operator';
        if (!isMod) return err(appError('FORBIDDEN'));
        if (input.caseId && options.isModeratorAssignedToCase && !roles.includes('operator') && ctx.actor.kind !== 'operator') {
          if (!options.isModeratorAssignedToCase(actorId, input.caseId)) return err(appError('FORBIDDEN'));
        }
      }

      const resolved: CapturedTargetSource | undefined = options.sourceStore?.resolve({
        targetType: input.targetType,
        targetId: input.targetId,
        ...(input.targetRevision !== undefined ? { targetRevision: input.targetRevision } : {}),
      }) ?? (input.source ? {
        targetType: input.targetType,
        targetId: input.targetId,
        targetCid: input.source.targetCid,
        targetRevision: input.targetRevision ?? input.source.targetRevision,
        authorKey: input.source.authorKey,
        ...(input.source.authorSignature !== undefined ? { authorSignature: input.source.authorSignature } : {}),
        authorSignedPayload: input.source.authorSignedPayload ?? input.source.content,
        content: input.source.content,
        ...(input.source.metadata !== undefined ? { metadata: input.source.metadata } : {}),
        ...(input.source.messageEnvelope !== undefined ? { messageEnvelope: input.source.messageEnvelope } : {}),
        ...(input.source.mediaRefs !== undefined ? { mediaRefs: input.source.mediaRefs } : {}),
      } : undefined);

      if (!resolved) {
        capturesCounter?.inc({ outcome: 'missing' });
        return err(evidenceErrors.make('MODERATION_EVIDENCE_SOURCE_MISSING'));
      }
      if (input.targetRevision !== undefined && resolved.targetRevision !== input.targetRevision) {
        capturesCounter?.inc({ outcome: 'missing' });
        return err(evidenceErrors.make('MODERATION_EVIDENCE_SOURCE_MISSING'));
      }

      // V03: media limits
      const mediaRefs = resolved.mediaRefs ?? [];
      if (mediaRefs.length > MAX_MEDIA_ITEMS || mediaRefs.some((m) => m.bytes > MAX_MEDIA_ITEM_BYTES)) {
        capturesCounter?.inc({ outcome: 'too_large' });
        return err(appError('PAYLOAD_TOO_LARGE'));
      }

      // V04: author signature check (unsigned only allowed as reporter_claim on message)
      const isReporterClaim = input.reporterClaim === true && input.targetType === 'message' && !resolved.authorSignature;
      let authorSignatureStatus: 'valid' | 'invalid' | 'absent_reporter_claim';
      if (isReporterClaim) {
        authorSignatureStatus = 'absent_reporter_claim';
      } else {
        const sigOk = verifySig({
          authorKey: resolved.authorKey,
          ...(resolved.authorSignature !== undefined ? { signature: resolved.authorSignature } : {}),
          signedPayload: resolved.authorSignedPayload,
        });
        if (!sigOk) {
          capturesCounter?.inc({ outcome: 'signature_invalid' });
          return err(evidenceErrors.make('MODERATION_EVIDENCE_SIGNATURE_INVALID'));
        }
        authorSignatureStatus = 'valid';
      }

      const isP2 = P2_TARGET_TYPES.has(input.targetType);
      const disclosure: DisclosureMode = isReporterClaim
        ? 'reporter_claim'
        : isP2
          ? 'metadata_only'
          : 'public_target';

      // PRV-9 / V08: P2 targets are NEVER stored in plaintext at capture; metadata only until approved disclosure.
      const storedBody: Record<string, unknown> = isP2
        ? omitUndefined({
            targetType: input.targetType,
            targetId: input.targetId,
            targetCid: resolved.targetCid,
            targetRevision: resolved.targetRevision,
            authorKey: resolved.authorKey,
            authorSignatureStatus,
            ...(resolved.metadata ?? {}),
            ...(resolved.messageEnvelope ? {
              messageEnvelope: {
                id: resolved.messageEnvelope.id,
                threadId: resolved.messageEnvelope.threadId,
                senderDeviceId: resolved.messageEnvelope.senderDeviceId,
                nonce: resolved.messageEnvelope.nonce,
                ciphertext: resolved.messageEnvelope.ciphertext,
                keyCommitment: resolved.messageEnvelope.keyCommitment,
              },
            } : {}),
          })
        : {
            targetType: input.targetType,
            targetId: input.targetId,
            targetCid: resolved.targetCid,
            targetRevision: resolved.targetRevision,
            authorKey: resolved.authorKey,
            content: resolved.content,
          };

      const nowIso = ctx.clock.iso();
      const snapshotId = ctx.ids.next();
      const storedBlob = storeEncryptedBodyBlob(
        ctx.tx, ctx.tenantId, keyStore, ctx.ids.next(), `evk:${ctx.ids.next()}`, nowIso, storedBody,
      );
      if (!storedBlob.ok) {
        capturesCounter?.inc({ outcome: storedBlob.error.code === 'PAYLOAD_TOO_LARGE' ? 'too_large' : 'missing' });
        return storedBlob;
      }

      const snapshot: EvidenceSnapshotRecord = omitUndefined({
        tenantId: ctx.tenantId,
        targetType: input.targetType,
        targetId: input.targetId,
        targetCid: resolved.targetCid,
        targetRevision: resolved.targetRevision,
        authorKey: resolved.authorKey,
        authorSignatureStatus,
        captureReason: input.captureReason,
        disclosure,
        commitmentStatus: input.targetType === 'message' ? ('not_checkable' as const) : undefined,
        contentHash: storedBlob.value.contentHash,
        bodyBlobId: storedBlob.value.blobId,
        mediaRefs: [...mediaRefs],
        capturedBy: actorId,
        capturedAt: nowIso,
        integrity: 'verified' as const,
        lifecycle: 'active' as const,
        legalHold: false,
        updatedAt: nowIso,
      });

      const saved = ctx.tx.repo(evidenceSnapshotRepo).put(snapshotId, snapshot, { expectedRevision: 0 });
      if (!saved.ok) return saved;

      if (mode === 'vault' && isP2) {
        vaultPlaintextSources.set(snapshotId, {
          content: resolved.content,
          ...(resolved.messageEnvelope !== undefined ? { messageEnvelope: resolved.messageEnvelope } : {}),
        });
      }

      const acc = writeAccessRowInTx(ctx.tx, ctx.ids.next(), omitUndefined({
        tenantId: ctx.tenantId,
        snapshotId,
        accessorId: actorId,
        accessorRole: resolveAccessorRole(ctx, mode),
        action: 'capture' as const,
        purpose: input.caseId ? ('case_review' as const) : ('system' as const),
        caseId: input.caseId,
        occurredAt: nowIso,
      }), accessLog);
      if (!acc.ok) return acc;

      ctx.emit(evidenceCapturedEvent, {
        aggregate: { type: 'evidence_snapshot', id: snapshotId },
        revision: 1,
        payload: {
          snapshotId,
          targetType: input.targetType,
          targetId: input.targetId,
          targetCid: resolved.targetCid,
          targetRevision: resolved.targetRevision,
          contentHash: storedBlob.value.contentHash,
          captureReason: input.captureReason,
          disclosure,
        },
      });

      capturesCounter?.inc({ outcome: 'ok' });
      return ok({
        snapshotId,
        contentHash: storedBlob.value.contentHash,
        authorSignatureStatus,
        disclosure,
        capturedAt: nowIso,
        revision: 1 as const,
      });
    },
  });

  // 2. moderation.evidence.ingest_bundle (relay-local in-process call, surface 'vault' => not HTTP-routable)
  const ingestBundle = defineCommand({
    name: 'moderation.evidence.ingest_bundle',
    module: EVIDENCE_MODULE,
    capability: 'moderation.evidence.ingest_bundle',
    surface: 'vault',
    idempotent: true,
    input: z.strictObject({
      sourceRef: z.string().min(1).max(128),
      snapshot: z.strictObject({
        targetType: z.enum(EVIDENCE_TARGET_TYPES),
        targetId: z.string().min(1).max(128),
        targetCid: z.string().min(1).max(200),
        targetRevision: z.int().min(1).default(1),
        canonicalObject: z.record(z.string(), z.unknown()),
        authorEnvelope: z.strictObject({
          authorKey: decodableDid(),
          signature: z.string().max(200).optional(),
          signedPayload: z.record(z.string(), z.unknown()),
          messageEnvelope: z.strictObject({
            id: z.string().min(1).max(128),
            threadId: z.string().min(1).max(128),
            senderDeviceId: z.string().min(1).max(128),
            nonce: z.string().min(1).max(64),
            ciphertext: z.string().min(1),
            keyCommitment: z.string().min(1).max(64),
          }).optional(),
        }),
        disclosure: z.enum(DISCLOSURE_MODES),
        consentRecord: disclosureConsentSchema.optional(),
        redactions: z.array(redactionCountSchema).optional(),
        mediaRefs: z.array(evidenceMediaRefSchema).max(MAX_MEDIA_ITEMS).default([]),
        messageKey: z.string().max(100).optional(),
      }),
    }),
    output: z.strictObject({
      snapshotId: z.string(),
      contentHash: z.string().regex(HEX64_RE),
      integrity: z.enum(['verified', 'failed']),
      commitmentStatus: z.enum(['verified', 'not_checkable']).optional(),
      missingMedia: z.array(z.string()),
    }),
    handler(ctx: CommandContext, input) {
      const s = input.snapshot;
      const isP2 = P2_TARGET_TYPES.has(s.targetType);

      // V08: P2 target cannot arrive as public_target; participant_disclosure requires explicit PRV-9 consent record.
      if (isP2 && s.disclosure === 'public_target') {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'snapshot.disclosure', code: 'P2_PUBLIC_FORBIDDEN' }] }));
      }
      if (s.disclosure === 'participant_disclosure') {
        if (!s.consentRecord || s.consentRecord.explicitConsent !== true) {
          return err(appError('PRECONDITION_FAILED', { params: { reason: 'PRV9_EXPLICIT_CONSENT_REQUIRED' } }));
        }
        if (s.consentRecord.reporterSig) {
          const { reporterSig, ...unsignedConsent } = s.consentRecord;
          try {
            const pub = publicKeyFromDid(s.consentRecord.reporterKey);
            if (!ed25519VerifyStrict(decodeBase64url(reporterSig, 64), encoder.encode(jcs(unsignedConsent)), pub)) {
              return err(evidenceErrors.make('MODERATION_EVIDENCE_SIGNATURE_INVALID'));
            }
          } catch {
            return err(evidenceErrors.make('MODERATION_EVIDENCE_SIGNATURE_INVALID'));
          }
        }
      }

      // V03: media limits
      if (s.mediaRefs.length > MAX_MEDIA_ITEMS || s.mediaRefs.some((m) => m.bytes > MAX_MEDIA_ITEM_BYTES)) {
        return err(appError('PAYLOAD_TOO_LARGE'));
      }

      // V04: author signature check
      const isReporterClaim = s.disclosure === 'reporter_claim' && s.targetType === 'message' && !s.authorEnvelope.signature;
      let authorSignatureStatus: 'valid' | 'invalid' | 'absent_reporter_claim';
      if (isReporterClaim) {
        authorSignatureStatus = 'absent_reporter_claim';
      } else {
        const sigOk = verifySig({
          authorKey: s.authorEnvelope.authorKey,
          ...(s.authorEnvelope.signature !== undefined ? { signature: s.authorEnvelope.signature } : {}),
          signedPayload: s.authorEnvelope.signedPayload,
        });
        if (!sigOk) return err(evidenceErrors.make('MODERATION_EVIDENCE_SIGNATURE_INVALID'));
        authorSignatureStatus = 'valid';
      }

      // V09: messageKey K verification (only allowed for unredacted message participant_disclosure)
      let commitmentStatus: 'verified' | 'not_checkable' | undefined = s.targetType === 'message' ? 'not_checkable' : undefined;
      if (s.messageKey !== undefined) {
        const anyRedacted = (s.redactions ?? []).some((r) => r.count > 0);
        if (s.targetType !== 'message' || s.disclosure !== 'participant_disclosure' || anyRedacted || !s.authorEnvelope.messageEnvelope) {
          return err(evidenceErrors.make('MODERATION_EVIDENCE_COMMITMENT_MISMATCH'));
        }
        let keyBytes: Uint8Array;
        try {
          keyBytes = decodeBase64url(s.messageKey, E2EE_KEY_BYTES);
        } catch {
          return err(evidenceErrors.make('MODERATION_EVIDENCE_COMMITMENT_MISMATCH'));
        }
        const check = verifyMessageKeyCommitment({
          messageKey: keyBytes,
          envelope: s.authorEnvelope.messageEnvelope,
          disclosedPlaintext: s.canonicalObject,
        });
        if (!check.ok) return check;
        commitmentStatus = 'verified';
      }

      // Compute canonical content hash and check idempotency on (sourceRef, contentHash).
      let contentHash: string;
      try {
        const rawBytes = encoder.encode(jcs(s.canonicalObject));
        if (rawBytes.length > MAX_BODY_BYTES) return err(appError('PAYLOAD_TOO_LARGE'));
        contentHash = digestBytesHex(rawBytes);
      } catch {
        return err(appError('VALIDATION_FAILED'));
      }

      const missingMedia: string[] = [];
      for (const m of s.mediaRefs) {
        if (BLOB_REF_RE.test(m.ref) && options.hasPublicMediaBlob && !options.hasPublicMediaBlob(m.ref)) {
          missingMedia.push(m.ref);
        }
      }

      const snapRepo = ctx.tx.repo(evidenceSnapshotRepo);
      const dup = snapRepo.query({ where: { sourceHash: `${input.sourceRef}\u0001${contentHash}` }, limit: 1 });
      if (!dup.ok) return dup;
      const existing = dup.value.items[0];
      if (existing) {
        return ok({
          snapshotId: existing.id,
          contentHash: existing.data.contentHash,
          integrity: existing.data.integrity,
          ...(existing.data.commitmentStatus !== undefined ? { commitmentStatus: existing.data.commitmentStatus } : {}),
          missingMedia,
        });
      }

      const nowIso = ctx.clock.iso();
      const snapshotId = ctx.ids.next();
      const bodyWithKey = s.messageKey !== undefined
        ? { ...s.canonicalObject, __messageKey: s.messageKey }
        : s.canonicalObject;
      const storedBlob = storeEncryptedBodyBlob(
        ctx.tx, ctx.tenantId, keyStore, ctx.ids.next(), `evk:${ctx.ids.next()}`, nowIso, bodyWithKey,
      );
      if (!storedBlob.ok) return storedBlob;

      const snapshot: EvidenceSnapshotRecord = omitUndefined({
        tenantId: ctx.tenantId,
        targetType: s.targetType,
        targetId: s.targetId,
        targetCid: s.targetCid,
        targetRevision: s.targetRevision,
        authorKey: s.authorEnvelope.authorKey,
        authorSignatureStatus,
        captureReason: 'report' as const,
        disclosure: s.disclosure,
        disclosureState: s.disclosure === 'participant_disclosure' ? ('export_prepared' as const) : undefined,
        redactionRulesVersion: s.disclosure === 'participant_disclosure' ? REDACT_RULES_VERSION : undefined,
        redactions: s.redactions,
        commitmentStatus,
        messageKeyIncluded: s.messageKey !== undefined ? true : undefined,
        consentRecord: s.consentRecord,
        contentHash,
        bodyBlobId: storedBlob.value.blobId,
        mediaRefs: [...s.mediaRefs],
        capturedBy: actorIdOf(ctx) ?? 'system:ingest',
        sourceRef: input.sourceRef,
        capturedAt: nowIso,
        integrity: 'verified' as const,
        lifecycle: 'active' as const,
        legalHold: false,
        updatedAt: nowIso,
      });

      const saved = snapRepo.put(snapshotId, snapshot, { expectedRevision: 0 });
      if (!saved.ok) return saved;

      const acc = writeAccessRowInTx(ctx.tx, ctx.ids.next(), {
        tenantId: ctx.tenantId,
        snapshotId,
        accessorId: actorIdOf(ctx) ?? 'system:ingest',
        accessorRole: 'system',
        action: 'capture',
        purpose: 'case_review',
        occurredAt: nowIso,
      }, accessLog);
      if (!acc.ok) return acc;

      ctx.emit(evidenceCapturedEvent, {
        aggregate: { type: 'evidence_snapshot', id: snapshotId },
        revision: 1,
        payload: {
          snapshotId,
          targetType: s.targetType,
          targetId: s.targetId,
          targetCid: s.targetCid,
          targetRevision: s.targetRevision,
          contentHash,
          captureReason: 'report',
          disclosure: s.disclosure,
        },
      });

      return ok({
        snapshotId,
        contentHash,
        integrity: 'verified' as const,
        ...(commitmentStatus !== undefined ? { commitmentStatus } : {}),
        missingMedia,
      });
    },
  });

  // 3. moderation.evidence.verify
  const verify = defineCommand({
    name: 'moderation.evidence.verify',
    module: EVIDENCE_MODULE,
    capability: 'moderation.evidence.verify',
    surface: 'both',
    idempotent: true,
    input: z.strictObject({
      snapshotId: z.string().min(1).max(128),
    }),
    output: z.strictObject({
      snapshotId: z.string(),
      integrity: z.enum(['verified', 'failed']),
      recomputedHash: z.string(),
      authorSignatureStatus: z.enum(['valid', 'invalid', 'absent_reporter_claim']),
    }),
    handler(ctx: CommandContext, input) {
      const actorId = actorIdOf(ctx);
      if (!actorId) return err(appError('FORBIDDEN'));
      const repo = ctx.tx.repo(evidenceSnapshotRepo);
      const rec = repo.get(input.snapshotId);
      if (!rec) return err(appError('NOT_FOUND'));
      if (rec.data.lifecycle === 'purged') return err(appError('EXPIRED'));

      let integrity: EvidenceIntegrity = rec.data.integrity;
      let recomputedHash = '';

      if (rec.data.bodyBlobId === null) {
        integrity = 'failed';
      } else {
        const dec = decryptEvidenceBlob(ctx.tx, keyStore, rec.data.bodyBlobId);
        if (!dec.ok) {
          integrity = 'failed';
        } else {
          // Strip internal __messageKey wrapper when recomputing canonical object hash if present.
          const { __messageKey: _mk, ...visible } = dec.value.parsed;
          recomputedHash = digestValueHex(visible);
          if (recomputedHash !== rec.data.contentHash) {
            integrity = 'failed';
          }
        }
      }

      // Integrity transitions verified -> failed only (never back to verified).
      if (rec.data.integrity === 'failed') {
        integrity = 'failed';
      }

      const nowIso = ctx.clock.iso();
      if (integrity === 'failed' && rec.data.integrity !== 'failed') {
        const nextInt = evidenceIntegrityMachine.next(rec.data.integrity, 'fail');
        if (!nextInt.ok) return nextInt;
        const saved = repo.put(rec.id, { ...rec.data, integrity: nextInt.value, updatedAt: nowIso }, { expectedRevision: rec.revision });
        if (!saved.ok) return saved;
        integrityFailCounter?.inc({ outcome: 'failed' });
      }

      const acc = writeAccessRowInTx(ctx.tx, ctx.ids.next(), {
        tenantId: ctx.tenantId,
        snapshotId: rec.id,
        accessorId: actorId,
        accessorRole: resolveAccessorRole(ctx, mode),
        action: 'verify',
        purpose: 'audit',
        occurredAt: nowIso,
      }, accessLog);
      if (!acc.ok) return acc;

      return ok({
        snapshotId: rec.id,
        integrity,
        recomputedHash,
        authorSignatureStatus: rec.data.authorSignatureStatus,
      });
    },
  });

  // 4. moderation.evidence.prepare_disclosure (vault-local PRV-9 redact/1 preview)
  const prepareDisclosure = defineCommand({
    name: 'moderation.evidence.prepare_disclosure',
    module: EVIDENCE_MODULE,
    capability: 'moderation.evidence.disclose',
    surface: 'vault',
    idempotent: true,
    input: z.strictObject({
      snapshotId: z.string().min(1).max(128),
      manualRedactions: z.array(z.string().min(1).max(200)).max(50).optional(),
      /** Optional plaintext object when sourceStore is not injected (vault-local). */
      plaintextObject: z.record(z.string(), z.unknown()).optional(),
    }),
    output: z.strictObject({
      snapshotId: z.string(),
      previewDigest: z.string().regex(HEX64_RE),
      redactedObject: z.record(z.string(), z.unknown()),
      redactions: z.array(redactionCountSchema),
      rulesVersion: z.literal(REDACT_RULES_VERSION),
    }),
    handler(ctx: CommandContext, input) {
      if (mode !== 'vault') return err(appError('FORBIDDEN'));
      const actorId = actorIdOf(ctx);
      if (!actorId || (options.principalKey && actorId !== options.principalKey)) return err(appError('FORBIDDEN'));

      const snapRepo = ctx.tx.repo(evidenceSnapshotRepo);
      const rec = snapRepo.get(input.snapshotId);
      if (!rec) return err(appError('NOT_FOUND'));
      if (rec.data.lifecycle === 'purged') return err(appError('CONFLICT_STATE'));
      if (rec.data.capturedBy !== actorId) return err(appError('FORBIDDEN'));
      if (!P2_TARGET_TYPES.has(rec.data.targetType)) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'snapshotId', code: 'NOT_P2_TARGET' }] }));
      }

      const currentState: EvidenceDisclosureState = rec.data.disclosureState ?? 'metadata_only';
      const nextState = evidenceDisclosureMachine.next(currentState, 'prepare');
      if (!nextState.ok) return nextState;

      const sourcePlaintext = input.plaintextObject
        ?? vaultPlaintextSources.get(rec.id)?.content
        ?? options.sourceStore?.resolve({ targetType: rec.data.targetType, targetId: rec.data.targetId, targetRevision: rec.data.targetRevision })?.content;
      if (!sourcePlaintext) {
        return err(evidenceErrors.make('MODERATION_EVIDENCE_SOURCE_MISSING'));
      }

      const redacted = applyRedactV1(sourcePlaintext, input.manualRedactions);
      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      const expiresAt = new Date(nowMs + PREVIEW_TTL_MS).toISOString();

      const previewRepo = ctx.tx.repo(evidencePreviewRepo);
      const existingPrev = previewRepo.get(rec.id);
      const putPrev = previewRepo.put(rec.id, {
        tenantId: ctx.tenantId,
        snapshotId: rec.id,
        ownerKey: actorId,
        previewDigest: redacted.previewDigest,
        rulesVersion: REDACT_RULES_VERSION,
        redactedObject: redacted.redactedObject,
        redactions: [...redacted.redactions],
        createdAt: nowIso,
        expiresAt,
      }, { expectedRevision: existingPrev?.revision ?? 0 });
      if (!putPrev.ok) return putPrev;

      const putSnap = snapRepo.put(rec.id, omitUndefined({
        ...rec.data,
        disclosureState: 'previewed' as const,
        redactionRulesVersion: REDACT_RULES_VERSION,
        redactions: [...redacted.redactions],
        updatedAt: nowIso,
      }), { expectedRevision: rec.revision });
      if (!putSnap.ok) return putSnap;

      return ok({
        snapshotId: rec.id,
        previewDigest: redacted.previewDigest,
        redactedObject: redacted.redactedObject,
        redactions: [...redacted.redactions],
        rulesVersion: REDACT_RULES_VERSION,
      });
    },
  });

  // 5. moderation.evidence.approve_disclosure (vault-local PRV-9 explicit consent + optional sealing)
  const approveDisclosure = defineCommand({
    name: 'moderation.evidence.approve_disclosure',
    module: EVIDENCE_MODULE,
    capability: 'moderation.evidence.disclose',
    surface: 'vault',
    idempotent: true,
    input: z.strictObject({
      snapshotId: z.string().min(1).max(128),
      previewDigest: z.string().regex(HEX64_RE),
      /** Explicit consent flag (PRV-9): refusing or omitting consent when explicitly false fails closed. */
      explicitConsent: z.boolean().optional(),
      relayId: decodableDid().optional(),
      moderationKeyId: z.string().min(1).max(200).optional(),
      /** Relay moderation Ed25519 public key (base64url 32 bytes) to produce PRV-9 sealed disclosure via sealForDevices. */
      relayModerationEd25519Pub: z.string().max(100).optional(),
      reporterSig: z.string().max(200).optional(),
      /** 32-byte per-message key K (base64url), ONLY permitted when targetType === message and redactions count === 0. */
      messageKey: z.string().max(100).optional(),
      /** Optional signed message envelope for K commitment/decryption verification if not cached locally. */
      messageEnvelope: z.strictObject({
        id: z.string().min(1).max(128),
        threadId: z.string().min(1).max(128),
        senderDeviceId: z.string().min(1).max(128),
        nonce: z.string().min(1).max(64),
        ciphertext: z.string().min(1),
        keyCommitment: z.string().min(1).max(64),
      }).optional(),
    }),
    output: z.strictObject({
      snapshotId: z.string(),
      disclosure: z.literal('participant_disclosure'),
      contentHash: z.string().regex(HEX64_RE),
      messageKeyEligible: z.boolean(),
      commitmentStatus: z.enum(['verified', 'not_checkable']).optional(),
      consentId: z.string(),
      sealedDisclosure: z.strictObject({
        v: z.literal(1),
        type: z.literal('classrup.moderation.prv9_disclosure/v1'),
        relayId: z.string(),
        moderationKeyId: z.string(),
        consentId: z.string(),
        snapshotId: z.string(),
        previewDigest: z.string(),
        sealedBytes: z.string(),
        wrappedKey: z.strictObject({
          recipientDeviceId: z.string(),
          ephemeralPub: z.string(),
          nonce: z.string(),
          wrappedKey: z.string(),
        }).optional(),
      }).optional(),
    }),
    handler(ctx: CommandContext, input) {
      if (mode !== 'vault') return err(appError('FORBIDDEN'));
      const actorId = actorIdOf(ctx);
      if (!actorId || (options.principalKey && actorId !== options.principalKey)) return err(appError('FORBIDDEN'));

      // PRV-9 strict consent gate: refuse if explicitConsent is false.
      if (input.explicitConsent === false) {
        return err(appError('PRECONDITION_FAILED', { params: { reason: 'PRV9_EXPLICIT_CONSENT_REQUIRED' } }));
      }

      const snapRepo = ctx.tx.repo(evidenceSnapshotRepo);
      const rec = snapRepo.get(input.snapshotId);
      if (!rec) return err(appError('NOT_FOUND'));
      if (rec.data.lifecycle === 'purged') return err(appError('CONFLICT_STATE'));
      if (rec.data.capturedBy !== actorId) return err(appError('FORBIDDEN'));

      // Idempotent replay if already export_prepared with the exact same approved previewDigest.
      if (rec.data.disclosureState === 'export_prepared' && rec.data.consentRecord?.previewDigest === input.previewDigest) {
        const redactionSum = (rec.data.redactions ?? []).reduce((a, r) => a + r.count, 0);
        return ok({
          snapshotId: rec.id,
          disclosure: 'participant_disclosure' as const,
          contentHash: rec.data.contentHash,
          messageKeyEligible: rec.data.targetType === 'message' && redactionSum === 0,
          ...(rec.data.commitmentStatus !== undefined ? { commitmentStatus: rec.data.commitmentStatus } : {}),
          consentId: rec.data.consentRecord.consentId,
        });
      }

      const currentState: EvidenceDisclosureState = rec.data.disclosureState ?? 'metadata_only';
      const nextState = evidenceDisclosureMachine.next(currentState, 'approve');
      if (!nextState.ok) return nextState;

      // V07: latest preview must exist, not be expired, and match previewDigest exactly.
      const prevRepo = ctx.tx.repo(evidencePreviewRepo);
      const previewRec = prevRepo.get(rec.id);
      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      if (!previewRec || Date.parse(previewRec.data.expiresAt) <= nowMs || previewRec.data.previewDigest !== input.previewDigest) {
        return err(appError('PRECONDITION_FAILED', { params: { reason: 'PREVIEW_DIGEST_STALE_OR_EXPIRED' } }));
      }

      const totalRedactions = previewRec.data.redactions.reduce((acc, r) => acc + r.count, 0);
      const messageKeyEligible = rec.data.targetType === 'message' && totalRedactions === 0;

      // V09: verify messageKey K when supplied; strictly refuse if redacted or commitment/decryption fails.
      let commitmentStatus: 'verified' | 'not_checkable' | undefined = rec.data.targetType === 'message' ? 'not_checkable' : undefined;
      let decodedMsgKey: Uint8Array | undefined;
      if (input.messageKey !== undefined) {
        if (!messageKeyEligible) {
          return err(evidenceErrors.make('MODERATION_EVIDENCE_COMMITMENT_MISMATCH'));
        }
        try {
          decodedMsgKey = decodeBase64url(input.messageKey, E2EE_KEY_BYTES);
        } catch {
          return err(evidenceErrors.make('MODERATION_EVIDENCE_COMMITMENT_MISMATCH'));
        }
        const msgEnv = input.messageEnvelope
          ?? vaultPlaintextSources.get(rec.id)?.messageEnvelope
          ?? options.sourceStore?.resolve({ targetType: rec.data.targetType, targetId: rec.data.targetId, targetRevision: rec.data.targetRevision })?.messageEnvelope;
        if (!msgEnv) {
          return err(evidenceErrors.make('MODERATION_EVIDENCE_COMMITMENT_MISMATCH'));
        }
        const verified = verifyMessageKeyCommitment({
          messageKey: decodedMsgKey,
          envelope: msgEnv,
          disclosedPlaintext: previewRec.data.redactedObject,
        });
        if (!verified.ok) return verified;
        commitmentStatus = 'verified';
      }

      const consentId = ctx.ids.next();
      const consentRecord: DisclosureConsentRecord = omitUndefined({
        consentId,
        snapshotId: rec.id,
        reporterKey: actorId,
        previewDigest: previewRec.data.previewDigest,
        rulesVersion: REDACT_RULES_VERSION,
        explicitConsent: true as const,
        immutableScope: omitUndefined({
          targetType: rec.data.targetType,
          targetId: rec.data.targetId,
          targetCid: rec.data.targetCid,
          relayId: input.relayId,
          moderationKeyId: input.moderationKeyId,
          redactions: [...previewRec.data.redactions],
          includesMessageKey: decodedMsgKey !== undefined,
        }),
        consentedAt: nowIso,
        reporterSig: input.reporterSig,
      });

      // Store disclosed object in encrypted evidence blob (with verified messageKey inside encrypted blob only).
      const disclosedBody = decodedMsgKey !== undefined
        ? { ...previewRec.data.redactedObject, __messageKey: encodeBase64url(decodedMsgKey) }
        : previewRec.data.redactedObject;
      const newBlob = storeEncryptedBodyBlob(
        ctx.tx, ctx.tenantId, keyStore, ctx.ids.next(), `evk:${ctx.ids.next()}`, nowIso, disclosedBody,
      );
      if (!newBlob.ok) return newBlob;

      const contentHash = digestValueHex(previewRec.data.redactedObject);
      const updatedSnap: EvidenceSnapshotRecord = omitUndefined({
        ...rec.data,
        disclosure: 'participant_disclosure' as const,
        disclosureState: 'export_prepared' as const,
        redactionRulesVersion: REDACT_RULES_VERSION,
        redactions: [...previewRec.data.redactions],
        commitmentStatus,
        messageKeyIncluded: decodedMsgKey !== undefined ? true : false,
        consentRecord,
        contentHash,
        bodyBlobId: newBlob.value.blobId,
        updatedAt: nowIso,
      });

      // Optional PRV-9 sealing to the relay's moderation Ed25519->X25519 key via sealForDevices / wrapKeyForDevice.
      let sealedDisclosure: SealedDisclosureEnvelope | undefined;
      if (input.relayId && input.moderationKeyId && input.relayModerationEd25519Pub) {
        let relayPubBytes: Uint8Array;
        try {
          relayPubBytes = decodeBase64url(input.relayModerationEd25519Pub, 32);
        } catch {
          return err(appError('VALIDATION_FAILED', { fields: [{ path: 'relayModerationEd25519Pub', code: 'INVALID_KEY' }] }));
        }
        const sealed = sealReporterDisclosure({
          snapshot: { ...updatedSnap, id: rec.id },
          consent: consentRecord,
          disclosedPayload: previewRec.data.redactedObject,
          relayId: input.relayId,
          moderationKeyId: input.moderationKeyId,
          relayModerationEd25519Pub: relayPubBytes,
          ...(decodedMsgKey !== undefined ? { messageKey: decodedMsgKey } : {}),
        });
        if (!sealed.ok) return sealed;
        sealedDisclosure = sealed.value;
      }

      // Release previous metadata-only blob ref if different.
      if (rec.data.bodyBlobId && rec.data.bodyBlobId !== newBlob.value.blobId) {
        const decOld = decrementBlobAndShred(ctx.tx, keyStore, rec.data.bodyBlobId);
        if (!decOld.ok) return decOld;
      }

      const savedSnap = snapRepo.put(rec.id, updatedSnap, { expectedRevision: rec.revision });
      if (!savedSnap.ok) return savedSnap;

      const rmPrev = prevRepo.remove(previewRec.id, { expectedRevision: previewRec.revision });
      if (!rmPrev.ok) return rmPrev;

      const acc = writeAccessRowInTx(ctx.tx, ctx.ids.next(), {
        tenantId: ctx.tenantId,
        snapshotId: rec.id,
        accessorId: actorId,
        accessorRole: 'reporter',
        action: 'export',
        purpose: 'case_review',
        occurredAt: nowIso,
      }, accessLog);
      if (!acc.ok) return acc;

      return ok({
        snapshotId: rec.id,
        disclosure: 'participant_disclosure' as const,
        contentHash,
        messageKeyEligible,
        ...(commitmentStatus !== undefined ? { commitmentStatus } : {}),
        consentId,
        ...(sealedDisclosure !== undefined ? { sealedDisclosure } : {}),
      });
    },
  });

  // 6. moderation.evidence.read
  const read = defineQuery({
    name: 'moderation.evidence.read',
    module: EVIDENCE_MODULE,
    capability: 'moderation.evidence.read_as_reviewer',
    surface: 'both',
    input: z.strictObject({
      snapshotId: z.string().min(1).max(128),
      caseId: z.string().min(1).max(128),
      purpose: z.enum(['case_review', 'appeal_review']).default('case_review'),
    }),
    handler(ctx: QueryContext, input) {
      const actorId = actorIdOf(ctx);
      if (!actorId) return err(appError('FORBIDDEN'));

      if (mode === 'vault') {
        if (options.principalKey && actorId !== options.principalKey) return err(appError('FORBIDDEN'));
      } else {
        const roles = actorRolesOf(ctx);
        const isOp = ctx.actor.kind === 'operator' || roles.includes('operator');
        const isMod = roles.includes('moderator');
        if (!isOp && !isMod) return err(appError('FORBIDDEN'));
        // V05: relay read purpose case_review or appeal_review requires moderator assigned to caseId.
        if (!isOp && options.isModeratorAssignedToCase && !options.isModeratorAssignedToCase(actorId, input.caseId)) {
          return err(appError('FORBIDDEN'));
        }
      }

      const rec = ctx.tx.repo(evidenceSnapshotRepo).get(input.snapshotId);
      if (!rec) return err(appError('NOT_FOUND'));
      if (rec.data.lifecycle === 'purged' || rec.data.bodyBlobId === null) return err(appError('EXPIRED'));

      const dec = decryptEvidenceBlob(ctx.tx, keyStore, rec.data.bodyBlobId);
      if (!dec.ok) return dec;

      const { __messageKey: _mk, ...content } = dec.value.parsed;
      accessLog.append({
        id: ctx.ids.next(),
        tenantId: ctx.tenantId,
        snapshotId: rec.id,
        accessorId: actorId,
        accessorRole: resolveAccessorRole(ctx, mode),
        action: 'read',
        purpose: input.purpose,
        caseId: input.caseId,
        occurredAt: ctx.clock.iso(),
      });
      readsCounter?.inc({ outcome: input.purpose });

      return ok({
        snapshot: {
          id: rec.id,
          targetType: rec.data.targetType,
          targetId: rec.data.targetId,
          targetRevision: rec.data.targetRevision,
          content,
          mediaRefs: rec.data.mediaRefs,
          contentHash: rec.data.contentHash,
          authorSignatureStatus: rec.data.authorSignatureStatus,
          disclosure: rec.data.disclosure,
          ...(rec.data.commitmentStatus !== undefined ? { commitmentStatus: rec.data.commitmentStatus } : {}),
          capturedAt: rec.data.capturedAt,
          integrity: rec.data.integrity,
        },
      });
    },
  });

  // 7. moderation.evidence.read_own
  const readOwn = defineQuery({
    name: 'moderation.evidence.read_own',
    module: EVIDENCE_MODULE,
    capability: 'moderation.evidence.read_as_subject',
    surface: 'both',
    input: z.strictObject({
      snapshotId: z.string().min(1).max(128),
      appealId: z.string().min(1).max(128),
    }),
    handler(ctx: QueryContext, input) {
      const actorId = actorIdOf(ctx);
      if (!actorId) return err(appError('NOT_FOUND'));
      const rec = ctx.tx.repo(evidenceSnapshotRepo).get(input.snapshotId);
      if (!rec || rec.data.authorKey !== actorId) return err(appError('NOT_FOUND'));
      if (options.hasSubjectAppealForSnapshot && !options.hasSubjectAppealForSnapshot(actorId, input.appealId, rec.id)) {
        return err(appError('NOT_FOUND'));
      }
      if (rec.data.lifecycle === 'purged' || rec.data.bodyBlobId === null) return err(appError('EXPIRED'));

      const dec = decryptEvidenceBlob(ctx.tx, keyStore, rec.data.bodyBlobId);
      if (!dec.ok) return dec;

      // Strip any reporter fields from the subject's appeal view.
      const { __messageKey: _mk, reporterKey: _rk, reporterId: _rid, consent: _c, ...content } = dec.value.parsed;
      accessLog.append({
        id: ctx.ids.next(),
        tenantId: ctx.tenantId,
        snapshotId: rec.id,
        accessorId: actorId,
        accessorRole: 'subject',
        action: 'read',
        purpose: 'subject_view',
        caseId: input.appealId,
        occurredAt: ctx.clock.iso(),
      });
      readsCounter?.inc({ outcome: 'subject_view' });

      return ok({
        snapshot: {
          id: rec.id,
          targetType: rec.data.targetType,
          targetId: rec.data.targetId,
          targetRevision: rec.data.targetRevision,
          content,
          mediaRefs: rec.data.mediaRefs,
          contentHash: rec.data.contentHash,
          authorSignatureStatus: rec.data.authorSignatureStatus,
          disclosure: rec.data.disclosure,
          capturedAt: rec.data.capturedAt,
          integrity: rec.data.integrity,
        },
      });
    },
  });

  // 8. moderation.evidence.list_access
  const listAccess = defineQuery({
    name: 'moderation.evidence.list_access',
    module: EVIDENCE_MODULE,
    capability: 'moderation.evidence.read_access_log',
    surface: 'both',
    input: z.strictObject({
      snapshotId: z.string().min(1).max(128),
      cursor: z.string().max(256).optional(),
      limit: z.int().min(1).max(100).default(50),
    }),
    handler(ctx: QueryContext, input) {
      const actorId = actorIdOf(ctx);
      if (!actorId) return err(appError('NOT_FOUND'));
      const snap = ctx.tx.repo(evidenceSnapshotRepo).get(input.snapshotId);
      if (!snap) return err(appError('NOT_FOUND'));

      const roles = actorRolesOf(ctx);
      const isOwnerOrOp = ctx.actor.kind === 'operator'
        || roles.includes('operator')
        || (mode === 'vault' && (options.principalKey === undefined || actorId === options.principalKey) && snap.data.capturedBy === actorId);
      const isAuthor = snap.data.authorKey === actorId;
      if (!isOwnerOrOp && !isAuthor) return err(appError('NOT_FOUND'));

      // Combine persisted access repo entries and in-memory read query access entries, deduped by id.
      const byId = new Map<string, EvidenceAccessRecord & { readonly id: string }>();
      let c: string | undefined;
      do {
        const page = ctx.tx.repo(evidenceAccessRepo).query({
          where: { snapshot: input.snapshotId },
          limit: 500,
          ...(c ? { cursor: c } : {}),
        });
        if (!page.ok) break;
        for (const r of page.value.items) byId.set(r.id, { ...r.data, id: r.id });
        c = page.value.nextCursor;
      } while (c);
      for (const e of accessLog.listForSnapshot(ctx.tenantId, input.snapshotId)) {
        if (!byId.has(e.id)) byId.set(e.id, e);
      }

      const sorted = [...byId.values()].sort((a, b) => a.occurredAt.localeCompare(b.occurredAt) || a.id.localeCompare(b.id));
      const filtered = isOwnerOrOp ? sorted : sorted.filter((row) => row.accessorRole !== 'reporter');

      let start = 0;
      if (input.cursor !== undefined) {
        const idx = filtered.findIndex((row) => row.id > input.cursor!);
        start = idx === -1 ? filtered.length : idx;
      }
      const slice = filtered.slice(start, start + input.limit);
      const nextCursor = start + input.limit < filtered.length ? slice[slice.length - 1]?.id : undefined;

      if (isOwnerOrOp) {
        return ok({ items: slice, ...(nextCursor !== undefined ? { nextCursor } : {}) });
      }
      // Content author redacted view: purpose, accessorRole, occurredAt only (accessorId redacted, reporter rows excluded).
      return ok({
        items: slice.map((row) => ({
          purpose: row.purpose,
          accessorRole: row.accessorRole,
          occurredAt: row.occurredAt,
        })),
        ...(nextCursor !== undefined ? { nextCursor } : {}),
      });
    },
  });

  // Subscribers: legal_hold.placed, legal_hold.released, deletion.completed
  const onLegalHoldChanged = defineSubscriber({
    name: 'moderation.evidence_legal_hold',
    module: EVIDENCE_MODULE,
    events: [legalHoldPlacedView, legalHoldReleasedView],
    handler(ctx: ConsumerContext) {
      if (mode !== 'relay' || !options.isUnderLegalHold) return ok(undefined);
      const repo = ctx.tx.repo(evidenceSnapshotRepo);
      const page = repo.query({ where: { lifecycle: 'active' }, limit: 500 });
      if (!page.ok) return page;
      const nowIso = ctx.clock.iso();
      for (const rec of page.value.items) {
        const held = options.isUnderLegalHold({ authorKey: rec.data.authorKey, targetCid: rec.data.targetCid });
        if (held !== rec.data.legalHold) {
          const put = repo.put(rec.id, { ...rec.data, legalHold: held, updatedAt: nowIso }, { expectedRevision: rec.revision });
          if (!put.ok) return put;
        }
      }
      return ok(undefined);
    },
  });

  const onDeletionCompleted = defineSubscriber({
    name: 'moderation.evidence_deletion',
    module: EVIDENCE_MODULE,
    events: [deletionCompletedView],
    handler(ctx: ConsumerContext, env) {
      const targetDid = env.payload.principalDid ?? env.payload.did;
      if (!targetDid) return ok(undefined);
      const keepEvidence = env.payload.keepEvidence === true;
      const pseudonym = env.payload.pseudonym ?? 'did:key:pseudonymized';
      const repo = ctx.tx.repo(evidenceSnapshotRepo);
      const page = repo.query({ where: { lifecycle: 'active' }, limit: 500 });
      if (!page.ok) return page;
      const nowIso = ctx.clock.iso();
      for (const rec of page.value.items) {
        if (rec.data.capturedBy !== targetDid) continue;
        if (!keepEvidence && mode === 'vault') {
          const res = purgeEvidenceSnapshot(ctx, rec.id, { mode, keyStore, accessLog, ...(options.isUnderLegalHold ? { isUnderLegalHold: options.isUnderLegalHold } : {}) });
          if (!res.ok) return res;
        } else {
          const put = repo.put(rec.id, { ...rec.data, capturedBy: pseudonym, updatedAt: nowIso }, { expectedRevision: rec.revision });
          if (!put.ok) return put;
        }
      }
      return ok(undefined);
    },
  });

  return {
    capture,
    ingestBundle,
    verify,
    prepareDisclosure,
    approveDisclosure,
    read,
    readOwn,
    listAccess,
    onLegalHoldChanged,
    onDeletionCompleted,
    keyStore,
    accessLog,
    all: [
      capture,
      ingestBundle,
      verify,
      prepareDisclosure,
      approveDisclosure,
      read,
      readOwn,
      listAccess,
      onLegalHoldChanged,
      onDeletionCompleted,
    ] as const,
  };
}
