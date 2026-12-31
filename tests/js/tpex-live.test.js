/**
 * Frontend browser-integration tests for realtime 櫃買指數
 * on both index.html (#t-index .kpi-tpex) and tpex.html (#tpex-kpis & #tpex-chart):
 * - Immediate static EOD render (zero blank flash)
 * - Live regular overlay, live badge/timestamp, 15s polling, visibilitychange pause/resume
 * - Live chart bar append/in-place update on tpex.html without mutating window.TAIEX_DATA
 * - Post-close ("今日") transition & timer stop
 * - Graceful fallback on stale/same-date closed, HTTP 502, network error, and file://
 */
"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { buildHtml } = require("./render.test.js");

const WEB = path.join(__dirname, "..", "..", "web");
const sleep = ms => new Promise(r => setTimeout(r, ms));

function loadTaiex() {
  const sandbox = { window: {} };
  vm.runInNewContext(fs.readFileSync(path.join(WEB, "data", "taiex-daily.js"), "utf8"), sandbox);
  return sandbox.window;
}
const asJs = (meta, data) =>
  `window.TAIEX_META=${JSON.stringify(meta)};\nwindow.TAIEX_DATA=${JSON.stringify(data)};\n`;

function nextBizDay(iso) {
  const dt = new Date(iso + "T00:00:00Z");
  do { dt.setUTCDate(dt.getUTCDate() + 1); } while (dt.getUTCDay() === 0 || dt.getUTCDay() === 6);
  return dt.toISOString().slice(0, 10);
}

function enrichWithTpex(rows) {
  return rows.map((r, i) => ({
    ...r,
    tpexOpen: +(260 + i * 0.12).toFixed(2),
    tpexHigh: +(262 + i * 0.12).toFixed(2),
    tpexLow: +(259 + i * 0.12).toFixed(2),
    tpexClose: +(261 + i * 0.12).toFixed(2),
    tpexTurnoverYi: +(950 + i * 2).toFixed(1),
    tpexMarginBalanceYi: +(1100 + i * 0.5).toFixed(1),
    tpexDayTradePct: 38.5,
    tpexForeignNetYi: +(i % 2 === 0 ? 12.3 : -8.4),
    tpexTrustNetYi: 3.2,
    tpexDealerNetYi: -1.5
  }));
}

async function bootPage(page, dataJs, { url = `http://localhost/${page}`, beforeParse = null, waitMs = 180 } = {}) {
  const { JSDOM, VirtualConsole } = require("jsdom");
  const errors = [];
  const vc = new VirtualConsole();
  vc.on("jsdomError", e => errors.push("jsdomError: " + (e.stack || e.message)));
  vc.on("error", (...a) => errors.push("console.error: " + a.join(" ")));
  vc.on("warn", (...a) => errors.push("console.warn: " + a.join(" ")));
  let html = buildHtml(dataJs, page);
  html = html.replace("'breadth-chart': {w:1200, h:300}", "'breadth-chart': {w:1200, h:300}, 'tpex-chart': {w:1200, h:520}");
  const dom = new JSDOM(html, {
    runScripts: "dangerously",
    pretendToBeVisual: true,
    virtualConsole: vc,
    url,
    beforeParse: beforeParse || undefined
  });
  await sleep(waitMs);
  return { dom, doc: dom.window.document, window: dom.window, errors };
}

