// The CONTRACT entry ('@classrup/protocol-port'): port types + helpers, error codes, and the adapter factory.
// Nothing of the test harness is reachable from here (conformance, differential, mutants, vectors, corpus, oracles live
// behind '@classrup/protocol-port/testing'): a consumer bundle must never pull deliberately broken ports or the
// non-strict reference verifier. src/layout.test.ts walks the import graph from this file to prove it.
export * from './port.ts';
export * from './errors.ts';
export { TEMPORARY_ADAPTER, createLegacyTsPort } from './adapters/legacy-ts.ts';
