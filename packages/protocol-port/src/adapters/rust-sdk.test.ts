import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  PORT_ERROR_CODES,
  RUST_SDK_ADAPTER_CONTRACT,
  RUST_SDK_DECLARED_DIVERGENCES,
  SDK_ERROR_MAP,
  createLegacyTsPort,
  createRustSdkPort,
  type EnvelopeDraft,
  type ProtocolPort,
  type RustSdkError,
  type RustSdkWasmBindings,
} from '../index.ts';
import {
  COMMITTED_CORPUS_DIGEST,
  PORT_MUTANTS,
  diffPortsReport,
  runConformance,
  type ConformanceCorpus,
} from '../testing.ts';

const REPO_ROOT = resolve(import.meta.dirname, '../../../..');
const FIXTURES_DIR = resolve(REPO_ROOT, 'tests/fixtures/federation');
const INTEROP_FIXTURES_PATH = resolve(REPO_ROOT, 'protocol/conformance/interop/rust-sdk-protocol-port-fixtures.json');
const DIFFERENTIAL_VECTORS_PATH = resolve(REPO_ROOT, 'protocol/test-vectors/federation/envelope-differential.json');
const WASM_JS_WRAPPER_URL = pathToFileURL(resolve(REPO_ROOT, 'sdk/rust/wasm/js/index.mjs')).href;

async function loadWasmSdk(pkgDir: string): Promise<RustSdkWasmBindings> {
  const mod = (await import(WASM_JS_WRAPPER_URL)) as {
    loadNodeWasm(dir: string): Promise<RustSdkWasmBindings>;
  };
  return mod.loadNodeWasm(pkgDir);
}

function resolveWasmPkgDir(): string | null {
  const fromEnv = process.env['WASM_PKG_DIR'];
  if (typeof fromEnv !== 'string' || fromEnv.trim().length === 0) {
    return null;
  }
  const entry = resolve(fromEnv, 'classrupted_wasm.js');
  if (!existsSync(entry)) {
    throw new Error(`WASM_PKG_DIR is set to "${fromEnv}" but "${entry}" does not exist`);
  }
  return fromEnv;
}

const WASM_PKG_DIR = resolveWasmPkgDir();

function loadCorpus(): ConformanceCorpus {
  const read = (name: string): unknown => JSON.parse(readFileSync(resolve(FIXTURES_DIR, `${name}.json`), 'utf8'));
  return {
    rfc8785: read('rfc8785'),
    rfc8032: read('rfc8032'),
    envelopeGolden: read('envelope-golden'),
  } as ConformanceCorpus;
}

function makeStubBindings(overrides: Partial<RustSdkWasmBindings> = {}): RustSdkWasmBindings {
  const unimpl = (name: string): { ok: false; error: RustSdkError } => ({
    ok: false,
    error: { code: 'INTERNAL', reason: 'stub', message: `stub ${name}` },
  });
  return {
    sdkInfo: () => ({
      ok: true,
      value: {
        protocolVersion: 1,
        sdkVersion: '0.1.0',
        implementation: 'classrupted-rust-wasm',
        features: ['ed25519', 'matching', 'parser-api', 'nfc'],
      },
    }),
    canonicalizeJson: () => unimpl('canonicalizeJson'),
    sha256Base64url: () => unimpl('sha256Base64url'),
    didKeyEncode: () => unimpl('didKeyEncode'),
    didKeyDecode: () => unimpl('didKeyDecode'),
    didKeyDecodeStrict: () => unimpl('didKeyDecodeStrict'),
    cidOfEnvelope: () => unimpl('cidOfEnvelope'),
    signEnvelope: () => unimpl('signEnvelope'),
    verifyEnvelopeBytes: () => unimpl('verifyEnvelopeBytes'),
    verifyEnvelopeText: () => unimpl('verifyEnvelopeText'),
    ...overrides,
  };
}

const VALID_DRAFT: EnvelopeDraft = Object.freeze({
  v: 1,
  type: 'example/v1',
  author: 'did:key:z6MkehRgf7yJbgaGfYsdoAsKdBPE3dj2CYhowQdcjqSJgvVd',
  createdAt: '2026-11-04T10:00:00.000Z',
  seq: 1,
  prev: null,
  payload: { hello: 'world' },
  ext: { stream: 'pub' },
});

const SAMPLE_SEED = Uint8Array.from({ length: 32 }, (_, i) => i);

