const day = 24 * 60 * 60 * 1000;
const brazilOffset = 3 * 60 * 60 * 1000;

function licenseDeadline(checkedAt, expiresAt) {
  if (expiresAt === null) return checkedAt + day;
  const lastDay = new Date(expiresAt - 1 - brazilOffset);
  const startOfExpiry = Date.UTC(lastDay.getUTCFullYear(), lastDay.getUTCMonth(), lastDay.getUTCDate(), 3);
  return checkedAt < startOfExpiry ? startOfExpiry : expiresAt;
}

function licenseExpiration(profile) {
  const billing = profile.billingCurrentPeriodEnd;
  const value = billing || profile.dataFimPlano;
  if (!value) return null;
  if (value instanceof Date && !Number.isFinite(value.getTime())) return 0;
  if (!billing || /^\d{4}-\d{2}-\d{2}$/.test(String(value))) {
    const date = value instanceof Date
      ? new Date(value.getTime() - brazilOffset).toISOString().slice(0, 10)
      : String(value).match(/^\d{4}-\d{2}-\d{2}/)?.[0];
    if (date) return Date.parse(`${date}T23:59:59.999-03:00`) + 1;
  }
  const time = new Date(value).getTime();
  return Number.isFinite(time) ? time + 1 : 0;
}

module.exports = { licenseDeadline, licenseExpiration };
