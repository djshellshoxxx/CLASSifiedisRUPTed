#!/usr/bin/env python3
"""Derives the seed corpus under fuzz/corpus/<target>/ from protocol/test-vectors/** (synthetic data only).

Deterministic: file names are the SHA-1 of the content (libFuzzer's own naming), inputs are chosen by
sorted ids. Additive: existing files (for example coverage-minimised, fuzzer-found inputs) are kept
unless --clean is given. Byte layouts mirror src/reader.rs: u8, u16 LE, i64 LE, bytes() = u16 LE
length + payload, rest() = everything left.

    python3 tools/gen-seeds.py [--clean] [--only TARGET ...]
"""
import hashlib, json, os, sys

HERE = os.path.dirname(os.path.abspath(__file__))
FUZZ = os.path.dirname(HERE)
VEC = os.path.join(FUZZ, "..", "..", "..", "protocol", "test-vectors")
OUT = os.path.join(FUZZ, "corpus")
MAX = 10_000  # per-seed cap in bytes


def load(rel):
    with open(os.path.join(VEC, rel), encoding="utf-8") as f:
        return json.load(f)


def u8(x): return bytes([x & 255])
def u16(x): return (x & 0xFFFF).to_bytes(2, "little")
def i64(x): return (x & (2**64 - 1)).to_bytes(8, "little")
def pb(x): return u16(len(x)) + x  # Reader::bytes()
def text(s): return pb(s.encode())


class Sink:
    def __init__(self):
        self.seeds = {}

    def add(self, target, data):
        if 0 < len(data) <= MAX or (len(data) == 0):
            self.seeds.setdefault(target, {})[hashlib.sha1(data).hexdigest()] = data


S = Sink()


def codec_parse():
    d = load("crypto/codec-differential.json")
    for i, c in enumerate(sorted(d["strict_json"], key=lambda c: c["id"])):
        raw = bytes.fromhex(c["input_hex"])
        flags = 1 if raw.startswith(b"\xef\xbb\xbf") else 0
        S.add("codec_parse", u8(flags) + u8(6) + raw)
        if i % 6 == 0:
            S.add("codec_parse", u8(10) + u8(2) + raw)          # reject floats + 1 KiB cap, depth 3
        if i % 11 == 0:
            S.add("codec_parse", u8(0x11) + u8(9) + raw)        # BOM strip + raw cap 128, depth 256
    for i, c in enumerate(d["jcs_numbers"]):
        if i % 12 == 0:
            S.add("codec_parse", u8(0) + u8(6) + b"[" + c["expect"].encode() + b"]")
    for v in load("federation/rfc8785.json")["vectors"]:
        S.add("codec_parse", u8(0) + u8(6) + v["inputJson"].encode())
    for n in load("federation/rfc8785.json")["numberSamples"]:
        S.add("codec_parse", u8(0) + u8(6) + b"[" + n["expected"].encode() + b"]")
    for depth_sel, n in ((0, 3), (1, 4), (6, 33), (9, 257)):  # depth limit probes
        S.add("codec_parse", u8(0) + u8(depth_sel) + b"[" * n + b"]" * n)


def base64url_roundtrip():
    d = load("crypto/codec-differential.json")
    for c in d["base64url"]["decode"]:
        S.add("base64url_roundtrip", c["input"].encode())
    for i, c in enumerate(d["base64url"]["encode"]):
        if i % 2 == 0:
            S.add("base64url_roundtrip", bytes.fromhex(c["bytes_hex"]))
    for c in d["base64_std"]["decode"]:
        S.add("base64url_roundtrip", c["input"].encode())


def did_key():
    d = load("crypto/did-key.json")
    for c in d["decode"]:
        S.add("did_key", c["did"].encode())
    for c in d["encode"]:
        S.add("did_key", bytes.fromhex(c["pk_hex"]))


def ed25519_verify():
    d = load("crypto/ed25519-strict.json")
    seed = bytes(range(32))
    for c in d["cases"]:
        pk, sig, msg = (bytes.fromhex(c[k]) for k in ("pk_hex", "sig_hex", "msg_hex"))
        if len(pk) == 32 and len(sig) == 64:
            S.add("ed25519_verify", u8(0) + seed + pk + sig + msg)
        else:
            S.add("ed25519_verify", u8(1) + seed + pb(pk) + pb(sig) + msg)


