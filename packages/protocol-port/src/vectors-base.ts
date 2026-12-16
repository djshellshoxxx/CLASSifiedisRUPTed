// Shared vector plumbing: types, golden-corpus accessors, tiny helpers. Imported by vectors.ts and the vectors-*.ts
// builders (they must not import vectors.ts, so there is no import cycle).
import { cloneJson, hexToBytes } from './bytes.ts';
import type { ConformanceCorpus } from './corpus.ts';
import type { PortErrorCode } from './errors.ts';
import { didKeyFromMulticodec } from './oracles/did-key.ts';
import type { EnvelopeDraft, PortVerifiedEnvelope, SignedEnvelope, VerifyOptions } from './port.ts';

export type Expect = 'ok' | PortErrorCode;
export type Json = Record<string, unknown>;

const GOLDEN_NAMES = ['rootSigned', 'deviceSigned', 'relaySigned'] as const;
const KEY_OF = { rootSigned: 'root', deviceSigned: 'device', relaySigned: 'relay' } as const;
export type GoldenName = (typeof GOLDEN_NAMES)[number];

export const goldenNames = GOLDEN_NAMES;
export const keyNameOf = KEY_OF;
export const goldenEnvelope = (c: ConformanceCorpus, n: GoldenName): SignedEnvelope => c.envelopeGolden.federationEnvelopes[n];
export const goldenSeed = (c: ConformanceCorpus, n: GoldenName): Uint8Array => hexToBytes(c.envelopeGolden.keys[KEY_OF[n]].seedHex);
export const goldenKey = (c: ConformanceCorpus, n: GoldenName) => c.envelopeGolden.keys[KEY_OF[n]];

export function draftOf(env: SignedEnvelope): EnvelopeDraft {
  const { cid: _cid, sig: _sig, ...rest } = cloneJson(env) as SignedEnvelope;
  return rest;
}

export const asJson = (e: SignedEnvelope): Json => cloneJson(e) as unknown as Json;

/** `o` plus an OWN enumerable `__proto__` data property: what JSON.parse of `{"__proto__":...}` makes (an object literal would set the prototype instead). */
export const withOwnProto = (o: Json, value: unknown = 1): Json => {
  const c: Json = { ...o };
  Object.defineProperty(c, '__proto__', { value, enumerable: true, configurable: true, writable: true });
  return c;
};

export const secpDid = (): string => didKeyFromMulticodec(new Uint8Array([0xe7, 0x01, ...new Uint8Array(33).fill(2)]));
export const shortEdDid = (): string => didKeyFromMulticodec(new Uint8Array([0xed, 0x01, ...new Uint8Array(31).fill(3)]));
export const signerKeyOf = (e: SignedEnvelope): string => (typeof e.ext?.['signerKey'] === 'string' ? e.ext['signerKey'] : e.author);

/* ---------------------------------------------------------------- vector shapes */
export interface CanonVector {
  readonly name: string;
  readonly value: () => unknown;
  readonly expect: Expect;
  readonly expectBytes?: Uint8Array;
  readonly expectHex?: string;
}

export interface DidEncodeVector { readonly name: string; readonly bytes: () => Uint8Array; readonly expect: Expect; readonly expectDid?: string }
export interface DidDecodeVector { readonly name: string; readonly did: string; readonly expect: Expect; readonly expectBytes?: Uint8Array }
export interface CidVector { readonly name: string; readonly input: () => unknown; readonly expect: Expect; readonly expectCid?: string }

export interface SignVector {
  readonly name: string;
  readonly draft: () => EnvelopeDraft;
  readonly secretKey: () => Uint8Array;
  readonly expect: Expect;
  readonly expectEnvelope?: SignedEnvelope;
}

export interface VerifyVector {
  readonly name: string;
  readonly wire: () => Promise<string | Uint8Array>;
  readonly opts?: VerifyOptions;
  readonly expect: Expect;
  /** Fields that must match when the verdict is ok (a subset: vectors signed at run time cannot know their cid up front). */
  readonly expectValue?: Partial<Omit<PortVerifiedEnvelope, 'envelope'>>;
}
