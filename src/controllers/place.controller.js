import { prisma } from '../config/prisma.js';
import { getPlaceFilter } from '../utils/access.js';
import {
  checkAdminOrgAccess,
  escapeLikePattern,
  getAdminAssignedOrgIds,
  parsePositiveInt,
} from './organization.controller.js';

const PLACE_TYPES = new Set(['LIFT', 'ESCALATOR']);

const PLACE_WITH_ORG_SELECT = {
  id: true,
  orgId: true,
  name: true,
  type: true,
  address: true,
  city: true,
  status: true,
  underMaintenance: true,
  maintenanceSince: true,
  isActive: true,
  createdAt: true,
  updatedAt: true,
  org: {
    select: {
      id: true,
      name: true,
      isActive: true,
    },
  },
  _count: {
    select: {
      assignments: {
        where: { returnedAt: null },
      },
    },
  },
};

const formatPlaceWithOrg = (place) => ({
  id: place.id,
  orgId: place.orgId,
  name: place.name,
  type: place.type,
  address: place.address,
  city: place.city,
  status: place.status,
  underMaintenance: place.underMaintenance,
  maintenanceSince: place.maintenanceSince,
  isActive: place.isActive,
  createdAt: place.createdAt,
  updatedAt: place.updatedAt,
  activeDevices: place._count?.assignments ?? 0,
  org: place.org,
});

export const listPlaces = async (req, res, next) => {
  try {
    const {
      page: rawPage,
      limit: rawLimit,
      search: rawSearch,
      orgId: rawOrgId,
      type: rawType,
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

    let orgId = null;
    if (rawOrgId !== undefined) {
      orgId = parsePositiveInt(rawOrgId);
      if (!orgId) {
        return res.status(400).json({
          success: false,
          message: 'Invalid orgId query parameter.',
        });
      }
    }

    let type = null;
    if (rawType !== undefined) {
      if (typeof rawType !== 'string' || !PLACE_TYPES.has(rawType)) {
        return res.status(400).json({
          success: false,
          message: 'Invalid type query parameter (LIFT or ESCALATOR).',
        });
      }
      type = rawType;
    }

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

    if (type !== null) {
      where.type = type;
    }

    if (req.user.role === 'USER') {
      const scopeFilter = await getPlaceFilter(req.user);
      where.AND = [...(where.AND ?? []), scopeFilter];
    } else if (req.user.role === 'ADMIN') {
      const assignedOrgIds = await getAdminAssignedOrgIds(req.user.id);
      if (orgId !== null) {
        if (!assignedOrgIds.includes(orgId)) {
          return res.status(404).json({
            success: false,
            message: 'Organization not found.',
          });
        }
        where.orgId = orgId;
      } else if (assignedOrgIds.length === 0) {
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
      } else {
        where.orgId = { in: assignedOrgIds };
      }
    } else if (orgId !== null) {
      where.orgId = orgId;
    }

    const [rows, total] = await Promise.all([
      prisma.place.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
        select: PLACE_WITH_ORG_SELECT,
      }),
      prisma.place.count({ where }),
    ]);

    return res.status(200).json({
      success: true,
      data: {
        items: rows.map(formatPlaceWithOrg),
        pagination: {
          page,
          limit,
          total,
          totalPages: total === 0 ? 0 : Math.ceil(total / limit),
        },
      },
    });
  } catch (err) {
    return next(err);
  }
};

export const getPlaceById = async (req, res, next) => {
  try {
    const placeId = parsePositiveInt(req.params.id);
    if (!placeId) {
      return res.status(400).json({
        success: false,
        message: 'Invalid place ID.',
      });
    }

    const place = await prisma.place.findUnique({
      where: { id: placeId },
      select: PLACE_WITH_ORG_SELECT,
    });

    if (!place) {
      return res.status(404).json({
        success: false,
        message: 'Place not found.',
      });
    }

    if (req.user.role === 'USER') {
      const scopeFilter = await getPlaceFilter(req.user);
      const scoped = await prisma.place.findFirst({
        where: { id: placeId, AND: [scopeFilter] },
        select: PLACE_WITH_ORG_SELECT,
      });
      if (!scoped) {
        return res.status(404).json({
          success: false,
          message: 'Place not found.',
        });
      }
      return res.status(200).json({
        success: true,
        data: formatPlaceWithOrg(scoped),
      });
    }

    if (req.user.role === 'ADMIN') {
      const allowed = await checkAdminOrgAccess(req.user, place.orgId);
      if (!allowed) {
        return res.status(404).json({
          success: false,
          message: 'Place not found.',
        });
      }
    }

    return res.status(200).json({
      success: true,
      data: formatPlaceWithOrg(place),
    });
  } catch (err) {
    return next(err);
  }
};
