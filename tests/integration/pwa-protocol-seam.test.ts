// W4-PORT seam tests. apps/pwa/src/protocol.ts is the live binding (hex-CID wire, no port); apps/pwa/src/protocol-port-wire.ts
// is the adapter seam and the port wire. Proves: the default adapter is the TEMPORARY legacy-ts (never presented as SDK), the
// adapter is injectable, an injected adapter changes behaviour on the port wire and does not on the live wire. Callers and the
// bundle are covered by pwa-protocol-callers.test.ts and pwa-protocol-bundle.test.ts. Synthetic data only.
import { describe, expect, it, vi } from 'vitest';
import { sha256Hex } from '../../packages/kernel/src/index.ts';
import { didFromPublicKey, ed25519GetPublicKey, ed25519Sign, encodeBase64url } from '../../packages/security/src/index.ts';
import { strictCanonicalJson, verifyEnvelope } from '../../packages/federation/src/index.ts';
import {
  PORT_ERROR_CODES,
  TEMPORARY_ADAPTER,
  createLegacyTsPort,
  portErr,
  portOk,
  type PortErrorCode,
  type PortResult,
  type PortVerifiedEnvelope,
  type ProtocolPort,
  type SignedEnvelope,
} from '../../packages/protocol-port/src/index.ts';
import { PORT_MUTANTS } from '../../packages/protocol-port/src/testing.ts';
import { appProtocol } from '../../apps/pwa/src/protocol.ts';
import { createAppProtocol, createAppProtocolPort } from '../../apps/pwa/src/protocol-port-wire.ts';

const NOW_ISO = '2026-11-09T12:00:00.000Z';
const NOW = Date.parse(NOW_ISO);
const secretKey = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const did = didFromPublicKey(ed25519GetPublicKey(secretKey));
const fields = { v: 1, author: did, type: 'classrup.test.seam/v1', createdAt: NOW_ISO, seq: 1, prev: null, payload: { note: 'synthetic' }, ext: {} } as const;
const real = createLegacyTsPort();

const unwrap = <T>(r: PortResult<T>): T => {
  if (!r.ok) throw new Error(`setup: ${r.error.code}`);
  return r.value;
};
async function protocolEnvelope(): Promise<Record<string, unknown>> {
  const cid = unwrap(await real.cidOf(fields));
  const unsigned = { ...structuredClone(fields), cid };
  return { ...unsigned, sig: encodeBase64url(ed25519Sign(unwrap(await real.canonicalize(unsigned)), secretKey)) };
}
async function alphaEnvelope(): Promise<Record<string, unknown>> {
  const cid = `sha256-${await sha256Hex(strictCanonicalJson(fields))}`;
  const unsigned = { ...structuredClone(fields), cid };
  return { ...unsigned, sig: encodeBase64url(ed25519Sign(new TextEncoder().encode(strictCanonicalJson(unsigned)), secretKey)) };
}
const settle = async (p: Promise<unknown>) => p.then(() => 'accepted', (e: unknown) => (e instanceof Error ? e.message : 'non-error'));

/** A port that records every call; unscripted methods delegate to `base` (the real legacy-ts adapter, or one deliberately broken PORT_MUTANT). */
function scripted(overrides: Partial<ProtocolPort>, base: ProtocolPort = real): { port: ProtocolPort; calls: string[] } {
  const calls: string[] = [];
  const spy = (name: keyof ProtocolPort) => (...args: unknown[]) => {
    calls.push(name);
    const override = overrides[name] as ((...a: unknown[]) => unknown) | undefined;
    return (override ?? (base[name] as (...a: unknown[]) => unknown).bind(base))(...args);
  };
  const port = {
    info: spy('info'), canonicalize: spy('canonicalize'), sha256Base64url: spy('sha256Base64url'), cidOf: spy('cidOf'),
    didKeyEncode: spy('didKeyEncode'), didKeyDecode: spy('didKeyDecode'), signEnvelope: spy('signEnvelope'), verifyEnvelope: spy('verifyEnvelope'),
  } as ProtocolPort;
  return { port, calls };
}

