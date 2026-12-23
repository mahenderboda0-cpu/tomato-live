const express = require('express');
const swagger = require('swagger-ui-express');
const { z } = require('zod');
const config = require('./config');
const { pool } = require('./db');
const { redis } = require('./redis');
const { AppError, parse, handler } = require('./errors');
const { auth, sign, register, login } = require('./auth');
const orders = require('./orders');
const payments = require('./payments');
const support = require('./support');
const dispatch = require('./dispatch');
const events = require('./events');
const geo = require('./geo');
const { eta } = require('./eta');
const openapi = require('./openapi');

/** Fixed one-minute window, counted in Redis so it holds across instances. */
const limit = (name, max) => async (req, res, next) => {
  const key = `rl:${name}:${req.user?.id || req.ip}:${Math.floor(Date.now() / 60000)}`;
  const [[, n]] = await redis.multi().incr(key).expire(key, 60).exec();
  if (n > max) throw new AppError(429, 'RATE_LIMITED', 'Too many requests, slow down');
  next();
};

const self = (req) => {
  if (req.user.id !== req.params.id) throw new AppError(403, 'FORBIDDEN', 'Not your rider account');
};

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '100kb', verify: (req, _res, buf) => { req.rawBody = buf; } }));

app.get('/health', async (req, res) => {
  await Promise.all([pool.query('SELECT 1'), redis.ping()]);
  res.json({ ok: true });
});
app.use('/docs', swagger.serve, swagger.setup(openapi));
app.get('/openapi.json', (req, res) => res.json(openapi));

app.post('/api/auth/register', limit('register', 30), register);
app.post('/api/auth/login', limit('login', 20), login);

app.post('/api/orders', auth('customer'), limit('orders', 600), orders.create);
app.get('/api/orders/:id', auth(), async (req, res) => res.json(orders.view(await orders.load(req.params.id, req.user))));
app.post('/api/orders/:id/status', auth(), orders.setStatus);

app.get('/api/orders/:id/track', auth('customer', 'admin'), async (req, res) => {
  const order = await orders.load(req.params.id, req.user);
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-accel-buffering': 'no' });
  const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
  const snapshot = async (type, location) => {
    const { rows: [o] } = await pool.query('SELECT * FROM orders WHERE id=$1', [order.id]);
    const pos = location || (o.rider_id && !['DELIVERED', 'CANCELLED'].includes(o.status) ? await geo.position(o.rider_id) : null);
    send(type, { order_id: o.id, status: o.status, rider_id: o.rider_id, location: pos, eta_minutes: await eta(o, pos) });
  };
  // Subscribe before the first snapshot so nothing is missed in between.
  const off = events.subscribe(order.id, (e) => snapshot(e.type, e.location).catch((err) => console.error(err.message)));
  const beat = setInterval(() => res.write(': ping\n\n'), 15000);
  req.on('close', () => { off(); clearInterval(beat); });
  await snapshot('snapshot').catch((err) => console.error(err.message));
});

app.post('/api/riders/:id/location', auth('rider'), limit('ping', 120), async (req, res) => {
  self(req);
  const { lat, lng } = parse(z.object({ lat: z.number().min(-85).max(85), lng: z.number().min(-180).max(180) }), req.body);
  await geo.ping(req.user.id, lat, lng);
  // Redis only: no database write on the hot path.
  const active = await redis.smembers(`rider:${req.user.id}:orders`);
  await Promise.all(active.map((id) => events.publish(id, { type: 'location', location: { lat, lng } })));
  res.json({ ok: true });
});

app.get('/api/riders/:id/offers', auth('rider'), async (req, res) => {
  self(req);
  const { rows } = await pool.query(
    `SELECT id AS offer_id, order_id, expires_at FROM offers WHERE rider_id=$1 AND status='PENDING' AND expires_at > now() ORDER BY created_at`,
    [req.user.id]);
  res.json({ offers: rows });
});

app.post('/api/riders/:id/offers/:offerId/accept', auth('rider'), async (req, res) => {
  self(req);
  res.json(await dispatch.accept(req.user.id, parse(z.string().uuid(), req.params.offerId)));
});

app.post('/api/payments/webhook', payments.webhook);
app.post('/api/support/ask', auth(), limit('support', 20), support.ask);
app.get('/api/admin/delays', auth('admin'), support.delays);

if (config.evalHooks) {
  const count = z.number().int().min(0).max(1000).default(0);
  app.post('/api/eval/actors', async (req, res) => {
    const body = parse(z.object({
      riders: count, restaurants: count, customers: count,
      near: z.object({ lat: z.number().min(-85).max(85), lng: z.number().min(-180).max(180) }),
      rider_capacity: z.number().int().min(1).max(20).default(2),
    }), req.body);
    const jitter = () => (Math.random() - 0.5) * 0.02; // about 1 km
    const make = async (role, n) => {
      const out = [];
      for (let i = 0; i < n; i++) {
        const lat = body.near.lat + jitter();
        const lng = body.near.lng + jitter();
        const { rows: [a] } = await pool.query(
          'INSERT INTO actors (role,lat,lng,capacity) VALUES ($1,$2,$3,$4) RETURNING id, role, capacity',
          [role, lat, lng, body.rider_capacity]);
        if (role === 'rider') await geo.ping(a.id, lat, lng);
        out.push({ id: a.id, token: sign(a), ...(role === 'rider' && { capacity: a.capacity }) });
      }
      return out;
    };
    res.json({
      riders: await make('rider', body.riders),
      restaurants: await make('restaurant', body.restaurants),
      customers: await make('customer', body.customers),
    });
  });
}

app.use((req, res, next) => next(new AppError(404, 'NOT_FOUND', 'No such route')));
app.use(handler);
module.exports = app;
