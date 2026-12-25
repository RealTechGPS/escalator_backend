import path from 'node:path';
import { env } from '../config/env.js';
import { prisma } from '../config/prisma.js';
import { getAlertFilter, getDeviceFilter } from '../utils/access.js';
import { buildContentDisposition, resolveAlertMediaPath, streamAlertMedia } from '../utils/sftp.js';
import { getAdminAssignedOrgIds, parsePositiveInt } from './organization.controller.js';

const ALERT_TYPES = [
  'RUNNING_EMPTY',
  'PERSON_WAITING_IDLE',
  'ESCALATOR_USED_AS_STAIRS',
  'WALKING_DURING_MAINTENANCE',
  'LIFT_EMERGENCY',
  'MAINTENANCE_DETECTED',
  'OTHER',
];
const ALERT_TYPE_SET = new Set(ALERT_TYPES);

const ALERT_SEVERITIES = ['INFO', 'WARNING', 'CRITICAL'];
const ALERT_SEVERITY_SET = new Set(ALERT_SEVERITIES);

const ISO_DATE_REGEX =
  /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/i;

const ALERT_LIST_SELECT = {
  id: true,
  eventId: true,
  scenario: true,
  operatingMode: true,
  type: true,
  severity: true,
  title: true,
  description: true,
  occurredAt: true,
  receivedAt: true,
  notifiedAt: true,
  acknowledgedAt: true,
  imagePath: true,
  videoPath: true,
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
  device: {
    select: {
      id: true,
      serialNo: true,
      name: true,
    },
  },
};

const ALERT_DETAIL_ADMIN_SELECT = {
  ...ALERT_LIST_SELECT,
  rawPayload: true,
};

const ALERT_MEDIA_SELECT = {
  id: true,
  imagePath: true,
  videoPath: true,
  device: {
    select: {
      serialNo: true,
    },
  },
};

const formatAlert = (row, { includeRawPayload = false } = {}) => {
  const payload = {
    id: row.id,
    eventId: row.eventId,
    scenario: row.scenario,
    operatingMode: row.operatingMode,
    type: row.type,
    severity: row.severity,
    title: row.title,
    description: row.description,
    occurredAt: row.occurredAt,
    receivedAt: row.receivedAt,
    notifiedAt: row.notifiedAt,
    acknowledgedAt: row.acknowledgedAt,
    org: row.org,
    place: row.place,
    device: row.device,
    hasImage: Boolean(row.imagePath),
    hasVideo: Boolean(row.videoPath),
  };

  if (includeRawPayload) {
    payload.rawPayload = row.rawPayload ?? null;
  }

  return payload;
};

