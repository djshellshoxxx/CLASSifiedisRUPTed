//! Strict structural validation of untrusted JSON-model values: the Rust counterpart of the zod
//! schemas used by `matchLocalCandidates` (`privateIntentCriteriaSchema`, `metadataSchema`,
//! `optionsSchema`, `publicListingSchema`).
//!
//! Strictness mirrors `z.strictObject`: unknown or missing members are failures. Length bounds follow
//! the TypeScript schema exactly: `cid` and `locale` use zod 4's `z.string().min/max` rule (UTF-16
//! units that fall back to code points near the bounds, see [`units_between`]); `ownerId` and
//! `blockedOwners` entries require a structurally decodable Ed25519 `did:key` (`CRP-DID-002` /
//! DIV-06, matching TypeScript `decodableDid()`); `query` has an explicit UTF-16 unit refine on
//! top; the kernel's `boundedString` (`title`, `description`, `tags`) counts Unicode code points.

use super::text::{code_points, contains_control_or_format, utf16_len, TextNormalizer};
use super::time::parse_timestamp;
use alloc::collections::BTreeSet;
use alloc::string::String;
use classrupted_codec::Value;
use classrupted_crypto::public_key_from_did;

/// Maximum `query` length in UTF-16 code units (`privateIntentCriteriaSchema`).
pub const MAX_QUERY_UNITS: usize = 120;
/// Maximum number of candidates accepted per call. TS `MAX_LOCAL_MATCH_CANDIDATES`.
pub const MAX_LOCAL_MATCH_CANDIDATES: usize = 128;
/// Maximum number of blocked owners. TS `optionsSchema` (`.max(2000)`).
pub const MAX_BLOCKED_OWNERS: usize = 2000;
/// Largest `now` accepted: the maximum JavaScript `Date` value, `8.64e15` ms.
pub const MAX_NOW_MS: i64 = 8_640_000_000_000_000;

const MAX_SAFE: f64 = 9_007_199_254_740_991.0;

/// `Number.isSafeInteger` for a JSON number.
pub(crate) fn safe_integer(v: &Value) -> Option<i64> {
    let n = v.as_f64()?;
    // NaN and infinities fail the range test; inside it the cast is exact exactly when `n` is integral.
    if !(-MAX_SAFE..=MAX_SAFE).contains(&n) {
        return None;
    }
    let i = n as i64;
    (i as f64 == n).then_some(i)
}

fn string_of(v: &Value) -> Option<&str> {
    v.as_str()
}

/// Zod 4's `z.string().min(min).max(max)` length rule (`checks.js`, `$ZodCheckMinLength` and
/// `$ZodCheckMaxLength`): the length is the UTF-16 unit count, except that it switches to the
/// Unicode code point count when the unit count is inside the range where the two can disagree on
/// the outcome (`min <= units < 2 * min`) or above the maximum (`units > max`). Net effect: a
/// string with astral characters is measured in code points near the bounds.
fn units_between(s: &str, min: usize, max: usize) -> bool {
    if s.is_ascii() {
        let len = s.len();
        return len >= min && len <= max;
    }
    let units = utf16_len(s);
    let measured_min = if units >= min && units < min.saturating_mul(2) {
        code_points(s)
    } else {
        units
    };
    let measured_max = if units > max { code_points(s) } else { units };
    measured_min >= min && measured_max <= max
}

/// `decodableDid()` (`packages/kernel/src/validation/schemas.ts`): a canonical, structurally
/// decodable Ed25519 `did:key` (`did:key:z` + base58btc(`0xed 0x01` || 32-byte key), `CRP-DID-002`
/// / DIV-06). Used identically for candidate `ownerId`, projection `ownerId`, `options.ownerId`,
/// and every `blockedOwners` entry.
pub(crate) fn is_owner(s: &str) -> bool {
    public_key_from_did(s).is_ok()
}

/// `cid`: `z.string().min(1).max(200)`.
pub(crate) fn is_cid(s: &str) -> bool {
    units_between(s, 1, 200)
}

