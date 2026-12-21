import path from 'node:path';
import { env } from '../config/env.js';
import { prisma } from '../config/prisma.js';
import { getDeviceFilter } from '../utils/access.js';
import {
  buildContentDisposition,
  isValidMediaFileName,
  listDeviceMediaFiles,
  resolveGalleryMediaPath,
  streamSftpFile,
} from '../utils/sftp.js';
import { getAdminAssignedOrgIds, parsePositiveInt } from './organization.controller.js';

const ISO_DATE_REGEX =
  /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/i;

const VALID_KINDS = new Set(['image', 'video']);
const POSTER_TIME_WINDOW_MS = 60_000;

const getFileStem = (name) => path.posix.basename(String(name || ''), path.posix.extname(String(name || '')));

/**
 * Pair videos with eligible image posters (1-to-1: each image used at most once).
 * Pass 1: exact filename stem match (case-sensitive).
 * Pass 2: nearest-in-time unused image within 60 s.
 * Both inputs must already be filtered by role scope and handover cutoff.
 */
export const pairVideoPosters = (videos, images) => {
  const usedImages = new Set();
  const result = new Map();

  const imageByStem = new Map();
  for (const img of images) {
    const stem = getFileStem(img.name);
    if (!imageByStem.has(stem)) {
      imageByStem.set(stem, img);
    }
  }

  // Pass 1: exact stem match.
  const unmatchedVideos = [];
  for (const vid of videos) {
    const candidate = imageByStem.get(getFileStem(vid.name));
    if (candidate && !usedImages.has(candidate.name)) {
      usedImages.add(candidate.name);
      result.set(vid.name, candidate.name);
    } else {
      unmatchedVideos.push(vid);
    }
  }

  // Pass 2: nearest-in-time within 60 s.
  for (const vid of unmatchedVideos) {
    let bestImg = null;
    let bestDiff = Infinity;
    for (const img of images) {
      if (usedImages.has(img.name)) continue;
      const diff = Math.abs(img.mtimeMs - vid.mtimeMs);
      if (diff <= POSTER_TIME_WINDOW_MS && diff < bestDiff) {
        bestDiff = diff;
        bestImg = img;
      }
    }
    if (bestImg) {
      usedImages.add(bestImg.name);
      result.set(vid.name, bestImg.name);
    } else {
      result.set(vid.name, null);
    }
  }

  return result;
};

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

  let cutoffMs = null;
  if (user.role !== 'SUPER_ADMIN') {
    const cutoffDate = await getMediaCutoff(device.id, activeAssignment.org.id);
    cutoffMs = cutoffDate ? cutoffDate.getTime() : null;
  }

  return {
    device,
    cutoffMs,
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

    if (!env.sftp.enabled) {
      return res.status(503).json({
        success: false,
        message: 'Media service is not configured.',
      });
    }

    const authorized = await resolveAuthorizedDevice(req.user, deviceId);
    if (!authorized) {
      return res.status(404).json({
        success: false,
        message: 'Device not found.',
      });
    }

    let listing;
    try {
      listing = await listDeviceMediaFiles({
        serialNo: authorized.device.serialNo,
        kind: rawKind,
        deviceId,
        sftpConfig: env.sftp,
      });
    } catch (err) {
      if (err?.code === 'SFTP_BUSY') {
        return res.status(503).json({
          success: false,
          message: 'Media service is busy. Please try again shortly.',
        });
      }
      return res.status(502).json({
        success: false,
        message: 'Unable to retrieve media from server.',
      });
    }

    const fromMs = fromParsed.value ? fromParsed.value.getTime() : null;
    const toMs = toParsed.value ? toParsed.value.getTime() : null;
    const cutoffMs = authorized.cutoffMs;

    // Apply role assignment cutoff and date range AFTER reading from the shared metadata cache.
    const filtered = listing.files.filter((item) => {
      if (cutoffMs !== null && item.mtimeMs < cutoffMs) return false;
      if (fromMs !== null && item.mtimeMs < fromMs) return false;
      if (toMs !== null && item.mtimeMs > toMs) return false;
      return true;
    });

    const total = filtered.length;
    const start = (page - 1) * limit;
    const pageSlice = filtered.slice(start, start + limit);

    let posterMap = null;
    if (rawKind === 'video' && pageSlice.length > 0) {
      try {
        const imgListing = await listDeviceMediaFiles({
          serialNo: authorized.device.serialNo,
          kind: 'image',
          deviceId,
          sftpConfig: env.sftp,
        });
        // Apply the exact same handover cutoff to candidate poster images before pairing.
        const eligibleImages = cutoffMs === null
          ? imgListing.files
          : imgListing.files.filter((img) => img.mtimeMs >= cutoffMs);
        posterMap = pairVideoPosters(filtered, eligibleImages);
      } catch {
        posterMap = null;
      }
    }

    const items = pageSlice.map((item) => ({
      name: item.name,
      kind: item.kind,
      size: item.size,
      modifiedAt: item.modifiedAt,
      contentType: item.contentType,
      ...(rawKind === 'video' ? { posterName: posterMap?.get(item.name) ?? null } : {}),
    }));

    return res.status(200).json({
      success: true,
      data: {
        items,
        pagination: {
          page,
          limit,
          total,
          totalPages: total === 0 ? 0 : Math.ceil(total / limit),
        },
        truncated: Boolean(listing.truncated),
      },
    });
  } catch (err) {
    return next(err);
  }
};

