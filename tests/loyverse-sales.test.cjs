const assert = require('node:assert/strict');
const { test } = require('node:test');

test('imports eligible Loyverse sales once and preserves edits and deleted sales', async (t) => {
  const sales = new Map();
  const clients = new Map();
  const jobs = new Map();
  const prisma = {
    sales: {
      findMany: async ({ where }) => where.invoiceId.in.filter(id => sales.has(id)).map(invoiceId => sales.get(invoiceId)),
      updateMany: async ({ where, data }) => {
        const row = sales.get(where.invoiceId);
        if (!row || row.jobCostId || row.deletedAt) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      },
      update: async ({ where, data }) => Object.assign(sales.get(where.invoiceId), data),
      create: async ({ data }) => {
        assert.ok(!sales.has(data.invoiceId));
        sales.set(data.invoiceId, data);
      },
    },
    job_Cost: {
      create: async ({ data }) => { jobs.set(data.jobCostId, data); },
      findFirst: async ({ where }) => {
        const job = jobs.get(where.jobCostId);
        return { ...job, sales: [...sales.values()].find(sale => sale.jobCostId === where.jobCostId) };
      },
      update: async ({ where, data }) => Object.assign(jobs.get(where.jobCostId), data),
      findUniqueOrThrow: async ({ where }) => {
        const job = jobs.get(where.jobCostId);
        const sale = [...sales.values()].find(sale => sale.jobCostId === where.jobCostId);
        return { ...job, sales: { ...sale, payments: [sale.payments.create] } };
      },
    },
    client: { upsert: async ({ where, create }) => { if (!clients.has(where.clientId)) clients.set(where.clientId, create); } },
    employee: { findMany: async () => [{ empId: 'EMP1', empName: 'Nilo' }] },
    $transaction: work => work(prisma),
  };
  require.cache[require.resolve('../dist/db')] = { exports: { prisma } };
  const { importLoyverseSales } = require('../dist/services/loyverseSales');

  const repair = {
    receipt_number: '1-0003', receipt_date: '2026-12-02T12:52:00Z', receipt_type: 'SALE',
    total_money: 100, customer_id: 'customer-1',
    line_items: [{ item_name: 'Repair', line_modifiers: [{ name: 'Labor Cost', option: 'Nilo' }] }],
  };
  t.mock.method(global, 'fetch', async input => {
    const url = new URL(input);
    if (url.pathname.endsWith('/customers')) {
      assert.equal(url.searchParams.get('customer_ids'), 'customer-1');
      return Response.json({ customers: [{ id: 'customer-1', name: 'Test Customer' }] });
    }
    if (url.searchParams.has('cursor')) return Response.json({ receipts: [
      { ...repair, receipt_number: '1-0004', customer_id: null, line_items: [{ item_name: 'Cleaning' }] },
    ] });
    return Response.json({ cursor: 'older', receipts: [
      repair,
      { ...repair, receipt_number: '1-0005', receipt_type: 'REFUND' },
      { ...repair, receipt_number: '1-0006', line_items: [{ item_name: 'Custom' }] },
      { ...repair, receipt_number: '1-0007', cancelled_at: repair.receipt_date },
    ] });
  });

  await importLoyverseSales('test-token');
  assert.equal(sales.size, 2);
  const sale = sales.get('LV-1-0003');
  assert.equal(sale.status, "PENDING");
  assert.equal(jobs.get(sale.jobCostId).status, "PENDING");
  assert.equal(sale.price, 100);
  assert.equal(sale.payments.create.amount, 100);
  assert.equal(sale.empId, 'EMP1');
  assert.equal(sale.description, 'Nilo');
  assert.equal(clients.get(sale.clientId).clientName, 'Test Customer');
  assert.equal(clients.get(sales.get('LV-1-0004').clientId).clientName, 'Walk-in');

  const router = require('../dist/routes/job_costing').default;
  const approve = router.stack.find(layer => layer.route?.path === '/:jobCostId/approve').route.stack[0].handle;
  const response = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(data) { this.data = data; } };
  await approve({ params: { jobCostId: sale.jobCostId }, user: { empRole: 'Staff' } }, response);
  assert.equal(response.statusCode, 403);
  assert.equal(sale.status, 'PENDING');
  response.statusCode = 200;
  await approve({ params: { jobCostId: sale.jobCostId }, user: { empRole: 'Admin' } }, response);
  assert.equal(response.statusCode, 200);
  assert.equal(sale.status, 'FINISHED');
  assert.equal(response.data.sales.payment, 100);

  sale.price = 125;
  sales.get('LV-1-0004').deletedAt = new Date();
  await importLoyverseSales('test-token');
  assert.equal(sales.size, 2);
  assert.equal(sale.price, 125);
  assert.ok(sales.get('LV-1-0004').deletedAt);
  assert.equal(sale.status, 'FINISHED');

  // A receipt imported under the previous policy moves to costing with its edits intact.
  const previousJob = sale.jobCostId;
  jobs.delete(previousJob);
  delete sale.jobCostId;
  await importLoyverseSales('test-token');
  assert.equal(sale.status, 'PENDING');
  assert.equal(sale.jobCostId, previousJob);
  assert.equal(sale.price, 125);
});
