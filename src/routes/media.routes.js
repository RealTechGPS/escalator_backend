import { Router } from 'express';
import {
  listMediaDevices,
  listMediaFiles,
  streamMediaFile,
} from '../controllers/media.controller.js';
import { requireAuth, requireRole } from '../middlewares/auth.middleware.js';

const router = Router();

router.use(requireAuth, requireRole('SUPER_ADMIN', 'ADMIN', 'USER'));

router.get('/devices', listMediaDevices);
router.get('/devices/:deviceId/files', listMediaFiles);
router.get('/devices/:deviceId/files/:kind/:name', streamMediaFile);

export default router;
