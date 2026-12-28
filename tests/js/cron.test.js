/**
 * Cloudflare Worker Cron Trigger (worker/src/index.mjs + worker/wrangler.toml).
 *
 * Verifies cron-to-run mapping, GitHub workflow_dispatch request payload and
 * error handling, and parity with worker/wrangler.toml.
 */
"use strict";

const fs = require("fs");
const path = require("path");
const { pathToFileURL } = require("url");

const ROOT = path.join(__dirname, "..", "..");

module.exports = {
  name: "cron worker — schedule mapping, dispatch API, wrangler.toml parity",

  async run(t) {
    const mod = await import(
      pathToFileURL(path.join(ROOT, "worker", "src", "index.mjs")).href
    );
    const { CRON_TO_RUN, runForCron, dispatchWorkflow } = mod;
    const worker = mod.default;

    // 1. Cron expressions map to the expected run types
    t.eq("07:30 UTC maps to market", runForCron("30 7 * * MON-FRI"), "market");
    t.eq("11:00 UTC maps to full", runForCron("0 11 * * MON-FRI"), "full");
    t.eq("13:00 UTC maps to margin", runForCron("0 13 * * MON-FRI"), "margin");
    t.eq("Saturday 04:00 UTC maps to full", runForCron("0 4 * * SAT"), "full");

    let unknownErr = null;
    try {
      runForCron("0 0 * * *");
    } catch (e) {
      unknownErr = e;
    }
    t.ok("unknown cron throws", unknownErr instanceof Error);

    // 2. wrangler.toml crons stay in lockstep with CRON_TO_RUN
    const toml = fs.readFileSync(path.join(ROOT, "worker", "wrangler.toml"), "utf8");
    const cronsBlock = (toml.match(/crons\s*=\s*\[([\s\S]*?)\]/) || [null, ""])[1];
    const tomlCrons = [...cronsBlock.matchAll(/"([^"]+)"/g)].map(m => m[1]);
    t.eq(
      "wrangler.toml crons match CRON_TO_RUN keys",
      tomlCrons,
      Object.keys(CRON_TO_RUN)
    );

    // 3. dispatchWorkflow sends the expected GitHub REST API request
    const calls = [];
    const okFetch = async (url, init) => {
      calls.push({ url, init });
      return new Response(null, { status: 204, statusText: "No Content" });
    };
    await dispatchWorkflow(
      {
        GITHUB_TOKEN: "ghp_test_token",
        GITHUB_REPO: "wayne1204/tw-stock-flow",
        GITHUB_WORKFLOW: "update.yml",
        GITHUB_REF: "main",
      },
      "margin",
      okFetch
    );
    t.eq("dispatch calls fetch once", calls.length, 1);
    t.eq(
      "dispatch targets workflow_dispatch endpoint",
      calls[0].url,
      "https://api.github.com/repos/wayne1204/tw-stock-flow/actions/workflows/update.yml/dispatches"
    );
    t.eq("dispatch uses POST", calls[0].init.method, "POST");
    t.eq(
      "dispatch sends Bearer token",
      calls[0].init.headers.Authorization,
      "Bearer ghp_test_token"
    );
    t.eq(
      "dispatch sends ref and run input",
      JSON.parse(calls[0].init.body),
      { ref: "main", inputs: { run: "margin" } }
    );

    // 4. Missing token fails fast before calling fetch
    let tokenErr = null;
    try {
      await dispatchWorkflow({}, "full", okFetch);
    } catch (e) {
      tokenErr = e;
    }
    t.ok("missing GITHUB_TOKEN throws", tokenErr instanceof Error && /GITHUB_TOKEN/.test(tokenErr.message));
    t.eq("missing token does not call fetch", calls.length, 1);

    // 5. Non-2xx GitHub API response throws with status and body
    let apiErr = null;
    try {
      await dispatchWorkflow(
        { GITHUB_TOKEN: "ghp_bad" },
        "full",
        async () => new Response('{"message":"Bad credentials"}', { status: 401, statusText: "Unauthorized" })
      );
    } catch (e) {
      apiErr = e;
    }
    t.ok(
      "GitHub API error throws with status and message",
      apiErr instanceof Error && apiErr.message.includes("401") && apiErr.message.includes("Bad credentials")
    );

    // 6. Default export exposes scheduled handler
    t.eq("default export has scheduled handler", typeof worker.scheduled, "function");
  },
};
