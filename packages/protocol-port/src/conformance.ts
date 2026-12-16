// runConformance(port, corpus): framework-agnostic protocol conformance for ANY ProtocolPort (legacy TS, Rust SDK).
// Returns data, never throws, never touches fs (corpus is supplied by the caller). Case names are stable ids:
// '<area>/<...>' with areas info|corpus|jcs|sha256|did|cid|rfc8032|sign|verify|tamper|golden.
import { b64urlDecode, bytesEqual, bytesToHex, cloneJson, stableStringify, utf8 } from './bytes.ts';
import type { ConformanceCorpus } from './corpus.ts';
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
  draftOf,
  goldenEnvelope,
  goldenNames,
  goldenSeed,
  type Expect,
} from './vectors.ts';

export interface ConformanceCaseResult {
  readonly name: string;
  readonly ok: boolean;
  readonly detail: string;
}

export interface ConformanceReport {
  readonly implementation: string;
  readonly sdkVersion: string | null;
  readonly results: readonly ConformanceCaseResult[];
  readonly totals: { readonly total: number; readonly passed: number; readonly failed: number };
}

class Fail extends Error {}

const must = (cond: boolean, msg: string): void => {
  if (!cond) throw new Fail(msg);
};
const show = (r: PortResult<unknown>): string => (r.ok ? 'ok' : r.error.code);
const errMsg = (e: unknown): string => (e instanceof Error ? `${e.name}: ${e.message}` : String(e));

function expectResult(r: PortResult<unknown>, expect: Expect): void {
  const got = show(r);
  must(got === expect, `expected ${expect}, got ${got}${r.ok ? '' : ` (${r.error.message})`}`);
}

function assertCorpusShape(c: ConformanceCorpus): void {
  const g = c.envelopeGolden;
  must(Array.isArray(c.rfc8785?.vectors) && c.rfc8785.vectors.length > 0, 'rfc8785.vectors missing');
  must(Array.isArray(c.rfc8785.numberSamples), 'rfc8785.numberSamples missing');
  must(Array.isArray(c.rfc8032?.vectors) && c.rfc8032.vectors.length >= 2, 'rfc8032.vectors needs >= 2 entries');
  for (const k of ['root', 'device', 'relay'] as const) must(typeof g?.keys?.[k]?.seedHex === 'string', `golden key ${k} missing`);
  for (const n of goldenNames) must(typeof g?.federationEnvelopes?.[n]?.cid === 'string', `golden envelope ${n} missing`);
}

