#!/bin/bash
# The update bundle and the .pkg of a macOS home (FR-20 B27), on a Mac:
#   build-pkg.sh --home dist/home --version N.N.N --out out [--installer-identity <Developer ID Installer>] [--bootstrap <file>]
#
# The package carries the bootstrap and the bundle, as the .deb and the MSI do, and never a version: its postinstall
# hands the bundle to `lgr-server update install-bundle`. Without an identity the package is not signed (test keys).
# --bootstrap puts another program in the bootstrap's place, for the install test's double alone.
set -euo pipefail
home='' version='' out='' installer='' bootstrap=''
while [ $# -gt 0 ]; do
  case "$1" in
    --home) home=$2 ;; --version) version=$2 ;; --out) out=$2 ;; --installer-identity) installer=$2 ;; --bootstrap) bootstrap=$2 ;;
    *) echo "unknown argument $1" >&2; exit 2 ;;
  esac
  shift 2
done
[ -f "$home/HOME.json" ] && [ -n "$version" ] && [ -n "$out" ] || { echo "usage: build-pkg.sh --home <home> --version N.N.N --out <dir>" >&2; exit 2; }
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
mkdir -p "$out"
name="lgr-server-$version-aarch64-apple-darwin"

# Files owned 0:0 and no ._ files: what HOME.json counts is what is unpacked.
export COPYFILE_DISABLE=1
mkdir "$work/bundle"
cp -Rp "$home" "$work/bundle/$name"
tar --no-xattrs --no-mac-metadata --uid 0 --gid 0 --uname root --gname wheel -czf "$out/$name.tar.gz" -C "$work/bundle" "$name"

root=$work/root
mkdir -p "$root/opt/lgr-server/installer" "$root/Library/LaunchDaemons" "$root/Library/Fonts/LGR Server" "$root/usr/local/bin"
install -m 0755 "${bootstrap:-$home/lgr-server}" "$root/opt/lgr-server/installer/lgr-server"
install -m 0644 "$out/$name.tar.gz" "$root/opt/lgr-server/installer/lgr-server-bundle.tar.gz"
install -m 0755 "$here/uninstall.sh" "$root/opt/lgr-server/installer/uninstall.sh"
install -m 0644 "$here/ai.lgrai.server.plist" "$root/Library/LaunchDaemons/ai.lgrai.server.plist"
install -m 0644 "$home"/fonts/*.ttf "$root/Library/Fonts/LGR Server/"
# Dangling until the postinstall installs the first version.
ln -s /opt/lgr-server/current/lgr-server "$root/usr/local/bin/lgr-server"

mkdir "$work/scripts" "$work/packages"
install -m 0755 "$here/scripts/preinstall" "$here/scripts/postinstall" "$work/scripts/"
pkgbuild --quiet --root "$root" --scripts "$work/scripts" --identifier ai.lgrai.server --version "$version" \
  --install-location / --ownership recommended "$work/packages/component.pkg"
sed "s/@VERSION@/$version/" "$here/distribution.xml" > "$work/distribution.xml"
sign=()
[ -z "$installer" ] || sign=(--sign "$installer" --timestamp)
productbuild --quiet --distribution "$work/distribution.xml" --package-path "$work/packages" ${sign[@]+"${sign[@]}"} "$out/$name.pkg"
rm -rf "$work"
ls -l "$out"
