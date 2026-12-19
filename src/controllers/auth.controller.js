import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';
import { prisma } from '../config/prisma.js';

const cookieOptions = () => ({
  httpOnly: true,
  sameSite: 'lax',
  secure: env.isProduction,
  path: '/',
});

const formatUser = (user, { includeNotifications = false } = {}) => {
  const payload = {
    id: user.id,
    name: user.name,
    username: user.username,
    role: user.role,
    orgId: user.orgId,
  };

  if (user.role === 'USER') {
    payload.org = user.org
      ? { id: user.org.id, name: user.org.name }
      : null;
  }

  if (user.role === 'ADMIN') {
    payload.orgs = (user.adminOrgs ?? [])
      .map((entry) => entry.org)
      .filter(Boolean)
      .map((org) => ({
        id: org.id,
        name: org.name,
        isActive: Boolean(org.isActive),
      }));
  }

  if (includeNotifications) {
    payload.emails = user.emails ?? [];
    payload.mobile = user.mobile ?? null;
    payload.emailNotificationEnabled = Boolean(user.emailNotificationEnabled);
    payload.smsNotificationEnabled = Boolean(user.smsNotificationEnabled);
  }

  return payload;
};

export const login = async (req, res, next) => {
  try {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return res.status(400).json({
        success: false,
        message: 'Username and password must be strings.',
      });
    }

    const { username, password } = body;
    if (
      typeof username !== 'string' ||
      typeof password !== 'string' ||
      username.trim() === '' ||
      password === ''
    ) {
      return res.status(400).json({
        success: false,
        message: 'Username and password are required.',
      });
    }

    const normalizedUsername = username.trim().toLowerCase();

    const user = await prisma.user.findUnique({
      where: { username: normalizedUsername },
      select: {
        id: true,
        name: true,
        username: true,
        password: true,
        role: true,
        orgId: true,
        isActive: true,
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

    // Return identical 401 message for unknown username and wrong password.
    if (!user || user.password !== password) {
      return res.status(401).json({
        success: false,
        message: 'Invalid username or password.',
      });
    }

    // Check active status only after password matches to avoid leaking account state.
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

    await prisma.user.update({
      where: { id: user.id },
      data: { lastLoginAt: new Date() },
    });

    const token = jwt.sign({ userId: user.id }, env.jwtSecret, {
      algorithm: 'HS256',
      expiresIn: env.jwtExpiresIn,
    });

    res.cookie(env.cookieName, token, {
      ...cookieOptions(),
      maxAge: env.cookieMaxAgeMs,
    });

    return res.status(200).json({
      success: true,
      data: formatUser(user),
    });
  } catch (err) {
    return next(err);
  }
};

export const logout = (req, res) => {
  res.clearCookie(env.cookieName, cookieOptions());
  return res.status(200).json({
    success: true,
    data: { message: 'Logged out successfully.' },
  });
};

export const me = (req, res) => {
  return res.status(200).json({
    success: true,
    data: formatUser(req.user, { includeNotifications: true }),
  });
};

export const changePassword = async (req, res, next) => {
  try {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return res.status(400).json({
        success: false,
        message: 'Request body must be a JSON object.',
      });
    }

    const { currentPassword, newPassword } = body;
    if (typeof currentPassword !== 'string' || currentPassword.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'Current password is required.',
      });
    }

    if (typeof newPassword !== 'string' || newPassword.length < 6 || newPassword.length > 64) {
      return res.status(400).json({
        success: false,
        message: 'New password must be a string between 6 and 64 characters.',
      });
    }

    const user = await prisma.user.findUnique({
      where: { id: req.user.id },
      select: { id: true, password: true },
    });

    if (!user) {
      return res.status(401).json({
        success: false,
        message: 'Invalid or expired token.',
      });
    }

    if (user.password !== currentPassword) {
      return res.status(400).json({
        success: false,
        message: 'Current password is incorrect.',
      });
    }

    if (newPassword === currentPassword) {
      return res.status(400).json({
        success: false,
        message: 'New password must be different from current password.',
      });
    }

    await prisma.user.update({
      where: { id: req.user.id },
      data: {
        password: newPassword,
        passwordChangedAt: new Date(),
        passwordChangedById: req.user.id,
      },
    });

    const token = jwt.sign({ userId: req.user.id }, env.jwtSecret, {
      algorithm: 'HS256',
      expiresIn: env.jwtExpiresIn,
    });

    res.cookie(env.cookieName, token, {
      ...cookieOptions(),
      maxAge: env.cookieMaxAgeMs,
    });

    return res.status(200).json({
      success: true,
      data: { message: 'Password changed successfully.' },
    });
  } catch (err) {
    return next(err);
  }
};
