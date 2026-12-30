// TEMPORARY adapter: ProtocolPort over today's TypeScript protocol code (@classrup/federation protocol exports).
// This is NOT the Rust SDK and NOT SDK compliance. It exists so the app can code against ProtocolPort now and
// swap the implementation later. Removal condition: see TEMPORARY_ADAPTER.replacementCondition.
//
// Wraps (never re-implements): federation protocol/signatures/envelope.ts (signProtocolEnvelope,
// verifyProtocolEnvelopeAsync, cidOf, didKeyEncode/Decode, canonicalize, sha256Base64url), ALL imported through the
// @classrup/federation barrel (which itself re-exports the @classrup/security primitives, e.g. sha256Base64url).
// NOT wrapped: federation/src/envelope.ts (alpha envelope: hex cid, different signed bytes; its verify is strict since
// the P1 fix, so the Ed25519 policy matches but the format does not) and security/signatures/envelope.ts (payloadHash
// format). See README "What the legacy adapter wraps".
//
// Trust boundary: verification and signing run through the exported, MUTABLE `federationCryptoOps` object of the federation
// package. This adapter snapshots the hooks it depends on at createLegacyTsPort() time, runs a known-answer self-check on
// first use (honest RFC 8032 signature accepted, identity-key forgery rejected, signing and hashing known answers) and, on
// every call that depends on them, fails closed with PORT_INTERNAL when a hook was replaced since. It cannot make legacy use
// its own snapshot; the durable fix (freeze the object / test-only entry) belongs to the federation owners (README).
import {
  MAX_PROTOCOL_ENVELOPE_BYTES,
  MAX_PROTOCOL_ENVELOPE_DEPTH,
  canonicalize,
  cidOf,
  decide,
  didKeyDecode,
  didKeyEncode,
  drain,
  expired,
  federationCryptoOps,
  parseStrict,
  parseStrictJson,
  sha256Base64url,
  signProtocolEnvelope,
  signRequest,
  verifyChain,
  verifyChainEnvelope,
  verifyProtocolEnvelopeAsync,
  type BufferedEnvelopeEntry,
  type ChainView,
  type DedupVerifiedEnvelope,
  type ExpiredOptions,
  type ProtocolEnvelopeDraft,
} from '@classrup/federation';
import type { AppError, Result } from '@classrup/kernel';
import { mapLegacyCode, type PortErrorCode } from '../errors.ts';
import {
  portErr,
  portOk,
  type ChainDecideInput,
  type ChainDrainInput,
  type ChainExpiredInput,
  type ChainVerifyInput,
  type EnvelopeDraft,
  type ExtendedProtocolPort,
  type ExtensionResult,
  type PortInfo,
  type PortResult,
  type PortVerifiedEnvelope,
  type RelayBatchInput,
  type SignedEnvelope,
  type SignedRelayBatch,
  type VerifyOptions,
} from '../port.ts';
import {
  SnapshotError,
  extensionErr,
  guardExtension,
  snapshotChainInput,
  snapshotRecord,
  snapshotRelayBatch,
  snapshotValue,
} from './snapshot.ts';

export const TEMPORARY_ADAPTER = Object.freeze({
  id: 'legacy-ts',
  owner: 'app-integration',
  status: 'temporary',
  replacementCondition:
    'Rust SDK adapter passes runConformance() and diffPorts() with 0 diffs against tests/fixtures/federation corpus, then legacy adapter is removed',
  notSdkCompliance: true,
} as const);

const LIMITS = Object.freeze({ maxBytes: MAX_PROTOCOL_ENVELOPE_BYTES, maxDepth: MAX_PROTOCOL_ENVELOPE_DEPTH });
/** The legacy strict parser refuses raw text above 4x the canonical cap (federation parseStrictRaw). Used only to CLASSIFY a failure. */
const RAW_WIRE_LIMIT = MAX_PROTOCOL_ENVELOPE_BYTES * 4;
const SIG_AND_CID_PLACEHOLDER = Object.freeze({ cid: `sha256-${'A'.repeat(43)}`, sig: 'A'.repeat(86) });

function describeLegacy(e: AppError): string {
  const fields = e.fields?.map((f) => `${f.path}:${f.code}`).join(',');
  const reason = e.params['reason'];
  return `legacy ${e.code}${fields ? ` [${fields}]` : ''}${typeof reason === 'string' ? ` (${reason})` : ''}`;
}

