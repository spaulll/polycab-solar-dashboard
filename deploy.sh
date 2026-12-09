#!/usr/bin/env bash
# Prod deploy — run ON the prod host from the repo root: ./deploy.sh
# Flow: push from dev to GitHub, then pull + install deps + restart here.
# Local-only files (.env, solar_data.db*, backups, .backup.env) are
# git-ignored and never touched by the pull.
#
# First run: if the solar-dashboard systemd unit doesn't exist yet, you'll
# be asked whether to create and enable it (needs root).
set -euo pipefail

cd "$(dirname "$0")"
ROOT="$(pwd)"
SVC="solar-dashboard.service"
# Overridable for testing (e.g. UNIT_DIR=/tmp/units ./deploy.sh).
UNIT_DIR="${UNIT_DIR:-/etc/systemd/system}"

unit_exists() { # $1 = unit name
  [[ -f "$UNIT_DIR/$1" || -f "/lib/systemd/system/$1" ]] ||
    systemctl list-unit-files --type=service 2>/dev/null | grep -q "^$1"
}

env_val() { # $1=file $2=KEY $3=default — last occurrence wins
  local val=""
  if [[ -f "$1" ]]; then
    val="$(grep -E "^[[:space:]]*$2=" "$1" | tail -n1 | cut -d= -f2- | tr -d '[:space:]' || true)"
  fi
  printf '%s' "${val:-$3}"
}

write_unit() {
  local port
  port="$(env_val "$ROOT/.env" PORT 8000)"
  cat >"$UNIT_DIR/$SVC" <<EOF
[Unit]
Description=Solar Dashboard (FastAPI + Modbus poller)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=root
WorkingDirectory=$ROOT
ExecStart=$ROOT/venv/bin/uvicorn main:app --host 0.0.0.0 --port $port --proxy-headers --forwarded-allow-ips="10.10.10.200"
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF
}

FRESH=0
if ! unit_exists "$SVC"; then
  echo "First run: missing systemd unit $SVC"
  answer=""
  if [[ -t 0 ]]; then
    read -r -p "Create and enable it now? [y/N] " answer || true
  else
    echo "Non-interactive shell — skipping unit creation (re-run in a terminal to create it)."
  fi
  if [[ "$answer" =~ ^[Yy]([Ee][Ss])?$ ]]; then
    if [[ "$EUID" -ne 0 && "$UNIT_DIR" == "/etc/systemd/system" ]]; then
      echo "ERROR: creating units needs root — re-run with sudo." >&2
    else
      write_unit
      FRESH=1
      if [[ "$UNIT_DIR" == "/etc/systemd/system" ]]; then systemctl daemon-reload; fi
      echo "Unit written to $UNIT_DIR."
    fi
  fi
fi

git pull --ff-only origin "$(git branch --show-current)"
CHANGED="$(git diff --name-only HEAD@{1} HEAD 2>/dev/null || git ls-files)"

if [[ -n "$CHANGED" || "$FRESH" -eq 1 ]]; then
  if [[ ! -x venv/bin/uvicorn ]]; then
    echo "Creating venv…"
    python3 -m venv venv
  fi
  ./venv/bin/pip install -q -r requirements.txt
  if (( FRESH )); then
    systemctl enable --now "$SVC"
  else
    systemctl restart "$SVC"
  fi
  # Health check: wait for the API to come up (max ~15s).
  for i in $(seq 1 15); do
    if curl -fsS -o /dev/null "http://127.0.0.1:$(env_val "$ROOT/.env" PORT 8000)/api/status"; then
      echo "OK: $SVC is healthy after deploy."
      exit 0
    fi
    sleep 1
  done
  echo "ERROR: $SVC did not answer on /api/status after restart." >&2
  exit 1
else
  echo "No changes to deploy — nothing to do."
fi
