/**
 * Unit tests for the single-stock factor backtest.
 *
 * Hand-built series with known answers, so the statistics and the no-look-ahead
 * entry rule are pinned independently of any fetched data.
 */
"use strict";

const { restore, forwardReturns, spearman, summarize, factorSeries, run } = require("../../web/js/backtest.js");

// Sessions from explicit [open, close] pairs; dates are only labels here.
const bars = pairs => pairs.map(([o, c], i) => ({
  date: `2024-01-${String(i + 1).padStart(2, "0")}`, open: o, high: Math.max(o, c),
  low: Math.min(o, c), close: c, volume: 1000
}));

// 25 flat sessions with full chip fields; `patch(i)` overrides per session.
const chips = patch => Array.from({ length: 25 }, (_, i) => ({
  date: `2024-02-${String(i + 1).padStart(2, "0")}`, open: 100, high: 100, low: 100, close: 100,
  volume: 100, foreign: 10, trust: -5, dealer: 1, marginBalance: 1000 + 10 * i, mainForce: null,
  ...(patch ? patch(i) : {})
}));
// n sessions whose volume repeats every 20, so the prior-20 average is flat and
// the volume ratio rises with t % 20; the next session closes t % 20 % above
// its 100 open, so the 1-day forward return rises with it too.
const cyclic = n => Array.from({ length: n }, (_, i) => ({
  date: `d${String(i).padStart(4, "0")}`, open: 100, high: 130, low: 90,
  close: i ? 100 + (i - 1) % 20 : 100, volume: 100 + 5 * (i % 20),
  foreign: 10, trust: 10, dealer: 0, marginBalance: 1000, mainForce: null
}));
const pointsOf = (series, key) => series.find(f => f.key === key).points;