/**
 * `side` 'wire' (default): the legacy verdict is about data that came from elsewhere. 'caller': the caller built the
 * input, so a legacy ext-rule verdict (VALIDATION_FAILED -> PORT_EXT_REJECTED) is a caller bug: PORT_INVALID_INPUT.
 * `refine`: only consulted for the OVERLOADED legacy code FEDERATION_ENVELOPE_NOT_CANONICALIZABLE (bad wire, non-JSON
 * value, size/depth and structure all use it upstream); it classifies the failure from context. It runs on the failure
 * path only and can never turn a failure into success.
 */
function fromLegacy<T>(r: Result<T, AppError>, side: 'wire' | 'caller' = 'wire', refine?: () => PortErrorCode): PortResult<T> {
  if (r.ok) return portOk(r.value);
  const mapped = mapLegacyCode(r.error.code);
  let code: PortErrorCode = side === 'caller' && mapped === 'PORT_EXT_REJECTED' ? 'PORT_INVALID_INPUT' : mapped;
  if (refine !== undefined && r.error.code === 'FEDERATION_ENVELOPE_NOT_CANONICALIZABLE') code = refine();
  return portErr(code, describeLegacy(r.error), r.error);
}

/** Last-resort net: a throw is an adapter defect (PORT_INTERNAL), never a protocol verdict, never escapes. */
async function guard<T>(fn: () => PortResult<T> | Promise<PortResult<T>>): Promise<PortResult<T>> {
  try {
    return await fn();
  } catch (e) {
    return portErr('PORT_INTERNAL', `legacy adapter threw ${e instanceof Error ? e.name : typeof e}`, e);
  }
}

/**
 * The ONLY throws of legacy JCS (@classrup/security jcs/validateJsonDomain) that mean "this value is not canonical
 * JSON": plain `Error`s with these exact texts. RangeError/TypeError (option misuse), any other text, and non-Errors
 * are adapter defects or upstream drift: PORT_INTERNAL, never a protocol verdict. Drift guard: the jcs/reject/*
 * conformance cases fail loudly if upstream rewords a rejection (they would turn into PORT_INTERNAL).
 */
const JCS_REJECTION_TEXT =
  /^(?:Not a JSON value|Non-finite number is not allowed|Lone surrogate is not allowed|Lone surrogate key is not allowed|Cyclic JSON|Symbols are not allowed|Sparse or decorated array is not allowed|Invalid array element|Not a plain JSON object|toJSON is not allowed|Accessor or non-enumerable property is not allowed)$/;
/** JCS texts that mean "too deep / too big" (a limit, not a value-domain violation). */
const JCS_LIMIT_TEXT = /^(?:JSON depth exceeded|Canonical JSON exceeds maxBytes)$/;
/** The same, plus the strict wire parser's raw-input cap. */
const WIRE_LIMIT_TEXT = /^(?:JSON depth exceeded|Canonical JSON exceeds maxBytes|Raw JSON input exceeds limit)$/;

export function classifyThrow(e: unknown): 'PORT_CANONICALIZATION_FAILED' | 'PORT_LIMIT_EXCEEDED' | 'PORT_INTERNAL' {
  if (!(e instanceof Error) || Object.getPrototypeOf(e) !== Error.prototype) return 'PORT_INTERNAL';
  if (JCS_LIMIT_TEXT.test(e.message)) return 'PORT_LIMIT_EXCEEDED';
  return JCS_REJECTION_TEXT.test(e.message) ? 'PORT_CANONICALIZATION_FAILED' : 'PORT_INTERNAL';
}

/** A snapshot failure is a verdict about the caller's value (or, for a non-object whole argument, a caller bug). Anything else rethrows into guard. */
function fromSnapshotError(e: unknown, what: string): PortResult<never> {
  if (!(e instanceof SnapshotError)) throw e;
  switch (e.kind) {
    case 'not-record':
      return portErr('PORT_INVALID_INPUT', `${what} must be a plain object`);
    case 'member':
      return portErr('PORT_ENVELOPE_INVALID', `${what}: ${e.message}: refusing to drop it silently`);
    case 'limit':
      return portErr('PORT_LIMIT_EXCEEDED', `${what}: ${e.message}`);
    case 'domain':
      return portErr('PORT_CANONICALIZATION_FAILED', `${what} is not canonical JSON: ${e.message}`);
  }
}

