//! Deterministic byte reader on top of `arbitrary::Unstructured`.
//!
//! Layout contract (so `tools/gen-seeds.py` can write seeds by hand): `u8` is one byte, `i64` is 8
//! bytes little-endian, `bytes()` is a `u16` little-endian length (clamped to what is left) followed by
//! that many bytes, `rest()` is everything left. Reading past the end yields zeros / empty slices; the
//! reader never fails, so every input is a valid input.

use arbitrary::Unstructured;

/// Infallible front-to-back reader.
pub struct Reader<'a> {
    u: Unstructured<'a>,
}

impl<'a> Reader<'a> {
    /// A reader over `data`.
    pub fn new(data: &'a [u8]) -> Self {
        Self {
            u: Unstructured::new(data),
        }
    }

    /// One byte (0 when exhausted).
    pub fn u8(&mut self) -> u8 {
        self.u.arbitrary().unwrap_or(0)
    }

    /// Two bytes, little-endian.
    pub fn u16(&mut self) -> u16 {
        self.u.arbitrary().unwrap_or(0)
    }

    /// Eight bytes, little-endian.
    pub fn i64(&mut self) -> i64 {
        self.u.arbitrary().unwrap_or(0)
    }

    /// Low bit of one byte.
    pub fn bool(&mut self) -> bool {
        self.u8() & 1 == 1
    }

    /// `lo + (byte % (hi - lo + 1))`; one byte.
    pub fn range(&mut self, lo: u8, hi: u8) -> u8 {
        let span = u16::from(hi) - u16::from(lo) + 1;
        lo + u8::try_from(u16::from(self.u8()) % span).unwrap_or(0)
    }

    /// Exactly `N` bytes (zero-filled when exhausted).
    pub fn array<const N: usize>(&mut self) -> [u8; N] {
        let mut out = [0_u8; N];
        let _ = self.u.fill_buffer(&mut out);
        out
    }

    /// `u16` length prefix (clamped to the remaining bytes), then that many bytes.
    pub fn bytes(&mut self) -> &'a [u8] {
        let n = usize::from(self.u16()).min(self.u.len());
        self.u.bytes(n).unwrap_or(&[])
    }

    /// `bytes()` as lossy UTF-8 text.
    pub fn text(&mut self) -> String {
        String::from_utf8_lossy(self.bytes()).into_owned()
    }

    /// Number of bytes not yet read.
    pub fn remaining(&self) -> usize {
        self.u.len()
    }

    /// Everything that is left.
    pub fn rest(&mut self) -> &'a [u8] {
        let n = self.u.len();
        self.u.bytes(n).unwrap_or(&[])
    }
}
