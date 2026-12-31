/**
 * What the JavaScript side silently relies on, checked three ways:
 *
 *   proved           the domain is finite, and every case of it is tried
 *   random           too many cases to try; fast-check looks for one that breaks it
 *   counterexample   it does NOT hold; the smallest known case is pinned here (none today)
 *
 * tests/INVARIANTS.md is the catalogue, with what each counterexample costs.
 */
"use strict";

const { read, suite, cut, evaluate, loadTWF, weekdays } = require("./prop.js");
const Detect = require("../../web/js/detect.js");
const BT = require("../../web/js/backtest.js");
const Core = require("../../web/js/conditions-core.js");
const Pack = require("../../web/js/pack.js");
const Focus = require("../../web/js/focus.js");
const { conditions, rangeStart, SIZE_TIERS, RANGES } = require("../../pipeline/conditions.js");
const { packSource } = require("../../scripts/optimize_site.js");

const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
const DATES = weekdays(200), CAL = new Map(DATES.map((d, i) => [d, i]));
const DAY = 864e5, isoOf = t => new Date(t).toISOString().slice(0, 10);

/** TWSE/TPEx price ticks for stocks, prices in cents: a limit price is ±10% rounded inward to a tick. */
const tick = c => c < 1000 ? 1 : c < 5000 ? 5 : c < 10000 ? 10 : c < 50000 ? 50 : c < 100000 ? 100 : 500;
const PRICES = []; for (let c = 1; c <= 2000000; c += tick(c)) PRICES.push(c);
const limitUp = c => { let x = Math.floor(c * 11 / 10); while (x % tick(x)) x--; return x; };
const limitDown = c => { let x = Math.ceil(c * 9 / 10); while (x % tick(x)) x++; return x; };

