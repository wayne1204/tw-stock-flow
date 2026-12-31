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
  const { barWidth, COLORS, alpha, CHART_FONT, chartTooltip, axisPointerLabel, has, nf, sgn, cls, fd, esc, isNarrow, isCoarse, scrollOpts,
          segHandler: seg, initTheme, staleNote, touchPan, updatedAt, stockUrl, stockCodeFromLocation,
          stockDateFromLocation } = window.TWF;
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
  const MARKET_END = LIST.reduce((a, s) => (s.end && s.end > a) ? s.end : a, '');
  function daysBefore(iso, days){
    const d = new Date(iso + 'T00:00:00Z');
    d.setUTCDate(d.getUTCDate() - days);
    return d.toISOString().slice(0, 10);
  }

  // ── State ─────────────────────────────────────────────────
  const DEFAULT_RANGE = { D: 63, W: 252, M: 1260 };
  const RANGE_PRESETS = {
    D: [{ v: 63, label: '3M' }, { v: 126, label: '6M' }, { v: 252, label: '1Y' }],
    W: [{ v: 252, label: '1Y' }, { v: 756, label: '3Y' }, { v: 1260, label: '5Y' }],
    M: [{ v: 756, label: '3Y' }, { v: 1260, label: '5Y' }, { v: 0, label: '全部' }]
  };
  const PERIOD_LABEL = { D: '日 K', W: '週 K', M: '月 K' };
  let S = null;                 // the stock in view
  let sel = 0;                  // index of the session being viewed (daily)
  let range = DEFAULT_RANGE.D, period = '1', kPeriod = 'D';
  let syncZoomProgrammatic = false;
  let liveQuote = null, liveQuoteCode = '', liveSeq = 0, liveTimer = null;
  let liveInFlight = false, liveLastFailed = false, livePollFn = null, liveScheduleFn = null;
  const clearLiveTimer = () => { if(liveTimer){ clearTimeout(liveTimer); liveTimer = null; } };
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
  const activeLiveQuote = () => {
    if(!S || !isLatest() || !liveQuote || liveQuoteCode !== S.stock.code || !has(liveQuote.price)) return null;
    const pinnedDate = stockDateFromLocation();
    if(pinnedDate && liveQuote.date && pinnedDate < liveQuote.date) return null;
    if(liveQuote.state === 'regular') return liveQuote;
    if(liveQuote.date && S.baseStaticEnd && liveQuote.date > S.baseStaticEnd) return liveQuote;
    return null;
  };
  function applyLiveBar(quote){
    if(!S || liveQuoteCode !== S.stock.code) return false;
    if(!quote || !has(quote.price) || !quote.date) return false;
    const baseEnd = S.baseStaticEnd;
    if(!baseEnd) return false;
    const isAppend = quote.date > baseEnd;
    const isSameRegular = quote.date === baseEnd && quote.state === 'regular';
    if(!isAppend && !isSameRegular) return false;

    const o = has(quote.open) ? quote.open : quote.price;
    const h = has(quote.high) ? Math.max(quote.high, o, quote.price) : Math.max(o, quote.price);
    const l = has(quote.low) ? Math.min(quote.low, o, quote.price) : Math.min(o, quote.price);
    const c = quote.price;
    const v = has(quote.volumeLots) ? quote.volumeLots : null;

    const prevDailyLen = S.rows.length;
    const prevViewLen = V().rows.length;
    const wasLatest = isLatest();
    const pinnedDate = stockDateFromLocation();
    const pinnedBeforeLive = !!(pinnedDate && pinnedDate < quote.date);

    let prevDz = null;
    if(chart){
      const dz = (chart.getOption().dataZoom || [])[0];
      if(dz){
        let sv = dz.startValue, ev = dz.endValue;
        if(typeof sv !== 'number' || typeof ev !== 'number'){
          if(typeof dz.start === 'number' && typeof dz.end === 'number'){
            sv = Math.round(dz.start / 100 * (prevViewLen - 1));
            ev = Math.round(dz.end / 100 * (prevViewLen - 1));
          }
        }
        if(typeof sv === 'number' && typeof ev === 'number'){
          prevDz = { startValue: Math.round(sv), endValue: Math.round(ev) };
        }
      }
    }

    let nextRows;
    if(isAppend){
      const liveRow = {
        date: quote.date,
        open: o, high: h, low: l, close: c, volume: v,
        foreign: null, trust: null, dealer: null, dealerProp: null, dealerHedge: null,
        mainForce: null, marginChange: null, marginBalance: null, marginRatio: null,
        marginQuota: null, shortBalance: null, shortChange: null, shortQuota: null,
        sblShortSell: null, sblShortBalance: null, dayTradeLots: null, dayTradePct: null,
        foreignHoldPct: null, pe: null, pb: null, yield: null,
        _live: true
      };
      nextRows = S.baseRows.concat(liveRow);
    } else {
      const orig = S.baseRows[S.baseRows.length - 1];
      const updated = {
        ...orig,
        open: o, high: h, low: l, close: c,
        ...(has(v) ? { volume: v } : {}),
        _live: true
      };
      if(orig.raw){
        updated.raw = {
          ...orig.raw,
          open: o, high: h, low: l, close: c,
          ...(has(v) ? { volume: v } : {})
        };
      }
      nextRows = S.baseRows.slice(0, -1).concat(updated);
    }

    Object.assign(S, deriveRows(nextRows, S.stock.holders));
    const grew = S.rows.length > prevDailyLen;
    const advanceSel = wasLatest && grew && !pinnedBeforeLive;
    if(advanceSel) sel = S.rows.length - 1;
    syncDate();
    if(isLatest()) renderKpis();
    if(advanceSel) renderBrokers();
    if(chart){
      let nextDz = null;
      if(prevDz){
        const newViewLen = V().rows.length;
        const delta = newViewLen - prevViewLen;
        const endVal = prevDz.endValue >= prevViewLen - 1
          ? Math.min(newViewLen - 1, prevDz.endValue + Math.max(0, delta))
          : Math.min(newViewLen - 1, prevDz.endValue);
        const startVal = Math.max(0, Math.min(endVal, prevDz.startValue));
        nextDz = { startValue: startVal, endValue: endVal };
      }
      renderChart(nextDz);
    }
    return true;
  }
  function startLiveQuote(stock){
    clearLiveTimer();
    liveSeq++;
    const seq = liveSeq;
    liveInFlight = false;
    liveLastFailed = false;
    if(liveQuoteCode !== stock.code) liveQuote = null;
    liveQuoteCode = stock.code;
    if(location.protocol === 'file:' || typeof fetch !== 'function'){
      livePollFn = null;
      liveScheduleFn = null;
      return;
    }
    const ex = stock.exchange === 'TPEx' ? 'TPEx' : 'TWSE';
    const url = `/api/tw-quote?code=${encodeURIComponent(stock.code)}&exchange=${encodeURIComponent(ex)}`;
    const needsOpenCheck = () => !liveQuote ||
      (liveQuote.state === 'closed' && (!liveQuote.date || liveQuote.date < todayTpe()));
    const schedule = () => {
      clearLiveTimer();
      if(seq !== liveSeq || document.hidden) return;
      if(liveQuote && liveQuote.state === 'regular'){
        liveTimer = setTimeout(poll, 15000);
        return;
      }
      if(needsOpenCheck() && liveLastFailed && isTwMarketHours()){
        liveTimer = setTimeout(poll, 30000);
        return;
      }
      const untilOpen = msUntilTwOpen();
      if(untilOpen !== null) liveTimer = setTimeout(poll, untilOpen);
    };
    const poll = () => {
      if(seq !== liveSeq || liveInFlight || document.hidden) return;
      liveInFlight = true;
      let retryableErr = false;
      fetch(url, { cache: 'no-store' })
        .then(r => {
          if(r.ok) return r.json();
          if(r.status >= 500 || r.status === 429) retryableErr = true;
          return null;
        })
        .then(data => {
          if(seq !== liveSeq || !S || S.stock.code !== stock.code) return;
          if(data && data.quote && has(data.quote.price)){
            liveQuote = data.quote;
            if(!applyLiveBar(liveQuote) && isLatest()) renderKpis();
          }
        })
        .catch(() => { retryableErr = true; })
        .finally(() => {
          if(seq !== liveSeq) return;
          liveInFlight = false;
          liveLastFailed = retryableErr;
          schedule();
        });
    };
    livePollFn = poll;
    liveScheduleFn = schedule;
    poll();
  }
  document.addEventListener('visibilitychange', () => {
    if(document.hidden){ clearLiveTimer(); return; }
    if(!S || !livePollFn) return;
    const isReg = !!(liveQuote && liveQuote.state === 'regular');
    const shouldCheckOpen = isTwMarketHours() &&
      (!liveQuote || (liveQuote.state === 'closed' && (!liveQuote.date || liveQuote.date < todayTpe())));
    if(isReg || shouldCheckOpen) livePollFn();
    else if(liveScheduleFn) liveScheduleFn();
  });
  // Which 法人 series the flow panel draws. Independent toggles; at least one
  // stays on.
  const instOn = {foreign:true, trust:true, dealer:true, total:true};
  const INST = {foreign:'外資', trust:'投信', dealer:'自營商', total:'合計'};
  const DEFAULT_CODE = '2330';
  const UNIT_KEY = 'atlas-stock-unit';
  const PANEL_KEY = 'atlas-stock-panels';
  const KPI_OPEN_KEY = 'stock-kpi-open';
  const SYNC_KEY = 'atlas-watchlist-sync';
  let ledgerOpen = (() => {
    try {
      const saved = localStorage.getItem(KPI_OPEN_KEY);
      if(saved === 'true' || saved === '1') return true;
      if(saved === 'false' || saved === '0') return false;
    } catch {}
    return !(isNarrow && isNarrow());
  })();
  const panelOn = { main:true, margin:true, holders:true, pe:false, credit:false, qfii:false };
  try {
    const savedPanels = JSON.parse(localStorage.getItem(PANEL_KEY) || 'null');
    if(savedPanels && typeof savedPanels === 'object'){
      for(const k of Object.keys(panelOn)) if(typeof savedPanels[k] === 'boolean') panelOn[k] = savedPanels[k];
    }
  } catch {}
  const notifyWatchlistSync = () => {
    try { localStorage.setItem(SYNC_KEY, String(Date.now())); } catch {}
    if(window.TWFWatchlist && typeof window.TWFWatchlist.notifyUpdated === 'function'){
      window.TWFWatchlist.notifyUpdated({ skipFetch: false });
    }
  };

  // ── Units ─────────────────────────────────────────────────
  // 法人 and 主力 net buying arrive in lots, which says little across stocks
  // of different size and price. Same three readings as 籌碼排行: lots, NT$
  // (lots × that day's close, in 億) or a share of the 20 sessions' average
  // volume before that day. Volume, margin and the broker tables stay in lots.
  let unit = 'lots';
  const UNITS = {
    lots: { of: v => v,                                                d: 0, tail: '',  name: '張' },
    amt:  { of: (v, i, src) => src.px[i] ? v * src.px[i] / 1e5 : null, d: 2, tail: '',  name: '億' },
    vol:  { of: (v, i, src) => src.avgVol[i] ? v / src.avgVol[i] * 100 : null, d: 1, tail: '%', name: '佔均量 %' }
  };
  const conv = (v, i, src = S) => has(v) ? UNITS[unit].of(v, i, src) : null;
  const fsgn = v => has(v) ? sgn(v, UNITS[unit].d) + UNITS[unit].tail : '—';

  // ── Stock search + autocomplete popover ───────────────────
  // Every built stock is searchable by code or name: type to filter suggestions
  // or press Enter to jump straight to the best match.
  const q = document.getElementById('q'), qMsg = document.getElementById('q-msg');
  const qPop = document.getElementById('q-pop');
  let popItems = [], popIdx = -1, blurTimer = 0, lastPickedValue = null;
  const label = s => `${s.code} ${s.name||''}`.trim();
  const mkt = s => s.exchange === 'TPEx' ? '上櫃' : '上市';
  // Market cap (newest close × TDCC shares) and its size tier, from the index
  const CAP_RANK = window.TWF.capRanks(LIST || []);
  const capNote = e => {
    if(!e || !has(e.cap)) return '';
    const r = CAP_RANK.get(e.code);
    return ` · 市值 ${window.TWF.capText(e.cap)}` + (r ? `（${r.tier.label} · 第 ${nf(r.rank)} 名）` : '');
  };
  const chips = document.getElementById('chips');
  chips.addEventListener('click', e=>{
    const hd = e.target.closest('.grp-hd');
    if(hd){
      if(hd === dropped.el && performance.now() - dropped.at < 400) return;  // the drop, not a fold
      return toggleGroup(+hd.dataset.gi);
    }
    const b = e.target.closest('button[data-code]'); if(!b) return;
    const gi = +b.dataset.gi;
    if(e.target.closest('.rm')){
      acct.active = gi;
      return saveCurCodes(curCodes().filter(c=>c!==b.dataset.code));
    }
    if(b === dropped.el && performance.now() - dropped.at < 400) return;   // the drop, not a pick
    if(acct.active !== gi){ acct.active = gi; saveActiveGroupName(); closeGroupForms(); }
    pickStock(b.dataset.code);
    renderChips(); syncFav();
  });
  function matchList(text, limit = 10){
    const t = text.trim().toUpperCase();
    if(!t) return [];
    const first = t.split(/\s+/)[0];
    const buckets = [[], [], [], []];
    for(const s of LIST){
      const nm = (s.name || '').toUpperCase();
      if(s.code === first) buckets[0].push(s);
      else if(nm === t) buckets[1].push(s);
      else if(s.code.startsWith(first)) buckets[2].push(s);
      else if(nm.includes(t)) buckets[3].push(s);
    }
    return buckets.flat().slice(0, limit);
  }
  function closePop(){
    if(blurTimer){ clearTimeout(blurTimer); blurTimer = 0; }
    popItems = []; popIdx = -1;
    qPop.hidden = true; qPop.innerHTML = '';
    q.setAttribute('aria-expanded', 'false');
    q.removeAttribute('aria-activedescendant');
  }
  function renderPop(){
    if(!popItems.length){ closePop(); return; }
    qPop.innerHTML = popItems.map((s, i) =>
      `<button type="button" class="search-opt" id="q-opt-${i}" role="option" tabindex="-1" data-code="${esc(s.code)}" aria-selected="${i === popIdx}">` +
      `<span class="code">${esc(s.code)}</span><span class="nm">${esc(s.name)}</span>` +
      (s.exchange === 'TPEx' ? '<span class="bdg">上櫃</span>' : '') +
      (s.tracked ? '<span class="bdg">分點</span>' : '') + `</button>`).join('');
    qPop.hidden = false;
    q.setAttribute('aria-expanded', 'true');
    if(popIdx >= 0 && popItems[popIdx]){
      q.setAttribute('aria-activedescendant', `q-opt-${popIdx}`);
      const active = qPop.querySelector('.search-opt[aria-selected="true"]');
      if(active && typeof active.scrollIntoView === 'function') active.scrollIntoView({ block: 'nearest' });
    } else {
      q.removeAttribute('aria-activedescendant');
    }
  }
  function ensurePop(){
    if(popItems.length) return true;
    const v = q.value.trim();
    if(!v) return false;
    popItems = matchList(v, 10);
    popIdx = -1;
    return popItems.length > 0;
  }
  // "2330", "2330 台積電", "台積電", "台積" all resolve; codes win over names.
  function resolve(text){
    return matchList(text, 1)[0] || null;
  }
  // Only an explicit pick goes into the URL, so a plain visit always opens on
  // the default stock rather than whichever one was last looked at.
  function pickStock(code){
    closePop();
    qMsg.textContent = '';
    const entry = LIST.find(s => s.code === code);
    if(entry){ q.value = label(entry); lastPickedValue = q.value; }
    else lastPickedValue = null;
    const nextUrl = stockUrl(code);
    if(nextUrl.startsWith('/stock/') && !document.querySelector('base[href]')){
      const base = document.createElement('base');
      base.href = '/';
      document.head.prepend(base);
    }
    try { history.replaceState(null, '', nextUrl); } catch {
      try { history.replaceState(null, '', '#' + encodeURIComponent(code)); } catch {}
    }
    show(code);
  }
  function submitSearch(){
    const hit = (popIdx >= 0 && popItems[popIdx]) || resolve(q.value);
    if(hit){ pickStock(hit.code); q.blur(); }
    else if(q.value.trim()){ closePop(); qMsg.textContent = `找不到「${q.value.trim()}」（上市櫃股票與 ETF）`; }
  }
  qPop.addEventListener('mousedown', e => {
    const b = e.target.closest('.search-opt'); if(!b) return;
    e.preventDefault();
    pickStock(b.dataset.code);
    q.blur();
  });
  q.addEventListener('change', () => {
    if(lastPickedValue !== null && q.value === lastPickedValue){
      lastPickedValue = null;
      return;
    }
    lastPickedValue = null;
    submitSearch();
  });
  q.addEventListener('keydown', e=>{
    if(e.isComposing || e.keyCode === 229) return;
    if(e.key === 'ArrowDown'){
      if(!ensurePop()) return;
      e.preventDefault();
      popIdx = (popIdx + 1) % popItems.length;
      renderPop();
    } else if(e.key === 'ArrowUp'){
      if(!ensurePop()) return;
      e.preventDefault();
      popIdx = popIdx <= 0 ? popItems.length - 1 : popIdx - 1;
      renderPop();
    } else if(e.key === 'Escape'){
      closePop();
    } else if(e.key === 'Enter'){
      e.preventDefault();
      submitSearch();
    }
  });
  q.addEventListener('focus', ()=>{
    if(blurTimer){ clearTimeout(blurTimer); blurTimer = 0; }
    lastPickedValue = null;
    q.select();
  });
  q.addEventListener('blur', ()=>{
    if(blurTimer) clearTimeout(blurTimer);
    blurTimer = setTimeout(closePop, 120);
  });
  q.addEventListener('input', ()=>{
    if(blurTimer){ clearTimeout(blurTimer); blurTimer = 0; }
    lastPickedValue = null;
    qMsg.textContent = '';
    const v = q.value.trim();
    if(!v || (S && v === label(S.stock))){ closePop(); return; }
    popItems = matchList(v, 10);
    popIdx = -1;
    renderPop();
  });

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

  // Per-stock MOPS filings (last 2 months of monthly revenue & material news),
  // loaded on demand; absent for ETFs or before fetch_announcements.py runs.
  function loadMops(stock){
    if(stock.mops !== undefined) return Promise.resolve();
    const code = stock.code;
    if(window.STOCK_MOPS && window.STOCK_MOPS[code]){
      stock.mops = window.STOCK_MOPS[code];
      return Promise.resolve();
    }
    return new Promise(resolve=>{
      const s = document.createElement('script');
      s.src = `data/stocks/mops/${encodeURIComponent(code)}.js`;
      s.onload = () => { stock.mops = (window.STOCK_MOPS || {})[code] || null; resolve(); };
      s.onerror = () => { s.remove(); resolve(); };
      document.head.appendChild(s);
    });
  }

  // ── Derived series (daily + weekly + monthly) ─────────────
  // Split-adjusted rows (see backtest.js): the K chart has no cliff at a
  // split, and each rescaled row keeps the traded figures in `raw`.
  const restore = StockBacktest.restore;
  function weekOf(iso){
    const d = new Date(iso + 'T00:00:00Z');
    d.setUTCDate(d.getUTCDate() - (d.getUTCDay() + 6) % 7);
    return d.toISOString().slice(0,10);
  }
  const monthOf = iso => iso.slice(0, 7);
  function buildSeries(rows, holders, mode){
    const dates = rows.map(r=>r.date);
    // Each window is summed afresh, oldest first, over a flat array: a running
    // sum would be shorter still but drifts, and can flip a rounded last digit.
    const closes = Float64Array.from(rows, r => has(r.close) ? r.close : NaN);
    const ma = n => rows.map((_,i)=>{
      if(i < n-1) return '-';
      let s = 0;
      for(let j = i-n+1; j <= i; j++) s += closes[j];
      return Number.isNaN(s) ? '-' : +(s/n).toFixed(2);
    });
    const weekAt = new Array(rows.length).fill(null);
    let j = 0;
    for(const h of holders || []){
      if(h.date < dates[0] || h.date > dates[dates.length-1]) continue;
      while(j+1 < dates.length && dates[j+1] <= h.date) j++;
      weekAt[j] = h;
    }
    const raw = rows.map(r => r.raw || r);
    const px = raw.map(r => has(r.close) && r.close > 0 ? r.close : null);
    const win = mode === 'M' ? 6 : mode === 'W' ? 12 : 20;
    const minDays = mode === 'M' ? 3 : mode === 'W' ? 4 : 10;
    const avgVol = raw.map((_,i) => {
      const xs = raw.slice(Math.max(0, i-win), i).map(r=>r.volume).filter(has);
      const v = xs.length >= minDays ? xs.reduce((a,b)=>a+b,0) / xs.length : 0;
      return v > 0 ? v : null;
    });
    return { rows, dates, weekAt, px, avgVol, ma5:ma(5), ma20:ma(20), ma60:ma(60), ma240:ma(240),
      ohlc: rows.map(r => [r.open,r.close,r.low,r.high].every(has) ? [r.open,r.close,r.low,r.high] : '-'),
      instTotal: rows.map(r => sumOf([r.foreign, r.trust, r.dealer])) };
  }
  const W_SUM = ['volume','foreign','trust','dealer','dealerProp','dealerHedge','mainForce','marginChange','shortChange','sblShortSell','dayTradeLots'];
  const W_LAST = ['marginBalance','marginRatio','marginQuota','shortBalance','shortQuota','sblShortBalance','dayTradePct','foreignHoldPct'];
  function aggregateRows(daily, keyFn){
    const out = [], viewOf = new Array(daily.length);
    let w = null, key = null, dtLots = 0, dtRawVol = 0;
    daily.forEach((r, i) => {
      const k = keyFn(r.date);
      if(k !== key){
        key = k;
        dtLots = 0; dtRawVol = 0;
        w = { from:r.date, first:i, open:null, high:null, low:null, close:null,
              pe:null, pb:null, yield:null, raw:{ close:null, volume:null } };
        for(const f of W_SUM.concat(W_LAST)) w[f] = null;
        out.push(w);
      }
      viewOf[i] = out.length - 1;
      w.date = r.date; w.last = i;
      if(has(r.open) && !has(w.open)) w.open = r.open;
      if(has(r.high)) w.high = has(w.high) ? Math.max(w.high, r.high) : r.high;
      if(has(r.low))  w.low  = has(w.low)  ? Math.min(w.low,  r.low)  : r.low;
      if(has(r.close)) w.close = r.close;
      for(const f of W_SUM) if(has(r[f])) w[f] = +((w[f] || 0) + r[f]).toFixed(2);
      for(const f of W_LAST) if(has(r[f])) w[f] = r[f];
      // Take PE / PB / yield atomically from the bucket's last session that has
      // any valuation data, so a later null PE is not masked by an older day.
      if(has(r.pe) || has(r.pb) || has(r.yield)){
        w.pe = has(r.pe) ? r.pe : null;
        w.pb = has(r.pb) ? r.pb : null;
        w.yield = has(r.yield) ? r.yield : null;
      }
      const rr = r.raw || r;
      if(has(rr.close)) w.raw.close = rr.close;
      if(has(rr.volume)) w.raw.volume = (w.raw.volume || 0) + rr.volume;
      if(has(r.dayTradeLots) && has(rr.volume)){
        dtLots += r.dayTradeLots;
        dtRawVol += rr.volume;
      }
      if(has(w.dayTradeLots)) w.dayTradePct = dtRawVol > 0 ? +(dtLots / dtRawVol * 100).toFixed(2) : null;
    });
    return { rows: out, viewOf };
  }
  const toWeeklyRows = daily => aggregateRows(daily, weekOf);
  const toMonthlyRows = daily => aggregateRows(daily, monthOf);
  function deriveRows(dailyRows, holders){
    const d = buildSeries(dailyRows, holders, 'D');
    const wk = toWeeklyRows(dailyRows);
    const weekly = { ...buildSeries(wk.rows, holders, 'W'), viewOf: wk.viewOf };
    const mo = toMonthlyRows(dailyRows);
    const monthly = { ...buildSeries(mo.rows, holders, 'M'), viewOf: mo.viewOf };
    return { ...d, weekly, monthly };
  }
  function derive(s){
    const baseRows = restore(s).slice();
    const baseStaticEnd = baseRows.length ? baseRows[baseRows.length - 1].date : '';
    return { baseRows, baseStaticEnd, ...deriveRows(baseRows, s.holders) };
  }

  const MARGIN_CALL = 130;          // a position below this gets a margin call
  const MARGIN_UTIL_WARN = 50;      // margin utilization % threshold for warning badge

  function bizDaysBetween(d1Iso, d2Iso){
    if(!d1Iso || !d2Iso || d2Iso <= d1Iso) return 0;
    const d1 = Date.parse(d1Iso + 'T00:00:00Z');
    const d2 = Date.parse(d2Iso + 'T00:00:00Z');
    if(!Number.isFinite(d1) || !Number.isFinite(d2) || d2 <= d1) return 0;
    const total = Math.round((d2 - d1) / 864e5);
    const weeks = Math.floor(total / 7), rem = total % 7;
    let biz = weeks * 5;
    const wd1 = new Date(d1).getUTCDay();
    for(let off = 1; off <= rem; off++){
      const wd = (wd1 + off) % 7;
      if(wd !== 0 && wd !== 6) biz++;
    }
    return biz;
  }

  // Historical scrubber uses S.dates as its calendar; S.stock.end uses precomputed
  // S.stock.disposalForecast (built in Python with the full market calendar).
  function attentionForecast(asOf){
    if(asOf === S.stock.end && S.stock.disposalForecast && typeof S.stock.disposalForecast === 'object'){
      const df = S.stock.disposalForecast;
      return {
        warnTomorrow: !!df.warnTomorrow,
        triggersTomorrow: Array.isArray(df.triggers) ? df.triggers : (Array.isArray(df.triggersTomorrow) ? df.triggersTomorrow : []),
        nearThresholds: Array.isArray(df.nearThresholds) ? df.nearThresholds : [],
        consec: df.consec || 0, n10: df.n10 || 0, n30: df.n30 || 0
      };
    }
    const notices = S.stock.notices || [];
    if(!notices.length) return null;
    const byDate = new Map();
    for(const n of notices){
      if(!n.date || n.date > asOf) continue;
      const reason = n.reason || '';
      const prev = byDate.get(n.date);
      if(!prev){
        byDate.set(n.date, { date: n.date, count: n.count, reasons: reason ? [reason] : [] });
      } else {
        if(reason && !prev.reasons.includes(reason)) prev.reasons.push(reason);
        if(has(n.count) && (!has(prev.count) || n.count > prev.count)) prev.count = n.count;
      }
    }
    for(const rec of byDate.values()) rec.reason = rec.reasons.join('；');

    const noticedToday = byDate.has(asOf);
    const calUpto = S.dates.filter(d => d <= asOf);

    let resetDate = '';
    for(const p of S.stock.punishes || []){
      if(p.start && p.end && p.end < asOf && p.end > resetDate) resetDate = p.end;
    }
    const clause1Re = /第[一1]款/;
    const qualifyingRe = /第[一二三四五六七八1-8]款/;
    const qualifyingDates = new Set();
    const clause1Dates = new Set();
    for(const [d, rec] of byDate.entries()){
      if(d > resetDate && qualifyingRe.test(rec.reason)){
        qualifyingDates.add(d);
        if(clause1Re.test(rec.reason)) clause1Dates.add(d);
      }
    }

    let consec = 0;
    if(qualifyingDates.has(asOf)){
      for(let i = calUpto.length - 1; i >= 0; i--){
        if(qualifyingDates.has(calUpto[i])) consec++; else break;
      }
    }
    let consec1 = 0;
    if(clause1Dates.has(asOf)){
      for(let i = calUpto.length - 1; i >= 0; i--){
        if(clause1Dates.has(calUpto[i])) consec1++; else break;
      }
    }
    const n9 = calUpto.slice(-9).filter(d => qualifyingDates.has(d)).length;
    const n10 = calUpto.slice(-10).filter(d => qualifyingDates.has(d)).length;
    const n29 = calUpto.slice(-29).filter(d => qualifyingDates.has(d)).length;
    const n30 = calUpto.slice(-30).filter(d => qualifyingDates.has(d)).length;

    const suppressed = !!pickPunish(asOf);
    const triggers = [];
    const near = [];
    if(!suppressed){
      if(consec1 >= 2) triggers.push('連3');
      if(consec >= 4) triggers.push('連5');
      if(n9 >= 5) triggers.push('10日6次');
      if(n29 >= 11) triggers.push('30日12次');
      if(consec1 >= 2) near.push({ rule: '連3（第1款）', current: consec1, target: 3, need: Math.max(0, 3 - consec1) });
      else if(consec === 2) near.push({ rule: '連3*', current: 2, target: 3, need: 1, watchConsec3: true });
      if(consec >= 3) near.push({ rule: '連5', current: consec, target: 5, need: Math.max(0, 5 - consec) });
      if(n9 >= 4) near.push({ rule: '10日6次', current: n9, target: 6, need: Math.max(0, 6 - n9) });
      if(n29 >= 9) near.push({ rule: '30日12次', current: n29, target: 12, need: Math.max(0, 12 - n29) });
    }
    if(!noticedToday && !triggers.length && !near.length) return null;
    return { warnTomorrow: triggers.length > 0, suppressed, triggersTomorrow: triggers, nearThresholds: near, consec, consec1, n10, n30 };
  }

  // True when a disposition interval overlaps a daily or weekly row [from..date].
  const hitsPunish = (e, r) => !!(e && e.start && e.end && e.start <= r.date && (r.from || r.date) <= e.end);
  function pickPunish(d, row){
    const list = S.stock.punishes || [];
    const best = arr => arr.slice().sort((a, b) =>
      (b.start > a.start ? 1 : b.start < a.start ? -1 : 0) ||
      ((Number(b.interval) || 0) - (Number(a.interval) || 0)))[0];
    const active = list.filter(e => row ? hitsPunish(e, row) : (e.start <= d && d <= e.end));
    if(active.length) return { rec: best(active), upcoming: false };
    if(row) return null;
    const upcoming = list.filter(e => e.start && (e.announced || e.start) <= d && e.start > d);
    return upcoming.length ? { rec: best(upcoming), upcoming: true } : null;
  }

  // ── KPI cards (Plan A: Zero-Duplication Single-Tier 4-Column Sheet) ──
  const WARN_SVG = '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 2L14.5 13.5H1.5L8 2Z"/><path d="M8 6.5V9.5"/><circle cx="8" cy="11.6" r=".6" fill="currentColor" stroke="none"/></svg>';
  const kpisEl = document.getElementById('kpis');
  kpisEl.addEventListener('click', e => {
    const btn = e.target.closest('#kpi-toggle');
    if(!btn) return;
    ledgerOpen = !ledgerOpen;
    try { localStorage.setItem(KPI_OPEN_KEY, String(ledgerOpen)); } catch {}
    kpisEl.dataset.open = String(ledgerOpen);
    btn.setAttribute('aria-expanded', String(ledgerOpen));
    const lbl = btn.querySelector('.kpi-toggle-lbl');
    if(lbl) lbl.textContent = ledgerOpen ? '收合明細' : '展開明細';
  });

  function renderKpis(){
    // Everything on the sheet is "as of" the selected session.
    const R = S.rows.slice(0, sel+1), n = R.length, last = R[n-1], prev = R[n-2] || {};
    // An appended live bar carries OHLCV only; read valuation, chip, credit,
    // and foreign-holding KPIs from the latest static session so they stay visible.
    const isLiveAppend = !!(last._live && last.date > S.baseStaticEnd && n > 1);
    const chipR = isLiveAppend ? R.slice(0, -1) : R;
    const chipN = chipR.length;
    const chipLast = chipR[chipN - 1];
    const chipSel = isLiveAppend ? sel - 1 : sel;
    const lastN = (k, d) => sumOf(chipR.slice(-d).map(r=>r[k]));
    const chg = has(last.close) && has(prev.close) ? last.close - prev.close : null;
    const pct = has(chg) && prev.close ? chg/prev.close*100 : null;
    const live = activeLiveQuote();
    const dispClose = live ? live.price : last.close;
    const dispChg = live ? live.change : chg;
    const dispPct = live ? live.changePct : pct;
    const liveMeta = live
      ? `<span class="live-bdg${live.state === 'regular' ? '' : ' closed'}">${live.state === 'regular' ? '盤中即時' : '今日'}${live.timeText ? ' ' + esc(live.timeText) : ''}</span>`
      : `<span class="kpi-col-meta">${fd(last.date)}</span>`;
    const H = (S.stock.holders||[]).filter(h => h.date <= last.date), h1 = H[H.length-1], h0 = H[H.length-2];
    const hd = (k) => h1 && h0 && has(h1[k]) && has(h0[k]) ? h1[k]-h0[k] : null;
    // Main force runs a day behind the TWSE data on some evenings; quote the
    // latest day it actually has (up to the selected one) rather than a blank.
    const mfRow = [...chipR].reverse().find(r=>has(r.mainForce));
    const mfIdx = mfRow ? chipR.indexOf(mfRow) : -1;
    const mf5 = mfIdx >= 0 ? sumOf(chipR.slice(Math.max(0,mfIdx-4), mfIdx+1).map(r=>r.mainForce)) : null;

    // The phone's quick bar repeats who and where, as of the same session
    document.getElementById('qbar-name').textContent = `${S.stock.code} ${S.stock.name}`;
    document.getElementById('qbar-px').innerHTML = `${nf(dispClose,2)} ` +
      `<span class="${cls(dispChg)}">${sgn(dispChg,2)} (${sgn(dispPct,2)}%)</span> · ${live ? (live.state === 'regular' ? '即時' : fd(live.date).slice(5)) : fd(last.date).slice(5)}`;

    const alertBox = document.getElementById('alert-badges');
    if(alertBox){
      const d = last.date;
      const chipD = chipLast.date;
      const pHit = pickPunish(d);
      const nRec = (S.stock.notices || []).find(e => e.date === d) ||
        (isLiveAppend ? (S.stock.notices || []).find(e => e.date === chipD) : null);
      const pills = [];
      const isFullDeliv = !!(last.fullDelivery || chipLast.fullDelivery || (chipD === S.stock.end && S.stock.fullDelivery) ||
        (pHit && /全額交割|變更交易/.test((pHit.rec.measure || '') + (pHit.rec.condition || ''))));
      if(isFullDeliv){
        pills.push('<span class="alert-bdg full-delivery" title="變更交易方法／全額交割">全額交割</span>');
      }
      if(pHit){
        const p = pHit.rec;
        const ivNum = Number(p.interval);
        const iv = ivNum > 0 ? ` ${nf(ivNum)}分盤` : '';
        const spanTxt = p.start && p.end ? `${fd(p.start)} – ${fd(p.end)}` : '';
        const tip = [p.measure, p.condition, spanTxt].filter(Boolean).join(' · ');
        let tail = '';
        if(!pHit.upcoming && p.end){
          const nextPunish = (d === S.stock.end && S.stock.disposalForecast && S.stock.disposalForecast.hasNextPunish !== undefined)
            ? !!S.stock.disposalForecast.hasNextPunish
            : (S.stock.punishes || []).some(e => e && e.start && e.end && (e.announced || e.start) <= d && e.start > d && e.end > p.end);
          if(nextPunish){
            tail = ' · 接續處置';
          } else {
            const daysLeft = (d === S.stock.end && S.stock.disposalForecast && has(S.stock.disposalForecast.punishDaysLeft))
              ? S.stock.disposalForecast.punishDaysLeft : bizDaysBetween(d, p.end);
            tail = daysLeft === 0 ? ' · 明日出關' : ` · 倒數 ${nf(daysLeft)} 日出關`;
          }
        }
        const lbl = pHit.upcoming
          ? `即將處置${iv}${p.start ? ` · ${fd(p.start).slice(5)} 起` : ''}`
          : `處置${iv}${p.end ? ` · 至 ${fd(p.end).slice(5)}` : ''}${tail}`;
        pills.push(`<span class="alert-bdg punish" title="${esc(tip)}">${esc(lbl)}</span>`);
      } else {
        const fc = attentionForecast(isLiveAppend ? chipD : d);
        if(fc && fc.warnTomorrow && fc.triggersTomorrow.length){
          const nearTxt = fc.nearThresholds.map(x => `${x.rule} (${x.current}/${x.target})`).join('、');
          const tip = `連續注意 ${fc.consec} 日 · 近10日 ${fc.n10} 次 · 近30日 ${fc.n30} 次` + (nearTxt ? ` · ${nearTxt}` : '');
          pills.push(`<span class="alert-bdg warn-dispose" title="${esc(tip)}">明日再注意即處置（${esc(fc.triggersTomorrow.join('、'))}）</span>`);
        }
      }
      if(nRec){
        const cntNum = Number(nRec.count);
        const cnt = cntNum > 0 ? `（第 ${nf(cntNum)} 次）` : '';
        pills.push(`<span class="alert-bdg notice" title="${esc(nRec.reason || '注意交易資訊')}">${esc('注意股' + cnt)}</span>`);
      }
      if(pills.length){
        pills.push('<a class="alert-link" href="market.html#disposal">處置預警總覽 →</a>');
      }
      alertBox.innerHTML = pills.join('');
    }

    const avgV = S.avgVol[sel];
    const volRatio = has(last.volume) && has(avgV) && avgV > 0 ? last.volume / avgV : null;

    const colored = (v, text) => {
      const c = cls(v);
      return c ? `<span class="${c}">${text}</span>` : text;
    };

    // A 5/20-day sum converts at the selected day's close and average
    // volume, as 籌碼排行 does, so the two pages agree.
    const f1 = conv(chipLast.foreign, chipSel), f5 = conv(lastN('foreign', 5), chipSel), f20 = conv(lastN('foreign', 20), chipSel);
    const t1 = conv(chipLast.trust, chipSel),   t5 = conv(lastN('trust', 5), chipSel),   t20 = conv(lastN('trust', 20), chipSel);
    const d1 = conv(chipLast.dealer, chipSel);
    const dp = conv(chipLast.dealerProp, chipSel), dh = conv(chipLast.dealerHedge, chipSel);
    const d5 = conv(lastN('dealer', 5), chipSel), d20 = conv(lastN('dealer', 20), chipSel);
    const hasDealerSplit = has(chipLast.dealerProp) || has(chipLast.dealerHedge);
    const dSub = hasDealerSplit
      ? [`自行 ${colored(dp, fsgn(dp))}`, `避險 ${colored(dh, fsgn(dh))}`]
      : [`5日 ${colored(d5, fsgn(d5))}`, `20日 ${colored(d20, fsgn(d20))}`];
    const mf1 = mfRow ? conv(mfRow.mainForce, mfIdx) : null;
    const mf5u = conv(mf5, mfIdx);
    const instTot = conv(S.instTotal[chipSel], chipSel);
    const unitName = UNITS[unit].name;

    const instDriver = (() => {
      const af = has(chipLast.foreign) ? Math.abs(chipLast.foreign) : -1;
      const at = has(chipLast.trust) ? Math.abs(chipLast.trust) : -1;
      if(af >= at && af > 0) return colored(chipLast.foreign, chipLast.foreign > 0 ? '外資主導買超' : '外資主導賣超');
      if(at > 0) return colored(chipLast.trust, chipLast.trust > 0 ? '投信主導買超' : '投信主導賣超');
      if(has(chipLast.dealer) && chipLast.dealer !== 0) return colored(chipLast.dealer, chipLast.dealer > 0 ? '自營主導買超' : '自營主導賣超');
      return '';
    })();

    const smRatio = has(chipLast.shortBalance) && has(chipLast.marginBalance) && chipLast.marginBalance > 0
      ? +(chipLast.shortBalance / chipLast.marginBalance * 100).toFixed(2) : null;
    const mUtil = has(chipLast.marginBalance) && has(chipLast.marginQuota) && chipLast.marginQuota > 0
      ? +(chipLast.marginBalance / chipLast.marginQuota * 100).toFixed(2) : null;
    const fh5Row = chipN > 5 ? chipR[chipN - 6] : null;
    const fh5Chg = has(chipLast.foreignHoldPct) && fh5Row && has(fh5Row.foreignHoldPct)
      ? +(chipLast.foreignHoldPct - fh5Row.foreignHoldPct).toFixed(2) : null;
    const ratioLow = has(chipLast.marginRatio) && chipLast.marginRatio < MARGIN_CALL;
    const mUtilHigh = has(mUtil) && mUtil >= MARGIN_UTIL_WARN;
    const m5 = lastN('marginChange', 5);

    const flowRows = [
      { k: '外資買賣超', v: f1, subs: [`5日 ${colored(f5, fsgn(f5))}`, `20日 ${colored(f20, fsgn(f20))}`] },
      { k: '投信買賣超', v: t1, subs: [`5日 ${colored(t5, fsgn(t5))}`, `20日 ${colored(t20, fsgn(t20))}`] },
      { k: '自營買賣超', v: d1, subs: dSub },
      { k: `主力買賣超${mfRow && mfRow !== chipLast ? ' · ' + fd(mfRow.date).slice(5) : ''}`, v: mf1, subs: [`5日 ${colored(mf5u, fsgn(mf5u))}`] }
    ];

    const spans = arr => arr.filter(Boolean).map(s => `<span>${s}</span>`).join('');
    const ledgerRow = (k, v, subs = [], opts = {}) => {
      const { valCls = '' } = opts;
      const subHtml = subs.length ? `<div class="lr-sub n">${spans(subs)}</div>` : '';
      return `<div class="lr kpi">` +
        `<div class="lr-main"><span class="lr-k k">${k}</span><span class="lr-v v${valCls ? ' ' + valCls : ''}">${v}</span></div>` +
        `${subHtml}</div>`;
    };

    const hDateShort = h1 ? fd(h1.date).slice(5) : '';
    const bigPctChg = hd('big400Pct'), bigCntChg = hd('big400'), holdChg = hd('holders');

    const creditTopMeta = ratioLow
      ? `<span class="kpi-warn">${WARN_SVG}低於 ${MARGIN_CALL}% 追繳線</span>`
      : `<span class="kpi-col-meta">${has(chipLast.marginRatio) ? `追繳線 ${MARGIN_CALL}%` : '張 / %'}</span>`;
    const creditHero = has(chipLast.marginRatio)
      ? `<span class="kpi-hero-val${ratioLow ? ' alert-val' : ''}">${nf(chipLast.marginRatio, 1)}%</span><span class="kpi-hero-note">融資維持率</span>`
      : has(chipLast.marginBalance)
        ? `<span class="kpi-hero-val">${nf(chipLast.marginBalance)}</span><span class="kpi-hero-note">融資張數</span>`
        : `<span class="kpi-hero-val">${has(chipLast.dayTradePct) ? nf(chipLast.dayTradePct, 1) + '%' : '—'}</span><span class="kpi-hero-note">當沖比</span>`;

    const col = (id, title, metaHtml, heroHtml, rowsHtml, extraCls = '') =>
      `<section class="kpi-group kpi-col${extraCls ? ' ' + extraCls : ''}" data-group="${id}" aria-labelledby="kg-${id}">` +
        `<div class="kpi-col-top">` +
          `<div class="kpi-col-hd"><h3 id="kg-${id}">${title}</h3>${metaHtml}</div>` +
          `<div class="kpi-hero">${heroHtml}</div>` +
        `</div>` +
        `<div class="lr-list">${rowsHtml}</div>` +
      `</section>`;

    kpisEl.dataset.open = String(ledgerOpen);
    kpisEl.innerHTML =
      `<h2 class="sr-only" id="kpis-heading">個股籌碼概況</h2>` +
      `<div class="kpi-grid" id="kpi-ledger">` +
        col('price', '價量與估值',
          liveMeta,
          `<span class="kpi-hero-val price ${cls(dispChg)}">${nf(dispClose, 2)}</span>` +
          (has(dispChg) ? `<span class="kpi-hero-delta ${cls(dispChg)}">${sgn(dispChg, 2)} (${sgn(dispPct, 2)}%)</span>` : ''),
          [
            ledgerRow('成交量', has(last.volume) ? `${nf(last.volume)} 張` : '—',
              has(avgV) && avgV > 0 ? [`20日均 ${nf(Math.round(avgV))} 張`, has(volRatio) ? `量比 ${volRatio.toFixed(2)}x` : ''] : ['—']),
            ledgerRow('本益比 (PE)', has(chipLast.pe) ? `${nf(chipLast.pe, 1)} 倍` : '—'),
            ledgerRow('淨值比 (PB)', has(chipLast.pb) ? `${nf(chipLast.pb, 2)} 倍` : '—'),
            ledgerRow('殖利率', has(chipLast.yield) ? `${nf(chipLast.yield, 1)}%` : '—')
          ].join('')) +
        col('inst', '法人與主力',
          `<span class="pulse-tag">單位：${unitName}</span>`,
          `<span class="kpi-hero-val ${cls(instTot)}">${fsgn(instTot)}</span>` +
          `<span class="kpi-hero-note">三大合計${instDriver ? ' · ' + instDriver : ''}</span>`,
          flowRows.map(item => ledgerRow(item.k, fsgn(item.v), item.subs, { valCls: cls(item.v) })).join('')) +
        col('credit', '信用交易',
          creditTopMeta,
          creditHero,
          [
            ledgerRow('融資餘額', has(chipLast.marginBalance) ? `${nf(chipLast.marginBalance)} 張` : '—',
              [
                `增減 ${colored(chipLast.marginChange, sgn(chipLast.marginChange))}`,
                `5日 ${colored(m5, sgn(m5))}`,
                mUtilHigh ? `<span class="kpi-warn">${WARN_SVG}使用率 ${nf(mUtil, 1)}%</span>` : ''
              ]),
            ledgerRow('融券餘額', has(chipLast.shortBalance) ? `${nf(chipLast.shortBalance)} 張` : '—',
              [`增減 ${colored(chipLast.shortChange, sgn(chipLast.shortChange))}`, `券資比 ${has(smRatio) ? nf(smRatio, 1) + '%' : '—'}`]),
            ledgerRow('借券賣出', has(chipLast.sblShortBalance) ? `${nf(chipLast.sblShortBalance)} 張` : '—',
              [`當日賣 ${has(chipLast.sblShortSell) ? nf(chipLast.sblShortSell) + ' 張' : '—'}`]),
            ledgerRow('當沖比', has(chipLast.dayTradePct) ? `${nf(chipLast.dayTradePct, 1)}%` : '—',
              [`當沖量 ${has(chipLast.dayTradeLots) ? nf(chipLast.dayTradeLots) + ' 張' : '—'}`])
          ].join(''),
          ratioLow ? 'is-alert' : '') +
        col('holders', '持股結構',
          `<span class="kpi-col-meta">${hDateShort ? '集保 ' + hDateShort : '集保'}</span>`,
          `<span class="kpi-hero-val">${has(h1 && h1.big400Pct) ? nf(h1.big400Pct, 2) + '%' : '—'}</span>` +
          (has(bigPctChg) ? `<span class="kpi-hero-delta ${cls(bigPctChg)}">${sgn(bigPctChg, 2)}%</span>` : '') +
          `<span class="kpi-hero-note">大戶 &gt;400張</span>`,
          [
            ledgerRow('大戶人數 (>400張)', has(h1 && h1.big400) ? `${nf(h1.big400)} 人` : '—',
              [`較前週 ${colored(bigCntChg, sgn(bigCntChg))}`]),
            ledgerRow('股東人數（散戶）', has(h1 && h1.holders) ? `${nf(h1.holders)} 人` : '—',
              [`較前週 ${colored(holdChg, sgn(holdChg))}`]),
            ledgerRow('外資持股比率', has(chipLast.foreignHoldPct) ? `${nf(chipLast.foreignHoldPct, 2)}%` : '—',
              [has(fh5Chg) ? `5日 ${colored(fh5Chg, sgn(fh5Chg, 2) + ' pp')}` : '—'])
          ].join('')) +
      `</div>` +
      `<div class="kpi-foot">` +
        `<button type="button" class="kpi-toggle" id="kpi-toggle" aria-expanded="${ledgerOpen}" aria-controls="kpi-ledger">` +
          `<span class="kpi-toggle-lbl">${ledgerOpen ? '收合明細' : '展開明細'}</span>` +
          `<span class="chev" aria-hidden="true">▴</span></button></div>`;
  }

  // ── Chart ─────────────────────────────────────────────────
  // Stacked panels on one shared trading-day (or calendar-week) axis.
  // Optional panel groups can be toggled off to shorten the stack.
  const ALL_PANELS = [
    { id:'K',      name:'日 K',                      grp:null },
    { id:'VOL',    name:'成交量（張）',               grp:null },
    { id:'INST',   name:'三大法人買賣超（張）',       grp:null },
    { id:'MAIN',   name:'主力買賣超（張）',           grp:'main' },
    { id:'MCHG',   name:'融資增減（張）',             grp:'margin' },
    { id:'MBAL',   name:'融資餘額（張）',             grp:'margin' },
    { id:'MRATIO', name:'融資維持率（%）',            grp:'margin' },
    { id:'HOLD',   name:'股東人數',                   grp:'holders' },
    { id:'BIG',    name:'大戶持有佔比（>400 張，%）', grp:'holders' },
    { id:'PE',     name:'本益比（PE）',               grp:'pe' },
    { id:'CREDIT', name:'券資比與當沖比（%）',        grp:'credit' },
    { id:'SBL',    name:'借券賣出餘額（張）',         grp:'credit' },
    { id:'QFII',   name:'外資持股比率（%）',          grp:'qfii' }
  ];
  const V = () => kPeriod === 'M' ? S.monthly : kPeriod === 'W' ? S.weekly : S;
  const vSel = () => kPeriod === 'D' ? sel : V().viewOf[sel];
  const activePanels = () => ALL_PANELS.filter(p => !p.grp || panelOn[p.grp]);

  document.getElementById('app').hidden = false;      // measure a visible box
  // Set once ECharts has arrived (whenCharts, below); until then the figures
  // and tables are drawn without it.
  let chart = null;

  function layout(){
    const panels = activePanels();
    const narrow = isNarrow();
    const coarse = isCoarse ? isCoarse() : false;
    const small = narrow || coarse;
    const baseGap = small ? 36 : 34, floatGap = 56;
    const top0 = narrow ? 30 : 28, foot = narrow ? 34 : 44;
    const mainH = narrow ? 200 : 280, subH = narrow ? 62 : 84;
    const grids = [], idxOf = {}; let top = top0;
    panels.forEach((p, i)=>{
      if(i > 0) top += (small && p.id === 'INST') ? floatGap : baseGap;
      const h = i===0 ? mainH : subH;
      idxOf[p.id] = i;
      grids.push({id:p.id, name:p.name, top, height:h});
      top += h;
    });
    return { grids, idxOf, narrow, coarse, left: narrow ? 46 : 70, right: narrow ? 12 : 26, totalH: top + foot };
  }
  let L = layout();

  // The window ends at the selected session, with a little room after it
  // when there is any, so the day in focus is never pinned to the edge.
  const zoomOpt = () => {
    const view = V(), n = view.dates.length;
    const bars = kPeriod === 'M' ? Math.max(3, Math.round(range / 21))
      : kPeriod === 'W' ? Math.max(6, Math.round(range / 5)) : range;
    if(!range || bars >= n) return {start:0, end:100};
    const end = Math.min(n-1, vSel() + Math.round(bars/6));
    return {startValue:Math.max(0, end-bars+1), endValue:end};
  };
  function applyZoom(z){
    if(!chart || !z) return;
    syncZoomProgrammatic = true;
    try { chart.dispatchAction({type:'dataZoom', ...z}); } finally { syncZoomProgrammatic = false; }
  }

  function tooltipFormatter(params){
    if(!params || !params.length) return '';
    const view = V(), i = params[0].dataIndex, r = view.rows[i];
    if(!r) return '';
    const p = view.rows[i-1];
    const li = (label,val,color)=>
      `<div style="display:flex;justify-content:space-between;gap:18px;line-height:1.65">
         <span style="color:${COLORS.ink2}">${color?`<i style="display:inline-block;width:8px;height:8px;border-radius:2px;background:${color};margin-right:6px"></i>`:''}${label}</span>
         <span style="font-variant-numeric:tabular-nums;color:${COLORS.ink}">${val}</span></div>`;
    const sv = v => has(v) ? `<span style="color:${colorOf(v)}">${sgn(v)}</span>` : '—';
    const fv = v => { const u = conv(v, i, view); return has(u) ? `<span style="color:${colorOf(u)}">${fsgn(u)}</span>` : '—'; };
    const chg = p && has(r.close) && has(p.close) ? r.close-p.close : null;
    const h = view.weekAt[i];
    const hasVal = has(r.pe) || has(r.pb) || has(r.yield);
    const nRec = kPeriod === 'D' ? (S.stock.notices || []).find(e => e.date === r.date) : null;
    const pHit = pickPunish(r.date, r);
    const pRec = pHit && pHit.rec;
    const pIv = pRec && Number(pRec.interval) > 0 ? `${nf(Number(pRec.interval))}分盤 · ` : '';
    const pSpan = pRec && pRec.start && pRec.end ? `${fd(pRec.start).slice(5)}–${fd(pRec.end).slice(5)}` : '';
    const nCnt = nRec && Number(nRec.count) > 0 ? `第 ${nf(Number(nRec.count))} 次` : '列入注意';
    return `<div style="min-width:220px;font-size:12.5px">
      <div style="color:${COLORS.ink};font-weight:600;margin-bottom:6px">${kPeriod === 'M'
        ? `${r.date.slice(0,4)}/${r.date.slice(5,7)} 月（${fd(r.from).slice(5)}–${fd(r.date).slice(5)}）`
        : kPeriod === 'W' ? `${fd(r.from)} – ${fd(r.date).slice(5)} 週` : fd(r.date)}</div>
      ${li('開 / 收', `${nf(r.open,2)} / ${nf(r.close,2)}`)}
      ${li('高 / 低', `${nf(r.high,2)} / ${nf(r.low,2)}`)}
      ${li(kPeriod === 'M' ? '月漲跌' : kPeriod === 'W' ? '週漲跌' : '漲跌', has(chg) ? `<span style="color:${colorOf(chg)}">${sgn(chg,2)} (${sgn(chg/p.close*100,2)}%)</span>` : '—')}
      ${li('成交量', nf(r.volume)+' 張')}
      ${hasVal ? li('PE / PB / 殖利率', `${has(r.pe) ? nf(r.pe,1) : '—'} / ${has(r.pb) ? nf(r.pb,2) : '—'} / ${has(r.yield) ? nf(r.yield,2)+'%' : '—'}`) : ''}
      ${pRec ? li('處置中', esc(pIv + pSpan), COLORS.punishInk) : ''}
      ${nRec ? li('注意股', esc(nCnt), COLORS.noticeInk) : ''}
      ${kPeriod === 'D' && r.raw ? li('實際開 / 收（還原前）', `${nf(r.raw.open,2)} / ${nf(r.raw.close,2)}`) +
                li('實際成交量', nf(r.raw.volume)+' 張') : ''}
      ${li('外資', fv(r.foreign), COLORS.foreign)}
      ${li('投信', fv(r.trust), COLORS.trust)}
      ${li('自營商', fv(r.dealer), COLORS.dealer)}
      ${(has(r.dealerProp) || has(r.dealerHedge)) ? li('自營自行 / 避險', `${fv(r.dealerProp)} / ${fv(r.dealerHedge)}`) : ''}
      ${li('三大法人合計', fv(view.instTotal[i]))}
      ${li('主力買賣超', fv(r.mainForce))}
      ${li('融資增減', sv(r.marginChange))}
      ${li('融資餘額', nf(r.marginBalance), COLORS.margin)}
      ${li('融資維持率（估）', has(r.marginRatio) ? nf(r.marginRatio,1)+'%' : '—', COLORS.margin)}
      ${has(r.marginBalance) && has(r.marginQuota) && r.marginQuota > 0 ? li('融資使用率', nf(r.marginBalance / r.marginQuota * 100, 1)+'%') : ''}
      ${has(r.shortBalance) ? li('融券餘額 / 券資比', `${nf(r.shortBalance)} 張 / ${has(r.marginBalance) && r.marginBalance > 0 ? nf(r.shortBalance / r.marginBalance * 100, 1)+'%' : '—'}`) : ''}
      ${has(r.sblShortBalance) ? li('借券賣出餘額', nf(r.sblShortBalance)+' 張') : ''}
      ${has(r.dayTradePct) ? li('當沖比', nf(r.dayTradePct, 1)+'%') : ''}
      ${has(r.foreignHoldPct) ? li('外資持股比率', nf(r.foreignHoldPct, 2)+'%', COLORS.foreign) : ''}
      ${h ? `<div style="margin-top:6px;padding-top:5px;border-top:1px solid ${COLORS.line}">
        ${li('股東人數 '+fd(h.date).slice(5), nf(h.holders), COLORS.holders)}
        ${li('>400 張 人數 / 持股', `${nf(h.big400)} / ${nf(h.big400Pct,2)}%`, COLORS.big)}
        ${li('>1000 張 人數 / 持股', `${nf(h.big1000)} / ${nf(h.big1000Pct,2)}%`)}</div>` : ''}
    </div>`;
  }

  const signBars = (name, data, i) => ({
    name, type:'bar', data, xAxisIndex:i, yAxisIndex:i, barWidth:barWidth(data.length),
    itemStyle:{color:p => p.value>=0 ? COLORS.up : COLORS.down},
    markLine:{silent:true, symbol:'none', data:[{yAxis:0}], lineStyle:{color:COLORS.ink4, width:1}, label:{show:false}}
  });
  const line = (name, data, i, color, extra={}) => ({
    name, type:'line', data, xAxisIndex:i, yAxisIndex:i, showSymbol:false, symbolSize:6,
    lineStyle:{width:extra.width||2, color}, itemStyle:{color}, ...extra
  });

  // Where the prices before were rescaled: a labelled rule on the K panel.
  const adjMarks = () => {
    const view = V();
    const data = (S.stock.adjustments || []).map(e => {
      const x = kPeriod !== 'D' ? view.dates.find(d => d >= e.date) : e.date;
      return x ? { name: e.kind, xAxis: x } : null;
    }).filter(Boolean);
    return {silent:true, symbol:'none', animation:false,
      lineStyle:{color:COLORS.ink4, width:1, type:'dotted'},
      label:{position:'insideEndTop', color:COLORS.ink2, fontSize:11, formatter:p=>p.name}, data};
  };

  // Historical disposition (處置) windows shaded gently on the K panel.
  // Overlapping or back-to-back windows merge into one continuous band so
  // shading does not stack and labels do not collide.
  const punishAreas = () => {
    const view = V(), rows = view.rows;
    if(!rows.length) return undefined;
    const spans = [];
    for(const e of S.stock.punishes || []){
      let i0 = -1, i1 = -1;
      for(let i = 0; i < rows.length; i++){
        if(hitsPunish(e, rows[i])){ if(i0 < 0) i0 = i; i1 = i; }
      }
      if(i0 < 0) continue;
      const iv = Number(e.interval);
      spans.push({ i0, i1, iv: iv > 0 ? iv : null });
    }
    if(!spans.length) return undefined;
    spans.sort((a, b) => a.i0 - b.i0 || a.i1 - b.i1);
    const merged = [];
    for(const sp of spans){
      const prev = merged[merged.length - 1];
      if(prev && sp.i0 <= prev.i1 + 1){
        if(sp.i1 > prev.i1) prev.i1 = sp.i1;
        if(sp.iv && prev.ivs[prev.ivs.length - 1] !== sp.iv) prev.ivs.push(sp.iv);
      } else {
        merged.push({ i0: sp.i0, i1: sp.i1, ivs: sp.iv ? [sp.iv] : [] });
      }
    }
    const data = merged.map(m => {
      const ivs = [...new Set(m.ivs)];
      const name = ivs.length ? `處置${ivs.map(v => nf(v)).join('→')}分` : '處置';
      return [{ name, xAxis: rows[m.i0].date }, { xAxis: rows[m.i1].date }];
    });
    return {silent:true, animation:false,
      itemStyle:{color:alpha(COLORS.punishInk, .10), borderColor:alpha(COLORS.punishInk, .45), borderWidth:1},
      label:{position:'insideTop', color:COLORS.punishInk, fontSize:11, fontWeight:600}, data};
  };

  // MA legend over the K panel, reading the selected session's values.
  // Clicking an entry hides or shows that line.
  const MAS = {MA5:'ma5', MA20:'ma20', MA60:'ma60', MA240:'ma240'};
  const maLegend = () => {
    const view = V(), si = vSel();
    return {data:Object.keys(MAS), top:L.grids[0].top-22, right:L.right,
      itemWidth:L.narrow?10:14, itemHeight:3, itemGap:L.narrow?6:14, icon:'rect',
      textStyle:{color:COLORS.ink2, fontSize:L.narrow?11:12},
      inactiveColor:COLORS.ink4,
      formatter:n => {
        if(L.narrow) return n;
        const v = view[MAS[n]][si];
        return typeof v === 'number' ? `${n} ${nf(v,2)}` : n;
      }};
  };

  // A dashed vertical rule on every active panel at the selected session. Hung on
  // empty line series with fixed ids, so a date change can move it without
  // rebuilding the chart (and losing the user's zoom).
  const selMarks = () => L.grids.map((_,i)=>({
    id:'sel'+i, type:'line', data:[], silent:true, xAxisIndex:i, yAxisIndex:i,
    markLine:{silent:true, symbol:'none', animation:false, label:{show:false},
      lineStyle:{color:COLORS.ink3, width:1, type:'dashed'}, data:[{xAxis:V().dates[vSel()]}]}
  }));

  // 法人 panel: one item on → red/green bars by sign, like every other flow
  // panel. Several → the desks stack in their own hues (buys above zero, sells
  // below) and 合計 is a line over them. 合計 is always all three desks.
  function instSeries(instIdx){
    const view = V(), R = view.rows;
    const on = Object.keys(INST).filter(k=>instOn[k]);
    const val = k => (k==='total' ? view.instTotal : R.map(r=>r[k])).map((v,i)=>gap(conv(v,i,view)));
    if(on.length === 1) return [signBars(INST[on[0]]+'買賣超', val(on[0]), instIdx)];
    return [
      ...on.filter(k=>k!=='total').map(k=>({
        name:INST[k], type:'bar', stack:'inst', data:val(k), barWidth:barWidth(R.length),
        xAxisIndex:instIdx, yAxisIndex:instIdx, itemStyle:{color:COLORS[k]} })),
      ...(instOn.total ? [line('三大法人合計', val('total'), instIdx, COLORS.ink, {
        lineStyle:{width:1, color:COLORS.ink, opacity:.7}})] : []),
      { type:'line', data:[], silent:true, xAxisIndex:instIdx, yAxisIndex:instIdx,
        markLine:{silent:true, symbol:'none', data:[{yAxis:0}], lineStyle:{color:COLORS.ink4, width:1}, label:{show:false}} }
    ];
  }
  const instTitle = () => {
    const on = Object.keys(INST).filter(k=>instOn[k]);
    const who = on.length === 1 ? (on[0]==='total' ? '三大法人合計' : INST[on[0]]) : '三大法人';
    return `${who}買賣超（${UNITS[unit].name}）`;
  };
  const mainTitle = () => S.stock.tracked ? `主力買賣超（${UNITS[unit].name}）` : '主力買賣超 · 此股未提供';

  function renderChart(zoomOverride){
    L = layout();
    const el = document.getElementById('chart');
    // The height is set even without the chart, so nothing below it jumps later
    if(parseInt(el.style.height,10) !== L.totalH){ el.style.height = L.totalH+'px'; if(chart) chart.resize(); }
    if(!chart) return;
    const view = V(), R = view.rows, dates = view.dates, idx = L.idxOf;
    const zOpt = zoomOverride || zoomOpt();
    const lastIdx = L.grids.length - 1;
    const weekly = k => view.weekAt.map(h => h && has(h[k]) ? h[k] : '-');
    const all = L.grids.map((_,i)=>i);
    const titleEl = document.getElementById('chart-title');
    if(titleEl) titleEl.textContent = PERIOD_LABEL[kPeriod] + ' 與籌碼';

    const pArea = punishAreas();
    const series = [
      { name: kPeriod === 'M' ? '月K' : kPeriod === 'W' ? '週K' : '日K', type:'candlestick', data:view.ohlc, xAxisIndex:0, yAxisIndex:0, barWidth:barWidth(R.length),
        markLine: adjMarks(), ...(pArea ? { markArea: pArea } : {}),
        itemStyle:{color:COLORS.up, borderColor:COLORS.up, color0:COLORS.down, borderColor0:COLORS.down} },
      line('MA5',  view.ma5,  0, COLORS.ma5,  {width:1.5}),
      line('MA20', view.ma20, 0, COLORS.ma20, {width:1.5}),
      line('MA60', view.ma60, 0, COLORS.ma60, {width:1.5}),
      line('MA240', view.ma240, 0, COLORS.ma240, {width:1.5}),
      { name:'成交量', type:'bar', xAxisIndex:idx.VOL, yAxisIndex:idx.VOL, barWidth:barWidth(R.length),
        data: R.map(r=>({value:gap(r.volume),
          itemStyle:{color: has(r.close) && has(r.open) && r.close < r.open ? COLORS.down : COLORS.up}})) },
      ...instSeries(idx.INST)
    ];
    if(idx.MAIN !== undefined)
      series.push(signBars('主力買賣超', R.map((r,i)=>gap(conv(r.mainForce,i,view))), idx.MAIN));
    if(idx.MCHG !== undefined)
      series.push(signBars('融資增減', R.map(r=>gap(r.marginChange)), idx.MCHG));
    if(idx.MBAL !== undefined)
      series.push(line('融資餘額', R.map(r=>gap(r.marginBalance)), idx.MBAL, COLORS.margin,
        {areaStyle:{color:alpha(COLORS.margin,.10)}}));
    if(idx.MRATIO !== undefined)
      series.push(line('融資維持率', R.map(r=>gap(r.marginRatio)), idx.MRATIO, COLORS.margin,
        {markLine:{silent:true, symbol:'none', data:[{yAxis:MARGIN_CALL}],
          lineStyle:{color:COLORS.down, width:1, type:'dashed'}, label:{show:false}}}));
    if(idx.HOLD !== undefined)
      series.push(line('股東人數', weekly('holders'), idx.HOLD, COLORS.holders, {connectNulls:true, showSymbol:true, symbolSize:4}));
    if(idx.BIG !== undefined)
      series.push(line('大戶持有佔比', weekly('big400Pct'), idx.BIG, COLORS.big, {connectNulls:true, showSymbol:true, symbolSize:4}));
    if(idx.PE !== undefined)
      series.push(line('本益比', R.map(r=>gap(r.pe)), idx.PE, COLORS.ma60));
    if(idx.CREDIT !== undefined){
      series.push(line('券資比', R.map(r => has(r.shortBalance) && has(r.marginBalance) && r.marginBalance > 0
        ? +(r.shortBalance / r.marginBalance * 100).toFixed(2) : '-'), idx.CREDIT, COLORS.down));
      series.push(line('當沖比', R.map(r => gap(r.dayTradePct)), idx.CREDIT, COLORS.up));
    }
    if(idx.SBL !== undefined)
      series.push(line('借券賣出餘額', R.map(r => gap(r.sblShortBalance)), idx.SBL, COLORS.trust,
        {areaStyle:{color:alpha(COLORS.trust,.10)}}));
    if(idx.QFII !== undefined)
      series.push(line('外資持股比率', R.map(r => gap(r.foreignHoldPct)), idx.QFII, COLORS.foreign,
        {areaStyle:{color:alpha(COLORS.foreign,.10)}}));
    series.push(...selMarks());

    chart.setOption({
      backgroundColor:'transparent', animation:false,
      textStyle:{fontFamily:CHART_FONT},
      title: L.grids.map((g)=>({text: g.id==='K' ? PERIOD_LABEL[kPeriod]
          : g.id==='INST' ? instTitle()
          : g.id==='MAIN' ? mainTitle() : g.name,
        left:L.narrow?8:L.left+4, top:g.top-(L.narrow?22:22),
        textStyle:{color:COLORS.ink2, fontSize:L.narrow?11.5:12, fontWeight:600}})),
      grid: L.grids.map(g=>({left:L.left, right:L.right, top:g.top, height:g.height, outerBoundsMode:'none'})),
      xAxis: all.map(i=>({
        type:'category', data:dates, gridIndex:i,
        axisLine:{lineStyle:{color:COLORS.line}}, axisTick:{show:false}, splitLine:{show:false},
        axisPointer:{show:true, label:axisPointerLabel(i===lastIdx)},
        axisLabel: i===lastIdx ? {color:COLORS.ink3, fontSize:L.narrow?11:12, hideOverlap:true,
          formatter:v => (kPeriod === 'M' || kPeriod === 'W' || !range || range >= 252)
            ? (L.narrow ? v.slice(2,4)+'/'+v.slice(5,7) : v.slice(0,4)+'/'+v.slice(5,7))
            : v.slice(5,7)+'/'+v.slice(8,10)} : {show:false}
      })),
      yAxis: L.grids.map((g,i)=>({
        type:'value', gridIndex:i, scale: g.id==='K' || g.id==='MBAL' || g.id==='HOLD' || g.id==='BIG' || g.id==='PE' || g.id==='QFII',
        // Keep the 130% call line in view so the distance to it reads at a glance
        ...(g.id==='MRATIO' ? {min:v=>Math.min(MARGIN_CALL-10, Math.floor(v.min/10)*10),
                               max:v=>Math.ceil(v.max/10)*10} : {}),
        splitNumber: i===0 ? 5 : 3,
        axisLine:{show:false}, axisTick:{show:false}, splitLine:{lineStyle:{color:COLORS.line2}},
        axisLabel:{color:COLORS.ink3, fontSize:L.narrow?11:12, formatter:v=>{
          const a = Math.abs(v);
          if(a>=10000) return (v/10000).toFixed(v%10000===0 ? 0 : v%1000===0 ? 1 : 2)+'萬';
          // Keep K-line prices exact (e.g. 1,080 / 1,120) and only abbreviate non-K ticks
          // divisible by 100 so neighbouring mobile ticks never collapse into duplicate "1.1k".
          if(L.narrow && g.id!=='K' && a>=1000 && v%100===0) return (v/1000).toFixed(v%1000===0 ? 0 : 1)+'k';
          // 億 and % ticks on the flow panels can be fractions
          if((g.id==='INST' || g.id==='MAIN') && unit !== 'lots' && !Number.isInteger(v)) return nf(v, a<1 ? 2 : 1);
          if((g.id==='BIG' || g.id==='PE' || g.id==='CREDIT' || g.id==='QFII') && !Number.isInteger(v)) return nf(v, 1);
          return nf(v, g.id==='K' && a<100 ? 1 : 0);
        }}
      })),
      axisPointer:{link:[{xAxisIndex:'all'}], lineStyle:{color:COLORS.pointer, width:1, type:'dashed'},
        label:axisPointerLabel(true)},
      // Keep which MA lines the user switched off across rebuilds.
      legend: {...maLegend(), selected:((chart.getOption() || {}).legend || [{}])[0].selected},
      tooltip: chartTooltip({trigger:'axis', axisPointer:{type:'cross'}, formatter:tooltipFormatter}),
      dataZoom:[
        {type:'inside', xAxisIndex:all, ...zOpt, moveOnMouseMove:!L.narrow, preventDefaultMouseMove:!L.narrow},
        {type:'slider', xAxisIndex:all, height:L.narrow?26:20, bottom:10, ...zOpt,
         backgroundColor:COLORS.surface, borderColor:COLORS.line, fillerColor:alpha(COLORS.foreign,.16),
         handleStyle:{color:COLORS.zoomTrackOn, borderColor:COLORS.ink3}, moveHandleStyle:{color:COLORS.zoomTrackOn},
         dataBackground:{lineStyle:{color:COLORS.zoomTrack}, areaStyle:{color:COLORS.line2}},
         selectedDataBackground:{lineStyle:{color:COLORS.zoomTrackOn}, areaStyle:{color:COLORS.zoomFill}},
         textStyle:{color:COLORS.ink2, fontSize:11},
         labelFormatter:v => dates[Math.round(v)] ? fd(dates[Math.round(v)]) : ''}
      ],
      series
    }, {notMerge:true});

    const instSeg = document.getElementById('seg-inst');
    instSeg.style.top   = (L.grids[idx.INST].top - ((L.narrow || L.coarse) ? 54 : 31)) + 'px';
    instSeg.style.right = L.right + 'px';
  }

  // ── Broker tables & single-broker 60-day tracker ──────────
  // The 5/20-day windows exist only as of the latest session (the source
  // publishes them that way). One day, latest or not, is that day's own table.
  let trackedBroker = null, brChart = null;
  const isLatest = () => sel === S.rows.length - 1;
  function brokersFor(){
    if(period !== '1') return isLatest() ? (S.stock.brokers || {})[period] : null;
    const daily = S.stock.brokerDaily || {};
    let d = S.dates[sel];
    let c = daily[d];
    if(!c && S.rows[sel] && S.rows[sel]._live && S.baseStaticEnd && S.baseStaticEnd !== d){
      d = S.baseStaticEnd;
      c = daily[d];
    }
    if(!c) return null;
    const obj = x => ({name:x[0], buy:x[1], sell:x[2], net:x[3], pct:x[4]});
    return {updated:d, buy:c.buy.map(obj), sell:c.sell.map(obj)};
  }
  function renderBrokerTrack(){
    const box = document.getElementById('br-track');
    const daily = S && S.stock.brokerDaily;
    if(!box || !trackedBroker || !daily || !window.echarts || !Object.keys(daily).length){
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
      textStyle:{fontFamily:CHART_FONT},
      grid:{left: narrow ? 44 : 58, right: narrow ? 44 : 58, top:18, bottom:26},
      tooltip: chartTooltip({
        trigger:'axis', axisPointer:{type:'shadow'},
        formatter: ps => {
          const i = ps[0].dataIndex;
          return `<div style="font-weight:600;margin-bottom:4px;color:${COLORS.ink}">${fd(dates[i])}</div>` +
            `<div style="font-variant-numeric:tabular-nums"><span style="color:${COLORS.ink2}">當日淨買賣：</span><span style="color:${colorOf(nets[i])}">${sgn(nets[i])} 張</span></div>` +
            `<div style="font-variant-numeric:tabular-nums"><span style="color:${COLORS.ink2}">區間累計：</span><span style="color:${colorOf(cum[i])}">${sgn(cum[i])} 張</span></div>`;
        }
      }),
      xAxis:{type:'category', data:dates, axisLine:{lineStyle:{color:COLORS.line}}, axisTick:{show:false},
        axisLabel:{color:COLORS.ink3, fontSize:narrow?11:11.5, hideOverlap:true, formatter:v => v.slice(5,7)+'/'+v.slice(8,10)}},
      yAxis:[
        {type:'value', splitNumber:3, axisLine:{show:false}, axisTick:{show:false},
          splitLine:{lineStyle:{color:COLORS.line2}}, axisLabel:{color:COLORS.ink3, fontSize:narrow?11:11.5}},
        {type:'value', splitNumber:3, axisLine:{show:false}, axisTick:{show:false},
          splitLine:{show:false}, axisLabel:{color:COLORS.trust, fontSize:narrow?11:11.5}}
      ],
      series:[
        {name:'當日淨買賣', type:'bar', yAxisIndex:0, barWidth:barWidth(nets.length),
          data:nets.map(v => ({value:v, itemStyle:{color:v >= 0 ? COLORS.up : COLORS.down}})),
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
    let volEnd = sel;
    if(b.updated && S.dates[sel] !== b.updated){
      const bi = S.dates.indexOf(b.updated);
      if(bi >= 0) volEnd = bi;
    }
    const volSum = sumOf(S.rows.slice(Math.max(0, volEnd - winN + 1), volEnd + 1).map(r => (r.raw || r).volume));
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

  // ── 月營收與重大訊息 ────────────────────────────────────────
  const mopsPanel = document.getElementById('mops'), mopsBody = document.getElementById('mops-body');
  const mopsHint = document.getElementById('mops-hint');
  function renderMops(){
    const m = S && S.stock.mops;
    const refEnd = MARKET_END || (S && S.stock.end) || '';
    const stale = !!(m && m.at && refEnd && m.at < daysBefore(refEnd, 65));
    const rev = (!stale && m && Array.isArray(m.rev)) ? m.rev.slice(0, 2) : [];
    const cutoff = refEnd ? daysBefore(refEnd, 60) : '';
    const news = (!stale && m && Array.isArray(m.news))
      ? m.news.filter(n => !cutoff || n.d >= cutoff) : [];
    const mopsJump = document.querySelector('#qbar-jump a[href="#mops"]');
    if(!rev.length && !news.length){
      mopsPanel.hidden = true;
      mopsBody.innerHTML = '';
      if(mopsJump) mopsJump.hidden = true;
      return;
    }
    if(mopsHint){
      mopsHint.textContent = (m && m.ns)
        ? `重訊自 ${m.ns.replace(/-/g, '/')} 起`
        : '';
    }
    mopsPanel.hidden = false;
    if(mopsJump) mopsJump.hidden = false;
    const parts = [];
    if(rev.length){
      const pctCell = v => has(v) ? `<td class="${cls(v)}">${sgn(v, 2)}%</td>` : '<td class="muted">—</td>';
      const rows = rev.map(r => `<tr>` +
        `<td>${esc(r.p.replace('-', '/'))}</td>` +
        `<td>${has(r.v) ? nf(r.v / 1e8, 2) : '—'}</td>` +
        pctCell(r.mom) + pctCell(r.yoy) + pctCell(r.ytd) + `</tr>`).join('');
      parts.push(`<div class="mops-rev"><div class="tbl"><table class="num">` +
        `<thead><tr><th>月份</th><th>當月營收（億）</th><th>月增</th><th>年增</th><th>累計年增</th></tr></thead>` +
        `<tbody>${rows}</tbody></table></div></div>`);
    }
    if(news.length){
      const items = news.map(n => {
        const dt = `${n.d.slice(5).replace('-', '/')}${n.t ? ' ' + n.t : ''}`;
        const meta = [n.ed ? `事實發生日 ${n.ed.replace(/-/g, '/')}` : '', n.c || ''].filter(Boolean).join(' · ');
        return `<details class="mops-item"><summary><span class="dt num">${esc(dt)}</span>` +
          `<span class="subj">${esc(n.s)}</span></summary>` +
          `<div class="detail">${meta ? `<div class="meta">${esc(meta)}</div>` : ''}` +
          `${esc(n.b || '無詳細說明')}</div></details>`;
      }).join('');
      parts.push(`<div class="mops-news">${items}</div>`);
    } else {
      parts.push((m && m.ns)
        ? `<p class="mops-empty">自 ${esc(m.ns.replace(/-/g, '/'))} 起收錄之重訊中無資料</p>`
        : '<p class="mops-empty">目前收錄資料中無重大訊息</p>');
    }
    mopsBody.innerHTML = parts.join('');
  }

  // ── Wiring ────────────────────────────────────────────────
  let showSeq = 0;
  function show(code){
    const seq = ++showSeq;
    return loadStock(code).then(stock=>{
      if(seq !== showSeq) return;
      S = { stock, ...derive(stock) };
      if(!S.rows.length) throw new Error('empty');
      const entry = LIST.find(s=>s.code===code);
      q.value = label(entry || stock);
      renderChips(); syncFav();
      document.getElementById('title').textContent = `${stock.code} ${stock.name}`;
      document.title = `${stock.code} ${stock.name} 籌碼分析：三大法人、融資維持率、集保大戶與分點 · 台股籌碼透鏡`;
      const descText = `${stock.code} ${stock.name}（${mkt(stock)}）最新個股籌碼分析：日K/週K走勢、三大法人買賣超、主力券商分點進出、集保大戶持股（>400張/>1000張）、融資餘額與維持率、當沖比與月營收重訊。`;
      let descMeta = document.querySelector('meta[name="description"]');
      if(!descMeta){
        descMeta = document.createElement('meta');
        descMeta.setAttribute('name', 'description');
        document.head.appendChild(descMeta);
      }
      descMeta.setAttribute('content', descText);
      const canonOrigin = (location.protocol === 'https:' && location.origin && location.origin !== 'null')
        ? location.origin : 'https://tw-stock-flow.pages.dev';
      let canonLink = document.querySelector('link[rel="canonical"]');
      if(!canonLink){
        canonLink = document.createElement('link');
        canonLink.setAttribute('rel', 'canonical');
        document.head.appendChild(canonLink);
      }
      canonLink.setAttribute('href', `${canonOrigin}/stock/${encodeURIComponent(stock.code)}`);
      const upd = updatedAt(stock.generatedAt);
      document.getElementById('meta').textContent =
        `${mkt(stock)}${stock.sector ? ' · ' + stock.sector : ''}${capNote(entry)}${upd ? ' · ' + upd : ''}` +
        (stock.adjustments || []).map(e=>` · 已還原 ${fd(e.date)} ${e.kind}（${nf(e.before,2)} → 參考價 ${nf(e.ref,2)}` +
          `${e.estimated ? '，依價格推算' : ''}）`).join('');
      // A code that left the listing keeps its history but is no longer
      // rebuilt; say so instead of letting the series pass for current.
      staleNote(stock.end, entry && entry.delisted
        ? `此股已不在上市櫃行情表內，資料停在 ${fd(stock.end)}，不再更新。` : '');
      const datesEl = document.getElementById('data-dates');
      if(datesEl){
        const lastRowDate = k => {
          for(let i = S.rows.length - 1; i >= 0; i--) if(has(S.rows[i][k])) return S.rows[i].date;
          return null;
        };
        const hList = Array.isArray(stock.holders) ? stock.holders : [];
        const parts = [
          ['日線收盤', lastRowDate('close')],
          ['三大法人', lastRowDate('foreign')],
          ['融資融券', lastRowDate('marginBalance')],
          ['集保大戶', hList.length ? hList[hList.length - 1].date : null]
        ].filter(([, d]) => d).map(([lbl, d]) => `${lbl} ${fd(d)}`);
        const tail = stock.generatedAt ? `（${updatedAt(stock.generatedAt)}）` : '';
        datesEl.innerHTML = parts.length ? `<strong>目前個股資料抓取日</strong>：${parts.join(' · ')}${tail}` : '';
        datesEl.hidden = !parts.length;
      }
      const qDate = stockDateFromLocation();
      let initSel = S.rows.length - 1;
      if(qDate){
        while(initSel > 0 && S.dates[initSel] > qDate) initSel--;
      }
      sel = initSel;
      trackedBroker = null;
      syncDate();
      renderKpis(); renderChart(); renderBrokers(); renderMops();
      startLiveQuote(stock);
      if(stock.hasBrokerDaily && !stock.brokerDaily)
        loadBrokers(stock).then(()=>{ if(S && S.stock === stock) renderBrokers(); });
      if(stock.mops === undefined)
        loadMops(stock).then(()=>{ if(S && S.stock === stock) renderMops(); });
    }).catch(()=>{
      if(seq !== showSeq) return;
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

  const headOptsFold = document.getElementById('head-opts-fold');
  const headOpts = document.getElementById('head-opts');
  const btnHeadOpts = document.getElementById('btn-head-opts');
  const headOptsSummary = document.getElementById('head-opts-summary');
  function syncHeadOptsSummary(){
    if(!headOptsSummary) return;
    const dt = !S ? '最新' : (isLatest() ? '最新' : fd(S.dates[sel]));
    headOptsSummary.textContent = `${dt} · ${UNITS[unit].name}`;
  }
  if(btnHeadOpts && headOptsFold && headOpts){
    btnHeadOpts.addEventListener('click', ()=>{
      const open = headOpts.classList.toggle('m-open');
      headOptsFold.classList.toggle('open', open);
      btnHeadOpts.setAttribute('aria-expanded', String(open));
    });
  }

  function setUnit(v, persist){
    if(!UNITS[v]) return;
    unit = v;
    document.querySelectorAll('#seg-unit button').forEach(b =>
      b.setAttribute('aria-pressed', String(b.dataset.v === v)));
    if(persist){ try { localStorage.setItem(UNIT_KEY, v); } catch {} }
    syncHeadOptsSummary();
  }
  try {
    const savedUnit = localStorage.getItem(UNIT_KEY);
    if(savedUnit && UNITS[savedUnit]) setUnit(savedUnit, false);
  } catch {}
  syncHeadOptsSummary();

  const segRangeEl = document.getElementById('seg-range');
  function setRangeBtn(v){
    segRangeEl.querySelectorAll('button').forEach(b =>
      b.setAttribute('aria-pressed', String(v !== null && +b.dataset.v === v)));
  }
  function renderRangePresets(p, activeVal){
    const items = RANGE_PRESETS[p] || RANGE_PRESETS.D;
    segRangeEl.innerHTML = items.map(x =>
      `<button data-v="${x.v}" aria-pressed="${activeVal !== null && x.v === activeVal}">${x.label}</button>`).join('');
  }
  renderRangePresets(kPeriod, range);
  segRangeEl.addEventListener('click', ev => {
    const b = ev.target.closest('button');
    if(!b || b.disabled) return;
    range = +b.dataset.v;
    setRangeBtn(range);
    if(S && chart) applyZoom(zoomOpt());
  });
  seg('seg-period', v=>{ period = v; if(S) renderBrokers(); });
  seg('seg-kperiod', v=>{
    kPeriod = v;
    range = DEFAULT_RANGE[v] || DEFAULT_RANGE.D;
    renderRangePresets(kPeriod, range);
  }, ()=>{ if(S) renderChart(); });
  seg('seg-unit', v=>{ setUnit(v, true); }, ()=>{ if(S){ renderKpis(); redrawChart(); } });
  // Panel visibility toggles (persisted)
  const panelToggleBox = document.getElementById('panel-toggles');
  const btnPanelToggle = document.getElementById('btn-panel-toggle');
  const panelToggleLbl = document.getElementById('panel-toggle-lbl');
  if(panelToggleBox){
    const syncPanelSummary = () => {
      if(!panelToggleLbl) return;
      const n = Object.values(panelOn).filter(Boolean).length;
      panelToggleLbl.textContent = `副圖 (${n})`;
    };
    const syncPanelBtns = () => {
      panelToggleBox.querySelectorAll('[data-pg]').forEach(b =>
        b.setAttribute('aria-pressed', String(!!panelOn[b.dataset.pg])));
      syncPanelSummary();
    };
    syncPanelBtns();
    panelToggleBox.addEventListener('click', e => {
      const b = e.target.closest('[data-pg]'); if(!b) return;
      const k = b.dataset.pg;
      panelOn[k] = !panelOn[k];
      syncPanelBtns();
      try { localStorage.setItem(PANEL_KEY, JSON.stringify(panelOn)); } catch {}
      if(S) redrawChart();
    });
    if(btnPanelToggle){
      btnPanelToggle.addEventListener('click', ()=>{
        const open = panelToggleBox.classList.toggle('m-open');
        btnPanelToggle.setAttribute('aria-expanded', String(open));
      });
    }
  }
  // The period buttons sit in the 主力 panel's summary: picking one must not fold it
  document.getElementById('seg-period').addEventListener('click', e=>e.preventDefault());

  // ── Date ──────────────────────────────────────────────────
  const dPick = document.getElementById('d-pick');
  function syncDate(){
    dPick.min = S.dates[0]; dPick.max = S.dates[S.dates.length-1];
    dPick.value = S.dates[sel];
    document.getElementById('d-prev').disabled = sel === 0;
    document.getElementById('d-next').disabled = isLatest();
    document.getElementById('d-latest').disabled = isLatest();
    syncHeadOptsSummary();
  }
  function syncUrlDate(){
    if(!S) return;
    const dateParam = isLatest() ? '' : S.dates[sel];
    const nextUrl = stockUrl(S.stock.code, location, dateParam);
    if(nextUrl.startsWith('/stock/') && !document.querySelector('base[href]')){
      const base = document.createElement('base');
      base.href = '/';
      document.head.prepend(base);
    }
    try { history.replaceState(null, '', nextUrl); } catch {}
  }
  // rezoom: move the chart window to the day (date box, buttons). A click on
  // the chart itself keeps the user's window and only moves the marker.
  function setSel(i, rezoom){
    if(!S) return;
    sel = Math.max(0, Math.min(S.rows.length-1, i));
    syncDate(); syncUrlDate(); renderKpis(); renderBrokers();
    if(!chart) return;
    if(rezoom) applyZoom(zoomOpt());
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
  window.TWF.whenCharts(()=>{
  chart = echarts.init(document.getElementById('chart'), null, {renderer:'canvas'});
  const pan = touchPan({
    el: document.getElementById('chart'), chart,
    getState: () => {
      if(!S) return null;
      const dz = (chart.getOption().dataZoom || [])[0] || {};
      const N = V().dates.length;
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
    const g = L.grids.findIndex((_,i)=>chart.containPixel({gridIndex:i}, pt));
    if(g < 0) return;
    const i = chart.convertFromPixel({gridIndex:g}, pt)[0];
    if(!Number.isFinite(i)) return;
    const idx = Math.max(0, Math.min(V().rows.length - 1, Math.round(i)));
    setSel(kPeriod !== 'D' ? V().rows[idx].last : idx, false);
  });
  chart.on('datazoom', () => {
    if(syncZoomProgrammatic) return;
    setRangeBtn(null);
  });
  if(S){ renderChart(); renderBrokerTrack(); }
  });

  // Keyboard shortcuts when not typing in a field:
  //   /       focus search
  //   ← / →   previous / next trading day
  //   [ / ]   previous / next stock in the active watchlist group
  document.addEventListener('keydown', e => {
    if(e.ctrlKey || e.metaKey || e.altKey) return;
    const tag = (e.target && e.target.tagName) || '';
    if(tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (e.target && e.target.isContentEditable)) return;
    if(e.key === '/'){
      e.preventDefault();
      q.focus(); q.select();
    } else if(e.key === 'ArrowLeft' && S && sel > 0){
      e.preventDefault(); setSel(sel - 1, true);
    } else if(e.key === 'ArrowRight' && S && sel < S.rows.length - 1){
      e.preventDefault(); setSel(sel + 1, true);
    } else if((e.key === '[' || e.key === ']') && acct.user && S){
      const codes = curCodes();
      if(codes.length < 2) return;
      const cur = codes.indexOf(S.stock.code);
      const next = e.key === ']'
        ? codes[(cur + 1 + codes.length) % codes.length]
        : codes[(cur - 1 + codes.length) % codes.length];
      if(next && next !== S.stock.code){ e.preventDefault(); pickStock(next); }
    }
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
    if(!chart) return renderChart();
    const dz = (chart.getOption().dataZoom || [])[0];
    renderChart();
    if(dz) applyZoom({startValue:dz.startValue, endValue:dz.endValue});
  }
  function syncFromLocation(){
    const c = stockCodeFromLocation();
    if(c && (!S || c !== S.stock.code) && LIST.some(s=>s.code===c)) show(c);
  }
  window.addEventListener('hashchange', syncFromLocation);
  window.addEventListener('popstate', syncFromLocation);
  let resizeT;
  window.addEventListener('resize', ()=>{
    clearTimeout(resizeT);
    resizeT = setTimeout(()=>{ if(S){ if(chart) chart.resize(); renderChart(); if(brChart && trackedBroker) brChart.resize(); } }, 150);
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
    const go = () => el.scrollIntoView(scrollOpts({block:'start'}));
    // A folded panel fills in on its toggle event: scroll once it has height
    if(el.tagName === 'DETAILS' && !el.open){ el.open = true; setTimeout(go, 60); }
    else go();
  });
  document.getElementById('qbar-top').addEventListener('click', ()=>{
    window.scrollTo(scrollOpts({top:0}));
    q.focus({preventScroll:true});
    q.select();
  });


  // ── Theme ─────────────────────────────────────────────────
  initTheme(document.getElementById('btn-theme'), ()=>{
    if(!S) return;
    // Redraw in the new palette, keeping the window the user is looking at.
    renderKpis(); redrawChart(); renderBrokers();
  });

  // ── Account: Google sign-in + 自選 list (with groups) ───────
  // Talks to the Pages Functions under /api (server/account.mjs). Anywhere they
  // don't exist (./run.sh, file://) the account UI just stays hidden.
  const DEFAULT_GROUP = '預設';
  const MAX_GROUPS = 20;
  const GROUP_COLORS = ['red', 'amber', 'green', 'teal', 'blue', 'purple', 'pink'];
  const GRP_KEY = 'atlas-fav-group';
  const FOLD_KEY = 'atlas-fav-folded';            // names of the collapsed groups
  const acct = {enabled:false, user:null, groups:[{name:DEFAULT_GROUP, codes:[]}], active:0};
  const acctMsg = document.getElementById('acct-msg');
  const favActs = document.getElementById('fav-acts');
  const favEdit = document.getElementById('fav-edit');
  const favEditInput = document.getElementById('fav-edit-input');
  const favColors = document.getElementById('fav-colors');
  const favConfirm = document.getElementById('fav-confirm');
  const favConfirmMsg = document.getElementById('fav-confirm-msg');
  const btnGrpAdd = document.getElementById('btn-grp-add');
  const btnGrpRen = document.getElementById('btn-grp-ren');
  const btnGrpDel = document.getElementById('btn-grp-del');
  let editMode = null, editColor = '', formTarget = null;
  const api = (path, opts={}) => fetch('api/' + path, {credentials:'same-origin', ...opts,
    headers:{'Content-Type':'application/json', ...(opts.headers||{})}});

  const curGroup = () => acct.groups[acct.active] || acct.groups[0];
  const curCodes = () => curGroup().codes;
  const makeGroup = (name, codes, color) => {
    const g = {name: String(name), codes: [...(codes || [])]};
    if(color && GROUP_COLORS.includes(color)) g.color = color;
    return g;
  };
  function normalizeGroups(data){
    if(data && Array.isArray(data.groups) && data.groups.length){
      return data.groups.map(g => makeGroup(g.name, g.codes, g.color));
    }
    if(data && Array.isArray(data.favourites)){
      return [makeGroup(DEFAULT_GROUP, data.favourites)];
    }
    return [makeGroup(DEFAULT_GROUP, [])];
  }
  function saveActiveGroupName(){
    try { localStorage.setItem(GRP_KEY, curGroup().name); } catch {}
  }
  let folded = new Set();
  try { folded = new Set(JSON.parse(localStorage.getItem(FOLD_KEY)) || []); } catch {}
  function saveFolded(){
    try { localStorage.setItem(FOLD_KEY, JSON.stringify([...folded])); } catch {}
  }
  // A header click picks the group (☆, ✎, ✕ and [ ] act on it) and folds or
  // unfolds it.
  function toggleGroup(i){
    const g = acct.groups[i]; if(!g) return;
    if(folded.has(g.name)) folded.delete(g.name); else folded.add(g.name);
    saveFolded();
    acct.active = i;
    saveActiveGroupName();
    acctMsg.textContent = '';
    closeGroupForms();
    renderChips(); syncFav();
  }
  function closeGroupForms(){
    editMode = null;
    formTarget = null;
    favEdit.hidden = true;
    favConfirm.hidden = true;
  }

  function renderChips(){
    if(drag && drag.on) endDrag(false, true);
    const on = !!acct.user;
    chips.hidden = !on;
    favActs.hidden = !on;
    document.getElementById('fav-signin').hidden = on;
    if(!on){
      document.getElementById('fav-count').textContent = '';
      closeGroupForms();
      return;
    }
    btnGrpDel.disabled = acct.groups.length <= 1;
    btnGrpAdd.disabled = acct.groups.length >= MAX_GROUPS;
    const total = new Set(acct.groups.flatMap(g => g.codes)).size;
    document.getElementById('fav-count').textContent = total ? total : '';
    const cur = S && S.stock.code;
    const row = (c, gi) => {
      const s = LIST.find(x=>x.code===c) || {code:c};
      return `<button data-code="${esc(c)}" data-gi="${gi}" aria-pressed="${c===cur}" title="${esc(label(s))}">` +
        `<span class="code">${esc(c)}</span><span class="nm">${esc(s.name)}</span>` +
        (s.exchange === 'TPEx' ? '<span class="tag">上櫃</span>' : '') +
        `<span class="rm" role="button" aria-label="從自選移除 ${esc(c)}" title="從自選移除">×</span></button>`;
    };
    chips.innerHTML = acct.groups.map((g, i) => {
      const open = !folded.has(g.name);
      const colAttr = g.color ? ` data-color="${esc(g.color)}"` : '';
      const dot = g.color ? '<span class="gdot" aria-hidden="true"></span>' : '';
      return `<section class="fav-grp${i === acct.active ? ' on' : ''}" data-gi="${i}"${colAttr}>` +
        `<button type="button" class="grp-hd" data-gi="${i}" aria-expanded="${open}" aria-controls="fav-grp-${i}" title="${esc(g.name)}">` +
        `<span class="caret" aria-hidden="true">▸</span>${dot}<span class="gname">${esc(g.name)}</span>` +
        `<span class="gnum">${g.codes.length || ''}</span></button>` +
        `<div class="grp-list" id="fav-grp-${i}" data-gi="${i}"${open ? '' : ' hidden'}>` +
        (g.codes.length ? g.codes.map(c => row(c, i)).join('')
          : '<p class="muted">按標題旁的 ☆ 把股票加入這個群組</p>') +
        `</div></section>`;
    }).join('');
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
      notifyWatchlistSync();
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
    const before = acct.groups.map(g => makeGroup(g.name, g.codes, g.color));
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
      notifyWatchlistSync();
    } catch {
      acct.groups = before;
      acct.active = beforeActive;
      acctMsg.textContent = '自選儲存失敗';
    }
    renderChips(); syncFav();
  }
  function saveCurCodes(nextCodes){
    saveGroups(acct.groups.map((g, i) => i === acct.active ? makeGroup(g.name, nextCodes, g.color) : g));
  }
  function setEditColor(c){
    editColor = GROUP_COLORS.includes(c) ? c : '';
    for(const b of favColors.querySelectorAll('button[data-color]')){
      b.setAttribute('aria-pressed', b.dataset.color === editColor ? 'true' : 'false');
    }
  }
  favColors.addEventListener('click', e=>{
    const b = e.target.closest('button[data-color]');
    if(b) setEditColor(b.dataset.color);
  });
  btnGrpAdd.addEventListener('click', ()=>{
    if(!acct.user || acct.groups.length >= MAX_GROUPS) return;
    closeGroupForms();
    editMode = 'add';
    favEditInput.value = '';
    setEditColor('');
    favEdit.hidden = false;
    favEditInput.focus();
  });
  btnGrpRen.addEventListener('click', ()=>{
    if(!acct.user) return;
    closeGroupForms();
    editMode = 'rename';
    formTarget = curGroup().name;
    favEditInput.value = formTarget;
    setEditColor(curGroup().color || '');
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
    const mode = editMode, color = editColor, target = formTarget;
    const ti = mode === 'rename' ? acct.groups.findIndex(g => g.name === target) : -1;
    if(mode === 'rename' && ti < 0){ closeGroupForms(); return; }
    if(acct.groups.some((g, i) => g.name === name && (mode === 'add' || i !== ti))){
      acctMsg.textContent = '已有相同名稱的群組'; return;
    }
    closeGroupForms();
    if(mode === 'add'){
      folded.delete(name); saveFolded();
      saveGroups([...acct.groups, makeGroup(name, [], color)], acct.groups.length);
    } else if(name !== target || color !== (acct.groups[ti].color || '')){
      if(name !== target && folded.delete(target)){ folded.add(name); saveFolded(); }
      saveGroups(acct.groups.map((g, i) => i === ti ? makeGroup(name, g.codes, color) : g), ti);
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
    formTarget = g.name;
    favConfirmMsg.textContent = `刪除「${g.name}」（${g.codes.length} 檔）？`;
    favConfirm.hidden = false;
  });
  document.getElementById('fav-confirm-ok').addEventListener('click', ()=>{
    if(!acct.user || acct.groups.length <= 1) return;
    const target = formTarget;
    closeGroupForms();
    const ti = acct.groups.findIndex(g => g.name === target);
    if(ti < 0 || acct.groups.length <= 1) return;
    saveGroups(acct.groups.filter((_, i) => i !== ti), Math.max(0, ti - 1));
  });
  document.getElementById('fav-confirm-no').addEventListener('click', ()=>closeGroupForms());
  document.getElementById('btn-fav').addEventListener('click', ()=>{
    if(!S) return;
    if(!acct.user){ acctMsg.textContent = '請先登入再加入自選'; return; }
    const code = S.stock.code;
    const codes = curCodes();
    saveCurCodes(codes.includes(code) ? codes.filter(c=>c!==code) : [...codes, code]);
  });

  // Drag a chip to reorder within its group or move it to another group, or
  // drag a group header to reorder groups. A mouse drags once it moves a few
  // px; a finger holds still for a moment first so a swipe still scrolls.
  let drag = null, dropped = {el:null, at:0};
  const clearDropOver = () => {
    if(drag && drag.overGrp){
      drag.overGrp.classList.remove('drop-over');
      drag.overGrp = null;
    }
  };
  const setDropOver = grp => {
    if(drag.overGrp === grp) return;
    clearDropOver();
    if(grp && +grp.dataset.gi !== drag.from){
      grp.classList.add('drop-over');
      drag.overGrp = grp;
    }
  };
  const startDrag = () => {
    closeGroupForms();
    drag.on = true;
    chips.classList.add('sorting');
    if(drag.kind === 'group') drag.el.classList.add('grp-dragging');
    else drag.b.classList.add('dragging');
    try { chips.setPointerCapture(drag.id); } catch {}
  };
  const endDrag = (save, skipRender = false) => {
    const d = drag;
    if(!d) return;
    drag = null;
    clearTimeout(d.t);
    if(d.overGrp){ d.overGrp.classList.remove('drop-over'); d.overGrp = null; }
    try { chips.releasePointerCapture(d.id); } catch {}
    if(d.on){
      chips.classList.remove('sorting');
      if(d.kind === 'group'){
        d.el.classList.remove('grp-dragging');
        dropped = {el:d.hd, at:performance.now()};
        const order = [...chips.querySelectorAll('.fav-grp')].map(s => +s.dataset.gi);
        const valid = order.length === acct.groups.length &&
          new Set(order).size === order.length &&
          order.every(gi => gi >= 0 && gi < acct.groups.length);
        if(save && valid && order.some((gi, i) => gi !== i)){
          saveGroups(order.map(gi => acct.groups[gi]), order.indexOf(d.from));
        } else if(!skipRender){
          renderChips();
        }
      } else {
        d.b.classList.remove('dragging');
        dropped = {el:d.b, at:performance.now()};
        const from = d.from;
        const code = d.b.dataset.code;
        const to = d.foldedTo != null ? d.foldedTo : +d.b.parentNode.dataset.gi;
        if(save && to === from){
          const next = [...d.b.parentNode.querySelectorAll('button[data-code]')].map(b=>b.dataset.code);
          if(next.join() !== acct.groups[from].codes.join()){
            saveGroups(acct.groups.map((g, i) => i === from ? makeGroup(g.name, next, g.color) : g), from);
          } else if(!skipRender){
            renderChips();
          }
        } else if(save && to !== from){
          const nextGroups = acct.groups.map((g, i) => {
            if(i === from) return makeGroup(g.name, g.codes.filter(c => c !== code), g.color);
            if(i === to){
              if(d.foldedTo != null){
                return makeGroup(g.name, g.codes.includes(code) ? g.codes : [...g.codes, code], g.color);
              }
              const codes = [...d.b.parentNode.querySelectorAll('button[data-code]')]
                .filter(b => b === d.b || b.dataset.code !== code)
                .map(b => b.dataset.code);
              return makeGroup(g.name, codes, g.color);
            }
            return g;
          });
          saveGroups(nextGroups, to);
        } else if(!skipRender){
          renderChips();
        }
      }
    }
  };
  chips.addEventListener('pointerdown', e=>{
    if(!acct.user || e.button) return;
    const hd = e.target.closest('.grp-hd');
    if(hd && acct.groups.length > 1){
      const el = hd.closest('.fav-grp');
      drag = {kind:'group', hd, el, from:+hd.dataset.gi, id:e.pointerId, x:e.clientX, y:e.clientY,
        on:false, t: e.pointerType === 'mouse' ? 0 : setTimeout(()=>{ if(drag) startDrag(); }, 300)};
      return;
    }
    const b = e.target.closest('button[data-code]');
    if(!b || e.target.closest('.rm')) return;
    drag = {kind:'stock', b, from:+b.dataset.gi, id:e.pointerId, x:e.clientX, y:e.clientY,
      on:false, overGrp:null, foldedTo:null,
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
    const grp = over && over.closest('#chips .fav-grp');
    if(drag.kind === 'group'){
      if(!grp || grp === drag.el) return;
      const r = grp.getBoundingClientRect();
      const after = e.clientY > r.top + r.height/2;
      const ref = after ? grp.nextSibling : grp;
      if(ref !== drag.el && drag.el.nextSibling !== ref) chips.insertBefore(drag.el, ref);
      return;
    }
    if(!grp){ drag.foldedTo = null; clearDropOver(); return; }
    const list = grp.querySelector('.grp-list');
    // Folded group: highlight it and move the stock there on release.
    if(list.hidden){
      drag.foldedTo = +grp.dataset.gi;
      setDropOver(grp);
      return;
    }
    drag.foldedTo = null;
    setDropOver(grp);
    const t = over.closest('#chips button[data-code]');
    if(t && t !== drag.b && t.parentNode === list){
      const r = t.getBoundingClientRect();
      const row = getComputedStyle(list).flexDirection === 'row';
      const after = row ? e.clientX > r.left + r.width/2 : e.clientY > r.top + r.height/2;
      const ref = after ? t.nextSibling : t;
      if(drag.b.parentNode !== list || (ref !== drag.b && drag.b.nextSibling !== ref)){
        list.insertBefore(drag.b, ref);
      }
    } else if(drag.b.parentNode !== list){
      const hd = over.closest('#chips .grp-hd');
      list.insertBefore(drag.b, hd ? list.firstChild : null);
    }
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
    notifyWatchlistSync();
    try {
      const cfg = await (await api('config')).json();
      if(cfg.googleClientId) loadGoogleButton(cfg.googleClientId);
    } catch {}
  });
  initAccount();

  const want = stockCodeFromLocation();
  const has_ = c => LIST.some(s=>s.code===c);
  show(has_(want) ? want : has_(DEFAULT_CODE) ? DEFAULT_CODE : LIST[0].code);
})();
