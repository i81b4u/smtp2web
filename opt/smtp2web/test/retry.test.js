const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const axios = require('axios');

test('extra queue scans deliver new mail without accelerating retries', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'smtp2web-retry-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  process.env.SMTP2WEB_CONFIG = path.join(directory, 'config.json');
  await fs.writeFile(process.env.SMTP2WEB_CONFIG, JSON.stringify({
    queue: { path: path.join(directory, 'spool'), retryIntervalSeconds: 15 },
    forwarder: { endpoint: 'http://receiver.example.test/mail', timeoutSeconds: 1 },
    log: { path: path.join(directory, 'smtp2web.log') }
  }));

  const { enqueue, processQueueOnce } = require('../queue');
  const queueMail = subject => enqueue({
    meta: { receivedAt: new Date().toISOString() },
    mail: { subject },
    session: { remoteAddress: '127.0.0.1', tls: true }
  }, { processImmediately: false });

  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const attempts = [];
  t.mock.method(axios, 'post', async (url, payload) => {
    attempts.push(payload.mail.subject);
    if (attempts.length === 1) throw new Error('Temporary outage');
    return { status: 200 };
  });

  await queueMail('first');
  await processQueueOnce();
  await queueMail('second');
  await processQueueOnce();
  t.mock.timers.tick(14999);
  await processQueueOnce();
  assert.deepEqual(attempts, ['first', 'second']);

  t.mock.timers.tick(1);
  await processQueueOnce();
  assert.deepEqual(attempts, ['first', 'second', 'first']);
});
