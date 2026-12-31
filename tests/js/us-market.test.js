/**
 * US market proxy backend (server/us-market.mjs, served by functions/api/us-market.js).
 *
 * Exercises market-state derivation, Yahoo Finance payload parsing (including
 * intra-hour live tick folding and never using chartPreviousClose as prevClose),
 * allowlist validation, failover, partial failures and cache headers — all with
 * injected mock fetch, zero network access.
 */
"use strict";

const fs = require("fs");
const path = require("path");
const { pathToFileURL } = require("url");
const sleep = ms => new Promise(r => setTimeout(r, ms));

const ORIGIN = "https://atlas.example";

function yahooPayload({
  symbol = "ES=F",
  isCMEFuture = false,
  instrumentType = "EQUITY",
  regularMarketPrice = 100,
  fulldayPrice = null,
  fulldayChange = null,
  fulldayChangePercent = null,
  regularMarketChangePercent = null,
  hasPrePostMarketData = null,
  previousClose = 98,
  chartPreviousClose = 80,
  regularMarketTime = 1797950000,
  currentTradingPeriod = null,
  timestamps = [1797940800, 1797944400],
  opens = [98.5, 99.0],
  highs = [99.5, 100.5],
  lows = [98.0, 98.8],
  closes = [99.0, 100.0],
  volumes = [1000, 2000],
} = {}) {
  const finiteHighs = highs.filter(Number.isFinite);
  const finiteLows = lows.filter(Number.isFinite);
  const meta = {
    symbol,
    currency: "USD",
    instrumentType,
    isCMEFuture,
    regularMarketPrice,
    previousClose,
    chartPreviousClose,
    regularMarketTime,
    regularMarketDayHigh: finiteHighs.length ? Math.max(...finiteHighs) : regularMarketPrice,
    regularMarketDayLow: finiteLows.length ? Math.min(...finiteLows) : regularMarketPrice,
    currentTradingPeriod: currentTradingPeriod || {
      pre:     { start: 1797930000, end: 1797949800 },
      regular: { start: 1797949800, end: 1797973200 },
      post:    { start: 1797973200, end: 1797987600 },
    },
  };
  if (fulldayPrice !== null) meta.fulldayPrice = fulldayPrice;
  if (fulldayChange !== null) meta.fulldayChange = fulldayChange;
  if (fulldayChangePercent !== null) meta.fulldayChangePercent = fulldayChangePercent;
  if (regularMarketChangePercent !== null) meta.regularMarketChangePercent = regularMarketChangePercent;
  if (hasPrePostMarketData !== null) meta.hasPrePostMarketData = hasPrePostMarketData;
  return {
    chart: {
      result: [{
        meta,
        timestamp: timestamps,
        indicators: {
          quote: [{ open: opens, high: highs, low: lows, close: closes, volume: volumes }],
        },
      }],
      error: null,
    },
  };
}

