const express = require('express');
const healthController = require('../../controllers/common/health.controller');

const router = express.Router();

router.get('/', healthController.checkHealth);

module.exports = router;
