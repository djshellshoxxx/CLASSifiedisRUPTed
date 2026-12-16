#!/usr/bin/env python3
"""Cargo test runner for `wasm32-wasip1` using the `wasmtime` Python package (pip install wasmtime).

Why: executes the portable crates' tests on a 32-bit-pointer, non-x86 target with an engine independent
of V8. Node's WASI runner (wasi-runner.mjs) is kept too, but Node 22.23.5 segfaulted in this project's
sandbox on the debug build of classrupted-matching/tests/cycle_vectors.rs (wasmtime and the Node
release build both pass), so wasmtime is the reference runner.

  CARGO_TARGET_WASM32_WASIP1_RUNNER="python3 protocol/tools/wasi-runner-wasmtime.py" \
    cargo test --target wasm32-wasip1 -p classrupted-matching

The repository root is preopened at its own absolute path (tests load vectors via CARGO_MANIFEST_DIR).
"""
import sys
from wasmtime import Engine, Store, Module, Linker, WasiConfig
wasm, *args = sys.argv[1:]
import os
repo = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
eng = Engine()
store = Store(eng)
wc = WasiConfig()
wc.argv = [wasm] + args
wc.inherit_stdout(); wc.inherit_stderr(); wc.inherit_env()
wc.preopen_dir(repo, repo)
store.set_wasi(wc)
linker = Linker(eng)
linker.define_wasi()
mod = Module.from_file(eng, wasm)
inst = linker.instantiate(store, mod)
try:
    inst.exports(store)["_start"](store)
except Exception as e:
    msg = str(e)
    if "exit status 0" in msg:
        sys.exit(0)
    print("TRAP/EXIT:", msg[:300]); sys.exit(1)
