//! The placement decision (CRP-ENV-070, CRP-ENV-071). Mirrors `relay_sync/dedup/decide.ts`;
//! every difference is recorded as a divergence in the `chain-order` vectors.

use super::{
    BufferFullReason, ChainError, ChainLink, FRESH_AUTHOR_AGE_MS, FRESH_AUTHOR_MIN_ACCEPTED,
    GAP_BUFFER_WINDOW_MS, MAX_BUFFERED_PER_FRESH_AUTHOR, MAX_BUFFERED_PER_HISTORY_AUTHOR,
    MAX_BUFFERED_PER_SOURCE, MAX_BUFFERED_PER_TENANT, MAX_FRESH_SHARE_PER_TENANT, MAX_GAP_AHEAD,
};
use alloc::collections::{BTreeMap, BTreeSet};
use alloc::string::{String, ToString};
use alloc::vec::Vec;

/// The highest contiguous envelope of a chain.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ChainHead {
    /// Its `seq`.
    pub seq: u64,
    /// Its `cid`.
    pub cid: String,
}

/// What a chain keeps of a stored, tombstoned or aged-out envelope.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ContinuityStub {
    /// `cid`.
    pub cid: String,
    /// `seq`.
    pub seq: u64,
    /// `prev`.
    pub prev: Option<String>,
}

/// One row of the gap buffer.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BufferedEntry {
    /// Caller's row id.
    pub id: String,
    /// The verified chain metadata.
    pub link: ChainLink,
    /// Peer relay, device key or mailbox it came from.
    pub source: String,
    /// Counted against the fresh-author share.
    pub is_fresh_author: bool,
    /// When it was received.
    pub received_at_ms: i64,
    /// When it is released with `chainGap`.
    pub buffered_until_ms: i64,
    /// Held by an open fork: never released by time.
    pub held_on_fork: bool,
}

/// Candidates of the chain's unresolved conflicts.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct OpenForks {
    /// Candidate cids.
    pub cids: Vec<String>,
    /// `seq` values in conflict.
    pub conflict_seqs: Vec<u64>,
}

/// The stored state [`decide`] reads.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ChainView {
    /// Head of this chain; `None` before the first envelope (anchor on first sight).
    pub head: Option<ChainHead>,
    /// Cids already stored or buffered (deduplication).
    pub known_cids: BTreeSet<String>,
    /// Stored envelopes of this chain around the incoming `seq`, by `seq`.
    pub neighbours: BTreeMap<u64, ContinuityStub>,
    /// Unresolved conflicts of this chain.
    pub open_forks: Option<OpenForks>,
    /// When this author's chain was anchored; `None` if it was not.
    pub author_anchored_at_ms: Option<i64>,
    /// Envelopes accepted from this author.
    pub author_accepted_count: u64,
    /// The whole tenant's gap buffer (the caps span chains).
    pub buffered: Vec<BufferedEntry>,
}

/// Call context of [`decide`].
#[derive(Clone, Copy, Debug)]
pub struct DecideContext<'a> {
    /// Where the envelope came from; must not be blank.
    pub source: &'a str,
    /// Injected clock.
    pub now_ms: i64,
}

/// Why an envelope conflicts with its chain.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub enum ForkReason {
    /// Two cids at one `seq`.
    SeqCollision,
    /// `prev` contradicts a stored neighbour, i.e. two cids at the neighbouring `seq`.
    PrevMismatch,
}

impl ForkReason {
    /// Stable slug.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::SeqCollision => "seq_collision",
            Self::PrevMismatch => "prev_mismatch",
        }
    }
}

/// The two sides of a broken `prev` link.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PrevMismatch {
    /// The `prev` the chain requires.
    pub expected: Option<String>,
    /// The `prev` found.
    pub actual: Option<String>,
}

