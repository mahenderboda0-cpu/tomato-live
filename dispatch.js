const { Queue, Worker } = require('bullmq');
const { pool, tx } = require('./db');
const { redis, make } = require('./redis');
const { publish } = require('./events');
const geo = require('./geo');
const config = require('./config');
const { AppError } = require('./errors');

let queue, worker, timer;
let conns = [];
const opts = { removeOnComplete: true, removeOnFail: 100 };
const enqueue = (orderId, delay = 0) => queue.add('dispatch', { orderId }, { ...opts, delay });

/** Offer a READY order to the best rider. Lock order is always order row, then rider row. */
async function dispatch(orderId) {
  const { rows: [o] } = await pool.query(
    `SELECT o.*, a.lat AS r_lat, a.lng AS r_lng FROM orders o JOIN actors a ON a.id=o.restaurant_id WHERE o.id=$1`, [orderId]);
  if (!o || o.status !== 'READY' || o.rider_id) return null;
  const near = await geo.nearby(o.r_lat ?? o.lat, o.r_lng ?? o.lng);
  if (!near.length) return null;
  const ids = near.map((n) => n.id);
  const { rows } = await pool.query(
    `SELECT a.id,
       EXISTS (SELECT 1 FROM orders x WHERE x.rider_id=a.id AND x.restaurant_id=$3 AND x.status='READY') AS batch,
       (SELECT count(*) FROM offers f WHERE f.rider_id=a.id AND f.order_id=$2) AS tries
     FROM actors a
     WHERE a.id = ANY($1::uuid[]) AND a.role='rider'
       AND a.active_orders + (SELECT count(*) FROM offers p WHERE p.rider_id=a.id AND p.status='PENDING') < a.capacity`,
    [ids, orderId, o.restaurant_id]);
  const eligible = new Map(rows.map((r) => [r.id, r]));
  // Fewest earlier tries first (so a timeout moves on), then nearest; a rider already
  // collecting from this restaurant gets a 0.5 km head start (batching).
  const ranked = near.filter((n) => eligible.has(n.id)).map((n) => ({
    id: n.id, tries: Number(eligible.get(n.id).tries), score: n.km - (eligible.get(n.id).batch ? 0.5 : 0),
  })).sort((a, b) => a.tries - b.tries || a.score - b.score);

  for (const cand of ranked) {
    const result = await tx(async (c) => {
      const { rows: [order] } = await c.query('SELECT status, rider_id FROM orders WHERE id=$1 FOR UPDATE', [orderId]);
      if (order.status !== 'READY' || order.rider_id) return 'stop';
      const live = await c.query(`SELECT 1 FROM offers WHERE order_id=$1 AND status IN ('PENDING','ACCEPTED')`, [orderId]);
      if (live.rowCount) return 'stop';
      const { rows: [rider] } = await c.query('SELECT capacity, active_orders FROM actors WHERE id=$1 FOR UPDATE', [cand.id]);
      const { rows: [p] } = await c.query(`SELECT count(*)::int n FROM offers WHERE rider_id=$1 AND status='PENDING'`, [cand.id]);
      if (rider.active_orders + p.n >= rider.capacity) return 'next';
      const { rows: [offer] } = await c.query(
        `INSERT INTO offers (order_id,rider_id,expires_at) VALUES ($1,$2, now() + $3 * interval '1 millisecond') RETURNING id`,
        [orderId, cand.id, config.offerTtlMs]);
      return offer.id;
    });
    if (result === 'stop') return null;
    if (result !== 'next') {
      await queue.add('expire', { offerId: result }, { ...opts, delay: config.offerTtlMs });
      return result;
    }
  }
  return null;
}

async function expire(offerId) {
  const { rows: [o] } = await pool.query(
    `UPDATE offers SET status='EXPIRED' WHERE id=$1 AND status='PENDING' AND expires_at <= now() RETURNING order_id`, [offerId]);
  if (o) await enqueue(o.order_id);
}

async function accept(riderId, offerId) {
  const orderId = await tx(async (c) => {
    const { rows: [found] } = await c.query('SELECT order_id FROM offers WHERE id=$1 AND rider_id=$2', [offerId, riderId]);
    if (!found) throw new AppError(404, 'OFFER_NOT_FOUND', 'No such offer');
    const { rows: [order] } = await c.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [found.order_id]);
    const { rows: [rider] } = await c.query('SELECT capacity, active_orders FROM actors WHERE id=$1 FOR UPDATE', [riderId]);
    const { rows: [offer] } = await c.query('SELECT status, expires_at <= clock_timestamp() AS late FROM offers WHERE id=$1 FOR UPDATE', [offerId]);
    if (offer.status === 'ACCEPTED') return order.id; // retry of a successful accept
    if (offer.status === 'EXPIRED' || offer.late) throw new AppError(409, 'OFFER_EXPIRED', 'The offer timed out');
    if (offer.status !== 'PENDING' || order.status !== 'READY' || order.rider_id) {
      throw new AppError(409, 'OFFER_UNAVAILABLE', 'The order is no longer available');
    }
    if (rider.active_orders >= rider.capacity) throw new AppError(409, 'CAPACITY_FULL', 'You cannot carry more orders');
    await c.query(`UPDATE offers SET status='ACCEPTED' WHERE id=$1`, [offerId]);
    await c.query('UPDATE orders SET rider_id=$1, assigned_at=now() WHERE id=$2', [riderId, order.id]);
    await c.query('UPDATE actors SET active_orders=active_orders+1 WHERE id=$1', [riderId]);
    return order.id;
  });
  const { rows: [now] } = await pool.query('SELECT status, rider_id FROM orders WHERE id=$1', [orderId]);
  if (now.rider_id === riderId && !['DELIVERED', 'CANCELLED'].includes(now.status)) {
    await redis.sadd(`rider:${riderId}:orders`, orderId);
    await publish(orderId, { type: 'assigned', rider_id: riderId, status: now.status });
  }
  return { order_id: orderId, rider_id: riderId };
}

/** Safety net: recovers lost jobs and retries orders that had no free rider. */
async function sweep() {
  await geo.sweepOffline();
  await pool.query(`UPDATE offers SET status='EXPIRED' WHERE status='PENDING' AND expires_at <= now()`);
  const { rows } = await pool.query(
    `SELECT id FROM orders o WHERE status='READY' AND rider_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id=o.id AND f.status='PENDING')
     ORDER BY ready_at LIMIT 500`);
  if (rows.length) await queue.addBulk(rows.map((r) => ({ name: 'dispatch', data: { orderId: r.id }, opts })));
}

async function start() {
  conns = [make(), make()];
  queue = new Queue('dispatch', { connection: conns[0] });
  worker = new Worker('dispatch', (job) => (job.name === 'expire' ? expire(job.data.offerId) : dispatch(job.data.orderId)),
    { connection: conns[1], concurrency: config.workerConcurrency });
  worker.on('failed', (_j, err) => console.error('dispatch job failed:', err.message));
  timer = setInterval(() => sweep().catch((e) => console.error(e.message)), 2000);
}
async function stop() {
  clearInterval(timer);
  await worker?.close();
  await queue?.close();
  conns.forEach((c) => c.disconnect());
}
module.exports = { start, stop, enqueue, dispatch, accept };
