import { Router } from 'express';
import {
  getAlertById,
  getAlertSummary,
  getDailyEventCounts,
  listAlerts,
  streamAlertImage,
  streamAlertVideo,
} from '../controllers/alert.controller.js';
import { requireAuth, requireRole } from '../middlewares/auth.middleware.js';

const router = Router();

router.use(requireAuth, requireRole('SUPER_ADMIN', 'ADMIN', 'USER'));

router.get('/', listAlerts);
router.get('/summary', getAlertSummary);
router.get('/daily-counts', getDailyEventCounts);
router.get('/:id', getAlertById);
router.get('/:id/image', streamAlertImage);
router.get('/:id/video', streamAlertVideo);

export default router;
