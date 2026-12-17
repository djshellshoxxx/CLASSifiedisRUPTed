//! Strict structural validation of untrusted JSON-model values: the Rust counterpart of the zod
//! schemas used by `matchLocalCandidates` (`privateIntentCriteriaSchema`, `metadataSchema`,
//! `optionsSchema`, `publicListingSchema`).
//!
//! Strictness mirrors `z.strictObject`: unknown or missing members are failures. Length bounds follow
//! the TypeScript schema exactly: `ownerId`, `cid` and `locale` use zod 4's `z.string().min/max` rule
//! (UTF-16 units that fall back to code points near the bounds, see [`units_between`]); `query` has
//! an explicit UTF-16 unit refine on top; the kernel's `boundedString` (`title`, `description`,
//! `tags`) counts Unicode code points.

use super::text::{code_points, contains_control_or_format, utf16_len, TextNormalizer};
use super::time::parse_timestamp;
use alloc::string::String;
use alloc::vec::Vec;
use classrupted_codec::{Object, Value};

/// Maximum `query` length in UTF-16 code units (`privateIntentCriteriaSchema`).
pub const MAX_QUERY_UNITS: usize = 120;
/// Maximum number of candidates accepted per call. TS `MAX_LOCAL_MATCH_CANDIDATES`.
pub const MAX_LOCAL_MATCH_CANDIDATES: usize = 128;
/// Maximum number of blocked owners. TS `optionsSchema` (`.max(2000)`).
pub const MAX_BLOCKED_OWNERS: usize = 2000;
/// Largest `now` accepted: the maximum JavaScript `Date` value, `8.64e15` ms.
pub const MAX_NOW_MS: i64 = 8_640_000_000_000_000;

const MAX_SAFE: f64 = 9_007_199_254_740_991.0;

/// An object whose members are exactly `required` plus any subset of `optional` (zod `strictObject`).
pub(crate) fn exact_object<'a>(
    v: &'a Value,
    required: &[&str],
    optional: &[&str],
) -> Option<&'a Object> {
    let obj = v.as_object()?;
    if !required.iter().all(|k| obj.contains_key(k)) {
        return None;
    }
    if !obj
        .keys()
        .all(|k| required.contains(&k) || optional.contains(&k))
    {
        return None;
    }
    Some(obj)
}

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
    let units = utf16_len(s);
    let measured_min = if units >= min && units < min.saturating_mul(2) {
        code_points(s)
    } else {
        units
    };
    let measured_max = if units > max { code_points(s) } else { units };
    measured_min >= min && measured_max <= max
}