describe('rust-sdk adapter contract & fail-closed unit tests (no WASM binary required)', () => {
  it('exports frozen contract metadata, error map, and declared OD divergences', () => {
    expect(RUST_SDK_ADAPTER_CONTRACT).toEqual({
      id: 'rust-sdk-wasm',
      protocolVersion: 1,
      sdkPackage: 'classrupted-wasm',
      notSdkCompliance: false,
      preservesAlphaWire: true,
    });
    expect(Object.isFrozen(RUST_SDK_ADAPTER_CONTRACT)).toBe(true);
    expect(Object.isFrozen(SDK_ERROR_MAP)).toBe(true);
    expect(SDK_ERROR_MAP.length).toBeGreaterThanOrEqual(12);
    for (const row of SDK_ERROR_MAP) {
      expect(PORT_ERROR_CODES).toContain(row.port);
    }

    expect(Object.isFrozen(RUST_SDK_DECLARED_DIVERGENCES)).toBe(true);
    const ids = RUST_SDK_DECLARED_DIVERGENCES.map((d) => d.decisionId);
    expect(ids).toEqual(['OD-34', 'OD-29', 'OD-02', 'OD-30', 'OD-31']);
    const od34 = RUST_SDK_DECLARED_DIVERGENCES.find((d) => d.decisionId === 'OD-34');
    expect(od34?.affectedVectors).toHaveLength(9);
  });

  it('rejects missing or invalid bindings and invalid profile at construction time', () => {
    expect(() => createRustSdkPort(null as unknown as RustSdkWasmBindings)).toThrow(TypeError);
    expect(() => createRustSdkPort({} as unknown as RustSdkWasmBindings)).toThrow(TypeError);
    expect(() => createRustSdkPort(makeStubBindings(), { profile: 'invalid' as never })).toThrow(TypeError);
  });

  it('info() reads sdkInfo from bindings and falls back safely if sdkInfo throws', async () => {
    const port = createRustSdkPort(makeStubBindings());
    expect(await port.info()).toEqual({
      implementation: 'rust-sdk-wasm',
      protocolVersion: 1,
      sdkVersion: '0.1.0',
    });

    const brokenInfoPort = createRustSdkPort(
      makeStubBindings({
        sdkInfo: () => {
          throw new Error('wasm trapped');
        },
      }),
    );
    expect(await brokenInfoPort.info()).toEqual({
      implementation: 'rust-sdk-wasm',
      protocolVersion: 1,
      sdkVersion: null,
    });
  });

  it('fails closed to PORT_INTERNAL on unknown SDK error codes, malformed envelopes, or throws', async () => {
    const port = createRustSdkPort(
      makeStubBindings({
        verifyEnvelopeText: () => ({
          ok: false,
          error: { code: 'FUTURE_UNKNOWN_CODE', reason: 'novel', message: 'surprise' },
        }),
        verifyEnvelopeBytes: () => {
          throw new Error('simulated wasm trap');
        },
        sha256Base64url: () => 'not-an-envelope' as never,
        cidOfEnvelope: () => ({ ok: true, value: { cid: 123 as unknown as string } }),
      }),
    );

    const r1 = await port.verifyEnvelope('{}');
    expect(r1.ok === false && r1.error.code).toBe('PORT_INTERNAL');
    const r2 = await port.verifyEnvelope(new Uint8Array([0x7b, 0x7d]));
    expect(r2.ok === false && r2.error.code).toBe('PORT_INTERNAL');
    const r3 = await port.sha256Base64url(new Uint8Array(0));
    expect(r3.ok === false && r3.error.code).toBe('PORT_INTERNAL');
    const r4 = await port.cidOf({ v: 1 });
    expect(r4.ok === false && r4.error.code).toBe('PORT_INTERNAL');
  });

  it('maps SDK errors cleanly across wire/caller contexts and fails closed on non-VS03 validation errors', async () => {
    const mkErr = (error: RustSdkError): { ok: false; error: RustSdkError } => ({ ok: false, error });

    const verifyExt = createRustSdkPort(
      makeStubBindings({
        verifyEnvelopeText: () =>
          mkErr({
            code: 'VALIDATION_FAILED',
            reason: null,
            step: 'VS03',
            fields: [{ path: 'ext.crit', code: 'UNKNOWN_CRITICAL_EXT' }],
            message: 'unknown crit',
          }),
      }),
    );
    const vr = await verifyExt.verifyEnvelope('{}');
    expect(vr.ok === false && vr.error.code).toBe('PORT_EXT_REJECTED');

    const verifyBadOpts = createRustSdkPort(
      makeStubBindings({
        verifyEnvelopeText: () =>
          mkErr({
            code: 'VALIDATION_FAILED',
            reason: 'invalid_options_json',
            message: 'bad opts',
          }),
      }),
    );
    const vbo = await verifyBadOpts.verifyEnvelope('{}');
    expect(vbo.ok === false && vbo.error.code).toBe('PORT_INTERNAL');

    const signExt = createRustSdkPort(
      makeStubBindings({
        signEnvelope: () =>
          mkErr({
            code: 'VALIDATION_FAILED',
            reason: 'invalid_ext',
            message: 'draft.ext must be an object',
          }),
      }),
    );
    const sr = await signExt.signEnvelope(VALID_DRAFT, SAMPLE_SEED);
    expect(sr.ok === false && sr.error.code).toBe('PORT_INVALID_INPUT');

    const signOversize = createRustSdkPort(
      makeStubBindings({
        signEnvelope: () =>
          mkErr({
            code: 'FEDERATION_ENVELOPE_NOT_CANONICALIZABLE',
            reason: null,
            message: 'FEDERATION_ENVELOPE_NOT_CANONICALIZABLE [size]',
          }),
      }),
    );
    const so = await signOversize.signEnvelope(VALID_DRAFT, SAMPLE_SEED);
    expect(so.ok === false && so.error.code).toBe('PORT_LIMIT_EXCEEDED');

    const badDidEncode = createRustSdkPort(
      makeStubBindings({
        didKeyEncode: () =>
          mkErr({
            code: 'FED_SIGNATURE_INVALID',
            reason: 'invalid_length',
            message: 'expected 32 bytes',
          }),
      }),
    );
    const bde = await badDidEncode.didKeyEncode(new Uint8Array(31));
    expect(bde.ok === false && bde.error.code).toBe('PORT_DID_UNSUPPORTED');
  });

  it('never aliases didKeyDecode output buffers and never mutates caller drafts or runs getters (TOCTOU)', async () => {
    const sharedBuf = new Uint8Array(32).fill(0xab);
    let capturedDraftJson = '';
    const port = createRustSdkPort(
      makeStubBindings({
        didKeyDecode: () => ({
          ok: true,
          value: {
            publicKey: sharedBuf,
            publicKeyHex: 'ab'.repeat(32),
            publicKeyBase64url: 'q6urq6urq6urq6urq6urq6urq6urq6urq6urq6urq6s',
          },
        }),
        signEnvelope: (draftJson) => {
          capturedDraftJson = typeof draftJson === 'string' ? draftJson : JSON.stringify(draftJson);
          return {
            ok: true,
            value: {
              canonical: JSON.stringify({
                ...VALID_DRAFT,
                payload: { a: 1 },
                cid: `sha256-${'A'.repeat(43)}`,
                sig: 'A'.repeat(86),
              }),
              cid: `sha256-${'A'.repeat(43)}`,
              sig: 'A'.repeat(86),
            },
          };
        },
      }),
    );

    const d1 = await port.didKeyDecode('did:key:zMock');
    const d2 = await port.didKeyDecode('did:key:zMock');
    expect(d1.ok && d2.ok).toBe(true);
    if (d1.ok && d2.ok) {
      expect(d1.value).not.toBe(d2.value);
      expect(d1.value.buffer).not.toBe(d2.value.buffer);
      d1.value.fill(0);
      expect(d2.value[0]).toBe(0xab);
    }

    let ownKeysCalls = 0;
    let getCalls = 0;
    const shiftyPayload = new Proxy(
      { a: 1 },
      {
        ownKeys: () => {
          ownKeysCalls++;
          return ownKeysCalls === 1 ? ['a'] : ['a', 'evil'];
        },
        getOwnPropertyDescriptor: (_t, k) => ({
          value: k === 'evil' ? 666 : 1,
          enumerable: true,
          configurable: true,
          writable: true,
        }),
        get: (t, k) => {
          getCalls++;
          return (t as Record<PropertyKey, unknown>)[k];
        },
      },
    );
    const signed = await port.signEnvelope({ ...VALID_DRAFT, payload: shiftyPayload }, SAMPLE_SEED);
    expect(signed.ok).toBe(true);
    expect(ownKeysCalls).toBe(1);
    expect(getCalls).toBe(0);
    expect(capturedDraftJson).not.toContain('evil');
    if (signed.ok) {
      expect(Object.isFrozen(signed.value)).toBe(true);
      expect(Object.isFrozen(signed.value.payload)).toBe(true);
    }
  });

  it('rejects verified result with missing, non-object, or inconsistent canonical field as PORT_INTERNAL', async () => {
    const cid = `sha256-${'A'.repeat(43)}`;
    const badArray = createRustSdkPort(
      makeStubBindings({
        verifyEnvelopeText: () => ({
          ok: true,
          value: {
            cid,
            author: VALID_DRAFT.author,
            signerKey: VALID_DRAFT.author,
            payload: 'present',
            createdAtMs: 0,
            createdAtStatus: 'not_checked',
            skewDeltaMs: null,
            notChecked: [],
            canonical: '[]',
          },
        }),
      }),
    );
    expect((await badArray.verifyEnvelope('{}')).ok === false && ((await badArray.verifyEnvelope('{}')) as { ok: false; error: { code: string } }).error.code).toBe('PORT_INTERNAL');

    const mismatchVerify = createRustSdkPort(
      makeStubBindings({
        verifyEnvelopeText: () => ({
          ok: true,
          value: {
            cid,
            author: VALID_DRAFT.author,
            signerKey: VALID_DRAFT.author,
            payload: 'present',
            createdAtMs: 0,
            createdAtStatus: 'not_checked',
            skewDeltaMs: null,
            notChecked: [],
            canonical: JSON.stringify({ cid: `sha256-${'B'.repeat(43)}`, author: VALID_DRAFT.author, sig: 'A'.repeat(86) }),
          },
        }),
      }),
    );
    const mv = await mismatchVerify.verifyEnvelope('{}');
    expect(mv.ok === false && mv.error.code).toBe('PORT_INTERNAL');

    const mismatchSign = createRustSdkPort(
      makeStubBindings({
        signEnvelope: () => ({
          ok: true,
          value: {
            cid,
            sig: 'A'.repeat(86),
            canonical: JSON.stringify({ cid: `sha256-${'B'.repeat(43)}`, sig: 'A'.repeat(86) }),
          },
        }),
      }),
    );
    const ms = await mismatchSign.signEnvelope(VALID_DRAFT, SAMPLE_SEED);
    expect(ms.ok === false && ms.error.code).toBe('PORT_INTERNAL');
  });

  it('filters unpaired UTF-16 surrogates from understoodExt before crossing WASM', async () => {
    let seenUnderstood: readonly string[] | undefined;
    const cid = `sha256-${'A'.repeat(43)}`;
    const port = createRustSdkPort(
      makeStubBindings({
        verifyEnvelopeText: (_raw, opts) => {
          seenUnderstood = typeof opts === 'object' && opts !== null ? opts.understoodExt : undefined;
          return {
            ok: true,
            value: {
              cid,
              author: VALID_DRAFT.author,
              signerKey: VALID_DRAFT.author,
              payload: 'present',
              createdAtMs: 0,
              createdAtStatus: 'not_checked',
              skewDeltaMs: null,
              notChecked: [],
              canonical: JSON.stringify({ ...VALID_DRAFT, cid, sig: 'A'.repeat(86) }),
            },
          };
        },
      }),
    );
    const res = await port.verifyEnvelope('{}', { understoodExt: ['okExt', '\uD800bad', 'alsoOk'] });
    expect(res.ok).toBe(true);
    expect(seenUnderstood).toEqual(['okExt', 'alsoOk']);
  });

  it('extension operations fail closed on absent bindings, unmapped tombstone errors, malformed values, and lone-surrogate inputs', async () => {
    const barePort = createRustSdkPort(makeStubBindings());
    const validTombstone = {
      type: 'classrup.federation.tombstone/v1',
      author: 'did:a',
      signerKey: 'did:a',
      targetAuthor: 'did:a',
      receiver: 'vault' as const,
    };
    const u1 = await barePort.tombstoneEffect(validTombstone);
    expect(u1.ok === false && u1.error.code).toBe('PORT_UNSUPPORTED');
    const u2 = await barePort.checkRecordTime({ createdAtMs: 0, nowMs: 0 });
    expect(u2.ok === false && u2.error.code).toBe('PORT_UNSUPPORTED');
    const u3 = await barePort.recordSupersedes({
      newer: { author: 'did:a', signerKey: 'did:a', stream: 'pub', seq: 2 },
      older: { author: 'did:a', signerKey: 'did:a', stream: 'pub', seq: 1 },
    });
    expect(u3.ok === false && u3.error.code).toBe('PORT_UNSUPPORTED');

    const badRespPort = createRustSdkPort(
      makeStubBindings({
        tombstoneEffect: () => ({ ok: true, value: { error: 'FUTURE_UNKNOWN_TOMBSTONE_ERROR' } }),
        checkRecordTime: () => ({ ok: true, value: { valid: 'yes' } }),
        recordSupersedes: () => ({ ok: true, value: {} }),
        chainVerify: () => ({
          ok: false,
          error: { code: 'CODEC_REJECTED', reason: 'lone_surrogate', message: 'lone surrogate' },
        }),
      }),
    );
    const tBadErr = await badRespPort.tombstoneEffect(validTombstone);
    expect(tBadErr.ok === false && tBadErr.error.code).toBe('PORT_INTERNAL');
    const crBad = await badRespPort.checkRecordTime({ createdAtMs: 0, nowMs: 0 });
    expect(crBad.ok === false && crBad.error.code).toBe('PORT_INTERNAL');
    const rsBad = await badRespPort.recordSupersedes({
      newer: { author: 'did:a', signerKey: 'did:a', stream: 'pub', seq: 2 },
      older: { author: 'did:a', signerKey: 'did:a', stream: 'pub', seq: 1 },
    });
    expect(rsBad.ok === false && rsBad.error.code).toBe('PORT_INTERNAL');

    const badEffectPort = createRustSdkPort(
      makeStubBindings({
        tombstoneEffect: () => ({ ok: true, value: { effect: 'unknown_effect' } }),
      }),
    );
    const tBadEffect = await badEffectPort.tombstoneEffect(validTombstone);
    expect(tBadEffect.ok === false && tBadEffect.error.code).toBe('PORT_INTERNAL');

    const loneSurrogateChain = await badRespPort.chainVerify({
      links: [{ cid: 'sha256-a', author: 'did:\uD800', signerKey: 'did:a', stream: 'pub', seq: 1, prev: null }],
    });
    expect(loneSurrogateChain.ok === false && loneSurrogateChain.error.code).toBe('PORT_INVALID_INPUT');
  });

  it('wasm JS wrappers (index.mjs, relay.mjs, builders.mjs) fail closed on malformed bindings, invalid options, and unsafe bounds', async () => {
    const indexMod = (await import(WASM_JS_WRAPPER_URL)) as {
      createClassRuptedWasm(raw: Record<string, unknown>): {
        base64urlDecode(text: string, maxBytes: number): { ok: boolean; error?: { code: string; reason: string } };
        didKeyDecode(did: string): { ok: boolean; error?: { code: string; reason: string } };
        ed25519PublicKey(seed: Uint8Array): { ok: boolean; error?: { code: string; reason: string } };
        ed25519Sign(seed: Uint8Array, msg: Uint8Array): { ok: boolean; error?: { code: string; reason: string } };
      };
    };
    const brokenRaw = {
      sdk_info: () => JSON.stringify({ ok: true, value: {} }),
      base64url_decode: () => JSON.stringify({ ok: true, value: {} }),
      did_key_decode: () => JSON.stringify({ ok: true, value: null }),
      ed25519_public_key: () => JSON.stringify({ ok: true, value: { publicKey: 'not-an-array' } }),
      ed25519_sign: () => JSON.stringify({ ok: true, value: {} }),
    };
    const wrapped = indexMod.createClassRuptedWasm(brokenRaw);
    expect(wrapped.base64urlDecode('AA', 16)).toMatchObject({ ok: false, error: { code: 'INTERNAL', reason: 'malformed_wasm_envelope' } });
    expect(wrapped.didKeyDecode('did:key:z1')).toMatchObject({ ok: false, error: { code: 'INTERNAL', reason: 'malformed_wasm_envelope' } });
    expect(wrapped.ed25519PublicKey(SAMPLE_SEED)).toMatchObject({ ok: false, error: { code: 'INTERNAL', reason: 'malformed_wasm_envelope' } });
    expect(wrapped.ed25519Sign(SAMPLE_SEED, new Uint8Array(0))).toMatchObject({ ok: false, error: { code: 'INTERNAL', reason: 'malformed_wasm_envelope' } });

    const relayUrl = pathToFileURL(resolve(REPO_ROOT, 'sdk/rust/wasm/js/relay.mjs')).href;
    const relayMod = (await import(relayUrl)) as {
      sendRelayBatch(url: unknown, batch: unknown, options?: unknown): Promise<{ ok: boolean; attempts: number; error?: { kind: string } }>;
    };
    const validBatch = { body: '{"batchId":"b","envelopes":[{}]}', signatureInput: 'i', signature: 's', contentDigest: 'd' };
    const noopFetch = async () => Response.json({ batchId: 'b', relayId: 'r', replayed: false, results: [{ index: 0, cid: 'c', status: 'accepted' }] });
    expect(await relayMod.sendRelayBatch('https://r.example/fed/v1/inbox', validBatch, null)).toMatchObject({ ok: false, attempts: 0, error: { kind: 'invalid_argument' } });
    expect(await relayMod.sendRelayBatch('', validBatch, { fetch: noopFetch })).toMatchObject({ ok: false, attempts: 0, error: { kind: 'invalid_argument' } });
    expect(await relayMod.sendRelayBatch('https://r.example/fed/v1/inbox', validBatch, { fetch: noopFetch, timeoutMs: Number.POSITIVE_INFINITY })).toMatchObject({ ok: false, attempts: 0, error: { kind: 'invalid_argument' } });
    expect(await relayMod.sendRelayBatch('https://r.example/fed/v1/inbox', validBatch, { fetch: noopFetch, retryDelayMs: Number.NaN })).toMatchObject({ ok: false, attempts: 0, error: { kind: 'invalid_argument' } });
    expect(await relayMod.sendRelayBatch('https://r.example/fed/v1/inbox', validBatch, { fetch: noopFetch, maxRetryDelayMs: -1 })).toMatchObject({ ok: false, attempts: 0, error: { kind: 'invalid_argument' } });
    const badIndexReply = await relayMod.sendRelayBatch('https://r.example/fed/v1/inbox', validBatch, {
      fetch: async () => Response.json({ batchId: 'b', relayId: 'r', replayed: false, results: [{ index: 99, cid: 'c', status: 'accepted' }] }),
      maxAttempts: 1,
    });
    expect(badIndexReply).toMatchObject({ ok: false, attempts: 1, error: { kind: 'unexpected_response' } });

    const buildersUrl = pathToFileURL(resolve(REPO_ROOT, 'sdk/rust/wasm/js/builders.mjs')).href;
    const buildersMod = (await import(buildersUrl)) as {
      buildTombstone(input: unknown, options?: unknown): { ok: boolean; error?: { code: string; issues: { path: string; reason: string }[] } };
    };
    const baseTomb = {
      author: VALID_DRAFT.author,
      previous: null,
      createdAt: '2026-11-04T10:00:00.000Z',
      target: 'listing-1',
      reason: 'withdrawn',
    };
    // Invalid options.now must fail closed instead of bypassing record-time checks
    const nanNow = buildersMod.buildTombstone(baseTomb, { now: Number.NaN });
    expect(nanNow.ok).toBe(false);
    expect(nanNow.error?.issues.some((i) => i.path === 'options.now')).toBe(true);
    // createdAt: null must be rejected instead of silently defaulting to publicHour(now)
    const nullCreated = buildersMod.buildTombstone({ ...baseTomb, createdAt: null }, { now: Date.parse('2026-11-04T10:00:00.000Z') });
    expect(nullCreated.ok).toBe(false);
    expect(nullCreated.error?.issues.some((i) => i.path === 'createdAt' && i.reason === 'invalid_time')).toBe(true);
    // previous.seq at MAX_SAFE_INTEGER must be rejected so next seq never overflows safe integer range
    const maxSeq = buildersMod.buildTombstone(
      { ...baseTomb, previous: { seq: Number.MAX_SAFE_INTEGER, cid: `sha256-${'A'.repeat(43)}` } },
      { now: Date.parse('2026-11-04T10:00:00.000Z') },
    );
    expect(maxSeq.ok).toBe(false);
    expect(maxSeq.error?.issues.some((i) => i.path === 'previous.seq')).toBe(true);
  });
});

