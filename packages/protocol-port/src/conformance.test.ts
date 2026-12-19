import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createLegacyTsPort, type ProtocolPort } from './index.ts';
import { AREA_MIN_CASES, COMMITTED_CORPUS_DIGEST, EQUIVALENT_PORT_MUTANTS, PORT_MUTANTS, diffPorts, runConformance, type ConformanceCorpus, type ConformanceReport } from './testing.ts';
import { buildVerifyVectors } from './vectors.ts';

const FIXTURES = join(import.meta.dirname, '..', '..', '..', 'tests', 'fixtures', 'federation');
const fileText = new Map<string, string>(); // read each fixture once per worker; JSON.parse per call keeps every corpus pristine
const readJson = (name: string): unknown => {
  if (!fileText.has(name)) fileText.set(name, readFileSync(join(FIXTURES, `${name}.json`), 'utf8'));
  return JSON.parse(fileText.get(name) ?? '');
};
const loadCorpus = (): ConformanceCorpus =>
  ({ rfc8785: readJson('rfc8785'), rfc8032: readJson('rfc8032'), envelopeGolden: readJson('envelope-golden') }) as ConformanceCorpus;

// sha256-b64url(JCS({rfc8785, rfc8032, envelopeGolden})) of tests/fixtures/federation/*.json. Change it ONLY together with a reviewed fixture change.
const PINNED_CORPUS_DIGEST = 'sha256-xg75BfzOxr5fKsoe7kckIwcai5kRpjftQlAmm-vRK1Q';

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
    expect(report.totals.total).toBeGreaterThanOrEqual(310);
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

describe('corpus shrinkage cannot pass silently: minimum counts, per-area case counts and a pinned digest', () => {
  const shapeFails = async (c: ConformanceCorpus): Promise<string> => {
    const r = await runConformance(legacy, c);
    const shape = r.results.find((x) => x.name === 'corpus/shape');
    return shape && !shape.ok ? shape.detail : '';
  };

  it('a corpus with one RFC 8785 vector, no number samples or a trimmed RFC 8032 list FAILS corpus/shape (it used to pass with 0 failures)', async () => {
    const c = loadCorpus();
    const [first] = c.rfc8785.vectors;
    if (!first) throw new Error('no rfc8785 vectors');
    expect(await shapeFails({ ...c, rfc8785: { ...c.rfc8785, vectors: [first] } })).toMatch(/rfc8785\.vectors/);
    expect(await shapeFails({ ...c, rfc8785: { ...c.rfc8785, numberSamples: [] } })).toMatch(/numberSamples/);
    expect(await shapeFails({ ...c, rfc8785: { ...c.rfc8785, numberSamples: c.rfc8785.numberSamples.slice(0, 5) } })).toMatch(/numberSamples/);
    expect(await shapeFails({ ...c, rfc8032: { ...c.rfc8032, vectors: c.rfc8032.vectors.slice(0, 2) } })).toMatch(/rfc8032\.vectors/);
    expect(await shapeFails(c)).toBe(''); // the committed corpus is fine
  });

  it('the report carries the corpus digest, and it is the pinned one for the committed fixtures (any edit to a fixture changes it on purpose)', async () => {
    const report = await legacyFull();
    expect(report.corpusDigest).toBe(PINNED_CORPUS_DIGEST);
    const c = loadCorpus();
    const touched: ConformanceCorpus = { ...c, rfc8785: { ...c.rfc8785, vectors: c.rfc8785.vectors.slice(0, 1) } };
    expect((await runConformance(legacy, touched, { only: ['jcs/'] })).corpusDigest).not.toBe(PINNED_CORPUS_DIGEST);
  });

  it('the exported COMMITTED_CORPUS_DIGEST is the pinned digest (two literals on purpose: a fixture edit must touch both, in review)', () => {
    expect(COMMITTED_CORPUS_DIGEST).toBe(PINNED_CORPUS_DIGEST);
  });

  it('options.expectedCorpusDigest turns a digest mismatch into a corpus/shape failure and an equal digest passes (the CI gate passes it)', async () => {
    expect(await shapeOf(await runConformance(legacy, loadCorpus(), { only: ['info/'], expectedCorpusDigest: PINNED_CORPUS_DIGEST }))).toBe('');
    const wrong = await runConformance(legacy, loadCorpus(), { only: ['info/'], expectedCorpusDigest: `sha256-${'A'.repeat(43)}` });
    expect(await shapeOf(wrong)).toMatch(/corpus digest/);
    expect(wrong.results.some((r) => r.name.startsWith('golden/'))).toBe(false); // a bad corpus never runs vector cases
  });

  it('per-area case minimums: the full run ends with corpus/area-counts, every area is guarded and the pinned minimums are tight', async () => {
    const report = await legacyFull();
    const counts = report.results.find((r) => r.name === 'corpus/area-counts');
    expect(counts?.ok, counts?.detail).toBe(true);
    expect(report.results.at(-1)?.name).toBe('corpus/area-counts');
    const per = new Map<string, number>();
    for (const r of report.results) per.set(r.name.split('/')[0] ?? '', (per.get(r.name.split('/')[0] ?? '') ?? 0) + 1);
    // no area escapes the guard (a new area must get a minimum), and a minimum far below the real count would guard nothing
    expect([...per.keys()].filter((a) => a !== 'corpus' && !(a in AREA_MIN_CASES))).toEqual([]);
    for (const [area, min] of Object.entries(AREA_MIN_CASES)) {
      expect(per.get(area) ?? 0, `area ${area}`).toBeGreaterThanOrEqual(min);
      expect(per.get(area) ?? 0, `area ${area} minimum is stale (raise it to the real count)`).toBeLessThanOrEqual(min + 5);
    }
    // a sliced run does not claim totals it did not produce
    expect((await runConformance(legacy, loadCorpus(), { only: ['did/'] })).results.some((r) => r.name === 'corpus/area-counts')).toBe(false);
  });
});

