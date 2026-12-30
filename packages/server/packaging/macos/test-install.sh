#!/bin/bash
# The package on a Mac nobody uses (CI; FR-20.148, B27, B28):
#   test-install.sh <pkg> <version>          with the update bundle of the same build beside the .pkg
# In the order of the .deb's and the MSI's own install tests: installed and started by nothing, installed again,
# started as the guide says, a page of Cyrillic printed and read back, updated by the bundle a server downloads and
# confirmed, gone back from a broken version by itself. Then what is a package's alone: upgraded under a server that runs
# with no update helper beside it, removed with its data kept, started on that data, and removed with it. It changes
# this Mac: an account, a secret in the System keychain, two LaunchDaemons, fonts.
set -euo pipefail
pkg=${1:?usage: test-install.sh <pkg> <version>}
version=${2:?usage: test-install.sh <pkg> <version>}
here=$(cd "$(dirname "$0")" && pwd)
root=/opt/lgr-server
data='/Library/Application Support/LGR'
daemons=/Library/LaunchDaemons
job=system/ai.lgrai.server
updated=99.0.0 broken=99.0.1 next=99.0.2
work=$(mktemp -d)
say() { echo; echo "== $(date +%T) $*"; }
fail() {
  echo "::error::$1"
  tail -40 /var/log/install.log
  sudo launchctl print $job 2>&1 | head -30 || true
  sudo tail -n 40 "$data"/logs/*.log $root/update/helper.log 2>/dev/null || true
  sudo cat $root/update/state.json 2>/dev/null || true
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
state() { sudo jq -e --arg v "$1" "$2" $root/update/state.json; }
good() { state "$1" '.current == $v and .lastKnownGood == $v and .attempting == null'; }
helper_is() { [ "$(readlink $root/lkg)" = "versions/$1" ]; }
gone_back() { [ "$(readlink $root/current)" = "versions/$updated" ] && state "$broken" '.attempting == null and any(.failed[]?; .version == $v)'; }
limited() { perl -e 'alarm shift; exec @ARGV or die' "$@"; } # <seconds> <command...>: macOS has no `timeout`
# With what the version that runs carries: its browser in its sandbox, the fonts of the package, its own reader.
prints() {
  local words='Фактура № 0000012345 Словом: сто двадесет и три евро' home=$root/current page="$work/page" back faces
  rm -rf "$page"; mkdir "$page"
  printf '<!doctype html><meta charset="utf-8"><body style="font-family: DejaVu Sans, sans-serif">%s</body>\n' "$words" > "$page/in.html"
  limited 90 "$home/chrome/chrome-headless-shell" --use-mock-keychain --no-first-run --user-data-dir="$page/profile" --print-to-pdf="$page/out.pdf" "file://$page/in.html" || fail "the browser of $1 does not print"
  back=$(FONTCONFIG_FILE="$home/tools/etc/fonts.conf" "$home/tools/bin/pdftotext" "$page/out.pdf" - | perl -0pe 's/[ \t\r\n\f]+/ /g')
  [[ "$back" == *"$words"* ]] || fail "the page $1 printed does not read back as it was given: $back"
  faces=$(LC_ALL=C grep -a -o '/FontName */[A-Za-z0-9+-]*' "$page/out.pdf" | sort -u || true)
  [[ "$faces" == *+DejaVuSans* ]] || fail "the page $1 printed is not in the package's DejaVu Sans: $faces"
  echo "ok: $1 prints Cyrillic, and it reads back ($faces)"
}
# A home as a release of version <v> would be: HOME.json counts every file, and every byte but its own (`install.rs#measure`).
renamed() { # <home> <v>
  local files bytes
  files=$(find -L "$1" -type f | wc -l | tr -d ' ')
  bytes=$(find -L "$1" -type f ! -path "$1/HOME.json" -print0 | xargs -0 stat -L -f %z | awk '{ s += $1 } END { printf "%.0f", s }')
  jq --arg v "$2" --argjson f "$files" --argjson b "$bytes" '.version = $v | .files = $f | .bytes = $b' "$1/HOME.json" > "$work/HOME.json"
  mv "$work/HOME.json" "$1/HOME.json"
}
slim() { rm -rf "$1/chrome" "$1/tools" "$1/licences"; } # what the step does not look at
update_bundle() { # <v> [<a change of its home>]: from the bytes a server downloads, as `out/` holds them
  local name="lgr-server-$1-aarch64-apple-darwin" top="$work/update-$1"
  mkdir "$top"
  cp -Rc "$work/shipped" "$top/$name"
  [ -z "${2:-}" ] || "$2" "$top/$name"
  renamed "$top/$name" "$1"
  COPYFILE_DISABLE=1 /usr/bin/tar --no-xattrs --no-mac-metadata --uid 0 --gid 0 --options gzip:compression-level=1 -czf "$work/$1.tar.gz" -C "$top" "$name"
  rm -rf "$top"
}
breaks() { slim "$1"; echo "throw new Error('a broken release, on purpose')" > "$1/package/app/server.js"; }
# Asked once the server said that its browser does not print, while it is still installed: the browser run as the service
# runs it, by launchd and as its user, once as it is and once for each thing that may be missing there. Never a failure.
why_it_does_not_print() {
  local home=$root/current/chrome/chrome-headless-shell probe=/Library/LaunchDaemons/b28.print.plist out="$data/run/b28" way args env
  sudo -u _lgrserver mkdir -p "$out"
  for way in as-it-is mock-keychain own-home own-tmp no-sandbox; do
    args='' env=''
    case $way in
      mock-keychain) args='<string>--use-mock-keychain</string>' ;;
      no-sandbox) args='<string>--no-sandbox</string>' ;;
      own-home) env="<key>HOME</key><string>$out</string>" ;;
      own-tmp) env="<key>TMPDIR</key><string>$out</string>" ;;
    esac
    sudo tee $probe >/dev/null <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>Label</key><string>b28.print</string><key>UserName</key><string>_lgrserver</string>
