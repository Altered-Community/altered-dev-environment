#!/bin/sh
set -eu

# Trust the local Altered dev root CA on macOS or Linux.
# Run manually by the user — never invoked automatically by the AppHost.

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
CA_PATH="${SCRIPT_DIR}/.data/tls/ca.crt"
OS="$(uname -s)"

if [ ! -f "${CA_PATH}" ]; then
  echo "ERROR: Local CA certificate not found at '${CA_PATH}'." >&2
  echo "Start the AppHost once (with Tls:Enabled=true) to generate it." >&2
  exit 1
fi

case "${OS}" in
  Darwin)
    echo "Installing '${CA_PATH}' into the macOS System keychain (may prompt for sudo)..."
    sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain "${CA_PATH}"
    echo "Done. Restart your browser to pick up the change."
    echo "To remove later: sudo security delete-certificate -c 'Altered Local Dev CA' /Library/Keychains/System.keychain"
    ;;
  Linux)
    if command -v update-ca-certificates >/dev/null 2>&1; then
      DEST="/usr/local/share/ca-certificates/altered-local-dev-ca.crt"
      echo "Installing '${CA_PATH}' to '${DEST}' (Debian/Ubuntu, may prompt for sudo)..."
      sudo cp "${CA_PATH}" "${DEST}"
      sudo update-ca-certificates
      echo "To remove later: sudo rm -f '${DEST}' && sudo update-ca-certificates --fresh"
    elif command -v update-ca-trust >/dev/null 2>&1; then
      DEST="/etc/pki/ca-trust/source/anchors/altered-local-dev-ca.crt"
      echo "Installing '${CA_PATH}' to '${DEST}' (Fedora/RHEL, may prompt for sudo)..."
      sudo cp "${CA_PATH}" "${DEST}"
      sudo update-ca-trust extract
      echo "To remove later: sudo rm -f '${DEST}' && sudo update-ca-trust extract"
    elif command -v trust >/dev/null 2>&1; then
      echo "Installing '${CA_PATH}' via p11-kit 'trust anchor' (Arch/etc., may prompt for sudo)..."
      sudo trust anchor --store "${CA_PATH}"
      echo "To remove later: sudo trust anchor --remove '${CA_PATH}'"
    else
      echo "Could not detect a supported CA trust tool on this Linux distro." >&2
      echo "Copy '${CA_PATH}' into your distro's CA anchor directory and refresh its trust store." >&2
      exit 1
    fi
    echo "Done. Restart your browser to pick up the change."
    ;;
  *)
    echo "Unsupported OS '${OS}'. On Windows, run ./trust-ca.ps1 instead." >&2
    exit 1
    ;;
esac

echo ""
echo "Optional tool hints:"
echo "  - Node.js : export NODE_EXTRA_CA_CERTS=\"${CA_PATH}\""
echo "  - curl/CLI: export SSL_CERT_FILE=\"${CA_PATH}\" (or pass --cacert \"${CA_PATH}\")"
echo "  - Firefox : import '${CA_PATH}' under Settings > Privacy & Security > View Certificates."
