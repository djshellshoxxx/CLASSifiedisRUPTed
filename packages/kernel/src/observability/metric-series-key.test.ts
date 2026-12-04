import assert from 'node:assert/strict';
import { it as test } from 'vitest';
import { createMetricsRegistry } from './metrics.ts';

const first = { module: 'alpha\u0001code=beta', code: 'gamma' };
const second = { module: 'alpha', code: 'beta\u0001code=gamma' };
const labels = ['module', 'code'] as const;
const name = 'classrup_test_series_total';
const spec = { name, help: 'Synthetic series identity', labels };

for (const reverse of [false, true]) {
  const [a, b] = reverse ? [second, first] : [first, second];
  test(`counter series stay distinct (reverse=${reverse})`, () => {
    const registry = createMetricsRegistry();
    const counter = registry.counter(spec);
    counter.inc(a, 2); counter.inc(b, 3);
    assert.equal(registry.value(name, a), 2);
    assert.equal(registry.value(name, b), 3);
    assert.equal(registry.render().split('\n').filter(line => line.startsWith(name + '{')).length, 2);
  });
  test(`gauge series stay distinct (reverse=${reverse})`, () => {
    const registry = createMetricsRegistry();
    const gauge = registry.gauge(spec);
    gauge.set(a, 2); gauge.set(b, 3);
    assert.equal(registry.value(name, a), 2);
    assert.equal(registry.value(name, b), 3);
  });
  test(`histogram series stay distinct (reverse=${reverse})`, () => {
    const registry = createMetricsRegistry();
    const histogram = registry.histogram({ ...spec, buckets: [1, 5] });
    histogram.observe(a, 2); histogram.observe(b, 3); histogram.observe(b, 4);
    assert.equal(registry.value(name, a), 1);
    assert.equal(registry.value(name, b), 2);
    assert.equal(registry.render().split('\n').filter(line => line.startsWith(name + '_count{')).length, 2);
  });
}
test('equivalent omitted and empty label values retain the existing behavior', () => {
  const registry = createMetricsRegistry();
  const counter = registry.counter(spec);
  counter.inc({ module: 'alpha' }); counter.inc({ module: 'alpha', code: '' });
  assert.equal(registry.value(name, { module: 'alpha' }), 2);
  assert.equal(registry.value(name, { code: '', module: 'alpha' }), 2);
});
test('distinct ordinary strings still respect the per-metric series cap', () => {
  const registry = createMetricsRegistry({ maxSeriesPerMetric: 2 });
  const counter = registry.counter(spec);
  counter.inc({ module: 'a', code: 'b' }); counter.inc({ module: 'a', code: 'c' }); counter.inc({ module: 'a', code: 'd' });
  assert.equal(registry.value(name, { module: 'a', code: 'b' }), 1);
  assert.equal(registry.value(name, { module: 'a', code: 'c' }), 1);
  assert.equal(registry.value(name, { module: 'a', code: 'd' }), undefined);
  assert.equal(registry.value('classrup_metrics_dropped_series_total', { module: name }), 1);
});
