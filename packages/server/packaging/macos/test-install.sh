#!/bin/bash
# The package installed, installed again, and removed (FR-20 B27), on a Mac nobody uses (CI):
#   test-install.sh <pkg> <version>
# It changes this Mac: an account, a LaunchDaemon, fonts. It never starts the server.
set -euo pipefail
pkg=${1:?usage: test-install.sh <pkg> <version>}
version=${2:?usage: test-install.sh <pkg> <version>}
root=/opt/lgr-server
data='/Library/Application Support/LGR'
plist=/Library/LaunchDaemons/ai.lgrai.server.plist
fail() { echo "::error::$1"; tail -40 /var/log/install.log; exit 1; }
setup() { sudo installer -pkg "$pkg" -target / || fail "the install failed"; }
runs() { sudo launchctl print system/ai.lgrai.server >/dev/null 2>&1; }

setup
[ "$(readlink $root/current)" = "versions/$version" ] || [ "$(readlink $root/current)" = "$root/versions/$version" ] || fail "current points at $(readlink $root/current)"
[ -x "$root/versions/$version/bin/mongod" ] || fail "the version is not laid out"
[ "$(stat -f '%Su:%Sg %Lp' $plist)" = 'root:wheel 644' ] || fail "the LaunchDaemon's definition is $(stat -f '%Su:%Sg %Lp' $plist)"
plutil -lint -s $plist
[ "$(stat -f '%Su:%Sg %Lp' $root/installer/lgr-server)" = 'root:wheel 755' ] || fail "the bootstrap is $(stat -f '%Su:%Sg %Lp' $root/installer/lgr-server)"
[ "$(stat -f '%Su %Lp' "$data")" = '_lgrserver 750' ] || fail "the data directory is $(stat -f '%Su %Lp' "$data")"
runs && fail "the package started the server"
sudo launchctl print-disabled system | grep -q '"ai.lgrai.server" => disabled' || fail "a first install would start at the next boot"
ls "/Library/Fonts/LGR Server/DejaVuSans.ttf" >/dev/null

# The operator enabled it, and it has data. The same package again changes neither.
sudo launchctl enable system/ai.lgrai.server
sudo touch "$data/keys/kept"
id=$(id -u _lgrserver)
setup
sudo launchctl print-disabled system | grep -q '"ai.lgrai.server" => disabled' && fail "an upgrade disabled the server"
[ "$(id -u _lgrserver)" = "$id" ] || fail "an upgrade changed the account"

sudo $root/installer/uninstall.sh
for f in $root $plist /usr/local/bin/lgr-server '/Library/Fonts/LGR Server'; do [ ! -e "$f" ] && [ ! -L "$f" ] || fail "$f is left"; done
pkgutil --pkgs | grep -qx ai.lgrai.server && fail "the package's receipt is left"
sudo test -f "$data/keys/kept" || fail "the data is gone"
id _lgrserver >/dev/null || fail "the account that owns the data is gone"

# Installed on the data it left, then removed with it.
setup
sudo test -f "$data/keys/kept" || fail "an install on kept data lost it"
sudo $root/installer/uninstall.sh --purge
sudo test ! -e "$data" || fail "--purge left the data"
! id _lgrserver >/dev/null 2>&1 || fail "--purge left the account"
echo "installed, installed again, removed with the data kept, installed on it, purged"
