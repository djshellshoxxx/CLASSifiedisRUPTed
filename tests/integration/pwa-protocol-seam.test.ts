// W4-PORT seam tests. apps/pwa/src/protocol.ts is the live binding (hex-CID wire, no port); apps/pwa/src/protocol-port-wire.ts
// is the adapter seam and the port wire. Proves: the default adapter is the TEMPORARY legacy-ts (never presented as SDK), the
// adapter is injectable, an injected adapter changes behaviour on the port wire and does not on the live wire. Callers and the
// bundle are covered by pwa-protocol-callers.test.ts and pwa-protocol-bundle.test.ts. Synthetic data only.
import { describe, expect, it } from 'vitest';
import { sha256Hex } from '../../packages/kernel/src/index.ts';
import { didFromPublicKey, ed25519GetPublicKey, ed25519Sign, encodeBase64url } from '../../packages/security/src/index.ts';
import { strictCanonicalJson, verifyEnvelope } from '../../packages/federation/src/index.ts';
import { TEMPORARY_ADAPTER, createLegacyTsPort, portErr, portOk, type PortResult, type ProtocolPort } from '../../packages/protocol-port/src/index.ts';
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

/** A port that records every call; verdicts are scripted. Never a real verifier. */
function scripted(overrides: Partial<ProtocolPort>): { port: ProtocolPort; calls: string[] } {
  const calls: string[] = [];
  const spy = (name: keyof ProtocolPort) => (...args: unknown[]) => {
    calls.push(name);
    const override = overrides[name] as ((...a: unknown[]) => unknown) | undefined;
    return (override ?? (real[name] as (...a: unknown[]) => unknown))(...args);
  };
  const port = {
    info: spy('info'), canonicalize: spy('canonicalize'), sha256Base64url: spy('sha256Base64url'), cidOf: spy('cidOf'),
    didKeyEncode: spy('didKeyEncode'), didKeyDecode: spy('didKeyDecode'), signEnvelope: spy('signEnvelope'), verifyEnvelope: spy('verifyEnvelope'),
  } as ProtocolPort;
  return { port, calls };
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
  it('real adapter accepts a valid protocol envelope; a swapped-in rejecting adapter rejects it with the mapped message', async () => {
    const envelope = await protocolEnvelope();
    expect(await settle(createAppProtocol({ wire: 'protocol-b64url-cid' }).verifyEnvelope(envelope, { now: NOW }))).toBe('accepted');
    const rejecting = scripted({ verifyEnvelope: async () => portErr('PORT_SIGNATURE_INVALID', 'mock') });
    expect(await settle(createAppProtocol({ adapter: rejecting.port, wire: 'protocol-b64url-cid' }).verifyEnvelope(envelope, { now: NOW }))).toBe('Invalid signature');
    expect(rejecting.calls.filter((c) => c === 'verifyEnvelope')).toHaveLength(1);
  });

  it('the app has no crypto of its own on this wire: an adapter that says ok accepts a structurally valid envelope with a garbage signature', async () => {
    const envelope = { ...(await protocolEnvelope()), sig: encodeBase64url(new Uint8Array(64)) };
    expect(await settle(createAppProtocol({ wire: 'protocol-b64url-cid' }).verifyEnvelope(envelope, { now: NOW }))).toBe('Invalid signature');
    const lenient = scripted({ verifyEnvelope: async (raw) => {
      const e = JSON.parse(new TextDecoder().decode(raw as Uint8Array)) as { cid: string; author: string };
      return portOk({ cid: e.cid, author: e.author, signerKey: e.author, signerIsAuthor: true });
    } });
    expect(await settle(createAppProtocol({ adapter: lenient.port, wire: 'protocol-b64url-cid' }).verifyEnvelope(envelope, { now: NOW }))).toBe('accepted');
  });

  it.each([
    ['PORT_SIGNATURE_INVALID', 'Invalid signature'],
    ['PORT_CID_MISMATCH', 'CID mismatch'],
    ['PORT_UNSUPPORTED_VERSION', 'Unsupported envelope type/version'],
    ['PORT_DID_UNSUPPORTED', 'Unsupported DID'],
    ['PORT_NOT_CANONICAL', 'Invalid envelope fields'],
    ['PORT_EXT_REJECTED', 'Invalid extensions'],
    ['PORT_INVALID_INPUT', 'Envelope verification unavailable'],
    ['PORT_INTERNAL', 'Envelope verification unavailable'],
  ] as const)('port code %s becomes the thrown message %s', async (code, message) => {
    const mock = scripted({ verifyEnvelope: async () => portErr(code, 'mock') });
    const verify = createAppProtocol({ adapter: mock.port, wire: 'protocol-b64url-cid' }).verifyEnvelope;
    const error = await verify(await protocolEnvelope(), { now: NOW }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(message);
    expect((error as { portCode?: string }).portCode).toBe(code); // apps branch on the code, not the text (IR-004)
  });

  it('an error code the app has never heard of is an adapter defect (PORT_INTERNAL, unavailable), never a verdict', async () => {
    const mock = scripted({ verifyEnvelope: async () => portErr('PORT_FROM_THE_FUTURE' as never, 'mock') });
    const error = await createAppProtocol({ adapter: mock.port, wire: 'protocol-b64url-cid' }).verifyEnvelope(await protocolEnvelope(), { now: NOW }).catch((e: unknown) => e);
    expect((error as Error).message).toBe('Envelope verification unavailable');
    expect((error as { portCode?: string }).portCode).toBe('PORT_INTERNAL');
  });

  it('adapter defects fail closed: rejected promise, throw, garbage result, or a verdict that does not match the bytes', async () => {
    const envelope = await protocolEnvelope();
    const bad: ReadonlyArray<Partial<ProtocolPort>> = [
      { verifyEnvelope: () => Promise.reject(new Error('wasm trap')) },
      { verifyEnvelope: () => { throw new Error('sync boom'); } },
      { verifyEnvelope: async () => undefined as unknown as PortResult<never> },
      { verifyEnvelope: async () => ({ ok: true, value: {} }) as never },
      { verifyEnvelope: async () => ({ ok: true, value: null }) as never },
      { verifyEnvelope: async () => portOk({ cid: 'sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', author: did, signerKey: did, signerIsAuthor: true }) },
      { verifyEnvelope: async () => portOk({ cid: (envelope['cid'] as string), author: otherAuthor(), signerKey: did, signerIsAuthor: true }) },
      { canonicalize: () => Promise.reject(new Error('wasm trap')) },
      { canonicalize: async () => portOk('not bytes' as unknown as Uint8Array) },
    ];
    for (const overrides of bad) {
      const verify = createAppProtocol({ adapter: scripted(overrides).port, wire: 'protocol-b64url-cid' }).verifyEnvelope;
      const error = await verify(envelope, { now: NOW }).catch((e: unknown) => e);
      expect((error as Error).message).toBe('Envelope verification unavailable');
      expect((error as { portCode?: string }).portCode).toBe('PORT_INTERNAL');
    }
  });

  it('a signature by a delegated device key is not an author proof: ok with signerIsAuthor=false is rejected (the app resolves no delegations)', async () => {
    const envelope = await protocolEnvelope();
    const mock = scripted({ verifyEnvelope: async () => portOk({ cid: envelope['cid'] as string, author: did, signerKey: otherAuthor(), signerIsAuthor: false }) });
    const verify = createAppProtocol({ adapter: mock.port, wire: 'protocol-b64url-cid' }).verifyEnvelope;
    expect(await settle(verify(envelope, { now: NOW }))).toBe('Unauthorized author');
  });

  it('real adapter: ext.crit is never understood by the app; a missing ext is refused', async () => {
    const withCrit = { ...fields, ext: { crit: ['x'], x: 1 } };
    const cid = unwrap(await real.cidOf(withCrit));
    const unsigned = { ...withCrit, cid };
    const crit = { ...unsigned, sig: encodeBase64url(ed25519Sign(unwrap(await real.canonicalize(unsigned)), secretKey)) };
    const verify = createAppProtocol({ wire: 'protocol-b64url-cid' }).verifyEnvelope;
    expect(await settle(verify(crit, { now: NOW }))).toBe('Invalid extensions');
    const { ext: _ext, ...noExt } = await protocolEnvelope();
    expect(await settle(verify(noExt, { now: NOW }))).toBe('Invalid envelope fields');
  });

  it('the port is handed the canonical bytes of the input, not an app-built string', async () => {
    const seen: unknown[] = [];
    const spy = scripted({ verifyEnvelope: async (raw, opts) => { seen.push(raw, opts); return real.verifyEnvelope(raw, opts); } });
    const envelope = await protocolEnvelope();
    await createAppProtocol({ adapter: spy.port, wire: 'protocol-b64url-cid' }).verifyEnvelope(envelope, { now: NOW });
    expect(seen[0]).toBeInstanceOf(Uint8Array);
    expect(seen[1]).toEqual({ understoodExt: [] }); // the app understands no critical extension
    expect(new TextDecoder().decode(seen[0] as Uint8Array)).toBe(strictCanonicalJson(envelope));
  });
});