const shapeOf = async (r: ConformanceReport | Promise<ConformanceReport>): Promise<string> => {
  const shape = (await r).results.find((x) => x.name === 'corpus/shape');
  return shape && !shape.ok ? shape.detail : '';
};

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
      // false-pass gaps closed by the G2 wave
      'verify/ext-crit-partially-understood', 'verify/ext-crit-partially-understood-reversed', 'verify/ext-crit-all-understood', 'verify/ext-crit-understood-case-differs',
      'verify/ext-crit-understood-prefix', 'verify/ext-crit-understood-superstring', 'verify/ext-crit-understood-padded', 'verify/ext-crit-empty-understood-list',
      'verify/signer-key-equals-author', 'verify/result-envelope-detached', 'sign/result-deep-frozen',
      'sign/reject/missing-v', 'sign/reject/missing-type', 'sign/reject/missing-author', 'sign/reject/missing-createdAt', 'sign/reject/missing-seq', 'sign/reject/missing-prev', 'sign/reject/missing-payload',
      'sign/reject/author-not-string', 'sign/reject/secret-64-bytes', 'sign/accept/type-with-spaces', 'sign/accept/payload-with-cid-sig-keys',
      'cid/nested-cid-sig-keys-are-hashed', 'cid/reject/depth-33', 'cid/reject/date',
      'verify/strict/whitespace-nbsp', 'verify/strict/whitespace-vt', 'verify/strict/whitespace-ff', 'verify/strict/bom-string', 'verify/whitespace-ascii-padded',
      'tamper/proto-member-unsigned/null', 'tamper/proto-member-unsigned/string', 'tamper/proto-member-unsigned/number', 'tamper/proto-member-unsigned/object', 'sign/reject/proto-member', 'cid/reject/proto-member',
      'did/reject/decode-multibase-base64url', 'did/reject/decode-multibase-base16', 'did/reject/decode-multibase-base58flickr', 'did/reject/decode-mixed-case-method', 'did/reject/decode-trailing-slash', 'did/reject/decode-query',
      'jcs/accept/array-order-preserved', 'jcs/accept/del-literal', 'jcs/accept/u2028-literal', 'sha256/invalid-input/sha256-number-array', 'did/invalid-input/didKeyEncode-number-array',
      'rfc8032/cross-key',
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
  'verify-cofactored-accepts-mixed-order-r': ['tamper/mixed-order/r-pinned-wire'],
  'verify-no-scalar-bound-check': ['tamper/sig-malleable-S-plus-L'],
  'verify-no-torsion-check': ['tamper/mixed-order/key-pinned-wire'],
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
  'ext-crit-accepts-if-any-understood': ['verify/ext-crit-partially-understood'],
  'ext-crit-checks-only-first-member': ['verify/ext-crit-partially-understood'],
  'ext-crit-checks-only-last-member': ['verify/ext-crit-partially-understood-reversed'],
  'ext-understood-superstring-match': ['verify/ext-crit-understood-superstring'],
  'ext-understood-trimmed': ['verify/ext-crit-understood-padded'],
  'ext-empty-understood-list-means-all': ['verify/ext-crit-empty-understood-list'],
  'ext-understood-case-insensitive': ['verify/ext-crit-understood-case-differs'],
  'ext-understood-prefix-match': ['verify/ext-crit-understood-prefix'],
  'verify-signer-is-author-false-when-signer-key-present': ['verify/signer-key-equals-author'],
  'verify-signer-key-reports-author': ['golden/verify/deviceSigned'],
  'verify-envelope-unfrozen-copy': ['verify/result-envelope-detached'],
  'verify-envelope-shared-object': ['verify/result-envelope-detached'],
  'verify-envelope-content-tampered': ['golden/verify/'],
  'sign-result-not-frozen': ['sign/result-deep-frozen'],
  'sign-defaults-missing-members': ['sign/reject/missing-'],
  'sign-trims-type': ['sign/accept/type-with-spaces'],
  'sign-normalizes-created-at': ['sign/accept/createdAt-'],
  'sign-accepts-64-byte-secret': ['sign/reject/secret-64-bytes'],
  'cid-deep-strips-cid-and-sig': ['cid/nested-cid-sig-keys-are-hashed'],
  'verify-trims-unicode-whitespace': ['verify/strict/whitespace-', 'verify/strict/bom-'],
  'verify-strips-bom': ['verify/strict/bom-'],
  'verify-accepts-own-proto-member': ['tamper/proto-member-unsigned/'],
  'did-accepts-other-multibase': ['did/reject/decode-multibase-'],
  'did-lenient-method-and-suffix': ['did/reject/decode-mixed-case-method', 'did/reject/decode-trailing-slash', 'did/reject/decode-query'],
  'jcs-sorts-arrays': ['jcs/accept/array-order-preserved'],
  'jcs-escapes-del-and-line-separators': ['jcs/accept/del-literal', 'jcs/accept/u2028-literal'],
  'sha256-accepts-number-array': ['sha256/invalid-input/sha256-number-array'],
  'did-encode-accepts-number-array': ['did/invalid-input/didKeyEncode-number-array'],
};

