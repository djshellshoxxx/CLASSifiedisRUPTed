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
import { ed25519VerifyVariant, type VerifyRelaxation } from './oracles/ed25519-variants.ts';
import { jcsCodePointOrder } from './oracles/jcs-codepoint-order.ts';
import type { EnvelopeDraft, PortResult, PortVerifiedEnvelope, ProtocolPort, SignedEnvelope } from './port.ts';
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

/** Results are deep-frozen by contract; mutants that are not ABOUT freezing keep that property so each breaks exactly one thing. */
const freezeDeep = <T>(x: T): T => {
  if (x !== null && typeof x === 'object' && !Object.isFrozen(x)) {
    Object.freeze(x);
    for (const v of Object.values(x)) freezeDeep(v);
  }
  return x;
};

const wireObject = (raw: string | Uint8Array): Record<string, unknown> | null => {
  try {
    const o = JSON.parse(textOf(raw)) as unknown;
    return o !== null && typeof o === 'object' && !Array.isArray(o) ? (o as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};

const critOf = (raw: string | Uint8Array): string[] => {
  const crit = (wireObject(raw)?.['ext'] as Record<string, unknown> | undefined)?.['crit'];
  return Array.isArray(crit) ? crit.filter((x): x is string => typeof x === 'string') : [];
};

/**
 * A verifier with a more lenient idea of "every critical extension is understood". `lenient(crit, understood)` is true when the
 * mutant would accept; the base then gets a list that makes it agree, otherwise the base's own (correct) rule decides.
 */
const withUnderstoodRule = (base: ProtocolPort, lenient: (crit: readonly string[], understood: readonly string[]) => boolean): ProtocolPort =>
  withVerify(base, (raw, opts) => {
    const understood = opts?.understoodExt ?? [];
    const crit = critOf(raw);
    return base.verifyEnvelope(raw, { ...opts, understoodExt: lenient(crit, understood) ? [...understood, ...crit] : understood });
  });

const stripCidSigDeep = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.map(stripCidSigDeep);
  if (v === null || typeof v !== 'object') return v;
  return Object.fromEntries(Object.entries(v).filter(([k]) => k !== 'cid' && k !== 'sig').map(([k, x]) => [k, stripCidSigDeep(x)]));
};

const sortArraysDeep = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.map(sortArraysDeep).sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
  if (v === null || typeof v !== 'object') return v;
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, sortArraysDeep(x)]));
};

const asBytes = (x: unknown): unknown => (Array.isArray(x) ? Uint8Array.from(x as number[]) : x);

