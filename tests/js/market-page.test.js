/**
 * Browser-integration test for market.html (市場脈動) and tpex.html (櫃買指數):
 *   - all 6 market.html sub-tabs (#sectors, #heatmap, #movers, #credit, #flows, #disposal)
 *   - MARKET_PULSE rendering (sectors, heatmap, movers, disposal badges/countdowns)
 *   - #credit-table and #qfii-table PAGE=100 pagination and keyword search
 *   - #credit-chart dual y-axes and #taifex-chart ls mode
 *   - TWFWatchlist integration + XSS escaping + clear button
 *   - graceful fallback when window.MARKET_PULSE is absent or no data exists
 *   - standalone hidden tpex.html page (back-link, no active nav tab, 6 KPIs, 3-panel chart)
 */
"use strict";

const { read, inlinePage } = require("./page.js");
const sleep = ms => new Promise(r => setTimeout(r, ms));

function buildHtml(taiexJs, pulseJs = "", apiStub = "", screenerJs = "", page = "market.html") {
  let html = read(page);
  const STUB = `<script>
    HTMLCanvasElement.prototype.getContext = function(){
      const noop = function(){ return this; };
      return new Proxy({ measureText: t => ({ width: String(t).length * 6.6 }),
        canvas:{width:300,height:150} }, { get:(o,k)=> k in o ? o[k] : noop });
    };
    var vis = function(el){ for (var n=el;n&&n.nodeType===1;n=n.parentElement) if(n.hidden) return false; return true; };
    var CHARTS = new Set(["tpex-chart", "sectors-chart", "heatmap-chart", "credit-chart", "dealer-chart", "taifex-chart"]);
    var size = function(el){ return (CHARTS.has(el.id) && vis(el)) ? {w:1200,h:460} : {w:1200,h:40}; };
    ['clientWidth','offsetWidth'].forEach(k=>Object.defineProperty(HTMLElement.prototype,k,{get(){return size(this).w;}}));
    ['clientHeight','offsetHeight'].forEach(k=>Object.defineProperty(HTMLElement.prototype,k,{get(){return size(this).h;}}));
    HTMLElement.prototype.getBoundingClientRect = function(){ var s=size(this);
      return {width:s.w,height:s.h,top:0,left:0,right:s.w,bottom:s.h,x:0,y:0}; };
    Element.prototype.scrollIntoView = function(opts){ window.__scrolled = window.__scrolled || []; window.__scrolled.push({ id: this.id, opts }); };
  </script>`;
  html = html.replace("<title>", STUB + apiStub + "<title>");
  return inlinePage(html, {
    "data/taiex-daily.js": taiexJs,
    "data/market-pulse.js": pulseJs,
    "data/screener.js": screenerJs
  });
}

function sampleTaiex(n = 30) {
  const rows = [];
  for (let i = 0; i < n; i++) {
    const dt = new Date(Date.UTC(2026, 9, 1 + i));
    if (dt.getUTCDay() === 0 || dt.getUTCDay() === 6) continue;
    rows.push({
      date: dt.toISOString().slice(0, 10),
      open: 22000 + i * 10, high: 22100 + i * 10, low: 21950 + i * 10, close: 22050 + i * 10,
      turnoverYi: 3500 + i * 10,
      foreignNetYi: 15, trustNetYi: 5, dealerNetYi: 3,
      dealerPropNetYi: 5.5 + (i % 3), dealerHedgeNetYi: -2.5,
      marginBalanceYi: 3100 + i, marginRatio: 162, marginBalanceExEtfYi: 2900 + i, marginRatioExEtf: 163,
      marginLots: 8500000 + i * 1000, shortBalanceLots: 230000 + i * 500, shortChangeLots: 500,
      sblShortBalanceLots: 11200000 + i * 2000, sblShortSellLots: 380000,
      dayTradePct: 32.5 + (i % 4), tpexDayTradePct: 30.1 + (i % 3),
      foreignTxNetOI: -35000 + i * 100, trustTxNetOI: 18000 + i * 50, dealerTxNetOI: -4000,
      foreignTxLongOI: 41000 + i * 10, foreignTxShortOI: 76000 - i * 90,
      trustTxLongOI: 28000, trustTxShortOI: 10000 - i * 50,
      dealerTxLongOI: 8000, dealerTxShortOI: 12000,
      tpexOpen: 250 + i * 0.3, tpexHigh: 252 + i * 0.3, tpexLow: 249 + i * 0.3, tpexClose: 251 + i * 0.3,
      tpexTurnoverYi: 920 + i * 5, tpexForeignNetYi: 18.2, tpexTrustNetYi: 4.1, tpexDealerNetYi: -1.3,
      tpexMarginBalanceYi: 820 + i
    });
  }
  const meta = { generatedAt: "2026-10-30T20:00:00", start: rows[0].date, end: rows[rows.length - 1].date, tradingDays: rows.length };
  return `window.TAIEX_META=${JSON.stringify(meta)};\nwindow.TAIEX_DATA=${JSON.stringify(rows)};\n`;
}

