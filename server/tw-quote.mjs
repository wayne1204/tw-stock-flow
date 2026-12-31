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
 *   /api/tw-quote?type=breadth                1-min cached full-market return distribution (all ordinary stocks via TWSE MIS)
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

// Yahoo Finance deprecated ^TWOII (returns HTTP 404); IX0043.TWO is the live
// TPEx Capitalization Weighted Stock Index on Yahoo v8 chart (1d range gives
// exact chartPreviousClose matching TWSE MIS otc_o00.tw).
const YAHOO_INDEX_FALLBACKS = Object.freeze({
  taiex: Object.freeze({ symbol: "^TWII", range: "5d" }),
  tpex: Object.freeze({ symbol: "IX0043.TWO", range: "1d" }),
});

const MIS_INDEX_ITEMS = Object.freeze([
  Object.freeze({ code: "t00", ex: "tse" }),
  Object.freeze({ code: "o00", ex: "otc" }),
]);

export const BREADTH_BINS = Object.freeze([
  "跌停", "<-6%", "-6~-3%", "-3~0%", "0%",
  "0~3%", "3~6%", ">6%", "漲停",
]);

const PRICE_TICKS = [
  [10, 0.01],
  [50, 0.05],
  [100, 0.1],
  [500, 0.5],
  [1000, 1],
  [Infinity, 5],
];

const CACHE_TTL_SEC = 10;
const HEATMAP_CACHE_TTL_SEC = 60;
const HEATMAP_TOP_N = 300;
const MOVER_LIMIT = 25;
const MIS_CHUNK_SIZE = 75;
const MIS_CONCURRENCY = 4;
const MIS_CHUNK_TIMEOUT_MS = 4000;
const MIS_INDEX_TIMEOUT_MS = 3500;
const MIS_BATCH_BUDGET_MS = 14000;
const MIS_RETRY_DELAY_MS = 250;
const MIS_MAX_RETRIES = 2;
const BREADTH_MIN_COVERAGE = 0.85;
const YAHOO_TIMEOUT_MS = 5000;
const STOCK_LIST_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const MIS_URL = "https://mis.twse.com.tw/stock/api/getStockInfo.jsp";

let cachedTopStocks = { list: null, fetchedAtMs: 0 };
let cachedOrdinaryStocks = { list: null, fetchedAtMs: 0 };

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

