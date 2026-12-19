// F04.S02.M02 pure view model for the countdown, extension notices and bid receipt (ux section of the spec). It
// holds no DOM, timers or network: callers pass host-time readings and receive message keys with parameters, so the
// shared F14 UI renders them and no telemetry can originate here (PS-038-08.R01).
import { MAX_EXTENSIONS, SOFT_CLOSE_EXTENSION_MS, SOFT_CLOSE_RULES_VERSION, SOFT_CLOSE_WINDOW_MS } from './constants.ts';

export const COUNTDOWN_STATES = ['loading', 'running', 'in-final-window', 'extended', 'final-extension-used', 'closed'] as const;
export type CountdownState = (typeof COUNTDOWN_STATES)[number];

/** Countdown text changes at most this often; inside the last minute at most this often (spec a11y; minimum interval reading). */
export const COUNTDOWN_TEXT_INTERVAL_MS = 10_000;
export const COUNTDOWN_FINAL_MINUTE_INTERVAL_MS = 15_000;
export const FINAL_MINUTE_MS = 60_000;

export interface MessageRef {
  readonly key: string;
  readonly params: Readonly<Record<string, string | number>>;
}

/** Offset between the host clock and the local clock, measured when a host response arrives (host time minus local time). */
export function hostOffsetMs(hostTimeIso: string, localNowMs: number): number | undefined {
  const host = Date.parse(hostTimeIso);
  if (Number.isNaN(host) || !Number.isFinite(localNowMs)) return undefined;
  return host - localNowMs;
}

/** Current host time from the local clock and the last measured offset; the client clock never decides anything itself. */
export function hostNowMs(localNowMs: number, offsetMs: number | undefined): number | undefined {
  return offsetMs === undefined || !Number.isFinite(localNowMs) ? undefined : localNowMs + offsetMs;
}

export interface CountdownInput {
  /** Host-time reading in epoch ms, or undefined while the host has not answered yet. */
  readonly hostNowMs: number | undefined;
  /** Last verified end (currentEndsAt), RFC 3339, or undefined while loading. */
  readonly endsAt: string | undefined;
  readonly extensionsUsed: number;
  readonly closed: boolean;
  readonly rulesVersion?: string | undefined;
}

export interface CountdownView {
  readonly state: CountdownState;
  readonly remainingMs: number;
  readonly extensionsLeft: number;
  /** Text count of remaining extensions: never conveyed by a graphic alone (a11y). */
  readonly summary: MessageRef | undefined;
}

export function countdownState(i: CountdownInput): CountdownState {
  if (i.closed) return 'closed';
  if (i.endsAt === undefined || i.hostNowMs === undefined) return 'loading';
  const end = Date.parse(i.endsAt);
  if (Number.isNaN(end)) return 'loading';
  const remaining = end - i.hostNowMs;
  if (remaining <= 0) return 'closed';
  if (i.extensionsUsed >= MAX_EXTENSIONS) return 'final-extension-used';
  if (remaining <= SOFT_CLOSE_WINDOW_MS) return 'in-final-window';
  if (i.extensionsUsed > 0) return 'extended';
  return 'running';
}

/** Countdown view from host time: "ends at T (may extend by 2 minutes per late bid, N of 30 extensions left, rules softclose-v1)". */
export function countdownView(i: CountdownInput): CountdownView {
  const state = countdownState(i);
  const used = Math.max(0, Math.min(MAX_EXTENSIONS, Math.trunc(i.extensionsUsed)));
  const extensionsLeft = MAX_EXTENSIONS - used;
  const end = i.endsAt === undefined ? Number.NaN : Date.parse(i.endsAt);
  const remainingMs = i.hostNowMs === undefined || Number.isNaN(end) ? 0 : Math.max(0, end - i.hostNowMs);
  if (state === 'loading' || i.endsAt === undefined) return { state, remainingMs, extensionsLeft, summary: undefined };
  const params = {
    endsAt: i.endsAt,
    extendMinutes: SOFT_CLOSE_EXTENSION_MS / 60_000,
    left: extensionsLeft,
    max: MAX_EXTENSIONS,
    rules: i.rulesVersion ?? SOFT_CLOSE_RULES_VERSION,
  } as const;
  const key =
    state === 'closed' ? 'auctions.countdown.closed'
    : state === 'final-extension-used' ? 'auctions.countdown.final_extension_used'
    : 'auctions.countdown.summary';
  return { state, remainingMs, extensionsLeft, summary: { key, params } };
}

/** Minimum interval between two published countdown texts for the given remaining time. */
export function textUpdateIntervalMs(remainingMs: number): number {
  return remainingMs <= FINAL_MINUTE_MS ? COUNTDOWN_FINAL_MINUTE_INTERVAL_MS : COUNTDOWN_TEXT_INTERVAL_MS;
}

/** Throttle for the screen-reader text: returns true when a new text may be published at `hostNowMs`. */
export function createCountdownThrottle(): (hostNowMs: number, remainingMs: number) => boolean {
  let lastPublished: number | undefined;
  return (hostNow, remainingMs) => {
    if (lastPublished !== undefined && hostNow >= lastPublished && hostNow - lastPublished < textUpdateIntervalMs(remainingMs)) return false;
    lastPublished = hostNow;
    return true;
  };
}

export interface AnnouncedExtension {
  readonly statementCid: string;
  readonly seq: number;
  readonly newEndsAt: string;
}

export interface Announcement {
  readonly politeness: 'polite';
  readonly statementCid: string;
  readonly message: MessageRef;
}

/**
 * Announces each extension exactly once through a polite live region, with the new end time as text. `prime` registers
 * the history present at page load without announcing it, so only extensions that arrive afterwards are read out.
 */
export function createExtensionAnnouncer(): {
  prime(items: readonly AnnouncedExtension[]): void;
  announce(items: readonly AnnouncedExtension[]): readonly Announcement[];
} {
  const seen = new Set<string>();
  return {
    prime(items) {
      for (const i of items) seen.add(i.statementCid);
    },
    announce(items) {
      const out: Announcement[] = [];
      for (const i of [...items].sort((a, b) => a.seq - b.seq)) {
        if (seen.has(i.statementCid)) continue;
        seen.add(i.statementCid);
        out.push({ politeness: 'polite', statementCid: i.statementCid, message: { key: 'auctions.extension.announced', params: { endsAt: i.newEndsAt, seq: i.seq } } });
      }
      return out;
    },
  };
}

export interface ReceiptExtensionView {
  readonly extended: boolean;
  readonly endsAt: string;
  readonly message: MessageRef;
}

/** Bid receipt line: the end time after the bid and whether this bid extended the auction (host-signed receipt). */
export function receiptExtensionView(receipt: { readonly extended: boolean; readonly newEndsAt?: string | undefined; readonly currentEndsAt: string }): ReceiptExtensionView {
  const endsAt = receipt.extended && receipt.newEndsAt !== undefined ? receipt.newEndsAt : receipt.currentEndsAt;
  return {
    extended: receipt.extended,
    endsAt,
    message: { key: receipt.extended ? 'auctions.receipt.extended' : 'auctions.receipt.not_extended', params: { endsAt } },
  };
}
