/**
 * Validates req.body, req.query, and/or req.params against Zod schemas.
 * Expects an object with optional { body, query, params } schema keys.
 */
const validate = (schemas = {}) => (req, res, next) => {
  const targets = ['params', 'query', 'body'];
  const errors = [];

  for (const target of targets) {
    const schema = schemas[target];
    if (!schema) continue;

    const result = schema.safeParse(req[target]);
    if (!result.success) {
      for (const issue of result.error.issues) {
        errors.push({
          location: target,
          path: issue.path.join('.'),
          message: issue.message,
        });
      }
      continue;
    }

    req[target] = result.data;
  }

  if (errors.length > 0) {
    return res.status(400).json({
      success: false,
      message: 'Validation failed',
      errors,
    });
  }

  return next();
};

module.exports = validate;
