import { Prisma } from '@prisma/client';
import { prisma } from '../config/prisma.js';
import {
  checkAdminOrgAccess,
  getAdminAssignedOrgIds,
} from './organization.controller.js';

const MAX_INT4 = 2147483647;
const MAX_ACCESS_IDS = 500;
const MAX_NOTIFICATION_EMAILS = 5;
const USERNAME_REGEX = /^[a-z0-9._-]+$/;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MOBILE_ALLOWED_REGEX = /^\+?[\d\s-]+$/;

const SUPER_ADMIN_SELECT = {
  id: true,
  name: true,
  username: true,
  password: true,
  role: true,
  orgId: true,
  emails: true,
  mobile: true,
  emailNotificationEnabled: true,
  smsNotificationEnabled: true,
  isActive: true,
  lastLoginAt: true,
  createdAt: true,
  updatedAt: true,
};

const ADMIN_SELECT = {
  ...SUPER_ADMIN_SELECT,
  emails: true,
  mobile: true,
  emailNotificationEnabled: true,
  smsNotificationEnabled: true,
  adminOrgs: {
    orderBy: { orgId: 'asc' },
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
};

const USER_SELECT = {
  ...SUPER_ADMIN_SELECT,
  accessType: true,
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
};

const formatAdmin = (admin) => ({
  id: admin.id,
  name: admin.name,
  username: admin.username,
  password: admin.password,
  role: admin.role,
  orgId: admin.orgId,
  emails: admin.emails ?? [],
  mobile: admin.mobile ?? null,
  emailNotificationEnabled: Boolean(admin.emailNotificationEnabled),
  smsNotificationEnabled: Boolean(admin.smsNotificationEnabled),
  isActive: admin.isActive,
  lastLoginAt: admin.lastLoginAt,
  createdAt: admin.createdAt,
  updatedAt: admin.updatedAt,
  organizations: (admin.adminOrgs || []).map((entry) => entry.org),
});

const parsePositiveIntParam = (raw, max = MAX_INT4) => {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
    return null;
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    return null;
  }
  return value;
};

const parsePositiveIntValue = (raw, max = MAX_INT4) => {
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > max) {
    return null;
  }
  return raw;
};

const parsePlainObject = (body) =>
  Boolean(body && typeof body === 'object' && !Array.isArray(body));

const parseName = (raw) => {
  if (typeof raw !== 'string') {
    return { error: 'Name must be a string.' };
  }
  const trimmed = raw.trim();
  if (trimmed.length < 2 || trimmed.length > 100) {
    return { error: 'Name must be between 2 and 100 characters.' };
  }
  return { value: trimmed };
};

const parseUsername = (raw) => {
  if (typeof raw !== 'string') {
    return { error: 'Username must be a string.' };
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized.length < 3 || normalized.length > 30 || !USERNAME_REGEX.test(normalized)) {
    return {
      error: 'Username must be 3 to 30 characters using only letters, numbers, ., _, or -.',
    };
  }
  return { value: normalized };
};

// Do not trim passwords; project stores exact string between 6 and 64 characters.
const parsePassword = (raw) => {
  if (typeof raw !== 'string' || raw.length < 6 || raw.length > 64) {
    return { error: 'Password must be a string between 6 and 64 characters.' };
  }
  return { value: raw };
};

const parseAccessType = (raw, required = false) => {
  if (raw === undefined) {
    return required ? { error: 'accessType is required.' } : { value: 'SELECTED' };
  }
  if (raw !== 'ALL' && raw !== 'SELECTED') {
    return { error: 'accessType must be ALL or SELECTED.' };
  }
  return { value: raw };
};

const parseEmails = (raw) => {
  if (!Array.isArray(raw)) {
    return { error: 'emails must be an array of email addresses.' };
  }
  if (raw.length > 50) {
    return { error: `A maximum of ${MAX_NOTIFICATION_EMAILS} emails is allowed.` };
  }

  const unique = [];
  const seen = new Set();
  for (const item of raw) {
    if (typeof item !== 'string') {
      return { error: 'Each email in emails must be a string.' };
    }
    const normalized = item.trim().toLowerCase();
    if (!normalized || normalized.length > 254 || !EMAIL_REGEX.test(normalized)) {
      return { error: 'One or more email addresses are invalid.' };
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      unique.push(normalized);
    }
  }

  if (unique.length > MAX_NOTIFICATION_EMAILS) {
    return { error: `A maximum of ${MAX_NOTIFICATION_EMAILS} emails is allowed.` };
  }

  return { value: unique };
};

const parseMobile = (raw) => {
  if (raw === null) {
    return { value: null };
  }
  if (typeof raw !== 'string') {
    return { error: 'Mobile number must be a string.' };
  }
  const trimmed = raw.trim();
  if (trimmed === '') {
    return { value: null };
  }
  if (!MOBILE_ALLOWED_REGEX.test(trimmed)) {
    return { error: 'Mobile number must contain 10 to 15 digits with optional leading +.' };
  }
  const digitsOnly = trimmed.replace(/[+\s-]/g, '');
  if (digitsOnly.length < 10 || digitsOnly.length > 15) {
    return { error: 'Mobile number must contain 10 to 15 digits with optional leading +.' };
  }
  return { value: digitsOnly };
};

const parseNotificationFields = (body) => {
  const data = {};

  if (body.emails !== undefined) {
    const emailsParsed = parseEmails(body.emails);
    if (emailsParsed.error) {
      return { error: emailsParsed.error };
    }
    data.emails = emailsParsed.value;
  }

  if (body.mobile !== undefined) {
    const mobileParsed = parseMobile(body.mobile);
    if (mobileParsed.error) {
      return { error: mobileParsed.error };
    }
    data.mobile = mobileParsed.value;
  }

  if (body.emailNotificationEnabled !== undefined) {
    if (typeof body.emailNotificationEnabled !== 'boolean') {
      return { error: 'emailNotificationEnabled must be a boolean.' };
    }
    data.emailNotificationEnabled = body.emailNotificationEnabled;
  }

  if (body.smsNotificationEnabled !== undefined) {
    if (typeof body.smsNotificationEnabled !== 'boolean') {
      return { error: 'smsNotificationEnabled must be a boolean.' };
    }
    data.smsNotificationEnabled = body.smsNotificationEnabled;
  }

  return { data };
};

const validateMergedNotificationSettings = (incomingData, existing = {}) => {
  const effectiveEmails =
    incomingData.emails !== undefined ? incomingData.emails : (existing.emails ?? []);
  const effectiveMobile =
    incomingData.mobile !== undefined ? incomingData.mobile : (existing.mobile ?? null);
  const effectiveEmailEnabled =
    incomingData.emailNotificationEnabled !== undefined
      ? incomingData.emailNotificationEnabled
      : Boolean(existing.emailNotificationEnabled);
  const effectiveSmsEnabled =
    incomingData.smsNotificationEnabled !== undefined
      ? incomingData.smsNotificationEnabled
      : Boolean(existing.smsNotificationEnabled);

  if (effectiveEmailEnabled && effectiveEmails.length === 0) {
    return 'Add at least one email before enabling email notifications.';
  }
  if (effectiveSmsEnabled && !effectiveMobile) {
    return 'Add a mobile number before enabling SMS notifications.';
  }
  return null;
};

