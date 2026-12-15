const fs = require('node:fs');
const path = require('node:path');
const { initializeApp, cert, getApps } = require('firebase-admin/app');
const { getMessaging } = require('firebase-admin/messaging');

const UNREGISTERED_ERROR_CODES = new Set([
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token',
]);

let firebaseInitialized = false;
let configuredChannelId = 'escalator_alerts';

function resolveServiceAccountPath(configuredPath) {
  if (!configuredPath) return null;
  if (path.isAbsolute(configuredPath)) return configuredPath;
  return path.resolve(__dirname, '../../../', configuredPath);
}

function initFirebase(serviceAccountPath, channelId = 'escalator_alerts') {
  configuredChannelId = channelId || 'escalator_alerts';
  const resolved = resolveServiceAccountPath(serviceAccountPath);

  if (!resolved || !fs.existsSync(resolved)) {
    firebaseInitialized = false;
    console.warn('[PushService] Firebase service account file not found. FCM push disabled.');
    return false;
  }

  try {
    if (getApps().length === 0) {
      const raw = fs.readFileSync(resolved, 'utf8');
      const serviceAccount = JSON.parse(raw);
      initializeApp({
        credential: cert(serviceAccount),
      });
    }
    firebaseInitialized = true;
    console.log('[PushService] Firebase Admin initialized successfully.');
    return true;
  } catch (err) {
    firebaseInitialized = false;
    console.error(`[PushService] Firebase Admin initialization failed: ${err.message}`);
    return false;
  }
}

function sanitizeData(data) {
  const out = {};
  for (const [key, value] of Object.entries(data || {})) {
    if (value === null || value === undefined) continue;
    out[key] = String(value);
  }
  return out;
}

function chunkArray(items, chunkSize) {
  const batches = [];
  for (let i = 0; i < items.length; i += chunkSize) {
    batches.push(items.slice(i, i + chunkSize));
  }
  return batches;
}

function isInvalidTokenError(error) {
  if (!error) return false;
  if (UNREGISTERED_ERROR_CODES.has(error.code)) return true;
  const msg = String(error.message || '').toLowerCase();
  return msg.includes('not a valid fcm registration token') || msg.includes('requested entity was not found');
}

async function sendFCMMultipleUser({ tokens, title, body, data, tag, channelId }, customMessaging = null) {
  if (!customMessaging && !firebaseInitialized) {
    console.warn('[PushService] Firebase not initialized. Skipping FCM.');
    return { successCount: 0, failureCount: 0, invalidTokens: [] };
  }

  const validTokens = Array.isArray(tokens)
    ? [...new Set(tokens.filter((t) => typeof t === 'string' && t.trim()).map((t) => t.trim()))]
    : [];

  if (validTokens.length === 0) {
    return { successCount: 0, failureCount: 0, invalidTokens: [] };
  }

  const messaging = customMessaging || getMessaging();
  const batches = chunkArray(validTokens, 500);
  const invalidTokens = [];
  let totalSuccess = 0;
  let totalFailure = 0;

  for (const batch of batches) {
    const message = {
      notification: { title, body },
      data: sanitizeData({ title, body, ...data }),
      tokens: batch,
      android: {
        priority: 'high',
        notification: {
          title,
          body,
          sound: 'alert',
          channelId: channelId || configuredChannelId,
          tag,
        },
      },
      apns: {
        payload: {
          aps: {
            sound: 'alert.caf',
          },
        },
      },
    };

    const response = await messaging.sendEachForMulticast(message);
    totalSuccess += response.successCount || 0;
    totalFailure += response.failureCount || 0;

    if (response.failureCount > 0 && Array.isArray(response.responses)) {
      response.responses.forEach((r, idx) => {
        if (!r.success) {
          const code = r.error?.code || 'unknown';
          console.error(`[PushService] FCM token failed (code=${code})`);
          if (isInvalidTokenError(r.error)) {
            invalidTokens.push(batch[idx]);
          }
        }
      });
    }
  }

  console.log(`[PushService] FCM Sent: ${totalSuccess}, Failed: ${totalFailure}, Invalid: ${invalidTokens.length}`);
  return {
    successCount: totalSuccess,
    failureCount: totalFailure,
    invalidTokens,
  };
}

module.exports = {
  initFirebase,
  isFirebaseEnabled: () => firebaseInitialized,
  sanitizeData,
  chunkArray,
  sendFCMMultipleUser,
};
