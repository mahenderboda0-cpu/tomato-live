const { redis } = require('./redis');
const config = require('./config');
const GEO = 'riders:geo';
const SEEN = 'riders:seen';

async function ping(riderId, lat, lng) {
  await redis.multi().geoadd(GEO, lng, lat, riderId).zadd(SEEN, Date.now(), riderId).exec();
}
async function position(riderId) {
  const [p] = await redis.geopos(GEO, riderId);
  return p ? { lat: Number(p[1]), lng: Number(p[0]) } : null;
}
async function sweepOffline() {
  const stale = await redis.zrangebyscore(SEEN, 0, Date.now() - config.offlineAfterMs);
  if (stale.length) await redis.multi().zrem(GEO, ...stale).zrem(SEEN, ...stale).exec();
  return stale;
}
/** Online riders within the radius, nearest first. */
async function nearby(lat, lng, radiusKm = config.radiusKm) {
  await sweepOffline();
  const rows = await redis.geosearch(GEO, 'FROMLONLAT', lng, lat, 'BYRADIUS', radiusKm, 'km', 'ASC', 'WITHDIST');
  return rows.map(([id, d]) => ({ id, km: Number(d) }));
}
function distanceKm(a, b) {
  const r = (d) => (d * Math.PI) / 180;
  const h = Math.sin(r(b.lat - a.lat) / 2) ** 2 +
    Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(r(b.lng - a.lng) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
}
module.exports = { ping, position, nearby, sweepOffline, distanceKm };
