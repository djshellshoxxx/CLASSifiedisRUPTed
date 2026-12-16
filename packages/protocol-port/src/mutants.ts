// Deliberately broken ports. Purpose: prove runConformance()/diffPorts() BITE (mutation testing of the suite itself).
// Each mutant wraps a base port and breaks exactly one behaviour a real adapter could plausibly get wrong.
// `detectedBy` = case-name prefixes that MUST fail for that mutant. If a suite edit makes a mutant pass, the suite
// lost sensitivity. SDK adapter authors can run the same mutants over their adapter's base to sanity-check wiring:
// wrapping goes through explicit delegation (wrapPort), so class-based adapters (prototype methods) work too.
// The non-strict-verify mutants are built on the pure-JS textbook oracle (src/oracles/ed25519-textbook.ts), never on the
// host engine: their behaviour (and therefore the suite's verdict on them) is identical on every Node build.
import { decodeBase64url } from '@classrup/security';
import { bytesToHex, utf8 } from './bytes.ts';
import { IDENTITY_POINT_ENCODING } from './oracles/ed25519.ts';
import { textbookEd25519Verify, type TextbookOptions } from './oracles/ed25519-textbook.ts';
import { jcsCodePointOrder } from './oracles/jcs-codepoint-order.ts';
import type { EnvelopeDraft, PortResult, ProtocolPort, VerifiedEnvelope } from './port.ts';
import { portErr, portOk } from './port.ts';

export interface PortMutant {
  readonly id: string;
  readonly description: string;
  readonly detectedBy: readonly string[];
  /** false = breaks a side-effect / aliasing contract that output-only diffPorts cannot see; conformance only. */
  readonly visibleToDiff: boolean;
  mutate(base: ProtocolPort): ProtocolPort;
}

const METHODS = ['info', 'canonicalize', 'sha256Base64url', 'cidOf', 'didKeyEncode', 'didKeyDecode', 'signEnvelope', 'verifyEnvelope'] as const;

/** Explicit delegation to `base` (method-call syntax keeps `this`), then overrides. Never spreads `base`. */
function wrapPort(base: ProtocolPort, over: Partial<ProtocolPort>): ProtocolPort {
  const target = base as unknown as Record<string, (...args: unknown[]) => unknown>;
  const out: Record<string, unknown> = {};
  for (const m of METHODS) out[m] = (...args: unknown[]) => target[m]!(...args);
  return { ...out, ...over } as unknown as ProtocolPort;
}

const withVerify = (base: ProtocolPort, verifyEnvelope: ProtocolPort['verifyEnvelope']): ProtocolPort => wrapPort(base, { verifyEnvelope });

const textOf = (raw: string | Uint8Array): string => (typeof raw === 'string' ? raw : new TextDecoder().decode(raw));

/** Claims whatever the wire says: the classic "forgot to verify" bug. */
function trustWire(raw: string | Uint8Array): PortResult<VerifiedEnvelope> | null {
  try {
    const o = JSON.parse(textOf(raw)) as Record<string, unknown>;
    const ext = o['ext'] as Record<string, unknown> | undefined;
    const author = String(o['author']);
    const signerKey = String(ext?.['signerKey'] ?? o['author']);
    return portOk({ cid: String(o['cid']), author, signerKey, signerIsAuthor: signerKey === author });
  } catch {
    return null;
  }
}

/** The members of the signed envelope the signature check needs: signer did, signature bytes, JCS(envelope minus sig). */
async function signatureInputs(base: ProtocolPort, raw: string | Uint8Array): Promise<{ key: Uint8Array; sig: Uint8Array; message: Uint8Array } | null> {
  try {
    const { sig, ...rest } = JSON.parse(textOf(raw)) as Record<string, unknown>;
    const ext = rest['ext'] as Record<string, unknown> | undefined;
    const did = String(ext?.['signerKey'] ?? rest['author']);
    const key = await base.didKeyDecode(did);
    const message = await base.canonicalize(rest);
    if (!key.ok || !message.ok) return null;
    return { key: key.value, sig: decodeBase64url(sig, 64), message: message.value };
  } catch {
    return null;
  }
}

/**
 * A port whose signature step, after the strict verdict said PORT_SIGNATURE_INVALID, falls back to the pure-JS textbook
 * verifier (src/oracles/ed25519-textbook.ts). Engine-free, so the mutant is vulnerable to the same forgeries on EVERY Node
 * build (the host WebCrypto/OpenSSL verdict on small-order inputs differs between Node 22 and Node 24 and must not matter).
 */
const withNonStrictFallback = (base: ProtocolPort, opts: TextbookOptions): ProtocolPort =>
  withVerify(base, async (raw, o) => {
    const r = await base.verifyEnvelope(raw, o);
    if (r.ok || r.error.code !== 'PORT_SIGNATURE_INVALID') return r;
    const input = await signatureInputs(base, raw);
    return input !== null && (await textbookEd25519Verify(input.sig, input.message, input.key, opts)) ? (trustWire(raw) ?? r) : r;
  });

