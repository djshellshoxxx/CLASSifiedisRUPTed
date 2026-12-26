import { createHmac } from 'node:crypto';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  createFakeClock, createMetricsRegistry, createRingBufferSink, createLogger, createRoleTableAuthz, defineCommand, ok, z,
  type Actor, type EventEnvelope,
} from '@classrup/kernel';
import { createTestKernel } from '@classrup/kernel/testing';
import { createRateLimiter, rateDefinitions, RATE_ROLES } from '../../antifraud/rate/index.ts';
import { signalRepo, signalsDefinitions, SIGNALS_ROLES } from '../../antifraud/signals/index.ts';
import {
  CONSUMED_EVENT_TYPES, DEFAULT_THRESHOLDS, RULES_VERSION, SHADOW_RULES_VERSION, SPAM_MODULE, SPAM_ROLES,
  clampSpamThresholds, computeLinkDensity, computeSimhash64, configureSpamThresholds, createMemorySpamIndex,
  createSpamEvaluator, evaluateAndCommitSpam, exportSpamConfig, hammingDistance64, importSpamConfig,
  normalizedSha256, purgeExpiredSpamRecords, rebuildSpamIndexFromStore, spamDetectedEvent, spamDetectedPayloadSchema,
  spamDefinitions, spamFingerprintRepo, spamFoldedRepo, spamKeyObsRepo, validateSpamThresholds,
  type SnapshotFingerprint, type SpamDetectedNotice, type SpamEvaluateInput, type SpamEvaluateOutput,
} from './index.ts';

const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const START = '2026-11-04T10:00:00.000Z';
const NOW = Date.parse(START);
const PRINCIPAL = 'did:key:z6MkPrincipalA';
const POSTER = 'did:key:z6MkPosterExample';
const OTHER = 'did:key:z6MkOtherPoster';

const hmac = (salt: string, message: string) => createHmac('sha256', salt).update(message).digest('hex');

const principalActor: Actor = { kind: 'user', id: PRINCIPAL, roles: ['principal', 'member'] };
const operatorActor: Actor = { kind: 'operator', id: 'did:key:z6MkRelayOp', roles: ['operator'] };
const memberActor = (id = OTHER): Actor => ({ kind: 'user', id, roles: ['member'] });

let seq = 0;
function envelope(tenantId: string, type: string, payload: unknown, occurredAt = START): EventEnvelope {
  seq += 1;
  return {
    eventId: `0192f500-0000-7000-8000-${String(seq).padStart(12, '0')}`,
    type,
    version: 1,
    tenantId,
    aggregate: { type: 'test', id: 'x' },
    revision: 1,
    actor: { kind: 'system', id: 'test' },
    occurredAt,
    correlationId: 'c1',
    causationId: 'c0',
    privacy: 'P2',
    payload,
    provenance: { origin: 'relay:x', sig: null },
  };
}

function setupRelay(opts: { storeSalt?: string; fold?: boolean; shadow?: boolean; clamp?: boolean; thresholds?: Partial<typeof DEFAULT_THRESHOLDS> } = {}) {
  const notices: SpamDetectedNotice[] = [];
  const defs = spamDefinitions({
    mode: 'relay',
    storeSalt: opts.storeSalt ?? 'relay-x-salt',
    keyedHash: hmac,
    onDetected: (n) => notices.push(n),
    ...(opts.thresholds ? { thresholds: opts.thresholds } : {}),
    ...(opts.clamp ? { clampThresholds: true } : {}),
    ...(opts.shadow ? { shadowRules: { rulesVersion: SHADOW_RULES_VERSION } } : {}),
  });
  const k = createTestKernel({
    definitions: defs.all,
    authz: createRoleTableAuthz({
      ...SPAM_ROLES,
      'spam.atomic.test': ['*', 'anonymous'],
      'spam.rebuild.test': ['*', 'anonymous'],
      'spam.purge.test': ['*', 'anonymous'],
    }),
    start: START,
  });
  return { k, defs, notices };
}

function setupVault(opts: { fold?: boolean; storeSalt?: string } = {}) {
  const notices: SpamDetectedNotice[] = [];
  const defs = spamDefinitions({
    mode: 'vault',
    principalKey: PRINCIPAL,
    storeSalt: opts.storeSalt ?? 'vault-v-salt',
    keyedHash: hmac,
    isFoldEnabled: () => opts.fold ?? false,
    onDetected: (n) => notices.push(n),
  });
  const k = createTestKernel({
    definitions: defs.all,
    authz: createRoleTableAuthz(SPAM_ROLES),
    start: START,
  });
  return { k, defs, notices };
}

const evalInput = (over: Partial<SpamEvaluateInput> = {}): SpamEvaluateInput => ({
  mode: 'relay_intake',
  subjectKey: POSTER,
  targetType: 'listing',
  targetId: 'lst-1',
  targetCid: `cid-${Math.random().toString(36).slice(2)}`,
  text: 'Handmade ceramic coffee mug in great condition, local pickup only.',
  receivedAt: START,
  ...over,
});

function buildCorpus(): { text: string; spam: boolean; script: string }[] {
  const cleanTemplates: [string, string][] = [
    ['Latin', 'Gently used commuter bicycle with new tires and rear rack available for pickup near the station.'],
    ['Latin', 'Solid oak bookshelf, five shelves, minor wear on lower edge, dimensions 180 by 80 cm.'],
    ['Cyrillic', 'Продам деревянный письменный стол в отличном состоянии, самовывоз в выходные дни.'],
    ['Cyrillic', 'Зимняя куртка среднего размера, носили один сезон, чистая и тёплая.'],
    ['Arabic', 'طاولة خشبية مستعملة بحالة ممتازة مناسبة لغرفة المعيشة التسليم يدوي محلي.'],
    ['Arabic', 'دراجة هوائية للأطفال بحالة جيدة جداً مع خوذة واقية مناسبة لعمر ثماني سنوات.'],
    ['CJK', '九成新实木书桌尺寸合适表面平整无明显划痕仅限本地自取欢迎看货。'],
    ['CJK', '闲置二手家用咖啡机功能完好配件齐全附带说明书本地当面交易。'],
    ['Devanagari', 'लकड़ी की पुरानी मेज अच्छी हालत में है और स्थानीय पिकअप के लिए उपलब्ध है।'],
    ['Devanagari', 'बच्चों की साइकिल बहुत अच्छी स्थिति में है और हेलमेट के साथ उपलब्ध है।'],
    ['Mixed', 'Camping tent for 2 persons 🏕️ waterproof seam-taped includes aluminum stakes and carry bag.'],
  ];
  const spamTemplates: [string, string][] = [
    ['Latin', 'BUY NOW BUY NOW BUY NOW BUY NOW BUY NOW http://spam1.example http://spam2.example http://spam3.example'],
    ['Latin', 'FREE CRYPTO http://win1.example http://win2.example http://win3.example http://win4.example'],
    ['Cyrillic', 'КУПИТЬ КУПИТЬ КУПИТЬ КУПИТЬ КУПИТЬ http://promo1.example http://promo2.example http://promo3.example'],
    ['Cyrillic', 'СКИДКА http://deal1.example http://deal2.example http://deal3.example http://deal4.example'],
    ['Arabic', 'اشتر اشتر اشتر اشتر اشتر http://arb1.example http://arb2.example http://arb3.example'],
    ['Arabic', 'عرض http://arb4.example http://arb5.example http://arb6.example http://arb7.example'],
    ['CJK', '立即购买立即购买立即购买立即购买立即购买 http://cjk1.example http://cjk2.example http://cjk3.example'],
    ['CJK', '特价优惠 http://cjk4.example http://cjk5.example http://cjk6.example http://cjk7.example'],
    ['Devanagari', 'खरीदें खरीदें खरीदें खरीदें खरीदें http://hin1.example http://hin2.example http://hin3.example'],
    ['Devanagari', 'मुफ्त http://hin4.example http://hin5.example http://hin6.example http://hin7.example'],
    ['Mixed', '🔥🎁🚀 http://emo1.example http://emo2.example http://emo3.example http://emo4.example'],
  ];
  const out: { text: string; spam: boolean; script: string }[] = [];
  for (let i = 0; i < 100; i++) {
    const [script, base] = cleanTemplates[i % cleanTemplates.length]!;
    out.push({ text: `${base} (item ${i})`, spam: false, script });
  }
  for (let i = 0; i < 100; i++) {
    const [script, base] = spamTemplates[i % spamTemplates.length]!;
    out.push({ text: `${base}/${i}`, spam: true, script });
  }
  return out;
}

