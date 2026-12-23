const crypto = require('crypto');
const { z } = require('zod');
const { pool, tx } = require('./db');
const { redis } = require('./redis');
const { publish } = require('./events');
const { AppError, parse } = require('./errors');
const dispatch = require('./dispatch');

const TRANSITIONS = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
};
const STAMP = { ACCEPTED: 'accepted_at', READY: 'ready_at', PICKED_UP: 'picked_up_at', DELIVERED: 'delivered_at' };

const point = z.object({ lat: z.number().min(-85).max(85), lng: z.number().min(-180).max(180) });
const createSchema = z.object({
  restaurant_id: z.string().uuid(),
  items: z.array(z.object({
    name: z.string().min(1).max(200).default('item'),
    qty: z.number().int().positive().max(100).default(1),
    price: z.number().nonnegative().max(100000).default(0),
  })).max(100).default([]),
  total: z.number().positive().max(1e7).optional(),
  delivery_location: point.optional(),
});

const view = (o) => ({
  id: o.id, status: o.status, total: Number(o.total), paid: o.paid, items: o.items,
  customer_id: o.customer_id, restaurant_id: o.restaurant_id, rider_id: o.rider_id,
  delivery_location: o.lat == null ? null : { lat: o.lat, lng: o.lng }, created_at: o.created_at,
});

async function create(req, res) {
  const key = req.get('idempotency-key');
  if (!key || key.length > 200) throw new AppError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Send an Idempotency-Key header');
  const body = parse(createSchema, req.body);
  // Menu prices come from the client because the brief defines no menu service.
  const total = body.total ?? (body.items.reduce((s, i) => s + i.qty * i.price, 0) || 100);
  const hash = crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex');
  const { rows: [shop] } = await pool.query(`SELECT lat,lng FROM actors WHERE id=$1 AND role='restaurant'`, [body.restaurant_id]);
  if (!shop) throw new AppError(404, 'RESTAURANT_NOT_FOUND', 'No such restaurant');
  const drop = body.delivery_location || shop;
  const ins = await pool.query(
    `INSERT INTO orders (customer_id,restaurant_id,items,total,lat,lng,idem_key,request_hash)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (customer_id,idem_key) DO NOTHING RETURNING *`,
    [req.user.id, body.restaurant_id, JSON.stringify(body.items), total, drop.lat, drop.lng, key, hash]);
  if (ins.rows[0]) return res.status(201).json(view(ins.rows[0]));
  const { rows: [prev] } = await pool.query('SELECT * FROM orders WHERE customer_id=$1 AND idem_key=$2', [req.user.id, key]);
  if (prev.request_hash !== hash) throw new AppError(422, 'IDEMPOTENCY_KEY_REUSED', 'Key was used with a different body');
  res.status(200).json(view(prev));
}

/** Loads an order only if this user is a party to it. */
async function load(id, user) {
  const { rows: [o] } = await pool.query('SELECT * FROM orders WHERE id=$1', [parse(z.string().uuid(), id)]);
  const mine = o && (user.role === 'admin' || [o.customer_id, o.restaurant_id, o.rider_id].includes(user.id));
  if (!mine) throw new AppError(404, 'ORDER_NOT_FOUND', 'No such order');
  return o;
}

function authorise(o, next, user) {
  const ok = {
    admin: true,
    restaurant: o.restaurant_id === user.id && ['ACCEPTED', 'READY', 'CANCELLED'].includes(next),
    customer: o.customer_id === user.id && next === 'CANCELLED' && ['PLACED', 'ACCEPTED'].includes(o.status),
    rider: o.rider_id === user.id && ['PICKED_UP', 'DELIVERED'].includes(next),
  }[user.role];
  if (!ok) throw new AppError(403, 'FORBIDDEN', 'You cannot make this status change');
}

async function setStatus(req, res) {
  const { status: next } = parse(z.object({ status: z.enum(Object.keys(TRANSITIONS)) }), req.body);
  await load(req.params.id, req.user);
  const { order, riderId } = await tx(async (c) => {
    const { rows: [o] } = await c.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [req.params.id]);
    if (!TRANSITIONS[o.status].includes(next)) {
      throw new AppError(409, 'ILLEGAL_TRANSITION', `Cannot go from ${o.status} to ${next}`);
    }
    authorise(o, next, req.user);
    if (next === 'ACCEPTED' && !o.paid) throw new AppError(409, 'PAYMENT_REQUIRED', 'Order is not paid yet');
    if (next === 'PICKED_UP' && !o.rider_id) throw new AppError(409, 'NO_RIDER', 'No rider is assigned');
    const stamp = STAMP[next] ? `, ${STAMP[next]}=now()` : '';
    const { rows: [updated] } = await c.query(`UPDATE orders SET status=$1${stamp} WHERE id=$2 RETURNING *`, [next, o.id]);
    let riderId = null;
    if (['DELIVERED', 'CANCELLED'].includes(next)) {
      await c.query(`UPDATE offers SET status='CANCELLED' WHERE order_id=$1 AND status='PENDING'`, [o.id]);
      if (o.rider_id) {
        riderId = o.rider_id;
        await c.query('UPDATE actors SET active_orders=active_orders-1 WHERE id=$1', [riderId]);
      }
    }
    return { order: updated, riderId };
  });
  if (riderId) await redis.srem(`rider:${riderId}:orders`, order.id);
  if (next === 'READY') await dispatch.enqueue(order.id);
  await publish(order.id, { type: 'status', status: next });
  res.json(view(order));
}

module.exports = { create, setStatus, load, view, TRANSITIONS };
