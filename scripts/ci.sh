#!/usr/bin/env bash
# What keeps ci.yml and update.yml from undoing each other's deploys. Each one
# publishes the whole site, code and data, and neither waits for the other:
#
#   ci.yml      new code + the data in R2      update.yml   new data + tested code
#
# so whichever finishes last has to carry the newest of both.
#
# Usage:
#   scripts/ci.sh wait-tests        ci.yml, right before the upload: block until this run's
#                                   `test` job passes; exit 1 if it fails or takes too long
#   scripts/ci.sh use-tested-code   update.yml, before its deploy: move the checkout (all but
#                                   web/data/) to the newest main commit whose `test` passed.
#                                   Writes at=<UTC time> to $GITHUB_OUTPUT once done; if it
#                                   fails, the checkout must not be deployed
#   scripts/ci.sh redeploy [SINCE]  update.yml, once R2 has the new data: if ci.yml ran on main
#                                   at or after SINCE it may have put older data over ours, so
#                                   start it again; it then deploys that code with this data.
#                                   Without SINCE (our own deploy did not happen): start it anyway
#
# Environment: GH_TOKEN, GH_REPO and what Actions sets (GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT,
# GITHUB_REF, GITHUB_OUTPUT). WAIT_TESTS_MAX: seconds before wait-tests gives up (1200);
# CI_PAUSE: seconds between two tries of anything (3).

set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

gh_retry() {  # gh, three tries: one hiccup of the API should not cost a deploy
  local i
  for i in 1 2 3; do
    if gh "$@"; then return 0; fi
    if (( i < 3 )); then sleep "${CI_PAUSE:-3}"; fi
  done
  return 1
}

wait_tests() {
  local deadline=$((SECONDS + ${WAIT_TESTS_MAX:-1200})) state
  while :; do
    # "Re-run failed jobs" leaves a passed `test` in the earlier attempt, hence
    # every attempt, the latest one that has the job. An API error reads as "not yet".
    state="$(gh api "repos/$GH_REPO/actions/runs/$GITHUB_RUN_ID/jobs?filter=all&per_page=100" \
      --jq '[.jobs[] | select(.name == "test")] | max_by(.run_attempt) | "\(.run_attempt) \(.status) \(.conclusion)"' || true)"
    case "$state" in
      *" completed success") echo "Tests passed."; return 0 ;;
      "$GITHUB_RUN_ATTEMPT completed "*) echo "ci.sh: tests did not pass ($state); not deploying" >&2; return 1 ;;
    esac
    if (( SECONDS >= deadline )); then
      echo "ci.sh: no test result in time (last: ${state:-none}); not deploying" >&2
      return 1
    fi
    sleep "${CI_PAUSE:-3}"
  done
}

use_tested_code() {
  # A run started by hand from another branch publishes that branch, as asked.
  if [[ "$GITHUB_REF" != refs/heads/main ]]; then echo "On $GITHUB_REF: keeping its code."; return 0; fi
  local at shas sha passed
  # Taken first: a CI run still going at this moment may finish after our deploy.
  # A minute early, as GitHub's clock is not this machine's.
  at="$(date -u -d '-60 seconds' +%Y-%m-%dT%H:%M:%SZ)"
  shas="$(gh_retry api "repos/$GH_REPO/commits?sha=main&per_page=20" --jq '.[].sha')"
  for sha in $shas; do
    # One pass is enough, whatever other runs on the same commit say: "redeploy"
    # cancels runs, and a commit that passed once is one ci.yml may have put live.
    passed="$(gh_retry api "repos/$GH_REPO/commits/$sha/check-runs?check_name=test&per_page=100" \
      --jq 'any(.check_runs[]; .app.slug == "github-actions" and .conclusion == "success")')"
    if [[ "$passed" == true ]]; then
      if [[ "$sha" != "$(git rev-parse HEAD)" ]]; then
        git fetch -q --depth=1 origin "$sha"
        # The run's data (taiex-daily.* is tracked) must survive the switch. Files
        # $sha lacks go first: wrangler would deploy whatever is in functions/.
        git diff -z --name-only --no-renames --diff-filter=D HEAD "$sha" -- . ':(exclude)web/data' | xargs -0 -r rm -f --
        git checkout -q "$sha" -- . ':(exclude)web/data'
        git reset -q "$sha"
      fi
      echo "Deploying the code of ${sha:0:7}."
      echo "at=$at" >> "$GITHUB_OUTPUT"
      return 0
    fi
  done
  echo "ci.sh: none of the last 20 commits on main has passed its tests" >&2
  return 1
}

redeploy() {
  local since="${1:-}" n
  if [[ "$GITHUB_REF" != refs/heads/main ]]; then echo "On $GITHUB_REF: leaving its deploy alone."; return 0; fi
  if [[ -z "$since" ]]; then
    echo "This run deployed nothing itself: leaving it to CI."
    gh_retry workflow run ci.yml --repo "$GH_REPO" --ref main
    return
  fi
  n="$(gh_retry run list --repo "$GH_REPO" --workflow ci.yml --branch main -L 20 --json status,updatedAt \
    --jq "map(select(.status != \"completed\" or .updatedAt >= \"$since\")) | length")"
  if [[ "$n" == 0 ]]; then echo "No CI run on main since $since: nothing to redo."; return 0; fi
  echo "$n CI run(s) on main since $since: deploying again with this run's data."
  gh_retry workflow run ci.yml --repo "$GH_REPO" --ref main
}

# One command line, read whole: use-tested-code replaces this very file.
case "${1:-}" in
  wait-tests) wait_tests; exit ;;
  use-tested-code) use_tested_code; exit ;;
  redeploy) shift; redeploy "$@"; exit ;;
  *) echo "usage: scripts/ci.sh wait-tests|use-tested-code|redeploy [SINCE]" >&2; exit 2 ;;
esac
