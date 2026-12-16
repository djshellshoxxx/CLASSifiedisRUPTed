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
// Trust boundary caveat: verification runs through the exported, MUTABLE `federationCryptoOps` object of the federation
// package. Any module in the same bundle can replace `ed25519VerifyStrictAsync` and neuter verification process-wide.
// This adapter cannot detect that; the fix belongs to the federation/security owners (see README "Trust boundary").
import {
  MAX_PROTOCOL_ENVELOPE_BYTES,
  MAX_PROTOCOL_ENVELOPE_DEPTH,
  canonicalize,
  cidOf,
  didKeyDecode,
  didKeyEncode,
  sha256Base64url,
  signProtocolEnvelope,
  verifyProtocolEnvelopeAsync,
  type ProtocolEnvelopeDraft,
} from '@classrup/federation';
import type { AppError, Result } from '@classrup/kernel';
import { mapLegacyCode } from '../errors.ts';
import {
  portErr,
  portOk,
  type EnvelopeDraft,
  type PortInfo,
  type PortResult,
  type ProtocolPort,
  type SignedEnvelope,
  type VerifiedEnvelope,
  type VerifyOptions,
} from '../port.ts';

export const TEMPORARY_ADAPTER = Object.freeze({
  id: 'legacy-ts',
  owner: 'app-integration',
  status: 'temporary',
  replacementCondition:
    'Rust SDK adapter passes runConformance() and diffPorts() with 0 diffs against tests/fixtures/federation corpus, then legacy adapter is removed',
  notSdkCompliance: true,
} as const);

function describeLegacy(e: AppError): string {
  const fields = e.fields?.map((f) => `${f.path}:${f.code}`).join(',');
  const reason = e.params['reason'];
  return `legacy ${e.code}${fields ? ` [${fields}]` : ''}${typeof reason === 'string' ? ` (${reason})` : ''}`;
}

/**
 * `side` 'wire' (default): the legacy verdict is about data that came from elsewhere. 'caller': the caller built the
 * input, so a legacy ext-rule verdict (VALIDATION_FAILED -> PORT_EXT_REJECTED) is a caller bug: PORT_INVALID_INPUT.
 */
