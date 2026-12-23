process.env.ENABLE_EVAL_HOOKS = 'true';
process.env.OFFER_TTL_MS = '1500';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { start } = require('../src/server');

let base, app;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function call(path, { token, body, headers = {}, method = body ? 'POST' : 'GET' } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }), ...headers },
    body: body && (typeof body === 'string' ? body : JSON.stringify(body)),
  });
  return { status: res.status, body: await res.json() };
}
// Each test uses its own patch of map so riders never mix.
const spot = () => ({ lat: -60 + Math.random() * 120, lng: -170 + Math.random() * 340 });
const actors = async (riders, capacity = 1, near = spot()) =>
  ({ ...(await call('/api/eval/actors', { body: { riders, restaurants: 1, customers: 1, near, rider_capacity: capacity } })).body, near });
const order = (a, key = crypto.randomUUID(), total = 100) =>
  call('/api/orders', { token: a.customers[0].token, body: { restaurant_id: a.restaurants[0].id, total }, headers: { 'idempotency-key': key } });
const event = (orderId, { amount = 100, id = crypto.randomUUID(), age = 0, secret = 'whsec_aiopen_r2_test' } = {}) => {
  const raw = JSON.stringify({ id, type: 'payment.succeeded', data: { order_id: orderId, amount } });
  const t = Math.floor(Date.now() / 1000) - age;
  const v1 = crypto.createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex');
  return call('/api/payments/webhook', { body: raw, headers: { 'x-signature': `t=${t},v1=${v1}` } });
};
const status = (id, token, s) => call(`/api/orders/${id}/status`, { token, body: { status: s } });
async function ready(a) {
  const o = (await order(a)).body;
  await event(o.id);
  await status(o.id, a.restaurants[0].token, 'ACCEPTED');
  await status(o.id, a.restaurants[0].token, 'READY');
  return o;
}
const offersOf = async (r) => (await call(`/api/riders/${r.id}/offers`, { token: r.token })).body.offers;
const accept = (r, offer) => call(`/api/riders/${r.id}/offers/${offer}/accept`, { token: r.token, method: 'POST' });
async function waitOffer(riders) {
  for (let i = 0; i < 100; i++) {
    for (const r of riders) {
      const [o] = await offersOf(r);
      if (o) return { r, o };
    }
    await sleep(50);
  }
  throw new Error('no offer arrived');
}

test.before(async () => {
  app = await start(0);
  base = `http://localhost:${app.server.address().port}`;
});
test.after(() => app.stop());

test('same Idempotency-Key in parallel creates one order', async () => {
  const a = await actors(0);
  const key = crypto.randomUUID();
  const res = await Promise.all(Array.from({ length: 10 }, () => order(a, key)));
  assert.equal(new Set(res.map((r) => r.body.id)).size, 1);
  assert.equal(res.filter((r) => r.status === 201).length, 1);
  assert.equal((await order(a, key, 999)).status, 422);
});

test('payment: forged, stale and wrong amount rejected; replay is a no-op', async () => {
  const a = await actors(0);
  const o = (await order(a)).body;
  const shop = a.restaurants[0].token;
  assert.equal((await status(o.id, shop, 'ACCEPTED')).body.error.code, 'PAYMENT_REQUIRED');
  assert.equal((await event(o.id, { secret: 'wrong' })).status, 401);
  assert.equal((await event(o.id, { age: 3600 })).status, 401);
  assert.equal((await event(o.id, { amount: 1 })).status, 422);
  assert.equal((await event(o.id, { id: 'e-' + o.id })).body.duplicate, false);
  assert.equal((await event(o.id, { id: 'e-' + o.id })).body.duplicate, true);
  assert.equal((await status(o.id, shop, 'ACCEPTED')).status, 200);
  assert.equal((await status(o.id, shop, 'DELIVERED')).body.error.code, 'ILLEGAL_TRANSITION');
});

test('parallel accepts of one offer assign once', async () => {
  const a = await actors(3);
  const o = await ready(a);
  const { r, o: offer } = await waitOffer(a.riders);
  const res = await Promise.all(Array.from({ length: 20 }, () => accept(r, offer.offer_id)));
  assert.ok(res.every((x) => x.status === 200 && x.body.rider_id === r.id));
  const other = a.riders.find((x) => x.id !== r.id);
  assert.equal((await accept(other, offer.offer_id)).status, 404);
  const view = (await call(`/api/orders/${o.id}`, { token: a.customers[0].token })).body;
  assert.equal(view.rider_id, r.id);
});

test('timeout moves to the next rider and late accept is refused', async () => {
  const a = await actors(2);
  await ready(a);
  const first = await waitOffer(a.riders);
  await sleep(1600);
  const second = await waitOffer(a.riders.filter((r) => r.id !== first.r.id));
  assert.equal((await accept(first.r, first.o.offer_id)).body.error.code, 'OFFER_EXPIRED');
  assert.equal((await accept(second.r, second.o.offer_id)).status, 200);
});

test('parallel orders never exceed rider capacity', async () => {
  const a = await actors(3, 2);
  const made = await Promise.all(Array.from({ length: 12 }, () => ready(a)));
  const held = new Map(a.riders.map((r) => [r.id, []]));
  for (let i = 0; i < 40; i++) {
    for (const r of a.riders) {
      for (const offer of await offersOf(r)) {
        if ((await accept(r, offer.offer_id)).status === 200) held.get(r.id).push(offer.order_id);
      }
    }
    await sleep(50);
  }
  const all = [...held.values()].flat();
  assert.equal(all.length, 6);
  assert.equal(new Set(all).size, 6);
  assert.ok([...held.values()].every((x) => x.length === 2));
  // Freeing capacity lets a waiting order through.
  const [rid, list] = [...held][0];
  const rider = a.riders.find((r) => r.id === rid);
  await status(list[0], rider.token, 'PICKED_UP');
  await status(list[0], rider.token, 'DELIVERED');
  const next = await waitOffer([rider]);
  assert.ok(made.some((o) => o.id === next.o.order_id));
});

test('tracking streams assignment and location; support reads real status', async () => {
  const a = await actors(1);
  const o = await ready(a);
  const ctl = new AbortController();
  const res = await fetch(`${base}/api/orders/${o.id}/track?token=${a.customers[0].token}`, { signal: ctl.signal });
  let seen = '';
  (async () => { for await (const c of res.body) seen += Buffer.from(c).toString(); })().catch(() => {});
  const { r, o: offer } = await waitOffer(a.riders);
  await accept(r, offer.offer_id);
  await call(`/api/riders/${r.id}/location`, { token: r.token, body: a.near });
  await sleep(300);
  ctl.abort();
  assert.match(seen, /event: assigned/);
  assert.match(seen, /event: location/);
  assert.match(seen, /"eta_minutes":\d+/);
  const s = await call('/api/support/ask', { token: a.customers[0].token, body: { order_id: o.id, question: 'where is my order?' } });
  assert.equal(s.body.facts.status, 'READY');
  const stranger = await actors(0);
  const denied = await call('/api/support/ask', { token: stranger.customers[0].token, body: { order_id: o.id, question: 'where?' } });
  assert.equal(denied.status, 404);
});