/// `^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` (UUID version 7).
pub(crate) fn is_uuid_v7(s: &str) -> bool {
    let b = s.as_bytes();
    if b.len() != 36 {
        return false;
    }
    b.iter().enumerate().all(|(i, &c)| match i {
        8 | 13 | 18 | 23 => c == b'-',
        14 => c == b'7',
        19 => matches!(c, b'8' | b'9' | b'a' | b'b'),
        _ => c.is_ascii_digit() || (b'a'..=b'f').contains(&c),
    })
}

/// `^[0123456789bcdefghjkmnpqrstuvwxyz]{4,5}$` (geohash base32, no `a`, `i`, `l`, `o`).
pub(crate) fn is_region_cell(s: &str) -> bool {
    let b = s.as_bytes();
    (4..=5).contains(&b.len())
        && b.iter().all(|c| {
            c.is_ascii_digit()
                || (c.is_ascii_lowercase() && !matches!(c, b'a' | b'i' | b'l' | b'o'))
        })
}

/// `^[A-Z][A-Z0-9]{2,9}$`.
pub(crate) fn is_currency(s: &str) -> bool {
    let b = s.as_bytes();
    (3..=10).contains(&b.len())
        && b.first().is_some_and(u8::is_ascii_uppercase)
        && b.iter()
            .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit())
}

/// `^(0|[1-9][0-9]{0,77})$`: a canonical non-negative decimal integer of at most 78 digits.
pub(crate) fn is_amount(s: &str) -> bool {
    let b = s.as_bytes();
    if b.is_empty() || b.len() > 78 || !b.iter().all(u8::is_ascii_digit) {
        return false;
    }
    b.len() == 1 || b.first() != Some(&b'0')
}

/// Numeric order of two canonical decimal strings (length first, then lexicographic).
pub(crate) fn cmp_amount(a: &str, b: &str) -> core::cmp::Ordering {
    a.len().cmp(&b.len()).then_with(|| a.cmp(b))
}

/// `ordered(min, max)` of the criteria schema: `min <= max` as numbers.
fn amounts_ordered(min: &str, max: &str) -> bool {
    min.len() < max.len() || (min.len() == max.len() && min <= max)
}

pub(crate) fn is_timestamp(s: &str) -> bool {
    parse_timestamp(s).is_some()
}

/// `cleanText(min, max)`: code point length in range, already NFC, no control or format character.
/// ASCII strings are always NFC by definition, so skip `text.is_nfc` and `CF` table lookups.
fn is_clean_text(s: &str, min: usize, max: usize, text: &dyn TextNormalizer) -> bool {
    if s.is_ascii() {
        let n = s.len();
        return n >= min && n <= max && !s.bytes().any(|b| b < 0x20 || b == 0x7F);
    }
    let n = code_points(s);
    n >= min && n <= max && text.is_nfc(s) && !contains_control_or_format(s)
}

#[inline]
fn set_once<'a>(slot: &mut Option<&'a Value>, val: &'a Value) -> Option<()> {
    if slot.is_some() {
        return None;
    }
    *slot = Some(val);
    Some(())
}

/// The listing kinds.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub enum Kind {
    /// `sell`
    Sell,
    /// `wanted`
    Wanted,
    /// `giveaway`
    Giveaway,
}

impl Kind {
    fn parse(s: &str) -> Option<Self> {
        match s {
            "sell" => Some(Kind::Sell),
            "wanted" => Some(Kind::Wanted),
            "giveaway" => Some(Kind::Giveaway),
            _ => None,
        }
    }
}

/// The item conditions.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub enum Condition {
    /// `new`
    New,
    /// `like_new`
    LikeNew,
    /// `good`
    Good,
    /// `fair`
    Fair,
    /// `poor`
    Poor,
    /// `for_parts`
    ForParts,
}