/** One of the port package's deliberately broken adapters (`@classrup/protocol-port/testing`), built on the real legacy-ts port. */
function mutantPort(id: string): ProtocolPort {
  const mutant = PORT_MUTANTS.find((m) => m.id === id);
  if (!mutant) throw new Error(`setup: no port mutant named ${id}`);
  return mutant.mutate(real);
}

const textOf = (raw: string | Uint8Array): string => (typeof raw === 'string' ? raw : new TextDecoder().decode(raw));
const parseWire = (raw: string | Uint8Array): Record<string, unknown> => JSON.parse(textOf(raw)) as Record<string, unknown>;

/** A scripted, internally consistent port verdict for `raw`: `.envelope` is the parsed wire, `over` breaks one member. Never a real verifier. */
function verdictOf(raw: string | Uint8Array, over: Partial<Record<keyof PortVerifiedEnvelope, unknown>> = {}): PortResult<PortVerifiedEnvelope> {
  const envelope = parseWire(raw);
  return portOk({ cid: envelope['cid'], author: envelope['author'], signerKey: envelope['author'], signerIsAuthor: true, envelope, ...over } as unknown as PortVerifiedEnvelope);
}

/** The adapter's own verdict for `raw`, kept so a test can look at (and poke) the objects the port handed over. */
function tap(base: ProtocolPort = real): { port: ProtocolPort; seen: PortVerifiedEnvelope[] } {
  const seen: PortVerifiedEnvelope[] = [];
  const { port } = scripted({ verifyEnvelope: async (raw, opts) => { const r = await base.verifyEnvelope(raw, opts); if (r.ok) seen.push(r.value); return r; } }, base);
  return { port, seen };
}

const deviceSecret = Uint8Array.from({ length: 32 }, (_, i) => 99 - i);
/** Signed by a DEVICE key named in ext.signerKey, claiming `author` = did. The port verifies it and reports signerIsAuthor=false. */
async function deviceSignedEnvelope(): Promise<Record<string, unknown>> {
  const draft = { ...structuredClone(fields), ext: { signerKey: otherAuthor() } };
  const cid = unwrap(await real.cidOf(draft));
  const unsigned = { ...draft, cid };
  return { ...unsigned, sig: encodeBase64url(ed25519Sign(unwrap(await real.canonicalize(unsigned)), deviceSecret)) };
}

describe('composition point: createAppProtocolPort', () => {
  it('defaults to the TEMPORARY legacy-ts adapter and says plainly that it is not the SDK', async () => {
    const info = await createAppProtocolPort().info();
    expect(info.implementation).toBe('legacy-ts');
    expect(info.sdkVersion).toBeNull();
    expect(TEMPORARY_ADAPTER.notSdkCompliance).toBe(true);
  });

  it('returns the injected adapter (a future wasm/Rust adapter is a one-line swap here)', async () => {
    const fake = scripted({ info: async () => ({ implementation: 'fake-wasm', protocolVersion: 1, sdkVersion: '9.9.9' }) });
    const port = createAppProtocolPort({ adapter: fake.port });
    expect((await port.info()).implementation).toBe('fake-wasm');
    await port.canonicalize({ a: 1 });
    expect(fake.calls).toContain('canonicalize');
  });

  it('refuses an adapter that does not implement the whole port, at composition time (fail closed, not at first verify)', () => {
    const { verifyEnvelope: _drop, ...partial } = real;
    expect(() => createAppProtocolPort({ adapter: partial as unknown as ProtocolPort })).toThrow(/verifyEnvelope/);
    expect(() => createAppProtocolPort({ adapter: null as unknown as ProtocolPort })).toThrow();
    expect(() => createAppProtocolPort({ adapter: { ...real, info: 'x' } as unknown as ProtocolPort })).toThrow(/info/);
  });

  it('createAppProtocol hands back the same port the composition point built', async () => {
    const fake = scripted({});
    expect(createAppProtocol({ adapter: fake.port }).port).toBe(fake.port);
  });
});

