// TEMPORARY adapter: ProtocolPort over today's TypeScript protocol code (@classrup/federation protocol exports).
// This is NOT the Rust SDK and NOT SDK compliance. It exists so the app can code against ProtocolPort now and
// swap the implementation later. Removal condition: see TEMPORARY_ADAPTER.replacementCondition.
//
// Wraps (never re-implements): federation protocol/signatures/envelope.ts (signProtocolEnvelope,
// verifyProtocolEnvelopeAsync, cidOf, didKeyEncode/Decode, canonicalize) + security sha256Base64url.
// NOT wrapped: federation/src/envelope.ts (alpha envelope, hex cid, WebCrypto non-strict verify) and
// security/signatures/envelope.ts (payloadHash format). Different formats; see README "Divergence".
import {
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

function fromLegacy<T>(r: Result<T, AppError>): PortResult<T> {
  return r.ok ? portOk(r.value) : portErr(mapLegacyCode(r.error.code), describeLegacy(r.error), r.error);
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
 * Legacy signProtocolEnvelope deep-freezes draft.payload (and ext members) IN PLACE: caller data would become
 * immutable as a side effect. If the draft is plain JSON, sign a detached copy; otherwise pass it through and
 * let legacy reject it (best effort, no behaviour change for invalid drafts).
 */
function detach<T>(value: T): T {
  try {
    canonicalize(value);
  } catch {
    return value;
  }
  return JSON.parse(JSON.stringify(value)) as T;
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
          // legacy throws only for non-JSON-domain input here (undefined, NaN, lone surrogate, cycle, depth...).
          return portErr('PORT_NOT_CANONICAL', `not canonicalizable: ${e instanceof Error ? e.message : 'unknown'}`, e);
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
        const signed = signProtocolEnvelope(detach(draft) as unknown as ProtocolEnvelopeDraft, secretKey);
        return fromLegacy(signed) as PortResult<SignedEnvelope>;
      });
    },

    verifyEnvelope(raw: string | Uint8Array, opts?: VerifyOptions): Promise<PortResult<VerifiedEnvelope>> {
      return guard(async () => {
        if (typeof raw !== 'string' && !isBytes(raw)) return portErr('PORT_INVALID_INPUT', 'raw must be a string or Uint8Array');
        const understood = opts?.understoodExt;
        if (understood !== undefined && !Array.isArray(understood)) return portErr('PORT_INVALID_INPUT', 'understoodExt must be an array');
        return fromLegacy(await verifyProtocolEnvelopeAsync(raw, understood === undefined ? {} : { understoodExt: understood }));
      });
    },
  });
}
