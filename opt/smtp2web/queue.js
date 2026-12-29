const fs = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const config = require('./config');
const logger = require('./logger');
const { forward } = require('./forwarder');
const { archivePayload } = require('./archive');
const { readValidatedFile } = require('./validator');
const { validatePayload } = require('./validator-core');
const { ensureDurableDirectory, syncDirectory, writeJsonAtomic } = require('./durable-files');

const SPOOL = config.queue.path;
const QUARANTINE = path.join(SPOOL, 'quarantine');
const FAILED = config.queue.failedPath || path.join(SPOOL, 'failed');
const MAX_ATTEMPTS = config.queue.maxAttempts || 10;

let processing = false;
let retryTimer;
let queueDirectories;

// Queue directories are created lazily so a fresh installation can start with
// only the configured parent paths present.
function ensureQueueDirs() {
  // Wait for the same initialization across concurrent SMTP deliveries.
  queueDirectories ??= (async () => {
    await ensureDurableDirectory(SPOOL);
    await ensureDurableDirectory(QUARANTINE);
    await ensureDurableDirectory(FAILED);
  })().finally(() => { queueDirectories = undefined; });
  return queueDirectories;
}

function markDeliveryFailure(payload, err) {
  // Retry state lives in the queued payload so it survives service restarts.
  payload.meta ??= {};
  payload.meta.delivery ??= {};
  payload.meta.delivery.attempts = (payload.meta.delivery.attempts || 0) + 1;
  payload.meta.delivery.lastAttemptAt = new Date().toISOString();
  payload.meta.delivery.lastError = err.message;

  return payload.meta.delivery.attempts;
}

function markPermanentlyFailed(payload) {
  // Mark files moved to the failed queue so moving them back to the active
  // spool can be recognized as an intentional manual replay.
  payload.meta ??= {};
  payload.meta.delivery ??= {};
  payload.meta.delivery.failedAt = new Date().toISOString();
  payload.meta.delivery.failedReason = 'maxAttemptsExceeded';
}

function resetReplayFailureState(payload) {
  const delivery = payload?.meta?.delivery;

  if (!delivery?.failedAt) return false;

  // A failed payload moved back into the active spool is treated as a manual
  // replay. Clear retry bookkeeping while preserving forwardedAt so an
  // archive-only replay does not duplicate downstream HTTP delivery.
  delete delivery.attempts;
  delete delivery.lastAttemptAt;
  delete delivery.lastError;
  delete delivery.failedAt;
  delete delivery.failedReason;

  return true;
}

function markForwarded(payload) {
  // Once downstream HTTP delivery succeeds, keep that fact in the queue file so
  // archive retries do not send duplicate requests.
  payload.meta ??= {};
  payload.meta.delivery ??= {};
  payload.meta.delivery.forwardedAt ??= new Date().toISOString();
}

async function archiveForwardedPayload(payload) {
  if (!config.archive.enabled) return;

  // The queue item is removed only after this archive step succeeds.
  await archivePayload(payload);

  logger.info('archive', 'store', 'payload archived', {
    messageId: payload?.meta?.messageId
  });
}

async function processQueueOnce() {
  // Prevent overlapping timer and immediate-delivery runs from processing the
  // same spool files concurrently.
  if (processing) return;
  processing = true;
  try {
    await processQueue();
  } catch (err) {
    logger.error('queue', 'process', 'queue processing failed', {
      error: err.message
    });
  } finally {
    processing = false;
  }
}

async function enqueue(payload, { processImmediately = true } = {}) {
  // The queue filename is random and independent from untrusted mail headers.
  const id = crypto.randomUUID();
  payload.meta ??= {};
  payload.meta.messageId = id;

  await ensureQueueDirs();

  const file = path.join(SPOOL, `${id}.json`);

  await writeJsonAtomic(file, payload);

  logger.info('queue', 'enqueue', 'message queued', { messageId: id });

  // Try delivery immediately; the interval processor will handle later retries.
  if (processImmediately) processQueueOnce();
  return id;
}

async function replayArchive(file) {
  const payload = JSON.parse(await fs.readFile(file, 'utf8'));
  const validation = validatePayload(payload);
  if (!validation.valid) {
    throw new Error(`Invalid archive payload: ${validation.errors.join('; ')}`);
  }

  // An intentional resend is a new delivery and needs a fresh idempotency key.
  delete payload.meta.delivery;
  return enqueue(payload, { processImmediately: false });
}

async function processQueue() {
  await ensureQueueDirs();

  const files = await fs.readdir(SPOOL);

  for (const file of files) {
    if (!file.endsWith('.json')) continue;

    const full = path.join(SPOOL, file);
    const payload = await readValidatedFile(file, 'queue');
    if (!payload) continue;

    if (resetReplayFailureState(payload)) {
      logger.info('queue', 'replay', 'failed message replay started', {
        file,
        messageId: payload?.meta?.messageId
      });
    }

    // New mail triggers a full scan. Respect the retry interval even on
    // these extra passes, including after a restart or an archive failure.
    const lastAttempt = Date.parse(payload.meta.delivery?.lastAttemptAt);
    if (Date.now() - lastAttempt < config.queue.retryIntervalSeconds * 1000) {
      continue;
    }

    try {
      if (!payload?.meta?.delivery?.forwardedAt) {
        await forward(payload);
        markForwarded(payload);
        await writeJsonAtomic(full, payload);
      }

      // If archiving fails after forwarding, the persisted forwardedAt marker
      // lets the next pass retry archiving without another HTTP POST.
      await archiveForwardedPayload(payload);
      await fs.unlink(full);
      await syncDirectory(SPOOL);
      logger.info('queue', 'cleanup', 'message removed from queue', {
        messageId: payload?.meta?.messageId
      });
    } catch (err) {
      const attempts = markDeliveryFailure(payload, err);

      if (attempts >= MAX_ATTEMPTS) {
        // Preserve permanently failed payloads for manual inspection/replay.
        markPermanentlyFailed(payload);
        await writeJsonAtomic(full, payload);
        await fs.rename(full, path.join(FAILED, file));
        logger.error('queue', 'failed', 'delivery failed permanently', {
          file,
          messageId: payload?.meta?.messageId,
          attempts,
          error: err.message
        });
        continue;
      }

      await writeJsonAtomic(full, payload);
      logger.warn('queue', 'retry', 'delivery failed, will retry', {
        file,
        messageId: payload?.meta?.messageId,
        attempts,
        maxAttempts: MAX_ATTEMPTS,
        error: err.message
      });
    }
  }
}

function startQueueProcessor() {
  if (retryTimer) return retryTimer;

  retryTimer = setInterval(
    processQueueOnce,
    config.queue.retryIntervalSeconds * 1000
  );

  return retryTimer;
}

module.exports = { enqueue, processQueueOnce, replayArchive, startQueueProcessor };
