const nodemailer = require('nodemailer');

function createEmailNotifier(smtpConfig, customTransporter = null) {
  let transporter = customTransporter;

  if (!transporter && smtpConfig && smtpConfig.enabled) {
    const auth = smtpConfig.user ? { user: smtpConfig.user, pass: smtpConfig.pass } : undefined;
    transporter = nodemailer.createTransport({
      host: smtpConfig.host,
      port: smtpConfig.port,
      secure: smtpConfig.port === 465,
      auth,
    });
  }

  async function sendEmailNotification({ subject, html, emails }) {
    if (!transporter || !smtpConfig?.enabled) return false;
    const recipients = Array.isArray(emails)
      ? [...new Set(emails.map((e) => (typeof e === 'string' ? e.trim() : '')).filter(Boolean))]
      : [];

    if (recipients.length === 0) return false;

    const info = await transporter.sendMail({
      from: smtpConfig.from,
      to: recipients.join(','),
      subject,
      html,
    });

    console.log(`[EmailService] Email sent successfully (messageId=${info?.messageId || 'ok'}, recipientCount=${recipients.length})`);
    return true;
  }

  function close() {
    if (transporter && typeof transporter.close === 'function') {
      transporter.close();
    }
  }

  return {
    sendEmailNotification,
    close,
    isEnabled: () => Boolean(smtpConfig?.enabled && transporter),
  };
}

module.exports = {
  createEmailNotifier,
};
