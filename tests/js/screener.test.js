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

    // ── R1–R4 columns, presets, sector filter, and R5 TWFWatchlist ───────
    const EXT_COLS = [
      ...COLS,
      "dp1", "dh1", "sBal", "sQuota", "mQuota", "shortMarginRatio", "marginUtilPct",
      "sblBal", "sblSell", "dayTradePct", "fHoldPct", "sector", "ampPct", "turnoverRate",
      "newHigh", "fullDelivery", "warnDispose", "disposeTriggers", "punishDaysLeft", "hasNextPunish"
    ];
    const extRow = over => {
      const base = {
        code: "1000", name: "股", otc: 0, tracked: 0, close: 100, chgPct: 1, volume: 10000, avgVol20: 10000,
        ret5: 0, ret20: 0, ma20Pct: 0, f1: 10, f5: 50, f20: 100, fStreak: 2, t1: 0, t5: 0, t20: 0, tStreak: 0, d1: 0, d5: 0,
        m1: 0, m5: 0, mBal: 1000, mChg5Pct: 0, mRatio: 160, mf1: null, mf5: null,
        hDate: "2026-11-13", hChgPct: 0, big400Pct: 50, big400Chg: 0, totalLots: 100000,
        pe: 20, pb: 2, yield: 3, notice: null, punish: null, punishEnd: null,
        dp1: 5, dh1: -2, sBal: 100, sQuota: 500, mQuota: 2000, shortMarginRatio: 10, marginUtilPct: 50,
        sblBal: 300, sblSell: 20, dayTradePct: 25, fHoldPct: 30, sector: "半導體業", ampPct: 3.5, turnoverRate: 1.5,
        newHigh: null, fullDelivery: 0, warnDispose: 0, disposeTriggers: null, punishDaysLeft: null, hasNextPunish: 0,
        ...over
      };
      return EXT_COLS.map(c => base[c]);
    };
    const EXT_DATA = {
      generatedAt: "2026-11-16T21:30:00",
      date: new Date().toISOString().slice(0, 10),
      cols: EXT_COLS,
      rows: [
        extRow({ code: "1101", name: "半導體甲", sector: "半導體業", shortMarginRatio: 35, marginUtilPct: 80, sblBal: 5000, dayTradePct: 48, fHoldPct: 75, turnoverRate: 8.5, newHigh: 250, warnDispose: 1, disposeTriggers: "連3", fStreak: 5 }),
        extRow({ code: "1102", name: "航運乙", sector: "航運業", shortMarginRatio: 12, marginUtilPct: 30, sblBal: 800, dayTradePct: 18, fHoldPct: 22, turnoverRate: 2.0, punish: 5, punishEnd: "2026-11-25", punishDaysLeft: 2, fStreak: 2 }),
        extRow({ code: "6488", name: "上櫃丙", otc: 1, sector: "半導體業", shortMarginRatio: 25, marginUtilPct: 60, sblBal: 2000, dayTradePct: 42, fHoldPct: 55, turnoverRate: 4.0, fullDelivery: 1, fStreak: 4 }),
        extRow({ code: "1109", name: "冷門警戒", sector: "半導體業", close: 12, volume: 100, warnDispose: 1, disposeTriggers: "連5", punish: 5, punishEnd: "2026-11-25", punishDaysLeft: 1, fullDelivery: 1, fStreak: 1 }),
        extRow({ code: "1110", name: "接續股", sector: "半導體業", punish: 5, punishEnd: "2026-11-25", punishDaysLeft: 1, hasNextPunish: 1, fullDelivery: 1, fStreak: 1 })
      ]
    };
    const apiStub = `<script>
      window.fetch = async url => {
        const u = String(url);
        if (u.endsWith("api/config")) return { ok: true, status: 200, json: async () => ({ accounts: true, googleClientId: "cid" }) };
        if (u.endsWith("api/me")) return {
          ok: true, status: 200,
          json: async () => ({
            user: { name: "Bob", email: "b@x" },
            favourites: ["1101", "1102"],
            groups: [
              { name: '<img src=x onerror="window.WL_XSS=1">自選A', codes: ["1101", "6488"], color: "blue" },
              { name: "航運組", codes: ["1102"], color: "green" }
            ]
          })
        };
        return { ok: false, status: 404, json: async () => ({}) };
      };
    </script>`;

    const extHtml = inlinePage(read("screener.html").replace("<title>", apiStub + "<title>"),
      { "data/screener.js": `window.SCREENER=${JSON.stringify(EXT_DATA)};` });
    dom = new JSDOM(extHtml, {
      runScripts: "dangerously", pretendToBeVisual: true, virtualConsole: vc,
      url: "http://localhost/screener.html#codes=1101,1102"
    });
    ({ window } = dom); doc = window.document;
    const codes2 = () => [...doc.querySelectorAll("#t tbody tr:not(.empty) .code")].map(x => x.textContent);
    const click2 = el => el.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    try {
      await sleep(120);
      t.ok("[R1-R4] renders new column groups in thead",
        doc.querySelector("#t thead tr.grp").textContent.includes("信用細項") &&
        doc.querySelector("#t thead tr.grp").textContent.includes("自營與外資") &&
        doc.querySelector("#t thead tr.grp").textContent.includes("動能與產業"));

      // R5: Watchlist bar mounted, XSS escaped, and intersects #codes= without mutating location.hash
      const wlBar = doc.getElementById("wl-bar");
      t.ok("[R5] watchlist bar renders groups and escapes XSS in group name",
        !wlBar.hidden && !wlBar.querySelector("img") && !window.WL_XSS &&
        wlBar.textContent.includes("我的自選"));
      t.eq("[#codes=] initially shows 1101 and 1102", codes2().sort(), ["1101", "1102"]);
      const grpAChip = [...wlBar.querySelectorAll(".wl-chip")].find(b => b.dataset.wlFilter !== "__all__" && b.textContent.includes("自選A"));
      click2(grpAChip);
      await sleep(20);
      t.eq("[R5] activating 自選A intersects #codes=1101,1102 with [1101,6488] -> [1101]",
        codes2(), ["1101"]);
      t.eq("[R5] toggling watchlist filter does not mutate location.hash",
        window.location.hash, "#codes=1101,1102");

      // Empty state when watchlist group + sector mismatch -> inline clear button
      const secSel = doc.getElementById("f-sector");
      t.ok("[R4] sector select populated with official sectors",
        !doc.getElementById("f-sector-wrap").hidden && secSel.options.length === 3);
      secSel.value = "航運業";
      secSel.dispatchEvent(new window.Event("change", { bubbles: true }));
      t.ok("[R5] empty watchlist + sector state offers #btn-clear-wl",
        codes2().length === 0 && !!doc.getElementById("btn-clear-wl"));
      click2(doc.getElementById("btn-clear-wl"));
      await sleep(20);
      t.eq("[R5] clicking #btn-clear-wl clears watchlist filter and restores 1102",
        codes2(), ["1102"]);

      // Clear sector & #codes= to verify R1-R4 presets and tags
      secSel.value = "all";
      secSel.dispatchEvent(new window.Event("change", { bubbles: true }));
      click2(doc.querySelector("[data-clear-codes]"));
      click2(doc.querySelector('[data-preset="short-ratio"]'));
      t.eq("[R2] 高券資比 preset sorts descending", codes2(), ["1101", "6488", "1102", "1109", "1110"]);

      // Disposal presets set minValue=0 & sync #seg-value so thin stocks (< 0.5 億) are included
      click2(doc.querySelector('#seg-value [data-v="10"]'));
      click2(doc.querySelector('[data-preset="warn-dispose"]'));
      t.eq("[R1] 明日再注意即處置 preset sets minValue=0, syncs #seg-value, and includes thin stock 1109",
        [doc.querySelector('#seg-value [data-v="0"]').getAttribute("aria-pressed"), codes2().sort()],
        ["true", ["1101", "1109"]]);
      t.ok("[R1] 處置警戒 tag renders on row", !!doc.querySelector("#t tbody .tag-warn"));

      click2(doc.querySelector('#seg-value [data-v="1"]'));
      click2(doc.querySelector('[data-preset="exit-soon"]'));
      t.eq("[R1] 即將出關 preset sets minValue=0, syncs #seg-value, excludes hasNextPunish=1 (1110), includes thin 1109",
        [doc.querySelector('#seg-value [data-v="0"]').getAttribute("aria-pressed"), codes2().sort()],
        ["true", ["1102", "1109"]]);
      t.ok("[R1] 倒數 tag renders on row", !!doc.querySelector("#t tbody .tag-exit"));

      click2(doc.querySelector('#seg-value [data-v="1"]'));
      click2(doc.querySelector('[data-preset="full-delivery"]'));
      t.eq("[R1] 全額交割 preset sets minValue=0, syncs #seg-value, and includes thin stock 1109",
        [doc.querySelector('#seg-value [data-v="0"]').getAttribute("aria-pressed"), codes2().sort()],
        ["true", ["1109", "1110", "6488"]]);
      t.ok("[R1] 全額交割 tag renders on row", !!doc.querySelector("#t tbody .tag-fd"));
      const row1110 = [...doc.querySelectorAll("#t tbody tr")].find(tr => tr.querySelector(".code").textContent === "1110");
      t.ok("[N1] row with hasNextPunish=1 renders 接續處置 tag instead of 倒數/明日出關",
        row1110 && row1110.textContent.includes("接續處置") && !/倒數|明日出關/.test(row1110.textContent));

      // Regression N2: switching from full-delivery (minValue=0) back to non-disposal preset restores savedMinValue=1
      click2(doc.querySelector('[data-preset="short-ratio"]'));
      t.eq("[N2] switching back to non-disposal preset restores savedMinValue (1) and #seg-value",
        [doc.querySelector('#seg-value [data-v="1"]').getAttribute("aria-pressed"), codes2().includes("1109")],
        ["true", false]);
      click2(doc.querySelector('#seg-value [data-v="0.5"]'));

      // Regression: applyCodes (#codes= hashchange) resets state.sector and #f-sector
      secSel.value = "航運業";
      secSel.dispatchEvent(new window.Event("change", { bubbles: true }));
      window.location.hash = "#codes=1101,6488";
      window.dispatchEvent(new window.HashChangeEvent("hashchange"));
      await sleep(30);
      t.eq("[R4/#codes=] hashchange resets #f-sector to all so requested codes are not hidden",
        [secSel.value, codes2().sort()],
        ["all", ["1101", "6488"]]);
      click2(doc.querySelector("[data-clear-codes]"));

      // #sector= deep-link hash filters by sector and resets minValue to 0
      window.location.hash = "#sector=" + encodeURIComponent("航運業");
      window.dispatchEvent(new window.HashChangeEvent("hashchange"));
      await sleep(30);
      t.eq("[R4/#sector=] hashchange selects sector, sets minValue=0, and filters rows",
        [secSel.value, doc.querySelector('#seg-value [data-v="0"]').getAttribute("aria-pressed"), codes2()],
        ["航運業", "true", ["1102"]]);
      secSel.value = "all";
      secSel.dispatchEvent(new window.Event("change", { bubbles: true }));

      // Extra filter chips: 當沖 > 40%
      click2(doc.querySelector("#t th[data-key=\"chgPct\"] button"));
      click2(doc.querySelector('#xfilters [data-xf="dt-40"]'));
      t.eq("[R2] 當沖 > 40% extra filter keeps 1101 and 6488", codes2().sort(), ["1101", "6488"]);

      // Regression: revealSorted() accounts for sticky th.stk / td.stk width (+12px buffer) so sorted columns never clip
      click2(doc.querySelector('#xfilters [data-xf-clear]'));
      const box = doc.getElementById("t").parentElement;
      const stkW = 160, colW = 86, viewW = 540, totalCols = doc.querySelectorAll("#t thead tr:last-child th").length;
      const totalW = stkW + totalCols * colW;
      let scrollX = 0;
      Object.defineProperty(box, "clientWidth", { configurable: true, get: () => viewW });
      Object.defineProperty(box, "scrollWidth", { configurable: true, get: () => totalW });
      Object.defineProperty(box, "scrollLeft", {
        configurable: true,
        get: () => scrollX,
        set: v => { scrollX = Math.max(0, Math.min(totalW - viewW, Number(v) || 0)); }
      });
      const origGbr = window.HTMLElement.prototype.getBoundingClientRect;
      window.HTMLElement.prototype.getBoundingClientRect = function() {
        if (this === box) return { left: 0, right: viewW, width: viewW, top: 0, bottom: 400, height: 400 };
        if (this.matches && this.matches("#t thead th.stk")) return { left: 0, right: stkW, width: stkW, top: 0, bottom: 58, height: 58 };
        if (this.matches && this.matches("#t tbody td.stk")) return { left: 0, right: stkW, width: stkW, top: 58, bottom: 90, height: 32 };
        if (this.matches && this.matches("#t thead tr:last-child th")) {
          const allTh = [...doc.querySelectorAll("#t thead tr:last-child th")];
          const idx = allTh.indexOf(this);
          const absL = stkW + idx * colW;
          return { left: absL - scrollX, right: absL + colW - scrollX, width: colW, top: 29, bottom: 58, height: 29 };
        }
        return origGbr.call(this);
      };
      // Trigger sorting on a far-right column (mRatio) and verify visual left edge stays >= stkW + 12px
      const mRatioBtn = doc.querySelector('#t th[data-key="mRatio"] button');
      const mRatioIdx = [...doc.querySelectorAll("#t thead tr:last-child th")].findIndex(h => h.dataset.key === "mRatio");
      const mRatioAbsL = stkW + mRatioIdx * colW;
      click2(mRatioBtn);
      await sleep(20);
      const visLeftAfter = mRatioAbsL - scrollX;
      const visRightAfter = visLeftAfter + colW;
      t.ok("[revealSorted] sorted far column stays clear of sticky th.stk (+12px buffer) and within viewport",
        scrollX > 0 && visLeftAfter >= stkW + 12 && visRightAfter <= viewW,
        `scrollX=${scrollX}, visLeft=${visLeftAfter}, visRight=${visRightAfter}, safeLeft=${stkW + 12}`);
      // Now switch back to f-buy (fStreak in 外資 group): group start (f1) must also sit clear of sticky td.stk
      click2(doc.querySelector('[data-preset="f-buy"]'));
      await sleep(20);
      const f1Idx = [...doc.querySelectorAll("#t thead tr:last-child th")].findIndex(h => h.dataset.key === "f1");
      const f1VisLeft = (stkW + f1Idx * colW) - scrollX;
      t.ok("[revealSorted] switching to f-buy keeps group start column f1 clear of sticky td.stk (+12px buffer)",
        f1VisLeft >= stkW + 12,
        `scrollX=${scrollX}, f1VisLeft=${f1VisLeft}, safeLeft=${stkW + 12}`);
      window.HTMLElement.prototype.getBoundingClientRect = origGbr;

      t.eq("[R1-R5] zero errors", errors, []);
    } finally { window.close(); }

    // ── B3: Condition Recipe Bar (Backtest → Screener) & Bridge Link (Screener → Backtest) ──
    const B3_COLS = [...COLS, "cap", "sector"];
    const b3Row = over => {
      const base = {
        code: "1000", name: "股", otc: 0, tracked: 0, close: 100, chgPct: 1, volume: 10000, avgVol20: 10000,
        ret5: 0, ret20: 0, ma20Pct: 0, f1: 10, f5: 100, f20: 200, fStreak: 2, t1: 10, t5: 80, t20: 160, tStreak: 6,
        d1: 0, d5: 0, m1: 0, m5: 0, mBal: 500, mChg5Pct: -6, mRatio: 160, mf1: null, mf5: null,
        hDate: "2026-11-13", hChgPct: -2, big400Pct: 50, big400Chg: 0.5, totalLots: 100000,
        pe: 18, pb: 2, yield: 3, notice: null, punish: null, punishEnd: null, cap: 500, sector: "半導體業",
        ...over
      };
      return B3_COLS.map(c => base[c]);
    };
    // 55 stocks so capRanks assigns 1..50 => 'large', 51..55 => 'mid'
    const b3Rows = [
      ...Array.from({ length: 50 }, (_, i) => b3Row({
        code: String(3001 + i), name: `大型${i + 1}`, cap: 10000 - i * 100,
        sector: i % 2 === 0 ? "半導體業" : "電腦及週邊",
        pe: i < 2 ? 12 : 22,
        punish: i === 1 ? 5 : null,
        otc: i === 2 ? 1 : 0
      })),
      b3Row({ code: "4001", name: "中型甲", cap: 400, sector: "半導體業", pe: 11, punish: null, otc: 0 }),
      b3Row({ code: "4002", name: "中型乙", cap: 350, sector: "航運業",   pe: 13, punish: 5,    otc: 0 }),
      b3Row({ code: "4003", name: "中型丙", cap: 300, sector: "半導體業", pe: 25, punish: null, otc: 1 }),
      b3Row({ code: "0050", name: "元大50", cap: 5000, sector: "ETF", pe: null })
    ];
    const B3_DATA = { generatedAt: "2026-11-16T21:30:00", date: new Date().toISOString().slice(0, 10), cols: B3_COLS, rows: b3Rows };
    const b3Html = inlinePage(read("screener.html"), { "data/screener.js": `window.SCREENER=${JSON.stringify(B3_DATA)};` });

    // B3a: Inbound from backtest (#codes=...&from=bt&c=...&label=...&size=mid&onlyNew=1)
    const btHash = "codes=4001,4002,4003,3001&from=bt&c=1.2.0.0.0.0.2&label=" +
      encodeURIComponent('<img src=x onerror="window.B3_XSS=1">融資減＋法人買') + "&size=mid&onlyNew=1";
    dom = new JSDOM(b3Html, {
      runScripts: "dangerously", pretendToBeVisual: true, virtualConsole: vc,
      url: "http://localhost/screener.html#" + btHash
    });
    ({ window } = dom); doc = window.document;
    const b3Codes = () => [...doc.querySelectorAll("#t tbody tr:not(.empty) .code")].map(x => x.textContent);
    const b3Click = el => el.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    try {
      await sleep(100);
      const { TWF } = window;
      // Helper unit checks on window.TWF
      t.eq("[B3/TWF] tierKeyToIdx & tierIdxToKey roundtrip",
        [TWF.tierKeyToIdx("all"), TWF.tierKeyToIdx("large"), TWF.tierKeyToIdx("mid"), TWF.tierKeyToIdx("small"), TWF.tierKeyToIdx("micro"), TWF.tierKeyToIdx("bad"),
         TWF.tierIdxToKey(0), TWF.tierIdxToKey(2), TWF.tierIdxToKey(99)],
        [0, 1, 2, 3, 4, 0, "all", "mid", "all"]);
      const built = TWF.buildScreenerBridgeHash({ codes: ["4001", "4002"], states: [1, 2, 0, 0, 0, 0, 2], label: "融資減＋法人買", size: "mid", onlyNew: true });
      t.ok("[B3/TWF] buildScreenerBridgeHash starts with codes= and roundtrips via parseScreenerBridgeHash",
        built.startsWith("codes=4001,4002&from=bt") &&
        JSON.stringify(TWF.parseScreenerBridgeHash(built)) === JSON.stringify({
          codes: ["4001", "4002"], from: "bt", c: "1.2.0.0.0.0.2", label: "融資減＋法人買", size: "mid", onlyNew: true
        }));
      t.eq("[B3/TWF] parseBacktestBridgeHash extracts from=sc, label and back",
        TWF.parseBacktestBridgeHash("#c=4.0.0.0.0.0.1&from=sc&label=%E6%8A%95%E4%BF%A1&back=t-buy"),
        { from: "sc", label: "投信", back: "t-buy", backHash: "t-buy" });
      t.eq("[B3/TWF] screenerToBacktest returns null for ETF or unmapped preset",
        [TWF.screenerToBacktest({ preset: "t-buy", type: "etf", size: "all" }),
         TWF.screenerToBacktest({ preset: "pe-low", type: "stock", size: "all" })],
        [null, null]);

      // Inbound Recipe Bar & preserved size tier
      const rBar = doc.getElementById("recipe-bar");
      t.ok("[B3 inbound] #recipe-bar is visible, escapes XSS, shows named recipe, onlyNew, 中型股 & return link",
        !rBar.hidden && !rBar.querySelector("img") && !window.B3_XSS &&
        rBar.textContent.includes("來自全市場回測") &&
        rBar.textContent.includes("融資減＋法人買") &&
        rBar.textContent.includes("僅新符合") &&
        rBar.textContent.includes("中型股") &&
        rBar.textContent.includes("原 4 檔，目前篩選後 3 檔") &&
        rBar.querySelector(".recipe-link").getAttribute("href") === "backtest.html#c=1.2.0.0.0.0.2");
      t.eq("[B3 inbound] preserves size=mid tier (excludes large 3001) & sets type=stock",
        [doc.querySelector('#seg-size [data-v="mid"]').getAttribute("aria-pressed"),
         doc.querySelector('#seg-type [data-v="stock"]').getAttribute("aria-pressed"),
         b3Codes().sort()],
        ["true", "true", ["4001", "4002", "4003"]]);
      t.ok("[B3 inbound] desktop xfilters drawer stays collapsed, no opaque codes chip, and outbound bridge stays hidden",
        !doc.getElementById("screener-xfilters-row").classList.contains("d-open") &&
        !doc.querySelector("[data-clear-codes]") &&
        doc.getElementById("bt-bridge-link").hidden);
      t.eq("[B3 a11y] #count sets aria-atomic=true",
        doc.getElementById("count").getAttribute("aria-atomic"), "true");

      // Stacking screener-only filters on top of active recipe (sector + no-punish + pe-15)
      const secEl = doc.getElementById("f-sector");
      secEl.value = "半導體業";
      secEl.dispatchEvent(new window.Event("change", { bubbles: true }));
      t.eq("[B3 stack] stacking sector=半導體業 narrows to 4001 & 4003 while keeping recipe active",
        [!rBar.hidden, rBar.textContent.includes("目前篩選後 2 檔"), b3Codes().sort()],
        [true, true, ["4001", "4003"]]);
      b3Click(doc.querySelector('#xfilters [data-xf="pe-15"]'));
      t.eq("[B3 stack] stacking PE < 15 further narrows to 4001 while keeping recipe active",
        [!rBar.hidden, rBar.textContent.includes("目前篩選後 1 檔"), b3Codes()],
        [true, true, ["4001"]]);

      // Clearing recipe restores default screener view and returns focus (never drops to body)
      const clearRecipeBtn = rBar.querySelector("[data-clear-recipe]");
      clearRecipeBtn.focus();
      b3Click(clearRecipeBtn);
      const activePresetBtn = doc.querySelector('#presets button[data-preset][aria-pressed="true"]');
      t.eq("[B3 clear] 清除條件配方 hides recipe bar, resets size to all, restores default f-buy preset & returns focus",
        [rBar.hidden,
         doc.querySelector('#seg-size [data-v="all"]').getAttribute("aria-pressed"),
         activePresetBtn && activePresetBtn.dataset.preset,
         doc.activeElement === activePresetBtn],
        [true, "true", "f-buy", true]);

      // A1 desktop drawer Escape closes drawer and returns focus to #btn-xfilters-toggle
      const xfToggle = doc.getElementById("btn-xfilters-toggle");
      const xfRow = doc.getElementById("screener-xfilters-row");
      b3Click(xfToggle);
      const firstXfChip = xfRow.querySelector("button[data-xf]");
      firstXfChip.focus();
      firstXfChip.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      t.eq("[A1 drawer] Escape inside #screener-xfilters-row closes drawer and restores focus to #btn-xfilters-toggle",
        [xfToggle.getAttribute("aria-expanded"), xfRow.classList.contains("d-open"), doc.activeElement === xfToggle],
        ["false", false, true]);

      // B3b: Outbound Screener → Backtest bridge link
      const btLink = doc.getElementById("bt-bridge-link");
      t.ok("[B3 outbound] hidden on unmapped preset (f-buy)", btLink.hidden);
      b3Click(doc.querySelector('[data-preset="t-buy"]'));
      b3Click(doc.querySelector('#seg-size [data-v="large"]'));
      t.ok("[B3 outbound] visible on 投信連買 + 大型股 with backtest.html#c=4.0.0.0.0.0.1&from=sc",
        !btLink.hidden &&
        btLink.getAttribute("href").startsWith("backtest.html#c=4.0.0.0.0.0.1&from=sc") &&
        btLink.getAttribute("href").includes("&back=t-buy") &&
        btLink.textContent.includes("投信連買") &&
        !!btLink.querySelector('svg[aria-hidden="true"]'));

      // Combined extra filters: f5-pos + t5-pos + m-down => inst=3, margin=2, size=1
      b3Click(doc.querySelector('[data-preset="f-buy"]'));
      b3Click(doc.querySelector('#xfilters [data-xf="f5-pos"]'));
      b3Click(doc.querySelector('#xfilters [data-xf="t5-pos"]'));
      b3Click(doc.querySelector('#xfilters [data-xf="m-down"]'));
      t.ok("[B3 outbound] combines f5-pos + t5-pos + m-down into c=3.2.0.0.0.0.1",
        !btLink.hidden &&
        btLink.getAttribute("href").startsWith("backtest.html#c=3.2.0.0.0.0.1&from=sc") &&
        btLink.textContent.includes("外資投信同買＋融資減少"));

      // Switching type to ETF hides outbound bridge link
      b3Click(doc.querySelector('#seg-type [data-v="etf"]'));
      t.ok("[B3 outbound] hides bridge link when type is ETF", btLink.hidden);

      t.eq("[B3] zero errors", errors, []);
    } finally { window.close(); }
  }
};
