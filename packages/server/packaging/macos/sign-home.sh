#!/bin/bash
# Sign every program and library of a macOS home (FR-20.148, B27), before HOME.json counts it and before it is packed:
#   sign-home.sh <home> <identity>      the publisher's "Developer ID Application", or - for a build with test keys
#
# Bun and mongod keep their vendors' own signatures, as on Windows, and mongod ships unmodified (SSPL): both are
# signed with a Developer ID, under the hardened runtime, with a timestamp, which is what the notary asks. Their
# teams are pinned here, and so is the publisher's. Everything else is signed with <identity>, under the hardened runtime.
#
# ⚠ One entitlement, for one program: the PDF browser compiles JavaScript as it runs (jit.entitlements).
# ⚠ `-` is an ad hoc signature, which belongs to no team, and the hardened runtime then refuses the home's own
# libraries. So a build with test keys, and only that one, also turns that check off.
set -euo pipefail
home=${1:?usage: sign-home.sh <home> <identity>}
identity=${2:?usage: sign-home.sh <home> <identity>}
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)

vendor_team() {
  case "$1" in
    bin/bun) echo 7FRXF46ZSN ;;    # Oven
    bin/mongod) echo 4XWMY46275 ;; # MongoDB, Inc.
  esac
}

jit=$here/jit.entitlements
if [ "$identity" = - ]; then
  stamp=--timestamp=none
  for f in jit libs; do
    if [ $f = jit ]; then cp "$jit" "$work/jit"; else plutil -create xml1 "$work/libs"; fi
    /usr/libexec/PlistBuddy -c 'Add :com.apple.security.cs.disable-library-validation bool true' "$work/$f"
  done
  jit=$work/jit
else
  stamp=--timestamp
fi

# An attribute left by an archive becomes a ._ file in the next one, which no manifest lists.
xattr -cr "$home"

# Libraries first, then the programs that load them.
: > "$work/code"
find "$home" -type f -print0 | while IFS= read -r -d '' f; do
  case "$(file -b "$f")" in Mach-O*) echo "${f#"$home"/}" >> "$work/code" ;; esac
done
{ grep '\.dylib$' "$work/code" || true; grep -v '\.dylib$' "$work/code"; } > "$work/ordered"

while IFS= read -r f; do
  team=$(vendor_team "$f")
  if [ -n "$team" ]; then
    codesign --verify --strict "$home/$f"
    codesign -dvv "$home/$f" 2> "$work/said"
    for want in "^TeamIdentifier=$team\$" '^Authority=Developer ID Application: ' 'flags=0x10000(runtime)' '^Timestamp='; do
      grep -q "$want" "$work/said" || { echo "$f is not signed as its vendor signs it (no $want):"; cat "$work/said"; exit 1; }
    done
    echo "  kept    $f ($team)"
    continue
  fi
  args=(--force --options runtime "$stamp" --sign "$identity")
  case "$f" in
    chrome/chrome-headless-shell) args+=(--entitlements "$jit") ;;
    tools/bin/*) [ "$identity" != - ] || args+=(--entitlements "$work/libs") ;;
  esac
  # Apple's timestamp service sometimes does not answer.
  for wait in 10 30 0; do
    codesign "${args[@]}" "$home/$f" && break
    [ $wait != 0 ] || { echo "$f could not be signed"; exit 1; }
    sleep $wait
  done
  codesign --verify --strict "$home/$f"
  [ "$identity" = - ] || [[ "$(codesign -dvv "$home/$f" 2>&1)" == *TeamIdentifier=4TG7586MY5* ]] || { echo "$f is signed by another team"; exit 1; }
  echo "  signed  $f"
done < "$work/ordered"

for f in lgr-server bin/bun bin/mongod chrome/chrome-headless-shell tools/bin/pdftotext; do
  grep -qx "$f" "$work/ordered" || { echo "$f is not in the home, or is no macOS program"; exit 1; }
done
rm -rf "$work"
