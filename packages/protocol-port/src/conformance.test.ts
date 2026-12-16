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
import { buildVerifyVectors } from './vectors.ts';

const FIXTURES = join(import.meta.dirname, '..', '..', '..', 'tests', 'fixtures', 'federation');
const fileText = new Map<string, string>(); // read each fixture once per worker; JSON.parse per call keeps every corpus pristine
const readJson = (name: string): unknown => {
  if (!fileText.has(name)) fileText.set(name, readFileSync(join(FIXTURES, `${name}.json`), 'utf8'));
  return JSON.parse(fileText.get(name) ?? '');
};
const loadCorpus = (): ConformanceCorpus =>
  ({ rfc8785: readJson('rfc8785'), rfc8032: readJson('rfc8032'), envelopeGolden: readJson('envelope-golden') }) as ConformanceCorpus;

const legacy = createLegacyTsPort();
const failing = (r: ConformanceReport): string[] => r.results.filter((c) => !c.ok).map((c) => c.name);

// ONE full-corpus conformance run of legacy-ts per worker, shared by every test that inspects the full report.
let fullLegacyReport: Promise<ConformanceReport> | undefined;
const legacyFull = (): Promise<ConformanceReport> => (fullLegacyReport ??= runConformance(legacy, loadCorpus()));
// Cases every mutant run also executes (non-targeted baseline: the runner and the common paths still work under a mutant).
const SMOKE = ['info/', 'corpus/', 'jcs/key-order', 'sha256/', 'did/encode/root', 'golden/cid/rootSigned/full', 'golden/verify/rootSigned'] as const;

describe('runConformance(legacy-ts) against tests/fixtures/federation', () => {
  it('passes 100% of cases, none vacuous', async () => {
    const report = await legacyFull();
    expect(report.results.filter((c) => !c.ok)).toEqual([]);
    expect(report.totals.failed).toBe(0);
    expect(report.totals.passed).toBe(report.totals.total);
    expect(report.totals.total).toBe(report.results.length);
    expect(report.totals.total).toBeGreaterThanOrEqual(250);
    expect(report.implementation).toBe('legacy-ts');
    expect(report.sdkVersion).toBeNull();
  });

  it('covers every contract area and every case has a unique name and a detail string', async () => {
    const report = await legacyFull();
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
    const report = await runConformance(legacy, bad, { only: ['golden/'] });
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
    const names = failing(await runConformance(legacy, bad, { only: ['jcs/rfc8785/'] }));
    expect(names.some((n) => n.startsWith('jcs/rfc8785/'))).toBe(true);
  });
});

