/**
 * Single-stock factor event study for stock.html.
 *
 * Shared by the page (loaded via <script src>, so it works over file://) and by
 * the Node test suite. Describes the past only: how each chip factor lined up
 * with the stock's forward return, never a reading for today.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.StockBacktest = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const has = v => v !== null && v !== undefined && !Number.isNaN(v);

  /**
   * Splits and capital reductions (`adjustments`) rescale both prices and
   * traded lot counts before resumption; when `chips` is true (backtests),
   * ex-dividends and ex-rights (`dividends`) also rescale prices so returns
   * and price/MA factors reflect total return without distorting traded lots.
   */
  const CHIP_LOTS = ["foreign", "trust", "dealer", "mainForce", "marginBalance", "marginChange"];
  function restore(s, chips) {
    const adjs = s.adjustments || [];
    const divs = chips ? (s.dividends || []) : [];
    if (!adjs.length && !divs.length) return s.daily;
    const px = (v, f) => has(v) ? +(v / f).toFixed(4) : v;
    const lots = (v, f) => has(v) ? Math.round(v * f) : v;
    // Volume 0 means a halt, so a session that traded keeps at least a lot
    const volume = (v, f) => v > 0 ? Math.max(1, lots(v, f)) : v;
    return s.daily.map(r => {
      let fp = 1, fl = 1;
      for (const e of adjs) if (r.date < e.date) {
        fp *= e.ratio;
        fl *= has(e.sharesRatio) ? e.sharesRatio : e.ratio;
      }
      for (const e of divs) if (r.date < e.date) fp *= e.ratio;
      if (fp === 1 && fl === 1) return r;
      const out = { ...r, open: px(r.open, fp), high: px(r.high, fp), low: px(r.low, fp),
                    close: px(r.close, fp), volume: volume(r.volume, fl), raw: r };
      if (chips && fl !== 1) for (const k of CHIP_LOTS) out[k] = lots(r[k], fl);
      return out;
    });
  }

  /**
   * The exchanges' price limits: ±10% of the reference price, rounded inward to
   * a price tick. A tick is up to 0.5% of the price, so a limit-up can be +9.5%
   * or less (91.8 → 100.5 is +9.48%; under NT$10 it gets to +9.2%).
   */
  const TICKS = [[10, 0.01], [50, 0.05], [100, 0.1], [500, 0.5], [1000, 1], [Infinity, 5]];
  const tickOf = p => TICKS.find(t => p < t[0])[1];
  // 1e-6: binary fractions, so a limit that is itself a tick stays put
  const limitUp = ref => { const p = ref * 1.1, t = tickOf(p); return Math.floor(p / t + 1e-6) * t; };
  const limitDown = ref => { const p = ref * 0.9, t = tickOf(p); return Math.ceil(p / t - 1e-6) * t; };
  // Restored rows are compared in the prices of their day. Restored prices keep
  // four decimals, so the reference is taken that much towards the limit.
  const dayRef = (r, ref) => { const raw = r.raw && r.raw.open; return raw && r.open ? ref * raw / r.open : ref; };
  const slack = r => r.raw ? 1e-4 / r.open + 1e-6 : 0;
  const at = (r, k) => (r.raw || r)[k];
  /** Opened at the upper limit and never left it: nobody could buy. `ref`: the last close, restored alike. */
  const lockedUp = (r, ref) => !!r && ref > 0 && has(r.open) && has(r.high) && has(r.low) &&
    r.open === r.high && r.open === r.low && at(r, "open") + 1e-9 >= limitUp(dayRef(r, ref) * (1 - slack(r)));
  /** Opened at the day's high, closed at its low, and that is the lower limit: taken as unsellable. */
  const lockedDown = (r, ref) => !!r && ref > 0 && has(r.open) && has(r.high) && has(r.low) && has(r.close) &&
    r.open === r.high && r.close === r.low && at(r, "close") - 1e-9 <= limitDown(dayRef(r, ref) * (1 + slack(r)));

  const MAX_ENTRY_GAP_DAYS = 10;
  const tradable = r => !!r && has(r.open) && has(r.close) && r.open > 0 && r.close > 0 &&
    (!has(r.volume) || r.volume > 0);

  /**
   * Forward return for each session. Chip data for day t is published after
   * the close, so the first price anyone could trade on it is day t+1's open
   * (skipped when halted or locked limit-up); the position exits at day t+N's
   * close (deferred to the first resumed / unlocked session if halted or locked
   * limit-down). `market` may be TAIEX rows or a pool `{ dates, fwd }` (where
   * `fwd` is the signal day's equal-weighted pool mean, matching conditions.js).
   * Optional `calendar` (date strings or `{ date }` rows) aligns raw mode to
   * the same market session calendar so sample counts stay consistent across
   * benchmarks even for halted stocks.
   */
  function forwardReturns(rows, N, market, calendar) {
    const n = rows.length;
    const prevClose = new Float64Array(n).fill(NaN);
    let lastClose = NaN;
    for (let i = 0; i < n; i++) {
      prevClose[i] = lastClose;
      if (has(rows[i].close) && rows[i].close > 0) lastClose = rows[i].close;
    }
    const stuckUp = j => lockedUp(rows[j], prevClose[j]);
    const stuckDown = j => lockedDown(rows[j], prevClose[j]);

    const isPool = market && !Array.isArray(market) && Array.isArray(market.dates);
    const calDates = Array.isArray(market) ? market.map(r => r.date)
      : isPool ? market.dates
      : Array.isArray(calendar) ? calendar.map(r => typeof r === "string" ? r : r.date)
      : null;
    const calIx = calDates ? new Map(calDates.map((d, i) => [d, i])) : null;
    const byDate = Array.isArray(market) ? new Map(market.map(r => [r.date, r])) : null;
    const poolIdx = isPool ? [5, 20, 60].indexOf(N) : -1;
    const poolFwd = isPool && poolIdx >= 0 && market.fwd ? market.fwd[poolIdx] : null;
    const ci = calIx ? rows.map(r => calIx.has(r.date) ? calIx.get(r.date) : -1) : null;
    const calSize = calDates ? calDates.length : 0;
    const ret = (a, b) => a && b && has(a.open) && has(b.close) && a.open > 0 ? b.close / a.open - 1 : null;

    return rows.map((r, i) => {
      let e = -1, x = -1;
      if (ci) {
        const c = ci[i];
        if (c < 0 || c + N >= calSize) return null;
        for (let j = i + 1; j < n && ci[j] <= c + 1; j++) if (ci[j] === c + 1) { e = j; break; }
        if (e < 0 || !tradable(rows[e]) || stuckUp(e)) return null;
        for (let j = e; j < n; j++) {
          if (ci[j] < c + N) continue;
          if (has(rows[j].close) && rows[j].close > 0 && (!has(rows[j].volume) || rows[j].volume > 0) &&
              !stuckDown(j)) { x = j; break; }
        }
        if (x < 0) return null;
      } else {
        e = i + 1;
        if (e >= n || !tradable(rows[e]) || stuckUp(e)) return null;
        const t0 = Date.parse(r.date), t1 = Date.parse(rows[e].date);
        if (!Number.isNaN(t0) && !Number.isNaN(t1) && (t1 - t0) / 864e5 > MAX_ENTRY_GAP_DAYS) return null;
        if (i + N >= n) return null;
        for (let j = i + N; j < n; j++) {
          if (has(rows[j].close) && rows[j].close > 0 && (!has(rows[j].volume) || rows[j].volume > 0) &&
              !stuckDown(j)) { x = j; break; }
        }
        if (x < 0) return null;
      }
      const a = rows[e], b = rows[x], own = ret(a, b);
      if (own === null) return null;
      if (byDate) {
        const m = ret(byDate.get(a.date), byDate.get(b.date));
        return m === null ? null : own - m;
      }
      if (isPool) {
        const m = poolFwd ? poolFwd[ci[i]] : null;
        return has(m) ? own - m : null;
      }
      return own;
    });
  }

  // Ranks from 1, ties sharing their average rank
  function ranks(xs) {
    const idx = xs.map((_, i) => i).sort((a, b) => xs[a] - xs[b]);
    const out = new Array(xs.length);
    for (let i = 0; i < idx.length;) {
      let j = i;
      while (j + 1 < idx.length && xs[idx[j + 1]] === xs[idx[i]]) j++;
      for (let k = i; k <= j; k++) out[idx[k]] = (i + j) / 2 + 1;
      i = j + 1;
    }
    return out;
  }

  // Average 1-based rank of xs[end] within xs[0..end], for walk-forward quintiles
  function rankAt(xs, end) {
    const v = xs[end];
    let less = 0, eq = 0;
    for (let j = 0; j <= end; j++) {
      if (xs[j] < v) less++;
      else if (xs[j] === v) eq++;
    }
    return less + (eq + 1) / 2;
  }

  /** Spearman rank correlation of paired samples; null when either side is constant. */
  function spearman(xs, ys) {
    const rx = ranks(xs), ry = ranks(ys), n = xs.length;
    const m = (n + 1) / 2;
    let sxy = 0, sxx = 0, syy = 0;
    for (let i = 0; i < n; i++) {
      const dx = rx[i] - m, dy = ry[i] - m;
      sxy += dx * dy; sxx += dx * dx; syy += dy * dy;
    }
    return sxx && syy ? sxy / Math.sqrt(sxx * syy) : null;
  }

  const THIN = 30, INSUFFICIENT = 10;
  const WF_MIN_DAILY = 30, WF_MIN_WEEKLY = 10;

  /**
   * Statistics for one factor's paired (factor, forward return) samples.
   * With `opts.walkForward`, each sample after a warm-up is bucketed into Q1–Q5
   * using only factor values observed up to that date (no look-ahead into
   * future factor distributions). Consecutive N-day windows share N−1 days, so
   * the effective sample is n ÷ N (n ÷ N/5 for weekly samples).
   *
   * @param opts  { horizon, weekly, walkForward? }
   */
  function summarize(xs, ys, opts) {
    const n = xs.length;
    const overlap = Math.max(1, opts.weekly ? opts.horizon / 5 : opts.horizon);
    const effN = n / overlap;
    const qs = Array.from({ length: 5 }, () => ({ sum: 0, n: 0, up: 0 }));
    const wfMin = opts.weekly ? WF_MIN_WEEKLY : WF_MIN_DAILY;
    if (opts.walkForward && n > wfMin) {
      for (let i = wfMin; i < n; i++) {
        const rk = rankAt(xs, i), m = i + 1;
        const q = qs[Math.min(4, Math.floor((rk - 0.5) * 5 / m))];
        q.sum += ys[i]; q.n++; if (ys[i] > 0) q.up++;
      }
    } else {
      const r = ranks(xs);
      for (let i = 0; i < n; i++) {
        // By average rank, so tied factor values land in the same quintile
        const q = qs[Math.min(4, Math.floor((r[i] - 0.5) * 5 / n))];
        q.sum += ys[i]; q.n++; if (ys[i] > 0) q.up++;
      }
    }
    const quintiles = qs.map(q => ({ n: q.n, mean: q.n ? q.sum / q.n : null }));
    const lo = quintiles[0], hi = quintiles[4];
    return {
      n, effN, ic: n > 2 ? spearman(xs, ys) : null, quintiles,
      spread: has(lo.mean) && has(hi.mean) ? hi.mean - lo.mean : null,
      hit: qs[4].n ? qs[4].up / qs[4].n : null,
      status: effN < INSUFFICIENT ? "insufficient" : effN < THIN ? "thin" : "ok"
    };
  }

  const WARMUP = 20;   // sessions of history behind every daily factor value
  const MIN_MARGIN = 100;   // lots of margin balance a % change is measured from

  // `def` is the formula as the panel prints it, for the chosen L and MA
  const flowDef = o => `近 ${o.lookback} 日買賣超 ÷ 前 20 日均量`;
  // Display order everywhere (stock panel, market page): price first, then
  // flows, then the weekly TDCC pair
  const FACTORS = [
    { key: "ma", label: "均線位置", def: o => `收盤 ÷ MA${o.ma} − 1` },
    { key: "volume", label: "量能變化", def: () => "當日成交量 ÷ 前 20 日均量" },
    { key: "foreign", label: "外資", def: flowDef },
    { key: "trust", label: "投信", def: flowDef },
    { key: "margin", label: "融資", def: o => `融資餘額近 ${o.lookback} 日增減 %（基期至少 100 張）` },
    { key: "mainForce", label: "主力", def: o => `近 ${o.lookback} 日主力買賣超 ÷ 前 20 日均量` },
    // TDCC dates a week by its last business day and publishes it over the
    // weekend, so Monday's open (the next session) is the first tradable price
    { key: "holders", label: "股東人數變化", weekly: true, def: () => "集保總股東人數週增減 %" },
    { key: "big400", label: "大戶持股比變化", weekly: true, def: () => "> 400 張大戶持股比週增減（百分點）" }
  ];

  /**
   * Every factor as points {i, x}, i being the session the value is known at
   * (after its close). A window with any missing input yields no point rather
   * than a partial sum.
   *
   * @param rows     restored daily rows (restore(stock, true))
   * @param holders  weekly TDCC rows
   * @param opts     { lookback: L, ma: 5 | 20 | 60 }
   */
  function factorSeries(rows, holders, opts) {
    const L = opts.lookback, M = opts.ma;
    const win = (i, n, k) => {
      if (i - n + 1 < 0) return null;
      const xs = [];
      for (let j = i - n + 1; j <= i; j++) {
        if (!has(rows[j][k])) return null;
        xs.push(rows[j][k]);
      }
      return xs;
    };
    const sum = xs => xs && xs.reduce((a, b) => a + b, 0);
    // Volume baseline: the 20 sessions before today, so today's own spike
    // does not dilute it
    const baseVol = i => {
      const xs = win(i - 1, WARMUP, "volume");
      const v = xs && sum(xs) / WARMUP;
      return v > 0 ? v : null;
    };
    const flow = k => i => {
      const s = sum(win(i, L, k)), v = baseVol(i);
      return has(s) && v ? s / v : null;
    };
    const daily = {
      foreign: flow("foreign"),
      trust: flow("trust"),
      mainForce: flow("mainForce"),
      volume: i => { const v = baseVol(i); return v && has(rows[i].volume) ? rows[i].volume / v : null; },
      ma: i => { const xs = win(i, M, "close"); return xs ? rows[i].close / (sum(xs) / M) - 1 : null; },
      // A base under MIN_MARGIN lots turns a few lots into hundreds of percent
      margin: i => {
        const a = rows[i - L] && rows[i - L].marginBalance, b = rows[i].marginBalance;
        return has(a) && has(b) && a >= MIN_MARGIN ? b / a - 1 : null;
      }
    };

    // A TDCC week lands on the last session on or before its data date
    const weekly = { holders: [], big400: [] };
    let j = 0, prev = null;
    for (const h of holders || []) {
      if (!rows.length || h.date < rows[0].date || h.date > rows[rows.length - 1].date) continue;
      while (j + 1 < rows.length && rows[j + 1].date <= h.date) j++;
      if (prev) {
        if (has(h.holders) && has(prev.holders) && prev.holders > 0)
          weekly.holders.push({ i: j, x: h.holders / prev.holders - 1 });
        if (has(h.big400Pct) && has(prev.big400Pct))
          weekly.big400.push({ i: j, x: h.big400Pct - prev.big400Pct });
      }
      prev = h;
    }

    return FACTORS.map(f => {
      let points = weekly[f.key];
      if (!points) {
        points = [];
        for (let i = WARMUP; i < rows.length; i++) {
          const x = daily[f.key](i);
          if (has(x)) points.push({ i, x });
        }
      }
      return { key: f.key, label: f.label, def: f.def(opts), weekly: !!f.weekly, points };
    });
  }

  const MIN_DAYS = 120;

  /**
   * The whole panel: every factor that has data, paired with its forward
   * return and summarized, in FACTORS order.
   *
   * @param opts  { horizon, lookback, ma, market?, walkForward? }
   */
  function run(rows, holders, opts) {
    if (rows.length < MIN_DAYS) return { status: "short", days: rows.length, factors: [] };
    const fwd = forwardReturns(rows, opts.horizon, opts.market, opts.calendar);
    const wf = opts.walkForward !== false;
    const factors = [];
    for (const f of factorSeries(rows, holders, opts)) {
      if (!f.points.length) continue;
      const xs = [], ys = [];
      for (const p of f.points) if (has(fwd[p.i])) { xs.push(p.x); ys.push(fwd[p.i]); }
      factors.push({ key: f.key, label: f.label, def: f.def, weekly: f.weekly,
                     ...summarize(xs, ys, { horizon: opts.horizon, weekly: f.weekly, walkForward: wf }) });
    }
    return { status: "ok", days: rows.length, factors };
  }

  return { FACTORS, limitUp, limitDown, lockedUp, lockedDown, restore, forwardReturns, spearman, summarize, factorSeries, run };
});
