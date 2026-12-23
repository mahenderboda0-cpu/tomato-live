const { z } = require('zod');
const { pool } = require('./db');
const { parse, AppError } = require('./errors');
const { load } = require('./orders');
const { eta } = require('./eta');
const config = require('./config');

const mins = (from, to = Date.now()) => Math.round((new Date(to) - new Date(from)) / 60000);

/** Delay reason from timestamps only, so it can never be invented. */
function classify(o, offers, now = Date.now()) {
  if (o.status === 'CANCELLED') return 'CANCELLED';
  if (o.status === 'DELIVERED') return mins(o.created_at, o.delivered_at) > 45 ? 'DELIVERED_LATE' : 'NONE';
  if (o.status === 'PLACED' && !o.paid) return mins(o.created_at, now) > 5 ? 'PAYMENT_PENDING' : 'NONE';
  if (o.status === 'PLACED') return mins(o.created_at, now) > 5 ? 'RESTAURANT_SLOW_TO_ACCEPT' : 'NONE';
  if (o.status === 'ACCEPTED') return mins(o.accepted_at, now) > 20 ? 'KITCHEN_DELAY' : 'NONE';
  if (o.status === 'READY' && !o.rider_id) {
    if (offers.some((f) => f.status === 'EXPIRED')) return 'RIDERS_NOT_RESPONDING';
    return mins(o.ready_at, now) >= 1 ? 'NO_RIDER_AVAILABLE' : 'NONE';
  }
  if (o.status === 'READY') return mins(o.assigned_at, now) > 15 ? 'RIDER_SLOW_TO_PICKUP' : 'NONE';
  return mins(o.picked_up_at, now) > 30 ? 'SLOW_DELIVERY' : 'NONE';
}

/** The only tool: reads live data and enforces that the order belongs to the caller. */
async function getOrderFacts(orderId, user) {
  const o = await load(orderId, user);
  const { rows: offers } = await pool.query('SELECT status FROM offers WHERE order_id=$1', [o.id]);
  return {
    order_id: o.id, status: o.status, paid: o.paid, rider_assigned: !!o.rider_id,
    minutes_since_placed: mins(o.created_at), eta_minutes: await eta(o), delay_reason: classify(o, offers),
  };
}

const TEXT = {
  PLACED: 'has been placed and is waiting for the restaurant to accept it',
  ACCEPTED: 'is being prepared by the restaurant',
  READY: 'is ready at the restaurant',
  PICKED_UP: 'has been picked up and is on the way to you',
  DELIVERED: 'has been delivered',
  CANCELLED: 'was cancelled',
};
const WHY = {
  PAYMENT_PENDING: 'we have not received your payment confirmation',
  RESTAURANT_SLOW_TO_ACCEPT: 'the restaurant has not accepted it yet',
  KITCHEN_DELAY: 'the kitchen is taking longer than usual',
  RIDERS_NOT_RESPONDING: 'earlier rider offers timed out and we are still looking',
  NO_RIDER_AVAILABLE: 'no nearby rider is free yet',
  RIDER_SLOW_TO_PICKUP: 'the rider has not collected it yet',
  SLOW_DELIVERY: 'the trip is taking longer than expected',
  DELIVERED_LATE: 'it took longer than 45 minutes',
};
function template(f, question) {
  let a = `Your order ${TEXT[f.status]}.`;
  if (f.status === 'READY') a += f.rider_assigned ? ' A rider has been assigned.' : ' We are finding a rider.';
  if (f.eta_minutes != null) a += ` Estimated arrival is in about ${f.eta_minutes} minutes.`;
  if (WHY[f.delay_reason]) a += ` It is delayed because ${WHY[f.delay_reason]}.`;
  else if (/late|delay/i.test(question)) a += ' Our records show no delay at the moment.';
  return a;
}

const tool = {
  name: 'get_order',
  description: 'Live facts about the order the customer is asking about.',
  input_schema: { type: 'object', properties: {}, additionalProperties: false },
};
async function callModel(messages, forceTool) {
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    signal: AbortSignal.timeout(10000),
    headers: { 'content-type': 'application/json', 'x-api-key': config.anthropicKey, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({
      model: config.llmModel, max_tokens: 300, tools: [tool], messages,
      system: 'You are delivery support. Use only facts returned by get_order. Never guess a status, time or reason. Reply in two or three sentences.',
      ...(forceTool && { tool_choice: { type: 'tool', name: 'get_order' } }),
    }),
  });
  if (!r.ok) throw new Error(`LLM HTTP ${r.status}`);
  return r.json();
}
/** Rejects replies that claim a later stage than the data shows. */
function grounded(text, facts) {
  if (facts.status !== 'DELIVERED' && /(has been|was) delivered/i.test(text)) return false;
  if (!['PICKED_UP', 'DELIVERED'].includes(facts.status) && /on (the|its) way|picked up/i.test(text)) return false;
  const nums = text.replace(facts.order_id, '').match(/\d+/g) || [];
  return nums.every((n) => [facts.eta_minutes, facts.minutes_since_placed].includes(Number(n)));
}

async function ask(req, res) {
  const { order_id, question } = parse(z.object({ order_id: z.string().uuid(), question: z.string().min(1).max(500) }), req.body);
  if (req.user.role === 'rider') throw new AppError(403, 'FORBIDDEN', 'Not allowed for your role');
  const facts = await getOrderFacts(order_id, req.user);
  let answer = template(facts, question);
  let source = 'rules';
  if (config.anthropicKey) {
    try {
      const messages = [{ role: 'user', content: question }];
      const first = await callModel(messages, true);
      const use = first.content.find((b) => b.type === 'tool_use');
      messages.push({ role: 'assistant', content: first.content },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: use.id, content: JSON.stringify(facts) }] });
      const second = await callModel(messages, false);
      const text = second.content.filter((b) => b.type === 'text').map((b) => b.text).join(' ').trim();
      if (text && grounded(text, facts)) { answer = text; source = 'llm'; }
    } catch (e) {
      console.error('support LLM fallback:', e.message);
    }
  }
  res.json({ answer, source, facts, tool_calls: [{ name: 'get_order', order_id }] });
}

async function delays(req, res) {
  const { rows } = await pool.query(
    `SELECT o.*, COALESCE((SELECT json_agg(json_build_object('status', f.status)) FROM offers f WHERE f.order_id=o.id), '[]') AS offers
     FROM orders o WHERE status NOT IN ('DELIVERED','CANCELLED') ORDER BY created_at LIMIT 1000`);
  const delayed = rows.map((o) => ({ order_id: o.id, status: o.status, reason: classify(o, o.offers) })).filter((d) => d.reason !== 'NONE');
  res.json({ delayed });
}
module.exports = { ask, delays, classify, grounded, template };
