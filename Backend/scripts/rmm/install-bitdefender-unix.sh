#!/bin/bash
# NVT Essentials: automatic Bitdefender (GravityZone) install for macOS and
# Linux, run by Tactical RMM as root. The Windows equivalent is NVT's
# "Bitdefender GravityZone API Deployer" PowerShell script.
#
# Setup: Tactical RMM > Settings > Script Manager > New Script, type Shell,
# platforms macOS and Linux, paste this file, and give it the same environment
# variables as the Windows deployer:
#   GZ_ACCESS_URL={{global.GZ_ACCESS_URL}}      e.g. https://cloud.gravityzone.bitdefender.com/api
#   GZ_API_KEY={{global.GZ_API_KEY}}
#   GZ_KEY_TYPE={{global.GZ_KEY_TYPE}}          "Service" for an X-API-Key key, otherwise a user key
#   GZ_COMPANY_ID={{client.gz_company_id}}
#   GZ_PACKAGE_NAME={{client.gz_package_name}}  optional
# Default timeout 1800. Then set the script's id in the portal's env as
# RMM_SCRIPT_ANTIVIRUS_INSTALL_ID_MAC and/or RMM_SCRIPT_ANTIVIRUS_INSTALL_ID_LINUX.
#
# It asks GravityZone for the company's installer, downloads it and installs it
# silently. Nothing is done if Bitdefender is already on the computer.
#
# macOS: the install itself is unattended, but macOS only lets a person (or an
# MDM profile) grant Full Disk Access and allow the Bitdefender network
# extension. Until the customer does that in System Settings, protection is
# partial. Set GZ_DRY_RUN=1 to only print the installer address.

LOG_DIR=/var/log/nvt
mkdir -p "$LOG_DIR" 2>/dev/null
LOG="$LOG_DIR/bitdefender_deploy.log"
say() { echo "[$(date '+%H:%M:%S')] $*" | tee -a "$LOG" 2>/dev/null; }
fail() { say "FAIL: $*"; exit 1; }
unresolved() { [ -z "$1" ] || case "$1" in *'{{'*) true ;; *) false ;; esac; }

OS="$(uname -s)"
say "Bitdefender GravityZone deployment on $(hostname) ($OS)"

# 1. Already installed?
if [ -z "$GZ_DRY_RUN" ]; then
  [ "$(id -u)" -eq 0 ] || fail "Must run as root."
  if [ "$OS" = "Darwin" ] && [ -d /Library/Bitdefender/AVP/product ]; then say "Bitdefender is already installed. Nothing to do."; exit 0; fi
  if [ "$OS" = "Linux" ] && [ -d /opt/bitdefender-security-tools ]; then say "Bitdefender is already installed. Nothing to do."; exit 0; fi
fi

if unresolved "$GZ_ACCESS_URL" || unresolved "$GZ_API_KEY" || unresolved "$GZ_COMPANY_ID"; then
  fail "Missing GZ_ACCESS_URL, GZ_API_KEY or GZ_COMPANY_ID (Tactical key store and client fields)."
fi

# 2. Ask GravityZone for this company's installer links.
PARAMS="\"companyId\":\"$GZ_COMPANY_ID\""
if ! unresolved "$GZ_PACKAGE_NAME"; then PARAMS="$PARAMS,\"packageName\":\"$GZ_PACKAGE_NAME\""; fi
BODY="{\"jsonrpc\":\"2.0\",\"id\":\"nvt\",\"method\":\"getInstallationLinks\",\"params\":{$PARAMS}}"
API="${GZ_ACCESS_URL%/}/v1.0/jsonrpc/packages"
if [ "$GZ_KEY_TYPE" = "Service" ]; then
  REPLY="$(curl -fsS --max-time 60 -H 'Content-Type: application/json' -H "X-API-Key: $GZ_API_KEY" -d "$BODY" "$API")" || fail "GravityZone could not be reached."
else
  REPLY="$(curl -fsS --max-time 60 -H 'Content-Type: application/json' -u "$GZ_API_KEY:" -d "$BODY" "$API")" || fail "GravityZone could not be reached."
fi

# The installer that downloads the right product for this computer itself:
# setup_downloader.dmg on macOS (Intel and Apple silicon), setup_downloader.tar on Linux.
if [ "$OS" = "Darwin" ]; then WANT='setup_downloader\.dmg'; else WANT='setup_downloader\.tar'; fi
URL="$(printf '%s' "$REPLY" | sed 's#\\/#/#g' | grep -o "https://[^\"]*$WANT" | head -n 1)"
[ -n "$URL" ] || fail "GravityZone returned no installer for this system."
case "$URL" in https://*.bitdefender.com/*) ;; *) fail "Unexpected installer address." ;; esac
say "Installer: ${URL%%\?*}"
if [ -n "$GZ_DRY_RUN" ]; then exit 0; fi

# 3. Download. The file must keep its name: the installer reads it.
WORK="$(mktemp -d)" || fail "No temporary folder."
cleanup() {
  [ -n "$MOUNT" ] && hdiutil detach "$MOUNT" -quiet 2>/dev/null
  rm -rf "$WORK"
}
trap cleanup EXIT
cd "$WORK" || fail "No temporary folder."
curl -fsSL --max-time 600 -O "$URL" || fail "The installer could not be downloaded."

# 4. Install silently.
if [ "$OS" = "Darwin" ]; then
  MOUNT="$WORK/mount"
  mkdir "$MOUNT"
  hdiutil attach setup_downloader.dmg -nobrowse -quiet -mountpoint "$MOUNT" || fail "The installer image could not be opened."
  "$MOUNT/SetupDownloader.app/Contents/MacOS/SetupDownloader" --silent || fail "The installer reported an error."
else
  tar -xf setup_downloader.tar || fail "The installer archive could not be opened."
  chmod +x installer
  ./installer </dev/null || fail "The installer reported an error."
fi

# 5. Verify (the product is downloaded in the background, so allow some time).
for _ in $(seq 1 60); do
  if [ "$OS" = "Darwin" ] && [ -d /Library/Bitdefender/AVP/product ]; then say "SUCCESS: Bitdefender is installed. Full Disk Access and the network extension still need the customer's approval in System Settings."; exit 0; fi
  if [ "$OS" = "Linux" ] && systemctl is-active --quiet 'bdsec*' 2>/dev/null; then say "SUCCESS: Bitdefender is installed and running."; exit 0; fi
  sleep 15
done
fail "The installer finished but Bitdefender was not found after 15 minutes."
