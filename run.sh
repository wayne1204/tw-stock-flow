#!/usr/bin/env bash
# Run the TW Stock Flow dashboard locally, or publish it.
#
# Usage:
#   ./run.sh              Update data (scripts/daily_update.sh), then serve at http://localhost:3001
#   ./run.sh --no-fetch   Skip fetching, serve existing web/data/taiex-daily.json as-is
#   ./run.sh --port 9000  Serve on a custom port
#   ./run.sh deploy                   Publish to Cloudflare Pages (production)
#   ./run.sh deploy --branch preview  Publish a preview with its own *.pages.dev URL
#
# Data is cached in web/data/raw/, so a first-time fetch takes ~110 minutes but
# subsequent runs only fetch new trading days (usually seconds).
#
# Deploy environment:
#   CF_PAGES_PROJECT  Pages project name (default: tw-stock-flow)
#   WRANGLER          wrangler binary (default: on PATH, else the newest nvm one)
#   DEPLOY_GATE       command run once everything is staged; unless it succeeds,
#                     nothing is uploaded (ci.yml: scripts/ci.sh wait-tests)
#   CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID
#                     Read from ./.env (gitignored) when present; not needed
#                     where `wrangler login` has been run.
#
# Deploy uploads only the files in web/ the pages load (plus data/stocks/*.js,
# data/stocks/brokers/*.js and data/stocks/mops/*.js once built, with
# data/margin-call.js and data/screener.js, and data/market-backtest.js once
# pipeline/build_market_backtest.js has), staged into a temp dir.
# wrangler also compiles ./functions (the account API, see README) from the
# repo root, where this script runs; its D1 binding and GOOGLE_CLIENT_ID are
# set once in the Pages project settings.
# scripts/optimize_site.js then packs and cuts up the staged copy for speed.
# web/data/raw/, fetch.log, tests and notes never leave this machine. The project
# is created on first deploy. Safe to call from cron via scripts/daily_update.sh --deploy.

set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"

