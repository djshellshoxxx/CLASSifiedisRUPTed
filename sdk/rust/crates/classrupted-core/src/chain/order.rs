//! Release order, expiry with `chainGap` and audit of stored chains (CRP-ENV-070). Mirrors
//! `drain`, `expired`, `planMissingRanges` and `verifyChain` of the TypeScript reference. Every
//! function is bounded by the number of rows given, never by the size of a `seq` gap.

use super::{BufferedEntry, ChainHead, ChainKey, ChainLink, ContinuityStub};
use super::{ForkNotice, ForkReason, PrevMismatch};
use alloc::collections::{BTreeMap, BTreeSet};
use alloc::string::{String, ToString};
use alloc::vec::Vec;
use classrupted_codec::cmp_utf16;

/// A clock that never runs backwards, so a clock jump cannot extend the buffer window.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct MonotonicClock {
    high_water_ms: i64,
}

impl MonotonicClock {
    /// Starts at `initial_ms`.
    pub const fn new(initial_ms: i64) -> Self {
        Self {
            high_water_ms: initial_ms,
        }
    }

    /// The latest time seen.
    pub const fn now_ms(&self) -> i64 {
        self.high_water_ms
    }

    /// Records an observed wall time and returns the latest time seen.
    pub fn advance(&mut self, observed_ms: i64) -> i64 {
        self.high_water_ms = self.high_water_ms.max(observed_ms);
        self.high_water_ms
    }
}

/// The stub a chain keeps of an envelope it no longer holds in full.
pub fn continuity_stub(link: &ChainLink) -> ContinuityStub {
    ContinuityStub {
        cid: link.cid().to_string(),
        seq: link.seq(),
        prev: link.prev().map(ToString::to_string),
    }
}

/// What became of one chain's buffer after its head moved.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DrainResult<'a> {
    /// Rows to accept, in ascending `seq` with `prev` verified at each step.
    pub accepted: Vec<&'a BufferedEntry>,
    /// Rows that repeat an accepted envelope.
    pub skipped_duplicates: Vec<&'a BufferedEntry>,
    /// Conflicts found. A fork stops the drain.
    pub forks: Vec<ForkNotice>,
    /// Rows that stay buffered.
    pub remaining: Vec<&'a BufferedEntry>,
    /// The new head.
    pub head: ChainHead,
}

fn seq_collision(seq: u64, cid: &str, existing: &str) -> ForkNotice {
    ForkNotice {
        reason: ForkReason::SeqCollision,
        seq,
        cid: cid.to_string(),
        existing_cid: Some(existing.to_string()),
        prev_mismatch: None,
    }
}

fn prev_mismatch(seq: u64, cid: &str, expected: &str, actual: Option<&str>) -> ForkNotice {
    ForkNotice {
        reason: ForkReason::PrevMismatch,
        seq,
        cid: cid.to_string(),
        existing_cid: None,
        prev_mismatch: Some(PrevMismatch {
            expected: Some(expected.to_string()),
            actual: actual.map(ToString::to_string),
        }),
    }
}

/// Releases the buffered rows **of one chain** that now follow `head`.
pub fn drain<'a>(buffered: &'a [BufferedEntry], head: ChainHead) -> DrainResult<'a> {
    let mut sorted: Vec<&'a BufferedEntry> = buffered.iter().collect();
    sorted.sort_by(|a, b| (a.link.seq(), a.link.cid()).cmp(&(b.link.seq(), b.link.cid())));
    let mut by_seq: BTreeMap<u64, Vec<&'a BufferedEntry>> = BTreeMap::new();
    for e in &sorted {
        by_seq.entry(e.link.seq()).or_default().push(e);
    }

    let mut out = DrainResult {
        accepted: Vec::new(),
        skipped_duplicates: Vec::new(),
        forks: Vec::new(),
        remaining: Vec::new(),
        head,
    };
    let mut consumed: BTreeSet<&str> = BTreeSet::new();
    for (&seq, group) in &by_seq {
        if seq <= out.head.seq {
            for e in group {
                if seq != out.head.seq {
                    // Below the head: the caller's backfill path places it.
                    out.remaining.push(e);
                } else if e.link.cid() == out.head.cid {
                    out.skipped_duplicates.push(e);
                } else {
                    out.forks
                        .push(seq_collision(seq, e.link.cid(), &out.head.cid));
                }
                consumed.insert(&e.id);
            }
            continue;
        }
        if seq != out.head.seq.saturating_add(1) {
            break;
        }
        let Some((&first, rest)) = group.split_first() else {
            break;
        };
        if let Some(other) = rest.iter().find(|e| e.link.cid() != first.link.cid()) {
            out.forks
                .push(seq_collision(seq, other.link.cid(), first.link.cid()));
            break;
        }
        if first.link.prev() != Some(out.head.cid.as_str()) {
            out.forks.push(prev_mismatch(
                seq,
                first.link.cid(),
                &out.head.cid,
                first.link.prev(),
            ));
            // As the reference: a single bad candidate leaves the buffer, repeated rows stay.
            if rest.is_empty() {
                consumed.insert(&first.id);
            }
            break;
        }
        out.accepted.push(first);
        out.head = ChainHead {
            seq,
            cid: first.link.cid().to_string(),
        };
        consumed.insert(&first.id);
        for d in rest {
            out.skipped_duplicates.push(d);
            consumed.insert(&d.id);
        }
    }

    let mut kept: BTreeSet<&str> = out.remaining.iter().map(|e| e.id.as_str()).collect();
    for e in sorted {
        if !consumed.contains(e.id.as_str()) && kept.insert(&e.id) {
            out.remaining.push(e);
        }
    }
    out
}

