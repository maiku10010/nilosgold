const assert = require('node:assert/strict');
const { once } = require('node:events');
const { test } = require('node:test');

process.env.VERCEL = '1';
process.env.AUTH_SECRET = 'test-secret-for-loyverse-routes-only';
require.cache[require.resolve('../dist/db')] = {
  exports: {
    prisma: {
      authSession: {
        findFirst: async ({ where }) => ({
          id: where.id,
          employee: { empId: where.empId, empRole: where.empId, mustChangePassword: false },
        }),
      },
    },
  },
};

const { createSessionToken } = require('../dist/auth');
const app = require('../dist/index').default;

test('Loyverse routes protect access, forward pagination, and handle upstream failures', async (t) => {
  const localFetch = global.fetch;
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());

  const calls = [];
  let upstream = () => Response.json({ receipts: [], cursor: 'next-page' });
  t.mock.method(global, 'fetch', async (url, options) => {
    calls.push({ url, options });
    return upstream();
  });

  const originalToken = process.env.LOYVERSE_ACCESS_TOKEN;
  t.after(() => {
    if (originalToken === undefined) delete process.env.LOYVERSE_ACCESS_TOKEN;
    else process.env.LOYVERSE_ACCESS_TOKEN = originalToken;
  });

  const call = (path, role = 'Admin') => {
    const headers = role
      ? { Authorization: 'Bearer ' + createSessionToken(role, 'test', new Date(Date.now() + 60_000)) }
      : {};
    return localFetch('http://127.0.0.1:' + server.address().port + '/integrations/loyverse/' + path, { headers });
  };

  delete process.env.LOYVERSE_ACCESS_TOKEN;
  assert.equal((await call('receipts', null)).status, 401);
  assert.equal((await call('receipts', 'Staff')).status, 403);
  assert.equal((await call('receipts')).status, 503);
  process.env.LOYVERSE_ACCESS_TOKEN = 'fake-loyverse-token';
  assert.equal((await call('receipts?limit=251')).status, 400);
  assert.equal((await call('receipts?limit=1&limit=2')).status, 400);
  assert.equal(calls.length, 0);

  const result = await call('receipts?limit=10&store_id=store-a&cursor=page%2B2');
  assert.equal(result.status, 200);
  assert.equal(result.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual(await result.json(), { receipts: [], cursor: 'next-page' });
  assert.equal(calls[0].url.origin + calls[0].url.pathname, 'https://api.loyverse.com/v1.0/receipts');
  assert.deepEqual(Object.fromEntries(calls[0].url.searchParams), {
    limit: '10', store_id: 'store-a', cursor: 'page+2',
  });
  assert.equal(calls[0].options.headers.Authorization, 'Bearer fake-loyverse-token');

  upstream = () => new Response(null, { status: 429, headers: { 'Retry-After': '15' } });
  const throttled = await call('inventory');
  assert.equal(throttled.status, 429);
  assert.equal(throttled.headers.get('Retry-After'), '15');

  upstream = () => new Response('upstream details', { status: 401 });
  const failure = await call('items');
  assert.equal(failure.status, 502);
  assert.doesNotMatch(await failure.text(), /upstream details|fake-loyverse-token/);

  upstream = () => { throw new DOMException('request expired', 'TimeoutError'); };
  assert.equal((await call('stores')).status, 504);
});
