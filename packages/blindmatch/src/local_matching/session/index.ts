import { appError, err, ok, z, type AppError, type Clock, type Result } from '@classrup/kernel';
import type { LocalIntentStore, PrivateIntent } from '../../intents/local/index.ts';
import { matchLocalCandidatesWithExpiry, type LocalMatchSuggestion } from '../matcher/index.ts';

/** Reads an authenticated, already-retained public snapshot. This port must never
 * fetch from a relay/provider. Private criteria are deliberately absent from its input. */
export interface LocalCandidateRequest {
  readonly signal: AbortSignal;
  readonly limit: 128;
}

export interface LocalMatchSessionOptions {
  readonly intents: LocalIntentStore;
  readonly principal: string;
  readonly clock: Clock;
  readonly isCurrent: () => boolean;
  readonly enabled?: boolean;
  readonly loadCandidates: (request: LocalCandidateRequest) => Promise<readonly unknown[]>;
  readonly blockedOwners?: () => readonly string[];
}

export interface LocalMatchResult {
  readonly mode: 'local';
  readonly intentRevision: number;
  readonly items: readonly LocalMatchSuggestion[];
}

export interface LocalMatchSession {
  match(input: unknown, options?: { readonly signal?: AbortSignal }): Promise<Result<LocalMatchResult, AppError>>;
  cancel(): void;
}

const requestSchema = z.strictObject({
  id: z.uuidv4(),
  expectedRevision: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  mode: z.enum(['local', 'bilateral-confidential', 'advanced-confidential']).default('local'),
});

/** One owner session, one ephemeral job. No job, result, event or deletion history
 * is persisted. Reopening a vault requires a fresh match call. */
