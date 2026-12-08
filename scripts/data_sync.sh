#!/usr/bin/env bash
# Mirror web/data/ (the pipeline's whole state: raw/ response cache, stocks/,
# screener.js, margin-call.js, market-backtest.js, taiex-daily.*) to and from
# the Cloudflare R2 bucket, so the daily update can run on a throwaway machine
# (.github/workflows/update.yml).
#
# Usage:
#   scripts/data_sync.sh pull    R2 -> web/data/ (before scripts/update_data.sh)
#   scripts/data_sync.sh push    web/data/ -> R2 (after it; unchanged files are skipped)
#   scripts/data_sync.sh check   Compare the two by size and checksum; changes nothing
#
# Both directions use `rclone copy`, never `sync`: nothing is ever deleted on
# either side, so a run that lost files cannot wipe the remote cache.
#
# Environment (each one read from ./.env when not set; nothing else in .env is loaded):
#   CLOUDFLARE_ACCOUNT_ID   R2 endpoint https://<id>.r2.cloudflarestorage.com
#   R2_ACCESS_KEY_ID        R2 API token scoped to the bucket (read/write)
#   R2_SECRET_ACCESS_KEY
#   R2_BUCKET               default: tw-stock-flow-bucket
#   R2_MAX_BYTES            push refuses once the bucket holds more (default 9 GB, under the free 10 GB)
#   RCLONE                  rclone binary (default: on PATH, else ~/.local/bin/rclone)
#
# rclone is configured entirely from RCLONE_CONFIG_R2_* variables; no rclone.conf.

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

case "${1:-}" in
  pull|push|check) ;;
  *) echo "usage: scripts/data_sync.sh pull|push|check" >&2; exit 2 ;;
esac

env_or_dotenv() {  # print $1 from the environment, else from ./.env
  local name="$1" val="${!1:-}"
  if [[ -z "$val" && -f .env ]]; then
    val="$(sed -n "s/^${name}=//p" .env | tail -n 1)"
    val="${val%\"}"; val="${val#\"}"
  fi
  printf '%s' "$val"
}

ACCOUNT_ID="$(env_or_dotenv CLOUDFLARE_ACCOUNT_ID)"
KEY_ID="$(env_or_dotenv R2_ACCESS_KEY_ID)"
SECRET="$(env_or_dotenv R2_SECRET_ACCESS_KEY)"
BUCKET="$(env_or_dotenv R2_BUCKET)"; BUCKET="${BUCKET:-tw-stock-flow-bucket}"
R2_MAX_BYTES="$(env_or_dotenv R2_MAX_BYTES)"; R2_MAX_BYTES="${R2_MAX_BYTES:-9000000000}"
for v in ACCOUNT_ID KEY_ID SECRET; do
  [[ -n "${!v}" ]] || { echo "data_sync.sh: CLOUDFLARE_ACCOUNT_ID, R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY must be set" >&2; exit 1; }
done

RCLONE="${RCLONE:-$(command -v rclone || true)}"
[[ -z "$RCLONE" && -x "$HOME/.local/bin/rclone" ]] && RCLONE="$HOME/.local/bin/rclone"
[[ -n "$RCLONE" ]] || { echo "data_sync.sh: rclone not found; install it or set RCLONE=/path" >&2; exit 1; }

export RCLONE_CONFIG_R2_TYPE=s3
export RCLONE_CONFIG_R2_PROVIDER=Cloudflare
export RCLONE_CONFIG_R2_ENDPOINT="https://${ACCOUNT_ID}.r2.cloudflarestorage.com"
export RCLONE_CONFIG_R2_ACCESS_KEY_ID="$KEY_ID"
export RCLONE_CONFIG_R2_SECRET_ACCESS_KEY="$SECRET"
# A bucket-scoped token may not list or create buckets; the bucket already exists.
export RCLONE_CONFIG_R2_NO_CHECK_BUCKET=true
unset KEY_ID SECRET

REMOTE="r2:$BUCKET"
LOCAL="$ROOT/web/data"

# Locks, fetch_data.py's write-then-rename temp files (<file>.<pid>.tmp) and
# rclone's own in-flight downloads never leave the machine that made them.
FILTERS=(--exclude '.fetch_stocks.lock' --exclude '*.lock' --exclude '*.tmp' --exclude '*.partial')
# ~75k small files: many parallel transfers, one listing call per directory tree.
TUNING=(--fast-list --transfers 32 --checkers 64 --stats 60s --stats-one-line --stats-log-level NOTICE)

case "${1:-}" in
  pull)
    mkdir -p "$LOCAL"
    "$RCLONE" copy "$REMOTE" "$LOCAL" --checksum "${FILTERS[@]}" "${TUNING[@]}"
    ;;
  push)
    # R2 has no spending cap, so stop here instead: refuse to upload once the
    # bucket nears the 10 GB free tier. A day adds ~5 MB, so 9 GB leaves room.
    used="$("$RCLONE" size "$REMOTE" --json --fast-list | grep -o '"bytes":[0-9]*' | cut -d: -f2)"
    [[ -n "$used" ]] || { echo "data_sync.sh: could not read the bucket size; not pushing" >&2; exit 1; }
    if (( used > R2_MAX_BYTES )); then
      echo "data_sync.sh: bucket holds $((used / 1000000)) MB, over R2_MAX_BYTES ($((R2_MAX_BYTES / 1000000)) MB); not pushing" >&2
      exit 1
    fi
    echo "bucket holds $((used / 1000000)) MB of $((R2_MAX_BYTES / 1000000)) MB allowed"
    "$RCLONE" copy "$LOCAL" "$REMOTE" --checksum "${FILTERS[@]}" "${TUNING[@]}"
    ;;
  check)
    "$RCLONE" check "$LOCAL" "$REMOTE" "${FILTERS[@]}" --fast-list --checkers 64
    ;;
esac