describe('mutation proof: the suite bites', () => {
  // Pinned EXACTLY (not a floor): deleting a mutant must be a deliberate, reviewed edit of this number, never a silent shrink.
  it('ships exactly 53 distinct mutants with unique ids (10 visibleToDiff:false)', () => {
    expect(PORT_MUTANTS.length).toBe(53);
    expect(new Set(PORT_MUTANTS.map((m) => m.id)).size).toBe(PORT_MUTANTS.length);
    expect(PORT_MUTANTS.filter((m) => !m.visibleToDiff)).toHaveLength(10);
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

  it('the strict-minus-one mutants each accept exactly ONE forged vector (their detectedBy case) and no other wire-side forgery', async () => {
    const vectors = (await buildVerifyVectors(loadCorpus(), legacy)).filter((v) => v.expect === 'PORT_SIGNATURE_INVALID');
    expect(vectors.length).toBeGreaterThan(20);
    const ids = ['verify-cofactored-accepts-mixed-order-r', 'verify-no-scalar-bound-check', 'verify-no-torsion-check'] as const;
    for (const id of ids) {
      const m = PORT_MUTANTS.find((x) => x.id === id);
      expect(m, id).toBeDefined();
      if (!m) return;
      const broken = m.mutate(legacy);
      const accepted: string[] = [];
      for (const v of vectors) if ((await broken.verifyEnvelope(await v.wire())).ok) accepted.push(v.name);
      expect(accepted, `${id} accepts exactly its own forgery`).toEqual([...m.detectedBy]);
      expect(failing(await runConformance(broken, loadCorpus(), { only: ['tamper/'] })), `${id} failing cases`).toEqual([...m.detectedBy]);
    }
  });

  it('the strict-minus-one mutants are not stood in for by the textbook mutants: no textbook mutant is caught by the S >= L case, and the cofactorless one misses the mixed-order R wire', async () => {
    // verify-nonstrict-textbook / -cofactored (engine free) keep the RFC-mandated S < L, so the S+L twin is invisible to them and
    // only verify-no-scalar-bound-check exposes a missing bound check. Non-vacuous: the case must have run for each mutant.
    const sPlusL = 'tamper/sig-malleable-S-plus-L';
    for (const id of ['verify-nonstrict-textbook', 'verify-nonstrict-cofactored']) {
      const m = PORT_MUTANTS.find((x) => x.id === id);
      expect(m, id).toBeDefined();
      if (!m) return;
      const report = await runConformance(m.mutate(legacy), loadCorpus(), { only: ['tamper/'] });
      expect(report.results.map((r) => r.name), `${id}: the S+L case ran`).toContain(sPlusL);
      expect(report.results.find((r) => r.name === sPlusL)?.ok, `${id} passes (is blind to) the S+L case`).toBe(true);
      const names = failing(report);
      expect(names.length, `${id} still fails its own forged cases`).toBeGreaterThan(0);
      expect(names).not.toContain(sPlusL);
    }
    const textbook = PORT_MUTANTS.find((m) => m.id === 'verify-nonstrict-textbook');
    const textbookNames = failing(await runConformance(textbook!.mutate(legacy), loadCorpus(), { only: ['tamper/'] }));
    expect(textbookNames).not.toContain('tamper/mixed-order/r-pinned-wire');
    expect(textbookNames).toContain('tamper/mixed-order/key-pinned-wire');
  });

  it('equivalent mutants: lenient point decoding survives the whole suite and every diff, by design (not forgeable)', async () => {
    expect(EQUIVALENT_PORT_MUTANTS.map((m) => m.id)).toEqual(['verify-lenient-point-decoding']);
    for (const m of EQUIVALENT_PORT_MUTANTS) {
      expect(PORT_MUTANTS.some((x) => x.id === m.id), `${m.id} must not be listed as detectable`).toBe(false);
      expect(m.whyEquivalent, m.id).toMatch(/small-order or mixed-order/);
      expect(m.whyEquivalent, m.id).toMatch(/DECODED point/);
      const broken = m.mutate(legacy);
      expect(failing(await runConformance(broken, loadCorpus())), m.id).toEqual([]);
      expect(await diffPorts(legacy, broken, loadCorpus()), m.id).toEqual([]);
    }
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
    expect(portFacing.length).toBeGreaterThanOrEqual(300);
    expect(portFacing.filter((c) => c.ok).map((c) => c.name)).toEqual([]);
    expect(report.results.some((c) => /threw/i.test(c.detail))).toBe(true);
  });

  it('a malformed corpus yields failing cases, not a thrown runner', async () => {
    const report = await runConformance(legacy, {} as ConformanceCorpus);
    expect(report.totals.failed).toBeGreaterThan(0);
    expect(failing(report)).toContain('corpus/shape');
  });
});
