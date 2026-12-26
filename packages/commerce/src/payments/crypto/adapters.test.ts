import { describe, expect, it } from 'vitest';
import {
  checkChainPayment,
  createBitcoinRpcChainVerifier,
  createEsploraChainVerifier,
  createEvmRpcChainVerifier,
  createFetchChainTransport,
  type ChainCheckRequest,
  type ChainHttpRequest,
  type ChainHttpResponse,
  type ChainTransport,
  type ChainVerifierPort,
} from './index.ts';

const GENESIS = '000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f';
const TXID = 'a'.repeat(64);
const BLOCK = 'b'.repeat(64);
const TIP = 'c'.repeat(64);
const ADDR = 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq';
const OTHER = 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4';
const btc: ChainCheckRequest = { chainId: 'bitcoin-mainnet', txid: TXID, expectedAddress: ADDR, expectedAmount: '125000', expectedAsset: 'BTC' };
const reply = (body: unknown, status = 200): ChainHttpResponse => ({ status, body: typeof body === 'string' ? body : JSON.stringify(body) });

async function outcome(verifier: ChainVerifierPort, request: ChainCheckRequest): Promise<string> {
  const res = await checkChainPayment(verifier, request);
  return res.ok ? `${res.value.status}/${res.value.matchResult}` : `error:${String(res.error.params['reason'] ?? res.error.code)}`;
}

function esplora(overrides: Record<string, ChainHttpResponse> = {}): ChainVerifierPort {
  const routes: Record<string, ChainHttpResponse> = {
    '/block-height/0': reply(GENESIS),
    '/blocks/tip/hash': reply(TIP),
    [`/block/${TIP}`]: reply({ id: TIP, height: 871206 }),
    '/block-height/871201': reply(BLOCK),
    [`/tx/${TXID}`]: reply({
      txid: TXID,
      vout: [
        { scriptpubkey_address: ADDR, value: 100000 },
        { scriptpubkey_address: ADDR, value: 25000 },
        { scriptpubkey_address: OTHER, value: 999 },
      ],
      status: { confirmed: true, block_height: 871201, block_hash: BLOCK },
    }),
    ...overrides,
  };
  return createEsploraChainVerifier({
    url: 'https://esplora.test/api/',
    transport: async (req) => routes[req.url.slice('https://esplora.test/api'.length)] ?? reply('no route', 404),
  });
}

describe('CTR-COM-001:COM-5 Esplora adapter', () => {
  it('sums the payee outputs to 6 confirmations, and maps only real chain facts to COM-7 reasons', async () => {
    expect(await outcome(esplora(), btc)).toBe('final/match');
    expect(await outcome(esplora(), { ...btc, expectedAmount: '125001' })).toBe('failed/underpaid');
    expect(await outcome(esplora({ [`/tx/${TXID}`]: reply('Transaction not found', 404) }), btc)).toBe('failed/absent');
  });

  it('fails closed on wrong network, stale block, odd responses, oversize, timeout and transport errors', async () => {
    expect(await outcome(esplora({ '/block-height/0': reply('f'.repeat(64)) }), btc)).toBe('error:wrong_network');
    expect(await outcome(esplora({ '/block-height/871201': reply(TIP) }), btc)).toBe('error:inconsistent');
    expect(await outcome(esplora({ [`/tx/${TXID}`]: reply('<html>', 200) }), btc)).toBe('error:malformed');
    expect(await outcome(esplora({ [`/tx/${TXID}`]: reply('not here', 404) }), btc)).toBe('error:http_status');
    const bounded = (transport: ChainTransport) =>
      createEsploraChainVerifier({ url: 'https://esplora.test', transport, timeoutMs: 5, maxResponseBytes: 8 });
    expect(await outcome(bounded(async () => reply(GENESIS)), btc)).toBe('error:too_large');
    expect(await outcome(bounded(() => new Promise(() => {})), btc)).toBe('error:timeout');
    expect(await outcome(bounded(async () => { throw new Error('offline'); }), btc)).toBe('error:transport');
    expect(() => createEsploraChainVerifier({ url: 'http://esplora.test', transport: async () => reply('') })).toThrow(/https/);
  });

  it('reads through an injected fetch without cookies or redirects', async () => {
    let init: RequestInit | undefined;
    const transport = createFetchChainTransport(async (_url, options) => {
      init = options;
      return new Response('ok');
    });
    const request = { url: 'https://x.test', method: 'GET', headers: {}, signal: new AbortController().signal, maxResponseBytes: 2 } as const;
    expect(await transport(request)).toEqual({ status: 200, body: 'ok' });
    expect(init).toMatchObject({ redirect: 'error', credentials: 'omit' });
    await expect(transport({ ...request, maxResponseBytes: 1 })).rejects.toThrow(/too large/);
    const streamedOversize = createEsploraChainVerifier({
      url: 'https://esplora.test',
      transport: createFetchChainTransport(async () => new Response('x'.repeat(100))),
      maxResponseBytes: 8,
    });
    expect(await outcome(streamedOversize, btc)).toBe('error:too_large');
  });
});

