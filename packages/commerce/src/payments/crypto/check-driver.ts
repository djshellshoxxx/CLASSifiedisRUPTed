// Runs chain checks for the payee's requests. Every lookup happens here, outside any storage
// transaction, and only while chain_lookup consent is granted for the endpoint (PS-068-02 V15).
import { appError, err, ok, type AppError, type Result } from '@classrup/kernel';
import { cryptoVerifierErrors, type ChainVerifierPort } from './chain-verifier.ts';
import { checkChainPayment } from './check-payment.ts';
import type { ApplyOutcome, CryptoRequestModule, DueChainCheck, HeldTxid } from './payment-request.ts';
import type { VerifierTrust } from './request-schema.ts';

/** privacy.consent.check for purpose chain_lookup (F10.S01.M01), scoped to one endpoint. */
export interface ChainLookupConsentPort {
  check(input: { readonly purpose: 'chain_lookup'; readonly endpoint: string }):
    | { readonly granted: boolean }
    | Promise<{ readonly granted: boolean }>;
}

export interface ConfiguredChainVerifier {
  readonly verifier: ChainVerifierPort;
  /** The user-chosen endpoint consent is asked for. */
  readonly endpoint: string;
  readonly trust: VerifierTrust;
}

export interface CryptoCheckDriverOptions {
  readonly requests: CryptoRequestModule;
  readonly consent: ChainLookupConsentPort;
  /** Undefined when the user configured no verifier for the chain: nothing is looked up. */
  verifierFor(chainId: string): ConfiguredChainVerifier | undefined;
  /** Runs a command or query as the local principal and returns the handler output. */
  run(name: string, input: unknown, options?: { readonly idempotencyKey?: string }): Promise<Result<unknown, AppError>>;
  readonly clock: { now(): number };
}

export interface CreateRequestInput {
  readonly dealId: string;
  readonly obligationId: string;
  readonly chainId: string;
  readonly asset: string;
  readonly address: string;
  readonly amount: { readonly amount: string; readonly currency: string };
  readonly validForMs?: number;
}

export interface TickReport {
  readonly checked: number;
  readonly applied: number;
  /** Claims left untouched: no verifier, no consent, or a lookup or apply error. */
  readonly skipped: readonly { readonly claimId: string; readonly reason: string }[];
}

const MANUAL_REFRESH_PER_MINUTE = 3;

const hasConsent = async (consent: ChainLookupConsentPort, endpoint: string): Promise<boolean> => {
  try {
    return (await consent.check({ purpose: 'chain_lookup', endpoint })).granted === true;
  } catch {
    return false;
  }
};

/** Asks for consent again before every single lookup, so a withdrawal takes effect at once. */
function consentGated(configured: ConfiguredChainVerifier, consent: ChainLookupConsentPort): ChainVerifierPort {
  const { verifier, endpoint } = configured;
  const guarded = async <T>(look: () => Promise<Result<T, AppError>>): Promise<Result<T, AppError>> =>
    (await hasConsent(consent, endpoint)) ? look() : err(appError('PRECONDITION_FAILED', { params: { reason: 'chain_lookup_consent' } }));
  return {
    verifierId: verifier.verifierId,
    tip: (chainId) => guarded(() => verifier.tip(chainId)),
    tx: (chainId, txid) => guarded(() => verifier.tx(chainId, txid)),
    finalized: (chainId) => guarded(() => verifier.finalized(chainId)),
  };
}

