//! Verification and signing policy: limits, the injected clock, and the `compat` / `portable`
//! profile switch.

use alloc::string::String;
use alloc::vec::Vec;
use classrupted_codec::BomPolicy;
use classrupted_types::Limits;

/// Which rule set the envelope layer applies where the canonical TypeScript behaviour and the
/// specification's strict reading differ (CR-PROTO-0003 section 11).
///
/// | Rule | `Compat` (default; what TS accepts) | `Portable` (spec-strict) |
/// |---|---|---|
/// | KD-01 leading UTF-8 BOM on the byte path | stripped, parsed | rejected, reason `bom` |
/// | KD-07 `createdAt` | ES5 ISO profile ([`crate::created_at::parse_compat`]) | RFC 3339 ([`crate::created_at::parse_portable`]) |
/// | KD-08 `seq` | any integer-valued number >= 1 | integer in `1..=2^53-1` |
/// | KD-10 signing with a key that is not the named key | not checked | rejected at signing |
///
/// Everything else (the VS01..VS12 order, the error codes, the limits, strict Ed25519) is identical
/// in both profiles. An envelope accepted by `Portable` is accepted by `Compat`; the converse does
/// not hold. Producers that interoperate with other implementations should sign under `Portable`.
///
/// # Which profile to choose
///
/// **New integrators SHOULD choose [`Profile::Portable`]** and set it explicitly on every
/// [`VerifyOptions`] and [`SignOptions`]. `Compat` is the *default* only because the first
/// consumer of this crate is the legacy TypeScript application, whose verifier it must agree with
/// byte for byte (KD-01, OD-10); it exists for that parity and for nothing else. In particular
/// `Compat` accepts a leading UTF-8 byte-order mark in front of an envelope
/// (CRP-SER-002 says a verifier MUST reject it): two different byte strings (with and without the
/// BOM) then verify to the same `cid`, which matters to any system that hashes, stores or
/// de-duplicates the *received bytes*. `Portable` rejects it with reason `bom`. A deployment that
/// has to read envelopes written by the TS application chooses `Compat` on its own initiative and
/// should de-duplicate by `cid`, never by raw bytes.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
#[non_exhaustive]
pub enum Profile {
    /// TS-compatible behaviour (the default, for parity with the legacy TypeScript application;
    /// new integrators SHOULD use [`Profile::Portable`] instead). Accepts a leading UTF-8 BOM.
    #[default]
    Compat,
    /// Spec-strict behaviour. Recommended for every new integration.
    Portable,
}

impl Profile {
    pub(crate) const fn bom_policy(self) -> BomPolicy {
        match self {
            Profile::Compat => BomPolicy::Strip,
            Profile::Portable => BomPolicy::Reject,
        }
    }

    /// Largest `seq` the profile accepts (`None` = unbounded integer-valued numbers).
    pub(crate) const fn max_seq(self) -> Option<f64> {
        match self {
            Profile::Compat => None,
            Profile::Portable => Some(MAX_SAFE_INTEGER),
        }
    }

    pub(crate) fn parse_created_at(self, s: &str) -> Option<i64> {
        match self {
            Profile::Compat => crate::created_at::parse_compat(s),
            Profile::Portable => crate::created_at::parse_portable(s),
        }
    }
}

/// `2^53 - 1`, the largest integer a JSON number carries exactly in IEEE 754 binary64.
pub const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

/// Whether the verifier measures `createdAt` against the injected clock.
///
/// The signature layer never rejects an envelope for its timestamp (CRP-ENV-005, CRP-SEC-033);
/// "too far in the future" or "too old" is a record-layer decision. `ReportSkew` therefore only
/// *reports* the distance in [`crate::VerifiedEnvelope::created_at`]; it never fails
/// verification.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
#[non_exhaustive]
pub enum CreatedAtCheck {
    /// Do not consult the clock (default). The result reports `NotChecked`.
    #[default]
    Off,
    /// Report whether `|createdAt - now|` is within `max_skew_ms`.
    ReportSkew {
        /// Allowed distance in milliseconds.
        max_skew_ms: u64,
    },
}

