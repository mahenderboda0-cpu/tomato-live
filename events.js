const { redis, make } = require('./redis');
const listeners = new Map(); // orderId -> Set<fn>
let sub;

async function start() {
  sub = make();
  await sub.psubscribe('order:*');
  sub.on('pmessage', (_p, channel, msg) => {
    for (const fn of listeners.get(channel.slice(6)) || []) fn(JSON.parse(msg));
  });
}
function subscribe(orderId, fn) {
  if (!listeners.has(orderId)) listeners.set(orderId, new Set());
  listeners.get(orderId).add(fn);
  return () => {
    const set = listeners.get(orderId);
    set?.delete(fn);
    if (set && !set.size) listeners.delete(orderId);
  };
}
const publish = (orderId, event) => redis.publish(`order:${orderId}`, JSON.stringify(event));
const stop = () => sub?.quit();
module.exports = { start, stop, subscribe, publish };
