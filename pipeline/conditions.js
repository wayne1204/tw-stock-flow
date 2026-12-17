/**
 * 條件回測 for backtest.html: for every combination of a few chip
 * conditions, what liquid stocks did over the next 5 / 20 / 60 sessions.
 *
 * Precomputed here, not in the browser: the whole market is ~1M stock-days,
 * too much to ship, while the summary of every combination is a few hundred
 * KB and opens from file://. Shared definitions (DIMS, cell ids) go to the
 * page with the data.
 *
 * Event   A stock whose condition starts on day t: true at t, not true at its
 *         previous session (for a weekly condition, its previous TDCC
 *         snapshot). Chip data is published after the close, so the trade
 *         enters at the next market session's open (skipped when that open is
 *         a locked limit-up: open ≥ prior close × 1.095 and open = low) and
 *         exits at the close h market sessions after t. A stock that does not
 *         trade on either of those sessions yields no sample.
 * Pool    Stocks with a 20-session average turnover ≥ NT$20M and a close
 *         ≥ NT$10 on day t, ETFs excluded. Events come from the pool only.
 * Excess  Return minus the equal-weighted mean return of the pool's stocks
 *         that signalled on the same day (same entry, same exit).
 * t       Of the excess, from calendar-time portfolios: on each session, the
 *         mean daily excess of every event still held (the entry day open →
 *         close, then close → close, each less the pool's same-day mean), so
 *         overlapping holdings are not counted twice; Newey-West, lag 5.
 *
 * Returns are price returns: splits and capital reductions are restored
 * (backtest.js restore), dividends are not.
 */
"use strict";

const B = require("../web/js/backtest.js");

const HORIZONS = [5, 20, 60];
const MIN_TURNOVER = 2e7, MIN_PRICE = 10;
const MIN_MARGIN_BASE = 100;     // lots; a smaller base makes the % change noise
const LOCK_UP = 1.095;
const MAX_WEEK_GAP = 9;          // days between two TDCC snapshots read as one week
// TDCC shows a split's new share count days to weeks after trading resumes
// (seen up to 65 days): a week near one compares two different share bases
const ADJ_WINDOW = [-10, 70];
const NW_LAG = 5, MIN_T_DAYS = 60;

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
  { key: "holders", label: "股東人數（散戶）", weekly: true, states: [
    { label: "不限" },
    { label: "股東人數增加", def: "集保總股東人數週增 > 1%" },
    { label: "股東人數減少", def: "集保總股東人數週減 > 1%" }] },
  { key: "big", label: "大戶持股", weekly: true, states: [
    { label: "不限" },
    { label: "大戶持股增加", def: "> 400 張大戶持股比週增 > 0.2 個百分點" },
    { label: "大戶持股減少", def: "> 400 張大戶持股比週減 > 0.2 個百分點" }] }
];
const SIZES = DIMS.map(d => d.states.length);
const CELLS = SIZES.reduce((a, b) => a * b, 1);
const DAILY_DIMS = DIMS.map((d, i) => d.weekly ? -1 : i).filter(i => i >= 0);
const HOLDERS = DIMS.findIndex(d => d.key === "holders"), BIG = DIMS.findIndex(d => d.key === "big");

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
 * Everything one stock contributes, in its own session index i.
 */
