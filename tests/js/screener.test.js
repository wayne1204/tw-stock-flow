/**
 * Browser-integration test for screener.html: boots the real page in jsdom
 * against a handful of synthetic rows and pins down presets, header sorting,
 * the unit switch and the filters.
 */
"use strict";

const { read, inlinePage } = require("./page.js");

const sleep = ms => new Promise(r => setTimeout(r, ms));

const COLS = ["code", "name", "otc", "tracked", "close", "chgPct", "volume", "avgVol20", "ret5", "ret20", "ma20Pct",
  "f1", "f5", "f20", "fStreak", "t1", "t5", "t20", "tStreak", "d1", "d5",
  "m1", "m5", "mBal", "mChg5Pct", "mRatio", "mf1", "mf5", "hDate", "hChgPct", "big400Pct", "big400Chg", "totalLots",
  "pe", "pb", "yield", "notice", "punish", "punishEnd"];

// close 100 and volume 10,000 lots is 10 億 of trading value
function row(over) {
  const r = { code: "1000", name: "股", otc: 0, tracked: 0, close: 100, chgPct: 1, volume: 10000, avgVol20: 10000,
    ret5: 0, ret20: 0, ma20Pct: 0, f1: 0, f5: 0, f20: 0, fStreak: 0, t1: 0, t5: 0, t20: 0, tStreak: 0, d1: 0, d5: 0,
    m1: 0, m5: 0, mBal: 100, mChg5Pct: 0, mRatio: 160, mf1: null, mf5: null,
    hDate: "2026-11-13", hChgPct: 0, big400Pct: 50, big400Chg: 0, totalLots: 100000,
    pe: 20, pb: 2, yield: 3, notice: null, punish: null, punishEnd: null, ...over };
  return COLS.map(c => r[c]);
}
const ROWS = [
  row({ code: "1101", name: "甲", f1: 100, f5: 900, fStreak: 5, pe: 12.5, yield: 5.2, notice: 2 }),
  row({ code: "1102", name: "乙", f1: 50, f5: 2000, fStreak: 2, close: 10, pe: 10.2, yield: 4.1 }),            // 1 億
  row({ code: "1103", name: "丙", f1: -80, f5: -400, fStreak: -4, mRatio: 125, pe: 45, yield: 1.0, punish: 2, punishEnd: "2026-11-25" }),
  row({ code: "1106", name: "己", f1: -10, f5: -50, fStreak: -1, pe: 14, yield: 2.0, punish: 0, punishEnd: "2026-11-26" }),
  row({ code: "6488", name: "丁", otc: 1, f1: 10, f5: 300, fStreak: 5, avgVol20: 1000, totalLots: 10000, pe: 18, yield: 2.5 }),
  row({ code: "0050", name: "ETF", f1: 999, f5: 9999, fStreak: 9, pe: null, yield: null }),
  row({ code: "1104", name: "<img src=x onerror=\"window.PWNED=1\">", f5: 5, fStreak: 1, volume: 100 }),   // 0.1 億
  row({ code: "1105", name: "戊", f1: null, f5: null, fStreak: 0, mRatio: null, pe: null, yield: null })
];
const DATA = { generatedAt: "2026-11-16T21:30:00", date: new Date().toISOString().slice(0, 10), cols: COLS, rows: ROWS };

const buildHtml = data => inlinePage(read("screener.html"),
  { "data/screener.js": data ? `window.SCREENER=${JSON.stringify(data)};` : "" });

