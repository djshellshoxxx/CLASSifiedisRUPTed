//! The library's own JSON value model (no serde).

use crate::error::CodecError;
use crate::ABSOLUTE_MAX_DEPTH;
use alloc::collections::BTreeSet;
use alloc::string::String;
use alloc::vec::Vec;

/// A JSON value. Numbers are IEEE-754 doubles, exactly as in JavaScript.
///
/// # Nesting of hand-built values
///
/// The parser ([`crate::parse_strict`]) never produces nesting deeper than its `max_depth`
/// (at most [`ABSOLUTE_MAX_DEPTH`], 256). A `Value` you assemble yourself has no such bound, and
/// the derived [`Clone`], [`PartialEq`], [`Debug`](core::fmt::Debug) and, above all, the compiler
/// generated `Drop` of this type recurse once per nesting level, so a deep enough value
/// overflows the stack and **aborts the process** when it is cloned, compared, printed or
/// dropped. "Deep enough" depends on the stack of the thread, not on this crate, and it is far
/// below what a default 8 MiB main stack suggests. Measured on x86_64 Linux, release build,
/// approximate depths at which the operation aborts (debug builds abort sooner):
///
/// | operation | 8 MiB (main thread) | 2 MiB thread | 256 KiB thread |
/// |---|---|---|---|
/// | drop (arrays / objects) | about 85,000 / 133,000 | about 21,500 / 33,000 | about 2,700 / 4,000 |
/// | `clone` | about 48,000 | about 12,000 | about 1,500 |
/// | `==` (arrays / objects) | about 266,000 / 180,000 | about 65,000 / 44,000 | about 8,000 / 5,000 |
/// | `{:?}` (arrays / objects) | about 25,000 / 11,000 | about 6,400 / 2,800 | about 1,000 |
///
/// Only a depth of at most [`ABSOLUTE_MAX_DEPTH`] is safe on a small stack. A value that is
/// already too deep cannot be made safe by this crate (implementing `Drop` would forbid moving
/// fields out of the enum), and that includes dropping a value that
/// [`Value::check_nesting`] has just rejected: it is the caller's value, so the caller's `Drop`
/// aborts. An integrator therefore has to enforce a depth of at most 256 (better, at most the
/// `max_depth` it passes to this library) **at construction**, or build `Value`s only through the
/// parser; a self-chosen cap such as 10,000 is not safe on a small stack.
///
/// What this crate does guarantee: [`crate::canonicalize`] checks `max_depth` (at most
/// [`ABSOLUTE_MAX_DEPTH`]) before it descends, so it never recurses deeper than that; and every
/// function of `classrupted-core` that accepts a caller-built value (`verify_envelope`,
/// `sign_envelope`, `Envelope::to_canonical_json`, `cid_of`, `signing_bytes`) first walks it
/// iteratively ([`Value::check_nesting`]) and fails closed with [`CodecError::DepthExceeded`]
/// before it clones or recurses. At the largest legal depth (256) those operations need about
/// 64 KiB of stack in a release build and about 512 KiB in a debug build (x86_64); with the
/// default `max_depth` of 32 far less. So: build values from untrusted data only through the
/// parser, or call [`Value::check_nesting`] while you build, and never construct nesting you did
/// not bound.
#[derive(Clone, Debug, PartialEq)]
pub enum Value {
    /// `null`
    Null,
    /// `true` / `false`
    Bool(bool),
    /// A number (finite when produced by the parser).
    Number(f64),
    /// A string (always well-formed Unicode: lone surrogates cannot be represented).
    String(String),
    /// An array.
    Array(Vec<Value>),
    /// An object with unique member names.
    Object(Object),
}

impl Value {
    /// The members if this is an object.
    pub fn as_object(&self) -> Option<&Object> {
        match self {
            Value::Object(o) => Some(o),
            _ => None,
        }
    }

    /// The elements if this is an array.
    pub fn as_array(&self) -> Option<&[Value]> {
        match self {
            Value::Array(a) => Some(a),
            _ => None,
        }
    }

