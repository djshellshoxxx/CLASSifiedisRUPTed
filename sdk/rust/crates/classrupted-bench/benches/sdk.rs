//! Criterion benches for the ClassRupted Rust SDK. Run from `sdk/rust`:
//! `cargo bench -p classrupted-bench` (see `docs/BENCHMARKS.md`). Every input comes from
//! `classrupted_bench` fixtures (vector-derived, synthetic) and is checked against a known answer
//! before it is timed.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    missing_docs,
    reason = "bench harness: a failed setup assertion must abort the run"
)]

use classrupted_bench::{
    complete_digraph, dense_circulant, golden_envelope_bytes, golden_envelope_value, golden_now_ms,
    golden_root_signer, lcg_edges, local_match_fixture, local_match_unicode_adversarial_fixture,
    payload_json, request_fixture, tiny_ring, FreshNonces, KNOWN_INPUT_HASH, MATCH_NOW_MS,
};
use classrupted_codec::{
    base64url, canonicalize_bytes, parse_strict, parse_strict_bytes, CanonOptions, ParseOptions,
};
use classrupted_core::request::{
    sign_request, verify_request, Request, SignRequestOptions, VerifyRequestOptions,
};
use classrupted_core::{
    sign_envelope, signing_bytes, verify_envelope_bytes, Envelope, EnvelopeDraft, Profile,
    SignOptions, VerifyOptions,
};
use classrupted_crypto::ed25519::{verify_strict, Ed25519Verifier};
use classrupted_crypto::{did_from_public_key, sha256, Signer};
use classrupted_matching::cycle::{
    discover_cycles, FixedClock, MatchLimits, MatchOptions, Truncation,
};
use classrupted_matching::local::{match_local_candidates_value, NeverCancelled, UnicodeNfc};
use classrupted_parser_api::{
    registry, ParseLimits, ParseRequest, Registry, StoppedClock, SyntheticParser,
};
use classrupted_types::Limits;
use criterion::{criterion_group, criterion_main, Criterion, Throughput};
use std::hint::black_box;

fn bench_sha256(c: &mut Criterion) {
    let mut g = c.benchmark_group("sha256");
    for (name, len) in [("1KiB", 1024_usize), ("64KiB", 64 * 1024)] {
        let data = vec![0xa5_u8; len];
        g.throughput(Throughput::Bytes(len as u64));
        g.bench_function(name, |b| b.iter(|| sha256(black_box(&data))));
    }
    g.finish();
}

fn bench_codec(c: &mut Criterion) {
    let mut g = c.benchmark_group("codec");
    let limits = Limits::PROTOCOL_DEFAULT;
    let envelope = golden_envelope_bytes("rootSigned");
    let envelope_value = golden_envelope_value();
    let envelope_opts = ParseOptions::from_limits(&limits);
    let canon_opts = CanonOptions {
        max_bytes: Some(limits.max_envelope_bytes),
        ..CanonOptions::default()
    };
    g.throughput(Throughput::Bytes(envelope.len() as u64));
    g.bench_function("parse_strict/envelope_typical", |b| {
        b.iter(|| parse_strict_bytes(black_box(&envelope), &envelope_opts).unwrap())
    });
    g.bench_function("canonicalize/envelope_typical", |b| {
        b.iter(|| canonicalize_bytes(black_box(&envelope_value), &canon_opts).unwrap())
    });
    g.bench_function("parse_strict+canonicalize/envelope_typical", |b| {
        b.iter(|| {
            let v = parse_strict_bytes(black_box(&envelope), &envelope_opts).unwrap();
            canonicalize_bytes(&v, &canon_opts).unwrap()
        })
    });

    let payload = payload_json(256 * 1024);
    let payload_value = parse_strict(&payload, &ParseOptions::default()).unwrap();
    let payload_canon = canonicalize_bytes(&payload_value, &CanonOptions::default()).unwrap();
    g.throughput(Throughput::Bytes(payload.len() as u64));
    g.bench_function("parse_strict/payload_256KiB", |b| {
        b.iter(|| parse_strict(black_box(&payload), &ParseOptions::default()).unwrap())
    });
    g.throughput(Throughput::Bytes(payload_canon.len() as u64));
    g.bench_function("canonicalize/payload_256KiB", |b| {
        b.iter(|| canonicalize_bytes(black_box(&payload_value), &CanonOptions::default()).unwrap())
    });
    g.throughput(Throughput::Bytes(payload.len() as u64));
    g.bench_function("parse_strict+canonicalize/payload_256KiB", |b| {
        b.iter(|| {
            let v = parse_strict(black_box(&payload), &ParseOptions::default()).unwrap();
            canonicalize_bytes(&v, &CanonOptions::default()).unwrap()
        })
    });
    g.finish();
}