def envelope_verify():
    g = load("federation/envelope-golden.json")["federationEnvelopes"]
    for name in sorted(g):
        compact = json.dumps(g[name], separators=(",", ":")).encode()
        for mode in (0, 1):
            S.add("envelope_verify", u8(mode) + u8(128) + compact)
        S.add("envelope_verify", u8(0) + u8(128) + json.dumps(g[name], indent=2).encode())
    d = load("federation/envelope-differential.json")
    buckets = {}
    for c in sorted(d["cases"], key=lambda c: c["id"]):
        if "envelope_json" in c:
            raw = c["envelope_json"].encode()
        elif "bytes_hex" in c:
            raw = bytes.fromhex(c["bytes_hex"])
        else:
            continue
        if len(raw) > 3000:
            continue
        ex = c["expect"]
        key = "ok" if ex.get("ok") else ex.get("error_code", "err")
        if "divergence" in c:
            key = "div"
        buckets.setdefault(key, []).append(raw)
    for key, items in sorted(buckets.items()):
        step = max(1, len(items) // (60 if key == "div" else 14))
        for i, raw in enumerate(items[::step]):
            S.add("envelope_verify", u8(0) + u8(128) + raw)
            if key in ("ok", "FED_SIGNATURE_INVALID", "FEDERATION_CID_MISMATCH") and i % 2 == 0:
                S.add("envelope_verify", u8(1) + u8(128) + raw)
    # sign mode: flags, [seq], type, ms, [created_at], [prev], ext bytes, mutate_at u16, xor u8, payload
    def sign(flags, seq, kind, ms, ext, mutate_at, xor, payload, created="", prev=""):
        out = u8(2) + u8(128) + u8(flags)
        out += u8(seq) if flags & 1 == 0 else i64(seq)
        out += text(kind) + i64(ms)
        if flags & 8: out += text(created)
        if flags & 2: out += text(prev)
        return out + pb(ext) + u16(mutate_at) + u8(xor) + payload
    t = 1793786400000
    S.add("envelope_verify", sign(0, 0, "classrup.bazaar.listing/v1", t, b'{"stream":"pub","audience":"public"}', 40, 1, b'{"title":"Vintage Bike","amountMinor":"4500"}'))
    S.add("envelope_verify", sign(4, 3, "fuzz/v1", t, b"", 7, 0x20, b'{"n":[1,2.5,-0,1e21]}'))
    S.add("envelope_verify", sign(2, 1, "fuzz/v1", t, b"", 300, 0x01, b"null", prev="sha256-" + "A" * 43))
    S.add("envelope_verify", sign(8, 0, "fuzz/v1", t, b'{"crit":["x"],"x":1}', 100, 0x80, b"[]", created="2026-11-04T10:00:00Z"))
    S.add("envelope_verify", sign(1, 2**53 - 1, "fuzz/v1", t, b"", 12, 0x02, b'"text"'))


def request_verify():
    g = load("federation/rfc9421.json")["classrupDeviceRequest"]
    def arb(flags, method, uri, headers, body, now_off=128):
        out = u8(0) + u8(flags) + u8(now_off) + text(method) + text(uri) + u8(len(headers))
        for k, v in headers:
            out += text(k) + text(v)
        return out + body
    hdrs = [("Signature-Input", g["signatureInput"]), ("Signature", g["signature"]), ("Content-Digest", g["contentDigest"])]
    for flags in (1, 0, 3, 5):  # real/accept-all x profile none/device/relay
        S.add("request_verify", arb(flags, g["method"], g["targetUri"], hdrs, g["body"].encode()))
    S.add("request_verify", arb(1, "post", g["targetUri"], hdrs, g["body"].encode(), 100))
    d = load("federation/rfc9421-differential.json")
    seen = 0
    for c in sorted(d["cases"], key=lambda c: c["id"]):
        if c["kind"] != "verify" or not c["steps"]:
            continue
        step = c["steps"][0]
        req = step["request"]
        if len(req["headers"]) > 7:
            continue
        seen += 1
        if seen % 7:
            continue
        for flags in (1, 0):
            S.add("request_verify", arb(flags, req["method"], req["target_uri"], [tuple(h) for h in req["headers"]], req.get("body", "").encode()))
    # mutated-valid mode: [1][relay][text nonce][bytes body][n] then (which, i, op, payload)*n
    base = lambda relay: u8(1) + u8(relay) + text("abc123") + pb(b'{"envelopes":[]}')
    S.add("request_verify", base(0) + u8(0))
    S.add("request_verify", base(1) + u8(0))
    S.add("request_verify", base(0) + u8(1) + u8(1) + u8(0) + u8(3) + u16(2))               # flip body byte
    S.add("request_verify", base(0) + u8(1) + u8(0) + u8(0) + u8(0))                         # drop header 0
    S.add("request_verify", base(0) + u8(1) + u8(0) + u8(1) + u8(1))                         # duplicate header 1
    S.add("request_verify", base(0) + u8(1) + u8(0) + u8(2) + u8(2) + text("sig1=:AAAA:"))   # replace Signature
    S.add("request_verify", base(1) + u8(1) + u8(0) + u8(0) + u8(4) + text("post"))          # method case
    S.add("request_verify", base(0) + u8(1) + u8(0) + u8(0) + u8(5) + text("https://relay.example/fed/v1/other"))
    S.add("request_verify", base(0) + u8(1) + u8(0) + u8(0) + u8(7) + u16(400))              # time shift +300 s
    S.add("request_verify", base(0) + u8(2) + u8(0) + u8(0) + u8(6) + text("x") + text("y") + u8(0) + u8(1) + u8(0) + u8(8))


def cycle_discover():
    def graph(n_sel, lmax_sel, budget_sel, sugg_sel, principal_sel, clock_sel, time_sel, flags, edges):
        out = bytes([n_sel, lmax_sel, budget_sel, sugg_sel, principal_sel, clock_sel, time_sel, flags])
        for e in edges:
            out += bytes(e)
        return out
    E = lambda f, t, item=0, val=2, cur=0, dist=0, age=10: (f, t, item, val, cur, dist, age)
    ring = lambda k, shift=0: [E(i, (i + 1) % k, item=(i + shift) % 6) for i in range(k)]
    for k in range(2, 8):
        S.add("cycle_discover", graph(k - 2, 0, 0, 0, 15, 0, 1, 0, ring(k)))
    S.add("cycle_discover", graph(4, 4, 0, 0, 15, 0, 1, 0, ring(3) + ring(3, 3)[:3]))              # two rings
    S.add("cycle_discover", graph(2, 0, 0, 0, 15, 0, 1, 0, ring(3) + [E(0, 1, item=0), E(1, 0, item=0)]))  # shared item
    S.add("cycle_discover", graph(3, 0, 0, 0, 1, 0, 1, 0, ring(4)))                                  # local principal
    S.add("cycle_discover", graph(3, 0, 2, 0, 15, 0, 1, 0, [E(i, j, item=(i + j) % 6) for i in range(4) for j in range(4) if i != j]))  # complete K4, tiny budget
    S.add("cycle_discover", graph(4, 6, 0, 3, 15, 1, 0, 0, [E(i, j, item=(i * 3 + j) % 6, val=(i + j) % 5) for i in range(5) for j in range(5) if i != j]))
    S.add("cycle_discover", graph(4, 0, 0, 0, 15, 2, 0, 0, [E(i, j, item=(i * 3 + j) % 6) for i in range(5) for j in range(5) if i != j]))  # tick 250 ms vs 1 ms budget
    S.add("cycle_discover", graph(2, 0, 0, 0, 15, 3, 1, 0, ring(3)))                                 # NaN clock
    S.add("cycle_discover", graph(2, 0, 0, 0, 15, 0, 1, 0, [E(0, 1, cur=0), E(1, 2, cur=1), E(2, 0, cur=0)]))  # mixed currency
    S.add("cycle_discover", graph(2, 0, 0, 0, 15, 0, 1, 0, [E(0, 1, val=0), E(1, 2, val=4), E(2, 0, val=1)]))  # value imbalance
    S.add("cycle_discover", graph(2, 0, 0, 0, 15, 0, 1, 1, ring(3)))                                 # small `now` -> invalid timestamps
    S.add("cycle_discover", graph(2, 1, 0, 0, 15, 0, 1, 0, ring(3)))                                 # lmax = 1 (invalid)
    S.add("cycle_discover", graph(9, 0, 0, 0, 15, 0, 1, 2 | 0x04, [E(i, (i + 1) % 11, item=0x40 | i, age=(i * 3) % 11) for i in range(11)]))  # offering cids
    state = 42
    edges = []
    seen = set()
    while len(edges) < 48:  # the packages/mutiny LCG over 11 parties
        vals = []
        for _ in range(2):
            state = (state * 1664525 + 1013904223) & 0xFFFFFFFF
            vals.append(int(state / 4294967296 * 11))
        if vals[0] != vals[1] and tuple(vals) not in seen:
            seen.add(tuple(vals))
            edges.append(E(vals[0], vals[1], item=vals[0] % 6))
    S.add("cycle_discover", graph(9, 0, 4, 4, 15, 0, 1, 0, edges))
    S.add("cycle_discover", graph(9, 7, 0, 2, 3, 0, 1, 0, edges))


def local_match():
    d = load("blindmatch/local-matcher.json")
    cases = sorted(d["cases"], key=lambda c: c["id"])
    small = [c for c in cases if len(json.dumps(c["input"], separators=(",", ":"))) <= 2500]
    large = [c for c in cases if 2500 < len(json.dumps(c["input"], separators=(",", ":"))) <= 4000]  # corpus policy: <= 4000 B
    for c in small + large[:: max(1, len(large) // 40)]:
        S.add("local_match", json.dumps(c["input"], separators=(",", ":"), ensure_ascii=False).encode())


def local_match_limits():
    # 129 candidates: PayloadTooLarge (checked before anything else is validated); 128: validation of each row.
    for n in (128, 129):
        rows = ",".join(["{}"] * n)
        S.add("local_match", ('{"criteria":{},"candidates":[%s],"options":{"ownerId":"did:key:me","now":1}}' % rows).encode())


def parser_registry():
    def seed(limits, clock, parser, pad, media, override, config, data):
        return bytes(limits) + bytes([clock, parser, pad, media]) + text(override) + pb(config) + data
    OK = (5, 5, 3, 5, 4, 3)  # protocol-default-like limits
    S.add("parser_registry", seed(OK, 0, 0, 0, 1, "", b"", b"hello\nworld\n"))
    S.add("parser_registry", seed(OK, 0, 0, 3, 0, "", b"", b"a\nb\nc"))
    S.add("parser_registry", seed(OK, 0, 0, 0, 0, "", b"cfg", b"x"))                  # InvalidConfig
    S.add("parser_registry", seed(OK, 0, 0, 0, 0, "", b"", b"!bad"))                  # InvalidInput
    S.add("parser_registry", seed(OK, 0, 0, 0, 0, "", b"", b""))                      # empty
    S.add("parser_registry", seed((1, 5, 3, 5, 4, 3), 0, 0, 0, 0, "", b"", b"abcdef"))  # input over limit
    S.add("parser_registry", seed((5, 1, 3, 5, 4, 3), 0, 0, 4, 0, "", b"", b"abc"))     # output over limit
    S.add("parser_registry", seed((5, 5, 3, 5, 1, 3), 0, 0, 0, 0, "", b"", b"abcdefghijkl"))  # step budget
    S.add("parser_registry", seed((5, 5, 3, 5, 4, 0), 0, 0, 0, 0, "", b"", b"abc"))     # zero time budget
    S.add("parser_registry", seed((5, 5, 0, 5, 4, 3), 0, 0, 0, 0, "", b"", b"abc"))     # depth 0
    S.add("parser_registry", seed((5, 5, 3, 1, 4, 3), 0, 0, 0, 0, "", b"", b"abc"))     # nodes 0
    S.add("parser_registry", seed(OK, 0, 1, 0, 2, "", b"", b"abcdefgh" * 8))             # charger
    S.add("parser_registry", seed(OK, 0, 1, 0, 0, "", b"", bytes(range(200))))
    for cfg in range(6):                                                              # liar variants
        S.add("parser_registry", seed(OK, 0, 2, 0, 0, "", bytes([cfg, 200]), b"payload"))
    S.add("parser_registry", seed(OK, 1, 3, 0, 0, "", b"", b"x"))                     # sleeper, ticking clock
    S.add("parser_registry", seed((5, 5, 3, 5, 4, 2), 2, 3, 0, 0, "", b"", b"x"))     # sleeper over budget
    S.add("parser_registry", seed(OK, 0, 4, 0, 0, "", b"", b"x"))                     # invalid id
    S.add("parser_registry", seed(OK, 0, 5, 0, 0, "", b"", b"x"))                     # invalid version
    S.add("parser_registry", seed(OK, 0, 0x80, 0, 0, "nope", b"", b"x"))              # unknown
    S.add("parser_registry", seed(OK, 0, 0x80, 0, 3, "synthetic", b"", b"x"))         # unsupported media


def main():
    args = sys.argv[1:]
    clean = "--clean" in args
    only = set(args[args.index("--only") + 1:]) if "--only" in args else None
    for fn in (codec_parse, base64url_roundtrip, did_key, ed25519_verify, envelope_verify,
               request_verify, cycle_discover, local_match, local_match_limits, parser_registry):
        if only and fn.__name__ not in only and not (fn.__name__ == 'local_match_limits' and 'local_match' in only):
            continue
        fn()
    total = 0
    for target, seeds in sorted(S.seeds.items()):
        d = os.path.join(OUT, target)
        os.makedirs(d, exist_ok=True)
        if clean:
            for name in os.listdir(d):
                os.remove(os.path.join(d, name))
        for name, data in seeds.items():
            with open(os.path.join(d, name), "wb") as f:
                f.write(data)
        size = sum(len(v) for v in seeds.values())
        total += size
        print(f"{target:22s} {len(seeds):5d} seeds {size:9d} bytes")
    print(f"{'total':22s} {'':5s} {'':5s} {total:9d} bytes")


if __name__ == "__main__":
    main()
