import { prisma } from '../config/prisma.js';

const MAX_INT4 = 2147483647;
const MAX_PLACES_PER_REQUEST = 200;
const PLACE_TYPES = new Set(['LIFT', 'ESCALATOR']);

const ORG_SELECT = {
  id: true,
  name: true,
  isActive: true,
  createdAt: true,
  updatedAt: true,
};

const PLACE_SELECT = {
  id: true,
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
  _count: {
    select: {
      assignments: {
        where: { returnedAt: null },
      },
    },
  },
};

const formatPlace = (place) => ({
  id: place.id,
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
});

export const parsePositiveInt = (raw, max = MAX_INT4) => {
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

const isPlainObject = (value) =>
  Boolean(value && typeof value === 'object' && !Array.isArray(value));

const isUniqueViolation = (err) => err?.code === 'P2002';

const parseOrgName = (raw) => {
  if (typeof raw !== 'string') {
    return { error: 'Organization name must be a string.' };
  }
  const trimmed = raw.trim();
  if (trimmed.length < 2 || trimmed.length > 100) {
    return { error: 'Organization name must be between 2 and 100 characters.' };
  }
  return { value: trimmed };
};

const parsePlaceName = (raw) => {
  if (typeof raw !== 'string') {
    return { error: 'Place name must be a string.' };
  }
  const trimmed = raw.trim();
  if (trimmed.length < 2 || trimmed.length > 100) {
    return { error: 'Place name must be between 2 and 100 characters.' };
  }
  return { value: trimmed };
};

const parsePlaceType = (raw) => {
  if (typeof raw !== 'string' || !PLACE_TYPES.has(raw)) {
    return { error: 'Place type must be LIFT or ESCALATOR.' };
  }
  return { value: raw };
};

const parseOptionalPlaceText = (raw, fieldLabel) => {
  if (raw === null) {
    return { value: null };
  }
  if (typeof raw !== 'string') {
    return { error: `${fieldLabel} must be a string.` };
  }
  const trimmed = raw.trim();
  if (trimmed.length > 200) {
    return { error: `${fieldLabel} must be at most 200 characters.` };
  }
  return { value: trimmed === '' ? null : trimmed };
};

const parsePlacesInput = (rawPlaces, { allowUpdate }) => {
  if (!Array.isArray(rawPlaces)) {
    return { error: 'places must be an array.' };
  }
  if (rawPlaces.length > MAX_PLACES_PER_REQUEST) {
    return { error: `A maximum of ${MAX_PLACES_PER_REQUEST} places is allowed per request.` };
  }

  const parsed = [];
  const seenNames = new Set();
  const seenIds = new Set();

  for (const item of rawPlaces) {
    if (!isPlainObject(item)) {
      return { error: 'Each place must be a JSON object.' };
    }

    let id = null;
    if (item.id !== undefined) {
      if (!allowUpdate) {
        return { error: 'Place id cannot be specified when creating an organization.' };
      }
      id = parsePositiveIntValue(item.id);
      if (!id) {
        return { error: 'Each place id must be a positive integer.' };
      }
      if (seenIds.has(id)) {
        return { error: 'Duplicate place id in request.' };
      }
      seenIds.add(id);
    }

    const isCreatingPlace = id === null;
    const entry = { id };

    if (isCreatingPlace || item.name !== undefined) {
      const nameParsed = parsePlaceName(item.name);
      if (nameParsed.error) {
        return { error: nameParsed.error };
      }
      const lowerName = nameParsed.value.toLowerCase();
      if (seenNames.has(lowerName)) {
        return { error: 'Duplicate place names are not allowed in the same request.' };
      }
      seenNames.add(lowerName);
      entry.name = nameParsed.value;
    }

    if (isCreatingPlace || item.type !== undefined) {
      const typeParsed = parsePlaceType(item.type);
      if (typeParsed.error) {
        return { error: typeParsed.error };
      }
      entry.type = typeParsed.value;
    }

    if (item.address !== undefined) {
      const addressParsed = parseOptionalPlaceText(item.address, 'Place address');
      if (addressParsed.error) {
        return { error: addressParsed.error };
      }
      entry.address = addressParsed.value;
    } else if (isCreatingPlace) {
      entry.address = null;
    }

    if (item.city !== undefined) {
      const cityParsed = parseOptionalPlaceText(item.city, 'Place city');
      if (cityParsed.error) {
        return { error: cityParsed.error };
      }
      entry.city = cityParsed.value;
    } else if (isCreatingPlace) {
      entry.city = null;
    }

    if (item.isActive !== undefined) {
      if (typeof item.isActive !== 'boolean') {
        return { error: 'Place isActive must be a boolean.' };
      }
      if (!isCreatingPlace) {
        entry.isActive = item.isActive;
      }
    }

    if (isCreatingPlace) {
      entry.isActive = true;
    }

    parsed.push(entry);
  }

  return { value: parsed };
};

const parseRemovePlaceIds = (raw) => {
  if (!Array.isArray(raw)) {
    return { error: 'removePlaceIds must be an array.' };
  }
  if (raw.length > MAX_PLACES_PER_REQUEST) {
    return { error: `A maximum of ${MAX_PLACES_PER_REQUEST} places can be removed per request.` };
  }

  const parsed = [];
  const seen = new Set();
  for (const item of raw) {
    const id = parsePositiveIntValue(item);
    if (!id) {
      return { error: 'Each id in removePlaceIds must be a positive integer.' };
    }
    if (seen.has(id)) {
      return { error: 'Duplicate place id in removePlaceIds.' };
    }
    seen.add(id);
    parsed.push(id);
  }
  return { value: parsed };
};

// Escape LIKE wildcards (\, %, _) so PostgreSQL ILIKE matches literal characters.
export const escapeLikePattern = (value) => value.replace(/[\\%_]/g, '\\$&');

const findDuplicateOrgByName = async (client, name, excludeId = null) => {
  const rows = excludeId === null
    ? await client.$queryRaw`
        SELECT "id" FROM "Organization"
        WHERE LOWER("name") = LOWER(${name})
        LIMIT 1
      `
    : await client.$queryRaw`
        SELECT "id" FROM "Organization"
        WHERE LOWER("name") = LOWER(${name}) AND "id" <> ${excludeId}
        LIMIT 1
      `;
  return rows.length > 0;
};

const loadOrganizationPlaces = async (client, orgId) => {
  const rows = await client.place.findMany({
    where: { orgId },
    orderBy: [{ isActive: 'desc' }, { name: 'asc' }, { id: 'asc' }],
    select: PLACE_SELECT,
  });
  return rows.map(formatPlace);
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

    const [rows, total] = await Promise.all([
      prisma.organization.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
        select: {
          ...ORG_SELECT,
          _count: {
            select: {
              places: {
                where: { isActive: true },
              },
            },
          },
        },
      }),
      prisma.organization.count({ where }),
    ]);

    const items = rows.map((org) => ({
      id: org.id,
      name: org.name,
      isActive: org.isActive,
      createdAt: org.createdAt,
      updatedAt: org.updatedAt,
      placesCount: org._count?.places ?? 0,
    }));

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

    const [placesCount, users, admins, activeDevices, places] = await Promise.all([
      prisma.place.count({ where: { orgId } }),
      prisma.user.count({ where: { orgId, role: 'USER' } }),
      prisma.adminOrg.count({ where: { orgId } }),
      prisma.deviceAssignment.count({ where: { orgId, returnedAt: null } }),
      loadOrganizationPlaces(prisma, orgId),
    ]);

    return res.status(200).json({
      success: true,
      data: {
        ...organization,
        counts: {
          places: placesCount,
          users,
          admins,
          activeDevices,
        },
        places,
      },
    });
  } catch (err) {
    return next(err);
  }
};