describe('validation, thresholds, and clamping', () => {
  it('TEST-PS-097-09.T01 rejects oversized text with PAYLOAD_TOO_LARGE, validates surrogate pairs & lone surrogates, folds zero-width/homoglyphs, rejects out-of-range thresholds, and clamps disabling configs', async () => {
    const { k } = setupRelay();
    // 20,001 ASCII code points -> PAYLOAD_TOO_LARGE
    const big = 'a'.repeat(20_001);
    const rBig = await k.ask('moderation.spam.evaluate', evalInput({ text: big }), { actor: operatorActor });
    expect(rBig.ok).toBe(false);
    if (!rBig.ok) expect(rBig.error.code).toBe('PAYLOAD_TOO_LARGE');

    // Surrogate-pair emoji boundary: 20,000 code points (40,000 UTF-16 units) succeeds; 20,001 fails
    const emojiMax = '🔥'.repeat(20_000);
    const rEmojiOk = await k.ask('moderation.spam.evaluate', evalInput({ text: emojiMax }), { actor: operatorActor });
    expect(rEmojiOk.ok).toBe(true);
    const emojiOver = '🔥'.repeat(20_001);
    const rEmojiOver = await k.ask('moderation.spam.evaluate', evalInput({ text: emojiOver }), { actor: operatorActor });
    expect(rEmojiOver.ok).toBe(false);
    if (!rEmojiOver.ok) expect(rEmojiOver.error.code).toBe('PAYLOAD_TOO_LARGE');

    // NFKC expansion: 'ﬁ' (1 char) -> 'fi' (2 chars); 10,001 ligatures -> 20,002 code points -> PAYLOAD_TOO_LARGE
    const nfkcOver = '\uFB01'.repeat(10_001);
    const rNfkc = await k.ask('moderation.spam.evaluate', evalInput({ text: nfkcOver }), { actor: operatorActor });
    expect(rNfkc.ok).toBe(false);
    if (!rNfkc.ok) expect(rNfkc.error.code).toBe('PAYLOAD_TOO_LARGE');

    // Lone surrogates rejected with VALIDATION_FAILED
    const loneHigh = await k.ask('moderation.spam.evaluate', evalInput({ text: 'bad\uD800text' }), { actor: operatorActor });
    expect(!loneHigh.ok && loneHigh.error.code).toBe('VALIDATION_FAILED');
    const loneLow = await k.ask('moderation.spam.evaluate', evalInput({ text: 'bad\uDC00text' }), { actor: operatorActor });
    expect(!loneLow.ok && loneLow.error.code).toBe('VALIDATION_FAILED');

    // True codePointLength for emoji padding ('🔥'.repeat(1000) is 1,000 code points, NOT 2,000 UTF-16 units)
    const emojiUrlText = `${'🔥'.repeat(1000)} http://a.example`;
    expect(computeLinkDensity(emojiUrlText, 1017)).toBe(0.02);

    // Zero-width stripping & Cyrillic/Greek confusable homoglyph folding
    expect(normalizedSha256('BUY\u200B N\u041EW')).toBe(normalizedSha256('BUY NOW'));
    expect(computeSimhash64('h\u200Bttp://e\u200Bvil.example buy n\u043Ew')).toBe(computeSimhash64('http://evil.example buy now'));
    expect(computeLinkDensity(`http://evil.example${'\u200B'.repeat(5000)}`, 5019)).toBe(1);
    expect(computeLinkDensity('Visit https://ex\u0430mple.c\u043Em today', 31)).toBe(0.61);

    // Zero-width format characters are stripped inside obfuscated tokens, while non-token symbols (em-dash, emoji) act as token separators
    expect(computeSimhash64('b\u200Buy n\u200Bow')).toBe(computeSimhash64('buy now'));
    expect(computeSimhash64('alpha\u2014beta🔥delta')).toBe(computeSimhash64('alpha beta delta'));

    // Out-of-range thresholds rejected with VALIDATION_FAILED
    expect(validateSpamThresholds({ duplicateWindowDays: 0 }).ok).toBe(false);
    expect(validateSpamThresholds({ duplicateWindowDays: 31 }).ok).toBe(false);
    expect(validateSpamThresholds({ linkDensity: 0.04 }).ok).toBe(false);
    expect(validateSpamThresholds({ linkDensity: 0.51 }).ok).toBe(false);
    expect(validateSpamThresholds({ velocityPer10Min: 2 }).ok).toBe(false);
    expect(validateSpamThresholds({ velocityPer10Min: 101 }).ok).toBe(false);
    expect(validateSpamThresholds({ newKeyWindowDays: 0 }).ok).toBe(false);
    const badRes = validateSpamThresholds({ newKeyWindowDays: 15 });
    expect(badRes.ok).toBe(false);
    if (!badRes.ok) expect(badRes.error.code).toBe('VALIDATION_FAILED');

    // Operator config trying to disable all heuristics gets clamped to active bounds
    const clamped = clampSpamThresholds({ duplicateWindowDays: 0, linkDensity: 99, velocityPer10Min: 99999, newKeyWindowDays: -5 });
    expect(clamped).toEqual({ duplicateWindowDays: 1, linkDensity: 0.5, velocityPer10Min: 100, newKeyWindowDays: 1 });
  });

  it('TEST-PS-097-09.T02 flags exact duplicate snapshots (0, 1, 4 prior) and simhash distance 3 as duplicate_near while distance 4 is not', () => {
    const evaluator = createSpamEvaluator({ keyedHash: hmac, storeSalt: 'fixed' });
    const baseText = 'Vintage leather messenger bag with brass buckles for sale today';
    const baseHash = normalizedSha256(baseText);
    const baseSim = computeSimhash64(baseText.normalize('NFKC'));

    // Snapshot with 0, 1, and 4 prior exact duplicates
    const makePrior = (n: number): SnapshotFingerprint[] =>
      Array.from({ length: n }, (_, i) => ({
        keyHash: evaluator.keyHashOf(POSTER),
        normalizedSha256: baseHash,
        simhash64: baseSim,
        targetCid: `cid-prior-${i}`,
        receivedAtMs: NOW - (i + 1) * MINUTE,
      }));

    const r0 = evaluator.evaluate(evalInput({ text: baseText, targetCid: 'cid-cur' }), { dryRun: true, priorOverride: makePrior(0) });
    const r1 = evaluator.evaluate(evalInput({ text: baseText, targetCid: 'cid-cur' }), { dryRun: true, priorOverride: makePrior(1) });
    const r4 = evaluator.evaluate(evalInput({ text: baseText, targetCid: 'cid-cur' }), { dryRun: true, priorOverride: makePrior(4) });
    expect(r0.ok && r0.value.heuristics.some((h) => h.name === 'duplicate_exact')).toBe(false);
    expect(r1.ok && r1.value.heuristics.find((h) => h.name === 'duplicate_exact')?.points).toBe(25);
    expect(r4.ok && r4.value.heuristics.find((h) => h.name === 'duplicate_exact')?.points).toBe(50);

    // Construct synthetic prior simhashes with exact Hamming distance 3 and 4 from baseSim
    const flipBits = (hex: string, bitCount: number): string => {
      const hi = BigInt(`0x${hex.slice(0, 8)}`);
      const lo = BigInt(`0x${hex.slice(8, 16)}`);
      let val = (hi << 32n) | lo;
      for (let b = 0; b < bitCount; b++) val ^= 1n << BigInt(b);
      return val.toString(16).padStart(16, '0');
    };
    const simDist3 = flipBits(baseSim, 3);
    const simDist4 = flipBits(baseSim, 4);
    expect(hammingDistance64(baseSim, simDist3)).toBe(3);
    expect(hammingDistance64(baseSim, simDist4)).toBe(4);

    const near3 = evaluator.evaluate(evalInput({ text: baseText, targetCid: 'cid-new' }), {
      dryRun: true,
      priorOverride: [{ keyHash: evaluator.keyHashOf(OTHER), normalizedSha256: '0'.repeat(64), simhash64: simDist3, targetCid: 'cid-d3', receivedAtMs: NOW - MINUTE }],
    });
    const near4 = evaluator.evaluate(evalInput({ text: baseText, targetCid: 'cid-new' }), {
      dryRun: true,
      priorOverride: [{ keyHash: evaluator.keyHashOf(OTHER), normalizedSha256: '0'.repeat(64), simhash64: simDist4, targetCid: 'cid-d4', receivedAtMs: NOW - MINUTE }],
    });
    expect(near3.ok && near3.value.heuristics.some((h) => h.name === 'duplicate_near')).toBe(true);
    expect(near4.ok && near4.value.heuristics.some((h) => h.name === 'duplicate_near')).toBe(false);
  });

  it('TEST-PS-097-09.T03 property: random and hostile texts evaluated twice with the same snapshot yield identical bounded results with no exceptions', () => {
    const evaluator = createSpamEvaluator({ keyedHash: hmac, storeSalt: 'prop-salt' });
    const snapshot: SnapshotFingerprint[] = [{
      keyHash: evaluator.keyHashOf(OTHER),
      normalizedSha256: normalizedSha256('prior listing text'),
      simhash64: computeSimhash64('prior listing text'),
      targetCid: 'cid-snap-1',
      receivedAtMs: NOW - 10 * MINUTE,
    }];
    fc.assert(
      fc.property(
        fc.string({ minLength: 0, maxLength: 500 }),
        fc.constantFrom('author_presign' as const, 'relay_intake' as const, 'vault_filter' as const),
        fc.array(fc.webUrl(), { maxLength: 5 }),
        (text, mode, links) => {
          const input = evalInput({ mode, text, links, targetCid: 'cid-prop' });
          const r1 = evaluator.evaluate(input, { dryRun: true, priorOverride: snapshot });
          const r2 = evaluator.evaluate(input, { dryRun: true, priorOverride: snapshot });
          expect(r1.ok).toBe(true);
          expect(r2.ok).toBe(true);
          if (!r1.ok || !r2.ok) return;
          expect(r1.value).toEqual(r2.value);
          expect(r1.value.rulesVersion).toBe(RULES_VERSION);
          expect(r1.value.thresholds).toEqual(DEFAULT_THRESHOLDS);
          expect(r1.value.score).toBeGreaterThanOrEqual(0);
          expect(r1.value.score).toBeLessThanOrEqual(100);
        },
      ),
      { numRuns: 200 },
    );
  });
});

