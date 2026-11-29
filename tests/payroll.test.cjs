const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Prisma } = require('@prisma/client');
const { payrollPeriod, manilaMonthBoundary, manilaSalesDate, payrollTotals } = require('../dist/payroll');

test('January payroll deducts December advances and uses Manila dates for invoice timestamps', () => {
  const period = payrollPeriod('2027-01');
  assert.equal(period.previous.toISOString(), '2026-12-01T00:00:00.000Z');
  assert.equal(period.next.toISOString(), '2027-02-01T00:00:00.000Z');
  assert.equal(manilaMonthBoundary(period.month).toISOString(), '2026-12-31T16:00:00.000Z');
  assert.equal(manilaSalesDate(new Date('2026-12-31T15:59:59Z')), '2026-12-31');
  assert.equal(manilaSalesDate(new Date('2026-12-31T16:00:00Z')), '2027-01-01');
  assert.equal(payrollPeriod('2027-13'), null);
});

test('sums the full labor cost and subtracts all incoming advances to the cent', () => {
  const jobs = ['200.18', '50.13'].map(value => ({ laborCost: new Prisma.Decimal(value) }));
  const advances = ['40.10', '60.11'].map(value => ({ amount: new Prisma.Decimal(value) }));
  const result = payrollTotals(jobs, advances);
  assert.deepEqual([result.gross, result.deduction, result.net].map(value => value.toFixed(2)), ['250.31', '100.21', '150.10']);
  assert.equal(payrollTotals([], advances).net.toFixed(2), '-100.21');
  assert.equal(payrollTotals(jobs, []).net.toFixed(2), '250.31');
});