/// Options for [`crate::verify_envelope_bytes`] and friends.
///
/// `now_ms` is the injected clock (milliseconds since the Unix epoch); the library never reads
/// system time.
#[derive(Clone, Debug)]
#[non_exhaustive]
pub struct VerifyOptions {
    /// Size, depth and `ext` limits; defaults to [`Limits::PROTOCOL_DEFAULT`]. Do not raise them
    /// for envelopes from untrusted peers (CRP-LIM-008).
    pub limits: Limits,
    /// Policy switch; defaults to [`Profile::Compat`] (legacy-TS parity); new integrators SHOULD
    /// set [`Profile::Portable`].
    pub profile: Profile,
    /// Injected clock, milliseconds since the Unix epoch.
    pub now_ms: i64,
    /// `ext` members the caller understands, for `ext.crit` (default: none).
    pub understood_ext: Vec<String>,
    /// Whether to report `createdAt` skew (default: off).
    pub created_at_check: CreatedAtCheck,
    /// When `true`, validate `author` and `ext.signerKey` `did:key` values against the strict
    /// Ed25519 point rules (canonical encoding, on-curve, non-small-order, torsion-free) at
    /// VS06/VS07 using [`classrupted_crypto::public_key_from_did_strict`] (N1 / IR-010).
    ///
    /// Defaults to `false` to preserve compatibility with the committed differential test vectors
    /// (which expect invalid-key `author` envelopes to fail at VS12 with `FED_SIGNATURE_INVALID`).
    /// New integrators that accept delegated `ext.signerKey` envelopes SHOULD enable this so a
    /// weak or non-canonical `author` DID is rejected at VS06 even when `ext.signerKey` is valid.
    #[cfg(feature = "ed25519")]
    pub strict_did_keys: bool,
}

impl VerifyOptions {
    /// Default limits, `Compat`, no understood `ext` members, no skew reporting.
    pub fn new(now_ms: i64) -> Self {
        Self {
            limits: Limits::PROTOCOL_DEFAULT,
            profile: Profile::Compat,
            now_ms,
            understood_ext: Vec::new(),
            created_at_check: CreatedAtCheck::Off,
            #[cfg(feature = "ed25519")]
            strict_did_keys: false,
        }
    }

    /// Sets the [`Profile`].
    #[must_use]
    pub fn profile(mut self, profile: Profile) -> Self {
        self.profile = profile;
        self
    }

    /// Sets the limits.
    #[must_use]
    pub fn limits(mut self, limits: Limits) -> Self {
        self.limits = limits;
        self
    }

    /// Sets the `ext` members this caller understands (the `crit` allow-list).
    #[must_use]
    pub fn understood_ext<I, S>(mut self, names: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        self.understood_ext = names.into_iter().map(Into::into).collect();
        self
    }

    /// Sets the `createdAt` skew reporting mode.
    #[must_use]
    pub fn created_at_check(mut self, check: CreatedAtCheck) -> Self {
        self.created_at_check = check;
        self
    }

    /// Enables or disables strict Ed25519 curve-point validation on `author` and `ext.signerKey`
    /// DIDs at VS06/VS07 (N1 / IR-010).
    #[cfg(feature = "ed25519")]
    #[must_use]
    pub fn strict_did_keys(mut self, strict: bool) -> Self {
        self.strict_did_keys = strict;
        self
    }

    pub(crate) fn decode_did(
        &self,
        did: &str,
    ) -> Result<classrupted_crypto::PublicKey, classrupted_crypto::CryptoError> {
        #[cfg(feature = "ed25519")]
        if self.strict_did_keys {
            return classrupted_crypto::public_key_from_did_strict(did);
        }
        classrupted_crypto::public_key_from_did(did)
    }
}

/// Options for [`crate::sign_envelope`].
#[derive(Clone, Copy, Debug, Default)]
#[non_exhaustive]
pub struct SignOptions {
    /// Size, depth and `ext` limits.
    pub limits: Limits,
    /// Policy switch; defaults to [`Profile::Compat`] (legacy-TS parity); new integrators SHOULD
    /// set [`Profile::Portable`].
    pub profile: Profile,
    /// When `true`, validate `draft.author`, `signer_key`, and any `ext.signerKey` against the
    /// strict Ed25519 point rules via [`classrupted_crypto::public_key_from_did_strict`] before
    /// signing (N1 / IR-010). Defaults to `false`.
    #[cfg(feature = "ed25519")]
    pub strict_did_keys: bool,
}

impl SignOptions {
    /// Default limits and `Compat`.
    pub fn new() -> Self {
        Self::default()
    }

    /// Sets the [`Profile`].
    #[must_use]
    pub fn profile(mut self, profile: Profile) -> Self {
        self.profile = profile;
        self
    }

    /// Sets the limits.
    #[must_use]
    pub fn limits(mut self, limits: Limits) -> Self {
        self.limits = limits;
        self
    }

    /// Enables or disables strict Ed25519 curve-point validation on `author` and `signerKey` DIDs
    /// before signing (N1 / IR-010).
    #[cfg(feature = "ed25519")]
    #[must_use]
    pub fn strict_did_keys(mut self, strict: bool) -> Self {
        self.strict_did_keys = strict;
        self
    }

    pub(crate) fn decode_did(
        &self,
        did: &str,
    ) -> Result<classrupted_crypto::PublicKey, classrupted_crypto::CryptoError> {
        #[cfg(feature = "ed25519")]
        if self.strict_did_keys {
            return classrupted_crypto::public_key_from_did_strict(did);
        }
        classrupted_crypto::public_key_from_did(did)
    }
}
