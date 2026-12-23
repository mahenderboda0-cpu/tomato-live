# Tomato Live

Order dispatch and live tracking backend. Node.js, Express, PostgreSQL, Redis (GEO, pub/sub, BullMQ queue).

## Run

With Docker:

    docker compose up --build

Without Docker (Node 20+, PostgreSQL 13+, Redis 6.2+): set the variables in `.env.example` in your shell (the app does not load `.env` files itself), then:

    npm install
    npm start

API docs: http://localhost:3000/docs

    npm test                                     # needs PostgreSQL and Redis
    ORDERS=200 RIDERS=100 npm run simulate       # needs a running server with ENABLE_EVAL_HOOKS=true

## Deploy

Render: New > Blueprint, pick this repo (`render.yaml` creates the app, PostgreSQL and Redis). Leave `ANTHROPIC_API_KEY` empty to use template answers.

Elsewhere: One container (`Dockerfile`) plus managed PostgreSQL and Redis. Set `DATABASE_URL`, `REDIS_URL`, `JWT_SECRET`,
`WEBHOOK_SECRET=whsec_aiopen_r2_test`, `ENABLE_EVAL_HOOKS=true` and `NODE_ENV=production`.
Use a Redis with eviction policy `noeviction`, which BullMQ requires.

## Modules

| File | Job |
|---|---|
| app.js | Routes, SSE gateway, rate limits |
| auth.js | JWT, roles, password hashing |
| orders.js | State machine, idempotent creation |
| dispatch.js | Queue worker, offers, accept, timeouts |
| geo.js | Rider locations and offline detection |
| payments.js | Signed webhook |
| support.js | Grounded support answers, delay reasons |

## Request bodies (the brief does not define these)

- `POST /api/orders`: `{"restaurant_id", "total"?, "items"?: [{"name","qty","price"}], "delivery_location"?: {"lat","lng"}}`.
  Prices come from the client because there is no menu service. A real system must price on the server.
- `POST /api/orders/:id/status`: `{"status": "ACCEPTED"}`
- `POST /api/riders/:id/location`: `{"lat", "lng"}`
- `POST /api/support/ask`: `{"order_id", "question"}`
- Payment `amount` is in the same unit as `total`.

## Order rules

PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED. Cancel: customer while PLACED or ACCEPTED;
restaurant or admin up to READY; nobody after pickup. ACCEPTED requires a verified payment.

## Live tracking

`GET /api/orders/:id/track` is Server-Sent Events (Bearer header or `?token=`). Events: `snapshot`, `paid`,
`status`, `assigned`, `location`. Each carries status, rider location and `eta_minutes`.
ETA is straight-line distance x 1.3 at 20 km/h, plus remaining preparation time.

## AI support

One tool, `get_order`, reads the database and checks ownership. With `ANTHROPIC_API_KEY` set, the model calls it
and writes the reply; a reply that claims a later stage or unknown number is discarded. Without a key, or on any
model error, a template answers from the same facts. Delay reasons are rule-based: `GET /api/admin/delays`.

## Walkthrough questions

**How is double assignment prevented?**
1. Offering and accepting run in database transactions that lock the order row, then the rider row (`FOR UPDATE`).
2. Under the lock, the order must still be READY with no rider, and the rider must have free capacity.
3. A unique partial index allows only one PENDING or ACCEPTED offer per order.
4. A CHECK constraint keeps `active_orders <= capacity`.

So the database stays correct even with several workers or instances.

**What happens when a rider accepts after the timeout?**
The offer's `expires_at` is compared with the database clock inside the accept transaction. A late accept gets
`409 OFFER_EXPIRED`, even if the expiry job has not run yet. A delayed queue job expires the offer and dispatches to
the next rider; a 2 second sweeper recovers lost jobs.

**How do location writes scale?**
A ping touches Redis only (`GEOADD` plus a last-seen sorted set), never PostgreSQL. As an example, 5,000 riders
pinging every 5 seconds is 1,000 pings a second (not load-tested at that rate). Next steps would be splitting the
GEO key by city zone and running more stateless API instances; SSE already fans out through Redis pub/sub.

## Bonus

Rate limiting, and batching: a rider already collecting from the same restaurant gets a 0.5 km preference.
Surge-aware assignment is not implemented.

## Known limits

- Rider search uses straight-line distance, not road distance.
- A rider who goes offline after accepting keeps the order; there is no automatic reassignment.
- Delivered orders have no refund or payout flow.
