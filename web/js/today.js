/**
 * 大盤今日 (index.html): the latest session's tiles above the shared market chart.
 *
 * Plain script, no module system: the page opens straight from file:// and
 * (for the market pages) from the single-file bundle.
 */
(function(){
  "use strict";
  const { has, nf, sgn, yi, sgnYi, fd, esc, segHandler } = window.TWF;
  const MARGIN_CALL = window.MarketChart.MARGIN_CALL;

  const rows = window.TAIEX_DATA;
  const META = window.TAIEX_META || {};
  if(!Array.isArray(rows) || !rows.length){ window.TWF.showNoData(); return; }
  const N = rows.length;

  // The newest session with a value for `key` (or for f(row)). Chip data is
  // published hours after the close and on its own schedule, so each tile
  // reads its own latest figure and says so when it lags the index.
  // Tiles read as of session `at`: the newest one, or the one clicked on the
  // chart, so every "latest" below means latest on or before it.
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
  // The previous session's value, or null when it is missing (never diff across a gap).
  const prev = (hit, f) => {
    if(!hit || hit.i === 0) return null;
    const v = f(rows[hit.i-1]);
    return has(v) ? v : null;
  };
  const tile = (k, v, n, c='', small=false) =>
    `<div class="kpi"><div class="k">${k}</div>` +
    `<div class="v num ${small?'sm ':''}${c}">${v}</div><div class="n num">${n||''}</div></div>`;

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
    const avg5 = t && t.i >= 5 ? sumBack(r=>r.turnoverYi, t.i-1, 5) / 5 : null;
    let peak = -Infinity, peakAt = null;
    for(let i=0;i<=at;i++){ const r = rows[i];
      if(has(r.close) && r.close > peak){ peak = r.close; peakAt = r.date; } }
    const dd = c && peak > 0 ? (c.v - peak) / peak * 100 : null;
    document.getElementById('t-index').innerHTML = [
      tile('加權指數', c ? nf(c.v,2) : '—',
        chg===null ? '' : `<span class="${cls(chg)}">${sgn(chg,2)}（${sgn(chgPct,2)}%）</span>`),
      tile('成交金額', t ? yi(t.v,0) : '—',
        (avg5 ? `前 5 日均 ${nf(avg5,0)} 億 · <span class="${cls(t.v-avg5)}">${sgn((t.v/avg5-1)*100,1)}%</span>` : '') + lag(t)),
      tile('距收盤歷史高點', dd===null ? '—' : (dd===0 ? '創新高' : sgn(dd,2)+'%'),
        peakAt ? `${fd(peakAt)} · <a href="drawdown.html">修正波段 →</a>` : '', dd<0 ? 'neg' : dd===0 ? 'pos' : '')
    ].join('');

    // ── 三大法人
    document.getElementById('t-flow').innerHTML = desks.map(([label, f])=>{
      const h = lastOf(f);
      const s5 = h ? sumBack(f, h.i, 5) : null;
      return tile(label, h ? sgnYi(h.v,1) : '—',
        (s5===null ? '' : `近 5 日 <span class="${cls(s5)}">${sgnYi(s5,0)}</span>`) + lag(h),
        h ? cls(h.v) : '', true);
    }).join('');

    // ── 融資
    const m = lastOf('marginBalanceYi'), pm = prev(m, r=>r.marginBalanceYi);
    const mChg = m && pm!==null ? m.v - pm : null;
    const mx = lastOf('marginBalanceExEtfYi'), pmx = prev(mx, r=>r.marginBalanceExEtfYi);
    const mxChg = mx && pmx!==null ? mx.v - pmx : null;
    const ra = lastOf('marginRatio'), rx = lastOf('marginRatioExEtf');
    const tally = marginCall();
    // The tally is dated on its own when it is not the tiles' session.
    const mcLag = tally && tally.date !== latestDate
      ? ` <span class="lag">· 資料日 ${fd(tally.date).slice(5)}</span>` : '';
    document.getElementById('t-margin').innerHTML = [
      tile('融資餘額（排除 ETF）',
        m ? yi(m.v,0) + (mx ? paren(nf(mx.v,0)) : '') : '—',
        (mChg===null ? '' : `較前日 <span class="${cls(mChg)}">${sgnYi(mChg,1)}</span>`) +
        (mxChg===null ? '' : paren(`<span class="${cls(mxChg)}">${sgn(mxChg,1)}</span>`)) + lag(m), '', true),
      tile('融資維持率',
        ra ? `${nf(ra.v,1)}%` : '—',
        (rx ? `排除 ETF ${nf(rx.v,1)}% · ` : '') + `追繳線 ${MARGIN_CALL}%` + lag(ra),
        ra && ra.v < MARGIN_CALL ? 'neg' : '', true),
      tile(`維持率低於 ${MARGIN_CALL}% 檔數`,
        tally ? nf(tally.below,0) + ` <span class="paren">/ ${nf(tally.n,0)}</span>` : '—',
        (tally && tally.chg!==null ? `較前日 <span class="${cls(tally.chg)}">${sgn(tally.chg,0)}</span>` : '') +
        mcLag, '', true)
    ].join('');

    // ── 期貨
    const fu = lastOf('foreignTxNetOI'), pf = prev(fu, r=>r.foreignTxNetOI);
    const fChg = fu && pf!==null ? fu.v - pf : null;
    // Twenty sessions back: about a month of repositioning.
    const back = fu && fu.i >= 20 && has(rows[fu.i-20].foreignTxNetOI) ? rows[fu.i-20] : null;
    const f20 = back ? fu.v - back.foreignTxNetOI : null;
    document.getElementById('t-fut').innerHTML = [
      tile('外資台指期淨未平倉', fu ? nf(fu.v,0)+' 口' : '—',
        (fChg===null ? '' : `較前日 <span class="${cls(fChg)}">${sgn(fChg,0)} 口</span>`) + lag(fu),
        fu ? cls(fu.v) : '', true),
      tile('近 20 日增減', f20===null ? '—' : sgn(f20,0)+' 口',
        back ? `自 ${fd(back.date)}` : '', cls(f20), true)
    ].join('');
  }

  const backBtn = document.getElementById('btn-latest');
  function renderMeta(){
    document.getElementById('meta').textContent =
      `${fd(latestDate)} 收盤` + (at !== newest ? '（點選的交易日）' : '') + ' · ' +
      (META.generatedAt ? `更新於 ${META.generatedAt.replace('T',' ')}` : `${N} 個交易日`);
    backBtn.hidden = at === newest;
  }
  renderMeta();

  // Daily chip highlights from optional data/screener.js (stocks only, non-ETF).
  function renderFocus(){
    const S = window.SCREENER;
    const box = document.getElementById('focus');
    if(!box || !S || !Array.isArray(S.rows) || !S.rows.length) return;
    const idx = Object.fromEntries(S.cols.map((c, i) => [c, i]));
    const stocks = [];
    let up = 0, down = 0, flat = 0;
    for(const a of S.rows){
      const code = a[idx.code];
      if(!code || /^00/.test(code)) continue;
      const close = a[idx.close], chgPct = a[idx.chgPct], f1 = a[idx.f1], t1 = a[idx.t1];
      if(has(chgPct)){ if(chgPct > 0) up++; else if(chgPct < 0) down++; else flat++; }
      stocks.push({
        code, name: a[idx.name] || '', chgPct,
        fAmt: has(close) && has(f1) ? f1 * close / 1e5 : null,
        tAmt: has(close) && has(t1) ? t1 * close / 1e5 : null
      });
    }
    if(!stocks.length) return;
    document.getElementById('focus-breadth').textContent =
      `${fd(S.date)} 上市櫃股票 · 上漲 ${nf(up)} · 下跌 ${nf(down)} · 平盤 ${nf(flat)} 檔`;
    const lists = [
      { title:'外資買超金額', href:'screener.html#f-buy-amt',  key:'fAmt', dir:-1, keep:v => v > 0 },
      { title:'外資賣超金額', href:'screener.html#f-sell-amt', key:'fAmt', dir: 1, keep:v => v < 0 },
      { title:'投信買超金額', href:'screener.html#t-buy-amt',  key:'tAmt', dir:-1, keep:v => v > 0 },
      { title:'投信賣超金額', href:'screener.html#t-sell-amt', key:'tAmt', dir: 1, keep:v => v < 0 }
    ];
    document.getElementById('focus-grid').innerHTML = lists.map(l => {
      const top = stocks.filter(r => has(r[l.key]) && l.keep(r[l.key]))
        .sort((a, b) => (a[l.key] - b[l.key]) * l.dir)
        .slice(0, 5);
      const body = top.length ? top.map(r =>
        `<a class="focus-row" href="stock.html#${encodeURIComponent(r.code)}">` +
        `<span class="code">${esc(r.code)}</span><span class="nm">${esc(r.name)}</span>` +
        `<span class="chg ${cls(r.chgPct)}">${has(r.chgPct) ? sgn(r.chgPct, 1) + '%' : ''}</span>` +
        `<span class="amt ${cls(r[l.key])}">${sgn(r[l.key], 1)} 億</span></a>`).join('')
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

  // Clicking a session on the chart reads the tiles as of that day; the
  // button (or clicking the newest bar) goes back.
  function show(i){
    setAt(i);
    renderMeta();
    renderTiles();
    mc.mark(at === newest ? null : at);
  }
  const mc = window.MarketChart.create({
    el: document.getElementById('chart'), rows, futures: true, ma: true, periods: true,
    onPick: i => {
      show(i);
      // Bring the tiles back into view only when they have scrolled off.
      const g = document.querySelector('.groups');
      if(g.getBoundingClientRect().bottom < 0) g.scrollIntoView(window.TWF.scrollOpts());
    }
  });
  backBtn.addEventListener('click', ()=>show(newest));
  window.TWF.staleNote(rows[rows.length-1].date);

  // Quick range buttons: keep pressed state in sync with initial view and clear
  // when the user picks a custom window by dragging or via the start-date box.
  const initMonths = window.TWF.isNarrow() ? 3 : 6;
  const setRangeBtn = m => document.querySelectorAll('#seg-range button').forEach(b =>
    b.setAttribute('aria-pressed', String(m !== null && +b.dataset.v === m)));
  segHandler('seg-range', v => {
    const m = +v;
    mc.setView(m > 0 ? mc.latest(m) : null);
  }, () => mc.render());
  mc.chart.on('dataZoom', () => setRangeBtn(null));
  setRangeBtn(initMonths);
  // Opens on the last six months: recent enough to read the day's bars,
  // long enough to see the trend they sit in. A phone gets three, so the
  // candles stay wide enough to read; a sideways swipe pans back from there.
  mc.setView(mc.latest(initMonths));
  mc.render();

  window.TWF.initTheme(document.getElementById('btn-theme'), ()=>{
    renderTiles();
    mc.render();
    if(window.USMarket) window.USMarket.redraw();
  });
  requestAnimationFrame(()=>mc.chart.resize());
})();
