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
 *         that signalled on the same day (same entry, same exit). Within a
 *         size tier, the mean of that tier's pool stocks.
 * Size    Market-cap rank on day t among every built stock (ETFs excluded,
 *         illiquid ones included): close × shares outstanding from the TDCC
 *         snapshot on or before t (the first snapshot, before TDCC history
 *         starts). Tiers: SIZE_TIERS. A filter, not a condition: an event is
 *         the onset of the chip conditions, filed under the tier on its day.
 * t       Of the excess, from calendar-time portfolios: on each session, the
 *         mean daily excess of every event still held (the entry day open →
 *         close, then close → close, each less the pool's same-day mean), so
 *         overlapping holdings are not counted twice; Newey-West with adaptive
 *         bandwidth max(5, round(4·(T/100)^(2/9))).
 *
 * Returns are total returns: splits, capital reductions and ex-rights /
 * ex-dividends are restored (backtest.js restore).
 */
"use strict";

// The event rules, shared with backtest.html's single-stock view
const C = require("../web/js/conditions-core.js");
const { HORIZONS, MIN_TURNOVER, MIN_PRICE, LOCK_UP, LOCK_DOWN, ADJ_WINDOW, DIMS, CELLS, DAILY_DIMS, NSIZE, WEEKLY_BASE,
  isBaseCell, cellId, cellStates, isWeeklyCell, has, r4, shareEvents, prepare, eachEvent } = C;
const NW_LAG = 5, MIN_T_DAYS = 60;
// Rank cut-offs of 大型 / 中型 / 小型; the rest are 微型. Same cut as
// web/js/common.js TIERS.
const SIZE_TIERS = [50, 150, 450];
// Look-back windows the page can pick, by signal date, ending on the latest
// session. Each is its own full table; the first is the page's default.
const RANGES = [
  { key: "10y", years: 10, label: "10 年" },
  { key: "5y", years: 5, label: "5 年" },
  { key: "3y", years: 3, label: "3 年" }
];
// The first signal date a window of `years` keeps: the day after the same
// date `years` earlier (Feb 29 falls back to Feb 28)
function rangeStart(lastDate, years) {
  const [y, m, d] = lastDate.split("-").map(Number);
  const t = new Date(Date.UTC(y - years, m - 1, Math.min(d, m === 2 ? 28 : d)));
  t.setUTCDate(t.getUTCDate() + 1);
  return t.toISOString().slice(0, 10);
}


/**
 * Market cap on each market session the stock traded (calendar index → NT$),
 * on today's share basis: unadjusted close ÷ cumulative share-count ratio ×
 * TDCC shares outstanding rescaled across splits, capital reductions and free
 * stock dividends (cash dividends do not change the share count). Snapshots
 * inside a share-changing event's TDCC lag are skipped.
 */
function capSeries(s, rows, calIx, N) {
  const ev = shareEvents(s);
  const snaps = [];
  for (const h of s.holders || []) {
    let lots = h.lots || (has(h.holders) && has(h.avgLots) ? h.holders * h.avgLots : null);
    if (!lots) continue;
    const t = Date.parse(h.date);
    if (ev.some(e => { const lag = (t - e.t) / 864e5; return lag >= ADJ_WINDOW[0] && lag <= ADJ_WINDOW[1]; })) continue;
    for (const e of ev) if (h.date < e.date) lots *= e.ratio;
    snaps.push({ date: h.date, lots });
  }
  const out = new Float64Array(N).fill(NaN);
  if (!snaps.length) return out;
  let j = 0;
  for (const r of rows) {
    const c = calIx.get(r.date);
    const rawClose = (r.raw || r).close;
    if (c === undefined || !has(rawClose) || !(rawClose > 0)) continue;
    let f = 1;
    for (const e of ev) if (r.date < e.date) f *= e.ratio;
    while (j + 1 < snaps.length && snaps[j + 1].date <= r.date) j++;
    out[c] = (rawClose / f) * snaps[j].lots * 1000;
  }
  return out;
}

/** Each stock's size tier (1 大型 … 4 微型, 0 = no rank) on every market session. */
function sizeTiers(stocks, calIx, N) {
  const caps = stocks.map(s => capSeries(s, s.daily, calIx, N));
  const tiers = stocks.map(() => new Uint8Array(N));
  const ix = stocks.map((_, k) => k);
  for (let c = 0; c < N; c++) {
    const on = ix.filter(k => !Number.isNaN(caps[k][c])).sort((a, b) => caps[b][c] - caps[a][c]);
    on.forEach((k, r) => {
      const t = SIZE_TIERS.findIndex(u => r < u);
      tiers[k][c] = t < 0 ? SIZE_TIERS.length + 1 : t + 1;
    });
  }
  return new Map(stocks.map((s, k) => [s.code, tiers[k]]));
}


// Histogram quantiles: 0.1% bins over −95% … +205%, ends clamped
const BIN = 0.001, LO = -0.95, NBIN = 3000;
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
 * @param opts    { ranges }: windows other than RANGES; one may name its own
 *                first date (`since`) in place of `years`
 * @returns       the RANGES[0] table at the top level, and `ranges`: every
 *                window's own table ({key, label, since, span, cells,
 *                weeklyBase, weeklyBases}), the first being the top level's;
 *                `pool`: the pool's mean forward return on each session
 */