describe('seam changes behaviour: port wire (protocol-b64url-cid)', () => {
  const wire = 'protocol-b64url-cid' as const;
  const verifierOf = (adapter: ProtocolPort) => createAppProtocol({ adapter, wire }).verifyEnvelope;
  const failure = async (adapter: ProtocolPort, input: unknown, options: object = { now: NOW }) => {
    const error = await verifierOf(adapter)(input, options).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    return { message: (error as Error).message, portCode: (error as { portCode?: string }).portCode };
  };
  const UNAVAILABLE = 'Envelope verification unavailable';

  it('real adapter accepts a valid protocol envelope; a swapped-in rejecting adapter rejects it with the mapped message', async () => {
    const envelope = await protocolEnvelope();
    expect(await settle(createAppProtocol({ wire }).verifyEnvelope(envelope, { now: NOW }))).toBe('accepted');
    const rejecting = scripted({ verifyEnvelope: async () => portErr('PORT_SIGNATURE_INVALID', 'mock') });
    expect(await settle(verifierOf(rejecting.port)(envelope, { now: NOW }))).toBe('Invalid signature');
    expect(rejecting.calls.filter((c) => c === 'verifyEnvelope')).toHaveLength(1);
  });

  it('the app has no crypto of its own on this wire: a port that never checks (PORT_MUTANT verify-trusts-wire) accepts a garbage signature, the real one does not', async () => {
    const envelope = { ...(await protocolEnvelope()), sig: encodeBase64url(new Uint8Array(64)) };
    expect(await settle(createAppProtocol({ wire }).verifyEnvelope(envelope, { now: NOW }))).toBe('Invalid signature');
    expect(await settle(verifierOf(mutantPort('verify-trusts-wire'))(envelope, { now: NOW }))).toBe('accepted');
  });

  // The verifyEnvelope() step. Closed over PortErrorCode: a new port code fails typecheck here AND the key-set check below.
  const VERIFY_STEP: Readonly<Record<PortErrorCode, string>> = {
    PORT_SIGNATURE_INVALID: 'Invalid signature',
    PORT_NOT_CANONICAL: 'Invalid envelope fields',
    PORT_CANONICALIZATION_FAILED: UNAVAILABLE, // verify() is handed bytes: an in-memory-value verdict here is an adapter defect
    PORT_ENVELOPE_INVALID: 'Invalid envelope fields',
    PORT_LIMIT_EXCEEDED: 'Envelope too large',
    PORT_CID_MISMATCH: 'CID mismatch',
    PORT_UNSUPPORTED_VERSION: 'Unsupported envelope type/version',
    PORT_DID_UNSUPPORTED: 'Unsupported DID',
    PORT_EXT_REJECTED: 'Invalid extensions',
    PORT_INVALID_INPUT: UNAVAILABLE,
    PORT_INTERNAL: UNAVAILABLE,
  };

  it('the table below decides every code the port can return: a new port code makes this fail until it is mapped on purpose', () => {
    expect(Object.keys(VERIFY_STEP).sort()).toEqual([...PORT_ERROR_CODES].sort());
  });

  it.each(Object.entries(VERIFY_STEP))('verifyEnvelope step: port code %s becomes the thrown message "%s"', async (code, message) => {
    const mock = scripted({ verifyEnvelope: async () => portErr(code as PortErrorCode, 'mock') });
    // apps branch on the code, not the text (IR-004)
    expect(await failure(mock.port, await protocolEnvelope())).toEqual({ message, portCode: code });
  });

  it('canonicalize step: the caller value is hostile DATA, so "outside the JSON domain" and "too deep" are verdicts with the legacy messages', async () => {
    for (const [code, message] of [['PORT_CANONICALIZATION_FAILED', 'Not a JSON value'], ['PORT_LIMIT_EXCEEDED', 'JSON complexity exceeded']] as const) {
      const mock = scripted({ canonicalize: async () => portErr(code, 'mock') });
      expect(await failure(mock.port, await protocolEnvelope())).toEqual({ message, portCode: code });
      expect(mock.calls).not.toContain('verifyEnvelope');
    }
  });

  it('canonicalize step: any other code is an adapter defect (unavailable, PORT_INTERNAL), never a verdict about the envelope', async () => {
    const others = PORT_ERROR_CODES.filter((c) => c !== 'PORT_CANONICALIZATION_FAILED' && c !== 'PORT_LIMIT_EXCEEDED');
    expect(others).toHaveLength(PORT_ERROR_CODES.length - 2);
    for (const code of others) {
      const mock = scripted({ canonicalize: async () => portErr(code, 'mock') });
      expect(await failure(mock.port, await protocolEnvelope()), code).toEqual({ message: UNAVAILABLE, portCode: 'PORT_INTERNAL' });
      expect(mock.calls).not.toContain('verifyEnvelope');
    }
  });

  it('real adapter: values outside the JSON domain are refused with the legacy message and the matching port code', async () => {
    const envelope = await protocolEnvelope();
    const verify = createAppProtocol({ wire }).verifyEnvelope;
    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic['self'] = cyclic;
    for (const [payload, message, portCode] of [
      [{ n: undefined }, 'Not a JSON value', 'PORT_CANONICALIZATION_FAILED'],
      [{ n: Number.NaN }, 'Not a JSON value', 'PORT_CANONICALIZATION_FAILED'],
      [cyclic, 'Cyclic JSON', 'PORT_CANONICALIZATION_FAILED'],
      [new Date(0), 'Not a JSON object', 'PORT_CANONICALIZATION_FAILED'],
      [{ blob: 'x'.repeat(1_100_000) }, 'Envelope too large', 'PORT_LIMIT_EXCEEDED'],
      [Object.fromEntries(Array.from({ length: 60_000 }, (_, i) => [`k${i}`, i])), 'JSON complexity exceeded', 'PORT_LIMIT_EXCEEDED'],
      [Array.from({ length: 60_000 }, (_, i) => i), 'Sparse or decorated array', 'PORT_LIMIT_EXCEEDED'], // legacy wording for an over-long array
      [new (class Decorated extends Array<number> {})(), 'Sparse or decorated array', 'PORT_CANONICALIZATION_FAILED'],
    ] as const) {
      const error = await verify({ ...envelope, payload }, { now: NOW }).catch((e: unknown) => e);
      expect({ message: (error as Error).message, portCode: (error as { portCode?: string }).portCode }).toEqual({ message, portCode });
    }
  });

  it('an error code the app has never heard of is an adapter defect (PORT_INTERNAL, unavailable), never a verdict', async () => {
    for (const badCode of ['PORT_FROM_THE_FUTURE', 'toString', 'constructor', '__proto__']) {
      const mock = scripted({ verifyEnvelope: async () => portErr(badCode as never, 'mock') });
      expect(await failure(mock.port, await protocolEnvelope()), badCode).toEqual({ message: UNAVAILABLE, portCode: 'PORT_INTERNAL' });
    }
  });

  it('adapter defects fail closed: rejected promise, throw, garbage result, a verdict that disagrees with its own envelope, or a verdict without a usable envelope', async () => {
    const envelope = await protocolEnvelope();
    const bad: ReadonlyArray<readonly [string, Partial<ProtocolPort>]> = [
      ['rejected promise', { verifyEnvelope: () => Promise.reject(new Error('wasm trap')) }],
      ['synchronous throw', { verifyEnvelope: () => { throw new Error('sync boom'); } }],
      ['undefined result', { verifyEnvelope: async () => undefined as unknown as PortResult<never> }],
      ['ok with an empty value', { verifyEnvelope: async () => ({ ok: true, value: {} }) as never }],
      ['ok with a null value', { verifyEnvelope: async () => ({ ok: true, value: null }) as never }],
      ['verdict cid differs from its envelope', { verifyEnvelope: async (raw) => verdictOf(raw, { cid: 'sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' }) }],
      ['verdict author differs from its envelope', { verifyEnvelope: async (raw) => verdictOf(raw, { author: otherAuthor() }) }],
      ['no `envelope` (a port that predates it)', { verifyEnvelope: async (raw) => { const { envelope: _e, ...old } = (verdictOf(raw) as { value: PortVerifiedEnvelope }).value; return portOk(old as unknown as PortVerifiedEnvelope); } }],
      ['envelope is null', { verifyEnvelope: async (raw) => verdictOf(raw, { envelope: null }) }],
      ['envelope is a string', { verifyEnvelope: async (raw) => verdictOf(raw, { envelope: textOf(raw) }) }],
      ['envelope is an array', { verifyEnvelope: async (raw) => verdictOf(raw, { envelope: [parseWire(raw)] }) }],
      ['envelope cannot be copied (function member)', { verifyEnvelope: async (raw) => verdictOf(raw, { envelope: { ...parseWire(raw), run: () => 1 } }) }],
      ['canonicalize rejects', { canonicalize: () => Promise.reject(new Error('wasm trap')) }],
      ['canonicalize returns a string', { canonicalize: async () => portOk('not bytes' as unknown as Uint8Array) }],
    ];
    for (const [name, overrides] of bad) {
      expect(await failure(scripted(overrides).port, envelope), name).toEqual({ message: UNAVAILABLE, portCode: 'PORT_INTERNAL' });
    }
  });

  it('real adapter: ext.crit is never understood by the app; a missing ext is refused', async () => {
    const withCrit = { ...fields, ext: { crit: ['x'], x: 1 } };
    const cid = unwrap(await real.cidOf(withCrit));
    const unsigned = { ...withCrit, cid };
    const crit = { ...unsigned, sig: encodeBase64url(ed25519Sign(unwrap(await real.canonicalize(unsigned)), secretKey)) };
    const verify = createAppProtocol({ wire }).verifyEnvelope;
    expect(await settle(verify(crit, { now: NOW }))).toBe('Invalid extensions');
    const { ext: _ext, ...noExt } = await protocolEnvelope();
    expect(await settle(verify(noExt, { now: NOW }))).toBe('Invalid envelope fields');
  });

  it('the port is handed the canonical bytes of the input, not an app-built string', async () => {
    const seen: unknown[] = [];
    const spy = scripted({ verifyEnvelope: async (raw, opts) => { seen.push(raw, opts); return real.verifyEnvelope(raw, opts); } });
    const envelope = await protocolEnvelope();
    await verifierOf(spy.port)(envelope, { now: NOW });
    expect(seen[0]).toBeInstanceOf(Uint8Array);
    expect(seen[1]).toEqual({ understoodExt: [] }); // the app understands no critical extension
    expect(new TextDecoder().decode(seen[0] as Uint8Array)).toBe(strictCanonicalJson(envelope));
  });
});

