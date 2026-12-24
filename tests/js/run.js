#!/usr/bin/env node
/**
 * Test runner.
 *
 *   node tests/js/run.js         run everything
 *   node tests/js/run.js detect  run only suites whose filename matches "detect"
 *   TEST_JOBS=1 npm test         one suite at a time (default: one per CPU core)
 *
 * Three kinds of suite are collected:
 *   *.test.js        JS modules exporting { name, needs?, run(t) }  (see helpers.js)
 *   verify.js        the data + acceptance-criteria report in scripts/
 *   tests/py/*.py    the Python unittest suites for the fetchers
 *
 * Suites that cannot run (missing data file, missing dev dependency) are SKIPPED
 * loudly rather than silently passing — a skipped guard is not a green guard.
 */
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn, spawnSync } = require("child_process");
const { makeContext, C, c } = require("./helpers.js");

const TESTS_DIR = __dirname;
const ROOT = path.join(TESTS_DIR, "..", "..");
const PY_TESTS_DIR = path.join(TESTS_DIR, "..", "py");
const filter = process.argv[2] || "";
const SUITE_TIMEOUT_MS = 300000;  // a hung suite fails, rather than holding up the reports after it
// The page suites, 8 s to 16 s each and slowest last; the others take 3 s or less
const SLOW = ["market", "render", "today", "optimize", "stock"];

let totalPass = 0, totalFail = 0, totalSkip = 0;
const failures = [];

function report(suiteName, results) {
  const pass = results.filter(r => r.pass).length;
  const fail = results.filter(r => r.pass === false).length;
  const skip = results.filter(r => r.skip).length;
  totalPass += pass; totalFail += fail; totalSkip += skip;

  console.log(`\n${c(C.bold, suiteName)}`);
  for (const r of results) {
    if (r.skip) {
      console.log(`  ${c(C.skip, "SKIP")}  ${r.name}${r.detail ? c(C.dim, "  — " + r.detail) : ""}`);
    } else if (r.pass) {
      console.log(`  ${c(C.pass, "PASS")}  ${r.name}${r.detail ? c(C.dim, "  — " + r.detail) : ""}`);
    } else {
      console.log(`  ${c(C.fail, "FAIL")}  ${r.name}${r.detail ? "  — " + r.detail : ""}`);
      failures.push(`${suiteName} :: ${r.name}${r.detail ? "  — " + r.detail : ""}`);
    }
  }
}

/** Run a command to its end: { status, out, error }, plus what it sent over IPC. */
function exec(cmd, args, { env = process.env, ipc = false } = {}) {
  return new Promise(resolve => {
    let out = "", message = null;
    const child = spawn(cmd, args, { cwd: ROOT, env, timeout: SUITE_TIMEOUT_MS, killSignal: "SIGKILL", stdio: ["ignore", "pipe", "pipe", ...(ipc ? ["ipc"] : [])] });
    child.stdout.setEncoding("utf8").on("data", d => { out += d; });
    child.stderr.setEncoding("utf8").on("data", d => { out += d; });
    if (ipc) child.on("message", m => { message = m; });
    child.on("error", error => resolve({ status: null, out, error }));
    // The last message may arrive after "close", but never after "disconnect"
    const drained = ipc ? new Promise(r => child.on("disconnect", r)) : null;
    child.on("close", async (code, signal) => {
      await drained;
      resolve({ status: code ?? signal, out: out.trimEnd(), message });
    });
  });
}

/** A child process as a single suite; its exit code is the verdict. */
function processSuite(suiteName, cmd, args, opts = {}) {
  return async () => {
    const skip = detail => () => report(suiteName, [{ skip: true, name: suiteName, detail }]);
    if (opts.missing) return skip(opts.missing);
    const r = await exec(cmd, args, { env: opts.env });
    if (r.error && r.error.code === "ENOENT") return skip(`${cmd} not found`);
    return () => {
      const ok = r.status === 0;
      console.log(`\n${c(C.bold, suiteName)}`);
      // Indent the child's own output so it reads as part of this report
      for (const line of r.out.split("\n")) console.log("  " + c(C.dim, line));
      console.log(`  ${ok ? c(C.pass, "PASS") : c(C.fail, "FAIL")}  ${suiteName} (exit ${r.status})`);
      ok ? totalPass++ : (totalFail++, failures.push(`${suiteName} exited ${r.status}`));
    };
  };
}

/** A *.test.js module, run by this same file in a process of its own (see runModule). */
function moduleSuite(f) {
  return async () => {
    const r = await exec(process.execPath, [__filename, "--suite", f], { ipc: true });
    return () => {
      if (r.out) console.log(r.out);
      const { name, results } = r.message || { name: f, results: [] };
      // No results, or a crash after them, must not read as a pass
      if (!r.message || r.status !== 0 || !results.length) {
        results.push({ pass: false, name: "suite ran to its end and checked something", detail: `exit ${r.status}${r.error ? " " + r.error.message : ""}` });
      }
      report(name, results);
    };
  };
}

/** Child side of moduleSuite: run one module and send back its name and results. */
async function runModule(f) {
  const t = makeContext();
  let name = f, results = t.results;
  try {
    const mod = require(path.join(TESTS_DIR, f));
    name = mod.name || f;
    const reason = typeof mod.needs === "function" ? mod.needs() : null;
    if (reason) results = [{ skip: true, name: "suite skipped", detail: reason }];
    else {
      try {
        await mod.run(t);
      } catch (e) {
        t.ok("suite ran to completion", false, e && e.stack ? e.stack.split("\n")[0] : String(e));
      }
    }
  } catch (e) {
    results = [{ pass: false, name: `load ${f}`, detail: e.message }];
  }
  // Pages under test may leave timers behind, so do not wait for an idle loop
  process.send({ name, results }, () => process.exit(0));
}

