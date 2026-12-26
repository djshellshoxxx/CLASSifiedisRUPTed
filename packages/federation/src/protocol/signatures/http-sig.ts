// F11.S01.M03 RFC 9421 HTTP Message Signatures & RFC 9530 Content-Digest (PS-085).
// Consumes SHA-256, Ed25519, base64 from @classrup/security and federationCryptoOps.
import { err, ok, type AppError, type Counter, type Logger, type MetricsRegistry, type Result } from '@classrup/kernel';
import { decodeBase64, encodeBase64 } from '@classrup/security';
import { federationCryptoOps, federationSignatureErrors, type SignableHttpRequestInput } from './envelope.ts';

export const RELAY_REQUEST_TAG = 'classrup/relay-request/v1';
export const REQUEST_WINDOW_SEC = 300;
export const NONCE_TTL_SEC = 600;

const TEXT_ENCODER = new TextEncoder();

export type SignedHttpRequestHeaders = {
  readonly 'Signature-Input': string;
  readonly Signature: string;
  readonly 'Content-Digest': string;
};

export interface VerifiableHttpRequest extends SignableHttpRequestInput {
  readonly headers: Readonly<Record<string, string>>;
}

export type RequestProfile = 'device' | 'relay';

export interface SignRequestOptions {
  readonly profile?: RequestProfile;
  readonly expiresInSec?: number;
}

export interface ResolvedRequestKey {
  readonly publicKey: Uint8Array;
  readonly kind: 'device' | 'peer_relay';
}

export type RequestKeyResolver = (
  keyid: string,
) => ResolvedRequestKey | null | undefined | Promise<ResolvedRequestKey | null | undefined>;

export interface NonceStore {
  checkAndInsert(
    keyid: string,
    nonce: string,
    nowMs: number,
    expiresAtMs?: number,
  ): boolean | Promise<boolean>;
}

export interface VerifyRequestOptions {
  readonly profile?: RequestProfile;
  readonly observability?: {
    readonly metrics?: MetricsRegistry;
    readonly logger?: Logger;
    readonly correlationId?: string;
  };
}

export interface VerifiedHttpRequest {
  readonly keyid: string;
  readonly kind: 'device' | 'peer_relay';
  readonly tag?: string;
}

const SFV_TOKEN_RE = /^[a-zA-Z0-9_.*-]+$/;
const PARAM_NAME_RE = /^[a-z0-9_*-]+$/;
const UINT_RE = /^(?:0|[1-9][0-9]*)$/;
const EMPTY_BYTES = new Uint8Array(0);

function getHeaderCaseInsensitive(headers: Readonly<Record<string, string>> | undefined, name: string): string | undefined {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  let found: string | undefined;
  for (const k in headers) {
    if (!Object.hasOwn(headers, k)) continue;
    if (k.toLowerCase() === target) {
      if (found !== undefined) return undefined; // reject ambiguous duplicate header keys
      found = headers[k];
    }
  }
  return found;
}

function toBodyBytes(body: Uint8Array | string | undefined): Uint8Array | null {
  if (body === undefined) return EMPTY_BYTES;
  if (typeof body === 'string') return body.length === 0 ? EMPTY_BYTES : TEXT_ENCODER.encode(body);
  if (body instanceof Uint8Array) return body;
  return null;
}

export function computeContentDigest(body: Uint8Array | string = ''): string {
  const bytes = toBodyBytes(body);
  if (!bytes) throw new TypeError('Request body must be string or Uint8Array');
  const digest = federationCryptoOps.sha256(bytes);
  return `sha-256=:${encodeBase64(digest)}:`;
}