/**
 * Classifies why legacy canonicalization of `value` threw, by repeating it on the (already snapshotted) value with the
 * envelope limits. Failure path only. A repeat that does NOT throw means the legacy failure was a structure check.
 */
function whyNotCanonical(value: unknown): PortErrorCode {
  try {
    canonicalize(value, LIMITS);
  } catch (e) {
    return classifyThrow(e);
  }
  return 'PORT_ENVELOPE_INVALID';
}

/** Why did the strict wire parse fail? Only called after legacy parseStrict refused `raw`; re-derives the reason from the same limits. */
function whyWireRejected(raw: string | Uint8Array): PortErrorCode {
  let text: string;
  if (typeof raw === 'string') {
    text = raw;
  } else {
    if (raw.length > RAW_WIRE_LIMIT) return 'PORT_LIMIT_EXCEEDED';
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
    } catch {
      return 'PORT_NOT_CANONICAL';
    }
  }
  try {
    parseStrictJson(text, { maxBytes: LIMITS.maxBytes, maxDepth: LIMITS.maxDepth, maxRawBytes: RAW_WIRE_LIMIT });
  } catch (e) {
    return e instanceof Error && WIRE_LIMIT_TEXT.test(e.message) ? 'PORT_LIMIT_EXCEEDED' : 'PORT_NOT_CANONICAL';
  }
  return 'PORT_ENVELOPE_INVALID'; // strict JSON, but not an envelope object (array, null, number...)
}

const DRAFT_KEYS = ['v', 'type', 'author', 'createdAt', 'seq', 'prev', 'payload', 'ext'] as const;
const DRAFT_KEY_SET: ReadonlySet<string> = new Set(DRAFT_KEYS);
const REQUIRED_DRAFT_KEYS = ['v', 'type', 'author', 'createdAt', 'seq', 'prev', 'payload'] as const;
/** Reserved top-level member (IR-014 / KD-56 / OD-34 Option B): rejected upstream in federation and kept here as defense in depth. */
const RESERVED_KEYS: ReadonlySet<string> = new Set(['__proto__']);
const CID_AND_SIG: ReadonlySet<string> = new Set(['cid', 'sig']);

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const k of Reflect.ownKeys(value)) deepFreeze((value as Record<PropertyKey, unknown>)[k]);
    Object.freeze(value);
  }
  return value;
}

/**
 * The caller's draft, as ONE snapshot (see snapshot.ts): known members only, never a getter run, never the original
 * handed to legacy (legacy signProtocolEnvelope deep-freezes the draft payload/ext IN PLACE; it freezes the snapshot).
 * Rules (pinned in conformance): a whole draft that is not a plain object is PORT_INVALID_INPUT; an unknown or reserved
 * member (also a symbol key) is PORT_ENVELOPE_INVALID whatever its value; a non-JSON value is
 * PORT_CANONICALIZATION_FAILED; depth is PORT_LIMIT_EXCEEDED; a member that is `undefined` counts as absent, and a
 * missing REQUIRED member (or a non-string author) is PORT_ENVELOPE_INVALID, the same verdict verify gives for the wire.
 */
function snapshotDraft(draft: unknown): PortResult<ProtocolEnvelopeDraft> {
  let snap: Record<string, unknown>;
  try {
    snap = snapshotRecord(draft, LIMITS.maxDepth, { allowedKeys: DRAFT_KEY_SET, forbiddenKeys: RESERVED_KEYS, undefinedIsAbsent: true });
  } catch (e) {
    return fromSnapshotError(e, 'draft');
  }
  for (const key of REQUIRED_DRAFT_KEYS) {
    if (!Object.hasOwn(snap, key)) return portErr('PORT_ENVELOPE_INVALID', `draft.${key} is required`);
  }
  if (typeof snap['author'] !== 'string') return portErr('PORT_ENVELOPE_INVALID', 'draft.author must be a string');
  return portOk(snap as unknown as ProtocolEnvelopeDraft);
}

const isBytes = (x: unknown): x is Uint8Array => x instanceof Uint8Array;

/* ---------------------------------------------------------------- crypto-hook gate */

