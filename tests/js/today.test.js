/**
 * Browser-integration test for index.html (大盤今日): the day's tiles and the
 * shared market chart with its futures panel, booted in jsdom like
 * render.test.js does for drawdown.html.
 */
"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { buildHtml } = require("./render.test.js");

const WEB = path.join(__dirname, "..", "..", "web");
const sleep = ms => new Promise(r => setTimeout(r, ms));

function liveData() {
  const sandbox = { window: {} };
  vm.runInNewContext(fs.readFileSync(path.join(WEB, "data", "taiex-daily.js"), "utf8"), sandbox);
  return sandbox.window;
}
const asJs = (meta, data) =>
  `window.TAIEX_META=${JSON.stringify(meta)};\nwindow.TAIEX_DATA=${JSON.stringify(data)};\n`;

async function boot(dataJs, marginCallJs = "", screenerJs = "", beforeParse = null, waitMs = 1200, pulseJs = "") {
  const { JSDOM, VirtualConsole } = require("jsdom");
  const errors = [];
  const vc = new VirtualConsole();
  vc.on("jsdomError", e => errors.push("jsdomError: " + (e.stack || e.message)));
  vc.on("error", (...a) => errors.push("console.error: " + a.join(" ")));
  vc.on("warn", (...a) => errors.push("console.warn: " + a.join(" ")));
  const dom = new JSDOM(buildHtml(dataJs, "index.html", marginCallJs, screenerJs, pulseJs), {
    runScripts: "dangerously", pretendToBeVisual: true, virtualConsole: vc,
    url: "http://localhost/index.html",
    beforeParse: beforeParse || undefined
  });
  await sleep(waitMs);
  return { dom, doc: dom.window.document, window: dom.window, errors };
}

const tileText = (doc, label) => {
  const k = [...doc.querySelectorAll(".kpi")].find(x => x.querySelector(".k") && x.querySelector(".k").textContent === label);
  return k ? { v: k.querySelector(".v").textContent.trim(), n: k.querySelector(".n").textContent.trim(),
               cls: k.querySelector(".v").className } : null;
};

