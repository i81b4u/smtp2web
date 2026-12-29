const fs = require('fs/promises');
const path = require('path');
const config = require('./config');
const logger = require('./logger');
const { validatePayload } = require('./validator-core');

const SPOOL = config.queue.path;
const QUARANTINE = path.join(SPOOL, 'quarantine');

let validating = false;
let validateTimer;

async function ensureQuarantineDir() {
  // Invalid queue files are preserved for inspection instead of deleted.
  await fs.mkdir(QUARANTINE, { recursive: true });
}

// Both the queue and the standalone validator must distinguish an unreadable
// file from a successfully read file whose contents are invalid.
async function readValidatedFile(file, component = 'validator') {
  const full = path.join(SPOOL, file);
  let contents;
  try {
    contents = await fs.readFile(full, 'utf8');
  } catch (err) {
    // Another scan may already have removed the item.
    if (err.code !== 'ENOENT') {
      logger.warn(component, 'read', 'spool read failed, will retry on next scan', {
        file, error: err.message
      });
    }
    return null;
  }

  let payload;
  let error;
  try {
    payload = JSON.parse(contents);
  } catch (err) {
    error = err.message;
  }
  if (!error) {
    const validation = validatePayload(payload);
    if (validation.valid) return payload;
    error = validation.errors.join('; ');
  }

  await ensureQuarantineDir();
  await fs.rename(full, path.join(QUARANTINE, file));
  logger.error(component, 'quarantine', 'invalid payload moved to quarantine', {
    file, error
  });
  return null;
}

async function runValidator() {
  // Avoid overlapping validation runs when the previous scan takes longer than
  // the configured interval.
  if (validating) return;
  validating = true;

  try {
    await ensureQuarantineDir();
    const files = await fs.readdir(SPOOL);

    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      await readValidatedFile(file);
    }
  } catch (err) {
    logger.error('validator', 'run', 'validator run failed', {
      error: err.message
    });
  } finally {
    validating = false;
  }
}

function startValidator() {
  if (validateTimer) return validateTimer;

  // The validator can be run as a separate long-lived process if desired.
  validateTimer = setInterval(
    runValidator,
    config.queue.validateIntervalSeconds * 1000
  );

  return validateTimer;
}

if (require.main === module) {
  startValidator();
}

module.exports = { readValidatedFile, runValidator, startValidator };