export function verifyContentDigest(headerValue: string, body: Uint8Array | string = ''): boolean {
  if (typeof headerValue !== 'string') return false;
  const bytes = toBodyBytes(body);
  if (!bytes) return false;
  const expected = federationCryptoOps.sha256(bytes);

  // Parse RFC 9530 dictionary member sha-256=:<base64>:
  const trimmed = headerValue.trim();
  const parts = trimmed.split(',');
  let matchedSha256: Uint8Array | undefined;
  for (const part of parts) {
    const eq = part.indexOf('=');
    if (eq <= 0) return false;
    const alg = part.slice(0, eq).trim().toLowerCase();
    const rawVal = part.slice(eq + 1).trim();
    if (alg === 'sha-256') {
      if (matchedSha256 !== undefined) return false;
      if (!rawVal.startsWith(':') || !rawVal.endsWith(':') || rawVal.length < 3) return false;
      try {
        matchedSha256 = decodeBase64(rawVal.slice(1, -1), 32);
      } catch {
        return false;
      }
    }
  }
  if (!matchedSha256 || matchedSha256.length !== 32) return false;
  let diff = 0;
  for (let i = 0; i < 32; i++) diff |= (matchedSha256[i] ?? 0) ^ (expected[i] ?? 0);
  return diff === 0;
}

function resolveComponentValue(req: SignableHttpRequestInput, url: URL, componentId: string): string | undefined {
  if (componentId === '@method') {
    if (typeof req.method !== 'string' || req.method.length === 0) return undefined;
    return req.method.toUpperCase();
  }
  if (componentId === '@target-uri') return req.targetUri;
  if (componentId === '@authority') return url.host.toLowerCase();
  if (componentId === '@scheme') return url.protocol.slice(0, -1).toLowerCase();
  if (componentId === '@path') return url.pathname;
  if (componentId === '@query') return url.search || '?';
  if (componentId === '@request-target') return `${url.pathname}${url.search}`;
  if (componentId.startsWith('@')) return undefined;
  if (componentId !== componentId.toLowerCase()) return undefined;
  const val = getHeaderCaseInsensitive(req.headers, componentId);
  return val !== undefined ? val.trim() : undefined;
}

export function buildRfc9421SignatureBase(
  req: SignableHttpRequestInput,
  coveredComponents: readonly string[],
  signatureParamsTail: string,
): Result<string, AppError> {
  if (!req || typeof req.method !== 'string' || typeof req.targetUri !== 'string') {
    return err(federationSignatureErrors.make('FEDERATION_REQUEST_SIGNATURE_INVALID'));
  }
  if (!Array.isArray(coveredComponents) || coveredComponents.length === 0) {
    return err(federationSignatureErrors.make('FEDERATION_REQUEST_SIGNATURE_INVALID'));
  }
  let url: URL;
  try {
    url = new URL(req.targetUri);
  } catch {
    return err(federationSignatureErrors.make('FEDERATION_REQUEST_SIGNATURE_INVALID'));
  }
  const seen = new Set<string>();
  const lines: string[] = [];
  for (let i = 0; i < coveredComponents.length; i++) {
    const comp = coveredComponents[i]!;
    if (typeof comp !== 'string' || comp.length === 0 || seen.has(comp) || comp === '@signature-params') {
      return err(federationSignatureErrors.make('FEDERATION_REQUEST_SIGNATURE_INVALID'));
    }
    seen.add(comp);
    const val = resolveComponentValue(req, url, comp);
    if (val === undefined) {
      return err(federationSignatureErrors.make('FEDERATION_REQUEST_SIGNATURE_INVALID'));
    }
    lines.push(`"${comp}": ${val}`);
  }
  lines.push(`"@signature-params": ${signatureParamsTail}`);
  return ok(lines.join('\n'));
}

function isValidSfvTokenChar(s: string): boolean {
  return SFV_TOKEN_RE.test(s);
}

function escapeSfvString(s: string): string | null {
  let needsEscape = false;
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return null;
    if (code === 0x5c || code === 0x22) needsEscape = true;
  }
  return needsEscape ? s.replace(/\\/g, '\\\\').replace(/"/g, '\\"') : s;
}

