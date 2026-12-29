/**
 * SEO verification & regression tests:
 *  - Cloudflare Pages Functions: functions/stock/[code].js & functions/sitemap.xml.js
 *  - web/robots.txt and run.sh staging
 *  - TWF.stockUrl / TWF.stockCodeFromLocation across /stock/<code>, stock.html#<code>, file://, http://localhost
 *  - All 7 HTML pages: meta description, keywords, canonical, OG/Twitter tags, valid JSON-LD, stock.html preload
 */
"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { pathToFileURL } = require("url");

const ROOT = path.join(__dirname, "..", "..");
const read = p => fs.readFileSync(path.join(ROOT, p), "utf8");
const ORIGIN = "https://tw-stock-flow.pages.dev";

const PAGE_SPECS = [
  {
    file: "index.html",
    canonical: `${ORIGIN}/`,
    schemaType: "WebApplication",
    keywords: ["台股大盤今日", "加權指數", "三大法人買賣超", "融資維持率"],
  },
  {
    file: "market.html",
    canonical: `${ORIGIN}/market`,
    schemaType: "Dataset",
    keywords: ["台股市場脈動", "產業熱力圖", "注意股", "當沖比"],
  },
  {
    file: "tpex.html",
    canonical: `${ORIGIN}/tpex`,
    schemaType: "Dataset",
    keywords: ["櫃買指數", "TPEx", "上櫃三大法人買賣超", "上櫃融資餘額"],
  },
  {
    file: "drawdown.html",
    canonical: `${ORIGIN}/drawdown`,
    schemaType: "Dataset",
    keywords: ["修正波段", "回檔", "融資殺盤", "落底訊號"],
  },
  {
    file: "stock.html",
    canonical: `${ORIGIN}/stock`,
    schemaType: "WebApplication",
    keywords: ["個股籌碼分析", "三大法人", "集保大戶", "融資維持率"],
  },
  {
    file: "screener.html",
    canonical: `${ORIGIN}/screener`,
    schemaType: "WebApplication",
    keywords: ["台股籌碼排行", "外資連買連賣", "投信連買連賣", "ETF"],
  },
  {
    file: "backtest.html",
    canonical: `${ORIGIN}/backtest`,
    schemaType: "WebApplication",
    keywords: ["籌碼條件回測", "無倖存者偏差", "Newey-West", "超額報酬"],
  },
];

function extractMeta(html, attrName, attrVal) {
  const esc = attrVal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`<meta\\s+[^>]*${attrName}=["']${esc}["'][^>]*content=["']([^"']*)["'][^>]*>`, "i");
  const m = html.match(re);
  if (m) return m[1];
  const reRev = new RegExp(`<meta\\s+[^>]*content=["']([^"']*)["'][^>]*${attrName}=["']${esc}["'][^>]*>`, "i");
  const mRev = html.match(reRev);
  return mRev ? mRev[1] : null;
}

function countTag(html, re) {
  return (html.match(re) || []).length;
}

function loadCommonTwf() {
  const src = read("web/js/common.js");
  const ctx = {
    window: {},
    document: { documentElement: {}, addEventListener: () => {} },
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
    matchMedia: () => ({ matches: false }),
    location: { protocol: "file:", pathname: "/tmp/web/index.html", hash: "" },
  };
  ctx.window = ctx;
  vm.runInNewContext(src, ctx, { filename: "web/js/common.js" });
  return ctx.TWF;
}

