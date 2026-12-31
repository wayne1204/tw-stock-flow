/**
 * Browser-integration test for stock.html.
 *
 * Boots the real page in jsdom with real ECharts (SVG renderer) against a
 * small synthetic stock, so it runs without data/stocks/ and pins down the
 * page's own behaviour: KPIs, the chart, broker tables and the period toggle.
 * Same canvas/layout stub idea as render.test.js.
 */
"use strict";

const { read, inlinePage } = require("./page.js");
const sleep = ms => new Promise(r => setTimeout(r, ms));

function fixture(sessions = 80) {
  const daily = [];
  const d0 = Date.UTC(2026, 6, 1);
  let px = 500;
  for (let i = 0; daily.length < sessions; i++) {
    const dt = new Date(d0 + i * 864e5);
    if (dt.getUTCDay() === 0 || dt.getUTCDay() === 6) continue;
    const o = px, c = px + ((i % 5) - 2) * 3;
    px = c;
    const n = daily.length;
    daily.push({
      date: dt.toISOString().slice(0, 10), open: o, high: Math.max(o, c) + 2,
      low: Math.min(o, c) - 2, close: c, volume: 1000 + n,
      foreign: n % 2 ? 300 : -200, trust: 50, dealer: n === 40 ? null : -10,
      marginBalance: 5000 + n, marginChange: n ? 1 : null,
      // Main force only covers the tail, as from the live source
      mainForce: n >= 35 ? (n % 3 ? 120 : -80) : null,
      pe: 15 + n * 0.1, pb: 2.1, yield: 3.5
    });
  }
  const fridays = daily.filter(r => new Date(r.date).getUTCDay() === 5);
  const holders = fridays.map((r, k) => ({
    date: r.date, holders: 100000 + k * 100, avgLots: 5, big400: 300 - k,
    big400Pct: 70 - k / 10, big1000: 150, big1000Pct: 60
  }));
  const side = s => Array.from({ length: 15 }, (_, k) =>
    ({ name: `${s}${k}`, buy: 100, sell: 10, net: 90 - k, pct: 0.5 }));
  const stock = {
    code: "9999", name: "測試股", generatedAt: "2026-10-18T08:00:00",
    start: daily[0].date, end: daily[daily.length - 1].date, daily, holders,
    notices: [{ date: daily[daily.length - 1].date, count: 2, reason: "漲幅達注意標準" }],
    punishes: [{ announced: daily[daily.length - 3].date, start: daily[daily.length - 2].date,
                 end: daily[daily.length - 1].date, measure: "第一次處置", condition: "連續三次", interval: 5 }],
    // Windows exist only as of the latest session, and only 5 and 20 days
    brokers: { "5": { updated: daily[daily.length - 1].date, buy: side("B5"), sell: side("S5").slice(0, 3) } }
  };
  // Every session's own broker table, latest included, as fetch_stocks.py stores it (arrays)
  const arr = x => [x.name, x.buy, x.sell, x.net, x.pct];
  stock.brokerDaily = { [daily[60].date]: { buy: [["過去券商", 10, 1, 9, 0.1]], sell: [["賣方", 1, 5, 4, 0.1]],
                                            totalBuy: 9, totalSell: 4 },
                        [daily[daily.length - 1].date]: { buy: side("B").map(arr), sell: side("S").map(arr),
                                                          totalBuy: 1500, totalSell: 150 } };
  stock.tracked = true;
  // A whole-market stock off the watchlist: same series, no broker data
  const other = { ...stock, code: "8888", name: "另一檔", tracked: false, brokers: {}, brokerDaily: {},
                  daily: daily.map(r => ({ ...r, mainForce: null })),
                  // A 1:2 split before session 50: prices before it are halved on the chart
                  adjustments: [{ date: daily[50].date, kind: "分割", before: 600, ref: 300, ratio: 2 }] };
  return { stock, other, list: [{ code: "9999", name: "測試股", end: stock.end, tracked: true },
                                { code: "8888", name: "另一檔", end: stock.end, tracked: false }] };
}

function buildHtml({ stock, other, list }, apiStub = "", mopsOverride) {
  let html = read("stock.html");
  const STUB = `<script>
    HTMLCanvasElement.prototype.getContext = function(){
      const noop = function(){ return this; };
      return new Proxy({ measureText: t => ({ width: String(t).length * 6.6 }),
        canvas:{width:300,height:150} }, { get:(o,k)=> k in o ? o[k] : noop });
    };
    var vis = function(el){ for (var n=el;n&&n.nodeType===1;n=n.parentElement) if(n.hidden) return false; return true; };
    var size = function(el){ return !vis(el) ? {w:0,h:0}
      : el.id==='chart' ? {w:1400,h:1200}
      : el.id==='br-track-chart' ? {w:1200,h:190} : {w:0,h:0}; };
    ['clientWidth','offsetWidth'].forEach(k=>Object.defineProperty(HTMLElement.prototype,k,{get(){return size(this).w;}}));
    ['clientHeight','offsetHeight'].forEach(k=>Object.defineProperty(HTMLElement.prototype,k,{get(){return size(this).h;}}));
    HTMLElement.prototype.getBoundingClientRect = function(){ var s=size(this);
      return {width:s.w,height:s.h,top:0,left:0,right:s.w,bottom:s.h,x:0,y:0}; };
  </script>`;
  html = html.replace("<title>", STUB + apiStub + "<title>");
  const mopsStub = mopsOverride !== undefined ? mopsOverride : {
    [stock.code]: {
      rev: [
        { p: "2026-10", v: 276058000000, mom: -12.2, yoy: 34.0, ytd: 31.8 },
        { p: "2026-09", v: 314240000000, mom: 24.8, yoy: 29.2, ytd: 31.5 },
        { p: "2026-08", v: 251800000000, mom: 1.0, yoy: 10.0, ytd: 20.0 }
      ],
      news: [
        { d: "2026-10-19", t: "14:30", s: "公告本公司董事會決議", ed: "2026-10-19", c: "第11款", b: "說明內容" }
      ]
    }
  };
  return inlinePage(html, { "data/stocks/index.js":
    `window.STOCK_LIST=${JSON.stringify(list)};` +
    `window.STOCK_MOPS=${JSON.stringify(mopsStub)};` +
    `window.STOCK_DATA={"${stock.code}":${JSON.stringify(stock)},"${other.code}":${JSON.stringify(other)}};` });
}

