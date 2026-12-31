/**
 * 櫃買指數 (tpex.html): standalone TPEx index KPIs and 3-panel chart
 * (index + OHLC, turnover, and OTC institutional net flows).
 *
 * Plain script, no module system: opens over file://, HTTP and single-file bundle.
 */
(function () {
  "use strict";

  const TWF = window.TWF;
  const {
    barWidth, alpha, COLORS, CHART_FONT, chartTooltip, axisPointerLabel, has, nf, sgn, yi, sgnYi, fd,
    updatedAt, cls, esc, isNarrow, segHandler, initTheme, showNoData, staleNote, whenCharts
  } = TWF;

  const rows = Array.isArray(window.TAIEX_DATA) ? window.TAIEX_DATA : [];
  const META = window.TAIEX_META || {};

  if (!rows.length) {
    showNoData();
    return;
  }

  let tpexMonths = isNarrow() ? 3 : 6;
  let chart = null;
  let chartsReadyFlag = false;
  let liveTpexQuote = null;

  const gap = v => (has(v) ? v : "-");
  const liveTpexFor = (q, staticDate) => {
    if (!q || !has(q.price)) return null;
    if (q.state === "regular") return q;
    if (q.date && (!staticDate || q.date > staticDate)) return q;
    return null;
  };
  const liveBadge = q => q
    ? `<span class="live-bdg${q.state === "regular" ? "" : " closed"}">${q.state === "regular" ? "盤中即時" : "今日"}${q.timeText ? " " + esc(q.timeText) : ""}</span>`
    : "";
  const kpiTile = (k, v, n, c = "", badgeHtml = "") =>
    `<div class="kpi"><div class="k">${esc(k)}${badgeHtml}</div>` +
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

  function compactTick(v, narrow) {
    const a = Math.abs(v);
    if (a >= 10000) return (v / 10000).toFixed(v % 10000 === 0 ? 0 : 1) + "萬";
    if (narrow && a >= 1000) return (v / 1000).toFixed(0) + "k";
    return nf(v, 0);
  }

  function renderKpis() {
    const c = lastOf("tpexClose");
    const pc = prevOf(c, "tpexClose");
    const chg = c && pc !== null ? c.v - pc : null;
    const chgPct = chg !== null && pc ? chg / pc * 100 : null;
    const live = liveTpexFor(liveTpexQuote, c && c.r.date);
    const dispClose = live ? live.price : (c ? c.v : null);
    const dispChg = live ? (has(live.change) ? live.change : null) : chg;
    const dispChgPct = live ? (has(live.changePct) ? live.changePct : null) : chgPct;
    const dispDate = (live && live.date) || (c && c.r.date) || null;
    const turn = lastOf("tpexTurnoverYi");
    const mgn = lastOf("tpexMarginBalanceYi");
    const pmgn = prevOf(mgn, "tpexMarginBalanceYi");
    const mChg = mgn && pmgn !== null ? mgn.v - pmgn : null;
    const dt = lastOf("tpexDayTradePct");
    const fg = lastOf("tpexForeignNetYi");
    const tr = lastOf("tpexTrustNetYi");
    const dl = lastOf("tpexDealerNetYi");

    const tpSub = has(dispChg)
      ? `<span class="${cls(dispChg)}">${sgn(dispChg, 2)}${has(dispChgPct) ? `（${sgn(dispChgPct, 2)}%）` : ""}</span>` +
        (dispDate ? ` · ${fd(dispDate)}` : "")
      : (dispDate ? fd(dispDate) : "尚無櫃買資料");

    document.getElementById("tpex-kpis").innerHTML = [
      kpiTile("櫃買指數（TPEx）", has(dispClose) ? nf(dispClose, 2) : "—",
        tpSub, has(dispChg) ? cls(dispChg) : "", liveBadge(live)),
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
  }

  function chartSlice(months) {
    const base = rangeFrom(months).slice();
    const c = lastOf("tpexClose");
    const live = liveTpexFor(liveTpexQuote, c && c.r.date);
    if (!live || !live.date) return base;
    const liveOpen = has(live.open) ? live.open : live.price;
    const liveHigh = has(live.high) ? live.high : Math.max(liveOpen, live.price);
    const liveLow = has(live.low) ? live.low : Math.min(liveOpen, live.price);
    const last = base[base.length - 1];
    if (last && last.date === live.date) {
      base[base.length - 1] = {
        ...last,
        tpexClose: live.price,
        tpexOpen: liveOpen,
        tpexHigh: Math.max(liveHigh, liveOpen, live.price),
        tpexLow: Math.min(liveLow, liveOpen, live.price)
      };
    } else if (!last || live.date > last.date) {
      base.push({
        date: live.date,
        tpexClose: live.price,
        tpexOpen: liveOpen,
        tpexHigh: Math.max(liveHigh, liveOpen, live.price),
        tpexLow: Math.min(liveLow, liveOpen, live.price)
      });
    }
    return base;
  }

  function renderChart() {
    const el = document.getElementById("tpex-chart");
    const emptyEl = document.getElementById("tpex-chart-empty");
    const slice = chartSlice(tpexMonths);
    if (!slice.some(r => has(r.tpexClose))) {
      el.hidden = true;
      emptyEl.textContent = "此區間尚無櫃買指數資料";
      emptyEl.hidden = false;
      if (chart) chart.clear();
      return;
    }
    el.hidden = false;
    emptyEl.hidden = true;
    if (!chartsReadyFlag || !window.echarts) return;
    if (!chart) chart = window.echarts.init(el, null, { renderer: "canvas" });

    const narrow = isNarrow();
    const left = narrow ? 48 : 66;
    const right = narrow ? 16 : 24;
    const fontSize = narrow ? 11 : 12;
    const titleSize = narrow ? 11.5 : 12;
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
      { left, right, top: 28, height: narrow ? 150 : 185 },
      { left, right, top: narrow ? 206 : 244, height: narrow ? 72 : 88 },
      { left, right, top: narrow ? 304 : 364, height: narrow ? 82 : 100 }
    ];
    const xAxis = [0, 1, 2].map(i => ({
      type: "category", data: dates, gridIndex: i, boundaryGap: true,
      axisLine: { lineStyle: { color: COLORS.line } }, axisTick: { show: false },
      axisLabel: i === 2 ? { color: COLORS.ink3, fontSize, hideOverlap: true,
        formatter: v => narrow ? v.slice(2, 4) + "/" + v.slice(5, 7) : v.slice(0, 4) + "/" + v.slice(5, 7) }
        : { show: false }
    }));
    const yAxis = [0, 1, 2].map(i => ({
      type: "value", gridIndex: i, scale: i === 0, splitNumber: i === 0 ? 4 : 3,
      axisLine: { show: false }, axisTick: { show: false },
      splitLine: { lineStyle: { color: COLORS.line2 } },
      axisLabel: { color: COLORS.ink3, fontSize, formatter: v => compactTick(v, narrow) }
    }));

    chart.setOption({
      backgroundColor: "transparent",
      animation: false,
      textStyle: { fontFamily: CHART_FONT },
      title: [
        { text: "櫃買指數", left: narrow ? 8 : left + 4, top: 6, textStyle: { color: COLORS.ink2, fontSize: titleSize, fontWeight: 600 } },
        { text: "櫃買成交金額（億元）", left: narrow ? 8 : left + 4, top: grids[1].top - 20, textStyle: { color: COLORS.ink2, fontSize: titleSize, fontWeight: 600 } },
        { text: "上櫃三大法人買賣超（億元）", left: narrow ? 8 : left + 4, top: grids[2].top - 20, textStyle: { color: COLORS.ink2, fontSize: titleSize, fontWeight: 600 } }
      ],
      grid: grids,
      xAxis,
      yAxis,
      axisPointer: { link: [{ xAxisIndex: "all" }] },
      tooltip: chartTooltip({
        trigger: "axis",
        axisPointer: {
          type: "cross",
          lineStyle: { color: COLORS.pointer, width: 1, type: "dashed" },
          label: axisPointerLabel(true)
        },
        formatter(params) {
          if (!params || !params.length) return "";
          const i = params[0].dataIndex;
          const r = slice[i];
          if (!r) return "";
          return `<div style="min-width:190px;font-variant-numeric:tabular-nums">` +
            `<div style="font-weight:600;margin-bottom:4px;color:${COLORS.ink}">${esc(fd(r.date))}</div>` +
            `<div><span style="color:${COLORS.ink2}">櫃買收盤：</span><b>${has(r.tpexClose) ? nf(r.tpexClose, 2) : "—"}</b></div>` +
            `<div><span style="color:${COLORS.ink2}">成交金額：</span>${has(r.tpexTurnoverYi) ? yi(r.tpexTurnoverYi, 1) : "—"}</div>` +
            `<div><span style="color:${COLORS.ink2}">上櫃外資：</span>${has(r.tpexForeignNetYi) ? sgnYi(r.tpexForeignNetYi, 1) : "—"}</div>` +
            `<div><span style="color:${COLORS.ink2}">上櫃投信：</span>${has(r.tpexTrustNetYi) ? sgnYi(r.tpexTrustNetYi, 1) : "—"}</div>` +
            `<div><span style="color:${COLORS.ink2}">上櫃自營：</span>${has(r.tpexDealerNetYi) ? sgnYi(r.tpexDealerNetYi, 1) : "—"}</div>` +
            `</div>`;
        }
      }),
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

  const latestTpex = lastOf("tpexClose");
  const lastDate = latestTpex ? latestTpex.r.date : rows[rows.length - 1].date;
  const genText = updatedAt(META.generatedAt);
  document.getElementById("meta").textContent = [fd(lastDate) + " 收盤", genText].filter(Boolean).join(" · ");
  staleNote(lastDate);

  const datesEl = document.getElementById("data-dates");
  if (datesEl) {
    const parts = [];
    const add = (label, hit) => { if (hit) parts.push(`${label} ${fd(hit.r.date)}`); };
    add("櫃買指數", latestTpex);
    add("上櫃法人", lastOf("tpexForeignNetYi") || lastOf("tpexTrustNetYi") || lastOf("tpexDealerNetYi"));
    add("櫃買融資", lastOf("tpexMarginBalanceYi"));
    add("櫃買當沖", lastOf("tpexDayTradePct"));
    const tail = genText ? `（${genText}）` : "";
    datesEl.innerHTML = parts.length ? `<strong>目前資料抓取日</strong>：${parts.join(" · ")}${tail}` : "";
    datesEl.hidden = !parts.length;
  }

  document.getElementById("app").hidden = false;
  document.querySelectorAll("#seg-tpex-range button").forEach(b =>
    b.setAttribute("aria-pressed", String(b.dataset.v === String(tpexMonths))));
  segHandler("seg-tpex-range", v => { tpexMonths = +v; }, renderChart);

  renderKpis();
  whenCharts(() => {
    chartsReadyFlag = true;
    renderChart();
  });

  let rzTimer = null;
  window.addEventListener("resize", () => {
    clearTimeout(rzTimer);
    rzTimer = setTimeout(() => { if (chartsReadyFlag) renderChart(); }, 150);
  });

  initTheme(document.getElementById("btn-theme"), () => {
    renderKpis();
    renderChart();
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

  // Live polling for TPEx index during Taiwan market hours.
  (function initLiveTpexQuote() {
    if (location.protocol === "file:" || typeof fetch !== "function") return;
    let timer = null;
    let inFlight = false;
    let lastFailed = false;
    const clearTimer = () => { if (timer) { clearTimeout(timer); timer = null; } };
    const isLive = () => !!(liveTpexQuote && liveTpexQuote.state === "regular");
    const needsOpenCheck = () => !liveTpexQuote ||
      (liveTpexQuote.state === "closed" && (!liveTpexQuote.date || liveTpexQuote.date < todayTpe()));
    const schedule = () => {
      clearTimer();
      if (document.hidden) return;
      if (isLive()) {
        timer = setTimeout(poll, 15000);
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
      fetch("/api/tw-quote?type=index", { cache: "no-store" })
        .then(r => {
          if (r.ok) return r.json();
          if (r.status >= 500 || r.status === 429) retryableErr = true;
          return null;
        })
        .then(data => {
          if (data && data.tpex && has(data.tpex.price)) {
            liveTpexQuote = data.tpex;
            renderKpis();
            renderChart();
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
})();
