"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = require("express");
const db_1 = require("../db");
const validation_1 = require("../validation");
const friendlyId_1 = require("../friendlyId");
const payroll_1 = require("../payroll");
const auth_1 = require("../auth");
const router = (0, express_1.Router)();
//create operation for expenses
router.post('/', async (req, res) => {
    try {
        const date = req.body.expDate;
        if (date !== undefined && !(0, validation_1.isValidNonFutureDate)(date))
            return res.status(400).json({ error: 'Expense date must be a valid date no later than today.' });
        if (typeof req.body.category !== 'string' || !req.body.category.trim() || typeof req.body.description !== 'string' || !req.body.description.trim() || !(0, validation_1.isPositiveNumber)(req.body.amount))
            return res.status(400).json({ error: 'Enter a category, description, and an amount greater than zero.' });
        const newExpense = await db_1.prisma.expenses.create({
            data: {
                expenseId: (0, friendlyId_1.friendlyId)(),
                category: req.body.category.trim(),
                amount: Number(req.body.amount),
                description: req.body.description.trim(),
                ...(date ? { expDate: new Date(date) } : {})
            }
        });
        res.locals.auditRecordId = newExpense.expenseId;
        res.json(newExpense);
    }
    catch (error) {
        console.error('Error creating expense:', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});
//read operation for expenses
router.get('/', async (req, res) => {
    try {
        const canViewPayroll = (0, auth_1.isAdminRole)(req.user?.empRole);
        const [allExpenses, purchases, archivedPurchases, advances] = await Promise.all([
            db_1.prisma.expenses.findMany({ where: { deletedAt: null, ...(canViewPayroll ? {} : { NOT: { expenseId: { startsWith: 'payroll-' } } }) }, orderBy: { expDate: 'desc' } }),
            db_1.prisma.inventory.findMany({ where: { deletedAt: null, quantityIn: { gt: 0 }, unitPrice: { not: null } }, orderBy: { updatedAt: 'desc' } }),
            db_1.prisma.expenses.findMany({ where: { expenseId: { startsWith: 'inventory-' }, deletedAt: { not: null } }, select: { expenseId: true } }),
            canViewPayroll ? db_1.prisma.payrollAdvance.findMany({ include: { employee: { select: { empName: true } } } }) : [],
        ]);
        const archivedIds = new Set(archivedPurchases.map(row => row.expenseId));
        const inventoryExpenses = purchases.filter(row => !archivedIds.has(`inventory-${row.referenceId}`)).map(row => ({
            expenseId: `inventory-${row.referenceId}`, category: `Inventory · ${row.category}`,
            amount: Number(row.quantityIn) * Number(row.unitPrice),
            description: `Purchase: ${row.itemName} (${row.quantityIn} ${row.unit}) at ${Number(row.unitPrice).toFixed(2)} per ${row.unit}`,
            expDate: row.updatedAt, source: 'inventory',
        }));
        const advanceExpenses = advances.map(advance => (0, payroll_1.payrollAdvanceExpense)(advance, advance.employee.empName));
        res.json([...allExpenses, ...inventoryExpenses, ...advanceExpenses].sort((a, b) => b.expDate.getTime() - a.expDate.getTime()));
    }
    catch (error) {
        console.error('Error fetching expenses:', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});
//update operation for expenses
router.put('/:expenseId', async (req, res) => {
    try {
        const targetId = Array.isArray(req.params.expenseId)
            ? req.params.expenseId[0]
            : req.params.expenseId;
        if (targetId.startsWith('payroll-'))
            return res.status(409).json({ error: 'Manage this payment from the Payroll page.' });
        if (targetId.startsWith('inventory-'))
            return res.status(409).json({ error: 'Update inventory purchases from the Inventory page.' });
        const date = req.body.expDate;
        if (date !== undefined && !(0, validation_1.isValidNonFutureDate)(date))
            return res.status(400).json({ error: 'Expense date must be a valid date no later than today.' });
        if (typeof req.body.category !== 'string' || !req.body.category.trim() || typeof req.body.description !== 'string' || !req.body.description.trim() || !(0, validation_1.isPositiveNumber)(req.body.amount))
            return res.status(400).json({ error: 'Enter a category, description, and an amount greater than zero.' });
        const existing = await db_1.prisma.expenses.findFirst({ where: { expenseId: targetId, deletedAt: null } });
        if (!existing)
            return res.status(404).json({ error: 'Expense not found or already archived.' });
        const updatedExpense = await db_1.prisma.expenses.update({
            where: { expenseId: targetId },
            data: {
                category: req.body.category.trim(),
                amount: Number(req.body.amount),
                description: req.body.description.trim(),
                ...(date ? { expDate: new Date(date) } : {})
            }
        });
        res.json(updatedExpense);
    }
    catch (error) {
        console.error('Error updating expense:', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});
// DELETE http://localhost:3000/expenses/:expenseId
router.delete('/:expenseId', async (req, res) => {
    try {
        const targetId = Array.isArray(req.params.expenseId)
            ? req.params.expenseId[0]
            : req.params.expenseId;
        if (targetId.startsWith('payroll-'))
            return res.status(409).json({ error: 'Manage this payment from the Payroll page.' });
        if (targetId.startsWith('inventory-')) {
            const referenceId = targetId.slice('inventory-'.length);
            const deleted = await db_1.prisma.$transaction(async (tx) => {
                const row = await tx.inventory.findFirst({ where: { referenceId, deletedAt: null, quantityIn: { gt: 0 }, unitPrice: { not: null } } });
                if (!row)
                    return false;
                // Retain an archived expense snapshot without changing the stock ledger.
                await tx.expenses.upsert({
                    where: { expenseId: targetId },
                    create: { expenseId: targetId, category: `Inventory · ${row.category}`,
                        amount: row.quantityIn.mul(row.unitPrice),
                        description: `Purchase: ${row.itemName} (${row.quantityIn} ${row.unit}) at ${Number(row.unitPrice).toFixed(2)} per ${row.unit}`,
                        expDate: row.updatedAt, deletedAt: new Date() },
                    update: { deletedAt: new Date() },
                });
                return true;
            });
            if (!deleted)
                return res.status(404).json({ error: 'Inventory purchase not found or already archived.' });
            return res.json({ message: 'Inventory purchase archived.' });
        }
        const deleted = await db_1.prisma.$transaction(async (tx) => {
            const expense = await tx.expenses.findFirst({ where: { expenseId: targetId, deletedAt: null } });
            if (!expense)
                return false;
            const deletedAt = new Date();
            await tx.expenses.update({ where: { expenseId: targetId }, data: { deletedAt } });
            return true;
        });
        if (!deleted)
            return res.status(404).json({ error: 'Expense not found or already archived.' });
        res.json({ message: 'Expense record successfully deleted' });
    }
    catch (error) {
        console.error('Error deleting expense:', error);
        res.status(500).json({ error: 'Failed to delete expense' });
    }
});
exports.default = router;
