import { Router } from 'express';
import {
  createOrganization,
  getOrganizationById,
  listOrganizations,
  updateOrganizationName,
  updateOrganizationStatus,
} from '../controllers/organization.controller.js';
import { requireAuth, requireRole } from '../middlewares/auth.middleware.js';

const router = Router();

router.use(requireAuth);

router.get('/', requireRole('SUPER_ADMIN', 'ADMIN'), listOrganizations);
router.get('/:id', requireRole('SUPER_ADMIN', 'ADMIN'), getOrganizationById);
router.post('/', requireRole('SUPER_ADMIN'), createOrganization);
router.patch('/:id', requireRole('SUPER_ADMIN'), updateOrganizationName);
router.patch('/:id/status', requireRole('SUPER_ADMIN'), updateOrganizationStatus);

export default router;