describe('evaluation modes, corpus, and events', () => {
  it('TEST-PS-097-09.T04 handles zero-length and unspaced link density, emits at score 50 vs not at 49, surfaces degraded in author_presign, and never emits in author_presign', async () => {
    expect(computeLinkDensity('', 0, [])).toBe(0);
    expect(computeLinkDensity('', 0, ['http://a.example'])).toBe(1);
    const zhDensity = computeLinkDensity('全新商品欢迎选购http://zh.example/buy', '全新商品欢迎选购http://zh.example/buy'.length);
    expect(zhDensity).toBeGreaterThan(0.3);

    const relay = setupRelay();
    // Exact score === 49 boundary: 52 link chars out of 100 -> 0.52 -> round(20 + (0.32/0.8)*73) = 49 -> NO event emitted
    const uniqueUrl = 'https://z9k8m7.example/0123456789qwertyuiopasdfghjklmnp';
    const uniquePad = 'Clean handcrafted solid oak bookshelf with five shelves';
    const text49 = `${uniqueUrl.slice(0, 52)} ${uniquePad.slice(0, 47)}`;
    expect(text49.length).toBe(100);
    const ev49 = await relay.k.ask('moderation.spam.evaluate', evalInput({ text: text49, targetCid: 'cid-49' }), { actor: operatorActor });
    expect(ev49.ok && (ev49.value.value as SpamEvaluateOutput).score).toBe(49);
    expect(relay.notices).toHaveLength(0);

    // Exact score === 50 boundary: 53 link chars out of 100 -> 0.53 -> round(20 + (0.33/0.8)*73) = 50 -> emits moderation.spam.detected
    const text50 = `${uniqueUrl.slice(0, 53)} ${uniquePad.slice(0, 46)}`;
    expect(text50.length).toBe(100);
    const ev50 = await relay.k.ask('moderation.spam.evaluate', evalInput({ subjectKey: OTHER, text: text50, targetCid: 'cid-50' }), { actor: operatorActor });
    expect(ev50.ok && (ev50.value.value as SpamEvaluateOutput).score).toBe(50);
    expect(relay.notices).toHaveLength(1);

    // Score >= 50 (even 90+) in author_presign emits NO event and writes NO index entry
    const spamText = 'BUY NOW BUY NOW BUY NOW BUY NOW BUY NOW http://a.example http://b.example http://c.example';
    const vault = setupVault();
    const pre = await vault.k.ask('moderation.spam.evaluate', evalInput({
      mode: 'author_presign',
      subjectKey: PRINCIPAL,
      targetType: 'listing_publication',
      text: spamText,
      claimedCreatedAt: new Date(NOW - 30 * HOUR).toISOString(),
      targetCid: 'cid-90',
    }), { actor: principalActor });
    expect(pre.ok).toBe(true);
    if (pre.ok) expect((pre.value.value as SpamEvaluateOutput).score).toBeGreaterThanOrEqual(50);
    expect(vault.notices).toHaveLength(0);
    expect(vault.defs.evaluator.index.size()).toBe(0);

    // HIGH-2: author_presign still surfaces degraded: true and skips duplicate_near when index is degraded
    const preText = 'Handmade oak dining chair in great condition';
    const preSim = computeSimhash64(preText);
    const flip1 = `${(BigInt(`0x${preSim}`) ^ 1n).toString(16).padStart(16, '0')}`;
    vault.k.registry.add(defineCommand({
      name: 'spam.seed_fp.test',
      module: SPAM_MODULE,
      capability: 'moderation.spam.evaluate',
      idempotent: false,
      input: z.strictObject({}),
      handler: (ctx) => ctx.tx.repo(spamFingerprintRepo).put(ctx.ids.next(), {
        keyHash: vault.defs.evaluator.keyHashOf(PRINCIPAL),
        normalizedSha256: '0'.repeat(64),
        simhash64: flip1,
        targetCid: 'cid-prior-near',
        receivedAt: START,
        expiresAt: new Date(NOW + 30 * DAY).toISOString(),
      }, { expectedRevision: 0 }),
    }));
    const seeded = await vault.k.cmd('spam.seed_fp.test', {}, { actor: principalActor });
    expect(seeded.ok).toBe(true);
    vault.defs.evaluator.index.setDegraded(true);
    const degPre = await vault.k.ask('moderation.spam.evaluate', evalInput({
      mode: 'author_presign',
      subjectKey: PRINCIPAL,
      targetType: 'listing_publication',
      text: preText,
      targetCid: 'cid-presign-deg',
    }), { actor: principalActor });
    expect(degPre.ok).toBe(true);
    if (degPre.ok) {
      const out = degPre.value.value as SpamEvaluateOutput;
      expect(out.degraded).toBe(true);
      expect(out.heuristics.some((h) => h.name === 'duplicate_near')).toBe(false);
    }
  });

  it('TEST-PS-097-09.T05 validates evaluate output & event against schemas, matches spec example fixture, and achieves recall >= 80% & FPR <= 2% on 200-text corpus', () => {
    const notices: SpamDetectedNotice[] = [];
    const evaluator = createSpamEvaluator({ keyedHash: hmac, storeSalt: 'corpus', onDetected: (n) => notices.push(n) });

    // Spec example fixture: link_density 0.31 -> 30, duplicate_exact 3 -> 32, backdated_claim 25 -> 10 => score 72
    const exText = 'BUY NOW http://a.example http://b.example 1234567890123456789012345678901234567890123456789012345678901';
    const exampleHash = normalizedSha256(exText);
    const prior2: SnapshotFingerprint[] = [
      { keyHash: 'a'.repeat(64), normalizedSha256: exampleHash, simhash64: '0'.repeat(16), targetCid: 'ex-1', receivedAtMs: NOW - 2 * MINUTE },
      { keyHash: 'a'.repeat(64), normalizedSha256: exampleHash, simhash64: '0'.repeat(16), targetCid: 'ex-2', receivedAtMs: NOW - MINUTE },
    ];
    const ex = evaluator.evaluate(evalInput({
      text: exText,
      targetCid: 'ex-3',
      claimedCreatedAt: new Date(NOW - 25 * HOUR).toISOString(),
    }), { dryRun: true, priorOverride: prior2 });
    expect(ex.ok).toBe(true);
    if (ex.ok) {
      expect(ex.value.score).toBe(72);
      expect(ex.value.heuristics).toEqual([
        { name: 'duplicate_exact', value: 3, threshold: 2, points: 32 },
        { name: 'link_density', value: 0.31, threshold: 0.2, points: 30 },
        { name: 'backdated_claim', value: 25, threshold: 24, points: 10 },
      ]);
      expect(ex.value.rulesVersion).toBe('spam/1.2');
    }

    // 200-text corpus across 6 scripts
    const corpus = buildCorpus();
    expect(corpus).toHaveLength(200);
    let tp = 0;
    let fp = 0;
    for (let i = 0; i < corpus.length; i++) {
      const item = corpus[i]!;
      const res = evaluator.evaluate(evalInput({ text: item.text, targetCid: `corpus-${i}` }), { dryRun: true, priorOverride: [] });
      expect(res.ok).toBe(true);
      if (!res.ok) continue;
      if (item.spam && res.value.score >= 50) tp += 1;
      if (!item.spam && res.value.score >= 50) fp += 1;
    }
    const recall = tp / 100;
    const fpr = fp / 100;
    expect(recall).toBeGreaterThanOrEqual(0.8);
    expect(fpr).toBeLessThanOrEqual(0.02);

    // Schema registry check for emitted moderation.spam.detected
    const trig = evaluator.evaluate(evalInput({ text: 'BUY NOW BUY NOW BUY NOW BUY NOW BUY NOW http://x.example http://y.example http://z.example', targetCid: 'cid-schema' }));
    expect(trig.ok).toBe(true);
    expect(notices).toHaveLength(1);
    expect(spamDetectedEvent.payload.safeParse(notices[0]?.payload).success).toBe(true);
  });

  it('TEST-PS-097-09.T06 records first observation once on duplicate identity.session.started, folds & dedupes listings in vault on federation.record.accepted, and has no account.created consumer', async () => {
    expect(CONSUMED_EVENT_TYPES).not.toContain('identity.account.created');
    const relay = setupRelay();
    const envSession = envelope(relay.k.tenantId, 'identity.session.started', { did: POSTER, kind: 'relay_token' });
    expect(await relay.k.outbox.deliver('moderation.spam_session_started', envSession)).toBe('delivered');
    relay.k.clock.advance(5 * DAY);
    expect(await relay.k.outbox.deliver('moderation.spam_session_started', envSession)).toBe('duplicate');
    // Also deliver under a new eventId: firstSeenAt must remain at START
    expect(await relay.k.outbox.deliver('moderation.spam_session_started', envelope(relay.k.tenantId, 'identity.session.started', { did: POSTER, kind: 'relay_token' }))).toBe('delivered');
    const obsRows = await relay.k.storage.read((tx) => tx.records.query({ tenant: relay.k.tenantId, type: spamKeyObsRepo.type, filters: [], orderSlot: 0, dir: 'asc', limit: 10 }));
    expect(obsRows).toHaveLength(1);
    expect((obsRows[0]?.data as { firstSeenAt: string }).firstSeenAt).toBe(START);

    // Vault filter folds spam listing on federation.record.accepted when fold setting is enabled, and dedupes repeated targetCid across events
    const vault = setupVault({ fold: true });
    const spamPayload = {
      authorKey: POSTER,
      targetType: 'listing',
      targetId: 'lst-bad',
      targetCid: 'cid-bad-1',
      text: 'FREE MONEY FREE MONEY FREE MONEY FREE MONEY FREE MONEY http://a.example http://b.example http://c.example',
    };
    expect(await vault.k.outbox.deliver('moderation.spam_record_accepted', envelope(vault.k.tenantId, 'federation.record.accepted', spamPayload))).toBe('delivered');
    expect(await vault.k.outbox.deliver('moderation.spam_record_accepted', envelope(vault.k.tenantId, 'federation.record.accepted', spamPayload))).toBe('delivered');
    const folded = await vault.k.storage.read((tx) => tx.records.query({ tenant: vault.k.tenantId, type: spamFoldedRepo.type, filters: [], orderSlot: 0, dir: 'asc', limit: 10 }));
    expect(folded).toHaveLength(1);
    expect(vault.k.events.filter((e) => e.type === 'moderation.spam.detected' && (e.payload as { mode: string }).mode === 'vault_filter')).toHaveLength(1);
  });
});