/// `z.string().min(9).max(128).startsWith('did:key:')`, the matcher's `owner` (`requireMin`) and the
/// projection's `ownerId` (no minimum).
pub(crate) fn is_owner(s: &str, min_units: usize) -> bool {
    s.starts_with("did:key:") && units_between(s, min_units, 128)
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
fn is_clean_text(s: &str, min: usize, max: usize, text: &dyn TextNormalizer) -> bool {
    let n = code_points(s);
    n >= min && n <= max && text.is_nfc(s) && !contains_control_or_format(s)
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

/// `privateIntentCriteriaSchema` (plus the pre-checks of the matcher: at most 6 members, query a
/// string of at most 120 units). `None` means `VALIDATION_FAILED`.
pub(crate) fn parse_criteria(v: &Value, text: &dyn TextNormalizer) -> Option<Criteria> {
    let obj = exact_object(
        v,
        &[],
        &[
            "query",
            "categoryId",
            "kind",
            "condition",
            "regionCell",
            "price",
        ],
    )?;
    let query = match obj.get("query") {
        None => String::new(),
        Some(q) => {
            let q = string_of(q)?;
            if utf16_len(q) > MAX_QUERY_UNITS || !text.is_nfc(q) || contains_control_or_format(q) {
                return None;
            }
            String::from(q)
        }
    };
    let category_id = match obj.get("categoryId") {
        None => None,
        Some(c) => Some(String::from(string_of(c).filter(|c| is_uuid_v7(c))?)),
    };
    let kind = match obj.get("kind") {
        None => None,
        Some(k) => Some(Kind::parse(string_of(k)?)?),
    };
    let condition = match obj.get("condition") {
        None => None,
        Some(c) => Some(Condition::parse(string_of(c)?)?),
    };
    let region_cell = match obj.get("regionCell") {
        None => None,
        Some(r) => Some(String::from(string_of(r).filter(|r| is_region_cell(r))?)),
    };
    let price = match obj.get("price") {
        None => None,
        Some(p) => Some(parse_price(p)?),
    };
    Some(Criteria {
        query,
        category_id,
        kind,
        condition,
        region_cell,
        price,
    })
}

fn parse_price(v: &Value) -> Option<PriceFilter> {
    let obj = exact_object(v, &["currency"], &["min", "max"])?;
    let currency = string_of(obj.get("currency")?).filter(|c| is_currency(c))?;
    let bound = |key: &str| -> Option<Option<String>> {
        match obj.get(key) {
            None => Some(None),
            Some(x) => string_of(x)
                .filter(|x| is_amount(x))
                .map(|x| Some(String::from(x))),
        }
    };
    let min = bound("min")?;
    let max = bound("max")?;
    if let (Some(lo), Some(hi)) = (&min, &max) {
        if !amounts_ordered(lo, hi) {
            return None;
        }
    }
    Some(PriceFilter {
        currency: String::from(currency),
        min,
        max,
    })
}

/// A validated public listing projection (`publicListingSchema`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Listing {
    pub(crate) owner_id: String,
    pub(crate) listing_id: String,
    pub(crate) revision: i64,
    pub(crate) kind: Kind,
    pub(crate) title: String,
    pub(crate) description: String,
    pub(crate) category_id: String,
    pub(crate) condition: Option<Condition>,
    pub(crate) tags: Vec<String>,
    pub(crate) region_cell: String,
    pub(crate) available: bool,
    pub(crate) value: Option<(String, String)>,
    pub(crate) expires_at_ms: i64,
}

/// `publicListingSchema` including both refinements. `None` means `VALIDATION_FAILED`.
pub(crate) fn parse_listing(v: &Value, text: &dyn TextNormalizer) -> Option<Listing> {
    let obj = exact_object(
        v,
        &[
            "listingId",
            "ownerId",
            "revision",
            "kind",
            "title",
            "description",
            "categoryId",
            "tags",
            "locale",
            "regionCell",
            "barterOptIn",
            "availability",
            "expiresAt",
        ],
        &["condition", "value"],
    )?;
    let listing_id = string_of(obj.get("listingId")?).filter(|s| is_uuid_v7(s))?;
    let owner_id = string_of(obj.get("ownerId")?).filter(|s| is_owner(s, 0))?;
    let revision = safe_integer(obj.get("revision")?).filter(|r| *r >= 1)?;
    let kind = Kind::parse(string_of(obj.get("kind")?)?)?;
    let title = string_of(obj.get("title")?).filter(|s| is_clean_text(s, 3, 120, text))?;
    let description =
        string_of(obj.get("description")?).filter(|s| (10..=5000).contains(&code_points(s)))?;
    let category_id = string_of(obj.get("categoryId")?).filter(|s| is_uuid_v7(s))?;
    let condition = match obj.get("condition") {
        None => None,
        Some(c) => Some(Condition::parse(string_of(c)?)?),
    };
    let tags_raw = obj.get("tags")?.as_array()?;
    if tags_raw.len() > 10 {
        return None;
    }
    let mut tags = Vec::with_capacity(tags_raw.len());
    for t in tags_raw {
        tags.push(String::from(
            string_of(t).filter(|s| is_clean_text(s, 2, 30, text))?,
        ));
    }
    string_of(obj.get("locale")?).filter(|s| units_between(s, 2, 35))?;
    let region_cell = string_of(obj.get("regionCell")?).filter(|s| is_region_cell(s))?;
    obj.get("barterOptIn")?.as_bool()?;
    let available = match string_of(obj.get("availability")?)? {
        "available" => true,
        "unavailable" => false,
        _ => return None,
    };
    let value = match obj.get("value") {
        None => None,
        Some(m) => {
            let money = exact_object(m, &["amount", "currency"], &[])?;
            let amount = string_of(money.get("amount")?).filter(|a| is_amount(a))?;
            let currency = string_of(money.get("currency")?).filter(|c| is_currency(c))?;
            Some((String::from(amount), String::from(currency)))
        }
    };
    let expires_at_ms = parse_timestamp(string_of(obj.get("expiresAt")?)?)?;
    if !(kind == Kind::Wanted || condition.is_some()) || !(kind != Kind::Sell || value.is_some()) {
        return None;
    }
    Some(Listing {
        owner_id: String::from(owner_id),
        listing_id: String::from(listing_id),
        revision,
        kind,
        title: String::from(title),
        description: String::from(description),
        category_id: String::from(category_id),
        condition,
        tags,
        region_cell: String::from(region_cell),
        available,
        value,
        expires_at_ms,
    })
}

/// The retained-listing wrapper around a (possibly absent) projection (`metadataSchema` plus the
/// evidence consistency rules). The projection itself is validated separately because the reference
/// matcher checks for duplicates between the two steps.
#[derive(Debug)]
pub(crate) struct Meta<'a> {
    pub(crate) owner_id: String,
    pub(crate) listing_id: String,
    pub(crate) remote_revision: i64,
    pub(crate) cid: String,
    pub(crate) projection: &'a Value,
    pub(crate) conflicted: bool,
}

