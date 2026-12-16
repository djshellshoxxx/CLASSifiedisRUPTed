//! The library's own JSON value model (no serde).

use crate::error::CodecError;
use alloc::collections::BTreeSet;
use alloc::string::String;
use alloc::vec::Vec;

/// A JSON value. Numbers are IEEE-754 doubles, exactly as in JavaScript.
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
}

impl<'a> IntoIterator for &'a Object {
    type Item = &'a (String, Value);
    type IntoIter = core::slice::Iter<'a, (String, Value)>;
    fn into_iter(self) -> Self::IntoIter {
        self.members.iter()
    }
}
