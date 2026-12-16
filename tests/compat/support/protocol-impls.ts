// Shared helpers for the tests/compat conformance + differential suites (W2-CONF). Not a test file (no .test.ts suffix).
// Imports use relative paths: `@classrup/*` specifiers do not resolve from the repo root (see protocol-divergence.test.ts header).
// Evidence only; synthetic data. No source under packages/ or apps/ is changed by these suites.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { canonicalJson } from '../../../packages/kernel/src/index.ts';
import { canonicalizeBytes } from '../../../packages/security/src/index.ts';
import { strictCanonicalJson } from '../../../packages/federation/src/index.ts';
import { createLegacyTsPort } from '../../../packages/protocol-port/src/index.ts';

/** One fixed seed for every fast-check run in tests/compat: failures are reproducible bit for bit. */
export const FUZZ_SEED = 20261216;
export const fuzz = (numRuns: number): { readonly seed: number; readonly numRuns: number } => ({ seed: FUZZ_SEED, numRuns });

export const port = createLegacyTsPort();
const decoder = new TextDecoder('utf-8', { fatal: true });
const encoder = new TextEncoder();
export const utf8 = (text: string): Uint8Array => encoder.encode(text);

export function loadFixture<T>(name: string): T {
  const path = fileURLToPath(new URL(`../../fixtures/federation/${name}`, import.meta.url));
  return JSON.parse(readFileSync(path, 'utf8')) as T;
}

export const hexToBytes = (hex: string): Uint8Array => Uint8Array.from(hex.match(/../g) ?? [], (h) => Number.parseInt(h, 16));
export const bytesToHex = (bytes: Uint8Array): string => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

/** `throw:<Ctor>:<message>` or `value:<string>`: one comparable string per call outcome, so tables stay readable. */
export function outcome(fn: () => string): string {
  try {
    return `value:${fn()}`;
  } catch (e) {
    return `throw:${describeThrown(e)}`;
  }
}

export function describeThrown(e: unknown): string {
  if (e instanceof Error) return `${e.constructor.name}:${e.message}`;
  return `non-error:${typeof e}`;
}

export async function asyncOutcome(fn: () => Promise<string>): Promise<string> {
  try {
    return `value:${await fn()}`;
  } catch (e) {
    return `throw:${describeThrown(e)}`;
  }
}

/** The four canonicalizers under comparison. Each returns the canonical text or throws. */
export const canonicalizers = {
  kernel: (v: unknown): string => canonicalJson(v),
  security: (v: unknown): string => decoder.decode(canonicalizeBytes(v)),
  federation: (v: unknown): string => strictCanonicalJson(v),
} as const;

/** protocol-port oracle: `value:<text>` or `reject:<PORT code>`. */
export async function portCanonical(v: unknown): Promise<string> {
  const r = await port.canonicalize(v);
  return r.ok ? `value:${decoder.decode(r.value)}` : `reject:${r.error.code}`;
}

export function canonicalOutcomes(v: unknown): { kernel: string; security: string; federation: string } {
  return {
    kernel: outcome(() => canonicalizers.kernel(v)),
    security: outcome(() => canonicalizers.security(v)),
    federation: outcome(() => canonicalizers.federation(v)),
  };
}

/** n nested single-element arrays around `leaf` (n levels of containers). */
export function nestArrays(levels: number, leaf: unknown = 1): unknown {
  let v: unknown = leaf;
  for (let i = 0; i < levels; i++) v = [v];
  return v;
}

export function nestObjects(levels: number, leaf: unknown = 1): unknown {
  let v: unknown = leaf;
  for (let i = 0; i < levels; i++) v = { a: v };
  return v;
}

export const LONE_HIGH = String.fromCharCode(0xd800);
export const LONE_LOW = String.fromCharCode(0xdc00);
/** Every printable code unit of the unpadded base64url alphabet, in value order. */
export const B64URL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
