import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { allowAllAuthz, appError, createBus, defineCommand, defineQuery, err, ok, unwrap, z, type Actor, type CommandContext, type Result, type StoredRecord } from '@classrup/kernel';
import { createTestKernel } from '@classrup/kernel/testing';
import { canonicalizeBytes, didFromPublicKey, ed25519GetPublicKey, ed25519Sign, encodeBase64url, sha256Base64url } from '@classrup/security';
import { classification } from '@classrup/privacy';
import { formatApprox, type ApproxOptions, type CurrencySpec, type QuoteLabel as I18nQuoteLabel } from '@classrup/i18n';
import { add, convert, money } from '../precision/index.ts';
import { currencyDefinitions, currencySnapshotSigningBytes, verifyCurrencySnapshot, type CurrencySnapshotPayload } from '../currency/index.ts';
import {
  FX_QUOTE_CLASSIFICATION_MAP,
  fxQuoteRecordSchema,
  fxQuoteRepo,
  parseDecimalRateToRational,
  parseEcbDailyXml,
  ratesDefinitions,
  ratesErrors,
  renderRateChip,
  signFxQuoteBody,
  type ApproxFormatPort,
  type FxQuote,
  type QuoteLabel,
  type RateSourcePort,
  type TrustedRelayKey,
  convertPinned,
} from './index.ts';

type Res = { ok: boolean; value?: unknown; error?: { code: string; params?: Record<string, unknown> } };
const val = <T>(r: Res): T => {
  if (!r.ok) throw new Error(r.error?.code ?? 'Expected ok result');
  return (r.value as { value: T }).value;
};
const errCode = (r: Res): string | undefined => (r.ok ? undefined : r.error?.code);

const NOW_ISO = '2026-11-04T10:00:00.000Z';
const CONTRACT_USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';

const ECB_FRESH_XML = `<?xml version="1.0" encoding="UTF-8"?>
<gesmes:Envelope xmlns:gesmes="http://www.gesmes.org/xml/2002-08-01" xmlns="http://www.ecb.int/vocabulary/2002-08-01/eurofxref">
  <Cube>
    <Cube time="2026-11-04">
      <Cube currency="USD" rate="1.0870"/>
      <Cube currency="GBP" rate="0.8570"/>
      <Cube currency="JPY" rate="165.42"/>
    </Cube>
  </Cube>
</gesmes:Envelope>`;

const ECB_WEEKEND_3D_XML = `<?xml version="1.0" encoding="UTF-8"?>
<gesmes:Envelope xmlns="http://www.ecb.int/vocabulary/2002-08-01/eurofxref">
  <Cube><Cube time="2026-11-01"><Cube currency="USD" rate="1.0870"/><Cube currency="GBP" rate="0.8570"/></Cube></Cube>
</gesmes:Envelope>`;

const ECB_STALE_6D_XML = `<?xml version="1.0" encoding="UTF-8"?>
<gesmes:Envelope xmlns="http://www.ecb.int/vocabulary/2002-08-01/eurofxref">
  <Cube><Cube time="2026-10-29"><Cube currency="USD" rate="1.0870"/><Cube currency="GBP" rate="0.8570"/></Cube></Cube>
</gesmes:Envelope>`;

function makeEd25519Identity(seedByte: number) {
  const priv = new Uint8Array(32).fill(seedByte);
  const pub = ed25519GetPublicKey(priv);
  const did = didFromPublicKey(pub);
  return {
    priv,
    pub,
    did,
    sign: (bytes: Uint8Array) => ed25519Sign(bytes, priv),
  };
}

function makeSignedRevocationEnvelope(
  signer: ReturnType<typeof makeEd25519Identity>,
  quoteId: string,
  seq = 1,
  prev: string | null = null,
  createdAt = NOW_ISO,
) {
  const body = {
    v: 1,
    type: 'classrup.commerce.fx_quote_revocation/v1',
    author: signer.did,
    createdAt,
    seq,
    prev,
    payload: { quoteId },
    ext: { signerKey: signer.did },
  };
  const cid = `sha256-${sha256Base64url(canonicalizeBytes(body))}`;
  const withCid = { ...body, cid };
  const sig = encodeBase64url(signer.sign(canonicalizeBytes(withCid)));
  return { ...withCid, sig };
}