const parseOrgIds = (raw, { allowEmpty }) => {
  if (!Array.isArray(raw)) {
    return { error: 'orgIds must be an array of organization IDs.' };
  }
  const unique = [];
  const seen = new Set();

  for (const item of raw) {
    const id = parsePositiveIntValue(item);
    if (!id) {
      return { error: 'Each organization ID in orgIds must be a positive integer.' };
    }
    if (!seen.has(id)) {
      seen.add(id);
      unique.push(id);
    }
  }

  if (!allowEmpty && unique.length === 0) {
    return { error: 'At least one organization ID is required.' };
  }

  return { value: unique };
};

const escapeLikePattern = (value) => value.replace(/[\\%_]/g, '\\$&');

const parseListQuery = (query, { allowOrgId = false } = {}) => {
  const page = query.page === undefined ? 1 : parsePositiveIntParam(query.page);
  if (!page) {
    return { error: 'Invalid page query parameter.' };
  }

  const limit = query.limit === undefined ? 10 : parsePositiveIntParam(query.limit, 100);
  if (!limit) {
    return { error: 'Invalid limit query parameter (must be 1 to 100).' };
  }

  const status = query.status === undefined ? 'all' : query.status;
  if (typeof status !== 'string' || !['active', 'inactive', 'all'].includes(status)) {
    return { error: 'Invalid status query parameter (active, inactive, or all).' };
  }

  if (query.search !== undefined && typeof query.search !== 'string') {
    return { error: 'Invalid search query parameter.' };
  }
  const search = typeof query.search === 'string' ? query.search.trim() : '';

  let orgId = null;
  if (allowOrgId && query.orgId !== undefined) {
    orgId = parsePositiveIntParam(query.orgId);
    if (!orgId) {
      return { error: 'Invalid orgId query parameter.' };
    }
  }

  return { page, limit, status, search, orgId };
};

const buildUserListWhere = ({ role, status, search }) => {
  const where = { role };

  if (status === 'active') {
    where.isActive = true;
  } else if (status === 'inactive') {
    where.isActive = false;
  }

  if (search.length > 0) {
    const escaped = escapeLikePattern(search);
    where.OR = [
      { name: { contains: escaped, mode: 'insensitive' } },
      { username: { contains: escaped, mode: 'insensitive' } },
    ];
  }

  return where;
};

const isUniqueViolation = (err) => err?.code === 'P2002';

const isSerializationConflict = (err) =>
  err?.code === 'P2034' ||
  err?.cause?.code === '40001' ||
  (typeof err?.message === 'string' && err.message.includes('40001'));

const ensureUsernameAvailable = async (username, excludeId = null) => {
  const existing = await prisma.user.findUnique({
    where: { username },
    select: { id: true },
  });
  return !existing || (excludeId !== null && existing.id === excludeId);
};

// =====================================================================
// Super Admin Management (SUPER_ADMIN only)
// =====================================================================

export const listSuperAdmins = async (req, res, next) => {
  try {
    const parsed = parseListQuery(req.query);
    if (parsed.error) {
      return res.status(400).json({ success: false, message: parsed.error });
    }

    const where = buildUserListWhere({
      role: 'SUPER_ADMIN',
      status: parsed.status,
      search: parsed.search,
    });

    const [items, total] = await Promise.all([
      prisma.user.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (parsed.page - 1) * parsed.limit,
        take: parsed.limit,
        select: SUPER_ADMIN_SELECT,
      }),
      prisma.user.count({ where }),
    ]);

    return res.status(200).json({
      success: true,
      data: {
        items,
        pagination: {
          page: parsed.page,
          limit: parsed.limit,
          total,
          totalPages: total === 0 ? 0 : Math.ceil(total / parsed.limit),
        },
      },
    });
  } catch (err) {
    return next(err);
  }
};

export const getSuperAdminById = async (req, res, next) => {
  try {
    const id = parsePositiveIntParam(req.params.id);
    if (!id) {
      return res.status(400).json({ success: false, message: 'Invalid user ID.' });
    }

    const account = await prisma.user.findUnique({
      where: { id },
      select: SUPER_ADMIN_SELECT,
    });

    if (!account || account.role !== 'SUPER_ADMIN') {
      return res.status(404).json({ success: false, message: 'Super admin not found.' });
    }

    return res.status(200).json({ success: true, data: account });
  } catch (err) {
    return next(err);
  }
};

export const createSuperAdmin = async (req, res, next) => {
  try {
    if (!parsePlainObject(req.body)) {
      return res.status(400).json({ success: false, message: 'Request body must be a JSON object.' });
    }

    const nameParsed = parseName(req.body.name);
    if (nameParsed.error) {
      return res.status(400).json({ success: false, message: nameParsed.error });
    }

    const usernameParsed = parseUsername(req.body.username);
    if (usernameParsed.error) {
      return res.status(400).json({ success: false, message: usernameParsed.error });
    }

    const passwordParsed = parsePassword(req.body.password);
    if (passwordParsed.error) {
      return res.status(400).json({ success: false, message: passwordParsed.error });
    }

    const notifParsed = parseNotificationFields(req.body);
    if (notifParsed.error) {
      return res.status(400).json({ success: false, message: notifParsed.error });
    }
    const consistencyError = validateMergedNotificationSettings(notifParsed.data);
    if (consistencyError) {
      return res.status(400).json({ success: false, message: consistencyError });
    }

    const available = await ensureUsernameAvailable(usernameParsed.value);
    if (!available) {
      return res.status(409).json({ success: false, message: 'Username already taken.' });
    }

    const created = await prisma.user.create({
      data: {
        name: nameParsed.value,
        username: usernameParsed.value,
        password: passwordParsed.value,
        role: 'SUPER_ADMIN',
        orgId: null,
        createdById: req.user.id,
        emails: notifParsed.data.emails ?? [],
        mobile: notifParsed.data.mobile ?? null,
        emailNotificationEnabled: notifParsed.data.emailNotificationEnabled ?? false,
        smsNotificationEnabled: notifParsed.data.smsNotificationEnabled ?? false,
      },
      select: SUPER_ADMIN_SELECT,
    });

    return res.status(201).json({ success: true, data: created });
  } catch (err) {
    if (isUniqueViolation(err)) {
      return res.status(409).json({ success: false, message: 'Username already taken.' });
    }
    return next(err);
  }
};

