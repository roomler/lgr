#!/bin/bash
# What a macOS package holds, against the home it was built from (FR-20.148, B27), on a Mac:
#   check-pkg.sh <pkg> <home>
# Every file of the bundle inside it is the home's, byte for byte, and HOME.json counts them; every program in it has
# a signature that holds; and beside the bundle there is what the package puts on a Mac, and nothing else.
set -euo pipefail
pkg=${1:?usage: check-pkg.sh <pkg> <home>}
home=$(cd "${2:?usage: check-pkg.sh <pkg> <home>}" && pwd)
work=$(mktemp -d)
pkgutil --expand-full "$pkg" "$work/pkg"
payload=$work/pkg/component.pkg/Payload

(cd "$payload" && find . ! -type d | sort) > "$work/has"
{
  (cd "$home/fonts" && for f in *; do echo "./Library/Fonts/LGR Server/$f"; done)
  echo ./opt/lgr-server/installer/lgr-server
  echo ./opt/lgr-server/installer/lgr-server-bundle.tar.gz
  echo ./opt/lgr-server/installer/uninstall.sh
  echo ./usr/local/bin/lgr-server
} | sort > "$work/wants"
diff "$work/wants" "$work/has" || { echo "the package holds something else than it should (> is what it has)"; exit 1; }
for f in "$home"/fonts/*; do cmp "$f" "$payload/Library/Fonts/LGR Server/$(basename "$f")"; done
cmp "$home/lgr-server" "$payload/opt/lgr-server/installer/lgr-server"
[ "$(ls "$work/pkg/component.pkg/Scripts" | sort | tr '\n' ' ')" = 'postinstall preinstall ' ] || { echo "the package runs other scripts than its two"; exit 1; }

mkdir "$work/bundle"
tar -xzf "$payload/opt/lgr-server/installer/lgr-server-bundle.tar.gz" -C "$work/bundle"
[ "$(ls -A "$work/bundle" | wc -l)" -eq 1 ] || { echo "the bundle has more than one home at its top"; exit 1; }
inside=$(echo "$work"/bundle/*)
diff -r "$home" "$inside"
# Installed it is root's, and the service is another user.
closed=$(find "$inside" \( -type f ! -perm -444 \) -o \( -type d ! -perm -555 \))
[ -z "$closed" ] || { echo "not for every user to read:"; echo "$closed"; exit 1; }
files=$(find "$inside" -type f | wc -l | tr -d ' ')
bytes=$(find "$inside" -type f ! -path "$inside/HOME.json" -print0 | xargs -0 stat -f %z | awk '{ s += $1 } END { printf "%.0f", s }')
[ "$(plutil -extract target raw "$inside/HOME.json")" = macos-arm64 ]
[ "$(plutil -extract files raw "$inside/HOME.json") $(plutil -extract bytes raw "$inside/HOME.json")" = "$files $bytes" ] \
  || { echo "HOME.json does not count its home: $files files, $bytes bytes"; exit 1; }
code=0
while IFS= read -r -d '' f; do
  case "$(file -b "$f")" in
    Mach-O*) codesign --verify --strict "$f"; code=$((code + 1)) ;;
  esac
done < <(find "$inside" -type f -print0)
[ "$code" -gt 40 ] || { echo "only $code programs and libraries found"; exit 1; }
echo "$(basename "$pkg"): $(($(stat -f %z "$pkg") / 1000000)) MB; its home: $files files, $((bytes / 1000000)) MB, $code signed programs and libraries, the bundle $(($(stat -f %z "$payload/opt/lgr-server/installer/lgr-server-bundle.tar.gz") / 1000000)) MB"
rm -rf "$work"