fn bench_base64url(c: &mut Criterion) {
    let mut g = c.benchmark_group("base64url");
    for (name, len) in [("64B", 64_usize), ("1KiB", 1024)] {
        let data: Vec<u8> = (0..len).map(|i| (i * 31 % 251) as u8).collect();
        let text = base64url::encode(&data);
        g.throughput(Throughput::Bytes(len as u64));
        g.bench_function(format!("encode/{name}"), |b| {
            b.iter(|| base64url::encode(black_box(&data)))
        });
        g.bench_function(format!("decode/{name}"), |b| {
            b.iter(|| base64url::decode(black_box(&text), len).unwrap())
        });
    }
    g.finish();
}

fn bench_ed25519(c: &mut Criterion) {
    let mut g = c.benchmark_group("ed25519");
    let bytes = golden_envelope_bytes("rootSigned");
    let opts = VerifyOptions::new(golden_now_ms());
    let envelope = Envelope::parse_bytes(&bytes, &opts).unwrap();
    let message = signing_bytes(&envelope, &opts.limits).unwrap();
    let signature = base64url::decode(envelope.sig().unwrap(), 64).unwrap();
    let key = classrupted_crypto::public_key_from_did(envelope.author().unwrap()).unwrap();
    assert!(verify_strict(&signature, &message, key.as_bytes()).is_ok());
    g.bench_function("verify_strict/golden_envelope", |b| {
        b.iter(|| {
            verify_strict(black_box(&signature), black_box(&message), key.as_bytes()).unwrap()
        })
    });
    g.finish();
}

fn bench_envelope(c: &mut Criterion) {
    let mut g = c.benchmark_group("envelope");
    let bytes = golden_envelope_bytes("rootSigned");
    g.throughput(Throughput::Bytes(bytes.len() as u64));
    for (name, profile) in [("compat", Profile::Compat), ("portable", Profile::Portable)] {
        let opts = VerifyOptions::new(golden_now_ms()).profile(profile);
        assert!(verify_envelope_bytes(&bytes, &opts, &Ed25519Verifier).is_ok());
        g.bench_function(format!("verify_end_to_end/{name}"), |b| {
            b.iter(|| verify_envelope_bytes(black_box(&bytes), &opts, &Ed25519Verifier).unwrap())
        });
    }
    g.finish();

    // Separate group: no byte throughput for signing (the unit is one signature).
    let mut g = c.benchmark_group("envelope_sign");
    let signer = golden_root_signer();
    let author = did_from_public_key(&signer.public_key());
    let payload = parse_strict(
        "{\"listingId\":\"0192f3a4-5b6c-7d8e-9f01-23456789abcd\",\"title\":\"Vintage Bike\",\"amountMinor\":\"4500\",\"currency\":\"EUR\"}",
        &ParseOptions::default(),
    )
    .unwrap();
    let draft = EnvelopeDraft::new(
        "classrup.bazaar.listing/v1",
        author,
        "2026-11-04T10:00:00.000Z",
        1,
        payload,
    );
    let sign_opts = SignOptions::new().profile(Profile::Portable);
    g.bench_function("ed25519_portable", |b| {
        b.iter(|| sign_envelope(black_box(&draft), &signer, None, &sign_opts).unwrap())
    });
    g.finish();
}

fn bench_request(c: &mut Criterion) {
    let mut g = c.benchmark_group("request_rfc9421");
    let f = request_fixture();
    let headers: Vec<(&str, &str)> = f
        .headers
        .iter()
        .map(|(k, v)| (k.as_str(), v.as_str()))
        .collect();
    let req = Request::new(&f.method, &f.target_uri)
        .headers(&headers)
        .body(&f.body);
    let resolver = f.resolver();
    let options = VerifyRequestOptions::new();
    assert!(verify_request(
        &req,
        &resolver,
        &mut FreshNonces,
        f.now_ms,
        &options,
        &Ed25519Verifier
    )
    .is_ok());
    g.bench_function("verify/golden_device_request", |b| {
        b.iter(|| {
            verify_request(
                black_box(&req),
                &resolver,
                &mut FreshNonces,
                f.now_ms,
                &options,
                &Ed25519Verifier,
            )
            .unwrap()
        })
    });
    let seed = classrupted_bench::seed_from_hex(
        "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f",
    );
    let signer = classrupted_crypto::ed25519::Ed25519Signer::from_seed(&seed);
    let unsigned = Request::new(&f.method, &f.target_uri).body(&f.body);
    g.bench_function("sign/golden_device_request", |b| {
        b.iter(|| {
            sign_request(
                black_box(&unsigned),
                &signer,
                &f.keyid,
                &f.nonce,
                f.now_ms,
                &SignRequestOptions::new(),
            )
            .unwrap()
        })
    });
    g.finish();
}