describe('forged-signature vectors (small-order keys, small-order R, mixed order): the false-pass hole is closed', () => {
  const FORGED = /^tamper\/(small-order|mixed-order)/;
  const forgedNames = async (): Promise<string[]> => (await buildVerifyVectors(loadCorpus(), legacy)).filter((v) => FORGED.test(v.name)).map((v) => v.name);

  it('ships a tamper/small-order-key case for each of the 8 canonical encodings plus 2 non-canonical identity encodings', async () => {
    const names = (await legacyFull()).results.map((c) => c.name);
    expect(names.filter((n) => n.startsWith('tamper/small-order-key/'))).toHaveLength(10);
    for (const n of ['tamper/small-order-r/own-key-identity-r', 'tamper/mixed-order/key-pinned-wire', 'tamper/mixed-order/r-pinned-wire']) {
      expect(names, n).toContain(n);
    }
  });

  it('every forged case is rejected by legacy with PORT_SIGNATURE_INVALID, not by an earlier check', async () => {
    const vectors = await buildVerifyVectors(loadCorpus(), legacy);
    const forged = vectors.filter((v) => FORGED.test(v.name));
    expect(forged).toHaveLength(13);
    for (const v of forged) {
      expect(v.expect, v.name).toBe('PORT_SIGNATURE_INVALID');
      const r = await legacy.verifyEnvelope(await v.wire());
      expect(r.ok === false && r.error.code, v.name).toBe('PORT_SIGNATURE_INVALID');
    }
  });

  // Engine-free positive control: the "non-strict reference" is the pure-JS textbook verifier in src/oracles/, so these
  // expectations are identical on every Node build (the host WebCrypto verdict on small-order inputs is NOT used here).
  it('non-strict textbook ports are vulnerable to the forgeries yet fail conformance (positive control, engine-free)', async () => {
    const all = await forgedNames();
    const cofactorless = all.filter((n) => n !== 'tamper/mixed-order/r-pinned-wire');
    expect(cofactorless).toHaveLength(12); // 10 small-order keys + own-key small-order R + mixed-order key wire
    const cases: readonly [string, readonly string[]][] = [
      ['verify-nonstrict-textbook', cofactorless], // cofactorless equation cannot express the mixed-order R wire
      ['verify-nonstrict-cofactored', all], // ZIP-215 style accepts it too
    ];
    for (const [id, expectedAccepted] of cases) {
      const mutant = PORT_MUTANTS.find((m) => m.id === id);
      expect(mutant, `${id} mutant missing`).toBeDefined();
      if (!mutant) return;
      const broken = mutant.mutate(legacy);
      const accepted: string[] = [];
      for (const v of (await buildVerifyVectors(loadCorpus(), legacy)).filter((x) => FORGED.test(x.name))) {
        if ((await broken.verifyEnvelope(await v.wire())).ok) accepted.push(v.name);
      }
      expect(accepted.sort(), `${id} accepted forgeries`).toEqual([...expectedAccepted].sort());
      const names = failing(await runConformance(broken, loadCorpus(), { only: ['tamper/'] }));
      expect(names.filter((n) => FORGED.test(n)).sort(), `${id} failing forged cases`).toEqual([...expectedAccepted].sort());
    }
  });

  it('the message-bound alpha controls are rejected even by the most permissive (cofactored) mutant', async () => {
    const broken = PORT_MUTANTS.find((m) => m.id === 'verify-nonstrict-cofactored')?.mutate(legacy);
    expect(broken).toBeDefined();
    if (!broken) return;
    const controls = (await buildVerifyVectors(loadCorpus(), legacy)).filter((v) => v.name.startsWith('tamper/alpha-bound-control/'));
    expect(controls).toHaveLength(2);
    for (const v of controls) expect((await broken.verifyEnvelope(await v.wire())).ok, v.name).toBe(false);
  });
});

describe('corpus shape assertion (a corpus that silently drops the small-order list must FAIL, never skip)', () => {
  const withRfc8032 = (patch: Record<string, unknown>): ConformanceCorpus => {
    const c = loadCorpus();
    return { ...c, rfc8032: { ...c.rfc8032, ...patch } } as ConformanceCorpus;
  };
  const shapeDetail = async (c: ConformanceCorpus): Promise<string> => (await runConformance(legacy, c)).results.find((r) => r.name === 'corpus/shape')?.detail ?? '';
  const keys = (): string[] => [...loadCorpus().rfc8032.smallOrderPublicKeys];

  it('the committed corpus carries exactly the 8 canonical small-order keys', () => {
    expect(keys()).toHaveLength(8);
    expect(new Set(keys()).size).toBe(8);
  });

  it('missing smallOrderPublicKeys => corpus/shape fails and vector cases are not run', async () => {
    const c = withRfc8032({ smallOrderPublicKeys: undefined });
    const report = await runConformance(legacy, c);
    expect(failing(report)).toContain('corpus/shape');
    expect(await shapeDetail(c)).toMatch(/smallOrderPublicKeys/);
    expect(report.results.some((r) => r.name.startsWith('tamper/'))).toBe(false);
  });

  it('seven keys, a duplicate, a changed key, non-hex, or uppercase hex => corpus/shape fails', async () => {
    const k = keys();
    for (const bad of [k.slice(1), [...k.slice(1), k[1]!], [...k.slice(1), `${k[0]!.slice(0, 62)}ff`], [...k.slice(1), 'zz'.repeat(32)], k.map((x) => x.toUpperCase())]) {
      expect(failing(await runConformance(legacy, withRfc8032({ smallOrderPublicKeys: bad }))), JSON.stringify(bad).slice(0, 60)).toContain('corpus/shape');
    }
  });

  it('a permutation of the 8 keys is fine (set equality)', async () => {
    const report = await runConformance(legacy, withRfc8032({ smallOrderPublicKeys: keys().reverse() }), { only: ['tamper/small-order'] });
    expect(report.results.filter((r) => r.name.startsWith('tamper/small-order')).length).toBeGreaterThanOrEqual(11); // the cases really ran
    expect(failing(report)).toEqual([]);
  });
});

