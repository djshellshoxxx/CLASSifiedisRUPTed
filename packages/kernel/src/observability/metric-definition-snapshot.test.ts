import { it as test } from 'vitest';
import assert from 'node:assert/strict';
import { createMetricsRegistry } from './metrics.ts';

for (const kind of ['counter', 'gauge', 'histogram'] as const) {
  test(`${kind} retains its registered name and help after caller edits the input`, () => {
    const registry = createMetricsRegistry();
    const spec = { name: 'classrup_test_original_total', help: 'Original description.' };
    const original = registry[kind](spec);
    if ('observe' in original) original.observe({}, 2);
    else original.inc({}, 2);
    const before = registry.render();
    spec.name = 'classrup_test_replacement_total';
    spec.help = 'Replacement description.';
    assert.equal(registry.render(), before);
    assert.equal(registry.value('classrup_test_original_total'), kind === 'histogram' ? 1 : 2);
    assert.equal(registry.value(spec.name), undefined);
    const replacement = registry[kind](spec);
    if ('observe' in replacement) replacement.observe({}, 3);
    else replacement.inc({}, 3);
    const after = registry.render();
    assert.equal(after.split('\n').filter(line => line.startsWith('# HELP classrup_test_original_total ')).length, 1);
    assert.equal(after.split('\n').filter(line => line.startsWith('# HELP classrup_test_replacement_total ')).length, 1);
    assert.equal(registry.value('classrup_test_original_total'), kind === 'histogram' ? 1 : 2);
    assert.equal(registry.value(spec.name), kind === 'histogram' ? 1 : 3);
  });
}

test('series-cap rejection is attributed to the original registered family', () => {
  const registry = createMetricsRegistry({ maxSeriesPerMetric: 1 });
  const spec = { name: 'classrup_test_hits_total', help: 'Hits.', labels: ['module'] as const };
  const counter = registry.counter(spec);
  counter.inc({ module: 'a' });
  spec.name = 'classrup_test_other_total';
  counter.inc({ module: 'b' });
  assert.equal(registry.value('classrup_metrics_dropped_series_total', { module: 'classrup_test_hits_total' }), 1);
  assert.equal(registry.value('classrup_metrics_dropped_series_total', { module: 'classrup_test_other_total' }), undefined);
});
