/**
 * Frontend browser-integration tests for realtime breadth distribution
 * (#breadth-wrap in index.html / web/js/today.js):
 * - Immediate static EOD render (zero blank flash)
 * - Live regular overlay, badge/timestamp, KPIs, TWSE/TPEx split, 9-bin chart
 * - 60s polling, theme-toggle persistence, visibilitychange pause/resume
 * - Post-close ("今日") transition & timer stop
 * - Graceful fallback on stale/off-hours data, HTTP/network errors, empty payloads, and file://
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

function makePulse(date) {
  return {
    date,
    generatedAt: date + "T11:00:00.000Z",
    breadth: {
      total: 1800, up: 700, down: 950, flat: 150,
      limitUp: 12, limitDown: 8, medianPct: -0.35,
      bins: [
        { label: "跌停", count: 8 },
        { label: "<-6%", count: 22 },
        { label: "-6~-3%", count: 140 },
        { label: "-3~0%", count: 780 },
        { label: "0%", count: 150 },
        { label: "0~3%", count: 560 },
        { label: "3~6%", count: 100 },
        { label: ">6%", count: 28 },
        { label: "漲停", count: 12 }
      ],
      twse: { total: 1000, up: 400, down: 520, flat: 80, limitUp: 7, limitDown: 5, medianPct: -0.25 },
      tpex: { total: 800, up: 300, down: 430, flat: 70, limitUp: 5, limitDown: 3, medianPct: -0.48 }
    }
  };
}

function makeLivePayload({ date, state = "regular", timeText = "11:10", up = 912, down = 765, flat = 147, limitUp = 24, limitDown = 6, medianPct = 0.15 }) {
  const total = up + down + flat;
  const twseTotal = Math.round(total * 0.55);
  const tpexTotal = total - twseTotal;
  return {
    fetchedAt: date + "T03:10:00.000Z",
    date,
    timeText,
    state,
    scanned: total,
    breadth: {
      total, up, down, flat, limitUp, limitDown, medianPct,
      bins: [
        { label: "跌停", count: limitDown },
        { label: "<-6%", count: 18 },
        { label: "-6~-3%", count: 82 },
        { label: "-3~0%", count: down - limitDown - 100 },
        { label: "0%", count: flat },
        { label: "0~3%", count: up - limitUp - 168 },
        { label: "3~6%", count: 135 },
        { label: ">6%", count: 33 },
        { label: "漲停", count: limitUp }
      ],
      twse: { total: twseTotal, up: Math.round(up * 0.56), down: Math.round(down * 0.54), flat: Math.round(flat * 0.55), limitUp: Math.floor(limitUp / 2), limitDown: Math.floor(limitDown / 2), medianPct: +(medianPct + 0.03).toFixed(2) },
      tpex: { total: tpexTotal, up: up - Math.round(up * 0.56), down: down - Math.round(down * 0.54), flat: flat - Math.round(flat * 0.55), limitUp: Math.ceil(limitUp / 2), limitDown: Math.ceil(limitDown / 2), medianPct: +(medianPct - 0.04).toFixed(2) }
    }
  };
}

async function boot(dataJs, { pulseJs = "", url = "http://localhost/index.html", beforeParse = null, waitMs = 150 } = {}) {
  const { JSDOM, VirtualConsole } = require("jsdom");
  const errors = [];
  const vc = new VirtualConsole();
  vc.on("jsdomError", e => errors.push("jsdomError: " + (e.stack || e.message)));
  vc.on("error", (...a) => errors.push("console.error: " + a.join(" ")));
  vc.on("warn", (...a) => errors.push("console.warn: " + a.join(" ")));
  const dom = new JSDOM(buildHtml(dataJs, "index.html", "", "", pulseJs), {
    runScripts: "dangerously",
    pretendToBeVisual: true,
    virtualConsole: vc,
    url,
    beforeParse: beforeParse || undefined
  });
  await sleep(waitMs);
  return { dom, doc: dom.window.document, window: dom.window, errors };
}

const breadthKpi = (doc, label) => {
  const k = [...doc.querySelectorAll("#breadth-kpis .kpi")].find(x => x.querySelector(".k")?.textContent === label);
  return k ? { v: k.querySelector(".v").textContent.trim(), n: k.querySelector(".n").textContent.trim(), cls: k.querySelector(".v").className } : null;
};

module.exports = {
  name: "index.html (#breadth-wrap) — realtime breadth distribution & polling",

  needs() {
    try { require.resolve("jsdom"); require.resolve("echarts/dist/echarts.min.js"); }
    catch { return "jsdom/echarts not installed — run: npm install --save-dev jsdom echarts"; }
    return fs.existsSync(path.join(WEB, "data", "taiex-daily.js")) ? null
      : "web/data/taiex-daily.js not built";
  },

  async run(t) {
    const { TAIEX_META: META, TAIEX_DATA: D } = loadTaiex();
    const slice = D.slice(-60);
    const dataJs = asJs(META, slice);
    const staticDate = slice[slice.length - 1].date;
    const liveDate = nextBizDay(staticDate);
    const pulse = makePulse(staticDate);
    const pulseJs = `window.MARKET_PULSE=${JSON.stringify(pulse)};`;

    // ── 1. Immediate static EOD render -> live regular overlay -> 60s poll -> visibility -> close ──
    {
      let resolveInitialFetch = null;
      let pollTick = null;
      let clearedIds = [];
      let fetchCount = 0;
      let hiddenFlag = false;
      let nextResp = makeLivePayload({ date: liveDate, state: "regular", timeText: "11:10" });

      const { dom, doc, window, errors } = await boot(dataJs, {
        pulseJs,
        beforeParse(win) {
          Object.defineProperty(win.document, "hidden", { configurable: true, get: () => hiddenFlag });
          const origSetTimeout = win.setTimeout.bind(win);
          const origClearTimeout = win.clearTimeout.bind(win);
          let nextId = 800000;
          win.setTimeout = (fn, ms, ...args) => {
            if (ms === 60000) {
              pollTick = fn;
              return ++nextId;
            }
            if (ms === 15000) return ++nextId;
            return origSetTimeout(fn, ms, ...args);
          };
          win.clearTimeout = id => {
            if (id > 800000) {
              clearedIds.push(id);
              pollTick = null;
              return;
            }
            return origClearTimeout(id);
          };
          win.fetch = url => {
            const u = new URL(String(url), "http://localhost");
            if (u.pathname === "/api/tw-quote" && u.searchParams.get("type") === "breadth") {
              fetchCount++;
              if (fetchCount === 1) {
                return new Promise(resolve => { resolveInitialFetch = resolve; });
              }
              if (nextResp instanceof Error) return Promise.reject(nextResp);
              return Promise.resolve({
                ok: nextResp !== null,
                status: nextResp !== null ? 200 : 502,
                json: async () => nextResp || { error: "upstream" }
              });
            }
            return Promise.resolve({ ok: false, status: 404, json: async () => ({}) });
          };
        }
      });

      try {
        // Static EOD is already rendered while live fetch is in flight (zero blank flash)
        const wrap = doc.getElementById("breadth-wrap");
        const note = doc.getElementById("breadth-note");
        t.ok("static EOD renders immediately while live fetch is pending",
          !wrap.hidden &&
          note.textContent.includes(staticDate.replace(/-/g, "/")) &&
          !note.querySelector(".live-bdg") &&
          breadthKpi(doc, "統計家數").v === "1,800 檔" &&
          breadthKpi(doc, "漲跌幅中位數").v === "-0.35%");

        // Resolve initial live fetch (regular hours)
        resolveInitialFetch({ ok: true, status: 200, json: async () => nextResp });
        await sleep(50);

        const bdg = note.querySelector(".live-bdg");
        t.ok("live regular payload updates #breadth-note with live badge and date",
          !!bdg && !bdg.classList.contains("closed") &&
          bdg.textContent.trim() === "盤中即時 11:10" &&
          note.textContent.includes(liveDate.replace(/-/g, "/")),
          note.innerHTML);
        t.eq("live regular payload updates all 4 KPI cards",
          [breadthKpi(doc, "統計家數").v, breadthKpi(doc, "統計家數").n,
           breadthKpi(doc, "上漲家數").v, breadthKpi(doc, "上漲家數").n,
           breadthKpi(doc, "下跌家數").v, breadthKpi(doc, "下跌家數").n,
           breadthKpi(doc, "漲跌幅中位數").v],
          ["1,824 檔", "平盤 147 檔", "912 檔", "漲停 24 檔", "765 檔", "跌停 6 檔", "+0.15%"]);

        const splitTxt = doc.getElementById("breadth-split").textContent;
        t.ok("live regular payload updates TWSE and TPEx split cards",
          splitTxt.includes("上市普通股（TWSE）") && splitTxt.includes("1,003") &&
          splitTxt.includes("上櫃普通股（TPEx）") && splitTxt.includes("821"),
          splitTxt);

        const bChart = window.echarts.getInstanceByDom(doc.getElementById("breadth-chart"));
        const opt1 = bChart && bChart.getOption();
        t.eq("live regular payload updates all 9 chart bins",
          [opt1.xAxis[0].data, opt1.series[0].data.map(d => d.value)],
          [["跌停", "<-6%", "-6~-3%", "-3~0%", "0%", "0~3%", "3~6%", ">6%", "漲停"],
           [6, 18, 82, 659, 147, 720, 135, 33, 24]]);

        // 60s poll timer scheduled -> updates in-place on next tick
        t.ok("60s poll timer is scheduled during regular hours", typeof pollTick === "function");
        nextResp = makeLivePayload({ date: liveDate, state: "regular", timeText: "11:11", up: 960, down: 720, flat: 144, limitUp: 30, limitDown: 4, medianPct: 0.28 });
        pollTick();
        await sleep(50);
        t.eq("60s poll updates KPIs, badge timestamp, and chart in-place",
          [note.querySelector(".live-bdg").textContent.trim(),
           breadthKpi(doc, "上漲家數").v,
           breadthKpi(doc, "漲跌幅中位數").v,
           bChart.getOption().series[0].data[8].value],
          ["盤中即時 11:11", "960 檔", "+0.28%", 30]);

        // Theme toggle preserves live data on chart redraw
        doc.getElementById("btn-theme").click();
        await sleep(30);
        t.eq("theme toggle preserves live breadth chart values",
          bChart.getOption().series[0].data[8].value, 30);

        // Transient fetch error during regular hours keeps last good live data and keeps 60s timer alive
        nextResp = new Error("network blip");
        pollTick();
        await sleep(50);
        t.ok("transient poll error keeps last live data and reschedules 60s poll",
          breadthKpi(doc, "上漲家數").v === "960 檔" && typeof pollTick === "function");

        // visibilitychange: hidden pauses timer; visible resumes with immediate poll
        const countBeforeHide = fetchCount;
        hiddenFlag = true;
        doc.dispatchEvent(new window.Event("visibilitychange"));
        t.ok("visibilitychange(hidden) clears 60s poll timer", pollTick === null && clearedIds.length > 0);

        nextResp = makeLivePayload({ date: liveDate, state: "regular", timeText: "11:15", up: 980, down: 700, flat: 144, limitUp: 32, limitDown: 3, medianPct: 0.31 });
        hiddenFlag = false;
        doc.dispatchEvent(new window.Event("visibilitychange"));
        await sleep(50);
        t.ok("visibilitychange(visible) polls immediately and reschedules 60s timer",
          fetchCount === countBeforeHide + 1 &&
          note.querySelector(".live-bdg").textContent.trim() === "盤中即時 11:15" &&
          typeof pollTick === "function");

        // Market close transition (state: closed, date > staticDate) -> 今日 badge & stop polling
        nextResp = makeLivePayload({ date: liveDate, state: "closed", timeText: "13:30", up: 995, down: 690, flat: 139, limitUp: 35, limitDown: 2, medianPct: 0.36 });
        pollTick();
        await sleep(50);
        const closedBdg = note.querySelector(".live-bdg");
        t.ok("post-close newer date shows .live-bdg.closed ('今日 13:30') and stops 60s timer",
          !!closedBdg && closedBdg.classList.contains("closed") &&
          closedBdg.textContent.trim() === "今日 13:30" &&
          breadthKpi(doc, "上漲家數").v === "995 檔" &&
          pollTick === null,
          note.innerHTML);

        t.eq("live lifecycle: zero errors", errors, []);
      } finally { dom.window.close(); }
    }

    // ── 2. Fallback: stale/same-date closed response keeps static EOD untouched ──
    {
      let scheduled60s = false;
      const staleClosed = makeLivePayload({ date: staticDate, state: "closed", timeText: "13:30", up: 999, down: 600, flat: 200, limitUp: 40, limitDown: 1, medianPct: 0.99 });
      const { dom, doc, errors } = await boot(dataJs, {
        pulseJs,
        beforeParse(win) {
          const origSetTimeout = win.setTimeout.bind(win);
          win.setTimeout = (fn, ms, ...args) => {
            if (ms === 60000) { scheduled60s = true; return 810001; }
            if (ms === 15000) return 810002;
            return origSetTimeout(fn, ms, ...args);
          };
          win.fetch = async url => {
            const u = new URL(String(url), "http://localhost");
            if (u.pathname === "/api/tw-quote" && u.searchParams.get("type") === "breadth") {
              return { ok: true, status: 200, json: async () => staleClosed };
            }
            return { ok: false, status: 404, json: async () => ({}) };
          };
        }
      });
      try {
        t.ok("same-date closed response keeps static EOD, omits live badge, and does not schedule 60s poll",
          breadthKpi(doc, "統計家數").v === "1,800 檔" &&
          breadthKpi(doc, "漲跌幅中位數").v === "-0.35%" &&
          !doc.getElementById("breadth-note").querySelector(".live-bdg") &&
          !scheduled60s);
        t.eq("stale closed fallback: zero errors", errors, []);
      } finally { dom.window.close(); }
    }

    // ── 3. Fallback: HTTP 502 / empty payload keeps static EOD untouched ──
    for (const [label, responder] of [
      ["HTTP 502", async () => ({ ok: false, status: 502, json: async () => ({ error: "upstream" }) })],
      ["empty bins / total=0", async () => ({ ok: true, status: 200, json: async () => ({ date: liveDate, state: "regular", timeText: "10:00", breadth: { total: 0, bins: [] } }) })]
    ]) {
      let scheduled60s = false;
      const { dom, doc, errors } = await boot(dataJs, {
        pulseJs,
        beforeParse(win) {
          const origSetTimeout = win.setTimeout.bind(win);
          win.setTimeout = (fn, ms, ...args) => {
            if (ms === 60000) { scheduled60s = true; return 820001; }
            if (ms === 15000) return 820002;
            return origSetTimeout(fn, ms, ...args);
          };
          win.fetch = async url => {
            const u = new URL(String(url), "http://localhost");
            if (u.pathname === "/api/tw-quote" && u.searchParams.get("type") === "breadth") return responder();
            return { ok: false, status: 404, json: async () => ({}) };
          };
        }
      });
      try {
        t.ok(`fallback (${label}): keeps static EOD, omits live badge, no 60s timer`,
          !doc.getElementById("breadth-wrap").hidden &&
          breadthKpi(doc, "統計家數").v === "1,800 檔" &&
          !doc.getElementById("breadth-note").querySelector(".live-bdg") &&
          !scheduled60s);
        t.eq(`fallback (${label}): zero errors`, errors, []);
      } finally { dom.window.close(); }
    }

    // ── 4. Live reveal when static MARKET_PULSE is absent ──
    {
      const liveOnly = makeLivePayload({ date: liveDate, state: "regular", timeText: "09:15" });
      const { dom, doc, window, errors } = await boot(dataJs, {
        pulseJs: "",
        beforeParse(win) {
          const origSetTimeout = win.setTimeout.bind(win);
          win.setTimeout = (fn, ms, ...args) => (ms === 60000 || ms === 15000) ? 830001 : origSetTimeout(fn, ms, ...args);
          win.fetch = async url => {
            const u = new URL(String(url), "http://localhost");
            if (u.pathname === "/api/tw-quote" && u.searchParams.get("type") === "breadth") {
              return { ok: true, status: 200, json: async () => liveOnly };
            }
            return { ok: false, status: 404, json: async () => ({}) };
          };
        }
      });
      try {
        const bChart = window.echarts.getInstanceByDom(doc.getElementById("breadth-chart"));
        t.ok("without static MARKET_PULSE, valid live breadth reveals #breadth-wrap and draws chart",
          !doc.getElementById("breadth-wrap").hidden &&
          doc.getElementById("breadth-note").querySelector(".live-bdg")?.textContent.trim() === "盤中即時 09:15" &&
          breadthKpi(doc, "統計家數").v === "1,824 檔" &&
          !!bChart && bChart.getOption().series[0].data.length === 9);
        t.eq("live-only reveal: zero errors", errors, []);
      } finally { dom.window.close(); }
    }

    // ── 5. file:// protocol skips live breadth fetch completely ──
    {
      let breadthFetched = false;
      const { dom, doc, errors } = await boot(dataJs, {
        pulseJs,
        url: "file:///tmp/tw-stock-flow/index.html",
        beforeParse(win) {
          win.fetch = async url => {
            if (String(url).includes("type=breadth")) breadthFetched = true;
            return { ok: false, status: 404, json: async () => ({}) };
          };
        }
      });
      try {
        t.ok("file:// protocol skips /api/tw-quote?type=breadth and renders static EOD",
          !breadthFetched &&
          !doc.getElementById("breadth-wrap").hidden &&
          breadthKpi(doc, "統計家數").v === "1,800 檔" &&
          !doc.getElementById("breadth-note").querySelector(".live-bdg"));
        t.eq("file:// guard: zero errors", errors, []);
      } finally { dom.window.close(); }
    }

    // ── 6. Pre-open tab wake & off-hours visibilitychange gating ──
    {
      let nowMs = Date.parse(liveDate + "T00:55:00Z"); // 08:55 TPE
      let hiddenFlag = false;
      let poll60s = null;
      let wakeTimers = 0;
      let breadthFetchCount = 0;
      let nextResp = makeLivePayload({ date: staticDate, state: "closed", timeText: "13:30" });
      const { dom, doc, window, errors } = await boot(dataJs, {
        pulseJs,
        beforeParse(win) {
          win.Date.now = () => nowMs;
          Object.defineProperty(win.document, "hidden", { configurable: true, get: () => hiddenFlag });
          const origSetTimeout = win.setTimeout.bind(win);
          const origClearTimeout = win.clearTimeout.bind(win);
          let nextId = 860000;
          const tracked = new Map();
          win.setTimeout = (fn, ms, ...args) => {
            if (ms === 60000) { const id = ++nextId; poll60s = fn; tracked.set(id, "60s"); return id; }
            if (ms === 15000 || ms === 30000) return ++nextId;
            if (ms > 60000) { const id = ++nextId; wakeTimers++; tracked.set(id, "wake"); return id; }
            return origSetTimeout(fn, ms, ...args);
          };
          win.clearTimeout = id => {
            const kind = tracked.get(id);
            if (kind === "60s") poll60s = null;
            if (kind) { tracked.delete(id); return; }
            return origClearTimeout(id);
          };
          win.fetch = async url => {
            const u = new URL(String(url), "http://localhost");
            if (u.pathname === "/api/tw-quote" && u.searchParams.get("type") === "breadth") {
              breadthFetchCount++;
              return { ok: true, status: 200, json: async () => nextResp };
            }
            return { ok: false, status: 404, json: async () => ({}) };
          };
        }
      });
      try {
        t.ok("pre-open tab schedules wake timer without starting 60s breadth poll",
          poll60s === null && wakeTimers > 0);

        // Off-hours (15:00 TPE) visibilitychange does NOT fire breadth fetch
        nowMs = Date.parse(liveDate + "T07:00:00Z");
        const beforeOff = breadthFetchCount;
        hiddenFlag = true;
        doc.dispatchEvent(new window.Event("visibilitychange"));
        hiddenFlag = false;
        doc.dispatchEvent(new window.Event("visibilitychange"));
        await sleep(50);
        t.eq("off-hours visibilitychange does not fire breadth fetch", breadthFetchCount, beforeOff);

        // After 09:00 TPE -> visibilitychange re-checks and starts 60s polling
        nowMs = Date.parse(liveDate + "T01:05:00Z");
        nextResp = makeLivePayload({ date: liveDate, state: "regular", timeText: "09:05" });
        hiddenFlag = true;
        doc.dispatchEvent(new window.Event("visibilitychange"));
        hiddenFlag = false;
        doc.dispatchEvent(new window.Event("visibilitychange"));
        await sleep(50);
        t.ok("visibilitychange after 09:00 wakes pre-open breadth tab and starts 60s polling",
          breadthFetchCount === beforeOff + 1 && typeof poll60s === "function" &&
          doc.getElementById("breadth-note").querySelector(".live-bdg")?.textContent.trim() === "盤中即時 09:05");
        t.eq("pre-open/off-hours breadth: zero errors", errors, []);
      } finally { dom.window.close(); }
    }
  }
};
