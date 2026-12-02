import { Prisma } from '@prisma/client';

export function payrollPeriod(value: unknown) {
  if (typeof value !== 'string' || !/^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(value)) return null;
  const month = new Date(value + '-01T00:00:00Z');
  const previous = new Date(month);
  previous.setUTCMonth(previous.getUTCMonth() - 1);
  const next = new Date(month);
  next.setUTCMonth(next.getUTCMonth() + 1);
  return { month, previous, next };
}

const manilaOffset = 8 * 60 * 60 * 1000;
export const manilaMonthBoundary = (day: Date) => new Date(day.getTime() - manilaOffset);
export const manilaSalesDate = (timestamp: Date) => new Date(timestamp.getTime() + manilaOffset).toISOString().slice(0, 10);

export function payrollAdvanceExpense(advance: { id: string; date: Date; amount: Prisma.Decimal }, employeeName: string) {
  return {
    expenseId: `payroll-advance-${advance.id}`,
    category: 'Payroll',
    description: `Cash advance for ${employeeName}`,
    expDate: advance.date,
    amount: advance.amount,
  };
}

export function parseDailyPay(value: unknown, nextMonth: Date) {
  if (value === null) return { dailyRate: null, daysWorked: null };
  if (typeof value !== 'object' || !value) return undefined;
  const { dailyRate, daysWorked } = value as Record<string, unknown>;
  const maxDays = new Date(nextMonth.getTime() - 1).getUTCDate();
  if (typeof dailyRate !== 'string' || !/^\d{1,10}(\.\d{1,2})?$/.test(dailyRate) || Number(dailyRate) <= 0
    || typeof daysWorked !== 'string' || !/^\d{1,2}(\.\d{1,2})?$/.test(daysWorked) || Number(daysWorked) > maxDays) return undefined;
  return { dailyRate: new Prisma.Decimal(dailyRate), daysWorked: new Prisma.Decimal(daysWorked) };
}

export function parseCommissionGoldRate(value: unknown) {
  if (value === undefined || value === null || value === '') return null;
  const input = String(value);
  const rate = new Prisma.Decimal(/^\d+(\.\d{1,2})?$/.test(input) ? input : 0);
  if (!rate.isFinite() || !rate.gt(0) || rate.gte('10000000000') || rate.decimalPlaces() > 2) {
    throw Object.assign(new Error('Enter a positive gold market rate per gram with up to two decimal places.'), { statusCode: 400 });
  }
  return rate;
}

export const commissionJobFields = { serviceType: true, customerGold: true, goldScrap: true, commissionGoldRate: true } as const;

export function customGoldCommission(job: {
  serviceType: string; customerGold: boolean; goldScrap: Prisma.Decimal | null; commissionGoldRate: Prisma.Decimal | null;
} | null | undefined, employeeName: string) {
  const firstName = employeeName.trim().split(/\s+/)[0].toLowerCase();
  if (job?.serviceType !== 'Custom' || !job.goldScrap?.gt(0) || !job.commissionGoldRate?.gt(0) ||
      !((firstName === 'dave' || firstName === 'nilo') || (!job.customerGold && firstName === 'keneth'))) return new Prisma.Decimal(0);
  return job.goldScrap.times('0.70').times(job.commissionGoldRate).times('0.90').toDecimalPlaces(2);
}

export function payrollTotals(
  jobs: { laborCost: Prisma.Decimal; commission?: Prisma.Decimal }[],
  deductions: { amount: Prisma.Decimal }[],
  daily?: { dailyRate: Prisma.Decimal | null; daysWorked: Prisma.Decimal | null },
) {
  const commission = jobs.reduce((sum, job) => sum.plus(job.commission ?? 0), new Prisma.Decimal(0));
  const basePay = daily?.dailyRate && daily.daysWorked
    ? daily.dailyRate.times(daily.daysWorked).toDecimalPlaces(2)
    : jobs.reduce((sum, job) => sum.plus(job.laborCost), new Prisma.Decimal(0));
  const deduction = deductions.reduce((sum, advance) => sum.plus(advance.amount), new Prisma.Decimal(0));
  const gross = basePay.plus(commission);
  return { gross, commission, deduction, net: gross.minus(deduction) };
}
