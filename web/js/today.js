/**
 * 大盤今日 (index.html): the latest session's tiles above the shared market chart.
 *
 * Plain script, no module system: the page opens straight from file:// and
 * (for the market pages) from the single-file bundle.
 */
(function(){
  "use strict";
  const { has, nf, sgn, yi, sgnYi, fd, updatedAt, esc, segHandler } = window.TWF;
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
  const tile = (k, v, n, c='') =>
    `<div class="kpi"><div class="k">${k}</div>` +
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

  function renderTiles(){
    // ── 指數與量能
    const c = latest, pc = prev(c, r=>r.close);
    const chg = c && pc!==null ? c.v - pc : null;
    const chgPct = chg!==null ? chg / pc * 100 : null;
    const t = lastOf('turnoverYi');
    const avg5 = t && t.i >= 5 ? meanBack(r=>r.turnoverYi, t.i-1, 5) : null;
    let peak = -Infinity, peakAt = null;
    for(let i=0;i<=at;i++){ const r = rows[i];
      if(has(r.close) && r.close > peak){ peak = r.close; peakAt = r.date; } }
    const dd = c && peak > 0 ? (c.v - peak) / peak * 100 : null;
    document.getElementById('t-index').innerHTML = [
      tile('加權指數', c ? nf(c.v,2) : '—',
        chg===null ? '' : `<span class="${cls(chg)}">${sgn(chg,2)}（${sgn(chgPct,2)}%）</span>`),
      // Red above the previous close, green below it, as quote screens do
      ...[['開盤','open'],['最高','high'],['最低','low']].map(([label, k])=>{
        const v = c ? c.r[k] : null;
        return tile(label, has(v) ? nf(v,2) : '—', '', has(v) && pc!==null ? cls(v-pc) : '');
      }),
      tile('成交金額', t ? yi(t.v,0) : '—',
        (avg5 ? `前 5 日均 ${nf(avg5,0)} 億 · <span class="${cls(t.v-avg5)}">${sgn((t.v/avg5-1)*100,1)}%</span>` : '') + lag(t)),
      tile('距收盤歷史高點', dd===null ? '—' : (dd===0 ? '創新高' : sgn(dd,2)+'%'),
        peakAt ? `${fd(peakAt)} · <a href="drawdown.html">修正波段 →</a>` : '', dd<0 ? 'neg' : dd===0 ? 'pos' : '')
    ].join('');

    // ── 三大法人
    document.getElementById('t-flow').innerHTML = desks.map(([label, f])=>{
      const h = lastOf(f);
      const s5 = h ? sumBack(f, h.i, 5) : null;
      let sub = (s5===null ? '' : `近 5 日 <span class="${cls(s5)}">${sgnYi(s5,0)}</span>`);
      if(label === '自營商' && h && (has(h.r.dealerPropNetYi) || has(h.r.dealerHedgeNetYi))){
        const dp = h.r.dealerPropNetYi, dh = h.r.dealerHedgeNetYi;
        sub += (sub ? ' · ' : '') +
          `自行 <span class="${cls(dp)}">${sgnYi(dp,1)}</span> / 避險 <span class="${cls(dh)}">${sgnYi(dh,1)}</span>`;
      }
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
        (rx ? `排除 ETF ${nf(rx.v,1)}% · ` : '') + `追繳線 ${MARGIN_CALL}%` + lag(ra),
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

    // ── 市場脈動摘要（TPEx / 廣度 / 借券當沖 / 處置預警）
    const pulseEl = document.getElementById('t-pulse');
    if(pulseEl){
      const pulseCards = [];
      const tp = lastOf('tpexClose'), ptp = prev(tp, r=>r.tpexClose);
      const tpChg = tp && ptp !== null ? tp.v - ptp : null;
      const tpChgPct = tpChg !== null && ptp ? tpChg / ptp * 100 : null;
      const tpTurn = lastOf('tpexTurnoverYi');
      if(tp){
        const tpTurnLag = tpTurn && tpTurn.r.date !== tp.r.date ? ` (${fd(tpTurn.r.date).slice(5)})` : '';
        pulseCards.push(
          `<a class="pulse-item" href="market.html#tpex">` +
          `<div class="k"><span>櫃買指數 · TPEx</span><span>詳細 →</span></div>` +
          `<div class="v ${cls(tpChg)}">${nf(tp.v,2)}${tpChg !== null ? ` <span style="font-size:13px">${sgn(tpChg,2)} (${sgn(tpChgPct,2)}%)</span>` : ''}</div>` +
          `<div class="n">${tpTurn ? `成交 ${yi(tpTurn.v,0)}${tpTurnLag}` : ''}${lag(tp)}</div></a>`);
      }
      const br = lastOf(r => has(r.advancing) ? r : null);
      if(br){
        const r = br.r;
        pulseCards.push(
          `<a class="pulse-item" href="market.html#breadth">` +
          `<div class="k"><span>上市櫃漲跌廣度</span><span>分布 →</span></div>` +
          `<div class="v"><span class="pos">漲 ${nf(r.advancing,0)}</span> / <span class="neg">跌 ${nf(r.declining,0)}</span></div>` +
          `<div class="n">平 ${nf(r.flat,0)} · 漲停 ${nf(r.limitUp,0)} / 跌停 ${nf(r.limitDown,0)} · 中位數 <span class="${cls(r.medianChgPct)}">${sgn(r.medianChgPct,2)}%</span>${lag(br)}</div></a>`);
      }
      const dt = lastOf('dayTradePct'), tpDt = lastOf('tpexDayTradePct');
      const sbl = lastOf('sblShortBalanceLots'), sblSell = lastOf('sblShortSellLots');
      if(dt || sbl){
        const crRef = (dt || sbl).r.date;
        const tpDtLag = tpDt && tpDt.r.date !== crRef ? ` · ${fd(tpDt.r.date).slice(5)}` : '';
        const sblLag = sbl && sbl.r.date !== crRef ? ` (${fd(sbl.r.date).slice(5)})` : '';
        const sblSellLag = sblSell && sblSell.r.date !== (sbl ? sbl.r.date : crRef) ? ` (${fd(sblSell.r.date).slice(5)})` : '';
        pulseCards.push(
          `<a class="pulse-item" href="market.html#credit">` +
          `<div class="k"><span>借券賣出與當沖</span><span>信用明細 →</span></div>` +
          `<div class="v">${dt ? `當沖 ${nf(dt.v,1)}%` : nf(sbl.v,0)+' 張'}${tpDt ? ` <span style="font-size:13px;color:var(--ink-3)">(櫃買 ${nf(tpDt.v,1)}%${tpDtLag})</span>` : ''}</div>` +
          `<div class="n">${sbl ? `借券餘額 ${nf(sbl.v,0)} 張${sblLag}` : ''}${sblSell ? ` · 當日賣出 ${nf(sblSell.v,0)} 張${sblSellLag}` : ''}${lag(dt || sbl)}</div></a>`);
      }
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
      if(ds && (!ds.date || !latestDate || ds.date <= latestDate)){
        pulseCards.push(
          `<a class="pulse-item" href="market.html#disposal">` +
          `<div class="k"><span>注意處置預警</span><span>名單 →</span></div>` +
          `<div class="v" style="display:flex;flex-wrap:wrap;align-items:center;gap:6px">` +
          `<span class="${ds.warnN ? 'status-bdg warn-dispose' : ''}">明日預警 ${nf(ds.warnN,0)}</span>` +
          `<span class="${ds.exitN ? 'status-bdg exit-soon' : ''}">即將出關 ${nf(ds.exitN,0)}</span></div>` +
          `<div class="n">全額交割 ${nf(ds.fdN,0)} 檔${ds.date ? ` · 資料日 ${fd(ds.date).slice(5)}` : ''}</div></a>`);
      }
      pulseEl.hidden = pulseCards.length === 0;
      pulseEl.innerHTML = pulseCards.join('');
    }
  }

  const [dPick, dPrev, dNext, dLatest] = ['d-pick', 'd-prev', 'd-next', 'd-latest'].map(id => document.getElementById(id));
  dPick.min = rows[0].date; dPick.max = rows[newest].date;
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
        `<a class="focus-row" href="stock.html#${encodeURIComponent(r.code)}">` +
        `<span class="code">${esc(r.code)}</span><span class="nm">${esc(r.name)}</span>` +
        `<span class="chg ${cls(r.chgPct)}">${has(r.chgPct) ? sgn(r.chgPct, 1) + '%' : ''}</span>` +
        `<span class="amt ${cls(r.amt)}">${sgn(r.amt, 1)} 億</span></a>`).join('')
        : '<div class="muted" style="font-size:12px;padding:4px">—</div>';
      return `<div class="focus-card"><h3><span>${l.title}</span><a href="${l.href}">更多 →</a></h3>` +
        `<div class="focus-list">${body}</div></div>`;
    }).join('');
    box.hidden = false;
  }

  // Reveal before the chart initialises: ECharts measures its container once,
  // and a hidden one measures 0x0.
  document.getElementById('app').hidden = false;
  renderTiles();
  renderFocus();

  // Picking a session (date box, its buttons, or a click on the chart) reads
  // the tiles as of that day.
  let mc = null;                 // the chart, once ECharts is there (whenCharts)
  function show(i){
    setAt(i);
    renderMeta();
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

  // Quick range buttons: keep pressed state in sync with initial view and clear
  // when the user picks a custom window by dragging or via the start-date box.
  // Opens on the last six months: recent enough to read the day's bars,
  // long enough to see the trend they sit in. A phone gets three, so the
  // candles stay wide enough to read; a sideways swipe pans back from there.
  let months = window.TWF.isNarrow() ? 3 : 6;
  const setRangeBtn = m => document.querySelectorAll('#seg-range button').forEach(b =>
    b.setAttribute('aria-pressed', String(m !== null && +b.dataset.v === m)));
  const setMonths = () => mc.setView(months > 0 ? mc.latest(months) : null);
  segHandler('seg-range', v => { months = +v; if(mc) setMonths(); }, () => { if(mc) mc.render(); });
  setRangeBtn(months);

  window.TWF.whenCharts(()=>{
    mc = window.MarketChart.create({
      el: document.getElementById('chart'), rows, futures: true, ma: true, periods: true,
      onPick: i => {
        show(i);
        // Bring the tiles back into view only when they have scrolled off.
        const g = document.querySelector('.groups'), q = document.querySelector('.quote');
        if(g.getBoundingClientRect().bottom < 0) q.scrollIntoView(window.TWF.scrollOpts());
      }
    });
    mc.chart.on('dataZoom', () => setRangeBtn(null));
    setMonths();
    mc.render();
    requestAnimationFrame(()=>mc.chart.resize());
  });

  window.TWF.initTheme(document.getElementById('btn-theme'), ()=>{
    renderTiles();
    if(mc) mc.render();
    if(window.USMarket) window.USMarket.redraw();
  });
})();
