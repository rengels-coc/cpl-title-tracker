/* CPL Title Tracker - hybrid: static cache + Socrata live queries */
(() => {
  const PALETTE = [
    '#60a5fa', '#f472b6', '#34d399', '#fbbf24', '#a78bfa',
    '#f87171', '#22d3ee', '#fb923c', '#4ade80', '#e879f9',
  ];

  const SOCRATA_BASE = 'https://data.cambridgema.gov/resource/udzu-gad5.json';
  const SEARCH_DEBOUNCE_MS = 250;
  const REFINE_DEBOUNCE_MS = 300;
  const MAX_COMPARE = 10;
  const MAX_GROUP_TITLES = 100;

  const state = {
    months: [],           // ["2020-01", ...] from cache, authoritative month axis
    monthIdx: new Map(),  // "2020-01" -> index
    cache: [],            // [{t, mt, total, c:[...]}]
    cacheIndexLower: [],  // lowercased titles for cache search
    selected: new Map(),  // title -> {t, mt, total, c:[...], source, loading}
    chart: null,
    smooth: true,
    logScale: false,
  };

  const $ = (id) => document.getElementById(id);

  // ---------- data loading ----------
  async function loadCache() {
    const status = $('status');
    try {
      const res = await fetch('data/titles.json');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      state.months = data.months;
      state.months.forEach((m, i) => state.monthIdx.set(m, i));
      state.cache = data.titles;
      state.cacheIndexLower = data.titles.map(t => t.t.toLowerCase());
      status.innerHTML = `Cached top <b>${state.cache.length.toLocaleString()}</b> titles instantly · full ${'\u00A0'}catalog (266K+ titles) searched live via <a href="https://data.cambridgema.gov/d/udzu-gad5" target="_blank" rel="noopener">data.cambridgema.gov</a>.`;
      $('controls').hidden = false;
      $('chart-wrap').hidden = false;
      initChart();
      pickRandomDefaults();
    } catch (e) {
      status.innerHTML = `Failed to load <code>data/titles.json</code>: ${e.message}.`;
    }
  }

  function pickRandomDefaults() {
    const pool = Math.min(40, state.cache.length);
    const picks = new Set();
    while (picks.size < Math.min(3, pool)) {
      picks.add(Math.floor(Math.random() * pool));
    }
    state.selected.clear();
    for (const i of picks) {
      const t = state.cache[i];
      state.selected.set(t.t, { t: t.t, mt: t.mt, total: t.total, c: t.c, source: 'cache' });
    }
    redraw();
  }

  // ---------- search ----------
  function searchCache(q) {
    q = q.trim().toLowerCase();
    if (!q) return [];
    const results = [];
    for (let i = 0; i < state.cacheIndexLower.length; i++) {
      if (state.cacheIndexLower[i].includes(q)) {
        results.push(i);
        if (results.length >= 500) break;
      }
    }
    results.sort((a, b) => state.cache[b].total - state.cache[a].total);
    return results.slice(0, 10).map(i => ({ ...state.cache[i], source: 'cache' }));
  }

  async function searchSocrata(q, signal) {
    const qLower = q.trim().toLowerCase().replace(/'/g, "''");
    if (!qLower) return [];
    // Full-text-ish: contains(lower(title), q). SoQL has `contains` and `like`.
    const where = `contains(lower(title), '${qLower}')`;
    const url = new URL(SOCRATA_BASE);
    url.search = new URLSearchParams({
      $select: 'title, sum(checkouts) as total, max(materialtype) as mt',
      $where: where,
      $group: 'title',
      $order: 'total DESC',
      $limit: '20',
    }).toString();
    const res = await fetch(url, { signal });
    if (!res.ok) throw new Error(`Socrata HTTP ${res.status}`);
    const rows = await res.json();
    return rows.map(r => ({
      t: r.title,
      mt: r.mt || '',
      total: Number(r.total) || 0,
      source: 'socrata',
    }));
  }

  // Merge cache + socrata results, dedupe by title; cache entries win.
  function mergeResults(cacheRes, remoteRes) {
    const seen = new Set(cacheRes.map(r => r.t));
    const out = [...cacheRes];
    for (const r of remoteRes) {
      if (!seen.has(r.t)) { out.push(r); seen.add(r.t); }
    }
    return out;
  }

  // ---------- suggestions UI ----------
  const searchEl = $('search');
  const suggEl = $('suggestions');
  let activeSugg = -1;
  let lastResults = [];     // raw results from search (titles only)
  let lastRendered = [];    // what's actually in the DOM (incl. group row)
  let searchSeq = 0;
  let searchAbort = null;
  let searchDebounce = null;

  function renderSuggestions(results, remoteLoading, query) {
    lastResults = results;
    const q = (query || '').trim();
    // Group-all row (pinned on top) when the user typed something with multiple matches.
    const groupRow = (q.length >= 2 && results.length >= 2)
      ? [{ kind: 'group', query: q, approxCount: results.length, approxTotal: results.reduce((s, r) => s + r.total, 0) }]
      : [];
    const rendered = [...groupRow, ...results];
    lastRendered = rendered;

    const rows = rendered.map((r, i) => {
      const active = i === activeSugg ? ' active' : '';
      if (r.kind === 'group') {
        const more = r.approxCount >= 20 ? '20+' : String(r.approxCount);
        return `<div class="suggestion suggestion-group${active}" data-kind="group" data-query="${escapeAttr(r.query)}">
          <div><span class="badge badge-group">🧩 combine</span> Combine all matches for "<b>${escapeHtml(r.query)}</b>" into one series</div>
          <div class="meta">Sum checkouts across ${more} matching titles · loads live from data.cambridgema.gov</div>
        </div>`;
      }
      const badge = r.source === 'cache'
        ? '<span class="badge badge-cache" title="In local cache (instant)">★</span>'
        : '<span class="badge badge-remote" title="Live from data.cambridgema.gov">live</span>';
      return `<div class="suggestion${active}" data-kind="title" data-title="${escapeAttr(r.t)}" data-source="${r.source}">
        <div>${badge} ${escapeHtml(r.t)}</div>
        <div class="meta">${escapeHtml(r.mt || '—')} · ${r.total.toLocaleString()} total checkouts</div>
      </div>`;
    }).join('');
    const footer = remoteLoading ? `<div class="sugg-footer">Searching full catalog…</div>` : '';
    if (!rendered.length && !remoteLoading) { suggEl.classList.remove('open'); suggEl.innerHTML = ''; return; }
    suggEl.innerHTML = rows + footer;
    suggEl.classList.add('open');
  }

  function doSearch(q) {
    const seq = ++searchSeq;
    if (searchAbort) searchAbort.abort();
    const local = searchCache(q);
    if (!q.trim()) { renderSuggestions([], false, q); return; }
    renderSuggestions(local, true, q);
    searchAbort = new AbortController();
    searchSocrata(q, searchAbort.signal).then(remote => {
      if (seq !== searchSeq) return;
      renderSuggestions(mergeResults(local, remote), false, q);
    }).catch(err => {
      if (seq !== searchSeq) return;
      if (err.name === 'AbortError') return;
      renderSuggestions(local, false, q);
      console.warn('Socrata search failed', err);
    });
  }

  searchEl.addEventListener('input', () => {
    activeSugg = -1;
    clearTimeout(searchDebounce);
    const q = searchEl.value;
    renderSuggestions(searchCache(q), !!q.trim(), q);
    searchDebounce = setTimeout(() => doSearch(q), SEARCH_DEBOUNCE_MS);
  });
  searchEl.addEventListener('focus', () => {
    if (searchEl.value) doSearch(searchEl.value);
  });
  searchEl.addEventListener('keydown', (e) => {
    const n = lastRendered.length;
    if (e.key === 'ArrowDown' && n) { activeSugg = Math.min(n - 1, activeSugg + 1); renderSuggestions(lastResults, false, searchEl.value); e.preventDefault(); }
    else if (e.key === 'ArrowUp' && n) { activeSugg = Math.max(0, activeSugg - 1); renderSuggestions(lastResults, false, searchEl.value); e.preventDefault(); }
    else if (e.key === 'Enter' && n) {
      const pick = activeSugg >= 0 ? lastRendered[activeSugg] : lastRendered[0];
      if (pick) pickSuggestion(pick);
      searchEl.value = '';
      suggEl.classList.remove('open');
      activeSugg = -1;
      e.preventDefault();
    } else if (e.key === 'Escape') {
      suggEl.classList.remove('open');
    }
  });
  suggEl.addEventListener('mousedown', (e) => {
    const el = e.target.closest('.suggestion');
    if (!el) return;
    if (el.dataset.kind === 'group') {
      pickSuggestion({ kind: 'group', query: el.dataset.query });
    } else {
      const title = el.dataset.title;
      const result = lastResults.find(r => r.t === title);
      if (result) pickSuggestion(result);
    }
    searchEl.value = '';
    suggEl.classList.remove('open');
    searchEl.focus();
    e.preventDefault();
  });
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.search-wrap')) suggEl.classList.remove('open');
  });

  // ---------- selection ----------
  function pickSuggestion(r) {
    if (r.kind === 'group') { addGroup(r.query); return; }
    addResult(r);
  }

  function capacityGuard() {
    if (state.selected.size >= MAX_COMPARE) {
      const firstKey = state.selected.keys().next().value;
      state.selected.delete(firstKey);
    }
  }

  function addGroup(query) {
    const key = `group:${query.toLowerCase()}`;
    if (state.selected.has(key)) return;
    capacityGuard();
    state.selected.set(key, {
      kind: 'group',
      label: `All matching "${query}"`,
      query,
      titles: [],           // [{t, total, mt}] populated after fetch
      excluded: new Set(),  // titles user has unchecked
      c: null,
      loading: true,
      source: 'socrata',
    });
    redraw();
    loadGroupSeries(query).then(({ series, titles, total }) => {
      const entry = state.selected.get(key);
      if (!entry) return;
      entry.c = series;
      entry.titles = titles;
      entry.titleCount = titles.length;
      entry.total = total;
      entry.loading = false;
      redraw();
    }).catch(err => {
      console.warn('Group load failed', err);
      const entry = state.selected.get(key);
      if (!entry) return;
      entry.c = new Array(state.months.length).fill(0);
      entry.loading = false;
      entry.error = true;
      redraw();
    });
  }

  // Fetch series + full list of matching titles (up to MAX_GROUP_TITLES)
  async function loadGroupSeries(query, excluded) {
    const qEsc = query.toLowerCase().replace(/'/g, "''");
    const base = `contains(lower(title), '${qEsc}')`;
    const where = excluded && excluded.size
      ? `${base} AND title NOT IN (${[...excluded].map(t => "'" + t.replace(/'/g, "''") + "'").join(',')})`
      : base;

    const seriesUrl = new URL(SOCRATA_BASE);
    seriesUrl.search = new URLSearchParams({
      $select: 'checkoutyear, checkoutmonth, sum(checkouts) as c',
      $where: where,
      $group: 'checkoutyear, checkoutmonth',
      $order: 'checkoutyear, checkoutmonth',
      $limit: '10000',
    }).toString();

    const titlesUrl = new URL(SOCRATA_BASE);
    titlesUrl.search = new URLSearchParams({
      $select: 'title, sum(checkouts) as total, max(materialtype) as mt',
      $where: base, // always fetch the full candidate list (ignoring excluded) so the UI can show unchecked items
      $group: 'title',
      $order: 'total DESC',
      $limit: String(MAX_GROUP_TITLES),
    }).toString();

    const [sRes, tRes] = await Promise.all([fetch(seriesUrl), fetch(titlesUrl)]);
    if (!sRes.ok) throw new Error(`Socrata series HTTP ${sRes.status}`);
    const rows = await sRes.json();
    const series = new Array(state.months.length).fill(0);
    let total = 0;
    for (const row of rows) {
      const y = String(row.checkoutyear).padStart(4, '0');
      const m = String(row.checkoutmonth).padStart(2, '0');
      const idx = state.monthIdx.get(`${y}-${m}`);
      const v = Number(row.c) || 0;
      if (idx != null) series[idx] = v;
      total += v;
    }
    let titles = [];
    if (tRes.ok) {
      const tRows = await tRes.json();
      titles = tRows.map(r => ({ t: r.title, total: Number(r.total) || 0, mt: r.mt || '' }));
    }
    return { series, titles, total };
  }

  // Recompute a group's series after its excluded set changes.
  async function refreshGroupSeries(key) {
    const entry = state.selected.get(key);
    if (!entry || entry.kind !== 'group') return;
    entry.loading = true;
    renderChips();
    try {
      const { series, total } = await loadGroupSeries(entry.query, entry.excluded);
      const cur = state.selected.get(key);
      if (!cur) return;
      cur.c = series;
      cur.total = total;
      cur.loading = false;
      cur.error = false;
      redraw();
      if (editingGroupKey === key) renderRefinePanel();
    } catch (err) {
      console.warn('Group refresh failed', err);
      const cur = state.selected.get(key);
      if (cur) { cur.loading = false; cur.error = true; redraw(); }
    }
  }

  function addResult(r) {
    if (state.selected.has(r.t)) return;
    capacityGuard();
    if (r.source === 'cache' && Array.isArray(r.c)) {
      state.selected.set(r.t, { kind: 'title', t: r.t, mt: r.mt, total: r.total, c: r.c, source: 'cache' });
      redraw();
    } else {
      state.selected.set(r.t, { kind: 'title', t: r.t, mt: r.mt || '', total: r.total, c: null, source: 'socrata', loading: true });
      redraw();
      loadSeriesForTitle(r.t).then(series => {
        const entry = state.selected.get(r.t);
        if (!entry) return;
        entry.c = series;
        entry.loading = false;
        redraw();
      }).catch(err => {
        console.warn('Series load failed', err);
        const entry = state.selected.get(r.t);
        if (!entry) return;
        entry.c = new Array(state.months.length).fill(0);
        entry.loading = false;
        entry.error = true;
        redraw();
      });
    }
  }

  async function loadSeriesForTitle(title) {
    const esc = title.replace(/'/g, "''");
    const url = new URL(SOCRATA_BASE);
    url.search = new URLSearchParams({
      $select: 'checkoutyear, checkoutmonth, sum(checkouts) as c',
      $where: `title='${esc}'`,
      $group: 'checkoutyear, checkoutmonth',
      $order: 'checkoutyear, checkoutmonth',
      $limit: '10000',
    }).toString();
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Socrata HTTP ${res.status}`);
    const rows = await res.json();
    const series = new Array(state.months.length).fill(0);
    for (const row of rows) {
      const y = String(row.checkoutyear).padStart(4, '0');
      const m = String(row.checkoutmonth).padStart(2, '0');
      const idx = state.monthIdx.get(`${y}-${m}`);
      if (idx != null) series[idx] = Number(row.c) || 0;
    }
    return series;
  }

  function removeTitle(key) { state.selected.delete(key); redraw(); }

  // ---------- chips ----------
  function renderChips() {
    const chips = $('chips');
    let i = 0;
    const html = [];
    for (const [key, entry] of state.selected) {
      const color = PALETTE[i % PALETTE.length];
      const loading = entry.loading ? ' <span class="spinner"></span>' : '';
      const err = entry.error ? ' <span title="Failed to load">⚠️</span>' : '';
      let badge = '';
      let label;
      let chipClass = 'chip';
      if (entry.kind === 'group') {
        chipClass += ' chip-group';
        badge = '<span class="badge badge-group">🧩 group</span> ';
        const n = entry.titleCount ? ` (${entry.titleCount - (entry.excluded?.size || 0)}/${entry.titleCount} titles)` : '';
        label = `All “${entry.query}”${n}`;
      } else {
        if (entry.source === 'socrata') badge = '<span class="badge badge-remote">live</span> ';
        label = truncate(entry.t, 60);
      }
      const editBtn = entry.kind === 'group'
        ? `<button class="edit-btn" data-edit="${escapeAttr(key)}" title="Refine which titles are included">✎</button>`
        : '';
      html.push(`<span class="${chipClass}">
        <span class="swatch" style="background:${color}"></span>
        <span>${badge}${escapeHtml(label)}${loading}${err}</span>
        ${editBtn}
        <button data-key="${escapeAttr(key)}" title="Remove">×</button>
      </span>`);
      i++;
    }
    chips.innerHTML = html.join('');
    chips.querySelectorAll('button[data-key]').forEach(b => {
      b.addEventListener('click', () => { removeTitle(b.dataset.key); if (editingGroupKey === b.dataset.key) closeRefinePanel(); });
    });
    chips.querySelectorAll('button[data-edit]').forEach(b => {
      b.addEventListener('click', () => toggleRefinePanel(b.dataset.edit));
    });
  }

  // ---------- refine panel ----------
  let editingGroupKey = null;
  let refineDebounce = null;

  function toggleRefinePanel(key) {
    if (editingGroupKey === key) { closeRefinePanel(); return; }
    editingGroupKey = key;
    renderRefinePanel();
  }

  function closeRefinePanel() {
    editingGroupKey = null;
    const panel = $('refine-panel');
    panel.hidden = true;
    panel.innerHTML = '';
  }

  function renderRefinePanel() {
    const panel = $('refine-panel');
    if (!editingGroupKey) { panel.hidden = true; return; }
    const entry = state.selected.get(editingGroupKey);
    if (!entry || entry.kind !== 'group') { closeRefinePanel(); return; }

    const titles = entry.titles || [];
    const excluded = entry.excluded || new Set();
    const includedCount = titles.length - titles.filter(t => excluded.has(t.t)).length;

    const rows = titles.map(t => {
      const isExcluded = excluded.has(t.t);
      return `<label class="refine-item${isExcluded ? ' excluded' : ''}">
        <input type="checkbox" data-title="${escapeAttr(t.t)}" ${isExcluded ? '' : 'checked'} />
        <span class="title" title="${escapeAttr(t.t)}">${escapeHtml(t.t)}</span>
        <span class="count">${t.total.toLocaleString()}${t.mt ? ' · ' + escapeHtml(t.mt) : ''}</span>
      </label>`;
    }).join('');

    const truncNote = titles.length >= MAX_GROUP_TITLES
      ? `<div class="sugg-footer" style="border:none;padding:4px 0">Showing the top ${MAX_GROUP_TITLES} matches by checkouts.</div>`
      : '';

    panel.innerHTML = `
      <div class="header">
        <h3>Refine “${escapeHtml(entry.query)}” · <span style="color:var(--muted);font-weight:400">${includedCount} of ${titles.length} included</span></h3>
        <div class="actions">
          <button data-action="all">Check all</button>
          <button data-action="none">Uncheck all</button>
          <button data-action="close">Done</button>
        </div>
      </div>
      ${truncNote}
      <div class="refine-list">${rows || '<div class="sugg-footer">No matching titles to refine.</div>'}</div>
    `;
    panel.hidden = false;

    // Checkbox toggles
    panel.querySelectorAll('input[type=checkbox]').forEach(cb => {
      cb.addEventListener('change', () => {
        const t = cb.dataset.title;
        if (cb.checked) entry.excluded.delete(t); else entry.excluded.add(t);
        // Immediate visual update for the row
        cb.closest('.refine-item').classList.toggle('excluded', !cb.checked);
        // Debounced refetch so rapid checking doesn't spam Socrata
        clearTimeout(refineDebounce);
        refineDebounce = setTimeout(() => refreshGroupSeries(editingGroupKey), REFINE_DEBOUNCE_MS);
        // Live update the header count
        const includedNow = titles.length - entry.excluded.size;
        panel.querySelector('.header h3 span').textContent = `${includedNow} of ${titles.length} included`;
      });
    });

    panel.querySelectorAll('button[data-action]').forEach(b => {
      b.addEventListener('click', () => {
        if (b.dataset.action === 'close') { closeRefinePanel(); return; }
        if (b.dataset.action === 'all') entry.excluded.clear();
        else if (b.dataset.action === 'none') entry.excluded = new Set(titles.map(t => t.t));
        renderRefinePanel();
        clearTimeout(refineDebounce);
        refreshGroupSeries(editingGroupKey);
      });
    });
  }

  // ---------- chart ----------
  function rollingAvg(arr, w) {
    if (w <= 1) return arr.slice();
    const out = new Array(arr.length).fill(null);
    for (let i = 0; i < arr.length; i++) {
      const lo = Math.max(0, i - Math.floor(w / 2));
      const hi = Math.min(arr.length, lo + w);
      let s = 0, n = 0;
      for (let j = lo; j < hi; j++) { s += arr[j]; n++; }
      out[i] = n ? s / n : null;
    }
    return out;
  }

  function initChart() {
    const ctx = $('chart').getContext('2d');
    state.chart = new Chart(ctx, {
      type: 'line',
      data: { labels: state.months, datasets: [] },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: 'index', intersect: false },
        plugins: {
          legend: { display: false },
          tooltip: {
            callbacks: {
              label: (ctx) => `${ctx.dataset.label}: ${Math.round(ctx.parsed.y).toLocaleString()}`
            }
          }
        },
        scales: {
          x: { ticks: { color: '#9ca3af', maxRotation: 0, autoSkipPadding: 20 }, grid: { color: '#1f2937' } },
          y: { beginAtZero: true, ticks: { color: '#9ca3af' }, grid: { color: '#1f2937' } },
        }
      }
    });
  }

  function redraw() {
    renderChips();
    const datasets = [];
    let i = 0;
    for (const [key, entry] of state.selected) {
      if (!entry.c) { i++; continue; }
      const series = state.smooth ? rollingAvg(entry.c, 3) : entry.c.slice();
      const label = entry.kind === 'group'
        ? `All “${entry.query}”${entry.titleCount ? ` (${entry.titleCount})` : ''}`
        : truncate(entry.t, 80);
      datasets.push({
        label,
        data: series,
        borderColor: PALETTE[i % PALETTE.length],
        backgroundColor: PALETTE[i % PALETTE.length] + '22',
        borderWidth: entry.kind === 'group' ? 3 : 2,
        borderDash: entry.kind === 'group' ? [] : [],
        pointRadius: 0,
        pointHoverRadius: 4,
        tension: 0.25,
        fill: false,
      });
      i++;
    }
    state.chart.data.datasets = datasets;
    state.chart.options.scales.y.type = state.logScale ? 'logarithmic' : 'linear';
    state.chart.update();
    $('chart-title').textContent = state.selected.size
      ? `Monthly checkouts · ${state.selected.size} series`
      : 'Pick a title to begin';
  }

  // ---------- utils ----------
  function escapeHtml(s) { return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
  function escapeAttr(s) { return escapeHtml(s); }
  function truncate(s, n) { return s.length > n ? s.slice(0, n - 1) + '…' : s; }

  // ---------- controls ----------
  $('random-btn').addEventListener('click', pickRandomDefaults);
  $('clear-btn').addEventListener('click', () => { state.selected.clear(); closeRefinePanel(); redraw(); });
  $('smooth-toggle').addEventListener('change', (e) => { state.smooth = e.target.checked; redraw(); });
  $('logscale-toggle').addEventListener('change', (e) => { state.logScale = e.target.checked; redraw(); });

  loadCache();
})();
