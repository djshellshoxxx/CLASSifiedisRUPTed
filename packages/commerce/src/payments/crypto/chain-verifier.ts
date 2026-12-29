import { defineErrors, err, ok, type AppError, type Result } from '@classrup/kernel';
import type { CryptoClaimStatus, CryptoMatchResult, FinalityPolicyId } from '../noncustodial/index.ts';

export type { CryptoClaimStatus, CryptoMatchResult, FinalityPolicyId };

export const CRYPTO_MODULE = 'F09.S01.M03' as const;

export const DEFAULT_CHAIN_IDS = ['bitcoin-mainnet', 'ethereum-mainnet'] as const;
export type DefaultChainId = (typeof DEFAULT_CHAIN_IDS)[number];

export interface ChainFinalityPolicy {
  readonly chainId: string;
  readonly finalityPolicy: FinalityPolicyId;
  /** Bitcoin uses 6 confirmations; EVM uses the finalized tag (0 = checkpoint tag, never N of 0). */
  readonly requiredConfirmations: number;
  readonly enabled: boolean;
}

/** CTR-COM-001:COM-5 default finality policies; all other chains disabled until configured. */
export const CHAIN_FINALITY_POLICIES: Readonly<Record<string, ChainFinalityPolicy>> = Object.freeze({
  'bitcoin-mainnet': Object.freeze({
    chainId: 'bitcoin-mainnet',
    finalityPolicy: 'btc-6-conf',
    requiredConfirmations: 6,
    enabled: true,
  }),
  'ethereum-mainnet': Object.freeze({
    chainId: 'ethereum-mainnet',
    finalityPolicy: 'evm-finalized-tag',
    requiredConfirmations: 0,
    enabled: true,
  }),
});

export function getChainFinalityPolicy(chainId: string): ChainFinalityPolicy | undefined {
  return Object.hasOwn(CHAIN_FINALITY_POLICIES, chainId) ? CHAIN_FINALITY_POLICIES[chainId] : undefined;
}

export const cryptoVerifierErrors = defineErrors({
  COMMERCE_CRYPTO_CHAIN_DISABLED: { status: 422, retryable: false },
  COMMERCE_CRYPTO_NO_VERIFIER: { status: 409, retryable: false },
});

export interface ChainBlockRef {
  readonly height: number;
  readonly hash: string;
}

export interface ChainTxOutput {
  readonly address: string;
  /** Asset minor units, exact. */
  readonly amount: string;
  /** Set for native transfers; token transfers are identified by `contract`. */
  readonly asset?: string;
  readonly contract?: string;
}

export interface ChainTxObservation {
  readonly found: boolean;
  /** Every visible transfer. When present it replaces the single toAddress/amount/asset/contract. */
  readonly outputs?: readonly ChainTxOutput[];
  /**
   * Value may have moved where the adapter cannot see it: 'native' for internal transfers of a contract
   * call, 'all' while a contract call is pending. A mismatch is then unverified, not failed.
   */
  readonly unseenTransfers?: 'native' | 'all';
  readonly toAddress?: string;
  readonly amount?: string;
  readonly asset?: string;
  readonly contract?: string;
  readonly blockHeight?: number;
  readonly blockHash?: string;
  readonly reverted?: boolean;
}

/**
 * CTR-COM-001:COM-5 / PS-068-04 ChainVerifierPort.
 * Adapters: own-node, esplora, evm-jsonrpc, relay. With no verifier configured, crypto claims stay
 * `claimed` (honest unverified) and are never auto-confirmed.
 */
export interface ChainVerifierPort {
  readonly verifierId: string;
  tip(chainId: string): Promise<Result<ChainBlockRef, AppError>>;
  tx(chainId: string, txid: string): Promise<Result<ChainTxObservation, AppError>>;
  finalized(chainId: string): Promise<Result<ChainBlockRef, AppError>>;
}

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
  readonly trust: 'user-node' | 'user-endpoint' | 'relay-signed';
}