const HOOK_NAMES = ['sha256', 'sha256Base64url', 'ed25519Sign', 'ed25519VerifyStrictAsync'] as const;
type HookName = (typeof HOOK_NAMES)[number];
type CryptoHooks = { readonly [K in HookName]: (typeof federationCryptoOps)[K] };

function snapshotHooks(): CryptoHooks {
  return Object.freeze({
    sha256: federationCryptoOps.sha256,
    sha256Base64url: federationCryptoOps.sha256Base64url,
    ed25519Sign: federationCryptoOps.ed25519Sign,
    ed25519VerifyStrictAsync: federationCryptoOps.ed25519VerifyStrictAsync,
  });
}

function replacedHook(snapshot: CryptoHooks): HookName | null {
  for (const name of HOOK_NAMES) if (federationCryptoOps[name] !== snapshot[name]) return name;
  return null;
}

const fromHex = (hex: string): Uint8Array => Uint8Array.from({ length: hex.length / 2 }, (_, i) => Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16));
const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

// Known answers: RFC 8032 section 7.1 TEST 1 (empty message), SHA-256("abc"), and the universal identity-key forgery
// (A = identity, R = identity, S = 0 verifies for ANY message under a non-strict verifier). The forgery is rejected by the
// pure-JS strict checks of @classrup/security BEFORE any engine call, so the verdict does not depend on the host WebCrypto.
const KAT = Object.freeze({
  secretKey: '9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60',
  publicKey: 'd75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a',
  signature: 'e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b',
  abcDigest: 'ungWv48Bz-pBQUDeXa4iI7ADYaOWF3qctBD_YfIAFa0',
  abcSha256Hex: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  identityKey: `01${'00'.repeat(31)}`,
  identityRZeroS: `01${'00'.repeat(31)}${'00'.repeat(32)}`,
});

/** Returns null when every known answer holds, else a short description of the first one that does not. Never throws. */
async function runSelfCheck(hooks: CryptoHooks): Promise<string | null> {
  try {
    const abc = new TextEncoder().encode('abc');
    if (hooks.sha256Base64url(abc) !== KAT.abcDigest) return 'sha256Base64url known answer differs';
    if (!sameBytes(hooks.sha256(abc), fromHex(KAT.abcSha256Hex))) return 'sha256 known answer differs';
    const empty = new Uint8Array(0);
    if (!sameBytes(hooks.ed25519Sign(empty, fromHex(KAT.secretKey)), fromHex(KAT.signature))) return 'ed25519Sign known answer (RFC 8032 TEST 1) differs';
    if ((await hooks.ed25519VerifyStrictAsync(fromHex(KAT.signature), empty, fromHex(KAT.publicKey))) !== true) return 'ed25519VerifyStrictAsync rejected an honest RFC 8032 signature';
    if ((await hooks.ed25519VerifyStrictAsync(fromHex(KAT.identityRZeroS), abc, fromHex(KAT.identityKey))) !== false) return 'ed25519VerifyStrictAsync accepted the identity-key forgery';
    return null;
  } catch (e) {
    return `a primitive threw ${e instanceof Error ? e.name : typeof e}`;
  }
}

/* ---------------------------------------------------------------- relay batches and chain rules */

const guardLegacy = <T>(fn: () => ExtensionResult<T> | Promise<ExtensionResult<T>>): Promise<ExtensionResult<T>> => guardExtension('legacy', fn);

/** Optional members the caller sent as `null` count as absent. */
const present = <T extends object>(x: T): T => Object.fromEntries(Object.entries(x).filter(([, v]) => v !== null && v !== undefined)) as T;

const rowIds = (entries: readonly { readonly id: string }[]): string[] => entries.map((e) => e.id);

const accept = <T>(value: unknown): ExtensionResult<T> => ({ ok: true, value: deepFreeze(structuredClone(value)) as T });

function fromLegacyChain(e: AppError): ExtensionResult<never> {
  // Chain state is validated before this point, so VALIDATION_FAILED is about the envelope's chain metadata.
  const code = e.code === 'FEDERATION_BUFFER_FULL' ? 'PORT_BUFFER_FULL' : e.code === 'VALIDATION_FAILED' ? 'PORT_ENVELOPE_INVALID' : 'PORT_INTERNAL';
  return extensionErr(code, describeLegacy(e), e);
}

