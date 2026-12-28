/**
 * scripts/optimize_site.js: the deployed copy must show exactly what web/ shows.
 *
 * The codec is checked on its own, then each page is booted twice over a fake
 * http://localhost, from a plain stage and from an optimized one, driven
 * through the same clicks, and compared: markup and chart options alike.
 */
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const vm = require("vm");

const { WEB, read } = require("./page.js");
const Pack = require("../../web/js/pack.js");
const Focus = require("../../web/js/focus.js");
const { optimize, packSource, same } = require("../../scripts/optimize_site.js");
const { splitRanges } = require("../../pipeline/build_market_backtest.js");
const { conditions } = require("../../pipeline/conditions.js");

const sleep = ms => new Promise(r => setTimeout(r, ms));
const ROOT = path.join(__dirname, "..", "..");
const PAGES = ["index.html", "market.html", "tpex.html", "drawdown.html", "stock.html", "screener.html", "backtest.html"];

function sessions(n) {
  const out = [];
  for (let i = 0; out.length < n; i++) {
    const d = new Date(Date.UTC(2024, 0, 1) + i * 864e5);
    if (d.getUTCDay() % 6) out.push(d.toISOString().slice(0, 10));
  }
  return out;
}
const DATES = sessions(320);
const HOLDER_DATES = DATES.filter((_, i) => i % 5 === 4);
// Enough movement in every field that all kinds of condition occur
function stock(code, k) {
  const wave = (i, p, a) => Math.round(Math.sin((i + k * 3) / p) * a * 100) / 100;
  return {
    code, name: `股${code}`, tracked: k < 3, exchange: k % 2 ? "TPEx" : "TWSE", delisted: false,
    generatedAt: "2026-10-25T20:00:00", start: DATES[0], end: DATES[DATES.length - 1],
    daily: DATES.map((date, i) => {
      const close = +(100 + k + wave(i, 7, 12)).toFixed(2), halted = i === 40 + k;
      return { date, open: halted ? null : +(close - 0.5).toFixed(2), high: halted ? null : +(close + 1.35).toFixed(2),
        low: halted ? null : +(close - 1.2).toFixed(2), close: halted ? null : close,
        volume: halted ? null : 9000 + 400 * ((i * 7 + k) % 20), foreign: Math.round(wave(i, 5, 2500)),
        trust: Math.round(wave(i, 9, 1800)), dealer: i % 3 ? -0 : 12, marginBalance: Math.round(3000 + wave(i, 6, 900)),
        marginChange: i % 11, marginRatio: i < 60 ? null : +(160 + wave(i, 8, 20)).toFixed(1),
        mainForce: k < 3 && i > 200 ? i % 17 - 8 : null };
    }),
    holders: HOLDER_DATES.map((date, i) => ({ date, lots: 900000 + k * 40000, holders: Math.round(50000 + wave(i, 2, 4000)),
      avgLots: 18, big400Pct: +(60 + wave(i, 3, 3)).toFixed(2), big400: 400, big1000: 90, big1000Pct: 41.5 })),
    brokers: {}, adjustments: [], dividends: [], hasBrokerDaily: k === 0
  };
}
const STOCKS = Array.from({ length: 24 }, (_, k) => stock(k === 0 ? "2330" : String(1100 + k), k));
const BROKERS = Object.fromEntries(DATES.slice(-5).map((d, i) => [d, {
  buy: [["甲", 10 + i, 1, 9 + i, 1.25], ["乙", 5, 0, 5, 0.5]], sell: [["丙", 1, 8, 7, 0.75]], totalBuy: 15 + i, totalSell: 9 }]));
const SCREENER = { generatedAt: "2026-10-25T20:00:00", date: DATES[DATES.length - 1],
  cols: ["code", "name", "otc", "tracked", "close", "chgPct", "volume", "avgVol20", "f1", "t1", "f5", "t5", "fStreak", "tStreak", "cap", "totalLots",
    "warnDispose", "punishDaysLeft", "fullDelivery", "hasNextPunish"],
  rows: [["0050", "ETF", 0, 0, 90, 1, 9e4, 8e4, 999999, 9, 1, 1, 1, 1, null, 1e6, 0, null, 0, 0],
    ...STOCKS.map((s, k) => [s.code, s.name, k % 2, 0, 100 + k, (k % 5) - 2, 9000, 8000, (k * 37) % 23 - 11, (k * 17) % 13 - 6,
      k - 9, 9 - k, k % 7 - 3, 3 - k % 7, 5000 - k, 1e6, k === 0 ? 1 : 0, (k === 1 || k === 3) ? 2 : null, k === 2 ? 1 : 0, k === 3 ? 1 : 0])] };