describe('contract pins: ext rules, wire verdicts, input mutation, aliasing', () => {
  it('pins ext / size / did-syntax / unknown-field / impersonation cases by name', async () => {
    const names = new Set((await legacyFull()).results.map((c) => c.name));
    const required = [
      'verify/ext-null', 'verify/ext-string', 'verify/ext-array', 'verify/ext-number', 'verify/ext-oversize-4097', 'verify/ext-boundary-4096',
      'verify/ext-crit-empty', 'verify/ext-crit-duplicate', 'verify/ext-crit-over-16', 'verify/ext-crit-16-members', 'verify/ext-crit-non-string-member',
      'verify/ext-crit-empty-string-member', 'verify/ext-crit-not-array', 'verify/ext-crit-missing-target', 'verify/ext-crit-unknown', 'verify/order/ext-before-version',
      'verify/boundary/max-size-exact', 'verify/strict/oversize-plus-1', 'sign/accept/max-size-exact', 'sign/reject/max-size-plus-1',
      'verify/unknown-top-level-field-signed', 'sign/reject/unknown-top-level-key', 'sign/reject/unknown-top-level-key-undefined', 'cid/unknown-top-level-field-changes-cid',
      'did/reject/decode-fragment', 'did/reject/decode-trailing-newline', 'did/reject/decode-uppercase-prefix', 'did/reject/decode-leading-space',
      'tamper/author-did-fragment', 'tamper/signerKey-did-fragment', 'verify/impersonation/author-claim-not-authenticated',
      'sign/accept/createdAt-offset', 'sign/accept/createdAt-no-millis', 'sign/reject/createdAt-empty', 'sign/reject/createdAt-number',
      'sign/accept/seq-max-safe', 'sign/reject/seq-negative', 'sign/reject/seq-string', 'sign/accept/prev-cid', 'sign/reject/prev-object', 'sign/reject/prev-boolean',
      'sign/reject/ext-null', 'sign/reject/ext-array', 'sign/reject/ext-oversize', 'sign/accept/ext-boundary-4096', 'sign/reject/ext-crit-empty', 'sign/reject/ext-crit-duplicate',
      'sign/reject/ext-crit-over-16', 'sign/reject/ext-crit-non-string-member', 'sign/reject/ext-crit-not-array', 'sign/reject/ext-crit-missing-target',
      'sign/does-not-mutate-input-with-extra-nonjson-key', 'sign/does-not-mutate-secret-key', 'verify/does-not-mutate-input-bytes', 'did/does-not-mutate-public-key',
      'sha256/does-not-mutate-input-bytes', 'jcs/output-not-aliased', 'did/decode-output-not-aliased', 'sign/output-not-aliased',
    ];
    expect(required.filter((n) => !names.has(n))).toEqual([]);
  });

  it('wire-side verdicts are never PORT_INVALID_INPUT (that code is for caller bugs only)', async () => {
    const vectors = await buildVerifyVectors(loadCorpus(), legacy);
    expect(vectors.length).toBeGreaterThan(100);
    expect(vectors.filter((v) => v.expect === 'PORT_INVALID_INPUT').map((v) => v.name)).toEqual([]);
    expect(vectors.filter((v) => v.name.startsWith('verify/ext-') && v.expect !== 'ok').every((v) => v.expect === 'PORT_EXT_REJECTED')).toBe(true);
  });
});

const REQUIRED_DETECTION: Record<string, readonly string[]> = {
  'verify-nonstrict-textbook': ['tamper/small-order-key/', 'tamper/small-order-r/', 'tamper/mixed-order/key-pinned-wire'],
  'verify-nonstrict-cofactored': ['tamper/small-order-key/', 'tamper/small-order-r/', 'tamper/mixed-order/key-pinned-wire', 'tamper/mixed-order/r-pinned-wire'],
  'verify-accepts-identity-key-forgery': ['tamper/small-order-key/'],
  'verify-signer-is-author-always-true': ['verify/impersonation/'],
  'ext-rejection-mislabelled-invalid-input': ['verify/ext-'],
  'sign-silently-drops-unknown-fields': ['sign/reject/unknown-top-level-key'],
  'did-strips-fragment': ['did/reject/decode-fragment'],
  'sign-mutates-secret-key': ['sign/does-not-mutate-secret-key'],
  'verify-mutates-input-bytes': ['verify/does-not-mutate-input-bytes'],
  'did-encode-mutates-public-key': ['did/does-not-mutate-public-key'],
  'canonicalize-returns-shared-buffer': ['jcs/output-not-aliased'],
  'did-decode-returns-shared-buffer': ['did/decode-output-not-aliased'],
  'sign-aliases-draft-payload': ['sign/output-not-aliased'],
};