function samplePulse(dateStr, count = 130) {
  const credit = Array.from({ length: count }, (_, i) => ({
    code: String(2000 + i),
    name: i === 0 ? '<img src=x onerror="window.PULSE_XSS=1">台積測試' : `信用股${i}`,
    otc: i % 3 === 0 ? 1 : 0,
    close: 50 + i * 0.5,
    chgPct: (i % 7) - 3,
    shortMarginRatio: +(25 - i * 0.1).toFixed(2),
    marginUtilPct: +(65 - i * 0.2).toFixed(2),
    marginBalance: 5000 - i * 10,
    shortBalance: 800 - i * 2,
    sblBal: 3000 - i * 5,
    dayTradePct: +(42 - i * 0.15).toFixed(2)
  }));
  const qfii = Array.from({ length: count }, (_, i) => ({
    code: String(3000 + i),
    name: `外資股${i}`,
    otc: i % 4 === 0 ? 1 : 0,
    sector: i % 2 === 0 ? "半導體業" : "航運業",
    close: 80 + i * 0.4,
    chgPct: (i % 5) - 2,
    holdPct: +(85 - i * 0.3).toFixed(2),
    limitPct: 100,
    foreign: 1500 - i * 12
  }));
  return {
    generatedAt: "2026-10-30T20:15:00",
    date: dateStr,
    disposal: {
      warnTomorrow: [
        { code: "2000", name: "警戒股A", otc: 0, close: 102, chgPct: 4.5, consec: 2, n10: 5, n30: 7, triggers: ["連3", "10日6次"], near: [{ rule: "連3（第1款）", current: 2, target: 3 }] }
      ],
      activePunish: [
        { code: "2001", name: "出關股B", otc: 1, interval: 20, start: "2026-10-20", end: "2026-11-03", daysLeft: 2, preCollect: true, fullDelivery: false, measure: "20分盤預收款券" },
        { code: "2002", name: "今日滿C", otc: 0, interval: 5, start: "2026-10-16", end: "2026-10-30", daysLeft: 0, preCollect: false, fullDelivery: true, measure: "5分盤變更交易" },
        { code: "2009", name: "接續股E", otc: 0, interval: 5, start: "2026-10-20", end: "2026-10-31", daysLeft: 1, hasNextPunish: true, preCollect: false, fullDelivery: false, measure: "接續再處置" }
      ],
      upcomingPunish: [
        { code: "2003", name: "明日始D", otc: 0, interval: 5, start: "2026-11-02", end: "2026-11-13", startsIn: 1, daysLeft: null, preCollect: false, fullDelivery: false, measure: "明日開始處置" }
      ],
      fullDelivery: [
        { code: "2002", name: "今日滿C", otc: 0, close: 18.5, chgPct: -3.2, interval: 5 }
      ]
    },
    breadth: {
      total: 1850, up: 980, down: 760, flat: 110, limitUp: 28, limitDown: 4, medianPct: 0.35,
      bins: [
        { label: "<-9%", count: 6 }, { label: "-9~-6%", count: 24 }, { label: "-6~-3%", count: 95 },
        { label: "-3~0%", count: 635 }, { label: "0%", count: 110 }, { label: "0~3%", count: 720 },
        { label: "3~6%", count: 180 }, { label: "6~9%", count: 48 }, { label: ">9%", count: 32 }
      ],
      twse: { total: 1010, up: 560, down: 390, flat: 60, limitUp: 16, limitDown: 2, medianPct: 0.45 },
      tpex: { total: 840, up: 420, down: 370, flat: 50, limitUp: 12, limitDown: 2, medianPct: 0.2 }
    },
    sectors: [
      { sector: "半導體業", count: 160, avgChgPct: 1.85, capWeightedChgPct: 2.35, turnoverYi: 1500.5, foreignNetYi: 120.4, trustNetYi: 18.2, dealerNetYi: -4.1, upCount: 115, downCount: 40, codes: ["2000", "3000"] },
      { sector: "航運業", count: 45, avgChgPct: -0.65, capWeightedChgPct: -0.80, turnoverYi: 420.2, foreignNetYi: -15.3, trustNetYi: 2.1, dealerNetYi: 1.2, upCount: 14, downCount: 28, codes: ["3001"] }
    ],
    movers: {
      gainers: [
        { code: "2000", name: "飆漲股", otc: 0, sector: "半導體業", close: 102, chgPct: 9.89, turnoverYi: 45.2, turnoverRate: 6.5, ampPct: 9.5, newHigh: 250 },
        { code: "2001", name: "上櫃強", otc: 1, sector: "航運業", close: 55, chgPct: 7.5, turnoverYi: 18.0, turnoverRate: 4.1, ampPct: 8.2, newHigh: 60 }
      ],
      losers: [
        { code: "2002", name: "重挫股", otc: 0, sector: "航運業", close: 18.5, chgPct: -8.2, turnoverYi: 9.5, turnoverRate: 3.1, ampPct: 8.5, newHigh: null },
        { code: "2004", name: "小跌股", otc: 0, sector: "航運業", close: 22.0, chgPct: -3.5, turnoverYi: 6.2, turnoverRate: 1.4, ampPct: 4.1, newHigh: null }
      ],
      turnoverRate: [
        { code: "2005", name: "小週轉", otc: 0, sector: "半導體業", close: 30, chgPct: 2.1, turnoverYi: 12.0, turnoverRate: 4.2, ampPct: 3.8, newHigh: null },
        { code: "2000", name: "飆漲股", otc: 0, sector: "半導體業", close: 102, chgPct: 9.89, turnoverYi: 45.2, turnoverRate: 6.5, ampPct: 9.5, newHigh: 250 }
      ],
      amplitude: [
        { code: "2006", name: "低振幅", otc: 0, sector: "航運業", close: 40, chgPct: 1.0, turnoverYi: 8.0, turnoverRate: 2.0, ampPct: 5.1, newHigh: null },
        { code: "2000", name: "飆漲股", otc: 0, sector: "半導體業", close: 102, chgPct: 9.89, turnoverYi: 45.2, turnoverRate: 6.5, ampPct: 9.5, newHigh: 250 }
      ],
      newHigh250: [{ code: "2000", name: "飆漲股", otc: 0, sector: "半導體業", close: 102, chgPct: 9.89, turnoverYi: 45.2, turnoverRate: 6.5, ampPct: 9.5, newHigh: 250 }],
      newHigh60: [{ code: "2001", name: "上櫃強", otc: 1, sector: "航運業", close: 55, chgPct: 7.5, turnoverYi: 18.0, turnoverRate: 4.1, ampPct: 8.2, newHigh: 60 }],
      newHigh20: [{ code: "2001", name: "上櫃強", otc: 1, sector: "航運業", close: 55, chgPct: 7.5, turnoverYi: 18.0, turnoverRate: 4.1, ampPct: 8.2, newHigh: 60 }]
    },
    credit,
    qfii
  };
}

