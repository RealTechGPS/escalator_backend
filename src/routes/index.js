const express = require('express');
const healthRoutes = require('./common/health.routes');

const router = express.Router();

router.use('/health', healthRoutes);

module.exports = router;