interface InteropFixtures {
  readonly schemaVersion: number;
  readonly synthetic: boolean;
  readonly jcs: readonly {
    readonly id: string;
    readonly inputJson: string;
    readonly expectedCanonical: string;
    readonly expectedUtf8Hex: string;
  }[];
  readonly sha256Base64url: readonly {
    readonly id: string;
    readonly inputUtf8: string;
    readonly inputBytes: readonly number[];
    readonly expectedBase64url: string;
  }[];
  readonly didKey: readonly {
    readonly id: string;
    readonly did: string;
    readonly publicKeyBytes: readonly number[];
    readonly publicKeyBase64url: string;
  }[];
  readonly envelopes: readonly {
    readonly id: string;
    readonly seedBytes: readonly number[];
    readonly draft: EnvelopeDraft;
    readonly expectedCid: string;
    readonly expectedSig: string;
    readonly expectedSignerKey: string;
    readonly expectedSignerIsAuthor: boolean;
    readonly expectedCanonical: string;
    readonly expectedCanonicalUtf8Hex: string;
  }[];
  readonly rejections: readonly {
    readonly id: string;
    readonly wire: string;
    readonly expectedPortError: string;
    readonly expectedRustSdkCode: string;
  }[];
  readonly declaredDivergences: {
    readonly od34TopLevelProto: {
      readonly decisionId: string;
      readonly vectorCount: number;
      readonly vectors: readonly {
        readonly vectorId: string;
        readonly rustSdkDefaultExpect: { readonly ok: boolean; readonly error_code?: string; readonly cid?: string };
        readonly protocolPortExpect: {
          readonly ok: boolean;
          readonly portErrorCode: string;
          readonly tsAndOptInWasmErrorCode: string;
          readonly reason: string;
        };
      }[];
    };
  };
}

