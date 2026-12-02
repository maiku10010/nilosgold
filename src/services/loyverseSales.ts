import { Prisma } from '@prisma/client';
import { prisma } from '../db';
import { activeJobStaff } from '../lib/jobStaff';

type Receipt = {
  receipt_number: string;
  receipt_date: string;
  receipt_type: string;
  cancelled_at?: string | null;
  customer_id?: string | null;
  total_money: number;
  line_items: { item_name: string; line_modifiers?: { name: string; option: string }[] }[];
};

let inProgress: Promise<void> | undefined;
let lastSuccess = 0;

const key = (value: string) => value.trim().toLocaleLowerCase();

export async function importLoyverseSales(token: string) {
  const signal = AbortSignal.timeout(6000);
  async function get<T>(path: string, params: URLSearchParams): Promise<T> {
    const response = await fetch('https://api.loyverse.com/v1.0/' + path + '?' + params, {
      headers: { Authorization: 'Bearer ' + token, Accept: 'application/json' },
      redirect: 'error',
      signal,
    });
    if (!response.ok) throw new Error('Loyverse returned HTTP ' + response.status);
    return response.json() as Promise<T>;
  }

  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    if (cursor) seen.add(cursor);
    const params = new URLSearchParams({ limit: '50' });
    if (cursor) params.set('cursor', cursor);
    const page = await get<{ receipts: Receipt[]; cursor?: string }>('receipts', params);
    const eligible = page.receipts.flatMap(receipt => {
      const services = receipt.line_items.map(line => key(line.item_name));
      const date = new Date(receipt.receipt_date);
      if (receipt.receipt_type !== 'SALE' || receipt.cancelled_at || !receipt.receipt_number ||
          !Number.isFinite(receipt.total_money) || receipt.total_money <= 0 || !Number.isFinite(date.getTime()) ||
          !services.length || !services.every(service => service === 'repair' || service === 'cleaning')) return [];
      const modifiers = [...new Set(receipt.line_items.flatMap(line => (line.line_modifiers ?? [])
        .filter(modifier => key(modifier.name) === 'labor cost').map(modifier => modifier.option.trim()).filter(Boolean)))];
      return [{ receipt, date, modifiers, invoiceId: 'LV-' + receipt.receipt_number,
        serviceType: services.includes('repair') ? 'Repair' : 'Cleaning' }];
    });
    if (eligible.length) {
      const existing = await prisma.sales.findMany({
        where: { invoiceId: { in: eligible.map(entry => entry.invoiceId) } },
        select: { invoiceId: true, jobCostId: true, deletedAt: true, clientId: true, empId: true, salesDate: true, serviceType: true, description: true },
      });
      for (const sale of existing) {
        if (sale.deletedAt || sale.jobCostId) continue;
        const jobCostId = 'JOB-' + sale.invoiceId;
        await prisma.$transaction(async tx => {
          const staged = await tx.sales.updateMany({
            where: { invoiceId: sale.invoiceId, jobCostId: null, deletedAt: null },
            data: { status: 'PENDING' },
          });
          if (!staged.count) return;
          await tx.job_Cost.create({ data: {
            jobCostId, status: 'PENDING', clientId: sale.clientId, empId: sale.empId,
            serviceType: sale.serviceType, itemName: sale.serviceType, jobDate: sale.salesDate,
          } });
          await tx.sales.update({ where: { invoiceId: sale.invoiceId }, data: { jobCostId } });
        });
      }
      const imported = new Set(existing.map(sale => sale.invoiceId));
      const pending = eligible.filter(entry => !imported.has(entry.invoiceId));
      if (pending.length) {
        const ids = [...new Set(pending.flatMap(({ receipt }) => receipt.customer_id ? [receipt.customer_id] : []))];
        const customers = ids.length
          ? (await get<{ customers: { id: string; name: string }[] }>('customers', new URLSearchParams({ customer_ids: ids.join(',') }))).customers
          : [];
        const customerNames = new Map(customers.map(customer => [customer.id, customer.name]));
        const staff = await prisma.employee.findMany({ where: activeJobStaff, select: { empId: true, empName: true } });

        for (const { receipt, date, modifiers, invoiceId, serviceType } of pending) {
          const matches = modifiers.length === 1 ? staff.filter(employee => key(employee.empName) === key(modifiers[0])) : [];
          const clientId = 'LV-' + (receipt.customer_id || 'walk-in-' + receipt.receipt_number);
          const clientName = receipt.customer_id ? customerNames.get(receipt.customer_id)?.trim() || 'Loyverse customer' : 'Walk-in';
          try {
            await prisma.$transaction(async tx => {
              await tx.client.upsert({ where: { clientId }, update: {}, create: { clientId, clientName } });
              const empId = matches.length === 1 ? matches[0].empId : undefined;
              const jobCostId = 'JOB-' + invoiceId;
              await tx.job_Cost.create({ data: {
                jobCostId, status: 'PENDING', clientId, empId, serviceType, itemName: serviceType, jobDate: date,
              } });
              await tx.sales.create({ data: {
                invoiceId, clientId, jobCostId, serviceType, salesDate: date, status: 'PENDING', price: receipt.total_money,
                empId,
                description: modifiers.join(', ') || null,
                payments: { create: { paymentId: invoiceId, amount: receipt.total_money, paidAt: date, method: 'Loyverse' } },
              } });
            });
          } catch (error) {
            if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') ||
                !await prisma.sales.findUnique({ where: { invoiceId }, select: { invoiceId: true } })) throw error;
          }
        }
      }
    }
    cursor = page.cursor;
  } while (cursor && !seen.has(cursor) && !signal.aborted);
}

export function syncLoyverseSales() {
  const token = process.env.LOYVERSE_ACCESS_TOKEN?.trim();
  if (!token || Date.now() - lastSuccess < 30_000) return;
  inProgress ??= importLoyverseSales(token)
    .then(() => { lastSuccess = Date.now(); })
    .catch(() => { console.warn('Loyverse sales sync could not complete. It will retry on a later sales request.'); })
    .finally(() => { inProgress = undefined; });
  return inProgress;
}
