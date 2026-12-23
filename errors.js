class AppError extends Error {
  constructor(status, code, message, details) {
    super(message);
    Object.assign(this, { status, code, details });
  }
}
function parse(schema, data) {
  const r = schema.safeParse(data ?? {});
  if (r.success) return r.data;
  throw new AppError(400, 'VALIDATION_ERROR', 'Invalid input',
    r.error.issues.map((i) => ({ field: i.path.join('.'), message: i.message })));
}
// eslint-disable-next-line no-unused-vars
function handler(err, req, res, next) {
  let { status, code, message, details } = err;
  if (!(err instanceof AppError)) {
    if (err.type === 'entity.parse.failed') [status, code, message] = [400, 'BAD_JSON', 'Malformed JSON'];
    else if (err.code === '22P02') [status, code, message] = [400, 'VALIDATION_ERROR', 'Invalid id'];
    else { console.error(err); [status, code, message] = [500, 'INTERNAL', 'Something went wrong']; }
  }
  res.status(status).json({ error: { code, message, details } });
}
module.exports = { AppError, parse, handler };
