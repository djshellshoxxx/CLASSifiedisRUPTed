//! The closed vocabularies of a report.

use core::fmt;

macro_rules! codes {
    ($(#[$em:meta])* $name:ident { $( $(#[$m:meta])* $variant:ident => $s:literal ),+ $(,)? }) => {
        $(#[$em])*
        #[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
        pub enum $name {
            $( $(#[$m])* $variant, )+
        }

        impl $name {
            /// Every variant.
            pub const ALL: &'static [$name] = &[ $( $name::$variant, )+ ];

            /// The string used in reports.
            pub const fn as_str(self) -> &'static str {
                match self { $( $name::$variant => $s, )+ }
            }
        }

        impl fmt::Display for $name {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str(self.as_str())
            }
        }
    };
}

codes! {
    /// The outcome of a verification.
    Verdict {
        /// Everything checked out and every record is vouched for by a pinned key.
        Verified => "verified",
        /// Hashes and links agree, but nothing pinned vouches for all records. Not a success.
        ConsistentOnly => "consistent_only",
        /// Verification failed. Nothing may be relied on.
        Failed => "failed",
    }
}

codes! {
    /// What the outcome is worth. See the trust model in `docs/protocol/AUDIT_EVIDENCE.md`.
    Assurance {
        /// Nothing may be relied on.
        None => "none",
        /// Hashes and links agree. Anyone who can write the file can produce this.
        SelfConsistent => "self_consistent",
        /// A pinned key signed checkpoints covering the records. An operator holding that key can
        /// still rewrite the whole history and sign it again.
        SignedCheckpoints => "signed_checkpoints",
        /// The history also matches a checkpoint the verifier kept. Rewriting records up to
        /// [`crate::Report::externally_anchored_through`] is detected.
        ExternallyAnchored => "externally_anchored",
    }
}

codes! {
    /// What kind of input was verified.
    EvidenceFormat {
        /// An evidence container.
        AuditEvidenceV1 => "audit_evidence/v1",
        /// A bare list of entries.
        LegacyEntries => "legacy_entries",
    }
}

codes! {
    /// Why a verification failed. The first failure ends verification.
    #[non_exhaustive]
    FailureCode {
        /// The input has no bytes.
        EvidenceEmpty => "evidence_empty",
        /// Missing final LF, a CR, a blank line or a byte-order mark.
        LineFramingInvalid => "line_framing_invalid",
        /// A line is longer than the limit.
        LineTooLong => "line_too_long",
        /// More lines than the limit.
        LineLimitExceeded => "line_limit_exceeded",
        /// A line is not strict JSON in UTF-8.
        LineJsonInvalid => "line_json_invalid",
        /// The manifest announces a format this verifier does not know.
        EvidenceVersionUnsupported => "evidence_version_unsupported",
        /// A line has a missing, unknown, mistyped or out-of-range member.
        LineShapeInvalid => "line_shape_invalid",
        /// Line 1 is not the manifest, or a manifest or checkpoint is out of place.
        LineOrderInvalid => "line_order_invalid",
        /// The bytes after the manifest are not the ones it describes.
        BodyDigestMismatch => "body_digest_mismatch",
        /// The manifest's counts, range or head hash disagree with the lines.
        ManifestCountMismatch => "manifest_count_mismatch",
        /// The policy pins exporters, but the manifest carries no signature.
        ExporterSignatureMissing => "exporter_signature_missing",
        /// The manifest is signed by a key the policy does not list.
        ExporterUntrusted => "exporter_untrusted",
        /// The manifest signature does not verify.
        ManifestSignatureInvalid => "manifest_signature_invalid",
        /// A `seq` is missing between two records.
        SequenceGap => "sequence_gap",
        /// A `seq` is repeated or goes backwards.
        DuplicateOrOutOfOrderSeq => "duplicate_or_out_of_order_seq",
        /// A record does not link to the one before it.
        PrevHashMismatch => "prev_hash_mismatch",
        /// The content of an entry does not have the stated hash.
        EntryHashMismatch => "entry_hash_mismatch",
        /// A checkpoint ends before it starts.
        InvalidAnchorRange => "invalid_anchor_range",
        /// A checkpoint does not link to the one before it.
        AnchorChainMismatch => "anchor_chain_mismatch",
        /// The first checkpoint starts after the first record.
        AnchorPrefixMissing => "anchor_prefix_missing",
        /// Two checkpoints end at the same record.
        AnchorDuplicate => "anchor_duplicate",
        /// Two checkpoints do not cover adjacent ranges.
        AnchorSequenceGap => "anchor_sequence_gap",
        /// A checkpoint is signed by a key the policy does not list.
        AnchorSignerUntrusted => "anchor_signer_untrusted",
        /// The signer is revoked and the checkpoint is not one the verifier already held.
        AnchorSignerRevoked => "anchor_signer_revoked",
        /// The publication time is needed for a check but is not a valid time.
        AnchorTimeInvalid => "anchor_time_invalid",
        /// Published before the signer became active.
        AnchorSignerNotActive => "anchor_signer_not_active",
        /// Published after the signer was retired, beyond the grace period.
        AnchorSignerRetired => "anchor_signer_retired",
        /// An older key signed a checkpoint dated before the one of its successor.
        AnchorSignerRegressed => "anchor_signer_regressed",
        /// A checkpoint signature does not verify.
        AnchorSignatureInvalid => "anchor_signature_invalid",
        /// The log ends before a signed checkpoint does.
        TailTruncatedBeforeAnchor => "tail_truncated_before_anchor",
        /// The record a checkpoint ends at has another hash.
        AnchorRootMismatch => "anchor_root_mismatch",
        /// The stated purge boundary is impossible, moves backwards or contradicts the records.
        PurgeBoundaryInvalid => "purge_boundary_invalid",
        /// A held checkpoint is not validly signed by a pinned signer.
        HeldCheckpointInvalid => "held_checkpoint_invalid",
        /// The log is shorter than a checkpoint the verifier already held.
        RollbackDetected => "rollback_detected",
        /// A record differs from the one a held checkpoint committed to.
        HistoryRewritten => "history_rewritten",
    }
}

codes! {
    /// Something the verification could not establish. Declared in the order of the strings, so
    /// the derived `Ord` is the order a report uses.
    #[non_exhaustive]
    Limitation {
        /// Checkpoints are present, but the policy pins no checkpoint signer.
        CheckpointSignerUnpinned => "checkpoint_signer_unpinned",
        /// The manifest is signed, but the policy pins no exporter.
        ExporterUnpinned => "exporter_unpinned",
        /// A held checkpoint could not be compared with the records present.
        HeldCheckpointOutOfRange => "held_checkpoint_out_of_range",
        /// The holder of the checkpoint key could have rewritten the history.
        HistoryRewriteUndetectable => "history_rewrite_undetectable",
        /// The input is a bare log.
        ManifestAbsent => "manifest_absent",
        /// The container carries no signature.
        ManifestUnsigned => "manifest_unsigned",
        /// No checkpoint was supplied.
        NoCheckpoints => "no_checkpoints",
        /// The source log continues after the last record.
        PartialRange => "partial_range",
        /// The content of redacted records is unknown.
        RedactedContentUnverified => "redacted_content_unverified",
        /// Some records are cut off from their checkpoint by a redaction.
        RedactionBreaksCheckpointBinding => "redaction_breaks_checkpoint_binding",
        /// Some records are newer than the last checkpoint.
        ResidualWindow => "residual_window",
        /// A held checkpoint lies above the last record and no pinned exporter confirms that the
        /// log went on. The tail may have been cut off.
        RollbackUnresolved => "rollback_unresolved",
        /// The first record is not the start of the log.
        StartsAfterGenesis => "starts_after_genesis",
    }
}