function prepare(s, calIx) {
  const rows = B.restore(s, true);
  const n = rows.length;
  const ci = rows.map(r => calIx.has(r.date) ? calIx.get(r.date) : -1);
  // the stock's row on market session ci[i] + k, if it traded then
  const at = (i, k) => {
    if (ci[i] < 0) return -1;
    for (let j = i + 1; j < n && ci[j] <= ci[i] + k; j++) if (ci[j] === ci[i] + k) return j;
    return -1;
  };
  const entry = rows.map((_, i) => at(i, 1));
  const exit = HORIZONS.map(h => rows.map((_, i) => at(i, h)));
  const fwd = HORIZONS.map((_, k) => rows.map((_, i) => {
    const a = rows[entry[i]], b = rows[exit[k][i]];
    return a && b && has(a.open) && a.open > 0 && has(b.close) ? b.close / a.open - 1 : null;
  }));

  const liq = new Array(n).fill(false);
  let tv = 0;
  for (let i = 0; i < n; i++) {
    const r = rows[i];
    tv += has(r.volume) && has(r.close) ? r.volume * 1000 * r.close : 0;
    if (i >= 20) { const q = rows[i - 20]; tv -= has(q.volume) && has(q.close) ? q.volume * 1000 * q.close : 0; }
    liq[i] = i >= 19 && tv / 20 >= MIN_TURNOVER && has(r.close) && r.close >= MIN_PRICE;
  }
  const locked = i => {
    const a = rows[entry[i]], p = rows[i];
    return !!a && has(a.open) && has(p.close) && a.open >= p.close * LOCK_UP && a.open === a.low;
  };
  const pool = rows.map((_, i) => liq[i] && entry[i] >= 0 && fwd[0][i] !== null && !locked(i));

  // Daily state masks
  const sum = (i, L, k) => {
    if (i - L + 1 < 0) return null;
    let t = 0;
    for (let j = i - L + 1; j <= i; j++) { if (!has(rows[j][k])) return null; t += rows[j][k]; }
    return t;
  };
  const baseVol = i => {
    if (i < 20) return null;
    let t = 0;
    for (let j = i - 20; j < i; j++) { if (!has(rows[j].volume)) return null; t += rows[j].volume; }
    return t > 0 ? t / 20 : null;
  };
  const masks = rows.map(() => new Array(DIMS.length).fill(0));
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
  }

  // TDCC snapshots on this stock's sessions, each against the one before
  const ix = new Map(rows.map((r, i) => [r.date, i]));
  const adj = (s.adjustments || []).map(e => Date.parse(e.date));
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

  return { rows, n, ci, entry, exit, fwd, liq, pool, masks, ret5, weeks };
}

// Histogram quantiles: 0.05% bins over −50% … +100%, ends clamped
const BIN = 0.0005, LO = -0.5, NBIN = 3000;
const binOf = v => Math.max(0, Math.min(NBIN - 1, Math.floor((v - LO) / BIN)));
function quantileOf(hist, n, p) {
  const want = p * n;
  let acc = 0;
  for (let b = 0; b < NBIN; b++) {
    if (acc + hist[b] >= want && hist[b]) return LO + (b + (want - acc) / hist[b]) * BIN;
    acc += hist[b];
  }
  return null;
}

function neweyWest(xs, lag) {
  const n = xs.length;
  const mu = xs.reduce((a, b) => a + b, 0) / n;
  const e = xs.map(x => x - mu);
  let s = e.reduce((a, b) => a + b * b, 0) / n;
  for (let l = 1; l <= Math.min(lag, n - 1); l++) {
    let g = 0;
    for (let t = l; t < n; t++) g += e[t] * e[t - l];
    s += 2 * (1 - l / (lag + 1)) * g / n;
  }
  return s > 1e-24 && Math.abs(mu) > 1e-12 ? mu / Math.sqrt(s / n) : null;
}

/**
 * @param stocks  stock objects as fetch_stocks.py writes them
 * @param taiex   TAIEX daily rows: the market calendar
 */
