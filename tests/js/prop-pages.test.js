/**
 * Fixed bugs that only show in a whole page or a whole script: random clicks on
 * the real backtest.html and screener.html, run.sh deploy on every mix of built
 * files, ci.sh against every state a CI run can be in.
 */
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const { ROOT, read, suite, weekdays } = require("./prop.js");
const Core = require("../../web/js/conditions-core.js");
const { conditions } = require("../../pipeline/conditions.js");
const page = require("./page.js");

const has = cmd => !spawnSync(cmd, ["--version"]).error;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const STUB = `<script>HTMLCanvasElement.prototype.getContext = () => new Proxy({ measureText: t => ({ width: String(t).length * 7 }), canvas: { width: 300, height: 150 } },
  { get: (o, k) => k in o ? o[k] : function () { return this; } });</script>`;

module.exports = suite("properties — every fixed bug, in the page and the deploy", async (P, t) => {
  const { fc } = P;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "twf-prop-"));
  try {
    let dom = null;
    try { require.resolve("jsdom"); require.resolve("echarts/dist/echarts.min.js"); dom = require("jsdom"); }
    catch { t.skip("page properties", "jsdom/echarts not installed — run: npm install"); }
    if (dom) {
      const errors = [], vc = new dom.VirtualConsole();
      vc.on("jsdomError", e => errors.push(e.message));
      const open = (name, data, hash = "") => new dom.JSDOM(page.inlinePage(page.read(name).replace("<title>", STUB + "<title>"), data),
        { runScripts: "dangerously", pretendToBeVisual: true, virtualConsole: vc, url: `http://localhost/${name}${hash}` }).window;

      // ── 99f79e2: the preset chip that matches is lit, however it was reached ──
      const D = weekdays(150);
      const stocks = Array.from({ length: 12 }, (_, k) => ({ code: String(1000 + k), name: "股", holders: [], daily: D.map((date, i) => {
        const close = 100 + (i * 7 + k * 3) % 13;
        return { date, open: 100, high: 130, low: 90, close, volume: 9000 + (i * k) % 700, foreign: (i * 7 + k) % 11 - 5, trust: 1, dealer: 0, marginBalance: 1000 + i % 90, mainForce: null }; }) }));
      const cond = conditions(stocks, D.map(date => ({ date })));
      const w = open("backtest.html", { "data/market-backtest.js": `window.MARKET_BACKTEST=${JSON.stringify({ generatedAt: "2026-10-25T20:00:00", stocks: 12, span: cond.span, conditions: cond })};` });
      await sleep(300);
      const doc = w.document, pressed = el => el.getAttribute("aria-pressed") === "true";
      const click = fc.oneof(
        ...Core.DIMS.map((d, i) => fc.nat(d.states.length - 1).map(v => `#cond-ctl [data-dim="${i}"] button[data-v="${v}"]`)),
        fc.constantFrom(...Core.PRESETS.keys(), "clear").map(i => `#cond-presets button[data-i="${i}"]`));
      await P.holds("99f79e2 a preset chip is lit exactly when the conditions are its own; the link says what is lit", [fc.array(click, { minLength: 1, maxLength: 4 })], clicks => {
        clicks.forEach(c => doc.querySelector(c).click());
        const st = Core.DIMS.map((_, i) => +[...doc.querySelectorAll(`#cond-ctl [data-dim="${i}"] button`)].find(pressed).dataset.v);
        return Core.PRESETS.every(([, o], i) => pressed(doc.querySelector(`#cond-presets button[data-i="${i}"]`)) ===
            Core.DIMS.every((d, k) => k === Core.SIZE || st[k] === (o[d.key] || 0))) &&
          w.location.hash === "#c=" + st.join(".");
      }, { runs: 60 });
      w.close();

      // ── 5fbde8b: search finds ETFs, and an empty table says what hid the match ──
      const COLS = ["code", "name", "otc", "close", "chgPct", "volume", "avgVol20", "f1", "f5", "fStreak", "t5", "tStreak", "mChg5Pct", "mRatio", "big400Chg", "ma20Pct", "totalLots", "cap", "pe", "notice", "punish"];
      const rows = [["1101", "台泥"], ["2330", "台積電"], ["6488", "環球晶"], ["0050", "元大台灣50"], ["00878", "國泰永續"], ["3008", "大立光"]].map(([code, name], k) =>
        ({ code, name, otc: +(k === 2), close: 50 + k, chgPct: k - 2, volume: [100, 90000, 5000, 80000, 60000, 40][k], avgVol20: 1000, f1: k - 2, f5: 3 - k, fStreak: k % 3 - 1, t5: k, tStreak: 2 - k,
          mChg5Pct: k % 2 ? 1 : null, mRatio: 120 + k * 5, big400Chg: k - 3, ma20Pct: 1, totalLots: 1e5, cap: 100 * (k + 1), pe: k < 3 ? 12 : null, notice: k === 1 ? 1 : null, punish: k === 0 ? 5 : null }));
      const sw = open("screener.html", { "data/screener.js": `window.SCREENER=${JSON.stringify({ generatedAt: "2026-11-16T21:30:00", date: "2026-11-16", cols: COLS, rows: rows.map(r => COLS.map(c => r[c])) })};` });
      await sleep(100);
      const sd = sw.document, codes = () => [...sd.querySelectorAll("#t tbody tr:not(.empty) .code")].map(x => x.textContent);
      const press = sel => { const b = sd.querySelector(sel); if (b) b.dispatchEvent(new sw.MouseEvent("click", { bubbles: true })); };
      const search = q => { const el = sd.getElementById("q"); el.value = q; el.dispatchEvent(new sw.Event("input", { bubbles: true })); };
      const chips = [...sd.querySelectorAll("#xfilters [data-xf]")].map(b => `#xfilters [data-xf="${b.dataset.xf}"]`);
      const controls = ["#presets button[data-preset]", "#seg-market button", "#seg-type button", "#seg-size button", "#seg-value button", "#seg-unit button"].flatMap(sel =>
        [...sd.querySelectorAll(sel)].map(b => b.dataset.preset ? `[data-preset="${b.dataset.preset}"]` : `${sel.split(" ")[0]} [data-v="${b.dataset.v}"]`));
      const act = fc.constantFrom(...controls, ...chips), query = fc.constantFrom("0050", "00878", "2330", "台", "6488", "大立光", "元大");
      await P.holds("5fbde8b a match is listed, or the empty table names what hides it and one click shows it", [fc.array(act, { maxLength: 6 }), query], (acts, q) => {
        search("");
        acts.forEach(press);
        search(q);
        const hits = rows.filter(r => (r.code + " " + r.name).includes(q)).map(r => r.code), shown = codes();
        if (!shown.every(c => hits.includes(c))) return false;
        if (shown.length) return true;
        const why = /但被(.*)隱藏/.exec(sd.querySelector("#t tbody").textContent);
        if (!why || !why[1]) return false;
        press("#btn-reveal");
        return codes().sort().join() === hits.sort().join();
      }, { runs: 150 });
      await P.holds("5fbde8b 類型 never hides a searched code", [fc.constantFrom("stock", "etf", "all"), fc.constantFrom(...rows.map(r => r.code))], (type, code) => {
        search(code);
        press("#btn-reveal");
        press("#seg-market [data-v=\"all\"]"); press("#seg-size [data-v=\"all\"]"); press("#seg-value [data-v=\"0\"]"); press("#t th[data-key=\"close\"] button");
        press(`#seg-type [data-v="${type}"]`);
        return codes().join() === code;
      }, { runs: 40 });
      sw.close();
      t.ok("no page errors along the way", errors.length === 0, errors[0] || "clean");
    }

    if (!["bash", "git"].every(has)) { t.skip("script properties", "needs bash and git"); return; }

    // ── 5d77b7c: stock.html always ships, optional files when they exist ──
    const site = path.join(tmp, "site"), put = (f, s) => { fs.mkdirSync(path.dirname(path.join(site, f)), { recursive: true }); fs.writeFileSync(path.join(site, f), s); };
    fs.mkdirSync(site);
    for (const f of ["run.sh", "package.json", "scripts/optimize_site.js"]) put(f, read(f));
    fs.chmodSync(path.join(site, "run.sh"), 0o755);
    for (const d of ["", "js", "css"]) for (const f of fs.readdirSync(path.join(ROOT, "web", d))) {
      if (fs.statSync(path.join(ROOT, "web", d, f)).isFile()) put(path.join("web", d, f), read(path.join("web", d, f)));
    }
    put("web/data/taiex-daily.js", 'window.TAIEX_DATA=[{"date":"2026-01-02","close":1},{"date":"2026-01-05","close":2}];\n');
    put("web/data/raw/T86/20260102.json", "{}");
    put(".env.example", "");
    const git = (...a) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a], { cwd: site });
    git("init", "-q"); git("add", "package.json"); git("commit", "-qm", "x");
    const wrangler = path.join(tmp, "wrangler");
    fs.writeFileSync(wrangler, `#!/usr/bin/env bash\nif [ "$2" = deploy ]; then (cd "$3" && find . -type f) > "$OUT"; else echo tw-stock-flow; fi\n`, { mode: 0o755 });
    const PAGES = ["index.html", "market.html", "tpex.html", "drawdown.html", "stock.html", "screener.html", "backtest.html"];
    const OPTIONAL = { "data/stocks/2330.js": '(window.STOCK_DATA=window.STOCK_DATA||{})["2330"]={"code":"2330","daily":[]};\n', "data/stocks/brokers/2330.js": "x", "data/stocks/mops/2330.js": "x",
      "data/market-backtest-5y.js": "x", "data/margin-call.js": "window.MARGIN_CALL={};\n", "data/market-pulse.js": "window.MARKET_PULSE={};\n" };
    const deploy = (present, gate) => {
      fs.rmSync(path.join(site, "web/data/stocks"), { recursive: true, force: true });
      for (const f of Object.keys(OPTIONAL)) fs.rmSync(path.join(site, "web", f), { force: true });
      for (const f of present) put(path.join("web", f), f in OPTIONAL ? OPTIONAL[f] : "window.STOCK_LIST=[];\n");
      const out = path.join(tmp, "out");
      fs.rmSync(out, { force: true });
      const env = { PATH: process.env.PATH, HOME: tmp, WRANGLER: wrangler, OUT: out, ...(gate ? { DEPLOY_GATE: gate } : {}) };
      const r = spawnSync("bash", ["run.sh", "deploy"], { cwd: site, encoding: "utf8", env });
      return { code: r.status, err: r.stderr, files: fs.existsSync(out) ? fs.readFileSync(out, "utf8").split("\n").filter(Boolean).map(f => f.slice(2)) : null };
    };
    const INDEX = "data/stocks/index.js";
    await P.holds("5d77b7c every page ships whatever has been built, each built file with it, raw/ never", [fc.subarray([INDEX, ...Object.keys(OPTIONAL)])], present => {
      const { files, err } = deploy(present);
      if (!files) throw new Error("nothing deployed: " + err.slice(-300));
      const lost = present.includes(INDEX) ? present.filter(f => !files.includes(f) && !files.some(x => x.startsWith("h/" + f.replace(/\.js$/, ".")))) : [];
      return PAGES.every(p => files.includes(p)) && !lost.length && !files.some(f => f.includes("raw/"));
    }, { runs: 14 });

    // ── 3a3f9b4: nothing goes out before its tests pass ─────
    P.everyCase("3a3f9b4 a gate that says no uploads nothing, one that says yes uploads", [["true", true], ["false", false]], ([gate, up]) => {
      const r = deploy([INDEX], gate);
      return up ? r.code === 0 && r.files !== null : r.code !== 0 && r.files === null;
    });
    if (!has("jq")) { t.skip("ci.sh properties", "needs jq"); return; }
    const stub = path.join(tmp, "bin");
    fs.mkdirSync(stub);
    fs.writeFileSync(path.join(stub, "gh"), '#!/usr/bin/env bash\nwhile [ $# -gt 0 ]; do [ "$1" = --jq ] && exec jq -r "$2" "$ANSWER"; shift; done\n', { mode: 0o755 });
    const STATES = [null, ["in_progress", null], ["queued", null], ["completed", "success"], ["completed", "failure"], ["completed", "cancelled"], ["completed", "skipped"]];
    const answer = path.join(tmp, "answer.json");
    P.everyCase("3a3f9b4 wait-tests lets go only if the latest attempt of `test` passed (every pair of attempts)", STATES.flatMap(a => STATES.map(b => [a, b])), pair => {
      const jobs = pair.flatMap((s, i) => s ? [{ name: "test", run_attempt: i + 1, status: s[0], conclusion: s[1] }] : []);
      fs.writeFileSync(answer, JSON.stringify({ jobs: [{ name: "deploy", run_attempt: 2, status: "completed", conclusion: "success" }, ...jobs] }));
      const r = spawnSync("bash", ["scripts/ci.sh", "wait-tests"], { cwd: ROOT, env: { PATH: `${stub}:${process.env.PATH}`, ANSWER: answer, GH_REPO: "o/r", GITHUB_RUN_ID: "7",
        GITHUB_RUN_ATTEMPT: "2", WAIT_TESTS_MAX: "0", CI_PAUSE: "0" } });
      const latest = jobs[jobs.length - 1];
      return (r.status === 0) === (!!latest && latest.conclusion === "success");
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
