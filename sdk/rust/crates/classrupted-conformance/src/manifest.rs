//! Vector manifest (`protocol/test-vectors/manifest.json`) and the verified vector loader.
//!
//! Every vector file a suite reads is hashed with the SDK's SHA-256 and compared with the
//! manifest before it is parsed, so a conformance run can never silently use edited vectors.

use crate::util::hex_encode;
use classrupted_crypto::sha256;
use serde_json::Value;
use std::fmt;
use std::path::{Path, PathBuf};

/// Name of the manifest inside the vector directory.
pub const MANIFEST_FILE: &str = "manifest.json";

/// Why a vector file or the manifest could not be used.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum VectorError {
    /// File could not be read.
    Io(String),
    /// File is not valid JSON, or the manifest has the wrong shape.
    Format(String),
    /// The path is not listed in the manifest.
    NotInManifest(String),
    /// The file's SHA-256 differs from the manifest.
    HashMismatch {
        /// Manifest-relative path.
        path: String,
        /// Digest the manifest records.
        expected: String,
        /// Digest of the file on disk.
        actual: String,
    },
    /// The file's size differs from the manifest.
    SizeMismatch {
        /// Manifest-relative path.
        path: String,
        /// Size the manifest records.
        expected: u64,
        /// Size on disk.
        actual: u64,
    },
    /// The relative path escapes the vector directory.
    BadPath(String),
}

impl fmt::Display for VectorError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            VectorError::Io(m) => write!(f, "i/o: {m}"),
            VectorError::Format(m) => write!(f, "format: {m}"),
            VectorError::NotInManifest(p) => write!(f, "{p}: not listed in {MANIFEST_FILE}"),
            VectorError::HashMismatch {
                path,
                expected,
                actual,
            } => write!(
                f,
                "{path}: sha256 {actual} but the manifest says {expected}"
            ),
            VectorError::SizeMismatch {
                path,
                expected,
                actual,
            } => write!(f, "{path}: {actual} bytes but the manifest says {expected}"),
            VectorError::BadPath(p) => write!(f, "{p}: path escapes the vector directory"),
        }
    }
}

impl std::error::Error for VectorError {}

/// One manifest entry (the members the runner needs; the file carries more).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Entry {
    /// Path relative to the vector directory, `/`-separated.
    pub path: String,
    /// Lower-case hex SHA-256 of the file.
    pub sha256: String,
    /// File size in bytes.
    pub bytes: u64,
    /// Number of cases by the generator's counting rule.
    pub case_count: u64,
    /// Suite id recorded in (or assigned to) the file.
    pub suite: String,
    /// `oracle-derived`, `rfc` or `app-fixture-mirror`.
    pub kind: String,
}

/// The parsed manifest.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Manifest {
    /// Entries in manifest order (sorted by path).
    pub entries: Vec<Entry>,
    /// SHA-256 (hex) of the manifest file itself.
    pub sha256: String,
}

fn str_member(o: &Value, k: &str) -> Result<String, VectorError> {
    o.get(k)
        .and_then(Value::as_str)
        .map(str::to_owned)
        .ok_or_else(|| VectorError::Format(format!("manifest entry member `{k}` is not a string")))
}

fn num_member(o: &Value, k: &str) -> Result<u64, VectorError> {
    o.get(k)
        .and_then(Value::as_u64)
        .ok_or_else(|| VectorError::Format(format!("manifest entry member `{k}` is not a count")))
}

impl Manifest {
    /// Parses manifest bytes.
    pub fn parse(bytes: &[u8]) -> Result<Self, VectorError> {
        let doc: Value = serde_json::from_slice(bytes)
            .map_err(|e| VectorError::Format(format!("{MANIFEST_FILE}: {e}")))?;
        if doc.get("hash").and_then(Value::as_str) != Some("sha256") {
            return Err(VectorError::Format(
                "manifest `hash` must be \"sha256\"".into(),
            ));
        }
        let list = doc
            .get("vectors")
            .and_then(Value::as_array)
            .ok_or_else(|| VectorError::Format("manifest `vectors` is not an array".into()))?;
        let mut entries = Vec::with_capacity(list.len());
        for e in list {
            entries.push(Entry {
                path: str_member(e, "path")?,
                sha256: str_member(e, "sha256")?,
                bytes: num_member(e, "bytes")?,
                case_count: num_member(e, "caseCount")?,
                suite: str_member(e, "suite")?,
                kind: str_member(e, "kind")?,
            });
        }
        Ok(Self {
            entries,
            sha256: hex_encode(&sha256(bytes)),
        })
    }

    /// The entry for `path`.
    pub fn entry(&self, path: &str) -> Option<&Entry> {
        self.entries.iter().find(|e| e.path == path)
    }

    /// Checks `bytes` (the content of `path`) against the manifest.
    pub fn verify(&self, path: &str, bytes: &[u8]) -> Result<(), VectorError> {
        let e = self
            .entry(path)
            .ok_or_else(|| VectorError::NotInManifest(path.to_owned()))?;
        let actual_len = bytes.len() as u64;
        if actual_len != e.bytes {
            return Err(VectorError::SizeMismatch {
                path: path.to_owned(),
                expected: e.bytes,
                actual: actual_len,
            });
        }
        let actual = hex_encode(&sha256(bytes));
        if actual != e.sha256 {
            return Err(VectorError::HashMismatch {
                path: path.to_owned(),
                expected: e.sha256.clone(),
                actual,
            });
        }
        Ok(())
    }
}

