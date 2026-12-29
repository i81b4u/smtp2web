const path = require('path');
const config = require('./config');
const { ensureDurableDirectory, writeJsonAtomic } = require('./durable-files');

function archiveDayForTimestamp(timestamp, timezone = 'UTC') {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(new Date(timestamp));
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function archiveTimestampForPayload(payload, fallbackTimestamp) {
  const receivedAt = payload?.meta?.receivedAt;
  return typeof receivedAt === 'string' && !Number.isNaN(Date.parse(receivedAt))
    ? receivedAt
    : fallbackTimestamp;
}

async function archivePayload(payload) {
  // When enabled, archiving stores successfully forwarded messages by day so
  // retention/compression scripts can work on whole date directories.
  if (!config.archive?.enabled) return;

  const forwardedAt = Date.parse(payload?.meta?.delivery?.forwardedAt);
  const now = new Date();
  const ts = Number.isNaN(forwardedAt) ? now.toISOString() : new Date(forwardedAt).toISOString();
  // Use the original receipt time across retries and intentional resends.
  // Callers without a receipt timestamp use the current processing time.
  const archiveTimestamp = archiveTimestampForPayload(payload, now.toISOString());
  const day = archiveDayForTimestamp(archiveTimestamp, config.archive.timezone ?? 'UTC');
  const dir = path.join(config.archive.path, day);

  await ensureDurableDirectory(dir);

  const id = payload?.meta?.messageId || 'unknown';
  // Include timestamp and queue id to keep archive filenames unique and stable.
  const file = path.join(
    dir,
    `${ts.replace(/[:.]/g, '-')}_${id}.json`
  );
  await writeJsonAtomic(file, payload);
}

module.exports = { archivePayload, archiveDayForTimestamp, archiveTimestampForPayload };
