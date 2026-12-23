const crypto = require('crypto');
const { z } = require('zod');
const config = require('./config');
const { tx } = require('./db');
const { publish } = require('./events');
const { AppError, parse } = require('./errors');

const TOLERANCE_S = 300;

function verify(header, raw, now = Date.now() / 1000) {
  const m = /^t=(\d+),v1=([0-9a-f]{64})$/i.exec(header || '');
  if (!m || !raw) return false;
  const want = crypto.createHmac('sha256', config.webhookSecret).update(`${m[1]}.`).update(raw).digest();
  return crypto.timingSafeEqual(want, Buffer.from(m[2], 'hex')) && Math.abs(now - Number(m[1])) <= TOLERANCE_S;
}

async function webhook(req, res) {
  if (!verify(req.get('x-signature'), req.rawBody)) throw new AppError(401, 'BAD_SIGNATURE', 'Invalid or stale signature');
  const ev = parse(z.object({
    id: z.string().min(1).max(200),
    type: z.string(),
    data: z.object({ order_id: z.string().uuid(), amount: z.number() }),
  }), req.body);
  if (ev.type !== 'payment.succeeded') return res.json({ received: true, ignored: true });
  const fresh = await tx(async (c) => {
    const ins = await c.query('INSERT INTO payment_events (id,order_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [ev.id, ev.data.order_id]);
    if (!ins.rowCount) return false;
    const { rows: [o] } = await c.query('SELECT total, status FROM orders WHERE id=$1 FOR UPDATE', [ev.data.order_id]);
    // Throwing rolls back the event row, so a corrected retry is still possible.
    if (!o) throw new AppError(404, 'ORDER_NOT_FOUND', 'No such order');
    if (Number(o.total) !== ev.data.amount) throw new AppError(422, 'AMOUNT_MISMATCH', 'Amount differs from order total');
    if (o.status === 'CANCELLED') throw new AppError(409, 'ORDER_CANCELLED', 'Order is cancelled, refund needed');
    await c.query('UPDATE orders SET paid=true WHERE id=$1', [ev.data.order_id]);
    return true;
  });
  if (fresh) await publish(ev.data.order_id, { type: 'paid' });
  res.json({ received: true, duplicate: !fresh });
}
module.exports = { webhook, verify };