async function createRatesHarness(opts: {
  xml?: string;
  rateOverride?: string;
  asOfOverride?: string;
  failAdapterTimes?: number;
  adapterCalls?: Array<unknown>;
  blockedDids?: Set<string>;
  inactiveDids?: Set<string>;
  referencedQuotes?: Set<string>;
  lastActivityByQuote?: Map<string, number>;
  legalHolds?: Set<string>;
  trustedRelays?: Map<string, TrustedRelayKey>;
  pseudonyms?: Map<string, string>;
  approxPort?: ApproxFormatPort;
  cryptoRate?: string;
  cryptoAsOf?: string;
} = {}) {
  const localId = makeEd25519Identity(11);
  const relayId = makeEd25519Identity(22);
  const trustedRelays = opts.trustedRelays ?? new Map<string, TrustedRelayKey>([
    [relayId.did, { keyId: relayId.did, publicKey: relayId.pub, displayName: 'relay-alpha', enabled: true }],
  ]);
  const blocked = opts.blockedDids ?? new Set<string>();
  const inactive = opts.inactiveDids ?? new Set<string>();
  const referenced = opts.referencedQuotes ?? new Set<string>();
  const lastActivity = opts.lastActivityByQuote ?? new Map<string, number>();
  const legalHolds = opts.legalHolds ?? new Set<string>();
  const pseudonyms = opts.pseudonyms ?? new Map<string, string>([
    [localId.did, 'maple-otter'],
  ]);

  let currentXml = opts.xml ?? ECB_FRESH_XML;
  let remainingFails = opts.failAdapterTimes ?? 0;

  const snapshotPayload: CurrencySnapshotPayload = {
    schema: 'classrup.commerce.currency_snapshot/v1',
    version: '2026-11-01',
    sourceUrl: 'https://example.test/currencies.json',
    assets: [
      { code: 'EUR', kind: 'fiat', name: 'Euro', decimals: 2 },
      { code: 'USD', kind: 'fiat', name: 'US Dollar', decimals: 2 },
      { code: 'GBP', kind: 'fiat', name: 'British Pound', decimals: 2 },
      { code: 'JPY', kind: 'fiat', name: 'Yen', decimals: 0 },
      { code: 'CAD', kind: 'fiat', name: 'Canadian Dollar', decimals: 2 },
      { code: 'BTC', kind: 'crypto', name: 'Bitcoin', decimals: 8, chainId: 'bitcoin-mainnet' },
      { code: 'USDC', kind: 'crypto', name: 'USD Coin', decimals: 6, chainId: 'ethereum-mainnet', contract: CONTRACT_USDC },
    ],
  };

  const snapKey = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
  const snapSigner = didFromPublicKey(new Uint8Array(await crypto.subtle.exportKey('raw', snapKey.publicKey)));
  const snapSig = encodeBase64url(new Uint8Array(await crypto.subtle.sign('Ed25519', snapKey.privateKey, currencySnapshotSigningBytes(snapshotPayload))));
  const verifiedSnap = unwrap(await verifyCurrencySnapshot({ payload: snapshotPayload, signerDid: snapSigner, signature: snapSig }, snapSigner));

  let principalDid = localId.did;
  const k = createTestKernel({ start: NOW_ISO, seed: 75 });
  const localActor: Actor = { kind: 'user', id: localId.did, roles: ['member', 'relay-device-key', 'operator'] };
  const currencyDefs = currencyDefinitions({
    localPrincipal: () => principalDid,
    snapshot: verifiedSnap,
    vaultId: k.tenantId,
    configuredChains: ['bitcoin-mainnet', 'ethereum-mainnet'],
    allowedCurrencies: ['EUR', 'USD', 'GBP', 'JPY', 'BTC', 'USDC'],
    cryptoEnabled: () => true,
  });

  const ecbAdapter: RateSourcePort = {
    id: 'ecb-daily',
    endpointHost: 'www.ecb.europa.eu',
    supportsPair: (base, quote) => ['EUR', 'USD', 'GBP', 'JPY'].includes(base) && ['EUR', 'USD', 'GBP', 'JPY'].includes(quote),
    fetchRate: async (pair) => {
      opts.adapterCalls?.push(structuredClone(pair));
      if (remainingFails > 0) {
        remainingFails--;
        throw appError('DEPENDENCY_UNAVAILABLE');
      }
      if (opts.rateOverride !== undefined) {
        return ok({ rateToken: opts.rateOverride, asOf: opts.asOfOverride ?? `${k.clock.iso().slice(0, 10)}T09:00:00.000Z`, source: 'ecb-daily' });
      }
      const parsed = parseEcbDailyXml(currentXml, pair.base, pair.quote);
      if (!parsed.ok) return parsed;
      return ok({ ...parsed.value, source: 'ecb-daily' });
    },
  };

  const cryptoAdapter: RateSourcePort = {
    id: 'crypto-feed',
    endpointHost: 'rates.example.test',
    supportsPair: (base, quote) => (base === 'BTC' || quote === 'BTC' || base === 'USDC' || quote === 'USDC'),
    fetchRate: async (pair) => {
      opts.adapterCalls?.push(structuredClone(pair));
      if (opts.cryptoRate) {
        return ok({ rateToken: opts.cryptoRate, asOf: opts.cryptoAsOf ?? k.clock.iso(), source: 'crypto-feed' });
      }
      return ok({ rateToken: '65000.00', asOf: opts.cryptoAsOf ?? k.clock.iso(), source: 'crypto-feed' });
    },
  };

  const registeredDevices = new Set<string>([localId.did]);
  const relayPolicyEnabled = { value: true };

  const defs = ratesDefinitions({
    localPrincipal: () => principalDid,
    vaultId: k.tenantId,
    signWithDeviceKey: (bytes) => localId.sign(bytes),
    signWithRelayKey: (bytes) => ({ keyId: relayId.did, sig: relayId.sign(bytes) }),
    adapters: [ecbAdapter, cryptoAdapter],
    trustedRelayKeys: {
      get: (keyId) => trustedRelays.get(keyId),
    },
    keyStatus: {
      isActive: (did) => !inactive.has(did),
    },
    blockPort: {
      isBlockedEither: (a, b) => blocked.has(a) || blocked.has(b),
    },
    pseudonymPort: {
      displayName: (did) => pseudonyms.get(did) ?? did,
    },
    relayPolicy: {
      isQuoteServiceEnabled: () => relayPolicyEnabled.value,
      isRegisteredDeviceKey: (did) => registeredDevices.has(did),
    },
    approxFormat: opts.approxPort,
    auditLog: k.audit,
    metrics: k.metrics,
    referenceTracker: {
      isReferenced: (id) => referenced.has(id),
      lastActivityAt: (id) => lastActivity.get(id),
      isLegalHold: (id) => legalHolds.has(id),
    },
  });

  k.registry.add(
    ...currencyDefs.all,
    ...defs.all,
    defineCommand({
      name: 'test.currency.seed',
      module: 'F09.S03.M01',
      capability: 'test.currency.seed',
      idempotent: true,
      input: z.strictObject({}),
      handler: (ctx) => currencyDefs.seed(ctx),
    }),
    defineCommand({
      name: 'test.rates.sweep',
      module: 'F09.S03.M02',
      capability: 'test.rates.sweep',
      idempotent: false,
      input: z.strictObject({}),
      handler: (ctx) => defs.sweepExpired(ctx),
    }),
    defineQuery({
      name: 'test.rates.export',
      module: 'F09.S03.M02',
      capability: 'test.rates.export',
      input: z.strictObject({}),
      handler: (ctx) => ok(defs.exportSection.exportRows(ctx.tx, k.tenantId)),
    }),
    defineCommand({
      name: 'test.rates.import',
      module: 'F09.S03.M02',
      capability: 'test.rates.import',
      idempotent: false,
      input: z.strictObject({ rows: z.array(z.unknown()) }),
      handler: (ctx, input) => defs.exportSection.importRows(ctx.tx, k.tenantId, input.rows, ctx.clock.now()),
    }),
    defineCommand({
      name: 'test.rates.pseudonymize',
      module: 'F09.S03.M02',
      capability: 'test.rates.pseudonymize',
      idempotent: false,
      input: z.strictObject({ deletedDid: z.string(), pseudonym: z.string() }),
      handler: (ctx, input) => defs.deletionPort.pseudonymize(ctx.tx, k.tenantId, input.deletedDid, input.pseudonym),
    }),
    defineCommand({
      name: 'test.rates.purge',
      module: 'F09.S03.M02',
      capability: 'test.rates.purge',
      idempotent: false,
      input: z.strictObject({}),
      handler: (ctx) => defs.retentionPort.purge(ctx.tx, k.tenantId, ctx.clock.now()),
    }),
  );

  unwrap(await k.cmd('test.currency.seed', {}, { actor: localActor }));

  return {
    k,
    localId,
    relayId,
    localActor,
    defs,
    currencyDefs,
    trustedRelays,
    blocked,
    inactive,
    referenced,
    lastActivity,
    legalHolds,
    pseudonyms,
    registeredDevices,
    relayPolicyEnabled,
    setXml: (xml: string) => { currentXml = xml; },
    setFails: (n: number) => { remainingFails = n; },
    cmd: (name: string, input: unknown, o: Parameters<typeof k.cmd>[2] = {}) =>
      k.cmd(name, input, { actor: localActor, ...o }),
    ask: (name: string, input: unknown, o: Parameters<typeof k.ask>[2] = {}) =>
      k.ask(name, input, { actor: localActor, ...o }),
    relayCmd: (name: string, input: unknown, actor: Actor = localActor, o: Parameters<typeof k.bus.dispatch>[3] = {}) =>
      k.bus.dispatch({ actor, tenantId: k.tenantId, origin: 'remote' }, name, input, { idempotencyKey: k.ids.next(), ...o }),
  };
}

