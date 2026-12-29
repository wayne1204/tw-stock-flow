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
      parseMisItem, parseTopStocksFromIndexJs, handleTwQuote } = mod;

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
    const mockFetch = async url => {
      fetchedUrls.push(String(url));
      if (String(url).includes("%5ETWII")) {
        return new Response(JSON.stringify(makeYahooPayload({
          symbol: "^TWII", price: 23456.78, prevClose: 23300, marketTime: tLive, regStart, regEnd,
        })), { status: 200 });
      }
      if (String(url).includes("%5ETWOII")) {
        return new Response(JSON.stringify(makeYahooPayload({
          symbol: "^TWOII", price: 265.4, prevClose: 264.0, marketTime: tLive, regStart, regEnd,
        })), { status: 200 });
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
    t.eq("type=index returns taiex & tpex prices", [idxBody.taiex.price, idxBody.tpex.price], [23456.78, 265.4]);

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

    const misDirect = parseMisItem({ c: "2330", z: "2150.00", y: "2120.00", d: "20261229", t: "10:55:57" });
    t.eq("parseMisItem parses direct z price and chgPct",
      [misDirect.code, misDirect.price, misDirect.chgPct, misDirect.date, misDirect.timeText],
      ["2330", 2150, 1.42, "2026-12-29", "10:55"]);

    const misFallback = parseMisItem({
      c: "2330", z: "-", trade: { z: "2145.0000" }, y: "2120.0000", d: "20261229", t: "10:55:57",
    });
    t.eq("parseMisItem falls back from z='-' to trade.z",
      [misFallback.price, misFallback.chgPct], [2145, 1.18]);

    const parsedTop = parseTopStocksFromIndexJs(
      'window.STOCK_LIST=[{"code":"2317","exchange":"TWSE","cap":300},{"code":"2330","exchange":"TWSE","cap":900},{"code":"6488","exchange":"TPEx","cap":100}];',
      2,
    );
    t.eq("parseTopStocksFromIndexJs sorts by cap desc and limits",
      parsedTop, [{ code: "2330", ex: "tse" }, { code: "2317", ex: "tse" }]);

    const misMockFetch = async () => new Response(JSON.stringify({
      msgArray: [
        { c: "2330", z: "-", trade: { z: "2145.00" }, y: "2120.00", d: "20261229", t: "10:56:00" },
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
    t.eq("type=heatmap returns compact [price, chgPct] snapshot",
      [heatBody.state, heatBody.date, heatBody.timeText, heatBody.count, heatBody.quotes["2330"], heatBody.quotes["6488"]],
      ["regular", "2026-12-29", "10:56", 2, [2145, 1.18], [510, 2]]);

    const heatFail = await handleTwQuote(
      makeCtx("https://tw-stock-flow.pages.dev/api/tw-quote?type=heatmap"),
      { fetch: async () => new Response("err", { status: 503 }), cache: null, topStocks: [{ code: "2330", ex: "tse" }] },
    );
    t.eq("type=heatmap returns 502 when all MIS chunks fail", heatFail.status, 502);
  },
};
