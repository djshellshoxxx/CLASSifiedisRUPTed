//! Record rules: tombstones (CRP-ENV-072, FED-9), the `createdAt` window and supersession
//! (CRP-ENV-073), following the specification (mod_records V08, V12, V17) and aligned with the
//! TypeScript relay inbox (`packages/federation/src/relay_sync/inbox/items.ts`).

use super::ChainKey;

/// Binding deletion statement.
pub const TOMBSTONE_TYPE: &str = "classrup.federation.tombstone/v1";
/// Advisory removal from one relay's index.
pub const RELAY_REMOVAL_TYPE: &str = "classrup.federation.relay_removal/v1";
/// Shortest time a tombstone stub is kept (180 days).
pub const MIN_STUB_RETENTION_MS: i64 = 180 * 86_400_000;
/// Tombstones held per issuer while their target is unseen.
pub const MAX_PENDING_TOMBSTONES_PER_ISSUER: usize = 50;
/// Tombstones held per tenant while their target is unseen.
pub const MAX_PENDING_TOMBSTONES_PER_TENANT: usize = 1_000;
/// How far in the future `createdAt` may lie (10 minutes).
pub const MAX_FUTURE_SKEW_MS: i64 = 600_000;

/// Who is applying a tombstone.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Receiver {
    /// The relay that signed the statement.
    IssuingRelay,
    /// Any other relay.
    PeerRelay,
    /// A user's vault, the author's included.
    Vault,
}

/// Tombstones already held whose target is unseen, for the statement's issuer and for its tenant.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct PendingTombstones {
    /// Held for this issuer.
    pub issuer: usize,
    /// Held in this tenant, over all issuers.
    pub tenant: usize,
}

/// The verified facts of a tombstone or relay removal.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TombstoneStatement<'a> {
    /// Envelope `type`.
    pub envelope_type: &'a str,
    /// Envelope `author`.
    pub author: &'a str,
    /// The `did:key` that signed.
    pub signer_key: &'a str,
    /// The caller established that `signer_key` may sign for `author` (CRP-ENV-074). Not needed
    /// when the two are equal.
    pub signer_authorized: bool,
    /// The signing key is a relay key.
    pub signer_is_relay: bool,
}

/// What a tombstone or relay removal does at this receiver.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TombstoneEffect {
    /// Binding: purge the content, keep the stub.
    Delete,
    /// The target is unseen: keep, and check the issuer when it arrives.
    PendingTarget,
    /// The issuing relay drops the item from its own index.
    RemoveFromIndex,
    /// Recorded for display or operator review; nothing is purged.
    Advisory,
}

impl TombstoneEffect {
    /// Stable slug.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Delete => "delete",
            Self::PendingTarget => "pending_target",
            Self::RemoveFromIndex => "remove_from_index",
            Self::Advisory => "advisory",
        }
    }
}

/// Why a statement has no effect.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TombstoneError {
    /// The `type` is neither a tombstone nor a relay removal.
    NotATombstone,
    /// `FEDERATION_TOMBSTONE_UNAUTHORIZED`: the signer may not remove this target.
    Unauthorized,
    /// `RATE_LIMITED`: the target is unseen and the issuer or tenant already holds as many
    /// pending tombstones as it may (mod_records V17).
    PendingLimit,
}

impl TombstoneError {
    /// The stable protocol error code.
    pub const fn code(self) -> &'static str {
        match self {
            Self::NotATombstone => "VALIDATION_FAILED",
            Self::Unauthorized => "FEDERATION_TOMBSTONE_UNAUTHORIZED",
            Self::PendingLimit => "RATE_LIMITED",
        }
    }
}

