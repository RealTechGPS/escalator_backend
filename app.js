const express = require('express');
const helmet = require('helmet');
const apiRateLimiter = require('./src/middleware/rateLimiter');
const notFound = require('./src/middleware/notFound');
const errorHandler = require('./src/middleware/errorHandler');
const routes = require('./src/routes');

const app = express();

app.use(helmet());
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true }));
app.use('/api', apiRateLimiter, routes);

app.use(notFound);
app.use(errorHandler);

module.exports = app;
