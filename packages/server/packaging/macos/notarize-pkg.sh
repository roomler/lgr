#!/bin/bash
# Notarised by Apple, stapled, and accepted by this Mac (FR-20.148, B27), in the release environment alone:
#   KEY_P8=<base64> KEY_ID=… ISSUER_ID=… notarize-pkg.sh <signed pkg> <home>
# ⚠ Stapling changes the package: its checksum is taken after this.
set -euo pipefail
pkg=${1:?usage: notarize-pkg.sh <signed pkg> <home>}
home=${2:?usage: notarize-pkg.sh <signed pkg> <home>}
: "${KEY_P8:?is empty in the release environment}" "${KEY_ID:?is empty in the release environment}" "${ISSUER_ID:?is empty in the release environment}"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
(umask 077; echo "$KEY_P8" | base64 -d > "$work/key.p8")
key=(--key "$work/key.p8" --key-id "$KEY_ID" --issuer "$ISSUER_ID")

# A refusal's reasons are in the log alone, and it ends `submit --wait` with 0.
xcrun notarytool submit "$pkg" "${key[@]}" --wait --timeout 40m --output-format json > "$work/answer.json" || true
cat "$work/answer.json"
id=$(jq -r '.id // empty' "$work/answer.json")
[ -z "$id" ] || xcrun notarytool log "$id" "${key[@]}" "$work/log.json" || true
[ "$(jq -r '.status // empty' "$work/answer.json")" = Accepted ] || { cat "$work/log.json" 2>/dev/null || true; echo "::error::Apple did not accept $(basename "$pkg")"; exit 1; }
# Apple's log may come later than its answer, which is what counts.
if [ -s "$work/log.json" ]; then
  jq '{status, issues, files: (.ticketContents // [] | length)}' "$work/log.json" || true
else
  echo "::warning::Apple accepted $(basename "$pkg") and gave no log of it yet"
fi

xcrun stapler staple "$pkg"
xcrun stapler validate "$pkg"
said=$(pkgutil --check-signature "$pkg"); echo "$said"
[[ "$said" == *'(4TG7586MY5)'* ]] || { echo "::error::$(basename "$pkg") is not signed by the publisher's team"; exit 1; }
spctl --assess --type install --verbose=4 "$pkg" 2>&1 | tee "$work/said"
grep -q 'source=Notarized Developer ID' "$work/said" || { echo "::error::this Mac does not accept $(basename "$pkg") as notarised"; exit 1; }
# The programs lie in an archive inside the package: whether Apple's ticket names each of them too.
for f in lgr-server bin/bun bin/mongod chrome/chrome-headless-shell tools/bin/pdftotext; do
  if codesign --verify --strict --check-notarization -R='notarized' "$home/$f" 2>/dev/null; then echo "notarised: $f"; else echo "::warning::$f carries no notarisation of its own"; fi
done
