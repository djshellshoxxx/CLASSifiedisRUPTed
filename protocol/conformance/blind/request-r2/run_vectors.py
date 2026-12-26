"""Run the blind request-signature implementation over the federation vectors.

    python3 -B -I run_vectors.py            # summary
    python3 -B -I run_vectors.py -v         # list every failing case
    python3 -B -I run_vectors.py --raw      # compare with the recorded TS
                                            # expectation also for uri_failclosed
                                            # and type_violation cases

The vector files are DATA: the layout of rfc9421-differential.json (kinds
content_digest, verify_digest, signature_base, sign, verify; steps; keys;
preload_nonces; resolver_throws; options.expires_in_sec; body_hex;
uri_failclosed; type_violation) was learned from the file's own `source`
and `notes` members and from reading the cases, not from the specification.
"""
from __future__ import annotations

import collections
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)  # -I removes the script directory from sys.path

import reqsig  # noqa: E402

ROOT = os.path.abspath(os.path.join(HERE, "..", "..", "..", ".."))
VEC = os.path.join(ROOT, "protocol", "test-vectors", "federation")

VERBOSE = "-v" in sys.argv
RAW = "--raw" in sys.argv


def body_of(obj):
    if "body_hex" in obj:
        return bytes.fromhex(obj["body_hex"])
    return obj.get("body")


def pairs(headers):
    return [(n, v) for n, v in headers]


# ---------------------------------------------------------------- classes
def run_content_digest(c):
    got = reqsig.compute_content_digest(body_of(c))
    return got == c["expect"], got


def run_verify_digest(c):
    got = reqsig.verify_content_digest(c["header"], body_of(c))
    return got == c["expect"], got


def run_signature_base(c):
    exp = dict(c["expect"])
    failclosed = bool(c.get("uri_failclosed")) and not RAW
    if failclosed:
        exp = {"ok": False}
    got = reqsig.build_signature_base(
        c["method"], c["target_uri"], pairs(c["headers"]), c["covered"], c["params_tail"]
    )
    if got is None:
        res = {"ok": False}
    else:
        res = {"ok": True, "base": got}
    return res == exp, res


def run_sign(c):
    exp = dict(c["expect"])
    if c.get("uri_failclosed") and not RAW:
        exp = {"ok": False}
    req = {
        "method": c["request"]["method"],
        "target_uri": c["request"]["target_uri"],
        "headers": pairs(c["request"]["headers"]),
        "body": body_of(c["request"]),
    }
    try:
        out = reqsig.sign_request(
            bytes.fromhex(c["seed_hex"]), c["keyid"], c["nonce"], c["now_ms"], req, c.get("options")
        )
        res = dict(ok=True, **out)
    except reqsig.SignError:
        res = {"ok": False}
    return res == exp, res


def make_resolver(c):
    keys = {
        k: {"public_key": bytes.fromhex(v["public_key_hex"]), "kind": v["kind"]}
        for k, v in c["keys"].items()
    }
    throws = set(c["resolver_throws"])

    def resolve(keyid):
        if keyid in throws:
            raise RuntimeError("resolver failure")
        return keys.get(keyid)

    return resolve


def run_verify(c):
    store = reqsig.InMemoryNonceStore()
    for p in c["preload_nonces"]:
        store.preload(p["keyid"], p["nonce"], p["expires_at_ms"])
    resolve = make_resolver(c)
    problems = []
    flagged_divergence = False
    for i, st in enumerate(c["steps"]):
        r = st["request"]
        req = {
            "method": r["method"],
            "target_uri": r["target_uri"],
            "headers": pairs(r["headers"]),
            "body": body_of(r),
        }
        got = reqsig.verify_request(req, resolve, store, st["now_ms"], c.get("profile"))
        exp = dict(st["expect"])
        flagged = False
        if not RAW and r.get("uri_failclosed") and exp.get("ok"):
            exp = {"ok": False, "outcome": "invalid"}
            flagged = True
        if c.get("type_violation") and got.get("reason") != exp.get("reason"):
            # CRP-SIG-053 makes the reason only a SHOULD; reported, not masked.
            flagged_divergence = True
        mism = []
        if got["ok"] != exp["ok"]:
            mism.append("ok")
        if got.get("outcome") != exp.get("outcome"):
            mism.append("outcome")
        if got.get("reason") != exp.get("reason"):
            mism.append("reason")
        if exp.get("ok") and got["ok"]:
            for k in ("keyid", "kind", "tag"):
                if got.get(k) != exp.get(k):
                    mism.append(k)
        if mism:
            problems.append((i, mism, {k: got.get(k) for k in ("ok", "outcome", "reason")}, exp))
    return (not problems), (problems, flagged_divergence)