function plainStage(dir) {
  const put = (p, s) => { fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true }); fs.writeFileSync(path.join(dir, p), s); };
  for (const p of PAGES) put(p, read(p));
  for (const d of ["js", "css"]) for (const f of fs.readdirSync(path.join(WEB, d))) put(`${d}/${f}`, read(`${d}/${f}`));
  put("data/taiex-daily.js", read("data/taiex-daily.js"));
  const flat = DATES.map(date => ({ date, open: 1000, close: 1000 }));
  const { main, extra, pool } = splitRanges(conditions(STOCKS, flat,
    { ranges: [{ key: "10y", years: 10, label: "10 年" }, { key: "late", since: DATES[150], label: "近期" }] }));
  put("data/market-backtest.js", `window.MARKET_BACKTEST=${JSON.stringify({ generatedAt: "2026-10-25T20:00:00",
    stocks: STOCKS.length, span: main.span, conditions: main })};\n`);
  for (const x of extra) put(x.file, `(window.MARKET_BACKTEST_RANGES=window.MARKET_BACKTEST_RANGES||{})["${x.key}"]=${JSON.stringify(x.table)};\n`);
  put("data/market-backtest-pool.js", `window.MARKET_BACKTEST_POOL=${JSON.stringify(pool)};\n`);
  put("data/screener.js", `window.SCREENER=${JSON.stringify(SCREENER)};\n`);
  const PULSE = {
    generatedAt: "2026-10-25T20:00:00",
    date: DATES[DATES.length - 1],
    disposal: {
      warnTomorrow: [{ code: "1101", name: "股1101", otc: 0, close: 101, chgPct: 2.5, consec: 2, n10: 4, n30: 7, triggers: ["連3"], near: [] }],
      activePunish: [{ code: "1102", name: "股1102", otc: 1, interval: 5, start: DATES[DATES.length - 2], end: "2026-11-10", daysLeft: 2, preCollect: true, fullDelivery: false, measure: "5分盤" }],
      upcomingPunish: [],
      fullDelivery: [{ code: "1103", name: "股1103", otc: 1, close: 50, chgPct: -1.5, interval: 0 }]
    },
    breadth: {
      total: 24, up: 12, down: 10, flat: 2, limitUp: 1, limitDown: 0, medianPct: 0.25,
      bins: [{ label: "<-9%", count: 0 }, { label: "-9~-6%", count: 1 }, { label: "-6~-3%", count: 3 },
        { label: "-3~0%", count: 6 }, { label: "0%", count: 2 }, { label: "0~3%", count: 7 },
        { label: "3~6%", count: 3 }, { label: "6~9%", count: 1 }, { label: ">9%", count: 1 }],
      twse: { total: 12, up: 7, down: 4, flat: 1, limitUp: 1, limitDown: 0, medianPct: 0.4 },
      tpex: { total: 12, up: 5, down: 6, flat: 1, limitUp: 0, limitDown: 0, medianPct: -0.1 }
    },
    sectors: [{ sector: "半導體業", count: 10, avgChgPct: 1.5, capWeightedChgPct: 1.8, turnoverYi: 800,
      foreignNetYi: 35, trustNetYi: 8, dealerNetYi: -2, upCount: 7, downCount: 3, codes: ["2330", "1101"] }],
    movers: {
      gainers: [{ code: "2330", name: "股2330", otc: 0, sector: "半導體業", close: 100, chgPct: 4.5, turnoverYi: 50, turnoverRate: 1.2, ampPct: 5.0, newHigh: 250 }],
      losers: [{ code: "1103", name: "股1103", otc: 1, sector: "半導體業", close: 50, chgPct: -3.5, turnoverYi: 10, turnoverRate: 0.8, ampPct: 4.0, newHigh: null }],
      turnoverRate: [], amplitude: [], newHigh250: [], newHigh60: [], newHigh20: []
    },
    credit: [{ code: "2330", name: "股2330", otc: 0, close: 100, chgPct: 1.5, shortMarginRatio: 12.5, marginUtilPct: 18.0, marginBalance: 3000, shortBalance: 375, sblBal: 500, dayTradePct: 28.5 }],
    qfii: [{ code: "2330", name: "股2330", otc: 0, sector: "半導體業", close: 100, chgPct: 1.5, holdPct: 73.42, limitPct: 100, foreign: 1200 }]
  };
  put("data/market-pulse.js", `window.MARKET_PULSE=${JSON.stringify(PULSE)};\n`);
  put("data/stocks/index.js", `window.STOCK_LIST=${JSON.stringify(STOCKS.map(s =>
    ({ code: s.code, name: s.name, end: s.end, tracked: s.tracked, exchange: s.exchange, cap: 100 })))};\n`);
  for (const s of STOCKS) put(`data/stocks/${s.code}.js`, `(window.STOCK_DATA=window.STOCK_DATA||{})["${s.code}"]=${JSON.stringify(s)};\n`);
  put("data/stocks/brokers/2330.js", `(window.STOCK_BROKERS=window.STOCK_BROKERS||{})["2330"]=${JSON.stringify(BROKERS)};\n`);
}