export const updateSuperAdmin = async (req, res, next) => {
  try {
    const id = parsePositiveIntParam(req.params.id);
    if (!id) {
      return res.status(400).json({ success: false, message: 'Invalid user ID.' });
    }

    if (!parsePlainObject(req.body)) {
      return res.status(400).json({ success: false, message: 'Request body must be a JSON object.' });
    }

    const data = {};
    if (req.body.name !== undefined) {
      const nameParsed = parseName(req.body.name);
      if (nameParsed.error) {
        return res.status(400).json({ success: false, message: nameParsed.error });
      }
      data.name = nameParsed.value;
    }

    if (req.body.username !== undefined) {
      const usernameParsed = parseUsername(req.body.username);
      if (usernameParsed.error) {
        return res.status(400).json({ success: false, message: usernameParsed.error });
      }
      data.username = usernameParsed.value;
    }

    const notifParsed = parseNotificationFields(req.body);
    if (notifParsed.error) {
      return res.status(400).json({ success: false, message: notifParsed.error });
    }
    const hasNotifUpdates = Object.keys(notifParsed.data).length > 0;
    Object.assign(data, notifParsed.data);

    if (Object.keys(data).length === 0) {
      return res.status(400).json({
        success: false,
        message: 'At least one editable field is required.',
      });
    }

    const existing = await prisma.user.findUnique({
      where: { id },
      select: {
        id: true,
        role: true,
        emails: true,
        mobile: true,
        emailNotificationEnabled: true,
        smsNotificationEnabled: true,
      },
    });

    if (!existing || existing.role !== 'SUPER_ADMIN') {
      return res.status(404).json({ success: false, message: 'Super admin not found.' });
    }

    if (hasNotifUpdates) {
      const consistencyError = validateMergedNotificationSettings({
        emails: notifParsed.data.emails !== undefined ? notifParsed.data.emails : existing.emails,
        mobile: notifParsed.data.mobile !== undefined ? notifParsed.data.mobile : existing.mobile,
        emailNotificationEnabled:
          notifParsed.data.emailNotificationEnabled !== undefined
            ? notifParsed.data.emailNotificationEnabled
            : existing.emailNotificationEnabled,
        smsNotificationEnabled:
          notifParsed.data.smsNotificationEnabled !== undefined
            ? notifParsed.data.smsNotificationEnabled
            : existing.smsNotificationEnabled,
      });
      if (consistencyError) {
        return res.status(400).json({ success: false, message: consistencyError });
      }
    }

    if (data.username !== undefined) {
      const available = await ensureUsernameAvailable(data.username, id);
      if (!available) {
        return res.status(409).json({ success: false, message: 'Username already taken.' });
      }
    }

    const updated = await prisma.user.update({
      where: { id },
      data,
      select: SUPER_ADMIN_SELECT,
    });

    return res.status(200).json({ success: true, data: updated });
  } catch (err) {
    if (isUniqueViolation(err)) {
      return res.status(409).json({ success: false, message: 'Username already taken.' });
    }
    return next(err);
  }
};

export const updateSuperAdminStatus = async (req, res, next) => {
  try {
    const id = parsePositiveIntParam(req.params.id);
    if (!id) {
      return res.status(400).json({ success: false, message: 'Invalid user ID.' });
    }

    if (!parsePlainObject(req.body) || typeof req.body.isActive !== 'boolean') {
      return res.status(400).json({ success: false, message: 'isActive must be a boolean.' });
    }

    if (id === req.user.id && req.body.isActive === false) {
      return res.status(403).json({
        success: false,
        message: 'Cannot deactivate your own account.',
      });
    }

    // Serializable isolation prevents concurrent mutual deactivations from leaving 0 active SUPER_ADMINs.
    const outcome = await prisma.$transaction(
      async (tx) => {
        const existing = await tx.user.findUnique({
          where: { id },
          select: { id: true, role: true, isActive: true },
        });

        if (!existing || existing.role !== 'SUPER_ADMIN') {
          return { status: 404, message: 'Super admin not found.' };
        }

        if (req.body.isActive === false && existing.isActive === true) {
          const activeCount = await tx.user.count({
            where: { role: 'SUPER_ADMIN', isActive: true },
          });
          if (activeCount <= 1) {
            return {
              status: 409,
              message: 'At least one active SUPER_ADMIN must remain.',
            };
          }
        }

        const updated = await tx.user.update({
          where: { id },
          data: { isActive: req.body.isActive },
          select: SUPER_ADMIN_SELECT,
        });

        return { status: 200, data: updated };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }
    );

    if (outcome.status !== 200) {
      return res.status(outcome.status).json({
        success: false,
        message: outcome.message,
      });
    }

    return res.status(200).json({ success: true, data: outcome.data });
  } catch (err) {
    if (isSerializationConflict(err)) {
      return res.status(409).json({
        success: false,
        message: 'Conflict while updating super admin status. Please retry.',
      });
    }
    return next(err);
  }
};

export const deleteSuperAdmin = async (req, res, next) => {
  try {
    const id = parsePositiveIntParam(req.params.id);
    if (!id) {
      return res.status(400).json({ success: false, message: 'Invalid user ID.' });
    }

    if (id === req.user.id) {
      return res.status(403).json({
        success: false,
        message: 'Cannot delete your own account.',
      });
    }

    const outcome = await prisma.$transaction(
      async (tx) => {
        const existing = await tx.user.findUnique({
          where: { id },
          select: { id: true, role: true, isActive: true },
        });

        if (!existing || existing.role !== 'SUPER_ADMIN') {
          return { status: 404, message: 'Super admin not found.' };
        }

        if (existing.isActive) {
          const activeCount = await tx.user.count({
            where: { role: 'SUPER_ADMIN', isActive: true },
          });
          if (activeCount <= 1) {
            return {
              status: 409,
              message: 'At least one active SUPER_ADMIN must remain.',
            };
          }
        }

        const commandCount = await tx.deviceCommand.count({
          where: { requestedById: id },
        });
        if (commandCount > 0) {
          return {
            status: 409,
            message:
              'Cannot delete account because it has requested device commands. Deactivate it instead.',
          };
        }

        await tx.user.delete({ where: { id } });
        return { status: 200, data: { id } };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }
    );

    if (outcome.status !== 200) {
      return res.status(outcome.status).json({
        success: false,
        message: outcome.message,
      });
    }

    return res.status(200).json({ success: true, data: outcome.data });
  } catch (err) {
    if (isSerializationConflict(err)) {
      return res.status(409).json({
        success: false,
        message: 'Conflict while deleting super admin. Please retry.',
      });
    }
    return next(err);
  }
};

// =====================================================================
// Admin Management (SUPER_ADMIN only)
// =====================================================================

export const listAdmins = async (req, res, next) => {
  try {
    const parsed = parseListQuery(req.query);
    if (parsed.error) {
      return res.status(400).json({ success: false, message: parsed.error });
    }

    const where = buildUserListWhere({
      role: 'ADMIN',
      status: parsed.status,
      search: parsed.search,
    });

    const [rows, total] = await Promise.all([
      prisma.user.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (parsed.page - 1) * parsed.limit,
        take: parsed.limit,
        select: ADMIN_SELECT,
      }),
      prisma.user.count({ where }),
    ]);

    return res.status(200).json({
      success: true,
      data: {
        items: rows.map(formatAdmin),
        pagination: {
          page: parsed.page,
          limit: parsed.limit,
          total,
          totalPages: total === 0 ? 0 : Math.ceil(total / parsed.limit),
        },
      },
    });
  } catch (err) {
    return next(err);
  }
};

