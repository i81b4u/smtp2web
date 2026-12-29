const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const axios = require('axios');

test('HTTP acceptance is persisted before archiving starts', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'smtp2web-queue-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const spool = path.join(directory, 'spool');
  process.env.SMTP2WEB_CONFIG = path.join(directory, 'config.json');
  await fs.writeFile(process.env.SMTP2WEB_CONFIG, JSON.stringify({
    queue: { path: spool },
    archive: { enabled: true, path: path.join(directory, 'archive') },
    forwarder: { endpoint: 'http://receiver.example.test/mail', timeoutSeconds: 1 },
    log: { path: path.join(directory, 'smtp2web.log') }
  }));
  await fs.mkdir(spool);

  const messageId = randomUUID();
  const queuedFile = path.join(spool, `${messageId}.json`);
  await fs.writeFile(queuedFile, JSON.stringify({
    meta: { messageId, receivedAt: '2026-07-11T10:00:00.000Z' },
    mail: { subject: 'Test message' },
    session: { remoteAddress: '127.0.0.1', tls: true }
  }));

  axios.defaults.adapter = async () => ({ status: 200 });
  const archive = require('../archive');
  const archivePayload = archive.archivePayload;
  let checkpoint;
  archive.archivePayload = async payload => {
    checkpoint = JSON.parse(await fs.readFile(queuedFile, 'utf8'));
    await archivePayload(payload);
  };

  const { processQueueOnce } = require('../queue');
  await processQueueOnce();
  assert.equal(checkpoint.meta.messageId, messageId);
  assert.ok(checkpoint.meta.delivery?.forwardedAt);
  await assert.rejects(fs.access(queuedFile), { code: 'ENOENT' });
});