/// Evidence of a fork. It is never accepted; conflict handling takes over.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ForkNotice {
    /// Why.
    pub reason: ForkReason,
    /// The `seq` in conflict.
    pub seq: u64,
    /// The envelope that raised the conflict.
    pub cid: String,
    /// The envelope it conflicts with, when known.
    pub existing_cid: Option<String>,
    /// Set for [`ForkReason::PrevMismatch`].
    pub prev_mismatch: Option<PrevMismatch>,
}

/// Where one verified envelope goes.
#[derive(Clone, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub enum Decision {
    /// Already known.
    Duplicate {
        /// Its cid.
        cid: String,
    },
    /// Chains from a candidate of an open conflict; kept without time limit.
    HeldOnFork {
        /// Its cid.
        cid: String,
        /// Its `prev`.
        prev: Option<String>,
        /// Its `seq`.
        seq: u64,
    },
    /// Conflicts with the chain.
    Fork(ForkNotice),
    /// First envelope seen of this chain; accepted at any `seq`.
    Anchor {
        /// Its cid.
        cid: String,
        /// Its `seq`, the new head.
        seq: u64,
    },
    /// The head's successor.
    Next {
        /// Its cid.
        cid: String,
        /// Its `seq`, the new head.
        seq: u64,
    },
    /// Fills a slot below the head.
    Backfill {
        /// Its cid.
        cid: String,
        /// Its `seq`.
        seq: u64,
        /// Its `prev`.
        prev: Option<String>,
        /// Neighbouring `seq` values that were checked.
        neighbours_checked: Vec<u64>,
    },
    /// More than [`MAX_GAP_AHEAD`] ahead: accepted with `chainGap`, the range is fetched.
    Reanchor {
        /// Its cid.
        cid: String,
        /// Its `seq`.
        seq: u64,
        /// Missing `seq` range, inclusive.
        missing: (u64, u64),
    },
    /// Waits for its predecessors.
    Buffer {
        /// Its cid.
        cid: String,
        /// Its `seq`.
        seq: u64,
        /// Missing `seq` range, inclusive.
        missing: (u64, u64),
        /// When to release it with `chainGap`.
        buffered_until_ms: i64,
        /// Rows to drop first.
        evict_ids: Vec<String>,
    },
}

impl Decision {
    /// Stable slug of the decision.
    pub const fn kind(&self) -> &'static str {
        match self {
            Self::Duplicate { .. } => "duplicate",
            Self::HeldOnFork { .. } => "held_on_fork",
            Self::Fork(_) => "fork",
            Self::Anchor { .. } => "anchor",
            Self::Next { .. } => "next",
            Self::Backfill { .. } => "backfill",
            Self::Reanchor { .. } => "reanchor",
            Self::Buffer { .. } => "buffer",
        }
    }
}

/// Rows to drop so that no source holds more than `per_source`: the source with the most rows
/// first, its oldest row first. Sources within their cap are never touched.
pub fn evict(entries: &[BufferedEntry], per_source: usize) -> Vec<&BufferedEntry> {
    let mut sources: BTreeMap<&str, Vec<&BufferedEntry>> = BTreeMap::new();
    for e in entries {
        sources.entry(e.source.as_str()).or_default().push(e);
    }
    sources.retain(|_, rows| rows.len() > per_source);
    // Newest first, so the oldest row pops off the end.
    for rows in sources.values_mut() {
        rows.sort_by(|a, b| (b.received_at_ms, &b.id).cmp(&(a.received_at_ms, &a.id)));
    }
    fn oldest<'a>(rows: &[&'a BufferedEntry]) -> Option<(i64, &'a str)> {
        rows.last().map(|e| (e.received_at_ms, e.id.as_str()))
    }
    let mut out = Vec::new();
    while let Some(victim) = sources
        .values_mut()
        .filter(|rows| rows.len() > per_source)
        .max_by(|a, b| {
            a.len()
                .cmp(&b.len())
                .then_with(|| oldest(b).cmp(&oldest(a)))
        })
        .and_then(Vec::pop)
    {
        out.push(victim);
    }
    out
}

