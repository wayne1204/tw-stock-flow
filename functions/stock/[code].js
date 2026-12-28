// GET /stock/:code — SSR-like HTML injection for per-stock SEO metadata & <base href="/">
// Serves static /stock.html with per-stock <title>, meta description, OG tags, canonical URL,
// and <h1> so search engines index all 1,960+ stock pages without waiting for client JS.

export const CODE_RE = /^[0-9]{4,6}[A-Z]?$/i;

const CACHE_TTL_MS = 5 * 60 * 1000;
let cachedMap = null;
let cachedAt = 0;

export function escapeHtml(value) {
  if (value === null || value === undefined) return "";
  return String(value).replace(/[&<>"']/g, ch => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[ch]));
}

export function parseStockList(src) {
  if (typeof src !== "string" || !src) return [];
  const match = src.match(/window\.STOCK_LIST\s*=\s*(\[[\s\S]*\])\s*;?\s*$/);
  if (!match) return [];
  try {
    const parsed = JSON.parse(match[1]);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function upsertMeta(html, attrName, attrVal, content) {
  const tag = `<meta ${attrName}="${attrVal}" content="${escapeHtml(content)}">`;
  const re = new RegExp(`<meta\\s+[^>]*${attrName}=["']${attrVal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}["'][^>]*>`, "i");
  if (re.test(html)) {
    return html.replace(re, () => tag);
  }
  return html.replace(/<\/head>/i, () => `${tag}\n</head>`);
}

function upsertCanonical(html, href) {
  const tag = `<link rel="canonical" href="${escapeHtml(href)}">`;
  const re = /<link\s+[^>]*rel=["']canonical["'][^>]*>/i;
  if (re.test(html)) {
    return html.replace(re, () => tag);
  }
  return html.replace(/<\/head>/i, () => `${tag}\n</head>`);
}

export function rewriteStockHtml(html, { code, stock = null, origin = "https://tw-stock-flow.pages.dev" } = {}) {
  const normCode = String(code || "").trim().toUpperCase();
  const name = stock && stock.name ? String(stock.name).trim() : "";
  const mktLabel = stock && stock.exchange === "TPEx" ? "上櫃" : (stock && stock.exchange ? "上市" : "台股");
  const displayName = name ? `${normCode} ${name}` : normCode;
  const baseOrigin = String(origin || "https://tw-stock-flow.pages.dev").replace(/\/+$/, "");
  const canonicalUrl = `${baseOrigin}/stock/${encodeURIComponent(normCode)}`;
  const titleText = `${displayName} 籌碼分析：三大法人、融資維持率、集保大戶與分點 · 台股籌碼透鏡`;
  const descText = `${displayName}（${mktLabel}）最新個股籌碼分析：日K/週K走勢、三大法人買賣超、主力券商分點進出、集保大戶持股（>400張/>1000張）、融資餘額與維持率、當沖比、借券賣出與月營收重訊。`;
  const h1Text = `${displayName} 籌碼分析`;

  let out = String(html || "");

  if (!/<base\s+href=/i.test(out)) {
    out = out.replace(/<head([^>]*)>/i, m => `${m}\n<base href="/">`);
  }

  if (/<title>[\s\S]*?<\/title>/i.test(out)) {
    out = out.replace(/<title>[\s\S]*?<\/title>/i, () => `<title>${escapeHtml(titleText)}</title>`);
  } else {
    out = out.replace(/<\/head>/i, () => `<title>${escapeHtml(titleText)}</title>\n</head>`);
  }

  out = upsertMeta(out, "name", "description", descText);
  out = upsertMeta(out, "property", "og:title", titleText);
  out = upsertMeta(out, "property", "og:description", descText);
  out = upsertMeta(out, "property", "og:url", canonicalUrl);
  out = upsertMeta(out, "name", "twitter:title", titleText);
  out = upsertMeta(out, "name", "twitter:description", descText);
  out = upsertCanonical(out, canonicalUrl);

  out = out.replace(
    /(<h1\b[^>]*\bid=["']title["'][^>]*>)[\s\S]*?(<\/h1>)/i,
    (_, open, close) => `${open}${escapeHtml(h1Text)}${close}`
  );

  return out;
}

async function getStockMap(assets, origin) {
  const now = Date.now();
  if (cachedMap && now - cachedAt < CACHE_TTL_MS) return cachedMap;
  try {
    const resp = await assets.fetch(new Request(`${origin}/data/stocks/index.js`));
    if (!resp.ok) return cachedMap || new Map();
    const list = parseStockList(await resp.text());
    const map = new Map();
    for (const item of list) {
      if (item && item.code) {
        map.set(String(item.code).trim().toUpperCase(), item);
      }
    }
    cachedMap = map;
    cachedAt = now;
    return map;
  } catch {
    return cachedMap || new Map();
  }
}

export async function onRequestGet(context) {
  const rawCode = String(context.params && context.params.code || "").trim();
  if (!CODE_RE.test(rawCode)) {
    return new Response("Not Found", {
      status: 404,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }

  const code = rawCode.toUpperCase();
  const url = new URL(context.request.url);
  const origin = url.origin;
  const assets = context.env && context.env.ASSETS;

  const htmlResp = await assets.fetch(new Request(new URL("/stock.html", url)));
  if (!htmlResp.ok) return htmlResp;

  const [html, stockMap] = await Promise.all([
    htmlResp.text(),
    getStockMap(assets, origin),
  ]);

  const stock = stockMap.get(code) || null;
  const body = rewriteStockHtml(html, { code, stock, origin });

  const headers = new Headers(htmlResp.headers);
  headers.delete("content-length");
  headers.set("Content-Type", "text/html; charset=utf-8");
  headers.set("Cache-Control", "public, max-age=0, must-revalidate");

  return new Response(body, { status: 200, headers });
}
