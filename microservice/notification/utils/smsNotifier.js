const axios = require('axios');

function formatSmsMessage(template, { title, place, time, severity, device }) {
  return String(template || '')
    .replace(/\{title\}/g, title || 'Alert')
    .replace(/\{place\}/g, place || 'Unknown Location')
    .replace(/\{time\}/g, time || '')
    .replace(/\{severity\}/g, severity || '')
    .replace(/\{device\}/g, device || '');
}

function createSmsNotifier(smsConfig, customHttpClient = axios) {
  async function sendSmsNotification({ mobile, title, place, time, severity, device }) {
    if (!smsConfig?.enabled) return false;
    const targetMobile = typeof mobile === 'string' ? mobile.trim() : '';
    if (!targetMobile) return false;

    const message = formatSmsMessage(smsConfig.template, {
      title,
      place,
      time,
      severity,
      device,
    });

    const response = await customHttpClient.get(smsConfig.apiUrl, {
      params: {
        auth: smsConfig.authKey,
        msisdn: targetMobile,
        senderid: smsConfig.senderId,
        message,
      },
      timeout: 10000,
    });

    console.log(`[SMSService] SMS sent (status=${response?.status || 200})`);
    return true;
  }

  return {
    sendSmsNotification,
    formatSmsMessage,
    isEnabled: () => Boolean(smsConfig?.enabled),
  };
}

module.exports = {
  createSmsNotifier,
  formatSmsMessage,
};
