/**
 * 大盤今日 (index.html): the latest session's tiles above the shared market chart.
 *
 * Plain script, no module system: the page opens straight from file:// and
 * (for the market pages) from the single-file bundle.
 */
(function(){
  "use strict";
  const { has, nf, sgn, yi, sgnYi, fd, updatedAt, esc, segHandler, CHART_FONT, chartTooltip, isNarrow, stockUrl, stockDateFromLocation } = window.TWF;
  const MARGIN_CALL = window.MarketChart.MARGIN_CALL;

  const rows = window.TAIEX_DATA;
  const META = window.TAIEX_META || {};
  if(!Array.isArray(rows) || !rows.length){ window.TWF.showNoData(); return; }
  const N = rows.length;

  // The newest session with a value for `key` (or for f(row)). Chip data is
  // published hours after the close and on its own schedule, so each tile
  // reads its own latest figure and says so when it lags the index.
  // Tiles read as of session `at`: the newest one, or the one picked in the
  // date box or on the chart, so every "latest" below means latest on or before it.
  let at = N-1;
  function lastOf(f){
    if(typeof f === 'string'){ const k = f; f = r => r[k]; }
    for(let i=at;i>=0;i--) if(has(f(rows[i]))) return {i, r:rows[i], v:f(rows[i])};
    return null;
  }
  let latest, latestDate;
  function setAt(i){
    at = i;
    latest = lastOf('close');
    latestDate = latest ? latest.r.date : rows[at].date;
  }
  setAt(N-1);
  const newest = at;
  const staticCloseDate = latest ? latest.r.date : null;
  const cls = v => !has(v) ? '' : v>0 ? 'pos' : v<0 ? 'neg' : '';
  const lag = hit => hit && hit.r.date !== latestDate
    ? ` <span class="lag">· 資料日 ${fd(hit.r.date).slice(5)}</span>` : '';
  // Sum of f over the `n` sessions ending at index i, skipping gaps.
  const sumBack = (f, i, n) => {
    let s = 0, any = false;
    for(let j=Math.max(0, i-n+1); j<=i; j++){ const v = f(rows[j]); if(has(v)){ s += v; any = true; } }
    return any ? s : null;
  };
  // Their mean per session that has a figure, so a gap does not pull it down.
  const meanBack = (f, i, n) => {
    const s = sumBack(f, i, n);
    return s === null ? null : s / rows.slice(Math.max(0, i-n+1), i+1).filter(r => has(f(r))).length;
  };
  // The previous session's value, or null when it is missing (never diff across a gap).
  const prev = (hit, f) => {
    if(!hit || hit.i === 0) return null;
    const v = f(rows[hit.i-1]);
    return has(v) ? v : null;
  };
  const tile = (k, v, n, c='', extraCls='') =>
    `<div class="kpi${extraCls ? ' ' + extraCls : ''}">` +
    (k ? `<div class="k">${k}</div>` : '') +
    `<div class="v num ${c}">${v}</div><div class="n num">${n||''}</div></div>`;

  const desks = [
    ['外資', r=>r.foreignNetYi], ['投信', r=>r.trustNetYi], ['自營商', r=>r.dealerNetYi],
    ['三大法人合計', r=>{
      const vs = [r.foreignNetYi, r.trustNetYi, r.dealerNetYi].filter(has);
      return vs.length ? +vs.reduce((a,b)=>a+b,0).toFixed(2) : null;
    }]
  ];

  // Stocks whose own (estimated) maintenance ratio is under the call line,
  // from fetch_stocks.py: the [date, below, withRatio] of the newest session on
  // or before the tiles' day, and
  // the change from the session before, or null without the file.
  function marginCall(){
    const mc = window.MARGIN_CALL;
    const all = mc && Array.isArray(mc.days) ? mc.days : [];
    let k = all.length - 1;
    while(k >= 0 && all[k][0] > latestDate) k--;
    if(k < 0) return null;
    const [date, below, n] = all[k];
    const p = k > 0 ? all[k-1] : null;
    return { date, below, n, chg: p ? below - p[1] : null };
  }
  // A secondary figure in a tile's value, in brackets and muted.
  const paren = v => ` <span class="paren">(${v})</span>`;

  let liveQuotes = null;
  const liveFor = (q, staticDate) => {
    if(at !== newest || !q || !has(q.price)) return null;
    if(q.state === 'regular') return q;
    if(q.date && (!staticDate || q.date > staticDate)) return q;
    return null;
  };
  const liveBadge = q => q
    ? `<span class="live-bdg${q.state === 'regular' ? '' : ' closed'}">${q.state === 'regular' ? '盤中即時' : '今日'}${q.timeText ? ' ' + esc(q.timeText) : ''}</span>`
    : '';

  function renderTiles(){
    // ── 指數與量能
    const c = latest, pc = prev(c, r=>r.close);
    const chg = c && pc!==null ? c.v - pc : null;
    const chgPct = chg!==null ? chg / pc * 100 : null;
    const liveTaiex = liveFor(liveQuotes && liveQuotes.taiex, c && c.r.date);
    const dispClose = liveTaiex ? liveTaiex.price : (c ? c.v : null);
    const dispChg = liveTaiex ? liveTaiex.change : chg;
    const dispChgPct = liveTaiex ? liveTaiex.changePct : chgPct;
    const t = lastOf('turnoverYi');
    const avg5 = t && t.i >= 5 ? meanBack(r=>r.turnoverYi, t.i-1, 5) : null;
    let peak = -Infinity, peakAt = null;
    for(let i=0;i<=at;i++){ const r = rows[i];
      if(has(r.close) && r.close > peak){ peak = r.close; peakAt = r.date; } }
    const dd = c && peak > 0 ? (c.v - peak) / peak * 100 : null;
    const tp = lastOf('tpexClose'), ptp = prev(tp, r=>r.tpexClose);
    const tpChg = tp && ptp !== null ? tp.v - ptp : null;
    const tpChgPct = tpChg !== null && ptp ? tpChg / ptp * 100 : null;
    const liveTpex = liveFor(liveQuotes && liveQuotes.tpex, tp && tp.r.date);
    const dispTp = liveTpex ? liveTpex.price : (tp ? tp.v : null);
    const dispTpChg = liveTpex ? (has(liveTpex.change) ? liveTpex.change : null) : tpChg;
    const dispTpChgPct = liveTpex ? (has(liveTpex.changePct) ? liveTpex.changePct : null) : tpChgPct;
    const tpTurn = lastOf('tpexTurnoverYi');
    const tpTile = (tp || liveTpex) ? (() => {
      const tpRefDate = (liveTpex && liveTpex.date) || (tp && tp.r.date);
      const tpTurnLag = tpTurn && tpRefDate && tpTurn.r.date !== tpRefDate ? ` (${fd(tpTurn.r.date).slice(5)})` : '';
      const tpVal = nf(dispTp, 2) + (has(dispTpChg)
        ? `<span class="sub-chg ${cls(dispTpChg)}">${sgn(dispTpChg, 2)}${has(dispTpChgPct) ? ` (${sgn(dispTpChgPct, 2)}%)` : ''}</span>` : '');
      const tpSub = (tpTurn ? `成交 ${yi(tpTurn.v, 0)}${tpTurnLag} · ` : '') +
        `<a href="tpex.html">詳細 →</a>` + (liveTpex ? '' : lag(tp));
      return tile('櫃買指數' + liveBadge(liveTpex), tpVal, tpSub, '', 'kpi-tpex');
    })() : null;

    document.getElementById('t-index').innerHTML = [
      tile('加權指數' + liveBadge(liveTaiex), has(dispClose) ? nf(dispClose,2) : '—',
        dispChg===null ? '' : `<span class="${cls(dispChg)}">${sgn(dispChg,2)}（${sgn(dispChgPct,2)}%）</span>`),
      ...(tpTile ? [tpTile] : []),
      tile('成交金額', t ? yi(t.v,0) : '—',
        (avg5 ? `前 5 日均 ${nf(avg5,0)} 億 · <span class="${cls(t.v-avg5)}">${sgn((t.v/avg5-1)*100,1)}%</span>` : '') + lag(t)),
      tile('距收盤歷史高點', dd===null ? '—' : (dd===0 ? '創新高' : sgn(dd,2)+'%'),
        peakAt ? `${fd(peakAt)} · <a href="drawdown.html">修正波段 →</a>` : '', dd<0 ? 'neg' : dd===0 ? 'pos' : '')
    ].join('');

    // ── 三大法人
    document.getElementById('t-flow').innerHTML = desks.map(([label, f])=>{
      const h = lastOf(f);
      const s5 = h ? sumBack(f, h.i, 5) : null;
      const sub = (s5===null ? '' : `近 5 日 <span class="${cls(s5)}">${sgnYi(s5,0)}</span>`);
      return tile(label, h ? sgnYi(h.v,1) : '—', sub + lag(h), h ? cls(h.v) : '');
    }).join('');

    // ── 融資
    const m = lastOf('marginBalanceYi'), pm = prev(m, r=>r.marginBalanceYi);
    const mChg = m && pm!==null ? m.v - pm : null;
    const mx = lastOf('marginBalanceExEtfYi'), pmx = prev(mx, r=>r.marginBalanceExEtfYi);
    const mxChg = mx && pmx!==null ? mx.v - pmx : null;
    const ra = lastOf('marginRatio'), rx = lastOf('marginRatioExEtf');
    const sb = lastOf('shortBalanceLots');
    const tally = marginCall();
    // The tally is dated on its own when it is not the tiles' session.
    const mcLag = tally && tally.date !== latestDate
      ? ` <span class="lag">· 資料日 ${fd(tally.date).slice(5)}</span>` : '';
    const sbDateNote = sb && m && sb.r.date !== m.r.date ? ` (${fd(sb.r.date).slice(5)})` : '';
    const sbNote = sb ? ` · 融券 ${nf(sb.v,0)} 張` +
      (has(sb.r.shortChangeLots) ? ` (<span class="${cls(sb.r.shortChangeLots)}">${sgn(sb.r.shortChangeLots,0)}</span>)` : '') + sbDateNote : '';
    document.getElementById('t-margin').innerHTML = [
      tile('融資餘額（排除 ETF）',
        m ? yi(m.v,0) + (mx ? paren(nf(mx.v,0)) : '') : '—',
        (mChg===null ? '' : `較前日 <span class="${cls(mChg)}">${sgnYi(mChg,1)}</span>`) +
        (mxChg===null ? '' : paren(`<span class="${cls(mxChg)}">${sgn(mxChg,1)}</span>`)) + sbNote + lag(m), ''),
      tile('融資維持率',
        ra ? `${nf(ra.v,1)}%` : '—',
        (rx ? `排除 ETF ${nf(rx.v,1)}%` : '') + lag(ra),
        ra && ra.v < MARGIN_CALL ? 'neg' : ''),
      tile(`維持率低於 ${MARGIN_CALL}% 檔數`,
        tally ? nf(tally.below,0) + ` <span class="paren">/ ${nf(tally.n,0)}</span>` : '—',
        (tally && tally.chg!==null ? `較前日 <span class="${cls(tally.chg)}">${sgn(tally.chg,0)}</span>` : '') +
        mcLag, '')
    ].join('');

    // ── 期貨
    const fu = lastOf('foreignTxNetOI'), pf = prev(fu, r=>r.foreignTxNetOI);
    const fChg = fu && pf!==null ? fu.v - pf : null;
    // Twenty sessions back: about a month of repositioning.
    const back = fu && fu.i >= 20 && has(rows[fu.i-20].foreignTxNetOI) ? rows[fu.i-20] : null;
    const f20 = back ? fu.v - back.foreignTxNetOI : null;
    const tu = lastOf('trustTxNetOI'), du = lastOf('dealerTxNetOI');
    const futRefDate = fu ? fu.r.date : latestDate;
    const futDateTag = h => h && h.r.date !== futRefDate ? ` (${fd(h.r.date).slice(5)})` : '';
    const futLS = fu && has(fu.r.foreignTxLongOI) && has(fu.r.foreignTxShortOI)
      ? ` · 多 ${nf(fu.r.foreignTxLongOI,0)} / 空 ${nf(fu.r.foreignTxShortOI,0)}` : '';
    const futPeers = (tu || du)
      ? ` · 投信 ${tu ? `<span class="${cls(tu.v)}">${sgn(tu.v,0)}</span>${futDateTag(tu)}` : '—'} · 自營 ${du ? `<span class="${cls(du.v)}">${sgn(du.v,0)}</span>${futDateTag(du)}` : '—'}` : '';
    document.getElementById('t-fut').innerHTML = [
      tile('外資台指期淨未平倉', fu ? nf(fu.v,0)+' 口' : '—',
        (fChg===null ? '' : `較前日 <span class="${cls(fChg)}">${sgn(fChg,0)} 口</span>`) + futLS + lag(fu),
        fu ? cls(fu.v) : ''),
      tile('近 20 日增減', f20===null ? '—' : sgn(f20,0)+' 口',
        (back ? `自 ${fd(back.date)}` : '') + futPeers, cls(f20))
    ].join('');

    // ── 借券賣出與當沖（右側欄底部）
    const gCredit = document.getElementById('g-credit');
    const tCredit = document.getElementById('t-credit');
    const dt = lastOf('dayTradePct'), tpDt = lastOf('tpexDayTradePct');
    const sbl = lastOf('sblShortBalanceLots'), sblSell = lastOf('sblShortSellLots');
    if(gCredit && tCredit){
      if(dt || sbl){
        const crRef = (dt || sbl).r.date;
        const tpDtLag = tpDt && tpDt.r.date !== crRef ? ` · ${fd(tpDt.r.date).slice(5)}` : '';
        const sblLag = sbl && sbl.r.date !== crRef ? ` (${fd(sbl.r.date).slice(5)})` : '';
        const sblSellLag = sblSell && sblSell.r.date !== (sbl ? sbl.r.date : crRef) ? ` (${fd(sblSell.r.date).slice(5)})` : '';
        tCredit.innerHTML = tile('',
          `${dt ? `當沖 ${nf(dt.v,1)}%` : nf(sbl.v,0)+' 張'}${tpDt ? paren(`櫃買 ${nf(tpDt.v,1)}%${tpDtLag}`) : ''}`,
          `${sbl ? `借券餘額 ${nf(sbl.v,0)} 張${sblLag}` : ''}${sblSell ? ` · 當日賣出 ${nf(sblSell.v,0)} 張${sblSellLag}` : ''}${lag(dt || sbl)}`);
        gCredit.hidden = false;
      }else{
        gCredit.hidden = true;
        tCredit.innerHTML = '';
      }
    }

    // ── 注意處置預警（右側欄底部）
    const gDisp = document.getElementById('g-disposal');
    const tDisp = document.getElementById('t-disposal');
    if(gDisp && tDisp){
      let ds = window.SCREENER_FOCUS && window.SCREENER_FOCUS.disposalSummary;
      if(!ds){
        const sc = window.SCREENER;
        if(sc && Array.isArray(sc.cols) && Array.isArray(sc.rows)){
          const wIdx = sc.cols.indexOf('warnDispose');
          const dIdx = sc.cols.indexOf('punishDaysLeft');
          const fIdx = sc.cols.indexOf('fullDelivery');
          const hnpIdx = sc.cols.indexOf('hasNextPunish');
          if(wIdx >= 0 || dIdx >= 0 || fIdx >= 0){
            let warnN = 0, exitN = 0, fdN = 0;
            for(const row of sc.rows){
              if(wIdx >= 0 && row[wIdx] === 1) warnN++;
              if(dIdx >= 0 && has(row[dIdx]) && row[dIdx] >= 0 && row[dIdx] <= 3 && !(hnpIdx >= 0 && row[hnpIdx])) exitN++;
              if(fIdx >= 0 && row[fIdx] === 1) fdN++;
            }
            ds = { date: sc.date || null, warnN, exitN, fdN };
          }
        }
      }
      if(!ds && window.MARKET_PULSE && window.MARKET_PULSE.disposal){
        const dp = window.MARKET_PULSE.disposal;
        const warnN = Array.isArray(dp.warnTomorrow) ? dp.warnTomorrow.length : 0;
        const exitN = Array.isArray(dp.activePunish)
          ? dp.activePunish.filter(x => has(x.daysLeft) && x.daysLeft >= 0 && x.daysLeft <= 3 && !x.hasNextPunish).length : 0;
        const fdN = Array.isArray(dp.fullDelivery) ? dp.fullDelivery.length : 0;
        ds = { date: window.MARKET_PULSE.date || null, warnN, exitN, fdN };
      }
      if(ds && (!ds.date || !latestDate || ds.date <= latestDate)){
        tDisp.innerHTML = tile('',
          `<span class="v-badges"><span class="${ds.warnN ? 'status-bdg warn-dispose' : ''}">明日預警 ${nf(ds.warnN,0)}</span>` +
          `<span class="${ds.exitN ? 'status-bdg exit-soon' : ''}">即將出關 ${nf(ds.exitN,0)}</span></span>`,
          `全額交割 ${nf(ds.fdN,0)} 檔${ds.date ? ` · 資料日 ${fd(ds.date).slice(5)}` : ''}`);
        gDisp.hidden = false;
      }else{
        gDisp.hidden = true;
        tDisp.innerHTML = '';
      }
    }
  }

  // ── Full-market return distribution (optional, from data/market-pulse.js) ──
  let breadthChart = null;
  let liveBreadth = null;
  const liveBreadthFor = (live, staticDate) => {
    if(!live || !live.breadth || !Array.isArray(live.breadth.bins) || !live.breadth.bins.length) return null;
    if(!(Number(live.breadth.total) > 0)) return null;
    if(live.state === 'regular') return live;
    if(live.date && (!staticDate || live.date > staticDate)) return live;
    return null;
  };
  function currentBreadth(){
    const pulse = window.MARKET_PULSE;
    const staticDate = pulse && pulse.date || null;
    const live = liveBreadthFor(liveBreadth, staticDate);
    if(live) return { breadth: live.breadth, date: live.date || staticDate, live };
    if(pulse && pulse.breadth) return { breadth: pulse.breadth, date: staticDate, live: null };
    return null;
  }
  function drawBreadthChart(){
    const cur = currentBreadth();
    const b = cur && cur.breadth;
    const el = document.getElementById('breadth-chart');
    if(!b || !Array.isArray(b.bins) || !el || !window.echarts) return;
    if(!breadthChart) breadthChart = window.echarts.init(el, null, { renderer: 'canvas' });
    const C = window.TWF.COLORS;
    const narrow = isNarrow();
    const compact = narrow || (el.clientWidth > 0 && el.clientWidth < 480);
    // Current data has 9 bins (跌停, <-6%, …, >6%, 漲停). Older files split the
    // tails at ±9%, and the oldest also count limit moves inside those tails.
    const rawBins = b.bins.map(x => ({ label: String(x.label || ''), count: Number(x.count) || 0 }));
    const hasLimitBins = rawBins.some(x => x.label === '跌停' || x.label === '漲停');
    const limDn = hasLimitBins ? 0 : Math.max(0, Number(b.limitDown) || 0);
    const limUp = hasLimitBins ? 0 : Math.max(0, Number(b.limitUp) || 0);
    const TAILS = { '<-9%': '<-6%', '-9~-6%': '<-6%', '6~9%': '>6%', '>9%': '>6%' };
    const merged = new Map();
    for(const x of rawBins){
      const label = TAILS[x.label] || x.label;
      const limit = x.label === '<-9%' ? limDn : x.label === '>9%' ? limUp : 0;
      merged.set(label, (merged.get(label) || 0) + Math.max(0, x.count - limit));
    }
    const bins = [...merged].map(([label, count]) => ({ label, count }));
    if(!hasLimitBins){
      bins.unshift({ label: '跌停', count: limDn });
      bins.push({ label: '漲停', count: limUp });
    }
    const labels = bins.map(x => x.label);
    const data = bins.map(x => {
      const lbl = x.label;
      const isDn = lbl === '跌停' || lbl.startsWith('-') || lbl.startsWith('<');
      const color = isDn ? C.down : lbl === '0%' ? C.ink3 : C.up;
      return { value: x.count, itemStyle: { color } };
    });
    breadthChart.setOption({
      backgroundColor: 'transparent',
      animation: false,
      textStyle: { fontFamily: CHART_FONT },
      grid: { left: compact ? 44 : 52, right: 16, top: 24, bottom: compact ? 46 : 32 },
      xAxis: {
        type: 'category', data: labels,
        axisLine: { lineStyle: { color: C.line } }, axisTick: { show: false },
        axisLabel: { color: C.ink2, fontSize: compact ? 11 : 12, interval: 0, rotate: compact ? 30 : 0 }
      },
      yAxis: {
        type: 'value', splitNumber: 4,
        axisLine: { show: false }, axisTick: { show: false },
        splitLine: { lineStyle: { color: C.line2 } },
        axisLabel: { color: C.ink3, fontSize: narrow ? 11 : 12 }
      },
      tooltip: chartTooltip({
        trigger: 'item',
        formatter: p => `${esc(p.name)}：<b>${nf(p.value, 0)}</b> 檔`
      }),
      series: [{
        type: 'bar', data, barMaxWidth: 44,
        label: { show: true, position: 'top', color: C.ink2, fontSize: narrow ? 11 : 12, formatter: '{c}' }
      }]
    }, { notMerge: true });
    breadthChart.resize();
  }

  function renderBreadthSection(){
    const wrap = document.getElementById('breadth-wrap');
    const cur = currentBreadth();
    const b = cur && cur.breadth;
    if(!wrap || !b){
      if(wrap) wrap.hidden = true;
      return;
    }
    wrap.hidden = false;
    const noteEl = document.getElementById('breadth-note');
    if(noteEl){
      const baseNote = cur.date
        ? `資料日 ${fd(cur.date)} · 普通股（不含 ETF）`
        : (cur.live ? '普通股（不含 ETF）' : '');
      noteEl.innerHTML = esc(baseNote) + liveBadge(cur.live);
    }
    document.getElementById('breadth-kpis').innerHTML = [
      tile('統計家數', has(b.total) ? nf(b.total, 0) + ' 檔' : '—',
        `平盤 ${has(b.flat) ? nf(b.flat, 0) : '—'} 檔`),
      tile('上漲家數', has(b.up) ? nf(b.up, 0) + ' 檔' : '—',
        has(b.limitUp) ? `漲停 ${nf(b.limitUp, 0)} 檔` : '', 'pos'),
      tile('下跌家數', has(b.down) ? nf(b.down, 0) + ' 檔' : '—',
        has(b.limitDown) ? `跌停 ${nf(b.limitDown, 0)} 檔` : '', 'neg'),
      tile('漲跌幅中位數', has(b.medianPct) ? sgn(b.medianPct, 2) + '%' : '—',
        '全市場等權分布', has(b.medianPct) ? cls(b.medianPct) : '')
    ].join('');
    const splitCard = (title, s) => {
      if(!s) return '';
      return `<div class="split-card"><h3>${esc(title)}</h3><div class="split-stats">` +
        `<span><b>總家數</b>${has(s.total) ? nf(s.total, 0) : '—'}</span>` +
        `<span class="pos"><b>漲</b>${has(s.up) ? nf(s.up, 0) : '—'}（漲停 ${has(s.limitUp) ? nf(s.limitUp, 0) : '—'}）</span>` +
        `<span class="neg"><b>跌</b>${has(s.down) ? nf(s.down, 0) : '—'}（跌停 ${has(s.limitDown) ? nf(s.limitDown, 0) : '—'}）</span>` +
        `<span><b>平</b>${has(s.flat) ? nf(s.flat, 0) : '—'}</span>` +
        `<span><b>中位數</b><span class="${cls(s.medianPct)}">${has(s.medianPct) ? sgn(s.medianPct, 2) + '%' : '—'}</span></span>` +
        `</div></div>`;
    };
    document.getElementById('breadth-split').innerHTML =
      splitCard('上市普通股（TWSE）', b.twse) + splitCard('上櫃普通股（TPEx）', b.tpex);
    drawBreadthChart();
  }

  const [dPick, dPrev, dNext, dLatest] = ['d-pick', 'd-prev', 'd-next', 'd-latest'].map(id => document.getElementById(id));
  dPick.min = rows[0].date; dPick.max = rows[newest].date;
  const initQDate = stockDateFromLocation();
  if(initQDate){
    let i = newest;
    while(i > 0 && rows[i].date > initQDate) i--;
    setAt(i);
  }
  function renderMeta(){
    document.getElementById('meta').textContent =
      `${fd(latestDate)} 收盤` +
      (META.generatedAt ? ` · ${updatedAt(META.generatedAt)}` : '');
    dPick.value = rows[at].date;
    dPrev.disabled = at === 0;
    dNext.disabled = dLatest.disabled = at === newest;
  }
  renderMeta();

  // Daily chip highlights (stocks only, no ETFs): picked at deploy time
  // (data/focus.js), or here from the optional data/screener.js.
  function renderFocus(){
    const F = window.SCREENER_FOCUS || window.ScreenerFocus.pick(window.SCREENER);
    const box = document.getElementById('focus');
    if(!box || !F) return;
    document.getElementById('focus-breadth').textContent =
      `${fd(F.date)} 上市櫃股票 · 上漲 ${nf(F.up)} · 下跌 ${nf(F.down)} · 平盤 ${nf(F.flat)} 檔`;
    const lists = [
      { title:'外資買超金額', href:'screener.html#f-buy-amt',  top:F.lists.fBuy },
      { title:'外資賣超金額', href:'screener.html#f-sell-amt', top:F.lists.fSell },
      { title:'投信買超金額', href:'screener.html#t-buy-amt',  top:F.lists.tBuy },
      { title:'投信賣超金額', href:'screener.html#t-sell-amt', top:F.lists.tSell }
    ];
    document.getElementById('focus-grid').innerHTML = lists.map(l => {
      const body = l.top.length ? l.top.map(r =>
        `<a class="focus-row" href="${stockUrl(r.code)}">` +
        `<span class="code">${esc(r.code)}</span><span class="nm">${esc(r.name)}</span>` +
        `<span class="chg ${cls(r.chgPct)}">${has(r.chgPct) ? sgn(r.chgPct, 1) + '%' : ''}</span>` +
        `<span class="amt ${cls(r.amt)}">${sgn(r.amt, 1)} 億</span></a>`).join('')
        : '<div class="muted" style="font-size:12px;padding:4px">—</div>';
      return `<div class="focus-card"><h3><span>${l.title}</span><a href="${l.href}">更多 →</a></h3>` +
        `<div class="focus-list">${body}</div></div>`;
    }).join('');
    box.hidden = false;
  }

  function renderDataDates(){
    const el = document.getElementById('data-dates');
    if(!el) return;
    const latestDateOf = key => {
      for(let i = N - 1; i >= 0; i--) if(has(rows[i][key])) return rows[i].date;
      return null;
    };
    const parts = [];
    const add = (label, d, gen) => {
      if(!d) return;
      parts.push(`${label} ${fd(d)}` + (gen ? `（${updatedAt(gen)}）` : ''));
    };
    add('大盤收盤', latestDateOf('close'), META.generatedAt);
    add('三大法人', latestDateOf('foreignNetYi'));
    add('台指期', latestDateOf('foreignTxNetOI'));
    add('融資融券', latestDateOf('marginBalanceYi'));
    add('櫃買指數', latestDateOf('tpexClose'));
    add('當沖／借券', latestDateOf('dayTradePct') || latestDateOf('sblShortBalanceLots'));
    const mcDays = window.MARGIN_CALL && Array.isArray(window.MARGIN_CALL.days) ? window.MARGIN_CALL.days : [];
    if(mcDays.length) add('維持率<130%', mcDays[mcDays.length - 1][0]);
    const pulse = window.MARKET_PULSE;
    if(pulse && pulse.date) add('漲跌分布', pulse.date, pulse.generatedAt);
    const F = window.SCREENER_FOCUS || window.ScreenerFocus.pick(window.SCREENER);
    if(F && F.date) add('籌碼焦點', F.date);
    el.innerHTML = parts.length ? `<strong>目前資料抓取日</strong>：${parts.join(' · ')}` : '';
    el.hidden = !parts.length;
  }

  // Reveal before the chart initialises: ECharts measures its container once,
  // and a hidden one measures 0x0.
  document.getElementById('app').hidden = false;
  renderTiles();
  renderBreadthSection();
  renderFocus();
  renderDataDates();

  // Picking a session (date box, its buttons, or a click on the chart) reads
  // the tiles as of that day.
  let mc = null;                 // the chart, once ECharts is there (whenCharts)
  function syncLiveChart(){
    if(!mc || !liveQuotes || !liveQuotes.taiex) return;
    const q = liveQuotes.taiex;
    if(!has(q.price) || !q.date) return;
    if(q.state !== 'regular' && !(staticCloseDate && q.date > staticCloseDate)) return;
    mc.updateLiveBar({
      date: q.date,
      open: q.open,
      high: q.high,
      low: q.low,
      close: q.price,
      state: q.state
    });
  }
  function syncUrlDate(){
    if(location.protocol === 'file:') return;
    try {
      const u = new URL(location.href);
      if(at === newest) u.searchParams.delete('date');
      else u.searchParams.set('date', rows[at].date);
      history.replaceState(null, '', u.pathname + u.search + u.hash);
    } catch {}
  }
  function show(i){
    setAt(i);
    renderMeta();
    syncUrlDate();
    renderTiles();
    if(mc) mc.mark(at === newest ? null : at);
  }
  // From the header the chart follows; a click on it leaves the view alone.
  const go = i => { show(i); if(mc) mc.reveal(at); };
  dPick.addEventListener('change', ()=>{
    if(!dPick.value) return renderMeta();
    // A day without trading snaps back to the session on or before it.
    let i = newest;
    while(i > 0 && rows[i].date > dPick.value) i--;
    go(i);
  });
  dPrev.addEventListener('click', ()=>go(Math.max(0, at-1)));
  dNext.addEventListener('click', ()=>go(Math.min(newest, at+1)));
  dLatest.addEventListener('click', ()=>go(newest));
  window.TWF.staleNote(rows[rows.length-1].date);

  // Quick range buttons: dynamic 3-preset list per K-line period
  // (D: 3M/6M/1Y default 3M; W: 1Y/3Y/5Y default 1Y; M: 3Y/5Y/全部 default 5Y).
  // Clears pressed state when the user drags/zooms manually or sets 起始日.
  const RANGE_PRESETS = {
    D: [{ v: 3, label: '3M' }, { v: 6, label: '6M' }, { v: 12, label: '1Y' }],
    W: [{ v: 12, label: '1Y' }, { v: 36, label: '3Y' }, { v: 60, label: '5Y' }],
    M: [{ v: 36, label: '3Y' }, { v: 60, label: '5Y' }, { v: 0, label: '全部' }]
  };
  let months = 3;
  const rangeSeg = document.getElementById('seg-range');
  const setRangeBtn = m => rangeSeg.querySelectorAll('button').forEach(b =>
    b.setAttribute('aria-pressed', String(m !== null && +b.dataset.v === m)));
  function renderRangeBtns(p, active){
    const list = RANGE_PRESETS[p] || RANGE_PRESETS.D;
    rangeSeg.innerHTML = list.map(o =>
      `<button data-v="${o.v}" aria-pressed="${active !== null && o.v === active}">${o.label}</button>`).join('');
  }
  const setMonths = () => mc.setView(months > 0 ? mc.latest(months) : null);
  segHandler('seg-range', v => { months = +v; if(mc) setMonths(); }, () => { if(mc) mc.render(); });
  renderRangeBtns('D', months);

  window.TWF.whenCharts(()=>{
    mc = window.MarketChart.create({
      el: document.getElementById('chart'), rows, futures: true, ma: true, periods: true,
      onPeriodChange: (p, defaultMonths) => {
        months = defaultMonths;
        renderRangeBtns(p, months);
      },
      onPick: i => {
        show(Math.min(newest, i));
        // Bring the tiles back into view only when they have scrolled off.
        const g = document.querySelector('.groups'), q = document.querySelector('.quote');
        if(g.getBoundingClientRect().bottom < 0) q.scrollIntoView(window.TWF.scrollOpts());
      }
    });
    mc.chart.on('dataZoom', () => setRangeBtn(null));
    setMonths();
    mc.render();
    if(at !== newest){ mc.mark(at); mc.reveal(at); }
    syncLiveChart();
    drawBreadthChart();
    requestAnimationFrame(()=>{ mc.chart.resize(); if(breadthChart) breadthChart.resize(); });
  });
  window.addEventListener('resize', () => { if(breadthChart) breadthChart.resize(); });

  window.TWF.initTheme(document.getElementById('btn-theme'), ()=>{
    renderTiles();
    if(mc) mc.render();
    drawBreadthChart();
    if(window.USMarket) window.USMarket.redraw();
  });

  // Taipei is UTC+8 year-round (no DST).
  function twClock(nowMs = Date.now()){
    const d = new Date(nowMs + 8 * 3600000);
    const day = d.getUTCDay();
    const mins = d.getUTCHours() * 60 + d.getUTCMinutes();
    const msInDay = ((d.getUTCHours() * 60 + d.getUTCMinutes()) * 60 + d.getUTCSeconds()) * 1000 + d.getUTCMilliseconds();
    return { day, mins, msInDay, date: d.toISOString().slice(0, 10) };
  }
  function isTwMarketHours(nowMs = Date.now()){
    const { day, mins } = twClock(nowMs);
    return day >= 1 && day <= 5 && mins >= 9 * 60 && mins <= 13 * 60 + 35;
  }
  function msUntilTwOpen(nowMs = Date.now()){
    const { day, mins, msInDay } = twClock(nowMs);
    if(day < 1 || day > 5 || mins >= 9 * 60) return null;
    return Math.max(1000, (9 * 60 * 60 + 2) * 1000 - msInDay);
  }
  const todayTpe = (nowMs = Date.now()) => twClock(nowMs).date;

  // Live price-only polling for TAIEX & TPEx during Taiwan market hours.
  (function initLiveIndexQuotes(){
    if(location.protocol === 'file:' || typeof fetch !== 'function') return;
    let timer = null;
    let inFlight = false;
    let lastFailed = false;
    const clearTimer = () => { if(timer){ clearTimeout(timer); timer = null; } };
    const anyLive = () => !!(liveQuotes &&
      ((liveQuotes.taiex && liveQuotes.taiex.state === 'regular') ||
       (liveQuotes.tpex && liveQuotes.tpex.state === 'regular')));
    const needsOpenCheck = () => !liveQuotes || [liveQuotes.taiex, liveQuotes.tpex].some(q =>
      !q || (q.state === 'closed' && (!q.date || q.date < todayTpe())));
    const schedule = () => {
      clearTimer();
      if(document.hidden) return;
      if(anyLive()){
        timer = setTimeout(poll, 15000);
        return;
      }
      if(needsOpenCheck() && lastFailed && isTwMarketHours()){
        timer = setTimeout(poll, 30000);
        return;
      }
      const untilOpen = msUntilTwOpen();
      if(untilOpen !== null) timer = setTimeout(poll, untilOpen);
    };
    const poll = () => {
      if(inFlight || document.hidden) return;
      inFlight = true;
      let retryableErr = false;
      fetch('/api/tw-quote?type=index', { cache: 'no-store' })
        .then(r => {
          if(r.ok) return r.json();
          if(r.status >= 500 || r.status === 429) retryableErr = true;
          return null;
        })
        .then(data => {
          if(data && (data.taiex || data.tpex)){
            liveQuotes = { taiex: data.taiex || null, tpex: data.tpex || null };
            if(at === newest) renderTiles();
            syncLiveChart();
          }
        })
        .catch(() => { retryableErr = true; })
        .finally(() => { inFlight = false; lastFailed = retryableErr; schedule(); });
    };
    document.addEventListener('visibilitychange', () => {
      if(document.hidden) clearTimer();
      else if(anyLive() || (isTwMarketHours() && needsOpenCheck())) poll();
      else schedule();
    });
    poll();
  })();

  // 1-minute live full-market breadth polling during Taiwan market hours.
  (function initLiveBreadth(){
    if(location.protocol === 'file:' || typeof fetch !== 'function') return;
    let timer = null;
    let inFlight = false;
    let lastFailed = false;
    const clearTimer = () => { if(timer){ clearTimeout(timer); timer = null; } };
    const isLive = () => !!(liveBreadth && liveBreadth.state === 'regular');
    const needsOpenCheck = () => !liveBreadth ||
      (liveBreadth.state === 'closed' && (!liveBreadth.date || liveBreadth.date < todayTpe()));
    const schedule = () => {
      clearTimer();
      if(document.hidden) return;
      if(isLive()){
        timer = setTimeout(poll, 60000);
        return;
      }
      if(needsOpenCheck() && lastFailed && isTwMarketHours()){
        timer = setTimeout(poll, 30000);
        return;
      }
      const untilOpen = msUntilTwOpen();
      if(untilOpen !== null) timer = setTimeout(poll, untilOpen);
    };
    const poll = () => {
      if(inFlight || document.hidden) return;
      inFlight = true;
      let retryableErr = false;
      fetch('/api/tw-quote?type=breadth', { cache: 'no-store' })
        .then(r => {
          if(r.ok) return r.json();
          if(r.status >= 500 || r.status === 429) retryableErr = true;
          return null;
        })
        .then(data => {
          if(data && data.breadth && Array.isArray(data.breadth.bins) && data.breadth.bins.length && Number(data.breadth.total) > 0){
            liveBreadth = data;
            renderBreadthSection();
          }
        })
        .catch(() => { retryableErr = true; })
        .finally(() => { inFlight = false; lastFailed = retryableErr; schedule(); });
    };
    document.addEventListener('visibilitychange', () => {
      if(document.hidden) clearTimer();
      else if(isLive() || (isTwMarketHours() && needsOpenCheck())) poll();
      else schedule();
    });
    poll();
  })();
})();