describe('seam: PWA policy pre-screen runs before any signature is checked (port wire)', () => {
  const wire = 'protocol-b64url-cid' as const;

  it.each([
    ['wrong expectedType', { expectedType: 'classrup.other/v1' }, 'Wrong statement type'],
    ['wrong expectedAuthor', { expectedAuthor: otherAuthor() }, 'Unauthorized author'],
    ['createdAt beyond the 5 minute skew', { now: NOW - 300_001 }, 'Statement outside validity window'],
    ['older than maxAgeMs', { maxAgeMs: 1 , now: NOW + 5_000 }, 'Statement outside validity window'],
    ['a non-finite clock', { now: Number.NaN }, 'Invalid verification clock'],
  ] as const)('%s: refused without asking the port to verify (no signature work for a statement the app would refuse anyway)', async (_name, options, message) => {
    const spy = scripted({});
    const error = await createAppProtocol({ adapter: spy.port, wire }).verifyEnvelope(await protocolEnvelope(), { now: NOW, ...options }).catch((e: unknown) => e);
    expect((error as Error).message).toBe(message);
    expect(spy.calls).not.toContain('verifyEnvelope');
  });

  it('the default clock is read once per verification, so the pre-screen and the check on the verified content judge the same instant', async () => {
    const envelope = await protocolEnvelope();
    let t = NOW;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => (t += 600_000)); // each read is 10 minutes after the previous one
    try {
      // maxAgeMs is 15 minutes: a second read (20 minutes after createdAt) would call the same statement stale
      await expect(createAppProtocol({ wire }).verifyEnvelope(envelope, { maxAgeMs: 15 * 60_000 })).resolves.toMatchObject({ cid: envelope['cid'] });
    } finally {
      clock.mockRestore();
    }
  });

  it('with several faults at once the legacy order wins: a tampered envelope under the wrong expectedType reports the type, as the live verifier does', async () => {
    const tampered = { ...(await protocolEnvelope()), payload: { note: 'tampered' } };
    const options = { now: NOW, expectedType: 'classrup.other/v1' };
    expect(await settle(createAppProtocol({ wire }).verifyEnvelope(tampered, options))).toBe('Wrong statement type');
    expect(await settle(verifyEnvelope({ ...(await alphaEnvelope()), payload: { note: 'tampered' } }, options))).toBe('Wrong statement type');
  });
});