/// Decides the effect of a verified statement. `target_author` is the `author` of the stored
/// target, `None` if the target has not been seen. `pending` counts the tombstones already held
/// for unseen targets; it matters only when this one would be held too, and a statement over the
/// cap is refused instead.
///
/// Only an author-signed tombstone ever deletes. A relay key can never delete, whatever it claims.
pub fn tombstone_effect(
    statement: &TombstoneStatement<'_>,
    target_author: Option<&str>,
    receiver: Receiver,
    pending: PendingTombstones,
) -> Result<TombstoneEffect, TombstoneError> {
    match statement.envelope_type {
        TOMBSTONE_TYPE => {
            let signed_by_author =
                statement.signer_key == statement.author || statement.signer_authorized;
            if statement.signer_is_relay || !signed_by_author {
                return Err(TombstoneError::Unauthorized);
            }
            match target_author {
                None if pending_tombstone_admissible(pending.issuer, pending.tenant) => {
                    Ok(TombstoneEffect::PendingTarget)
                }
                None => Err(TombstoneError::PendingLimit),
                Some(a) if a == statement.author => Ok(TombstoneEffect::Delete),
                Some(_) => Err(TombstoneError::Unauthorized),
            }
        }
        RELAY_REMOVAL_TYPE if !statement.signer_is_relay => Err(TombstoneError::Unauthorized),
        RELAY_REMOVAL_TYPE => Ok(match receiver {
            Receiver::IssuingRelay => TombstoneEffect::RemoveFromIndex,
            Receiver::PeerRelay | Receiver::Vault => TombstoneEffect::Advisory,
        }),
        _ => Err(TombstoneError::NotATombstone),
    }
}

/// When a stub may be discarded: `max(180 days, target maxAge)` after it was applied.
pub fn stub_retention_until_ms(applied_at_ms: i64, target_max_age_ms: Option<u64>) -> i64 {
    let max_age = target_max_age_ms.map_or(0, |m| i64::try_from(m).unwrap_or(i64::MAX));
    applied_at_ms.saturating_add(max_age.max(MIN_STUB_RETENTION_MS))
}

/// Whether one more tombstone with an unseen target may be held, given the current counts.
pub const fn pending_tombstone_admissible(issuer_pending: usize, tenant_pending: usize) -> bool {
    issuer_pending < MAX_PENDING_TOMBSTONES_PER_ISSUER
        && tenant_pending < MAX_PENDING_TOMBSTONES_PER_TENANT
}

/// `FEDERATION_RECORD_TIME_INVALID`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RecordTimeError {
    /// More than 10 minutes ahead of the clock.
    InFuture,
    /// Older than the type's `maxAge`. A predecessor failing only this is still a continuity stub.
    TooOld,
}

impl RecordTimeError {
    /// Stable slug.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::InFuture => "in_future",
            Self::TooOld => "too_old",
        }
    }
}

/// Checks `createdAt` against the injected clock and the registry `maxAge` of the type (`None`:
/// no age limit). The owner's own vault import or restore is exempt from the age limit.
pub fn check_record_time(
    created_at_ms: i64,
    now_ms: i64,
    max_age_ms: Option<u64>,
    own_import: bool,
) -> Result<(), RecordTimeError> {
    if created_at_ms.saturating_sub(now_ms) > MAX_FUTURE_SKEW_MS {
        return Err(RecordTimeError::InFuture);
    }
    let age = u64::try_from(now_ms.saturating_sub(created_at_ms)).unwrap_or(0);
    if !own_import && max_age_ms.is_some_and(|max| age > max) {
        return Err(RecordTimeError::TooOld);
    }
    Ok(())
}

/// The ordering facts of one version of a record.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RecordVersion<'a> {
    /// The type's registry version member (for example `listingRevision`).
    pub registry_version: Option<u64>,
    /// Chain of the envelope.
    pub chain: &'a ChainKey,
    /// `seq` of the envelope.
    pub seq: u64,
}

/// Whether `newer` supersedes `older`, two versions of one record of one author: by registry
/// version, otherwise by `seq` within one chain. `createdAt` never decides, nor does `seq` across
/// chains.
pub fn supersedes(newer: &RecordVersion<'_>, older: &RecordVersion<'_>) -> bool {
    match (newer.registry_version, older.registry_version) {
        (Some(n), Some(o)) => n > o,
        (None, None) => newer.chain == older.chain && newer.seq > older.seq,
        _ => false,
    }
}