export function signRequest(
  req: SignableHttpRequestInput,
  key: Uint8Array,
  keyid: string,
  nonce: string,
  nowMs: number,
  options: SignRequestOptions = {},
): Result<SignedHttpRequestHeaders, AppError> {
  if (!(key instanceof Uint8Array) || key.length !== 32) {
    return err(federationSignatureErrors.make('FEDERATION_REQUEST_SIGNATURE_INVALID'));
  }
  if (typeof keyid !== 'string' || keyid.length === 0 || typeof nonce !== 'string' || nonce.length === 0) {
    return err(federationSignatureErrors.make('FEDERATION_REQUEST_SIGNATURE_INVALID'));
  }
  if (!Number.isFinite(nowMs) || nowMs < 0) {
    return err(federationSignatureErrors.make('FEDERATION_REQUEST_SIGNATURE_INVALID'));
  }
  if (!req || typeof req.method !== 'string' || req.method.length === 0 || typeof req.targetUri !== 'string') {
    return err(federationSignatureErrors.make('FEDERATION_REQUEST_SIGNATURE_INVALID'));
  }
  try {
    new URL(req.targetUri);
  } catch {
    return err(federationSignatureErrors.make('FEDERATION_REQUEST_SIGNATURE_INVALID'));
  }

  const escapedKeyId = escapeSfvString(keyid);
  const escapedNonce = escapeSfvString(nonce);
  if (escapedKeyId === null || escapedNonce === null) {
    return err(federationSignatureErrors.make('FEDERATION_REQUEST_SIGNATURE_INVALID'));
  }

  const profile: RequestProfile = options.profile ?? 'device';
  const createdSec = Math.floor(nowMs / 1000);
  let expiresPart = '';
  if (profile === 'device' || options.expiresInSec !== undefined) {
    const expSec = options.expiresInSec ?? REQUEST_WINDOW_SEC;
    if (!Number.isInteger(expSec) || expSec <= 0 || expSec > REQUEST_WINDOW_SEC) {
      return err(federationSignatureErrors.make('FEDERATION_REQUEST_SIGNATURE_INVALID'));
    }
    expiresPart = `;expires=${createdSec + expSec}`;
  }

  let contentDigest: string;
  try {
    contentDigest = computeContentDigest(req.body ?? '');
  } catch {
    return err(federationSignatureErrors.make('FEDERATION_REQUEST_SIGNATURE_INVALID'));
  }

  const tagPart = profile === 'device' ? `;tag="${RELAY_REQUEST_TAG}"` : '';
  const paramsTail = `("@method" "@target-uri" "content-digest");created=${createdSec}${expiresPart};keyid="${escapedKeyId}";nonce="${escapedNonce}";alg="ed25519"${tagPart}`;
  const sigBase = `"@method": ${req.method.toUpperCase()}\n"@target-uri": ${req.targetUri}\n"content-digest": ${contentDigest}\n"@signature-params": ${paramsTail}`;

  let sigBytes: Uint8Array;
  try {
    sigBytes = federationCryptoOps.ed25519Sign(TEXT_ENCODER.encode(sigBase), key);
  } catch {
    return err(federationSignatureErrors.make('FEDERATION_REQUEST_SIGNATURE_INVALID'));
  }

  return ok({
    'Signature-Input': `sig1=${paramsTail}`,
    Signature: `sig1=:${encodeBase64(sigBytes)}:`,
    'Content-Digest': contentDigest,
  });
}

interface ParsedSignatureInput {
  readonly label: string;
  readonly coveredComponents: string[];
  readonly paramsTail: string;
  readonly created: number;
  readonly expires?: number;
  readonly keyid: string;
  readonly nonce: string;
  readonly alg: string;
  readonly tag?: string;
}

function parseQuotedString(src: string, start: number): { value: string; next: number } | null {
  if (src[start] !== '"') return null;
  let i = start + 1;
  let out = '';
  while (i < src.length) {
    const ch = src[i]!;
    if (ch === '\\') {
      if (i + 1 >= src.length) return null;
      const esc = src[i + 1]!;
      if (esc !== '\\' && esc !== '"') return null;
      out += esc;
      i += 2;
    } else if (ch === '"') {
      return { value: out, next: i + 1 };
    } else {
      out += ch;
      i++;
    }
  }
  return null;
}

