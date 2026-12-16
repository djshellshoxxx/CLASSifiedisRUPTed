import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createLegacyTsPort, type ProtocolPort } from './index.ts';
import { PORT_MUTANTS, diffPorts, type ConformanceCorpus } from './testing.ts';

// Split from differential.test.ts so vitest runs the two halves on separate workers (keeps the package suite well under 5 s).
const FIXTURES = join(import.meta.dirname, '..', '..', '..', 'tests', 'fixtures', 'federation');
const fileText = new Map<string, string>(); // read each fixture once per worker; JSON.parse per call keeps every corpus pristine
const readJson = (name: string): unknown => {
  if (!fileText.has(name)) fileText.set(name, readFileSync(join(FIXTURES, `${name}.json`), 'utf8'));
  return JSON.parse(fileText.get(name) ?? '');
};
const loadCorpus = (): ConformanceCorpus =>
  ({ rfc8785: readJson('rfc8785'), rfc8032: readJson('rfc8032'), envelopeGolden: readJson('envelope-golden') }) as ConformanceCorpus;

const legacy = createLegacyTsPort();

describe('diffPorts detects divergence (mutants)', () => {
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
  // output-only diff is blind to them. Proven on the whole corpus with all ten stacked in one port, and per mutant on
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
    'verify-envelope-unfrozen-copy': ['verifyEnvelope'],
    'verify-envelope-shared-object': ['verifyEnvelope'],
    'sign-result-not-frozen': ['signEnvelope'],
  };

  it('limitation, stated: diffPorts compares outputs only, so input-mutation mutants are conformance-only', async () => {
    const sideEffect = PORT_MUTANTS.filter((m) => !m.visibleToDiff);
    expect(sideEffect.map((m) => m.id).sort()).toEqual(Object.keys(OVERRIDDEN_OPS).sort());
    const stacked = sideEffect.reduce<ProtocolPort>((port, m) => m.mutate(port), legacy);
    expect(await diffPorts(legacy, stacked, loadCorpus())).toEqual([]);
    for (const m of sideEffect) expect(await diffPorts(legacy, m.mutate(legacy), loadCorpus(), { ops: OVERRIDDEN_OPS[m.id] }), m.id).toEqual([]);
  });
});