/** Run the suites a few at a time, the heaviest first, and print them in the order given. */
async function runAll(suites) {
  const jobs = Math.max(1, Number(process.env.TEST_JOBS) || os.availableParallelism());
  const queue = [...suites].sort((a, b) => b.weight - a.weight);
  const done = new Map();
  let printed = 0;
  await Promise.all(Array.from({ length: Math.min(jobs, queue.length) }, async () => {
    for (let s; (s = queue.shift());) {
      done.set(s, await s.run());
      while (printed < suites.length && done.has(suites[printed])) done.get(suites[printed++])();
    }
  }));
}

(async () => {
  if (process.argv[2] === "--suite") return runModule(process.argv[3]);
  console.log(c(C.bold, "TW Stock Flow — test suite"));

  // Each suite is { weight, run }: run() resolves to a function that prints its
  // report. The heaviest go first, so that none is left running alone at the end.
  const suites = [];
  const add = (run, weight = 0) => suites.push({ run, weight });

  // ── JS module suites ─────────────────────────────────────────────────────
  for (const f of fs.readdirSync(TESTS_DIR)
    .filter(f => f.endsWith(".test.js"))
    .filter(f => !filter || f.includes(filter))
    .sort()) add(moduleSuite(f), SLOW.indexOf(f.split(".")[0]) + 1);

  // ── Python fetcher suite ─────────────────────────────────────────────────
  if (!filter || "fetch".includes(filter) || filter.includes("fetch")) {
    const py = path.join(PY_TESTS_DIR, "fetch_test.py");
    const venvPy = path.join(ROOT, ".venv", "bin", "python");
    const python = fs.existsSync(venvPy) ? venvPy : "python3";
    add(processSuite("fetch_data.py — parsers & cache (python unittest)", python, [py],
      { missing: fs.existsSync(py) ? null : "tests/py/fetch_test.py not present" }));
    add(processSuite("fetch_stocks.py — parsers (python unittest)", python,
      [path.join(PY_TESTS_DIR, "stock_fetch_test.py")]));
    add(processSuite("fetch_announcements.py — MOPS parsers & stores (python unittest)", python,
      [path.join(PY_TESTS_DIR, "mops_test.py")]));
  }
  if (!filter || "export".includes(filter) || filter.includes("export")) {
    const venvPy = path.join(ROOT, ".venv", "bin", "python");
    // The detect.js parity check runs node; hand it this one, which works
    // even when node is not on PATH.
    add(processSuite("export_daily.py — JSON summary & detect.js parity (python unittest)",
      fs.existsSync(venvPy) ? venvPy : "python3", [path.join(PY_TESTS_DIR, "export_test.py")],
      { env: { ...process.env, NODE: process.execPath } }));
  }
  if (!filter || "bundle".includes(filter) || filter.includes("bundle")) {
    const venvPy = path.join(ROOT, ".venv", "bin", "python");
    add(processSuite("bundle.py — standalone HTML builder (python unittest)",
      fs.existsSync(venvPy) ? venvPy : "python3", [path.join(PY_TESTS_DIR, "bundle_test.py")]));
  }

  // Properties and proofs. Both files run node for the parity checks.
  for (const [f, title, needs] of [
    ["prop_fixes_test.py", "bug fixes as properties, Python side (hypothesis)", ["hypothesis"]],
    ["prop_invariants_test.py", "invariants — proofs and counterexamples, Python side (z3, hypothesis)", ["hypothesis", "z3"]]
  ]) {
    if (filter && !f.replace(/_/g, "-").includes(filter.replace(/_/g, "-"))) continue;
    const venvPy = path.join(ROOT, ".venv", "bin", "python");
    const python = fs.existsSync(venvPy) ? venvPy : "python3";
    const found = spawnSync(python, ["-c", `import importlib.util as u; print(*[m for m in ${JSON.stringify(needs)} if not u.find_spec(m)])`], { encoding: "utf8" });
    const missing = found.status === 0 ? found.stdout.trim() : "";
    add(processSuite(title, python, [path.join(PY_TESTS_DIR, f)],
      { missing: missing ? `no ${missing} — run ${path.relative(ROOT, python)} -m pip install -r tests/requirements.txt` : null,
        env: { ...process.env, NODE: process.execPath } }), SLOW.length);
  }

  // ── Data + acceptance criteria ───────────────────────────────────────────
  if (!filter || "verify".includes(filter) || filter.includes("verify")) {
    const dataFile = path.join(ROOT, "web", "data", "taiex-daily.json");
    add(processSuite("verify.js — data integrity & acceptance criteria", "node", ["scripts/verify.js"],
      { missing: fs.existsSync(dataFile) ? null : "web/data/taiex-daily.json not built — run python3 pipeline/fetch_data.py" }));
  }

  await runAll(suites);

  // ── Summary ──────────────────────────────────────────────────────────────
  console.log("\n" + "─".repeat(64));
  const parts = [
    c(C.pass, `${totalPass} passed`),
    totalFail ? c(C.fail, `${totalFail} failed`) : "0 failed",
    totalSkip ? c(C.skip, `${totalSkip} skipped`) : "0 skipped"
  ];
  console.log("  " + parts.join("  ·  "));
  if (failures.length) {
    console.log(`\n  ${c(C.fail, "Failures:")}`);
    for (const f of failures) console.log("    " + f);
  }
  if (totalSkip) {
    console.log(c(C.dim, "\n  Skipped suites are not passing suites — see the reasons above."));
  }
  console.log("");
  process.exit(totalFail ? 1 : 0);
})();