impl Condition {
    fn parse(s: &str) -> Option<Self> {
        match s {
            "new" => Some(Condition::New),
            "like_new" => Some(Condition::LikeNew),
            "good" => Some(Condition::Good),
            "fair" => Some(Condition::Fair),
            "poor" => Some(Condition::Poor),
            "for_parts" => Some(Condition::ForParts),
            _ => None,
        }
    }
}

/// Price filter of the criteria: exact currency and inclusive minor-unit bounds.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PriceFilter {
    /// Exact currency match (no FX).
    pub currency: String,
    /// Inclusive lower bound (canonical decimal).
    pub min: Option<String>,
    /// Inclusive upper bound (canonical decimal).
    pub max: Option<String>,
}

/// Validated local intent criteria. Every present field is a hard filter; all are ANDed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Criteria {
    /// Case-insensitive substring over `title description tags`; empty = no text filter.
    pub query: String,
    /// Exact category id (UUIDv7).
    pub category_id: Option<String>,
    /// Exact kind.
    pub kind: Option<Kind>,
    /// Exact condition (a listing without a condition never matches).
    pub condition: Option<Condition>,
    /// Prefix of the listing's region cell (4 or 5 geohash characters).
    pub region_cell: Option<String>,
    /// Price filter.
    pub price: Option<PriceFilter>,
}

/// Borrowed internal representation of a validated price filter.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct BorrowedPriceFilter<'a> {
    pub(crate) currency: &'a str,
    pub(crate) min: Option<&'a str>,
    pub(crate) max: Option<&'a str>,
}

/// Borrowed internal representation of validated local intent criteria.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct BorrowedCriteria<'a> {
    pub(crate) query: &'a str,
    pub(crate) category_id: Option<&'a str>,
    pub(crate) kind: Option<Kind>,
    pub(crate) condition: Option<Condition>,
    pub(crate) region_cell: Option<&'a str>,
    pub(crate) price: Option<BorrowedPriceFilter<'a>>,
}

/// `privateIntentCriteriaSchema` (plus the pre-checks of the matcher: at most 6 members, query a
/// string of at most 120 units). `None` means `VALIDATION_FAILED`.
pub(crate) fn parse_criteria<'a>(
    v: &'a Value,
    text: &dyn TextNormalizer,
) -> Option<BorrowedCriteria<'a>> {
    let obj = v.as_object()?;
    if obj.len() > 6 {
        return None;
    }
    let mut query_v = None;
    let mut category_v = None;
    let mut kind_v = None;
    let mut condition_v = None;
    let mut region_v = None;
    let mut price_v = None;
    for (k, val) in obj.iter() {
        match k.as_str() {
            "query" => set_once(&mut query_v, val)?,
            "categoryId" => set_once(&mut category_v, val)?,
            "kind" => set_once(&mut kind_v, val)?,
            "condition" => set_once(&mut condition_v, val)?,
            "regionCell" => set_once(&mut region_v, val)?,
            "price" => set_once(&mut price_v, val)?,
            _ => return None,
        }
    }
    let query = match query_v {
        None => "",
        Some(q) => {
            let q = string_of(q)?;
            if q.is_ascii() {
                if q.len() > MAX_QUERY_UNITS || q.bytes().any(|b| b < 0x20 || b == 0x7F) {
                    return None;
                }
            } else if utf16_len(q) > MAX_QUERY_UNITS
                || !text.is_nfc(q)
                || contains_control_or_format(q)
            {
                return None;
            }
            q
        }
    };
    let category_id = match category_v {
        None => None,
        Some(c) => Some(string_of(c).filter(|c| is_uuid_v7(c))?),
    };
    let kind = match kind_v {
        None => None,
        Some(k) => Some(Kind::parse(string_of(k)?)?),
    };
    let condition = match condition_v {
        None => None,
        Some(c) => Some(Condition::parse(string_of(c)?)?),
    };
    let region_cell = match region_v {
        None => None,
        Some(r) => Some(string_of(r).filter(|r| is_region_cell(r))?),
    };
    let price = match price_v {
        None => None,
        Some(p) => Some(parse_price(p)?),
    };
    Some(BorrowedCriteria {
        query,
        category_id,
        kind,
        condition,
        region_cell,
        price,
    })
}

