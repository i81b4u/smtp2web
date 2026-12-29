#!/bin/sh
set -eu

if [ "$(id -u)" -ne 0 ]; then
  echo "Run this script as root." >&2
  exit 1
fi

cd /opt/smtp2web
if [ -L node_modules ]; then
  echo "Expected a real directory at /opt/smtp2web/node_modules." >&2
  exit 1
fi

# Install exactly the deployed lockfile without running package scripts as root.
umask 0027
npm ci --omit=dev --ignore-scripts

# npm recreates the contents as root. Keep executables executable and leave
# the service group read access without allowing it to modify dependencies.
chown -hR root:smtp2web node_modules
# Restore setgid after chown so future installs inherit the service group.
chmod 2750 .
find node_modules -type d -exec chmod 2750 {} +
find node_modules -type f -exec chmod u=rwX,g=rX,o= {} +

# Use the same identity and Node binary as the systemd service.
runuser -u smtp2web -g smtp2web -- /usr/bin/node -e '
  for (const name of Object.keys(require("./package.json").dependencies)) {
    require(name);
  }
'
echo "Installed production dependencies and verified access as smtp2web."
