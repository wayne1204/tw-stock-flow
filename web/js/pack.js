/**
 * Column encoding for the deployed data files (scripts/optimize_site.js).
 *
 * The pipeline writes plain JSON rows. At deploy time their columns are turned
 * into strings of scaled integers (raw or day-on-day differences, whichever is
 * shorter), which compress to about half the size; the data file calls
 * TWPack.* to turn them back into the very same objects, so no page knows the
 * difference. Local, file:// and bundled pages load the plain rows and only
 * carry this file along.
 *
 * The packers live beside the unpackers so the two cannot drift apart. They
 * return null for anything they cannot represent; the deploy also decodes
 * every result and compares it with the source before shipping it.
 *
 * Plain script (window.TWPack) or CommonJS, like web/js/backtest.js.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.TWPack = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const DAY = 864e5;
  const dayOf = iso => Date.parse(iso + "T00:00:00Z") / DAY;
  const isoOf = n => new Date(n * DAY).toISOString().slice(0, 10);

  // ── One column ──────────────────────────────────────────
  // [kind, body, decimals]: "r" raw / "d" differenced scaled integers with an
  // empty item for null, "t" dates as day differences, "j" plain JSON.
  function decimals(v) {
    const s = String(v);
    if (s.includes("e")) return 99;
    const dot = s.indexOf(".");
    return dot < 0 ? 0 : s.length - dot - 1;
  }
  function packCol(vals) {
    if (!vals.length) return ["j", vals];
    if (vals.every(v => typeof v === "string" && /^\d{4}-\d\d-\d\d$/.test(v) && isoOf(dayOf(v)) === v)) {
      let prev = 0;
      return ["t", vals.map(v => { const n = dayOf(v), d = n - prev; prev = n; return d; }).join()];
    }
    // A lone null would read back as an empty column's nothing; JSON keeps it
    if (vals.length < 2 || !vals.every(v => v === null || (typeof v === "number" && Number.isFinite(v)))) return ["j", vals];
    let d = 0;
    for (const v of vals) if (v !== null) d = Math.max(d, decimals(v));
    if (d > 9) return ["j", vals];
    const m = 10 ** d;
    // -0 has no scaled difference; as raw text it survives
    const ints = vals.map(v => v === null ? null : Math.round(v * m));
    // Past 15 digits the scaled integer may name another double: JSON keeps those
    if (ints.some((v, i) => v !== null && !(Number.isSafeInteger(v) && v / m === vals[i]))) return ["j", vals];
    const raw = ints.map(v => v === null ? "" : Object.is(v, -0) ? "-0" : v).join();
    if (ints.some(v => Object.is(v, -0))) return ["r", raw, d];
    let prev = 0;
    let exact = true;
    const diff = ints.map(v => {
      if (v === null) return "";
      const x = v - prev;
      prev = v; exact = exact && Number.isSafeInteger(x);
      return x;
    }).join();
    return exact && diff.length < raw.length ? ["d", diff, d] : ["r", raw, d];
  }
  function unpackCol([kind, body, d]) {
    if (kind === "j") return body;
    const xs = body.split(","), n = xs.length;
    let prev = 0;
    if (kind === "t") {
      for (let i = 0; i < n; i++) xs[i] = isoOf(prev += +xs[i]);
      return xs;
    }
    // Dividing two exact integers rounds once, to the double the decimal names
    const m = 10 ** d;
    if (kind === "d") for (let i = 0; i < n; i++) xs[i] = xs[i] === "" ? null : (prev += +xs[i]) / m;
    else for (let i = 0; i < n; i++) xs[i] = xs[i] === "" ? null : +xs[i] / m;
    return xs;
  }

  // ── Rows sharing one key list ───────────────────────────
  function packRows(rows) {
    if (!Array.isArray(rows) || !rows.length) return null;
    const keys = Object.keys(rows[0]), sig = keys.join("\n");
    if (!keys.length) return null;
    if (!rows.every(r => Object.keys(r).join("\n") === sig)) return null;
    return { k: keys, c: keys.map(k => packCol(rows.map(r => r[k]))) };
  }
  function rows({ k, c }) {
    const cols = c.map(unpackCol), n = cols[0].length, out = new Array(n);
    for (let i = 0; i < n; i++) {
      const r = {};
      for (let j = 0; j < k.length; j++) r[k[j]] = cols[j][i];
      out[i] = r;
    }
    return out;
  }

  // ── {cols, rows: [[…]…]}: the 籌碼排行 table (pipeline/screener.py) ──
  function packTable(t) {
    if (!t || !Array.isArray(t.cols) || !Array.isArray(t.rows) || !t.rows.length) return null;
    const n = t.cols.length;
    if (!n || !t.rows.every(r => r.length === n)) return null;
    return { ...t, rows: { $cols: t.cols.map((_, j) => packCol(t.rows.map(r => r[j]))) } };
  }
  function table(t) {
    const cols = t.rows.$cols.map(unpackCol);
    t.rows = cols[0].map((_, i) => cols.map(c => c[i]));
    return t;
  }

  // ── A stock file: its row lists packed, in place ────────
  const ROW_KEYS = ["daily", "holders"];
  function packStock(s) {
    const out = { ...s };
    for (const k of ROW_KEYS) {
      const p = packRows(s[k]);
      if (p) out[k] = { $rows: p };
    }
    return out;
  }
  function stock(s) {
    for (const k of ROW_KEYS) if (s[k] && s[k].$rows) s[k] = rows(s[k].$rows);
    return s;
  }

  // ── A stock's per-day broker tables ─────────────────────
  // {date: {buy: [[name, buy, sell, net, pct]…], sell: […], …one figure each}}
  function packBrokers(days) {
    const dates = Object.keys(days), names = [], at = new Map();
    const count = [], cols = [[], [], [], [], []];
    const sig = dates.length ? Object.keys(days[dates[0]]).join() : "";
    if (!/^buy,sell(,|$)/.test(sig)) return null;
    const extra = sig.split(",").slice(2);        // totalBuy, totalSell
    for (const d of dates) {
      if (Object.keys(days[d]).join() !== sig) return null;
      for (const side of ["buy", "sell"]) {
        count.push(days[d][side].length);
        for (const row of days[d][side]) {
          if (row.length !== 5) return null;
          if (!at.has(row[0])) { at.set(row[0], names.length); names.push(row[0]); }
          cols[0].push(at.get(row[0]));
          for (let j = 1; j < 5; j++) cols[j].push(row[j]);
        }
      }
    }
    return { d: packCol(dates), m: names, n: packCol(count), c: cols.map(packCol),
      x: extra.map(k => [k, packCol(dates.map(d => days[d][k]))]) };
  }
  function brokers({ d, m, n, c, x }) {
    const dates = unpackCol(d), count = unpackCol(n), cols = c.map(unpackCol), out = {};
    const extra = x.map(([key, col]) => [key, unpackCol(col)]);
    let at = 0, k = 0;
    const take = len => {
      const list = new Array(len);
      for (let i = 0; i < len; i++, at++) list[i] = [m[cols[0][at]], cols[1][at], cols[2][at], cols[3][at], cols[4][at]];
      return list;
    };
    dates.forEach((date, i) => {
      const day = out[date] = { buy: take(count[k++]), sell: take(count[k++]) };
      for (const [key, col] of extra) day[key] = col[i];
    });
    return out;
  }

  // ── Backtest cells (pipeline/conditions.js) ─────────────
  // `list` is [[id, cell]…]; back comes the same list. A cell is
  // {events, span:[from, to], h:[per horizon {n, up, mean, q, ex, exUp, t, years}]}.
  const STATS = ["n", "up", "mean", "ex", "exUp", "t"];
  function packCells(list) {
    if (!list.length) return null;
    const H = list[0][1].h.length;
    const head = [[], [], [], []], per = Array.from({ length: H }, () => ({ s: STATS.map(() => []), q: [[], [], [], [], []], yn: [], y: [[], [], [], []] }));
    for (const [id, c] of list) {
      if (c.h.length !== H) return null;
      [id, c.events, c.span[0], c.span[1]].forEach((v, i) => head[i].push(v));
      for (let k = 0; k < H; k++) {
        const s = c.h[k], p = per[k];
        if (s.n && (!Array.isArray(s.q) || s.q.length !== 5)) return null;
        STATS.forEach((x, i) => p.s[i].push(s[x]));
        for (let i = 0; i < 5; i++) p.q[i].push(s.n ? s.q[i] : null);     // no events, no quantiles
        p.yn.push(s.years.length);
        for (const y of s.years) { if (y.length !== 4) return null; y.forEach((v, i) => p.y[i].push(i ? v : +v)); }
      }
    }
    return { h: head.map(packCol),
      p: per.map(p => ({ s: p.s.map(packCol), q: p.q.map(packCol), yn: packCol(p.yn), y: p.y.map(packCol) })) };
  }
  function cells({ h, p }) {
    const [ids, events, from, to] = h.map(unpackCol);
    const per = p.map(x => ({ s: x.s.map(unpackCol), q: x.q.map(unpackCol), yn: unpackCol(x.yn), y: x.y.map(unpackCol), at: 0 }));
    return ids.map((id, i) => [id, { events: events[i], span: [from[i], to[i]], h: per.map(x => {
      const [n, up, mean, ex, exUp, t] = x.s.map(col => col[i]);
      const years = new Array(x.yn[i]);
      for (let j = 0; j < years.length; j++, x.at++) years[j] = [String(x.y[0][x.at]), x.y[1][x.at], x.y[2][x.at], x.y[3][x.at]];
      return { n, up, mean, q: n ? x.q.map(col => col[i]) : null, ex, exUp, t, years };
    }) }]);
  }

  // What the ranking table reads of a cell, for a first view that has not
  // loaded the rest: [id, {events, h:[{n, up, ex, t, pos}]}]. `pos` is
  // [years with a positive excess, years counted], null when none count.
  const BRIEF = ["n", "up", "ex", "t"];
  function posYears(years, minN) {
    const ys = years.filter(y => y[1] >= minN);
    return ys.length ? [ys.filter(y => y[3] > 0).length, ys.length] : null;
  }
  function packBrief(list, minN) {
    if (!list.length) return null;
    const pos = list.map(([, c]) => c.h.map(s => posYears(s.years, minN)));
    return { h: [list.map(x => x[0]), list.map(x => x[1].events)].map(packCol),
      p: list[0][1].h.map((_, k) => [...BRIEF.map(x => list.map(([, c]) => c.h[k][x])),
        pos.map(p => p[k] ? p[k][0] : null), pos.map(p => p[k] ? p[k][1] : null)].map(packCol)) };
  }
  function brief({ h, p }) {
    const [ids, events] = h.map(unpackCol), per = p.map(x => x.map(unpackCol));
    return ids.map((id, i) => [id, { events: events[i], h: per.map(([n, up, ex, t, a, b]) =>
      ({ n: n[i], up: up[i], ex: ex[i], t: t[i], pos: b[i] === null ? null : [a[i], b[i]] })) }]);
  }

  return { packCol, unpackCol, packRows, rows, packTable, table, packStock, stock, packBrokers, brokers,
           packCells, cells, posYears, packBrief, brief };
});
