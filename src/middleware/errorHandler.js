const env = require('../config/env');

// eslint-disable-next-line no-unused-vars
const errorHandler = (err, req, res, next) => {
  const statusCode = err.statusCode || err.status || 500;
  const message = statusCode >= 500 && env.isProduction
    ? 'Internal server error'
    : err.message || 'Internal server error';

  const payload = {
    success: false,
    message,
  };

  if (!env.isProduction && err.stack) {
    payload.stack = err.stack;
  }

  res.status(statusCode).json(payload);
};

module.exports = errorHandler;
