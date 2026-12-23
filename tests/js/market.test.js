/**
 * The whole-market backtest: pipeline/build_market_backtest.js's payload
 * builder over synthetic stocks, then backtest.html booted in jsdom.
 */
"use strict";

const { buildMarketBacktest, splitRanges } = require("../../pipeline/build_market_backtest.js");
const { conditions } = require("../../pipeline/conditions.js");

const { read, inlinePage } = require("./page.js");
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Weekday dates from 2024-01-01
function sessions(n) {
  const out = [];
  for (let i = 0; out.length < n; i++) {
    const d = new Date(Date.UTC(2024, 0, 1) + i * 864e5);
    if (d.getUTCDay() % 6) out.push(d.toISOString().slice(0, 10));
  }
  return out;
}
// Stock k: volume cycles every 20 sessions, shifted by k (10k+ lots, liquid
// enough for 條件回測's pool), and every session
// opens at 100 and closes 5 sessions later's cycle position above it, so on
// any day the stocks with the larger volume ratio return more over 5 days.
function stock(code, n, k) {
  return { code, name: code, holders: [], daily: sessions(n).map((date, i) => ({
    date, open: 100, high: 130, low: 90, close: 100 + ((i - 5 + k) % 20 + 20) % 20,
    volume: 100 * (100 + 5 * ((i + k) % 20)), foreign: (i * 7 + k) % 11 - 5, trust: 1,
    marginBalance: 1000 + ((i * 3 + k) % 13), mainForce: null })) };
}
const STOCKS = [...Array.from({ length: 40 }, (_, k) => stock(String(1000 + k), 150, k)),
                stock("0050", 150, 3),    // an ETF: left out
                stock("9998", 100, 5)];   // under 120 sessions: left out
const FLAT = sessions(150).map(date => ({ date, open: 1000, close: 1000 }));

function buildHtml(data) {
  let html = read("backtest.html");
  const STUB = `<script>
    HTMLCanvasElement.prototype.getContext = function(){
      const noop = function(){ return this; };
      return new Proxy({ measureText: t => ({ width: String(t).length * 6.6 }),
        canvas:{width:300,height:150} }, { get:(o,k)=> k in o ? o[k] : noop });
    };
    ['clientWidth','offsetWidth'].forEach(k=>Object.defineProperty(HTMLElement.prototype,k,{get(){return 1200;}}));
    ['clientHeight','offsetHeight'].forEach(k=>Object.defineProperty(HTMLElement.prototype,k,{get(){return 400;}}));
  </script>`;
  html = html.replace("<title>", STUB + "<title>");
  return inlinePage(html, { "data/market-backtest.js":
    data ? `window.MARKET_BACKTEST=${JSON.stringify(data)};` : "" });
}

