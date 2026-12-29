/**
 * 條件回測 precompute (pipeline/conditions.js) on a hand-built market where
 * the right answer is known.
 */
"use strict";

const { conditions, DIMS, SIZE_TIERS, RANGES, rangeStart, cellId, cellStates, isWeeklyCell, capSeries, sizeTiers } = require("../../pipeline/conditions.js");
const BT = require("../../web/js/backtest.js");
const Core = require("../../web/js/conditions-core.js");

// Weekday dates from 2024-01-01 (a Monday)
function sessions(n) {
  const out = [];
  for (let i = 0; out.length < n; i++) {
    const d = new Date(Date.UTC(2024, 0, 1) + i * 864e5);
    if (d.getUTCDay() % 6) out.push(d.toISOString().slice(0, 10));
  }
  return out;
}
const N = 150, DATES = sessions(N);
const FRIDAYS = DATES.filter(d => new Date(d + "T00:00:00Z").getUTCDay() === 5);

// A flat, liquid stock: 1,000 lots a day at NT$100 (NT$100M turnover)
function flat(code, over = {}) {
  return { code, name: code, adjustments: [], holders: [],
    daily: DATES.map((date, i) => ({ date, open: 100, high: 100, low: 100, close: 100, volume: 1000,
      foreign: 0, trust: 0, dealer: 0, marginBalance: 1000, mainForce: null, ...(over[i] || {}) })) };
}
const set = (s, from, to, f) => { for (let i = from; i <= to; i++) Object.assign(s.daily[i], f(i)); return s; };

// A: margin +10% from session 60 on (true 60–64, so one event at 60); the
// price steps to 110 from session 62, so 60's 5-day return is 110 / 100 − 1
const A = set(set(flat("2001"), 60, N - 1, () => ({ marginBalance: 1100 })),
  62, N - 1, () => ({ open: 110, high: 110, low: 110, close: 110 }));
A.holders = FRIDAYS.map((date, k) => ({ date, holders: k >= 10 ? 1050 : 1000, big400Pct: 50 }));
// B: the same margin jump, but the next session opens locked limit-up
const B = set(set(flat("2002"), 60, N - 1, () => ({ marginBalance: 1100 })),
  61, N - 1, () => ({ open: 110, high: 110, low: 110, close: 110 }));
// C: the same jump in a stock too thin for the pool (10 lots a day)
const C = set(set(flat("2003"), 0, N - 1, () => ({ volume: 10 })), 60, N - 1, () => ({ marginBalance: 1100 }));
// E: a holders jump within the window after a split: not a real change
const E = flat("2004");
E.adjustments = [{ date: FRIDAYS[12], ratio: 1 }];
E.holders = FRIDAYS.map((date, k) => ({ date, holders: k >= 14 ? 1500 : 1000, big400Pct: 50 }));
// F: margin jumps on the last session (for 今日符合)
const F = set(flat("2005"), N - 1, N - 1, () => ({ marginBalance: 1200 }));
const POOL = Array.from({ length: 30 }, (_, k) => flat(String(3000 + k)));
const ETF = set(flat("0050"), 60, N - 1, () => ({ marginBalance: 1100 }));
const TAIEX = DATES.map(date => ({ date, open: 1000, close: 1000 }));

