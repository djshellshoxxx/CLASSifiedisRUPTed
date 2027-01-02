import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClassRuptedWasm, loadNodeWasm } from '../js/index.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '../../../..');
const pkgDir =
  process.env.WASM_PKG_DIR ||
  (process.env.CARGO_TARGET_DIR ? resolve(process.env.CARGO_TARGET_DIR, 'wasm-pkg') : '');
if (!pkgDir) {
  throw new Error('Set WASM_PKG_DIR (or CARGO_TARGET_DIR) to the wasm-bindgen --target nodejs output directory');
}

const require = createRequire(import.meta.url);
const rawBindings = require(resolve(pkgDir, 'classrupted_wasm.js'));
const sdk = await loadNodeWasm(pkgDir);

const envelopeGolden = JSON.parse(
  readFileSync(
    resolve(repoRoot, 'tests/fixtures/federation/envelope-golden.json'),
    'utf8',
  ),
);
const rfc8032 = JSON.parse(
  readFileSync(
    resolve(repoRoot, 'tests/fixtures/federation/rfc8032.json'),
    'utf8',
  ),
);

function hexToBytes(hex) {
  assert.equal(hex.length % 2, 0);
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

test('WASM boundary exports zero class handles requiring .free() and sdkInfo succeeds', () => {
  for (const [name, exported] of Object.entries(rawBindings)) {
    if (typeof exported === 'function' && exported.prototype) {
      assert.equal(
        typeof exported.prototype.free,
        'undefined',
        `unexpected wasm-bindgen class handle export with .free(): ${name}`,
      );
    }
  }
  const res = sdk.sdkInfo();
  assert.equal(res.ok, true);
  assert.equal(res.value.protocolVersion, 1);
  assert.equal(res.value.sdkVersion, '0.1.0');
  assert.equal(res.value.implementation, 'classrupted-rust-wasm');
  assert.equal(res.value.unicodeVersion, '17.0.0');
  for (const feat of ['ed25519', 'matching', 'parser-api', 'nfc']) {
    assert.ok(res.value.features.includes(feat), `missing feature ${feat}`);
  }
});

test('canonicalizeJson and parseStrictJson enforce RFC 8785 and strict limits', () => {
  const c = sdk.canonicalizeJson(' { "b": -0.0, "a": [1.0, false, null] } ');
  assert.deepEqual(c, {
    ok: true,
    value: { canonical: '{"a":[1,false,null],"b":0}' },
  });

  const dup = sdk.canonicalizeJson('{"k":1,"k":2}');
  assert.equal(dup.ok, false);
  assert.equal(dup.error.code, 'CODEC_REJECTED');
  assert.equal(dup.error.reason, 'duplicate_key');

  const badUtf8 = sdk.canonicalizeJson(new Uint8Array([0xff, 0xfe]));
  assert.equal(badUtf8.ok, false);
  assert.equal(badUtf8.error.code, 'CODEC_REJECTED');
  assert.equal(badUtf8.error.reason, 'invalid_utf8');

  const floatRejected = sdk.parseStrictJson('{"n":1.25}', { rejectFloats: true });
  assert.equal(floatRejected.ok, false);
  assert.equal(floatRejected.error.reason, 'float_not_allowed');

  const bomBytes = new Uint8Array([0xef, 0xbb, 0xbf, 0x7b, 0x7d]);
  assert.equal(sdk.parseStrictJson(bomBytes).ok, false);
  assert.deepEqual(sdk.parseStrictJson(bomBytes, { bom: 'strip' }), {
    ok: true,
    value: { canonical: '{}' },
  });
});

test('sha256Base64url and base64url encode/decode roundtrip strictly', () => {
  assert.deepEqual(sdk.sha256Base64url(''), {
    ok: true,
    value: '47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU',
  });

  const bytes = new Uint8Array([0, 1, 2, 253, 254, 255]);
  const enc = sdk.base64urlEncode(bytes);
  assert.deepEqual(enc, { ok: true, value: 'AAEC_f7_' });

  const dec = sdk.base64urlDecode(enc.value, 64);
  assert.equal(dec.ok, true);
  assert.ok(dec.value.bytes instanceof Uint8Array);
  assert.deepEqual(dec.value.bytes, bytes);
  assert.equal(dec.value.length, 6);

  const padded = sdk.base64urlDecode('AA==', 64);
  assert.equal(padded.ok, false);
  assert.equal(padded.error.code, 'CODEC_REJECTED');

  const tooBig = sdk.base64urlDecode('AAEC_f7_', 2);
  assert.equal(tooBig.ok, false);
  assert.equal(tooBig.error.reason, 'base64_too_large');
});

test('did:key and strict Ed25519 pass all RFC 8032 vectors and reject small-order & malleable S+L', () => {
  for (const vec of rfc8032.vectors) {
    const seed = hexToBytes(vec.secretKey);
    const expectedPk = hexToBytes(vec.publicKey);
    const msg = hexToBytes(vec.messageHex);
    const expectedSig = hexToBytes(vec.signature);

    const derived = sdk.ed25519PublicKey(seed);
    assert.equal(derived.ok, true, vec.name);
    assert.deepEqual(derived.value.publicKey, expectedPk);
    assert.equal(derived.value.publicKeyHex, vec.publicKey);

    const encodedDid = sdk.didKeyEncode(expectedPk);
    assert.deepEqual(encodedDid, { ok: true, value: { did: derived.value.did } });

    const decodedDid = sdk.didKeyDecode(encodedDid.value.did);
    assert.equal(decodedDid.ok, true);
    assert.deepEqual(decodedDid.value.publicKey, expectedPk);

    const signed = sdk.ed25519Sign(seed, msg);
    assert.equal(signed.ok, true, vec.name);
    assert.deepEqual(signed.value.signature, expectedSig);

    const verified = sdk.ed25519VerifyStrict(expectedPk, msg, expectedSig);
    assert.deepEqual(verified, { ok: true, value: { valid: true } });
  }

  for (const mal of rfc8032.malleableVectors) {
    const pk = hexToBytes(mal.publicKey);
    const msg = hexToBytes(mal.messageHex);
    const sig = hexToBytes(mal.signature);
    const res = sdk.ed25519VerifyStrict(pk, msg, sig);
    assert.equal(res.ok, false, mal.name);
    assert.equal(res.error.code, 'FED_SIGNATURE_INVALID');
    assert.ok(
      res.error.reason === 'scalar_not_reduced' ||
        res.error.reason === 'scalar_high_bits',
    );
  }

  const zeroSig = new Uint8Array(64);
  const message = new TextEncoder().encode('small-order test');
  for (const hexPk of rfc8032.smallOrderPublicKeys) {
    const pk = hexToBytes(hexPk);
    const res = sdk.ed25519VerifyStrict(pk, message, zeroSig);
    assert.equal(res.ok, false, `must reject small-order key ${hexPk}`);
    assert.equal(res.error.code, 'FED_SIGNATURE_INVALID');
    assert.ok(
      res.error.reason === 'public_key_small_order' ||
        res.error.reason === 'public_key_non_canonical',
      `unexpected reason for ${hexPk}: ${res.error.reason}`,
    );
  }
});

test('golden envelopes: cidOfEnvelope, signEnvelope, verifyEnvelopeBytes, verifyEnvelopeText', () => {
  const rootSeed = hexToBytes(envelopeGolden.keys.root.seedHex);
  const deviceSeed = hexToBytes(envelopeGolden.keys.device.seedHex);
  const rootEnv = envelopeGolden.federationEnvelopes.rootSigned;
  const deviceEnv = envelopeGolden.federationEnvelopes.deviceSigned;
  const relayEnv = envelopeGolden.federationEnvelopes.relaySigned;

  const rootText = JSON.stringify(rootEnv);
  const rootBytes = new TextEncoder().encode(rootText);

  assert.deepEqual(sdk.cidOfEnvelope(rootText), {
    ok: true,
    value: { cid: rootEnv.cid },
  });

  const vBytes = sdk.verifyEnvelopeBytes(rootBytes, {
    nowMs: 1_793_786_400_000,
    profile: 'portable',
    maxSkewMs: 600_000,
  });
  assert.equal(vBytes.ok, true);
  assert.equal(vBytes.value.cid, rootEnv.cid);
  assert.equal(vBytes.value.author, rootEnv.author);
  assert.equal(vBytes.value.signerKey, rootEnv.author);
  assert.equal(vBytes.value.payload, 'present');
  assert.equal(vBytes.value.createdAtStatus, 'within_skew');
  assert.deepEqual(vBytes.value.notChecked, [
    'chain_position',
    'dedup',
    'delegation',
    'revocation',
  ]);

  const vDevice = sdk.verifyEnvelopeText(JSON.stringify(deviceEnv), {
    nowMs: 1_793_786_400_000,
    profile: 'portable',
  });
  assert.equal(vDevice.ok, true);
  assert.equal(vDevice.value.cid, deviceEnv.cid);
  assert.equal(vDevice.value.signerKey, envelopeGolden.keys.device.did);

  const vRelay = sdk.verifyEnvelopeText(JSON.stringify(relayEnv), {
    nowMs: 1_793_786_400_000,
    profile: 'portable',
  });
  assert.equal(vRelay.ok, true);
  assert.equal(vRelay.value.cid, relayEnv.cid);

  // Re-sign root draft -> byte-identical CID & signature.
  const signedRoot = sdk.signEnvelope(
    {
      type: rootEnv.type,
      author: rootEnv.author,
      createdAt: rootEnv.createdAt,
      seq: rootEnv.seq,
      prev: rootEnv.prev,
      payload: rootEnv.payload,
      ext: rootEnv.ext,
    },
    rootSeed,
    { profile: 'portable' },
  );
  assert.equal(signedRoot.ok, true);
  assert.equal(signedRoot.value.cid, rootEnv.cid);
  assert.equal(signedRoot.value.sig, rootEnv.sig);

  // Re-sign device draft with signerKey -> byte-identical CID & signature.
  const signedDevice = sdk.signEnvelope(
    {
      type: deviceEnv.type,
      author: deviceEnv.author,
      createdAt: deviceEnv.createdAt,
      seq: deviceEnv.seq,
      prev: deviceEnv.prev,
      payload: deviceEnv.payload,
      ext: { stream: 'pub', audience: 'public' },
    },
    deviceSeed,
    { profile: 'portable', signerKey: envelopeGolden.keys.device.did },
  );
  assert.equal(signedDevice.ok, true);
  assert.equal(signedDevice.value.cid, deviceEnv.cid);
  assert.equal(signedDevice.value.sig, deviceEnv.sig);

  // BOM rejected in portable profile, accepted in compat profile.
  const withBom = new Uint8Array(3 + rootBytes.length);
  withBom.set([0xef, 0xbb, 0xbf], 0);
  withBom.set(rootBytes, 3);
  const bomPortable = sdk.verifyEnvelopeBytes(withBom);
  assert.equal(bomPortable.ok, false);
  assert.equal(bomPortable.error.code, 'FEDERATION_ENVELOPE_NOT_CANONICALIZABLE');
  assert.equal(bomPortable.error.reason, 'bom');
  const bomCompat = sdk.verifyEnvelopeBytes(withBom, { profile: 'compat' });
  assert.equal(bomCompat.ok, true);
  assert.equal(bomCompat.value.cid, rootEnv.cid);

  // Tampered payload fails CID check.
  const tampered = structuredClone(rootEnv);
  tampered.payload.title = 'Stolen Bike';
  const badCid = sdk.verifyEnvelopeText(JSON.stringify(tampered));
  assert.equal(badCid.ok, false);
  assert.equal(badCid.error.code, 'FEDERATION_CID_MISMATCH');
  assert.equal(badCid.error.step, 'VS10');
});

test('RFC 9421 Content-Digest and signRequest work end-to-end', () => {
  const body = '{"action":"ping"}';
  const digest = sdk.computeContentDigest(body);
  assert.equal(digest.ok, true);
  assert.match(digest.value.header, /^sha-256=:[A-Za-z0-9+/=]+:$/);

  assert.deepEqual(sdk.verifyContentDigest(digest.value.header, body), {
    ok: true,
    value: { valid: true },
  });
  assert.deepEqual(sdk.verifyContentDigest(digest.value.header, 'different'), {
    ok: true,
    value: { valid: false },
  });

  const seed = new Uint8Array(32).fill(7);
  const signed = sdk.signRequest(
    {
      method: 'POST',
      targetUri: 'https://relay.example/fed/v1/inbox',
      headers: [['content-type', 'application/json']],
      bodyUtf8: body,
      keyid: 'dev-key-1',
      nonce: 'unique-nonce-001',
      nowMs: 1_793_786_400_000,
      profile: 'device',
      expiresInSec: 300,
    },
    seed,
  );
  assert.equal(signed.ok, true);
  assert.equal(signed.value.contentDigest, digest.value.header);
  assert.ok(signed.value.signatureInput.includes('tag="classrup/relay-request/v1"'));
  assert.match(signed.value.signature, /^sig1=:[A-Za-z0-9+/=]+:$/);

  const relaySigned = sdk.signRequest(
    {
      method: 'POST',
      targetUri: 'https://peer.example/fed/v1/sync',
      bodyBase64url: sdk.base64urlEncode(body).value,
      keyid: 'relay-1',
      nonce: 'nonce-r1',
      nowMs: 1_793_786_400_000,
      profile: 'relay',
    },
    seed,
  );
  assert.equal(relaySigned.ok, true);
  assert.ok(!relaySigned.value.signatureInput.includes('tag='));
});

test('discoverCycles finds canonical cycles and reports typed errors', () => {
  const res = sdk.discoverCycles({
    now: 1_700_000_000_000,
    edges: [
      {
        giverId: 'bob',
        receiverId: 'alice',
        inventoryItemId: 'item-b',
        listingCid: 'cid-b',
        wantCid: 'want-a',
        valueMinor: '1000',
        currency: 'CAD',
        distanceBucket: 1,
        wantCreatedAt: 1_699_900_000_000,
      },
      {
        giverId: 'alice',
        receiverId: 'bob',
        inventoryItemId: 'item-a',
        listingCid: 'cid-a',
        wantCid: 'want-b',
        valueMinor: '1000',
        currency: 'CAD',
        distanceBucket: 0,
        wantCreatedAt: 1_699_900_000_000,
      },
    ],
    options: { lmax: 5 },
    clock: { kind: 'zero' },
  });
  assert.equal(res.ok, true);
  assert.equal(res.value.suggestions.length, 1);
  // Canonical rotation puts smallest UTF-16 giver ("alice") first.
  assert.equal(res.value.suggestions[0].legs[0].giverId, 'alice');
  assert.equal(res.value.stats.truncated, 'none');
  assert.equal(res.value.inputHash.length, 43);

  const bad = sdk.discoverCycles({
    now: 1000,
    edges: [
      {
        giverId: 'a',
        receiverId: 'b',
        inventoryItemId: 'i',
        listingCid: 'l',
        wantCid: 'w',
        valueMinor: 'not-a-number',
        currency: 'CAD',
        distanceBucket: 0,
        wantCreatedAt: 0,
      },
    ],
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.error.code, 'MUTINY_INVALID_EDGE_MONEY');
});

test('matchLocalCandidates enforces Unicode 17.0 case-folding, code-point sort, 78-digit prices, and cancel', () => {
  const makeCandidate = (ownerId, listingId, title, amount) => ({
    ownerId,
    listingId,
    remoteRevision: 1,
    cid: `sha256-${listingId}`,
    envelopes: ['e'],
    observedAt: '2026-11-25T00:00:00.000Z',
    conflicted: false,
    evidenceCids: [`sha256-${listingId}`],
    projection: {
      listingId,
      ownerId,
      revision: 1,
      kind: 'sell',
      title,
      description: 'Valid ten-plus character listing description.',
      categoryId: '019a0000-0000-7000-8000-000000000001',
      condition: 'good',
      tags: ['local'],
      locale: 'en-CA',
      regionCell: 'dpz83',
      barterOptIn: true,
      availability: 'available',
      value: { amount, currency: 'CAD' },
      expiresAt: '2027-01-01T00:00:00.000Z',
    },
  });

  const bigLo = '100000000000000000000000000000000000000000000000000000000000000000000000000000';
  const bigMid = '100000000000000000000000000000000000000000000000000000000000000000000000000001';
  const bigHi = '100000000000000000000000000000000000000000000000000000000000000000000000000002';

  const selfDid = 'did:key:z6MkpaJWG1AMBv5Z73MwbGdsL9VY6ajnvPFvbCZn9ajDzN2S';
  const ownerLow = 'did:key:z6MkeTG3bFFSLYVU7VqhgZxqr6YzpaGrQtFMh1uvqGy1vDnP';
  const ownerHigh = 'did:key:z6MkwgaR63138bEEgad7uk993KMX54vBA6KTB4sFhCPnSB2e';
  const res = sdk.matchLocalCandidates({
    criteria: {
      query: '\uA7CE', // Unicode 17.0 uppercase letter -> matches \uA7CF
      price: { currency: 'CAD', min: bigLo, max: bigHi },
    },
    options: { ownerId: selfDid, now: 1_795_651_200_000 },
    candidates: [
      makeCandidate(ownerHigh, '019a0000-0000-7000-8000-000000000002', 'Item \uA7CF A', bigMid),
      makeCandidate(ownerLow, '019a0000-0000-7000-8000-000000000001', 'Item \uA7CF B', bigMid),
    ],
  });
  assert.equal(res.ok, true);
  assert.equal(res.value.length, 2);
  // Deterministic ascending ownerId order.
  assert.equal(res.value[0].ownerId, ownerLow);
  assert.equal(res.value[1].ownerId, ownerHigh);

  // Undecodable non-ASCII DIDs are rejected under CRP-DID-002.
  const badDidRes = sdk.matchLocalCandidates({
    criteria: {},
    options: { ownerId: selfDid, now: 1_795_651_200_000 },
    candidates: [
      makeCandidate('did:key:\uE000bmp', '019a0000-0000-7000-8000-000000000003', 'Item C', bigMid),
    ],
  });
  assert.equal(badDidRes.ok, false);
  assert.equal(badDidRes.error.code, 'VALIDATION_FAILED');

  // Cancellation returns PRECONDITION_FAILED.
  const cancelled = sdk.matchLocalCandidates({
    criteria: {},
    candidates: [],
    options: { ownerId: selfDid, now: 0 },
    cancelled: true,
  });
  assert.equal(cancelled.ok, false);
  assert.equal(cancelled.error.code, 'PRECONDITION_FAILED');
});

test('wrapper never throws on bad JS arguments or malformed JSON', () => {
  const direct = createClassRuptedWasm(rawBindings);
  assert.equal(direct.ed25519PublicKey('not-a-uint8array').ok, false);
  assert.equal(direct.base64urlDecode('abc', -1).ok, false);
  assert.equal(direct.verifyEnvelopeText(12345).ok, false);
  assert.equal(direct.discoverCycles('{broken json').ok, false);
  assert.equal(direct.matchLocalCandidates('{broken json').ok, false);
  assert.equal(direct.signRequest('{broken json', new Uint8Array(32)).ok, false);
});

test('didKeyDecodeStrict matches all 59 did-key-strict.json vectors and strictDidKeys blocks weak author DIDs', () => {
  const strictVectors = JSON.parse(
    readFileSync(
      resolve(repoRoot, 'protocol/test-vectors/crypto/did-key-strict.json'),
      'utf8',
    ),
  );
  assert.equal(strictVectors.cases.length, 59);
  for (const c of strictVectors.cases) {
    const legacy = sdk.didKeyDecode(c.did);
    assert.equal(legacy.ok, true, `legacy ${c.id}`);
    assert.equal(legacy.value.publicKeyHex, c.pk_hex, `legacy pk ${c.id}`);

    const strict = sdk.didKeyDecodeStrict(c.did);
    if (c.expect_strict === 'accept') {
      assert.equal(strict.ok, true, `strict accept ${c.id}`);
      assert.equal(strict.value.publicKeyHex, c.pk_hex, `strict pk ${c.id}`);
    } else {
      assert.equal(strict.ok, false, `strict reject ${c.id}`);
      assert.equal(strict.error.code, 'FEDERATION_DID_UNSUPPORTED', `strict code ${c.id}`);
    }
  }

  // Delegated envelope with weak small-order author + valid device signerKey:
  // rejected when strictDidKeys: true.
  const weakDid = strictVectors.cases[0].did;
  const deviceSeed = hexToBytes(envelopeGolden.keys.device.seedHex);
  const deviceDid = envelopeGolden.keys.device.did;
  const draft = {
    type: 'example/v1',
    author: weakDid,
    createdAt: '2026-11-04T10:00:00.000Z',
    seq: 1,
    prev: null,
    payload: { note: 'delegated weak author test' },
  };
  const signedCompat = sdk.signEnvelope(draft, deviceSeed, {
    profile: 'portable',
    signerKey: deviceDid,
  });
  assert.equal(signedCompat.ok, true);

  const rejectedSign = sdk.signEnvelope(draft, deviceSeed, {
    profile: 'portable',
    signerKey: deviceDid,
    strictDidKeys: true,
  });
  assert.equal(rejectedSign.ok, false);
  assert.equal(rejectedSign.error.code, 'FEDERATION_DID_UNSUPPORTED');

  const rejectedVerify = sdk.verifyEnvelopeText(signedCompat.value.canonical, {
    nowMs: 0,
    profile: 'portable',
    strictDidKeys: true,
  });
  assert.equal(rejectedVerify.ok, false);
  assert.equal(rejectedVerify.error.code, 'FEDERATION_DID_UNSUPPORTED');
  assert.equal(rejectedVerify.error.step, 'VS06');
});

test('verifyEnvelope returns canonical JSON and keeps rejectReservedProto opt-in (default false per OD-34)', () => {
  const rootEnv = envelopeGolden.federationEnvelopes.rootSigned;
  const pretty = JSON.stringify(rootEnv, null, 2);
  const expectedCanonical = sdk.canonicalizeJson(pretty).value.canonical;

  const vText = sdk.verifyEnvelopeText(pretty, { profile: 'portable' });
  assert.equal(vText.ok, true);
  assert.equal(vText.value.canonical, expectedCanonical);

  const vBytes = sdk.verifyEnvelopeBytes(new TextEncoder().encode(pretty), { profile: 'portable' });
  assert.equal(vBytes.ok, true);
  assert.equal(vBytes.value.canonical, expectedCanonical);

  // Appended top-level __proto__: default keeps classrupted-core OD-34 behavior (FEDERATION_CID_MISMATCH).
  const withProto = `{"__proto__":1,${expectedCanonical.slice(1)}`;
  const defaultRes = sdk.verifyEnvelopeText(withProto, { profile: 'compat' });
  assert.equal(defaultRes.ok, false);
  assert.equal(defaultRes.error.code, 'FEDERATION_CID_MISMATCH');

  // Opt-in rejectReservedProto: true rejects right after VS03 (before VS04 v).
  const optInText = sdk.verifyEnvelopeText(withProto, {
    profile: 'compat',
    rejectReservedProto: true,
  });
  assert.equal(optInText.ok, false);
  assert.equal(optInText.error.code, 'FEDERATION_ENVELOPE_NOT_CANONICALIZABLE');
  assert.equal(optInText.error.reason, 'reserved_member');
  assert.equal(optInText.error.step, 'vs03_reserved_member');

  const optInBytes = sdk.verifyEnvelopeBytes(new TextEncoder().encode(withProto), {
    profile: 'compat',
    rejectReservedProto: true,
  });
  assert.equal(optInBytes.ok, false);
  assert.equal(optInBytes.error.code, 'FEDERATION_ENVELOPE_NOT_CANONICALIZABLE');
  assert.equal(optInBytes.error.reason, 'reserved_member');
});

test('chain-order vectors give the SDK verdict through the WASM boundary', () => {
  const doc = JSON.parse(
    readFileSync(resolve(repoRoot, 'protocol/test-vectors/federation/chain-order.json'), 'utf8'),
  );
  const expandFill = (view) => {
    const { fill = [], bufferedEntries = [], ...rest } = view;
    const bulk = fill.flatMap((f) =>
      Array.from({ length: f.count }, (_, i) => ({
        id: `${f.prefix}-${i}`,
        cid: `sha256-${f.prefix}-${i}`,
        author: f.author,
        signerKey: f.author,
        stream: 'fill',
        seq: 2 + i,
        prev: `sha256-${f.prefix}-p${i}`,
        source: f.source,
        isFreshAuthor: f.isFreshAuthor,
        receivedAtMs: f.receivedAtMs + i,
        bufferedUntilMs: f.receivedAtMs + i + 86_400_000,
      })),
    );
    return { ...rest, bufferedEntries: [...bufferedEntries, ...bulk] };
  };
  const run = {
    decide: (c) =>
      sdk.chainDecide(
        JSON.stringify(c.envelope),
        { ...c.input, view: expandFill(c.input.view) },
        { profile: 'portable', nowMs: c.input.nowMs },
      ),
    drain: (c) => sdk.chainDrain(c.input),
    expired: (c) => sdk.chainExpired(c.input),
    verify_chain: (c) => sdk.chainVerify(c.input),
  };
  assert.ok(doc.cases.length >= 46);
  for (const c of doc.cases) {
    const want = c.rust ?? c.expect;
    const got = run[c.op](c);
    if (want.error) {
      const { message, step, ...error } = got.error ?? {};
      if (error.reason === null) delete error.reason;
      assert.deepEqual(error, want.error, c.id);
    } else {
      assert.deepEqual(got, { ok: true, value: want }, c.id);
    }
  }
});

test('tombstones, record time and supersession fail closed through the WASM boundary', () => {
  const statement = {
    type: 'classrup.federation.tombstone/v1',
    author: 'did:a',
    signerKey: 'did:device',
    targetAuthor: 'did:a',
    receiver: 'vault',
  };
  assert.deepEqual(sdk.tombstoneEffect(statement).value, {
    error: 'FEDERATION_TOMBSTONE_UNAUTHORIZED',
  });
  assert.deepEqual(sdk.tombstoneEffect({ ...statement, signerAuthorized: true }).value, {
    effect: 'delete',
  });
  assert.deepEqual(sdk.checkRecordTime({ createdAtMs: 600_001, nowMs: 0 }).value, {
    valid: false,
    reason: 'in_future',
  });
  const version = { author: 'did:a', signerKey: 'did:device', stream: 'pub', seq: 1 };
  assert.deepEqual(
    sdk.recordSupersedes({ newer: { ...version, seq: 2 }, older: version }).value,
    { supersedes: true },
  );
});

test('buildSignatureBase and verifyRequest work end-to-end across replay, tamper, and resolver errors', () => {
  const seed = new Uint8Array(32).fill(0x21);
  const pkHex = sdk.ed25519PublicKey(seed).value.publicKeyHex;
  const nowMs = 1_793_786_400_000;
  const uri = 'https://relay.example/fed/v1/inbox';
  const body = '{"hello":"wasm"}';
  const digest = sdk.computeContentDigest(body).value.header;

  const baseRes = sdk.buildSignatureBase({
    method: 'POST',
    targetUri: uri,
    headers: [['Content-Digest', digest]],
    covered: ['@method', '@target-uri', 'content-digest'],
    paramsTail: '("@method" "@target-uri" "content-digest");created=1793786400;keyid="dev-1";alg="ed25519"',
  });
  assert.equal(baseRes.ok, true);
  assert.ok(baseRes.value.base.includes('"@method": POST\n'));
  assert.ok(baseRes.value.base.includes(`"content-digest": ${digest}\n`));
  assert.ok(
    baseRes.value.base.endsWith(
      '"@signature-params": ("@method" "@target-uri" "content-digest");created=1793786400;keyid="dev-1";alg="ed25519"',
    ),
  );

  const signed = sdk.signRequest(
    {
      method: 'POST',
      targetUri: uri,
      bodyUtf8: body,
      keyid: 'dev-1',
      nonce: 'wasm-nonce-1',
      nowMs,
      profile: 'device',
      expiresInSec: 300,
    },
    seed,
  );
  assert.equal(signed.ok, true);
  const headers = [
    ['Signature-Input', signed.value.signatureInput],
    ['Signature', signed.value.signature],
    ['Content-Digest', signed.value.contentDigest],
  ];

  const verified = sdk.verifyRequest({
    method: 'POST',
    targetUri: uri,
    headers,
    bodyUtf8: body,
    nowMs,
    profile: 'device',
    keys: { 'dev-1': { publicKeyHex: pkHex, kind: 'device' } },
  });
  assert.deepEqual(verified, {
    ok: true,
    value: {
      keyid: 'dev-1',
      kind: 'device',
      tag: 'classrup/relay-request/v1',
      nonce: 'wasm-nonce-1',
      expiresAtMs: nowMs + 600_000,
    },
  });

  const replay = sdk.verifyRequest({
    method: 'POST',
    targetUri: uri,
    headers,
    bodyUtf8: body,
    nowMs: nowMs + 1000,
    profile: 'device',
    keys: { 'dev-1': { publicKeyHex: pkHex, kind: 'device' } },
    seenNonces: [
      { keyid: 'dev-1', nonce: 'wasm-nonce-1', expiresAtMs: verified.value.expiresAtMs },
    ],
  });
  assert.equal(replay.ok, false);
  assert.equal(replay.error.reason, 'replay');
  assert.equal(replay.error.outcome, 'replayed');

  const outage = sdk.verifyRequest({
    method: 'POST',
    targetUri: uri,
    headers,
    bodyUtf8: body,
    nowMs,
    profile: 'device',
    keys: { 'dev-1': { publicKeyHex: pkHex, kind: 'device' } },
    resolverThrows: ['dev-1'],
  });
  assert.equal(outage.ok, false);
  assert.equal(outage.error.code, 'FEDERATION_REQUEST_SIGNATURE_INVALID');
  assert.equal(outage.error.reason, 'key_resolution');
  assert.equal(outage.error.outcome, 'invalid');
});

test('canonicalRing, cycleKey, rankRelevance, rerankFairness, rerankFairnessWindowed, and auditFairnessPage work through WASM', () => {
  const legA = {
    giverId: 'alice',
    receiverId: 'bob',
    inventoryItemId: 'item-a',
    listingCid: 'cid-a',
    wantCid: 'want-b',
    valueMinor: '1000',
    currency: 'CAD',
    distanceBucket: 1,
    wantCreatedAt: 1_699_900_000_000,
  };
  const legB = {
    giverId: 'bob',
    receiverId: 'alice',
    inventoryItemId: 'item-b',
    listingCid: 'cid-b',
    wantCid: 'want-a',
    valueMinor: '1000',
    currency: 'CAD',
    distanceBucket: 0,
    wantCreatedAt: 1_699_900_000_000,
  };

  const ring = sdk.canonicalRing({ legs: [legB, legA] });
  assert.equal(ring.ok, true);
  assert.equal(ring.value.ring[0].giverId, 'alice');

  const key1 = sdk.cycleKey({ legs: [legA, legB] });
  const key2 = sdk.cycleKey({ legs: [legB, legA] });
  assert.equal(key1.ok, true);
  assert.deepEqual(key1, key2);
  assert.equal(key1.value.key.length, 43);

  const nowMs = 1_795_651_200_000;
  const ranked = sdk.rankRelevance({
    candidates: [
      {
        documentId: 'doc-old',
        firstSeenAt: '2026-10-01T00:00:00.000Z',
        bm25: -0.5,
        distanceBucket: 'gt50',
      },
      {
        documentId: 'doc-hot',
        firstSeenAt: '2026-11-25T12:00:00.000Z',
        bm25: -5.0,
        distanceBucket: 'lt5',
      },
    ],
    context: {
      now: nowMs,
      hasText: true,
      hasDistance: true,
      promotionEnabled: false,
    },
  });
  assert.equal(ranked.ok, true);
  assert.equal(ranked.value[0].documentId, 'doc-hot');
  assert.equal(ranked.value[1].documentId, 'doc-old');

  const comps = { text: 0.8, recency: 0.6, distance: null };
  const candidates = [
    { documentId: 'd1', authorDid: 'did:key:a', score: 0.99, promoted: false, authorFirstSeenAt: '2026-01-01T00:00:00.000Z', firstSeenAt: '2026-01-01T00:00:00.000Z', components: comps },
    { documentId: 'd2', authorDid: 'did:key:a', score: 0.98, promoted: false, authorFirstSeenAt: '2026-01-01T00:00:00.000Z', firstSeenAt: '2026-01-01T00:00:00.000Z', components: comps },
    { documentId: 'd3', authorDid: 'did:key:a', score: 0.97, promoted: false, authorFirstSeenAt: '2026-01-01T00:00:00.000Z', firstSeenAt: '2026-01-01T00:00:00.000Z', components: comps },
    { documentId: 'd4', authorDid: 'did:key:a', score: 0.96, promoted: false, authorFirstSeenAt: '2026-01-01T00:00:00.000Z', firstSeenAt: '2026-01-01T00:00:00.000Z', components: comps },
    { documentId: 'd5', authorDid: 'did:key:b', score: 0.80, promoted: false, authorFirstSeenAt: '2026-11-24T00:00:00.000Z', firstSeenAt: '2026-11-24T00:00:00.000Z', components: comps },
    { documentId: 'd6', authorDid: 'did:key:c', score: 0.70, promoted: false, authorFirstSeenAt: '2026-06-01T00:00:00.000Z', firstSeenAt: '2026-06-01T00:00:00.000Z', components: comps },
  ];

  const reranked = sdk.rerankFairness({
    candidates,
    pageParams: { pageSize: 4, windowPosition: 0 },
    options: { now: nowMs, promotionEnabled: true },
  });
  assert.equal(reranked.ok, true);
  assert.equal(reranked.value.items.length, 4);
  assert.ok(reranked.value.stats.authorCapped >= 1);

  const audited = sdk.auditFairnessPage({
    items: reranked.value.items,
    options: { pageSize: 4, promotionEnabled: true },
  });
  assert.equal(audited.ok, true);
  assert.equal(audited.value.ok, true);
  assert.deepEqual(audited.value.violations, []);

  const badOptAudit = sdk.auditFairnessPage({
    items: reranked.value.items,
    options: { pageSize: 0 },
  });
  assert.equal(badOptAudit.ok, true);
  assert.equal(badOptAudit.value.ok, false);
  assert.equal(badOptAudit.value.violations[0].code, 'INVALID_AUDIT_OPTION');

  const p1 = sdk.rerankFairnessWindowed({
    candidates,
    pageParams: { pageSize: 3 },
    options: { now: nowMs, promotionEnabled: true },
  });
  assert.equal(p1.ok, true);
  const p2 = sdk.rerankFairnessWindowed({
    candidates,
    pageParams: { pageSize: 3, carry: p1.value.nextCarry },
    options: { now: nowMs, promotionEnabled: true },
  });
  assert.equal(p2.ok, true);
  const ids1 = new Set(p1.value.items.map((x) => x.documentId));
  for (const item of p2.value.items) {
    assert.equal(ids1.has(item.documentId), false, `duplicate item across windowed pages: ${item.documentId}`);
  }
});