describe('CTR-COM-001:COM-5 own-node Bitcoin JSON-RPC adapter', () => {
  const node = (tx: { result?: string; error?: unknown }): ChainVerifierPort =>
    createBitcoinRpcChainVerifier({
      url: 'http://127.0.0.1:8332',
      transport: async (req: ChainHttpRequest) => {
        const { id, method } = JSON.parse(req.body!) as { id: string; method: string };
        const ok = (result: string) => reply(`{"result":${result},"id":"${id}"}`);
        if (method === 'getblockchaininfo') {
          return ok(`{"chain":"main","blocks":871202,"bestblockhash":"${TIP}","initialblockdownload":false}`);
        }
        if (method === 'getblockheader') return ok(`{"hash":"${BLOCK}","height":871201,"confirmations":2}`);
        return tx.result !== undefined ? ok(tx.result) : reply({ error: tx.error, id });
      },
    });
  const paid = (value: string) =>
    `{"txid":"${TXID}","blockhash":"${BLOCK}","vout":[{"value":${value},"scriptPubKey":{"address":"${ADDR}"}}]}`;

  it('reads BTC decimals as exact satoshis and counts confirmations', async () => {
    expect(await outcome(node({ result: paid('0.00125000') }), btc)).toBe('confirmed/match');
    expect(await outcome(node({ result: paid('0.00124999') }), btc)).toBe('failed/underpaid');
    expect(await outcome(node({ result: paid('90000000.00000001') }), { ...btc, expectedAmount: '9000000000000001' })).toBe('confirmed/match');
    expect(await outcome(node({ result: paid('1.25e-3') }), btc)).toBe('error:malformed');
  });

  it('treats -5 as absent only when the node can actually tell', async () => {
    const missing = (message: string) => node({ error: { code: -5, message } });
    expect(await outcome(missing('No such mempool or blockchain transaction. Use gettransaction for wallet transactions.'), btc)).toBe('failed/absent');
    expect(await outcome(missing('No such mempool transaction. Use -txindex or provide a block hash.'), btc)).toBe('error:rpc_error');
  });
});

describe('CTR-COM-001:COM-5 CTR-COM-001:COM-7 Ethereum JSON-RPC adapter', () => {
  const hex = (c: string) => `0x${c.repeat(64)}`;
  const PAYEE = `0x${'1'.repeat(40)}`;
  const TOKEN = `0x${'2'.repeat(40)}`;
  const eth: ChainCheckRequest = { chainId: 'ethereum-mainnet', txid: hex('a'), expectedAddress: PAYEE, expectedAmount: '45000000', expectedAsset: 'USDC', expectedContract: TOKEN };
  const transfer = {
    address: TOKEN,
    topics: ['0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef', hex('3'), `0x${'0'.repeat(24)}${'1'.repeat(40)}`],
    data: `0x${(45000000).toString(16).padStart(64, '0')}`,
  };
  const chain = (o: { status?: string; chainId?: string; finalized?: string } = {}): ChainVerifierPort =>
    createEvmRpcChainVerifier({
      url: 'https://evm.test/v1',
      transport: async (req) => {
        const { id, method, params } = JSON.parse(req.body!) as { id: string; method: string; params: unknown[] };
        const block = (n: string) => ({ number: n, hash: hex('b') });
        const results: Record<string, unknown> = {
          eth_chainId: o.chainId ?? '0x1',
          eth_getTransactionByHash: { hash: hex('a'), to: TOKEN, value: '0x0', input: '0xa9059cbb', blockNumber: '0x64' },
          eth_getTransactionReceipt: { transactionHash: hex('a'), status: o.status ?? '0x1', blockNumber: '0x64', blockHash: hex('b'), logs: [transfer] },
          eth_getBlockByNumber: block(params[0] === 'latest' ? '0x6e' : params[0] === 'finalized' ? (o.finalized ?? '0x69') : '0x64'),
        };
        return reply({ jsonrpc: '2.0', id, result: results[method] });
      },
    });

  it('matches an ERC-20 log, follows the finalized tag and reports reverts', async () => {
    expect(await outcome(chain(), eth)).toBe('final/match');
    expect(await outcome(chain({ finalized: '0x63' }), eth)).toBe('confirmed/match');
    expect(await outcome(chain({ status: '0x0' }), eth)).toBe('failed/reverted');
  });

  it('does not decide on a foreign chain or on native transfers it cannot see', async () => {
    expect(await outcome(chain({ chainId: '0x5' }), eth)).toBe('error:wrong_network');
    const { expectedContract: _token, ...native } = eth;
    expect(await outcome(chain(), { ...native, expectedAsset: 'ETH' })).toBe('claimed/none');
  });
});
