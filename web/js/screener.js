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

  const { has, nf, sgn, cls, fd, updatedAt, esc, segHandler, initTheme, staleNote, TIERS, capRanks } = window.TWF;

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
  const FLOW = new Set(['f1','f5','f20','t1','t5','t20','mf1','mf5']);
  const UNITS = {
    lots:  { of: v => v,                                                d: 0, tail: '' },
    amt:   { of: (v, r) => has(r.close) ? v * r.close / 1e5 : null,     d: 2, tail: '' },
    share: { of: (v, r) => r.totalLots ? v / r.totalLots * 100 : null,  d: 2, tail: '%' }
  };
  const UNIT_NAME = { lots: '張', amt: '億', share: '佔總發行量 %' };

  const UNIT_KEY = 'atlas-screener-unit';
  const state = { unit: 'lots', market: 'all', type: 'stock', size: 'all', minValue: 0.5, q: '',
                  preset: null, key: null, dir: -1, shown: 100, extras: new Set(), codes: null };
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
    ...(HAS_COL('punish') ? [{ id: 'no-punish', label: '排除處置', test: r => !has(r.punish) }] : [])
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
    { label: '集保（週）', cols: [
      { key: 'big400Pct', label: '大戶持股 %', fmt: v => nf(v, 2) },
      { key: 'big400Chg', label: '大戶週增減', fmt: v => sgn(v, 2), signed: true },
      { key: 'hChgPct', label: '股東人數 %', fmt: v => sgn(v, 2), signed: true } ] }
  ];
  const COLS = GROUPS.flatMap(g => g.cols.map((c, i) => ({ ...c, edge: i === 0 })));

  // ── Presets ───────────────────────────────────────────────
  // A preset is a sort plus the side of zero it is about: 外資連買 lists only
  // stocks foreign investors are buying, longest run first.
  const pos = k => r => r[k] > 0, neg = k => r => r[k] < 0;
  const PRESETS = [
    { group: '外資', items: [
      { id: 'f-buy',      label: '連買', key: 'fStreak', dir: -1, keep: pos('fStreak'), tie: 'f5' },
      { id: 'f-sell',     label: '連賣', key: 'fStreak', dir: 1,  keep: neg('fStreak'), tie: 'f5' },
      { id: 'f-buy-amt',  label: '買超金額', key: 'f1', dir: -1, keep: pos('f1'), unit: 'amt' },
      { id: 'f-sell-amt', label: '賣超金額', key: 'f1', dir: 1,  keep: neg('f1'), unit: 'amt' },
      { id: 'f5-buy',     label: '5 日買超', key: 'f5', dir: -1, keep: pos('f5') },
      { id: 'f5-sell',    label: '5 日賣超', key: 'f5', dir: 1,  keep: neg('f5') } ] },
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
    { group: '集保', items: [
      { id: 'big-up', label: '大戶增持', key: 'big400Chg', dir: -1, keep: pos('big400Chg') },
      { id: 'holders-down', label: '股東人數減少', key: 'hChgPct', dir: 1, keep: neg('hChgPct') } ] },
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
  // Wide screens show every group in aligned columns, 估值 and 量 sharing a cell
  // (two short ones). Narrower ones show one group at a time, picked from a row
  // of group tabs (.preset-tabs).
  const grpHtml = g =>
    `<div class="f preset-grp" data-group="${g.group}"><span>${g.group}</span><div class="seg" role="group" aria-label="${g.group}排行">` +
    g.items.map(p => `<button data-preset="${p.id}" aria-pressed="false">${p.label}</button>`).join('') +
    '</div></div>';
  const paired = PRESETS.filter(g => g.group === '估值' || g.group === '量');
  presetBox.innerHTML =
    '<div class="preset-tabs" role="group" aria-label="排行類別">' +
    PRESETS.map(g => `<button type="button" data-tab data-group="${g.group}">${g.group}</button>`).join('') + '</div>' +
    PRESETS.filter(g => !paired.includes(g)).map(grpHtml).join('') +
    `<div class="f-pair">${paired.map(grpHtml).join('')}</div>`;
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
  function renderExtraFilters(){
    const hasAny = state.extras.size > 0 || !!state.codes;
    xfilterBox.innerHTML =
      (state.codes ? `<button type="button" class="chip codes" data-clear-codes="1">限定名單 ${nf(state.codes.size)} 檔 ✕</button>` : '') +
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
      history.replaceState(null, '', state.preset ? '#' + state.preset : location.pathname + location.search);
      refilter();
      return;
    }
    if(e.target.closest('[data-xf-clear]')){
      state.extras.clear();
      state.codes = null;
      history.replaceState(null, '', state.preset ? '#' + state.preset : location.pathname + location.search);
      refilter();
    }
  });

  // A typed code or name is looked up across stocks and ETFs alike: the 類型
  // switch would otherwise hide 0050 behind its default of 股票. A match with
  // no value in the ranked column sorts last instead of dropping out.
  function visibleRows(){
    const p = state.preset ? PRESET[state.preset] : null;
    const q = query();
    const extras = [...state.extras].map(id => EXTRA_MAP[id]).filter(Boolean);
    const rows = ROWS.filter(r =>
      (!state.codes || state.codes.has(r.code)) &&
      (state.market === 'all' || (state.market === 'tpex') === !!r.otc) &&
      (state.size === 'all' || r.tier === state.size) &&
      (q || state.codes || state.type === 'all' || (state.type === 'etf') === r.etf) &&
      (!state.minValue || (has(r.value) && r.value >= state.minValue)) &&
      (!q || r.search.includes(q)) &&
      (!p || !p.keep || p.keep(r)) &&
      extras.every(f => f.test(r)) &&
      (q || state.codes || has(val(r, state.key))));
    const tie = p && p.tie;
    // Work each row's keys out once, not at every comparison
    return rows.map(r => ({ r, v: val(r, state.key), t: tie ? val(r, tie) : 0 }))
      .sort((a, b) =>
        (has(b.v) - has(a.v)) ||
        (a.v - b.v) * state.dir ||
        (a.t - b.t) * state.dir ||
        (a.r.code < b.r.code ? -1 : 1))
      .map(x => x.r);
  }

  // ── Render ────────────────────────────────────────────────
  const table = document.getElementById('t');
  const thead = table.querySelector('thead'), tbody = table.querySelector('tbody');
  const moreBtn = document.getElementById('btn-more');

  function renderHead(){
    const unit = UNIT_NAME[state.unit];
    thead.innerHTML =
      '<tr class="grp"><th class="stk" rowspan="2">股票</th>' +
      GROUPS.map(g => `<th colspan="${g.cols.length}">${g.label}${g.flow ? `（${unit}）` : ''}</th>`).join('') + '</tr><tr>' +
      COLS.map(c => `<th data-key="${c.key}" class="${c.edge ? 'edge' : ''}${c.key === state.key ? ' sorted' : ''}"` +
        (c.key === state.key ? ` aria-sort="${state.dir < 0 ? 'descending' : 'ascending'}"` : '') +
        `><button type="button">${c.label}</button></th>`).join('') + '</tr>';
  }

  function cell(r, c){
    const v = val(r, c.key);
    const k = !has(v) ? '' : c.css ? c.css(v) : c.signed ? cls(v) : '';
    return `<td class="${k}${c.edge ? ' edge' : ''}${c.key === state.key ? ' sorted' : ''}">${has(v) ? c.fmt(v, r) : '—'}</td>`;
  }

  function render(){
    renderExtraFilters();
    renderHead();
    const rows = visibleRows();
    const shown = rows.slice(0, state.shown);
    tbody.innerHTML = shown.length ? shown.map((r, i) => {
      const tags = [
        r.otc ? '<span class="tag">上櫃</span>' : '',
        has(r.punish) ? `<span class="tag tag-punish" title="${r.punishEnd ? '處置至 ' + esc(fd(r.punishEnd)) : '處置中或已公告'}">${esc('處置' + (Number(r.punish) > 0 ? ' ' + nf(Number(r.punish)) + '分' : ''))}</span>` : '',
        has(r.notice) ? `<span class="tag tag-notice" title="最新交易日列為注意股">${esc('注意' + (Number(r.notice) > 1 ? '×' + nf(Number(r.notice)) : ''))}</span>` : ''
      ].filter(Boolean).join('');
      return `<tr><td class="stk"><a href="stock.html#${encodeURIComponent(r.code)}">` +
        `<span class="rk">${i + 1}</span><span class="code">${esc(r.code)}</span><span class="nm">${esc(r.name)}</span>` +
        (tags ? `<span class="tags">${tags}</span>` : '') +
        '</a></td>' +
        COLS.map(c => cell(r, c)).join('') + '</tr>';
    }).join('')
      : `<tr class="empty"><td colspan="${COLS.length + 1}">${emptyNote()}</td></tr>`;
    document.getElementById('count').textContent =
      `符合 ${nf(rows.length)} 檔` + (rows.length > shown.length ? `，顯示前 ${nf(shown.length)} 檔` : '') +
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
    if(!hits.length) return '沒有符合條件的股票';
    // Name only what actually hides a match, not every filter that is on
    const p = state.preset && PRESET[state.preset];
    const hides = test => hits.some(r => !test(r));
    const why = [
      p && p.keep && hides(p.keep) && `「${groupOf(state.preset)}${p.label}」排行`,
      state.market !== 'all' && hides(r => (state.market === 'tpex') === !!r.otc) && '市場篩選',
      state.size !== 'all' && hides(r => r.tier === state.size) && '市值篩選',
      state.minValue && hides(r => has(r.value) && r.value >= state.minValue) && `成交值 ≥ ${state.minValue} 億`,
      state.codes && hides(r => state.codes.has(r.code)) && '限定名單',
      ...[...state.extras].map(id => EXTRA_MAP[id]).filter(f => f && hides(f.test)).map(f => `「${f.label}」`)
    ].filter(Boolean);
    return `<div class="empty-msg">「${esc(state.q.trim())}」有 ${nf(hits.length)} 檔，但被${why.join('、')}隱藏。` +
      '<button class="btn" type="button" id="btn-reveal">顯示所有符合的股票</button></div>';
  }
  // Leave the preset and the filters, keep the search and the sort column
  function revealMatches(){
    state.extras.clear();
    state.codes = null;
    Object.assign(state, { preset: null, market: 'all', size: 'all', minValue: 0, shown: PAGE });
    const press = (id, v) => document.querySelectorAll(`#${id} button`).forEach(b =>
      b.setAttribute('aria-pressed', String(b.dataset.v === v)));
    press('seg-market', 'all'); press('seg-size', 'all'); press('seg-value', '0');
    history.replaceState(null, '', location.pathname + location.search);
    render();
    revealSorted();
  }
  tbody.addEventListener('click', e => { if(e.target.closest('#btn-reveal')) revealMatches(); });

  // On a narrow screen the ranked column can sit off to the right of the
  // sticky stock column; bring it alongside so the ranking is what shows.
  // Start from its group's first column when the whole run up to it fits,
  // so the group heading (外資, 投信 …) is on screen too.
  function revealSorted(){
    const box = table.parentElement, th = thead.querySelector('th[aria-sort]');
    if(!th || box.scrollWidth <= box.clientWidth) return;
    const pinned = thead.querySelector('th.stk').offsetWidth;
    let first = th;
    while(!first.classList.contains('edge') && first.previousElementSibling) first = first.previousElementSibling;
    const room = box.clientWidth - pinned;
    const from = th.offsetLeft + th.offsetWidth - first.offsetLeft <= room ? first : th;
    const left = th.offsetLeft - box.scrollLeft, right = left + th.offsetWidth;
    if(left < pinned || right > box.clientWidth || from !== th) box.scrollLeft = Math.max(0, from.offsetLeft - pinned);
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
    const list = raw.split(',').map(s => s.trim().toUpperCase()).filter(Boolean);
    if(!list.length) return false;
    state.codes = new Set(list);
    Object.assign(state, { preset: null, key: 'chgPct', dir: -1, market: 'all', type: 'all', size: 'all', minValue: 0, shown: PAGE });
    const press = (id, v) => document.querySelectorAll(`#${id} button`).forEach(b =>
      b.setAttribute('aria-pressed', String(b.dataset.v === v)));
    press('seg-market', 'all'); press('seg-type', 'all'); press('seg-size', 'all'); press('seg-value', '0');
    render();
    return true;
  }
  function applyPreset(id, remember){
    const p = PRESET[id];
    Object.assign(state, { preset: id, key: p.key, dir: p.dir, shown: PAGE });
    if(p.unit) setUnit(p.unit, false);
    // The choice goes in the URL so a ranking can be bookmarked or shared.
    if(remember) history.replaceState(null, '', '#' + id);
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
    history.replaceState(null, '', location.pathname + location.search);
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
  segHandler('seg-value', v => { state.minValue = +v; }, refilter);
  document.getElementById('q').addEventListener('input', e => { state.q = e.target.value; refilter(); });
  moreBtn.addEventListener('click', () => { state.shown += PAGE; render(); });

  // Export all currently filtered and sorted rows to CSV (UTF-8 with BOM).
  document.getElementById('btn-csv').addEventListener('click', () => {
    const unit = UNIT_NAME[state.unit];
    const head = ['代號', '名稱', '市場', ...GROUPS.flatMap(g =>
      g.cols.map(c => `${g.label}-${c.label}${g.flow ? `(${unit})` : ''}`))];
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

  function applyHash(raw){
    if(raw.startsWith('codes=')) return applyCodes(raw.slice(6));
    if(PRESET[raw]){ applyPreset(raw, false); return true; }
    return false;
  }
  window.addEventListener('hashchange', () => {
    const h = location.hash.slice(1);
    if(h.startsWith('codes=')) applyCodes(h.slice(6));
    else if(PRESET[h] && h !== state.preset) applyPreset(h, false);
  });

  document.getElementById('meta').textContent =
    `${fd(D.date)} 收盤 · ${updatedAt(D.generatedAt)}`;
  document.getElementById('app').hidden = false;
  initTheme(document.getElementById('btn-theme'), () => {});
  staleNote(D.date);

  try {
    const saved = localStorage.getItem(UNIT_KEY);
    if(saved && UNITS[saved]) setUnit(saved, false);
  } catch {}

  const want = location.hash.slice(1);
  if(!applyHash(want)) applyPreset(DEFAULT_PRESET, false);
})();
