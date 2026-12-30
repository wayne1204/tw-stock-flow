/**
 * Every bug fixed in the JavaScript side, as a property over random inputs
 * instead of the one input it was found on. Each block names its commit;
 * tests/INVARIANTS.md has the whole list, the Python ones included.
 */
"use strict";

const { read, suite, cut, evaluate, loadTWF, weekdays } = require("./prop.js");
const Detect = require("../../web/js/detect.js");
const BT = require("../../web/js/backtest.js");
const Core = require("../../web/js/conditions-core.js");
const { conditions, capSeries } = require("../../pipeline/conditions.js");
const { packSource } = require("../../scripts/optimize_site.js");

const has = v => v !== null && v !== undefined && !Number.isNaN(v);
const DATES = weekdays(200);
const CAL = new Map(DATES.map((d, i) => [d, i]));

/** Daily rows from small integers, so that a failure shrinks to a readable case. */
function buildRows(steps, from = 0) {
  let px = 100;
  return steps.map((s, i) => {
    const date = DATES[from + i], lots = 1000 + s.vol;
    const chips = { foreign: s.f, trust: s.t, dealer: s.d, marginBalance: s.m, mainForce: s.f };
    if (s.kind === 1) return { date, open: null, high: null, low: null, close: null, volume: 0, ...chips };
    const prev = px;
    if (s.kind === 2) { px = +(prev * 1.1).toFixed(2); return { date, open: px, high: px, low: px, close: px, volume: lots, ...chips }; }
    if (s.kind === 3) { px = +(prev * 0.9).toFixed(2); return { date, open: px, high: px, low: px, close: px, volume: lots, ...chips }; }
    const open = +(prev * (1 + s.gap / 100)).toFixed(2);
    px = +(prev * (1 + s.move / 100)).toFixed(2);
    return { date, open, high: Math.max(open, px), low: Math.min(open, px), close: px, volume: lots, ...chips };
  });
}

