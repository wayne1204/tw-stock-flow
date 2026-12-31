/**
 * Live quotes and K-bar OHLCV proxy for US index futures and semiconductor
 * benchmarks shown on index.html (大盤今日).
 *
 * Served by functions/api/us-market.js (Cloudflare Pages Function) and kept
 * here as a plain .mjs module so Node tests can import and exercise it directly.
 *
 * Endpoints (GET only):
 *   /api/us-market                          Summary quotes for all allowlisted symbols,
 *                                           each with its intraday 5m sparkline (spark, sparkRef, sparkProgress)
 *   /api/us-market?symbol=ES=F&interval=1d  Daily K-bars (1y window) + quote
 *   /api/us-market?symbol=ES=F&interval=1h  Hourly K-bars (1mo window, pre/post incl.) + quote
 *
 * No simulated data: upstream gaps stay null, and an upstream failure returns
 * an explicit error rather than fabricated figures.
 */

export const SYMBOLS = Object.freeze([
  Object.freeze({ symbol: "ES=F", name: "標普 500 期指", short: "S&P 500", kind: "future" }),
  Object.freeze({ symbol: "NQ=F", name: "那斯達克 100 期指", short: "Nasdaq 100", kind: "future" }),
  Object.freeze({ symbol: "SOXX", name: "費半 ETF", short: "SOXX", kind: "etf" }),
  Object.freeze({ symbol: "TSM",  name: "台積電 ADR", short: "TSM ADR", kind: "adr" }),
]);

const SYMBOL_MAP = new Map(SYMBOLS.map(s => [s.symbol, s]));

export const INTERVALS = Object.freeze({
  "1d": Object.freeze({ yahooInterval: "1d", range: "1y",  includePrePost: false, cacheTtl: 120 }),
  "1h": Object.freeze({ yahooInterval: "1h", range: "1mo", includePrePost: true,  cacheTtl: 10  }),
});

const QUOTE_SPEC = Object.freeze({ yahooInterval: "5m", range: "1d", includePrePost: true, cacheTtl: 10 });
// Yahoo Finance CME futures (ES=F, NQ=F) do not support range=1d or 5d (validRanges starts at 1mo)
// and return zero bars for 5m/1d. Fetch 15m/1mo and slice to the current trading session in intradaySparkOf().
const FUTURE_QUOTE_SPEC = Object.freeze({ yahooInterval: "15m", range: "1mo", includePrePost: true, cacheTtl: 10 });
const INTRADAY_SPARK_MAX = 60;
const SPARK_DAYS = 20;

const YAHOO_HOSTS = [
  "https://query1.finance.yahoo.com",
  "https://query2.finance.yahoo.com",
];

const UPSTREAM_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
    "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
  Accept: "application/json",
};

const isNum = v => typeof v === "number" && Number.isFinite(v);
const isPos = v => isNum(v) && v > 0;
const round = (v, d = 4) => (isNum(v) ? +v.toFixed(d) : null);

const OVERNIGHT_EVENING_DAYS = new Set(["Sun", "Mon", "Tue", "Wed", "Thu"]);
const OVERNIGHT_MORNING_DAYS = new Set(["Mon", "Tue", "Wed", "Thu", "Fri"]);

function isOvernightWindow(epochSec, tz = "America/New_York") {
  if (!isNum(epochSec)) return false;
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      weekday: "short",
      hour: "2-digit",
      hourCycle: "h23",
    }).formatToParts(new Date(epochSec * 1000));
    const weekday = parts.find(p => p.type === "weekday")?.value;
    const hourRaw = Number(parts.find(p => p.type === "hour")?.value);
    if (!weekday || !Number.isFinite(hourRaw)) return false;
    const hour = hourRaw % 24;
    if (hour >= 20) return OVERNIGHT_EVENING_DAYS.has(weekday);
    if (hour < 4) return OVERNIGHT_MORNING_DAYS.has(weekday);
    return false;
  } catch {
    return false;
  }
}

function sessionDate(epochSec, tz) {
  if (!isNum(epochSec)) return null;
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date(epochSec * 1000));
  } catch {
    return null;
  }
}

