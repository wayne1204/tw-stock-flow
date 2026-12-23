/**
 * 條件回測's event rules, shared by pipeline/conditions.js (the whole-market
 * table) and backtest.html (one stock's events, computed in the page from its
 * data/stocks/<code>.js). See pipeline/conditions.js for what an event, the
 * pool and the excess are.
 *
 * Plain script (window.CondCore) or CommonJS, like web/js/backtest.js.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(require("./backtest.js"));
  else root.CondCore = factory(root.StockBacktest);
})(typeof self !== "undefined" ? self : this, function (B) {
  "use strict";

  const HORIZONS = [5, 20, 60];
  const MIN_TURNOVER = 2e7, MIN_PRICE = 10;
  const MIN_MARGIN_BASE = 100;     // lots; a smaller base makes the % change noise
  // 成交量: the last 5 sessions' mean volume against the 20 sessions before them
  const VOL_UP = 1.5, VOL_DOWN = 0.7;
  const LOCK_UP = 1.095, LOCK_DOWN = 0.905;
  // Calendar-day gap matching pipeline/stock_files.py DELISTED_AFTER_DAYS when
  // an explicit `s.delisted` flag is not present on the stock object.
  const DELISTED_AFTER_DAYS = 10;
  const MAX_WEEK_GAP = 9;          // days between two TDCC snapshots read as one week
  // TDCC shows a split's or stock dividend's new share count days to weeks after
  // the ex-date (seen up to 65 days): a week near one compares two share bases
  const ADJ_WINDOW = [-10, 70];

  // The page's 常用組合, by dimension key; it opens on the first. The deploy reads
  // them too, to ship these cells with the page (scripts/optimize_site.js).
  const PRESETS = [
    ["融資增＋法人買", { inst: 1, margin: 1 }],
    ["融資減＋法人買", { inst: 1, margin: 2 }],
    ["融資增＋法人賣", { inst: 2, margin: 1 }],
    ["散戶增＋大戶減", { holders: 1, big: 2 }],
    ["散戶減＋大戶增", { holders: 2, big: 1 }],
    ["投信連買", { inst: 4 }],
    ["外資投信同買", { inst: 3 }]
  ];
  // A year (or a figure) with fewer events than this is not shown
  const MIN_N = 20;

  // Each dimension's state 0 is 不限 (any). A day can be in several states of
  // one dimension at once (法人買超 and 外資投信同買), so states are tested, not
  // assigned. `weekly` dimensions come from TDCC snapshots.
  const DIMS = [
    { key: "inst", label: "法人", weekly: false, states: [
      { label: "不限" },
      { label: "三大法人買超", def: "近 5 日三大法人合計買超 > 前 20 日均量的 20%" },
      { label: "三大法人賣超", def: "近 5 日三大法人合計賣超 > 前 20 日均量的 20%" },
      { label: "外資、投信同買", def: "近 5 日外資、投信各自買超 > 前 20 日均量的 10%" },
      { label: "投信連買 ≥ 5 日", def: "投信連續 5 個交易日以上買超" }] },
    { key: "margin", label: "融資", weekly: false, states: [
      { label: "不限" },
      { label: "融資增加", def: "融資餘額近 5 日增加 > 5%（5 日前餘額至少 100 張）" },
      { label: "融資減少", def: "融資餘額近 5 日減少 > 5%（5 日前餘額至少 100 張）" }] },
    { key: "price", label: "股價", weekly: false, states: [
      { label: "不限" },
      { label: "近 5 日上漲", def: "收盤價近 5 日上漲 > 3%" },
      { label: "近 5 日下跌", def: "收盤價近 5 日下跌 > 3%" }] },
    { key: "volume", label: "成交量", weekly: false, states: [
      { label: "不限" },
      { label: "量增", def: `近 5 日均量 > 再前 20 日均量的 ${VOL_UP} 倍` },
      { label: "量縮", def: `近 5 日均量 < 再前 20 日均量的 ${VOL_DOWN} 倍` }] },
    { key: "holders", label: "股東人數（散戶）", weekly: true, states: [
      { label: "不限" },
      { label: "股東人數增加", def: "集保總股東人數週增 > 1%" },
      { label: "股東人數減少", def: "集保總股東人數週減 > 1%" }] },
    { key: "big", label: "大戶持股", weekly: true, states: [
      { label: "不限" },
      { label: "大戶持股增加", def: "> 400 張大戶持股比週增 > 0.2 個百分點" },
      { label: "大戶持股減少", def: "> 400 張大戶持股比週減 > 0.2 個百分點" }] },
    // Last, so a cell's size state is its id's lowest digit: id + tier files a
    // condition under a tier. Exactly one state holds on a day with a rank.
    { key: "size", label: "市值規模", weekly: false, filter: true, states: [
      { label: "全部" },
      { label: "大型股", def: "當日市值排名前 50" },
      { label: "中型股", def: "當日市值排名 51–150" },
      { label: "小型股", def: "當日市值排名 151–450" },
      { label: "微型股", def: "當日市值排名 451 之後" }] }
  ];
  // Button text for the states above, where the dimension's own name stands beside
  // it. Not in DIMS: the page reads those from the built table, which may be older.
  const SHORT = {
    "三大法人買超": "合計買超", "三大法人賣超": "合計賣超", "外資、投信同買": "外資投信同買",
    "融資增加": "增加", "融資減少": "減少", "股東人數增加": "增加",
    "股東人數減少": "減少", "大戶持股增加": "增加", "大戶持股減少": "減少",
    "大型股": "大型", "中型股": "中型", "小型股": "小型",
    "微型股": "微型"
  };
  const SIZES = DIMS.map(d => d.states.length);
  const CELLS = SIZES.reduce((a, b) => a * b, 1);
  const DAILY_DIMS = DIMS.map((d, i) => d.weekly ? -1 : i).filter(i => i >= 0);
  const HOLDERS = DIMS.findIndex(d => d.key === "holders"), BIG = DIMS.findIndex(d => d.key === "big");
  const VOLUME = DIMS.findIndex(d => d.key === "volume");
  const SIZE = DIMS.length - 1, NSIZE = SIZES[SIZE];
  if (DIMS[SIZE].key !== "size") throw new Error("the size dimension must be last");
  // A baseline cell: no chip condition, any size state (every pool day)
  const isBaseCell = id => id < NSIZE;

  /** Cell id ↔ the state chosen in each dimension (mixed radix, first dim slowest). */
  function cellId(states) {
    return states.reduce((id, s, d) => id * SIZES[d] + s, 0);
  }
  function cellStates(id) {
    const out = new Array(DIMS.length);
    for (let d = DIMS.length - 1; d >= 0; d--) { out[d] = id % SIZES[d]; id = Math.floor(id / SIZES[d]); }
    return out;
  }
  const isWeeklyCell = id => cellStates(id).some((s, d) => s && DIMS[d].weekly);

  const has = v => v !== null && v !== undefined && !Number.isNaN(v);
  const r4 = v => has(v) ? Math.round(v * 1e4) / 1e4 : null;

  /**
   * Corporate actions that change the issued share count (splits, capital
   * reductions and stock dividends). Cash dividends (`除息`) do not alter the
   * share count and are excluded here so they neither trigger ADJ_WINDOW skips
   * nor rescale historical TDCC share counts.
   */
  function shareEvents(s) {
    const out = [];
    for (const e of s.adjustments || []) {
      const r = has(e.sharesRatio) ? e.sharesRatio : (has(e.ratio) ? e.ratio : 1);
      out.push({ date: e.date, t: Date.parse(e.date), ratio: r });
    }
    for (const e of s.dividends || []) {
      if (has(e.sharesRatio) && e.sharesRatio !== 1)
        out.push({ date: e.date, t: Date.parse(e.date), ratio: e.sharesRatio });
      else if (typeof e.kind === "string" && e.kind.includes("權"))
        // Ex-rights without a fetched sharesRatio still alters TDCC share
        // counts (triggers ADJ_WINDOW skip without distorting cap rescaling).
        out.push({ date: e.date, t: Date.parse(e.date), ratio: 1 });
    }
    return out;
  }

  const calEndCache = new WeakMap();
  function calEndMs(calIx) {
    let ms = calEndCache.get(calIx);
    if (ms === undefined) {
      let last = null;
      for (const d of calIx.keys()) last = d;
      ms = last ? Date.parse(last) : NaN;
      calEndCache.set(calIx, ms);
    }
    return ms;
  }

  /**
   * Every cell whose chosen states are all true for one set of state masks
   * (bit s of masks[d] set = state s of dimension d holds). Memoized: there
   * are only a few thousand distinct mask sets.
   */
  const matchMemo = new Map();
  function matching(masks) {
    const key = masks.join(",");
    let out = matchMemo.get(key);
    if (out) return out;
    out = [0];
    for (let d = 0; d < DIMS.length; d++) {
      const next = [];
      for (const id of out) for (let s = 0; s < SIZES[d]; s++)
        if (s === 0 || (masks[d] >> s) & 1) next.push(id * SIZES[d] + s);
      out = next;
    }
    matchMemo.set(key, out);
    return out;
  }

  /**
   * Everything one stock contributes, in its own session index i. `tierAt`:
   * the stock's size tier by market session (sizeTiers).
   */
  function prepare(s, calIx, tierAt) {
    const rows = B.restore(s, true);
    const n = rows.length, calSize = calIx.size;
    const ci = rows.map(r => calIx.has(r.date) ? calIx.get(r.date) : -1);
    const tradable = r => !!r && has(r.open) && has(r.close) && r.open > 0 && r.close > 0 &&
      (!has(r.volume) || r.volume > 0);
    // Most recent valid close before row i (already restored for splits & dividends)
    const prevClose = new Float64Array(n).fill(NaN);
    let lastClose = NaN, lastTradable = -1;
    for (let i = 0; i < n; i++) {
      prevClose[i] = lastClose;
      if (has(rows[i].close) && rows[i].close > 0 && (!has(rows[i].volume) || rows[i].volume > 0)) {
        lastClose = rows[i].close;
        if (ci[i] >= 0) lastTradable = i;
      }
    }
    // Prefer the explicit `delisted` flag written by fetch_stocks.py (same
    // DELISTED_AFTER_DAYS calendar-day cutoff as stock_files.py) so Python and
    // JS share one definition; fall back to the calendar-day gap for synthetic
    // fixtures. Note: a rare prolonged trading suspension at the tail of the
    // dataset shares this signature until trading resumes.
    const lastDateMs = lastTradable >= 0 ? Date.parse(rows[lastTradable].date) : NaN;
    const endMs = typeof s.delisted === "boolean" ? NaN : calEndMs(calIx);
    const isDelisted = typeof s.delisted === "boolean"
      ? s.delisted
      : (!Number.isNaN(lastDateMs) && !Number.isNaN(endMs) &&
         (endMs - lastDateMs) / 864e5 > DELISTED_AFTER_DAYS);
    const lockedUp = j => {
      const a = rows[j], pc = prevClose[j];
      return !!a && !Number.isNaN(pc) && has(a.open) && has(a.high) && has(a.low) &&
        a.open >= pc * LOCK_UP && a.open === a.high && a.open === a.low;
    };
    const lockedDown = j => {
      const b = rows[j], pc = prevClose[j];
      return !!b && !Number.isNaN(pc) && has(b.open) && has(b.high) && has(b.low) && has(b.close) &&
        b.close <= pc * LOCK_DOWN && b.open === b.high && b.close === b.low;
    };

    // Entry must happen on the exact next market session ci[i] + 1
    const atExact = (i, k) => {
      if (ci[i] < 0) return -1;
      const target = ci[i] + k;
      for (let j = i + 1; j < n && ci[j] <= target; j++) if (ci[j] === target) return j;
      return -1;
    };
    const entry = rows.map((_, i) => {
      const j = atExact(i, 1);
      return j >= 0 && tradable(rows[j]) ? j : -1;
    });
    // Exit targets ci[i] + h; if halted or locked limit-down then, defer to the
    // first resumed / unlocked session. A stock that permanently delisted before
    // ci[i] + h settles at its final tradable close instead of vanishing.
    const resolveExit = (i, h) => {
      const e = entry[i];
      if (ci[i] < 0 || e < 0) return -1;
      const target = ci[i] + h;
      if (target >= calSize) return -1;
      for (let j = e + 1; j < n; j++) {
        if (ci[j] < target) continue;
        if (has(rows[j].close) && rows[j].close > 0 && (!has(rows[j].volume) || rows[j].volume > 0) &&
            !lockedDown(j)) return j;
      }
      return isDelisted && lastTradable >= e ? lastTradable : -1;
    };
    const exit = HORIZONS.map(h => rows.map((_, i) => resolveExit(i, h)));
    const fwd = HORIZONS.map((_, k) => rows.map((_, i) => {
      const a = rows[entry[i]], b = rows[exit[k][i]];
      return a && b && has(a.open) && a.open > 0 && has(b.close) ? b.close / a.open - 1 : null;
    }));

    const liq = new Array(n).fill(false);
    let tv = 0;
    for (let i = 0; i < n; i++) {
      const r = rows[i];
      // Liquidity screen uses actual traded turnover & unadjusted close price
      const raw = r.raw || r;
      tv += has(raw.volume) && has(raw.close) ? raw.volume * 1000 * raw.close : 0;
      if (i >= 20) {
        const q = rows[i - 20].raw || rows[i - 20];
        tv -= has(q.volume) && has(q.close) ? q.volume * 1000 * q.close : 0;
      }
      liq[i] = i >= 19 && tv / 20 >= MIN_TURNOVER && has(raw.close) && raw.close >= MIN_PRICE;
    }
    const pool = rows.map((_, i) => liq[i] && entry[i] >= 0 && fwd[0][i] !== null && !lockedUp(entry[i]));

    // Daily state masks
    const sum = (i, L, k) => {
      if (i - L + 1 < 0) return null;
      let t = 0;
      for (let j = i - L + 1; j <= i; j++) { if (!has(rows[j][k])) return null; t += rows[j][k]; }
      return t;
    };
    // mean of field k over the L sessions from `from` on; null if one is missing
    const mean = (from, L, k) => {
      if (from < 0) return null;
      let t = 0;
      for (let j = from; j < from + L; j++) { if (!has(rows[j][k])) return null; t += rows[j][k]; }
      return t / L;
    };
    const baseVol = i => {
      if (i < 20) return null;
      let t = 0;
      for (let j = i - 20; j < i; j++) { if (!has(rows[j].volume)) return null; t += rows[j].volume; }
      return t > 0 ? t / 20 : null;
    };
    const masks = rows.map(() => new Array(DIMS.length).fill(0));
    // A session missing from the market calendar (the stock files a day ahead
    // of TAIEX) keeps the last tier, so 今日符合 can still filter by size
    let lastTier = 0;
    const tier = ci.map(c => (lastTier = c >= 0 && tierAt ? tierAt[c] : lastTier));
    tier.forEach((t, i) => { if (t) masks[i][SIZE] = 1 << t; });
    const ret5 = new Array(n).fill(null);
    let trustRun = 0;
    for (let i = 0; i < n; i++) {
      const r = rows[i], m = masks[i];
      trustRun = has(r.trust) && r.trust > 0 ? trustRun + 1 : 0;
      const v = baseVol(i);
      const fo = sum(i, 5, "foreign"), tr = sum(i, 5, "trust"), de = sum(i, 5, "dealer");
      if (v && has(fo) && has(tr) && has(de)) {
        const inst = (fo + tr + de) / v;
        if (inst > 0.2) m[0] |= 1 << 1;
        if (inst < -0.2) m[0] |= 1 << 2;
        if (fo / v > 0.1 && tr / v > 0.1) m[0] |= 1 << 3;
      }
      if (trustRun >= 5) m[0] |= 1 << 4;
      const mb0 = i >= 5 ? rows[i - 5].marginBalance : null, mb1 = r.marginBalance;
      if (has(mb0) && has(mb1) && mb0 >= MIN_MARGIN_BASE) {
        const c = mb1 / mb0 - 1;
        if (c > 0.05) m[1] |= 1 << 1;
        if (c < -0.05) m[1] |= 1 << 2;
      }
      if (i >= 5 && has(rows[i - 5].close) && rows[i - 5].close > 0 && has(r.close)) {
        const c = ret5[i] = r.close / rows[i - 5].close - 1;
        if (c > 0.03) m[2] |= 1 << 1;
        if (c < -0.03) m[2] |= 1 << 2;
      }
      const v5 = i >= 24 ? mean(i - 4, 5, "volume") : null, v20 = v5 !== null ? mean(i - 24, 20, "volume") : null;
      if (v5 !== null && v20) {
        if (v5 > v20 * VOL_UP) m[VOLUME] |= 1 << 1;
        if (v5 < v20 * VOL_DOWN) m[VOLUME] |= 1 << 2;
      }
    }

    // TDCC snapshots on this stock's sessions, each against the one before
    const ix = new Map(rows.map((r, i) => [r.date, i]));
    const adj = shareEvents(s).map(e => e.t);
    const weeks = [];
    (s.holders || []).forEach((h, k, hs) => {
      const i = ix.get(h.date), p = hs[k - 1];
      if (i === undefined || !p) return;
      const t = Date.parse(h.date);
      if ((t - Date.parse(p.date)) / 864e5 > MAX_WEEK_GAP) return;
      if (adj.some(a => { const lag = (t - a) / 864e5; return lag >= ADJ_WINDOW[0] && lag <= ADJ_WINDOW[1]; })) return;
      const w = [0, 0];
      if (has(h.holders) && has(p.holders) && p.holders > 0) {
        const c = h.holders / p.holders - 1;
        if (c > 0.01) w[0] |= 1 << 1;
        if (c < -0.01) w[0] |= 1 << 2;
      }
      if (has(h.big400Pct) && has(p.big400Pct)) {
        const c = h.big400Pct - p.big400Pct;
        if (c > 0.2) w[1] |= 1 << 1;
        if (c < -0.2) w[1] |= 1 << 2;
      }
      weeks.push({ k, i, date: h.date, w });
    });

    return { rows, n, ci, entry, exit, fwd, liq, pool, masks, ret5, weeks, tier, prevClose };
  }

  // Weekly baseline id, past the last cell: every pool day on a TDCC snapshot
  const WEEKLY_BASE = CELLS;
  // the chip conditions alone: an onset is about them, not a change of tier
  const chip = m => { const c = m.slice(); c[SIZE] = 0; return c; };

  /**
   * Every event of one prepared stock, in date order per kind: fn(id, i) for
   * each cell `id` (size state 全部) whose chip conditions start on session i
   * while the stock is in the pool; id 0 (the daily baseline) on every pool
   * day, WEEKLY_BASE on every pool TDCC day. Daily cells first, then weekly.
   */
  function eachEvent(p, fn) {
    const seen = new Int32Array(CELLS).fill(-2);
    for (let i = 0; i < p.n; i++) {
      for (const id of matching(chip(p.masks[i]))) {
        const onset = seen[id] !== i - 1;
        seen[id] = i;
        if (!p.pool[i]) continue;
        if (id === 0 || onset) fn(id, i);
      }
    }
    const seenW = new Int32Array(CELLS).fill(-2);
    for (const w of p.weeks) {
      const masks = chip(p.masks[w.i]);
      masks[HOLDERS] = w.w[0]; masks[BIG] = w.w[1];
      for (const id of matching(masks)) {
        if (!isWeeklyCell(id)) continue;
        const onset = seenW[id] !== w.k - 1;
        seenW[id] = w.k;
        if (p.pool[w.i] && onset) fn(id, w.i);
      }
      if (p.pool[w.i]) fn(WEEKLY_BASE, w.i);
    }
  }

  return { HORIZONS, VOL_UP, VOL_DOWN, MIN_TURNOVER, MIN_PRICE, LOCK_UP, LOCK_DOWN, PRESETS, MIN_N, DIMS, SHORT, SIZES, CELLS, DAILY_DIMS,
    HOLDERS, BIG, SIZE, NSIZE, WEEKLY_BASE, isBaseCell, cellId, cellStates, isWeeklyCell, has, r4,
    shareEvents, matching, prepare, eachEvent, ADJ_WINDOW };
});
