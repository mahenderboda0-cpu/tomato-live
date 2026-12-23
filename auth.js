const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { z } = require('zod');
const config = require('./config');
const { pool } = require('./db');
const { AppError, parse } = require('./errors');

const sign = (a) => jwt.sign({ sub: a.id, role: a.role }, config.jwtSecret, { expiresIn: '12h' });

function hashPassword(pw, salt = crypto.randomBytes(16).toString('hex')) {
  return `${salt}:${crypto.scryptSync(pw, salt, 32).toString('hex')}`;
}
function checkPassword(pw, stored) {
  if (!stored) return false;
  return crypto.timingSafeEqual(Buffer.from(hashPassword(pw, stored.split(':')[0])), Buffer.from(stored));
}

const auth = (...roles) => (req, res, next) => {
  const header = req.get('authorization') || '';
  // EventSource cannot set headers, so SSE may pass ?token=
  const token = header.startsWith('Bearer ') ? header.slice(7) : req.query.token;
  try {
    const p = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] });
    req.user = { id: p.sub, role: p.role };
  } catch {
    return next(new AppError(401, 'UNAUTHORIZED', 'Missing or invalid token'));
  }
  if (roles.length && !roles.includes(req.user.role)) return next(new AppError(403, 'FORBIDDEN', 'Not allowed for your role'));
  next();
};

const creds = z.object({ email: z.string().email().toLowerCase(), password: z.string().min(8).max(200) });

async function register(req, res) {
  const body = parse(creds.extend({
    role: z.enum(['customer', 'restaurant', 'rider']),
    lat: z.number().min(-85).max(85).optional(),
    lng: z.number().min(-180).max(180).optional(),
  }), req.body);
  const r = await pool.query(
    `INSERT INTO actors (role,email,password_hash,lat,lng) VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (email) DO NOTHING RETURNING id, role`,
    [body.role, body.email, hashPassword(body.password), body.lat, body.lng]);
  if (!r.rows[0]) throw new AppError(409, 'EMAIL_TAKEN', 'Email already registered');
  res.status(201).json({ id: r.rows[0].id, role: r.rows[0].role, token: sign(r.rows[0]) });
}

async function login(req, res) {
  const body = parse(creds, req.body);
  const { rows: [a] } = await pool.query('SELECT * FROM actors WHERE email=$1', [body.email]);
  if (!a || !checkPassword(body.password, a.password_hash)) throw new AppError(401, 'UNAUTHORIZED', 'Wrong email or password');
  res.json({ id: a.id, role: a.role, token: sign(a) });
}

async function ensureAdmin() {
  if (!config.adminEmail || !config.adminPassword) return;
  await pool.query(`INSERT INTO actors (role,email,password_hash) VALUES ('admin',$1,$2) ON CONFLICT (email) DO NOTHING`,
    [config.adminEmail.toLowerCase(), hashPassword(config.adminPassword)]);
}
module.exports = { auth, sign, register, login, ensureAdmin };
