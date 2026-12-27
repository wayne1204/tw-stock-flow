/**
 * 今日焦點 on index.html: market breadth and the four top-5 lists, picked from
 * the 籌碼排行 rows (window.SCREENER, pipeline/screener.py).
 *
 * Its own file because the deploy runs it too: scripts/optimize_site.js ships
 * the result (window.SCREENER_FOCUS, ~2 KB) to the home page in place of every
 * stock's row. Locally and in the bundle the page picks from the rows itself.
 *
 * Plain script (window.ScreenerFocus) or CommonJS, like web/js/backtest.js.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.ScreenerFocus = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const TOP = 5;
  const has = v => v !== null && v !== undefined && !Number.isNaN(v);

  /** {date, up, down, flat, lists: {fBuy, fSell, tBuy, tSell}} or null without stocks. */
  function pick(S) {
    if (!S || !Array.isArray(S.rows) || !S.rows.length) return null;
    const idx = Object.fromEntries(S.cols.map((c, i) => [c, i]));
    const wIdx = idx.warnDispose ?? -1, dIdx = idx.punishDaysLeft ?? -1, fIdx = idx.fullDelivery ?? -1, hnpIdx = idx.hasNextPunish ?? -1;
    const hasDisposal = wIdx >= 0 || dIdx >= 0 || fIdx >= 0;
    let warnN = 0, exitN = 0, fdN = 0;
    const stocks = [];
    let up = 0, down = 0, flat = 0;
    for (const a of S.rows) {
      if (hasDisposal) {
        if (wIdx >= 0 && a[wIdx] === 1) warnN++;
        if (dIdx >= 0 && has(a[dIdx]) && a[dIdx] >= 0 && a[dIdx] <= 3 && !(hnpIdx >= 0 && a[hnpIdx])) exitN++;
        if (fIdx >= 0 && a[fIdx] === 1) fdN++;
      }
      const code = a[idx.code];
      if (!code || /^00/.test(code)) continue;                 // stocks only, no ETFs
      const close = a[idx.close], chgPct = a[idx.chgPct], f1 = a[idx.f1], t1 = a[idx.t1];
      if (has(chgPct)) { if (chgPct > 0) up++; else if (chgPct < 0) down++; else flat++; }
      stocks.push({
        code, name: a[idx.name] || "", chgPct,
        fAmt: has(close) && has(f1) ? f1 * close / 1e5 : null,
        tAmt: has(close) && has(t1) ? t1 * close / 1e5 : null
      });
    }
    if (!stocks.length) return null;
    const top = (key, dir) => stocks.filter(r => has(r[key]) && r[key] * dir < 0)
      .sort((a, b) => (a[key] - b[key]) * dir)
      .slice(0, TOP)
      .map(r => ({ code: r.code, name: r.name, chgPct: r.chgPct, amt: r[key] }));
    const out = { date: S.date, up, down, flat,
      lists: { fBuy: top("fAmt", -1), fSell: top("fAmt", 1), tBuy: top("tAmt", -1), tSell: top("tAmt", 1) } };
    if (hasDisposal) out.disposalSummary = { date: S.date || null, warnN, exitN, fdN };
    return out;
  }

  return { pick };
});
