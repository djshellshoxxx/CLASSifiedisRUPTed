#!/usr/bin/env node
/**
 * ClassRupted conformance adapter (ADAPTER-PROTOCOL.md v1) backed by the compiled
 * WebAssembly (`wasm32-unknown-unknown` via `wasm-bindgen --target nodejs`) `classrupted-wasm`
 * binary.
 *
 * Proves that the compiled WebAssembly build passes the language-neutral `cr-conformance`
 * suites directly in Node.js (CC-1 partial, CC-2, CC-3 partial, CC-4, CC-6a, CC-6b).
 *
 * Environment:
 *   WASM_PKG_DIR — directory containing `wasm-bindgen --target nodejs` output (`classrupted_wasm.js`
 *                  and `classrupted_wasm_bg.wasm`). Defaults to `/home/antigravity/cr-target-wasm/wasm-pkg`.
 */
import { createInterface } from 'node:readline';
import { resolve } from 'node:path';
import { loadNodeWasm } from '../../../../sdk/rust/wasm/js/index.mjs';

const rawPkgDir = process.env.WASM_PKG_DIR;
if (!rawPkgDir) {
  process.stderr.write(
    'WASM_PKG_DIR must be set to the directory containing wasm-bindgen --target nodejs output.\n',
  );
  process.exit(2);
}
const pkgDir = resolve(rawPkgDir);
const sdk = await loadNodeWasm(pkgDir);

