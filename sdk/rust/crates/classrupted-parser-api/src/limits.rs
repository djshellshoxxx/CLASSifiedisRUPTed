//! Explicit resource limits, the budget tracker and the injected clock.

use crate::error::ParseError;
use classrupted_types::limits::{
    DEFAULT_MAX_JSON_DEPTH, DEFAULT_MAX_RAW_JSON_BYTES, MAX_PROTOCOL_ENVELOPE_BYTES,
};

/// Default maximum input size: the protocol's raw-JSON bound (16 MiB).
pub const DEFAULT_MAX_INPUT_BYTES: usize = DEFAULT_MAX_RAW_JSON_BYTES;
/// Default maximum output size: the protocol envelope bound (262 144 bytes), because a parser's
/// output ends up inside an envelope.
pub const DEFAULT_MAX_OUTPUT_BYTES: usize = MAX_PROTOCOL_ENVELOPE_BYTES;
/// Default maximum nesting depth: the protocol JSON depth (32).
pub const DEFAULT_MAX_DEPTH: usize = DEFAULT_MAX_JSON_DEPTH;
/// Default maximum node count of the output (Proposed; no protocol bound exists yet).
pub const DEFAULT_MAX_NODES: usize = 65_536;
/// Default step budget (Proposed). A step is whatever unit the parser charges with
/// [`ParseContext::charge`]; the contract fixes only that it is deterministic.
pub const DEFAULT_MAX_STEPS: u64 = 100_000_000;
/// Default time budget in injected-clock milliseconds (Proposed).
pub const DEFAULT_TIME_BUDGET_MS: u64 = 1_000;

/// Limits the host passes to a parse (CRP-IP-005). Every field is an explicit parameter; the
/// `DEFAULT_*` constants and [`ParseLimits::PROTOCOL_DEFAULT`] are only defaults.
///
/// Two kinds of limit, stated plainly:
///
/// * **Enforced by the host around every call** ([`crate::run_parser`]), whatever the parser does:
///   `max_input_bytes`, `max_output_bytes`, and `max_depth` / `max_nodes` on the document the parser
///   returns ([`crate::UntrustedDocument::check_json_bounds`]). A violation yields a typed error, never
///   a partial result.
/// * **Cooperative:** `max_steps` and `time_budget_ms` are checked only when the parser calls
///   [`ParseContext::charge`] / [`ParseContext::check_time`], plus one final time check after the parser
///   returns. A safe synchronous executor cannot interrupt a parser, so a parser that never charges
///   and never returns, or that spends memory or CPU while working, is not stopped by these fields;
///   running parsers you do not trust behind a process, thread or WebAssembly boundary with its own
///   limits is the host's responsibility (CRP-IP-007, CRP-IP-012). `max_depth` / `max_nodes` likewise
///   bound only what the parser returns, not what it allocates while building it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ParseLimits {
    /// Maximum input length in bytes. Checked by the host before the parser runs.
    pub max_input_bytes: usize,
    /// Maximum output length in bytes. Checked by the host after the parser returns.
    pub max_output_bytes: usize,
    /// Maximum nesting depth (open containers) of the returned JSON. Checked by the host after the
    /// parser returns ([`crate::UntrustedDocument::check_json_bounds`]); parsers should also call
    /// [`ParseContext::check_depth`] while building.
    pub max_depth: usize,
    /// Maximum number of JSON values (containers and scalars, not member names) of the returned JSON.
    /// Checked by the host after the parser returns; parsers should also call
    /// [`ParseContext::check_nodes`].
    pub max_nodes: usize,
    /// Maximum number of steps the parser may charge. **Cooperative**: counted only by
    /// [`ParseContext::charge`].
    pub max_steps: u64,
    /// Time budget in injected-clock milliseconds; `0` means the budget is exhausted at the first
    /// check. **Cooperative**: evaluated by [`ParseContext::charge`], [`ParseContext::check_time`] and
    /// once after the parser returns; it cannot stop a parser that is still running.
    pub time_budget_ms: u64,
}