export async function runConformance(port: ProtocolPort, corpus: ConformanceCorpus): Promise<ConformanceReport> {
  const results: ConformanceCaseResult[] = [];
  const run = async (name: string, fn: () => Promise<string | void> | string | void): Promise<void> => {
    try {
      const detail = await fn();
      results.push({ name, ok: true, detail: detail ?? 'ok' });
    } catch (e) {
      results.push({ name, ok: false, detail: e instanceof Fail ? e.message : `threw: ${errMsg(e)}` });
    }
  };

  let implementation = 'unknown';
  let sdkVersion: string | null = null;
  await run('info/shape', async () => {
    const info = await port.info();
    implementation = info.implementation;
    sdkVersion = info.sdkVersion;
    must(typeof info.implementation === 'string' && info.implementation.length > 0, 'implementation must be a non-empty string');
    must(info.protocolVersion === 1, `protocolVersion must be 1, got ${String(info.protocolVersion)}`);
    must(info.sdkVersion === null || typeof info.sdkVersion === 'string', 'sdkVersion must be string|null');
    return `${info.implementation} sdk=${String(info.sdkVersion)}`;
  });

  await run('corpus/shape', () => assertCorpusShape(corpus));
  if (results.some((r) => r.name === 'corpus/shape' && !r.ok)) return finish(results, implementation, sdkVersion);

  // JCS ---------------------------------------------------------------------
  for (const v of buildCanonVectors(corpus)) {
    await run(v.name, async () => {
      const r = await port.canonicalize(v.value());
      expectResult(r, v.expect);
      if (r.ok && v.expectBytes) {
        must(bytesEqual(r.value, v.expectBytes), `bytes differ: got ${new TextDecoder().decode(r.value).slice(0, 80)}`);
        if (v.expectHex) must(bytesToHex(r.value) === v.expectHex, 'hex differs from expectedHex');
      }
      return show(r);
    });
  }
  await run('jcs/key-order', async () => {
    const a = await port.canonicalize({ a: 1, b: { c: 1, d: 2 } });
    const b = await port.canonicalize({ b: { d: 2, c: 1 }, a: 1 });
    must(a.ok && b.ok, 'canonicalize failed');
    if (a.ok && b.ok) {
      must(bytesEqual(a.value, b.value), 'key order changed output');
      must(bytesEqual(a.value, utf8('{"a":1,"b":{"c":1,"d":2}}')), 'unexpected canonical text');
    }
  });

  // SHA-256 -------------------------------------------------------------------
  for (const v of SHA256_VECTORS) {
    await run(`sha256/${v.name}`, async () => {
      const r = await port.sha256Base64url(v.bytes);
      must(r.ok && r.value === v.expect, `expected ${v.expect}, got ${r.ok ? r.value : show(r)}`);
    });
  }

  // Mistyped arguments ------------------------------------------------------------
  for (const c of INVALID_ARG_CASES) {
    await run(`${c.op === 'verifyEnvelope' ? 'verify' : c.op === 'sha256Base64url' ? 'sha256' : 'did'}/invalid-input/${c.name}`, async () => {
      expectResult(await (port[c.op] as (x: unknown) => Promise<PortResult<unknown>>)(c.arg), 'PORT_INVALID_INPUT');
    });
  }

  // did:key -----------------------------------------------------------------------
  for (const v of buildDidEncodeVectors(corpus)) {
    await run(v.name, async () => {
      const r = await port.didKeyEncode(v.bytes());
      expectResult(r, v.expect);
      if (r.ok && v.expectDid !== undefined) must(r.value === v.expectDid, `did differs: ${r.value}`);
      if (r.ok) {
        const back = await port.didKeyDecode(r.value);
        must(back.ok && bytesEqual(back.value, v.bytes()), 'decode(encode(pk)) != pk');
      }
      return show(r);
    });
  }
  for (const v of buildDidDecodeVectors(corpus)) {
    await run(v.name, async () => {
      const r = await port.didKeyDecode(v.did);
      expectResult(r, v.expect);
      if (r.ok && v.expectBytes) must(bytesEqual(r.value, v.expectBytes), 'public key bytes differ');
      return show(r);
    });
  }

  // cidOf --------------------------------------------------------------------------
  for (const v of buildCidVectors(corpus)) {
    await run(v.name, async () => {
      const r = await port.cidOf(v.input() as Readonly<Record<string, unknown>>);
      expectResult(r, v.expect);
      if (r.ok && v.expectCid !== undefined) must(r.value === v.expectCid, `cid differs: ${r.value}`);
      return show(r);
    });
  }

  // sign (golden re-sign, determinism, rejects) --------------------------------------------
  for (const v of buildSignVectors(corpus)) {
    await run(v.name, async () => {
      const r = await port.signEnvelope(v.draft(), v.secretKey());
      expectResult(r, v.expect);
      if (r.ok && v.expectEnvelope) {
        must(stableStringify(cloneJson(r.value)) === stableStringify(v.expectEnvelope), 'signed envelope differs from golden');
      }
      return show(r);
    });
  }
  await run('sign/deterministic', async () => {
    const g = goldenEnvelope(corpus, 'rootSigned');
    const a = await port.signEnvelope(draftOf(g), goldenSeed(corpus, 'rootSigned'));
    const b = await port.signEnvelope(draftOf(g), goldenSeed(corpus, 'rootSigned'));
    must(a.ok && b.ok && stableStringify(a.value) === stableStringify(b.value), 'two signs of one draft differ');
  });
  await run('sign/does-not-mutate-input', async () => {
    const g = goldenEnvelope(corpus, 'rootSigned');
    const d = { ...draftOf(g), payload: { nested: { a: 1 }, list: [1, 2] } };
    const before = stableStringify(d);
    const r = await port.signEnvelope(d, goldenSeed(corpus, 'rootSigned'));
    must(r.ok, `sign failed: ${show(r)}`);
    must(stableStringify(d) === before, 'draft content changed');
    must(!Object.isFrozen(d.payload) && !Object.isFrozen(d.payload.nested), 'draft payload was frozen in place');
  });

  // RFC 8032 keys through the port -----------------------------------------------------------
  try {
    const rfc = await buildRfc8032SignVectors(corpus, port);
    const signed: string[] = [];
    for (const v of rfc) {
      await run(v.name, async () => {
        const a = await port.signEnvelope(v.draft(), v.secretKey());
        const b = await port.signEnvelope(v.draft(), v.secretKey());
        must(a.ok && b.ok, `sign failed: ${show(a)}/${show(b)}`);
        if (!a.ok || !b.ok) return;
        must(stableStringify(a.value) === stableStringify(b.value), 'signing not deterministic');
        must(a.value.sig.length === 86, `sig must be 86 chars, got ${a.value.sig.length}`);
        const ver = await port.verifyEnvelope(JSON.stringify(a.value));
        must(ver.ok && ver.value.cid === a.value.cid && ver.value.author === a.value.author, `verify: ${show(ver)}`);
        signed.push(a.value.author);
      });
    }
    const [v0, v1] = rfc;
    if (v0 && v1) {
      await run('rfc8032/cross-key', async () => {
        // author = key 1, signature made with secret 0 => must not verify.
        const s = await port.signEnvelope({ ...v1.draft() }, v0.secretKey());
        must(s.ok, `sign failed: ${show(s)}`);
        if (s.ok) expectResult(await port.verifyEnvelope(JSON.stringify(s.value)), 'PORT_SIGNATURE_INVALID');
      });
    }
  } catch (e) {
    results.push({ name: 'rfc8032/setup', ok: false, detail: `threw: ${errMsg(e)}` });
  }

  // verify (golden, tamper, strict parse, ext.crit) ---------------------------------------------------
  for (const v of buildVerifyVectors(corpus, port)) {
    await run(v.name, async () => {
      const wire = await v.wire();
      const r = await port.verifyEnvelope(wire, v.opts);
      expectResult(r, v.expect);
      if (r.ok && v.expectValue) {
        must(
          r.value.cid === v.expectValue.cid && r.value.author === v.expectValue.author && r.value.signerKey === v.expectValue.signerKey,
          `verified value differs: ${stableStringify(r.value)}`,
        );
      }
      return show(r);
    });
  }
  await run('verify/bytes-equals-string', async () => {
    const wire = JSON.stringify(goldenEnvelope(corpus, 'deviceSigned'));
    const s = await port.verifyEnvelope(wire);
    const b = await port.verifyEnvelope(utf8(wire));
    must(s.ok && b.ok && stableStringify(s.value) === stableStringify(b.value), `string=${show(s)} bytes=${show(b)}`);
  });
  await run('cid/ignores-cid-and-sig', async () => {
    const g = goldenEnvelope(corpus, 'rootSigned');
    const withBoth = await port.cidOf(cloneJson(g) as unknown as Record<string, unknown>);
    const { cid: _c, sig: _s, ...bare } = cloneJson(g);
    const without = await port.cidOf(bare);
    must(withBoth.ok && without.ok && withBoth.value === without.value, `with=${show(withBoth)} without=${show(without)}`);
  });
  await run('cid/consistent-with-sign', async () => {
    const s = await port.signEnvelope(draftOf(goldenEnvelope(corpus, 'relaySigned')), goldenSeed(corpus, 'relaySigned'));
    must(s.ok, `sign failed: ${show(s)}`);
    if (s.ok) {
      const c = await port.cidOf(s.value);
      must(c.ok && c.value === s.value.cid, `cidOf=${c.ok ? c.value : show(c)} sign.cid=${s.value.cid}`);
    }
  });
  await run('did/golden-pubkey-b64url', async () => {
    const k = corpus.envelopeGolden.keys.root;
    const r = await port.didKeyDecode(k.did);
    must(r.ok && bytesEqual(r.value, b64urlDecode(k.publicKeyBase64url)), 'did does not decode to publicKeyBase64url');
  });

  return finish(results, implementation, sdkVersion);
}

function finish(results: ConformanceCaseResult[], implementation: string, sdkVersion: string | null): ConformanceReport {
  const passed = results.filter((r) => r.ok).length;
  return { implementation, sdkVersion, results, totals: { total: results.length, passed, failed: results.length - passed } };
}
