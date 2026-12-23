const e = process.env;
const num = (k, d) => Number(e[k] ?? d);
if (e.NODE_ENV === 'production' && !e.JWT_SECRET) throw new Error('JWT_SECRET is required in production');
module.exports = {
  port: num('PORT', 3000),
  databaseUrl: e.DATABASE_URL || 'postgres://tomato:tomato@localhost:5432/tomato',
  redisUrl: e.REDIS_URL || 'redis://localhost:6379',
  jwtSecret: e.JWT_SECRET || 'dev-only-secret',
  webhookSecret: e.WEBHOOK_SECRET || 'whsec_aiopen_r2_test',
  evalHooks: e.ENABLE_EVAL_HOOKS === 'true',
  offerTtlMs: num('OFFER_TTL_MS', 30000),
  offlineAfterMs: num('OFFLINE_AFTER_MS', 60000),
  radiusKm: num('DISPATCH_RADIUS_KM', 5),
  speedKmh: num('RIDER_SPEED_KMH', 20),
  workerConcurrency: num('WORKER_CONCURRENCY', 20),
  adminEmail: e.ADMIN_EMAIL,
  adminPassword: e.ADMIN_PASSWORD,
  anthropicKey: e.ANTHROPIC_API_KEY,
  llmModel: e.LLM_MODEL || 'claude-haiku-5-5',
};