fn parse_price(v: &Value) -> Option<BorrowedPriceFilter<'_>> {
    let obj = v.as_object()?;
    if !(1..=3).contains(&obj.len()) {
        return None;
    }
    let mut currency_v = None;
    let mut min_v = None;
    let mut max_v = None;
    for (k, val) in obj.iter() {
        match k.as_str() {
            "currency" => set_once(&mut currency_v, val)?,
            "min" => set_once(&mut min_v, val)?,
            "max" => set_once(&mut max_v, val)?,
            _ => return None,
        }
    }
    let currency = string_of(currency_v?).filter(|c| is_currency(c))?;
    let min = match min_v {
        None => None,
        Some(x) => Some(string_of(x).filter(|x| is_amount(x))?),
    };
    let max = match max_v {
        None => None,
        Some(x) => Some(string_of(x).filter(|x| is_amount(x))?),
    };
    if let (Some(lo), Some(hi)) = (min, max) {
        if !amounts_ordered(lo, hi) {
            return None;
        }
    }
    Some(BorrowedPriceFilter { currency, min, max })
}

/// A validated public listing projection (`publicListingSchema`), borrowing strings from `Value`.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Listing<'a> {
    pub(crate) owner_id: &'a str,
    pub(crate) listing_id: &'a str,
    pub(crate) revision: i64,
    pub(crate) kind: Kind,
    pub(crate) title: &'a str,
    pub(crate) description: &'a str,
    pub(crate) category_id: &'a str,
    pub(crate) condition: Option<Condition>,
    pub(crate) tags: &'a [Value],
    pub(crate) region_cell: &'a str,
    pub(crate) available: bool,
    pub(crate) value: Option<(&'a str, &'a str)>,
    pub(crate) expires_at_ms: i64,
}