describe('seam: author proof, detachment and guards (port wire)', () => {
  const wire = 'protocol-b64url-cid' as const;

  it.each([
    ['signature by another key but signerIsAuthor claimed true', true, 'other'],
    ['own key but signerIsAuthor false', false, 'author'],
    ['another key and signerIsAuthor false', false, 'other'],
  ] as const)('%s: author is not proved, rejected as Unauthorized author', async (_name, signerIsAuthor, who) => {
    const envelope = await protocolEnvelope();
    const mock = scripted({ verifyEnvelope: async () => portOk({ cid: envelope['cid'] as string, author: did, signerKey: who === 'author' ? did : otherAuthor(), signerIsAuthor }) });
    expect(await settle(createAppProtocol({ adapter: mock.port, wire }).verifyEnvelope(envelope, { now: NOW }))).toBe('Unauthorized author');
  });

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
    expect((result.payload as { note: string }).note).toBe('synthetic');
  });

  it('live wire: the verified value is a detached copy too', async () => {
    const envelope = await alphaEnvelope();
    const pending = appProtocol.verifyEnvelope(envelope, { now: NOW });
    (envelope['payload'] as { note: string }).note = 'mutated while verification was in flight';
    const result = await pending;
    expect(result).not.toBe(envelope);
    expect((result.payload as { note: string }).note).toBe('synthetic');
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