function parseSignatureInput(header: string): ParsedSignatureInput | null {
  if (typeof header !== 'string' || header.length === 0 || header.length > 4096) return null;
  const trimmed = header.trim();
  const eq = trimmed.indexOf('=');
  if (eq <= 0) return null;
  const label = trimmed.slice(0, eq).trim();
  if (!isValidSfvTokenChar(label)) return null;

  const tail = trimmed.slice(eq + 1).trim();
  if (!tail.startsWith('(')) return null;

  let pos = 1;
  const components: string[] = [];
  while (pos < tail.length) {
    while (pos < tail.length && tail[pos] === ' ') pos++;
    if (tail[pos] === ')') {
      pos++;
      break;
    }
    const parsedStr = parseQuotedString(tail, pos);
    if (!parsedStr || parsedStr.value.length === 0) return null;
    components.push(parsedStr.value);
    pos = parsedStr.next;
    if (tail[pos] === ')') {
      pos++;
      break;
    }
    if (tail[pos] !== ' ') return null;
  }
  if (components.length === 0 || tail[pos - 1] !== ')') return null;

  let created: number | undefined;
  let expires: number | undefined;
  let keyid: string | undefined;
  let nonce: string | undefined;
  let alg: string | undefined;
  let tag: string | undefined;
  const seenParams = new Set<string>();

  while (pos < tail.length) {
    if (tail[pos] !== ';') return null;
    pos++;
    const nameStart = pos;
    while (pos < tail.length && tail[pos] !== '=' && tail[pos] !== ';') pos++;
    const paramName = tail.slice(nameStart, pos);
    if (!PARAM_NAME_RE.test(paramName) || seenParams.has(paramName)) return null;
    seenParams.add(paramName);
    if (tail[pos] !== '=') return null;
    pos++;

    if (tail[pos] === '"') {
      const qs = parseQuotedString(tail, pos);
      if (!qs) return null;
      pos = qs.next;
      if (paramName === 'keyid') keyid = qs.value;
      else if (paramName === 'nonce') nonce = qs.value;
      else if (paramName === 'alg') alg = qs.value;
      else if (paramName === 'tag') tag = qs.value;
    } else {
      const numStart = pos;
      while (pos < tail.length) {
        const ch = tail.charCodeAt(pos);
        if (ch < 48 || ch > 57) break;
        pos++;
      }
      const numStr = tail.slice(numStart, pos);
      if (!UINT_RE.test(numStr)) return null;
      const numVal = Number(numStr);
      if (!Number.isSafeInteger(numVal)) return null;
      if (paramName === 'created') created = numVal;
      else if (paramName === 'expires') expires = numVal;
      else return null;
    }
  }

  if (
    created === undefined ||
    keyid === undefined ||
    keyid.length === 0 ||
    nonce === undefined ||
    nonce.length === 0 ||
    alg !== 'ed25519'
  ) {
    return null;
  }

  return {
    label,
    coveredComponents: components,
    paramsTail: tail,
    created,
    ...(expires !== undefined ? { expires } : {}),
    keyid,
    nonce,
    alg,
    ...(tag !== undefined ? { tag } : {}),
  };
}

function parseSignatureValue(header: string, expectedLabel: string): Uint8Array | null {
  if (typeof header !== 'string' || header.length === 0 || header.length > 1024) return null;
  const trimmed = header.trim();
  const prefix = `${expectedLabel}=:`;
  if (!trimmed.startsWith(prefix) || !trimmed.endsWith(':')) return null;
  const b64 = trimmed.slice(prefix.length, -1);
  try {
    const bytes = decodeBase64(b64, 64);
    return bytes.length === 64 ? bytes : null;
  } catch {
    return null;
  }
}

