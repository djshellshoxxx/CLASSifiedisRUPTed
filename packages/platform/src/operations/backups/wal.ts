// F15.S03.M02 WAL archive marker and continuity (V07). The archiver is the only checkpointer of the relay database, so every
// archived segment must continue the previous one: same salts and fromFrame = previous toFrame + 1, or frame 1 with new salts
// after a checkpoint that the previous segment recorded. Anything else is a gap and recovery falls back to the last snapshot.
import { appError, err, ok, type AppError, type Result } from '@classrup/kernel';
import { backupErrors } from './schema.ts';

export interface WalPosition {
  readonly salt1: number;
  readonly salt2: number;
  /** Frames committed to the WAL as read on the writer connection. */
  readonly mxFrame: number;
}
/** What a WAL BackupRecord records about its segment (walFrames). */
export interface WalArchiveMarker {
  readonly salt1: number;
  readonly salt2: number;
  readonly fromFrame: number;
  readonly toFrame: number;
  /** The archiver ran wal_checkpoint(RESTART) right after copying this segment. */
  readonly checkpointedAfter: boolean;
}
export interface WalSegmentPlan {
  /** Absent when there is nothing new to archive. */
  readonly segment?: WalArchiveMarker;
  /** True when the observed WAL does not continue the previous marker without a recorded checkpoint. */
  readonly gap: boolean;
}

const isCount = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0;
const sameSalts = (a: { salt1: number; salt2: number }, b: { salt1: number; salt2: number }) => a.salt1 === b.salt1 && a.salt2 === b.salt2;

/**
 * Plans the next archive run from the previous marker and the position observed on the writer connection. Re-running with an
 * unchanged WAL archives nothing, so a run that crashed before fsync is simply repeated from the last recorded toFrame.
 */
export function planWalSegment(prev: WalArchiveMarker | undefined, observed: WalPosition): Result<WalSegmentPlan, AppError> {
  if (!isCount(observed.salt1) || !isCount(observed.salt2) || !isCount(observed.mxFrame)) {
    return err(appError('VALIDATION_FAILED', { params: { reason: 'invalid_wal_position' } }));
  }
  const { salt1, salt2, mxFrame } = observed;
  const fresh = (fromFrame: number, gap: boolean): WalSegmentPlan =>
    mxFrame >= fromFrame ? { gap, segment: { salt1, salt2, fromFrame, toFrame: mxFrame, checkpointedAfter: false } } : { gap };
  if (prev === undefined) return ok(fresh(1, false));
  if (sameSalts(prev, observed)) {
    if (mxFrame >= prev.toFrame) return ok(fresh(prev.toFrame + 1, false));
    // The WAL shrank under unchanged salts: something rewrote it behind the archiver.
    return ok(fresh(1, true));
  }
  // New salts: the WAL was reset. Legitimate only after the checkpoint this archiver recorded.
  return ok(fresh(1, !prev.checkpointedAfter));
}

/** V07: a segment must continue the previous one, else PLATFORM_BACKUP_WAL_GAP. */
export function checkWalContinuity(prev: WalArchiveMarker | undefined, next: WalArchiveMarker): Result<void, AppError> {
  const gap = (reason: string) => err(backupErrors.make('PLATFORM_BACKUP_WAL_GAP', { params: { reason, fromFrame: next.fromFrame } }));
  if (!isCount(next.fromFrame) || !isCount(next.toFrame) || next.fromFrame < 1 || next.toFrame < next.fromFrame) return gap('invalid_range');
  if (prev === undefined) return next.fromFrame === 1 ? ok() : gap('first_segment_not_from_frame_1');
  if (sameSalts(prev, next)) return next.fromFrame === prev.toFrame + 1 ? ok() : gap('not_contiguous');
  if (!prev.checkpointedAfter) return gap('new_salts_without_recorded_checkpoint');
  return next.fromFrame === 1 ? ok() : gap('new_salts_not_from_frame_1');
}
