"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.queueStaffChanges = queueStaffChanges;
const payroll_1 = require("./payroll");
const jobStaff_1 = require("./lib/jobStaff");
const readableError_1 = require("./lib/readableError");
const jobCostingSchema_1 = require("./lib/jobCostingSchema");
const serviceRules_1 = require("./lib/serviceRules");
const rounding_1 = require("./rounding");
const express_1 = require("express");
const client_1 = require("@prisma/client");
const db_1 = require("./db");
const auth_1 = require("./auth");
const audit_1 = require("./audit");
const inventoryLedger_1 = require("./inventoryLedger");
const validation_1 = require("./validation");
const accounting_1 = require("./accounting");
const saleJobStatus_1 = require("./saleJobStatus");
const goldAllocation_1 = require("./goldAllocation");
const contextFields = new Set(['invoiceId', 'jobCostId', 'referenceId', 'inquiryId', 'expenseId', 'clientId', 'clientName']);
function requestSpec(req) {
    const segments = req.path.split('/').filter(Boolean).map(decodeURIComponent);
    if (segments.length !== 2 || !segments[1])
        return null;
    const [resource, id] = segments;
    const resourceSpecs = {
        sales: { entity: 'SALE', allowed: ['serviceType', 'price', 'payment', 'salesDate', 'date', 'clientName', 'contactNum', 'email', 'jobStatus', 'empId'] },
        'job-cost': { entity: 'JOB_COST', allowed: ['goldSourceId', 'goldUsed', 'goldScrap', 'goldCostPerG', 'commissionGoldRate', 'stoneCost', 'laborCost', 'laborCharge', 'otherCost', 'empId', 'sellingPrice', 'itemName', 'deadline', 'deliveryDate'] },
        job_costing: { entity: 'JOB_COST', allowed: ['goldSourceId', 'goldUsed', 'goldScrap', 'goldCostPerG', 'commissionGoldRate', 'stoneCost', 'laborCost', 'laborCharge', 'otherCost', 'empId', 'sellingPrice', 'itemName', 'deadline', 'deliveryDate'] },
        inquiries: { entity: 'INQUIRY', allowed: ['customerName', 'contactInfo', 'email', 'details', 'category', 'quotedPrice', 'isFullyPaid', 'date', 'inqDate'] },
        expenses: { entity: 'EXPENSE', allowed: ['category', 'amount', 'description', 'expDate', 'date'] },
        inventory: { entity: 'INVENTORY', allowed: ['itemName', 'category', 'quantityIn', 'quantityOut', 'quantityLoss', 'goldIn', 'goldOut', 'scraps', 'scrap', 'unit', 'unitPrice', 'date', 'updatedAt'] },
        // Client balance is derived from invoices and must never be manually edited.
        client: { entity: 'CLIENT', allowed: ['clientName', 'contactNum', 'email'] },
    };
    const selected = resourceSpecs[resource];
    return selected ? { entity: selected.entity, id, allowed: new Set(selected.allowed), context: contextFields } : null;
}
function json(value) {
    return JSON.parse(JSON.stringify(value));
}
async function findCurrent(entity, id) {
    switch (entity) {
        case 'SALE': {
            const sale = await db_1.prisma.sales.findFirst({ where: { invoiceId: id, deletedAt: null }, include: { client: true, payments: true, job: { include: { inventoryMovement: true } } } });
            return sale ? { ...sale, jobStatus: sale.job?.status } : null;
        }
        case 'JOB_COST': {
            const job = await db_1.prisma.job_Cost.findFirst({ where: { jobCostId: id, deletedAt: null }, include: { inquiry: true, sales: { include: { client: true } }, inventoryMovement: true } });
            if (!job)
                return null;
            const source = await (0, goldAllocation_1.findJobMaterialSource)(db_1.prisma, job);
            return { ...job, goldSourceId: job.customerGold ? 'CUSTOMER_GOLD' : source?.referenceId ?? null };
        }
        case 'INQUIRY': return db_1.prisma.inquiries.findFirst({ where: { inquiryId: id, deletedAt: null }, include: { jobCost: true } });
        case 'EXPENSE': return db_1.prisma.expenses.findFirst({ where: { expenseId: id, deletedAt: null } });
        case 'INVENTORY': return db_1.prisma.inventory.findFirst({ where: { referenceId: id, deletedAt: null } });
        case 'CLIENT': return db_1.prisma.client.findFirst({ where: { clientId: id, deletedAt: null } });
    }
}
const numericFields = new Set(['price', 'payment', 'goldUsed', 'goldScrap', 'goldCostPerG', 'commissionGoldRate', 'stoneCost', 'laborCost', 'laborCharge', 'otherCost', 'sellingPrice', 'quotedPrice', 'amount', 'goldIn', 'goldOut', 'scraps', 'quantityIn', 'quantityOut', 'quantityLoss', 'unitPrice']);
const positiveFields = new Set(['price', 'sellingPrice', 'amount', 'unitPrice']);
const nullableStringFields = new Set(['contactInfo', 'email', 'details', 'description', 'contactNum', 'goldSourceId']);
function normalizedChanges(body, spec, serviceType) {
    const changes = {};
    const notApplicable = serviceType ? (0, serviceRules_1.stripDisallowedFields)(serviceType, {}) : {};
    for (const [key, raw] of Object.entries(body)) {
        if (!spec.allowed.has(key)) {
            if (spec.context.has(key))
                continue;
            continue;
        }
        if (raw === undefined)
            continue;
        if (spec.entity === 'INVENTORY' && key === 'unitPrice' && raw === null) {
            changes[key] = null;
            continue;
        }
        if (spec.entity === 'JOB_COST' && key === 'laborCost')
            continue;
        if (spec.entity === 'JOB_COST' && key === 'commissionGoldRate') {
            changes[key] = (0, payroll_1.parseCommissionGoldRate)(raw)?.toString() ?? null;
            continue;
        }
        if (spec.entity === 'JOB_COST' && key === 'stoneCost') {
            changes[key] = (0, jobCostingSchema_1.parseStoneCost)(raw);
            continue;
        }
        if (raw === null && Object.hasOwn(notApplicable, key)) {
            changes[key] = null;
            continue;
        }
        if (spec.entity === 'JOB_COST' && ['goldUsed', 'goldScrap'].includes(key)) {
            changes[key] = (0, goldAllocation_1.goldWeight)(raw).toString();
            continue;
        }
        if (key === 'jobStatus') {
            if (!(0, saleJobStatus_1.validSaleJobStatus)(raw))
                throw new Error('Choose a valid job status.');
            changes[key] = raw;
        }
        else if (numericFields.has(key)) {
            const value = spec.entity === 'JOB_COST' ? (0, rounding_1.roundTwo)(raw) : Number(raw);
            const requiresGoldPrice = key === 'goldCostPerG' && !!body.goldSourceId && body.goldSourceId !== 'CUSTOMER_GOLD';
            if (requiresGoldPrice && value <= 0)
                throw new Error('Enter a gold price per gram greater than zero for shop gold.');
            if (!Number.isFinite(value) || value < 0 || (positiveFields.has(key) && value <= 0))
                throw new Error(`Enter a valid ${(0, readableError_1.fieldLabel)(key)}.`);
            changes[key] = value;
        }
        else if (key === 'isFullyPaid' && typeof raw === 'boolean') {
            changes[key] = raw;
        }
        else if (['deadline', 'deliveryDate'].includes(key)) {
            if (!(0, validation_1.isTodayOrFutureDate)(raw))
                throw new Error('Delivery date must be today or later.');
            changes[key] = new Date(`${raw}T00:00:00.000Z`).toISOString();
        }
        else if (['date', 'salesDate', 'inqDate', 'expDate', 'updatedAt'].includes(key)) {
            if (typeof raw !== 'string' || !raw || Number.isNaN(Date.parse(raw)))
                throw new Error('Enter a valid date.');
            const date = new Date(raw.length === 10 ? `${raw}T00:00:00` : raw);
            if (date.getTime() > Date.now())
                throw new Error('Dates cannot be in the future.');
            changes[key] = date.toISOString();
        }
        else if (key === 'scrap') {
            const value = Number(raw);
            if (!Number.isFinite(value) || value < 0)
                throw new Error('Enter a valid scrap weight.');
            changes.quantityLoss = value;
        }
        else if (typeof raw === 'string') {
            const value = raw.trim();
            if (!value && !nullableStringFields.has(key))
                throw new Error(`${(0, readableError_1.fieldLabel)(key)} cannot be empty.`);
            if (value.length > 500)
                throw new Error(`${(0, readableError_1.fieldLabel)(key)} is too long.`);
            if (key === 'email' && value && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value))
                throw new Error('Enter a valid email address.');
            if (['contactNum', 'contactInfo'].includes(key) && value && !(0, validation_1.isValidPHContact)(raw))
                throw new Error('Enter an 11-digit Philippine mobile number starting with 09.');
            changes[key] = value || (nullableStringFields.has(key) ? null : value);
        }
        else {
            throw new Error(`Invalid value for ${(0, readableError_1.fieldLabel)(key)}.`);
        }
    }
    if (Object.keys(changes).length === 0)
        throw new Error('There are no editable fields in this change request.');
    return changes;
}
async function queueStaffChanges(req, res, next) {
    if (!req.user || (0, auth_1.isAdminRole)(req.user.empRole) || !['PUT', 'PATCH', 'DELETE'].includes(req.method)) {
        next();
        return;
    }
    let spec;
    try {
        spec = requestSpec(req);
    }
    catch {
        res.status(400).json({ error: 'Invalid record ID.' });
        return;
    }
    if (!spec) {
        next();
        return;
    }
    if (spec.entity === 'EXPENSE' && spec.id.startsWith('payroll-')) {
        res.status(409).json({ error: 'Manage this payment from the Payroll page.' });
        return;
    }
    const action = req.method === 'DELETE' ? 'DELETE' : 'UPDATE';
    try {
        const current = await findCurrent(spec.entity, spec.id);
        if (!current) {
            res.status(404).json({ error: 'Record was not found or is already archived.' });
            return;
        }
        if (spec.entity === 'INVENTORY' && current.jobCostId && ['GOLD', 'SCRAP'].includes(current.category)) {
            res.status(409).json({ error: 'Edit the linked job costing to adjust this automatic movement.' });
            return;
        }
        let proposedData = null;
        if (action === 'UPDATE') {
            try {
                const type = spec.entity === 'JOB_COST' ? current.serviceType : undefined;
                const payload = type ? (0, serviceRules_1.stripDisallowedFields)(type, req.body ?? {}) : req.body ?? {};
                if (spec.entity === 'JOB_COST') {
                    (0, serviceRules_1.validateServiceFields)(type, req.body ?? {});
                    await (0, jobStaff_1.validateJobStaff)(db_1.prisma, payload.empId, current.empId ?? null);
                }
                if (spec.entity === 'SALE' && payload.empId !== undefined)
                    await (0, jobStaff_1.validateJobStaff)(db_1.prisma, payload.empId, current.empId ?? current.job?.empId);
                proposedData = normalizedChanges(type ? { ...payload, goldSourceId: payload.goldSourceId === undefined ? current.goldSourceId : payload.goldSourceId } : payload, spec, type);
            }
            catch (error) {
                res.status(400).json({ error: error.message });
                return;
            }
            if (spec.entity === 'INVENTORY') {
                const category = String(proposedData.category ?? current.category).toUpperCase();
                const unit = String(proposedData.unit ?? current.unit);
                const units = { SCRAP: ['grams'], GOLD: ['grams', 'troy oz'], SILVER: ['grams'], GEMSTONES: ['carats', 'pieces'], BOXES: ['boxes', 'pieces'], PACKAGING: ['pieces', 'boxes'], FINDINGS: ['pieces', 'grams'], TOOLS: ['pieces'] };
                if (!units[category] || !units[category].includes(unit)) {
                    res.status(400).json({ error: 'Choose a supported category and unit combination.' });
                    return;
                }
            }
            if (spec.entity === 'SALE' && ('price' in proposedData || 'payment' in proposedData)) {
                const nextPrice = Number(proposedData.price ?? current.price);
                const nextPayment = Number(proposedData.payment ?? (0, accounting_1.paidTotal)(current.payments));
                if (nextPayment > nextPrice) {
                    res.status(400).json({ error: 'Payment cannot exceed the sale price.' });
                    return;
                }
            }
            if (spec.entity === 'SALE' && current.status === 'PENDING' && !('jobStatus' in proposedData)) {
                res.status(409).json({ error: 'Update this invoice from its pending job costing.' });
                return;
            }
            if (spec.entity === 'INQUIRY' && (current.status !== 'PENDING' || current.jobCost)) {
                res.status(409).json({ error: 'Only pending inquiries without a job costing can be edited.' });
                return;
            }
        }
        const existingRequest = await db_1.prisma.approvalRequest.findFirst({ where: { entityType: spec.entity, entityId: spec.id, status: 'PENDING' }, select: { requestId: true } });
        if (existingRequest) {
            res.status(409).json({ error: 'An Admin review is already pending for this record.', approvalId: existingRequest.requestId });
            return;
        }
        const request = await db_1.prisma.approvalRequest.create({
            data: {
                entityType: spec.entity,
                entityId: spec.id,
                action,
                beforeData: json(current),
                proposedData: proposedData ? json(proposedData) : undefined,
                requesterEmpId: req.user.empId,
            },
        });
        res.status(202).json({ approvalRequired: true, approvalId: request.requestId, message: 'Sent to an Administrator for approval. The record stays unchanged until it is approved.' });
    }
    catch (error) {
        console.error('Could not create approval request:', error);
        res.status(500).json({ error: 'This change could not be sent for approval.' });
    }
}
async function applyUpdate(tx, request, changes, goldRestoreSnapshot) {
    const id = request.entityId;
    const date = (key) => changes[key] ? new Date(String(changes[key])) : undefined;
    switch (request.entityType) {
        case 'SALE': {
            if (changes.jobStatus !== undefined)
                await (0, saleJobStatus_1.updateSaleJobStatus)(tx, id, changes.jobStatus);
            const sale = await tx.sales.findFirst({ where: { invoiceId: id, deletedAt: null }, include: { job: { select: { empId: true } } } });
            if (!sale)
                throw new Error('Sale is no longer active.');
            if (changes.empId !== undefined && changes.empId !== null && !goldRestoreSnapshot)
                await (0, jobStaff_1.validateJobStaff)(tx, changes.empId, sale.empId ?? sale.job?.empId);
            await tx.sales.update({ where: { invoiceId: id }, data: {
                    ...(changes.empId !== undefined ? { empId: changes.empId } : {}),
                    ...(changes.serviceType !== undefined ? { serviceType: changes.serviceType } : {}),
                    ...(changes.price !== undefined ? { price: changes.price } : {}),
                    ...(changes.salesDate || changes.date ? { salesDate: date('salesDate') ?? date('date') } : {}),
                } });
            if (changes.payment !== undefined)
                await (0, accounting_1.setSalePaidTotal)(tx, id, changes.payment);
            const clientData = request.proposedData;
            const clientChanges = clientData && ('clientName' in clientData || 'contactNum' in clientData || 'email' in clientData)
                ? { ...(typeof clientData.clientName === 'string' ? { clientName: clientData.clientName } : {}), ...(clientData.contactNum !== undefined ? { contactNum: clientData.contactNum } : {}), ...(clientData.email !== undefined ? { email: clientData.email } : {}) }
                : null;
            if (clientChanges)
                await tx.client.update({ where: { clientId: sale.clientId }, data: clientChanges });
            return;
        }
        case 'JOB_COST': {
            const job = await tx.job_Cost.findFirst({ where: { jobCostId: id, deletedAt: null }, include: { sales: true, inquiry: true } });
            if (!job)
                throw new Error('Job costing is no longer active.');
            const payload = goldRestoreSnapshot ? changes : (0, serviceRules_1.stripDisallowedFields)(job.serviceType, changes);
            const rules = goldRestoreSnapshot ? (0, serviceRules_1.serviceRules)(job.serviceType) : (0, serviceRules_1.validateServiceFields)(job.serviceType, changes);
            const { sellingPrice, ...jobFields } = payload;
            if (!goldRestoreSnapshot)
                await (0, jobStaff_1.validateJobStaff)(tx, jobFields.empId, job.empId ?? null);
            const laborCost = goldRestoreSnapshot
                ? goldRestoreSnapshot.laborCost
                : (0, jobCostingSchema_1.calculateLaborCost)(job.inquiry?.quotedPrice ?? sellingPrice ?? job.sales?.price);
            await tx.job_Cost.update({ where: { jobCostId: id }, data: {
                    ...(jobFields.goldUsed !== undefined ? { goldUsed: jobFields.goldUsed === null ? null : (0, goldAllocation_1.goldWeight)(jobFields.goldUsed) } : {}),
                    ...(jobFields.goldScrap !== undefined ? { goldScrap: jobFields.goldScrap === null ? null : (0, goldAllocation_1.goldWeight)(jobFields.goldScrap) } : {}),
                    ...(jobFields.commissionGoldRate !== undefined ? { commissionGoldRate: (0, payroll_1.parseCommissionGoldRate)(jobFields.commissionGoldRate) } : {}),
                    ...(jobFields.goldCostPerG !== undefined ? { goldCostPerG: jobFields.goldCostPerG === null ? null : Number(Number(jobFields.goldCostPerG).toFixed(2)) } : {}),
                    ...(jobFields.stoneCost !== undefined ? { stoneCost: (0, jobCostingSchema_1.parseStoneCost)(jobFields.stoneCost) } : {}),
                    ...(laborCost !== undefined ? { laborCost } : {}),
                    ...(jobFields.laborCharge !== undefined ? { laborCharge: jobFields.laborCharge } : {}),
                    ...(jobFields.otherCost !== undefined ? { otherCost: jobFields.otherCost } : {}),
                    ...(jobFields.itemName !== undefined ? { itemName: jobFields.itemName } : {}),
                    ...(jobFields.deadline !== undefined || jobFields.deliveryDate !== undefined ? { deadline: date('deadline') ?? date('deliveryDate') } : {}),
                    ...(typeof jobFields.empId === 'string' || (goldRestoreSnapshot && jobFields.empId === null) ? { empId: jobFields.empId } : {}),
                } });
            if (goldRestoreSnapshot && Array.isArray(goldRestoreSnapshot.inventoryMovement)) {
                await tx.inventory.updateMany({ where: { jobCostId: id, category: { not: 'SCRAP' } }, data: { deletedAt: new Date() } });
                for (const row of goldRestoreSnapshot.inventoryMovement) {
                    if (row.category === 'SCRAP')
                        continue;
                    await tx.inventory.update({ where: { referenceId: row.referenceId }, data: {
                            itemName: row.itemName, goldKarat: row.goldKarat ?? null, unit: row.unit,
                            quantityIn: row.quantityIn, quantityOut: row.quantityOut, quantityLoss: ['GOLD', 'SILVER'].includes(row.category) ? 0 : row.quantityLoss, unitPrice: row.unitPrice,
                            deletedAt: row.deletedAt ? new Date(row.deletedAt) : null,
                        } });
                }
                await (0, goldAllocation_1.restoreScrapRecovery)(tx, id, goldRestoreSnapshot.inventoryMovement);
                await tx.job_Cost.update({ where: { jobCostId: id }, data: { goldKarat: goldRestoreSnapshot.goldKarat ?? null, customerGold: goldRestoreSnapshot.customerGold ?? false } });
            }
            else if (!rules.gold) {
                await (0, goldAllocation_1.releaseGoldAllocation)(tx, id);
            }
            else {
                const source = jobFields.goldSourceId ? null : await (0, goldAllocation_1.findJobMaterialSource)(tx, job);
                await (0, goldAllocation_1.syncGoldAllocation)(tx, {
                    serviceType: job.serviceType,
                    goldSourceId: jobFields.goldSourceId === undefined ? (job.customerGold ? 'CUSTOMER_GOLD' : source?.referenceId) : jobFields.goldSourceId,
                    goldUsed: (0, goldAllocation_1.goldWeight)(jobFields.goldUsed ?? job.goldUsed), goldScrap: (0, goldAllocation_1.goldWeight)(jobFields.goldScrap ?? job.goldScrap),
                    goldCostPerG: Number(jobFields.goldCostPerG ?? job.goldCostPerG), jobCostId: id, universalReferenceId: job.universalReferenceId,
                });
            }
            await (0, inventoryLedger_1.validateInventoryLedger)(tx);
            if (sellingPrice !== undefined && job.sales)
                await tx.sales.update({ where: { invoiceId: job.sales.invoiceId }, data: { price: sellingPrice } });
            return;
        }
        case 'INQUIRY':
            await tx.inquiries.update({ where: { inquiryId: id }, data: {
                    ...(changes.customerName !== undefined ? { customerName: changes.customerName } : {}),
                    ...(changes.contactInfo !== undefined ? { contactInfo: changes.contactInfo } : {}),
                    ...(changes.email !== undefined ? { email: changes.email } : {}),
                    ...(changes.details !== undefined ? { details: changes.details } : {}),
                    ...(changes.category !== undefined ? { category: changes.category } : {}),
                    ...(changes.quotedPrice !== undefined ? { quotedPrice: changes.quotedPrice } : {}),
                    ...(changes.isFullyPaid !== undefined ? { isFullyPaid: changes.isFullyPaid } : {}),
                    ...(changes.date || changes.inqDate ? { inqDate: date('inqDate') ?? date('date') } : {}),
                } });
            return;
        case 'EXPENSE':
            await tx.expenses.update({ where: { expenseId: id }, data: {
                    ...(changes.category !== undefined ? { category: changes.category } : {}),
                    ...(changes.amount !== undefined ? { amount: changes.amount } : {}),
                    ...(changes.description !== undefined ? { description: changes.description } : {}),
                    ...(changes.expDate || changes.date ? { expDate: date('expDate') ?? date('date') } : {}),
                } });
            return;
        case 'INVENTORY': {
            const current = await tx.inventory.findUnique({ where: { referenceId: id } });
            if (!current)
                throw new Error('Inventory entry is no longer active.');
            const rawPrice = changes.unitPrice === undefined ? current.unitPrice : changes.unitPrice;
            const unitPrice = rawPrice === null ? null : Number(rawPrice);
            if (unitPrice !== null && (!Number.isFinite(unitPrice) || unitPrice <= 0))
                throw new Error('Unit price must be greater than zero, or leave it blank if unknown.');
            const category = String(changes.category ?? current.category);
            const quantityIn = category === 'SCRAP' ? (0, goldAllocation_1.goldWeight)(changes.quantityIn ?? changes.goldIn ?? current.quantityIn) : Number(changes.quantityIn ?? changes.goldIn ?? current.quantityIn);
            const quantityOut = category === 'SCRAP' ? (0, goldAllocation_1.goldWeight)(changes.quantityOut ?? changes.goldOut ?? current.quantityOut) : Number(changes.quantityOut ?? changes.goldOut ?? current.quantityOut);
            const quantityLoss = category === 'SCRAP' ? (0, goldAllocation_1.goldWeight)(changes.quantityLoss ?? changes.scraps ?? current.quantityLoss) : Number(changes.quantityLoss ?? changes.scraps ?? current.quantityLoss);
            await tx.inventory.update({ where: { referenceId: id }, data: {
                    ...(changes.itemName !== undefined ? { itemName: changes.itemName } : {}),
                    category,
                    quantityIn, quantityOut, quantityLoss,
                    ...(changes.unitPrice !== undefined ? { unitPrice } : {}),
                    ...(changes.unit !== undefined ? { unit: changes.unit } : {}),
                    updatedAt: date('updatedAt') ?? date('date') ?? new Date(),
                } });
            await (0, inventoryLedger_1.validateInventoryLedger)(tx);
            return;
        }
        case 'CLIENT':
            await tx.client.update({ where: { clientId: id }, data: {
                    ...(changes.clientName !== undefined ? { clientName: changes.clientName } : {}),
                    ...(changes.contactNum !== undefined ? { contactNum: changes.contactNum } : {}),
                    ...(changes.email !== undefined ? { email: changes.email } : {}),
                } });
            return;
    }
}
async function applyDelete(tx, request) {
    const now = new Date();
    const id = request.entityId;
    switch (request.entityType) {
        case 'SALE': {
            const sale = await tx.sales.findFirst({ where: { invoiceId: id, deletedAt: null }, include: { job: true } });
            if (!sale)
                throw new Error('Sale is no longer active.');
            await tx.sales.update({ where: { invoiceId: id }, data: { deletedAt: now } });
            if (sale.job) {
                await tx.job_Cost.update({ where: { jobCostId: sale.job.jobCostId }, data: { deletedAt: now, inquiryId: null } });
                await (0, goldAllocation_1.reverseJobInventory)(tx, sale.job.jobCostId);
                await (0, inventoryLedger_1.validateInventoryLedger)(tx);
                if (sale.job.inquiryId)
                    await tx.inquiries.update({ where: { inquiryId: sale.job.inquiryId }, data: { status: 'PENDING' } });
            }
            return;
        }
        case 'JOB_COST': {
            const job = await tx.job_Cost.findFirst({ where: { jobCostId: id, deletedAt: null }, include: { inquiry: true, sales: true } });
            if (!job)
                throw new Error('Job costing is no longer active.');
            await tx.job_Cost.update({ where: { jobCostId: id }, data: { deletedAt: now, inquiryId: null } });
            await (0, goldAllocation_1.reverseJobInventory)(tx, id);
            await (0, inventoryLedger_1.validateInventoryLedger)(tx);
            if (job.sales)
                await tx.sales.update({ where: { invoiceId: job.sales.invoiceId }, data: { deletedAt: now } });
            if (job.inquiryId)
                await tx.inquiries.update({ where: { inquiryId: job.inquiryId }, data: { status: 'PENDING' } });
            return;
        }
        case 'INQUIRY': {
            const row = await tx.inquiries.findFirst({ where: { inquiryId: id, deletedAt: null }, include: { jobCost: true } });
            if (!row)
                throw new Error('Inquiry is no longer active.');
            if (row.jobCost && !row.jobCost.deletedAt)
                throw new Error('Delete the linked job costing before archiving this inquiry.');
            await tx.inquiries.update({ where: { inquiryId: id }, data: { deletedAt: now } });
            return;
        }
        case 'EXPENSE': {
            const expense = await tx.expenses.findFirst({ where: { expenseId: id, deletedAt: null } });
            if (!expense)
                throw new Error('Expense is no longer active.');
            await tx.expenses.update({ where: { expenseId: id }, data: { deletedAt: now } });
            return;
        }
        case 'INVENTORY': {
            const current = await tx.inventory.findFirst({ where: { referenceId: id, deletedAt: null } });
            if (current?.jobCostId && ['GOLD', 'SCRAP'].includes(current.category))
                throw new Error('Edit the linked job costing to adjust this automatic movement.');
            await tx.inventory.update({ where: { referenceId: id }, data: { deletedAt: now } });
            await (0, inventoryLedger_1.validateInventoryLedger)(tx);
            return;
        }
        case 'CLIENT':
            await tx.client.update({ where: { clientId: id }, data: { deletedAt: now } });
            return;
    }
}
async function undoApprovedRequest(tx, request) {
    const before = (request.beforeData ?? {});
    if (request.action === 'UPDATE') {
        const proposed = (request.proposedData ?? {});
        const restore = Object.fromEntries(Object.keys(proposed).map(key => [key, Object.hasOwn(before, key) ? before[key] : before.client?.[key]]));
        if (request.entityType === 'JOB_COST' && Object.hasOwn(proposed, 'sellingPrice') && before.sales)
            restore.sellingPrice = before.sales.price;
        await applyUpdate(tx, { ...request, proposedData: restore }, restore, request.entityType === 'JOB_COST' ? before : undefined);
        return;
    }
    const id = request.entityId;
    switch (request.entityType) {
        case 'SALE': {
            await tx.sales.update({ where: { invoiceId: id }, data: { deletedAt: null } });
            if (before.jobCostId) {
                await tx.job_Cost.update({ where: { jobCostId: before.jobCostId }, data: { deletedAt: null, inquiryId: before.job?.inquiryId ?? undefined } });
                for (const row of before.job?.inventoryMovement ?? [])
                    if (row.category !== 'SCRAP')
                        await tx.inventory.update({ where: { referenceId: row.referenceId }, data: { deletedAt: row.deletedAt ? new Date(row.deletedAt) : null } });
                await (0, goldAllocation_1.restoreScrapRecovery)(tx, before.jobCostId, before.job?.inventoryMovement ?? []);
                await (0, inventoryLedger_1.validateInventoryLedger)(tx);
            }
            return;
        }
        case 'JOB_COST': {
            await tx.job_Cost.update({ where: { jobCostId: id }, data: { deletedAt: null, inquiryId: before.inquiryId ?? undefined } });
            await tx.sales.updateMany({ where: { jobCostId: id }, data: { deletedAt: null } });
            await tx.inventory.updateMany({ where: { jobCostId: id, category: { not: 'SCRAP' } }, data: { deletedAt: new Date() } });
            for (const row of before.inventoryMovement ?? []) {
                if (row.category === 'SCRAP')
                    continue;
                await tx.inventory.update({ where: { referenceId: row.referenceId }, data: { deletedAt: row.deletedAt ? new Date(row.deletedAt) : null } });
            }
            await (0, goldAllocation_1.restoreScrapRecovery)(tx, id, before.inventoryMovement ?? []);
            await (0, inventoryLedger_1.validateInventoryLedger)(tx);
            return;
        }
        case 'INQUIRY':
            await tx.inquiries.update({ where: { inquiryId: id }, data: { deletedAt: null } });
            return;
        case 'EXPENSE':
            await tx.expenses.update({ where: { expenseId: id }, data: { deletedAt: null } });
            return;
        case 'INVENTORY':
            await tx.inventory.update({ where: { referenceId: id }, data: { deletedAt: null } });
            await (0, inventoryLedger_1.validateInventoryLedger)(tx);
            return;
        case 'CLIENT':
            await tx.client.update({ where: { clientId: id }, data: { deletedAt: null } });
            return;
    }
}
const router = (0, express_1.Router)();
router.get('/', async (_req, res) => {
    const rows = await db_1.prisma.approvalRequest.findMany({
        include: { requester: { select: { empId: true, empName: true, empRole: true } }, reviewer: { select: { empId: true, empName: true } } },
        orderBy: { createdAt: 'desc' }, take: 250,
    });
    res.json(rows);
});
router.post('/:requestId/approve', async (req, res) => {
    const requestId = Array.isArray(req.params.requestId) ? req.params.requestId[0] : req.params.requestId;
    const note = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 500) : null;
    try {
        const result = await db_1.prisma.$transaction(async (tx) => {
            const approval = await tx.approvalRequest.findUnique({ where: { requestId } });
            if (!approval || approval.status !== 'PENDING')
                throw Object.assign(new Error('This approval request is no longer pending.'), { statusCode: 409 });
            if (approval.requesterEmpId === req.user.empId)
                throw Object.assign(new Error('A different Administrator must approve this change.'), { statusCode: 403 });
            if (approval.action === 'DELETE')
                await applyDelete(tx, approval);
            else
                await applyUpdate(tx, approval, (approval.proposedData ?? {}));
            return tx.approvalRequest.update({ where: { requestId }, data: { status: 'APPROVED', reviewerEmpId: req.user.empId, reviewerNote: note, reviewedAt: new Date() } });
        }, { isolationLevel: client_1.Prisma.TransactionIsolationLevel.Serializable });
        await (0, audit_1.writeSystemLog)({ actorEmpId: req.user.empId, actorName: req.user.empName, actorRole: req.user.empRole, action: 'APPROVAL_APPROVED', entityType: result.entityType, entityId: result.entityId, details: { requestId, originalAction: result.action, requesterEmpId: result.requesterEmpId, note } });
        res.json({ request: result, message: 'Change approved and applied.' });
    }
    catch (error) {
        const status = Number(error.statusCode) || 409;
        res.status(status).json({ error: error.message || 'The change could not be applied.' });
    }
});
router.post('/:requestId/reject', async (req, res) => {
    const requestId = Array.isArray(req.params.requestId) ? req.params.requestId[0] : req.params.requestId;
    const note = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 500) : null;
    const result = await db_1.prisma.approvalRequest.updateMany({ where: { requestId, status: 'PENDING' }, data: { status: 'REJECTED', reviewerEmpId: req.user.empId, reviewerNote: note, reviewedAt: new Date() } });
    if (!result.count) {
        res.status(409).json({ error: 'This approval request is no longer pending.' });
        return;
    }
    const row = await db_1.prisma.approvalRequest.findUnique({ where: { requestId } });
    await (0, audit_1.writeSystemLog)({ actorEmpId: req.user.empId, actorName: req.user.empName, actorRole: req.user.empRole, action: 'APPROVAL_REJECTED', entityType: row?.entityType, entityId: row?.entityId, details: { requestId, note } });
    res.json({ request: row, message: 'Change rejected. The record remains unchanged.' });
});
router.post('/:requestId/undo', async (req, res) => {
    const requestId = Array.isArray(req.params.requestId) ? req.params.requestId[0] : req.params.requestId;
    try {
        const result = await db_1.prisma.$transaction(async (tx) => {
            const approval = await tx.approvalRequest.findUnique({ where: { requestId } });
            if (!approval || approval.status !== 'APPROVED' || approval.reviewerEmpId !== req.user.empId || !approval.reviewedAt)
                throw Object.assign(new Error('This approval can no longer be undone.'), { statusCode: 409 });
            if (Date.now() - approval.reviewedAt.getTime() > 5_000)
                throw Object.assign(new Error('The five-second undo window has ended.'), { statusCode: 409 });
            await undoApprovedRequest(tx, approval);
            return tx.approvalRequest.update({ where: { requestId }, data: { status: 'REJECTED', reviewerNote: 'Approval undone by reviewer.', reviewedAt: new Date() } });
        }, { isolationLevel: client_1.Prisma.TransactionIsolationLevel.Serializable });
        await (0, audit_1.writeSystemLog)({ actorEmpId: req.user.empId, actorName: req.user.empName, actorRole: req.user.empRole, action: 'APPROVAL_UNDONE', entityType: result.entityType, entityId: result.entityId, details: { requestId } });
        res.json({ request: result, message: 'Approval undone. The prior record state was restored.' });
    }
    catch (error) {
        const status = Number(error.statusCode) || 409;
        res.status(status).json({ error: error.message || 'The approval could not be undone.' });
    }
});
exports.default = router;
