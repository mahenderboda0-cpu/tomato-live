const s = { type: 'string' };
const n = { type: 'number' };
const obj = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required });
const point = obj({ lat: n, lng: n });
const id = (name) => ({ name, in: 'path', required: true, schema: s });
const op = (summary, { body, params = [], open, ok = '200' } = {}) => ({
  summary,
  parameters: params,
  ...(open && { security: [] }),
  ...(body && { requestBody: { required: true, content: { 'application/json': { schema: body } } } }),
  responses: { [ok]: { description: 'Success' }, default: { description: 'Error: {error:{code,message,details}}' } },
});
const header = (name) => ({ name, in: 'header', required: true, schema: s });

module.exports = {
  openapi: '3.0.3',
  info: { title: 'Tomato Live', version: '1.0.0' },
  components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } },
  security: [{ bearer: [] }],
  paths: {
    '/api/auth/register': { post: op('Register', { open: true, ok: '201', body: obj({ email: s, password: s, role: s, lat: n, lng: n }, ['email', 'password', 'role']) }) },
    '/api/auth/login': { post: op('Log in', { open: true, body: obj({ email: s, password: s }) }) },
    '/api/orders': { post: op('Create order (customer)', { ok: '201', params: [header('Idempotency-Key')], body: obj({ restaurant_id: s, items: { type: 'array', items: obj({ name: s, qty: n, price: n }, []) }, total: n, delivery_location: point }, ['restaurant_id']) }) },
    '/api/orders/{id}': { get: op('Get order', { params: [id('id')] }) },
    '/api/orders/{id}/status': { post: op('Change status', { params: [id('id')], body: obj({ status: { type: 'string', enum: ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] } }) }) },
    '/api/orders/{id}/track': { get: op('Live tracking (Server-Sent Events; ?token= also accepted)', { params: [id('id')] }) },
    '/api/riders/{id}/location': { post: op('Location ping', { params: [id('id')], body: point }) },
    '/api/riders/{id}/offers': { get: op('Pending offers', { params: [id('id')] }) },
    '/api/riders/{id}/offers/{offerId}/accept': { post: op('Accept offer', { params: [id('id'), id('offerId')] }) },
    '/api/payments/webhook': { post: op('Signed payment webhook', { open: true, params: [header('X-Signature')], body: obj({ id: s, type: s, data: obj({ order_id: s, amount: n }) }) }) },
    '/api/support/ask': { post: op('AI support', { body: obj({ order_id: s, question: s }) }) },
    '/api/admin/delays': { get: op('Delay reasons for ops (admin)') },
    '/api/eval/actors': { post: op('Test actors (only when ENABLE_EVAL_HOOKS=true)', { open: true, body: obj({ riders: n, restaurants: n, customers: n, near: point, rider_capacity: n }, ['near']) }) },
  },
};
