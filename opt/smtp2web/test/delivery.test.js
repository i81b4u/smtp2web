const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const axios = require('axios');
const { xml2js } = require('xml-js');
const { parseMail } = require('../mail');

let directory, spool;
test.before(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'smtp2web-delivery-'));
  spool = path.join(directory, 'spool');
  process.env.SMTP2WEB_CONFIG = path.join(directory, 'config.json');
  await fs.writeFile(process.env.SMTP2WEB_CONFIG, JSON.stringify({
    queue: { path: spool, retryIntervalSeconds: 15 },
    forwarder: { endpoint: 'http://receiver.example.test/mail', timeoutSeconds: 1 },
    log: { path: path.join(directory, 'smtp2web.log') }
  }));
});
test.after(() => fs.rm(directory, { recursive: true, force: true }));

async function message(subject) {
  const payload = await parseMail(Buffer.from([
    'From: A <a@example.org>', 'Subject: ' + subject,
    '123-Tracking: A & B', '123-Tracking: second',
    'Content-Type: text/plain; 123=foo', '', 'Body'
  ].join('\r\n')));
  payload.meta.messageId = randomUUID();
  payload.session = { remoteAddress: '127.0.0.1', tls: true };
  return payload;
}

test('XML uses fixed header elements and leaves the JSON payload intact', async t => {
  const config = require('../config');
  const { forward } = require('../forwarder');
  const payload = await message('Test');
  const original = structuredClone(payload);
  const post = t.mock.method(axios, 'post', async () => ({ status: 200 }));
  config.forwarder.format = 'xml';
  t.after(() => { delete config.forwarder.format; });
  await forward(payload);
  const [, body, options] = post.mock.calls[0].arguments;
  assert.match(options.headers['Content-Type'], /^application\/xml/);
  const { mail } = xml2js(body, { compact: true }).smtp2webMessage;
  const values = name => mail.headers.header.filter(h => h.name._text === name).map(h => h.value);
  assert.equal(values('subject')[0]._text, 'Test');
  assert.deepEqual(values('123-tracking').map(v => v._text), ['A & B', 'second']);
  assert.equal(values('from')[0].value.address._text, 'a@example.org');
  const param = values('content-type')[0].params.parameter;
  assert.equal(param.name._text, '123');
  assert.equal(param.value._text, 'foo');
  assert.deepEqual(payload, original);
  config.forwarder.format = 'json';
  await forward(payload);
  assert.deepEqual(post.mock.calls[1].arguments[1], original);
});

test('read errors leave mail for a later scan while other messages proceed', async t => {
  const { enqueue, processQueueOnce } = require('../queue');
  const { runValidator } = require('../validator');
  const id = await enqueue(await message('blocked'), { processImmediately: false });
  await enqueue(await message('ready'), { processImmediately: false });
  const file = path.join(spool, id + '.json');
  const read = fs.readFile;
  const original = await read(file, 'utf8');
  const failedRead = t.mock.method(fs, 'readFile', async (name, ...args) => {
    if (name === file) throw Object.assign(new Error('temporary read error'), { code: 'EIO' });
    return read(name, ...args);
  });
  const delivered = [];
  t.mock.method(axios, 'post', async (url, payload) => {
    delivered.push(payload.mail.subject);
    return { status: 200 };
  });
  await runValidator();
  await processQueueOnce();
  assert.equal(await read(file, 'utf8'), original);
  assert.deepEqual(delivered, ['ready']);
  failedRead.mock.restore();
  await processQueueOnce();
  assert.deepEqual(delivered, ['ready', 'blocked']);
});
