// Load test: BASE_URL=http://localhost:3000 npm run simulate  (server needs ENABLE_EVAL_HOOKS=true)
const crypto = require('crypto');
const BASE = process.env.BASE_URL || 'http://localhost:3000';
const SECRET = process.env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test';
const RIDERS = Number(process.env.RIDERS || 100);
const ORDERS = Number(process.env.ORDERS || 200);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(path, { token, body, headers = {}, method = body ? 'POST' : 'GET' } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }), ...headers },
    body: body && (typeof body === 'string' ? body : JSON.stringify(body)),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}
const must = async (...args) => {
  const r = await call(...args);
  if (r.status >= 300) throw new Error(`${args[0]} -> ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
};

async function main() {
  const near = { lat: 13.0827, lng: 80.2707 };
  const a = await must('/api/eval/actors', { body: { riders: RIDERS, restaurants: 20, customers: ORDERS, near, rider_capacity: 2 } });
  const riderOf = new Map(); // orderId -> riderIds that won it
  const carrying = new Map(a.riders.map((r) => [r.id, new Set()]));
  let delivered = 0, maxLoad = 0, errors = 0, running = true;

  const riderLoop = async (r) => {
    let lat = near.lat, lng = near.lng, beat = 0;
    while (running) {
      lat += (Math.random() - 0.5) * 0.001;
      lng += (Math.random() - 0.5) * 0.001;
      if (beat++ % 5 === 0) await call(`/api/riders/${r.id}/location`, { token: r.token, body: { lat, lng } });
      const res = await call(`/api/riders/${r.id}/offers`, { token: r.token });
      for (const o of res.body?.offers || []) {
        const got = await call(`/api/riders/${r.id}/offers/${o.offer_id}/accept`, { token: r.token, method: 'POST' });
        if (got.status === 200) {
          carrying.get(r.id).add(o.order_id);
          if (!riderOf.has(o.order_id)) riderOf.set(o.order_id, new Set());
          riderOf.get(o.order_id).add(r.id);
          maxLoad = Math.max(maxLoad, carrying.get(r.id).size);
          // Carry it for a few seconds, then deliver.
          sleep(3000 + Math.random() * 5000).then(async () => {
            for (const status of ['PICKED_UP', 'DELIVERED']) {
              if (status === 'DELIVERED') carrying.get(r.id).delete(o.order_id);
              const s = await call(`/api/orders/${o.order_id}/status`, { token: r.token, body: { status } });
              if (s.status !== 200) errors++; else if (status === 'DELIVERED') delivered++;
            }
          });
        } else if (got.status !== 409) errors++;
      }
      await sleep(1000);
    }
  };
  const riders = a.riders.map(riderLoop);

  const started = Date.now();
  await Promise.all(a.customers.slice(0, ORDERS).map(async (c, i) => {
    await sleep((i / ORDERS) * 30000);
    const shop = a.restaurants[i % a.restaurants.length];
    const order = await must('/api/orders', { token: c.token, body: { restaurant_id: shop.id, total: 250 }, headers: { 'idempotency-key': crypto.randomUUID() } });
    const raw = JSON.stringify({ id: `evt_${order.id}`, type: 'payment.succeeded', data: { order_id: order.id, amount: 250 } });
    const t = Math.floor(Date.now() / 1000);
    const v1 = crypto.createHmac('sha256', SECRET).update(`${t}.${raw}`).digest('hex');
    await must('/api/payments/webhook', { body: raw, headers: { 'x-signature': `t=${t},v1=${v1}` } });
    for (const status of ['ACCEPTED', 'READY']) await must(`/api/orders/${order.id}/status`, { token: shop.token, body: { status } });
  }));

  while (delivered < ORDERS && Date.now() - started < 120000) await sleep(1000);
  running = false;
  await Promise.all(riders);
  const doubles = [...riderOf.values()].filter((s) => s.size > 1).length;
  const result = { orders: ORDERS, riders: RIDERS, assigned: riderOf.size, delivered, doubleAssigned: doubles, maxRiderLoad: maxLoad, errors, seconds: Math.round((Date.now() - started) / 1000) };
  console.log(JSON.stringify(result, null, 2));
  process.exit(doubles === 0 && maxLoad <= 2 && delivered === ORDERS && !errors ? 0 : 1);
}
main().catch((e) => { console.error(e); process.exit(1); });
