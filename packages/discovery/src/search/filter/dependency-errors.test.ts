import assert from 'node:assert/strict';
import { it } from 'vitest';
import { appError, err, ok } from '@classrup/kernel';
import { assertPublicCell, RADII_KM } from '../../geoprivacy/coarse/index.ts';
import { compileFilter, validateFilter, type FilterPorts } from './index.ts';

const categoryId = '00000000-0000-7000-8000-000000000001';
const now = Date.parse('2026-11-04T10:00:00Z');
const ports: FilterPorts = {
  categories: { expand: () => ok([categoryId]) },
  currencies: { isRegistered: () => ok(true) },
};
const unavailable = err(appError('DEPENDENCY_UNAVAILABLE'));
const failed = () => err(appError('INTERNAL', { params: { diagnostic: 'synthetic dependency detail' } }));

it('maps a returned currency lookup failure to the same result as a thrown failure', () => {
  const input = { price: { currency: 'EUR', min: 10 } };
  assert.deepEqual(validateFilter(input, { ...ports, currencies: { isRegistered: failed } }), unavailable);
  assert.deepEqual(validateFilter(input, { ...ports, currencies: { isRegistered: () => { throw new Error('synthetic'); } } }), unavailable);
});

it('maps a returned taxonomy lookup failure to the same result as a thrown failure', () => {
  const input = { categoryIds: [categoryId] };
  assert.deepEqual(validateFilter(input, { ...ports, categories: { expand: failed } }), unavailable);
  assert.deepEqual(validateFilter(input, { ...ports, categories: { expand: () => { throw new Error('synthetic'); } } }), unavailable);
});

it('does not turn unknown categories or unregistered currencies into dependency failures', () => {
  const unknown = validateFilter({ categoryIds: [categoryId] }, { ...ports, categories: { expand: () => ok(null) } });
  assert.equal(unknown.ok, false);
  if (!unknown.ok) assert.equal(unknown.error.code, 'DISCOVERY_FILTER_INVALID');
  const currency = validateFilter({ price: { currency: 'EUR' } }, { ...ports, currencies: { isRegistered: () => ok(false) } });
  assert.equal(currency.ok, false);
  if (!currency.ok) assert.equal(currency.error.code, 'DISCOVERY_FILTER_CURRENCY_REQUIRED');
});

it('preserves successful validation, bound SQL parameters, and the existing coarse-region privacy boundary', () => {
  for (const distanceKm of RADII_KM) {
    const valid = validateFilter({ categoryIds: [categoryId], price: { currency: 'EUR', min: 10 }, centerCell: 'u4pru', distanceKm }, ports);
    assert.equal(valid.ok, true);
    if (!valid.ok) throw new Error('expected valid filter');
    assert.ok(valid.value.cells.length > 0 && valid.value.cells.length <= 512);
    assert.ok(valid.value.cells.every(c => c.length === (distanceKm <= 25 ? 5 : 4) && assertPublicCell(c).ok));
    const compiled = compileFilter(valid.value, now);
    assert.equal(compiled.ok, true);
    if (!compiled.ok) throw new Error('expected valid compilation');
    assert.ok(compiled.value.params.includes(categoryId));
    assert.ok(compiled.value.params.includes('EUR'));
    assert.ok(!compiled.value.sql.includes(categoryId) && !compiled.value.sql.includes('EUR'));
  }
  assert.equal(assertPublicCell('u4pruy').ok, false);
  assert.equal(validateFilter({ distanceKm: 10, centerCell: 'u4pruy' }, ports).ok, false);
  assert.equal(validateFilter({ distanceKm: 1, centerCell: 'u4pru' }, ports).ok, false);
});

it('repeated dependency failures remain deterministic and produce no partial result', () => {
  const input = { categoryIds: [categoryId], price: { currency: 'EUR' }, distanceKm: 10, centerCell: 'u4pru' };
  const broken: FilterPorts = { ...ports, categories: { expand: failed } };
  for (let i = 0; i < 1000; i++) assert.deepEqual(validateFilter(input, broken), unavailable);
});