export const createOrganization = async (req, res, next) => {
  try {
    if (!isPlainObject(req.body)) {
      return res.status(400).json({
        success: false,
        message: 'Request body must be a JSON object.',
      });
    }

    const nameParsed = parseOrgName(req.body.name);
    if (nameParsed.error) {
      return res.status(400).json({
        success: false,
        message: nameParsed.error,
      });
    }

    let parsedPlaces = [];
    if (req.body.places !== undefined) {
      const placesParsed = parsePlacesInput(req.body.places, { allowUpdate: false });
      if (placesParsed.error) {
        return res.status(400).json({
          success: false,
          message: placesParsed.error,
        });
      }
      parsedPlaces = placesParsed.value;
    }

    const outcome = await prisma.$transaction(async (tx) => {
      const duplicate = await findDuplicateOrgByName(tx, nameParsed.value);
      if (duplicate) {
        return { status: 409, message: 'Organization name already exists.' };
      }

      const org = await tx.organization.create({
        data: { name: nameParsed.value },
        select: ORG_SELECT,
      });

      if (parsedPlaces.length > 0) {
        await tx.place.createMany({
          data: parsedPlaces.map((place) => ({
            orgId: org.id,
            name: place.name,
            type: place.type,
            address: place.address,
            city: place.city,
            isActive: true,
          })),
        });
      }

      const places = await loadOrganizationPlaces(tx, org.id);
      return { status: 201, data: { ...org, places } };
    });

    if (outcome.status !== 201) {
      return res.status(outcome.status).json({
        success: false,
        message: outcome.message,
      });
    }

    return res.status(201).json({
      success: true,
      data: outcome.data,
    });
  } catch (err) {
    if (isUniqueViolation(err)) {
      return res.status(409).json({
        success: false,
        message: 'Place name already exists in this organization.',
      });
    }
    return next(err);
  }
};