export const getAdminById = async (req, res, next) => {
  try {
    const id = parsePositiveIntParam(req.params.id);
    if (!id) {
      return res.status(400).json({ success: false, message: 'Invalid user ID.' });
    }

    const admin = await prisma.user.findUnique({
      where: { id },
      select: ADMIN_SELECT,
    });

    if (!admin || admin.role !== 'ADMIN') {
      return res.status(404).json({ success: false, message: 'Admin not found.' });
    }

    return res.status(200).json({ success: true, data: formatAdmin(admin) });
  } catch (err) {
    return next(err);
  }
};

export const createAdmin = async (req, res, next) => {
  try {
    if (!parsePlainObject(req.body)) {
      return res.status(400).json({ success: false, message: 'Request body must be a JSON object.' });
    }

    const nameParsed = parseName(req.body.name);
    if (nameParsed.error) {
      return res.status(400).json({ success: false, message: nameParsed.error });
    }

    const usernameParsed = parseUsername(req.body.username);
    if (usernameParsed.error) {
      return res.status(400).json({ success: false, message: usernameParsed.error });
    }

    const passwordParsed = parsePassword(req.body.password);
    if (passwordParsed.error) {
      return res.status(400).json({ success: false, message: passwordParsed.error });
    }

    const orgIdsParsed = parseOrgIds(req.body.orgIds, { allowEmpty: false });
    if (orgIdsParsed.error) {
      return res.status(400).json({ success: false, message: orgIdsParsed.error });
    }

    const notifParsed = parseNotificationFields(req.body);
    if (notifParsed.error) {
      return res.status(400).json({ success: false, message: notifParsed.error });
    }
    const consistencyError = validateMergedNotificationSettings(notifParsed.data);
    if (consistencyError) {
      return res.status(400).json({ success: false, message: consistencyError });
    }

    const orgIds = orgIdsParsed.value;
    const orgs = await prisma.organization.findMany({
      where: { id: { in: orgIds } },
      select: { id: true, isActive: true },
    });

    if (orgs.length !== orgIds.length) {
      return res.status(400).json({
        success: false,
        message: 'One or more organization IDs do not exist.',
      });
    }

    if (orgs.some((org) => !org.isActive)) {
      return res.status(400).json({
        success: false,
        message: 'Cannot assign a deactivated organization to a new admin.',
      });
    }

    const available = await ensureUsernameAvailable(usernameParsed.value);
    if (!available) {
      return res.status(409).json({ success: false, message: 'Username already taken.' });
    }

    const created = await prisma.$transaction(async (tx) => {
      const admin = await tx.user.create({
        data: {
          name: nameParsed.value,
          username: usernameParsed.value,
          password: passwordParsed.value,
          role: 'ADMIN',
          orgId: null,
          ...notifParsed.data,
          createdById: req.user.id,
        },
        select: { id: true },
      });

      await tx.adminOrg.createMany({
        data: orgIds.map((orgId) => ({
          userId: admin.id,
          orgId,
        })),
      });

      return tx.user.findUnique({
        where: { id: admin.id },
        select: ADMIN_SELECT,
      });
    });

    return res.status(201).json({ success: true, data: formatAdmin(created) });
  } catch (err) {
    if (isUniqueViolation(err)) {
      return res.status(409).json({ success: false, message: 'Username already taken.' });
    }
    return next(err);
  }
};

export const updateAdmin = async (req, res, next) => {
  try {
    const id = parsePositiveIntParam(req.params.id);
    if (!id) {
      return res.status(400).json({ success: false, message: 'Invalid user ID.' });
    }

    if (!parsePlainObject(req.body)) {
      return res.status(400).json({ success: false, message: 'Request body must be a JSON object.' });
    }

    const data = {};
    if (req.body.name !== undefined) {
      const nameParsed = parseName(req.body.name);
      if (nameParsed.error) {
        return res.status(400).json({ success: false, message: nameParsed.error });
      }
      data.name = nameParsed.value;
    }

    if (req.body.username !== undefined) {
      const usernameParsed = parseUsername(req.body.username);
      if (usernameParsed.error) {
        return res.status(400).json({ success: false, message: usernameParsed.error });
      }
      data.username = usernameParsed.value;
    }

    const notifParsed = parseNotificationFields(req.body);
    if (notifParsed.error) {
      return res.status(400).json({ success: false, message: notifParsed.error });
    }
    Object.assign(data, notifParsed.data);

    if (Object.keys(data).length === 0) {
      return res.status(400).json({
        success: false,
        message: 'At least one editable field is required.',
      });
    }

    const existing = await prisma.user.findUnique({
      where: { id },
      select: {
        id: true,
        role: true,
        emails: true,
        mobile: true,
        emailNotificationEnabled: true,
        smsNotificationEnabled: true,
      },
    });

    if (!existing || existing.role !== 'ADMIN') {
      return res.status(404).json({ success: false, message: 'Admin not found.' });
    }

    const consistencyError = validateMergedNotificationSettings(data, existing);
    if (consistencyError) {
      return res.status(400).json({ success: false, message: consistencyError });
    }

    if (data.username !== undefined) {
      const available = await ensureUsernameAvailable(data.username, id);
      if (!available) {
        return res.status(409).json({ success: false, message: 'Username already taken.' });
      }
    }

    const updated = await prisma.user.update({
      where: { id },
      data,
      select: ADMIN_SELECT,
    });

    return res.status(200).json({ success: true, data: formatAdmin(updated) });
  } catch (err) {
    if (isUniqueViolation(err)) {
      return res.status(409).json({ success: false, message: 'Username already taken.' });
    }
    return next(err);
  }
};

export const replaceAdminOrganizations = async (req, res, next) => {
  try {
    const id = parsePositiveIntParam(req.params.id);
    if (!id) {
      return res.status(400).json({ success: false, message: 'Invalid user ID.' });
    }

    if (!parsePlainObject(req.body)) {
      return res.status(400).json({ success: false, message: 'Request body must be a JSON object.' });
    }

    const orgIdsParsed = parseOrgIds(req.body.orgIds, { allowEmpty: true });
    if (orgIdsParsed.error) {
      return res.status(400).json({ success: false, message: orgIdsParsed.error });
    }
    const orgIds = orgIdsParsed.value;

    const outcome = await prisma.$transaction(async (tx) => {
      const admin = await tx.user.findUnique({
        where: { id },
        select: {
          id: true,
          role: true,
          adminOrgs: { select: { orgId: true } },
        },
      });

      if (!admin || admin.role !== 'ADMIN') {
        return { status: 404, message: 'Admin not found.' };
      }

      if (orgIds.length > 0) {
        const orgs = await tx.organization.findMany({
          where: { id: { in: orgIds } },
          select: { id: true, isActive: true },
        });

        if (orgs.length !== orgIds.length) {
          return { status: 400, message: 'One or more organization IDs do not exist.' };
        }

        // Keep already-assigned deactivated organizations; block newly assigning deactivated ones.
        const currentlyAssigned = new Set(admin.adminOrgs.map((entry) => entry.orgId));
        const hasNewInactiveOrg = orgs.some(
          (org) => !org.isActive && !currentlyAssigned.has(org.id)
        );
        if (hasNewInactiveOrg) {
          return {
            status: 400,
            message: 'Cannot newly assign a deactivated organization to an admin.',
          };
        }
      }

      await tx.adminOrg.deleteMany({ where: { userId: id } });

      if (orgIds.length > 0) {
        await tx.adminOrg.createMany({
          data: orgIds.map((orgId) => ({ userId: id, orgId })),
        });
      }

      const updated = await tx.user.findUnique({
        where: { id },
        select: ADMIN_SELECT,
      });

      return { status: 200, data: formatAdmin(updated) };
    });

    if (outcome.status !== 200) {
      return res.status(outcome.status).json({
        success: false,
        message: outcome.message,
      });
    }

    return res.status(200).json({ success: true, data: outcome.data });
  } catch (err) {
    return next(err);
  }
};