describe('seam: the verified content is the port\'s `.envelope` (port wire)', () => {
  const wire = 'protocol-b64url-cid' as const;
  const verifierOf = (adapter: ProtocolPort) => createAppProtocol({ adapter, wire }).verifyEnvelope;
  const outcome = async (adapter: ProtocolPort, input: unknown, options: object = { now: NOW }) => settle(verifierOf(adapter)(input, options));

  it('E-01: a tampered .envelope returned by the port (PORT_MUTANT verify-envelope-content-tampered) is rejected as PORT_INTERNAL', async () => {
    const error = await verifierOf(mutantPort('verify-envelope-content-tampered'))(await protocolEnvelope(), { now: NOW }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect({ message: (error as Error).message, portCode: (error as { portCode?: string }).portCode }).toEqual({
      message: 'Envelope verification unavailable',
      portCode: 'PORT_INTERNAL',
    });
  });

  it.each([
    ['createdAt that is not the strict form', { createdAt: '2026-11-09T12:00:00+00:00' }, {}, 'Invalid timestamp'],
    ['type outside the PWA grammar', { type: 'Not A Type' }, {}, 'Unsupported envelope type/version'],
    ['type other than expectedType', { type: 'classrup.other/v1' }, { expectedType: fields.type }, 'Wrong statement type'],
    ['seq 1 with a prev', { prev: `sha256-${'A'.repeat(43)}` }, {}, 'Invalid previous CID'],
    ['a top-level member the port covers but the app does not know', { extra: 1 }, {}, 'Invalid envelope fields'],
    ['createdAt in the future', { createdAt: '2026-11-09T12:10:00.000Z' }, {}, 'Statement outside validity window'],
  ] as const)('policy is re-applied to the `.envelope` the port returned (%s)', async (_name, patch, options, message) => {
    const mock = scripted({ verifyEnvelope: async (raw) => verdictOf(raw, { envelope: { ...parseWire(raw), ...patch } }) });
    expect(await outcome(mock.port, await protocolEnvelope(), { now: NOW, ...options })).toBe(message);
  });

  it('an unknown top-level member is refused by the pre-screen already, with the real port (which would verify it) never asked', async () => {
    const draft = { ...structuredClone(fields), extra: 1 };
    const cid = unwrap(await real.cidOf(draft));
    const unsigned = { ...draft, cid };
    const covered = { ...unsigned, sig: encodeBase64url(ed25519Sign(unwrap(await real.canonicalize(unsigned)), secretKey)) };
    expect((await real.verifyEnvelope(JSON.stringify(covered))).ok).toBe(true); // the port itself accepts it
    const spy = scripted({});
    expect(await outcome(spy.port, covered)).toBe('Invalid envelope fields');
    expect(spy.calls).not.toContain('verifyEnvelope');
  });
});

describe('seam: author proof (port wire)', () => {
  const wire = 'protocol-b64url-cid' as const;
  const outcome = (adapter: ProtocolPort, input: unknown) => settle(createAppProtocol({ adapter, wire }).verifyEnvelope(input, { now: NOW }));

  it('a device-key signature is valid for the port but is not an author proof: refused, the app resolves no delegations', async () => {
    const device = await deviceSignedEnvelope();
    const verdict = await real.verifyEnvelope(JSON.stringify(device));
    expect(verdict.ok && verdict.value.signerIsAuthor).toBe(false); // genuine signature, by another key
    expect(await outcome(real, device)).toBe('Unauthorized author');
  });

  it('a port that wrongly reports signerIsAuthor=true (PORT_MUTANT verify-signer-is-author-always-true) is still refused: the app also compares signerKey with author', async () => {
    expect(await outcome(mutantPort('verify-signer-is-author-always-true'), await deviceSignedEnvelope())).toBe('Unauthorized author');
  });

  it('a port that hides which key signed (PORT_MUTANT verify-signer-key-reports-author) is still refused: signerIsAuthor is false', async () => {
    expect(await outcome(mutantPort('verify-signer-key-reports-author'), await deviceSignedEnvelope())).toBe('Unauthorized author');
  });

  it.each([
    ['signature by another key but signerIsAuthor claimed true', { signerKey: otherAuthor(), signerIsAuthor: true }],
    ['own key but signerIsAuthor false', { signerKey: did, signerIsAuthor: false }],
    ['another key and signerIsAuthor false', { signerKey: otherAuthor(), signerIsAuthor: false }],
  ] as const)('%s: author is not proved, rejected as Unauthorized author', async (_name, over) => {
    const mock = scripted({ verifyEnvelope: async (raw) => verdictOf(raw, over) });
    expect(await outcome(mock.port, await protocolEnvelope())).toBe('Unauthorized author');
  });
});

describe('seam: detachment and guards (port wire)', () => {
  const wire = 'protocol-b64url-cid' as const;
  const noteOf = (e: { readonly payload: unknown }) => (e.payload as { note: string }).note;

  it('the verified value is a detached copy: not the caller object, and unaffected by a mutation made while the adapter is still verifying', async () => {
    const envelope = await protocolEnvelope();
    const gate = (() => { let release!: () => void; const promise = new Promise<void>((r) => { release = r; }); return { promise, release }; })();
    const slow = scripted({ verifyEnvelope: async (raw, opts) => { await gate.promise; return real.verifyEnvelope(raw, opts); } });
    const pending = createAppProtocol({ adapter: slow.port, wire }).verifyEnvelope(envelope, { now: NOW });
    (envelope['payload'] as { note: string }).note = 'mutated while verification was in flight';
    gate.release();
    const result = await pending;
    expect(result).not.toBe(envelope);
    expect(result.payload).not.toBe(envelope['payload']);
    expect(noteOf(result)).toBe('synthetic');
  });

  it.each([
    ['real adapter', () => real],
    ['PORT_MUTANT verify-envelope-shared-object (every caller gets the SAME port result object)', () => mutantPort('verify-envelope-shared-object')],
  ] as const)('the result is never an object the port handed over (%s)', async (_name, base) => {
    const { port, seen } = tap(base());
    const verify = createAppProtocol({ adapter: port, wire }).verifyEnvelope;
    const a = await verify(await protocolEnvelope(), { now: NOW });
    const b = await verify(await protocolEnvelope(), { now: NOW });
    expect(seen).toHaveLength(2);
    for (const [result, mine] of [[a, seen[0]!], [b, seen[1]!]] as const) {
      expect(result).not.toBe(mine.envelope);
      expect(result.payload).not.toBe(mine.envelope.payload);
    }
    expect(a).not.toBe(b);
    expect(a.payload).not.toBe(b.payload);
  });

  it('PORT_MUTANT verify-envelope-unfrozen-copy: the port\'s own envelope stays editable, the app result is frozen and does not follow later edits to it', async () => {
    const { port, seen } = tap(mutantPort('verify-envelope-unfrozen-copy'));
    const result = await createAppProtocol({ adapter: port, wire }).verifyEnvelope(await protocolEnvelope(), { now: NOW });
    expect(Object.isFrozen(seen[0]!.envelope)).toBe(false); // sanity: the mutant really hands over a mutable object
    (seen[0]!.envelope.payload as { note: string }).note = 'edited after verification';
    expect(noteOf(result)).toBe('synthetic');
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.payload)).toBe(true);
  });

  it('a hostile adapter that returns the CALLER\'s own input as `.envelope` still yields a detached, frozen result, and the caller\'s object is left alone', async () => {
    const input = await protocolEnvelope();
    const hostile = scripted({ verifyEnvelope: async (raw) => verdictOf(raw, { envelope: input }) });
    const result = await createAppProtocol({ adapter: hostile.port, wire }).verifyEnvelope(input, { now: NOW });
    expect(result).not.toBe(input);
    expect(result.payload).not.toBe(input['payload']);
    (input['payload'] as { note: string }).note = 'edited by the caller afterwards';
    expect(noteOf(result)).toBe('synthetic');
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(input)).toBe(false); // never freeze what the caller owns
  });

  it('F5: deepFreeze freezes arrays and objects nested inside payload arrays', async () => {
    const draft = { ...structuredClone(fields), payload: { items: [{ label: 'a' }] } };
    const cid = unwrap(await real.cidOf(draft));
    const unsigned = { ...draft, cid };
    const env = { ...unsigned, sig: encodeBase64url(ed25519Sign(unwrap(await real.canonicalize(unsigned)), secretKey)) };
    const result = await createAppProtocol({ wire }).verifyEnvelope(env, { now: NOW });
    const items = (result.payload as { items: Array<{ label: string }> }).items;
    expect(Object.isFrozen(items)).toBe(true);
    expect(Object.isFrozen(items[0])).toBe(true);
  });

  it('what is checked is what is returned: an `.envelope` getter that changes its answer is read once, into the copy that is then judged', async () => {
    const flip = (valid: string, later: string) => { let reads = 0; return () => (reads++ === 0 ? valid : later); };
    const hostile = scripted({ verifyEnvelope: async (raw) => {
      const envelope = parseWire(raw);
      Object.defineProperty(envelope, 'type', { get: flip(fields.type, 'classrup.swapped.after.the.check/v1'), enumerable: true, configurable: true });
      return verdictOf(raw, { envelope });
    } });
    const result = await createAppProtocol({ adapter: hostile.port, wire }).verifyEnvelope(await protocolEnvelope(), { now: NOW });
    expect(result.type).toBe(fields.type);
    expect(Object.getOwnPropertyDescriptor(result, 'type')).toMatchObject({ value: fields.type, writable: false });
  });

  it('live wire: the verified value is a detached copy too', async () => {
    const envelope = await alphaEnvelope();
    const pending = appProtocol.verifyEnvelope(envelope, { now: NOW });
    (envelope['payload'] as { note: string }).note = 'mutated while verification was in flight';
    const result = await pending;
    expect(result).not.toBe(envelope);
    expect(noteOf(result)).toBe('synthetic');
  });

  it('an unknown wire is refused at construction', () => {
    expect(() => createAppProtocol({ wire: 'bogus' as never })).toThrow('Unknown envelope wire');
  });

  it('the live binding and the port binding are frozen; the live one has no port at all', () => {
    expect(Object.isFrozen(appProtocol)).toBe(true);
    expect('port' in appProtocol).toBe(false);
    expect(Object.isFrozen(createAppProtocol())).toBe(true);
  });
});

