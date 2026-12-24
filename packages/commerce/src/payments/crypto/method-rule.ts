// PS-068-04.R06: the crypto MethodRulePort, composed with noncustodialDefinitions({ methodRule }).
// It reads only this vault's records and never talks to a chain: a claim it holds is looked up by
// check-driver.ts and released through the F09.S01.M01 callbacks.
import { appError, err, ok, type ReadScope } from '@classrup/kernel';
import { isValidTxid, looksLikeSecret, looksLikeSecretTxRef, paymentClaimRepo, type MethodCheckInput, type MethodRulePort } from '../noncustodial/index.ts';
import { cryptoRequestRepo, type CryptoPaymentRequest } from './request-schema.ts';

export interface CryptoMethodRuleOptions {
  /** True while the user has a verifier configured for the chain. */
  verifierConfigured(chainId: string): boolean;
}

const fail = (code: string) => ok({ status: 'fail' as const, code });

function openRequest(tx: ReadScope, input: MethodCheckInput, nowMs: number): CryptoPaymentRequest | undefined {
  const repo = tx.repo(cryptoRequestRepo);
  let candidates: CryptoPaymentRequest[];
  if (input.cryptoRequestId !== undefined) {
    const named = repo.get(input.cryptoRequestId)?.data;
    candidates = named ? [named] : [];
  } else {
    const found = repo.query({ where: { obligation: `${input.dealId}:${input.obligationId}` }, limit: 200 });
    candidates = found.ok ? found.value.items.map((row) => row.data) : [];
  }
  return candidates.find((r) => r.dealId === input.dealId && r.obligationId === input.obligationId
    && (r.status === 'open' || r.status === 'claimed') && Date.parse(r.expiresAt) > nowMs);
}

/** PS-068 V09: a transaction backs at most one claim of this vault that is still alive or settled. */
function txidTaken(tx: ReadScope, txid: string): boolean | undefined {
  const wanted = txid.toLowerCase();
  let cursor: string | undefined;
  do {
    const page = tx.repo(paymentClaimRepo).query({ limit: 500, ...(cursor ? { cursor } : {}) });
    if (!page.ok) return undefined;
    if (page.value.items.some(({ data }) => data.method === 'crypto' && data.status !== 'failed' && data.status !== 'expired'
      && data.txRef?.toLowerCase() === wanted)) return true;
    cursor = page.value.nextCursor;
  } while (cursor);
  return false;
}

export function cryptoMethodRule(options: CryptoMethodRuleOptions): MethodRulePort {
  return {
    check(input) {
      if (input.method !== 'crypto') return ok({ status: 'pass' });
      const { txRef, note, tx, nowMs } = input;
      // Secrets first, so the answer does not depend on what else is wrong with the claim.
      if ((note !== undefined && looksLikeSecret(note)) || (txRef !== undefined && looksLikeSecretTxRef(txRef))) {
        return fail('COMMERCE_CRYPTO_SECRET_REJECTED');
      }
      if (!tx || nowMs === undefined) return err(appError('DEPENDENCY_UNAVAILABLE'));
      const request = openRequest(tx, input, nowMs);
      if (!request || input.amount.currency !== request.asset
        || BigInt(input.amount.amount) > BigInt(request.amount.amount) - BigInt(request.coveredAmount.amount)) {
        return fail('COMMERCE_CRYPTO_REQUEST_NOT_OPEN');
      }
      if (txRef === undefined || !isValidTxid(request.chainId, txRef)) {
        // 64 hex in another chain's form is not a txid here, so it is treated as a key.
        if (txRef !== undefined && looksLikeSecretTxRef(txRef, request.chainId)) return fail('COMMERCE_CRYPTO_SECRET_REJECTED');
        return fail('COMMERCE_CRYPTO_TXID_INVALID');
      }
      const taken = txidTaken(tx, txRef);
      if (taken === undefined) return err(appError('DEPENDENCY_UNAVAILABLE'));
      if (taken) return fail('COMMERCE_CRYPTO_TX_REUSED');
      const methodRef = { requestId: request.id, requestCid: request.requestCid };
      if (options.verifierConfigured(request.chainId)) return ok({ status: 'hold', reason: 'txid_lookup_pending', methodRef });
      return input.txidAttested === true ? ok({ status: 'pass', methodRef }) : fail('COMMERCE_CLAIM_METHOD_RULE');
    },
  };
}
