#!/bin/bash
# NVT Essentials: automatic Axcient x360Recover (Direct-to-Cloud) install for
# Linux, run by Tactical RMM as root. The Windows equivalent is NVT's "Axcient
# Direct-to-Cloud Windows Deployment" PowerShell script.
#
# Setup: Tactical RMM > Settings > Script Manager > New Script, type Shell,
# platform Linux, paste this file, environment variable
#   AX_TOKEN_ID={{client.axcient_token_id}}
# and default timeout 1800. Then set the script's id in the portal's env as
# RMM_SCRIPT_BACKUP_INSTALL_ID_LINUX.
#
# Runs Axcient's own installer (install_agent.py) with the client's token.
# Axcient supports 64-bit Intel/AMD only, on the distributions listed at
# https://help.axcient.com/install-an-agent/install-an-agent-linux-x360recover
# The installer adds a kernel module, so it also installs the kernel headers.
#
# There is no macOS version of this script yet: Axcient's Mac installer needs
# an option for the token that is only shown in the x360Recover vault (Clients >
# macOS icon), and backups on a Mac also need Full Disk Access from the customer.

LOG_DIR=/var/log/nvt
mkdir -p "$LOG_DIR" 2>/dev/null
LOG="$LOG_DIR/axcient_deploy.log"
say() { echo "[$(date '+%H:%M:%S')] $*" | tee -a "$LOG" 2>/dev/null; }
fail() { say "FAIL: $*"; exit 1; }

say "Axcient x360Recover deployment on $(hostname)"
[ "$(id -u)" -eq 0 ] || fail "Must run as root."
[ "$(uname -s)" = "Linux" ] || fail "This script is for Linux."
[ "$(uname -m)" = "x86_64" ] || fail "Axcient supports 64-bit Intel/AMD Linux only (this is $(uname -m))."
if [ -x /usr/bin/xcloud-agent ]; then say "The Axcient agent is already installed. Nothing to do."; exit 0; fi
# A leftover configuration makes Axcient's installer stop and ask a question.
[ -d /etc/xcloud ] && fail "An earlier Axcient configuration exists in /etc/xcloud. Please install by hand."
command -v python3 >/dev/null || fail "python3 is required by the Axcient installer."

case "$AX_TOKEN_ID" in
  ''|*'{{'*|*[!A-Za-z0-9_-]*) fail "Missing or invalid AX_TOKEN_ID (Tactical client custom field axcient_token_id)." ;;
esac

WORK="$(mktemp -d)" || fail "No temporary folder."
trap 'rm -rf "$WORK"' EXIT
cd "$WORK" || fail "No temporary folder."
curl -fsSL --max-time 300 -o install_agent.py "https://updates.axcient.cloud/xcloud-agent/install_agent.py" || fail "The Axcient installer could not be downloaded."

# Input from /dev/null: if the installer asks a question (for example on an
# unsupported distribution) it stops instead of waiting for ever.
python3 install_agent.py -t "$AX_TOKEN_ID" </dev/null || fail "The Axcient installer reported an error."

for _ in $(seq 1 18); do
  if systemctl is-active --quiet xcloud-agent; then say "SUCCESS: the Axcient agent is installed and running."; exit 0; fi
  sleep 10
done
fail "The installer finished but the xcloud-agent service is not running."
