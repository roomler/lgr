#!/bin/sh
# Remove LGR Server from this Mac (FR-20 B27): macOS removes no package by itself.
#   sudo /opt/lgr-server/installer/uninstall.sh            keeps the data: the database, the keys, the licences
#   sudo /opt/lgr-server/installer/uninstall.sh --purge    deletes the data and the server's account too
set -e

ROOT=/opt/lgr-server
DATA="/Library/Application Support/LGR"
USER_NAME=_lgrserver
LABEL=ai.lgrai.server

purge=0
case "${1:-}" in
  '') ;;
  --purge) purge=1 ;;
  *) echo "usage: sudo $ROOT/installer/uninstall.sh [--purge]" >&2; exit 2 ;;
esac
[ "$(/usr/bin/id -u)" = 0 ] || { echo "Run it with sudo." >&2; exit 1; }

# The service, the update helper and every version, by the supervisor's own command.
"$ROOT/installer/lgr-server" service uninstall --purge || true
# Whatever that did: nothing may run from the files removed next.
/bin/launchctl bootout "system/$LABEL" 2>/dev/null || true
# A stop ends when the database has written what it holds: nothing below goes before that.
i=0
while /bin/launchctl print "system/$LABEL" >/dev/null 2>&1; do
  i=$((i + 1))
  [ "$i" -le 3600 ] || { echo "LGR Server did not stop within an hour, so nothing more was removed." >&2; exit 1; }
  /bin/sleep 1
done
/bin/rm -f "/Library/LaunchDaemons/$LABEL.plist"
[ "$(/usr/bin/readlink /usr/local/bin/lgr-server)" = "$ROOT/current/lgr-server" ] && /bin/rm -f /usr/local/bin/lgr-server
/bin/rm -rf "/Library/Fonts/LGR Server" "$ROOT"
/usr/sbin/pkgutil --forget "$LABEL" >/dev/null 2>&1 || true

if [ "$purge" = 1 ]; then
  /bin/rm -rf "$DATA"
  /usr/bin/dscl . -delete "/Users/$USER_NAME" 2>/dev/null || true
  /usr/bin/dscl . -delete "/Groups/$USER_NAME" 2>/dev/null || true
  echo "LGR Server and its data are removed."
else
  echo "LGR Server is removed. Its data stays in $DATA."
fi
