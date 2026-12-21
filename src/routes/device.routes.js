import { Router } from 'express';
import {
  assignDevice,
  createDevice,
  getDeviceById,
  getDeviceHealthAnalytics,
  listDevices,
  reassignDevice,
  returnDevice,
  returnDevices,
  updateDevice,
  updateDeviceStatus,
} from '../controllers/device.controller.js';
import {
  createDeviceCommand,
  getDeviceCommandByRequestId,
  listDeviceCommands,
} from '../controllers/deviceCommand.controller.js';
import { requireAuth, requireRole } from '../middlewares/auth.middleware.js';

const router = Router();

router.use(requireAuth);

router.get('/', requireRole('SUPER_ADMIN', 'ADMIN', 'USER'), listDevices);
router.get('/health-analytics', requireRole('SUPER_ADMIN', 'ADMIN', 'USER'), getDeviceHealthAnalytics);
router.post('/return', requireRole('SUPER_ADMIN'), returnDevices);
router.post('/', requireRole('SUPER_ADMIN'), createDevice);

router.get('/:id', requireRole('SUPER_ADMIN', 'ADMIN', 'USER'), getDeviceById);
router.patch('/:id', requireRole('SUPER_ADMIN'), updateDevice);
router.post('/:id/assign', requireRole('SUPER_ADMIN'), assignDevice);
router.post('/:id/reassign', requireRole('SUPER_ADMIN'), reassignDevice);
router.post('/:id/return', requireRole('SUPER_ADMIN'), returnDevice);
router.patch('/:id/status', requireRole('SUPER_ADMIN'), updateDeviceStatus);
router.post('/:id/commands', requireRole('SUPER_ADMIN'), createDeviceCommand);
router.get('/:id/commands', requireRole('SUPER_ADMIN'), listDeviceCommands);
router.get('/:id/commands/:requestId', requireRole('SUPER_ADMIN'), getDeviceCommandByRequestId);

export default router;