export const updateAdminStatus = async (req, res, next) => {
  try {
    const id = parsePositiveIntParam(req.params.id);
    if (!id) {
      return res.status(400).json({ success: false, message: 'Invalid user ID.' });
    }

    if (!parsePlainObject(req.body) || typeof req.body.isActive !== 'boolean') {
      return res.status(400).json({ success: false, message: 'isActive must be a boolean.' });
    }

    if (id === req.user.id && req.body.isActive === false) {
      return res.status(403).json({
        success: false,
        message: 'Cannot deactivate your own account.',
      });
    }

    const existing = await prisma.user.findUnique({
      where: { id },
      select: { id: true, role: true },
    });

    if (!existing || existing.role !== 'ADMIN') {
      return res.status(404).json({ success: false, message: 'Admin not found.' });
    }

    const updated = await prisma.user.update({
      where: { id },
      data: { isActive: req.body.isActive },
      select: ADMIN_SELECT,
    });

    return res.status(200).json({ success: true, data: formatAdmin(updated) });
  } catch (err) {
    return next(err);
  }
};

export const deleteAdmin = async (req, res, next) => {
  try {
    const id = parsePositiveIntParam(req.params.id);
    if (!id) {
      return res.status(400).json({ success: false, message: 'Invalid user ID.' });
    }

    if (id === req.user.id) {
      return res.status(403).json({
        success: false,
        message: 'Cannot delete your own account.',
      });
    }

    const existing = await prisma.user.findUnique({
      where: { id },
      select: { id: true, role: true },
    });

    if (!existing || existing.role !== 'ADMIN') {
      return res.status(404).json({ success: false, message: 'Admin not found.' });
    }

    const commandCount = await prisma.deviceCommand.count({
      where: { requestedById: id },
    });
    if (commandCount > 0) {
      return res.status(409).json({
        success: false,
        message:
          'Cannot delete account because it has requested device commands. Deactivate it instead.',
      });
    }

    await prisma.user.delete({ where: { id } });
    return res.status(200).json({ success: true, data: { id } });
  } catch (err) {
    return next(err);
  }
};

// =====================================================================
// User Management (SUPER_ADMIN and ADMIN)
// =====================================================================

export const listUsers = async (req, res, next) => {
  try {
    const parsed = parseListQuery(req.query, { allowOrgId: true });
    if (parsed.error) {
      return res.status(400).json({ success: false, message: parsed.error });
    }

    const where = buildUserListWhere({
      role: 'USER',
      status: parsed.status,
      search: parsed.search,
    });

    if (req.user.role === 'ADMIN') {
      const assignedOrgIds = await getAdminAssignedOrgIds(req.user.id);
      if (parsed.orgId !== null) {
        if (!assignedOrgIds.includes(parsed.orgId)) {
          return res.status(404).json({
            success: false,
            message: 'Organization not found.',
          });
        }
        where.orgId = parsed.orgId;
      } else if (assignedOrgIds.length === 0) {
        return res.status(200).json({
          success: true,
          data: {
            items: [],
            pagination: {
              page: parsed.page,
              limit: parsed.limit,
              total: 0,
              totalPages: 0,
            },
          },
        });
      } else {
        where.orgId = { in: assignedOrgIds };
      }
    } else if (parsed.orgId !== null) {
      where.orgId = parsed.orgId;
    }

    const [items, total] = await Promise.all([
      prisma.user.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (parsed.page - 1) * parsed.limit,
        take: parsed.limit,
        select: USER_SELECT,
      }),
      prisma.user.count({ where }),
    ]);

    const enrichedItems = await attachUserAccessDetails(prisma, items);

    return res.status(200).json({
      success: true,
      data: {
        items: enrichedItems,
        pagination: {
          page: parsed.page,
          limit: parsed.limit,
          total,
          totalPages: total === 0 ? 0 : Math.ceil(total / parsed.limit),
        },
      },
    });
  } catch (err) {
    return next(err);
  }
};

export const getUserById = async (req, res, next) => {
  try {
    const id = parsePositiveIntParam(req.params.id);
    if (!id) {
      return res.status(400).json({ success: false, message: 'Invalid user ID.' });
    }

    const user = await prisma.user.findUnique({
      where: { id },
      select: USER_SELECT,
    });

    if (!user || user.role !== 'USER') {
      return res.status(404).json({ success: false, message: 'User not found.' });
    }

    if (req.user.role === 'ADMIN') {
      const allowed = user.orgId !== null && (await checkAdminOrgAccess(req.user, user.orgId));
      if (!allowed) {
        return res.status(404).json({ success: false, message: 'User not found.' });
      }
    }

    const [enrichedUser] = await attachUserAccessDetails(prisma, [user]);
    return res.status(200).json({ success: true, data: enrichedUser });
  } catch (err) {
    return next(err);
  }
};