module.exports = suite("invariants — proofs and counterexamples, JavaScript side", async (P, t) => {
  const { fc } = P;

  // ── 條件回測: cells and states ─────────────────────────────
  P.everyCase("proved: a cell id and its states name each other, for every cell", range(0, Core.CELLS - 1), id => {
    const st = Core.cellStates(id);
    return Core.cellId(st) === id && st.every((s, d) => s >= 0 && s < Core.SIZES[d]) && id - id % Core.NSIZE + st[Core.SIZE] === id;
  });
  P.everyCase("proved: a preset is a daily or weekly condition, never a baseline or a size", Core.PRESETS, ([, o]) =>
    !Core.isBaseCell(Core.cellId(Core.DIMS.map(d => o[d.key] || 0))) && Object.keys(o).every(k => Core.DIMS.some(d => d.key === k && !d.filter && o[k] < d.states.length)));
  const masks = fc.tuple(...Core.SIZES.map(n => fc.integer({ min: 0, max: (1 << n - 1) - 1 }).map(m => m << 1)));
  P.holds("matching() lists each cell whose states all hold, once, and no other", [masks], m => {
    const got = Core.matching(m), set = new Set(got);
    for (let id = 0; id < Core.CELLS; id++) if (set.has(id) !== Core.cellStates(id).every((s, d) => !s || (m[d] >> s) & 1)) return false;
    return set.size === got.length;
  }, { runs: 60 });

  // ── Locked limits: backtest.js against the exchanges' rule in whole cents ──
  P.everyCase("proved: limitUp and limitDown are the exchanges' own prices, for every price from NT$0.10 to NT$20,000", PRICES.filter(c => c >= 10),
    c => Math.round(BT.limitUp(c / 100) * 1e6) === limitUp(c) * 1e4 && Math.round(BT.limitDown(c / 100) * 1e6) === limitDown(c) * 1e4);
  // Nine sessions, one price from the fourth on; `f` rescales them all, as a later dividend or split does
  const locked = (c, p, f) => ({ code: "1", dividends: f === 1 ? [] : [{ date: DATES[9], kind: "除息", ratio: f }],
    daily: DATES.slice(0, 10).map((date, i) => { const x = (i < 3 ? c : p) / 100; return { date, open: x, high: x, low: x, close: x, volume: 9 }; }) });
  const seen = (c, p, f, up) => { const r = BT.restore(locked(c, p, f), true); return (up ? BT.lockedUp : BT.lockedDown)(r[3], r[2].close); };
  P.everyCase("proved: a session locked at its limit is seen as locked, one a tick inside is not (every price from NT$1)", PRICES.filter(c => c >= 100), c => {
    const u = limitUp(c), d = limitDown(c), below = PRICES[PRICES.indexOf(u) - 1], above = PRICES[PRICES.indexOf(d) + 1];
    return seen(c, u, 1, true) && seen(c, d, 1, false) && !(below > c && seen(c, below, 1, true)) && !(above < c && seen(c, above, 1, false));
  });
  P.holds("so is one restored for a later dividend or split", [fc.constantFrom(...PRICES.filter(c => c >= 1000)), fc.double({ min: 0.2, max: 25, noNaN: true })],
    (c, f) => seen(c, limitUp(c), f, true) && seen(c, limitDown(c), f, false), { runs: 3000 });
  // On an ex-dividend day the reference is any price in cents, not a tick; a later split leaves it few digits
  P.everyCase("and so is every ex-dividend day with a reference of NT$10 to 50, before a split of up to 22:1", range(1000, 4999).flatMap(ref => [1, 7, 22].map(f => [ref, f])), ([ref, f]) => {
    const before = ref + 137, day = (i, c) => ({ date: DATES[i], open: c / 100, high: c / 100, low: c / 100, close: c / 100, volume: 9 });
    const at = p => BT.restore({ daily: [day(0, before), day(1, p), day(2, p)], dividends: [{ date: DATES[1], kind: "除息", ratio: +(before / ref).toFixed(6) }],
      adjustments: f === 1 ? [] : [{ date: DATES[2], ratio: f }] }, true);
    const u = at(limitUp(ref)), d = at(limitDown(ref));
    return BT.lockedUp(u[1], u[0].close) && BT.lockedDown(d[1], d[0].close);
  });
  P.everyCase("nobody buys a locked limit-up: 2337, 2360, 6144, 6576 and 6640 were missed at +9.48%", [9180, 9270, 9590, 91800, 92700, 95900, 9000],
    c => BT.forwardReturns(BT.restore(locked(c, limitUp(c), 1)), 1)[2] === null);

  P.everyCase("proved: without a flag, a stock counts as delisted after more than six missed sessions", range(0, 40), missed => {
    const daily = DATES.slice(0, DATES.length - missed).map(date => ({ date, open: 50, high: 51, low: 49, close: 50, volume: 9 }));
    const exits = s => JSON.stringify(Core.prepare(s, CAL, null).exit);
    return exits({ daily }) === exits({ daily, delisted: missed > 6 }) && (!missed || exits({ daily, delisted: true }) !== exits({ daily, delisted: false }));
  });

  // ── tCnt is a Uint16 ────────────────────────────────────
  // An onset needs a session without the condition before it, so onsets are two
  // apart at least; one holds sessions t+1 … t+60, so a session sees 30 at most.
  P.everyCase("proved: unless a halt defers its exits, one stock holds a cell at most 30 times at once, so 2,184 stocks fit in tCnt's Uint16", Core.HORIZONS, h => {
    const onsets = range(0, 300).filter(i => i % 2 === 0);
    const most = Math.max(...range(0, 400).map(c => onsets.filter(o => o + 1 <= c && c <= o + h).length));
    return most === Math.ceil(h / 2) && most * 2184 <= 65535;
  });

  // ── Look-back windows ───────────────────────────────────
  P.everyCase("proved: a window of n years starts the day after the same date n years before (every day of 2024–2032)",
    range(0, 366 * 8 + 365).flatMap(i => [10, 5, 3].map(y => [isoOf(Date.UTC(2024, 0, 1) + i * DAY), y])), ([last, y]) => {
      const before = (last.slice(0, 4) - y) + (last.endsWith("02-29") ? "-02-28" : last.slice(4));
      return Date.parse(rangeStart(last, y)) - Date.parse(before) === DAY;
    });
  P.everyCase("proved: the windows run from the longest to the shortest, so each holds the next", [RANGES], r => r.every((x, i) => !i || x.years < r[i - 1].years));

  // ── The whole table on random markets ───────────────────
  const chip = fc.integer({ min: -400, max: 400 });
  const day = fc.tuple(fc.integer({ min: -9, max: 9 }), chip, chip, fc.integer({ min: 80, max: 140 }), fc.integer({ min: 0, max: 900 }));
  const market = fc.array(fc.tuple(fc.array(day, { minLength: 5, maxLength: 40 }), fc.integer({ min: 0, max: 3 })), { minLength: 5, maxLength: 9 }).map(ms => ms.map(([ds, noCap], k) => {
    let px = 100;
    const daily = DATES.map((date, i) => {
      const [mv, f, tr, m, v] = ds[(i * (k + 1)) % ds.length], open = px;
      px = Math.min(900, Math.max(20, +(px * (1 + mv / 100)).toFixed(2)));
      return { date, open, high: Math.max(open, px), low: Math.min(open, px), close: px, volume: 5000 + v, foreign: f, trust: tr, dealer: 0, marginBalance: m * 10, mainForce: null };
    });
    return { code: String(1000 + k), name: "x", daily, adjustments: [],
      holders: DATES.filter((_, i) => i % 5 === 4).map((date, j) => ({ date, holders: 1000 + (j * ds[0][3]) % 90, big400Pct: 50 + ds[j % ds.length][0] / 9, ...(noCap ? { lots: 9e4 - k } : {}) })) };
  }));
  const TAIEX = DATES.map(date => ({ date, open: 1, close: 1 }));
  P.holds("the market table: tiers partition 全部, windows nest, years add up, one-stock views sum to it", [market, fc.integer({ min: 1, max: 150 })], (stocks, late) => {
    const res = conditions(stocks, TAIEX, { ranges: [{ key: "a", since: DATES[0] }, { key: "b", since: DATES[late] }] }), [a, b] = res.ranges;
    const count = new Map();
    for (const s of stocks) Core.eachEvent(Core.prepare(s, CAL, null), id => count.set(id, (count.get(id) || 0) + 1));
    const ranked = stocks.every(s => s.holders.some(h => h.lots)), n = c => c ? c.events : 0;
    for (let id = 0; id < Core.CELLS; id += Core.NSIZE) {
      const tiers = [1, 2, 3, 4].reduce((sum, g) => sum + n(a.cells[id + g]), 0);
      if (n(a.cells[id]) !== (count.get(id) || 0) || tiers > n(a.cells[id]) || (ranked && tiers !== n(a.cells[id]))) return false;
    }
    return a.cells.every((c, id) => n(b.cells[id]) <= n(c) && (!c || (c.span[0] <= c.span[1] && c.h.every(h => h.years.reduce((m, y) => m + y[1], 0) === h.n && h.n <= c.events &&
      (!h.n || (h.up >= 0 && h.up <= 1 && h.exUp >= 0 && h.exUp <= 1 && h.q.every((q, i) => !i || q >= h.q[i - 1]))))))) &&
      n(a.weeklyBase) === (count.get(Core.WEEKLY_BASE) || 0);
  }, { runs: 15 });

  // ── Statistics ──────────────────────────────────────────
  const nw = evaluate(cut("pipeline/conditions.js", "function neweyWest("), {}, "neweyWest");
  const xs = fc.array(fc.double({ min: -0.2, max: 0.2, noNaN: true }), { minLength: 2, maxLength: 80 });
  P.holds("Newey-West's variance is never negative (Bartlett weights), so any sample that varies has a t, with the mean's sign and free of scale", [xs, fc.integer({ min: 0, max: 20 })], (v, lag) => {
    const mean = v.reduce((a, b) => a + b, 0) / v.length, x = nw(v, lag), y = nw(v.map(z => z * 4), lag);
    if (x === null) return Math.abs(mean) < 1e-9 || Math.max(...v) - Math.min(...v) < 1e-9;
    return (Number.isFinite(x) && Math.sign(x) === Math.sign(mean) && (y === null || Math.abs(x - y) <= 1e-6 * Math.abs(x)));
  }, { runs: 2000 });
  const q = evaluate(["const BIN = ", "const binOf = ", "function quantileOf("].map(s => cut("pipeline/conditions.js", s)).join("\n"), {}, "{ quantileOf, binOf, NBIN }");
  P.holds("a histogram quantile is within one 0.1% bin of the data's own", [fc.array(fc.double({ min: -0.94, max: 2, noNaN: true }), { minLength: 1, maxLength: 60 }), fc.constantFrom(0.1, 0.25, 0.5, 0.75, 0.9)], (v, p) => {
    const hist = new Uint32Array(q.NBIN);
    v.forEach(x => hist[q.binOf(x)]++);
    const s = [...v].sort((a, b) => a - b), exact = s[Math.max(0, Math.ceil(p * v.length - 1e-9) - 1)];
    return Math.abs(q.quantileOf(hist, v.length, p) - exact) <= 0.001 + 1e-9;
  });
  const pairs = fc.array(fc.tuple(fc.integer({ min: -50, max: 50 }), fc.integer({ min: -50, max: 50 })), { minLength: 3, maxLength: 60 });
  P.holds("Spearman is within ±1, symmetric, and sees ranks only; quintiles keep every sample", [pairs], ps => {
    const x = ps.map(p => p[0]), y = ps.map(p => p[1]), r = BT.spearman(x, y);
    const s = BT.summarize(x, y, { horizon: 5, weekly: false });
    return s.quintiles.reduce((a, b) => a + b.n, 0) === ps.length && (r === null ||
      (Math.abs(r) <= 1 + 1e-12 && r === BT.spearman(y, x) && Math.abs(r - BT.spearman(x.map(v => Math.exp(v / 9)), y)) < 1e-12 && Math.abs(r + BT.spearman(x.map(v => -v), y)) < 1e-12));
  });

  // ── Corrections ─────────────────────────────────────────
  const bars = fc.array(fc.tuple(fc.integer({ min: 40, max: 160 }), fc.integer({ min: 0, max: 15 })), { minLength: 1, maxLength: 80 })
    .map(v => v.map(([low, up], i) => ({ date: DATES[i], high: low + up, low, close: low + (up >> 1) })));
  const mode = fc.constantFrom("intraday", "close"), THR = [0.05, 0.07, 0.1, 0.15];
  P.holds("episodes are in order and apart, and each trough is the threshold below its peak", [bars, mode, fc.constantFrom(...THR), fc.constantFrom(0, 0.01, 0.02, 0.03)], (rows, md, th, tol) => {
    const hi = i => md === "intraday" ? rows[i].high : rows[i].close, lo = i => md === "intraday" ? rows[i].low : rows[i].close;
    return Detect.detectEpisodes(rows, th, md, { tol }).every((e, k, all) => {
      const end = e.recoverIdx ?? rows.length - 1;
      return e.peakIdx <= e.troughIdx && e.troughIdx <= end && e.peakVal === hi(e.peakIdx) && e.troughVal === lo(e.troughIdx) &&
        e.troughVal <= e.peakVal * (1 - th) + 1e-9 && (e.recoverIdx !== null || k === all.length - 1) && (!k || e.peakIdx >= all[k - 1].recoverIdx) &&
        range(e.peakIdx + 1, end).every(i => lo(i) >= e.troughVal && (i === e.recoverIdx || hi(i) <= e.peakVal));
    });
  }, { runs: 1500 });
  const nested = (rows, md) => THR.slice(1).every((th, k) => {
    const wide = Detect.detectEpisodes(rows, THR[k], md);
    return Detect.detectEpisodes(rows, th, md).every(e => wide.some(w => w.peakIdx === e.peakIdx && w.troughIdx === e.troughIdx && w.recoverIdx === e.recoverIdx));
  });
  P.holds("on closes, with no tolerance, each deeper correction is one of the shallower ones", [bars], rows => nested(rows, "close"), { runs: 1000 });
  P.holds("so is it on highs and lows: the session that ends one correction can start the next", [bars], rows => {
    // Within a session the order of high and low is unknown, so a deeper correction is inside a shallower one, not always equal to it
    const all = THR.map(th => Detect.detectEpisodes(rows, th, "intraday")), end = e => e.recoverIdx ?? rows.length;
    return all.slice(1).every((deep, k) => deep.every(e => all[k].some(w => w.peakIdx <= e.peakIdx && end(w) >= end(e) && w.troughVal <= e.troughVal)));
  }, { runs: 3000 });
  const html = read("web/drawdown.html"), seg = id => [...html.slice(html.indexOf(`id="${id}"`)).split("</div>")[0].matchAll(/data-v="([\d.]+)"/g)].map(m => +m[1]);
  const tols = seg("seg-tol"), thrs = [...html.matchAll(/data-v="(0\.(?:05|07|10|15))"/g)].map(m => +m[1]);
  P.everyCase("proved: every tolerance drawdown.html offers is under every threshold it offers", thrs.flatMap(a => (tols.length ? tols : [0, 0.01, 0.02, 0.03]).map(b => [a, b])), ([a, b]) => b < a);
  P.holds("a tolerance at or above the threshold is ignored, so nothing recovers while still falling", [bars, mode, fc.constantFrom(...THR), fc.constantFrom(0.05, 0.1, 0.3, 0.9)], (rows, md, th, tol) =>
    tol < th || JSON.stringify(Detect.detectEpisodes(rows, th, md, { tol })) === JSON.stringify(Detect.detectEpisodes(rows, th, md)));

  // ── Restored prices ─────────────────────────────────────
  const px = fc.integer({ min: 100, max: 500000 }).map(c => c / 100), factor = fc.double({ min: 0.05, max: 40, noNaN: true });
  P.holds("restoring keeps low ≤ open, close ≤ high, and events compose in any order", [fc.array(fc.tuple(px, px, px, px), { minLength: 2, maxLength: 12 }), fc.array(fc.tuple(fc.nat(), factor), { maxLength: 4 })], (v, evs) => {
    const daily = v.map((p, i) => { const s = [...p].sort((a, b) => a - b); return { date: DATES[i], low: s[0], open: s[1], close: s[2], high: s[3], volume: 10 }; });
    const adjustments = evs.map(([at, ratio]) => ({ date: DATES[at % v.length], ratio }));
    const a = BT.restore({ daily, adjustments }), b = BT.restore({ daily, adjustments: [...adjustments].reverse() });
    return a.every((r, i) => r.low <= r.open && r.open <= r.close && r.close <= r.high && Math.abs(r.close - b[i].close) <= 1e-4 + 1e-9);
  });
  P.holds("a session that traded restores to a volume above 0, a halt to 0", [fc.integer({ min: 0, max: 500 }), fc.double({ min: 0.001, max: 40, noNaN: true })], (volume, ratio) => {
    const r = BT.restore({ daily: [{ date: "2024-01-02", open: 9, high: 9, low: 9, close: 9, volume }], adjustments: [{ date: "2024-01-03", ratio }] })[0];
    return r.volume > 0 === volume > 0 && Math.abs(r.volume - volume * ratio) <= 1;
  });

  // ── Weekly bars ─────────────────────────────────────────
  const TWF = loadTWF(), win = { TWF };
  evaluate(read("web/js/market-chart.js"), { window: win, document: {} }, "null");
  const opt = arb => fc.option(arb, { nil: null }), cent = fc.integer({ min: -99999, max: 99999 }).map(c => c / 100);
  const sumFields = ["foreignNetYi", "dealerPropNetYi", "dealerHedgeNetYi", "tpexTurnoverYi", "tpexForeignNetYi", "tpexTrustNetYi", "tpexDealerNetYi", "sblShortSellLots"];
  const lastFields = ["marginBalanceYi", "shortBalanceLots", "sblShortBalanceLots", "dayTradePct", "trustTxNetOI", "dealerTxNetOI", "foreignTxLongOI", "foreignTxShortOI", "tpexClose", "tpexMarginBalanceYi", "tpexDayTradePct"];
  P.holds("weekly bars: flows add up, levels are the week's last, no gap becomes a zero",
    [fc.array(fc.tuple(px, px, opt(cent), opt(cent), opt(cent), opt(cent), fc.nat(4)), { minLength: 1, maxLength: 60 })], v => {
      let at = 0;
      const rows = v.map(([a, b, flow, level, extraFlow, extraLevel, skip], idx) => ({
        date: DATES[at += 1 + skip % 3], open: a, close: b, high: Math.max(a, b), low: Math.min(a, b),
        foreignNetYi: flow,
        dealerPropNetYi: extraFlow,
        dealerHedgeNetYi: idx % 2 ? extraFlow : null,
        tpexTurnoverYi: extraFlow === null ? null : Math.abs(extraFlow),
        tpexForeignNetYi: extraFlow,
        tpexTrustNetYi: flow,
        tpexDealerNetYi: extraFlow,
        sblShortSellLots: extraFlow === null ? null : Math.round(Math.abs(extraFlow) * 10),
        marginBalanceYi: level,
        shortBalanceLots: extraLevel === null ? null : Math.round(Math.abs(extraLevel) * 10),
        sblShortBalanceLots: level === null ? null : Math.round(Math.abs(level) * 10),
        dayTradePct: extraLevel === null ? null : Math.min(100, Math.abs(extraLevel)),
        trustTxNetOI: extraLevel === null ? null : Math.round(extraLevel),
        dealerTxNetOI: level === null ? null : Math.round(level),
        foreignTxLongOI: extraLevel === null ? null : Math.round(Math.abs(extraLevel)),
        foreignTxShortOI: level === null ? null : Math.round(Math.abs(level)),
        tpexClose: extraLevel === null ? null : Math.max(1, Math.abs(extraLevel)),
        tpexMarginBalanceYi: level === null ? null : Math.abs(level),
        tpexDayTradePct: extraLevel === null ? null : Math.min(100, Math.abs(extraLevel))
      })).filter(r => r.date);
      const wk = win.MarketChart.toWeekly(rows);
      return wk.reduce((n, w) => n + w.last - w.first + 1, 0) === rows.length && wk.every((w, k) => {
        const r = rows.slice(w.first, w.last + 1);
        const sumOk = sumFields.every(f => {
          const vals = r.map(x => x[f]).filter(x => x !== null);
          return vals.length ? Math.abs(w[f] - vals.reduce((x, y) => x + y, 0)) < 0.02 : w[f] === null;
        });
        const lastOk = lastFields.every(f => {
          const vals = r.map(x => x[f]).filter(x => x !== null);
          return w[f] === (vals.length ? vals[vals.length - 1] : null);
        });
        return (!k || w.first === wk[k - 1].last + 1) && w.from === r[0].date && w.date === r[r.length - 1].date && w.open === r[0].open && w.close === r[r.length - 1].close &&
          w.high === Math.max(...r.map(x => x.high)) && w.low === Math.min(...r.map(x => x.low)) && sumOk && lastOk;
      });
    });

  P.holds("monthly bars: flows add up, levels are the month's last, no gap becomes a zero",
    [fc.array(fc.tuple(px, px, opt(cent), opt(cent), opt(cent), opt(cent), fc.nat(8)), { minLength: 1, maxLength: 60 })], v => {
      let at = 0;
      const rows = v.map(([a, b, flow, level, extraFlow, extraLevel, skip], idx) => ({
        date: DATES[at += 1 + skip % 5], open: a, close: b, high: Math.max(a, b), low: Math.min(a, b),
        foreignNetYi: flow,
        dealerPropNetYi: extraFlow,
        dealerHedgeNetYi: idx % 2 ? extraFlow : null,
        tpexTurnoverYi: extraFlow === null ? null : Math.abs(extraFlow),
        tpexForeignNetYi: extraFlow,
        tpexTrustNetYi: flow,
        tpexDealerNetYi: extraFlow,
        sblShortSellLots: extraFlow === null ? null : Math.round(Math.abs(extraFlow) * 10),
        marginBalanceYi: level,
        shortBalanceLots: extraLevel === null ? null : Math.round(Math.abs(extraLevel) * 10),
        sblShortBalanceLots: level === null ? null : Math.round(Math.abs(level) * 10),
        dayTradePct: extraLevel === null ? null : Math.min(100, Math.abs(extraLevel)),
        trustTxNetOI: extraLevel === null ? null : Math.round(extraLevel),
        dealerTxNetOI: level === null ? null : Math.round(level),
        foreignTxLongOI: extraLevel === null ? null : Math.round(Math.abs(extraLevel)),
        foreignTxShortOI: extraLevel === null ? null : Math.round(Math.abs(extraLevel)),
        tpexClose: extraLevel === null ? null : Math.max(1, Math.abs(extraLevel)),
        tpexMarginBalanceYi: level === null ? null : Math.abs(level),
        tpexDayTradePct: extraLevel === null ? null : Math.min(100, Math.abs(extraLevel))
      })).filter(r => r.date);
      const mo = win.MarketChart.toMonthly(rows);
      return mo.reduce((n, m) => n + m.last - m.first + 1, 0) === rows.length && mo.every((m, k) => {
        const r = rows.slice(m.first, m.last + 1);
        const ym = r[0].date.slice(0, 7);
        const sameMonth = r.every(x => x.date.slice(0, 7) === ym) && (!k || mo[k - 1].date.slice(0, 7) < ym);
        const sumOk = sumFields.every(f => {
          const vals = r.map(x => x[f]).filter(x => x !== null);
          return vals.length ? Math.abs(m[f] - vals.reduce((x, y) => x + y, 0)) < 0.02 : m[f] === null;
        });
        const lastOk = lastFields.every(f => {
          const vals = r.map(x => x[f]).filter(x => x !== null);
          return m[f] === (vals.length ? vals[vals.length - 1] : null);
        });
        return sameMonth && (!k || m.first === mo[k - 1].last + 1) && m.from === r[0].date && m.date === r[r.length - 1].date && m.open === r[0].open && m.close === r[r.length - 1].close &&
          m.high === Math.max(...r.map(x => x.high)) && m.low === Math.min(...r.map(x => x.low)) && sumOk && lastOk;
      });
    });

  // ── Packing ─────────────────────────────────────────────
  const digits = fc.oneof(fc.tuple(fc.integer({ min: -999999999, max: 999999999 }), fc.integer({ min: 0, max: 6 })).map(([n, d]) => n / 10 ** d),
    fc.double({ noNaN: true, noDefaultInfinity: true }), fc.tuple(fc.integer({ min: 1e10, max: 9e10 }), fc.integer({ min: 0, max: 99999 })).map(([a, b]) => +`${a}.${b}`));
  P.holds("a column of nulls and any numbers packs without loss", [fc.array(opt(digits), { maxLength: 60 })], v => {
    const back = Pack.unpackCol(JSON.parse(JSON.stringify(Pack.packCol(v))));
    return back.length === v.length && v.every((x, i) => Object.is(x, back[i]) || (x === 0 && back[i] === 0));
  }, { runs: 3000 });
  P.everyCase("a stock file with a 16-digit figure ships packed all the same", [37547817389.04453], v => {
    const src = 'window.X["1"]=' + JSON.stringify({ daily: DATES.map((date, i) => ({ date, a: i ? i : v, b: 100 + i })) }) + ";\n";
    return packSource(src, "stock").length < src.length / 2;
  });

  // ── Home page and ranking ───────────────────────────────
  const COLS = ["code", "name", "close", "chgPct", "f1", "t1"];
  const srow = fc.tuple(fc.integer({ min: 0, max: 9999 }).map(n => String(n).padStart(4, "0")), fc.constant("x"), opt(px), opt(fc.integer({ min: -10, max: 10 })), opt(chip), opt(chip));
  P.holds("今日焦點: breadth counts each stock once, lists hold only their own side, biggest first", [fc.array(srow, { maxLength: 40 })], rows => {
    const f = Focus.pick({ date: "d", cols: COLS, rows }), stocks = rows.filter(r => !r[0].startsWith("00"));
    if (!f) return stocks.length === 0;
    return f.up + f.down + f.flat === stocks.filter(r => r[3] !== null).length && Object.entries(f.lists).every(([k, l]) => {
      const dir = k.endsWith("Buy") ? 1 : -1;
      return l.length <= 5 && l.every((r, i) => r.amt * dir > 0 && (!i || l[i - 1].amt * dir >= r.amt * dir));
    });
  });
  P.everyCase("proved: every rank has one tier, cut where the backtest cuts", range(1, 3000), rank =>
    TWF.TIERS.indexOf(TWF.tierOfRank(rank)) === (i => i < 0 ? SIZE_TIERS.length : i)(SIZE_TIERS.findIndex(u => rank <= u)));
  P.everyCase("proved: capText changes unit where the rounded figure does, for every 0.1 億 up to 2 兆 and every 0.01 around the changes", [...range(1, 200000), ...range(9900, 10100).map(n => n / 10), ...range(999900, 1000100).map(n => n / 10)], n => {
    const m = /^([\d,]+(?:\.(\d+))?) (億|兆)$/.exec(TWF.capText(n / 10)), shown = +m[1].replace(/,/g, "");
    return m[3] === "億" ? shown < 10000 && (m[2] ? shown < 100 : shown >= 100) && Math.abs(shown - n / 10) <= 0.5 : shown >= 1 && Math.abs(shown * 1e4 - n / 10) <= 50.001;
  });
  P.holds("a signed figure has a sign exactly when a digit of it is not 0", [fc.double({ min: -1e6, max: 1e6, noNaN: true }), fc.nat(3)], (v, d) => {
    const s = TWF.sgn(v, d), zero = !/[1-9]/.test(s);
    return zero ? !/[+-]/.test(s) : s[0] === (v > 0 ? "+" : "-");
  }, { runs: 3000 });
  P.everyCase("nothing that rounds to 0 is signed", [0.004, -0.004, 0, -0], v => TWF.sgn(v, 2) === "0.00");
  P.holds("大盤今日's 5-day averages are per session with a figure", [fc.array(opt(fc.integer({ min: 1, max: 9000 })), { minLength: 5, maxLength: 5 })], v => {
    const ctx = { rows: [...v, 1].map(turnoverYi => ({ turnoverYi })), has: x => x !== null && x !== undefined, t: { i: 5 } };
    const avg5 = evaluate(["const sumBack = ", "const meanBack = ", "const avg5 = "].map(x => cut("web/js/today.js", x)).join("\n"), ctx, "avg5");
    const xs = v.filter(x => x !== null);
    return xs.length ? Math.abs(avg5 - xs.reduce((a, b) => a + b, 0) / xs.length) < 1e-9 : avg5 === null;
  });

  // ── Accounts ────────────────────────────────────────────
  const { cleanGroups, cleanFavourites, verifyGoogleIdToken } = await import("../../server/account.mjs");
  const code = fc.oneof(fc.stringMatching(/^[0-9A-Z]{4,6}$/), fc.stringMatching(/^ ?[0-9a-z]{4} ?$/), fc.string({ maxLength: 7 }));
  const group = fc.record({ name: fc.string({ maxLength: 22 }), codes: fc.array(code, { maxLength: 6 }), color: fc.constantFrom(undefined, "", "red", " Teal ", "black") });
  P.holds("whatever a browser sends, stored groups are clean, bounded and stable", [fc.oneof(fc.array(group, { maxLength: 22 }), fc.anything())], input => {
    let out;
    try { out = cleanGroups(input); } catch { return true; }             // refused with a reason
    return out.length >= 1 && out.length <= 20 && new Set(out.map(g => g.name)).size === out.length && JSON.stringify(cleanGroups(out)) === JSON.stringify(out) &&
      out.every(g => g.name && g.name.length <= 20 && g.codes.every(c => /^[0-9A-Z]{4,6}$/.test(c)) && new Set(g.codes).size === g.codes.length && Object.keys(g).every(k => ["name", "codes", "color"].includes(k)));
  }, { runs: 1000 });
  P.holds("favourites keep their order and lose only repeats", [fc.array(fc.stringMatching(/^[0-9A-Z]{4,6}$/), { maxLength: 60 })], v => JSON.stringify(cleanFavourites(v)) === JSON.stringify([...new Set(v)]));
  const pair = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
  const jwk = { ...await crypto.subtle.exportKey("jwk", pair.publicKey), kid: "k" }, b64 = x => Buffer.from(x).toString("base64url");
  const sign = async claims => { const body = `${b64(JSON.stringify({ alg: "RS256", kid: "k" }))}.${b64(JSON.stringify(claims))}`;
    return body + "." + b64(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", pair.privateKey, Buffer.from(body))); };
  const verify = (tok, at) => verifyGoogleIdToken(tok, "me", { getKeys: async () => [jwk], at }).then(() => true, () => false);
  const good = { iss: "accounts.google.com", aud: "me", sub: "1", iat: 1000, exp: 2000 }, token = await sign(good);
  P.holds("a sign-in token with any byte changed is refused", [fc.nat(token.length - 1), fc.constantFrom(..."ABCXYZabcxyz0189-_.")], async (i, ch) => {
    const bad = token.slice(0, i) + ch + token.slice(i + 1), bytes = s => s.split(".").map(p => Buffer.from(p, "base64url").toString("hex")).join(".");
    // the last characters of a base64url part carry spare bits: same bytes, same signature
    return bytes(bad) === bytes(token) && bad.split(".").slice(0, 2).join() === token.split(".").slice(0, 2).join() || !await verify(bad, 1500);
  }, { runs: 400 });
  P.holds("a token is good for its audience, its issuer and its hour, with a minute's leeway", [fc.constantFrom("me", "you", ["you", "me"]), fc.constantFrom("accounts.google.com", "https://accounts.google.com", "evil.example"), fc.integer({ min: 0, max: 3000 })], async (aud, iss, at) =>
    await verify(await sign({ ...good, aud, iss }), at) === (aud !== "you" && iss !== "evil.example" && at >= 940 && at <= 2060), { runs: 150 });

  // ── US cards ────────────────────────────────────────────
  const { sparkOf, parseChartPayload } = await import("../../server/us-market.mjs");
  P.holds("a card's trend line ends on the price beside it, 20 points at most", [fc.array(px, { maxLength: 40 }), px, fc.nat(60)], (closes, price, today) => {
    const days = closes.map((c, i) => [isoOf(Date.UTC(2026, 0, 1 + i)), c]), s = sparkOf(days, { price, time: Date.UTC(2026, 0, 1 + today, 15) / 1000 });
    return days.length ? s.length <= 20 && s[s.length - 1] === price && s.length === Math.min(20, Math.min(today, days.length) + 1) : s === null;
  });
  const dirtyVal = fc.oneof(fc.double({ min: -50, max: 500, noNaN: true }), fc.constantFrom(0, -0, null, undefined, NaN, Infinity));
  P.holds("parseChartPayload never emits zero, negative, or inverted OHLC bars", [
    fc.array(fc.tuple(dirtyVal, dirtyVal, dirtyVal, dirtyVal, dirtyVal), { minLength: 1, maxLength: 25 }),
    fc.constantFrom("1d", "1h", "5m")
  ], (rows, interval) => {
    const payload = {
      chart: {
        result: [{
          meta: { symbol: "ES=F", instrumentType: "FUTURE", isCMEFuture: true, regularMarketPrice: 7381.25, regularMarketTime: 1798682698 },
          timestamp: rows.map((_, i) => 1798000000 + i * 3600),
          indicators: {
            quote: [{
              open: rows.map(r => r[0]),
              high: rows.map(r => r[1]),
              low: rows.map(r => r[2]),
              close: rows.map(r => r[3]),
              volume: rows.map(r => r[4]),
            }],
          },
        }],
        error: null,
      },
    };
    const { bars } = parseChartPayload(payload, { symbol: "ES=F", interval, nowSec: 1798682700 });
    return bars.every(b =>
      b.o > 0 && b.h > 0 && b.l > 0 && b.c > 0 &&
      b.h >= b.l && b.h >= Math.max(b.o, b.c) && b.l <= Math.min(b.o, b.c) &&
      (b.v === null || b.v >= 0)
    );
  }, { runs: 500 });

  // ── One rule written in two places ──────────────────────
  const num = (file, re) => { const m = re.exec(read(file)); if (!m) throw new Error(`${file} no longer matches ${re}`); return m.slice(1).map(Number).join(); };
  const list = (file, re) => (re.exec(read(file)) || [null, ""])[1].match(/[a-z]+/g);
  const same = (name, a, b) => t.eq(`proved: ${name}`, a, b);
  same("sessions before a stock counts as delisted: Python = JavaScript", num("pipeline/stock_files.py", /^DELISTED_AFTER_SESSIONS = (\d+)/m), num("web/js/conditions-core.js", /DELISTED_AFTER_SESSIONS = (\d+)/));
  same("price ticks: Python = JavaScript", (/PRICE_TICKS = (.*)/.exec(read("pipeline/exchange_tables.py"))[1].match(/[\d.]+(?=[,)])/g) || []).map(Number), (/TICKS = (.*);/.exec(read("web/js/backtest.js"))[1].match(/[\d.]+(?=[,\]])/g) || []).map(Number));
  same("TDCC lag window: Python = JavaScript", num("pipeline/stock_files.py", /^ADJ_WINDOW = \((-?\d+), (-?\d+)\)/m), Core.ADJ_WINDOW.join());
  same("margin-call line: Python = market chart = stock page = screener",
    [num("pipeline/stock_files.py", /^MARGIN_CALL = (\d+)/m), num("web/js/stock.js", /MARGIN_CALL = (\d+)/), num("web/js/screener.js", /r\.mRatio < (\d+)/), num("web/js/screener.js", /css: v => v < (\d+)/)], Array(4).fill(String(win.MarketChart.MARGIN_CALL)));
  same("smallest margin base for a %: backtest.js = conditions-core.js", num("web/js/backtest.js", /MIN_MARGIN = (\d+)/), num("web/js/conditions-core.js", /MIN_MARGIN_BASE = (\d+)/));
  same("group colours and limit: page = server", [list("web/js/stock.js", /GROUP_COLORS = \[(.*?)\]/), num("web/js/stock.js", /MAX_GROUPS = (\d+)/)], [list("server/account.mjs", /GROUP_COLORS = new Set\(\[(.*?)\]/), num("server/account.mjs", /MAX_GROUPS = (\d+)/)]);
  same("package.json version = the newest CHANGELOG entry", JSON.parse(read("package.json")).version, /^## v([\d.]+)/m.exec(read("CHANGELOG.md"))[1]);
  same("drawdown.html's default threshold = the daily export's", num("pipeline/export_daily.py", /^DD_THRESHOLD = ([\d.]+)/m), String(+/data-v="([\d.]+)" aria-pressed="true">\d+%/.exec(html)[1]));
});
