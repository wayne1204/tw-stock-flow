/**
 * Property tests on top of helpers.js, with fast-check generating the inputs
 * and shrinking whatever fails.
 *
 *   module.exports = suite("title", async (P, t) => { … });
 *   P.holds("name", [arbitraries], (a, b) => boolean, { runs });
 *   P.everyCase("name", iterable, x => boolean);      a proof: the whole domain is tried
 *   P.counterexample("name", () => boolean, detail);  a known defect, still there
 *
 * Runs are seeded, so a red build means the code changed and not the dice.
 * PROP_SEED=random looks for new counterexamples, PROP_SCALE=20 looks 20 times harder;
 * a failure prints the seed that replays it.
 *
 * A counterexample passes while the defect reproduces. Once it is fixed the
 * test fails, asking for the invariant to be asserted instead: that keeps
 * tests/INVARIANTS.md honest in both directions.
 */
"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");

const ROOT = path.join(__dirname, "..", "..");
const read = p => fs.readFileSync(path.join(ROOT, p), "utf8");

function props(t) {
  const fc = require("fast-check");
  const env = process.env.PROP_SEED;
  const seed = env === "random" ? Date.now() % 0x7fffffff : Number(env) || 20261224;
  let queue = Promise.resolve();
  async function check(name, arbs, pred, numRuns) {
    let out = null;
    // assert() is asynchronous since fast-check 5 and hands its result to plugins
    await fc.assert(fc.property(...arbs, (...xs) => pred(...xs.slice(0, arbs.length))),
      { seed, numRuns, noDefaultPlugins: true, plugins: [() => ({ onAllRunsComplete: r => { out = r; } })] });
    const ok = !!out && !out.failed && out.numRuns === numRuns;
    t.ok(name, ok, ok ? `${numRuns} random cases` : !out ? "did not run"
      : `seed ${out.seed}: ${fc.stringify(out.counterexample).slice(0, 1500)}` +
        (out.errorInstance ? " · " + String(out.errorInstance.message || out.errorInstance).split("\n")[0] : ""));
  }
  return {
    fc,
    /** `pred`, sync or async, returns false or throws on a violation. Runs in order; suite() waits for all. */
    holds(name, arbs, pred, { runs = 300 } = {}) {
      queue = queue.then(() => check(name, arbs, pred, Math.max(1, Math.round(runs * (Number(process.env.PROP_SCALE) || 1)))));
      return queue;
    },
    everyCase(name, cases, pred) {
      let n = 0;
      for (const x of cases) {
        n++;
        if (!pred(x)) return t.ok(name, false, `fails at ${JSON.stringify(x)}`);
      }
      return t.ok(name, n > 0, `all ${n} cases`);
    },
    counterexample(name, stillThere, detail) {
      const there = stillThere();
      return t.ok(`known counterexample: ${name}`, there, there ? detail
        : "no longer reproduces. If it was fixed, assert the invariant here and update tests/INVARIANTS.md");
    },
    done: () => queue
  };
}

/** A tests/js suite of properties: run(P, t), P from props(t). Skips without fast-check. */
function suite(name, run) {
  return { name,
    needs() {
      try { require.resolve("fast-check"); } catch { return "fast-check not installed — run: npm install"; }
      return null;
    },
    async run(t) {
      const P = props(t);
      await run(P, t);
      await P.done();          // so a property nobody awaited still runs
    } };
}

/**
 * The source of one declaration (`const x = …` or `function x(…) {…}`) inside a
 * page script, whose closures nothing else can reach. Throws when it is gone,
 * so a rename cannot leave a test checking nothing.
 */
function cut(file, start) {
  const src = read(file), from = src.indexOf(start);
  if (from < 0) throw new Error(`${file} no longer has \`${start}\``);
  if (src.indexOf(start, from + 1) >= 0) throw new Error(`${file} has \`${start}\` more than once`);
  // The shortest run of whole lines that parses as a declaration
  for (let end = src.indexOf("\n", from); end >= 0; end = src.indexOf("\n", end + 1)) {
    const code = src.slice(from, end);
    try { new vm.Script(`(function(){${code}\n})`); } catch { continue; }
    if (/[;}]\s*(?:\/\/.*)?$/.test(code)) return code;
  }
  throw new Error(`cannot find the end of \`${start}\` in ${file}`);
}

/** Evaluate `code` with `scope`'s names in reach; returns the value of `result`. */
const evaluate = (code, scope, result) =>
  new Function(...Object.keys(scope), `"use strict";${code}\nreturn (${result});`)(...Object.values(scope));

/** window.TWF from web/js/common.js, under a DOM just big enough to load it. */
function loadTWF() {
  const el = { dataset: {} };
  const document = { documentElement: el, addEventListener() {}, getElementById: () => null };
  const window = { innerWidth: 1200 };
  evaluate(read("web/js/common.js"), { window, document, getComputedStyle: () => ({ getPropertyValue: () => "#123456" }) }, "null");
  return window.TWF;
}

/** Weekday dates from `from` on, YYYY-MM-DD. */
function weekdays(n, from = "2024-01-01") {
  const out = [];
  for (let t = Date.parse(from); out.length < n; t += 864e5) {
    const d = new Date(t);
    if (d.getUTCDay() % 6) out.push(d.toISOString().slice(0, 10));
  }
  return out;
}

module.exports = { ROOT, read, suite, cut, evaluate, loadTWF, weekdays };
