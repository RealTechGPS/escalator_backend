function escapeHtml(value) {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function getSeverityColor(severity) {
  if (severity === 'CRITICAL') return '#c53030';
  if (severity === 'WARNING') return '#dd6b20';
  return '#2b6cb0';
}

function getAlertEmailTemplate({
  title,
  severity,
  type,
  placeName,
  orgName,
  deviceName,
  formattedTime,
  description,
}) {
  const accentColor = getSeverityColor(severity);
  const safeTitle = escapeHtml(title || type || 'Alert');
  const safeSeverity = escapeHtml(severity || 'WARNING');
  const safeType = escapeHtml(type || '');
  const safePlace = escapeHtml(placeName || 'Unknown Place');
  const safeOrg = escapeHtml(orgName || '');
  const safeDevice = escapeHtml(deviceName || '');
  const safeTime = escapeHtml(formattedTime || '');
  const safeDesc = description
    ? `<tr>
        <td style="padding: 10px; border-bottom: 1px solid #e2e8f0; color: #4a5568; font-weight: bold;">Details</td>
        <td style="padding: 10px; border-bottom: 1px solid #e2e8f0; color: #1a202c;">${escapeHtml(description)}</td>
      </tr>`
    : '';

  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <style>
    body { font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif; background-color: #f7fafc; margin: 0; padding: 20px; }
    .container { max-width: 600px; margin: 0 auto; background-color: #ffffff; border-radius: 8px; overflow: hidden; box-shadow: 0 4px 6px rgba(0, 0, 0, 0.1); }
    .header { background-color: ${accentColor}; color: #ffffff; padding: 20px; text-align: center; font-size: 20px; font-weight: bold; }
    .content { padding: 28px; }
    .intro { font-size: 16px; color: #2d3748; margin-bottom: 20px; line-height: 1.5; }
    .table-container { width: 100%; border-collapse: collapse; margin-top: 16px; }
    .footer { background-color: #edf2f7; color: #718096; padding: 14px; text-align: center; font-size: 12px; }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">${safeSeverity}: ${safeTitle}</div>
    <div class="content">
      <div class="intro">
        <strong>${safeTitle}</strong> detected at <strong>${safePlace}</strong> on ${safeTime}.
      </div>
      <table class="table-container">
        <tr>
          <td style="padding: 10px; border-bottom: 1px solid #e2e8f0; color: #4a5568; font-weight: bold; width: 35%;">Organization</td>
          <td style="padding: 10px; border-bottom: 1px solid #e2e8f0; color: #1a202c;">${safeOrg}</td>
        </tr>
        <tr>
          <td style="padding: 10px; border-bottom: 1px solid #e2e8f0; color: #4a5568; font-weight: bold;">Location</td>
          <td style="padding: 10px; border-bottom: 1px solid #e2e8f0; color: #1a202c;">${safePlace}</td>
        </tr>
        <tr>
          <td style="padding: 10px; border-bottom: 1px solid #e2e8f0; color: #4a5568; font-weight: bold;">Device</td>
          <td style="padding: 10px; border-bottom: 1px solid #e2e8f0; color: #1a202c;">${safeDevice}</td>
        </tr>
        <tr>
          <td style="padding: 10px; border-bottom: 1px solid #e2e8f0; color: #4a5568; font-weight: bold;">Alert Type</td>
          <td style="padding: 10px; border-bottom: 1px solid #e2e8f0; color: #1a202c;">${safeType}</td>
        </tr>
        <tr>
          <td style="padding: 10px; border-bottom: 1px solid #e2e8f0; color: #4a5568; font-weight: bold;">Occurred At</td>
          <td style="padding: 10px; border-bottom: 1px solid #e2e8f0; color: #1a202c;">${safeTime}</td>
        </tr>
        ${safeDesc}
      </table>
    </div>
    <div class="footer">
      Automated Escalator and Lift Monitoring Alert. Please do not reply.
    </div>
  </div>
</body>
</html>`;
}

module.exports = {
  escapeHtml,
  getAlertEmailTemplate,
};
