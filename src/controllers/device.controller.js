import { prisma } from '../config/prisma.js';
import { getDeviceFilter } from '../utils/access.js';
import {
  checkAdminOrgAccess,
  escapeLikePattern,
  getAdminAssignedOrgIds,
  parsePositiveInt,
} from './organization.controller.js';

const MAX_INT4 = 2147483647;
const MAX_BULK_RETURN = 100;
const SERIAL_NO_REGEX = /^[A-Za-z0-9._-]+$/;
const DEVICE_STATUSES = new Set(['IN_STOCK', 'ASSIGNED', 'RETURNED', 'FAULTY', 'RETIRED']);
const PLACE_TYPES = new Set(['LIFT', 'ESCALATOR']);
const ASSIGNABLE_STATUSES = new Set(['IN_STOCK', 'RETURNED']);
const ALLOWED_STREAM_PROTOCOLS = new Set(['http:', 'https:', 'rtsp:', 'rtsps:', 'rtmp:', 'rtmps:']);

const ALLOWED_STATUS_TRANSITIONS = {
  RETURNED: new Set(['IN_STOCK', 'FAULTY', 'RETIRED']),
  IN_STOCK: new Set(['FAULTY', 'RETIRED']),
  FAULTY: new Set(['IN_STOCK', 'RETIRED']),
  ASSIGNED: new Set(),
  RETIRED: new Set(),
};

const ASSIGNMENT_SELECT = {
  id: true,
  assignedAt: true,
  returnedAt: true,
  returnReason: true,
  org: {
    select: {
      id: true,
      name: true,
    },
  },
  place: {
    select: {
      id: true,
      name: true,
      type: true,
    },
  },
};

const DEVICE_SELECT = {
  id: true,
  serialNo: true,
  name: true,
  status: true,
  streamUrl: true,
  hasMic: true,
  lastSeenAt: true,
  lastHealth: true,
  lastHealthAt: true,
  createdAt: true,
  updatedAt: true,
  assignments: {
    orderBy: [{ assignedAt: 'desc' }, { id: 'desc' }],
    select: ASSIGNMENT_SELECT,
  },
};

const formatAssignmentSummary = (assignment) => ({
  id: assignment.id,
  assignedAt: assignment.assignedAt,
  org: assignment.org,
  place: assignment.place,
});

const formatHistoryEntry = (entry) => ({
  id: entry.id,
  assignedAt: entry.assignedAt,
  returnedAt: entry.returnedAt,
  returnReason: entry.returnReason,
  org: entry.org,
  place: entry.place,
});

const formatDevice = (
  device,
  { includeStreamUrl, includeHistory, includeHealth = false, includeLastAssignment = false }
) => {
  const active = (device.assignments || []).find((entry) => entry.returnedAt === null) || null;
  const lastClosed = (device.assignments || []).find((entry) => entry.returnedAt !== null) || null;
  const payload = {
    id: device.id,
    serialNo: device.serialNo,
    name: device.name,
    status: device.status,
    hasMic: device.hasMic,
    lastSeenAt: device.lastSeenAt,
    lastHealthAt: device.lastHealthAt,
    createdAt: device.createdAt,
    updatedAt: device.updatedAt,
  };

  if (includeHealth) {
    payload.lastHealth = device.lastHealth;
  }

  if (includeStreamUrl) {
    payload.streamUrl = device.streamUrl;
  }

  payload.currentAssignment = active ? formatAssignmentSummary(active) : null;

  if (includeLastAssignment) {
    payload.lastAssignment = lastClosed ? formatHistoryEntry(lastClosed) : null;
  }

  if (includeHistory) {
    payload.assignments = (device.assignments || []).map(formatHistoryEntry);
  }

  return payload;
};

const isPlainObject = (value) =>
  Boolean(value && typeof value === 'object' && !Array.isArray(value));

const parsePositiveIntValue = (raw, max = MAX_INT4) => {
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > max) {
    return null;
  }
  return raw;
};

const isUniqueViolation = (err) => err?.code === 'P2002';

const makeStatusError = (statusCode, message) => {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
};