function conditions(stocks, taiex) {
  stocks = stocks.filter(s => !/^00/.test(s.code));
  const cal = taiex.map(r => r.date);
  const calIx = new Map(cal.map((d, i) => [d, i]));
  const N = cal.length, K = HORIZONS.length;

  // Pass 1: the pool's same-day means. fwdSum[k][c]: by signal day; oc / cc:
  // daily returns for the calendar-time portfolios.
  const fwdSum = HORIZONS.map(() => new Float64Array(N)), fwdCnt = HORIZONS.map(() => new Uint32Array(N));
  const ocSum = new Float64Array(N), ocCnt = new Uint32Array(N), ccSum = new Float64Array(N), ccCnt = new Uint32Array(N);
  let lastWeek = null, lastDate = null;
  for (const s of stocks) {
    const p = prepare(s, calIx);
    if (p.n < 120) continue;
    const { rows, ci } = p;
    for (let i = 0; i < p.n; i++) {
      if (ci[i] < 0) continue;
      if (p.pool[i]) for (let k = 0; k < K; k++) if (p.fwd[k][i] !== null) { fwdSum[k][ci[i]] += p.fwd[k][i]; fwdCnt[k][ci[i]]++; }
      // daily pool: liquid as of the session before, so today's own price
      // move does not decide who is in it
      if (!p.liq[i - 1] || ci[i - 1] !== ci[i] - 1) continue;
      const r = rows[i];
      if (has(r.open) && r.open > 0 && has(r.close)) { ocSum[ci[i]] += r.close / r.open - 1; ocCnt[ci[i]]++; }
      const q = rows[i - 1];
      if (has(q.close) && q.close > 0 && has(r.close)) { ccSum[ci[i]] += r.close / q.close - 1; ccCnt[ci[i]]++; }
    }
    for (const w of p.weeks) if (!lastWeek || w.date > lastWeek) lastWeek = w.date;
    if (!lastDate || rows[p.n - 1].date > lastDate) lastDate = rows[p.n - 1].date;
  }
  const mean = (s, c) => Array.from(s, (v, i) => c[i] ? v / c[i] : null);
  const poolFwd = HORIZONS.map((_, k) => mean(fwdSum[k], fwdCnt[k]));
  const poolOC = mean(ocSum, ocCnt), poolCC = mean(ccSum, ccCnt);

  // Accumulators, created on a cell's first event. id CELLS is the weekly
  // baseline: every pool stock on a TDCC snapshot day.
  const WEEKLY_BASE = CELLS;
  const acc = new Map();
  const accOf = id => {
    let a = acc.get(id);
    if (!a) {
      a = { events: 0, first: null, last: null, h: HORIZONS.map(() => ({
        n: 0, up: 0, sum: 0, ex: 0, exUp: 0, hist: new Uint32Array(NBIN),
        tSum: new Float64Array(N), tCnt: new Uint32Array(N), years: new Map() })) };
      acc.set(id, a);
    }
    return a;
  };
  let used = 0, first = null;

  function addEvent(id, p, i, dailyEx) {
    const a = accOf(id), date = p.rows[i].date, y = date.slice(0, 4);
    a.events++;
    if (!a.first || date < a.first) a.first = date;
    if (!a.last || date > a.last) a.last = date;
    for (let k = 0; k < K; k++) {
      const v = p.fwd[k][i], base = poolFwd[k][p.ci[i]];
      if (v === null || base === null) continue;
      const s = a.h[k], ex = v - base;
      s.n++; s.sum += v; s.ex += ex;
      if (v > 0) s.up++;
      if (ex > 0) s.exUp++;
      s.hist[binOf(v)]++;
      const yr = s.years.get(y) || s.years.set(y, [0, 0, 0]).get(y);
      yr[0]++; if (v > 0) yr[1]++; yr[2] += ex;
      // calendar-time portfolio: this position's daily excess while held
      const c0 = p.ci[p.entry[i]], c1 = c0 + HORIZONS[k] - 1;
      for (let c = c0; c <= c1; c++) {
        const e = dailyEx(c, c0);
        if (e === null) continue;
        s.tSum[c] += e; s.tCnt[c]++;
      }
    }
  }

  // Pass 2: events
  const today = [];
  for (const s of stocks) {
    const p = prepare(s, calIx);
    if (p.n < 120) continue;
    used++;
    if (!first || p.rows[0].date < first) first = p.rows[0].date;
    const { rows, ci } = p;
    // this stock's daily excess on calendar session c (0 while not trading)
    const rowAt = new Map(ci.map((c, i) => [c, i]));
    const dailyEx = (c, c0) => {
      const i = rowAt.get(c);
      if (c === c0) {
        const r = rows[i];
        return poolOC[c] === null || !has(r.open) || !(r.open > 0) || !has(r.close) ? null : r.close / r.open - 1 - poolOC[c];
      }
      if (poolCC[c] === null) return null;
      if (i === undefined) return -poolCC[c];
      const q = rows[i - 1], r = rows[i];
      return q && has(q.close) && q.close > 0 && has(r.close) ? r.close / q.close - 1 - poolCC[c] : null;
    };

    const seen = new Int32Array(CELLS).fill(-2);
    for (let i = 0; i < p.n; i++) {
      const cells = matching(p.masks[i]);
      for (const id of cells) {
        const onset = seen[id] !== i - 1;
        seen[id] = i;
        if (!p.pool[i]) continue;
        if (id === 0) addEvent(0, p, i, dailyEx);           // the daily baseline: every pool day
        else if (onset) addEvent(id, p, i, dailyEx);
      }
    }
    const seenW = new Int32Array(CELLS).fill(-2);
    for (const w of p.weeks) {
      const masks = p.masks[w.i].slice();
      masks[HOLDERS] = w.w[0]; masks[BIG] = w.w[1];
      for (const id of matching(masks)) {
        if (!isWeeklyCell(id)) continue;
        const onset = seenW[id] !== w.k - 1;
        seenW[id] = w.k;
        if (p.pool[w.i] && onset) addEvent(id, p, w.i, dailyEx);
      }
      if (p.pool[w.i]) addEvent(WEEKLY_BASE, p, w.i, dailyEx);
    }

    // 今日符合: the latest session, for stocks in the pool's liquidity screen
    const L = p.n - 1;
    if (rows[L].date === lastDate && p.liq[L]) {
      const lw = p.weeks[p.weeks.length - 1];
      const fresh = lw && lw.date === lastWeek;
      const pw = fresh && p.weeks[p.weeks.length - 2];
      today.push({
        code: s.code, name: s.name, close: rows[L].close, ret5: r4(p.ret5[L]),
        m: DAILY_DIMS.map(d => p.masks[L][d]), pm: DAILY_DIMS.map(d => L ? p.masks[L - 1][d] : 0),
        // A weekly condition is read as the backtest reads it: TDCC states
        // with the daily states of that snapshot's session (wm), and the
        // week before with its own session's (pwm)
        w: fresh ? lw.w : null, wm: fresh ? DAILY_DIMS.map(d => p.masks[lw.i][d]) : null,
        // the previous snapshot counts only if it is the week right before
        pw: fresh && pw && pw.k === lw.k - 1 ? pw.w : null,
        pwm: fresh && pw && pw.k === lw.k - 1 ? DAILY_DIMS.map(d => p.masks[pw.i][d]) : null
      });
    }
  }

  // A baseline's excess is zero by construction, and its calendar-time
  // portfolio is ~the pool itself: a tiny drift (the pool's daily turnover of
  // members) over a tiny variance reads as a large t. So no t for baselines.
  const summarize = (a, base) => a && {
    events: a.events, span: [a.first, a.last],
    h: a.h.map(s => {
      const days = [];
      for (let c = 0; c < N; c++) if (s.tCnt[c]) days.push(s.tSum[c] / s.tCnt[c]);
      return {
        n: s.n,
        up: s.n ? r4(s.up / s.n) : null,
        mean: s.n ? r4(s.sum / s.n) : null,
        q: s.n ? [0.1, 0.25, 0.5, 0.75, 0.9].map(q => r4(quantileOf(s.hist, s.n, q))) : null,
        ex: s.n ? r4(s.ex / s.n) : null,
        exUp: s.n ? r4(s.exUp / s.n) : null,
        t: !base && days.length >= MIN_T_DAYS ? (v => v === null ? null : Math.round(v * 100) / 100)(neweyWest(days, NW_LAG)) : null,
        years: [...s.years].sort().map(([y, v]) => [y, v[0], r4(v[1] / v[0]), r4(v[2] / v[0])])
      };
    })
  };

  const cells = [];
  for (let id = 0; id < CELLS; id++) cells.push(summarize(acc.get(id), id === 0));
  return {
    stocks: used, span: [first, lastDate], lastWeek,
    horizons: HORIZONS,
    rules: { minTurnover: MIN_TURNOVER, minPrice: MIN_PRICE, lockUp: LOCK_UP },
    dims: DIMS,
    cells,
    weeklyBase: summarize(acc.get(WEEKLY_BASE), true),
    today: today.sort((a, b) => a.code < b.code ? -1 : 1)
  };
}

module.exports = { conditions, DIMS, HORIZONS, cellId, cellStates, isWeeklyCell };
