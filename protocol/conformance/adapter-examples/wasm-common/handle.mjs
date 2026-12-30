/**
 * Engine-neutral ADAPTER-PROTOCOL.md v1 request handler over the `classrupted-wasm` JS wrapper.
 * Pure JavaScript (no Node APIs) so the Node adapter and the browser page run the same code.
 */
function createHandler(sdk, adapterName) {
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
              adapter: adapterName,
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

        case 'did.decode_strict': {
          const res = sdk.didKeyDecodeStrict(input.did);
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

        case 'envelope.sign': {
          const opts = {
            profile: profile === 'compat' ? 'compat' : 'portable',
            ...(typeof input.signer_key === 'string' ? { signerKey: input.signer_key } : {}),
          };
          const rawDraft = input.draft;
          const draft =
            rawDraft && typeof rawDraft === 'object' && !Array.isArray(rawDraft)
              ? (() => {
                  const { v: _v, ...rest } = rawDraft;
                  return rest;
                })()
              : rawDraft;
          const res = sdk.signEnvelope(draft, fromHex(input.seed_hex), opts);
          if (res.ok) {
            return {
              id,
              ok: true,
              result: {
                canonical: res.value.canonical,
                cid: res.value.cid,
                sig: res.value.sig,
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

        case 'request.signature_base': {
          const res = sdk.buildSignatureBase({
            method: input.method,
            targetUri: input.target_uri,
            headers: input.headers,
            covered: input.covered,
            paramsTail: input.params_tail,
          });
          if (res.ok) return { id, ok: true, result: { base: res.value.base } };
          return {
            id,
            ok: false,
            error: {
              code: res.error.code,
              ...(res.error.outcome ? { outcome: res.error.outcome } : {}),
              ...(res.error.reason ? { reason: res.error.reason } : {}),
            },
          };
        }

        case 'request.sign': {
          const rawNow = input.now_ms;
          const nowMs =
            typeof rawNow === 'number' && Number.isFinite(rawNow) ? Math.floor(rawNow) : null;
          const optsIn =
            input.options && typeof input.options === 'object' && !Array.isArray(input.options)
              ? input.options
              : {};
          let expiresInSec;
          let invalidOption = nowMs === null;
          if ('expires_in_sec' in optsIn) {
            const rawExp = optsIn.expires_in_sec;
            if (
              typeof rawExp === 'number' &&
              Number.isFinite(rawExp) &&
              Number.isInteger(rawExp) &&
              rawExp >= 0 &&
              rawExp <= Number.MAX_SAFE_INTEGER
            ) {
              expiresInSec = rawExp;
            } else {
              invalidOption = true;
            }
          }
          if (invalidOption) {
            return {
              id,
              ok: false,
              error: { code: 'FEDERATION_REQUEST_SIGNATURE_INVALID' },
            };
          }
          const reqObj = input.request;
          const bodyBytes =
            typeof reqObj.body_hex === 'string' ? Array.from(fromHex(reqObj.body_hex)) : [];
          const res = sdk.signRequest(
            {
              method: reqObj.method,
              targetUri: reqObj.target_uri,
              headers: reqObj.headers ?? [],
              body: bodyBytes,
              keyid: input.keyid,
              nonce: input.nonce,
              nowMs,
              ...(typeof optsIn.profile === 'string' ? { profile: optsIn.profile } : {}),
              ...(expiresInSec !== undefined ? { expiresInSec } : {}),
            },
            fromHex(input.seed_hex),
          );
          if (res.ok) {
            return {
              id,
              ok: true,
              result: {
                signature_input: res.value.signatureInput,
                signature: res.value.signature,
                content_digest: res.value.contentDigest,
              },
            };
          }
          return {
            id,
            ok: false,
            error: {
              code: res.error.code,
              ...(res.error.outcome ? { outcome: res.error.outcome } : {}),
              ...(res.error.reason ? { reason: res.error.reason } : {}),
            },
          };
        }

        case 'request.verify_sequence': {
          const keys = {};
          for (const [keyid, entry] of Object.entries(input.keys ?? {})) {
            keys[keyid] = {
              publicKeyHex: entry.public_key_hex,
              kind: entry.kind,
            };
          }
          const resolverThrows = Array.isArray(input.resolver_throws) ? input.resolver_throws : [];
          const seenMap = new Map();
          for (const p of input.preload_nonces ?? []) {
            seenMap.set(`${p.keyid}\0${p.nonce}`, {
              keyid: p.keyid,
              nonce: p.nonce,
              expiresAtMs: p.expires_at_ms,
            });
          }
          const outSteps = [];
          for (const st of input.steps ?? []) {
            const reqObj = st.request;
            const bodyBytes =
              typeof reqObj.body_hex === 'string' ? Array.from(fromHex(reqObj.body_hex)) : [];
            const res = sdk.verifyRequest({
              method: reqObj.method,
              targetUri: reqObj.target_uri,
              headers: reqObj.headers ?? [],
              body: bodyBytes,
              nowMs: st.now_ms,
              ...(typeof input.request_profile === 'string'
                ? { profile: input.request_profile }
                : {}),
              keys,
              resolverThrows,
              seenNonces: Array.from(seenMap.values()),
            });
            if (res.ok) {
              if (res.value.nonce !== undefined && res.value.expiresAtMs !== undefined) {
                seenMap.set(`${res.value.keyid}\0${res.value.nonce}`, {
                  keyid: res.value.keyid,
                  nonce: res.value.nonce,
                  expiresAtMs: res.value.expiresAtMs,
                });
              }
              const stepRes = {
                ok: true,
                keyid: res.value.keyid,
                kind: res.value.kind,
              };
              if (res.value.tag !== undefined) stepRes.tag = res.value.tag;
              outSteps.push(stepRes);
            } else {
              const stepRes = {
                ok: false,
                code: res.error.code,
                outcome: res.error.outcome ?? 'invalid',
              };
              if (res.error.reason != null) stepRes.reason = res.error.reason;
              outSteps.push(stepRes);
            }
          }
          return { id, ok: true, result: { steps: outSteps } };
        }

        case 'chain.decide': {
          const { envelope, ...rest } = input;
          const res = sdk.chainDecide(envelope, rest, {
            profile: 'portable',
            nowMs: typeof input.nowMs === 'number' ? input.nowMs : 0,
          });
          if (res.ok) return { id, ok: true, result: res.value };
          const err = { code: res.error.code };
          if (res.error.reason != null) err.reason = res.error.reason;
          if (res.error.cap !== undefined) err.cap = res.error.cap;
          if (Array.isArray(res.error.fields)) err.fields = res.error.fields;
          return { id, ok: false, error: err };
        }

        case 'chain.drain': {
          const res = sdk.chainDrain(input);
          if (res.ok) return { id, ok: true, result: res.value };
          return { id, ok: false, error: { code: res.error.code } };
        }

        case 'chain.expired': {
          const res = sdk.chainExpired(input);
          if (res.ok) return { id, ok: true, result: res.value };
          return { id, ok: false, error: { code: res.error.code } };
        }

        case 'chain.verify_chain': {
          const res = sdk.chainVerify(input);
          if (res.ok) return { id, ok: true, result: res.value };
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

        case 'cycles.canonical_ring': {
          const res = sdk.canonicalRing({ legs: input.legs });
          if (res.ok) return { id, ok: true, result: { ring: res.value.ring } };
          return { id, ok: false, error: { code: res.error.code, message: res.error.message } };
        }

        case 'cycles.cycle_key': {
          const res = sdk.cycleKey({ legs: input.legs });
          if (res.ok) return { id, ok: true, result: { key: res.value.key } };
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

  return handleRequest;
}

/** One JSON-Lines request in, one JSON-Lines response (without the newline) out. */
export function createLineHandler(sdk, adapterName) {
  const handleRequest = createHandler(sdk, adapterName);
  return (line) => {
    let req;
    try {
      req = JSON.parse(line);
    } catch (err) {
      return JSON.stringify({ id: 0, ok: false, error: { code: 'ADAPTER_BAD_REQUEST', message: String(err) } });
    }
    return JSON.stringify(handleRequest(req));
  };
}
