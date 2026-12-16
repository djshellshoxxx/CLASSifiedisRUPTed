//! Injected monotonic clock.

/// A monotonic millisecond clock, **injected** by the host: this crate never reads wall time.
///
/// The value may be fractional (like `performance.now()`); only differences matter. The search calls
/// it once at the start, once per budget check and once at the end (see
/// [`crate::cycle::discover_cycles`] for the exact protocol). Any `FnMut() -> f64` is a clock.
pub trait MonotonicClock {
    /// Current reading in milliseconds.
    fn now_ms(&mut self) -> f64;
}

impl<F: FnMut() -> f64> MonotonicClock for F {
    fn now_ms(&mut self) -> f64 {
        self()
    }
}

/// A clock that always returns the same reading, so the time budget never fires and the search is
/// bounded by the expansion budget alone (the deterministic, count-based mode used by the tests of
/// the reference engine: `monotonicNow: () => 0`).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct FixedClock(pub f64);

impl MonotonicClock for FixedClock {
    fn now_ms(&mut self) -> f64 {
        self.0
    }
}
