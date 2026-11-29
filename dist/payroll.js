"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.manilaSalesDate = exports.manilaMonthBoundary = void 0;
exports.payrollPeriod = payrollPeriod;
exports.payrollAdvanceExpense = payrollAdvanceExpense;
exports.parseDailyPay = parseDailyPay;
exports.payrollTotals = payrollTotals;
const client_1 = require("@prisma/client");
function payrollPeriod(value) {
    if (typeof value !== 'string' || !/^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(value))
        return null;
    const month = new Date(value + '-01T00:00:00Z');
    const previous = new Date(month);
    previous.setUTCMonth(previous.getUTCMonth() - 1);
    const next = new Date(month);
    next.setUTCMonth(next.getUTCMonth() + 1);
    return { month, previous, next };
}
const manilaOffset = 8 * 60 * 60 * 1000;
const manilaMonthBoundary = (day) => new Date(day.getTime() - manilaOffset);
exports.manilaMonthBoundary = manilaMonthBoundary;
const manilaSalesDate = (timestamp) => new Date(timestamp.getTime() + manilaOffset).toISOString().slice(0, 10);
exports.manilaSalesDate = manilaSalesDate;
function payrollAdvanceExpense(advance, employeeName) {
    return {
        expenseId: `payroll-advance-${advance.id}`,
        category: 'Payroll',
        description: `Cash advance for ${employeeName}`,
        expDate: advance.date,
        amount: advance.amount,
    };
}
function parseDailyPay(value, nextMonth) {
    if (value === null)
        return { dailyRate: null, daysWorked: null };
    if (typeof value !== 'object' || !value)
        return undefined;
    const { dailyRate, daysWorked } = value;
    const maxDays = new Date(nextMonth.getTime() - 1).getUTCDate();
    if (typeof dailyRate !== 'string' || !/^\d{1,10}(\.\d{1,2})?$/.test(dailyRate) || Number(dailyRate) <= 0
        || typeof daysWorked !== 'string' || !/^\d{1,2}(\.\d{1,2})?$/.test(daysWorked) || Number(daysWorked) > maxDays)
        return undefined;
    return { dailyRate: new client_1.Prisma.Decimal(dailyRate), daysWorked: new client_1.Prisma.Decimal(daysWorked) };
}
function payrollTotals(jobs, deductions, daily) {
    const gross = daily?.dailyRate && daily.daysWorked
        ? daily.dailyRate.times(daily.daysWorked).toDecimalPlaces(2)
        : jobs.reduce((sum, job) => sum.plus(job.laborCost), new client_1.Prisma.Decimal(0));
    const deduction = deductions.reduce((sum, advance) => sum.plus(advance.amount), new client_1.Prisma.Decimal(0));
    return { gross, deduction, net: gross.minus(deduction) };
}