type RequestOutcomeLabel = 'ok' | 'invalid' | 'stale' | 'replayed';

const REQUEST_OUTCOME_LABELS: Record<RequestOutcomeLabel, { readonly outcome: RequestOutcomeLabel }> = {
  ok: { outcome: 'ok' },
  invalid: { outcome: 'invalid' },
  stale: { outcome: 'stale' },
  replayed: { outcome: 'replayed' },
};

const REQUEST_METRIC_CACHE = new WeakMap<MetricsRegistry, Counter>();

function getRequestMetricCounter(registry: MetricsRegistry): Counter {
  let counter = REQUEST_METRIC_CACHE.get(registry);
  if (!counter) {
    counter = registry.counter({
      name: 'classrup_federation_request_signature_total',
      help: 'Federation RFC 9421 request signature verification outcomes.',
      labels: ['outcome'],
    });
    REQUEST_METRIC_CACHE.set(registry, counter);
  }
  return counter;
}

function recordRequestMetric(
  obs: VerifyRequestOptions['observability'],
  outcome: RequestOutcomeLabel,
): void {
  const metrics = obs?.metrics;
  if (!metrics) return;
  getRequestMetricCounter(metrics).inc(REQUEST_OUTCOME_LABELS[outcome]);
}

export async function verifyRequest(
  req: VerifiableHttpRequest,
  resolveKey: RequestKeyResolver,
  nonceStore: NonceStore,
  nowMs: number,
  options: VerifyRequestOptions = {},
): Promise<Result<VerifiedHttpRequest, AppError>> {
  const fail = (outcome: RequestOutcomeLabel, params?: Record<string, unknown>): Result<VerifiedHttpRequest, AppError> => {
    recordRequestMetric(options.observability, outcome);
    return err(federationSignatureErrors.make('FEDERATION_REQUEST_SIGNATURE_INVALID', params ? { params } : undefined));
  };

  if (!req || typeof req !== 'object' || !req.headers || !Number.isFinite(nowMs)) {
    return fail('invalid');
  }

  const sigInputHeader = getHeaderCaseInsensitive(req.headers, 'Signature-Input');
  const sigHeader = getHeaderCaseInsensitive(req.headers, 'Signature');
  const contentDigestHeader = getHeaderCaseInsensitive(req.headers, 'Content-Digest');
  if (!sigInputHeader || !sigHeader || !contentDigestHeader) {
    return fail('invalid');
  }

  const parsedInput = parseSignatureInput(sigInputHeader);
  if (!parsedInput) {
    return fail('invalid');
  }

  const comps = parsedInput.coveredComponents;
  if (!comps.includes('@method') || !comps.includes('@target-uri') || !comps.includes('content-digest')) {
    return fail('invalid');
  }

  const sigBytes = parseSignatureValue(sigHeader, parsedInput.label);
  if (!sigBytes) {
    return fail('invalid');
  }

  // Enforce profile / tag / expiry constraints
  const profile = options.profile;
  if (profile === 'device') {
    if (parsedInput.tag !== RELAY_REQUEST_TAG || parsedInput.expires === undefined) {
      return fail('invalid');
    }
  } else if (profile === 'relay') {
    if (parsedInput.tag !== undefined) {
      return fail('invalid');
    }
  } else {
    if (parsedInput.tag !== undefined && parsedInput.tag !== RELAY_REQUEST_TAG) {
      return fail('invalid');
    }
    if (parsedInput.tag === RELAY_REQUEST_TAG && parsedInput.expires === undefined) {
      return fail('invalid', { reason: 'missing_expires' });
    }
  }

  // Validate created & expires windows
  const createdMs = parsedInput.created * 1000;
  if (Math.abs(nowMs - createdMs) > REQUEST_WINDOW_SEC * 1000) {
    return fail('stale', { reason: 'created_window' });
  }
  if (parsedInput.expires !== undefined) {
    if (
      parsedInput.expires <= parsedInput.created ||
      parsedInput.expires > parsedInput.created + REQUEST_WINDOW_SEC
    ) {
      return fail('invalid', { reason: 'expires_bound' });
    }
    if (nowMs > parsedInput.expires * 1000) {
      return fail('stale', { reason: 'expired' });
    }
  }

  // Verify Content-Digest matches request body
  if (!verifyContentDigest(contentDigestHeader, req.body ?? '')) {
    return fail('invalid', { reason: 'content_digest' });
  }

  // Resolve verification key
  let resolvedKey: ResolvedRequestKey | null | undefined;
  try {
    resolvedKey = await resolveKey(parsedInput.keyid);
  } catch {
    return fail('invalid', { reason: 'key_resolution' });
  }
  if (
    !resolvedKey ||
    !(resolvedKey.publicKey instanceof Uint8Array) ||
    resolvedKey.publicKey.length !== 32
  ) {
    return fail('invalid', { reason: 'unknown_key' });
  }
  if (profile === 'device' && resolvedKey.kind !== 'device') {
    return fail('invalid', { reason: 'profile_key_mismatch' });
  }
  if (profile === 'relay' && resolvedKey.kind !== 'peer_relay') {
    return fail('invalid', { reason: 'profile_key_mismatch' });
  }
  if (parsedInput.tag === RELAY_REQUEST_TAG && resolvedKey.kind !== 'device') {
    return fail('invalid', { reason: 'tag_key_mismatch' });
  }
  if (resolvedKey.kind === 'device') {
    if (parsedInput.tag !== RELAY_REQUEST_TAG) {
      return fail('invalid', { reason: 'missing_device_tag' });
    }
    if (parsedInput.expires === undefined) {
      return fail('invalid', { reason: 'missing_expires' });
    }
  }

  // Rebuild signature base & verify Ed25519 signature BEFORE recording nonce
  const baseRes = buildRfc9421SignatureBase(req, parsedInput.coveredComponents, parsedInput.paramsTail);
  if (!baseRes.ok) {
    return fail('invalid');
  }
  const sigOk = await federationCryptoOps.ed25519VerifyStrictAsync(
    sigBytes,
    TEXT_ENCODER.encode(baseRes.value),
    resolvedKey.publicKey,
  );
  if (!sigOk) {
    return fail('invalid', { reason: 'bad_signature' });
  }

  // Record & verify nonce replay window (600 s anchored at createdMs) AFTER signature verification
  const expiresAtMs = createdMs + NONCE_TTL_SEC * 1000;
  const freshNonce = await nonceStore.checkAndInsert(parsedInput.keyid, parsedInput.nonce, nowMs, expiresAtMs);
  if (!freshNonce) {
    return fail('replayed', { reason: 'replay' });
  }

  recordRequestMetric(options.observability, 'ok');
  return ok({
    keyid: parsedInput.keyid,
    kind: resolvedKey.kind,
    ...(parsedInput.tag !== undefined ? { tag: parsedInput.tag } : {}),
  });
}