module.exports = {
  name: "backtest.js — factor event study",

  run(t) {
    // ── Forward returns: enter at t+1 open, exit at t+N close ─────────────
    {
      const rows = bars([[100, 100], [110, 120], [130, 132], [140, 150]]);
      const r = forwardReturns(rows, 2);
      // day 0: buy day 1 open 110, sell day 2 close 132 → +20%
      t.near("entry is the next session's open, exit the Nth close", r[0], 132 / 110 - 1, 1e-12);
      t.near("day 1 enters at day 2 open", r[1], 150 / 130 - 1, 1e-12);
      t.eq("no return once the window runs off the end", [r[2], r[3]], [null, null]);
    }
    {
      // Relative: minus the market's return over the same open→close window
      const rows = bars([[100, 100], [100, 110], [105, 120]]);
      const mkt = bars([[1000, 1000], [1000, 1050], [1060, 1100]]);
      const r = forwardReturns(rows, 2, mkt);
      t.near("relative return subtracts the market over the same sessions",
             r[0], (120 / 100 - 1) - (1100 / 1000 - 1), 1e-12);
      const gap = forwardReturns(rows, 2, mkt.filter((_, i) => i !== 2));
      t.eq("a session missing from the market series gives no relative return", gap[0], null);
    }

    // ── Spearman IC ────────────────────────────────────────────────────────
    t.near("a monotone relation has IC 1", spearman([1, 2, 3, 4], [10, 20, 25, 99]), 1, 1e-12);
    t.near("an inverse relation has IC -1", spearman([1, 2, 3, 4], [9, 7, 3, 1]), -1, 1e-12);
    // y ranks with a tie: [1, 2, 3.5, 5, 3.5] → 8 / √95 (worked by hand)
    t.near("tied values share their average rank", spearman([1, 2, 3, 4, 5], [5, 6, 7, 8, 7]), 0.8207826816681233, 1e-12);
    t.eq("a constant series has no IC", spearman([1, 2, 3], [4, 4, 4]), null);

    // ── Quintiles, spread, hit rate ────────────────────────────────────────
    {
      const xs = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
      const ys = [-1, -2, 0, 1, 2, 3, 1, 1, 5, -4].map(v => v / 100);
      const s = summarize(xs, ys, { horizon: 5 });
      t.eq("ten points make five quintiles of two", s.quintiles.map(q => q.n), [2, 2, 2, 2, 2]);
      t.eq("quintile means, lowest factor first (%)",
           s.quintiles.map(q => +(q.mean * 100).toFixed(10)), [-1.5, 0.5, 2.5, 1, 0.5]);
      t.near("spread = Q5 mean − Q1 mean", s.spread, 0.02, 1e-12);
      t.near("hit rate = share of Q5 returns above zero", s.hit, 0.5, 1e-12);
      t.eq("n counts the paired observations", s.n, 10);
    }
    t.eq("tied factor values stay in one quintile",
         summarize([1, 1, 1, 1, 2], [0, 0, 0, 0, 1], { horizon: 1 }).quintiles.map(q => q.n), [0, 0, 4, 0, 1]);

    // ── Factor definitions (L = 2, MA5) ─────────────────────────────────────
    {
      const rows = chips(i => ({
        volume: i === 24 ? 300 : 100,
        close: i === 24 ? 110 : 100,
        foreign: i === 23 ? null : 10
      }));
      const holders = [
        { date: "2024-02-01", holders: 900, big400Pct: 49 },   // before any later week: no prior
        { date: "2024-02-22", holders: 1000, big400Pct: 50 },
        { date: "2024-02-24", holders: 1100, big400Pct: 52 }
      ];
      const f = factorSeries(rows, holders, { lookback: 2, ma: 5 });
      t.eq("volume ratio = today ÷ prior 20-session average, from session 20 on",
           pointsOf(f, "volume").map(p => [p.i, p.x]), [[20, 1], [21, 1], [22, 1], [23, 1], [24, 3]]);
      t.eq("外資 = L-day net ÷ 20-day average volume; a null day blanks every window it is in",
           pointsOf(f, "foreign").map(p => [p.i, p.x]), [[20, 0.2], [21, 0.2], [22, 0.2]]);
      t.eq("投信 is defined like 外資", pointsOf(f, "trust").map(p => p.x), [-0.1, -0.1, -0.1, -0.1, -0.1]);
      t.near("融資 = L-day % change in margin balance", pointsOf(f, "margin")[0].x, 1200 / 1180 - 1, 1e-12);
      t.near("均線位置 = close ÷ MA − 1", pointsOf(f, "ma").slice(-1)[0].x, 110 / 102 - 1, 1e-12);
      t.eq("主力 with no data has no points", pointsOf(f, "mainForce"), []);
      t.eq("股東人數變化 = week-over-week %, on the session of the TDCC date",
           pointsOf(f, "holders").map(p => [p.i, +p.x.toFixed(12)]), [[21, 0.111111111111], [23, 0.1]]);
      t.eq("大戶持股比變化 is in percentage points", pointsOf(f, "big400").map(p => p.x), [1, 2]);
      t.eq("each factor prints its formula for the chosen L and MA",
           [f.find(x => x.key === "foreign").def, f.find(x => x.key === "ma").def],
           ["近 2 日買賣超 ÷ 前 20 日均量", "收盤 ÷ MA5 − 1"]);
      t.eq("weekly factors are flagged weekly",
           f.filter(x => x.weekly).map(x => x.key), ["holders", "big400"]);
    }

    // ── run(): pairing, eligibility, order ─────────────────────────────────
    {
      const res = run(cyclic(150), [], { horizon: 1, lookback: 5, ma: 20 });
      t.eq("a long enough stock is ok", res.status, "ok");
      const keys = res.factors.map(f => f.key);
      const vol = res.factors.find(f => f.key === "volume");
      t.near("the factor that leads the return has IC 1", vol.ic, 1, 1e-12);
      t.eq("every factor value with a forward return is paired", vol.n, 129);
      t.eq("factors keep the fixed display order; those without data are left out",
           keys, ["ma", "volume", "foreign", "trust", "margin"]);
    }
    {
      // Six weekly rows → five changes: scored (they rank perfectly) but far too few to trust
      const rows = cyclic(150);
      const holders = [0, 1, 2, 3, 4, 5].map(k => ({ date: rows[100 + k * 5].date, holders: 1000 + k * k, big400Pct: 50 + k }));
      const res = run(rows, holders, { horizon: 5, lookback: 5, ma: 20 });
      t.eq("thin weekly factors are still listed, as insufficient",
           res.factors.filter(f => f.weekly).map(f => f.status), ["insufficient", "insufficient"]);
    }
    t.eq("a stock with under 120 sessions is too short", run(cyclic(119), [], { horizon: 5, lookback: 5, ma: 20 }),
         { status: "short", days: 119, factors: [] });

    // ── Effective n: overlapping windows are not independent ───────────────
    const xs200 = Array.from({ length: 200 }, (_, i) => i), ys200 = xs200.map(i => Math.sin(i));
    const at = (h, weekly) => summarize(xs200, ys200, { horizon: h, weekly });
    t.eq("effective n = n ÷ horizon", at(20).effN, 10);
    t.eq("effN ≥ 30 is ok", at(5).status, "ok");
    t.eq("effN < 30 is thin (樣本少)", at(20).status, "thin");
    t.eq("effN < 10 is insufficient (樣本不足)", at(60).status, "insufficient");
    t.eq("weekly samples overlap by horizon ÷ 5 weeks", at(20, true).effN, 50);
    t.eq("a weekly sample shorter than its horizon is not overlapped", at(5, true).effN, 200);

    // ── Dividends, locked bars, halted exits, pool benchmark & walk-forward ──
    {
      // Cash dividend rescales backtest prices (chips=true) without touching lots or K-chart restore(s)
      const s = {
        daily: [
          { date: "2024-07-01", open: 100, high: 100, low: 100, close: 100, volume: 1000, marginBalance: 500 },
          { date: "2024-07-02", open: 95, high: 95, low: 95, close: 95, volume: 1000, marginBalance: 500 }
        ],
        adjustments: [],
        dividends: [{ date: "2024-07-02", kind: "除息", before: 100, ref: 95, ratio: +(100 / 95).toFixed(6) }]
      };
      t.eq("K-chart restore(s) without chips leaves cash dividends unadjusted", restore(s)[0].close, 100);
      const adj = restore(s, true);
      t.near("backtest restore(s, true) restores pre-dividend price to total-return basis", adj[0].close, 95, 1e-2);
      t.eq("cash dividend leaves lot fields untouched", [adj[0].volume, adj[0].marginBalance], [1000, 500]);

      // Locked limit-up entry skipped; halted & locked limit-down exits deferred
      const series = [
        { date: "2024-03-01", open: 100, high: 100, low: 100, close: 100, volume: 500 },
        { date: "2024-03-04", open: 110, high: 110, low: 110, close: 110, volume: 500 }, // locked limit-up entry for day 0
        { date: "2024-03-05", open: 110, high: 112, low: 108, close: 110, volume: 500 }, // normal entry for day 1
        { date: "2024-03-06", open: null, high: null, low: null, close: null, volume: 0 }, // halted on day 1's 2-day exit
        { date: "2024-03-07", open: 99, high: 99, low: 99, close: 99, volume: 100 },     // locked limit-down (-10% from 110)
        { date: "2024-03-08", open: 95, high: 96, low: 92, close: 93.5, volume: 800 }    // unlocked exit!
      ];
      const fw = forwardReturns(series, 2);
      t.eq("locked limit-up open on t+1 yields null (unbuyable)", fw[0], null);
      t.near("halted + locked limit-down exit defers to first unlocked close", fw[1], 93.5 / 110 - 1, 1e-12);

      // Equal-weighted pool benchmark subtraction
      const pRows = [
        { date: "2024-04-01", open: 100, high: 100, low: 100, close: 100, volume: 500 },
        { date: "2024-04-02", open: 100, high: 102, low: 99, close: 101, volume: 500 },
        { date: "2024-04-03", open: 101, high: 103, low: 100, close: 102, volume: 500 },
        { date: "2024-04-04", open: 102, high: 104, low: 101, close: 103, volume: 500 },
        { date: "2024-04-05", open: 103, high: 105, low: 102, close: 104, volume: 500 },
        { date: "2024-04-08", open: 104, high: 112, low: 104, close: 110, volume: 500 }
      ];
      const pool = { dates: pRows.map(r => r.date), fwd: [[0.03, 0, 0, 0, 0, 0], [], []] };
      t.near("pool relative return subtracts pool.fwd[hIdx][signalCalIdx]",
        forwardReturns(pRows, 5, pool)[0], (110 / 100 - 1) - 0.03, 1e-12);

      // Raw mode with an explicit market calendar skips a missing entry session just like relative mode
      const cal = ["2024-05-01", "2024-05-02", "2024-05-03", "2024-05-06"];
      const halted = [
        { date: "2024-05-01", open: 100, high: 100, low: 100, close: 100, volume: 500 },
        // 2024-05-02 missing (halted)
        { date: "2024-05-03", open: 105, high: 105, low: 105, close: 105, volume: 500 },
        { date: "2024-05-06", open: 105, high: 110, low: 105, close: 110, volume: 500 }
      ];
      t.eq("raw mode with market calendar skips signal whose t+1 market session was halted",
        forwardReturns(halted, 2, null, cal)[0], null);

      // Walk-forward quintiles: immune to a regime shift in later factor values
      const wfX = [...Array.from({ length: 50 }, (_, i) => i % 5), ...Array.from({ length: 50 }, (_, i) => 1000 + (i % 5))];
      const wfY = wfX.map(x => (x % 5) * 0.01);
      const wf = summarize(wfX, wfY, { horizon: 1, walkForward: true });
      t.ok("walk-forward quintiles bucket early samples against past history, not future regime levels",
        wf.quintiles.every(q => q.n > 0) && wf.spread > 0.025, JSON.stringify(wf.quintiles));
    }
  }
};
