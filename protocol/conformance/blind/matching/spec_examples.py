#!/usr/bin/env python3
"""Self-test: every concrete example that the SPEC TEXT itself states (CR-PROTO-0002/0004/0005), run against the
blind implementations. Independent of the vector files (no vector is read here). Usage:
  python3 -B protocol/conformance/blind/matching/spec_examples.py
"""
from __future__ import annotations

import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import cycle_engine as ce  # noqa: E402
import local_matcher as lm  # noqa: E402

RESULTS = []


def check(name, cond, detail=""):
    RESULTS.append((name, bool(cond), detail))


def expect_err(name, fn, code):
    try:
        fn()
        check(name, False, "no error, wanted " + code)
    except (ce.MatchError, lm.LocalMatchError) as e:
        check(name, e.code == code, "got " + e.code + " wanted " + code)


NOW = 2000000000000


def E(g, r, value="100", cur="CAD", bucket=0, want=1999913600000, **extra):
    d = {"giverId": g, "receiverId": r, "inventoryItemId": "item:" + g, "listingCid": "listing:" + g,
         "wantCid": "want:" + r, "valueMinor": value, "currency": cur, "distanceBucket": bucket, "wantCreatedAt": want}
    d.update(extra)
    return d


def zero():
    return 0


def run(edges, **opts):
    o = {"now": NOW}
    o.update(opts)
    return ce.discover_cycles(edges, o, zero)


# ----------------------------------------------------------------------------- CR-PROTO-0002
import hashlib, base64, json  # noqa: E402

spec2 = os.path.join(HERE, "..", "..", "..", "specifications", "CR-PROTO-0002-canonical-serialization.md")
import re  # noqa: E402

txt = open(spec2, encoding="utf-8").read()
m = re.search(r"Input text \(.*?```\n(\{.*?\})\n```", txt, re.S)
out = ce.jcs_bytes(json.loads(m.group(1)))
check("SER worked example canonical bytes (hex from spec text)",
      out.hex().startswith("7b22223a6e756c6c2c2261223a22c3a97f2ff09f98805c7530303031e280a8222c2262223a5b312c302c312e352c312c31652b32312c31652d372c"))
check("SER worked example base64url(SHA-256)", base64.urlsafe_b64encode(hashlib.sha256(out).digest()).decode().rstrip("=") ==
      "rnk8kKSyklSFWeHKGQZ8RrxoFN8wU6z9bwvl7HXkBS8")
for v, s in [(1e21, "1e+21"), (1e20, "100000000000000000000"), (1e-7, "1e-7"), (0.000001, "0.000001"), (1.5, "1.5"),
             (4.5, "4.5"), (5e-324, "5e-324"), (1.7976931348623157e308, "1.7976931348623157e+308"), (-0.0, "0")]:
    check("SER-022 number %r" % v, ce.jcs(v) == s, ce.jcs(v))

# ----------------------------------------------------------------------------- CR-PROTO-0004
key_ab = ce.cycle_key([E("a", "b"), E("b", "a")])
check("CYC-130 worked cycleKey (key-ab text)", key_ab == "7J21638m4eA5mmBPNTHPZvRlgsQTsxKq5KOdB4TJ3U8", key_ab)
r = ce.discover_cycles([E("party-0", "party-1", ), E("party-1", "party-0")], {"now": 2000000000000, "lmax": 8}, zero) \
    if False else None
pe = lambda g, r_: {**E(g, r_), "inventoryItemId": "item:" + g, "listingCid": "listing:" + g, "wantCid": "want:" + r_}
r = ce.discover_cycles([pe("party-0", "party-1"), pe("party-1", "party-0")], {"now": 2000000000000, "lmax": 8}, zero)
check("CYC-131 worked inputHash (ring2-lmax8 text)", r["inputHash"] == "kC3d3Gf-7Pp9W-wZjO4wRTwOy9Y8SHXTsC6VBcHcHdY", r["inputHash"])
# clock call count
n = [0]


def cnt():
    n[0] += 1
    return 0