function sameSessionDay(tA, tB, tz) {
  if (!isNum(tA) || !isNum(tB)) return false;
  const dA = sessionDate(tA, tz);
  const dB = sessionDate(tB, tz);
  if (dA !== null && dB !== null) return dA === dB;
  return tB >= tA && tB < tA + 86400;
}

function json(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...extraHeaders,
    },
  });
}

function fail(status, error) {
  return json({ error }, status, { "Cache-Control": "no-store" });
}

/**
 * Derive trading session state from Yahoo Finance chart metadata.
 * Returns one of: "futures" | "regular" | "pre" | "post" | "overnight" | "closed".
 */
export function deriveMarketState(meta, nowSec = Math.floor(Date.now() / 1000)) {
  if (!meta || typeof meta !== "object") return "closed";
  const ctp = meta.currentTradingPeriod || {};
  const inWindow = p => p && isNum(p.start) && isNum(p.end) && p.end > p.start && nowSec >= p.start && nowSec <= p.end;
  const isFuture = meta.isCMEFuture === true || meta.instrumentType === "FUTURE";

  if (isFuture) {
    // CME's ctp.regular spans 00:00–23:59 ET including the 17:00–18:00 break and
    // weekend closures; require a recent tick rather than trusting the window alone.
    if (isNum(meta.regularMarketTime) && Math.abs(nowSec - meta.regularMarketTime) <= 900) {
      return "futures";
    }
    return "closed";
  }

  if (inWindow(ctp.regular)) return "regular";
  if (inWindow(ctp.pre)) return "pre";
  if (inWindow(ctp.post)) return "post";

  // US 24-hour / Blue Ocean overnight trading (Sun 20:00 ET – Fri 04:00 ET,
  // 20:00–04:00 ET each night). Only mark overnight when upstream actually
  // reports an overnight/extended quote (honest closed fallback otherwise).
  const tz = meta.exchangeTimezoneName || "America/New_York";
  if (isOvernightWindow(nowSec, tz)) {
    const hasExplicitOvernight =
      isPos(meta.overnightMarketPrice) ||
      (isNum(meta.overnightMarketTime) && Math.abs(nowSec - meta.overnightMarketTime) <= 3600);
    const hasFulldayOvernight =
      meta.hasPrePostMarketData === true &&
      isPos(meta.fulldayPrice) &&
      isPos(meta.regularMarketPrice) &&
      meta.fulldayPrice !== meta.regularMarketPrice &&
      (!isNum(meta.regularMarketTime) || nowSec - meta.regularMarketTime <= 4 * 86400);
    if (hasExplicitOvernight || hasFulldayOvernight) {
      return "overnight";
    }
  }
  return "closed";
}

/**
 * Parse a Yahoo Finance v8 /chart response into a normalised quote and clean
 * OHLCV bar array. Pure function so it can be unit-tested offline.
 */