    /// The text if this is a string.
    pub fn as_str(&self) -> Option<&str> {
        match self {
            Value::String(s) => Some(s),
            _ => None,
        }
    }

    /// The number if this is a number.
    pub fn as_f64(&self) -> Option<f64> {
        match self {
            Value::Number(n) => Some(*n),
            _ => None,
        }
    }

    /// The boolean if this is a boolean.
    pub fn as_bool(&self) -> Option<bool> {
        match self {
            Value::Bool(b) => Some(*b),
            _ => None,
        }
    }

    /// `true` for `null`.
    pub fn is_null(&self) -> bool {
        matches!(self, Value::Null)
    }

    /// The number as an exact integer, if it is one and within `i64` range — the equivalent of a
    /// JS `Number.isInteger(x)` check followed by a range check.
    pub fn as_integer(&self) -> Option<i64> {
        let n = self.as_f64()?;
        f64_as_integer(n)
    }

    /// Checks, **without recursion**, that no container is nested deeper than
    /// [`ABSOLUTE_MAX_DEPTH`] (the root container is at depth 1; scalars have no depth).
    ///
    /// This is the guard that makes the later, recursive steps (cloning, canonicalization, drop)
    /// safe to run on a value of unknown origin: it uses an explicit stack of at most
    /// `ABSOLUTE_MAX_DEPTH` iterators and stops at the first container that is too deep, so it
    /// needs `O(ABSOLUTE_MAX_DEPTH)` memory and `O(n)` time at worst, whatever the depth. It does
    /// not look at `max_depth` options: a value that passes may still exceed a stricter
    /// `max_depth`, which [`crate::canonicalize`] enforces exactly.
    ///
    /// # Errors
    ///
    /// [`CodecError::DepthExceeded`] if a container sits deeper than [`ABSOLUTE_MAX_DEPTH`].
    ///
    /// ```
    /// use classrupted_codec::{CodecError, Value};
    ///
    /// let mut v = Value::Null;
    /// for _ in 0..1_000 {
    ///     v = Value::Array(vec![v]);
    /// }
    /// assert_eq!(v.check_nesting(), Err(CodecError::DepthExceeded));
    /// // Dropping `v` would recurse 1,000 levels; deeper values must be `mem::forget`-ten (a
    /// // value this guard rejected is still dropped by its owner, see the `Value` docs).
    /// ```
    pub fn check_nesting(&self) -> Result<(), CodecError> {
        match self {
            Value::Array(items) => walk_nesting(Cursor::Array(items.iter())),
            Value::Object(obj) => obj.check_nesting(),
            _ => Ok(()),
        }
    }
}

/// An iterator over the children of one container, the frame of the explicit stack used by
/// [`Value::check_nesting`].
enum Cursor<'a> {
    Array(core::slice::Iter<'a, Value>),
    Object(core::slice::Iter<'a, (String, Value)>),
}

fn walk_nesting(root: Cursor<'_>) -> Result<(), CodecError> {
    // `stack.len()` is the depth of the container whose children are being visited.
    let mut stack: Vec<Cursor<'_>> = Vec::new();
    stack.push(root);
    while let Some(top) = stack.last_mut() {
        let next = match top {
            Cursor::Array(it) => it.next(),
            Cursor::Object(it) => it.next().map(|(_, v)| v),
        };
        let child = match next {
            None => {
                stack.pop();
                continue;
            }
            Some(Value::Array(items)) => Cursor::Array(items.iter()),
            Some(Value::Object(obj)) => Cursor::Object(obj.members.iter()),
            Some(_) => continue,
        };
        if stack.len() >= ABSOLUTE_MAX_DEPTH {
            return Err(CodecError::DepthExceeded);
        }
        stack.push(child);
    }
    Ok(())
}

/// `Some(n as i64)` iff `n` is an integer-valued double in `[-2^63, 2^63)`.
pub(crate) fn f64_as_integer(n: f64) -> Option<i64> {
    if !n.is_finite() {
        return None;
    }
    // 2^63 as f64 is exact; i64::MIN as f64 is -2^63 exactly.
    if !(-9_223_372_036_854_775_808.0..9_223_372_036_854_775_808.0).contains(&n) {
        return None;
    }
    let i = n as i64;
    if (i as f64) == n {
        Some(i)
    } else {
        None
    }
}

/// `true` iff `n` is finite and integer-valued (JS `Number.isInteger`), at any magnitude.
pub(crate) fn is_integer(n: f64) -> bool {
    if !n.is_finite() {
        return false;
    }
    // Every double with magnitude >= 2^52 is an integer.
    if n >= 4_503_599_627_370_496.0 || n <= -4_503_599_627_370_496.0 {
        return true;
    }
    (n as i64) as f64 == n
}

/// A JSON object: members in insertion order with **unique** names.
///
/// Canonical order is imposed by [`crate::canonicalize`], not by this type. `PartialEq` is
/// member-order sensitive; compare canonical forms for JSON-semantic equality.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Object {
    members: Vec<(String, Value)>,
}