/// A vector directory with an optional verified manifest.
#[derive(Clone, Debug)]
pub struct VectorStore {
    dir: PathBuf,
    manifest: Option<Manifest>,
}

impl VectorStore {
    /// Opens `dir`. With `verify`, `manifest.json` must exist and every later [`load`](Self::load)
    /// is checked against it; without it files are read unchecked (development only).
    pub fn open(dir: &Path, verify: bool) -> Result<Self, VectorError> {
        let manifest = if verify {
            let p = dir.join(MANIFEST_FILE);
            let bytes =
                std::fs::read(&p).map_err(|e| VectorError::Io(format!("{}: {e}", p.display())))?;
            Some(Manifest::parse(&bytes)?)
        } else {
            None
        };
        Ok(Self {
            dir: dir.to_path_buf(),
            manifest,
        })
    }

    /// The vector directory.
    pub fn dir(&self) -> &Path {
        &self.dir
    }

    /// The manifest, if verification is on.
    pub fn manifest(&self) -> Option<&Manifest> {
        self.manifest.as_ref()
    }

    /// Reads, verifies (if on) and parses a vector file.
    pub fn load(&self, rel: &str) -> Result<Value, VectorError> {
        let bytes = self.read(rel)?;
        serde_json::from_slice(&bytes).map_err(|e| VectorError::Format(format!("{rel}: {e}")))
    }

    /// Reads and verifies the raw bytes of a vector file.
    pub fn read(&self, rel: &str) -> Result<Vec<u8>, VectorError> {
        if rel.contains('\\')
            || rel.contains(':')
            || rel.split('/').any(|c| c == ".." || c.is_empty())
            || rel.starts_with('/')
        {
            return Err(VectorError::BadPath(rel.to_owned()));
        }
        let p = self.dir.join(rel);
        let bytes =
            std::fs::read(&p).map_err(|e| VectorError::Io(format!("{}: {e}", p.display())))?;
        if let Some(m) = &self.manifest {
            m.verify(rel, &bytes)?;
        }
        Ok(bytes)
    }

    /// Verifies every file the manifest lists; returns how many were checked.
    pub fn verify_all(&self) -> Result<usize, Vec<VectorError>> {
        let Some(m) = &self.manifest else {
            return Err(vec![VectorError::Format(
                "manifest verification is off".into(),
            )]);
        };
        let errors: Vec<VectorError> = m
            .entries
            .iter()
            .filter_map(|e| self.read(&e.path).err())
            .collect();
        if errors.is_empty() {
            Ok(m.entries.len())
        } else {
            Err(errors)
        }
    }
}

/// Finds the vector directory: `explicit`, then `$CR_VECTORS_DIR`, then the checkout this crate
/// was built from, then `protocol/test-vectors` above the current directory.
pub fn locate_vectors(explicit: Option<&Path>) -> Option<PathBuf> {
    if let Some(p) = explicit {
        return Some(p.to_path_buf());
    }
    if let Some(p) = std::env::var_os("CR_VECTORS_DIR") {
        return Some(PathBuf::from(p));
    }
    let built = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../../protocol/test-vectors");
    if built.join(MANIFEST_FILE).is_file() {
        return Some(built);
    }
    let mut cur = std::env::current_dir().ok()?;
    loop {
        let cand = cur.join("protocol").join("test-vectors");
        if cand.join(MANIFEST_FILE).is_file() {
            return Some(cand);
        }
        if !cur.pop() {
            return None;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(sha: &str, bytes: u64) -> Vec<u8> {
        format!(
            r#"{{"manifestVersion":1,"hash":"sha256","vectors":[{{"path":"a/b.json","sha256":"{sha}","bytes":{bytes},"caseCount":1,"suite":"s","kind":"rfc"}}]}}"#
        )
        .into_bytes()
    }

    #[test]
    fn verifies_hash_and_size() {
        let data = b"{\"x\":1}";
        let good = hex_encode(&sha256(data));
        let m = Manifest::parse(&sample(&good, data.len() as u64)).unwrap();
        assert_eq!(m.verify("a/b.json", data), Ok(()));
        assert!(matches!(
            m.verify("a/b.json", b"{\"x\":2}"),
            Err(VectorError::HashMismatch { .. })
        ));
        assert!(matches!(
            m.verify("a/b.json", b"{\"x\":1} "),
            Err(VectorError::SizeMismatch { .. })
        ));
        assert!(matches!(
            m.verify("other.json", data),
            Err(VectorError::NotInManifest(_))
        ));
    }

    #[test]
    fn rejects_malformed_manifest() {
        assert!(Manifest::parse(b"[]").is_err());
        assert!(Manifest::parse(br#"{"hash":"md5","vectors":[]}"#).is_err());
        assert!(Manifest::parse(br#"{"hash":"sha256","vectors":[{"path":"x"}]}"#).is_err());
    }

    #[test]
    fn rejects_escaping_paths() {
        let s = VectorStore {
            dir: PathBuf::from("."),
            manifest: None,
        };
        for bad in [
            "../x.json",
            "a/../../x",
            "/etc/passwd",
            "a//b",
            r"..\x.json",
            r"a\b.json",
            r"C:\windows\win.ini",
            "C:foo.json",
        ] {
            assert!(matches!(s.read(bad), Err(VectorError::BadPath(_))), "{bad}");
        }
    }
}
