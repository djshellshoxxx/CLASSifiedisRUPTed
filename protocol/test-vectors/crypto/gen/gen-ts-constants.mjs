#!/usr/bin/env node
// Dumps protocol constants and error-code catalog from the canonical TypeScript implementation
// (read-only import of repo sources; Node >= 22.18 strips types natively). Output is the oracle
// for classrupted-types tests. Deterministic: no clock, no randomness.
//   node protocol/test-vectors/crypto/gen/gen-ts-constants.mjs > protocol/test-vectors/crypto/ts-constants.json
const repo = new URL('../../../../', import.meta.url);
const load = (rel) => import(new URL(rel, repo).href);

const kernel = await load('packages/kernel/src/index.ts');
const fed = await load('packages/federation/src/index.ts');
const sec = await load('packages/security/src/index.ts');

const sortObj = (o) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

const out = {
  suite: 'ts-constants',
  version: 1,
  source: {
    generator: 'protocol/test-vectors/crypto/gen/gen-ts-constants.mjs',
    files: [
      'packages/kernel/src/errors/codes.ts',
      'packages/federation/src/protocol/signatures/envelope.ts',
      'packages/federation/src/protocol/signatures/http-sig.ts',
      'packages/security/src/cryptography/signatures/envelope.ts',
    ],
  },
  limits: {
    MAX_PROTOCOL_ENVELOPE_BYTES: fed.MAX_PROTOCOL_ENVELOPE_BYTES,
    MAX_PROTOCOL_ENVELOPE_DEPTH: fed.MAX_PROTOCOL_ENVELOPE_DEPTH,
    MAX_EXT_BYTES: fed.MAX_EXT_BYTES,
    MAX_CRIT_ITEMS: fed.MAX_CRIT_ITEMS,
    REQUEST_WINDOW_SEC: fed.REQUEST_WINDOW_SEC,
    NONCE_TTL_SEC: fed.NONCE_TTL_SEC,
    MAX_PAYLOAD_BYTES: sec.MAX_PAYLOAD_BYTES,
  },
  strings: {
    RELAY_REQUEST_TAG: fed.RELAY_REQUEST_TAG,
    ENVELOPE_FORMAT: sec.ENVELOPE_FORMAT,
  },
  errors: {
    common: sortObj(kernel.COMMON_ERRORS),
    platform: sortObj(kernel.PLATFORM_ERRORS),
    federation_signature: sortObj(fed.federationSignatureErrors.codes),
    security_signature: sortObj(sec.securitySignatureErrors.codes),
  },
};
process.stdout.write(JSON.stringify(out, null, 2) + '\n');
