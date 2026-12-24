//! Record rules and bounds of `classrupted_core::chain`. Placement, buffering, expiry and audit
//! are covered by the `chain-order` vectors in `classrupted-conformance`.
#![allow(clippy::unwrap_used)]

use classrupted_core::chain::{
    check_record_time, pending_tombstone_admissible, stub_retention_until_ms, supersedes,
    tombstone_effect, verify_chain, ChainKey, ChainLink, MonotonicClock, PendingTombstones,
    Receiver, RecordTimeError, RecordVersion, TombstoneEffect, TombstoneError, TombstoneStatement,
    MAX_CHAIN_SEQ, MIN_STUB_RETENTION_MS, RELAY_REMOVAL_TYPE, TOMBSTONE_TYPE,
};

fn key(stream: &str) -> ChainKey {
    ChainKey {
        author: "did:author".into(),
        signer_key: "did:device".into(),
        stream: stream.into(),
    }
}

const fn statement(envelope_type: &'static str) -> TombstoneStatement<'static> {
    TombstoneStatement {
        envelope_type,
        author: "did:author",
        signer_key: "did:author",
        signer_authorized: false,
        signer_is_relay: false,
    }
}

#[test]
fn only_an_author_signed_tombstone_deletes() {
    let own = statement(TOMBSTONE_TYPE);
    let run = |s: &TombstoneStatement<'_>, target| {
        tombstone_effect(s, target, Receiver::Vault, PendingTombstones::default())
    };
    assert_eq!(run(&own, Some("did:author")), Ok(TombstoneEffect::Delete));
    assert_eq!(run(&own, None), Ok(TombstoneEffect::PendingTarget));
    assert_eq!(
        run(&own, Some("did:other")),
        Err(TombstoneError::Unauthorized)
    );

    let undelegated = TombstoneStatement {
        signer_key: "did:device",
        ..own
    };
    assert_eq!(
        run(&undelegated, Some("did:author")),
        Err(TombstoneError::Unauthorized)
    );
    let delegated = TombstoneStatement {
        signer_authorized: true,
        ..undelegated
    };
    assert_eq!(
        run(&delegated, Some("did:author")),
        Ok(TombstoneEffect::Delete)
    );
    let relay = TombstoneStatement {
        signer_is_relay: true,
        ..own
    };
    assert_eq!(
        run(&relay, Some("did:author")),
        Err(TombstoneError::Unauthorized)
    );
}

#[test]
fn a_tombstone_for_an_unseen_target_is_refused_over_the_pending_cap() {
    let at = |issuer, tenant, target| {
        let pending = PendingTombstones { issuer, tenant };
        tombstone_effect(
            &statement(TOMBSTONE_TYPE),
            target,
            Receiver::PeerRelay,
            pending,
        )
    };
    assert_eq!(at(49, 999, None), Ok(TombstoneEffect::PendingTarget));
    assert_eq!(at(50, 0, None), Err(TombstoneError::PendingLimit));
    assert_eq!(at(0, 1_000, None), Err(TombstoneError::PendingLimit));
    assert_eq!(TombstoneError::PendingLimit.code(), "RATE_LIMITED");
    // A seen target is not held, so the cap does not apply.
    assert_eq!(
        at(50, 1_000, Some("did:author")),
        Ok(TombstoneEffect::Delete)
    );
}

#[test]
fn a_relay_removal_never_deletes() {
    let removal = TombstoneStatement {
        signer_is_relay: true,
        ..statement(RELAY_REMOVAL_TYPE)
    };
    for (receiver, effect) in [
        (Receiver::IssuingRelay, TombstoneEffect::RemoveFromIndex),
        (Receiver::PeerRelay, TombstoneEffect::Advisory),
        (Receiver::Vault, TombstoneEffect::Advisory),
    ] {
        assert_eq!(
            tombstone_effect(
                &removal,
                Some("did:author"),
                receiver,
                PendingTombstones::default()
            ),
            Ok(effect)
        );
    }
    assert_eq!(
        tombstone_effect(
            &statement(RELAY_REMOVAL_TYPE),
            None,
            Receiver::IssuingRelay,
            PendingTombstones::default()
        ),
        Err(TombstoneError::Unauthorized)
    );
    assert_eq!(
        tombstone_effect(
            &statement("classrup.x/v1"),
            None,
            Receiver::Vault,
            PendingTombstones::default()
        ),
        Err(TombstoneError::NotATombstone)
    );
}

#[test]
fn retention_time_window_and_supersession_boundaries() {
    assert_eq!(stub_retention_until_ms(1, None), 1 + MIN_STUB_RETENTION_MS);
    assert_eq!(stub_retention_until_ms(0, Some(u64::MAX)), i64::MAX);
    assert!(pending_tombstone_admissible(49, 999));
    assert!(!pending_tombstone_admissible(50, 0));
    assert!(!pending_tombstone_admissible(0, 1_000));

    assert_eq!(check_record_time(600_000, 0, None, false), Ok(()));
    assert_eq!(
        check_record_time(600_001, 0, None, true),
        Err(RecordTimeError::InFuture)
    );
    assert_eq!(check_record_time(0, 10, Some(10), false), Ok(()));
    assert_eq!(
        check_record_time(0, 11, Some(10), false),
        Err(RecordTimeError::TooOld)
    );
    assert_eq!(check_record_time(0, 11, Some(10), true), Ok(()));

    let (a, b) = (key("pub"), key("thr:x"));
    let v = |registry_version, chain, seq| RecordVersion {
        registry_version,
        chain,
        seq,
    };
    assert!(supersedes(&v(Some(2), &b, 1), &v(Some(1), &a, 9)));
    assert!(supersedes(&v(None, &a, 2), &v(None, &a, 1)));
    assert!(!supersedes(&v(None, &b, 9), &v(None, &a, 1)));
    assert!(!supersedes(&v(Some(2), &a, 2), &v(None, &a, 1)));
}

#[test]
fn links_are_validated_and_huge_seq_gaps_cost_nothing() {
    for (seq, prev) in [
        (0, None),
        (1, Some("p")),
        (2, None),
        (MAX_CHAIN_SEQ + 1, Some("p")),
    ] {
        let prev = prev.map(String::from);
        assert!(
            ChainLink::assume_verified("c", key("pub"), seq, prev).is_err(),
            "{seq}"
        );
    }
    let first = ChainLink::assume_verified("a", key("pub"), 1, None).unwrap();
    let last =
        ChainLink::assume_verified("z", key("pub"), MAX_CHAIN_SEQ, Some("y".into())).unwrap();
    let report = verify_chain(&[last, first]);
    assert_eq!(report.gaps, [(2, MAX_CHAIN_SEQ - 1)]);
    assert_eq!(report.segments.len(), 2);

    let mut clock = MonotonicClock::new(100);
    assert_eq!(clock.advance(50), 100);
    assert_eq!(clock.advance(150), 150);
}
