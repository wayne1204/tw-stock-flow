/**
 * 條件回測 (backtest.html): pick chip conditions, read what liquid stocks did
 * over the next 5 / 20 / 60 sessions. Draws the table pipeline/conditions.js
 * precomputed for every combination (MARKET_BACKTEST.conditions), over the
 * look-back window picked (conditions.ranges): the first is inline, the
 * others are loaded from data/market-backtest-<key>.js when first picked.
 * The deployed site cuts each window's table further, by size tier
 * (scripts/optimize_site.js): the page opens on the cells it shows first plus
 * the ranking's figures, and loads a tier's full table when it is needed.
 * 個股・篩選 narrows it to one stock: its own events, found in the page by
 * web/js/conditions-core.js (the pipeline's rules) on data/stocks/<code>.js,
 * against the pool's daily means (data/market-backtest-pool.js).
 *
 * Plain script, no module system, so the page still opens from file://.
 */
(function(){
  "use strict";

  const M = window.MARKET_BACKTEST;
  const D = M && M.conditions;
  const root = document.getElementById('cond');
  if(!D || !root){
    const e = document.getElementById('error');
    if(e){
      e.innerHTML = '<strong>找不到全市場回測資料。</strong><br>請先執行 <code>python3 pipeline/fetch_stocks.py</code>，' +
        '再執行 <code>node pipeline/build_market_backtest.js</code> 產生 <code>data/market-backtest.js</code>。';
      e.hidden = false;
    }
    const meta = document.getElementById('meta');
    if(meta) meta.textContent = '';
    return;
  }

  const { COLORS, CHART_FONT, chartTooltip, has, nf, sgn, pct, cls, esc, fd, updatedAt, initTheme, staleNote, scrollOpts, stockUrl } = window.TWF;
  const TIER_KEYS = ['all', 'large', 'mid', 'small', 'micro'];
  const tierIdxToKey = idx => (window.TWF && typeof window.TWF.tierIdxToKey === 'function')
    ? window.TWF.tierIdxToKey(idx) : (TIER_KEYS[idx] || 'all');
  const buildScreenerBridgeHash = opts => (window.TWF && typeof window.TWF.buildScreenerBridgeHash === 'function')
    ? window.TWF.buildScreenerBridgeHash(opts)
    : ('codes=' + (opts.codes || []).map(c => encodeURIComponent(c)).join(',') + '&from=bt' +
       (opts.states ? '&c=' + opts.states.join('.') : '') +
       (opts.label ? '&label=' + encodeURIComponent(opts.label) : '') +
       (opts.size && opts.size !== 'all' ? '&size=' + encodeURIComponent(opts.size) : '') +
       (opts.onlyNew ? '&onlyNew=1' : ''));
  const parseBacktestBridgeHash = raw => (window.TWF && typeof window.TWF.parseBacktestBridgeHash === 'function')
    ? window.TWF.parseBacktestBridgeHash(raw)
    : (() => {
        const h = String(raw || '').replace(/^#/, '');
        if(!/(?:^|&)from=sc(?:&|$)/.test(h)) return null;
        const get = k => {
          const m = new RegExp(`(?:^|&)${k}=([^&]*)`).exec(h);
          if(!m) return '';
          try { return decodeURIComponent(m[1]); } catch { return m[1]; }
        };
        return { from: 'sc', label: get('label'), back: get('back') };
      })();
  const ARROW_RIGHT_SVG = '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 8h9M8.5 4l4 4-4 4"/></svg>';
  const ARROW_LEFT_SVG = '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12.5 8h-9M7.5 4l-4 4 4 4"/></svg>';
  // The table in use: one look-back window's cells and baselines. Ranges
  // without inline cells (the built page) come from their own file.
  const RANGES = D.ranges && D.ranges.length ? D.ranges
    : [{ key: 'all', label: '全部', span: D.span }];
  const tables = {};
  if(D.cells) tables[RANGES[0].key] = { span: D.span, cells: D.cells, weeklyBase: D.weeklyBase, weeklyBases: D.weeklyBases };
  // A window cut by tier: `tiers` its files, `have` the tiers loaded whole
  RANGES.forEach(r => {
    if(r.tiers) tables[r.key] = { span: r.span, cells: [], weeklyBase: r.weeklyBase, weeklyBases: r.weeklyBases, tiers: r.tiers,
      have: r.tiers.map(f => f === null) };      // null: a tier without a single event
  });
  if(D.brief){                       // the first window's opening set
    const t0 = tables[RANGES[0].key];
    window.TWPack.brief(D.brief).forEach(([id, c]) => { t0.cells[id] = c; });
    window.TWPack.cells(D.opening).forEach(([id, c]) => { t0.cells[id] = c; });
    t0.ranked = true;                // tier 0 can be ranked before it is whole
  }
  RANGES.forEach(r => { if(r.cells) tables[r.key] = { span: r.span, cells: r.cells, weeklyBase: r.weeklyBase, weeklyBases: r.weeklyBases }; });
  let range = RANGES[0].key, T = tables[range];

  const metaEl = document.getElementById('meta');
  if(metaEl) metaEl.textContent = [has(M.stocks) && `${nf(M.stocks)} 檔股票（不含 ETF）`, updatedAt(M.generatedAt)].filter(Boolean).join(' · ');
  const datesEl = document.getElementById('data-dates');
  if(datesEl){
    const span = Array.isArray(M.span) && M.span.length >= 2 ? M.span
      : (Array.isArray(D.span) && D.span.length >= 2 ? D.span : null);
    const tail = M.generatedAt ? `（${updatedAt(M.generatedAt)}）` : '';
    datesEl.innerHTML = span
      ? `<strong>目前資料抓取日</strong>：回測期間 ${fd(span[0])} – ${fd(span[1])}${tail}`
      : (M.generatedAt ? `<strong>目前資料抓取日</strong>：${updatedAt(M.generatedAt)}` : '');
    datesEl.hidden = !datesEl.innerHTML;
  }
  document.getElementById('app').hidden = false;
  const DIMS = D.dims, SIZES = DIMS.map(d => d.states.length), HS = D.horizons;
  const DAILY = DIMS.map((d, i) => d.weekly ? -1 : i).filter(i => i >= 0);
  const WEEKLY = DIMS.map((d, i) => d.weekly ? i : -1).filter(i => i >= 0);
  const Core = window.CondCore;
  const MIN_N = Core.MIN_N, THIN_N = 100;  // below MIN_N nothing is shown; below THIN_N it is dimmed
  const RANK_MIN_N = 300;

  // Same mixed-radix id as pipeline/conditions.js cellId()
  const idOf = st => st.reduce((id, s, d) => id * SIZES[d] + s, 0);
  const statesOf = id => {
    const out = new Array(DIMS.length);
    for(let d = DIMS.length - 1; d >= 0; d--){ out[d] = id % SIZES[d]; id = Math.floor(id / SIZES[d]); }
    return out;
  };
  const isWeekly = st => st.some((s, d) => s && DIMS[d].weekly);
  // 市值規模 is a filter over everything on the page, not one more condition:
  // a cell under a tier holds the same events, those of that tier's stocks,
  // measured against that tier's stocks.
  const SZ = DIMS.findIndex(d => d.key === 'size');
  const tierOf = st => SZ >= 0 ? st[SZ] : 0;
  const tierName = st => tierOf(st) ? DIMS[SZ].states[tierOf(st)].label : '';
  const chipLabel = st => st.map((s, d) => s && d !== SZ ? DIMS[d].states[s].label : null).filter(Boolean).join(' ＋ ');
  const labelOf = st => tierOf(st)
    ? `${tierName(st)} · ${chipLabel(st) || '不設條件'}`
    : chipLabel(st) || '全部股票（不設條件）';

  const PRESETS = Core.PRESETS;
  // A preset sets the chip conditions and keeps the size filter
  const fromObj = o => DIMS.map((d, i) => i === SZ ? (st ? st[i] : 0) : o[d.key] || 0);

  // ── state & URL (#c=1.1.0.0.0&r=5y, shareable) ─────────
  let st = null;
  let inboundRecipe = parseBacktestBridgeHash(location.hash);
  const todayOpt = { onlyNew: false, sort: 'new' };
  const rankOpt = { h: HS.includes(20) ? 20 : HS[0], side: 'all', showAll: false, sort: 't', dir: -1 };
  const fromHash = () => {
    const m = /(?:^|&)c=([\d.]+)/.exec(location.hash.slice(1));
    if(!m) return null;
    const xs = m[1].split('.').map(Number);
    // a link from before 成交量 existed: the same combination, 成交量 不限
    const VOL = DIMS.findIndex(d => d.key === 'volume');
    if(VOL >= 0 && xs.length === DIMS.length - 1) xs.splice(VOL, 0, 0);
    return xs.length === DIMS.length && xs.every((x, d) => Number.isInteger(x) && x >= 0 && x < SIZES[d]) ? xs : null;
  };
  const rangeFromHash = () => {
    const m = /(?:^|&)r=([\w-]+)/.exec(location.hash.slice(1));
    return m && RANGES.some(r => r.key === m[1]) ? m[1] : null;
  };
  const stockFromHash = () => {
    const m = /(?:^|&)s=([\w-]+)/.exec(location.hash.slice(1));
    return m ? m[1].toUpperCase() : null;
  };
  st = fromHash() || fromObj(PRESETS[0][1]);

  // ── look-back window ──────────────────────────────────
  const rangeSeg = document.getElementById('range-seg');
  const rangeWrap = rangeSeg && rangeSeg.closest('[data-range-ctl]');
  if(rangeWrap) rangeWrap.hidden = RANGES.length < 2;
  if(rangeSeg) rangeSeg.innerHTML = RANGES.map(r =>
    `<button type="button" data-range="${esc(r.key)}" title="${r.span ? esc(`${fd(r.span[0])} – ${fd(r.span[1])}`) : ''}">${esc(r.label)}</button>`).join('');
  let rangeSeq = 0, rangeBusy = false;      // a window on its way; the last one asked for wins
  const drawRangeSeg = () => {
    if(!rangeSeg) return;
    rangeSeg.querySelectorAll('button').forEach(b => {
      b.setAttribute('aria-pressed', String(b.dataset.range === range));
      b.disabled = rangeBusy;
    });
  };
  // Calls back with the window's table, loading its file the first time
  function loadRange(key, done){
    const cut = tables[key];
    if(cut && cut.tiers) return loadTiers(cut, tiersNeeded()).then(() => done(cut), () => done(null));
    if(cut) return done(cut);
    const r = RANGES.find(x => x.key === key);
    const fail = () => done(null);
    if(!r || !r.file) return fail();
    const el = document.createElement('script');
    el.src = r.file;
    el.onload = () => {
      const t = (window.MARKET_BACKTEST_RANGES || {})[key];
      if(t) tables[key] = t;
      done(t || null);
    };
    el.onerror = fail;
    document.head.appendChild(el);
  }
  // ── tables cut by size tier ───────────────────────────
  // What the view reads: its own tier, and 不限 for the 個股 comparison row
  const tiersNeeded = () => stock.code ? [...new Set([tierOf(st), 0])] : [tierOf(st)];
  function loadTier(t, k){
    if(!t.tiers || t.have[k] === true) return Promise.resolve();
    return t.have[k] || (t.have[k] = loadScript(t.tiers[k]).then(() => {
      const packed = (window.MARKET_BACKTEST_TIERS || {})[t.tiers[k]];
      // Not the file asked for: Pages answers a path that is gone (this tab is
      // older than the last deploy) with index.html. Do not remember it as loaded.
      if(!packed){ delete scriptCache[t.tiers[k]]; throw new Error(t.tiers[k]); }
      window.TWPack.cells(packed).forEach(([id, c]) => { t.cells[id] = c; });
      t.have[k] = true;
    }).catch(e => { t.have[k] = null; throw e; }));
  }
  const loadTiers = (t, ks) => Promise.all(ks.map(k => loadTier(t, k)));
  // A cell is whole once its quantiles are there; one missing from a ranked
  // table had no events, which is an answer too
  const whole = (t, id) => { const c = t.cells[id]; return c ? !!c.span : t.ranked && id % SIZES[SZ] === 0; };
  function ready(){
    if(!T.tiers || tiersNeeded().every(k => T.have[k] === true)) return true;
    return tierOf(st) === 0 && whole(T, idOf(st)) && whole(T, 0);
  }

  // The ranking needs every cell of the tier, if only its brief
  const rankable = () => !T.tiers || T.have[tierOf(st)] === true || (!!T.ranked && tierOf(st) === 0);

  function setRange(key){
    const seq = ++rangeSeq, wasBusy = rangeBusy;     // whatever was on its way is off
    rangeBusy = key !== range;
    drawRangeSeg();
    if(!rangeBusy){ if(wasBusy) render(); return; }  // a render may have waited for it
    loadRange(key, t => {
      if(seq !== rangeSeq) return;
      rangeBusy = false;
      if(t){ range = key; T = t; }
      drawNote();
      apply();
      if(!t) showRangeError(key);           // apply() clears an older one
    });
  }
  const errorBox = document.getElementById('error');
  const showRangeError = key => {
    if(!errorBox) return;
    errorBox.innerHTML = `<strong>載入回測期間「${esc((RANGES.find(r => r.key === key) || {}).label || key)}」失敗。</strong>` +
      (tables[key] && tables[key].tiers ? '請重新整理頁面再試一次。'
        : '請重新執行 <code>node pipeline/build_market_backtest.js</code>。');
    errorBox.hidden = false;
  };
  if(rangeSeg) rangeSeg.addEventListener('click', ev => {
    const b = ev.target.closest('button[data-range]'); if(!b || b.disabled) return;
    setRange(b.dataset.range);
  });

  // ── controls ──────────────────────────────────────────
  const ctl = document.getElementById('cond-ctl');
  const mCondBtn = document.getElementById('btn-cond-ctl');
  const mCondSum = document.getElementById('cond-ctl-summary');
  const mCondBadge = document.getElementById('cond-ctl-badge');
  const drawerBtn = document.getElementById('btn-cond-drawer');
  const drawerBadge = document.getElementById('cond-drawer-badge');
  const drawerRow = document.getElementById('cond-drawer-row');
  const recipeBar = document.getElementById('cond-recipe-bar');
  if(mCondBtn && ctl){
    mCondBtn.addEventListener('click', () => {
      const open = mCondBtn.getAttribute('aria-expanded') !== 'true';
      mCondBtn.setAttribute('aria-expanded', String(open));
      ctl.classList.toggle('m-open', open);
    });
  }
  function setDesktopDrawerOpen(open){
    if(!drawerBtn || !drawerRow) return;
    drawerBtn.setAttribute('aria-expanded', String(open));
    drawerRow.classList.toggle('d-open', open);
  }
  if(drawerBtn && drawerRow){
    drawerBtn.addEventListener('click', () => {
      setDesktopDrawerOpen(drawerBtn.getAttribute('aria-expanded') !== 'true');
    });
    drawerRow.addEventListener('keydown', ev => {
      if(ev.key === 'Escape' && drawerBtn.getAttribute('aria-expanded') === 'true'){
        setDesktopDrawerOpen(false);
        drawerBtn.focus({ preventScroll: true });
      }
    });
  }
  function updateDrawerBadge(){
    if(!drawerBtn || !drawerBadge) return;
    const chipCount = st.filter((s, d) => d !== SZ && s > 0).length;
    drawerBadge.textContent = String(chipCount);
    drawerBadge.hidden = chipCount === 0;
    drawerBtn.classList.toggle('has-active', chipCount > 0);
  }
  function drawRecipeBar(){
    if(!recipeBar) return;
    if(!inboundRecipe){
      recipeBar.hidden = true;
      recipeBar.innerHTML = '';
      return;
    }
    const lbl = inboundRecipe.label || chipLabel(st) || labelOf(st);
    const backHref = 'screener.html' + (inboundRecipe.back ? '#' + encodeURIComponent(inboundRecipe.back).replace(/%3D/gi, '=').replace(/%26/gi, '&').replace(/%2C/gi, ',') : '');
    recipeBar.hidden = false;
    recipeBar.innerHTML =
      '<span class="recipe-tag">來自籌碼排行</span>' +
      `<span class="recipe-label">已套用「${esc(lbl)}」</span>` +
      '<span class="recipe-note">已對應至回測標準門檻</span>' +
      '<span class="recipe-actions">' +
        `<a class="recipe-link" href="${esc(backHref)}">${ARROW_LEFT_SVG}<span>返回籌碼排行</span></a>` +
        '<button type="button" class="recipe-clear" data-recipe-dismiss="1">關閉</button>' +
      '</span>';
  }
  if(recipeBar){
    recipeBar.addEventListener('click', ev => {
      if(!ev.target.closest('[data-recipe-dismiss]')) return;
      inboundRecipe = null;
      drawRecipeBar();
      (drawerBtn || mCondBtn || document.querySelector('#cond-presets button'))?.focus({ preventScroll: true });
    });
  }
  function updateMobileCondSummary(){
    updateDrawerBadge();
    if(!mCondBtn) return;
    const count = st.filter(s => s > 0).length + (stock.code ? 1 : 0);
    if(mCondSum){
      const prefix = stock.code ? `${stock.code}${stock.name ? ' ' + stock.name : ''} · ` : '';
      mCondSum.textContent = prefix + labelOf(st);
    }
    if(mCondBadge){
      mCondBadge.textContent = String(count);
      mCondBadge.hidden = count === 0;
    }
    mCondBtn.classList.toggle('has-active', count > 0);
  }
  const dimHtml = i => {
    const d = DIMS[i];
    return `<div class="f cond-dim${i === SZ ? ' size' : ''}"><span>${esc(i === SZ ? '市值' : d.label.replace(/（.*/, ''))}</span>` +
      `<div class="seg seg-wrap" role="group" aria-label="${esc(d.label)}" data-dim="${i}">` +
      d.states.map((s, k) => `<button type="button" data-v="${k}" title="${esc(s.def || '')}">${esc(Core.SHORT[s.label] || s.label)}</button>`).join('') +
      `</div></div>`;
  };
  const dimsOf = weekly => DIMS.map((_, i) => i).filter(i => i !== SZ && DIMS[i].weekly === weekly).map(dimHtml).join('');
  const scopeBox = document.getElementById('cond-scope') || ctl.querySelector('.f-set');
  if(SZ >= 0 && scopeBox) scopeBox.insertAdjacentHTML('afterbegin', dimHtml(SZ));
  document.getElementById('cond-daily').innerHTML = dimsOf(false);
  document.getElementById('cond-weekly').innerHTML = dimsOf(true);
  ctl.addEventListener('click', ev => {
    const b = ev.target.closest('button'); if(!b) return;
    const g = b.closest('[data-dim]'); if(!g) return;   // the stock and preset buttons have their own
    inboundRecipe = null;
    st[+g.dataset.dim] = +b.dataset.v;
    apply();
  });
  const pre = document.getElementById('cond-presets');
  pre.innerHTML = PRESETS.map(([n], i) => `<button type="button" class="chip" data-i="${i}" aria-pressed="false">${esc(n)}</button>`).join('') +
    '<button type="button" class="chip ghost" data-i="clear">清除條件</button>';
  pre.addEventListener('click', ev => {
    const b = ev.target.closest('button'); if(!b) return;
    inboundRecipe = null;
    st = fromObj(b.dataset.i === 'clear' ? {} : PRESETS[+b.dataset.i][1]);
    apply();
  });

  // ── helpers ───────────────────────────────────────────
  const pct1 = v => has(v) ? nf(v * 100, 1) + '%' : '—';
  const pp = v => has(v) ? sgn(v * 100, 1) + ' pp' : '—';
  // Event-weighted excess and calendar-time t can disagree in sign when events
  // cluster on a few sessions; only consistent directions carry significance.
  const sameSign = (ex, t) => !has(ex) || !has(t) || ex === 0 || (ex > 0) === (t > 0);
  const tTag = (t, ex) => !has(t) ? '<span class="tt">t —</span>'
    : !sameSign(ex, t)
      ? `<span class="tt" title="事件平均與日曆時間組合方向相反（訊號集中於少數交易日），不具穩定超額">t ${sgn(t, 2)}</span>`
      : `<span class="tt ${Math.abs(t) >= 3 ? 'strong' : Math.abs(t) >= 2 ? 'edge' : ''}" title="${
          Math.abs(t) >= 3 ? '|t| ≥ 3：在多組條件中仍較可信' : Math.abs(t) >= 2 ? '2 ≤ |t| < 3：邊緣，條件組合很多，可能是巧合' : '|t| < 2：與隨機無異'}">t ${sgn(t, 2)}</span>`;
  // The baseline of the same tier: every pool day (or TDCC day) of its stocks
  const baseOf = s => isWeekly(s)
    ? (T.weeklyBases ? T.weeklyBases[tierOf(s)] : T.weeklyBase)
    : T.cells[idOf(DIMS.map((_, d) => d === SZ ? tierOf(s) : 0))];
  const baseName = s => tierOf(s) ? `基準（${tierName(s)}）` : '基準（所有股票）';

  // ── 個股・篩選: one stock's own events ─────────────────
  // The rules are the pipeline's (CondCore); the stock's file and the pool's
  // daily means load on first use. No size tier in this view: a tier is a
  // rank among all stocks, which the page does not have.
  const stock = { code: null, name: '', p: null, err: null, loading: false, showAll: false };
  const stockQ = document.getElementById('cond-stock-q');
  const stockOut = document.getElementById('cond-stock');
  const stockMsg = document.getElementById('cond-stock-msg');
  const stockClear = document.getElementById('cond-stock-clear');
  const EVENTS_SHOWN = 20;
  const scriptCache = {};
  const loadScript = src => scriptCache[src] || (scriptCache[src] = new Promise((resolve, reject) => {
    const el = document.createElement('script');
    el.src = src; el.onload = resolve;
    el.onerror = () => { delete scriptCache[src]; reject(new Error(src)); };
    document.head.appendChild(el);
  }));
  // Stocks the backtest covers: ETFs (00xx) are left out of it
  let LIST = null;
  const loadList = () => LIST ? Promise.resolve(LIST)
    : (window.STOCK_LIST ? Promise.resolve() : loadScript('data/stocks/index.js')).then(() => {
        LIST = (window.STOCK_LIST || []).filter(r => !/^00/.test(r.code));
        const dl = document.getElementById('cond-stock-list');
        if(dl) dl.innerHTML = LIST.map(r => `<option value="${esc(r.code)} ${esc(r.name)}"></option>`).join('');
        return LIST;
      });
  const loadPool = () => D.pool ? Promise.resolve(D.pool)
    : !D.poolFile ? Promise.reject(new Error('no pool file'))
    : loadScript(D.poolFile).then(() => window.MARKET_BACKTEST_POOL || Promise.reject(new Error(D.poolFile)));
  const loadStockData = code => {
    const have = () => (window.STOCK_DATA || {})[code];
    return have() ? Promise.resolve(have())
      : loadScript(`data/stocks/${encodeURIComponent(code)}.js`).then(() => have() || Promise.reject(new Error(code)));
  };
  // The code the box names: "2330", "2330 台積電" or a name
  const codeOf = v => {
    v = String(v || '').trim();
    if(!v) return null;
    const head = v.split(/\s+/)[0].toUpperCase();
    if(!LIST) return head;
    if(LIST.some(r => r.code === head)) return head;
    const byName = LIST.find(r => r.name === v) || LIST.find(r => r.name.includes(v));
    return byName ? byName.code : head;
  };

  let stockSeq = 0;
  function setStock(code){
    const seq = ++stockSeq;
    Object.assign(stock, { code, name: '', p: null, err: null, loading: !!code, showAll: false });
    if(!code){ stockQ.value = ''; apply(); return; }
    apply();
    if(/^00/.test(code)){ stock.loading = false; stock.err = 'ETF 不在回測範圍內（只含上市櫃普通股）。'; apply(); return; }
    Promise.all([loadPool(), loadStockData(code), loadList().catch(() => null)]).then(([pool, s]) => {
      if(seq !== stockSeq) return;
      const calIx = new Map(pool.dates.map((d, i) => [d, i]));
      const p = Core.prepare(s, calIx, null);
      stock.name = s.name || '';
      stock.loading = false;
      if(p.n < 120) stock.err = `${code} 的資料不足 120 個交易日，不列入回測。`;
      else { stock.p = p; stock.pool = pool; }
      if(document.activeElement !== stockQ) stockQ.value = `${code} ${stock.name}`.trim();
      apply();
    }).catch(() => {
      if(seq !== stockSeq) return;
      stock.loading = false;
      stock.err = `找不到 ${code} 的資料（或回測資料尚未包含個股模式，請重新執行 build_market_backtest.js）。`;
      apply();
    });
  }
  if(stockQ){
    stockQ.addEventListener('focus', () => { loadList().catch(() => {}); }, { once: true });
    stockQ.addEventListener('change', () => {
      const go = () => { const c = codeOf(stockQ.value); if(c !== stock.code) setStock(c); };
      loadList().then(go, go);
    });
    stockClear.addEventListener('click', () => setStock(null));
  }

  // One stock's events in the cell of `states` (size 不限), within the window
  function stockEvents(states){
    const p = stock.p, pool = stock.pool;
    const s0 = states.map((x, d) => d === SZ ? 0 : x);
    const target = Core.cellId(s0), weekly = isWeekly(s0);
    const baseId = weekly ? Core.WEEKLY_BASE : 0;
    const since = (RANGES.find(r => r.key === range) || {}).since || '';
    const pick = { ev: [], base: [] };
    Core.eachEvent(p, (id, i) => {
      if(p.rows[i].date < since) return;
      if(id === target) pick.ev.push(i);
      if(id === baseId) pick.base.push(i);
    });
    const one = i => ({ i, date: p.rows[i].date, r: HS.map((_, k) => {
      const v = p.fwd[k][i], b = pool.fwd[k][p.ci[i]];
      return { v, ex: has(v) && has(b) ? v - b : null };
    }) });
    const stat = list => HS.map((_, k) => {
      const rs = list.map(e => e.r[k]).filter(x => has(x.v));
      const xs = rs.filter(x => has(x.ex));
      const n = rs.length;
      return { n, up: n ? rs.filter(x => x.v > 0).length / n : null,
        mean: n ? rs.reduce((a, x) => a + x.v, 0) / n : null,
        ex: xs.length ? xs.reduce((a, x) => a + x.ex, 0) / xs.length : null };
    });
    const ev = pick.ev.map(one), base = pick.base.map(one);
    return { ev, s: stat(ev), b: stat(base), cell: T.cells[idOf(s0)], weekly, none: s0.every(x => !x) };
  }

  function drawStock(){
    if(!stockOut) return;
    if(root) root.classList.toggle('cond-size-off', !!stock.code);
    stockClear.hidden = !stock.code;
    stockMsg.textContent = stock.code && SZ >= 0 && st[SZ] ? '個股模式不套用市值篩選' : '';
    if(!stock.code){ stockOut.hidden = true; stockOut.innerHTML = ''; return; }
    stockOut.hidden = false;
    const title = `<div class="sub-head"><h3>${esc(stock.code)} ${esc(stock.name)} · 個股事件</h3>` +
      `<a class="stock-link" href="${stockUrl(stock.code)}">個股籌碼 →</a></div>`;
    if(stock.loading){ stockOut.innerHTML = title + '<p class="muted">載入中…</p>'; return; }
    if(stock.err || !stock.p){ stockOut.innerHTML = title + `<p class="muted">${esc(stock.err || '沒有資料。')}</p>`; return; }
    const x = stockEvents(st);
    const n = x.ev.length;
    const cellsRow = (name, h, tip) => `<tr><td${tip ? ` title="${esc(tip)}"` : ''}>${name}</td>` + h.map(s =>
      `<td>${s && has(s.n) && s.n ? `${pct1(s.up)}<small>n=${nf(s.n)}</small>` : '—'}</td>` +
      `<td class="${cls(s && s.mean)}">${s ? pct(s.mean) : '—'}</td><td class="${cls(s && s.ex)}">${s ? pct(s.ex) : '—'}</td>`).join('') + '</tr>';
    const head = '<thead><tr><th></th>' + HS.map(h => `<th>${h} 日上漲機率</th><th>${h} 日平均</th><th>${h} 日超額</th>`).join('') + '</tr></thead>';
    const rows = [];
    if(!x.none) rows.push(cellsRow('此股符合條件', x.s));
    rows.push(cellsRow(x.weekly ? '此股所有集保公布日' : '此股所有交易日', x.b, '此股在流動性門檻內的每一天：它自己的基準'));
    if(!x.none && x.cell) rows.push(cellsRow('全市場符合條件', x.cell.h, '所有股票（不分市值規模）、同一回測期間'));
    const hint = x.none
      ? '設定條件後，這裡列出此股符合條件的每一次事件。'
      : n ? `回測期間內符合 ${nf(n)} 次${n < MIN_N ? '，<b>樣本很少，只能看個別事件，平均數不具參考性</b>' : n < THIN_N ? '，樣本少，僅供參考' : ''}。` +
            `超額 = 減去同一天全市場（所有規模）平均報酬。`
        : '回測期間內此股沒有符合這組條件的事件（須在流動性門檻內）。';
    let list = '';
    if(!x.none && n){
      const evs = x.ev.slice().reverse();
      const shown = stock.showAll ? evs : evs.slice(0, EVENTS_SHOWN);
      list = '<div class="tbl"><table class="num" id="t-stock-events"><thead><tr><th>訊號日</th>' +
        HS.map(h => `<th>${h} 日報酬</th><th>超額</th>`).join('') + '</tr></thead><tbody>' +
        shown.map(e => `<tr><td>${fd(e.date)}</td>` + e.r.map(r => has(r.v)
          ? `<td class="${cls(r.v)}">${pct(r.v)}</td><td class="${cls(r.ex)}">${pct(r.ex)}</td>`
          : '<td class="muted">未到期</td><td></td>').join('') + '</tr>').join('') +
        '</tbody></table></div>' +
        (evs.length > EVENTS_SHOWN ? `<div class="rank-more"><button class="btn" type="button" data-stock-more>${
          stock.showAll ? `收合至最近 ${EVENTS_SHOWN} 次` : `顯示全部 ${nf(evs.length)} 次`}</button></div>` : '');
    }
    stockOut.innerHTML = title + `<p class="hint">${hint}</p>` +
      `<div class="tbl"><table class="num" id="t-stock-sum">${head}<tbody>${rows.join('')}</tbody></table></div>` + list;
  }
  if(stockOut) stockOut.addEventListener('click', ev => {
    if(ev.target.closest('[data-stock-more]')){ stock.showAll = !stock.showAll; drawStock(); }
  });

  let chart;
  const chartOf = () => chart || (chart = echarts.init(document.getElementById('c-cond'), null, {renderer:'canvas'}));

  // ── render ────────────────────────────────────────────
  function apply(){
    [...ctl.querySelectorAll('[data-dim]')].forEach(g =>
      [...g.children].forEach(b => b.setAttribute('aria-pressed', String(+b.dataset.v === st[+g.dataset.dim]))));
    // A preset chip reads as pressed whenever the conditions match it, however they were picked
    pre.querySelectorAll('button[aria-pressed]').forEach(b => b.setAttribute('aria-pressed',
      String(fromObj(PRESETS[+b.dataset.i][1]).every((x, d) => x === st[d]))));
    drawRangeSeg();
    if(errorBox) errorBox.hidden = true;
    try { history.replaceState(null, '', '#c=' + st.join('.') + (range !== RANGES[0].key ? '&r=' + range : '') +
      (stock.code ? '&s=' + encodeURIComponent(stock.code) : '')); } catch(e) {}
    render();
  }

  let renderSeq = 0;
  let shown = null;                      // [cell, base] on screen, for a chart that comes later
  function render(){
    updateMobileCondSummary();
    drawRecipeBar();
    const seq = ++renderSeq;
    const bodyEl = document.getElementById('cond-body'), emptyEl = document.getElementById('cond-empty');
    if(!ready()){
      // Keep the last figures, dimmed, until the tier's table is in
      shown = null;
      bodyEl.setAttribute('aria-busy', 'true');
      emptyEl.hidden = true;
      document.getElementById('cond-title').textContent = labelOf(st);
      document.getElementById('cond-meta').textContent = '載入中…';
      drawToday();                       // needs no table
      if(!stock.p) drawStock();
      if(rangeBusy) return;              // another window is coming, and draws itself
      loadTiers(T, tiersNeeded()).then(() => { if(seq === renderSeq) render(); }, () => {
        if(seq !== renderSeq) return;    // the reader has moved on
        bodyEl.removeAttribute('aria-busy');
        bodyEl.hidden = true;            // the old figures are not this condition's
        document.getElementById('cond-meta').textContent = '載入失敗';
        showRangeError(range);
      });
      return;
    }
    bodyEl.removeAttribute('aria-busy');
    const cell = T.cells[idOf(st)], base = baseOf(st), weekly = isWeekly(st);
    const defs = st.map((s, d) => s ? DIMS[d].states[s].def : null).filter(Boolean);
    document.getElementById('cond-title').textContent = labelOf(st);
    document.getElementById('cond-meta').innerHTML =
      `<span class="badge">${weekly ? '每週（集保公布日）' : '每日'}</span>` +
      (cell ? `事件 ${nf(cell.events)} 次 · ${fd(cell.span[0])} – ${fd(cell.span[1])}` : '這個組合沒有任何事件') +
      (defs.length ? `<span class="defs">${defs.map(esc).join('；')}</span>` : '');

    const ok = cell && cell.h.some(h => h.n >= MIN_N);
    bodyEl.hidden = !ok;
    emptyEl.hidden = !!ok;
    shown = ok ? [cell, base] : null;
    if(ok){ drawTiles(cell, base); drawDist(cell, base); drawYears(cell); }
    drawStock();
    drawToday();
    drawRank();
  }

  function drawTiles(cell, base){
    // no conditions: the cell is the baseline, so nothing to compare against
    const isBase = cell === base;
    document.getElementById('cond-tiles').innerHTML = HS.map((h, k) => {
      const s = cell.h[k], b = base.h[k];
      if(s.n < MIN_N) return `<div class="tile dim"><div class="tile-h"><span>之後 ${h} 日</span><span>n = ${nf(s.n)}</span></div>` +
        `<div class="tile-base">樣本不足</div></div>`;
      const dUp = s.up - b.up;
      return `<div class="tile${s.n < THIN_N ? ' dim' : ''}" data-h="${h}">` +
        `<div class="tile-h"><span>之後 ${h} 日</span><span>n = ${nf(s.n)}${s.n < THIN_N ? '・樣本少' : ''}</span></div>` +
        `<div class="tile-pair">` +
          `<div><div class="tile-val" data-k="up">${pct1(s.up)}</div>` +
            `<div class="tile-base">上漲機率${isBase ? '' : ` · 基準 ${pct1(b.up)}（<span class="${cls(dUp)}">${pp(dUp)}</span>）`}</div></div>` +
          `<div><div class="tile-val ${cls(s.q[2])}" data-k="med">${pct(s.q[2])}</div>` +
            `<div class="tile-base">中位數報酬${isBase ? '' : ` · 基準 ${pct(b.q[2])}`}</div></div>` +
        `</div>` +
        `<div class="tile-foot">平均 <b class="${cls(s.mean)}">${pct(s.mean)}</b>` +
          (isBase ? `（這是${tierOf(st) ? tierName(st) : '所有股票'}的基準，選條件後才有超額與 t 值）`
            : `（基準 ${pct(b.mean)}） · 超額 <b class="${cls(s.ex)}" data-k="ex">${pct(s.ex)}</b> ${tTag(s.t, s.ex)}` +
              ` · 跑贏同日 ${pct1(s.exUp)}`) + `</div>` +
      `</div>`;
    }).join('');
  }

  function drawDist(cell, base){
    if(!window.echarts) return;          // drawn again by whenCharts
    const cats = HS.map(h => `之後 ${h} 日`);
    const box = q => q ? [q[0], q[1], q[2], q[3], q[4]].map(v => has(v) ? v * 100 : null) : [null, null, null, null, null];
    const tip = (name, s) => `<div style="font-weight:600;margin-bottom:4px">${name}（n = ${nf(s.n)}）</div>` +
      `10% ${pct(s.q[0])} · 25% ${pct(s.q[1])}<br>中位數 ${pct(s.q[2])} · 平均 ${pct(s.mean)}<br>75% ${pct(s.q[3])} · 90% ${pct(s.q[4])}`;
    // The mean as a dot on each box. ECharts lays two box series out side by
    // side in a category (boxplotLayout.js: 80% of the band, a 30% gap); the
    // dot repeats that sum so it lands on its own box, at any chart width.
    const meanDots = (name, stats, color, idx) => ({
      name, type:'custom', z:5,
      data:HS.map((_, k) => [k, has(stats[k].mean) && stats[k].n >= MIN_N ? stats[k].mean * 100 : null]),
      renderItem:(params, api) => {
        if(!has(api.value(1)) || Number.isNaN(api.value(1))) return null;
        const [x, y] = api.coord([api.value(0), api.value(1)]);
        const avail = api.size([1, 0])[0] * 0.8 - 2, gap = avail / 2 * 0.3, w = (avail - gap) / 2;
        const off = w / 2 - avail / 2 + idx * (gap + w);
        return {type:'circle', shape:{cx:x + off, cy:y, r:4},
          style:{fill:color, stroke:COLORS.surface, lineWidth:1.5}};
      },
      tooltip:{formatter:p => tip((idx ? '基準 · ' : '符合條件 · ') + cats[p.dataIndex], stats[p.dataIndex])}
    });
    chartOf().setOption({
      animation:false,
      textStyle:{fontFamily:CHART_FONT},
      // Named once each: a box and its dots share a name, so one legend click hides both
      legend:{top:0, right:8, data:['符合條件', baseName(st)],
        textStyle:{color:COLORS.ink2, fontSize:12}, inactiveColor:COLORS.ink4, itemWidth:12, itemHeight:9},
      grid:{left:52, right:16, top:28, bottom:28},
      tooltip: chartTooltip({trigger:'item'}),
      xAxis:{type:'category', data:cats, axisTick:{show:false}, axisLine:{lineStyle:{color:COLORS.line}},
        axisLabel:{color:COLORS.ink2, fontSize:12}},
      yAxis:{type:'value', axisLabel:{color:COLORS.ink3, fontSize:12, formatter:v => sgn(v, 0) + '%'},
        splitLine:{lineStyle:{color:COLORS.line2}}},
      series:[
        {name:'符合條件', type:'boxplot', data:HS.map((_, k) => box(cell.h[k].n >= MIN_N ? cell.h[k].q : null)),
          boxWidth:[10, 34], itemStyle:{color:COLORS.surface2, borderColor:COLORS.up, borderWidth:1.5},
          tooltip:{formatter:p => tip('符合條件 · ' + cats[p.dataIndex], cell.h[p.dataIndex])},
          markLine:{silent:true, symbol:'none', data:[{yAxis:0}], lineStyle:{color:COLORS.ink4, type:'solid'}, label:{show:false}}},
        {name:baseName(st), type:'boxplot', data:HS.map((_, k) => box(base.h[k].q)),
          boxWidth:[10, 34], itemStyle:{color:COLORS.surface2, borderColor:COLORS.ink3, borderWidth:1.2},
          tooltip:{formatter:p => tip('基準 · ' + cats[p.dataIndex], base.h[p.dataIndex])}},
        meanDots('符合條件', cell.h, COLORS.up, 0),
        meanDots(baseName(st), base.h, COLORS.ink3, 1)
      ]
    }, true);
  }

  function drawYears(cell){
    const years = [...new Set(cell.h.flatMap(s => s.years.map(y => y[0])))].sort();
    const head = '<thead><tr><th>年度</th>' + HS.map(h => `<th>${h} 日上漲機率</th><th>${h} 日平均超額</th>`).join('') + '</tr></thead>';
    const body = years.map(y => '<tr><td>' + y + '</td>' + cell.h.map(s => {
      const r = s.years.find(x => x[0] === y);
      if(!r || r[1] < MIN_N) return `<td class="muted">${r ? 'n=' + r[1] : '—'}</td><td></td>`;
      return `<td title="n = ${nf(r[1])}">${pct1(r[2])}</td><td class="${cls(r[3])}">${pct(r[3])}</td>`;
    }).join('') + '</tr>').join('');
    document.getElementById('t-cond-years').innerHTML = head + `<tbody>${body}</tbody>`;
  }

  // 今日符合: daily states from the latest session, TDCC from the latest week
  const holds = (mask, s) => !!mask && ((mask >> s) & 1) === 1;
  const hasChipCond = () => st.some((s, d) => s && d !== SZ);
  // A condition with a TDCC state is read on the snapshot's own session, as
  // in the backtest; a daily-only one on the latest session. When `prev` is
  // true we test whether the *chip* conditions already held on the prior
  // session/week (ignoring SZ, just as eachEvent's onset ignores tier shifts).
  function matchToday(r, prev){
    const weekly = isWeekly(st);
    const m = weekly ? (prev ? r.pwm : r.wm) : (prev ? r.pm : r.m), w = prev ? r.pw : r.w;
    if(!m) return false;
    return st.every((s, d) => {
      if(!s || (prev && d === SZ)) return true;
      const j = DAILY.indexOf(d);
      if(j >= 0) return holds(m[j], s);
      return !!w && holds(w[WEEKLY.indexOf(d)], s);
    });
  }
  function drawToday(){
    const el = document.getElementById('cond-today');
    const scLink = document.getElementById('cond-screener-link');
    if(st.every(s => !s)){
      if(scLink) scLink.hidden = true;
      el.innerHTML = '<p class="muted">設定條件後，這裡列出最新交易日符合的股票。</p>';
      return;
    }
    const allHits = D.today.filter(r => matchToday(r, false));
    // new = chip conditions did not hold on the session (week) before; a size-only
    // filter has no chip onset, and unknown prior week counts as not new
    const chipOn = hasChipCond();
    const fresh = new Set(allHits.filter(r => chipOn && !(isWeekly(st) && (!r.pw || !r.pwm)) && !matchToday(r, true)));
    const isNew = r => fresh.has(r);
    const newCount = allHits.filter(isNew).length;
    const hits = todayOpt.onlyNew ? allHits.filter(isNew) : allHits.slice();
    hits.sort((a, b) => {
      if(todayOpt.sort === 'ret5d') return ((has(b.ret5) ? b.ret5 : -Infinity) - (has(a.ret5) ? a.ret5 : -Infinity)) || (a.code < b.code ? -1 : 1);
      if(todayOpt.sort === 'ret5a') return ((has(a.ret5) ? a.ret5 : Infinity) - (has(b.ret5) ? b.ret5 : Infinity)) || (a.code < b.code ? -1 : 1);
      return (isNew(b) - isNew(a)) || (a.code < b.code ? -1 : 1);
    });
    if(scLink){
      scLink.hidden = !hits.length;
      if(hits.length){
        const bridgeHash = buildScreenerBridgeHash({
          codes: hits.map(r => r.code),
          states: st,
          label: chipLabel(st) || labelOf(st),
          size: tierIdxToKey(tierOf(st)),
          onlyNew: todayOpt.onlyNew
        });
        scLink.href = 'screener.html#' + bridgeHash;
        scLink.innerHTML = `<span>帶條件在籌碼排行檢視（${nf(hits.length)} 檔）</span>${ARROW_RIGHT_SVG}`;
      }
    }
    const SHOW = 80;
    const bar = allHits.length
      ? `<div class="today-bar">` +
          `<button type="button" class="chip" data-only-new="1" aria-pressed="${todayOpt.onlyNew}">只看「新」符合（${nf(newCount)}）</button>` +
          `<div class="seg" role="group" aria-label="排序">` +
            [['new', '新符合優先'], ['ret5d', '5 日漲幅'], ['ret5a', '5 日跌幅']].map(([v, l]) =>
              `<button type="button" data-tsort="${v}" aria-pressed="${todayOpt.sort === v}">${l}</button>`).join('') +
          `</div></div>`
      : '';
    const weekLag = isWeekly(st) && D.lastWeek && D.span && D.span[1] && D.lastWeek < D.span[1];
    el.innerHTML =
      `<p class="hint">${isWeekly(st)
        ? `含集保條件：以最新集保週 ${fd(D.lastWeek)} 當天的籌碼判斷（與回測相同），符合 ${nf(allHits.length)} 檔` +
          (weekLag ? `（集保於週末更新，此快照對應的次一交易日開盤進場點已過）` : '')
        : `${fd(D.span[1])} 收盤後符合 ${nf(allHits.length)} 檔`}（${fd(D.span[1])} 仍在流動性門檻內）` +
      `。<b>新</b> = 前一${isWeekly(st) ? '週' : '個交易日'}籌碼條件不符合。僅供觀察，不是買賣訊號。</p>` +
      bar +
      (hits.length ? '<div class="chips">' + hits.slice(0, SHOW).map(r =>
        `<a class="chip stock" href="${stockUrl(r.code)}">` +
        `${isNew(r) ? '<i class="new">新</i>' : ''}<b>${esc(r.code)}</b> ${esc(r.name)}` +
        `<span class="${cls(r.ret5)}">${pct(r.ret5, 1)}</span></a>`).join('') +
        (hits.length > SHOW ? `<span class="muted">…另 ${nf(hits.length - SHOW)} 檔</span>` : '') + '</div>'
        : (allHits.length && todayOpt.onlyNew ? '<p class="muted">沒有「新」符合的股票。</p>' : ''));
  }
  document.getElementById('cond-today').addEventListener('click', ev => {
    const nBtn = ev.target.closest('[data-only-new]');
    if(nBtn){ todayOpt.onlyNew = !todayOpt.onlyNew; drawToday(); return; }
    const sBtn = ev.target.closest('[data-tsort]');
    if(sBtn){ todayOpt.sort = sBtn.dataset.tsort; drawToday(); }
  });

  const posYearsOf = s => s.years ? window.TWPack.posYears(s.years, MIN_N) : s.pos;
  const posYears = s => { const p = posYearsOf(s); return p ? `${p[0]} / ${p[1]}` : '—'; };
  // Sortable rank columns. t sorts by |t| (strength either way); 正超額年數 by
  // the share of positive years, more years first on a tie.
  const RANK_SORT = {
    events: c => c.events,
    up:     (c, s) => s.up,
    ex:     (c, s) => s.ex,
    pos:    (c, s) => { const p = posYearsOf(s); return p ? p[0] / p[1] + p[1] * 1e-6 : null; },
    t:      (c, s) => has(s.t) ? (sameSign(s.ex, s.t) ? Math.abs(s.t) : -Math.abs(s.t)) : null
  };
  // Every combination's excess t, so one lucky cell is read against the rest
  const rankBar = document.getElementById('cond-rank-bar');
  const rankMore = document.getElementById('btn-rank-more');
  function drawRank(){
    if(!rankable()) return;              // render() draws it once the tier is in
    const k = Math.max(0, HS.indexOf(rankOpt.h));
    const allRows = T.cells.map((c, id) => ({c, id})).filter(x => x.id && x.c && x.c.h[k].n >= RANK_MIN_N && has(x.c.h[k].t) &&
      tierOf(statesOf(x.id)) === tierOf(st));        // the size filter in force
    const strong = allRows.filter(x => Math.abs(x.c.h[k].t) >= 3 && sameSign(x.c.h[k].ex, x.c.h[k].t)).length;
    const rows = allRows.filter(x =>
      rankOpt.side === 'pos' ? x.c.h[k].ex > 0 && sameSign(x.c.h[k].ex, x.c.h[k].t) :
      rankOpt.side === 'neg' ? x.c.h[k].ex < 0 && sameSign(x.c.h[k].ex, x.c.h[k].t) : true);
    const keyOf = RANK_SORT[rankOpt.sort];
    rows.sort((a, b) => {
      const x = keyOf(a.c, a.c.h[k]), y = keyOf(b.c, b.c.h[k]);
      if(!has(x) || !has(y)) return has(x) ? -1 : has(y) ? 1 : 0;   // missing values last
      return (x - y) * rankOpt.dir || Math.abs(b.c.h[k].t) - Math.abs(a.c.h[k].t);
    });
    document.getElementById('cond-rank-hint').textContent =
      `${tierOf(st) ? tierName(st) + ' · ' : ''}${nf(allRows.length)} 組條件（事件 ≥ ${RANK_MIN_N}）中，${HS[k]} 日超額 |t| ≥ 3 的有 ${strong} 組 · ` +
      `「週」組合只涵蓋集保資料開始後的幾年，年數較少 · 點一列套用`;
    if(rankBar){
      rankBar.innerHTML =
        `<div class="seg" role="group" aria-label="排行持有天數">` +
          HS.map(h => `<button type="button" data-rh="${h}" aria-pressed="${rankOpt.h === h}">${h} 日</button>`).join('') +
        `</div>` +
        `<div class="seg" role="group" aria-label="超額方向">` +
          [['all', '全部'], ['pos', '正超額'], ['neg', '負超額']].map(([v, l]) =>
            `<button type="button" data-rside="${v}" aria-pressed="${rankOpt.side === v}">${l}</button>`).join('') +
        `</div>`;
    }
    const shown = rankOpt.showAll ? rows : rows.slice(0, 12);
    const cur = idOf(st);
    const th = (key, label, title) => `<th data-rsort="${key}"` +
      (title ? ` title="${esc(title)}"` : '') +
      (rankOpt.sort === key ? ` aria-sort="${rankOpt.dir < 0 ? 'descending' : 'ascending'}"` : '') + `><button type="button">${label}</button></th>`;
    document.getElementById('t-cond-rank').innerHTML =
      `<thead><tr><th>條件</th>${th('events', '事件')}${th('up', `${HS[k]} 日上漲機率`)}${th('ex', '平均超額')}` +
      th('pos', '正超額年數', `事件至少 ${MIN_N} 次的年度中，平均超額為正的年數（依比例排序）`) +
      th('t', 't', '依 |t| 排序') + `</tr></thead><tbody>` +
      shown.map(({c, id}) => {
        const s = c.h[k], ss = statesOf(id);
        return `<tr data-id="${id}" class="${id === cur ? 'cur' : ''}"><td>${esc(chipLabel(ss))}${isWeekly(ss) ? ' <span class="badge">週</span>' : ''}</td>` +
          `<td>${nf(c.events)}</td><td>${pct1(s.up)}</td><td class="${cls(s.ex)}">${pct(s.ex)}</td>` +
          `<td>${posYears(s)}</td><td>${tTag(s.t, s.ex)}</td></tr>`;
      }).join('') + '</tbody>';
    if(rankMore){
      rankMore.hidden = rows.length <= 12;
      rankMore.textContent = rankOpt.showAll ? '收合至前 12 組' : `顯示全部 ${nf(rows.length)} 組`;
    }
  }
  if(rankBar){
    rankBar.addEventListener('click', ev => {
      const hBtn = ev.target.closest('[data-rh]');
      if(hBtn){ rankOpt.h = +hBtn.dataset.rh; drawRank(); return; }
      const sBtn = ev.target.closest('[data-rside]');
      if(sBtn){ rankOpt.side = sBtn.dataset.rside; drawRank(); }
    });
  }
  if(rankMore){
    rankMore.addEventListener('click', () => { rankOpt.showAll = !rankOpt.showAll; drawRank(); });
  }
  const rankSort = th => {
    const rankTbl = document.getElementById('t-cond-rank');
    const wasInHead = rankTbl.querySelector('thead')?.contains(document.activeElement);
    const key = th.dataset.rsort;
    if(rankOpt.sort === key) rankOpt.dir = -rankOpt.dir;
    else { rankOpt.sort = key; rankOpt.dir = -1; }
    drawRank();
    if(wasInHead) rankTbl.querySelector(`th[data-rsort="${key}"] button`)?.focus({ preventScroll: true });
  };
  document.getElementById('t-cond-rank').addEventListener('click', ev => {
    const th = ev.target.closest('th[data-rsort]');
    if(th){ rankSort(th); return; }
    const tr = ev.target.closest('tr[data-id]'); if(!tr) return;
    inboundRecipe = null;
    st = statesOf(+tr.dataset.id);
    apply();
    document.getElementById('cond').scrollIntoView(scrollOpts({block:'start'}));
  });

  const drawNote = () => { document.getElementById('cond-note').textContent =
    `事件 = 條件「開始成立」的那一天（前一個交易日、或前一週集保不成立）。籌碼於收盤後公布，` +
    `次一交易日開盤進場、第 5 / 20 / 60 個交易日收盤計算報酬；開盤一字漲停買不到則略過，` +
    `到期日遇停牌或一字跌停則順延至恢復交易日結算（期間下市則以最後交易日結算）。` +
    `只納入 20 日均成交值 ≥ ${nf(D.rules.minTurnover / 1e8, 1)} 億元、股價 ≥ ${D.rules.minPrice} 元的上市櫃普通股（不含 ETF，含歷史已下市股）。` +
    `基準 = 同樣門檻下的所有股票、所有交易日（集保條件則為所有集保公布日）。` +
    (SZ >= 0 && D.rules.sizeTiers ? `市值規模依訊號日當天的市值排名（實際股價 × 經分割、減資與無償配股調整之集保股數，不含 ETF）：` +
      `前 ${D.rules.sizeTiers[0]} 大型、${D.rules.sizeTiers[0] + 1}–${D.rules.sizeTiers[1]} 中型、` +
      `${D.rules.sizeTiers[1] + 1}–${D.rules.sizeTiers[2]} 小型、其後微型；選定規模後，基準與超額都只比同規模的股票。` +
      `集保資料開始前的市值依第一筆集保股數扣除期間分割、減資與無償配股回推。` : '') +
    `超額 = 報酬減去同一天所有股票的平均報酬，可排除大盤漲跌；t 值以日曆時間組合計算（Newey-West），` +
    `這裡共有數百組條件，|t| ≥ 3 且與事件超額同向才算較可信。個股報酬右偏（少數大漲拉高平均），所以連基準的上漲機率都低於 50%、` +
    `中位數略負，請看與基準的差距。報酬為還原權息總報酬（已還原分割、減資與除權息）；` +
    `未計手續費與證交稅（一買一賣約 0.585%）。集保資料約自 ${T.weeklyBase ? fd(T.weeklyBase.span[0]).slice(0, 7) : '—'} 起，期間短，多空循環不完整。` +
    (range !== RANGES[0].key ? `目前只計 ${fd(T.span[0])} 之後的訊號（回測期間：${(RANGES.find(r => r.key === range) || {}).label}）。` : ''); };
  drawNote();

  window.addEventListener('hashchange', () => {
    const s = fromHash(), r = rangeFromHash() || RANGES[0].key, code = stockFromHash();
    const nextRecipe = parseBacktestBridgeHash(location.hash);
    if(nextRecipe) inboundRecipe = nextRecipe;
    else if(s) inboundRecipe = null;
    if(s) st = s;
    if(code !== stock.code) setStock(code);
    if(r !== range || rangeBusy) setRange(r);
    if(r === range && (s || nextRecipe)) apply();
  });
  window.addEventListener('resize', () => { if(chart) chart.resize(); });
  initTheme(document.getElementById('btn-theme'), () => { if(!document.getElementById('cond-body').hidden) render(); });
  staleNote(D.span[1]);

  // With the first view drawn, fetch the rest of its table: the next click on a
  // condition then answers at once.
  const warm = () => { if(T.tiers && !rangeBusy) loadTiers(T, tiersNeeded()).catch(() => {}); };
  if(document.readyState === 'complete') warm(); else window.addEventListener('load', warm);
  window.TWF.whenCharts(() => { if(shown) drawDist(...shown); });

  const r0 = rangeFromHash(), s0 = stockFromHash();
  if(r0 && r0 !== range) setRange(r0);
  if(s0) setStock(s0);
  else if(!rangeBusy) apply();
})();
