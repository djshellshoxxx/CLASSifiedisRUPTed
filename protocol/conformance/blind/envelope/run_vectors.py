#!/usr/bin/env python3
"""Run the blind Python implementation against the repository vectors.

  python3 -I run_vectors.py [--vectors DIR] [--only SUITE[,SUITE]] [-v] [--max-fail N] [--json OUT]

Prints per-suite pass/fail by profile (portable, compat, or `both` for suites
without a profile notion).  The expectation fields are only read here; the
library modules never see them.  Nothing in the library is keyed on vector ids.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import struct
import sys
import time
from collections import Counter, defaultdict

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import cr_codec as C  # noqa: E402
import cr_did as DID  # noqa: E402
import cr_ed25519 as ED  # noqa: E402
import cr_envelope as E  # noqa: E402
import cr_jsdate as JD  # noqa: E402
import cr_reqsig as R  # noqa: E402

DEFAULT_VECTORS = os.path.normpath(os.path.join(HERE, "..", "..", "..", "test-vectors"))


class Tally:
    def __init__(self):
        self.res = defaultdict(lambda: Counter())  # (suite, profile) -> Counter
        self.fails = defaultdict(list)  # (suite, profile) -> [(id, msg)]
        self.notes = defaultdict(list)  # (suite, profile, kind) -> [(id, msg)]

    def ok(self, suite, profile):
        self.res[(suite, profile)]["pass"] += 1

    def fail(self, suite, profile, cid, msg):
        self.res[(suite, profile)]["fail"] += 1
        self.fails[(suite, profile)].append((cid, msg))

    def check(self, suite, profile, cid, cond, msg=""):
        if cond:
            self.ok(suite, profile)
        else:
            self.fail(suite, profile, cid, msg)
        return cond

    def info(self, suite, profile, kind, cid, msg=""):
        self.res[(suite, profile)][kind] += 1
        self.notes[(suite, profile, kind)].append((cid, msg))


def load(vdir, rel):
    with open(os.path.join(vdir, rel), encoding="utf-8") as f:
        return json.load(f)


def hx(s: str) -> bytes:
    return bytes.fromhex(s)


# ----------------------------------------------------------------------------
# crypto / codec suites (profile-less)
# ----------------------------------------------------------------------------


def suite_codec(t: Tally, vdir):
    d = load(vdir, "crypto/codec-differential.json")
    S = "codec/strict_json"
    for c in d["strict_json"]:
        o = c.get("options") or {}
        kw = {}
        if "maxBytes" in o:
            kw["max_bytes"] = o["maxBytes"]
        if "maxDepth" in o:
            kw["max_depth"] = o["maxDepth"]
        if "maxRawBytes" in o:
            kw["max_raw_bytes"] = o["maxRawBytes"]
        if "rejectFloats" in o:
            kw["reject_floats"] = o["rejectFloats"]
        if "max_bytes" in kw and "max_raw_bytes" not in kw:
            # informative TS default of CR-PROTO-0002 section 1 (SPEC-GAPS A25)
            kw["max_raw_bytes"] = max(2 * kw["max_bytes"], kw["max_bytes"] + 4096)
        try:
            v = C.parse_strict(hx(c["input_hex"]), **kw)
            got = ("accept", C.jcs(v, max_depth=kw.get("max_depth", C.ENV_MAX_DEPTH)).decode("utf-8"))
        except C.CodecError as e:
            got = ("reject", e.reason)
        if c["expect"] == "accept":
            okc = got[0] == "accept" and got[1] == c.get("canonical")
        else:
            okc = got[0] == "reject"
        if not okc and c["expect"] == "accept" and got == ("reject", "raw_too_large") and "maxRawBytes" in o:
            # KD-04: TS counts UTF-16 units of the *string* input; the spec counts bytes (CRP-SER-003)
            raw = hx(c["input_hex"])
            units = len(raw.decode("utf-8").encode("utf-16-le")) // 2
            if units <= o["maxRawBytes"] < len(raw):
                t.info(S, "both", "KNOWN_DIVERGENCE_KD04_raw_limit_unit", c["id"], "bytes=%d utf16=%d limit=%d" % (len(raw), units, o["maxRawBytes"]))
                continue
        t.check(S, "both", c["id"], okc, "expect=%s got=%s canon=%r" % (c["expect"], got, c.get("canonical")))
    S = "codec/jcs_numbers"
    for i, c in enumerate(d["jcs_numbers"]):
        x = struct.unpack(">d", hx(c["bits_hex"]))[0]
        try:
            got = C.jcs_number(x)
        except C.CodecError as e:
            got = "ERR:" + e.reason
        t.check(S, "both", "%d:%s" % (i, c["bits_hex"]), got == c["expect"], "got %r expect %r" % (got, c["expect"]))
    S = "codec/base64url"
    for c in d["base64url"]["encode"]:
        t.check(S + "/encode", "both", c["bytes_hex"], C.b64url_encode(hx(c["bytes_hex"])) == c["expect"])
    for c in d["base64url"]["decode"]:
        try:
            got = ("accept", C.b64url_decode(c["input"], max_bytes=c.get("max_bytes")).hex())
        except C.CodecError:
            got = ("reject", None)
        okc = got[0] == c["expect"] and (c["expect"] == "reject" or got[1] == c["bytes_hex"])
        t.check(S + "/decode", "both", c["input"], okc, "expect=%s got=%s" % (c["expect"], got))
    S = "codec/base64_std"
    for c in d["base64_std"]["encode"]:
        t.check(S + "/encode", "both", c["bytes_hex"], C.b64std_encode(hx(c["bytes_hex"])) == c["expect"])
    for c in d["base64_std"]["decode"]:
        try:
            got = ("accept", C.b64std_decode(c["input"], max_bytes=c.get("max_bytes")).hex())
        except C.CodecError:
            got = ("reject", None)
        okc = got[0] == c["expect"] and (c["expect"] == "reject" or got[1] == c["bytes_hex"])
        t.check(S + "/decode", "both", c["input"], okc, "expect=%s got=%s" % (c["expect"], got))


def suite_didkey(t: Tally, vdir):
    d = load(vdir, "crypto/did-key.json")
    S = "did-key"
    for c in d["encode"]:
        t.check(S + "/encode", "both", c["pk_hex"], DID.did_encode(hx(c["pk_hex"])) == c["did"])
    for c in d["encode_wrong_length"]:
        try:
            DID.did_encode(bytes(c["len"]))
            got = "accept"
        except DID.DidError:
            got = "reject"
        t.check(S + "/encode_wrong_length", "both", str(c["len"]), got == c["expect"])
    for i, c in enumerate(d["decode"]):
        try:
            got = ("accept", DID.did_decode(c["did"]).hex())
        except DID.DidError:
            got = ("reject", None)
        okc = got[0] == c["expect"] and (c["expect"] == "reject" or got[1] == c["pk_hex"])
        t.check(S + "/decode", "both", "%d:%s" % (i, c["did"][:40]), okc, "expect=%s got=%s" % (c["expect"], got))


def suite_ed25519(t: Tally, vdir):
    d = load(vdir, "crypto/ed25519-strict.json")
    S = "ed25519-strict"
    for c in d["cases"]:
        got = ED.verify_strict(hx(c["pk_hex"]), hx(c["msg_hex"]), hx(c["sig_hex"]))
        t.check(S, "both", c["id"], got == (c["expect"] == "accept"), "expect=%s got=%s" % (c["expect"], got))
    d = load(vdir, "federation/rfc8032.json")
    S = "rfc8032"
    for v in d["vectors"]:
        sk, pk, msg, sig = hx(v["secretKey"]), hx(v["publicKey"]), hx(v["messageHex"]), hx(v["signature"])
        t.check(S + "/pubkey", "both", v["name"], ED.public_key_from_seed(sk) == pk)
        t.check(S + "/sign", "both", v["name"], ED.sign(sk, msg) == sig)
        t.check(S + "/verify", "both", v["name"], ED.verify_strict(pk, msg, sig))
    for v in d["malleableVectors"]:
        t.check(S + "/malleable-reject", "both", v["name"], not ED.verify_strict(hx(v["publicKey"]), hx(v["messageHex"]), hx(v["signature"])))
    sig0 = bytes(64)
    for h in d["smallOrderPublicKeys"]:
        t.check(S + "/smallorder-A", "both", h, not ED.verify_strict(hx(h), b"", sig0))
        t.check(S + "/smallorder-R", "both", h, not ED.verify_strict(hx(d["vectors"][0]["publicKey"]), b"", hx(h) + bytes(32)))
    t.check(S + "/spec-list-equal", "both", "CRP-SIG-005", sorted(ED.SMALL_ORDER_HEX) == sorted(d["smallOrderPublicKeys"]))


def suite_rfc8785(t: Tally, vdir):
    d = load(vdir, "federation/rfc8785.json")
    S = "rfc8785"
    for v in d["vectors"]:
        try:
            out = C.jcs(C.parse_strict(v["inputJson"].encode("utf-8")))
            okc = out.decode("utf-8") == v["expectedCanonical"]
            if "expectedHex" in v:
                okc = okc and out.hex() == v["expectedHex"]
        except C.CodecError as e:
            okc = False
        t.check(S + "/structures", "both", v["name"], okc)
    for s in d["numberSamples"]:
        x = struct.unpack(">d", hx(s["ieee754Hex"]))[0]
        try:
            got = C.jcs_number(x)
        except C.CodecError as e:
            got = "ERR"
        t.check(S + "/numbers", "both", s["ieee754Hex"], got == s["expected"], "got %r want %r" % (got, s["expected"]))


def suite_constants(t: Tally, vdir):
    d = load(vdir, "crypto/ts-constants.json")
    L = d["limits"]
    S = "ts-constants"
    t.check(S, "both", "MAX_PROTOCOL_ENVELOPE_BYTES", L["MAX_PROTOCOL_ENVELOPE_BYTES"] == C.ENV_MAX_BYTES)
    t.check(S, "both", "MAX_PROTOCOL_ENVELOPE_DEPTH", L["MAX_PROTOCOL_ENVELOPE_DEPTH"] == C.ENV_MAX_DEPTH)
    t.check(S, "both", "MAX_EXT_BYTES", L["MAX_EXT_BYTES"] == E.MAX_EXT_BYTES)
    t.check(S, "both", "MAX_CRIT_ITEMS", L["MAX_CRIT_ITEMS"] == E.MAX_CRIT)
    t.check(S, "both", "REQUEST_WINDOW_SEC", L["REQUEST_WINDOW_SEC"] == R.REQUEST_WINDOW_SEC)
    t.check(S, "both", "NONCE_TTL_SEC", L["NONCE_TTL_SEC"] == R.NONCE_TTL_SEC)
    t.check(S, "both", "RELAY_REQUEST_TAG", d["strings"]["RELAY_REQUEST_TAG"] == R.RELAY_REQUEST_TAG)


# ----------------------------------------------------------------------------
# envelope suites
# ----------------------------------------------------------------------------


def _case_bytes(c) -> bytes:
    if "bytes_hex" in c:
        return hx(c["bytes_hex"])
    if "envelope_parts" in c:
        out = b""
        for p in c["envelope_parts"]:
            if "text" in p:
                out += p["text"].encode("utf-8")
            else:
                out += (p["repeat"] * p["times"]).encode("utf-8")
        return out
    return c["envelope_json"].encode("utf-8")


def _env_result_matches(exp: dict, res, err) -> tuple[bool, str]:
    if exp.get("ok"):
        if err is not None:
            return False, "want ok got %s" % err
        want = (exp.get("cid"), exp.get("author"), exp.get("signer_key"))
        got = (res["cid"], res["author"], res["signerKey"])
        return want == got, "ok-mismatch want=%s got=%s" % (want, got)
    if err is None:
        return False, "want %s got ok" % exp.get("error_code")
    if err.code != exp.get("error_code"):
        return False, "want %s got %s (%s)" % (exp.get("error_code"), err.code, err.reason)
    if exp.get("error_code") == "VALIDATION_FAILED":
        wf = sorted((f["path"], f["code"]) for f in exp.get("fields", []))
        gf = sorted((f["path"], f["code"]) for f in (err.fields or []))
        if wf != gf:
            return False, "fields want=%s got=%s" % (wf, gf)
    return True, ""


def suite_envelope_differential(t: Tally, vdir):
    d = load(vdir, "federation/envelope-differential.json")
    S = "envelope-differential"
    nr_ids = {c["id"] for c in d["non_reproducible"]}
    for bucket, cases in (("cases", d["cases"]), ("non_reproducible", d["non_reproducible"])):
        for c in cases:
            data = _case_bytes(c)
            understood = c.get("options", {}).get("understood_ext", [])
            for profile in ("portable", "compat"):
                try:
                    res, err = E.verify_envelope(data, understood, profile), None
                except E.EnvError as e:
                    res, err = None, e
                if bucket == "non_reproducible":
                    exp = c["rust"]
                    exp_reason = None
                elif profile == "portable":
                    exp = c.get("portable", c["expect"])
                    exp_reason = c.get("proposed_reason_portable", c.get("proposed_reason"))
                else:
                    exp = c["expect"]
                    exp_reason = c.get("proposed_reason")
                okc, msg = _env_result_matches(exp, res, err)
                sname = S if bucket == "cases" else S + "/non_reproducible"
                t.check(sname, profile, c["id"], okc, msg)
                if okc and exp_reason is not None and err is not None:
                    t.info(sname, profile, "reason_match" if err.reason == exp_reason else "reason_diff", c["id"], "want %s got %s" % (exp_reason, err.reason))


def suite_envelope_golden(t: Tally, vdir):
    d = load(vdir, "federation/envelope-golden.json")
    S = "envelope-golden"
    keys = d["keys"]
    for name, env in d["federationEnvelopes"].items():
        raw = json.dumps(env, ensure_ascii=False).encode("utf-8")
        for profile in ("portable", "compat"):
            try:
                r = E.verify_envelope(raw, (), profile)
                okc = r["cid"] == env["cid"] and r["author"] == env["author"]
            except E.EnvError as e:
                okc = False
            t.check(S + "/verify", profile, name, okc)
        # re-sign with the matching seed (device/relay envelopes)
        signer = (env.get("ext") or {}).get("signerKey")
        seedhex = None
        for k in keys.values():
            if k["did"] == (signer or env["author"]):
                seedhex = k["seedHex"]
        draft = {k: v for k, v in env.items() if k not in ("v", "cid", "sig")}
        if signer:
            draft["ext"] = {k: v for k, v in env["ext"].items() if k != "signerKey"}
        try:
            r = E.sign_envelope(hx(seedhex), draft, signer_key=signer, profile="portable")
            okc = r["cid"] == env["cid"] and r["sig"] == env["sig"]
        except E.EnvError as e:
            okc = False
        t.check(S + "/resign", "both", name, okc)


def suite_envelope_sign(t: Tally, vdir):
    d = load(vdir, "federation/envelope-sign-differential.json")
    S = "envelope-sign-differential"
    for bucket, cases in (("cases", d["cases"]), ("non_reproducible", d["non_reproducible"])):
        for c in cases:
            draft = dict(c["draft"])
            if "payload_repeat" in draft:
                pr = draft.pop("payload_repeat")
                draft["payload"] = pr["text"] * pr["times"]
            for profile in ("portable", "compat"):
                try:
                    r, err = E.sign_envelope(hx(c["seed_hex"]), draft, c.get("signer_key"), profile), None
                except E.EnvError as e:
                    r, err = None, e
                if bucket == "non_reproducible":
                    exp = c["rust"] if profile == "compat" else c.get("portable", c["rust"])
                elif profile == "portable":
                    exp = c.get("portable", c["expect"])
                else:
                    exp = c["expect"]
                if exp.get("ok"):
                    if err is not None:
                        okc, msg = False, "want ok got %s (%s)" % (err.code, err.reason)
                    else:
                        if "canonical" in exp:
                            same = r["bytes"].decode("utf-8") == exp["canonical"]
                        else:
                            same = (
                                len(r["bytes"]) == exp["canonical_len"]
                                and hashlib.sha256(r["bytes"]).hexdigest() == exp["canonical_sha256"]
                            )
                        okc = same and r["cid"] == exp["cid"] and r["sig"] == exp["sig"]
                        msg = "bytes/cid/sig differ"
                else:
                    if err is None:
                        okc, msg = False, "want %s got ok" % exp.get("error_code")
                    else:
                        okc = err.code == exp["error_code"]
                        if okc and exp["error_code"] == "VALIDATION_FAILED":
                            okc = sorted((f["path"], f["code"]) for f in exp.get("fields", [])) == sorted(
                                (f["path"], f["code"]) for f in (err.fields or [])
                            )
                        msg = "want %s got %s (%s)" % (exp["error_code"], err.code, err.reason)
                t.check(S if bucket == "cases" else S + "/non_reproducible", profile, c["id"], okc, msg)


def suite_created_at(t: Tally, vdir):
    d = load(vdir, "federation/created-at-differential.json")
    S = "created-at-differential"
    for c in d["cases"]:
        s = c["created_at"]
        t.check(S, "portable", c["id"], E.created_at_valid(s, "portable") == c["portable"], "want %s %r" % (c["portable"], s))
        got_c = E.created_at_valid(s, "compat")
        if c["compat"] == c["v8_finite"]:
            t.check(S, "compat", c["id"], got_c == c["compat"], "want %s got %s %r" % (c["compat"], got_c, s))
        else:
            # legacy-only: real V8 accepts via its legacy parser, the ES5-ISO compat model rejects.
            # We implement the model; the V8 legacy parser is engine-defined (KD-07, SPEC-GAPS A03).
            t.check(S + "/legacy_only", "compat", c["id"], got_c == c["compat"], "model=%s got=%s %r" % (c["compat"], got_c, s))
            if got_c != c["v8_finite"]:
                t.info(S + "/legacy_only", "compat", "KNOWN_DIVERGENCE_v8_legacy_not_emulated", c["id"], repr(s))


# ----------------------------------------------------------------------------
# request-signature suites
# ----------------------------------------------------------------------------


def _req_of(r: dict) -> dict:
    body = hx(r["body_hex"]) if "body_hex" in r else r.get("body")
    return {"method": r["method"], "target_uri": r["target_uri"], "headers": r["headers"], "body": body}


def suite_rfc9421(t: Tally, vdir):
    d = load(vdir, "federation/rfc9421.json")
    S = "rfc9421-fixture"
    a = d["appendixB26"]
    pk = None
    from cr_codec import b64url_decode, b64std_decode

    sk = b64url_decode(a["secretKeyBase64url"])
    pk = b64url_decode(a["publicKeyBase64url"])
    t.check(S + "/b26-pubkey", "both", "pk", ED.public_key_from_seed(sk) == pk)
    params = a["signatureInput"].split("=", 1)[1]
    try:
        base = R.build_signature_base(a["method"], a["targetUri"], a["headers"], a["coveredComponents"], params)
        t.check(S + "/b26-base", "both", "base", base.decode() == a["signatureBase"], base.decode())
        sig = b64std_decode(a["signature"].split("=", 1)[1].strip(":"), 64)
        t.check(S + "/b26-verify", "both", "sig", ED.verify_strict(pk, base, sig))
    except Exception as e:  # noqa: BLE001
        t.fail(S + "/b26-base", "both", "base", repr(e))
    g = d["rfc9530ContentDigest"]
    t.check(S + "/digest-empty", "both", "empty", R.content_digest("") == g["emptyBodyDigest"])
    t.check(S + "/digest-json", "both", "json", R.content_digest(g["sampleJsonBody"]) == g["sampleJsonDigest"])
    k = d["classrupDeviceRequest"]
    req = {"method": k["method"], "target_uri": k["targetUri"], "headers": [], "body": k["body"]}
    out = R.sign_request(hx(k["seedHex"]), k["keyid"], k["nonce"], k["nowMs"], req, "device")
    t.check(S + "/device-sign-input", "both", "si", out["signature_input"] == k["signatureInput"])
    t.check(S + "/device-sign-sig", "both", "sig", out["signature"] == k["signature"])
    t.check(S + "/device-sign-cd", "both", "cd", out["content_digest"] == k["contentDigest"])


def _resolver(keys, throws):
    table = {kid: (hx(v["public_key_hex"]), v["kind"]) for kid, v in keys.items()}

    def resolve(keyid):
        if keyid in throws:
            raise RuntimeError("resolver throws")
        return table.get(keyid)

    return resolve


def suite_rfc9421_differential(t: Tally, vdir):
    d = load(vdir, "federation/rfc9421-differential.json")
    S = "rfc9421-differential"
    for c in d["cases"]:
        kind = c["kind"]
        cid = c["id"]
        if kind == "content_digest":
            body = hx(c["body_hex"]) if "body_hex" in c else c["body"]
            t.check(S + "/content_digest", "both", cid, R.content_digest(body) == c["expect"])
        elif kind == "verify_digest":
            body = hx(c["body_hex"]) if "body_hex" in c else c["body"]
            got = R.content_digest_matches(c["header"], body)
            t.check(S + "/verify_digest", "both", cid, got == c["expect"], "want %s got %s hdr=%r" % (c["expect"], got, c["header"]))
        elif kind == "signature_base":
            try:
                b = R.build_signature_base(c["method"], c["target_uri"], c["headers"], c["covered"], c["params_tail"])
                got = {"ok": True, "base": b.decode("utf-8")}
            except (KeyError, ValueError):
                got = {"ok": False}
            exp = c["expect"]
            if c.get("uri_failclosed"):
                # KD-14: TS result recorded, portable verifiers fail closed
                if got == exp:
                    t.info(S + "/signature_base", "both", "uri_failclosed_matches_ts", cid)
                    t.ok(S + "/signature_base", "both")
                elif got == {"ok": False}:
                    t.info(S + "/signature_base", "both", "uri_failclosed_failclosed", cid)
                    t.ok(S + "/signature_base", "both")
                else:
                    t.fail(S + "/signature_base", "both", cid, "uri_failclosed: want %s or fail-closed, got %s" % (exp, got))
            else:
                t.check(S + "/signature_base", "both", cid, got == exp, "want %s got %s" % (exp, got))
        elif kind == "sign":
            o = c.get("options") or {}
            prof = o.get("profile", "device")
            ttl = o.get("expires_in_sec")
            created = c["now_ms"] // 1000 if isinstance(c["now_ms"], int) else None
            try:
                expires = None
                if "expires_in_sec" in o:
                    if not (isinstance(ttl, int) and not isinstance(ttl, bool)):
                        raise R.ReqError("expires_bound")
                    expires = created + ttl
                out = R.sign_request(hx(c["seed_hex"]), c["keyid"], c["nonce"], c["now_ms"], _req_of(c["request"]), prof, expires)
                got = {"ok": True, "signature_input": out["signature_input"], "signature": out["signature"], "content_digest": out["content_digest"]}
            except (R.ReqError, ValueError, KeyError):
                got = {"ok": False}
            exp = c["expect"]
            if c.get("uri_failclosed") and got == {"ok": False} and exp.get("ok"):
                t.info(S + "/sign", "both", "uri_failclosed_failclosed", cid)
                t.ok(S + "/sign", "both")
            else:
                t.check(S + "/sign", "both", cid, got == exp, "want %s got %s" % (json.dumps(exp)[:300], json.dumps(got)[:300]))
        elif kind == "verify":
            store = R.NonceStore()
            for p in c["preload_nonces"]:
                store.entries[(p["keyid"], p["nonce"])] = p["expires_at_ms"]
            resolve = _resolver(c["keys"], set(c["resolver_throws"]))
            for i, step in enumerate(c["steps"]):
                try:
                    res = R.verify_request(_req_of(step["request"]), resolve, store, step["now_ms"], c.get("profile"))
                    got = {"ok": True, "outcome": "ok", "keyid": res["keyid"], "kind": res["kind"]}
                    if "tag" in step["expect"]:
                        got["tag"] = R.RELAY_REQUEST_TAG
                except R.ReqError as e:
                    got = {"ok": False, "outcome": e.outcome}
                    if e.reason:
                        got["reason"] = e.reason
                exp = step["expect"]
                okc = got == exp
                label = "%s#%d" % (cid, i)
                if "type_violation" in c:
                    t.info(S + "/verify", "both", "type_violation_" + ("match" if okc else "diff"), label, "want %s got %s" % (exp, got))
                    continue
                if (not okc) and step["request"].get("uri_failclosed") and got.get("ok") is False:
                    t.info(S + "/verify", "both", "uri_failclosed_failclosed", label)
                    t.ok(S + "/verify", "both")
                    continue
                t.check(S + "/verify", "both", label, okc, "want %s got %s" % (exp, got))


def suite_xcheck(t: Tally, vdir):
    """Sanity only: every signature our STRICT verifier accepts must also pass the stock
    `cryptography` Ed25519 verify primitive (the only third-party crypto allowed here)."""
    try:
        from cryptography.exceptions import InvalidSignature
        from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
    except Exception:  # noqa: BLE001
        t.info("xcheck-cryptography", "both", "skipped_no_cryptography", "-")
        return
    d = load(vdir, "crypto/ed25519-strict.json")
    for c in d["cases"]:
        pk, msg, sig = hx(c["pk_hex"]), hx(c["msg_hex"]), hx(c["sig_hex"])
        if not ED.verify_strict(pk, msg, sig):
            continue
        try:
            Ed25519PublicKey.from_public_bytes(pk).verify(sig, msg)
            okc = True
        except (InvalidSignature, ValueError):
            okc = False
        t.check("xcheck-cryptography", "both", c["id"], okc, "strict-accepted but stock verify rejects")


SUITES = {
    "codec": suite_codec,
    "did-key": suite_didkey,
    "ed25519": suite_ed25519,
    "rfc8785": suite_rfc8785,
    "constants": suite_constants,
    "envelope-golden": suite_envelope_golden,
    "envelope-differential": suite_envelope_differential,
    "envelope-sign": suite_envelope_sign,
    "created-at": suite_created_at,
    "rfc9421": suite_rfc9421,
    "rfc9421-differential": suite_rfc9421_differential,
    "xcheck": suite_xcheck,
}


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--vectors", default=DEFAULT_VECTORS)
    ap.add_argument("--only", default="")
    ap.add_argument("-v", "--verbose", action="store_true")
    ap.add_argument("--max-fail", type=int, default=8)
    ap.add_argument("--json", default="")
    args = ap.parse_args(argv)
    names = [s for s in args.only.split(",") if s] or list(SUITES)
    t = Tally()
    for n in names:
        t0 = time.time()
        SUITES[n](t, args.vectors)
        print("# %s done in %.1fs" % (n, time.time() - t0), file=sys.stderr)
    tot_pass = tot_fail = 0
    print("%-48s %-9s %7s %7s %7s" % ("suite", "profile", "total", "pass", "fail"))
    for key in sorted(t.res):
        c = t.res[key]
        p, f = c["pass"], c["fail"]
        tot_pass += p
        tot_fail += f
        extra = {k: v for k, v in c.items() if k not in ("pass", "fail")}
        print("%-48s %-9s %7d %7d %7d  %s" % (key[0], key[1], p + f, p, f, json.dumps(extra) if extra else ""))
    print("TOTAL pass=%d fail=%d" % (tot_pass, tot_fail))
    for key in sorted(t.fails):
        fl = t.fails[key]
        print("\nFAILURES %s [%s]: %d" % (key[0], key[1], len(fl)))
        for cid, msg in fl[: (len(fl) if args.verbose else args.max_fail)]:
            print("  - %s: %s" % (cid, msg[:400]))
    if args.json:
        with open(args.json, "w", encoding="utf-8") as f:
            json.dump(
                {
                    "results": {"%s|%s" % k: dict(v) for k, v in t.res.items()},
                    "failures": {"%s|%s" % k: v for k, v in t.fails.items()},
                    "notes": {"%s|%s|%s" % k: v[:50] for k, v in t.notes.items()},
                },
                f,
                indent=1,
            )
    return 0 if tot_fail == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
