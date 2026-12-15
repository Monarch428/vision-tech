#!/bin/bash
# NVT Essentials: automatic Axcient x360Recover (Direct-to-Cloud) install for
# macOS, run by Tactical RMM as root. The Windows equivalent is NVT's "Axcient
# Direct-to-Cloud Windows Deployment" PowerShell script.
#
# Setup: Tactical RMM > Settings > Script Manager > New Script, type Shell,
# platform macOS, paste this file, environment variable
#   AX_TOKEN_ID={{client.axcient_token_id}}
# and default timeout 1800. Then set the script's id in the portal's env as
# RMM_SCRIPT_BACKUP_INSTALL_ID_MAC.
#
# Runs Axcient's own unattended installer with the client's token. The install
# itself needs nothing from the customer, but macOS only lets the agent read
# their files after they allow it under System Settings > Privacy & Security >
# Full Disk Access. No script can give that permission (only an MDM profile can).

LOG_DIR=/var/log/nvt
mkdir -p "$LOG_DIR" 2>/dev/null
LOG="$LOG_DIR/axcient_deploy.log"
say() { echo "[$(date '+%H:%M:%S')] $*" | tee -a "$LOG" 2>/dev/null; }
fail() { say "FAIL: $*"; exit 1; }

say "Axcient x360Recover deployment on $(hostname)"
[ "$(id -u)" -eq 0 ] || fail "Must run as root."
[ "$(uname -s)" = "Darwin" ] || fail "This script is for macOS."

case "$AX_TOKEN_ID" in
  ''|*'{{'*|*[!A-Za-z0-9_-]*) fail "Missing or invalid AX_TOKEN_ID (Tactical client custom field axcient_token_id)." ;;
esac

WORK="$(mktemp -d)" || fail "No temporary folder."
trap 'rm -rf "$WORK"' EXIT
curl -fsSL --max-time 600 -o "$WORK/agent.zip" "https://updates.axcient.cloud/xcloud-agent/xcloudagent-mac.zip" || fail "The Axcient installer could not be downloaded."
ditto -xk "$WORK/agent.zip" "$WORK" || fail "The Axcient installer could not be unpacked."
INSTALLER="$WORK/xCloudAgentInstaller-signed.app/Contents/MacOS/installbuilder.sh"
[ -x "$INSTALLER" ] || fail "The Axcient installer was not found in the download."

# Input from /dev/null: if the installer asks a question it stops instead of
# waiting for ever.
"$INSTALLER" --mode unattended --tokenid "$AX_TOKEN_ID" </dev/null || fail "The Axcient installer reported an error."
say "SUCCESS: the Axcient installer finished. Backups start once the customer allows Full Disk Access."