RUNNERS = {
    "content_digest": run_content_digest,
    "verify_digest": run_verify_digest,
    "signature_base": run_signature_base,
    "sign": run_sign,
    "verify": run_verify,
}


# ------------------------------------------------------------ golden file
def run_golden():
    import hashlib  # noqa: F401

    g = json.load(open(os.path.join(VEC, "rfc9421.json"), encoding="utf-8"))
    results = []

    def chk(name, cond, detail=""):
        results.append((name, bool(cond), detail))

    # RFC 9530 digests
    d = g["rfc9530ContentDigest"]
    chk("digest-empty", reqsig.compute_content_digest("") == d["emptyBodyDigest"])
    chk("digest-sample", reqsig.compute_content_digest(d["sampleJsonBody"]) == d["sampleJsonDigest"])
    chk("digest-sample-verify", reqsig.verify_content_digest(d["sampleJsonDigest"], d["sampleJsonBody"]))

    # RFC 9421 B.2.6 base derivation and signature
    b = g["appendixB26"]
    hdrs = [(k, v) for k, v in b["headers"].items()]
    label, _, params = b["signatureInput"].partition("=")
    base = reqsig.build_signature_base(b["method"], b["targetUri"], hdrs, b["coveredComponents"], params)
    chk("b26-base", base == b["signatureBase"], repr(base))
    sig = reqsig.parse_signature_header(b["signature"], label)
    pk = reqsig.cr_codec.b64url_decode(b["publicKeyBase64url"], expect_len=32)
    chk("b26-signature-header-parses", sig is not None)
    chk(
        "b26-ed25519-verifies",
        sig is not None and reqsig.cr_ed25519.verify_strict(pk, base.encode("utf-8"), sig),
    )
    chk("b26-rejected-by-profile-parser", reqsig.parse_signature_input(b["signatureInput"]) is None)

    # classrup golden device request: sign and verify
    k = g["classrupDeviceRequest"]
    req = {
        "method": k["method"],
        "target_uri": k["targetUri"],
        "headers": [],
        "body": k["body"],
    }
    out = reqsig.sign_request(bytes.fromhex(k["seedHex"]), k["keyid"], k["nonce"], k["nowMs"], req, {})
    chk("golden-sign-input", out["signature_input"] == k["signatureInput"])
    chk("golden-sign-signature", out["signature"] == k["signature"])
    chk("golden-sign-digest", out["content_digest"] == k["contentDigest"])
    pkb = reqsig.cr_ed25519.public_key_from_seed(bytes.fromhex(k["seedHex"]))
    store = reqsig.InMemoryNonceStore()
    vreq = dict(req)
    vreq["headers"] = [
        ("Signature-Input", k["signatureInput"]),
        ("Signature", k["signature"]),
        ("Content-Digest", k["contentDigest"]),
    ]
    res = reqsig.verify_request(
        vreq, lambda kid: {"public_key": pkb, "kind": "device"} if kid == k["keyid"] else None, store, k["nowMs"]
    )
    chk("golden-verify", res.get("ok") is True, repr(res))
    res2 = reqsig.verify_request(
        vreq, lambda kid: {"public_key": pkb, "kind": "device"} if kid == k["keyid"] else None, store, k["nowMs"]
    )
    chk("golden-verify-replay", res2.get("reason") == "replay", repr(res2))
    return results