/** Boot dir/page in jsdom, its scripts fetched by URL from the directory. */
function boot(dir, page, { hash = "", noCharts = false, block = null, gone = null, slow = null, api = null } = {}) {
  const { JSDOM, VirtualConsole, requestInterceptor } = require("jsdom");
  const errors = [], asked = [], net = { pending: 0 };
  const vc = new VirtualConsole();
  vc.on("jsdomError", e => { if (!/Could not load/.test(e.message)) errors.push(e.message); });
  const js = body => new Response(body, { status: 200, headers: { "Content-Type": "application/javascript" } });
  const interceptor = requestInterceptor(async request => {
    net.pending++;
    try { return await respond(request); } finally { net.pending--; }
  });
  const respond = async request => {
    const url = new URL(request.url);
    if (url.hostname === "cdn.jsdelivr.net" && slow) await sleep(slow("echarts"));
    if (url.hostname === "cdn.jsdelivr.net")
      return noCharts ? new Response("", { status: 503 }) : js(fs.readFileSync(require.resolve("echarts/dist/echarts.min.js")));
    const p = decodeURIComponent(url.pathname).slice(1);
    asked.push(p);
    if (slow && slow(p)) await sleep(slow(p));
    if (gone && gone(p)) return new Response(fs.readFileSync(path.join(dir, "index.html")), { status: 200, headers: { "Content-Type": "text/html" } });
    const f = path.join(dir, p);
    if ((block && block(p)) || !fs.existsSync(f)) return new Response("Not found", { status: 404 });
    return p.endsWith(".css") ? new Response(fs.readFileSync(f), { status: 200, headers: { "Content-Type": "text/css" } }) : js(fs.readFileSync(f));
  };
  const dom = new JSDOM(fs.readFileSync(path.join(dir, page), "utf8"), {
    url: `http://localhost/${page}${hash}`, runScripts: "dangerously", pretendToBeVisual: true, virtualConsole: vc,
    resources: { interceptors: [interceptor] },
    beforeParse(w) {
      w.HTMLCanvasElement.prototype.getContext = function () {
        const noop = function () { return this; };
        return new Proxy({ measureText: t => ({ width: String(t).length * 6.6 }), canvas: { width: 300, height: 150 } },
          { get: (o, k) => k in o ? o[k] : noop });
      };
      for (const k of ["clientWidth", "offsetWidth"]) Object.defineProperty(w.HTMLElement.prototype, k, { get() { return 1200; } });
      for (const k of ["clientHeight", "offsetHeight"]) Object.defineProperty(w.HTMLElement.prototype, k, { get() { return 400; } });
      w.HTMLElement.prototype.scrollIntoView = () => {};
      w.fetch = api ? async u => ({ ok: true, status: 200, json: async () => api(String(u)) }) : () => Promise.reject(new Error("offline"));
    }
  });
  return { dom, window: dom.window, doc: dom.window.document, errors, asked, net };
}
/** Until the pages have loaded and asked for nothing for a while (a busy machine takes longer). */
async function quiet(...pages) {
  for (let calm = 0, i = 0; calm < 6 && i < 600; i++) {
    await sleep(20);
    calm = pages.every(p => !p.net.pending && p.doc.readyState === "complete") ? calm + 1 : 0;
  }
}
/** Everything the reader sees: the markup without scripts, and each chart's option. */
function snapshot({ window, doc }) {
  const body = doc.body.cloneNode(true);
  body.querySelectorAll("script,canvas").forEach(e => e.remove());
  const markup = body.innerHTML.replace(/ _echarts_instance_="[^"]*"/g, "");
  const charts = !window.echarts ? [] : ["chart", "c-cond", "overlay", "br-track-chart",
    "tpex-chart", "breadth-chart", "sectors-chart", "heatmap-chart", "credit-chart", "dealer-chart", "taifex-chart"].map(id => {
    const el = doc.getElementById(id), c = el && window.echarts.getInstanceByDom(el);
    return c ? JSON.stringify(c.getOption()) : null;
  });
  return { markup, charts };
}
const diffAt = (a, b) => {
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  return `…${a.slice(Math.max(0, i - 60), i + 80)}… vs …${b.slice(Math.max(0, i - 60), i + 80)}…`;
};
const click = sel => ({ doc }) => {
  const el = doc.querySelector(sel);
  if (!el) throw new Error(`nothing matches ${sel}`);
  el.click();
};