const parseIsoDateParam = (raw, label) => {
  if (raw === undefined) return { value: null };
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

const resolveOrgIdFilter = async (req, rawOrgId) => {
  if (req.user.role === 'USER' || rawOrgId === undefined) {
    return { value: null };
  }

  const orgId = parsePositiveInt(rawOrgId);
  if (!orgId) {
    return { status: 400, message: 'Invalid orgId query parameter.' };
  }

  if (req.user.role === 'ADMIN') {
    const assignedOrgIds = await getAdminAssignedOrgIds(req.user.id);
    if (!assignedOrgIds.includes(orgId)) {
      return { status: 404, message: 'Organization not found.' };
    }
  }

  return { value: orgId };
};

export const listAlerts = async (req, res, next) => {
  try {
    const {
      orgId: rawOrgId,
      placeId: rawPlaceId,
      deviceId: rawDeviceId,
      type: rawType,
      severity: rawSeverity,
      from: rawFrom,
      to: rawTo,
      page: rawPage,
      limit: rawLimit,
    } = req.query;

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

    const orgIdCheck = await resolveOrgIdFilter(req, rawOrgId);
    if (orgIdCheck.status) {
      return res.status(orgIdCheck.status).json({
        success: false,
        message: orgIdCheck.message,
      });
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

    let deviceId = null;
    if (rawDeviceId !== undefined) {
      deviceId = parsePositiveInt(rawDeviceId);
      if (!deviceId) {
        return res.status(400).json({
          success: false,
          message: 'Invalid deviceId query parameter.',
        });
      }
    }

    let type = null;
    if (rawType !== undefined) {
      if (typeof rawType !== 'string' || !ALERT_TYPE_SET.has(rawType)) {
        return res.status(400).json({
          success: false,
          message: 'Invalid type query parameter.',
        });
      }
      type = rawType;
    }

    let severity = null;
    if (rawSeverity !== undefined) {
      if (typeof rawSeverity !== 'string' || !ALERT_SEVERITY_SET.has(rawSeverity)) {
        return res.status(400).json({
          success: false,
          message: 'Invalid severity query parameter.',
        });
      }
      severity = rawSeverity;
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

    const scopeFilter = await getAlertFilter(req.user);
    const clauses = [scopeFilter];

    if (orgIdCheck.value !== null) clauses.push({ orgId: orgIdCheck.value });
    if (placeId !== null) clauses.push({ placeId });
    if (deviceId !== null) clauses.push({ deviceId });
    if (type !== null) clauses.push({ type });
    if (severity !== null) clauses.push({ severity });
    if (fromParsed.value || toParsed.value) {
      const occurredAt = {};
      if (fromParsed.value) occurredAt.gte = fromParsed.value;
      if (toParsed.value) occurredAt.lte = toParsed.value;
      clauses.push({ occurredAt });
    }

    const where = { AND: clauses };

    const [rows, total] = await Promise.all([
      prisma.alert.findMany({
        where,
        orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
        select: ALERT_LIST_SELECT,
      }),
      prisma.alert.count({ where }),
    ]);

    return res.status(200).json({
      success: true,
      data: {
        items: rows.map((row) => formatAlert(row)),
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

export const getAlertSummary = async (req, res, next) => {
  try {
    const { from: rawFrom, to: rawTo, orgId: rawOrgId } = req.query;

    const orgIdCheck = await resolveOrgIdFilter(req, rawOrgId);
    if (orgIdCheck.status) {
      return res.status(orgIdCheck.status).json({
        success: false,
        message: orgIdCheck.message,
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

    const now = new Date();
    const toDate = toParsed.value ?? now;
    const fromDate =
      fromParsed.value ?? new Date(toDate.getTime() - 7 * 24 * 60 * 60 * 1000);

    if (fromDate > toDate) {
      return res.status(400).json({
        success: false,
        message: 'Query parameter "from" must be earlier than or equal to "to".',
      });
    }

    const scopeFilter = await getAlertFilter(req.user);
    const baseClauses = [scopeFilter];
    if (orgIdCheck.value !== null) baseClauses.push({ orgId: orgIdCheck.value });

    const rangeWhere = {
      AND: [...baseClauses, { occurredAt: { gte: fromDate, lte: toDate } }],
    };

    const last24hStart = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const last24hWhere = {
      AND: [...baseClauses, { occurredAt: { gte: last24hStart, lte: now } }],
    };

    const [
      total,
      severityGroups,
      typeGroups,
      last24hTotal,
      last24hCritical,
      topPlaceGroups,
    ] = await Promise.all([
      prisma.alert.count({ where: rangeWhere }),
      prisma.alert.groupBy({
        by: ['severity'],
        where: rangeWhere,
        _count: { _all: true },
      }),
      prisma.alert.groupBy({
        by: ['type'],
        where: rangeWhere,
        _count: { _all: true },
      }),
      prisma.alert.count({ where: last24hWhere }),
      prisma.alert.count({
        where: {
          AND: [...last24hWhere.AND, { severity: 'CRITICAL' }],
        },
      }),
      prisma.alert.groupBy({
        by: ['placeId'],
        where: rangeWhere,
        _count: { _all: true },
        orderBy: { _count: { placeId: 'desc' } },
        take: 5,
      }),
    ]);

    const bySeverity = { INFO: 0, WARNING: 0, CRITICAL: 0 };
    for (const group of severityGroups) {
      if (group.severity in bySeverity) {
        bySeverity[group.severity] = group._count._all;
      }
    }

    const byType = {};
    for (const alertType of ALERT_TYPES) {
      byType[alertType] = 0;
    }
    for (const group of typeGroups) {
      if (group.type in byType) {
        byType[group.type] = group._count._all;
      }
    }

    let topPlaces = [];
    if (topPlaceGroups.length > 0) {
      const placeIds = topPlaceGroups.map((g) => g.placeId);
      const places = await prisma.place.findMany({
        where: { id: { in: placeIds } },
        select: { id: true, name: true, type: true },
      });
      const placeById = new Map(places.map((p) => [p.id, p]));
      topPlaces = topPlaceGroups.map((g) => {
        const place = placeById.get(g.placeId);
        return {
          id: g.placeId,
          name: place?.name ?? null,
          type: place?.type ?? null,
          count: g._count._all,
        };
      });
    }

    return res.status(200).json({
      success: true,
      data: {
        total,
        bySeverity,
        byType,
        last24h: {
          total: last24hTotal,
          critical: last24hCritical,
        },
        topPlaces,
      },
    });
  } catch (err) {
    return next(err);
  }
};

export const getAlertById = async (req, res, next) => {
  try {
    const id = parsePositiveInt(req.params.id);
    if (!id) {
      return res.status(400).json({
        success: false,
        message: 'Invalid alert ID.',
      });
    }

    const isSuperAdmin = req.user.role === 'SUPER_ADMIN';
    const scopeFilter = await getAlertFilter(req.user);

    const alert = await prisma.alert.findFirst({
      where: { AND: [{ id }, scopeFilter] },
      select: isSuperAdmin ? ALERT_DETAIL_ADMIN_SELECT : ALERT_LIST_SELECT,
    });

    if (!alert) {
      return res.status(404).json({
        success: false,
        message: 'Alert not found.',
      });
    }

    return res.status(200).json({
      success: true,
      data: formatAlert(alert, { includeRawPayload: isSuperAdmin }),
    });
  } catch (err) {
    return next(err);
  }
};

const createAlertMediaHandler = (kind) => async (req, res, next) => {
  try {
    const id = parsePositiveInt(req.params.id);
    if (!id) {
      return res.status(400).json({
        success: false,
        message: 'Invalid alert ID.',
      });
    }

    if (!env.sftp.enabled) {
      return res.status(503).json({
        success: false,
        message: 'Media service is not configured.',
      });
    }

    const scopeFilter = await getAlertFilter(req.user);
    const alert = await prisma.alert.findFirst({
      where: { AND: [{ id }, scopeFilter] },
      select: ALERT_MEDIA_SELECT,
    });

    if (!alert) {
      return res.status(404).json({
        success: false,
        message: 'Alert not found.',
      });
    }

    const storedPath = kind === 'image' ? alert.imagePath : alert.videoPath;
    if (!storedPath) {
      return res.status(404).json({
        success: false,
        message: kind === 'image' ? 'Image not available for this alert.' : 'Video not available for this alert.',
      });
    }

    const mediaDir = kind === 'image' ? env.sftp.imageDir : env.sftp.videoDir;
    const remotePath = resolveAlertMediaPath({
      basePath: env.sftp.basePath,
      serialNo: alert.device?.serialNo,
      storedPath,
      mediaDir,
      imageDir: env.sftp.imageDir,
      videoDir: env.sftp.videoDir,
    });

    if (!remotePath) {
      console.error(`[AlertMedia] alertId=${id} error=INVALID_STORED_PATH`);
      return res.status(404).json({
        success: false,
        message: 'Media file not available.',
      });
    }

    const wantsDownload = req.query.download === '1' || req.query.download === 'true';
    if (wantsDownload && req.user.role === 'USER') {
      return res.status(403).json({
        success: false,
        message: 'You do not have permission to download media.',
      });
    }

    const contentDisposition = wantsDownload
      ? buildContentDisposition(path.posix.basename(remotePath))
      : 'inline';

    await streamAlertMedia({ req, res, alertId: id, remotePath, contentDisposition });
    return undefined;
  } catch (err) {
    return next(err);
  }
};

export const streamAlertImage = createAlertMediaHandler('image');
export const streamAlertVideo = createAlertMediaHandler('video');

const DAILY_COUNT_SORT_FIELDS = new Set(['serialNo', 'events', 'alerts']);

export const getDailyEventCounts = async (req, res, next) => {
  try {
    const {
      from: rawFrom,
      to: rawTo,
      orgId: rawOrgId,
      placeId: rawPlaceId,
      deviceId: rawDeviceId,
      sortBy: rawSortBy = 'events',
      sortOrder: rawSortOrder = 'desc',
      page: rawPage,
      limit: rawLimit,
    } = req.query;

    const page = rawPage === undefined ? 1 : parsePositiveInt(rawPage);
    if (!page) {
      return res.status(400).json({ success: false, message: 'Invalid page query parameter.' });
    }

    const limit = rawLimit === undefined ? 20 : parsePositiveInt(rawLimit, 100);
    if (!limit) {
      return res.status(400).json({
        success: false,
        message: 'Invalid limit query parameter (must be 1 to 100).',
      });
    }

    if (typeof rawSortBy !== 'string' || !DAILY_COUNT_SORT_FIELDS.has(rawSortBy)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid sortBy query parameter (must be serialNo, events, or alerts).',
      });
    }

    if (rawSortOrder !== 'asc' && rawSortOrder !== 'desc') {
      return res.status(400).json({
        success: false,
        message: 'Invalid sortOrder query parameter (must be asc or desc).',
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

    const orgIdCheck = await resolveOrgIdFilter(req, rawOrgId);
    if (orgIdCheck.status) {
      return res.status(orgIdCheck.status).json({
        success: false,
        message: orgIdCheck.message,
      });
    }

    let placeId = null;
    if (rawPlaceId !== undefined && rawPlaceId !== '') {
      placeId = parsePositiveInt(rawPlaceId);
      if (!placeId) {
        return res.status(400).json({ success: false, message: 'Invalid placeId query parameter.' });
      }
      if (req.user.role === 'ADMIN') {
        const place = await prisma.place.findUnique({
          where: { id: placeId },
          select: { orgId: true },
        });
        const assignedOrgIds = await getAdminAssignedOrgIds(req.user.id);
        if (!place || !assignedOrgIds.includes(place.orgId)) {
          return res.status(404).json({ success: false, message: 'Place not found.' });
        }
      }
    }

    let deviceId = null;
    if (rawDeviceId !== undefined && rawDeviceId !== '') {
      deviceId = parsePositiveInt(rawDeviceId);
      if (!deviceId) {
        return res.status(400).json({ success: false, message: 'Invalid deviceId query parameter.' });
      }
    }

    const scopeFilter = await getDeviceFilter(req.user);
    const deviceClauses = [scopeFilter, { serialNo: { not: '' } }];
    if (req.user.role === 'SUPER_ADMIN') {
      deviceClauses.push({ status: { not: 'RETIRED' } });
    }
    if (orgIdCheck.value !== null) {
      deviceClauses.push({ assignments: { some: { returnedAt: null, orgId: orgIdCheck.value } } });
    }
    if (placeId !== null) {
      deviceClauses.push({ assignments: { some: { returnedAt: null, placeId } } });
    }
    if (deviceId !== null) {
      deviceClauses.push({ id: deviceId });
    }

    const devices = await prisma.device.findMany({
      where: { AND: deviceClauses },
      select: {
        id: true,
        serialNo: true,
        name: true,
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
          summary: { totalDevices: 0, totalEvents: 0, totalAlerts: 0 },
          items: [],
          pagination: { page, limit, total: 0, totalPages: 0 },
        },
      });
    }

    const deviceIds = devices.map((d) => d.id);
    const alertBaseWhere = {
      deviceId: { in: deviceIds },
      ...(fromParsed.value || toParsed.value
        ? {
            occurredAt: {
              ...(fromParsed.value ? { gte: fromParsed.value } : {}),
              ...(toParsed.value ? { lte: toParsed.value } : {}),
            },
          }
        : {}),
    };

    const [eventGroups, alertGroups] = await Promise.all([
      prisma.alert.groupBy({
        by: ['deviceId'],
        where: alertBaseWhere,
        _count: { _all: true },
      }),
      prisma.alert.groupBy({
        by: ['deviceId'],
        where: { ...alertBaseWhere, severity: { in: ['WARNING', 'CRITICAL'] } },
        _count: { _all: true },
      }),
    ]);

    const eventsByDevice = new Map(eventGroups.map((g) => [g.deviceId, g._count._all]));
    const alertsByDevice = new Map(alertGroups.map((g) => [g.deviceId, g._count._all]));

    let totalEvents = 0;
    let totalAlerts = 0;
    const rows = devices.map((d) => {
      const eventsCount = eventsByDevice.get(d.id) ?? 0;
      const alertsCount = alertsByDevice.get(d.id) ?? 0;
      totalEvents += eventsCount;
      totalAlerts += alertsCount;
      const active = d.assignments?.[0] ?? null;
      return {
        deviceId: d.id,
        serialNo: d.serialNo,
        deviceName: d.name,
        place: active?.place ?? null,
        org: active?.org ?? null,
        eventsCount,
        alertsCount,
      };
    });

    const dir = rawSortOrder === 'asc' ? 1 : -1;
    rows.sort((a, b) => {
      if (rawSortBy === 'serialNo') {
        return a.serialNo.localeCompare(b.serialNo) * dir || a.deviceId - b.deviceId;
      }
      const field = rawSortBy === 'alerts' ? 'alertsCount' : 'eventsCount';
      if (a[field] !== b[field]) return (a[field] - b[field]) * dir;
      return a.serialNo.localeCompare(b.serialNo);
    });

    const total = rows.length;
    const start = (page - 1) * limit;
    const items = rows.slice(start, start + limit);

    return res.status(200).json({
      success: true,
      data: {
        summary: {
          totalDevices: total,
          totalEvents,
          totalAlerts,
        },
        items,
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