export function parseChartPayload(payload, { symbol, interval = "1h", nowSec = Math.floor(Date.now() / 1000) } = {}) {
  const result = payload?.chart?.result?.[0];
  if (!result || !result.meta) {
    const desc = payload?.chart?.error?.description || "empty upstream payload";
    throw new Error(`Yahoo chart error for ${symbol || "unknown"}: ${desc}`);
  }

  const meta = result.meta;
  const sym = symbol || meta.symbol;
  const info = SYMBOL_MAP.get(sym);
  const timestamps = Array.isArray(result.timestamp) ? result.timestamp : [];
  const q = result.indicators?.quote?.[0] || {};
  const opens = q.open || [];
  const highs = q.high || [];
  const lows = q.low || [];
  const closes = q.close || [];
  const vols = q.volume || [];

  const tz = meta.exchangeTimezoneName || "America/New_York";
  const bars = [];
  for (let i = 0; i < timestamps.length; i++) {
    const t = timestamps[i];
    const o = opens[i];
    let h = highs[i];
    let l = lows[i];
    let c = closes[i];
    if (
      interval === "1d" &&
      i === timestamps.length - 1 &&
      !isPos(c) &&
      isNum(t) && isPos(o) && isPos(h) && isPos(l) &&
      isPos(meta.regularMarketPrice) &&
      sameSessionDay(t, meta.regularMarketTime, tz)
    ) {
      c = meta.regularMarketPrice;
      h = Math.max(h, c);
      l = Math.min(l, c);
    }
    if (!isNum(t) || !isPos(o) || !isPos(h) || !isPos(l) || !isPos(c)) continue;
    const ro = round(o, 4);
    const rh = round(h, 4);
    const rl = round(l, 4);
    const rc = round(c, 4);
    if (!isPos(ro) || !isPos(rh) || !isPos(rl) || !isPos(rc)) continue;
    if (rh < rl || rh < Math.max(ro, rc) || rl > Math.min(ro, rc)) continue;
    const v = isNum(vols[i]) && vols[i] >= 0 ? Math.round(vols[i]) : null;
    bars.push({ t, o: ro, h: rh, l: rl, c: rc, v });
  }

  // Yahoo appends an intra-hour live tick bar (O=H=L=C, volume=0) inside the
  // active 1h bucket. Fold it into the current hourly candle so the chart shows
  // the live price without a phantom flat candle beside it.
  if (interval === "1h" && bars.length >= 2) {
    const prev = bars[bars.length - 2];
    const last = bars[bars.length - 1];
    if (
      last.t > prev.t &&
      last.t - prev.t < 3600 &&
      last.o === last.h &&
      last.h === last.l &&
      last.l === last.c &&
      (!last.v || last.v === 0)
    ) {
      prev.c = last.c;
      prev.h = Math.max(prev.h, last.c);
      prev.l = Math.min(prev.l, last.c);
      bars.pop();
    }
  }

  const state = deriveMarketState(meta, nowSec);
  const regularPrice = isPos(meta.regularMarketPrice) ? round(meta.regularMarketPrice, 4) : null;
  const overnightPrice = isPos(meta.overnightMarketPrice) ? round(meta.overnightMarketPrice, 4) : null;
  const fulldayPrice = isPos(meta.fulldayPrice) ? round(meta.fulldayPrice, 4) : null;
  const extPrice = state === "overnight" ? (overnightPrice ?? fulldayPrice) : fulldayPrice;
  const lastClose = bars.length ? bars[bars.length - 1].c : null;
  const price = extPrice ?? regularPrice ?? lastClose;

  // Never fall back to chartPreviousClose for multi-day ranges (5d / 1mo / 1y):
  // for 5m / range=1d intraday responses, chartPreviousClose IS yesterday's close.
  let previousClose = isPos(meta.previousClose) ? round(meta.previousClose, 4) : null;
  if (previousClose === null && interval === "5m" && isPos(meta.chartPreviousClose)) {
    previousClose = round(meta.chartPreviousClose, 4);
  }
  if (previousClose === null && interval === "1d" && bars.length >= 1) {
    const lastBarT = bars[bars.length - 1].t;
    if (isNum(meta.regularMarketTime)) {
      const dLast = sessionDate(lastBarT, tz);
      const dReg = sessionDate(meta.regularMarketTime, tz);
      if (dLast !== null && dReg !== null) {
        if (dLast === dReg) {
          previousClose = bars.length >= 2 ? bars[bars.length - 2].c : null;
        } else if (dLast < dReg) {
          previousClose = bars[bars.length - 1].c;
        }
      } else if (meta.regularMarketTime >= lastBarT && meta.regularMarketTime < lastBarT + 86400) {
        previousClose = bars.length >= 2 ? bars[bars.length - 2].c : null;
      } else if (meta.regularMarketTime >= lastBarT + 86400) {
        previousClose = bars[bars.length - 1].c;
      }
    } else if (bars.length >= 2) {
      previousClose = bars[bars.length - 2].c;
    }
  }

  const hasExtendedPrice =
    (meta.hasPrePostMarketData ||
      state === "pre" ||
      state === "post" ||
      state === "overnight" ||
      (state === "closed" && isPos(extPrice) && isPos(regularPrice) && extPrice !== regularPrice)) &&
    isPos(extPrice) &&
    isPos(regularPrice) &&
    extPrice !== regularPrice;

  let change = null;
  let changePct = null;
  if (hasExtendedPrice) {
    if (state === "overnight" && isNum(meta.overnightMarketChange) && isNum(meta.overnightMarketChangePercent)) {
      change = round(meta.overnightMarketChange, 4);
      changePct = round(meta.overnightMarketChangePercent, 4);
    } else if (isNum(meta.fulldayChange) && isNum(meta.fulldayChangePercent)) {
      change = round(meta.fulldayChange, 4);
      changePct = round(meta.fulldayChangePercent, 4);
    } else {
      change = round(extPrice - regularPrice, 4);
      changePct = regularPrice !== 0 ? round(((extPrice - regularPrice) / regularPrice) * 100, 4) : null;
    }
  } else if (isPos(price) && isPos(previousClose)) {
    change = round(price - previousClose, 4);
    changePct = round((change / previousClose) * 100, 4);
  } else if (isNum(meta.fulldayChange) && isNum(meta.fulldayChangePercent)) {
    change = round(meta.fulldayChange, 4);
    changePct = round(meta.fulldayChangePercent, 4);
  }

  let regularChange = null;
  let regularChangePct = null;
  if (isPos(regularPrice) && isPos(previousClose)) {
    regularChange = round(regularPrice - previousClose, 4);
    regularChangePct = round((regularChange / previousClose) * 100, 4);
  } else if (isNum(meta.regularMarketChangePercent)) {
    regularChangePct = round(meta.regularMarketChangePercent, 4);
  }

  const lastBarT = bars.length ? bars[bars.length - 1].t : null;
  let time = isNum(meta.regularMarketTime) ? meta.regularMarketTime : lastBarT;
  if (state === "overnight" && isNum(meta.overnightMarketTime)) {
    time = meta.overnightMarketTime;
  } else if (
    (state === "pre" || state === "post" || state === "overnight") &&
    isNum(lastBarT) &&
    (!isNum(time) || lastBarT > time)
  ) {
    time = lastBarT;
  }

  const quote = {
    symbol: sym,
    name: info ? info.name : (meta.shortName || sym),
    short: info ? info.short : sym,
    kind: info ? info.kind : (meta.instrumentType === "FUTURE" ? "future" : "equity"),
    currency: meta.currency || "USD",
    price,
    previousClose,
    change,
    changePct,
    regularPrice,
    regularChange,
    regularChangePct,
    dayHigh: isNum(meta.regularMarketDayHigh) ? round(meta.regularMarketDayHigh, 4) : null,
    dayLow: isNum(meta.regularMarketDayLow) ? round(meta.regularMarketDayLow, 4) : null,
    time,
    state,
  };

  return { quote, bars };
}