/// `true` if `prev` leads back to a candidate of an open conflict, directly or through the buffer.
fn is_held_on_open_fork(prev: Option<&str>, view: &ChainView) -> bool {
    let Some(prev) = prev else { return false };
    let open: BTreeSet<&str> = view
        .open_forks
        .iter()
        .flat_map(|f| f.cids.iter().map(String::as_str))
        .collect();
    if open.contains(prev) {
        return true;
    }
    if view.buffered.is_empty() {
        return false;
    }
    if view.open_forks.is_none() && view.head.as_ref().is_some_and(|h| h.cid == prev) {
        return false;
    }
    let Some(first) = view.buffered.iter().find(|e| e.link.cid() == prev) else {
        return false;
    };
    if first.held_on_fork {
        return true;
    }
    let by_cid: BTreeMap<&str, &BufferedEntry> =
        view.buffered.iter().map(|e| (e.link.cid(), e)).collect();
    let mut visited = BTreeSet::from([prev]);
    let mut cursor = first.link.prev();
    while let Some(cid) = cursor {
        if open.contains(cid) {
            return true;
        }
        if !visited.insert(cid) {
            return false;
        }
        let Some(node) = by_cid.get(cid) else {
            return false;
        };
        if node.held_on_fork {
            return true;
        }
        cursor = node.link.prev();
    }
    false
}

fn collision(link: &ChainLink, existing: String) -> Decision {
    Decision::Fork(ForkNotice {
        reason: ForkReason::SeqCollision,
        seq: link.seq(),
        cid: link.cid().to_string(),
        existing_cid: Some(existing),
        prev_mismatch: None,
    })
}

fn broken_link(
    link: &ChainLink,
    seq: u64,
    existing: &str,
    expected: Option<&str>,
    actual: Option<&str>,
) -> Decision {
    Decision::Fork(ForkNotice {
        reason: ForkReason::PrevMismatch,
        seq,
        cid: link.cid().to_string(),
        existing_cid: Some(existing.to_string()),
        prev_mismatch: Some(PrevMismatch {
            expected: expected.map(ToString::to_string),
            actual: actual.map(ToString::to_string),
        }),
    })
}

/// Places one verified envelope. Precedence: duplicate, held on fork, fork, anchor, next,
/// backfill, reanchor, buffer. Deterministic in its arguments.
pub fn decide(
    link: &ChainLink,
    view: &ChainView,
    context: &DecideContext<'_>,
) -> Result<Decision, ChainError> {
    if context.source.trim().is_empty() {
        return Err(ChainError::invalid("source", "required"));
    }
    let cid = link.cid();
    let seq = link.seq();
    let prev = link.prev();

    // The cid at `seq` the caller stores: the neighbour, else the head.
    let at = |s: u64| -> Option<&str> {
        view.neighbours.get(&s).map(|n| n.cid.as_str()).or_else(|| {
            view.head
                .as_ref()
                .filter(|h| h.seq == s)
                .map(|h| h.cid.as_str())
        })
    };
    let existing = at(seq);
    // A stored head or neighbour is a known cid even if `known_cids` omits it.
    if view.known_cids.contains(cid) || existing == Some(cid) {
        return Ok(Decision::Duplicate {
            cid: cid.to_string(),
        });
    }
    if is_held_on_open_fork(prev, view) {
        return Ok(Decision::HeldOnFork {
            cid: cid.to_string(),
            prev: prev.map(ToString::to_string),
            seq,
        });
    }

    if let Some(existing) = existing {
        return Ok(collision(link, existing.to_string()));
    }
    if let Some(forks) = view
        .open_forks
        .as_ref()
        .filter(|f| f.conflict_seqs.contains(&seq))
    {
        let other = view
            .buffered
            .iter()
            .find(|e| e.link.seq() == seq && e.link.cid() != cid && e.link.key() == link.key())
            .map(|e| e.link.cid())
            .or_else(|| forks.cids.first().map(String::as_str))
            .unwrap_or("open_fork");
        return Ok(collision(link, other.to_string()));
    }
    let before = seq.checked_sub(1).filter(|s| *s > 0).and_then(at);
    if let Some(before) = before {
        if prev != Some(before) {
            return Ok(broken_link(link, seq, before, Some(before), prev));
        }
    }
    let after = seq.checked_add(1).and_then(|s| view.neighbours.get(&s));
    if let Some(after) = after {
        if after.prev.as_deref() != Some(cid) {
            return Ok(broken_link(
                link,
                seq.saturating_add(1),
                &after.cid,
                after.prev.as_deref(),
                Some(cid),
            ));
        }
    }

    let cid = cid.to_string();
    let Some(head) = &view.head else {
        return Ok(Decision::Anchor { cid, seq });
    };
    let expected = head.seq.saturating_add(1);
    if seq == expected {
        return Ok(Decision::Next { cid, seq });
    }
    if seq <= head.seq {
        let mut neighbours_checked = Vec::new();
        if before.is_some() {
            neighbours_checked.push(seq.saturating_sub(1));
        }
        if after.is_some() {
            neighbours_checked.push(seq.saturating_add(1));
        }
        return Ok(Decision::Backfill {
            cid,
            seq,
            prev: prev.map(ToString::to_string),
            neighbours_checked,
        });
    }
    let missing = (expected, seq.saturating_sub(1));
    if seq.saturating_sub(expected) > MAX_GAP_AHEAD {
        return Ok(Decision::Reanchor { cid, seq, missing });
    }
    Ok(Decision::Buffer {
        cid,
        seq,
        missing,
        buffered_until_ms: context.now_ms.saturating_add(GAP_BUFFER_WINDOW_MS),
        evict_ids: make_room(link, view, context)?,
    })
}

