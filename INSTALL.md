# Installing smtp2web

This repository contains a root-relative filesystem tree and an installer that
copies it into the expected system locations.

Run all commands from the repository root unless noted otherwise.

## Prerequisites

- Linux system with systemd
- Root privileges
- Node.js 24 LTS or a newer supported LTS release
- npm
- `runuser` from `util-linux`
- OpenSSL
- `zip`
- `flock`, usually provided by `util-linux`
- git

## Install From A Clone

Clone the repository and enter the repository root:

```sh
git clone <repository-url> smtp2web
cd smtp2web
```

Run the installer as root:

```sh
sudo ./install.sh
```

The installer creates the `smtp2web` system user and group if needed, installs
files under `/etc`, `/opt`, `/usr/local/bin`, and `/var`, and applies the
intended ownership and permissions.

The service user is created with:

```text
home:  /var/lib/smtp2web
shell: /usr/sbin/nologin
```

## Configure smtp2web

Review and edit:

```sh
sudo editor /etc/smtp2web/config.json
```

At minimum, check:

- `smtp.name`
- `smtp.listen`
- `smtp.port`
- `smtp.requireTLS`
- `smtp.maxMessageBytes`
- `smtp.tls.minVersion`, `smtp.tls.maxVersion`, and `smtp.tls.ciphers`
- `smtp.tls.subjectAltNames`
- `forwarder.endpoint`
- `forwarder.format`
- `forwarder.idempotency.enabled`
- `queue.path`
- `queue.failedPath`
- `archive.enabled`
- `archive.path`
- `archive.timezone` (IANA archive calendar timezone)
- `debug.saveRawMessages` and `debug.rawMessagePath`

The default TLS certificate paths are:

```text
/etc/smtp2web/certs/private.pem
/etc/smtp2web/certs/public.pem
/etc/smtp2web/certs/rootca.pem
```

SMTP applies the configured TLS versions and cipher list. If an existing
`smtp.tls.ciphers` list contains only TLS 1.3 suites and you need TLS 1.2,
add the TLS 1.2 suites from the packaged configuration or remove the list
to use Node.js defaults. The installer preserves your live configuration.

Certificate files are not included in a fresh installation. On first startup,
`/opt/smtp2web/certs.js` creates self-signed certificate files if usable files
are not already present. Operator-provided certificates can also be placed at
the configured paths before starting the service.

## Install Node.js Dependencies

Install production dependencies in the deployed application directory:

```sh
sudo /usr/local/bin/update-smtp2web-modules.sh
```

The helper runs `npm ci --omit=dev --ignore-scripts` in `/opt/smtp2web`.
The installer sets `/opt/smtp2web` and its `node_modules` directory to
`root:smtp2web` with mode `2750`. The setgid bit makes new entries inherit
the `smtp2web` group. Both directories need it because npm can reuse an
existing `node_modules` directory.

The helper uses umask `0027`, restores `root:smtp2web` ownership throughout
`node_modules` and reapplies mode `2750` to the application directory and
all dependency directories. It sets executable files to `0750` and other
files to `0640`, then verifies module loading as `smtp2web` using `/usr/bin/node`.

Dependencies are exact in `package.json` and locked in `package-lock.json`. From the repository root, use
`npm --prefix opt/smtp2web audit --omit=dev` during updates and review lockfile changes before
deployment.

## Reload And Start systemd Units

The installer places systemd units under `/etc/systemd/system`, so reload
systemd after installation:

```sh
sudo systemctl daemon-reload
```

Installed units:

```text
smtp2web.service
zip-smtp2web-archives.service
zip-smtp2web-archives.timer
```

Enable and start smtp2web:

```sh
sudo systemctl enable --now smtp2web.service
```

Enable and start the timer if archive compression should run daily:

```sh
sudo systemctl enable --now zip-smtp2web-archives.timer
```

Check the timer:

```sh
systemctl status zip-smtp2web-archives.timer
systemctl list-timers zip-smtp2web-archives.timer
```

## Firewall

Allow the configured SMTP port from trusted sources only. The default
configuration listens on TCP port `2525`.

Example with UFW:

```sh
sudo ufw allow from <trusted-network> to any port 2525 proto tcp
```

Example firewalld zone XML:

```xml
<?xml version="1.0" encoding="utf-8"?>
<zone target="DROP">
  <port port="2525" protocol="tcp"/>
  <source address="192.168.1.0/24"/>
</zone>
```

Adjust these examples for the firewall used on the target system.

## Manual Foreground Run

For a manual foreground test run, stop the systemd service first and then run:

```sh
sudo systemctl stop smtp2web.service
sudo -u smtp2web node /opt/smtp2web/server.js
```

## Logs And Runtime Data

Log file:

```text
/var/log/smtp2web/smtp2web.log
```

Runtime data:

```text
/var/lib/smtp2web/spool
/var/lib/smtp2web/spool/failed
/var/lib/smtp2web/spool/quarantine
/var/lib/smtp2web/archive
/var/lib/smtp2web/debug
```

Log rotation is installed at:

```text
/etc/logrotate.d/smtp2web
```

## Basic Verification

Check installed ownership and permissions:

```sh
namei -l /etc/smtp2web/config.json
namei -l /etc/smtp2web/certs
namei -l /opt/smtp2web/server.js
namei -l /var/lib/smtp2web/spool
namei -l /var/log/smtp2web
```

