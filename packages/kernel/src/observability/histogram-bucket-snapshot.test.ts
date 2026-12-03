import { it as test } from 'vitest';
import assert from 'node:assert/strict';
import { createMetricsRegistry } from './metrics.ts';

const name = 'classrup_test_duration_ms';
const help = 'Duration.';
const samples = (registry: ReturnType<typeof createMetricsRegistry>) => registry.render().split('\n').filter(line => line.startsWith(`${name}_`));

test('registered bucket boundaries stay stable when caller changes its array', () => {
  const registry = createMetricsRegistry();
  const buckets = [10, 100];
  const histogram = registry.histogram({ name, help, buckets });
  histogram.observe({}, 5);
  histogram.observe({}, 50);
  const before = samples(registry);
  buckets[0] = 20;
  buckets.push(200);
  assert.deepEqual(samples(registry), before);
  histogram.observe({}, 15);
  assert.deepEqual(samples(registry), [
    `${name}_bucket{le="10"} 1`, `${name}_bucket{le="100"} 3`,
    `${name}_bucket{le="+Inf"} 3`, `${name}_sum 70`, `${name}_count 3`,
  ]);
});

test('later label series use the registered definition, not caller mutations', () => {
  const registry = createMetricsRegistry();
  const buckets = [10, 100];
  const histogram = registry.histogram({ name, help, buckets, labels: ['module'] });
  histogram.observe({ module: 'a' }, 50);
  buckets.splice(0, 2, 500);
  histogram.observe({ module: 'b' }, 50);
  const lines = samples(registry);
  for (const module of ['a', 'b']) {
    assert.ok(lines.includes(`${name}_bucket{module="${module}",le="10"} 0`));
    assert.ok(lines.includes(`${name}_bucket{module="${module}",le="100"} 1`));
    assert.ok(lines.includes(`${name}_count{module="${module}"} 1`));
  }
});

test('re-registration compares the original definition after caller changes', () => {
  const registry = createMetricsRegistry();
  const buckets = [10, 100];
  const histogram = registry.histogram({ name, help, buckets });
  buckets[0] = 20;
  const same = registry.histogram({ name, help, buckets: [10, 100] });
  same.observe({}, 5);
  histogram.observe({}, 50);
  assert.equal(registry.value(name), 2);
  assert.throws(() => registry.histogram({ name, help, buckets }), /different definition/);
});
