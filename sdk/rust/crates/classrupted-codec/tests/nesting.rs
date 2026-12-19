//! Nesting of hand-built values: the iterative guard (`check_nesting`) and the bound on
//! `canonicalize`'s own recursion. A hostile value is built iteratively and then `mem::forget`-ten:
//! the derived `Drop` of `Value` is recursive and cannot be fixed from inside the crate (see the
//! `Value` documentation).
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use classrupted_codec::{
    canonicalize, canonicalize_bytes, CanonOptions, CodecError, Object, Value, ABSOLUTE_MAX_DEPTH,
};

const HOSTILE_DEPTH: usize = 1_000_000;

fn deep_array(depth: usize) -> Value {
    let mut v = Value::Null;
    for _ in 0..depth {
        v = Value::Array(vec![v]);
    }
    v
}

fn deep_object(depth: usize) -> Value {
    let mut v = Value::Null;
    for _ in 0..depth {
        let mut o = Object::new();
        o.insert("a".into(), v);
        v = Value::Object(o);
    }
    v
}

#[test]
fn boundary_is_absolute_max_depth_for_arrays_and_objects() {
    assert_eq!(ABSOLUTE_MAX_DEPTH, 256);
    for build in [deep_array, deep_object] {
        assert_eq!(build(ABSOLUTE_MAX_DEPTH).check_nesting(), Ok(()));
        assert_eq!(
            build(ABSOLUTE_MAX_DEPTH + 1).check_nesting(),
            Err(CodecError::DepthExceeded)
        );
    }
}

#[test]
fn scalars_and_empty_containers_have_no_depth_problem() {
    for v in [
        Value::Null,
        Value::Bool(true),
        Value::Number(1.0),
        Value::String("x".into()),
        Value::Array(vec![]),
        Value::Object(Object::new()),
    ] {
        assert_eq!(v.check_nesting(), Ok(()));
    }
}

#[test]
fn object_root_is_depth_one() {
    // an object holding 255 arrays: 1 + 255 = 256 levels (accepted); 256 arrays: 257 (rejected)
    let with = |n: usize| {
        let mut o = Object::new();
        o.insert("x".into(), deep_array(n));
        o
    };
    assert_eq!(with(ABSOLUTE_MAX_DEPTH - 1).check_nesting(), Ok(()));
    assert_eq!(
        with(ABSOLUTE_MAX_DEPTH).check_nesting(),
        Err(CodecError::DepthExceeded)
    );
}

#[test]
fn the_deep_branch_is_found_wherever_it_sits() {
    // wide-and-shallow siblings first, the hostile branch last (and in the middle of an object)
    let mut items: Vec<Value> = (0..1000).map(|i| Value::Number(i as f64)).collect();
    items.push(Value::Array(vec![]));
    items.push(deep_array(ABSOLUTE_MAX_DEPTH + 1));
    items.push(Value::Null);
    assert_eq!(
        Value::Array(items).check_nesting(),
        Err(CodecError::DepthExceeded)
    );

    let mut o = Object::new();
    o.insert("a".into(), Value::Null);
    o.insert("b".into(), deep_object(ABSOLUTE_MAX_DEPTH + 1));
    o.insert("c".into(), Value::Null);
    assert_eq!(o.check_nesting(), Err(CodecError::DepthExceeded));
}

#[test]
fn a_very_wide_value_is_not_a_depth_problem() {
    let wide = Value::Array(vec![Value::Array(vec![Value::Null]); 200_000]);
    assert_eq!(wide.check_nesting(), Ok(()));
}

#[test]
fn million_deep_values_are_rejected_without_recursion() {
    for build in [deep_array, deep_object] {
        let v = build(HOSTILE_DEPTH);
        assert_eq!(v.check_nesting(), Err(CodecError::DepthExceeded));
        if let Value::Object(o) = &v {
            assert_eq!(o.check_nesting(), Err(CodecError::DepthExceeded));
        }
        std::mem::forget(v);
    }
}

#[test]
fn canonicalize_bounds_its_own_recursion_by_max_depth() {
    // `canonicalize` never descends past `max_depth` (at most ABSOLUTE_MAX_DEPTH), so a hostile
    // value fails closed with the ordinary depth error, with default and maximal options.
    for build in [deep_array, deep_object] {
        let v = build(HOSTILE_DEPTH);
        for max_depth in [1, 32, ABSOLUTE_MAX_DEPTH] {
            let o = CanonOptions {
                max_depth,
                ..CanonOptions::default()
            };
            assert_eq!(canonicalize(&v, &o), Err(CodecError::DepthExceeded));
            assert_eq!(canonicalize_bytes(&v, &o), Err(CodecError::DepthExceeded));
        }
        // an option above the hard bound is rejected as an option, never honoured
        let o = CanonOptions {
            max_depth: ABSOLUTE_MAX_DEPTH + 1,
            ..CanonOptions::default()
        };
        assert_eq!(canonicalize(&v, &o), Err(CodecError::InvalidOption));
        std::mem::forget(v);
    }
}
