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

export function payrollTotals(jobs: { laborCost: Prisma.Decimal }[], deductions: { amount: Prisma.Decimal }[]) {
  const gross = jobs.reduce((sum, job) => sum.plus(job.laborCost), new Prisma.Decimal(0));
  const deduction = deductions.reduce((sum, advance) => sum.plus(advance.amount), new Prisma.Decimal(0));
  return { gross, deduction, net: gross.minus(deduction) };
}
