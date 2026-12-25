//! Steps 5 to 7 of section 6: the hash chain, its checkpoints, the held checkpoints, and what
//! follows for each record.

use crate::checkpoint::{Checkpoint, PurgeBoundary};
use crate::code::{Assurance, EvidenceFormat, FailureCode, Limitation, Verdict};
use crate::container::count;
use crate::entry::{Content, Record};
use crate::fields::Hash;
use crate::policy::TrustPolicy;
use crate::report::{Counts, Failure, Report, SeqRange};
use alloc::collections::BTreeSet;
use alloc::string::String;

/// How long after its retirement a key may still date a checkpoint.
const RETIREMENT_GRACE_DAYS: i64 = 7;

/// Who vouches for the file as a whole.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Origin {
    /// No container.
    BareLog,
    /// A container without a signature.
    Unsigned,
    /// A container validly signed by a key that is or is not pinned.
    Signed { pinned: bool },
}

/// A log segment whose lines and manifest passed.
pub(crate) struct Segment<'a> {
    pub(crate) origin: Origin,
    pub(crate) records: &'a [Record],
    pub(crate) checkpoints: &'a [Checkpoint],
    /// Last `seq` of the source log.
    pub(crate) chain_head_seq: u64,
}

/// A segment with at least one record, whose `seq` rise by one from `first` to `last`.
struct Chain<'a> {
    records: &'a [Record],
    first: &'a Record,
    last: &'a Record,
}

/// What held checkpoints established.
#[derive(Default)]
struct Anchoring {
    /// See [`Report::externally_anchored_through`].
    through: Option<u64>,
    out_of_range: bool,
    above_range: bool,
}

