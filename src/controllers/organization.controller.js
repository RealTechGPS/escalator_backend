import { prisma } from '../config/prisma.js';

const MAX_INT4 = 2147483647;

const ORG_SELECT = {
  id: true,
  name: true,
  isActive: true,
  createdAt: true,
  updatedAt: true,
};

const parsePositiveInt = (raw, max = MAX_INT4) => {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
    return null;
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    return null;
  }
  return value;
};

const parseName = (body) => {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'Request body must be a JSON object.' };
  }
  if (typeof body.name !== 'string') {
    return { error: 'Organization name must be a string.' };
  }
  const trimmed = body.name.trim();
  if (trimmed.length < 2 || trimmed.length > 100) {
    return { error: 'Organization name must be between 2 and 100 characters.' };
  }
  return { value: trimmed };
};

// Escape LIKE wildcards (\, %, _) so PostgreSQL ILIKE matches literal characters.
const escapeLikePattern = (value) => value.replace(/[\\%_]/g, '\\$&');

const findDuplicateOrgByName = async (name, excludeId = null) => {
  const rows = excludeId === null
    ? await prisma.$queryRaw`
        SELECT "id" FROM "Organization"
        WHERE LOWER("name") = LOWER(${name})
        LIMIT 1
      `
    : await prisma.$queryRaw`
        SELECT "id" FROM "Organization"
        WHERE LOWER("name") = LOWER(${name}) AND "id" <> ${excludeId}
        LIMIT 1
      `;
  return rows.length > 0;
};

// Reusable ADMIN scope helpers for organization and user management modules.
export const getAdminAssignedOrgIds = async (adminUserId) => {
  const rows = await prisma.adminOrg.findMany({
    where: { userId: adminUserId },
    select: { orgId: true },
  });
  return rows.map((row) => row.orgId);
};

export const checkAdminOrgAccess = async (user, orgId) => {
  if (user.role === 'SUPER_ADMIN') {
    return true;
  }
  if (user.role !== 'ADMIN') {
    return false;
  }
  const link = await prisma.adminOrg.findUnique({
    where: { userId_orgId: { userId: user.id, orgId } },
    select: { orgId: true },
  });
  return Boolean(link);
};

export const listOrganizations = async (req, res, next) => {
  try {
    const {
      page: rawPage,
      limit: rawLimit,
      search: rawSearch,
      status: rawStatus,
    } = req.query;

    const page = rawPage === undefined ? 1 : parsePositiveInt(rawPage);
    if (!page) {
      return res.status(400).json({
        success: false,
        message: 'Invalid page query parameter.',
      });
    }

    const limit = rawLimit === undefined ? 10 : parsePositiveInt(rawLimit, 100);
    if (!limit) {
      return res.status(400).json({
        success: false,
        message: 'Invalid limit query parameter (must be 1 to 100).',
      });
    }

    const status = rawStatus === undefined ? 'all' : rawStatus;
    if (typeof status !== 'string' || !['active', 'inactive', 'all'].includes(status)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid status query parameter (active, inactive, or all).',
      });
    }

    if (rawSearch !== undefined && typeof rawSearch !== 'string') {
      return res.status(400).json({
        success: false,
        message: 'Invalid search query parameter.',
      });
    }
    const trimmedSearch = typeof rawSearch === 'string' ? rawSearch.trim() : '';

    const where = {};
    if (status === 'active') {
      where.isActive = true;
    } else if (status === 'inactive') {
      where.isActive = false;
    }

    if (trimmedSearch.length > 0) {
      where.name = {
        contains: escapeLikePattern(trimmedSearch),
        mode: 'insensitive',
      };
    }

    if (req.user.role === 'ADMIN') {
      const assignedOrgIds = await getAdminAssignedOrgIds(req.user.id);
      if (assignedOrgIds.length === 0) {
        return res.status(200).json({
          success: true,
          data: {
            items: [],
            pagination: {
              page,
              limit,
              total: 0,
              totalPages: 0,
            },
          },
        });
      }
      where.id = { in: assignedOrgIds };
    }

    const [items, total] = await Promise.all([
      prisma.organization.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
        select: ORG_SELECT,
      }),
      prisma.organization.count({ where }),
    ]);

    const totalPages = total === 0 ? 0 : Math.ceil(total / limit);

    return res.status(200).json({
      success: true,
      data: {
        items,
        pagination: {
          page,
          limit,
          total,
          totalPages,
        },
      },
    });
  } catch (err) {
    return next(err);
  }
};

