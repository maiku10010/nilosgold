"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = require("express");
const router = (0, express_1.Router)();
const pagination = ['limit', 'cursor'];
const updated = ['updated_at_min', 'updated_at_max'];
const resources = {
    stores: [],
    customers: ['customer_ids'],
    items: [...pagination, ...updated],
    inventory: [...pagination, ...updated, 'store_ids', 'variant_ids'],
    receipts: [...pagination, ...updated, 'store_id', 'receipt_numbers', 'created_at_min', 'created_at_max'],
};
for (const [resource, filters] of Object.entries(resources)) {
    router.get('/' + resource, async (req, res) => {
        res.set('Cache-Control', 'no-store');
        const url = new URL('https://api.loyverse.com/v1.0/' + resource);
        for (const [name, value] of Object.entries(req.query)) {
            if (!filters.includes(name) || typeof value !== 'string' || !value.trim()) {
                res.status(400).json({ error: 'Invalid Loyverse query parameter: ' + name });
                return;
            }
            if (name === 'limit' && (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 250)) {
                res.status(400).json({ error: 'Limit must be an integer from 1 through 250.' });
                return;
            }
            url.searchParams.set(name, value);
        }
        if (resource === 'customers') {
            const ids = url.searchParams.get('customer_ids')?.split(',');
            if (!ids?.length || ids.length > 50 || ids.some(id => !/^[a-f0-9-]{36}$/i.test(id))) {
                res.status(400).json({ error: 'Provide up to 50 Loyverse customer IDs.' });
                return;
            }
        }
        const token = process.env.LOYVERSE_ACCESS_TOKEN?.trim();
        if (!token) {
            res.status(503).json({ error: 'Loyverse integration is not configured.' });
            return;
        }
        try {
            const upstream = await fetch(url, {
                headers: { Authorization: 'Bearer ' + token, Accept: 'application/json' },
                redirect: 'error',
                signal: AbortSignal.timeout(8000),
            });
            if (upstream.status === 429) {
                const retryAfter = upstream.headers.get('Retry-After');
                if (retryAfter)
                    res.set('Retry-After', retryAfter);
                res.status(429).json({ error: 'Loyverse rate limit reached. Try again later.' });
                return;
            }
            if (!upstream.ok) {
                res.status(502).json({ error: 'Loyverse returned an error.' });
                return;
            }
            const data = await upstream.json();
            if (resource === 'customers') {
                const customers = data.customers.map(({ id, name }) => ({ id, name }));
                res.json({ customers });
                return;
            }
            res.json(data);
        }
        catch (error) {
            if (error instanceof Error && error.name === 'TimeoutError') {
                res.status(504).json({ error: 'Loyverse did not respond in time.' });
                return;
            }
            res.status(502).json({ error: 'Loyverse could not be reached or returned an invalid response.' });
        }
    });
}
exports.default = router;
