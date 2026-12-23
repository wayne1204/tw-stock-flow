/**
 * scripts/ci.sh and the two workflows around it: CI deploys without waiting for
 * a data run, so nothing may go out untested, and a deploy that finishes late
 * must not leave older code or older data on the site.
 *
 * `gh` is a stub answering from JSON files, through the real jq (gh has its own
 * built in); git runs for real, on throwaway repositories.
 */
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const ROOT = path.join(__dirname, "..", "..");
const read = p => fs.readFileSync(path.join(ROOT, p), "utf8");
const has = cmd => !spawnSync(cmd, ["--version"]).error;

// $STUB/<n>.json answers the n-th call, the last one any further call; "fail" fails it.
const GH = `#!/usr/bin/env bash
echo "$*" >> "$STUB/calls"
n=$(wc -l < "$STUB/calls"); while [ ! -e "$STUB/$n.json" ] && [ "$n" -gt 1 ]; do n=$((n-1)); done
[ "$(cat "$STUB/$n.json")" = fail ] && { echo "gh: HTTP 502" >&2; exit 1; }
while [ $# -gt 0 ]; do [ "$1" = --jq ] && exec jq -r "$2" "$STUB/$n.json"; shift; done
`;

module.exports = {
  name: "ci.sh — CI and data runs deploying side by side",

  needs: () => ["bash", "git", "jq"].every(has) ? null : "needs bash, git and jq",

  run(t) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "twf-ci-"));
    let n = 0;
    /** Run ci.sh in `cwd` with the given gh answers. */
    const ci = (args, answers, env = {}, cwd = ROOT) => {
      const stub = path.join(tmp, `s${n++}`);
      fs.mkdirSync(stub);
      fs.writeFileSync(path.join(stub, "gh"), GH, { mode: 0o755 });
      fs.writeFileSync(path.join(stub, "calls"), "");
      fs.writeFileSync(path.join(stub, "output"), "");
      answers.forEach((a, i) => fs.writeFileSync(path.join(stub, `${i + 1}.json`), typeof a === "string" ? a : JSON.stringify(a)));
      const r = spawnSync("bash", [path.join(cwd, "scripts", "ci.sh"), ...args], { encoding: "utf8", cwd, timeout: 20000, env: {
        ...process.env, PATH: `${stub}:${process.env.PATH}`, STUB: stub, GH_REPO: "o/r", GITHUB_RUN_ID: "7", GITHUB_RUN_ATTEMPT: "1",
        GITHUB_REF: "refs/heads/main", GITHUB_OUTPUT: path.join(stub, "output"), CI_PAUSE: "0.05", WAIT_TESTS_MAX: "15", ...env } });
      return { code: r.status, out: r.stdout + r.stderr, output: fs.readFileSync(path.join(stub, "output"), "utf8"),
        calls: fs.readFileSync(path.join(stub, "calls"), "utf8").trim().split("\n") };
    };

    try {
      // ── The upload waits for the tests ────────────────────
      const jobs = (...test) => ({ jobs: [{ name: "deploy", run_attempt: 1, status: "in_progress", conclusion: null },
        ...test.map(([run_attempt, status, conclusion]) => ({ name: "test", run_attempt, status, conclusion }))] });
      const running = jobs([1, "in_progress", null]), passed = jobs([1, "completed", "success"]);
      const wait = (answers, env) => ci(["wait-tests"], answers, env);
      let r = wait([running, "fail", jobs(), passed]);
      t.ok("wait-tests holds on through a running test, an API error and an empty list, then lets go", r.code === 0 && r.calls.length === 4, `${r.calls.length} calls`);
      for (const c of ["failure", "cancelled", "timed_out", "skipped"]) t.eq(`tests ending in ${c} stop the deploy`, wait([running, jobs([1, "completed", c])]).code, 1);
      t.eq("no result in time stops it", wait([running], { WAIT_TESTS_MAX: "1" }).code, 1);
      t.eq("so does an API that never answers", wait(["fail"], { WAIT_TESTS_MAX: "1" }).code, 1);
      t.eq("a re-run of the deploy alone finds the pass of the first attempt", wait([passed], { GITHUB_RUN_ATTEMPT: "2" }).code, 0);
      r = wait([jobs([1, "completed", "failure"]), jobs([1, "completed", "failure"], [2, "completed", "success"])], { GITHUB_RUN_ATTEMPT: "2" });
      t.ok("a re-run waits for its own tests, whatever the first attempt said", r.code === 0 && r.calls.length === 2);
      t.eq("a failing re-run stops the deploy after an earlier pass",
        wait([jobs([1, "completed", "success"], [2, "completed", "failure"])], { GITHUB_RUN_ATTEMPT: "2" }).code, 1);

      // ── A data run deploys tested code ────────────────────
      const git = (dir, ...a) => {
        const g = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-C", dir, ...a], { encoding: "utf8" });
        if (g.status !== 0) throw new Error(`git ${a.join(" ")}: ${g.stderr}`);
        return g.stdout.trim();
      };
      const origin = path.join(tmp, "origin");
      const write = (dir, f, s) => { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), s); };
      fs.mkdirSync(origin);
      git(origin, "init", "-q"); git(origin, "checkout", "-q", "-b", "main");
      git(origin, "config", "uploadpack.allowAnySHA1InWant", "true");
      const commit = v => {
        write(origin, "web/app.js", v); write(origin, "web/data/taiex-daily.js", `committed ${v}`);
        write(origin, "scripts/ci.sh", read("scripts/ci.sh") + `# ${v}\n`);
        // Each version has its own function; v3 moves a file the others share
        fs.rmSync(path.join(origin, "functions"), { recursive: true, force: true });
        write(origin, `functions/${v}.js`, v);
        write(origin, v === "v3" ? "functions/moved.js" : "functions/shared.js", "the same long enough text to be seen as a rename\n".repeat(5));
        git(origin, "add", "-A"); git(origin, "commit", "-q", "-m", v);
        return git(origin, "rev-parse", "HEAD");
      };
      const v1 = commit("v1"), clone = path.join(tmp, "clone");
      git(tmp, "clone", "-q", "--depth=1", `file://${origin}`, clone);
      const v2 = commit("v2"), v3 = commit("v3");
      write(clone, "web/data/taiex-daily.js", "today's data");
      write(clone, "web/data/stocks/2330.js", "today's stock");
      const list = [v3, v2, v1].map(sha => ({ sha }));
      const checks = (...c) => ({ check_runs: [{ app: { slug: "cloudflare-workers-and-pages" }, conclusion: "success" },
        ...c.map(conclusion => ({ app: { slug: "github-actions" }, conclusion }))] });
      const code = (answers, env) => ci(["use-tested-code"], answers, env, clone);
      const at = f => fs.readFileSync(path.join(clone, f), "utf8");

      const files = () => fs.readdirSync(path.join(clone, "functions")).sort().join();

      r = code([list, checks(null), checks("failure", "cancelled"), checks()]);
      t.ok("with nothing tested the checkout stays and no time is written", r.code === 1 && !r.output && at("web/app.js") === "v1", r.out.trim());
      r = code([list, "fail"]);
      t.ok("nor on an API error, which is tried three times", r.code !== 0 && !r.output && at("web/app.js") === "v1" && r.calls.length === 4);
      r = code([list], { GITHUB_REF: "refs/heads/try" });
      t.ok("a run from another branch keeps that branch's code", r.code === 0 && at("web/app.js") === "v1" && r.calls[0] === "");
      r = code([list, checks(null), checks("success")]);
      t.ok("the newest commit with passed tests is taken, not one still being tested",
        r.code === 0 && at("web/app.js") === "v2" && git(clone, "rev-parse", "HEAD") === v2, r.out.trim());
      t.ok("the run's own data stays", at("web/data/taiex-daily.js") === "today's data" && at("web/data/stocks/2330.js") === "today's stock");
      t.eq("files the new commit lacks are gone, so wrangler cannot ship them", files(), "shared.js,v2.js");
      t.ok("and the time it looked is handed on", /^at=\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ\n$/.test(r.output), r.output.trim());

      r = code([list, checks("cancelled", "success", "failure")]);
      t.ok("one pass counts, whatever cancelled or repeated runs on that commit say", r.code === 0 && at("web/app.js") === "v3" && files() === "moved.js,v3.js", files());
      r = code([list, checks("failure"), checks("success")]);
      t.ok("and back from a commit that failed, its own files leave too", r.code === 0 && at("web/app.js") === "v2" && files() === "shared.js,v2.js", files());
      t.eq("nothing but the data differs from that commit", git(clone, "status", "--porcelain").split("\n").map(l => l.trim().slice(2).trim()).join(), "web/data/taiex-daily.js,web/data/stocks/");

      // ── A CI deploy that overlapped is done again ─────────
      const since = "2026-12-23T14:40:00Z";
      const dispatched = x => x.code === 0 && x.calls.some(c => /^workflow run ci\.yml .*--ref main$/.test(c));
      const redo = runs => dispatched(ci(["redeploy", since], [runs]));
      const done = updatedAt => ({ status: "completed", updatedAt });
      t.eq("no CI run since: nothing to do", redo([done("2026-12-23T14:39:59Z")]), false);
      t.eq("no CI run at all: nothing to do", redo([]), false);
      t.eq("one still going: deploy again", redo([{ status: "in_progress", updatedAt: "2026-12-23T14:30:00Z" }]), true);
      t.eq("one still queued: deploy again", redo([{ status: "queued", updatedAt: "2026-12-23T14:30:00Z" }]), true);
      t.eq("one that ended meanwhile: deploy again", redo([done("2026-12-23T14:41:00Z"), done("2026-12-23T10:00:00Z")]), true);
      t.ok("no deploy of our own (no SINCE): leave it to CI", dispatched(ci(["redeploy", ""], [[]])));
      t.eq("a run from another branch starts nothing", ci(["redeploy", ""], [[]], { GITHUB_REF: "refs/heads/try" }).calls.join(), "");
      t.ok("an API error is not taken for nothing to do", ci(["redeploy", since], ["fail"]).code !== 0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }

    // ── The workflows ───────────────────────────────────────
    const inOrder = (s, ...parts) => parts.reduce((i, p) => i < 0 ? i : s.indexOf(p, i + 1), 0) > 0;
    const ciYml = read(".github/workflows/ci.yml"), update = read(".github/workflows/update.yml"), run = read("run.sh");
    const [testJob, deployJob] = ciYml.split(/^ {2}deploy:$/m);
    t.ok("ci.yml's job is called what ci.sh looks for", /^ {2}test:$/m.test(testJob) && !/^ {4}name:/m.test(testJob));
    t.ok("ci.yml deploys main only, behind the gate, and waits for no data run",
      /github\.event_name != 'pull_request' && github\.ref == 'refs\/heads\/main'/.test(deployJob) &&
      /DEPLOY_GATE: scripts\/ci\.sh wait-tests\n {8}run: \.\/run\.sh deploy/.test(deployJob) && !/update\.yml --|sleep/.test(deployJob));
    t.ok("run.sh asks the gate before it touches Cloudflare", inOrder(run, "stage_files plain", "! $DEPLOY_GATE", "pages project list", "pages deploy"));
    t.ok("update.yml: fetch, tested code, deploy, push to R2, save the cache, redeploy", inOrder(update,
      "run: scripts/daily_update.sh $FLAGS", "run: scripts/ci.sh use-tested-code", "run: ./run.sh deploy", "run: scripts/r2_sync.sh push",
      "actions/cache/save", 'run: scripts/ci.sh redeploy "$SINCE"'));
    t.ok("update.yml never deploys a checkout use-tested-code could not vouch for",
      !/continue-on-error/.test(update) && !/ {8}if:/.test(update.slice(update.indexOf("id: code"), update.indexOf("run: ./run.sh deploy"))) &&
      update.includes("SINCE: ${{ steps.deploy.outcome == 'success' && steps.code.outputs.at || '' }}"));
    t.ok("update.yml deploys once, not inside daily_update.sh too", !/flags='[^']*--deploy/.test(update));
  }
};
