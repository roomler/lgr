#!/bin/bash
# Whether the certificate that signs the macOS server's package can do it (FR-20.148, B27), on any Linux:
#   INSTALLER_P12=<base64> CERT_PW=… [APP_P12=<base64>] check-apple-installer-cert.sh
# It opens with the password, holds its private key, is the publisher's "Developer ID Installer" and is in date.
#
# ⚠ It prints only its own words: never the password, nor what is in the file, nor what openssl says of either.
# ⚠ macOS reads fewer kinds of .p12 than openssl does. The application certificate's (APP_P12) is one it reads,
# since it signs releases, so the installer's is held against it.
set -euo pipefail
TEAM=4TG7586MY5
: "${INSTALLER_P12:?is empty in the release environment}" "${CERT_PW:?is empty in the release environment}"
export CERT_PW
umask 077
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
no() { echo "::error::the installer certificate $1"; exit 1; }

# An old .p12 opens with -legacy alone.
opened() { # <file> <openssl pkcs12's arguments...>
  local file=$1; shift
  openssl pkcs12 -in "$file" -passin env:CERT_PW "$@" 2>/dev/null || openssl pkcs12 -legacy -in "$file" -passin env:CERT_PW "$@" 2>/dev/null
}
# How it is sealed: the names of the algorithms, without their salts and counts.
sealed() { { openssl pkcs12 -in "$1" -passin env:CERT_PW -info -noout 2>&1 || openssl pkcs12 -legacy -in "$1" -passin env:CERT_PW -info -noout 2>&1; } | grep -oE '^MAC: ?[A-Za-z0-9-]+|PBES2|PBKDF2|AES-[0-9]+-CBC|pbeWith[A-Za-z0-9-]+' | sort -u; }

printf '%s' "$INSTALLER_P12" | base64 -d > "$work/installer.p12" 2>/dev/null || no "is not base64"
opened "$work/installer.p12" -noout || no "does not open with APPLE_CERT_PASSWORD, or is no .p12"
opened "$work/installer.p12" -clcerts -nokeys | openssl x509 -out "$work/cert.pem" 2>/dev/null || no "file holds no certificate of its own"
opened "$work/installer.p12" -nocerts -nodes | openssl pkey -pubout -out "$work/key.pub" 2>/dev/null || no "file holds no private key"
openssl x509 -in "$work/cert.pem" -noout -pubkey | cmp -s - "$work/key.pub" || no "is not its private key's"
subject=$(openssl x509 -in "$work/cert.pem" -noout -subject -nameopt multiline)
[[ "$subject" == *"= Developer ID Installer: "* ]] || no "is no \"Developer ID Installer\", which alone signs a package"
grep -qE "organizationalUnitName +=\s*$TEAM\$" <<< "$subject" || no "is not of the publisher's team"
openssl x509 -in "$work/cert.pem" -noout -checkend 0 >/dev/null || no "has expired"
echo "The installer certificate opens with its password, holds its private key, is the publisher's Developer ID Installer and is in date."
openssl x509 -in "$work/cert.pem" -noout -checkend 5184000 >/dev/null || echo "::warning::the installer certificate expires within 60 days"

if [ -n "${APP_P12:-}" ]; then
  printf '%s' "$APP_P12" | base64 -d > "$work/app.p12" 2>/dev/null || no "has beside it an application certificate that is not base64"
  if [ "$(sealed "$work/installer.p12")" = "$(sealed "$work/app.p12")" ]; then
    echo "Its file is of the same kind as the application certificate's, which macOS reads."
  else
    echo "::warning::the installer certificate's file is of another kind than the application certificate's: a Mac may not read it"
  fi
fi
