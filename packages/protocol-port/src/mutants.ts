// Deliberately broken ports. Purpose: prove runConformance()/diffPorts() BITE (mutation testing of the suite itself).
// Each mutant wraps a base port and breaks exactly one behaviour a real adapter could plausibly get wrong.
// `detectedBy` = case-name prefixes that MUST fail for that mutant. If a suite edit makes a mutant pass, the suite
// lost sensitivity. SDK adapter authors can run the same mutants over their adapter's base to sanity-check wiring.
import { bytesToHex, b64urlDecode, utf8 } from './bytes.ts';
import type { PortResult, ProtocolPort, VerifiedEnvelope } from './port.ts';
import { portErr, portOk } from './port.ts';

export interface PortMutant {
  readonly id: string;
  readonly description: string;
  readonly detectedBy: readonly string[];
  /** false = breaks a side-effect contract (input mutation) that output-only diffPorts cannot see; conformance only. */
  readonly visibleToDiff: boolean;
  mutate(base: ProtocolPort): ProtocolPort;
}

/** Claims whatever the wire says: the classic "forgot to verify" bug. */
function trustWire(raw: string | Uint8Array): PortResult<VerifiedEnvelope> | null {
  try {
    const o = JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw)) as Record<string, unknown>;
    const ext = o['ext'] as Record<string, unknown> | undefined;
    return portOk({ cid: String(o['cid']), author: String(o['author']), signerKey: String(ext?.['signerKey'] ?? o['author']) });
  } catch {
    return null;
  }
}

// RFC 8785 requires UTF-16 code unit order; code point order differs for astral vs U+E000..U+FFFF keys.
const byCodePoint = (a: string, b: string): number => {
  const x = [...a].map((c) => c.codePointAt(0) ?? 0);
  const y = [...b].map((c) => c.codePointAt(0) ?? 0);
  for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return (x[i] ?? 0) - (y[i] ?? 0);
  return x.length - y.length;
};
function jcsCodePointOrder(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(jcsCodePointOrder).join(',')}]`;
  if (v !== null && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).sort(byCodePoint).map((k) => `${JSON.stringify(k)}:${jcsCodePointOrder(o[k])}`).join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}

const withVerify = (base: ProtocolPort, verifyEnvelope: ProtocolPort['verifyEnvelope']): ProtocolPort => ({ ...base, verifyEnvelope });

export const PORT_MUTANTS: readonly PortMutant[] = Object.freeze([
  {
    id: 'verify-trusts-wire',
    description: 'verifyEnvelope never checks cid or signature, just echoes the claimed fields',
    detectedBy: ['tamper/', 'verify/strict/'],
    visibleToDiff: true,
    mutate: (base) => withVerify(base, async (raw, opts) => trustWire(raw) ?? base.verifyEnvelope(raw, opts)),
  },
  {
    id: 'signature-failure-swallowed',
    description: 'verifyEnvelope turns PORT_SIGNATURE_INVALID into success',
    detectedBy: ['tamper/sig-', 'tamper/signerKey-'],
    visibleToDiff: true,
    mutate: (base) =>
      withVerify(base, async (raw, opts) => {
        const r = await base.verifyEnvelope(raw, opts);
        return !r.ok && r.error.code === 'PORT_SIGNATURE_INVALID' ? (trustWire(raw) ?? r) : r;
      }),
  },
  {
    id: 'cid-hex-encoding',
    description: 'cidOf emits sha256-<hex> (the other CID format in this repo) instead of sha256-<base64url>',
    detectedBy: ['golden/cid/', 'cid/consistent-with-sign'],
    visibleToDiff: true,
    mutate: (base) => ({
      ...base,
      cidOf: async (env) => {
        const r = await base.cidOf(env);
        return r.ok ? portOk(`sha256-${bytesToHex(b64urlDecode(r.value.slice('sha256-'.length)))}`) : r;
      },
    }),
  },
  {
    id: 'jcs-codepoint-key-order',
    description: 'canonicalize sorts object keys by code point instead of UTF-16 code unit',
    detectedBy: ['jcs/rfc8785/'],
    visibleToDiff: true,
    mutate: (base) => ({
      ...base,
      canonicalize: async (value) => {
        const r = await base.canonicalize(value);
        return r.ok ? portOk(utf8(jcsCodePointOrder(value))) : r;
      },
    }),
  },
  {
    id: 'jcs-accepts-non-json',
    description: 'canonicalize falls back to JSON.stringify instead of rejecting non-JSON input',
    detectedBy: ['jcs/reject/'],
    visibleToDiff: true,
    mutate: (base) => ({
      ...base,
      canonicalize: async (value) => {
        const r = await base.canonicalize(value);
        return !r.ok && r.error.code === 'PORT_NOT_CANONICAL' ? portOk(utf8(String(JSON.stringify(value)))) : r;
      },
    }),
  },
  {
    id: 'error-codes-collapsed',
    description: 'every failure is reported as PORT_INTERNAL (verdict lost)',
    detectedBy: ['tamper/', 'did/reject/', 'sign/reject/'],
    visibleToDiff: true,
    mutate: (base) => {
      const collapse = <T>(r: PortResult<T>): PortResult<T> => (r.ok ? r : portErr('PORT_INTERNAL', 'collapsed', r.error));
      return {
        ...base,
        cidOf: async (e) => collapse(await base.cidOf(e)),
        didKeyEncode: async (k) => collapse(await base.didKeyEncode(k)),
        didKeyDecode: async (d) => collapse(await base.didKeyDecode(d)),
        signEnvelope: async (d, k) => collapse(await base.signEnvelope(d, k)),
        verifyEnvelope: async (r, o) => collapse(await base.verifyEnvelope(r, o)),
      };
    },
  },
  {
    id: 'verify-throws-on-protocol-failure',
    description: 'verifyEnvelope throws instead of returning a PortResult error',
    detectedBy: ['tamper/'],
    visibleToDiff: true,
    mutate: (base) =>
      withVerify(base, async (raw, opts) => {
        const r = await base.verifyEnvelope(raw, opts);
        if (!r.ok) throw new Error(`protocol failure escaped as exception: ${r.error.code}`);
        return r;
      }),
  },
  {
    id: 'did-accepts-wrong-key-length',
    description: 'didKeyEncode accepts non-32-byte keys',
    detectedBy: ['did/reject/encode-'],
    visibleToDiff: true,
    mutate: (base) => ({
      ...base,
      didKeyEncode: async (k) => {
        const r = await base.didKeyEncode(k);
        return !r.ok && r.error.code === 'PORT_DID_UNSUPPORTED' ? portOk('did:key:z6MkMutantAcceptsAnyLength') : r;
      },
    }),
  },
  {
    id: 'sign-freezes-caller-input',
    description: 'signEnvelope freezes the caller payload in place (the legacy TS quirk, without the detach shield)',
    detectedBy: ['sign/does-not-mutate-input'],
    visibleToDiff: false,
    mutate: (base) => ({
      ...base,
      signEnvelope: async (d, k) => {
        const r = await base.signEnvelope(d, k);
        const deepFreeze = (x: unknown): void => {
          if (x !== null && typeof x === 'object' && !Object.isFrozen(x)) {
            Object.freeze(x);
            for (const v of Object.values(x)) deepFreeze(v);
          }
        };
        deepFreeze(d.payload);
        return r;
      },
    }),
  },
]);
