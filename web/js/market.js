/**
 * 市場脈動 (market.html): official sector flows, full-market sector heatmap,
 * strong movers, market-wide & per-stock credit/SBL/day-trade, dealer split &
 * TAIFEX futures OI + QFII %, and disposal/full-delivery forecasts.
 *
 * Plain script, no module system: opens over file:// and HTTP alike.
 * Cross-file globals are read from window.* to satisfy ESLint no-undef.
 */
(function () {
  "use strict";

  const TWF = window.TWF;
  const {
    COLORS, readColors, CHART_FONT, chartTooltip, axisPointerLabel, has, nf, sgn, yi, sgnYi, fd,
    updatedAt, cls, esc, isNarrow, scrollOpts, segHandler, initTheme, showNoData, staleNote, whenCharts, stockUrl
  } = TWF;

  const rows = Array.isArray(window.TAIEX_DATA) ? window.TAIEX_DATA : [];
  const META = window.TAIEX_META || {};
  const pulse = (window.MARKET_PULSE && typeof window.MARKET_PULSE === "object")
    ? window.MARKET_PULSE : null;

  if (!rows.length && !pulse) {
    showNoData();
    return;
  }

  const EXTRA_COLORS = {};
  function readExtraColors() {
    readColors();
    Object.assign(EXTRA_COLORS, {
      prop: TWF.C("--c-prop") || COLORS.up,
      hedge: TWF.C("--c-hedge") || COLORS.foreign,
      short: TWF.C("--c-short") || COLORS.down,
      sbl: TWF.C("--c-sbl") || COLORS.cum
    });
  }
  readExtraColors();

  // ── State ─────────────────────────────────────────────────
  const PAGE = 100;
  const TABS = ["heatmap", "sectors", "movers", "credit", "flows", "disposal"];
  const state = {
    tab: "heatmap",
    creditMonths: isNarrow() ? 3 : 6,
    flowsMonths: isNarrow() ? 3 : 6,
    sectorMetric: "avgChgPct",
    sectorPeriod: 1,
    heatSize: "cap",
    heatColor: "chgPct",
    heatSector: "all",
    moverKind: "gainers",
    moverMkt: "all",
    futView: "net",
    wlCodes: null,
    wlMeta: null,
    creditShown: PAGE,
    creditQuery: "",
    qfiiShown: PAGE,
    qfiiQuery: "",
    selectedSector: null,
    sectorStocksShown: PAGE,
    sectorStocksQuery: "",
    sort: {
      sectors: { key: "avgChgPct", dir: -1 },
      sectorStocks: { key: "chgPct", dir: -1 },
      movers: { key: "chgPct", dir: -1 },
      credit: { key: "shortMarginRatio", dir: -1 },
      qfii: { key: "holdPct", dir: -1 },
      warn: { key: "consec", dir: -1 },
      active: { key: "daysLeft", dir: 1 },
      altered: { key: "chgPct", dir: -1 }
    }
  };

  // Optional per-stock lookup built once from data/screener.js (and pulse fallbacks),
  // so clicking any official sector row immediately shows its constituent stocks.
  const STOCK_MAP = new Map();
  (function buildStockLookup() {
    const sc = window.SCREENER;
    if (sc && Array.isArray(sc.cols) && Array.isArray(sc.rows)) {
      const idx = Object.fromEntries(sc.cols.map((c, i) => [c, i]));
      const get = (row, k) => (k in idx ? row[idx[k]] : null);
      for (const row of sc.rows) {
        const code = String(get(row, "code") || "");
        if (!code) continue;
        const close = get(row, "close");
        const volume = get(row, "volume");
        const avgVol20 = get(row, "avgVol20");
        const value = has(close) && has(volume) ? close * volume / 1e5 : null;
        const volRatio = has(volume) && has(avgVol20) && avgVol20 > 0 ? volume / avgVol20 : null;
        STOCK_MAP.set(code, {
          code,
          name: String(get(row, "name") || ""),
          otc: get(row, "otc") ? 1 : 0,
          sector: get(row, "sector") || null,
          close,
          chgPct: get(row, "chgPct"),
          ret5: get(row, "ret5"),
          ret20: get(row, "ret20"),
          volRatio,
          value,
          cap: get(row, "cap"),
          f1: get(row, "f1"),
          f5: get(row, "f5"),
          f20: get(row, "f20"),
          t1: get(row, "t1"),
          t5: get(row, "t5"),
          t20: get(row, "t20"),
          d1: get(row, "d1"),
          d5: get(row, "d5"),
          d20: get(row, "d20"),
          dayTradePct: get(row, "dayTradePct")
        });
      }
    }
    if (pulse) {
      const merge = list => {
        if (!Array.isArray(list)) return;
        for (const r of list) {
          const code = String(r && r.code || "");
          if (!code) continue;
          const prev = STOCK_MAP.get(code) || { code, name: "", otc: 0 };
          STOCK_MAP.set(code, {
            ...prev,
            name: prev.name || String(r.name || ""),
            otc: prev.otc || (r.otc ? 1 : 0),
            sector: prev.sector || r.sector || null,
            close: has(prev.close) ? prev.close : r.close,
            chgPct: has(prev.chgPct) ? prev.chgPct : r.chgPct,
            value: has(prev.value) ? prev.value : r.turnoverYi,
            f1: has(prev.f1) ? prev.f1 : r.foreign,
            dayTradePct: has(prev.dayTradePct) ? prev.dayTradePct : r.dayTradePct
          });
        }
      };
      if (pulse.movers && typeof pulse.movers === "object") {
        Object.values(pulse.movers).forEach(merge);
      }
      merge(pulse.credit);
      merge(pulse.qfii);
      if (pulse.disposal && typeof pulse.disposal === "object") {
        merge(pulse.disposal.warnTomorrow);
        merge(pulse.disposal.fullDelivery);
      }
    }
  })();

  const charts = {};
  let chartsReadyFlag = false;

  // ── Helpers ───────────────────────────────────────────────
  const gap = v => (has(v) ? v : "-");
  const kpiTile = (k, v, n, c = "") =>
    `<div class="kpi"><div class="k">${esc(k)}</div>` +
    `<div class="v num ${c}">${v}</div><div class="n num">${n || ""}</div></div>`;

  function lastOf(field) {
    for (let i = rows.length - 1; i >= 0; i--) {
      if (has(rows[i][field])) return { i, r: rows[i], v: rows[i][field] };
    }
    return null;
  }

  function prevOf(hit, field) {
    if (!hit || hit.i <= 0) return null;
    const v = rows[hit.i - 1][field];
    return has(v) ? v : null;
  }

  function rangeFrom(months) {
    if (!rows.length) return [];
    if (!months || months <= 0) return rows;
    const last = rows[rows.length - 1].date;
    const d = new Date(last + "T00:00:00Z");
    d.setUTCMonth(d.getUTCMonth() - months);
    const cut = d.toISOString().slice(0, 10);
    const idx = rows.findIndex(r => r.date >= cut);
    return idx > 0 ? rows.slice(idx) : rows;
  }

  function applyWatchlist(list) {
    if (!Array.isArray(list)) return [];
    if (!state.wlCodes) return list;
    return list.filter(r => state.wlCodes.has(String(r.code || "")));
  }

  function applyQuery(list, qStr) {
    const q = String(qStr || "").trim().toUpperCase();
    if (!q) return list;
    return list.filter(r =>
      (String(r.code || "") + " " + String(r.name || "")).toUpperCase().includes(q));
  }

  function stockCell(r) {
    const code = String(r.code || "");
    const name = String(r.name || "");
    const otc = r.otc ? '<span class="otc">上櫃</span>' : "";
    return `<a class="stk-link" href="${stockUrl(code)}">` +
      `<span class="code">${esc(code)}</span>` +
      `<span class="nm">${esc(name)}</span>${otc}</a>`;
  }

  function sortRows(list, key, dir, getVal) {
    const getter = getVal || (r => r[key]);
    return list.slice().sort((a, b) => {
      const av = getter(a);
      const bv = getter(b);
      const ah = has(av);
      const bh = has(bv);
      if (ah !== bh) return bh - ah;
      if (!ah && !bh) return String(a.code || "").localeCompare(String(b.code || ""));
      if (typeof av === "number" && typeof bv === "number") {
        if (av !== bv) return (av - bv) * dir;
      } else {
        const cmp = String(av).localeCompare(String(bv), "zh-Hant");
        if (cmp !== 0) return cmp * dir;
      }
      return String(a.code || a.sector || "").localeCompare(String(b.code || b.sector || ""));
    });
  }

  function clearWatchlistFilter() {
    if (window.TWFWatchlist && typeof window.TWFWatchlist.setFilter === "function") {
      window.TWFWatchlist.setFilter(null);
    } else {
      state.wlCodes = null;
      state.wlMeta = null;
      renderActiveTab();
    }
  }

  function renderSortableTable(tableId, columns, rawList, sortKey, emptyText, onResort, opts = {}) {
    const tbl = document.getElementById(tableId);
    if (!tbl) return { total: 0, shown: 0 };
    const thead = tbl.querySelector("thead");
    const tbody = tbl.querySelector("tbody");
    const st = state.sort[sortKey];
    const activeCol = columns.find(c => c.key === st.key) || columns[0];
    const sorted = sortRows(rawList, activeCol.key, st.dir, activeCol.val);
    const limit = opts.limit && opts.limit > 0 ? opts.limit : 0;
    const shown = limit ? sorted.slice(0, limit) : sorted;

    thead.innerHTML = "<tr>" + columns.map(c => {
      const clsAttr = c.txt ? ' class="txt"' : "";
      if (c.nosort) return `<th${clsAttr}>${esc(c.label)}</th>`;
      const aria = c.key === st.key
        ? ` aria-sort="${st.dir < 0 ? "descending" : "ascending"}"` : "";
      return `<th data-sort="${esc(c.key)}"${clsAttr}${aria}>` +
        `<button type="button">${esc(c.label)}</button></th>`;
    }).join("") + "</tr>";

    const clearBtn = state.wlCodes && !opts.hideClearWl
      ? ' <button type="button" class="btn btn-sm wl-clear-btn">清除自選篩選</button>' : "";

    tbody.innerHTML = shown.length
      ? shown.map(r => {
          const attr = opts.rowAttr ? opts.rowAttr(r) : "";
          const tr = `<tr${attr ? " " + attr : ""}>` + columns.map(c => {
            const classes = [
              c.txt ? "txt" : (c.tdCls ? c.tdCls(r) : ""),
              c.wrap ? "wrap-cell" : ""
            ].filter(Boolean).join(" ");
            return `<td${classes ? ` class="${classes}"` : ""}>${c.render(r)}</td>`;
          }).join("") + "</tr>";
          const extra = opts.afterRow ? opts.afterRow(r, columns.length) : "";
          return extra ? tr + extra : tr;
        }).join("")
      : `<tr><td class="empty-cell" colspan="${columns.length}">${esc(emptyText)}${clearBtn}</td></tr>`;

    if (opts.moreBtnId) {
      const moreBtn = document.getElementById(opts.moreBtnId);
      if (moreBtn) moreBtn.hidden = sorted.length <= shown.length;
    }

    tbody.onclick = e => {
      if (e.target.closest(".wl-clear-btn")) { clearWatchlistFilter(); return; }
      if (opts.onRowClick) opts.onRowClick(e);
    };

    thead.onclick = e => {
      const btn = e.target.closest("th[data-sort] button");
      if (!btn) return;
      const th = btn.parentElement;
      const key = th.dataset.sort;
      const col = columns.find(c => c.key === key);
      const wasFocused = thead.contains(document.activeElement);
      if (st.key === key) st.dir = -st.dir;
      else {
        st.key = key;
        st.dir = col && col.defaultDir ? col.defaultDir : -1;
      }
      if (onResort) onResort();
      else renderSortableTable(tableId, columns, rawList, sortKey, emptyText, onResort, opts);
      if (wasFocused) {
        const nextBtn = thead.querySelector(`th[data-sort="${key}"] button`);
        if (nextBtn) nextBtn.focus({ preventScroll: true });
      }
    };

    return { total: sorted.length, shown: shown.length };
  }

  function showChartEmpty(id, msg) {
    const el = document.getElementById(id);
    const emptyEl = document.getElementById(id + "-empty");
    if (el) el.hidden = true;
    if (emptyEl) {
      emptyEl.textContent = msg;
      emptyEl.hidden = false;
    }
    const existing = el && window.echarts ? window.echarts.getInstanceByDom(el) : charts[id];
    if (existing) existing.clear();
  }

  function clearChartEmpty(id) {
    const el = document.getElementById(id);
    const emptyEl = document.getElementById(id + "-empty");
    if (el) el.hidden = false;
    if (emptyEl) emptyEl.hidden = true;
  }

  function ensureChart(id) {
    if (!chartsReadyFlag || !window.echarts) return null;
    const el = document.getElementById(id);
    if (!el || el.hidden) return null;
    const panel = el.closest('[role="tabpanel"]');
    if (panel && panel.hidden) return null;
    let c = charts[id] || window.echarts.getInstanceByDom(el);
    if (!c) {
      c = window.echarts.init(el, null, { renderer: "canvas" });
      charts[id] = c;
    }
    return c;
  }

  function baseChartStyle() {
    const narrow = isNarrow();
    return {
      narrow,
      left: narrow ? 48 : 66,
      right: narrow ? 16 : 24,
      fontSize: narrow ? 11 : 12,
      titleSize: narrow ? 11.5 : 12,
      textStyle: { fontFamily: CHART_FONT },
      tooltip: chartTooltip({
        trigger: "axis",
        axisPointer: {
          type: "cross",
          lineStyle: { color: COLORS.pointer, width: 1, type: "dashed" },
          label: axisPointerLabel(true)
        }
      })
    };
  }

  function compactTick(v, narrow) {
    const a = Math.abs(v);
    if (a >= 10000) return (v / 10000).toFixed(v % 10000 === 0 ? 0 : 1) + "萬";
    if (narrow && a >= 1000) return (v / 1000).toFixed(0) + "k";
    return nf(v, 0);
  }

  // ── #sectors: Official Sector Flows ───────────────────────
  function filteredSectors() {
    const raw = (pulse && Array.isArray(pulse.sectors)) ? pulse.sectors : [];
    const hasCodes = raw.some(s => Array.isArray(s.codes));
    const list = state.wlCodes && hasCodes
      ? raw.filter(s => s.codes.some(c => state.wlCodes.has(String(c))))
      : raw;
    return { raw, list, hasCodes };
  }

  function sectorViewRow(sec, period) {
    if (period === 1) return sec;
    const p = period === 20 ? 20 : 5;
    const retKey = p === 20 ? "ret20" : "ret5";
    const fKey = p === 20 ? "f20" : "f5";
    const tKey = p === 20 ? "t20" : "t5";
    const dKey = p === 20 ? "d20" : "d5";
    const preAvg = sec[`avgChgPct${p}`];
    const preCap = sec[`capWeightedChgPct${p}`];
    const preF = sec[`foreignNet${p}Yi`];
    const preT = sec[`trustNet${p}Yi`];
    const preD = sec[`dealerNet${p}Yi`];
    const preUp = sec[`upCount${p}`];
    const preDn = sec[`downCount${p}`];
    const needCalc = !has(preAvg) || !has(preCap) || !has(preF) || !has(preT) || !has(preD) || !has(preUp) || !has(preDn);
    let calcAvg = null, calcCap = null, calcF = null, calcT = null, calcD = null, calcUp = null, calcDn = null;
    if (needCalc) {
      const stocks = sectorStocksOf(sec);
      let retSum = 0, retCnt = 0, capNum = 0, capDen = 0;
      let fSum = 0, fCnt = 0, tSum = 0, tCnt = 0, dSum = 0, dCnt = 0;
      let up = 0, dn = 0;
      for (const r of stocks) {
        const rv = r[retKey];
        if (has(rv)) {
          retSum += rv;
          retCnt++;
          if (rv > 0) up++;
          else if (rv < 0) dn++;
          if (has(r.cap) && r.cap > 0) {
            capNum += r.cap * rv;
            capDen += r.cap;
          }
        }
        if (has(r.close)) {
          if (has(r[fKey])) { fSum += r[fKey] * r.close / 1e5; fCnt++; }
          if (has(r[tKey])) { tSum += r[tKey] * r.close / 1e5; tCnt++; }
          if (has(r[dKey])) { dSum += r[dKey] * r.close / 1e5; dCnt++; }
        }
      }
      if (retCnt) {
        calcAvg = +(retSum / retCnt).toFixed(2);
        calcUp = up;
        calcDn = dn;
      }
      if (capDen > 0) calcCap = +(capNum / capDen).toFixed(2);
      if (fCnt) calcF = +fSum.toFixed(2);
      if (tCnt) calcT = +tSum.toFixed(2);
      if (dCnt) calcD = +dSum.toFixed(2);
    }
    return {
      ...sec,
      avgChgPct: has(preAvg) ? preAvg : calcAvg,
      capWeightedChgPct: has(preCap) ? preCap : calcCap,
      foreignNetYi: has(preF) ? preF : calcF,
      trustNetYi: has(preT) ? preT : calcT,
      dealerNetYi: has(preD) ? preD : calcD,
      upCount: has(preUp) ? preUp : calcUp,
      downCount: has(preDn) ? preDn : calcDn
    };
  }

  function renderSectorsChart(listOverride) {
    const list = listOverride || filteredSectors().list.map(s => sectorViewRow(s, state.sectorPeriod));
    if (!list.length) {
      showChartEmpty("sectors-chart", state.wlCodes
        ? "目前自選股所屬產業無資料" : "尚無產業流向資料（請執行 python3 pipeline/fetch_stocks.py）");
      return;
    }
    clearChartEmpty("sectors-chart");
    const metric = state.sectorMetric;
    const periodTag = state.sectorPeriod === 1 ? "今日" : `${state.sectorPeriod} 日`;
    const ranked = sortRows(list, metric, -1).reverse();
    const chartEl = document.getElementById("sectors-chart");
    if (chartEl) {
      chartEl.style.height = Math.max(460, ranked.length * 24 + 56) + "px";
    }
    const chart = ensureChart("sectors-chart");
    if (!chart) return;

    const st = baseChartStyle();
    const isPct = metric === "avgChgPct" || metric === "capWeightedChgPct";

    chart.setOption({
      backgroundColor: "transparent",
      animation: false,
      textStyle: st.textStyle,
      grid: { left: st.narrow ? 98 : 132, right: st.narrow ? 18 : 34, top: 14, bottom: 26 },
      xAxis: {
        type: "value", splitNumber: 4,
        axisLine: { show: false }, axisTick: { show: false },
        splitLine: { lineStyle: { color: COLORS.line2 } },
        axisLabel: { color: COLORS.ink3, fontSize: st.fontSize,
          formatter: v => isPct ? sgn(v, 1) + "%" : nf(v, 0) }
      },
      yAxis: {
        type: "category", data: ranked.map(r => r.sector || "未分類"),
        axisLine: { lineStyle: { color: COLORS.line } }, axisTick: { show: false },
        axisLabel: { color: COLORS.ink2, fontSize: st.narrow ? 11.5 : 12 }
      },
      tooltip: {
        ...st.tooltip,
        trigger: "item",
        formatter(p) {
          const r = ranked[p.dataIndex];
          if (!r) return "";
          const v = r[metric];
          return `<div><b>${esc(r.sector || "未分類")}</b>（${nf(r.count, 0)} 檔 · ${periodTag}）<br>` +
            `平均漲跌：${has(r.avgChgPct) ? sgn(r.avgChgPct, 2) + "%" : "—"}<br>` +
            `外資：${has(r.foreignNetYi) ? sgnYi(r.foreignNetYi, 2) : "—"} · ` +
            `投信：${has(r.trustNetYi) ? sgnYi(r.trustNetYi, 2) : "—"}<br>` +
            `目前圖表：<b>${has(v) ? (isPct ? sgn(v, 2) + "%" : yi(v, 2)) : "—"}</b></div>`;
        }
      },
      series: [{
        type: "bar", barMaxWidth: 18,
        data: ranked.map(r => {
          const v = r[metric];
          if (!has(v)) return { value: "-", itemStyle: { color: COLORS.ink4 } };
          const color = v >= 0 ? COLORS.up : COLORS.down;
          return { value: v, itemStyle: { color } };
        })
      }]
    }, { notMerge: true });
    chart.off("click");
    chart.on("click", p => {
      const r = ranked[p.dataIndex];
      if (r && r.sector) selectSector(r.sector, true);
    });
    chart.resize();
  }

  function sectorStocksOf(sec) {
    if (!sec) return [];
    const codes = Array.isArray(sec.codes) ? sec.codes.map(String) : [];
    if (codes.length) {
      return codes.map(code => STOCK_MAP.get(code) || { code, name: "", otc: 0, sector: sec.sector });
    }
    const out = [];
    for (const r of STOCK_MAP.values()) {
      if (r.sector === sec.sector) out.push(r);
    }
    return out;
  }

  function sectorExpandShell(sec, colSpan) {
    const nm = sec.sector || "未分類";
    const avgTxt = has(sec.avgChgPct) ? `平均 ${sgn(sec.avgChgPct, 2)}%` : "";
    const udTxt = (has(sec.upCount) || has(sec.downCount))
      ? `漲 ${has(sec.upCount) ? nf(sec.upCount, 0) : "—"} / 跌 ${has(sec.downCount) ? nf(sec.downCount, 0) : "—"}` : "";
    const hint = [`共 ${nf(sec.count, 0)} 檔`, avgTxt, udTxt].filter(Boolean).join(" · ");
    const href = "screener.html#sector=" + encodeURIComponent(nm);
    return `<tr class="sector-expand-row" data-sector-expand="${esc(nm)}">` +
      `<td colspan="${colSpan}" class="sector-expand-cell">` +
      `<div class="sector-expand" id="sector-detail">` +
      `<div class="sector-expand-bar">` +
      `<div class="sector-detail-head">` +
      `<strong id="sector-detail-title">${esc(nm)} · 成分股</strong>` +
      `<span class="hint num" id="sector-detail-hint">${esc(hint)}</span>` +
      `</div>` +
      `<div class="panel-tools">` +
      `<input type="search" id="sector-stocks-q" class="tbl-search" autocomplete="off" spellcheck="false" ` +
      `placeholder="搜尋代號或名稱" aria-label="搜尋產業成分股" value="${esc(state.sectorStocksQuery)}">` +
      `<span class="hint num" id="sector-stocks-count"></span>` +
      `<a class="panel-link" id="sector-screener-link" href="${href}">在籌碼排行檢視 →</a>` +
      `<button type="button" class="btn btn-sm" id="sector-detail-close" aria-label="收合產業成分股">✕</button>` +
      `</div></div>` +
      `<div class="sector-stocks-wrap"><table id="sector-stocks-table" class="num"><thead></thead><tbody></tbody></table></div>` +
      `<div class="more"><button type="button" class="btn btn-sm" id="sector-stocks-more" hidden>顯示更多</button></div>` +
      `</div></td></tr>`;
  }

  function renderSectorStocksTable(secOverride) {
    const box = document.getElementById("sector-detail");
    if (!box) return;
    const sec = secOverride || (state.selectedSector
      ? filteredSectors().list.find(s => s.sector === state.selectedSector) : null);
    if (!sec) return;

    const p = state.sectorPeriod;
    const retKey = p === 20 ? "ret20" : p === 5 ? "ret5" : "chgPct";
    const fKey = p === 20 ? "f20" : p === 5 ? "f5" : "f1";
    const tKey = p === 20 ? "t20" : p === 5 ? "t5" : "t1";
    const pLbl = p === 1 ? "" : `${p} 日`;

    const all = sectorStocksOf(sec);
    const wl = applyWatchlist(all);
    const filtered = applyQuery(wl, state.sectorStocksQuery);
    const cols = [
      { key: "code", label: "股票", txt: true, defaultDir: 1, render: r => stockCell(r) },
      { key: "close", label: "收盤", render: r => has(r.close) ? nf(r.close, 2) : "—" },
      { key: retKey, label: `${pLbl}漲跌 %`, tdCls: r => cls(r[retKey]),
        render: r => has(r[retKey]) ? sgn(r[retKey], 2) + "%" : "—" },
      { key: "value", label: "成交值（億）",
        render: r => has(r.value) ? nf(r.value, r.value < 10 ? 2 : 1) : "—" },
      { key: "cap", label: "市值（億）",
        render: r => has(r.cap) ? nf(r.cap, r.cap < 100 ? 1 : 0) : "—" },
      { key: fKey, label: `外資${pLbl}（張）`, tdCls: r => cls(r[fKey]),
        render: r => has(r[fKey]) ? sgn(r[fKey], 0) : "—" },
      { key: tKey, label: `投信${pLbl}（張）`, tdCls: r => cls(r[tKey]),
        render: r => has(r[tKey]) ? sgn(r[tKey], 0) : "—" },
      { key: "dayTradePct", label: "當沖 %",
        render: r => has(r.dayTradePct) ? nf(r.dayTradePct, 1) + "%" : "—" }
    ];
    const res = renderSortableTable("sector-stocks-table", cols, filtered, "sectorStocks",
      state.wlCodes ? "此產業在自選篩選下無符合成分股" : "此產業無符合成分股", () => renderSectorStocksTable(),
      { limit: state.sectorStocksShown, moreBtnId: "sector-stocks-more" });
    const cntEl = document.getElementById("sector-stocks-count");
    if (cntEl) {
      cntEl.textContent = `顯示 ${nf(res.shown)} / ${nf(res.total)} 檔` +
        (state.wlCodes ? `（自選篩選中，原 ${nf(all.length)} 檔）` : "");
    }
  }

  function wireSectorDetailControls() {
    const closeBtn = document.getElementById("sector-detail-close");
    if (closeBtn) closeBtn.onclick = () => selectSector(null, false);
    const qEl = document.getElementById("sector-stocks-q");
    if (qEl) {
      qEl.oninput = e => {
        state.sectorStocksQuery = e.target.value;
        state.sectorStocksShown = PAGE;
        renderSectorStocksTable();
      };
    }
    const moreBtn = document.getElementById("sector-stocks-more");
    if (moreBtn) {
      moreBtn.onclick = () => {
        state.sectorStocksShown += PAGE;
        renderSectorStocksTable();
      };
    }
  }

  function selectSector(name, scrollRow = false) {
    if (!name || (state.selectedSector === name && !scrollRow)) {
      state.selectedSector = null;
      state.sectorStocksQuery = "";
    } else {
      state.selectedSector = name;
      state.sectorStocksShown = PAGE;
      state.sectorStocksQuery = "";
    }
    renderSectors();
    if (scrollRow && state.selectedSector) {
      const tr = [...document.querySelectorAll("#sectors-table tbody tr[data-sector]")]
        .find(el => el.dataset.sector === state.selectedSector);
      if (tr && typeof tr.scrollIntoView === "function") tr.scrollIntoView(scrollOpts({ block: "nearest" }));
    }
  }

  function renderSectors() {
    const { raw, list: baseList, hasCodes } = filteredSectors();
    const list = baseList.map(s => sectorViewRow(s, state.sectorPeriod));
    if (state.selectedSector && !list.some(s => s.sector === state.selectedSector)) {
      state.selectedSector = null;
    }

    const hintEl = document.getElementById("sectors-hint");
    if (!raw.length) {
      hintEl.textContent = "尚無產業流向資料（請執行 python3 pipeline/fetch_stocks.py）。";
    } else if (state.wlCodes && hasCodes) {
      hintEl.textContent = `已套用自選篩選 · 顯示 ${nf(list.length)} / ${nf(raw.length)} 個官方產業 · 點任一產業查看成分股`;
    } else if (state.wlCodes) {
      hintEl.textContent = `共 ${nf(raw.length)} 個官方產業（已套用自選篩選 ${nf(state.wlCodes.size)} 檔）· 點任一產業查看成分股`;
    } else {
      hintEl.textContent = `共 ${nf(list.length)} 個官方產業（依公開資訊觀測站 t187ap03 分類）· 點任一產業查看成分股`;
    }

    const pLbl = state.sectorPeriod === 1 ? "" : `${state.sectorPeriod} 日`;
    const cols = [
      { key: "sector", label: "產業別", txt: true, defaultDir: 1,
        render: r => {
          const nm = r.sector || "未分類";
          const on = state.selectedSector === nm;
          return `<button type="button" class="sector-btn" data-sector="${esc(nm)}" aria-expanded="${on}">` +
            `<span class="caret" aria-hidden="true">${on ? "▾" : "▸"}</span><span>${esc(nm)}</span></button>`;
        } },
      { key: "count", label: "家數", render: r => has(r.count) ? nf(r.count, 0) : "—" },
      { key: "avgChgPct", label: `${pLbl}平均漲跌 %`, tdCls: r => cls(r.avgChgPct),
        render: r => has(r.avgChgPct) ? sgn(r.avgChgPct, 2) + "%" : "—" },
      { key: "capWeightedChgPct", label: `${pLbl}市值加權 %`, tdCls: r => cls(r.capWeightedChgPct),
        render: r => has(r.capWeightedChgPct) ? sgn(r.capWeightedChgPct, 2) + "%" : "—" },
      { key: "turnoverYi", label: "成交金額（億）",
        render: r => has(r.turnoverYi) ? nf(r.turnoverYi, 1) : "—" },
      { key: "foreignNetYi", label: `外資${pLbl}（億）`, tdCls: r => cls(r.foreignNetYi),
        render: r => has(r.foreignNetYi) ? sgn(r.foreignNetYi, 2) : "—" },
      { key: "trustNetYi", label: `投信${pLbl}（億）`, tdCls: r => cls(r.trustNetYi),
        render: r => has(r.trustNetYi) ? sgn(r.trustNetYi, 2) : "—" },
      { key: "dealerNetYi", label: `自營${pLbl}（億）`, tdCls: r => cls(r.dealerNetYi),
        render: r => has(r.dealerNetYi) ? sgn(r.dealerNetYi, 2) : "—" },
      { key: "upCount", label: "漲 / 跌家數", nosort: true,
        render: r => (has(r.upCount) || has(r.downCount))
          ? `<span class="pos">${has(r.upCount) ? nf(r.upCount, 0) : "—"}</span> / <span class="neg">${has(r.downCount) ? nf(r.downCount, 0) : "—"}</span>`
          : "—" }
    ];
    renderSortableTable("sectors-table", cols, list, "sectors",
      state.wlCodes && hasCodes ? "目前自選股在產業表中無符合列" : "尚無產業流向資料", renderSectors, {
        rowAttr: r => {
          const nm = r.sector || "未分類";
          const on = state.selectedSector === nm;
          return `data-sector="${esc(nm)}"${on ? ' class="sel" aria-selected="true"' : ""}`;
        },
        afterRow: (r, colSpan) => {
          const nm = r.sector || "未分類";
          return state.selectedSector === nm ? sectorExpandShell(r, colSpan) : "";
        },
        onRowClick: e => {
          if (e.target.closest(".sector-expand-row")) return;
          const tr = e.target.closest("tr[data-sector]");
          if (!tr) return;
          const nm = tr.dataset.sector;
          if (state.selectedSector === nm) selectSector(null, false);
          else selectSector(nm, false);
        }
      });
    renderSectorsChart(list);
    if (state.selectedSector) {
      const activeSec = list.find(s => (s.sector || "未分類") === state.selectedSector);
      renderSectorStocksTable(activeSec);
      wireSectorDetailControls();
    }
  }

  // ── #heatmap: Full-Market Sector Treemap ─────────────────
  const HEAT_STEPS = {
    chgPct: [0.5, 1.5, 3, 5, 7],
    ret5:   [1.5, 4, 7, 12, 18],
    ret20:  [3, 8, 15, 25, 35]
  };

  function heatColorOf(v, mode) {
    const isLight = document.documentElement.dataset.theme === "light";
    const flat = { bg: COLORS.surface2 || (isLight ? "#e3e0d6" : "#202a38"), fg: COLORS.ink || (isLight ? "#161613" : "#eef2f6") };
    if (!has(v)) return flat;
    if (mode === "volRatio") {
      if (v >= 2.5) return { bg: isLight ? "#9b2722" : "#9c2824", fg: "#ffffff" };
      if (v >= 1.8) return { bg: isLight ? "#c23b34" : "#b83d35", fg: "#ffffff" };
      if (v >= 1.3) return { bg: isLight ? "#e08476" : "#7c3b33", fg: isLight ? "#161613" : "#eef2f6" };
      if (v >= 0.8) return flat;
      if (v >= 0.5) return { bg: isLight ? "#7cc7a3" : "#1f543f", fg: isLight ? "#161613" : "#eef2f6" };
      return { bg: isLight ? "#1a704a" : "#126b49", fg: "#ffffff" };
    }
    const cuts = HEAT_STEPS[mode] || HEAT_STEPS.chgPct;
    const abs = Math.abs(v);
    if (abs < 0.05) return flat;
    const up = v > 0;
    // Every (bg, fg) tile pair clears WCAG AA >= 4.5:1 in both dark & light themes.
    const upPal = isLight
      ? [["#f0d3d2", "#161613"], ["#e3a6a3", "#161613"], ["#d4736f", "#161613"], ["#bf3630", "#ffffff"], ["#98221d", "#ffffff"]]
      : [["#4e2628", "#eef2f6"], ["#6f2c2d", "#eef2f6"], ["#923230", "#ffffff"], ["#b03631", "#ffffff"], ["#c93a34", "#ffffff"]];
    const dnPal = isLight
      ? [["#c8ebd9", "#161613"], ["#8fd6b4", "#161613"], ["#53ba8b", "#161613"], ["#19784f", "#ffffff"], ["#105738", "#ffffff"]]
      : [["#183c30", "#eef2f6"], ["#17503c", "#eef2f6"], ["#156447", "#ffffff"], ["#127753", "#ffffff"], ["#0e855c", "#ffffff"]];
    const pal = up ? upPal : dnPal;
    let idx = 0;
    while (idx < pal.length - 1 && abs >= cuts[idx + 1]) idx++;
    return { bg: pal[idx][0], fg: pal[idx][1] };
  }

  function renderHeatLegend() {
    const el = document.getElementById("heat-legend");
    if (!el) return;
    const mode = state.heatColor;
    let stops;
    if (mode === "volRatio") {
      stops = [
        ["<0.5x", 0.3], ["0.6x", 0.6], ["1.0x", 1.0], ["1.5x", 1.5], ["2.0x", 2.0], ["≥2.5x", 3.0]
      ];
    } else {
      const c = HEAT_STEPS[mode] || HEAT_STEPS.chgPct;
      stops = [
        [`≤-${c[4]}%`, -c[4] - 1], [`-${c[2]}%`, -c[2]], [`-${c[0]}%`, -c[0]],
        ["0%", 0],
        [`+${c[0]}%`, c[0]], [`+${c[2]}%`, c[2]], [`≥+${c[4]}%`, c[4] + 1]
      ];
    }
    const swatches = stops.map(([lbl, v]) => {
      const { bg, fg } = heatColorOf(v, mode);
      return `<span style="background:${bg};color:${fg}">${esc(lbl)}</span>`;
    }).join("");
    const tip = mode === "volRatio" ? "色階（量比 = 當日量 ÷ 20 日均量）" : "色階（台股紅漲綠跌）";
    el.innerHTML = `<span>${tip}</span><div class="heat-scale num">${swatches}</div>` +
      `<span>滾輪縮放・拖曳平移 · 點產業標題進入該產業 · 點個股前往個股籌碼</span>`;
  }

  function zoomHeatmap(factor) {
    const chart = charts["heatmap-chart"];
    if (!chart) return;
    const w = chart.getWidth();
    const h = chart.getHeight();
    if (!w || !h) return;
    let cur = null;
    try {
      const view = chart.getModel().getSeriesByIndex(0);
      const layout = view && view.getData() && view.getData().tree && view.getData().tree.root &&
        view.getData().tree.root.getLayout && view.getData().tree.root.getLayout();
      if (layout && layout.width > 0 && layout.height > 0) cur = layout;
    } catch { /* fallback to viewport */ }
    const base = cur || { x: 6, y: 6, width: w - 12, height: h - 12 };
    const cx = w / 2, cy = h / 2;
    const minW = w - 12, minH = h - 12;
    const maxW = minW * 12, maxH = minH * 12;
    const nextW = Math.min(maxW, Math.max(minW, base.width * factor));
    const nextH = Math.min(maxH, Math.max(minH, base.height * factor));
    const scaleX = nextW / base.width, scaleY = nextH / base.height;
    let nextX = cx - (cx - base.x) * scaleX;
    let nextY = cy - (cy - base.y) * scaleY;
    if (nextW <= minW + 1) { nextX = 6; nextY = 6; }
    chart.dispatchAction({
      type: "treemapRender",
      seriesIndex: 0,
      rootRect: { x: nextX, y: nextY, width: nextW, height: nextH }
    });
  }

  const HEAT_MIN_TILE = 1500;    // px²: enough for a 4-digit code
  const HEAT_HEADER_LOSS = 0.8;  // share of the chart left after headers and gaps

  // Full-market view: fold stocks whose tile would be unreadable into one
  // "其他 N 檔" tile per sector. Mutates `tree`; opening the sector shows them all.
  function foldHeatTail(tree, px) {
    if (!(px > 0)) return;
    const areas = tree.flatMap(sec => sec.children.map(c => c.value)).sort((a, b) => b - a);
    let sum = 0, cut = Infinity;
    for (const a of areas) {
      sum += a;
      if (a / sum * px * HEAT_HEADER_LOSS < HEAT_MIN_TILE) break;
      cut = a;
    }
    for (const sec of tree) {
      const sorted = [...sec.children].sort((a, b) => b.value - a.value);
      const kept = sorted.filter((c, i) => i === 0 || c.value >= cut);
      const rest = sorted.slice(kept.length);
      if (rest.length < 2) continue;
      const vals = rest.map(c => c.metricVal).filter(has);
      const avg = vals.length ? vals.reduce((x, y) => x + y, 0) / vals.length : null;
      const { bg, fg } = heatColorOf(avg, state.heatColor);
      kept.push({
        name: `其他 ${rest.length} 檔`,
        sector: sec.sector,
        foldedCount: rest.length,
        metricTxt: heatMetricText(avg, state.heatColor),
        // A doorway, not a measurement: never larger than the smallest stock shown.
        value: Math.min(kept[kept.length - 1].value, rest.reduce((x, c) => x + c.value, 0)),
        itemStyle: { ...rest[0].itemStyle, color: bg },
        label: { color: fg }
      });
      sec.children = kept;
    }
  }

  // The sector's figure for the metric on show: a plain mean of its stocks, as the
  // pipeline computes avgChgPct (the only one it stores).
  function sectorHeatMetric(sec, mode) {
    if (mode === "chgPct") return sec.avgChgPct;
    const vals = sectorStocksOf(sec).map(r => r[mode]).filter(has);
    return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
  }

  function heatMetricText(v, mode) {
    return !has(v) ? "—" : mode === "volRatio" ? nf(v, 2) + "x" : sgn(v, 2) + "%";
  }

  // Whole lines only: a clipped "23…" or "+5…" reads as a wrong code or number.
  const HEAT_LABEL_SIZE = 11, HEAT_LABEL_LINE = 14;
  function heatTextWidth(text, size) {
    let w = 0;
    for (const ch of text) w += ch.charCodeAt(0) > 0x2e7f ? size : size * 0.6;
    return w;
  }
  function heatTileLabel(d, w, h) {
    const code = d.code || "", name = d.name || "", metric = d.metricTxt || "";
    const options = d.foldedCount
      ? [[name, metric], [name], [`+${d.foldedCount}`]]
      : [[code, name, metric], [code, metric], [code, name], [code]];
    const fit = options.find(lines => lines.length * HEAT_LABEL_LINE <= h - 2 &&
      lines.every(t => heatTextWidth(t, HEAT_LABEL_SIZE) <= w - 2));
    return fit ? fit.join("\n") : "";
  }
  // Laid-out size of a node; the treemap lays out before it asks for labels, so
  // this is current on every zoom step too.
  function heatNodeSize(chart, dataIndex) {
    try {
      const node = chart.getModel().getSeriesByIndex(0).getData().tree.getNodeByDataIndex(dataIndex);
      const { width, height } = node.getLayout();
      return width > 0 && height > 0 ? [width, height] : [0, 0];
    } catch { return [0, 0]; }
  }

  let liveHeatmap = null;
  let liveMovers = null;
  function isLiveSnapshotActive(snap) {
    if (!snap) return false;
    if (snap.state === "regular") return true;
    const baseDate = (pulse && pulse.date) || "";
    return !!(snap.date && baseDate && snap.date > baseDate);
  }
  function activeLiveHeatmap() {
    return (liveHeatmap && liveHeatmap.quotes && isLiveSnapshotActive(liveHeatmap)) ? liveHeatmap : null;
  }
  function activeLiveMovers() {
    return (liveMovers && liveMovers.movers && isLiveSnapshotActive(liveMovers)) ? liveMovers : null;
  }

  function renderHeatmap() {
    const rawSectors = (pulse && Array.isArray(pulse.sectors)) ? pulse.sectors : [];
    const selEl = document.getElementById("heat-sector");
    if (selEl) {
      const names = rawSectors.map(s => s.sector).filter(Boolean).sort((a, b) => a.localeCompare(b, "zh-Hant"));
      const curOpts = [...selEl.options].slice(1).map(o => o.value).join("\n");
      if (curOpts !== names.join("\n")) {
        selEl.innerHTML = '<option value="all">全部產業</option>' +
          names.map(s => `<option value="${esc(s)}">${esc(s)}</option>`).join("");
      }
      if (state.heatSector !== "all" && !names.includes(state.heatSector)) state.heatSector = "all";
      selEl.value = state.heatSector;
    }
    const backBtn = document.getElementById("btn-heat-back");
    if (backBtn) backBtn.hidden = state.heatSector === "all";

    renderHeatLegend();
    updateHeatmapToolsSummary();

    const hintEl = document.getElementById("heatmap-hint");
    if (!rawSectors.length) {
      if (hintEl) hintEl.textContent = "尚無產業熱力圖資料（請執行 python3 pipeline/fetch_stocks.py）。";
      showChartEmpty("heatmap-chart", "尚無產業熱力圖資料（請執行 python3 pipeline/fetch_stocks.py）");
      return;
    }

    const sizeKey = state.heatSize;
    const colorKey = state.heatColor;
    const isLight = document.documentElement.dataset.theme === "light";
    const borderCol = isLight ? (COLORS.surface || "#fbfaf7") : (COLORS.bg || "#0b0f14");
    const grpBorder = COLORS.line || (isLight ? "#c6c3b6" : "#3c4a5e");
    const grpHeaderBg = COLORS.surface2 || (isLight ? "#e3e0d6" : "#202a38");

    const sectorsToUse = state.heatSector === "all"
      ? rawSectors : rawSectors.filter(s => s.sector === state.heatSector);

    const tree = [];
    let stockCount = 0;
    const hasStockLookup = STOCK_MAP.size > 0;
    const liveH = activeLiveHeatmap();
    const liveQuotes = liveH ? liveH.quotes : null;
    if (hasStockLookup) {
      for (const sec of sectorsToUse) {
        const stocks = applyWatchlist(sectorStocksOf(sec));
        const children = [];
        for (const r of stocks) {
          const area = sizeKey === "value"
            ? (has(r.value) && r.value > 0 ? r.value : 0)
            : (has(r.cap) && r.cap > 0 ? r.cap : (has(r.value) && r.value > 0 ? r.value : 0));
          if (area <= 0) continue;
          const lq = liveQuotes && liveQuotes[r.code];
          const closeVal = lq && has(lq[0]) ? lq[0] : r.close;
          const chgPctVal = lq && has(lq[1]) ? lq[1] : r.chgPct;
          const cv = colorKey === "chgPct" ? chgPctVal : r[colorKey];
          const { bg, fg } = heatColorOf(cv, colorKey);
          const metricTxt = heatMetricText(cv, colorKey);
          children.push({
            name: r.name || r.code,
            code: r.code,
            sector: sec.sector,
            otc: r.otc,
            close: closeVal,
            chgPct: chgPctVal,
            ret5: r.ret5,
            ret20: r.ret20,
            volRatio: r.volRatio,
            cap: r.cap,
            value: area,
            turnoverYi: r.value,
            metricVal: cv,
            metricTxt,
            itemStyle: { color: bg, borderColor: borderCol, borderWidth: 1 },
            label: { color: fg }
          });
        }
        if (children.length) {
          stockCount += children.length;
          const secMetric = sectorHeatMetric(sec, colorKey);
          tree.push({
            name: sec.sector || "未分類",
            sector: sec.sector || "未分類",
            metricVal: secMetric,
            metricTxt: heatMetricText(secMetric, colorKey),
            turnoverYi: sec.turnoverYi,
            count: children.length,
            children,
            // The fill shows only when the sector is too small to draw its stocks.
            itemStyle: { color: heatColorOf(secMetric, colorKey).bg, borderColor: grpBorder, borderWidth: 2, gapWidth: 2 }
          });
        }
      }
      const el = document.getElementById("heatmap-chart");
      if (state.heatSector === "all" && el) foldHeatTail(tree, el.clientWidth * el.clientHeight);
    } else {
      for (const sec of sectorsToUse) {
        if (state.wlCodes && Array.isArray(sec.codes) && !sec.codes.some(c => state.wlCodes.has(String(c)))) continue;
        const area = has(sec.turnoverYi) && sec.turnoverYi > 0 ? sec.turnoverYi : (sec.count || 1);
        const cv = sec.avgChgPct;
        const { bg, fg } = heatColorOf(cv, "chgPct");
        tree.push({
          name: sec.sector || "未分類",
          sector: sec.sector || "未分類",
          turnoverYi: sec.turnoverYi,
          count: sec.count,
          value: area,
          metricVal: cv,
          metricTxt: has(cv) ? sgn(cv, 2) + "%" : "—",
          itemStyle: { color: bg, borderColor: borderCol, borderWidth: 2 },
          label: { color: fg }
        });
      }
    }

    const sizeLabel = { cap: "市值", value: "成交值" }[sizeKey] || "市值";
    const colorLabel = { chgPct: "今日漲跌", ret5: "近 5 日漲跌", ret20: "近 20 日漲跌", volRatio: "量比" }[colorKey] || "今日漲跌";
    if (hintEl) {
      const baseHint = hasStockLookup
        ? `面積＝${sizeLabel} · 顏色＝${colorLabel} · ${nf(tree.length)} 產業 / ${nf(stockCount)} 檔` +
          (state.wlCodes ? "（自選篩選中）" : "")
        : `面積＝${sizeLabel} · 顏色＝產業平均漲跌 · ${nf(tree.length)} 產業`;
      const liveBdg = (liveH && hasStockLookup && colorKey === "chgPct")
        ? `<span class="live-bdg${liveH.state === "regular" ? "" : " closed"}">${liveH.state === "regular" ? "盤中即時" : "今日"}${liveH.timeText ? " " + esc(liveH.timeText) : ""} · 前 ${nf(liveH.count, 0)} 檔</span>`
        : "";
      hintEl.innerHTML = esc(baseHint) + liveBdg;
    }

    if (!tree.length) {
      showChartEmpty("heatmap-chart", state.wlCodes
        ? "目前自選股在熱力圖條件下無符合個股" : "此篩選條件下無符合個股");
      return;
    }

    clearChartEmpty("heatmap-chart");
    const chart = ensureChart("heatmap-chart");
    if (!chart) return;
    const st = baseChartStyle();
    const isSingleLevel = !hasStockLookup;

    chart.setOption({
      backgroundColor: "transparent",
      animation: false,
      textStyle: st.textStyle,
      tooltip: {
        ...st.tooltip,
        trigger: "item",
        formatter(info) {
          const d = info && info.data;
          if (!d) return "";
          if (d.code) {
            return `<div style="min-width:170px">` +
              `<div style="font-weight:600;margin-bottom:4px">${esc(d.code)} ${esc(d.name)}${d.otc ? "（上櫃）" : ""}</div>` +
              `<div>產業：${esc(d.sector || "—")}</div>` +
              `<div>收盤：<b>${has(d.close) ? nf(d.close, 2) : "—"}</b>（${has(d.chgPct) ? sgn(d.chgPct, 2) + "%" : "—"}）</div>` +
              (has(d.ret5) ? `<div>近 5 日：${sgn(d.ret5, 1)}%${has(d.ret20) ? ` · 近 20 日：${sgn(d.ret20, 1)}%` : ""}</div>` : "") +
              (has(d.cap) ? `<div>市值：${yi(d.cap, 1)}${has(d.turnoverYi) ? ` · 成交值：${yi(d.turnoverYi, 1)}` : ""}</div>` : "") +
              (has(d.volRatio) ? `<div>量比：${nf(d.volRatio, 2)} 倍</div>` : "") +
              `</div>`;
          }
          if (d.foldedCount) {
            return `<div><b>${esc(d.sector)} · ${esc(d.name)}</b><br>平均：${esc(d.metricTxt)}<br>點擊展開該產業全部個股</div>`;
          }
          return `<div><b>${esc(d.name)}</b>（${nf(d.count || 0, 0)} 檔）<br>` +
            `平均${isSingleLevel ? "今日漲跌" : colorLabel}：${esc(d.metricTxt)}<br>` +
            `成交值：${has(d.turnoverYi) ? yi(d.turnoverYi, 1) : "—"}</div>`;
        }
      },
      series: [{
        type: "treemap",
        left: 6, right: 6, top: 6, bottom: 6,
        roam: true,
        scaleLimit: { min: 1, max: 12 },
        nodeClick: false,
        breadcrumb: { show: false },
        visibleMin: 60,
        childrenVisibleMin: 0,
        data: tree,
        levels: isSingleLevel ? [{
          itemStyle: { borderColor: borderCol, borderWidth: 0, gapWidth: 3 },
          upperLabel: { show: false }
        }, {
          itemStyle: { borderColor: borderCol, borderWidth: 2, gapWidth: 2 },
          label: {
            show: true,
            formatter: p => `${p.data.name}\n${p.data.metricTxt}`,
            fontSize: st.narrow ? 12 : 12.5,
            lineHeight: 17,
            fontWeight: 600
          }
        }] : [{
          itemStyle: { borderColor: grpBorder, borderWidth: 0, gapWidth: 4 },
          upperLabel: { show: false }
        }, {
          itemStyle: { borderColor: grpBorder, borderWidth: 3, gapWidth: 2 },
          upperLabel: {
            show: true,
            height: 24,
            backgroundColor: grpHeaderBg,
            color: COLORS.ink,
            fontSize: 12,
            fontWeight: 700,
            padding: [0, 8],
            overflow: "truncate",
            formatter: p => {
              const d = p.data || {};
              const name = d.name || "";
              const full = has(d.metricVal) ? `${name}  ${d.metricTxt}` : name;
              const [w] = heatNodeSize(chart, p.dataIndex);
              return heatTextWidth(full, 12) <= w - 20 ? full : name;
            }
          },
          emphasis: {
            upperLabel: { backgroundColor: COLORS.surface2, color: COLORS.ink }
          }
        }, {
          itemStyle: { borderColor: borderCol, borderWidth: 1, gapWidth: 1 },
          emphasis: {
            itemStyle: { borderColor: COLORS.ink, borderWidth: 2 }
          },
          label: {
            show: true,
            position: "inside",
            overflow: "none",  // heatTileLabel only returns lines that fit
            padding: 0,
            formatter: p => heatTileLabel(p.data || {}, ...heatNodeSize(chart, p.dataIndex)),
            fontSize: HEAT_LABEL_SIZE,
            lineHeight: HEAT_LABEL_LINE,
            fontWeight: 600
          }
        }]
      }]
    }, { notMerge: true });

    chart.off("click");
    chart.on("click", params => {
      const d = params && params.data;
      if (!d) return;
      if (d.code) {
        window.location.href = stockUrl(d.code);
      } else if (d.sector) {
        state.heatSector = state.heatSector === d.sector ? "all" : d.sector;
        renderHeatmap();
      }
    });
    chart.resize();
  }

  // ── #movers: Strong Movers ────────────────────────────────
  const ORDINARY_CODE_RE = /^[1-9]\d{3}$/;
  const LIVE_MOVER_LIMIT = 25;

  function liveMoverMetrics(s, lq) {
    const price = has(lq[0]) ? lq[0] : null;
    const chgPct = has(lq[1]) ? lq[1] : null;
    const ampPct = has(lq[2]) ? lq[2] : null;
    const volLots = has(lq[3]) ? lq[3] : null;
    const turnoverYi = has(price) && has(volLots) ? +(price * volLots / 1e5).toFixed(2) : null;
    const turnoverRate = has(volLots) && s && has(s.cap) && s.cap > 0 && has(s.close) && s.close > 0
      ? +(volLots / (s.cap * 1e5 / s.close) * 100).toFixed(2) : null;
    return { price, chgPct, ampPct, volLots, turnoverYi, turnoverRate };
  }

  function buildLiveMovers(liveH, kind) {
    if (!liveH || !liveH.quotes || STOCK_MAP.size === 0) return null;
    const liveKinds = {
      gainers: {
        pred: r => has(r.chgPct) && r.chgPct > 0,
        cmp: (a, b) => (b.chgPct - a.chgPct) || ((b.turnoverYi || 0) - (a.turnoverYi || 0)) || a.code.localeCompare(b.code)
      },
      losers: {
        pred: r => has(r.chgPct) && r.chgPct < 0,
        cmp: (a, b) => (a.chgPct - b.chgPct) || ((b.turnoverYi || 0) - (a.turnoverYi || 0)) || a.code.localeCompare(b.code)
      },
      turnoverRate: {
        pred: r => has(r.turnoverRate) && r.turnoverRate > 0,
        cmp: (a, b) => (b.turnoverRate - a.turnoverRate) || ((b.turnoverYi || 0) - (a.turnoverYi || 0)) || a.code.localeCompare(b.code)
      },
      amplitude: {
        pred: r => has(r.ampPct) && r.ampPct > 0,
        cmp: (a, b) => (b.ampPct - a.ampPct) || ((b.turnoverYi || 0) - (a.turnoverYi || 0)) || a.code.localeCompare(b.code)
      }
    };
    const spec = liveKinds[kind];
    if (!spec) return null;

    const tw = [];
    const tp = [];
    let hasMetric = kind === "gainers" || kind === "losers";
    for (const [code, lq] of Object.entries(liveH.quotes)) {
      if (!ORDINARY_CODE_RE.test(code) || !Array.isArray(lq)) continue;
      const s = STOCK_MAP.get(code);
      if (!s) continue;
      const mv = liveMoverMetrics(s, lq);
      if (kind === "amplitude" && has(mv.ampPct)) hasMetric = true;
      if (kind === "turnoverRate" && has(mv.turnoverRate)) hasMetric = true;
      const row = {
        code,
        name: s.name || "",
        otc: s.otc ? 1 : 0,
        sector: s.sector || null,
        close: mv.price,
        chgPct: mv.chgPct,
        volume: mv.volLots,
        turnoverYi: mv.turnoverYi,
        turnoverRate: mv.turnoverRate,
        ampPct: mv.ampPct,
        newHigh: null
      };
      if (!spec.pred(row)) continue;
      (row.otc ? tp : tw).push(row);
    }
    if (!hasMetric) return null;
    tw.sort(spec.cmp);
    tp.sort(spec.cmp);
    return tw.slice(0, LIVE_MOVER_LIMIT).concat(tp.slice(0, LIVE_MOVER_LIMIT)).sort(spec.cmp);
  }

  function renderMovers() {
    const m = (pulse && pulse.movers) || {};
    const liveM = activeLiveMovers();
    const liveH = activeLiveHeatmap();
    const liveQuotes = liveH ? liveH.quotes : null;
    const fullLiveList = (liveM && Array.isArray(liveM.movers[state.moverKind]))
      ? liveM.movers[state.moverKind].map(r => {
        const s = STOCK_MAP.get(r.code);
        return {
          ...r,
          name: r.name || (s && s.name) || "",
          sector: r.sector || (s && s.sector) || null,
          newHigh: null
        };
      })
      : null;
    const fallbackLiveList = (!fullLiveList && liveH) ? buildLiveMovers(liveH, state.moverKind) : null;
    const liveList = fullLiveList || fallbackLiveList;
    const isFullLive = Array.isArray(fullLiveList);
    const isLiveRanked = Array.isArray(liveList);
    let raw;
    let hasLiveOverlay = false;
    if (isLiveRanked) {
      raw = liveList;
    } else {
      const base = Array.isArray(m[state.moverKind]) ? m[state.moverKind] : [];
      if (liveQuotes) {
        raw = base.map(r => {
          const lq = liveQuotes[r.code];
          if (!Array.isArray(lq)) return r;
          hasLiveOverlay = true;
          const mv = liveMoverMetrics(STOCK_MAP.get(r.code), lq);
          return {
            ...r,
            close: has(mv.price) ? mv.price : r.close,
            chgPct: has(mv.chgPct) ? mv.chgPct : r.chgPct,
            turnoverYi: has(mv.turnoverYi) ? mv.turnoverYi : r.turnoverYi,
            turnoverRate: has(mv.turnoverRate) ? mv.turnoverRate : r.turnoverRate,
            ampPct: has(mv.ampPct) ? mv.ampPct : r.ampPct
          };
        });
      } else {
        raw = base;
      }
    }

    const byMkt = state.moverMkt === "all" ? raw
      : raw.filter(r => (state.moverMkt === "tpex") === !!r.otc);
    const list = applyWatchlist(byMkt);

    const countEl = document.getElementById("movers-count");
    const baseCount = `顯示 ${nf(list.length)} 檔（上市、上櫃各至多前 25 檔）` +
      (state.wlCodes ? ` · 自選篩選中，原 ${nf(byMkt.length)} 檔` : "");
    const liveSrc = isFullLive ? liveM : liveH;
    const liveScope = isFullLive
      ? `全市場 ${nf(liveM.scanned, 0)} 檔`
      : (liveH ? `前 ${nf(liveH.count, 0)} 檔` : "");
    const liveBdg = (isLiveRanked && liveSrc)
      ? `<span class="live-bdg${liveSrc.state === "regular" ? "" : " closed"}">${liveSrc.state === "regular" ? "盤中即時" : "今日"}${liveSrc.timeText ? " " + esc(liveSrc.timeText) : ""} · ${liveScope}</span>`
      : (hasLiveOverlay && liveH
        ? `<span class="live-bdg${liveH.state === "regular" ? "" : " closed"}">現價${liveH.state === "regular" ? "即時" : "今日"}${liveH.timeText ? " " + esc(liveH.timeText) : ""}</span>`
        : "");
    countEl.innerHTML = esc(baseCount) + liveBdg;

    const cols = [
      { key: "code", label: "股票", txt: true, defaultDir: 1, render: r => stockCell(r) },
      { key: "sector", label: "產業", txt: true, defaultDir: 1, render: r => esc(r.sector || "—") },
      { key: "close", label: (isLiveRanked || hasLiveOverlay) ? "現價" : "收盤", render: r => has(r.close) ? nf(r.close, 2) : "—" },
      { key: "chgPct", label: "漲跌 %", tdCls: r => cls(r.chgPct),
        render: r => has(r.chgPct) ? sgn(r.chgPct, 2) + "%" : "—" },
      { key: "turnoverYi", label: "成交金額（億）",
        val: r => has(r.turnoverYi) ? r.turnoverYi : (has(r.close) && has(r.volume) ? r.close * r.volume / 1e5 : null),
        render: r => {
          const v = has(r.turnoverYi) ? r.turnoverYi : (has(r.close) && has(r.volume) ? r.close * r.volume / 1e5 : null);
          return has(v) ? nf(v, v < 10 ? 2 : 1) : "—";
        } },
      { key: "turnoverRate", label: "週轉率 %",
        render: r => has(r.turnoverRate) ? nf(r.turnoverRate, 2) + "%" : "—" },
      { key: "ampPct", label: "振幅 %",
        render: r => has(r.ampPct) ? nf(r.ampPct, 2) + "%" : "—" },
      { key: "newHigh", label: "創高",
        val: r => r.newHigh || r.highDays || null,
        render: r => {
          const d = r.newHigh || r.highDays;
          return d ? `<span class="status-bdg exit-soon">${nf(d, 0)}日高</span>` : "—";
        } }
    ];
    renderSortableTable("movers-table", cols, list, "movers",
      pulse ? "沒有符合條件的強弱勢股" : "尚無盤後強弱勢股資料", renderMovers);
  }

  // ── #credit: Market Credit & Per-Stock Credit ─────────────
  function renderCreditTable() {
    const rawCredit = pulse && (Array.isArray(pulse.credit) ? pulse.credit
      : Array.isArray(pulse.creditTop) ? pulse.creditTop
      : (pulse.credit && Array.isArray(pulse.credit.rows) ? pulse.credit.rows : null));
    const hintEl = document.getElementById("credit-stock-hint");
    const qInput = document.getElementById("credit-q");
    if (!rawCredit) {
      if (qInput) qInput.hidden = true;
      hintEl.innerHTML = '個股完整信用明細請至 <a href="screener.html">籌碼排行</a> 查看';
      renderSortableTable("credit-table", [
        { key: "code", label: "股票", txt: true, render: r => stockCell(r) },
        { key: "shortMarginRatio", label: "券資比 %", render: () => "—" },
        { key: "marginUtilPct", label: "資使用率 %", render: () => "—" },
        { key: "sblBal", label: "借券餘額(張)", render: () => "—" },
        { key: "dayTradePct", label: "當沖比 %", render: () => "—" }
      ], [], "credit", "目前僅載入大盤信用時間序列；個股明細可至「籌碼排行」查詢",
      renderCreditTable, { moreBtnId: "credit-more" });
      return;
    }
    if (qInput) qInput.hidden = false;
    const wlFiltered = applyWatchlist(rawCredit);
    const list = applyQuery(wlFiltered, state.creditQuery);
    const cols = [
      { key: "code", label: "股票", txt: true, defaultDir: 1, render: r => stockCell(r) },
      { key: "close", label: "收盤", render: r => has(r.close) ? nf(r.close, 2) : "—" },
      { key: "chgPct", label: "漲跌 %", tdCls: r => cls(r.chgPct),
        render: r => has(r.chgPct) ? sgn(r.chgPct, 2) + "%" : "—" },
      { key: "shortMarginRatio", label: "券資比 %",
        render: r => has(r.shortMarginRatio) ? nf(r.shortMarginRatio, 2) + "%" : "—" },
      { key: "marginUtilPct", label: "融資使用率 %",
        render: r => has(r.marginUtilPct) ? nf(r.marginUtilPct, 2) + "%" : "—" },
      { key: "marginBalance", label: "融資餘額(張)",
        val: r => has(r.marginBalance) ? r.marginBalance : r.mBal,
        render: r => {
          const v = has(r.marginBalance) ? r.marginBalance : r.mBal;
          return has(v) ? nf(v, 0) : "—";
        } },
      { key: "shortBalance", label: "融券餘額(張)",
        val: r => has(r.shortBalance) ? r.shortBalance : r.sBal,
        render: r => {
          const v = has(r.shortBalance) ? r.shortBalance : r.sBal;
          return has(v) ? nf(v, 0) : "—";
        } },
      { key: "sblBal", label: "借券賣出餘額(張)",
        val: r => has(r.sblBal) ? r.sblBal : r.sblShortBalance,
        render: r => {
          const v = has(r.sblBal) ? r.sblBal : r.sblShortBalance;
          return has(v) ? nf(v, 0) : "—";
        } },
      { key: "dayTradePct", label: "當沖比 %",
        render: r => has(r.dayTradePct) ? nf(r.dayTradePct, 2) + "%" : "—" }
    ];
    const res = renderSortableTable("credit-table", cols, list, "credit",
      "沒有符合條件的個股信用資料", renderCreditTable,
      { limit: state.creditShown, moreBtnId: "credit-more" });
    hintEl.textContent = (res.total > res.shown
      ? `顯示前 ${nf(res.shown)} / ${nf(res.total)} 檔`
      : `符合 ${nf(res.total)} 檔`) +
      (state.wlCodes ? `（自選篩選中，全市場 ${nf(rawCredit.length)} 檔）` : "");
  }

  function renderCredit() {
    const ml = lastOf("marginLots");
    const sb = lastOf("shortBalanceLots");
    const psb = prevOf(sb, "shortBalanceLots");
    const sbChg = sb && psb !== null ? sb.v - psb : (lastOf("shortChangeLots")?.v ?? null);
    const ratio = ml && sb && ml.v > 0 ? sb.v / ml.v * 100 : null;
    const sbl = lastOf("sblShortBalanceLots");
    const sblSell = lastOf("sblShortSellLots");
    const dt = lastOf("dayTradePct");
    const tpexDt = lastOf("tpexDayTradePct");

    const sbSub = sb
      ? `融券 ${nf(sb.v, 0)} 張` + (sbChg !== null ? `（<span class="${cls(sbChg)}">${sgn(sbChg, 0)}</span>）` : "")
      : "";
    document.getElementById("credit-kpis").innerHTML = [
      kpiTile("大盤券資比", ratio !== null ? nf(ratio, 2) + "%" : "—", sbSub),
      kpiTile("借券賣出餘額", sbl ? nf(sbl.v, 0) + " 張" : "—",
        sblSell ? `當日賣出 ${nf(sblSell.v, 0)} 張` : ""),
      kpiTile("上市當沖佔比", dt ? nf(dt.v, 2) + "%" : "—", dt ? fd(dt.r.date) : ""),
      kpiTile("上櫃當沖佔比", tpexDt ? nf(tpexDt.v, 2) + "%" : "—", tpexDt ? fd(tpexDt.r.date) : "")
    ].join("");

    renderCreditChart();
    renderCreditTable();
  }

  function renderCreditChart() {
    const slice = rangeFrom(state.creditMonths);
    const hasAny = slice.some(r =>
      has(r.shortBalanceLots) || has(r.sblShortBalanceLots) ||
      has(r.dayTradePct) || has(r.tpexDayTradePct));
    if (!hasAny) {
      showChartEmpty("credit-chart", "此區間尚無融券、借券與當沖時間序列資料");
      return;
    }
    clearChartEmpty("credit-chart");
    const chart = ensureChart("credit-chart");
    if (!chart) return;

    const st = baseChartStyle();
    const rightM = st.narrow ? 48 : 64;
    const dates = slice.map(r => r.date);

    const grids = [
      { left: st.left, right: rightM, top: 28, height: st.narrow ? 105 : 130 },
      { left: st.left, right: rightM, top: st.narrow ? 162 : 196, height: st.narrow ? 105 : 130 }
    ];
    const xAxis = [0, 1].map(i => ({
      type: "category", data: dates, gridIndex: i, boundaryGap: true,
      axisLine: { lineStyle: { color: COLORS.line } }, axisTick: { show: false },
      axisLabel: i === 1 ? { color: COLORS.ink3, fontSize: st.fontSize, hideOverlap: true,
        formatter: v => st.narrow ? v.slice(2, 4) + "/" + v.slice(5, 7) : v.slice(0, 4) + "/" + v.slice(5, 7) }
        : { show: false }
    }));
    const yAxis = [
      {
        type: "value", gridIndex: 0, position: "left", scale: true, splitNumber: 3,
        axisLine: { show: false }, axisTick: { show: false },
        splitLine: { lineStyle: { color: COLORS.line2 } },
        axisLabel: { color: EXTRA_COLORS.short, fontSize: st.fontSize, formatter: v => compactTick(v, st.narrow) }
      },
      {
        type: "value", gridIndex: 0, position: "right", scale: true, splitNumber: 3,
        axisLine: { show: false }, axisTick: { show: false },
        splitLine: { show: false },
        axisLabel: { color: EXTRA_COLORS.sbl, fontSize: st.fontSize, formatter: v => compactTick(v, st.narrow) }
      },
      {
        type: "value", gridIndex: 1, splitNumber: 3,
        axisLine: { show: false }, axisTick: { show: false },
        splitLine: { lineStyle: { color: COLORS.line2 } },
        axisLabel: { color: COLORS.ink3, fontSize: st.fontSize, formatter: v => nf(v, 0) + "%" }
      }
    ];

    chart.setOption({
      backgroundColor: "transparent",
      animation: false,
      textStyle: st.textStyle,
      title: [
        { text: "上市融券餘額（左）vs. 借券賣出餘額（右）", left: st.narrow ? 8 : st.left + 4, top: 6, textStyle: { color: COLORS.ink2, fontSize: st.titleSize, fontWeight: 600 } },
        { text: "上市與上櫃當沖成交比重（%）", left: st.narrow ? 8 : st.left + 4, top: grids[1].top - 20, textStyle: { color: COLORS.ink2, fontSize: st.titleSize, fontWeight: 600 } }
      ],
      grid: grids,
      xAxis,
      yAxis,
      axisPointer: { link: [{ xAxisIndex: "all" }] },
      tooltip: {
        ...st.tooltip,
        formatter(params) {
          if (!params || !params.length) return "";
          const r = slice[params[0].dataIndex];
          if (!r) return "";
          return `<div style="min-width:195px">` +
            `<div style="font-weight:600;margin-bottom:4px">${esc(fd(r.date))}</div>` +
            `<div>融券餘額：${has(r.shortBalanceLots) ? nf(r.shortBalanceLots, 0) + " 張" : "—"}</div>` +
            `<div>借券賣出：${has(r.sblShortBalanceLots) ? nf(r.sblShortBalanceLots, 0) + " 張" : "—"}</div>` +
            `<div>上市當沖：${has(r.dayTradePct) ? nf(r.dayTradePct, 2) + "%" : "—"}</div>` +
            `<div>上櫃當沖：${has(r.tpexDayTradePct) ? nf(r.tpexDayTradePct, 2) + "%" : "—"}</div>` +
            `</div>`;
        }
      },
      series: [
        {
          name: "融券餘額", type: "line", data: slice.map(r => gap(r.shortBalanceLots)),
          xAxisIndex: 0, yAxisIndex: 0, showSymbol: false, connectNulls: false,
          lineStyle: { width: 2, color: EXTRA_COLORS.short }, itemStyle: { color: EXTRA_COLORS.short }
        },
        {
          name: "借券賣出餘額", type: "line", data: slice.map(r => gap(r.sblShortBalanceLots)),
          xAxisIndex: 0, yAxisIndex: 1, showSymbol: false, connectNulls: false,
          lineStyle: { width: 2, color: EXTRA_COLORS.sbl }, itemStyle: { color: EXTRA_COLORS.sbl }
        },
        {
          name: "上市當沖比", type: "line", data: slice.map(r => gap(r.dayTradePct)),
          xAxisIndex: 1, yAxisIndex: 2, showSymbol: false, connectNulls: false,
          lineStyle: { width: 2, color: COLORS.cum }, itemStyle: { color: COLORS.cum }
        },
        {
          name: "上櫃當沖比", type: "line", data: slice.map(r => gap(r.tpexDayTradePct)),
          xAxisIndex: 1, yAxisIndex: 2, showSymbol: false, connectNulls: false,
          lineStyle: { width: 2, color: COLORS.foreign }, itemStyle: { color: COLORS.foreign }
        }
      ]
    }, { notMerge: true });
    chart.resize();
  }

  // ── #flows: Dealer Split, TAIFEX All-Inst OI & QFII % ─────
  function renderFlows() {
    const dp = lastOf("dealerPropNetYi");
    const dh = lastOf("dealerHedgeNetYi");
    const fNet = lastOf("foreignTxNetOI");
    const tNet = lastOf("trustTxNetOI");
    const dNet = lastOf("dealerTxNetOI");

    const dHint = document.getElementById("dealer-hint");
    if (dHint) {
      dHint.innerHTML = (dp || dh)
        ? `自行 <span class="${dp ? cls(dp.v) : ""}">${dp ? sgnYi(dp.v, 1) : "—"}</span> · ` +
          `避險 <span class="${dh ? cls(dh.v) : ""}">${dh ? sgnYi(dh.v, 1) : "—"}</span>` +
          ` · ${fd((dp || dh).r.date)}`
        : "";
    }
    const fHint = document.getElementById("taifex-hint");
    if (fHint) {
      fHint.innerHTML = (fNet || tNet || dNet)
        ? `外資 <span class="${fNet ? cls(fNet.v) : ""}">${fNet ? sgn(fNet.v, 0) : "—"}</span> · ` +
          `投信 <span class="${tNet ? cls(tNet.v) : ""}">${tNet ? sgn(tNet.v, 0) : "—"}</span> · ` +
          `自營 <span class="${dNet ? cls(dNet.v) : ""}">${dNet ? sgn(dNet.v, 0) : "—"}</span>`
        : "";
    }

    renderDealerChart();
    renderTaifexChart();
    renderQfiiTable();
  }

  function renderDealerChart() {
    const slice = rangeFrom(state.flowsMonths);
    if (!slice.some(r => has(r.dealerPropNetYi) || has(r.dealerHedgeNetYi))) {
      showChartEmpty("dealer-chart", "此區間尚無自營商自行／避險拆分資料");
      return;
    }
    clearChartEmpty("dealer-chart");
    const chart = ensureChart("dealer-chart");
    if (!chart) return;

    const st = baseChartStyle();
    const dates = slice.map(r => r.date);
    let cp = 0, ch = 0;
    const cumP = slice.map(r => { if (!has(r.dealerPropNetYi)) return "-"; cp += r.dealerPropNetYi; return +cp.toFixed(2); });
    const cumH = slice.map(r => { if (!has(r.dealerHedgeNetYi)) return "-"; ch += r.dealerHedgeNetYi; return +ch.toFixed(2); });

    const grids = [
      { left: st.left, right: st.right, top: 28, height: st.narrow ? 105 : 130 },
      { left: st.left, right: st.right, top: st.narrow ? 162 : 196, height: st.narrow ? 105 : 130 }
    ];
    chart.setOption({
      backgroundColor: "transparent",
      animation: false,
      textStyle: st.textStyle,
      title: [
        { text: "每日買賣超（億元）", left: st.narrow ? 8 : st.left + 4, top: 6, textStyle: { color: COLORS.ink2, fontSize: st.titleSize, fontWeight: 600 } },
        { text: "區間累計買賣超（億元）", left: st.narrow ? 8 : st.left + 4, top: grids[1].top - 20, textStyle: { color: COLORS.ink2, fontSize: st.titleSize, fontWeight: 600 } }
      ],
      grid: grids,
      xAxis: [0, 1].map(i => ({
        type: "category", data: dates, gridIndex: i, boundaryGap: true,
        axisLine: { lineStyle: { color: COLORS.line } }, axisTick: { show: false },
        axisLabel: i === 1 ? { color: COLORS.ink3, fontSize: st.fontSize, hideOverlap: true,
          formatter: v => st.narrow ? v.slice(2, 4) + "/" + v.slice(5, 7) : v.slice(0, 4) + "/" + v.slice(5, 7) }
          : { show: false }
      })),
      yAxis: [0, 1].map(i => ({
        type: "value", gridIndex: i, splitNumber: 3,
        axisLine: { show: false }, axisTick: { show: false },
        splitLine: { lineStyle: { color: COLORS.line2 } },
        axisLabel: { color: COLORS.ink3, fontSize: st.fontSize }
      })),
      axisPointer: { link: [{ xAxisIndex: "all" }] },
      tooltip: {
        ...st.tooltip,
        formatter(params) {
          if (!params || !params.length) return "";
          const i = params[0].dataIndex;
          const r = slice[i];
          if (!r) return "";
          return `<div><div style="font-weight:600;margin-bottom:4px">${esc(fd(r.date))}</div>` +
            `<div>自營自行：${has(r.dealerPropNetYi) ? sgnYi(r.dealerPropNetYi, 2) : "—"}（累計 ${cumP[i] === "-" ? "—" : sgnYi(cumP[i], 1)}）</div>` +
            `<div>自營避險：${has(r.dealerHedgeNetYi) ? sgnYi(r.dealerHedgeNetYi, 2) : "—"}（累計 ${cumH[i] === "-" ? "—" : sgnYi(cumH[i], 1)}）</div>` +
            `</div>`;
        }
      },
      series: [
        { name: "自行買賣", type: "bar", data: slice.map(r => gap(r.dealerPropNetYi)), xAxisIndex: 0, yAxisIndex: 0, itemStyle: { color: EXTRA_COLORS.prop } },
        { name: "避險", type: "bar", data: slice.map(r => gap(r.dealerHedgeNetYi)), xAxisIndex: 0, yAxisIndex: 0, itemStyle: { color: EXTRA_COLORS.hedge } },
        { name: "自行累計", type: "line", data: cumP, xAxisIndex: 1, yAxisIndex: 1, showSymbol: false, connectNulls: false, lineStyle: { width: 2, color: COLORS.cum }, itemStyle: { color: COLORS.cum } },
        { name: "避險累計", type: "line", data: cumH, xAxisIndex: 1, yAxisIndex: 1, showSymbol: false, connectNulls: false, lineStyle: { width: 2, color: COLORS.margin }, itemStyle: { color: COLORS.margin } }
      ]
    }, { notMerge: true });
    chart.resize();
  }

  function renderTaifexChart() {
    const isLs = state.futView === "ls";
    const lsHint = document.getElementById("taifex-ls-hint");
    if (lsHint) lsHint.hidden = !isLs;

    const slice = rangeFrom(state.flowsMonths);
    const hasAny = isLs
      ? slice.some(r =>
          has(r.foreignTxLongOI) || has(r.foreignTxShortOI) ||
          has(r.trustTxLongOI) || has(r.trustTxShortOI) ||
          has(r.dealerTxLongOI) || has(r.dealerTxShortOI))
      : slice.some(r =>
          has(r.foreignTxNetOI) || has(r.trustTxNetOI) || has(r.dealerTxNetOI));
    if (!hasAny) {
      showChartEmpty("taifex-chart", isLs
        ? "此區間尚無三大法人期貨多空明細資料"
        : "此區間尚無三大法人期貨未平倉資料");
      return;
    }
    clearChartEmpty("taifex-chart");
    const chart = ensureChart("taifex-chart");
    if (!chart) return;

    const st = baseChartStyle();
    const dates = slice.map(r => r.date);

    const series = isLs ? [
      { name: "外資多方", type: "line", data: slice.map(r => gap(r.foreignTxLongOI)), showSymbol: false, connectNulls: false, lineStyle: { width: 2, color: COLORS.foreign }, itemStyle: { color: COLORS.foreign } },
      { name: "外資空方", type: "line", data: slice.map(r => gap(r.foreignTxShortOI)), showSymbol: false, connectNulls: false, lineStyle: { width: 1.8, type: "dashed", color: COLORS.foreign }, itemStyle: { color: COLORS.foreign } },
      { name: "投信多方", type: "line", data: slice.map(r => gap(r.trustTxLongOI)), showSymbol: false, connectNulls: false, lineStyle: { width: 2, color: COLORS.trust }, itemStyle: { color: COLORS.trust } },
      { name: "投信空方", type: "line", data: slice.map(r => gap(r.trustTxShortOI)), showSymbol: false, connectNulls: false, lineStyle: { width: 1.8, type: "dashed", color: COLORS.trust }, itemStyle: { color: COLORS.trust } },
      { name: "自營多方", type: "line", data: slice.map(r => gap(r.dealerTxLongOI)), showSymbol: false, connectNulls: false, lineStyle: { width: 2, color: COLORS.dealer }, itemStyle: { color: COLORS.dealer } },
      { name: "自營空方", type: "line", data: slice.map(r => gap(r.dealerTxShortOI)), showSymbol: false, connectNulls: false, lineStyle: { width: 1.8, type: "dashed", color: COLORS.dealer }, itemStyle: { color: COLORS.dealer } }
    ] : [
      { name: "外資淨未平倉", type: "line", data: slice.map(r => gap(r.foreignTxNetOI)), showSymbol: false, connectNulls: false, lineStyle: { width: 2.2, color: COLORS.foreign }, itemStyle: { color: COLORS.foreign },
        markLine: { silent: true, symbol: "none", data: [{ yAxis: 0 }], lineStyle: { color: COLORS.ink4, width: 1 }, label: { show: false } } },
      { name: "投信淨未平倉", type: "line", data: slice.map(r => gap(r.trustTxNetOI)), showSymbol: false, connectNulls: false, lineStyle: { width: 2, color: COLORS.trust }, itemStyle: { color: COLORS.trust } },
      { name: "自營商淨未平倉", type: "line", data: slice.map(r => gap(r.dealerTxNetOI)), showSymbol: false, connectNulls: false, lineStyle: { width: 2, color: COLORS.dealer }, itemStyle: { color: COLORS.dealer } }
    ];

    chart.setOption({
      backgroundColor: "transparent",
      animation: false,
      textStyle: st.textStyle,
      grid: { left: st.left, right: st.right, top: 24, bottom: 32 },
      xAxis: {
        type: "category", data: dates,
        axisLine: { lineStyle: { color: COLORS.line } }, axisTick: { show: false },
        axisLabel: { color: COLORS.ink3, fontSize: st.fontSize, hideOverlap: true,
          formatter: v => st.narrow ? v.slice(2, 4) + "/" + v.slice(5, 7) : v.slice(0, 4) + "/" + v.slice(5, 7) }
      },
      yAxis: {
        type: "value", splitNumber: 4,
        axisLine: { show: false }, axisTick: { show: false },
        splitLine: { lineStyle: { color: COLORS.line2 } },
        axisLabel: { color: COLORS.ink3, fontSize: st.fontSize, formatter: v => compactTick(v, st.narrow) }
      },
      tooltip: {
        ...st.tooltip,
        formatter(params) {
          if (!params || !params.length) return "";
          const r = slice[params[0].dataIndex];
          if (!r) return "";
          const rowLine = (lbl, net, l, s) =>
            `<div>${lbl}：<b>${has(net) ? sgn(net, 0) + " 口" : "—"}</b>` +
            (has(l) && has(s) ? `（多 ${nf(l, 0)} / 空 ${nf(s, 0)}）` : "") + "</div>";
          return `<div><div style="font-weight:600;margin-bottom:4px">${esc(fd(r.date))}</div>` +
            rowLine("外資", r.foreignTxNetOI, r.foreignTxLongOI, r.foreignTxShortOI) +
            rowLine("投信", r.trustTxNetOI, r.trustTxLongOI, r.trustTxShortOI) +
            rowLine("自營", r.dealerTxNetOI, r.dealerTxLongOI, r.dealerTxShortOI) +
            `</div>`;
        }
      },
      series
    }, { notMerge: true });
    chart.resize();
  }

  function renderQfiiTable() {
    const rawQfii = pulse && (Array.isArray(pulse.qfii) ? pulse.qfii
      : Array.isArray(pulse.qfiiTop) ? pulse.qfiiTop
      : (pulse.qfii && Array.isArray(pulse.qfii.rows) ? pulse.qfii.rows : null));
    const hintEl = document.getElementById("qfii-hint");
    const qInput = document.getElementById("qfii-q");
    if (!rawQfii) {
      if (qInput) qInput.hidden = true;
      hintEl.innerHTML = '個股外資持股比率請至 <a href="screener.html">籌碼排行</a> 查看';
      renderSortableTable("qfii-table", [
        { key: "code", label: "股票", txt: true, render: r => stockCell(r) },
        { key: "holdPct", label: "外資持股 %", render: () => "—" },
        { key: "limitPct", label: "投資上限 %", render: () => "—" },
        { key: "chgPct", label: "漲跌 %", render: () => "—" }
      ], [], "qfii", "個股外資持股明細可至「籌碼排行」查詢", renderQfiiTable, { moreBtnId: "qfii-more" });
      return;
    }
    if (qInput) qInput.hidden = false;
    const wlFiltered = applyWatchlist(rawQfii);
    const list = applyQuery(wlFiltered, state.qfiiQuery);
    const cols = [
      { key: "code", label: "股票", txt: true, defaultDir: 1, render: r => stockCell(r) },
      { key: "sector", label: "產業", txt: true, defaultDir: 1, render: r => esc(r.sector || "—") },
      { key: "close", label: "收盤", render: r => has(r.close) ? nf(r.close, 2) : "—" },
      { key: "chgPct", label: "漲跌 %", tdCls: r => cls(r.chgPct),
        render: r => has(r.chgPct) ? sgn(r.chgPct, 2) + "%" : "—" },
      { key: "holdPct", label: "外資持股 %",
        val: r => has(r.holdPct) ? r.holdPct : (has(r.foreignHoldPct) ? r.foreignHoldPct : r.fHoldPct),
        render: r => {
          const v = has(r.holdPct) ? r.holdPct : (has(r.foreignHoldPct) ? r.foreignHoldPct : r.fHoldPct);
          return has(v) ? nf(v, 2) + "%" : "—";
        } },
      { key: "limitPct", label: "法令上限 %",
        render: r => has(r.limitPct) ? nf(r.limitPct, 2) + "%" : "—" },
      { key: "foreign", label: "外資買賣超(張)", tdCls: r => cls(has(r.foreign) ? r.foreign : r.f1),
        val: r => has(r.foreign) ? r.foreign : r.f1,
        render: r => {
          const v = has(r.foreign) ? r.foreign : r.f1;
          return has(v) ? sgn(v, 0) : "—";
        } }
    ];
    const res = renderSortableTable("qfii-table", cols, list, "qfii",
      "沒有符合條件的外資持股資料", renderQfiiTable,
      { limit: state.qfiiShown, moreBtnId: "qfii-more" });
    hintEl.textContent = (res.total > res.shown
      ? `顯示前 ${nf(res.shown)} / ${nf(res.total)} 檔`
      : `符合 ${nf(res.total)} 檔`) +
      (state.wlCodes ? `（自選篩選中，全市場 ${nf(rawQfii.length)} 檔）` : "");
  }

  // ── #disposal: Disposal Forecasts, Countdowns & Altered ───
  function renderDisposal() {
    const d = (pulse && pulse.disposal) || {};
    const warnRaw = Array.isArray(d.warnTomorrow) ? d.warnTomorrow : [];
    const activeRaw = Array.isArray(d.activePunish) ? d.activePunish : [];
    const upcomingRaw = Array.isArray(d.upcomingPunish) ? d.upcomingPunish : [];
    const alteredRaw = Array.isArray(d.fullDelivery) ? d.fullDelivery : [];

    const warn = applyWatchlist(warnRaw);
    const activeAll = applyWatchlist([...activeRaw, ...upcomingRaw]);
    const altered = applyWatchlist(alteredRaw);
    const exitSoonCount = activeAll.filter(r =>
      !r.hasNextPunish && !(has(r.startsIn) && r.startsIn > 0) && has(r.daysLeft) && r.daysLeft >= 0 && r.daysLeft <= 3).length;

    document.getElementById("disposal-kpis").innerHTML = [
      kpiTile("明日再注意即處置", pulse ? nf(warn.length, 0) + " 檔" : "—",
        state.wlCodes ? `全市場 ${nf(warnRaw.length, 0)} 檔` : "依連續與累計注意次數試算",
        warn.length ? "warn-val" : ""),
      kpiTile("處置中／已公告", pulse ? nf(activeAll.length, 0) + " 檔" : "—",
        state.wlCodes ? `全市場 ${nf(activeRaw.length + upcomingRaw.length, 0)} 檔` : "含分盤撮合與預收款券",
        activeAll.length ? "punish-val" : ""),
      kpiTile("即將出關（≤ 3 日）", pulse ? nf(exitSoonCount, 0) + " 檔" : "—",
        "剩餘營業日 ≤ 3 日"),
      kpiTile("全額交割 / 變更交易", pulse ? nf(altered.length, 0) + " 檔" : "—",
        state.wlCodes ? `全市場 ${nf(alteredRaw.length, 0)} 檔` : "TWT85U / tpex_cmode",
        altered.length ? "punish-val" : "")
    ].join("");

    document.getElementById("disposal-warn-hint").textContent =
      `符合 ${nf(warn.length)} 檔` + (state.wlCodes ? `（全市場 ${nf(warnRaw.length)} 檔）` : "");
    document.getElementById("disposal-active-hint").textContent =
      `符合 ${nf(activeAll.length)} 檔` + (state.wlCodes ? `（全市場 ${nf(activeRaw.length + upcomingRaw.length)} 檔）` : "");
    document.getElementById("disposal-altered-hint").textContent =
      `符合 ${nf(altered.length)} 檔` + (state.wlCodes ? `（全市場 ${nf(alteredRaw.length)} 檔）` : "");

    const warnCols = [
      { key: "code", label: "股票", txt: true, defaultDir: 1, render: r => stockCell(r) },
      { key: "close", label: "收盤", render: r => has(r.close) ? nf(r.close, 2) : "—" },
      { key: "chgPct", label: "漲跌 %", tdCls: r => cls(r.chgPct),
        render: r => has(r.chgPct) ? sgn(r.chgPct, 2) + "%" : "—" },
      { key: "consec", label: "連續注意", render: r => has(r.consec) ? nf(r.consec, 0) + " 日" : "—" },
      { key: "n10", label: "近 10 日", render: r => has(r.n10) ? nf(r.n10, 0) + " 次" : "—" },
      { key: "n30", label: "近 30 日", render: r => has(r.n30) ? nf(r.n30, 0) + " 次" : "—" },
      { key: "triggers", label: "明日觸發門檻", txt: true, nosort: true, wrap: true,
        render: r => {
          const ts = Array.isArray(r.triggers) ? r.triggers : [];
          const near = Array.isArray(r.near) ? r.near : [];
          const b = ts.map(t => `<span class="status-bdg warn-dispose">明日注意處置 · ${esc(t)}</span>`);
          const nb = near.map(n => {
            const txt = typeof n === "string" ? n : `${n.rule || ""} ${n.current ?? ""}/${n.target ?? ""}`;
            return `<span class="status-bdg">${esc(txt)}</span>`;
          });
          return `<span class="bdg-list">${b.concat(nb).join("") || "—"}</span>`;
        } }
    ];
    renderSortableTable("disposal-warn-table", warnCols, warn, "warn",
      pulse ? "目前無「明日再注意即處置」警戒個股" : "尚無盤後注意處置資料", renderDisposal);

    const activeCols = [
      { key: "code", label: "股票", txt: true, defaultDir: 1, render: r => stockCell(r) },
      { key: "badges", label: "處置狀態", txt: true, nosort: true, wrap: true,
        render: r => {
          const bdgs = [];
          if (has(r.startsIn) && r.startsIn > 0) {
            bdgs.push(`<span class="status-bdg notice">${nf(r.startsIn, 0)}日後開始處置</span>`);
          } else {
            bdgs.push('<span class="status-bdg punish">處置中</span>');
            if (r.hasNextPunish) {
              bdgs.push('<span class="status-bdg">接續處置</span>');
            } else if (has(r.daysLeft) && r.daysLeft >= 0 && r.daysLeft <= 3) {
              bdgs.push(`<span class="status-bdg exit-soon">${r.daysLeft === 0 ? "今日期滿·明日出關" : `即將出關 · 剩${nf(r.daysLeft, 0)}日`}</span>`);
            }
          }
          if (r.preCollect) bdgs.push('<span class="status-bdg pre-collect">預收款券</span>');
          if (r.fullDelivery) bdgs.push('<span class="status-bdg full-delivery">全額交割</span>');
          return `<span class="bdg-list">${bdgs.join("")}</span>`;
        } },
      { key: "interval", label: "分盤撮合",
        render: r => has(r.interval) && r.interval > 0 ? nf(r.interval, 0) + " 分盤" : "—" },
      { key: "start", label: "處置起迄", txt: true,
        render: r => `${esc(fd(r.start))} ~ ${esc(fd(r.end))}` },
      { key: "daysLeft", label: "出關倒數", defaultDir: 1,
        render: r => {
          if (has(r.startsIn) && r.startsIn > 0) return `${nf(r.startsIn, 0)} 日後開始`;
          if (!has(r.daysLeft)) return "—";
          if (r.hasNextPunish) return r.daysLeft === 0 ? "本期今日期滿（接續處置）" : `本期剩 ${nf(r.daysLeft, 0)} 日（接續）`;
          return r.daysLeft === 0 ? "明日出關" : `${nf(r.daysLeft, 0)} 營業日`;
        } },
      { key: "measure", label: "措施說明", txt: true, nosort: true, wrap: true,
        render: r => esc(r.measure || "—") }
    ];
    renderSortableTable("disposal-active-table", activeCols, activeAll, "active",
      pulse ? "目前無處置中或即將處置個股" : "尚無盤後處置資料", renderDisposal);

    const alteredCols = [
      { key: "code", label: "股票", txt: true, defaultDir: 1, render: r => stockCell(r) },
      { key: "status", label: "交易方式", txt: true, nosort: true,
        render: () => '<span class="status-bdg full-delivery">全額交割 / 變更交易</span>' },
      { key: "close", label: "收盤", render: r => has(r.close) ? nf(r.close, 2) : "—" },
      { key: "chgPct", label: "漲跌 %", tdCls: r => cls(r.chgPct),
        render: r => has(r.chgPct) ? sgn(r.chgPct, 2) + "%" : "—" },
      { key: "interval", label: "分盤",
        render: r => has(r.interval) && r.interval > 0 ? nf(r.interval, 0) + " 分盤" : "—" }
    ];
    renderSortableTable("disposal-altered-table", alteredCols, altered, "altered",
      pulse ? "目前無符合條件之全額交割個股" : "尚無盤後全額交割資料", renderDisposal);
  }

  // ── Tab Routing & Boot ────────────────────────────────────
  const subtabsEl = document.getElementById("subtabs");
  function updateSubtabFades() {
    if (!subtabsEl) return;
    const maxScroll = subtabsEl.scrollWidth - subtabsEl.clientWidth;
    if (maxScroll <= 2) {
      subtabsEl.classList.remove("fade-l", "fade-r");
      return;
    }
    subtabsEl.classList.toggle("fade-l", subtabsEl.scrollLeft > 4);
    subtabsEl.classList.toggle("fade-r", subtabsEl.scrollLeft < maxScroll - 4);
  }

  let pollLiveMovers = () => {};

  function renderActiveTab() {
    if (state.tab === "sectors") renderSectors();
    else if (state.tab === "heatmap") renderHeatmap();
    else if (state.tab === "movers") { renderMovers(); pollLiveMovers(); }
    else if (state.tab === "credit") renderCredit();
    else if (state.tab === "flows") renderFlows();
    else if (state.tab === "disposal") renderDisposal();
  }

  function resizeActiveCharts() {
    if (!chartsReadyFlag) return;
    if (state.tab === "sectors") {
      renderSectorsChart();
    } else if (state.tab === "heatmap") {
      renderHeatmap();
    } else if (state.tab === "credit") {
      renderCreditChart();
    } else if (state.tab === "flows") {
      renderDealerChart();
      renderTaifexChart();
    }
  }

  function selectTab(nextTab, pushHash) {
    const tab = TABS.includes(nextTab) ? nextTab : "heatmap";
    state.tab = tab;
    document.querySelectorAll("#subtabs .subtab").forEach(btn => {
      const on = btn.dataset.tab === tab;
      btn.setAttribute("aria-selected", String(on));
      btn.classList.toggle("active", on);
      btn.setAttribute("tabindex", on ? "0" : "-1");
    });
    TABS.forEach(t => {
      const panel = document.getElementById("panel-" + t);
      if (panel) panel.hidden = t !== tab;
    });
    if (pushHash) {
      window.history.replaceState(null, "", "#" + tab);
    }
    const activeBtn = document.getElementById("tab-" + tab);
    if (activeBtn && typeof activeBtn.scrollIntoView === "function") {
      activeBtn.scrollIntoView(scrollOpts({ inline: "nearest", block: "nearest" }));
    }
    updateSubtabFades();
    renderActiveTab();
  }

  // Meta & pulse notice
  const dateText = pulse && pulse.date ? fd(pulse.date) + " 盤後"
    : (rows.length ? fd(rows[rows.length - 1].date) + " 收盤" : "");
  const genText = updatedAt((pulse && pulse.generatedAt) || META.generatedAt);
  document.getElementById("meta").textContent = [dateText, genText].filter(Boolean).join(" · ");
  staleNote((pulse && pulse.date) || (rows.length ? rows[rows.length - 1].date : null));

  const datesEl = document.getElementById("data-dates");
  if (datesEl) {
    const parts = [];
    if (pulse && pulse.date) {
      parts.push(`盤後脈動 ${fd(pulse.date)}` + (pulse.generatedAt ? `（${updatedAt(pulse.generatedAt)}）` : ""));
    }
    if (rows.length) {
      parts.push(`大盤序列 ${fd(rows[rows.length - 1].date)}` + (META.generatedAt ? `（${updatedAt(META.generatedAt)}）` : ""));
      const sblHit = lastOf("sblShortBalanceLots") || lastOf("shortBalanceLots");
      const dtHit = lastOf("dayTradePct") || lastOf("tpexDayTradePct");
      const futHit = lastOf("foreignTxNetOI");
      if (sblHit) parts.push(`融券／借券 ${fd(sblHit.r.date)}`);
      if (dtHit) parts.push(`當沖 ${fd(dtHit.r.date)}`);
      if (futHit) parts.push(`期貨未平倉 ${fd(futHit.r.date)}`);
    }
    datesEl.innerHTML = parts.length ? `<strong>目前資料抓取日</strong>：${parts.join(" · ")}` : "";
    datesEl.hidden = !parts.length;
  }

  const noticeEl = document.getElementById("pulse-notice");
  if (!pulse) {
    noticeEl.hidden = false;
    noticeEl.innerHTML = "尚無盤後脈動資料，請執行 <code>python3 pipeline/fetch_stocks.py</code>" +
      "（目前仍顯示 <code>taiex-daily.js</code> 的市場信用與期現貨序列）。";
  }

  document.getElementById("app").hidden = false;

  // Sub-tab clicks, scroll fades & keyboard navigation (ArrowLeft / ArrowRight / Home / End)
  subtabsEl.addEventListener("scroll", updateSubtabFades, { passive: true });
  subtabsEl.addEventListener("click", e => {
    const btn = e.target.closest(".subtab");
    if (btn) selectTab(btn.dataset.tab, true);
  });
  subtabsEl.addEventListener("keydown", e => {
    const idx = TABS.indexOf(state.tab);
    let next = -1;
    if (e.key === "ArrowRight") next = (idx + 1) % TABS.length;
    else if (e.key === "ArrowLeft") next = (idx - 1 + TABS.length) % TABS.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = TABS.length - 1;
    if (next < 0) return;
    e.preventDefault();
    selectTab(TABS[next], true);
    const nextBtn = document.getElementById("tab-" + TABS[next]);
    if (nextBtn) nextBtn.focus();
  });

  window.addEventListener("hashchange", () => {
    const h = window.location.hash.slice(1);
    if (TABS.includes(h) && h !== state.tab) selectTab(h, false);
  });

  // Controls inside sub-tabs
  const pressSeg = (id, v) => document.querySelectorAll(`#${id} button`).forEach(b =>
    b.setAttribute("aria-pressed", String(b.dataset.v === String(v))));
  pressSeg("seg-credit-range", state.creditMonths);
  pressSeg("seg-flows-range", state.flowsMonths);

  segHandler("seg-credit-range", v => { state.creditMonths = +v; }, renderCreditChart);
  segHandler("seg-flows-range", v => { state.flowsMonths = +v; }, () => { renderDealerChart(); renderTaifexChart(); });
  segHandler("seg-sector-period", v => {
    const p = +v;
    state.sectorPeriod = p;
    const sk = state.sort.sectorStocks.key;
    if (sk === "chgPct" || sk === "ret5" || sk === "ret20") {
      state.sort.sectorStocks.key = p === 20 ? "ret20" : p === 5 ? "ret5" : "chgPct";
    } else if (sk === "f1" || sk === "f5" || sk === "f20") {
      state.sort.sectorStocks.key = p === 20 ? "f20" : p === 5 ? "f5" : "f1";
    } else if (sk === "t1" || sk === "t5" || sk === "t20") {
      state.sort.sectorStocks.key = p === 20 ? "t20" : p === 5 ? "t5" : "t1";
    }
  }, renderSectors);
  segHandler("seg-sector-metric", v => { state.sectorMetric = v; }, renderSectors);
  segHandler("seg-heat-size", v => { state.heatSize = v; }, renderHeatmap);
  segHandler("seg-heat-color", v => { state.heatColor = v; }, renderHeatmap);
  const heatToolsBtn = document.getElementById("btn-heat-tools");
  const heatToolsPanel = document.getElementById("heat-tools-panel");
  const heatToolsSum = document.getElementById("heat-tools-summary");
  const heatToolsBadge = document.getElementById("heat-tools-badge");
  if (heatToolsBtn && heatToolsPanel) {
    heatToolsBtn.addEventListener("click", () => {
      const open = heatToolsBtn.getAttribute("aria-expanded") !== "true";
      heatToolsBtn.setAttribute("aria-expanded", String(open));
      heatToolsPanel.classList.toggle("m-open", open);
    });
  }
  function updateHeatmapToolsSummary() {
    if (!heatToolsBtn) return;
    const secLabel = state.heatSector === "all" ? "全部產業" : state.heatSector;
    const active = state.heatSector !== "all" ? 1 : 0;
    if (heatToolsSum) heatToolsSum.textContent = secLabel;
    if (heatToolsBadge) {
      heatToolsBadge.textContent = String(active);
      heatToolsBadge.hidden = active === 0;
    }
    heatToolsBtn.classList.toggle("has-active", active > 0);
  }

  const heatSectorEl = document.getElementById("heat-sector");
  if (heatSectorEl) {
    heatSectorEl.addEventListener("change", e => {
      state.heatSector = e.target.value;
      renderHeatmap();
    });
  }
  const heatBackBtn = document.getElementById("btn-heat-back");
  if (heatBackBtn) {
    heatBackBtn.addEventListener("click", () => {
      state.heatSector = "all";
      renderHeatmap();
    });
  }
  const heatZoomIn = document.getElementById("btn-heat-zoom-in");
  if (heatZoomIn) heatZoomIn.addEventListener("click", () => zoomHeatmap(1.4));
  const heatZoomOut = document.getElementById("btn-heat-zoom-out");
  if (heatZoomOut) heatZoomOut.addEventListener("click", () => zoomHeatmap(1 / 1.4));
  const heatReset = document.getElementById("btn-heat-reset");
  if (heatReset) {
    heatReset.addEventListener("click", () => {
      state.heatSector = "all";
      renderHeatmap();
    });
  }
  const MOVER_DEFAULT_SORT = {
    losers: { key: "chgPct", dir: 1 },
    turnoverRate: { key: "turnoverRate", dir: -1 },
    amplitude: { key: "ampPct", dir: -1 }
  };
  segHandler("seg-mover-kind", v => {
    state.moverKind = v;
    const def = MOVER_DEFAULT_SORT[v] || { key: "chgPct", dir: -1 };
    state.sort.movers = { key: def.key, dir: def.dir };
  }, renderMovers);
  segHandler("seg-mover-mkt", v => { state.moverMkt = v; }, renderMovers);
  segHandler("seg-fut-view", v => { state.futView = v; }, renderTaifexChart);

  const creditQ = document.getElementById("credit-q");
  if (creditQ) {
    creditQ.addEventListener("input", e => {
      state.creditQuery = e.target.value;
      state.creditShown = PAGE;
      renderCreditTable();
    });
  }
  const creditMore = document.getElementById("credit-more");
  if (creditMore) {
    creditMore.addEventListener("click", () => {
      state.creditShown += PAGE;
      renderCreditTable();
    });
  }
  const qfiiQ = document.getElementById("qfii-q");
  if (qfiiQ) {
    qfiiQ.addEventListener("input", e => {
      state.qfiiQuery = e.target.value;
      state.qfiiShown = PAGE;
      renderQfiiTable();
    });
  }
  const qfiiMore = document.getElementById("qfii-more");
  if (qfiiMore) {
    qfiiMore.addEventListener("click", () => {
      state.qfiiShown += PAGE;
      renderQfiiTable();
    });
  }

  // Watchlist bar
  if (window.TWFWatchlist && typeof window.TWFWatchlist.mountFilterBar === "function") {
    window.TWFWatchlist.mountFilterBar(document.getElementById("wl-bar"), {
      onChange(codes, meta) {
        state.wlCodes = codes || null;
        state.wlMeta = meta || null;
        state.creditShown = PAGE;
        state.qfiiShown = PAGE;
        state.sectorStocksShown = PAGE;
        renderActiveTab();
      }
    });
  }

  // Initial tab from hash
  const initialHash = window.location.hash.slice(1);
  selectTab(TABS.includes(initialHash) ? initialHash : "heatmap", false);

  whenCharts(() => {
    chartsReadyFlag = true;
    renderActiveTab();
  });

  let rzTimer = null;
  window.addEventListener("resize", () => {
    clearTimeout(rzTimer);
    rzTimer = setTimeout(() => {
      updateSubtabFades();
      resizeActiveCharts();
    }, 150);
  });

  initTheme(document.getElementById("btn-theme"), () => {
    readExtraColors();
    renderActiveTab();
  });

  // Taipei is UTC+8 year-round (no DST).
  function twClock(nowMs = Date.now()) {
    const d = new Date(nowMs + 8 * 3600000);
    const day = d.getUTCDay();
    const mins = d.getUTCHours() * 60 + d.getUTCMinutes();
    const msInDay = ((d.getUTCHours() * 60 + d.getUTCMinutes()) * 60 + d.getUTCSeconds()) * 1000 + d.getUTCMilliseconds();
    return { day, mins, msInDay, date: d.toISOString().slice(0, 10) };
  }
  function isTwMarketHours(nowMs = Date.now()) {
    const { day, mins } = twClock(nowMs);
    return day >= 1 && day <= 5 && mins >= 9 * 60 && mins <= 13 * 60 + 35;
  }
  function msUntilTwOpen(nowMs = Date.now()) {
    const { day, mins, msInDay } = twClock(nowMs);
    if (day < 1 || day > 5 || mins >= 9 * 60) return null;
    return Math.max(1000, (9 * 60 * 60 + 2) * 1000 - msInDay);
  }
  const todayTpe = (nowMs = Date.now()) => twClock(nowMs).date;

  // 1-minute live batch snapshot for the top market-cap stocks in the heatmap.
  (function initLiveHeatmapSnapshot() {
    if (location.protocol === "file:" || typeof fetch !== "function" || STOCK_MAP.size === 0) return;
    let timer = null;
    let inFlight = false;
    let lastFailed = false;
    const clearTimer = () => { if (timer) { clearTimeout(timer); timer = null; } };
    const isLive = () => !!(liveHeatmap && liveHeatmap.state === "regular");
    const needsOpenCheck = () => !liveHeatmap ||
      (liveHeatmap.state === "closed" && (!liveHeatmap.date || liveHeatmap.date < todayTpe()));
    const schedule = () => {
      clearTimer();
      if (document.hidden) return;
      if (isLive()) {
        timer = setTimeout(poll, 60000);
        return;
      }
      if (needsOpenCheck() && lastFailed && isTwMarketHours()) {
        timer = setTimeout(poll, 30000);
        return;
      }
      const untilOpen = msUntilTwOpen();
      if (untilOpen !== null) timer = setTimeout(poll, untilOpen);
    };
    const poll = () => {
      if (inFlight || document.hidden) return;
      inFlight = true;
      let retryableErr = false;
      fetch("/api/tw-quote?type=heatmap", { cache: "no-store" })
        .then(r => {
          if (r.ok) return r.json();
          if (r.status >= 500 || r.status === 429) retryableErr = true;
          return null;
        })
        .then(data => {
          if (data && data.quotes && data.count > 0) {
            liveHeatmap = data;
            if (state.tab === "heatmap") renderHeatmap();
            else if (state.tab === "movers") renderMovers();
          }
        })
        .catch(() => { retryableErr = true; })
        .finally(() => { inFlight = false; lastFailed = retryableErr; schedule(); });
    };
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) clearTimer();
      else if (isLive() || (isTwMarketHours() && needsOpenCheck())) poll();
      else schedule();
    });
    poll();
  })();

  // 1-minute live full-market strong movers snapshot, fetched lazily when #movers is viewed.
  (function initLiveMoversSnapshot() {
    if (location.protocol === "file:" || typeof fetch !== "function") return;
    let timer = null;
    let inFlight = false;
    let lastFailed = false;
    let lastFetchedAt = 0;
    const clearTimer = () => { if (timer) { clearTimeout(timer); timer = null; } };
    const isLive = () => !!(liveMovers && liveMovers.state === "regular");
    const needsOpenCheck = () => !liveMovers ||
      (liveMovers.state === "closed" && (!liveMovers.date || liveMovers.date < todayTpe()));
    const schedule = () => {
      clearTimer();
      if (state.tab !== "movers" || document.hidden) return;
      if (isLive()) {
        timer = setTimeout(poll, 60000);
        return;
      }
      if (needsOpenCheck() && lastFailed && isTwMarketHours()) {
        timer = setTimeout(poll, 30000);
        return;
      }
      const untilOpen = msUntilTwOpen();
      if (untilOpen !== null) timer = setTimeout(poll, untilOpen);
    };
    const poll = () => {
      if (inFlight || document.hidden || state.tab !== "movers") return;
      const openTransition = isTwMarketHours() && needsOpenCheck();
      if (lastFetchedAt && Date.now() - lastFetchedAt < 55000 && !isLive() && !openTransition) return;
      inFlight = true;
      let retryableErr = false;
      fetch("/api/tw-quote?type=movers", { cache: "no-store" })
        .then(r => {
          if (r.ok) return r.json();
          if (r.status >= 500 || r.status === 429) retryableErr = true;
          return null;
        })
        .then(data => {
          if (data && data.movers && data.scanned > 0) {
            liveMovers = data;
            lastFetchedAt = Date.now();
            if (state.tab === "movers") renderMovers();
          }
        })
        .catch(() => { retryableErr = true; })
        .finally(() => { inFlight = false; lastFailed = retryableErr; schedule(); });
    };
    pollLiveMovers = () => {
      if (!lastFetchedAt || Date.now() - lastFetchedAt >= 55000 || (isTwMarketHours() && needsOpenCheck())) poll();
      else schedule();
    };
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) clearTimer();
      else if (state.tab !== "movers") return;
      else if (isLive() || (isTwMarketHours() && needsOpenCheck())) poll();
      else schedule();
    });
    if (state.tab === "movers") poll();
  })();
})();