impl Segment<'_> {
    pub(crate) fn verify(&self, policy: &TrustPolicy) -> Result<Report, Failure> {
        let chain = Chain::check(self.records)?;
        let compared_in_range = chain.check_checkpoints(self.checkpoints, policy)?;
        let anchoring = chain.check_held(policy, self.chain_head_seq)?;
        let counts = self.count(&chain);
        let rollback_unresolved = anchoring.above_range && !self.exporter_vouches();
        let verified = !policy.checkpoint_signers().is_empty()
            && compared_in_range
            && counts.unbound == 0
            && !rollback_unresolved;
        let (verdict, assurance) = match (verified, anchoring.through.is_some()) {
            (false, _) => (Verdict::ConsistentOnly, Assurance::SelfConsistent),
            (true, false) => (Verdict::Verified, Assurance::SignedCheckpoints),
            (true, true) => (Verdict::Verified, Assurance::ExternallyAnchored),
        };
        let signers: BTreeSet<&str> = self.checkpoints.iter().map(|c| c.signer_did()).collect();
        Ok(Report {
            evidence_format: match self.origin {
                Origin::BareLog => EvidenceFormat::LegacyEntries,
                Origin::Unsigned | Origin::Signed { .. } => EvidenceFormat::AuditEvidenceV1,
            },
            verdict,
            assurance,
            failure: None,
            range: Some(SeqRange {
                from: chain.first.seq,
                to: chain.last.seq,
            }),
            head_hash: Some(chain.last.hash.to_hex()),
            counts: Some(counts),
            externally_anchored_through: anchoring.through,
            checkpoint_signers: signers.into_iter().map(String::from).collect(),
            limitations: self
                .limitations(policy, &chain, &counts, &anchoring, assurance)
                .into_iter()
                .collect(),
        })
    }

    /// Whether a pinned exporter signed the manifest. Nothing else authenticates what only the
    /// manifest states, such as how far the source log reached.
    fn exporter_vouches(&self) -> bool {
        self.origin == Origin::Signed { pinned: true }
    }

    /// Walks from the last record to the first. `linked` is whether the hash of the current record
    /// is fixed by a checkpoint: directly, or through the content of the record after it.
    fn count(&self, chain: &Chain<'_>) -> Counts {
        let last_checkpointed = self.checkpoints.last().map_or(0, |c| c.seq_to);
        let exporter_vouches = self.exporter_vouches();
        let mut counts = Counts {
            checkpoints: count(self.checkpoints.len()),
            ..Counts::default()
        };
        let mut ends = self.checkpoints.iter().rev().map(|c| c.seq_to).peekable();
        let mut linked = false;
        for record in chain.records.iter().rev() {
            while ends.next_if(|end| *end > record.seq).is_some() {}
            linked |= ends.peek() == Some(&record.seq);
            let vouched = if linked {
                &mut counts.bound_by_checkpoint
            } else if record.seq > last_checkpointed {
                &mut counts.residual
            } else if exporter_vouches {
                &mut counts.bound_by_exporter_only
            } else {
                &mut counts.unbound
            };
            *vouched += 1;
            if record.is_disclosed() {
                counts.disclosed += 1;
            } else {
                counts.redacted += 1;
                linked = false;
            }
        }
        counts
    }

    fn limitations(
        &self,
        policy: &TrustPolicy,
        chain: &Chain<'_>,
        counts: &Counts,
        anchoring: &Anchoring,
        assurance: Assurance,
    ) -> BTreeSet<Limitation> {
        let has_checkpoints = !self.checkpoints.is_empty();
        let cut_off = counts.bound_by_exporter_only + counts.unbound;
        [
            (
                Limitation::CheckpointSignerUnpinned,
                has_checkpoints && policy.checkpoint_signers().is_empty(),
            ),
            (
                Limitation::ExporterUnpinned,
                matches!(self.origin, Origin::Signed { .. }) && policy.exporters().is_empty(),
            ),
            (Limitation::HeldCheckpointOutOfRange, anchoring.out_of_range),
            (
                Limitation::HistoryRewriteUndetectable,
                assurance != Assurance::ExternallyAnchored,
            ),
            (Limitation::ManifestAbsent, self.origin == Origin::BareLog),
            (
                Limitation::ManifestUnsigned,
                self.origin == Origin::Unsigned,
            ),
            (Limitation::NoCheckpoints, !has_checkpoints),
            (
                Limitation::PartialRange,
                self.chain_head_seq > chain.last.seq,
            ),
            (Limitation::RedactedContentUnverified, counts.redacted > 0),
            (
                Limitation::RedactionBreaksCheckpointBinding,
                has_checkpoints && cut_off > 0,
            ),
            (Limitation::ResidualWindow, counts.residual > 0),
            (
                Limitation::RollbackUnresolved,
                anchoring.above_range && !self.exporter_vouches(),
            ),
            (Limitation::StartsAfterGenesis, chain.first.seq > 1),
        ]
        .into_iter()
        .filter_map(|(limitation, applies)| applies.then_some(limitation))
        .collect()
    }
}

impl<'a> Chain<'a> {
    /// Step 5.
    fn check(records: &'a [Record]) -> Result<Self, Failure> {
        let (Some(first), Some(last)) = (records.first(), records.last()) else {
            // Both callers refuse an input without records before they get here.
            return Err(Failure::new(FailureCode::EvidenceEmpty));
        };
        let mut previous: Option<&Record> = None;
        for record in records {
            let fail = |code| Err(Failure::at_seq(code, record.seq));
            let expected_prev = match previous {
                Some(p) if record.seq <= p.seq => {
                    return fail(FailureCode::DuplicateOrOutOfOrderSeq)
                }
                Some(p) if record.seq != p.seq + 1 => return fail(FailureCode::SequenceGap),
                Some(p) => Some(p.hash),
                None => (record.seq == 1).then_some(Hash::GENESIS),
            };
            if expected_prev.is_some_and(|expected| expected != record.prev) {
                return fail(FailureCode::PrevHashMismatch);
            }
            if record.content == (Content::Disclosed { matches: false }) {
                return fail(FailureCode::EntryHashMismatch);
            }
            previous = Some(record);
        }
        Ok(Self {
            records,
            first,
            last,
        })
    }