export const updateOrganization = async (req, res, next) => {
  try {
    const orgId = parsePositiveInt(req.params.id);
    if (!orgId) {
      return res.status(400).json({
        success: false,
        message: 'Invalid organization ID.',
      });
    }

    if (!isPlainObject(req.body)) {
      return res.status(400).json({
        success: false,
        message: 'Request body must be a JSON object.',
      });
    }

    const hasName = req.body.name !== undefined;
    const hasPlaces = req.body.places !== undefined;
    const hasRemovePlaceIds = req.body.removePlaceIds !== undefined;

    if (!hasName && !hasPlaces && !hasRemovePlaceIds) {
      return res.status(400).json({
        success: false,
        message: 'At least one of name, places, or removePlaceIds is required.',
      });
    }

    let nextOrgName = null;
    if (hasName) {
      const nameParsed = parseOrgName(req.body.name);
      if (nameParsed.error) {
        return res.status(400).json({
          success: false,
          message: nameParsed.error,
        });
      }
      nextOrgName = nameParsed.value;
    }

    let parsedPlaces = null;
    if (hasPlaces) {
      const placesParsed = parsePlacesInput(req.body.places, { allowUpdate: true });
      if (placesParsed.error) {
        return res.status(400).json({
          success: false,
          message: placesParsed.error,
        });
      }
      parsedPlaces = placesParsed.value;
    }

    let parsedRemovePlaceIds = [];
    if (hasRemovePlaceIds) {
      const removeParsed = parseRemovePlaceIds(req.body.removePlaceIds);
      if (removeParsed.error) {
        return res.status(400).json({
          success: false,
          message: removeParsed.error,
        });
      }
      parsedRemovePlaceIds = removeParsed.value;
    }

    const outcome = await prisma.$transaction(async (tx) => {
      const existingOrg = await tx.organization.findUnique({
        where: { id: orgId },
        select: { id: true, isActive: true },
      });

      if (!existingOrg) {
        return { status: 404, message: 'Organization not found.' };
      }

      if (nextOrgName !== null) {
        const duplicate = await findDuplicateOrgByName(tx, nextOrgName, orgId);
        if (duplicate) {
          return { status: 409, message: 'Organization name already exists.' };
        }
      }

      if (parsedPlaces !== null || parsedRemovePlaceIds.length > 0) {
        if (parsedPlaces !== null) {
          const hasNewPlaces = parsedPlaces.some((item) => item.id === null);
          if (!existingOrg.isActive && hasNewPlaces) {
            return {
              status: 409,
              message: 'Cannot add places to a deactivated organization.',
            };
          }
        }

        const existingPlaces = await tx.place.findMany({
          where: { orgId },
          select: { id: true, name: true, type: true, isActive: true },
        });
        const existingById = new Map(existingPlaces.map((place) => [place.id, place]));

        const updatedIds = new Set();
        if (parsedPlaces !== null) {
          for (const item of parsedPlaces) {
            if (item.id !== null) {
              if (!existingById.has(item.id)) {
                return {
                  status: 400,
                  message: 'Place does not belong to this organization.',
                };
              }
              updatedIds.add(item.id);
            }
          }
        }

        const removedIdSet = new Set(parsedRemovePlaceIds);
        for (const removeId of parsedRemovePlaceIds) {
          if (!existingById.has(removeId)) {
            return {
              status: 400,
              message: 'Place does not belong to this organization.',
            };
          }
          if (updatedIds.has(removeId)) {
            return {
              status: 400,
              message: 'A place cannot be both updated and removed in the same request.',
            };
          }
        }

        if (parsedRemovePlaceIds.length > 0) {
          const activeAssignmentRefs = await tx.deviceAssignment.count({
            where: { placeId: { in: parsedRemovePlaceIds }, returnedAt: null },
          });

          if (activeAssignmentRefs > 0) {
            return {
              status: 409,
              message:
                'Cannot delete this location because a device is currently assigned. Return the device first, then try deleting the location.',
            };
          }

          const [assignmentRefs, alertRefs] = await Promise.all([
            tx.deviceAssignment.count({
              where: { placeId: { in: parsedRemovePlaceIds } },
            }),
            tx.alert.count({
              where: { placeId: { in: parsedRemovePlaceIds } },
            }),
          ]);

          if (assignmentRefs > 0 || alertRefs > 0) {
            return {
              status: 409,
              message:
                'Cannot delete a location that has past device assignment history or alerts. Deactivate it instead.',
            };
          }
        }

        if (parsedPlaces !== null) {
          // Check resulting place names for case-insensitive collisions within this organization.
          const finalNames = new Set();
          for (const place of existingPlaces) {
            if (!updatedIds.has(place.id) && !removedIdSet.has(place.id)) {
              finalNames.add(place.name.toLowerCase());
            }
          }
          for (const item of parsedPlaces) {
            const effectiveName =
              item.name !== undefined ? item.name : existingById.get(item.id).name;
            const lower = effectiveName.toLowerCase();
            if (finalNames.has(lower)) {
              return {
                status: 409,
                message: 'Place name already exists in this organization.',
              };
            }
            finalNames.add(lower);
          }
        }

        if (parsedRemovePlaceIds.length > 0) {
          // Delete first so removed place names can be reused in the same transaction.
          await tx.place.deleteMany({
            where: { id: { in: parsedRemovePlaceIds }, orgId },
          });
        }

        if (parsedPlaces !== null) {
          const updateItems = [];
          const createItems = [];
          for (const item of parsedPlaces) {
            if (item.id === null) {
              createItems.push(item);
              continue;
            }

            const current = existingById.get(item.id);
            if (item.type !== undefined && item.type !== current.type) {
              const assignmentCount = await tx.deviceAssignment.count({
                where: { placeId: current.id },
              });
              if (assignmentCount > 0) {
                return {
                  status: 409,
                  message: 'Cannot change type of a place that has device assignments.',
                };
              }
            }

            if (item.isActive === false) {
              const activeAssignmentCount = await tx.deviceAssignment.count({
                where: { placeId: current.id, returnedAt: null },
              });
              if (activeAssignmentCount > 0) {
                return {
                  status: 409,
                  message: 'Cannot deactivate a place with an active device assignment.',
                };
              }
            }

            updateItems.push(item);
          }

          for (const item of updateItems) {
            const data = {};
            if (item.name !== undefined) data.name = item.name;
            if (item.type !== undefined) data.type = item.type;
            if (item.address !== undefined) data.address = item.address;
            if (item.city !== undefined) data.city = item.city;
            if (item.isActive !== undefined) data.isActive = item.isActive;

            if (Object.keys(data).length > 0) {
              await tx.place.update({
                where: { id: item.id },
                data,
              });
            }
          }

          if (createItems.length > 0) {
            await tx.place.createMany({
              data: createItems.map((place) => ({
                orgId,
                name: place.name,
                type: place.type,
                address: place.address,
                city: place.city,
                isActive: true,
              })),
            });
          }
        }
      }

      const updatedOrg =
        nextOrgName !== null
          ? await tx.organization.update({
              where: { id: orgId },
              data: { name: nextOrgName },
              select: ORG_SELECT,
            })
          : await tx.organization.findUnique({
              where: { id: orgId },
              select: ORG_SELECT,
            });

      const places = await loadOrganizationPlaces(tx, orgId);
      return { status: 200, data: { ...updatedOrg, places } };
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
    if (isUniqueViolation(err)) {
      return res.status(409).json({
        success: false,
        message: 'Place name already exists in this organization.',
      });
    }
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

export const deleteOrganization = async (req, res, next) => {
  try {
    const orgId = parsePositiveInt(req.params.id);
    if (!orgId) {
      return res.status(400).json({
        success: false,
        message: 'Invalid organization ID.',
      });
    }

    const outcome = await prisma.$transaction(async (tx) => {
      const existing = await tx.organization.findUnique({
        where: { id: orgId },
        select: { id: true },
      });

      if (!existing) {
        return { status: 404, message: 'Organization not found.' };
      }

      const [userCount, assignmentCount, alertCount] = await Promise.all([
        tx.user.count({ where: { orgId } }),
        tx.deviceAssignment.count({ where: { orgId } }),
        tx.alert.count({ where: { orgId } }),
      ]);

      if (userCount > 0 || assignmentCount > 0 || alertCount > 0) {
        return {
          status: 409,
          message:
            'Cannot delete organization because it has users, device assignments, or alerts. Deactivate it instead.',
        };
      }

      // Delete unused places first because Place.orgId uses ON DELETE RESTRICT (PlaceAccess cascades).
      await tx.place.deleteMany({ where: { orgId } });
      await tx.organization.delete({ where: { id: orgId } });

      return { status: 200, data: { id: orgId } };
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