Check that the application starts:

```sh
sudo systemctl status smtp2web.service
```

Inspect logs:

```sh
sudo tail -f /var/log/smtp2web/smtp2web.log
journalctl -u smtp2web.service -f
```

Submit a test message with a tool such as `swaks`, adjusted for your configured
host and port:

```sh
swaks --server <smtp-host> --port 2525 --tls --to test@example.org
```

## Automated Tests

The unit tests and the integration suite are installed under
`/opt/smtp2web/test`. Run them as the service user after installing production
dependencies:

```sh
sudo su -s /bin/bash smtp2web -c 'cd /opt/smtp2web && npm test'
sudo su -s /bin/bash smtp2web -c 'cd /opt/smtp2web && npm run test:integration'
```

The integration suite requires Python 3, `swaks` with TLS support, `curl`,
and OpenSSL. It uses temporary loopback SMTP and HTTP processes, configuration,
mail queues, archives, and logs.

It verifies STARTTLS version enforcement, HTTP `200` and `202` acceptance,
retries after HTTP `302` and `500`, corrupt-spool quarantine, idempotency headers,
archive replay and a single warning for oversized SMTP DATA.
Set `SMTP2WEB_TEST_KEEP=1` before the command to retain its
temporary files when investigating a failure.

## Archive Compression

Successfully delivered messages are archived by day under:

```text
/var/lib/smtp2web/archive/YYYY-MM-DD/
```

Archive files are written atomically, so the compression timer only ever sees
complete JSON payloads.

`archive.timezone` selects only the archive directory's local calendar day;
timestamps remain UTC, and the archive day comes from the original
`meta.receivedAt` timestamp. Configurations without this setting use UTC.

The installed archive script is:

```text
/usr/local/bin/zip-smtp2web-archives.sh
```

When enabled, the systemd timer runs the script daily. It writes log lines
to `/var/log/smtp2web/smtp2web.log`, compresses archived JSON files, and
removes archive directories based on their modification time. The packaged
script uses `/var/lib/smtp2web/archive`. If you change `archive.path`, update
the compression script to match.

## Raw SMTP Debug Copies

Enable `debug.saveRawMessages` only for controlled troubleshooting. It writes
the complete, pre-parser SMTP DATA (including bodies and attachments) to unique
`.eml` files under `debug.rawMessagePath`. The packaged path is
`/var/lib/smtp2web/debug`, created as `0700`, with files set to `0600`. This can
expose sensitive data; protect and remove copies appropriately.

## Recovery And Replay

smtp2web validates durable metadata, parsed mail structure, and TLS session
metadata before forwarding. It does not require optional `From`, `To`, or
`Subject` headers. Malformed JSON and invalid payloads go to quarantine.
A read error leaves the file in the spool for a later scan without using a
delivery attempt. Queue files from releases before schema versioning remain
replayable.

### Retry A Failed Message

Move the JSON file from the failed queue back into the active spool. With the
default paths, run

```sh
sudo -u smtp2web mv /var/lib/smtp2web/spool/failed/message.json /var/lib/smtp2web/spool/
```

Substitute the actual filename and use `queue.failedPath` and `queue.path` if
you configured custom paths. On the next queue pass, smtp2web clears the retry
and failure metadata and keeps the original message UUID. HTTP retries
therefore reuse the original idempotency key when enabled. If the receiver
already accepted the message and archiving failed, the preserved
`forwardedAt` marker tells smtp2web to resume at archiving.

### Resend A Delivered Message From The Archive

Extract the JSON first if it is in a zip archive. Make the file readable by
`smtp2web`, then run

```sh
sudo -u smtp2web node /opt/smtp2web/replay-archive.js /path/to/archived-message.json
```

The command queues a copy with a new message UUID and a fresh idempotency key
when enabled. The running service picks it up on its next queue pass. The
copy keeps the original `meta.receivedAt`, which determines the archive day.

## Dependency Maintenance

To reinstall the deployed versions or repair module permissions, run

```sh
sudo systemctl stop smtp2web.service &&
sudo /usr/local/bin/update-smtp2web-modules.sh &&
sudo systemctl start smtp2web.service
```

The helper leaves service management to the operator. Keep the service stopped
while npm replaces the modules. If a step fails, correct the error and rerun
the sequence. To change versions, update and review `package.json` and
`package-lock.json` in the repository, then follow the upgrade steps below.

## Updating An Existing Installation

Before upgrading, check that `forwarder.endpoint` is the final URL. Redirects
now count as failed attempts. If `forwarder.format` is `"xml"`, update the
receiver to read the [new XML header format](README.md#xml-forwarding)
before restarting smtp2web. This also applies to queued mail and archive
replays sent after the upgrade. JSON receivers need no header changes.

Pull the latest repository changes and rerun the installer:

```sh
git pull
sudo systemctl stop smtp2web.service
sudo ./install.sh
sudo systemctl daemon-reload
```

The installer preserves the existing `/etc/smtp2web/config.json`; it only
installs the packaged example configuration on a new installation. Review the
live TLS settings before starting the updated service, especially if
clients use TLS 1.2. See the TLS configuration notes above.

Reinstall Node.js dependencies as root after updating. The installed application
and its dependencies are root-owned, and the service account can read them.

```sh
sudo /usr/local/bin/update-smtp2web-modules.sh
```

Restart the service:

```sh
sudo systemctl start smtp2web.service
```
