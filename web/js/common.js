/**
 * Shared by every page: palette, number and date formatting, HTML escaping,
 * the theme toggle, the segmented-control wiring and the stale-data note.
 *
 * Plain script, no module system: the pages open straight from file:// and
 * from the single-file bundle, so everything hangs off window.TWF.
 */
(function(){
  "use strict";

  // Every colour the charts draw is read from the stylesheet's custom
  // properties, so a palette edit in CSS reaches the canvas too.
  const C = k => getComputedStyle(document.documentElement).getPropertyValue(k).trim();

  // rgba() from one of the hex vars, so a tint stays tied to its source colour
  // instead of being restated as a literal that silently goes stale.
  const alpha = (hex, a) => {
    if(!hex || hex[0] !== '#') return hex || `rgba(0,0,0,${a})`;
    const h = hex.replace('#','');
    const n = parseInt(h.length===3 ? h.split('').map(c=>c+c).join('') : h, 16);
    return `rgba(${(n>>16)&255},${(n>>8)&255},${n&255},${a})`;
  };

  // Filled by readColors(), and refilled when the theme changes: every renderer
  // reads COLORS at draw time, so a redraw picks up the new palette.
  const COLORS = {}, BAND = {};
  function readColors(){
    // The union of what the pages draw with; a variable a page does not
    // define reads as '' and is simply never used there.
    Object.assign(COLORS, {
      bg:C('--bg'),
      index:C('--c-index'), turnover:C('--c-turnover'), cum:C('--c-cum'),
      margin:C('--c-margin'), up:C('--c-up'), down:C('--c-down'), mid:C('--c-mid'),
      ink:C('--ink'), ink2:C('--ink-2'), ink3:C('--ink-3'),
      line:C('--line'), line2:C('--line-2'), surface:C('--surface'), surface2:C('--surface-2'),
      tooltipBg:C('--tooltip-bg') || C('--surface-2') || C('--surface'),
      ink4:C('--ink-4'), pointer:C('--axis-pointer'), bandOn:C('--c-band-on'),
      bandLabel:C('--band-label'), bandLabelOff:C('--band-label-off'),
      zoomTrack:C('--zoom-track'), zoomTrackOn:C('--zoom-track-on'), zoomFill:C('--zoom-fill'),
      noticeInk:C('--notice-ink'), punishInk:C('--punish-ink'),
      // stock.html
      foreign:C('--c-foreign'), trust:C('--c-trust'), dealer:C('--c-dealer'),
      holders:C('--c-holders'), big:C('--c-big'),
      ma5:C('--c-ma5'), ma20:C('--c-ma20'), ma60:C('--c-ma60'), ma240:C('--c-ma240')
    });
    // The correction mask, at its three weights.
    Object.assign(BAND, {main:alpha(COLORS.up,.13), sub:alpha(COLORS.up,.09), on:COLORS.bandOn});
  }
  readColors();

  const CHART_FONT = 'Inter, "Noto Sans TC", "PingFang TC", "Microsoft JhengHei", system-ui, sans-serif';
  const isLightTheme = () => document.documentElement.dataset.theme === 'light';
  const chartTooltip = (extra) => {
    const narrow = isNarrow();
    const light = isLightTheme();
    const bg = COLORS.tooltipBg || COLORS.surface2 || COLORS.surface;
    const shadow = light ? '0 4px 14px rgba(22,22,19,.12)' : '0 8px 24px rgba(0,0,0,.45)';
    return Object.assign({
      backgroundColor: alpha(bg, 0.98),
      borderColor: COLORS.line,
      borderWidth: 1,
      confine: true,
      padding: narrow ? [8, 10] : [10, 12],
      extraCssText: `backdrop-filter:blur(6px);border-radius:8px;box-shadow:${shadow};max-width:88vw;font-variant-numeric:tabular-nums`,
      textStyle: { color: COLORS.ink, fontSize: narrow ? 11.5 : 12.5, fontFamily: CHART_FONT }
    }, extra);
  };
  const axisPointerLabel = show => ({
    show: show !== false,
    backgroundColor: COLORS.tooltipBg || COLORS.surface2 || COLORS.line,
    color: COLORS.ink,
    borderColor: COLORS.line,
    borderWidth: 1,
    fontSize: isNarrow() ? 11 : 11.5
  });

  const has = v => v!==null && v!==undefined && !Number.isNaN(v);
  const nf = (v,d=0)=> !has(v) ? '—'
        : v.toLocaleString('en-US',{minimumFractionDigits:d,maximumFractionDigits:d});
  // The sign of the figure as shown: what rounds to zero has none
  const sgn = (v,d=0)=> { if(!has(v)) return '—'; const s = nf(v,d);
    return !/[1-9∞]/.test(s) ? s.replace('-','') : (v>0?'+':'') + s; };
  // Amount in 億, or a bare em-dash. Appending the unit unconditionally would
  // render a missing value as "— 億", which reads as a quantity rather than a gap.
  const yi  = (v,d=0)=> !has(v) ? '—' : nf(v,d)+' 億';
  const sgnYi = (v,d=0)=> !has(v) ? '—' : sgn(v,d)+' 億';
  const fd  = d => d ? d.slice(0,4)+'/'+d.slice(5,7)+'/'+d.slice(8,10) : '—';
  // staleNote() below names the year when it matters
  const updatedAt = iso => iso ? `更新於 ${iso.slice(5,7)}/${iso.slice(8,10)} ${iso.slice(11,16)}` : '';
  // A fraction as a signed percentage
  const pct = (v,d=2) => has(v) ? sgn(v*100,d) + '%' : '—';
  // Sign class: red up, green down, nothing for zero or a gap
  const cls = v => !has(v) || v===0 ? '' : v>0 ? 'pos' : 'neg';
  // Text from a data file into markup. Names in the data come from the
  // exchanges and from scraped third-party pages; none of it is trusted HTML.
  const ESC = {'&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'};
  const esc = v => !has(v) ? '' : String(v).replace(/[&<>"']/g, c => ESC[c]);
  const isNarrow = () => window.innerWidth <= 720;
  const isCoarse = () => typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;
  const reducedMotion = () => typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const scrollOpts = extra => Object.assign({}, extra, { behavior: reducedMotion() ? 'auto' : 'smooth' });

  // One handler per segmented control: press the clicked button, then apply.
  function segHandler(id, apply, after){
    document.getElementById(id).addEventListener('click', ev=>{
      const b = ev.target.closest('button'); if(!b) return;
      [...b.parentNode.children].forEach(x=>x.setAttribute('aria-pressed', String(x===b)));
      apply(b.dataset.v);
      if(after) after();
    });
  }

  // The theme button. The saved choice is applied before first paint by the
  // inline script in each page's <head>; this only flips it.
  function initTheme(btn, redraw){
    // Glyph and word in their own spans: a phone shows the glyph alone.
    const sync = () => {
      const dark = document.documentElement.dataset.theme !== 'light';
      btn.innerHTML = `<span class="ico" aria-hidden="true">${dark ? '☀' : '☾'}</span>` +
                      `<span class="lbl"> ${dark ? '淺色' : '深色'}</span>`;
      btn.setAttribute('aria-pressed', dark ? 'false' : 'true');
    };
    sync();
    btn.addEventListener('click', ()=>{
      const next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
      document.documentElement.dataset.theme = next;
      try { localStorage.setItem('atlas-theme', next); } catch(e) {}
      sync();
      readColors();
      redraw();
    });
  }

  // The "no data" banner both pages show instead of an empty shell.
  function showNoData(){
    const e = document.getElementById('error');
    e.hidden = false;
    e.innerHTML = '<strong>找不到資料。</strong><br>' +
      '請先執行 <code>python3 pipeline/fetch_data.py</code> 產生 <code>data/taiex-daily.js</code>，' +
      '再重新整理本頁。<br>本頁不使用任何模擬資料。';
  }

  // The nightly fetch runs on one machine; when it has not run, nothing else
  // says so. A line under the header names how old the newest session is once
  // it is more than a long weekend behind. `id` keeps it to one note per page.
  const STALE_AFTER_DAYS = 4;
  function staleNote(lastDate, text){
    const meta = document.getElementById('meta');
    let el = document.getElementById('stale');
    const t = lastDate ? Date.parse(lastDate + 'T00:00:00') : NaN;
    const days = Math.floor((Date.now() - t) / 864e5);
    const msg = text || (days > STALE_AFTER_DAYS ? `最新資料為 ${days} 天前（${fd(lastDate)}），每日更新可能尚未執行。` : '');
    if(!msg){ if(el) el.remove(); return; }
    if(!el && meta){
      el = document.createElement('div');
      el.id = 'stale'; el.className = 'stale'; el.setAttribute('role', 'status');
      meta.insertAdjacentElement('afterend', el);
    }
    if(el) el.textContent = msg;
  }

  // ECharts is by far the largest script, so the pages load it after their own
  // and draw everything that is not a chart first. Chart code goes through
  // whenCharts(); the line under the ECharts tag calls chartsReady(). Without
  // the library (CDN unreachable) the figures still stand, chartless.
  const chartQueue = [];
  const whenCharts = fn => { if(window.echarts) fn(); else chartQueue.push(fn); };
  const chartsReady = () => { if(window.echarts) chartQueue.splice(0).forEach(fn => fn()); };

  // Skip-to-content link: move focus and scroll to #main without mutating
  // location.hash (which holds state on stock.html, screener.html, backtest.html).
  document.addEventListener('click', ev => {
    const link = ev.target && ev.target.closest ? ev.target.closest('.skip-link') : null;
    if(!link) return;
    const href = link.getAttribute('href') || '';
    const id = href.startsWith('#') ? href.slice(1) : '';
    const main = (id && document.getElementById(id)) || document.getElementById('main');
    if(!main) return;
    ev.preventDefault();
    if(!main.hasAttribute('tabindex')) main.setAttribute('tabindex', '-1');
    if(typeof main.focus === 'function') main.focus({ preventScroll: true });
    if(typeof main.scrollIntoView === 'function') main.scrollIntoView(scrollOpts({ block: 'start' }));
  });

  // Phones: a one-finger horizontal swipe pans an ECharts dataZoom window while
  // a vertical swipe still scrolls the page; a two-finger pinch zooms smoothly
  // in proportion to finger spread (replacing ECharts' fixed 1.1x-per-frame
  // pinch step, which jumps too fast on high-refresh screens).
  function touchPan({ el, chart, getState }){
    el.style.touchAction = 'pan-y';
    const PINCH_SENSITIVITY = 0.65;
    let lastPan = 0, t0 = null, p0 = null, raf = 0, pending = null;
    const scheduleZoom = (s, e) => {
      pending = [s, e];
      lastPan = Date.now();
      if(!raf) raf = requestAnimationFrame(() => {
        raf = 0;
        if(!pending) return;
        const [startValue, endValue] = pending;
        pending = null;
        chart.dispatchAction({ type:'dataZoom', startValue, endValue });
      });
    };
    const startPinch = e => {
      p0 = null;
      const st = getState();
      if(!st || st.N <= 1) return false;
      const a = e.touches[0], b = e.touches[1];
      const dist0 = Math.hypot(b.clientX - a.clientX, b.clientY - a.clientY);
      if(dist0 < 12) return false;
      const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : { top:0, left:0 };
      const midY = (a.clientY + b.clientY) / 2;
      if(has(st.sliderTop) && midY - (rect.top || 0) > st.sliderTop) return false;
      const r = st.range || { s:0, e:st.N - 1 };
      const span0 = Math.max(1, r.e - r.s);
      const w = Math.max(1, chart.getWidth() - st.left - st.right);
      const midX = (a.clientX + b.clientX) / 2;
      const anchor = Math.max(0, Math.min(1, (midX - (rect.left || 0) - st.left) / w));
      p0 = { dist0, span0, anchor, pivot: r.s + anchor * span0, N: st.N };
      return true;
    };
    el.addEventListener('touchstart', e => {
      t0 = null;
      const n = e.touches ? e.touches.length : 0;
      if(n === 2){
        if(startPinch(e)){
          if(typeof e.preventDefault === 'function') e.preventDefault();
          if(typeof e.stopPropagation === 'function') e.stopPropagation();
        }
        return;
      }
      p0 = null;
      if(n !== 1) return;
      const st = getState();
      if(!st || st.N <= 1) return;
      const { clientX:x, clientY:y } = e.touches[0];
      if(has(st.sliderTop) && y - el.getBoundingClientRect().top > st.sliderTop) return;
      const r = st.range || { s:0, e:st.N - 1 };
      if(r.s <= 0 && r.e >= st.N - 1) return;
      t0 = { x, y, r, st, dir:null };
    }, { passive:false, capture:true });
    el.addEventListener('touchmove', e => {
      const n = e.touches ? e.touches.length : 0;
      if(n === 2){
        t0 = null;
        if(!p0 && !startPinch(e)) return;
        if(typeof e.preventDefault === 'function') e.preventDefault();
        if(typeof e.stopPropagation === 'function') e.stopPropagation();
        const a = e.touches[0], b = e.touches[1];
        const dist = Math.hypot(b.clientX - a.clientX, b.clientY - a.clientY);
        if(dist < 8) return;
        const ratio = Math.max(0.1, dist / p0.dist0);
        const effRatio = Math.pow(ratio, PINCH_SENSITIVITY);
        const minSpan = Math.min(p0.N - 1, 9);
        const newSpan = Math.max(minSpan, Math.min(p0.N - 1, Math.round(p0.span0 / effRatio)));
        const s = Math.max(0, Math.min(p0.N - 1 - newSpan, Math.round(p0.pivot - p0.anchor * newSpan)));
        scheduleZoom(s, s + newSpan);
        return;
      }
      if(p0){ p0 = null; return; }
      if(!t0 || n !== 1){ t0 = null; return; }
      const dx = e.touches[0].clientX - t0.x, dy = e.touches[0].clientY - t0.y;
      if(!t0.dir){
        if(Math.hypot(dx, dy) < 8) return;
        t0.dir = Math.abs(dx) > Math.abs(dy) ? 'x' : 'y';
      }
      if(t0.dir !== 'x') return;
      const { N, left, right } = t0.st;
      const w = Math.max(1, chart.getWidth() - left - right);
      const span = t0.r.e - t0.r.s;
      const s = Math.max(0, Math.min(N - 1 - span, t0.r.s - Math.round(dx / w * (span + 1))));
      scheduleZoom(s, s + span);
    }, { passive:false, capture:true });
    el.addEventListener('touchend', e => {
      const n = e && e.touches ? e.touches.length : 0;
      if(n < 2) p0 = null;
      if(n === 0) t0 = null;
    }, { passive:true, capture:true });
    el.addEventListener('touchcancel', () => { t0 = null; p0 = null; }, { passive:true, capture:true });
    return { recentlyPanned: () => Date.now() - lastPan < 400 };
  }

  // ── Market-cap size tiers ───────────────────────────────
  // Rank by market cap among ordinary stocks (ETFs and delisted codes left
  // out): the first 50 (≈ 台灣50) are 大型, the next 100 (≈ 中型100) 中型, the
  // next 300 小型, the rest 微型. pipeline/conditions.js SIZE_TIERS is the same
  // cut, applied on each past session.
  const TIERS = [
    { key:'large', label:'大型股', short:'大型', upTo:50,  range:'前 50 大' },
    { key:'mid',   label:'中型股', short:'中型', upTo:150, range:'51–150' },
    { key:'small', label:'小型股', short:'小型', upTo:450, range:'151–450' },
    { key:'micro', label:'微型股', short:'微型', upTo:Infinity, range:'451 之後' }
  ];
  const TIER_KEYS = ['all', 'large', 'mid', 'small', 'micro'];
  const tierKeyToIdx = key => {
    const i = TIER_KEYS.indexOf(String(key || ''));
    return i > 0 ? i : 0;
  };
  const tierIdxToKey = idx => {
    const n = Number(idx);
    return Number.isInteger(n) && n >= 0 && n < TIER_KEYS.length ? TIER_KEYS[n] : 'all';
  };

  // ── B3 Screener ↔ Backtest bridge hash helpers ──────────
  function parseHashParams(raw){
    const s = String(raw || '').replace(/^#/, '');
    const out = {};
    if(!s) return out;
    s.split('&').forEach(part => {
      const eq = part.indexOf('=');
      if(eq < 0) return;
      const k = part.slice(0, eq);
      const rawV = part.slice(eq + 1);
      let v = rawV;
      try { v = decodeURIComponent(rawV); } catch {}
      out[k] = v;
    });
    return out;
  }

  function buildScreenerBridgeHash({ codes, states, label, size, onlyNew } = {}){
    const rawList = Array.isArray(codes) ? codes
      : codes instanceof Set ? [...codes]
      : typeof codes === 'string' ? codes.split(',') : [];
    const list = rawList.map(c => String(c || '').trim().toUpperCase()).filter(Boolean);
    if(!list.length) return '';
    const parts = ['codes=' + list.map(c => encodeURIComponent(c)).join(','), 'from=bt'];
    if(Array.isArray(states) && states.length) parts.push('c=' + states.join('.'));
    if(label) parts.push('label=' + encodeURIComponent(String(label)));
    const sizeKey = typeof size === 'number' ? tierIdxToKey(size)
      : (TIER_KEYS.includes(size) ? size : 'all');
    if(sizeKey && sizeKey !== 'all') parts.push('size=' + encodeURIComponent(sizeKey));
    if(onlyNew) parts.push('onlyNew=1');
    return parts.join('&');
  }

  function parseScreenerBridgeHash(rawHash){
    const p = parseHashParams(rawHash);
    if(!p.codes) return null;
    const codes = p.codes.split(',').map(s => s.trim().toUpperCase()).filter(Boolean);
    if(!codes.length) return null;
    const from = p.from === 'bt' ? 'bt' : null;
    const c = p.c && /^[\d.]+$/.test(p.c) ? p.c : null;
    const label = p.label ? p.label.trim() : '';
    const size = TIER_KEYS.includes(p.size) ? p.size : 'all';
    const onlyNew = p.onlyNew === '1' || p.onlyNew === 'true';
    return { codes, from, c, label, size, onlyNew };
  }

  function screenerToBacktest({ preset, extras, size, type, backHash } = {}){
    if(type === 'etf') return null;
    const ex = extras instanceof Set ? extras : new Set(Array.isArray(extras) ? extras : []);
    const states = [0, 0, 0, 0, 0, 0, tierKeyToIdx(size)];
    const parts = [];
    if(ex.has('f5-pos') && ex.has('t5-pos')){ states[0] = 3; parts.push('外資投信同買'); }
    else if(preset === 't-buy'){ states[0] = 4; parts.push('投信連買 ≥ 5 日'); }
    if(preset === 'm-up'){ states[1] = 1; parts.push('融資增加'); }
    else if(preset === 'm-down' || ex.has('m-down')){ states[1] = 2; parts.push('融資減少'); }
    if(preset === 'vol'){ states[3] = 1; parts.push('量增'); }
    if(preset === 'holders-down'){ states[4] = 2; parts.push('股東人數減少'); }
    if(preset === 'big-up' || ex.has('big-up')){ states[5] = 1; parts.push('大戶持股增加'); }
    if(!parts.length) return null;
    const label = parts.join('＋');
    const hash = 'c=' + states.join('.') + '&from=sc&label=' + encodeURIComponent(label) +
      (backHash ? '&back=' + encodeURIComponent(String(backHash)) : '');
    return { states, label, approx: true, hash };
  }

  function parseBacktestBridgeHash(rawHash){
    const p = parseHashParams(rawHash);
    if(p.from !== 'sc') return null;
    const back = p.back ? p.back.trim() : '';
    return { from: 'sc', label: p.label ? p.label.trim() : '', back, backHash: back };
  }
  const tierOfRank = rank => has(rank) ? TIERS.find(t => rank <= t.upTo) : null;
  /** rows with {code, cap, delisted?} → Map code → {rank, tier}, largest first. */
  function capRanks(rows){
    const out = new Map();
    rows.filter(r => !/^00/.test(r.code) && !r.delisted && has(r.cap) && r.cap > 0)
      .sort((a, b) => b.cap - a.cap)
      .forEach((r, i) => out.set(r.code, { rank: i + 1, tier: tierOfRank(i + 1) }));
    return out;
  }
  // 億 → "1.23 兆" / "4,567 億" / "12.3 億"
  // (the unit goes by the figure as rounded, so 9,999.9 億 is 1.00 兆, not 10,000 億)
  const capText = v => !has(v) ? '—' : v >= 9999.5 ? nf(v / 1e4, 2) + ' 兆' : nf(v, v >= 99.95 ? 0 : 1) + ' 億';

  // One look for every K bar and column on the site: square corners and one
  // width, so a day's candle, volume and flows line up. A share of the day's
  // slot, or fixed when there are too few days to fill the chart.
  const barWidth = n => n < 20 ? 12 : '70%';

  // Stock page URLs: clean /stock/<code> paths when deployed over HTTPS (or
  // already under /stock/), falling back to stock.html#<code> over file://,
  // local http.server and jsdom tests.
  const STOCK_PATH_RE = /^\/stock\/([0-9]{4,6}[A-Z]?)\/?$/i;
  const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
  function stockUrl(code, loc, date){
    const c = encodeURIComponent(String(code || ''));
    const l = loc || (typeof location !== 'undefined' ? location : null);
    const usePath = !!(l && (l.protocol === 'https:' || (typeof l.pathname === 'string' && l.pathname.startsWith('/stock/'))));
    const q = date && ISO_DATE_RE.test(date) ? `?date=${encodeURIComponent(date)}` : '';
    return usePath ? `/stock/${c}${q}` : `stock.html${q}#${c}`;
  }
  function stockCodeFromLocation(loc){
    const l = loc || (typeof location !== 'undefined' ? location : null);
    if(!l) return '';
    if(typeof l.pathname === 'string'){
      const m = STOCK_PATH_RE.exec(l.pathname);
      if(m) return m[1].toUpperCase();
    }
    const raw = typeof l.hash === 'string' ? l.hash.slice(1).trim() : '';
    if(!raw) return '';
    try { return decodeURIComponent(raw); } catch { return raw; }
  }
  function stockDateFromLocation(loc){
    const l = loc || (typeof location !== 'undefined' ? location : null);
    if(!l || typeof l.search !== 'string' || !l.search) return '';
    try {
      const d = new URLSearchParams(l.search).get('date') || '';
      return ISO_DATE_RE.test(d) ? d : '';
    } catch { return ''; }
  }

  window.TWF = { barWidth, C, alpha, COLORS, BAND, readColors, CHART_FONT, chartTooltip, axisPointerLabel,
                 has, nf, sgn, yi, sgnYi, fd, updatedAt, pct, cls, esc,
                 isNarrow, isCoarse, reducedMotion, scrollOpts, segHandler, initTheme, showNoData, staleNote, touchPan,
                 whenCharts, chartsReady, stockUrl, stockCodeFromLocation, stockDateFromLocation,
                 TIERS, TIER_KEYS, tierKeyToIdx, tierIdxToKey, tierOfRank, capRanks, capText,
                 buildScreenerBridgeHash, parseScreenerBridgeHash, screenerToBacktest, parseBacktestBridgeHash };
})();