/// `metadataSchema` (strict, nine members) and the evidence rules: `evidenceCids` as long as
/// `envelopes`, its first entry equal to `cid`, and `conflicted` true exactly when two different
/// evidence cids are present.
pub(crate) fn parse_meta(v: &Value) -> Option<Meta<'_>> {
    let obj = exact_object(
        v,
        &[
            "ownerId",
            "listingId",
            "remoteRevision",
            "cid",
            "envelopes",
            "projection",
            "observedAt",
            "conflicted",
            "evidenceCids",
        ],
        &[],
    )?;
    let owner_id = string_of(obj.get("ownerId")?).filter(|s| is_owner(s, 9))?;
    let listing_id = string_of(obj.get("listingId")?).filter(|s| is_uuid_v7(s))?;
    let remote_revision = safe_integer(obj.get("remoteRevision")?).filter(|r| *r >= 1)?;
    let cid = string_of(obj.get("cid")?).filter(|s| is_cid(s))?;
    let envelopes = obj
        .get("envelopes")?
        .as_array()
        .filter(|a| (1..=2).contains(&a.len()))?;
    let projection = obj.get("projection")?;
    string_of(obj.get("observedAt")?).filter(|s| is_timestamp(s))?;
    let conflicted = obj.get("conflicted")?.as_bool()?;
    let evidence_raw = obj
        .get("evidenceCids")?
        .as_array()
        .filter(|a| (1..=2).contains(&a.len()))?;
    let mut evidence: Vec<&str> = Vec::with_capacity(2);
    for e in evidence_raw {
        evidence.push(string_of(e).filter(|s| is_cid(s))?);
    }
    if evidence.len() != envelopes.len() || evidence.first() != Some(&cid) {
        return None;
    }
    let differs = evidence.len() == 2 && evidence.first() != evidence.get(1);
    if conflicted != differs {
        return None;
    }
    Some(Meta {
        owner_id: String::from(owner_id),
        listing_id: String::from(listing_id),
        remote_revision,
        cid: String::from(cid),
        projection,
        conflicted,
    })
}

/// Validated options.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ParsedOptions {
    pub(crate) owner_id: String,
    pub(crate) now: i64,
    pub(crate) blocked: alloc::collections::BTreeSet<String>,
}

/// Host-supplied options of one matching call.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct LocalMatchOptions<'a> {
    /// The caller's own principal: `did:key:` plus at least one character, 9..=128 Unicode **code
    /// points** (zod 4's `string().min(9).max(128)` counts UTF-16 units but switches to code points at
    /// the bounds, so an owner of 128 astral characters is accepted; pinned by the vector grid). Its
    /// own listings are skipped.
    pub owner_id: &'a str,
    /// Current time, milliseconds since the epoch, `0..=8.64e15`.
    pub now: i64,
    /// Owners whose listings are skipped (at most 2000, each a valid owner id).
    pub blocked_owners: Option<&'a [String]>,
}

impl ParsedOptions {
    pub(crate) fn from_typed(o: &LocalMatchOptions<'_>) -> Option<Self> {
        if !is_owner(o.owner_id, 9) || !(0..=MAX_NOW_MS).contains(&o.now) {
            return None;
        }
        let mut blocked = alloc::collections::BTreeSet::new();
        if let Some(list) = o.blocked_owners {
            if list.len() > MAX_BLOCKED_OWNERS || !list.iter().all(|b| is_owner(b, 9)) {
                return None;
            }
            blocked.extend(list.iter().cloned());
        }
        Some(Self {
            owner_id: String::from(o.owner_id),
            now: o.now,
            blocked,
        })
    }

    /// `optionsSchema` for an untrusted options object (`signal` is a separate parameter).
    pub(crate) fn from_value(v: &Value) -> Option<Self> {
        let obj = exact_object(v, &["ownerId", "now"], &["blockedOwners"])?;
        let owner_id = string_of(obj.get("ownerId")?).filter(|s| is_owner(s, 9))?;
        let now = safe_integer(obj.get("now")?).filter(|n| (0..=MAX_NOW_MS).contains(n))?;
        let mut blocked = alloc::collections::BTreeSet::new();
        if let Some(list) = obj.get("blockedOwners") {
            let list = list.as_array().filter(|a| a.len() <= MAX_BLOCKED_OWNERS)?;
            for b in list {
                blocked.insert(String::from(string_of(b).filter(|s| is_owner(s, 9))?));
            }
        }
        Some(Self {
            owner_id: String::from(owner_id),
            now,
            blocked,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::{is_cid, is_owner, safe_integer, units_between};
    use alloc::string::String;
    use classrupted_codec::Value;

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
        // the owner bound: 120 astral characters after `did:key:` are 248 units, 128 code points
        let owner = |n: usize| String::from("did:key:") + &astral(n);
        assert!(is_owner(&owner(120), 9));
        assert!(!is_owner(&owner(121), 9));
        assert!(is_cid(&astral(200)));
        assert!(!is_cid(&astral(201)));
        assert!(!is_cid(""));
    }
}