/// `publicListingSchema` including both refinements. `None` means `VALIDATION_FAILED`.
pub(crate) fn parse_listing<'a>(v: &'a Value, text: &dyn TextNormalizer) -> Option<Listing<'a>> {
    let obj = v.as_object()?;
    if !(13..=15).contains(&obj.len()) {
        return None;
    }
    let mut listing_id_v = None;
    let mut owner_id_v = None;
    let mut revision_v = None;
    let mut kind_v = None;
    let mut title_v = None;
    let mut description_v = None;
    let mut category_id_v = None;
    let mut condition_v = None;
    let mut tags_v = None;
    let mut locale_v = None;
    let mut region_cell_v = None;
    let mut barter_opt_in_v = None;
    let mut availability_v = None;
    let mut value_v = None;
    let mut expires_at_v = None;
    for (k, val) in obj.iter() {
        match k.as_str() {
            "listingId" => set_once(&mut listing_id_v, val)?,
            "ownerId" => set_once(&mut owner_id_v, val)?,
            "revision" => set_once(&mut revision_v, val)?,
            "kind" => set_once(&mut kind_v, val)?,
            "title" => set_once(&mut title_v, val)?,
            "description" => set_once(&mut description_v, val)?,
            "categoryId" => set_once(&mut category_id_v, val)?,
            "condition" => set_once(&mut condition_v, val)?,
            "tags" => set_once(&mut tags_v, val)?,
            "locale" => set_once(&mut locale_v, val)?,
            "regionCell" => set_once(&mut region_cell_v, val)?,
            "barterOptIn" => set_once(&mut barter_opt_in_v, val)?,
            "availability" => set_once(&mut availability_v, val)?,
            "value" => set_once(&mut value_v, val)?,
            "expiresAt" => set_once(&mut expires_at_v, val)?,
            _ => return None,
        }
    }
    let listing_id = string_of(listing_id_v?).filter(|s| is_uuid_v7(s))?;
    let owner_id = string_of(owner_id_v?).filter(|s| is_owner(s))?;
    let revision = safe_integer(revision_v?).filter(|r| *r >= 1)?;
    let kind = Kind::parse(string_of(kind_v?)?)?;
    let title = string_of(title_v?).filter(|s| is_clean_text(s, 3, 120, text))?;
    let description =
        string_of(description_v?).filter(|s| (10..=5000).contains(&code_points(s)))?;
    let category_id = string_of(category_id_v?).filter(|s| is_uuid_v7(s))?;
    let condition = match condition_v {
        None => None,
        Some(c) => Some(Condition::parse(string_of(c)?)?),
    };
    let tags = tags_v?.as_array()?;
    if tags.len() > 10 {
        return None;
    }
    for t in tags {
        string_of(t).filter(|s| is_clean_text(s, 2, 30, text))?;
    }
    string_of(locale_v?).filter(|s| units_between(s, 2, 35))?;
    let region_cell = string_of(region_cell_v?).filter(|s| is_region_cell(s))?;
    barter_opt_in_v?.as_bool()?;
    let available = match string_of(availability_v?)? {
        "available" => true,
        "unavailable" => false,
        _ => return None,
    };
    let value = match value_v {
        None => None,
        Some(m) => {
            let money = m.as_object()?;
            if money.len() != 2 {
                return None;
            }
            let mut amount_v = None;
            let mut currency_v = None;
            for (k, val) in money.iter() {
                match k.as_str() {
                    "amount" => set_once(&mut amount_v, val)?,
                    "currency" => set_once(&mut currency_v, val)?,
                    _ => return None,
                }
            }
            let amount = string_of(amount_v?).filter(|a| is_amount(a))?;
            let currency = string_of(currency_v?).filter(|c| is_currency(c))?;
            Some((amount, currency))
        }
    };
    let expires_at_ms = parse_timestamp(string_of(expires_at_v?)?)?;
    if !(kind == Kind::Wanted || condition.is_some()) || !(kind != Kind::Sell || value.is_some()) {
        return None;
    }
    Some(Listing {
        owner_id,
        listing_id,
        revision,
        kind,
        title,
        description,
        category_id,
        condition,
        tags,
        region_cell,
        available,
        value,
        expires_at_ms,
    })
}

/// The retained-listing wrapper around a (possibly absent) projection (`metadataSchema` plus the
/// evidence consistency rules). The projection itself is validated separately because the reference
/// matcher checks for duplicates between the two steps.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Meta<'a> {
    pub(crate) owner_id: &'a str,
    pub(crate) listing_id: &'a str,
    pub(crate) remote_revision: i64,
    pub(crate) cid: &'a str,
    pub(crate) projection: &'a Value,
    pub(crate) conflicted: bool,
}