function mockRes(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

module.exports = {
  name: "us-market backend — Yahoo parser, allowlist, failover & cache",

  async run(t) {
    const mod = await import(pathToFileURL(path.join(__dirname, "..", "..", "server", "us-market.mjs")).href);
    const { deriveMarketState, parseChartPayload, intradaySparkOf, handleUsMarket, SYMBOLS } = mod;

    t.eq("allowlist covers ES=F, NQ=F, SOXX, TSM",
      SYMBOLS.map(s => s.symbol), ["ES=F", "NQ=F", "SOXX", "TSM"]);

    // ── Market state derivation ──────────────────────────────────────────
    const futMeta = {
      isCMEFuture: true,
      instrumentType: "FUTURE",
      regularMarketTime: 1797950000,
      currentTradingPeriod: { regular: { start: 1797915600, end: 1798001940 } },
    };
    t.eq("CME future during session is futures", deriveMarketState(futMeta, 1797950500), "futures");
    t.eq("CME future inside 24h regular window with >900s stale tick is closed (M3)",
      deriveMarketState(futMeta, 1797951000), "closed");
    t.eq("CME future after session with stale tick is closed", deriveMarketState(futMeta, 1798010000), "closed");

    const eqMeta = {
      isCMEFuture: false,
      instrumentType: "ETF",
      currentTradingPeriod: {
        pre:     { start: 1797930000, end: 1797949800 },
        regular: { start: 1797949800, end: 1797973200 },
        post:    { start: 1797973200, end: 1797987600 },
      },
    };
    t.eq("equity pre-market",  deriveMarketState(eqMeta, 1797940000), "pre");
    t.eq("equity regular",     deriveMarketState(eqMeta, 1797955000), "regular");
    t.eq("equity post-market", deriveMarketState(eqMeta, 1797980000), "post");
    t.eq("equity closed without overnight data", deriveMarketState(eqMeta, 1797995000), "closed");

    // Overnight (Blue Ocean 24H) state derivation: Sun 20:00 ET – Fri 04:00 ET only when upstream has overnight/extended quote
    const ovMeta = {
      ...eqMeta,
      hasPrePostMarketData: true,
      regularMarketPrice: 341.38,
      fulldayPrice: 346.57,
      regularMarketTime: 1797973200, // Tue 16:00 EST
    };
    const wedEarlyAm = 1798011000;   // Wed 02:30 EST
    const friNight   = 1798250400;   // Fri 21:00 EST (weekend)
    const satNight   = 1798340400;   // Sat 22:00 EST (weekend)
    const sunNoon    = 1798390800;   // Sun 12:00 EST (weekend)
    const sunNight   = 1798423200;   // Sun 21:00 EST (overnight open)
    t.eq("equity overnight Tue 22:03 EST with fulldayPrice != regularPrice",
      deriveMarketState(ovMeta, 1797995000), "overnight");
    t.eq("equity overnight Wed 02:30 EST with fulldayPrice != regularPrice",
      deriveMarketState(ovMeta, wedEarlyAm), "overnight");
    t.eq("equity overnight Sun 21:00 EST with fresh Friday regularMarketTime",
      deriveMarketState({ ...ovMeta, regularMarketTime: 1798232400 }, sunNight), "overnight");
    t.eq("equity overnight with explicit overnightMarketPrice",
      deriveMarketState({ ...eqMeta, overnightMarketPrice: 346.5 }, 1797995000), "overnight");
    t.eq("equity stays closed during overnight window when fulldayPrice === regularPrice (no overnight tick)",
      deriveMarketState({ ...ovMeta, fulldayPrice: 341.38 }, 1797995000), "closed");
    t.eq("equity stays closed on Fri night, Sat night, Sun noon even with extended fulldayPrice",
      [deriveMarketState(ovMeta, friNight), deriveMarketState(ovMeta, satNight), deriveMarketState(ovMeta, sunNoon)],
      ["closed", "closed", "closed"]);

    // ── Payload parsing: tick folding & previousClose rules ──────────────
    {
      const raw = yahooPayload({
        symbol: "ES=F",
        isCMEFuture: true,
        instrumentType: "FUTURE",
        regularMarketPrice: 6042.5,
        fulldayPrice: 6042.5,
        previousClose: 6018.25,
        chartPreviousClose: 5800.0,
        timestamps: [1797944400, 1797948000, 1797950100],
        opens:  [6010, 6020, 6042.5],
        highs:  [6025, 6035, 6042.5],
        lows:   [6008, 6018, 6042.5],
        closes: [6020, 6030, 6042.5],
        volumes: [12000, 18000, 0],
      });
      const parsed = parseChartPayload(raw, { symbol: "ES=F", interval: "1h", nowSec: 1797950200 });
      t.eq("1h folds trailing intra-hour zero-volume live tick into current bar", parsed.bars.length, 2);
      t.eq("folded bar updates close and high",
        [parsed.bars[1].o, parsed.bars[1].h, parsed.bars[1].l, parsed.bars[1].c],
        [6020, 6042.5, 6018, 6042.5]);
      t.eq("change uses previousClose (not chartPreviousClose)", parsed.quote.change, 24.25);
      t.ok("changePct matches previousClose basis",
        Math.abs(parsed.quote.changePct - (24.25 / 6018.25) * 100) < 0.001, parsed.quote.changePct);
    }

    // 1d without meta.previousClose falls back to second-to-last daily bar, never chartPreviousClose
    {
      const raw = yahooPayload({
        symbol: "SOXX",
        regularMarketPrice: 140,
        previousClose: null,
        chartPreviousClose: 220,
        timestamps: [1797777000, 1797863400, 1797949800],
        opens:  [150, 148, 141],
        highs:  [152, 149, 142],
        lows:   [147, 145, 139],
        closes: [148, 147.5, 140],
        volumes: [100, 200, 300],
      });
      const parsed = parseChartPayload(raw, { symbol: "SOXX", interval: "1d", nowSec: 1797955000 });
      t.eq("1d falls back to penultimate bar close when meta.previousClose is null",
        parsed.quote.previousClose, 147.5);
      t.eq("1d change is computed from penultimate bar close", parsed.quote.change, -7.5);
    }

    // Corrupt / zero / non-positive / inverted OHLC bars are dropped cleanly (Issue 1 regression: ES=F / NQ=F trailing 0.0 bar)
    {
      const raw = yahooPayload({
        symbol: "ES=F",
        isCMEFuture: true,
        instrumentType: "FUTURE",
        regularMarketPrice: 7381.25,
        fulldayPrice: 7381.25,
        previousClose: null,
        chartPreviousClose: 7715.5,
        regularMarketTime: 1798682698, // 2026-12-30 21:04 EST
        timestamps: [1798520400, 1798606800, 1798682698], // Dec 29, Dec 30, Dec 30 21:04 live stub
        opens:  [7483, 7450, 0],
        highs:  [7488, 7472, 0],
        lows:   [7438, 7359, 0],
        closes: [7455, 7391.5, 7381.25],
        volumes: [878963, 878963, 0],
      });
      const parsed = parseChartPayload(raw, { symbol: "ES=F", interval: "1d", nowSec: 1798682700 });
      t.eq("Issue 1: trailing CME futures 1d bar with o=h=l=0 is dropped without fabricating OHLC",
        parsed.bars.length, 2);
      t.ok("Issue 1: every emitted bar has strictly positive OHLC",
        parsed.bars.every(b => b.o > 0 && b.h > 0 && b.l > 0 && b.c > 0 && b.h >= b.l));
      t.eq("Issue 1: dropping trailing zero bar restores accurate penultimate previousClose (7455)",
        parsed.quote.previousClose, 7455);
    }
    {
      const raw = yahooPayload({
        symbol: "TSM",
        timestamps: [1797940800, 1797944400, 1797948000, 1797951600, 1797955200, 1797958800],
        opens:  [190, null, 0,   -5,  193, 194],
        highs:  [192, null, 195, 195, 191, 193], // bar 4: h < l; bar 5: h < o
        lows:   [189, null, 0,   -10, 192, 190],
        closes: [191, null, 194, 194, 192, 192],
        volumes: [1000, null, 0, 500, 100, -5],
      });
      const parsed = parseChartPayload(raw, { symbol: "TSM", interval: "1h", nowSec: 1797959000 });
      t.eq("null, zero, negative, and inverted OHLC bars are all dropped", parsed.bars.length, 1);
      t.eq("only the structurally valid bar survives", parsed.bars[0].c, 191);
    }

    // H1: pre, post, and closed extended-hours quotes use fulldayChange/fulldayChangePercent (or fulldayPrice - regularPrice)
    // while regularChange/regularChangePct stay anchored to regularPrice - previousClose
    {
      const preRaw = yahooPayload({
        symbol: "TSM",
        previousClose: 195,
        regularMarketPrice: 196,
        fulldayPrice: 199,
        fulldayChange: 3,
        fulldayChangePercent: 1.5306,
        hasPrePostMarketData: true,
        regularMarketTime: 1797940000,
      });
      const pre = parseChartPayload(preRaw, { symbol: "TSM", interval: "1h", nowSec: 1797940000 }).quote;
      t.eq("H1 pre-market: state, price, change, changePct use extended-hours deltas",
        [pre.state, pre.price, pre.change, pre.changePct], ["pre", 199, 3, 1.5306]);
      t.eq("H1 pre-market: regularChange/regularChangePct remain regularPrice - previousClose",
        [pre.regularPrice, pre.regularChange, pre.regularChangePct], [196, 1, 0.5128]);

      const postRaw = yahooPayload({
        symbol: "SOXX",
        previousClose: 230,
        regularMarketPrice: 228,
        fulldayPrice: 226.5,
        fulldayChange: -1.5,
        fulldayChangePercent: -0.6579,
        hasPrePostMarketData: true,
        regularMarketTime: 1797980000,
      });
      const post = parseChartPayload(postRaw, { symbol: "SOXX", interval: "1h", nowSec: 1797980000 }).quote;
      t.eq("H1 post-market: state, price, change, changePct use extended-hours deltas",
        [post.state, post.price, post.change, post.changePct], ["post", 226.5, -1.5, -0.6579]);
      t.eq("H1 post-market: regularChange/regularChangePct remain regularPrice - previousClose",
        [post.regularPrice, post.regularChange, post.regularChangePct], [228, -2, -0.8696]);

      const overnightRaw = yahooPayload({
        symbol: "TSM",
        previousClose: 195,
        regularMarketPrice: 200,
        fulldayPrice: 202,
        hasPrePostMarketData: true,
        regularMarketTime: 1797973200, // Tue 16:00 EST
      });
      const overnight = parseChartPayload(overnightRaw, { symbol: "TSM", interval: "1h", nowSec: 1797995000 }).quote;
      t.eq("H1 overnight fallback: Tue 22:03 EST with extended fulldayPrice is overnight and falls back to fulldayPrice - regularPrice",
        [overnight.state, overnight.price, overnight.change, overnight.changePct], ["overnight", 202, 2, 1]);
      t.eq("H1 overnight fallback: regularChange/regularChangePct remain regularPrice - previousClose",
        [overnight.regularPrice, overnight.regularChange, overnight.regularChangePct], [200, 5, 2.5641]);

      const overnightLiveRaw = yahooPayload({
        symbol: "TSM",
        previousClose: 342.59,
        regularMarketPrice: 341.38,
        fulldayPrice: 346.57,
        fulldayChange: 3.98,
        fulldayChangePercent: 1.162,
        hasPrePostMarketData: true,
        regularMarketTime: 1797973200,
        timestamps: [1797973200, 1797987587], // post-market ended 19:59:47 EST
        opens:  [341.38, 341.03],
        highs:  [341.5,  341.03],
        lows:   [341.0,  341.03],
        closes: [341.17, 341.03],
        volumes: [0, 0],
      });
      const overnightLive = parseChartPayload(overnightLiveRaw, { symbol: "TSM", interval: "5m", nowSec: 1797995000 }).quote;
      t.eq("overnight 5m/1d quote uses live fulldayPrice/fulldayChange/fulldayChangePercent and advances time to latest bar",
        [overnightLive.state, overnightLive.price, overnightLive.change, overnightLive.changePct, overnightLive.time],
        ["overnight", 346.57, 3.98, 1.162, 1797987587]);

      const closedRaw = yahooPayload({
        symbol: "TSM",
        previousClose: 195,
        regularMarketPrice: 200,
        fulldayPrice: 202,
        hasPrePostMarketData: true,
        regularMarketTime: 1797973200,
      });
      const satNoon = 1798304400; // Sat 12:00 EST
      const closed = parseChartPayload(closedRaw, { symbol: "TSM", interval: "1h", nowSec: satNoon }).quote;
      t.eq("H1 closed fallback: weekend stays closed and falls back to fulldayPrice - regularPrice when fulldayChange* absent",
        [closed.state, closed.price, closed.change, closed.changePct], ["closed", 202, 2, 1]);
      t.eq("H1 closed fallback: regularChange/regularChangePct remain regularPrice - previousClose",
        [closed.regularPrice, closed.regularChange, closed.regularChangePct], [200, 5, 2.5641]);
    }

    // H2: 1d with null close on active session bar & previousClose fallback when last bar is prior session
    {
      const activeBarRaw = yahooPayload({
        symbol: "SOXX",
        regularMarketPrice: 231.5,
        previousClose: 229,
        regularMarketTime: 1797955000, // 2026-12-22
        timestamps: [1797777000, 1797863400, 1797949800], // 12-20, 12-21, 12-22
        opens:  [227, 228, 229],
        highs:  [229, 230, 230],
        lows:   [226, 227, 228],
        closes: [228, 229, null],
        volumes: [10000, 12000, 15000],
      });
      const pActive = parseChartPayload(activeBarRaw, { symbol: "SOXX", interval: "1d", nowSec: 1797955000 });
      t.eq("H2(a): 1d retains active session bar with null close using regularMarketPrice & clamps h/l",
        [pActive.bars.length, pActive.bars[2].c, pActive.bars[2].h, pActive.bars[2].l],
        [3, 231.5, 231.5, 228]);

      const priorBarRaw = yahooPayload({
        symbol: "SOXX",
        regularMarketPrice: 232,
        previousClose: null,
        chartPreviousClose: 200,
        regularMarketTime: 1797955000, // 2026-12-22
        timestamps: [1797777000, 1797863400], // 12-20, 12-21 (prior session)
        opens:  [227, 229],
        highs:  [229, 231],
        lows:   [226, 228],
        closes: [228, 230],
        volumes: [10000, 12000],
      });
      const pPrior = parseChartPayload(priorBarRaw, { symbol: "SOXX", interval: "1d", nowSec: 1797955000 });
      t.eq("H2(b): 1d picks bars[last].c when meta.previousClose is null and last bar is prior session",
        [pPrior.quote.previousClose, pPrior.quote.change], [230, 2]);
    }

    // ── HTTP handler: validation, quotes, bars, failover & partial errors ─
    const call = (pathAndQuery, { method = "GET", fetchImpl, nowSec = 1797955000 } = {}) =>
      handleUsMarket(
        { request: new Request(`${ORIGIN}${pathAndQuery}`, { method }) },
        { fetchImpl, nowSec, skipCache: true }
      );

    t.eq("rejects POST with 405", (await call("/api/us-market", { method: "POST" })).status, 405);
    t.eq("rejects unsupported symbol with 400", (await call("/api/us-market?symbol=AAPL&interval=1d")).status, 400);
    t.eq("rejects unsupported interval with 400", (await call("/api/us-market?symbol=ES%3DF&interval=5m")).status, 400);

    // Quotes endpoint with 1 partial failure and query1 -> query2 failover
    {
      const calls = [];
      const fetchImpl = async url => {
        calls.push(url);
        if (url.includes("TSM")) return mockRes({ error: "boom" }, 500);
        if (url.includes("query1") && url.includes("ES%3DF")) return mockRes({ error: "rate limited" }, 429);
        const sym = decodeURIComponent(url.split("/chart/")[1].split("?")[0]);
        return mockRes(yahooPayload({
          symbol: sym,
          isCMEFuture: sym.endsWith("=F"),
          instrumentType: sym.endsWith("=F") ? "FUTURE" : "ETF",
          regularMarketPrice: sym === "ES=F" ? 6042.5 : sym === "NQ=F" ? 21580 : 228.4,
          previousClose: sym === "ES=F" ? 6018.25 : sym === "NQ=F" ? 21411.75 : 230.35,
        }));
      };
      const res = await call("/api/us-market", { fetchImpl });
      t.eq("quotes succeeds with 200 even when one symbol fails", res.status, 200);
      t.ok("quotes sets edge cache header",
        (res.headers.get("Cache-Control") || "").includes("s-maxage=10"),
        res.headers.get("Cache-Control"));
      const body = await res.json();
      t.eq("returns all 4 allowlisted quotes in order", body.quotes.map(q => q.symbol), ["ES=F", "NQ=F", "SOXX", "TSM"]);
      t.ok("failed over to query2 for ES=F", calls.some(u => u.includes("query2") && u.includes("ES%3DF")));
      t.eq("ES=F recovered via failover", body.quotes[0].price, 6042.5);
      t.ok("failed symbol reports error with null price (no fake data)",
        body.quotes[3].error === true && body.quotes[3].price === null);
    }

    // Intraday 5m/1d sparkline: single Yahoo fetch per symbol, regular session filtering,
    // mid-session sparkProgress, closed sparkProgress=1, futures 23H, chartPreviousClose 5m fallback & downsampling
    {
      // 1) 5m/1d allows chartPreviousClose fallback when meta.previousClose is null; 1h still refuses it
      const p5m = parseChartPayload(yahooPayload({
        symbol: "SOXX", regularMarketPrice: 232, previousClose: null, chartPreviousClose: 230,
      }), { symbol: "SOXX", interval: "5m", nowSec: 1797955000 });
      const p1h = parseChartPayload(yahooPayload({
        symbol: "SOXX", regularMarketPrice: 232, previousClose: null, chartPreviousClose: 230,
      }), { symbol: "SOXX", interval: "1h", nowSec: 1797955000 });
      t.eq("5m/1d falls back to chartPreviousClose when meta.previousClose is null, while 1h keeps null",
        [p5m.quote.previousClose, p5m.quote.change, p1h.quote.previousClose],
        [230, 2, null]);

      // 2) Equity regular session: filters out pre/post bars, computes mid-session sparkProgress < 1, sets sparkRef
      const regStart = 1797949800, regEnd = 1797973200; // 6.5h regular window (23400s)
      const eqMeta = {
        isCMEFuture: false,
        instrumentType: "ETF",
        currentTradingPeriod: {
          pre:     { start: 1797930000, end: regStart },
          regular: { start: regStart, end: regEnd },
          post:    { start: regEnd, end: 1797987600 },
        },
      };
      const eqBars = [
        { t: regStart - 600, c: 225 },              // pre-market (excluded once regular has >= 2 bars)
        { t: regStart,       c: 228 },
        { t: regStart + 5850, c: 229.5 },           // 25% of session
        { t: regStart + 11700, c: 231 },            // 50% of session
      ];
      const midReg = intradaySparkOf(eqBars, eqMeta, {
        price: 231.5, previousClose: 227, regularPrice: 231.5, state: "regular", kind: "etf",
      });
      t.eq("intradaySparkOf filters regular bars, appends live price, sets sparkRef & 0.5 sparkProgress",
        [midReg.spark, midReg.sparkRef, midReg.sparkProgress],
        [[228, 229.5, 231, 231.5], 227, 0.5]);

      // Very early regular session clamps sparkProgress to floor 0.08
      const earlyReg = intradaySparkOf(
        [{ t: regStart, c: 228 }, { t: regStart + 300, c: 228.5 }],
        eqMeta,
        { price: 228.5, previousClose: 227, state: "regular", kind: "etf" }
      );
      t.eq("intradaySparkOf clamps early mid-session sparkProgress to >= 0.08", earlyReg.sparkProgress, 0.08);

      // Closed / post-market / overnight set sparkProgress = 1, and post/overnight include post bars + live price
      const eqBarsWithPost = [
        ...eqBars,
        { t: regEnd + 1800, c: 230.2 }, // post-market bar
        { t: regEnd + 3600, c: 0 },     // corrupt zero close (must be ignored)
      ];
      const closedEq = intradaySparkOf(eqBarsWithPost, eqMeta, {
        price: 232, regularPrice: 231, previousClose: 227, state: "closed", kind: "etf",
      });
      const postEq = intradaySparkOf(eqBarsWithPost, eqMeta, {
        price: 232, regularPrice: 231, previousClose: 227, state: "post", kind: "etf",
      });
      const overnightEq = intradaySparkOf(eqBarsWithPost, eqMeta, {
        price: 234.5, regularPrice: 231, previousClose: 227, state: "overnight", kind: "etf",
      });
      t.eq("intradaySparkOf sets sparkProgress=1 when closed, post-market, or overnight",
        [closedEq.sparkProgress, postEq.sparkProgress, overnightEq.sparkProgress], [1, 1, 1]);
      t.eq("intradaySparkOf includes post-market bars and appends live price in post & overnight (ignoring zero closes)",
        [postEq.spark, overnightEq.spark],
        [[228, 229.5, 231, 230.2, 232], [228, 229.5, 231, 230.2, 234.5]]);

      // Pre-market fallback (fewer than 2 regular bars -> uses all 1d bars)
      const preOnly = intradaySparkOf(
        [{ t: regStart - 1200, c: 224 }, { t: regStart - 600, c: 225.5 }],
        eqMeta,
        { price: 226, previousClose: 227, state: "pre", kind: "etf" }
      );
      t.eq("intradaySparkOf uses pre-market bars when regular session has not started",
        [preOnly.spark, preOnly.sparkProgress], [[224, 225.5, 226], 1]);

      // Futures 23H bars from 1mo payload: filters to current ctp.regular session and computes mid-session progress
      const futStart = 1797915600, futEnd = 1798002000;
      const futMeta2 = {
        isCMEFuture: true,
        instrumentType: "FUTURE",
        currentTradingPeriod: { regular: { start: futStart, end: futEnd } },
      };
      const futBars = [
        { t: futStart - 86400 * 5, c: 5900 }, // prior week (excluded)
        { t: futStart - 300, c: 6010 },       // prior session (excluded when current session has >= 2 bars)
        { t: futStart + 21600, c: 6025 },
        { t: futStart + 43200, c: 6040 },     // 50% of 24h futures window
      ];
      const futLive = intradaySparkOf(futBars, futMeta2, {
        price: 6042.5, previousClose: 6018.25, state: "futures", kind: "future",
      });
      t.eq("intradaySparkOf filters 1mo futures bars to current session and computes mid-session progress",
        [futLive.spark, futLive.sparkRef, futLive.sparkProgress],
        [[6025, 6040, 6042.5], 6018.25, 0.5]);

      // Futures rollover fallback: when current ctp.regular has < 2 bars, slices to latest 24h (never full month) & sparkProgress=1
      const futRolloverBars = [
        { t: futStart - 86400 * 3, c: 5950 }, // 3 days ago (excluded)
        { t: futStart - 7200, c: 6010 },
        { t: futStart - 3600, c: 6020 },
        { t: futStart + 300, c: 6022 },       // only 1 bar in new session
      ];
      const futRollover = intradaySparkOf(futRolloverBars, futMeta2, {
        price: 6022, previousClose: 6018.25, state: "futures", kind: "future",
      });
      t.eq("intradaySparkOf futures rollover falls back to latest 24h window with sparkProgress=1",
        [futRollover.spark, futRollover.sparkProgress],
        [[6010, 6020, 6022], 1]);

      // Downsampling > 60 points preserves exact length 60 and exact first & last values
      const manyBars = Array.from({ length: 120 }, (_, i) => ({ t: regStart + i * 180, c: 100 + i }));
      const ds = intradaySparkOf(manyBars, eqMeta, {
        price: 219, previousClose: 99, state: "closed", kind: "etf",
      });
      t.eq("intradaySparkOf downsamples > 60 points to 60 preserving exact first & last points",
        [ds.spark.length, ds.spark[0], ds.spark[59]], [60, 100, 219]);

      // Fewer than 2 points -> spark is null
      const tooFew = intradaySparkOf([{ t: regStart, c: 100 }], eqMeta, {
        price: 100, previousClose: 99, state: "regular", kind: "etf",
      });
      t.eq("intradaySparkOf returns null spark when fewer than 2 points exist", tooFew.spark, null);

      // End-to-end /api/us-market fetches ONE 5m/1d URL per symbol (4 total, no interval=1d) & attaches spark/sparkRef/sparkProgress
      const seenUrls = [];
      const res = await call("/api/us-market", {
        nowSec: regStart + 11700,
        fetchImpl: async url => {
          seenUrls.push(url);
          const sym = decodeURIComponent(url.split("/chart/")[1].split("?")[0]);
          const isFut = sym.endsWith("=F");
          return mockRes(yahooPayload({
            symbol: sym,
            isCMEFuture: isFut,
            instrumentType: isFut ? "FUTURE" : "ETF",
            regularMarketPrice: 231.5,
            previousClose: 227,
            regularMarketTime: regStart + 11700,
            currentTradingPeriod: eqMeta.currentTradingPeriod,
            timestamps: eqBars.map(b => b.t),
            opens: eqBars.map(b => b.c),
            highs: eqBars.map(b => b.c),
            lows: eqBars.map(b => b.c),
            closes: eqBars.map(b => b.c),
            volumes: [100, 200, 300, 400],
          }));
        },
      });
      const body = await res.json();
      const futUrls = seenUrls.filter(u => u.includes("ES%3DF") || u.includes("NQ%3DF"));
      const eqUrls = seenUrls.filter(u => u.includes("SOXX") || u.includes("TSM"));
      t.eq("/api/us-market fetches 15m/1mo for CME futures and 5m/1d for equities (4 total, zero interval=1d calls)",
        [seenUrls.length,
         futUrls.length === 2 && futUrls.every(u => u.includes("interval=15m&range=1mo&includePrePost=true")),
         eqUrls.length === 2 && eqUrls.every(u => u.includes("interval=5m&range=1d&includePrePost=true")),
         seenUrls.some(u => u.includes("interval=1d"))],
        [4, true, true, false]);
      t.eq("/api/us-market attaches intraday spark, sparkRef and sparkProgress on quotes",
        [body.quotes[2].spark, body.quotes[2].sparkRef, body.quotes[2].sparkProgress],
        [[228, 229.5, 231, 231.5], 227, 0.5]);
    }

    // All symbols failing returns 502
    {
      const res = await call("/api/us-market", { fetchImpl: async () => mockRes({}, 503) });
      t.eq("returns 502 when all upstream quotes fail", res.status, 502);
    }

    // Bars endpoint: 1d and 1h
    {
      const seen = [];
      const fetchImpl = async url => {
        seen.push(url);
        return mockRes(yahooPayload({
          symbol: "SOXX",
          regularMarketPrice: 228.4,
          previousClose: 230.35,
          timestamps: [1797777000, 1797863400, 1797949800],
          opens:  [231, 230, 229],
          highs:  [233, 232, 230],
          lows:   [229, 228, 227],
          closes: [230, 230.35, 228.4],
          volumes: [10000, 12000, 15000],
        }));
      };
      const r1d = await call("/api/us-market?symbol=SOXX&interval=1d", { fetchImpl });
      t.eq("1d bars returns 200", r1d.status, 200);
      t.ok("1d bars uses 1y range and 120s s-maxage",
        seen[0].includes("interval=1d&range=1y&includePrePost=false") &&
        (r1d.headers.get("Cache-Control") || "").includes("s-maxage=120"));
      const b1d = await r1d.json();
      t.eq("1d response carries symbol, interval, quote and 3 bars",
        [b1d.symbol, b1d.interval, b1d.bars.length, b1d.quote.price], ["SOXX", "1d", 3, 228.4]);

      const r1h = await call("/api/us-market?symbol=SOXX&interval=1h", { fetchImpl });
      t.eq("1h bars returns 200", r1h.status, 200);
      t.ok("1h bars uses 1mo range with pre/post and 10s s-maxage",
        seen[1].includes("interval=1h&range=1mo&includePrePost=true") &&
        (r1h.headers.get("Cache-Control") || "").includes("s-maxage=10"));
    }

    // L4 / L5: Edge cache hit + canonical key normalization + match/put rejection resilience
    {
      const prevCachesDesc = Object.getOwnPropertyDescriptor(globalThis, "caches");
      const restoreCaches = () => {
        if (prevCachesDesc) Object.defineProperty(globalThis, "caches", prevCachesDesc);
        else delete globalThis.caches;
      };
      try {
        const store = new Map();
        const matchKeys = [];
        const putKeys = [];
        Object.defineProperty(globalThis, "caches", {
          configurable: true,
          value: {
            default: {
              async match(req) {
                matchKeys.push(req.url);
                const hit = store.get(req.url);
                return hit ? hit.clone() : undefined;
              },
              async put(req, res) {
                putKeys.push(req.url);
                store.set(req.url, res.clone());
              },
            },
          },
        });

        let fetches = 0;
        const fetchImpl = async () => {
          fetches++;
          return mockRes(yahooPayload({
            symbol: "SOXX",
            regularMarketPrice: 228.4,
            previousClose: 230.35,
            timestamps: [1797777000, 1797863400, 1797949800],
            opens:  [231, 230, 229],
            highs:  [233, 232, 230],
            lows:   [229, 228, 227],
            closes: [230, 230.35, 228.4],
            volumes: [10000, 12000, 15000],
          }));
        };
        const rMiss = await handleUsMarket(
          { request: new Request(`${ORIGIN}/api/us-market?symbol=SOXX&interval=1d&utm=ignored`) },
          { fetchImpl, nowSec: 1797955000 }
        );
        const rHit = await handleUsMarket(
          { request: new Request(`${ORIGIN}/api/us-market?interval=1d&symbol=SOXX&cb=999`) },
          { fetchImpl, nowSec: 1797955000 }
        );
        t.eq("L4/L5 cache: canonical key strips extra params & reorders to same key for cache hit",
          [rMiss.status, rHit.status, fetches, putKeys[0], matchKeys[1]],
          [200, 200, 1, `${ORIGIN}/api/us-market?symbol=SOXX&interval=1d`, `${ORIGIN}/api/us-market?symbol=SOXX&interval=1d`]);
        const bHit = await rHit.json();
        t.eq("L4/L5 cache hit returns cached payload", [bHit.symbol, bHit.quote.price], ["SOXX", 228.4]);

        // Non-200 responses (400 / 502) must NOT be written into caches.default
        const putsBeforeErr = putKeys.length;
        const r400 = await handleUsMarket(
          { request: new Request(`${ORIGIN}/api/us-market?symbol=AAPL&interval=1d`) },
          { fetchImpl, nowSec: 1797955000 }
        );
        const r502 = await handleUsMarket(
          { request: new Request(`${ORIGIN}/api/us-market?symbol=TSM&interval=1h`) },
          { fetchImpl: async () => mockRes({}, 503), nowSec: 1797955000 }
        );
        t.eq("400 and 502 responses are never cached in caches.default",
          [r400.status, r502.status, putKeys.length], [400, 502, putsBeforeErr]);

        // Rejection on cache.match and cache.put must not fail the HTTP 200 response
        Object.defineProperty(globalThis, "caches", {
          configurable: true,
          value: {
            default: {
              async match() { throw new Error("cache read failed"); },
              async put() { throw new Error("cache write failed"); },
            },
          },
        });
        const waitTasks = [];
        const rNoWait = await handleUsMarket(
          { request: new Request(`${ORIGIN}/api/us-market?symbol=SOXX&interval=1d`) },
          { fetchImpl, nowSec: 1797955000 }
        );
        const rWait = await handleUsMarket(
          { request: new Request(`${ORIGIN}/api/us-market?symbol=SOXX&interval=1d`), waitUntil: p => waitTasks.push(p) },
          { fetchImpl, nowSec: 1797955000 }
        );
        await Promise.allSettled(waitTasks);
        t.eq("L4/L5 cache match/put rejection still returns HTTP 200", [rNoWait.status, rWait.status], [200, 200]);
      } finally {
        restoreCaches();
      }
    }

    // ── Cloudflare Pages Function entrypoint wrapper ─────────────────────
    {
      const fn = await import(pathToFileURL(path.join(__dirname, "..", "..", "functions", "api", "us-market.js")).href);
      const rPost = await fn.onRequest({ request: new Request(`${ORIGIN}/api/us-market`, { method: "POST" }) });
      const rBad = await fn.onRequest({ request: new Request(`${ORIGIN}/api/us-market?symbol=BAD&interval=1d`) });
      t.eq("functions/api/us-market.js forwards onRequest to handleUsMarket",
        [rPost.status, rBad.status], [405, 400]);
    }

    // ── Frontend web/js/us-market.js polling lifecycle, cache-hit reset & recovery ─
    let jsdomMod = null;
    try { jsdomMod = require("jsdom"); } catch { jsdomMod = null; }
    if (jsdomMod) {
      const { JSDOM, VirtualConsole } = jsdomMod;
      const WEB = path.join(__dirname, "..", "..", "web");
      const commonJs = fs.readFileSync(path.join(WEB, "js", "common.js"), "utf8");
      const usMarketJs = fs.readFileSync(path.join(WEB, "js", "us-market.js"), "utf8");
      const shellHtml = `<!doctype html><html><head><title>US</title></head><body>
        <section id="us-market" hidden>
          <span id="us-meta"></span>
          <button id="btn-us-refresh" type="button">refresh</button>
          <div id="t-us"></div>
          <div id="us-chart-panel" hidden>
            <div id="us-chart-title"></div>
            <div id="us-chart-quote"></div>
            <div id="seg-us-tf">
              <button type="button" data-v="1d" aria-pressed="true">1D</button>
              <button type="button" data-v="1h" aria-pressed="false">1H</button>
            </div>
            <button id="btn-us-close" type="button">close</button>
            <div id="us-chart-status" hidden></div>
            <div id="us-chart"></div>
          </div>
        </section>
        <script>${commonJs}</script>
        <script>${usMarketJs}</script>
      </body></html>`;

      const mkQuotes = (st, esPrice = 6042.5) => ({
        fetchedAt: "2026-12-26T12:00:00.000Z",
        quotes: [
          { symbol: "ES=F", name: "標普 500 期指", short: "S&P 500", kind: "future", currency: "USD",
            price: esPrice, previousClose: 6018.25, change: +(esPrice - 6018.25).toFixed(2),
            changePct: 0.4, time: 1798232400, state: st },
          { symbol: "NQ=F", name: "那斯達克 100 期指", short: "Nasdaq 100", kind: "future", currency: "USD",
            price: 21580, previousClose: 21411.75, change: 168.25, changePct: 0.78, time: 1798232400, state: st },
          { symbol: "SOXX", name: "費半 ETF", short: "SOXX", kind: "etf", currency: "USD",
            price: 228.4, previousClose: 231, change: -2.6, changePct: -1.12, time: 1798232400, state: st },
          { symbol: "TSM", name: "台積電 ADR", short: "TSM ADR", kind: "adr", currency: "USD",
            price: 198.6, previousClose: 194.2, change: 4.4, changePct: 2.26, time: 1798232400, state: st }
        ]
      });
      const mkBars = (sym, tf, p) => ({
        symbol: sym, interval: tf, fetchedAt: "2026-12-26T12:00:05.000Z",
        quote: mkQuotes("futures", p).quotes[0],
        bars: [{ t: 1797950000, o: p, h: p + 1, l: p - 1, c: p, v: 100 }]
      });

      const vc = new VirtualConsole();
      const errors = [];
      vc.on("jsdomError", e => errors.push(e.message));
      vc.on("error", (...a) => errors.push(a.join(" ")));

      let hiddenFlag = false;
      let activeIntervalFn = null;
      let activeIntervalMs = 0;
      let mode = "fail502";
      let quoteFetches = 0;
      let chart1hFetches = 0;
      let pendingChart = null;
      const dom = new JSDOM(shellHtml, {
        runScripts: "dangerously",
        pretendToBeVisual: true,
        virtualConsole: vc,
        url: "http://localhost/index.html",
        beforeParse(win) {
          Object.defineProperty(win.document, "hidden", { configurable: true, get: () => hiddenFlag });
          const origSetInterval = win.setInterval.bind(win);
          const origClearInterval = win.clearInterval.bind(win);
          let nextId = 810000;
          win.setInterval = (fn, ms, ...args) => {
            if (ms === 15000 || ms === 30000 || ms === 300000) {
              activeIntervalFn = fn;
              activeIntervalMs = ms;
              return ++nextId;
            }
            return origSetInterval(fn, ms, ...args);
          };
          win.clearInterval = id => {
            if (id > 810000) { activeIntervalFn = null; activeIntervalMs = 0; return; }
            return origClearInterval(id);
          };
          win.fetch = url => {
            const u = new URL(String(url), "http://localhost");
            if (u.pathname !== "/api/us-market") return Promise.resolve({ ok: false, status: 404, json: async () => ({}) });
            const sym = u.searchParams.get("symbol");
            const tf = u.searchParams.get("interval");
            if (!sym) {
              quoteFetches++;
              if (mode === "fail502") return Promise.resolve({ ok: false, status: 502, json: async () => ({ error: "upstream" }) });
              if (mode === "closed") return Promise.resolve({ ok: true, status: 200, json: async () => mkQuotes("closed", 6040) });
              return Promise.resolve({ ok: true, status: 200, json: async () => mkQuotes("futures", 6060) });
            }
            if (tf === "1h") chart1hFetches++;
            if (mode === "hangChart") {
              return new Promise(resolve => { pendingChart = resolve; });
            }
            return Promise.resolve({ ok: true, status: 200, json: async () => mkBars(sym, tf, 6060) });
          };
        }
      });
      const { window } = dom, doc = window.document;
      try {
        await sleep(50);
        t.eq("[frontend] initial 502 hides section and schedules 30s retry interval",
          [doc.getElementById("us-market").hidden, activeIntervalMs], [true, 30000]);

        // Retry recovers with all 4 symbols closed -> reveals section and throttles to 5m (300000ms)
        mode = "closed";
        activeIntervalFn();
        await sleep(50);
        t.eq("[frontend] all-closed quotes reveal section and switch to 5m CLOSED_REFRESH_MS",
          [doc.getElementById("us-market").hidden, activeIntervalMs], [false, 300000]);

        // visibilitychange(hidden) clears interval; visibilitychange(visible) re-checks and upgrades to 15s when open
        hiddenFlag = true;
        doc.dispatchEvent(new window.Event("visibilitychange"));
        t.eq("[frontend] visibilitychange(hidden) clears polling interval", activeIntervalMs, 0);

        const qBeforeVis = quoteFetches;
        mode = "open";
        hiddenFlag = false;
        doc.dispatchEvent(new window.Event("visibilitychange"));
        await sleep(50);
        t.eq("[frontend] visibilitychange(visible) re-checks quotes and upgrades to 15s REFRESH_MS",
          [quoteFetches, activeIntervalMs], [qBeforeVis + 1, 15000]);

        // Prime cache for ES=F:1h, then start a hung NQ=F:1h fetch, then switch back to cached ES=F:1h
        // Verify cache-hit branch resets chartInFlight so subsequent 15s tick still polls 1h chart
        doc.querySelector("#t-us button[data-symbol='ES=F']").click();
        await sleep(30);
        doc.querySelector("#seg-us-tf button[data-v='1h']").click();
        await sleep(30);

        mode = "hangChart";
        doc.querySelector("#t-us button[data-symbol='NQ=F']").click();
        await sleep(20);
        // Switch back to ES=F (cache hit!) while NQ=F:1h is still in flight
        doc.querySelector("#t-us button[data-symbol='ES=F']").click();
        await sleep(20);

        const cBeforeTick = chart1hFetches;
        activeIntervalFn();
        await sleep(20);
        t.eq("[frontend] cache-hit return resets chartInFlight so next 1h poll fires",
          chart1hFetches, cBeforeTick + 1);

        // Another tick while that 1h poll is still in flight must NOT pile up a duplicate 1h fetch
        activeIntervalFn();
        await sleep(20);
        t.eq("[frontend] chartInFlight guard blocks overlapping 1h poll while previous is pending",
          chart1hFetches, cBeforeTick + 1);

        if (pendingChart) pendingChart({ ok: true, status: 200, json: async () => mkBars("ES=F", "1h", 6065) });
        await sleep(30);
        t.eq("[frontend] us-market polling lifecycle zero errors", errors, []);
      } finally {
        window.close();
      }
    }
  },
};