describe.runIf(WASM_PKG_DIR !== null)('rust-sdk live WASM conformance, differential proof & interop', () => {
  const corpus = loadCorpus();
  let wasmSdkPromise: Promise<RustSdkWasmBindings> | undefined;
  const getWasmSdk = (): Promise<RustSdkWasmBindings> => (wasmSdkPromise ??= loadWasmSdk(WASM_PKG_DIR as string));
  const getPort = async (): Promise<ProtocolPort> => createRustSdkPort(await getWasmSdk());

  it('passes runConformance() 100% with 0 failures against the committed corpus digest', async () => {
    const port = await getPort();
    const report = await runConformance(port, corpus, { expectedCorpusDigest: COMMITTED_CORPUS_DIGEST });
    const failures = report.results.filter((r) => !r.ok);
    expect(failures, failures.map((f) => `${f.name}: ${f.detail}`).join('\n')).toEqual([]);
    expect(report.implementation).toBe('rust-sdk-wasm');
    expect(report.sdkVersion).toBe('0.1.0');
    expect(report.corpusDigest).toBe(COMMITTED_CORPUS_DIGEST);
    expect(report.totals.failed).toBe(0);
    expect(report.totals.total).toBeGreaterThanOrEqual(318);
  });

  it('passes diffPorts(createLegacyTsPort(), rustSdkPort, corpus) with 0 diffs across all comparisons', async () => {
    const legacy = createLegacyTsPort();
    const rustPort = await getPort();
    const report = await diffPortsReport(legacy, rustPort, corpus);
    expect(report.mismatches, JSON.stringify(report.mismatches, null, 2)).toEqual([]);
    expect(report.compared).toBeGreaterThanOrEqual(319);
  });

  it('matches every exact-byte compatibility fixture in rust-sdk-protocol-port-fixtures.json identically to legacy-ts', async () => {
    const fixtures = JSON.parse(readFileSync(INTEROP_FIXTURES_PATH, 'utf8')) as InteropFixtures;
    expect(fixtures.synthetic).toBe(true);
    const rustPort = await getPort();
    const legacyPort = createLegacyTsPort();
    const toHex = (u8: Uint8Array): string => Array.from(u8, (b) => b.toString(16).padStart(2, '0')).join('');

    for (const c of fixtures.jcs) {
      const value = JSON.parse(c.inputJson) as unknown;
      const rRust = await rustPort.canonicalize(value);
      const rLegacy = await legacyPort.canonicalize(value);
      expect(rRust.ok && rLegacy.ok, c.id).toBe(true);
      if (rRust.ok && rLegacy.ok) {
        expect(toHex(rRust.value), c.id).toBe(c.expectedUtf8Hex);
        expect(toHex(rLegacy.value), c.id).toBe(c.expectedUtf8Hex);
      }
    }

    for (const c of fixtures.sha256Base64url) {
      const bytes = Uint8Array.from(c.inputBytes);
      const rRust = await rustPort.sha256Base64url(bytes);
      const rLegacy = await legacyPort.sha256Base64url(bytes);
      expect(rRust, c.id).toEqual({ ok: true, value: c.expectedBase64url });
      expect(rLegacy, c.id).toEqual({ ok: true, value: c.expectedBase64url });
    }

    for (const c of fixtures.didKey) {
      const pk = Uint8Array.from(c.publicKeyBytes);
      const encRust = await rustPort.didKeyEncode(pk);
      const decRust = await rustPort.didKeyDecode(c.did);
      expect(encRust, c.id).toEqual({ ok: true, value: c.did });
      expect(decRust.ok, c.id).toBe(true);
      if (decRust.ok) expect(Array.from(decRust.value), c.id).toEqual(c.publicKeyBytes);
    }

    for (const c of fixtures.envelopes) {
      const seed = Uint8Array.from(c.seedBytes);
      const cidRust = await rustPort.cidOf(c.draft);
      expect(cidRust, c.id).toEqual({ ok: true, value: c.expectedCid });

      const signedRust = await rustPort.signEnvelope(c.draft, seed);
      const signedLegacy = await legacyPort.signEnvelope(c.draft, seed);
      expect(signedRust.ok && signedLegacy.ok, c.id).toBe(true);
      if (signedRust.ok && signedLegacy.ok) {
        expect(signedRust.value.cid, c.id).toBe(c.expectedCid);
        expect(signedRust.value.sig, c.id).toBe(c.expectedSig);
        expect(signedRust.value, c.id).toEqual(signedLegacy.value);
        const canonBytes = await rustPort.canonicalize(signedRust.value);
        expect(canonBytes.ok, c.id).toBe(true);
        if (canonBytes.ok) expect(toHex(canonBytes.value), c.id).toBe(c.expectedCanonicalUtf8Hex);
      }

      const verRust = await rustPort.verifyEnvelope(c.expectedCanonical);
      const verLegacy = await legacyPort.verifyEnvelope(c.expectedCanonical);
      expect(verRust.ok && verLegacy.ok, c.id).toBe(true);
      if (verRust.ok && verLegacy.ok) {
        expect(verRust.value.cid, c.id).toBe(c.expectedCid);
        expect(verRust.value.signerKey, c.id).toBe(c.expectedSignerKey);
        expect(verRust.value.signerIsAuthor, c.id).toBe(c.expectedSignerIsAuthor);
        expect(verRust.value, c.id).toEqual(verLegacy.value);
      }
    }

    for (const c of fixtures.rejections) {
      const rRust = await rustPort.verifyEnvelope(c.wire);
      const rLegacy = await legacyPort.verifyEnvelope(c.wire);
      expect(rRust.ok, c.id).toBe(false);
      expect(rLegacy.ok, c.id).toBe(false);
      if (!rRust.ok && !rLegacy.ok) {
        expect(rRust.error.code, c.id).toBe(c.expectedPortError);
        expect(rLegacy.error.code, c.id).toBe(c.expectedPortError);
      }
    }
  });

  it('honestly verifies all 9 OD-34 proto-top-level-* vectors: raw WASM default vs createRustSdkPort opt-in', async () => {
    const wasmSdk = await getWasmSdk();
    const rustPort = createRustSdkPort(wasmSdk);
    const legacyPort = createLegacyTsPort();
    const fixtures = JSON.parse(readFileSync(INTEROP_FIXTURES_PATH, 'utf8')) as InteropFixtures;
    const diffDoc = JSON.parse(readFileSync(DIFFERENTIAL_VECTORS_PATH, 'utf8')) as {
      non_reproducible: { id: string; envelope_json: string; now: number }[];
    };
    const byId = new Map(diffDoc.non_reproducible.map((c) => [c.id, c]));

    const od34 = fixtures.declaredDivergences.od34TopLevelProto;
    expect(od34.vectorCount).toBe(9);
    expect(od34.vectors).toHaveLength(9);

    for (const entry of od34.vectors) {
      const vec = byId.get(entry.vectorId);
      expect(vec, entry.vectorId).toBeDefined();
      if (!vec) continue;

      // 1. Raw classrupted-wasm default (rejectReservedProto omitted / false): preserves classrupted-core OD-34 behavior.
      const rawDefault = wasmSdk.verifyEnvelopeText(vec.envelope_json, { nowMs: vec.now, profile: 'compat' });
      expect(rawDefault.ok, `raw default ${entry.vectorId}`).toBe(entry.rustSdkDefaultExpect.ok);
      if (entry.rustSdkDefaultExpect.ok) {
        if (rawDefault.ok) expect(rawDefault.value.cid, entry.vectorId).toBe(entry.rustSdkDefaultExpect.cid);
      } else {
        if (!rawDefault.ok) expect(rawDefault.error.code, entry.vectorId).toBe(entry.rustSdkDefaultExpect.error_code);
      }

      // 2. createRustSdkPort opts into rejectReservedProto: true -> matches legacy-ts & ProtocolPort (PORT_ENVELOPE_INVALID).
      const portRust = await rustPort.verifyEnvelope(vec.envelope_json);
      const portLegacy = await legacyPort.verifyEnvelope(vec.envelope_json);
      expect(portRust.ok, `port rust ${entry.vectorId}`).toBe(false);
      expect(portLegacy.ok, `port legacy ${entry.vectorId}`).toBe(false);
      if (!portRust.ok && !portLegacy.ok) {
        expect(portRust.error.code, entry.vectorId).toBe(entry.protocolPortExpect.portErrorCode);
        expect(portLegacy.error.code, entry.vectorId).toBe(entry.protocolPortExpect.portErrorCode);
      }
    }
  });

  it('supports opt-in strictDidKeys and portable profile without altering default ProtocolPort parity', async () => {
    const wasmSdk = await getWasmSdk();
    const strictPort = createRustSdkPort(wasmSdk, { profile: 'portable', strictDidKeys: true });
    // Identity small-order key encoded as did:key: rejected at didKeyDecode under strictDidKeys: true.
    const identityDidRes = wasmSdk.didKeyEncode(Uint8Array.from([1, ...new Array<number>(31).fill(0)]));
    expect(identityDidRes.ok).toBe(true);
    if (!identityDidRes.ok) return;
    const strictDecode = await strictPort.didKeyDecode(identityDidRes.value.did);
    expect(strictDecode.ok === false && strictDecode.error.code).toBe('PORT_DID_UNSUPPORTED');

    const defaultPort = createRustSdkPort(wasmSdk);
    const compatDecode = await defaultPort.didKeyDecode(identityDidRes.value.did);
    expect(compatDecode.ok).toBe(true);
  });

  it('mutation smoke check: conformance catches representative PORT_MUTANTS on top of rustSdkPort', async () => {
    const rustPort = await getPort();
    const selectedMutants = PORT_MUTANTS.filter((m) =>
      [
        'verify-nonstrict-textbook',
        'verify-no-scalar-bound-check',
        'verify-no-torsion-check',
        'verify-signer-is-author-always-true',
        'sign-result-not-frozen',
      ].includes(m.id),
    );
    expect(selectedMutants).toHaveLength(5);
    for (const m of selectedMutants) {
      const report = await runConformance(m.mutate(rustPort), corpus, { only: m.detectedBy });
      expect(report.totals.failed, `mutant ${m.id} must be caught`).toBeGreaterThan(0);
    }
  });
});
