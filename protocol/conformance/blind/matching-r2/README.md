# Blind round 2: cycle-matching vectors (B2-topology)

A spec-only Python engine for CR-PROTO-0004 sections 11 and 15 (the large-graph vectors), written to test whether the *updated* specification text can reproduce `protocol/test-vectors/matching/cycle-discovery.json` without any generator source. Gaps found and the text proposals are in [`SPEC-GAPS.md`](SPEC-GAPS.md) (SG-R2-01..08); the specification worker applied the text fixes to CR-PROTO-0004, the vector-coverage gaps (SG-R2-05, SG-R2-08) are open.

Run (standard library only, about 5 s): `python3 -B -I run_vectors.py` (the full engine over all 804 cases and the `inputHash`/`cycleKey` stages), `python3 -B -I spec_claims.py` (46 worked examples of the spec text, no vector file), `python3 -B -I probe_pinning.py` (which wrong readings the committed vectors cannot detect). Expected today: 804/804, 46/46, informational.

Honest note: this is **not a pure blind result**. The vector file was opened as data before the loader was written (top-level keys, `source`, case 0) and, after the first run (789/804, all 15 failures were the topology cases), the `edges` objects of the 15 topology cases were printed (SG-R2-01: `topology` is an object with a `kind` member). One loader change followed; the engine was not edited. The text alone got to 789/804.