fn bench_matching(c: &mut Criterion) {
    let mut g = c.benchmark_group("matching");
    let limits = MatchLimits::PROTOCOL_DEFAULT;
    let options = MatchOptions {
        lmax: Some(5),
        ..MatchOptions::new(MATCH_NOW_MS)
    };

    let big = lcg_edges(1000, 5000, 42);
    let known = discover_cycles(&big, &options, &limits, &mut FixedClock(0.0)).unwrap();
    assert_eq!(known.input_hash, KNOWN_INPUT_HASH, "README known answer");
    assert_eq!(known.stats.truncated, Truncation::Expansions);
    g.sample_size(20);
    g.bench_function("discover_cycles/lcg_1000n_5000e_lmax5_seed42", |b| {
        b.iter(|| {
            discover_cycles(black_box(&big), &options, &limits, &mut FixedClock(0.0)).unwrap()
        })
    });
    g.sample_size(100);

    let tiny = tiny_ring();
    g.bench_function("discover_cycles/tiny_3_ring", |b| {
        b.iter(|| {
            discover_cycles(black_box(&tiny), &options, &limits, &mut FixedClock(0.0)).unwrap()
        })
    });
    let dense = dense_circulant(24, 8);
    g.sample_size(20);
    g.bench_function("discover_cycles/dense_circulant_24n_192e_lmax5", |b| {
        b.iter(|| {
            discover_cycles(black_box(&dense), &options, &limits, &mut FixedClock(0.0)).unwrap()
        })
    });
    g.sample_size(100);

    let (criteria, candidates, local_options) = local_match_fixture(128);
    let found = match_local_candidates_value(
        &criteria,
        &candidates,
        &local_options,
        &NeverCancelled,
        &UnicodeNfc,
    )
    .unwrap();
    assert_eq!(found.len(), 64);
    g.bench_function("local_match/128_rows", |b| {
        b.iter(|| {
            match_local_candidates_value(
                black_box(&criteria),
                &candidates,
                &local_options,
                &NeverCancelled,
                &UnicodeNfc,
            )
            .unwrap()
        })
    });

    let cap_edges = lcg_edges(2000, 20_000, 99);
    let cap_known = discover_cycles(&cap_edges, &options, &limits, &mut FixedClock(0.0)).unwrap();
    assert_eq!(cap_known.stats.nodes, 2000);
    assert_eq!(cap_known.stats.edges, 20_000);
    g.sample_size(20);
    g.bench_function("discover_cycles/large_2000n_20000e_lmax5", |b| {
        b.iter(|| {
            discover_cycles(
                black_box(&cap_edges),
                &options,
                &limits,
                &mut FixedClock(0.0),
            )
            .unwrap()
        })
    });

    let dense_cap = complete_digraph(12);
    let dense_cap_opts = MatchOptions {
        lmax: Some(8),
        ..MatchOptions::new(MATCH_NOW_MS)
    };
    let dense_known =
        discover_cycles(&dense_cap, &dense_cap_opts, &limits, &mut FixedClock(0.0)).unwrap();
    assert_eq!(dense_known.stats.cycles_found, 500);
    assert_eq!(dense_known.stats.truncated, Truncation::Results);
    g.bench_function("discover_cycles/dense_results_cap_500", |b| {
        b.iter(|| {
            discover_cycles(
                black_box(&dense_cap),
                &dense_cap_opts,
                &limits,
                &mut FixedClock(0.0),
            )
            .unwrap()
        })
    });

    let (adv_criteria, adv_candidates, adv_options) = local_match_unicode_adversarial_fixture(128);
    let adv_found = match_local_candidates_value(
        &adv_criteria,
        &adv_candidates,
        &adv_options,
        &NeverCancelled,
        &UnicodeNfc,
    )
    .unwrap();
    assert_eq!(adv_found.len(), 128);
    g.bench_function("local_match/128_rows_unicode_adversarial", |b| {
        b.iter(|| {
            match_local_candidates_value(
                black_box(&adv_criteria),
                &adv_candidates,
                &adv_options,
                &NeverCancelled,
                &UnicodeNfc,
            )
            .unwrap()
        })
    });
    g.finish();
}

fn bench_parser_api(c: &mut Criterion) {
    let mut g = c.benchmark_group("parser_api");
    let parsers = registry().with(SyntheticParser::new());
    let input = vec![b'x'; 64 * 1024];
    let limits = ParseLimits::PROTOCOL_DEFAULT;
    let digest = |b: &[u8]| sha256(b);
    g.throughput(Throughput::Bytes(input.len() as u64));
    g.bench_function("run_parser/synthetic_64KiB", |b| {
        b.iter(|| {
            parsers
                .parse(
                    "synthetic",
                    &ParseRequest::new(black_box(&input)),
                    &limits,
                    &mut StoppedClock,
                    &digest,
                )
                .unwrap()
        })
    });
    g.finish();
}

criterion_group!(
    benches,
    bench_sha256,
    bench_codec,
    bench_base64url,
    bench_ed25519,
    bench_envelope,
    bench_request,
    bench_matching,
    bench_parser_api
);
criterion_main!(benches);
