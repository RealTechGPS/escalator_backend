import { Router } from 'express';
import {
  getAlertById,
  getAlertSummary,
  getDailyEventCounts,
  listAlerts,
} from '../controllers/alert.controller.js';
import { requireAuth, requireRole } from '../middlewares/auth.middleware.js';

const router = Router();

router.use(requireAuth, requireRole('SUPER_ADMIN', 'ADMIN', 'USER'));

router.get('/', listAlerts);
router.get('/summary', getAlertSummary);
router.get('/daily-counts', getDailyEventCounts);
router.get('/:id', getAlertById);

export default router;
