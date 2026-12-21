import { Router } from 'express';
import { prisma } from '../config/prisma.js';
import alertRoutes from './alert.routes.js';
import authRoutes from './auth.routes.js';
import deviceRoutes from './device.routes.js';
import mediaRoutes from './media.routes.js';
import organizationRoutes from './organization.routes.js';
import placeRoutes from './place.routes.js';
import { adminRoutes, superAdminRoutes, userRoutes } from './user.routes.js';

const router = Router();

router.get('/health', async (req, res) => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    return res.status(200).json({
      success: true,
      data: {
        status: 'ok',
        database: 'up',
        uptimeSeconds: Math.floor(process.uptime()),
        timestamp: new Date().toISOString(),
      },
    });
  } catch {
    return res.status(503).json({
      success: false,
      message: 'Database unavailable.',
    });
  }
});

router.use('/alerts', alertRoutes);
router.use('/auth', authRoutes);
router.use('/devices', deviceRoutes);
router.use('/media', mediaRoutes);
router.use('/organizations', organizationRoutes);
router.use('/places', placeRoutes);
router.use('/super-admins', superAdminRoutes);
router.use('/admins', adminRoutes);
router.use('/users', userRoutes);

export default router;