/** Claims whatever the wire says: the classic "forgot to verify" bug. */
function trustWire(raw: string | Uint8Array): PortResult<PortVerifiedEnvelope> | null {
  try {
    const o = JSON.parse(textOf(raw)) as Record<string, unknown>;
    const ext = o['ext'] as Record<string, unknown> | undefined;
    const author = String(o['author']);
    const signerKey = String(ext?.['signerKey'] ?? o['author']);
    return portOk(freezeDeep({ cid: String(o['cid']), author, signerKey, signerIsAuthor: signerKey === author, envelope: o as unknown as SignedEnvelope }));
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

/**
 * Like withNonStrictFallback, but the fallback verifier is the strict one MINUS exactly the one verification property named by
 * `relax` (src/oracles/ed25519-variants.ts, built on the textbook oracle). Small-order keys and R stay rejected, so each such
 * mutant is vulnerable to one forgery shape only and the conformance case that catches it can be named exactly.
 */
const strictMinusOne = (base: ProtocolPort, relax: VerifyRelaxation): ProtocolPort =>
  withVerify(base, async (raw, o) => {
    const r = await base.verifyEnvelope(raw, o);
    if (r.ok || r.error.code !== 'PORT_SIGNATURE_INVALID') return r;
    const input = await signatureInputs(base, raw);
    return input !== null && (await ed25519VerifyVariant(input.sig, input.message, input.key, relax)) ? (trustWire(raw) ?? r) : r;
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
    id: 'verify-cofactored-accepts-mixed-order-r',
    description:
      'signature step falls back to strict-minus-one: the cofactored equation [8][S]B == [8]R + [8][k]A with a mixed-order R tolerated (small-order keys and R, mixed-order keys and S >= L stay rejected): accepts only the mixed-order R wire',
    detectedBy: ['tamper/mixed-order/r-pinned-wire'],
    visibleToDiff: true,
    mutate: (base) => strictMinusOne(base, { cofactored: true, acceptMixedOrderR: true }),
  },
  {
    id: 'verify-no-scalar-bound-check',
    description:
      'signature step falls back to strict-minus-one: S >= L is accepted (S is reduced mod L), everything else strict: accepts the malleable S+L twin of a valid signature and nothing else',
    detectedBy: ['tamper/sig-malleable-S-plus-L'],
    visibleToDiff: true,
    mutate: (base) => strictMinusOne(base, { acceptScalarAtOrAboveOrder: true }),
  },
  {
    id: 'verify-no-torsion-check',
    description:
      'signature step falls back to strict-minus-one: no mixed-order (torsion) check on the key or on R, cofactorless equation, small-order points still rejected: accepts only the mixed-order key wire',
    detectedBy: ['tamper/mixed-order/key-pinned-wire'],
    visibleToDiff: true,
    mutate: (base) => strictMinusOne(base, { acceptMixedOrderKey: true, acceptMixedOrderR: true }),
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
        return r.ok ? portOk(freezeDeep({ ...r.value, signerIsAuthor: true })) : r;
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
          return !r.ok && r.error.code === 'PORT_CANONICALIZATION_FAILED' ? portOk(utf8(String(JSON.stringify(value)))) : r;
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
  {
    id: 'ext-crit-accepts-if-any-understood',
    description: 'verifyEnvelope accepts an envelope with several critical extensions when ANY of them is understood (must be ALL)',
    detectedBy: ['verify/ext-crit-partially-understood'],
    visibleToDiff: true,
    mutate: (base) => withUnderstoodRule(base, (crit, u) => crit.some((c) => u.includes(c))),
  },
  {
    id: 'ext-crit-checks-only-first-member',
    description: 'verifyEnvelope checks only the first ext.crit member against the understood list',
    detectedBy: ['verify/ext-crit-partially-understood'],
    visibleToDiff: true,
    mutate: (base) => withUnderstoodRule(base, (crit, u) => crit.length > 0 && u.includes(crit[0] ?? '')),
  },
  {
    id: 'ext-crit-checks-only-last-member',
    description: 'verifyEnvelope checks only the last ext.crit member against the understood list',
    detectedBy: ['verify/ext-crit-partially-understood-reversed'],
    visibleToDiff: true,
    mutate: (base) => withUnderstoodRule(base, (crit, u) => crit.length > 0 && u.includes(crit[crit.length - 1] ?? '')),
  },
  {
    id: 'ext-understood-case-insensitive',
    description: 'understoodExt names are matched case-insensitively (X-FEATURE understands x-feature)',
    detectedBy: ['verify/ext-crit-understood-case-differs'],
    visibleToDiff: true,
    mutate: (base) => withUnderstoodRule(base, (crit, u) => crit.every((c) => u.some((x) => x.toLowerCase() === c.toLowerCase()))),
  },
  {
    id: 'ext-understood-prefix-match',
    description: 'an understoodExt entry that is a PREFIX of a critical member (x-feat for x-feature) counts as understanding it',
    detectedBy: ['verify/ext-crit-understood-prefix'],
    visibleToDiff: true,
    mutate: (base) => withUnderstoodRule(base, (crit, u) => crit.every((c) => u.some((x) => x !== '' && c.startsWith(x)))),
  },
  {
    id: 'ext-understood-superstring-match',
    description: 'an understoodExt entry that merely STARTS WITH the critical member (x-feature-2 for x-feature) counts as understanding it',
    detectedBy: ['verify/ext-crit-understood-superstring'],
    visibleToDiff: true,
    mutate: (base) => withUnderstoodRule(base, (crit, u) => crit.every((c) => u.some((x) => x.startsWith(c)))),
  },
  {
    id: 'ext-understood-trimmed',
    description: 'understoodExt names are trimmed before matching (" x-feature " understands x-feature)',
    detectedBy: ['verify/ext-crit-understood-padded'],
    visibleToDiff: true,
    mutate: (base) => withUnderstoodRule(base, (crit, u) => crit.every((c) => u.some((x) => x.trim() === c))),
  },
  {
    id: 'ext-empty-understood-list-means-all',
    description: 'an empty understoodExt list is read as "understand everything"',
    detectedBy: ['verify/ext-crit-empty-understood-list'],
    visibleToDiff: true,
    mutate: (base) => withUnderstoodRule(base, (_crit, u) => u.length === 0),
  },
  {
    id: 'verify-signer-is-author-false-when-signer-key-present',
    description: 'signerIsAuthor is false whenever ext.signerKey exists, even when it names the author itself',
    detectedBy: ['verify/signer-key-equals-author'],
    visibleToDiff: true,
    mutate: (base) =>
      withVerify(base, async (raw, opts) => {
        const r = await base.verifyEnvelope(raw, opts);
        if (!r.ok) return r;
        const ext = wireObject(raw)?.['ext'] as Record<string, unknown> | undefined;
        return portOk(freezeDeep({ ...r.value, signerIsAuthor: ext?.['signerKey'] === undefined }));
      }),
  },
  {
    id: 'verify-signer-key-reports-author',
    description: 'signerKey is always reported as the author, so a device-signed envelope hides which key signed',
    detectedBy: ['golden/verify/deviceSigned'],
    visibleToDiff: true,
    mutate: (base) =>
      withVerify(base, async (raw, opts) => {
        const r = await base.verifyEnvelope(raw, opts);
        return r.ok ? portOk(freezeDeep({ ...r.value, signerKey: r.value.author })) : r;
      }),
  },
  {
    id: 'verify-envelope-unfrozen-copy',
    description: 'the verified envelope is a correct but mutable copy (the caller can edit what was verified)',
    detectedBy: ['verify/result-envelope-detached'],
    visibleToDiff: false,
    mutate: (base) =>
      withVerify(base, async (raw, opts) => {
        const r = await base.verifyEnvelope(raw, opts);
        return r.ok ? portOk({ ...r.value, envelope: JSON.parse(JSON.stringify(r.value.envelope)) as SignedEnvelope }) : r;
      }),
  },
  {
    id: 'verify-envelope-shared-object',
    description: 'verifyEnvelope caches results by wire and hands every caller the SAME result object',
    detectedBy: ['verify/result-envelope-detached'],
    visibleToDiff: false,
    mutate: (base) => {
      const cache = new Map<string, PortResult<PortVerifiedEnvelope>>();
      return withVerify(base, async (raw, opts) => {
        if (typeof raw !== 'string' && !(raw instanceof Uint8Array)) return base.verifyEnvelope(raw, opts);
        const key = `${textOf(raw)}\n${JSON.stringify(opts ?? null)}`;
        const hit = cache.get(key);
        if (hit) return hit;
        const r = await base.verifyEnvelope(raw, opts);
        if (r.ok) cache.set(key, r);
        return r;
      });
    },
  },
  {
    id: 'verify-envelope-content-tampered',
    description: 'the verified envelope is not the verified wire (its payload is replaced)',
    detectedBy: ['golden/verify/'],
    visibleToDiff: true,
    mutate: (base) =>
      withVerify(base, async (raw, opts) => {
        const r = await base.verifyEnvelope(raw, opts);
        return r.ok ? portOk(freezeDeep({ ...r.value, envelope: { ...r.value.envelope, payload: {} } })) : r;
      }),
  },
  {
    id: 'sign-result-not-frozen',
    description: 'signEnvelope returns a correct but mutable envelope (it can be edited after it was signed)',
    detectedBy: ['sign/result-deep-frozen'],
    visibleToDiff: false,
    mutate: (base) =>
      wrapPort(base, {
        signEnvelope: async (d, k) => {
          const r = await base.signEnvelope(d, k);
          return r.ok ? portOk(JSON.parse(JSON.stringify(r.value)) as SignedEnvelope) : r;
        },
      }),
  },
  {
    id: 'sign-defaults-missing-members',
    description: 'signEnvelope fills in members the draft lacks (v, type, createdAt, seq, prev, payload) instead of refusing',
    detectedBy: ['sign/reject/missing-'],
    visibleToDiff: true,
    mutate: (base) =>
      wrapPort(base, {
        signEnvelope: (d, k) => {
          if (d === null || typeof d !== 'object') return base.signEnvelope(d, k);
          const defaults = { v: 1, type: 'x', createdAt: '2026-01-01T00:00:00.000Z', seq: 1, prev: null, payload: {} };
          return base.signEnvelope({ ...defaults, ...d } as unknown as EnvelopeDraft, k);
        },
      }),
  },
  {
    id: 'sign-trims-type',
    description: 'signEnvelope trims the type before signing, so the signed type is not the one the caller gave',
    detectedBy: ['sign/accept/type-with-spaces'],
    visibleToDiff: true,
    mutate: (base) =>
      wrapPort(base, { signEnvelope: (d, k) => base.signEnvelope(d !== null && typeof d === 'object' && typeof d.type === 'string' ? { ...d, type: d.type.trim() } : d, k) }),
  },
  {
    id: 'sign-normalizes-created-at',
    description: 'signEnvelope rewrites a valid createdAt to canonical UTC ISO form before signing',
    detectedBy: ['sign/accept/createdAt-'],
    visibleToDiff: true,
    mutate: (base) =>
      wrapPort(base, {
        signEnvelope: (d, k) => {
          const t = d !== null && typeof d === 'object' && typeof d.createdAt === 'string' ? Date.parse(d.createdAt) : Number.NaN;
          return base.signEnvelope(Number.isFinite(t) && d !== null ? { ...d, createdAt: new Date(t).toISOString() } : d, k);
        },
      }),
  },
  {
    id: 'sign-accepts-64-byte-secret',
    description: 'signEnvelope accepts a 64-byte secret (seed||public) by using its first 32 bytes',
    detectedBy: ['sign/reject/secret-64-bytes'],
    visibleToDiff: true,
    mutate: (base) => wrapPort(base, { signEnvelope: (d, k) => base.signEnvelope(d, k instanceof Uint8Array && k.length === 64 ? k.slice(0, 32) : k) }),
  },
  {
    id: 'cid-deep-strips-cid-and-sig',
    description: 'cidOf drops members named cid or sig at EVERY depth (payload content disappears from the hash)',
    detectedBy: ['cid/nested-cid-sig-keys-are-hashed'],
    visibleToDiff: true,
    mutate: (base) => wrapPort(base, { cidOf: (env) => base.cidOf(stripCidSigDeep(env) as Readonly<Record<string, unknown>>) }),
  },
  {
    id: 'verify-trims-unicode-whitespace',
    description: 'verifyEnvelope trims a string wire with String.trim() first, so NBSP, VT, FF and a BOM char before the JSON are tolerated',
    detectedBy: ['verify/strict/whitespace-', 'verify/strict/bom-'],
    visibleToDiff: true,
    mutate: (base) => withVerify(base, (raw, opts) => base.verifyEnvelope(typeof raw === 'string' ? raw.trim() : raw, opts)),
  },
  {
    id: 'verify-strips-bom',
    description: 'verifyEnvelope strips a leading U+FEFF from a string wire before parsing',
    detectedBy: ['verify/strict/bom-'],
    visibleToDiff: true,
    mutate: (base) => withVerify(base, (raw, opts) => base.verifyEnvelope(typeof raw === 'string' ? raw.replace(/^\ufeff/, '') : raw, opts)),
  },
  {
    id: 'verify-accepts-own-proto-member',
    description: 'verifyEnvelope accepts a wire carrying an own __proto__ member (a plain JS copy drops it from cid and signature)',
    detectedBy: ['tamper/proto-member-unsigned/'],
    visibleToDiff: true,
    mutate: (base) =>
      withVerify(base, async (raw, opts) => {
        const r = await base.verifyEnvelope(raw, opts);
        return !r.ok && r.error.code === 'PORT_ENVELOPE_INVALID' && textOf(raw).includes('"__proto__"') ? (trustWire(raw) ?? r) : r;
      }),
  },
  {
    id: 'did-accepts-other-multibase',
    description: 'didKeyDecode treats did:key:u..., f..., Z... (other multibase prefixes) as base58btc z...',
    detectedBy: ['did/reject/decode-multibase-'],
    visibleToDiff: true,
    mutate: (base) => wrapPort(base, { didKeyDecode: (d) => base.didKeyDecode(typeof d === 'string' ? d.replace(/^did:key:[uFfZm]/, 'did:key:z') : d) }),
  },
  {
    id: 'did-lenient-method-and-suffix',
    description: 'didKeyDecode matches the did:key: prefix case-insensitively and ignores a trailing /path or ?query',
    detectedBy: ['did/reject/decode-mixed-case-method', 'did/reject/decode-trailing-slash', 'did/reject/decode-query'],
    visibleToDiff: true,
    mutate: (base) =>
      wrapPort(base, { didKeyDecode: (d) => base.didKeyDecode(typeof d === 'string' ? d.replace(/^did:key:/i, 'did:key:').replace(/[/?].*$/, '') : d) }),
  },
  {
    id: 'jcs-sorts-arrays',
    description: 'canonicalize sorts array elements as well as object members (RFC 8785 keeps array order)',
    detectedBy: ['jcs/accept/array-order-preserved'],
    visibleToDiff: true,
    mutate: (base) => wrapPort(base, { canonicalize: (value) => base.canonicalize(sortArraysDeep(value)) }),
  },
  {
    id: 'jcs-escapes-del-and-line-separators',
    description: 'canonicalize writes U+007F, U+2028 and U+2029 as \\uXXXX escapes instead of literal characters',
    detectedBy: ['jcs/accept/del-literal', 'jcs/accept/u2028-literal'],
    visibleToDiff: true,
    mutate: (base) =>
      wrapPort(base, {
        canonicalize: async (value) => {
          const r = await base.canonicalize(value);
          if (!r.ok) return r;
          const text = new TextDecoder().decode(r.value);
          return portOk(utf8(text.replace(/\u007f/g, '\\u007f').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')));
        },
      }),
  },
  {
    id: 'sha256-accepts-number-array',
    description: 'sha256Base64url accepts a plain number[] as bytes',
    detectedBy: ['sha256/invalid-input/sha256-number-array'],
    visibleToDiff: true,
    mutate: (base) => wrapPort(base, { sha256Base64url: (b) => base.sha256Base64url(asBytes(b) as Uint8Array) }),
  },
  {
    id: 'did-encode-accepts-number-array',
    description: 'didKeyEncode accepts a plain number[] as the public key',
    detectedBy: ['did/invalid-input/didKeyEncode-number-array'],
    visibleToDiff: true,
    mutate: (base) => wrapPort(base, { didKeyEncode: (k) => base.didKeyEncode(asBytes(k) as Uint8Array) }),
  },
]);

/**
 * Mutants that are provably NOT detectable by any conformance case or differential, and say why. They are listed so a reader
 * does not mistake the absence of a detecting case for a gap: each relaxes one verification property whose relaxation cannot
 * change a verdict while the remaining checks are in place. They are not in PORT_MUTANTS (that list asserts "every entry is
 * killed"); conformance.test.ts asserts the opposite for these (the whole suite and every diff stay green).
 */
export interface EquivalentPortMutant {
  readonly id: string;
  readonly description: string;
  /** Why no signature can distinguish it, including the assumption the argument rests on. */
  readonly whyEquivalent: string;
  mutate(base: ProtocolPort): ProtocolPort;
}

export const EQUIVALENT_PORT_MUTANTS: readonly EquivalentPortMutant[] = Object.freeze([
  {
    id: 'verify-lenient-point-decoding',
    description: 'signature step falls back to strict-minus-one with non-canonical point encodings (y >= p, x = 0 with the sign bit set) accepted when decoding the key and R',
    whyEquivalent:
      'Relaxing the canonical-encoding property alone is not forgeable: every non-canonical alias of a point (y + p < 2^255, so y in 0..18, or the x = 0 sign-bit twin) decodes to a small-order or mixed-order point, never a prime-order one ' +
      '(ed25519-variants.test.ts enumerates all of them), and the retained small-order and mixed-order checks reject those. The argument assumes the small-order rejection is applied to the DECODED point: ' +
      'a verifier that blocklists the 8 canonical byte strings instead would accept the two non-canonical identity keys, and tamper/small-order-key/noncanonical-* exist to catch exactly that (a different mutant, not this one).',
    mutate: (base) => strictMinusOne(base, { acceptNonCanonicalEncodings: true }),
  },
]);
