import assert from 'node:assert/strict';
import { it as test } from 'vitest';
import { createMetricsRegistry, type LabelName } from './metrics.ts';

const name = 'classrup_test_registration_total';
const help = 'Synthetic registration.';

test('sparse histogram buckets reject before family registration', () => {
  for (const buckets of [new Array<number>(2), [, 100] as number[], [10, , 100] as number[]]) {
    const registry = createMetricsRegistry();
    const before = registry.render();
    assert.throws(() => registry.histogram({ name, help, buckets }), /buckets/);
    assert.equal(registry.render(), before);
    const histogram = registry.histogram({ name, help, buckets: [10, 100] });
    histogram.observe({}, 50);
    assert.equal(registry.value(name), 1);
  }
});

test('duplicate declared label names reject before any series can render', () => {
  for (const kind of ['counter', 'gauge', 'histogram'] as const) {
    const registry = createMetricsRegistry();
    const labels: LabelName[] = ['module', 'code', 'module'];
    const before = registry.render();
    assert.throws(() => registry[kind]({ name, help, labels }), /label/);
    assert.equal(registry.render(), before);
    const metric = registry[kind]({ name, help, labels: ['module', 'code'] });
    if ('observe' in metric) metric.observe({ module: 'synthetic', code: 'OK' }, 5);
    else metric.inc({ module: 'synthetic', code: 'OK' });
    const samples = registry.render().split('\n').filter(line => line.startsWith(name));
    assert.ok(samples.length > 0);
    assert.ok(samples.every(line => line.match(/module=/g)?.length === 1));
  }
});

test('a different help description is a conflicting registration, not an identical one', () => {
  for (const kind of ['counter', 'gauge', 'histogram'] as const) {
    const registry = createMetricsRegistry();
    const metric = registry[kind]({ name, help, labels: ['module'] });
    const labels = { module: 'synthetic' };
    if ('observe' in metric) metric.observe(labels, 1);
    else metric.inc(labels);
    const before = registry.render();
    assert.throws(() => registry[kind]({ name, help: 'Different description.', labels: ['module'] }), /different definition/);
    assert.equal(registry.render(), before);
    const same = registry[kind]({ name, help, labels: ['module'] });
    if ('observe' in same) same.observe(labels, 1);
    else same.inc(labels);
    assert.equal(registry.value(name, labels), 2);
  }
});