module.exports = {
  name: "market backtest — buildMarketBacktest & backtest.html",

  needs() {
    try { require.resolve("jsdom"); require.resolve("echarts/dist/echarts.min.js"); }
    catch { return "jsdom/echarts not installed — run: npm install"; }
    return null;
  },

  async run(t) {
    const built = buildMarketBacktest(STOCKS, FLAT);
    const res = { stocks: built.res.stocks, span: built.res.span };
    t.eq("ETFs and stocks under 120 sessions are left out", built.res.stocks, 40);
    t.ok("deprecated single-factor views are no longer shipped in the payload",
      !("views" in built.res) && !("lookback" in built.res));
    t.eq("three look-back windows, pool split out", [built.ranges, built.extra.length, built.pool.dates.length],
      [3, 2, 150]);

    const { JSDOM, VirtualConsole } = require("jsdom");
    const errors = [];
    const vc = new VirtualConsole();
    vc.on("jsdomError", e => errors.push(e.message));
    vc.on("error", (...a) => errors.push(a.join(" ")));
    const data = { generatedAt: "2026-10-25T20:00:00", ...res, conditions: conditions(STOCKS, FLAT) };
    let dom = new JSDOM(buildHtml(data), { runScripts: "dangerously", pretendToBeVisual: true,
      virtualConsole: vc, url: "http://localhost/backtest.html" });
    let { window } = dom, doc = window.document;
    try {
      await sleep(300);
      t.ok("page renders without errors", errors.length === 0 && doc.getElementById("error").hidden,
        errors.slice(0, 3).join(" || ") || "clean");
      t.ok("its tab is the current one",
        doc.querySelector('.tabs a[aria-current="page"]').getAttribute("href") === "backtest.html");
      t.eq("meta names the universe and the update, nothing more", doc.getElementById("meta").textContent, "40 檔股票（不含 ETF） · 更新於 10/25 20:00");
      t.ok("notes start folded", !doc.querySelector("details.notes").open, doc.getElementById("meta").textContent);
      t.ok("single-factor analysis section is removed",
        !doc.getElementById("single-factor") && !doc.getElementById("c-ic") &&
        !doc.getElementById("c-q") && !doc.getElementById("c-xs") && !doc.getElementById("t-sum"));
      t.ok("no-advice footer", /不構成投資建議/.test(doc.querySelector("footer").textContent));
      doc.getElementById("btn-theme").click();
      t.eq("theme toggle switches to light", doc.documentElement.dataset.theme, "light");
      doc.getElementById("btn-theme").click();
      t.eq("theme toggle switches back to dark", doc.documentElement.dataset.theme, "dark");

      // 條件回測: defaults to the first preset (融資增＋法人買)
      t.ok("condition panel is shown", !doc.getElementById("cond").hidden);
      t.eq("six condition groups and the size filter", doc.querySelectorAll("#cond-ctl [data-dim]").length, 7);
      t.eq("buttons drop the words their row already says",
        [0, 1, 4, 6].map(d => doc.querySelector(`#cond-ctl [data-dim="${d}"] button[data-v="1"]`).textContent), ["合計買超", "增加", "增加", "大型"]);
      t.eq("the size filter comes first", doc.querySelector("#cond-ctl .cond-dim").classList.contains("size"), true);
      t.eq("the first preset is pressed, size 全部",
        [...doc.querySelectorAll("#cond-ctl [data-dim]")].map(g => g.querySelector('[aria-pressed="true"]').dataset.v),
        ["0", "1", "1", "0", "0", "0", "0"]);
      t.ok("the URL carries the selection", window.location.hash === "#c=1.1.0.0.0.0.0", window.location.hash);
      const pressedPresets = () => [...doc.querySelectorAll('#cond-presets button[aria-pressed="true"]')].map(b => b.dataset.i);
      t.eq("the matching preset chip is highlighted", pressedPresets(), ["0"]);
      doc.querySelector('#cond-presets button[data-i="5"]').click();
      t.eq("clicking a preset chip highlights it alone", pressedPresets(), ["5"]);
      doc.querySelector('#cond-ctl [data-dim="0"] button[data-v="1"]').click();
      doc.querySelector('#cond-ctl [data-dim="1"] button[data-v="1"]').click();
      t.eq("picking a preset's conditions by hand highlights it too", pressedPresets(), ["0"]);
      // 近 5 日上漲: the synthetic closes cycle, so this one has events
      doc.querySelector('#cond-ctl [data-dim="0"] button[data-v="0"]').click();
      doc.querySelector('#cond-ctl [data-dim="1"] button[data-v="0"]').click();
      doc.querySelector('#cond-ctl [data-dim="2"] button[data-v="1"]').click();
      t.eq("title names the condition", doc.getElementById("cond-title").textContent, "近 5 日上漲");
      t.eq("one tile per horizon", [...doc.querySelectorAll("#cond-tiles .tile")].map(e => e.dataset.h), ["5", "20", "60"]);
      t.ok("tiles show the up-probability against the baseline",
        /上漲機率 · 基準/.test(doc.getElementById("cond-tiles").textContent));
      const dist = window.echarts.getInstanceByDom(doc.getElementById("c-cond")).getOption();
      t.eq("distribution chart: condition and baseline boxes, each with mean dots",
        dist.series.map(x => x.type), ["boxplot", "boxplot", "custom", "custom"]);
      t.ok("each box's dot carries its mean, in %",
        dist.series[2].data.length === 3 && dist.series[2].data.every(d => d[1] === null || Number.isFinite(d[1])) &&
        dist.series[3].data.every(d => Number.isFinite(d[1])), JSON.stringify(dist.series[3].data));
      t.eq("one legend entry per side", dist.legend[0].data, ["符合條件", "基準（所有股票）"]);
      t.ok("per-year table has rows", doc.querySelectorAll("#t-cond-years tbody tr").length > 0);
      const chips = [...doc.querySelectorAll("#cond-today a.chip")];
      t.ok("today's matches link to the stock page",
        chips.length > 0 && chips.every(a => /^stock\.html#\d{4}$/.test(a.getAttribute("href"))), chips.length);
      const scLink = doc.getElementById("cond-screener-link");
      t.ok("today's matches link to screener with #codes=",
        !scLink.hidden && scLink.getAttribute("href").startsWith("screener.html#codes="),
        scLink.getAttribute("href"));
      doc.querySelector("#cond-today [data-only-new]").click();
      t.ok("只看「新」符合 narrows to new chips",
        [...doc.querySelectorAll("#cond-today a.chip")].every(a => a.querySelector(".new")));
      doc.querySelector("#cond-today [data-only-new]").click();
      // ranked combinations need 300+ events; this small market has none, and says so
      t.ok("ranking states how many combinations clear |t| ≥ 3",
        /組條件（事件 ≥ 300）中，20 日超額 \|t\| ≥ 3 的有 \d+ 組/.test(doc.getElementById("cond-rank-hint").textContent),
        doc.getElementById("cond-rank-hint").textContent);
      doc.querySelector('#cond-rank-bar [data-rh="5"]').click();
      t.ok("rank horizon switch updates the ranking heading to 5 日",
        doc.getElementById("cond-rank-hint").textContent.includes("5 日超額"));
      doc.querySelector('#cond-rank-bar [data-rh="20"]').click();
      // 市值規模: a filter kept across presets; these stocks have no TDCC
      // share counts, so no tier has events
      doc.querySelector('#cond-ctl [data-dim="6"] button[data-v="1"]').click();
      t.eq("a size tier prefixes the title", doc.getElementById("cond-title").textContent, "大型股 · 近 5 日上漲");
      t.ok("the ranking names the tier", /^大型股 · /.test(doc.getElementById("cond-rank-hint").textContent));
      doc.querySelector('#cond-presets button[data-i="0"]').click();
      t.eq("a preset keeps the size filter", window.location.hash, "#c=1.1.0.0.0.0.1");
      doc.querySelector('#cond-presets button[data-i="clear"]').click();
      t.eq("clearing keeps it too", doc.getElementById("cond-title").textContent, "大型股 · 不設條件");
      doc.querySelector('#cond-ctl [data-dim="6"] button[data-v="0"]').click();
      doc.querySelector('#cond-presets button[data-i="clear"]').click();
      t.eq("clearing shows every stock", doc.getElementById("cond-title").textContent, "全部股票（不設條件）");
      t.ok("the baseline shows no excess or t against itself",
        !doc.querySelector("#cond-tiles .tt") && /選條件後才有超額與 t 值/.test(doc.getElementById("cond-tiles").textContent));
      t.ok("no errors in the condition panel", errors.length === 0, errors.slice(0, 3).join(" || ") || "clean");
    } finally {
      window.close();
    }

    // Tier promotion alone is not marked 新, weekly lag warns when entry passed,
    // and sign-conflicted t values do not enter positive-excess rankings
    {
      const cond = conditions(STOCKS, FLAT);
      // Stock 0: chip condition (price up, dim 2 state 1) already held yesterday,
      // only its size tier promoted from 中型 (1<<2) to 大型 (1<<1) today
      cond.lastWeek = "2024-07-19";
      cond.today[0].m = [0, 0, 1 << 1, 0, 1 << 1];
      cond.today[0].pm = [0, 0, 1 << 1, 0, 1 << 2];
      // Stock 1: chip condition did NOT hold yesterday, already 大型
      cond.today[1].m = [0, 0, 1 << 1, 0, 1 << 1];
      cond.today[1].pm = [0, 0, 0, 0, 1 << 1];
      // Inject two cells with >= 300 events on 20d: one consistent (ex > 0, t = +3.5),
      // one sign-conflicted (ex > 0, t = -3.8 from clustered sessions)
      const Core = require("../../web/js/conditions-core.js");
      const idOk = Core.cellId([1, 0, 0, 0, 0, 0, 0]), idFlip = Core.cellId([2, 0, 0, 0, 0, 0, 0]);
      const mkH = (ex, tVal) => ({ n: 400, up: 0.55, mean: 0.03, q: [-0.05, -0.01, 0.01, 0.05, 0.1], ex, exUp: 0.54, t: tVal, years: [[2024, 400, 0.55, ex]] });
      cond.cells[idOk] = { events: 400, span: cond.span, h: [mkH(0.02, 3.5), mkH(0.02, 3.5), mkH(0.02, 3.5)] };
      cond.cells[idFlip] = { events: 400, span: cond.span, h: [mkH(0.02, -3.8), mkH(0.02, -3.8), mkH(0.02, -3.8)] };
      dom = new JSDOM(buildHtml({ generatedAt: "2026-10-25T20:00:00", ...res, conditions: cond }),
        { runScripts: "dangerously", pretendToBeVisual: true, virtualConsole: vc,
          url: "http://localhost/backtest.html#c=0.0.1.0.0.0.1" });
      ({ window } = dom); doc = window.document;
      try {
        await sleep(300);
        const chip0 = [...doc.querySelectorAll("#cond-today a.chip")].find(a => a.textContent.includes(cond.today[0].code));
        const chip1 = [...doc.querySelectorAll("#cond-today a.chip")].find(a => a.textContent.includes(cond.today[1].code));
        t.ok("size-tier promotion alone is not marked 新 when the chip condition already held",
          chip0 && !chip0.querySelector(".new") && chip1 && !!chip1.querySelector(".new"));
        // Switch size back to 全部 and check positive-excess ranking excludes t = -3.8
        doc.querySelector('#cond-ctl [data-dim="6"] button[data-v="0"]').click();
        doc.querySelector('#cond-rank-bar [data-rside="pos"]').click();
        const rankIds = [...doc.querySelectorAll("#t-cond-rank tbody tr")].map(r => +r.dataset.id);
        t.ok("positive-excess ranking excludes cells whose calendar-time t is negative",
          rankIds.includes(idOk) && !rankIds.includes(idFlip), rankIds.join(","));
        t.ok("strong |t| >= 3 count excludes sign-conflicted cells",
          doc.getElementById("cond-rank-hint").textContent.includes("有 1 組"),
          doc.getElementById("cond-rank-hint").textContent);
        // Weekly condition on a weekday after lastWeek warns that entry passed
        doc.querySelector('#cond-ctl [data-dim="4"] button[data-v="1"]').click();
        t.ok("weekly condition warns when lastWeek trails the latest trading day",
          /進場點已過/.test(doc.getElementById("cond-today").textContent));
      } finally {
        window.close();
      }
    }

    // A shared link opens on its combination
    dom = new JSDOM(buildHtml({ generatedAt: "2026-10-25T20:00:00", ...res, conditions: conditions(STOCKS, FLAT) }),
      { runScripts: "dangerously", pretendToBeVisual: true, virtualConsole: vc,
        url: "http://localhost/backtest.html#c=0.0.2.0.0.0" });
    ({ window } = dom); doc = window.document;
    try {
      await sleep(300);
      t.eq("a #c= link from before 成交量 existed selects its combination, 成交量 不限",
        [doc.getElementById("cond-title").textContent, window.location.hash], ["近 5 日下跌", "#c=0.0.2.0.0.0.0"]);
    } finally {
      window.close();
    }

    // Look-back windows: the first inline, the other from its own file
    {
      const D150 = sessions(150);
      const { main, extra } = splitRanges(conditions(STOCKS, FLAT,
        { ranges: [{ key: "10y", years: 10, label: "10 年" }, { key: "late", since: D150[100], label: "近期" }] }));
      t.eq("the first window stays inline, the other gets a file",
        [main.ranges.map(r => r.file || null), main.ranges.some(r => r.cells), extra.map(x => x.file)],
        [[null, "data/market-backtest-late.js"], false, ["data/market-backtest-late.js"]]);
      const files = { "http://localhost/data/market-backtest-late.js":
        `(window.MARKET_BACKTEST_RANGES=window.MARKET_BACKTEST_RANGES||{})["late"]=${JSON.stringify(extra[0].table)};` };
      const { requestInterceptor } = require("jsdom");
      const resources = {
        interceptors: [
          requestInterceptor(request => {
            if (files[request.url]) {
              return new Response(files[request.url], {
                status: 200,
                headers: { "Content-Type": "application/javascript" },
              });
            }
            if (request.url.startsWith("http://localhost/data/")) {
              return new Response("Not found", { status: 404 });
            }
          }),
        ],
      };
      const boot = hash => new JSDOM(buildHtml({ generatedAt: "2026-10-25T20:00:00", ...res, conditions: main }),
        { runScripts: "dangerously", resources, pretendToBeVisual: true, virtualConsole: vc,
          url: "http://localhost/backtest.html" + hash });
      dom = boot("#c=0.0.1.0.0.0.0");
      ({ window } = dom); doc = window.document;
      try {
        await sleep(300);
        const seg = doc.getElementById("range-seg");
        t.ok("the window picker is shown, the first pressed",
          !seg.closest("[data-range-ctl]").hidden &&
          [...seg.querySelectorAll("button")].map(b => b.getAttribute("aria-pressed")).join() === "true,false");
        const events = () => doc.getElementById("cond-meta").textContent.match(/事件 ([\d,]+) 次/)[1];
        const all = events();
        const from = () => doc.getElementById("cond-meta").textContent.match(/次 · ([\d/]+) –/)[1].replace(/\//g, "-");
        t.ok("the first window's events start before the late one", from() < D150[100], from());
        seg.querySelector('[data-range="late"]').click();
        await sleep(300);
        t.ok("picking a window loads its file and redraws on its table",
          +events().replace(/,/g, "") < +all.replace(/,/g, "") &&
          from() >= D150[100], `${all} → ${events()} · from ${from()}`);
        t.ok("the URL carries the window", /&r=late$/.test(window.location.hash), window.location.hash);
        t.ok("the note says signals are cut at the window's start", /目前只計 .* 之後的訊號/.test(doc.getElementById("cond-note").textContent));
        seg.querySelector('[data-range="10y"]').click();
        await sleep(50);
        t.ok("back to the first window: its table, no r= in the URL", events() === all && !/r=/.test(window.location.hash));
        t.ok("no errors switching windows", errors.length === 0 && doc.getElementById("error").hidden,
          errors.slice(0, 3).join(" || ") || "clean");
      } finally {
        window.close();
      }
      dom = boot("#c=0.0.1.0.0.0.0&r=late");
      ({ window } = dom); doc = window.document;
      try {
        await sleep(400);
        t.ok("an r= link opens on its window",
          doc.querySelector('#range-seg [data-range="late"]').getAttribute("aria-pressed") === "true" &&
          doc.getElementById("cond-meta").textContent.match(/次 · ([\d/]+) –/)[1].replace(/\//g, "-") >= D150[100]);
      } finally {
        window.close();
      }
      // A window whose file is missing: says so and stays on the current one
      delete files["http://localhost/data/market-backtest-late.js"];
      dom = boot("#c=0.0.1.0.0.0.0");
      ({ window } = dom); doc = window.document;
      try {
        await sleep(300);
        doc.querySelector('#range-seg [data-range="late"]').click();
        await sleep(300);
        t.ok("a window that fails to load: error shown, first window kept",
          !doc.getElementById("error").hidden &&
          doc.querySelector('#range-seg [data-range="10y"]').getAttribute("aria-pressed") === "true");
      } finally {
        window.close();
      }
      errors.length = 0;
    }

    // 個股・篩選: one stock's events, from its own file and the pool's means
    {
      const Core = require("../../web/js/conditions-core.js");
      const { main, pool } = splitRanges(conditions(STOCKS, FLAT));
      const S = STOCKS[3], code = S.code;
      const files = {
        "http://localhost/data/market-backtest-pool.js": `window.MARKET_BACKTEST_POOL=${JSON.stringify(pool)};`,
        "http://localhost/data/stocks/index.js": `window.STOCK_LIST=${JSON.stringify(
          [...STOCKS.map(x => ({ code: x.code, name: "股" + x.code }))])};`,
        [`http://localhost/data/stocks/${code}.js`]:
          `(window.STOCK_DATA=window.STOCK_DATA||{})[${JSON.stringify(code)}]=${JSON.stringify(S)};`
      };
      const { requestInterceptor } = require("jsdom");
      const resources = {
        interceptors: [
          requestInterceptor(request => {
            if (files[request.url]) {
              return new Response(files[request.url], {
                status: 200,
                headers: { "Content-Type": "application/javascript" },
              });
            }
            if (request.url.startsWith("http://localhost/data/")) {
              return new Response("Not found", { status: 404 });
            }
          }),
        ],
      };
      // what the page should find: the price-up cell's onsets in this stock
      const calIx = new Map(pool.dates.map((d, i) => [d, i]));
      const p = Core.prepare(S, calIx, null), PRICE_UP = Core.cellId([0, 0, 1, 0, 0, 0, 0]);
      const want = [];
      Core.eachEvent(p, (id, i) => { if (id === PRICE_UP) want.push(i); });
      const boot = hash => new JSDOM(buildHtml({ generatedAt: "2026-10-25T20:00:00", ...res, conditions: main }),
        { runScripts: "dangerously", resources, pretendToBeVisual: true, virtualConsole: vc,
          url: "http://localhost/backtest.html" + hash });
      dom = boot(`#c=0.0.1.0.0.0.2&s=${code}`);
      ({ window } = dom); doc = window.document;
      try {
        await sleep(400);
        const box = doc.getElementById("cond-stock");
        t.ok("an s= link opens the stock's view", !box.hidden && box.textContent.includes(code) &&
          doc.getElementById("cond-stock-q").value === `${code} ${S.name}`, box.textContent.slice(0, 120));
        t.ok("it finds the stock's own events, as the shared rules do",
          want.length > 3 && box.textContent.includes(`符合 ${want.length} 次`), `${want.length} · ${box.textContent.slice(0, 200)}`);
        const rows = [...doc.querySelectorAll("#t-stock-events tbody tr")];
        t.eq("its event list runs newest first", rows[0].cells[0].textContent,
          p.rows[want[want.length - 1]].date.replace(/-/g, "/"));
        const i0 = want[want.length - 1], ex0 = p.fwd[0][i0] - pool.fwd[0][p.ci[i0]];
        t.eq("an event's excess is against the pool's same-day mean",
          rows[0].cells[2].textContent, `${ex0 > 0 ? "+" : ex0 < 0 ? "-" : ""}${Math.abs(ex0 * 100).toFixed(2)}%`.replace(/^-/, "−"));
        const sum = [...doc.querySelectorAll("#t-stock-sum tbody tr")].map(r => r.cells[0].textContent);
        t.eq("summary: the stock's events, its own baseline, the market's", sum, ["此股符合條件", "此股所有交易日", "全市場符合條件"]);
        t.ok("the size filter is off in the stock's view", doc.getElementById("cond").classList.contains("cond-size-off") &&
          /不套用市值篩選/.test(doc.getElementById("cond-stock-msg").textContent));
        doc.getElementById("cond-stock-clear").click();
        await sleep(50);
        t.ok("clearing the stock: view hidden, s= dropped", box.hidden && !/s=/.test(window.location.hash) &&
          !doc.getElementById("cond").classList.contains("cond-size-off"), window.location.hash);
        const q = doc.getElementById("cond-stock-q");
        q.dispatchEvent(new window.Event("focus"));
        await sleep(200);
        t.eq("the stock list (no ETFs) fills the box's suggestions",
          doc.querySelectorAll("#cond-stock-list option").length, STOCKS.filter(x => !/^00/.test(x.code)).length);
        q.value = "股" + code;
        q.dispatchEvent(new window.Event("change"));
        await sleep(300);
        t.ok("a name picks the stock", !box.hidden && new RegExp(`s=${code}$`).test(window.location.hash), window.location.hash);
        t.ok("no errors in the stock's view", errors.length === 0 && doc.getElementById("error").hidden,
          errors.slice(0, 3).join(" || ") || "clean");
      } finally {
        window.close();
      }
      dom = boot("#c=0.0.1.0.0.0.0&s=0050");
      ({ window } = dom); doc = window.document;
      try {
        await sleep(300);
        t.ok("an ETF says it is not covered", /ETF 不在回測範圍/.test(doc.getElementById("cond-stock").textContent));
      } finally {
        window.close();
      }
      dom = boot("#c=0.0.1.0.0.0.0&s=1007");
      ({ window } = dom); doc = window.document;
      try {
        await sleep(300);
        t.ok("a stock without a file says so, the page still works",
          /找不到 1007/.test(doc.getElementById("cond-stock").textContent) && doc.getElementById("error").hidden);
      } finally {
        window.close();
      }
      errors.length = 0;
    }

    // Data built before 條件回測 existed: shows the build notice
    dom = new JSDOM(buildHtml({ generatedAt: "2026-10-25T20:00:00", ...res }),
      { runScripts: "dangerously", pretendToBeVisual: true, virtualConsole: vc, url: "http://localhost/backtest.html" });
    ({ window } = dom); doc = window.document;
    try {
      await sleep(100);
      t.ok("without conditions data the error banner is shown",
        !doc.getElementById("error").hidden && doc.getElementById("app").hidden);
    } finally {
      window.close();
    }

    dom = new JSDOM(buildHtml(null), { runScripts: "dangerously", pretendToBeVisual: true,
      virtualConsole: vc, url: "http://localhost/backtest.html" });
    ({ window } = dom); doc = window.document;
    try {
      await sleep(100);
      t.ok("without data the page says how to build it",
        !doc.getElementById("error").hidden && /build_market_backtest/.test(doc.getElementById("error").textContent) &&
        doc.getElementById("app").hidden);
    } finally {
      window.close();
    }
  }
};
