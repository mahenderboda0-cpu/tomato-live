const app = require('./app');
const config = require('./config');
const { migrate, pool } = require('./db');
const { ensureAdmin } = require('./auth');
const dispatch = require('./dispatch');
const events = require('./events');
const { redis } = require('./redis');

async function start(port = config.port) {
  await migrate();
  await ensureAdmin();
  await events.start();
  await dispatch.start();
  const server = app.listen(port);
  await new Promise((r) => server.once('listening', r));
  const stop = async () => {
    server.closeAllConnections();
    server.close();
    await dispatch.stop();
    await events.stop();
    await redis.quit();
    await pool.end();
  };
  return { server, stop };
}

if (require.main === module) {
  start().then(({ stop }) => {
    console.log(`listening on ${config.port}`);
    for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => stop().then(() => process.exit(0)));
  }).catch((e) => { console.error(e); process.exit(1); });
}
module.exports = { start };
