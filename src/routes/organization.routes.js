import { Router } from 'express';
import {
  createOrganization,
  deleteOrganization,
  getOrganizationById,
  listOrganizations,
  updateOrganization,
  updateOrganizationStatus,
} from '../controllers/organization.controller.js';
import { requireAuth, requireRole } from '../middlewares/auth.middleware.js';

const router = Router();

router.use(requireAuth);

router.get('/', requireRole('SUPER_ADMIN', 'ADMIN'), listOrganizations);
router.get('/:id', requireRole('SUPER_ADMIN', 'ADMIN'), getOrganizationById);
router.post('/', requireRole('SUPER_ADMIN'), createOrganization);
router.patch('/:id', requireRole('SUPER_ADMIN'), updateOrganization);
router.patch('/:id/status', requireRole('SUPER_ADMIN'), updateOrganizationStatus);
router.delete('/:id', requireRole('SUPER_ADMIN'), deleteOrganization);

export default router;
