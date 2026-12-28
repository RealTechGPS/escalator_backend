import { prisma } from '../config/prisma.js';
import { getDeviceFilter } from '../utils/access.js';
import { extractMediaFileName, getMediaContentType } from '../utils/media.js';
import { getAdminAssignedOrgIds, parsePositiveInt } from './organization.controller.js';

const ISO_DATE_REGEX =
  /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/i;

const VALID_KINDS = new Set(['image', 'video']);

const MEDIA_DEVICE_SELECT = {
  id: true,
  serialNo: true,
  name: true,
  status: true,
  assignments: {
    where: { returnedAt: null },
    take: 1,
    orderBy: { assignedAt: 'desc' },
    select: {
      assignedAt: true,
      org: { select: { id: true, name: true } },
      place: { select: { id: true, name: true, type: true } },
    },
  },
};

const parseIsoDateParam = (raw, label) => {
  if (raw === undefined || raw === '') return { value: null };
  if (typeof raw !== 'string') {
    return { error: `Invalid ${label} query parameter (must be an ISO date).` };
  }
  const trimmed = raw.trim();
  if (!trimmed || !ISO_DATE_REGEX.test(trimmed)) {
    return { error: `Invalid ${label} query parameter (must be an ISO date).` };
  }
  const date = new Date(trimmed);
  if (Number.isNaN(date.getTime())) {
    return { error: `Invalid ${label} query parameter (must be an ISO date).` };
  }
  return { value: date };
};

const escapeSearchPattern = (raw) => raw.trim().replace(/[\\%_]/g, '\\$&');

const formatMediaDevice = (device) => {
  const active = device.assignments?.[0] ?? null;
  return {
    id: device.id,
    serialNo: device.serialNo,
    name: device.name,
    status: device.status,
    place: active?.place ?? null,
    org: active?.org ?? null,
  };
};

const buildScopedDeviceWhere = async (user, extra = {}) => {
  const scopeFilter = await getDeviceFilter(user);
  const clauses = [scopeFilter, { serialNo: { not: '' } }];
  if (user.role === 'SUPER_ADMIN') {
    clauses.push({ status: { not: 'RETIRED' } });
  }
  if (extra && Object.keys(extra).length > 0) {
    clauses.push(extra);
  }
  return { AND: clauses };
};

/**
 * Compute the handover cutoff date for ADMIN/USER viewing media of a device.
 * - If the device has only ever belonged to `currentOrgId`, returns `null` (no cutoff).
 * - Otherwise, returns the earliest `assignedAt` of the current organization's unbroken run
 *   after the most recent assignment belonging to a different organization.
 */
export const getMediaCutoff = async (deviceId, currentOrgId) => {
  const lastOtherOrg = await prisma.deviceAssignment.findFirst({
    where: {
      deviceId,
      orgId: { not: currentOrgId },
    },
    orderBy: [{ assignedAt: 'desc' }, { id: 'desc' }],
    select: { id: true, assignedAt: true },
  });

  if (!lastOtherOrg) {
    return null;
  }

  const firstOfCurrentRun = await prisma.deviceAssignment.findFirst({
    where: {
      deviceId,
      orgId: currentOrgId,
      OR: [
        { assignedAt: { gt: lastOtherOrg.assignedAt } },
        { assignedAt: lastOtherOrg.assignedAt, id: { gt: lastOtherOrg.id } },
      ],
    },
    orderBy: [{ assignedAt: 'asc' }, { id: 'asc' }],
    select: { assignedAt: true },
  });

  return firstOfCurrentRun?.assignedAt ?? null;
};

const resolveAuthorizedDevice = async (user, deviceId) => {
  const where = await buildScopedDeviceWhere(user, { id: deviceId });
  const device = await prisma.device.findFirst({
    where,
    select: MEDIA_DEVICE_SELECT,
  });

  if (!device) return null;

  const activeAssignment = device.assignments?.[0] ?? null;
  if (user.role !== 'SUPER_ADMIN' && !activeAssignment) {
    return null;
  }

  let cutoffDate = null;
  if (user.role !== 'SUPER_ADMIN') {
    cutoffDate = await getMediaCutoff(device.id, activeAssignment.org.id);
  }

  return {
    device,
    cutoffDate,
  };
};