module.exports = {
  name: "seo — Pages Functions, sitemap, robots.txt, URL routing & HTML metadata",

  async run(t) {
    const stockFn = await import(pathToFileURL(path.join(ROOT, "functions", "stock", "[code].js")).href);
    const sitemapFn = await import(pathToFileURL(path.join(ROOT, "functions", "sitemap.xml.js")).href);

    // ── 1. functions/stock/[code].js ───────────────────────────────────────
    for (const valid of ["2330", "0050", "2881A", "2881a", "00631L", "00919", "006208"]) {
      t.ok(`CODE_RE accepts valid code "${valid}"`, stockFn.CODE_RE.test(valid));
    }
    for (const bad of ["", "123", "1234567", "2330AB", "../etc/passwd", "<script>", "2330/foo", "ABCD"]) {
      t.ok(`CODE_RE rejects invalid code "${bad}"`, !stockFn.CODE_RE.test(bad));
    }

    const sampleIndexJs = `window.STOCK_LIST=${JSON.stringify([
      { code: "2330", name: "台積電", exchange: "TWSE", end: "2026-04-10" },
      { code: "0050", name: "元大台灣50", exchange: "TWSE", end: "2026-04-10" },
      { code: "2881A", name: "富邦特", exchange: "TWSE", end: "2026-04-09" },
      { code: "6488", name: "環球晶", exchange: "TPEx", end: "2026-04-10" },
    ])};\n`;
    const parsedList = stockFn.parseStockList(sampleIndexJs);
    t.eq("parseStockList extracts all 4 stocks", parsedList.length, 4);
    t.eq("parseStockList preserves code & exchange", parsedList[3], {
      code: "6488", name: "環球晶", exchange: "TPEx", end: "2026-04-10",
    });
    t.eq("parseStockList returns [] on malformed input", stockFn.parseStockList("not valid"), []);
    t.eq("parseStockList returns [] on empty input", stockFn.parseStockList(""), []);

    t.eq("escapeHtml escapes all HTML metacharacters",
      stockFn.escapeHtml(`<script>"a"&'b'</script>`),
      "&lt;script&gt;&quot;a&quot;&amp;&#39;b&#39;&lt;/script&gt;");
    t.eq("escapeHtml handles null/undefined", stockFn.escapeHtml(null) + stockFn.escapeHtml(undefined), "");

    const rawStockHtml = read("web/stock.html");
    const rewritten2330 = stockFn.rewriteStockHtml(rawStockHtml, {
      code: "2330",
      stock: { code: "2330", name: "台積電", exchange: "TWSE" },
      origin: ORIGIN,
    });
    t.ok("rewriteStockHtml injects <base href=\"/\"> right after <head>",
      /<head[^>]*>\s*<base href="\/">/i.test(rewritten2330));
    t.eq("rewriteStockHtml does not duplicate <base> when called twice",
      countTag(stockFn.rewriteStockHtml(rewritten2330, { code: "2330", origin: ORIGIN }), /<base\s+href=/gi), 1);
    t.eq("rewriteStockHtml keeps exactly 1 <title>", countTag(rewritten2330, /<title>/gi), 1);
    t.ok("rewriteStockHtml sets per-stock <title> for 2330",
      /<title>2330 台積電 籌碼分析：[^<]*台股籌碼透鏡<\/title>/.test(rewritten2330));
    t.eq("rewriteStockHtml keeps exactly 1 meta description",
      countTag(rewritten2330, /<meta\s+[^>]*name=["']description["'][^>]*>/gi), 1);
    t.ok("rewriteStockHtml sets per-stock description with 上市 label",
      (extractMeta(rewritten2330, "name", "description") || "").includes("2330 台積電（上市）"));
    t.eq("rewriteStockHtml keeps exactly 1 canonical link",
      countTag(rewritten2330, /<link\s+[^>]*rel=["']canonical["'][^>]*>/gi), 1);
    t.ok("rewriteStockHtml sets per-stock canonical URL",
      rewritten2330.includes(`<link rel="canonical" href="${ORIGIN}/stock/2330">`));
    t.eq("rewriteStockHtml updates og:url without duplication",
      countTag(rewritten2330, /<meta\s+[^>]*property=["']og:url["'][^>]*>/gi), 1);
    t.eq("rewriteStockHtml sets og:url to /stock/2330",
      extractMeta(rewritten2330, "property", "og:url"), `${ORIGIN}/stock/2330`);
    t.ok("rewriteStockHtml sets og:title to 2330 台積電",
      (extractMeta(rewritten2330, "property", "og:title") || "").startsWith("2330 台積電 籌碼分析"));
    t.ok("rewriteStockHtml replaces <h1 id=\"title\"> text",
      /<h1\b[^>]*\bid=["']title["'][^>]*>2330 台積電 籌碼分析<\/h1>/.test(rewritten2330));

    const rewrittenTpex = stockFn.rewriteStockHtml(rawStockHtml, {
      code: "6488",
      stock: { code: "6488", name: "環球晶", exchange: "TPEx" },
      origin: ORIGIN,
    });
    t.ok("rewriteStockHtml labels TPEx stocks as 上櫃",
      (extractMeta(rewrittenTpex, "name", "description") || "").includes("6488 環球晶（上櫃）"));

    const rewrittenXss = stockFn.rewriteStockHtml(rawStockHtml, {
      code: "2330",
      stock: { code: "2330", name: `"><script>alert('xss')</script>&`, exchange: "TWSE" },
      origin: ORIGIN,
    });
    t.ok("rewriteStockHtml escapes XSS payload in <title>, meta, and <h1>",
      !rewrittenXss.includes("<script>alert('xss')</script>") &&
      rewrittenXss.includes("&quot;&gt;&lt;script&gt;alert(&#39;xss&#39;)&lt;/script&gt;&amp;"));

    // onRequestGet with mocked ASSETS
    const makeAssets = (indexStatus = 200) => ({
      async fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === "/stock.html") {
          return new Response(rawStockHtml, { status: 200, headers: { "Content-Type": "text/html" } });
        }
        if (u.pathname === "/data/stocks/index.js") {
          return indexStatus === 200
            ? new Response(sampleIndexJs, { status: 200, headers: { "Content-Type": "application/javascript" } })
            : new Response("error", { status: indexStatus });
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    const respValid = await stockFn.onRequestGet({
      params: { code: "2881a" },
      request: new Request(`${ORIGIN}/stock/2881a`),
      env: { ASSETS: makeAssets(200) },
    });
    t.eq("onRequestGet returns 200 for valid lowercase preferred code 2881a", respValid.status, 200);
    t.ok("onRequestGet sets HTML Content-Type",
      (respValid.headers.get("Content-Type") || "").includes("text/html"));
    const body2881A = await respValid.text();
    t.ok("onRequestGet normalizes 2881a to 2881A and resolves name 富邦特",
      body2881A.includes(`<link rel="canonical" href="${ORIGIN}/stock/2881A">`) &&
      body2881A.includes("<h1 id=\"title\">2881A 富邦特 籌碼分析</h1>"));

    const respInvalid = await stockFn.onRequestGet({
      params: { code: "../etc/passwd" },
      request: new Request(`${ORIGIN}/stock/bad`),
      env: { ASSETS: makeAssets(200) },
    });
    t.eq("onRequestGet returns 404 for invalid code", respInvalid.status, 404);

    // ── 2. functions/sitemap.xml.js ────────────────────────────────────────
    t.eq("escapeXml escapes XML special characters",
      sitemapFn.escapeXml(`a&b<c>"d"'e'`),
      "a&amp;b&lt;c&gt;&quot;d&quot;&apos;e&apos;");

    const xml = sitemapFn.buildSitemapXml(ORIGIN, [
      { code: "2330", name: "台積電", end: "2026-04-10" },
      { code: "0050", name: "元大台灣50", end: "2026-04-09" },
      { code: "2881a", name: "富邦特", end: "2026-04-08" },
      { code: "2881A", name: "富邦特重複", end: "2026-04-08" },
      { code: "../bad", name: "invalid", end: "2026-04-10" },
      { code: "2317", name: "鴻海", end: "not-a-date" },
    ]);
    t.ok("buildSitemapXml starts with XML declaration and urlset",
      xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n') &&
      xml.trimEnd().endsWith("</urlset>"));
    for (const p of ["/", "/market", "/tpex", "/drawdown", "/stock", "/screener", "/backtest"]) {
      t.ok(`sitemap includes core page ${p}`, xml.includes(`<loc>${ORIGIN}${p}</loc>`));
    }
    t.ok("sitemap uses latest valid date for core page <lastmod>",
      xml.includes(`<loc>${ORIGIN}/</loc><lastmod>2026-04-10</lastmod>`));
    t.ok("sitemap includes /stock/2330 with its <lastmod>",
      xml.includes(`<loc>${ORIGIN}/stock/2330</loc><lastmod>2026-04-10</lastmod>`));
    t.ok("sitemap includes /stock/0050 with its <lastmod>",
      xml.includes(`<loc>${ORIGIN}/stock/0050</loc><lastmod>2026-04-09</lastmod>`));
    t.eq("sitemap deduplicates 2881a/2881A to one /stock/2881A entry",
      countTag(xml, /\/stock\/2881A<\/loc>/g), 1);
    t.ok("sitemap omits invalid stock codes", !xml.includes("../bad"));
    t.ok("sitemap omits <lastmod> when stock end date is invalid",
      xml.includes(`<loc>${ORIGIN}/stock/2317</loc><changefreq>daily</changefreq>`));

    const xmlEscaped = sitemapFn.buildSitemapXml("https://example.com/?a=1&b=2", []);
    t.ok("buildSitemapXml XML-escapes special chars in origin",
      xmlEscaped.includes("https://example.com/?a=1&amp;b=2/"));

    const respSitemap = await sitemapFn.onRequestGet({
      request: new Request(`${ORIGIN}/sitemap.xml`),
      env: { ASSETS: makeAssets(200) },
    });
    t.eq("sitemap onRequestGet returns 200", respSitemap.status, 200);
    t.ok("sitemap onRequestGet sets application/xml Content-Type",
      (respSitemap.headers.get("Content-Type") || "").includes("application/xml"));
    t.ok("sitemap onRequestGet sets Cache-Control",
      (respSitemap.headers.get("Cache-Control") || "").includes("max-age=3600"));
    const sitemapBody = await respSitemap.text();
    t.ok("sitemap onRequestGet includes fetched stock entries",
      sitemapBody.includes(`<loc>${ORIGIN}/stock/2330</loc>`) &&
      sitemapBody.includes(`<loc>${ORIGIN}/stock/6488</loc>`));

    const respSitemapFallback = await sitemapFn.onRequestGet({
      request: new Request(`${ORIGIN}/sitemap.xml`),
      env: { ASSETS: makeAssets(500) },
    });
    t.eq("sitemap onRequestGet falls back cleanly when index.js fails", respSitemapFallback.status, 200);
    const fallbackBody = await respSitemapFallback.text();
    t.ok("sitemap fallback still lists all 7 core pages",
      fallbackBody.includes(`<loc>${ORIGIN}/</loc>`) && fallbackBody.includes(`<loc>${ORIGIN}/backtest</loc>`));

    // ── 3. web/robots.txt and run.sh staging ───────────────────────────────
    const robots = read("web/robots.txt");
    t.ok("web/robots.txt allows all crawlers",
      /User-agent:\s*\*/i.test(robots) && /Allow:\s*\//i.test(robots));
    t.ok("web/robots.txt points to sitemap.xml",
      robots.includes(`Sitemap: ${ORIGIN}/sitemap.xml`));
    const runSh = read("run.sh");
    const stagedFiles = (runSh.match(/local files=\(([^)]*)\)/) || [null, ""])[1].split(/\s+/);
    t.ok("run.sh stages robots.txt for deploy", stagedFiles.includes("robots.txt"));

    // ── 4. TWF.stockUrl & TWF.stockCodeFromLocation ────────────────────────
    const TWF = loadCommonTwf();
    t.eq("stockUrl uses /stock/<code> over https:",
      TWF.stockUrl("2330", { protocol: "https:", pathname: "/" }), "/stock/2330");
    t.eq("stockUrl uses /stock/<code> when already under /stock/ on http://localhost",
      TWF.stockUrl("2881A", { protocol: "http:", pathname: "/stock/2330" }), "/stock/2881A");
    t.eq("stockUrl falls back to stock.html#<code> over file://",
      TWF.stockUrl("2330", { protocol: "file:", pathname: "/tmp/web/index.html" }), "stock.html#2330");
    t.eq("stockUrl falls back to stock.html#<code> over http://localhost/index.html",
      TWF.stockUrl("0050", { protocol: "http:", pathname: "/index.html" }), "stock.html#0050");

    t.eq("stockCodeFromLocation parses /stock/2330",
      TWF.stockCodeFromLocation({ pathname: "/stock/2330", hash: "" }), "2330");
    t.eq("stockCodeFromLocation normalizes /stock/2881a/ and prefers pathname over hash",
      TWF.stockCodeFromLocation({ pathname: "/stock/2881a/", hash: "#0050" }), "2881A");
    t.eq("stockCodeFromLocation parses stock.html#2330",
      TWF.stockCodeFromLocation({ pathname: "/stock.html", hash: "#2330" }), "2330");
    t.eq("stockCodeFromLocation parses file:///.../stock.html#0050",
      TWF.stockCodeFromLocation({ pathname: "/Users/dev/web/stock.html", hash: "#0050" }), "0050");
    t.eq("stockCodeFromLocation returns empty string when neither path nor hash has a code",
      TWF.stockCodeFromLocation({ pathname: "/stock.html", hash: "" }), "");

    for (const jsFile of ["web/js/screener.js", "web/js/market.js", "web/js/conditions-page.js", "web/js/today.js"]) {
      const src = read(jsFile);
      t.ok(`${jsFile} uses TWF.stockUrl instead of hardcoded stock.html#`,
        !src.includes("stock.html#") && src.includes("stockUrl("));
    }

    // ── 5. All 7 HTML pages: SEO metadata, OG/Twitter, canonical, JSON-LD ──
    for (const spec of PAGE_SPECS) {
      const html = read(path.join("web", spec.file));
      const titleMatch = html.match(/<title>([^<]+)<\/title>/i);
      const title = titleMatch ? titleMatch[1].trim() : "";
      const desc = extractMeta(html, "name", "description") || "";
      const kw = extractMeta(html, "name", "keywords") || "";
      const canonicalMatch = html.match(/<link\s+[^>]*rel=["']canonical["'][^>]*href=["']([^"']+)["'][^>]*>/i);
      const canonical = canonicalMatch ? canonicalMatch[1] : null;

      t.ok(`${spec.file} has keyword-rich <title> with site brand`,
        title.length >= 15 && title.includes("台股籌碼透鏡"), title);
      t.ok(`${spec.file} has <meta name="description"> (>= 40 chars)`,
        desc.length >= 40, `len=${desc.length}`);
      t.ok(`${spec.file} has <meta name="keywords">`, kw.length >= 15);
      t.eq(`${spec.file} canonical URL matches clean path`, canonical, spec.canonical);

      t.eq(`${spec.file} has og:type=website`, extractMeta(html, "property", "og:type"), "website");
      t.eq(`${spec.file} has og:locale=zh_TW`, extractMeta(html, "property", "og:locale"), "zh_TW");
      t.eq(`${spec.file} has og:site_name=台股籌碼透鏡`, extractMeta(html, "property", "og:site_name"), "台股籌碼透鏡");
      t.eq(`${spec.file} has og:url matching canonical`, extractMeta(html, "property", "og:url"), spec.canonical);
      t.ok(`${spec.file} has og:title and og:description`,
        !!extractMeta(html, "property", "og:title") && !!extractMeta(html, "property", "og:description"));
      t.eq(`${spec.file} has twitter:card=summary`, extractMeta(html, "name", "twitter:card"), "summary");
      t.ok(`${spec.file} has twitter:title and twitter:description`,
        !!extractMeta(html, "name", "twitter:title") && !!extractMeta(html, "name", "twitter:description"));

      const ldMatch = html.match(/<script\s+type=["']application\/ld\+json["']>([\s\S]*?)<\/script>/i);
      let ld = null;
      if (ldMatch) {
        try { ld = JSON.parse(ldMatch[1].trim()); } catch { ld = null; }
      }
      t.ok(`${spec.file} has valid JSON-LD (${spec.schemaType})`,
        !!(ld && ld["@context"] === "https://schema.org" && ld["@type"] === spec.schemaType && ld.url === spec.canonical),
        ld ? `${ld["@type"]} @ ${ld.url}` : "missing or invalid JSON-LD");

      const combined = `${title} ${desc} ${kw}`;
      const missingKw = spec.keywords.filter(k => !combined.includes(k));
      t.ok(`${spec.file} targets high-volume keywords`, missingKw.length === 0,
        missingKw.length ? `missing: ${missingKw.join(", ")}` : spec.keywords.join(", "));
    }

    // stock.html inline preload handles both /stock/<code> and #<code>
    t.ok("web/stock.html inline preload matches /stock/<code> pathname and falls back to hash",
      rawStockHtml.includes("location.pathname.match(/^\\/stock\\/([0-9]{4,6}[A-Z]?)\\/?$/i)") &&
      rawStockHtml.includes("location.hash.slice(1)"));

    // ── 6. stock.js pickStock() <base href="/"> injection regression ──────
    let JSDOM = null, VirtualConsole = null;
    try { ({ JSDOM, VirtualConsole } = require("jsdom")); } catch {}
    if (JSDOM) {
      const packSrc = read("web/js/pack.js");
      const backtestSrc = read("web/js/backtest.js");
      const commonSrc = read("web/js/common.js");
      const stockSrc = read("web/js/stock.js");
      const makeMiniStock = (code, name) => ({
        code, name, exchange: "TWSE", start: "2026-04-09", end: "2026-04-10",
        daily: [
          { date: "2026-04-09", open: 100, high: 102, low: 99, close: 101, volume: 1000, foreign: 10, trust: 5, dealer: 0 },
          { date: "2026-04-10", open: 101, high: 103, low: 100, close: 102, volume: 1200, foreign: 20, trust: 5, dealer: -2 },
        ],
        holders: [], brokers: {}, brokerDaily: {},
      });
      const stockList = [
        { code: "2330", name: "台積電", exchange: "TWSE", end: "2026-04-10" },
        { code: "8888", name: "測試股", exchange: "TWSE", end: "2026-04-10" },
      ];
      const stockData = {
        "2330": makeMiniStock("2330", "台積電"),
        "8888": makeMiniStock("8888", "測試股"),
      };
      const stubScript = `<script>
        window.echarts = {
          init: () => ({
            setOption(){}, resize(){}, on(){}, off(){}, dispatchAction(){},
            getOption: () => ({}), getZr: () => ({ on(){}, off(){} }), dispose(){},
          }),
          getInstanceByDom: () => null,
        };
        window.STOCK_LIST = ${JSON.stringify(stockList)};
        window.STOCK_DATA = ${JSON.stringify(stockData)};
        window.STOCK_MOPS = {};
      </script>`;
      const testHtml = rawStockHtml
        .replace(/<link\s+rel="stylesheet"[^>]*>/g, "")
        .replace('<script src="js/pack.js"></script>', `<script>${packSrc}</script>`)
        .replace('<script src="js/backtest.js"></script>', `<script>${backtestSrc}</script>`)
        .replace('<script src="data/stocks/index.js"></script>', stubScript)
        .replace('<script src="js/common.js"></script>', `<script>${commonSrc}</script>`)
        .replace('<script src="js/stock.js"></script>', `<script>${stockSrc}</script>`)
        .replace(/<script\s+src="https:\/\/cdn\.jsdelivr\.net\/[^"]*"[^>]*><\/script>/g, "");

      const bootAt = url => {
        const errors = [];
        const vc = new VirtualConsole();
        vc.on("jsdomError", e => errors.push(e.message));
        vc.on("error", (...a) => errors.push(a.join(" ")));
        const dom = new JSDOM(testHtml, { runScripts: "dangerously", virtualConsole: vc, url });
        const { window } = dom, doc = window.document;
        const pick = code => {
          const q = doc.getElementById("q");
          q.value = code;
          q.dispatchEvent(new window.Event("change", { bubbles: true }));
        };
        return { dom, window, doc, pick, errors };
      };

      // Case A: HTTPS /stock -> /stock/8888 injects <base href="/"> once and keeps relative URLs rooted
      const httpsCase = bootAt(`${ORIGIN}/stock`);
      try {
        t.eq("https /stock starts without <base>", httpsCase.doc.querySelector("base[href]"), null);
        httpsCase.pick("8888");
        t.eq("https /stock pickStock has zero runtime errors", httpsCase.errors, []);
        t.eq("https /stock pickStock updates pathname to /stock/8888", httpsCase.window.location.pathname, "/stock/8888");
        t.eq("https /stock pickStock injects exactly one <base href=\"/\">",
          httpsCase.doc.querySelectorAll("base[href]").length, 1);
        t.eq("injected <base> href attribute is /",
          httpsCase.doc.querySelector("base[href]").getAttribute("href"), "/");
        t.eq("relative data URL resolves to /data/stocks/8888.js after /stock -> /stock/8888",
          new URL("data/stocks/8888.js", httpsCase.doc.baseURI).pathname, "/data/stocks/8888.js");
        t.eq("relative nav URL resolves to /index.html after /stock -> /stock/8888",
          new URL("index.html", httpsCase.doc.baseURI).pathname, "/index.html");
        httpsCase.pick("2330");
        t.eq("subsequent pickStock does not duplicate <base>",
          httpsCase.doc.querySelectorAll("base[href]").length, 1);
      } finally {
        httpsCase.dom.window.close();
      }

      // Case B: http://localhost/stock.html stays hash-based and does not inject <base>
      const localCase = bootAt("http://localhost/stock.html");
      try {
        localCase.pick("8888");
        t.eq("http://localhost/stock.html pickStock has zero runtime errors", localCase.errors, []);
        t.eq("http://localhost/stock.html pickStock uses hash #8888", localCase.window.location.hash, "#8888");
        t.eq("http://localhost/stock.html pickStock does not inject <base>",
          localCase.doc.querySelector("base[href]"), null);
      } finally {
        localCase.dom.window.close();
      }

      // Case C: file:///tmp/web/stock.html stays hash-based and does not inject <base>
      const fileCase = bootAt("file:///tmp/web/stock.html");
      try {
        fileCase.pick("8888");
        t.eq("file:// pickStock has zero runtime errors", fileCase.errors, []);
        t.eq("file:// pickStock does not inject <base>",
          fileCase.doc.querySelector("base[href]"), null);
      } finally {
        fileCase.dom.window.close();
      }

      // Case D: ?date=YYYY-MM-DD query parameter boots on that date, keeps canonical clean,
      // and updates URL query param when stepping dates (removing it on latest).
      const dateCase = bootAt(`${ORIGIN}/stock/8888?date=2026-04-09`);
      try {
        await new Promise(r => setTimeout(r, 30));
        t.eq("?date= boot has zero runtime errors", dateCase.errors, []);
        t.eq("?date= selects matching trading date in #d-pick",
          dateCase.doc.getElementById("d-pick").value, "2026-04-09");
        t.eq("?date= keeps canonical pinned to /stock/8888 without ?date",
          dateCase.doc.querySelector('link[rel="canonical"]').getAttribute("href"), `${ORIGIN}/stock/8888`);
        t.eq("TWF.stockUrl appends ?date= on HTTPS",
          dateCase.window.TWF.stockUrl("8888", dateCase.window.location, "2026-04-09"), "/stock/8888?date=2026-04-09");
        t.eq("TWF.stockDateFromLocation reads valid ?date=",
          dateCase.window.TWF.stockDateFromLocation(dateCase.window.location), "2026-04-09");
        t.eq("TWF.stockDateFromLocation rejects invalid ?date=",
          dateCase.window.TWF.stockDateFromLocation({ search: "?date=bad" }), "");

        // Stepping to latest strips ?date= from URL
        dateCase.doc.getElementById("d-latest").click();
        t.eq("clicking 最新 clears ?date= from search", dateCase.window.location.search, "");
        t.eq("clicking 最新 keeps pathname /stock/8888", dateCase.window.location.pathname, "/stock/8888");

        // Stepping back adds ?date=2026-04-09
        dateCase.doc.getElementById("d-prev").click();
        t.eq("clicking prev sets ?date=2026-04-09", dateCase.window.location.search, "?date=2026-04-09");
      } finally {
        dateCase.dom.window.close();
      }
    }
  },
};
