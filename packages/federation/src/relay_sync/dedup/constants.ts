export const GAP_BUFFER_WINDOW_MS = 86_400_000;
export const MAX_GAP_AHEAD = 100;
export const MAX_BUFFERED_PER_HISTORY_AUTHOR = 50;
export const MAX_BUFFERED_PER_FRESH_AUTHOR = 5;
export const FRESH_AUTHOR_AGE_MS = 86_400_000;
export const FRESH_AUTHOR_MIN_ACCEPTED = 10;
export const MAX_BUFFERED_PER_SOURCE = 500;
export const MAX_BUFFERED_PER_TENANT = 5000;
export const MAX_FRESH_SHARE_PER_TENANT = 1000;
export const BUFFER_OCCUPANCY_ALERT_RATIO = 0.8;

export const FEDERATION_DEDUP_LIMITS = Object.freeze({
  gapBufferWindowMs: GAP_BUFFER_WINDOW_MS,
  maxGapAhead: MAX_GAP_AHEAD,
  maxBufferedPerHistoryAuthor: MAX_BUFFERED_PER_HISTORY_AUTHOR,
  maxBufferedPerFreshAuthor: MAX_BUFFERED_PER_FRESH_AUTHOR,
  freshAuthorAgeMs: FRESH_AUTHOR_AGE_MS,
  freshAuthorMinAccepted: FRESH_AUTHOR_MIN_ACCEPTED,
  maxBufferedPerSource: MAX_BUFFERED_PER_SOURCE,
  maxBufferedPerTenant: MAX_BUFFERED_PER_TENANT,
  maxFreshSharePerTenant: MAX_FRESH_SHARE_PER_TENANT,
  occupancyAlertRatio: BUFFER_OCCUPANCY_ALERT_RATIO,
});
