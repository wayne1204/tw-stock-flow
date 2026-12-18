/**
 * 個股籌碼 (stock.html): one stock's K chart, chip panels, broker tables, backtest panel and the account / 自選 UI.
 *
 * Plain script, no module system: the page opens straight from file:// and
 * (for the market pages) from the single-file bundle.
 */
(function(){
  "use strict";

  // Palette (refilled on a theme change; renderers read COLORS at draw time)
  // and formatting come from js/common.js.
  const { COLORS, alpha, has, nf, sgn, pct, cls, fd, esc, isNarrow,
          segHandler: seg, initTheme, staleNote, touchPan } = window.TWF;
  const colorOf = v => !has(v) ? COLORS.ink2 : v>=0 ? COLORS.up : COLORS.down;
  const gap = v => has(v) ? v : '-';          // '-' renders as a gap in ECharts
  const sumOf = vs => { const xs = vs.filter(has); return xs.length ? xs.reduce((a,b)=>a+b,0) : null; };

  const showError = html => {
    const e = document.getElementById('error');
    e.hidden = false; e.innerHTML = html;
    document.getElementById('app').hidden = true;
    document.getElementById('meta').textContent = '';
  };

  const LIST = window.STOCK_LIST;
  if(!Array.isArray(LIST) || !LIST.length){
    showError('<strong>找不到個股資料。</strong><br>請在 <code>stocks.txt</code> 加入股票代號，' +
      '執行 <code>python3 pipeline/fetch_stocks.py</code> 產生 <code>data/stocks/</code> 後重新整理本頁。');
    return;
  }

  // ── State ─────────────────────────────────────────────────
  let S = null;                 // the stock in view
  let sel = 0;                  // index of the session being viewed
  let range = 126, period = '1';
  // Which 法人 series the flow panel draws. Independent toggles; at least one
  // stays on.
  const instOn = {foreign:true, trust:true, dealer:true, total:true};
  const INST = {foreign:'外資', trust:'投信', dealer:'自營商', total:'合計'};
  const DEFAULT_CODE = '2330';

  // ── Units ─────────────────────────────────────────────────
  // 法人 and 主力 net buying arrive in lots, which says little across stocks
  // of different size and price. Same three readings as 籌碼排行: lots, NT$
  // (lots × that day's close, in 億) or a share of the 20 sessions' average
  // volume before that day. Volume, margin and the broker tables stay in lots.
  let unit = 'lots';
  const UNITS = {
    lots: { of: v => v,                                     d: 0, tail: '',  name: '張' },
    amt:  { of: (v, i) => S.px[i] ? v * S.px[i] / 1e5 : null,  d: 2, tail: '',  name: '億' },
    vol:  { of: (v, i) => S.avgVol[i] ? v / S.avgVol[i] * 100 : null, d: 1, tail: '%', name: '佔均量 %' }
  };
  const conv = (v, i) => has(v) ? UNITS[unit].of(v, i) : null;
  const fsgn = v => has(v) ? sgn(v, UNITS[unit].d) + UNITS[unit].tail : '—';

  // ── Stock search ──────────────────────────────────────────
  // Every built stock is searchable by code or name: type it and press Enter.
  const q = document.getElementById('q'), qMsg = document.getElementById('q-msg');
  const label = s => `${s.code} ${s.name||''}`.trim();
  const mkt = s => s.exchange === 'TPEx' ? '上櫃' : '上市';
  const chips = document.getElementById('chips');
  chips.addEventListener('click', e=>{
    const b = e.target.closest('button'); if(!b) return;
    if(e.target.closest('.rm')) return saveCurCodes(curCodes().filter(c=>c!==b.dataset.code));
    if(b === dropped.b && performance.now() - dropped.at < 400) return;   // the drop, not a pick
    pickStock(b.dataset.code);
  });
  // "2330", "2330 台積電", "台積電", "台積" all resolve; codes win over names.
  function resolve(text){
    const t = text.trim().toUpperCase();
    if(!t) return null;
    const first = t.split(/\s+/)[0];
    return LIST.find(s=>s.code===first)
      || LIST.find(s=>(s.name||'').toUpperCase()===t)
      || LIST.find(s=>s.code.startsWith(first))
      || LIST.find(s=>(s.name||'').toUpperCase().includes(t))
      || null;
  }
  // Only an explicit pick goes into the URL, so a plain visit always opens on
  // the default stock rather than whichever one was last looked at.
  function pickStock(code){
    qMsg.textContent = '';
    history.replaceState(null, '', '#'+code);
    show(code);
  }
  function submitSearch(){
    const hit = resolve(q.value);
    if(hit){ pickStock(hit.code); q.blur(); }
    else if(q.value.trim()) qMsg.textContent = `找不到「${q.value.trim()}」（上市櫃股票與 ETF）`;
  }
  q.addEventListener('change', submitSearch);
  q.addEventListener('keydown', e=>{ if(e.key==='Enter'){ e.preventDefault(); submitSearch(); } });
  q.addEventListener('focus', ()=>q.select());
  q.addEventListener('input', ()=>{ qMsg.textContent = ''; });

  // Each stock is its own <script>, injected on demand: works over file://,
  // where fetch() of a local JSON file is blocked.
  function loadStock(code){
    window.STOCK_DATA = window.STOCK_DATA || {};
    if(window.STOCK_DATA[code]) return Promise.resolve(window.STOCK_DATA[code]);
    return new Promise((resolve, reject)=>{
      const s = document.createElement('script');
      s.src = `data/stocks/${encodeURIComponent(code)}.js`;
      s.onload = () => window.STOCK_DATA[code] ? resolve(window.STOCK_DATA[code]) : reject();
      s.onerror = reject;
      document.head.appendChild(s);
    });
  }

  // A tracked stock's per-day broker tables live in their own file (they are
  // most of its bytes), fetched after the page has drawn. Resolves either way:
  // without them the 分點 panel just says the day has no table.
  function loadBrokers(stock){
    if(stock.brokerDaily || !stock.hasBrokerDaily) return Promise.resolve();
    const code = stock.code;
    return new Promise(resolve=>{
      const done = () => { stock.brokerDaily = (window.STOCK_BROKERS || {})[code] || {}; resolve(); };
      const s = document.createElement('script');
      s.src = `data/stocks/brokers/${encodeURIComponent(code)}.js`;
      s.onload = done; s.onerror = done;
      document.head.appendChild(s);
    });
  }

  // ── Derived series ────────────────────────────────────────
  // Split-adjusted rows (see backtest.js): the K chart has no cliff at a
  // split, and each rescaled row keeps the traded figures in `raw`.
  const restore = StockBacktest.restore;
  function derive(s){
    const rows = restore(s);
    const dates = rows.map(r=>r.date);
    const ma = n => rows.map((_,i)=>{
      if(i < n-1) return '-';
      const xs = rows.slice(i-n+1, i+1).map(r=>r.close);
      return xs.every(has) ? +(xs.reduce((a,b)=>a+b,0)/n).toFixed(2) : '-';
    });
    // Weekly shareholder rows land on the last session on or before their
    // data date (TDCC dates a week by its last business day, which is a
    // trading day except across a market holiday).
    const weekAt = new Array(rows.length).fill(null);
    let j = 0;
    for(const h of s.holders || []){
      if(h.date < dates[0] || h.date > dates[dates.length-1]) continue;
      while(j+1 < dates.length && dates[j+1] <= h.date) j++;
      weekAt[j] = h;
    }
    // Flows are the lots actually traded, so they convert at the traded
    // price and against the traded volume, not the split-adjusted ones.
    // Average volume: the 20 sessions before, at least 10 of them known,
    // as pipeline/screener.py computes avgVol20.
    const raw = rows.map(r => r.raw || r);
    const px = raw.map(r => has(r.close) && r.close > 0 ? r.close : null);
    const avgVol = raw.map((_,i) => {
      const xs = raw.slice(Math.max(0, i-20), i).map(r=>r.volume).filter(has);
      const v = xs.length >= 10 ? xs.reduce((a,b)=>a+b,0) / xs.length : 0;
      return v > 0 ? v : null;
    });
    return { rows, dates, weekAt, px, avgVol, ma5:ma(5), ma20:ma(20), ma60:ma(60), ma240:ma(240),
      ohlc: rows.map(r => [r.open,r.close,r.low,r.high].every(has) ? [r.open,r.close,r.low,r.high] : '-'),
      instTotal: rows.map(r => sumOf([r.foreign, r.trust, r.dealer])) };
  }

  const MARGIN_CALL = 130;          // a position below this gets a margin call

  // ── KPI cards ─────────────────────────────────────────────
  function renderKpis(){
    // Everything on the cards is "as of" the selected session.
    const R = S.rows.slice(0, sel+1), n = R.length, last = R[n-1], prev = R[n-2] || {};
    const lastN = (k, d) => sumOf(R.slice(-d).map(r=>r[k]));
    const chg = has(last.close) && has(prev.close) ? last.close - prev.close : null;
    const pct = has(chg) && prev.close ? chg/prev.close*100 : null;
    const H = (S.stock.holders||[]).filter(h => h.date <= last.date), h1 = H[H.length-1], h0 = H[H.length-2];
    const hd = (k) => h1 && h0 && has(h1[k]) && has(h0[k]) ? h1[k]-h0[k] : null;
    // Main force runs a day behind the TWSE data on some evenings; quote the
    // latest day it actually has (up to the selected one) rather than a blank.
    const mfRow = [...R].reverse().find(r=>has(r.mainForce));
    const mfIdx = mfRow ? R.indexOf(mfRow) : -1;
    const mf5 = mfIdx >= 0 ? sumOf(R.slice(Math.max(0,mfIdx-4), mfIdx+1).map(r=>r.mainForce)) : null;

    const card = (k, v, n, c='') =>
      `<div class="kpi"><div class="k">${k}</div><div class="v ${c}">${v}</div><div class="n">${n}</div></div>`;
    // A 5/20-day sum converts at the selected day's close and average
    // volume, as 籌碼排行 does, so the two pages agree.
    const flow = (label, key) => {
      const v1 = conv(last[key], sel), v5 = conv(lastN(key,5), sel), v20 = conv(lastN(key,20), sel);
      return card(label+'買賣超', fsgn(v1),
        `5 日 <span class="${cls(v5)}">${fsgn(v5)}</span> · 20 日 <span class="${cls(v20)}">${fsgn(v20)}</span>`, cls(v1));
    };
    const mf1 = mfRow ? conv(mfRow.mainForce, mfIdx) : null, mf5u = conv(mf5, mfIdx);

    // The phone's quick bar repeats who and where, as of the same session
    document.getElementById('qbar-name').textContent = `${S.stock.code} ${S.stock.name}`;
    document.getElementById('qbar-px').innerHTML = `${nf(last.close,2)} ` +
      `<span class="${cls(chg)}">${sgn(chg,2)} (${sgn(pct,2)}%)</span> · ${fd(last.date).slice(5)}`;

    document.getElementById('kpis').innerHTML = [
      card(`收盤 · ${fd(last.date)}`, nf(last.close,2),
        `<span class="${cls(chg)}">${sgn(chg,2)} (${sgn(pct,2)}%)</span> · 量 ${nf(last.volume)} 張`, cls(chg)),
      flow('外資', 'foreign'), flow('投信', 'trust'), flow('自營商', 'dealer'),
      card(`主力買賣超${mfRow && mfRow!==last ? ' · '+fd(mfRow.date).slice(5) : ''}`,
        fsgn(mf1), `5 日 <span class="${cls(mf5u)}">${fsgn(mf5u)}</span>`, cls(mf1)),
      card('融資餘額', nf(last.marginBalance),
        `增減 <span class="${cls(last.marginChange)}">${sgn(last.marginChange)}</span> · 5 日 <span class="${cls(lastN('marginChange',5))}">${sgn(lastN('marginChange',5))}</span>` +
        ` · 維持率 <span class="${has(last.marginRatio) && last.marginRatio < MARGIN_CALL ? 'neg' : ''}">${has(last.marginRatio) ? nf(last.marginRatio,1)+'%' : '—'}</span>`),
      card(`股東人數${h1 ? ' · '+fd(h1.date).slice(5) : ''}`, nf(h1 && h1.holders),
        `較前週 <span class="${cls(hd('holders'))}">${sgn(hd('holders'))}</span>`),
      card('大戶持有佔比 (>400張)', has(h1 && h1.big400Pct) ? nf(h1.big400Pct,2)+'%' : '—',
        `較前週 <span class="${cls(hd('big400Pct'))}">${sgn(hd('big400Pct'),2)}%</span> · 人數 ${nf(h1 && h1.big400)} (<span class="${cls(hd('big400'))}">${sgn(hd('big400'))}</span>)`)
    ].join('');
  }

  // ── Chart ─────────────────────────────────────────────────
  // Stacked panels on one shared trading-day axis, each metric in its own
  // panel rather than sharing a dual y-axis.
  const NAMES = ['日 K','成交量（張）','三大法人買賣超（張）','主力買賣超（張）',
                 '融資增減（張）','融資餘額（張）','融資維持率（%）','股東人數','大戶持有佔比（>400 張，%）'];
  const P = {K:0, VOL:1, INST:2, MAIN:3, MCHG:4, MBAL:5, MRATIO:6, HOLD:7, BIG:8};
  const LAST = NAMES.length - 1;

  document.getElementById('app').hidden = false;      // measure a visible box
  const chart = echarts.init(document.getElementById('chart'), null, {renderer:'canvas'});

  function layout(){
    const narrow = isNarrow();
    const gapH = narrow ? 42 : 34, top0 = narrow ? 30 : 28, foot = narrow ? 34 : 44;
    const mainH = narrow ? 200 : 280, subH = narrow ? 62 : 84;
    const grids = []; let top = top0;
    NAMES.forEach((name,i)=>{ const h = i===0 ? mainH : subH; grids.push({name, top, height:h}); top += h + gapH; });
    return { grids, narrow, left: narrow ? 46 : 70, right: narrow ? 12 : 26, totalH: top + foot };
  }
  let L = layout();

  // The window ends at the selected session, with a little room after it
  // when there is any, so the day in focus is never pinned to the edge.
  const zoomOpt = () => {
    const n = S.dates.length;
    if(!range || range >= n) return {start:0, end:100};
    const end = Math.min(n-1, sel + Math.round(range/6));
    return {startValue:Math.max(0, end-range+1), endValue:end};
  };

  function tooltipFormatter(params){
    if(!params || !params.length) return '';
    const i = params[0].dataIndex, r = S.rows[i];
    if(!r) return '';
    const p = S.rows[i-1];
    const li = (label,val,color)=>
      `<div style="display:flex;justify-content:space-between;gap:18px;line-height:1.65">
         <span style="color:${COLORS.ink3}">${color?`<i style="display:inline-block;width:8px;height:8px;border-radius:2px;background:${color};margin-right:6px"></i>`:''}${label}</span>
         <span style="font-variant-numeric:tabular-nums;color:${COLORS.ink}">${val}</span></div>`;
    const sv = v => has(v) ? `<span style="color:${colorOf(v)}">${sgn(v)}</span>` : '—';
    const fv = v => { const u = conv(v, i); return has(u) ? `<span style="color:${colorOf(u)}">${fsgn(u)}</span>` : '—'; };
    const chg = p && has(r.close) && has(p.close) ? r.close-p.close : null;
    const h = S.weekAt[i];
    return `<div style="min-width:220px;font-size:12.5px">
      <div style="color:${COLORS.ink};font-weight:600;margin-bottom:6px">${fd(r.date)}</div>
      ${li('開 / 收', `${nf(r.open,2)} / ${nf(r.close,2)}`)}
      ${li('高 / 低', `${nf(r.high,2)} / ${nf(r.low,2)}`)}
      ${li('漲跌', has(chg) ? `<span style="color:${colorOf(chg)}">${sgn(chg,2)} (${sgn(chg/p.close*100,2)}%)</span>` : '—')}
      ${li('成交量', nf(r.volume)+' 張')}
      ${r.raw ? li('實際開 / 收（還原前）', `${nf(r.raw.open,2)} / ${nf(r.raw.close,2)}`) +
                li('實際成交量', nf(r.raw.volume)+' 張') : ''}
      ${li('外資', fv(r.foreign), COLORS.foreign)}
      ${li('投信', fv(r.trust), COLORS.trust)}
      ${li('自營商', fv(r.dealer), COLORS.dealer)}
      ${li('三大法人合計', fv(S.instTotal[i]))}
      ${li('主力買賣超', fv(r.mainForce))}
      ${li('融資增減', sv(r.marginChange))}
      ${li('融資餘額', nf(r.marginBalance), COLORS.margin)}
      ${li('融資維持率（估）', has(r.marginRatio) ? nf(r.marginRatio,1)+'%' : '—', COLORS.margin)}
      ${h ? `<div style="margin-top:6px;padding-top:5px;border-top:1px solid ${COLORS.line}">
        ${li('股東人數 '+fd(h.date).slice(5), nf(h.holders), COLORS.holders)}
        ${li('>400 張 人數 / 持股', `${nf(h.big400)} / ${nf(h.big400Pct,2)}%`, COLORS.big)}
        ${li('>1000 張 人數 / 持股', `${nf(h.big1000)} / ${nf(h.big1000Pct,2)}%`)}</div>` : ''}
    </div>`;
  }

  const signBars = (name, data, i) => ({
    name, type:'bar', data, xAxisIndex:i, yAxisIndex:i, barMaxWidth:8,
    itemStyle:{borderRadius:[2,2,0,0], color:p => p.value>=0 ? COLORS.up : COLORS.down},
    markLine:{silent:true, symbol:'none', data:[{yAxis:0}], lineStyle:{color:COLORS.ink4, width:1}, label:{show:false}}
  });
  const line = (name, data, i, color, extra={}) => ({
    name, type:'line', data, xAxisIndex:i, yAxisIndex:i, showSymbol:false, symbolSize:6,
    lineStyle:{width:extra.width||2, color}, itemStyle:{color}, ...extra
  });

  // Where the prices before were rescaled: a labelled rule on the K panel.
  const adjMarks = () => ({silent:true, symbol:'none', animation:false,
    lineStyle:{color:COLORS.ink4, width:1, type:'dotted'},
    label:{position:'insideEndTop', color:COLORS.ink3, fontSize:10, formatter:p=>p.name},
    data:(S.stock.adjustments || []).map(e=>({name:e.kind, xAxis:e.date}))});

  // MA legend over the K panel, reading the selected session's values.
  // Clicking an entry hides or shows that line.
  const MAS = {MA5:'ma5', MA20:'ma20', MA60:'ma60', MA240:'ma240'};
  const maLegend = () => {
    const L = layout();
    return {data:Object.keys(MAS), top:L.grids[P.K].top-(L.narrow?22:21), right:L.right,
      itemWidth:12, itemHeight:3, itemGap:L.narrow?8:14, icon:'rect',
      textStyle:{color:COLORS.ink3, fontSize:L.narrow?10:11.5},
      inactiveColor:COLORS.ink4,
      formatter:n => { const v = S[MAS[n]][sel]; return typeof v === 'number' ? `${n} ${nf(v,2)}` : n; }};
  };

  // A dashed vertical rule on every panel at the selected session. Hung on
  // empty line series with fixed ids, so a date change can move it without
  // rebuilding the chart (and losing the user's zoom).
  const selMarks = () => NAMES.map((_,i)=>({
    id:'sel'+i, type:'line', data:[], silent:true, xAxisIndex:i, yAxisIndex:i,
    markLine:{silent:true, symbol:'none', animation:false, label:{show:false},
      lineStyle:{color:COLORS.ink3, width:1, type:'dashed'}, data:[{xAxis:S.dates[sel]}]}
  }));

  // 法人 panel: one item on → red/green bars by sign, like every other flow
  // panel. Several → the desks stack in their own hues (buys above zero, sells
  // below) and 合計 is a line over them. 合計 is always all three desks.
  function instSeries(){
    const R = S.rows;
    const on = Object.keys(INST).filter(k=>instOn[k]);
    const val = k => (k==='total' ? S.instTotal : R.map(r=>r[k])).map((v,i)=>gap(conv(v,i)));
    if(on.length === 1) return [signBars(INST[on[0]]+'買賣超', val(on[0]), P.INST)];
    return [
      ...on.filter(k=>k!=='total').map(k=>({
        name:INST[k], type:'bar', stack:'inst', data:val(k), barMaxWidth:8,
        xAxisIndex:P.INST, yAxisIndex:P.INST, itemStyle:{color:COLORS[k]} })),
      ...(instOn.total ? [line('三大法人合計', val('total'), P.INST, COLORS.ink, {
        lineStyle:{width:1, color:COLORS.ink, opacity:.7}})] : []),
      { type:'line', data:[], silent:true, xAxisIndex:P.INST, yAxisIndex:P.INST,
        markLine:{silent:true, symbol:'none', data:[{yAxis:0}], lineStyle:{color:COLORS.ink4, width:1}, label:{show:false}} }
    ];
  }
  const instTitle = () => {
    const on = Object.keys(INST).filter(k=>instOn[k]);
    const who = on.length === 1 ? (on[0]==='total' ? '三大法人合計' : INST[on[0]]) : '三大法人';
    return `${who}買賣超（${UNITS[unit].name}）`;
  };
  const mainTitle = () => S.stock.tracked ? `主力買賣超（${UNITS[unit].name}）` : '主力買賣超 · 此股未提供';

  function renderChart(){
    L = layout();
    const el = document.getElementById('chart');
    if(parseInt(el.style.height,10) !== L.totalH){ el.style.height = L.totalH+'px'; chart.resize(); }
    const R = S.rows, dates = S.dates;
    const weekly = k => S.weekAt.map(h => h && has(h[k]) ? h[k] : '-');
    const all = NAMES.map((_,i)=>i);

    chart.setOption({
      backgroundColor:'transparent', animation:false,
      textStyle:{fontFamily:'Inter, "Noto Sans TC", "PingFang TC", "Microsoft JhengHei", system-ui, sans-serif'},
      title: L.grids.map((g,i)=>({text: i===P.INST ? instTitle()
          : i===P.MAIN ? mainTitle() : g.name, left:L.narrow?8:L.left+4, top:g.top-(L.narrow?22:21),
        textStyle:{color:COLORS.ink3, fontSize:L.narrow?10:11.5, fontWeight:500}})),
      grid: L.grids.map(g=>({left:L.left, right:L.right, top:g.top, height:g.height})),
      xAxis: all.map(i=>({
        type:'category', data:dates, gridIndex:i,
        axisLine:{lineStyle:{color:COLORS.line}}, axisTick:{show:false}, splitLine:{show:false},
        axisPointer:{show:true, label:{show:i===LAST, backgroundColor:COLORS.line, color:COLORS.ink}},
        axisLabel: i===LAST ? {color:COLORS.ink3, fontSize:L.narrow?9:11, hideOverlap:true,
          formatter:v=>v.slice(5,7)+'/'+v.slice(8,10)} : {show:false}
      })),
      yAxis: all.map(i=>({
        type:'value', gridIndex:i, scale: i===P.K || i===P.MBAL || i===P.HOLD || i===P.BIG,
        // Keep the 130% call line in view so the distance to it reads at a glance
        ...(i===P.MRATIO ? {min:v=>Math.min(MARGIN_CALL-10, Math.floor(v.min/10)*10),
                            max:v=>Math.ceil(v.max/10)*10} : {}),
        splitNumber: i===0 ? 5 : 3,
        axisLine:{show:false}, axisTick:{show:false}, splitLine:{lineStyle:{color:COLORS.line2}},
        axisLabel:{color:COLORS.ink3, fontSize:L.narrow?9:11, formatter:v=>{
          const a = Math.abs(v);
          if(a>=10000) return (v/10000).toFixed(v%10000===0 ? 0 : v%1000===0 ? 1 : 2)+'萬';
          if(L.narrow && a>=1000) return (v/1000).toFixed(v%1000===0 ? 0 : 1)+'k';
          // 億 and % ticks on the flow panels can be fractions
          if((i===P.INST || i===P.MAIN) && unit !== 'lots' && !Number.isInteger(v)) return nf(v, a<1 ? 2 : 1);
          if(i===P.BIG && !Number.isInteger(v)) return nf(v, 1);
          return nf(v, i===P.K && a<100 ? 1 : 0);
        }}
      })),
      axisPointer:{link:[{xAxisIndex:'all'}], lineStyle:{color:COLORS.pointer, width:1, type:'dashed'},
        label:{backgroundColor:COLORS.line}},
      // Keep which MA lines the user switched off across rebuilds.
      legend: {...maLegend(), selected:((chart.getOption() || {}).legend || [{}])[0].selected},
      tooltip:{trigger:'axis', axisPointer:{type:'cross'},
        backgroundColor:alpha(COLORS.surface,.97), borderColor:COLORS.line, borderWidth:1,
        padding:L.narrow?[8,9]:[10,12], confine:true,
        extraCssText:'backdrop-filter:blur(4px);border-radius:8px;max-width:88vw',
        textStyle:{color:COLORS.ink, fontSize:L.narrow?11:12.5}, formatter:tooltipFormatter},
      dataZoom:[
        {type:'inside', xAxisIndex:all, ...zoomOpt(), moveOnMouseMove:!L.narrow, preventDefaultMouseMove:!L.narrow},
        {type:'slider', xAxisIndex:all, height:L.narrow?26:20, bottom:10, ...zoomOpt(),
         backgroundColor:COLORS.surface, borderColor:COLORS.line, fillerColor:alpha(COLORS.foreign,.14),
         handleStyle:{color:COLORS.ink4}, moveHandleStyle:{color:COLORS.ink4},
         dataBackground:{lineStyle:{color:COLORS.zoomTrack}, areaStyle:{color:COLORS.line2}},
         selectedDataBackground:{lineStyle:{color:COLORS.zoomTrackOn}, areaStyle:{color:COLORS.zoomFill}},
         textStyle:{color:COLORS.ink3, fontSize:10},
         labelFormatter:v => dates[Math.round(v)] ? fd(dates[Math.round(v)]) : ''}
      ],
      series:[
        { name:'日K', type:'candlestick', data:S.ohlc, xAxisIndex:0, yAxisIndex:0, barMaxWidth:10,
          markLine: adjMarks(),
          itemStyle:{color:COLORS.up, borderColor:COLORS.up, color0:COLORS.down, borderColor0:COLORS.down} },
        line('MA5',  S.ma5,  0, COLORS.ma5,  {width:1}),
        line('MA20', S.ma20, 0, COLORS.ma20, {width:1}),
        line('MA60', S.ma60, 0, COLORS.ma60, {width:1}),
        line('MA240', S.ma240, 0, COLORS.ma240, {width:1}),

        { name:'成交量', type:'bar', xAxisIndex:P.VOL, yAxisIndex:P.VOL, barMaxWidth:8,
          data: R.map((r,i)=>({value:gap(r.volume),
            itemStyle:{color: has(r.close) && has(r.open) && r.close < r.open ? COLORS.down : COLORS.up}})) },

        ...instSeries(),

        signBars('主力買賣超', R.map((r,i)=>gap(conv(r.mainForce,i))), P.MAIN),
        signBars('融資增減', R.map(r=>gap(r.marginChange)), P.MCHG),
        line('融資餘額', R.map(r=>gap(r.marginBalance)), P.MBAL, COLORS.margin,
          {areaStyle:{color:alpha(COLORS.margin,.10)}}),
        line('融資維持率', R.map(r=>gap(r.marginRatio)), P.MRATIO, COLORS.margin,
          {markLine:{silent:true, symbol:'none', data:[{yAxis:MARGIN_CALL}],
            lineStyle:{color:COLORS.down, width:1, type:'dashed'}, label:{show:false}}}),
        // Weekly points on a daily axis: connect across the days in between.
        line('股東人數', weekly('holders'), P.HOLD, COLORS.holders, {connectNulls:true, showSymbol:true, symbolSize:4}),
        line('大戶持有佔比', weekly('big400Pct'), P.BIG, COLORS.big, {connectNulls:true, showSymbol:true, symbolSize:4}),
        ...selMarks()
      ]
    }, {notMerge:true});

    const instSeg = document.getElementById('seg-inst');
    instSeg.style.top   = (L.grids[P.INST].top - 31) + 'px';
    instSeg.style.right = L.right + 'px';
  }

  // ── Broker tables & single-broker 60-day tracker ──────────
  // The 5/20-day windows exist only as of the latest session (the source
  // publishes them that way). One day, latest or not, is that day's own table.
  let trackedBroker = null, brChart = null;
  const isLatest = () => sel === S.rows.length - 1;
  function brokersFor(){
    if(period !== '1') return isLatest() ? (S.stock.brokers || {})[period] : null;
    const d = S.dates[sel];
    const c = (S.stock.brokerDaily || {})[d];
    if(!c) return null;
    const obj = x => ({name:x[0], buy:x[1], sell:x[2], net:x[3], pct:x[4]});
    return {updated:d, buy:c.buy.map(obj), sell:c.sell.map(obj)};
  }
  function renderBrokerTrack(){
    const box = document.getElementById('br-track');
    const daily = S && S.stock.brokerDaily;
    if(!box || !trackedBroker || !daily || !Object.keys(daily).length){
      if(box) box.hidden = true;
      return;
    }
    const from = Math.max(0, sel - 59);
    const dates = S.dates.slice(from, sel + 1);
    const nets = [], cum = [];
    let run = 0, active = 0;
    for(const d of dates){
      const day = daily[d];
      let v = 0, seen = false;
      if(day){
        const b = (day.buy || []).find(x => x[0] === trackedBroker);
        const s = (day.sell || []).find(x => x[0] === trackedBroker);
        if(b){ v += b[3]; seen = true; }
        if(s){ v -= s[3]; seen = true; }
      }
      if(seen) active++;
      run += v;
      nets.push(v);
      cum.push(run);
    }
    const sumTail = n => nets.slice(-n).reduce((a, b) => a + b, 0);
    const n5 = sumTail(5), n20 = sumTail(20), n60 = run;
    document.getElementById('br-track-name').textContent = trackedBroker;
    document.getElementById('br-track-stat').innerHTML =
      `近 ${dates.length} 日進榜 ${active} 天 · ` +
      `5 日 <span class="${cls(n5)}">${sgn(n5)}</span> · ` +
      `20 日 <span class="${cls(n20)}">${sgn(n20)}</span> · ` +
      `累計 <span class="${cls(n60)}">${sgn(n60)}</span> 張`;
    box.hidden = false;
    const el = document.getElementById('br-track-chart');
    if(!brChart) brChart = echarts.init(el, null, {renderer:'canvas'});
    const narrow = isNarrow();
    brChart.setOption({
      backgroundColor:'transparent', animation:false,
      grid:{left: narrow ? 42 : 56, right: narrow ? 42 : 56, top:18, bottom:24},
      tooltip:{
        trigger:'axis', axisPointer:{type:'shadow'}, confine:true,
        backgroundColor:alpha(COLORS.surface,.97), borderColor:COLORS.line, borderWidth:1,
        textStyle:{color:COLORS.ink, fontSize:12},
        formatter: ps => {
          const i = ps[0].dataIndex;
          return `<div style="font-weight:600;margin-bottom:4px">${fd(dates[i])}</div>` +
            `<div>當日淨買賣：<span style="color:${colorOf(nets[i])}">${sgn(nets[i])} 張</span></div>` +
            `<div>區間累計：<span style="color:${colorOf(cum[i])}">${sgn(cum[i])} 張</span></div>`;
        }
      },
      xAxis:{type:'category', data:dates, axisLine:{lineStyle:{color:COLORS.line}}, axisTick:{show:false},
        axisLabel:{color:COLORS.ink3, fontSize:10, hideOverlap:true, formatter:v => v.slice(5,7)+'/'+v.slice(8,10)}},
      yAxis:[
        {type:'value', splitNumber:3, axisLine:{show:false}, axisTick:{show:false},
          splitLine:{lineStyle:{color:COLORS.line2}}, axisLabel:{color:COLORS.ink3, fontSize:10}},
        {type:'value', splitNumber:3, axisLine:{show:false}, axisTick:{show:false},
          splitLine:{show:false}, axisLabel:{color:COLORS.trust, fontSize:10}}
      ],
      series:[
        {name:'當日淨買賣', type:'bar', yAxisIndex:0, barMaxWidth:8,
          data:nets.map(v => ({value:v, itemStyle:{color:v >= 0 ? COLORS.up : COLORS.down, borderRadius:[2,2,0,0]}})),
          markLine:{silent:true, symbol:'none', data:[{yAxis:0}], lineStyle:{color:COLORS.ink4, width:1}, label:{show:false}}},
        {name:'累計淨買賣', type:'line', yAxisIndex:1, showSymbol:false, data:cum,
          lineStyle:{width:2, color:COLORS.trust}, itemStyle:{color:COLORS.trust}}
      ]
    }, {notMerge:true});
    brChart.resize();
  }
  function renderBrokers(){
    document.querySelectorAll('#seg-period button').forEach(b=>{
      b.disabled = b.dataset.v !== '1' && !isLatest();
    });
    const b = brokersFor();
    const box = document.getElementById('brokers'), sum = document.getElementById('br-sum');
    if(!S.stock.tracked && !b){
      sum.innerHTML = '<span class="muted">這檔股票沒有主力進出與券商分點資料：這兩項需逐檔逐日抓取，' +
        '目前只提供部分股票。</span>';
      box.innerHTML = '';
      renderBrokerTrack();
      return;
    }
    if(!b){
      sum.innerHTML = period !== '1' && !isLatest()
        ? `<span class="muted">近 ${period} 日統計只提供最新交易日；${fd(S.dates[sel])} 請看近 1 日</span>`
        : `<span class="muted">${fd(S.dates[sel])} 沒有分點資料</span>`;
      box.innerHTML = '';
      renderBrokerTrack();
      return;
    }
    const buySum = sumOf(b.buy.map(x=>x.net)), sellSum = sumOf(b.sell.map(x=>x.net));
    const net = has(buySum) && has(sellSum) ? buySum - sellSum : null;
    const winN = +period || 1;
    const volSum = sumOf(S.rows.slice(Math.max(0, sel - winN + 1), sel + 1).map(r => (r.raw || r).volume));
    const conc = has(net) && volSum > 0 ? net / volSum * 100 : null;
    const hasDaily = !!(S.stock.brokerDaily && Object.keys(S.stock.brokerDaily).length);
    sum.innerHTML = [
      `<span><b>資料日</b>${fd(b.updated)}</span>`,
      `<span><b>前 ${b.buy.length} 名買超合計</b><span class="pos">${nf(buySum)}</span></span>`,
      `<span><b>前 ${b.sell.length} 名賣超合計</b><span class="neg">${nf(sellSum)}</span></span>`,
      `<span><b>主力買賣超</b><span class="${cls(net)}">${sgn(net)}</span> 張</span>`,
      has(conc) ? `<span><b>主力集中度</b><span class="${cls(conc)}">${sgn(conc, 1)}%</span></span>` : '',
      hasDaily ? '<span class="muted">點任一分點看近 60 日進出</span>' : ''
    ].filter(Boolean).join('');
    // Sell-side "net" arrives as a positive 賣超 count; the column says so.
    const table = (title, list, c) => `<div class="tbl"><table>
      <caption>${title}</caption>
      <thead><tr><th>券商分點</th><th>買進</th><th>賣出</th><th>${c==='pos'?'買超':'賣超'}</th><th><span class="long">佔成交</span>比重</th></tr></thead>
      <tbody>${list.map(x=>`<tr${hasDaily ? ` data-broker="${esc(x.name)}"` : ''}${trackedBroker === x.name ? ' class="sel"' : ''}><td>${esc(x.name)}</td><td>${nf(x.buy)}</td><td>${nf(x.sell)}</td>
        <td class="${c}">${nf(x.net)}</td><td>${has(x.pct) ? nf(x.pct,2)+'%' : '—'}</td></tr>`).join('')}</tbody>
    </table></div>`;
    box.innerHTML = table('買超券商', b.buy, 'pos') + table('賣超券商', b.sell, 'neg');
    renderBrokerTrack();
  }
  document.getElementById('brokers').addEventListener('click', e => {
    const tr = e.target.closest('tr[data-broker]'); if(!tr) return;
    const name = tr.dataset.broker;
    trackedBroker = trackedBroker === name ? null : name;
    renderBrokers();
  });
  document.getElementById('br-track-close').addEventListener('click', () => {
    trackedBroker = null;
    renderBrokers();
  });

  // ── Wiring ────────────────────────────────────────────────
  function show(code){
    return loadStock(code).then(stock=>{
      S = { stock, ...derive(stock) };
      if(!S.rows.length) throw new Error('empty');
      const entry = LIST.find(s=>s.code===code);
      q.value = label(entry || stock);
      renderChips(); syncFav();
      document.getElementById('title').textContent = `${stock.code} ${stock.name}`;
      document.title = `${stock.code} ${stock.name} · 個股籌碼監控`;
      document.getElementById('meta').textContent =
        `${mkt(stock)} · ${fd(stock.start)} – ${fd(stock.end)} · ${S.rows.length} 個交易日 · 更新於 ${stock.generatedAt.replace('T',' ')}` +
        (stock.adjustments || []).map(e=>` · 已還原 ${fd(e.date)} ${e.kind}（${nf(e.before,2)} → 參考價 ${nf(e.ref,2)}` +
          `${e.estimated ? '，依價格推算' : ''}）`).join('');
      // A code that left the listing keeps its history but is no longer
      // rebuilt; say so instead of letting the series pass for current.
      staleNote(stock.end, entry && entry.delisted
        ? `此股已不在上市櫃行情表內，資料停在 ${fd(stock.end)}，不再更新。` : '');
      sel = S.rows.length - 1;
      trackedBroker = null;
      syncDate();
      renderKpis(); renderChart(); renderBrokers(); renderBacktest();
      if(stock.hasBrokerDaily && !stock.brokerDaily)
        loadBrokers(stock).then(()=>{ if(S && S.stock === stock) renderBrokers(); });
    }).catch(()=>{
      // A bad pick while a stock is on screen is a message, not a dead page.
      if(S){
        qMsg.textContent = `${code} 的資料載入失敗`;
        q.value = label(S.stock);
        return;
      }
      showError(`<strong>${esc(code)} 的資料載入失敗。</strong><br>請執行 <code>python3 pipeline/fetch_stocks.py</code>，` +
        `確認 <code>data/stocks/${esc(code)}.js</code> 已產生。`);
    });
  }

  seg('seg-range', v=>{ range = +v; if(S) chart.dispatchAction({type:'dataZoom', ...zoomOpt()}); });
  seg('seg-period', v=>{ period = v; if(S) renderBrokers(); });
  seg('seg-unit', v=>{
    unit = v;
    document.getElementById('unit-hint').textContent = unit === 'lots' ? '單位：張'
      : `法人、主力：${UNITS[unit].name}，其餘：張`;
  }, ()=>{ if(S){ renderKpis(); redrawChart(); } });
  // The period buttons sit in the 主力 panel's summary: picking one must not fold it
  document.getElementById('seg-period').addEventListener('click', e=>e.preventDefault());


  // ── 回測 ──────────────────────────────────────────────────
  // Computed only while the panel is open; describes the past, so there is
  // deliberately no "where today's value sits" reading.
  const bt = {h:20, L:5, ma:20, rel:false, open:null};
  const btPanel = document.getElementById('bt'), btBody = document.getElementById('bt-body');
  // TAIEX only for the relative toggle: a lazy <script>, like the stock files
  function loadTaiex(){
    if(Array.isArray(window.TAIEX_DATA)) return Promise.resolve(window.TAIEX_DATA);
    return new Promise((resolve, reject)=>{
      const s = document.createElement('script');
      s.src = 'data/taiex-daily.js';
      s.onload = () => Array.isArray(window.TAIEX_DATA) ? resolve(window.TAIEX_DATA) : reject();
      s.onerror = reject;
      document.head.appendChild(s);
    });
  }
  function quintileBars(f){
    const max = Math.max(...f.quintiles.map(q => has(q.mean) ? Math.abs(q.mean) : 0)) || 1;
    const side = (q, neg) => has(q.mean) && (q.mean < 0) === neg
      ? `<i style="width:${Math.abs(q.mean)/max*100}%;background:${neg ? COLORS.down : COLORS.up}"></i>` : '';
    return '<div class="q-bars">' + f.quintiles.map((q, k)=>
      `<div class="q-bar"><span class="lbl">Q${k+1}${k===0?' 最低':k===4?' 最高':''}</span>` +
      `<span class="neg-side">${side(q, true)}</span><span>${side(q, false)}</span>` +
      `<span class="v ${cls(q.mean)}">${pct(q.mean)}</span><span class="k">n ${q.n}</span></div>`).join('') + '</div>';
  }
  function renderBacktest(){
    const note = document.getElementById('bt-note');
    note.textContent = `報酬 = 訊號日（籌碼於收盤後公布）的次一交易日開盤進場、第 ${bt.h} 個交易日收盤出場` +
      (bt.rel ? '，相對加權指數：扣除同期加權指數報酬（上櫃股票亦同）' : '，原始報酬') +
      `。分位以全樣本切分，用於描述過去，並非模擬交易。有效樣本 = n ÷ 持有天數（週資料 ÷ 持有週數），` +
      `低於 30 標示樣本少、低於 10 不列數字；相鄰區間重疊，不提供顯著性檢定。` +
      `本面板僅描述歷史關聯，不構成投資建議。`;
    if(!S || !btPanel.open){ btBody.innerHTML = ''; return; }
    if(!bt.rel) return drawBacktest(null);
    const code = S.stock.code;
    const current = () => S && S.stock.code === code && bt.rel && btPanel.open;
    loadTaiex().then(m=>{ if(current()) drawBacktest(m); }).catch(()=>{
      if(current()) btBody.innerHTML = '<p>加權指數資料載入失敗（<code>data/taiex-daily.js</code>），無法計算相對報酬。</p>';
    });
  }
  function drawBacktest(market){
    S.btRows = S.btRows || restore(S.stock, true);
    const res = StockBacktest.run(S.btRows, S.stock.holders || [], {horizon:bt.h, lookback:bt.L, ma:bt.ma, market});
    if(res.status === 'short'){
      btBody.innerHTML = `<p>只有 ${res.days} 個交易日，交易日不足 120 日，暫不回測。</p>`;
      return;
    }
    const head = '<tr><th>因子</th><th>IC</th><th>Q5 − Q1</th><th>Q5 勝率</th><th>樣本 n</th><th>有效樣本</th></tr>';
    const body = res.factors.map(f=>{
      const insufficient = f.status === 'insufficient';
      const row = `<tr class="bt-row${insufficient?' insufficient':''}" data-key="${f.key}">` +
        `<td data-col="label">${f.label}<span class="def">${f.def}</span></td>` +
        `<td data-col="ic">${insufficient ? '樣本不足' : has(f.ic) ? sgn(f.ic,2) : '—'}</td>` +
        `<td data-col="spread" class="${insufficient?'':cls(f.spread)}">${insufficient ? '—' : pct(f.spread)}</td>` +
        `<td data-col="hit">${insufficient || !has(f.hit) ? '—' : nf(f.hit*100,0) + '%'}</td>` +
        `<td data-col="n">${f.n}</td>` +
        `<td data-col="effN">${nf(f.effN,1)}${f.status==='thin' ? '<span class="badge">樣本少</span>' : ''}</td></tr>`;
      return row + (bt.open === f.key && !insufficient ? `<tr class="bt-detail"><td colspan="6">${quintileBars(f)}</td></tr>` : '');
    }).join('');
    btBody.innerHTML = `<div class="tbl"><table id="bt-table"><thead>${head}</thead><tbody>${body}</tbody></table></div>`;
  }
  btPanel.addEventListener('toggle', renderBacktest);
  btBody.addEventListener('click', e=>{
    const r = e.target.closest('tr.bt-row'); if(!r) return;
    bt.open = bt.open === r.dataset.key ? null : r.dataset.key;
    renderBacktest();
  });
  seg('bt-h', v=>{ bt.h = +v; renderBacktest(); });
  seg('bt-l', v=>{ bt.L = +v; renderBacktest(); });
  seg('bt-ma', v=>{ bt.ma = +v; renderBacktest(); });
  seg('bt-rel', v=>{ bt.rel = v === 'rel'; renderBacktest(); });

  // ── Date ──────────────────────────────────────────────────
  const dPick = document.getElementById('d-pick');
  function syncDate(){
    dPick.min = S.dates[0]; dPick.max = S.dates[S.dates.length-1];
    dPick.value = S.dates[sel];
    document.getElementById('d-prev').disabled = sel === 0;
    document.getElementById('d-next').disabled = isLatest();
    document.getElementById('d-latest').disabled = isLatest();
  }
  // rezoom: move the chart window to the day (date box, buttons). A click on
  // the chart itself keeps the user's window and only moves the marker.
  function setSel(i, rezoom){
    if(!S) return;
    sel = Math.max(0, Math.min(S.rows.length-1, i));
    syncDate(); renderKpis(); renderBrokers();
    if(rezoom) chart.dispatchAction({type:'dataZoom', ...zoomOpt()});
    chart.setOption({series: selMarks(), legend: maLegend()});
  }
  dPick.addEventListener('change', ()=>{
    const v = dPick.value;
    if(!v) return syncDate();
    // A non-trading day snaps back to the session on or before it.
    let i = S.dates.length - 1;
    while(i > 0 && S.dates[i] > v) i--;
    setSel(i, true);
  });
  document.getElementById('d-prev').addEventListener('click', ()=>setSel(sel-1, true));
  document.getElementById('d-next').addEventListener('click', ()=>setSel(sel+1, true));
  document.getElementById('d-latest').addEventListener('click', ()=>setSel(S.rows.length-1, true));
  const pan = touchPan({
    el: document.getElementById('chart'), chart,
    getState: () => {
      if(!S) return null;
      const dz = (chart.getOption().dataZoom || [])[0] || {};
      const N = S.dates.length;
      let s = dz.startValue, e = dz.endValue;
      if(typeof s !== 'number' || typeof e !== 'number'){
        s = typeof dz.start === 'number' ? Math.round(dz.start / 100 * (N - 1)) : 0;
        e = typeof dz.end === 'number' ? Math.round(dz.end / 100 * (N - 1)) : N - 1;
      }
      const g = L.grids[L.grids.length - 1];
      return { N, range: { s, e }, left: L.left, right: L.right, sliderTop: g.top + g.height };
    }
  });
  chart.getZr().on('click', e=>{
    if(!S || pan.recentlyPanned()) return;
    const pt = [e.offsetX, e.offsetY];
    // Convert through the grid hit: an {xAxisIndex} finder yields null here.
    const g = NAMES.findIndex((_,i)=>chart.containPixel({gridIndex:i}, pt));
    if(g < 0) return;
    const i = chart.convertFromPixel({gridIndex:g}, pt)[0];
    if(Number.isFinite(i)) setSel(Math.round(i), false);
  });

  // ── 法人 toggles ──────────────────────────────────────────
  document.getElementById('seg-inst').addEventListener('click', e=>{
    const b = e.target.closest('button'); if(!b) return;
    const k = b.dataset.v;
    if(instOn[k] && Object.values(instOn).filter(Boolean).length === 1) return;  // keep one on
    instOn[k] = !instOn[k];
    b.setAttribute('aria-pressed', instOn[k] ? 'true' : 'false');
    if(S) redrawChart();
  });
  // Rebuild the chart, but keep the window the user is looking at.
  function redrawChart(){
    const dz = (chart.getOption().dataZoom || [])[0];
    renderChart();
    if(dz) chart.dispatchAction({type:'dataZoom', startValue:dz.startValue, endValue:dz.endValue});
  }
  window.addEventListener('hashchange', ()=>{
    const c = location.hash.slice(1);
    if(c && (!S || c !== S.stock.code) && LIST.some(s=>s.code===c)) show(c);
  });
  let resizeT;
  window.addEventListener('resize', ()=>{
    clearTimeout(resizeT);
    resizeT = setTimeout(()=>{ if(S){ chart.resize(); renderChart(); if(brChart && trackedBroker) brChart.resize(); } }, 150);
  });

  // ── Quick bar (phones) ────────────────────────────────────
  // Slides in once the header is off screen. Its links scroll in place
  // rather than following the href: the hash belongs to the stock code.
  const qbar = document.getElementById('qbar');
  if('IntersectionObserver' in window){
    new IntersectionObserver(([e]) => qbar.classList.toggle('on', !e.isIntersecting && !!S))
      .observe(document.getElementById('stock-head'));
  }
  document.getElementById('qbar-jump').addEventListener('click', e=>{
    const a = e.target.closest('a'); if(!a) return;
    e.preventDefault();
    const el = document.getElementById(a.getAttribute('href').slice(1));
    const go = () => el.scrollIntoView({behavior:'smooth', block:'start'});
    // A folded panel fills in on its toggle event: scroll once it has height
    if(el.tagName === 'DETAILS' && !el.open){ el.open = true; setTimeout(go, 60); }
    else go();
  });
  document.getElementById('qbar-top').addEventListener('click', ()=>{
    window.scrollTo({top:0, behavior:'smooth'});
    q.focus({preventScroll:true});
    q.select();
  });


  // ── Theme ─────────────────────────────────────────────────
  initTheme(document.getElementById('btn-theme'), ()=>{
    if(!S) return;
    // Redraw in the new palette, keeping the window the user is looking at.
    const dz = (chart.getOption().dataZoom || [])[0];
    renderKpis(); renderChart(); renderBrokers();
    if(dz) chart.dispatchAction({type:'dataZoom', startValue:dz.startValue, endValue:dz.endValue});
  });

  // ── Account: Google sign-in + 自選 list (with groups) ───────
  // Talks to the Pages Functions under /api (server/account.mjs). Anywhere they
  // don't exist (./run.sh, file://) the account UI just stays hidden.
  const DEFAULT_GROUP = '預設';
  const MAX_GROUPS = 20;
  const GRP_KEY = 'atlas-fav-group';
  const acct = {enabled:false, user:null, groups:[{name:DEFAULT_GROUP, codes:[]}], active:0};
  const acctMsg = document.getElementById('acct-msg');
  const favActs = document.getElementById('fav-acts');
  const favGroups = document.getElementById('fav-groups');
  const favEdit = document.getElementById('fav-edit');
  const favEditInput = document.getElementById('fav-edit-input');
  const favConfirm = document.getElementById('fav-confirm');
  const favConfirmMsg = document.getElementById('fav-confirm-msg');
  const btnGrpAdd = document.getElementById('btn-grp-add');
  const btnGrpRen = document.getElementById('btn-grp-ren');
  const btnGrpDel = document.getElementById('btn-grp-del');
  let editMode = null;
  const api = (path, opts={}) => fetch('api/' + path, {credentials:'same-origin', ...opts,
    headers:{'Content-Type':'application/json', ...(opts.headers||{})}});

  const curGroup = () => acct.groups[acct.active] || acct.groups[0];
  const curCodes = () => curGroup().codes;
  function normalizeGroups(data){
    if(data && Array.isArray(data.groups) && data.groups.length){
      return data.groups.map(g => ({name: String(g.name), codes: [...(g.codes || [])]}));
    }
    if(data && Array.isArray(data.favourites)){
      return [{name: DEFAULT_GROUP, codes: [...data.favourites]}];
    }
    return [{name: DEFAULT_GROUP, codes: []}];
  }
  function saveActiveGroupName(){
    try { localStorage.setItem(GRP_KEY, curGroup().name); } catch {}
  }
  function closeGroupForms(){
    editMode = null;
    favEdit.hidden = true;
    favConfirm.hidden = true;
  }

  function renderChips(){
    const on = !!acct.user;
    chips.hidden = !on;
    favActs.hidden = !on;
    favGroups.hidden = !on;
    document.getElementById('fav-signin').hidden = on;
    if(!on){
      document.getElementById('fav-count').textContent = '';
      closeGroupForms();
      return;
    }
    btnGrpDel.disabled = acct.groups.length <= 1;
    btnGrpAdd.disabled = acct.groups.length >= MAX_GROUPS;
    favGroups.innerHTML = acct.groups.map((g, i) =>
      `<button type="button" role="tab" data-idx="${i}" aria-selected="${i === acct.active}" title="${esc(g.name)}">${esc(g.name)}</button>`
    ).join('');
    const codes = curCodes();
    document.getElementById('fav-count').textContent = codes.length ? codes.length : '';
    const cur = S && S.stock.code;
    chips.innerHTML = codes.length
      ? codes.map(c=>{
          const s = LIST.find(x=>x.code===c) || {code:c};
          return `<button data-code="${esc(c)}" aria-pressed="${c===cur}" title="${esc(label(s))}">` +
            `<span class="code">${esc(c)}</span><span class="nm">${esc(s.name)}</span>` +
            (s.exchange === 'TPEx' ? '<span class="tag">上櫃</span>' : '') +
            `<span class="rm" role="button" aria-label="從自選移除 ${esc(c)}" title="從自選移除">×</span></button>`;
        }).join('')
      : '<p class="muted">按標題旁的 ☆ 把股票加入自選</p>';
  }
  function syncFav(){
    const b = document.getElementById('btn-fav');
    b.hidden = !acct.enabled || !S;
    const on = !!(S && curCodes().includes(S.stock.code));
    b.textContent = on ? '★ 已自選' : '☆ 加入自選';
    b.title = acct.groups.length > 1 ? (on ? `從「${curGroup().name}」移除` : `加入「${curGroup().name}」`) : '';
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
  }
  function setUser(data){
    acct.user = data ? data.user : null;
    acct.groups = data ? normalizeGroups(data) : [{name:DEFAULT_GROUP, codes:[]}];
    let saved = null;
    try { saved = localStorage.getItem(GRP_KEY); } catch {}
    const idx = saved ? acct.groups.findIndex(g => g.name === saved) : -1;
    acct.active = idx >= 0 ? idx : 0;
    document.getElementById('gsi').hidden = !!acct.user;
    document.getElementById('acct-user').hidden = !acct.user;
    if(acct.user){
      document.getElementById('acct-name').textContent = acct.user.name || acct.user.email || '';
      const pic = document.getElementById('acct-pic');
      pic.hidden = !acct.user.picture;
      if(acct.user.picture) pic.src = acct.user.picture;
    }
    acctMsg.textContent = '';
    closeGroupForms();
    renderChips(); syncFav();
  }
  function loadGoogleButton(clientId){
    const draw = () => {
      google.accounts.id.initialize({client_id:clientId, callback:onGoogleCredential});
      google.accounts.id.renderButton(document.getElementById('gsi'), {
        theme: document.documentElement.dataset.theme === 'light' ? 'outline' : 'filled_black',
        size:'medium', text:'signin_with', shape:'pill', locale:'zh-TW'});
    };
    if(window.google && google.accounts) return draw();
    const s = document.createElement('script');
    s.src = 'https://accounts.google.com/gsi/client';
    s.async = true; s.onload = draw;
    s.onerror = () => { acctMsg.textContent = '無法載入 Google 登入'; };
    document.head.appendChild(s);
  }
  async function onGoogleCredential(resp){
    try {
      const r = await api('login', {method:'POST', body:JSON.stringify({credential:resp.credential})});
      if(!r.ok) throw new Error();
      setUser(await r.json());
    } catch { acctMsg.textContent = '登入失敗，請再試一次'; }
  }
  async function initAccount(){
    try {
      if(typeof fetch !== 'function') return;
      const cfg = await (await api('config')).json();
      if(!cfg.accounts || !cfg.googleClientId) return;
      acct.enabled = true;
      document.getElementById('account').hidden = false;
      document.getElementById('side').hidden = false;
      document.getElementById('layout').classList.add('with-side');
      // The chart was sized for the full width; refit it to the narrower column.
      window.dispatchEvent(new Event('resize'));
      const r = await api('me');
      if(r.ok) setUser(await r.json());
      else { setUser(null); loadGoogleButton(cfg.googleClientId); }
    } catch { /* no API here: stay a plain static page */ }
    syncFav();
  }
  async function saveGroups(nextGroups, nextActive = acct.active){
    const before = acct.groups.map(g => ({name: g.name, codes: g.codes.slice()}));
    const beforeActive = acct.active;
    acct.groups = nextGroups;
    acct.active = Math.max(0, Math.min(nextActive, nextGroups.length - 1));
    acctMsg.textContent = '';
    saveActiveGroupName();
    renderChips(); syncFav();                    // optimistic; undone on failure
    try {
      const r = await api('favourites', {method:'PUT', body:JSON.stringify({groups:acct.groups})});
      if(!r.ok) throw new Error();
      acct.groups = normalizeGroups(await r.json());
      acct.active = Math.max(0, Math.min(acct.active, acct.groups.length - 1));
      saveActiveGroupName();
    } catch {
      acct.groups = before;
      acct.active = beforeActive;
      acctMsg.textContent = '自選儲存失敗';
    }
    renderChips(); syncFav();
  }
  function saveCurCodes(nextCodes){
    saveGroups(acct.groups.map((g, i) => i === acct.active ? {name: g.name, codes: nextCodes} : g));
  }
  favGroups.addEventListener('click', e=>{
    const b = e.target.closest('button[data-idx]'); if(!b) return;
    acct.active = +b.dataset.idx;
    saveActiveGroupName();
    acctMsg.textContent = '';
    closeGroupForms();
    renderChips(); syncFav();
  });
  btnGrpAdd.addEventListener('click', ()=>{
    if(!acct.user || acct.groups.length >= MAX_GROUPS) return;
    closeGroupForms();
    editMode = 'add';
    favEditInput.value = '';
    favEdit.hidden = false;
    favEditInput.focus();
  });
  btnGrpRen.addEventListener('click', ()=>{
    if(!acct.user) return;
    closeGroupForms();
    editMode = 'rename';
    favEditInput.value = curGroup().name;
    favEdit.hidden = false;
    favEditInput.focus();
    favEditInput.select();
  });
  document.getElementById('fav-edit-cancel').addEventListener('click', ()=>{
    acctMsg.textContent = '';
    closeGroupForms();
  });
  favEdit.addEventListener('submit', e=>{
    e.preventDefault();
    if(!acct.user || !editMode) return;
    const name = favEditInput.value.trim();
    if(!name){ acctMsg.textContent = '請輸入群組名稱'; return; }
    if(acct.groups.some((g, i) => g.name === name && (editMode === 'add' || i !== acct.active))){
      acctMsg.textContent = '已有相同名稱的群組'; return;
    }
    const mode = editMode;
    closeGroupForms();
    if(mode === 'add'){
      saveGroups([...acct.groups, {name, codes:[]}], acct.groups.length);
    } else if(name !== curGroup().name){
      saveGroups(acct.groups.map((g, i) => i === acct.active ? {name, codes: g.codes.slice()} : g));
    }
  });
  btnGrpDel.addEventListener('click', ()=>{
    if(!acct.user || acct.groups.length <= 1) return;
    closeGroupForms();
    const g = curGroup();
    if(!g.codes.length){
      saveGroups(acct.groups.filter((_, i) => i !== acct.active), Math.max(0, acct.active - 1));
      return;
    }
    favConfirmMsg.textContent = `刪除「${g.name}」（${g.codes.length} 檔）？`;
    favConfirm.hidden = false;
  });
  document.getElementById('fav-confirm-ok').addEventListener('click', ()=>{
    if(!acct.user || acct.groups.length <= 1) return;
    closeGroupForms();
    saveGroups(acct.groups.filter((_, i) => i !== acct.active), Math.max(0, acct.active - 1));
  });
  document.getElementById('fav-confirm-no').addEventListener('click', ()=>closeGroupForms());
  document.getElementById('btn-fav').addEventListener('click', ()=>{
    if(!S) return;
    if(!acct.user){ acctMsg.textContent = '請先登入再加入自選'; return; }
    const code = S.stock.code;
    const codes = curCodes();
    saveCurCodes(codes.includes(code) ? codes.filter(c=>c!==code) : [...codes, code]);
  });

  // Drag a chip to reorder the list. A mouse drags once it moves a few px; a
  // finger has to hold still for a moment first, so a swipe still scrolls the
  // chip row on a phone. The new order is saved when the chip is dropped.
  let drag = null, dropped = {b:null, at:0};
  const startDrag = () => {
    drag.on = true;
    drag.b.classList.add('dragging'); chips.classList.add('sorting');
    try { drag.b.setPointerCapture(drag.id); } catch {}
  };
  const endDrag = save => {
    if(!drag) return;
    clearTimeout(drag.t);
    if(drag.on){
      drag.b.classList.remove('dragging'); chips.classList.remove('sorting');
      dropped = {b:drag.b, at:performance.now()};
      const next = [...chips.querySelectorAll('button[data-code]')].map(b=>b.dataset.code);
      if(save && next.join() !== curCodes().join()) saveCurCodes(next);
      else renderChips();
    }
    drag = null;
  };
  chips.addEventListener('pointerdown', e=>{
    const b = e.target.closest('button[data-code]');
    if(!b || !acct.user || e.button || e.target.closest('.rm')) return;
    drag = {b, id:e.pointerId, x:e.clientX, y:e.clientY, on:false,
      t: e.pointerType === 'mouse' ? 0 : setTimeout(()=>{ if(drag) startDrag(); }, 300)};
  });
  chips.addEventListener('pointermove', e=>{
    if(!drag || e.pointerId !== drag.id) return;
    if(!drag.on){
      const moved = Math.hypot(e.clientX-drag.x, e.clientY-drag.y);
      if(e.pointerType === 'mouse'){ if(moved > 5) startDrag(); }
      else if(moved > 8) return endDrag(false);        // a swipe: let it scroll
      if(!drag.on) return;
    }
    const over = document.elementFromPoint(e.clientX, e.clientY);
    const t = over && over.closest('#chips button[data-code]');
    if(!t || t === drag.b) return;
    const r = t.getBoundingClientRect();
    const row = getComputedStyle(chips).flexDirection === 'row';
    const after = row ? e.clientX > r.left + r.width/2 : e.clientY > r.top + r.height/2;
    chips.insertBefore(drag.b, after ? t.nextSibling : t);
  });
  chips.addEventListener('pointerup', ()=>endDrag(true));
  chips.addEventListener('pointercancel', ()=>endDrag(false));
  // Once a finger drag has started, keep the row (and page) from scrolling.
  chips.addEventListener('touchmove', e=>{ if(drag && drag.on) e.preventDefault(); }, {passive:false});
  chips.addEventListener('contextmenu', e=>{ if(drag) e.preventDefault(); });
  document.getElementById('btn-logout').addEventListener('click', async ()=>{
    try { await api('logout', {method:'POST', body:'{}'}); } catch {}
    if(window.google && google.accounts) google.accounts.id.disableAutoSelect();
    setUser(null);
    try {
      const cfg = await (await api('config')).json();
      if(cfg.googleClientId) loadGoogleButton(cfg.googleClientId);
    } catch {}
  });
  initAccount();

  const want = location.hash.slice(1);
  const has_ = c => LIST.some(s=>s.code===c);
  show(has_(want) ? want : has_(DEFAULT_CODE) ? DEFAULT_CODE : LIST[0].code);
})();
