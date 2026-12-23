const Redis = require('ioredis');
const config = require('./config');
const make = () => new Redis(config.redisUrl, { maxRetriesPerRequest: null });
module.exports = { redis: make(), make };
