const { pool } = require('./db');
const geo = require('./geo');
const config = require('./config');
const PREP_MIN = 15;

/** Straight-line estimate, padded 1.3x for roads. Returns minutes, or null when finished. */
async function eta(order, riderPos) {
  if (['DELIVERED', 'CANCELLED'].includes(order.status)) return null;
  const { rows: [r] } = await pool.query('SELECT lat,lng FROM actors WHERE id=$1', [order.restaurant_id]);
  const drop = { lat: order.lat, lng: order.lng };
  const travel = (a, b) => (a?.lat != null && b?.lat != null ? (geo.distanceKm(a, b) * 1.3 * 60) / config.speedKmh : 10);
  const pos = riderPos || (order.rider_id ? await geo.position(order.rider_id) : null);
  if (order.status === 'PICKED_UP') return Math.max(1, Math.ceil(travel(pos, drop)));
  const prepLeft = order.status === 'READY' ? 0
    : Math.max(0, PREP_MIN - (Date.now() - new Date(order.accepted_at || Date.now())) / 60000);
  const toShop = pos ? travel(pos, r) : 8;
  return Math.max(1, Math.ceil(Math.max(prepLeft, toShop) + travel(r, drop)));
}
module.exports = { eta };
