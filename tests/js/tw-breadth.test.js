/**
 * Unit and integration tests for realtime full-market breadth distribution
 * (/api/tw-quote?type=breadth) in server/tw-quote.mjs.
 */
"use strict";

const path = require("path");
const { pathToFileURL } = require("url");

module.exports = {
  name: "tw-breadth — realtime full-market return distribution (TWSE + TPEx)",

  async run(t) {
    const mod = await import(pathToFileURL(path.resolve(__dirname, "../../server/tw-quote.mjs")).href);
    const {
      BREADTH_BINS,
      limitUpPrice,
      limitDownPrice,
      classifyBreadthBin,
      detectLimitMove,
      buildLiveBreadth,
      parseMisItem,
      parseOrdinaryStocksFromIndexJs,
      handleTwQuote,
    } = mod;

    // 1. Taiwan tick-size limit-up / limit-down calculation (matches pipeline/fetch_data.py)
    t.eq("limitUpPrice & limitDownPrice across all 6 tick tiers",
      [
        [limitUpPrice(5), limitDownPrice(5)],
        [limitUpPrice(10), limitDownPrice(10)],
        [limitUpPrice(10.05), limitDownPrice(10.05)],
        [limitUpPrice(50), limitDownPrice(50)],
        [limitUpPrice(100), limitDownPrice(100)],
        [limitUpPrice(571), limitDownPrice(571)],
        [limitUpPrice(2175), limitDownPrice(2175)],
      ],
      [
        [5.5, 4.5],
        [11, 9],
        [11.05, 9.05],
        [55, 45],
        [110, 90],
        [628, 514],
        [2390, 1960],
      ]);
    t.eq("limitUpPrice & limitDownPrice reject non-positive / invalid refs",
      [limitUpPrice(0), limitUpPrice(-10), limitDownPrice(null), limitDownPrice(NaN)],
      [null, null, null, null]);

    // 2. Exact 9-bucket classification & boundary semantics (matches pipeline/market_pulse.py)
    t.eq("BREADTH_BINS has the exact 9 ordered labels", BREADTH_BINS, [
      "跌停", "<-6%", "-6~-3%", "-3~0%", "0%",
      "0~3%", "3~6%", ">6%", "漲停",
    ]);
    t.eq("classifyBreadthBin matches exact boundary rules",
      [
        classifyBreadthBin(90.5, 100, -9.5, { limitDown: true }),
        classifyBreadthBin(109.5, 100, 9.5, { limitUp: true }),
        classifyBreadthBin(100, 100, 0),
        classifyBreadthBin(93.99, 100, -6.01),
        classifyBreadthBin(94, 100, -6.0),
        classifyBreadthBin(96.99, 100, -3.01),
        classifyBreadthBin(97, 100, -3.0),
        classifyBreadthBin(99.99, 100, -0.01),
        classifyBreadthBin(100.01, 100, 0.01),
        classifyBreadthBin(103, 100, 3.0),
        classifyBreadthBin(103.01, 100, 3.01),
        classifyBreadthBin(106, 100, 6.0),
        classifyBreadthBin(106.01, 100, 6.01),
      ],
      [
        "跌停", "漲停", "0%",
        "<-6%", "-6~-3%", "-6~-3%", "-3~0%", "-3~0%",
        "0~3%", "0~3%", "3~6%", "3~6%", ">6%",
      ]);

    // 3. Limit-move detection (official MIS u/w, tick fallback, no-limit IPO guard, penny stock)
    t.eq("detectLimitMove uses official MIS limitUpPrice/limitDownPrice",
      [
        detectLimitMove({ price: 628, prevClose: 571, high: 628, low: 571, limitUpPrice: 628, limitDownPrice: 514 }),
        detectLimitMove({ price: 514, prevClose: 571, high: 571, low: 514, limitUpPrice: 628, limitDownPrice: 514 }),
        detectLimitMove({ price: 606, prevClose: 571, high: 628, low: 567, limitUpPrice: 628, limitDownPrice: 514 }),
      ],
      [
        { limitUp: true, limitDown: false },
        { limitUp: false, limitDown: true },
        { limitUp: false, limitDown: false },
      ]);
    t.eq("detectLimitMove falls back to tick formula when u/w omitted",
      [
        detectLimitMove({ price: 110, prevClose: 100, high: 110, low: 101 }),
        detectLimitMove({ price: 90, prevClose: 100, high: 99, low: 90 }),
      ],
      [
        { limitUp: true, limitDown: false },
        { limitUp: false, limitDown: true },
      ]);
    t.eq("detectLimitMove ignores IPO no-limit stocks where high/low exceed ±10%",
      [
        detectLimitMove({ price: 110, prevClose: 100, high: 125, low: 100 }),
        detectLimitMove({ price: 90, prevClose: 100, high: 100, low: 82 }),
      ],
      [
        { limitUp: false, limitDown: false },
        { limitUp: false, limitDown: false },
      ]);
    t.eq("detectLimitMove does not mark penny stock (ref=0.01) as limit move",
      detectLimitMove({ price: 0.01, prevClose: 0.01, high: 0.01, low: 0.01 }),
      { limitUp: false, limitDown: false });

    // 4. parseMisItem extracts u/w/high/low/chgPctRaw and handles locked limit-down (firstAsk fallback)
    const misFull = parseMisItem({
      c: "6488", z: "-", trade: { z: "606.0000" }, y: "571.0000",
      h: "628.0000", l: "567.0000", u: "628.0000", w: "514.0000",
      v: "17122", d: "20261231", t: "11:05:55",
    });
    t.eq("parseMisItem extracts limitUpPrice, limitDownPrice, high, low",
      [misFull.price, misFull.prevClose, misFull.high, misFull.low, misFull.limitUpPrice, misFull.limitDownPrice],
      [606, 571, 628, 567, 628, 514]);
    t.ok("parseMisItem computes unrounded chgPctRaw",
      Math.abs(misFull.chgPctRaw - ((606 - 571) / 571) * 100) < 1e-9);

    const lockedDn = parseMisItem({
      c: "3008", z: "-", b: "-", a: "90.0000_90.1000_", y: "100.0000",
      u: "110.0000", w: "90.0000", d: "20261231", t: "09:05:00",
    });
    t.eq("parseMisItem falls back to firstAsk when locked at limit-down with no bids",
      [lockedDn.price, lockedDn.chgPct, detectLimitMove(lockedDn).limitDown],
      [90, -10, true]);

    const lockedUp = parseMisItem({
      c: "3529", z: "-", b: "0.0000_110.0000_109.5000_", a: "-", y: "100.0000",
      u: "110.0000", w: "90.0000", d: "20261231", t: "09:05:00",
    });
    t.eq("parseMisItem skips leading 0.0000 in bid book and detects locked limit-up",
      [lockedUp.price, lockedUp.chgPct, detectLimitMove(lockedUp).limitUp],
      [110, 10, true]);

    const falseLowballBid = parseMisItem({
      c: "9101", z: "-", b: "90.0000_", a: "101.0000_", y: "100.0000",
      u: "110.0000", w: "90.0000", d: "20261231", t: "09:05:00",
    });
    const falseHighballAsk = parseMisItem({
      c: "9102", z: "-", b: "-", a: "110.0000_", y: "100.0000",
      u: "110.0000", w: "90.0000", d: "20261231", t: "09:05:00",
    });
    t.eq("detectLimitMove does not mark unlocked quote-only lowball bid or lone highball ask as limit moves",
      [detectLimitMove(falseLowballBid), detectLimitMove(falseHighballAsk)],
      [{ limitUp: false, limitDown: false }, { limitUp: false, limitDown: false }]);

    // 5. buildLiveBreadth aggregation: bins, odd/even median, TWSE vs TPEx split, invalid row filtering
    const sampleRows = [
      // TWSE (5 stocks -> odd median: [-10, -4, 0, 2, 10] -> median 0)
      { code: "1101", otc: 0, price: 90, prevClose: 100, limitDownPrice: 90, limitUpPrice: 110, low: 90, high: 95 },   // 跌停 (-10%)
      { code: "1102", otc: 0, price: 96, prevClose: 100, limitDownPrice: 90, limitUpPrice: 110 },                       // -6~-3% (-4%)
      { code: "1103", otc: 0, price: 100, prevClose: 100, limitDownPrice: 90, limitUpPrice: 110 },                      // 0%
      { code: "1104", otc: 0, price: 102, prevClose: 100, limitDownPrice: 90, limitUpPrice: 110 },                      // 0~3% (+2%)
      { code: "1105", otc: 0, price: 110, prevClose: 100, limitDownPrice: 90, limitUpPrice: 110, high: 110, low: 101 }, // 漲停 (+10%)
      // TPEx (4 stocks -> even median: [-7, -1, 4, 8] -> (-1 + 4)/2 = 1.5)
      { code: "6001", otc: 1, price: 93, prevClose: 100, limitDownPrice: 90, limitUpPrice: 110 },                       // <-6% (-7%)
      { code: "6002", otc: 1, price: 99, prevClose: 100, limitDownPrice: 90, limitUpPrice: 110 },                       // -3~0% (-1%)
      { code: "6003", otc: 1, price: 104, prevClose: 100, limitDownPrice: 90, limitUpPrice: 110 },                      // 3~6% (+4%)
      { code: "6004", otc: 1, price: 108, prevClose: 100, limitDownPrice: 90, limitUpPrice: 110 },                      // >6% (+8%)
      // Invalid rows that must be skipped
      { code: "9998", otc: 0, price: 50, prevClose: null },
      { code: "9999", otc: 1, price: 0, prevClose: 50 },
    ];
    const b = buildLiveBreadth(sampleRows);
    // Overall sorted chgs: [-10, -7, -4, -1, 0, 2, 4, 8, 10] -> median = 0
    t.eq("buildLiveBreadth overall totals & median",
      [b.total, b.up, b.down, b.flat, b.limitUp, b.limitDown, b.medianPct],
      [9, 4, 4, 1, 1, 1, 0]);
    t.eq("buildLiveBreadth populates all 9 bins with exact counts",
      b.bins,
      BREADTH_BINS.map(label => ({ label, count: 1 })));
    t.eq("buildLiveBreadth TWSE split (odd median)",
      [b.twse.total, b.twse.up, b.twse.down, b.twse.flat, b.twse.limitUp, b.twse.limitDown, b.twse.medianPct],
      [5, 2, 2, 1, 1, 1, 0]);
    t.eq("buildLiveBreadth TPEx split (even median)",
      [b.tpex.total, b.tpex.up, b.tpex.down, b.tpex.flat, b.tpex.limitUp, b.tpex.limitDown, b.tpex.medianPct],
      [4, 2, 2, 0, 0, 0, 1.5]);

    const emptyB = buildLiveBreadth([]);
    t.eq("buildLiveBreadth empty input returns zeros and null medians",
      [emptyB.total, emptyB.medianPct, emptyB.twse.total, emptyB.twse.medianPct, emptyB.tpex.total, emptyB.tpex.medianPct],
      [0, null, 0, null, 0, null]);

    // 6. Common-stock filtering excludes ETFs, preferred shares, warrants, delisted
    const filtered = parseOrdinaryStocksFromIndexJs(
      'window.STOCK_LIST=[' +
        '{"code":"0050","name":"台灣50","exchange":"TWSE","cap":5000},' +
        '{"code":"00878","name":"國泰永續","exchange":"TWSE","cap":3000},' +
        '{"code":"2881A","name":"富邦特","exchange":"TWSE","cap":100},' +
        '{"code":"030001","name":"權證","exchange":"TWSE","cap":1},' +
        '{"code":"2330","name":"台積電","exchange":"TWSE","cap":550000},' +
        '{"code":"6488","name":"環球晶","exchange":"TPEx","cap":2000},' +
        '{"code":"2498","name":"已下市測試","exchange":"TWSE","cap":50,"delisted":true}' +
      '];',
    );
    t.eq("parseOrdinaryStocksFromIndexJs excludes ETFs, preferred, warrants, delisted",
      filtered.map(s => [s.code, s.otc, s.ex]),
      [["2330", 0, "tse"], ["6488", 1, "otc"]]);

    // 7. handleTwQuote ?type=breadth integration: 200, caching, deduplication, off-hours, partial failure, errors
    const makeCtx = (url, extra = {}) => ({ request: new Request(url, { method: "GET" }), ...extra });
    const memCache = new Map();
    const fakeCache = {
      async match(req) { const hit = memCache.get(req.url); return hit ? hit.clone() : undefined; },
      async put(req, res) { memCache.set(req.url, res.clone()); },
    };

    let fetchCount = 0;
    const breadthMisFetch = async () => {
      fetchCount++;
      return new Response(JSON.stringify({
        msgArray: [
          { c: "2330", z: "2175.00", y: "2175.00", u: "2390.00", w: "1960.00", d: "20261231", t: "11:05:00" },
          // Duplicate entry for 2330 must be deduplicated
          { c: "2330", z: "2180.00", y: "2175.00", u: "2390.00", w: "1960.00", d: "20261231", t: "11:06:00" },
          // Non-ordinary ETF code returned by upstream must be ignored
          { c: "0050", z: "200.00", y: "195.00", u: "214.50", w: "175.50", d: "20261231", t: "11:06:00" },
          { c: "2317", z: "220.00", y: "200.00", h: "220.00", l: "201.00", u: "220.00", w: "180.00", d: "20261231", t: "11:07:30" },
          { c: "6488", z: "514.00", y: "571.00", h: "570.00", l: "514.00", u: "628.00", w: "514.00", d: "20261231", t: "11:06:15" },
        ],
      }), { status: 200 });
    };

    const ordStocks = [
      { code: "2330", name: "台積電", otc: 0, ex: "tse", cap: 550000 },
      { code: "2317", name: "鴻海", otc: 0, ex: "tse", cap: 250000 },
      { code: "6488", name: "環球晶", otc: 1, ex: "otc", cap: 2000 },
    ];

    const res1 = await handleTwQuote(
      makeCtx("https://tw-stock-flow.pages.dev/api/tw-quote?type=breadth"),
      {
        fetch: breadthMisFetch,
        cache: fakeCache,
        ordinaryStocks: ordStocks,
        now: new Date("2026-12-31T11:08:00+08:00"),
      },
    );
    t.eq("type=breadth returns 200 with 60s Cache-Control",
      [res1.status, res1.headers.get("Cache-Control")],
      [200, "public, max-age=60"]);
    const body1 = await res1.json();
    t.eq("type=breadth response metadata and scanned count",
      [body1.date, body1.timeText, body1.state, body1.scanned],
      ["2026-12-31", "11:07", "regular", 3]);
    t.eq("type=breadth deduplicates, filters non-ordinary, and aggregates TWSE/TPEx",
      [
        body1.breadth.total, body1.breadth.up, body1.breadth.down, body1.breadth.flat,
        body1.breadth.limitUp, body1.breadth.limitDown, body1.breadth.medianPct,
        body1.breadth.twse.total, body1.breadth.twse.limitUp, body1.breadth.twse.flat,
        body1.breadth.tpex.total, body1.breadth.tpex.limitDown,
      ],
      [3, 1, 1, 1, 1, 1, 0, 2, 1, 1, 1, 1]);

    // Second request with extra irrelevant query param hits normalized edge cache
    const callsBefore = fetchCount;
    const resCached = await handleTwQuote(
      makeCtx("https://tw-stock-flow.pages.dev/api/tw-quote?type=breadth&bust=123"),
      { fetch: breadthMisFetch, cache: fakeCache, ordinaryStocks: ordStocks },
    );
    t.eq("type=breadth hits normalized edge cache without re-fetching",
      [resCached.status, fetchCount], [200, callsBefore]);

    // Off-hours (weekend) returns state="closed"
    const resWeekend = await handleTwQuote(
      makeCtx("https://tw-stock-flow.pages.dev/api/tw-quote?type=breadth"),
      {
        fetch: breadthMisFetch,
        cache: null,
        ordinaryStocks: ordStocks,
        now: new Date("2026-12-27T10:30:00+08:00"),
      },
    );
    const bodyWeekend = await resWeekend.json();
    t.eq("type=breadth reports state='closed' on weekends",
      [resWeekend.status, bodyWeekend.state, bodyWeekend.breadth.total],
      [200, "closed", 3]);

    // Stale prior-day 13:30 row must not bleed its timeText into today's 09:15 session
    const mixedDateFetch = async () => new Response(JSON.stringify({
      msgArray: [
        { c: "2330", z: "2180.00", y: "2175.00", d: "20261230", t: "13:30:00" },
        { c: "2317", z: "205.00", y: "200.00", d: "20261231", t: "09:15:00" },
        { c: "6488", z: "575.00", y: "571.00", d: "20261231", t: "09:12:30" },
      ],
    }), { status: 200 });
    const resMixed = await handleTwQuote(
      makeCtx("https://tw-stock-flow.pages.dev/api/tw-quote?type=breadth"),
      {
        fetch: mixedDateFetch,
        cache: null,
        ordinaryStocks: ordStocks,
        now: new Date("2026-12-31T09:15:30+08:00"),
      },
    );
    const bodyMixed = await resMixed.json();
    t.eq("type=breadth pairs (date, timeText) so prior-day 13:30 does not override today's 09:15",
      [resMixed.status, bodyMixed.date, bodyMixed.timeText, bodyMixed.state],
      [200, "2026-12-31", "09:15", "regular"]);

    // Partial chunk failure: >=85% coverage succeeds gracefully; severely incomplete (<85%) returns 502 no-store
    const bigUniverse = Array.from({ length: 80 }, (_, i) => ({
      code: String(1100 + i),
      name: `S${i}`,
      otc: i >= 75 ? 1 : 0,
      ex: i >= 75 ? "otc" : "tse",
      cap: 100,
    }));
    const chunk1Rows = bigUniverse.slice(0, 75).map((s, idx) => ({
      c: s.code, z: idx % 2 === 0 ? "105.00" : "95.00", y: "100.00", d: "20261231", t: "11:08:00",
    }));
    const chunk2Rows = bigUniverse.slice(75).map(s => ({
      c: s.code, z: "102.00", y: "100.00", d: "20261231", t: "11:08:00",
    }));

    // Severely incomplete scan (only 5/80 = 6.25% stocks) must be rejected with 502 no-store
    const severelyIncompleteFetch = async url => {
      if (String(url).includes("1100")) return new Response("upstream error", { status: 503 });
      return new Response(JSON.stringify({ msgArray: chunk2Rows }), { status: 200 });
    };
    const resIncomplete = await handleTwQuote(
      makeCtx("https://tw-stock-flow.pages.dev/api/tw-quote?type=breadth"),
      {
        fetch: severelyIncompleteFetch,
        cache: null,
        ordinaryStocks: bigUniverse,
        now: new Date("2026-12-31T11:08:00+08:00"),
        misRetryDelayMs: 0,
      },
    );
    t.eq("type=breadth rejects severely incomplete scan (<85% coverage) with 502 no-store",
      [resIncomplete.status, resIncomplete.headers.get("Cache-Control")],
      [502, "no-store"]);

    // Mild partial failure (chunk 1 of 75 succeeds = 93.75% >= 85%, chunk 2 fails) succeeds gracefully
    const mildPartialFetch = async url => {
      if (String(url).includes("1100")) {
        return new Response(JSON.stringify({ msgArray: chunk1Rows }), { status: 200 });
      }
      return new Response("upstream error", { status: 503 });
    };
    const resPartial = await handleTwQuote(
      makeCtx("https://tw-stock-flow.pages.dev/api/tw-quote?type=breadth"),
      {
        fetch: mildPartialFetch,
        cache: null,
        ordinaryStocks: bigUniverse,
        now: new Date("2026-12-31T11:08:00+08:00"),
        misRetryDelayMs: 0,
      },
    );
    const bodyPartial = await resPartial.json();
    t.eq("type=breadth succeeds gracefully on minor partial MIS failure (>=85% coverage)",
      [resPartial.status, bodyPartial.breadth.total, bodyPartial.breadth.up, bodyPartial.breadth.down],
      [200, 75, 38, 37]);

    // Hung chunk aborts via per-chunk timeout while healthy 75-stock chunk (>=85%) still returns 200
    const hungChunkFetch = (url, init) => {
      if (String(url).includes("1175")) {
        return new Promise((_, reject) => {
          const keepAlive = setTimeout(() => reject(new Error("test timeout")), 5000);
          init.signal.addEventListener("abort", () => {
            clearTimeout(keepAlive);
            reject(init.signal.reason || new Error("timeout"));
          });
        });
      }
      return Promise.resolve(new Response(JSON.stringify({ msgArray: chunk1Rows }), { status: 200 }));
    };
    const resHung = await handleTwQuote(
      makeCtx("https://tw-stock-flow.pages.dev/api/tw-quote?type=breadth"),
      {
        fetch: hungChunkFetch,
        cache: null,
        ordinaryStocks: bigUniverse,
        now: new Date("2026-12-31T11:09:00+08:00"),
        misChunkTimeoutMs: 30,
        misBatchBudgetMs: 500,
        misRetryDelayMs: -1,
      },
    );
    const bodyHung = await resHung.json();
    t.eq("type=breadth aborts hung chunk on timeout and returns 200 when remaining coverage >=85%",
      [resHung.status, bodyHung.breadth.total],
      [200, 75]);

    // Transiently failing chunk recovers on retry and reaches 100% coverage
    let chunk1Attempts = 0;
    const retryRecoverFetch = async url => {
      if (String(url).includes("1100")) {
        chunk1Attempts++;
        if (chunk1Attempts === 1) return new Response("throttled", { status: 503 });
        return new Response(JSON.stringify({ msgArray: chunk1Rows }), { status: 200 });
      }
      return new Response(JSON.stringify({ msgArray: chunk2Rows }), { status: 200 });
    };
    const resRecovered = await handleTwQuote(
      makeCtx("https://tw-stock-flow.pages.dev/api/tw-quote?type=breadth"),
      {
        fetch: retryRecoverFetch,
        cache: null,
        ordinaryStocks: bigUniverse,
        now: new Date("2026-12-31T11:09:00+08:00"),
        misRetryDelayMs: 0,
      },
    );
    const bodyRecovered = await resRecovered.json();
    t.eq("type=breadth retries transiently failed chunk and returns complete 200 snapshot",
      [resRecovered.status, chunk1Attempts, bodyRecovered.breadth.total],
      [200, 2, 80]);

    // Stock list unavailable returns 503 with no-store
    const res503 = await handleTwQuote(
      makeCtx("https://tw-stock-flow.pages.dev/api/tw-quote?type=breadth"),
      { fetch: breadthMisFetch, cache: null, ordinaryStocks: [] },
    );
    t.eq("type=breadth returns 503 no-store when stock list is empty",
      [res503.status, res503.headers.get("Cache-Control")],
      [503, "no-store"]);

    // Upstream total failure returns 502 with no-store
    const res502 = await handleTwQuote(
      makeCtx("https://tw-stock-flow.pages.dev/api/tw-quote?type=breadth"),
      {
        fetch: async () => new Response("down", { status: 503 }),
        cache: null,
        ordinaryStocks: ordStocks,
        misRetryDelayMs: 0,
      },
    );
    t.eq("type=breadth returns 502 no-store when all MIS chunks fail",
      [res502.status, res502.headers.get("Cache-Control")],
      [502, "no-store"]);

    // Loading ordinary stocks from ASSETS.fetch("/data/stocks/index.js") + 6h isolate cache TTL
    let ordAssetFetches = 0;
    const makeOrdAssetsCtx = () => makeCtx("https://tw-stock-flow.pages.dev/api/tw-quote?type=breadth", {
      env: {
        ASSETS: {
          async fetch(req) {
            if (new URL(req.url).pathname === "/data/stocks/index.js") {
              ordAssetFetches++;
              const list = ordAssetFetches === 1
                ? '[{"code":"2330","name":"台積電","exchange":"TWSE","cap":550000},{"code":"0050","name":"台灣50","exchange":"TWSE","cap":5000}]'
                : '[{"code":"2330","name":"台積電","exchange":"TWSE","cap":550000},{"code":"2317","name":"鴻海","exchange":"TWSE","cap":250000}]';
              return new Response(`window.STOCK_LIST=${list};`, { status: 200 });
            }
            return new Response("not found", { status: 404 });
          },
        },
      },
    });
    const resAssets = await handleTwQuote(makeOrdAssetsCtx(), {
      fetch: breadthMisFetch,
      cache: null,
      now: new Date("2026-12-31T09:00:00+08:00"),
    });
    const bodyAssets = await resAssets.json();
    t.eq("type=breadth loads ordinary stock universe from ASSETS /data/stocks/index.js",
      [resAssets.status, bodyAssets.breadth.total, bodyAssets.breadth.twse.total],
      [200, 1, 1]);

    // Within 6h TTL: reuses cached ordinary stock list without re-fetching ASSETS
    const resAssetsCached = await handleTwQuote(makeOrdAssetsCtx(), {
      fetch: breadthMisFetch,
      cache: null,
      now: new Date("2026-12-31T11:00:00+08:00"),
    });
    const bodyAssetsCached = await resAssetsCached.json();
    // After 6h TTL: refreshes from ASSETS and picks up the newly added stock (2317)
    const resAssetsRefreshed = await handleTwQuote(makeOrdAssetsCtx(), {
      fetch: breadthMisFetch,
      cache: null,
      now: new Date("2026-12-31T15:05:00+08:00"),
    });
    const bodyAssetsRefreshed = await resAssetsRefreshed.json();
    t.eq("cachedOrdinaryStocks reuses isolate cache within TTL and refreshes after 6h TTL",
      [ordAssetFetches, bodyAssetsCached.breadth.total, bodyAssetsRefreshed.breadth.total],
      [2, 1, 2]);
  },
};