module.exports = {
  name: "條件回測 — pipeline/conditions.js",

  async run(t) {
    const res = conditions([A, B, C, E, F, ETF, ...POOL], TAIEX);
    const cell = st => res.cells[cellId(st)];
    const MARGIN_UP = [0, 1, 0, 0, 0, 0, 0], HOLDERS_UP = [0, 0, 0, 0, 1, 0, 0];

    t.eq("ETFs are left out", res.stocks, 35);
    t.eq("1,215 combinations × 5 size states, 3 horizons", [res.cells.length, res.horizons], [6075, [5, 20, 60]]);
    t.ok("cell ids round-trip", [0, 7, 123, 404, 6074].every(id => cellId(cellStates(id)) === id));
    t.ok("weekly cells are those with a TDCC state",
      !isWeeklyCell(cellId(MARGIN_UP)) && isWeeklyCell(cellId(HOLDERS_UP)));
    t.eq("dimension order is fixed, size last", DIMS.map(d => d.key), ["inst", "margin", "price", "volume", "holders", "big", "size"]);

    const m = cell(MARGIN_UP);
    t.eq("one event: the onset in A; B's locked open and C's thin pool are skipped", m && m.events, 1);
    t.eq("the event is dated on the signal session", m.span, [DATES[60], DATES[60]]);
    t.near("5-day return: next open → close 5 sessions after the signal", m.h[0].mean, 0.1, 1e-4);
    t.eq("it went up", m.h[0].up, 1);
    // pool on session 60: A (+10%) and 30 flat stocks, plus E and F (flat)
    t.near("excess = return − the same day's pool mean", m.h[0].ex, 0.1 - 0.1 / 33, 1e-4);
    t.eq("too few days for a t value", m.h[0].t, null);

    const base = res.cells[0];
    t.ok("the daily baseline counts every pool day", base.events > 30 * 100, base.events);
    t.near("the baseline's excess is zero", base.h[1].ex, 0, 1e-4);
    t.ok("baselines carry no t (their excess is zero by construction)",
      base.h.every(x => x.t === null) && res.weeklyBase.h.every(x => x.t === null));

    const h = cell(HOLDERS_UP);
    t.eq("TDCC: A's one holders jump; E's jump right after a split is skipped", h && h.events, 1);
    t.eq("the TDCC event lands on its snapshot day", h.span[0], FRIDAYS[10]);
    t.ok("a weekly baseline exists (pool stocks on snapshot days)", res.weeklyBase && res.weeklyBase.events > 0);
    t.eq("the latest TDCC week", res.lastWeek, FRIDAYS[FRIDAYS.length - 1]);

    const f = res.today.find(r => r.code === "2005");
    t.ok("今日符合 lists liquid stocks only", res.today.every(r => r.code !== "2003") && res.today.length === 34);
    t.ok("F's last-session margin jump is in its daily masks, not the session before",
      f && (f.m[1] >> 1 & 1) === 1 && (f.pm[1] >> 1 & 1) === 0, JSON.stringify(f));
    const a = res.today.find(r => r.code === "2001");
    t.ok("a stock with fresh TDCC data carries its weekly masks, and the daily masks of that snapshot's session",
      a.w !== null && Array.isArray(a.wm) && a.wm.length === 5 && Array.isArray(a.pwm), JSON.stringify(a));
    t.ok("F's last-session margin jump is not in its snapshot-day masks (no fresh TDCC week for F)", f.wm === null);
    t.ok("without TDCC share counts no stock has a size tier, so no tier cell has events",
      res.cells.every((c, id) => !c || cellStates(id)[DIMS.length - 1] === 0));

    // ── Market cap and size tiers ──
    // capSeries: shares on today's basis. A 2:1 split on session 30; the
    // snapshot before it (1,000 lots) counts double, one inside the split's
    // TDCC lag is skipped, a later one (2,100 lots) takes over.
    const calIx = new Map(DATES.map((d, i) => [d, i]));
    const S = flat("5001");
    S.adjustments = [{ date: DATES[30], ratio: 2 }];
    S.holders = [{ date: DATES[0], lots: 1000 }, { date: DATES[35], lots: 1000 }, { date: DATES[100], lots: 2100 }];
    const cap = capSeries(S, BT.restore(S, true), calIx, N);
    t.eq("before the split: restored close × lots on today's basis", cap[10], 50 * 2000 * 1000);
    t.eq("after it, the snapshot in the split's TDCC lag is skipped", cap[40], 100 * 2000 * 1000);
    t.eq("a later snapshot takes over", cap[120], 100 * 2100 * 1000);
    const H = flat("5002");
    H.holders = [{ date: DATES[50], holders: 500, avgLots: 4 }];
    t.eq("without 集保總張數, holders × average lots; before TDCC starts, the first snapshot",
      capSeries(H, H.daily, calIx, N)[0], 100 * 2000 * 1000);

    // 60 stocks, stock k the (k+1)-th largest: 50 大型, then 中型
    const SZ = DIMS.length - 1;
    const sized = k => Object.assign(flat(String(4000 + k)), { holders: [{ date: DATES[0], lots: 1e6 - k * 1000 }] });
    const MKT = Array.from({ length: 60 }, (_, k) => sized(k));
    t.eq("tier cut-offs", SIZE_TIERS, [50, 150, 450]);
    const tiers = sizeTiers(MKT, calIx, N);
    t.eq("ranks 1–50 大型, 51+ 中型", [0, 49, 50, 59].map(k => tiers.get(MKT[k].code)[70]), [1, 1, 2, 2]);
    // a margin jump in the largest stock and in a 中型 one; the 中型 one also rises 20%
    set(MKT[0], 60, N - 1, () => ({ marginBalance: 1100 }));
    set(set(MKT[55], 60, N - 1, () => ({ marginBalance: 1100 })),
      62, N - 1, () => ({ open: 120, high: 120, low: 120, close: 120 }));
    const r2 = conditions(MKT, TAIEX);
    const at = (st, s) => r2.cells[cellId(st.map((v, d) => d === SZ ? s : v))];
    t.eq("size 全部 holds both onsets", at(MARGIN_UP, 0).events, 2);
    t.eq("each is filed under its tier that day", [1, 2, 3, 4].map(s => at(MARGIN_UP, s) ? at(MARGIN_UP, s).events : 0), [1, 1, 0, 0]);
    // 中型 on session 60: 10 stocks, one of them +20%
    t.near("a tier's excess is against that tier's pool", at(MARGIN_UP, 2).h[0].ex, 0.2 - 0.2 / 10, 1e-4);
    // stock 55's +20% day lifts it into 大型 that same day; the 大型 daily pool
    // takes members as of the day before, so the jump is not in it and the
    // flat 大型 event shows no drift over its 60 days
    t.eq("a tier's daily pool is fixed the session before (no t from a stock's own promotion day)",
      at(MARGIN_UP, 1).h[2].t, null);
    t.near("under 全部, against the whole pool", at(MARGIN_UP, 0).h[0].mean - at(MARGIN_UP, 0).h[0].ex, 0.2 / 60, 1e-4);
    const zero = DIMS.map(() => 0);
    t.ok("a tier's baseline is every pool day of its stocks, with no t",
      at(zero, 1).events > 50 * 100 && at(zero, 2).events < at(zero, 1).events && at(zero, 1).h.every(x => x.t === null));
    t.eq("one weekly baseline per size state", r2.weeklyBases.length, 5);
    // stock 55 at NT$120 is now among the 50 largest, so ranks move with the price
    const now = sizeTiers(MKT, calIx, N);
    t.eq("a rally lifts a stock into 大型, one drops out", [now.get(MKT[55].code)[N - 1], now.get(MKT[49].code)[N - 1]], [1, 2]);
    t.ok("today's daily masks carry the size state", r2.today.every(r => r.m[4] === 1 << now.get(r.code)[N - 1]));
    // the stock files one session ahead of the TAIEX calendar: the last tier carries
    // look-back windows
    t.eq("windows: 10 / 5 / 3 years, the longest first", RANGES.map(r => r.key), ["10y", "5y", "3y"]);
    t.eq("a window starts the day after the same date years earlier",
      [rangeStart("2026-12-18", 10), rangeStart("2026-12-18", 3), rangeStart("2028-02-29", 1)],
      ["2016-12-19", "2023-12-19", "2027-03-01"]);
    t.eq("the top level is the first window's table", [res.ranges.length, res.cells === res.ranges[0].cells],
      [3, true]);
    const rw = conditions([A, B, C, E, F, ETF, ...POOL], TAIEX,
      { ranges: [{ key: "all", years: 10 }, { key: "late", since: DATES[61] }] });
    const late = rw.ranges[1], cellIn = (tb, st) => tb.cells[cellId(st)];
    t.eq("a window drops the signals before its start (A's margin onset on session 60)",
      [cellIn(rw.ranges[0], MARGIN_UP).events, cellIn(late, MARGIN_UP) ? cellIn(late, MARGIN_UP).events : 0], [1, 0]);
    t.ok("its baseline counts only its own days, from its start",
      cellIn(late, zero).events < cellIn(rw.ranges[0], zero).events && cellIn(late, zero).span[0] === DATES[61] &&
      late.span[0] === DATES[61]);
    t.eq("今日符合 does not depend on the window", rw.today.length, res.today.length);
    // 成交量: the last 5 sessions' mean against the 20 before them
    const V = set(flat("6001"), 70, 74, () => ({ volume: 1600 }));      // 5-day mean 1.6×
    const W = set(flat("6002"), 70, 74, () => ({ volume: 600 }));       // 0.6×
    const VOL = Core.DIMS.findIndex(d => d.key === "volume");
    const volEvents = (s, state) => {
      const p = Core.prepare(s, calIx, null), id = cellId(DIMS.map((_, d) => d === VOL ? state : 0)), out = [];
      Core.eachEvent(p, (x, i) => { if (x === id) out.push(p.rows[i].date); });
      return out;
    };
    t.eq("量增 starts once the 5-day mean passes 1.5× the 20 sessions before (four 1,600 days make 1,480; five, 1,600)",
      volEvents(V, 1), [DATES[74]]);
    t.eq("量縮 starts once it falls under 0.7× (one 600 day: 920; two: 840; three: 760; four: 680)",
      volEvents(W, 2), [DATES[73]]);
    t.eq("a flat stock is neither", [volEvents(POOL[0], 1), volEvents(POOL[0], 2)], [[], []]);

    // The shared rules (conditions-core.js) the page runs on one stock
    const one = (s, id) => {
      const p = Core.prepare(s, calIx, null), out = [];
      Core.eachEvent(p, (x, i) => { if (x === id) out.push(p.rows[i].date); });
      return out;
    };
    t.eq("one stock's events: A's margin onset, none in B (locked open) or C (thin)",
      [A, B, C].map(s => one(s, cellId(MARGIN_UP))), [[DATES[60]], [], []]);
    t.eq("one stock's weekly events: A's holders jump", one(A, cellId(HOLDERS_UP)), [FRIDAYS[10]]);
    const all = [A, B, C, E, F, ...POOL];
    t.eq("summed over stocks, one stock's baseline days are the market's",
      all.reduce((n, s) => n + one(s, 0).length, 0), res.cells[0].events);
    t.eq("and its weekly baseline days too",
      all.reduce((n, s) => n + one(s, Core.WEEKLY_BASE).length, 0), res.weeklyBase.events);
    t.eq("the pool's daily means ship by session",
      [res.pool.dates.length, res.pool.fwd.length, res.pool.fwd[0][60]], [N, 3, +(0.1 / 33).toFixed(4)]);
    const r3 = conditions(MKT, TAIEX.slice(0, -1));
    t.ok("a session past the calendar keeps the stock's last size tier",
      r3.today.length === 60 && r3.today.every(r => r.m[4] === 1 << now.get(r.code)[N - 2]));

    // ── Dividends, stock-dividend share basis, halts, limit-downs & delistings ──
    {
      const PRICE_DN = [0, 0, 2, 0, 0, 0, 0];
      // Cash dividend on session 50: close drops 100 -> 95 with ref 95 (NT$5 dividend).
      // Total-return price is flat, so NO fake "近 5 日下跌 > 3%" event fires.
      const D1 = set(flat("7001"), 50, N - 1, () => ({ open: 95, high: 95, low: 95, close: 95 }));
      D1.dividends = [{ date: DATES[50], kind: "除息", before: 100, ref: 95, ratio: +(100 / 95).toFixed(6) }];
      D1.holders = FRIDAYS.map((date, k) => ({ date, lots: 1000, holders: k === 12 ? 1050 : 1000, big400Pct: 50 }));
      t.eq("a cash dividend price drop does not trigger a fake 近 5 日下跌 signal",
        one(D1, cellId(PRICE_DN)), []);
      t.eq("a cash dividend does not skip TDCC snapshots in ADJ_WINDOW",
        one(D1, cellId(HOLDERS_UP)), [FRIDAYS[12]]);
      t.eq("a cash dividend does not distort historical market cap",
        capSeries(D1, BT.restore(D1, true), calIx, N)[10], 100 * 1000 * 1000);

      // Locked limit-up on an ex-dividend day (ref 95 -> limit-up 104.5, < 100 * 1.095 unadjusted!)
      const D2 = set(set(flat("7002"), 59, 59, () => ({ marginBalance: 1100 })),
        60, N - 1, () => ({ open: 104.5, high: 104.5, low: 104.5, close: 104.5, marginBalance: 1100 }));
      D2.dividends = [{ date: DATES[60], kind: "除息", before: 100, ref: 95, ratio: +(100 / 95).toFixed(6) }];
      t.eq("an ex-dividend locked limit-up open on t+1 is caught and skipped",
        one(D2, cellId(MARGIN_UP)), []);

      // Stock dividend (20% free shares on session 40): pre-TDCC share count is deflated
      const D3 = flat("7003");
      D3.dividends = [{ date: DATES[40], kind: "除權", before: 120, ref: 100, ratio: 1.2, sharesRatio: 1.2 }];
      D3.holders = [{ date: DATES[120], lots: 1200 }];
      t.near("pre-TDCC market cap deflates future TDCC lots across a stock dividend",
        capSeries(D3, BT.restore(D3, true), calIx, N)[10], 100 * 1000 * 1000, 1);

      // TWSE 除權息 with sharesRatio rescales pre-TDCC capSeries by sharesRatio (not 1 and not total-return ratio) & skips ADJ_WINDOW
      const D4 = flat("7006");
      D4.dividends = [{ date: FRIDAYS[12], kind: "除權息", before: 112, ref: 100, ratio: 1.12, sharesRatio: 1.1 }];
      D4.holders = FRIDAYS.map((date, k) => ({ date, lots: k >= 14 ? 1100 : 1000, holders: 1000, big400Pct: k >= 14 ? 52 : 50 }));
      const BIG_UP = [0, 0, 0, 0, 0, 1, 0];
      t.eq("除權息 with sharesRatio skips TDCC big400Pct jump inside ADJ_WINDOW", one(D4, cellId(BIG_UP)), []);
      const D4Pre = { ...D4, holders: [{ date: DATES[120], lots: 1100 }] };
      t.near("除權息 with sharesRatio deflates pre-TDCC capSeries by sharesRatio (1.1), not 1 or total-return ratio (1.12)",
        capSeries(D4Pre, BT.restore(D4Pre, true), calIx, N)[0], 100 * 1000 * 1000, 1);
      const D5 = flat("7007");
      D5.dividends = [{ date: FRIDAYS[12], kind: "除權息", before: 112, ref: 100, ratio: 1.12 }];
      D5.holders = FRIDAYS.map((date, k) => ({ date, lots: 1000, holders: 1000, big400Pct: k >= 14 ? 52 : 50 }));
      t.eq("除權息 even without sharesRatio still skips TDCC jump inside ADJ_WINDOW", one(D5, cellId(BIG_UP)), []);

      // Halt + locked limit-down on 5-day exit (session 65 halted, 66 locked limit-down at 90, 67 unlocks at 85)
      const H1 = set(flat("7004"), 60, N - 1, () => ({ marginBalance: 1100 }));
      Object.assign(H1.daily[65], { open: null, high: null, low: null, close: null, volume: 0 });
      Object.assign(H1.daily[66], { open: 90, high: 90, low: 90, close: 90 });
      Object.assign(H1.daily[67], { open: 86, high: 87, low: 84, close: 85 });
      const pH1 = Core.prepare(H1, calIx, null);
      t.near("exit halted on t+5 and locked limit-down on t+6 defers to t+7 close",
        pH1.fwd[0][60], 85 / 100 - 1, 1e-6);

      // Delisting while held: signal at 60, enters at 61, trades through 70 (collapsing to 30) and delists
      const DL = set(flat("7005"), 60, N - 1, () => ({ marginBalance: 1100 }));
      DL.daily = DL.daily.slice(0, 71);
      Object.assign(DL.daily[70], { open: 32, high: 32, low: 30, close: 30 });
      const pDL = Core.prepare(DL, calIx, null);
      t.near("a stock that delists at t+10 settles its 20d and 60d returns at its final close (-70%)",
        pDL.fwd[1][60], -0.7, 1e-6);
      t.near("60d return also keeps the delisting loss instead of dropping out",
        pDL.fwd[2][60], -0.7, 1e-6);
      // Explicit delisted: false overrides the tail gap (still-listed suspended stock does not settle early)
      const SUSP = { ...DL, delisted: false };
      t.eq("explicit delisted=false prevents premature delisting settlement", Core.prepare(SUSP, calIx, null).fwd[1][60], null);
    }

    // ── A1 desktop drawer & B3 outbound/inbound bridge on backtest.html ──
    let hasJsdom = false;
    try { require.resolve("jsdom"); require.resolve("echarts/dist/echarts.min.js"); hasJsdom = true; }
    catch { hasJsdom = false; }
    if (hasJsdom) {
      const { JSDOM, VirtualConsole } = require("jsdom");
      const { read, inlinePage } = require("./page.js");
      const sleep = ms => new Promise(r => setTimeout(r, ms));
      const sizes = DIMS.map(d => d.states.length);
      const total = sizes.reduce((a, b) => a * b, 1);
      const stat = (n, up, mean, ex, tVal) => ({
        n, up, mean, ex, t: tVal, exUp: 0.55,
        q: [-0.04, -0.01, 0.01, 0.03, 0.07],
        years: [["2024", n, up, ex]]
      });
      const mkCell = (events, up, ex, tVal) => ({
        events,
        span: ["2024-01-02", "2024-12-20"],
        h: [stat(events, up, ex + 0.005, ex, tVal), stat(events, up, ex + 0.01, ex, tVal), stat(events, up, ex + 0.015, ex, tVal)]
      });
      const cells = new Array(total).fill(null);
      for (let sz = 0; sz < 5; sz++) cells[cellId([0, 0, 0, 0, 0, 0, sz])] = mkCell(1000, 0.48, 0, null);
      cells[cellId([1, 1, 0, 0, 0, 0, 0])] = mkCell(420, 0.56, 0.018, 3.4);
      cells[cellId([1, 1, 0, 0, 0, 0, 1])] = mkCell(120, 0.58, 0.021, 3.1);
      cells[cellId([4, 0, 0, 0, 0, 0, 2])] = mkCell(180, 0.57, 0.019, 3.2);
      const weeklyBase = mkCell(400, 0.49, 0, null);
      const btData = {
        generatedAt: "2026-12-20T20:00:00",
        stocks: 40,
        span: ["2024-01-02", "2024-12-20"],
        conditions: {
          dims: DIMS.map(d => ({ key: d.key, label: d.label, weekly: !!d.weekly,
            states: d.states.map(s => ({ label: s.label, def: s.def })) })),
          horizons: [5, 20, 60],
          span: ["2024-01-02", "2024-12-20"],
          ranges: [{ key: "all", label: "全部", span: ["2024-01-02", "2024-12-20"] }],
          rules: { minTurnover: 2e7, minPrice: 10, sizeTiers: [50, 150, 450] },
          cells,
          weeklyBase,
          weeklyBases: [weeklyBase, weeklyBase, weeklyBase, weeklyBase, weeklyBase],
          lastWeek: "2024-12-20",
          today: [
            { code: "2330", name: "台積電", close: 1065, ret5: 0.044, m: [1 << 1, 1 << 1, 0, 0, 1 << 1], pm: [0, 0, 0, 0, 1 << 1], w: null, wm: null, pw: null, pwm: null },
            { code: "2317", name: "鴻海", close: 198.5, ret5: 0.056, m: [1 << 1, 1 << 1, 0, 0, 1 << 1], pm: [1 << 1, 1 << 1, 0, 0, 1 << 1], w: null, wm: null, pw: null, pwm: null },
            { code: "3017", name: "奇鋐", close: 648, ret5: 0.089, m: [1 << 4, 0, 0, 0, 1 << 2], pm: [0, 0, 0, 0, 1 << 2], w: null, wm: null, pw: null, pwm: null }
          ]
        }
      };
      const STUB = `<script>
        HTMLCanvasElement.prototype.getContext = function(){
          const noop = function(){ return this; };
          return new Proxy({ measureText: s => ({ width: String(s).length * 6.6 }),
            canvas:{width:300,height:150} }, { get:(o,k)=> k in o ? o[k] : noop });
        };
        ['clientWidth','offsetWidth'].forEach(k=>Object.defineProperty(HTMLElement.prototype,k,{get(){return 1200;}}));
        ['clientHeight','offsetHeight'].forEach(k=>Object.defineProperty(HTMLElement.prototype,k,{get(){return 400;}}));
        Element.prototype.scrollIntoView = function(){};
      </script>`;
      const buildBtHtml = () => inlinePage(read("backtest.html").replace("<title>", STUB + "<title>"),
        { "data/market-backtest.js": `window.MARKET_BACKTEST=${JSON.stringify(btData)};` });

      // 1) A1 collapsible desktop drawer + B3 outbound bridge link
      const vc1 = new VirtualConsole();
      const dom1 = new JSDOM(buildBtHtml(), {
        runScripts: "dangerously", pretendToBeVisual: true, virtualConsole: vc1,
        url: "http://localhost/backtest.html"
      });
      try {
        await sleep(100);
        const doc = dom1.window.document;
        const dBtn = doc.getElementById("btn-cond-drawer");
        const dBadge = doc.getElementById("cond-drawer-badge");
        const dRow = doc.getElementById("cond-drawer-row");
        t.eq("A1 backtest drawer: starts collapsed with 2 active chip conditions on badge",
          [dBtn.getAttribute("aria-expanded"), dBtn.getAttribute("aria-controls"),
           dRow.classList.contains("d-open"), dBadge.hidden, dBadge.textContent, dBtn.classList.contains("has-active")],
          ["false", "cond-drawer-row", false, false, "2", true]);

        dBtn.click();
        t.eq("A1 backtest drawer: clicking toggle expands #cond-drawer-row via .d-open",
          [dBtn.getAttribute("aria-expanded"), dRow.classList.contains("d-open")],
          ["true", true]);

        const insideBtn = dRow.querySelector("button");
        insideBtn.focus();
        dRow.dispatchEvent(new dom1.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        t.eq("A1 backtest drawer: Escape collapses drawer and restores focus to #btn-cond-drawer",
          [dBtn.getAttribute("aria-expanded"), dRow.classList.contains("d-open"), doc.activeElement === dBtn],
          ["false", false, true]);

        // B3 Outbound link: includes codes, from=bt, c, label, and size when tier selected
        const scLink = doc.getElementById("cond-screener-link");
        const hrefAll = scLink.getAttribute("href");
        t.ok("B3 outbound: #cond-screener-link uses .bridge-link and starts with screener.html#codes=",
          !scLink.hidden && scLink.classList.contains("bridge-link") &&
          hrefAll.startsWith("screener.html#codes=2330,2317") &&
          hrefAll.includes("&from=bt") && hrefAll.includes("&c=1.1.0.0.0.0.0") && hrefAll.includes("&label="),
          hrefAll);
        t.ok("B3 outbound: link text names matched stock count", scLink.textContent.includes("2 檔"), scLink.textContent);

        // Select large tier + toggle onlyNew -> bridge link reflects size=large & onlyNew=1 & 1 stock
        doc.querySelector('#cond-ctl [data-dim="6"] button[data-v="1"]').click();
        doc.querySelector("#cond-today [data-only-new]").click();
        const hrefNew = scLink.getAttribute("href");
        t.ok("B3 outbound: carries size=large and onlyNew=1 when tier and 新符合 are active",
          hrefNew.startsWith("screener.html#codes=2330&") &&
          hrefNew.includes("&size=large") && hrefNew.includes("&onlyNew=1"),
          hrefNew);

        // Clearing chip conditions hides drawer badge even while size tier remains set
        doc.querySelector('#cond-presets button[data-i="clear"]').click();
        t.eq("A1 backtest drawer: clearing chip conditions hides drawer badge (size tier is scope)",
          [dBadge.hidden, dBtn.classList.contains("has-active")],
          [true, false]);
      } finally { dom1.window.close(); }

      // 2) B3 Inbound (Screener -> Backtest) recipe bar
      const vc2 = new VirtualConsole();
      const dom2 = new JSDOM(buildBtHtml(), {
        runScripts: "dangerously", pretendToBeVisual: true, virtualConsole: vc2,
        url: "http://localhost/backtest.html#c=4.0.0.0.0.0.2&from=sc&label=%E6%8A%95%E4%BF%A1%E9%80%A3%E8%B2%B7&back=t-buy"
      });
      try {
        await sleep(100);
        const doc = dom2.window.document;
        const bar = doc.getElementById("cond-recipe-bar");
        const backLink = bar.querySelector(".recipe-link");
        t.ok("B3 inbound: #cond-recipe-bar shows applied screener label, threshold note, and return link",
          !bar.hidden && bar.textContent.includes("來自籌碼排行") &&
          bar.textContent.includes("投信連買") && bar.textContent.includes("回測標準門檻") &&
          backLink && backLink.getAttribute("href") === "screener.html#t-buy",
          bar.innerHTML);
        t.eq("B3 inbound: backtest title applies transferred condition + size tier",
          doc.getElementById("cond-title").textContent, "中型股 · 投信連買 ≥ 5 日");

        bar.querySelector("[data-recipe-dismiss]").click();
        t.eq("B3 inbound: clicking dismiss hides #cond-recipe-bar", bar.hidden, true);
      } finally { dom2.window.close(); }

      // 3) Regression: stale B3 recipe banner clears on preset / dim / rank-row changes, stays on range switch
      const vc3 = new VirtualConsole();
      const btData2 = JSON.parse(JSON.stringify(btData));
      btData2.conditions.ranges = [
        { key: "all", label: "全部", span: ["2024-01-02", "2024-12-20"], cells, weeklyBase, weeklyBases: btData.conditions.weeklyBases },
        { key: "3y", label: "近 3 年", span: ["2024-01-02", "2024-12-20"], cells, weeklyBase, weeklyBases: btData.conditions.weeklyBases }
      ];
      const buildBtHtml2 = () => inlinePage(read("backtest.html").replace("<title>", STUB + "<title>"),
        { "data/market-backtest.js": `window.MARKET_BACKTEST=${JSON.stringify(btData2)};` });
      const inboundUrl = "http://localhost/backtest.html#c=4.0.0.0.0.0.2&from=sc&label=%E6%8A%95%E4%BF%A1%E9%80%A3%E8%B2%B7&back=t-buy";

      const dom3 = new JSDOM(buildBtHtml2(), {
        runScripts: "dangerously", pretendToBeVisual: true, virtualConsole: vc3, url: inboundUrl
      });
      try {
        await sleep(100);
        const doc = dom3.window.document;
        const bar = doc.getElementById("cond-recipe-bar");
        t.eq("B3 inbound regression: recipe bar starts visible", bar.hidden, false);
        doc.querySelector('#range-seg button[data-range="3y"]').click();
        t.eq("B3 inbound regression: switching look-back range preserves #cond-recipe-bar", bar.hidden, false);
        doc.querySelector('#cond-presets button[data-i="0"]').click();
        t.eq("B3 inbound regression: clicking another preset clears stale #cond-recipe-bar", bar.hidden, true);
      } finally { dom3.window.close(); }

      const dom4 = new JSDOM(buildBtHtml2(), {
        runScripts: "dangerously", pretendToBeVisual: true, virtualConsole: new VirtualConsole(), url: inboundUrl
      });
      try {
        await sleep(100);
        const doc = dom4.window.document;
        const bar = doc.getElementById("cond-recipe-bar");
        doc.querySelector('#cond-ctl [data-dim="1"] button[data-v="1"]').click();
        t.eq("B3 inbound regression: clicking a condition dimension clears stale #cond-recipe-bar", bar.hidden, true);
      } finally { dom4.window.close(); }
    }
  }
};