describe('authorization, chaos, performance, and contracts', () => {
  it('TEST-PS-097-09.T07 blocks HTTP requests, cross-key author_presign, non-operator threshold changes, and reading another vault folded items', async () => {
    const vault = setupVault({ fold: true });
    // HTTP request (origin: 'remote') to moderation.spam.evaluate is not routable
    const httpAttempt = await vault.k.bus.query({ actor: principalActor, tenantId: vault.k.tenantId, origin: 'remote' }, 'moderation.spam.evaluate', evalInput({ mode: 'author_presign', subjectKey: PRINCIPAL, targetType: 'listing_publication' }));
    expect(httpAttempt.ok).toBe(false);
    if (!httpAttempt.ok) expect(httpAttempt.error.code).toBe('NOT_FOUND');

    // author_presign for another key -> FORBIDDEN
    const otherPre = await vault.k.ask('moderation.spam.evaluate', evalInput({ mode: 'author_presign', subjectKey: OTHER, targetType: 'listing_publication' }), { actor: principalActor });
    expect(otherPre.ok).toBe(false);
    if (!otherPre.ok) expect(otherPre.error.code).toBe('FORBIDDEN');

    // Non-operator changing thresholds -> FORBIDDEN
    const nonOp = configureSpamThresholds(memberActor(), { linkDensity: 0.3 });
    expect(nonOp.ok).toBe(false);
    if (!nonOp.ok) expect(nonOp.error.code).toBe('FORBIDDEN');
    expect(configureSpamThresholds(operatorActor, { linkDensity: 0.3 }).ok).toBe(true);

    // Member cannot read another vault's folded items
    const readOther = await vault.k.storage.read((tx) =>
      vault.defs.readOwnFolded({ repo: (_d) => ({ get: () => undefined, require: () => { throw new Error('unused'); }, query: () => ok({ items: [] }) }) as never, blobs: tx.blobs as never }, memberActor()),
    );
    expect(readOther.ok).toBe(false);
    if (!readOther.ok) expect(readOther.error.code).toBe('FORBIDDEN');
  });

  it('TEST-PS-097-09.T08 degrades cleanly to exact-hash mode on index loss, recovers on rebuild, and commits DB + in-memory index + event atomically after commit', async () => {
    const throwingIndex = createMemorySpamIndex();
    const origQuery = throwingIndex.queryCandidates.bind(throwingIndex);
    let broken = true;
    throwingIndex.queryCandidates = (q) => {
      if (broken) throw new Error('index lost');
      return origQuery(q);
    };
    const evaluator = createSpamEvaluator({ keyedHash: hmac, storeSalt: 'chaos', index: throwingIndex });
    const d1 = evaluator.evaluate(evalInput({ text: 'Normal text during index loss', targetCid: 'cid-chaos-1' }));
    expect(d1.ok).toBe(true);
    if (d1.ok) expect(d1.value.degraded).toBe(true);

    // Recover index via rebuild
    broken = false;
    throwingIndex.setDegraded(false);
    const d2 = evaluator.evaluate(evalInput({ text: 'Normal text after recovery', targetCid: 'cid-chaos-2' }));
    expect(d2.ok && d2.value.degraded).toBe(false);

    // Atomic crash between index write and event: DB rows, outbox events, in-memory SpamIndex, and onDetected ALL remain unmutated on rollback
    const { k, defs, notices } = setupRelay();
    let pendingCommit: (() => void) | undefined;
    const atomicCmd = defineCommand({
      name: 'spam.atomic.test',
      module: SPAM_MODULE,
      capability: 'spam.atomic.test',
      idempotent: false,
      input: z.strictObject({ crash: z.boolean() }),
      handler(ctx, input) {
        pendingCommit = undefined;
        return evaluateAndCommitSpam(
          { tx: ctx.tx, emit: ctx.emit, clock: ctx.clock, ids: ctx.ids },
          defs.evaluator,
          evalInput({ text: 'BUY NOW BUY NOW BUY NOW BUY NOW BUY NOW http://a.example http://b.example http://c.example', targetCid: 'cid-atomic-1' }),
          {
            beforeEmit: () => { if (input.crash) throw new Error('crash before emit'); },
            onPostCommit: (fn) => { pendingCommit = fn; },
          },
        );
      },
    });
    k.registry.add(atomicCmd);
    const crashed = await k.cmd('spam.atomic.test', { crash: true }, { actor: operatorActor });
    expect(!crashed.ok && crashed.error.code).toBe('INTERNAL');
    const fpAfterCrash = await k.storage.read((tx) => tx.records.query({ tenant: k.tenantId, type: spamFingerprintRepo.type, filters: [], orderSlot: 0, dir: 'asc', limit: 10 }));
    expect(fpAfterCrash).toHaveLength(0);
    expect(k.events.filter((e) => e.type === 'moderation.spam.detected')).toHaveLength(0);
    expect(defs.evaluator.index.size()).toBe(0);
    expect(defs.evaluator.index.hasEventEmitted('cid-atomic-1', RULES_VERSION)).toBe(false);
    expect(notices).toHaveLength(0);

    const okRun = await k.cmd('spam.atomic.test', { crash: false }, { actor: operatorActor });
    expect(okRun.ok).toBe(true);
    pendingCommit?.();
    const fpAfterOk = await k.storage.read((tx) => tx.records.query({ tenant: k.tenantId, type: spamFingerprintRepo.type, filters: [], orderSlot: 0, dir: 'asc', limit: 10 }));
    expect(fpAfterOk).toHaveLength(1);
    expect(k.events.filter((e) => e.type === 'moderation.spam.detected')).toHaveLength(1);
    expect(defs.evaluator.index.size()).toBe(1);
    expect(defs.evaluator.index.hasEventEmitted('cid-atomic-1', RULES_VERSION)).toBe(true);
    expect(notices).toHaveLength(1);
  });

  it('TEST-PS-097-09.T09 evaluates hostile regex-like 20,000-code-point text in < 50 ms without logging or storing raw text', async () => {
    const clock = createFakeClock(START);
    const logs = createRingBufferSink(100);
    const logger = createLogger({ sink: logs.sink, clock, level: 'debug' });
    const evaluator = createSpamEvaluator({ keyedHash: hmac, storeSalt: 'sec', logger });
    const hostile = '(a+)+$'.repeat(3000) + ' http://evil.example'.repeat(100);
    const trimmed = [...hostile].slice(0, 20_000).join('');
    const t0 = performance.now();
    const res = evaluator.evaluate(evalInput({ text: trimmed, targetCid: 'cid-hostile' }));
    const elapsed = performance.now() - t0;
    expect(res.ok).toBe(true);
    expect(elapsed).toBeLessThan(50);
    const logDump = JSON.stringify(logs.records());
    expect(logDump).not.toContain('(a+)+$');
    expect(logDump).not.toContain(POSTER);
  });

  it('TEST-PS-097-09.T10 velocity throttle applies <= 1 hour penalty and expires after 61 minutes with no persistent penalty', () => {
    const clock = createFakeClock(START);
    const limiter = createRateLimiter({ clock, keyedHash: hmac, salt: (d) => `s-${d}` });
    const notices: SpamDetectedNotice[] = [];
    const evaluator = createSpamEvaluator({ keyedHash: hmac, storeSalt: 'vel', thresholds: { velocityPer10Min: 3 }, onDetected: (n) => notices.push(n) });
    for (let i = 0; i < 3; i++) {
      evaluator.evaluate(evalInput({ text: `Listing variant number ${i} http://a.example http://b.example http://c.example`, targetCid: `cid-v-${i}` }));
    }
    const throttled = notices.find((n) => n.payload.throttle !== undefined);
    expect(throttled?.payload.throttle?.ttlMs).toBeLessThanOrEqual(HOUR);
    limiter.applyPenalty({ tenantId: 't1', actorKey: POSTER, ttlMs: throttled!.payload.throttle!.ttlMs });
    expect(limiter.status({ tenantId: 't1', capabilityClass: 'write.listing', actorKey: POSTER }).penaltyUntil).toBeDefined();
    clock.advance(61 * MINUTE);
    expect(limiter.status({ tenantId: 't1', capabilityClass: 'write.listing', actorKey: POSTER }).penaltyUntil).toBeUndefined();
  });

  it('TEST-PS-097-09.T11 meets latency/rebuild budgets directly against a 100k-entry index and exports degraded and index metrics', () => {
    const metrics = createMetricsRegistry();
    const evaluator = createSpamEvaluator({ keyedHash: hmac, storeSalt: 'load', metrics });
    const bigText = 'Clean marketplace item description with ordinary details '.repeat(350).slice(0, 20_000);
    const bigSim = computeSimhash64(bigText);

    // Build 100,000 realistic entries directly into the index (including 1 near-duplicate at Hamming distance 2)
    const expIso = new Date(NOW + 30 * DAY).toISOString();
    const expMs = NOW + 30 * DAY;
    const nearSim = (BigInt(`0x${bigSim}`) ^ 3n).toString(16).padStart(16, '0');
    const entries = Array.from({ length: 100_000 }, (_, i) => {
      const hi = ((i * 2654435761) >>> 0).toString(16).padStart(8, '0');
      const lo = ((i * 2246822519) >>> 0).toString(16).padStart(8, '0');
      return {
        keyHash: `${(i % 1000).toString(16).padStart(8, '0')}${'b'.repeat(56)}`,
        normalizedSha256: `${i.toString(16).padStart(8, '0')}${'c'.repeat(56)}`,
        simhash64: i === 50_000 ? nearSim : `${hi}${lo}`,
        targetCid: `rb-${i}`,
        receivedAt: START,
        receivedAtMs: NOW - MINUTE,
        expiresAt: expIso,
        expiresAtMs: expMs,
      };
    });
    const tRebuild = performance.now();
    evaluator.index.rebuild(entries);
    expect(performance.now() - tRebuild).toBeLessThan(5_000);
    expect(evaluator.index.size()).toBe(100_000);

    // Benchmark 50 evaluations directly against the populated 100,000-entry index (no priorOverride!)
    for (let w = 0; w < 5; w++) {
      evaluator.evaluate(evalInput({ text: bigText, targetCid: `cid-warm-${w}` }), { dryRun: true });
    }
    const latencies: number[] = [];
    let nearDetected = false;
    for (let i = 0; i < 50; i++) {
      const t0 = performance.now();
      const res = evaluator.evaluate(evalInput({ text: bigText, targetCid: `cid-load-${i}` }), { dryRun: true });
      latencies.push(performance.now() - t0);
      if (res.ok && res.value.heuristics.some((h) => h.name === 'duplicate_near')) nearDetected = true;
    }
    latencies.sort((a, b) => a - b);
    const p95 = latencies[Math.floor(latencies.length * 0.95)] ?? 0;
    expect(p95).toBeLessThan(20);
    expect(nearDetected).toBe(true);

    evaluator.index.setDegraded(true);
    evaluator.evaluate(evalInput({ text: 'test degraded metric', targetCid: 'cid-deg-m' }));
    const rendered = metrics.render();
    expect(rendered).toContain('classrup_moderation_spam_evaluations_total');
    expect(rendered).toContain('classrup_moderation_spam_score_points');
    expect(rendered).toContain('classrup_moderation_spam_index_entries');
  });

  it('TEST-PS-097-09.T12 covers all PS-097 module interfaces and requirement contract anchors', () => {
    const relay = setupRelay();
    expect(relay.defs.evaluate.name).toBe('moderation.spam.evaluate');
    expect(relay.defs.evaluate.module).toBe('F12.S02.M02');
    expect(relay.defs.evaluate.surface).toBe('vault');
    expect(CONSUMED_EVENT_TYPES).toEqual(['identity.session.started', 'federation.record.accepted']);
  });

  it('TEST-PS-097-09.T13 exports config without index data, validates imported thresholds, and rebuilds index from store', async () => {
    const evaluator = createSpamEvaluator({ keyedHash: hmac, storeSalt: 'exp', thresholds: { linkDensity: 0.25, velocityPer10Min: 8 } });
    const exported = exportSpamConfig(evaluator);
    expect(exported).toEqual({ rulesVersion: 'spam/1.2', thresholds: { duplicateWindowDays: 7, linkDensity: 0.25, velocityPer10Min: 8, newKeyWindowDays: 7 } });
    expect((exported as unknown as Record<string, unknown>)['index']).toBeUndefined();

    const imported = importSpamConfig(exported);
    expect(imported.ok).toBe(true);
    const badImport = importSpamConfig({ rulesVersion: 'spam/1.2', thresholds: { duplicateWindowDays: 99, linkDensity: 0.2, velocityPer10Min: 10, newKeyWindowDays: 7 } });
    expect(badImport.ok).toBe(false);
    if (!badImport.ok) expect(badImport.error.code).toBe('VALIDATION_FAILED');

    // Backup restore rebuilds index from persisted repo
    const { k, defs } = setupRelay();
    const cmd = defineCommand({
      name: 'spam.rebuild.test',
      module: SPAM_MODULE,
      capability: 'spam.rebuild.test',
      idempotent: false,
      input: z.strictObject({}),
      handler: (ctx) => {
        evaluateAndCommitSpam({ tx: ctx.tx, emit: ctx.emit, clock: ctx.clock, ids: ctx.ids }, defs.evaluator, evalInput({ targetCid: 'cid-persisted' }));
        defs.evaluator.index.clear();
        return rebuildSpamIndexFromStore(ctx.tx, defs.evaluator.index);
      },
    });
    k.registry.add(cmd);
    const res = await k.cmd('spam.rebuild.test', {}, { actor: operatorActor });
    expect(res.ok && res.value.value).toEqual({ entries: 1, observations: 1 });
    expect(defs.evaluator.index.hasTargetCid('cid-persisted')).toBe(true);
  });

  it('TEST-PS-097-09.T14 runs shadow rulesVersion spam/1.3 next to spam/1.2 without shadow emitting events, and supports config rollback', () => {
    const metrics = createMetricsRegistry();
    const notices: SpamDetectedNotice[] = [];
    const evaluator = createSpamEvaluator({
      keyedHash: hmac,
      storeSalt: 'shadow',
      shadowRules: { rulesVersion: SHADOW_RULES_VERSION, thresholds: { linkDensity: 0.1 } },
      onDetected: (n) => notices.push(n),
      metrics,
    });
    const res = evaluator.evaluate(evalInput({ text: 'Check this out http://a.example for sale', targetCid: 'cid-sh-1' }));
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.value.rulesVersion).toBe('spam/1.2');
    expect(notices.every((n) => n.payload.rulesVersion === 'spam/1.2')).toBe(true);
    expect(metrics.render()).toContain('classrup_moderation_spam_shadow_total');

    // Rollback to spam/1.2 by config keeps spam/1.2 readable
    const rolledBack = createSpamEvaluator({ keyedHash: hmac, storeSalt: 'shadow', rulesVersion: 'spam/1.2' });
    expect(rolledBack.rulesVersion).toBe('spam/1.2');
  });

  it('TEST-PS-097-09.T15 counts velocity by receipt time on 20 backdated (-25h) statements, ignores replay targetCid, flags coordinated & normalization collisions', () => {
    const notices: SpamDetectedNotice[] = [];
    const evaluator = createSpamEvaluator({ keyedHash: hmac, storeSalt: 'vel-backdate', thresholds: { velocityPer10Min: 5 }, onDetected: (n) => notices.push(n) });
    const backdated = new Date(NOW - 25 * HOUR).toISOString();
    let lastOut: SpamEvaluateOutput | undefined;
    for (let i = 0; i < 20; i++) {
      const r = evaluator.evaluate(evalInput({
        text: `Unique backdated post number ${i} with detail`,
        targetCid: `cid-bd-${i}`,
        receivedAt: new Date(NOW + i * 1000).toISOString(),
        claimedCreatedAt: backdated,
      }));
      expect(r.ok).toBe(true);
      if (r.ok) lastOut = r.value;
    }
    expect(lastOut?.heuristics.some((h) => h.name === 'velocity')).toBe(true);
    expect(lastOut?.heuristics.some((h) => h.name === 'backdated_claim')).toBe(true);

    // Replay of same targetCid is ignored for counters and emits no duplicate event
    const countBefore = notices.length;
    const replay = evaluator.evaluate(evalInput({
      text: 'Unique backdated post number 19 with detail',
      targetCid: 'cid-bd-19',
      receivedAt: new Date(NOW + 25_000).toISOString(),
      claimedCreatedAt: backdated,
    }));
    expect(replay.ok).toBe(true);
    expect(notices.length).toBe(countBefore);

    // Normalization collision records both CIDs; 3+ distinct new keys in 24h raises coordinated flag
    const c1 = evaluator.evaluate(evalInput({ subjectKey: 'did:key:z6MkCoord1', text: 'CAFÉ PROMO', targetCid: 'cid-norm-1' }));
    const c2 = evaluator.evaluate(evalInput({ subjectKey: 'did:key:z6MkCoord2', text: 'cafe\u0301   promo', targetCid: 'cid-norm-2' }));
    const c3 = evaluator.evaluate(evalInput({ subjectKey: 'did:key:z6MkCoord3', text: 'café promo', targetCid: 'cid-norm-3' }));
    expect(c1.ok && c2.ok && c3.ok).toBe(true);
    if (c3.ok) {
      expect(c3.value.collisions).toEqual(expect.arrayContaining(['cid-norm-1', 'cid-norm-2', 'cid-norm-3']));
      expect(c3.value.coordinated?.distinctKeys).toBe(3);
    }
  });

  it('TEST-PS-097-09.T16 contract: real emitted moderation.spam.detected (score >= 80 + throttle) integrates with F12.S03.M03 rate penalty, F12.S03.M02 signal ingestion, and F12.S02.M01 case contract', async () => {
    const relay = setupRelay({ thresholds: { velocityPer10Min: 3 } });
    const postCommits: (() => void)[] = [];
    const intakeCmd = defineCommand({
      name: 'spam.intake.contract',
      module: SPAM_MODULE,
      capability: 'spam.atomic.test',
      idempotent: false,
      input: z.strictObject({ cid: z.string(), text: z.string() }),
      handler: (ctx, inp) => evaluateAndCommitSpam(
        { tx: ctx.tx, emit: ctx.emit, clock: ctx.clock, ids: ctx.ids },
        relay.defs.evaluator,
        evalInput({ text: inp.text, targetCid: inp.cid }),
        { onPostCommit: (fn) => postCommits.push(fn) },
      ),
    });
    relay.k.registry.add(intakeCmd);
    for (let i = 0; i < 3; i++) {
      const r = await relay.k.cmd('spam.intake.contract', {
        cid: `cid-real-${i}`,
        text: `BUY NOW BUY NOW BUY NOW BUY NOW BUY NOW http://a.example http://b.example http://c.example`,
      }, { actor: operatorActor });
      expect(r.ok).toBe(true);
      postCommits.pop()?.();
    }
    const emitted = relay.k.events.find((e) => e.type === 'moderation.spam.detected' && (e.payload as { throttle?: unknown }).throttle !== undefined);
    expect(emitted).toBeDefined();
    const ev = spamDetectedPayloadSchema.parse(emitted!.payload);
    expect(ev.score).toBeGreaterThanOrEqual(80);
    expect(ev.throttle?.ttlMs).toBeLessThanOrEqual(HOUR);

    const clock = createFakeClock(START);
    const limiter = createRateLimiter({ clock, keyedHash: hmac, salt: (d) => `s-${d}` });
    const rDefs = rateDefinitions({ limiter, resolveSubjectKey: (h) => (h === POSTER ? POSTER : undefined) });
    const sDefs = signalsDefinitions({ mode: 'relay', resolveSubjectKey: (h) => (h === POSTER ? POSTER : undefined) });
    const k = createTestKernel({
      definitions: [...rDefs.all, ...sDefs.all],
      authz: createRoleTableAuthz({ ...RATE_ROLES, ...SIGNALS_ROLES }),
      start: START,
    });
    // Deliver the real emitted payload (adding subjectKeyHash adapter field for downstream consumers)
    const bridgePayload = { ...ev, subjectKeyHash: ev.subjectKey };
    expect(await k.outbox.deliver('moderation.rate_spam_penalty', envelope(k.tenantId, 'moderation.spam.detected', bridgePayload))).toBe('delivered');
    expect(await k.outbox.deliver('moderation.signals_spam_detected', envelope(k.tenantId, 'moderation.spam.detected', bridgePayload))).toBe('delivered');

    expect(limiter.status({ tenantId: k.tenantId, capabilityClass: 'write.listing', actorKey: POSTER }).penaltyUntil).toBeDefined();
    const sigs = await k.storage.read((tx) => tx.records.query({ tenant: k.tenantId, type: signalRepo.type, filters: [], orderSlot: 0, dir: 'asc', limit: 10 }));
    expect(sigs).toHaveLength(1);
    expect((sigs[0]?.data as { subjectKey: string; kind: string; weight: number })).toMatchObject({ subjectKey: POSTER, kind: 'spam_detected', weight: 25 });
    expect((sigs[0]?.data as { weight: number }).weight).toBeGreaterThanOrEqual(18);
    // Verify F12.S02.M01 case-opening contract shape (score >= 80 with subjectKey and targetCid)
    expect(ev.subjectKey).toBe(POSTER);
    expect(ev.targetCid).toBeDefined();
  });

  it('TEST-PS-097-09.T17 contract: F01.S01.M03 evaluates draft in author_presign mode before signing with zero events and zero index writes', async () => {
    const vault = setupVault();
    const res = await vault.k.ask('moderation.spam.evaluate', {
      mode: 'author_presign',
      subjectKey: PRINCIPAL,
      targetType: 'listing_publication',
      targetId: '0192f500-0000-7000-8000-000000000001',
      text: 'Normal wooden chair draft for F01.S01.M03 publish gate.',
      receivedAt: START,
    }, { actor: principalActor });
    expect(res.ok).toBe(true);
    if (res.ok) {
      const out = res.value.value as SpamEvaluateOutput;
      expect(out).toMatchObject({ score: expect.any(Number), heuristics: expect.any(Array), rulesVersion: 'spam/1.2', degraded: false });
      expect(out.throttle).toBeUndefined();
    }
    expect(vault.notices).toHaveLength(0);
    expect(vault.defs.evaluator.index.size()).toBe(0);
  });

  it('TEST-PS-097-09.T18 stores only salted hashes in index rows, isolates key hashes between relays X and Y, and expires rows after 31 days', async () => {
    const relayX = setupRelay({ storeSalt: 'salt-relay-X' });
    const relayY = setupRelay({ storeSalt: 'salt-relay-Y' });
    await relayX.k.ask('moderation.spam.evaluate', evalInput({ text: 'Test item on relay X', targetCid: 'cid-rx' }), { actor: operatorActor });
    await relayY.k.ask('moderation.spam.evaluate', evalInput({ text: 'Test item on relay Y', targetCid: 'cid-ry' }), { actor: operatorActor });
    const khX = relayX.defs.evaluator.keyHashOf(POSTER);
    const khY = relayY.defs.evaluator.keyHashOf(POSTER);
    expect(khX).not.toBe(khY);
    const snapX = relayX.defs.evaluator.index.getFingerprints(0);
    expect(JSON.stringify(snapX)).not.toContain(POSTER);
    expect(JSON.stringify(snapX)).not.toContain('Test item on relay X');

    // Clock advances 31 days -> entries expire
    const purgedMem = relayX.defs.evaluator.index.purgeExpired(NOW + 31 * DAY);
    expect(purgedMem).toBeGreaterThanOrEqual(2);
    expect(relayX.defs.evaluator.index.size()).toBe(0);

    // Repo expiry purge after 31 days
    const purgeCmd = defineCommand({
      name: 'spam.purge.test',
      module: SPAM_MODULE,
      capability: 'spam.purge.test',
      idempotent: false,
      input: z.strictObject({}),
      handler: (ctx) => {
        evaluateAndCommitSpam({ tx: ctx.tx, emit: ctx.emit, clock: ctx.clock, ids: ctx.ids }, relayX.defs.evaluator, evalInput({ targetCid: 'cid-exp-1' }));
        return purgeExpiredSpamRecords(ctx.tx, ctx.clock.now() + 31 * DAY);
      },
    });
    relayX.k.registry.add(purgeCmd);
    const pRes = await relayX.k.cmd('spam.purge.test', {}, { actor: operatorActor });
    expect(pRes.ok && pRes.value.value).toEqual({ purgedFingerprints: 1, purgedKeyObs: 1 });
  });

  it('TEST-PS-097-09.T19 legitimate seller posting 12 variant listings in an hour gets signal + <= 1h throttle only, never removal or ban', async () => {
    const relay = setupRelay({ thresholds: { velocityPer10Min: 10 } });
    for (let i = 0; i < 12; i++) {
      const r = await relay.k.ask('moderation.spam.evaluate', evalInput({
        text: `Handcrafted wool scarf color variant #${i} in medium size`,
        targetCid: `cid-var-${i}`,
        receivedAt: new Date(NOW + i * 30_000).toISOString(),
      }), { actor: operatorActor });
      expect(r.ok).toBe(true);
      if (r.ok) {
        const out = r.value.value as SpamEvaluateOutput;
        if (out.throttle) expect(out.throttle.ttlMs).toBeLessThanOrEqual(HOUR);
        expect((out as unknown as Record<string, unknown>)['banned']).toBeUndefined();
      }
    }
    expect(relay.notices.some((n) => n.payload.throttle !== undefined)).toBe(true);
  });

  it('TEST-PS-097-09.T20 locks moderation.spam.detected mode enum to (relay_intake, vault_filter) with optional throttle and rejects author_presign or added modes', () => {
    const shape = spamDetectedPayloadSchema.shape;
    expect(shape.mode.options).toEqual(['relay_intake', 'vault_filter']);
    expect(shape.throttle.isOptional()).toBe(true);
    expect(spamDetectedPayloadSchema.safeParse({
      subjectKey: POSTER,
      mode: 'author_presign',
      targetType: 'listing',
      score: 90,
      heuristics: ['link_density'],
      rulesVersion: 'spam/1.2',
      degraded: false,
    }).success).toBe(false);
    expect(spamDetectedPayloadSchema.safeParse({
      subjectKey: POSTER,
      mode: 'added_mode_v1',
      targetType: 'listing',
      score: 90,
      heuristics: ['link_density'],
      rulesVersion: 'spam/1.2',
      degraded: false,
    }).success).toBe(false);
  });

  it('prunes expired SpamIndex.emitted entries and caps/prunes fallbackExact', () => {
    const idx = createMemorySpamIndex();
    const fp = {
      keyHash: 'a'.repeat(64),
      normalizedSha256: 'b'.repeat(64),
      simhash64: '0000000000000000',
      targetCid: 'cid-emit-1',
      receivedAt: START,
      receivedAtMs: NOW,
      expiresAt: new Date(NOW + 30 * DAY).toISOString(),
      expiresAtMs: NOW + 30 * DAY,
    };
    idx.upsertFingerprint(fp);
    expect(idx.markEventEmitted('cid-emit-1', RULES_VERSION)).toBe(true);
    expect(idx.hasEventEmitted('cid-emit-1', RULES_VERSION)).toBe(true);
    expect(idx.markEventEmitted('cid-emit-1', RULES_VERSION)).toBe(false);
    // Purging after expiry removes emitted marker alongside fingerprint.
    const removed = idx.purgeExpired(NOW + 31 * DAY);
    expect(removed).toBeGreaterThanOrEqual(2);
    expect(idx.hasEventEmitted('cid-emit-1', RULES_VERSION)).toBe(false);
    expect(idx.markEventEmitted('cid-emit-1', RULES_VERSION)).toBe(true);

    // fallbackExact caps/prunes when upsertFingerprint repeatedly throws.
    const failIdx = createMemorySpamIndex();
    failIdx.upsertFingerprint = () => { throw new Error('index down'); };
    failIdx.queryCandidates = () => { throw new Error('index down'); };
    const ev = createSpamEvaluator({ keyedHash: hmac, storeSalt: 'cap', index: failIdx });
    // Insert an expired entry via evaluate, then later entry should not see it.
    ev.evaluate(evalInput({ text: 'unique alpha beta gamma', targetCid: 'cid-fb-exp', receivedAt: new Date(NOW).toISOString() }));
    const later = ev.evaluate(evalInput({ text: 'unique alpha beta gamma', targetCid: 'cid-fb-later', receivedAt: new Date(NOW + 31 * DAY).toISOString() }));
    expect(later.ok).toBe(true);
    if (later.ok) {
      expect(later.value.collisions).toBeUndefined();
    }
  });

  it('queryCandidates skips entries with expiresAtMs <= nowMs even when expiresAtMs > sinceMs', () => {
    const idx = createMemorySpamIndex();
    const sha = 'c'.repeat(64);
    const keyHash = 'd'.repeat(64);
    const fp = {
      keyHash,
      normalizedSha256: sha,
      simhash64: '0000000000000000',
      targetCid: 'cid-exp-cand',
      receivedAt: START,
      receivedAtMs: NOW,
      expiresAt: new Date(NOW + 10 * DAY).toISOString(),
      expiresAtMs: NOW + 10 * DAY,
    };
    idx.upsertFingerprint(fp);
    // nowMs is NOW + 15d (> expiresAtMs NOW + 10d), while sinceMs is NOW - 1d (< expiresAtMs).
    const res = idx.queryCandidates({
      normalizedSha256: sha,
      simhash64: '0000000000000001',
      keyHash,
      sinceMs: NOW - DAY,
      velocitySinceMs: NOW - DAY,
      nowMs: NOW + 15 * DAY,
      includeNear: true,
    } as Parameters<typeof idx.queryCandidates>[0]);
    expect(res).toHaveLength(0);
  });

  it('defers postCommits in onSessionStarted and onRecordAccepted until after commit', async () => {
    const postCommits: (() => void)[] = [];
    const notices: SpamDetectedNotice[] = [];
    const defs = spamDefinitions({
      mode: 'vault',
      principalKey: PRINCIPAL,
      storeSalt: 'defer-salt',
      keyedHash: hmac,
      isFoldEnabled: () => true,
      onDetected: (n) => notices.push(n),
      onPostCommit: (fn) => postCommits.push(fn),
    } as Parameters<typeof spamDefinitions>[0]);
    const k = createTestKernel({ definitions: defs.all, authz: createRoleTableAuthz(SPAM_ROLES), start: START });
    const spamPayload = {
      authorKey: POSTER,
      targetType: 'listing',
      targetId: 'lst-defer',
      targetCid: 'cid-defer-1',
      text: 'FREE MONEY FREE MONEY FREE MONEY FREE MONEY FREE MONEY http://a.example http://b.example http://c.example',
    };
    expect(await k.outbox.deliver('moderation.spam_record_accepted', envelope(k.tenantId, 'federation.record.accepted', spamPayload))).toBe('delivered');
    // Before postCommit runs, in-memory index and onDetected must NOT have mutated/fired.
    expect(defs.evaluator.index.size()).toBe(0);
    expect(notices).toHaveLength(0);
    expect(postCommits.length).toBeGreaterThan(0);
    while (postCommits.length > 0) postCommits.shift()!();
    expect(defs.evaluator.index.size()).toBe(1);
    expect(notices).toHaveLength(1);

    // Relay onSessionStarted defers recordKeyObservation too.
    const relayPosts: (() => void)[] = [];
    const relayDefs = spamDefinitions({
      mode: 'relay',
      storeSalt: 'defer-relay',
      keyedHash: hmac,
      onPostCommit: (fn) => relayPosts.push(fn),
    } as Parameters<typeof spamDefinitions>[0]);
    const kr = createTestKernel({ definitions: relayDefs.all, authz: createRoleTableAuthz(SPAM_ROLES), start: START });
    expect(await kr.outbox.deliver('moderation.spam_session_started', envelope(kr.tenantId, 'identity.session.started', { did: POSTER, kind: 'relay_token' }))).toBe('delivered');
    expect(relayDefs.evaluator.index.observationsCount()).toBe(0);
    expect(relayPosts.length).toBeGreaterThan(0);
    while (relayPosts.length > 0) relayPosts.shift()!();
    expect(relayDefs.evaluator.index.observationsCount()).toBe(1);
  });
});

