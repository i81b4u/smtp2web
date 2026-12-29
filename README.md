# smtp2web

`smtp2web` is a TLS-enabled SMTP ingestion service. It accepts email over
SMTP, parses each message into structured JSON, queues it durably on disk, and
forwards it to an HTTP or HTTPS endpoint. XML can be generated at the forwarding
edge when a receiver requires it.

The repository is laid out as a root-relative Linux filesystem tree plus
`install.sh`, which installs the files into their production locations.

## Installed Layout

```text
/etc/smtp2web/config.json
/etc/smtp2web/certs/
/usr/local/bin/update-smtp2web-modules.sh
/opt/smtp2web/
/usr/local/bin/zip-smtp2web-archives.sh
/var/lib/smtp2web/spool/
/var/lib/smtp2web/spool/failed/
/var/lib/smtp2web/spool/quarantine/
/var/lib/smtp2web/archive/
/var/lib/smtp2web/debug/
/var/log/smtp2web/
```

Systemd units are installed under `/etc/systemd/system`:

```text
smtp2web.service
zip-smtp2web-archives.service
zip-smtp2web-archives.timer
```

## Requirements

- Linux with systemd
- Root privileges for installation
- Node.js 24 LTS or a newer supported LTS release
- npm
- `runuser` from `util-linux`
- OpenSSL
- `zip` and `flock` for archive compression
- A firewall that can restrict the SMTP listener to trusted sources

## Quick Install

```sh
git clone https://github.com/i81b4u/smtp2web.git
cd smtp2web
sudo ./install.sh
sudo /usr/local/bin/update-smtp2web-modules.sh
sudo editor /etc/smtp2web/config.json
sudo systemctl daemon-reload
sudo systemctl enable --now smtp2web.service
sudo systemctl enable --now zip-smtp2web-archives.timer
```

See [INSTALL.md](INSTALL.md) for detailed installation, update, firewall, and
verification steps and [changelog.md](changelog.md) for recent changes.

