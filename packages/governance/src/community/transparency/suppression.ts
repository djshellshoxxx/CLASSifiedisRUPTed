// Pure k-anonymity (k >= 10) small-cell, complementary, total-hiding and cross-version suppression engine (V05, V11, T03, T20).
import { appError, err, ok, type AppError, type Result } from '@classrup/kernel';
import {
  DIMENSION_VOCABULARY,
  K_ANONYMITY_THRESHOLD,
  TRANSPARENCY_METRICS,
  isValidMetricDimension,
  transparencyError,
  type CounterEntry,
  type MetricTable,
  type SuppressedCell,
  type TransparencyMetric,
  type TransparencyTables,
} from './model.ts';

export interface SuppressionResult {
  readonly tables: TransparencyTables;
  readonly suppressedCellCount: number;
  readonly totalsVisible: boolean;
}

function isSuppressedValue(v: SuppressedCell): v is 'under_10' | 'suppressed' {
  return v === 'under_10' || v === 'suppressed';
}

/**
 * Deterministically aggregates counter entries into sorted raw maps per metric -> dimension.
 * Validates that every (metric, dimension) belongs to the closed vocabulary (V04).
 */
export function buildRawCounterMap(
  counters: readonly CounterEntry[],
): Result<Map<TransparencyMetric, Map<string, number>>, AppError> {
  const byMetric = new Map<TransparencyMetric, Map<string, number>>();
  for (const entry of counters) {
    if (!isValidMetricDimension(entry.metric, entry.dimension)) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'dimension', code: 'INVALID_DIMENSION' }] }));
    }
    let dims = byMetric.get(entry.metric);
    if (!dims) {
      dims = new Map<string, number>();
      byMetric.set(entry.metric, dims);
    }
    dims.set(entry.dimension, (dims.get(entry.dimension) ?? 0) + entry.count);
  }
  return ok(byMetric);
}

/**
 * Applies k >= 10 suppression, complementary row suppression, total-hiding when reports < 10 or any cell
 * in a metric is suppressed, and cross-version differencing suppression (V05, V11).
 */
export function computeSuppressedTables(
  counters: readonly CounterEntry[],
  prior?: {
    readonly priorTables?: TransparencyTables;
    readonly priorCounters?: readonly CounterEntry[];
  },
): Result<SuppressionResult, AppError> {
  const rawRes = buildRawCounterMap(counters);
  if (!rawRes.ok) return rawRes;
  const raw = rawRes.value;

  const priorRaw = prior?.priorCounters ? buildRawCounterMap(prior.priorCounters) : undefined;
  if (priorRaw && !priorRaw.ok) return priorRaw;
  const priorRawMap = priorRaw?.value;
  const priorTables = prior?.priorTables;

  // Determine total reports_received in the period.
  const reportsMap = raw.get('reports_received');
  let totalReports = 0;
  if (reportsMap) {
    for (const count of reportsMap.values()) totalReports += count;
  }
  const totalsVisible = totalReports >= K_ANONYMITY_THRESHOLD;

  const tables: TransparencyTables = {};
  let suppressedCellCount = 0;

  for (const metric of TRANSPARENCY_METRICS) {
    const dimMap = raw.get(metric);
    const priorDimRaw = priorRawMap?.get(metric);
    const priorMetricTable = priorTables?.[metric];

    // Collect deterministic union of dimensions present in current or prior counters for this metric.
    const dimKeys = new Set<string>();
    if (dimMap) for (const d of dimMap.keys()) dimKeys.add(d);
    if (priorDimRaw) for (const d of priorDimRaw.keys()) dimKeys.add(d);
    if (priorMetricTable) for (const d of Object.keys(priorMetricTable.cells)) dimKeys.add(d);
    if (dimKeys.size === 0) continue;

    // Order by closed vocabulary order for full determinism.
    const vocabOrder = DIMENSION_VOCABULARY[metric];
    const orderedDims = [...dimKeys].sort((a, b) => vocabOrder.indexOf(a) - vocabOrder.indexOf(b) || a.localeCompare(b));

    const cells: Record<string, SuppressedCell> = {};
    let rowTotal = 0;

    if (!totalsVisible) {
      // Total reports under 10: every breakdown cell is suppressed (1..9 -> under_10, others -> suppressed) and NO totals!
      for (const dim of orderedDims) {
        const val = dimMap?.get(dim) ?? 0;
        if (val > 0 && val < K_ANONYMITY_THRESHOLD) {
          cells[dim] = 'under_10';
        } else {
          cells[dim] = 'suppressed';
        }
        suppressedCellCount += 1;
      }
      tables[metric] = { cells };
      continue;
    }

    // Step 1: Primary suppression (1..9 -> under_10) + Cross-version differencing suppression (V11: 1 <= |delta| <= 9 -> suppressed).
    let suppressedInRow = 0;
    for (const dim of orderedDims) {
      const val = dimMap?.get(dim) ?? 0;
      rowTotal += val;

      // Cross-version delta check against prior raw count and prior published numeric cell.
      let crossVersionSmallDelta = false;
      if (priorDimRaw) {
        const prevRawVal = priorDimRaw.get(dim) ?? 0;
        const delta = Math.abs(val - prevRawVal);
        if (delta > 0 && delta < K_ANONYMITY_THRESHOLD) {
          crossVersionSmallDelta = true;
        }
      }
      if (!crossVersionSmallDelta && priorMetricTable) {
        const prevPub = priorMetricTable.cells[dim];
        if (typeof prevPub === 'number') {
          const delta = Math.abs(val - prevPub);
          if (delta > 0 && delta < K_ANONYMITY_THRESHOLD) {
            crossVersionSmallDelta = true;
          }
        }
      }

      if (crossVersionSmallDelta) {
        cells[dim] = 'suppressed';
        suppressedInRow += 1;
      } else if (val > 0 && val < K_ANONYMITY_THRESHOLD) {
        cells[dim] = 'under_10';
        suppressedInRow += 1;
      } else {
        cells[dim] = val;
      }
    }

    // Step 2: Complementary suppression (V05): if exactly 1 cell in a row with >= 2 cells is suppressed,
    // suppress the next smallest remaining numeric cell (preferring smallest non-zero >= 10, else smallest 0).
    if (suppressedInRow === 1 && orderedDims.length >= 2) {
      const numericDims = orderedDims.filter((d) => typeof cells[d] === 'number');
      if (numericDims.length > 0) {
        const positive = numericDims.filter((d) => (cells[d] as number) > 0);
        const candidates = positive.length > 0 ? positive : numericDims;
        candidates.sort((a, b) => (cells[a] as number) - (cells[b] as number) || a.localeCompare(b));
        const pick = candidates[0]!;
        cells[pick] = 'suppressed';
        suppressedInRow += 1;
      }
    }

    suppressedCellCount += suppressedInRow;

    // Step 3: Publish metric total ONLY when NO cell in this metric is suppressed.
    const table: MetricTable = suppressedInRow === 0 ? { cells, total: rowTotal } : { cells };
    tables[metric] = table;
  }

  return ok({ tables, suppressedCellCount, totalsVisible });
}

