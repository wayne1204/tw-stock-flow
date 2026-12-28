/**
 * Cloudflare Worker Cron Trigger for tw-stock-flow.
 *
 * Dispatches .github/workflows/update.yml via GitHub's workflow_dispatch REST
 * API so daily runs are scheduled by Cloudflare instead of GitHub Actions'
 * best-effort cron queue.
 */

// Keys must match worker/wrangler.toml exactly. Cloudflare counts 1 = Sunday,
// so day names are used: "1-5" would mean Sun-Thu and skip Fridays.
// Saturday's full run refetches every stock's weekly shareholder page
// (stock_pages.holders_fresh_since), which would otherwise land on Monday's.
export const CRON_TO_RUN = Object.freeze({
  "30 7 * * MON-FRI": "market",
  "0 11 * * MON-FRI": "full",
  "0 13 * * MON-FRI": "margin",
  "0 4 * * SAT": "full",
});

export function runForCron(cron) {
  const run = CRON_TO_RUN[cron];
  if (!run) {
    throw new Error(`Unsupported cron expression: ${cron}`);
  }
  return run;
}

export async function dispatchWorkflow(env, run, fetchImpl = fetch) {
  if (!env?.GITHUB_TOKEN) {
    throw new Error("Missing GITHUB_TOKEN secret");
  }
  const repo = env.GITHUB_REPO || "wayne1204/tw-stock-flow";
  const workflow = env.GITHUB_WORKFLOW || "update.yml";
  const ref = env.GITHUB_REF || "main";

  const url = `https://api.github.com/repos/${repo}/actions/workflows/${workflow}/dispatches`;
  const res = await fetchImpl(url, {
    method: "POST",
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${env.GITHUB_TOKEN}`,
      "Content-Type": "application/json",
      "User-Agent": "tw-stock-flow-cron",
      "X-GitHub-Api-Version": "2022-11-28",
    },
    body: JSON.stringify({ ref, inputs: { run } }),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(
      `GitHub workflow_dispatch failed (${res.status} ${res.statusText}): ${body.slice(0, 500)}`
    );
  }
}

export default {
  async scheduled(controller, env, ctx) {
    const run = runForCron(controller.cron);
    const task = dispatchWorkflow(env, run);
    if (ctx?.waitUntil) {
      ctx.waitUntil(task);
    }
    await task;
  },
};
