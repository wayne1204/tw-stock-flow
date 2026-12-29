/**
 * The TAIEX chart stack shared by index.html (大盤今日) and drawdown.html
 * (大盤修正波段): the index (K bars), turnover, the selected 法人 desk's daily
 * and cumulative net, margin change / balance / maintenance ratio and,
 * optionally, foreign net open interest in TAIEX futures - all on one x-axis.
 *
 * Correction episodes are the drawdown page's business. The chart only asks
 * for them through opts.bands() so it can shade them and name them in the
 * tooltip; with no bands it is a plain market chart.
 *
 *   const mc = MarketChart.create({el, rows, futures, ma, periods, bands, onEtf, afterRender});
 *   mc.setView(range|null); mc.render();
 *   mc.mark(i|null); mc.reveal(i);
 *
 * opts.periods adds a 日 / 週 / 月 switch (#seg-period) that redraws every panel
 * from weekly (toWeekly) or monthly (toMonthly) bars. Only for a page without
 * bands: episodes are placed by daily index. Indices crossing the API (onPick,
 * mark, reveal) stay daily.
 *
 * Needs common.js (window.TWF) and ECharts loaded first.
 */
(function(){
  "use strict";
  const { barWidth, alpha, COLORS, BAND, CHART_FONT, chartTooltip, axisPointerLabel, nf, sgn, yi, sgnYi, fd, isNarrow, isCoarse, segHandler, touchPan } = window.TWF;

  // Individual positions get a margin call below this; the market-wide ratio
  // nearing it is when forced selling shows up.
  const MARGIN_CALL = 130;

  const has = v => v!==null && v!==undefined;
  // Monday of the week `iso` falls in, as YYYY-MM-DD.
  function weekOf(iso){
    const d = new Date(iso + 'T00:00:00Z');
    d.setUTCDate(d.getUTCDate() - (d.getUTCDay() + 6) % 7);
    return d.toISOString().slice(0,10);
  }
  // Calendar month of `iso`, as YYYY-MM.
  const monthOf = iso => iso.slice(0, 7);
  // Default look-back range (months) for each K-line period.
  const PERIOD_DEFAULT_MONTHS = { D: 3, W: 12, M: 60 };
  // Flows (turnover, desk net) add up over the week/month; levels (margin, ratio,
  // futures position) are the period's last published figure, the way a period
  // close is. A field missing all period stays null, never 0.
  const WEEK_SUM  = [
    'turnoverYi','foreignNetYi','trustNetYi','dealerNetYi',
    'dealerPropNetYi','dealerHedgeNetYi','tpexTurnoverYi',
    'tpexForeignNetYi','tpexTrustNetYi','tpexDealerNetYi',
    'tpexDealerPropNetYi','tpexDealerHedgeNetYi','sblShortSellLots'
  ];
  const WEEK_LAST = [
    'marginBalanceYi','marginBalanceExEtfYi','marginRatio','marginRatioExEtf',
    'foreignTxNetOI','marginLots','shortBalanceLots','sblShortBalanceLots',
    'dayTradePct','trustTxNetOI','dealerTxNetOI','foreignTxLongOI','foreignTxShortOI',
    'trustTxLongOI','trustTxShortOI','dealerTxLongOI','dealerTxShortOI',
    'tpexClose','tpexMarginBalanceYi','tpexDayTradePct'
  ];
  // Daily rows -> one bar per calendar bucket (`keyFn`), dated by its last
  // session, with `from` (first session's date) and `first`/`last` (daily indices).
  function aggregate(rows, keyFn){
    const out = [];
    let b = null, key = null;
    rows.forEach((r, i) => {
      const k = keyFn(r.date);
      if(k !== key){
        key = k;
        b = {from:r.date, first:i, open:null, high:null, low:null, close:null};
        for(const f of WEEK_SUM.concat(WEEK_LAST)) b[f] = null;
        out.push(b);
      }
      b.date = r.date; b.last = i;
      if(has(r.open) && !has(b.open)) b.open = r.open;
      if(has(r.high)) b.high = has(b.high) ? Math.max(b.high, r.high) : r.high;
      if(has(r.low))  b.low  = has(b.low)  ? Math.min(b.low,  r.low)  : r.low;
      if(has(r.close)) b.close = r.close;
      for(const f of WEEK_SUM) if(has(r[f])) b[f] = +((b[f] || 0) + r[f]).toFixed(2);
      for(const f of WEEK_LAST) if(has(r[f])) b[f] = r[f];
    });
    return out;
  }
  const toWeekly  = rows => aggregate(rows, weekOf);
  const toMonthly = rows => aggregate(rows, monthOf);

  function create(opts){
    const baseDaily = opts.rows.slice();
    const baseDailyLen = baseDaily.length;
    const baseLastDate = baseDailyLen ? baseDaily[baseDailyLen - 1].date : '';
    let daily = baseDaily.slice();
    const ids = Object.assign({desk:'seg-desk', etf:'seg-etf', futDesk:'seg-fut-desk',
                               period:'seg-period', start:'zoom-start'},
                              opts.ids || {});
    const bands = opts.bands || (() => null);
    const gap    = v => (v===null||v===undefined) ? '-' : v;   // '-' renders as a gap in ECharts
    // The bars on screen: the daily rows, or weekly ones built from them. Every
    // series below is derived from `rows` in derive(), so a period switch
    // rebuilds them all. viewOf maps a daily index to the bar holding it.
    let period = 'D';
    let rows, dates, N, viewOf, turn;
    let desk = 'foreign';          // which desk the two flow panels show
    let marked = null;             // session picked via opts.onPick, drawn as a rule
    const markedLine = () => marked === null ? {data:[]} : {silent:true, symbol:'none',
      data:[{xAxis: dates[marked]}], lineStyle:{color:COLORS.pointer, width:1.5, type:'solid'},
      label:{show:false}};

    // TWSE publishes three institutional desks. Only one is plotted at a time:
    // three overlapping bar series across 1,800 sessions is unreadable, and the
    // palette is validated for the hues already in use — a fourth and fifth
    // categorical colour would need re-validating for CVD separation. The
    // selector keeps it to one series, so no new hue is introduced at all.
    // 合計 sums whichever desks reported that day, and is missing only when all
    // three are — the same "no fake zeros" rule the single-desk series follow.
    const net = k => r => r[k];
    const DESKS = {
      foreign:     {val:net('foreignNetYi'),     label:'外資'},
      trust:       {val:net('trustNetYi'),       label:'投信'},
      dealer:      {val:net('dealerNetYi'),      label:'自營商'},
      dealerProp:  {val:net('dealerPropNetYi'),  label:'自營自行'},
      dealerHedge: {val:net('dealerHedgeNetYi'), label:'自營避險'},
      total:  {val:r=>{
        const vs = ['foreignNetYi','trustNetYi','dealerNetYi']
          .map(k=>r[k]).filter(v=>v!==null&&v!==undefined);
        return vs.length ? +vs.reduce((a,b)=>a+b,0).toFixed(2) : null;
      }, label:'三大法人'}
    };
    const deskFlow = () => rows.map(r=>gap(DESKS[desk].val(r)));
    let fgn;

    const FUT_DESKS = {
      foreign: {key:'foreignTxNetOI', long:'foreignTxLongOI', short:'foreignTxShortOI', label:'外資台指期淨未平倉'},
      trust:   {key:'trustTxNetOI',   long:'trustTxLongOI',   short:'trustTxShortOI',   label:'投信台指期淨未平倉'},
      dealer:  {key:'dealerTxNetOI',  long:'dealerTxLongOI',  short:'dealerTxShortOI',  label:'自營商台指期淨未平倉'}
    };
    let futDesk = 'foreign';

    // The margin view: as published, or with the ETF slice taken out. TWSE
    // gives the loan only as a market total, so the ETF part is the pipeline's
    // estimate and starts with the ratio series (2017); a day without it is a gap.
    // Everything margin-related (panels, tooltip, and the page's KPIs and
    // episode metrics via mrows()) reads `mrows`, so one switch moves it all.
    let etf = 'incl';
    let rowsExEtf, mrows;
    let mgn, mRatio, mgnChg;
    function buildMargin(){
      mrows = etf === 'excl' ? rowsExEtf : rows;
      mgn    = mrows.map(r=>gap(r.marginBalanceYi));
      mRatio = mrows.map(r=>gap(r.marginRatio));
      // Day-on-day margin change. A missing day on either side leaves a gap
      // rather than diffing across it.
      mgnChg = mrows.map((r,i)=>{
        const m0 = i>0 ? mrows[i-1].marginBalanceYi : null, m1 = r.marginBalanceYi;
        return (m0===null||m0===undefined||m1===null||m1===undefined) ? null : +(m1-m0).toFixed(2);
      });
    }

    // Net open interest in 臺股期貨 (contracts). TAIFEX serves ~3 years,
    // so earlier sessions are gaps.
    let futOI;
    function buildFut(){
      const fk = FUT_DESKS[futDesk].key;
      futOI = rows.map(r=>gap(r[fk]));
    }

    // Cumulative desk net, rebased to the start of whatever window is in view.
    // Anchoring it to the series start would make the line inside a zoomed
    // window read as a slice of a years-long total — the level would be
    // dominated by history and the shape of the window itself squeezed flat.
    // Restarting at zero on the left edge answers the question actually being
    // asked: how much did this desk buy or sell *during this stretch*.
    // A missing day counts as no change, so the line stays continuous.
    let cumBase = 0;
    function buildCum(from){
      const val = DESKS[desk].val;
      let s = 0;
      return rows.map((r, i) => {
        if(i < from) return '-';                 // outside the window: draw nothing
        s += (val(r) || 0);
        return +s.toFixed(2);
      });
    }
    let cumView;
    const deskName = () => DESKS[desk].label;
    const cumTitle = () => cumBase > 0
      ? `${deskName()}累計買賣超（億元，自 ${fd(dates[cumBase])} 起算）`
      : `${deskName()}累計買賣超（億元，自期初起算）`;

    // Current x-range, as data indices. render() re-applies this on every
    // setOption — without it, notMerge:true would silently reset the view to
    // the full range every time the chart is rebuilt.
    let zoomRange = null;   // null = show everything
    // The last `months` calendar months of sessions.
    function latest(months){
      const from = new Date(dates[N-1]);
      from.setUTCMonth(from.getUTCMonth() - months);
      const s = dates.findIndex(d => d > from.toISOString().slice(0,10));
      return s > 0 ? {s, e:N-1} : null;
    }

    // ECharts candlestick wants [open, close, low, high] — note that order.
    let ohlc;

    // Moving averages over the K-bars when the page asks for them (opts.ma),
    // the same MA5/20/60/240 set as the stock page — of bars, so on the weekly
    // chart MA5 is five weeks. A window with a missing close is a gap, not an
    // average of fewer sessions.
    const MA_N = opts.ma ? [5, 20, 60, 240] : [];
    const maData = {};
    function buildMa(){
      for(const n of MA_N){
        let s = 0, miss = 0;
        maData[n] = rows.map((r, i) => {
          const c = r.close;
          if(c===null||c===undefined) miss++; else s += c;
          if(i >= n){
            const o = rows[i-n].close;
            if(o===null||o===undefined) miss--; else s -= o;
          }
          return i < n-1 || miss ? '-' : +(s/n).toFixed(2);
        });
      }
    }

    // Everything that reads `rows`, rebuilt for the period in view.
    function derive(){
      rows = period === 'W' ? toWeekly(daily) : period === 'M' ? toMonthly(daily) : daily;
      dates = rows.map(r=>r.date);
      N = rows.length;
      viewOf = new Array(daily.length);
      rows.forEach((r, v) => {
        const a = period === 'D' ? v : r.first, b = period === 'D' ? v : r.last;
        for(let i=a;i<=b;i++) viewOf[i] = v;
      });
      turn   = rows.map(r=>gap(r.turnoverYi));
      fgn    = deskFlow();
      rowsExEtf = rows.map(r=>({...r,
        marginBalanceYi: r.marginBalanceExEtfYi ?? null, marginRatio: r.marginRatioExEtf ?? null}));
      buildMargin();
      buildFut();
      ohlc = rows.map(r =>
        (r.open===null||r.close===null||r.low===null||r.high===null)
          ? '-' : [r.open, r.close, r.low, r.high]);
      buildMa();
      cumBase = 0;
      cumView = buildCum(0);
    }
    // Daily index of a bar's last session, and of a bar's first.
    const lastDaily  = v => period === 'D' ? v : rows[v].last;
    const firstDaily = v => period === 'D' ? v : rows[v].first;
    derive();
    // Lines the user switched off in the MA legend; kept across rebuilds.
    let maOn = {};

    const chart = echarts.init(opts.el, null, {renderer:'canvas'});

    // Stacked panels on one shared x-axis. Daily and cumulative desk net live
    // in separate panels rather than sharing one plot with two y-scales — a
    // dual-axis chart makes the crossings look meaningful when they are an
    // artifact of the scaling.
    // On desktop the whole stack is sized to the window, so price, turnover,
    // flows and margin can be read in one screen without scrolling between
    // them. Phones get the same panels, just tighter: a 70px y-axis gutter
    // eats a fifth of a 390px screen, and the full stack needs the page to
    // scroll rather than each panel being squashed.
    const NAMES = ['加權指數','成交金額（億元）','買賣超（億元）',
                   '累計買賣超（億元）','融資增減（億元）','融資餘額（億元）','融資維持率（%）']
      .concat(opts.futures ? ['外資台指期淨未平倉（口）'] : []);
    const CUM = 3;                 // computed title: desk name + rebase date
    const FLOW = 2;                // computed title: desk name
    const MGN_CHG = 4, MGN = 5, MGN_RATIO = 6;
    const FUT = opts.futures ? 7 : -1;
    const MARGIN_PANELS = [MGN_CHG, MGN, MGN_RATIO];
    const etfTag = () => etf === 'excl' ? '（排除 ETF）' : '';
    const periodTag = () => period === 'W' ? ' · 週' : period === 'M' ? ' · 月' : '';
    const panelTitle = (i, name) => (i===CUM ? cumTitle() : i===FLOW ? deskName()+name
      : i===FUT ? FUT_DESKS[futDesk].label + '（口）'
      : MARGIN_PANELS.includes(i) && etf === 'excl' ? name + ' · 排除 ETF' : name)
      + (i===0 ? periodTag() : '');
    // Window height taken by the page around the chart (panel head, summary
    // bar, legend) on desktop.
    const reserve = opts.reserve ?? 150;

    const hasMultiFut = !!(opts.futures && daily.some(r => has(r.trustTxNetOI) || has(r.dealerTxNetOI)));

    function layout(){
      const narrow = isNarrow();
      const coarse = isCoarse ? isCoarse() : false;
      const small = narrow || coarse;
      const floatPanels = new Set([FLOW, MGN_CHG]);
      if(hasMultiFut && FUT >= 0) floatPanels.add(FUT);
      const baseGap = small ? 36 : 36;
      const floatGap = 60;
      const top0   = narrow ? 30  : 28;
      const foot   = narrow ? 34  : 44;      // room for the zoom slider
      let mainH = 228, subH = 70;
      if(!narrow){
        // Solve top0 + main + subs*(sub+gap) + foot = avail for subH, then give
        // the primary index panel 1.2x height (ratio 3.36, cap 300) without
        // shrinking the sub-panels.
        const avail = window.innerHeight - reserve;
        const subs = NAMES.length - 1;
        const totalGap = Array.from({length:subs}, (_, k) => small && floatPanels.has(k + 1) ? floatGap : baseGap).reduce((a, b) => a + b, 0);
        subH  = Math.max(58, Math.min(88,
                  Math.floor((avail - top0 - foot - totalGap) / (subs + 2.8))));
        mainH = Math.min(300, Math.round(subH * 3.36));
      }
      const grids = [];
      let top = top0;
      for(let i=0;i<NAMES.length;i++){
        if(i > 0) top += (small && floatPanels.has(i)) ? floatGap : baseGap;
        const h = i===0 ? mainH : subH;
        grids.push({name:NAMES[i], top, height:h});
        top += h;
      }
      return {
        grids, narrow, coarse,
        left:  narrow ? 46 : 70,
        right: narrow ? 12 : 26,
        totalH: top + foot
      };
    }
    let L = layout();
    const LAST = NAMES.length - 1;

    const isShortDaily = () => period === 'D' && (zoomRange ? zoomRange.e - zoomRange.s + 1 : N) <= 140;
    const axisCommon = i => ({
      type:'category', data:dates, gridIndex:i, boundaryGap:true,
      axisLine:{lineStyle:{color:COLORS.line}},
      axisTick:{show:false},
      splitLine:{show:false},
      axisPointer:{show:true, label:axisPointerLabel(i===LAST)},
      axisLabel: i===LAST
        ? {color:COLORS.ink3, fontSize:L.narrow?11:12, hideOverlap:true,
           // Short daily windows (<= 140 bars, e.g. 3M default) show MM/DD to
           // avoid duplicate month labels; wider / weekly / monthly show year.
           formatter:v=> isShortDaily()
             ? v.slice(5,7)+'/'+v.slice(8,10)
             : (L.narrow ? v.slice(2,4)+'/'+v.slice(5,7)
                         : v.slice(0,4)+'/'+v.slice(5,7))}
        : {show:false}
    });
    const valCommon = i => ({
      type:'value', gridIndex:i, scale:i===0,
      ...(i===0 ? {
        min: v => {
          const span = Math.max(v.max - v.min, 1);
          const step = span >= 10000 ? 1000 : span >= 2000 ? 500 : span >= 500 ? 100 : 10;
          return Math.floor((v.min - span * 0.04) / step) * step;
        },
        max: v => {
          const span = Math.max(v.max - v.min, 1);
          const step = span >= 10000 ? 1000 : span >= 2000 ? 500 : span >= 500 ? 100 : 10;
          return Math.ceil((v.max + span * 0.04) / step) * step;
        }
      } : {}),
      ...(i===MGN_RATIO ? {min:v=>Math.min(MARGIN_CALL-10, Math.floor(v.min/10)*10),
                           max:v=>Math.ceil(v.max/10)*10} : {}),
      // The sub-panels are 60-90px tall: three ticks, not a stack of seven
      splitNumber: i===0 ? 5 : 3,
      axisLine:{show:false}, axisTick:{show:false},
      splitLine:{lineStyle:{color:COLORS.line2}},
      axisLabel:{color:COLORS.ink3, fontSize:L.narrow?11:12,
        // 46px of gutter cannot hold "45,000"; abbreviate hard on narrow screens
        formatter:v=>{
          const a = Math.abs(v);
          // Enough decimals that neighbouring ticks never print the same label
          // (16,000 and 16,500 both rounding to "1.6萬")
          if(a>=10000) return (v/10000).toFixed(
            v%10000===0 ? 0 : v%1000===0 ? 1 : 2)+'萬';
          if(L.narrow && a>=1000) return (v/1000).toFixed(0)+'k';
          return nf(v,0);
        }}
    });

    // Correction bands, when the page supplies episodes.
    function markAreaFor(main){
      const b = bands();
      if(!b) return undefined;
      return {
        silent:true,
        itemStyle:{color: main ? BAND.main : BAND.sub},
        emphasis:{disabled:true},
        data: b.episodes.map((e,i)=>{
          const on = i===b.selected;
          return [
            {xAxis:e.peakDate,
             itemStyle:{color: on ? BAND.on : (main ? BAND.main : BAND.sub)},
             label: main ? {show:true, formatter:'#'+(i+1), position:'insideTop',
                            color: on ? COLORS.bandLabel : COLORS.bandLabelOff, fontSize:11, fontWeight:600} : {show:false}},
            {xAxis:e.troughDate}
          ];
        })
      };
    }

    function tooltipFormatter(params){
      if(!params || !params.length) return '';
      const i = params[0].dataIndex, r = rows[i];
      if(!r) return '';
      const li = (label,val,color)=>
        `<div style="display:flex;justify-content:space-between;gap:18px;line-height:1.65">
           <span style="color:${COLORS.ink2}">${color?`<i style="display:inline-block;width:8px;height:8px;border-radius:2px;background:${color};margin-right:6px"></i>`:''}${label}</span>
           <span style="font-variant-numeric:tabular-nums;color:${COLORS.ink}">${val}</span>
         </div>`;
      const signed = (v, txt) => v===null||v===undefined ? '—'
        : `<span style="color:${v>=0?COLORS.up:COLORS.down}">${txt}</span>`;
      const chg = i>0 && r.close!==null && rows[i-1].close!==null ? r.close-rows[i-1].close : null;
      const chgPct = (chg!==null && rows[i-1].close) ? chg/rows[i-1].close*100 : null;
      const chgColor = chg===null ? COLORS.ink2 : (chg>=0?COLORS.up:COLORS.down);
      const mChg = mgnChg[i];
      const mChgColor = mChg===null ? null : (mChg>=0?COLORS.up:COLORS.down);

      // Which correction window this day falls in
      let band='';
      const b = bands();
      const eps = b ? b.episodes : [];
      const k = eps.findIndex(e=> i>=e.peakIdx && i<=(e.recoverIdx===null? N-1 : e.recoverIdx));
      if(k>=0){
        const e=eps[k];
        const phase = i<=e.troughIdx ? '下跌中' : '收復中';
        band = `<div style="margin-top:7px;padding-top:6px;border-top:1px solid ${COLORS.line};color:${COLORS.cum};font-size:12px">
                  修正 #${k+1} · ${phase} · 波段跌幅 ${e.drawdownPct.toFixed(2)}%</div>`;
      }
      const futLine = (dkKey, dk) => {
        const v = r[dk.key];
        const prevV = i > 0 ? rows[i-1][dk.key] : null;
        const diff = has(v) && has(prevV) ? v - prevV : null;
        return li(dk.label,
          !has(v) ? '—'
            : signed(v, nf(v,0)+' 口') +
              (diff===null ? '' : ` <span style="color:${COLORS.ink2}">(${sgn(diff,0)})</span>`));
      };
      const activeFut = FUT_DESKS[futDesk] || FUT_DESKS.foreign;
      const fut = opts.futures ? futLine(futDesk, activeFut) : '';
      const tipDeskOrder = ['foreign', 'trust', 'dealer', 'total'];
      const tipHeader = period === 'W'
        ? `${fd(r.from)} – ${fd(r.date).slice(5)} 週`
        : period === 'M'
          ? `${r.date.slice(0,4)}/${r.date.slice(5,7)} 月（${fd(r.from).slice(5)}–${fd(r.date).slice(5)}）`
          : fd(r.date);
      const chgLabel = period === 'W' ? '週漲跌' : period === 'M' ? '月漲跌' : '漲跌';
      return `<div style="min-width:230px;font-size:12.5px">
        <div style="color:${COLORS.ink};font-weight:600;margin-bottom:6px">${tipHeader}</div>
        ${li('收盤', nf(r.close,2), COLORS.index)}
        ${li(chgLabel, chg===null?'—':`<span style="color:${chgColor}">${sgn(chg,2)} (${sgn(chgPct,2)}%)</span>`)}
        ${li('高 / 低', `${nf(r.high,2)} / ${nf(r.low,2)}`)}
        ${li('成交金額', yi(r.turnoverYi), dayColor(r))}
        ${tipDeskOrder.map(dkKey=>{
            const dk = DESKS[dkKey];
            const v = dk.val(r);
            const c = v===null||v===undefined ? null : (v>=0?COLORS.up:COLORS.down);
            return li(dk.label + (desk===dkKey ? ' ●' : ''),
              v===null||v===undefined ? '—' : `<span style="color:${c}">${sgnYi(v,1)}</span>`, c);
          }).join('')}
        ${li(deskName()+'累計', cumView[i]==='-' ? '—' : sgnYi(cumView[i],0), COLORS.cum)}
        ${li('融資餘額'+etfTag(), yi(mrows[i].marginBalanceYi), COLORS.margin)}
        ${li('融資增減', mChg===null ? '—' : `<span style="color:${mChgColor}">${sgnYi(mChg,1)}</span>`, mChgColor)}
        ${li('融資維持率'+etfTag(), mrows[i].marginRatio===null||mrows[i].marginRatio===undefined ? '—' : nf(mrows[i].marginRatio,2)+'%', COLORS.margin)}
        ${fut}
        ${band}</div>`;
    }

    // Both dataZoom components must carry the same range, or the slider and
    // the inside-zoom disagree after a rebuild.
    const zoomOpt = () => zoomRange
      ? {startValue: zoomRange.s, endValue: zoomRange.e}
      : {start: 0, end: 100};

    const mainSeries = () => ({
      name:'加權指數', type:'candlestick', data:ohlc, xAxisIndex:0, yAxisIndex:0,
      markArea: markAreaFor(true), markLine: markedLine(),
      itemStyle:{                       // 台股慣例：紅漲綠跌
        color:COLORS.up,       borderColor:COLORS.up,      // 收 >= 開
        color0:COLORS.down,    borderColor0:COLORS.down    // 收 <  開
      },
      barWidth:barWidth(N)
    });

    const maSeries = () => MA_N.map(n => ({
      name:'MA'+n, type:'line', data:maData[n], xAxisIndex:0, yAxisIndex:0,
      silent:true, showSymbol:false, symbol:'none', connectNulls:false,
      lineStyle:{width:1.5, color:COLORS['ma'+n]}, itemStyle:{color:COLORS['ma'+n]} }));
    // MA legend over the index panel, reading the picked (or newest) session.
    // Clicking an entry hides or shows that line. Phones get names only.
    const maLegend = () => ({
      data:MA_N.map(n=>'MA'+n), selected:maOn,
      top:L.grids[0].top-22, right:L.right,
      itemWidth:L.narrow?10:14, itemHeight:3, itemGap:L.narrow?6:14, icon:'rect',
      textStyle:{color:COLORS.ink2, fontSize:L.narrow?11:12}, inactiveColor:COLORS.ink4,
      formatter:name => {
        if(L.narrow) return name;
        const v = maData[+name.slice(2)][marked ?? N-1];
        return typeof v === 'number' ? `${name} ${nf(v,0)}` : name;
      }});
    const showMa = () => MA_N.length > 0;

    const zeroLine = () => ({silent:true, symbol:'none', data:[{yAxis:0}],
      lineStyle:{color:COLORS.ink4, width:1}, label:{show:false}});
    // Turnover takes its K bar's colour, like the volume on the stock page.
    const dayColor = r => has(r.close) && has(r.open) && r.close < r.open ? COLORS.down : COLORS.up;
    const signBars = (name, data, i) => ({ name, type:'bar', data, xAxisIndex:i, yAxisIndex:i,
      itemStyle:{color:p => (p.value>=0 ? COLORS.up : COLORS.down)}, barWidth:barWidth(N), markLine:zeroLine() });

    const startInput = document.getElementById(ids.start);
    function syncStartInput(){
      if(startInput) startInput.value = daily[firstDaily(zoomRange ? zoomRange.s : 0)].date;
    }

    function render(){
      // Recompute on every render so a rotation or window resize is picked up.
      L = layout();
      fgn = deskFlow();                        // follows the 法人 control
      if(parseInt(opts.el.style.height, 10) !== L.totalH){
        opts.el.style.height = L.totalH + 'px';
        chart.resize();
      }
      const hasBands = !!bands();
      const opt = {
        backgroundColor:'transparent',
        animation:false,
        textStyle:{fontFamily:CHART_FONT},
        title: L.grids.map((g,i)=>({
          text: panelTitle(i, g.name), left:L.narrow?8:L.left+4, top:g.top-(L.narrow?22:22),
          textStyle:{color:COLORS.ink2, fontSize:L.narrow?11.5:12, fontWeight:600}
        })),
        grid: L.grids.map(g=>({left:L.left, right:L.right, top:g.top, height:g.height, outerBoundsMode:'none'})),
        ...(showMa() ? {legend: maLegend()} : {}),
        xAxis: NAMES.map((_,i)=>axisCommon(i)),
        yAxis: NAMES.map((_,i)=>valCommon(i)),
        axisPointer:{
          link:[{xAxisIndex:'all'}],
          lineStyle:{color:COLORS.pointer, width:1, type:'dashed'},
          label:axisPointerLabel(true)
        },
        tooltip: chartTooltip({
          trigger:'axis', axisPointer:{type:'cross'},
          formatter: tooltipFormatter
        }),
        dataZoom:[
          // On touch, ECharts' inside-zoom captures one-finger drags, which
          // would hijack vertical page scrolling. Leave pinch-zoom on and its
          // panning off; touchPan() below pans on horizontal swipes only.
          {type:'inside', xAxisIndex:NAMES.map((_,i)=>i), ...zoomOpt(), zoomOnMouseWheel:true,
           moveOnMouseMove: !L.narrow, preventDefaultMouseMove: !L.narrow},
          {type:'slider', xAxisIndex:NAMES.map((_,i)=>i), height:L.narrow?26:20, bottom:10, ...zoomOpt(),
           backgroundColor:COLORS.surface, borderColor:COLORS.line, fillerColor:alpha(COLORS.turnover,.16),
           handleStyle:{color:COLORS.zoomTrackOn, borderColor:COLORS.ink3}, moveHandleStyle:{color:COLORS.zoomTrackOn},
           dataBackground:{lineStyle:{color:COLORS.zoomTrack}, areaStyle:{color:COLORS.line2}},
           selectedDataBackground:{lineStyle:{color:COLORS.zoomTrackOn}, areaStyle:{color:COLORS.zoomFill}},
           textStyle:{color:COLORS.ink2, fontSize:11},
           // Full date, so dragging a handle can land on an exact start day
           labelFormatter: v => dates[Math.round(v)] ? fd(dates[Math.round(v)]) : ''}
        ],
        series:[
          mainSeries(),

          { name:'成交金額', type:'bar', data:turn, xAxisIndex:1, yAxisIndex:1,
            itemStyle:{color:p => dayColor(rows[p.dataIndex])}, barWidth:barWidth(N) },

          signBars(deskName()+'買賣超', fgn, FLOW),

          { name:deskName()+'累計買賣超', type:'line', data:cumView, xAxisIndex:CUM, yAxisIndex:CUM,
            showSymbol:false, symbolSize:8, lineStyle:{width:2, color:COLORS.cum}, itemStyle:{color:COLORS.cum},
            areaStyle:{color:alpha(COLORS.cum,.10)},
            markLine:zeroLine(), markArea: markAreaFor(false) },

          // Same red-up / green-down bars as the desk flows, so a margin
          // build-up and a foreign sell-off read in one visual language.
          signBars('融資增減', mgnChg.map(gap), MGN_CHG),

          { name:'融資餘額', type:'line', data:mgn, xAxisIndex:MGN, yAxisIndex:MGN,
            showSymbol:false, symbolSize:8, connectNulls:false,
            lineStyle:{width:2, color:COLORS.margin}, itemStyle:{color:COLORS.margin},
            areaStyle:{color:alpha(COLORS.margin,.10)},
            markArea: markAreaFor(false) },

          // Not scale:true like the index — the 130% call line must stay in
          // view so the distance to it reads at a glance.
          { name:'融資維持率', type:'line', data:mRatio, xAxisIndex:MGN_RATIO, yAxisIndex:MGN_RATIO,
            showSymbol:false, symbolSize:8, connectNulls:false,
            lineStyle:{width:2, color:COLORS.margin}, itemStyle:{color:COLORS.margin},
            markLine:{silent:true, symbol:'none', data:[{yAxis:MARGIN_CALL}],
              lineStyle:{color:COLORS.down, width:1, type:'dashed'}, label:{show:false}},
            markArea: markAreaFor(false) },

          // A position, not a flow, but signed the same way: red bars net long,
          // green net short, so it reads in the same language as the panels
          // above it.
          ...(opts.futures ? [signBars(FUT_DESKS[futDesk].label, futOI, FUT)] : []),

          ...maSeries(),

          // ECharts mis-places a markArea hosted on a bar series once dataZoom
          // filters the data: the bands drift by days to weeks against the
          // index panel. Hang the bar panels' bands on empty line series
          // instead, which resolve dates through the axis like the index does.
          ...(hasBands ? [1, FLOW, MGN_CHG].concat(opts.futures ? [FUT] : []).map(i=>({
            type:'line', data:[], silent:true,
            xAxisIndex:i, yAxisIndex:i, markArea: markAreaFor(false) })) : [])
        ]
      };
      chart.setOption(opt, {notMerge:true});

      // Pin the 法人 control to the right end of the daily-flow panel's title row
      // (or cleanly above the title on narrow/coarse screens).
      const floatOff = (L.narrow || L.coarse) ? 56 : 33;
      const deskSeg = document.getElementById(ids.desk);
      if(deskSeg){
        deskSeg.style.top   = (L.grids[FLOW].top - floatOff) + 'px';
        deskSeg.style.right = L.right + 'px';
      }
      // ...and the ETF switch on the first margin panel's, covering all three.
      const etfSeg = document.getElementById(ids.etf);
      if(etfSeg){
        etfSeg.style.top   = (L.grids[MGN_CHG].top - floatOff) + 'px';
        etfSeg.style.right = L.right + 'px';
      }
      const futSeg = opts.futures && document.getElementById(ids.futDesk);
      if(futSeg){
        futSeg.hidden = !hasMultiFut;
        // Guard against .seg { display: inline-flex } overriding the UA [hidden] rule.
        futSeg.style.display = hasMultiFut ? '' : 'none';
        if(hasMultiFut){
          futSeg.style.top   = (L.grids[FUT].top - floatOff) + 'px';
          futSeg.style.right = L.right + 'px';
        }
      }
      syncStartInput();
      if(opts.afterRender) opts.afterRender();
    }

    // Re-anchor the cumulative line to the left edge of the view.
    function setCumBase(from){
      if(from === cumBase) return false;
      cumBase = from;
      cumView = buildCum(from);
      return true;
    }
    // Set the x-range (and rebase the cumulative line to it) for the next render.
    function setView(range){
      zoomRange = range;
      setCumBase(range ? range.s : 0);
    }

    // Switching desk changes only what the two flow panels plot.
    segHandler(ids.desk, v=>{ desk = v; cumView = buildCum(cumBase); }, render);
    if(opts.futures && document.getElementById(ids.futDesk)){
      segHandler(ids.futDesk, v=>{ futDesk = v; buildFut(); }, render);
    }
    // The page may own figures that read the margin view (KPIs, episode
    // metrics); it redraws everything itself through onEtf.
    segHandler(ids.etf, v=>{ etf = v; buildMargin(); }, opts.onEtf || render);
    // 日 / 週 / 月: rebuild every series when period changes, apply that
    // period's default range (D=3M, W=1Y, M=5Y), and keep the picked session
    // marked. Re-clicking the active period resets back to its default range.
    if(opts.periods && document.getElementById(ids.period)){
      segHandler(ids.period, v=>{
        const defaultMonths = PERIOD_DEFAULT_MONTHS[v] || 3;
        if(v !== period){
          const pick = marked === null ? null : lastDaily(marked);
          period = v;
          derive();
          marked = pick === null ? null : viewOf[pick];
        }
        setView(latest(defaultMonths));
        if(opts.onPeriodChange) opts.onPeriodChange(period, defaultMonths);
      }, render);
    }

    // Start-day picker: jump the left edge of the view to the first session on
    // or after the chosen date, keeping the right edge where it is.
    if(startInput){
      startInput.min = daily[0].date; startInput.max = daily[daily.length-1].date;
      startInput.addEventListener('change', ()=>{
        const v = startInput.value;
        if(!v){ syncStartInput(); return; }
        let s = dates.findIndex(d => d >= v);
        if(s < 0) s = N-1;
        let e = zoomRange ? zoomRange.e : N-1;
        if(e <= s) e = N-1;
        if(s >= e) s = Math.max(0, e-1);
        chart.dispatchAction({type:'dataZoom', startValue:s, endValue:e});
      });
    }
    const zoomDateBtn = document.getElementById('btn-zoom-date');
    const zoomDateWrap = document.getElementById('zoom-start-wrap');
    if(zoomDateBtn && zoomDateWrap){
      zoomDateBtn.addEventListener('click', ()=>{
        const open = zoomDateWrap.classList.toggle('m-open');
        zoomDateBtn.setAttribute('aria-expanded', String(open));
      });
    }

    // Keep zoomRange in step with pans and wheel-zooms, so a later rebuild
    // (e.g. switching to weekly) doesn't throw away where the user is looking.
    let cumTimer = null;
    chart.on('dataZoom', ()=>{
      const dz = (chart.getOption().dataZoom || [])[0];
      if(!dz) return;
      let s = dz.startValue, e = dz.endValue;
      // Wheel-zoom often reports percentages rather than indices; accept either.
      if(typeof s !== 'number' || typeof e !== 'number'){
        if(typeof dz.start !== 'number' || typeof dz.end !== 'number') return;
        s = dz.start / 100 * (N-1);
        e = dz.end   / 100 * (N-1);
      }
      zoomRange = (s <= 0 && e >= N-1) ? null : {s:Math.round(s), e:Math.round(e)};
      syncStartInput();

      clearTimeout(cumTimer);
      cumTimer = setTimeout(()=>{
        if(!setCumBase(zoomRange ? zoomRange.s : 0)) return;
        // Partial merge: only the cumulative series' data and its title change,
        // so there is no need to rebuild every grid while the user still drags.
        chart.setOption({
          title: NAMES.map((n,i)=>({text: panelTitle(i, n)})),
          series: NAMES.map((_,i)=> i===CUM ? {data: cumView} : {})
        });
      }, 120);
    });

    // Crossing the mobile breakpoint changes grid geometry, axis fonts and
    // label formats, so it needs a full re-render — a bare resize() would keep
    // the old desktop margins on a phone. On desktop the panel heights follow
    // the window height, so a change there rebuilds too. Debounced because
    // rotation fires a burst.
    let wasNarrow = isNarrow(), wasCoarse = isCoarse ? isCoarse() : false, rzTimer = null;
    window.addEventListener('resize', ()=>{
      clearTimeout(rzTimer);
      rzTimer = setTimeout(()=>{
        const now = isNarrow(), nowCoarse = isCoarse ? isCoarse() : false;
        if(now !== wasNarrow || nowCoarse !== wasCoarse){ wasNarrow = now; wasCoarse = nowCoarse; render(); }
        else if(layout().totalH !== L.totalH) render();
        else chart.resize();
      }, 150);
    });

    chart.on('legendselectchanged', e => { maOn = {...e.selected}; });

    const pan = touchPan({
      el: opts.el, chart,
      getState: () => {
        const g = L.grids[LAST];
        return { N, range: zoomRange, left: L.left, right: L.right, sliderTop: g.top + g.height };
      }
    });

    // opts.onPick(i): a click anywhere inside a panel picks the session under
    // it, so a thin bar or line needs no precise hit.
    if(opts.onPick){
      chart.getZr().on('click', e => {
        if(pan.recentlyPanned()) return;         // the end of a swipe, not a tap
        const px = [e.offsetX, e.offsetY];
        for(let g = 0; g < NAMES.length; g++){
          if(!chart.containPixel({gridIndex:g}, px)) continue;
          const v = chart.convertFromPixel({xAxisIndex:g}, e.offsetX);
          const i = typeof v === 'number' ? Math.round(v) : dates.indexOf(v);
          if(i >= 0 && i < N) opts.onPick(lastDaily(i));
          return;
        }
      });
    }
    // Draw (or with null, clear) the picked-session rule on the index panel.
    // `i` is a daily index; on the weekly chart the rule sits on its week.
    function mark(i){
      marked = i === null ? null : viewOf[i];
      chart.setOption({series:[{markLine: markedLine()}],
        ...(showMa() ? {legend: maLegend()} : {})});
    }

    // Slide the view, at the width it has, to a daily index outside it, with
    // some of what came after to its right.
    function reveal(i){
      const v = viewOf[i];
      if(!zoomRange || (v >= zoomRange.s && v <= zoomRange.e)) return;
      const w = zoomRange.e - zoomRange.s;
      const e = Math.max(w, Math.min(N-1, v + Math.round(w/6)));
      chart.dispatchAction({type:'dataZoom', startValue:e-w, endValue:e});
    }

    // Append or update today's live OHLC K-bar without mutating opts.rows,
    // fabricating chip/turnover/margin/futures data, or resetting the user's zoom.
    function updateLiveBar(bar){
      if(!bar || !bar.date || !has(bar.close) || !baseLastDate) return false;
      const isAppend = bar.date > baseLastDate;
      const isSameRegular = bar.date === baseLastDate && bar.state === 'regular';
      if(!isAppend && !isSameRegular) return false;

      const c = bar.close;
      const o = has(bar.open) ? bar.open : c;
      const h = has(bar.high) ? Math.max(bar.high, o, c) : Math.max(o, c);
      const l = has(bar.low)  ? Math.min(bar.low,  o, c) : Math.min(o, c);

      clearTimeout(cumTimer);
      const prevN = N;
      const prevZoom = zoomRange ? { s: zoomRange.s, e: zoomRange.e } : null;
      const prevMarkedDaily = marked === null ? null : lastDaily(marked);

      if(isAppend){
        const liveRow = { date: bar.date, open: o, high: h, low: l, close: c, _live: true };
        for(const f of WEEK_SUM.concat(WEEK_LAST)) liveRow[f] = null;
        daily = baseDaily.concat(liveRow);
      } else {
        const last = baseDaily[baseDailyLen - 1];
        daily = baseDaily.slice(0, -1).concat({ ...last, open: o, high: h, low: l, close: c, _live: true });
      }

      derive();
      if(startInput && daily.length) startInput.max = daily[daily.length - 1].date;
      marked = prevMarkedDaily === null ? null : viewOf[Math.min(prevMarkedDaily, daily.length - 1)];

      let nextZoom = prevZoom;
      if(prevZoom){
        const delta = N - prevN;
        const e = prevZoom.e >= prevN - 1
          ? Math.min(N - 1, prevZoom.e + Math.max(0, delta))
          : Math.min(N - 1, prevZoom.e);
        const s = Math.max(0, Math.min(e, prevZoom.s));
        nextZoom = (s <= 0 && e >= N - 1) ? null : { s, e };
      }
      setView(nextZoom);
      render();
      return true;
    }

    return {
      chart, render, setView, latest, mark, reveal, updateLiveBar,
      get rows(){ return rows; }, get dates(){ return dates; }, get N(){ return N; },
      period: () => period,
      view: () => zoomRange,
      mrows: () => mrows,
      etf: () => etf,
      etfTag,
      panels: NAMES.length
    };
  }

  window.MarketChart = { create, toWeekly, toMonthly, MARGIN_CALL };
})();