export const getOrganizationById = async (req, res, next) => {
  try {
    const orgId = parsePositiveInt(req.params.id);
    if (!orgId) {
      return res.status(400).json({
        success: false,
        message: 'Invalid organization ID.',
      });
    }

    if (req.user.role === 'ADMIN') {
      const allowed = await checkAdminOrgAccess(req.user, orgId);
      if (!allowed) {
        return res.status(404).json({
          success: false,
          message: 'Organization not found.',
        });
      }
    }

    const organization = await prisma.organization.findUnique({
      where: { id: orgId },
      select: ORG_SELECT,
    });

    if (!organization) {
      return res.status(404).json({
        success: false,
        message: 'Organization not found.',
      });
    }

    const [places, users, admins, activeDevices] = await Promise.all([
      prisma.place.count({ where: { orgId } }),
      prisma.user.count({ where: { orgId, role: 'USER' } }),
      prisma.adminOrg.count({ where: { orgId } }),
      prisma.deviceAssignment.count({ where: { orgId, returnedAt: null } }),
    ]);

    return res.status(200).json({
      success: true,
      data: {
        ...organization,
        counts: {
          places,
          users,
          admins,
          activeDevices,
        },
      },
    });
  } catch (err) {
    return next(err);
  }
};

export const createOrganization = async (req, res, next) => {
  try {
    const parsed = parseName(req.body);
    if (parsed.error) {
      return res.status(400).json({
        success: false,
        message: parsed.error,
      });
    }

    const duplicate = await findDuplicateOrgByName(parsed.value);
    if (duplicate) {
      return res.status(409).json({
        success: false,
        message: 'Organization name already exists.',
      });
    }

    const organization = await prisma.organization.create({
      data: { name: parsed.value },
      select: ORG_SELECT,
    });

    return res.status(201).json({
      success: true,
      data: organization,
    });
  } catch (err) {
    return next(err);
  }
};

export const updateOrganizationName = async (req, res, next) => {
  try {
    const orgId = parsePositiveInt(req.params.id);
    if (!orgId) {
      return res.status(400).json({
        success: false,
        message: 'Invalid organization ID.',
      });
    }

    const parsed = parseName(req.body);
    if (parsed.error) {
      return res.status(400).json({
        success: false,
        message: parsed.error,
      });
    }

    const existing = await prisma.organization.findUnique({
      where: { id: orgId },
      select: { id: true },
    });

    if (!existing) {
      return res.status(404).json({
        success: false,
        message: 'Organization not found.',
      });
    }

    const duplicate = await findDuplicateOrgByName(parsed.value, orgId);
    if (duplicate) {
      return res.status(409).json({
        success: false,
        message: 'Organization name already exists.',
      });
    }

    const updated = await prisma.organization.update({
      where: { id: orgId },
      data: { name: parsed.value },
      select: ORG_SELECT,
    });

    return res.status(200).json({
      success: true,
      data: updated,
    });
  } catch (err) {
    return next(err);
  }
};

export const updateOrganizationStatus = async (req, res, next) => {
  try {
    const orgId = parsePositiveInt(req.params.id);
    if (!orgId) {
      return res.status(400).json({
        success: false,
        message: 'Invalid organization ID.',
      });
    }

    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return res.status(400).json({
        success: false,
        message: 'Request body must be a JSON object.',
      });
    }

    if (typeof body.isActive !== 'boolean') {
      return res.status(400).json({
        success: false,
        message: 'isActive must be a boolean.',
      });
    }

    const existing = await prisma.organization.findUnique({
      where: { id: orgId },
      select: { id: true },
    });

    if (!existing) {
      return res.status(404).json({
        success: false,
        message: 'Organization not found.',
      });
    }

    const updated = await prisma.organization.update({
      where: { id: orgId },
      data: { isActive: body.isActive },
      select: ORG_SELECT,
    });

    return res.status(200).json({
      success: true,
      data: updated,
    });
  } catch (err) {
    return next(err);
  }
};