export const streamMediaFile = async (req, res, next) => {
  try {
    const deviceId = parsePositiveInt(req.params.deviceId);
    if (!deviceId) {
      return res.status(400).json({
        success: false,
        message: 'Invalid device ID.',
      });
    }

    const { kind, name } = req.params;
    if (!VALID_KINDS.has(kind)) {
      return res.status(400).json({
        success: false,
        message: 'Path parameter "kind" must be "image" or "video".',
      });
    }

    const nameCheck = isValidMediaFileName(name, kind);
    if (!nameCheck.valid) {
      return res.status(400).json({
        success: false,
        message: 'Invalid media file name.',
      });
    }

    const isDownload = String(req.query.download || '') === '1';
    if (isDownload && req.user.role === 'USER') {
      return res.status(403).json({
        success: false,
        message: 'Download is not permitted for your account.',
      });
    }

    if (!env.sftp.enabled) {
      return res.status(503).json({
        success: false,
        message: 'Media service is not configured.',
      });
    }

    const authorized = await resolveAuthorizedDevice(req.user, deviceId);
    if (!authorized) {
      return res.status(404).json({
        success: false,
        message: 'Device not found.',
      });
    }

    const remotePath = resolveGalleryMediaPath({
      basePath: env.sftp.basePath,
      serialNo: authorized.device.serialNo,
      kind,
      name,
      imageDir: env.sftp.imageDir,
      videoDir: env.sftp.videoDir,
    });

    if (!remotePath) {
      return res.status(400).json({
        success: false,
        message: 'Invalid media file name.',
      });
    }

    const cutoffMs = authorized.cutoffMs;
    const beforeStream =
      cutoffMs === null
        ? null
        : (stats) => {
            const mtimeMs = typeof stats?.mtime === 'number' ? stats.mtime * 1000 : 0;
            if (mtimeMs < cutoffMs) {
              return {
                allowed: false,
                status: 404,
                code: 'MEDIA_NOT_FOUND',
                message: 'Media file not found.',
              };
            }
            return { allowed: true };
          };

    await streamSftpFile({
      req,
      res,
      logTag: 'MediaGallery',
      idLabel: 'deviceId',
      resourceId: deviceId,
      remotePath,
      contentDisposition: buildContentDisposition(isDownload ? 'attachment' : 'inline', name),
      cacheControl: 'private, max-age=86400',
      enableConditionalCache: true,
      beforeStream,
      sftpConfig: env.sftp,
    });
    return undefined;
  } catch (err) {
    return next(err);
  }
};
