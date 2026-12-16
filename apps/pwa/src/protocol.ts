// THE composition point between the PWA and the ClassRupted protocol implementation. App modules ask this file for
// protocol operations; they never import an adapter, the federation envelope code, or the port package directly.
//
// Adapter: `createAppProtocolPort()` picks the implementation behind ProtocolPort. Today that is the TEMPORARY `legacy-ts`
// adapter (TEMP_ADAPTERS T-01, `notSdkCompliance = true`, `info().sdkVersion === null`). It is TypeScript, NOT the Rust SDK,
// and must never be described as SDK-backed. A wasm/Rust adapter replaces it by changing the one default below (or by
// passing `adapter` here in tests); no caller changes.
//
// Wire: which envelope format `verifyEnvelope` speaks. The live PWA wire is still `alpha-hex-cid` (hex CID, federation
// `verifyEnvelope`, TEMP_ADAPTERS T-02) because every stored record and every signing path emits it, and the port cannot
// verify it: the port speaks CTR-FED-001 (`protocol-b64url-cid`). Flipping the default below is gated on IR-001/IR-002
// (CID encoding decision plus a migration of stored hex-CID records) and on moving the signing callers (see the W4-PORT
// handoff). Until then the port wire is fully implemented and tested here but not used by live data.
import { verifyEnvelope as legacyAlphaVerifyEnvelope } from '../../../packages/federation/src/index.ts';
import { createLegacyTsPort, type ProtocolPort } from '../../../packages/protocol-port/src/index.ts';
import { createPortEnvelopeVerifier, type AppEnvelopeVerifier, type AppVerifyOptions } from './protocol-verify.ts';

export type { AppEnvelopeVerifier, AppVerifiedEnvelope, AppVerifyOptions } from './protocol-verify.ts';
export { EnvelopeVerifyError } from './protocol-verify.ts';

export type AppEnvelopeWire = 'alpha-hex-cid' | 'protocol-b64url-cid';

export interface AppProtocolOptions {
  /** Test seam and future SDK entry point. Omit to get today's TEMPORARY legacy-ts adapter. */
  readonly adapter?: ProtocolPort;
  /** Default `alpha-hex-cid` (the live wire). */
  readonly wire?: AppEnvelopeWire;
}

export interface AppProtocol {
  readonly port: ProtocolPort;
  readonly wire: AppEnvelopeWire;
  /** Resolves to the verified envelope or throws an Error (legacy contract). Never returns an unverified value. */
  readonly verifyEnvelope: AppEnvelopeVerifier;
}

const PORT_METHODS = ['info', 'canonicalize', 'sha256Base64url', 'cidOf', 'didKeyEncode', 'didKeyDecode', 'signEnvelope', 'verifyEnvelope'] as const;

/** Choose the ProtocolPort adapter. Refuses a partial adapter now rather than at its first verify. */
export function createAppProtocolPort(options: { readonly adapter?: ProtocolPort } = {}): ProtocolPort {
  const adapter = options.adapter === undefined ? createLegacyTsPort() : options.adapter;
  if (adapter === null || typeof adapter !== 'object') throw new TypeError('Protocol adapter must be an object implementing ProtocolPort');
  for (const method of PORT_METHODS) {
    if (typeof adapter[method] !== 'function') throw new TypeError(`Protocol adapter does not implement ${method}()`);
  }
  return adapter;
}

/** T-02: the live hex-CID verifier, unchanged. The port is not consulted. */
const alphaVerifier: AppEnvelopeVerifier = (input: unknown, options?: AppVerifyOptions) => legacyAlphaVerifyEnvelope(input, options);

export function createAppProtocol(options: AppProtocolOptions = {}): AppProtocol {
  const port = createAppProtocolPort(options.adapter === undefined ? {} : { adapter: options.adapter });
  const wire = options.wire ?? 'alpha-hex-cid';
  if (wire !== 'alpha-hex-cid' && wire !== 'protocol-b64url-cid') throw new TypeError('Unknown envelope wire');
  const verifyEnvelope = wire === 'protocol-b64url-cid' ? createPortEnvelopeVerifier(port) : alphaVerifier;
  return Object.freeze({ port, wire, verifyEnvelope });
}

/** The app's protocol binding. Callers import this, not an adapter. */
export const appProtocol: AppProtocol = createAppProtocol();