/**
 * Independent suppression verifier enforced at compute, publish, receive and relay_upload (V04, V05, V11).
 * Rejects any cell in 1..9, any metric total leaked alongside a suppressed cell, any single-suppressed
 * multi-cell row, any cross-version numeric delta in 1..9, or any invalid metric/dimension key.
 */
export function verifySuppressedTables(
  tables: TransparencyTables,
  totalsVisible: boolean,
  prior?: {
    readonly priorTables?: TransparencyTables;
    readonly priorCounters?: readonly CounterEntry[];
  },
): Result<void, AppError> {
  const priorRaw = prior?.priorCounters ? buildRawCounterMap(prior.priorCounters) : undefined;
  const priorRawMap = priorRaw?.ok ? priorRaw.value : undefined;
  const priorTables = prior?.priorTables;

  for (const [metricKey, table] of Object.entries(tables)) {
    if (!table) continue;
    const metric = metricKey as TransparencyMetric;
    if (!TRANSPARENCY_METRICS.includes(metric)) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'tables', code: 'UNKNOWN_METRIC' }] }));
    }
    const entries = Object.entries(table.cells);
    let suppressedCount = 0;

    for (const [dim, val] of entries) {
      if (!isValidMetricDimension(metric, dim)) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: `tables.${metric}.${dim}`, code: 'INVALID_DIMENSION' }] }));
      }
      if (!totalsVisible && typeof val === 'number') {
        return err(transparencyError('GOVERNANCE_TRANSPARENCY_SUPPRESSION', { metric, dimension: dim, reason: 'breakdown_visible_under_10' }));
      }
      if (isSuppressedValue(val)) {
        suppressedCount += 1;
      } else {
        if (val > 0 && val < K_ANONYMITY_THRESHOLD) {
          return err(transparencyError('GOVERNANCE_TRANSPARENCY_SUPPRESSION', { metric, dimension: dim, reason: 'small_cell' }));
        }
        // Cross-version differencing check (V11).
        if (priorRawMap?.get(metric)) {
          const prevVal = priorRawMap.get(metric)!.get(dim) ?? 0;
          const delta = Math.abs(val - prevVal);
          if (delta > 0 && delta < K_ANONYMITY_THRESHOLD) {
            return err(transparencyError('GOVERNANCE_TRANSPARENCY_SUPPRESSION', { metric, dimension: dim, reason: 'cross_version_delta' }));
          }
        }
        const prevPub = priorTables?.[metric]?.cells[dim];
        if (typeof prevPub === 'number') {
          const delta = Math.abs(val - prevPub);
          if (delta > 0 && delta < K_ANONYMITY_THRESHOLD) {
            return err(transparencyError('GOVERNANCE_TRANSPARENCY_SUPPRESSION', { metric, dimension: dim, reason: 'cross_version_delta' }));
          }
        }
      }
    }

    if (suppressedCount === 1 && entries.length >= 2) {
      return err(transparencyError('GOVERNANCE_TRANSPARENCY_SUPPRESSION', { metric, reason: 'missing_complementary_suppression' }));
    }
    if ((suppressedCount > 0 || !totalsVisible) && table.total !== undefined) {
      return err(transparencyError('GOVERNANCE_TRANSPARENCY_SUPPRESSION', { metric, reason: 'total_disclosed_with_suppression' }));
    }
  }

  return ok(undefined);
}
