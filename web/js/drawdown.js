/**
 * 修正波段 (drawdown.html): correction episodes, their table and the shared market chart.
 *
 * Plain script, no module system: the page opens straight from file:// and
 * (for the market pages) from the single-file bundle.
 */
(function(){
  "use strict";
  const { alpha, COLORS, nf, sgn, sgnYi, fd, updatedAt, isNarrow, segHandler } = window.TWF;
  const MARGIN_CALL = window.MarketChart.MARGIN_CALL;

  // ── Data loading ──────────────────────────────────────────
  const rows = window.TAIEX_DATA;
  const META = window.TAIEX_META || {};
  if(!Array.isArray(rows) || !rows.length){ window.TWF.showNoData(); return; }
  const dates = rows.map(r=>r.date);
  const N     = rows.length;

  // An episode's lowest maintenance ratio, red once it is under the call line
  const ratioLow = e => e.marginRatioLow===null||e.marginRatioLow===undefined ? '—'
    : `<span class="${e.marginRatioLow<MARGIN_CALL?'neg':''}">${nf(e.marginRatioLow,1)}%</span>`;
  // Correction detection lives in detect.js so the browser and verify.js run
  // the exact same code path. It reads the margin view the chart is showing.
  const detect = (threshold, mode) =>
    window.TaiexDetect.detectEpisodes(mc.mrows(), threshold, mode, {tol: recoverTol});

  // ── State ─────────────────────────────────────────────────
  let threshold = 0.07, mode = 'close';
  // Recovery tolerance: coming within this much of the prior peak counts as
  // reclaiming it. Lets two crashes that share a peak separate.
  let recoverTol = 0;
  let episodes = [], selected = -1;
  let sortKey = null, sortAsc = false;

  // ── Charts ────────────────────────────────────────────────
  // Reveal the app BEFORE init. ECharts measures its container once, at init,
  // and a hidden element measures 0x0 — it would silently fall back to a 100px
  // default and cram all the sessions into the left edge. setOption never
  // re-measures; only resize() does.
  document.getElementById('app').hidden = false;

  // The shared market chart, with this page's correction bands on it.
  const mc = window.MarketChart.create({
    el: document.getElementById('chart'), rows,
    bands: () => ({episodes, selected}),
    afterRender: renderEpisodeNav,
    // Excluding ETFs changes the episodes' margin metrics, but not which
    // episodes exist (those come from prices), so the selection and zoom stay.
    onEtf: ()=>{ episodes = detect(threshold, mode);
      renderKpis(); renderContext(); mc.render(); renderOverlay(); renderTable(); }
  });
  const chart = mc.chart;
  const etfTag = mc.etfTag;

  // ── Episode stepper + summary ─────────────────────────────
  // The table sits above the chart, so comparing episodes used to mean scrolling
  // back up for every click. The stepper walks the episodes in time order from
  // the chart itself, and the summary bar restates the table row's numbers next
  // to the panels they describe.
  function renderEpisodeNav(){
    const e = episodes[selected];
    document.getElementById('ep-label').textContent = e
      ? `#${selected+1} / ${episodes.length} · ${fd(e.peakDate)}`
      : `共 ${episodes.length} 波`;
    document.getElementById('ep-prev').disabled = !episodes.length || selected === 0;
    document.getElementById('ep-next').disabled = !episodes.length || selected === episodes.length-1;
    document.getElementById('ep-clear').hidden = !e;

    const box = document.getElementById('ep-sum');
    box.hidden = !e;
    if(!e){ box.innerHTML = ''; return; }
    const cls = v => v===null||v===undefined ? '' : v>=0 ? 'pos' : 'neg';
    const item = (k, v, c='') => `<span><b>${k}</b><span class="${c}">${v}</span></span>`;
    const pct = (v,d) => v===null||v===undefined ? '—' : sgn(v,d)+'%';
    box.innerHTML = [
      item('高點 → 谷底', `${fd(e.peakDate)} → ${fd(e.troughDate)}`),
      item('跌幅', e.drawdownPct.toFixed(2)+'%', 'neg'),
      item('下跌', nf(e.declineDays,0)+' 日'),
      item('收復', e.recoveryDays===null ? '進行中' : nf(e.recoveryDays,0)+' 日'),
      item('量能變化', pct(e.turnoverChgPct,1), cls(e.turnoverChgPct)),
      item('外資累計', sgnYi(e.foreignSumYi,0), cls(e.foreignSumYi)),
      item('融資變化', e.marginChgYi===null||e.marginChgYi===undefined ? '—'
        : `${sgnYi(e.marginChgYi,0)} (${pct(e.marginChgPct,1)})`, cls(e.marginChgYi)),
      item('融資殺盤幅度', e.killRatio===null||e.killRatio===undefined ? '—' : nf(e.killRatio,2)),
      item('維持率低點', ratioLow(e))
    ].join('');
  }

  // ── Episode overlay ───────────────────────────────────────
  // Every episode rebased to 100 at its own peak (or trough), x = trading days
  // from that anchor. This is the only view that answers "is this one tracking
  // 2022 or 2024?" — the main chart can only show one window at a time.
  //
  // Colour encodes CLASS, not identity: one muted ink for every recovered
  // episode, one accent for the open one, one for whatever the table has
  // selected. Twelve categorical hues would be unreadable and unvalidatable;
  // identity comes from the hover tooltip instead.
  const overlay = echarts.init(document.getElementById('overlay'), null, {renderer:'canvas'});
  let ovAlign = 'peak';

  function ovPath(e){
    // Peak-aligned runs peak -> recovery (or the end of the data). Trough-aligned
    // starts 30 sessions before the low so the approach into it is visible.
    const from = ovAlign === 'peak' ? e.peakIdx : Math.max(0, e.troughIdx - 30);
    const to   = e.recoverIdx === null ? N - 1 : e.recoverIdx;
    const anchor = ovAlign === 'peak' ? e.peakIdx : e.troughIdx;
    const base = rows[anchor].close;
    if(base === null || base === undefined) return [];
    const out = [];
    for(let i = from; i <= to; i++){
      const c = rows[i].close;
      if(c === null || c === undefined) continue;
      out.push([i - anchor, +(c / base * 100).toFixed(2)]);
    }
    return out;
  }

  function renderOverlay(){
    const narrow = isNarrow();
    const cur = episodes.find(e => e.status === 'ongoing');
    const series = episodes.map((e,i) => {
      const on   = i === selected;
      const live = e === cur;
      // Draw order: context first, the two highlighted classes on top.
      const z = on ? 3 : live ? 2 : 1;
      const color = on ? COLORS.turnover : live ? COLORS.cum : COLORS.ink4;
      return {
        name: `#${i+1} ${fd(e.peakDate)}`,
        type: 'line', data: ovPath(e), showSymbol: false,
        z, zlevel: 0, silent: false,
        // Without this ECharts only fires events on symbols, and these lines
        // have none — clicks on the line itself would never arrive.
        triggerLineEvent: true, cursor: 'pointer',
        lineStyle: {width: on || live ? 2 : 1, color, opacity: on || live ? 1 : .5},
        emphasis: {focus: 'series', lineStyle: {width: 2.5, opacity: 1}},
        // A drawdown episode is a fall; 跌幅 in the label keeps the reader
        // anchored to the same number the table reports.
        tooltip: {}
      };
    });
    overlay.setOption({
      backgroundColor: 'transparent', animation: false,
      textStyle: {fontFamily: 'Inter, "Noto Sans TC", "PingFang TC", "Microsoft JhengHei", system-ui, sans-serif'},
      grid: {left: narrow ? 44 : 62, right: narrow ? 12 : 26, top: 16, bottom: 34},
      xAxis: {
        type: 'value', name: ovAlign === 'peak' ? '距高點交易日' : '距谷底交易日',
        nameLocation: 'middle', nameGap: 20,
        nameTextStyle: {color: COLORS.ink3, fontSize: narrow ? 10 : 11},
        axisLine: {lineStyle: {color: COLORS.line}}, axisTick: {show: false},
        splitLine: {show: false},
        axisLabel: {color: COLORS.ink3, fontSize: narrow ? 9 : 11}
      },
      yAxis: {
        type: 'value', scale: true,
        axisLine: {show: false}, axisTick: {show: false},
        splitLine: {lineStyle: {color: COLORS.line2}},
        axisLabel: {color: COLORS.ink3, fontSize: narrow ? 9 : 11}
      },
      // Anchor line at 100: above it the episode has recovered its start level.
      graphic: [],
      tooltip: {
        trigger: 'item', confine: true,
        backgroundColor: alpha(COLORS.surface,.97), borderColor: COLORS.line, borderWidth: 1,
        textStyle: {color: COLORS.ink, fontSize: narrow ? 11 : 12.5},
        extraCssText: 'border-radius:8px',
        formatter: p => {
          const e = episodes[+p.seriesName.slice(1) - 1];
          if(!e) return '';
          return `<div style="font-weight:600;margin-bottom:4px">${p.seriesName}</div>` +
            `<div style="color:${COLORS.ink3}">${fd(e.peakDate)} → ${fd(e.troughDate)}` +
            `${e.status === 'ongoing' ? '（進行中）' : ''}</div>` +
            `<div>第 ${p.data[0]} 個交易日 · 指數為起點的 ${nf(p.data[1],1)}%</div>` +
            `<div style="color:${COLORS.ink3}">整段跌幅 ${e.drawdownPct.toFixed(2)}%</div>`;
        }
      },
      series: series.concat([{
        type: 'line', data: [], markLine: {
          silent: true, symbol: 'none', data: [{yAxis: 100}],
          lineStyle: {color: COLORS.ink4, width: 1, type: 'dashed'},
          label: {show: true, formatter: '起點', position: 'insideEndTop',
                  color: COLORS.ink3, fontSize: 10}
        }
      }])
    }, {notMerge: true});
  }

  // ── KPI cards ─────────────────────────────────────────────
  function renderKpis(){
    // A tolerance close ends an episode (so the next decline is
    // tracked separately) without the price actually reclaiming the old high -
    // status alone can't tell them apart from a genuine recovery. "Recovered"
    // for stats purposes means endReason 'newhigh': price >= the prior peak.
    const done = episodes.filter(e=>e.endReason==='newhigh');
    const avg = (a,f)=> a.length ? a.reduce((s,x)=>s+f(x),0)/a.length : null;

    // Current drawdown: distance from the all-time peak on the selected price basis
    const HI = i => mode==='intraday' ? rows[i].high : rows[i].close;
    let peak=-Infinity, peakAt=null;
    for(let i=0;i<N;i++){ const h=HI(i); if(h!==null&&h>peak){peak=h;peakAt=dates[i];} }
    const lastClose = (()=>{ for(let i=N-1;i>=0;i--) if(rows[i].close!==null) return rows[i].close; return null; })();
    const curDD = (peak>0 && lastClose!==null) ? (lastClose-peak)/peak*100 : null;
    // TWSE publishes per-stock margin hours after the close, so the newest
    // session can lack a ratio; show the latest one that exists, dated.
    const lastRatio = [...mc.mrows()].reverse().find(r=>r.marginRatio!==null&&r.marginRatio!==undefined);

    const cards = [
      ['總修正次數', episodes.length, `門檻 ${(threshold*100).toFixed(0)}% · ${mode==='intraday'?'盤中高低':'收盤價'}`],
      ['平均跌幅', avg(episodes,e=>e.drawdownPct), '峰 → 谷', '%', 2],
      ['平均下跌天數', avg(episodes,e=>e.declineDays), '交易日', '', 0],
      ['平均收復天數', avg(done,e=>e.recoveryDays), done.length?`${done.length} 波已收復`:'尚無已收復波段', '', 0],
      ['目前回檔幅度', curDD, peakAt?`距 ${fd(peakAt)} 高點`:'', '%', 2],
      ['融資維持率'+etfTag(), lastRatio ? nf(lastRatio.marginRatio,1)+'%' : null,
        lastRatio ? `${fd(lastRatio.date)} · 追繳線 ${MARGIN_CALL}%` : '尚無資料']
    ];
    document.getElementById('kpis').innerHTML = cards.map(([k,v,n,unit,d])=>{
      const isPct = unit==='%';
      const cls = isPct && v!==null ? (v<0?'neg':'pos') : '';
      const txt = v===null ? '—' : typeof v==='string' ? v : (typeof v==='number' && d!==undefined
        ? (isPct? sgn(v,d) : nf(v,d)) + (unit||'') : nf(v,0));
      return `<div class="kpi"><div class="k">${k}</div>
        <div class="v num ${cls}">${txt}</div><div class="n">${n||''}</div></div>`;
    }).join('');
  }

  // ── Current-episode context ───────────────────────────────
  // "Is this one bad?" is the question the KPI row cannot answer: -16% means
  // nothing without knowing that four past corrections went deeper. Each metric
  // gets a strip showing every episode's value, with the open one marked, plus
  // its rank. The ongoing figures are still accruing — a 27-day-old decline has
  // not finished being 27 days long — so the caption says so rather than letting
  // the comparison read as like-for-like.
  const CTX = [
    {k:'drawdownPct',    t:'跌幅',       fmt:v=>sgn(v,2)+'%',  sup:'深', low:true},
    {k:'declineDays',    t:'下跌天數',   fmt:v=>nf(v,0)+' 日', sup:'長', low:false},
    {k:'foreignSumYi',   t:'外資買賣超', fmt:v=>sgnYi(v,0),    sup:'多', low:true},
    {k:'marginChgPct',   t:'融資變化',   fmt:v=>sgn(v,1)+'%',  sup:'深', low:true},
    {k:'killRatio',      t:'融資殺盤幅度', fmt:v=>nf(v,2),     sup:'高', low:false},
    {k:'marginRatioLow', t:'維持率低點', fmt:v=>nf(v,1)+'%',   sup:'低', low:true}
  ];

  function renderContext(){
    const box = document.getElementById('ctx');
    const cur = episodes.find(e=>e.status==='ongoing');
    if(!cur){ box.hidden = true; box.innerHTML = ''; return; }
    box.hidden = false;

    const rowsHtml = CTX.map(c=>{
      const vals = episodes.map(e=>e[c.k]).filter(v=>v!==null && v!==undefined);
      const v = cur[c.k];
      if(v===null || v===undefined || vals.length < 2){
        return `<div class="ctx-row"><div class="ctx-k">${c.t}</div>
          <div class="ctx-strip"></div><div class="ctx-v num">—</div>
          <div class="ctx-r">資料不足</div></div>`;
      }
      const lo = Math.min(...vals), hi = Math.max(...vals);
      const pos = x => hi===lo ? 50 : (x-lo)/(hi-lo)*100;
      // rank 1 = most extreme in the direction the label names
      const rank = vals.filter(x=> c.low ? x < v : x > v).length + 1;
      const dots = episodes.map(e=>{
        const x = e[c.k];
        if(x===null || x===undefined) return '';
        const on = e===cur;
        return `<i class="ctx-dot${on?' on':''}" style="left:${pos(x).toFixed(1)}%"${
          on ? '' : ` title="${fd(e.peakDate)}"`}></i>`;
      }).join('');
      return `<div class="ctx-row">
        <div class="ctx-k">${c.t}</div>
        <div class="ctx-strip">${dots}</div>
        <div class="ctx-v num">${c.fmt(v)}</div>
        <div class="ctx-r">第 ${rank} ${c.sup} / 共 ${vals.length} 波</div>
      </div>`;
    }).join('');

    box.innerHTML = `<div class="ctx-head">
        <h2>目前波段定位</h2>
        <span class="ctx-sub">自 ${fd(cur.peakDate)} 高點起算 · 數值仍在累積中</span>
      </div>${rowsHtml}`;
  }

  // ── Table ─────────────────────────────────────────────────
  const COLS = [
    {k:'idx',   t:'#',            f:(e,i)=>i+1, txt:false},
    {k:'peakDate', t:'期間',      f:e=>`${fd(e.peakDate)} – ${fd(e.troughDate)}`, txt:true},
    {k:'peakVal',  t:'高點',      f:e=>nf(e.peakVal,2)},
    {k:'troughVal',t:'低點',      f:e=>nf(e.troughVal,2)},
    {k:'drawdownPct', t:'跌幅', f:e=>`<span class="neg">${e.drawdownPct.toFixed(2)}%</span>`},
    {k:'declineDays', t:'下跌天數',  f:e=>nf(e.declineDays,0)},
    {k:'recoveryDays',t:'收復天數', f:e=> e.recoveryDays===null
        ? '<span class="tag">進行中</span>'
        // A tolerance exit ends the episode just BELOW the prior peak, so the
        // count is days-to-tolerance, not days-to-new-high. Label it rather than
        // let the two be read as the same thing.
        : nf(e.recoveryDays,0) + (
            e.endReason==='tolerance' ? ' <span class="tag alt">容差</span>' : '')},
    {k:'avgTurnoverYi', t:'區間日均量',  f:e=>nf(e.avgTurnoverYi,0)},
    {k:'turnoverChgPct',t:'量能變化', f:e=> e.turnoverChgPct===null?'—'
        : `<span class="${e.turnoverChgPct>=0?'pos':'neg'}">${sgn(e.turnoverChgPct,1)}%</span>`},
    {k:'foreignSumYi',  t:'外資累計買賣超',   f:e=> e.foreignSumYi===null?'—'
        : `<span class="${e.foreignSumYi>=0?'pos':'neg'}">${sgn(e.foreignSumYi,0)}</span>`},
    {k:'marginChgYi',   t:'融資餘額變化', f:e=> e.marginChgYi===null?'—'
        : `<span class="${e.marginChgYi>=0?'pos':'neg'}">${sgn(e.marginChgYi,0)} (${sgn(e.marginChgPct,1)}%)</span>`},
    {k:'marginRatioLow', t:'維持率低點', f:e=>ratioLow(e)},
    {k:'fwd1mPct', t:'谷底後1個月', f:e=>fwdCell(e.fwd1mPct)},
    {k:'fwd3mPct', t:'谷底後3個月', f:e=>fwdCell(e.fwd3mPct)},
    {k:'fwd1yPct', t:'谷底後1年',   f:e=>fwdCell(e.fwd1yPct)},
    {k:'killRatio',     t:'融資殺盤幅度', f:e=>{
        if(e.killRatio===null) return '—';
        // Single-hue sequential scale (not a rainbow); the number itself is always
        // shown, so color never carries the meaning on its own.
        const t = Math.max(0, Math.min(1,(e.killRatio-0.4)/1.8));
        const a = (0.06 + t*0.46).toFixed(2);
        const strong = e.killRatio>=1.5;
        return `<span class="ratio num" style="background:${alpha(COLORS.turnover,a)};${strong?`box-shadow:inset 0 0 0 1px ${alpha(COLORS.turnover,.7)}`:''}">${e.killRatio.toFixed(2)}</span>`;
      }}
  ];

  // Forward return from the trough. Null means the series does not reach that far
  // yet — shown as 未滿 rather than a blank, so "no data yet" is not mistaken for
  // "no move".
  const fwdCell = v => v===null || v===undefined
    ? '<span class="pending">未滿</span>'
    : `<span class="${v>=0?'pos':'neg'}">${sgn(v,1)}%</span>`;

  function sortedEpisodes(){
    const list = episodes.map((e,i)=>({e, i}));
    if(sortKey){
      list.sort((a,b)=>{
        let x=a.e[sortKey], y=b.e[sortKey];
        if(sortKey==='idx'){ x=a.i; y=b.i; }
        if(x===null||x===undefined) return 1;      // nulls always sort last
        if(y===null||y===undefined) return -1;
        if(typeof x==='string') return sortAsc ? x.localeCompare(y) : y.localeCompare(x);
        return sortAsc ? x-y : y-x;
      });
    }
    return list;
  }

  function renderTable(){
    document.getElementById('thead').innerHTML = COLS.map(c=>{
      const on = sortKey===c.k;
      return `<th role="columnheader" scope="col" data-k="${c.k}" ` +
        `aria-sort="${on ? (sortAsc?'ascending':'descending') : 'none'}" ` +
        `class="${c.txt?'txt':''} ${on?'sorted '+(sortAsc?'asc':''):''}">` +
        `<button type="button">${c.t}</button></th>`;
    }).join('');

    document.getElementById('tbody').innerHTML = sortedEpisodes().map(({e,i})=>
      `<tr data-i="${i}" role="row" tabindex="0" aria-selected="${i===selected}">` +
      COLS.map(c=>`<td role="gridcell" class="${c.txt?'txt':'num'}" data-label="${c.t}">${c.f(e,i)}</td>`).join('') +
      `</tr>`
    ).join('');

    syncSortUI();
  }

  // renderTable() replaces the header and row nodes wholesale, so anything that
  // re-renders in response to a keypress has to put focus back deliberately —
  // otherwise a keyboard user is silently dumped at the top of the document.
  function refocus(sel){
    const el = document.querySelector(sel);
    if(el) el.focus();
  }

  // ── Interaction ───────────────────────────────────────────
  function select(i){
    selected = (selected===i) ? -1 : i;
    if(selected>=0){
      // Zoom to the episode plus 40 trading days either side, so the run-up into
      // the peak and the shape of the recovery are both visible.
      const e = episodes[selected], pad = 40;
      const end = e.recoverIdx===null ? N-1 : e.recoverIdx;
      mc.setView({s: Math.max(0, e.peakIdx - pad), e: Math.min(N-1, end + pad)});
    }else{
      mc.setView(null);
    }
    // Order matters: render() rebuilds with notMerge:true and re-applies the
    // view itself. Dispatching a zoom before this call would be discarded.
    mc.render(); renderOverlay(); renderTable();
  }

  // Selecting from the table or the overlay zooms the chart, so bring the chart
  // panel to the top of the window — otherwise the zoom happens off-screen.
  // Skipped when the panel's top is already in view, so stepping through
  // episodes from the chart itself never jolts the page.
  const chartPanel = document.getElementById('chart').closest('.panel');
  function revealChart(){
    if(selected < 0) return;
    const top = chartPanel.getBoundingClientRect().top;
    if(top < 0 || top > window.innerHeight * 0.25)
      chartPanel.scrollIntoView(window.TWF.scrollOpts({block: 'start'}));
  }

  // Clicking a path in the overlay selects the same episode as its table row.
  overlay.on('click', p=>{
    if(p.componentType !== 'series' || p.seriesIndex >= episodes.length) return;
    select(p.seriesIndex);
    revealChart();
    // Focus follows the selection to its row, without scrolling away from the
    // chart, so the arrow keys carry on from the episode just picked.
    const tr = document.querySelector(`#tbody tr[data-i="${selected}"]`);
    if(tr) tr.focus({preventScroll: true});
  });

  document.getElementById('tbody').addEventListener('click', ev=>{
    const tr = ev.target.closest('tr'); if(!tr) return;
    select(+tr.dataset.i);
    revealChart();
  });

  const step = d => {
    if(!episodes.length) return;
    const i = selected < 0 ? (d > 0 ? 0 : episodes.length-1) : selected + d;
    if(i >= 0 && i < episodes.length && i !== selected) select(i);
  };
  document.getElementById('ep-prev').addEventListener('click', ()=>step(-1));
  document.getElementById('ep-next').addEventListener('click', ()=>step(1));
  document.getElementById('ep-clear').addEventListener('click', ()=>{
    if(selected >= 0) select(selected);
    document.getElementById('ep-next').focus();   // the clicked button just hid
  });

  // Keyboard equivalent of the row click, plus arrow-key movement between rows
  // so the grid can be worked without a pointer.
  document.getElementById('tbody').addEventListener('keydown', ev=>{
    const tr = ev.target.closest('tr'); if(!tr) return;
    const i = +tr.dataset.i;
    if(ev.key === 'Enter' || ev.key === ' '){
      ev.preventDefault();                     // Space would scroll the page
      select(i);
      revealChart();
      const tr = document.querySelector(`#tbody tr[data-i="${i}"]`);
      if(tr) tr.focus({preventScroll: true});   // keep the chart in view
      return;
    }
    const step = ev.key === 'ArrowDown' ? 1 : ev.key === 'ArrowUp' ? -1 : 0;
    if(step){
      ev.preventDefault();
      const next = step > 0 ? tr.nextElementSibling : tr.previousElementSibling;
      if(next) next.focus();
    }else if(ev.key === 'Home' || ev.key === 'End'){
      ev.preventDefault();
      const all = document.querySelectorAll('#tbody tr');
      (ev.key === 'Home' ? all[0] : all[all.length-1]).focus();
    }
  });

  // Mobile sort control. The sticky headers are hidden in card view, so sorting
  // needs its own affordance; it shares sortKey/sortAsc with the header clicks
  // so the two can never disagree.
  const sortField = document.getElementById('sort-field');
  const sortDir   = document.getElementById('sort-dir');
  sortField.innerHTML = '<option value="">預設（時間順序）</option>' +
    COLS.filter(c=>c.k!=='idx').map(c=>`<option value="${c.k}">${c.t}</option>`).join('');
  function syncSortUI(){
    sortField.value = sortKey || '';
    sortDir.textContent = sortAsc ? '▲ 由小到大' : '▼ 由大到小';
    sortDir.disabled = !sortKey;
  }
  sortField.addEventListener('change', ()=>{
    sortKey = sortField.value || null;
    renderTable();
  });
  sortDir.addEventListener('click', ()=>{
    if(!sortKey) return;
    sortAsc = !sortAsc;
    renderTable();
  });

  // One handler covers both mouse and keyboard: the header control is a real
  // button, so Enter/Space arrive here as clicks.
  document.getElementById('thead').addEventListener('click', ev=>{
    const th = ev.target.closest('th'); if(!th) return;
    const k = th.dataset.k;
    if(sortKey===k) sortAsc = !sortAsc; else { sortKey=k; sortAsc=false; }
    renderTable();
    refocus(`#thead th[data-k="${k}"] button`);
  });

  const ctrlFold = document.getElementById('ctrl-fold');
  const btnCtrlToggle = document.getElementById('btn-ctrl-toggle');
  const ctrlSummary = document.getElementById('ctrl-summary');
  function updateCtrlSummary(){
    if(!ctrlSummary) return;
    const t = `${(threshold * 100).toFixed(0)}%`;
    const m = mode === 'intraday' ? '盤中高低' : '收盤價';
    const r = recoverTol === 0 ? '嚴格' : `容差 ${(recoverTol * 100).toFixed(0)}%`;
    ctrlSummary.textContent = `${t} · ${m} · ${r}`;
  }
  if(btnCtrlToggle && ctrlFold){
    btnCtrlToggle.addEventListener('click', ()=>{
      const open = ctrlFold.classList.toggle('open');
      btnCtrlToggle.setAttribute('aria-expanded', String(open));
    });
  }

  segHandler('seg-threshold', v=>{ threshold = parseFloat(v); }, recompute);
  segHandler('seg-mode',      v=>{ mode = v; }, recompute);
  segHandler('seg-tol',       v=>{ recoverTol = parseFloat(v); }, recompute);
  segHandler('seg-ov',        v=>{ ovAlign = v; }, renderOverlay);

  // ── CSV export ────────────────────────────────────────────
  document.getElementById('btn-csv').addEventListener('click', ()=>{
    const head = ['#','起日','訖日','高點','低點','跌幅%','下跌天數','收復天數',
      '區間日均量(億)','量能變化%','外資累計買賣超(億)','融資起點(億)','融資低點(億)',
      '融資變化(億)','融資變化%','谷底後1個月%','谷底後3個月%','谷底後1年%',
      '融資殺盤幅度','維持率低點%','維持率低點日','狀態'];
    const esc = v => (v===null||v===undefined) ? '' :
      (/[",\n]/.test(String(v)) ? '"'+String(v).replace(/"/g,'""')+'"' : String(v));
    const body = sortedEpisodes().map(({e,i})=>[
      i+1, e.peakDate, e.troughDate,
      e.peakVal?.toFixed(2), e.troughVal?.toFixed(2), e.drawdownPct.toFixed(2),
      e.declineDays, e.recoveryDays===null?'進行中':e.recoveryDays,
      e.avgTurnoverYi?.toFixed(0), e.turnoverChgPct?.toFixed(1),
      e.foreignSumYi?.toFixed(0), e.marginStartYi?.toFixed(0), e.marginTroughYi?.toFixed(0),
      e.marginChgYi?.toFixed(0), e.marginChgPct?.toFixed(1),
      e.fwd1mPct?.toFixed(1), e.fwd3mPct?.toFixed(1), e.fwd1yPct?.toFixed(1),
      e.killRatio?.toFixed(2), e.marginRatioLow?.toFixed(2), e.marginRatioLowDate,
      e.status==='ongoing' ? '進行中'
        : e.endReason==='tolerance' ? '容差收盤'
        : '創新高'
    ].map(esc).join(','));

    const blob = new Blob(['﻿'+[head.join(','),...body].join('\n')],
      {type:'text/csv;charset=utf-8'});
    const a = document.createElement('a');
    const url = URL.createObjectURL(blob);
    a.href = url;
    a.download = `taiex-corrections-${(threshold*100).toFixed(0)}pct-${mode}.csv`;
    a.click();
    // Revoking in the same tick races the download in Firefox — the URL can be
    // dead before the browser has read the blob. Yield first.
    setTimeout(()=>URL.revokeObjectURL(url), 0);
  });

  // ── Recompute ─────────────────────────────────────────────
  function recompute(){
    episodes = detect(threshold, mode);
    // The episode list itself just changed, so the old selection index no longer
    // refers to the same wave. Drop the zoom and the cumulative rebase with it:
    // keeping a window anchored to an episode that no longer exists leaves the
    // user in an unexplained 100-session view with no highlighted row to explain
    // it, and the flow panel still rebased to that vanished episode's start.
    // Back to the opening view instead.
    selected = -1;
    mc.setView(mc.latest(12));
    updateCtrlSummary();
    renderKpis(); renderContext(); mc.render(); renderOverlay(); renderTable();
  }

  document.getElementById('meta').textContent =
    `${fd(dates[N-1])} 收盤` + (META.generatedAt ? ` · ${updatedAt(META.generatedAt)}` : '');
  const datesEl = document.getElementById('data-dates');
  if(datesEl){
    const lastKey = k => {
      for(let i = N - 1; i >= 0; i--) if(window.TWF.has(rows[i][k])) return rows[i].date;
      return null;
    };
    const parts = [
      ['加權指數', lastKey('close')],
      ['三大法人', lastKey('foreignNetYi')],
      ['融資餘額', lastKey('marginBalanceYi')]
    ].filter(([, d]) => d).map(([lbl, d]) => `${lbl} ${fd(d)}`);
    const tail = META.generatedAt ? `（${updatedAt(META.generatedAt)}）` : '';
    datesEl.innerHTML = parts.length ? `<strong>目前資料抓取日</strong>：${parts.join(' · ')}${tail}` : '';
    datesEl.hidden = !parts.length;
  }

  recompute();

  // ── Theme ─────────────────────────────────────────────────
  // Redraw in place: selection, zoom and sort all survive a theme change.
  window.TWF.staleNote(dates[N-1]);
  window.TWF.initTheme(document.getElementById('btn-theme'), ()=>{
    renderKpis(); renderContext(); mc.render(); renderOverlay(); renderTable();
  });

  // Re-measure once after first paint: the table can introduce a scrollbar, and
  // a late webfont can shift metrics, both of which change the container width.
  requestAnimationFrame(()=>{ chart.resize(); overlay.resize(); });

  // The chart handles its own resizes; the overlay re-renders only when the
  // mobile breakpoint is crossed (its gutters and fonts change there).
  let wasNarrow = isNarrow(), rzTimer = null;
  window.addEventListener('resize', ()=>{
    clearTimeout(rzTimer);
    rzTimer = setTimeout(()=>{
      const now = isNarrow();
      if(now !== wasNarrow){ wasNarrow = now; renderOverlay(); }
      else overlay.resize();
    }, 150);
  });
})();