module.exports = suite("properties — every fixed bug, JavaScript side", async P => {
  const { fc } = P;
  const step = fc.record({
    kind: fc.oneof({ weight: 12, arbitrary: fc.constant(0) }, fc.constantFrom(1, 2, 3)),
    move: fc.integer({ min: -8, max: 8 }), gap: fc.integer({ min: -4, max: 4 }), vol: fc.integer({ min: 0, max: 900 }),
    f: fc.integer({ min: -400, max: 400 }), t: fc.integer({ min: -200, max: 200 }), d: fc.integer({ min: -200, max: 200 }),
    m: fc.integer({ min: 60, max: 160 }) });
  const steps = fc.array(step, { minLength: 25, maxLength: 90 });

  // ── dbf00b0: a missing value is "—", never "— 億" ───────
  const TWF = loadTWF();
  const FORMATS = ["nf", "sgn", "yi", "sgnYi", "pct", "capText"];
  P.everyCase("dbf00b0 a gap prints as a bare em-dash in every formatter",
    FORMATS.flatMap(f => [null, undefined, NaN].map(v => [f, v])), ([f, v]) => TWF[f](v) === "—");
  P.holds("dbf00b0 a number, 0 included, never prints as a gap", [fc.constantFrom(...FORMATS), fc.double({ min: -1e9, max: 1e9, noNaN: true })],
    (f, v) => /\d/.test(TWF[f](v)) && !TWF[f](v).includes("—"));

  // ── f18021b: a tolerance close is not a recovery ────────
  const bars = fc.array(fc.tuple(fc.integer({ min: 50, max: 150 }), fc.integer({ min: 0, max: 20 })), { minLength: 1, maxLength: 60 })
    .map(xs => xs.map(([low, up], i) => ({ date: DATES[i], open: low, high: low + up, low, close: low + (up >> 1) })));
  const mode = fc.constantFrom("intraday", "close"), thr = fc.constantFrom(0.05, 0.07, 0.1, 0.15), tol = fc.constantFrom(0, 0.01, 0.03, 0.05);
  P.holds("f18021b endReason says newhigh exactly when the old peak was cleared", [bars, mode, thr, tol], (rows, md, th, tl) =>
    Detect.detectEpisodes(rows, th, md, { tol: tl }).every(e => {
      if (e.recoverIdx === null) return e.endReason === "ongoing" && e.status === "ongoing";
      const h = md === "intraday" ? rows[e.recoverIdx].high : rows[e.recoverIdx].close;
      return e.status === "recovered" && e.endReason === (h >= e.peakVal ? "newhigh" : "tolerance") && h >= e.peakVal * (1 - tl);
    }), { runs: 1500 });
  P.holds("f18021b without a tolerance nothing closes by tolerance", [bars, mode, thr], (rows, md, th) =>
    Detect.detectEpisodes(rows, th, md).every(e => e.endReason !== "tolerance"));

  // ── ede2d3e: names from scraped pages are text, not markup ──
  const unesc = s => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");
  const nasty = fc.array(fc.constantFrom("<", ">", "&", '"', "'", "&amp;", "script", "台", "x"), { maxLength: 20 }).map(a => a.join(""));
  P.holds("ede2d3e esc() leaves no markup, and loses nothing", [fc.oneof(nasty, fc.string())],
    s => !/[<>"']/.test(TWF.esc(s)) && unesc(TWF.esc(s)) === s, { runs: 1000 });

  // ── cf3aac5 / 34d8969: no cliff at a split ──────────────
  const ratio = fc.constantFrom(2, 4, 5, 10, 0.5, 0.2, 1.25);
  P.holds("cf3aac5 a split series restores to the series without the split", [steps, ratio, fc.nat()], (ss, r, at) => {
    const base = buildRows(ss), k = 1 + at % (base.length - 1);
    const raw = base.map((x, i) => i >= k ? x : { ...x, open: x.open && x.open * r, high: x.high && x.high * r,
      low: x.low && x.low * r, close: x.close && x.close * r, volume: x.volume / r });
    const got = BT.restore({ daily: raw, adjustments: [{ date: base[k].date, ratio: r }] });
    return got.every((g, i) => ["open", "high", "low", "close"].every(f => base[i][f] === null ? g[f] === null : Math.abs(g[f] - base[i][f]) < 1e-3) &&
      Math.abs(g.volume - base[i].volume) <= 0.5);
  });

  // ── 49f24b2: a cash dividend moves prices, never lots ───
  const LOTS = ["volume", "foreign", "trust", "dealer", "mainForce", "marginBalance"];
  const div = fc.record({ at: fc.nat(), ratio: fc.double({ min: 1.001, max: 1.3, noNaN: true }) });
  P.holds("49f24b2 dividends never change a lot count, and prices only before the ex-date", [steps, fc.array(div, { minLength: 1, maxLength: 4 })], (ss, ds) => {
    const daily = buildRows(ss), dividends = ds.map(d => ({ date: daily[d.at % daily.length].date, kind: "除息", ratio: d.ratio }));
    const got = BT.restore({ daily, dividends }, true), last = dividends.map(d => d.date).sort().pop();
    return got.every((g, i) => LOTS.every(k => g[k] === daily[i][k]) && (g.date < last || g.close === daily[i].close)) &&
      Core.shareEvents({ dividends }).length === 0 && BT.restore({ daily, dividends }, false) === daily;
  });
  P.holds("1d835ed market cap ignores cash dividends and rescales by sharesRatio, not the price ratio",
    [steps, fc.double({ min: 1.01, max: 1.5, noNaN: true }), fc.double({ min: 1.01, max: 1.5, noNaN: true })], (ss, priceRatio, shares) => {
      const daily = buildRows(ss.map(s => ({ ...s, kind: 0 }))), n = daily.length, ex = daily[n - 1].date;
      const holders = [{ date: "2026-01-01", lots: 5000 }];             // long after any event's TDCC lag
      const cap = dividends => capSeries({ daily, holders, dividends }, daily, CAL, DATES.length)[0];
      const plain = cap([]), near = (a, b) => Math.abs(a / b - 1) < 1e-9;
      return near(cap([{ date: ex, kind: "除息", ratio: priceRatio }]), plain) &&
        near(cap([{ date: ex, kind: "除權息", ratio: priceRatio, sharesRatio: shares }]), plain / shares) &&
        near(cap([{ date: ex, kind: "除權息", ratio: priceRatio }]), plain);
    });

  // ── 49f24b2: entries and exits one could have traded ────
  P.holds("49f24b2 enter only on the next session's open, exit at the first close that could be sold", [steps, fc.boolean(), fc.array(fc.nat(), { maxLength: 4 })], (ss, delisted, gone) => {
    // `gone`: sessions the stock has no row for at all
    const s = { daily: buildRows(ss).filter((_, i) => !gone.some(g => g % ss.length === i)), delisted }, p = Core.prepare(s, CAL, null), R = p.rows;
    const trades = j => has(R[j].close) && R[j].volume > 0;
    const stuck = j => R[j].open === R[j].high && R[j].close === R[j].low && R[j].close <= BT.limitDown(p.prevClose[j]) + 1e-9;
    const lastTrade = R.map((_, j) => j).filter(trades).pop();
    return R.every((_, i) => {
      const e = p.entry[i];
      if (e < 0) return i + 1 >= p.n || p.ci[i + 1] !== p.ci[i] + 1 || !trades(i + 1);
      if (e !== i + 1 || p.ci[e] !== p.ci[i] + 1 || !trades(e)) return false;
      return Core.HORIZONS.every((h, k) => {
        const x = p.exit[k][i];
        if (x >= 0 && p.ci[x] < p.ci[i] + h) return delisted && x === lastTrade;      // settled at its final close
        for (let j = e + 1; j < p.n; j++) if (p.ci[j] >= p.ci[i] + h && trades(j) && !stuck(j)) return x === j;
        return x === (delisted && lastTrade >= e ? lastTrade : -1);
      });
    });
  }, { runs: 400 });
  P.holds("49f24b2 a delisted holding settles, so its loss stays in the sample", [steps], ss => {
    const p = Core.prepare({ daily: buildRows(ss), delisted: true }, CAL, null);
    return p.entry.every((e, i) => e < 0 || p.fwd.every(f => f[i] !== null));
  });
  P.holds("49f24b2 the pool never enters at a locked limit-up open", [steps], ss => {
    const p = Core.prepare({ daily: buildRows(ss.map(s => ({ ...s, vol: s.vol + 4000 }))) }, CAL, null);
    return p.pool.every((on, i) => !on || ss[p.entry[i]].kind !== 2);
  });

  // ── 49f24b2: a change of size tier is not an onset ──────
  const tiers = fc.array(fc.integer({ min: 0, max: 4 }), { minLength: DATES.length, maxLength: DATES.length });
  const liquid = steps.map(ss => ({ code: "2001", daily: buildRows(ss.map(s => ({ ...s, vol: s.vol + 4000 }))) }));
  const eventsOf = (s, tier) => { const out = []; Core.eachEvent(Core.prepare(s, CAL, tier), (id, i) => out.push(id + "@" + i)); return out.join(); };
  P.holds("49f24b2 the same events fire whatever tiers a stock passes through", [liquid, tiers], (s, tr) => eventsOf(s, tr) === eventsOf(s, null));
  P.holds("49f24b2 an event is an onset: true that session, not the one before", [liquid], s => {
    const p = Core.prepare(s, CAL, null), on = (id, i) => Core.cellStates(id).every((v, d) => !v || (p.masks[i][d] >> v) & 1);
    const got = new Set();
    Core.eachEvent(p, (id, i) => got.add(id * 1000 + i));
    for (let id = Core.NSIZE; id < Core.CELLS; id += Core.NSIZE) {
      if (Core.isWeeklyCell(id)) continue;
      for (let i = 0; i < p.n; i++) if (got.has(id * 1000 + i) !== (p.pool[i] && on(id, i) && !(i && on(id, i - 1)))) return false;
    }
    return true;
  }, { runs: 60 });

  // ── d85a1f2: a margin % needs a base worth the name ─────
  P.holds("d85a1f2 融資 % is read only from a base of 100 lots or more", [liquid], s => {
    const p = Core.prepare(s, CAL, null), M = Core.DIMS.findIndex(d => d.key === "margin");
    const pts = new Set(BT.factorSeries(s.daily, [], { lookback: 5, ma: 20 }).find(f => f.key === "margin").points.map(x => x.i));
    return s.daily.every((r, i) => {
      const a = i >= 5 ? s.daily[i - 5].marginBalance : null, c = a === null ? 0 : r.marginBalance / a - 1, ok = a !== null && a >= 100;
      return p.masks[i][M] === (ok && c > 0.05 ? 2 : 0) + (ok && c < -0.05 ? 4 : 0) && (i < 20 || pts.has(i) === ok);
    });
  });

  // ── 6a5b205 / 1d835ed: the market table ─────────────────
  // 60 flat stocks ranked by size, 50 of them 大型; one of the rest jumps in on `day`
  const flat = (k, from, px) => ({ code: String(4000 + k), name: "x", adjustments: [], holders: [{ date: DATES[0], lots: 1e6 - k * 1000 }],
    daily: DATES.slice(0, 150).map((date, i) => { const p = i >= from ? px : 100;
      return { date, open: p, high: p, low: p, close: p, volume: 1000, foreign: 0, trust: 0, dealer: 0, marginBalance: 1000, mainForce: null }; }) });
  const TAIEX = DATES.slice(0, 150).map(date => ({ date, open: 1000, close: 1000 }));
  P.holds("6a5b205 a stock's own promotion day never moves the tier it lands in", [fc.integer({ min: 50, max: 59 }), fc.integer({ min: 62, max: 100 }), fc.integer({ min: 115, max: 160 })],
    (k, day, px) => {
      const mkt = Array.from({ length: 60 }, (_, j) => j === k ? flat(j, day, px) : flat(j, 999, 0));
      for (let i = 60; i < 150; i++) mkt[0].daily[i].marginBalance = 1100;      // one flat 大型 event held across it
      const c = conditions(mkt, TAIEX).cells[Core.cellId([0, 1, 0, 0, 0, 0, 1])];
      return c.events === 1 && c.h[2].t === null;                               // no drift, hence no t
    }, { runs: 12 });
  const market = fc.array(steps.filter(s => s.length >= 25), { minLength: 6, maxLength: 6 });
  P.holds("1d835ed baselines carry no t and no excess, in every window and tier", [market, fc.nat(60)], (ms, late) => {
    const stocks = ms.map((ss, k) => ({ code: String(3000 + k), name: "x", adjustments: [], holders: [{ date: DATES[0], lots: 1e5 - k }],
      daily: buildRows(Array.from({ length: 130 }, (_, i) => ({ ...ss[i % ss.length], vol: 5000 }))) }));
    const res = conditions(stocks, DATES.slice(0, 130).map(date => ({ date })), { ranges: [{ key: "a", since: DATES[0] }, { key: "b", since: DATES[late] }] });
    return res.ranges.every(r => [...r.cells.slice(0, Core.NSIZE), ...r.weeklyBases].every(c => !c || c.h.every(h => h.t === null && Math.abs(h.ex || 0) <= 1e-4)));
  }, { runs: 8 });

  // ── 009a34a: one swipe for every chart ──────────────────
  P.holds("009a34a a swipe slides the window inside the data and keeps its width; a vertical one leaves it alone",
    [fc.integer({ min: 2, max: 3000 }), fc.nat(), fc.nat(), fc.array(fc.tuple(fc.integer({ min: -900, max: 900 }), fc.integer({ min: -900, max: 900 })), { minLength: 1, maxLength: 5 })], (N, a, b, moves) => {
      const s = a % N, e = s + b % (N - s), on = {}, seen = [];
      const el = { style: {}, addEventListener: (t, f) => { on[t] = f; }, getBoundingClientRect: () => ({ top: 0 }) };
      const pan = evaluate(cut("web/js/common.js", "function touchPan("), { has, requestAnimationFrame: f => { f(); return 0; } }, "touchPan");
      pan({ el, chart: { getWidth: () => 400, dispatchAction: x => seen.push([x.startValue, x.endValue]) }, getState: () => ({ N, left: 40, right: 10, range: { s, e } }) });
      const at = (x, y) => ({ touches: [{ clientX: 500 + x, clientY: 500 + y }] });
      on.touchstart(at(0, 0));
      moves.forEach(m => on.touchmove(at(...m)));
      const first = moves.find(([x, y]) => Math.hypot(x, y) >= 8), sideways = !!first && Math.abs(first[0]) > Math.abs(first[1]);
      const whole = s === 0 && e === N - 1;
      return el.style.touchAction === "pan-y" && (seen.length > 0) === (sideways && !whole) && seen.every(([x, y]) => x >= 0 && y <= N - 1 && y - x === e - s);
    }, { runs: 1000 });

  P.holds("touchPan pinch zooms smoothly inside data bounds, suppresses ECharts pinch, and moves in the right direction",
    [fc.integer({ min: 30, max: 1000 }), fc.integer({ min: 20, max: 120 }), fc.integer({ min: 30, max: 240 })], (N, spanIn, dist1) => {
      const span = Math.min(N - 1, spanIn), s0 = Math.floor((N - 1 - span) / 2), e0 = s0 + span;
      const on = {}, seen = [];
      let prevented = 0, stopped = 0;
      const el = { style: {}, addEventListener: (t, f) => { on[t] = f; }, getBoundingClientRect: () => ({ top: 0, left: 0 }) };
      const pan = evaluate(cut("web/js/common.js", "function touchPan("), { has, requestAnimationFrame: f => { f(); return 0; } }, "touchPan");
      pan({ el, chart: { getWidth: () => 400, dispatchAction: x => seen.push([x.startValue, x.endValue]) }, getState: () => ({ N, left: 40, right: 10, range: { s: s0, e: e0 } }) });
      const mkPinch = d => ({
        touches: [{ clientX: 200 - d / 2, clientY: 120 }, { clientX: 200 + d / 2, clientY: 120 }],
        preventDefault: () => { prevented++; },
        stopPropagation: () => { stopped++; }
      });
      on.touchstart(mkPinch(100));
      on.touchmove(mkPinch(dist1));
      on.touchend({ touches: [] });
      if (!seen.length || prevented < 2 || stopped < 2) return false;
      const [ns, ne] = seen[seen.length - 1], nSpan = ne - ns;
      const inBounds = ns >= 0 && ne <= N - 1 && nSpan >= Math.min(N - 1, 9);
      const dirOk = dist1 > 105 ? nSpan <= span : dist1 < 95 ? nSpan >= span : true;
      return inBounds && dirOk;
    }, { runs: 500 });

  // ── da4563e: links from before 成交量 existed ───────────
  const link = evaluate(cut("web/js/conditions-page.js", "const fromHash = "),
    { DIMS: Core.DIMS, SIZES: Core.SIZES, location: { get hash() { return hash; } } }, "fromHash");
  let hash = "";
  const state = fc.tuple(...Core.SIZES.map(n => fc.integer({ min: 0, max: n - 1 }))), VOL = Core.DIMS.findIndex(d => d.key === "volume");
  P.holds("da4563e any combination survives its own link, and an old six-part link adds 成交量 不限", [state], st => {
    hash = "#c=" + st.join(".");
    const now = link();
    hash = "#c=" + st.filter((_, d) => d !== VOL).join(".") + "&r=5y";
    const old = link();
    return String(now) === String(st) && String(old) === String(st.map((s, d) => d === VOL ? 0 : s));
  });
  P.holds("da4563e a garbled link is refused, never half-read", [fc.oneof(fc.string(), fc.array(fc.nat(9), { maxLength: 9 }).map(a => a.join(".")))], s => {
    hash = "#c=" + s;
    const x = link();
    return x === null || (x.length === Core.SIZES.length && x.every((v, d) => v >= 0 && v < Core.SIZES[d]));
  }, { runs: 1000 });

  // ── f06f2fb: disposition windows merge into bands ───────
  const S = { stock: {} };
  let rows = [];
  const areas = evaluate(cut("web/js/stock.js", "const hitsPunish = ") + "\n" + cut("web/js/stock.js", "const punishAreas = "),
    { S, V: () => ({ rows }), nf: TWF.nf, alpha: () => "", COLORS: {} }, "punishAreas");
  const span = fc.record({ a: fc.nat(45), len: fc.nat(15), interval: fc.constantFrom(null, 2, 5, 20) });
  P.holds("f06f2fb bands are disjoint, apart, and cover exactly the disposed sessions", [fc.array(span, { maxLength: 8 })], spans => {
    rows = DATES.slice(5, 45).map(date => ({ date }));
    S.stock.punishes = spans.map(x => ({ start: DATES[x.a], end: DATES[x.a + x.len], interval: x.interval }));
    const ix = new Map(rows.map((r, i) => [r.date, i])), out = areas();
    const bands = out ? out.data.map(([a, b]) => [ix.get(a.xAxis), ix.get(b.xAxis)]) : [];
    const hit = i => S.stock.punishes.some(e => e.start <= rows[i].date && rows[i].date <= e.end);
    return bands.every(([a, b], k) => a <= b && (!k || a > bands[k - 1][1] + 1)) &&
      rows.every((_, i) => hit(i) === bands.some(([a, b]) => a <= i && i <= b));
  }, { runs: 1000 });

  // ── de1f39b: what is deployed reads back as it was built ──
  const cell = fc.oneof(fc.constant(null), fc.integer(), fc.double({ min: -1e6, max: 1e6, noNaN: true }).map(v => +v.toFixed(4)), fc.constant(-0), fc.string());
  P.holds("de1f39b a deployed stock file decodes to the very same data", [fc.array(fc.tuple(cell, cell, cell), { maxLength: 40 })], data => {
    const stock = { code: "1", name: "</script>$&", daily: data.map(([a, b, c], i) => ({ date: DATES[i], a, b, c })), holders: [] };
    const src = 'window.X=window.X||{};window.X["1"]=' + JSON.stringify(stock) + ";\n", window = {};
    new Function("window", "TWPack", packSource(src, "stock"))(window, require("../../web/js/pack.js"));
    return JSON.stringify(window.X["1"]) === JSON.stringify(stock);
  });
  const headersOf = evaluate(cut("scripts/optimize_site.js", "const headersOf = "), {}, "headersOf");
  P.holds("de1f39b _headers names files one by one, 100 at most", [fc.nat(300)], n => {
    const out = headersOf(Array.from({ length: n }, (_, i) => `h/f${i}.js`)), rules = out.split("\n").filter(l => l.startsWith("/"));
    return rules.length === Math.min(n, 100) && !out.includes("*") && new Set(rules).size === rules.length;
  });

  // ── d9046c6: US quotes ──────────────────────────────────
  const { parseChartPayload } = await import("../../server/us-market.mjs");
  const num = fc.oneof({ weight: 6, arbitrary: fc.integer({ min: 100, max: 200 }) }, fc.constant(null));
  const bar = fc.tuple(num, num, fc.integer({ min: 0, max: 9 }), fc.integer({ min: 0, max: 9 }), fc.constantFrom(600, 3600, 3600, 7200));
  const chart = (list, meta) => {
    let at = 1.7e9;
    const q = { open: [], high: [], low: [], close: [], volume: [] }, timestamp = list.map(([o, c, up, dn, dt]) => {
      q.open.push(o); q.close.push(c); q.volume.push(0);
      q.high.push(o === null || c === null ? null : Math.max(o, c) + up); q.low.push(o === null || c === null ? null : Math.min(o, c) - dn);
      return at += dt; });
    return { chart: { result: [{ meta: { symbol: "TSM", ...meta }, timestamp, indicators: { quote: [q] } }] } };
  };
  P.holds("d9046c6 bars keep low ≤ open, close ≤ high, and a gap upstream is never filled in", [fc.array(bar, { maxLength: 30 }), fc.constantFrom("1h", "1d")], (list, interval) => {
    const { bars: out } = parseChartPayload(chart(list, {}), { symbol: "TSM", interval });
    const full = list.filter(([o, c]) => o !== null && c !== null).length;
    return out.every((b, i) => b.l <= Math.min(b.o, b.c) && b.h >= Math.max(b.o, b.c) && (!i || b.t > out[i - 1].t)) &&
      (interval === "1d" ? out.length === full : out.length === full || out.length === full - 1);
  }, { runs: 600 });
  P.holds("d9046c6 the day's change is never measured from the start of the chart's range", [fc.array(bar, { minLength: 1, maxLength: 10 }), fc.integer({ min: 1, max: 90 })], (list, far) => {
    const q = parseChartPayload(chart(list, { chartPreviousClose: far, regularMarketPrice: 150 }), { symbol: "TSM", interval: "1h" }).quote;
    return q.previousClose === null && q.change === null;
  });

  // ── 1b1cb44: the cron runs on Fridays ───────────────────
  const { CRON_TO_RUN } = await import("../../worker/src/index.mjs");
  const toml = [...read("worker/wrangler.toml").replace(/#.*/g, "").match(/crons\s*=\s*\[([\s\S]*?)\]/)[1].matchAll(/"([^"]+)"/g)].map(m => m[1]);
  const DAY = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];
  const runsOn = (cron, day) => { const [a, b = a] = cron.split(" ")[4].split("-"); return DAY.indexOf(a) <= day && day <= DAY.indexOf(b); };
  P.everyCase("1b1cb44 every weekday gets market, full and margin runs, Saturday a full one, Sunday none", [0, 1, 2, 3, 4, 5, 6], day => {
    const runs = toml.filter(c => runsOn(c, day)).map(c => CRON_TO_RUN[c]).sort().join();
    return runs === (day === 0 ? "" : day === 6 ? "full" : "full,margin,market");
  });
  P.everyCase("1b1cb44 cron days are names (Cloudflare reads 1 as Sunday)", [...toml, ...Object.keys(CRON_TO_RUN)], c => /^[A-Z]{3}(-[A-Z]{3})?$/.test(c.split(" ")[4]));

  // ── 747b79e: one bucket ─────────────────────────────────
  P.everyCase("747b79e every place that names the R2 bucket names the same one",
    ["scripts/r2_sync.sh", ".github/workflows/update.yml", "README.md"].flatMap(f => read(f).split("\n")
      .filter(l => /bucket/i.test(l)).flatMap(l => (l.match(/tw-stock-flow[a-z-]*/g) || []).map(name => [f, name]))),
    ([, name]) => name === "tw-stock-flow-bucket");
});