export const listMediaDevices = async (req, res, next) => {
  try {
    const { search: rawSearch, orgId: rawOrgId, page: rawPage, limit: rawLimit } = req.query;

    const page = rawPage === undefined ? 1 : parsePositiveInt(rawPage);
    if (!page) {
      return res.status(400).json({
        success: false,
        message: 'Invalid page query parameter.',
      });
    }

    const limit = rawLimit === undefined ? 20 : parsePositiveInt(rawLimit, 100);
    if (!limit) {
      return res.status(400).json({
        success: false,
        message: 'Invalid limit query parameter (must be 1 to 100).',
      });
    }

    let orgFilter = null;
    if (req.user.role !== 'USER' && rawOrgId !== undefined && rawOrgId !== '') {
      const orgId = parsePositiveInt(rawOrgId);
      if (!orgId) {
        return res.status(400).json({
          success: false,
          message: 'Invalid orgId query parameter.',
        });
      }
      if (req.user.role === 'ADMIN') {
        const assignedOrgIds = await getAdminAssignedOrgIds(req.user.id);
        if (!assignedOrgIds.includes(orgId)) {
          return res.status(404).json({
            success: false,
            message: 'Organization not found.',
          });
        }
      }
      orgFilter = {
        assignments: {
          some: {
            returnedAt: null,
            orgId,
          },
        },
      };
    }

    let searchFilter = {};
    if (rawSearch !== undefined) {
      if (typeof rawSearch !== 'string') {
        return res.status(400).json({
          success: false,
          message: 'Invalid search query parameter.',
        });
      }
      const trimmed = rawSearch.trim();
      if (trimmed) {
        const escaped = escapeSearchPattern(trimmed);
        searchFilter = {
          OR: [
            { serialNo: { contains: escaped, mode: 'insensitive' } },
            { name: { contains: escaped, mode: 'insensitive' } },
            {
              assignments: {
                some: {
                  returnedAt: null,
                  place: { name: { contains: escaped, mode: 'insensitive' } },
                },
              },
            },
          ],
        };
      }
    }

    const extraClauses = [];
    if (orgFilter) extraClauses.push(orgFilter);
    if (Object.keys(searchFilter).length > 0) extraClauses.push(searchFilter);
    const extraWhere = extraClauses.length > 0 ? { AND: extraClauses } : {};

    const where = await buildScopedDeviceWhere(req.user, extraWhere);

    const [devices, total] = await Promise.all([
      prisma.device.findMany({
        where,
        orderBy: [{ serialNo: 'asc' }, { id: 'asc' }],
        skip: (page - 1) * limit,
        take: limit,
        select: MEDIA_DEVICE_SELECT,
      }),
      prisma.device.count({ where }),
    ]);

    return res.status(200).json({
      success: true,
      data: {
        items: devices.map(formatMediaDevice),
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

export const listMediaFiles = async (req, res, next) => {
  try {
    const deviceId = parsePositiveInt(req.params.deviceId);
    if (!deviceId) {
      return res.status(400).json({
        success: false,
        message: 'Invalid device ID.',
      });
    }

    const { kind: rawKind, from: rawFrom, to: rawTo, page: rawPage, limit: rawLimit } = req.query;

    if (typeof rawKind !== 'string' || !VALID_KINDS.has(rawKind)) {
      return res.status(400).json({
        success: false,
        message: 'Query parameter "kind" must be "image" or "video".',
      });
    }

    const page = rawPage === undefined ? 1 : parsePositiveInt(rawPage);
    if (!page) {
      return res.status(400).json({
        success: false,
        message: 'Invalid page query parameter.',
      });
    }

    const limit = rawLimit === undefined ? 24 : parsePositiveInt(rawLimit, 100);
    if (!limit) {
      return res.status(400).json({
        success: false,
        message: 'Invalid limit query parameter (must be 1 to 100).',
      });
    }

    const fromParsed = parseIsoDateParam(rawFrom, 'from');
    if (fromParsed.error) {
      return res.status(400).json({ success: false, message: fromParsed.error });
    }
    const toParsed = parseIsoDateParam(rawTo, 'to');
    if (toParsed.error) {
      return res.status(400).json({ success: false, message: toParsed.error });
    }
    if (fromParsed.value && toParsed.value && fromParsed.value > toParsed.value) {
      return res.status(400).json({
        success: false,
        message: 'Query parameter "from" must be earlier than or equal to "to".',
      });
    }

    const authorized = await resolveAuthorizedDevice(req.user, deviceId);
    if (!authorized) {
      return res.status(404).json({
        success: false,
        message: 'Device not found.',
      });
    }

    const serialNo = authorized.device.serialNo;
    const pathField = rawKind === 'image' ? 'imagePath' : 'videoPath';
    const clauses = [
      { deviceId },
      { [pathField]: { not: null } },
      { [pathField]: { not: '' } },
    ];
    if (authorized.cutoffDate) {
      clauses.push({ occurredAt: { gte: authorized.cutoffDate } });
    }
    if (fromParsed.value) {
      clauses.push({ occurredAt: { gte: fromParsed.value } });
    }
    if (toParsed.value) {
      clauses.push({ occurredAt: { lte: toParsed.value } });
    }

    const where = { AND: clauses };

    const [rows, total] = await Promise.all([
      prisma.alert.findMany({
        where,
        orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
        select: {
          id: true,
          eventId: true,
          scenario: true,
          operatingMode: true,
          type: true,
          severity: true,
          title: true,
          description: true,
          imagePath: true,
          videoPath: true,
          occurredAt: true,
          receivedAt: true,
        },
      }),
      prisma.alert.count({ where }),
    ]);

    const items = [];
    for (const row of rows) {
      const storedPath = rawKind === 'image' ? row.imagePath : row.videoPath;
      const name = extractMediaFileName(storedPath, serialNo, rawKind);
      if (!name) continue;

      const posterName =
        rawKind === 'video' ? extractMediaFileName(row.imagePath, serialNo, 'image') : undefined;

      items.push({
        id: row.id,
        eventId: row.eventId,
        scenario: row.scenario,
        operatingMode: row.operatingMode ?? null,
        type: row.type,
        severity: row.severity,
        title: row.title ?? null,
        description: row.description ?? null,
        name,
        kind: rawKind,
        serialNo,
        modifiedAt: row.occurredAt.toISOString(),
        occurredAt: row.occurredAt.toISOString(),
        receivedAt: row.receivedAt.toISOString(),
        contentType: getMediaContentType(name),
        ...(rawKind === 'video' ? { posterName: posterName ?? null } : {}),
      });
    }

    return res.status(200).json({
      success: true,
      data: {
        serialNo,
        items,
        pagination: {
          page,
          limit,
          total,
          totalPages: total === 0 ? 0 : Math.ceil(total / limit),
        },
        truncated: false,
      },
    });
  } catch (err) {
    return next(err);
  }
};