/** Fail-closed default stub when no ChainVerifierPort adapter is configured. */
export function createUnconfiguredChainVerifier(): ChainVerifierPort {
  const refuse = (chainId: string): Result<never, AppError> => {
    if (!getChainFinalityPolicy(chainId)?.enabled) {
      return err(cryptoVerifierErrors.make('COMMERCE_CRYPTO_CHAIN_DISABLED', { params: { chainId } }));
    }
    return err(cryptoVerifierErrors.make('COMMERCE_CRYPTO_NO_VERIFIER', { params: { chainId } }));
  };
  return {
    verifierId: '',
    async tip(chainId) {
      return refuse(chainId);
    },
    async tx(chainId) {
      return refuse(chainId);
    },
    async finalized(chainId) {
      return refuse(chainId);
    },
  };
}

export interface EvaluateChainFinalityInput {
  readonly chainId: string;
  readonly expectedAddress: string;
  readonly expectedAmount: string;
  readonly expectedAsset: string;
  readonly expectedContract?: string;
  readonly chainTipAtCreation?: number;
  readonly verifierConfigured: boolean;
  readonly tip?: ChainBlockRef;
  readonly tx?: ChainTxObservation;
  readonly finalizedCheckpoint?: ChainBlockRef;
}

export interface EvaluateChainFinalityResult {
  readonly status: CryptoClaimStatus;
  readonly verificationSource: 'self' | 'chain';
  readonly finalityPolicy?: FinalityPolicyId;
  readonly confirmations: number;
  readonly requiredConfirmations: number;
  readonly matchResult: CryptoMatchResult;
  readonly label: string;
  /** Sum paid to the expected address in the expected asset, when it could be read. */
  readonly receivedAmount?: string;
}

const UNSIGNED_INT_RE = /^\d+$/;

function isValidBlockHeight(height: number): boolean {
  return Number.isSafeInteger(height) && height >= 0;
}

type TransferMatch = { readonly result: 'match' | 'underpaid' | 'wrong_address' | 'wrong_asset'; readonly received?: string };

/** Bech32 is case-insensitive; base58 is not. */
function sameBtcAddress(a: string, b: string): boolean {
  const norm = (s: string) => (/^BC1[0-9A-Z]+$/.test(s) ? s.toLowerCase() : s);
  return norm(a) === norm(b);
}

function matchTransfer(tx: ChainTxObservation, input: EvaluateChainFinalityInput, isEvm: boolean): TransferMatch {
  const sameAddress = (a: string | undefined) =>
    a !== undefined &&
    (isEvm ? a.toLowerCase() === input.expectedAddress.toLowerCase() : sameBtcAddress(a, input.expectedAddress));
  const sameAsset = (t: { readonly asset?: string; readonly contract?: string }) => {
    if (input.expectedContract === undefined) return t.contract === undefined && t.asset === input.expectedAsset;
    const contract = isEvm ? t.contract?.toLowerCase() : t.contract;
    const expected = isEvm ? input.expectedContract.toLowerCase() : input.expectedContract;
    // In a transfer list the contract alone identifies the token.
    return contract === expected && (tx.outputs !== undefined || tx.asset === input.expectedAsset);
  };
  const transfers =
    tx.outputs ?? [{ address: tx.toAddress, amount: tx.amount, asset: tx.asset, contract: tx.contract }];
  const toPayee = transfers.filter((t) => sameAddress(t.address));
  if (toPayee.length === 0) return { result: 'wrong_address' };
  const inAsset = toPayee.filter(sameAsset);
  if (inAsset.length === 0) return { result: 'wrong_asset' };
  let total = 0n;
  for (const t of inAsset) {
    if (t.amount === undefined || !UNSIGNED_INT_RE.test(t.amount)) return { result: 'underpaid' };
    total += BigInt(t.amount);
  }
  return { result: total < BigInt(input.expectedAmount) ? 'underpaid' : 'match', received: total.toString() };
}

/**
 * Pure COM-5 / COM-7 finality evaluator. Without a configured verifier, returns honest unverified
 * `claimed` with `verificationSource: 'self'`.
 */
