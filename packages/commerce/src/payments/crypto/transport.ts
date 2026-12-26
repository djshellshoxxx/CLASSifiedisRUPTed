// Injected, bounded, fail-closed HTTP access for chain verifier adapters (CTR-COM-001:COM-5).
import { appError, err, ok, type AppError, type Result } from '@classrup/kernel';
import { cryptoVerifierErrors, getChainFinalityPolicy } from './chain-verifier.ts';

export interface ChainHttpRequest {
  readonly url: string;
  readonly method: 'GET' | 'POST';
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly signal: AbortSignal;
  /** Transports should stop reading beyond this; the adapter rejects larger bodies either way. */
  readonly maxResponseBytes: number;
}

export interface ChainHttpResponse {
  readonly status: number;
  readonly body: string;
}

export type ChainTransport = (request: ChainHttpRequest) => Promise<ChainHttpResponse>;

export interface ChainEndpointOptions {
  readonly transport: ChainTransport;
  /** Caller-supplied endpoint; there is no default and no built-in third party. */
  readonly url: string;
  /** For example an own-node Authorization header, supplied at runtime by the caller. */
  readonly headers?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  /** Plain http is otherwise accepted only for loopback and .onion hosts. */
  readonly allowInsecureHttp?: boolean;
  readonly verifierId?: string;
}

export type VerifierFailure =
  | 'transport'
  | 'timeout'
  | 'too_large'
  | 'http_status'
  | 'malformed'
  | 'rpc_error'
  | 'inconsistent'
  | 'wrong_network';

/** Carries no URL, address or txid: those are P2 (PS-068-07.R01). */
export function verifierFailure(reason: VerifierFailure): Result<never, AppError> {
  return err(appError('DEPENDENCY_UNAVAILABLE', { params: { reason } }));
}

export function guardChain(chainId: string, served: string): Result<void, AppError> {
  if (!getChainFinalityPolicy(chainId)?.enabled) {
    return err(cryptoVerifierErrors.make('COMMERCE_CRYPTO_CHAIN_DISABLED', { params: { chainId } }));
  }
  return chainId === served ? ok(undefined) : err(cryptoVerifierErrors.make('COMMERCE_CRYPTO_NO_VERIFIER', { params: { chainId } }));
}

export function invalidTxid(): Result<never, AppError> {
  return err(appError('VALIDATION_FAILED', { fields: [{ path: 'txid', code: 'INVALID_FORMAT' }] }));
}

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

function checkedUrl(options: ChainEndpointOptions, pathsAppended: boolean): string {
  const url = new URL(options.url);
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]' || url.hostname.endsWith('.onion');
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && (local || options.allowInsecureHttp))) {
    throw new Error('chain verifier endpoint must use https');
  }
  if (url.username || url.password || url.hash || (pathsAppended && url.search)) {
    throw new Error('chain verifier endpoint must not carry credentials, a fragment or (for REST) a query');
  }
  return pathsAppended ? url.href.replace(/\/+$/, '') : url.href;
}

export interface ChainEndpoint {
  send(method: 'GET' | 'POST', path: string, body?: string): Promise<Result<ChainHttpResponse, AppError>>;
}

export function createChainEndpoint(options: ChainEndpointOptions, pathsAppended: boolean): ChainEndpoint {
  const base = checkedUrl(options, pathsAppended);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  return {
    async send(method, path, body) {
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timedOut = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          resolve('timeout');
        }, timeoutMs);
      });
      try {
        const response = await Promise.race([
          options.transport({
            url: `${base}${path}`,
            method,
            headers: { ...options.headers, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
            ...(body !== undefined ? { body } : {}),
            signal: controller.signal,
            maxResponseBytes,
          }),
          timedOut,
        ]);
        if (response === 'timeout') return verifierFailure('timeout');
        if (typeof response?.body !== 'string' || !Number.isInteger(response.status)) return verifierFailure('malformed');
        if (response.body.length > maxResponseBytes || new TextEncoder().encode(response.body).byteLength > maxResponseBytes) {
          return verifierFailure('too_large');
        }
        return ok(response);
      } catch (caught) {
        if (caught instanceof ChainResponseTooLargeError) return verifierFailure('too_large');
        return verifierFailure(controller.signal.aborted ? 'timeout' : 'transport');
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

class ChainResponseTooLargeError extends Error {
  constructor() {
    super('chain response too large');
    this.name = 'ChainResponseTooLargeError';
  }
}

/**
 * Transport over an injected fetch. Sends no cookies or referrer, refuses redirects (so headers never
 * reach another host) and stops reading once the size limit is passed.
 */
export function createFetchChainTransport(fetchImpl: typeof fetch): ChainTransport {
  return async (request) => {
    const response = await fetchImpl(request.url, {
      method: request.method,
      headers: { ...request.headers },
      ...(request.body !== undefined ? { body: request.body } : {}),
      signal: request.signal,
      redirect: 'error',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
    });
    const reader = response.body?.getReader();
    if (!reader) return { status: response.status, body: '' };
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let body = '';
    let bytes = 0;
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > request.maxResponseBytes) {
        await reader.cancel();
        throw new ChainResponseTooLargeError();
      }
      body += decoder.decode(chunk.value, { stream: true });
    }
    return { status: response.status, body: body + decoder.decode() };
  };
}

const JSON_STRING_OR_NUMBER_RE = /"[^"\\]*(?:\\.[^"\\]*)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;

/**
 * JSON.parse that keeps every number as its source text, so amounts never pass through a float.
 * Returns undefined for invalid JSON (which JSON cannot otherwise produce).
 */
export function parseExactJson(text: string): unknown {
  try {
    JSON.parse(text);
    return JSON.parse(text.replace(JSON_STRING_OR_NUMBER_RE, (token) => (token.startsWith('"') ? token : `"${token}"`)));
  } catch {
    return undefined;
  }
}