module.exports = {
  name: "screener.html — presets, sorting, units, filters",

  needs() {
    try { require.resolve("jsdom"); } catch { return "jsdom not installed — run: npm install"; }
    return null;
  },

  async run(t) {
    const { JSDOM, VirtualConsole } = require("jsdom");
    const errors = [];
    const vc = new VirtualConsole();
    vc.on("jsdomError", e => errors.push(e.message));
    vc.on("error", (...a) => errors.push(a.join(" ")));
    const open = (data, url = "http://localhost/screener.html") => new JSDOM(buildHtml(data),
      { runScripts: "dangerously", pretendToBeVisual: true, virtualConsole: vc, url });

    let dom = open(DATA);
    let { window } = dom, doc = window.document;
    const codes = () => [...doc.querySelectorAll("#t tbody tr:not(.empty) .code")].map(x => x.textContent);
    const click = el => el.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    const preset = id => click(doc.querySelector(`[data-preset="${id}"]`));
    const seg = (id, v) => click(doc.querySelector(`#${id} [data-v="${v}"]`));
    const th = key => doc.querySelector(`#t th[data-key="${key}"]`);
    const cellOf = (code, key) => {
      const tr = [...doc.querySelectorAll("#t tbody tr")].find(r => r.querySelector(".code").textContent === code);
      const i = [...doc.querySelectorAll("#t thead tr:last-child th")].findIndex(h => h.dataset.key === key);
      return tr.querySelectorAll("td")[i + 1];
    };
    try {
      await sleep(100);
      t.ok("page is shown, no error banner", !doc.getElementById("app").hidden && doc.getElementById("error").hidden);
      t.ok("meta names the session", doc.getElementById("meta").textContent.startsWith(DATA.date.replace(/-/g, "/")), doc.getElementById("meta").textContent);
      t.ok("a current session shows no stale note", !doc.getElementById("stale"));

      // Default: 外資連買, stocks only, at least 0.5 億 traded
      t.eq("opens on 外資連買: longest run first, ties by 5-day buying", codes(), ["1101", "6488", "1102"]);
      t.eq("the preset is pressed", doc.querySelector('[data-preset="f-buy"]').getAttribute("aria-pressed"), "true");
      t.eq("the ranked column is marked", th("fStreak").getAttribute("aria-sort"), "descending");
      t.eq("a streak reads as a run", cellOf("1101", "fStreak").textContent, "連買 5");
      t.ok("ETFs and thin stocks are filtered out by default", !codes().includes("0050") && !codes().includes("1104"));

      preset("f-sell");
      t.eq("外資連賣 lists only sellers", codes(), ["1103", "1106"]);
      t.eq("and reads 連賣", cellOf("1103", "fStreak").textContent, "連賣 4");
      t.eq("the choice goes in the URL", window.location.hash, "#f-sell");
      t.ok("net selling is green", cellOf("1103", "f5").classList.contains("neg"));

      preset("f5-buy");
      t.eq("5 日買超 in lots", codes(), ["1102", "1101", "6488"]);
      seg("seg-unit", "amt");
      t.eq("…in NT$ the cheap stock drops behind", codes(), ["1101", "6488", "1102"]);
      t.eq("amount = lots × close", cellOf("1101", "f5").textContent, "+0.90");
      seg("seg-unit", "share");
      t.eq("…as a share of total issued lots the small-cap leads", codes(), ["6488", "1102", "1101"]);
      t.eq("share of total issued lots", cellOf("6488", "f5").textContent, "+3.00%");
      t.ok("the group header names the unit", doc.querySelector("#t thead tr.grp").textContent.includes("外資（佔總發行量 %）"));
      seg("seg-unit", "lots");

      preset("f-buy-amt");
      t.eq("外資買超金額 switches unit to 金額（億） and sorts by today's amount",
        [doc.querySelector('#seg-unit [data-v="amt"]').getAttribute("aria-pressed"), codes()],
        ["true", ["1101", "6488", "1102"]]);
      t.eq("today's amount = f1 × close", cellOf("1101", "f1").textContent, "+0.10");
      preset("f-sell-amt");
      t.eq("外資賣超金額 lists sellers sorted by amount", codes(), ["1103", "1106"]);
      seg("seg-unit", "lots");

      preset("m-ratio");
      t.eq("維持率低: lowest first, stocks without a ratio left out", codes().slice(0, 2), ["1103", "1101"]);
      t.ok("a ratio under 130% is flagged", cellOf("1103", "mRatio").classList.contains("neg") && !codes().includes("1105"));

      // Header click: every stock by that column, no buy/sell restriction
      click(th("f5"));
      t.eq("a header click sorts all stocks, descending first", codes(), ["1102", "1101", "6488", "1106", "1103"]);
      t.ok("and leaves the preset", !doc.querySelector('[data-preset][aria-pressed="true"]') && window.location.hash === "");
      click(th("f5"));
      t.eq("a second click reverses", codes(), ["1103", "1106", "6488", "1101", "1102"]);
      t.eq("ascending is marked", th("f5").getAttribute("aria-sort"), "ascending");

      // Filters
      preset("f-buy");
      seg("seg-market", "tpex");
      t.eq("上櫃 only", codes(), ["6488"]);
      t.ok("OTC rows carry the tag", !!doc.querySelector("#t tbody .tag"));
      seg("seg-market", "all"); seg("seg-type", "etf");
      t.eq("ETF only", codes(), ["0050"]);
      seg("seg-type", "stock"); seg("seg-value", "10");
      t.eq("a 10 億 floor drops the cheap stock", codes(), ["1101", "6488"]);
      seg("seg-value", "0");
      t.ok("no floor lets the thin stock in", codes().includes("1104"));
      t.ok("a name with markup is text, not an element",
        !doc.querySelector("#t img") && !window.PWNED &&
        [...doc.querySelectorAll("#t .nm")].some(x => x.textContent.startsWith("<img")));
      const q = doc.getElementById("q");
      q.value = "甲"; q.dispatchEvent(new window.Event("input", { bubbles: true }));
      t.eq("the search box narrows by name", codes(), ["1101"]);
      q.value = "zzz"; q.dispatchEvent(new window.Event("input", { bubbles: true }));
      t.ok("nothing matching says so", codes().length === 0 && !!doc.querySelector("#t tr.empty") &&
        !doc.getElementById("btn-reveal"));
      // Search looks across stocks and ETFs, whatever 類型 says
      t.eq("a search finds an ETF while 類型 is 股票", (q.value = "0050",
        q.dispatchEvent(new window.Event("input", { bubbles: true })), codes()), ["0050"]);
      t.ok("the count says the search spans both", /搜尋含股票與 ETF/.test(doc.getElementById("count").textContent));
      // A match the ranking hides: 外資連賣 lists only stocks 外資 is selling
      doc.querySelector('#presets button[data-preset="f-sell"]').click();
      t.ok("a hidden match is explained, not just missing",
        codes().length === 0 && /「0050」有 1 檔，但被「外資連賣」排行隱藏/.test(doc.querySelector("#t tr.empty").textContent),
        doc.querySelector("#t tr.empty").textContent);
      doc.getElementById("btn-reveal").click();
      t.eq("one tap shows it", codes(), ["0050"]);
      t.ok("…by leaving the preset", !doc.querySelector('#presets button[data-preset][aria-pressed="true"]'));
      q.value = ""; q.dispatchEvent(new window.Event("input", { bubbles: true }));
      t.eq("rows link to the stock page", doc.querySelector("#t tbody a").getAttribute("href"),
        "stock.html#" + codes()[0]);

      // Multi-condition extra filters & unit persistence
      click(th("f5"));                               // clear preset, all stocks
      click(doc.querySelector('#xfilters [data-xf="m-call"]'));
      t.eq("extra filter narrows by maintenance ratio < 130%", codes(), ["1103"]);
      t.ok("disposition badge renders on punished stock", !!doc.querySelector("#t tbody .tag-punish"));
      click(doc.querySelector('#xfilters [data-xf-clear]'));
      t.ok("clearing extra filters restores rows", codes().length > 1);
      preset("pe-low");
      t.eq("低本益比 sorts lowest positive PE first", codes(), ["1102", "1101", "1106", "6488", "1104", "1103"]);
      t.ok("notice badge renders on noticed stock", !!doc.querySelector("#t tbody .tag-notice"));
      const p2Row = [...doc.querySelectorAll("#t tbody tr")].find(r => r.querySelector(".code").textContent === "1103");
      t.eq("2-minute disposition renders 處置 2分",
        p2Row.querySelector(".tag-punish").textContent, "處置 2分");
      const p0Row = [...doc.querySelectorAll("#t tbody tr")].find(r => r.querySelector(".code").textContent === "1106");
      t.eq("unknown disposition interval (0) renders 處置 without 分",
        p0Row.querySelector(".tag-punish").textContent, "處置");
      click(doc.querySelector('#xfilters [data-xf="pe-15"]'));
      t.eq("PE < 15 extra filter keeps cheap stocks", codes(), ["1102", "1101", "1106"]);
      click(doc.querySelector('#xfilters [data-xf-clear]'));
      click(th("f5"));
      click(doc.querySelector('#xfilters [data-xf="alert-on"]'));
      t.eq("注意／處置 filter keeps alerted stocks", codes().sort(), ["1101", "1103", "1106"]);
      click(doc.querySelector('#xfilters [data-xf-clear]'));
      click(doc.querySelector('#xfilters [data-xf="no-punish"]'));
      t.ok("排除處置 hides punished stocks (including unknown interval 0)",
        !codes().includes("1103") && !codes().includes("1106") && codes().includes("1101"));
      click(doc.querySelector('#xfilters [data-xf-clear]'));
      seg("seg-unit", "share");
      t.eq("unit selection persists to localStorage", window.localStorage.getItem("atlas-screener-unit"), "share");
      // CSV export does not throw (jsdom lacks createObjectURL so stub it)
      window.URL.createObjectURL = () => "blob:test";
      window.URL.revokeObjectURL = () => {};
      doc.getElementById("btn-csv").click();
      t.ok("no uncaught errors", errors.length === 0, errors.slice(0, 3).join(" || ") || "clean");
    } finally { window.close(); }

    // A bookmarked ranking opens on it; more than a page of rows is paged
    const many = { ...DATA, rows: Array.from({ length: 130 }, (_, i) =>
      row({ code: String(2000 + i), tStreak: 1 + (i % 7), t5: i })) };
    dom = open(many, "http://localhost/screener.html#t-buy");
    ({ window } = dom); doc = window.document;
    try {
      await sleep(100);
      t.eq("[hash] opens on the bookmarked preset",
        doc.querySelector('[data-preset][aria-pressed="true"]').dataset.preset, "t-buy");
      t.eq("[paging] first 100 rows", doc.querySelectorAll("#t tbody tr").length, 100);
      t.ok("[paging] the count says so", doc.getElementById("count").textContent.includes("130") && !doc.getElementById("btn-more").hidden,
        doc.getElementById("count").textContent);
      doc.getElementById("btn-more").dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
      t.ok("[paging] 顯示更多 shows the rest", doc.querySelectorAll("#t tbody tr").length === 130 && doc.getElementById("btn-more").hidden);
    } finally { window.close(); }

    // #codes= hash limits the table to those exact symbols (used by backtest.html)
    dom = open(DATA, "http://localhost/screener.html#codes=1103,0050");
    ({ window } = dom); doc = window.document;
    try {
      await sleep(100);
      t.eq("[#codes=] shows only the requested symbols, ETFs included",
        [...doc.querySelectorAll("#t tbody tr:not(.empty) .code")].map(x => x.textContent).sort(),
        ["0050", "1103"]);
      doc.querySelector("[data-clear-codes]").dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
      t.ok("[#codes=] dismissing the code chip restores the rest",
        doc.querySelectorAll("#t tbody tr:not(.empty)").length > 2);
    } finally { window.close(); }

    // Legacy screener data without valuation/alert columns hides those controls
    const legacyCols = COLS.slice(0, -6);
    const legacyData = { ...DATA, cols: legacyCols, rows: ROWS.map(r => r.slice(0, legacyCols.length)) };
    dom = open(legacyData);
    ({ window } = dom); doc = window.document;
    try {
      await sleep(100);
      t.ok("[legacy] hides valuation presets and alert/PE extra filters when columns are absent",
        !doc.querySelector('[data-preset="pe-low"]') &&
        !doc.querySelector('[data-preset="yield-high"]') &&
        !doc.querySelector('#xfilters [data-xf="pe-15"]') &&
        !doc.querySelector('#xfilters [data-xf="alert-on"]') &&
        !doc.querySelector('#xfilters [data-xf="no-punish"]') &&
        !doc.querySelector('#t th[data-key="pe"]'));
      t.ok("[legacy] still renders rows cleanly", doc.querySelectorAll("#t tbody tr:not(.empty)").length > 0);
    } finally { window.close(); }

    // No data file: a notice, not an empty shell
    dom = open(null);
    ({ window } = dom); doc = window.document;
    try {
      await sleep(50);
      t.ok("[no data] the error banner explains how to build it",
        !doc.getElementById("error").hidden && doc.getElementById("app").hidden &&
        doc.getElementById("error").textContent.includes("screener.py"));
    } finally { window.close(); }
  }
};