/// The inclusive `seq` ranges above `head_seq` that are not in `present`.
pub fn missing_ranges(head_seq: u64, present: &[u64]) -> Vec<(u64, u64)> {
    let sorted: BTreeSet<u64> = present.iter().copied().filter(|s| *s > head_seq).collect();
    let mut next = head_seq.saturating_add(1);
    let mut ranges = Vec::new();
    for s in sorted {
        if s > next {
            ranges.push((next, s.saturating_sub(1)));
        }
        next = s.saturating_add(1);
    }
    ranges
}

/// Inputs of [`expired`] besides the rows and the clock.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ExpiredOptions {
    /// Head `seq` of chains not listed in `head_seq_by_chain`.
    pub head_seq: u64,
    /// Head `seq` per [`ChainKey::joined`].
    pub head_seq_by_chain: BTreeMap<String, u64>,
    /// Latest time previously observed; an earlier `now_ms` is ignored.
    pub last_observed_now_ms: Option<i64>,
    /// Row ids held by an open fork.
    pub held_on_fork_ids: BTreeSet<String>,
}

/// One chain's catch-up request.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ChainFetch {
    /// The chain.
    pub chain: ChainKey,
    /// Its head `seq`.
    pub head_seq: u64,
    /// Missing inclusive ranges.
    pub missing: Vec<(u64, u64)>,
}

/// Rows whose window passed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ExpiredResult<'a> {
    /// To accept **with `chainGap`** (never dropped), ordered by `(seq, cid)`.
    pub released: Vec<&'a BufferedEntry>,
    /// Rows that stay buffered.
    pub remaining: Vec<&'a BufferedEntry>,
    /// All missing ranges.
    pub fetch: Vec<(u64, u64)>,
    /// Missing ranges per chain.
    pub fetch_by_chain: Vec<ChainFetch>,
    /// Pass back as `last_observed_now_ms` next time.
    pub next_observed_now_ms: i64,
}

/// Splits the buffer at `now_ms`: rows at or past `buffered_until_ms` are released unless held on
/// a fork.
pub fn expired<'a>(
    buffered: &'a [BufferedEntry],
    now_ms: i64,
    options: &ExpiredOptions,
) -> ExpiredResult<'a> {
    let now = now_ms.max(options.last_observed_now_ms.unwrap_or(i64::MIN));
    let (mut released, remaining): (Vec<&BufferedEntry>, Vec<&BufferedEntry>) =
        buffered.iter().partition(|e| {
            !e.held_on_fork
                && !options.held_on_fork_ids.contains(&e.id)
                && e.buffered_until_ms <= now
        });
    released.sort_by(|a, b| (a.link.seq(), a.link.cid()).cmp(&(b.link.seq(), b.link.cid())));

    let mut chains: BTreeMap<String, (&ChainKey, Vec<u64>)> = BTreeMap::new();
    for e in &released {
        chains
            .entry(e.link.key().joined())
            .or_insert_with(|| (e.link.key(), Vec::new()))
            .1
            .push(e.link.seq());
    }
    let mut chains: Vec<_> = chains.into_iter().collect();
    // The reference orders chains as JavaScript strings.
    chains.sort_by(|a, b| cmp_utf16(&a.0, &b.0));
    let fetch_by_chain: Vec<ChainFetch> = chains
        .into_iter()
        .map(|(joined, (key, seqs))| {
            let head_seq = options
                .head_seq_by_chain
                .get(&joined)
                .copied()
                .unwrap_or(options.head_seq);
            ChainFetch {
                chain: key.clone(),
                head_seq,
                missing: missing_ranges(head_seq, &seqs),
            }
        })
        .collect();
    let mut fetch: Vec<(u64, u64)> = fetch_by_chain
        .iter()
        .flat_map(|c| c.missing.iter().copied())
        .collect();
    fetch.sort_unstable();
    ExpiredResult {
        released,
        remaining,
        fetch,
        fetch_by_chain,
        next_observed_now_ms: now,
    }
}