def run_selfchecks():
    """Rules of CR-PROTO-0008 that no vector exercises (found by mutation: a
    different reading of each of these passes every vector).  Derived from the
    spec text only; there is no oracle for them."""
    import threading

    R = reqsig
    out = []

    def chk(name, cond, detail=""):
        out.append((name, bool(cond), detail))

    # CRP-SIG-061: key on the pair, not on a concatenation
    s = R.InMemoryNonceStore()
    a = s.check_and_insert("a", "b:c", 0, 10)
    b = s.check_and_insert("a:b", "c", 0, 10)
    chk("061-pair-not-concatenation", a is True and b is True)

    # CRP-SIG-062: unexpired iff expiry > now; expired entry replaced
    s = R.InMemoryNonceStore()
    chk("062-first-insert", s.check_and_insert("k", "n", 100, 200) is True)
    chk("062-unexpired-refused", s.check_and_insert("k", "n", 199, 300) is False)
    chk("062-expiry-equal-now-replaced", s.check_and_insert("k", "n", 200, 400) is True)

    # CRP-SIG-062: capacity exhausted, nothing expirable: fail closed, no eviction
    s = R.InMemoryNonceStore(capacity=2)
    s.check_and_insert("k", "1", 0, 1000)
    s.check_and_insert("k", "2", 0, 1000)
    try:
        s.check_and_insert("k", "3", 1, 1000)
        full = "accepted"
    except R.StoreUnavailable:
        full = "unavailable"
    chk("062-capacity-fails-closed", full == "unavailable", full)
    chk("062-no-eviction-of-unexpired", s.check_and_insert("k", "1", 1, 1000) is False
        and s.check_and_insert("k", "2", 1, 1000) is False)
    chk("062-capacity-reclaims-expired", s.check_and_insert("k", "3", 1000, 3000) is True)

    # CRP-SIG-062: atomic insert-if-absent under contention
    s = R.InMemoryNonceStore()
    wins = []

    def worker():
        wins.append(s.check_and_insert("k", "same", 0, 10**9))

    ts = [threading.Thread(target=worker) for _ in range(64)]
    [t.start() for t in ts]
    [t.join() for t in ts]
    chk("062-atomic", wins.count(True) == 1 and wins.count(False) == 63, repr(wins.count(True)))

    # CRP-SIG-060 RS12: a store that cannot answer never leads to acceptance
    class Broken:
        def check_and_insert(self, *a):
            raise RuntimeError("down")

    k = json.load(open(os.path.join(VEC, "rfc9421.json"), encoding="utf-8"))["classrupDeviceRequest"]
    pk = R.cr_ed25519.public_key_from_seed(bytes.fromhex(k["seedHex"]))
    req = {
        "method": k["method"], "target_uri": k["targetUri"], "body": k["body"],
        "headers": [("Signature-Input", k["signatureInput"]), ("Signature", k["signature"]),
                    ("Content-Digest", k["contentDigest"])],
    }
    res = R.verify_request(req, lambda kid: {"public_key": pk, "kind": "device"}, Broken(), k["nowMs"])
    chk("060-store-down-not-accepted", res["ok"] is False and res.get("code") == "DEPENDENCY_UNAVAILABLE", repr(res))

    # CRP-SIG-044/046: params are covered VERBATIM, a wider inner list verifies
    params = ('(  "@method"   "@target-uri" "content-digest" );created=1793786400;expires=1793786700;'
              'keyid="%s";nonce="w1";alg="ed25519";tag="classrup/relay-request/v1"' % k["keyid"])
    hdrs = [("Content-Digest", k["contentDigest"])]
    base = R.build_signature_base(k["method"], k["targetUri"], hdrs, ["@method", "@target-uri", "content-digest"], params)
    sig = R.cr_ed25519.sign(bytes.fromhex(k["seedHex"]), base.encode())
    req2 = dict(req)
    req2["headers"] = [("Signature-Input", "sig1=" + params),
                       ("Signature", "sig1=:" + R.cr_codec.b64std_encode(sig) + ":"),
                       ("Content-Digest", k["contentDigest"])]
    res = R.verify_request(req2, lambda kid: {"public_key": pk, "kind": "device"}, R.InMemoryNonceStore(), k["nowMs"])
    chk("046-wide-inner-list-verifies", res.get("ok") is True, repr(res))

    # CRP-SIG-043 worked example of the method mapping
    b = R.build_signature_base("straße", k["targetUri"], [], ["@method"], "()")
    chk("043-method-full-case-mapping", b == '"@method": STRASSE\n"@signature-params": ()', repr(b))

    # CRP-SIG-054/073: sign then verify across profiles, relay without lifetime has no expires
    for prof, opts, key_kind, vprof in (
        ("device", {}, "device", "device"),
        ("device", {"expires_in_sec": 7}, "device", None),
        ("relay", {}, "peer_relay", "relay"),
        ("relay", {"expires_in_sec": 60}, "peer_relay", None),
    ):
        o = dict(opts, profile=prof)
        sg = R.sign_request(bytes.fromhex(k["seedHex"]), k["keyid"], "rt-" + prof + str(opts), k["nowMs"],
                            {"method": "PUT", "target_uri": "https://relay-b.example:8443/fed/v1/inbox?x=1",
                             "headers": [("X-A", "1")], "body": "hello"}, o)
        r3 = {"method": "PUT", "target_uri": "https://relay-b.example:8443/fed/v1/inbox?x=1", "body": "hello",
              "headers": [("Signature-Input", sg["signature_input"]), ("Signature", sg["signature"]),
                          ("Content-Digest", sg["content_digest"])]}
        v = R.verify_request(r3, lambda kid, kk=key_kind: {"public_key": pk, "kind": kk}, R.InMemoryNonceStore(),
                             k["nowMs"] + 1500, vprof)
        chk("054-roundtrip-%s-%s" % (prof, json.dumps(opts)), v.get("ok") is True, repr(v))
    # destination binding (CRP-SIG-065): the same signature fails for another relay
    sg = R.sign_request(bytes.fromhex(k["seedHex"]), k["keyid"], "bind", k["nowMs"],
                        {"method": "POST", "target_uri": "https://relay-a.example/fed/v1/inbox", "headers": [], "body": "x"}, {})
    r4 = {"method": "POST", "target_uri": "https://relay-b.example/fed/v1/inbox", "body": "x",
          "headers": [("Signature-Input", sg["signature_input"]), ("Signature", sg["signature"]),
                      ("Content-Digest", sg["content_digest"])]}
    v = R.verify_request(r4, lambda kid: {"public_key": pk, "kind": "device"}, R.InMemoryNonceStore(), k["nowMs"])
    chk("065-cross-relay-fails", v.get("reason") == "bad_signature", repr(v))
    return out