export const createUser = async (req, res, next) => {
  try {
    if (!parsePlainObject(req.body)) {
      return res.status(400).json({ success: false, message: 'Request body must be a JSON object.' });
    }

    const nameParsed = parseName(req.body.name);
    if (nameParsed.error) {
      return res.status(400).json({ success: false, message: nameParsed.error });
    }

    const usernameParsed = parseUsername(req.body.username);
    if (usernameParsed.error) {
      return res.status(400).json({ success: false, message: usernameParsed.error });
    }

    const passwordParsed = parsePassword(req.body.password);
    if (passwordParsed.error) {
      return res.status(400).json({ success: false, message: passwordParsed.error });
    }

    const orgId = parsePositiveIntValue(req.body.orgId);
    if (!orgId) {
      return res.status(400).json({ success: false, message: 'orgId must be a positive integer.' });
    }

    const notifParsed = parseNotificationFields(req.body);
    if (notifParsed.error) {
      return res.status(400).json({ success: false, message: notifParsed.error });
    }
    const consistencyError = validateMergedNotificationSettings(notifParsed.data);
    if (consistencyError) {
      return res.status(400).json({ success: false, message: consistencyError });
    }

    const accessTypeParsed =
      req.body.accessType !== undefined
        ? parseAccessType(req.body.accessType, true)
        : { value: 'SELECTED' };
    if (accessTypeParsed.error) {
      return res.status(400).json({ success: false, message: accessTypeParsed.error });
    }
    const nextAccessType = accessTypeParsed.value;

    let placeIds = [];
    let deviceIds = [];
    if (nextAccessType === 'SELECTED') {
      if (req.body.placeIds !== undefined) {
        const placeIdsParsed = parseAccessIdList(req.body.placeIds, 'placeIds');
        if (placeIdsParsed.error) {
          return res.status(400).json({ success: false, message: placeIdsParsed.error });
        }
        placeIds = placeIdsParsed.value;
      }
      if (req.body.deviceIds !== undefined) {
        const deviceIdsParsed = parseAccessIdList(req.body.deviceIds, 'deviceIds');
        if (deviceIdsParsed.error) {
          return res.status(400).json({ success: false, message: deviceIdsParsed.error });
        }
        deviceIds = deviceIdsParsed.value;
      }
    }

    // ADMIN checks org assignment first; any unassigned orgId (existing or not) returns 404.
    if (req.user.role === 'ADMIN') {
      const allowed = await checkAdminOrgAccess(req.user, orgId);
      if (!allowed) {
        return res.status(404).json({ success: false, message: 'Organization not found.' });
      }
    }

    const org = await prisma.organization.findUnique({
      where: { id: orgId },
      select: { id: true, isActive: true },
    });

    if (!org) {
      return res.status(400).json({ success: false, message: 'Organization does not exist.' });
    }

    if (!org.isActive) {
      return res.status(400).json({
        success: false,
        message: 'Cannot create user in a deactivated organization.',
      });
    }

    const available = await ensureUsernameAvailable(usernameParsed.value);
    if (!available) {
      return res.status(409).json({ success: false, message: 'Username already taken.' });
    }

    const createdOutcome = await prisma.$transaction(async (tx) => {
      if (nextAccessType === 'SELECTED' && (placeIds.length > 0 || deviceIds.length > 0)) {
        const accessValidation = await validateUserAccessTargets(tx, orgId, placeIds, deviceIds);
        if (accessValidation) {
          return accessValidation;
        }
      }

      const created = await tx.user.create({
        data: {
          name: nameParsed.value,
          username: usernameParsed.value,
          password: passwordParsed.value,
          role: 'USER',
          orgId,
          accessType: nextAccessType,
          ...notifParsed.data,
          createdById: req.user.id,
        },
        select: USER_SELECT,
      });

      if (nextAccessType === 'SELECTED') {
        if (placeIds.length > 0) {
          await tx.placeAccess.createMany({
            data: placeIds.map((placeId) => ({ userId: created.id, placeId })),
          });
        }
        if (deviceIds.length > 0) {
          await tx.deviceAccess.createMany({
            data: deviceIds.map((deviceId) => ({ userId: created.id, deviceId })),
          });
        }
      }

      const [enriched] = await attachUserAccessDetails(tx, [created]);
      return { status: 201, data: enriched };
    });

    if (createdOutcome.status !== 201) {
      return res.status(createdOutcome.status).json({
        success: false,
        message: createdOutcome.message,
      });
    }

    return res.status(201).json({ success: true, data: createdOutcome.data });
  } catch (err) {
    if (isUniqueViolation(err)) {
      return res.status(409).json({ success: false, message: 'Username already taken.' });
    }
    return next(err);
  }
};

export const updateUser = async (req, res, next) => {
  try {
    const id = parsePositiveIntParam(req.params.id);
    if (!id) {
      return res.status(400).json({ success: false, message: 'Invalid user ID.' });
    }

    if (!parsePlainObject(req.body)) {
      return res.status(400).json({ success: false, message: 'Request body must be a JSON object.' });
    }

    const data = {};
    if (req.body.name !== undefined) {
      const nameParsed = parseName(req.body.name);
      if (nameParsed.error) {
        return res.status(400).json({ success: false, message: nameParsed.error });
      }
      data.name = nameParsed.value;
    }

    if (req.body.username !== undefined) {
      const usernameParsed = parseUsername(req.body.username);
      if (usernameParsed.error) {
        return res.status(400).json({ success: false, message: usernameParsed.error });
      }
      data.username = usernameParsed.value;
    }

    const notifParsed = parseNotificationFields(req.body);
    if (notifParsed.error) {
      return res.status(400).json({ success: false, message: notifParsed.error });
    }
    Object.assign(data, notifParsed.data);

    if (Object.keys(data).length === 0) {
      return res.status(400).json({
        success: false,
        message: 'At least one editable field is required.',
      });
    }

    const existing = await prisma.user.findUnique({
      where: { id },
      select: {
        id: true,
        role: true,
        orgId: true,
        emails: true,
        mobile: true,
        emailNotificationEnabled: true,
        smsNotificationEnabled: true,
      },
    });

    if (!existing || existing.role !== 'USER') {
      return res.status(404).json({ success: false, message: 'User not found.' });
    }

    if (req.user.role === 'ADMIN') {
      const allowed =
        existing.orgId !== null && (await checkAdminOrgAccess(req.user, existing.orgId));
      if (!allowed) {
        return res.status(404).json({ success: false, message: 'User not found.' });
      }
    }

    const consistencyError = validateMergedNotificationSettings(data, existing);
    if (consistencyError) {
      return res.status(400).json({ success: false, message: consistencyError });
    }

    if (data.username !== undefined) {
      const available = await ensureUsernameAvailable(data.username, id);
      if (!available) {
        return res.status(409).json({ success: false, message: 'Username already taken.' });
      }
    }

    const updated = await prisma.user.update({
      where: { id },
      data,
      select: USER_SELECT,
    });

    const [enriched] = await attachUserAccessDetails(prisma, [updated]);
    return res.status(200).json({ success: true, data: enriched });
  } catch (err) {
    if (isUniqueViolation(err)) {
      return res.status(409).json({ success: false, message: 'Username already taken.' });
    }
    return next(err);
  }
};

export const updateUserStatus = async (req, res, next) => {
  try {
    const id = parsePositiveIntParam(req.params.id);
    if (!id) {
      return res.status(400).json({ success: false, message: 'Invalid user ID.' });
    }

    if (!parsePlainObject(req.body) || typeof req.body.isActive !== 'boolean') {
      return res.status(400).json({ success: false, message: 'isActive must be a boolean.' });
    }

    if (id === req.user.id && req.body.isActive === false) {
      return res.status(403).json({
        success: false,
        message: 'Cannot deactivate your own account.',
      });
    }

    const existing = await prisma.user.findUnique({
      where: { id },
      select: { id: true, role: true, orgId: true },
    });

    if (!existing || existing.role !== 'USER') {
      return res.status(404).json({ success: false, message: 'User not found.' });
    }

    if (req.user.role === 'ADMIN') {
      const allowed =
        existing.orgId !== null && (await checkAdminOrgAccess(req.user, existing.orgId));
      if (!allowed) {
        return res.status(404).json({ success: false, message: 'User not found.' });
      }
    }

    const updated = await prisma.user.update({
      where: { id },
      data: { isActive: req.body.isActive },
      select: USER_SELECT,
    });

    const [enriched] = await attachUserAccessDetails(prisma, [updated]);
    return res.status(200).json({ success: true, data: enriched });
  } catch (err) {
    return next(err);
  }
};

