import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  PORT_MUTANTS,
  createLegacyTsPort,
  runConformance,
  type ConformanceCorpus,
  type ConformanceReport,
  type ProtocolPort,
} from './index.ts';

const FIXTURES = join(import.meta.dirname, '..', '..', '..', 'tests', 'fixtures', 'federation');
const readJson = (name: string): unknown => JSON.parse(readFileSync(join(FIXTURES, `${name}.json`), 'utf8'));
const loadCorpus = (): ConformanceCorpus =>
  ({ rfc8785: readJson('rfc8785'), rfc8032: readJson('rfc8032'), envelopeGolden: readJson('envelope-golden') }) as ConformanceCorpus;

const legacy = createLegacyTsPort();
const failing = (r: ConformanceReport): string[] => r.results.filter((c) => !c.ok).map((c) => c.name);

describe('runConformance(legacy-ts) against tests/fixtures/federation', () => {
  it('passes 100% of cases, none vacuous', async () => {
    const report = await runConformance(legacy, loadCorpus());
    expect(report.results.filter((c) => !c.ok)).toEqual([]);
    expect(report.totals.failed).toBe(0);
    expect(report.totals.passed).toBe(report.totals.total);
    expect(report.totals.total).toBe(report.results.length);
    expect(report.totals.total).toBeGreaterThanOrEqual(80);
    expect(report.implementation).toBe('legacy-ts');
    expect(report.sdkVersion).toBeNull();
  });

  it('covers every contract area and every case has a unique name and a detail string', async () => {
    const report = await runConformance(legacy, loadCorpus());
    const areas = new Set(report.results.map((c) => c.name.split('/')[0]));
    for (const area of ['info', 'jcs', 'sha256', 'did', 'cid', 'rfc8032', 'sign', 'verify', 'tamper', 'golden']) {
      expect(areas.has(area), area).toBe(true);
    }
    const names = report.results.map((c) => c.name);
    expect(new Set(names).size).toBe(names.length);
    for (const c of report.results) expect(typeof c.detail).toBe('string');
  });

  it('verdicts come from the corpus, not hard-coded: corrupting a golden cid fails golden cases', async () => {
    const corpus = loadCorpus();
    const fe = corpus.envelopeGolden.federationEnvelopes;
    const bad: ConformanceCorpus = {
      ...corpus,
      envelopeGolden: {
        ...corpus.envelopeGolden,
        federationEnvelopes: { ...fe, rootSigned: { ...fe.rootSigned, cid: `sha256-${'A'.repeat(43)}` } },
      },
    };
    const report = await runConformance(legacy, bad);
    const names = failing(report);
    expect(names.some((n) => n.startsWith('golden/verify/'))).toBe(true);
    expect(names.some((n) => n.startsWith('golden/cid/'))).toBe(true);
    expect(report.totals.failed).toBeGreaterThan(0);
  });

  it('corrupting an RFC 8785 expected value fails the jcs cases', async () => {
    const corpus = loadCorpus();
    const [first, ...rest] = corpus.rfc8785.vectors;
    if (!first) throw new Error('no rfc8785 vectors');
    const bad: ConformanceCorpus = {
      ...corpus,
      rfc8785: { ...corpus.rfc8785, vectors: [{ ...first, expectedCanonical: `${first.expectedCanonical} ` }, ...rest] },
    };
    const names = failing(await runConformance(legacy, bad));
    expect(names.some((n) => n.startsWith('jcs/rfc8785/'))).toBe(true);
  });
});

describe('mutation proof: the suite bites', () => {
  it('ships at least six distinct mutants with unique ids', () => {
    expect(PORT_MUTANTS.length).toBeGreaterThanOrEqual(6);
    expect(new Set(PORT_MUTANTS.map((m) => m.id)).size).toBe(PORT_MUTANTS.length);
  });

  for (const mutant of PORT_MUTANTS) {
    it(`mutant ${mutant.id}: ${mutant.description} => conformance fails in ${mutant.detectedBy.join(', ')}`, async () => {
      const broken = mutant.mutate(legacy);
      const report = await runConformance(broken, loadCorpus());
      const names = failing(report);
      expect(report.totals.failed).toBeGreaterThan(0);
      for (const prefix of mutant.detectedBy) {
        expect(
          names.some((n) => n.startsWith(prefix)),
          `no failing case with prefix ${prefix}; failing=${names.join(',')}`,
        ).toBe(true);
      }
    });
  }

  it('a port that throws on every method fails every case and the runner itself does not reject', async () => {
    const boom = (): never => {
      throw new Error('boom');
    };
    const throwing: ProtocolPort = {
      info: async () => boom(),
      canonicalize: async () => boom(),
      sha256Base64url: async () => boom(),
      cidOf: async () => boom(),
      didKeyEncode: async () => boom(),
      didKeyDecode: async () => boom(),
      signEnvelope: async () => boom(),
      verifyEnvelope: async () => boom(),
    };
    const report = await runConformance(throwing, loadCorpus());
    // corpus/shape is port-independent and passes; every port-facing case must fail.
    const portFacing = report.results.filter((c) => !c.name.startsWith('corpus/'));
    expect(portFacing.length).toBeGreaterThanOrEqual(150);
    expect(portFacing.filter((c) => c.ok).map((c) => c.name)).toEqual([]);
    expect(report.results.some((c) => /threw/i.test(c.detail))).toBe(true);
  });

  it('a malformed corpus yields failing cases, not a thrown runner', async () => {
    const report = await runConformance(legacy, {} as ConformanceCorpus);
    expect(report.totals.failed).toBeGreaterThan(0);
    expect(failing(report)).toContain('corpus/shape');
  });
});