def main():
    d = json.load(open(os.path.join(VEC, "rfc9421-differential.json"), encoding="utf-8"))
    stats = collections.OrderedDict()
    failures = collections.defaultdict(list)
    flagged = collections.Counter()
    for c in d["cases"]:
        k = c["kind"]
        s = stats.setdefault(k, {"total": 0, "pass": 0, "fail": 0})
        s["total"] += 1
        ok, detail = RUNNERS[k](c)
        if ok:
            s["pass"] += 1
        else:
            s["fail"] += 1
            failures[k].append((c["id"], detail))
        if k == "verify" and ok and detail[1]:
            flagged["type_violation reason differs from recorded (spec: SHOULD profile_key_mismatch)"] += 1
        if c.get("uri_failclosed"):
            flagged[
                "case-level uri_failclosed (%s)"
                % ("RAW: compared with the recorded TS expectation" if RAW else "expectation replaced by fail-closed")
            ] += 1
        for st in c.get("steps", []):
            if st["request"].get("uri_failclosed"):
                flagged["step-level uri_failclosed"] += 1
        if c.get("type_violation"):
            flagged["type_violation case"] += 1

    print("rfc9421-differential.json  cases=%d" % len(d["cases"]))
    tot = fl = 0
    for k, s in stats.items():
        print("  %-15s total=%-5d pass=%-5d fail=%d" % (k, s["total"], s["pass"], s["fail"]))
        tot += s["total"]
        fl += s["fail"]
    print("  TOTAL           total=%d pass=%d fail=%d" % (tot, tot - fl, fl))
    for what, n in flagged.items():
        print("  note: %s: %d" % (what, n))
    for k, lst in failures.items():
        print("FAILURES %s (%d)" % (k, len(lst)))
        for cid, det in (lst if VERBOSE else lst[:15]):
            print("   ", cid, json.dumps(det, ensure_ascii=False, default=str)[:600])
    g = run_golden()
    gfail = [x for x in g if not x[1]]
    print("rfc9421.json checks=%d fail=%d" % (len(g), len(gfail)))
    for name, _, det in gfail:
        print("   FAIL", name, det[:300])
    sc = run_selfchecks()
    sfail = [x for x in sc if not x[1]]
    print("self-checks (rules no vector exercises) checks=%d fail=%d" % (len(sc), len(sfail)))
    for name, _, det in sfail:
        print("   FAIL", name, det[:300])
    return 0 if (fl == 0 and not gfail and not sfail) else 1


if __name__ == "__main__":
    sys.exit(main())