impl ParseLimits {
    /// The protocol defaults.
    pub const PROTOCOL_DEFAULT: ParseLimits = ParseLimits {
        max_input_bytes: DEFAULT_MAX_INPUT_BYTES,
        max_output_bytes: DEFAULT_MAX_OUTPUT_BYTES,
        max_depth: DEFAULT_MAX_DEPTH,
        max_nodes: DEFAULT_MAX_NODES,
        max_steps: DEFAULT_MAX_STEPS,
        time_budget_ms: DEFAULT_TIME_BUDGET_MS,
    };
}

impl Default for ParseLimits {
    fn default() -> Self {
        Self::PROTOCOL_DEFAULT
    }
}

/// A monotonic millisecond clock, **injected** by the host. A parser never reads wall time
/// (CRP-IP-003); it only sees the clock through [`ParseContext`].
pub trait ParseClock {
    /// Current reading in milliseconds. Only differences matter.
    fn now_ms(&mut self) -> u64;
}

impl<F: FnMut() -> u64> ParseClock for F {
    fn now_ms(&mut self) -> u64 {
        self()
    }
}

/// A clock that never advances: the time budget never fires, the step budget alone bounds the work
/// (the deterministic mode used by tests and vectors).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct StoppedClock;

impl ParseClock for StoppedClock {
    fn now_ms(&mut self) -> u64 {
        0
    }
}

/// Budget tracker handed to [`crate::Parser::parse`]: limits, step counter and injected clock.
///
/// A parser calls [`ParseContext::charge`] as it works and the `check_*` methods as it builds its
/// output; an `Err` must be returned unchanged.
pub struct ParseContext<'a> {
    limits: &'a ParseLimits,
    clock: &'a mut dyn ParseClock,
    started_ms: u64,
    steps: u64,
}

impl<'a> ParseContext<'a> {
    /// Starts a budget; reads the clock once.
    pub fn new(limits: &'a ParseLimits, clock: &'a mut dyn ParseClock) -> Self {
        let started_ms = clock.now_ms();
        Self {
            limits,
            clock,
            started_ms,
            steps: 0,
        }
    }

    /// The limits of this parse.
    pub fn limits(&self) -> &ParseLimits {
        self.limits
    }

    /// Steps charged so far.
    pub fn steps(&self) -> u64 {
        self.steps
    }

    /// Milliseconds elapsed on the injected clock since the context was created (saturating at 0 if
    /// the clock goes backwards).
    pub fn elapsed_ms(&mut self) -> u64 {
        self.clock.now_ms().saturating_sub(self.started_ms)
    }

    /// Charges `steps` and checks both budgets: the step budget first, then the time budget (`>=`).
    ///
    /// # Errors
    /// [`ParseError::StepBudgetExceeded`] or [`ParseError::TimeBudgetExceeded`].
    pub fn charge(&mut self, steps: u64) -> Result<(), ParseError> {
        self.steps = self.steps.saturating_add(steps);
        if self.steps > self.limits.max_steps {
            return Err(ParseError::StepBudgetExceeded);
        }
        self.check_time()
    }

    /// Checks the time budget only.
    ///
    /// # Errors
    /// [`ParseError::TimeBudgetExceeded`] once `elapsed_ms() >= time_budget_ms`.
    pub fn check_time(&mut self) -> Result<(), ParseError> {
        if self.elapsed_ms() >= self.limits.time_budget_ms {
            Err(ParseError::TimeBudgetExceeded)
        } else {
            Ok(())
        }
    }

    /// Checks a nesting depth against [`ParseLimits::max_depth`].
    ///
    /// # Errors
    /// [`ParseError::DepthExceeded`].
    pub fn check_depth(&self, depth: usize) -> Result<(), ParseError> {
        if depth > self.limits.max_depth {
            Err(ParseError::DepthExceeded)
        } else {
            Ok(())
        }
    }

    /// Checks a node count against [`ParseLimits::max_nodes`].
    ///
    /// # Errors
    /// [`ParseError::NodeLimitExceeded`].
    pub fn check_nodes(&self, nodes: usize) -> Result<(), ParseError> {
        if nodes > self.limits.max_nodes {
            Err(ParseError::NodeLimitExceeded)
        } else {
            Ok(())
        }
    }
}