export function createCryptoCheckDriver(options: CryptoCheckDriverOptions) {
  const { requests, consent } = options;
  const refreshes = new Map<string, number[]>();
  let running: Promise<Result<TickReport, AppError>> | undefined;

  async function dueChecks(claimId?: string): Promise<Result<readonly DueChainCheck[], AppError>> {
    const res = await options.run('commerce.crypto_observation.due', claimId ? { claimId } : {});
    return res.ok ? ok((res.value as { items: DueChainCheck[] }).items) : res;
  }

  async function look(item: DueChainCheck): Promise<Result<ApplyOutcome, AppError>> {
    const configured = options.verifierFor(item.request.chainId);
    if (!configured || configured.verifier.verifierId === '') {
      return err(cryptoVerifierErrors.make('COMMERCE_CRYPTO_NO_VERIFIER', { params: { chainId: item.request.chainId } }));
    }
    const check = await checkChainPayment(consentGated(configured, consent), item.request);
    if (!check.ok) return check;
    const token = requests.stage({
      claimId: item.claimId,
      requestId: item.requestId,
      observationRevision: item.observationRevision,
      check: check.value,
      verifierTrust: configured.trust,
    });
    try {
      const applied = await options.run('commerce.crypto_observation.apply', { token });
      return applied.ok ? ok(applied.value as ApplyOutcome) : applied;
    } finally {
      requests.unstage(token);
    }
  }

  /** PS-068-04.R06: release a held claim once the verifier has seen its txid; the hold sweep discards the rest. */
  async function lookHeld(item: HeldTxid): Promise<Result<ApplyOutcome, AppError>> {
    const configured = options.verifierFor(item.chainId);
    if (!configured || configured.verifier.verifierId === '') {
      return err(cryptoVerifierErrors.make('COMMERCE_CRYPTO_NO_VERIFIER', { params: { chainId: item.chainId } }));
    }
    let tx;
    try {
      tx = await consentGated(configured, consent).tx(item.chainId, item.txid);
    } catch {
      return err(appError('DEPENDENCY_UNAVAILABLE', { params: { reason: 'transport' } }));
    }
    if (!tx.ok) return tx;
    if (!tx.value.found) return err(appError('NOT_FOUND', { params: { reason: 'txid_lookup_pending' } }));
    const token = requests.stageRelease(item.claimId);
    try {
      const released = await options.run('commerce.crypto_observation.apply', { token });
      return released.ok ? ok(released.value as ApplyOutcome) : released;
    } finally {
      requests.unstage(token);
    }
  }

  async function runTick(): Promise<Result<TickReport, AppError>> {
    const res = await options.run('commerce.crypto_observation.due', {});
    if (!res.ok) return res;
    const due = res.value as { items: DueChainCheck[]; held?: HeldTxid[] };
    let checked = 0;
    let applied = 0;
    const skipped: { claimId: string; reason: string }[] = [];
    for (const item of due.held ?? []) {
      const released = await lookHeld(item);
      if (!released.ok) {
        skipped.push({ claimId: item.claimId, reason: String(released.error.params['reason'] ?? released.error.code) });
        continue;
      }
      checked++;
      if (released.value.outcome === 'applied') applied++;
    }
    for (const item of due.items) {
      const res = await look(item);
      if (!res.ok) {
        skipped.push({ claimId: item.claimId, reason: String(res.error.params['reason'] ?? res.error.code) });
        continue;
      }
      checked++;
      if (res.value.outcome === 'applied') applied++;
    }
    return ok({ checked, applied, skipped });
  }

  return {
    /**
     * Creates the payee's request with the verifier's current tip. Without a verifier or consent the
     * request carries no tip, and its transactions are then never shown as confirmed.
     */
    async createRequest(input: CreateRequestInput, run: { readonly idempotencyKey: string }): Promise<Result<unknown, AppError>> {
      const configured = options.verifierFor(input.chainId);
      if (configured && configured.verifier.verifierId !== '' && (await hasConsent(consent, configured.endpoint))) {
        let tip;
        try {
          tip = await consentGated(configured, consent).tip(input.chainId);
        } catch {
          return err(appError('DEPENDENCY_UNAVAILABLE', { params: { reason: 'transport' } }));
        }
        // A verifier that should answer and did not: retry rather than create a request that cannot settle.
        if (!tip.ok) return tip;
        requests.noteTip(input.chainId, tip.value.height);
      }
      return options.run('commerce.crypto_request.create', input, run);
    },

    /** One pass over everything due. Overlapping calls share the pass already running. */
    tick(): Promise<Result<TickReport, AppError>> {
      running ??= runTick().finally(() => {
        running = undefined;
      });
      return running;
    },

    /** commerce.crypto_observation.refresh: one claim, at most 3 times a minute (V10). */
    async refresh(claimId: string): Promise<Result<ApplyOutcome, AppError>> {
      const items = await dueChecks(claimId);
      if (!items.ok) return items;
      const item = items.value[0];
      if (!item) return err(appError('NOT_FOUND'));
      const now = options.clock.now();
      const recent = (refreshes.get(claimId) ?? []).filter((at) => now - at < 60_000);
      if (recent.length >= MANUAL_REFRESH_PER_MINUTE) return err(appError('RATE_LIMITED', { retryAfterMs: 60_000 - (now - recent[0]!) }));
      refreshes.set(claimId, [...recent, now]);
      return look(item);
    },
  };
}
