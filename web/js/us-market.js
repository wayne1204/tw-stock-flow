/**
 * US index futures & semiconductor live cards + expandable 1D / 1H K-bar chart
 * on index.html (大盤今日).
 *
 * Plain script, no module system: works alongside today.js and stays silently
 * hidden when opened over file://, in the standalone offline bundle, or against
 * a static server without /api/us-market.
 */
(function(){
  "use strict";
  const { barWidth, alpha, COLORS, CHART_FONT, chartTooltip, axisPointerLabel, has, nf, sgn, cls, esc, isNarrow, segHandler, touchPan, whenCharts } = window.TWF;

  const section = document.getElementById('us-market');
  const cardsEl = document.getElementById('t-us');
  const metaEl = document.getElementById('us-meta');
  const refreshBtn = document.getElementById('btn-us-refresh');
  const panelEl = document.getElementById('us-chart-panel');
  const chartTitleEl = document.getElementById('us-chart-title');
  const chartQuoteEl = document.getElementById('us-chart-quote');
  const chartStatusEl = document.getElementById('us-chart-status');
  const chartEl = document.getElementById('us-chart');
  const closeBtn = document.getElementById('btn-us-close');

  if(!section || !cardsEl || !panelEl || !chartEl) return;

  const API_URL = '/api/us-market';
  const CLIENT_CACHE_MS = 10000;
  const REFRESH_MS = 15000;        // the API's edge cache holds quotes for 10 s (server/us-market.mjs)
  const CLOSED_REFRESH_MS = 300000; // 5m slow re-check while all symbols are closed (e.g. weekends)
  const RETRY_MS = 30000;          // 30s retry when initial fetch fails with a transient error

  const STATE_LABEL = {
    futures:   { text: '23H 期貨', cls: 'live' },
    regular:   { text: '盤中',     cls: 'live' },
    pre:       { text: '盤前',     cls: 'ext'  },
    post:      { text: '盤後',     cls: 'ext'  },
    overnight: { text: '夜盤',     cls: 'ext'  },
    closed:    { text: '休市',     cls: 'off'  }
  };

  let quotes = [];
  let fetchedAt = null;
  let activeSymbol = null;
  let interval = '1d';          // '1d' | '1h'
  let activeSeries = null;      // { symbol, interval, quote, bars }
  let activeSeriesKey = null;   // `${symbol}:${interval}` matching activeSeries
  let chart = null;
  let reqSeq = 0;
  let quoteSeq = 0;
  let chartInFlight = false;
  let initialRetryable = false;
  let lastZoom = null;
  const cache = new Map();      // `${symbol}:${interval}` -> { at, data }

  // Taipei is UTC+8 year-round (no DST), so shifting by 28800s and reading
  // UTC parts produces identical timestamps in every browser and test runtime.
  const pad2 = n => String(n).padStart(2, '0');
  function tpeParts(epochSec){
    const d = new Date((epochSec + 8 * 3600) * 1000);
    return {
      y: d.getUTCFullYear(),
      mo: pad2(d.getUTCMonth() + 1),
      da: pad2(d.getUTCDate()),
      h: pad2(d.getUTCHours()),
      mi: pad2(d.getUTCMinutes())
    };
  }
  function fmtBarLabel(epochSec, tf){
    const p = tpeParts(epochSec);
    return tf === '1h' ? `${p.mo}/${p.da} ${p.h}:${p.mi}` : `${p.y}/${p.mo}/${p.da}`;
  }
  function fmtTooltipTime(epochSec, tf){
    const p = tpeParts(epochSec);
    return tf === '1h'
      ? `${p.y}/${p.mo}/${p.da} ${p.h}:${p.mi} TPE`
      : `${p.y}/${p.mo}/${p.da}`;
  }
  function fmtClockTpe(isoOrSec){
    let sec = null;
    if(typeof isoOrSec === 'number' && Number.isFinite(isoOrSec)) sec = isoOrSec;
    else if(typeof isoOrSec === 'string'){
      const ms = Date.parse(isoOrSec);
      if(Number.isFinite(ms)) sec = Math.floor(ms / 1000);
    }
    if(sec === null) return '';
    const p = tpeParts(sec);
    return `${p.h}:${p.mi}`;
  }
  function fmtVol(v){
    if(!has(v)) return '—';
    if(v >= 1e8) return nf(v / 1e8, 2) + ' 億';
    if(v >= 1e6) return nf(v / 1e6, 2) + 'M';
    if(v >= 1e3) return nf(v / 1e3, 1) + 'K';
    return nf(v, 0);
  }

  // Yahoo hands out CME futures 10 minutes late, whatever the refresh rate; US
  // stocks come within seconds. The label says so instead of naming the session.
  function stateText(q){
    const late = q.kind === 'future' && q.state === 'futures' && has(q.price);
    return late ? '延遲約 10 分鐘' : (STATE_LABEL[q.state] || STATE_LABEL.closed).text;
  }
  function badgeHtml(q){
    const info = STATE_LABEL[q.state] || STATE_LABEL.closed;
    return `<span class="us-badge ${info.cls}">${stateText(q)}</span>`;
  }

  // The US trading day a quote belongs to, MM/DD.
  function sessionDay(q){
    if(!has(q.time)) return '';
    try {
      return new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', month: '2-digit', day: '2-digit' })
        .format(new Date(q.time * 1000));
    } catch { return ''; }
  }

  // Yahoo Finance style intraday sparkline: dotted previousClose baseline across
  // the full width, split-color curve + soft gradient fill above/below baseline
  // (Taiwan RED = up, GREEN = down), partial x-progress mid-session, and end-dot.
  function sparkHtml(q, idx){
    const vals = q && q.spark;
    if(!Array.isArray(vals) || vals.length < 2) return '<span class="us-spark"></span>';
    const ref = has(q.sparkRef) ? q.sparkRef : (has(q.previousClose) ? q.previousClose : vals[0]);
    const prog = has(q.sparkProgress) ? Math.max(0.08, Math.min(1, q.sparkProgress)) : 1;
    let lo = ref, hi = ref;
    for(const v of vals){
      if(v < lo) lo = v;
      if(v > hi) hi = v;
    }
    let span = hi - lo;
    if(span === 0){ lo -= 1; hi += 1; span = 2; }
    const xOf = i => 2 + (i / (vals.length - 1)) * 94 * prog;
    const yOf = v => 29 - ((v - lo) / span) * 26;
    const refY = yOf(ref);
    const pts = vals.map((v, i) => [xOf(i), yOf(v)]);
    const lineD = 'M' + pts.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join('L');
    const [firstX] = pts[0];
    const [lastX, lastY] = pts[pts.length - 1];
    const areaD = `${lineD}L${lastX.toFixed(1)},${refY.toFixed(1)}L${firstX.toFixed(1)},${refY.toFixed(1)}Z`;
    const up = vals[vals.length - 1] >= ref;
    const cu = `us-up-${idx}`, cd = `us-dn-${idx}`;
    const gu = `us-gu-${idx}`, gd = `us-gd-${idx}`;
    const upH = Math.min(32, refY + 0.25).toFixed(2);
    const dnY = Math.max(0, refY - 0.25).toFixed(2);
    const dnH = Math.max(0, 32 - Math.max(0, refY - 0.25)).toFixed(2);
    return (
      `<svg class="us-spark ${up ? 'pos' : 'neg'}" viewBox="0 0 100 32" preserveAspectRatio="none" aria-hidden="true">` +
        `<defs>` +
          `<clipPath id="${cu}"><rect x="0" y="0" width="100" height="${upH}"/></clipPath>` +
          `<clipPath id="${cd}"><rect x="0" y="${dnY}" width="100" height="${dnH}"/></clipPath>` +
          `<linearGradient id="${gu}" x1="0" y1="0" x2="0" y2="1">` +
            `<stop offset="0%" stop-color="var(--c-up)" stop-opacity="0.30"/>` +
            `<stop offset="100%" stop-color="var(--c-up)" stop-opacity="0.02"/>` +
          `</linearGradient>` +
          `<linearGradient id="${gd}" x1="0" y1="0" x2="0" y2="1">` +
            `<stop offset="0%" stop-color="var(--c-down)" stop-opacity="0.02"/>` +
            `<stop offset="100%" stop-color="var(--c-down)" stop-opacity="0.30"/>` +
          `</linearGradient>` +
        `</defs>` +
        `<line class="us-spark-ref" x1="2" y1="${refY.toFixed(1)}" x2="98" y2="${refY.toFixed(1)}"/>` +
        `<g clip-path="url(#${cu})"><path d="${areaD}" fill="url(#${gu})"/><path class="us-spark-line pos" d="${lineD}"/></g>` +
        `<g clip-path="url(#${cd})"><path d="${areaD}" fill="url(#${gd})"/><path class="us-spark-line neg" d="${lineD}"/></g>` +
        `<circle class="us-spark-dot ${up ? 'pos' : 'neg'}" cx="${lastX.toFixed(1)}" cy="${lastY.toFixed(1)}" r="2.2"/>` +
      `</svg>`
    );
  }

  function quoteSubline(q){
    if(q.error || !has(q.price)) return '暫無報價';
    if((q.state === 'pre' || q.state === 'post' || q.state === 'overnight') && has(q.regularPrice) && q.regularPrice !== q.price){
      const rp = has(q.regularChangePct) ? `（${sgn(q.regularChangePct, 2)}%）` : '';
      return `常規 ${nf(q.regularPrice, 2)}${rp}`;
    }
    if(has(q.dayLow) && has(q.dayHigh) && q.dayHigh >= q.dayLow){
      return `日區間 ${nf(q.dayLow, 2)} – ${nf(q.dayHigh, 2)}`;
    }
    if(has(q.previousClose)) return `昨收 ${nf(q.previousClose, 2)}`;
    return esc(q.currency || 'USD');
  }

  function cardInnerHtml(q, active, idx){
    const c = cls(q.change);
    // A closed market needs only its date; a live one says what it is doing.
    const when = [sessionDay(q), q.state === 'closed' && has(q.time) ? '' : stateText(q)].filter(Boolean).join(' · ');
    return (
      `<span class="k us-name">${esc(q.name)}</span>` +
      `<span class="us-when num">${when}</span>` +
      `<span class="v num">${has(q.price) ? nf(q.price, 2) : '—'}</span>` +
      `<span class="n num ${c}">${has(q.change) && has(q.changePct)
        ? `<span class="us-chg-abs">${sgn(q.change, 2)}</span> <span class="us-chg-pct">${sgn(q.changePct, 2)}%</span>` : '暫無報價'}</span>` +
      sparkHtml(q, idx) +
      `<span class="sr-only">${active ? '收合' : '展開'} K 線</span>`
    );
  }

  function renderCards(){
    const existing = [...cardsEl.querySelectorAll('button.us-card[data-symbol]')];
    const sameOrder = existing.length === quotes.length &&
      existing.every((el, i) => el.dataset.symbol === quotes[i].symbol);
    if(sameOrder){
      quotes.forEach((q, i) => {
        const active = activeSymbol === q.symbol;
        const btn = existing[i];
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-expanded', String(active));
        btn.innerHTML = cardInnerHtml(q, active, i);
      });
    } else {
      cardsEl.innerHTML = quotes.map((q, i) => {
        const active = activeSymbol === q.symbol;
        return (
          `<button type="button" class="us-card${active ? ' active' : ''}" ` +
          `data-symbol="${esc(q.symbol)}" aria-expanded="${active}" aria-controls="us-chart-panel">` +
            cardInnerHtml(q, active, i) +
          `</button>`
        );
      }).join('');
    }

    if(metaEl){
      const latestTime = quotes.reduce((m, q) => has(q.time) && q.time > m ? q.time : m, 0);
      const clk = fmtClockTpe(latestTime || fetchedAt);
      metaEl.textContent = [quotes.some(q => q.spark) && '走勢：日內', clk && `更新於 ${clk}`].filter(Boolean).join(' · ');
    }
  }

  function renderChartHeader(q){
    if(!q) return;
    chartTitleEl.innerHTML =
      `${esc(q.name)} <span class="us-sym">${esc(q.symbol)}</span> ${badgeHtml(q)}`;
    if(has(q.price)){
      const c = cls(q.change);
      const chg = has(q.change) && has(q.changePct)
        ? ` <span class="${c}">${sgn(q.change, 2)}（${sgn(q.changePct, 2)}%）</span>` : '';
      chartQuoteEl.innerHTML = `<span class="num">${nf(q.price, 2)}</span>${chg} ` +
        `<span class="us-range num">${quoteSubline(q)}</span>`;
    } else {
      chartQuoteEl.textContent = '—';
    }
  }

  function buildMa(bars, n){
    let s = 0;
    return bars.map((b, i) => {
      s += b.c;
      if(i >= n) s -= bars[i - n].c;
      return i < n - 1 ? '-' : +(s / n).toFixed(2);
    });
  }

  function defaultWindow(n, tf){
    const want = tf === '1h'
      ? (isNarrow() ? 48 : 96)
      : (isNarrow() ? 60 : 90);
    if(n <= want) return { s: 0, e: Math.max(0, n - 1) };
    return { s: n - want, e: n - 1 };
  }

  function ensureChart(){
    if(chart || !window.echarts) return chart;
    chart = window.echarts.init(chartEl, null, {renderer:'canvas'});
    chart.on('dataZoom', () => {
      const dz = (chart.getOption().dataZoom || [])[0];
      if(dz && typeof dz.startValue === 'number' && typeof dz.endValue === 'number'){
        lastZoom = { s: dz.startValue, e: dz.endValue };
      }
    });
    if(typeof touchPan === 'function'){
      touchPan({
        el: chartEl,
        chart,
        getState: () => {
          const n = activeSeries && activeSeries.bars ? activeSeries.bars.length : 0;
          const narrow = isNarrow();
          return {
            N: n,
            left: narrow ? 48 : 66,
            right: narrow ? 10 : 20,
            sliderTop: chartEl.clientHeight - 34,
            range: lastZoom
          };
        }
      });
    }
    return chart;
  }

  function isValidBar(b){
    return !!(b && has(b.t) && has(b.o) && has(b.h) && has(b.l) && has(b.c) &&
      b.o > 0 && b.h > 0 && b.l > 0 && b.c > 0 &&
      b.h >= b.l && b.h >= Math.max(b.o, b.c) && b.l <= Math.min(b.o, b.c));
  }

  function renderChart(resetZoom){
    if(!activeSeries || !activeSeries.bars || !activeSeries.bars.length) return;
    const c = ensureChart();
    if(!c){ setStatus('載入圖表元件中…', false); return; }   // drawn by whenCharts, below

    const { interval: tf } = activeSeries;
    const bars = activeSeries.bars.filter(isValidBar);
    if(!bars.length) return;
    const n = bars.length;
    const labels = bars.map(b => fmtBarLabel(b.t, tf));
    const ohlc = bars.map(b => [b.o, b.c, b.l, b.h]);
    const vols = bars.map(b => ({
      value: has(b.v) ? b.v : '-',
      itemStyle: { color: b.c >= b.o ? COLORS.up : COLORS.down }
    }));
    const ma5  = buildMa(bars, 5);
    const ma20 = buildMa(bars, 20);
    const ma60 = buildMa(bars, 60);

    if(resetZoom || !lastZoom) lastZoom = defaultWindow(n, tf);
    const startValue = Math.max(0, Math.min(n - 1, lastZoom.s));
    const endValue   = Math.max(startValue, Math.min(n - 1, lastZoom.e));
    lastZoom = { s: startValue, e: endValue };

    const narrow = isNarrow();
    const left = narrow ? 48 : 66;
    const right = narrow ? 10 : 20;

    const option = {
      animation: false,
      backgroundColor: 'transparent',
      textStyle: { fontFamily: CHART_FONT },
      legend: {
        top: 2,
        left,
        itemWidth: 14,
        itemHeight: 3,
        textStyle: { color: COLORS.ink2, fontSize: narrow ? 11 : 12 },
        inactiveColor: COLORS.ink4,
        data: ['MA5', 'MA20', 'MA60']
      },
      tooltip: chartTooltip({
        trigger: 'axis',
        axisPointer: {
          type: 'cross',
          lineStyle: { color: COLORS.pointer, width: 1 },
          crossStyle: { color: COLORS.pointer, width: 1 },
          label: axisPointerLabel(true)
        },
        formatter(params){
          if(!params || !params.length) return '';
          const idx = params[0].dataIndex;
          const b = bars[idx];
          if(!b) return '';
          const prevC = idx > 0 ? bars[idx - 1].c : b.o;
          const diff = prevC ? b.c - prevC : null;
          const dpct = prevC ? (diff / prevC) * 100 : null;
          const chgColor = !has(diff) || diff === 0 ? COLORS.ink2 : (diff > 0 ? COLORS.up : COLORS.down);
          const rows = [
            `<div style="font-weight:600;margin-bottom:4px;color:${COLORS.ink}">${esc(fmtTooltipTime(b.t, tf))}</div>`,
            `<div style="font-variant-numeric:tabular-nums">開 <b>${nf(b.o, 2)}</b> · 高 <b>${nf(b.h, 2)}</b></div>`,
            `<div style="font-variant-numeric:tabular-nums">低 <b>${nf(b.l, 2)}</b> · 收 <b style="color:${chgColor}">${nf(b.c, 2)}</b>` +
              (has(diff) ? ` <span style="color:${chgColor}">(${sgn(diff, 2)} / ${sgn(dpct, 2)}%)</span>` : '') +
            `</div>`
          ];
          const mas = [
            ['MA5', ma5[idx], COLORS.ma5],
            ['MA20', ma20[idx], COLORS.ma20],
            ['MA60', ma60[idx], COLORS.ma60]
          ].filter(([, v]) => v !== '-');
          if(mas.length){
            rows.push('<div style="margin-top:3px;font-variant-numeric:tabular-nums;color:' + COLORS.ink2 + '">' +
              mas.map(([k, v, col]) => `<span style="color:${col}">${k}</span> ${nf(v, 2)}`).join(' · ') +
              '</div>');
          }
          if(has(b.v)){
            rows.push(`<div style="color:${COLORS.ink2};font-variant-numeric:tabular-nums">量 ${fmtVol(b.v)}</div>`);
          }
          return rows.join('');
        }
      }),
      axisPointer: { link: [{ xAxisIndex: 'all' }] },
      grid: [
        { left, right, top: 28, height: '58%', outerBoundsMode: 'none' },
        { left, right, top: '72%', height: '15%', outerBoundsMode: 'none' }
      ],
      xAxis: [
        {
          type: 'category',
          gridIndex: 0,
          data: labels,
          boundaryGap: true,
          axisLine: { lineStyle: { color: COLORS.line } },
          axisTick: { show: false },
          axisLabel: { show: false },
          splitLine: { show: false }
        },
        {
          type: 'category',
          gridIndex: 1,
          data: labels,
          boundaryGap: true,
          axisLine: { lineStyle: { color: COLORS.line } },
          axisTick: { show: false },
          axisLabel: { color: COLORS.ink3, fontSize: narrow ? 11 : 12, margin: 6 },
          splitLine: { show: false }
        }
      ],
      yAxis: [
        {
          type: 'value',
          gridIndex: 0,
          scale: true,
          splitNumber: 4,
          axisLine: { show: false },
          axisTick: { show: false },
          axisLabel: { color: COLORS.ink3, fontSize: narrow ? 11 : 12, formatter: v => nf(v, v >= 1000 ? 0 : 1) },
          splitLine: { lineStyle: { color: COLORS.line2 } }
        },
        {
          type: 'value',
          gridIndex: 1,
          scale: true,
          splitNumber: 2,
          axisLine: { show: false },
          axisTick: { show: false },
          axisLabel: { show: false },
          splitLine: { show: false }
        }
      ],
      dataZoom: [
        {
          type: 'inside',
          xAxisIndex: [0, 1],
          startValue,
          endValue,
          zoomOnMouseWheel: true,
          moveOnMouseMove: !narrow,
          preventDefaultMouseMove: !narrow,
          moveOnMouseWheel: false
        },
        {
          type: 'slider',
          xAxisIndex: [0, 1],
          startValue,
          endValue,
          bottom: 4,
          height: 20,
          borderColor: COLORS.line,
          backgroundColor: COLORS.zoomFill,
          fillerColor: alpha(COLORS.zoomTrackOn, 0.35),
          handleStyle: { color: COLORS.zoomTrackOn, borderColor: COLORS.ink3 },
          dataBackground: {
            lineStyle: { color: COLORS.zoomTrack },
            areaStyle: { color: COLORS.zoomFill }
          },
          textStyle: { color: COLORS.ink2, fontSize: 11 }
        }
      ],
      series: [
        {
          name: 'K 線',
          type: 'candlestick',
          xAxisIndex: 0,
          yAxisIndex: 0,
          data: ohlc,
          barWidth: barWidth(n),
          itemStyle: {
            color: COLORS.up,
            color0: COLORS.down,
            borderColor: COLORS.up,
            borderColor0: COLORS.down
          }
        },
        { name: 'MA5',  type: 'line', xAxisIndex: 0, yAxisIndex: 0, data: ma5,  showSymbol: false, lineStyle: { width: 1.5, color: COLORS.ma5 },  itemStyle: { color: COLORS.ma5 } },
        { name: 'MA20', type: 'line', xAxisIndex: 0, yAxisIndex: 0, data: ma20, showSymbol: false, lineStyle: { width: 1.5, color: COLORS.ma20 }, itemStyle: { color: COLORS.ma20 } },
        { name: 'MA60', type: 'line', xAxisIndex: 0, yAxisIndex: 0, data: ma60, showSymbol: false, lineStyle: { width: 1.5, color: COLORS.ma60 }, itemStyle: { color: COLORS.ma60 } },
        {
          name: '成交量',
          type: 'bar',
          xAxisIndex: 1,
          yAxisIndex: 1,
          data: vols,
          barWidth: barWidth(n)
        }
      ]
    };

    c.setOption(option, { notMerge: true });
    c.resize();
  }

  function setStatus(text, isErr){
    if(!chartStatusEl) return;
    if(!text){
      chartStatusEl.hidden = true;
      chartStatusEl.textContent = '';
      chartStatusEl.classList.remove('is-err');
      return;
    }
    chartStatusEl.hidden = false;
    chartStatusEl.textContent = text;
    chartStatusEl.classList.toggle('is-err', !!isErr);
  }

  async function loadChart(symbol, tf, { force = false, resetZoom = true, silent = false } = {}){
    const seq = ++reqSeq;
    const key = `${symbol}:${tf}`;
    const sameSeries = activeSeriesKey === key;
    const q = quotes.find(x => x.symbol === symbol);
    renderChartHeader(q);

    const hit = !force && cache.get(key);
    if(hit && Date.now() - hit.at < CLIENT_CACHE_MS){
      chartInFlight = false;
      activeSeries = hit.data;
      activeSeriesKey = key;
      setStatus('');
      renderChartHeader(tf === '1h' ? (hit.data.quote || q) : (q || hit.data.quote));
      renderChart(resetZoom || !sameSeries);
      return;
    }

    if(!silent) setStatus('載入 K 線資料中…', false);
    chartInFlight = true;

    try {
      const res = await fetch(`${API_URL}?symbol=${encodeURIComponent(symbol)}&interval=${encodeURIComponent(tf)}`, {
        cache: force ? 'no-cache' : 'default'
      });
      if(!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if(seq !== reqSeq) return;
      if(!data || !Array.isArray(data.bars) || !data.bars.length){
        throw new Error('無 K 線資料');
      }
      cache.set(key, { at: Date.now(), data });
      activeSeries = data;
      activeSeriesKey = key;
      // Keep the card's displayed quote fresh when 1h returns one (1d omits pre/post).
      const liveQ = quotes.find(x => x.symbol === symbol) || q;
      // Both are cached apart, so the chart's may be the older one.
      const newer = !data.fetchedAt || !fetchedAt || data.fetchedAt >= fetchedAt;
      if(tf === '1h' && newer && data.quote && has(data.quote.price)){
        const idx = quotes.findIndex(x => x.symbol === symbol);
        if(idx >= 0){
          quotes[idx] = Object.assign({}, quotes[idx], data.quote);
          renderCards();
        }
      }
      setStatus('');
      renderChartHeader(tf === '1h' && newer ? (data.quote || liveQ) : (liveQ || data.quote));
      renderChart(resetZoom || !sameSeries);
    } catch {
      if(seq !== reqSeq) return;
      const sameChart = activeSeries && activeSeriesKey === key;
      if(!(silent && sameChart)){
        setStatus('無法載入 K 線資料，請稍後再試。', true);
      }
    } finally {
      if(seq === reqSeq) chartInFlight = false;
    }
  }

  function select(symbol){
    if(activeSymbol === symbol && !panelEl.hidden){
      close();
      return;
    }
    activeSymbol = symbol;
    renderCards();
    panelEl.hidden = false;
    loadChart(symbol, interval, { resetZoom: true });
  }

  function close(){
    const prevSymbol = activeSymbol;
    const wasInPanel = panelEl && typeof document !== 'undefined' &&
      document.activeElement && panelEl.contains(document.activeElement);
    reqSeq++;
    chartInFlight = false;
    activeSymbol = null;
    activeSeries = null;
    activeSeriesKey = null;
    panelEl.hidden = true;
    setStatus('');
    renderCards();
    if(wasInPanel && prevSymbol){
      const card = [...cardsEl.querySelectorAll('button.us-card[data-symbol]')]
        .find(b => b.dataset.symbol === prevSymbol);
      if(card && typeof card.focus === 'function') card.focus({ preventScroll: true });
    }
  }

  const canFetch = (location.protocol === 'http:' || location.protocol === 'https:') && typeof fetch === 'function';
  const SKEL_CARD =
    '<div class="us-card us-skel" aria-hidden="true">' +
      '<span class="k">&nbsp;</span><span class="us-when"></span>' +
      '<span class="v">&nbsp;</span><span class="n">&nbsp;</span><span class="us-spark"></span>' +
    '</div>';

  // Boot synchronously with skeletons on HTTP(S) hosts so live quotes resolve
  // into pre-reserved card slots with zero layout shift.
  if(canFetch){
    section.hidden = false;
    if(metaEl) metaEl.textContent = '載入報價中…';
    cardsEl.innerHTML = SKEL_CARD.repeat(4);
  }

  const isHidden = () => typeof document !== 'undefined' && (document.hidden || document.visibilityState === 'hidden');
  const allClosed = () => quotes.length > 0 && quotes.every(q => q.state === 'closed');

  async function fetchQuotes({ force = false } = {}){
    if(!canFetch) return false;
    const seq = ++quoteSeq;
    let retryable = false;
    try {
      const res = await fetch(API_URL, { cache: force ? 'no-cache' : 'default' });
      if(!res.ok){
        if(res.status >= 500 || res.status === 429) retryable = true;
        throw new Error(`HTTP ${res.status}`);
      }
      const data = await res.json();
      if(seq !== quoteSeq) return false;
      if(!data || !Array.isArray(data.quotes) || !data.quotes.length){
        retryable = true;
        throw new Error('empty');
      }
      initialRetryable = false;
      quotes = data.quotes;
      fetchedAt = data.fetchedAt || null;
      section.hidden = false;
      renderCards();
      if(activeSymbol && !panelEl.hidden){
        const q = quotes.find(x => x.symbol === activeSymbol);
        if(q) renderChartHeader(q);
      }
      syncTimer(allClosed() ? CLOSED_REFRESH_MS : REFRESH_MS);
      return true;
    } catch (err) {
      if(seq !== quoteSeq) return false;
      if(!(err && typeof err.message === 'string' && err.message.startsWith('HTTP '))){
        retryable = true;
      }
      if(quotes.length === 0){
        section.hidden = true;
        cardsEl.innerHTML = '';
        if(metaEl) metaEl.textContent = '';
        initialRetryable = retryable;
        if(retryable) syncTimer(RETRY_MS);
        else clearTimer();
      }
      return false;
    }
  }

  // Card clicks
  cardsEl.addEventListener('click', ev => {
    const card = ev.target.closest('button.us-card[data-symbol]');
    if(!card) return;
    select(card.dataset.symbol);
  });

  // 1D / 1H switch
  segHandler('seg-us-tf', v => {
    if(v !== '1d' && v !== '1h') return;
    interval = v;
    if(activeSymbol && !panelEl.hidden){
      loadChart(activeSymbol, interval, { resetZoom: true });
    }
  });

  let refreshing = false;
  if(closeBtn) closeBtn.addEventListener('click', close);
  if(refreshBtn){
    refreshBtn.addEventListener('click', async () => {
      if(refreshing) return;
      refreshing = true;
      refreshBtn.setAttribute('aria-disabled', 'true');
      try {
        await fetchQuotes({ force: true });
        if(activeSymbol && !panelEl.hidden){
          await loadChart(activeSymbol, interval, { force: true, resetZoom: false });
        }
      } finally {
        refreshing = false;
        refreshBtn.removeAttribute('aria-disabled');
      }
    });
  }

  section.addEventListener('keydown', ev => {
    if(ev.key === 'Escape' && !panelEl.hidden) close();
  });

  window.addEventListener('resize', () => {
    if(chart && !panelEl.hidden) chart.resize();
  });

  function redraw(){
    if(quotes.length) renderCards();
    if(activeSeries && !panelEl.hidden) renderChart(false);
  }

  window.USMarket = {
    redraw,
    select,
    close,
    refresh: () => fetchQuotes({ force: true })
  };

  let timer = null;
  let timerMs = 0;
  let quotesBusy = false;
  function clearTimer(){
    if(timer){ clearInterval(timer); timer = null; timerMs = 0; }
  }
  function pollTick(){
    if(isHidden()) return;
    // A slow answer is waited for: asking again would discard it, every time
    if(!quotesBusy){
      quotesBusy = true;
      fetchQuotes({ force: true }).finally(() => { quotesBusy = false; });
    }
    if(activeSymbol && !panelEl.hidden && interval === '1h' && !chartInFlight && !allClosed()){
      loadChart(activeSymbol, interval, { force: true, resetZoom: false, silent: true });
    }
  }
  function syncTimer(ms){
    if(timer && timerMs === ms) return;
    clearTimer();
    if(!ms || isHidden()) return;
    timerMs = ms;
    timer = setInterval(pollTick, ms);
    if(timer && typeof timer.unref === 'function') timer.unref();
  }
  if(canFetch && typeof document !== 'undefined'){
    document.addEventListener('visibilitychange', () => {
      if(isHidden()){
        clearTimer();
        return;
      }
      if(quotes.length > 0 || initialRetryable){
        syncTimer(quotes.length > 0 ? (allClosed() ? CLOSED_REFRESH_MS : REFRESH_MS) : RETRY_MS);
        if(!quotesBusy){
          quotesBusy = true;
          fetchQuotes({ force: true }).finally(() => { quotesBusy = false; });
        }
      }
    });
  }

  // A card can be opened before ECharts, the page's last script, is there
  whenCharts(() => {
    if(!activeSeries || panelEl.hidden || activeSeriesKey !== `${activeSymbol}:${interval}`) return;
    setStatus('');
    renderChart(true);
  });

  // Boot quietly: stays hidden if /api/us-market is unavailable.
  fetchQuotes();
})();
