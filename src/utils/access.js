import { prisma } from '../config/prisma.js';
import { getAdminAssignedOrgIds } from '../controllers/organization.controller.js';

const EMPTY_FILTER = { id: { in: [] } };

const resolveUserAccessContext = async (user) => {
  if (user.accessType !== undefined && user.orgId !== undefined) {
    return { accessType: user.accessType, orgId: user.orgId };
  }

  const record = await prisma.user.findUnique({
    where: { id: user.id },
    select: { accessType: true, orgId: true },
  });

  if (!record) {
    return { accessType: null, orgId: null };
  }

  return record;
};

export const getPlaceFilter = async (user) => {
  if (!user || !user.role) {
    return EMPTY_FILTER;
  }

  if (user.role === 'SUPER_ADMIN') {
    return {};
  }

  if (user.role === 'ADMIN') {
    const orgIds = await getAdminAssignedOrgIds(user.id);
    return { orgId: { in: orgIds } };
  }

  if (user.role === 'USER') {
    const { accessType, orgId } = await resolveUserAccessContext(user);
    if (!orgId) {
      return EMPTY_FILTER;
    }

    if (accessType === 'ALL') {
      return { orgId, isActive: true };
    }

    if (accessType === 'SELECTED') {
      return {
        orgId,
        isActive: true,
        userAccess: { some: { userId: user.id } },
      };
    }
  }

  return EMPTY_FILTER;
};

export const getDeviceFilter = async (user) => {
  if (!user || !user.role) {
    return EMPTY_FILTER;
  }

  if (user.role === 'SUPER_ADMIN') {
    return {};
  }

  if (user.role === 'ADMIN') {
    const orgIds = await getAdminAssignedOrgIds(user.id);
    return {
      status: 'ASSIGNED',
      assignments: {
        some: {
          returnedAt: null,
          orgId: { in: orgIds },
        },
      },
    };
  }

  if (user.role === 'USER') {
    const { accessType, orgId } = await resolveUserAccessContext(user);
    if (!orgId) {
      return EMPTY_FILTER;
    }

    const activeOrgPlaceAssignment = {
      returnedAt: null,
      orgId,
      place: { isActive: true },
    };

    if (accessType === 'ALL') {
      return {
        status: 'ASSIGNED',
        assignments: { some: activeOrgPlaceAssignment },
      };
    }

    if (accessType === 'SELECTED') {
      return {
        status: 'ASSIGNED',
        assignments: { some: activeOrgPlaceAssignment },
        OR: [
          { userAccess: { some: { userId: user.id } } },
          {
            assignments: {
              some: {
                returnedAt: null,
                orgId,
                place: {
                  isActive: true,
                  userAccess: { some: { userId: user.id } },
                },
              },
            },
          },
        ],
      };
    }
  }

  return EMPTY_FILTER;
};

/** Build Prisma where clause scoping Alert records by caller role and access grants. */
export const getAlertFilter = async (user) => {
  if (!user || !user.role) {
    return EMPTY_FILTER;
  }

  if (user.role === 'SUPER_ADMIN') {
    return {};
  }

  if (user.role === 'ADMIN') {
    const orgIds = await getAdminAssignedOrgIds(user.id);
    if (orgIds.length === 0) {
      return EMPTY_FILTER;
    }
    return { orgId: { in: orgIds } };
  }

  if (user.role === 'USER') {
    const { accessType, orgId } = await resolveUserAccessContext(user);
    if (!orgId) {
      return EMPTY_FILTER;
    }

    if (accessType === 'ALL') {
      return { orgId };
    }

    if (accessType === 'SELECTED') {
      return {
        orgId,
        OR: [
          { place: { userAccess: { some: { userId: user.id } } } },
          { device: { userAccess: { some: { userId: user.id } } } },
        ],
      };
    }
  }

  return EMPTY_FILTER;
};
