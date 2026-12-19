//! The error catalogue (`protocol/schemas/error-codes.json`), used to turn the TypeScript error
//! class and message recorded in the cycle vectors into the stable catalogue code adapters report.

use serde_json::Value;
use std::collections::BTreeMap;
use std::path::Path;

/// `(tsKind, tsMessage)` to catalogue code, for the `engine` entries of the `matching` section.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ErrorCatalog {
    by_ts: BTreeMap<(String, String), String>,
}

impl ErrorCatalog {
    /// Reads and indexes the catalogue file.
    pub fn load(path: &Path) -> Result<Self, String> {
        let bytes = std::fs::read(path).map_err(|e| {
            format!(
                "error catalogue {}: {e} (pass --catalog FILE)",
                path.display()
            )
        })?;
        let doc: Value = serde_json::from_slice(&bytes)
            .map_err(|e| format!("error catalogue {}: {e}", path.display()))?;
        Self::from_json(&doc)
    }

    /// Indexes an already parsed catalogue.
    pub fn from_json(doc: &Value) -> Result<Self, String> {
        let entries = doc
            .get("matching")
            .and_then(Value::as_array)
            .ok_or("error catalogue has no `matching` array")?;
        let mut by_ts = BTreeMap::new();
        for e in entries {
            let get = |k: &str| e.get(k).and_then(Value::as_str);
            if get("stage") != Some("engine") {
                continue;
            }
            if let (Some(code), Some(kind), Some(msg)) =
                (get("code"), get("tsKind"), get("tsMessage"))
            {
                by_ts.insert((kind.to_owned(), msg.to_owned()), code.to_owned());
            }
        }
        if by_ts.is_empty() {
            return Err("error catalogue lists no engine errors with a tsKind/tsMessage".into());
        }
        Ok(Self { by_ts })
    }

    /// The catalogue code of a TypeScript error.
    pub fn code_for(&self, ts_kind: &str, ts_message: &str) -> Option<&str> {
        self.by_ts
            .get(&(ts_kind.to_owned(), ts_message.to_owned()))
            .map(String::as_str)
    }

    /// Number of indexed errors.
    pub fn len(&self) -> usize {
        self.by_ts.len()
    }

    /// `true` if nothing is indexed.
    pub fn is_empty(&self) -> bool {
        self.by_ts.is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn maps_ts_errors_to_codes() {
        let doc = json!({"matching": [
            {"code": "MUTINY_INVALID_NOW", "stage": "engine", "tsKind": "TypeError", "tsMessage": "Invalid now"},
            {"code": "MUTINY_CYCLE_FROZEN", "stage": "proposal"},
        ]});
        let c = ErrorCatalog::from_json(&doc).unwrap();
        assert_eq!(
            c.code_for("TypeError", "Invalid now"),
            Some("MUTINY_INVALID_NOW")
        );
        assert_eq!(c.code_for("RangeError", "Invalid now"), None);
        assert_eq!(c.len(), 1);
        assert!(ErrorCatalog::from_json(&json!({"matching": []})).is_err());
    }
}