export function evaluateChainFinality(input: EvaluateChainFinalityInput): EvaluateChainFinalityResult {
  const policy = getChainFinalityPolicy(input.chainId);
  if (!policy || !policy.enabled) {
    return {
      status: 'failed',
      verificationSource: 'self',
      confirmations: 0,
      requiredConfirmations: 0,
      matchResult: 'none',
      label: 'chain disabled',
    };
  }
  if (!input.verifierConfigured || !input.tx || !input.tip) {
    return {
      status: 'claimed',
      verificationSource: 'self',
      finalityPolicy: policy.finalityPolicy,
      confirmations: 0,
      requiredConfirmations: policy.requiredConfirmations,
      matchResult: 'none',
      label: 'claimed (unverified)',
    };
  }
  if (!UNSIGNED_INT_RE.test(input.expectedAmount)) {
    return {
      status: 'failed',
      verificationSource: 'chain',
      finalityPolicy: policy.finalityPolicy,
      confirmations: 0,
      requiredConfirmations: policy.requiredConfirmations,
      matchResult: 'none',
      label: 'invalid expected amount',
    };
  }
  if (!isValidBlockHeight(input.tip.height)) {
    return {
      status: 'failed',
      verificationSource: 'chain',
      finalityPolicy: policy.finalityPolicy,
      confirmations: 0,
      requiredConfirmations: policy.requiredConfirmations,
      matchResult: 'none',
      label: 'invalid block height',
    };
  }

  const tx = input.tx;
  if (!tx.found) {
    return {
      status: 'failed',
      verificationSource: 'chain',
      finalityPolicy: policy.finalityPolicy,
      confirmations: 0,
      requiredConfirmations: policy.requiredConfirmations,
      matchResult: 'absent',
      label: 'transaction does not match request',
    };
  }
  if (tx.reverted) {
    return {
      status: 'failed',
      verificationSource: 'chain',
      finalityPolicy: policy.finalityPolicy,
      confirmations: 0,
      requiredConfirmations: policy.requiredConfirmations,
      matchResult: 'reverted',
      label: 'transaction does not match request',
    };
  }
  const isEvm = policy.finalityPolicy === 'evm-finalized-tag';
  const { result: match, received } = matchTransfer(tx, input, isEvm);
  const paid = received !== undefined ? { receivedAmount: received } : {};
  if (match !== 'match') {
    const unverifiable =
      tx.unseenTransfers === 'all' || (tx.unseenTransfers === 'native' && input.expectedContract === undefined);
    return {
      status: unverifiable ? 'claimed' : 'failed',
      verificationSource: unverifiable ? 'self' : 'chain',
      finalityPolicy: policy.finalityPolicy,
      confirmations: 0,
      requiredConfirmations: policy.requiredConfirmations,
      matchResult: unverifiable ? 'none' : match,
      label: unverifiable ? 'claimed (unverified)' : 'transaction does not match request',
      ...(unverifiable ? {} : paid),
    };
  }
  if (tx.blockHeight === undefined) {
    return {
      status: 'pending_confirmation',
      verificationSource: 'chain',
      finalityPolicy: policy.finalityPolicy,
      confirmations: 0,
      requiredConfirmations: policy.requiredConfirmations,
      matchResult: 'match',
      ...paid,
      label: 'pending confirmation',
    };
  }
  if (!isValidBlockHeight(tx.blockHeight)) {
    return {
      status: 'failed',
      verificationSource: 'chain',
      finalityPolicy: policy.finalityPolicy,
      confirmations: 0,
      requiredConfirmations: policy.requiredConfirmations,
      matchResult: 'none',
      label: 'invalid block height',
    };
  }
  if (input.chainTipAtCreation !== undefined && tx.blockHeight <= input.chainTipAtCreation) {
    return {
      status: 'failed',
      verificationSource: 'chain',
      finalityPolicy: policy.finalityPolicy,
      confirmations: 0,
      requiredConfirmations: policy.requiredConfirmations,
      matchResult: 'before_request',
      label: 'transaction does not match request',
    };
  }

  const confirmations = Math.max(0, input.tip.height - tx.blockHeight + 1);
  if (policy.finalityPolicy === 'btc-6-conf') {
    if (confirmations >= policy.requiredConfirmations) {
      return {
        status: 'final',
        verificationSource: 'chain',
        finalityPolicy: policy.finalityPolicy,
        confirmations,
        requiredConfirmations: policy.requiredConfirmations,
        matchResult: 'match',
      ...paid,
        label: 'final per your verifier',
      };
    }
    return {
      status: confirmations > 0 ? 'confirmed' : 'pending_confirmation',
      verificationSource: 'chain',
      finalityPolicy: policy.finalityPolicy,
      confirmations,
      requiredConfirmations: policy.requiredConfirmations,
      matchResult: 'match',
      ...paid,
      label: `confirmed ${confirmations} of ${policy.requiredConfirmations} per your verifier`,
    };
  }

  const isFinalized =
    input.finalizedCheckpoint !== undefined &&
    isValidBlockHeight(input.finalizedCheckpoint.height) &&
    tx.blockHeight <= input.finalizedCheckpoint.height;
  if (isFinalized) {
    return {
      status: 'final',
      verificationSource: 'chain',
      finalityPolicy: policy.finalityPolicy,
      confirmations,
      requiredConfirmations: 0,
      matchResult: 'match',
      ...paid,
      label: 'final per your verifier',
    };
  }
  return {
    status: confirmations > 0 ? 'confirmed' : 'pending_confirmation',
    verificationSource: 'chain',
    finalityPolicy: policy.finalityPolicy,
    confirmations,
    requiredConfirmations: 0,
    matchResult: 'match',
    ...paid,
    label: confirmations > 0 ? 'awaiting finalized checkpoint' : 'pending confirmation',
  };
}

