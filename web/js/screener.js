/**
 * 籌碼排行 (screener.html): every stock's newest-session chips in one sortable
 * table, from the rows pipeline/screener.py writes (window.SCREENER).
 *
 * Plain script, no module system: the page opens straight from file://.
 */
(function(){
  "use strict";

  const D = window.SCREENER;
  if(!D || !Array.isArray(D.rows) || !D.rows.length){
    const e = document.getElementById('error');
    e.innerHTML = '<strong>找不到籌碼排行資料。</strong><br>請先執行 <code>python3 pipeline/fetch_stocks.py</code>' +
      '（或已有個股資料時執行 <code>python3 pipeline/screener.py</code>）產生 <code>data/screener.js</code>。';
    e.hidden = false;
    document.getElementById('meta').textContent = '';
    return;
  }

  const { has, nf, sgn, cls, fd, updatedAt, esc, segHandler, initTheme, staleNote, stockUrl, TIERS, capRanks,
          parseScreenerBridgeHash, screenerToBacktest } = window.TWF;
  const ARROW_R_SVG = '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 8h9M8.5 4l4 4-4 4"/></svg>';
  const ARROW_L_SVG = '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12.5 8h-9M7.5 4l-4 4 4 4"/></svg>';

  // Rows arrive as arrays under a shared header; name the fields once.
  const ROWS = D.rows.map(a => {
    const r = {};
    D.cols.forEach((c, i) => { r[c] = a[i]; });
    r.etf = /^00/.test(r.code);
    // 成交值 in 億: close × lots × 1000 ÷ 1e8
    r.value = has(r.close) && has(r.volume) ? r.close * r.volume / 1e5 : null;
    r.volRatio = has(r.volume) && r.avgVol20 ? r.volume / r.avgVol20 : null;
    r.search = (r.code + ' ' + r.name).toUpperCase();
    return r;
  });
  // Size tier by market-cap rank among the listed stocks (ETFs have none)
  const CAP_RANK = capRanks(ROWS);
  ROWS.forEach(r => { const c = CAP_RANK.get(r.code); r.capRank = c ? c.rank : null; r.tier = c ? c.tier.key : null; });

  // ── Units ─────────────────────────────────────────────────
  // Net buying is reported in lots, which says little across stocks of
  // different size and price. The flow columns can be read three ways.
  const FLOW = new Set(['f1','f5','f20','t1','t5','t20','mf1','mf5','dp1','dh1']);
  const UNITS = {
    lots:  { of: v => v,                                                d: 0, tail: '' },
    amt:   { of: (v, r) => has(r.close) ? v * r.close / 1e5 : null,     d: 2, tail: '' },
    share: { of: (v, r) => r.totalLots ? v / r.totalLots * 100 : null,  d: 2, tail: '%' }
  };
  const UNIT_NAME = { lots: '張', amt: '億', share: '佔總發行量 %' };

  const UNIT_KEY = 'atlas-screener-unit';
  const state = { unit: 'lots', market: 'all', type: 'stock', size: 'all', sector: 'all', minValue: 0.5, q: '',
                  preset: null, key: null, dir: -1, shown: 100, extras: new Set(), codes: null, recipe: null, watchlistCodes: null };
  let savedMinValue = null;
  const PAGE = 100;

  // Combinable quick filters layered on top of presets and basic filters.
  const HAS_COL = k => D.cols.includes(k);
  const HAS_VAL = HAS_COL('pe') || HAS_COL('pb') || HAS_COL('yield');
  const HAS_ALERT = HAS_COL('notice') || HAS_COL('punish');
  const EXTRA_FILTERS = [
    { id: 'f5-pos',   label: '外資 5 日買超', test: r => has(r.f5) && r.f5 > 0 },
    { id: 't5-pos',   label: '投信 5 日買超', test: r => has(r.t5) && r.t5 > 0 },
    { id: 'mf5-pos',  label: '主力 5 日買超', test: r => has(r.mf5) && r.mf5 > 0 },
    { id: 'm-down',   label: '融資 5 日減少', test: r => has(r.mChg5Pct) && r.mChg5Pct < 0 },
    { id: 'm-call',   label: '維持率 < 130%', test: r => has(r.mRatio) && r.mRatio < 130 },
    { id: 'big-up',   label: '大戶週增持',    test: r => has(r.big400Chg) && r.big400Chg > 0 },
    { id: 'above-ma', label: '站上 20MA',     test: r => has(r.ma20Pct) && r.ma20Pct > 0 },
    ...(HAS_COL('pe') ? [{ id: 'pe-15', label: 'PE < 15', test: r => has(r.pe) && r.pe > 0 && r.pe < 15 }] : []),
    ...(HAS_ALERT ? [{ id: 'alert-on', label: '注意／處置', test: r => has(r.notice) || has(r.punish) }] : []),
    ...(HAS_COL('punish') ? [{ id: 'no-punish', label: '排除處置', test: r => !has(r.punish) }] : []),
    ...(HAS_COL('warnDispose') ? [{ id: 'warn-dispose', label: '明日處置警戒', test: r => r.warnDispose === 1 }] : []),
    ...(HAS_COL('punishDaysLeft') ? [{ id: 'exit-soon', label: '即將出關', test: r => has(r.punishDaysLeft) && r.punishDaysLeft >= 0 && r.punishDaysLeft <= 3 && !r.hasNextPunish }] : []),
    ...(HAS_COL('fullDelivery') ? [{ id: 'full-delivery', label: '全額交割', test: r => r.fullDelivery === 1 }] : []),
    ...(HAS_COL('newHigh') ? [{ id: 'new-high20', label: '創20日高', test: r => has(r.newHigh) && r.newHigh >= 20 }] : []),
    ...(HAS_COL('dayTradePct') ? [{ id: 'dt-40', label: '當沖 > 40%', test: r => has(r.dayTradePct) && r.dayTradePct > 40 }] : []),
    ...(HAS_COL('shortMarginRatio') ? [{ id: 'sm-20', label: '券資比 > 20%', test: r => has(r.shortMarginRatio) && r.shortMarginRatio > 20 }] : [])
  ];
  const EXTRA_MAP = Object.fromEntries(EXTRA_FILTERS.map(f => [f.id, f]));

  // The number a column sorts and shows by, in the current unit.
  const val = (r, key) => {
    const v = r[key];
    if(!has(v)) return null;
    return FLOW.has(key) ? UNITS[state.unit].of(v, r) : v;
  };

  // ── Columns ───────────────────────────────────────────────
  const flow = (key, label) => ({ key, label, fmt: (v) => sgn(v, UNITS[state.unit].d) + UNITS[state.unit].tail, signed: true });
  const streak = (key) => ({ key, label: '連續', signed: true,
    fmt: v => v > 0 ? `連買 ${v}` : v < 0 ? `連賣 ${-v}` : '—' });
  const creditCols = [
    { key: 'sBal', label: '融券餘額', fmt: v => nf(v, 0) },
    { key: 'shortMarginRatio', label: '券資比 %', fmt: v => nf(v, 1) },
    { key: 'marginUtilPct', label: '資使用率 %', fmt: v => nf(v, 1) },
    { key: 'sblBal', label: '借券賣出', fmt: v => nf(v, 0) },
    { key: 'dayTradePct', label: '當沖比 %', fmt: v => nf(v, 1) }
  ].filter(c => HAS_COL(c.key));
  const dealerQfiiCols = [
    ...(HAS_COL('dp1') ? [flow('dp1', '自營自行')] : []),
    ...(HAS_COL('dh1') ? [flow('dh1', '自營避險')] : []),
    ...(HAS_COL('fHoldPct') ? [{ key: 'fHoldPct', label: '外資持股 %', fmt: v => nf(v, 2) }] : [])
  ];
  const momentumCols = [
    { key: 'ampPct', label: '振幅 %', fmt: v => nf(v, 2) },
    { key: 'turnoverRate', label: '週轉率 %', fmt: v => nf(v, 2) },
    { key: 'newHigh', label: '創高', fmt: v => v ? `${nf(v, 0)}日` : '—' },
    { key: 'sector', label: '產業別', fmt: v => esc(v), text: true }
  ].filter(c => HAS_COL(c.key));

  const GROUPS = [
    { label: '行情', cols: [
      { key: 'close', label: '收盤', fmt: v => nf(v, 2) },
      { key: 'chgPct', label: '漲跌 %', fmt: v => sgn(v, 2), signed: true },
      { key: 'ret5', label: '5 日 %', fmt: v => sgn(v, 1), signed: true },
      { key: 'value', label: '成交值（億）', fmt: v => nf(v, v < 10 ? 2 : 1) },
      { key: 'cap', label: '市值（億）', fmt: (v, r) => `<span title="${r.capRank ? '市值第 ' + r.capRank + ' 名' : ''}">${nf(v, v < 100 ? 1 : 0)}</span>` },
      { key: 'volRatio', label: '量比', fmt: v => nf(v, 2) } ] },
    ...(HAS_VAL ? [{ label: '估值', cols: [
      { key: 'pe', label: '本益比', fmt: v => nf(v, 1) },
      { key: 'pb', label: '淨值比', fmt: v => nf(v, 2) },
      { key: 'yield', label: '殖利率 %', fmt: v => nf(v, 2) }
    ].filter(c => HAS_COL(c.key)) }] : []),
    { label: '外資', flow: true, cols: [ flow('f1', '今日'), flow('f5', '5 日'), flow('f20', '20 日'), streak('fStreak') ] },
    { label: '投信', flow: true, cols: [ flow('t1', '今日'), flow('t5', '5 日'), flow('t20', '20 日'), streak('tStreak') ] },
    { label: '主力', flow: true, cols: [ flow('mf1', '今日'), flow('mf5', '5 日') ] },
    { label: '融資', cols: [
      { key: 'mChg5Pct', label: '5 日 %', fmt: v => sgn(v, 1), signed: true },
      { key: 'mRatio', label: '維持率 %', fmt: v => nf(v, 1), css: v => v < 130 ? 'neg' : '' } ] },
    ...(creditCols.length ? [{ label: '信用細項', cols: creditCols }] : []),
    ...(dealerQfiiCols.length ? [{ label: '自營與外資', cols: dealerQfiiCols }] : []),
    { label: '集保（週）', cols: [
      { key: 'big400Pct', label: '大戶持股 %', fmt: v => nf(v, 2) },
      { key: 'big400Chg', label: '大戶週增減', fmt: v => sgn(v, 2), signed: true },
      { key: 'hChgPct', label: '股東人數 %', fmt: v => sgn(v, 2), signed: true } ] },
    ...(momentumCols.length ? [{ label: '動能與產業', cols: momentumCols }] : [])
  ];
  const COLS = GROUPS.flatMap(g => g.cols.map((c, i) => ({ ...c, edge: i === 0 })));

  // ── Presets ───────────────────────────────────────────────
  // A preset is a sort plus the side of zero it is about: 外資連買 lists only
  // stocks foreign investors are buying, longest run first.
  const pos = k => r => r[k] > 0, neg = k => r => r[k] < 0;
  const creditPresetItems = [
    { id: 'short-ratio', label: '高券資比', key: 'shortMarginRatio', dir: -1, keep: pos('shortMarginRatio') },
    { id: 'margin-util', label: '高融資使用率', key: 'marginUtilPct', dir: -1, keep: pos('marginUtilPct') },
    { id: 'sbl-sell',    label: '借券賣出', key: 'sblBal', dir: -1, keep: pos('sblBal') },
    { id: 'day-trade',   label: '高當沖', key: 'dayTradePct', dir: -1, keep: pos('dayTradePct') }
  ].filter(p => HAS_COL(p.key));
  const momentumPresetItems = HAS_COL('turnoverRate') || HAS_COL('ampPct') ? [
    { id: 'gain', label: '強勢漲幅', key: 'chgPct', dir: -1, keep: pos('chgPct') },
    ...(HAS_COL('turnoverRate') ? [{ id: 'turnover', label: '高週轉率', key: 'turnoverRate', dir: -1, keep: pos('turnoverRate') }] : [])
  ] : [];
  const alertPresetItems = [
    ...(HAS_COL('warnDispose') ? [{ id: 'warn-dispose', label: '明日再注意即處置', key: 'chgPct', dir: -1, keep: r => r.warnDispose === 1, minValue: 0 }] : []),
    ...(HAS_COL('punishDaysLeft') ? [{ id: 'exit-soon', label: '即將出關', key: 'punishDaysLeft', dir: 1, keep: r => has(r.punishDaysLeft) && r.punishDaysLeft >= 0 && r.punishDaysLeft <= 3 && !r.hasNextPunish, minValue: 0 }] : []),
    ...(HAS_COL('fullDelivery') ? [{ id: 'full-delivery', label: '全額交割', key: 'chgPct', dir: -1, keep: r => r.fullDelivery === 1, minValue: 0 }] : [])
  ];
  const PRESETS = [
    { group: '外資', items: [
      { id: 'f-buy',      label: '連買', key: 'fStreak', dir: -1, keep: pos('fStreak'), tie: 'f5' },
      { id: 'f-sell',     label: '連賣', key: 'fStreak', dir: 1,  keep: neg('fStreak'), tie: 'f5' },
      { id: 'f-buy-amt',  label: '買超金額', key: 'f1', dir: -1, keep: pos('f1'), unit: 'amt' },
      { id: 'f-sell-amt', label: '賣超金額', key: 'f1', dir: 1,  keep: neg('f1'), unit: 'amt' },
      { id: 'f5-buy',     label: '5 日買超', key: 'f5', dir: -1, keep: pos('f5') },
      { id: 'f5-sell',    label: '5 日賣超', key: 'f5', dir: 1,  keep: neg('f5') },
      ...(HAS_COL('fHoldPct') ? [{ id: 'f-hold', label: '外資持股高', key: 'fHoldPct', dir: -1, keep: pos('fHoldPct') }] : []) ] },
    { group: '投信', items: [
      { id: 't-buy',      label: '連買', key: 'tStreak', dir: -1, keep: pos('tStreak'), tie: 't5' },
      { id: 't-sell',     label: '連賣', key: 'tStreak', dir: 1,  keep: neg('tStreak'), tie: 't5' },
      { id: 't-buy-amt',  label: '買超金額', key: 't1', dir: -1, keep: pos('t1'), unit: 'amt' },
      { id: 't-sell-amt', label: '賣超金額', key: 't1', dir: 1,  keep: neg('t1'), unit: 'amt' },
      { id: 't5-buy',     label: '5 日買超', key: 't5', dir: -1, keep: pos('t5') },
      { id: 't5-sell',    label: '5 日賣超', key: 't5', dir: 1,  keep: neg('t5') } ] },
    { group: '主力', items: [
      { id: 'mf-buy-amt',  label: '買超金額', key: 'mf1', dir: -1, keep: pos('mf1'), unit: 'amt' },
      { id: 'mf-sell-amt', label: '賣超金額', key: 'mf1', dir: 1,  keep: neg('mf1'), unit: 'amt' },
      { id: 'mf-buy',      label: '5 日買超', key: 'mf5', dir: -1, keep: pos('mf5') },
      { id: 'mf-sell',     label: '5 日賣超', key: 'mf5', dir: 1,  keep: neg('mf5') } ] },
    { group: '融資', items: [
      { id: 'm-up', label: '增加', key: 'mChg5Pct', dir: -1, keep: pos('mChg5Pct') },
      { id: 'm-down', label: '減少', key: 'mChg5Pct', dir: 1, keep: neg('mChg5Pct') },
      { id: 'm-ratio', label: '維持率低', key: 'mRatio', dir: 1 } ] },
    ...(creditPresetItems.length ? [{ group: '信用', items: creditPresetItems }] : []),
    { group: '集保', items: [
      { id: 'big-up', label: '大戶增持', key: 'big400Chg', dir: -1, keep: pos('big400Chg') },
      { id: 'holders-down', label: '股東人數減少', key: 'hChgPct', dir: 1, keep: neg('hChgPct') } ] },
    ...(momentumPresetItems.length ? [{ group: '動能', items: momentumPresetItems }] : []),
    ...(alertPresetItems.length ? [{ group: '預警', items: alertPresetItems }] : []),
    ...(HAS_COL('pe') || HAS_COL('yield') ? [{ group: '估值', items: [
      { id: 'pe-low', label: '低本益比', key: 'pe', dir: 1, keep: pos('pe') },
      { id: 'yield-high', label: '高殖利率', key: 'yield', dir: -1, keep: pos('yield') }
    ].filter(p => HAS_COL(p.key)) }] : []),
    { group: '量', items: [
      { id: 'vol', label: '爆量', key: 'volRatio', dir: -1 } ] }
  ];
  const PRESET = Object.fromEntries(PRESETS.flatMap(g => g.items.map(p => [p.id, p])));
  const DEFAULT_PRESET = 'f-buy';

  const presetBox = document.getElementById('presets');
  // Category tab strip (.preset-tabs) paired with only the active category's
  // preset buttons (.preset-grp.on) on every viewport width.
  const grpHtml = g =>
    `<div class="f preset-grp" data-group="${g.group}"><span>${g.group}</span><div class="seg" role="group" aria-label="${g.group}排行">` +
    g.items.map(p => `<button data-preset="${p.id}" aria-pressed="false">${p.label}</button>`).join('') +
    '</div></div>';
  presetBox.innerHTML =
    '<div class="preset-tabs" role="group" aria-label="排行類別">' +
    PRESETS.map(g => `<button type="button" data-tab data-group="${g.group}">${g.group}</button>`).join('') + '</div>' +
    PRESETS.map(grpHtml).join('');
  const groupOf = id => PRESETS.find(g => g.items.some(p => p.id === id)).group;
  let shownGroup = null;
  function showGroup(name){
    shownGroup = name;
    presetBox.querySelectorAll('[data-group]').forEach(el => {
      const on = el.dataset.group === name;
      el.classList.toggle('on', on);
      if('tab' in el.dataset) el.setAttribute('aria-pressed', String(on));
    });
  }

  // ── Filter + sort ─────────────────────────────────────────
  const query = () => state.q.trim().toUpperCase();
  const xfilterBox = document.getElementById('xfilters');
  const recipeBar = document.getElementById('recipe-bar');
  const bridgeLink = document.getElementById('bt-bridge-link');
  function renderExtraFilters(){
    const showCodesChip = !!state.codes && !state.recipe;
    const hasAny = state.extras.size > 0 || showCodesChip || state.sector !== 'all';
    xfilterBox.innerHTML =
      (showCodesChip ? `<button type="button" class="chip codes" data-clear-codes="1">限定名單 ${nf(state.codes.size)} 檔 ✕</button>` : '') +
      EXTRA_FILTERS.map(f =>
        `<button type="button" class="chip" data-xf="${f.id}" aria-pressed="${state.extras.has(f.id)}">${f.label}</button>`).join('') +
      (hasAny ? '<button type="button" class="chip ghost" data-xf-clear="1">清除進階</button>' : '');
  }
  xfilterBox.addEventListener('click', e => {
    const xf = e.target.closest('[data-xf]');
    if(xf){
      const id = xf.dataset.xf;
      if(state.extras.has(id)) state.extras.delete(id); else state.extras.add(id);
      refilter();
      return;
    }
    if(e.target.closest('[data-clear-codes]')){
      state.codes = null;
      state.recipe = null;
      history.replaceState(null, '', state.preset ? '#' + state.preset : location.pathname + location.search);
      refilter();
      return;
    }
    if(e.target.closest('[data-xf-clear]')){
      state.extras.clear();
      if(!state.recipe) state.codes = null;
      state.sector = 'all';
      const secEl = document.getElementById('f-sector');
      if(secEl) secEl.value = 'all';
      if(!state.recipe){
        history.replaceState(null, '', state.preset ? '#' + state.preset : location.pathname + location.search);
      }
      refilter();
    }
  });
  function clearRecipe(){
    state.codes = null;
    state.recipe = null;
    state.extras.clear();
    savedMinValue = null;
    Object.assign(state, { market: 'all', type: 'stock', size: 'all', sector: 'all', minValue: 0.5, shown: PAGE });
    const secEl = document.getElementById('f-sector');
    if(secEl) secEl.value = 'all';
    const press = (id, v) => document.querySelectorAll(`#${id} button`).forEach(b =>
      b.setAttribute('aria-pressed', String(b.dataset.v === v)));
    press('seg-market', 'all'); press('seg-type', 'stock'); press('seg-size', 'all'); press('seg-value', '0.5');
    history.replaceState(null, '', location.pathname + location.search);
    applyPreset(DEFAULT_PRESET, false);
    (document.querySelector('#presets button[data-preset][aria-pressed="true"]') || document.getElementById('q'))?.focus({ preventScroll: true });
  }
  if(recipeBar){
    recipeBar.addEventListener('click', e => {
      if(e.target.closest('[data-clear-recipe]')) clearRecipe();
    });
  }

  // A typed code or name is looked up across stocks and ETFs alike: the 類型
  // switch would otherwise hide 0050 behind its default of 股票. A match with
  // no value in the ranked column sorts last instead of dropping out.
  function visibleRows(){
    const p = state.preset ? PRESET[state.preset] : null;
    const q = query();
    const extras = [...state.extras].map(id => EXTRA_MAP[id]).filter(Boolean);
    const rows = ROWS.filter(r =>
      (!state.codes || state.codes.has(r.code)) &&
      (!state.watchlistCodes || state.watchlistCodes.has(r.code)) &&
      (state.market === 'all' || (state.market === 'tpex') === !!r.otc) &&
      (state.size === 'all' || r.tier === state.size) &&
      (!state.sector || state.sector === 'all' || r.sector === state.sector) &&
      (q || state.codes || state.watchlistCodes || state.type === 'all' || (state.type === 'etf') === r.etf) &&
      (!state.minValue || (has(r.value) && r.value >= state.minValue)) &&
      (!q || r.search.includes(q)) &&
      (!p || !p.keep || p.keep(r)) &&
      extras.every(f => f.test(r)) &&
      (q || state.codes || state.watchlistCodes || has(val(r, state.key))));
    const tie = p && p.tie;
    // Work each row's keys out once, not at every comparison
    return rows.map(r => ({ r, v: val(r, state.key), t: tie ? val(r, tie) : 0 }))
      .sort((a, b) =>
        (has(b.v) - has(a.v)) ||
        (typeof a.v === 'string' && typeof b.v === 'string'
          ? a.v.localeCompare(b.v, 'zh-Hant') * state.dir
          : (a.v - b.v) * state.dir) ||
        (a.t - b.t) * state.dir ||
        (a.r.code < b.r.code ? -1 : 1))
      .map(x => x.r);
  }

  // ── Render ────────────────────────────────────────────────
  const table = document.getElementById('t');
  const thead = table.querySelector('thead'), tbody = table.querySelector('tbody');
  const moreBtn = document.getElementById('btn-more');
  const mFilterBtn = document.getElementById('btn-screener-filters');
  const mFilterBadge = document.getElementById('screener-filter-badge');
  const mFilterPanel = document.getElementById('screener-filters-panel');
  const mXfiltersRow = document.getElementById('screener-xfilters-row');
  const xfToggleBtn = document.getElementById('btn-xfilters-toggle');
  const xfBadge = document.getElementById('xfilters-badge');

  function setDesktopXfiltersOpen(open){
    if(!xfToggleBtn || !mXfiltersRow) return;
    xfToggleBtn.setAttribute('aria-expanded', String(open));
    mXfiltersRow.classList.toggle('d-open', open);
  }
  if(xfToggleBtn && mXfiltersRow){
    xfToggleBtn.addEventListener('click', () => {
      setDesktopXfiltersOpen(xfToggleBtn.getAttribute('aria-expanded') !== 'true');
    });
    mXfiltersRow.addEventListener('keydown', e => {
      if(e.key === 'Escape' && mXfiltersRow.classList.contains('d-open')){
        e.preventDefault();
        setDesktopXfiltersOpen(false);
        xfToggleBtn.focus({ preventScroll: true });
      }
    });
  }

  if(mFilterBtn && mFilterPanel){
    mFilterBtn.addEventListener('click', () => {
      const open = mFilterBtn.getAttribute('aria-expanded') !== 'true';
      mFilterBtn.setAttribute('aria-expanded', String(open));
      mFilterPanel.classList.toggle('m-open', open);
      if(mXfiltersRow) mXfiltersRow.classList.toggle('m-open', open);
    });
  }

  function updateFilterBadges(){
    const xfActive = state.extras.size + (state.codes && !state.recipe ? 1 : 0);
    if(xfToggleBtn && xfBadge){
      xfBadge.textContent = String(xfActive);
      xfBadge.hidden = xfActive === 0;
      xfToggleBtn.classList.toggle('has-active', xfActive > 0);
    }
    if(!mFilterBtn || !mFilterBadge) return;
    const active =
      (state.market !== 'all' ? 1 : 0) +
      (state.type !== 'stock' ? 1 : 0) +
      (state.size !== 'all' ? 1 : 0) +
      (savedMinValue === null && state.minValue !== 0.5 ? 1 : 0) +
      (state.sector !== 'all' ? 1 : 0) +
      xfActive;
    mFilterBadge.textContent = String(active);
    mFilterBadge.hidden = active === 0;
    mFilterBtn.classList.toggle('has-active', active > 0);
  }

  function renderHead(){
    const unit = UNIT_NAME[state.unit];
    thead.innerHTML =
      '<tr class="grp"><th class="stk" rowspan="2">股票</th>' +
      GROUPS.map(g => `<th colspan="${g.cols.length}">${g.label}${g.flow ? `（${unit}）` : ''}</th>`).join('') + '</tr><tr>' +
      COLS.map(c => `<th data-key="${c.key}" class="${c.edge ? 'edge' : ''}${c.key === state.key ? ' sorted' : ''}"` +
        (c.key === state.key ? ` aria-sort="${state.dir < 0 ? 'descending' : 'ascending'}"` : '') +
        `><button type="button">${c.label}${c.key === 'dp1' || c.key === 'dh1' ? `(${unit})` : ''}</button></th>`).join('') + '</tr>';
  }

  function cell(r, c){
    const v = val(r, c.key);
    const k = !has(v) ? '' : c.css ? c.css(v) : c.signed ? cls(v) : '';
    return `<td class="${k}${c.edge ? ' edge' : ''}${c.key === state.key ? ' sorted' : ''}${c.text ? ' txt' : ''}">${has(v) ? c.fmt(v, r) : '—'}</td>`;
  }

  function renderRecipeBar(filteredCount){
    if(!recipeBar) return;
    if(!state.recipe || !state.codes){
      recipeBar.hidden = true;
      recipeBar.innerHTML = '';
      return;
    }
    const tierObj = state.size !== 'all' ? TIERS.find(t => t.key === state.size) : null;
    const parts = [
      `「${esc(state.recipe.label || '回測條件')}」`,
      state.recipe.onlyNew ? '僅新符合' : '',
      tierObj ? esc(tierObj.label) : ''
    ].filter(Boolean);
    const backHref = 'backtest.html' + (state.recipe.c ? '#c=' + encodeURIComponent(state.recipe.c) : '');
    recipeBar.innerHTML =
      '<span class="recipe-tag">來自全市場回測</span>' +
      `<span class="recipe-label">${parts.join(' · ')}</span>` +
      `<span class="recipe-note num">原 ${nf(state.recipe.totalCodes)} 檔，目前篩選後 ${nf(filteredCount)} 檔</span>` +
      '<span class="recipe-actions">' +
        `<a class="recipe-link" href="${backHref}">${ARROW_L_SVG}<span>返回回測</span></a>` +
        '<button type="button" class="recipe-clear" data-clear-recipe="1">清除條件配方</button>' +
      '</span>';
    recipeBar.hidden = false;
  }

  function renderBridgeLink(){
    if(!bridgeLink) return;
    if(state.recipe || typeof screenerToBacktest !== 'function'){
      bridgeLink.hidden = true;
      bridgeLink.removeAttribute('href');
      return;
    }
    const m = screenerToBacktest({
      preset: state.preset,
      extras: state.extras,
      size: state.size,
      type: state.type,
      backHash: state.preset || ''
    });
    if(!m){
      bridgeLink.hidden = true;
      bridgeLink.removeAttribute('href');
      return;
    }
    bridgeLink.href = 'backtest.html#' + m.hash;
    bridgeLink.title = '前往全市場回測檢視此條件組合的 5/20/60 日歷史勝率與超額報酬（依回測標準門檻計算）';
    bridgeLink.innerHTML = `<span>查看「${esc(m.label)}」歷史回測</span>${ARROW_R_SVG}`;
    bridgeLink.hidden = false;
  }

  function render(){
    renderExtraFilters();
    updateFilterBadges();
    renderHead();
    const rows = visibleRows();
    renderRecipeBar(rows.length);
    renderBridgeLink();
    const shown = rows.slice(0, state.shown);
    tbody.innerHTML = shown.length ? shown.map((r, i) => {
      const noticeTxt = has(r.notice) ? '注意' + (Number(r.notice) > 1 ? '×' + nf(Number(r.notice)) : '') : '';
      const punishTip = (r.punishEnd ? '處置至 ' + esc(fd(r.punishEnd)) : '處置中或已公告') + (noticeTxt ? ' · ' + esc(noticeTxt) : '');
      const warnLabel = '處置警戒' + (r.disposeTriggers ? '·' + r.disposeTriggers : '');
      const warnTip = '明日再注意即處置' + (r.disposeTriggers ? '：' + esc(r.disposeTriggers) : '') + (noticeTxt ? ' · ' + esc(noticeTxt) : '');
      const tags = [
        r.otc ? '<span class="tag">上櫃</span>' : '',
        r.fullDelivery === 1 ? '<span class="tag tag-fd" title="變更交易方法／全額交割">全額交割</span>' : '',
        has(r.punish) ? `<span class="tag tag-punish" title="${punishTip}">${esc('處置' + (Number(r.punish) > 0 ? ' ' + nf(Number(r.punish)) + '分' : ''))}</span>` : '',
        r.hasNextPunish
          ? '<span class="tag tag-punish" title="已公告接續處置">接續處置</span>'
          : (has(r.punishDaysLeft) && r.punishDaysLeft >= 0 && r.punishDaysLeft <= 3
            ? `<span class="tag tag-exit" title="處置即將出關">${r.punishDaysLeft === 0 ? '明日出關' : `倒數${nf(r.punishDaysLeft)}日`}</span>` : ''),
        r.warnDispose === 1 ? `<span class="tag tag-warn" title="${warnTip}">${esc(warnLabel)}</span>` : '',
        has(r.notice) && !has(r.punish) && r.warnDispose !== 1
          ? `<span class="tag tag-notice" title="最新交易日列為注意股">${esc(noticeTxt)}</span>` : ''
      ].filter(Boolean).join('');
      return `<tr><td class="stk"><a href="${stockUrl(r.code)}">` +
        `<span class="rk">${i + 1}</span><span class="code">${esc(r.code)}</span><span class="nm">${esc(r.name)}</span>` +
        (tags ? `<span class="tags">${tags}</span>` : '') +
        '</a></td>' +
        COLS.map(c => cell(r, c)).join('') + '</tr>';
    }).join('')
      : `<tr class="empty"><td colspan="${COLS.length + 1}">${emptyNote()}</td></tr>`;
    document.getElementById('count').textContent =
      `符合 ${nf(rows.length)} 檔` + (rows.length > shown.length ? `，顯示前 ${nf(shown.length)} 檔` : '') +
      (state.watchlistCodes ? ' · 自選篩選中' : '') +
      (query() && state.type !== 'all' ? ' · 搜尋含股票與 ETF' : '');
    moreBtn.hidden = rows.length <= shown.length;
    presetBox.querySelectorAll('button[data-preset]').forEach(b =>
      b.setAttribute('aria-pressed', String(b.dataset.preset === state.preset)));
    if(state.preset) showGroup(groupOf(state.preset));
    else if(!shownGroup) showGroup(PRESETS[0].group);
  }

  // An empty table says why when the search did find something: the ranking
  // (外資連買 lists only stocks 外資 is buying) or a filter hid it.
  function emptyNote(){
    const q = query();
    const hits = q ? ROWS.filter(r => r.search.includes(q)) : [];
    if(!hits.length){
      if(q) return '沒有符合條件的股票';
      const actions = [];
      if(state.watchlistCodes) actions.push('<button class="btn btn-sm" type="button" id="btn-clear-wl">清除自選篩選</button>');
      if(state.preset || state.extras.size > 0 || state.codes || state.sector !== 'all' ||
         state.market !== 'all' || state.size !== 'all' || state.type !== 'stock' || state.minValue > 0){
        actions.push('<button class="btn btn-sm" type="button" id="btn-reset-filters">重設條件</button>');
      }
      return actions.length
        ? `<div class="empty-msg">目前篩選條件下沒有符合的股票。${actions.join('')}</div>`
        : '沒有符合條件的股票';
    }
    // Name only what actually hides a match, not every filter that is on
    const p = state.preset && PRESET[state.preset];
    const hides = test => hits.some(r => !test(r));
    const why = [
      p && p.keep && hides(p.keep) && `「${groupOf(state.preset)}${p.label}」排行`,
      state.market !== 'all' && hides(r => (state.market === 'tpex') === !!r.otc) && '市場篩選',
      state.size !== 'all' && hides(r => r.tier === state.size) && '市值篩選',
      state.sector !== 'all' && hides(r => r.sector === state.sector) && '產業篩選',
      state.minValue && hides(r => has(r.value) && r.value >= state.minValue) && `成交值 ≥ ${state.minValue} 億`,
      state.codes && hides(r => state.codes.has(r.code)) && '限定名單',
      state.watchlistCodes && hides(r => state.watchlistCodes.has(r.code)) && '自選篩選',
      ...[...state.extras].map(id => EXTRA_MAP[id]).filter(f => f && hides(f.test)).map(f => `「${f.label}」`)
    ].filter(Boolean);
    return `<div class="empty-msg">「${esc(state.q.trim())}」有 ${nf(hits.length)} 檔，但被${why.join('、')}隱藏。` +
      '<button class="btn" type="button" id="btn-reveal">顯示所有符合的股票</button></div>';
  }
  function clearWatchlistFilter(){
    if(window.TWFWatchlist && typeof window.TWFWatchlist.setFilter === 'function'){
      window.TWFWatchlist.setFilter(null);
    }
    state.watchlistCodes = null;
  }
  // Leave the preset and the filters, keep the search and the sort column
  function revealMatches(){
    state.extras.clear();
    state.codes = null;
    state.recipe = null;
    savedMinValue = null;
    if(state.watchlistCodes) clearWatchlistFilter();
    Object.assign(state, { preset: null, market: 'all', size: 'all', sector: 'all', minValue: 0, shown: PAGE });
    const secEl = document.getElementById('f-sector');
    if(secEl) secEl.value = 'all';
    const press = (id, v) => document.querySelectorAll(`#${id} button`).forEach(b =>
      b.setAttribute('aria-pressed', String(b.dataset.v === v)));
    press('seg-market', 'all'); press('seg-size', 'all'); press('seg-value', '0');
    history.replaceState(null, '', location.pathname + location.search);
    render();
    revealSorted();
  }
  function resetAllFilters(){
    state.type = 'stock';
    document.querySelectorAll('#seg-type button').forEach(b =>
      b.setAttribute('aria-pressed', String(b.dataset.v === 'stock')));
    revealMatches();
  }
  tbody.addEventListener('click', e => {
    if(e.target.closest('#btn-reveal')) return revealMatches();
    if(e.target.closest('#btn-clear-wl')){ clearWatchlistFilter(); refilter(); return; }
    if(e.target.closest('#btn-reset-filters')) return resetAllFilters();
  });

  // On a narrow screen the ranked column can sit off to the right of the
  // sticky stock column; bring it alongside so the ranking is what shows.
  // Measure the pinned sticky column width and keep a 12px buffer so the
  // sorted column's left edge never tucks behind td.stk.
  function revealSorted(){
    const box = table.parentElement, th = thead.querySelector('th[aria-sort]');
    if(!th || box.scrollWidth <= box.clientWidth) return;
    const stk = thead.querySelector('th.stk');
    const tdStk = tbody.querySelector('td.stk');
    const stkW = stk ? (stk.getBoundingClientRect().width || stk.offsetWidth) : 0;
    const tdStkW = tdStk ? (tdStk.getBoundingClientRect().width || tdStk.offsetWidth) : 0;
    const pinW = Math.ceil(Math.max(stkW, tdStkW));
    const pad = 12;
    const safeLeft = pinW + pad;
    const boxRect = box.getBoundingClientRect();
    const boxLeft = boxRect.left + (box.clientLeft || 0);
    const colLeft = el => {
      const r = el.getBoundingClientRect();
      return (r.width || r.left || boxRect.width || boxRect.left)
        ? (r.left - boxLeft + box.scrollLeft)
        : el.offsetLeft;
    };
    const colWidth = el => {
      const r = el.getBoundingClientRect();
      return r.width || el.offsetWidth;
    };
    let first = th;
    while(!first.classList.contains('edge') && first.previousElementSibling) first = first.previousElementSibling;
    const room = Math.max(0, box.clientWidth - safeLeft);
    const thL = colLeft(th), thW = colWidth(th);
    const firstL = colLeft(first);
    const from = (thL + thW - firstL <= room) ? first : th;
    const fromL = from === first ? firstL : thL;
    const visLeft = thL - box.scrollLeft, visRight = visLeft + thW;
    if(visLeft < safeLeft || visRight > box.clientWidth){
      let target = Math.max(0, Math.floor(fromL - safeLeft));
      if(thL + thW - target > box.clientWidth) target = Math.max(0, Math.floor(thL - safeLeft));
      box.scrollLeft = target;
    }
  }

  // ── Wiring ────────────────────────────────────────────────
  function setUnit(u, persist){
    if(!UNITS[u]) return;
    state.unit = u;
    document.querySelectorAll('#seg-unit button').forEach(b =>
      b.setAttribute('aria-pressed', String(b.dataset.v === u)));
    if(persist){ try { localStorage.setItem(UNIT_KEY, u); } catch {} }
  }
  function applyCodes(raw){
    const parsed = typeof parseScreenerBridgeHash === 'function'
      ? parseScreenerBridgeHash(raw.startsWith('codes=') ? raw : 'codes=' + raw)
      : null;
    const list = parsed ? parsed.codes : raw.split(',').map(s => s.trim().toUpperCase()).filter(Boolean);
    if(!list.length) return false;
    state.codes = new Set(list);
    savedMinValue = null;
    const isBt = !!(parsed && parsed.from === 'bt');
    const nextSize = isBt ? (parsed.size || 'all') : 'all';
    const nextType = isBt ? 'stock' : 'all';
    state.recipe = isBt
      ? { from: 'bt', c: parsed.c, label: parsed.label, size: nextSize, onlyNew: parsed.onlyNew, totalCodes: list.length }
      : null;
    if(isBt) state.extras.clear();
    Object.assign(state, { preset: null, key: 'chgPct', dir: -1, market: 'all', type: nextType, size: nextSize, sector: 'all', minValue: 0, shown: PAGE });
    const secEl = document.getElementById('f-sector');
    if(secEl) secEl.value = 'all';
    const press = (id, v) => document.querySelectorAll(`#${id} button`).forEach(b =>
      b.setAttribute('aria-pressed', String(b.dataset.v === v)));
    press('seg-market', 'all'); press('seg-type', nextType); press('seg-size', nextSize); press('seg-value', '0');
    setDesktopXfiltersOpen(!isBt);
    render();
    return true;
  }
  function applyPreset(id, remember){
    const p = PRESET[id];
    Object.assign(state, { preset: id, key: p.key, dir: p.dir, shown: PAGE });
    if(p.unit) setUnit(p.unit, false);
    if(p.minValue !== undefined){
      if(savedMinValue === null) savedMinValue = state.minValue;
      state.minValue = p.minValue;
      document.querySelectorAll('#seg-value button').forEach(b =>
        b.setAttribute('aria-pressed', String(+b.dataset.v === p.minValue)));
    } else if(savedMinValue !== null){
      state.minValue = savedMinValue;
      savedMinValue = null;
      document.querySelectorAll('#seg-value button').forEach(b =>
        b.setAttribute('aria-pressed', String(+b.dataset.v === state.minValue)));
    }
    // The choice goes in the URL so a ranking can be bookmarked or shared.
    if(remember && !state.recipe) history.replaceState(null, '', '#' + id);
    render();
    revealSorted();
  }
  presetBox.addEventListener('click', e => {
    const b = e.target.closest('button[data-preset]');
    if(b) return applyPreset(b.dataset.preset, true);
    const tab = e.target.closest('button[data-tab]');
    if(tab) showGroup(tab.dataset.group);
  });

  // A header click sorts by that column over every stock: it leaves the
  // preset (and its buy-side / sell-side restriction) behind.
  function sortBy(key){
    const wasInHead = thead.contains(document.activeElement);
    if(state.key === key && !state.preset) state.dir = -state.dir;
    else Object.assign(state, { key, dir: -1 });
    state.preset = null; state.shown = PAGE;
    if(!state.recipe) history.replaceState(null, '', location.pathname + location.search);
    render();
    revealSorted();
    if(wasInHead) thead.querySelector(`th[data-key="${key}"] button`)?.focus({ preventScroll: true });
  }
  thead.addEventListener('click', e => {
    const th = e.target.closest('th[data-key]');
    if(th) sortBy(th.dataset.key);
  });

  const refilter = () => { state.shown = PAGE; render(); };
  segHandler('seg-unit', v => { setUnit(v, true); }, render);
  segHandler('seg-market', v => { state.market = v; }, refilter);
  segHandler('seg-type', v => { state.type = v; }, refilter);
  document.getElementById('seg-size').innerHTML = '<button data-v="all" aria-pressed="true">全部</button>' +
    TIERS.map(t => `<button data-v="${t.key}" aria-pressed="false" title="市值排名${t.range}">${t.short}</button>`).join('');
  segHandler('seg-size', v => { state.size = v; }, refilter);
  segHandler('seg-value', v => { savedMinValue = null; state.minValue = +v; }, refilter);
  const sectorWrap = document.getElementById('f-sector-wrap');
  const sectorSel = document.getElementById('f-sector');
  if(sectorWrap && sectorSel && HAS_COL('sector')){
    const sectors = [...new Set(ROWS.map(r => r.sector).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'zh-Hant'));
    if(sectors.length){
      sectorSel.innerHTML = '<option value="all">全部產業</option>' +
        sectors.map(s => `<option value="${esc(s)}">${esc(s)}</option>`).join('');
      sectorWrap.hidden = false;
      sectorSel.addEventListener('change', e => { state.sector = e.target.value; refilter(); });
    }
  }
  const wlBar = document.getElementById('wl-bar');
  if(wlBar && window.TWFWatchlist && typeof window.TWFWatchlist.mountFilterBar === 'function'){
    window.TWFWatchlist.mountFilterBar(wlBar, {
      onChange(codesSet) {
        state.watchlistCodes = codesSet;
        refilter();
      }
    });
  }
  document.getElementById('q').addEventListener('input', e => { state.q = e.target.value; refilter(); });
  moreBtn.addEventListener('click', () => { state.shown += PAGE; render(); });

  // Export all currently filtered and sorted rows to CSV (UTF-8 with BOM).
  document.getElementById('btn-csv').addEventListener('click', () => {
    const unit = UNIT_NAME[state.unit];
    const head = ['代號', '名稱', '市場', ...GROUPS.flatMap(g =>
      g.cols.map(c => `${g.label}-${c.label}${(g.flow || FLOW.has(c.key)) ? `(${unit})` : ''}`))];
    const csvEsc = v => !has(v) ? '' : (/[",\n]/.test(String(v)) ? '"' + String(v).replace(/"/g, '""') + '"' : String(v));
    const body = visibleRows().map(r => [
      r.code, r.name, r.otc ? '上櫃' : '上市',
      ...COLS.map(c => {
        const v = val(r, c.key);
        return has(v) ? (typeof v === 'number' ? +v.toFixed(4) : v) : '';
      })
    ].map(csvEsc).join(','));
    const blob = new Blob(['\ufeff' + [head.join(','), ...body].join('\n')], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    const url = URL.createObjectURL(blob);
    a.href = url;
    a.download = `tw-stock-screener-${D.date}${state.preset ? '-' + state.preset : ''}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  });

  function applySector(raw){
    let name;
    try { name = decodeURIComponent(raw).trim(); } catch { name = raw.trim(); }
    if(!name || !sectorSel) return false;
    const exists = [...sectorSel.options].some(o => o.value === name);
    if(!exists) return false;
    state.sector = name;
    sectorSel.value = name;
    state.preset = null;
    state.codes = null;
    state.recipe = null;
    state.key = 'chgPct'; state.dir = -1;
    state.minValue = 0; state.shown = PAGE;
    document.querySelectorAll('#seg-value button').forEach(b =>
      b.setAttribute('aria-pressed', String(b.dataset.v === '0')));
    document.querySelectorAll('#presets [data-preset]').forEach(b => b.setAttribute('aria-pressed', 'false'));
    render();
    return true;
  }

  function applyHash(raw){
    if(raw.startsWith('codes=')) return applyCodes(raw);
    if(raw.startsWith('sector=')) return applySector(raw.slice(7));
    if(PRESET[raw]){ applyPreset(raw, false); return true; }
    return false;
  }
  window.addEventListener('hashchange', () => {
    const h = location.hash.slice(1);
    if(h.startsWith('codes=')) applyCodes(h);
    else if(h.startsWith('sector=')) applySector(h.slice(7));
    else if(PRESET[h] && h !== state.preset) applyPreset(h, false);
  });

  document.getElementById('meta').textContent =
    `${fd(D.date)} 收盤 · ${updatedAt(D.generatedAt)}`;
  const datesEl = document.getElementById('data-dates');
  if(datesEl){
    const tail = D.generatedAt ? `（${updatedAt(D.generatedAt)}）` : '';
    datesEl.innerHTML = D.date ? `<strong>目前資料抓取日</strong>：籌碼排行 ${fd(D.date)}${tail}` : '';
    datesEl.hidden = !D.date;
  }
  document.getElementById('app').hidden = false;
  initTheme(document.getElementById('btn-theme'), () => {});
  staleNote(D.date);

  try {
    const saved = localStorage.getItem(UNIT_KEY);
    if(saved && UNITS[saved]) setUnit(saved, false);
  } catch {}

  const want = location.hash.slice(1);
  if(!applyHash(want)) applyPreset(DEFAULT_PRESET, false);
  if(document.fonts && document.fonts.ready){
    document.fonts.ready.then(() => { if(table.parentElement.scrollLeft > 0) revealSorted(); });
  }
})();