const MIS_HEADERS = {
  ...UPSTREAM_HEADERS,
  Accept: "application/json, text/javascript, */*; q=0.01",
  "Accept-Language": "zh-TW,zh;q=0.9,en;q=0.8",
  Referer: "https://mis.twse.com.tw/stock/fibest.jsp",
  "X-Requested-With": "XMLHttpRequest",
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

function tickOf(px) {
  for (const [top, tick] of PRICE_TICKS) {
    if (px < top) return tick;
  }
  return 5;
}

export function limitUpPrice(ref) {
  if (!isNum(ref) || ref <= 0) return null;
  const p = ref * 1.1;
  const t = tickOf(p);
  return round(Math.floor(p / t + 1e-6) * t, 2);
}

export function limitDownPrice(ref) {
  if (!isNum(ref) || ref <= 0) return null;
  const p = ref * 0.9;
  const t = tickOf(p);
  return round(Math.ceil(p / t - 1e-6) * t, 2);
}

export function classifyBreadthBin(close, prevClose, chgPctRaw, { limitUp = false, limitDown = false } = {}) {
  if (limitDown) return "跌停";
  if (limitUp) return "漲停";
  if (close === prevClose) return "0%";
  if (chgPctRaw < -6.0) return "<-6%";
  if (chgPctRaw < -3.0) return "-6~-3%";
  if (chgPctRaw < 0.0) return "-3~0%";
  if (chgPctRaw <= 3.0) return "0~3%";
  if (chgPctRaw <= 6.0) return "3~6%";
  return ">6%";
}

function firstPosInOrderBook(book) {
  if (typeof book !== "string") return null;
  for (const part of book.split("_")) {
    const n = parsePosNum(part);
    if (n !== null) return n;
  }
  return null;
}

export function detectLimitMove(item) {
  const { price, prevClose, high, low } = item || {};
  if (!isNum(price) || price <= 0 || !isNum(prevClose) || prevClose <= 0) {
    return { limitUp: false, limitDown: false };
  }
  const ref = round(prevClose, 2);
  if (!isNum(ref) || ref <= 0) return { limitUp: false, limitDown: false };

  const explicitUp = isNum(item.limitUpPrice) && item.limitUpPrice > ref ? item.limitUpPrice : null;
  const explicitDn = isNum(item.limitDownPrice) && item.limitDownPrice < ref ? item.limitDownPrice : null;

  const upTarget = explicitUp ?? limitUpPrice(ref);
  const dnTarget = explicitDn ?? limitDownPrice(ref);

  const atUp = isNum(upTarget) && upTarget > ref && Math.abs(price - upTarget) <= 1e-4;
  const atDn = isNum(dnTarget) && dnTarget < ref && Math.abs(price - dnTarget) <= 1e-4;

  // For quote-only MIS rows (z === "-"), only count a limit lock when the opposite
  // side of the book is empty (bid-only for limit-up, ask-only for limit-down) so
  // a lone lowball bid or highball ask never inflates 漲停/跌停 counts.
  const quoteLockUpOk = !item.quoteOnly || (Boolean(item.hasBid) && !item.hasAsk);
  const quoteLockDnOk = !item.quoteOnly || (Boolean(item.hasAsk) && !item.hasBid);

  const limitUp = atUp && quoteLockUpOk
    && (!isNum(high) || (explicitUp !== null ? high <= upTarget + 1e-4 : Math.abs(price - high) <= 1e-4));
  const limitDown = atDn && quoteLockDnOk
    && (!isNum(low) || (explicitDn !== null ? low >= dnTarget - 1e-4 : Math.abs(price - low) <= 1e-4));

  return { limitUp, limitDown };
}

function medianPct(values) {
  if (!values.length) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  const med = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return round(med, 2);
}

function summarizeBreadth(entries) {
  if (!entries.length) {
    return { total: 0, up: 0, down: 0, flat: 0, limitUp: 0, limitDown: 0, medianPct: null };
  }
  let up = 0;
  let down = 0;
  let flat = 0;
  let limitUp = 0;
  let limitDown = 0;
  const chgs = [];
  for (const e of entries) {
    if (e.dir > 0) up++;
    else if (e.dir < 0) down++;
    else flat++;
    if (e.limitUp) limitUp++;
    if (e.limitDown) limitDown++;
    chgs.push(e.chgPctRaw);
  }
  return {
    total: entries.length,
    up,
    down,
    flat,
    limitUp,
    limitDown,
    medianPct: medianPct(chgs),
  };
}

export function buildLiveBreadth(rows) {
  const entries = [];
  const counts = new Map(BREADTH_BINS.map(lbl => [lbl, 0]));
  for (const r of rows) {
    if (!r || !isNum(r.price) || r.price <= 0 || !isNum(r.prevClose) || r.prevClose <= 0) continue;
    const chgPctRaw = isNum(r.chgPctRaw) ? r.chgPctRaw : ((r.price - r.prevClose) / r.prevClose) * 100;
    const dir = r.price > r.prevClose ? 1 : r.price < r.prevClose ? -1 : 0;
    const { limitUp, limitDown } = typeof r.limitUp === "boolean" && typeof r.limitDown === "boolean"
      ? { limitUp: r.limitUp, limitDown: r.limitDown }
      : detectLimitMove(r);
    const lbl = classifyBreadthBin(r.price, r.prevClose, chgPctRaw, { limitUp, limitDown });
    counts.set(lbl, (counts.get(lbl) || 0) + 1);
    entries.push({ otc: r.otc ? 1 : 0, dir, limitUp, limitDown, chgPctRaw });
  }
  const twse = entries.filter(e => !e.otc);
  const tpex = entries.filter(e => e.otc);
  return {
    ...summarizeBreadth(entries),
    bins: BREADTH_BINS.map(label => ({ label, count: counts.get(label) || 0 })),
    twse: summarizeBreadth(twse),
    tpex: summarizeBreadth(tpex),
  };
}

/**
 * Parse one TWSE MIS msgArray item into { code, price, prevClose, chgPct, chgPctRaw, ampPct, volLots, high, low, limitUpPrice, limitDownPrice, date, timeText }.
 */
export function parseMisItem(item) {
  if (!item || typeof item !== "object") return null;
  const code = String(item.c || "").trim().toUpperCase();
  if (!CODE_RE.test(code)) return null;
  const firstBid = firstPosInOrderBook(item.b);
  const firstAsk = firstPosInOrderBook(item.a);
  const tradePrice = parsePosNum(item.z)
    ?? parsePosNum(item.trade?.z)
    ?? parsePosNum(item.pz);
  const price = tradePrice
    ?? firstBid
    ?? firstAsk
    ?? parsePosNum(item.o);
  const prevClose = parsePosNum(item.y);
  if (!isNum(price)) return null;
  const chgPctRaw = isNum(prevClose) ? ((price - prevClose) / prevClose) * 100 : null;
  const chgPct = isNum(chgPctRaw) ? round(chgPctRaw, 2) : null;
  const high = parsePosNum(item.h);
  const low = parsePosNum(item.l);
  const limUp = parsePosNum(item.u);
  const limDn = parsePosNum(item.w);
  const ampPct = isNum(high) && isNum(low) && isNum(prevClose) && high >= low
    ? round(((high - low) / prevClose) * 100, 2)
    : null;
  const volLots = parseNonNegInt(item.v);
  const rawD = String(item.d || "").trim();
  const date = /^\d{8}$/.test(rawD) ? `${rawD.slice(0, 4)}-${rawD.slice(4, 6)}-${rawD.slice(6, 8)}` : null;
  const rawT = String(item.t || "").trim();
  const timeText = /^\d{2}:\d{2}/.test(rawT) ? rawT.slice(0, 5) : null;
  return {
    code,
    price: round(price, 2),
    prevClose: round(prevClose, 2),
    chgPct,
    chgPctRaw,
    ampPct,
    volLots,
    high: round(high, 2),
    low: round(low, 2),
    limitUpPrice: round(limUp, 2),
    limitDownPrice: round(limDn, 2),
    quoteOnly: tradePrice === null,
    hasBid: firstBid !== null,
    hasAsk: firstAsk !== null,
    date,
    timeText,
  };
}

export function isTwMarketLive(quoteDate, now = new Date()) {
  if (!isTwMarketHours(now)) return false;
  if (quoteDate) {
    const today = formatTaipei(Math.floor(now.getTime() / 1000)).date;
    if (today && quoteDate !== today) return false;
  }
  return true;
}

function mergeLatestDateTime(latest, parsed) {
  if (parsed.date) {
    if (!latest.date || parsed.date > latest.date) {
      latest.date = parsed.date;
      latest.timeText = parsed.timeText || null;
    } else if (parsed.date === latest.date && parsed.timeText && (!latest.timeText || parsed.timeText > latest.timeText)) {
      latest.timeText = parsed.timeText;
    }
  } else if (!latest.date && parsed.timeText && (!latest.timeText || parsed.timeText > latest.timeText)) {
    latest.timeText = parsed.timeText;
  }
}

/**
 * Parse one TWSE MIS index item (tse_t00.tw for TAIEX, otc_o00.tw for TPEx)
 * into the same quote shape returned by parseTwQuotePayload.
 */
export function parseMisIndexItem(item, { symbol = "", now = new Date() } = {}) {
  if (!item || typeof item !== "object") return null;
  const price = parsePosNum(item.z) ?? parsePosNum(item.trade?.z) ?? parsePosNum(item.pz);
  if (!isNum(price)) return null;
  const prevClose = parsePosNum(item.y);
  const roundedPrice = round(price, 2);
  const roundedPrev = round(prevClose, 2);
  const change = isNum(roundedPrev) ? round(roundedPrice - roundedPrev, 2) : null;
  const changePct = isNum(change) && isNum(roundedPrev) && roundedPrev !== 0
    ? round((change / roundedPrev) * 100, 2)
    : null;
  const rawOpen = parsePosNum(item.o);
  const open = round(rawOpen, 2);
  const rawHigh = parsePosNum(item.h);
  const high = isNum(rawHigh)
    ? round(Math.max(rawHigh, roundedPrice, ...(isNum(open) ? [open] : [])), 2)
    : null;
  const rawLow = parsePosNum(item.l);
  const low = isNum(rawLow)
    ? round(Math.min(rawLow, roundedPrice, ...(isNum(open) ? [open] : [])), 2)
    : null;

  const tlong = Number(item.tlong);
  const time = Number.isFinite(tlong) && tlong > 0 ? Math.floor(tlong / 1000) : null;
  const fallbackDt = formatTaipei(time);
  const rawD = String(item.d || "").trim();
  const date = /^\d{8}$/.test(rawD)
    ? `${rawD.slice(0, 4)}-${rawD.slice(4, 6)}-${rawD.slice(6, 8)}`
    : fallbackDt.date;
  const rawT = String(item.t || "").trim();
  const timeText = /^\d{2}:\d{2}/.test(rawT) ? rawT.slice(0, 5) : fallbackDt.timeText;

  return {
    symbol: symbol || String(item.c || "").trim(),
    price: roundedPrice,
    prevClose: roundedPrev,
    change,
    changePct,
    open,
    high,
    low,
    volumeLots: null,
    state: isTwMarketLive(date, now) ? "regular" : "closed",
    time,
    date,
    timeText,
  };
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

async function loadTopStocks(context, nowMs = Date.now()) {
  if (cachedTopStocks.list && cachedTopStocks.list.length && (nowMs - cachedTopStocks.fetchedAtMs) < STOCK_LIST_CACHE_TTL_MS) {
    return cachedTopStocks.list;
  }
  if (!context?.env?.ASSETS?.fetch) return cachedTopStocks.list || [];
  try {
    const idxUrl = new URL("/data/stocks/index.js", context.request.url);
    const res = await context.env.ASSETS.fetch(new Request(idxUrl.toString()));
    if (!res.ok) return cachedTopStocks.list || [];
    const list = parseTopStocksFromIndexJs(await res.text());
    if (list.length) {
      cachedTopStocks = { list, fetchedAtMs: nowMs };
      return list;
    }
    return cachedTopStocks.list || [];
  } catch {
    return cachedTopStocks.list || [];
  }
}

async function loadOrdinaryStocks(context, nowMs = Date.now()) {
  if (cachedOrdinaryStocks.list && cachedOrdinaryStocks.list.length && (nowMs - cachedOrdinaryStocks.fetchedAtMs) < STOCK_LIST_CACHE_TTL_MS) {
    return cachedOrdinaryStocks.list;
  }
  if (!context?.env?.ASSETS?.fetch) return cachedOrdinaryStocks.list || [];
  try {
    const idxUrl = new URL("/data/stocks/index.js", context.request.url);
    const res = await context.env.ASSETS.fetch(new Request(idxUrl.toString()));
    if (!res.ok) return cachedOrdinaryStocks.list || [];
    const list = parseOrdinaryStocksFromIndexJs(await res.text());
    if (list.length) {
      cachedOrdinaryStocks = { list, fetchedAtMs: nowMs };
      return list;
    }
    return cachedOrdinaryStocks.list || [];
  } catch {
    return cachedOrdinaryStocks.list || [];
  }
}

function withTimeoutSignal(init, timeoutMs) {
  if (isNum(timeoutMs) && timeoutMs > 0 && typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    return { ...init, signal: AbortSignal.timeout(timeoutMs) };
  }
  return init;
}

async function fetchMisChunk(items, fetchImpl = fetch, { timeoutMs = MIS_CHUNK_TIMEOUT_MS } = {}) {
  const exCh = items.map(s => `${s.ex}_${s.code}.tw`).join("|");
  const url = `${MIS_URL}?ex_ch=${encodeURIComponent(exCh)}&json=1&delay=0`;
  const res = await fetchImpl(url, withTimeoutSignal({ headers: MIS_HEADERS }, timeoutMs));
  if (!res.ok) throw new Error(`TWSE MIS HTTP ${res.status}`);
  const data = await res.json();
  const msgArray = Array.isArray(data?.msgArray) ? data.msgArray : [];
  if (data?.rtcode && data.rtcode !== "0000" && !msgArray.length) {
    throw new Error(`TWSE MIS rtcode ${data.rtcode}`);
  }
  return msgArray;
}

async function fetchMisChunksBatched(
  items,
  fetchImpl = fetch,
  {
    concurrency = MIS_CONCURRENCY,
    chunkTimeoutMs = MIS_CHUNK_TIMEOUT_MS,
    budgetMs = MIS_BATCH_BUDGET_MS,
    retryDelayMs = MIS_RETRY_DELAY_MS,
  } = {},
) {
  const chunks = [];
  for (let i = 0; i < items.length; i += MIS_CHUNK_SIZE) {
    chunks.push(items.slice(i, i + MIS_CHUNK_SIZE));
  }
  const deadline = Date.now() + budgetMs;
  const results = [];
  const failedIndices = [];

  const minWaveMs = Math.min(300, chunkTimeoutMs);
  for (let i = 0; i < chunks.length; i += concurrency) {
    const remaining = deadline - Date.now();
    if (remaining < minWaveMs) break;
    const timeoutMs = Math.min(chunkTimeoutMs, remaining);
    const batch = chunks.slice(i, i + concurrency);
    const settled = await Promise.allSettled(batch.map(ch => fetchMisChunk(ch, fetchImpl, { timeoutMs })));
    for (let j = 0; j < settled.length; j++) {
      const idx = i + j;
      results[idx] = settled[j];
      if (settled[j].status !== "fulfilled") failedIndices.push(idx);
    }
  }

  // Bounded retry passes for transiently throttled chunks while budget allows.
  let pendingRetry = failedIndices;
  for (let attempt = 1; attempt <= MIS_MAX_RETRIES && pendingRetry.length && retryDelayMs >= 0; attempt++) {
    const delayMs = retryDelayMs * attempt;
    const remainingBeforeWait = deadline - Date.now();
    if (remainingBeforeWait < delayMs + 1000) break;
    if (delayMs > 0) {
      await new Promise(resolve => setTimeout(resolve, delayMs));
    }
    const nextFailed = [];
    const retryConcurrency = Math.min(2, concurrency);
    for (let i = 0; i < pendingRetry.length; i += retryConcurrency) {
      const remaining = deadline - Date.now();
      if (remaining < 500) break;
      const timeoutMs = Math.min(chunkTimeoutMs, remaining);
      const batchIndices = pendingRetry.slice(i, i + retryConcurrency);
      const settled = await Promise.allSettled(
        batchIndices.map(idx => fetchMisChunk(chunks[idx], fetchImpl, { timeoutMs })),
      );
      for (let j = 0; j < settled.length; j++) {
        if (settled[j].status === "fulfilled") {
          results[batchIndices[j]] = settled[j];
        } else {
          nextFailed.push(batchIndices[j]);
        }
      }
    }
    pendingRetry = nextFailed;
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
  const isIndex = sym.startsWith("^") || String(meta.instrumentType || "").toUpperCase() === "INDEX";
  if (!isIndex) {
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

async function fetchYahooQuote(
  symbol,
  fetchImpl = fetch,
  { range = "5d", timeoutMs = YAHOO_TIMEOUT_MS, outputSymbol } = {},
) {
  let lastErr = null;
  const encoded = encodeURIComponent(symbol);
  for (const host of YAHOO_HOSTS) {
    const url = `${host}/v8/finance/chart/${encoded}?interval=1d&range=${encodeURIComponent(range)}&includePrePost=false`;
    try {
      const res = await fetchImpl(url, withTimeoutSignal({ headers: UPSTREAM_HEADERS }, timeoutMs));
      if (!res.ok) {
        lastErr = new Error(`HTTP ${res.status} for ${symbol}`);
        continue;
      }
      const data = await res.json();
      return parseTwQuotePayload(data, { symbol: outputSymbol || symbol });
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

  const isKnownType = type === "index" || type === "heatmap" || type === "movers" || type === "breadth";
  if (!isKnownType && !rawCode) {
    return fail(400, "Specify type=index, type=heatmap, type=movers, type=breadth, or code=<code>");
  }

  let cacheKey = null;
  if (cache) {
    const norm = new URL(url.origin + url.pathname);
    if (isKnownType) {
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

  const now = deps.now || new Date();
  const nowMs = now.getTime();
  const fetchedAt = new Date().toISOString();
  const headers = { "Cache-Control": `public, max-age=${CACHE_TTL_SEC}` };
  const misBatchOpts = {
    chunkTimeoutMs: deps.misChunkTimeoutMs ?? MIS_CHUNK_TIMEOUT_MS,
    budgetMs: deps.misBatchBudgetMs ?? MIS_BATCH_BUDGET_MS,
    retryDelayMs: deps.misRetryDelayMs ?? MIS_RETRY_DELAY_MS,
  };
  let resp = null;

  if (type === "breadth") {
    const ordinaryStocks = Array.isArray(deps.ordinaryStocks)
      ? deps.ordinaryStocks
      : await loadOrdinaryStocks(context, nowMs);
    if (!ordinaryStocks.length) {
      return fail(503, "Stock list unavailable for live breadth");
    }
    const metaByCode = new Map(ordinaryStocks.map(s => [s.code, s]));
    const results = await fetchMisChunksBatched(ordinaryStocks, fetchImpl, misBatchOpts);
    const seen = new Set();
    const liveRows = [];
    const latest = { date: null, timeText: null };
    for (const r of results) {
      if (!r || r.status !== "fulfilled") continue;
      for (const raw of r.value) {
        const parsed = parseMisItem(raw);
        if (!parsed || seen.has(parsed.code)) continue;
        const info = metaByCode.get(parsed.code);
        if (!info || !isNum(parsed.prevClose) || parsed.prevClose <= 0) continue;
        seen.add(parsed.code);
        liveRows.push({
          ...parsed,
          otc: info.otc ? 1 : 0,
        });
        mergeLatestDateTime(latest, parsed);
      }
    }
    const minRequired = Math.ceil(ordinaryStocks.length * BREADTH_MIN_COVERAGE);
    if (!liveRows.length || liveRows.length < minRequired) {
      return fail(502, `Incomplete live full-market breadth (${liveRows.length}/${ordinaryStocks.length})`);
    }
    const breadth = buildLiveBreadth(liveRows);
    const state = isTwMarketLive(latest.date, now) ? "regular" : "closed";
    resp = json(
      { fetchedAt, date: latest.date, timeText: latest.timeText, state, scanned: breadth.total, breadth },
      200,
      { "Cache-Control": `public, max-age=${HEATMAP_CACHE_TTL_SEC}` },
    );
  } else if (type === "movers") {
    const ordinaryStocks = Array.isArray(deps.ordinaryStocks)
      ? deps.ordinaryStocks
      : await loadOrdinaryStocks(context, nowMs);
    if (!ordinaryStocks.length) {
      return fail(503, "Stock list unavailable for live movers");
    }
    const metaByCode = new Map(ordinaryStocks.map(s => [s.code, s]));
    const results = await fetchMisChunksBatched(ordinaryStocks, fetchImpl, misBatchOpts);
    const liveRows = [];
    const latest = { date: null, timeText: null };
    for (const r of results) {
      if (!r || r.status !== "fulfilled") continue;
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
        mergeLatestDateTime(latest, parsed);
      }
    }
    if (!liveRows.length) {
      return fail(502, "Failed to fetch live full-market movers");
    }
    const state = isTwMarketLive(latest.date, now) ? "regular" : "closed";
    resp = json(
      { fetchedAt, date: latest.date, timeText: latest.timeText, state, scanned: liveRows.length, movers: buildLiveMoversRankings(liveRows) },
      200,
      { "Cache-Control": `public, max-age=${HEATMAP_CACHE_TTL_SEC}` },
    );
  } else if (type === "heatmap") {
    const topStocks = Array.isArray(deps.topStocks) ? deps.topStocks : await loadTopStocks(context, nowMs);
    if (!topStocks.length) {
      return fail(503, "Stock list unavailable for heatmap snapshot");
    }
    const results = await fetchMisChunksBatched(topStocks, fetchImpl, misBatchOpts);
    const quotes = {};
    const latest = { date: null, timeText: null };
    let count = 0;
    for (const r of results) {
      if (!r || r.status !== "fulfilled") continue;
      for (const raw of r.value) {
        const parsed = parseMisItem(raw);
        if (!parsed) continue;
        quotes[parsed.code] = (parsed.ampPct !== null || parsed.volLots !== null)
          ? [parsed.price, parsed.chgPct, parsed.ampPct, parsed.volLots]
          : [parsed.price, parsed.chgPct];
        count++;
        mergeLatestDateTime(latest, parsed);
      }
    }
    if (!count) {
      return fail(502, "Failed to fetch live heatmap batch snapshot");
    }
    const state = isTwMarketLive(latest.date, now) ? "regular" : "closed";
    resp = json(
      { fetchedAt, date: latest.date, timeText: latest.timeText, state, count, quotes },
      200,
      { "Cache-Control": `public, max-age=${HEATMAP_CACHE_TTL_SEC}` },
    );
  } else if (type === "index") {
    let taiex = null;
    let tpex = null;
    try {
      const misItems = await fetchMisChunk(MIS_INDEX_ITEMS, fetchImpl, {
        timeoutMs: deps.misIndexTimeoutMs ?? MIS_INDEX_TIMEOUT_MS,
      });
      for (const raw of misItems) {
        const c = String(raw?.c || "").trim().toLowerCase();
        if (c === "t00" && !taiex) {
          taiex = parseMisIndexItem(raw, { symbol: INDEX_SYMBOLS.taiex, now });
        } else if (c === "o00" && !tpex) {
          tpex = parseMisIndexItem(raw, { symbol: INDEX_SYMBOLS.tpex, now });
        }
      }
    } catch { /* fall back to Yahoo per index below */ }

    const fallbacks = [];
    if (!taiex) {
      fallbacks.push(
        fetchYahooQuote(YAHOO_INDEX_FALLBACKS.taiex.symbol, fetchImpl, {
          range: YAHOO_INDEX_FALLBACKS.taiex.range,
          outputSymbol: INDEX_SYMBOLS.taiex,
        }).then(q => { taiex = q; }).catch(() => {}),
      );
    }
    if (!tpex) {
      fallbacks.push(
        fetchYahooQuote(YAHOO_INDEX_FALLBACKS.tpex.symbol, fetchImpl, {
          range: YAHOO_INDEX_FALLBACKS.tpex.range,
          outputSymbol: INDEX_SYMBOLS.tpex,
        }).then(q => { tpex = q; }).catch(() => {}),
      );
    }
    if (fallbacks.length) await Promise.all(fallbacks);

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
