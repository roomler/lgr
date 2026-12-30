#!/bin/bash
# The package on a Mac nobody uses (CI; FR-20.148, B27):
#   test-install.sh <pkg> <version>
# Installed and started by nothing, installed again, started as the guide says, upgraded under a server that runs with
# no update helper beside it, removed with its data kept, started on that data, and removed with it. It changes this
# Mac: an account, a secret in the System keychain, two LaunchDaemons, fonts.
set -euo pipefail
pkg=${1:?usage: test-install.sh <pkg> <version>}
version=${2:?usage: test-install.sh <pkg> <version>}
here=$(cd "$(dirname "$0")" && pwd)
root=/opt/lgr-server
data='/Library/Application Support/LGR'
daemons=/Library/LaunchDaemons
job=system/ai.lgrai.server
next=99.0.0
work=$(mktemp -d)
say() { echo; echo "== $(date +%T) $*"; }
fail() {
  echo "::error::$1"
  tail -40 /var/log/install.log
  sudo launchctl print $job 2>&1 | head -30 || true
  sudo tail -n 40 "$data"/logs/*.log $root/update/helper.log 2>/dev/null || true
  exit 1
}
setup() { sudo installer -pkg "$1" -target / || fail "the install of $(basename "$1") failed"; }
loaded() { sudo launchctl print "$1" >/dev/null 2>&1; }
# Compared, never piped into `grep -q`: under pipefail a grep that leaves early fails the pipe.
off='"ai\.lgrai\.server" => (disabled|true)'
disabled() { [[ "$(sudo launchctl print-disabled system)" =~ $off ]]; }
secret() { sudo security find-generic-password -s ai.lgrai.server.node-key -a "$(id -u _lgrserver)" /Library/Keychains/System.keychain >/dev/null 2>&1; }
pid() { sudo launchctl print $job | awk '/^\tpid = /{print $3}'; }
helper_runs() { [[ "$(sudo launchctl print $job.update)" == *'state = running'* ]]; }
helper_rests() { ! helper_runs; }
awake() { [[ "$(pmset -g assertions)" == *'named: "LGR Server: '* ]]; }
serves() { sudo lgr-server status --json | jq -e --arg v "$1" '.homeVersion == $v and .api.ok == true and ([.children[]? | select(.state == "running")] | length >= 2)'; }
until_true() { # <seconds> <what> <command...>
  local left=$1 what=$2; shift 2
  while ! "$@" >/dev/null 2>&1; do
    left=$((left - 1)); [ "$left" -gt 0 ] || fail "not in time: $what"
    sleep 1
  done
  echo "ok: $what"
}

say "a machine that cannot run a server is refused"
refused() { # <what is asked for too much> <its number> <the word it is refused with>
  local said
  sed "s/^$1=.*/$1=$2/" "$here/scripts/preinstall" > "$work/preinstall"
  if said=$(sudo sh "$work/preinstall" 2>&1); then fail "$1=$2 is not refused"; fi
  [[ "$said" == *"$3"* ]] || fail "$1=$2 is refused without its reason: $said"
  echo "$said"
}
refused MIN_RAM_KIB 99999999999 'of RAM usable'
refused MIN_FREE_KIB 99999999999 'at least 20 GB needed'
# What the preinstall asks of a network disk, asked of the one mount here that is not local. Said, never a failure.
if df -l /System/Volumes/Data/home >/dev/null 2>&1; then echo "::warning::df -l takes a mount that is not local: a network disk would not be refused"; else echo "ok: df -l refuses a mount that is not local"; fi

say "installed, and nothing of it started"
df -h /
setup "$pkg"
[ "$(readlink $root/current)" = "versions/$version" ] || fail "current points at $(readlink $root/current)"
[ -x "$root/versions/$version/bin/mongod" ] || fail "the version is not laid out"
for f in $daemons/ai.lgrai.server.plist $daemons/ai.lgrai.server.update.plist; do
  [ "$(stat -f '%Su:%Sg %Lp' $f)" = 'root:wheel 644' ] || fail "$f is $(stat -f '%Su:%Sg %Lp' $f)"
  cmp "$f" "$here/$(basename "$f")" || fail "$f is not the one the repository holds"
done
[ "$(stat -f '%Su:%Sg %Lp' $root/installer/lgr-server)" = 'root:wheel 755' ] || fail "the bootstrap is $(stat -f '%Su:%Sg %Lp' $root/installer/lgr-server)"
[ "$(stat -f '%Su %Lp' "$data")" = '_lgrserver 750' ] || fail "the data directory is $(stat -f '%Su %Lp' "$data")"
[ "$(sudo stat -f '%Su %Lp' "$data/keys")" = '_lgrserver 700' ] || fail "keys/ is $(sudo stat -f '%Su %Lp' "$data/keys")"
[ -z "$(sudo find $root ! -user root | head -1)" ] || fail "part of the program is not root's"
secret || fail "no secret for the node key under the account's id"
loaded $job && fail "the package started the server"
loaded $job.update && fail "the package started the update helper"
disabled || fail "a first install would start at the next boot"
[ -f "/Library/Fonts/LGR Server/DejaVuSans.ttf" ] || fail "the fonts are not there"

