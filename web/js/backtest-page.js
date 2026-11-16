/**
 * 全市場回測 (backtest.html): draws the summary built by pipeline/build_market_backtest.js.
 *
 * Plain script, no module system: the page opens straight from file:// and
 * (for the market pages) from the single-file bundle.
 */
(function(){
  "use strict";

  const D = window.MARKET_BACKTEST;
  if(!D){
    const e = document.getElementById('error');
    e.innerHTML = '<strong>找不到全市場回測資料。</strong><br>請先執行 <code>python3 pipeline/fetch_stocks.py</code>，' +
      '再執行 <code>node pipeline/build_market_backtest.js</code> 產生 <code>data/market-backtest.js</code>。';
    e.hidden = false;
    document.getElementById('meta').textContent = '';
    return;
  }

  const { COLORS, has, nf, sgn, pct, cls, fd, segHandler, initTheme, staleNote } = window.TWF;
  const colorOf = v => !has(v) || v===0 ? COLORS.ink3 : v>0 ? COLORS.up : COLORS.down;

  const view = {h:20, rel:false};
  const factors = () => D.views[`${view.rel?'rel':'raw'}-${view.h}`] || [];
  const narrow = () => document.getElementById('app').clientWidth < 720;

  document.getElementById('meta').textContent =
    `${nf(D.stocks)} 檔上市櫃股票（不含 ETF）· ${fd(D.span[0])} – ${fd(D.span[1])} · ` +
    `因子累計 ${D.lookback} 日、均線 MA${D.ma} · 更新於 ${D.generatedAt.replace('T',' ')}`;
  document.getElementById('app').hidden = false;

  const charts = {};
  const chartOf = id => charts[id] || (charts[id] = echarts.init(document.getElementById(id), null, {renderer:'canvas'}));
  const sizeTo = (id, h) => {
    const el = document.getElementById(id);
    if(parseInt(el.style.height,10) !== h){ el.style.height = h + 'px'; chartOf(id).resize(); }
  };
  const tip = () => ({
    trigger:'item', confine:true, backgroundColor:COLORS.surface, borderColor:COLORS.line,
    textStyle:{color:COLORS.ink, fontSize:12}, extraCssText:'box-shadow:none;border-radius:8px;'
  });
  const row = (k, v) => `<div style="display:flex;justify-content:space-between;gap:16px">` +
    `<span style="color:${COLORS.ink3}">${k}</span><span style="font-variant-numeric:tabular-nums">${v}</span></div>`;
  const axisText = {color:COLORS.ink3, fontSize:11};
  const zero = {silent:true, symbol:'none', data:[{xAxis:0}], lineStyle:{color:COLORS.ink4, width:1, type:'solid'}, label:{show:false}};

  // ── 1. Per-stock IC distribution ─────────────────────────
  function drawIC(){
    const fs = factors(), n = narrow();
    sizeTo('c-ic', 40 + fs.length * 44);
    const labels = fs.map(f => f.label);
    const ext = Math.max(0.2, ...fs.flatMap(f => f.box.map(v => Math.abs(v || 0)))) ;
    const lim = Math.ceil(ext * 20) / 20;
    chartOf('c-ic').setOption({
      animation:false,
      grid:{left:n?96:110, right:n?40:28, top:8, bottom:28},
      tooltip:{...tip(), formatter:p=>{
        const f = fs[p.dataIndex];
        return `<div style="font-weight:600;margin-bottom:4px">${f.label}</div>` +
          row('平均 IC', sgn(f.meanIC,3)) + row('中位數', sgn(f.box[2],3)) +
          row('25–75%', `${sgn(f.box[1],3)} ~ ${sgn(f.box[3],3)}`) +
          row('10–90%', `${sgn(f.box[0],3)} ~ ${sgn(f.box[4],3)}`) +
          row('IC > 0 的股票', nf(f.posShare*100,0) + '%') + row('股票數', nf(f.stocks));
      }},
      xAxis:{type:'value', min:-lim, max:lim, axisLabel:{...axisText, formatter:v=>sgn(v,2)},
        splitLine:{lineStyle:{color:COLORS.line2}}, axisLine:{show:false}},
      yAxis:{type:'category', data:labels, inverse:true, axisTick:{show:false},
        axisLine:{show:false}, axisLabel:{color:COLORS.ink2, fontSize:narrow()?11.5:12.5}},
      series:[
        {type:'boxplot', data:fs.map(f => f.box), boxWidth:[10,18],
          itemStyle:{color:COLORS.surface2, borderColor:COLORS.ink3, borderWidth:1.2},
          emphasis:{itemStyle:{borderColor:COLORS.ink, borderWidth:1.5}}, markLine:zero},
        {type:'scatter', data:fs.map((f,i) => ({value:[f.meanIC, i], itemStyle:{color:colorOf(f.meanIC)}})),
          symbolSize:10, itemStyle:{borderColor:COLORS.surface, borderWidth:2}, z:5,
          label:{show:true, position:'right', distance:8, color:COLORS.ink2, fontSize:11,
            formatter:p=>sgn(fs[p.dataIndex].meanIC,3)}}
      ]
    }, true);
  }

  // ── 2. Average quintile returns, one small chart per factor ──
  function drawQ(){
    const fs = factors(), n = narrow(), cols = n ? 2 : 4, rows = Math.ceil(fs.length / cols);
    const cellH = 150, gapT = 30, top0 = 6;
    sizeTo('c-q', top0 + rows * (cellH + gapT) + 6);
    const w = 100 / cols;
    // Each factor on its own scale: the shape across Q1→Q5 is the reading,
    // and one factor's level (主力 covers a single year) must not flatten the rest
    const limOf = f => {
      const v = Math.max(0.005, ...f.quintiles.map(v => Math.abs(v || 0))) * 1.15;
      const step = v <= 0.02 ? 0.005 : v <= 0.06 ? 0.01 : 0.05;
      return Math.ceil(v / step) * step;
    };
    const grid = [], xAxis = [], yAxis = [], series = [], title = [];
    fs.forEach((f, i) => {
      const c = i % cols, r = Math.floor(i / cols);
      const top = top0 + r * (cellH + gapT) + gapT;
      grid.push({left:(c*w + (n?11:4.5))+'%', width:(w - (n?14:6.5))+'%', top, height:cellH - 26});
      title.push({text:f.label, left:(c*w+(n?2:1.2))+'%', top:top - 24,
        textStyle:{color:COLORS.ink2, fontSize:12.5, fontWeight:500}});
      xAxis.push({type:'category', gridIndex:i, data:['Q1','Q2','Q3','Q4','Q5'], axisTick:{show:false},
        axisLine:{lineStyle:{color:COLORS.ink4}}, axisLabel:{...axisText, fontSize:10.5}});
      yAxis.push({type:'value', gridIndex:i, min:-limOf(f), max:limOf(f), interval:limOf(f),
        axisLabel:{...axisText, fontSize:10, formatter:v=>sgn(v*100,1)+'%'},
        splitLine:{lineStyle:{color:COLORS.line2}}});
      series.push({type:'bar', xAxisIndex:i, yAxisIndex:i, barWidth:'52%',
        data:f.quintiles.map(v => ({value:v, itemStyle:{color:colorOf(v),
          borderRadius: has(v) && v < 0 ? [0,0,3,3] : [3,3,0,0]}})),
        label:{show:!n, position:'top', color:COLORS.ink3, fontSize:10,
          formatter:p=>has(p.value) ? sgn(p.value*100,1) : ''},
        tooltip:{formatter:p=>`<div style="font-weight:600;margin-bottom:4px">${f.label} · ${p.name}</div>` +
          row(`往後 ${view.h} 日平均報酬`, pct(p.value)) +
          (p.dataIndex === 4 ? row('Q5 − Q1（中位數）', pct(f.spread)) + row('Q5 勝率', nf(f.hit*100,0)+'%') : '')}});
    });
    chartOf('c-q').setOption({animation:false, tooltip:tip(), title, grid, xAxis, yAxis, series}, true);
  }

  // ── 3. Cross-sectional IC by month, heatmap ──────────────
  function drawXS(){
    const fs = factors(), n = narrow();
    const months = [...new Set(fs.flatMap(f => f.cross.months.map(m => m[0])))].sort();
    sizeTo('c-xs', 36 + fs.length * (n ? 26 : 30));
    const data = [];
    fs.forEach((f, y) => f.cross.months.forEach(([m, v]) => data.push([months.indexOf(m), y, v])));
    chartOf('c-xs').setOption({
      animation:false,
      grid:{left:n?96:110, right:n?8:16, top:6, bottom:28},
      tooltip:{...tip(), formatter:p=>`<div style="font-weight:600;margin-bottom:4px">${fs[p.value[1]].label} · ${months[p.value[0]].replace('-','/')}</div>` +
        row('橫斷面 IC（月平均）', sgn(p.value[2],3))},
      xAxis:{type:'category', data:months, splitArea:{show:false}, axisTick:{show:false},
        axisLine:{show:false}, axisLabel:{...axisText, interval:0,
          formatter:(m, i)=> m.endsWith('-01') || i === 0 ? m.slice(0,4) : ''}},
      yAxis:{type:'category', data:fs.map(f => f.label), inverse:true, axisTick:{show:false},
        axisLine:{show:false}, axisLabel:{color:COLORS.ink2, fontSize:narrow()?11.5:12.5}},
      visualMap:{show:false, min:-0.15, max:0.15, dimension:2, calculable:false,
        inRange:{color:[COLORS.down, COLORS.mid, COLORS.up]}},
      series:[{type:'heatmap', data, itemStyle:{borderColor:COLORS.surface, borderWidth:2, borderRadius:2},
        emphasis:{itemStyle:{borderColor:COLORS.ink, borderWidth:1}}}]
    }, true);
  }

  // ── 4. Table ──────────────────────────────────────────────
  function drawTable(){
    const fs = factors();
    document.getElementById('t-hint').textContent =
      `往後 ${view.h} 日 · ${view.rel ? '相對加權指數' : '原始報酬'}`;
    const head = '<thead><tr><th>因子</th><th>平均 IC</th><th>IC &gt; 0 的股票</th><th>橫斷面 IC</th>' +
      '<th>Q5 − Q1 中位數</th><th>Q5 勝率</th><th>股票數</th></tr></thead>';
    const body = fs.map(f => `<tr data-key="${f.key}">` +
      `<td data-col="label">${f.label}<span class="def">${f.def}</span></td>` +
      `<td data-col="ic" class="${cls(f.meanIC)}">${sgn(f.meanIC,3)}</td>` +
      `<td data-col="pos">${has(f.posShare) ? nf(f.posShare*100,0)+'%' : '—'}</td>` +
      `<td data-col="xs" class="${cls(f.cross.meanIC)}">${sgn(f.cross.meanIC,3)}</td>` +
      `<td data-col="spread" class="${cls(f.spread)}">${pct(f.spread)}</td>` +
      `<td data-col="hit">${has(f.hit) ? nf(f.hit*100,0)+'%' : '—'}</td>` +
      `<td data-col="n">${nf(f.stocks)}</td></tr>`).join('');
    document.getElementById('t-sum').innerHTML = head + `<tbody>${body}</tbody>`;
  }

  function render(){
    document.getElementById('note').textContent =
      `報酬 = 訊號日（籌碼於收盤後公布）的次一交易日開盤進場、第 ${view.h} 個交易日收盤出場` +
      (view.rel ? '，扣除同期加權指數報酬（上櫃股票亦同）' : '，原始報酬') +
      `。個股統計沿用個股頁回測面板：每檔股票的有效樣本（n ÷ 持有天數）低於 10 的因子不計入；` +
      `五分位以各股全樣本切分，用於描述過去，並非模擬交易。橫斷面 IC 需當日至少 30 檔股票同時有資料。` +
      `主力僅追蹤清單內股票、約近 12 個月；股東人數與大戶持股比為每週集保資料，約自 2023 年中起。` +
      `相鄰區間重疊，不提供顯著性檢定。`;
    drawIC(); drawQ(); drawXS(); drawTable();
  }

  segHandler('seg-h', v=>{ view.h = +v; }, render);
  segHandler('seg-rel', v=>{ view.rel = v === 'rel'; }, render);

  let resizeT;
  window.addEventListener('resize', ()=>{
    clearTimeout(resizeT);
    resizeT = setTimeout(()=>{ Object.values(charts).forEach(c=>c.resize()); render(); }, 150);
  });

  initTheme(document.getElementById('btn-theme'), render);
  staleNote(D.span[1]);

  render();
})();
