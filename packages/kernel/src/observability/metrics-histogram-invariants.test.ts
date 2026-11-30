import { deepStrictEqual, strictEqual } from 'node:assert/strict';
import { it } from 'vitest';
import { createMetricsRegistry } from './metrics.ts';

// PS-121-06.R02: supplement the existing T07 fixed exposition example.
// Adapt the historical histogram property to the current registry and label contract.
it('keeps histogram buckets, sums and counts consistent across boundaries and label series', () => {
  const name = 'classrup_test_duration_ms';
  const buckets = [10, 100, 300];
  const samples = [0, 9, 10, 11, 99, 100, 101, 299, 300, 301];

  function check(values: readonly number[]): void {
    const observations = values.map((value, i) => ({ module: i % 2 === 0 ? 'a' : 'b', value }));
    const expected: string[] = [];
    for (const module of ['a', 'b']) {
      const series = observations.filter(o => o.module === module).map(o => o.value);
      if (series.length === 0) continue;
      // Independent oracle: count each upper-bound predicate directly from inputs.
      for (const bound of buckets) {
        expected.push(`${name}_bucket{module="${module}",le="${bound}"} ${series.filter(v => v <= bound).length}`);
      }
      expected.push(`${name}_bucket{module="${module}",le="+Inf"} ${series.length}`);
      expected.push(`${name}_sum{module="${module}"} ${series.reduce((sum, v) => sum + v, 0)}`);
      expected.push(`${name}_count{module="${module}"} ${series.length}`);
    }

    const render = (ordered: typeof observations): string => {
      const registry = createMetricsRegistry();
      const histogram = registry.histogram({ name, help: 'Duration.', labels: ['module'], buckets });
      for (const { module, value } of ordered) histogram.observe({ module }, value);
      const first = registry.render();
      deepStrictEqual(first.split('\n').filter(line => line.startsWith(`${name}_`)), expected);
      strictEqual(registry.render(), first, 'rendering must be a pure read');
      for (const module of ['a', 'b']) {
        const count = observations.filter(o => o.module === module).length;
        strictEqual(registry.value(name, { module }), count || undefined);
      }
      return first;
    };
    strictEqual(render(observations), render([...observations].reverse()), 'integer observations must be order independent');
  }

  // Exhaust all sequences of length 0–3 around every boundary, including overflow buckets.
  function visit(values: number[]): void {
    check(values);
    if (values.length < 3) for (const sample of samples) visit([...values, sample]);
  }
  visit([]);
  check(Array.from({ length: 10_000 }, (_, i) => samples[i % samples.length]!));
});
