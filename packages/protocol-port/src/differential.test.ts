import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  PORT_MUTANTS,
  createLegacyTsPort,
  diffPorts,
  diffPortsReport,
  type ConformanceCorpus,
  type DiffReport,
  type ProtocolPort,
} from './index.ts';

const FIXTURES = join(import.meta.dirname, '..', '..', '..', 'tests', 'fixtures', 'federation');
const fileText = new Map<string, string>(); // read each fixture once per worker; JSON.parse per call keeps every corpus pristine
const readJson = (name: string): unknown => {
  if (!fileText.has(name)) fileText.set(name, readFileSync(join(FIXTURES, `${name}.json`), 'utf8'));
  return JSON.parse(fileText.get(name) ?? '');
};
const loadCorpus = (): ConformanceCorpus =>
  ({ rfc8785: readJson('rfc8785'), rfc8032: readJson('rfc8032'), envelopeGolden: readJson('envelope-golden') }) as ConformanceCorpus;

const legacy = createLegacyTsPort();

// ONE full-corpus diff of legacy against an independent legacy instance per worker, shared by the tests that inspect it.
let fullSelfDiff: Promise<DiffReport> | undefined;
const selfDiff = (): Promise<DiffReport> => (fullSelfDiff ??= diffPortsReport(legacy, createLegacyTsPort(), loadCorpus()));

describe('diffPorts(legacy, legacy)', () => {
  it('has 0 mismatches over a non-trivial comparison set', async () => {
    const report = await selfDiff();
    expect(report.mismatches).toEqual([]);
    expect(report.compared).toBeGreaterThanOrEqual(200);
  });

  it('covers canonicalize, sha256, did, cid, sign and verify operations', async () => {
    const report = await selfDiff();
    expect([...report.operations].sort()).toEqual(
      ['canonicalize', 'cidOf', 'didKeyDecode', 'didKeyEncode', 'sha256Base64url', 'signEnvelope', 'verifyEnvelope'].sort(),
    );
  });

  it('diffPorts is the report\'s mismatches, and a filter narrows the comparison set (ops AND input prefixes)', async () => {
    const full = await selfDiff();
    const some = await diffPortsReport(legacy, legacy, loadCorpus(), { ops: ['didKeyDecode'], only: ['did/reject/'] });
    expect([...some.operations]).toEqual(['didKeyDecode']);
    expect(some.compared).toBeGreaterThanOrEqual(5);
    expect(some.compared).toBeLessThan(full.compared);
    expect(await diffPorts(legacy, legacy, loadCorpus(), { only: ['golden/'] })).toEqual([]);
    expect((await diffPortsReport(legacy, legacy, loadCorpus(), { only: ['no-such-prefix/'] })).compared).toBe(0);
  });
});

