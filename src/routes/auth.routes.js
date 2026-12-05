import { Router } from 'express';
import { changePassword, login, logout, me } from '../controllers/auth.controller.js';
import { requireAuth } from '../middlewares/auth.middleware.js';

const router = Router();

router.post('/login', login);
router.post('/logout', logout);
router.get('/me', requireAuth, me);
router.patch('/password', requireAuth, changePassword);

export default router;
