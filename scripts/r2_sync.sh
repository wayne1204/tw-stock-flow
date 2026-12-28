#!/usr/bin/env bash
# Mirror web/data/ (the pipeline's whole state: raw/ response cache, stocks/,
# screener.js, margin-call.js, market-backtest.js, taiex-daily.*) to and from
# the Cloudflare R2 bucket, so the daily update can run on a throwaway machine
# (.github/workflows/update.yml).
#
# Usage:
#   scripts/r2_sync.sh pull [--site]      R2 -> web/data/ (before scripts/daily_update.sh)
#                                         --site takes only what a deploy needs: all but raw/, whose
#                                         ~70k files are then not even listed (raw/mops/ is kept, for
#                                         fetch_announcements.py --build-only). Not enough for a fetch
#   scripts/r2_sync.sh push [--margin] [--raw-only] [--remote-size]
#                                         web/data/ -> R2 (after it; unchanged files are skipped)
#                                         --margin skips broker/holder raw caches untouched by margin runs
#                                         --raw-only copies only web/data/raw/ -> R2 raw/ (never touches
#                                         live site files like taiex-daily.* or stocks/*.js)
#                                         --remote-size queries R2 size instead of local du -sb
#   scripts/r2_sync.sh check              Compare the two by size and checksum; changes nothing
#
# Both directions use `rclone copy`, never `sync`: nothing is ever deleted on
# either side, so a run that lost files cannot wipe the remote cache.
# Note: per-stock stores (raw/DJ_ZCO_DAYS/<code>.json) hold full history in one
# file, so always run `pull` before a local fetch and `push` straight after to
# avoid overwriting newer days on R2.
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

ACTION="${1:-}"
case "$ACTION" in
  pull|push|check) shift ;;
  *) echo "usage: scripts/r2_sync.sh pull|push|check" >&2; exit 2 ;;
esac

REMOTE_SIZE=0
SITE=0
MARGIN=0
RAW_ONLY=0
EXTRA_FILTERS=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --margin)
      MARGIN=1; shift ;;
    --raw-only)
      [[ "$ACTION" == push ]] || { echo "r2_sync.sh: --raw-only only goes with push" >&2; exit 2; }
      RAW_ONLY=1; shift ;;
    --remote-size) REMOTE_SIZE=1; shift ;;
    --site)
      [[ "$ACTION" == pull ]] || { echo "r2_sync.sh: --site only goes with pull" >&2; exit 2; }
      SITE=1; shift ;;
    *) echo "r2_sync.sh: unknown option: $1" >&2; exit 2 ;;
  esac
done

if (( MARGIN )); then
  # Margin/backfill runs never touch broker or shareholder raw caches.
  if (( RAW_ONLY )); then
    EXTRA_FILTERS+=(--exclude 'DJ_ZCO_DAY/**' --exclude 'DJ_ZCO_DAYS/**' --exclude 'DJ_ZCO/**' --exclude 'TDCC/**')
  else
    EXTRA_FILTERS+=(--exclude 'raw/DJ_ZCO_DAY/**' --exclude 'raw/DJ_ZCO_DAYS/**' --exclude 'raw/DJ_ZCO/**' --exclude 'raw/TDCC/**')
  fi
fi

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
  [[ -n "${!v}" ]] || { echo "r2_sync.sh: CLOUDFLARE_ACCOUNT_ID, R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY must be set" >&2; exit 1; }
done

RCLONE="${RCLONE:-$(command -v rclone || true)}"
[[ -z "$RCLONE" && -x "$HOME/.local/bin/rclone" ]] && RCLONE="$HOME/.local/bin/rclone"
[[ -n "$RCLONE" ]] || { echo "r2_sync.sh: rclone not found; install it or set RCLONE=/path" >&2; exit 1; }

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

# Locks, fetch_data.py's write-then-rename temp files (<file>.<pid>.tmp),
# corrupt-store backups and rclone's own in-flight downloads never leave the
# machine that made them.
FILTERS=(--exclude '.fetch_stocks.lock' --exclude '*.lock' --exclude '*.tmp' --exclude '*.partial' --exclude '*.corrupt*')
# ~77k small files: many parallel transfers, one listing call per directory tree.
TUNING=(--fast-list --transfers 128 --checkers 128 --stats 60s --stats-one-line --stats-log-level NOTICE)

case "$ACTION" in
  pull)
    mkdir -p "$LOCAL"
    if (( SITE )); then
      # No --fast-list: it lists the whole bucket whatever the filters say. And
      # --filter throughout, as rclone does not promise an order for a mix.
      "$RCLONE" copy "$REMOTE" "$LOCAL" --checksum --filter '- *.lock' --filter '- *.tmp' --filter '- *.partial' \
        --filter '- *.corrupt*' --filter '+ /raw/mops/**' --filter '- /raw/**' "${TUNING[@]:1}"
      exit 0
    fi
    "$RCLONE" copy "$REMOTE" "$LOCAL" --checksum "${FILTERS[@]}" "${TUNING[@]}"
    ;;
  push)
    # R2 has no spending cap, so stop here instead: refuse to upload once the
    # bucket nears the 10 GB free tier. Under GitHub Actions on weekdays, the
    # preceding pull mirrors R2 so local du -sb is an accurate, fast proxy;
    # outside CI, on Saturdays, or with --remote-size, query R2 directly.
    if [[ "${GITHUB_ACTIONS:-}" == true ]] && (( ! REMOTE_SIZE )) && [[ "$(date +%u)" != 6 ]]; then
      used="$(du -sb "$LOCAL" | cut -f1 || true)"
      [[ -n "$used" ]] || { echo "r2_sync.sh: could not read local data size; not pushing" >&2; exit 1; }
      label="local web/data"
    else
      used="$("$RCLONE" size "$REMOTE" --json --fast-list | grep -o '"bytes":[0-9]*' | cut -d: -f2 || true)"
      [[ -n "$used" ]] || { echo "r2_sync.sh: could not read the bucket size; not pushing" >&2; exit 1; }
      label="bucket"
    fi
    if (( used > R2_MAX_BYTES )); then
      echo "r2_sync.sh: $label holds $((used / 1000000)) MB, over R2_MAX_BYTES ($((R2_MAX_BYTES / 1000000)) MB); not pushing" >&2
      exit 1
    fi
    echo "$label holds $((used / 1000000)) MB of $((R2_MAX_BYTES / 1000000)) MB allowed"
    if (( RAW_ONLY )); then
      "$RCLONE" copy "$LOCAL/raw" "$REMOTE/raw" --checksum "${FILTERS[@]}" "${EXTRA_FILTERS[@]}" "${TUNING[@]}"
    else
      "$RCLONE" copy "$LOCAL" "$REMOTE" --checksum "${FILTERS[@]}" "${EXTRA_FILTERS[@]}" "${TUNING[@]}"
    fi
    ;;
  check)
    "$RCLONE" check "$LOCAL" "$REMOTE" "${FILTERS[@]}" --fast-list --checkers 64
    ;;
esac
