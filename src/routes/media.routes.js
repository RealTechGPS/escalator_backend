import { Router } from 'express';
import {
  listMediaDevices,
  listMediaFiles,
} from '../controllers/media.controller.js';
import { requireAuth, requireRole } from '../middlewares/auth.middleware.js';

const router = Router();

router.use(requireAuth, requireRole('SUPER_ADMIN', 'ADMIN', 'USER'));

router.get('/devices', listMediaDevices);
router.get('/devices/:deviceId/files', listMediaFiles);

export default router;
