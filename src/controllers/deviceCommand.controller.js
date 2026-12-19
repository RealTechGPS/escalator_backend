import crypto from 'node:crypto';
import { env } from '../config/env.js';
import { prisma } from '../config/prisma.js';
import { publishDeviceCommand } from '../config/rabbitmq.js';
import { parsePositiveInt } from './organization.controller.js';

const COMMAND_TYPES = new Set(['DEVICE_STATUS', 'CAMERA_TEMP_URL']);
const COMMAND_STATUSES = new Set([
  'PENDING',
  'RECEIVED',
  'ACCEPTED',
  'PROCESSING',
  'SUCCESS',
  'REJECTED',
  'FAILED',
  'EXPIRED',
  'TIMEOUT',
]);
const IN_FLIGHT_STATUSES = ['PENDING', 'RECEIVED', 'ACCEPTED', 'PROCESSING'];

const COMMAND_SELECT = {
  id: true,
  requestId: true,
  deviceId: true,
  command: true,
  status: true,
  step: true,
  errorCode: true,
  result: true,
  requestedAt: true,
  respondedAt: true,
  completedAt: true,
  deadlineAt: true,
};

const generateRequestId = () => `web-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;

const sanitizeCameraTempUrlResult = (row) => {
  if (!row.result || typeof row.result !== 'object' || Array.isArray(row.result)) {
    return null;
  }
  const canExposeUrl =
    row.status === 'SUCCESS' &&
    row.deadlineAt instanceof Date &&
    Date.now() < row.deadlineAt.getTime();

  if (canExposeUrl) {
    return row.result;
  }

  const copy = { ...row.result };
  delete copy.url;
  return copy;
};

const formatCommandCreated = (row) => ({
  id: row.id,
  requestId: row.requestId,
  deviceId: row.deviceId,
  command: row.command,
  status: row.status,
  step: row.step,
  errorCode: row.errorCode,
  requestedAt: row.requestedAt,
  respondedAt: row.respondedAt,
  completedAt: row.completedAt,
  deadlineAt: row.deadlineAt,
});

const formatCommandDetail = (row) => ({
  ...formatCommandCreated(row),
  result:
    row.command === 'CAMERA_TEMP_URL'
      ? sanitizeCameraTempUrlResult(row)
      : row.result ?? null,
});

const formatCommandHistoryItem = (row) => {
  const item = formatCommandCreated(row);
  if (row.command !== 'CAMERA_TEMP_URL') {
    item.result = row.result ?? null;
  }
  return item;
};

export const createDeviceCommand = async (req, res, next) => {
  try {
    const deviceId = parsePositiveInt(req.params.id);
    if (!deviceId) {
      return res.status(400).json({
        success: false,
        message: 'Invalid device ID.',
      });
    }

    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return res.status(400).json({
        success: false,
        message: 'Request body must be a JSON object.',
      });
    }

    const { command } = body;
    if (typeof command !== 'string' || !COMMAND_TYPES.has(command)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid command (must be DEVICE_STATUS or CAMERA_TEMP_URL).',
      });
    }

    const timeoutSeconds = env.commandResponseTimeoutSeconds || 60;

    // Commit the PENDING row BEFORE publishing so the worker never sees "row missing".
    const outcome = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${BigInt(deviceId)})`;

      const device = await tx.device.findUnique({
        where: { id: deviceId },
        select: { id: true, status: true },
      });

      if (!device) {
        return { status: 404, message: 'Device not found.' };
      }

      if (device.status !== 'ASSIGNED') {
        return {
          status: 409,
          message: 'Commands can only be sent to ASSIGNED devices.',
        };
      }

      const inFlight = await tx.deviceCommand.findFirst({
        where: {
          deviceId,
          command,
          status: { in: IN_FLIGHT_STATUSES },
        },
        orderBy: [{ requestedAt: 'desc' }, { id: 'desc' }],
        select: { requestId: true },
      });

      if (inFlight) {
        return {
          status: 409,
          message: `A ${command} command is already in progress for this device.`,
          data: { requestId: inFlight.requestId },
        };
      }

      const now = new Date();
      const deadlineAt = new Date(now.getTime() + timeoutSeconds * 1000);
      const requestId = generateRequestId();

      const created = await tx.deviceCommand.create({
        data: {
          requestId,
          deviceId,
          command,
          status: 'PENDING',
          requestedById: req.user.id,
          requestedAt: now,
          deadlineAt,
        },
        select: COMMAND_SELECT,
      });

      return { status: 202, data: created };
    });

    if (outcome.status !== 202) {
      const response = {
        success: false,
        message: outcome.message,
      };
      if (outcome.data) {
        response.data = outcome.data;
      }
      return res.status(outcome.status).json(response);
    }

    const created = outcome.data;

    try {
      await publishDeviceCommand({
        commandId: created.id,
        requestId: created.requestId,
      });
    } catch (pubErr) {
      console.error(
        `[DeviceCommand] Publish failed (deviceId=${deviceId}, requestId=${created.requestId}, reason=${pubErr?.reasonCode || pubErr?.code || 'QUEUE_UNAVAILABLE'})`
      );
      await prisma.deviceCommand
        .update({
          where: { id: created.id },
          data: {
            status: 'FAILED',
            errorCode: 'QUEUE_UNAVAILABLE',
            completedAt: new Date(),
          },
        })
        .catch(() => {});

      return res.status(503).json({
        success: false,
        message: 'Command queue is unavailable. Please try again later.',
      });
    }

    return res.status(202).json({
      success: true,
      data: formatCommandCreated(created),
    });
  } catch (err) {
    return next(err);
  }
};