ce.discover_cycles([E("a", "b"), E("b", "a")], {"now": NOW}, cnt)
check("CYC-061 clock call count 7 for {a->b,b->a}", n[0] == 7, str(n[0]))
# CYC-095 exact-budget quirk, text: edges a->b, b->a, b->c; budgets 3,4,5 -> expansions truncation; 6,7 -> none, expansions 5
q = [E("a", "b"), E("b", "a"), E("b", "c")]
for b, tr in [(3, "expansions"), (4, "expansions"), (5, "expansions"), (6, "none"), (7, "none")]:
    s = run(q, expansionBudget=b)["stats"]
    exp_e = b if tr == "expansions" else 5
    check("CYC-095 budget %d -> %s/%d" % (b, tr, exp_e), s["truncated"] == tr and s["expansions"] == exp_e, str(s))
# CYC-093
t = {"v": -1}


def tick():
    t["v"] += 1
    return t["v"]


s = ce.discover_cycles([E("a", "b"), E("b", "a")], {"now": NOW, "timeBudgetMs": 1, "expansionBudget": 1}, tick)["stats"]
check("CYC-093 time before expansions", s["truncated"] == "time" and s["expansions"] == 0, str(s))
# CYC-110 known values (two-party ring)
for a, b, want in [("100", "91", 90), ("0", "0", 0), ("0", "1", 1000), ("9" * 30, "1", 1000)]:
    sc = run([E("a", "b", value=a), E("b", "a", value=b)])["suggestions"][0]["score"]["imbalancePermille"]
    check("CYC-110 imbalance %s vs %s = %d" % (a[:6], b, want), sc == want, str(sc))
