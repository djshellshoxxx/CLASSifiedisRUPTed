import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CHAIN_FINALITY_POLICIES,
  DEFAULT_CHAIN_IDS,
  createMockChainVerifier,
  createUnconfiguredChainVerifier,
  cryptoVerifierErrors,
  evaluateChainFinality,
  getChainFinalityPolicy,
  type ChainVerifierPort,
} from './index.ts';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const BTC_TXID = 'a'.repeat(64);
const EVM_TXID = `0x${'b'.repeat(64)}`;
const BTC_ADDR = 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq';
const EVM_ADDR = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed';
const USDC_CONTRACT = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';

describe('CTR-COM-001:COM-5 ChainVerifierPort', () => {
  it('defines default finality policies for Bitcoin (6 conf) and Ethereum-family (finalized tag) and disables other chains', () => {
    expect(DEFAULT_CHAIN_IDS).toEqual(['bitcoin-mainnet', 'ethereum-mainnet']);
    expect(getChainFinalityPolicy('bitcoin-mainnet')).toEqual({
      chainId: 'bitcoin-mainnet',
      finalityPolicy: 'btc-6-conf',
      requiredConfirmations: 6,
      enabled: true,
    });
    expect(getChainFinalityPolicy('ethereum-mainnet')).toEqual({
      chainId: 'ethereum-mainnet',
      finalityPolicy: 'evm-finalized-tag',
      requiredConfirmations: 0,
      enabled: true,
    });
    expect(getChainFinalityPolicy('solana-mainnet')).toBeUndefined();
    expect(CHAIN_FINALITY_POLICIES['bitcoin-mainnet']?.requiredConfirmations).toBe(6);
  });

  it('unconfigured default verifier fails closed and never auto-confirms', async () => {
    const verifier: ChainVerifierPort = createUnconfiguredChainVerifier();
    expect(verifier.verifierId).toBe('');
    const tip = await verifier.tip('bitcoin-mainnet');
    expect(tip.ok).toBe(false);
    if (!tip.ok) expect(tip.error.code).toBe('COMMERCE_CRYPTO_NO_VERIFIER');

    const tx = await verifier.tx('bitcoin-mainnet', BTC_TXID);
    expect(tx.ok).toBe(false);
    if (!tx.ok) expect(tx.error.code).toBe('COMMERCE_CRYPTO_NO_VERIFIER');

    const fin = await verifier.finalized('ethereum-mainnet');
    expect(fin.ok).toBe(false);
    if (!fin.ok) expect(fin.error.code).toBe('COMMERCE_CRYPTO_NO_VERIFIER');

    const disabled = await verifier.tip('dogecoin-mainnet');
    expect(disabled.ok).toBe(false);
    if (!disabled.ok) expect(disabled.error.code).toBe('COMMERCE_CRYPTO_CHAIN_DISABLED');

    const evalNoVerifier = evaluateChainFinality({
      chainId: 'bitcoin-mainnet',
      expectedAddress: BTC_ADDR,
      expectedAmount: '125000',
      expectedAsset: 'BTC',
      verifierConfigured: false,
    });
    expect(evalNoVerifier).toMatchObject({
      status: 'claimed',
      verificationSource: 'self',
      confirmations: 0,
      label: 'claimed (unverified)',
    });
    expect(cryptoVerifierErrors.has('COMMERCE_CRYPTO_NO_VERIFIER')).toBe(true);
    expect(cryptoVerifierErrors.has('COMMERCE_CRYPTO_CHAIN_DISABLED')).toBe(true);
  });

  it('tracks Bitcoin confirmations from pending through confirmed (N/6) to final (6/6)', async () => {
    const mock = createMockChainVerifier({
      verifierId: 'esplora-mock@1.0',
      tips: { 'bitcoin-mainnet': { height: 871200, hash: '0'.repeat(64) } },
      txs: {
        [`bitcoin-mainnet:${BTC_TXID}`]: {
          found: true,
          toAddress: BTC_ADDR,
          amount: '125000',
          asset: 'BTC',
          blockHeight: 871200,
          blockHash: '1'.repeat(64),
          reverted: false,
        },
      },
    });

    const tip1 = await mock.tip('bitcoin-mainnet');
    expect(tip1.ok).toBe(true);
    const tx1 = await mock.tx('bitcoin-mainnet', BTC_TXID);
    expect(tx1.ok).toBe(true);
    if (!tip1.ok || !tx1.ok) return;

    const c1 = evaluateChainFinality({
      chainId: 'bitcoin-mainnet',
      expectedAddress: BTC_ADDR,
      expectedAmount: '125000',
      expectedAsset: 'BTC',
      chainTipAtCreation: 871199,
      verifierConfigured: true,
      tip: tip1.value,
      tx: tx1.value,
    });
    expect(c1).toMatchObject({
      status: 'confirmed',
      confirmations: 1,
      requiredConfirmations: 6,
      finalityPolicy: 'btc-6-conf',
      matchResult: 'match',
      verificationSource: 'chain',
      label: 'confirmed 1 of 6 per your verifier',
    });

    mock.setTip('bitcoin-mainnet', { height: 871205, hash: '2'.repeat(64) });
    const tip6 = await mock.tip('bitcoin-mainnet');
    if (!tip6.ok) return;
    const c6 = evaluateChainFinality({
      chainId: 'bitcoin-mainnet',
      expectedAddress: BTC_ADDR,
      expectedAmount: '125000',
      expectedAsset: 'BTC',
      chainTipAtCreation: 871199,
      verifierConfigured: true,
      tip: tip6.value,
      tx: tx1.value,
    });
    expect(c6).toMatchObject({
      status: 'final',
      confirmations: 6,
      requiredConfirmations: 6,
      matchResult: 'match',
      verificationSource: 'chain',
      label: 'final per your verifier',
    });
  });

  it('tracks Ethereum-family finalized tag (awaiting finalized checkpoint until block <= finalized)', async () => {
    const mock = createMockChainVerifier({
      verifierId: 'evm-mock@1.0',
      tips: { 'ethereum-mainnet': { height: 21000010, hash: '0x' + '1'.repeat(64) } },
      finalized: { 'ethereum-mainnet': { height: 21000000, hash: '0x' + '0'.repeat(64) } },
      txs: {
        [`ethereum-mainnet:${EVM_TXID}`]: {
          found: true,
          toAddress: EVM_ADDR,
          amount: '45000000',
          asset: 'USDC',
          contract: USDC_CONTRACT,
          blockHeight: 21000005,
          blockHash: '0x' + '2'.repeat(64),
          reverted: false,
        },
      },
    });

    const tip = await mock.tip('ethereum-mainnet');
    const tx = await mock.tx('ethereum-mainnet', EVM_TXID);
    const fin = await mock.finalized('ethereum-mainnet');
    if (!tip.ok || !tx.ok || !fin.ok) throw new Error('unexpected mock error');

    const awaiting = evaluateChainFinality({
      chainId: 'ethereum-mainnet',
      expectedAddress: EVM_ADDR,
      expectedAmount: '45000000',
      expectedAsset: 'USDC',
      expectedContract: USDC_CONTRACT,
      chainTipAtCreation: 20999999,
      verifierConfigured: true,
      tip: tip.value,
      tx: tx.value,
      finalizedCheckpoint: fin.value,
    });
    expect(awaiting).toMatchObject({
      status: 'confirmed',
      finalityPolicy: 'evm-finalized-tag',
      requiredConfirmations: 0,
      matchResult: 'match',
      receivedAmount: '45000000',
      label: 'awaiting finalized checkpoint',
    });

    const zeroConf = evaluateChainFinality({
      chainId: 'ethereum-mainnet',
      expectedAddress: EVM_ADDR,
      expectedAmount: '45000000',
      expectedAsset: 'USDC',
      expectedContract: USDC_CONTRACT,
      chainTipAtCreation: 20999999,
      verifierConfigured: true,
      tip: { height: 21000004, hash: '0x' + '1'.repeat(64) },
      tx: tx.value,
      finalizedCheckpoint: fin.value,
    });
    expect(zeroConf).toMatchObject({
      status: 'pending_confirmation',
      confirmations: 0,
      matchResult: 'match',
      receivedAmount: '45000000',
      label: 'pending confirmation',
    });

    mock.setFinalized('ethereum-mainnet', { height: 21000005, hash: '0x' + '2'.repeat(64) });
    const fin2 = await mock.finalized('ethereum-mainnet');
    if (!fin2.ok) throw new Error('unexpected mock error');
    const finalized = evaluateChainFinality({
      chainId: 'ethereum-mainnet',
      expectedAddress: EVM_ADDR,
      expectedAmount: '45000000',
      expectedAsset: 'USDC',
      expectedContract: USDC_CONTRACT,
      chainTipAtCreation: 20999999,
      verifierConfigured: true,
      tip: tip.value,
      tx: tx.value,
      finalizedCheckpoint: fin2.value,
    });
    expect(finalized).toMatchObject({
      status: 'final',
      matchResult: 'match',
      receivedAmount: '45000000',
      label: 'final per your verifier',
    });
  });

  it('rejects mismatched transactions with exact COM-7 failure reasons', () => {
    const tip = { height: 871210, hash: '0'.repeat(64) };
    const baseTx: import('./index.ts').ChainTxObservation = {
      found: true,
      toAddress: BTC_ADDR,
      amount: '125000',
      asset: 'BTC',
      blockHeight: 871201,
      blockHash: '1'.repeat(64),
      reverted: false,
    };

    const cases: Array<[string, Partial<import('./index.ts').ChainTxObservation>, string, number?]> = [
      ['underpaid', { amount: '121000' }, 'underpaid', 871199],
      ['wrong_address', { toAddress: 'bc1qother' }, 'wrong_address', 871199],
      ['wrong_asset', { asset: 'ETH' }, 'wrong_asset', 871199],
      ['before_request', { blockHeight: 871199 }, 'before_request', 871199],
      ['reverted', { reverted: true }, 'reverted', 871199],
      ['absent', { found: false }, 'absent', 871199],
    ];
    for (const [label, patch, reason, tipAtCreation] of cases) {
      const res = evaluateChainFinality({
        chainId: 'bitcoin-mainnet',
        expectedAddress: BTC_ADDR,
        expectedAmount: '125000',
        expectedAsset: 'BTC',
        chainTipAtCreation: tipAtCreation,
        verifierConfigured: true,
        tip,
        tx: { ...baseTx, ...patch },
      });
      expect(res.status, label).toBe('failed');
      expect(res.matchResult, label).toBe(reason);
    }

    // Wrong token contract on ERC-20 -> wrong_asset
    const wrongContract = evaluateChainFinality({
      chainId: 'ethereum-mainnet',
      expectedAddress: EVM_ADDR,
      expectedAmount: '45000000',
      expectedAsset: 'USDC',
      expectedContract: USDC_CONTRACT,
      chainTipAtCreation: 20999999,
      verifierConfigured: true,
      tip: { height: 21000010, hash: '0x' + '1'.repeat(64) },
      finalizedCheckpoint: { height: 21000005, hash: '0x' + '2'.repeat(64) },
      tx: {
        found: true,
        toAddress: EVM_ADDR,
        amount: '45000000',
        asset: 'USDC',
        contract: '0x000000000000000000000000000000000000dead',
        blockHeight: 21000005,
        blockHash: '0x' + '2'.repeat(64),
        reverted: false,
      },
    });
    expect(wrongContract.status).toBe('failed');
    expect(wrongContract.matchResult).toBe('wrong_asset');
  });

  it('rejects invalid expectedAmount values without throwing', () => {
    const tip = { height: 871210, hash: '0'.repeat(64) };
    const tx: import('./index.ts').ChainTxObservation = {
      found: true,
      toAddress: BTC_ADDR,
      amount: '125000',
      asset: 'BTC',
      blockHeight: 871201,
      blockHash: '1'.repeat(64),
      reverted: false,
    };
    for (const badAmount of ['', '-1', '1.5', '100abc', ' 100', 'NaN']) {
      const res = evaluateChainFinality({
        chainId: 'bitcoin-mainnet',
        expectedAddress: BTC_ADDR,
        expectedAmount: badAmount,
        expectedAsset: 'BTC',
        verifierConfigured: true,
        tip,
        tx,
      });
      expect(res.status, badAmount).toBe('failed');
      expect(res.matchResult, badAmount).toBe('none');
    }
  });

  it('compares EVM addresses and contracts case-insensitively and rejects unexpected tx.contract', () => {
    const tip = { height: 21000010, hash: '0x' + '1'.repeat(64) };
    const fin = { height: 21000005, hash: '0x' + '2'.repeat(64) };
    const lowerMatch = evaluateChainFinality({
      chainId: 'ethereum-mainnet',
      expectedAddress: EVM_ADDR,
      expectedAmount: '45000000',
      expectedAsset: 'USDC',
      expectedContract: USDC_CONTRACT,
      chainTipAtCreation: 20999999,
      verifierConfigured: true,
      tip,
      finalizedCheckpoint: fin,
      tx: {
        found: true,
        toAddress: EVM_ADDR.toLowerCase(),
        amount: '45000000',
        asset: 'USDC',
        contract: USDC_CONTRACT.toLowerCase(),
        blockHeight: 21000005,
        blockHash: '0x' + '2'.repeat(64),
        reverted: false,
      },
    });
    expect(lowerMatch.status).toBe('final');
    expect(lowerMatch.matchResult).toBe('match');

    const unexpectedContract = evaluateChainFinality({
      chainId: 'ethereum-mainnet',
      expectedAddress: EVM_ADDR,
      expectedAmount: '45000000',
      expectedAsset: 'ETH',
      chainTipAtCreation: 20999999,
      verifierConfigured: true,
      tip,
      finalizedCheckpoint: fin,
      tx: {
        found: true,
        toAddress: EVM_ADDR,
        amount: '45000000',
        asset: 'ETH',
        contract: USDC_CONTRACT,
        blockHeight: 21000005,
        blockHash: '0x' + '2'.repeat(64),
        reverted: false,
      },
    });
    expect(unexpectedContract.status).toBe('failed');
    expect(unexpectedContract.matchResult).toBe('wrong_asset');
  });

  it('uses Object.hasOwn for chain finality policy lookup', () => {
    expect(getChainFinalityPolicy('toString')).toBeUndefined();
    expect(getChainFinalityPolicy('constructor')).toBeUndefined();
    expect(getChainFinalityPolicy('__proto__')).toBeUndefined();
  });

  it('rejects invalid blockHeight and tip.height values', () => {
    const baseTx: import('./index.ts').ChainTxObservation = {
      found: true,
      toAddress: BTC_ADDR,
      amount: '125000',
      asset: 'BTC',
      blockHeight: 871201,
      blockHash: '1'.repeat(64),
      reverted: false,
    };
    const badTip = evaluateChainFinality({
      chainId: 'bitcoin-mainnet',
      expectedAddress: BTC_ADDR,
      expectedAmount: '125000',
      expectedAsset: 'BTC',
      verifierConfigured: true,
      tip: { height: -1, hash: '0'.repeat(64) },
      tx: baseTx,
    });
    expect(badTip.status).toBe('failed');
    expect(badTip.matchResult).toBe('none');

    const badTipFloat = evaluateChainFinality({
      chainId: 'bitcoin-mainnet',
      expectedAddress: BTC_ADDR,
      expectedAmount: '125000',
      expectedAsset: 'BTC',
      verifierConfigured: true,
      tip: { height: Number.NaN, hash: '0'.repeat(64) },
      tx: baseTx,
    });
    expect(badTipFloat.status).toBe('failed');

    const badBlock = evaluateChainFinality({
      chainId: 'bitcoin-mainnet',
      expectedAddress: BTC_ADDR,
      expectedAmount: '125000',
      expectedAsset: 'BTC',
      verifierConfigured: true,
      tip: { height: 871210, hash: '0'.repeat(64) },
      tx: { ...baseTx, blockHeight: -5 },
    });
    expect(badBlock.status).toBe('failed');
    expect(badBlock.matchResult).toBe('none');

    const badCheckpoint = evaluateChainFinality({
      chainId: 'ethereum-mainnet',
      expectedAddress: EVM_ADDR,
      expectedAmount: '45000000',
      expectedAsset: 'ETH',
      chainTipAtCreation: 20999999,
      verifierConfigured: true,
      tip: { height: 21000010, hash: '0x' + '1'.repeat(64) },
      finalizedCheckpoint: { height: Number.POSITIVE_INFINITY, hash: '0x' + '2'.repeat(64) },
      tx: {
        found: true,
        toAddress: EVM_ADDR,
        amount: '45000000',
        asset: 'ETH',
        blockHeight: 21000005,
        blockHash: '0x' + '2'.repeat(64),
        reverted: false,
      },
    });
    expect(badCheckpoint.status).toBe('confirmed');
  });

  it('uses no browser-only or Node-only globals in runtime source files', () => {
    for (const file of ['chain-verifier.ts', 'index.ts']) {
      const src = readFileSync(join(HERE, file), 'utf8');
      expect(src, file).not.toMatch(/\b(window|document|localStorage|indexedDB|process\.env|node:fs|node:crypto|Buffer\.from)\b/);
    }
  });
});