/// `metadataSchema` (strict, nine members) and the evidence rules: `evidenceCids` as long as
/// `envelopes`, its first entry equal to `cid`, and `conflicted` true exactly when two different
/// evidence cids are present.
pub(crate) fn parse_meta(v: &Value) -> Option<Meta<'_>> {
    let obj = v.as_object()?;
    if obj.len() != 9 {
        return None;
    }
    let mut owner_id_v = None;
    let mut listing_id_v = None;
    let mut remote_revision_v = None;
    let mut cid_v = None;
    let mut envelopes_v = None;
    let mut projection_v = None;
    let mut observed_at_v = None;
    let mut conflicted_v = None;
    let mut evidence_cids_v = None;
    for (k, val) in obj.iter() {
        match k.as_str() {
            "ownerId" => set_once(&mut owner_id_v, val)?,
            "listingId" => set_once(&mut listing_id_v, val)?,
            "remoteRevision" => set_once(&mut remote_revision_v, val)?,
            "cid" => set_once(&mut cid_v, val)?,
            "envelopes" => set_once(&mut envelopes_v, val)?,
            "projection" => set_once(&mut projection_v, val)?,
            "observedAt" => set_once(&mut observed_at_v, val)?,
            "conflicted" => set_once(&mut conflicted_v, val)?,
            "evidenceCids" => set_once(&mut evidence_cids_v, val)?,
            _ => return None,
        }
    }
    let owner_id = string_of(owner_id_v?).filter(|s| is_owner(s))?;
    let listing_id = string_of(listing_id_v?).filter(|s| is_uuid_v7(s))?;
    let remote_revision = safe_integer(remote_revision_v?).filter(|r| *r >= 1)?;
    let cid = string_of(cid_v?).filter(|s| is_cid(s))?;
    let envelopes = envelopes_v?
        .as_array()
        .filter(|a| (1..=2).contains(&a.len()))?;
    let projection = projection_v?;
    string_of(observed_at_v?).filter(|s| is_timestamp(s))?;
    let conflicted = conflicted_v?.as_bool()?;
    let evidence_raw = evidence_cids_v?.as_array()?;
    let (ev0, differs) = match evidence_raw {
        [e0] => (string_of(e0).filter(|s| is_cid(s))?, false),
        [e0, e1] => {
            let s0 = string_of(e0).filter(|s| is_cid(s))?;
            let s1 = string_of(e1).filter(|s| is_cid(s))?;
            (s0, s0 != s1)
        }
        _ => return None,
    };
    if evidence_raw.len() != envelopes.len() || ev0 != cid || conflicted != differs {
        return None;
    }
    Some(Meta {
        owner_id,
        listing_id,
        remote_revision,
        cid,
        projection,
        conflicted,
    })
}

/// Validated options borrowing strings from `LocalMatchOptions` or `Value`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ParsedOptions<'a> {
    pub(crate) owner_id: &'a str,
    pub(crate) now: i64,
    pub(crate) blocked: BTreeSet<&'a str>,
}

/// Host-supplied options of one matching call.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct LocalMatchOptions<'a> {
    /// The caller's own principal: a canonical, structurally decodable Ed25519 `did:key`
    /// (`CRP-DID-002` / DIV-06). Its own listings are skipped.
    pub owner_id: &'a str,
    /// Current time, milliseconds since the epoch, `0..=8.64e15`.
    pub now: i64,
    /// Owners whose listings are skipped (at most 2000, each a decodable Ed25519 `did:key`).
    pub blocked_owners: Option<&'a [String]>,
}

impl<'a> ParsedOptions<'a> {
    pub(crate) fn from_typed(o: &'a LocalMatchOptions<'a>) -> Option<Self> {
        if !is_owner(o.owner_id) || !(0..=MAX_NOW_MS).contains(&o.now) {
            return None;
        }
        let mut blocked = BTreeSet::new();
        if let Some(list) = o.blocked_owners {
            if list.len() > MAX_BLOCKED_OWNERS || !list.iter().all(|b| is_owner(b)) {
                return None;
            }
            blocked.extend(list.iter().map(String::as_str));
        }
        Some(Self {
            owner_id: o.owner_id,
            now: o.now,
            blocked,
        })
    }

