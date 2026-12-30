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
/// Default cooperative memory budget in bytes (32 MiB, Proposed).
pub const DEFAULT_MAX_MEMORY_BYTES: usize = 32 * 1024 * 1024;
/// Default maximum number of stages in a multi-stage pipeline (Proposed).
pub const DEFAULT_MAX_STAGES: usize = 16;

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

    /// Sets [`ParseLimits::max_input_bytes`].
    #[must_use]
    pub const fn with_max_input_bytes(mut self, max_input_bytes: usize) -> Self {
        self.max_input_bytes = max_input_bytes;
        self
    }

    /// Sets [`ParseLimits::max_output_bytes`].
    #[must_use]
    pub const fn with_max_output_bytes(mut self, max_output_bytes: usize) -> Self {
        self.max_output_bytes = max_output_bytes;
        self
    }

    /// Sets [`ParseLimits::max_depth`].
    #[must_use]
    pub const fn with_max_depth(mut self, max_depth: usize) -> Self {
        self.max_depth = max_depth;
        self
    }

    /// Sets [`ParseLimits::max_nodes`].
    #[must_use]
    pub const fn with_max_nodes(mut self, max_nodes: usize) -> Self {
        self.max_nodes = max_nodes;
        self
    }

    /// Sets [`ParseLimits::max_steps`].
    #[must_use]
    pub const fn with_max_steps(mut self, max_steps: u64) -> Self {
        self.max_steps = max_steps;
        self
    }

    /// Sets [`ParseLimits::time_budget_ms`].
    #[must_use]
    pub const fn with_time_budget_ms(mut self, time_budget_ms: u64) -> Self {
        self.time_budget_ms = time_budget_ms;
        self
    }
}

impl Default for ParseLimits {
    fn default() -> Self {
        Self::PROTOCOL_DEFAULT
    }
}

/// Cooperative working-memory budget for a parse or pipeline execution.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub struct MemoryBudget {
    max_bytes: usize,
}

impl MemoryBudget {
    /// Default working-memory budget ([`DEFAULT_MAX_MEMORY_BYTES`]).
    pub const PROTOCOL_DEFAULT: MemoryBudget = MemoryBudget {
        max_bytes: DEFAULT_MAX_MEMORY_BYTES,
    };

    /// Creates a working-memory budget of `max_bytes`.
    pub const fn new(max_bytes: usize) -> Self {
        Self { max_bytes }
    }

    /// Maximum allowed memory bytes.
    pub const fn max_bytes(&self) -> usize {
        self.max_bytes
    }

    /// Sets the maximum allowed memory bytes.
    #[must_use]
    pub const fn with_max_bytes(mut self, max_bytes: usize) -> Self {
        self.max_bytes = max_bytes;
        self
    }
}

impl Default for MemoryBudget {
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

/// Budget tracker handed to [`crate::Parser::parse`]: limits, step counter, cooperative memory
/// counter and injected clock.
///
/// A parser calls [`ParseContext::charge`], [`ParseContext::charge_memory`] and the `check_*`
/// methods as it works and builds its output; an `Err` must be returned unchanged.
pub struct ParseContext<'a> {
    limits: &'a ParseLimits,
    clock: &'a mut dyn ParseClock,
    started_ms: u64,
    steps: u64,
    memory_bytes: usize,
    max_memory_bytes: usize,
}

impl<'a> ParseContext<'a> {
    /// Starts a budget with [`DEFAULT_MAX_MEMORY_BYTES`]; reads the clock once.
    pub fn new(limits: &'a ParseLimits, clock: &'a mut dyn ParseClock) -> Self {
        Self::with_memory_limit(limits, clock, DEFAULT_MAX_MEMORY_BYTES)
    }

    /// Starts a budget with an explicit cooperative [`MemoryBudget`]; reads the clock once.
    pub fn with_memory_budget(
        limits: &'a ParseLimits,
        clock: &'a mut dyn ParseClock,
        budget: MemoryBudget,
    ) -> Self {
        Self::with_memory_limit(limits, clock, budget.max_bytes())
    }

    /// Starts a budget with an explicit cooperative memory ceiling; reads the clock once.
    pub fn with_memory_limit(
        limits: &'a ParseLimits,
        clock: &'a mut dyn ParseClock,
        max_memory_bytes: usize,
    ) -> Self {
        let started_ms = clock.now_ms();
        Self {
            limits,
            clock,
            started_ms,
            steps: 0,
            memory_bytes: 0,
            max_memory_bytes,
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

    /// Remaining cooperative steps before [`ParseLimits::max_steps`] is exceeded.
    pub fn remaining_steps(&self) -> u64 {
        self.limits.max_steps.saturating_sub(self.steps)
    }

    /// Milliseconds elapsed on the injected clock since the context was created (saturating at 0 if
    /// the clock goes backwards).
    pub fn elapsed_ms(&mut self) -> u64 {
        self.clock.now_ms().saturating_sub(self.started_ms)
    }

    /// Remaining time budget in injected-clock milliseconds (saturating at 0).
    pub fn remaining_time_ms(&mut self) -> u64 {
        self.limits.time_budget_ms.saturating_sub(self.elapsed_ms())
    }

    /// Cooperative memory bytes charged so far.
    pub fn memory_bytes(&self) -> usize {
        self.memory_bytes
    }

    /// Configured cooperative memory ceiling in bytes.
    pub fn max_memory_bytes(&self) -> usize {
        self.max_memory_bytes
    }

    /// Configured cooperative [`MemoryBudget`].
    pub const fn memory_budget(&self) -> MemoryBudget {
        MemoryBudget::new(self.max_memory_bytes)
    }

    /// Remaining cooperative memory budget in bytes (saturating at 0).
    pub fn remaining_memory_bytes(&self) -> usize {
        self.max_memory_bytes.saturating_sub(self.memory_bytes)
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

    /// Charges `bytes` against the cooperative memory budget (saturating on `usize` overflow).
    ///
    /// # Errors
    /// [`ParseError::MemoryBudgetExceeded`] once `memory_bytes > max_memory_bytes`.
    pub fn charge_memory(&mut self, bytes: usize) -> Result<(), ParseError> {
        self.memory_bytes = self.memory_bytes.saturating_add(bytes);
        if self.memory_bytes > self.max_memory_bytes {
            Err(ParseError::MemoryBudgetExceeded)
        } else {
            Ok(())
        }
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

    /// Checks a planned output size against [`ParseLimits::max_output_bytes`].
    ///
    /// # Errors
    /// [`ParseError::OutputTooLarge`].
    pub fn check_output_bytes(&self, bytes: usize) -> Result<(), ParseError> {
        if bytes > self.limits.max_output_bytes {
            Err(ParseError::OutputTooLarge)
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
