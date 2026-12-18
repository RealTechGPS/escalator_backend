const ANSI = {
  reset: '\x1b[0m',
  dim: '\x1b[2m',
  green: '\x1b[32m',
  cyan: '\x1b[36m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
};

const getStatusColor = (statusCode) => {
  if (statusCode >= 500) return ANSI.red;
  if (statusCode >= 400) return ANSI.yellow;
  if (statusCode >= 300) return ANSI.cyan;
  return ANSI.green;
};

const formatDurationMs = (startNs) => {
  const elapsedMs = Number(process.hrtime.bigint() - startNs) / 1e6;
  return `${elapsedMs.toFixed(1)}ms`;
};

/** Log each HTTP request with method, URL, status, latency, and authenticated user ID. */
export const requestLogger = (req, res, next) => {
  const startNs = process.hrtime.bigint();
  const useColor = Boolean(process.stdout.isTTY);

  const logRequest = (aborted) => {
    res.removeListener('finish', onFinish);
    res.removeListener('close', onClose);

    const timestamp = new Date().toISOString();
    const status = aborted ? 'ABORTED' : res.statusCode;
    const duration = formatDurationMs(startNs);
    const userTag = req.user?.id ? ` user=${req.user.id}` : '';
    const line = useColor
      ? `${ANSI.dim}[${timestamp}]${ANSI.reset} ${req.method} ${req.originalUrl} ${aborted ? ANSI.red : getStatusColor(res.statusCode)}${status}${ANSI.reset} ${ANSI.dim}${duration}${userTag}${ANSI.reset}`
      : `[${timestamp}] ${req.method} ${req.originalUrl} ${status} ${duration}${userTag}`;

    console.log(line);
  };

  const onFinish = () => logRequest(false);
  const onClose = () => {
    if (!res.writableFinished) {
      logRequest(true);
    }
  };

  res.on('finish', onFinish);
  res.on('close', onClose);

  next();
};
