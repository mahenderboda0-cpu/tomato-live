const { Pool } = require('pg');
const config = require('./config');
const pool = new Pool({ connectionString: config.databaseUrl, max: 20 });

const schema = `
CREATE TABLE IF NOT EXISTS actors (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  role text NOT NULL CHECK (role IN ('customer','restaurant','rider','admin')),
  email text UNIQUE, password_hash text,
  lat double precision, lng double precision,
  capacity int NOT NULL DEFAULT 2 CHECK (capacity > 0),
  active_orders int NOT NULL DEFAULT 0,
  CHECK (active_orders >= 0 AND active_orders <= capacity)
);
CREATE TABLE IF NOT EXISTS orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES actors(id),
  restaurant_id uuid NOT NULL REFERENCES actors(id),
  rider_id uuid REFERENCES actors(id),
  status text NOT NULL DEFAULT 'PLACED'
    CHECK (status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
  items jsonb NOT NULL DEFAULT '[]',
  total numeric(12,2) NOT NULL,
  lat double precision, lng double precision,
  paid boolean NOT NULL DEFAULT false,
  idem_key text NOT NULL, request_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  accepted_at timestamptz, ready_at timestamptz, assigned_at timestamptz,
  picked_up_at timestamptz, delivered_at timestamptz,
  UNIQUE (customer_id, idem_key)
);
CREATE INDEX IF NOT EXISTS orders_waiting ON orders (ready_at) WHERE status='READY' AND rider_id IS NULL;
CREATE TABLE IF NOT EXISTS offers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES orders(id),
  rider_id uuid NOT NULL REFERENCES actors(id),
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','ACCEPTED','EXPIRED','CANCELLED')),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
-- The database itself refuses two live offers or two winners for one order.
CREATE UNIQUE INDEX IF NOT EXISTS one_live_offer_per_order ON offers (order_id) WHERE status IN ('PENDING','ACCEPTED');
CREATE INDEX IF NOT EXISTS offers_by_rider ON offers (rider_id) WHERE status='PENDING';
CREATE TABLE IF NOT EXISTS payment_events (
  id text PRIMARY KEY, order_id uuid NOT NULL, received_at timestamptz NOT NULL DEFAULT now()
);`;

async function tx(fn) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const out = await fn(c);
    await c.query('COMMIT');
    return out;
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    c.release();
  }
}

async function migrate() {
  // Advisory lock so several instances can boot at once.
  await tx(async (c) => {
    await c.query('SELECT pg_advisory_xact_lock(727272)');
    await c.query(schema);
  });
}
module.exports = { pool, tx, migrate };