module.exports = {
  name: "stock.html — render & interaction",

  needs() {
    try { require.resolve("jsdom"); require.resolve("echarts/dist/echarts.min.js"); }
    catch { return "jsdom/echarts not installed — run: npm install"; }
    return null;
  },

  async run(t) {
    const { JSDOM, VirtualConsole } = require("jsdom");
    const errors = [];
    const vc = new VirtualConsole();
    vc.on("jsdomError", e => errors.push(e.message));
    vc.on("error", (...a) => errors.push(a.join(" ")));
    vc.on("warn", (...a) => errors.push(a.join(" ")));

    const fx = fixture();
    const dom = new JSDOM(buildHtml(fx), { runScripts: "dangerously", pretendToBeVisual: true,
      virtualConsole: vc, url: "http://localhost/stock.html" });
    const { window } = dom, doc = window.document;
    try {
      await sleep(1200);
      t.ok("no uncaught errors or console noise", errors.length === 0, errors.slice(0, 3).join(" || ") || "clean");
      t.ok("error banner hidden", doc.getElementById("error").hidden);
      t.eq("title names the stock", doc.getElementById("title").textContent, "9999 測試股");
      t.eq("a plain visit leaves the URL alone", window.location.hash, "");
      t.eq("date box starts on the latest session", doc.getElementById("d-pick").value, fx.stock.end);

      const groups = [...doc.querySelectorAll("#kpis .kpi-group")];
      t.eq("4 single-tier KPI columns in order", groups.map(g => g.dataset.group), ["price", "inst", "credit", "holders"]);
      t.ok("sr-only h2 landmark + h3 column headings preserve h1 -> h2 -> h3",
        doc.querySelector("#kpis > h2.sr-only") &&
        doc.querySelectorAll("#kpi-ledger .kpi-group h3").length === 4);
      t.ok("chart range selector sits inside #chart-panel .panel-head",
        !!doc.querySelector("#chart-panel .panel-head #seg-range"));
      const kpis = [...doc.querySelectorAll("#kpis .kpi")];
      t.eq("15 non-duplicated detail rows (4+4+4+3)", kpis.length, 15);
      const last = fx.stock.daily[fx.stock.daily.length - 1];
      const kv = k => [...doc.querySelectorAll("#kpis .kpi")].find(x => x.querySelector(".k").textContent.startsWith(k)).querySelector(".v").textContent;
      t.eq("foreign KPI is the last day's net", kv("外資"), (last.foreign > 0 ? "+" : "") + last.foreign.toLocaleString("en-US"));
      t.eq("margin KPI is the last balance", kv("融資餘額"), last.marginBalance.toLocaleString("en-US") + " 張");
      t.eq("法人與主力 rows show numbers cleanly without mini-bars", doc.querySelectorAll('#kpis [data-group="inst"] .lr-divbar').length, 0);

      const chart = window.echarts.getInstanceByDom(doc.getElementById("chart"));
      const opt = chart.getOption();
      t.eq("9 stacked panels", opt.grid.length, 9);
      const series = name => opt.series.find(s => s.name === name);
      t.ok("candlestick present", series("日K") && series("日K").type === "candlestick");
      t.ok("maintenance ratio panel carries the 130% call line",
        series("融資維持率") && series("融資維持率").markLine.data[0].yAxis === 130);
      t.ok("missing dealer day is a gap, not 0", series("自營商").data[40] === "-");
      t.ok("main force before coverage is a gap", series("主力買賣超").data[0] === "-");
      const hold = series("股東人數").data.filter(v => v !== "-").length;
      t.eq("every in-range holder week is plotted", hold, fx.stock.holders.length);
      const bigPts = series("大戶持有佔比").data.filter(v => v !== "-");
      t.eq("big holder panel plots big400Pct", bigPts[bigPts.length - 1],
        fx.stock.holders[fx.stock.holders.length - 1].big400Pct);
      const dz = opt.dataZoom[0];
      t.eq("default range is 3M (63 bars on 80-session fixture)", [dz.startValue, dz.endValue], [17, 79]);
      t.eq("#seg-kperiod precedes #seg-range left-to-right, and daily presets are 3M/6M/1Y with 3M pressed",
        [[...doc.querySelectorAll("#chart-panel .panel-tools > .seg")].map(el => el.id),
         [...doc.querySelectorAll("#seg-range button")].map(b => `${b.dataset.v}:${b.textContent}`),
         doc.querySelector('#seg-range button[aria-pressed="true"]').dataset.v],
        [["seg-kperiod", "seg-range"], ["63:3M", "126:6M", "252:1Y"], "63"]);
      t.ok("mobile CSS hides #chart-panel #seg-range cleanly",
        /#chart-panel #seg-range\{display:none\}/.test(read("stock.html")));

      t.eq("15 buy rows for 1 day", doc.querySelectorAll("#brokers .tbl:first-child tbody tr").length, 15);
      t.ok("MOPS panel shows last 2 months of revenue and announcements",
        !doc.getElementById("mops").hidden &&
        doc.querySelectorAll("#mops .mops-rev tbody tr").length === 2 &&
        doc.querySelector("#mops .mops-rev tbody tr td").textContent === "2026/10" &&
        doc.querySelectorAll("#mops .mops-item").length === 1 &&
        /公告本公司董事會決議/.test(doc.querySelector("#mops .mops-item .subj").textContent));
      t.ok("broker summary shows concentration %", /主力集中度/.test(doc.getElementById("br-sum").textContent));
      doc.querySelector("#brokers .tbl:first-child tbody tr").click();
      const brTrack = doc.getElementById("br-track");
      t.ok("clicking a broker opens its 60-day flow tracker",
        !brTrack.hidden && doc.getElementById("br-track-name").textContent === "B0" &&
        !!window.echarts.getInstanceByDom(doc.getElementById("br-track-chart")));
      doc.getElementById("br-track-close").click();
      t.ok("closing hides the broker tracker", brTrack.hidden);
      doc.querySelector('#seg-period button[data-v="5"]').click();
      t.eq("period toggle swaps tables", doc.querySelectorAll("#brokers .tbl:last-child tbody tr").length, 3);
      t.ok("no 60-day window", !doc.querySelector('#seg-period button[data-v="60"]'));
      doc.querySelector('#seg-period button[data-v="20"]').click();
      t.ok("period without data says so", /沒有分點資料/.test(doc.getElementById("br-sum").textContent));
      const br = doc.getElementById("br");
      t.ok("主力 panel starts open and a period pick does not fold it", br.open);
      br.querySelector("summary h2").click();
      t.ok("clicking its title folds it", !br.open);
      br.querySelector("summary h2").click();

      // ── Date box ──
      const pickDate = v => { const el = doc.getElementById("d-pick"); el.value = v;
        el.dispatchEvent(new window.Event("change")); };
      const d60 = fx.stock.daily[60];
      pickDate(d60.date);
      const priceCol = doc.querySelector('#kpis [data-group="price"]');
      t.ok("KPIs follow the picked date",
        priceCol.querySelector(".kpi-hero-val").textContent.includes(d60.close.toLocaleString("en-US")) &&
        priceCol.querySelector(".kpi-col-meta").textContent.includes(d60.date.replace(/-/g, "/")),
        priceCol.textContent);
      doc.querySelector('#seg-period button[data-v="1"]').click();
      t.ok("1-day brokers come from that day's own table",
        doc.querySelector("#brokers tbody td").textContent === "過去券商");
      t.ok("5/20 disabled on a past date",
        doc.querySelector('#seg-period button[data-v="5"]').disabled);
      const sat = new Date(Date.parse(d60.date) + 864e5 * ((6 - new Date(d60.date).getUTCDay() + 7) % 7 || 7));
      pickDate(sat.toISOString().slice(0, 10));
      t.ok("a non-trading day snaps to the session before it",
        fx.stock.daily.some(r => r.date === doc.getElementById("d-pick").value) &&
        doc.getElementById("d-pick").value <= sat.toISOString().slice(0, 10), doc.getElementById("d-pick").value);
      doc.getElementById("d-latest").click();
      t.eq("最新 returns to the last session", doc.getElementById("d-pick").value, fx.stock.end);
      t.ok("5-day toggle enabled again", !doc.querySelector('#seg-period button[data-v="5"]').disabled);

      // ── Chart click and MA legend ──
      const legend = () => chart.getOption().legend[0];
      const ma5 = fx.stock.daily.slice(-5).reduce((a, r) => a + r.close, 0) / 5;
      t.eq("MA legend over the K panel", legend().data, ["MA5", "MA20", "MA60", "MA240"]);
      t.eq("legend reads the selected session's MA", legend().formatter("MA5"),
        "MA5 " + ma5.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
      const d30 = fx.stock.daily[30];
      const [px, py] = chart.convertToPixel({ gridIndex: 0 }, [d30.date, d30.close]);
      chart.getZr().trigger("click", { offsetX: px, offsetY: py });
      t.eq("clicking a K bar selects its date", doc.getElementById("d-pick").value, d30.date);
      t.eq("and the legend follows it", legend().formatter("MA60"), "MA60");   // < 60 sessions in
      t.eq("MA240 is blank until 240 sessions exist", legend().formatter("MA240"), "MA240");
      doc.getElementById("d-latest").click();

      // ── Units: 法人 and 主力 in NT$ or as a share of average volume ──
      const unitTo = v => doc.querySelector(`#seg-unit button[data-v="${v}"]`).click();
      const kn = k => [...doc.querySelectorAll("#kpis .kpi")].find(x => x.querySelector(".k").textContent.startsWith(k)).querySelector(".n").textContent;
      const D = fx.stock.daily, N = D.length;
      const avg = D.slice(N - 21, N - 1).reduce((a, r) => a + r.volume, 0) / 20;   // the 20 sessions before
      const f5 = D.slice(-5).reduce((a, r) => a + r.foreign, 0);
      const instTot = last.foreign + last.trust + last.dealer;
      unitTo("amt");
      t.eq("億: lots × that day's close", kv("外資"), "+" + (last.foreign * last.close / 1e5).toFixed(2));
      t.eq("Col 2 unit pill & inst total update for 億",
        [doc.querySelector('#kpis [data-group="inst"] .pulse-tag').textContent,
         doc.querySelector('#kpis [data-group="inst"] .kpi-hero-val').textContent],
        ["單位：億", "+" + (instTot * last.close / 1e5).toFixed(2)]);
      unitTo("vol");
      t.eq("佔均量: ÷ the 20 sessions' average volume", kv("外資"), "+" + (last.foreign / avg * 100).toFixed(1) + "%");
      t.eq("Col 2 unit badge updates for 佔均量 %",
        doc.querySelector('#kpis [data-group="inst"] .pulse-tag').textContent, "單位：佔均量 %");
      t.ok("5-day sum converts the same way", kn("外資").includes("+" + (f5 / avg * 100).toFixed(1) + "%"), kn("外資"));
      t.eq("主力 card follows", kv("主力買賣超"), "+" + (last.mainForce / avg * 100).toFixed(1) + "%");
      const mainBars = chart.getOption().series.find(s => s.name === "主力買賣超").data;
      t.eq("chart bars are converted", +mainBars[N - 1].toFixed(4), +(last.mainForce / avg * 100).toFixed(4));
      t.ok("panel titles name the unit", chart.getOption().title.some(x => x.text === "主力買賣超（佔均量 %）") &&
        chart.getOption().title.some(x => x.text === "三大法人買賣超（佔均量 %）"));
      t.eq("volume and margin stay in lots", kv("融資餘額"), last.marginBalance.toLocaleString("en-US") + " 張");
      unitTo("lots");
      t.eq("back to lots", kv("外資"), (last.foreign > 0 ? "+" : "") + last.foreign.toLocaleString("en-US"));
      t.eq("Col 2 unit pill returns to 張", doc.querySelector('#kpis [data-group="inst"] .pulse-tag').textContent, "單位：張");
      t.eq("unit preference is persisted", window.localStorage.getItem("atlas-stock-unit"), "lots");

      // ── Single-tier detail collapse / expand toggle & persistence ──
      const kpiToggle = () => doc.getElementById("kpi-toggle");
      const kpiOpen = () => doc.getElementById("kpis").dataset.open;
      t.eq("desktop starts expanded", [kpiToggle().getAttribute("aria-expanded"), kpiOpen()], ["true", "true"]);
      kpiToggle().click();
      t.eq("clicking toggle collapses details to Hero-only and persists to localStorage",
        [kpiToggle().getAttribute("aria-expanded"), kpiOpen(), window.localStorage.getItem("stock-kpi-open"),
         kpiToggle().textContent.includes("展開明細")],
        ["false", "false", "false", true]);
      // Switching unit, date, and stock hash preserves collapsed state
      unitTo("amt");
      t.eq("unit switch preserves collapsed state", [kpiToggle().getAttribute("aria-expanded"), kpiOpen()], ["false", "false"]);
      unitTo("lots");
      pickDate(d60.date);
      t.eq("date pick preserves collapsed state", [kpiToggle().getAttribute("aria-expanded"), kpiOpen()], ["false", "false"]);
      doc.getElementById("d-latest").click();
      kpiToggle().click();
      t.eq("clicking toggle again re-expands details",
        [kpiToggle().getAttribute("aria-expanded"), kpiOpen(), window.localStorage.getItem("stock-kpi-open")],
        ["true", "true", "true"]);

      // ── Weekly / Monthly K & dynamic 3-preset ranges (D=3M/6M/1Y, W=1Y/3Y/5Y, M=3Y/5Y/全部) ──
      doc.querySelector('#seg-kperiod button[data-v="W"]').click();
      const wkOpt = chart.getOption();
      t.ok("weekly K aggregates sessions into calendar-week bars, swaps presets to 1Y/3Y/5Y, and presses 1Y",
        wkOpt.series[0].name === "週K" && wkOpt.series[0].data.length < fx.stock.daily.length &&
        wkOpt.title[0].text === "週 K" &&
        doc.getElementById("chart-title").textContent === "週 K 與籌碼" &&
        [...doc.querySelectorAll("#seg-range button")].map(b => `${b.dataset.v}:${b.textContent}`).join(",") === "252:1Y,756:3Y,1260:5Y" &&
        doc.querySelector('#seg-range button[aria-pressed="true"]').dataset.v === "252",
        `${wkOpt.series[0].data.length} weeks`);
      // Re-clicking active 週 resets from 5Y back to 1Y
      doc.querySelector('#seg-range button[data-v="1260"]').click();
      t.eq("clicking 5Y on 週 presses 5Y", doc.querySelector('#seg-range button[aria-pressed="true"]').dataset.v, "1260");
      doc.querySelector('#seg-kperiod button[data-v="W"]').click();
      t.eq("re-clicking 週 resets range back to 1Y", doc.querySelector('#seg-range button[aria-pressed="true"]').dataset.v, "252");

      doc.querySelector('#seg-kperiod button[data-v="M"]').click();
      const moOpt = chart.getOption();
      const distinctMonths = new Set(fx.stock.daily.map(r => r.date.slice(0, 7))).size;
      const moTip = moOpt.tooltip[0].formatter([{ dataIndex: distinctMonths - 1 }]);
      const moXAxisFmt = moOpt.xAxis[moOpt.xAxis.length - 1].axisLabel.formatter;
      t.ok("monthly K aggregates by calendar month, swaps presets to 3Y/5Y/全部, presses 5Y, and formats YYYY/MM + 月漲跌",
        moOpt.series[0].name === "月K" &&
        moOpt.series[0].data.length === distinctMonths &&
        moOpt.title[0].text === "月 K" &&
        doc.getElementById("chart-title").textContent === "月 K 與籌碼" &&
        [...doc.querySelectorAll("#seg-range button")].map(b => `${b.dataset.v}:${b.textContent}`).join(",") === "756:3Y,1260:5Y,0:全部" &&
        doc.querySelector('#seg-range button[aria-pressed="true"]').dataset.v === "1260" &&
        /月漲跌/.test(moTip) && /\d{4}\/\d{2} 月/.test(moTip) &&
        /^\d{4}\/\d{2}$/.test(moXAxisFmt(moOpt.xAxis[0].data[0])),
        `${moOpt.series[0].data.length} months`);
      // Re-clicking active 月 resets from 全部 back to 5Y
      doc.querySelector('#seg-range button[data-v="0"]').click();
      t.eq("clicking 全部 on 月 presses 全部", doc.querySelector('#seg-range button[aria-pressed="true"]').dataset.v, "0");
      doc.querySelector('#seg-kperiod button[data-v="M"]').click();
      t.eq("re-clicking 月 resets range back to 5Y", doc.querySelector('#seg-range button[aria-pressed="true"]').dataset.v, "1260");
      // Clicking the first monthly bar selects that month's last trading session
      const firstMonthKey = fx.stock.daily[0].date.slice(0, 7);
      const firstMonthLast = fx.stock.daily.filter(r => r.date.slice(0, 7) === firstMonthKey).pop();
      const [mpx, mpy] = chart.convertToPixel({ gridIndex: 0 }, [firstMonthLast.date, firstMonthLast.close]);
      chart.getZr().trigger("click", { offsetX: mpx, offsetY: mpy });
      t.eq("clicking a monthly K bar selects that month's last session", doc.getElementById("d-pick").value, firstMonthLast.date);
      doc.getElementById("d-latest").click();

      doc.querySelector('#seg-kperiod button[data-v="D"]').click();
      const backDz = chart.getOption().dataZoom[0];
      t.eq("back to daily K restores 3M/6M/1Y presets, 3M pressed, and 3M zoom",
        [chart.getOption().series[0].data.length, backDz.startValue, backDz.endValue,
         [...doc.querySelectorAll("#seg-range button")].map(b => `${b.dataset.v}:${b.textContent}`),
         doc.querySelector('#seg-range button[aria-pressed="true"]').dataset.v],
        [fx.stock.daily.length, 17, 79, ["63:3M", "126:6M", "252:1Y"], "63"]);

      // Clicking 1Y on 日 highlights 1Y, and re-clicking 日 resets cleanly back to 3M
      doc.querySelector('#seg-range button[data-v="252"]').click();
      t.eq("clicking 1Y on 日 presses 1Y and zooms to full 80d fixture",
        [doc.querySelector('#seg-range button[aria-pressed="true"]').dataset.v,
         chart.getOption().dataZoom[0].start, chart.getOption().dataZoom[0].end],
        ["252", 0, 100]);
      doc.querySelector('#seg-kperiod button[data-v="D"]').click();
      t.eq("re-clicking 日 resets cleanly back to 3M and re-highlights 3M",
        [chart.getOption().dataZoom[0].startValue, chart.getOption().dataZoom[0].endValue,
         doc.querySelector('#seg-range button[aria-pressed="true"]').dataset.v],
        [17, 79, "63"]);

      doc.querySelector('#panel-toggles button[data-pg="holders"]').click();
      t.eq("hiding 集保 drops 2 panels (9 → 7)", chart.getOption().grid.length, 7);
      doc.querySelector('#panel-toggles button[data-pg="holders"]').click();
      t.eq("re-enabling 集保 restores 9 panels", chart.getOption().grid.length, 9);
      const mBtn = doc.querySelector('#panel-toggles button[data-pg="margin"]');
      mBtn.click();
      t.ok("one 融資 button hides 增減, 餘額 and 維持率 together (9 → 6)", chart.getOption().grid.length === 6 &&
        !chart.getOption().title.some(x => /融資/.test(x.text || "")) && !doc.querySelector('#panel-toggles [data-pg="ratio"]'));
      mBtn.click();
      t.eq("re-enabling 融資 restores 9 panels", chart.getOption().grid.length, 9);
      const priceKpis = [...doc.querySelectorAll('#kpis [data-group="price"] .kpi')];
      t.ok("price/valuation ledger holds volume (with 20d avg & ratio), PE, PB, and yield rows",
        priceKpis.length === 4 &&
        /張/.test(priceKpis[0].querySelector(".v").textContent) &&
        /量比/.test(priceKpis[0].querySelector(".n").textContent) &&
        /倍/.test(priceKpis[1].querySelector(".v").textContent) &&
        /倍/.test(priceKpis[2].querySelector(".v").textContent) &&
        /%/.test(priceKpis[3].querySelector(".v").textContent));
      t.ok("alert badges show active disposition and notice",
        !!doc.querySelector("#alert-badges .alert-bdg.punish") &&
        !!doc.querySelector("#alert-badges .alert-bdg.notice"));
      doc.querySelector('#panel-toggles button[data-pg="pe"]').click();
      t.eq("enabling 估值 adds the PE panel (9 → 10)", chart.getOption().grid.length, 10);
      doc.querySelector('#panel-toggles button[data-pg="pe"]').click();
      t.eq("disabling 估值 restores 9 panels", chart.getOption().grid.length, 9);

      // ── Keyboard shortcuts ──
      doc.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
      t.eq("ArrowLeft steps to previous trading day", doc.getElementById("d-pick").value, fx.stock.daily[N - 2].date);
      doc.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
      t.eq("ArrowRight steps back to latest day", doc.getElementById("d-pick").value, fx.stock.end);

      // ── Search autocomplete popover ──
      const qEl = doc.getElementById("q"), qPop = doc.getElementById("q-pop");
      qEl.value = "88"; qEl.dispatchEvent(new window.Event("input", { bubbles: true }));
      t.ok("typing opens custom autocomplete with matching stock",
        !qPop.hidden && qPop.querySelectorAll(".search-opt").length === 1 &&
        qPop.querySelector(".search-opt").dataset.code === "8888");
      qEl.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      t.ok("Escape closes autocomplete", qPop.hidden);
      qEl.value = "9999 測試股";

      // ── 法人 toggles ──
      const instNames = () => chart.getOption().series.filter(x => x.xAxisIndex === 2 && x.data && x.data.length)
        .map(x => x.name);
      const tog = k => doc.querySelector(`#seg-inst button[data-v="${k}"]`).click();
      t.eq("all four on by default", instNames(), ["外資", "投信", "自營商", "三大法人合計"]);
      tog("trust"); tog("dealer"); tog("total");
      t.eq("only 外資 left: one red/green bar series", instNames(), ["外資買賣超"]);
      tog("foreign");
      t.eq("the last one cannot be switched off", instNames(), ["外資買賣超"]);
      tog("total"); tog("foreign");
      t.eq("合計 alone", instNames(), ["合計買賣超"]);

      // ── Theme ──
      const upColor = () => chart.getOption().series.find(x => x.type === "candlestick").itemStyle.color;
      const darkUp = upColor();
      t.eq("starts dark", doc.documentElement.dataset.theme, "dark");
      doc.getElementById("btn-theme").click();
      t.eq("toggle switches to light", doc.documentElement.dataset.theme, "light");
      t.eq("choice is remembered", window.localStorage.getItem("atlas-theme"), "light");
      // The palette swap itself is not asserted: jsdom does not resolve custom
      // properties set under :root[data-theme="light"]. Checked in Chromium
      // instead (candles #e66767 -> #d13c3c, body background light).
      doc.getElementById("btn-theme").click();
      t.eq("and back to dark", [doc.documentElement.dataset.theme, upColor()], ["dark", darkUp]);

      doc.querySelector('#seg-range button[data-v="63"]').click();
      await sleep(100);
      const z = chart.getOption().dataZoom[0];
      t.eq("3M range zooms to the last 63 sessions", [z.startValue, z.endValue], [17, 79]);

      // ── Horizontal swipe pans the stock chart; vertical leaves it ──
      const touch = (type, x, y) => {
        const ev = new window.Event(type, { bubbles: true });
        Object.defineProperty(ev, "touches", { value: type === "touchend" ? [] : [{ clientX: x, clientY: y }] });
        doc.getElementById("chart").dispatchEvent(ev);
      };
      const swipe = async (x1, y1) => {
        touch("touchstart", 200, 150); touch("touchmove", x1, y1); touch("touchend");
        await sleep(60);
        return chart.getOption().dataZoom[0];
      };
      t.eq("stock chart keeps vertical scrolling for the browser",
        doc.getElementById("chart").style.touchAction, "pan-y");
      const zv = await swipe(200, 260);
      t.eq("vertical swipe leaves stock chart view alone", zv.startValue, z.startValue);
      const zh = await swipe(420, 155);
      t.ok("horizontal swipe pans back to earlier sessions with same width",
        zh.startValue < z.startValue && zh.endValue - zh.startValue === z.endValue - z.startValue,
        `${z.startValue}-${z.endValue} → ${zh.startValue}-${zh.endValue}`);

      // ── Stock search ──
      const q = doc.getElementById("q");
      const search = v => { q.value = v; q.dispatchEvent(new window.Event("change")); };
      t.eq("search box shows the stock", q.value, "9999 測試股");
      t.ok("search box has no suggestion dropdown", !q.hasAttribute("list") && !doc.querySelector("datalist"));
      t.ok("no API here: account UI, 自選 chips and ☆ stay hidden",
        doc.getElementById("account").hidden && doc.getElementById("chips").hidden &&
        doc.getElementById("btn-fav").hidden);
      t.ok("no API here: no left column, the page keeps its full width",
        doc.getElementById("side").hidden && !doc.getElementById("layout").classList.contains("with-side"));
      search("另一");
      await sleep(50);
      t.eq("a partial name finds the stock", doc.getElementById("title").textContent, "8888 另一檔");
      t.eq("an explicit pick goes into the URL", window.location.hash, "#8888");
      const k = chart.getOption().series.find(x => x.type === "candlestick");
      const vol = chart.getOption().series.find(x => x.name === "成交量").data;
      t.eq("a split rescales the sessions before it, not after",
        [k.data[10][1], vol[10].value, k.data[60][1], vol[60].value],
        [fx.stock.daily[10].close / 2, fx.stock.daily[10].volume * 2, fx.stock.daily[60].close, fx.stock.daily[60].volume]);
      t.ok("the split is marked on the K panel and named in the subtitle",
        k.markLine.data.length === 1 && /已還原 .* 分割（600\.00 → 參考價 300\.00）/.test(doc.getElementById("meta").textContent),
        doc.getElementById("meta").textContent);
      t.ok("stock without broker data says so",
        /沒有主力進出/.test(doc.getElementById("br-sum").textContent));
      t.ok("stock without MOPS data hides the MOPS panel", doc.getElementById("mops").hidden);
      search("不存在的股票");
      t.ok("no match says so and keeps the stock", /找不到/.test(doc.getElementById("q-msg").textContent) &&
        doc.getElementById("title").textContent === "8888 另一檔");
      search("9999");
      await sleep(50);
      t.eq("a code finds the stock", doc.getElementById("title").textContent, "9999 測試股");
    } finally {
      window.close();
    }

    await accountFlow(t, fx);
    await untrustedAndStopped(t);
    await mopsFlow(t, fx);
    await valuationAndAlertFlow(t);
    await p0FeaturesAndFallbackFlow(t);
    await kpiTearSheetFlow(t);
    await searchComboboxFlow(t);
    await mobileYAxisTickFlow(t);
    await liveKbarFlow(t);
  }
};

/**
 * The 回測 panel against a 160-session stock (long enough to score) and the
 * 80-session one (too short). TAIEX is preset on window, as the lazy
 * data/taiex-daily.js would leave it.
 */
/**
 * Text from the data files is never markup: a broker or stock name carrying
 * HTML renders as text. And a stock whose series has stopped says so.
 */
async function untrustedAndStopped(t) {
  const { JSDOM, VirtualConsole } = require("jsdom");
  const errors = [];
  const vc = new VirtualConsole();
  vc.on("jsdomError", e => errors.push(e.message));
  vc.on("error", (...a) => errors.push(a.join(" ")));
  const fx = fixture();
  const evil = '<img src=x onerror="window.PWNED=1">';
  const lastDay = fx.stock.daily[fx.stock.daily.length - 1].date;
  fx.stock.brokerDaily[lastDay].buy[0][0] = evil;
  fx.list[1].delisted = true;
  const dom = new JSDOM(buildHtml(fx), { runScripts: "dangerously", pretendToBeVisual: true,
    virtualConsole: vc, url: "http://localhost/stock.html" });
  const { window } = dom, doc = window.document;
  try {
    await sleep(1200);
    const first = doc.querySelector("#brokers tbody td");
    t.eq("[escape] a broker name with markup shows as text", first.textContent, evil);
    t.ok("[escape] and creates no element", !doc.querySelector("#brokers img") && !window.PWNED);
    t.eq("[escape] TWF.esc covers the five characters", window.TWF.esc(`<a href="x">&'`),
      "&lt;a href=&quot;x&quot;&gt;&amp;&#39;");
    // The fixture's sessions are months old: the page says how far behind it is
    const stale = () => (doc.getElementById("stale") || {}).textContent || "";
    t.ok("[stale] an old newest session is called out under the header",
      /最新資料為 \d+ 天前/.test(stale()), stale());
    window.location.hash = "#8888";
    window.dispatchEvent(new window.HashChangeEvent("hashchange"));
    await sleep(300);
    t.ok("[stale] a delisted stock says its series has stopped",
      stale().includes("不再更新") && doc.querySelectorAll("#stale").length === 1, stale());
    window.TWF.staleNote(new Date().toISOString().slice(0, 10));
    t.ok("[stale] a current series shows no note", !doc.getElementById("stale"));
    t.ok("[escape/stale] no uncaught errors", errors.length === 0, errors.slice(0, 3).join(" || ") || "clean");
  } finally {
    window.close();
  }
}

/**
 * The page against a stubbed /api: what server/account.mjs answers, recorded so
 * the requests themselves can be checked. jsdom has no fetch, so the stub is
 * the only one.
 */
async function accountFlow(t, fx) {
  const { JSDOM, VirtualConsole } = require("jsdom");
  const errors = [];
  const vc = new VirtualConsole();
  vc.on("jsdomError", e => errors.push(e.message));
  const API = `<script>
    window.__api = { signedIn: true, groups: [{ name: "預設", codes: ["8888"] }], calls: [] };
    window.fetch = async function(url, o) {
      o = o || {};
      const A = window.__api, path = String(url).split("api/").pop();
      A.calls.push({ path, method: o.method || "GET", body: o.body });
      const res = (status, body) => ({ ok: status < 300, status, json: async () => body });
      const flat = () => [...new Set(A.groups.flatMap(g => g.codes))];
      if (path === "config") return res(200, { accounts: true, googleClientId: "cid" });
      if (path === "me") return A.signedIn ? res(200, { user: { name: "Ann", email: "a@x" }, favourites: flat(), groups: A.groups })
                                           : res(401, { error: "not signed in" });
      if (path === "favourites") {
        const b = JSON.parse(o.body);
        A.groups = Array.isArray(b.groups) ? b.groups : [{ name: "預設", codes: b.codes }];
        return res(200, { favourites: flat(), groups: A.groups });
      }
      if (path === "logout") { A.signedIn = false; return res(200, { ok: true }); }
      return res(404, {});
    };
  </script>`;
  const dom = new JSDOM(buildHtml(fx, API), { runScripts: "dangerously", pretendToBeVisual: true,
    virtualConsole: vc, url: "http://localhost/stock.html" });
  const { window } = dom, doc = window.document;
  // The active group's rows; every group is a foldable section in #chips.
  const chipCodes = () => [...doc.querySelectorAll("#chips .fav-grp.on button[data-code]")].map(b => b.dataset.code);
  try {
    await sleep(1200);
    t.ok("[account] no errors", errors.length === 0, errors.slice(0, 3).join(" || ") || "clean");
    t.ok("[account] signed in: name shown, sign-in button hidden",
      !doc.getElementById("account").hidden && doc.getElementById("acct-name").textContent === "Ann" &&
      doc.getElementById("gsi").hidden);
    t.ok("[account] account and 自選 sit in the left column",
      !doc.getElementById("side").hidden && doc.getElementById("layout").classList.contains("with-side") &&
      doc.getElementById("side").contains(doc.getElementById("account")) &&
      doc.getElementById("side").contains(doc.getElementById("chips")));
    t.eq("[account] chips are the user's own list, not stocks.txt", chipCodes(), ["8888"]);
    t.eq("[account] a list row shows code and name, with a count",
      [doc.querySelector('#chips button[data-code="8888"] .code').textContent +
       doc.querySelector('#chips button[data-code="8888"] .nm').textContent, doc.getElementById("fav-count").textContent],
      ["8888另一檔", "1"]);
    const fav = doc.getElementById("btn-fav");
    t.eq("[account] ☆ for a stock not in the list", [fav.hidden, fav.textContent], [false, "☆ 加入自選"]);
    fav.click();
    await sleep(50);
    const put = window.__api.calls.filter(c => c.path === "favourites").pop();
    t.eq("[account] ☆ saves the group with this stock added", put && JSON.parse(put.body),
      { groups: [{ name: "預設", codes: ["8888", "9999"] }] });
    t.eq("[account] button and chips follow", [fav.textContent, chipCodes()], ["★ 已自選", ["8888", "9999"]]);
    // Drag 9999 above 8888 with a mouse; jsdom has no layout, so the drop
    // target comes from a stubbed elementFromPoint.
    const ptr = (type, el, y) => {
      const e = new window.MouseEvent(type, { bubbles: true, clientX: 0, clientY: y, button: 0 });
      Object.defineProperties(e, { pointerId: { value: 1 }, pointerType: { value: "mouse" } });
      el.dispatchEvent(e);
    };
    const c8 = doc.querySelector('#chips button[data-code="8888"]');
    const c9 = doc.querySelector('#chips button[data-code="9999"]');
    doc.elementFromPoint = () => c8;
    ptr("pointerdown", c9, 40); ptr("pointermove", c9, -10); ptr("pointerup", c9, -10);
    c9.click();                                   // the click a drop produces
    await sleep(50);
    const order = window.__api.calls.filter(c => c.path === "favourites").pop();
    t.eq("[account] dragging a chip reorders and saves the list",
      [chipCodes(), JSON.parse(order.body)], [["9999", "8888"], { groups: [{ name: "預設", codes: ["9999", "8888"] }] }]);
    t.eq("[account] the drop does not open the dragged stock", doc.getElementById("title").textContent, "9999 測試股");
    doc.querySelector('#chips button[data-code="9999"] .rm').click();
    await sleep(50);
    t.eq("[account] × removes the stock without opening another",
      [chipCodes(), JSON.parse(window.__api.calls.filter(c => c.path === "favourites").pop().body),
       doc.getElementById("title").textContent],
      [["8888"], { groups: [{ name: "預設", codes: ["8888"] }] }, "9999 測試股"]);

    // ── Watchlist groups: add, add stock, switch, rename, delete ──
    const groupNames = () => [...doc.querySelectorAll("#chips .grp-hd .gname")].map(b => b.textContent);
    const header = name => [...doc.querySelectorAll("#chips .grp-hd")].find(b => b.querySelector(".gname").textContent === name);
    t.eq("[account] starts with one default group and delete disabled",
      [groupNames(), doc.getElementById("btn-grp-del").disabled], [["預設"], true]);
    doc.getElementById("btn-grp-add").click();
    doc.getElementById("fav-edit-input").value = "半導體";
    doc.getElementById("fav-edit").dispatchEvent(new window.Event("submit", { cancelable: true }));
    await sleep(50);
    t.eq("[account] creating a group switches to it",
      [groupNames(), chipCodes(), doc.getElementById("btn-grp-del").disabled],
      [["預設", "半導體"], [], false]);
    fav.click();
    await sleep(50);
    t.eq("[account] ☆ adds stock to the active group only",
      [chipCodes(), window.__api.groups],
      [["9999"], [{ name: "預設", codes: ["8888"] }, { name: "半導體", codes: ["9999"] }]]);
    doc.getElementById("btn-grp-ren").click();
    doc.getElementById("fav-edit-input").value = "AI 股";
    doc.getElementById("fav-edit").dispatchEvent(new window.Event("submit", { cancelable: true }));
    await sleep(50);
    t.eq("[account] renaming updates the active group", groupNames(), ["預設", "AI 股"]);
    t.eq("[account] every group is listed at once under its own header",
      [...doc.querySelectorAll("#chips .grp-list")].map(l => [...l.querySelectorAll("button[data-code]")].map(b => b.dataset.code)),
      [["8888"], ["9999"]]);
    header("預設").click();
    t.eq("[account] a header click picks the group and folds it",
      [chipCodes(), header("預設").getAttribute("aria-expanded"), doc.querySelector('#chips .grp-list[data-gi="0"]').hidden,
       JSON.parse(window.localStorage.getItem("atlas-fav-folded"))],
      [["8888"], "false", true, ["預設"]]);
    header("預設").click();
    t.eq("[account] a second click unfolds it", [header("預設").getAttribute("aria-expanded"),
      doc.querySelector('#chips .grp-list[data-gi="0"]').hidden], ["true", false]);
    doc.querySelector('#chips .grp-list[data-gi="1"] button[data-code="9999"]').click();
    await sleep(50);
    t.eq("[account] opening a stock from a group makes that group active",
      [chipCodes(), doc.getElementById("btn-fav").textContent], [["9999"], "★ 已自選"]);
    // Drag a stock across groups: 9999 from AI 股 onto 8888 in 預設 (above it)
    const dragChip = (fromSel, toEl, y = -10) => {
      const src = doc.querySelector(fromSel);
      doc.elementFromPoint = () => toEl;
      ptr("pointerdown", src, 40); ptr("pointermove", src, y); ptr("pointerup", src, y);
    };
    dragChip('#chips .grp-list[data-gi="1"] button[data-code="9999"]',
      doc.querySelector('#chips .grp-list[data-gi="0"] button[data-code="8888"]'), -10);
    await sleep(50);
    t.eq("[account] dragging a stock onto another group moves it there",
      [window.__api.groups, chipCodes()],
      [[{ name: "預設", codes: ["9999", "8888"] }, { name: "AI 股", codes: [] }], ["9999", "8888"]]);
    // Drag 9999 into the now-empty AI 股 group's list area
    dragChip('#chips .grp-list[data-gi="0"] button[data-code="9999"]',
      doc.querySelector('#chips .grp-list[data-gi="1"] .muted'), 10);
    await sleep(50);
    t.eq("[account] dragging a stock into an empty group moves it there",
      [window.__api.groups, chipCodes()],
      [[{ name: "預設", codes: ["8888"] }, { name: "AI 股", codes: ["9999"] }], ["9999"]]);
    // Fold 預設, then drag 9999 onto its folded header
    header("預設").click();
    dragChip('#chips .grp-list[data-gi="1"] button[data-code="9999"]', header("預設"), 10);
    await sleep(50);
    t.eq("[account] dragging a stock onto a folded group header moves it there",
      [window.__api.groups, chipCodes()],
      [[{ name: "預設", codes: ["8888", "9999"] }, { name: "AI 股", codes: [] }], ["8888", "9999"]]);
    // Unfold 預設 and drag 9999 back to AI 股, also test deduplication when target already has the stock
    header("預設").click();
    dragChip('#chips .grp-list[data-gi="0"] button[data-code="9999"]', header("AI 股"), 10);
    await sleep(50);
    t.eq("[account] dragging a stock onto an open group header moves it there",
      [window.__api.groups, chipCodes()],
      [[{ name: "預設", codes: ["8888"] }, { name: "AI 股", codes: ["9999"] }], ["9999"]]);
    // Put 9999 into 預設 too (via ☆), then drag 9999 from 預設 into AI 股 (which already has 9999)
    header("預設").click(); header("預設").click();  // make 預設 active & open
    fav.click();
    await sleep(50);
    dragChip('#chips .grp-list[data-gi="0"] button[data-code="9999"]',
      doc.querySelector('#chips .grp-list[data-gi="1"] button[data-code="9999"]'), 10);
    await sleep(50);
    t.eq("[account] moving a stock that is already in the target group does not duplicate it",
      [window.__api.groups, chipCodes()],
      [[{ name: "預設", codes: ["8888"] }, { name: "AI 股", codes: ["9999"] }], ["9999"]]);
    // Group colors: assign a color via the edit form, then clear it
    doc.getElementById("btn-grp-ren").click();
    doc.querySelector('#fav-colors button[data-color="blue"]').click();
    doc.getElementById("fav-edit").dispatchEvent(new window.Event("submit", { cancelable: true }));
    await sleep(50);
    t.eq("[account] editing a group can set its color",
      [window.__api.groups,
       doc.querySelector('#chips .fav-grp[data-gi="1"]').dataset.color,
       !!doc.querySelector('#chips .fav-grp[data-gi="1"] .gdot')],
      [[{ name: "預設", codes: ["8888"] }, { name: "AI 股", codes: ["9999"], color: "blue" }], "blue", true]);
    // Drag group header to reorder groups (AI 股 above 預設); color travels with it and drop does not fold it
    const aiHd = header("AI 股");
    doc.elementFromPoint = () => doc.querySelector('#chips .fav-grp[data-gi="0"]');
    ptr("pointerdown", aiHd, 40); ptr("pointermove", aiHd, -10); ptr("pointerup", aiHd, -10);
    aiHd.click();
    await sleep(50);
    t.eq("[account] dragging a group header reorders groups and keeps its color",
      [groupNames(), window.__api.groups, header("AI 股").getAttribute("aria-expanded")],
      [["AI 股", "預設"],
       [{ name: "AI 股", codes: ["9999"], color: "blue" }, { name: "預設", codes: ["8888"] }],
       "true"]);
    // Clear AI 股 color and drag 預設 back to top so subsequent steps see [預設, AI 股]
    doc.getElementById("btn-grp-ren").click();
    doc.querySelector('#fav-colors button[data-color=""]').click();
    doc.getElementById("fav-edit").dispatchEvent(new window.Event("submit", { cancelable: true }));
    await sleep(50);
    t.eq("[account] clearing a group color removes it",
      [window.__api.groups[0], doc.querySelector('#chips .fav-grp[data-gi="0"]').dataset.color],
      [{ name: "AI 股", codes: ["9999"] }, undefined]);
    const defHd = header("預設");
    doc.elementFromPoint = () => doc.querySelector('#chips .fav-grp[data-gi="0"]');
    ptr("pointerdown", defHd, 40); ptr("pointermove", defHd, -10); ptr("pointerup", defHd, -10);
    await sleep(50);
    // H1: dragging another group closes an open delete confirm or edit form
    doc.getElementById("btn-grp-del").click();
    t.ok("[account] delete confirm opens for 預設", !doc.getElementById("fav-confirm").hidden);
    const aiHd2 = header("AI 股");
    doc.elementFromPoint = () => doc.querySelector('#chips .fav-grp[data-gi="0"]');
    ptr("pointerdown", aiHd2, 40); ptr("pointermove", aiHd2, -10);
    t.ok("[account] dragging a group closes an open delete confirm", doc.getElementById("fav-confirm").hidden);
    ptr("pointercancel", aiHd2, -10);
    doc.getElementById("btn-grp-ren").click();
    t.ok("[account] edit form opens for 預設", !doc.getElementById("fav-edit").hidden);
    const aiHd3 = header("AI 股");
    doc.elementFromPoint = () => doc.querySelector('#chips .fav-grp[data-gi="0"]');
    ptr("pointerdown", aiHd3, 40); ptr("pointermove", aiHd3, -10);
    t.ok("[account] dragging a group closes an open edit form", doc.getElementById("fav-edit").hidden);
    // L4: cancelling a group drag preserves prior active group and ☆ label
    const favBefore = fav.title;
    ptr("pointercancel", aiHd3, -10);
    t.eq("[account] cancelling a group drag keeps the active group and ☆ title",
      [groupNames(), fav.title], [["預設", "AI 股"], favBefore]);
    // M2: a re-render mid-drag cancels the drag without duplicating groups
    const aiHd4 = header("AI 股");
    doc.elementFromPoint = () => doc.querySelector('#chips .fav-grp[data-gi="0"]');
    ptr("pointerdown", aiHd4, 40); ptr("pointermove", aiHd4, -10);
    t.ok("[account] sorting class set during group drag", doc.getElementById("chips").classList.contains("sorting"));
    fav.click();                                   // triggers renderChips() mid-drag
    await sleep(50);
    ptr("pointermove", aiHd4, -20); ptr("pointerup", aiHd4, -20);
    await sleep(50);
    t.eq("[account] re-render mid-drag cancels drag without duplicating groups",
      [groupNames(), doc.getElementById("chips").classList.contains("sorting")],
      [["預設", "AI 股"], false]);
    fav.click();                                   // undo ☆ on 預設
    await sleep(50);
    doc.querySelector('#chips .grp-list[data-gi="1"] button[data-code="9999"]').click();
    await sleep(50);
    // Deleting a non-empty group asks for inline confirmation first
    doc.getElementById("btn-grp-del").click();
    t.ok("[account] deleting a non-empty group shows inline confirmation", !doc.getElementById("fav-confirm").hidden);
    doc.getElementById("fav-confirm-ok").click();
    await sleep(50);
    t.eq("[account] confirming deletes the group and falls back to 預設",
      [groupNames(), chipCodes()], [["預設"], ["8888"]]);

    doc.getElementById("btn-fav").click();         // back to 8888, 9999 for the steps below
    await sleep(50);
    doc.querySelector('#chips button[data-code="8888"]').click();
    await sleep(50);
    t.eq("[account] a chip opens its stock", doc.getElementById("title").textContent, "8888 另一檔");
    fav.click();
    await sleep(50);
    t.eq("[account] ★ removes it again", chipCodes(), ["9999"]);
    doc.getElementById("btn-logout").click();
    await sleep(50);
    t.ok("[account] logout hides the list and asks to sign in",
      doc.getElementById("chips").hidden &&
      doc.getElementById("fav-acts").hidden && doc.getElementById("acct-user").hidden &&
      !doc.getElementById("gsi").hidden && !doc.getElementById("fav-signin").hidden && !doc.getElementById("side").hidden);
    fav.click();
    t.ok("[account] ☆ while signed out asks to sign in first",
      /請先登入/.test(doc.getElementById("acct-msg").textContent));
  } finally {
    window.close();
  }
}

async function mopsFlow(t, fx) {
  const { JSDOM, VirtualConsole } = require("jsdom");
  const errors = [];
  const vc = new VirtualConsole();
  vc.on("jsdomError", e => errors.push(e.message));
  const evilSubj = '<img src=x onerror="window.MOPS_PWN=1">公告';
  const evilBody = '<script>window.MOPS_PWN=2</script>內文';
  const mopsData = {
    [fx.stock.code]: {
      rev: [{ p: "2026-10", v: 12345600000, mom: null, yoy: 5.5, ytd: null }],
      news: [],
      ns: "2026-10-01",
      at: "2026-10-20"
    }
  };
  const dom = new JSDOM(buildHtml(fx, "", mopsData), { runScripts: "dangerously", pretendToBeVisual: true,
    virtualConsole: vc, url: "http://localhost/stock.html" });
  const { window } = dom, doc = window.document;
  try {
    await sleep(1200);
    // Coverage notice `ns` shown when revenue exists with no news; null percentages render `—`
    t.ok("[mops] coverage notice shown when no news and null % render as —",
      !doc.getElementById("mops").hidden &&
      /自 2026\/10\/01 起/.test(doc.getElementById("mops-hint").textContent) &&
      /自 2026\/10\/01 起收錄之重訊中無資料/.test(doc.getElementById("mops-body").textContent) &&
      [...doc.querySelectorAll("#mops .mops-rev tbody td")].map(td => td.textContent).join("|") === "2026/10|123.46|—|+5.50%|—");

    // loadMops() script injection: onerror removes script without caching null; reopening retries and onload renders
    const search = v => {
      const q = doc.getElementById("q");
      q.value = v; q.dispatchEvent(new window.Event("change"));
    };
    search("8888");
    await sleep(50);
    const s1 = doc.querySelector('script[src="data/stocks/mops/8888.js"]');
    t.ok("[mops] injects per-stock MOPS script on demand", !!s1);
    if (s1) s1.dispatchEvent(new window.Event("error"));
    await sleep(30);
    t.ok("[mops] failed script is removed and panel stays hidden",
      !doc.querySelector('script[src="data/stocks/mops/8888.js"]') && doc.getElementById("mops").hidden);

    // Reopen 8888 -> retries script injection; populate window.STOCK_MOPS["8888"] with HTML + stale news
    search("9999");
    await sleep(30);
    search("8888");
    await sleep(50);
    const s2 = doc.querySelector('script[src="data/stocks/mops/8888.js"]');
    t.ok("[mops] retries script load on revisit after transient error", !!s2);
    window.STOCK_MOPS["8888"] = {
      rev: [],
      news: [
        { d: "2026-10-19", t: "09:00", s: evilSubj, b: evilBody },
        { d: "2026-07-01", t: "09:00", s: "過期重訊", b: "舊" }
      ],
      at: "2026-10-20"
    };
    if (s2) s2.dispatchEvent(new window.Event("load"));
    await sleep(30);
    t.ok("[mops] escapes HTML in subject/detail and filters news older than 60 days",
      !doc.getElementById("mops").hidden &&
      doc.querySelectorAll("#mops .mops-item").length === 1 &&
      doc.querySelector("#mops .mops-item .subj").textContent === evilSubj &&
      doc.querySelector("#mops .mops-item .detail").textContent === evilBody &&
      !doc.querySelector("#mops img") && !doc.querySelector("#mops script") && !window.MOPS_PWN);

    // Stale `at` payload hides #mops completely
    window.STOCK_MOPS["8888"] = {
      rev: [{ p: "2026-01", v: 100000000, mom: 1, yoy: 1, ytd: 1 }],
      news: [{ d: "2026-01-10", s: "非常舊的重訊" }],
      at: "2026-01-15"
    };
    const dom2 = new JSDOM(buildHtml(fx, "", {
      [fx.stock.code]: {
        rev: [{ p: "2026-01", v: 100000000, mom: 1, yoy: 1, ytd: 1 }],
        news: [{ d: "2026-01-10", s: "非常舊的重訊" }],
        at: "2026-01-15"
      }
    }), { runScripts: "dangerously", pretendToBeVisual: true, url: "http://localhost/stock.html" });
    try {
      await sleep(1200);
      t.ok("[mops] stale payload (at > 65 days old) hides panel", dom2.window.document.getElementById("mops").hidden);
    } finally {
      dom2.window.close();
    }
    t.ok("[mops] no uncaught errors", errors.length === 0, errors.slice(0, 3).join(" || ") || "clean");
  } finally {
    window.close();
  }
}

async function valuationAndAlertFlow(t) {
  const { JSDOM, VirtualConsole } = require("jsdom");
  const errors = [];
  const vc = new VirtualConsole();
  vc.on("jsdomError", e => errors.push(e.message));
  vc.on("error", (...a) => errors.push(a.join(" ")));

  const fx = fixture();
  const D = fx.stock.daily;
  // Find a full Mon..Fri week in the fixture for M1 (midweek end + single-week punish) and L3 (midweek null PE)
  const monIdx = D.findIndex((r, i) => new Date(r.date + "T00:00:00Z").getUTCDay() === 1 && i + 4 < D.length);
  const mon = D[monIdx], tue = D[monIdx + 1], wed = D[monIdx + 2], thu = D[monIdx + 3], fri = D[monIdx + 4];
  // L3: Mon-Tue have PE, Wed-Fri have null PE (loss-making) with updated PB/yield
  wed.pe = null; wed.pb = 1.9; wed.yield = 0;
  thu.pe = null; thu.pb = 1.95; thu.yield = 0;
  fri.pe = null; fri.pb = 2.05; fri.yield = 0;

  const last = D[D.length - 1];
  const prev = D[D.length - 2];
  // M1: single-week disposition ending midweek (Tue..Wed)
  // M2: standalone single-session disposition (D[40]..D[40])
  // Adjacent same-interval dispositions (D[50]..D[51] + D[52]..D[53]) -> merge into one band
  // M4: overlapping dispositions at tail (prev.. + last..) -> merge into one 處置5→20分 band
  // L5: quotes & HTML in reason / condition / measure
  fx.stock.punishes = [
    { announced: mon.date, start: tue.date, end: wed.date, measure: "單週處置", condition: "連三", interval: 5 },
    { announced: D[39].date, start: D[40].date, end: D[40].date, measure: "單日處置", condition: "單日", interval: 2 },
    { announced: D[49].date, start: D[50].date, end: D[51].date, measure: "連續A", condition: "連A", interval: 2 },
    { announced: D[51].date, start: D[52].date, end: D[53].date, measure: "連續B", condition: "連B", interval: 2 },
    { announced: D[D.length - 4].date, start: prev.date, end: "2026-12-31", measure: "第一次", condition: "舊", interval: 5 },
    { announced: prev.date, start: last.date, end: "2026-12-31",
      measure: '第二次"處置"<img src=x onerror="window.PWN_P=1">', condition: '條件"A"', interval: 20 }
  ];
  fx.stock.notices = [
    { date: last.date, count: 3, reason: '漲幅"35%"<img src=x onerror="window.PWN_N=1">' }
  ];
  // Stock 8888: legacy stock with no pe/pb/yield/notices/punishes + upcoming announced-only disposition
  delete fx.other.notices;
  delete fx.other.punishes;
  fx.other.daily.forEach(r => { delete r.pe; delete r.pb; delete r.yield; });

  const dom = new JSDOM(buildHtml(fx), { runScripts: "dangerously", pretendToBeVisual: true,
    virtualConsole: vc, url: "http://localhost/stock.html" });
  const { window } = dom, doc = window.document;
  try {
    await sleep(1200);
    // M4 + L5: latest overlapping disposition wins (20分盤) and markup is escaped
    const pBdg = doc.querySelector("#alert-badges .alert-bdg.punish");
    const nBdg = doc.querySelector("#alert-badges .alert-bdg.notice");
    t.ok("[alerts] overlapping active dispositions pick latest start (20分盤)",
      pBdg && pBdg.textContent.includes("20分盤"), pBdg && pBdg.textContent);
    t.ok("[alerts] escapes HTML and quotes in alert titles",
      !doc.querySelector("#alert-badges img") && !window.PWN_P && !window.PWN_N &&
      pBdg.getAttribute("title").includes('第二次"處置"') && nBdg.getAttribute("title").includes('漲幅"35%"'));

    // M2 + merged windows: single-session has border styling, adjacent & overlapping windows merge
    const chart = window.echarts.getInstanceByDom(doc.getElementById("chart"));
    const kDaily = chart.getOption().series.find(s => s.type === "candlestick");
    t.ok("[alerts] markArea has border styling for single-session visibility",
      kDaily.markArea && kDaily.markArea.itemStyle && kDaily.markArea.itemStyle.borderWidth === 1 &&
      kDaily.markArea.data.some(pair => pair[0].xAxis === D[40].date && pair[1].xAxis === D[40].date));
    t.ok("[alerts] adjacent same-interval dispositions merge into one band",
      kDaily.markArea.data.some(pair => pair[0].xAxis === D[50].date && pair[1].xAxis === D[53].date && pair[0].name === "處置2分"));
    t.ok("[alerts] overlapping dispositions merge with combined interval label",
      kDaily.markArea.data.some(pair => pair[0].xAxis === prev.date && pair[1].xAxis === last.date && pair[0].name === "處置5→20分") &&
      kDaily.markArea.data.length === 4, JSON.stringify(kDaily.markArea.data));

    // M3: PE panel does not bridge null gaps
    doc.querySelector('#panel-toggles button[data-pg="pe"]').click();
    const peSer = chart.getOption().series.find(s => s.name === "本益比");
    t.ok("[valuation] PE series leaves null gaps unconnected",
      peSer && !peSer.connectNulls && peSer.data[monIdx + 2] === "-");

    // M1 + L3: Weekly K keeps single-week midweek-ending disposition and atomic weekly valuation
    doc.querySelector('#seg-kperiod button[data-v="W"]').click();
    const wkOpt = chart.getOption();
    const kWk = wkOpt.series.find(s => s.type === "candlestick");
    const wkPe = wkOpt.series.find(s => s.name === "本益比");
    const friWkIdx = wkOpt.xAxis[0].data.indexOf(fri.date);
    t.ok("[weekly] single-week midweek-ending disposition appears in weekly markArea",
      kWk.markArea && kWk.markArea.data.some(pair => pair[0].xAxis === fri.date && pair[1].xAxis === fri.date));
    const tipHtml = wkOpt.tooltip[0].formatter([{ dataIndex: friWkIdx }]);
    t.ok("[weekly] tooltip shows midweek-ending disposition and atomic null PE with updated PB",
      tipHtml.includes("處置中") && tipHtml.includes("5分盤") && tipHtml.includes("— / 2.05 / 0.00%"), tipHtml);
    t.eq("[weekly] weekly PE series shows gap when PE turned null midweek", wkPe.data[friWkIdx], "-");

    // Legacy stock without valuation/alert fields renders cleanly
    window.location.hash = "#8888";
    window.dispatchEvent(new window.HashChangeEvent("hashchange"));
    await sleep(200);
    t.eq("[legacy] stock without alert fields has no alert badges", doc.getElementById("alert-badges").innerHTML, "");
    t.ok("[legacy] PE/PB/yield ledger rows show dashes when valuation fields are absent",
      doc.querySelector('#kpis [data-group="price"] .kpi:nth-child(2) .v').textContent === "—" &&
      doc.querySelector('#kpis [data-group="price"] .kpi:nth-child(3) .v').textContent === "—" &&
      doc.querySelector('#kpis [data-group="price"] .kpi:nth-child(4) .v').textContent === "—");

    // Announced-only future disposition renders 即將處置 · MM/DD 起
    window.STOCK_DATA["8888"].punishes = [{ announced: last.date, start: "2026-12-30", end: "2027-01-12",
      measure: "首次處置", condition: "注意達標", interval: 5 }];
    window.location.hash = "#9999";
    window.dispatchEvent(new window.HashChangeEvent("hashchange"));
    await sleep(100);
    window.location.hash = "#8888";
    window.dispatchEvent(new window.HashChangeEvent("hashchange"));
    await sleep(100);
    const upBdg = doc.querySelector("#alert-badges .alert-bdg.punish");
    t.ok("[alerts] announced-only future disposition renders 即將處置 · MM/DD 起",
      upBdg && upBdg.textContent === "即將處置 5分盤 · 12/30 起", upBdg && upBdg.textContent);

    t.ok("[val/alerts] no uncaught errors", errors.length === 0, errors.slice(0, 3).join(" || ") || "clean");
  } finally {
    window.close();
  }

  // Saved localStorage panel settings without `pe` keep pe: false (9 panels); with pe: true -> 10 panels
  for (const [saved, wantGrids] of [
    [{ main: true, margin: true, ratio: true, holders: true }, 9],
    [{ main: true, margin: true, ratio: false, holders: true }, 9],   // saved when 維持率 had its own button
    [{ main: true, margin: true, ratio: true, holders: true, pe: true }, 10]
  ]) {
    const dom2 = new JSDOM(buildHtml(fx, `<script>localStorage.setItem("atlas-stock-panels", '${JSON.stringify(saved)}');</script>`),
      { runScripts: "dangerously", pretendToBeVisual: true, url: "http://localhost/stock.html" });
    try {
      await sleep(800);
      const c2 = dom2.window.echarts.getInstanceByDom(dom2.window.document.getElementById("chart"));
      t.eq(`[panels] saved ${JSON.stringify(saved)} yields ${wantGrids} panels`,
        c2.getOption().grid.length, wantGrids);
    } finally {
      dom2.window.close();
    }
  }
}

async function p0FeaturesAndFallbackFlow(t) {
  const { JSDOM, VirtualConsole } = require("jsdom");
  const errors = [];
  const vc = new VirtualConsole();
  vc.on("jsdomError", e => errors.push(e.message));
  vc.on("error", (...a) => errors.push(a.join(" ")));

  const fx = fixture(80);
  const D = fx.stock.daily;
  const last = D[D.length - 1];
  const prev = D[D.length - 2];

  // Stock 9999: active disposition ending in 2 weekdays + fullDelivery + R2/R3 daily fields + MOPS
  const endDt = new Date(Date.parse(last.date + "T00:00:00Z") + 2 * 864e5);
  while (endDt.getUTCDay() === 0 || endDt.getUTCDay() === 6) endDt.setUTCDate(endDt.getUTCDate() + 1);
  const endIso = endDt.toISOString().slice(0, 10);
  fx.stock.punishes = [{
    announced: prev.date, start: prev.date, end: endIso,
    measure: "分盤交易", condition: "連續注意", interval: 5
  }];
  fx.stock.fullDelivery = true;
  fx.stock.sector = "半導體業";
  D.forEach((r, i) => {
    r.dealerProp = 15 + i;
    r.dealerHedge = -5;
    r.marginQuota = 10000;
    r.shortBalance = 1200 + i;
    r.shortChange = 30;
    r.shortQuota = 5000;
    r.sblShortBalance = 4500 + i;
    r.sblShortSell = 180;
    r.dayTradeLots = 350;
    r.dayTradePct = 34.5;
    r.foreignHoldPct = 71.25 + i * 0.01;
    r.fullDelivery = i === D.length - 1;
  });

  // Stock 7777: warnTomorrow ("明日再注意即處置") without active disposition, no MOPS
  // Also verifies non-notice asOf + duplicate same-date notices still trigger 10日6次 when 5 distinct days exist in trailing 9 sessions.
  const warnDaily = fx.other.daily.map((r, i) => ({
    ...r,
    dayTradeLots: i < 50 ? 250 : r.dayTradeLots,
    dayTradePct: i < 50 ? +(250 / r.volume * 100).toFixed(2) : r.dayTradePct
  }));
  const warnStock = {
    ...fx.other,
    code: "7777",
    name: "警戒股",
    daily: warnDaily,
    notices: [
      { date: D[D.length - 8].date, count: 1, reason: "第四款注意" },
      { date: D[D.length - 7].date, count: 2, reason: "第四款注意" },
      { date: D[D.length - 6].date, count: 3, reason: "第四款注意" },
      { date: D[D.length - 6].date, count: 3, reason: "重複同日注意" },
      { date: D[D.length - 4].date, count: 4, reason: "第四款注意" },
      { date: prev.date, count: 5, reason: "第四款注意" }
    ],
    punishes: []
  };
  const warnConsecStock = {
    ...fx.other,
    code: "7778",
    name: "連三警戒",
    daily: fx.other.daily.map(r => ({ ...r })),
    notices: [
      { date: prev.date, count: 1, reason: "第一款漲幅異常" },
      { date: last.date, count: 2, reason: "第一款漲幅異常" }
    ],
    punishes: [],
    disposalForecast: {
      warnTomorrow: true, consec: 2, n10: 2, n30: 2,
      triggers: ["連3"],
      nearThresholds: [{ rule: "連3（第1款）", current: 2, target: 3, need: 1 }]
    }
  };
  // Stock 7779: upcoming disposition (announced <= d < start) suppresses 明日再注意即處置;
  // also tests prior completed disposition reset, non-Clause 1-8 exclusion, and consec1 vs consec.
  const upcomingSuppressed = {
    ...fx.other,
    code: "7779",
    name: "預告處置股",
    daily: fx.other.daily.map(r => ({ ...r })),
    notices: [
      { date: prev.date, count: 1, reason: "第一款漲幅異常" },
      { date: last.date, count: 2, reason: "第一款漲幅異常" }
    ],
    punishes: [
      { announced: prev.date, start: "2099-01-05", end: "2099-01-16", measure: "預告處置", condition: "連三", interval: 5 }
    ]
  };
  // Stock 7780: prior completed disposition resets prior notices, Clause 4+1 does not trigger consec1>=2,
  // and non-qualifying notice without 第[一..八]款 does not count toward thresholds.
  const resetAndClauseStock = {
    ...fx.other,
    code: "7780",
    name: "重置測試",
    daily: fx.other.daily.map(r => ({ ...r })),
    notices: [
      { date: D[D.length - 12].date, count: 1, reason: "第一款" },
      { date: D[D.length - 11].date, count: 2, reason: "第一款" },
      { date: D[D.length - 10].date, count: 3, reason: "第一款" },
      { date: D[D.length - 9].date, count: 4, reason: "第一款" },
      { date: D[D.length - 8].date, count: 5, reason: "第一款" },
      // After completed punish ends at D[D.length - 7], only 1 Clause-4 + 1 Clause-1 + 1 non-qualifying notice
      { date: D[D.length - 4].date, count: 1, reason: "未列款次之一般注意" },
      { date: prev.date, count: 1, reason: "第四款週轉率過高" },
      { date: last.date, count: 2, reason: "第一款漲幅異常" }
    ],
    punishes: [
      { announced: D[D.length - 10].date, start: D[D.length - 9].date, end: D[D.length - 7].date, measure: "已期滿", condition: "連五", interval: 5 }
    ]
  };
  // Stock 7781: active disposition + later announced disposition extending past end -> 接續處置
  const nextPunishViaArray = {
    ...fx.other,
    code: "7781",
    name: "接續陣列",
    daily: fx.other.daily.map(r => ({ ...r })),
    punishes: [
      { announced: prev.date, start: prev.date, end: last.date, measure: "第一次處置", condition: "連三", interval: 5 },
      { announced: last.date, start: "2099-01-05", end: "2099-01-16", measure: "第二次處置", condition: "再注意", interval: 20 }
    ]
  };
  // Stock 7782: active disposition with cached disposalForecast.hasNextPunish: true -> 接續處置
  const nextPunishViaForecast = {
    ...fx.other,
    code: "7782",
    name: "接續預報",
    daily: fx.other.daily.map(r => ({ ...r })),
    punishes: [
      { announced: prev.date, start: prev.date, end: endIso, measure: "第一次處置", condition: "連三", interval: 5 }
    ],
    disposalForecast: { warnTomorrow: false, punishDaysLeft: 1, hasNextPunish: true, triggers: [], nearThresholds: [] }
  };
  fx.list.push(
    { code: "7777", name: "警戒股", end: warnStock.end, tracked: false },
    { code: "7778", name: "連三警戒", end: warnConsecStock.end, tracked: false },
    { code: "7779", name: "預告處置股", end: upcomingSuppressed.end, tracked: false },
    { code: "7780", name: "重置測試", end: resetAndClauseStock.end, tracked: false },
    { code: "7781", name: "接續陣列", end: nextPunishViaArray.end, tracked: false },
    { code: "7782", name: "接續預報", end: nextPunishViaForecast.end, tracked: false }
  );

  let html = buildHtml(fx);
  html = html.replace(
    `window.STOCK_DATA={"${fx.stock.code}":`,
    `window.STOCK_DATA={"${warnStock.code}":${JSON.stringify(warnStock)},"${warnConsecStock.code}":${JSON.stringify(warnConsecStock)},"${upcomingSuppressed.code}":${JSON.stringify(upcomingSuppressed)},"${resetAndClauseStock.code}":${JSON.stringify(resetAndClauseStock)},"${nextPunishViaArray.code}":${JSON.stringify(nextPunishViaArray)},"${nextPunishViaForecast.code}":${JSON.stringify(nextPunishViaForecast)},"${fx.stock.code}":`
  );

  const dom = new JSDOM(html, {
    runScripts: "dangerously", pretendToBeVisual: true, virtualConsole: vc, url: "http://localhost/stock.html"
  });
  const { window } = dom, doc = window.document;
  try {
    await sleep(1200);
    const kpiGroups = [...doc.querySelectorAll("#kpis .kpi-group")];
    t.eq("[P0 stock] #kpis renders 4 groups (price, inst, credit, holders) with 15 ledger rows",
      [kpiGroups.map(g => g.dataset.group), doc.querySelectorAll("#kpis .kpi").length, !doc.getElementById("kpis-extra")],
      [["price", "inst", "credit", "holders"], 15, true]);
    t.ok("[P0 stock] header badges include 全額交割, 處置 countdown, and disposal link",
      !!doc.querySelector("#alert-badges .alert-bdg.full-delivery") &&
      /倒數 \d+ 日出關/.test(doc.querySelector("#alert-badges .alert-bdg.punish").textContent) &&
      doc.querySelector("#alert-badges a.alert-link").getAttribute("href") === "market.html#disposal",
      doc.getElementById("alert-badges").innerHTML);

    const instGrp = doc.querySelector('#kpis [data-group="inst"]');
    const creditGrp = doc.querySelector('#kpis [data-group="credit"]');
    const holdersGrp = doc.querySelector('#kpis [data-group="holders"]');
    t.ok("[P0 stock] inst, credit, and holders groups surface R2/R3 metrics in their dedicated sections",
      instGrp.querySelectorAll(".kpi").length === 4 &&
      instGrp.textContent.includes("自營買賣超") &&
      instGrp.textContent.includes("自行") && instGrp.textContent.includes("避險") &&
      creditGrp.querySelectorAll(".kpi").length === 4 &&
      !creditGrp.textContent.includes("融資維持率") &&
      !creditGrp.textContent.includes("融資使用率") &&
      creditGrp.textContent.includes("融券餘額") &&
      creditGrp.textContent.includes("借券賣出") &&
      creditGrp.textContent.includes("當沖比") &&
      holdersGrp.querySelectorAll(".kpi").length === 3 &&
      holdersGrp.textContent.includes("大戶人數 (>400張)") &&
      holdersGrp.textContent.includes("股東人數（散戶）") &&
      holdersGrp.textContent.includes("外資持股比率"));

    const mopsJump = doc.querySelector('#qbar-jump a[href="#mops"]');
    t.eq("[P0 stock] #qbar-jump #mops is visible when MOPS panel has content",
      [!doc.getElementById("mops").hidden, mopsJump && mopsJump.hidden], [true, false]);

    const chart = window.echarts.getInstanceByDom(doc.getElementById("chart"));
    t.eq("[P0 stock] default panel toggles yield 9 panels", chart.getOption().grid.length, 9);
    doc.querySelector('#panel-toggles button[data-pg="credit"]').click();
    t.eq("[P0 stock] toggling credit expands chart to 11 panels (CREDIT + SBL)",
      chart.getOption().grid.length, 11);
    doc.querySelector('#panel-toggles button[data-pg="qfii"]').click();
    t.eq("[P0 stock] toggling qfii expands chart to 12 panels",
      chart.getOption().grid.length, 12);
    doc.querySelector('#panel-toggles button[data-pg="credit"]').click();
    doc.querySelector('#panel-toggles button[data-pg="qfii"]').click();
    t.eq("[P0 stock] toggling credit & qfii off restores 9 panels",
      chart.getOption().grid.length, 9);

    // Switch to 7778 (cached 連3 disposalForecast)
    window.location.hash = "#7778";
    window.dispatchEvent(new window.HashChangeEvent("hashchange"));
    await sleep(150);
    const warnBdg = doc.querySelector("#alert-badges .alert-bdg.warn-dispose");
    t.ok("[P0 stock] 明日再注意即處置 badge renders with trigger thresholds",
      warnBdg && warnBdg.textContent.includes("明日再注意即處置（連3）"),
      warnBdg && warnBdg.textContent);

    // Switch to 7777 (non-notice asOf + duplicate same-date notice -> 10日6次 + no MOPS + split weekly dayTradePct)
    window.location.hash = "#7777";
    window.dispatchEvent(new window.HashChangeEvent("hashchange"));
    await sleep(150);
    const warn10Bdg = doc.querySelector("#alert-badges .alert-bdg.warn-dispose");
    t.ok("[P0 stock] attentionForecast triggers 10日6次 even when asOf is not a notice day (deduping same-date notices)",
      warn10Bdg && warn10Bdg.textContent.includes("明日再注意即處置（10日6次）"),
      warn10Bdg && warn10Bdg.textContent);
    t.eq("[P0 stock] #qbar-jump #mops hides when #mops is hidden",
      [doc.getElementById("mops").hidden, mopsJump && mopsJump.hidden], [true, true]);

    // Regression: weekly dayTradePct across split uses unrescaled raw volume
    doc.querySelector('#panel-toggles button[data-pg="credit"]').click();
    doc.querySelector('#seg-kperiod button[data-v="W"]').click();
    const wkDtSer = chart.getOption().series.find(s => s.name === "當沖比");
    const preSplitMon = warnDaily.findIndex((r, i) => i + 4 < 50 && new Date(r.date + "T00:00:00Z").getUTCDay() === 1);
    const wkIdx = chart.getOption().xAxis[0].data.indexOf(warnDaily[preSplitMon + 4].date);
    const rawVolSum = warnDaily.slice(preSplitMon, preSplitMon + 5).reduce((a, r) => a + r.volume, 0);
    const expectedRawDtPct = +(250 * 5 / rawVolSum * 100).toFixed(2);
    t.ok("[P0 stock] weekly dayTradePct across split uses unrescaled raw volume",
      wkDtSer && Math.abs(wkDtSer.data[wkIdx] - expectedRawDtPct) < 0.02,
      `got ${wkDtSer && wkDtSer.data[wkIdx]}, want ${expectedRawDtPct} (rescaled would be ~${(expectedRawDtPct * 2).toFixed(2)})`);
    doc.querySelector('#seg-kperiod button[data-v="D"]').click();
    doc.querySelector('#panel-toggles button[data-pg="credit"]').click();

    // Switch to 7779: upcoming disposition (announced <= d < start) shows 即將處置 and suppresses 明日再注意即處置
    window.location.hash = "#7779";
    window.dispatchEvent(new window.HashChangeEvent("hashchange"));
    await sleep(150);
    t.ok("[P0 stock] upcoming disposition shows 即將處置 and suppresses 明日再注意即處置",
      !!doc.querySelector("#alert-badges .alert-bdg.punish") &&
      doc.querySelector("#alert-badges .alert-bdg.punish").textContent.includes("即將處置 5分盤 · 01/05 起") &&
      !doc.querySelector("#alert-badges .alert-bdg.warn-dispose"),
      doc.getElementById("alert-badges").innerHTML);

    // Switch to 7780: prior completed disposition resets count, non-Clause 1-8 excluded, Clause 4+1 has consec1=1 (<2)
    window.location.hash = "#7780";
    window.dispatchEvent(new window.HashChangeEvent("hashchange"));
    await sleep(150);
    t.ok("[P0 stock] prior completed punish reset + Clause 4+1 (consec1=1) does not trigger 明日再注意即處置",
      !doc.querySelector("#alert-badges .alert-bdg.warn-dispose") &&
      !!doc.querySelector("#alert-badges .alert-bdg.notice"),
      doc.getElementById("alert-badges").innerHTML);

    // Switch to 7781 & 7782: active disposition with next punishment shows 接續處置 instead of countdown / 明日出關
    for (const code of ["7781", "7782"]) {
      window.location.hash = `#${code}`;
      window.dispatchEvent(new window.HashChangeEvent("hashchange"));
      await sleep(150);
      const bdg = doc.querySelector("#alert-badges .alert-bdg.punish");
      t.ok(`[P0 stock ${code}] active punish with next punish shows 接續處置 instead of countdown`,
        bdg && bdg.textContent.includes("接續處置") &&
        !/倒數|明日出關/.test(bdg.textContent),
        bdg && bdg.textContent);
    }

    // Switch to legacy 8888 (no R2/R3 fields)
    window.location.hash = "#8888";
    window.dispatchEvent(new window.HashChangeEvent("hashchange"));
    await sleep(150);
    t.ok("[P0 stock] legacy stock falls back to dashes for missing R2/R3 metrics without throwing",
      doc.querySelector('#kpis [data-group="credit"] .kpi:nth-child(2) .v').textContent === "—" &&
      doc.querySelector('#kpis [data-group="credit"] .kpi:nth-child(3) .v').textContent === "—" &&
      !doc.querySelector('#kpis [data-group="credit"] .lr-gauge') &&
      doc.querySelector('#kpis [data-group="holders"] .kpi:nth-child(3) .v').textContent === "—" &&
      doc.querySelector('#kpis [data-group="inst"] .kpi:nth-child(3) .n').textContent.includes("5日"));
    t.eq("[P0 stock] zero errors", errors, []);
  } finally {
    window.close();
  }
}

async function kpiTearSheetFlow(t) {
  const { JSDOM, VirtualConsole } = require("jsdom");
  const errors = [];
  const vc = new VirtualConsole();
  vc.on("jsdomError", e => errors.push(e.message));
  vc.on("error", (...a) => errors.push(a.join(" ")));

  // 1) <130% margin ratio promotion in Tier 1 & Tier 2 gauge + non-color warning badge + hash persistence
  const fx = fixture(80);
  const prev = fx.stock.daily[fx.stock.daily.length - 2];
  prev.marginRatio = 178.4;
  prev.marginQuota = 20000;
  prev.dayTradePct = 55.2;
  const last = fx.stock.daily[fx.stock.daily.length - 1];
  last.marginRatio = 124.6;
  last.marginBalance = 6240;
  last.marginQuota = 10000;
  last.dayTradePct = 68.4;
  last.dayTradeLots = 684;
  last.shortBalance = 1200;
  last.shortChange = 50;
  last.sblShortBalance = 4500;
  last.sblShortSell = 180;
  last.foreignHoldPct = 31.84;

  const dom = new JSDOM(buildHtml(fx), {
    runScripts: "dangerously", pretendToBeVisual: true, virtualConsole: vc, url: "http://localhost/stock.html"
  });
  const { window } = dom, doc = window.document;
  try {
    await sleep(900);
    const creditCol = doc.querySelector('#kpis [data-group="credit"]');
    const topWarn = creditCol.querySelector(".kpi-col-top .kpi-warn");
    const marginRow = creditCol.querySelector(".lr-list .kpi:nth-child(1)");
    const utilWarn = marginRow && marginRow.querySelector(".lr-sub .kpi-warn");
    t.ok("[kpi-sheet] <130% margin ratio highlights Col 3 with amber alert, alert-val, and non-color warning badge",
      creditCol.classList.contains("is-alert") &&
      creditCol.querySelector(".kpi-hero-val").classList.contains("alert-val") &&
      !creditCol.querySelector(".kpi-hero-val").classList.contains("neg") &&
      creditCol.querySelector(".kpi-hero-val").textContent === "124.6%" &&
      creditCol.querySelector(".kpi-hero-note").textContent.includes("融資維持率") &&
      topWarn && topWarn.textContent.includes("低於 130% 追繳線") &&
      !!topWarn.querySelector("svg[aria-hidden='true']"));
    t.ok("[kpi-sheet] >=50% margin utilization renders non-color warning badge inside 融資餘額 subline alongside <130% top badge",
      creditCol.querySelectorAll(".lr-list .kpi").length === 4 &&
      !creditCol.querySelector(".lr-list").textContent.includes("融資使用率") &&
      utilWarn && utilWarn.textContent.includes("使用率 62.4%") &&
      !!utilWarn.querySelector("svg[aria-hidden='true']") &&
      creditCol.querySelectorAll(".kpi-warn").length === 2);

    const kpiChart = window.echarts.getInstanceByDom(doc.getElementById("chart"));
    const tipHtml = kpiChart.getOption().tooltip[0].formatter([{ dataIndex: fx.stock.daily.length - 1 }]);
    t.ok("[kpi-sheet] chart tooltip surfaces daily 融資使用率 % when marginQuota > 0",
      tipHtml.includes("融資使用率") && tipHtml.includes("62.4%"), tipHtml);

    // Normal (>=130%) margin ratio and <50% margin utilization show clean 4-row Col 3 without warnings
    doc.getElementById("d-prev").click();
    const normCredit = doc.querySelector('#kpis [data-group="credit"]');
    t.ok("[kpi-sheet] >=130% margin ratio and <50% utilization omit 融資使用率 and .kpi-warn cleanly",
      !normCredit.classList.contains("is-alert") &&
      normCredit.querySelector(".kpi-hero-val").textContent === "178.4%" &&
      normCredit.querySelector(".kpi-hero-note").textContent.includes("融資維持率") &&
      normCredit.querySelectorAll(".lr-list .kpi").length === 4 &&
      !normCredit.textContent.includes("融資使用率") &&
      !normCredit.querySelector(".kpi-warn"));
    doc.getElementById("d-latest").click();

    t.ok("[kpi-sheet] credit detail rows omit duplicate 融資維持率 row (already in column hero)",
      !doc.querySelector('#kpis [data-group="credit"] .lr-list').textContent.includes("融資維持率"));

    // Collapsing details persists across stock hash switch
    doc.getElementById("kpi-toggle").click();
    window.location.hash = "#8888";
    window.dispatchEvent(new window.HashChangeEvent("hashchange"));
    await sleep(150);
    t.eq("[kpi-sheet] collapsed details persist across stock hash switch",
      [doc.getElementById("kpi-toggle").getAttribute("aria-expanded"), doc.getElementById("kpis").dataset.open],
      ["false", "false"]);
    t.ok("[kpi-sheet] sr-only h2 + 4 column h3 headings stay present when collapsed",
      !!doc.querySelector("#kpis > h2.sr-only") && doc.querySelectorAll("#kpis .kpi-group h3").length === 4);
    t.eq("[kpi-sheet] zero errors on desktop alert flow", errors, []);
  } finally {
    window.close();
  }

  // 2) Mobile (<=720px) defaults collapsed with no saved preference; saved preference overrides default
  const mobDom = new JSDOM(buildHtml(fx), {
    runScripts: "dangerously", pretendToBeVisual: true, url: "http://localhost/stock.html",
    beforeParse(win) {
      Object.defineProperty(win, "innerWidth", { value: 390, configurable: true });
    }
  });
  try {
    await sleep(900);
    const md = mobDom.window.document;
    t.eq("[kpi-sheet] mobile <=720px defaults details collapsed when no preference is stored",
      [md.getElementById("kpi-toggle").getAttribute("aria-expanded"), md.getElementById("kpis").dataset.open],
      ["false", "false"]);
    md.getElementById("kpi-toggle").click();
    t.eq("[kpi-sheet] mobile user can expand details and persist stock-kpi-open=true",
      [md.getElementById("kpi-toggle").getAttribute("aria-expanded"), md.getElementById("kpis").dataset.open,
       mobDom.window.localStorage.getItem("stock-kpi-open")],
      ["true", "true", "true"]);
  } finally {
    mobDom.window.close();
  }

  // 3) Saved localStorage preference ('false') respected on desktop on reload
  const savedDom = new JSDOM(
    buildHtml(fx, `<script>localStorage.setItem("stock-kpi-open", "false");</script>`),
    { runScripts: "dangerously", pretendToBeVisual: true, url: "http://localhost/stock.html" }
  );
  try {
    await sleep(900);
    const sd = savedDom.window.document;
    t.eq("[kpi-sheet] saved stock-kpi-open=false starts collapsed on desktop reload",
      [sd.getElementById("kpi-toggle").getAttribute("aria-expanded"), sd.getElementById("kpis").dataset.open],
      ["false", "false"]);
  } finally {
    savedDom.window.close();
  }
}

async function searchComboboxFlow(t) {
  const { JSDOM, VirtualConsole } = require("jsdom");
  const errors = [];
  const vc = new VirtualConsole();
  vc.on("jsdomError", e => errors.push(e.message));
  vc.on("error", (...a) => errors.push(a.join(" ")));

  const fx = fixture();
  const mkStock = (code, name) => ({ ...fx.other, code, name });
  const extraStocks = {
    [fx.stock.code]: fx.stock,
    "2204": mkStock("2204", "中華"),
    "2412": mkStock("2412", "中華電"),
    "7765": mkStock("7765", "中華資安")
  };
  const list = [
    { code: fx.stock.code, name: fx.stock.name, end: fx.stock.end, tracked: true },
    { code: "2204", name: "中華", end: fx.stock.end, tracked: false },
    { code: "2412", name: "中華電", end: fx.stock.end, tracked: false },
    { code: "7765", name: "中華資安", end: fx.stock.end, tracked: false }
  ];
  let html = read("stock.html");
  const STUB = `<script>
    HTMLCanvasElement.prototype.getContext = function(){
      const noop = function(){ return this; };
      return new Proxy({ measureText: t => ({ width: String(t).length * 6.6 }),
        canvas:{width:300,height:150} }, { get:(o,k)=> k in o ? o[k] : noop });
    };
    ['clientWidth','offsetWidth'].forEach(k=>Object.defineProperty(HTMLElement.prototype,k,{get(){return 1200;}}));
    ['clientHeight','offsetHeight'].forEach(k=>Object.defineProperty(HTMLElement.prototype,k,{get(){return 800;}}));
    HTMLElement.prototype.getBoundingClientRect = function(){ return {width:1200,height:800,top:0,left:0,right:1200,bottom:800,x:0,y:0}; };
  </script>`;
  html = html.replace("<title>", STUB + "<title>");
  html = inlinePage(html, {
    "data/stocks/index.js":
      `window.STOCK_LIST=${JSON.stringify(list)};` +
      `window.STOCK_MOPS={};` +
      `window.STOCK_DATA=${JSON.stringify(extraStocks)};`
  });

  const dom = new JSDOM(html, {
    runScripts: "dangerously", pretendToBeVisual: true, virtualConsole: vc,
    url: "http://localhost/stock.html"
  });
  const { window } = dom, doc = window.document;
  try {
    await sleep(900);
    const q = doc.getElementById("q"), qPop = doc.getElementById("q-pop");
    const scrolled = [];
    window.HTMLElement.prototype.scrollIntoView = function(opts) {
      scrolled.push({ id: this.id, code: this.dataset.code, opts });
    };

    // Simulate real browser behavior: blurring an edited input fires a synchronous `change` event.
    let edited = false;
    const origBlur = q.blur.bind(q);
    q.blur = function() {
      origBlur();
      if (edited) {
        edited = false;
        q.dispatchEvent(new window.Event("change", { bubbles: true }));
      }
    };
    const typeQuery = v => {
      q.focus();
      q.value = v;
      edited = true;
      q.dispatchEvent(new window.Event("input", { bubbles: true }));
    };

    // 1) Multi-match query ("中華") -> ArrowDown to 7765 中華資安 -> Enter (must NOT revert to 2204 on blur/change)
    typeQuery("中華");
    const opts = [...qPop.querySelectorAll(".search-opt")];
    t.eq("[combobox] typing 中華 opens 3 matches in order with role=combobox & option ids",
      [q.getAttribute("role"), q.getAttribute("aria-expanded"), opts.map(b => [b.id, b.dataset.code])],
      ["combobox", "true", [["q-opt-0", "2204"], ["q-opt-1", "2412"], ["q-opt-2", "7765"]]]);
    t.ok('[combobox] every .search-opt carries tabindex="-1" so Tab skips options in aria-activedescendant listbox',
      opts.length === 3 && opts.every(b => b.getAttribute("tabindex") === "-1"));

    q.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    q.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    q.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    t.eq("[combobox] 3x ArrowDown highlights 7765 (q-opt-2), sets aria-activedescendant, and scrolls into view",
      [q.getAttribute("aria-activedescendant"),
       qPop.querySelector('.search-opt[aria-selected="true"]').dataset.code,
       qPop.querySelector('.search-opt[aria-selected="true"]').getAttribute("tabindex"),
       scrolled[scrolled.length - 1]],
      ["q-opt-2", "7765", "-1", { id: "q-opt-2", code: "7765", opts: { block: "nearest" } }]);

    q.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await sleep(60);
    t.eq("[combobox] Enter picks highlighted 7765 and blur/change does NOT overwrite with 2204",
      [doc.getElementById("title").textContent, q.value, window.location.hash,
       qPop.hidden, q.getAttribute("aria-expanded"), q.hasAttribute("aria-activedescendant")],
      ["7765 中華資安", "7765 中華資安", "#7765", true, "false", false]);

    // 2) Mousedown on non-first option (2412 中華電) -> blur/change does NOT overwrite with 2204
    typeQuery("中華");
    const opt2412 = qPop.querySelector('.search-opt[data-code="2412"]');
    opt2412.dispatchEvent(new window.MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    await sleep(60);
    t.eq("[combobox] mousedown picks 2412 and blur/change does NOT overwrite with 2204",
      [doc.getElementById("title").textContent, q.value, window.location.hash],
      ["2412 中華電", "2412 中華電", "#2412"]);

    // 3) Escape closes popover; ArrowUp re-opens and wraps to last item (7765); ArrowDown wraps to first (2204)
    typeQuery("中華");
    q.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    t.eq("[combobox] Escape closes popover and clears aria-activedescendant",
      [qPop.hidden, q.getAttribute("aria-expanded"), q.hasAttribute("aria-activedescendant")],
      [true, "false", false]);

    q.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
    t.eq("[combobox] ArrowUp on closed popover re-opens matches and wraps to last option (7765)",
      [qPop.hidden, q.getAttribute("aria-activedescendant"),
       qPop.querySelector('.search-opt[aria-selected="true"]').dataset.code],
      [false, "q-opt-2", "7765"]);

    q.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    t.eq("[combobox] ArrowDown from last option wraps cleanly to first option (2204)",
      [q.getAttribute("aria-activedescendant"),
       qPop.querySelector('.search-opt[aria-selected="true"]').dataset.code],
      ["q-opt-0", "2204"]);

    // 4) IME composition guard: isComposing Enter / ArrowDown ignored
    q.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowDown", isComposing: true, bubbles: true }));
    q.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true }));
    const key229 = new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true });
    Object.defineProperty(key229, "keyCode", { value: 229 });
    q.dispatchEvent(key229);
    await sleep(40);
    t.eq("[combobox] IME isComposing/keyCode=229 keydowns neither move highlight nor submit",
      [qPop.hidden, q.getAttribute("aria-activedescendant"), doc.getElementById("title").textContent],
      [false, "q-opt-0", "2412 中華電"]);

    t.eq("[combobox] zero errors during combobox interaction", errors, []);
  } finally {
    window.close();
  }
}

