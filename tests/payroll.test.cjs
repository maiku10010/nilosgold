const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Prisma } = require('@prisma/client');
const { payrollPeriod, manilaMonthBoundary, manilaSalesDate, payrollTotals, parseDailyPay } = require('../dist/payroll');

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

test('daily pay uses recorded days and rate, rounds gross to cents, and still deducts advances', () => {
  const { next } = payrollPeriod('2028-02');
  const daily = parseDailyPay({ dailyRate: '700.01', daysWorked: '2.50' }, next);
  const jobs = [{ laborCost: new Prisma.Decimal('5000') }];
  const advances = [{ amount: new Prisma.Decimal('100.10') }];
  const { gross, net } = payrollTotals(jobs, advances, daily);
  assert.equal(gross.toFixed(2), '1750.03');
  assert.equal(net.toFixed(2), '1649.93');
  const zeroDays = parseDailyPay({ dailyRate: '700', daysWorked: '0' }, next);
  assert.equal(payrollTotals(jobs, [], zeroDays).gross.toFixed(2), '0.00');
  assert.equal(payrollTotals(jobs, [], parseDailyPay(null, next)).gross.toFixed(2), '5000.00');
});

test('daily-pay settings reject invalid amounts and days beyond the selected month', () => {
  const { next } = payrollPeriod('2027-02');
  assert.ok(parseDailyPay({ dailyRate: '700', daysWorked: '28.00' }, next));
  for (const payload of [
    undefined, { dailyRate: '700' }, { dailyRate: '0', daysWorked: '1' },
    { dailyRate: '700.001', daysWorked: '1' }, { dailyRate: '700', daysWorked: '-1' },
    { dailyRate: '700', daysWorked: '28.01' },
  ]) assert.equal(parseDailyPay(payload, next), undefined);
});