/// Applies the buffer caps; returns the rows to drop before storing this one.
fn make_room(
    link: &ChainLink,
    view: &ChainView,
    context: &DecideContext<'_>,
) -> Result<Vec<String>, ChainError> {
    let is_fresh = view.author_anchored_at_ms.is_none_or(|at| {
        context.now_ms.saturating_sub(at) < FRESH_AUTHOR_AGE_MS
            && view.author_accepted_count < FRESH_AUTHOR_MIN_ACCEPTED
    });
    let author_cap = if is_fresh {
        MAX_BUFFERED_PER_FRESH_AUTHOR
    } else {
        MAX_BUFFERED_PER_HISTORY_AUTHOR
    };
    let full = |reason, cap| Err(ChainError::BufferFull { reason, cap });
    let pooled = &view.buffered;
    let count = |f: &dyn Fn(&BufferedEntry) -> bool| pooled.iter().filter(|e| f(e)).count();
    if count(&|e| e.link.key().author == link.key().author) >= author_cap {
        return full(BufferFullReason::AuthorCap, author_cap);
    }
    if count(&|e| e.source == context.source) >= MAX_BUFFERED_PER_SOURCE {
        return full(BufferFullReason::SourceCap, MAX_BUFFERED_PER_SOURCE);
    }
    let fresh = count(&|e| e.is_fresh_author);
    if pooled.len() < MAX_BUFFERED_PER_TENANT && !(is_fresh && fresh >= MAX_FRESH_SHARE_PER_TENANT)
    {
        return Ok(Vec::new());
    }
    let victims = evict(pooled, MAX_BUFFERED_PER_SOURCE);
    let survivors = pooled.len().saturating_sub(victims.len());
    let fresh_survivors =
        fresh.saturating_sub(victims.iter().filter(|e| e.is_fresh_author).count());
    let fresh_full = is_fresh && fresh_survivors >= MAX_FRESH_SHARE_PER_TENANT;
    if victims.is_empty() || survivors >= MAX_BUFFERED_PER_TENANT || fresh_full {
        let reason = if fresh_full {
            BufferFullReason::FreshShareCap
        } else {
            BufferFullReason::TenantCap
        };
        return full(reason, MAX_BUFFERED_PER_TENANT);
    }
    Ok(victims.into_iter().map(|e| e.id.clone()).collect())
}
