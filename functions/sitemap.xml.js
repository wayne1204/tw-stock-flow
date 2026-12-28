// GET /sitemap.xml — Dynamic XML sitemap covering all core pages and every /stock/<code>.
import { CODE_RE, parseStockList } from "./stock/[code].js";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const CORE_PAGES = [
  { path: "/", priority: "1.0", changefreq: "daily" },
  { path: "/market", priority: "0.9", changefreq: "daily" },
  { path: "/tpex", priority: "0.8", changefreq: "daily" },
  { path: "/drawdown", priority: "0.8", changefreq: "daily" },
  { path: "/stock", priority: "0.9", changefreq: "daily" },
  { path: "/screener", priority: "0.9", changefreq: "daily" },
  { path: "/backtest", priority: "0.8", changefreq: "weekly" },
];

export function escapeXml(value) {
  if (value === null || value === undefined) return "";
  return String(value).replace(/[&<>"']/g, ch => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&apos;",
  }[ch]));
}

export function buildSitemapXml(origin, stockList = []) {
  const baseOrigin = String(origin || "https://tw-stock-flow.pages.dev").replace(/\/+$/, "");
  const list = Array.isArray(stockList) ? stockList : [];

  let latestDate = "";
  for (const s of list) {
    const end = s && typeof s.end === "string" ? s.end.trim() : "";
    if (DATE_RE.test(end) && end > latestDate) latestDate = end;
  }

  const urls = [];
  for (const page of CORE_PAGES) {
    const loc = `${baseOrigin}${page.path}`;
    const lastmodTag = latestDate ? `<lastmod>${escapeXml(latestDate)}</lastmod>` : "";
    urls.push(
      `  <url><loc>${escapeXml(loc)}</loc>${lastmodTag}<changefreq>${page.changefreq}</changefreq><priority>${page.priority}</priority></url>`
    );
  }

  const seen = new Set();
  for (const s of list) {
    const raw = s && s.code !== undefined && s.code !== null ? String(s.code).trim() : "";
    if (!CODE_RE.test(raw)) continue;
    const code = raw.toUpperCase();
    if (seen.has(code)) continue;
    seen.add(code);
    const loc = `${baseOrigin}/stock/${encodeURIComponent(code)}`;
    const end = s && typeof s.end === "string" ? s.end.trim() : "";
    const lastmodTag = DATE_RE.test(end) ? `<lastmod>${escapeXml(end)}</lastmod>` : "";
    urls.push(
      `  <url><loc>${escapeXml(loc)}</loc>${lastmodTag}<changefreq>daily</changefreq><priority>0.7</priority></url>`
    );
  }

  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
    urls.join("\n") +
    "\n</urlset>\n"
  );
}

export async function onRequestGet(context) {
  const url = new URL(context.request.url);
  const origin = url.origin;
  const assets = context.env && context.env.ASSETS;

  let stockList = [];
  if (assets) {
    try {
      const resp = await assets.fetch(new Request(new URL("/data/stocks/index.js", url)));
      if (resp.ok) {
        stockList = parseStockList(await resp.text());
      }
    } catch {
      stockList = [];
    }
  }

  const xml = buildSitemapXml(origin, stockList);
  return new Response(xml, {
    status: 200,
    headers: {
      "Content-Type": "application/xml; charset=utf-8",
      "Cache-Control": "public, max-age=3600",
    },
  });
}