export const deleteUser = async (req, res, next) => {
  try {
    const id = parsePositiveIntParam(req.params.id);
    if (!id) {
      return res.status(400).json({ success: false, message: 'Invalid user ID.' });
    }

    if (id === req.user.id) {
      return res.status(403).json({
        success: false,
        message: 'Cannot delete your own account.',
      });
    }

    const existing = await prisma.user.findUnique({
      where: { id },
      select: { id: true, role: true, orgId: true },
    });

    if (!existing || existing.role !== 'USER') {
      return res.status(404).json({ success: false, message: 'User not found.' });
    }

    if (req.user.role === 'ADMIN') {
      const allowed =
        existing.orgId !== null && (await checkAdminOrgAccess(req.user, existing.orgId));
      if (!allowed) {
        return res.status(404).json({ success: false, message: 'User not found.' });
      }
    }

    const commandCount = await prisma.deviceCommand.count({
      where: { requestedById: id },
    });
    if (commandCount > 0) {
      return res.status(409).json({
        success: false,
        message:
          'Cannot delete account because it has requested device commands. Deactivate it instead.',
      });
    }

    await prisma.user.delete({ where: { id } });
    return res.status(200).json({ success: true, data: { id } });
  } catch (err) {
    return next(err);
  }
};

// =====================================================================
// Password Reset (SUPER_ADMIN and ADMIN)
// =====================================================================

export const resetUserPassword = async (req, res, next) => {
  try {
    const id = parsePositiveIntParam(req.params.id);
    if (!id) {
      return res.status(400).json({ success: false, message: 'Invalid user ID.' });
    }

    if (!parsePlainObject(req.body)) {
      return res.status(400).json({ success: false, message: 'Request body must be a JSON object.' });
    }

    const passwordParsed = parsePassword(req.body.newPassword);
    if (passwordParsed.error) {
      return res.status(400).json({ success: false, message: passwordParsed.error });
    }

    if (id === req.user.id) {
      return res.status(403).json({
        success: false,
        message: 'Cannot reset your own password. Use change password instead.',
      });
    }

    const target = await prisma.user.findUnique({
      where: { id },
      select: { id: true, role: true, orgId: true },
    });

    if (!target) {
      return res.status(404).json({ success: false, message: 'Account not found.' });
    }

    if (req.user.role === 'ADMIN') {
      const allowed =
        target.role === 'USER' &&
        target.orgId !== null &&
        (await checkAdminOrgAccess(req.user, target.orgId));
      if (!allowed) {
        return res.status(404).json({ success: false, message: 'Account not found.' });
      }
    }

    await prisma.user.update({
      where: { id },
      data: {
        password: passwordParsed.value,
        passwordChangedAt: new Date(),
        passwordChangedById: req.user.id,
      },
    });

    return res.status(200).json({
      success: true,
      data: { message: 'Password reset successfully.' },
    });
  } catch (err) {
    return next(err);
  }
};

// =====================================================================
// User Access Selection (SUPER_ADMIN and ADMIN)
// =====================================================================

const parseAccessIdList = (raw, fieldName) => {
  if (!Array.isArray(raw)) {
    return { error: `${fieldName} must be an array of IDs.` };
  }
  if (raw.length > MAX_ACCESS_IDS) {
    return { error: `A maximum of ${MAX_ACCESS_IDS} ${fieldName} is allowed.` };
  }

  const unique = [];
  const seen = new Set();
  for (const item of raw) {
    const id = parsePositiveIntValue(item);
    if (!id) {
      return { error: `Each ID in ${fieldName} must be a positive integer.` };
    }
    if (!seen.has(id)) {
      seen.add(id);
      unique.push(id);
    }
  }

  return { value: unique };
};

const validateUserAccessTargets = async (tx, orgId, placeIds, deviceIds) => {
  if (placeIds.length > 0) {
    const validPlaces = await tx.place.findMany({
      where: {
        id: { in: placeIds },
        orgId,
        isActive: true,
      },
      select: { id: true },
    });

    if (validPlaces.length !== placeIds.length) {
      return {
        status: 400,
        message: 'One or more place IDs are invalid, inactive, or do not belong to the user organization.',
      };
    }
  }

  if (deviceIds.length > 0) {
    const validDevices = await tx.device.findMany({
      where: {
        id: { in: deviceIds },
        status: 'ASSIGNED',
        assignments: {
          some: {
            returnedAt: null,
            orgId,
            place: { isActive: true },
          },
        },
      },
      select: { id: true },
    });

    if (validDevices.length !== deviceIds.length) {
      return {
        status: 400,
        message: 'One or more device IDs are invalid or not currently assigned to this organization.',
      };
    }
  }

  return null;
};

const attachUserAccessDetails = async (client, users) => {
  const selectedUsers = users.filter((u) => u.accessType === 'SELECTED' && u.orgId !== null);
  if (selectedUsers.length === 0) {
    return users.map((u) => ({
      ...u,
      accessPlaces: [],
      accessDevices: [],
    }));
  }

  const selectedIds = selectedUsers.map((u) => u.id);
  const orgByUserId = new Map(selectedUsers.map((u) => [u.id, u.orgId]));

  const [placeRows, deviceRows] = await Promise.all([
    client.placeAccess.findMany({
      where: {
        userId: { in: selectedIds },
        place: { isActive: true },
      },
      orderBy: [{ place: { name: 'asc' } }, { placeId: 'asc' }],
      select: {
        userId: true,
        place: {
          select: {
            id: true,
            name: true,
            type: true,
            orgId: true,
          },
        },
      },
    }),
    client.deviceAccess.findMany({
      where: {
        userId: { in: selectedIds },
        device: {
          status: 'ASSIGNED',
          assignments: {
            some: {
              returnedAt: null,
              place: { isActive: true },
            },
          },
        },
      },
      orderBy: [{ device: { serialNo: 'asc' } }, { deviceId: 'asc' }],
      select: {
        userId: true,
        device: {
          select: {
            id: true,
            name: true,
            serialNo: true,
            assignments: {
              where: {
                returnedAt: null,
                place: { isActive: true },
              },
              take: 1,
              select: {
                orgId: true,
                place: {
                  select: {
                    id: true,
                    name: true,
                    type: true,
                  },
                },
              },
            },
          },
        },
      },
    }),
  ]);

  const placesMap = new Map();
  for (const row of placeRows) {
    if (row.place.orgId !== orgByUserId.get(row.userId)) continue;
    const list = placesMap.get(row.userId) ?? [];
    list.push({
      id: row.place.id,
      name: row.place.name,
      type: row.place.type,
    });
    placesMap.set(row.userId, list);
  }

  const devicesMap = new Map();
  for (const row of deviceRows) {
    const activeAssignment = row.device.assignments[0];
    if (!activeAssignment || activeAssignment.orgId !== orgByUserId.get(row.userId)) continue;
    const list = devicesMap.get(row.userId) ?? [];
    list.push({
      id: row.device.id,
      name: row.device.name,
      serialNo: row.device.serialNo,
      placeId: activeAssignment.place.id,
      place: activeAssignment.place,
    });
    devicesMap.set(row.userId, list);
  }

  return users.map((u) => ({
    ...u,
    accessPlaces: u.accessType === 'SELECTED' ? (placesMap.get(u.id) ?? []) : [],
    accessDevices: u.accessType === 'SELECTED' ? (devicesMap.get(u.id) ?? []) : [],
  }));
};