const parseSerialNo = (raw) => {
  if (typeof raw !== 'string') {
    return { error: 'Serial number must be a string.' };
  }
  const trimmed = raw.trim();
  if (trimmed === '') {
    return { error: 'Serial number is required.' };
  }
  if (/[\s/+#]/.test(trimmed)) {
    return { error: 'Serial number cannot contain whitespace or the characters /, +, or #.' };
  }
  if (trimmed.length < 3 || trimmed.length > 64 || !SERIAL_NO_REGEX.test(trimmed)) {
    return {
      error: 'Serial number must be 3 to 64 characters using only letters, numbers, ., _, or -.',
    };
  }
  return { value: trimmed };
};

const parseOptionalDeviceName = (raw) => {
  if (raw === null) {
    return { value: null };
  }
  if (typeof raw !== 'string') {
    return { error: 'Device name must be a string.' };
  }
  const trimmed = raw.trim();
  if (trimmed.length > 100) {
    return { error: 'Device name must be at most 100 characters.' };
  }
  return { value: trimmed === '' ? null : trimmed };
};

const parseOptionalStreamUrl = (raw) => {
  if (raw === null) {
    return { value: null };
  }
  if (typeof raw !== 'string') {
    return { error: 'streamUrl must be a string.' };
  }
  const trimmed = raw.trim();
  if (trimmed === '') {
    return { value: null };
  }
  if (trimmed.length > 500) {
    return { error: 'streamUrl must be at most 500 characters.' };
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { error: 'streamUrl must be a valid URL.' };
  }

  if (!ALLOWED_STREAM_PROTOCOLS.has(parsed.protocol) || !parsed.hostname) {
    return {
      error: 'streamUrl must use http, https, rtsp, rtsps, rtmp, or rtmps.',
    };
  }

  return { value: trimmed };
};

const parseOptionalReturnReason = (raw) => {
  if (raw === undefined || raw === null) {
    return { value: null };
  }
  if (typeof raw !== 'string') {
    return { error: 'Return reason must be a string.' };
  }
  const trimmed = raw.trim();
  if (trimmed.length > 500) {
    return { error: 'Return reason must be at most 500 characters.' };
  }
  return { value: trimmed === '' ? null : trimmed };
};

const parseDeviceIds = (raw) => {
  if (!Array.isArray(raw)) {
    return { error: 'deviceIds must be an array of device IDs.' };
  }
  if (raw.length === 0) {
    return { error: 'At least one device ID is required.' };
  }
  if (raw.length > MAX_BULK_RETURN) {
    return { error: `A maximum of ${MAX_BULK_RETURN} device IDs is allowed per request.` };
  }

  const unique = [];
  const seen = new Set();
  for (const item of raw) {
    const id = parsePositiveIntValue(item);
    if (!id) {
      return { error: 'Each device ID in deviceIds must be a positive integer.' };
    }
    if (!seen.has(id)) {
      seen.add(id);
      unique.push(id);
    }
  }

  return { value: unique };
};

const findDuplicateSerialNo = async (client, serialNo, excludeId = null) => {
  const rows = excludeId === null
    ? await client.$queryRaw`
        SELECT "id" FROM "Device"
        WHERE LOWER("serialNo") = LOWER(${serialNo})
        LIMIT 1
      `
    : await client.$queryRaw`
        SELECT "id" FROM "Device"
        WHERE LOWER("serialNo") = LOWER(${serialNo}) AND "id" <> ${excludeId}
        LIMIT 1
      `;
  return rows.length > 0;
};

export const listDevices = async (req, res, next) => {
  try {
    const {
      page: rawPage,
      limit: rawLimit,
      search: rawSearch,
      status: rawStatus,
      excludeStatus: rawExcludeStatus,
      orgId: rawOrgId,
      placeId: rawPlaceId,
      placeType: rawPlaceType,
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
    if (typeof status !== 'string' || (status !== 'all' && !DEVICE_STATUSES.has(status))) {
      return res.status(400).json({
        success: false,
        message: 'Invalid status query parameter.',
      });
    }

    let excludeStatuses = [];
    if (rawExcludeStatus !== undefined) {
      if (typeof rawExcludeStatus !== 'string' || rawExcludeStatus.trim() === '') {
        return res.status(400).json({
          success: false,
          message: 'Invalid excludeStatus query parameter.',
        });
      }
      const parts = rawExcludeStatus
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean);
      if (parts.length === 0 || parts.some((item) => !DEVICE_STATUSES.has(item))) {
        return res.status(400).json({
          success: false,
          message: 'Invalid excludeStatus query parameter.',
        });
      }
      excludeStatuses = Array.from(new Set(parts));
      if (status !== 'all' && excludeStatuses.includes(status)) {
        return res.status(400).json({
          success: false,
          message: 'status and excludeStatus cannot overlap.',
        });
      }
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

    let placeId = null;
    if (rawPlaceId !== undefined) {
      placeId = parsePositiveInt(rawPlaceId);
      if (!placeId) {
        return res.status(400).json({
          success: false,
          message: 'Invalid placeId query parameter.',
        });
      }
    }

    let placeType = null;
    if (rawPlaceType !== undefined && rawPlaceType !== '' && rawPlaceType !== 'ALL') {
      if (typeof rawPlaceType !== 'string' || !PLACE_TYPES.has(rawPlaceType)) {
        return res.status(400).json({
          success: false,
          message: 'Invalid placeType query parameter (must be LIFT or ESCALATOR).',
        });
      }
      placeType = rawPlaceType;
    }

    const where = {};
    if (status !== 'all') {
      where.status = status;
    } else if (excludeStatuses.length > 0 && req.user.role === 'SUPER_ADMIN') {
      where.status = { notIn: excludeStatuses };
    }

    if (trimmedSearch.length > 0) {
      const escaped = escapeLikePattern(trimmedSearch);
      where.OR = [
        { serialNo: { contains: escaped, mode: 'insensitive' } },
        { name: { contains: escaped, mode: 'insensitive' } },
      ];
    }

    if (req.user.role === 'USER') {
      const scopeFilter = await getDeviceFilter(req.user);
      where.AND = [...(where.AND ?? []), scopeFilter];
      if (placeId !== null || placeType !== null) {
        const activeAssignmentFilter = { returnedAt: null };
        if (placeId !== null) activeAssignmentFilter.placeId = placeId;
        if (placeType !== null) activeAssignmentFilter.place = { type: placeType };
        where.AND.push({ assignments: { some: activeAssignmentFilter } });
      }
    } else if (req.user.role === 'ADMIN') {
      const assignedOrgIds = await getAdminAssignedOrgIds(req.user.id);
      if (orgId !== null && !assignedOrgIds.includes(orgId)) {
        return res.status(404).json({
          success: false,
          message: 'Organization not found.',
        });
      }

      if (placeId !== null) {
        const place = await prisma.place.findUnique({
          where: { id: placeId },
          select: { orgId: true },
        });
        if (!place || !assignedOrgIds.includes(place.orgId)) {
          return res.status(404).json({
            success: false,
            message: 'Place not found.',
          });
        }
      }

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

      const activeAssignmentFilter = {
        returnedAt: null,
        orgId: orgId !== null ? orgId : { in: assignedOrgIds },
      };
      if (placeId !== null) {
        activeAssignmentFilter.placeId = placeId;
      }
      if (placeType !== null) {
        activeAssignmentFilter.place = { type: placeType };
      }

      where.assignments = { some: activeAssignmentFilter };
      if (where.status === undefined) {
        where.status = 'ASSIGNED';
      }
    } else if (orgId !== null || placeId !== null || placeType !== null) {
      const activeAssignmentFilter = { returnedAt: null };
      if (orgId !== null) activeAssignmentFilter.orgId = orgId;
      if (placeId !== null) activeAssignmentFilter.placeId = placeId;
      if (placeType !== null) activeAssignmentFilter.place = { type: placeType };
      where.assignments = { some: activeAssignmentFilter };
    }

    const [rows, total] = await Promise.all([
      prisma.device.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
        select: DEVICE_SELECT,
      }),
      prisma.device.count({ where }),
    ]);

    const includeStreamUrl =
      req.user.role === 'SUPER_ADMIN' || req.user.role === 'ADMIN' || req.user.role === 'USER';
    const includeHealth =
      req.user.role === 'SUPER_ADMIN' || req.user.role === 'ADMIN' || req.user.role === 'USER';
    const includeLastAssignment = req.user.role === 'SUPER_ADMIN';

    return res.status(200).json({
      success: true,
      data: {
        items: rows.map((device) =>
          formatDevice(device, {
            includeStreamUrl,
            includeHealth,
            includeHistory: false,
            includeLastAssignment,
          })
        ),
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

export const getDeviceById = async (req, res, next) => {
  try {
    const deviceId = parsePositiveInt(req.params.id);
    if (!deviceId) {
      return res.status(400).json({
        success: false,
        message: 'Invalid device ID.',
      });
    }

    const device = await prisma.device.findUnique({
      where: { id: deviceId },
      select: DEVICE_SELECT,
    });

    if (!device) {
      return res.status(404).json({
        success: false,
        message: 'Device not found.',
      });
    }

    if (req.user.role === 'USER') {
      const scopeFilter = await getDeviceFilter(req.user);
      const scoped = await prisma.device.findFirst({
        where: { id: deviceId, AND: [scopeFilter] },
        select: DEVICE_SELECT,
      });
      if (!scoped) {
        return res.status(404).json({
          success: false,
          message: 'Device not found.',
        });
      }
      return res.status(200).json({
        success: true,
        data: formatDevice(scoped, {
          includeStreamUrl: true,
          includeHistory: false,
          includeHealth: true,
        }),
      });
    }

    if (req.user.role === 'ADMIN') {
      const active = (device.assignments || []).find((entry) => entry.returnedAt === null);
      if (device.status !== 'ASSIGNED' || !active) {
        return res.status(404).json({
          success: false,
          message: 'Device not found.',
        });
      }
      const allowed = await checkAdminOrgAccess(req.user, active.org.id);
      if (!allowed) {
        return res.status(404).json({
          success: false,
          message: 'Device not found.',
        });
      }

      return res.status(200).json({
        success: true,
        data: formatDevice(device, { includeStreamUrl: true, includeHistory: false, includeHealth: true }),
      });
    }

    return res.status(200).json({
      success: true,
      data: formatDevice(device, { includeStreamUrl: true, includeHistory: true, includeHealth: true }),
    });
  } catch (err) {
    return next(err);
  }
};

export const createDevice = async (req, res, next) => {
  try {
    if (!isPlainObject(req.body)) {
      return res.status(400).json({
        success: false,
        message: 'Request body must be a JSON object.',
      });
    }

    const serialParsed = parseSerialNo(req.body.serialNo);
    if (serialParsed.error) {
      return res.status(400).json({
        success: false,
        message: serialParsed.error,
      });
    }

    let name = null;
    if (req.body.name !== undefined) {
      const nameParsed = parseOptionalDeviceName(req.body.name);
      if (nameParsed.error) {
        return res.status(400).json({
          success: false,
          message: nameParsed.error,
        });
      }
      name = nameParsed.value;
    }

    let streamUrl = null;
    if (req.body.streamUrl !== undefined) {
      const streamParsed = parseOptionalStreamUrl(req.body.streamUrl);
      if (streamParsed.error) {
        return res.status(400).json({
          success: false,
          message: streamParsed.error,
        });
      }
      streamUrl = streamParsed.value;
    }

    let hasMic = false;
    if (req.body.hasMic !== undefined) {
      if (typeof req.body.hasMic !== 'boolean') {
        return res.status(400).json({
          success: false,
          message: 'hasMic must be a boolean.',
        });
      }
      hasMic = req.body.hasMic;
    }

    let orgId = null;
    if (req.body.orgId !== undefined) {
      orgId = parsePositiveIntValue(req.body.orgId);
      if (!orgId) {
        return res.status(400).json({
          success: false,
          message: 'orgId must be a positive integer.',
        });
      }
    }

    let placeId = null;
    if (req.body.placeId !== undefined) {
      placeId = parsePositiveIntValue(req.body.placeId);
      if (!placeId) {
        return res.status(400).json({
          success: false,
          message: 'placeId must be a positive integer.',
        });
      }
    }

    if (orgId !== null && placeId === null) {
      return res.status(400).json({
        success: false,
        message: 'orgId cannot be specified without placeId.',
      });
    }

    const outcome = await prisma.$transaction(async (tx) => {
      const duplicate = await findDuplicateSerialNo(tx, serialParsed.value);
      if (duplicate) {
        return { status: 409, message: 'Serial number already exists.' };
      }

      if (placeId !== null) {
        const place = await tx.place.findUnique({
          where: { id: placeId },
          select: {
            id: true,
            orgId: true,
            isActive: true,
            org: {
              select: { id: true, isActive: true },
            },
          },
        });

        if (!place) {
          return { status: 404, message: 'Place not found.' };
        }

        if (orgId !== null && place.orgId !== orgId) {
          return {
            status: 400,
            message: 'orgId does not match the place organization.',
          };
        }

        if (!place.isActive || !place.org.isActive) {
          return {
            status: 400,
            message: 'Place and its organization must be active.',
          };
        }

        const device = await tx.device.create({
          data: {
            serialNo: serialParsed.value,
            name,
            streamUrl,
            hasMic,
            status: 'ASSIGNED',
          },
          select: { id: true },
        });

        await tx.deviceAssignment.create({
          data: {
            deviceId: device.id,
            placeId: place.id,
            orgId: place.orgId,
          },
        });

        const full = await tx.device.findUnique({
          where: { id: device.id },
          select: DEVICE_SELECT,
        });

        return {
          status: 201,
          data: formatDevice(full, { includeStreamUrl: true, includeHistory: false }),
        };
      }

      const device = await tx.device.create({
        data: {
          serialNo: serialParsed.value,
          name,
          streamUrl,
          hasMic,
          status: 'IN_STOCK',
        },
        select: DEVICE_SELECT,
      });

      return {
        status: 201,
        data: formatDevice(device, { includeStreamUrl: true, includeHistory: false }),
      };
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
        message: 'Serial number already exists.',
      });
    }
    return next(err);
  }
};

export const updateDevice = async (req, res, next) => {
  try {
    const deviceId = parsePositiveInt(req.params.id);
    if (!deviceId) {
      return res.status(400).json({
        success: false,
        message: 'Invalid device ID.',
      });
    }

    if (!isPlainObject(req.body)) {
      return res.status(400).json({
        success: false,
        message: 'Request body must be a JSON object.',
      });
    }

    const data = {};

    if (req.body.serialNo !== undefined) {
      const serialParsed = parseSerialNo(req.body.serialNo);
      if (serialParsed.error) {
        return res.status(400).json({
          success: false,
          message: serialParsed.error,
        });
      }
      data.serialNo = serialParsed.value;
    }

    if (req.body.name !== undefined) {
      const nameParsed = parseOptionalDeviceName(req.body.name);
      if (nameParsed.error) {
        return res.status(400).json({
          success: false,
          message: nameParsed.error,
        });
      }
      data.name = nameParsed.value;
    }

    if (req.body.streamUrl !== undefined) {
      const streamParsed = parseOptionalStreamUrl(req.body.streamUrl);
      if (streamParsed.error) {
        return res.status(400).json({
          success: false,
          message: streamParsed.error,
        });
      }
      data.streamUrl = streamParsed.value;
    }

    if (req.body.hasMic !== undefined) {
      if (typeof req.body.hasMic !== 'boolean') {
        return res.status(400).json({
          success: false,
          message: 'hasMic must be a boolean.',
        });
      }
      data.hasMic = req.body.hasMic;
    }

    if (Object.keys(data).length === 0) {
      return res.status(400).json({
        success: false,
        message: 'At least one editable field (serialNo, name, streamUrl, or hasMic) is required.',
      });
    }

    const outcome = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Device" WHERE "id" = ${deviceId} FOR UPDATE`;

      const existing = await tx.device.findUnique({
        where: { id: deviceId },
        select: {
          id: true,
          serialNo: true,
          _count: {
            select: {
              assignments: true,
              alerts: true,
              commands: true,
            },
          },
        },
      });

      if (!existing) {
        return { status: 404, message: 'Device not found.' };
      }

      if (data.serialNo !== undefined && data.serialNo !== existing.serialNo) {
        if (
          existing._count.assignments > 0 ||
          existing._count.alerts > 0 ||
          existing._count.commands > 0
        ) {
          return {
            status: 409,
            message: 'Cannot change serialNo after the device has been assigned or has alerts or commands.',
          };
        }

        const duplicate = await findDuplicateSerialNo(tx, data.serialNo, deviceId);
        if (duplicate) {
          return { status: 409, message: 'Serial number already exists.' };
        }
      }

      const updated = await tx.device.update({
        where: { id: deviceId },
        data,
        select: DEVICE_SELECT,
      });

      return {
        status: 200,
        data: formatDevice(updated, { includeStreamUrl: true, includeHistory: false }),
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
    if (isUniqueViolation(err)) {
      return res.status(409).json({
        success: false,
        message: 'Serial number already exists.',
      });
    }
    return next(err);
  }
};

export const assignDevice = async (req, res, next) => {
  try {
    const deviceId = parsePositiveInt(req.params.id);
    if (!deviceId) {
      return res.status(400).json({
        success: false,
        message: 'Invalid device ID.',
      });
    }

    if (!isPlainObject(req.body)) {
      return res.status(400).json({
        success: false,
        message: 'Request body must be a JSON object.',
      });
    }

    const placeId = parsePositiveIntValue(req.body.placeId);
    if (!placeId) {
      return res.status(400).json({
        success: false,
        message: 'placeId must be a positive integer.',
      });
    }

    const outcome = await prisma.$transaction(async (tx) => {
      const device = await tx.device.findUnique({
        where: { id: deviceId },
        select: { id: true, status: true },
      });

      if (!device) {
        return { status: 404, message: 'Device not found.' };
      }

      if (!ASSIGNABLE_STATUSES.has(device.status)) {
        return { status: 409, message: 'Only IN_STOCK or RETURNED devices can be assigned.' };
      }

      const place = await tx.place.findUnique({
        where: { id: placeId },
        select: {
          id: true,
          orgId: true,
          isActive: true,
          org: { select: { id: true, isActive: true } },
        },
      });

      if (!place) {
        return { status: 404, message: 'Place not found.' };
      }

      if (!place.isActive || !place.org.isActive) {
        return {
          status: 400,
          message: 'Place and its organization must be active.',
        };
      }

      // Guard against concurrent assignments of the same assignable device.
      const updated = await tx.device.updateMany({
        where: { id: deviceId, status: { in: ['IN_STOCK', 'RETURNED'] } },
        data: { status: 'ASSIGNED' },
      });

      if (updated.count === 0) {
        return { status: 409, message: 'Device is no longer IN_STOCK or RETURNED.' };
      }

      await tx.deviceAssignment.create({
        data: {
          deviceId,
          placeId: place.id,
          orgId: place.orgId,
        },
      });

      const full = await tx.device.findUnique({
        where: { id: deviceId },
        select: DEVICE_SELECT,
      });

      return {
        status: 200,
        data: formatDevice(full, { includeStreamUrl: true, includeHistory: false }),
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
    if (isUniqueViolation(err)) {
      return res.status(409).json({
        success: false,
        message: 'Device already has an active assignment.',
      });
    }
    return next(err);
  }
};

export const reassignDevice = async (req, res, next) => {
  try {
    const deviceId = parsePositiveInt(req.params.id);
    if (!deviceId) {
      return res.status(400).json({
        success: false,
        message: 'Invalid device ID.',
      });
    }

    if (!isPlainObject(req.body)) {
      return res.status(400).json({
        success: false,
        message: 'Request body must be a JSON object.',
      });
    }

    const placeId = parsePositiveIntValue(req.body.placeId);
    if (!placeId) {
      return res.status(400).json({
        success: false,
        message: 'placeId must be a positive integer.',
      });
    }

    const outcome = await prisma.$transaction(async (tx) => {
      const device = await tx.device.findUnique({
        where: { id: deviceId },
        select: { id: true, status: true },
      });

      if (!device) {
        return { status: 404, message: 'Device not found.' };
      }

      if (device.status !== 'ASSIGNED') {
        return { status: 409, message: 'Only ASSIGNED devices can be reassigned.' };
      }

      const active = await tx.deviceAssignment.findFirst({
        where: { deviceId, returnedAt: null },
        select: { id: true, placeId: true, orgId: true },
      });

      if (!active) {
        return { status: 409, message: 'Device does not have an active assignment.' };
      }

      if (active.placeId === placeId) {
        return {
          status: 400,
          message: 'Device is already assigned to this location.',
        };
      }

      const targetPlace = await tx.place.findUnique({
        where: { id: placeId },
        select: {
          id: true,
          orgId: true,
          isActive: true,
          org: { select: { id: true, isActive: true } },
        },
      });

      if (!targetPlace) {
        return { status: 404, message: 'Place not found.' };
      }

      if (!targetPlace.isActive || !targetPlace.org.isActive) {
        return {
          status: 400,
          message: 'Place and its organization must be active.',
        };
      }

      const closed = await tx.deviceAssignment.updateMany({
        where: { id: active.id, returnedAt: null },
        data: { returnedAt: new Date(), returnReason: 'Reassigned' },
      });

      if (closed.count === 0) {
        throw makeStatusError(409, 'Device assignment changed concurrently.');
      }

      if (targetPlace.orgId !== active.orgId) {
        await tx.deviceAccess.deleteMany({ where: { deviceId } });
      }

      await tx.deviceAssignment.create({
        data: {
          deviceId,
          placeId: targetPlace.id,
          orgId: targetPlace.orgId,
        },
      });

      const full = await tx.device.findUnique({
        where: { id: deviceId },
        select: DEVICE_SELECT,
      });

      return {
        status: 200,
        data: formatDevice(full, { includeStreamUrl: true, includeHistory: false }),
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
    if (isUniqueViolation(err)) {
      return res.status(409).json({
        success: false,
        message: 'Device already has an active assignment.',
      });
    }
    return next(err);
  }
};

export const returnDevice = async (req, res, next) => {
  try {
    const deviceId = parsePositiveInt(req.params.id);
    if (!deviceId) {
      return res.status(400).json({
        success: false,
        message: 'Invalid device ID.',
      });
    }

    const body = req.body === undefined ? {} : req.body;
    if (!isPlainObject(body)) {
      return res.status(400).json({
        success: false,
        message: 'Request body must be a JSON object.',
      });
    }

    const reasonParsed = parseOptionalReturnReason(body.reason);
    if (reasonParsed.error) {
      return res.status(400).json({
        success: false,
        message: reasonParsed.error,
      });
    }

    const outcome = await prisma.$transaction(async (tx) => {
      const device = await tx.device.findUnique({
        where: { id: deviceId },
        select: { id: true, status: true },
      });

      if (!device) {
        return { status: 404, message: 'Device not found.' };
      }

      if (device.status !== 'ASSIGNED') {
        return { status: 409, message: 'Only ASSIGNED devices can be returned.' };
      }

      const updated = await tx.device.updateMany({
        where: { id: deviceId, status: 'ASSIGNED' },
        data: { status: 'RETURNED' },
      });

      if (updated.count === 0) {
        return { status: 409, message: 'Device is no longer ASSIGNED.' };
      }

      const closed = await tx.deviceAssignment.updateMany({
        where: { deviceId, returnedAt: null },
        data: { returnedAt: new Date(), returnReason: reasonParsed.value },
      });

      if (closed.count === 0) {
        throw makeStatusError(409, 'Device does not have an active assignment.');
      }

      await tx.deviceAccess.deleteMany({ where: { deviceId } });

      const full = await tx.device.findUnique({
        where: { id: deviceId },
        select: DEVICE_SELECT,
      });

      return {
        status: 200,
        data: formatDevice(full, { includeStreamUrl: true, includeHistory: false }),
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

export const returnDevices = async (req, res, next) => {
  try {
    if (!isPlainObject(req.body)) {
      return res.status(400).json({
        success: false,
        message: 'Request body must be a JSON object.',
      });
    }

    const idsParsed = parseDeviceIds(req.body.deviceIds);
    if (idsParsed.error) {
      return res.status(400).json({
        success: false,
        message: idsParsed.error,
      });
    }
    const deviceIds = idsParsed.value;

    const reasonParsed = parseOptionalReturnReason(req.body.reason);
    if (reasonParsed.error) {
      return res.status(400).json({
        success: false,
        message: reasonParsed.error,
      });
    }

    const outcome = await prisma.$transaction(async (tx) => {
      const devices = await tx.device.findMany({
        where: { id: { in: deviceIds } },
        select: { id: true, status: true },
      });

      if (devices.length !== deviceIds.length) {
        return { status: 404, message: 'One or more devices not found.' };
      }

      if (devices.some((device) => device.status !== 'ASSIGNED')) {
        return { status: 409, message: 'All devices must be ASSIGNED to return.' };
      }

      const updated = await tx.device.updateMany({
        where: { id: { in: deviceIds }, status: 'ASSIGNED' },
        data: { status: 'RETURNED' },
      });

      if (updated.count !== deviceIds.length) {
        throw makeStatusError(409, 'One or more devices are no longer ASSIGNED.');
      }

      const closed = await tx.deviceAssignment.updateMany({
        where: { deviceId: { in: deviceIds }, returnedAt: null },
        data: { returnedAt: new Date(), returnReason: reasonParsed.value },
      });

      if (closed.count !== deviceIds.length) {
        throw makeStatusError(409, 'One or more devices do not have an active assignment.');
      }

      await tx.deviceAccess.deleteMany({
        where: { deviceId: { in: deviceIds } },
      });

      const updatedDevices = await tx.device.findMany({
        where: { id: { in: deviceIds } },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: DEVICE_SELECT,
      });

      return {
        status: 200,
        data: {
          returnedCount: updatedDevices.length,
          items: updatedDevices.map((device) =>
            formatDevice(device, { includeStreamUrl: true, includeHistory: false })
          ),
        },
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

export const updateDeviceStatus = async (req, res, next) => {
  try {
    const deviceId = parsePositiveInt(req.params.id);
    if (!deviceId) {
      return res.status(400).json({
        success: false,
        message: 'Invalid device ID.',
      });
    }

    if (!isPlainObject(req.body) || typeof req.body.status !== 'string' || !DEVICE_STATUSES.has(req.body.status)) {
      return res.status(400).json({
        success: false,
        message: 'status must be a valid DeviceStatus.',
      });
    }
    const targetStatus = req.body.status;

    const outcome = await prisma.$transaction(async (tx) => {
      const existing = await tx.device.findUnique({
        where: { id: deviceId },
        select: { id: true, status: true },
      });

      if (!existing) {
        return { status: 404, message: 'Device not found.' };
      }

      if (existing.status === targetStatus) {
        const current = await tx.device.findUnique({
          where: { id: deviceId },
          select: DEVICE_SELECT,
        });
        return {
          status: 200,
          data: formatDevice(current, { includeStreamUrl: true, includeHistory: false }),
        };
      }

      const allowedTargets = ALLOWED_STATUS_TRANSITIONS[existing.status];
      if (!allowedTargets || !allowedTargets.has(targetStatus)) {
        return {
          status: 409,
          message: `Cannot change device status from ${existing.status} to ${targetStatus}.`,
        };
      }

      const updated = await tx.device.updateMany({
        where: { id: deviceId, status: existing.status },
        data: { status: targetStatus },
      });

      if (updated.count === 0) {
        return { status: 409, message: 'Device status changed concurrently.' };
      }

      const full = await tx.device.findUnique({
        where: { id: deviceId },
        select: DEVICE_SELECT,
      });

      return {
        status: 200,
        data: formatDevice(full, { includeStreamUrl: true, includeHistory: false }),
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

const ANALYTICS_RANGES = {
  '24h': 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
  '30d': 30 * 24 * 60 * 60 * 1000,
  all: null,
};

const toFiniteNumber = (value) => {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
};

const computeOhlc = (values, fallbackValue) => {
  if (values.length > 0) {
    let min = values[0];
    let max = values[0];
    for (let i = 1; i < values.length; i += 1) {
      if (values[i] < min) min = values[i];
      if (values[i] > max) max = values[i];
    }
    return {
      open: values[0],
      close: values[values.length - 1],
      min,
      max,
      sampleCount: values.length,
    };
  }
  if (fallbackValue !== null) {
    return {
      open: fallbackValue,
      close: fallbackValue,
      min: fallbackValue,
      max: fallbackValue,
      sampleCount: 1,
    };
  }
  return null;
};

export const getDeviceHealthAnalytics = async (req, res, next) => {
  try {
    const {
      range: rawRange = '7d',
      orgId: rawOrgId,
      placeId: rawPlaceId,
      search: rawSearch,
    } = req.query;

    if (typeof rawRange !== 'string' || !(rawRange in ANALYTICS_RANGES)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid range query parameter (must be 24h, 7d, 30d, or all).',
      });
    }

    const durationMs = ANALYTICS_RANGES[rawRange];
    const sinceDate = durationMs === null ? null : new Date(Date.now() - durationMs);

    const clauses = [await getDeviceFilter(req.user)];

    if (rawOrgId !== undefined && rawOrgId !== '' && req.user.role !== 'USER') {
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
      clauses.push({
        assignments: {
          some: { returnedAt: null, orgId },
        },
      });
    }

    if (rawPlaceId !== undefined && rawPlaceId !== '') {
      const placeId = parsePositiveInt(rawPlaceId);
      if (!placeId) {
        return res.status(400).json({
          success: false,
          message: 'Invalid placeId query parameter.',
        });
      }
      if (req.user.role === 'ADMIN') {
        const place = await prisma.place.findUnique({
          where: { id: placeId },
          select: { orgId: true },
        });
        if (!place) {
          return res.status(404).json({
            success: false,
            message: 'Place not found.',
          });
        }
        const assignedOrgIds = await getAdminAssignedOrgIds(req.user.id);
        if (!assignedOrgIds.includes(place.orgId)) {
          return res.status(404).json({
            success: false,
            message: 'Place not found.',
          });
        }
      }
      clauses.push({
        assignments: {
          some: { returnedAt: null, placeId },
        },
      });
    }

    if (rawSearch !== undefined && rawSearch !== '') {
      if (typeof rawSearch !== 'string') {
        return res.status(400).json({
          success: false,
          message: 'Invalid search query parameter.',
        });
      }
      const trimmed = rawSearch.trim();
      if (trimmed) {
        const escaped = escapeLikePattern(trimmed);
        clauses.push({
          OR: [
            { serialNo: { contains: escaped, mode: 'insensitive' } },
            { name: { contains: escaped, mode: 'insensitive' } },
          ],
        });
      }
    }

    const devices = await prisma.device.findMany({
      where: { AND: clauses },
      orderBy: [{ name: 'asc' }, { serialNo: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        serialNo: true,
        name: true,
        status: true,
        lastHealth: true,
        lastHealthAt: true,
        assignments: {
          where: { returnedAt: null },
          take: 1,
          orderBy: [{ assignedAt: 'desc' }, { id: 'desc' }],
          select: {
            org: { select: { id: true, name: true } },
            place: { select: { id: true, name: true, type: true } },
          },
        },
      },
    });

    if (devices.length === 0) {
      return res.status(200).json({
        success: true,
        data: {
          range: rawRange,
          since: sinceDate ? sinceDate.toISOString() : null,
          items: [],
        },
      });
    }

    const deviceIds = devices.map((d) => d.id);
    const commandWhere = {
      deviceId: { in: deviceIds },
      command: 'DEVICE_STATUS',
      status: 'SUCCESS',
      ...(sinceDate ? { completedAt: { gte: sinceDate } } : {}),
    };

    const commands = await prisma.deviceCommand.findMany({
      where: commandWhere,
      orderBy: [{ completedAt: 'asc' }, { id: 'asc' }],
      select: {
        deviceId: true,
        result: true,
      },
    });

    const buckets = new Map();
    for (const id of deviceIds) {
      buckets.set(id, { temp: [], cpu: [], ram: [] });
    }

    for (const cmd of commands) {
      const bucket = buckets.get(cmd.deviceId);
      const result = cmd.result;
      if (!bucket || !result || typeof result !== 'object' || Array.isArray(result)) continue;
      const temp = toFiniteNumber(result.cpu_temp_c);
      const cpu = toFiniteNumber(result.cpu_percent);
      const ram = toFiniteNumber(result.ram_percent);
      if (temp !== null) bucket.temp.push(temp);
      if (cpu !== null) bucket.cpu.push(cpu);
      if (ram !== null) bucket.ram.push(ram);
    }

    const items = devices.map((d) => {
      const bucket = buckets.get(d.id);
      const last = d.lastHealth && typeof d.lastHealth === 'object' && !Array.isArray(d.lastHealth)
        ? d.lastHealth
        : null;
      const active = d.assignments?.[0] ?? null;

      return {
        id: d.id,
        serialNo: d.serialNo,
        name: d.name,
        status: d.status,
        org: active?.org ?? null,
        place: active?.place ?? null,
        lastHealthAt: d.lastHealthAt,
        metrics: {
          temp: computeOhlc(bucket.temp, toFiniteNumber(last?.cpu_temp_c)),
          cpu: computeOhlc(bucket.cpu, toFiniteNumber(last?.cpu_percent)),
          ram: computeOhlc(bucket.ram, toFiniteNumber(last?.ram_percent)),
        },
      };
    });

    return res.status(200).json({
      success: true,
      data: {
        range: rawRange,
        since: sinceDate ? sinceDate.toISOString() : null,
        items,
      },
    });
  } catch (err) {
    return next(err);
  }
};
