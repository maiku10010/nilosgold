const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Prisma } = require('@prisma/client');
const { randomUUID } = require('node:crypto');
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

test('payroll saves post net expenses once, keep advance dates, and reverse a reopened payment', async () => {
  const records = new Map();
  const advances = new Map();
  const expenses = new Map();
  const tx = {
    $executeRaw: async () => {},
    employee: { findFirst: async () => ({ empName: 'Test Employee' }) },
    sales: { findMany: async () => [{ empId: 'EMP1', job: { laborCost: new Prisma.Decimal('1000') } }] },
    payrollMonth: {
      findUnique: async ({ where }) => records.get(where.empId_month.month.toISOString()),
      findMany: async () => [],
      upsert: async ({ create }) => records.set(create.month.toISOString(), create),
    },
    payrollAdvance: {
      findUnique: async ({ where }) => advances.get(where.id),
      create: async ({ data }) => {
        const row = { ...data, amount: new Prisma.Decimal(data.amount) };
        advances.set(data.id, row);
        return row;
      },
      findMany: async ({ where }) => [...advances.values()].filter(row => row.date >= where.date.gte && row.date < where.date.lt),
    },
    expenses: {
      findFirst: async ({ where }) => expenses.get(where.expenseId),
      upsert: async ({ create }) => { expenses.set(create.expenseId, create); return create; },
      updateMany: async ({ where }) => expenses.delete(where.expenseId),
    },
  };
  const dbModule = require.resolve('../dist/db');
  require.cache[dbModule] = { exports: { prisma: { $transaction: async run => run(tx) } } };
  const router = require('../dist/routes/payroll').default;
  const handle = router.stack.find(layer => layer.route.methods.put).route.stack[0].handle;
  const save = async (period, body) => {
    let result;
    await handle({ params: { empId: 'EMP1', period }, body }, { json: value => { result = value; } });
    return result;
  };
  try {
    const advance = { id: randomUUID(), date: '2025-10-20', amount: '225.50' };
    const disbursement = await save('2025-10', { status: 'Cash Advance', advance });
    assert.equal(disbursement.expense.amount.toFixed(2), '225.50');
    assert.equal(disbursement.expense.expDate.toISOString().slice(0, 10), advance.date);
    assert.deepEqual(await save('2025-10', { status: 'Cash Advance', advance }), disbursement);
    assert.equal(advances.size, 1);
    const payment = await save('2025-11', { status: 'Paid' });
    assert.equal(payment.expense.amount.toFixed(2), '774.50');
    assert.equal(payment.expense.expDate.toISOString().slice(0, 10), manilaSalesDate(new Date()));
    assert.equal((await save('2025-11', { status: 'Paid' })).expense, payment.expense);
    assert.equal(expenses.size, 1);
    const reopened = await save('2025-11', { status: 'Unpaid' });
    assert.equal(reopened.removedExpenseId, payment.expense.expenseId);
    assert.equal(expenses.size, 0);
    assert.equal(advances.size, 1);
  } finally {
    delete require.cache[dbModule];
  }
});

test('custom residual-gold commission uses the saved market rate and worker eligibility', () => {
  const { customGoldCommission, parseCommissionGoldRate } = require('../dist/payroll');
  const job = { serviceType: 'Custom', customerGold: true, goldScrap: new Prisma.Decimal('2.25'), commissionGoldRate: parseCommissionGoldRate('6000') };
  assert.equal(customGoldCommission(job, 'Dave').toFixed(2), '8505.00');
  assert.equal(customGoldCommission(job, 'Nilo').toFixed(2), '8505.00');
  assert.equal(customGoldCommission(job, 'Keneth Maceda').toFixed(2), '0.00');
  assert.equal(customGoldCommission({ ...job, customerGold: false }, 'Keneth Maceda').toFixed(2), '8505.00');
  assert.equal(customGoldCommission({ ...job, commissionGoldRate: null }, 'Dave').toFixed(2), '0.00');
  assert.throws(() => parseCommissionGoldRate('bad'), { statusCode: 400 });
});