module.exports = {
  name: "optimize_site — the deployed copy shows what web/ shows",

  needs() {
    try { require.resolve("jsdom"); require.resolve("echarts/dist/echarts.min.js"); }
    catch { return "jsdom/echarts not installed — run: npm install"; }
    return fs.existsSync(path.join(WEB, "data", "taiex-daily.js")) ? null : "web/data/taiex-daily.js not built";
  },

  async run(t) {
    // ── Codec ───────────────────────────────────────────────
    const col = vals => Pack.unpackCol(JSON.parse(JSON.stringify(Pack.packCol(vals))));
    for (const [what, vals] of [
      ["integers", [1, 2, 3, -4]], ["decimals", [0.1, 0.2, 0.3, 1234.56, -0.07]], ["gaps", [null, 1.5, null, null, 2]],
      ["nothing but gaps", [null, null, null]], ["one gap", [null]], ["none", []], ["negative zero", [1, -0, 0, 2]],
      ["tiny", [1e-9, 5]], ["huge", [9007199254740991, 1.5]], ["dates", ["2024-02-28", "2024-02-29", "2023-01-01"]],
      ["not quite dates", ["2024-02-30", "2024-03-01"]], ["text", ["a,b", null, "", "1"]], ["booleans", [true, false, 1]]
    ]) t.ok(`a column of ${what} survives packing`, same(col(vals), vals), JSON.stringify(Pack.packCol(vals)).slice(0, 90));
    t.eq("rows with differing keys are left alone", Pack.packRows([{ a: 1 }, { b: 1 }]), null);
    const odd = 'window.TAIEX_DATA=[{"a":1},{"b":2}];\n';
    t.eq("a file that cannot be packed ships as it was", packSource(odd, "taiex"), odd);
    t.eq("so does one in another form", packSource("something(else)", "stock"), "something(else)");
    const f = Focus.pick(SCREENER);
    t.ok("今日焦點 leaves ETFs out and holds five a list",
      f.lists.fBuy.length === 5 && f.lists.fBuy.every(r => r.code !== "0050" && r.amt > 0) &&
      f.lists.fSell.every(r => r.amt < 0) && f.up + f.down + f.flat === STOCKS.length);
    t.eq("Focus.pick computes disposalSummary alongside top lists",
      f.disposalSummary, { date: SCREENER.date, warnN: 1, exitN: 1, fdN: 1 });

    // ── Stages ──────────────────────────────────────────────
    const dirs = ["plain", "fast"].map(n => fs.mkdtempSync(path.join(os.tmpdir(), `twf-${n}-`)));
    const [plain, fast] = dirs, open = [];
    const start = (dir, page, opts) => { const p = boot(dir, page, opts); open.push(p); return p; };
    try {
      dirs.forEach(plainStage);
      await optimize(fast);
      const refs = PAGES.flatMap(p => [...fs.readFileSync(path.join(fast, p), "utf8")
        .matchAll(/<script src="((?!https?:)[^"]+)"|<link rel="stylesheet" href="([^"]+)"/g)].map(m => m[1] || m[2]));
      t.ok("every file the pages name is there, under a content-hashed name (but one never built)",
        refs.every(p => p === "data/margin-call.js" || (/^h\/.+\.[0-9a-f]{12}\.(js|css)$/.test(p) && fs.existsSync(path.join(fast, p)))),
        `${refs.length} references`);
      const rules = fs.readFileSync(path.join(fast, "_headers"), "utf8").split("\n").filter(l => /^\S/.test(l));
      const inH = fs.readdirSync(path.join(fast, "h"), { recursive: true, withFileTypes: true }).filter(d => d.isFile())
        .map(d => "/" + path.relative(fast, path.join(d.parentPath, d.name)));
      t.eq("each file under h/ may be cached for good, and nothing else", rules.slice().sort(), inH.sort());
      t.ok("no rule reaches a file this deploy lacks (Pages answers with index.html), and Pages reads them all",
        !rules.some(r => r.includes("*")) && rules.length <= 100, `${rules.length} rules`);
      const packed = p => fs.readFileSync(path.join(fast, p), "utf8").includes("TWPack.");
      t.ok("stock and broker files are packed", packed("data/stocks/2330.js") && packed("data/stocks/brokers/2330.js"));
      t.ok("the backtest table is cut", fs.existsSync(path.join(fast, "h/data/bt")) &&
        ["10y-0", "10y-1", "late-0", "late-1"].every(n => fs.readdirSync(path.join(fast, "h/data/bt")).some(x => x.startsWith(n + "."))));
      const focusFile = fs.readdirSync(path.join(fast, "h/data")).find(x => x.startsWith("focus."));
      t.ok("optimized data/focus.js embeds disposalSummary for index.html",
        !!focusFile && fs.readFileSync(path.join(fast, "h/data", focusFile), "utf8").includes('"disposalSummary"'));
      t.ok("run.sh deploys the optimized stage, and plain files if that fails",
        /if ! node scripts\/optimize_site\.js "\$STAGE"; then[^}]*?stage_files plain\n {2}fi/.test(fs.readFileSync(path.join(ROOT, "run.sh"), "utf8")));

      // ── Same page, same clicks ────────────────────────────
      const dim = (d, v) => click(`#cond-ctl [data-dim="${d}"] button[data-v="${v}"]`);
      const TRIPS = [
        ["index.html", "", [["opens"], ["weekly", click('#seg-period [data-v="W"]')], ["3 years", click('#seg-range [data-v="36"]')],
          ["light theme", click("#btn-theme")]]],
        ["market.html", "", [["opens"],
          ["sectors", click("#tab-sectors")],
          ["sector detail", click("#sectors-table tbody tr[data-sector] .sector-btn")],
          ["movers", click("#tab-movers")],
          ["credit", click("#tab-credit")], ["flows", click("#tab-flows")], ["disposal", click("#tab-disposal")],
          ["light theme", click("#btn-theme")]]],
        ["tpex.html", "", [["opens"], ["1Y", click('#seg-tpex-range [data-v="12"]')], ["light theme", click("#btn-theme")]]],
        ["drawdown.html", "", [["opens"], ["excluding ETFs", click('#seg-etf [data-v="excl"]')]]],
        ["stock.html", "", [["opens"], ["weekly", click('#seg-kperiod [data-v="W"]')], ["day before", click("#d-prev")],
          ["amounts", click('#seg-unit [data-v="amt"]')], ["a broker", click("#brokers [data-broker]")], ["light theme", click("#btn-theme")]]],
        ["stock.html", "#1105", [["opens on the linked stock"]]],
        ["screener.html", "", [["opens"], ["a ranking", click('[data-preset="t-buy-amt"]')], ["a column", click('th[data-key="close"]')]]],
        ["backtest.html", "", [["opens"], ["one more condition", dim(3, 1)], ["a size tier", dim(6, 1)], ["a tier without events", dim(6, 4)], ["back", dim(6, 1)], ["weekly condition", dim(4, 1)],
          ["the other window", click('#range-seg [data-range="late"]')], ["all sizes", dim(6, 0)], ["cleared", click('[data-i="clear"]')],
          ["ranked by excess", click('th[data-rsort="ex"]')], ["the first window", click('#range-seg [data-range="10y"]')]]],
        ["backtest.html", "#c=0.0.1.0.0.0.1&r=late", [["opens on a deep link"]]],
        ["backtest.html", "#c=1.0.0.0.0.0.1&s=2330", [["opens on one stock under a tier"], ["all sizes", dim(6, 0)]]]
      ];
      for (const [page, hash, steps] of TRIPS) {
        const a = start(plain, page, { hash }), b = start(fast, page, { hash });
        await quiet(a, b);
        for (const [what, act] of steps) {
          if (act) { act(a); act(b); await quiet(a, b); }
          const x = snapshot(a), y = snapshot(b);
          t.ok(`${page}${hash} ${what}: same markup`, x.markup === y.markup && x.markup.length > 2000,
            x.markup === y.markup ? `${x.markup.length} chars` : diffAt(x.markup, y.markup));
          t.ok(`${page}${hash} ${what}: same charts`, same(x.charts, y.charts), x.charts.filter(Boolean).length + " charts");
        }
        t.ok(`${page}${hash}: no errors in either`, !a.errors.length && !b.errors.length, [...a.errors, ...b.errors].slice(0, 2).join(" | ") || "clean");
        a.window.close(); b.window.close();
      }

      // ── A page newer than the server answering for its files ──
      {
        const p = start(fast, "screener.html", { block: x => /^h\/js\/(common|pack)\./.test(x) }), got = [];
        p.window.fetch = async (u, o) => { got.push([new URL(u).pathname.replace(/\.[0-9a-f]{12}/, ""), o.cache]); return {}; };
        await quiet(p);
        await sleep(2200);
        t.eq("files a page cannot load are fetched again past the cache", got.sort(), [["/h/js/common.js", "reload"], ["/h/js/pack.js", "reload"]]);
        t.ok("and the page is loaded again once, not in a loop", +p.window.sessionStorage.getItem("twf-retry:/screener.html") > 0);
        p.window.close();
        // Run as a script, index.html is a SyntaxError on window. jsdom does not name
        // the file in it as browsers do, so the event is sent by hand.
        const script = fs.readFileSync(path.join(fast, "screener.html"), "utf8").match(/<script>(\(function\(\)\{var bad[\s\S]*?)<\/script>/)[1];
        const retried = (name, filename) => {
          let on, wait = 0;
          vm.runInNewContext(script, { addEventListener: (_, f) => { on = f; }, document: { readyState: "loading" }, location: { pathname: "/x" },
            sessionStorage: { getItem: () => null, setItem() {} }, setTimeout: () => wait++, Date });
          on({ target: {}, error: { name }, filename });
          return wait;
        };
        t.eq("index.html run as a script counts too; an error in the code itself does not",
          [retried("SyntaxError", "http://localhost/h/js/a.js"), retried("TypeError", "http://localhost/h/js/a.js"), retried("SyntaxError", "http://localhost/x")], [1, 0, 0]);
        const q = start(fast, "backtest.html", { block: x => /h\/data\/bt\//.test(x) });
        await quiet(q);
        dim(6, 1)(q);
        await quiet(q);
        t.eq("a file asked for later is left to the page's own message", q.window.sessionStorage.getItem("twf-retry:/backtest.html"), null);
        q.window.close();
      }

      // ── What the first view does not wait for ─────────────
      {
        const p = start(fast, "backtest.html", { block: x => /h\/data\/bt\//.test(x) });
        await quiet(p);
        t.ok("backtest.html draws its first view before any tier's table",
          !p.doc.getElementById("cond-body").hidden && p.doc.querySelectorAll("#cond-tiles .tile").length === 3 &&
          /組條件/.test(p.doc.getElementById("cond-rank-hint").textContent));
        dim(6, 1)(p);
        await quiet(p);
        const err = p.doc.getElementById("error"), body = p.doc.getElementById("cond-body");
        t.ok("a tier that fails to load says so, and drops the old figures",
          !err.hidden && /重新整理/.test(err.textContent) && body.hidden && !body.hasAttribute("aria-busy") &&
          /失敗/.test(p.doc.getElementById("cond-meta").textContent));
        dim(6, 0)(p);
        await sleep(100);
        t.ok("back on a loaded tier the error is gone", err.hidden && !body.hidden);
        dim(6, 1)(p); dim(6, 0)(p);
        await quiet(p);
        t.ok("a failure for a view already left stays quiet", err.hidden && !body.hidden && !body.hasAttribute("aria-busy"));
        p.window.close();
      }
      {
        // A tab older than the last deploy: its files are gone and Pages answers with index.html
        const p = start(fast, "backtest.html", { gone: x => /h\/data\/bt\/10y-1/.test(x) });
        await quiet(p);
        dim(6, 1)(p);
        await quiet(p);
        t.ok("index.html in place of a tier's file reads as a failure", !p.doc.getElementById("error").hidden);
        const n = p.asked.filter(x => /10y-1/.test(x)).length;
        dim(6, 0)(p); dim(6, 1)(p);
        await quiet(p);
        t.ok("and is asked for again on the next try", p.asked.filter(x => /10y-1/.test(x)).length > n);
        p.window.close();
      }
      {
        // ECharts from cache, the linked window still on its way, a condition without events in the first
        const p = start(fast, "backtest.html", { hash: "#c=4.2.2.2.2.2.0&r=late", slow: x => /bt\/late-/.test(x) ? 900 : 0 });
        await sleep(600);
        t.ok("charts arriving before a linked window's table draw nothing", !p.errors.length, p.errors[0] || "clean");
        await quiet(p);
        t.ok("which then opens", p.doc.querySelector('#range-seg [data-range="late"]').getAttribute("aria-pressed") === "true" && !p.errors.length);
        p.window.close();
      }
      {
        // A condition picked while a window loads must not reopen the picker or lose the window
        const p = start(fast, "backtest.html", { slow: x => /bt\/late-/.test(x) ? 500 : 0 });
        await quiet(p);
        const late = p.doc.querySelector('#range-seg [data-range="late"]');
        late.click(); dim(3, 1)(p);
        t.ok("the picker stays shut while a window loads", late.disabled);
        await quiet(p);
        t.ok("and the window still opens", late.getAttribute("aria-pressed") === "true" && !late.disabled && /&r=late/.test(p.window.location.hash));
        p.window.close();
      }
      {
        const p = start(fast, "index.html");
        await quiet(p);
        t.ok("the home page leaves the full 籌碼排行 rows alone", !p.asked.some(x => /screener/.test(x)) && !p.doc.getElementById("focus").hidden);
        p.window.close();
      }
      {
        // A US card opened while ECharts is still on its way
        const quote = { symbol: "TSM", name: "台積電 ADR", price: 200, prevClose: 198, change: 2, changePct: 1, state: "regular", time: 1766000000 };
        const bars = Array.from({ length: 30 }, (_, i) => ({ t: 1766000000 + i * 86400, o: 190 + i, h: 195 + i, l: 188 + i, c: 192 + i, v: 1000 }));
        const p = start(fast, "index.html", { slow: x => x === "echarts" ? 900 : 0,
          api: u => /symbol=/.test(u) ? { symbol: "TSM", interval: "1d", quote, bars } : { quotes: [quote], fetchedAt: "2026-10-25T20:00:00Z" } });
        await sleep(500);
        const card = p.doc.querySelector("#t-us button.us-card");
        if (card) card.click();
        await sleep(100);
        const status = p.doc.getElementById("us-chart-status");
        t.ok("a US card opened before ECharts says the chart is loading", !p.window.echarts && !!card && !status.hidden && /載入/.test(status.textContent));
        await quiet(p);
        const c = p.window.echarts && p.window.echarts.getInstanceByDom(p.doc.getElementById("us-chart"));
        t.ok("and draws it when ECharts arrives", !!c && c.getOption().series[0].data.length === 30 && status.hidden && !p.errors.length, p.errors[0] || "drawn");
        p.window.close();
      }
      for (const [page, sel] of [["index.html", "#t-index .kpi"], ["tpex.html", "#tpex-kpis .kpi"], ["stock.html", "#kpis .kpi"], ["backtest.html", "#cond-tiles .tile"]]) {
        const p = start(fast, page, { noCharts: true });
        await quiet(p);
        p.doc.getElementById("btn-theme").click();
        t.ok(`${page} shows its figures without ECharts`, p.doc.querySelectorAll(sel).length >= 3 && !p.errors.length,
          p.errors[0] || `${p.doc.querySelectorAll(sel).length} tiles`);
        p.window.close();
      }
    } finally {
      open.forEach(p => { try { p.window.close(); } catch { /* closed */ } });
      dirs.forEach(d => fs.rmSync(d, { recursive: true, force: true }));
    }
  }
};