function legacyDrain(input: ChainDrainInput): ExtensionResult<never> {
  const snap = snapshotChainInput('chainDrain', input);
  if (!snap.ok) return extensionErr(snap.code, snap.message);
  const { head, bufferedEntries } = snap.value as unknown as ChainDrainInput;
  const out = drain(bufferedEntries as readonly BufferedEnvelopeEntry[], head);
  return accept({
    accepted: rowIds(out.accepted),
    skippedDuplicates: rowIds(out.skippedDuplicates),
    forks: out.forks,
    remaining: rowIds(out.remaining),
    head: out.head,
  });
}

function legacyExpired(input: ChainExpiredInput): ExtensionResult<never> {
  const snap = snapshotChainInput('chainExpired', input);
  if (!snap.ok) return extensionErr(snap.code, snap.message);
  const { bufferedEntries, nowMs, ...rest } = snap.value as unknown as ChainExpiredInput;
  const out = expired(bufferedEntries as readonly BufferedEnvelopeEntry[], nowMs, present(rest) as ExpiredOptions);
  if (!out.ok) return extensionErr('PORT_INVALID_INPUT', describeLegacy(out.error), out.error);
  const { released, remaining, fetch, fetchByChain, nextObservedNowMs } = out.value;
  return accept({
    released: released.map((r) => ({ id: r.entry.id, chainGap: r.chainGap })),
    remaining: rowIds(remaining),
    fetch,
    fetchByChain,
    nextObservedNowMs,
  });
}

function legacyVerifyChain(input: ChainVerifyInput): ExtensionResult<never> {
  const snap = snapshotChainInput('chainVerify', input);
  if (!snap.ok) return extensionErr(snap.code, snap.message);
  // The caller vouches for these rows (ChainLinkRow); legacy verifyChain reads only cid, seq and prev.
  const out = verifyChain((snap.value as unknown as ChainVerifyInput).links as unknown as readonly DedupVerifiedEnvelope[]);
  return out.ok ? accept(out.value) : fromLegacyChain(out.error);
}

/** Legacy TypeScript has no pure form of the tombstone, record-time and supersession rules. */
const unsupported = (operation: string) => async (): Promise<ExtensionResult<never>> =>
  extensionErr('PORT_UNSUPPORTED', `legacy-ts has no implementation of ${operation}`);

