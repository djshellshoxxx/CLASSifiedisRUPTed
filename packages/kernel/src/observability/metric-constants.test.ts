import assert from 'node:assert/strict';
import { it as test } from 'vitest';
import { ALLOWED_LABELS, DEFAULT_MS_BUCKETS, createMetricsRegistry } from './metrics.ts';

// PS-121-02.R01: public constants cannot drift through consumer mutation.
test('exported label allowlist is immutable at runtime', () => {
  assert.equal(Object.isFrozen(ALLOWED_LABELS), true);
  assert.equal(Reflect.set(ALLOWED_LABELS, 0, 'module'), false);
  assert.deepEqual(ALLOWED_LABELS, ['tenant', 'module', 'code', 'outcome']);
  const registry = createMetricsRegistry();
  const name = 'classrup_test_labels_total';
  registry.counter({ name, help: 'Synthetic label test.', labels: ['tenant'] }).inc({ tenant: 'synthetic' });
  assert.equal(registry.value(name, { tenant: 'synthetic' }), 1);
});

test('exported default duration buckets remain immutable across registries', () => {
  assert.equal(Object.isFrozen(DEFAULT_MS_BUCKETS), true);
  assert.equal(Reflect.set(DEFAULT_MS_BUCKETS, 0, 6), false);
  assert.deepEqual(DEFAULT_MS_BUCKETS, [5, 10, 25, 50, 100, 150, 250, 300, 500, 1000, 2500, 5000]);
  const a = createMetricsRegistry();
  const b = createMetricsRegistry();
  const name = 'classrup_test_duration_ms';
  for (const registry of [a, b]) registry.histogram({ name, help: 'Synthetic duration test.' }).observe({}, 150);
  assert.equal(a.render(), b.render());
  assert.match(a.render(), /classrup_test_duration_ms_bucket\{le="150"\} 1/);
  assert.match(a.render(), /classrup_test_duration_ms_bucket\{le="300"\} 1/);
});