/// A run of envelopes joined by `prev`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Segment {
    /// First `seq`.
    pub start_seq: u64,
    /// Last `seq`.
    pub end_seq: u64,
    /// `cid` at `end_seq`.
    pub head_cid: String,
}

impl Segment {
    /// Envelopes in the run.
    pub fn length(&self) -> u64 {
        self.end_seq
            .saturating_sub(self.start_seq)
            .saturating_add(1)
    }
}

/// The audit of one stored chain.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ChainReport {
    /// Anchored runs.
    pub segments: Vec<Segment>,
    /// Missing inclusive ranges between the first and last `seq`.
    pub gaps: Vec<(u64, u64)>,
    /// Conflicts.
    pub forks: Vec<ForkNotice>,
}

/// Rebuilds segments, gaps and forks from the stored envelopes **of one chain** (import, restore).
pub fn verify_chain(links: &[ChainLink]) -> ChainReport {
    // Per seq, the distinct cids in first-seen order (a later duplicate replaces the earlier).
    let mut by_seq: BTreeMap<u64, Vec<&ChainLink>> = BTreeMap::new();
    let mut slot: BTreeMap<(u64, &str), usize> = BTreeMap::new();
    for link in links {
        let group = by_seq.entry(link.seq()).or_default();
        let at = *slot.entry((link.seq(), link.cid())).or_insert(group.len());
        match group.get_mut(at) {
            Some(existing) => *existing = link,
            None => group.push(link),
        }
    }

    let mut report = ChainReport::default();
    let mut previous: Option<&ChainLink> = None;
    for (&seq, group) in &by_seq {
        let before = previous.filter(|p| p.seq().checked_add(1) == Some(seq));
        let mut ranked: Vec<&ChainLink> = group.clone();
        if ranked.len() > 1 {
            let referenced: BTreeSet<&str> = seq
                .checked_add(1)
                .and_then(|s| by_seq.get(&s))
                .into_iter()
                .flatten()
                .filter_map(|n| n.prev())
                .collect();
            // Prefer the candidate that links backwards, then the one something links to.
            let score = |c: &ChainLink| {
                let back = before.is_some_and(|p| c.prev() == Some(p.cid()));
                u8::from(back) * 2 + u8::from(referenced.contains(c.cid()))
            };
            ranked.sort_by(|a, b| score(b).cmp(&score(a)).then_with(|| a.cid().cmp(b.cid())));
        }
        let Some((&chosen, others)) = ranked.split_first() else {
            continue;
        };
        if let Some(p) = before {
            if chosen.prev() != Some(p.cid()) {
                report
                    .forks
                    .push(prev_mismatch(seq, chosen.cid(), p.cid(), chosen.prev()));
            }
        }
        for other in others {
            report
                .forks
                .push(seq_collision(seq, other.cid(), chosen.cid()));
        }

        if let Some(p) = previous {
            if before.is_none() {
                report
                    .gaps
                    .push((p.seq().saturating_add(1), seq.saturating_sub(1)));
            }
        }
        let linked = before.is_some_and(|p| chosen.prev() == Some(p.cid()));
        match report.segments.last_mut() {
            Some(segment) if linked => {
                segment.end_seq = seq;
                segment.head_cid = chosen.cid().to_string();
            }
            _ => report.segments.push(Segment {
                start_seq: seq,
                end_seq: seq,
                head_cid: chosen.cid().to_string(),
            }),
        }
        previous = Some(chosen);
    }
    report
}
