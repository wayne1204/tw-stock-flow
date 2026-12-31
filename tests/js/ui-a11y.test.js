/**
 * UI/UX & Accessibility acceptance and regression tests across web/css/common.css,
 * all 5 HTML pages, and interactive DOM behaviors in jsdom.
 */
"use strict";

const { read, inlinePage } = require("./page.js");
const { buildHtml: buildMarketHtml } = require("./render.test.js");

const PAGES = ["index.html", "market.html", "tpex.html", "drawdown.html", "stock.html", "screener.html", "backtest.html"];
const sleep = ms => new Promise(r => setTimeout(r, ms));

const extractStyle = html => [...html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi)].map(m => m[1]).join("\n");
const extractRootBlock = (css, selector) => {
  const re = new RegExp(`${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\{([^}]*)\\}`);
  const m = css.match(re);
  return m ? m[1] : "";
};
const parseHexTokens = block => {
  const map = {};
  for (const m of block.matchAll(/(--[\w-]+)\s*:\s*(#[0-9a-fA-F]{3,6})\b/g)) map[m[1]] = m[2];
  return map;
};
const parseColorMixTokens = block => {
  const map = {};
  for (const m of block.matchAll(/(--[\w-]+)\s*:\s*color-mix\(\s*in\s+srgb\s*,\s*(#[0-9a-fA-F]{3,6})\s+([0-9]*\.?[0-9]+)%\s*,\s*transparent\s*\)/gi)) {
    map[m[1]] = { hex: m[2], alpha: parseFloat(m[3]) / 100 };
  }
  return map;
};
const matchRule = (css, sel) => {
  const m = css.match(new RegExp(`${sel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\{([^}]*)\\}`));
  return m ? m[1] : "";
};
const compositeOver = (fgHex, alpha, bgHex) => {
  const toRgb = hex => {
    let h = hex.replace("#", "");
    if (h.length === 3) h = h.split("").map(c => c + c).join("");
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
  };
  const f = toRgb(fgHex), b = toRgb(bgHex);
  const rgb = f.map((v, i) => Math.round(v * alpha + b[i] * (1 - alpha)));
  return "#" + rgb.map(v => v.toString(16).padStart(2, "0")).join("");
};
const relLum = hex => {
  let h = hex.replace("#", "");
  if (h.length === 3) h = h.split("").map(c => c + c).join("");
  const lin = v => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  const r = lin(parseInt(h.slice(0, 2), 16) / 255);
  const g = lin(parseInt(h.slice(2, 4), 16) / 255);
  const b = lin(parseInt(h.slice(4, 6), 16) / 255);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrastRatio = (fg, bg) => {
  const l1 = relLum(fg), l2 = relLum(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
};

const HOISTED_TOKENS = [
  "--bg", "--surface", "--surface-2", "--tooltip-bg", "--row-stripe", "--line", "--line-2",
  "--ink", "--ink-2", "--ink-3", "--ink-4",
  "--c-up", "--c-down", "--err-bg", "--err-line", "--err-ink",
  "--card-shadow", "--focus-ring", "--row-hover", "--row-sel", "--axis-pointer",
  "--zoom-track", "--zoom-track-on", "--zoom-fill",
  "--c-ma5", "--c-ma20", "--c-ma60", "--c-ma240",
  "--tag-bg", "--tag-ink", "--tag-line",
  "--tag2-bg", "--tag2-ink", "--tag2-line",
  "--notice-bg", "--notice-ink", "--notice-line",
  "--punish-bg", "--punish-ink", "--punish-line"
];

const EXPECTED_LIGHT_TOKENS = {
  "--bg": "#eceae2",
  "--surface": "#fbfaf7",
  "--surface-2": "#e3e0d6",
  "--tooltip-bg": "#ffffff",
  "--row-stripe": "#f7f6f1",
  "--line": "#c6c3b6",
  "--line-2": "#dad7cb",
  "--ink": "#161613",
  "--ink-2": "#34332d",
  "--ink-3": "#57564d",
  "--ink-4": "#737167",
  "--c-up": "#b82929",
  "--c-down": "#097049",
  "--card-shadow": "0 1px 2px rgba(27,27,24,.05)",
  "--focus-ring": "#174f96",
  "--row-hover": "#f3f2ec",
  "--row-sel": "#fbeeee",
  "--axis-pointer": "#737167",
  "--zoom-track": "#a8a599",
  "--zoom-track-on": "#6f6d63",
  "--zoom-fill": "#dddad0",
  "--c-ma5": "#161613",
  "--c-ma20": "#915800",
  "--c-ma60": "#2468c4",
  "--c-ma240": "#b2407c",
  "--tag-bg": "#f7e7c8",
  "--tag-ink": "#7a4b00",
  "--tag-line": "#dfc086",
  "--tag2-bg": "#dde9f7",
  "--tag2-ink": "#174f96",
  "--tag2-line": "#9ec0e6",
  "--notice-ink": "#8a4200",
  "--punish-ink": "#b82929"
};

const EXPECTED_DARK_TOKENS = {
  "--bg": "#0d0e11",
  "--surface": "#14161a",
  "--surface-2": "#1d2026",
  "--tooltip-bg": "#22262e",
  "--row-stripe": "#16181d",
  "--line": "#2a2e36",
  "--line-2": "#1f2229",
  "--ink": "#eceef2",
  "--ink-2": "#c8cdd6",
  "--ink-3": "#99a0ab",
  "--ink-4": "#7c838f",
  "--c-up": "#f87b7b",
  "--c-down": "#2fd093",
  "--focus-ring": "#6cb2ff",
  "--axis-pointer": "#8c939f",
  "--row-hover": "#1a1d23",
  "--row-sel": "#271a1c",
  "--zoom-track": "#444954",
  "--zoom-track-on": "#8f96a3",
  "--zoom-fill": "#1c1f25",
  "--c-ma5": "#eceef2",
  "--c-ma20": "#e8a838",
  "--c-ma60": "#60a5fa",
  "--c-ma240": "#e879b9",
  "--notice-ink": "#fcd34d",
  "--punish-ink": "#fca5a5"
};

function minimalTaiexJs() {
  const rows = Array.from({ length: 10 }, (_, i) => ({
    date: `2026-12-${String(i + 10).padStart(2, "0")}`,
    open: 22000 + i * 10,
    high: 22100 + i * 10,
    low: 21950 + i * 10,
    close: 22050 + i * 10,
    turnoverYi: 3500 + i * 20,
    foreignNetYi: i % 2 ? 40 : -20,
    trustNetYi: 15,
    dealerNetYi: -5,
    marginBalanceYi: 3100 + i * 3,
    marginBalanceExEtfYi: 2900 + i * 3,
    marginRatio: 162,
    marginRatioExEtf: 163,
    foreignTxNetOI: -35000 + i * 100
  }));
  return `window.TAIEX_META=${JSON.stringify({ end: rows[rows.length - 1].date, tradingDays: rows.length })};\n` +
         `window.TAIEX_DATA=${JSON.stringify(rows)};\n`;
}

function minimalBacktestHtml() {
  const { DIMS } = require("../../pipeline/conditions.js");
  const sizes = DIMS.map(d => d.states.length);
  const total = sizes.reduce((a, b) => a * b, 1);
  const idOf = st => st.reduce((id, s, d) => id * sizes[d] + s, 0);
  const stat = (n, up, mean, ex, t) => ({
    n, up, mean, ex, t, exUp: 0.55,
    q: [-0.04, -0.01, 0.01, 0.03, 0.07],
    years: [["2024", n, up, ex]]
  });
  const mkCell = (events, up, ex, t) => ({
    events,
    span: ["2024-01-02", "2024-12-20"],
    h: [stat(events, up, ex + 0.005, ex, t), stat(events, up, ex + 0.01, ex, t), stat(events, up, ex + 0.015, ex, t)]
  });
  const cells = new Array(total).fill(null);
  cells[0] = mkCell(1000, 0.48, 0, null);
  cells[idOf([1, 1, 0, 0, 0, 0, 0])] = mkCell(420, 0.56, 0.018, 3.4);
  cells[idOf([2, 1, 0, 0, 0, 0, 0])] = mkCell(360, 0.41, -0.015, -2.9);
  const weeklyBase = mkCell(400, 0.49, 0, null);
  const data = {
    generatedAt: "2026-12-20T20:00:00",
    stocks: 40,
    span: ["2024-01-02", "2024-12-20"],
    conditions: {
      dims: DIMS.map(d => ({ key: d.key, label: d.label, weekly: !!d.weekly,
        states: d.states.map(s => ({ label: s.label, def: s.def })) })),
      horizons: [5, 20, 60],
      span: ["2024-01-02", "2024-12-20"],
      ranges: [{ key: "all", label: "全部", span: ["2024-01-02", "2024-12-20"] }],
      rules: { minTurnover: 1e7, minPrice: 10, sizeTiers: [50, 150, 450] },
      cells,
      weeklyBase,
      weeklyBases: [weeklyBase, weeklyBase, weeklyBase, weeklyBase, weeklyBase],
      lastWeek: "2024-12-20",
      today: []
    }
  };
  let html = read("backtest.html");
  const STUB = `<script>
    HTMLCanvasElement.prototype.getContext = function(){
      const noop = function(){ return this; };
      return new Proxy({ measureText: t => ({ width: String(t).length * 6.6 }),
        canvas:{width:300,height:150} }, { get:(o,k)=> k in o ? o[k] : noop });
    };
    ['clientWidth','offsetWidth'].forEach(k=>Object.defineProperty(HTMLElement.prototype,k,{get(){return 1200;}}));
    ['clientHeight','offsetHeight'].forEach(k=>Object.defineProperty(HTMLElement.prototype,k,{get(){return 400;}}));
    Element.prototype.scrollIntoView = function(){};
  </script>`;
  html = html.replace("<title>", STUB + "<title>");
  return inlinePage(html, { "data/market-backtest.js": `window.MARKET_BACKTEST=${JSON.stringify(data)};` });
}

function minimalScreenerHtml() {
  const cols = ["code", "name", "otc", "tracked", "close", "chgPct", "volume", "avgVol20", "ret5", "ret20", "ma20Pct",
    "f1", "f5", "f20", "fStreak", "t1", "t5", "t20", "tStreak", "d1", "d5",
    "m1", "m5", "mBal", "mChg5Pct", "mRatio", "mf1", "mf5", "hDate", "hChgPct", "big400Pct", "big400Chg", "totalLots"];
  const mkRow = (code, name, f5, fStreak) => {
    const r = { code, name, otc: 0, tracked: 1, close: 100, chgPct: 1, volume: 10000, avgVol20: 10000,
      ret5: 2, ret20: 4, ma20Pct: 1, f1: 100, f5, f20: f5 * 2, fStreak, t1: 10, t5: 50, t20: 100, tStreak: 1,
      d1: 0, d5: 0, m1: 0, m5: 0, mBal: 100, mChg5Pct: 0, mRatio: 160, mf1: 50, mf5: 200,
      hDate: "2026-12-18", hChgPct: 0, big400Pct: 50, big400Chg: 0, totalLots: 100000 };
    return cols.map(c => r[c]);
  };
  const data = {
    generatedAt: "2026-12-22T20:00:00",
    date: new Date().toISOString().slice(0, 10),
    cols,
    rows: [mkRow("2330", "台積電", 500, 3), mkRow("2317", "鴻海", 1200, 1), mkRow("2454", "聯發科", -300, -2)]
  };
  return inlinePage(read("screener.html"), { "data/screener.js": `window.SCREENER=${JSON.stringify(data)};` });
}

module.exports = {
  name: "UI/UX & accessibility fixes (CSS tokens, focus, touch, landmarks, sorting, CLS)",

  needs() {
    try { require.resolve("jsdom"); require.resolve("echarts/dist/echarts.min.js"); }
    catch { return "jsdom/echarts not installed — run: npm install --save-dev jsdom echarts"; }
    return null;
  },

  async run(t) {
    const commonCss = read("css/common.css");
    const pageHtmls = Object.fromEntries(PAGES.map(p => [p, read(p)]));
    const pageStyles = Object.fromEntries(PAGES.map(p => [p, extractStyle(pageHtmls[p])]));

    // ── 1. Light-theme & hoisted tokens ──────────────────────────────────
    const lightRoot = extractRootBlock(commonCss, ':root[data-theme="light"]');
    for (const [tok, want] of Object.entries(EXPECTED_LIGHT_TOKENS)) {
      const m = lightRoot.match(new RegExp(`${tok.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*:\\s*([^;]+);`));
      t.eq(`common.css light token ${tok}`, m ? m[1].trim() : null, want);
    }
    const darkRoot = extractRootBlock(commonCss, ":root");
    for (const [tok, want] of Object.entries(EXPECTED_DARK_TOKENS)) {
      const m = darkRoot.match(new RegExp(`${tok.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*:\\s*([^;]+);`));
      t.eq(`common.css dark token ${tok}`, m ? m[1].trim() : null, want);
    }
    const drawdownDarkRoot = extractRootBlock(pageStyles["drawdown.html"], ":root");
    const indexDarkRoot = extractRootBlock(pageStyles["index.html"], ":root");
    const bandOffMatch = drawdownDarkRoot.match(/--band-label-off\s*:\s*([^;]+);/);
    const idxBandOffMatch = indexDarkRoot.match(/--band-label-off\s*:\s*([^;]+);/);
    t.eq("drawdown.html dark token --band-label-off", bandOffMatch ? bandOffMatch[1].trim() : null, "#cfa3a8");
    t.eq("index.html dark token --band-label-off synced with drawdown.html", idxBandOffMatch ? idxBandOffMatch[1].trim() : null, "#cfa3a8");

    for (const tok of HOISTED_TOKENS) {
      t.ok(`common.css :root defines hoisted token ${tok}`,
        new RegExp(`${tok.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*:`).test(darkRoot) &&
        new RegExp(`${tok.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*:`).test(lightRoot));
    }
    t.ok("common.css consolidates .btn, .btn-sm, .btn-xs, and .seg-sm button",
      /\.btn\{[^}]*min-height:24px;min-width:24px/.test(commonCss) &&
      /\.btn-sm\{[^}]*min-height:24px;min-width:24px/.test(commonCss) &&
      /\.btn-xs\{[^}]*min-height:24px;min-width:24px/.test(commonCss) &&
      /\.seg-sm button\{[^}]*min-height:24px/.test(commonCss));

    for (const page of PAGES) {
      const css = pageStyles[page];
      const dupTokens = HOISTED_TOKENS.filter(tok =>
        new RegExp(`${tok.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*:`).test(css));
      t.eq(`${page} does not duplicate hoisted :root tokens`, dupTokens, []);

      const hasStandaloneBtn = /(?:^|\}|\n)\s*\.(?:btn|btn-sm|btn-xs|seg-sm\s+button)\s*(?:,|\{|:hover|:disabled)/m.test(css);
      t.ok(`${page} does not duplicate .btn/.btn-sm/.btn-xs/.seg-sm button rules`, !hasStandaloneBtn);
    }
    t.ok("screener.html uses --tag2-* for .tag and .chip.codes",
      /\.chip\.codes\{[^}]*var\(--tag2-ink\)[^}]*var\(--tag2-bg\)[^}]*var\(--tag2-line\)/.test(pageStyles["screener.html"]) &&
      /\.tag\{[^}]*var\(--tag2-bg\)[^}]*var\(--tag2-ink\)[^}]*var\(--tag2-line\)/.test(pageStyles["screener.html"]));

    {
      const tagNotice = matchRule(pageStyles["screener.html"], ".tag-notice");
      const tagPunish = matchRule(pageStyles["screener.html"], ".tag-punish");
      const bdgNotice = matchRule(pageStyles["stock.html"], ".alert-bdg.notice");
      const bdgPunish = matchRule(pageStyles["stock.html"], ".alert-bdg.punish");
      t.ok("screener.html uses --notice-* and --punish-* for .tag-notice and .tag-punish",
        tagNotice.includes("var(--notice-bg)") && tagNotice.includes("var(--notice-ink)") && tagNotice.includes("var(--notice-line)") &&
        tagPunish.includes("var(--punish-bg)") && tagPunish.includes("var(--punish-ink)") && tagPunish.includes("var(--punish-line)"));
      t.ok("stock.html uses --notice-* and --punish-* for .alert-bdg.notice and .alert-bdg.punish",
        bdgNotice.includes("var(--notice-bg)") && bdgNotice.includes("var(--notice-ink)") && bdgNotice.includes("var(--notice-line)") &&
        bdgPunish.includes("var(--punish-bg)") && bdgPunish.includes("var(--punish-ink)") && bdgPunish.includes("var(--punish-line)"));

      const rawAlertHexRe = /#(?:f59e0b|d97706|ef4444|8a4200|b82929)\b/gi;
      t.eq("screener.html has zero raw notice/punish hex colors", pageHtmls["screener.html"].match(rawAlertHexRe) || [], []);
      const marketCssNoRoot = pageStyles["market.html"].replace(/:root(?:\[data-theme="light"\])?\s*\{[^}]*\}/g, "");
      const marketBodyNoStyle = pageHtmls["market.html"].replace(/<style[^>]*>[\s\S]*?<\/style>/gi, "");
      t.eq("market.html has zero raw notice/punish hex colors outside :root tokens",
        [...(marketCssNoRoot.match(rawAlertHexRe) || []), ...(marketBodyNoStyle.match(rawAlertHexRe) || [])], []);
      const stockCssNoRoot = pageStyles["stock.html"].replace(/:root(?:\[data-theme="light"\])?\s*\{[^}]*\}/g, "");
      const stockBodyNoStyle = pageHtmls["stock.html"].replace(/<style[^>]*>[\s\S]*?<\/style>/gi, "");
      t.eq("stock.html has zero raw notice/punish hex colors outside :root tokens",
        [...(stockCssNoRoot.match(rawAlertHexRe) || []), ...(stockBodyNoStyle.match(rawAlertHexRe) || [])], []);
      t.ok("stock.html has no :root[data-theme=\"light\"] .alert-bdg override rule",
        !/:root\[data-theme="light"\]\s*\.alert-bdg/.test(pageStyles["stock.html"]));

      const commonJs = read("js/common.js");
      const stockJs = read("js/stock.js");
      t.ok("common.js readColors() exposes noticeInk and punishInk",
        /noticeInk\s*:\s*C\(['"]--notice-ink['"]\)/.test(commonJs) &&
        /punishInk\s*:\s*C\(['"]--punish-ink['"]\)/.test(commonJs));
      t.eq("stock.js has zero raw #ef4444 or #f59e0b literals",
        stockJs.match(/#(?:ef4444|f59e0b)\b/gi) || [], []);
      t.ok("stock.js uses COLORS.punishInk and COLORS.noticeInk",
        stockJs.includes("COLORS.punishInk") && stockJs.includes("COLORS.noticeInk"));

      t.ok("P2: disabled controls use opacity:.48 (.btn/.seg button in common.css, .icon-btn in stock.html)",
        /opacity\s*:\s*0?\.48\b/.test(matchRule(commonCss, ".btn:disabled,.seg button:disabled")) &&
        /opacity\s*:\s*0?\.48\b/.test(matchRule(pageStyles["stock.html"], ".icon-btn:disabled")));
      t.ok("P2: stock.html .search-pop uses var(--ink-4) border",
        /border(?:-color)?\s*:[^;]*var\(--ink-4\)/.test(matchRule(pageStyles["stock.html"], ".search-pop")));
      t.ok("P2: backtest.html .tile.dim uses opacity:.72",
        /opacity\s*:\s*0?\.72\b/.test(matchRule(pageStyles["backtest.html"], ".tile.dim")));
    }

    // ── 2. Focus rings & zero outline: none ──────────────────────────────
    t.ok("common.css defines unified :focus-visible ring with [tabindex]:not([tabindex=\"-1\"]) and controls",
      /\[tabindex\]:not\(\[tabindex="-1"\]\):focus-visible/.test(commonCss) &&
      [".btn:focus-visible", ".seg button:focus-visible", ".chip:focus-visible",
       ".pchip:focus-visible", ".icon-btn:focus-visible", ".tabs a:focus-visible"].every(s => commonCss.includes(s)) &&
      /outline:2px solid var\(--focus-ring\)/.test(commonCss));

    t.ok("common.css has zero outline:none declarations", !/outline\s*:\s*none/i.test(commonCss));
    for (const page of PAGES) {
      t.ok(`${page} <style> has zero outline:none declarations`, !/outline\s*:\s*none/i.test(pageStyles[page]));
    }

    // ── 3. Touch targets, dvh/vh, scroll-padding, motion, fonts, inputs ──
    t.ok("common.css sets touch-action:manipulation on interactive elements",
      /a,button,select,summary,\[role="button"\]\{touch-action:manipulation\}/.test(commonCss));
    t.ok("common.css includes @media (prefers-reduced-motion:reduce)",
      /@media \(prefers-reduced-motion:reduce\)[\s\S]*animation-duration:\.01ms !important[\s\S]*scroll-behavior:auto !important/.test(commonCss));

    const mobileCommon = commonCss.slice(commonCss.indexOf("@media (max-width: 720px)"));
    t.ok("common.css mobile sets scroll-padding-top and scroll-padding-bottom on html",
      /html\{scroll-padding-top:16px;scroll-padding-bottom:calc\(var\(--tabbar-h\) \+ 16px \+ env\(safe-area-inset-bottom\)\)\}/.test(mobileCommon));
    t.ok("stock.html mobile overrides scroll-padding-top for .qbar",
      /html\{scroll-padding-top:calc\(64px \+ env\(safe-area-inset-top\)\)\}/.test(pageStyles["stock.html"]));

    t.ok("stock.html .side uses dvh with vh fallback",
      /\.side\{[^}]*max-height:calc\(100vh - [^;]*\);max-height:calc\(100dvh - /.test(pageStyles["stock.html"]));
    t.ok("screener.html .tbl uses dvh with vh fallback (desktop & mobile)",
      /\.tbl\{[^}]*max-height:75vh;max-height:75dvh/.test(pageStyles["screener.html"]) &&
      /\.tbl\{[^}]*max-height:70vh;max-height:70dvh/.test(pageStyles["screener.html"]));

    t.ok("stock.html desktop >=24px & mobile/coarse compact touch targets for .icon-btn, .fav-colors button, .favs .rm, .pchip",
      /\.pchip\{[^}]*min-height:24px/.test(pageStyles["stock.html"]) &&
      /\.icon-btn\{[^}]*width:24px;height:24px/.test(pageStyles["stock.html"]) &&
      /\.fav-colors button\{[^}]*width:24px;height:24px/.test(pageStyles["stock.html"]) &&
      /\.favs .rm\{[^}]*width:24px;height:24px/.test(pageStyles["stock.html"]) &&
      /@media \(max-width: 720px\), \(pointer: coarse\)[\s\S]*\.icon-btn\{[^}]*min-width:32px;min-height:32px/.test(pageStyles["stock.html"]) &&
      /@media \(max-width: 720px\), \(pointer: coarse\)[\s\S]*\.fav-colors button\{[^}]*width:32px;height:32px/.test(pageStyles["stock.html"]) &&
      /@media \(max-width: 720px\), \(pointer: coarse\)[\s\S]*\.favs \.rm\{[^}]*min-width:32px;min-height:32px/.test(pageStyles["stock.html"]));
    t.ok("index.html desktop >=24px & mobile/coarse compact touch target for .us-refresh",
      /\.us-refresh\{[^}]*min-height:24px/.test(pageStyles["index.html"]) &&
      /@media \(max-width: 720px\), \(pointer: coarse\)[\s\S]*\.us-refresh\{[^}]*min-height:30px/.test(pageStyles["index.html"]));
    t.ok("common.css mobile/coarse sets compact touch targets for .btn, .seg, .chart-float, chips, watchlist & market.html controls",
      /@media \(max-width: 720px\), \(pointer: coarse\)\{[^}]*\.btn\{min-height:34px;min-width:34px\}[^}]*\.btn-sm,\.seg button\{min-height:32px;min-width:0\}[^}]*\.btn-xs,\.seg-sm button,\.chip,\.pchip\{min-height:28px;min-width:0\}/.test(commonCss) &&
      /\.chart-float\.seg-sm button\{min-width:0;min-height:26px/.test(commonCss) &&
      /\.wl-chip,\.wl-signin,\.wl-cancel,\.wl-signout\{min-height:32px;min-width:0\}/.test(commonCss) &&
      /\.wl-manage\{min-height:32px/.test(commonCss));

    t.ok("common.css fits 5 tabs cleanly at 320px/375px mobile without sub-12px font",
      /\.tabs a\{[^}]*flex:1 1 0;min-width:0[^}]*font-size:12px[^}]*overflow:hidden;text-overflow:ellipsis/.test(mobileCommon) &&
      /@media \(max-width: 420px\)\{\s*\.tab-long\{display:none\}\s*\}/.test(commonCss));

    t.ok("stock.html mobile #qbar-jump a uses compact touch targets without squeezing price",
      /\.qbar-jump a\{[^}]*min-height:36px;min-width:34px/.test(pageStyles["stock.html"]) &&
      /\.qbar-px\{[^}]*overflow:hidden;text-overflow:ellipsis/.test(pageStyles["stock.html"]));

    t.ok("stock.js maLegend omits numeric values on narrow viewports so legend never wraps over K-lines",
      /const maLegend = \(\) => \{[\s\S]*?if\(L\.narrow\) return n;/.test(read("js/stock.js")));

    t.ok("mobile inputs use 16px font-size with compact height across pages",
      /\.date-pick input\{[^}]*font-size:16px;height:34px;min-height:34px/.test(pageStyles["index.html"]) &&
      /\.tbl-search\{font-size:16px;height:34px;min-height:34px/.test(pageStyles["market.html"]) &&
      /\.date-pick input\{[^}]*font-size:16px;height:34px;min-height:34px/.test(pageStyles["drawdown.html"]) &&
      /\.sortbar select\{[^}]*font-size:16px;height:36px;min-height:36px/.test(pageStyles["drawdown.html"]) &&
      /\.fav-edit input\{font-size:16px;height:34px;min-height:34px/.test(pageStyles["stock.html"]) &&
      /\.filters input\[type=search\]\{[^}]*font-size:16px;height:36px/.test(pageStyles["screener.html"]) &&
      /\.stock-pick input\{font-size:16px;height:36px;min-height:36px/.test(pageStyles["backtest.html"]));

    for (const [name, css] of [["css/common.css", commonCss], ...PAGES.map(p => [p, pageStyles[p]])]) {
      const sub12 = [...css.matchAll(/font-size\s*:\s*([0-9]*\.?[0-9]+)\s*px/gi)]
        .map(m => parseFloat(m[1])).filter(v => v < 12);
      t.eq(`${name} has zero CSS font-size < 12px`, sub12, []);
    }

    // ── 3b. WCAG AA 4.5:1 light-theme contrast & M1/M4/L1/L2 CSS checks ──
    const checkComposited = (label, fg, tint, alpha, base, minRatio) => {
      const bg = tint && base ? compositeOver(tint, alpha, base) : null;
      const ratio = fg && bg ? contrastRatio(fg, bg) : 0;
      t.ok(`${label} (${fg} on ${bg}) >= ${minRatio}:1`, ratio >= minRatio, `${ratio.toFixed(2)}:1`);
    };
    {
      const lightMap = {
        ...parseHexTokens(lightRoot),
        ...parseHexTokens(extractRootBlock(pageStyles["stock.html"], ':root[data-theme="light"]'))
      };
      const pairs = [
        ["--ink", "--surface"], ["--ink-2", "--surface"], ["--ink-3", "--surface"], ["--ink-4", "--surface"],
        ["--ink-3", "--bg"], ["--ink-3", "--surface-2"], ["--ink-3", "--row-hover"],
        ["--c-up", "--surface"], ["--c-down", "--surface"],
        ["--c-ma20", "--surface"], ["--c-ma60", "--surface"], ["--c-ma240", "--surface"],
        ["--tag-ink", "--tag-bg"], ["--tag2-ink", "--tag2-bg"], ["--err-ink", "--err-bg"],
        ["--notice-ink", "--surface"], ["--punish-ink", "--surface"],
        ["--gc-amber", "--surface-2"]
      ];
      for (const [fg, bg] of pairs) {
        const c1 = lightMap[fg], c2 = lightMap[bg];
        const ratio = c1 && c2 ? contrastRatio(c1, c2) : 0;
        t.ok(`WCAG AA contrast ${fg} (${c1}) on ${bg} (${c2}) >= 4.5:1`,
          ratio >= 4.5, `${ratio.toFixed(2)}:1`);
      }
      const lightMix = parseColorMixTokens(lightRoot);
      const lightNotice = lightMix["--notice-bg"];
      const lightPunish = lightMix["--punish-bg"];
      for (const baseTok of ["--surface", "--row-hover", "--bg"]) {
        checkComposited(`WCAG AA light contrast --notice-ink on --notice-bg over ${baseTok}`,
          lightMap["--notice-ink"], lightNotice && lightNotice.hex, lightNotice && lightNotice.alpha, lightMap[baseTok], 4.5);
        checkComposited(`WCAG AA light contrast --punish-ink on --punish-bg over ${baseTok}`,
          lightMap["--punish-ink"], lightPunish && lightPunish.hex, lightPunish && lightPunish.alpha, lightMap[baseTok], 4.5);
      }
      checkComposited("WCAG AA light contrast punishAreas (--punish-ink on 10% --punish-ink over --surface)",
        lightMap["--punish-ink"], lightMap["--punish-ink"], 0.10, lightMap["--surface"], 4.5);

      t.ok("stock.html has no scroll-margin-top stacking on scroll-padding-top",
        !/scroll-margin-top/.test(pageStyles["stock.html"]));
      t.ok("screener.html .stk .rk uses var(--ink-3) and sticky header uses 29px",
        /\.stk \.rk\{[^}]*color:var\(--ink-3\)/.test(pageStyles["screener.html"]) &&
        /thead tr\.grp th\{[^}]*height:29px/.test(pageStyles["screener.html"]) &&
        /thead tr:last-child th\{top:29px\}/.test(pageStyles["screener.html"]));
      t.ok("index.html uses .us-card.us-skel .k selector",
        /\.us-card\.us-skel \.k,\.us-card\.us-skel \.v,\.us-card\.us-skel \.n/.test(pageStyles["index.html"]));
    }

    // ── 3c. WCAG AA/AAA dark-theme contrast & chart token checks ──────────
    {
      const darkMap = {
        ...parseHexTokens(darkRoot),
        ...parseHexTokens(extractRootBlock(pageStyles["stock.html"], ":root")),
        ...parseHexTokens(drawdownDarkRoot)
      };
      const indexDarkMap = { ...darkMap, ...parseHexTokens(indexDarkRoot) };
      const marketDarkMap = { ...darkMap, ...parseHexTokens(extractRootBlock(pageStyles["market.html"], ":root")) };
      const tpexDarkMap = { ...darkMap, ...parseHexTokens(extractRootBlock(pageStyles["tpex.html"], ":root")) };

      // High-legibility dark ink hierarchy (primary >= 10:1 without pure #fff glare, ink-2 >= 7:1)
      t.ok(`dark --ink (${darkMap["--ink"]}) avoids harsh pure #ffffff glare`,
        darkMap["--ink"] && darkMap["--ink"].toLowerCase() !== "#ffffff" && relLum(darkMap["--ink"]) < 0.96);
      for (const bg of ["--bg", "--surface", "--surface-2", "--tooltip-bg", "--row-hover", "--row-sel"]) {
        const ratio = contrastRatio(darkMap["--ink"], darkMap[bg]);
        t.ok(`WCAG dark primary --ink (${darkMap["--ink"]}) on ${bg} (${darkMap[bg]}) >= 10.0:1`,
          ratio >= 10.0, `${ratio.toFixed(2)}:1`);
      }
      for (const bg of ["--bg", "--surface", "--surface-2", "--tooltip-bg", "--row-hover"]) {
        const ratio = contrastRatio(darkMap["--ink-2"], darkMap[bg]);
        t.ok(`WCAG dark secondary --ink-2 (${darkMap["--ink-2"]}) on ${bg} (${darkMap[bg]}) >= 7.0:1`,
          ratio >= 7.0, `${ratio.toFixed(2)}:1`);
      }

      // Preserve Taiwan market color semantics: RED = up/gain, GREEN = down/loss
      const hexRgb = h => {
        const s = h.replace("#", "");
        return [parseInt(s.slice(0, 2), 16), parseInt(s.slice(2, 4), 16), parseInt(s.slice(4, 6), 16)];
      };
      const [upR, upG, upB] = hexRgb(darkMap["--c-up"]);
      const [dnR, dnG, dnB] = hexRgb(darkMap["--c-down"]);
      t.ok("Taiwan semantics preserved in dark mode (--c-up is red-dominant, --c-down is green-dominant)",
        upR > upG && upR > upB && dnG > dnR && dnG > dnB);

      const darkTextPairs = [
        ["--ink-3", "--surface"], ["--ink-3", "--bg"], ["--ink-3", "--surface-2"],
        ["--ink-3", "--tooltip-bg"], ["--ink-3", "--row-hover"], ["--ink-3", "--row-stripe"],
        ["--c-up", "--surface"], ["--c-up", "--surface-2"], ["--c-up", "--row-hover"], ["--c-up", "--row-sel"], ["--c-up", "--tooltip-bg"],
        ["--c-down", "--surface"], ["--c-down", "--surface-2"], ["--c-down", "--row-hover"], ["--c-down", "--row-sel"], ["--c-down", "--tooltip-bg"],
        ["--c-ma5", "--surface"], ["--c-ma20", "--surface"], ["--c-ma60", "--surface"], ["--c-ma240", "--surface"],
        ["--c-ma20", "--surface-2"], ["--c-ma60", "--surface-2"], ["--c-ma240", "--surface-2"],
        ["--focus-ring", "--surface"], ["--focus-ring", "--surface-2"],
        ["--tag-ink", "--tag-bg"], ["--tag2-ink", "--tag2-bg"], ["--err-ink", "--err-bg"],
        ["--notice-ink", "--surface"], ["--punish-ink", "--surface"],
        ["--band-label-off", "--surface"], ["--band-label-off", "--bg"],
        ["--gc-amber", "--surface-2"]
      ];
      for (const [fg, bg] of darkTextPairs) {
        const c1 = darkMap[fg], c2 = darkMap[bg];
        const ratio = c1 && c2 ? contrastRatio(c1, c2) : 0;
        t.ok(`WCAG AA dark text ${fg} (${c1}) on ${bg} (${c2}) >= 4.5:1`,
          ratio >= 4.5, `${ratio.toFixed(2)}:1`);
      }

      // Page-specific dark chart accent contrast on --surface
      const pageAccents = [
        ["index.html", indexDarkMap, ["--c-index", "--c-turnover", "--c-cum", "--c-margin", "--band-label", "--band-label-off"]],
        ["market.html", marketDarkMap, ["--c-foreign", "--c-trust", "--c-dealer", "--c-cum", "--c-margin", "--c-turnover", "--c-prop", "--c-hedge", "--c-short", "--c-sbl"]],
        ["stock.html", darkMap, ["--c-foreign", "--c-trust", "--c-dealer", "--c-margin", "--c-holders", "--c-big"]],
        ["tpex.html", tpexDarkMap, ["--c-index", "--c-turnover", "--c-foreign", "--c-trust", "--c-dealer"]]
      ];
      for (const [page, map, toks] of pageAccents) {
        for (const tok of toks) {
          const c1 = map[tok], c2 = map["--surface"];
          const ratio = c1 && c2 ? contrastRatio(c1, c2) : 0;
          t.ok(`WCAG AA dark chart token ${page} ${tok} (${c1}) on --surface (${c2}) >= 4.5:1`,
            ratio >= 4.5, `${ratio.toFixed(2)}:1`);
        }
      }

      const darkMix = parseColorMixTokens(darkRoot);
      const darkNotice = darkMix["--notice-bg"];
      const darkPunish = darkMix["--punish-bg"];
      checkComposited("WCAG AA dark text --notice-ink on --notice-bg over --surface",
        darkMap["--notice-ink"], darkNotice && darkNotice.hex, darkNotice && darkNotice.alpha, darkMap["--surface"], 4.5);
      checkComposited("WCAG AA dark text --punish-ink on --punish-bg over --surface",
        darkMap["--punish-ink"], darkPunish && darkPunish.hex, darkPunish && darkPunish.alpha, darkMap["--surface"], 4.5);
      checkComposited("WCAG AA dark text punishAreas (--punish-ink on 10% --punish-ink over --surface)",
        darkMap["--punish-ink"], darkMap["--punish-ink"], 0.10, darkMap["--surface"], 4.5);
      checkComposited("WCAG AA dark text drawdown --band-label-off on 13% --c-up over --bg",
        darkMap["--band-label-off"], darkMap["--c-up"], 0.13, darkMap["--bg"], 4.5);
      checkComposited("WCAG AA dark text index --band-label-off on 13% --c-up over --bg",
        indexDarkMap["--band-label-off"], darkMap["--c-up"], 0.13, darkMap["--bg"], 4.5);

      // stock.html combobox .search-opt hover & aria-selected composited dark-mode contrast
      const stockRules = [];
      for (const m of pageStyles["stock.html"].replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}@]+)\{([^{}]*)\}/g)) {
        const sels = m[1].split(",").map(s => s.trim().replace(/\s+/g, " ")).filter(Boolean);
        stockRules.push({ sels, body: m[2] });
      }
      const stockProp = (sel, prop) => {
        let val = null;
        const re = new RegExp(`(?:^|;)\\s*${prop}\\s*:\\s*([^;]+)`, "i");
        for (const r of stockRules) {
          if (r.sels.includes(sel)) {
            const m = r.body.match(re);
            if (m) val = m[1].trim();
          }
        }
        return val;
      };
      const resolveVar = (expr, map) => {
        const m = expr && expr.match(/^var\((--[\w-]+)\)$/);
        return m ? map[m[1]] : null;
      };
      const resolveMix = (expr, map) => {
        const m = expr && expr.match(/^color-mix\(\s*in\s+srgb\s*,\s*var\((--[\w-]+)\)\s+([0-9]*\.?[0-9]+)%\s*,\s*var\((--[\w-]+)\)\s*\)$/i);
        if (!m || !map[m[1]] || !map[m[3]]) return null;
        return compositeOver(map[m[1]], parseFloat(m[2]) / 100, map[m[3]]);
      };
      const searchStates = [
        [".search-opt:hover", ["", " .code", " .bdg"]],
        ['.search-opt[aria-selected="true"]', ["", " .code", " .bdg"]]
      ];
      for (const [stateSel, childSuffixes] of searchStates) {
        const bgHex = resolveMix(stockProp(stateSel, "background"), darkMap);
        t.ok(`stock.html ${stateSel} declares valid color-mix() background`, !!bgHex, stockProp(stateSel, "background"));
        for (const suf of childSuffixes) {
          const fgExpr = stockProp(stateSel + suf, "color") || (suf ? stockProp(".search-opt" + suf, "color") : null);
          const fgHex = resolveVar(fgExpr, darkMap);
          const ratio = fgHex && bgHex ? contrastRatio(fgHex, bgHex) : 0;
          t.ok(`WCAG AA dark contrast ${stateSel}${suf} (${fgExpr} ${fgHex} on ${bgHex}) >= 4.5:1`,
            ratio >= 4.5, `${ratio.toFixed(2)}:1`);
        }
      }

      const darkUiPairs = [
        ["--ink-4", "--surface"], ["--ink-4", "--bg"], ["--ink-4", "--surface-2"],
        ["--zoom-track-on", "--surface"], ["--zoom-track-on", "--bg"], ["--zoom-track-on", "--zoom-fill"],
        ["--axis-pointer", "--surface"], ["--axis-pointer", "--bg"], ["--axis-pointer", "--surface-2"]
      ];
      for (const [fg, bg] of darkUiPairs) {
        const c1 = darkMap[fg], c2 = darkMap[bg];
        const ratio = c1 && c2 ? contrastRatio(c1, c2) : 0;
        t.ok(`WCAG AA dark UI ${fg} (${c1}) on ${bg} (${c2}) >= 3.0:1`,
          ratio >= 3.0, `${ratio.toFixed(2)}:1`);
      }

      // Market heatmap treemap tile pairs (dark & light) must all clear WCAG AA >= 4.5:1
      const marketJs = read("js/market.js");
      t.eq("web/js/market.js has zero stale #11110e dark background hardcodes",
        marketJs.match(/#11110e\b/gi) || [], []);
      const heatFn = marketJs.match(/function heatColorOf[\s\S]*?\n  \}/);
      t.ok("web/js/market.js defines heatColorOf()", !!heatFn);
      if (heatFn) {
        const pairRe = /\[\s*"(#[0-9a-fA-F]{6})"\s*,\s*"(#[0-9a-fA-F]{6})"\s*\]/g;
        const pairs = [...heatFn[0].matchAll(pairRe)];
        t.ok("heatColorOf() defines 20 (bg, fg) ramp tiles across dark/light up/down", pairs.length === 20, `${pairs.length}`);
        for (const [, bg, fg] of pairs) {
          const ratio = contrastRatio(fg, bg);
          t.ok(`WCAG AA heatmap tile ${fg} on ${bg} >= 4.5:1`, ratio >= 4.5, `${ratio.toFixed(2)}:1`);
        }
      }
    }

    // ── 4. window.TWF.reducedMotion(), scrollOpts(), isCoarse() ──────────
    const { JSDOM, VirtualConsole } = require("jsdom");
    const runMatchMediaCases = async (setupFn, label) => {
      const html = `<!DOCTYPE html><html><body><script>${read("js/common.js")}</script></body></html>`;
      const dom = new JSDOM(html, { runScripts: "dangerously", beforeParse: setupFn });
      try {
        const { TWF } = dom.window;
        return {
          label,
          reduced: TWF.reducedMotion(),
          coarse: TWF.isCoarse(),
          opts: TWF.scrollOpts({ block: "start" }),
          hasAlertColors: Object.prototype.hasOwnProperty.call(TWF.COLORS, "noticeInk") &&
                          Object.prototype.hasOwnProperty.call(TWF.COLORS, "punishInk"),
          hasChartHelpers: Object.prototype.hasOwnProperty.call(TWF.COLORS, "bg") &&
                           Object.prototype.hasOwnProperty.call(TWF.COLORS, "tooltipBg") &&
                           typeof TWF.chartTooltip === "function" &&
                           typeof TWF.axisPointerLabel === "function"
        };
      } finally { dom.window.close(); }
    };
    const mmTrue = await runMatchMediaCases(win => {
      win.matchMedia = q => ({ matches: q.includes("reduced-motion") || q.includes("coarse") });
    }, "matching");
    t.eq("TWF.reducedMotion()/isCoarse()/scrollOpts() when matchMedia matches",
      [mmTrue.reduced, mmTrue.coarse, mmTrue.opts],
      [true, true, { block: "start", behavior: "auto" }]);

    const mmFalse = await runMatchMediaCases(win => {
      win.matchMedia = () => ({ matches: false });
    }, "non-matching");
    t.eq("TWF.reducedMotion()/isCoarse()/scrollOpts() when matchMedia does not match",
      [mmFalse.reduced, mmFalse.coarse, mmFalse.opts],
      [false, false, { block: "start", behavior: "smooth" }]);

    const mmAbsent = await runMatchMediaCases(win => { delete win.matchMedia; }, "absent");
    t.eq("TWF.reducedMotion()/isCoarse()/scrollOpts() when matchMedia is absent",
      [mmAbsent.reduced, mmAbsent.coarse, mmAbsent.opts],
      [false, false, { block: "start", behavior: "smooth" }]);
    t.ok("TWF.COLORS defines noticeInk and punishInk at runtime", mmFalse.hasAlertColors);
    t.ok("TWF exposes bg/tooltipBg colors and chartTooltip/axisPointerLabel helpers", mmFalse.hasChartHelpers);

    // 4b. Theme toggle updates TWF.COLORS & chartTooltip() cleanly between dark and light
    {
      const html = `<!DOCTYPE html><html><head><style>${commonCss}</style></head><body><button id="btn-theme"></button><script>${read("js/common.js")}</script></body></html>`;
      const dom = new JSDOM(html, { runScripts: "dangerously" });
      try {
        const { TWF } = dom.window;
        let redraws = 0;
        TWF.initTheme(dom.window.document.getElementById("btn-theme"), () => { redraws++; });
        const darkSnap = { bg: TWF.COLORS.bg, surface: TWF.COLORS.surface, tooltipBg: TWF.COLORS.tooltipBg, ink: TWF.COLORS.ink, up: TWF.COLORS.up, down: TWF.COLORS.down };
        const darkTip = TWF.chartTooltip();
        dom.window.document.getElementById("btn-theme").click();
        const lightSnap = { bg: TWF.COLORS.bg, surface: TWF.COLORS.surface, tooltipBg: TWF.COLORS.tooltipBg, ink: TWF.COLORS.ink, up: TWF.COLORS.up, down: TWF.COLORS.down };
        const lightTip = TWF.chartTooltip();
        dom.window.document.getElementById("btn-theme").click();
        const darkAgain = { bg: TWF.COLORS.bg, tooltipBg: TWF.COLORS.tooltipBg, ink: TWF.COLORS.ink };
        t.eq("initTheme toggles TWF.COLORS from dark to light and calls redraw",
          [redraws, darkSnap.bg, darkSnap.tooltipBg, lightSnap.bg, lightSnap.tooltipBg, darkAgain.bg, darkAgain.tooltipBg],
          [2, "#0d0e11", "#22262e", "#eceae2", "#ffffff", "#0d0e11", "#22262e"]);
        t.ok("chartTooltip() tracks dark/light tooltip surface and ink across theme switches",
          darkTip.backgroundColor !== lightTip.backgroundColor &&
          darkTip.textStyle.color === "#eceef2" && lightTip.textStyle.color === "#161613");
      } finally { dom.window.close(); }
    }

    // ── 5. Landmarks & skip link across all 5 pages + behavioral test ───
    for (const page of PAGES) {
      const html = pageHtmls[page];
      t.ok(`${page} has <a class="skip-link" href="#main">`,
        /<a class="skip-link" href="#main">/.test(html));
      t.ok(`${page} has <main id="main">`,
        /<main id="main">/.test(html));
    }
    {
      const vc = new VirtualConsole();
      const scrollCalls = [];
      const dom = new JSDOM(minimalScreenerHtml(), {
        runScripts: "dangerously", pretendToBeVisual: true, virtualConsole: vc,
        url: "http://localhost/screener.html#f-sell",
        beforeParse(win) {
          win.Element.prototype.scrollIntoView = function(opts) { scrollCalls.push({ id: this.id, opts }); };
        }
      });
      try {
        await sleep(60);
        const { window } = dom, doc = window.document;
        const skip = doc.querySelector("a.skip-link");
        const main = doc.getElementById("main");
        skip.click();
        t.eq("clicking .skip-link focuses #main without overwriting location.hash",
          [doc.activeElement === main, main.getAttribute("tabindex"), window.location.hash],
          [true, "-1", "#f-sell"]);
        t.ok("skip-link scrolls #main into view using scrollOpts",
          scrollCalls.some(c => c.id === "main" && c.opts && c.opts.block === "start" && c.opts.behavior === "smooth"));
      } finally { dom.window.close(); }
    }

    // ── 6. Keyboard-accessible sortable table headers ────────────────────
    // 6a. screener.html th[data-key]
    {
      const errors = [];
      const vc = new VirtualConsole();
      vc.on("jsdomError", e => errors.push(e.message));
      const dom = new JSDOM(minimalScreenerHtml(), {
        runScripts: "dangerously", pretendToBeVisual: true, virtualConsole: vc,
        url: "http://localhost/screener.html"
      });
      try {
        await sleep(80);
        const { window } = dom, doc = window.document;
        const ths = [...doc.querySelectorAll("#t th[data-key]")];
        t.ok("screener: every th[data-key] has no tabindex=\"0\" and contains <button type=\"button\">",
          ths.length > 0 && ths.every(th => !th.hasAttribute("tabindex") &&
            !!th.querySelector(':scope > button[type="button"]')));

        const f5Btn = doc.querySelector('#t th[data-key="f5"] > button[type="button"]');
        f5Btn.focus();
        t.ok("screener: header button can receive focus before sorting", doc.activeElement === f5Btn);
        f5Btn.click();
        const f5Th1 = doc.querySelector('#t th[data-key="f5"]');
        const f5Btn1 = f5Th1.querySelector("button");
        t.eq("screener: clicking header button updates aria-sort to descending and restores focus",
          [f5Th1.getAttribute("aria-sort"), doc.activeElement === f5Btn1],
          ["descending", true]);

        f5Btn1.click();
        const f5Th2 = doc.querySelector('#t th[data-key="f5"]');
        const f5Btn2 = f5Th2.querySelector("button");
        t.eq("screener: clicking again toggles aria-sort to ascending and keeps focus",
          [f5Th2.getAttribute("aria-sort"), doc.activeElement === f5Btn2],
          ["ascending", true]);
        t.eq("screener: zero errors during header sorting", errors, []);
      } finally { dom.window.close(); }
    }

    // 6b. backtest.html th[data-rsort]
    {
      const errors = [];
      const vc = new VirtualConsole();
      vc.on("jsdomError", e => errors.push(e.message));
      const dom = new JSDOM(minimalBacktestHtml(), {
        runScripts: "dangerously", pretendToBeVisual: true, virtualConsole: vc,
        url: "http://localhost/backtest.html"
      });
      try {
        await sleep(120);
        const { window } = dom, doc = window.document;
        const ths = [...doc.querySelectorAll("#t-cond-rank th[data-rsort]")];
        t.ok("backtest: every th[data-rsort] has no tabindex=\"0\" and contains <button type=\"button\">",
          ths.length === 5 && ths.every(th => !th.hasAttribute("tabindex") &&
            !!th.querySelector(':scope > button[type="button"]')));

        const exBtn = doc.querySelector('#t-cond-rank th[data-rsort="ex"] > button[type="button"]');
        exBtn.focus();
        t.ok("backtest: header button can receive focus before sorting", doc.activeElement === exBtn);
        exBtn.click();
        const exTh1 = doc.querySelector('#t-cond-rank th[data-rsort="ex"]');
        const exBtn1 = exTh1.querySelector("button");
        t.eq("backtest: clicking header button updates aria-sort to descending and restores focus after drawRank()",
          [exTh1.getAttribute("aria-sort"), doc.activeElement === exBtn1],
          ["descending", true]);

        exBtn1.click();
        const exTh2 = doc.querySelector('#t-cond-rank th[data-rsort="ex"]');
        const exBtn2 = exTh2.querySelector("button");
        t.eq("backtest: clicking again toggles aria-sort to ascending and keeps focus",
          [exTh2.getAttribute("aria-sort"), doc.activeElement === exBtn2],
          ["ascending", true]);
        t.eq("backtest: zero errors during rank header sorting", errors, []);
      } finally { dom.window.close(); }
    }

    // ── 7. US cards CLS prevention on index.html ─────────────────────────
    {
      let resolveFetch;
      const pendingDom = new JSDOM(buildMarketHtml(minimalTaiexJs(), "index.html"), {
        runScripts: "dangerously", pretendToBeVisual: true,
        url: "http://localhost:3001/index.html",
        beforeParse(win) {
          win.fetch = url => String(url).includes("/api/us-market")
            ? new Promise(r => { resolveFetch = r; })
            : Promise.resolve({ ok: false, status: 404, json: async () => ({}) });
        }
      });
      try {
        const doc = pendingDom.window.document;
        const sec = doc.getElementById("us-market");
        const skels = [...doc.querySelectorAll("#t-us .us-skel")];
        t.eq("US CLS: #us-market unhides synchronously at boot with 4 .us-skel placeholders (no .kpi)",
          [sec.hidden, skels.length, doc.querySelectorAll("#t-us .us-skel.kpi").length],
          [false, 4, 0]);

        const quotes = [
          { symbol: "ES=F", name: "標普 500 期指", price: 6042.5, change: 24.25, changePct: 0.4, state: "futures" },
          { symbol: "NQ=F", name: "那斯達克 100 期指", price: 21580.25, change: 168.5, changePct: 0.79, state: "futures" },
          { symbol: "SOXX", name: "費半 ETF", price: 228.4, change: -1.95, changePct: -0.85, state: "pre" },
          { symbol: "TSM", name: "台積電 ADR", price: 198.6, change: 2.85, changePct: 1.46, state: "pre" }
        ];
        resolveFetch({ ok: true, status: 200, json: async () => ({ fetchedAt: "2026-12-22T14:46:00Z", quotes }) });
        await sleep(40);
        t.eq("US CLS: resolving fetch replaces skeletons with 4 real button.us-card elements",
          [sec.hidden, doc.querySelectorAll("#t-us button.us-card").length, doc.querySelectorAll("#t-us .us-skel").length],
          [false, 4, 0]);
      } finally { pendingDom.window.close(); }

      // Initial 404/rejection hides #us-market and clears #t-us
      const failDom = new JSDOM(buildMarketHtml(minimalTaiexJs(), "index.html"), {
        runScripts: "dangerously", pretendToBeVisual: true,
        url: "http://localhost:3001/index.html",
        beforeParse(win) {
          win.fetch = async () => ({ ok: false, status: 404, json: async () => ({}) });
        }
      });
      try {
        await sleep(40);
        const doc = failDom.window.document;
        t.eq("US CLS: initial 404 fetch hides #us-market and clears #t-us",
          [doc.getElementById("us-market").hidden, doc.getElementById("t-us").innerHTML],
          [true, ""]);
      } finally { failDom.window.close(); }

      // file:// leaves #us-market hidden without skeletons
      const fileDom = new JSDOM(buildMarketHtml(minimalTaiexJs(), "index.html"), {
        runScripts: "dangerously", pretendToBeVisual: true,
        url: "file:///tmp/index.html"
      });
      try {
        const doc = fileDom.window.document;
        t.eq("US CLS: file:// keeps #us-market hidden with zero skeletons",
          [doc.getElementById("us-market").hidden, doc.querySelectorAll("#t-us .us-skel").length],
          [true, 0]);
      } finally { fileDom.window.close(); }
    }

    // ── 8. US market H1 out-of-order response, M3 close focus, L6 aria-disabled ─
    {
      const quotes = [
        { symbol: "ES=F", name: "標普 500 期指", price: 6042.5, change: 24.25, changePct: 0.4, state: "futures" },
        { symbol: "NQ=F", name: "那斯達克 100 期指", price: 21580.25, change: 168.5, changePct: 0.79, state: "futures" },
        { symbol: "SOXX", name: "費半 ETF", price: 228.4, change: -1.95, changePct: -0.85, state: "pre" },
        { symbol: "TSM", name: "台積電 ADR", price: 198.6, change: 2.85, changePct: 1.46, state: "pre" }
      ];
      const mkBars = base => Array.from({ length: 12 }, (_, i) => ({
        t: 1797000000 + i * 86400, o: base, h: base + 2, l: base - 1, c: base + 1, v: 10000
      }));
      const deferredEs = [];
      let deferredRefresh = null;

      const dom = new JSDOM(buildMarketHtml(minimalTaiexJs(), "index.html"), {
        runScripts: "dangerously", pretendToBeVisual: true,
        url: "http://localhost:3001/index.html",
        beforeParse(win) {
          win.fetch = url => {
            const u = new URL(String(url), "http://localhost:3001");
            const sym = u.searchParams.get("symbol");
            const tf = u.searchParams.get("interval") || "1d";
            if (!sym) {
              if (deferredRefresh === "arm") {
                return new Promise(r => { deferredRefresh = r; });
              }
              return Promise.resolve({ ok: true, status: 200, json: async () => ({ fetchedAt: "2026-12-22T14:46:00Z", quotes }) });
            }
            if (sym === "ES=F") {
              return new Promise(r => { deferredEs.push(r); });
            }
            const q = quotes.find(x => x.symbol === sym);
            return Promise.resolve({ ok: true, status: 200, json: async () => ({ symbol: sym, interval: tf, quote: q, bars: mkBars(q.price) }) });
          };
        }
      });
      try {
        await sleep(60);
        const { window } = dom, doc = window.document;
        const cardOf = sym => doc.querySelector(`#t-us button.us-card[data-symbol="${sym}"]`);

        // 1) Load TSM (1d) so it enters the 30s client cache
        cardOf("TSM").click();
        await sleep(40);
        t.ok("H1: TSM chart loads and populates cache",
          !doc.getElementById("us-chart-panel").hidden &&
          doc.getElementById("us-chart-title").textContent.includes("TSM"));

        // 2) Click ES=F (pending deferredEs[0]), then immediately click TSM (cache hit)
        cardOf("ES=F").click();
        t.eq("H1: deferred ES=F fetch is in flight", deferredEs.length, 1);
        cardOf("TSM").click();
        await sleep(20);

        // 3) Resolve late ES=F response -> TSM remains shown and active
        deferredEs[0]({
          ok: true, status: 200,
          json: async () => ({ symbol: "ES=F", interval: "1d", quote: quotes[0], bars: mkBars(quotes[0].price) })
        });
        await sleep(40);
        const activeCard = doc.querySelector("#t-us button.us-card.active");
        t.ok("H1: stale ES=F response does not overwrite cached TSM chart or active card",
          doc.getElementById("us-chart-title").textContent.includes("TSM") &&
          !doc.getElementById("us-chart-title").textContent.includes("ES=F") &&
          activeCard && activeCard.dataset.symbol === "TSM");

        // M3: close focus restoration when closing TSM chart via #btn-us-close
        const closeBtn = doc.getElementById("btn-us-close");
        closeBtn.focus();
        t.ok("M3: #btn-us-close receives focus before click", doc.activeElement === closeBtn);
        closeBtn.click();
        t.eq("M3: closing chart restores focus to TSM card",
          [doc.getElementById("us-chart-panel").hidden, doc.activeElement === cardOf("TSM")],
          [true, true]);

        // 4) H1: close() invalidates an in-flight ES=F request
        cardOf("ES=F").click();
        t.eq("H1 close: second ES=F fetch is in flight", deferredEs.length, 2);
        window.USMarket.close();
        deferredEs[1]({
          ok: true, status: 200,
          json: async () => ({ symbol: "ES=F", interval: "1d", quote: quotes[0], bars: mkBars(quotes[0].price) })
        });
        await sleep(40);
        t.eq("H1 close: late ES=F resolution after close() keeps panel hidden and no card active",
          [doc.getElementById("us-chart-panel").hidden, doc.querySelectorAll("#t-us button.us-card.active").length],
          [true, 0]);

        // L6: refresh button uses aria-disabled="true" while pending and keeps focus
        const refreshBtn = doc.getElementById("btn-us-refresh");
        deferredRefresh = "arm";
        refreshBtn.focus();
        refreshBtn.click();
        t.eq("L6: pending refresh sets aria-disabled=\"true\", leaves disabled=false, and preserves focus",
          [refreshBtn.getAttribute("aria-disabled"), refreshBtn.disabled, doc.activeElement === refreshBtn],
          ["true", false, true]);
        deferredRefresh({ ok: true, status: 200, json: async () => ({ fetchedAt: "2026-12-22T14:47:00Z", quotes }) });
        await sleep(40);
        t.eq("L6: resolved refresh removes aria-disabled",
          refreshBtn.hasAttribute("aria-disabled"), false);
      } finally { dom.window.close(); }
    }

    // ── 9. R2-L1 silent 1h refresh & activeSeriesKey guard ──────────────────
    {
      const quotes = [
        { symbol: "ES=F", name: "標普 500 期指", price: 6042.5, change: 24.25, changePct: 0.4, state: "futures" },
        { symbol: "NQ=F", name: "那斯達克 100 期指", price: 21580.25, change: 168.5, changePct: 0.79, state: "futures" },
        { symbol: "SOXX", name: "費半 ETF", price: 228.4, change: -1.95, changePct: -0.85, state: "pre" },
        { symbol: "TSM", name: "台積電 ADR", price: 198.6, change: 2.85, changePct: 1.46, state: "pre" }
      ];
      const mkBars = (base, stepSec) => Array.from({ length: 12 }, (_, i) => ({
        t: 1797000000 + i * stepSec, o: base, h: base + 2, l: base - 1, c: base + 1, v: 10000
      }));
      let timerCb = null;
      let nextTsm1hDeferred = false;
      let resolveTsmSilent = null;
      const deferredEs1h = [];

      const dom = new JSDOM(buildMarketHtml(minimalTaiexJs(), "index.html"), {
        runScripts: "dangerously", pretendToBeVisual: true,
        url: "http://localhost:3001/index.html",
        beforeParse(win) {
          const origSetInterval = win.setInterval.bind(win);
          win.setInterval = (fn, ms, ...args) => {
            if (ms === 15000) {
              timerCb = fn;
              return { unref() {} };
            }
            return origSetInterval(fn, ms, ...args);
          };
          win.fetch = url => {
            const u = new URL(String(url), "http://localhost:3001");
            const sym = u.searchParams.get("symbol");
            const tf = u.searchParams.get("interval") || "1d";
            if (!sym) {
              return Promise.resolve({ ok: true, status: 200, json: async () => ({ fetchedAt: "2026-12-22T14:46:00Z", quotes }) });
            }
            if (sym === "TSM" && tf === "1h" && nextTsm1hDeferred) {
              nextTsm1hDeferred = false;
              return new Promise(r => { resolveTsmSilent = r; });
            }
            if (sym === "ES=F" && tf === "1h") {
              return new Promise(r => { deferredEs1h.push(r); });
            }
            const q = quotes.find(x => x.symbol === sym);
            const step = tf === "1h" ? 3600 : 86400;
            return Promise.resolve({ ok: true, status: 200, json: async () => ({ symbol: sym, interval: tf, quote: q, bars: mkBars(q.price, step) }) });
          };
        }
      });
      try {
        await sleep(60);
        const { window } = dom, doc = window.document;
        const cardOf = sym => doc.querySelector(`#t-us button.us-card[data-symbol="${sym}"]`);
        const statusEl = doc.getElementById("us-chart-status");

        t.ok("R2-L1: refresh timer was registered", typeof timerCb === "function");

        // Open TSM and switch to 1h, let 1h load cleanly
        cardOf("TSM").click();
        await sleep(30);
        doc.querySelector('#seg-us-tf button[data-v="1h"]').click();
        await sleep(40);
        t.eq("R2-L1: TSM 1h chart loads cleanly with status hidden",
          [doc.getElementById("us-chart-panel").hidden, statusEl.hidden],
          [false, true]);

        // Trigger the timer while next TSM 1h fetch is pending -> no loading overlay
        nextTsm1hDeferred = true;
        timerCb();
        t.eq("R2-L1: silent 1h timer refresh while pending keeps status overlay hidden",
          [typeof resolveTsmSilent === "function", statusEl.hidden],
          [true, true]);

        // Reject/500 silent 1h fetch -> chart stays undisturbed without error overlay
        resolveTsmSilent({ ok: false, status: 500, json: async () => ({}) });
        await sleep(40);
        t.eq("R2-L1: failed silent 1h refresh for already-loaded TSM:1h keeps status hidden without error",
          [statusEl.hidden, statusEl.classList.contains("is-err")],
          [true, false]);

        // Click ES=F while 1h is active (pending initial load shows loading overlay)
        cardOf("ES=F").click();
        t.eq("R2-L1: pending ES=F:1h initial fetch shows loading overlay",
          [deferredEs1h.length, statusEl.hidden, statusEl.textContent],
          [1, false, "載入 K 線資料中…"]);

        // Trigger the timer while ES=F:1h is still pending -> in-flight guard prevents duplicate fetch
        timerCb();
        t.eq("R2-L1: timer does not fire duplicate ES=F:1h fetch while initial load is in flight",
          deferredEs1h.length, 1);

        // Once initial pending ES=F:1h fails, next timer tick retries silently; failing it still surfaces error
        deferredEs1h[0]({ ok: false, status: 500, json: async () => ({}) });
        await sleep(40);
        timerCb();
        t.eq("R2-L1: timer retries ES=F:1h once prior in-flight load finishes", deferredEs1h.length, 2);
        deferredEs1h[1]({ ok: false, status: 500, json: async () => ({}) });
        await sleep(40);
        t.eq("R2-L1: failed silent refresh for unloaded ES=F:1h surfaces error instead of leaving loading stuck",
          [statusEl.hidden, statusEl.classList.contains("is-err")],
          [false, true]);
      } finally { dom.window.close(); }
    }

    // ── 10. Mobile progressive disclosure (<=720px declutter patterns) ───
    {
      t.ok("common.css defines desktop-hidden .m-toggle and .m-collapse display:contents with mobile 44px disclosure rules",
        /\.m-toggle\{display:none\}/.test(commonCss) &&
        /\.m-collapse\{display:contents\}/.test(commonCss) &&
        /\.m-toggle\{[^}]*min-height:44px[^}]*touch-action:manipulation/.test(commonCss) &&
        /\.m-collapse\{display:none\}/.test(commonCss) &&
        /\.m-collapse\.m-open\{display:block\}/.test(commonCss));

      for (const page of ["index.html", "drawdown.html", "stock.html", "screener.html", "backtest.html", "market.html"]) {
        t.ok(`${page} uses shared .m-toggle/.m-collapse and hides decorative disclosure chevrons with aria-hidden="true"`,
          /class="[^"]*\bm-toggle\b/.test(pageHtmls[page]) &&
          /class="[^"]*\bm-collapse\b/.test(pageHtmls[page]) &&
          /class="m-chev"\s+aria-hidden="true"/.test(pageHtmls[page]));
      }
      t.ok("backtest.html reuses common.css .tbl-wrap without duplicated scroll-shadow gradients",
        /class="tbl-wrap tbl"/.test(pageHtmls["backtest.html"]) &&
        !/radial-gradient\(farthest-side/.test(pageStyles["backtest.html"]));
      t.ok("stock.html does not duplicate --gc-* watchlist group tokens hoisted in common.css",
        !/--gc-(?:red|amber|green|teal|blue|purple|pink)\s*:/.test(pageStyles["stock.html"]));
      t.ok("pages use concise h1 titles without redundant · feature-dump subtitles",
        /<h1[^>]*>市場脈動<\/h1>/.test(pageHtmls["market.html"]) &&
        /<h1[^>]*>籌碼排行<\/h1>/.test(pageHtmls["screener.html"]) &&
        /<h1[^>]*>全市場回測<\/h1>/.test(pageHtmls["backtest.html"]) &&
        /<h1[^>]*id="title"[^>]*>個股籌碼<\/h1>/.test(pageHtmls["stock.html"]));

      // 10a. screener.html mobile filter disclosure, desktop 進階 toggle & active-filter count badges
      const sDom = new JSDOM(minimalScreenerHtml(), {
        runScripts: "dangerously", pretendToBeVisual: true, url: "http://localhost/screener.html"
      });
      try {
        await sleep(80);
        const doc = sDom.window.document;
        const btn = doc.getElementById("btn-screener-filters");
        const badge = doc.getElementById("screener-filter-badge");
        const panel = doc.getElementById("screener-filters-panel");
        const xrow = doc.getElementById("screener-xfilters-row");
        const xfBtn = doc.getElementById("btn-xfilters-toggle");
        const xfBadge = doc.getElementById("xfilters-badge");
        t.eq("screener mobile disclosure: starts collapsed with hidden badge",
          [btn.getAttribute("aria-expanded"), btn.getAttribute("aria-controls"), badge.hidden,
           panel.classList.contains("m-open"), xrow.classList.contains("m-open")],
          ["false", "screener-filters-panel screener-xfilters-row", true, false, false]);
        t.eq("screener desktop 進階 toggle: starts collapsed with hidden badge",
          [xfBtn.getAttribute("aria-expanded"), xfBtn.getAttribute("aria-controls"), xfBadge.hidden,
           xrow.classList.contains("d-open")],
          ["false", "screener-xfilters-row", true, false]);
        xfBtn.click();
        t.eq("screener desktop 進階 toggle: click expands #screener-xfilters-row via .d-open",
          [xfBtn.getAttribute("aria-expanded"), xrow.classList.contains("d-open")],
          ["true", true]);
        btn.click();
        t.eq("screener mobile disclosure: click expands both filter panel and xfilters row",
          [btn.getAttribute("aria-expanded"), panel.classList.contains("m-open"), xrow.classList.contains("m-open")],
          ["true", true, true]);
        doc.querySelector('#seg-market button[data-v="twse"]').click();
        doc.querySelector('#xfilters [data-xf="f5-pos"]').click();
        t.eq("screener disclosures: active filters update mobile badge (2) and desktop 進階 badge (1)",
          [badge.hidden, badge.textContent, btn.classList.contains("has-active"),
           xfBadge.hidden, xfBadge.textContent, xfBtn.classList.contains("has-active")],
          [false, "2", true, false, "1", true]);
        doc.querySelector('#seg-market button[data-v="all"]').click();
        doc.querySelector('#xfilters [data-xf-clear]').click();
        t.eq("screener disclosures: clearing filters hides both badges",
          [badge.hidden, btn.classList.contains("has-active"), xfBadge.hidden, xfBtn.classList.contains("has-active")],
          [true, false, true, false]);
      } finally { sDom.window.close(); }

      // 10b. backtest.html mobile condition disclosure & active summary/badge
      const bDom = new JSDOM(minimalBacktestHtml(), {
        runScripts: "dangerously", pretendToBeVisual: true, url: "http://localhost/backtest.html"
      });
      try {
        await sleep(120);
        const doc = bDom.window.document;
        const btn = doc.getElementById("btn-cond-ctl");
        const sum = doc.getElementById("cond-ctl-summary");
        const badge = doc.getElementById("cond-ctl-badge");
        const ctl = doc.getElementById("cond-ctl");
        t.eq("backtest mobile disclosure: starts collapsed with active preset summary & badge",
          [btn.getAttribute("aria-expanded"), btn.getAttribute("aria-controls"),
           ctl.classList.contains("m-open"), sum.textContent.length > 0, badge.hidden],
          ["false", "cond-ctl", false, true, false]);
        btn.click();
        t.eq("backtest mobile disclosure: click expands #cond-ctl",
          [btn.getAttribute("aria-expanded"), ctl.classList.contains("m-open")],
          ["true", true]);
        doc.querySelector('#cond-presets button[data-i="clear"]').click();
        t.eq("backtest mobile disclosure: clearing conditions hides badge and resets summary",
          [badge.hidden, btn.classList.contains("has-active"), sum.textContent.includes("不設條件")],
          [true, false, true]);
      } finally { bDom.window.close(); }

      // 10c. market.html heatmap mobile toolbar disclosure & summary/badge
      const mHtml = inlinePage(read("market.html"), {
        "data/taiex-daily.js": minimalTaiexJs(),
        "data/market-pulse.js": `window.MARKET_PULSE=${JSON.stringify({
          date: "2026-12-19", generatedAt: "2026-12-19T20:00:00",
          sectors: [{ sector: "半導體業", count: 2, avgChgPct: 1.5, turnoverYi: 100, codes: ["2330"] }]
        })};`,
        "data/screener.js": ""
      });
      const mDom = new JSDOM(mHtml, {
        runScripts: "dangerously", pretendToBeVisual: true, url: "http://localhost/market.html"
      });
      try {
        await sleep(100);
        const doc = mDom.window.document;
        const btn = doc.getElementById("btn-heat-tools");
        const sum = doc.getElementById("heat-tools-summary");
        const badge = doc.getElementById("heat-tools-badge");
        const panel = doc.getElementById("heat-tools-panel");
        t.eq("market mobile disclosure: starts collapsed with default summary and hidden badge",
          [btn.getAttribute("aria-expanded"), btn.getAttribute("aria-controls"),
           panel.classList.contains("m-open"), sum.textContent, badge.hidden],
          ["false", "heat-tools-panel", false, "全部產業", true]);
        btn.click();
        t.eq("market mobile disclosure: click expands #heat-tools-panel",
          [btn.getAttribute("aria-expanded"), panel.classList.contains("m-open")],
          ["true", true]);
        const secSel = doc.getElementById("heat-sector");
        secSel.value = "半導體業";
        secSel.dispatchEvent(new mDom.window.Event("change", { bubbles: true }));
        t.eq("market mobile disclosure: sector filter updates summary and badge",
          [sum.textContent, badge.hidden, badge.textContent, btn.classList.contains("has-active")],
          ["半導體業", false, "1", true]);
      } finally { mDom.window.close(); }
    }
  }
};