export function createLegacyTsPort(): ExtendedProtocolPort {
  const hooks = snapshotHooks();
  let selfCheck: Promise<string | null> | undefined;

  /** Awaits the once-per-port self-check. Returns the failure as a value; the caller then runs `hookReplaced()` with no await in between. */
  const selfCheckFailure = async (): Promise<PortResult<never> | null> => {
    const failed = await (selfCheck ??= runSelfCheck(hooks));
    return failed === null ? null : portErr('PORT_INTERNAL', `crypto self-check failed (${failed}): refusing to hash, sign or verify with a broken or tampered primitive`);
  };
  const hookReplaced = (): PortResult<never> | null => {
    const name = replacedHook(hooks);
    return name === null ? null : portErr('PORT_INTERNAL', `federationCryptoOps.${name} was replaced after this port was created: refusing to hash, sign or verify (fail closed)`);
  };

  const runCanonicalize = (value: unknown): Promise<PortResult<Uint8Array>> =>
    guard(() => {
      let snap: unknown;
      try {
        snap = snapshotValue(value, LIMITS.maxDepth);
      } catch (e) {
        return fromSnapshotError(e, 'value');
      }
      try {
        return portOk(canonicalize(snap, { maxDepth: LIMITS.maxDepth }));
      } catch (e) {
        const code = classifyThrow(e);
        if (code === 'PORT_INTERNAL') throw e; // upstream drift or option misuse: surfaces as PORT_INTERNAL via guard
        return portErr(code, `not canonicalizable: ${e instanceof Error ? e.message : 'unknown'}`, e);
      }
    });

  const runHash = (bytes: Uint8Array): Promise<PortResult<string>> =>
    guard(() => (isBytes(bytes) ? portOk(sha256Base64url(bytes)) : portErr('PORT_INVALID_INPUT', 'bytes must be a Uint8Array')));

  const runEncodeDid = (publicKey: Uint8Array): Promise<PortResult<string>> =>
    guard(() => (isBytes(publicKey) ? fromLegacy(didKeyEncode(publicKey)) : portErr('PORT_INVALID_INPUT', 'publicKey must be a Uint8Array')));

  const runDecodeDid = (did: string): Promise<PortResult<Uint8Array>> =>
    guard(() => (typeof did === 'string' ? fromLegacy(didKeyDecode(did)) : portErr('PORT_INVALID_INPUT', 'did must be a string')));

  const port: ExtendedProtocolPort = Object.freeze<ExtendedProtocolPort>({
    buildRelayBatch(input: RelayBatchInput, secretKey: Uint8Array): Promise<ExtensionResult<SignedRelayBatch>> {
      return guardLegacy<SignedRelayBatch>(async () => {
        if (!isBytes(secretKey) || secretKey.length !== 32) return extensionErr('PORT_INVALID_INPUT', 'secretKey must be a 32-byte Uint8Array');
        const snap = snapshotRelayBatch(input);
        if (!snap.ok) return extensionErr(snap.code, snap.message);
        const { targetUri, keyid, batchId, nowMs, expiresInSec, envelopes } = snap.value as unknown as RelayBatchInput;
        const crypto = await selfCheckFailure();
        if (crypto) return crypto;
        const tampered = hookReplaced();
        if (tampered) return tampered;
        const decoder = new TextDecoder();
        const items: string[] = [];
        for (const envelope of envelopes) {
          let wire: string;
          try {
            wire = decoder.decode(canonicalize(envelope, LIMITS));
          } catch (e) {
            const code = classifyThrow(e);
            if (code === 'PORT_INTERNAL') throw e;
            return extensionErr(code, `envelope is not canonicalizable: ${e instanceof Error ? e.message : 'unknown'}`, e);
          }
          const parsed = fromLegacy(parseStrict(wire));
          if (!parsed.ok) return parsed;
          items.push(wire);
        }
        // "batchId" sorts before "envelopes", so this text is already canonical (the same bytes the SDK builds).
        const body = new TextEncoder().encode(`{"batchId":${decoder.decode(canonicalize(batchId))},"envelopes":[${items.join(',')}]}`);
        const signed = signRequest({ method: 'POST', targetUri, body }, secretKey, keyid, batchId, nowMs, {
          profile: 'relay',
          ...(expiresInSec === undefined ? {} : { expiresInSec }),
        });
        if (!signed.ok) return extensionErr('PORT_INVALID_INPUT', describeLegacy(signed.error), signed.error);
        return { ok: true, value: Object.freeze({ method: 'POST', targetUri, headers: Object.freeze({ ...signed.value }), body }) };
      });
    },

    chainDecide(raw: string, input: ChainDecideInput) {
      return guardLegacy<never>(async () => {
        const snap = snapshotChainInput('chainDecide', input);
        if (!snap.ok) return extensionErr(snap.code, snap.message);
        if (typeof raw !== 'string') return extensionErr('PORT_INVALID_INPUT', 'raw must be a string');
        const verified = await port.verifyEnvelope(raw);
        if (!verified.ok) return verified;
        // Only verifyChainEnvelope can brand an envelope for decide(); it repeats the signature check.
        const link = verifyChainEnvelope(JSON.stringify(verified.value.envelope));
        if (!link.ok) return fromLegacyChain(link.error);
        const { view, source, nowMs } = snap.value as unknown as ChainDecideInput;
        const { head, neighbours, bufferedEntries, ...rest } = view;
        const chain = {
          ...present(rest),
          head: head ?? null,
          // A neighbour is stored, so its cid is known even if `knownCids` omits it.
          knownCids: [...(view.knownCids ?? []), ...(neighbours ?? []).map((n) => n.cid)],
          ...(neighbours ? { neighbours: new Map(neighbours.map((n) => [n.seq, n])) } : {}),
          ...(bufferedEntries ? { bufferedEntries } : {}),
        } as ChainView;
        const decided = decide(link.value, chain, { source, nowMs });
        return decided.ok ? accept(decided.value) : fromLegacyChain(decided.error);
      });
    },

    chainDrain: (input: ChainDrainInput) => guardLegacy(() => legacyDrain(input)),
    chainExpired: (input: ChainExpiredInput) => guardLegacy(() => legacyExpired(input)),
    chainVerify: (input: ChainVerifyInput) => guardLegacy(() => legacyVerifyChain(input)),
    tombstoneEffect: unsupported('tombstoneEffect'),
    checkRecordTime: unsupported('checkRecordTime'),
    recordSupersedes: unsupported('recordSupersedes'),

    async info(): Promise<PortInfo> {
      return { implementation: TEMPORARY_ADAPTER.id, protocolVersion: 1, sdkVersion: null };
    },

    canonicalize: runCanonicalize,
    sha256Base64url: runHash,

    cidOf(envelope: EnvelopeDraft | Readonly<Record<string, unknown>>): Promise<PortResult<string>> {
      return guard(async () => {
        let snap: Record<string, unknown>;
        try {
          snap = snapshotRecord(envelope, LIMITS.maxDepth, { forbiddenKeys: RESERVED_KEYS, skipKeys: CID_AND_SIG });
        } catch (e) {
          return fromSnapshotError(e, 'envelope');
        }
        const crypto = await selfCheckFailure();
        if (crypto) return crypto;
        const tampered = hookReplaced();
        if (tampered) return tampered;
        return fromLegacy(cidOf(snap), 'wire', () => whyNotCanonical(snap));
      });
    },

    didKeyEncode: runEncodeDid,
    didKeyDecode: runDecodeDid,

    signEnvelope(draft: EnvelopeDraft, secretKey: Uint8Array): Promise<PortResult<SignedEnvelope>> {
      return guard(async () => {
        // Port contract: a bad key is caller error. Legacy would say FED_SIGNATURE_INVALID (wrong meaning).
        if (!isBytes(secretKey) || secretKey.length !== 32) return portErr('PORT_INVALID_INPUT', 'secretKey must be a 32-byte Uint8Array');
        const snap = snapshotDraft(draft);
        if (!snap.ok) return snap;
        const crypto = await selfCheckFailure();
        if (crypto) return crypto;
        const tampered = hookReplaced();
        if (tampered) return tampered;
        const signed = fromLegacy(signProtocolEnvelope(snap.value, secretKey), 'caller', () => whyNotCanonical({ ...snap.value, ...SIG_AND_CID_PLACEHOLDER }));
        return signed.ok ? portOk(deepFreeze(signed.value as SignedEnvelope)) : signed;
      });
    },

    verifyEnvelope(raw: string | Uint8Array, opts?: VerifyOptions): Promise<PortResult<PortVerifiedEnvelope>> {
      return guard(async () => {
        if (typeof raw !== 'string' && !isBytes(raw)) return portErr('PORT_INVALID_INPUT', 'raw must be a string or Uint8Array');
        const asked: unknown = opts?.understoodExt; // read once
        let understood: string[] | undefined;
        if (asked !== undefined) {
          if (!Array.isArray(asked)) return portErr('PORT_INVALID_INPUT', 'understoodExt must be an array');
          let copy: unknown;
          try {
            copy = snapshotValue(asked, 1);
          } catch {
            return portErr('PORT_INVALID_INPUT', 'understoodExt must be a plain array of strings');
          }
          if (!(copy as unknown[]).every((x) => typeof x === 'string')) return portErr('PORT_INVALID_INPUT', 'understoodExt must be an array of strings');
          understood = copy as string[];
        }
        const crypto = await selfCheckFailure();
        if (crypto) return crypto;
        const tampered = hookReplaced();
        if (tampered) return tampered;
        // ONE strict parse (legacy parseStrict registers the object as strict-parsed); the same object is verified.
        const parsed = parseStrict(raw, understood === undefined ? {} : { understoodExt: understood });
        if (!parsed.ok) return fromLegacy(parsed, 'wire', () => whyWireRejected(raw));
        if (Object.hasOwn(parsed.value, '__proto__')) {
          return portErr('PORT_ENVELOPE_INVALID', 'reserved top-level member "__proto__": federation would drop it from the cid and the signed bytes, so it is refused');
        }
        const r = fromLegacy(await verifyProtocolEnvelopeAsync(parsed.value, understood === undefined ? {} : { understoodExt: understood }));
        if (!r.ok) return r;
        const { cid, author, signerKey } = r.value;
        const envelope = snapshotValue(parsed.value, LIMITS.maxDepth) as SignedEnvelope; // fresh copy: never hands out the federation-branded object
        return portOk(deepFreeze<PortVerifiedEnvelope>({ cid, author, signerKey, signerIsAuthor: signerKey === author, envelope }));
      });
    },
  });
  return port;
}