async function mobileYAxisTickFlow(t) {
  const { JSDOM, VirtualConsole } = require("jsdom");
  const errors = [];
  const vc = new VirtualConsole();
  vc.on("jsdomError", e => errors.push(e.message));
  vc.on("error", (...a) => errors.push(a.join(" ")));

  const fx = fixture(80);
  // Shift prices into the 1,060–1,140 range where naive toFixed(1)+'k' collapses 1080 and 1120 into duplicate "1.1k".
  fx.stock.daily.forEach((r, i) => {
    const base = 1080 + (i % 7) * 8;
    r.open = base;
    r.close = base + 4;
    r.high = base + 8;
    r.low = base - 4;
  });

  const dom = new JSDOM(buildHtml(fx), {
    runScripts: "dangerously", pretendToBeVisual: true, virtualConsole: vc,
    url: "http://localhost/stock.html",
    beforeParse(win) {
      Object.defineProperty(win, "innerWidth", { value: 390, configurable: true });
    }
  });
  const { window } = dom, doc = window.document;
  try {
    await sleep(900);
    const chart = window.echarts.getInstanceByDom(doc.getElementById("chart"));
    const opt = chart.getOption();
    const kFmt = opt.yAxis[0].axisLabel.formatter;
    const volFmt = opt.yAxis[1].axisLabel.formatter;
    t.eq("[mobile yAxis] K-panel formatter distinguishes 1080 vs 1120 without duplicate 1.1k",
      [kFmt(1080), kFmt(1100), kFmt(1120)],
      ["1,080", "1,100", "1,120"]);
    t.ok("[mobile yAxis] K-panel ticks 1060..1140 are all distinct",
      new Set([1060, 1080, 1100, 1120, 1140].map(v => kFmt(v))).size === 5);
    t.eq("[mobile yAxis] non-K panel abbreviates 100-multiples cleanly without collapsing 1080 vs 1120",
      [volFmt(1080), volFmt(1100), volFmt(1120), volFmt(2000)],
      ["1,080", "1.1k", "1,120", "2k"]);
    t.eq("[mobile yAxis] zero errors", errors, []);
  } finally {
    window.close();
  }
}