    /// `optionsSchema` for an untrusted options object (`signal` is a separate parameter).
    pub(crate) fn from_value(v: &'a Value) -> Option<Self> {
        let obj = v.as_object()?;
        if !(2..=3).contains(&obj.len()) {
            return None;
        }
        let mut owner_id_v = None;
        let mut now_v = None;
        let mut blocked_v = None;
        for (k, val) in obj.iter() {
            match k.as_str() {
                "ownerId" => set_once(&mut owner_id_v, val)?,
                "now" => set_once(&mut now_v, val)?,
                "blockedOwners" => set_once(&mut blocked_v, val)?,
                _ => return None,
            }
        }
        let owner_id = string_of(owner_id_v?).filter(|s| is_owner(s))?;
        let now = safe_integer(now_v?).filter(|n| (0..=MAX_NOW_MS).contains(n))?;
        let mut blocked = BTreeSet::new();
        if let Some(list) = blocked_v {
            let list = list.as_array().filter(|a| a.len() <= MAX_BLOCKED_OWNERS)?;
            for b in list {
                blocked.insert(string_of(b).filter(|s| is_owner(s))?);
            }
        }
        Some(Self {
            owner_id,
            now,
            blocked,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::{is_cid, is_owner, safe_integer, units_between};
    use alloc::format;
    use alloc::string::String;
    use classrupted_codec::Value;
    use classrupted_crypto::{did_from_public_key, PublicKey};

    #[test]
    fn safe_integer_matches_number_is_safe_integer() {
        let max = 9_007_199_254_740_991.0_f64;
        for (n, want) in [
            (0.0, Some(0)),
            (-0.0, Some(0)),
            (42.0, Some(42)),
            (-7.0, Some(-7)),
            (max, Some(9_007_199_254_740_991)),
            (-max, Some(-9_007_199_254_740_991)),
            (max + 2.0, None),
            (-max - 2.0, None),
            (1.5, None),
            (-0.5, None),
            (1e300, None),
            (f64::NAN, None),
            (f64::INFINITY, None),
            (f64::NEG_INFINITY, None),
        ] {
            assert_eq!(safe_integer(&Value::Number(n)), want, "{n}");
        }
        assert_eq!(safe_integer(&Value::Bool(true)), None);
    }

    /// zod 4 measures `z.string().min/max` in code points once the UTF-16 unit count crosses a bound.
    #[test]
    fn string_lengths_follow_zod_four() {
        let astral = |n: usize| "\u{10000}".repeat(n);
        // max 4: four astral characters are 8 units but 4 code points, accepted; five are rejected.
        assert!(units_between(&astral(4), 1, 4));
        assert!(!units_between(&astral(5), 1, 4));
        // min 4: two or three astral characters (4..=6 units) are below it, four are accepted.
        assert!(!units_between(&astral(2), 4, 99));
        assert!(!units_between(&astral(3), 4, 99));
        assert!(units_between(&astral(4), 4, 99));
        // plain ASCII is unaffected
        assert!(units_between("abcd", 4, 4));
        assert!(!units_between("abc", 4, 4));
        assert!(!units_between("abcde", 4, 4));
        assert!(is_cid(&astral(200)));
        assert!(!is_cid(&astral(201)));
        assert!(!is_cid(""));
    }

    /// `is_owner` enforces canonical Ed25519 `did:key` decoding (`CRP-DID-002` / DIV-06).
    #[test]
    fn owner_requires_decodable_ed25519_did_key() {
        let valid = did_from_public_key(&PublicKey::from_bytes([0x42u8; 32]));
        assert!(is_owner(&valid));
        assert!(is_owner(
            "did:key:z6MkehRgf7yJbgaGfYsdoAsKdBPE3dj2CYhowQdcjqSJgvVd"
        ));

        let body = &valid["did:key:z".len()..];
        let astral_120 = String::from("did:key:") + &"\u{10000}".repeat(120);
        let non_canonical = format!("did:key:z1{body}");
        let with_fragment = format!("{valid}#key-1");
        let with_newline = format!("{valid}\n");
        let with_space = format!("{valid} ");
        for bad in [
            "did:key:",
            "did:key:z",
            "did:key:me",
            "did:key:zA",
            "did:web:example.com",
            "did:key:zQ3shokFTS3brHcDQrn82RUDfCZESWL1ZdCEJwekUDPQiYBme", // secp256k1
            "did:key:z6LSbysY2xFMRpGMhb7tFTLMpeuPRaqaWM1yECx2AtzE3KCc",  // x25519
            "did:key:z6Mk0OIl0OIl0OIl0OIl0OIl0OIl0OIl0OIl0OIl0OIl0OIl",  // non-base58 chars
            &astral_120,
            &non_canonical,
            &with_fragment,
            &with_newline,
            &with_space,
        ] {
            assert!(!is_owner(bad), "expected undecodable DID to fail: {bad:?}");
        }
    }
}