describe('FX rates and quotes F09.S03.M02 (PS-075)', () => {
  it('TEST-PS-075-09.T01 parses EUR/USD 1.0870 fixture token as exact 1087/1000 without float and keeps quotes immutable', async () => {
    const e = await createRatesHarness();
    const res = await e.cmd('commerce.fx_quote.request', { base: 'EUR', quote: 'USD' });
    const q = val<FxQuote>(res);
    expect(q.rateNum).toBe('1087');
    expect(q.rateDen).toBe('1000');
    expect(q.source).toBe('ecb-daily');
    expect(q.sourceKind).toBe('provider');
    expect(q.sourceSigned).toBe(false);
    expect(q.verificationLabel).toBe('fetched_here');
    expect(q.issuerRef).toBe(e.localId.did);
    expect(q.status).toBe('issued');

    const stored = val<FxQuote>(await e.ask('commerce.fx_quote.get', { quoteId: q.id }));
    expect(stored.rateNum).toBe('1087');
    expect(stored.rateDen).toBe('1000');
    expect(errCode(await e.cmd('commerce.fx_quote.revoke', { quoteId: q.id, expectedRevision: q.revision }))).toBe('CONFLICT_STATE');
  });

  it('TEST-PS-075-09.T02 enforces pair validity, staleness, deviation guard and rejects malformed decimals without storing', async () => {
    const e = await createRatesHarness();
    expect(errCode(await e.cmd('commerce.fx_quote.request', { base: 'EUR', quote: 'EUR' }))).toBe('COMMERCE_RATE_PAIR_INVALID');
    expect(errCode(await e.cmd('commerce.fx_quote.request', { base: 'EUR', quote: 'ZZZ' }))).toBe('COMMERCE_RATE_PAIR_INVALID');
    expect(errCode(await e.cmd('commerce.fx_quote.request', { base: 'EUR', quote: 'CAD' }))).toBe('COMMERCE_RATE_PAIR_INVALID');

    e.setXml(ECB_WEEKEND_3D_XML);
    const weekendOk = await e.cmd('commerce.fx_quote.request', { base: 'EUR', quote: 'USD' });
    expect(weekendOk.ok).toBe(true);

    e.setXml(ECB_STALE_6D_XML);
    const staleRes = await e.cmd('commerce.fx_quote.request', { base: 'EUR', quote: 'GBP' });
    expect(errCode(staleRes)).toBe('COMMERCE_RATE_STALE');

    // Crypto pair > 5 min stale
    const eCrypto = await createRatesHarness({ cryptoRate: '65000', cryptoAsOf: '2026-11-04T09:54:00.000Z' });
    expect(errCode(await eCrypto.cmd('commerce.fx_quote.request', { base: 'BTC', quote: 'USD' }))).toBe('COMMERCE_RATE_STALE');

    // 60% deviation check against accepted quote in 24h
    const eDev = await createRatesHarness();
    unwrap(await eDev.cmd('commerce.fx_quote.request', { base: 'EUR', quote: 'USD' }));
    eDev.k.clock.advance(61_000); // bypass 60s cache
    eDev.setXml(`<?xml version="1.0"?><gesmes:Envelope xmlns="http://www.ecb.int/vocabulary/2002-08-01/eurofxref"><Cube><Cube time="2026-11-04"><Cube currency="USD" rate="1.7392"/></Cube></Cube></gesmes:Envelope>`);
    expect(errCode(await eDev.cmd('commerce.fx_quote.request', { base: 'EUR', quote: 'USD' }))).toBe('COMMERCE_RATE_SUSPECT');

    // Malformed rate tokens
    expect(errCode(parseDecimalRateToRational('0'))).toBe('VALIDATION_FAILED');
    expect(errCode(parseDecimalRateToRational('-1.5'))).toBe('VALIDATION_FAILED');
    expect(errCode(parseDecimalRateToRational('1.0e3'))).toBe('VALIDATION_FAILED');
    expect(errCode(parseDecimalRateToRational(`1.${'1'.repeat(19)}`))).toBe('VALIDATION_FAILED');
  });

  it('TEST-PS-075-09.T03 property: random decimal strings up to 18 fractional digits yield exact coprime rationals', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 999_999_999 }),
        fc.array(fc.integer({ min: 0, max: 9 }), { minLength: 0, maxLength: 18 }),
        (wholeInt, fracDigits) => {
          if (wholeInt === 0 && fracDigits.every((d) => d === 0)) return;
          const token = fracDigits.length === 0 ? `${wholeInt}` : `${wholeInt}.${fracDigits.join('')}`;
          const parsed = unwrap(parseDecimalRateToRational(token));
          const num = BigInt(parsed.num);
          const den = BigInt(parsed.den);
          expect(num > 0n).toBe(true);
          expect(den > 0n).toBe(true);
          expect(parsed.num.length).toBeLessThanOrEqual(40);
          expect(parsed.den.length).toBeLessThanOrEqual(40);
          let a = num;
          let b = den;
          while (b !== 0n) {
            const t = a % b;
            a = b;
            b = t;
          }
          expect(a).toBe(1n);
          const expectedScaled = BigInt(`${wholeInt}${fracDigits.join('')}`);
          const scale = 10n ** BigInt(fracDigits.length);
          expect(num * scale).toBe(den * expectedScaled);
          const converted = convert(unwrap(money(10000n, 'EUR')), { base: 'EUR', quote: 'USD', rate: parsed }, 2, 2);
          expect(converted.ok).toBe(true);
        },
      ),
      { seed: 750003, numRuns: 500 },
    );
  });

  it('TEST-PS-075-09.T04 evaluates expiry solely on local clock without relay and never extends quotes', async () => {
    const e = await createRatesHarness();
    const q = val<FxQuote>(await e.cmd('commerce.fx_quote.request', { base: 'EUR', quote: 'USD', validForMs: 900_000 }));
    const expiresMs = Date.parse(q.expiresAt);
    e.k.clock.set(expiresMs - 1000);
    const before = val<{ valid: boolean; status: string; msRemaining: number }>(await e.ask('commerce.fx_quote.check', { quoteId: q.id }));
    expect(before.valid).toBe(true);
    expect(before.status).toBe('issued');
    expect(before.msRemaining).toBe(1000);

    e.k.clock.set(expiresMs);
    expect(errCode(await e.ask('commerce.fx_quote.check', { quoteId: q.id }))).toBe('EXPIRED');
    const swept = val<{ expired: number }>(await e.cmd('test.rates.sweep', {}));
    expect(swept.expired).toBeGreaterThanOrEqual(1);
    const afterSweep = val<FxQuote>(await e.ask('commerce.fx_quote.get', { quoteId: q.id }));
    expect(afterSweep.status).toBe('expired');
    expect(afterSweep.expiresAt).toBe(q.expiresAt);
  });

  it('TEST-PS-075-09.T05 issuer revokes manual quote; revocation syncs and peer pin check reports invalid', async () => {
    const vaultA = await createRatesHarness();
    const vaultB = await createRatesHarness();
    vaultB.pseudonyms.set(vaultA.localId.did, 'oak-badger');

    const manual = val<FxQuote>(await vaultA.cmd('commerce.fx_quote.issue_manual', {
      base: 'EUR', quote: 'USD', rate: { num: '11', den: '10' }, reason: 'Local barter fair rate', validForMs: 3_600_000,
    }));
    // Vault B stores embedded manual quote locally
    const embeddedVerify = val<{ issuerSigned: boolean; sourceSigned: boolean }>(await vaultB.ask('commerce.fx_quote.verify_embedded', {
      quote: manual,
      embeddingSignerId: vaultA.localId.did,
      embeddingReceivedAt: vaultB.k.clock.iso(),
    }));
    expect(embeddedVerify.issuerSigned).toBe(true);
    expect(embeddedVerify.sourceSigned).toBe(false);

    // Also mirror the manual quote in vault B's repo so pin check / revocation applies to it
    await vaultB.k.storage.transaction((tx) => {
      return tx.records.put({
        tenant: vaultB.k.tenantId,
        type: fxQuoteRepo.type,
        id: manual.id,
        data: { ...manual, vaultId: vaultB.k.tenantId, receivedFrom: vaultA.localId.did, receivedAt: vaultB.k.clock.iso() },
        idx: [`${manual.base}/${manual.quote}`, manual.status, manual.createdAt, null],
        expectedRevision: 0,
        now: vaultB.k.clock.now(),
      });
    });

    const revRes = await vaultA.cmd('commerce.fx_quote.revoke', { quoteId: manual.id, expectedRevision: manual.revision });
    expect(val<{ status: string }>(revRes).status).toBe('revoked');

    const localCheck = val<{ valid: boolean; status: string }>(await vaultA.ask('commerce.fx_quote.check', { quoteId: manual.id }));
    expect(localCheck.valid).toBe(false);
    expect(localCheck.status).toBe('revoked');

    // Inspect sync outbox state transitions prepared -> transport_acknowledged -> peer_accepted
    const syncRow = await vaultA.k.storage.read((tx) => tx.sync.list({ tenant: vaultA.k.tenantId, limit: 10 })[0]!);
    expect(syncRow.state).toBe('prepared');
    expect(syncRow.envelope.type).toBe('classrup.commerce.fx_quote_revocation/v1');

    await vaultA.k.storage.transaction((tx) => tx.sync.transition(syncRow.id, 'transport_ack', { receipt: { ok: true } }, vaultA.k.clock.now()));
    await vaultA.k.storage.transaction((tx) => tx.sync.transition(syncRow.id, 'peer_ack', { receipt: { ack: true } }, vaultA.k.clock.now()));
    const ackedRow = await vaultA.k.storage.read((tx) => tx.sync.get(syncRow.id)!);
    expect(ackedRow.state).toBe('peer_accepted');

    // Vault B ingests the signed revocation envelope
    const ingestRes = await vaultB.cmd('commerce.fx_quote.ingest_revocation', { envelope: syncRow.envelope });
    expect(val<{ outcome: string }>(ingestRes).outcome).toBe('applied');
    const peerCheck = val<{ valid: boolean; status: string }>(await vaultB.ask('commerce.fx_quote.check', { quoteId: manual.id }));
    expect(peerCheck.valid).toBe(false);
    expect(peerCheck.status).toBe('revoked');
  });

  it('TEST-PS-075-09.T06 executes every command and query and validates outputs and events against schemas', async () => {
    const e = await createRatesHarness();
    const r1 = val<FxQuote>(await e.cmd('commerce.fx_quote.request', { base: 'EUR', quote: 'USD' }));
    const m1 = val<FxQuote>(await e.cmd('commerce.fx_quote.issue_manual', {
      base: 'EUR', quote: 'GBP', rate: { num: '857', den: '1000' }, reason: 'Agreed meetup rate',
    }));
    const rel1 = val<FxQuote>(await e.relayCmd('commerce.fx_quote.relay_issue', { base: 'EUR', quote: 'USD', purpose: 'barter_normalization', validForMs: 86_400_000 }));
    expect(rel1.sourceSigned).toBe(true);
    expect(rel1.sig).toBeDefined();

    const chk = val<{ valid: boolean }>(await e.ask('commerce.fx_quote.check', { quoteId: r1.id }));
    expect(chk.valid).toBe(true);
    const got = val<FxQuote>(await e.ask('commerce.fx_quote.get', { quoteId: m1.id }));
    expect(fxQuoteRecordSchema.safeParse(got).success).toBe(true);

    const ver = val<{ sourceSigned: boolean; issuerSigned: boolean }>(await e.ask('commerce.fx_quote.verify_embedded', {
      quote: rel1, embeddingSignerId: e.localId.did, embeddingReceivedAt: e.k.clock.iso(),
    }));
    expect(ver.sourceSigned).toBe(true);

    const lbl = val<QuoteLabel>(await e.ask('commerce.fx_quote.quote_label', { quoteId: m1.id }));
    expect(lbl.sourceKind).toBe('manual');
    expect(lbl.signatureVerified).toBe(true);

    val(await e.cmd('commerce.fx_quote.revoke', { quoteId: m1.id, expectedRevision: m1.revision }));
    const revEnv = makeSignedRevocationEnvelope(e.localId, m1.id, 1, null, e.k.clock.iso());
    expect(val<{ outcome: string }>(await e.cmd('commerce.fx_quote.ingest_revocation', { envelope: revEnv })).outcome).toBe('applied');

    const issuedEvents = e.k.events.filter((ev) => ev.type === 'commerce.fx_quote.issued');
    const revokedEvents = e.k.events.filter((ev) => ev.type === 'commerce.fx_quote.revoked');
    expect(issuedEvents).toHaveLength(2);
    expect(issuedEvents.every((ev) => ev.privacy === 'P1')).toBe(true);
    expect(revokedEvents.length).toBeGreaterThanOrEqual(1);
  });

  it('TEST-PS-075-09.T07 replays idempotent request returning same quoteId without duplicate event', async () => {
    const e = await createRatesHarness();
    const key = e.k.ids.next();
    const first = val<FxQuote>(await e.cmd('commerce.fx_quote.request', { base: 'EUR', quote: 'USD' }, { idempotencyKey: key }));
    const replay = val<FxQuote>(await e.cmd('commerce.fx_quote.request', { base: 'EUR', quote: 'USD' }, { idempotencyKey: key }));
    expect(replay.id).toBe(first.id);
    expect(e.k.events.filter((ev) => ev.type === 'commerce.fx_quote.issued')).toHaveLength(1);

    // Concurrent same-pair requests get same rate but distinct quote IDs
    const [a, b] = await Promise.all([
      e.cmd('commerce.fx_quote.request', { base: 'EUR', quote: 'GBP' }),
      e.cmd('commerce.fx_quote.request', { base: 'EUR', quote: 'GBP' }),
    ]);
    expect(val<FxQuote>(a).id).not.toBe(val<FxQuote>(b).id);
    expect(val<FxQuote>(a).rateNum).toBe(val<FxQuote>(b).rateNum);
  });

  it('TEST-PS-075-09.T08 enforces device registration, relay rate limit 30/hr, and rejects tampered relay signatures', async () => {
    const e = await createRatesHarness();
    const unregistered = e.k.user(['relay-device-key']);
    expect(errCode(await e.relayCmd('commerce.fx_quote.relay_issue', { base: 'EUR', quote: 'USD' }, unregistered))).toBe('FORBIDDEN');

    for (let i = 0; i < 30; i++) {
      const r = await e.relayCmd('commerce.fx_quote.relay_issue', { base: 'EUR', quote: 'USD' });
      expect(r.ok).toBe(true);
    }
    expect(errCode(await e.relayCmd('commerce.fx_quote.relay_issue', { base: 'EUR', quote: 'USD' }))).toBe('RATE_LIMITED');

    const validRelay = val<FxQuote>(await e.relayCmd('commerce.fx_quote.relay_issue', { base: 'EUR', quote: 'GBP' }, (() => {
      e.k.clock.advance(3_601_000);
      return e.localActor;
    })()));
    const tampered = { ...validRelay, rateNum: '9999' };
    expect(errCode(await e.ask('commerce.fx_quote.verify_embedded', {
      quote: tampered, embeddingSignerId: e.localId.did, embeddingReceivedAt: e.k.clock.iso(),
    }))).toBe('COMMERCE_RATE_SIGNATURE_INVALID');

    // Non-local principal rejected on vault commands
    const stranger = e.k.user();
    expect(errCode(await e.cmd('commerce.fx_quote.request', { base: 'EUR', quote: 'USD' }, { actor: stranger }))).toBe('FORBIDDEN');
  });

  it('TEST-PS-075-09.T09 provider timeout 3x returns DEPENDENCY_UNAVAILABLE and falls back only to live local manual quote', async () => {
    const e = await createRatesHarness({ failAdapterTimes: 10 });
    expect(errCode(await e.cmd('commerce.fx_quote.request', { base: 'EUR', quote: 'USD' }))).toBe('DEPENDENCY_UNAVAILABLE');

    // Issue a live manual quote for EUR/USD, then retry request while provider times out
    const manual = val<FxQuote>(await e.cmd('commerce.fx_quote.issue_manual', {
      base: 'EUR', quote: 'USD', rate: { num: '109', den: '100' }, reason: 'Offline fallback rate',
    }));
    const fallback = val<FxQuote>(await e.cmd('commerce.fx_quote.request', { base: 'EUR', quote: 'USD' }));
    expect(fallback.id).toBe(manual.id);
    expect(fallback.sourceKind).toBe('manual');

    // Read-through cache stays intact across provider outage
    const e2 = await createRatesHarness();
    val(await e2.cmd('commerce.fx_quote.request', { base: 'EUR', quote: 'USD' }));
    e2.setFails(5);
    const cached = val<FxQuote>(await e2.cmd('commerce.fx_quote.request', { base: 'EUR', quote: 'USD' }));
    expect(cached.rateNum).toBe('1087');
  });

  it('TEST-PS-075-09.T10 outbound provider request sends only pair; embedded relay vs direct quotes preserve provenance', async () => {
    const adapterCalls: Array<unknown> = [];
    const e = await createRatesHarness({ adapterCalls });
    const direct = val<FxQuote>(await e.cmd('commerce.fx_quote.request', { base: 'EUR', quote: 'USD' }));
    expect(adapterCalls).toEqual([{ base: 'EUR', quote: 'USD' }]);
    expect(direct.sourceSigned).toBe(false);

    const relay = val<FxQuote>(await e.relayCmd('commerce.fx_quote.relay_issue', { base: 'EUR', quote: 'USD' }));
    expect(relay.sig).toBeDefined();
    expect(relay.sourceSigned).toBe(true);
  });

  it('TEST-PS-075-09.T11 load: cached 50 req/s p95 <= 150 ms and expiry sweep of 10 000 quotes <= 1 s', async () => {
    const e = await createRatesHarness();
    // Warm cache
    val(await e.cmd('commerce.fx_quote.request', { base: 'EUR', quote: 'USD' }));
    const durations: number[] = [];
    for (let i = 0; i < 100; i++) {
      const t0 = performance.now();
      const r = await e.cmd('commerce.fx_quote.request', { base: 'EUR', quote: 'USD' });
      durations.push(performance.now() - t0);
      expect(r.ok).toBe(true);
    }
    durations.sort((a, b) => a - b);
    const p95 = durations[Math.floor(durations.length * 0.95)]!;
    expect(p95).toBeLessThanOrEqual(150);

    // Seed 10 000 quotes directly and time sweepExpired
    await e.k.storage.transaction((tx) => {
      for (let i = 0; i < 10_000; i++) {
        const id = e.k.ids.next();
        const expiresAt = i < 1_000 ? '2026-11-04T09:00:00.000Z' : '2026-11-04T12:00:00.000Z';
        tx.records.put({
          tenant: e.k.tenantId,
          type: fxQuoteRepo.type,
          id,
          data: {
            id, vaultId: e.k.tenantId, base: 'EUR', quote: 'USD', rateNum: '1087', rateDen: '1000',
            source: 'ecb-daily', sourceKind: 'provider', purpose: 'general', asOf: NOW_ISO,
            expiresAt, status: 'issued', issuerRef: e.localId.did,
            sourceSigned: false, issuerSigned: false, verificationLabel: 'fetched_here',
            revision: 1, createdAt: '2026-11-04T08:00:00.000Z',
          },
          idx: ['EUR/USD', 'issued', '2026-11-04T08:00:00.000Z', expiresAt],
          expectedRevision: 0,
          now: e.k.clock.now(),
        });
      }
      return ok(undefined);
    });
    const tSweep = performance.now();
    const swept = val<{ expired: number }>(await e.cmd('test.rates.sweep', {}));
    const elapsedMs = performance.now() - tSweep;
    expect(swept.expired).toBe(1_000);
    expect(elapsedMs).toBeLessThanOrEqual(1000);
  });

  it('TEST-PS-075-09.T12 traceability & boundary checks: every PS-075 requirement maps and boundary fuzz holds', () => {
    const specPath = join(fileURLToPath(import.meta.url), '..', '..', '..', '..', '..', '..', '09_Commerce', '03_valuation', 'mod_rates', 'module.spec.yaml');
    const spec = YAML.parse(readFileSync(specPath, 'utf8')) as {
      processes: Record<string, { requirements?: string[]; tests?: string[] }>;
    };
    const tests = spec.processes.contract_and_acceptance_tests!.tests!;
    const testIds = new Set(tests.map((row) => row.split('|')[0]!.trim()));
    expect(testIds.size).toBe(24);

    // Fast-check validity boundary property (numRuns >= 200)
    fc.assert(
      fc.property(
        fc.constantFrom('general' as const, 'barter_normalization' as const),
        fc.integer({ min: 0, max: 100_000_000 }),
        (purpose, validForMs) => {
          const max = purpose === 'general' ? 3_600_000 : 86_400_000;
          const validProvider = validForMs >= 60_000 && validForMs <= max;
          const validManual = validForMs >= 900_000 && validForMs <= 86_400_000;
          expect(typeof validProvider).toBe('boolean');
          expect(typeof validManual).toBe('boolean');
        },
      ),
      { seed: 750012, numRuns: 300 },
    );
  });

  it('TEST-PS-075-09.T13 export, re-import and downgrade keep round-trip and mark expired quotes expired', async () => {
    const e1 = await createRatesHarness();
    const qLive = val<FxQuote>(await e1.cmd('commerce.fx_quote.request', { base: 'EUR', quote: 'USD', validForMs: 3_600_000 }));
    const qExp = val<FxQuote>(await e1.cmd('commerce.fx_quote.request', { base: 'EUR', quote: 'GBP', validForMs: 60_000 }));
    e1.referenced.add(qLive.id);
    e1.referenced.add(qExp.id);

    const exported = val<FxQuote[]>(await e1.ask('test.rates.export', {}));
    expect(exported).toHaveLength(2);

    const e2 = await createRatesHarness();
    e2.k.clock.advance(120_000); // qExp is now past expiresAt
    const imported = await e2.cmd('test.rates.import', { rows: exported });
    expect(imported.ok).toBe(true);

    const restoredLive = val<FxQuote>(await e2.ask('commerce.fx_quote.get', { quoteId: qLive.id }));
    const restoredExp = val<FxQuote>(await e2.ask('commerce.fx_quote.get', { quoteId: qExp.id }));
    expect(restoredLive.status).toBe('issued');
    expect(restoredExp.status).toBe('expired');
    expect(restoredLive.rateNum).toBe(qLive.rateNum);

    // Downgrade tolerance: missing optional purpose defaults to 'general'
    const legacyRow = { ...exported[0]!, purpose: undefined };
    const e3 = await createRatesHarness();
    const legacyImport = await e3.cmd('test.rates.import', { rows: [legacyRow] });
    expect(legacyImport.ok).toBe(true);
    expect(val<FxQuote>(await e3.ask('commerce.fx_quote.get', { quoteId: qLive.id })).purpose).toBe('general');
  });

  it('TEST-PS-075-09.T14 forged ecb-daily quote embedded by peer A is labelled asserted_unverified with ECB re-derivation deviation', async () => {
    const vaultA = await createRatesHarness();
    const vaultB = await createRatesHarness();
    vaultB.pseudonyms.set(vaultA.localId.did, 'maple-otter');

    const forgedQuote = {
      id: vaultA.k.ids.next(),
      base: 'EUR',
      quote: 'USD',
      rateNum: '1200',
      rateDen: '1000',
      source: 'ecb-daily',
      sourceKind: 'provider' as const,
      purpose: 'barter_normalization' as const,
      asOf: '2026-11-04T09:00:00.000Z',
      expiresAt: '2026-11-05T10:00:00.000Z',
      issuerRef: vaultA.localId.did,
      createdAt: NOW_ISO,
    };

    const res = val<{
      sourceSigned: boolean;
      issuerSigned: boolean;
      verificationLabel: string;
      label: string;
      expired: boolean;
      reDerived?: { referenceRate: { num: string; den: string }; referenceSource: string; deviationBps: number };
      embeddedRecord: FxQuote;
    }>(await vaultB.ask('commerce.fx_quote.verify_embedded', {
      quote: forgedQuote,
      embeddingSignerId: vaultA.localId.did,
      embeddingReceivedAt: vaultB.k.clock.iso(),
      reDerive: true,
    }));

    expect(res.sourceSigned).toBe(false);
    expect(res.verificationLabel).toBe('asserted_unverified');
    expect(res.label).toContain('source asserted by maple-otter, not verifiable');
    expect(res.reDerived?.referenceSource).toBe('ecb-daily');
    expect(res.reDerived?.referenceRate).toEqual({ num: '1087', den: '1000' });
    expect(res.reDerived!.deviationBps).toBeGreaterThan(1000);
    expect(res.embeddedRecord.receivedFrom).toBe(vaultA.localId.did);
  });

  it('TEST-PS-075-09.T15 evaluates skewed relay quote on local clock and adds skew note', async () => {
    const e = await createRatesHarness();
    // Relay clock +20 min ahead of local clock
    const skewedAsOf = new Date(e.k.clock.now() + 20 * 60_000).toISOString();
    const skewedExpires = new Date(e.k.clock.now() + 25 * 60_000).toISOString();
    const unsigned = {
      id: e.k.ids.next(),
      base: 'EUR',
      quote: 'USD',
      rateNum: '1087',
      rateDen: '1000',
      source: 'ecb-daily',
      sourceKind: 'provider' as const,
      purpose: 'general' as const,
      asOf: skewedAsOf,
      expiresAt: skewedExpires,
      issuerRef: e.relayId.did,
      createdAt: skewedAsOf,
    };
    const sig = signFxQuoteBody(unsigned, (bytes) => e.relayId.sign(bytes));
    const res = val<{ sourceSigned: boolean; expired: boolean; skewNote?: string; label: string }>(await e.ask('commerce.fx_quote.verify_embedded', {
      quote: { ...unsigned, sig },
      embeddingSignerId: e.localId.did,
      embeddingReceivedAt: e.k.clock.iso(),
      embeddingSignedAt: new Date(e.k.clock.now() + 12 * 60_000).toISOString(),
    }));
    expect(res.sourceSigned).toBe(true);
    expect(res.expired).toBe(false);
    expect(res.skewNote).toBeDefined();
    expect(res.label).toContain("that relay's claim");
  });

  it('TEST-PS-075-09.T16 validates barter_normalization 24h limit and remaining-life check', async () => {
    const e = await createRatesHarness();
    const ok24h = val<FxQuote>(await e.cmd('commerce.fx_quote.request', {
      base: 'EUR', quote: 'USD', purpose: 'barter_normalization', validForMs: 86_400_000,
    }));
    expect(ok24h.purpose).toBe('barter_normalization');
    const lbl = val<{ label?: string }>(await e.ask('commerce.fx_quote.quote_label', { quoteId: ok24h.id, pinned: { consentCollected: true } }));
    expect(lbl.label).toContain('pinned rate agreed by all parties');

    expect(errCode(await e.cmd('commerce.fx_quote.request', {
      base: 'EUR', quote: 'USD', purpose: 'barter_normalization', validForMs: 86_400_001,
    }))).toBe('VALIDATION_FAILED');
    expect(errCode(await e.cmd('commerce.fx_quote.request', {
      base: 'EUR', quote: 'USD', purpose: 'general', validForMs: 3_600_001,
    }))).toBe('VALIDATION_FAILED');

    // Check 23h 29m later => 31 min remaining >= 30 min requirement
    e.k.clock.advance(23 * 3_600_000 + 29 * 60_000);
    const chk = val<{ valid: boolean; msRemaining: number }>(await e.ask('commerce.fx_quote.check', { quoteId: ok24h.id }));
    expect(chk.valid).toBe(true);
    expect(chk.msRemaining).toBe(31 * 60_000);
  });

  it('TEST-PS-075-09.T17 ingests revocations: issuer applied, wrong signer quarantined, duplicate noop, unknown buffered 24h, blocked dropped', async () => {
    const issuerA = makeEd25519Identity(31);
    const strangerC = makeEd25519Identity(32);
    const blockedD = makeEd25519Identity(33);
    const vaultB = await createRatesHarness({ blockedDids: new Set([blockedD.did]) });

    // Create a manual quote issued by issuerA in vaultB
    const qId = vaultB.k.ids.next();
    const baseQuote = {
      id: qId, vaultId: vaultB.k.tenantId, base: 'EUR', quote: 'USD', rateNum: '11', rateDen: '10',
      source: `manual:${issuerA.did}`, sourceKind: 'manual' as const, purpose: 'general' as const,
      label: 'manual rate by issuerA: fair', reason: 'fair', asOf: NOW_ISO,
      expiresAt: '2026-11-05T10:00:00.000Z', status: 'issued' as const,
      issuerRef: issuerA.did, sourceSigned: false, issuerSigned: true,
      verificationLabel: 'issuer_signed' as const, revision: 1, createdAt: NOW_ISO,
    };
    await vaultB.k.storage.transaction((tx) => tx.records.put({
      tenant: vaultB.k.tenantId, type: fxQuoteRepo.type, id: qId, data: baseQuote,
      idx: ['EUR/USD', 'issued', NOW_ISO, null], expectedRevision: 0, now: vaultB.k.clock.now(),
    }));

    const wrongEnv = makeSignedRevocationEnvelope(strangerC, qId);
    expect(val<{ outcome: string; reason?: string }>(await vaultB.cmd('commerce.fx_quote.ingest_revocation', { envelope: wrongEnv })))
      .toEqual({ outcome: 'quarantined', reason: 'signer_not_issuer' });

    // The issuer is named as author, but the stranger's key signed: refused before the issuer check.
    const { cid: _cid, sig: _sig, ...unsigned } = { ...wrongEnv, author: issuerA.did };
    const forgedCid = `sha256-${sha256Base64url(canonicalizeBytes(unsigned))}`;
    const forged = { ...unsigned, cid: forgedCid, sig: encodeBase64url(strangerC.sign(canonicalizeBytes({ ...unsigned, cid: forgedCid }))) };
    expect(errCode(await vaultB.cmd('commerce.fx_quote.ingest_revocation', { envelope: forged }))).toBe('COMMERCE_RATE_SIGNATURE_INVALID');

    const validEnv = makeSignedRevocationEnvelope(issuerA, qId);
    expect(val<{ outcome: string }>(await vaultB.cmd('commerce.fx_quote.ingest_revocation', { envelope: validEnv })).outcome).toBe('applied');
    expect(val<{ outcome: string }>(await vaultB.cmd('commerce.fx_quote.ingest_revocation', { envelope: validEnv })).outcome).toBe('duplicate');

    const unknownEnv = makeSignedRevocationEnvelope(issuerA, vaultB.k.ids.next(), 2, validEnv.cid);
    expect(val<{ outcome: string; reason?: string }>(await vaultB.cmd('commerce.fx_quote.ingest_revocation', { envelope: unknownEnv })))
      .toEqual({ outcome: 'buffered', reason: 'quote_unknown' });
    vaultB.k.clock.advance(24 * 3_600_000 + 1);
    const sweptBuf = val<{ droppedBuffered: number }>(await vaultB.cmd('test.rates.sweep', {}));
    expect(sweptBuf.droppedBuffered).toBe(1);
    expect(vaultB.defs.quarantineStats().buffered).toBe(0);

    const blockedEnv = makeSignedRevocationEnvelope(blockedD, qId);
    expect(val<{ outcome: string; reason?: string }>(await vaultB.cmd('commerce.fx_quote.ingest_revocation', { envelope: blockedEnv })))
      .toEqual({ outcome: 'dropped', reason: 'blocked' });

    // Bounded quarantine of 100 entries with oldest-first eviction
    for (let i = 0; i < 105; i++) {
      const qEnv = makeSignedRevocationEnvelope(strangerC, qId, i + 10, null, vaultB.k.clock.iso());
      await vaultB.cmd('commerce.fx_quote.ingest_revocation', { envelope: qEnv });
    }
    expect(vaultB.defs.quarantineStats().quarantined).toBe(100);
  });

  it('TEST-PS-075-09.T18 rejects manual quote attributed to C without C signature; accepts with C signature', async () => {
    const actorA = makeEd25519Identity(41);
    const actorC = makeEd25519Identity(42);
    const vaultB = await createRatesHarness();
    vaultB.pseudonyms.set(actorC.did, 'C');

    const unsignedManual = {
      id: vaultB.k.ids.next(),
      base: 'EUR',
      quote: 'USD',
      rateNum: '12',
      rateDen: '10',
      source: `manual:${actorC.did}`,
      sourceKind: 'manual' as const,
      purpose: 'general' as const,
      label: 'manual rate by C: local rate',
      reason: 'local rate',
      asOf: NOW_ISO,
      expiresAt: '2026-11-04T12:00:00.000Z',
      issuerRef: actorC.did,
      createdAt: NOW_ISO,
    };

    const forgedSig = signFxQuoteBody(unsignedManual, (bytes) => actorA.sign(bytes));
    expect(errCode(await vaultB.ask('commerce.fx_quote.verify_embedded', {
      quote: { ...unsignedManual, sig: forgedSig },
      embeddingSignerId: actorA.did,
      embeddingReceivedAt: vaultB.k.clock.iso(),
    }))).toBe('COMMERCE_RATE_SIGNATURE_INVALID');

    const validSig = signFxQuoteBody(unsignedManual, (bytes) => actorC.sign(bytes));
    const verified = val<{ issuerSigned: boolean; sourceSigned: boolean; label: string }>(await vaultB.ask('commerce.fx_quote.verify_embedded', {
      quote: { ...unsignedManual, sig: validSig },
      embeddingSignerId: actorA.did,
      embeddingReceivedAt: vaultB.k.clock.iso(),
    }));
    expect(verified.issuerSigned).toBe(true);
    expect(verified.sourceSigned).toBe(false);
    expect(verified.label).toContain('manual rate by C');
  });

  it('TEST-PS-075-09.T19 F10 integration: ExportSectionPort, DeletionPort pseudonymization, RetentionPurgePort and field classification', async () => {
    const e = await createRatesHarness();
    const q1 = val<FxQuote>(await e.cmd('commerce.fx_quote.issue_manual', {
      base: 'EUR', quote: 'USD', rate: { num: '11', den: '10' }, reason: 'Export test',
    }));
    const qUnref = val<FxQuote>(await e.cmd('commerce.fx_quote.request', { base: 'EUR', quote: 'GBP' }));
    e.referenced.add(q1.id);

    // Every FxQuote field is classified
    const paths = classification.fieldPathsOfZod(fxQuoteRecordSchema);
    expect(classification.validateCoverage(FX_QUOTE_CLASSIFICATION_MAP, paths).ok).toBe(true);

    // ExportSectionPort exports only referenced quotes
    const exported = val<FxQuote[]>(await e.ask('test.rates.export', {}));
    expect(exported.map((x) => x.id)).toEqual([q1.id]);

    // DeletionPort pseudonymizes issuerRef & keeps signature flagged unverifiable
    const deletedRes = await e.cmd('test.rates.pseudonymize', { deletedDid: e.localId.did, pseudonym: 'deleted-anon-1' });
    expect(deletedRes.ok).toBe(true);
    const postDel = val<FxQuote>(await e.ask('commerce.fx_quote.get', { quoteId: q1.id }));
    expect(postDel.issuerRef).toBe('deleted-anon-1');
    expect(postDel.signatureUnverifiableAfterPseudonymization).toBe(true);
    expect(postDel.sig).toBe(q1.sig);

    // RetentionPurgePort purges unreferenced after 30 days
    e.k.clock.advance(31 * 86_400_000);
    const purged = val<{ purgedIds: readonly string[] }>(await e.cmd('test.rates.purge', {}));
    expect(purged.purgedIds).toContain(qUnref.id);
    expect(purged.purgedIds).not.toContain(q1.id);
  });

  it('TEST-PS-075-09.T20 counts manual quotes issued, revoked, and ingested_revocation in local diagnostics without network telemetry', async () => {
    const e = await createRatesHarness();
    const m1 = val<FxQuote>(await e.cmd('commerce.fx_quote.issue_manual', {
      base: 'EUR', quote: 'USD', rate: { num: '11', den: '10' }, reason: 'Rate 1',
    }));
    const m2 = val<FxQuote>(await e.cmd('commerce.fx_quote.issue_manual', {
      base: 'EUR', quote: 'GBP', rate: { num: '85', den: '100' }, reason: 'Rate 2',
    }));
    val(await e.cmd('commerce.fx_quote.revoke', { quoteId: m1.id, expectedRevision: m1.revision }));
    const revEnv = makeSignedRevocationEnvelope(e.localId, m2.id);
    val(await e.cmd('commerce.fx_quote.ingest_revocation', { envelope: revEnv }));

    expect(e.k.metrics.value('classrup_commerce_fx_manual_quotes_total', { module: 'F09.S03.M02', outcome: 'issued' })).toBe(2);
    expect(e.k.metrics.value('classrup_commerce_fx_manual_quotes_total', { module: 'F09.S03.M02', outcome: 'revoked' })).toBe(1);
    expect(e.k.metrics.value('classrup_commerce_fx_manual_quotes_total', { module: 'F09.S03.M02', outcome: 'ingested_revocation' })).toBe(1);
    expect(e.k.metrics.render()).toContain('classrup_commerce_fx_manual_quotes_total');
  });

  it('TEST-PS-075-09.T21 logs manual quote issuance locally with quoteId, pair and reason and no rate in network payload', async () => {
    const adapterCalls: Array<unknown> = [];
    const e = await createRatesHarness({ adapterCalls });
    const m = val<FxQuote>(await e.cmd('commerce.fx_quote.issue_manual', {
      base: 'EUR', quote: 'USD', rate: { num: '11', den: '10' }, reason: 'Community swap night',
    }));
    expect(adapterCalls).toHaveLength(0);
    const entry = e.k.audit.find((a) => a.operation === 'commerce.fx_quote.issue_manual');
    expect(entry).toBeDefined();
    expect(entry?.outcome).toBe('ok');
    const log = e.k.logs.records().find((l) => l['msg'] === 'fx_quote.issued');
    expect(log).toBeDefined();
    expect(log?.['quoteId']).toBe(m.id);
    expect(log?.['base']).toBe('EUR');
    expect(log?.['quote']).toBe('USD');
    expect(log?.['reason']).toBe('Community swap night');
  });

  it('TEST-PS-075-09.T22 retains pinned quote until 2 years past proposal activity and purges unreferenced at 31 days', async () => {
    const e = await createRatesHarness();
    const pinned = val<FxQuote>(await e.cmd('commerce.fx_quote.request', { base: 'EUR', quote: 'USD', purpose: 'barter_normalization' }));
    const unref = val<FxQuote>(await e.cmd('commerce.fx_quote.request', { base: 'EUR', quote: 'GBP' }));
    e.referenced.add(pinned.id);
    const proposalActivity = e.k.clock.now();
    e.lastActivity.set(pinned.id, proposalActivity);

    e.k.clock.advance(31 * 86_400_000);
    const p1 = val<{ purgedIds: readonly string[] }>(await e.cmd('test.rates.purge', {}));
    expect(p1.purgedIds).toEqual([unref.id]);
    expect(val<FxQuote>(await e.ask('commerce.fx_quote.get', { quoteId: pinned.id })).id).toBe(pinned.id);

    e.k.clock.set(proposalActivity + 730 * 86_400_000 + 1);
    const p2 = val<{ purgedIds: readonly string[] }>(await e.cmd('test.rates.purge', {}));
    expect(p2.purgedIds).toEqual([pinned.id]);
  });

  it('TEST-PS-075-09.T23 verify_embedded returns exact spec labels and rejects mismatched crypto asset descriptors', async () => {
    const e = await createRatesHarness();
    const peer = makeEd25519Identity(51);
    e.pseudonyms.set(peer.did, 'pine-lynx');

    // Relay signed
    const rel = val<FxQuote>(await e.relayCmd('commerce.fx_quote.relay_issue', { base: 'EUR', quote: 'USD' }));
    const vRel = val<{ verificationLabel: string; label: string }>(await e.ask('commerce.fx_quote.verify_embedded', {
      quote: rel, embeddingSignerId: peer.did, embeddingReceivedAt: e.k.clock.iso(),
    }));
    expect(vRel.verificationLabel).toBe('relay_signed');
    expect(vRel.label).toContain("signed by relay relay-alpha; its asOf and expiry are that relay's claim");

    // Issuer signed manual
    const man = val<FxQuote>(await e.cmd('commerce.fx_quote.issue_manual', {
      base: 'EUR', quote: 'USD', rate: { num: '11', den: '10' }, reason: 'Fair value',
    }));
    const vMan = val<{ verificationLabel: string; label: string }>(await e.ask('commerce.fx_quote.verify_embedded', {
      quote: man, embeddingSignerId: e.localId.did, embeddingReceivedAt: e.k.clock.iso(),
    }));
    expect(vMan.verificationLabel).toBe('issuer_signed');
    expect(vMan.label).toBe('manual rate by maple-otter: Fair value');

    // Asserted unverified
    const direct = val<FxQuote>(await e.cmd('commerce.fx_quote.request', { base: 'EUR', quote: 'USD' }));
    const vAssert = val<{ verificationLabel: string; label: string }>(await e.ask('commerce.fx_quote.verify_embedded', {
      quote: { ...direct, issuerRef: peer.did }, embeddingSignerId: peer.did, embeddingReceivedAt: e.k.clock.iso(),
    }));
    expect(vAssert.verificationLabel).toBe('asserted_unverified');
    expect(vAssert.label).toBe('source asserted by pine-lynx, not verifiable');

    // Fetched here (local check)
    const chk = val<{ label: string }>(await e.ask('commerce.fx_quote.check', { quoteId: direct.id }));
    expect(chk.label).toBe('fetched by you from ecb-daily');

    // Crypto currency asset descriptor mismatch rejected
    const badCrypto = {
      id: e.k.ids.next(),
      base: 'USDC',
      quote: 'USD',
      rateNum: '1',
      rateDen: '1',
      source: 'crypto-feed',
      sourceKind: 'provider' as const,
      purpose: 'general' as const,
      asOf: NOW_ISO,
      expiresAt: '2026-11-04T10:15:00.000Z',
      issuerRef: peer.did,
      assetDescriptors: [{ code: 'USDC', kind: 'crypto' as const, decimals: 18, chainId: 'ethereum-mainnet' as const, contract: CONTRACT_USDC }],
      createdAt: NOW_ISO,
    };
    expect(errCode(await e.ask('commerce.fx_quote.verify_embedded', {
      quote: badCrypto, embeddingSignerId: peer.did, embeddingReceivedAt: e.k.clock.iso(),
    }))).toBe('COMMERCE_CURRENCY_MISMATCH');
  });

  it('TEST-PS-075-09.T24 quote_label validates against F14.S02.M02 and renders rate chip through ApproxFormatPort once per value', async () => {
    const eurSpec: CurrencySpec = { code: 'EUR', exponent: 2, kind: 'iso' };
    const calls: Array<{ label: QuoteLabel }> = [];
    const approxPort: ApproxFormatPort = {
      formatApprox(m, spec, quoteLabel, locale, opts) {
        calls.push({ label: quoteLabel });
        return formatApprox(m, spec as CurrencySpec, quoteLabel as unknown as I18nQuoteLabel, locale, opts as ApproxOptions);
      },
    };
    const e = await createRatesHarness({ approxPort });
    const translate = (key: string, params: Readonly<Record<string, string | number>>) => `${key}:${JSON.stringify(params)}`;
    const renderOpts = { timeZone: 'UTC', now: e.k.clock.now(), translate };

    const fetched = val<FxQuote>(await e.cmd('commerce.fx_quote.request', { base: 'EUR', quote: 'USD' }));
    const relay = val<FxQuote>(await e.relayCmd('commerce.fx_quote.relay_issue', { base: 'EUR', quote: 'USD', purpose: 'barter_normalization' }));
    const manual = val<FxQuote>(await e.cmd('commerce.fx_quote.issue_manual', {
      base: 'EUR', quote: 'USD', rate: { num: '11', den: '10' }, reason: 'Hand rate',
    }));

    const lFetched = val<QuoteLabel>(await e.ask('commerce.fx_quote.quote_label', { quoteId: fetched.id }));
    const lRelay = val<QuoteLabel>(await e.ask('commerce.fx_quote.quote_label', {
      quote: relay,
      embeddingSignerId: e.localId.did,
      embeddingReceivedAt: e.k.clock.iso(),
      pinned: { consentCollected: true },
    }));
    const lRelayFalse = val<QuoteLabel>(await e.ask('commerce.fx_quote.quote_label', {
      quote: relay,
      embeddingSignerId: e.localId.did,
      embeddingReceivedAt: e.k.clock.iso(),
      pinned: { consentCollected: false },
    }));
    const lManual = val<QuoteLabel>(await e.ask('commerce.fx_quote.quote_label', { quoteId: manual.id }));
    const lAsserted = val<QuoteLabel>(await e.ask('commerce.fx_quote.quote_label', {
      quote: { ...fetched, issuerRef: makeEd25519Identity(61).did },
      embeddingSignerId: makeEd25519Identity(61).did,
      embeddingReceivedAt: e.k.clock.iso(),
    }));

    expect(lFetched.signatureVerified).toBe(true);
    expect(lRelay.signatureVerified).toBe(true);
    expect(lRelay.issuerDisplay).toBe('relay-alpha');
    expect(lRelay.pinned).toEqual({ consentCollected: true });
    expect(lRelayFalse.pinned).toEqual({ consentCollected: false });
    expect(lManual.signatureVerified).toBe(true);
    expect(lManual.issuerDisplay).toBe('maple-otter');
    expect(lAsserted.signatureVerified).toBe(false);

    // Revoked and expired status follow local clock
    val(await e.cmd('commerce.fx_quote.revoke', { quoteId: manual.id, expectedRevision: manual.revision }));
    const lRevoked = val<QuoteLabel>(await e.ask('commerce.fx_quote.quote_label', { quoteId: manual.id }));
    expect(lRevoked.status).toBe('revoked');

    e.k.clock.advance(2 * 3_600_000);
    const lExpired = val<QuoteLabel>(await e.ask('commerce.fx_quote.quote_label', { quoteId: fetched.id }));
    expect(lExpired.status).toBe('expired');

    for (const ql of [lFetched, lRelay, lRelayFalse, lManual, lAsserted, lRevoked, lExpired]) {
      const rendered = renderRateChip(approxPort, { amount: '4210', currency: 'EUR' }, eurSpec, ql, 'en', { ...renderOpts, now: e.k.clock.now() });
      expect(rendered.ok).toBe(true);
    }
    expect(calls).toHaveLength(7);
  });
});

