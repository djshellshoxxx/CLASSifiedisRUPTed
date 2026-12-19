//! Test-only reference implementations of the injected traits. The library ships none: the nonce
//! store and key resolver are the caller's.
#![allow(dead_code)]

use classrupted_core::request::{
    KeyResolver, NonceStore, NonceStoreError, ResolveError, ResolvedKey,
};
use std::collections::{BTreeMap, BTreeSet};

/// In-memory replay memory with the semantics of the canonical `createInMemoryNonceStore`
/// (without its capacity eviction): an unexpired entry is a replay, an expired one is replaced.
#[derive(Default)]
pub(crate) struct MemNonceStore {
    pub(crate) entries: BTreeMap<(String, String), i64>,
    pub(crate) fail: bool,
    pub(crate) calls: usize,
}

impl MemNonceStore {
    pub(crate) fn preload(&mut self, keyid: &str, nonce: &str, expires_at_ms: i64) {
        self.entries
            .insert((keyid.to_owned(), nonce.to_owned()), expires_at_ms);
    }
}

impl NonceStore for MemNonceStore {
    fn check_and_insert(
        &mut self,
        keyid: &str,
        nonce: &str,
        now_ms: i64,
        expires_at_ms: i64,
    ) -> Result<bool, NonceStoreError> {
        self.calls += 1;
        if self.fail {
            return Err(NonceStoreError);
        }
        let k = (keyid.to_owned(), nonce.to_owned());
        if let Some(exp) = self.entries.get(&k) {
            if *exp > now_ms {
                return Ok(false);
            }
        }
        self.entries.insert(k, expires_at_ms);
        Ok(true)
    }
}

/// Fixed key table; `throws` lists key ids whose lookup fails.
#[derive(Default)]
pub(crate) struct TableResolver {
    pub(crate) keys: BTreeMap<String, ResolvedKey>,
    pub(crate) throws: BTreeSet<String>,
}

impl KeyResolver for TableResolver {
    fn resolve(&self, keyid: &str) -> Result<Option<ResolvedKey>, ResolveError> {
        if self.throws.contains(keyid) {
            return Err(ResolveError);
        }
        Ok(self.keys.get(keyid).cloned())
    }
}
