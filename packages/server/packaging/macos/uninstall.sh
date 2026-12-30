#!/bin/sh
# Remove LGR Server from this Mac (FR-20.148, B27): macOS removes no package by itself.
#   sudo /opt/lgr-server/installer/uninstall.sh            keeps the data: the database, the keys, the licences
#   sudo /opt/lgr-server/installer/uninstall.sh --purge    deletes the data, the node key's secret and the account too
#
# ⚠ The account stays with the data it owns: the secret in the System keychain is bound to its id.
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

# The service, the update helper and every version, by the supervisor's own command, which also ends what a
# supervisor left that launchd ended before it had stopped its database.
"$ROOT/installer/lgr-server" service uninstall --purge || true
# Whatever that did: nothing may run from the files removed next.
for label in "$LABEL.update" "$LABEL"; do
  /bin/launchctl bootout "system/$label" 2>/dev/null || true
  i=0
  while /bin/launchctl print "system/$label" >/dev/null 2>&1; do
    i=$((i + 1))
    [ "$i" -le 300 ] || { echo "$label did not stop within five minutes, so nothing more was removed." >&2; exit 1; }
    /bin/sleep 1
  done
  /bin/rm -f "/Library/LaunchDaemons/$label.plist"
done
if /usr/bin/pgrep -u "$USER_NAME" -f "$ROOT/versions/" >/dev/null 2>&1; then
  echo "Part of the server still runs, so nothing more was removed. Restart this Mac, then run this again." >&2
  exit 1
fi
[ "$(/usr/bin/readlink /usr/local/bin/lgr-server)" = "$ROOT/current/lgr-server" ] && /bin/rm -f /usr/local/bin/lgr-server
/bin/rm -rf "/Library/Fonts/LGR Server" "$ROOT"
/usr/sbin/pkgutil --forget "$LABEL" >/dev/null 2>&1 || true

if [ "$purge" = 1 ]; then
  /bin/rm -rf "$DATA"
  /usr/bin/security delete-generic-password -s "$LABEL.node-key" /Library/Keychains/System.keychain >/dev/null 2>&1 || true
  /usr/bin/dscl . -delete "/Users/$USER_NAME" 2>/dev/null || true
  /usr/bin/dscl . -delete "/Groups/$USER_NAME" 2>/dev/null || true
  if /usr/bin/id "$USER_NAME" >/dev/null 2>&1; then
    echo "LGR Server and its data are removed, but macOS kept the account $USER_NAME. Give the terminal Full Disk Access (System Settings, Privacy & Security), then: sudo dscl . -delete /Users/$USER_NAME" >&2
    exit 1
  fi
  echo "LGR Server and its data are removed."
else
  echo "LGR Server is removed. Its data stays in $DATA."
fi