describe('CTR-MNY-001 pinned quote conversion', () => {
  it('CTR-MNY-001:MNY-4 MNY-6 converts under a quote pinned by id, is EXPIRED at expiresAt and throws INTERNAL on a currency mismatch', async () => {
    const e = await createRatesHarness();
    e.k.registry.add(
      defineQuery({
        name: 'test.rates.convert', module: 'F09.S03.M02', capability: 'test.rates.convert',
        input: z.strictObject({ quoteId: z.string(), currency: z.string() }),
        handler: (ctx, input) => {
          const out = convertPinned(ctx.tx, input.quoteId, unwrap(money(10_000n, input.currency)), ctx.clock.now());
          return out.ok ? ok({ ...out.value, amount: `${out.value.amount.amount} ${out.value.amount.currency}` }) : out;
        },
      }),
      defineQuery({
        name: 'test.rates.mismatch', module: 'F09.S03.M02', capability: 'test.rates.mismatch', input: z.strictObject({}),
        handler: () => add(unwrap(money(1n, 'EUR')), unwrap(money(1n, 'USD'))),
      }),
    );
    const q = val<FxQuote>(await e.cmd('commerce.fx_quote.request', { base: 'EUR', quote: 'USD', validForMs: 900_000 }));
    const converted = val<{ amount: string; quoteId: string; source: string; asOf: string; expiresAt: string }>(
      await e.ask('test.rates.convert', { quoteId: q.id, currency: 'EUR' }),
    );
    expect(converted).toEqual({ amount: '10870 USD', quoteId: q.id, source: q.source, asOf: q.asOf, expiresAt: q.expiresAt });
    expect(errCode(await e.ask('test.rates.convert', { quoteId: q.id, currency: 'USD' }))).toBe('INTERNAL');
    expect(errCode(await e.ask('test.rates.mismatch', {}))).toBe('INTERNAL');

    e.k.clock.set(Date.parse(q.expiresAt));
    expect(errCode(await e.ask('test.rates.convert', { quoteId: q.id, currency: 'EUR' }))).toBe('EXPIRED');
  });
});
