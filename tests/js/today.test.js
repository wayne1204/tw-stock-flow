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

async function boot(dataJs, marginCallJs = "") {
  const { JSDOM, VirtualConsole } = require("jsdom");
  const errors = [];
  const vc = new VirtualConsole();
  vc.on("jsdomError", e => errors.push("jsdomError: " + (e.stack || e.message)));
  vc.on("error", (...a) => errors.push("console.error: " + a.join(" ")));
  vc.on("warn", (...a) => errors.push("console.warn: " + a.join(" ")));
  const dom = new JSDOM(buildHtml(dataJs, "index.html", marginCallJs), {
    runScripts: "dangerously", pretendToBeVisual: true, virtualConsole: vc,
    url: "http://localhost/index.html"
  });
  await sleep(1200);
  return { dom, doc: dom.window.document, window: dom.window, errors };
}

const tileText = (doc, label) => {
  const k = [...doc.querySelectorAll(".kpi")].find(x => x.querySelector(".k").textContent === label);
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
      const { dom, doc, window, errors } = await boot(asJs(META, D),
        `window.MARGIN_CALL=${JSON.stringify(MC)};`);
      try {
        t.ok("no uncaught errors or console errors/warnings", errors.length === 0,
          errors.slice(0, 3).join(" || ") || "clean");
        t.ok("app is revealed and the error banner hidden",
          !doc.getElementById("app").hidden && doc.getElementById("error").hidden);
        t.eq("大盤今日 tab is current",
          doc.querySelector('.tabs a[aria-current="page"]').getAttribute("href"), "index.html");

        const groups = ["t-index", "t-flow", "t-margin", "t-fut"].map(id => doc.querySelectorAll(`#${id} .kpi`).length);
        t.eq("tile groups: index 3, 法人 4, 融資 3, 期貨 2", groups, [3, 4, 3, 2]);
        t.ok("every tile has a value", [...doc.querySelectorAll(".kpi .v")].every(v => v.textContent.trim()));

        t.eq("加權指數 tile shows the latest close", tileText(doc, "加權指數").v, fmt(last.close, 2));
        const fx = tileText(doc, "外資");
        t.eq("外資 tile shows the latest net", fx.v, (last.foreignNetYi > 0 ? "+" : "") + fmt(last.foreignNetYi, 1) + " 億");
        t.ok("外資 tile is coloured by sign", fx.cls.includes(last.foreignNetYi >= 0 ? "pos" : "neg"), fx.cls);
        const ratioOf = [...D].reverse().find(r => r.marginRatio !== null && r.marginRatio !== undefined);
        const ra = tileText(doc, "融資維持率");
        t.eq("維持率 tile shows the ratio", ra && ra.v, `${fmt(ratioOf.marginRatio, 1)}%`);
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

        const chart = window.echarts.getInstanceByDom(doc.getElementById("chart"));
        const opt = chart.getOption();
        t.eq("eight panels (seven market panels + futures)", opt.grid.length, 8);
        t.eq("eight series plus four MAs, no band hosts", opt.series.length, 12);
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

        const dz = opt.dataZoom[0];
        const span = Date.parse(D[dz.endValue].date) - Date.parse(D[dz.startValue].date);
        t.ok("opens on about the last six months", dz.endValue === D.length - 1 &&
          span > 150 * 864e5 && span < 190 * 864e5, `${D[dz.startValue].date} → ${D[dz.endValue].date}`);

        const tip = opt.tooltip[0].formatter([{ dataIndex: D.length - 1 }]);
        t.ok("tooltip includes the futures position", tip.includes("外資台指期淨未平倉"));

        doc.querySelector("#seg-etf button[data-v='excl']").click();
        const bal = chart.getOption().series.find(s => s.name === "融資餘額");
        t.ok("排除 ETF switches the chart's balance series",
          bal.data[D.length - 1] === (last.marginBalanceExEtfYi ?? "-"));
        doc.querySelector("#seg-chart button[data-v='line']").click();
        t.eq("chart type toggles to a line", chart.getOption().series[0].type, "line");
        t.ok("…and drops the MAs and their legend", !chart.getOption().series.some(x => x.name === "MA5") &&
          !(chart.getOption().legend || []).length);
        t.eq("…and keeps the six-month view", chart.getOption().dataZoom[0].startValue, dz.startValue);

        // ── Clicking a session reads the tiles as of that day ──
        const pick = D.length - 30;
        const g0 = chart.getModel().getComponent("grid", 0).coordinateSystem.getRect();
        const px = chart.convertToPixel({ xAxisIndex: 0 }, pick);
        chart.getZr().trigger("click", { offsetX: px, offsetY: g0.y + g0.height / 2 });
        t.eq("clicked session's close fills the 加權指數 tile",
          tileText(doc, "加權指數").v, fmt(D[pick].close, 2));
        t.ok("meta line names the clicked session", doc.getElementById("meta").textContent
          .startsWith(D[pick].date.replace(/-/g, "/")), doc.getElementById("meta").textContent);
        const btn = doc.getElementById("btn-latest");
        t.ok("回到最新 button appears", !btn.hidden);
        const ml = chart.getOption().series[0].markLine;
        t.ok("chart marks the clicked session", ml && ml.data.length === 1, JSON.stringify(ml && ml.data));
        btn.click();
        t.eq("回到最新 restores the newest close", tileText(doc, "加權指數").v, fmt(last.close, 2));
        t.ok("…hides the button and clears the mark",
          btn.hidden && !chart.getOption().series[0].markLine.data.length);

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
        t.ok("no errors after interacting", errors.length === 0, errors.slice(0, 3).join(" || ") || "clean");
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