export function createLocalMatchSession(options: LocalMatchSessionOptions): LocalMatchSession {
  const { intents, principal, clock, isCurrent, loadCandidates, blockedOwners } = options;
  const enabled = options.enabled === true;
  let active: AbortController | undefined;

  function cancel(): void {
    const previous = active;
    active = undefined;
    previous?.abort();
  }

  function current(): boolean {
    try { return isCurrent() === true; } catch { return false; }
  }

  function intentStateError(data: PrivateIntent, revision: number, expectedRevision: number): AppError | undefined {
    // ERR-4: another principal's private intent is indistinguishable from a missing one.
    if (data.ownerId !== principal) return appError('NOT_FOUND');
    if (revision !== expectedRevision) return appError('CONFLICT_REVISION', { params: { currentRevision: revision } });
    if (data.state !== 'active') return appError('PRECONDITION_FAILED');
    return undefined;
  }

  function readClock(): Result<number, AppError> {
    const now = clock.now();
    if (!Number.isSafeInteger(now) || now < 0 || now > 8_640_000_000_000_000) return err(appError('VALIDATION_FAILED'));
    return ok(now);
  }

  function admissionTime(data: PrivateIntent, minimum: number): Result<number, AppError> {
    const sampled = readClock();
    if (!sampled.ok) return sampled;
    const now = sampled.value;
    // An observed clock rollback cannot make previously expired evidence eligible.
    if (now < minimum) return err(appError('PRECONDITION_FAILED'));
    if (Date.parse(data.expiresAt) <= now) return err(appError('EXPIRED'));
    return ok(now);
  }

  /** Abort settles locally even if a broken adapter never resolves or ignores its signal. */
  async function waitFor<T>(controller: AbortController, operation: () => Promise<T>): Promise<T> {
    let abort: (() => void) | undefined;
    try {
      return await new Promise<T>((resolve, reject) => {
        abort = () => reject(new Error('Cancelled local match'));
        controller.signal.addEventListener('abort', abort, { once: true });
        if (controller.signal.aborted) { abort(); return; }
        Promise.resolve().then(() => {
          if (controller.signal.aborted) throw new Error('Cancelled local match');
          return operation();
        }).then(resolve, reject);
      });
    } finally {
      if (abort) controller.signal.removeEventListener('abort', abort);
    }
  }

  return {
    cancel,
    async match(input, callOptions) {
      // Install this invocation before aborting the previous one. Abort listeners
      // run synchronously and may explicitly start or cancel a newer job.
      const previous = active;
      const controller = new AbortController();
      active = controller;
      const alive = () => active === controller && !controller.signal.aborted;
      const abort = () => controller.abort();
      let signal: AbortSignal | undefined;
      let epoch: object | undefined;
      const admitted = () => {
        try {
          return alive() && current() && epoch !== undefined && intents.epoch() === epoch && alive();
        } catch { return false; }
      };
      try {
        previous?.abort();
        if (!alive()) return err(appError('PRECONDITION_FAILED'));
        if (!enabled) return err(appError('FEATURE_DISABLED'));
        if (!current()) return err(appError('FORBIDDEN'));
        let parsed: ReturnType<typeof requestSchema.safeParse>;
        try { parsed = requestSchema.safeParse(input); }
        catch { return err(appError('VALIDATION_FAILED')); }
        if (!parsed.success) return err(appError('VALIDATION_FAILED'));
        if (parsed.data.mode !== 'local') return err(appError('DEPENDENCY_UNAVAILABLE'));
        signal = callOptions?.signal;
        if (!alive() || signal?.aborted) return err(appError('PRECONDITION_FAILED'));
        signal?.addEventListener('abort', abort, { once: true });
        epoch = intents.epoch();
        if (!alive()) return err(appError('PRECONDITION_FAILED'));
        // Establish a per-job lower bound before the first asynchronous read.
        const started = readClock();
        if (!started.ok) return started;
        const before = await waitFor(controller, () => intents.read(parsed.data.id));
        if (!admitted()) return err(appError('PRECONDITION_FAILED'));
        if (!before.ok) return before;
        const beforeError = intentStateError(before.value.data, before.value.revision, parsed.data.expectedRevision);
        if (beforeError) return err(beforeError);
        const beforeTime = admissionTime(before.value.data, started.value);
        if (!beforeTime.ok) return beforeTime;
        const snapshot = await waitFor(controller, () => loadCandidates({ signal: controller.signal, limit: 128 }));
        if (!admitted()) return err(appError('PRECONDITION_FAILED'));
        const loadedTime = admissionTime(before.value.data, beforeTime.value);
        if (!loadedTime.ok) return loadedTime;
        // A second controller may have changed the durable intent; check both
        // revision and local epoch immediately before releasing references.
        const after = await waitFor(controller, () => intents.read(parsed.data.id));
        if (!admitted()) return err(appError('PRECONDITION_FAILED'));
        if (!after.ok) return after;
        const afterError = intentStateError(after.value.data, after.value.revision, parsed.data.expectedRevision);
        if (afterError) return err(afterError);
        const afterTime = admissionTime(after.value.data, loadedTime.value);
        if (!afterTime.ok) return afterTime;
        // The policy read can take time. Admit the intent and its listings at the same instant.
        const blocked = blockedOwners ? blockedOwners() : [];
        if (!Array.isArray(blocked)) return err(appError('DEPENDENCY_UNAVAILABLE'));
        const matchTime = admissionTime(after.value.data, afterTime.value);
        if (!matchTime.ok) return matchTime;
        const matched = matchLocalCandidatesWithExpiry(after.value.data.criteria, snapshot, {
          ownerId: principal, now: matchTime.value, signal: controller.signal,
          blockedOwners: blocked,
        });
        if (!matched.ok) return matched;
        // Synchronous filtering can outlive the intent's remaining lifetime.
        // Reject observed expiry or rollback before releasing the snapshot references.
        const releaseTime = admissionTime(after.value.data, matchTime.value);
        if (!admitted()) return err(appError('PRECONDITION_FAILED'));
        if (!releaseTime.ok) return releaseTime;
        // A listing may expire during filtering even when its intent remains active.
        // Use the already validated expiry; do not reread the untrusted snapshot.
        const items = matched.value.filter(({ expiresAtMs }) => expiresAtMs > releaseTime.value)
          .map(({ suggestion }) => suggestion);
        return ok({ mode: 'local', intentRevision: after.value.revision, items });
      } catch {
        const stillCurrent = epoch === undefined ? alive() && current() && alive() : admitted();
        return err(appError(stillCurrent ? 'DEPENDENCY_UNAVAILABLE' : 'PRECONDITION_FAILED'));
      } finally {
        signal?.removeEventListener('abort', abort);
        if (active === controller) active = undefined;
      }
    },
  };
}
