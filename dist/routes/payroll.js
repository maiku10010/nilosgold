"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const client_1 = require("@prisma/client");
const express_1 = require("express");
const db_1 = require("../db");
const validation_1 = require("../validation");
const payroll_1 = require("../payroll");
const router = (0, express_1.Router)();
const statuses = ['Paid', 'Unpaid', 'Cash Advance'];
function eligibleSales(month, next) {
    return {
        deletedAt: null, salesDate: { gte: (0, payroll_1.manilaMonthBoundary)(month), lt: (0, payroll_1.manilaMonthBoundary)(next) },
        OR: [
            { status: { in: ['FINISHED', 'PAID', 'PARTIAL'] } },
            { status: 'PENDING', job: { status: { in: ['FINISHED', 'RELEASED'] } } },
        ],
    };
}
router.get('/', async (req, res) => {
    const period = (0, payroll_1.payrollPeriod)(req.query.month);
    if (!period)
        return res.status(400).json({ error: 'Choose a valid payroll month.' });
    const { month, previous, next } = period;
    const [employees, sales, records, advances] = await db_1.prisma.$transaction([
        db_1.prisma.employee.findMany({ where: { deletedAt: null }, select: { empId: true, empName: true }, orderBy: [{ empName: 'asc' }, { empId: 'asc' }] }),
        db_1.prisma.sales.findMany({
            where: eligibleSales(month, next),
            select: { invoiceId: true, empId: true, salesDate: true, description: true, serviceType: true, job: { select: { ...payroll_1.commissionJobFields, jobCostId: true, empId: true, laborCost: true, itemName: true, deletedAt: true } } },
            orderBy: [{ salesDate: 'asc' }, { invoiceId: 'asc' }],
        }),
        db_1.prisma.payrollMonth.findMany({ where: { month } }),
        db_1.prisma.payrollAdvance.findMany({ where: { date: { gte: previous, lt: next } }, orderBy: [{ date: 'asc' }, { id: 'asc' }] }),
    ], { isolationLevel: client_1.Prisma.TransactionIsolationLevel.RepeatableRead });
    res.json(employees.map(employee => {
        const jobs = sales.filter(sale => !sale.job?.deletedAt && ((sale.empId ?? sale.job?.empId) === employee.empId || sale.job?.empId === employee.empId)).map(sale => ({
            invoiceId: sale.invoiceId, jobCostId: sale.job?.jobCostId, date: (0, payroll_1.manilaSalesDate)(sale.salesDate),
            itemName: sale.job?.itemName || sale.description || sale.serviceType,
            laborCost: (sale.empId ?? sale.job?.empId) === employee.empId ? sale.job?.laborCost ?? new client_1.Prisma.Decimal(0) : new client_1.Prisma.Decimal(0),
            commission: sale.job?.empId === employee.empId ? (0, payroll_1.customGoldCommission)(sale.job, employee.empName) : undefined,
        }));
        const employeeAdvances = advances.filter(advance => advance.empId === employee.empId);
        // Each advance belongs to exactly one deduction period, even when that period is reopened.
        const deductions = employeeAdvances.filter(advance => advance.date < month);
        const record = records.find(item => item.empId === employee.empId);
        return {
            ...employee, jobs, deductions, advances: employeeAdvances.filter(advance => advance.date >= month),
            status: record?.status ?? 'Unpaid',
            dailyRate: record?.dailyRate ?? null,
            daysWorked: record?.daysWorked ?? null,
            ...(0, payroll_1.payrollTotals)(jobs, deductions, record),
        };
    }));
});
router.put('/:empId/:period', async (req, res) => {
    const { empId } = req.params;
    const period = (0, payroll_1.payrollPeriod)(req.params.period);
    const { status, advance } = req.body ?? {};
    if (!period || !statuses.includes(status) || (status === 'Cash Advance') !== (advance !== undefined)) {
        return res.status(400).json({ error: 'Choose a valid payroll status and enter an amount for a cash advance.' });
    }
    const { month, previous, next } = period;
    let entry;
    if (advance !== undefined) {
        const { id, date, amount } = advance ?? {};
        const day = typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) ? new Date(date + 'T00:00:00Z') : null;
        if (typeof id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)
            || !day || !(day >= month && day < next) || !(0, validation_1.isValidNonFutureDate)(date)
            || typeof amount !== 'string' || !/^\d{1,10}(\.\d{1,2})?$/.test(amount) || Number(amount) <= 0) {
            return res.status(400).json({ error: 'Enter a positive amount with up to two decimal places and a date in the selected month no later than today.' });
        }
        entry = { id, date: day, amount };
    }
    const result = await db_1.prisma.$transaction(async (tx) => {
        // Serialize payroll writes for an employee so an advance cannot race a payment for the next month.
        await tx.$executeRaw `SELECT pg_advisory_xact_lock(hashtextextended(${'payroll:' + empId}, 0))`;
        const employee = await tx.employee.findFirst({ where: { empId, deletedAt: null }, select: { empName: true } });
        if (!employee)
            return { outcome: 'missing' };
        const where = { empId_month: { empId, month } };
        const expenseId = `payroll-payment-${empId}-${req.params.period}`;
        const record = await tx.payrollMonth.findUnique({ where });
        let expense;
        if (entry) {
            const existing = await tx.payrollAdvance.findUnique({ where: { id: entry.id } });
            if (existing) {
                if (existing.empId !== empId || existing.date.getTime() !== entry.date.getTime() || !existing.amount.equals(entry.amount)) {
                    return { outcome: 'duplicate' };
                }
                return { outcome: 'saved', expense: (0, payroll_1.payrollAdvanceExpense)(existing, employee.empName) };
            }
            const paid = await tx.payrollMonth.findMany({ where: { empId, month: { in: [month, next] }, status: 'Paid' }, select: { month: true } });
            if (paid.length)
                return { outcome: 'paid' };
            const advance = await tx.payrollAdvance.create({ data: { ...entry, empId } });
            expense = (0, payroll_1.payrollAdvanceExpense)(advance, employee.empName);
        }
        else if (status === 'Paid') {
            if (record?.status === 'Paid') {
                return { outcome: 'saved', expense: await tx.expenses.findFirst({ where: { expenseId, deletedAt: null } }) };
            }
            const sales = await tx.sales.findMany({
                where: {
                    ...eligibleSales(month, next),
                    AND: [
                        { OR: [{ empId }, { job: { empId } }] },
                        { job: { deletedAt: null } },
                    ],
                },
                select: { empId: true, job: { select: { ...payroll_1.commissionJobFields, empId: true, laborCost: true } } },
            });
            const deductions = await tx.payrollAdvance.findMany({ where: { empId, date: { gte: previous, lt: month } } });
            const jobs = sales.map(sale => ({
                laborCost: (sale.empId ?? sale.job?.empId) === empId ? sale.job?.laborCost ?? new client_1.Prisma.Decimal(0) : new client_1.Prisma.Decimal(0),
                commission: sale.job?.empId === empId ? (0, payroll_1.customGoldCommission)(sale.job, employee.empName) : undefined,
            }));
            const { net } = (0, payroll_1.payrollTotals)(jobs, deductions, record ?? undefined);
            if (net.gt(0)) {
                const expDate = new Date((0, payroll_1.manilaSalesDate)(new Date()));
                const description = `Payroll payment for ${employee.empName} (${req.params.period})`;
                expense = await tx.expenses.upsert({
                    where: { expenseId },
                    create: { expenseId, category: 'Payroll', amount: net, description, expDate },
                    update: { amount: net, description, expDate, deletedAt: null },
                });
            }
        }
        else {
            await tx.expenses.updateMany({ where: { expenseId, deletedAt: null }, data: { deletedAt: new Date() } });
        }
        await tx.payrollMonth.upsert({ where, create: { empId, month, status }, update: { status } });
        return { outcome: 'saved', expense, removedExpenseId: status === 'Unpaid' ? expenseId : undefined };
    });
    if (result.outcome === 'missing')
        return res.status(404).json({ error: 'Active employee not found.' });
    if (result.outcome === 'paid')
        return res.status(409).json({ error: 'Reopen the paid payroll for this month or the next month before recording this advance.' });
    if (result.outcome === 'duplicate')
        return res.status(409).json({ error: 'This advance reference is already in use.' });
    res.json({ saved: true, expense: result.expense, removedExpenseId: result.removedExpenseId });
});
router.patch('/:empId/:period', async (req, res) => {
    const { empId } = req.params;
    const period = (0, payroll_1.payrollPeriod)(req.params.period);
    const pay = period && (0, payroll_1.parseDailyPay)(req.body?.dailyPay, period.next);
    if (!period || !pay)
        return res.status(400).json({ error: 'Enter a positive daily rate and valid days worked for this month.' });
    const { month } = period;
    const result = await db_1.prisma.$transaction(async (tx) => {
        await tx.$executeRaw `SELECT pg_advisory_xact_lock(hashtextextended(${'payroll:' + empId}, 0))`;
        const employee = await tx.employee.findFirst({ where: { empId, deletedAt: null }, select: { empId: true } });
        if (!employee)
            return 'missing';
        const where = { empId_month: { empId, month } };
        const record = await tx.payrollMonth.findUnique({ where, select: { status: true } });
        if (record?.status === 'Paid')
            return 'paid';
        await tx.payrollMonth.upsert({ where, create: { empId, month, status: 'Unpaid', ...pay }, update: pay });
        return 'saved';
    });
    if (result === 'missing')
        return res.status(404).json({ error: 'Active employee not found.' });
    if (result === 'paid')
        return res.status(409).json({ error: 'Mark this payroll Unpaid before changing its pay basis.' });
    res.json({ saved: true });
});
exports.default = router;