const KNOWN_DRAFT_KEYS = ['v', 'type', 'author', 'createdAt', 'seq', 'prev', 'payload', 'ext'] as const;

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
    id: 'verify-nonstrict-textbook',
    description:
      'signature step falls back to the textbook cofactorless verifier [S]B == R + [k]A (pure JS oracle, identical on every Node): accepts small-order keys, small-order R and mixed-order keys',
    detectedBy: ['tamper/small-order-key/', 'tamper/small-order-r/', 'tamper/mixed-order/key-pinned-wire'],
    visibleToDiff: true,
    mutate: (base) => withNonStrictFallback(base, {}),
  },
  {
    id: 'verify-nonstrict-cofactored',
    description:
      'signature step falls back to a cofactored (ZIP-215 style) verifier [8][S]B == [8]R + [8][k]A (pure JS oracle): accepts everything the cofactorless one does PLUS the mixed-order R wire',
    detectedBy: ['tamper/small-order-key/', 'tamper/small-order-r/', 'tamper/mixed-order/key-pinned-wire', 'tamper/mixed-order/r-pinned-wire'],
    visibleToDiff: true,
    mutate: (base) => withNonStrictFallback(base, { cofactored: true }),
  },
  {
    id: 'verify-accepts-identity-key-forgery',
    description:
      'minimal engine-free twin of verify-nonstrict-textbook: accepts only R=identity, S=0 under the identity key (a signature valid for ANY message), no point math',
    detectedBy: ['tamper/small-order-key/'],
    visibleToDiff: true,
    mutate: (base) =>
      withVerify(base, async (raw, opts) => {
        const r = await base.verifyEnvelope(raw, opts);
        if (r.ok || r.error.code !== 'PORT_SIGNATURE_INVALID') return r;
        const input = await signatureInputs(base, raw);
        const identityKey = input !== null && bytesToHex(input.key) === bytesToHex(IDENTITY_POINT_ENCODING);
        const identityRZeroS = input !== null && bytesToHex(input.sig) === `${bytesToHex(IDENTITY_POINT_ENCODING)}${'00'.repeat(32)}`;
        return identityKey && identityRZeroS ? (trustWire(raw) ?? r) : r;
      }),
  },
  {
    id: 'verify-signer-is-author-always-true',
    description: 'verifyEnvelope reports signerIsAuthor=true even when a different device key signed (author claim looks authenticated)',
    detectedBy: ['verify/impersonation/', 'golden/verify/deviceSigned'],
    visibleToDiff: true,
    mutate: (base) =>
      withVerify(base, async (raw, opts) => {
        const r = await base.verifyEnvelope(raw, opts);
        return r.ok ? portOk({ ...r.value, signerIsAuthor: true }) : r;
      }),
  },
  {
    id: 'ext-rejection-mislabelled-invalid-input',
    description: 'wire-side ext violations are reported as PORT_INVALID_INPUT (caller bug) instead of PORT_EXT_REJECTED',
    detectedBy: ['verify/ext-'],
    visibleToDiff: true,
    mutate: (base) =>
      withVerify(base, async (raw, opts) => {
        const r = await base.verifyEnvelope(raw, opts);
        return !r.ok && r.error.code === 'PORT_EXT_REJECTED' ? portErr('PORT_INVALID_INPUT', r.error.message, r.error.cause) : r;
      }),
  },
  {
    id: 'cid-hex-encoding',
    description: 'cidOf emits sha256-<hex> (the other CID format in this repo) instead of sha256-<base64url>',
    detectedBy: ['golden/cid/', 'cid/consistent-with-sign'],
    visibleToDiff: true,
    mutate: (base) =>
      wrapPort(base, {
        cidOf: async (env) => {
          const r = await base.cidOf(env);
          return r.ok ? portOk(`sha256-${bytesToHex(decodeBase64url(r.value.slice('sha256-'.length), 32))}`) : r;
        },
      }),
  },
  {
    id: 'jcs-codepoint-key-order',
    description: 'canonicalize sorts object keys by code point instead of UTF-16 code unit',
    detectedBy: ['jcs/rfc8785/'],
    visibleToDiff: true,
    mutate: (base) =>
      wrapPort(base, {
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
    mutate: (base) =>
      wrapPort(base, {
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
      return wrapPort(base, {
        cidOf: async (e) => collapse(await base.cidOf(e)),
        didKeyEncode: async (k) => collapse(await base.didKeyEncode(k)),
        didKeyDecode: async (d) => collapse(await base.didKeyDecode(d)),
        signEnvelope: async (d, k) => collapse(await base.signEnvelope(d, k)),
        verifyEnvelope: async (r, o) => collapse(await base.verifyEnvelope(r, o)),
      });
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
    mutate: (base) =>
      wrapPort(base, {
        didKeyEncode: async (k) => {
          const r = await base.didKeyEncode(k);
          return !r.ok && r.error.code === 'PORT_DID_UNSUPPORTED' ? portOk('did:key:z6MkMutantAcceptsAnyLength') : r;
        },
      }),
  },
  {
    id: 'did-strips-fragment',
    description: 'didKeyDecode ignores a #fragment (did:key:z...#z...), so a DID with a suffix is accepted as the bare key',
    detectedBy: ['did/reject/decode-fragment'],
    visibleToDiff: true,
    mutate: (base) => wrapPort(base, { didKeyDecode: (d) => base.didKeyDecode(typeof d === 'string' ? (d.split('#')[0] ?? d) : d) }),
  },
  {
    id: 'sign-silently-drops-unknown-fields',
    description: 'signEnvelope signs only the known members and returns ok for a draft carrying extra top-level members (data silently lost)',
    detectedBy: ['sign/reject/unknown-top-level-key'],
    visibleToDiff: true,
    mutate: (base) =>
      wrapPort(base, {
        signEnvelope: (d, k) => {
          const src = d as unknown as Record<string, unknown>;
          const picked: Record<string, unknown> = {};
          if (src !== null && typeof src === 'object') for (const key of KNOWN_DRAFT_KEYS) if (Object.hasOwn(src, key)) picked[key] = src[key];
          return base.signEnvelope(picked as unknown as EnvelopeDraft, k);
        },
      }),
  },
  {
    id: 'sign-freezes-caller-input',
    description: 'signEnvelope freezes the caller payload in place (the legacy TS quirk, without the detach shield)',
    detectedBy: ['sign/does-not-mutate-input'],
    visibleToDiff: false,
    mutate: (base) =>
      wrapPort(base, {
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
  {
    id: 'sign-mutates-secret-key',
    description: 'signEnvelope zeroes the caller secretKey after use (a "hygiene" wipe of a buffer it does not own)',
    detectedBy: ['sign/does-not-mutate-secret-key'],
    visibleToDiff: false,
    mutate: (base) =>
      wrapPort(base, {
        signEnvelope: async (d, k) => {
          const r = await base.signEnvelope(d, k);
          if (k instanceof Uint8Array) k.fill(0);
          return r;
        },
      }),
  },
  {
    id: 'verify-mutates-input-bytes',
    description: 'verifyEnvelope scribbles over the raw wire bytes it was given (decodes in place)',
    detectedBy: ['verify/does-not-mutate-input-bytes'],
    visibleToDiff: false,
    mutate: (base) =>
      withVerify(base, async (raw, opts) => {
        const r = await base.verifyEnvelope(raw, opts);
        if (raw instanceof Uint8Array) raw.fill(0x20);
        return r;
      }),
  },
  {
    id: 'did-encode-mutates-public-key',
    description: 'didKeyEncode clobbers the caller publicKey buffer',
    detectedBy: ['did/does-not-mutate-public-key'],
    visibleToDiff: false,
    mutate: (base) =>
      wrapPort(base, {
        didKeyEncode: async (k) => {
          const r = await base.didKeyEncode(k);
          if (k instanceof Uint8Array && k.length > 0) k[0] = (k[0] ?? 0) ^ 0xff;
          return r;
        },
      }),
  },
  {
    id: 'canonicalize-returns-shared-buffer',
    description: 'canonicalize caches by input and hands every caller the SAME Uint8Array (one caller can corrupt another)',
    detectedBy: ['jcs/output-not-aliased'],
    visibleToDiff: false,
    mutate: (base) => {
      const cache = new Map<string, Uint8Array>();
      return wrapPort(base, {
        canonicalize: async (value) => {
          const r = await base.canonicalize(value);
          if (!r.ok) return r;
          const key = String(JSON.stringify(value));
          const hit = cache.get(key);
          if (hit) return portOk(hit);
          cache.set(key, r.value);
          return r;
        },
      });
    },
  },
  {
    id: 'did-decode-returns-shared-buffer',
    description: 'didKeyDecode caches by did and returns the same Uint8Array to every caller (cache poisoning by mutation)',
    detectedBy: ['did/decode-output-not-aliased'],
    visibleToDiff: false,
    mutate: (base) => {
      const cache = new Map<string, Uint8Array>();
      return wrapPort(base, {
        didKeyDecode: async (did) => {
          const r = await base.didKeyDecode(did);
          if (!r.ok) return r;
          const hit = cache.get(did);
          if (hit) return portOk(hit);
          cache.set(did, r.value);
          return r;
        },
      });
    },
  },
  {
    id: 'sign-aliases-draft-payload',
    description: 'signEnvelope returns an envelope whose payload IS the caller payload object (later caller edits change the signed result)',
    detectedBy: ['sign/output-not-aliased'],
    visibleToDiff: false,
    mutate: (base) =>
      wrapPort(base, {
        signEnvelope: async (d, k) => {
          const r = await base.signEnvelope(d, k);
          return r.ok ? portOk({ ...r.value, payload: d.payload }) : r;
        },
      }),
  },
]);
