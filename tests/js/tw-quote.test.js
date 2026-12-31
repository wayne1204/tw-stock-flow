/**
 * Unit tests for server/tw-quote.mjs (live price-only proxy for TAIEX, TPEx,
 * and individual Taiwan stocks).
 */
"use strict";

const path = require("path");
const { pathToFileURL } = require("url");

function makeYahooPayload({ symbol, price, prevClose, marketTime, regStart, regEnd, open, high, low, volume, quote }) {
  const meta = {
    symbol,
    regularMarketPrice: price,
    chartPreviousClose: prevClose,
    regularMarketTime: marketTime,
    currentTradingPeriod: {
      regular: { start: regStart, end: regEnd },
    },
  };
  if (open !== undefined) meta.regularMarketOpen = open;
  if (high !== undefined) meta.regularMarketDayHigh = high;
  if (low !== undefined) meta.regularMarketDayLow = low;
  if (volume !== undefined) meta.regularMarketVolume = volume;
  return {
    chart: {
      result: [{
        meta,
        timestamp: [marketTime],
        indicators: { quote: [quote || { close: [price] }] },
      }],
      error: null,
    },
  };
}

module.exports = {
  name: "tw-quote — live price proxy for TAIEX, TPEx, and individual stocks",

  async run(t) {
    const mod = await import(pathToFileURL(path.resolve(__dirname, "../../server/tw-quote.mjs")).href);
    const { CODE_RE, yahooSymbolFor, parseTwQuotePayload, isTwMarketHours,
      parseMisItem, parseMisIndexItem, parseTopStocksFromIndexJs, parseOrdinaryStocksFromIndexJs, handleTwQuote } = mod;

    // 1. Symbol mapping & code validation
    t.ok("CODE_RE accepts 2330, 0050, 2881A",
      CODE_RE.test("2330") && CODE_RE.test("0050") && CODE_RE.test("2881A"));
    t.ok("CODE_RE rejects invalid codes",
      !CODE_RE.test("") && !CODE_RE.test("123") && !CODE_RE.test("../2330") && !CODE_RE.test("TSM"));
    t.eq("yahooSymbolFor maps TWSE to .TW", yahooSymbolFor("2330", "TWSE"), "2330.TW");
    t.eq("yahooSymbolFor maps TPEx to .TWO", yahooSymbolFor("6488", "TPEx"), "6488.TWO");
    t.eq("yahooSymbolFor normalizes lowercase", yahooSymbolFor("2881a", "twse"), "2881A.TW");

    // 2. Payload parsing (regular vs closed)
    // 2026-12-29 10:30:00+08:00 = 2026-12-29 02:30:00 UTC = 1798511400
    const tLive = 1798511400;
    const regStart = tLive - 5400; // 09:00 Taipei
    const regEnd = tLive + 10800;  // 13:30 Taipei
    const livePayload = makeYahooPayload({
      symbol: "2330.TW", price: 1125, prevClose: 1100, marketTime: tLive, regStart, regEnd,
      open: 1105, high: 1130, low: 1102, volume: 25432600,
      quote: { open: [null, 1108, 1110], high: [1120, 1128], low: [1106, 1105], close: [1125], volume: [1000000, 2000000] },
    });
    const parsedLive = parseTwQuotePayload(livePayload, { symbol: "2330.TW", nowSec: tLive });
    t.eq("parseTwQuotePayload extracts price, change, changePct",
      [parsedLive.price, parsedLive.prevClose, parsedLive.change, parsedLive.changePct],
      [1125, 1100, 25, 2.27]);
    t.eq("parseTwQuotePayload extracts stock open, high, low, volumeLots (shares/1000 -> lots)",
      [parsedLive.open, parsedLive.high, parsedLive.low, parsedLive.volumeLots],
      [1108, 1130, 1102, 25433]);
    t.eq("parseTwQuotePayload detects regular trading state", parsedLive.state, "regular");
    t.eq("parseTwQuotePayload formats Taipei date and HH:MM",
      [parsedLive.date, parsedLive.timeText], ["2026-12-29", "10:30"]);

    // OHLC fallbacks, clamping against price/open, and index volumeLots: null
    const indexOhlc = parseTwQuotePayload(makeYahooPayload({
      symbol: "^TWII", price: 23500, prevClose: 23300, marketTime: tLive, regStart, regEnd,
      open: 23320, high: 23480, low: 23350, volume: 999999999,
      quote: { close: [23500] },
    }), { symbol: "^TWII", nowSec: tLive });
    t.eq("parseTwQuotePayload clamps high/low against price & open and sets index volumeLots to null",
      [indexOhlc.open, indexOhlc.high, indexOhlc.low, indexOhlc.volumeLots],
      [23320, 23500, 23320, null]);

    const qSeriesFallback = parseTwQuotePayload(makeYahooPayload({
      symbol: "2317.TW", price: 205, prevClose: 200, marketTime: tLive, regStart, regEnd,
      quote: { open: [0, 201], high: [204, 207], low: [200.5, 202], close: [205], volume: [450000, 1050000] },
    }), { symbol: "2317.TW", nowSec: tLive });
    t.eq("parseTwQuotePayload falls back to indicators.quote[0] for OHLC and summed volumeLots",
      [qSeriesFallback.open, qSeriesFallback.high, qSeriesFallback.low, qSeriesFallback.volumeLots],
      [201, 207, 200.5, 1500]);

    const zeroVol = parseTwQuotePayload(makeYahooPayload({
      symbol: "2330.TW", price: 1100, prevClose: 1100, marketTime: tLive, regStart, regEnd,
      volume: 0, quote: { close: [1100] },
    }), { symbol: "2330.TW", nowSec: tLive });
    t.eq("parseTwQuotePayload handles missing OHLC gracefully and preserves 0 volumeLots",
      [zeroVol.open, zeroVol.high, zeroVol.low, zeroVol.volumeLots],
      [null, null, null, 0]);

    const missingAllOhlc = parseTwQuotePayload(makeYahooPayload({
      symbol: "2330.TW", price: 1100, prevClose: 1100, marketTime: tLive, regStart, regEnd,
      quote: { close: [1100] },
    }), { symbol: "2330.TW", nowSec: tLive });
    t.eq("parseTwQuotePayload returns null OHLC and volumeLots when absent",
      [missingAllOhlc.open, missingAllOhlc.high, missingAllOhlc.low, missingAllOhlc.volumeLots],
      [null, null, null, null]);

    const parsedClosed = parseTwQuotePayload(livePayload, { symbol: "2330.TW", nowSec: regEnd + 600 });
    t.eq("parseTwQuotePayload detects closed state after regular window", parsedClosed.state, "closed");

    // Multi-day 1d/5d regression: Yahoo ^TWII occasionally returns a stale previousClose
    // (2 trading days old) while the 5d daily bars hold the real prior close.
    const tDec28 = Math.floor(Date.parse("2026-12-28T09:00:00+08:00") / 1000);
    const tDec29 = Math.floor(Date.parse("2026-12-29T09:00:00+08:00") / 1000);
    const tDec30 = Math.floor(Date.parse("2026-12-30T12:57:00+08:00") / 1000);
    const multiDayTaiex = {
      chart: {
        result: [{
          meta: {
            symbol: "^TWII",
            range: "5d",
            regularMarketPrice: 38768.42,
            previousClose: 37870.3,        // stale (Dec 28)
            chartPreviousClose: 37271.13,  // 5 days ago (Dec 23)
            regularMarketTime: tDec30,
            regularMarketDayHigh: 38868.53,
            regularMarketDayLow: 38373.31,
            currentTradingPeriod: { regular: { start: tDec30 - 14220, end: tDec30 + 1980 } },
          },
          timestamp: [tDec28, tDec29, tDec30],
          indicators: {
            quote: [{
              open: [38000, 38100, 38718.55],
              high: [38150, 38800, 38868.53],
              low: [37700, 38050, 38373.31],
              close: [37870.34, 38774.44, 38768.42],
              volume: [0, 0, 0],
            }],
          },
        }],
        error: null,
      },
    };
    const parsedMulti = parseTwQuotePayload(multiDayTaiex, { symbol: "^TWII", nowSec: tDec30 });
    t.eq("multi-day 1d/5d derives prevClose from prior session bar instead of stale meta",
      [parsedMulti.prevClose, parsedMulti.change, parsedMulti.changePct],
      [38774.44, -6.02, -0.02]);
    t.eq("multi-day 1d/5d reads open/high/low strictly from today's bar",
      [parsedMulti.open, parsedMulti.high, parsedMulti.low],
      [38718.55, 38868.53, 38373.31]);

    // Early-morning tick before today's daily bar appears in timestamp:
    // prevClose still resolves to Dec 29, and OHLCV does not leak Dec 29's bar.
    const preBarStock = {
      chart: {
        result: [{
          meta: {
            symbol: "2330.TW",
            range: "5d",
            regularMarketPrice: 2150,
            chartPreviousClose: 2065,
            regularMarketTime: tDec30,
            currentTradingPeriod: { regular: { start: tDec30 - 14220, end: tDec30 + 1980 } },
          },
          timestamp: [tDec28, tDec29],
          indicators: {
            quote: [{
              open: [2110, 2130],
              high: [2125, 2145],
              low: [2105, 2120],
              close: [2120, 2140],
              volume: [20000000, 25000000],
            }],
          },
        }],
        error: null,
      },
    };
    const parsedPreBar = parseTwQuotePayload(preBarStock, { symbol: "2330.TW", nowSec: tDec30 });
    t.eq("multi-day before today's bar uses prior close and does not leak prior OHLCV",
      [parsedPreBar.prevClose, parsedPreBar.change, parsedPreBar.changePct, parsedPreBar.open, parsedPreBar.high, parsedPreBar.low, parsedPreBar.volumeLots],
      [2140, 10, 0.47, null, null, null, null]);

    // Multi-day range with no prior bar and no previousClose must not use chartPreviousClose
    const noPriorMulti = {
      chart: {
        result: [{
          meta: {
            symbol: "9999.TW",
            range: "5d",
            regularMarketPrice: 105,
            chartPreviousClose: 90,
            regularMarketTime: tDec30,
            currentTradingPeriod: { regular: { start: tDec30 - 14220, end: tDec30 + 1980 } },
          },
          timestamp: [tDec30],
          indicators: { quote: [{ open: [100], high: [106], low: [99], close: [105], volume: [500000] }] },
        }],
        error: null,
      },
    };
    const parsedNoPrior = parseTwQuotePayload(noPriorMulti, { symbol: "9999.TW", nowSec: tDec30 });
    t.eq("multi-day range without prior bar does not fall back to chartPreviousClose",
      [parsedNoPrior.prevClose, parsedNoPrior.change, parsedNoPrior.changePct],
      [null, null, null]);

    let threw = false;
    try { parseTwQuotePayload({ chart: { result: [] } }, { symbol: "2330.TW" }); }
    catch { threw = true; }
    t.ok("parseTwQuotePayload throws on empty upstream payload", threw);

    // 3. handleTwQuote endpoints & validation
    const makeCtx = (url, method = "GET") => ({
      request: new Request(url, { method }),
    });

    const r405 = await handleTwQuote(makeCtx("https://tw-stock-flow.pages.dev/api/tw-quote?type=index", "POST"), { cache: null });
    t.eq("POST returns 405", r405.status, 405);

    const r400Missing = await handleTwQuote(makeCtx("https://tw-stock-flow.pages.dev/api/tw-quote"), { cache: null });
    t.eq("missing query returns 400", r400Missing.status, 400);

    const r400BadCode = await handleTwQuote(makeCtx("https://tw-stock-flow.pages.dev/api/tw-quote?code=INVALID"), { cache: null });
    t.eq("invalid code returns 400", r400BadCode.status, 400);

    // Index endpoint
    const fetchedUrls = [];
    const fetchedInits = [];
    const mockFetch = async (url, init) => {
      fetchedUrls.push(String(url));
      fetchedInits.push(init || {});
      if (String(url).includes("%5ETWII")) {
        return new Response(JSON.stringify(makeYahooPayload({
          symbol: "^TWII", price: 23456.78, prevClose: 23300, marketTime: tLive, regStart, regEnd,
        })), { status: 200 });
      }
      if (String(url).includes("IX0043.TWO")) {
        const tpexPayload = makeYahooPayload({
          symbol: "IX0043.TWO", price: 265.4, prevClose: 264.0, marketTime: tLive, regStart, regEnd,
          volume: 0,
        });
        tpexPayload.chart.result[0].meta.instrumentType = "INDEX";
        tpexPayload.chart.result[0].meta.range = "1d";
        return new Response(JSON.stringify(tpexPayload), { status: 200 });
      }
      if (String(url).includes("6488.TWO")) {
        return new Response(JSON.stringify(makeYahooPayload({
          symbol: "6488.TWO", price: 512, prevClose: 500, marketTime: tLive, regStart, regEnd,
        })), { status: 200 });
      }
      if (String(url).includes("2330.TW")) {
        return new Response(JSON.stringify(livePayload), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    const memCache = new Map();
    const fakeCache = {
      async match(req) { const hit = memCache.get(req.url); return hit ? hit.clone() : undefined; },
      async put(req, res) { memCache.set(req.url, res.clone()); },
    };

    const idxRes = await handleTwQuote(
      makeCtx("https://tw-stock-flow.pages.dev/api/tw-quote?type=index"),
      { fetch: mockFetch, cache: fakeCache },
    );
    t.eq("type=index returns 200", idxRes.status, 200);
    t.eq("type=index sets 10s Cache-Control", idxRes.headers.get("Cache-Control"), "public, max-age=10");
    const idxBody = await idxRes.json();
    t.eq("type=index falls back to Yahoo (^TWII 5d + IX0043.TWO 1d) when MIS is unavailable",
      [idxBody.taiex.price, idxBody.tpex.symbol, idxBody.tpex.price, idxBody.tpex.prevClose, idxBody.tpex.volumeLots],
      [23456.78, "^TWOII", 265.4, 264, null]);
    const taiexYahooUrl = fetchedUrls.find(u => u.includes("%5ETWII"));
    const tpexYahooUrl = fetchedUrls.find(u => u.includes("IX0043.TWO"));
    t.ok("handleTwQuote fetches ^TWII with 1d/5d and IX0043.TWO with 1d/1d",
      Boolean(taiexYahooUrl && taiexYahooUrl.includes("interval=1d&range=5d")
        && tpexYahooUrl && tpexYahooUrl.includes("interval=1d&range=1d")));
    t.ok("fetchMisChunk and fetchYahooQuote attach AbortSignal timeout",
      fetchedInits.length >= 3 && fetchedInits.every(init => init.signal instanceof AbortSignal));

    // When TPEx Yahoo fallback is unavailable (404), type=index degrades cleanly with tpex: null
    const taiexOnlyFetch = async url => {
      if (String(url).includes("%5ETWII")) return mockFetch(url);
      return new Response("not found", { status: 404 });
    };
    const degradedIdxRes = await handleTwQuote(
      makeCtx("https://tw-stock-flow.pages.dev/api/tw-quote?type=index"),
      { fetch: taiexOnlyFetch, cache: null },
    );
    const degradedIdxBody = await degradedIdxRes.json();
    t.eq("type=index degrades cleanly to 200 with tpex=null when TPEx fallback returns 404",
      [degradedIdxRes.status, degradedIdxBody.taiex.price, degradedIdxBody.tpex],
      [200, 23456.78, null]);

    // Hung MIS request aborts via timeout signal and falls back to Yahoo for type=index
    const hungMisThenYahooFetch = (url, init) => {
      if (String(url).includes("mis.twse.com.tw")) {
        return new Promise((_, reject) => {
          const keepAlive = setTimeout(() => reject(new Error("test timeout")), 5000);
          init.signal.addEventListener("abort", () => {
            clearTimeout(keepAlive);
            reject(init.signal.reason || new Error("aborted"));
          });
        });
      }
      return mockFetch(url, init);
    };
    const timedOutIdxRes = await handleTwQuote(
      makeCtx("https://tw-stock-flow.pages.dev/api/tw-quote?type=index"),
      { fetch: hungMisThenYahooFetch, cache: null, misIndexTimeoutMs: 30 },
    );
    const timedOutIdxBody = await timedOutIdxRes.json();
    t.eq("type=index aborts hung MIS request via timeout and falls back to Yahoo",
      [timedOutIdxRes.status, timedOutIdxBody.taiex.price, timedOutIdxBody.tpex.price],
      [200, 23456.78, 265.4]);

    // TWSE MIS primary path for type=index (realtime TAIEX t00 + TPEx o00)
    const misIdxItem = parseMisIndexItem({
      c: "o00", z: "303.39", y: "299.96", o: "299.12", h: "304.45", l: "297.03",
      d: "20261231", t: "11:10:00", tlong: "1798686600000",
    }, { symbol: "^TWOII", now: new Date("2026-12-31T11:10:05+08:00") });
    t.eq("parseMisIndexItem parses TPEx o00 price, change, changePct, OHLC, state, date, timeText",
      [misIdxItem.symbol, misIdxItem.price, misIdxItem.prevClose, misIdxItem.change, misIdxItem.changePct,
        misIdxItem.open, misIdxItem.high, misIdxItem.low, misIdxItem.volumeLots,
        misIdxItem.state, misIdxItem.date, misIdxItem.timeText],
      ["^TWOII", 303.39, 299.96, 3.43, 1.14, 299.12, 304.45, 297.03, null, "regular", "2026-12-31", "11:10"]);

    const misHoliday = parseMisIndexItem({
      c: "o00", z: "299.96", y: "298.00", d: "20261230", t: "13:30:00",
    }, { symbol: "^TWOII", now: new Date("2026-12-31T10:30:00+08:00") });
    t.eq("parseMisIndexItem marks stale prior-day date as closed even during weekday market hours (holiday guard)",
      misHoliday.state, "closed");

    const misPreOpen = parseMisIndexItem({
      c: "o00", z: "-", y: "299.96", d: "20261231", t: "08:50:00",
    }, { symbol: "^TWOII", now: new Date("2026-12-31T08:50:00+08:00") });
    t.eq("parseMisIndexItem returns null when z is '-' (pre-open)", misPreOpen, null);

    let misIndexCalls = 0;
    const misIndexFetch = async url => {
      const u = String(url);
      if (u.includes("mis.twse.com.tw")) {
        misIndexCalls++;
        return new Response(JSON.stringify({
          msgArray: [
            { c: "t00", z: "38899.08", y: "39075.91", o: "38903.94", h: "38985.56", l: "38490.02", d: "20261231", t: "11:10:00", tlong: "1798686600000" },
            { c: "o00", z: "303.39", y: "299.96", o: "299.12", h: "304.45", l: "297.03", d: "20261231", t: "11:10:00", tlong: "1798686600000" },
          ],
        }), { status: 200 });
      }
      throw new Error("should not hit Yahoo when MIS returns both indices");
    };
    const misIdxRes = await handleTwQuote(
      makeCtx("https://tw-stock-flow.pages.dev/api/tw-quote?type=index"),
      { fetch: misIndexFetch, cache: null, now: new Date("2026-12-31T11:10:05+08:00") },
    );
    const misIdxBody = await misIdxRes.json();
    t.eq("type=index uses TWSE MIS t00 & o00 in a single request without hitting Yahoo",
      [misIdxRes.status, misIndexCalls, misIdxBody.taiex.price, misIdxBody.taiex.state, misIdxBody.tpex.price, misIdxBody.tpex.changePct, misIdxBody.tpex.state],
      [200, 1, 38899.08, "regular", 303.39, 1.14, "regular"]);

    // Partial MIS (t00 missing, o00 present) falls back to Yahoo only for taiex
    const partialMisIdxFetch = async url => {
      const u = String(url);
      if (u.includes("mis.twse.com.tw")) {
        return new Response(JSON.stringify({
          msgArray: [
            { c: "t00", z: "-", y: "39075.91", d: "20261231", t: "08:55:00" },
            { c: "o00", z: "303.39", y: "299.96", d: "20261231", t: "11:10:00" },
          ],
        }), { status: 200 });
      }
      return mockFetch(url);
    };
    const partialIdxRes = await handleTwQuote(
      makeCtx("https://tw-stock-flow.pages.dev/api/tw-quote?type=index"),
      { fetch: partialMisIdxFetch, cache: null, now: new Date("2026-12-31T11:10:05+08:00") },
    );
    const partialIdxBody = await partialIdxRes.json();
    t.eq("type=index falls back to Yahoo per-index when only one MIS index is missing",
      [partialIdxRes.status, partialIdxBody.taiex.price, partialIdxBody.tpex.price],
      [200, 23456.78, 303.39]);

    // Second request hits cache without calling upstream
    const callsBefore = fetchedUrls.length;
    const idxCached = await handleTwQuote(
      makeCtx("https://tw-stock-flow.pages.dev/api/tw-quote?type=index"),
      { fetch: mockFetch, cache: fakeCache },
    );
    t.eq("second type=index hits edge cache", [idxCached.status, fetchedUrls.length], [200, callsBefore]);

    // Stock TWSE
    const stkRes = await handleTwQuote(
      makeCtx("https://tw-stock-flow.pages.dev/api/tw-quote?code=2330&exchange=TWSE"),
      { fetch: mockFetch, cache: null },
    );
    const stkBody = await stkRes.json();
    t.eq("code=2330 returns 200 with price 1125", [stkRes.status, stkBody.code, stkBody.quote.price], [200, "2330", 1125]);

    // Stock without exchange falls back from .TW to .TWO for TPEx stock 6488
    const otcRes = await handleTwQuote(
      makeCtx("https://tw-stock-flow.pages.dev/api/tw-quote?code=6488"),
      { fetch: mockFetch, cache: null },
    );
    const otcBody = await otcRes.json();
    t.eq("code=6488 auto-falls back to TPEx .TWO",
      [otcRes.status, otcBody.exchange, otcBody.quote.price], [200, "TPEx", 512]);

    // Upstream failure returns 502 with no-store
    const errRes = await handleTwQuote(
      makeCtx("https://tw-stock-flow.pages.dev/api/tw-quote?code=9999&exchange=TWSE"),
      { fetch: mockFetch, cache: null },
    );
    t.eq("upstream failure returns 502", [errRes.status, errRes.headers.get("Cache-Control")], [502, "no-store"]);

    // 4. Heatmap 1-minute batch snapshot (TWSE MIS)
    t.eq("isTwMarketHours true on Tue 10:30 Taipei", isTwMarketHours(new Date("2026-12-29T10:30:00+08:00")), true);
    t.eq("isTwMarketHours false on Tue 14:00 Taipei", isTwMarketHours(new Date("2026-12-29T14:00:00+08:00")), false);
    t.eq("isTwMarketHours false on Sun 10:30 Taipei", isTwMarketHours(new Date("2026-12-27T10:30:00+08:00")), false);

    const misDirect = parseMisItem({ c: "2330", z: "2150.00", y: "2120.00", h: "2160.00", l: "2110.00", v: "18500", d: "20261229", t: "10:55:57" });
    t.eq("parseMisItem parses direct z price, chgPct, ampPct, volLots",
      [misDirect.code, misDirect.price, misDirect.chgPct, misDirect.ampPct, misDirect.volLots, misDirect.date, misDirect.timeText],
      ["2330", 2150, 1.42, 2.36, 18500, "2026-12-29", "10:55"]);

    const misFallback = parseMisItem({
      c: "2330", z: "-", trade: { z: "2145.0000" }, y: "2120.0000", d: "20261229", t: "10:55:57",
    });
    t.eq("parseMisItem falls back from z='-' to trade.z and leaves missing ampPct/volLots null",
      [misFallback.price, misFallback.chgPct, misFallback.ampPct, misFallback.volLots], [2145, 1.18, null, null]);

    const parsedTop = parseTopStocksFromIndexJs(
      'window.STOCK_LIST=[{"code":"2317","exchange":"TWSE","cap":300},{"code":"2330","exchange":"TWSE","cap":900},{"code":"6488","exchange":"TPEx","cap":100}];',
      2,
    );
    t.eq("parseTopStocksFromIndexJs sorts by cap desc and limits",
      parsedTop, [{ code: "2330", ex: "tse" }, { code: "2317", ex: "tse" }]);

    const misMockFetch = async () => new Response(JSON.stringify({
      msgArray: [
        { c: "2330", z: "-", trade: { z: "2145.00" }, y: "2120.00", h: "2160.00", l: "2115.00", v: "12345", d: "20261229", t: "10:56:00" },
        { c: "6488", z: "510.00", y: "500.00", d: "20261229", t: "10:55:30" },
      ],
    }), { status: 200 });

    const heatRes = await handleTwQuote(
      makeCtx("https://tw-stock-flow.pages.dev/api/tw-quote?type=heatmap"),
      {
        fetch: misMockFetch,
        cache: fakeCache,
        topStocks: [{ code: "2330", ex: "tse" }, { code: "6488", ex: "otc" }],
        now: new Date("2026-12-29T10:56:00+08:00"),
      },
    );
    t.eq("type=heatmap returns 200 with 60s Cache-Control",
      [heatRes.status, heatRes.headers.get("Cache-Control")], [200, "public, max-age=60"]);
    const heatBody = await heatRes.json();
    t.eq("type=heatmap returns compact [price, chgPct, ampPct, volLots] snapshot",
      [heatBody.state, heatBody.date, heatBody.timeText, heatBody.count, heatBody.quotes["2330"], heatBody.quotes["6488"]],
      ["regular", "2026-12-29", "10:56", 2, [2145, 1.18, 2.12, 12345], [510, 2]]);

    const heatFail = await handleTwQuote(
      makeCtx("https://tw-stock-flow.pages.dev/api/tw-quote?type=heatmap"),
      { fetch: async () => new Response("err", { status: 503 }), cache: null, topStocks: [{ code: "2330", ex: "tse" }], misRetryDelayMs: 0 },
    );
    t.eq("type=heatmap returns 502 when all MIS chunks fail", heatFail.status, 502);

    // Holiday false-positive & date/timeText pairing in heatmap
    const heatHolidayRes = await handleTwQuote(
      makeCtx("https://tw-stock-flow.pages.dev/api/tw-quote?type=heatmap"),
      {
        fetch: async () => new Response(JSON.stringify({
          msgArray: [{ c: "2330", z: "2145.00", y: "2120.00", d: "20261230", t: "13:30:00" }],
        }), { status: 200 }),
        cache: null,
        topStocks: [{ code: "2330", ex: "tse" }],
        now: new Date("2026-12-31T10:30:00+08:00"),
      },
    );
    const heatHolidayBody = await heatHolidayRes.json();
    t.eq("type=heatmap marks stale prior-day date as closed on weekday holiday",
      [heatHolidayRes.status, heatHolidayBody.state, heatHolidayBody.date],
      [200, "closed", "2026-12-30"]);

    const heatMixedDateRes = await handleTwQuote(
      makeCtx("https://tw-stock-flow.pages.dev/api/tw-quote?type=heatmap"),
      {
        fetch: async () => new Response(JSON.stringify({
          msgArray: [
            { c: "2330", z: "2145.00", y: "2120.00", d: "20261230", t: "13:30:00" },
            { c: "6488", z: "510.00", y: "500.00", d: "20261231", t: "09:15:00" },
          ],
        }), { status: 200 }),
        cache: null,
        topStocks: [{ code: "2330", ex: "tse" }, { code: "6488", ex: "otc" }],
        now: new Date("2026-12-31T09:15:30+08:00"),
      },
    );
    const heatMixedBody = await heatMixedDateRes.json();
    t.eq("type=heatmap resets timeText on newer date so halted stock 13:30 does not override 09:15",
      [heatMixedBody.date, heatMixedBody.timeText, heatMixedBody.state],
      ["2026-12-31", "09:15", "regular"]);

    // MIS transient retry (rtcode != 0000 on attempt 1, succeeds on retry) + headers check
    let retryAttempts = 0;
    let sawXhrHeader = false;
    const retryMisFetch = async (_url, init) => {
      retryAttempts++;
      if (init?.headers?.["X-Requested-With"] === "XMLHttpRequest") sawXhrHeader = true;
      if (retryAttempts === 1) {
        return new Response(JSON.stringify({ rtcode: "5000", msgArray: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({
        rtcode: "0000",
        msgArray: [{ c: "2330", z: "2155.00", y: "2120.00", d: "20261231", t: "10:20:00" }],
      }), { status: 200 });
    };
    const heatRetryRes = await handleTwQuote(
      makeCtx("https://tw-stock-flow.pages.dev/api/tw-quote?type=heatmap"),
      {
        fetch: retryMisFetch,
        cache: null,
        topStocks: [{ code: "2330", ex: "tse" }],
        now: new Date("2026-12-31T10:20:30+08:00"),
        misRetryDelayMs: 0,
      },
    );
    const heatRetryBody = await heatRetryRes.json();
    t.eq("type=heatmap retries transient MIS rtcode!=0000 error and sends hardened headers",
      [heatRetryRes.status, retryAttempts, sawXhrHeader, heatRetryBody.quotes["2330"][0]],
      [200, 2, true, 2155]);

    // Isolate cache TTL for cachedTopStocks (reuses within 6h, refreshes after 6h)
    let topAssetFetches = 0;
    const makeTopAssetsCtx = () => ({
      request: new Request("https://tw-stock-flow.pages.dev/api/tw-quote?type=heatmap", { method: "GET" }),
      env: {
        ASSETS: {
          async fetch() {
            topAssetFetches++;
            const code = topAssetFetches === 1 ? "2330" : "2317";
            return new Response(
              `window.STOCK_LIST=[{"code":"${code}","exchange":"TWSE","cap":900}];`,
              { status: 200 },
            );
          },
        },
      },
    });
    const echoMisFetch = async url => {
      const m = decodeURIComponent(String(url)).match(/tse_(\d+)\.tw/);
      const code = m ? m[1] : "2330";
      return new Response(JSON.stringify({
        msgArray: [{ c: code, z: "100.00", y: "100.00", d: "20261231", t: "10:00:00" }],
      }), { status: 200 });
    };
    const t0 = new Date("2026-12-31T09:00:00+08:00");
    const tWithinTtl = new Date("2026-12-31T11:00:00+08:00");
    const tAfterTtl = new Date("2026-12-31T15:05:00+08:00");
    const ttlRes1 = await handleTwQuote(makeTopAssetsCtx(), { fetch: echoMisFetch, cache: null, now: t0 });
    const ttlRes2 = await handleTwQuote(makeTopAssetsCtx(), { fetch: echoMisFetch, cache: null, now: tWithinTtl });
    const ttlRes3 = await handleTwQuote(makeTopAssetsCtx(), { fetch: echoMisFetch, cache: null, now: tAfterTtl });
    const [ttlB1, ttlB2, ttlB3] = await Promise.all([ttlRes1.json(), ttlRes2.json(), ttlRes3.json()]);
    t.eq("cachedTopStocks reuses isolate cache within TTL and refreshes after 6h TTL",
      [topAssetFetches, Object.keys(ttlB1.quotes), Object.keys(ttlB2.quotes), Object.keys(ttlB3.quotes)],
      [2, ["2330"], ["2330"], ["2317"]]);

    // 5. Full-market live movers (all ordinary TWSE + TPEx stocks via TWSE MIS)
    const parsedOrd = parseOrdinaryStocksFromIndexJs(
      'window.STOCK_LIST=[{"code":"0050","name":"台灣50","exchange":"TWSE","cap":5000},{"code":"2330","name":"台積電","exchange":"TWSE","cap":550000},{"code":"6488","name":"環球晶","exchange":"TPEx","cap":2000},{"code":"9999","name":"已下市","exchange":"TWSE","cap":10,"delisted":true}];',
    );
    t.eq("parseOrdinaryStocksFromIndexJs keeps only active 4-digit ordinary stocks",
      parsedOrd.map(s => [s.code, s.otc, s.cap]),
      [["2330", 0, 550000], ["6488", 1, 2000]]);

    const moversMisFetch = async () => new Response(JSON.stringify({
      msgArray: [
        { c: "2330", z: "2160.00", y: "2140.00", h: "2170.00", l: "2130.00", v: "10000", d: "20261230", t: "13:10:00" },
        { c: "3529", z: "110.00", y: "100.00", h: "110.00", l: "101.00", v: "5000", d: "20261230", t: "13:10:05" },
        { c: "6488", z: "475.00", y: "500.00", h: "502.00", l: "470.00", v: "8000", d: "20261230", t: "13:09:50" },
      ],
    }), { status: 200 });

    const moversRes = await handleTwQuote(
      makeCtx("https://tw-stock-flow.pages.dev/api/tw-quote?type=movers"),
      {
        fetch: moversMisFetch,
        cache: fakeCache,
        ordinaryStocks: [
          { code: "2330", name: "台積電", otc: 0, ex: "tse", cap: 550000 },
          { code: "3529", name: "力旺", otc: 1, ex: "otc", cap: 100 },
          { code: "6488", name: "環球晶", otc: 1, ex: "otc", cap: 2000 },
        ],
        now: new Date("2026-12-30T13:10:00+08:00"),
      },
    );
    t.eq("type=movers returns 200 with 60s Cache-Control",
      [moversRes.status, moversRes.headers.get("Cache-Control")], [200, "public, max-age=60"]);
    const moversBody = await moversRes.json();
    t.eq("type=movers ranks gainers, losers, amplitude, turnoverRate across all ordinary stocks",
      [
        moversBody.state,
        moversBody.date,
        moversBody.timeText,
        moversBody.scanned,
        moversBody.movers.gainers.map(r => r.code),
        moversBody.movers.losers.map(r => r.code),
        moversBody.movers.amplitude.map(r => r.code),
        moversBody.movers.turnoverRate[0].code,
      ],
      ["regular", "2026-12-30", "13:10", 3, ["3529", "2330"], ["6488"], ["3529", "6488", "2330"], "3529"]);

    const moversFail = await handleTwQuote(
      makeCtx("https://tw-stock-flow.pages.dev/api/tw-quote?type=movers"),
      { fetch: async () => new Response("err", { status: 503 }), cache: null, ordinaryStocks: [{ code: "2330", name: "台積電", otc: 0, ex: "tse", cap: 550000 }], misRetryDelayMs: 0 },
    );
    t.eq("type=movers returns 502 when all MIS chunks fail", moversFail.status, 502);

    // Holiday false-positive & date/timeText pairing in movers
    const moversHolidayRes = await handleTwQuote(
      makeCtx("https://tw-stock-flow.pages.dev/api/tw-quote?type=movers"),
      {
        fetch: async () => new Response(JSON.stringify({
          msgArray: [{ c: "2330", z: "2160.00", y: "2140.00", d: "20261230", t: "13:30:00" }],
        }), { status: 200 }),
        cache: null,
        ordinaryStocks: [{ code: "2330", name: "台積電", otc: 0, ex: "tse", cap: 550000 }],
        now: new Date("2026-12-31T10:30:00+08:00"),
      },
    );
    const moversHolidayBody = await moversHolidayRes.json();
    t.eq("type=movers marks stale prior-day date as closed on weekday holiday",
      [moversHolidayRes.status, moversHolidayBody.state, moversHolidayBody.date],
      [200, "closed", "2026-12-30"]);

    const moversMixedRes = await handleTwQuote(
      makeCtx("https://tw-stock-flow.pages.dev/api/tw-quote?type=movers"),
      {
        fetch: async () => new Response(JSON.stringify({
          msgArray: [
            { c: "2330", z: "2160.00", y: "2140.00", d: "20261230", t: "13:30:00" },
            { c: "3529", z: "110.00", y: "100.00", d: "20261231", t: "09:10:00" },
          ],
        }), { status: 200 }),
        cache: null,
        ordinaryStocks: [
          { code: "2330", name: "台積電", otc: 0, ex: "tse", cap: 550000 },
          { code: "3529", name: "力旺", otc: 1, ex: "otc", cap: 100 },
        ],
        now: new Date("2026-12-31T09:12:00+08:00"),
      },
    );
    const moversMixedBody = await moversMixedRes.json();
    t.eq("type=movers resets timeText on newer date so prior-day 13:30 does not override 09:10",
      [moversMixedBody.date, moversMixedBody.timeText, moversMixedBody.state],
      ["2026-12-31", "09:10", "regular"]);
  },
};
