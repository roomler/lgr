#!/bin/bash
# FR-20.147 (B26): a master's server on a real macOS, under the real launchd. Run by
# .github/workflows/server-macos.yml, as a person who may sudo, on a machine that is thrown away.
#
#   scripts/macos-service-lane.sh <lgr-server> <server package> <bun> <mongod> <the crate's test program>
#
# Installed as a LaunchDaemon; the database and the API up, as the service's own user; a switch to a
# new version and its confirmation; a version that crashes and the way back; one installed without a start,
# gone back from once it is; a supervisor killed; installed again; removed with the data kept.
# No signature is checked here: `update install-bundle` is the package's.
set -euo pipefail
BIN=$1 PACKAGE=$2 BUN=$3 MONGOD=$4 TESTS=$5
ROOT=/opt/lgr-server DATA="/Library/Application Support/LGR" JOB=system/ai.lgrai.server
WORK=$(mktemp -d)
say() { echo; echo "== $(date +%T) $*"; }
fail() {
  echo "FAILED: $*"
  sudo launchctl print $JOB | head -40 || true
  sudo tail -n 60 "$DATA"/logs/*.log $ROOT/update/helper.log 2>/dev/null || true
  sudo cat $ROOT/update/state.json 2>/dev/null || true
  exit 1
}
# until <seconds> <what> <command...>
until_true() {
  local left=$1 what=$2; shift 2
  while ! "$@" >/dev/null 2>&1; do
    left=$((left - 1)); [ "$left" -gt 0 ] || fail "$what"
    sleep 1
  done
  echo "ok: $what"
}
status() { sudo $ROOT/current/lgr-server status --json; }
# The home that runs, its database and its API up, and the API's own health asked by the supervisor.
serves() { status | jq -e --arg v "$1" '.homeVersion == $v and .api.ok == true and ([.children[]? | select(.state == "running")] | length >= 2)'; }
is_current() { [ "$(readlink $ROOT/current)" = "versions/$1" ]; }
good() { sudo jq -e --arg v "$1" '.lastKnownGood == $v and .current == $v' $ROOT/update/state.json; }
gone() { ! pgrep -u _lgrserver -f "$ROOT/versions/"; }
pid() { sudo launchctl print $JOB | awk '/^\tpid = /{print $3}'; }

bundle() { # <version> [<a program in place of the supervisor's service run>]
  local v=$1 top="$WORK/lgr-server-$1"
  mkdir -p "$top/bin"
  cp "$BIN" "$top/lgr-server"; cp "$BUN" "$top/bin/bun"; cp "$MONGOD" "$top/bin/mongod"; cp -R "$PACKAGE" "$top/package"
  if [ -n "${2:-}" ]; then printf '%s\n' "$2" > "$top/lgr-server"; fi
  chmod 755 "$top/lgr-server" "$top/bin/bun" "$top/bin/mongod"
  local files bytes
  files=$(($(find "$top" -type f | wc -l) + 1)); bytes=$(find "$top" -type f -exec stat -f %z {} + | awk '{s+=$1} END {printf "%.0f", s}')
  # The manifest is one of the files, and its own bytes are not counted (`install.rs#measure`).
  printf '{"name":"lgr-server","version":"%s","target":"macos-arm64","mongod":"7.0.30","mongodOpens":["6.0","7.0"],"files":%d,"bytes":%d}' "$v" "$files" "$bytes" > "$top/HOME.json"
  COPYFILE_DISABLE=1 tar -czf "$WORK/$v.tar.gz" --uid 0 --gid 0 -C "$WORK" "lgr-server-$v"
  rm -rf "$top"
}

say "the first install"
bundle 1.0.0
sudo mkdir -p $ROOT/installer $ROOT/update
sudo cp "$BIN" $ROOT/installer/lgr-server
echo '{"cleanSecs":20,"deadlineSecs":240,"downSecs":60,"crashLimit":3,"crashWindowSecs":120}' | sudo tee $ROOT/update/helper.json >/dev/null
sudo $ROOT/installer/lgr-server update install-bundle "$WORK/1.0.0.tar.gz"
sudo $ROOT/installer/lgr-server service install
until_true 120 "1.0.0 runs under launchd, its database and its API with it" serves 1.0.0
status | jq -c '{homeVersion, api: (.api | {ok, pid, role}), children: [.children[] | {name, state, pid}]}'
until_true 90 "1.0.0 is known good" good 1.0.0

say "whose it is"
ps -axo user=,comm= | grep "$ROOT/versions/" | sort | uniq -c
[ -z "$(ps -axo user=,comm= | grep "$ROOT/versions/1.0.0/bin/" | grep -v '^_lgrserver ')" ] || fail "a child runs as another user"
for f in "$DATA" "$DATA/keys" "$DATA/db"; do
  if sudo -u nobody ls "$f" >/dev/null 2>&1; then fail "another user reads $f"; fi
done
[ -z "$(sudo find $ROOT -user _lgrserver | head -1)" ] || fail "the service's user owns part of the program"
sudo launchctl print $JOB | grep -E 'exit timeout|username'
sudo plutil -lint /Library/LaunchDaemons/ai.lgrai.server.plist /Library/LaunchDaemons/ai.lgrai.server.update.plist

say "who is handed the node key's secret"
ASK="keychain::tests::whether_the_keychain_hands_out_the_secret --exact --ignored --nocapture"
sudo cp "$TESTS" $ROOT/installer/keychain-check; sudo chmod 755 $ROOT/installer/keychain-check
asked_by() { sudo -u "$1" $ROOT/installer/keychain-check $ASK 2>&1 | grep 'the secret:'; }
for who in nobody "$(id -un)" root; do
  said=$(asked_by "$who"); echo "$who: $said"
  case "$said" in *refused*) ;; *) fail "$who is handed the secret" ;; esac
done
# The service's user, in a daemon with a session of its own, as the server runs.
sudo tee /Library/LaunchDaemons/b26.keychain.plist >/dev/null <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>Label</key><string>b26.keychain</string>
<key>ProgramArguments</key><array><string>/bin/sh</string><string>-c</string><string>exec $ROOT/installer/keychain-check $ASK</string></array>
<key>UserName</key><string>_lgrserver</string><key>SessionCreate</key><true/><key>RunAtLoad</key><true/>
<key>StandardOutPath</key><string>$DATA/run/keychain-check</string></dict></plist>
PLIST
sudo launchctl bootstrap system /Library/LaunchDaemons/b26.keychain.plist
until_true 15 "the service's user, in a daemon, is handed the secret" sudo grep -q 'the secret: handed out' "$DATA/run/keychain-check"
sudo launchctl bootout system/b26.keychain 2>/dev/null || true
sudo rm -f /Library/LaunchDaemons/b26.keychain.plist $ROOT/installer/keychain-check

say "a new version: switched to, watched, confirmed"
before=$(pid); bundle 1.0.1
sudo $ROOT/installer/lgr-server update install-bundle --start "$WORK/1.0.1.tar.gz"
until_true 120 "1.0.1 serves" serves 1.0.1
[ "$(pid)" != "$before" ] || fail "the same process still runs"
until_true 90 "1.0.1 is confirmed" good 1.0.1
if sudo test -e $ROOT/update/helper-restart; then sleep 5; fi
if sudo test -e $ROOT/update/helper-restart; then fail "the helper's restart mark stays with nothing marked"; fi

say "a version that crashes: the way back"
# The way back from 1.0.1 stays open for days and holds the next version: closed as a person closes it.
sudo $ROOT/installer/lgr-server update settle
bundle 1.0.2 $'#!/bin/bash\nsleep 1; exit 3'
sudo $ROOT/installer/lgr-server update install-bundle --start "$WORK/1.0.2.tar.gz"
until_true 30 "the service is pointed at 1.0.2" is_current 1.0.2
until_true 120 "gone back to 1.0.1" is_current 1.0.1
until_true 120 "1.0.1 serves again" serves 1.0.1
sudo jq '{current, lastKnownGood, failed}' $ROOT/update/state.json

say "a version installed and not started: the helper waits for its start, and goes back"
# At once, so the helper still watches the way back it just made: it takes this one up after it.
before=$(pid); bundle 1.0.3 $'#!/bin/bash\nsleep 1; exit 3'
sudo $ROOT/installer/lgr-server update install-bundle "$WORK/1.0.3.tar.gz"
is_current 1.0.3 || fail "the service is not pointed at 1.0.3"
# Past the watch of the way back (20 s), and the 30 s after which a watch gives up on another version.
sleep 65
[ "$(pid)" = "$before" ] || fail "the package's install restarted the server"
# Asked by the version that runs: `current` names the one that cannot answer.
sudo $ROOT/versions/1.0.1/lgr-server status --json | jq -e '.homeVersion == "1.0.1" and .api.ok == true' >/dev/null || fail "1.0.1 does not serve on"
[[ "$(sudo launchctl print $JOB.update)" == *"state = running"* ]] || fail "no helper waits for the version's start"
sudo launchctl kill SIGTERM $JOB
until_true 120 "gone back to 1.0.1" is_current 1.0.1
until_true 120 "1.0.1 serves again" serves 1.0.1
sudo jq -e '.current == "1.0.1" and ([.failed[].version] | index("1.0.3") != null)' $ROOT/update/state.json || fail "1.0.3 is not recorded as failed"

say "a supervisor that is killed: what it left is ended, and it serves again"
left=$(pgrep -u _lgrserver -x mongod)
sudo kill -9 "$(pid)"
sudo kill -0 "$left" || fail "the database went with the supervisor: this proves nothing"
until_true 120 "1.0.1 serves after the kill" serves 1.0.1
[ "$(pgrep -u _lgrserver -x mongod | wc -l)" -eq 1 ] || fail "not one database runs"
if sudo kill -0 "$left" 2>/dev/null; then fail "the killed supervisor's database still runs"; fi
echo "ok: the database it left ($left) was ended"

say "installed again over it: what an administrator put in the data stays an administrator's"
sudo mkdir -p "$DATA/config"
echo "# an administrator's" | sudo tee "$DATA/config/api.env" >/dev/null
said=$(sudo $ROOT/installer/lgr-server service install)
[[ "$said" != *"another user id"* ]] || fail "its own secret is taken for another's: $said"
until_true 120 "1.0.1 serves after the install" serves 1.0.1
[ "$(sudo stat -f %Su "$DATA/config" "$DATA/config/api.env" | sort -u)" = root ] || fail "the install took the administrator's file"
[ "$(sudo stat -f '%Su %Lp' "$DATA/keys")" = "_lgrserver 700" ] || fail "keys/ is not the service's alone"

say "removed, the data kept: what a supervisor leaves that did not stop within launchd's 60 s is ended too"
sudo kill -STOP "$(pid)"
from=$(date +%s)
sudo $ROOT/installer/lgr-server service uninstall
echo "the removal took $(($(date +%s) - from)) s"
if sudo launchctl print $JOB >/dev/null 2>&1; then fail "the service is still loaded"; fi
if sudo launchctl print $JOB.update >/dev/null 2>&1; then fail "the helper is still loaded"; fi
gone || fail "part of the server runs on: $(ps -axo pid=,ppid=,user=,comm= | grep "$ROOT/versions/")"
ls /Library/LaunchDaemons | grep lgrai && fail "a definition stayed"
sudo test -d "$DATA/db" -a -d "$DATA/keys" || fail "the data went with it"
sudo du -sh "$DATA/db"

say "a secret bound to another user id is said at the install, and kept"
KC=/Library/Keychains/System.keychain ITEM=ai.lgrai.server.node-key
sudo security find-generic-password -s $ITEM -a "$(id -u _lgrserver)" $KC >/dev/null || fail "the secret is not under the service's id, or an uninstall took it"
sudo security delete-generic-password -s $ITEM $KC >/dev/null || fail "root cannot take the secret out, which is the way out"
sudo security add-generic-password -s $ITEM -a 12345 -w another $KC
said=$(sudo $ROOT/installer/lgr-server service install --no-start)
[[ "$said" == *"bound to another user id"* ]] || fail "the install says nothing of it: $said"
sudo security find-generic-password -s $ITEM -a 12345 $KC >/dev/null || fail "the install took the secret of another id"
sudo $ROOT/installer/lgr-server service uninstall
echo "PASSED"
