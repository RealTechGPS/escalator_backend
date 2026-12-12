import { Router } from 'express';
import {
  assignDevice,
  createDevice,
  getDeviceById,
  listDevices,
  reassignDevice,
  returnDevice,
  returnDevices,
  updateDevice,
  updateDeviceStatus,
} from '../controllers/device.controller.js';
import { requireAuth, requireRole } from '../middlewares/auth.middleware.js';

const router = Router();

router.use(requireAuth);

router.get('/', requireRole('SUPER_ADMIN', 'ADMIN'), listDevices);
router.post('/return', requireRole('SUPER_ADMIN'), returnDevices);
router.post('/', requireRole('SUPER_ADMIN'), createDevice);

router.get('/:id', requireRole('SUPER_ADMIN', 'ADMIN'), getDeviceById);
router.patch('/:id', requireRole('SUPER_ADMIN'), updateDevice);
router.post('/:id/assign', requireRole('SUPER_ADMIN'), assignDevice);
router.post('/:id/reassign', requireRole('SUPER_ADMIN'), reassignDevice);
router.post('/:id/return', requireRole('SUPER_ADMIN'), returnDevice);
router.patch('/:id/status', requireRole('SUPER_ADMIN'), updateDeviceStatus);

export default router;