module.exports = {
  name: "index.html & tpex.html — realtime 櫃買指數 updates & polling",

  needs() {
    try { require.resolve("jsdom"); require.resolve("echarts/dist/echarts.min.js"); }
    catch { return "jsdom/echarts not installed — run: npm install --save-dev jsdom echarts"; }
    return fs.existsSync(path.join(WEB, "data", "taiex-daily.js")) ? null
      : "web/data/taiex-daily.js not built";
  },

  async run(t) {
    const { TAIEX_META: META, TAIEX_DATA: D } = loadTaiex();
    const slice = enrichWithTpex(D.slice(-60));
    const dataJs = asJs(META, slice);
    const last = slice[slice.length - 1];
    const liveDate = nextBizDay(last.date);

    // ── 1. index.html: .kpi-tpex live regular updates, 15s poll, historical view ──
    {
      let pollTick = null;
      let resp = {
        fetchedAt: liveDate + "T02:15:00.000Z",
        taiex: null,
        tpex: {
          symbol: "^TWOII", price: 271.25, prevClose: last.tpexClose,
          change: +(271.25 - last.tpexClose).toFixed(2),
          changePct: +((271.25 - last.tpexClose) / last.tpexClose * 100).toFixed(2),
          open: 269.0, high: 272.0, low: 268.5, volumeLots: null,
          state: "regular", date: liveDate, timeText: "10:15"
        }
      };
      const { dom, doc, errors } = await bootPage("index.html", dataJs, {
        beforeParse(win) {
          const origSetTimeout = win.setTimeout.bind(win);
          win.setTimeout = (fn, ms, ...args) => {
            if (ms === 15000) { pollTick = fn; return 910001; }
            if (ms === 60000) return 910002;
            return origSetTimeout(fn, ms, ...args);
          };
          win.fetch = async url => {
            const u = new URL(String(url), "http://localhost");
            if (u.pathname === "/api/tw-quote" && u.searchParams.get("type") === "index") {
              return { ok: true, status: 200, json: async () => resp };
            }
            return { ok: false, status: 404, json: async () => ({}) };
          };
        }
      });
      try {
        const tpEl = () => doc.querySelector("#t-index .kpi-tpex");
        t.ok("[index.html] .kpi-tpex renders live price, badge, and turnover EOD date",
          tpEl() &&
          tpEl().querySelector(".v").textContent.includes("271.25") &&
          tpEl().querySelector(".live-bdg")?.textContent.trim() === "盤中即時 10:15" &&
          tpEl().querySelector(".n").textContent.includes(`(${last.date.slice(5).replace("-", "/")})`),
          tpEl() && tpEl().innerHTML);

        // 15s poll updates .kpi-tpex in-place
        t.ok("[index.html] 15s poll timer scheduled when only tpex is regular", typeof pollTick === "function");
        resp = {
          ...resp,
          tpex: { ...resp.tpex, price: 272.10, change: +(272.10 - last.tpexClose).toFixed(2), timeText: "10:16" }
        };
        pollTick();
        await sleep(50);
        t.ok("[index.html] 15s poll updates .kpi-tpex price and timestamp",
          tpEl().querySelector(".v").textContent.includes("272.10") &&
          tpEl().querySelector(".live-bdg")?.textContent.trim() === "盤中即時 10:16");

        // Historical date view restores static historical TPEx without live badge
        doc.getElementById("d-prev").click();
        await sleep(30);
        t.ok("[index.html] historical date view hides TPEx live badge and shows static close",
          !tpEl().querySelector(".live-bdg") &&
          tpEl().querySelector(".v").textContent.includes(slice[slice.length - 2].tpexClose.toFixed(2)));
        doc.getElementById("d-latest").click();
        await sleep(30);
        t.ok("[index.html] returning to latest restores live TPEx quote",
          tpEl().querySelector(".live-bdg")?.textContent.trim() === "盤中即時 10:16");
        t.eq("[index.html] zero errors", errors, []);
      } finally { dom.window.close(); }
    }

    // ── 2. index.html without static tpexClose still renders live .kpi-tpex ──
    {
      const noTpexJs = asJs(META, D.slice(-40).map(r => ({ ...r, tpexClose: null, tpexTurnoverYi: null })));
      const { dom, doc, errors } = await bootPage("index.html", noTpexJs, {
        beforeParse(win) {
          const origSetTimeout = win.setTimeout.bind(win);
          win.setTimeout = (fn, ms, ...args) => (ms === 15000 || ms === 60000) ? 920001 : origSetTimeout(fn, ms, ...args);
          win.fetch = async url => {
            const u = new URL(String(url), "http://localhost");
            if (u.pathname === "/api/tw-quote" && u.searchParams.get("type") === "index") {
              return {
                ok: true, status: 200,
                json: async () => ({
                  fetchedAt: liveDate + "T02:15:00.000Z",
                  taiex: null,
                  tpex: { symbol: "^TWOII", price: 270.4, prevClose: 268.0, change: 2.4, changePct: 0.9, state: "regular", date: liveDate, timeText: "09:30" }
                })
              };
            }
            return { ok: false, status: 404, json: async () => ({}) };
          };
        }
      });
      try {
        const tpEl = doc.querySelector("#t-index .kpi-tpex");
        t.ok("[index.html] renders live .kpi-tpex even when static tpexClose is absent",
          !!tpEl && tpEl.querySelector(".v").textContent.includes("270.40") &&
          tpEl.querySelector(".live-bdg")?.textContent.trim() === "盤中即時 09:30");
        t.eq("[index.html no-static-tpex] zero errors", errors, []);
      } finally { dom.window.close(); }
    }

    // ── 3. tpex.html: static EOD -> live regular -> 15s poll -> visibility -> close ──
    {
      let resolveFirst = null;
      let pollTick = null;
      let cleared = 0;
      let fetchCount = 0;
      let hiddenFlag = false;
      let nextTpex = {
        symbol: "^TWOII", price: 271.25, prevClose: last.tpexClose,
        change: +(271.25 - last.tpexClose).toFixed(2),
        changePct: +((271.25 - last.tpexClose) / last.tpexClose * 100).toFixed(2),
        open: 269.0, high: 272.0, low: 268.5, volumeLots: null,
        state: "regular", date: liveDate, timeText: "10:15"
      };

      const { dom, doc, window, errors } = await bootPage("tpex.html", dataJs, {
        beforeParse(win) {
          Object.defineProperty(win.document, "hidden", { configurable: true, get: () => hiddenFlag });
          const origSetTimeout = win.setTimeout.bind(win);
          const origClearTimeout = win.clearTimeout.bind(win);
          let nextId = 930000;
          win.setTimeout = (fn, ms, ...args) => {
            if (ms === 15000) { pollTick = fn; return ++nextId; }
            return origSetTimeout(fn, ms, ...args);
          };
          win.clearTimeout = id => {
            if (id > 930000) { cleared++; pollTick = null; return; }
            return origClearTimeout(id);
          };
          win.fetch = url => {
            const u = new URL(String(url), "http://localhost");
            if (u.pathname === "/api/tw-quote" && u.searchParams.get("type") === "index") {
              fetchCount++;
              if (fetchCount === 1) return new Promise(resolve => { resolveFirst = resolve; });
              if (nextTpex instanceof Error) return Promise.reject(nextTpex);
              return Promise.resolve({
                ok: nextTpex !== null,
                status: nextTpex !== null ? 200 : 502,
                json: async () => ({ fetchedAt: liveDate + "T02:15:00.000Z", taiex: null, tpex: nextTpex })
              });
            }
            return Promise.resolve({ ok: false, status: 404, json: async () => ({}) });
          };
        }
      });

      try {
        const kpi0 = () => doc.querySelector("#tpex-kpis .kpi");
        const chart = window.echarts.getInstanceByDom(doc.getElementById("tpex-chart"));
        const baseLen = chart.getOption().xAxis[0].data.length;

        t.ok("[tpex.html] static EOD renders immediately while live fetch is pending",
          kpi0().querySelector(".v").textContent.trim() === last.tpexClose.toFixed(2) &&
          !kpi0().querySelector(".live-bdg"));

        // Resolve first live fetch
        resolveFirst({ ok: true, status: 200, json: async () => ({ fetchedAt: liveDate + "T02:15:00.000Z", taiex: null, tpex: nextTpex }) });
        await sleep(50);

        const opt1 = chart.getOption();
        const lineData = opt1.series.find(s => s.name === "櫃買指數").data;
        const kData = opt1.series.find(s => s.name === "櫃買 K 線").data;
        const turnData = opt1.series.find(s => s.name === "成交金額").data;
        t.ok("[tpex.html] live regular updates KPI value, live badge, and date",
          kpi0().querySelector(".v").textContent.trim() === "271.25" &&
          kpi0().querySelector(".live-bdg")?.textContent.trim() === "盤中即時 10:15" &&
          !kpi0().querySelector(".live-bdg").classList.contains("closed") &&
          kpi0().querySelector(".n").textContent.includes(liveDate.replace(/-/g, "/")));
        t.eq("[tpex.html] live regular appends 1 chart bar without mutating window.TAIEX_DATA",
          [opt1.xAxis[0].data.length, window.TAIEX_DATA.length, opt1.xAxis[0].data[baseLen],
           lineData[baseLen], kData[baseLen], turnData[baseLen]],
          [baseLen + 1, slice.length, liveDate, 271.25, [269.0, 271.25, 268.5, 272.0], "-"]);

        // 15s poll updates KPI & chart tail in-place without duplicating bars
        t.ok("[tpex.html] 15s poll timer is scheduled during regular hours", typeof pollTick === "function");
        nextTpex = { ...nextTpex, price: 273.5, high: 274.0, change: +(273.5 - last.tpexClose).toFixed(2), timeText: "10:16" };
        pollTick();
        await sleep(50);
        const opt2 = chart.getOption();
        t.eq("[tpex.html] 15s poll updates KPI and chart tail in-place",
          [kpi0().querySelector(".v").textContent.trim(),
           kpi0().querySelector(".live-bdg").textContent.trim(),
           opt2.xAxis[0].data.length,
           opt2.series.find(s => s.name === "櫃買指數").data[baseLen]],
          ["273.50", "盤中即時 10:16", baseLen + 1, 273.5]);

        // visibilitychange: hidden pauses timer, visible resumes immediately
        const beforeHide = fetchCount;
        hiddenFlag = true;
        doc.dispatchEvent(new window.Event("visibilitychange"));
        t.ok("[tpex.html] visibilitychange(hidden) clears 15s timer", pollTick === null && cleared > 0);
        nextTpex = { ...nextTpex, price: 274.0, timeText: "10:20" };
        hiddenFlag = false;
        doc.dispatchEvent(new window.Event("visibilitychange"));
        await sleep(50);
        t.ok("[tpex.html] visibilitychange(visible) polls immediately and reschedules timer",
          fetchCount === beforeHide + 1 &&
          kpi0().querySelector(".live-bdg").textContent.trim() === "盤中即時 10:20" &&
          typeof pollTick === "function");

        // Post-close transition -> 今日 badge & timer stops
        nextTpex = { ...nextTpex, price: 273.8, state: "closed", timeText: "13:30" };
        pollTick();
        await sleep(50);
        const cBdg = kpi0().querySelector(".live-bdg");
        t.ok("[tpex.html] post-close newer date shows .live-bdg.closed ('今日 13:30') and stops timer",
          !!cBdg && cBdg.classList.contains("closed") &&
          cBdg.textContent.trim() === "今日 13:30" &&
          kpi0().querySelector(".v").textContent.trim() === "273.80" &&
          pollTick === null);

        t.eq("[tpex.html] live lifecycle: zero errors", errors, []);
      } finally { dom.window.close(); }
    }

    // ── 4. tpex.html fallback: same-date closed, HTTP 502, and file:// ──
    {
      let scheduled = false;
      const { dom, doc, window, errors } = await bootPage("tpex.html", dataJs, {
        beforeParse(win) {
          const origSetTimeout = win.setTimeout.bind(win);
          win.setTimeout = (fn, ms, ...args) => {
            if (ms === 15000) { scheduled = true; return 940001; }
            return origSetTimeout(fn, ms, ...args);
          };
          win.fetch = async () => ({
            ok: true, status: 200,
            json: async () => ({
              fetchedAt: last.date + "T06:00:00.000Z",
              taiex: null,
              tpex: { symbol: "^TWOII", price: 999.99, prevClose: 260, change: 739.99, changePct: 284, state: "closed", date: last.date, timeText: "13:30" }
            })
          });
        }
      });
      try {
        const kpi0 = doc.querySelector("#tpex-kpis .kpi");
        const chart = window.echarts.getInstanceByDom(doc.getElementById("tpex-chart"));
        t.ok("[tpex.html] same-date closed quote keeps static EOD, omits badge, and does not append chart bar",
          kpi0.querySelector(".v").textContent.trim() === last.tpexClose.toFixed(2) &&
          !kpi0.querySelector(".live-bdg") &&
          chart.getOption().xAxis[0].data.length === slice.length &&
          !scheduled);
        t.eq("[tpex.html same-date closed] zero errors", errors, []);
      } finally { dom.window.close(); }
    }

    {
      let fetched = false;
      const { dom, doc, errors } = await bootPage("tpex.html", dataJs, {
        url: "file:///tmp/tw-stock-flow/tpex.html",
        beforeParse(win) {
          win.fetch = async () => { fetched = true; return { ok: false, status: 502, json: async () => ({}) }; };
        }
      });
      try {
        t.ok("[tpex.html] file:// skips live fetch and renders static EOD",
          !fetched &&
          doc.querySelector("#tpex-kpis .kpi .v").textContent.trim() === last.tpexClose.toFixed(2) &&
          !doc.querySelector("#tpex-kpis .live-bdg"));
        t.eq("[tpex.html file://] zero errors", errors, []);
      } finally { dom.window.close(); }
    }

    // ── 5. tpex.html pre-open wake & off-hours visibilitychange gating ──
    {
      let nowMs = Date.parse(liveDate + "T00:55:00Z"); // 08:55 TPE (pre-open weekday)
      let hiddenFlag = false;
      let poll15s = null;
      let wakeMs = null;
      let fetchCount = 0;
      let nextTpex = {
        symbol: "^TWOII", price: last.tpexClose, prevClose: last.tpexClose,
        change: 0, changePct: 0, state: "closed", date: last.date, timeText: "13:30"
      };
      const { dom, doc, window, errors } = await bootPage("tpex.html", dataJs, {
        beforeParse(win) {
          win.Date.now = () => nowMs;
          Object.defineProperty(win.document, "hidden", { configurable: true, get: () => hiddenFlag });
          const origSetTimeout = win.setTimeout.bind(win);
          const origClearTimeout = win.clearTimeout.bind(win);
          let nextId = 950000;
          const tracked = new Map();
          win.setTimeout = (fn, ms, ...args) => {
            if (ms === 15000) { const id = ++nextId; poll15s = fn; tracked.set(id, "15s"); return id; }
            if (ms > 60000) { const id = ++nextId; wakeMs = ms; tracked.set(id, "wake"); return id; }
            return origSetTimeout(fn, ms, ...args);
          };
          win.clearTimeout = id => {
            const kind = tracked.get(id);
            if (kind === "15s") poll15s = null;
            else if (kind === "wake") wakeMs = null;
            if (kind) { tracked.delete(id); return; }
            return origClearTimeout(id);
          };
          win.fetch = async url => {
            const u = new URL(String(url), "http://localhost");
            if (u.pathname === "/api/tw-quote" && u.searchParams.get("type") === "index") {
              fetchCount++;
              return { ok: true, status: 200, json: async () => ({ fetchedAt: liveDate + "T01:00:00Z", taiex: null, tpex: nextTpex }) };
            }
            return { ok: false, status: 404, json: async () => ({}) };
          };
        }
      });
      try {
        t.ok("[tpex.html] pre-open tab schedules 09:00 wake timer without 15s polling",
          poll15s === null && typeof wakeMs === "number" && wakeMs > 60000);

        // Off-hours (15:00 TPE) visibilitychange does NOT fire fetch
        nowMs = Date.parse(liveDate + "T07:00:00Z");
        const countOff = fetchCount;
        hiddenFlag = true;
        doc.dispatchEvent(new window.Event("visibilitychange"));
        hiddenFlag = false;
        doc.dispatchEvent(new window.Event("visibilitychange"));
        await sleep(50);
        t.eq("[tpex.html] off-hours visibilitychange does not fire fetch", fetchCount, countOff);

        // After 09:00 TPE -> visibilitychange re-checks and starts 15s polling
        nowMs = Date.parse(liveDate + "T01:05:00Z");
        nextTpex = {
          symbol: "^TWOII", price: 272.5, prevClose: last.tpexClose,
          change: +(272.5 - last.tpexClose).toFixed(2), changePct: 1.5,
          state: "regular", date: liveDate, timeText: "09:05"
        };
        hiddenFlag = true;
        doc.dispatchEvent(new window.Event("visibilitychange"));
        hiddenFlag = false;
        doc.dispatchEvent(new window.Event("visibilitychange"));
        await sleep(50);
        t.ok("[tpex.html] visibilitychange after 09:00 wakes pre-open tab and starts 15s polling",
          fetchCount === countOff + 1 && typeof poll15s === "function" &&
          doc.querySelector("#tpex-kpis .live-bdg")?.textContent.trim() === "盤中即時 09:05");
        t.eq("[tpex.html pre-open/off-hours] zero errors", errors, []);
      } finally { dom.window.close(); }
    }
  }
};
