const asyncHandler = require('../../utils/asyncHandler');
const healthService = require('../../services/health.service');

const checkHealth = asyncHandler(async (req, res) => {
  const health = await healthService.getHealthStatus();
  const statusCode = health.database === 'up' ? 200 : 503;

  res.status(statusCode).json({
    success: health.database === 'up',
    data: health,
  });
});

module.exports = {
  checkHealth,
};