function conditions(stocks, taiex, opts = {}) {
  const ranges = opts.ranges || RANGES;
  stocks = stocks.filter(s => !/^00/.test(s.code));
  const cal = taiex.map(r => r.date);
  const calIx = new Map(cal.map((d, i) => [d, i]));
  const N = cal.length, K = HORIZONS.length;
  const tiers = sizeTiers(stocks, calIx, N);

  // Pass 1: the pool's same-day means, for the whole pool (g = 0) and for each
  // size tier (g = tier). fwdSum[g][k][c]: by signal day; oc / cc: daily
  // returns for the calendar-time portfolios.
  const G = NSIZE;
  const grid = (T) => Array.from({ length: G }, () => new T(N));
  const fwdSum = Array.from({ length: G }, () => HORIZONS.map(() => new Float64Array(N)));
  const fwdCnt = Array.from({ length: G }, () => HORIZONS.map(() => new Uint32Array(N)));
  const ocSum = grid(Float64Array), ocCnt = grid(Uint32Array), ccSum = grid(Float64Array), ccCnt = grid(Uint32Array);
  let lastWeek = null, lastDate = null;
  for (const s of stocks) {
    const p = prepare(s, calIx, tiers.get(s.code));
    if (p.n < 120) continue;
    const { rows, ci } = p;
    for (let i = 0; i < p.n; i++) {
      if (ci[i] < 0) continue;
      const gs = p.tier[i] ? [0, p.tier[i]] : [0];
      if (p.pool[i]) for (const g of gs) for (let k = 0; k < K; k++)
        if (p.fwd[k][i] !== null) { fwdSum[g][k][ci[i]] += p.fwd[k][i]; fwdCnt[g][k][ci[i]]++; }
      // daily pool: liquid, and in its tier, as of the session before, so
      // today's own price move does not decide who is in it (a stock that
      // jumps today would otherwise leave a small tier on its best day)
      if (!p.liq[i - 1] || ci[i - 1] !== ci[i] - 1) continue;
      const gd = p.tier[i - 1] ? [0, p.tier[i - 1]] : [0];
      const r = rows[i], q = rows[i - 1];
      const oc = has(r.open) && r.open > 0 && has(r.close) ? r.close / r.open - 1 : null;
      const cc = has(q.close) && q.close > 0 && has(r.close) ? r.close / q.close - 1 : null;
      for (const g of gd) {
        if (oc !== null) { ocSum[g][ci[i]] += oc; ocCnt[g][ci[i]]++; }
        if (cc !== null) { ccSum[g][ci[i]] += cc; ccCnt[g][ci[i]]++; }
      }
    }
    for (const w of p.weeks) if (!lastWeek || w.date > lastWeek) lastWeek = w.date;
    if (!lastDate || rows[p.n - 1].date > lastDate) lastDate = rows[p.n - 1].date;
  }
  const mean = (s, c) => Array.from(s, (v, i) => c[i] ? v / c[i] : null);
  const poolFwd = fwdSum.map((fs, g) => fs.map((f, k) => mean(f, fwdCnt[g][k])));
  const poolOC = ocSum.map((o, g) => mean(o, ocCnt[g])), poolCC = ccSum.map((c, g) => mean(c, ccCnt[g]));

  // Accumulators, one set per look-back window, created on a cell's first
  // event. Ids WEEKLY_BASE + g are the weekly baselines: every pool stock (of tier
  // g) on a TDCC snapshot day.
  const since = ranges.map(r => r.since || rangeStart(lastDate, r.years));
  const accs = ranges.map(() => new Map());
  const isBase = id => isBaseCell(id) || id >= WEEKLY_BASE;
  const accOf = (acc, id) => {
    let a = acc.get(id);
    if (!a) {
      const base = isBase(id);
      a = { events: 0, first: null, last: null, h: HORIZONS.map(() => ({
        n: 0, up: 0, sum: 0, ex: 0, exUp: 0, hist: new Uint32Array(NBIN),
        // Baseline cells discard t (excess is zero by construction) and their
        // daily overlap would exceed Uint16; skip allocating/filling tSum/tCnt.
        tSum: base ? null : new Float32Array(N),
        tCnt: base ? null : new Uint16Array(N),
        years: new Map() })) };
      acc.set(id, a);
    }
    return a;
  };
  let used = 0, first = null;

  // One event into cell `id` of every window that holds its date, its
  // excess against pool group g
  function addEvent(id, g, p, i, dailyEx) {
    const date = p.rows[i].date, y = date.slice(0, 4);
    const as = [];
    for (let r = 0; r < ranges.length; r++) if (date >= since[r]) as.push(accOf(accs[r], id));
    if (!as.length) return;
    for (const a of as) {
      a.events++;
      if (!a.first || date < a.first) a.first = date;
      if (!a.last || date > a.last) a.last = date;
    }
    for (let k = 0; k < K; k++) {
      const v = p.fwd[k][i], base = poolFwd[g][k][p.ci[i]];
      if (v === null || base === null) continue;
      const ex = v - base, b = binOf(v);
      for (const a of as) {
        const s = a.h[k];
        s.n++; s.sum += v; s.ex += ex;
        if (v > 0) s.up++;
        if (ex > 0) s.exUp++;
        s.hist[b]++;
        const yr = s.years.get(y) || s.years.set(y, [0, 0, 0]).get(y);
        yr[0]++; if (v > 0) yr[1]++; yr[2] += ex;
      }
      if (isBase(id)) continue;
      // calendar-time portfolio: this position's daily excess while actually held
      const c0 = p.ci[p.entry[i]], xIdx = p.exit[k][i], c1 = xIdx >= 0 ? Math.max(c0, p.ci[xIdx]) : -1;
      for (let c = c0; c <= c1; c++) {
        const e = dailyEx(c, c0, g);
        if (e === null) continue;
        for (const a of as) { a.h[k].tSum[c] += e; a.h[k].tCnt[c]++; }
      }
    }
  }
  // An event goes to its condition cell (size 全部) and to the same cell
  // under the stock's tier that day
  const file = (id, p, i, dailyEx) => {
    addEvent(id, 0, p, i, dailyEx);
    if (p.tier[i]) addEvent(id + p.tier[i], p.tier[i], p, i, dailyEx);
  };

  // Pass 2: events
  const today = [];
  for (const s of stocks) {
    const p = prepare(s, calIx, tiers.get(s.code));
    if (p.n < 120) continue;
    used++;
    if (!first || p.rows[0].date < first) first = p.rows[0].date;
    const { rows, ci } = p;
    // this stock's daily excess on calendar session c (0 while not trading),
    // against pool group g
    const rowAt = new Map(ci.map((c, i) => [c, i]));
    const dailyEx = (c, c0, g) => {
      const i = rowAt.get(c);
      if (c === c0) {
        const r = i !== undefined ? rows[i] : null;
        return poolOC[g][c] === null || !r || !has(r.open) || !(r.open > 0) || !has(r.close)
          ? null : r.close / r.open - 1 - poolOC[g][c];
      }
      if (poolCC[g][c] === null) return null;
      if (i === undefined || !has(rows[i].close) || !(rows[i].close > 0)) return -poolCC[g][c];
      const pc = p.prevClose[i];
      return !Number.isNaN(pc) && pc > 0 ? rows[i].close / pc - 1 - poolCC[g][c] : null;
    };
    // id 0 (the daily baseline) on every pool day, the weekly baseline on every TDCC one
    eachEvent(p, (id, i) => file(id, p, i, dailyEx));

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
      if (!base && s.tCnt) for (let c = 0; c < N; c++) if (s.tCnt[c]) days.push(s.tSum[c] / s.tCnt[c]);
      const lag = Math.max(NW_LAG, Math.round(4 * Math.pow(days.length / 100, 2 / 9)));
      return {
        n: s.n,
        up: s.n ? r4(s.up / s.n) : null,
        mean: s.n ? r4(s.sum / s.n) : null,
        q: s.n ? [0.1, 0.25, 0.5, 0.75, 0.9].map(q => r4(quantileOf(s.hist, s.n, q))) : null,
        ex: s.n ? r4(s.ex / s.n) : null,
        exUp: s.n ? r4(s.exUp / s.n) : null,
        t: !base && days.length >= MIN_T_DAYS ? (v => v === null ? null : Math.round(v * 100) / 100)(neweyWest(days, lag)) : null,
        years: [...s.years].sort().map(([y, v]) => [y, v[0], r4(v[1] / v[0]), r4(v[2] / v[0])])
      };
    })
  };

  const tables = ranges.map((r, k) => {
    const acc = accs[k];
    const cells = [];
    for (let id = 0; id < CELLS; id++) cells.push(summarize(acc.get(id), isBaseCell(id)));
    const weeklyBases = Array.from({ length: G }, (_, g) => summarize(acc.get(WEEKLY_BASE + g), true));
    // span: from the window's start, or the history's when that is later
    return { key: r.key, label: r.label || r.key, years: r.years || null, since: since[k],
      span: [first > since[k] ? first : since[k], lastDate], cells, weeklyBase: weeklyBases[0], weeklyBases };
  });
  const top = tables[0];
  return {
    stocks: used, span: top.span, lastWeek,
    horizons: HORIZONS,
    rules: { minTurnover: MIN_TURNOVER, minPrice: MIN_PRICE, lockUp: LOCK_UP, lockDown: LOCK_DOWN, sizeTiers: SIZE_TIERS },
    dims: DIMS,
    cells: top.cells,
    weeklyBase: top.weeklyBase,
    weeklyBases: top.weeklyBases,
    ranges: tables,
    // The whole pool's same-day mean forward return by signal session, for
    // backtest.html to measure one stock's events against (window-free)
    pool: { dates: cal, fwd: poolFwd[0].map(f => f.map(r4)) },
    today: today.sort((a, b) => a.code < b.code ? -1 : 1)
  };
}

module.exports = { conditions, DIMS, HORIZONS, SIZE_TIERS, RANGES, rangeStart, cellId, cellStates, isWeeklyCell, capSeries, sizeTiers };

