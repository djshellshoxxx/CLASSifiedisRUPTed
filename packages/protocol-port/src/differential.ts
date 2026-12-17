// diffPorts(a, b, corpus): run IDENTICAL inputs through two ports and report every observable difference.
// Compared: ok vs err, error CODE (never message), result value (bytes/strings exactly). NOT compared: info(),
// error.message, error.cause. A throw is always a mismatch (ports must return failures as values).
// Use: diffPorts(legacy, rustSdkAdapter, corpus) must be [] before the legacy adapter may be removed.
import { hexToBytes, utf8 } from './bytes.ts';
import type { ConformanceCorpus } from './corpus.ts';
import { stableStringify } from './oracles/stable-stringify.ts';
import type { PortResult, ProtocolPort } from './port.ts';
import {
  INVALID_ARG_CASES,
  SHA256_VECTORS,
  buildCanonVectors,
  buildCidVectors,
  buildDidDecodeVectors,
  buildDidEncodeVectors,
  buildRfc8032SignVectors,
  buildSignVectors,
  buildVerifyVectors,
  invalidArgCaseName,
} from './vectors.ts';

export interface DiffMismatch {
  readonly op: string;
  readonly input: string;
  readonly reason: string;
  readonly a: string;
  readonly b: string;
}

export interface DiffReport {
  readonly compared: number;
  readonly operations: readonly string[];
  readonly mismatches: readonly DiffMismatch[];
}

type Outcome = { readonly kind: 'ok'; readonly repr: string } | { readonly kind: 'err'; readonly code: string } | { readonly kind: 'threw'; readonly msg: string };

async function observe(fn: () => Promise<PortResult<unknown>>): Promise<Outcome> {
  try {
    const r = await fn();
    return r.ok ? { kind: 'ok', repr: stableStringify(r.value) } : { kind: 'err', code: r.error.code };
  } catch (e) {
    return { kind: 'threw', msg: e instanceof Error ? `${e.name}: ${e.message}` : String(e) };
  }
}

const brief = (o: Outcome): string => {
  const s = o.kind === 'ok' ? `ok ${o.repr}` : o.kind === 'err' ? `err ${o.code}` : `threw ${o.msg}`;
  return s.length > 140 ? `${s.slice(0, 137)}...` : s;
};

function compare(a: Outcome, b: Outcome): string | null {
  if (a.kind === 'threw' || b.kind === 'threw') return `threw (a=${a.kind}, b=${b.kind})`;
  if (a.kind !== b.kind) return `ok/err differ (a=${a.kind}, b=${b.kind})`;
  if (a.kind === 'err' && b.kind === 'err') return a.code === b.code ? null : `error code differs (a=${a.code}, b=${b.code})`;
  if (a.kind === 'ok' && b.kind === 'ok') return a.repr === b.repr ? null : 'value differs';
  return null;
}

/**
 * Narrow a diff to a slice of the comparison set. Both filters AND together; omitted = no restriction.
 * For mutation / harness tests that need only the operation or vector family a defect touches; a release gate calls
 * diffPorts(a, b, corpus) with no options, which compares everything.
 */
export interface DiffOptions {
  /** Compare only these operations (`canonicalize`, `verifyEnvelope`, ...). */
  readonly ops?: readonly string[];
  /** Compare only inputs whose name starts with one of these prefixes (vector names, `<area>/invalid-input/`, `sha256/`, `cross/`). */
  readonly only?: readonly string[];
}

export async function diffPortsReport(a: ProtocolPort, b: ProtocolPort, corpus: ConformanceCorpus, options: DiffOptions = {}): Promise<DiffReport> {
  const mismatches: DiffMismatch[] = [];
  const ops = new Set<string>();
  let compared = 0;
  const selected = (op: string, input: string): boolean =>
    (options.ops === undefined || options.ops.includes(op)) && (options.only === undefined || options.only.some((prefix) => input.startsWith(prefix)));

  const both = async (op: string, input: string, call: (p: ProtocolPort) => Promise<PortResult<unknown>>): Promise<void> => {
    if (!selected(op, input)) return;
    ops.add(op);
    compared++;
    const [oa, ob] = [await observe(() => call(a)), await observe(() => call(b))];
    const reason = compare(oa, ob);
    if (reason !== null) mismatches.push({ op, input, reason, a: brief(oa), b: brief(ob) });
  };
  const derivationFailed = (op: string, input: string, e: unknown): void => {
    ops.add(op);
    compared++;
    mismatches.push({ op, input, reason: 'vector derivation threw on a', a: e instanceof Error ? e.message : String(e), b: '-' });
  };

  for (const v of buildCanonVectors(corpus)) await both('canonicalize', v.name, (p) => p.canonicalize(v.value()));

  for (const v of SHA256_VECTORS) await both('sha256Base64url', `sha256/${v.name}`, (p) => p.sha256Base64url(v.bytes));
  for (const v of corpus.rfc8785.vectors) await both('sha256Base64url', `sha256/jcs/${v.name}`, (p) => p.sha256Base64url(utf8(v.expectedCanonical)));
  for (const v of corpus.rfc8032.vectors) await both('sha256Base64url', `sha256/rfc8032/${v.name}`, (p) => p.sha256Base64url(hexToBytes(v.messageHex)));

  for (const v of buildDidEncodeVectors(corpus)) await both('didKeyEncode', v.name, (p) => p.didKeyEncode(v.bytes()));
  for (const v of buildDidDecodeVectors(corpus)) await both('didKeyDecode', v.name, (p) => p.didKeyDecode(v.did));
  for (const v of buildCidVectors(corpus)) await both('cidOf', v.name, (p) => p.cidOf(v.input() as Readonly<Record<string, unknown>>));

  for (const c of INVALID_ARG_CASES) {
    await both(c.op, invalidArgCaseName(c), (p) => (p[c.op] as (x: unknown) => Promise<PortResult<unknown>>)(c.arg));
  }

  const signs = [...buildSignVectors(corpus)];
  try {
    signs.push(...(await buildRfc8032SignVectors(corpus, a)));
  } catch (e) {
    derivationFailed('signEnvelope', 'rfc8032/*', e);
  }
  for (const v of signs) await both('signEnvelope', v.name, (p) => p.signEnvelope(v.draft(), v.secretKey()));

  for (const v of buildVerifyVectors(corpus, a)) {
    if (!selected('verifyEnvelope', v.name)) continue; // deriving a wire can be expensive (ground nonces, signing)
    let wire: string | Uint8Array;
    try {
      wire = await v.wire();
    } catch (e) {
      derivationFailed('verifyEnvelope', v.name, e);
      continue;
    }
    await both('verifyEnvelope', v.name, (p) => p.verifyEnvelope(wire, v.opts));
  }
  for (const s of signs.filter((x) => x.expect === 'ok' && selected('verifyEnvelope', `cross/${x.name}`))) {
    // Cross-feed: whatever `a` signs, both ports must verify identically.
    try {
      const signed = await a.signEnvelope(s.draft(), s.secretKey());
      if (!signed.ok) continue;
      const wire = JSON.stringify(signed.value);
      await both('verifyEnvelope', `cross/${s.name}`, (p) => p.verifyEnvelope(wire));
    } catch {
      // `a` threw while signing: already reported by the signEnvelope comparison above.
    }
  }

  return { compared, operations: [...ops].sort(), mismatches };
}

export async function diffPorts(a: ProtocolPort, b: ProtocolPort, corpus: ConformanceCorpus, options: DiffOptions = {}): Promise<readonly DiffMismatch[]> {
  return (await diffPortsReport(a, b, corpus, options)).mismatches;
}
