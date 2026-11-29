"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const jobCostingSchema_1 = require("../lib/jobCostingSchema");
const serviceCost_1 = require("../serviceCost");
const express_1 = require("express");
const db_1 = require("../db");
const router = (0, express_1.Router)();
router.get('/', async (req, res) => {
    const startValue = String(req.query.start ?? '');
    const endValue = String(req.query.end ?? '');
    const start = startValue ? new Date(`${startValue}T00:00:00`) : new Date(new Date().getFullYear(), 0, 1);
    const end = endValue ? new Date(`${endValue}T23:59:59.999`) : new Date();
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || start > end || end > new Date()) {
        res.status(400).json({ error: 'Choose a valid date range that does not include future dates.' });
        return;
    }
    try {
        const [sales, expenses, advances, inquiries] = await Promise.all([
            db_1.prisma.sales.findMany({ where: { deletedAt: null, salesDate: { gte: start, lte: end }, status: { in: ['FINISHED', 'PAID', 'PARTIAL'] } }, include: { job: { include: { inquiry: { select: { quotedPrice: true } } } } } }),
            db_1.prisma.expenses.aggregate({ where: { deletedAt: null, expDate: { gte: start, lte: end } }, _sum: { amount: true } }),
            db_1.prisma.payrollAdvance.aggregate({ where: { date: { gte: start, lte: end } }, _sum: { amount: true } }),
            db_1.prisma.inquiries.count({ where: { deletedAt: null, inqDate: { gte: start, lte: end } } }),
        ]);
        const revenue = sales.reduce((sum, sale) => sum + Number(sale.price), 0);
        const jobCost = sales.reduce((sum, sale) => {
            if (!sale.job || sale.job.deletedAt)
                return sum;
            const quote = sale.job.inquiry?.quotedPrice ?? sale.price;
            const laborCost = quote == null ? sale.job.laborCost : (0, jobCostingSchema_1.calculateLaborCost)(quote);
            return sum + (0, serviceCost_1.serviceCost)(sale.job.serviceType, { ...sale.job, laborCost }).toNumber();
        }, 0);
        const operatingExpenses = Number(expenses._sum.amount ?? 0) + Number(advances._sum.amount ?? 0);
        res.json({ start: start.toISOString(), end: end.toISOString(), revenue, jobCost, grossProfit: revenue - jobCost, expenses: operatingExpenses, netProfit: revenue - jobCost - operatingExpenses, netMargin: revenue ? ((revenue - jobCost - operatingExpenses) / revenue) * 100 : 0, inquiries, salesCount: sales.length });
    }
    catch (error) {
        console.error('Profit analysis could not be loaded:', error);
        res.status(500).json({ error: 'Profit analysis could not be loaded.' });
    }
});
exports.default = router;
