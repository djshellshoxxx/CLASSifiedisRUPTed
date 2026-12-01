import assert from 'node:assert/strict';
import { it as test } from 'vitest';
import { createMetricsRegistry } from './metrics.ts';

// PS-121-09.T06: a configured cap must be a positive, safe integer.
for (const cap of [NaN, Infinity, -Infinity, -1, 0, 0.5, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
  test(`TEST-PS-121-09.T06 rejects invalid configured cap ${cap}`, () => {
    assert.throws(() => createMetricsRegistry({ maxSeriesPerMetric: cap }), RangeError);
  });
}
const spec = { name: 'classrup_test_cap_total', help: 'Synthetic cap test.', labels: ['module'] as const };
for (const kind of ['counter', 'gauge', 'histogram'] as const) {
  test(`TEST-PS-121-09.T06 ${kind} honors one-series cap and counts rejected updates`, () => {
    const registry = createMetricsRegistry({ maxSeriesPerMetric: 1 });
    const metric = registry[kind](spec);
    const update = (module: string, value: number) => {
      if ('observe' in metric) metric.observe({ module }, value);
      else metric.inc({ module }, value);
    };
    update('retained', 1);
    update('overflow', 1);
    update('overflow', 1);
    update('retained', 1);
    assert.equal(registry.value(spec.name, { module: 'retained' }), 2);
    assert.equal(registry.value(spec.name, { module: 'overflow' }), undefined);
    assert.equal(registry.value('classrup_metrics_dropped_series_total', { module: spec.name }), 2);
  });
}
test('TEST-PS-121-09.T06 default cap remains 1,000 and a repeated retained series still updates', () => {
  const registry = createMetricsRegistry();
  const metric = registry.counter(spec);
  for (let i = 0; i <= 1000; i++) metric.inc({ module: `module-${i}` });
  metric.inc({ module: 'module-0' });
  assert.equal(registry.value(spec.name, { module: 'module-0' }), 2);
  assert.equal(registry.value(spec.name, { module: 'module-999' }), 1);
  assert.equal(registry.value(spec.name, { module: 'module-1000' }), undefined);
  assert.equal(registry.value('classrup_metrics_dropped_series_total', { module: spec.name }), 1);
});
