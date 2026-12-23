process.env.OFFLINE_AFTER_MS = '200';
const test = require('node:test');
const assert = require('node:assert/strict');
const geo = require('../src/geo');
const { redis } = require('../src/redis');

test('silent riders drop out of nearest search', async () => {
  const id = 'offline-test';
  await geo.ping(id, 10, 10);
  assert.ok((await geo.nearby(10, 10)).some((r) => r.id === id));
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(!(await geo.nearby(10, 10)).some((r) => r.id === id));
  await redis.quit();
});