export interface InMemoryNonceStoreOptions {
  readonly ttlMs?: number;
  readonly maxEntries?: number;
  readonly maxEntriesPerKey?: number;
}

interface NonceHeapItem {
  readonly exp: number;
  readonly keyid: string;
  readonly nonce: string;
}

export function createInMemoryNonceStore(options: InMemoryNonceStoreOptions = {}): NonceStore {
  const ttlMs = options.ttlMs ?? NONCE_TTL_SEC * 1000;
  const maxEntries = options.maxEntries ?? 10_000;
  const maxEntriesPerKey = options.maxEntriesPerKey;
  const byKey = new Map<string, Map<string, number>>();
  const heap: NonceHeapItem[] = [];
  let totalEntries = 0;

  const pushHeap = (item: NonceHeapItem): void => {
    let i = heap.length;
    heap.push(item);
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (heap[parent]!.exp <= item.exp) break;
      heap[i] = heap[parent]!;
      i = parent;
    }
    heap[i] = item;
  };

  const popHeap = (): NonceHeapItem | undefined => {
    const n = heap.length;
    if (n === 0) return undefined;
    const min = heap[0]!;
    const last = heap.pop()!;
    if (n > 1) {
      let i = 0;
      const half = (n - 1) >> 1;
      while (i < half) {
        let child = (i << 1) + 1;
        const right = child + 1;
        if (right < n - 1 && heap[right]!.exp < heap[child]!.exp) child = right;
        if (last.exp <= heap[child]!.exp) break;
        heap[i] = heap[child]!;
        i = child;
      }
      heap[i] = last;
    }
    return min;
  };

  const compactHeap = (): void => {
    heap.length = 0;
    for (const [k, bucket] of byKey) {
      for (const [nonce, exp] of bucket) {
        heap.push({ exp, keyid: k, nonce });
      }
    }
    for (let i = (heap.length >> 1) - 1; i >= 0; i--) {
      let idx = i;
      const item = heap[idx]!;
      const half = heap.length >> 1;
      while (idx < half) {
        let child = (idx << 1) + 1;
        const right = child + 1;
        if (right < heap.length && heap[right]!.exp < heap[child]!.exp) child = right;
        if (item.exp <= heap[child]!.exp) break;
        heap[idx] = heap[child]!;
        idx = child;
      }
      heap[idx] = item;
    }
  };

  const pruneExpired = (nowMs: number): void => {
    while (heap.length > 0 && heap[0]!.exp <= nowMs) {
      const top = popHeap()!;
      const bucket = byKey.get(top.keyid);
      if (bucket && bucket.get(top.nonce) === top.exp) {
        bucket.delete(top.nonce);
        totalEntries--;
        if (bucket.size === 0) byKey.delete(top.keyid);
      }
    }
    if (heap.length > Math.max(maxEntries * 2, 1024)) {
      compactHeap();
    }
  };

  return {
    checkAndInsert(keyid: string, nonce: string, nowMs: number, expiresAtMs?: number): boolean {
      let bucket = byKey.get(keyid);
      const existingExp = bucket?.get(nonce);
      if (existingExp !== undefined) {
        if (existingExp > nowMs) {
          return false;
        }
        bucket!.delete(nonce);
        totalEntries--;
        if (bucket!.size === 0) {
          byKey.delete(keyid);
          bucket = undefined;
        }
      }

      if (maxEntriesPerKey !== undefined && bucket && bucket.size >= maxEntriesPerKey) {
        pruneExpired(nowMs);
        bucket = byKey.get(keyid);
        if (bucket && bucket.size >= maxEntriesPerKey) {
          return false;
        }
      }

      if (totalEntries >= maxEntries) {
        pruneExpired(nowMs);
        bucket = byKey.get(keyid);
        if (totalEntries >= maxEntries) {
          let largestKey: string | undefined;
          let largestBucket: Map<string, number> | undefined;
          for (const [k, b] of byKey) {
            if (!largestBucket || b.size > largestBucket.size) {
              largestKey = k;
              largestBucket = b;
            }
          }
          const fairShare = Math.max(1, Math.floor(maxEntries / Math.max(2, byKey.size)));
          if (
            !largestBucket ||
            largestKey === undefined ||
            largestKey === keyid ||
            largestBucket.size <= fairShare
          ) {
            return false;
          }
          const oldestNonce = largestBucket.keys().next().value;
          if (oldestNonce === undefined) return false;
          largestBucket.delete(oldestNonce);
          totalEntries--;
          if (largestBucket.size === 0) byKey.delete(largestKey);
        }
      }

      if (!bucket) {
        bucket = new Map<string, number>();
        byKey.set(keyid, bucket);
      }
      const nextExp = expiresAtMs ?? nowMs + ttlMs;
      bucket.set(nonce, nextExp);
      totalEntries++;
      pushHeap({ exp: nextExp, keyid, nonce });
      return true;
    },
  };
}