async function liveKbarFlow(t) {
  const { JSDOM, VirtualConsole } = require("jsdom");
  const nextBizDay = iso => {
    const dt = new Date(iso + "T00:00:00Z");
    do { dt.setUTCDate(dt.getUTCDate() + 1); } while (dt.getUTCDay() === 0 || dt.getUTCDay() === 6);
    return dt.toISOString().slice(0, 10);
  };

  // 1. Live append (quote.date > baseStaticEnd), 15s in-place update, MA recalc,
  //    weekly merge, honest chip gaps, static KPI/broker preservation, zoom preservation,
  //    historical d-prev isolation, and stock-switch isolation.
  {
    const errors = [];
    const vc = new VirtualConsole();
    vc.on("jsdomError", e => errors.push(e.message));
    vc.on("error", (...a) => errors.push(a.join(" ")));
    vc.on("warn", (...a) => errors.push(a.join(" ")));

    const fx = fixture(80);
    const staticLast = fx.stock.daily[fx.stock.daily.length - 1];
    const liveDate = nextBizDay(staticLast.date);
    let pollTick = null;
    const quotesByCode = {
      "9999": {
        symbol: "9999.TW", price: staticLast.close + 15, prevClose: staticLast.close,
        change: 15, changePct: +(15 / staticLast.close * 100).toFixed(2),
        open: staticLast.close + 3, high: staticLast.close + 18, low: staticLast.close - 2,
        volumeLots: 4200, state: "regular", date: liveDate, timeText: "10:15"
      },
      "8888": null
    };

    const dom = new JSDOM(buildHtml(fx), {
      runScripts: "dangerously", pretendToBeVisual: true, virtualConsole: vc,
      url: "http://localhost/stock.html",
      beforeParse(win) {
        const origSetTimeout = win.setTimeout.bind(win);
        win.setTimeout = (fn, ms, ...args) => {
          if (ms === 15000) {
            pollTick = fn;
            return 999992;
          }
          return origSetTimeout(fn, ms, ...args);
        };
        win.fetch = async url => {
          const u = new URL(String(url), "http://localhost");
          if (u.pathname === "/api/tw-quote") {
            const code = u.searchParams.get("code");
            const q = quotesByCode[code];
            if (!q) return { ok: false, status: 502, json: async () => ({ error: "no quote" }) };
            return { ok: true, status: 200, json: async () => ({ code, exchange: "TWSE", quote: q }) };
          }
          return { ok: false, status: 404, json: async () => ({}) };
        };
      }
    });
    const { window } = dom, doc = window.document;
    try {
      await sleep(1000);
      const chart = window.echarts.getInstanceByDom(doc.getElementById("chart"));
      const seriesOf = name => chart.getOption().series.find(s => s.name === name);
      const kv = k => [...doc.querySelectorAll("#kpis .kpi")].find(x => x.querySelector(".k").textContent.startsWith(k)).querySelector(".v").textContent;

      let opt = chart.getOption();
      const liveIdx = fx.stock.daily.length;
      const q1 = quotesByCode["9999"];
      t.eq("[live stock] appends one live bar without mutating STOCK_DATA.daily",
        [seriesOf("日K").data.length, window.STOCK_DATA["9999"].daily.length, opt.xAxis[0].data[liveIdx]],
        [liveIdx + 1, liveIdx, liveDate]);
      t.eq("[live stock] live candle OHLC and volume match live quote",
        [seriesOf("日K").data[liveIdx], seriesOf("成交量").data[liveIdx].value],
        [[q1.open, q1.price, q1.low, q1.high], q1.volumeLots]);
      const expMa5 = +((fx.stock.daily.slice(-4).reduce((a, r) => a + r.close, 0) + q1.price) / 5).toFixed(2);
      const expMa20 = +((fx.stock.daily.slice(-19).reduce((a, r) => a + r.close, 0) + q1.price) / 20).toFixed(2);
      t.eq("[live stock] MA5 and MA20 tail recalculate with live close",
        [seriesOf("MA5").data[liveIdx], seriesOf("MA20").data[liveIdx]],
        [expMa5, expMa20]);
      t.eq("[live stock] MA legend reflects live recalculated MA5",
        opt.legend[0].formatter("MA5"),
        "MA5 " + expMa5.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }));

      // Enable PE panel too so we can verify valuation sub-panel stays '-' gap
      doc.querySelector('#panel-toggles button[data-pg="pe"]').click();
      await sleep(30);
      t.eq("[live stock] chip, margin, and PE chart panels stay honest '-' gaps on live-appended bar",
        [
          seriesOf("外資").data[liveIdx],
          seriesOf("投信").data[liveIdx],
          seriesOf("自營商").data[liveIdx],
          seriesOf("三大法人合計").data[liveIdx],
          seriesOf("主力買賣超").data[liveIdx],
          seriesOf("融資增減").data[liveIdx],
          seriesOf("融資餘額").data[liveIdx],
          seriesOf("融資維持率").data[liveIdx],
          seriesOf("本益比").data[liveIdx]
        ],
        ["-", "-", "-", "-", "-", "-", "-", "-", "-"]);
      doc.querySelector('#panel-toggles button[data-pg="pe"]').click();

      // Static KPIs (PE, 外資, 融資餘額) and 1-day broker table stay visible while price hero + 成交量 show live values
      t.ok("[live stock] price hero and 成交量 show live values while PE, 外資, 融資餘額, and 1-day brokers stay visible",
        doc.querySelector('#kpis [data-group="price"] .kpi-hero-val').textContent.includes(q1.price.toLocaleString("en-US")) &&
        kv("成交量") === "4,200 張" &&
        kv("本益比 (PE)").includes("倍") &&
        kv("外資") === ((staticLast.foreign > 0 ? "+" : "") + staticLast.foreign.toLocaleString("en-US")) &&
        kv("融資餘額") === staticLast.marginBalance.toLocaleString("en-US") + " 張" &&
        doc.querySelectorAll("#brokers .tbl:first-child tbody tr").length === 15);

      // Repeated 15s poll updates tail in-place and preserves custom user zoom
      doc.querySelector('#seg-range button[data-v="63"]').click();
      await sleep(40);
      chart.dispatchAction({ type: "dataZoom", startValue: 10, endValue: 30 });
      await sleep(30);
      quotesByCode["9999"] = {
        ...q1, price: staticLast.close + 25, change: 25, high: staticLast.close + 29,
        volumeLots: 6850, timeText: "10:30"
      };
      t.ok("[live stock] 15s poll timer scheduled during regular hours", typeof pollTick === "function");
      pollTick();
      await sleep(60);
      opt = chart.getOption();
      const q2 = quotesByCode["9999"];
      t.eq("[live stock] 15s poll updates tail in-place without duplicating bars",
        [seriesOf("日K").data.length, seriesOf("日K").data[liveIdx], seriesOf("成交量").data[liveIdx].value],
        [liveIdx + 1, [q2.open, q2.price, q2.low, q2.high], 6850]);
      const expMa5Tick2 = +((fx.stock.daily.slice(-4).reduce((a, r) => a + r.close, 0) + q2.price) / 5).toFixed(2);
      t.eq("[live stock] MA5 updates on 15s poll and custom zoom window is preserved",
        [seriesOf("MA5").data[liveIdx], opt.dataZoom[0].startValue, opt.dataZoom[0].endValue],
        [expMa5Tick2, 10, 30]);

      // Weekly K merges/appends live bar cleanly and updates weekly MA5 on live poll
      doc.querySelector('#seg-kperiod button[data-v="W"]').click();
      await sleep(40);
      const wk1 = chart.getOption();
      const wkLen = wk1.series[0].data.length;
      const wkTail1 = wk1.series[0].data[wkLen - 1];
      t.eq("[live stock] 週 K tail close reflects live quote", wkTail1[1], q2.price);
      quotesByCode["9999"] = {
        ...q2, price: staticLast.close + 32, change: 32, high: staticLast.close + 36,
        volumeLots: 8100, timeText: "10:45"
      };
      pollTick();
      await sleep(60);
      const wk2 = chart.getOption();
      const wkTail2 = wk2.series[0].data[wkLen - 1];
      t.eq("[live stock] 週 K updates tail OHLC in-place on live poll without duplicating weeks",
        [wk2.series[0].data.length, wkTail2[1], wkTail2[3]],
        [wkLen, quotesByCode["9999"].price, Math.max(wkTail1[3], quotesByCode["9999"].high)]);

      // Monthly K merges/updates tail month bar cleanly in-place on live poll without duplicating months
      doc.querySelector('#seg-kperiod button[data-v="M"]').click();
      await sleep(40);
      const mo1 = chart.getOption();
      const moLen = mo1.series[0].data.length;
      const moTail1 = mo1.series[0].data[moLen - 1];
      t.eq("[live stock] 月 K tail close reflects live quote", moTail1[1], quotesByCode["9999"].price);
      quotesByCode["9999"] = {
        ...quotesByCode["9999"], price: staticLast.close + 38, change: 38, high: staticLast.close + 41,
        volumeLots: 8900, timeText: "10:55"
      };
      pollTick();
      await sleep(60);
      const mo2 = chart.getOption();
      const moTail2 = mo2.series[0].data[moLen - 1];
      t.eq("[live stock] 月 K updates tail OHLC in-place on live poll without duplicating months",
        [mo2.series[0].data.length, moTail2[1], moTail2[3]],
        [moLen, quotesByCode["9999"].price, Math.max(moTail1[3], quotesByCode["9999"].high)]);

      doc.querySelector('#seg-kperiod button[data-v="D"]').click();
      await sleep(30);

      // Historical d-prev is never disrupted by live poll
      doc.getElementById("d-prev").click();
      await sleep(30);
      const pickedStaticDate = doc.getElementById("d-pick").value;
      const pickedStaticHero = doc.querySelector('#kpis [data-group="price"] .kpi-hero-val').textContent;
      quotesByCode["9999"] = {
        ...quotesByCode["9999"], price: staticLast.close + 40, change: 40, high: staticLast.close + 42, timeText: "11:00"
      };
      pollTick();
      await sleep(60);
      t.eq("[live stock] viewing d-prev keeps selected date and historical KPI price across live polls",
        [doc.getElementById("d-pick").value, doc.querySelector('#kpis [data-group="price"] .kpi-hero-val').textContent],
        [pickedStaticDate, pickedStaticHero]);

      // Switch to 8888 (no live quote): clean isolation, no leaked live bar from 9999
      const qEl = doc.getElementById("q");
      qEl.value = "8888";
      qEl.dispatchEvent(new window.Event("change"));
      await sleep(100);
      t.eq("[live stock] switching stocks isolates live bars cleanly",
        [doc.getElementById("title").textContent, seriesOf("日K").data.length,
         window.STOCK_DATA["9999"].daily.length, !doc.querySelector('#kpis .live-bdg')],
        ["8888 另一檔", fx.other.daily.length, fx.stock.daily.length, true]);
      t.eq("[live stock] append/weekly/switch flow zero errors", errors, []);
    } finally {
      window.close();
    }
  }

  // 2. Same-date regular update (in-place OHLCV, static chips preserved) vs explicit ?date=<baseStaticEnd>
  {
    const errors = [];
    const vc = new VirtualConsole();
    vc.on("jsdomError", e => errors.push(e.message));
    vc.on("error", (...a) => errors.push(a.join(" ")));

    const fx = fixture(80);
    const staticLast = fx.stock.daily[fx.stock.daily.length - 1];
    const sameQuote = {
      symbol: "9999.TW", price: staticLast.close + 12, prevClose: fx.stock.daily[fx.stock.daily.length - 2].close,
      change: 12, changePct: 2.4,
      open: staticLast.open + 1, high: staticLast.high + 15, low: staticLast.low - 1,
      volumeLots: 9500, state: "regular", date: staticLast.date, timeText: "11:20"
    };
    const dom = new JSDOM(buildHtml(fx), {
      runScripts: "dangerously", pretendToBeVisual: true, virtualConsole: vc,
      url: "http://localhost/stock.html",
      beforeParse(win) {
        const origSetTimeout = win.setTimeout.bind(win);
        win.setTimeout = (fn, ms, ...args) => (ms === 15000 ? 999993 : origSetTimeout(fn, ms, ...args));
        win.fetch = async url => {
          const u = new URL(String(url), "http://localhost");
          if (u.pathname === "/api/tw-quote") {
            return { ok: true, status: 200, json: async () => ({ code: "9999", exchange: "TWSE", quote: sameQuote }) };
          }
          return { ok: false, status: 404, json: async () => ({}) };
        };
      }
    });
    const { window } = dom, doc = window.document;
    try {
      await sleep(1000);
      const chart = window.echarts.getInstanceByDom(doc.getElementById("chart"));
      const seriesOf = name => chart.getOption().series.find(s => s.name === name);
      const tailIdx = fx.stock.daily.length - 1;
      t.eq("[live stock] same-date regular poll updates tail OHLCV in-place and preserves static chip values",
        [seriesOf("日K").data.length, seriesOf("日K").data[tailIdx],
         seriesOf("成交量").data[tailIdx].value, seriesOf("外資").data[tailIdx]],
        [fx.stock.daily.length, [sameQuote.open, sameQuote.price, sameQuote.low, sameQuote.high],
         9500, staticLast.foreign]);
      t.eq("[live stock] same-date regular zero errors", errors, []);
    } finally {
      window.close();
    }

    // Explicit ?date=<baseStaticEnd> pinned URL is NOT overridden by live append for nextBizDay
    const nextDate = nextBizDay(staticLast.date);
    const errorsPin = [];
    const vcPin = new VirtualConsole();
    vcPin.on("jsdomError", e => errorsPin.push(e.message));
    const domPin = new JSDOM(buildHtml(fx), {
      runScripts: "dangerously", pretendToBeVisual: true, virtualConsole: vcPin,
      url: `http://localhost/stock.html?date=${staticLast.date}#9999`,
      beforeParse(win) {
        const origSetTimeout = win.setTimeout.bind(win);
        win.setTimeout = (fn, ms, ...args) => (ms === 15000 ? 999994 : origSetTimeout(fn, ms, ...args));
        win.fetch = async url => {
          const u = new URL(String(url), "http://localhost");
          if (u.pathname === "/api/tw-quote") {
            return {
              ok: true, status: 200, json: async () => ({
                code: "9999", exchange: "TWSE",
                quote: {
                  symbol: "9999.TW", price: staticLast.close + 30, prevClose: staticLast.close,
                  change: 30, changePct: 6.0, open: staticLast.close + 5, high: staticLast.close + 35,
                  low: staticLast.close, volumeLots: 5000, state: "regular", date: nextDate, timeText: "10:00"
                }
              })
            };
          }
          return { ok: false, status: 404, json: async () => ({}) };
        };
      }
    });
    const { window: winPin } = domPin, docPin = winPin.document;
    try {
      await sleep(1000);
      t.eq("[live stock] explicit ?date=<baseStaticEnd> stays pinned to static date without live KPI override",
        [docPin.getElementById("d-pick").value,
         docPin.querySelector('#kpis [data-group="price"] .kpi-hero-val').textContent,
         !docPin.querySelector('#kpis .live-bdg')],
        [staticLast.date, staticLast.close.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }), true]);
      t.eq("[live stock] pinned ?date zero errors", errorsPin, []);
    } finally {
      winPin.close();
    }
  }

  // 3. Transient error resilience, initial-failure retry, pre-open wake & off-hours visibilitychange
  {
    const errors = [];
    const vc = new VirtualConsole();
    vc.on("jsdomError", e => errors.push(e.message));
    vc.on("error", (...a) => errors.push(a.join(" ")));

    const fx = fixture(80);
    const staticLast = fx.stock.daily[fx.stock.daily.length - 1];
    const liveDate = nextBizDay(staticLast.date);
    let nowMs = Date.parse(liveDate + "T02:00:00Z"); // 10:00 Asia/Taipei (weekday)
    let hiddenFlag = false;
    let poll15s = null;
    let retry30s = null;
    let wakeTimerMs = null;
    let fetchCount = 0;
    let mode = "fail502";

    const dom = new JSDOM(buildHtml(fx), {
      runScripts: "dangerously", pretendToBeVisual: true, virtualConsole: vc,
      url: "http://localhost/stock.html",
      beforeParse(win) {
        win.Date.now = () => nowMs;
        Object.defineProperty(win.document, "hidden", { configurable: true, get: () => hiddenFlag });
        const origSetTimeout = win.setTimeout.bind(win);
        const origClearTimeout = win.clearTimeout.bind(win);
        let nextId = 950000;
        const tracked = new Map();
        win.setTimeout = (fn, ms, ...args) => {
          if (ms === 15000) { const id = ++nextId; poll15s = fn; tracked.set(id, "15s"); return id; }
          if (ms === 30000) { const id = ++nextId; retry30s = fn; tracked.set(id, "30s"); return id; }
          if (ms > 60000) { const id = ++nextId; wakeTimerMs = ms; tracked.set(id, "wake"); return id; }
          return origSetTimeout(fn, ms, ...args);
        };
        win.clearTimeout = id => {
          const kind = tracked.get(id);
          if (kind === "15s") poll15s = null;
          else if (kind === "30s") retry30s = null;
          else if (kind === "wake") wakeTimerMs = null;
          if (kind) { tracked.delete(id); return; }
          return origClearTimeout(id);
        };
        win.fetch = async url => {
          const u = new URL(String(url), "http://localhost");
          if (u.pathname !== "/api/tw-quote") return { ok: false, status: 404, json: async () => ({}) };
          fetchCount++;
          if (mode === "fail502") return { ok: false, status: 502, json: async () => ({ error: "upstream" }) };
          if (mode === "neterr") throw new Error("network down");
          if (mode === "closedOld") {
            return {
              ok: true, status: 200,
              json: async () => ({
                code: "9999", exchange: "TWSE",
                quote: { symbol: "9999.TW", price: staticLast.close, prevClose: staticLast.close,
                  change: 0, changePct: 0, state: "closed", date: staticLast.date, timeText: "13:30" }
              })
            };
          }
          const px = mode === "reg2" ? staticLast.close + 18 : staticLast.close + 10;
          return {
            ok: true, status: 200,
            json: async () => ({
              code: "9999", exchange: "TWSE",
              quote: { symbol: "9999.TW", price: px, prevClose: staticLast.close,
                change: px - staticLast.close, changePct: 2.0,
                open: staticLast.close + 2, high: px + 2, low: staticLast.close,
                volumeLots: 3000, state: "regular", date: liveDate, timeText: mode === "reg2" ? "10:02" : "10:00" }
            })
          };
        };
      }
    });
    const { window } = dom, doc = window.document;
    try {
      await sleep(300);
      // Initial 502 during market hours schedules 30s retry
      t.ok("[live stock] initial 502 during market hours schedules 30s retry",
        typeof retry30s === "function" && poll15s === null);

      // Recovery on retry -> renders live quote and transitions to 15s polling
      mode = "reg1";
      retry30s();
      await sleep(60);
      t.ok("[live stock] 30s retry recovers live quote and starts 15s polling",
        typeof poll15s === "function" && retry30s === null &&
        doc.querySelector("#kpis .live-bdg")?.textContent.trim() === "盤中即時 10:00");

      // Transient network error during active polling does NOT kill 15s timer
      mode = "neterr";
      poll15s();
      await sleep(60);
      t.ok("[live stock] transient fetch error keeps 15s polling alive",
        typeof poll15s === "function" &&
        doc.querySelector("#kpis .live-bdg")?.textContent.trim() === "盤中即時 10:00");

      // Next poll succeeds and updates price
      mode = "reg2";
      poll15s();
      await sleep(60);
      t.ok("[live stock] polling updates quote after recovering from transient error",
        doc.querySelector("#kpis .live-bdg")?.textContent.trim() === "盤中即時 10:02");

      // Pre-open tab (08:55 Taipei) gets yesterday's closed quote -> schedules wake timer;
      // visibilitychange after 09:00 starts live polling
      nowMs = Date.parse(liveDate + "T00:55:00Z"); // 08:55 TPE
      mode = "closedOld";
      poll15s();
      await sleep(60);
      t.ok("[live stock] pre-open closed quote stops 15s timer and schedules 09:00 wake timer",
        poll15s === null && typeof wakeTimerMs === "number" && wakeTimerMs > 60000);

      // Off-hours visibilitychange (15:00 Taipei) does NOT poll
      nowMs = Date.parse(liveDate + "T07:00:00Z"); // 15:00 TPE
      const countBeforeOffHours = fetchCount;
      hiddenFlag = true;
      doc.dispatchEvent(new window.Event("visibilitychange"));
      hiddenFlag = false;
      doc.dispatchEvent(new window.Event("visibilitychange"));
      await sleep(50);
      t.eq("[live stock] off-hours visibilitychange does not fire fetch", fetchCount, countBeforeOffHours);

      // Back to 09:05 Taipei -> visibilitychange detects pre-open closed quote and resumes live polling
      nowMs = Date.parse(liveDate + "T01:05:00Z"); // 09:05 TPE
      mode = "reg1";
      hiddenFlag = true;
      doc.dispatchEvent(new window.Event("visibilitychange"));
      hiddenFlag = false;
      doc.dispatchEvent(new window.Event("visibilitychange"));
      await sleep(60);
      t.ok("[live stock] visibilitychange after 09:00 wakes pre-open tab and starts 15s polling",
        fetchCount === countBeforeOffHours + 1 && typeof poll15s === "function" &&
        doc.querySelector("#kpis .live-bdg")?.textContent.trim() === "盤中即時 10:00");
      t.eq("[live stock] error/pre-open/visibility flow zero errors", errors, []);
    } finally {
      window.close();
    }
  }
}
