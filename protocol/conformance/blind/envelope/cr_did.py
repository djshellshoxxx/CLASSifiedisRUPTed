"""did:key for Ed25519 (CRP-DID-001..005) and base58btc."""
from __future__ import annotations

import re

B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
_B58_IDX = {c: i for i, c in enumerate(B58)}

DID_UNSUPPORTED = "FEDERATION_DID_UNSUPPORTED"
_DID_RE = re.compile(r"did:key:z[1-9A-HJ-NP-Za-km-z]{46,48}", re.ASCII)


class DidError(Exception):
    code = DID_UNSUPPORTED


def b58_encode(b: bytes) -> str:
    n = int.from_bytes(b, "big")
    out = []
    while n > 0:
        n, r = divmod(n, 58)
        out.append(B58[r])
    lead = 0
    for x in b:
        if x == 0:
            lead += 1
        else:
            break
    return "1" * lead + "".join(reversed(out))


def b58_decode(s: str) -> bytes:
    n = 0
    for c in s:
        n = n * 58 + _B58_IDX[c]
    lead = 0
    for c in s:
        if c == "1":
            lead += 1
        else:
            break
    body = n.to_bytes((n.bit_length() + 7) // 8, "big") if n else b""
    return b"\x00" * lead + body


def did_encode(pk: bytes) -> str:
    if not isinstance(pk, (bytes, bytearray)) or len(pk) != 32:
        raise DidError("public key must be 32 bytes")
    return "did:key:z" + b58_encode(b"\xed\x01" + bytes(pk))


def did_decode(s) -> bytes:
    """Return the 32 raw key bytes or raise DidError (FEDERATION_DID_UNSUPPORTED)."""
    if not isinstance(s, str):
        raise DidError("not a string")
    if _DID_RE.fullmatch(s) is None:
        raise DidError("form")
    raw = b58_decode(s[len("did:key:z") :])
    if len(raw) != 34 or raw[0] != 0xED or raw[1] != 0x01:
        raise DidError("multicodec/length")
    pk = raw[2:]
    if did_encode(pk) != s:
        raise DidError("non canonical")
    return pk
