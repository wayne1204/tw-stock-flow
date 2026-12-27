/**
 * 市場脈動 (market.html): TPEx index & market breadth, official sector flows,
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
    barWidth, alpha, COLORS, readColors, has, nf, sgn, yi, sgnYi, fd,
    updatedAt, cls, esc, isNarrow, scrollOpts, segHandler, initTheme, showNoData, staleNote, whenCharts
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
  const TABS = ["tpex", "sectors", "movers", "credit", "flows", "disposal"];
  const state = {
    tab: "tpex",
    tpexMonths: isNarrow() ? 3 : 6,
    creditMonths: isNarrow() ? 3 : 6,
    flowsMonths: isNarrow() ? 3 : 6,
    sectorMetric: "avgChgPct",
    moverKind: "gainers",
    moverMkt: "all",
    futView: "net",
    wlCodes: null,
    wlMeta: null,
    creditShown: PAGE,
    creditQuery: "",
    qfiiShown: PAGE,
    qfiiQuery: "",
    sort: {
      sectors: { key: "avgChgPct", dir: -1 },
      movers: { key: "chgPct", dir: -1 },
      credit: { key: "shortMarginRatio", dir: -1 },
      qfii: { key: "holdPct", dir: -1 },
      warn: { key: "consec", dir: -1 },
      active: { key: "daysLeft", dir: 1 },
      altered: { key: "chgPct", dir: -1 }
    }
  };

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
    return `<a class="stk-link" href="stock.html#${encodeURIComponent(code)}">` +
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
      ? shown.map(r => "<tr>" + columns.map(c => {
          const classes = [
            c.txt ? "txt" : (c.tdCls ? c.tdCls(r) : ""),
            c.wrap ? "wrap-cell" : ""
          ].filter(Boolean).join(" ");
          return `<td${classes ? ` class="${classes}"` : ""}>${c.render(r)}</td>`;
        }).join("") + "</tr>").join("")
      : `<tr><td class="empty-cell" colspan="${columns.length}">${esc(emptyText)}${clearBtn}</td></tr>`;

    if (opts.moreBtnId) {
      const moreBtn = document.getElementById(opts.moreBtnId);
      if (moreBtn) moreBtn.hidden = sorted.length <= shown.length;
    }

    tbody.onclick = e => {
      if (e.target.closest(".wl-clear-btn")) clearWatchlistFilter();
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
      textStyle: {
        fontFamily: 'Inter, "Noto Sans TC", "PingFang TC", "Microsoft JhengHei", system-ui, sans-serif'
      },
      tooltip: {
        trigger: "axis",
        axisPointer: { type: "cross", lineStyle: { color: COLORS.pointer, width: 1, type: "dashed" } },
        backgroundColor: alpha(COLORS.surface, 0.97),
        borderColor: COLORS.line,
        borderWidth: 1,
        confine: true,
        textStyle: { color: COLORS.ink, fontSize: narrow ? 11.5 : 12.5 }
      }
    };
  }

  function compactTick(v, narrow) {
    const a = Math.abs(v);
    if (a >= 10000) return (v / 10000).toFixed(v % 10000 === 0 ? 0 : 1) + "萬";
    if (narrow && a >= 1000) return (v / 1000).toFixed(0) + "k";
    return nf(v, 0);
  }

  // ── #tpex: TPEx Index & Market Breadth ────────────────────
  function renderTpex() {
    const wlHint = document.getElementById("tpex-wl-hint");
    if (wlHint) {
      wlHint.hidden = !state.wlCodes;
      if (state.wlCodes) {
        wlHint.textContent = "目前套用自選股篩選（" + nf(state.wlCodes.size) + " 檔）；自選篩選僅套用至「產業流向」與各個股清單。";
      }
    }

    const c = lastOf("tpexClose");
    const pc = prevOf(c, "tpexClose");
    const chg = c && pc !== null ? c.v - pc : null;
    const chgPct = chg !== null && pc ? chg / pc * 100 : null;
    const turn = lastOf("tpexTurnoverYi");
    const mgn = lastOf("tpexMarginBalanceYi");
    const pmgn = prevOf(mgn, "tpexMarginBalanceYi");
    const mChg = mgn && pmgn !== null ? mgn.v - pmgn : null;
    const dt = lastOf("tpexDayTradePct");
    const fg = lastOf("tpexForeignNetYi");
    const tr = lastOf("tpexTrustNetYi");
    const dl = lastOf("tpexDealerNetYi");

    document.getElementById("tpex-kpis").innerHTML = [
      kpiTile("櫃買指數（TPEx）", c ? nf(c.v, 2) : "—",
        chg === null ? (c ? fd(c.r.date) : "尚無櫃買資料")
          : `<span class="${cls(chg)}">${sgn(chg, 2)}（${sgn(chgPct, 2)}%）</span> · ${fd(c.r.date)}`,
        chg === null ? "" : cls(chg)),
      kpiTile("櫃買成交金額", turn ? yi(turn.v, 1) : "—", turn ? fd(turn.r.date) : ""),
      kpiTile("櫃買融資餘額", mgn ? yi(mgn.v, 1) : "—",
        mChg === null ? (mgn ? fd(mgn.r.date) : "")
          : `較前日 <span class="${cls(mChg)}">${sgnYi(mChg, 1)}</span> · ${fd(mgn.r.date)}`),
      kpiTile("櫃買當沖佔比", dt ? nf(dt.v, 2) + "%" : "—", dt ? fd(dt.r.date) : ""),
      kpiTile("上櫃外資買賣超", fg ? sgnYi(fg.v, 1) : "—", fg ? fd(fg.r.date) : "", fg ? cls(fg.v) : ""),
      kpiTile("上櫃投信 / 自營", tr || dl
        ? `${tr ? sgn(tr.v, 1) : "—"} / ${dl ? sgn(dl.v, 1) : "—"} 億` : "—",
        (() => {
          if (!tr && !dl) return "";
          const trDate = tr ? fd(tr.r.date) : "";
          const dlDate = dl ? fd(dl.r.date) : "";
          if (tr && dl && tr.r.date !== dl.r.date) {
            return `投信 ${sgnYi(tr.v, 1)}（${trDate}） · 自營 ${sgnYi(dl.v, 1)}（${dlDate}）`;
          }
          return `投信 ${tr ? sgnYi(tr.v, 1) : "—"} · 自營 ${dl ? sgnYi(dl.v, 1) : "—"} · ${trDate || dlDate}`;
        })())
    ].join("");

    renderTpexChart();
    renderBreadth();
  }

  function renderTpexChart() {
    const slice = rangeFrom(state.tpexMonths);
    if (!slice.some(r => has(r.tpexClose))) {
      showChartEmpty("tpex-chart", "此區間尚無櫃買指數資料");
      return;
    }
    clearChartEmpty("tpex-chart");
    const chart = ensureChart("tpex-chart");
    if (!chart) return;

    const st = baseChartStyle();
    const dates = slice.map(r => r.date);
    const closes = slice.map(r => gap(r.tpexClose));
    const hasOhlc = slice.some(r => has(r.tpexOpen) && has(r.tpexHigh) && has(r.tpexLow) && has(r.tpexClose));
    const ohlc = slice.map(r =>
      (has(r.tpexOpen) && has(r.tpexHigh) && has(r.tpexLow) && has(r.tpexClose))
        ? [r.tpexOpen, r.tpexClose, r.tpexLow, r.tpexHigh] : "-");
    const turns = slice.map(r => gap(r.tpexTurnoverYi));
    const fg = slice.map(r => gap(r.tpexForeignNetYi));
    const tr = slice.map(r => gap(r.tpexTrustNetYi));
    const dl = slice.map(r => gap(r.tpexDealerNetYi));

    const grids = [
      { left: st.left, right: st.right, top: 28, height: st.narrow ? 150 : 185 },
      { left: st.left, right: st.right, top: st.narrow ? 206 : 244, height: st.narrow ? 72 : 88 },
      { left: st.left, right: st.right, top: st.narrow ? 304 : 364, height: st.narrow ? 82 : 100 }
    ];
    const xAxis = [0, 1, 2].map(i => ({
      type: "category", data: dates, gridIndex: i, boundaryGap: true,
      axisLine: { lineStyle: { color: COLORS.line } }, axisTick: { show: false },
      axisLabel: i === 2 ? { color: COLORS.ink3, fontSize: st.fontSize, hideOverlap: true,
        formatter: v => st.narrow ? v.slice(2, 4) + "/" + v.slice(5, 7) : v.slice(0, 4) + "/" + v.slice(5, 7) }
        : { show: false }
    }));
    const yAxis = [0, 1, 2].map(i => ({
      type: "value", gridIndex: i, scale: i === 0, splitNumber: i === 0 ? 4 : 3,
      axisLine: { show: false }, axisTick: { show: false },
      splitLine: { lineStyle: { color: COLORS.line2 } },
      axisLabel: { color: COLORS.ink3, fontSize: st.fontSize, formatter: v => compactTick(v, st.narrow) }
    }));

    chart.setOption({
      backgroundColor: "transparent",
      animation: false,
      textStyle: st.textStyle,
      title: [
        { text: "櫃買指數", left: st.narrow ? 8 : st.left + 4, top: 6, textStyle: { color: COLORS.ink3, fontSize: st.titleSize, fontWeight: 500 } },
        { text: "櫃買成交金額（億元）", left: st.narrow ? 8 : st.left + 4, top: grids[1].top - 20, textStyle: { color: COLORS.ink3, fontSize: st.titleSize, fontWeight: 500 } },
        { text: "上櫃三大法人買賣超（億元）", left: st.narrow ? 8 : st.left + 4, top: grids[2].top - 20, textStyle: { color: COLORS.ink3, fontSize: st.titleSize, fontWeight: 500 } }
      ],
      grid: grids,
      xAxis,
      yAxis,
      axisPointer: { link: [{ xAxisIndex: "all" }] },
      tooltip: {
        ...st.tooltip,
        formatter(params) {
          if (!params || !params.length) return "";
          const i = params[0].dataIndex;
          const r = slice[i];
          if (!r) return "";
          return `<div style="min-width:190px">` +
            `<div style="font-weight:600;margin-bottom:4px">${esc(fd(r.date))}</div>` +
            `<div>櫃買收盤：<b>${has(r.tpexClose) ? nf(r.tpexClose, 2) : "—"}</b></div>` +
            `<div>成交金額：${has(r.tpexTurnoverYi) ? yi(r.tpexTurnoverYi, 1) : "—"}</div>` +
            `<div>上櫃外資：${has(r.tpexForeignNetYi) ? sgnYi(r.tpexForeignNetYi, 1) : "—"}</div>` +
            `<div>上櫃投信：${has(r.tpexTrustNetYi) ? sgnYi(r.tpexTrustNetYi, 1) : "—"}</div>` +
            `<div>上櫃自營：${has(r.tpexDealerNetYi) ? sgnYi(r.tpexDealerNetYi, 1) : "—"}</div>` +
            `</div>`;
        }
      },
      series: [
        {
          name: "櫃買指數", type: "line", data: closes, xAxisIndex: 0, yAxisIndex: 0,
          showSymbol: false, connectNulls: false,
          lineStyle: { width: 1.8, color: COLORS.index }, itemStyle: { color: COLORS.index },
          areaStyle: { color: alpha(COLORS.index, 0.08) }
        },
        ...(hasOhlc ? [{
          name: "櫃買 K 線", type: "candlestick", data: ohlc, xAxisIndex: 0, yAxisIndex: 0,
          barWidth: barWidth(dates.length),
          itemStyle: { color: COLORS.up, borderColor: COLORS.up, color0: COLORS.down, borderColor0: COLORS.down }
        }] : []),
        {
          name: "成交金額", type: "bar", data: turns, xAxisIndex: 1, yAxisIndex: 1,
          barWidth: barWidth(dates.length), itemStyle: { color: COLORS.turnover }
        },
        { name: "外資", type: "bar", data: fg, xAxisIndex: 2, yAxisIndex: 2, itemStyle: { color: COLORS.foreign } },
        { name: "投信", type: "bar", data: tr, xAxisIndex: 2, yAxisIndex: 2, itemStyle: { color: COLORS.trust } },
        { name: "自營商", type: "bar", data: dl, xAxisIndex: 2, yAxisIndex: 2, itemStyle: { color: COLORS.dealer } }
      ]
    }, { notMerge: true });
    chart.resize();
  }

  function renderBreadthChart() {
    const b = pulse && pulse.breadth;
    if (!b || !Array.isArray(b.bins)) return;
    const chart = ensureChart("breadth-chart");
    if (!chart) return;
    const st = baseChartStyle();
    const labels = b.bins.map(x => String(x.label || ""));
    const data = b.bins.map(x => {
      const lbl = String(x.label || "");
      const color = lbl.startsWith("-") || lbl.startsWith("<") ? COLORS.down
        : lbl === "0%" ? COLORS.ink4 : COLORS.up;
      return { value: x.count, itemStyle: { color } };
    });

    chart.setOption({
      backgroundColor: "transparent",
      animation: false,
      textStyle: st.textStyle,
      grid: { left: st.narrow ? 44 : 56, right: 16, top: 24, bottom: st.narrow ? 46 : 32 },
      xAxis: {
        type: "category", data: labels,
        axisLine: { lineStyle: { color: COLORS.line } }, axisTick: { show: false },
        axisLabel: {
          color: COLORS.ink2,
          fontSize: st.narrow ? 11 : 12,
          interval: 0,
          rotate: st.narrow ? 30 : 0
        }
      },
      yAxis: {
        type: "value", splitNumber: 4,
        axisLine: { show: false }, axisTick: { show: false },
        splitLine: { lineStyle: { color: COLORS.line2 } },
        axisLabel: { color: COLORS.ink3, fontSize: st.fontSize }
      },
      tooltip: {
        ...st.tooltip,
        trigger: "item",
        formatter: p => `${esc(p.name)}：<b>${nf(p.value, 0)}</b> 檔`
      },
      series: [{
        type: "bar", data, barMaxWidth: 44,
        label: { show: true, position: "top", color: COLORS.ink2, fontSize: st.narrow ? 11 : 12, formatter: "{c}" }
      }]
    }, { notMerge: true });
    chart.resize();
  }

  function renderBreadth() {
    const wrap = document.getElementById("breadth-wrap");
    const b = pulse && pulse.breadth;
    if (!b) {
      wrap.hidden = true;
      return;
    }
    wrap.hidden = false;
    document.getElementById("breadth-note").textContent =
      pulse.date ? `資料日 ${fd(pulse.date)} · 普通股（不含 ETF）` : "";
    document.getElementById("breadth-kpis").innerHTML = [
      kpiTile("統計家數", has(b.total) ? nf(b.total, 0) + " 檔" : "—",
        `平盤 ${has(b.flat) ? nf(b.flat, 0) : "—"} 檔`),
      kpiTile("上漲家數", has(b.up) ? nf(b.up, 0) + " 檔" : "—",
        has(b.limitUp) ? `漲停 ${nf(b.limitUp, 0)} 檔` : "", "pos"),
      kpiTile("下跌家數", has(b.down) ? nf(b.down, 0) + " 檔" : "—",
        has(b.limitDown) ? `跌停 ${nf(b.limitDown, 0)} 檔` : "", "neg"),
      kpiTile("漲跌幅中位數", has(b.medianPct) ? sgn(b.medianPct, 2) + "%" : "—",
        "全市場等權分布", has(b.medianPct) ? cls(b.medianPct) : "")
    ].join("");

    const splitCard = (title, s) => {
      if (!s) return "";
      return `<div class="split-card"><h3>${esc(title)}</h3><div class="split-stats">` +
        `<span><b>總家數</b>${has(s.total) ? nf(s.total, 0) : "—"}</span>` +
        `<span class="pos"><b>漲</b>${has(s.up) ? nf(s.up, 0) : "—"}（漲停 ${has(s.limitUp) ? nf(s.limitUp, 0) : "—"}）</span>` +
        `<span class="neg"><b>跌</b>${has(s.down) ? nf(s.down, 0) : "—"}（跌停 ${has(s.limitDown) ? nf(s.limitDown, 0) : "—"}）</span>` +
        `<span><b>平</b>${has(s.flat) ? nf(s.flat, 0) : "—"}</span>` +
        `<span><b>中位數</b><span class="${cls(s.medianPct)}">${has(s.medianPct) ? sgn(s.medianPct, 2) + "%" : "—"}</span></span>` +
        `</div></div>`;
    };
    document.getElementById("breadth-split").innerHTML =
      splitCard("上市普通股（TWSE）", b.twse) + splitCard("上櫃普通股（TPEx）", b.tpex);

    renderBreadthChart();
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

  function renderSectorsChart(listOverride) {
    const list = listOverride || filteredSectors().list;
    if (!list.length) {
      showChartEmpty("sectors-chart", state.wlCodes
        ? "目前自選股所屬產業無資料" : "尚無產業流向資料（請執行 python3 pipeline/fetch_stocks.py）");
      return;
    }
    clearChartEmpty("sectors-chart");
    const metric = state.sectorMetric;
    const ranked = sortRows(list, metric, -1).reverse();
    const chartEl = document.getElementById("sectors-chart");
    if (chartEl) {
      chartEl.style.height = Math.max(460, ranked.length * 24 + 56) + "px";
    }
    const chart = ensureChart("sectors-chart");
    if (!chart) return;

    const st = baseChartStyle();
    const isPct = metric === "avgChgPct" || metric === "capWeightedChgPct";
    const isTurnover = metric === "turnoverYi";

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
          return `<div><b>${esc(r.sector || "未分類")}</b>（${nf(r.count, 0)} 檔）<br>` +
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
          const color = isTurnover ? COLORS.turnover : (v >= 0 ? COLORS.up : COLORS.down);
          return { value: v, itemStyle: { color } };
        })
      }]
    }, { notMerge: true });
    chart.resize();
  }

  function renderSectors() {
    const { raw, list, hasCodes } = filteredSectors();

    const hintEl = document.getElementById("sectors-hint");
    if (!raw.length) {
      hintEl.textContent = "尚無產業流向資料（請執行 python3 pipeline/fetch_stocks.py）。";
    } else if (state.wlCodes && hasCodes) {
      hintEl.textContent = `已套用自選篩選 · 顯示 ${nf(list.length)} / ${nf(raw.length)} 個官方產業（依公開資訊觀測站 t187ap03 分類）`;
    } else if (state.wlCodes) {
      hintEl.textContent = `共 ${nf(raw.length)} 個官方產業（產業流向為全市場彙總；已套用自選篩選 ${nf(state.wlCodes.size)} 檔至個股清單）`;
    } else {
      hintEl.textContent = `共 ${nf(list.length)} 個官方產業（依公開資訊觀測站 t187ap03 分類）`;
    }

    const cols = [
      { key: "sector", label: "產業別", txt: true, defaultDir: 1, render: r => esc(r.sector || "未分類") },
      { key: "count", label: "家數", render: r => has(r.count) ? nf(r.count, 0) : "—" },
      { key: "avgChgPct", label: "平均漲跌 %", tdCls: r => cls(r.avgChgPct),
        render: r => has(r.avgChgPct) ? sgn(r.avgChgPct, 2) + "%" : "—" },
      { key: "capWeightedChgPct", label: "市值加權 %", tdCls: r => cls(r.capWeightedChgPct),
        render: r => has(r.capWeightedChgPct) ? sgn(r.capWeightedChgPct, 2) + "%" : "—" },
      { key: "turnoverYi", label: "成交金額（億）",
        render: r => has(r.turnoverYi) ? nf(r.turnoverYi, 1) : "—" },
      { key: "foreignNetYi", label: "外資（億）", tdCls: r => cls(r.foreignNetYi),
        render: r => has(r.foreignNetYi) ? sgn(r.foreignNetYi, 2) : "—" },
      { key: "trustNetYi", label: "投信（億）", tdCls: r => cls(r.trustNetYi),
        render: r => has(r.trustNetYi) ? sgn(r.trustNetYi, 2) : "—" },
      { key: "dealerNetYi", label: "自營（億）", tdCls: r => cls(r.dealerNetYi),
        render: r => has(r.dealerNetYi) ? sgn(r.dealerNetYi, 2) : "—" },
      { key: "upCount", label: "漲 / 跌家數", nosort: true,
        render: r => (has(r.upCount) || has(r.downCount))
          ? `<span class="pos">${has(r.upCount) ? nf(r.upCount, 0) : "—"}</span> / <span class="neg">${has(r.downCount) ? nf(r.downCount, 0) : "—"}</span>`
          : "—" }
    ];
    renderSortableTable("sectors-table", cols, list, "sectors",
      state.wlCodes && hasCodes ? "目前自選股在產業表中無符合列" : "尚無產業流向資料", renderSectors);
    renderSectorsChart(list);
  }

  // ── #movers: Strong Movers ────────────────────────────────
  function renderMovers() {
    const m = (pulse && pulse.movers) || {};
    const raw = Array.isArray(m[state.moverKind]) ? m[state.moverKind] : [];
    const byMkt = state.moverMkt === "all" ? raw
      : raw.filter(r => (state.moverMkt === "tpex") === !!r.otc);
    const list = applyWatchlist(byMkt);

    document.getElementById("movers-count").textContent =
      `顯示 ${nf(list.length)} 檔（上市、上櫃各至多前 25 檔）` +
      (state.wlCodes ? ` · 自選篩選中，原 ${nf(byMkt.length)} 檔` : "");

    const cols = [
      { key: "code", label: "股票", txt: true, defaultDir: 1, render: r => stockCell(r) },
      { key: "sector", label: "產業", txt: true, defaultDir: 1, render: r => esc(r.sector || "—") },
      { key: "close", label: "收盤", render: r => has(r.close) ? nf(r.close, 2) : "—" },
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
    const mBal = lastOf("marginBalanceYi");
    const sb = lastOf("shortBalanceLots");
    const psb = prevOf(sb, "shortBalanceLots");
    const sbChg = sb && psb !== null ? sb.v - psb : (lastOf("shortChangeLots")?.v ?? null);
    const ratio = ml && sb && ml.v > 0 ? sb.v / ml.v * 100 : null;
    const sbl = lastOf("sblShortBalanceLots");
    const sblSell = lastOf("sblShortSellLots");
    const dt = lastOf("dayTradePct");
    const tpexDt = lastOf("tpexDayTradePct");

    document.getElementById("credit-kpis").innerHTML = [
      kpiTile("上市融資張數", ml ? nf(ml.v, 0) + " 張" : "—",
        mBal ? `餘額 ${yi(mBal.v, 0)}` : ""),
      kpiTile("上市融券餘額", sb ? nf(sb.v, 0) + " 張" : "—",
        sbChg === null ? "" : `較前日 <span class="${cls(sbChg)}">${sgn(sbChg, 0)} 張</span>`),
      kpiTile("大盤券資比", ratio !== null ? nf(ratio, 2) + "%" : "—",
        ml && sb ? (ml.r.date === sb.r.date ? fd(sb.r.date) : `${fd(sb.r.date)} / ${fd(ml.r.date)}（不同日）`) : ""),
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
      has(r.marginLots) || has(r.shortBalanceLots) || has(r.sblShortBalanceLots) ||
      has(r.dayTradePct) || has(r.tpexDayTradePct));
    if (!hasAny) {
      showChartEmpty("credit-chart", "此區間尚無大盤信用與當沖時間序列資料");
      return;
    }
    clearChartEmpty("credit-chart");
    const chart = ensureChart("credit-chart");
    if (!chart) return;

    const st = baseChartStyle();
    const rightM = st.narrow ? 48 : 64;
    const dates = slice.map(r => r.date);

    const grids = [
      { left: st.left, right: rightM, top: 28, height: st.narrow ? 96 : 122 },
      { left: st.left, right: rightM, top: st.narrow ? 152 : 184, height: st.narrow ? 96 : 122 },
      { left: st.left, right: rightM, top: st.narrow ? 276 : 340, height: st.narrow ? 96 : 122 }
    ];
    const xAxis = [0, 1, 2].map(i => ({
      type: "category", data: dates, gridIndex: i, boundaryGap: true,
      axisLine: { lineStyle: { color: COLORS.line } }, axisTick: { show: false },
      axisLabel: i === 2 ? { color: COLORS.ink3, fontSize: st.fontSize, hideOverlap: true,
        formatter: v => st.narrow ? v.slice(2, 4) + "/" + v.slice(5, 7) : v.slice(0, 4) + "/" + v.slice(5, 7) }
        : { show: false }
    }));
    const yAxis = [
      {
        type: "value", gridIndex: 0, scale: true, splitNumber: 3,
        axisLine: { show: false }, axisTick: { show: false },
        splitLine: { lineStyle: { color: COLORS.line2 } },
        axisLabel: { color: COLORS.ink3, fontSize: st.fontSize, formatter: v => compactTick(v, st.narrow) }
      },
      {
        type: "value", gridIndex: 1, position: "left", scale: true, splitNumber: 3,
        axisLine: { show: false }, axisTick: { show: false },
        splitLine: { lineStyle: { color: COLORS.line2 } },
        axisLabel: { color: EXTRA_COLORS.short, fontSize: st.fontSize, formatter: v => compactTick(v, st.narrow) }
      },
      {
        type: "value", gridIndex: 1, position: "right", scale: true, splitNumber: 3,
        axisLine: { show: false }, axisTick: { show: false },
        splitLine: { show: false },
        axisLabel: { color: EXTRA_COLORS.sbl, fontSize: st.fontSize, formatter: v => compactTick(v, st.narrow) }
      },
      {
        type: "value", gridIndex: 2, splitNumber: 3,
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
        { text: "上市融資張數（張）", left: st.narrow ? 8 : st.left + 4, top: 6, textStyle: { color: COLORS.ink3, fontSize: st.titleSize, fontWeight: 500 } },
        { text: "上市融券餘額（左）vs. 借券賣出餘額（右）", left: st.narrow ? 8 : st.left + 4, top: grids[1].top - 20, textStyle: { color: COLORS.ink3, fontSize: st.titleSize, fontWeight: 500 } },
        { text: "上市與上櫃當沖成交比重（%）", left: st.narrow ? 8 : st.left + 4, top: grids[2].top - 20, textStyle: { color: COLORS.ink3, fontSize: st.titleSize, fontWeight: 500 } }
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
            `<div>融資張數：${has(r.marginLots) ? nf(r.marginLots, 0) + " 張" : "—"}</div>` +
            `<div>融券餘額：${has(r.shortBalanceLots) ? nf(r.shortBalanceLots, 0) + " 張" : "—"}</div>` +
            `<div>借券賣出：${has(r.sblShortBalanceLots) ? nf(r.sblShortBalanceLots, 0) + " 張" : "—"}</div>` +
            `<div>上市當沖：${has(r.dayTradePct) ? nf(r.dayTradePct, 2) + "%" : "—"}</div>` +
            `<div>上櫃當沖：${has(r.tpexDayTradePct) ? nf(r.tpexDayTradePct, 2) + "%" : "—"}</div>` +
            `</div>`;
        }
      },
      series: [
        {
          name: "融資張數", type: "line", data: slice.map(r => gap(r.marginLots)),
          xAxisIndex: 0, yAxisIndex: 0, showSymbol: false, connectNulls: false,
          lineStyle: { width: 2, color: COLORS.margin }, itemStyle: { color: COLORS.margin }
        },
        {
          name: "融券餘額", type: "line", data: slice.map(r => gap(r.shortBalanceLots)),
          xAxisIndex: 1, yAxisIndex: 1, showSymbol: false, connectNulls: false,
          lineStyle: { width: 2, color: EXTRA_COLORS.short }, itemStyle: { color: EXTRA_COLORS.short }
        },
        {
          name: "借券賣出餘額", type: "line", data: slice.map(r => gap(r.sblShortBalanceLots)),
          xAxisIndex: 1, yAxisIndex: 2, showSymbol: false, connectNulls: false,
          lineStyle: { width: 2, color: EXTRA_COLORS.sbl }, itemStyle: { color: EXTRA_COLORS.sbl }
        },
        {
          name: "上市當沖比", type: "line", data: slice.map(r => gap(r.dayTradePct)),
          xAxisIndex: 2, yAxisIndex: 3, showSymbol: false, connectNulls: false,
          lineStyle: { width: 2, color: COLORS.cum }, itemStyle: { color: COLORS.cum }
        },
        {
          name: "上櫃當沖比", type: "line", data: slice.map(r => gap(r.tpexDayTradePct)),
          xAxisIndex: 2, yAxisIndex: 3, showSymbol: false, connectNulls: false,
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
    const fL = lastOf("foreignTxLongOI");
    const fS = lastOf("foreignTxShortOI");
    const tNet = lastOf("trustTxNetOI");
    const tL = lastOf("trustTxLongOI");
    const tS = lastOf("trustTxShortOI");
    const dNet = lastOf("dealerTxNetOI");
    const dL = lastOf("dealerTxLongOI");
    const dS = lastOf("dealerTxShortOI");

    document.getElementById("flows-kpis").innerHTML = [
      kpiTile("自營商（自行買賣）", dp ? sgnYi(dp.v, 2) : "—", dp ? fd(dp.r.date) : "", dp ? cls(dp.v) : ""),
      kpiTile("自營商（避險）", dh ? sgnYi(dh.v, 2) : "—", dh ? fd(dh.r.date) : "", dh ? cls(dh.v) : ""),
      kpiTile("外資台指期淨未平倉", fNet ? sgn(fNet.v, 0) + " 口" : "—",
        fL && fS ? `多 ${nf(fL.v, 0)} · 空 ${nf(fS.v, 0)}` : (fNet ? fd(fNet.r.date) : ""),
        fNet ? cls(fNet.v) : ""),
      kpiTile("投信台指期淨未平倉", tNet ? sgn(tNet.v, 0) + " 口" : "—",
        tL && tS ? `多 ${nf(tL.v, 0)} · 空 ${nf(tS.v, 0)}` : (tNet ? fd(tNet.r.date) : ""),
        tNet ? cls(tNet.v) : ""),
      kpiTile("自營商台指期淨未平倉", dNet ? sgn(dNet.v, 0) + " 口" : "—",
        dL && dS ? `多 ${nf(dL.v, 0)} · 空 ${nf(dS.v, 0)}` : (dNet ? fd(dNet.r.date) : ""),
        dNet ? cls(dNet.v) : "")
    ].join("");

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
        { text: "每日買賣超（億元）", left: st.narrow ? 8 : st.left + 4, top: 6, textStyle: { color: COLORS.ink3, fontSize: st.titleSize, fontWeight: 500 } },
        { text: "區間累計買賣超（億元）", left: st.narrow ? 8 : st.left + 4, top: grids[1].top - 20, textStyle: { color: COLORS.ink3, fontSize: st.titleSize, fontWeight: 500 } }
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
      { name: "外資淨未平倉", type: "line", data: slice.map(r => gap(r.foreignTxNetOI)), showSymbol: false, connectNulls: false, lineStyle: { width: 2.2, color: COLORS.foreign }, itemStyle: { color: COLORS.foreign } },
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

  function renderActiveTab() {
    if (state.tab === "tpex") renderTpex();
    else if (state.tab === "sectors") renderSectors();
    else if (state.tab === "movers") renderMovers();
    else if (state.tab === "credit") renderCredit();
    else if (state.tab === "flows") renderFlows();
    else if (state.tab === "disposal") renderDisposal();
  }

  function resizeActiveCharts() {
    if (!chartsReadyFlag) return;
    if (state.tab === "tpex") {
      renderTpexChart();
      renderBreadthChart();
    } else if (state.tab === "sectors") {
      renderSectorsChart();
    } else if (state.tab === "credit") {
      renderCreditChart();
    } else if (state.tab === "flows") {
      renderDealerChart();
      renderTaifexChart();
    }
  }

  function selectTab(nextTab, pushHash) {
    const wantBreadth = nextTab === "breadth";
    const tab = wantBreadth ? "tpex" : (TABS.includes(nextTab) ? nextTab : "tpex");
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
      window.history.replaceState(null, "", "#" + (wantBreadth ? "breadth" : tab));
    }
    const activeBtn = document.getElementById("tab-" + tab);
    if (activeBtn && typeof activeBtn.scrollIntoView === "function") {
      activeBtn.scrollIntoView(scrollOpts({ inline: "nearest", block: "nearest" }));
    }
    updateSubtabFades();
    renderActiveTab();
    if (wantBreadth) {
      const bw = document.getElementById("breadth-wrap");
      if (bw && !bw.hidden && typeof bw.scrollIntoView === "function") {
        bw.scrollIntoView(scrollOpts({ block: "start" }));
      }
    }
  }

  // Meta & pulse notice
  const dateText = pulse && pulse.date ? fd(pulse.date) + " 盤後"
    : (rows.length ? fd(rows[rows.length - 1].date) + " 收盤" : "");
  const genText = updatedAt((pulse && pulse.generatedAt) || META.generatedAt);
  document.getElementById("meta").textContent = [dateText, genText].filter(Boolean).join(" · ");
  staleNote((pulse && pulse.date) || (rows.length ? rows[rows.length - 1].date : null));

  const noticeEl = document.getElementById("pulse-notice");
  if (!pulse) {
    noticeEl.hidden = false;
    noticeEl.innerHTML = "尚無盤後脈動資料，請執行 <code>python3 pipeline/fetch_stocks.py</code>" +
      "（目前仍顯示 <code>taiex-daily.js</code> 的櫃買指數、市場信用與期現貨序列）。";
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
    if (h === "breadth" || (TABS.includes(h) && h !== state.tab)) selectTab(h, false);
  });

  // Controls inside sub-tabs
  const pressSeg = (id, v) => document.querySelectorAll(`#${id} button`).forEach(b =>
    b.setAttribute("aria-pressed", String(b.dataset.v === String(v))));
  pressSeg("seg-tpex-range", state.tpexMonths);
  pressSeg("seg-credit-range", state.creditMonths);
  pressSeg("seg-flows-range", state.flowsMonths);

  segHandler("seg-tpex-range", v => { state.tpexMonths = +v; }, renderTpexChart);
  segHandler("seg-credit-range", v => { state.creditMonths = +v; }, renderCreditChart);
  segHandler("seg-flows-range", v => { state.flowsMonths = +v; }, () => { renderDealerChart(); renderTaifexChart(); });
  segHandler("seg-sector-metric", v => { state.sectorMetric = v; }, renderSectors);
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
        renderActiveTab();
      }
    });
  }

  // Initial tab from hash
  const initialHash = window.location.hash.slice(1);
  selectTab((initialHash === "breadth" || TABS.includes(initialHash)) ? initialHash : "tpex", false);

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
})();