    fn contains(&self, seq: u64) -> bool {
        (self.first.seq..=self.last.seq).contains(&seq)
    }

    /// The hash of record `seq` as far as this segment knows it: the record itself, or the
    /// `prevHash` of the first record for the one just before it.
    fn hash_at(&self, seq: u64) -> Option<Hash> {
        if seq.checked_add(1) == Some(self.first.seq) {
            return Some(self.first.prev);
        }
        let index = usize::try_from(seq.checked_sub(self.first.seq)?).ok()?;
        self.records.get(index).map(|r| r.hash)
    }

    /// Step 6, the rules of section 3 in their order. `true` if a checkpoint was compared with a
    /// record in range.
    fn check_checkpoints(
        &self,
        checkpoints: &[Checkpoint],
        policy: &TrustPolicy,
    ) -> Result<bool, Failure> {
        let mut compared_in_range = false;
        let mut previous: Option<&Checkpoint> = None;
        let mut boundary: Option<PurgeBoundary> = None;
        for checkpoint in checkpoints {
            self.check_checkpoint(checkpoint, previous, policy)
                .and_then(|()| advance_boundary(&mut boundary, checkpoint.purge))
                .map_err(|code| Failure::at_seq(code, checkpoint.seq_to))?;
            compared_in_range |= self.contains(checkpoint.seq_to);
            previous = Some(checkpoint);
        }
        Ok(compared_in_range)
    }

    fn check_checkpoint(
        &self,
        checkpoint: &Checkpoint,
        previous: Option<&Checkpoint>,
        policy: &TrustPolicy,
    ) -> Result<(), FailureCode> {
        if checkpoint.seq_from > checkpoint.seq_to {
            return Err(FailureCode::InvalidAnchorRange);
        }
        match previous {
            None => {
                if (checkpoint.seq_from == 1) == checkpoint.prev_root.is_some() {
                    return Err(FailureCode::AnchorChainMismatch);
                }
                if checkpoint.seq_from > self.first.seq {
                    return Err(FailureCode::AnchorPrefixMissing);
                }
            }
            Some(previous) => {
                if checkpoint.seq_to == previous.seq_to {
                    return Err(FailureCode::AnchorDuplicate);
                }
                if checkpoint.seq_from != previous.seq_to + 1 {
                    return Err(FailureCode::AnchorSequenceGap);
                }
                if checkpoint.prev_root != Some(previous.root) {
                    return Err(FailureCode::AnchorChainMismatch);
                }
            }
        }
        check_signer(checkpoint, previous, policy)?;
        if !checkpoint.signature_is_valid() {
            return Err(FailureCode::AnchorSignatureInvalid);
        }
        if checkpoint.seq_to > self.last.seq {
            return Err(FailureCode::TailTruncatedBeforeAnchor);
        }
        if self.contradicts(checkpoint.seq_to, checkpoint.root) {
            return Err(FailureCode::AnchorRootMismatch);
        }
        if let Some(purge) = checkpoint.purge {
            if purge.seq >= checkpoint.seq_to || self.contradicts(purge.seq, purge.hash) {
                return Err(FailureCode::PurgeBoundaryInvalid);
            }
        }
        Ok(())
    }

    /// `true` if the hash of record `seq` is known and is not `hash`.
    fn contradicts(&self, seq: u64, hash: Hash) -> bool {
        self.hash_at(seq).is_some_and(|known| known != hash)
    }