<key>EnvironmentVariables</key><dict>$env</dict><key>RunAtLoad</key><true/>
<key>ProgramArguments</key><array><string>$home</string>$args<string>--enable-logging=stderr</string><string>--user-data-dir=$out/p-$way</string>
<string>--print-to-pdf=$out/$way.pdf</string><string>about:blank</string></array>
<key>StandardErrorPath</key><string>$out/$way.txt</string></dict></plist>
PLIST
    sudo launchctl bootstrap system $probe || true
    sleep 12
    echo "-- $way: $(sudo test -s "$out/$way.pdf" && echo prints || echo 'does not print'); $(sudo launchctl print system/b28.print 2>&1 | grep -E 'last (exit|terminating)' | tr -s '\t\n' ' ')"
    sudo tail -n 15 "$out/$way.txt" || true
    sudo launchctl bootout system/b28.print 2>/dev/null || true
  done
  sudo rm -rf "$probe" "$out"
  # The programs that ended by a signal, by macOS's own account: the reason and the first frames of the thread that did.
  sudo find /Library/Logs/DiagnosticReports "$HOME/Library/Logs/DiagnosticReports" -name 'chrome*' -print 2>/dev/null | head -3 | while IFS= read -r f; do
    echo "-- $f"
    sudo tail -n +2 "$f" | jq -c '{termination, asi, exception, osVersion, frames: [.threads[] | select(.triggered) | .frames[:25][] | "\(.symbol // "?") \(.imageIndex)+\(.imageOffset)"], images: [.usedImages[:6][].name]}' || true
  done
}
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
# Seconds for the update helper, as in `linux-test`: the broken version below is failed only by the deadline.
echo '{ "cleanSecs": 20, "deadlineSecs": 120, "downSecs": 60 }' | sudo tee $root/update/helper.json >/dev/null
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
[[ "$printed" == *'PDFs print with this browser, with its sandbox'* ]] || why_it_does_not_print
sudo touch "$data/keys/kept"
said=$(sudo lgr-server backup now) || fail "backup now failed: $said"
[[ "$said" == *'nothing to back up'* ]] || fail "backup now said: $said"

say "a page of Cyrillic, printed and read back"
prints "$version"

say "updated by the bundle a server downloads, and confirmed"
until_true 120 "the helper's first run is over" helper_rests
shipped="$(basename "$pkg" .pkg)"
(cd "$(dirname "$pkg")" && shasum -a 256 -c "$shipped.tar.gz.sha256")
tar -xzf "$(dirname "$pkg")/$shipped.tar.gz" -C "$work"
mv "$work/$shipped" "$work/shipped"
before=$(pid)
update_bundle $updated
sudo $root/installer/lgr-server update install-bundle "$work/$updated.tar.gz" --start || fail "$updated was not taken"
until_true 180 "$updated serves" serves $updated
[ "$(pid)" != "$before" ] || fail "the same process still runs"
until_true 120 "$updated is confirmed" good $updated
until_true 30 "the helper is $updated's from now on" helper_is $updated
state "$version" '.previous == $v' >/dev/null || fail "the version before is not kept"
for f in lgr-server bin/bun bin/mongod chrome/chrome-headless-shell tools/bin/pdftotext; do
  codesign --verify --strict "$root/current/$f" || fail "$f came out of the bundle with a broken signature"
done
prints $updated

say "a broken version: gone back from by itself"
# The way back from the version just confirmed stays open for days, and holds the next: closed as a person closes it.
sudo $root/installer/lgr-server update settle || fail "settling $updated failed"
update_bundle $broken breaks
sudo $root/installer/lgr-server update install-bundle "$work/$broken.tar.gz" --start || fail "$broken was not taken"
until_true 420 "gone back from $broken to $updated" gone_back
until_true 180 "$updated serves again" serves $updated
sudo $root/installer/lgr-server update install-bundle "$work/$broken.tar.gz"
[ "$(readlink $root/current)" = "versions/$updated" ] || fail "the version that failed was switched to again"
sudo lgr-server update status

say "a newer package under a server that runs, with no helper beside it"
until_true 180 "the helper rests" helper_rests
before=$(pid)
mv "$work/shipped" "$work/home"
slim "$work/home"
renamed "$work/home" $next
"$here/build-pkg.sh" --home "$work/home" --version $next --out "$work/out" >/dev/null
setup "$work/out/lgr-server-$next-aarch64-apple-darwin.pkg"
[ "$(readlink $root/current)" = "versions/$next" ] || fail "current points at $(readlink $root/current)"
[ "$(pid)" = "$before" ] || fail "the upgrade restarted the server"
disabled && fail "the upgrade disabled the server"
until_true 20 "a helper waits for the new version's start" helper_runs
sudo launchctl kill SIGTERM $job
until_true 180 "$next serves" serves $next

echo "what each start said of the browser:"
sudo grep -hE 'PDFs print with this browser|PDF browser' "$data"/logs/lgr-server.log || true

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