module.exports = {
  name: "index.html (大盤今日) — tiles, chart & futures panel",

  needs() {
    try { require.resolve("jsdom"); require.resolve("echarts/dist/echarts.min.js"); }
    catch { return "jsdom/echarts not installed — run: npm install --save-dev jsdom echarts"; }
    return fs.existsSync(path.join(WEB, "data", "taiex-daily.js")) ? null
      : "web/data/taiex-daily.js not built";
  },

  async run(t) {
    const { TAIEX_META: META, TAIEX_DATA: D } = liveData();
    const last = D[D.length - 1];
    const fmt = (v, d) => v.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });

    // ── Live data ────────────────────────────────────────────────────────
    {
      const MC = { threshold: 130, days: [["2000-01-01", 1, 9], [last.date, 37, 1850]] };
      const SC = {
        date: last.date,
        cols: ["code", "name", "close", "chgPct", "f1", "t1"],
        rows: [
          ["2330", "台積電", 1000, 2.5, 5000, 1200],
          ["2317", "鴻海", 200, -1.2, -8000, -900],
          ["2454", "聯發科", 1200, 0, 1000, 300],
          ["0050", "元大台灣50", 200, 1.0, 99999, 99999]
        ]
      };
      const { dom, doc, window, errors } = await boot(asJs(META, D),
        `window.MARGIN_CALL=${JSON.stringify(MC)};`,
        `window.SCREENER=${JSON.stringify(SC)};`);
      try {
        t.ok("no uncaught errors or console errors/warnings", errors.length === 0,
          errors.slice(0, 3).join(" || ") || "clean");
        t.ok("app is revealed and the error banner hidden",
          !doc.getElementById("app").hidden && doc.getElementById("error").hidden);
        t.eq("大盤今日 tab is current",
          doc.querySelector('.tabs a[aria-current="page"]').getAttribute("href"), "index.html");
        t.eq("修正波段 is only reachable from 距收盤歷史高點",
          [...doc.querySelectorAll('a[href="drawdown.html"]')].map(a => a.closest(".kpi")?.querySelector(".k")?.textContent),
          ["距收盤歷史高點"]);
        t.eq("櫃買指數 is only reachable from 櫃買指數",
          [...doc.querySelectorAll('a[href="tpex.html"]')].map(a => a.closest(".kpi")?.querySelector(".k")?.textContent),
          D.some(r => r.tpexClose !== null && r.tpexClose !== undefined) ? ["櫃買指數"] : []);

        const hasTpex = D.some(r => r.tpexClose !== null && r.tpexClose !== undefined);
        const groups = ["t-index", "t-flow", "t-margin", "t-fut"].map(id => doc.querySelectorAll(`#${id} .kpi`).length);
        t.eq("tile groups: index 3 or 4 (without 開盤/最高/最低), 法人 4, 融資 3, 期貨 2", groups, [hasTpex ? 4 : 3, 4, 3, 2]);
        t.ok("every tile has a value", [...doc.querySelectorAll(".kpi .v")].every(v => v.textContent.trim()));
        t.ok("quote bar omits 開盤, 最高, 最低 tiles",
          !tileText(doc, "開盤") && !tileText(doc, "最高") && !tileText(doc, "最低"));

        t.eq("加權指數 tile shows the latest close", tileText(doc, "加權指數").v, fmt(last.close, 2));
        const fx = tileText(doc, "外資");
        t.eq("外資 tile shows the latest net", fx.v, (last.foreignNetYi > 0 ? "+" : "") + fmt(last.foreignNetYi, 1) + " 億");
        t.ok("外資 tile is coloured by sign", fx.cls.includes(last.foreignNetYi >= 0 ? "pos" : "neg"), fx.cls);
        const ratioOf = [...D].reverse().find(r => r.marginRatio !== null && r.marginRatio !== undefined);
        const ra = tileText(doc, "融資維持率");
        t.eq("維持率 tile shows the ratio", ra && ra.v, `${fmt(ratioOf.marginRatio, 1)}%`);
        t.ok("維持率 tile omits 追繳線 label", ra && !ra.n.includes("追繳線"), ra && ra.n);
        const mc = tileText(doc, "維持率低於 130% 檔數");
        t.eq("檔數 tile shows the count under 130% of those with a ratio", mc && mc.v, "37 / 1,850");
        t.ok("…with the count's change from the session before",
          mc.n.includes("較前日 +36") && !mc.n.includes("資料日"), mc.n);
        const balOf = [...D].reverse().find(r => r.marginBalanceYi !== null && r.marginBalanceYi !== undefined);
        const bl = tileText(doc, "融資餘額（排除 ETF）");
        t.eq("融資餘額 tile shows the balance and the ex-ETF one in brackets", bl && bl.v,
          `${fmt(balOf.marginBalanceYi, 0)} 億 (${fmt(balOf.marginBalanceExEtfYi, 0)})`);
        const futLast = [...D].reverse().find(r => r.foreignTxNetOI !== null && r.foreignTxNetOI !== undefined);
        t.ok("live data carries foreign futures net OI", !!futLast, futLast && futLast.date);
        t.eq("期貨 tile shows the latest foreign net OI",
          tileText(doc, "外資台指期淨未平倉").v, fmt(futLast.foreignTxNetOI, 0) + " 口");
        t.ok("meta line names the latest session", doc.getElementById("meta").textContent
          .startsWith(last.date.replace(/-/g, "/")), doc.getElementById("meta").textContent);
        const dataDates = doc.getElementById("data-dates");
        t.ok("footer notes render #data-dates with latest fetch dates",
          dataDates && !dataDates.hidden &&
          dataDates.textContent.includes("目前資料抓取日") &&
          dataDates.textContent.includes(last.date.replace(/-/g, "/")),
          dataDates && dataDates.textContent);

        const chart = window.echarts.getInstanceByDom(doc.getElementById("chart"));
        const opt = chart.getOption();
        t.eq("eight panels (seven market panels + futures)", opt.grid.length, 8);
        t.eq("eight series plus four MAs, no band hosts", opt.series.length, 12);
        const tv = opt.series.find(x => x.name === "成交金額");
        const wrong = D.map((r, i) => [r, tv.itemStyle.color({ dataIndex: i })])
          .filter(([r, c]) => c !== window.TWF.COLORS[r.close < r.open ? "down" : "up"]);
        t.ok("成交金額 bars are red on up days and green on down days, like the K bars",
          !wrong.length && D.some(r => r.close < r.open) && D.some(r => r.close > r.open), `${wrong.length} wrong`);
        const cols = opt.series.filter(x => x.type === "bar" || x.type === "candlestick");
        t.eq("K bars and every column share one width, with square corners",
          [cols.length, [...new Set(cols.map(x => x.barWidth))], cols.some(x => x.itemStyle.borderRadius)], [5, ["70%"], false]);
        const ma5 = opt.series.find(x => x.name === "MA5");
        const tail = D.slice(-5).map(r => r.close);
        t.ok("MA5 on the index panel averages the last five closes", ma5 && ma5.xAxisIndex === 0 &&
          Math.abs(ma5.data[D.length - 1] - tail.reduce((a, b) => a + b, 0) / 5) < 0.01,
          ma5 && ma5.data[D.length - 1]);
        t.ok("MA240 is a gap before its 240th session", opt.series.find(x => x.name === "MA240").data[238] === "-");
        t.eq("MA legend lists the four averages", opt.legend[0].data, ["MA5", "MA20", "MA60", "MA240"]);
        t.ok("no correction bands on the daily chart",
          opt.series.every(s => !s.markArea || !(s.markArea.data || []).length));
        const fut = opt.series.find(s => s.name === "外資台指期淨未平倉");
        t.ok("futures panel plots the net OI on the last panel",
          fut && fut.xAxisIndex === 7 && fut.data[D.length - 1] === (last.foreignTxNetOI ?? "-"));
        t.ok("futures panel title is rendered",
          opt.title.some(x => x.text === "外資台指期淨未平倉（口）"));
        t.ok("sessions before TAIFEX's window are gaps, not zeros", fut.data[0] === "-");

        const rangeBtns = [...doc.querySelectorAll("#seg-range button")];
        t.eq("initial 日 range presets are 3M/6M/1Y with 3M pressed",
          rangeBtns.map(b => [b.dataset.v, b.textContent.trim(), b.getAttribute("aria-pressed")]),
          [["3", "3M", "true"], ["6", "6M", "false"], ["12", "1Y", "false"]]);
        const periodBtns = [...doc.querySelectorAll("#seg-period button")];
        t.eq("period switcher offers 日線/週線/月線 with 日線 active",
          periodBtns.map(b => [b.dataset.v, b.textContent.trim(), b.getAttribute("aria-pressed")]),
          [["D", "日線", "true"], ["W", "週線", null], ["M", "月線", null]]);
        const toolOrder = [...doc.querySelectorAll(".panel-tools > div.seg")].map(el => el.id);
        t.eq("#seg-period sits left of #seg-range inside .panel-tools", toolOrder, ["seg-period", "seg-range"]);
        const indexHtmlSrc = fs.readFileSync(path.join(WEB, "index.html"), "utf8");
        t.ok("mobile CSS (<=720px) hides #seg-range",
          /@media \(max-width: 720px\)[\s\S]*\.panel-tools #seg-range\{display:none\}/.test(indexHtmlSrc));

        const dz = opt.dataZoom[0];
        const span = Date.parse(D[dz.endValue].date) - Date.parse(D[dz.startValue].date);
        t.ok("opens on about the last three months (日 default 3M)", dz.endValue === D.length - 1 &&
          span > 70 * 864e5 && span < 105 * 864e5, `${D[dz.startValue].date} → ${D[dz.endValue].date}`);
        const xFmt = () => chart.getOption().xAxis[7].axisLabel.formatter;
        t.eq("3M daily x-axis formats ticks as MM/DD (avoiding duplicate YYYY/MM)",
          xFmt()("2026-10-28"), "10/28");

        const tip = opt.tooltip[0].formatter([{ dataIndex: D.length - 1 }]);
        t.ok("tooltip includes the futures position", tip.includes("外資台指期淨未平倉"));

        doc.querySelector("#seg-etf button[data-v='excl']").click();
        const bal = chart.getOption().series.find(s => s.name === "融資餘額");
        t.ok("排除 ETF switches the chart's balance series",
          bal.data[D.length - 1] === (last.marginBalanceExEtfYi ?? "-"));
        t.eq("…and keeps the three-month view", chart.getOption().dataZoom[0].startValue, dz.startValue);

        // ── Clicking a session reads the tiles as of that day ──
        const pick = D.length - 30;
        const g0 = chart.getModel().getComponent("grid", 0).coordinateSystem.getRect();
        const px = chart.convertToPixel({ xAxisIndex: 0 }, pick);
        chart.getZr().trigger("click", { offsetX: px, offsetY: g0.y + g0.height / 2 });
        t.eq("clicked session's close fills the 加權指數 tile",
          tileText(doc, "加權指數").v, fmt(D[pick].close, 2));
        t.ok("meta line names the clicked session", doc.getElementById("meta").textContent
          .startsWith(D[pick].date.replace(/-/g, "/")), doc.getElementById("meta").textContent);
        const [box, prevBtn, nextBtn, btn] = ["d-pick", "d-prev", "d-next", "d-latest"].map(id => doc.getElementById(id));
        t.ok("the date box shows it, 最新 can be pressed", box.value === D[pick].date && !btn.disabled, box.value);
        const markOf = () => chart.getOption().series[0].markLine.data, zoom = () => chart.getOption().dataZoom[0];
        t.ok("chart marks the clicked session", markOf().length === 1, JSON.stringify(markOf()));
        btn.click();
        t.eq("最新 restores the newest close", tileText(doc, "加權指數").v, fmt(last.close, 2));
        t.ok("…rests the button and clears the mark", btn.disabled && nextBtn.disabled && !markOf().length);

        // ── Picking a session in the header ───────────────────
        const close = () => tileText(doc, "加權指數").v;
        const type = v => { box.value = v; box.dispatchEvent(new window.Event("change")); };
        const home = zoom(), width = home.endValue - home.startValue;
        prevBtn.click(); prevBtn.click(); nextBtn.click();
        t.ok("‹ and › step by session", close() === fmt(D[D.length - 2].close, 2) && box.value === D[D.length - 2].date);
        t.eq("…a session in view leaves the view alone", zoom().startValue, home.startValue);
        const far = 400;
        type(D[far].date);
        t.ok("a typed date fills the tiles and the subtitle", close() === fmt(D[far].close, 2) &&
          doc.getElementById("meta").textContent.startsWith(D[far].date.replace(/-/g, "/")));
        t.ok("…and the chart slides there at the same width", zoom().startValue < far && zoom().endValue > far &&
          zoom().endValue - zoom().startValue === width, `${zoom().startValue}-${zoom().endValue}`);
        const gap = D.findIndex((r, k) => k > far && Date.parse(r.date) - Date.parse(D[k - 1].date) > 2 * 864e5);
        type(new Date(Date.parse(D[gap].date) - 864e5).toISOString().slice(0, 10));
        t.eq("a day without trading snaps back to the session before", box.value, D[gap - 1].date);
        type(D[0].date);
        t.ok("the first session: ‹ rests, the view starts there", prevBtn.disabled && zoom().startValue === 0, `${zoom().startValue}-${zoom().endValue}`);
        type("");
        t.eq("clearing the box keeps the session", box.value, D[0].date);
        btn.click();
        t.ok("最新 brings the view back too", zoom().startValue === home.startValue && zoom().endValue === home.endValue && close() === fmt(last.close, 2));
        doc.querySelector("#seg-period button[data-v='W']").click();
        type(D[far].date);
        const wk = chart.getOption().xAxis[0].data;
        t.ok("weekly bars: the chart slides to the day's week", wk[zoom().startValue] < D[far].date && wk[zoom().endValue] > D[far].date);
        btn.click();
        doc.querySelector("#seg-period button[data-v='D']").click();

        // ── A horizontal swipe pans the view; a vertical one leaves it ──
        const touch = (type, x, y) => {
          const ev = new window.Event(type, { bubbles: true });
          Object.defineProperty(ev, "touches", { value: type === "touchend" ? [] : [{ clientX: x, clientY: y }] });
          doc.getElementById("chart").dispatchEvent(ev);
        };
        const view0 = chart.getOption().dataZoom[0];
        const swipe = async (x1, y1) => {
          touch("touchstart", 200, 150); touch("touchmove", x1, y1); touch("touchend");
          await sleep(60);
          return chart.getOption().dataZoom[0];
        };
        t.eq("chart lets the browser keep vertical scrolling",
          doc.getElementById("chart").style.touchAction, "pan-y");
        const v1 = await swipe(200, 260);
        t.eq("a vertical swipe leaves the view alone", v1.startValue, view0.startValue);
        const v2 = await swipe(400, 160);
        t.ok("a swipe to the right pans back to earlier sessions, same width",
          v2.startValue < view0.startValue && v2.endValue - v2.startValue === view0.endValue - view0.startValue,
          `${view0.startValue}-${view0.endValue} → ${v2.startValue}-${v2.endValue}`);

        // ── Quick range buttons & daily chip highlights ──
        doc.querySelector("#seg-range button[data-v='6']").click();
        const z6m = chart.getOption().dataZoom[0];
        t.ok("6M quick range zooms wider than 3M", z6m.startValue < view0.startValue && z6m.endValue === D.length - 1,
          `${z6m.startValue}-${z6m.endValue}`);
        doc.querySelector("#seg-range button[data-v='12']").click();
        const z1y = chart.getOption().dataZoom[0];
        t.ok("1Y quick range zooms wider than 6M", z1y.startValue < z6m.startValue && z1y.endValue === D.length - 1,
          `${z1y.startValue}-${z1y.endValue}`);
        t.eq("1Y daily x-axis switches tick format to YYYY/MM", xFmt()("2026-10-28"), "2026/10");
        doc.querySelector("#seg-period button[data-v='D']").click();
        const zReset = chart.getOption().dataZoom[0];
        t.ok("re-clicking 日 resets cleanly back to 3M and re-presses 3M",
          zReset.startValue === view0.startValue && zReset.endValue === D.length - 1 &&
          doc.querySelector("#seg-range button[data-v='3']").getAttribute("aria-pressed") === "true" &&
          doc.querySelector("#seg-range button[data-v='12']").getAttribute("aria-pressed") === "false",
          `${zReset.startValue}-${zReset.endValue}`);
        const focus = doc.getElementById("focus");
        t.ok("今日籌碼焦點 renders when screener data exists", !focus.hidden &&
          doc.querySelectorAll("#focus-grid .focus-card").length === 4);
        t.ok("breadth counts non-ETF stocks (1 up, 1 down, 1 flat)",
          /上漲 1 · 下跌 1 · 平盤 1/.test(doc.getElementById("focus-breadth").textContent),
          doc.getElementById("focus-breadth").textContent);
        t.ok("highlights exclude ETFs and link to stock pages",
          !focus.textContent.includes("0050") &&
          doc.querySelector("#focus-grid a.focus-row").getAttribute("href") === "stock.html#2330");
        t.ok("US market section stays hidden without /api/us-market",
          doc.getElementById("us-market").hidden);
        t.ok("no errors after interacting", errors.length === 0, errors.slice(0, 3).join(" || ") || "clean");
      } finally { dom.window.close(); }
    }

    // ── US index futures & semiconductors: cards + clickable 1D / 1H K-bar ─
    {
      const quotesPayload = {
        fetchedAt: "2026-12-22T14:46:00.000Z",
        quotes: [
          { symbol: "ES=F", name: "標普 500 期指", short: "S&P 500", kind: "future", currency: "USD",
            price: 6042.5, previousClose: 6018.25, change: 24.25, changePct: 0.4029,
            dayHigh: 6050, dayLow: 6010, time: 1797950760, state: "futures",
            spark: [6035, 6000, 6042.5], sparkRef: 6018.25, sparkProgress: 0.65 },
          { symbol: "NQ=F", name: "那斯達克 100 期指", short: "Nasdaq 100", kind: "future", currency: "USD",
            price: 21580.25, previousClose: 21411.75, change: 168.5, changePct: 0.787,
            dayHigh: 21620, dayLow: 21390, time: 1797950760, state: "futures" },
          { symbol: "SOXX", name: "費半 ETF", short: "SOXX", kind: "etf", currency: "USD",
            price: 228.4, previousClose: 231.0, change: -1.95, changePct: -0.8465,
            regularPrice: 230.35, regularChange: -0.65, regularChangePct: -0.2814, time: 1797950760, state: "pre" },
          { symbol: "TSM", name: "台積電 ADR", short: "TSM ADR", kind: "adr", currency: "USD",
            price: 198.6, previousClose: 194.2, change: 2.85, changePct: 1.4559,
            regularPrice: 195.75, regularChange: 1.55, regularChangePct: 0.7981, time: 1797950760, state: "pre" }
        ]
      };
      const mkBars = (base, stepSec, n) => Array.from({ length: n }, (_, i) => {
        const o = +(base + i * 0.5).toFixed(2);
        const c = +(o + (i % 2 === 0 ? 1.2 : -0.8)).toFixed(2);
        return { t: 1797000000 + i * stepSec, o, h: +(Math.max(o, c) + 0.6).toFixed(2),
                 l: +(Math.min(o, c) - 0.5).toFixed(2), c, v: 10000 + i * 200 };
      });
      const fetchedUrls = [];
      const { dom, doc, window, errors } = await boot(asJs(META, D), "", "", win => {
        win.fetch = async url => {
          fetchedUrls.push(String(url));
          const u = new URL(String(url), "http://localhost");
          if (u.pathname !== "/api/us-market") return { ok: false, status: 404, json: async () => ({}) };
          const sym = u.searchParams.get("symbol");
          const tf = u.searchParams.get("interval");
          if (!sym) return { ok: true, status: 200, json: async () => quotesPayload };
          if (sym === "NQ=F") return { ok: false, status: 502, json: async () => ({ error: "upstream down" }) };
          const q = quotesPayload.quotes.find(x => x.symbol === sym);
          const chartQuote = tf === "1d" && q.state === "pre"
            ? { ...q, price: q.regularPrice, change: q.regularChange, changePct: q.regularChangePct, state: "closed" }
            : q;
          const bars = tf === "1h" ? mkBars(q.price - 10, 3600, 40) : mkBars(q.price - 30, 86400, 70);
          return { ok: true, status: 200, json: async () => ({ symbol: sym, interval: tf, quote: chartQuote, bars }) };
        };
      });
      try {
        t.ok("US market section reveals once /api/us-market resolves", !doc.getElementById("us-market").hidden);
        const cards = [...doc.querySelectorAll("#t-us button.us-card")];
        t.eq("renders 4 clickable US cards", cards.map(c => c.dataset.symbol), ["ES=F", "NQ=F", "SOXX", "TSM"]);
        t.ok("SOXX card keeps neutral price .v, colours .n negative, and shows pre-market label",
          !cards[2].querySelector(".v").classList.contains("neg") &&
          cards[2].querySelector(".n").classList.contains("neg") &&
          cards[2].textContent.includes("盤前"));
        const svg = cards[0].querySelector("svg.us-spark");
        const refLine = svg && svg.querySelector("line.us-spark-ref");
        const dot = svg && svg.querySelector("circle.us-spark-dot");
        const upClip = svg && svg.querySelector("clipPath#us-up-0");
        const dnClip = svg && svg.querySelector("clipPath#us-dn-0");
        t.ok("ES=F intraday sparkline renders full-width dotted ref line, split up/down clips, partial-progress end-dot, and neutral .v",
          !!svg && svg.classList.contains("pos") &&
          refLine && refLine.getAttribute("x1") === "2" && refLine.getAttribute("x2") === "98" &&
          !!upClip && !!dnClip &&
          !!svg.querySelector("path.us-spark-line.pos") && !!svg.querySelector("path.us-spark-line.neg") &&
          dot && dot.classList.contains("pos") && Math.abs(parseFloat(dot.getAttribute("cx")) - 63.1) < 0.2 &&
          !cards[0].querySelector(".v").classList.contains("pos") &&
          cards[0].querySelector(".n").classList.contains("pos"),
          svg ? svg.innerHTML : "missing svg");
        t.ok("US meta header labels intraday sparkline (走勢：日內)",
          doc.getElementById("us-meta").textContent.includes("走勢：日內"),
          doc.getElementById("us-meta").textContent);
        const indexHtmlCss = fs.readFileSync(path.join(WEB, "index.html"), "utf8");
        t.ok("mobile CSS uses horizontal swipeable compact card strip for .us-cards",
          /@media \(max-width: 720px\)[\s\S]*\.us-cards\{display:flex;overflow-x:auto[\s\S]*\.us-card\{flex:0 0 132px/.test(indexHtmlCss));
        t.ok("a card without closes draws no line", !cards[3].querySelector("svg"));
        t.ok("chart panel starts hidden before any card is clicked", doc.getElementById("us-chart-panel").hidden);

        // Click ES=F card -> opens 1D K-bar chart
        cards[0].click();
        await sleep(120);
        t.ok("clicking ES=F opens the K-bar panel and marks card active",
          !doc.getElementById("us-chart-panel").hidden && cards[0].classList.contains("active") &&
          cards[0].getAttribute("aria-expanded") === "true");
        t.ok("fetched 1d K-bars for ES=F",
          fetchedUrls.some(u => u.includes("symbol=ES%3DF") && u.includes("interval=1d")));
        const usChart = window.echarts.getInstanceByDom(doc.getElementById("us-chart"));
        t.ok("US ECharts instance initialized", !!usChart);
        let usOpt = usChart.getOption();
        t.eq("US K-bar chart has 2 grids (price + volume) and 5 series (K + 3 MAs + vol)",
          [usOpt.grid.length, usOpt.series.length, usOpt.series[0].type], [2, 5, "candlestick"]);
        t.eq("1D chart plots 70 daily K-bars", usOpt.series[0].data.length, 70);
        // M1 regression (ECharts 6 outerBoundsMode): price and volume grids stay aligned at 390px phone width
        usChart.resize({ width: 390, height: 320 });
        const usRect0 = usChart.getModel().getComponent("grid", 0).coordinateSystem.getRect();
        const usRect1 = usChart.getModel().getComponent("grid", 1).coordinateSystem.getRect();
        t.ok("M1: US price and volume grids share identical x and width at 390px",
          Math.abs(usRect0.x - usRect1.x) < 0.01 && Math.abs(usRect0.width - usRect1.width) < 0.01 &&
          usOpt.grid.every(g => g.outerBoundsMode === "none"),
          `g0=${usRect0.x}/${usRect0.width}, g1=${usRect1.x}/${usRect1.width}`);
        usChart.resize({ width: 1400, height: 380 });
        const tip1d = usOpt.tooltip[0].formatter([{ dataIndex: 69 }]);
        t.ok("1D tooltip formats YYYY/MM/DD, OHLC, MA5/20/60 and K-scaled volume",
          /\d{4}\/\d{2}\/\d{2}/.test(tip1d) && !tip1d.includes("TPE") &&
          tip1d.includes("MA5") && tip1d.includes("MA20") && tip1d.includes("MA60") &&
          /量 .*K/.test(tip1d) && !tip1d.includes("NaN"),
          tip1d);

        // Switch to 1H K-bar view
        doc.querySelector("#seg-us-tf button[data-v='1h']").click();
        await sleep(120);
        t.ok("switching to 1H fetches interval=1h for ES=F",
          fetchedUrls.some(u => u.includes("symbol=ES%3DF") && u.includes("interval=1h")));
        usOpt = usChart.getOption();
        t.eq("1H chart plots 40 hourly K-bars", usOpt.series[0].data.length, 40);
        t.ok("1H x-axis labels include HH:mm time", /\d{2}\/\d{2} \d{2}:\d{2}/.test(usOpt.xAxis[0].data[0]),
          usOpt.xAxis[0].data[0]);
        const tip1h = usOpt.tooltip[0].formatter([{ dataIndex: 39 }]);
        t.ok("1H tooltip formats YYYY/MM/DD HH:mm TPE",
          /\d{4}\/\d{2}\/\d{2} \d{2}:\d{2} TPE/.test(tip1h) && tip1h.includes("MA5") && !tip1h.includes("NaN"),
          tip1h);

        // Click SOXX card -> switches symbol while keeping 1H timeframe
        doc.querySelector("#t-us button.us-card[data-symbol='SOXX']").click();
        await sleep(120);
        t.ok("clicking SOXX keeps selected 1H timeframe",
          fetchedUrls.some(u => u.includes("symbol=SOXX") && u.includes("interval=1h")) &&
          doc.getElementById("us-chart-title").textContent.includes("SOXX"));

        // Toggle theme while US chart is open and verify ECharts colors update (L5)
        const darkAxisColor = usChart.getOption().xAxis[1].axisLabel.color;
        const darkCandleColor = usChart.getOption().series[0].itemStyle.color;
        doc.getElementById("btn-theme").click();
        await sleep(60);
        const lightAxisColor = usChart.getOption().xAxis[1].axisLabel.color;
        const lightCandleColor = usChart.getOption().series[0].itemStyle.color;
        t.ok("L5: toggling #btn-theme updates US chart ECharts option colors",
          lightAxisColor !== darkAxisColor && lightCandleColor !== darkCandleColor,
          `axis ${darkAxisColor} -> ${lightAxisColor}, candle ${darkCandleColor} -> ${lightCandleColor}`);

        // Switch back to 1D and open TSM: 1d chart quote must NOT overwrite pre-market summary card (H2 frontend)
        doc.querySelector("#seg-us-tf button[data-v='1d']").click();
        await sleep(80);
        const tsmCard = doc.querySelector("#t-us button.us-card[data-symbol='TSM']");
        tsmCard.click();
        await sleep(120);
        const chartTitleText = doc.getElementById("us-chart-title").textContent;
        const chartQuoteText = doc.getElementById("us-chart-quote").textContent;
        t.ok("H2 frontend: clicking 1d chart preserves TSM pre-market price, change, and state on card and chart header",
          tsmCard.querySelector(".v").textContent.trim() === "198.60" &&
          tsmCard.querySelector(".n").textContent.includes("+2.85") &&
          tsmCard.querySelector(".us-when").textContent === "12/22 · 盤前" &&
          !tsmCard.textContent.includes("休市") &&
          chartTitleText.includes("盤前") &&
          !chartTitleText.includes("休市") &&
          chartQuoteText.includes("198.60") &&
          chartQuoteText.includes("+2.85"),
          `${tsmCard.textContent} | ${chartTitleText} | ${chartQuoteText}`);

        // Chart fetch failure (NQ=F -> 502) shows error banner and recovers cleanly on next card
        const nqCard = doc.querySelector("#t-us button.us-card[data-symbol='NQ=F']");
        nqCard.click();
        await sleep(120);
        const usStatus = doc.getElementById("us-chart-status");
        t.ok("chart fetch failure shows #us-chart-status.is-err without console errors",
          !usStatus.hidden && usStatus.classList.contains("is-err") && usStatus.textContent.includes("無法載入"));

        // Clicking a healthy card clears error state, and Escape from inside panel closes + restores focus
        tsmCard.click();
        await sleep(120);
        t.ok("selecting a healthy card clears prior error banner", usStatus.hidden && !usStatus.classList.contains("is-err"));
        const closeBtn = doc.getElementById("btn-us-close");
        closeBtn.focus();
        closeBtn.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        t.ok("Escape key collapses the US K-bar panel and restores focus to active card",
          doc.getElementById("us-chart-panel").hidden && doc.activeElement === tsmCard);

        // Open again and verify clicking active card collapses panel
        tsmCard.click();
        await sleep(80);
        tsmCard.click();
        t.ok("clicking active card collapses the K-bar panel", doc.getElementById("us-chart-panel").hidden);
        t.ok("no errors during US cards + K-bar interaction", errors.length === 0,
          errors.slice(0, 3).join(" || ") || "clean");
      } finally { dom.window.close(); }
    }

    // ── US refresh race at boot: starts the 15s timer once & keeps newer quote ─
    {
      const pendingFetches = [];
      const intervalCalls = [];
      let tick = null;
      const mkQuotes = esPrice => ({
        fetchedAt: "2026-12-22T14:46:00.000Z",
        quotes: [
          { symbol: "ES=F", name: "標普 500 期指", short: "S&P 500", kind: "future", currency: "USD",
            price: esPrice, previousClose: 6018.25, change: +(esPrice - 6018.25).toFixed(2),
            changePct: +(((esPrice - 6018.25) / 6018.25) * 100).toFixed(4),
            dayHigh: esPrice, dayLow: 6010, time: 1797950760, state: "futures" },
          { symbol: "NQ=F", name: "那斯達克 100 期指", short: "Nasdaq 100", kind: "future", currency: "USD",
            price: 21580.25, previousClose: 21411.75, change: 168.5, changePct: 0.787,
            dayHigh: 21620, dayLow: 21390, time: 1797950760, state: "futures" },
          { symbol: "SOXX", name: "費半 ETF", short: "SOXX", kind: "etf", currency: "USD",
            price: 228.4, previousClose: 231.0, change: -1.95, changePct: -0.8465,
            regularPrice: 230.35, regularChange: -0.65, regularChangePct: -0.2814, time: 1797950760, state: "pre" },
          { symbol: "TSM", name: "台積電 ADR", short: "TSM ADR", kind: "adr", currency: "USD",
            price: 198.6, previousClose: 194.2, change: 2.85, changePct: 1.4559,
            regularPrice: 195.75, regularChange: 1.55, regularChangePct: 0.7981, time: 1797950760, state: "pre" }
        ]
      });
      const { dom, doc, errors } = await boot(asJs(META, D), "", "", win => {
        const origSetInterval = win.setInterval.bind(win);
        win.setInterval = (fn, ms, ...args) => {
          intervalCalls.push(ms);
          if (ms === 15000) tick = fn;
          const h = origSetInterval(fn, ms, ...args);
          if (h && typeof h.unref === "function") h.unref();
          return h;
        };
        win.fetch = url => {
          const u = new URL(String(url), "http://localhost");
          if (u.pathname !== "/api/us-market") {
            return Promise.resolve({ ok: false, status: 404, json: async () => ({}) });
          }
          return new Promise(resolve => pendingFetches.push(resolve));
        };
      }, 50);
      try {
        t.eq("US boot race: initial fetchQuotes is in flight", pendingFetches.length, 1);
        doc.getElementById("btn-us-refresh").click();
        t.eq("US boot race: clicking #btn-us-refresh starts 2nd fetch while initial is pending", pendingFetches.length, 2);

        // Resolve newer refresh (2nd) before stale initial (1st)
        pendingFetches[1]({ ok: true, status: 200, json: async () => mkQuotes(6100.25) });
        await sleep(30);
        pendingFetches[0]({ ok: true, status: 200, json: async () => mkQuotes(6042.5) });
        await sleep(50);

        const esCard = doc.querySelector("#t-us button.us-card[data-symbol='ES=F']");
        t.eq("US boot race: exactly one 15000ms refresh interval registered",
          intervalCalls.filter(ms => ms === 15000).length, 1);
        t.eq("US boot race: newer refresh quote wins over stale initial response",
          esCard && esCard.querySelector(".v").textContent.trim(), "6,100.25");
        t.eq("US cards: only the futures, which Yahoo delays, say so",
          [...doc.querySelectorAll("#t-us button.us-card")].map(c => /延遲約 10 分鐘/.test(c.textContent)), [true, true, false, false]);
        tick(); tick();
        t.eq("US refresh: a tick during a slow request does not start another", pendingFetches.length, 3);
        pendingFetches[2]({ ok: true, status: 200, json: async () => ({ ...mkQuotes(6101.5), fetchedAt: "2026-12-22T14:50:00Z" }) });
        await sleep(30);
        const price = () => doc.querySelector("#t-us button.us-card[data-symbol='ES=F'] .v").textContent.trim();
        t.eq("US refresh: the tick's quote is shown", price(), "6,101.50");
        doc.querySelector("#t-us button.us-card[data-symbol='ES=F']").click();
        doc.querySelector("#seg-us-tf button[data-v='1h']").click();
        const chart1h = (at, p) => ({ ok: true, status: 200, json: async () => ({ symbol: "ES=F", interval: "1h", fetchedAt: at,
          quote: { ...mkQuotes(p).quotes[0] }, bars: [{ t: 1797950000, o: p, h: p, l: p, c: p, v: 1 }] }) });
        pendingFetches[4](chart1h("2026-12-22T14:49:50Z", 6000));
        await sleep(30);
        t.eq("US refresh: a 1h chart fetched earlier does not put its older price on the card", price(), "6,101.50");
        tick();
        pendingFetches[6](chart1h("2026-12-22T14:50:05Z", 6102));
        await sleep(30);
        t.eq("US refresh: one fetched later does", price(), "6,102.00");
        t.ok("US chart: a future's header says it is delayed too", /延遲約 10 分鐘/.test(doc.getElementById("us-chart-title").textContent));
        // 1h chart in-flight guard: a tick while a 1h chart fetch is pending does not pile up another 1h fetch
        pendingFetches[5]({ ok: true, status: 200, json: async () => mkQuotes(6102) });
        await sleep(30);
        const beforeInFlight = pendingFetches.length;
        tick();
        const afterFirstTick = pendingFetches.length;
        tick();
        t.eq("US refresh: 1h chart in-flight guard prevents overlapping 1h chart fetches",
          [afterFirstTick - beforeInFlight, pendingFetches.length - afterFirstTick], [2, 0]);
        pendingFetches[afterFirstTick - 2]({ ok: true, status: 200, json: async () => mkQuotes(6103) });
        pendingFetches[afterFirstTick - 1](chart1h("2026-12-22T14:50:20Z", 6103));
        await sleep(30);
        t.eq("US boot race: zero errors", errors, []);
      } finally { dom.window.close(); }
    }

    // ── US all-closed throttling (5m), visibilitychange re-check & initial-failure recovery ─
    {
      const mkAll = (st, esPrice) => ({
        fetchedAt: "2026-12-26T12:00:00.000Z",
        quotes: [
          { symbol: "ES=F", name: "標普 500 期指", short: "S&P 500", kind: "future", currency: "USD",
            price: esPrice, previousClose: 6018.25, change: +(esPrice - 6018.25).toFixed(2),
            changePct: 0.4, time: 1798232400, state: st },
          { symbol: "NQ=F", name: "那斯達克 100 期指", short: "Nasdaq 100", kind: "future", currency: "USD",
            price: 21580, previousClose: 21411.75, change: 168.25, changePct: 0.78, time: 1798232400, state: st },
          { symbol: "SOXX", name: "費半 ETF", short: "SOXX", kind: "etf", currency: "USD",
            price: 228.4, previousClose: 231, change: -2.6, changePct: -1.12, time: 1798232400, state: st },
          { symbol: "TSM", name: "台積電 ADR", short: "TSM ADR", kind: "adr", currency: "USD",
            price: 198.6, previousClose: 194.2, change: 4.4, changePct: 2.26, time: 1798232400, state: st }
        ]
      });
      const registeredMs = [];
      let activeIntervalFn = null;
      let activeIntervalMs = 0;
      let hiddenFlag = false;
      let mode = "fail502";
      let usFetchCount = 0;
      const { dom, doc, window, errors } = await boot(asJs(META, D), "", "", win => {
        Object.defineProperty(win.document, "hidden", { configurable: true, get: () => hiddenFlag });
        const origSetInterval = win.setInterval.bind(win);
        const origClearInterval = win.clearInterval.bind(win);
        let nextId = 710000;
        win.setInterval = (fn, ms, ...args) => {
          if (ms === 15000 || ms === 30000 || ms === 300000) {
            registeredMs.push(ms);
            activeIntervalFn = fn;
            activeIntervalMs = ms;
            return ++nextId;
          }
          return origSetInterval(fn, ms, ...args);
        };
        win.clearInterval = id => {
          if (id > 710000) { activeIntervalFn = null; activeIntervalMs = 0; return; }
          return origClearInterval(id);
        };
        win.fetch = async url => {
          const u = new URL(String(url), "http://localhost");
          if (u.pathname !== "/api/us-market") return { ok: false, status: 404, json: async () => ({}) };
          usFetchCount++;
          if (mode === "fail502") return { ok: false, status: 502, json: async () => ({ error: "upstream" }) };
          if (mode === "closed") return { ok: true, status: 200, json: async () => mkAll("closed", 6040) };
          return { ok: true, status: 200, json: async () => mkAll("futures", 6055) };
        };
      }, 150);
      try {
        t.eq("US initial 502: section hides and schedules 30s retry interval (not 15s)",
          [doc.getElementById("us-market").hidden, activeIntervalMs], [true, 30000]);

        // Retry succeeds with all 4 symbols closed -> reveals section and switches to 5m (300000ms) interval
        mode = "closed";
        activeIntervalFn();
        await sleep(50);
        t.eq("US all-closed: reveals cards and throttles polling to 5m (300000ms) instead of 15s",
          [doc.getElementById("us-market").hidden, activeIntervalMs, registeredMs.includes(15000)],
          [false, 300000, false]);

        // visibilitychange: hidden clears timer; visible re-checks immediately and upgrades to 15s when open
        hiddenFlag = true;
        doc.dispatchEvent(new window.Event("visibilitychange"));
        t.eq("US visibilitychange(hidden) clears active polling interval", activeIntervalMs, 0);

        const beforeVis = usFetchCount;
        mode = "open";
        hiddenFlag = false;
        doc.dispatchEvent(new window.Event("visibilitychange"));
        await sleep(50);
        t.eq("US visibilitychange(visible) re-checks quotes and switches to 15s interval once market opens",
          [usFetchCount, activeIntervalMs, doc.querySelector("#t-us button.us-card[data-symbol='ES=F'] .v").textContent.trim()],
          [beforeVis + 1, 15000, "6,055.00"]);
        t.eq("US throttling/recovery: zero errors", errors, []);
      } finally { dom.window.close(); }
    }

    // ── 週 K & 月 K: every panel redrawn with period-default ranges (W=1Y, M=5Y, D=3M) ──
    {
      const { dom, doc, window, errors } = await boot(asJs(META, D));
      try {
        const chart = window.echarts.getInstanceByDom(doc.getElementById("chart"));
        const day0 = chart.getOption().dataZoom[0];
        const weekOf = iso => { const d = new Date(iso + "T00:00:00Z");
          d.setUTCDate(d.getUTCDate() - (d.getUTCDay() + 6) % 7); return d.toISOString().slice(0, 10); };
        const monthOf = iso => iso.slice(0, 7);
        const wk = D.filter(r => weekOf(r.date) === weekOf(last.date));
        const nWeeks = new Set(D.map(r => weekOf(r.date))).size;
        const mo = D.filter(r => monthOf(r.date) === monthOf(last.date));
        const nMonths = new Set(D.map(r => monthOf(r.date))).size;
        const rangeState = () => [...doc.querySelectorAll("#seg-range button")]
          .map(b => [b.dataset.v, b.textContent.trim(), b.getAttribute("aria-pressed")]);

        doc.querySelector("#seg-period button[data-v='W']").click();
        let opt = chart.getOption();
        const k = opt.series[0];
        t.eq("週: dynamic range presets switch to 1Y/3Y/5Y with 1Y pressed",
          rangeState(), [["12", "1Y", "true"], ["36", "3Y", "false"], ["60", "5Y", "false"]]);
        t.eq("週: one bar per calendar week", k.data.length, nWeeks);
        const hi = Math.max(...wk.map(r => r.high)), lo = Math.min(...wk.map(r => r.low));
        t.ok("週: the last bar opens on the week's first session and closes on its last",
          JSON.stringify(k.data[nWeeks - 1]) === JSON.stringify([wk[0].open, last.close, lo, hi]),
          JSON.stringify(k.data[nWeeks - 1]));
        const turn = opt.series.find(s => s.name === "成交金額").data[nWeeks - 1];
        t.ok("週: turnover is the week's total",
          Math.abs(turn - wk.reduce((a, r) => a + r.turnoverYi, 0)) < 0.05, turn);
        const ratio = opt.series.find(s => s.name === "融資維持率").data[nWeeks - 1];
        const lastRatio = [...wk].reverse().find(r => r.marginRatio != null);
        t.eq("週: maintenance ratio is the week's last figure", ratio, lastRatio ? lastRatio.marginRatio : "-");
        t.ok("週: the index panel title says so", opt.title[0].text.includes("週"), opt.title[0].text);
        const w0 = opt.dataZoom[0];
        t.ok("週: defaults to about 1Y in view",
          w0.endValue === nWeeks - 1 && w0.endValue - w0.startValue >= 48 && w0.endValue - w0.startValue <= 55,
          `${w0.startValue}-${w0.endValue}`);
        doc.querySelector("#seg-range button[data-v='36']").click();
        const w3y = chart.getOption().dataZoom[0];
        t.ok("週: 3Y preset widens view beyond 1Y", w3y.startValue < w0.startValue && w3y.endValue === nWeeks - 1);
        doc.querySelector("#seg-period button[data-v='W']").click();
        t.eq("週: re-clicking 週 resets back to 1Y and re-presses 1Y",
          [chart.getOption().dataZoom[0].startValue, rangeState()[0][2]], [w0.startValue, "true"]);
        const tip = opt.tooltip[0].formatter([{ dataIndex: nWeeks - 1 }]);
        t.ok("週: tooltip names the week's span", tip.includes(wk[0].date.replace(/-/g, "/")) && tip.includes("週漲跌"));

        // A click picks the week's last session for the tiles.
        const g0 = chart.getModel().getComponent("grid", 0).coordinateSystem.getRect();
        const pickW = nWeeks - 5;
        const px = chart.convertToPixel({ xAxisIndex: 0 }, pickW);
        chart.getZr().trigger("click", { offsetX: px, offsetY: g0.y + g0.height / 2 });
        const target = D.filter(r => weekOf(r.date) === weekOf(chart.getOption().xAxis[0].data[pickW])).pop();
        t.eq("週: clicking a week reads the tiles as of its last session",
          tileText(doc, "加權指數").v, fmt(target.close, 2));

        // ── 月 K ──
        doc.querySelector("#seg-period button[data-v='M']").click();
        opt = chart.getOption();
        const km = opt.series[0];
        t.eq("月: dynamic range presets switch to 3Y/5Y/全部 with 5Y pressed",
          rangeState(), [["36", "3Y", "false"], ["60", "5Y", "true"], ["0", "全部", "false"]]);
        t.eq("月: one bar per calendar month", km.data.length, nMonths);
        const mHi = Math.max(...mo.map(r => r.high)), mLo = Math.min(...mo.map(r => r.low));
        t.ok("月: the last bar opens on the month's first session and closes on its last",
          JSON.stringify(km.data[nMonths - 1]) === JSON.stringify([mo[0].open, last.close, mLo, mHi]),
          JSON.stringify(km.data[nMonths - 1]));
        const mTurn = opt.series.find(s => s.name === "成交金額").data[nMonths - 1];
        t.ok("月: turnover is the month's total",
          Math.abs(mTurn - mo.reduce((a, r) => a + r.turnoverYi, 0)) < 0.05, mTurn);
        const mRatio = opt.series.find(s => s.name === "融資維持率").data[nMonths - 1];
        const lastMRatio = [...mo].reverse().find(r => r.marginRatio != null);
        t.eq("月: maintenance ratio is the month's last figure", mRatio, lastMRatio ? lastMRatio.marginRatio : "-");
        t.ok("月: the index panel title says so", opt.title[0].text.includes("月"), opt.title[0].text);
        const m0 = opt.dataZoom[0];
        const mSpanOk = nMonths > 62
          ? (m0.endValue === nMonths - 1 && m0.endValue - m0.startValue >= 57 && m0.endValue - m0.startValue <= 62)
          : (m0.start === 0 && m0.end === 100);
        t.ok("月: defaults to 5Y view (or full span if shorter)", mSpanOk, `${JSON.stringify(m0)} | nMonths=${nMonths}`);
        doc.querySelector("#seg-range button[data-v='0']").click();
        const mAll = chart.getOption().dataZoom[0];
        t.ok("月: 全部 quick range shows full span", mAll.start === 0 && mAll.end === 100);
        doc.querySelector("#seg-period button[data-v='M']").click();
        t.eq("月: re-clicking 月 resets back to 5Y and re-presses 5Y",
          [chart.getOption().dataZoom[0].startValue, rangeState()[1][2]], [m0.startValue, "true"]);
        const mTip = opt.tooltip[0].formatter([{ dataIndex: nMonths - 1 }]);
        const ymLabel = `${last.date.slice(0, 4)}/${last.date.slice(5, 7)} 月`;
        t.ok("月: tooltip names the month header and 月漲跌",
          mTip.includes(ymLabel) && mTip.includes("月漲跌"), mTip);
        t.eq("月: x-axis formats ticks as YYYY/MM",
          opt.xAxis[7].axisLabel.formatter("2026-10-30"), "2026/10");

        // Clicking a month bar picks its last trading session for the tiles
        const pickM = nMonths - 3;
        const pxM = chart.convertToPixel({ xAxisIndex: 0 }, pickM);
        chart.getZr().trigger("click", { offsetX: pxM, offsetY: g0.y + g0.height / 2 });
        const targetM = D.filter(r => monthOf(r.date) === monthOf(chart.getOption().xAxis[0].data[pickM])).pop();
        t.eq("月: clicking a month reads the tiles as of its last session",
          tileText(doc, "加權指數").v, fmt(targetM.close, 2));

        doc.querySelector("#seg-period button[data-v='D']").click();
        opt = chart.getOption();
        t.eq("日: back to one bar per session", opt.series[0].data.length, D.length);
        t.eq("日: restores default 3M view and 3M/6M/1Y presets with 3M pressed",
          [opt.dataZoom[0].startValue, opt.dataZoom[0].endValue, rangeState()],
          [day0.startValue, day0.endValue, [["3", "3M", "true"], ["6", "6M", "false"], ["12", "1Y", "false"]]]);
        t.ok("日: the picked session stays marked", opt.series[0].markLine.data.length === 1 &&
          opt.series[0].markLine.data[0].xAxis === targetM.date, JSON.stringify(opt.series[0].markLine.data));
        t.ok("no errors switching periods", errors.length === 0, errors.slice(0, 3).join(" || ") || "clean");
      } finally { dom.window.close(); }
    }

    // ── Lagging chip data is dated, not passed off as today's ────────────
    {
      const cut = D.map(r => ({ ...r }));
      const n = cut.length - 1;
      cut[n].marginRatio = null;
      cut[n].foreignTxNetOI = null;
      const { dom, doc, errors } = await boot(asJs(META, cut));
      const lagged = await boot(asJs(META, cut), `window.MARGIN_CALL=${JSON.stringify(
        { threshold: 130, days: [[cut[n - 1].date, 5, 100]] })};`);
      try {
        const lt = tileText(lagged.doc, "維持率低於 130% 檔數");
        t.ok("檔數 tile shows a tally from an earlier session, dated",
          lt.v === "5 / 100" && lt.n.includes(`資料日 ${cut[n - 1].date.slice(5).replace("-", "/")}`), `${lt.v} | ${lt.n}`);
      } finally { lagged.dom.window.close(); }
      try {
        const prevDate = cut[n - 1].date.slice(5).replace("-", "/");
        t.ok("維持率 tile names the earlier session it shows",
          tileText(doc, "融資維持率").n.includes(`資料日 ${prevDate}`),
          tileText(doc, "融資維持率").n);
        t.ok("期貨 tile names the earlier session it shows",
          tileText(doc, "外資台指期淨未平倉").n.includes(`資料日 ${prevDate}`));
        t.eq("檔數 tile without the tally shows a dash", tileText(doc, "維持率低於 130% 檔數").v, "—");
        t.ok("加權指數 tile carries no lag note", !tileText(doc, "加權指數").n.includes("資料日"));
        t.ok("no errors with lagging fields", errors.length === 0, errors.slice(0, 3).join(" || ") || "clean");
      } finally { dom.window.close(); }
    }

    // ── R2/R3/R4 tiles, #seg-desk split, #seg-fut-desk, #t-pulse & legacy fallback ─
    {
      const enriched = D.map((r, i) => i < D.length - 25 ? { ...r } : {
        ...r,
        dealerPropNetYi: 12.5,
        dealerHedgeNetYi: -6.2,
        shortBalanceLots: 220000 + i,
        shortChangeLots: 1500,
        sblShortBalanceLots: 11500000,
        sblShortSellLots: 420000,
        dayTradePct: 33.4,
        trustTxNetOI: 18500 + (i - (D.length - 25)) * 10,
        dealerTxNetOI: -4200,
        foreignTxLongOI: 42000,
        foreignTxShortOI: 139085,
        trustTxLongOI: 31000,
        trustTxShortOI: 12500,
        dealerTxLongOI: 9000,
        dealerTxShortOI: 13200,
        tpexClose: 254.6 + (i - (D.length - 25)) * 0.4,
        tpexTurnoverYi: 980.5,
        tpexDayTradePct: 31.2,
        advancing: 920,
        declining: 710,
        flat: 85,
        limitUp: 24,
        limitDown: 3,
        medianChgPct: 0.42
      });
      const scPulse = {
        date: last.date,
        cols: ["code", "name", "close", "chgPct", "f1", "t1", "warnDispose", "punishDaysLeft", "fullDelivery"],
        rows: [
          ["2330", "台積電", 1000, 2.5, 5000, 1200, 0, null, 0],
          ["2317", "鴻海", 200, -1.2, -8000, -900, 1, null, 0],
          ["2454", "聯發科", 1200, 0, 1000, 300, 0, 2, 0],
          ["9103", "全額股", 15, -2.0, -100, 0, 0, 0, 1]
        ]
      };
      const pulseMock = {
        date: last.date,
        breadth: {
          total: 1929, up: 526, down: 1253, flat: 150, limitUp: 36, limitDown: 27, medianPct: -0.69,
          bins: [
            { label: "<-9%", count: 30 }, { label: "-9~-6%", count: 52 }, { label: "-6~-3%", count: 176 },
            { label: "-3~0%", count: 995 }, { label: "0%", count: 150 }, { label: "0~3%", count: 411 },
            { label: "3~6%", count: 57 }, { label: "6~9%", count: 20 }, { label: ">9%", count: 38 }
          ],
          twse: { total: 1075, up: 260, down: 738, flat: 77, limitUp: 16, limitDown: 7, medianPct: -0.76 },
          tpex: { total: 854, up: 266, down: 515, flat: 73, limitUp: 20, limitDown: 20, medianPct: -0.55 }
        }
      };
      const { dom, doc, window, errors } = await boot(asJs(META, enriched), "",
        `window.SCREENER=${JSON.stringify(scPulse)};`, null, 1200,
        `window.MARKET_PULSE=${JSON.stringify(pulseMock)};`);
      try {
        t.eq("R2-R4: KPI group counts are [4, 4, 3, 2] with TPEx moved into quote bar",
          ["t-index", "t-flow", "t-margin", "t-fut"].map(id => doc.querySelectorAll(`#${id} .kpi`).length),
          [4, 4, 3, 2]);
        const tpTile = tileText(doc, "櫃買指數");
        t.ok("R4: TPEx tile sits in top quote bar with close, turnover and tpex.html link",
          tpTile && tpTile.v.includes("264.20") && tpTile.n.includes("成交 981 億") &&
          !!doc.querySelector('#t-index a[href="tpex.html"]'),
          tpTile && `${tpTile.v} | ${tpTile.n}`);
        const groupOrder = [...doc.querySelectorAll(".groups > section")].map(s => s.id || s.className);
        t.ok("layout: sidebar omits #g-breadth, starts with 三大法人, and places 借券賣出與當沖 after 期貨多空",
          !doc.getElementById("g-breadth") &&
          groupOrder[0].includes("g-flow") &&
          groupOrder.indexOf("g-credit") > groupOrder.findIndex(x => x.includes("g-fut")) &&
          groupOrder.indexOf("g-disposal") > groupOrder.indexOf("g-credit"),
          groupOrder.join(", "));
        const dealerSub = tileText(doc, "自營商").n;
        t.ok("自營商 tile on index.html stays concise without 自行/避險 split",
          !dealerSub.includes("自行") && !dealerSub.includes("避險"), dealerSub);
        const marginSub = tileText(doc, "融資餘額（排除 ETF）").n;
        t.ok("R2: 融資餘額 tile subtext includes 融券張數 and change",
          marginSub.includes("融券") && marginSub.includes("+1,500"), marginSub);
        const futTile = tileText(doc, "外資台指期淨未平倉").n;
        const fut20Tile = tileText(doc, "近 20 日增減").n;
        t.ok("R3: futures tiles show long/short OI and trust/dealer net OI",
          futTile.includes("多 42,000 / 空 139,085") &&
          fut20Tile.includes("投信 +18,740") && fut20Tile.includes("自營 -4,200"),
          `${futTile} | ${fut20Tile}`);

        const chart = window.echarts.getInstanceByDom(doc.getElementById("chart"));
        t.eq("R2-R4: MarketChart keeps 8 grids and 12 series",
          [chart.getOption().grid.length, chart.getOption().series.length], [8, 12]);
        t.ok("#seg-desk on index.html omits 自行/避險 buttons (kept in market.html#flows)",
          !doc.querySelector("#seg-desk button[data-v='dealerProp']") &&
          !doc.querySelector("#seg-desk button[data-v='dealerHedge']"));
        const tipHtml = chart.getOption().tooltip[0].formatter([{ dataIndex: enriched.length - 1 }]);
        t.ok("chart tooltip on index.html stays concise without extra credit/TPEx/other-desk rows",
          tipHtml.includes("外資台指期淨未平倉") &&
          !tipHtml.includes("投信台指期淨未平倉") &&
          !tipHtml.includes("自營商台指期淨未平倉") &&
          !tipHtml.includes("自營自行") && !tipHtml.includes("自營避險") &&
          !tipHtml.includes("融券餘額") && !tipHtml.includes("借券賣出餘額") &&
          !tipHtml.includes("當沖比") && !tipHtml.includes("櫃買指數"));

        const futSeg = doc.getElementById("seg-fut-desk");
        t.ok("R3: #seg-fut-desk reveals when trust/dealer OI exists", !futSeg.hidden);
        futSeg.querySelector("button[data-v='trust']").click();
        let futOpt = chart.getOption();
        t.ok("R3: #seg-fut-desk trust switches panel title and series",
          futOpt.title.some(x => x.text === "投信台指期淨未平倉（口）") &&
          futOpt.series[7].name === "投信台指期淨未平倉" &&
          futOpt.series[7].data[enriched.length - 1] === enriched[enriched.length - 1].trustTxNetOI);
        futSeg.querySelector("button[data-v='dealer']").click();
        futOpt = chart.getOption();
        t.ok("R3: #seg-fut-desk dealer switches panel title and series",
          futOpt.title.some(x => x.text === "自營商台指期淨未平倉（口）") &&
          futOpt.series[7].data[enriched.length - 1] === -4200);
        futSeg.querySelector("button[data-v='foreign']").click();

        const gCredit = doc.getElementById("g-credit");
        const gDisposal = doc.getElementById("g-disposal");
        t.ok("R2/R1: sidebar groups render SBL/day-trade and disposal counts",
          !gCredit.hidden && !gDisposal.hidden &&
          gCredit.textContent.includes("當沖 33.4%") &&
          gDisposal.textContent.includes("明日預警 1") &&
          gDisposal.textContent.includes("即將出關 2") &&
          gDisposal.textContent.includes("全額交割 1"),
          [gCredit.textContent, gDisposal.textContent].join(" | "));

        const bw = doc.getElementById("breadth-wrap");
        const bChart = window.echarts.getInstanceByDom(doc.getElementById("breadth-chart"));
        const bOpt = bChart && bChart.getOption();
        const bLabels = bOpt ? bOpt.xAxis[0].data : [];
        const bVals = bOpt ? bOpt.series[0].data.map(d => d.value) : [];
        t.ok("R4: #breadth-wrap places chart in left .breadth-main and 4 KPIs + TWSE/TPEx split cards in right .breadth-side",
          !bw.hidden &&
          !!bw.querySelector(".breadth-main #breadth-chart") &&
          bw.querySelectorAll(".breadth-side #breadth-kpis .kpi").length === 4 &&
          bw.querySelectorAll(".breadth-side #breadth-split .split-card").length === 2 &&
          doc.getElementById("breadth-split").textContent.includes("上市普通股（TWSE）") &&
          doc.getElementById("breadth-split").textContent.includes("上櫃普通股（TPEx）") &&
          !!bChart);
        const merged = [["跌停", "<-6%", "-6~-3%", "-3~0%", "0%", "0~3%", "3~6%", ">6%", "漲停"],
          [27, 55, 176, 995, 150, 411, 57, 22, 36]];
        t.eq("breadth chart: oldest 9-bin data splits out limits and merges the ±6% tails", [bLabels, bVals], merged);
        t.eq("R2-R4: zero errors", errors, []);
      } finally { dom.window.close(); }

      // The same distribution as files with split ±9% tails and as current files store it
      const mid = [["-6~-3%", 176], ["-3~0%", 995], ["0%", 150], ["0~3%", 411], ["3~6%", 57]];
      for(const [name, pairs] of [
        ["11-bin", [["跌停", 27], ["<-9%", 3], ["-9~-6%", 52], ...mid, ["6~9%", 20], [">9%", 2], ["漲停", 36]]],
        ["current", [["跌停", 27], ["<-6%", 55], ...mid, [">6%", 22], ["漲停", 36]]]
      ]){
        const pulse = { ...pulseMock, breadth: { ...pulseMock.breadth, bins: pairs.map(([label, count]) => ({ label, count })) } };
        const d = await boot(asJs(META, enriched), "", "", null, 1200, `window.MARKET_PULSE=${JSON.stringify(pulse)};`);
        try {
          const o = d.window.echarts.getInstanceByDom(d.doc.getElementById("breadth-chart")).getOption();
          t.eq(`breadth chart: ${name} data shows merged ±6% tails`,
            [o.xAxis[0].data, o.series[0].data.map(x => x.value)],
            [["跌停", "<-6%", "-6~-3%", "-3~0%", "0%", "0~3%", "3~6%", ">6%", "漲停"],
              [27, 55, 176, 995, 150, 411, 57, 22, 36]]);
        } finally { d.dom.window.close(); }
      }

      // Optimized home page: SCREENER_FOCUS.disposalSummary drives disposal sidebar card & hides when viewing earlier dates
      const focusJs = `window.SCREENER_FOCUS=${JSON.stringify({
        date: last.date, up: 2, down: 1, flat: 0,
        lists: { fBuy: [], fSell: [], tBuy: [], tSell: [] },
        disposalSummary: { date: last.date, warnN: 3, exitN: 2, fdN: 1 }
      })};`;
      const optDom = await boot(asJs(META, enriched), "", focusJs);
      try {
        const gDisp = optDom.doc.getElementById("g-disposal");
        t.ok("SCREENER_FOCUS: renders disposal sidebar group without full SCREENER",
          !gDisp.hidden &&
          gDisp.textContent.includes("明日預警 3") &&
          gDisp.textContent.includes("即將出關 2") &&
          gDisp.textContent.includes("全額交割 1"));
        t.ok("without MARKET_PULSE, #breadth-wrap stays hidden",
          optDom.doc.getElementById("breadth-wrap").hidden);
        optDom.doc.getElementById("d-prev").click();
        t.ok("SCREENER_FOCUS: hides disposal sidebar group when ds.date > latestDate (historical view)",
          gDisp.hidden);
        optDom.doc.getElementById("d-latest").click();
        t.ok("SCREENER_FOCUS: restores disposal sidebar group when returning to latest session",
          !gDisp.hidden);
        t.eq("SCREENER_FOCUS: zero errors", optDom.errors, []);
      } finally { optDom.dom.window.close(); }

      // Legacy snapshot fallback: all R2/R3/R4 fields null/absent
      const legacy = D.slice(-60).map(r => ({
        date: r.date, open: r.open, high: r.high, low: r.low, close: r.close,
        turnoverYi: r.turnoverYi, foreignNetYi: r.foreignNetYi, trustNetYi: r.trustNetYi, dealerNetYi: r.dealerNetYi,
        marginBalanceYi: r.marginBalanceYi, marginRatio: r.marginRatio,
        marginBalanceExEtfYi: r.marginBalanceExEtfYi, marginRatioExEtf: r.marginRatioExEtf,
        foreignTxNetOI: r.foreignTxNetOI
      }));
      const leg = await boot(asJs(META, legacy));
      try {
        t.ok("legacy fallback: #g-credit, #g-disposal, #breadth-wrap and #seg-fut-desk stay hidden",
          leg.doc.getElementById("g-credit").hidden &&
          leg.doc.getElementById("g-disposal").hidden &&
          leg.doc.getElementById("breadth-wrap").hidden &&
          leg.doc.getElementById("seg-fut-desk").hidden);
        t.eq("legacy fallback: KPI counts are [3, 4, 3, 2]",
          ["t-index", "t-flow", "t-margin", "t-fut"].map(id => leg.doc.querySelectorAll(`#${id} .kpi`).length),
          [3, 4, 3, 2]);
        const legChart = leg.window.echarts.getInstanceByDom(leg.doc.getElementById("chart"));
        const legOpt = legChart.getOption();
        t.eq("legacy fallback: chart keeps 8 grids, 12 series, and 外資台指期 title",
          [legOpt.grid.length, legOpt.series.length, legOpt.title.some(x => x.text === "外資台指期淨未平倉（口）")],
          [8, 12, true]);
        t.eq("legacy fallback: zero errors", leg.errors, []);
      } finally { leg.dom.window.close(); }
    }

    // ── Direct terminal landing: zero #cover gatekeeping modal & hidden #seg-fut-desk guard ─
    {
      const { dom, doc, errors } = await boot(asJs(META, D));
      try {
        t.ok("index.html has zero #cover gatekeeping modal, reopen chrome, or body scroll lock",
          !doc.getElementById("cover") &&
          !doc.getElementById("cover-reopen") &&
          !doc.getElementById("cover-reopen-wrap") &&
          !doc.querySelector(".cover-backdrop, .qspec") &&
          doc.body.style.overflow === "" &&
          !doc.getElementById("app").hidden);
        const futSeg = doc.getElementById("seg-fut-desk");
        const hasMultiFut = D.some(r => r.trustTxNetOI != null || r.dealerTxNetOI != null);
        t.eq("#seg-fut-desk inline display mirrors hasMultiFut so it never overlaps .legend",
          [futSeg.hidden, futSeg.style.display],
          [!hasMultiFut, hasMultiFut ? "" : "none"]);
        t.ok("no errors on clean landing", errors.length === 0, errors.join(" || ") || "clean");
      } finally { dom.window.close(); }
    }

    // ── Live TAIEX K-bar updates (append, in-place, zoom, gaps, weekly, historical) ─
    {
      const nextBizDay = iso => {
        const dt = new Date(iso + "T00:00:00Z");
        do { dt.setUTCDate(dt.getUTCDate() + 1); } while (dt.getUTCDay() === 0 || dt.getUTCDay() === 6);
        return dt.toISOString().slice(0, 10);
      };
      const liveDate = nextBizDay(last.date);
      let liveResp = {
        taiex: {
          symbol: "^TWII", price: last.close + 120, prevClose: last.close,
          change: 120, changePct: +(120 / last.close * 100).toFixed(2),
          open: last.close + 30, high: last.close + 160, low: last.close - 20,
          volumeLots: null, state: "regular", date: liveDate, timeText: "10:15"
        },
        tpex: {
          symbol: "^TWOII", price: 270.5, prevClose: 268.0, change: 2.5, changePct: 0.93,
          open: 268.5, high: 271.0, low: 267.8, volumeLots: null,
          state: "regular", date: liveDate, timeText: "10:15"
        }
      };
      let pollTick = null;
      const { dom, doc, window, errors } = await boot(asJs(META, D), "", "", win => {
        const origSetTimeout = win.setTimeout.bind(win);
        win.setTimeout = (fn, ms, ...args) => {
          if (ms === 15000) {
            pollTick = fn;
            return 999991;
          }
          return origSetTimeout(fn, ms, ...args);
        };
        win.fetch = async url => {
          const u = new URL(String(url), "http://localhost");
          if (u.pathname === "/api/tw-quote" && u.searchParams.get("type") === "index") {
            return { ok: true, status: 200, json: async () => liveResp };
          }
          return { ok: false, status: 404, json: async () => ({}) };
        };
      });
      try {
        const chart = window.echarts.getInstanceByDom(doc.getElementById("chart"));
        let opt = chart.getOption();
        const k0 = opt.series[0];
        const liveIdx = D.length;
        t.eq("[live K-bar] appends exactly one TAIEX bar without mutating window.TAIEX_DATA",
          [k0.data.length, window.TAIEX_DATA.length, opt.xAxis[0].data[liveIdx]],
          [D.length + 1, D.length, liveDate]);
        t.eq("[live K-bar] live candle OHLC matches [open, close, low, high]",
          k0.data[liveIdx], [liveResp.taiex.open, liveResp.taiex.price, liveResp.taiex.low, liveResp.taiex.high]);
        const expectedMa5 = +((D.slice(-4).reduce((a, r) => a + r.close, 0) + liveResp.taiex.price) / 5).toFixed(2);
        const ma5Series = opt.series.find(s => s.name === "MA5");
        t.eq("[live K-bar] MA5 tail recalculates with live close", ma5Series.data[liveIdx], expectedMa5);
        t.eq("[live K-bar] turnover, desk flow, margin, and futures panels stay honest '-' gaps",
          [
            opt.series.find(s => s.name === "成交金額").data[liveIdx],
            opt.series.find(s => s.name === "外資買賣超").data[liveIdx],
            opt.series.find(s => s.name === "融資增減").data[liveIdx],
            opt.series.find(s => s.name === "融資餘額").data[liveIdx],
            opt.series.find(s => s.name === "融資維持率").data[liveIdx],
            opt.series.find(s => s.name === "外資台指期淨未平倉").data[liveIdx]
          ],
          ["-", "-", "-", "-", "-", "-"]);
        t.eq("[live K-bar] tail-pinned zoom advances to include the appended bar",
          opt.dataZoom[0].endValue, liveIdx);

        // Pan left to a custom historical zoom window, then trigger 15s poll with updated live OHLC
        chart.dispatchAction({ type: "dataZoom", startValue: 100, endValue: 220 });
        await sleep(30);
        const p2 = last.close + 210;
        liveResp = {
          ...liveResp,
          taiex: {
            ...liveResp.taiex, price: p2, change: 210, high: last.close + 235,
            low: last.close - 25, timeText: "10:30"
          }
        };
        t.ok("[live K-bar] 15s poll timer scheduled during regular hours", typeof pollTick === "function");
        pollTick();
        await sleep(60);
        opt = chart.getOption();
        t.eq("[live K-bar] repeated 15s poll updates tail in-place without duplicating bars",
          [opt.series[0].data.length, opt.series[0].data[liveIdx]],
          [D.length + 1, [liveResp.taiex.open, p2, liveResp.taiex.low, liveResp.taiex.high]]);
        const expectedMa5Tick2 = +((D.slice(-4).reduce((a, r) => a + r.close, 0) + p2) / 5).toFixed(2);
        t.eq("[live K-bar] MA5 tail updates on 15s poll",
          opt.series.find(s => s.name === "MA5").data[liveIdx], expectedMa5Tick2);
        t.eq("[live K-bar] custom user zoom window is preserved across 15s polls",
          [opt.dataZoom[0].startValue, opt.dataZoom[0].endValue], [100, 220]);

        // Historical date view (d-prev) is never disrupted by live polls
        doc.getElementById("d-prev").click();
        await sleep(30);
        const prevDate = D[D.length - 2].date;
        const prevCloseTxt = fmt(D[D.length - 2].close, 2);
        liveResp = {
          ...liveResp,
          taiex: { ...liveResp.taiex, price: last.close + 250, change: 250, high: last.close + 260, timeText: "10:45" }
        };
        pollTick();
        await sleep(60);
        opt = chart.getOption();
        t.eq("[live K-bar] viewing d-prev keeps historical date, tile close, and chart markLine",
          [doc.getElementById("d-pick").value, tileText(doc, "加權指數").v,
           opt.series[0].markLine.data[0] && opt.series[0].markLine.data[0].xAxis],
          [prevDate, prevCloseTxt, prevDate]);
        doc.getElementById("d-latest").click();
        await sleep(30);

        // Weekly K merges/appends live TAIEX bar cleanly and updates weekly MA5
        doc.querySelector("#seg-period button[data-v='W']").click();
        await sleep(30);
        const wkBefore = chart.getOption();
        const wkTailIdx = wkBefore.series[0].data.length - 1;
        t.eq("[live K-bar] 週 K tail close reflects live TAIEX price",
          wkBefore.series[0].data[wkTailIdx][1], liveResp.taiex.price);
        liveResp = {
          ...liveResp,
          taiex: { ...liveResp.taiex, price: last.close + 300, change: 300, high: last.close + 315, timeText: "11:00" }
        };
        pollTick();
        await sleep(60);
        const wkAfter = chart.getOption();
        t.eq("[live K-bar] 週 K updates tail in-place on live poll without duplicating weeks",
          [wkAfter.series[0].data.length, wkAfter.series[0].data[wkTailIdx][1], wkAfter.series[0].data[wkTailIdx][3]],
          [wkBefore.series[0].data.length, liveResp.taiex.price, Math.max(wkBefore.series[0].data[wkTailIdx][3], liveResp.taiex.high)]);

        // Monthly K merges/appends live TAIEX bar cleanly without duplicating months
        doc.querySelector("#seg-period button[data-v='M']").click();
        await sleep(30);
        const moBefore = chart.getOption();
        const moTailIdx = moBefore.series[0].data.length - 1;
        t.eq("[live K-bar] 月 K tail close reflects live TAIEX price",
          moBefore.series[0].data[moTailIdx][1], liveResp.taiex.price);
        liveResp = {
          ...liveResp,
          taiex: { ...liveResp.taiex, price: last.close + 340, change: 340, high: last.close + 360, timeText: "11:15" }
        };
        pollTick();
        await sleep(60);
        const moAfter = chart.getOption();
        t.eq("[live K-bar] 月 K updates tail in-place on live poll without duplicating months",
          [moAfter.series[0].data.length, moAfter.series[0].data[moTailIdx][1], moAfter.series[0].data[moTailIdx][3]],
          [moBefore.series[0].data.length, liveResp.taiex.price, Math.max(moBefore.series[0].data[moTailIdx][3], liveResp.taiex.high)]);
        t.eq("[live K-bar] zero errors", errors, []);
      } finally { dom.window.close(); }

      // Direct mc.updateLiveBar() same-date regular vs closed behavior
      const { dom: dom2, doc: doc2, window: win2, errors: err2 } = await boot(asJs(META, D));
      try {
        const el = doc2.createElement("div");
        doc2.body.appendChild(el);
        const mc2 = win2.MarketChart.create({ el, rows: D, futures: true, ma: true, periods: true });
        mc2.setView(mc2.latest(6));
        mc2.render();
        const origTail = mc2.chart.getOption().series[0].data[D.length - 1];
        const closedIgnored = mc2.updateLiveBar({
          date: last.date, open: last.open + 5, high: last.high + 5, low: last.low - 5, close: last.close + 5, state: "closed"
        });
        t.eq("[live K-bar] same-date closed quote is ignored by mc.updateLiveBar",
          [closedIgnored, mc2.N, mc2.chart.getOption().series[0].data[D.length - 1]],
          [false, D.length, origTail]);
        const sameReg = mc2.updateLiveBar({
          date: last.date, open: last.open + 10, high: last.high + 50, low: last.low - 10, close: last.close + 40, state: "regular"
        });
        const sameOpt = mc2.chart.getOption();
        t.eq("[live K-bar] same-date regular quote updates tail OHLC in-place without duplicating bars",
          [sameReg, mc2.N, sameOpt.series[0].data[D.length - 1]],
          [true, D.length, [last.open + 10, last.close + 40, Math.min(last.low - 10, last.open + 10, last.close + 40),
            Math.max(last.high + 50, last.open + 10, last.close + 40)]]);
        t.eq("[live K-bar] direct updateLiveBar zero errors", err2, []);
      } finally { dom2.window.close(); }
    }

    // ── No data: the banner, not an empty shell ──────────────────────────
    {
      const { dom, doc } = await boot(asJs({}, []));
      try {
        t.ok("no data: error banner shown and app kept hidden",
          !doc.getElementById("error").hidden && doc.getElementById("app").hidden);
      } finally { dom.window.close(); }
    }
  }
};
