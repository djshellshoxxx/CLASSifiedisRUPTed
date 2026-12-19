// Target live binding between the PWA and envelope verification. New PWA callers import `appProtocol` from here
// (remaining direct federation callers — barter.ts, barter-runtime.ts, main.ts, matching-worker-protocol.ts — are pending migration).
//
// LIVE WIRE = `alpha-hex-cid` (TEMP_ADAPTERS T-02): hex CID, federation `verifyEnvelope`. Every stored record and every
// signing path still emits it, and ProtocolPort cannot verify it (the port speaks the base64url-CID protocol envelope,
// IR-002). So this module is a thin pass-through and deliberately has NO static dependency on the port, an adapter or the
// port-wire boundary: the live bundle must not pay for code it does not run (guarded by
// tests/integration/pwa-protocol-bundle.test.ts).
//
// The adapter seam (`createAppProtocolPort`, TEMPORARY `legacy-ts` today, never SDK compliance) and the port wire live in
// ./protocol-port-wire.ts. Cutover = IR-001/IR-002 decided, stored hex-CID records migrated, signing moved (needs a signer
// callback on the port), then this file's `appProtocol` becomes `createAppProtocol({ wire: 'protocol-b64url-cid' })`.
import { verifyEnvelope as legacyAlphaVerifyEnvelope } from '../../../packages/federation/src/index.ts';
import type { AppEnvelopeVerifier, AppVerifyOptions } from './protocol-verify.ts';

export type { AppEnvelopeVerifier, AppVerifiedEnvelope, AppVerifyOptions } from './protocol-verify.ts';

export interface AppProtocol {
  readonly wire: 'alpha-hex-cid';
  /** Resolves to the verified envelope or throws an Error (legacy contract). Never returns an unverified value. */
  readonly verifyEnvelope: AppEnvelopeVerifier;
}

/** T-02: the live hex-CID verifier, options passed through unchanged. */
export const alphaEnvelopeVerifier: AppEnvelopeVerifier = (input: unknown, options?: AppVerifyOptions) => legacyAlphaVerifyEnvelope(input, options);

export const appProtocol: AppProtocol = Object.freeze({ wire: 'alpha-hex-cid', verifyEnvelope: alphaEnvelopeVerifier });