function fromLegacy<T>(r: Result<T, AppError>, side: 'wire' | 'caller' = 'wire'): PortResult<T> {
  if (r.ok) return portOk(r.value);
  const mapped = mapLegacyCode(r.error.code);
  const code = side === 'caller' && mapped === 'PORT_EXT_REJECTED' ? 'PORT_INVALID_INPUT' : mapped;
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
  /^(?:Not a JSON value|Non-finite number is not allowed|Lone surrogate is not allowed|Lone surrogate key is not allowed|JSON depth exceeded|Cyclic JSON|Symbols are not allowed|Sparse or decorated array is not allowed|Invalid array element|Not a plain JSON object|toJSON is not allowed|Accessor or non-enumerable property is not allowed|Canonical JSON exceeds maxBytes)$/;

export function classifyThrow(e: unknown): 'PORT_NOT_CANONICAL' | 'PORT_INTERNAL' {
  const known = e instanceof Error && Object.getPrototypeOf(e) === Error.prototype && JCS_REJECTION_TEXT.test(e.message);
  return known ? 'PORT_NOT_CANONICAL' : 'PORT_INTERNAL';
}

const DRAFT_KEYS = ['v', 'type', 'author', 'createdAt', 'seq', 'prev', 'payload', 'ext'] as const;
const DRAFT_KEY_SET: ReadonlySet<string> = new Set(DRAFT_KEYS);

function isPlainRecord(x: unknown): x is Record<string, unknown> {
  if (x === null || typeof x !== 'object' || Array.isArray(x)) return false;
  const proto = Object.getPrototypeOf(x);
  return proto === Object.prototype || proto === null;
}

/** Validates JSON domain with the legacy limits (throws on violation), then deep-copies through JSON. */
function cloneJsonValue(value: unknown): unknown {
  canonicalize(value, { maxBytes: MAX_PROTOCOL_ENVELOPE_BYTES, maxDepth: MAX_PROTOCOL_ENVELOPE_DEPTH });
  return JSON.parse(JSON.stringify(value)) as unknown;
}

const quoteKey = (k: string): string => JSON.stringify(k.length > 40 ? `${k.slice(0, 40)}...` : k);

/**
 * Shield between the caller's draft and legacy signProtocolEnvelope, which deep-freezes draft.payload / ext members IN
 * PLACE. Picks ONLY the known draft members (never the whole object), deep-clones them, and hands legacy the clone.
 * Contract (pinned in conformance): unknown top-level keys, accessors, non-plain drafts and any non-JSON value are
 * PORT_NOT_CANONICAL; the ORIGINAL is never passed to legacy and never touched (no mutation, no freezing, getters are
 * never invoked). A member that is `undefined` is forwarded as undefined so legacy keeps judging missing fields.
 */
function detach(draft: unknown): PortResult<ProtocolEnvelopeDraft> {
  if (!isPlainRecord(draft)) return portErr('PORT_NOT_CANONICAL', 'draft must be a plain object');
  for (const key of Object.keys(draft)) {
    if (!DRAFT_KEY_SET.has(key)) return portErr('PORT_NOT_CANONICAL', `unknown top-level draft member ${quoteKey(key)}: refusing to drop it silently`);
  }
  const copy: Record<string, unknown> = {};
  for (const key of DRAFT_KEYS) {
    if (!Object.hasOwn(draft, key)) continue;
    const desc = Object.getOwnPropertyDescriptor(draft, key);
    if (desc === undefined || !('value' in desc)) return portErr('PORT_NOT_CANONICAL', `draft.${key} must be a data property, not an accessor`);
    if (desc.value === undefined) {
      copy[key] = undefined;
      continue;
    }
    try {
      copy[key] = cloneJsonValue(desc.value);
    } catch (e) {
      const code = classifyThrow(e);
      return portErr(code, code === 'PORT_NOT_CANONICAL' ? `draft.${key} is not canonical JSON: ${e instanceof Error ? e.message : 'unknown'}` : `legacy adapter threw ${e instanceof Error ? e.name : typeof e}`, e);
    }
  }
  return portOk(copy as unknown as ProtocolEnvelopeDraft);
}

const isBytes = (x: unknown): x is Uint8Array => x instanceof Uint8Array;

export function createLegacyTsPort(): ProtocolPort {
  return Object.freeze<ProtocolPort>({
    async info(): Promise<PortInfo> {
      return { implementation: TEMPORARY_ADAPTER.id, protocolVersion: 1, sdkVersion: null };
    },

    canonicalize(value: unknown): Promise<PortResult<Uint8Array>> {
      return guard(() => {
        try {
          return portOk(canonicalize(value));
        } catch (e) {
          const code = classifyThrow(e);
          if (code === 'PORT_INTERNAL') throw e; // upstream drift or option misuse: surfaces as PORT_INTERNAL via guard
          return portErr(code, `not canonicalizable: ${e instanceof Error ? e.message : 'unknown'}`, e);
        }
      });
    },

    sha256Base64url(bytes: Uint8Array): Promise<PortResult<string>> {
      return guard(() => (isBytes(bytes) ? portOk(sha256Base64url(bytes)) : portErr('PORT_INVALID_INPUT', 'bytes must be a Uint8Array')));
    },

    cidOf(envelope: EnvelopeDraft | Readonly<Record<string, unknown>>): Promise<PortResult<string>> {
      return guard(() => fromLegacy(cidOf(envelope as Readonly<Record<string, unknown>>)));
    },

    didKeyEncode(publicKey: Uint8Array): Promise<PortResult<string>> {
      return guard(() => (isBytes(publicKey) ? fromLegacy(didKeyEncode(publicKey)) : portErr('PORT_INVALID_INPUT', 'publicKey must be a Uint8Array')));
    },

    didKeyDecode(did: string): Promise<PortResult<Uint8Array>> {
      return guard(() => (typeof did === 'string' ? fromLegacy(didKeyDecode(did)) : portErr('PORT_INVALID_INPUT', 'did must be a string')));
    },

    signEnvelope(draft: EnvelopeDraft, secretKey: Uint8Array): Promise<PortResult<SignedEnvelope>> {
      return guard(() => {
        // Port contract: a bad key is caller error. Legacy would say FED_SIGNATURE_INVALID (wrong meaning).
        if (!isBytes(secretKey) || secretKey.length !== 32) return portErr('PORT_INVALID_INPUT', 'secretKey must be a 32-byte Uint8Array');
        const detached = detach(draft);
        if (!detached.ok) return detached;
        return fromLegacy(signProtocolEnvelope(detached.value, secretKey), 'caller') as PortResult<SignedEnvelope>;
      });
    },

    verifyEnvelope(raw: string | Uint8Array, opts?: VerifyOptions): Promise<PortResult<VerifiedEnvelope>> {
      return guard(async () => {
        if (typeof raw !== 'string' && !isBytes(raw)) return portErr('PORT_INVALID_INPUT', 'raw must be a string or Uint8Array');
        const understood = opts?.understoodExt;
        if (understood !== undefined && !Array.isArray(understood)) return portErr('PORT_INVALID_INPUT', 'understoodExt must be an array');
        const r = fromLegacy(await verifyProtocolEnvelopeAsync(raw, understood === undefined ? {} : { understoodExt: understood }));
        if (!r.ok) return r;
        const { cid, author, signerKey } = r.value;
        return portOk({ cid, author, signerKey, signerIsAuthor: signerKey === author });
      });
    },
  });
}
