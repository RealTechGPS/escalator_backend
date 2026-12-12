import { Router } from 'express';
import { getPlaceById, listPlaces } from '../controllers/place.controller.js';
import { requireAuth, requireRole } from '../middlewares/auth.middleware.js';

const router = Router();

router.use(requireAuth, requireRole('SUPER_ADMIN', 'ADMIN'));

router.get('/', listPlaces);
router.get('/:id', getPlaceById);

export default router;
