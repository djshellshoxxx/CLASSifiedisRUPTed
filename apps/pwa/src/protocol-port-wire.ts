// The adapter seam and the PORT wire. Not imported by live code: ./protocol.ts (what callers import) does not depend on
// this file, so the live bundle carries no adapter (tests/integration/pwa-protocol-bundle.test.ts). Tests import it
// today; the cutover imports it from ./protocol.ts.
//
// Adapter: `createAppProtocolPort()` picks the implementation behind ProtocolPort. Today that is the TEMPORARY `legacy-ts`
// adapter (TEMP_ADAPTERS T-01, `notSdkCompliance = true`, `info().sdkVersion === null`). It is TypeScript, NOT the Rust SDK,
// and must never be described as SDK-backed. A wasm/Rust adapter replaces it by changing the default below (or by passing
// `adapter` in tests); no caller changes.
//
// Wire: which envelope format `verifyEnvelope` speaks. `alpha-hex-cid` is the live default and never consults the port.
// `protocol-b64url-cid` routes verification through the port via ./protocol-verify.ts; it is implemented and tested but not
// used by live data (see ./protocol.ts).
import { createLegacyTsPort, type ProtocolPort } from '../../../packages/protocol-port/src/index.ts';
import { alphaEnvelopeVerifier } from './protocol.ts';
import { createPortEnvelopeVerifier, type AppEnvelopeVerifier } from './protocol-verify.ts';

export { EnvelopeVerifyError } from './protocol-verify.ts';

export type AppEnvelopeWire = 'alpha-hex-cid' | 'protocol-b64url-cid';

export interface AppProtocolOptions {
  /** Test seam and future SDK entry point. Omit to get today's TEMPORARY legacy-ts adapter. */
  readonly adapter?: ProtocolPort;
  /** Default `alpha-hex-cid` (the live wire). */
  readonly wire?: AppEnvelopeWire;
}

export interface AppProtocolWithPort {
  readonly port: ProtocolPort;
  readonly wire: AppEnvelopeWire;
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

export function createAppProtocol(options: AppProtocolOptions = {}): AppProtocolWithPort {
  const port = createAppProtocolPort(options.adapter === undefined ? {} : { adapter: options.adapter });
  const wire = options.wire ?? 'alpha-hex-cid';
  if (wire !== 'alpha-hex-cid' && wire !== 'protocol-b64url-cid') throw new TypeError('Unknown envelope wire');
  const verifyEnvelope = wire === 'protocol-b64url-cid' ? createPortEnvelopeVerifier(port) : alphaEnvelopeVerifier;
  return Object.freeze({ port, wire, verifyEnvelope });
}