function fromHex(hex) {
  if (typeof hex !== 'string' || hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) {
    throw new Error('invalid hex');
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function unsupported(id, op) {
  return { id, ok: false, error: { code: 'ADAPTER_UNSUPPORTED', message: `unsupported op: ${op}` } };
}

function handleRequest(req) {
  if (!req || typeof req !== 'object' || Array.isArray(req)) {
    return { id: 0, ok: false, error: { code: 'ADAPTER_BAD_REQUEST', message: 'request must be a JSON object' } };
  }
  const { id, op, profile, input } = req;
  if (typeof op !== 'string') {
    return { id: id ?? 0, ok: false, error: { code: 'ADAPTER_BAD_REQUEST', message: 'missing op string' } };
  }
  try {
    switch (op) {
      case 'meta.hello': {
        const info = sdk.sdkInfo();
        if (!info.ok) return { id, ok: false, error: { code: 'ADAPTER_INTERNAL', message: info.error.message } };
        return {
          id,
          ok: true,
          result: {
            adapter: 'classrupted-rust-wasm-node',
            version: info.value.sdkVersion,
            protocol: 1,
          },
        };
      }

      case 'json.parse_strict': {
        const raw = fromHex(input.input_hex);
        const opts = {};
        if (input.options && typeof input.options === 'object' && !Array.isArray(input.options)) {
          if (input.options.maxBytes !== undefined) opts.maxBytes = input.options.maxBytes;
          if (input.options.maxDepth !== undefined) opts.maxDepth = input.options.maxDepth;
          if (input.options.maxRawBytes !== undefined) opts.maxRawBytes = input.options.maxRawBytes;
          if (input.options.rejectFloats !== undefined) opts.rejectFloats = input.options.rejectFloats;
        }
        const res = sdk.parseStrictJson(raw, opts);
        if (res.ok) return { id, ok: true, result: { canonical: res.value.canonical } };
        return { id, ok: false, error: { code: res.error.code, reason: res.error.reason } };
      }

      case 'base64url.encode': {
        const res = sdk.base64urlEncode(fromHex(input.bytes_hex));
        if (res.ok) return { id, ok: true, result: { text: res.value } };
        return { id, ok: false, error: { code: res.error.code } };
      }

      case 'base64url.decode': {
        const res = sdk.base64urlDecode(input.text, input.max_bytes);
        if (res.ok) return { id, ok: true, result: { bytes_hex: res.value.hex } };
        return { id, ok: false, error: { code: res.error.code } };
      }

      case 'ed25519.public_key': {
        const res = sdk.ed25519PublicKey(fromHex(input.seed_hex));
        if (res.ok) return { id, ok: true, result: { pk_hex: res.value.publicKeyHex } };
        return { id, ok: false, error: { code: res.error.code } };
      }

      case 'ed25519.sign': {
        const res = sdk.ed25519Sign(fromHex(input.seed_hex), fromHex(input.msg_hex));
        if (res.ok) return { id, ok: true, result: { sig_hex: res.value.signatureHex } };
        return { id, ok: false, error: { code: res.error.code } };
      }

      case 'ed25519.verify_strict': {
        const res = sdk.ed25519VerifyStrict(
          fromHex(input.pk_hex),
          fromHex(input.msg_hex),
          fromHex(input.sig_hex),
        );
        if (res.ok && res.value.valid) return { id, ok: true, result: {} };
        return { id, ok: false, error: { code: 'FED_SIGNATURE_INVALID' } };
      }

      case 'did.encode': {
        const res = sdk.didKeyEncode(fromHex(input.pk_hex));
        if (res.ok) return { id, ok: true, result: { did: res.value.did } };
        return { id, ok: false, error: { code: res.error.code } };
      }

      case 'did.decode': {
        const res = sdk.didKeyDecode(input.did);
        if (res.ok) return { id, ok: true, result: { pk_hex: res.value.publicKeyHex } };
        return { id, ok: false, error: { code: 'FEDERATION_DID_UNSUPPORTED' } };
      }

      case 'envelope.verify': {
        const opts = {
          nowMs: typeof input.now === 'number' ? input.now : 0,
          profile: profile === 'compat' ? 'compat' : 'portable',
          understoodExt: Array.isArray(input.understood_ext) ? input.understood_ext : [],
        };
        const res =
          typeof input.bytes_hex === 'string'
            ? sdk.verifyEnvelopeBytes(fromHex(input.bytes_hex), opts)
            : sdk.verifyEnvelopeText(input.envelope_json, opts);
        if (res.ok) {
          return {
            id,
            ok: true,
            result: {
              cid: res.value.cid,
              author: res.value.author,
              signer_key: res.value.signerKey,
            },
          };
        }
        return {
          id,
          ok: false,
          error: {
            code: res.error.code,
            fields: Array.isArray(res.error.fields) ? res.error.fields : [],
            ...(res.error.reason ? { reason: res.error.reason } : {}),
          },
        };
      }

      case 'request.content_digest': {
        const res = sdk.computeContentDigest(fromHex(input.body_hex));
        if (res.ok) return { id, ok: true, result: { header: res.value.header } };
        return { id, ok: false, error: { code: res.error.code } };
      }

      case 'request.verify_digest': {
        const res = sdk.verifyContentDigest(input.header, fromHex(input.body_hex));
        if (res.ok) return { id, ok: true, result: { valid: res.value.valid } };
        return { id, ok: false, error: { code: res.error.code } };
      }

      case 'cycles.discover': {
        const edges = (input.edges || []).map((e) => ({
          giverId: e.giverId,
          receiverId: e.receiverId,
          inventoryItemId: e.inventoryItemId,
          listingCid: e.listingCid,
          wantCid: e.wantCid,
          ...(e.receiverOfferingListingCid !== undefined
            ? { receiverOfferingListingCid: e.receiverOfferingListingCid }
            : {}),
          valueMinor: e.valueMinor,
          currency: e.currency,
          distanceBucket: e.distanceBucket,
          wantCreatedAt: e.wantCreatedAt,
        }));
        const options = {};
        if (input.options && typeof input.options === 'object' && !Array.isArray(input.options)) {
          if (input.options.localPrincipal != null) options.localPrincipal = input.options.localPrincipal;
          if (input.options.lmax != null) options.lmax = input.options.lmax;
          if (input.options.expansionBudget != null) options.expansionBudget = input.options.expansionBudget;
          if (input.options.timeBudgetMs != null) options.timeBudgetMs = input.options.timeBudgetMs;
          if (input.options.maxSuggestions != null) options.maxSuggestions = input.options.maxSuggestions;
        }
        const clock = input.clock
          ? {
              kind: input.clock.kind === 'fixed' ? 'zero' : input.clock.kind,
              ...(input.clock.step !== undefined ? { step: input.clock.step } : {}),
              ...(input.clock.values !== undefined ? { values: input.clock.values } : {}),
            }
          : undefined;
        const res = sdk.discoverCycles({
          now: input.now,
          edges,
          options,
          ...(clock ? { clock } : {}),
        });
        if (res.ok) {
          return { id, ok: true, result: res.value };
        }
        return { id, ok: false, error: { code: res.error.code, message: res.error.message } };
      }

      case 'local.match': {
        const optionsIsObj = Boolean(
          input.options && typeof input.options === 'object' && !Array.isArray(input.options),
        );
        const cancelled = Boolean(input.cancelled) || Boolean(optionsIsObj && input.options.signal === 'aborted');
        const cleanOptions = optionsIsObj ? { ...input.options } : input.options;
        if (optionsIsObj) {
          delete cleanOptions.signal;
        }
        const res = sdk.matchLocalCandidates({
          criteria: input.criteria,
          candidates: input.candidates,
          options: cleanOptions,
          cancelled,
        });
        if (res.ok) {
          return { id, ok: true, result: { value: res.value } };
        }
        return { id, ok: false, error: { code: res.error.code, message: res.error.message } };
      }

      default:
        return unsupported(id, op);
    }
  } catch (err) {
    return {
      id,
      ok: false,
      error: { code: 'ADAPTER_INTERNAL', message: err instanceof Error ? err.message : String(err) },
    };
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let req;
  try {
    req = JSON.parse(line);
  } catch (err) {
    process.stdout.write(
      JSON.stringify({ id: 0, ok: false, error: { code: 'ADAPTER_BAD_REQUEST', message: String(err) } }) + '\n',
    );
    return;
  }
  const resp = handleRequest(req);
  process.stdout.write(JSON.stringify(resp) + '\n');
});