export interface MockChainVerifierFixtures {
  readonly verifierId?: string;
  readonly tips?: Readonly<Record<string, ChainBlockRef>>;
  readonly finalized?: Readonly<Record<string, ChainBlockRef>>;
  readonly txs?: Readonly<Record<string, ChainTxObservation>>;
}

export interface MockChainVerifier extends ChainVerifierPort {
  setTip(chainId: string, ref: ChainBlockRef): void;
  setFinalized(chainId: string, ref: ChainBlockRef): void;
  setTx(chainId: string, txid: string, obs: ChainTxObservation): void;
}

/** Deterministic in-memory ChainVerifierPort test adapter (pure TS, no network or Node globals). */
export function createMockChainVerifier(fixtures: MockChainVerifierFixtures = {}): MockChainVerifier {
  const tips = new Map<string, ChainBlockRef>(Object.entries(fixtures.tips ?? {}));
  const finalized = new Map<string, ChainBlockRef>(Object.entries(fixtures.finalized ?? {}));
  const txs = new Map<string, ChainTxObservation>(Object.entries(fixtures.txs ?? {}));

  const ensureEnabled = (chainId: string): Result<ChainFinalityPolicy, AppError> => {
    const policy = getChainFinalityPolicy(chainId);
    if (!policy?.enabled) {
      return err(cryptoVerifierErrors.make('COMMERCE_CRYPTO_CHAIN_DISABLED', { params: { chainId } }));
    }
    return ok(policy);
  };

  return {
    verifierId: fixtures.verifierId ?? 'mock-chain-verifier@1.0',
    setTip(chainId, ref) {
      tips.set(chainId, ref);
    },
    setFinalized(chainId, ref) {
      finalized.set(chainId, ref);
    },
    setTx(chainId, txid, obs) {
      txs.set(`${chainId}:${txid}`, obs);
    },
    async tip(chainId) {
      const enabled = ensureEnabled(chainId);
      if (!enabled.ok) return enabled;
      const found = tips.get(chainId);
      return found ? ok(found) : err(cryptoVerifierErrors.make('COMMERCE_CRYPTO_NO_VERIFIER', { params: { chainId } }));
    },
    async tx(chainId, txid) {
      const enabled = ensureEnabled(chainId);
      if (!enabled.ok) return enabled;
      const found = txs.get(`${chainId}:${txid}`);
      return ok(found ?? { found: false });
    },
    async finalized(chainId) {
      const enabled = ensureEnabled(chainId);
      if (!enabled.ok) return enabled;
      const found = finalized.get(chainId);
      return found ? ok(found) : err(cryptoVerifierErrors.make('COMMERCE_CRYPTO_NO_VERIFIER', { params: { chainId } }));
    },
  };
}
