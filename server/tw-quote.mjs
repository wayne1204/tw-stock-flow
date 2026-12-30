/**
 * Live price-only proxy for Taiwan indices (TAIEX / TPEx) and individual stocks
 * shown on index.html (大盤今日) and stock.html (個股籌碼).
 *
 * Served by functions/api/tw-quote.js (Cloudflare Pages Function) and kept
 * here as a plain .mjs module so Node tests can import and exercise it directly.
 *
 * Endpoints (GET only):
 *   /api/tw-quote?type=index                  Live TAIEX (^TWII) and TPEx (^TWOII) prices
 *   /api/tw-quote?type=heatmap                1-min cached batch snapshot (top 300 by cap via TWSE MIS)
 *   /api/tw-quote?type=movers                 1-min cached full-market strong movers (all ordinary stocks via TWSE MIS)
 *   /api/tw-quote?code=2330&exchange=TWSE     Live stock price (.TW for TWSE, .TWO for TPEx)
 *
 * No simulated data: upstream failures return an explicit error so the client
 * keeps displaying its official static closing price.
 */

export const CODE_RE = /^[0-9]{4,6}[A-Z]?$/i;
const ORDINARY_CODE_RE = /^[1-9]\d{3}$/;

export const INDEX_SYMBOLS = Object.freeze({
  taiex: "^TWII",
  tpex: "^TWOII",
});

const CACHE_TTL_SEC = 10;
const HEATMAP_CACHE_TTL_SEC = 60;
const HEATMAP_TOP_N = 300;
const MOVER_LIMIT = 25;
const MIS_CHUNK_SIZE = 75;
const MIS_CONCURRENCY = 6;
const MIS_URL = "https://mis.twse.com.tw/stock/api/getStockInfo.jsp";

let cachedTopStocks = null;
let cachedOrdinaryStocks = null;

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
const round = (v, d = 2) => (isNum(v) ? +v.toFixed(d) : null);

function formatTaipei(epochSec) {
  if (!isNum(epochSec)) return { date: null, timeText: null };
  try {
    const dt = new Date(epochSec * 1000);
    const date = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Taipei",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(dt);
    const timeText = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Asia/Taipei",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(dt);
    return { date, timeText };
  } catch {
    return { date: null, timeText: null };
  }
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

export function yahooSymbolFor(code, exchange) {
  const clean = String(code || "").trim().toUpperCase();
  const isOtc = String(exchange || "").trim().toUpperCase() === "TPEX";
  return `${clean}.${isOtc ? "TWO" : "TW"}`;
}

/**
 * True during Taiwan stock regular trading hours (Mon-Fri 09:00-13:35 Asia/Taipei).
 */
export function isTwMarketHours(now = new Date()) {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: "Asia/Taipei",
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).formatToParts(now);
    const get = t => parts.find(p => p.type === t)?.value || "";
    const wd = get("weekday");
    if (wd === "Sat" || wd === "Sun") return false;
    const hh = parseInt(get("hour"), 10);
    const mm = parseInt(get("minute"), 10);
    if (!Number.isFinite(hh) || !Number.isFinite(mm)) return false;
    const mins = (hh === 24 ? 0 : hh) * 60 + mm;
    return mins >= 9 * 60 && mins <= 13 * 60 + 35;
  } catch {
    return false;
  }
}