export const getDeviceCommandByRequestId = async (req, res, next) => {
  try {
    const deviceId = parsePositiveInt(req.params.id);
    if (!deviceId) {
      return res.status(400).json({
        success: false,
        message: 'Invalid device ID.',
      });
    }

    const rawRequestId = req.params.requestId;
    if (
      typeof rawRequestId !== 'string' ||
      rawRequestId.trim() === '' ||
      rawRequestId.trim().length > 64
    ) {
      return res.status(400).json({
        success: false,
        message: 'Invalid requestId.',
      });
    }
    const requestId = rawRequestId.trim();

    const row = await prisma.deviceCommand.findFirst({
      where: { deviceId, requestId },
      select: COMMAND_SELECT,
    });

    if (!row) {
      return res.status(404).json({
        success: false,
        message: 'Command not found.',
      });
    }

    return res.status(200).json({
      success: true,
      data: formatCommandDetail(row),
    });
  } catch (err) {
    return next(err);
  }
};

export const listDeviceCommands = async (req, res, next) => {
  try {
    const deviceId = parsePositiveInt(req.params.id);
    if (!deviceId) {
      return res.status(400).json({
        success: false,
        message: 'Invalid device ID.',
      });
    }

    const {
      page: rawPage,
      limit: rawLimit,
      command: rawCommand,
      status: rawStatus,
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

    const where = { deviceId };

    if (rawCommand !== undefined) {
      if (typeof rawCommand !== 'string' || !COMMAND_TYPES.has(rawCommand)) {
        return res.status(400).json({
          success: false,
          message: 'Invalid command query parameter.',
        });
      }
      where.command = rawCommand;
    }

    if (rawStatus !== undefined) {
      if (typeof rawStatus !== 'string' || !COMMAND_STATUSES.has(rawStatus)) {
        return res.status(400).json({
          success: false,
          message: 'Invalid status query parameter.',
        });
      }
      where.status = rawStatus;
    }

    const device = await prisma.device.findUnique({
      where: { id: deviceId },
      select: { id: true },
    });
    if (!device) {
      return res.status(404).json({
        success: false,
        message: 'Device not found.',
      });
    }

    const [rows, total] = await Promise.all([
      prisma.deviceCommand.findMany({
        where,
        orderBy: [{ requestedAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
        select: COMMAND_SELECT,
      }),
      prisma.deviceCommand.count({ where }),
    ]);

    return res.status(200).json({
      success: true,
      data: {
        items: rows.map(formatCommandHistoryItem),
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