describe('diffPorts detects divergence', () => {
  // A visible mutant must diverge on the vectors it is targeted at (its conformance detectedBy prefixes) in BOTH
  // directions. The diff is narrowed to those prefixes: the divergence is in them, the rest of the corpus is irrelevant.
  for (const mutant of PORT_MUTANTS.filter((m) => m.visibleToDiff)) {
    it(`legacy vs mutant ${mutant.id} reports mismatches in both directions`, async () => {
      const broken = mutant.mutate(legacy);
      const only = [...mutant.detectedBy];
      const ab = await diffPorts(legacy, broken, loadCorpus(), { only });
      const ba = await diffPorts(broken, legacy, loadCorpus(), { only });
      expect(ab.length).toBeGreaterThan(0);
      expect(ba.length).toBeGreaterThan(0);
      for (const m of ab) {
        expect(m.op.length).toBeGreaterThan(0);
        expect(m.input.length).toBeGreaterThan(0);
        expect(m.reason.length).toBeGreaterThan(0);
      }
    });
  }

  it('the non-strict textbook mutants diverge on exactly the forgeries they accept; the cofactored one also on the mixed-order R wire', async () => {
    const mismatchInputs = async (id: string): Promise<string[]> => {
      const m = PORT_MUTANTS.find((x) => x.id === id);
      expect(m, id).toBeDefined();
      return (await diffPorts(legacy, m!.mutate(legacy), loadCorpus(), { only: ['tamper/small-order', 'tamper/mixed-order'] })).map((d) => d.input).sort();
    };
    const cofactorless = await mismatchInputs('verify-nonstrict-textbook');
    const cofactored = await mismatchInputs('verify-nonstrict-cofactored');
    expect(cofactorless).toHaveLength(12);
    expect(cofactorless).not.toContain('tamper/mixed-order/r-pinned-wire');
    expect(cofactored).toEqual([...cofactorless, 'tamper/mixed-order/r-pinned-wire'].sort());
  });

  // Side-effect mutants break an input-mutation / aliasing contract; their OUTPUTS are identical to legacy's, so an
  // output-only diff is blind to them. Proven on the whole corpus with all seven stacked in one port, and per mutant on
  // the operations it overrides (wrapPort delegates every other operation untouched; the cross-feed signs with the
  // UNMUTATED side `a`, so a sign mutant is never exercised by it).
  const OVERRIDDEN_OPS: Record<string, readonly string[]> = {
    'canonicalize-returns-shared-buffer': ['canonicalize'],
    'did-decode-returns-shared-buffer': ['didKeyDecode'],
    'did-encode-mutates-public-key': ['didKeyEncode'],
    'sign-aliases-draft-payload': ['signEnvelope'],
    'sign-freezes-caller-input': ['signEnvelope'],
    'sign-mutates-secret-key': ['signEnvelope'],
    'verify-mutates-input-bytes': ['verifyEnvelope'],
  };

  it('limitation, stated: diffPorts compares outputs only, so input-mutation mutants are conformance-only', async () => {
    const sideEffect = PORT_MUTANTS.filter((m) => !m.visibleToDiff);
    expect(sideEffect.map((m) => m.id).sort()).toEqual(Object.keys(OVERRIDDEN_OPS).sort());
    const stacked = sideEffect.reduce<ProtocolPort>((port, m) => m.mutate(port), legacy);
    expect(await diffPorts(legacy, stacked, loadCorpus())).toEqual([]);
    for (const m of sideEffect) expect(await diffPorts(legacy, m.mutate(legacy), loadCorpus(), { ops: OVERRIDDEN_OPS[m.id] }), m.id).toEqual([]);
  });

  it('compares error CODE, not message: different message => 0 diffs; different code => diff', async () => {
    const relabelled: ProtocolPort = {
      ...legacy,
      verifyEnvelope: async (raw, opts) => {
        const r = await legacy.verifyEnvelope(raw, opts);
        return r.ok ? r : { ok: false, error: { ...r.error, message: 'totally different words' } };
      },
    };
    expect(await diffPorts(legacy, relabelled, loadCorpus(), { ops: ['verifyEnvelope'] })).toEqual([]);

    const recoded: ProtocolPort = {
      ...legacy,
      verifyEnvelope: async (raw, opts) => {
        const r = await legacy.verifyEnvelope(raw, opts);
        return r.ok || r.error.code !== 'PORT_CID_MISMATCH' ? r : { ok: false, error: { ...r.error, code: 'PORT_INTERNAL' } };
      },
    };
    const diffs = await diffPorts(legacy, recoded, loadCorpus()); // whole corpus: no collateral divergence outside verifyEnvelope
    expect(diffs.length).toBeGreaterThan(0);
    expect(diffs.every((d) => d.op === 'verifyEnvelope')).toBe(true);
  });

  it('compares bytes exactly: one flipped byte in canonicalize output is a mismatch', async () => {
    const flipped: ProtocolPort = {
      ...legacy,
      canonicalize: async (v) => {
        const r = await legacy.canonicalize(v);
        if (!r.ok) return r;
        const out = r.value.slice();
        out[out.length - 1] = (out[out.length - 1] ?? 0) ^ 1;
        return { ok: true, value: out };
      },
    };
    const diffs = await diffPorts(legacy, flipped, loadCorpus(), { ops: ['canonicalize'] });
    expect(diffs.some((d) => d.op === 'canonicalize')).toBe(true);
  });

  it('a throw on one side and a value on the other is a mismatch, not a crash', async () => {
    const thrower: ProtocolPort = {
      ...legacy,
      didKeyDecode: async () => {
        throw new Error('wasm trap');
      },
    };
    const diffs = await diffPorts(legacy, thrower, loadCorpus(), { ops: ['didKeyDecode'] });
    expect(diffs.some((d) => d.op === 'didKeyDecode' && /threw/i.test(d.reason))).toBe(true);
  });

  it('does not compare info(): implementation and sdkVersion are expected to differ', async () => {
    const sdkLike: ProtocolPort = { ...legacy, info: async () => ({ implementation: 'rust-sdk-wasm', protocolVersion: 1, sdkVersion: '0.1.0' }) };
    expect(await diffPorts(legacy, sdkLike, loadCorpus(), { ops: ['canonicalize', 'didKeyDecode', 'cidOf'] })).toEqual([]);
    expect((await selfDiff()).operations).not.toContain('info'); // and no operation named info exists in the full comparison set
  });
});