deploy() {
  # Credentials live in a gitignored .env so cron can deploy without a login.
  if [[ -f .env ]]; then set -a; source .env; set +a; fi
  local project="${CF_PAGES_PROJECT:-tw-stock-flow}" branch=main
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --branch) branch="$2"; shift 2 ;;
      *) echo "Unknown deploy argument: $1" >&2; exit 1 ;;
    esac
  done

  # Cron's PATH has no nvm, and wrangler's shebang needs `node` beside it.
  local wrangler="${WRANGLER:-$(command -v wrangler || true)}"
  if [[ -z "$wrangler" ]]; then
    wrangler="$(ls -1d "$HOME"/.nvm/versions/node/*/bin/wrangler 2>/dev/null | sort -V | tail -n 1 || true)"
  fi
  if [[ -z "$wrangler" || ! -x "$wrangler" ]]; then
    echo "run.sh deploy: wrangler not found; npm i -g wrangler or set WRANGLER=/path" >&2
    exit 1
  fi
  export PATH="$(dirname "$wrangler"):$PATH"

  # Paths are relative to web/, the site root.
  local files=(index.html market.html tpex.html drawdown.html stock.html screener.html backtest.html robots.txt css/common.css js/common.js js/pack.js js/focus.js js/market-chart.js js/us-market.js js/detect.js js/backtest.js js/watchlist.js js/today.js js/market.js js/tpex.js js/drawdown.js js/stock.js js/screener.js js/conditions-core.js js/conditions-page.js data/taiex-daily.js) f
  for f in "${files[@]}"; do
    [[ -s "web/$f" ]] || { echo "run.sh deploy: missing web/$f (run python3 pipeline/fetch_data.py)" >&2; exit 1; }
  done

  # stock.html always ships: index.html links to it, and Pages answers a
  # missing path with index.html, so leaving it out makes the tab silently
  # reload the market page. Without data it shows its own "run
  # fetch_stocks.py" notice instead.
  if [[ -s web/data/stocks/index.js ]]; then
    files+=($(cd web && echo data/stocks/*.js))
    # Per-day broker tables of the tracked stocks, loaded on demand by stock.html
    if compgen -G "web/data/stocks/brokers/*.js" >/dev/null; then
      files+=($(cd web && echo data/stocks/brokers/*.js))
    fi
    # Per-stock MOPS filings (last 2 months of monthly revenue & news), loaded on demand
    if compgen -G "web/data/stocks/mops/*.js" >/dev/null; then
      files+=($(cd web && echo data/stocks/mops/*.js))
    fi
    # index.html's 維持率 < 130% tile shows — without it
    if [[ -s web/data/margin-call.js ]]; then files+=(data/margin-call.js); fi
    # screener.html shows its own "run fetch_stocks.py" notice without it
    if [[ -s web/data/screener.js ]]; then files+=(data/screener.js); fi
    # backtest.html shows its own "run build_market_backtest.js" notice without it
    if [[ -s web/data/market-backtest.js ]]; then files+=(data/market-backtest.js); fi
    # its other look-back windows, loaded when picked
    if compgen -G "web/data/market-backtest-*.js" >/dev/null; then
      files+=($(cd web && echo data/market-backtest-*.js))
    fi
  else
    echo "run.sh deploy: WARNING no web/data/stocks/ (run python3 pipeline/fetch_stocks.py); stock.html ships without data" >&2
  fi
  # market.html shows its own notice without market-pulse.js
  if [[ -s web/data/market-pulse.js ]]; then
    files+=(data/market-pulse.js)
  else
    echo "run.sh deploy: WARNING no web/data/market-pulse.js (run python3 pipeline/fetch_stocks.py); market.html ships without pulse data" >&2
  fi

  # Stamp the deploy time into each page's footer (<!--DEPLOYED--> stays empty,
  # and hidden, everywhere else: locally, over file:// and in the bundle).
  # The version comes from package.json, not a git tag: CI's shallow checkout has no tags.
  local stamp version
  version="$(sed -n 's/^ *"version": *"\([^"]*\)".*/\1/p' package.json | head -n 1)"
  stamp="部署於 $(TZ=Asia/Taipei date '+%Y-%m-%d %H:%M')（台北時間）· ${version:+v$version · }$(git rev-parse --short HEAD)"

  STAGE_ROOT="$(mktemp -d)"
  trap 'rm -rf "$STAGE_ROOT"' EXIT
  stage_files() {  # a fresh, stamped copy of the site in $STAGE_ROOT/$1
    STAGE="$STAGE_ROOT/$1"
    for f in "${files[@]}"; do
      mkdir -p "$STAGE/$(dirname "$f")"
      cp "web/$f" "$STAGE/$f"
    done
    sed -i "s|<!--DEPLOYED-->|$stamp|" "$STAGE/index.html" "$STAGE/market.html" "$STAGE/tpex.html" "$STAGE/drawdown.html" "$STAGE/stock.html" "$STAGE/screener.html" "$STAGE/backtest.html"
  }

  # Packed data, long-lived caching, a cut-up backtest table: the staged copy only
  # (see scripts/optimize_site.js). A failed run may leave files half written, so
  # the plain files are staged anew: it costs speed, not the deploy.
  stage_files site
  if ! node scripts/optimize_site.js "$STAGE"; then
    echo "run.sh deploy: WARNING optimize_site.js failed; deploying the plain files" >&2
    stage_files plain
  fi

  # CI stages while its tests run: the upload waits for their verdict here.
  if [[ -n "${DEPLOY_GATE:-}" ]] && ! $DEPLOY_GATE; then
    echo "run.sh deploy: DEPLOY_GATE ($DEPLOY_GATE) said no; nothing uploaded" >&2
    exit 1
  fi

  # First deploy: create the project. "Already exists" is the normal case after.
  # --force keeps it a classic Pages project; wrangler 4.148+ otherwise hands
  # creation to Workers, which fails without a Worker config.
  if ! "$wrangler" pages project list 2>/dev/null | grep -qw "$project"; then
    "$wrangler" pages project create "$project" --production-branch main --force
  fi

  local data_end
  data_end="$(sed -n 's/.*"end": "\([0-9-]*\)".*/\1/p' web/data/taiex-daily.js | head -n 1)"
  "$wrangler" pages deploy "$STAGE" \
    --project-name "$project" \
    --branch "$branch" \
    --commit-hash "$(git rev-parse HEAD)" \
    --commit-message "data through $data_end" \
    --commit-dirty=true
}

if [[ "${1:-}" == "deploy" ]]; then
  shift
  deploy "$@"
  exit 0
fi

PORT=3001
DO_FETCH=1

while [[ $# -gt 0 ]]; do
  case "$1" in
    --no-fetch) DO_FETCH=0; shift ;;
    --port) PORT="$2"; shift 2 ;;
    -h|--help)
      grep '^#' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *) echo "Unknown argument: $1" >&2; exit 1 ;;
  esac
done

# The same update the scheduled runs do (market, stocks, backtest summary);
# progress goes to fetch.log as well as the terminal.
if [[ "$DO_FETCH" -eq 1 ]]; then
  echo "Updating data (incremental; cached responses are reused)..."
  scripts/daily_update.sh
fi

echo "Serving dashboard at http://localhost:${PORT}"
exec python3 -m http.server "$PORT" --directory web