For later dependency refreshes, stop smtp2web before running the helper.
It installs the locked versions and verifies module access as the service
user. See [dependency maintenance](INSTALL.md#dependency-maintenance).

## TLS Certificates

The default configuration uses:

```text
/etc/smtp2web/certs/private.pem
/etc/smtp2web/certs/public.pem
/etc/smtp2web/certs/rootca.pem
```

If the configured key or certificate is missing or empty, `certs.js` generates a
self-signed SMTP certificate at startup. Production deployments should replace
the generated certificate with material from the organisation's CA. The private
key is installed as `root:smtp2web` with mode `0440`, so it is readable by the
service group and not world-readable.

## Queue And Delivery

Incoming messages are synced to `/var/lib/smtp2web/spool` before SMTP
acknowledgement. The queue records HTTP acceptance on disk before archiving.
The queue file is the source of truth until HTTP delivery succeeds and, when
enabled, archiving succeeds.

- Invalid JSON or structurally invalid spool files are moved to
  `spool/quarantine` without consuming delivery retries.
- Items that reach `queue.maxAttempts` due to forwarding or archive errors
  are moved to `spool/failed`.

If a spool file cannot be read, the queue and standalone validator leave it
in place for the next scan. Read errors do not consume delivery attempts.
Check the service log for repeated read warnings and verify file permissions
and storage health.

**Retry a failed message.** Move its JSON file from `spool/failed` back into the
active spool. The queue resets the retry counter and keeps the original message
UUID. If forwarding already succeeded, the preserved `forwardedAt` marker tells
the queue to resume at archiving.

**Resend a delivered message.** Run `replay-archive.js` on an archived JSON file.
The command creates a new queue entry with a fresh message UUID and idempotency
key when enabled. The [recovery and replay guide](INSTALL.md#recovery-and-replay)
has both commands.

Queued payload metadata includes `smtpEnvelope.mailFrom` and
`smtpEnvelope.rcptTo` when received from SMTP. These are the SMTP `MAIL FROM`
and `RCPT TO` envelope, distinct from the optional RFC message `From:` header,
which is never fabricated.

When incoming SMTP DATA exceeds `smtp.maxMessageBytes`, smtp2web rejects the
message, logs one size warning and drains the remaining data without queuing it.

## Raw SMTP Debug Copies

Set `debug.saveRawMessages` to `true` to save the exact pre-parser SMTP DATA
buffer as a unique `.eml` file in `debug.rawMessagePath`. The packaged path is
`/var/lib/smtp2web/debug`; its directory is mode `0700` and files are `0600`.
Write failures are logged but do not reject otherwise deliverable mail.

This stores complete email content and attachments. Enable it only for
controlled troubleshooting and protect and remove the data appropriately.

## HTTP Delivery Semantics

By default, smtp2web provides at-least-once delivery: any HTTP 2xx response,
including `200` and `202`, is treated as receiver acceptance. A network
failure after a receiver processes a request, or a crash before the service
saves HTTP acceptance, can result in duplicate delivery.

Use the final endpoint URL. smtp2web treats redirects as failed attempts and
retries the original POST. After a failure, the message waits at least
`queue.retryIntervalSeconds` before another automatic attempt, even when new
mail triggers a queue scan.

Receivers that support deduplication can opt in by setting
`forwarder.idempotency.enabled` to `true`. smtp2web then sends the stable queue
UUID in the `Idempotency-Key` header (or the configured
`forwarder.idempotency.header`). The receiver must record that value and return
a 2xx response for repeats without processing them again. This setting is off
by default, so existing receivers receive the same requests as before.

## XML forwarding

Set `forwarder.format` to `"xml"` to send XML over HTTP. The default is
`"json"`. The spool, archives and replay input always use JSON.

**Breaking change for XML receivers.** Each parsed header now has a
`header` element with `name` and `value` children. This keeps names such as
`123-tracking` valid as XML text. For example, the following fragment appears
under `/smtp2webMessage/mail`.

```xml
<headers>
  <header><name>subject</name><value>Test message</value></header>
  <header><name>123-tracking</name><value>ABC123</value></header>
  <header><name>123-tracking</name><value>DEF456</value></header>
</headers>
```

Update XPath expressions such as `mail/headers/subject` to
`mail/headers/header[name='subject']/value` relative to the document element.
Names are the normalized keys from MailParser. Each value in a repeated
header array gets its own entry. Structured values such as addresses retain
their nested fields. MIME parameters use `params/parameter/name` and
`params/parameter/value` inside the header value. The original
`mail.headerLines` field is unchanged.

## Payload Validation

smtp2web validates its own versioned payload contract before forwarding. It
requires durable metadata, a parsed mail object, and TLS session metadata, but
deliberately does not require or RFC-validate optional mail headers such as
`From`, `To`, or `Subject`. That keeps legitimate device-generated mail
compatible while still quarantining corrupt or manually malformed spool files.

New messages use schema version 1. Queue files created by earlier releases,
which have no schema version marker, remain valid for replay.

## Archive Compression

Delivered messages are archived by date under:

```text
/var/lib/smtp2web/archive/YYYY-MM-DD/
```

Archive files are written atomically, so the compression timer only ever sees
complete JSON payloads.

`archive.timezone` is an IANA timezone used only for the `YYYY-MM-DD` archive
directory (the packaged configuration uses `Europe/Amsterdam`). Timestamps
such as `meta.receivedAt` remain UTC. Bucketing uses the original receipt
timestamp across retries and archive resends. Configurations without this
setting use UTC.

`/usr/local/bin/zip-smtp2web-archives.sh` compresses archived JSON files into
date-local zip files and removes archive directories older than its retention
window. When enabled, the systemd timer runs it daily. The script uses the
packaged archive path. If you change `archive.path`, update the script to match.

## Logs

Application logs are newline-delimited JSON in:

```text
/var/log/smtp2web/smtp2web.log
```

Log rotation is configured by `/etc/logrotate.d/smtp2web`.

## Development Note

This repository was developed with assistance from OpenAI Codex for coding,
review, and troubleshooting.

From the repository root, install the locked dependencies and run the unit tests

```sh
npm --prefix opt/smtp2web ci --ignore-scripts
npm --prefix opt/smtp2web test
```

## Integration Tests

The integration suite is a black-box test of the SMTP and HTTP boundaries. It
starts an isolated smtp2web process with temporary TLS certificates, spool,
archive, log paths, and loopback ports. It uses `swaks` as an SMTP client and a
bundled Python HTTP listener as a controllable API gateway; it does not need
root, systemd, or a running production installation, and does not touch the
configured service or its data.

Prerequisites are Node.js dependencies (`npm ci`), Python 3, `swaks` with TLS support, `curl`,
and OpenSSL. Run it from `/opt/smtp2web` or this repository's application
directory:

```sh
npm run test:integration
```

The runner reports these scenarios as it executes them:

1. TLS 1.2 STARTTLS mail forwarded after HTTP `200`.
2. Plain SMTP rejected when TLS is required.
3. HTTP `202` accepted as asynchronous receiver acceptance.
4. HTTP `500` retained and retried until a later `200`.
5. Corrupt spool JSON moved directly to quarantine.
6. STARTTLS enforces the configured minimum and maximum TLS versions.
7. TLS 1.3 STARTTLS forwards the opt-in idempotency header.
8. Archive replay sends a fresh idempotency key.
9. HTTP `302` triggers a retry at the original endpoint with the same key.
10. Oversized SMTP DATA is rejected with a single size warning.

Temporary files are removed at the end of a run. To retain the generated
configuration, certificates, logs, and spool for troubleshooting, run:

```sh
SMTP2WEB_TEST_KEEP=1 npm run test:integration
```
