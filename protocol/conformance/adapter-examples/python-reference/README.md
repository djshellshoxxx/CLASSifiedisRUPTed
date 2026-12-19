# Python reference adapter

A working example of the conformance adapter protocol (`protocol/conformance/ADAPTER-PROTOCOL.md`)
in about 125 lines of standard-library Python. It drives the clean-room Python references in
`protocol/conformance/reference-python/` (imported, never modified) and implements:

| op | class |
| --- | --- |
| `meta.hello` | handshake |
| `cycles.discover`, `cycles.canonical_ring`, `cycles.cycle_key` | CC-6a |
| `local.match` | CC-6b |

Every other operation answers `ADAPTER_UNSUPPORTED`, so a run over all suites reports those suites as
unsupported (exit status 1) while the two matching suites pass.

```sh
# from the repository root, with cr-conformance built (see ../../README.md)
cr-conformance run --adapter --class CC-6a --class CC-6b \
  -- python3 -B protocol/conformance/adapter-examples/python-reference/adapter.py
```

Set `CLASSRUPTED_ROOT` when the adapter is not run from inside the checkout. Tested with Python 3.13 only. The
Unicode tables are those of the Python build (`unicodedata` 15.1 there; the vectors pin Unicode 17.0,
CRP-LOC-027); the current vectors pass regardless.

To write an adapter for another implementation, copy `main()` and `respond()` from `adapter.py`: read a
line, dispatch on `op`, answer exactly one line with the same `id`, and keep standard output free of
anything else.
