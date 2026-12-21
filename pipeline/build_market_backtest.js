#!/usr/bin/env node
/**
 * Whole-market 條件回測 builder for backtest.html.
 *
 *   node pipeline/build_market_backtest.js
 *
 * Reads every web/data/stocks/<code>.js (ETFs, codes 00xx, are left out) and
 * web/data/taiex-daily.json, and writes web/data/market-backtest.js
 * (+ market-backtest-<range>.js per extra look-back window, and
 * market-backtest-pool.js for the single-stock view)
 * (window.MARKET_BACKTEST).
 */
"use strict";

const fs = require("fs");
const path = require("path");
const { conditions } = require("./conditions.js");

/**
 * The first look-back window stays in market-backtest.js (it is the top
 * level's table); each other one goes to its own file, which backtest.html
 * loads only when that window is picked. `ranges` keeps every window's
 * description, with `file` for the ones loaded later. The pool's daily means
 * (`pool`, for one stock's events) also get their own file, `poolFile`.
 */
const POOL_FILE = "data/market-backtest-pool.js";
function splitRanges(cond) {
  const extra = [];
  const { pool, ...rest } = cond;
  cond = rest;
  const ranges = cond.ranges.map((r, k) => {
    const meta = { key: r.key, label: r.label, years: r.years, since: r.since, span: r.span };
    if (k === 0) return meta;
    const file = `data/market-backtest-${r.key}.js`;
    extra.push({ key: r.key, file,
      table: { span: r.span, cells: r.cells, weeklyBase: r.weeklyBase, weeklyBases: r.weeklyBases } });
    return { ...meta, file };
  });
  return { main: { ...cond, ranges, ...(pool ? { poolFile: POOL_FILE } : {}) }, extra, pool };
}

function buildMarketBacktest(stocks, taiex, opts) {
  const cond = conditions(stocks, taiex, opts);
  const { main, extra, pool } = splitRanges(cond);
  const res = {
    generatedAt: new Date().toISOString().slice(0, 19),
    stocks: cond.stocks,
    span: cond.span,
    conditions: main
  };
  return { res, extra, pool, ranges: cond.ranges.length };
}

function readStock(file) {
  const s = fs.readFileSync(file, "utf8");
  return JSON.parse(s.slice(s.indexOf("={") + 1, s.lastIndexOf("}") + 1));
}

function main() {
  const root = path.join(__dirname, "..", "web", "data");
  const dir = path.join(root, "stocks");
  if (!fs.existsSync(path.join(dir, "index.js"))) {
    console.error("build_market_backtest: no web/data/stocks/ (run pipeline/fetch_stocks.py)");
    process.exit(1);
  }
  const t0 = Date.now();
  const stocks = fs.readdirSync(dir).filter(f => f.endsWith(".js") && f !== "index.js")
    .map(f => readStock(path.join(dir, f)));
  const taiex = JSON.parse(fs.readFileSync(path.join(root, "taiex-daily.json"), "utf8"));
  const { res, extra, pool, ranges } = buildMarketBacktest(stocks, taiex);
  const file = path.join(root, "market-backtest.js");
  fs.writeFileSync(file, `window.MARKET_BACKTEST=${JSON.stringify(res)};\n`);
  let kb = fs.statSync(file).size;
  for (const x of extra) {
    const f = path.join(root, path.basename(x.file));
    fs.writeFileSync(f, `(window.MARKET_BACKTEST_RANGES=window.MARKET_BACKTEST_RANGES||{})[${JSON.stringify(x.key)}]=` +
      `${JSON.stringify(x.table)};\n`);
    kb += fs.statSync(f).size;
  }
  const pf = path.join(root, path.basename(POOL_FILE));
  fs.writeFileSync(pf, `window.MARKET_BACKTEST_POOL=${JSON.stringify(pool)};\n`);
  kb += fs.statSync(pf).size;
  console.log(`market backtest: ${res.stocks} stocks · ${res.span.join(" – ")} · ${ranges} ranges · ` +
    `${(kb / 1024).toFixed(0)} KB · ${((Date.now() - t0) / 1000).toFixed(0)} s`);
}

if (require.main === module) main();
module.exports = { buildMarketBacktest, splitRanges };