describe('mutation proof: the suite bites', () => {
  it('ships at least 20 distinct mutants with unique ids', () => {
    expect(PORT_MUTANTS.length).toBeGreaterThanOrEqual(20);
    expect(new Set(PORT_MUTANTS.map((m) => m.id)).size).toBe(PORT_MUTANTS.length);
  });

  it('every review-driven mutant exists and declares (at least) the detection it must have', () => {
    for (const [id, prefixes] of Object.entries(REQUIRED_DETECTION)) {
      const m = PORT_MUTANTS.find((x) => x.id === id);
      expect(m, `mutant ${id} missing`).toBeDefined();
      for (const p of prefixes) expect(m?.detectedBy, `${id} must declare ${p}`).toContain(p);
    }
  });

  it('mutants wrap class-based adapters too (prototype methods survive; same failing cases as on a plain object)', async () => {
    class ClassPort implements ProtocolPort {
      info = () => legacy.info();
      canonicalize(v: unknown) { return legacy.canonicalize(v); }
      sha256Base64url(b: Uint8Array) { return legacy.sha256Base64url(b); }
      cidOf(e: Parameters<ProtocolPort['cidOf']>[0]) { return legacy.cidOf(e); }
      didKeyEncode(k: Uint8Array) { return legacy.didKeyEncode(k); }
      didKeyDecode(d: string) { return legacy.didKeyDecode(d); }
      signEnvelope(d: Parameters<ProtocolPort['signEnvelope']>[0], k: Uint8Array) { return legacy.signEnvelope(d, k); }
      verifyEnvelope(r: string | Uint8Array, o?: Parameters<ProtocolPort['verifyEnvelope']>[1]) { return legacy.verifyEnvelope(r, o); }
    }
    expect(failing(await runConformance(new ClassPort(), loadCorpus()))).toEqual([]);
    const subset = PORT_MUTANTS.filter((m) => ['verify-trusts-wire', 'sign-mutates-secret-key', 'canonicalize-returns-shared-buffer', 'did-strips-fragment'].includes(m.id));
    expect(subset.length).toBe(4);
    for (const m of subset) {
      const only = [...m.detectedBy, ...SMOKE];
      const viaClass = failing(await runConformance(m.mutate(new ClassPort()), loadCorpus(), { only }));
      const viaPlain = failing(await runConformance(m.mutate(legacy), loadCorpus(), { only }));
      expect(viaClass, m.id).toEqual(viaPlain);
      expect(viaClass.length, m.id).toBeGreaterThan(0);
    }
  });

  // EVERY mutant must be killed. Each run executes the mutant's targeted case prefixes plus the SMOKE subset (not the
  // whole corpus per mutant: the targeted cases are exactly what the assertions below inspect). The full corpus is run
  // once, against legacy-ts, by the first describe block.
  for (const mutant of PORT_MUTANTS) {
    it(`mutant ${mutant.id}: ${mutant.description} => conformance fails in ${mutant.detectedBy.join(', ')}`, async () => {
      const broken = mutant.mutate(legacy);
      const report = await runConformance(broken, loadCorpus(), { only: [...mutant.detectedBy, ...SMOKE] });
      const names = failing(report);
      const ran = new Set(report.results.map((r) => r.name));
      expect(ran.has('golden/verify/rootSigned'), 'smoke cases must run').toBe(true);
      expect(report.totals.failed).toBeGreaterThan(0);
      for (const prefix of mutant.detectedBy) {
        expect([...ran].some((n) => n.startsWith(prefix)), `prefix ${prefix} selects no case at all`).toBe(true);
        expect(
          names.some((n) => n.startsWith(prefix)),
          `no failing case with prefix ${prefix}; failing=${names.join(',')}`,
        ).toBe(true);
      }
    });
  }

  it('the cofactored mutant is distinguishable: only it fails the mixed-order R wire; the cofactorless one does not', async () => {
    const run = async (id: string): Promise<string[]> => {
      const m = PORT_MUTANTS.find((x) => x.id === id);
      expect(m, id).toBeDefined();
      return failing(await runConformance(m!.mutate(legacy), loadCorpus(), { only: ['tamper/mixed-order/'] }));
    };
    expect(await run('verify-nonstrict-textbook')).toEqual(['tamper/mixed-order/key-pinned-wire']);
    expect((await run('verify-nonstrict-cofactored')).sort()).toEqual(['tamper/mixed-order/key-pinned-wire', 'tamper/mixed-order/r-pinned-wire']);
  });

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