function parsePosNum(v) {
  if (typeof v === "number") return Number.isFinite(v) && v > 0 ? v : null;
  if (typeof v !== "string") return null;
  const s = v.trim();
  if (!s || s === "-") return null;
  const n = Number(s);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function parseNonNegInt(v) {
  if (typeof v === "number") return Number.isFinite(v) && v >= 0 ? Math.round(v) : null;
  if (typeof v !== "string") return null;
  const s = v.trim();
  if (!s || s === "-") return null;
  const n = Number(s);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
}

/**
 * Parse one TWSE MIS msgArray item into { code, price, chgPct, ampPct, volLots, date, timeText }.
 */
export function parseMisItem(item) {
  if (!item || typeof item !== "object") return null;
  const code = String(item.c || "").trim().toUpperCase();
  if (!CODE_RE.test(code)) return null;
  const firstBid = typeof item.b === "string" ? item.b.split("_")[0] : null;
  const price = parsePosNum(item.z)
    ?? parsePosNum(item.trade?.z)
    ?? parsePosNum(item.pz)
    ?? parsePosNum(firstBid)
    ?? parsePosNum(item.o);
  const prevClose = parsePosNum(item.y);
  if (!isNum(price)) return null;
  const chgPct = isNum(prevClose) ? round(((price - prevClose) / prevClose) * 100, 2) : null;
  const high = parsePosNum(item.h);
  const low = parsePosNum(item.l);
  const ampPct = isNum(high) && isNum(low) && isNum(prevClose) && high >= low
    ? round(((high - low) / prevClose) * 100, 2)
    : null;
  const volLots = parseNonNegInt(item.v);
  const rawD = String(item.d || "").trim();
  const date = /^\d{8}$/.test(rawD) ? `${rawD.slice(0, 4)}-${rawD.slice(4, 6)}-${rawD.slice(6, 8)}` : null;
  const rawT = String(item.t || "").trim();
  const timeText = /^\d{2}:\d{2}/.test(rawT) ? rawT.slice(0, 5) : null;
  return { code, price: round(price, 2), prevClose: round(prevClose, 2), chgPct, ampPct, volLots, date, timeText };
}

export function parseOrdinaryStocksFromIndexJs(text) {
  if (typeof text !== "string" || !text) return [];
  const m = text.match(/STOCK_LIST\s*=\s*(\[[\s\S]*\])\s*;?\s*$/);
  if (!m) return [];
  try {
    const list = JSON.parse(m[1]);
    if (!Array.isArray(list)) return [];
    return list
      .filter(s => s && ORDINARY_CODE_RE.test(String(s.code || "").trim()) && !s.delisted)
      .map(s => {
        const isOtc = String(s.exchange || "").toUpperCase() === "TPEX";
        const cap = Number(s.cap);
        return {
          code: String(s.code).trim().toUpperCase(),
          name: String(s.name || ""),
          otc: isOtc ? 1 : 0,
          ex: isOtc ? "otc" : "tse",
          cap: Number.isFinite(cap) && cap > 0 ? cap : null,
        };
      });
  } catch {
    return [];
  }
}

export function parseTopStocksFromIndexJs(text, limit = HEATMAP_TOP_N) {
  if (typeof text !== "string" || !text) return [];
  const m = text.match(/STOCK_LIST\s*=\s*(\[[\s\S]*\])\s*;?\s*$/);
  if (!m) return [];
  try {
    const list = JSON.parse(m[1]);
    if (!Array.isArray(list)) return [];
    return list
      .filter(s => s && CODE_RE.test(String(s.code || "")) && !s.delisted)
      .sort((a, b) => (Number(b.cap) || 0) - (Number(a.cap) || 0))
      .slice(0, limit)
      .map(s => ({
        code: String(s.code).toUpperCase(),
        ex: String(s.exchange || "").toUpperCase() === "TPEX" ? "otc" : "tse",
      }));
  } catch {
    return [];
  }
}

async function loadTopStocks(context) {
  if (cachedTopStocks && cachedTopStocks.length) return cachedTopStocks;
  if (!context?.env?.ASSETS?.fetch) return [];
  try {
    const idxUrl = new URL("/data/stocks/index.js", context.request.url);
    const res = await context.env.ASSETS.fetch(new Request(idxUrl.toString()));
    if (!res.ok) return [];
    const list = parseTopStocksFromIndexJs(await res.text());
    if (list.length) cachedTopStocks = list;
    return list;
  } catch {
    return [];
  }
}

async function loadOrdinaryStocks(context) {
  if (cachedOrdinaryStocks && cachedOrdinaryStocks.length) return cachedOrdinaryStocks;
  if (!context?.env?.ASSETS?.fetch) return [];
  try {
    const idxUrl = new URL("/data/stocks/index.js", context.request.url);
    const res = await context.env.ASSETS.fetch(new Request(idxUrl.toString()));
    if (!res.ok) return [];
    const list = parseOrdinaryStocksFromIndexJs(await res.text());
    if (list.length) cachedOrdinaryStocks = list;
    return list;
  } catch {
    return [];
  }
}

async function fetchMisChunk(items, fetchImpl = fetch) {
  const exCh = items.map(s => `${s.ex}_${s.code}.tw`).join("|");
  const url = `${MIS_URL}?ex_ch=${encodeURIComponent(exCh)}&json=1&delay=0`;
  const res = await fetchImpl(url, {
    headers: { ...UPSTREAM_HEADERS, Referer: "https://mis.twse.com.tw/stock/fibest.jsp" },
  });
  if (!res.ok) throw new Error(`TWSE MIS HTTP ${res.status}`);
  const data = await res.json();
  return Array.isArray(data?.msgArray) ? data.msgArray : [];
}

async function fetchMisChunksBatched(items, fetchImpl = fetch, concurrency = MIS_CONCURRENCY) {
  const chunks = [];
  for (let i = 0; i < items.length; i += MIS_CHUNK_SIZE) {
    chunks.push(items.slice(i, i + MIS_CHUNK_SIZE));
  }
  const results = [];
  for (let i = 0; i < chunks.length; i += concurrency) {
    const batch = chunks.slice(i, i + concurrency);
    const settled = await Promise.allSettled(batch.map(ch => fetchMisChunk(ch, fetchImpl)));
    results.push(...settled);
  }
  return results;
}

function buildLiveMoversRankings(rows) {
  const topPerMarket = (pred, cmp) => {
    const tw = [];
    const tp = [];
    for (const r of rows) {
      if (!pred(r)) continue;
      (r.otc ? tp : tw).push(r);
    }
    tw.sort(cmp);
    tp.sort(cmp);
    return tw.slice(0, MOVER_LIMIT).concat(tp.slice(0, MOVER_LIMIT)).sort(cmp);
  };
  return {
    gainers: topPerMarket(
      r => isNum(r.chgPct) && r.chgPct > 0,
      (a, b) => (b.chgPct - a.chgPct) || ((b.turnoverYi || 0) - (a.turnoverYi || 0)) || a.code.localeCompare(b.code),
    ),
    losers: topPerMarket(
      r => isNum(r.chgPct) && r.chgPct < 0,
      (a, b) => (a.chgPct - b.chgPct) || ((b.turnoverYi || 0) - (a.turnoverYi || 0)) || a.code.localeCompare(b.code),
    ),
    turnoverRate: topPerMarket(
      r => isNum(r.turnoverRate) && r.turnoverRate > 0,
      (a, b) => (b.turnoverRate - a.turnoverRate) || ((b.turnoverYi || 0) - (a.turnoverYi || 0)) || a.code.localeCompare(b.code),
    ),
    amplitude: topPerMarket(
      r => isNum(r.ampPct) && r.ampPct > 0,
      (a, b) => (b.ampPct - a.ampPct) || ((b.turnoverYi || 0) - (a.turnoverYi || 0)) || a.code.localeCompare(b.code),
    ),
  };
}

/**
 * Parse a Yahoo Finance v8 /chart payload into a compact live price quote.
 */
export function parseTwQuotePayload(payload, { symbol, nowSec = Math.floor(Date.now() / 1000) } = {}) {
  const result = payload?.chart?.result?.[0];
  if (!result || !result.meta) {
    const desc = payload?.chart?.error?.description || "empty upstream payload";
    throw new Error(`Yahoo chart error for ${symbol || "unknown"}: ${desc}`);
  }
  const meta = result.meta;
  const price = round(meta.regularMarketPrice, 2);
  if (!isNum(price)) {
    throw new Error(`Missing regularMarketPrice for ${symbol || meta.symbol || "unknown"}`);
  }
  const sym = symbol || meta.symbol || "";
  const reg = meta.currentTradingPeriod?.regular;
  const inRegular = !!(reg && isNum(reg.start) && isNum(reg.end) && reg.end > reg.start && nowSec >= reg.start && nowSec <= reg.end);
  const time = isNum(meta.regularMarketTime) ? meta.regularMarketTime : null;
  const { date, timeText } = formatTaipei(time);

  const q0 = result.indicators?.quote?.[0] || {};
  const timestamps = Array.isArray(result.timestamp) ? result.timestamp : [];
  const isPosNum = v => isNum(v) && v > 0;

  // Yahoo's 1m/1d endpoint occasionally returns a stale previousClose (e.g.
  // 2 trading days old for ^TWII). When multi-day daily bars are present
  // (interval=1d&range=5d), derive prevClose from the latest completed bar
  // strictly before the quote's Taipei session date, and restrict OHLCV
  // fallbacks strictly to today's bar(s).
  const barDates = timestamps.map(t => formatTaipei(t).date);
  const hasOtherDay = !!(date && barDates.some(d => d && d !== date));

  let prevFromBars = null;
  if (date && timestamps.length && Array.isArray(q0.close)) {
    for (let i = timestamps.length - 1; i >= 0; i--) {
      if (barDates[i] && barDates[i] < date && isPosNum(q0.close[i])) {
        prevFromBars = q0.close[i];
        break;
      }
    }
  }

  const isMultiDay = hasOtherDay || (typeof meta.range === "string" && meta.range !== "1d");
  const prevClose = round(
    isPosNum(prevFromBars) ? prevFromBars
      : isPosNum(meta.previousClose) ? meta.previousClose
        : (!isMultiDay && isPosNum(meta.chartPreviousClose) ? meta.chartPreviousClose : null),
    2,
  );
  const change = isNum(prevClose) ? round(price - prevClose, 2) : null;
  const changePct = isNum(change) && isNum(prevClose) && prevClose !== 0
    ? round((change / prevClose) * 100, 2) : null;

  const pickToday = arr => {
    if (!Array.isArray(arr)) return [];
    if (!isMultiDay) return arr;
    if (!date) return [];
    const out = [];
    for (let i = 0; i < timestamps.length && i < arr.length; i++) {
      if (barDates[i] === date) out.push(arr[i]);
    }
    return out;
  };

  const openArr = pickToday(q0.open);
  const firstOpen = openArr.find(isPosNum);
  const rawOpen = isPosNum(firstOpen)
    ? firstOpen
    : (isPosNum(meta.regularMarketOpen) ? meta.regularMarketOpen : null);
  const open = round(rawOpen, 2);

  const highArr = pickToday(q0.high).filter(isPosNum);
  const rawHigh = isPosNum(meta.regularMarketDayHigh)
    ? meta.regularMarketDayHigh
    : (highArr.length ? Math.max(...highArr) : null);
  const high = isNum(rawHigh)
    ? round(Math.max(rawHigh, price, ...(isNum(open) ? [open] : [])), 2)
    : null;

  const lowArr = pickToday(q0.low).filter(isPosNum);
  const rawLow = isPosNum(meta.regularMarketDayLow)
    ? meta.regularMarketDayLow
    : (lowArr.length ? Math.min(...lowArr) : null);
  const low = isNum(rawLow)
    ? round(Math.min(rawLow, price, ...(isNum(open) ? [open] : [])), 2)
    : null;

  let volumeLots = null;
  if (!sym.startsWith("^")) {
    let rawVol = null;
    if (isPosNum(meta.regularMarketVolume)) {
      rawVol = meta.regularMarketVolume;
    } else {
      const vols = pickToday(q0.volume).filter(v => isNum(v) && v >= 0);
      if (vols.length) rawVol = vols.reduce((a, b) => a + b, 0);
    }
    if (rawVol === null && meta.regularMarketVolume === 0) rawVol = 0;
    if (isNum(rawVol)) volumeLots = Math.round(rawVol / 1000);
  }

  return {
    symbol: sym,
    price,
    prevClose,
    change,
    changePct,
    open,
    high,
    low,
    volumeLots,
    state: inRegular ? "regular" : "closed",
    time,
    date,
    timeText,
  };
}

async function fetchYahooQuote(symbol, fetchImpl = fetch) {
  let lastErr = null;
  const encoded = encodeURIComponent(symbol);
  for (const host of YAHOO_HOSTS) {
    const url = `${host}/v8/finance/chart/${encoded}?interval=1d&range=5d&includePrePost=false`;
    try {
      const res = await fetchImpl(url, { headers: UPSTREAM_HEADERS });
      if (!res.ok) {
        lastErr = new Error(`HTTP ${res.status} for ${symbol}`);
        continue;
      }
      const data = await res.json();
      return parseTwQuotePayload(data, { symbol });
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error(`Upstream fetch failed for ${symbol}`);
}

export async function handleTwQuote(context, deps = {}) {
  const { request } = context;
  if (request.method !== "GET") {
    return fail(405, "Method not allowed");
  }

  const fetchImpl = deps.fetch || fetch;
  const cache = deps.cache !== undefined
    ? deps.cache
    : (typeof caches !== "undefined" && caches.default ? caches.default : null);

  const url = new URL(request.url);
  const type = (url.searchParams.get("type") || "").trim().toLowerCase();
  const rawCode = (url.searchParams.get("code") || "").trim();
  const rawExchange = (url.searchParams.get("exchange") || "").trim();

  if (type !== "index" && type !== "heatmap" && type !== "movers" && !rawCode) {
    return fail(400, "Specify type=index, type=heatmap, type=movers, or code=<code>");
  }

  let cacheKey = null;
  if (cache) {
    const norm = new URL(url.origin + url.pathname);
    if (type === "index" || type === "heatmap" || type === "movers") {
      norm.searchParams.set("type", type);
    } else {
      norm.searchParams.set("code", rawCode.toUpperCase());
      if (rawExchange) norm.searchParams.set("exchange", rawExchange.toUpperCase());
    }
    cacheKey = new Request(norm.toString(), { method: "GET" });
    try {
      const hit = await cache.match(cacheKey);
      if (hit) return hit;
    } catch { /* ignore cache errors */ }
  }

  const fetchedAt = new Date().toISOString();
  const headers = { "Cache-Control": `public, max-age=${CACHE_TTL_SEC}` };
  let resp = null;

  if (type === "movers") {
    const ordinaryStocks = Array.isArray(deps.ordinaryStocks)
      ? deps.ordinaryStocks
      : await loadOrdinaryStocks(context);
    if (!ordinaryStocks.length) {
      return fail(503, "Stock list unavailable for live movers");
    }
    const metaByCode = new Map(ordinaryStocks.map(s => [s.code, s]));
    const results = await fetchMisChunksBatched(ordinaryStocks, fetchImpl);
    const liveRows = [];
    let date = null;
    let timeText = null;
    for (const r of results) {
      if (r.status !== "fulfilled") continue;
      for (const raw of r.value) {
        const parsed = parseMisItem(raw);
        if (!parsed) continue;
        const info = metaByCode.get(parsed.code);
        if (!info) continue;
        const turnoverYi = isNum(parsed.price) && isNum(parsed.volLots)
          ? round((parsed.price * parsed.volLots) / 1e5, 2) : null;
        const turnoverRate = isNum(parsed.volLots) && isNum(info.cap) && info.cap > 0 && isNum(parsed.prevClose) && parsed.prevClose > 0
          ? round((parsed.volLots / ((info.cap * 1e5) / parsed.prevClose)) * 100, 2) : null;
        liveRows.push({
          code: parsed.code,
          name: info.name || "",
          otc: info.otc ? 1 : 0,
          close: parsed.price,
          chgPct: parsed.chgPct,
          volume: parsed.volLots,
          turnoverYi,
          turnoverRate,
          ampPct: parsed.ampPct,
        });
        if (parsed.date && (!date || parsed.date > date)) date = parsed.date;
        if (parsed.timeText && (!timeText || parsed.timeText > timeText)) timeText = parsed.timeText;
      }
    }
    if (!liveRows.length) {
      return fail(502, "Failed to fetch live full-market movers");
    }
    const state = isTwMarketHours(deps.now || new Date()) ? "regular" : "closed";
    resp = json(
      { fetchedAt, date, timeText, state, scanned: liveRows.length, movers: buildLiveMoversRankings(liveRows) },
      200,
      { "Cache-Control": `public, max-age=${HEATMAP_CACHE_TTL_SEC}` },
    );
  } else if (type === "heatmap") {
    const topStocks = Array.isArray(deps.topStocks) ? deps.topStocks : await loadTopStocks(context);
    if (!topStocks.length) {
      return fail(503, "Stock list unavailable for heatmap snapshot");
    }
    const chunks = [];
    for (let i = 0; i < topStocks.length; i += MIS_CHUNK_SIZE) {
      chunks.push(topStocks.slice(i, i + MIS_CHUNK_SIZE));
    }
    const results = await Promise.allSettled(chunks.map(ch => fetchMisChunk(ch, fetchImpl)));
    const quotes = {};
    let date = null;
    let timeText = null;
    let count = 0;
    for (const r of results) {
      if (r.status !== "fulfilled") continue;
      for (const raw of r.value) {
        const parsed = parseMisItem(raw);
        if (!parsed) continue;
        quotes[parsed.code] = (parsed.ampPct !== null || parsed.volLots !== null)
          ? [parsed.price, parsed.chgPct, parsed.ampPct, parsed.volLots]
          : [parsed.price, parsed.chgPct];
        count++;
        if (parsed.date && (!date || parsed.date > date)) date = parsed.date;
        if (parsed.timeText && (!timeText || parsed.timeText > timeText)) timeText = parsed.timeText;
      }
    }
    if (!count) {
      return fail(502, "Failed to fetch live heatmap batch snapshot");
    }
    const state = isTwMarketHours(deps.now || new Date()) ? "regular" : "closed";
    resp = json(
      { fetchedAt, date, timeText, state, count, quotes },
      200,
      { "Cache-Control": `public, max-age=${HEATMAP_CACHE_TTL_SEC}` },
    );
  } else if (type === "index") {
    const [taiexRes, tpexRes] = await Promise.allSettled([
      fetchYahooQuote(INDEX_SYMBOLS.taiex, fetchImpl),
      fetchYahooQuote(INDEX_SYMBOLS.tpex, fetchImpl),
    ]);
    const taiex = taiexRes.status === "fulfilled" ? taiexRes.value : null;
    const tpex = tpexRes.status === "fulfilled" ? tpexRes.value : null;
    if (!taiex && !tpex) {
      return fail(502, "Failed to fetch live Taiwan index quotes");
    }
    resp = json({ fetchedAt, taiex, tpex }, 200, headers);
  } else {
    if (!CODE_RE.test(rawCode)) {
      return fail(400, "Invalid stock code");
    }
    const code = rawCode.toUpperCase();
    const exchange = rawExchange ? (rawExchange.toUpperCase() === "TPEX" ? "TPEx" : "TWSE") : "";
    const primarySym = yahooSymbolFor(code, exchange || "TWSE");
    let quote = null;
    let resolvedExchange = exchange || "TWSE";
    try {
      quote = await fetchYahooQuote(primarySym, fetchImpl);
    } catch {
      if (!exchange) {
        try {
          quote = await fetchYahooQuote(yahooSymbolFor(code, "TPEx"), fetchImpl);
          resolvedExchange = "TPEx";
        } catch {
          return fail(502, `Failed to fetch live quote for ${code}`);
        }
      } else {
        return fail(502, `Failed to fetch live quote for ${code}`);
      }
    }
    resp = json({ fetchedAt, code, exchange: resolvedExchange, quote }, 200, headers);
  }

  if (cache && cacheKey) {
    try {
      const put = cache.put(cacheKey, resp.clone());
      if (context.waitUntil) context.waitUntil(put);
      else await put;
    } catch { /* ignore cache errors */ }
  }

  return resp;
}
