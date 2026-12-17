/**
 * 條件回測 precompute (pipeline/conditions.js) on a hand-built market where
 * the right answer is known.
 */
"use strict";

const { conditions, DIMS, cellId, cellStates, isWeeklyCell } = require("../../pipeline/conditions.js");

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
    const MARGIN_UP = [0, 1, 0, 0, 0], HOLDERS_UP = [0, 0, 0, 1, 0];

    t.eq("ETFs are left out", res.stocks, 35);
    t.eq("405 combinations, 3 horizons", [res.cells.length, res.horizons], [405, [5, 20, 60]]);
    t.ok("cell ids round-trip", [0, 7, 123, 404].every(id => cellId(cellStates(id)) === id));
    t.ok("weekly cells are those with a TDCC state",
      !isWeeklyCell(cellId(MARGIN_UP)) && isWeeklyCell(cellId(HOLDERS_UP)));
    t.eq("dimension order is fixed", DIMS.map(d => d.key), ["inst", "margin", "price", "holders", "big"]);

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
      a.w !== null && Array.isArray(a.wm) && a.wm.length === 3 && Array.isArray(a.pwm), JSON.stringify(a));
    t.ok("F's last-session margin jump is not in its snapshot-day masks (no fresh TDCC week for F)", f.wm === null);
  }
};