const loadUserAccess = async (client, userId, accessType, orgId) => {
  if (accessType === 'ALL') {
    return {
      accessType: 'ALL',
      places: [],
      devices: [],
    };
  }

  const [placeRows, deviceRows] = await Promise.all([
    client.placeAccess.findMany({
      where: {
        userId,
        place: {
          orgId,
          isActive: true,
        },
      },
      orderBy: [{ place: { name: 'asc' } }, { placeId: 'asc' }],
      select: {
        place: {
          select: {
            id: true,
            name: true,
            type: true,
          },
        },
      },
    }),
    client.deviceAccess.findMany({
      where: {
        userId,
        device: {
          status: 'ASSIGNED',
          assignments: {
            some: {
              returnedAt: null,
              orgId,
              place: { isActive: true },
            },
          },
        },
      },
      orderBy: [{ device: { serialNo: 'asc' } }, { deviceId: 'asc' }],
      select: {
        device: {
          select: {
            id: true,
            name: true,
            serialNo: true,
            assignments: {
              where: {
                returnedAt: null,
                orgId,
                place: { isActive: true },
              },
              take: 1,
              select: {
                placeId: true,
              },
            },
          },
        },
      },
    }),
  ]);

  return {
    accessType: 'SELECTED',
    places: placeRows.map((row) => row.place),
    devices: deviceRows.map((row) => ({
      id: row.device.id,
      name: row.device.name,
      serialNo: row.device.serialNo,
      placeId: row.device.assignments[0].placeId,
    })),
  };
};

export const getUserAccess = async (req, res, next) => {
  try {
    const id = parsePositiveIntParam(req.params.id);
    if (!id) {
      return res.status(400).json({ success: false, message: 'Invalid user ID.' });
    }

    const target = await prisma.user.findUnique({
      where: { id },
      select: {
        id: true,
        role: true,
        orgId: true,
        accessType: true,
      },
    });

    if (!target) {
      return res.status(404).json({ success: false, message: 'User not found.' });
    }

    if (req.user.role === 'ADMIN') {
      const allowed =
        target.role === 'USER' &&
        target.orgId !== null &&
        (await checkAdminOrgAccess(req.user, target.orgId));
      if (!allowed) {
        return res.status(404).json({ success: false, message: 'User not found.' });
      }
    }

    if (target.role !== 'USER') {
      return res.status(400).json({
        success: false,
        message: 'Only USER accounts have access settings.',
      });
    }

    if (target.orgId === null) {
      return res.status(400).json({
        success: false,
        message: 'User does not belong to an organization.',
      });
    }

    const access = await loadUserAccess(prisma, target.id, target.accessType, target.orgId);
    return res.status(200).json({ success: true, data: access });
  } catch (err) {
    return next(err);
  }
};

export const putUserAccess = async (req, res, next) => {
  try {
    const id = parsePositiveIntParam(req.params.id);
    if (!id) {
      return res.status(400).json({ success: false, message: 'Invalid user ID.' });
    }

    if (!parsePlainObject(req.body)) {
      return res.status(400).json({ success: false, message: 'Request body must be a JSON object.' });
    }

    const accessTypeParsed = parseAccessType(req.body.accessType, true);
    if (accessTypeParsed.error) {
      return res.status(400).json({ success: false, message: accessTypeParsed.error });
    }
    const nextAccessType = accessTypeParsed.value;

    let placeIds = [];
    let deviceIds = [];
    if (nextAccessType === 'SELECTED') {
      const placeIdsParsed = parseAccessIdList(req.body.placeIds, 'placeIds');
      if (placeIdsParsed.error) {
        return res.status(400).json({ success: false, message: placeIdsParsed.error });
      }
      placeIds = placeIdsParsed.value;

      const deviceIdsParsed = parseAccessIdList(req.body.deviceIds, 'deviceIds');
      if (deviceIdsParsed.error) {
        return res.status(400).json({ success: false, message: deviceIdsParsed.error });
      }
      deviceIds = deviceIdsParsed.value;
    }

    const outcome = await prisma.$transaction(async (tx) => {
      // Serialize concurrent PUT requests for the same user row.
      await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${id} FOR UPDATE`;

      const target = await tx.user.findUnique({
        where: { id },
        select: { id: true, role: true, orgId: true },
      });

      if (!target) {
        return { status: 404, message: 'User not found.' };
      }

      if (req.user.role === 'ADMIN') {
        const allowed =
          target.role === 'USER' &&
          target.orgId !== null &&
          (await checkAdminOrgAccess(req.user, target.orgId));
        if (!allowed) {
          return { status: 404, message: 'User not found.' };
        }
      }

      if (target.role !== 'USER') {
        return {
          status: 400,
          message: 'Only USER accounts have access settings.',
        };
      }

      if (target.orgId === null) {
        return {
          status: 400,
          message: 'User does not belong to an organization.',
        };
      }

      if (nextAccessType === 'ALL') {
        await tx.placeAccess.deleteMany({ where: { userId: id } });
        await tx.deviceAccess.deleteMany({ where: { userId: id } });
        await tx.user.update({
          where: { id },
          data: { accessType: 'ALL' },
        });

        return {
          status: 200,
          data: await loadUserAccess(tx, id, 'ALL', target.orgId),
        };
      }

      const accessValidation = await validateUserAccessTargets(tx, target.orgId, placeIds, deviceIds);
      if (accessValidation) {
        return accessValidation;
      }

      await tx.placeAccess.deleteMany({ where: { userId: id } });
      await tx.deviceAccess.deleteMany({ where: { userId: id } });

      if (placeIds.length > 0) {
        await tx.placeAccess.createMany({
          data: placeIds.map((placeId) => ({ userId: id, placeId })),
        });
      }

      if (deviceIds.length > 0) {
        await tx.deviceAccess.createMany({
          data: deviceIds.map((deviceId) => ({ userId: id, deviceId })),
        });
      }

      await tx.user.update({
        where: { id },
        data: { accessType: 'SELECTED' },
      });

      return {
        status: 200,
        data: await loadUserAccess(tx, id, 'SELECTED', target.orgId),
      };
    });

    if (outcome.status !== 200) {
      return res.status(outcome.status).json({
        success: false,
        message: outcome.message,
      });
    }

    return res.status(200).json({
      success: true,
      data: outcome.data,
    });
  } catch (err) {
    return next(err);
  }
};
