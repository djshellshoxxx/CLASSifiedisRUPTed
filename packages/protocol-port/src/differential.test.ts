import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  PORT_MUTANTS,
  createLegacyTsPort,
  diffPorts,
  diffPortsReport,
  type ConformanceCorpus,
  type ProtocolPort,
} from './index.ts';

const FIXTURES = join(import.meta.dirname, '..', '..', '..', 'tests', 'fixtures', 'federation');
const readJson = (name: string): unknown => JSON.parse(readFileSync(join(FIXTURES, `${name}.json`), 'utf8'));
const loadCorpus = (): ConformanceCorpus =>
  ({ rfc8785: readJson('rfc8785'), rfc8032: readJson('rfc8032'), envelopeGolden: readJson('envelope-golden') }) as ConformanceCorpus;

const legacy = createLegacyTsPort();

describe('diffPorts(legacy, legacy)', () => {
  it('has 0 mismatches over a non-trivial comparison set', async () => {
    const report = await diffPortsReport(legacy, createLegacyTsPort(), loadCorpus());
    expect(report.mismatches).toEqual([]);
    expect(report.compared).toBeGreaterThanOrEqual(200);
    expect(await diffPorts(legacy, legacy, loadCorpus())).toEqual([]);
  });

  it('covers canonicalize, sha256, did, cid, sign and verify operations', async () => {
    const report = await diffPortsReport(legacy, legacy, loadCorpus());
    expect([...report.operations].sort()).toEqual(
      ['canonicalize', 'cidOf', 'didKeyDecode', 'didKeyEncode', 'sha256Base64url', 'signEnvelope', 'verifyEnvelope'].sort(),
    );
  });
});

describe('diffPorts detects divergence', () => {
  for (const mutant of PORT_MUTANTS.filter((m) => m.visibleToDiff)) {
    it(`legacy vs mutant ${mutant.id} reports mismatches in both directions`, async () => {
      const broken = mutant.mutate(legacy);
      const ab = await diffPorts(legacy, broken, loadCorpus());
      const ba = await diffPorts(broken, legacy, loadCorpus());
      expect(ab.length).toBeGreaterThan(0);
      expect(ba.length).toBeGreaterThan(0);
      for (const m of ab) {
        expect(m.op.length).toBeGreaterThan(0);
        expect(m.input.length).toBeGreaterThan(0);
        expect(m.reason.length).toBeGreaterThan(0);
      }
    });
  }

  it('limitation, stated: diffPorts compares outputs only, so input-mutation mutants are conformance-only', async () => {
    const sideEffect = PORT_MUTANTS.filter((m) => !m.visibleToDiff);
    expect(sideEffect.map((m) => m.id).sort()).toEqual(
      [
        'canonicalize-returns-shared-buffer',
        'did-decode-returns-shared-buffer',
        'did-encode-mutates-public-key',
        'sign-aliases-draft-payload',
        'sign-freezes-caller-input',
        'sign-mutates-secret-key',
        'verify-mutates-input-bytes',
      ].sort(),
    );
    for (const m of sideEffect) expect(await diffPorts(legacy, m.mutate(legacy), loadCorpus()), m.id).toEqual([]);
  });

  it('compares error CODE, not message: different message => 0 diffs; different code => diff', async () => {
    const relabelled: ProtocolPort = {
      ...legacy,
      verifyEnvelope: async (raw, opts) => {
        const r = await legacy.verifyEnvelope(raw, opts);
        return r.ok ? r : { ok: false, error: { ...r.error, message: 'totally different words' } };
      },
    };
    expect(await diffPorts(legacy, relabelled, loadCorpus())).toEqual([]);

    const recoded: ProtocolPort = {
      ...legacy,
      verifyEnvelope: async (raw, opts) => {
        const r = await legacy.verifyEnvelope(raw, opts);
        return r.ok || r.error.code !== 'PORT_CID_MISMATCH' ? r : { ok: false, error: { ...r.error, code: 'PORT_INTERNAL' } };
      },
    };
    const diffs = await diffPorts(legacy, recoded, loadCorpus());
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
    const diffs = await diffPorts(legacy, flipped, loadCorpus());
    expect(diffs.some((d) => d.op === 'canonicalize')).toBe(true);
  });

  it('a throw on one side and a value on the other is a mismatch, not a crash', async () => {
    const thrower: ProtocolPort = {
      ...legacy,
      didKeyDecode: async () => {
        throw new Error('wasm trap');
      },
    };
    const diffs = await diffPorts(legacy, thrower, loadCorpus());
    expect(diffs.some((d) => d.op === 'didKeyDecode' && /threw/i.test(d.reason))).toBe(true);
  });

  it('does not compare info(): implementation and sdkVersion are expected to differ', async () => {
    const sdkLike: ProtocolPort = { ...legacy, info: async () => ({ implementation: 'rust-sdk-wasm', protocolVersion: 1, sdkVersion: '0.1.0' }) };
    expect(await diffPorts(legacy, sdkLike, loadCorpus())).toEqual([]);
  });
});