module.exports = {
  name: "market.html (市場脈動) — sub-tabs, charts, pagination & watchlist",

  needs() {
    try { require.resolve("jsdom"); require.resolve("echarts/dist/echarts.min.js"); }
    catch { return "jsdom/echarts not installed — run: npm install"; }
    return null;
  },

  async run(t) {
    const { JSDOM, VirtualConsole } = require("jsdom");
    const taiexJs = sampleTaiex();
    const pulse = samplePulse("2026-10-30", 130);
    const pulseJs = `window.MARKET_PULSE=${JSON.stringify(pulse)};\n`;

    const apiStub = `<script>
      window.fetch = async url => {
        const u = String(url);
        if (u.endsWith("api/config")) return { ok: true, status: 200, json: async () => ({ accounts: true, googleClientId: "cid" }) };
        if (u.endsWith("api/me")) return {
          ok: true, status: 200,
          json: async () => ({
            user: { name: "Alice", email: "a@x" },
            favourites: ["2000", "2001"],
            groups: [
              { name: '<img src=x onerror="window.WL_IMG=1">主力自選', codes: ["2000", "2001"], color: "red" },
              { name: "空組", codes: ["9999"], color: "teal" }
            ]
          })
        };
        return { ok: false, status: 404, json: async () => ({}) };
      };
    </script>`;

    // ── 1. Unknown/legacy hash falls back cleanly to #heatmap ─────────────
    {
      const vc = new VirtualConsole();
      const errors = [];
      vc.on("jsdomError", e => errors.push(e.message));
      const dom = new JSDOM(buildHtml(taiexJs, pulseJs), {
        runScripts: "dangerously", pretendToBeVisual: true, virtualConsole: vc,
        url: "http://localhost/market.html#tpex"
      });
      try {
        await sleep(600);
        const doc = dom.window.document;
        t.eq("[legacy #tpex] falls back cleanly to #heatmap tab with no #tpex or duplicate breadth panel",
          [doc.getElementById("tab-heatmap").getAttribute("aria-selected"),
           doc.getElementById("panel-heatmap").hidden,
           !doc.getElementById("tab-tpex"),
           !doc.getElementById("breadth-wrap")],
          ["true", false, true, true]);
        t.eq("[legacy #tpex] zero errors", errors, []);
      } finally { dom.window.close(); }
    }

    // ── 2. Full MARKET_PULSE + all 6 sub-tabs + charts + pagination + watchlist ─
    {
      const vc = new VirtualConsole();
      const errors = [];
      vc.on("jsdomError", e => errors.push(e.message));
      vc.on("error", (...a) => errors.push(a.join(" ")));
      const screenerMock = {
        date: "2026-10-30",
        cols: ["code", "name", "otc", "sector", "close", "chgPct", "ret5", "ret20", "volume", "avgVol20", "cap", "f1", "t1", "dayTradePct"],
        rows: [
          ["2000", "飆漲股", 0, "半導體業", 102, 9.89, 14.2, 22.5, 44300, 15000, 1200, 3200, 500, 42.1],
          ["3000", "外資股0", 1, "半導體業", 80, -1.2, -3.5, 5.0, 5000, 6000, 350, -400, 120, 18.5],
          ["3001", "外資股1", 0, "航運業", 80.4, -0.8, 1.2, -4.1, 6000, 5500, 500, -150, 80, 22.0]
        ]
      };
      const dom = new JSDOM(buildHtml(taiexJs, pulseJs, apiStub, `window.SCREENER=${JSON.stringify(screenerMock)};`), {
        runScripts: "dangerously", pretendToBeVisual: true, virtualConsole: vc,
        url: "http://localhost/market.html"
      });
      const { window } = dom, doc = window.document;
      const chartOf = id => window.echarts && window.echarts.getInstanceByDom(doc.getElementById(id));
      try {
        await sleep(800);
        t.ok("app revealed, error and pulse-notice hidden",
          !doc.getElementById("app").hidden && doc.getElementById("error").hidden && doc.getElementById("pulse-notice").hidden);
        t.ok("market.html footer populates #data-dates with pulse & series dates",
          !doc.getElementById("data-dates").hidden &&
          doc.getElementById("data-dates").textContent.includes("盤後脈動 2026/10/30") &&
          doc.getElementById("data-dates").textContent.includes("大盤序列"));

        // Default & first tab is #heatmap (TPEx lives on standalone tpex.html)
        const tabIds = [...doc.querySelectorAll("#subtabs .subtab")].map(b => b.dataset.tab);
        t.eq("market.html defaults to #heatmap as first of 6 sub-tabs and omits #tab-tpex",
          [tabIds[0], tabIds.length,
           doc.getElementById("tab-heatmap").getAttribute("aria-selected"),
           !doc.getElementById("panel-heatmap").hidden,
           !doc.getElementById("tab-tpex"),
           !doc.getElementById("breadth-wrap")],
          ["heatmap", 6, "true", true, true, true]);

        // #heatmap tab (initial): TradingView-style 3-level treemap (root -> category header -> stocks) with roam/zoom
        const hmC = chartOf("heatmap-chart");
        const hmSeries = hmC && hmC.getOption().series[0];
        t.ok("#heatmap renders legend, roam=true, and 3-level treemap without top KPI banner, market filter, or equal-size option",
          !doc.getElementById("panel-heatmap").hidden &&
          !doc.getElementById("heatmap-kpis") &&
          !doc.getElementById("seg-heat-mkt") &&
          !doc.querySelector('#seg-heat-size [data-v="equal"]') &&
          doc.querySelectorAll("#heat-legend .heat-scale span").length === 7 &&
          !!hmSeries && hmSeries.type === "treemap" &&
          hmSeries.roam === true &&
          hmSeries.levels.length === 3 &&
          hmSeries.levels[1].upperLabel.show === true &&
          hmSeries.data.length === 2);
        doc.getElementById("btn-heat-zoom-in").click();
        doc.getElementById("btn-heat-zoom-out").click();
        doc.querySelector('#seg-heat-color [data-v="volRatio"]').click();
        t.ok("#heatmap switching color metric to volRatio updates legend & chart",
          doc.getElementById("heat-legend").textContent.includes("量比"));
        doc.querySelector('#seg-heat-color [data-v="chgPct"]').click();
        const headerFor = v => {
          doc.querySelector(`#seg-heat-color [data-v="${v}"]`).click();
          return chartOf("heatmap-chart").getOption().series[0].data.find(d => d.name === "半導體業").metricTxt;
        };
        t.eq("#heatmap sector header follows the selected metric (mean of its stocks)",
          ["ret5", "ret20", "volRatio", "chgPct"].map(headerFor), ["+5.35%", "+13.75%", "1.89x", "+1.85%"]);
        const hs = doc.getElementById("heat-sector");
        hs.value = "航運業";
        hs.dispatchEvent(new window.Event("change", { bubbles: true }));
        t.eq("#heatmap sector selector zooms to chosen sector and reveals back button",
          [chartOf("heatmap-chart").getOption().series[0].data.map(d => d.name), doc.getElementById("btn-heat-back").hidden],
          [["航運業"], false]);
        doc.getElementById("btn-heat-back").click();
        t.eq("#heatmap back button returns to all sectors",
          [hs.value, doc.getElementById("btn-heat-back").hidden, chartOf("heatmap-chart").getOption().series[0].data.length],
          ["all", true, 2]);

        // Unreadably small stocks fold into one tile per sector; opening the sector shows them all
        const heatEl = doc.getElementById("heatmap-chart");
        const semi = () => chartOf("heatmap-chart").getOption().series[0].data.find(d => d.name === "半導體業").children;
        const setSize = (w, h) => {
          Object.defineProperty(heatEl, "clientWidth", { value: w, configurable: true });
          Object.defineProperty(heatEl, "clientHeight", { value: h, configurable: true });
        };
        const oldSize = [heatEl.clientWidth, heatEl.clientHeight];
        const semiCodes = window.MARKET_PULSE.sectors[0].codes, codesBefore = [...semiCodes];
        const redraw = () => doc.querySelector('#seg-heat-size [data-v="cap"]').click();
        semiCodes.splice(0, semiCodes.length, ...window.SCREENER.rows.map(r => String(r[0])));
        setSize(4000, 4000);
        doc.querySelector('#seg-heat-size [data-v="value"]').click();
        redraw();
        const everyStock = semi().length;
        setSize(40, 40);
        doc.querySelector('#seg-heat-size [data-v="value"]').click();
        redraw();
        const folded = semi();
        const foldTile = folded[folded.length - 1];
        t.ok("#heatmap folds tiny stocks into one 其他 tile that accounts for every hidden stock",
          everyStock > 2 && folded.length < everyStock &&
          folded.length - 1 + foldTile.foldedCount === everyStock &&
          foldTile.value <= folded[0].value && !foldTile.code,
          `${everyStock} stocks -> ${folded.length} tiles, ${foldTile.name}`);
        hs.value = "半導體業";
        hs.dispatchEvent(new window.Event("change", { bubbles: true }));
        t.eq("#heatmap single-sector view never folds", semi().length, everyStock);
        semiCodes.splice(0, semiCodes.length, ...codesBefore);
        setSize(...oldSize);
        doc.getElementById("btn-heat-back").click();

        // #sectors tab
        doc.getElementById("tab-sectors").click();
        await sleep(50);
        t.eq("#sectors renders 2 official sectors and horizontal bar chart",
          [doc.querySelectorAll("#sectors-table tbody tr").length, !!chartOf("sectors-chart")],
          [2, true]);
        t.ok("#sectors metric bar omits 成交金額 (turnoverYi) and offers 今日/5 日/20 日 period buttons",
          !doc.querySelector('#seg-sector-metric [data-v="turnoverYi"]') &&
          [...doc.querySelectorAll("#seg-sector-period button")].map(b => `${b.dataset.v}:${b.textContent.trim()}`).join(",") === "1:今日,5:5 日,20:20 日");
        doc.querySelector('#seg-sector-period [data-v="5"]').click();
        t.ok("#sectors 5D period updates chart and table headers from constituent ret5",
          chartOf("sectors-chart").getOption().series[0].data.length === 2 &&
          doc.querySelector("#sectors-table thead").textContent.includes("5 日平均漲跌 %"));
        doc.querySelector('#seg-sector-period [data-v="1"]').click();
        doc.querySelector('#seg-sector-metric [data-v="foreignNetYi"]').click();
        t.ok("#sectors switching metric re-renders chart",
          chartOf("sectors-chart").getOption().series[0].data.some(d => Math.abs(d.value - 120.4) < 0.01));

        // Clicking a sector row expands constituent stocks inline directly underneath that row
        const semiRow = doc.querySelector('#sectors-table tbody tr[data-sector="半導體業"]');
        t.ok("#sector-detail starts absent until a sector is clicked", !doc.getElementById("sector-detail"));
        semiRow.querySelector(".sector-btn").click();
        const expandedSemi = doc.querySelector('#sectors-table tbody tr[data-sector="半導體業"]');
        const inlineRow = expandedSemi && expandedSemi.nextElementSibling;
        t.ok("#sector-detail expands inline directly below the clicked sector row with constituent stocks",
          !!inlineRow && inlineRow.classList.contains("sector-expand-row") &&
          !!inlineRow.querySelector("#sector-detail") &&
          doc.getElementById("sector-detail-title").textContent.includes("半導體業") &&
          doc.querySelectorAll("#sector-stocks-table tbody tr").length === 2 &&
          doc.getElementById("sector-stocks-table").textContent.includes("飆漲股") &&
          doc.getElementById("sector-stocks-table").textContent.includes("外資股0") &&
          doc.getElementById("sector-screener-link").getAttribute("href") === "screener.html#sector=" + encodeURIComponent("半導體業"));
        const secQ = doc.getElementById("sector-stocks-q");
        secQ.value = "3000";
        secQ.dispatchEvent(new window.Event("input", { bubbles: true }));
        t.eq("#sector-stocks-q filters inline constituent stocks without collapsing",
          doc.querySelectorAll("#sector-stocks-table tbody tr").length, 1);
        doc.getElementById("sector-detail-close").click();
        t.ok("#sector-detail-close collapses the inline constituent stocks row",
          !doc.getElementById("sector-detail") && !doc.querySelector("#sectors-table tr.sector-expand-row"));

        // #movers tab
        doc.getElementById("tab-movers").click();
        await sleep(50);
        t.eq("#movers gainers shows 2 rows", doc.querySelectorAll("#movers-table tbody tr").length, 2);
        doc.querySelector('#seg-mover-mkt [data-v="tpex"]').click();
        t.eq("#movers tpex filter keeps only OTC stock", doc.querySelectorAll("#movers-table tbody tr").length, 1);
        doc.querySelector('#seg-mover-mkt [data-v="all"]').click();
        doc.querySelector('#seg-mover-kind [data-v="newHigh250"]').click();
        t.ok("#movers newHigh250 renders 250日高 badge",
          doc.querySelector("#movers-table tbody").textContent.includes("250日高"));
        // Regression: #seg-mover-kind resets default sort key/dir per mover category
        const moverSort = () => {
          const th = doc.querySelector("#movers-table th[aria-sort]");
          return th ? [th.dataset.sort, th.getAttribute("aria-sort")] : null;
        };
        const moverCodes = () => [...doc.querySelectorAll("#movers-table tbody .code")].map(x => x.textContent);
        doc.querySelector('#seg-mover-kind [data-v="losers"]').click();
        t.eq("#movers losers sorts chgPct ascending",
          [moverSort(), moverCodes()], [["chgPct", "ascending"], ["2002", "2004"]]);
        doc.querySelector('#seg-mover-kind [data-v="turnoverRate"]').click();
        t.eq("#movers turnoverRate sorts turnoverRate descending",
          [moverSort(), moverCodes()], [["turnoverRate", "descending"], ["2000", "2005"]]);
        doc.querySelector('#seg-mover-kind [data-v="amplitude"]').click();
        t.eq("#movers amplitude sorts ampPct descending",
          [moverSort(), moverCodes()], [["ampPct", "descending"], ["2000", "2006"]]);
        doc.querySelector('#seg-mover-kind [data-v="gainers"]').click();
        t.eq("#movers gainers resets to chgPct descending",
          [moverSort(), moverCodes()], [["chgPct", "descending"], ["2000", "2001"]]);

        // #credit tab: 4 unique KPIs + 2-panel dual y-axis chart + PAGE=100 pagination + keyword search + XSS check
        doc.getElementById("tab-credit").click();
        await sleep(80);
        t.eq("#credit renders 4 streamlined KPIs (no duplicate margin lots card)",
          doc.querySelectorAll("#credit-kpis .kpi").length, 4);
        const creditC = chartOf("credit-chart");
        const creditOpt = creditC.getOption();
        t.ok("#credit-chart has 2 panels with dual left/right y-axes on panel 0 (3 yAxes total)",
          creditOpt.grid.length === 2 && creditOpt.yAxis.length === 3 &&
          creditOpt.yAxis[0].position === "left" && creditOpt.yAxis[1].position === "right");
        t.ok("#credit-table escapes XSS in stock name",
          !doc.querySelector("#credit-table img") && !window.PULSE_XSS);
        t.eq("#credit-table paginates at PAGE=100 and reveals #credit-more",
          [doc.querySelectorAll("#credit-table tbody tr").length, doc.getElementById("credit-more").hidden],
          [100, false]);
        doc.getElementById("credit-more").click();
        t.eq("#credit-more expands to all 130 rows and hides button",
          [doc.querySelectorAll("#credit-table tbody tr").length, doc.getElementById("credit-more").hidden],
          [130, true]);
        const creditQ = doc.getElementById("credit-q");
        creditQ.value = "2005";
        creditQ.dispatchEvent(new window.Event("input", { bubbles: true }));
        t.eq("#credit-q filters rows by code", doc.querySelectorAll("#credit-table tbody tr").length, 1);
        creditQ.value = "";
        creditQ.dispatchEvent(new window.Event("input", { bubbles: true }));

        // #flows tab: streamlined dealer split + taifex net/ls comparison charts (no duplicate KPI strip) + #qfii-table
        doc.getElementById("tab-flows").click();
        await sleep(80);
        const dealerC = chartOf("dealer-chart"), taifexC = chartOf("taifex-chart");
        t.ok("#flows omits duplicate KPI strip and renders inline chart hints",
          !doc.getElementById("flows-kpis") &&
          doc.getElementById("dealer-hint").textContent.includes("自行") &&
          doc.getElementById("taifex-hint").textContent.includes("外資"));
        t.ok("#dealer-chart initialized and #taifex-chart defaults to net (3 series, hint hidden)",
          !!dealerC && dealerC.getOption().grid.length === 2 &&
          !!taifexC && taifexC.getOption().series.length === 3 &&
          doc.getElementById("taifex-ls-hint").hidden);
        doc.querySelector('#seg-fut-view [data-v="ls"]').click();
        t.ok("#taifex-chart ls mode renders 6 long/short series and unhides #taifex-ls-hint",
          taifexC.getOption().series.length === 6 && !doc.getElementById("taifex-ls-hint").hidden);

        t.eq("#qfii-table paginates at PAGE=100 and reveals #qfii-more",
          [doc.querySelectorAll("#qfii-table tbody tr").length, doc.getElementById("qfii-more").hidden],
          [100, false]);
        doc.getElementById("qfii-more").click();
        t.eq("#qfii-more expands to all 130 rows", doc.querySelectorAll("#qfii-table tbody tr").length, 130);
        const qfiiQ = doc.getElementById("qfii-q");
        qfiiQ.value = "3010";
        qfiiQ.dispatchEvent(new window.Event("input", { bubbles: true }));
        t.eq("#qfii-q filters rows by code", doc.querySelectorAll("#qfii-table tbody tr").length, 1);
        qfiiQ.value = "";
        qfiiQ.dispatchEvent(new window.Event("input", { bubbles: true }));

        // #disposal tab: warnTomorrow, activePunish (both 處置中 AND 即將出關), fullDelivery
        doc.getElementById("tab-disposal").click();
        await sleep(50);
        const activeHtml = doc.getElementById("disposal-active-table").innerHTML;
        const dispKpis = [...doc.querySelectorAll("#disposal-kpis .kpi")];
        const exitKpi = dispKpis.find(k => k.querySelector(".k").textContent.includes("即將出關"));
        const row2009 = [...doc.querySelectorAll("#disposal-active-table tbody tr")].find(tr => tr.textContent.includes("2009"));
        t.ok("#disposal renders warnTomorrow, activePunish with both 處置中 & 即將出關, 預收款券, 明日出關, and fullDelivery",
          doc.getElementById("disposal-warn-table").textContent.includes("明日注意處置 · 連3") &&
          activeHtml.includes("處置中") &&
          activeHtml.includes("即將出關 · 剩2日") &&
          activeHtml.includes("預收款券") &&
          activeHtml.includes("今日期滿·明日出關") &&
          doc.getElementById("disposal-altered-table").textContent.includes("全額交割 / 變更交易"));
        t.ok("[N1] #disposal excludes hasNextPunish=true (2009) from exitSoonCount and renders 接續處置",
          exitKpi && exitKpi.querySelector(".v").textContent.trim() === "2 檔" &&
          row2009 && row2009.textContent.includes("接續處置") &&
          !/即將出關|明日出關/.test(row2009.textContent),
          `${exitKpi && exitKpi.textContent} | ${row2009 && row2009.textContent}`);

        // TWFWatchlist integration + XSS escaping + inline 清除自選篩選
        const wlBar = doc.getElementById("wl-bar");
        t.ok("[watchlist] #wl-bar visible and escapes XSS in group name",
          !wlBar.hidden && !wlBar.querySelector("img") && !window.WL_IMG);
        const mainGroup = [...wlBar.querySelectorAll(".wl-chip")].find(b => b.dataset.wlFilter !== "__all__" && b.textContent.includes("主力自選"));
        mainGroup.click();
        await sleep(20);
        t.eq("[watchlist] filtering by 主力自選 (2000, 2001) filters warn & active disposal tables",
          [doc.querySelectorAll("#disposal-warn-table tbody tr").length,
           doc.querySelectorAll("#disposal-active-table tbody tr").length,
           doc.querySelectorAll("#disposal-altered-table tbody tr .empty-cell").length],
          [1, 1, 1]);

        const emptyGroup = [...wlBar.querySelectorAll(".wl-chip")].find(b => b.dataset.wlFilter === "空組");
        emptyGroup.click();
        doc.getElementById("tab-disposal").click();
        await sleep(40);
        const clearBtn = doc.querySelector("#disposal-warn-table .wl-clear-btn");
        t.ok("[watchlist] empty filtered table renders inline 清除自選篩選 button",
          clearBtn && clearBtn.textContent.includes("清除自選篩選"));
        clearBtn.click();
        await sleep(20);
        t.eq("[watchlist] clicking 清除自選篩選 clears filter and restores rows",
          [doc.querySelectorAll("#disposal-active-table tbody tr").length,
           emptyGroup.getAttribute("aria-pressed")],
          [4, "false"]);

        // Keyboard navigation across subtabs (Home -> heatmap, End -> disposal)
        doc.getElementById("tab-heatmap").focus();
        doc.getElementById("subtabs").dispatchEvent(new window.KeyboardEvent("keydown", { key: "End", bubbles: true }));
        t.eq("[keyboard] End key jumps to #disposal subtab",
          doc.getElementById("tab-disposal").getAttribute("aria-selected"), "true");
        doc.getElementById("subtabs").dispatchEvent(new window.KeyboardEvent("keydown", { key: "Home", bubbles: true }));
        t.eq("[keyboard] Home key returns to #heatmap subtab",
          doc.getElementById("tab-heatmap").getAttribute("aria-selected"), "true");

        // Theme toggle re-renders without errors
        doc.getElementById("btn-theme").click();
        t.eq("[theme] toggling to light succeeds", doc.documentElement.dataset.theme, "light");
        t.eq("[market.html] zero console/jsdom errors", errors, []);
      } finally { dom.window.close(); }
    }

    // ── 3. Graceful fallback when window.MARKET_PULSE is absent ──────────
    {
      const vc = new VirtualConsole();
      const errors = [];
      vc.on("jsdomError", e => errors.push(e.message));
      const dom = new JSDOM(buildHtml(taiexJs, ""), {
        runScripts: "dangerously", pretendToBeVisual: true, virtualConsole: vc,
        url: "http://localhost/market.html"
      });
      try {
        await sleep(600);
        const doc = dom.window.document;
        t.ok("[no MARKET_PULSE] shows #pulse-notice",
          !doc.getElementById("app").hidden && !doc.getElementById("pulse-notice").hidden);
        doc.getElementById("tab-credit").click();
        await sleep(40);
        t.ok("[no MARKET_PULSE] #credit-chart still renders from TAIEX_DATA",
          !!dom.window.echarts.getInstanceByDom(doc.getElementById("credit-chart")));
        t.ok("[no MARKET_PULSE] #credit-stock-hint links to screener.html",
          doc.getElementById("credit-stock-hint").innerHTML.includes("screener.html"));
        t.eq("[no MARKET_PULSE] zero errors", errors, []);
      } finally { dom.window.close(); }
    }

    // ── 4. >22 sectors (no clipping) & taifex ls-mode empty when long/short absent ─
    {
      const vc = new VirtualConsole();
      const errors = [];
      vc.on("jsdomError", e => errors.push(e.message));
      const netOnlyRows = [
        { date: "2026-10-29", open: 22000, high: 22100, low: 21950, close: 22050,
          foreignTxNetOI: -35000, trustTxNetOI: 18000, dealerTxNetOI: -4000,
          foreignTxLongOI: null, foreignTxShortOI: null,
          trustTxLongOI: null, trustTxShortOI: null,
          dealerTxLongOI: null, dealerTxShortOI: null },
        { date: "2026-10-30", open: 22050, high: 22150, low: 22000, close: 22120,
          foreignTxNetOI: -34500, trustTxNetOI: 18200, dealerTxNetOI: -3800,
          foreignTxLongOI: null, foreignTxShortOI: null,
          trustTxLongOI: null, trustTxShortOI: null,
          dealerTxLongOI: null, dealerTxShortOI: null }
      ];
      const netOnlyTaiex = `window.TAIEX_META=${JSON.stringify({ start: "2026-10-29", end: "2026-10-30", tradingDays: 2 })};\nwindow.TAIEX_DATA=${JSON.stringify(netOnlyRows)};\n`;
      const manySectors = Array.from({ length: 26 }, (_, i) => ({
        sector: `產業${String(i + 1).padStart(2, "0")}`,
        count: 10 + i,
        avgChgPct: +(2.6 - i * 0.1).toFixed(2),
        capWeightedChgPct: +(2.5 - i * 0.1).toFixed(2),
        turnoverYi: 500 - i * 10,
        foreignNetYi: 15 - i,
        trustNetYi: 3,
        dealerNetYi: -1,
        upCount: 6,
        downCount: 4
      }));
      const manyPulse = {
        ...pulse,
        sectors: manySectors
      };
      const dom = new JSDOM(buildHtml(netOnlyTaiex, `window.MARKET_PULSE=${JSON.stringify(manyPulse)};\n`), {
        runScripts: "dangerously", pretendToBeVisual: true, virtualConsole: vc,
        url: "http://localhost/market.html#sectors"
      });
      const { window } = dom, doc = window.document;
      const chartOf = id => window.echarts && window.echarts.getInstanceByDom(doc.getElementById(id));
      try {
        await sleep(600);
        const secChart = chartOf("sectors-chart");
        const secEl = doc.getElementById("sectors-chart");
        t.eq("[sectors > 22] sectors-chart plots all 26 sectors without clipping to 22",
          [secChart.getOption().yAxis[0].data.length, parseInt(secEl.style.height, 10) >= 26 * 24 + 56],
          [26, true]);

        doc.getElementById("tab-flows").click();
        await sleep(80);
        t.eq("[taifex ls empty] net mode renders chart and hides #taifex-chart-empty",
          [doc.getElementById("taifex-chart").hidden, doc.getElementById("taifex-chart-empty").hidden,
           !!chartOf("taifex-chart")],
          [false, true, true]);
        doc.querySelector('#seg-fut-view [data-v="ls"]').click();
        t.ok("[taifex ls empty] ls mode shows #taifex-chart-empty when long/short fields are null even with net OI",
          doc.getElementById("taifex-chart").hidden &&
          !doc.getElementById("taifex-chart-empty").hidden &&
          doc.getElementById("taifex-chart-empty").textContent.includes("多空明細"));
        t.eq("[sectors/taifex regression] zero errors", errors, []);
      } finally { dom.window.close(); }
    }

    // ── 5. No data at all -> error banner ────────────────────────────────
    {
      const dom = new JSDOM(buildHtml("window.TAIEX_DATA=[];", ""), {
        runScripts: "dangerously", pretendToBeVisual: true, url: "http://localhost/market.html"
      });
      try {
        await sleep(100);
        const doc = dom.window.document;
        t.ok("[no data] shows error banner and keeps #app hidden",
          !doc.getElementById("error").hidden && doc.getElementById("app").hidden);
      } finally { dom.window.close(); }
    }

    // ── 6. Standalone hidden tpex.html (mirrors drawdown.html pattern) ───
    {
      const vc = new VirtualConsole();
      const errors = [];
      vc.on("jsdomError", e => errors.push(e.message));
      vc.on("error", (...a) => errors.push(a.join(" ")));
      const dom = new JSDOM(buildHtml(taiexJs, "", "", "", "tpex.html"), {
        runScripts: "dangerously", pretendToBeVisual: true, virtualConsole: vc,
        url: "http://localhost/tpex.html"
      });
      const { window } = dom, doc = window.document;
      try {
        await sleep(600);
        t.ok("[tpex.html] app revealed, error hidden, back-link to index.html, no active top nav tab",
          !doc.getElementById("app").hidden &&
          doc.getElementById("error").hidden &&
          doc.querySelector("header .back-link")?.getAttribute("href") === "index.html" &&
          !doc.querySelector('.tabs a[aria-current="page"]'));
        t.eq("[tpex.html] renders 6 TPEx KPIs", doc.querySelectorAll("#tpex-kpis .kpi").length, 6);
        t.ok("[tpex.html] footer populates #data-dates",
          !doc.getElementById("data-dates").hidden &&
          doc.getElementById("data-dates").textContent.includes("目前資料抓取日") &&
          doc.getElementById("data-dates").textContent.includes("櫃買指數"));
        const tpexC = window.echarts && window.echarts.getInstanceByDom(doc.getElementById("tpex-chart"));
        t.ok("[tpex.html] #tpex-chart initialized with 3 stacked grids",
          !!tpexC && tpexC.getOption().grid.length === 3);
        doc.querySelector('#seg-tpex-range [data-v="0"]').click();
        doc.getElementById("btn-theme").click();
        t.eq("[tpex.html] theme toggle switches to light without errors",
          [doc.documentElement.dataset.theme, errors], ["light", []]);
      } finally { dom.window.close(); }
    }

    // ── 7. tpex.html with empty data -> error banner ─────────────────────
    {
      const dom = new JSDOM(buildHtml("window.TAIEX_DATA=[];", "", "", "", "tpex.html"), {
        runScripts: "dangerously", pretendToBeVisual: true, url: "http://localhost/tpex.html"
      });
      try {
        await sleep(100);
        const doc = dom.window.document;
        t.ok("[tpex.html no data] shows error banner and keeps #app hidden",
          !doc.getElementById("error").hidden && doc.getElementById("app").hidden);
      } finally { dom.window.close(); }
    }

    // ── 8. #movers updates live from /api/tw-quote?type=movers & heatmap ──
    {
      const vc = new VirtualConsole();
      const errors = [];
      vc.on("jsdomError", e => errors.push(e.message));
      vc.on("error", (...a) => errors.push(a.join(" ")));
      const liveSnapshot = {
        fetchedAt: "2026-12-30T05:10:00.000Z",
        date: "2026-12-30",
        timeText: "13:10",
        state: "regular",
        count: 3,
        quotes: {
          "2001": [125.0, 6.20, 7.10, 40000],
          "2000": [108.0, 2.50, 3.20, 15000],
          "2002": [76.0, -5.00, 6.50, 30000],
        },
      };
      const liveMoversPayload = {
        fetchedAt: "2026-12-30T05:10:05.000Z",
        date: "2026-12-30",
        timeText: "13:10",
        state: "regular",
        scanned: 2001,
        movers: {
          gainers: [
            { code: "3529", name: "小飆股", otc: 1, close: 110.0, chgPct: 9.89, volume: 5000, turnoverYi: 5.5, turnoverRate: 5.0, ampPct: 8.9 },
            { code: "2001", name: "股乙", otc: 1, close: 125.0, chgPct: 6.20, volume: 40000, turnoverYi: 50.0, turnoverRate: 3.0, ampPct: 7.1 },
          ],
          losers: [
            { code: "2002", name: "股丙", otc: 0, close: 76.0, chgPct: -5.00, volume: 30000, turnoverYi: 22.8, turnoverRate: 2.0, ampPct: 6.5 },
          ],
          amplitude: [
            { code: "3529", name: "小飆股", otc: 1, close: 110.0, chgPct: 9.89, volume: 5000, turnoverYi: 5.5, turnoverRate: 5.0, ampPct: 8.9 },
            { code: "2001", name: "股乙", otc: 1, close: 125.0, chgPct: 6.20, volume: 40000, turnoverYi: 50.0, turnoverRate: 3.0, ampPct: 7.1 },
          ],
          turnoverRate: [
            { code: "3529", name: "小飆股", otc: 1, close: 110.0, chgPct: 9.89, volume: 5000, turnoverYi: 5.5, turnoverRate: 5.0, ampPct: 8.9 },
          ],
        },
      };
      const liveScreener = {
        date: "2026-08-29",
        cols: ["code", "name", "otc", "sector", "close", "chgPct", "volume", "avgVol20", "cap"],
        rows: [
          ["2000", "股甲", 0, "半導體業", 105, 5.0, 20000, 10000, 3000],
          ["2001", "股乙", 1, "半導體業", 118, 3.0, 15000, 10000, 1000],
          ["2002", "股丙", 0, "金融保險", 80, -2.0, 12000, 10000, 2000],
          ["3529", "小飆股", 1, "半導體業", 100, 1.0, 1000, 1000, 100],
        ],
      };
      const dom = new JSDOM(buildHtml(taiexJs, pulseJs, "", `window.SCREENER=${JSON.stringify(liveScreener)};`), {
        runScripts: "dangerously", pretendToBeVisual: true, virtualConsole: vc,
        url: "http://localhost/market.html#movers",
        beforeParse(win) {
          win.fetch = async url => {
            if (String(url).includes("/api/tw-quote?type=movers")) {
              return { ok: true, status: 200, json: async () => liveMoversPayload };
            }
            if (String(url).includes("/api/tw-quote?type=heatmap")) {
              return { ok: true, status: 200, json: async () => liveSnapshot };
            }
            return { ok: false, status: 404, json: async () => ({}) };
          };
        }
      });
      try {
        await sleep(600);
        const doc = dom.window.document;
        const codes = () => [...doc.querySelectorAll("#movers-table tbody .code")].map(x => x.textContent);
        t.eq("[#movers live] gainers uses full-market live movers including small-cap 3529",
          codes(), ["3529", "2001"]);
        t.ok("[#movers live] shows 全市場 盤中即時 badge and 現價 column header",
          doc.getElementById("movers-count").textContent.includes("盤中即時 13:10") &&
          doc.getElementById("movers-count").textContent.includes("全市場 2,001 檔") &&
          doc.querySelector("#movers-table thead").textContent.includes("現價"));
        doc.querySelector('#seg-mover-kind [data-v="losers"]').click();
        t.eq("[#movers live] losers shows live decliner 2002", codes(), ["2002"]);
        doc.querySelector('#seg-mover-kind [data-v="amplitude"]').click();
        t.eq("[#movers live] amplitude ranks by full-market ampPct descending", codes(), ["3529", "2001"]);
        doc.querySelector('#seg-mover-kind [data-v="turnoverRate"]').click();
        t.eq("[#movers live] turnoverRate ranks by full-market turnoverRate descending", codes(), ["3529"]);
        doc.querySelector('#seg-mover-kind [data-v="newHigh250"]').click();
        t.ok("[#movers live] newHigh250 keeps static list and overlays live price",
          codes().includes("2000") &&
          doc.querySelector("#movers-table tbody").textContent.includes("108.00") &&
          doc.getElementById("movers-count").textContent.includes("現價即時 13:10"));
        t.eq("[#movers live] zero errors", errors, []);
      } finally { dom.window.close(); }
    }

    // ── 9. Pre-open wake & off-hours visibilitychange gating on market.html ─
    {
      const vc = new VirtualConsole();
      const errors = [];
      vc.on("jsdomError", e => errors.push(e.message));
      vc.on("error", (...a) => errors.push(a.join(" ")));
      let nowMs = Date.parse("2026-12-30T00:55:00Z"); // 08:55 TPE (Wednesday pre-open)
      let hiddenFlag = false;
      let poll60sCount = 0;
      let wakeTimers = 0;
      let heatFetches = 0;
      let moversFetches = 0;
      let isOpen = false;
      const liveScreener = {
        date: "2026-12-29",
        cols: ["code", "name", "otc", "sector", "close", "chgPct", "volume", "avgVol20", "cap"],
        rows: [
          ["2000", "股甲", 0, "半導體業", 105, 5.0, 20000, 10000, 3000],
          ["2001", "股乙", 1, "半導體業", 118, 3.0, 15000, 10000, 1000]
        ]
      };
      const dom = new JSDOM(buildHtml(taiexJs, pulseJs, "", `window.SCREENER=${JSON.stringify(liveScreener)};`), {
        runScripts: "dangerously", pretendToBeVisual: true, virtualConsole: vc,
        url: "http://localhost/market.html#movers",
        beforeParse(win) {
          win.Date.now = () => nowMs;
          Object.defineProperty(win.document, "hidden", { configurable: true, get: () => hiddenFlag });
          const origSetTimeout = win.setTimeout.bind(win);
          const origClearTimeout = win.clearTimeout.bind(win);
          let nextId = 970000;
          win.setTimeout = (fn, ms, ...args) => {
            if (ms === 60000) { poll60sCount++; return ++nextId; }
            if (ms > 60000) { wakeTimers++; return ++nextId; }
            return origSetTimeout(fn, ms, ...args);
          };
          win.clearTimeout = id => (id > 970000 ? undefined : origClearTimeout(id));
          win.fetch = async url => {
            const u = String(url);
            if (u.includes("type=heatmap")) {
              heatFetches++;
              return {
                ok: true, status: 200,
                json: async () => ({
                  fetchedAt: "2026-12-30T01:05:00Z",
                  date: isOpen ? "2026-12-30" : "2026-12-29",
                  timeText: isOpen ? "09:05" : "13:30",
                  state: isOpen ? "regular" : "closed",
                  count: 2,
                  quotes: { "2000": [108, 2.8, 3.0, 15000], "2001": [122, 3.4, 4.0, 12000] }
                })
              };
            }
            if (u.includes("type=movers")) {
              moversFetches++;
              return {
                ok: true, status: 200,
                json: async () => ({
                  fetchedAt: "2026-12-30T01:05:00Z",
                  date: isOpen ? "2026-12-30" : "2026-12-29",
                  timeText: isOpen ? "09:05" : "13:30",
                  state: isOpen ? "regular" : "closed",
                  scanned: 1800,
                  movers: {
                    gainers: [{ code: "2001", name: "股乙", otc: 1, close: 122, chgPct: 3.4, volume: 12000, turnoverYi: 14.6, turnoverRate: 2.0, ampPct: 4.0 }],
                    losers: [], amplitude: [], turnoverRate: []
                  }
                })
              };
            }
            return { ok: false, status: 404, json: async () => ({}) };
          };
        }
      });
      try {
        await sleep(200);
        const doc = dom.window.document;
        t.ok("[market.html pre-open] schedules wake timers without starting 60s polls",
          poll60sCount === 0 && wakeTimers >= 2);

        // Off-hours (15:00 TPE) visibilitychange does NOT fire fetches
        nowMs = Date.parse("2026-12-30T07:00:00Z");
        const hOff = heatFetches, mOff = moversFetches;
        hiddenFlag = true;
        doc.dispatchEvent(new dom.window.Event("visibilitychange"));
        hiddenFlag = false;
        doc.dispatchEvent(new dom.window.Event("visibilitychange"));
        await sleep(60);
        t.eq("[market.html off-hours] visibilitychange does not fire heatmap/movers fetches",
          [heatFetches, moversFetches], [hOff, mOff]);

        // After 09:00 TPE -> visibilitychange re-checks both and starts 60s polling
        nowMs = Date.parse("2026-12-30T01:05:00Z");
        isOpen = true;
        hiddenFlag = true;
        doc.dispatchEvent(new dom.window.Event("visibilitychange"));
        hiddenFlag = false;
        doc.dispatchEvent(new dom.window.Event("visibilitychange"));
        await sleep(80);
        t.ok("[market.html after 09:00] visibilitychange wakes pre-open tab and starts 60s polling",
          heatFetches === hOff + 1 && moversFetches === mOff + 1 && poll60sCount >= 2 &&
          doc.getElementById("movers-count").textContent.includes("盤中即時 09:05"));
        t.eq("[market.html pre-open/off-hours] zero errors", errors, []);
      } finally { dom.window.close(); }
    }
  }
};
