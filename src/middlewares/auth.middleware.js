import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';
import { prisma } from '../config/prisma.js';

export const requireAuth = async (req, res, next) => {
  try {
    const token = req.cookies?.[env.cookieName];
    if (!token) {
      return res.status(401).json({
        success: false,
        message: 'Authentication required.',
      });
    }

    let decoded;
    try {
      decoded = jwt.verify(token, env.jwtSecret, { algorithms: ['HS256'] });
    } catch {
      return res.status(401).json({
        success: false,
        message: 'Invalid or expired token.',
      });
    }

    if (
      !decoded ||
      typeof decoded.userId !== 'number' ||
      !Number.isInteger(decoded.userId) ||
      decoded.userId <= 0 ||
      decoded.userId > 2147483647
    ) {
      return res.status(401).json({
        success: false,
        message: 'Invalid or expired token.',
      });
    }

    const user = await prisma.user.findUnique({
      where: { id: decoded.userId },
      select: {
        id: true,
        name: true,
        username: true,
        role: true,
        orgId: true,
        isActive: true,
        passwordChangedAt: true,
        emails: true,
        mobile: true,
        emailNotificationEnabled: true,
        smsNotificationEnabled: true,
        org: {
          select: {
            id: true,
            name: true,
            isActive: true,
          },
        },
        adminOrgs: {
          orderBy: { org: { name: 'asc' } },
          select: {
            org: {
              select: {
                id: true,
                name: true,
                isActive: true,
              },
            },
          },
        },
      },
    });

    if (!user) {
      return res.status(401).json({
        success: false,
        message: 'Invalid or expired token.',
      });
    }

    if (!user.isActive) {
      return res.status(403).json({
        success: false,
        message: 'Account is inactive.',
      });
    }

    if (user.role === 'USER' && (!user.org || !user.org.isActive)) {
      return res.status(403).json({
        success: false,
        message: 'Organization is inactive or missing.',
      });
    }

    // JWT iat is in integer seconds; reject tokens issued before passwordChangedAt.
    if (user.passwordChangedAt) {
      const changedAtSeconds = Math.floor(user.passwordChangedAt.getTime() / 1000);
      if (typeof decoded.iat !== 'number' || decoded.iat < changedAtSeconds) {
        return res.status(401).json({
          success: false,
          message: 'Session invalidated by password change.',
        });
      }
    }

    req.user = user;
    return next();
  } catch (err) {
    return next(err);
  }
};

export const requireRole = (...roles) => (req, res, next) => {
  if (!req.user || !roles.includes(req.user.role)) {
    return res.status(403).json({
      success: false,
      message: 'Forbidden.',
    });
  }

  return next();
};
