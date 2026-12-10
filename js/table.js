'use strict';

// ════════════════════════════════════════════════════════
// TABLE HELPERS — shared sorting + pagination state for the big tables.
// Each table has an id; state lives in _tbl[id]. A view registers its
// render function once; sort/page controls then just call it again.
// ════════════════════════════════════════════════════════
const _tbl = {};
const _tblRender = {};

function tblState(id, defaults) {
  return (_tbl[id] ||= Object.assign({ page: 1, pageSize: 50, sortKey: null, sortDir: 'desc' }, defaults || {}));
}
function tblRegister(id, renderFn, defaults) { _tblRender[id] = renderFn; return tblState(id, defaults); }

/** Click on a sortable header: same key toggles direction; new key starts at its natural direction. */
function tblSort(id, key, naturalDir = 'asc') {
  const st = tblState(id);
  if (st.sortKey === key) st.sortDir = st.sortDir === 'asc' ? 'desc' : 'asc';
  else { st.sortKey = key; st.sortDir = naturalDir; }
  st.page = 1;
  _tblRender[id]?.();
}
function tblGo(id, page) { tblState(id).page = Math.max(1, page); _tblRender[id]?.(); }
function tblSetSize(id, n) { const st = tblState(id); st.pageSize = Number(n) || 50; st.page = 1; _tblRender[id]?.(); }
function tblResetPage(id) { tblState(id).page = 1; }

/** Stable sort by a getter map { key: row => value }. Nulls always sort last. */
function tblSortRows(rows, id, getters) {
  const st = tblState(id);
  const g = getters[st.sortKey];
  if (!g) return rows;
  const dir = st.sortDir === 'asc' ? 1 : -1;
  return rows.map((r, i) => [r, i]).sort((A, B) => {
    const a = g(A[0]), b = g(B[0]);
    if (a == null && b == null) return A[1] - B[1];
    if (a == null) return 1;
    if (b == null) return -1;
    const c = typeof a === 'number' && typeof b === 'number' ? a - b : String(a).localeCompare(String(b));
    return c ? c * dir : A[1] - B[1];
  }).map(x => x[0]);
}

/** Slice rows for the current page. Returns { rows, page, pages, total, from, to }. */
function tblSlice(rows, id) {
  const st = tblState(id);
  const pages = Math.max(1, Math.ceil(rows.length / st.pageSize));
  if (st.page > pages) st.page = pages;
  const from = (st.page - 1) * st.pageSize;
  const slice = rows.slice(from, from + st.pageSize);
  return { rows: slice, page: st.page, pages, total: rows.length, from: rows.length ? from + 1 : 0, to: from + slice.length };
}

/** <thead> cells. cols: [{key, label, cls, sortable, natural}] */
function tblHead(id, cols) {
  const st = tblState(id);
  return '<tr>' + cols.map(c => {
    if (!c.sortable) return `<th class="${c.cls || ''}">${esc(c.label)}</th>`;
    const active = st.sortKey === c.key;
    const aria = active ? (st.sortDir === 'asc' ? 'ascending' : 'descending') : 'none';
    const arrow = active ? (st.sortDir === 'asc' ? '▲' : '▼') : '↕';
    return `<th class="${c.cls || ''} th-sort" aria-sort="${aria}"><button type="button" class="th-btn" onclick="tblSort('${id}','${c.key}','${c.natural || 'asc'}')">${esc(c.label)}<span class="th-arrow" aria-hidden="true">${arrow}</span></button></th>`;
  }).join('') + '</tr>';
}

/** Pager bar HTML (summary, page-size, prev/next). */
function tblPager(id, info, noun = 'rows') {
  const st = tblState(id);
  if (!info.total) return '';
  const sizes = [25, 50, 100, 250].map(n => `<option value="${n}" ${n === st.pageSize ? 'selected' : ''}>${n}</option>`).join('');
  return `<div class="pager" role="navigation" aria-label="Pagination">
    <span class="pager-info">${info.from.toLocaleString()}–${info.to.toLocaleString()} of ${info.total.toLocaleString()} ${noun}</span>
    <span class="pager-ctl">
      <label class="pager-size">Rows <select aria-label="Rows per page" onchange="tblSetSize('${id}', this.value)">${sizes}</select></label>
      <button type="button" class="btn btn-sm pager-btn" onclick="tblGo('${id}', 1)" ${info.page <= 1 ? 'disabled' : ''} aria-label="First page">«</button>
      <button type="button" class="btn btn-sm pager-btn" onclick="tblGo('${id}', ${info.page - 1})" ${info.page <= 1 ? 'disabled' : ''} aria-label="Previous page">‹</button>
      <span class="pager-page">Page ${info.page} / ${info.pages}</span>
      <button type="button" class="btn btn-sm pager-btn" onclick="tblGo('${id}', ${info.page + 1})" ${info.page >= info.pages ? 'disabled' : ''} aria-label="Next page">›</button>
      <button type="button" class="btn btn-sm pager-btn" onclick="tblGo('${id}', ${info.pages})" ${info.page >= info.pages ? 'disabled' : ''} aria-label="Last page">»</button>
    </span>
  </div>`;
}