say "installed again before its first start"
id=$(id -u _lgrserver)
setup "$pkg"
loaded $job && fail "the second install started the server"
[ "$(id -u _lgrserver)" = "$id" ] || fail "the second install changed the account"

say "started, as the guide says"
sudo lgr-server service install
until_true 180 "$version serves" serves "$version"
disabled && fail "the first start leaves the server disabled at the next boot"
awake || fail "the server does not keep this Mac awake: $(pmset -g assertions)"
power=$(sudo lgr-server status --json | jq -c .power)
[[ "$power" == *'"keptAwake":true'* ]] || fail "the status does not say that this Mac is kept awake: $power"
sudo lgr-server status
fdesetup status
pmset -g
# Said at the end, so one run of a Mac answers for the rest too.
for _ in $(seq 60); do
  printed=$(sudo cat "$data"/logs/lgr-server.log | grep -E 'PDFs print with this browser|PDF browser' || true)
  [ -n "$printed" ] && break
  sleep 1
done
echo "$printed"
sudo touch "$data/keys/kept"

say "a newer package under a server that runs, with no helper beside it"
until_true 120 "the helper's first run is over" helper_rests
before=$(pid)
cp -Rc "$root/versions/$version" "$work/home"
rm -rf "$work/home/chrome" "$work/home/tools" "$work/home/licences"
files=$(find "$work/home" -type f | wc -l | tr -d ' ')
bytes=$(find "$work/home" -type f ! -path "$work/home/HOME.json" -print0 | xargs -0 stat -f %z | awk '{ s += $1 } END { printf "%.0f", s }')
jq --arg v $next --argjson f "$files" --argjson b "$bytes" '.version = $v | .files = $f | .bytes = $b' "$work/home/HOME.json" > "$work/HOME.json"
mv "$work/HOME.json" "$work/home/HOME.json"
"$here/build-pkg.sh" --home "$work/home" --version $next --out "$work/out" >/dev/null
setup "$work/out/lgr-server-$next-aarch64-apple-darwin.pkg"
[ "$(readlink $root/current)" = "versions/$next" ] || fail "current points at $(readlink $root/current)"
[ "$(pid)" = "$before" ] || fail "the upgrade restarted the server"
disabled && fail "the upgrade disabled the server"
until_true 20 "a helper waits for the new version's start" helper_runs
sudo launchctl kill SIGTERM $job
until_true 180 "$next serves" serves $next

say "removed, the data kept"
sudo $root/installer/uninstall.sh
for f in $root $daemons/ai.lgrai.server.plist $daemons/ai.lgrai.server.update.plist /usr/local/bin/lgr-server '/Library/Fonts/LGR Server'; do
  if [ -e "$f" ] || [ -L "$f" ]; then fail "$f is left"; fi
done
loaded $job && fail "the server is still loaded"
pgrep -u _lgrserver -f $root/versions/ >/dev/null && fail "something of it still runs"
pkgutil --pkg-info ai.lgrai.server >/dev/null 2>&1 && fail "the package's receipt is left"
sudo test -f "$data/keys/kept" -a -d "$data/db" || fail "the data is gone"
awake && fail "something still keeps this Mac awake"
secret || fail "the node key's secret went, and the key it opens stays"

say "installed on the data it left, started on it, then removed with it"
# The version that wrote it.
setup "$work/out/lgr-server-$next-aarch64-apple-darwin.pkg"
[ "$(id -u _lgrserver)" = "$id" ] || fail "the account that owns the data has another id"
sudo test -f "$data/keys/kept" || fail "an install on kept data lost it"
disabled || fail "an install after a removal would start at the next boot"
sudo lgr-server service install
until_true 180 "$next serves on the data it left" serves $next
sudo $root/installer/uninstall.sh --purge
sudo test ! -e "$data" || fail "--purge left the data"
secret && fail "--purge left the node key's secret"
id _lgrserver >/dev/null 2>&1 && fail "--purge left the account"
rm -rf "$work"
[[ "$printed" == *'PDFs print with this browser, with its sandbox'* ]] || { echo "::error::the server's PDF browser does not print: $printed"; exit 1; }
jq -e '.portable == false and .fileVault == false' <<< "$power" >/dev/null || { echo "::error::the status reads this Mac wrong: $power"; exit 1; }
echo "PASSED"