async function fetchYahooChart(symbol, spec, fetchImpl) {
  const qs =
    `interval=${encodeURIComponent(spec.yahooInterval)}` +
    `&range=${encodeURIComponent(spec.range)}` +
    `&includePrePost=${spec.includePrePost ? "true" : "false"}`;

  let lastErr = null;
  for (const host of YAHOO_HOSTS) {
    const url = `${host}/v8/finance/chart/${encodeURIComponent(symbol)}?${qs}`;
    try {
      const init = { headers: UPSTREAM_HEADERS };
      if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
        init.signal = AbortSignal.timeout(8000);
      }
      const res = await fetchImpl(url, init);
      if (!res.ok) {
        lastErr = new Error(`upstream ${res.status} for ${symbol}`);
        continue;
      }
      return await res.json();
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error(`upstream fetch failed for ${symbol}`);
}

// Kept for backward-compatible unit/property tests (tests/js/prop-invariants.test.js).
const SPARK_TZ = "America/New_York";

/** The last 20 daily closes, ending on the quote's own price. */
export function sparkOf(days, quote) {
  if (!Array.isArray(days) || !days.length || !isNum(quote.price)) return null;
  const today = sessionDate(quote.time, SPARK_TZ);
  const closes = days.filter(([d]) => today === null || d < today).map(([, c]) => c);
  return closes.concat(quote.price).slice(-SPARK_DAYS);
}

/**
 * Derive an intraday sparkline from 5-minute 1d bars:
 *  - spark: <= 60 price points (first & last preserved), or null if < 2 points
 *  - sparkRef: previousClose baseline for the dotted reference line
 *  - sparkProgress: (0, 1] fraction of the active session elapsed
 */
export function intradaySparkOf(bars, meta, quote) {
  const sparkRef = quote && isPos(quote.previousClose) ? quote.previousClose : null;
  const validBars = Array.isArray(bars) ? bars.filter(b => b && isNum(b.t) && isPos(b.c)) : [];
  const ctp = (meta && meta.currentTradingPeriod) || {};
  const reg = ctp.regular;
  const hasRegWindow = !!(reg && isNum(reg.start) && isNum(reg.end) && reg.end > reg.start);
  const isFuture =
    !!(meta && (meta.isCMEFuture === true || meta.instrumentType === "FUTURE")) ||
    !!(quote && quote.kind === "future");
  const state = quote && quote.state;
  const isPostOrOvernight = !isFuture && (state === "post" || state === "overnight");

  let selected = validBars;
  let usingRegBars = false;
  if (hasRegWindow) {
    // During post-market / overnight, include regular + post-market bars so the
    // sparkline tracks extended-hours moves instead of truncating at 16:00 ET.
    const sessionBars = isPostOrOvernight
      ? validBars.filter(b => b.t >= reg.start)
      : validBars.filter(b => b.t >= reg.start && b.t <= reg.end);
    if (sessionBars.length >= 2) {
      selected = sessionBars;
      usingRegBars = !isPostOrOvernight;
    }
  }
  // CME futures payloads span 1mo; if the active session has < 2 bars (e.g. right after
  // midnight ET rollover or on a holiday), fall back to the latest 24h window rather than
  // plotting a full month of bars in an intraday sparkline.
  if (isFuture && !usingRegBars && validBars.length >= 2) {
    const lastT = validBars[validBars.length - 1].t;
    const recent = validBars.filter(b => b.t >= lastT - 86400);
    selected = recent.length >= 2 ? recent : validBars.slice(-2);
  }

  const pts = selected.map(b => b.c);
  if (quote && isPos(quote.price)) {
    const appendLive =
      state === "regular" ||
      state === "futures" ||
      state === "pre" ||
      state === "post" ||
      state === "overnight" ||
      !usingRegBars ||
      !isPos(quote.regularPrice) ||
      quote.price === quote.regularPrice;
    if (appendLive && (!pts.length || pts[pts.length - 1] !== quote.price)) {
      pts.push(quote.price);
    }
  }

  let spark = null;
  if (pts.length >= 2) {
    if (pts.length <= INTRADAY_SPARK_MAX) {
      spark = pts.map(p => round(p, 4));
    } else {
      const out = [];
      const lastIdx = pts.length - 1;
      for (let i = 0; i < INTRADAY_SPARK_MAX; i++) {
        const idx = Math.round((i * lastIdx) / (INTRADAY_SPARK_MAX - 1));
        out.push(round(pts[idx], 4));
      }
      spark = out;
    }
  }

  let sparkProgress = 1;
  if (
    quote &&
    (quote.state === "regular" || quote.state === "futures") &&
    hasRegWindow &&
    usingRegBars &&
    selected.length
  ) {
    const lastBarT = selected[selected.length - 1].t;
    const rawProg = (lastBarT - reg.start) / (reg.end - reg.start);
    sparkProgress = round(Math.max(0.08, Math.min(1, rawProg)), 4);
  }

  return { spark, sparkRef, sparkProgress };
}

/**
 * Cloudflare Pages Function handler for /api/us-market.
 */
export async function handleUsMarket(ctx, opts = {}) {
  const { request } = ctx;
  if (request.method !== "GET") return fail(405, "method not allowed");

  const url = new URL(request.url);
  const symbolParam = url.searchParams.get("symbol");
  const intervalParam = url.searchParams.get("interval");
  const fetchImpl = opts.fetchImpl || fetch;
  const nowSec = isNum(opts.nowSec) ? opts.nowSec : Math.floor(Date.now() / 1000);

  // Validate before touching cache or upstream.
  let mode = "quotes";
  let symbol = null;
  let interval = null;
  if (symbolParam !== null || intervalParam !== null) {
    mode = "bars";
    symbol = (symbolParam || "").trim().toUpperCase();
    interval = (intervalParam || "1d").trim().toLowerCase();
    if (!SYMBOL_MAP.has(symbol)) return fail(400, "unsupported symbol");
    if (!Object.prototype.hasOwnProperty.call(INTERVALS, interval)) {
      return fail(400, "unsupported interval (use 1d or 1h)");
    }
  }

  // Canonical cache key so irrelevant query params cannot bust edge cache.
  const cache = !opts.skipCache && typeof caches !== "undefined" && caches.default ? caches.default : null;
  const cacheUrl = new URL(url.origin + url.pathname);
  if (mode === "bars") {
    cacheUrl.searchParams.set("symbol", symbol);
    cacheUrl.searchParams.set("interval", interval);
  }
  const cacheKey = new Request(cacheUrl.toString(), { method: "GET" });

  if (cache) {
    try {
      const hit = await cache.match(cacheKey);
      if (hit) return hit;
    } catch {}
  }

  const fetchedAt = new Date(nowSec * 1000).toISOString();

  let response;
  if (mode === "quotes") {
    const settled = await Promise.allSettled(
      SYMBOLS.map(async s => {
        const spec = s.kind === "future" ? FUTURE_QUOTE_SPEC : QUOTE_SPEC;
        const raw = await fetchYahooChart(s.symbol, spec, fetchImpl);
        const meta = raw?.chart?.result?.[0]?.meta;
        const parsed = parseChartPayload(raw, { symbol: s.symbol, interval: spec.yahooInterval, nowSec });
        const { spark, sparkRef, sparkProgress } = intradaySparkOf(parsed.bars, meta, parsed.quote);
        return { ...parsed.quote, spark, sparkRef, sparkProgress };
      })
    );
    const quotes = settled.map((res, i) => {
      if (res.status === "fulfilled") return res.value;
      const s = SYMBOLS[i];
      return {
        symbol: s.symbol,
        name: s.name,
        short: s.short,
        kind: s.kind,
        currency: "USD",
        price: null,
        previousClose: null,
        change: null,
        changePct: null,
        regularPrice: null,
        regularChange: null,
        regularChangePct: null,
        dayHigh: null,
        dayLow: null,
        time: null,
        state: "closed",
        spark: null,
        sparkRef: null,
        sparkProgress: 1,
        error: true,
      };
    });
    if (quotes.every(q => q.error)) {
      return fail(502, "failed to load US market quotes");
    }
    response = json(
      { fetchedAt, quotes },
      200,
      { "Cache-Control": `public, max-age=10, s-maxage=${QUOTE_SPEC.cacheTtl}` }
    );
  } else {
    const spec = INTERVALS[interval];
    let parsed;
    try {
      const raw = await fetchYahooChart(symbol, spec, fetchImpl);
      parsed = parseChartPayload(raw, { symbol, interval, nowSec });
    } catch (e) {
      return fail(502, e && e.message ? e.message : "failed to load US market chart");
    }
    response = json(
      {
        symbol,
        interval,
        fetchedAt,
        quote: parsed.quote,
        bars: parsed.bars,
      },
      200,
      { "Cache-Control": `public, max-age=${Math.min(30, spec.cacheTtl)}, s-maxage=${spec.cacheTtl}` }
    );
  }

  if (cache && response.status === 200) {
    const put = cache.put(cacheKey, response.clone()).catch(() => {});
    if (typeof ctx.waitUntil === "function") ctx.waitUntil(put);
    else await put;
  }

  return response;
}