    /// Step 7.
    fn check_held(&self, policy: &TrustPolicy, chain_head_seq: u64) -> Result<Anchoring, Failure> {
        let mut anchoring = Anchoring::default();
        let mut matches = BTreeSet::new();
        for held in policy.held_checkpoints() {
            let fail = |code| Err(Failure::at_seq(code, held.seq_to));
            let listed = policy.checkpoint_signers().is_empty()
                || policy.signer_position(held.signer_did()).is_some();
            if !listed || !held.signature_is_valid() {
                return fail(FailureCode::HeldCheckpointInvalid);
            }
            if held.seq_to > chain_head_seq {
                return fail(FailureCode::RollbackDetected);
            }
            match self.hash_at(held.seq_to) {
                Some(known) if known != held.root => return fail(FailureCode::HistoryRewritten),
                // Anyone can write the `prevHash` of a redacted first record, so only disagreement
                // means something.
                Some(_) if !self.contains(held.seq_to) && !self.first.is_disclosed() => {
                    anchoring.out_of_range = true;
                }
                Some(_) => {
                    matches.insert(held.seq_to);
                }
                None => {
                    anchoring.out_of_range = true;
                    anchoring.above_range |= held.seq_to > self.last.seq;
                }
            }
        }
        anchoring.through = self.anchored_prefix(&matches);
        Ok(anchoring)
    }

    /// The highest `seq` N for which every record up to N is fixed by a held checkpoint: directly,
    /// or through the content of the record above it. A redaction hides that link, so records
    /// below one need a held checkpoint of their own.
    fn anchored_prefix(&self, matches: &BTreeSet<u64>) -> Option<u64> {
        let mut through = None;
        let mut linked = false;
        for record in self.records.iter().rev() {
            linked |= matches.contains(&record.seq);
            through = if linked {
                through.or(Some(record.seq))
            } else {
                None
            };
            linked &= record.is_disclosed();
        }
        through
    }
}

/// Retention only ever removes more, so a later statement cannot take a boundary back or change it.
fn advance_boundary(
    boundary: &mut Option<PurgeBoundary>,
    stated: Option<PurgeBoundary>,
) -> Result<(), FailureCode> {
    let Some(stated) = stated else {
        return Ok(());
    };
    if boundary
        .is_some_and(|b| stated.seq < b.seq || (stated.seq == b.seq && stated.hash != b.hash))
    {
        return Err(FailureCode::PurgeBoundaryInvalid);
    }
    *boundary = Some(stated);
    Ok(())
}

/// The signer rules of section 5. With no pinned signer there is nothing to check.
fn check_signer(
    checkpoint: &Checkpoint,
    previous: Option<&Checkpoint>,
    policy: &TrustPolicy,
) -> Result<(), FailureCode> {
    let signers = policy.checkpoint_signers();
    if signers.is_empty() {
        return Ok(());
    }
    let position = policy
        .signer_position(checkpoint.signer_did())
        .ok_or(FailureCode::AnchorSignerUntrusted)?;
    let signer = signers
        .get(position)
        .ok_or(FailureCode::AnchorSignerUntrusted)?;
    if signer.revoked && !policy.held_checkpoints().contains(checkpoint) {
        return Err(FailureCode::AnchorSignerRevoked);
    }
    // The previous checkpoint passed this function, so its signer is listed.
    let rotated_from = previous
        .and_then(|p| Some((p, policy.signer_position(p.signer_did())?)))
        .filter(|(_, previous_position)| *previous_position != position);
    if signer.active_from.is_none() && signer.retired_at.is_none() && rotated_from.is_none() {
        return Ok(());
    }
    let published = checkpoint
        .published()
        .ok_or(FailureCode::AnchorTimeInvalid)?;
    if signer.active_from.is_some_and(|from| published < from) {
        return Err(FailureCode::AnchorSignerNotActive);
    }
    if signer
        .retired_at
        .is_some_and(|at| published > at.plus_days(RETIREMENT_GRACE_DAYS))
    {
        return Err(FailureCode::AnchorSignerRetired);
    }
    if let Some((previous, _)) = rotated_from.filter(|(_, newer)| position < *newer) {
        // Its time was not needed so far and may be malformed. Without it the order is unknown.
        let previously = previous.published().ok_or(FailureCode::AnchorTimeInvalid)?;
        if published < previously {
            return Err(FailureCode::AnchorSignerRegressed);
        }
    }
    Ok(())
}