impl Object {
    /// An empty object.
    pub fn new() -> Self {
        Self {
            members: Vec::new(),
        }
    }

    /// Builds an object from members, rejecting duplicate names ([`CodecError::DuplicateKey`]).
    pub fn from_members(members: Vec<(String, Value)>) -> Result<Self, CodecError> {
        let mut seen: BTreeSet<&str> = BTreeSet::new();
        for (k, _) in &members {
            if !seen.insert(k.as_str()) {
                return Err(CodecError::DuplicateKey);
            }
        }
        Ok(Self { members })
    }

    /// Wraps members already known to be unique (parser-internal).
    pub(crate) fn from_unique_members(members: Vec<(String, Value)>) -> Self {
        Self { members }
    }

    /// Number of members.
    pub fn len(&self) -> usize {
        self.members.len()
    }

    /// `true` if there are no members.
    pub fn is_empty(&self) -> bool {
        self.members.is_empty()
    }

    /// Looks a member up by exact name.
    pub fn get(&self, key: &str) -> Option<&Value> {
        self.members.iter().find(|(k, _)| k == key).map(|(_, v)| v)
    }

    /// `true` if a member with this exact name exists.
    pub fn contains_key(&self, key: &str) -> bool {
        self.get(key).is_some()
    }

    /// Sets a member, replacing (and returning) the previous value if the name exists.
    pub fn insert(&mut self, key: String, value: Value) -> Option<Value> {
        for (k, v) in &mut self.members {
            if *k == key {
                return Some(core::mem::replace(v, value));
            }
        }
        self.members.push((key, value));
        None
    }

    /// Removes a member, returning its value.
    pub fn remove(&mut self, key: &str) -> Option<Value> {
        let idx = self.members.iter().position(|(k, _)| k == key)?;
        Some(self.members.remove(idx).1)
    }

    /// Iterates members in insertion order.
    pub fn iter(&self) -> core::slice::Iter<'_, (String, Value)> {
        self.members.iter()
    }

    /// Iterates member names in insertion order.
    pub fn keys(&self) -> impl Iterator<Item = &str> {
        self.members.iter().map(|(k, _)| k.as_str())
    }

    /// [`Value::check_nesting`] for this object (the object itself is the root container, depth 1).
    ///
    /// # Errors
    ///
    /// [`CodecError::DepthExceeded`] if a container sits deeper than [`ABSOLUTE_MAX_DEPTH`].
    pub fn check_nesting(&self) -> Result<(), CodecError> {
        walk_nesting(Cursor::Object(self.members.iter()))
    }
}

impl<'a> IntoIterator for &'a Object {
    type Item = &'a (String, Value);
    type IntoIter = core::slice::Iter<'a, (String, Value)>;
    fn into_iter(self) -> Self::IntoIter {
        self.members.iter()
    }
}