function otherAuthor(): string {
  return didFromPublicKey(ed25519GetPublicKey(Uint8Array.from({ length: 32 }, (_, i) => 99 - i)));
}

describe('live wire (alpha-hex-cid) is the default and does NOT go through the port yet', () => {
  it('the app default is the alpha wire; its verdicts are exactly the direct legacy verifyEnvelope verdicts', async () => {
    const good = await alphaEnvelope();
    const tampered = { ...good, payload: { note: 'tampered' } };
    for (const input of [good, tampered, 'not json', null]) {
      expect(await settle(appProtocol.verifyEnvelope(input, { now: NOW }))).toBe(await settle(verifyEnvelope(input, { now: NOW })));
    }
    expect((await appProtocol.verifyEnvelope(good, { now: NOW })).cid).toMatch(/^sha256-[0-9a-f]{64}$/);
  });

  it('a swapped-in rejecting adapter does not change live verification, and the port is never asked to verify (honesty pin: not port-backed)', async () => {
    const rejecting = scripted({ verifyEnvelope: async () => portErr('PORT_SIGNATURE_INVALID', 'mock'), canonicalize: async () => portErr('PORT_INTERNAL', 'mock') });
    const app = createAppProtocol({ adapter: rejecting.port });
    expect(app.wire).toBe('alpha-hex-cid');
    expect(await settle(app.verifyEnvelope(await alphaEnvelope(), { now: NOW }))).toBe('accepted');
    expect(rejecting.calls).toEqual([]);
  });

  it('the live wire refuses a port-format (base64url CID) envelope, fail closed', async () => {
    expect(await settle(appProtocol.verifyEnvelope(await protocolEnvelope(), { now: NOW }))).toBe('Invalid envelope identity');
  });
});