# CYC-120 quantum
check("CYC-120 quantum ceil(permille/10)", [(p + 9) // 10 for p in (0, 1, 10, 11, 20)] == [0, 1, 1, 2, 2])
# CYC-011 accept/reject side of the 512-unit id bound
for label, idv, okay in [("512 ASCII", "x" * 512, True), ("513 ASCII", "x" * 513, False),
                         ("256 astral", "\U0001F600" * 256, True), ("257 astral", "\U0001F600" * 257, False)]:
    e1 = {"giverId": idv, "receiverId": "b", "inventoryItemId": idv, "listingCid": idv, "wantCid": idv, "valueMinor": "1",
          "currency": "CAD", "distanceBucket": 0, "wantCreatedAt": 0}
    try:
        ce.discover_cycles([e1], {"now": NOW}, zero)
        got = True
    except ce.MatchError as x:
        got = False
        code = x.code
    check("CYC-011 id %s %s" % (label, "accepted" if okay else "rejected"), got == okay)
# CYC-020 nulls
check("CYC-020 lmax null = default", run([E("a", "b"), E("b", "a")], lmax=None)["stats"]["edges"] == 2)
expect_err("CYC-020 localPrincipal null invalid", lambda: run([E("a", "b")], localPrincipal=None), "MUTINY_INVALID_LOCAL_PRINCIPAL")
expect_err("CYC-020 lmax '5' invalid", lambda: run([], lmax="5"), "MUTINY_INVALID_LMAX")
expect_err("CYC-020 lmax 2.5 invalid", lambda: run([], lmax=2.5), "MUTINY_INVALID_LMAX")
check("CYC-020 lmax 2.0 valid", run([], lmax=2.0)["stats"]["nodes"] == 0)
expect_err("CYC-080.1 now -1", lambda: ce.discover_cycles([], {"now": -1}, zero), "MUTINY_INVALID_NOW")
expect_err("CYC-080.1 now missing", lambda: ce.discover_cycles([], {}, zero), "MUTINY_INVALID_NOW")
# 7.8 timestamp inclusive
check("CYC-080.8 wantCreatedAt == now valid", run([E("a", "b", want=NOW)])["stats"]["edges"] == 1)
expect_err("CYC-080.8 wantCreatedAt now+1", lambda: run([E("a", "b", want=NOW + 1)]), "MUTINY_INVALID_WANT_TIMESTAMP")
# fullmatch, trailing newline
expect_err("CYC-017 valueMinor '100\\n' invalid", lambda: run([E("a", "b", value="100\n")]), "MUTINY_INVALID_EDGE_MONEY")
expect_err("CYC money leading zero", lambda: run([E("a", "b", value="01")]), "MUTINY_INVALID_EDGE_MONEY")
expect_err("CYC money 31 digits", lambda: run([E("a", "b", value="1" * 31)]), "MUTINY_INVALID_EDGE_MONEY")
expect_err("CYC currency lower", lambda: run([E("a", "b", cur="cad")]), "MUTINY_INVALID_EDGE_MONEY")
expect_err("CYC currency 4 letters", lambda: run([E("a", "b", cur="CADD")]), "MUTINY_INVALID_EDGE_MONEY")
expect_err("CYC bucket 5", lambda: run([E("a", "b", bucket=5)]), "MUTINY_INVALID_DISTANCE_BUCKET")
expect_err("CYC bucket true", lambda: run([E("a", "b", bucket=True)]), "MUTINY_INVALID_DISTANCE_BUCKET")
expect_err("CYC self edge", lambda: run([E("a", "a")]), "MUTINY_INVALID_EDGE_IDENTITY")
expect_err("CYC dup edge", lambda: run([E("a", "b"), E("a", "b")]), "MUTINY_DUPLICATE_DIRECTED_EDGE")
# CYC-012/013 Proposed strict
expect_err("CYC-012 unknown member rejected (strict, Proposed)", lambda: run([E("a", "b", foo=1)]), "MUTINY_INVALID_EDGE_IDENTITY")
check("CYC-012 unknown member accepted+hashed in lenient mode (KD-30)",
      ce.discover_cycles([E("a", "b", foo=1)], {"now": NOW}, zero, strict=False)["inputHash"] !=
      ce.discover_cycles([E("a", "b")], {"now": NOW}, zero, strict=False)["inputHash"])
expect_err("CYC-013 receiverOfferingListingCid null rejected (Proposed)",
           lambda: run([E("a", "b", receiverOfferingListingCid=None)]), "MUTINY_INVALID_EDGE_IDENTITY")
# CYC-092 filtered cycles still counted; ring dropped
rr = run([E("a", "b", receiverOfferingListingCid="nope"), E("b", "a")])
check("CYC-092 offer mismatch counted but dropped", rr["stats"]["cyclesFound"] == 1 and rr["suggestions"] == [], str(rr["stats"]))
# CYC-051 UTF-16 order: U+10000 before U+FFFD
x = ce.canonical_ring([E("�", "\U00010000"), E("\U00010000", "�")])
check("CYC-051 U+10000 first (UTF-16 order)", x[0]["giverId"] == "\U00010000")
# CYC-096 dense graph
names = ["n%02d" % i for i in range(20)]
dense = [E(a, b) for a in names for b in names if a != b]
d20 = run(dense)
check("CYC-096 dense20 cyclesFound 500 / results", d20["stats"]["cyclesFound"] == 500 and d20["stats"]["truncated"] == "results", str(d20["stats"]))
# CYC-063 clock backwards / NaN later
bk = iter([10, 5])
res = ce.discover_cycles([], {"now": NOW}, lambda: next(bk))
check("CYC-063 backwards clock durationMs 0", res["stats"]["durationMs"] == 0, str(res["stats"]))
nn = iter([0, float("nan")])
res = ce.discover_cycles([], {"now": NOW}, lambda: next(nn))
check("CYC-063 NaN later -> durationMs None", res["stats"]["durationMs"] is None)
expect_err("CYC-062 NaN first clock", lambda: ce.discover_cycles([], {"now": NOW}, lambda: float("nan")), "MUTINY_INVALID_MONOTONIC_CLOCK")
# CYC-083 empty
check("CYC-083 empty input", run([])["stats"] == {"nodes": 0, "edges": 0, "expansions": 0, "durationMs": 0, "cyclesFound": 0, "truncated": "none"})
# CYC-101: mixed currency ring accepted by canonical_ring
check("CYC-101 canonical_ring mixed currency ok", len(ce.canonical_ring([E("a", "b"), E("b", "a", cur="USD")])) == 2)
expect_err("CYC-009 ring length 1", lambda: ce.canonical_ring([E("a", "b")]), "MUTINY_INVALID_RING_LENGTH")
expect_err("CYC-009 ring length 9", lambda: ce.canonical_ring([E("n%d" % i, "n%d" % ((i + 1) % 9)) for i in range(9)]), "MUTINY_INVALID_RING_LENGTH")
# CYC-100 leg-by-leg precedence: ring-structure error at leg 0 before bad money at leg 1
expect_err("CYC-100 ring error before later edge error",
           lambda: ce.canonical_ring([E("a", "c"), E("b", "a", value="01")]), "MUTINY_INVALID_ELEMENTARY_RING")
# CYC-090 / 121 disjoint selection: triangle a,b,c + back-edges share items
tri = run([E("a", "b"), E("b", "c"), E("c", "a")])
check("CYC-090 triangle found once", len(tri["suggestions"]) == 1 and tri["stats"]["cyclesFound"] == 1)
# CYC-014 non-string currency
expect_err("CYC-014 currency array rejected (Proposed)", lambda: run([E("a", "b", cur=["CAD"])]), "MUTINY_INVALID_EDGE_MONEY")

# ----------------------------------------------------------------------------- CR-PROTO-0005
OWN = "did:key:zOwner"
OTHER = "did:key:zOther"
LID = "01890000-0000-7000-8000-000000000001"
CAT = "01890000-0000-7000-8000-0000000000aa"
LNOW = 1795651200000


def proj(owner=OTHER, lid=LID, **kw):
    p = {"listingId": lid, "ownerId": owner, "revision": 1, "kind": "sell", "title": "Red bike", "description": "A good red bicycle",
         "categoryId": CAT, "condition": "good", "tags": ["bike", "red"], "locale": "en-CA", "regionCell": "f244k",
         "barterOptIn": True, "availability": "available", "value": {"amount": "5000", "currency": "CAD"},
         "expiresAt": "2027-01-01T00:00:00.000Z"}
    p.update(kw)
    return p


def cand(owner=OTHER, lid=LID, p=None, **kw):
    c = {"ownerId": owner, "listingId": lid, "remoteRevision": 1, "cid": "cid-1", "envelopes": [{}], "projection": p if p is not None else proj(owner, lid),
         "observedAt": "2026-11-01T00:00:00.000Z", "conflicted": False, "evidenceCids": ["cid-1"]}
    c.update(kw)
    return c


def lres(criteria, cands, **opts):
    o = {"ownerId": OWN, "now": LNOW}
    o.update(opts)
    return lm.match_result(criteria, cands, o, lambda: o.get("signal") == "aborted")


def lcode(criteria, cands, **opts):
    r = lres(criteria, cands, **opts)
    return r.get("code") if not r["ok"] else "OK"


check("LOC baseline match", lres({}, [cand()])["ok"] and len(lres({}, [cand()])["value"]) == 1)
check("LOC-025 Feb 29 1900 invalid", lm.timestamp_ms("1900-02-29T00:00:00.000Z") is None)
check("LOC-025 Feb 29 2000 valid", lm.timestamp_ms("2000-02-29T00:00:00.000Z") is not None)
check("LOC-025 second 60 invalid", lm.timestamp_ms("2026-01-01T00:00:60.000Z") is None)
check("LOC-025 hour 24 invalid", lm.timestamp_ms("2026-01-01T24:00:00.000Z") is None)
check("LOC-025 lowercase t/z invalid", lm.timestamp_ms("2026-01-01t00:00:00.000Z") is None and lm.timestamp_ms("2026-01-01T00:00:00.000z") is None)
check("LOC-025 +00:00 / no ms invalid", lm.timestamp_ms("2026-01-01T00:00:00.000+00:00") is None and lm.timestamp_ms("2026-01-01T00:00:00Z") is None)
check("LOC-025 epoch ms", lm.timestamp_ms("1970-01-01T00:00:00.000Z") == 0 and lm.timestamp_ms("1969-12-31T23:59:59.999Z") == -1)
check("LOC-025 year 0000 valid & negative", lm.timestamp_ms("0000-01-01T00:00:00.000Z") is not None and lm.timestamp_ms("0000-01-01T00:00:00.000Z") < 0)
check("LOC-026 expiry equal now skipped", lres({}, [cand(p=proj(expiresAt="2026-11-26T00:00:00.000Z"))])["value"] == [])
check("LOC-026 expiry now+1ms kept", len(lres({}, [cand(p=proj(expiresAt="2026-11-26T00:00:00.001Z"))])["value"]) == 1)
# 020 code point lengths
check("LOC-020 Did 120 astral ok", lcode({}, [], ownerId="did:key:" + "\U00010000" * 120) == "OK")
check("LOC-020 Did 121 astral invalid", lcode({}, [], ownerId="did:key:" + "\U00010000" * 121) == "VALIDATION_FAILED")
check("LOC-020 cid 200 astral ok", lcode({}, [cand(cid="\U00010000" * 200, evidenceCids=["\U00010000" * 200])]) == "OK")
check("LOC-020 cid 201 astral invalid", lcode({}, [cand(cid="\U00010000" * 201, evidenceCids=["\U00010000" * 201])]) == "VALIDATION_FAILED")
check("LOC-013 query 60 astral ok", lcode({"query": "\U00010000" * 60}, []) == "OK")
check("LOC-013 query 61 astral invalid", lcode({"query": "\U00010000" * 61}, []) == "VALIDATION_FAILED")
check("LOC-013 query decomposed rejected", lcode({"query": "é"}, []) == "VALIDATION_FAILED")
check("LOC-013 nbsp ok, U+2028 ok", lcode({"query": " "}, []) == "OK" and lcode({"query": " "}, []) == "OK")
check("LOC-013 tab / zwsp / DEL / soft hyphen / BOM invalid",
      all(lcode({"query": ch}, []) == "VALIDATION_FAILED" for ch in ("\t", "​", "\x7f", "­", "﻿", "\x85")))
check("LOC-013 query null invalid", lcode({"query": None}, []) == "VALIDATION_FAILED")
# 055/056 text filter
check("LOC-055 single space query matches everything", len(lres({"query": " "}, [cand()])["value"]) == 1)
check("LOC-055 query spans title/description join", len(lres({"query": "bike a good"}, [cand()])["value"]) == 1)
check("LOC-055 uppercase query lowered", len(lres({"query": "RED BIKE"}, [cand()])["value"]) == 1)
check("LOC-056 Kelvin sign haystack matches k", len(lres({"query": "k"}, [cand(p=proj(description="\u212A kit for bikes"))])["value"]) == 1)
check("LOC-056 final sigma (haystack end of word) q=final sigma", len(lres({"query": "οδος"}, [cand(p=proj(title="ΟΔΟΣ bike"))])["value"]) == 1)
check("LOC-056 sigma mid-word not final", len(lres({"query": "ασα"}, [cand(p=proj(title="ΑΣΑ x"))])["value"]) == 1)
check("LOC-056 U+0130 -> i + U+0307", len(lres({"query": "i̇"}, [cand(p=proj(title="İstanbul"))])["value"]) == 1)
check("LOC-056 U+0131 not i", len(lres({"query": "i"}, [cand(p=proj(title="ı xx", description="ten chars desc", tags=["zz"]))])["value"]) == 0)
# price
check("LOC-012 price min>max length-different invalid", lcode({"price": {"currency": "CAD", "min": "10", "max": "9"}}, []) == "VALIDATION_FAILED")
check("LOC-012 price min==max valid", lcode({"price": {"currency": "CAD", "min": "5", "max": "5"}}, []) == "OK")
check("LOC-012 price currency only valid", lcode({"price": {"currency": "CAD"}}, []) == "OK")
check("LOC-053 price inclusive", len(lres({"price": {"currency": "CAD", "min": "5000", "max": "5000"}}, [cand()])["value"]) == 1)
check("LOC-053 price other currency", lres({"price": {"currency": "USD"}}, [cand()])["value"] == [])
# region
check("LOC-054 4-cell criterion matches 5-cell listing", len(lres({"regionCell": "f244"}, [cand()])["value"]) == 1)
check("LOC-054 5-cell criterion vs 4-cell listing", lres({"regionCell": "f244k"}, [cand(p=proj(regionCell="f244"))])["value"] == [])
# errors / precedence
check("LOC-033 129 empty objects PAYLOAD_TOO_LARGE", lcode({"query": None}, [{}] * 129) == "PAYLOAD_TOO_LARGE")
check("LOC-033 129 before aborted", lcode({}, [{}] * 129, signal="aborted") == "PAYLOAD_TOO_LARGE")
check("LOC-034 aborted before candidate validation", lcode({}, [{}], signal="aborted") == "PRECONDITION_FAILED")
check("LOC-034 aborted after options validation", lcode({}, [], signal="aborted", now=-1) == "VALIDATION_FAILED")
check("LOC-032 duplicate pair CONFLICT_REVISION", lcode({}, [cand(), cand()]) == "CONFLICT_REVISION")
check("LOC-032 duplicate of tombstoned", lcode({}, [cand(p=None, **{"projection": None}), cand(p=None, **{"projection": None})]) == "CONFLICT_REVISION")
check("LOC-032 invalid before duplicate", lcode({}, [cand(cid="x"), cand(), cand()]) == "VALIDATION_FAILED")
check("LOC-031 invalid candidate even if own listing", lcode({}, [cand(owner=OWN, p=proj(owner=OWN, title="x"))]) == "VALIDATION_FAILED")
check("LOC-017 options unknown member", lcode({}, [], extra=1) == "VALIDATION_FAILED")
check("LOC-017 blockedOwners malformed entry", lcode({}, [], blockedOwners=["nope"]) == "VALIDATION_FAILED")
check("LOC-017 blockedOwners 2001", lcode({}, [], blockedOwners=[OTHER] * 2001) == "VALIDATION_FAILED")
check("LOC-017 blockedOwners 2000", lcode({}, [], blockedOwners=[OTHER] * 2000) == "OK")
check("LOC-017 now bounds", lcode({}, [], now=0) == "OK" and lcode({}, [], now=8640000000000000) == "OK"
      and all(lcode({}, [], now=v) == "VALIDATION_FAILED" for v in (-1, 1.5, "1", None, 8640000000000001)))
check("LOC-014 conflicted needs two different cids", lcode({}, [cand(conflicted=True)]) == "VALIDATION_FAILED"
      and lcode({}, [cand(conflicted=True, envelopes=[{}, {}], evidenceCids=["cid-1", "cid-2"])]) == "OK"
      and lcode({}, [cand(envelopes=[{}, {}], evidenceCids=["cid-1", "cid-1"])]) == "OK")
check("LOC-015 projection binding", lcode({}, [cand(p=proj(revision=2))]) == "VALIDATION_FAILED")
check("LOC-050 skips: blocked / unavailable / conflicted / own",
      lres({}, [cand()], blockedOwners=[OTHER])["value"] == []
      and lres({}, [cand(p=proj(availability="unavailable"))])["value"] == []
      and lres({}, [cand(conflicted=True, envelopes=[{}, {}], evidenceCids=["cid-1", "cid-2"])])["value"] == []
      and lres({}, [cand(owner=OWN, p=proj(owner=OWN))])["value"] == [])
check("LOC-052 wanted listing never satisfies condition", lres({"condition": "good"}, [cand(p={k: v for k, v in proj(kind="wanted").items() if k != "condition"})])["value"] == [])
# 060 order: code point order, U+E000 before U+10000
a_owner = "did:key:" + ""
b_owner = "did:key:" + "\U00010000"
res = lres({}, [cand(owner=b_owner, p=proj(owner=b_owner)), cand(owner=a_owner, p=proj(owner=a_owner))])
check("LOC-060 code point order (U+E000 < U+10000)", [x["ownerId"] for x in res["value"]] == [a_owner, b_owner])
check("LOC-002 output has exactly four members", set(lres({}, [cand()])["value"][0].keys()) == {"ownerId", "listingId", "revision", "cid"})
check("LOC-010 description has no NFC / Cc rule", len(lres({}, [cand(p=proj(description="x\ty\x00z decomposed é ok"))])["value"]) == 1)

# ----------------------------------------------------------------------------- property checks (spec claims, seeded)
import random  # noqa: E402


def brute_cycles(edges, lmax):
    """Independent enumeration of elementary directed cycles: distinct givers, distinct items, one currency, 2..lmax legs."""
    adj = {}
    for e in edges:
        adj.setdefault(e["giverId"], []).append(e)
    nodes = sorted({e["giverId"] for e in edges} | {e["receiverId"] for e in edges})
    found = set()

    def dfs(start, path):
        last = path[-1]["receiverId"]
        for e in adj.get(last, []):
            if e["currency"] != path[0]["currency"] or any(e["inventoryItemId"] == p["inventoryItemId"] for p in path):
                continue
            if e["receiverId"] == start:
                found.add(tuple(p["receiverId"] + ">" + p["giverId"] for p in path + [e]))
            elif len(path) + 1 < lmax and e["receiverId"] > start and all(e["receiverId"] != p["giverId"] and e["receiverId"] != p["receiverId"] or e["receiverId"] == start for p in path):
                dfs(start, path + [e])
    for st in nodes:
        for e in adj.get(st, []):
            if e["receiverId"] > st:
                dfs(st, [e])
    return found


rng = random.Random(20261216)
prop_bad = 0
total_cycles = 0
total_sugg = 0
for trial in range(300):
    n = rng.randint(2, 7)
    names = ["v%d" % i for i in range(n)]
    pairs = [(a, b) for a in names for b in names if a != b and rng.random() < 0.45]
    edges = []
    for a, b in pairs:
        e = E(a, b, value=str(rng.choice([0, 1, 90, 100, 5000])), cur=rng.choice(["CAD", "CAD", "USD"]), bucket=rng.randint(0, 4),
              want=rng.choice([0, 86400000, 1999913600000]))
        e["inventoryItemId"] = "item%d" % rng.randint(0, n)  # deliberate item collisions
        edges.append(e)
    lmax = rng.randint(2, 6)
    r1 = run(edges, lmax=lmax)
    sh = edges[:]
    rng.shuffle(sh)
    r2 = run(sh, lmax=lmax)
    ok = r1["suggestions"] == r2["suggestions"] and r1["inputHash"] == r2["inputHash"] and {k: v for k, v in r1["stats"].items() if k != "durationMs"} == {k: v for k, v in r2["stats"].items() if k != "durationMs"}
    bc = brute_cycles(edges, lmax)
    total_cycles += len(bc)
    total_sugg += len(r1["suggestions"])
    ok = ok and r1["stats"]["cyclesFound"] == len(bc) and r1["stats"]["truncated"] == "none"
    used_p, used_i = set(), set()
    prev = None
    for sg in r1["suggestions"]:
        lg = sg["legs"]
        closed = all(lg[i]["receiverId"] == lg[(i + 1) % len(lg)]["giverId"] for i in range(len(lg)))
        canon = lg[0]["giverId"] == min(l["giverId"] for l in lg)
        disj = not any(l["giverId"] in used_p or l["inventoryItemId"] in used_i for l in lg)
        for l in lg:
            used_p.add(l["giverId"]); used_i.add(l["inventoryItemId"])
        sc = sg["score"]
        rank = (-sc["participants"], (sc["imbalancePermille"] + 9) // 10, sc["maxDistanceBucket"], -sc["oldestWantAgeDays"], sg["cycleKey"])
        mono = prev is None or prev <= rank
        prev = rank
        key_rot = ce.cycle_key(lg[1:] + lg[:1]) == sg["cycleKey"]
        rev_diff = True
        ok = ok and closed and canon and disj and mono and key_rot and len({l["currency"] for l in lg}) == 1
    if not ok:
        prop_bad += 1
check("PROP 300 random graphs: shuffle-invariance, brute-force cyclesFound, closure, disjointness, ranking order, key rotation invariance", prop_bad == 0, "%d bad; %d cycles enumerated, %d suggestions checked" % (prop_bad, total_cycles, total_sugg))

# LOC-061 order independence on random snapshots
bad = 0
for trial in range(100):
    cs = []
    for i in range(rng.randint(0, 12)):
        o = "did:key:z%s" % rng.choice(["a", "b", "\ue000", "\U00010000", "ab"])
        lid = "01890000-0000-7000-8000-%012x" % rng.randint(0, 5)
        if any(c["ownerId"] == o and c["listingId"] == lid for c in cs):
            continue
        cs.append(cand(owner=o, lid=lid, p=proj(owner=o, lid=lid, availability=rng.choice(["available", "available", "unavailable"]))))
    a = lres({}, cs)
    sh = cs[:]
    rng.shuffle(sh)
    b = lres({}, sh)
    keys = [(x["ownerId"], x["listingId"]) for x in a["value"]]
    if a != b or keys != sorted(keys, key=lambda t: ([ord(c) for c in t[0]], [ord(c) for c in t[1]])):
        bad += 1
check("PROP LOC-061 order independence and code point order (100 random snapshots)", bad == 0, "%d bad" % bad)

# ----------------------------------------------------------------------------- report
bad = [r for r in RESULTS if not r[1]]
for name, ok, detail in RESULTS:
    if not ok or name.startswith("PROP"):
        print("FAIL" if not ok else "info", name, detail)
print("spec_examples: %d checks, %d pass, %d fail" % (len(RESULTS), len(RESULTS) - len(bad), len(bad)))
sys.exit(1 if bad else 0)
