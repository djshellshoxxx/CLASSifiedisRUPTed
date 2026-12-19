"""Ed25519 (RFC 8032) with the strict verification rules of CRP-SIG-001..005.

Pure Python curve arithmetic written for this blind re-implementation.
Only hashlib (SHA-512) is used from the stdlib; no third-party crypto.
"""
from __future__ import annotations

import hashlib

P = 2**255 - 19
L = 2**252 + 27742317777372353535851937790883648493
D = (-121665 * pow(121666, P - 2, P)) % P
SQRT_M1 = pow(2, (P - 1) // 4, P)

SMALL_ORDER_HEX = [
    "0100000000000000000000000000000000000000000000000000000000000000",
    "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
    "0000000000000000000000000000000000000000000000000000000000000080",
    "0000000000000000000000000000000000000000000000000000000000000000",
    "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
    "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa",
    "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
    "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc85",
]

# Extended coordinates (X, Y, Z, T), x = X/Z, y = Y/Z, T = XY/Z
IDENT = (0, 1, 1, 0)


def _inv(x: int) -> int:
    return pow(x, P - 2, P)


def _recover_x(y: int, sign: int):
    """Return x for (y, sign) or None (not on curve / x=0 with sign=1)."""
    y2 = y * y % P
    u = (y2 - 1) % P
    v = (D * y2 + 1) % P
    # x^2 = u / v
    x2 = u * _inv(v) % P
    if x2 == 0:
        return None if sign else 0
    x = pow(x2, (P + 3) // 8, P)
    if (x * x - x2) % P != 0:
        x = x * SQRT_M1 % P
    if (x * x - x2) % P != 0:
        return None
    if (x & 1) != sign:
        x = P - x
    return x


def _add(p, q):
    X1, Y1, Z1, T1 = p
    X2, Y2, Z2, T2 = q
    A = (Y1 - X1) * (Y2 - X2) % P
    B = (Y1 + X1) * (Y2 + X2) % P
    C = 2 * T1 * T2 * D % P
    Dd = 2 * Z1 * Z2 % P
    E = B - A
    F = Dd - C
    G = Dd + C
    H = B + A
    return (E * F % P, G * H % P, F * G % P, E * H % P)


def _dbl(p):
    X1, Y1, Z1, _ = p
    A = X1 * X1 % P
    B = Y1 * Y1 % P
    C = 2 * Z1 * Z1 % P
    H = (A + B) % P
    E = (H - (X1 + Y1) * (X1 + Y1)) % P
    G = (A - B) % P
    F = (C + G) % P
    return (E * F % P, G * H % P, F * G % P, E * H % P)


def _mul(s: int, p):
    q = IDENT
    while s > 0:
        if s & 1:
            q = _add(q, p)
        p = _dbl(p)
        s >>= 1
    return q


def _eq(p, q) -> bool:
    return (p[0] * q[2] - q[0] * p[2]) % P == 0 and (p[1] * q[2] - q[1] * p[2]) % P == 0


def _is_ident(p) -> bool:
    return p[0] % P == 0 and (p[1] - p[2]) % P == 0


def _encode(p) -> bytes:
    zi = _inv(p[2])
    x = p[0] * zi % P
    y = p[1] * zi % P
    return (y | ((x & 1) << 255)).to_bytes(32, "little")


_By = 4 * _inv(5) % P
_Bx = _recover_x(_By, 0)
B = (_Bx, _By, 1, _Bx * _By % P)


def decode_point_strict(enc: bytes):
    """Decode a 32-byte point encoding; None if non-canonical or not on the curve."""
    if len(enc) != 32:
        return None
    n = int.from_bytes(enc, "little")
    sign = n >> 255
    y = n & ((1 << 255) - 1)
    if y >= P:
        return None
    x = _recover_x(y, sign)
    if x is None:
        return None
    return (x, y, 1, x * y % P)


def _is_small_order(pt) -> bool:
    q = pt
    for _ in range(3):
        q = _dbl(q)
    return _is_ident(q)


_key_cache: dict = {}


def _check_pubkey(pk: bytes):
    """Return decoded point if pk passes the key-side reject list, else None."""
    hit = _key_cache.get(pk)
    if hit is not None:
        return hit if hit != 0 else None
    a = decode_point_strict(pk)
    ok = a is not None and not _is_small_order(a) and _is_ident(_mul(L, a))
    if len(_key_cache) < 4096:
        _key_cache[pk] = a if ok else 0
    return a if ok else None


def verify_strict(pk: bytes, msg: bytes, sig: bytes) -> bool:
    """Strict Ed25519 verification per CRP-SIG-003/004 (cofactorless)."""
    if len(pk) != 32 or len(sig) != 64:
        return False
    rbytes = sig[:32]
    s = int.from_bytes(sig[32:], "little")
    if s >= L:  # (a)
        return False
    a = _check_pubkey(pk)  # (b)(c)(d)
    if a is None:
        return False
    r = decode_point_strict(rbytes)  # (e)
    if r is None:
        return False
    if _is_small_order(r):  # (f)
        return False
    k = int.from_bytes(hashlib.sha512(rbytes + pk + msg).digest(), "little") % L
    lhs = _mul(s, B)
    rhs = _add(r, _mul(k, a))
    return _eq(lhs, rhs)  # (g)


def _clamp_seed(seed: bytes):
    h = hashlib.sha512(seed).digest()
    a = bytearray(h[:32])
    a[0] &= 248
    a[31] &= 127
    a[31] |= 64
    return int.from_bytes(a, "little"), h[32:]


def public_key_from_seed(seed: bytes) -> bytes:
    if len(seed) != 32:
        raise ValueError("seed must be 32 bytes")
    a, _ = _clamp_seed(seed)
    return _encode(_mul(a, B))


def sign(seed: bytes, msg: bytes) -> bytes:
    """Deterministic RFC 8032 pure Ed25519 signature."""
    if len(seed) != 32:
        raise ValueError("seed must be 32 bytes")
    a, prefix = _clamp_seed(seed)
    pk = _encode(_mul(a, B))
    r = int.from_bytes(hashlib.sha512(prefix + msg).digest(), "little") % L
    rb = _encode(_mul(r, B))
    k = int.from_bytes(hashlib.sha512(rb + pk + msg).digest(), "little") % L
    s = (r + k * a) % L
    return rb + s.to_bytes(32, "little")
