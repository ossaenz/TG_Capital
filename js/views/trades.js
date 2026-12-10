// ════════════════════════════════════════════════════════
// TRADE LOG — full transaction ledger: search, filter, sort, paginate, CSV export.
// ════════════════════════════════════════════════════════

const TRADE_TBL = 'tradesTable';
const TRADE_COLS = [
  { key: 'date',   label: 'Date',   sortable: true, natural: 'desc' },
  { key: 'action', label: 'Action', sortable: true },
  { key: 'symbol', label: 'Symbol', sortable: true },
  { key: 'inst',   label: 'Inst',   sortable: true },
  { key: 'type',   label: 'Type',   sortable: true },
  { key: 'qty',    label: 'Qty',    cls: 'r', sortable: true, natural: 'desc' },
  { key: 'price',  label: 'Price',  cls: 'r', sortable: true, natural: 'desc' },
  { key: 'fees',   label: 'Fees',   cls: 'r', sortable: true, natural: 'desc' },
  { key: 'amount', label: 'Amount', cls: 'r', sortable: true, natural: 'desc' },
  { label: 'Wash?' },
];
const TRADE_SORT = {
  date: t => t.date || t.rawDate || '', action: t => t.action || '', symbol: t => t.symbol || '',
  inst: t => t.instrument || '', type: t => t.optionType || '',
  qty: t => t.quantity, price: t => t.price, fees: t => t.fees || 0, amount: t => t.amount,
};

let _tradeWashIds = null;               // cached; cleared by invalidateTradeCaches() on every refreshAll()
function invalidateTradeCaches() { _tradeWashIds = null; }
function tradeWashIds() {
  if (!_tradeWashIds) _tradeWashIds = new Set(detectWashSales().flatMap(f => [f.lossTxn.id, f.repTxn.id]));
  return _tradeWashIds;
}

tblRegister(TRADE_TBL, () => renderTradeTable(), { sortKey: 'date', sortDir: 'desc', pageSize: 50 });

function applyTradeFilter() {
  const yr = document.getElementById('tradeYearSelect').value;
  const s  = document.getElementById('tradeDateStart').value;
  const e  = document.getElementById('tradeDateEnd').value;
  if (yr) { tradeDateStart = `${yr}-01-01`; tradeDateEnd = `${yr}-12-31`; }
  else    { tradeDateStart = s || null; tradeDateEnd = e || null; }
  updateTradeFilterLabel();
  tblResetPage(TRADE_TBL);
  renderTradeTable();
}

function resetTradeFilter() {
  tradeDateStart = null; tradeDateEnd = null;
  document.getElementById('tradeYearSelect').value = '';
  document.getElementById('tradeDateStart').value  = '';
  document.getElementById('tradeDateEnd').value    = '';
  document.getElementById('tradeSearch').value = '';
  document.getElementById('tradeActionFilter').value = '';
  updateTradeFilterLabel();
  tblResetPage(TRADE_TBL);
  renderTradeTable();
}

function updateTradeFilterLabel() {
  const el = document.getElementById('tradeFilterLabel');
  if (!el) return;
  el.textContent = (tradeDateStart || tradeDateEnd)
    ? `${tradeDateStart || '–'} to ${tradeDateEnd || '–'}`
    : '';
}

/** Filter helper shared by the table and the CSV export. */
function tradeLogRows() {
  const search = (document.getElementById('tradeSearch').value || '').trim().toLowerCase();
  const actionFilter = document.getElementById('tradeActionFilter').value;
  let txns = db.transactions;
  if (tradeDateStart || tradeDateEnd) {
    txns = txns.filter(t => {
      const d = t.date || t.rawDate || '';
      if (tradeDateStart && d < tradeDateStart) return false;
      if (tradeDateEnd   && d > tradeDateEnd)   return false;
      return true;
    });
  }
  if (search) txns = txns.filter(t => `${t.symbol} ${t.action} ${t.description || ''}`.toLowerCase().includes(search));
  if (actionFilter) txns = txns.filter(t => t.action === actionFilter);
  return tblSortRows(txns, TRADE_TBL, TRADE_SORT);
}

const onTradeSearch = debounce(() => { tblResetPage(TRADE_TBL); renderTradeTable(); }, 180);
function onTradeFilterChange() { tblResetPage(TRADE_TBL); renderTradeTable(); }

function renderTradeTable() {
  const table = document.getElementById(TRADE_TBL);
  if (!table) return;
  const rows = tradeLogRows();
  const info = tblSlice(rows, TRADE_TBL);
  const washIds = tradeWashIds();

  table.querySelector('thead').innerHTML = tblHead(TRADE_TBL, TRADE_COLS);
  const tbody = table.querySelector('tbody');
  const count = document.getElementById('tradeCount');
  if (count) count.textContent = db.transactions.length ? `${rows.length.toLocaleString()} of ${db.transactions.length.toLocaleString()}` : '';

  if (rows.length === 0) {
    tbody.innerHTML = db.transactions.length
      ? `<tr class="empty-row"><td colspan="10">No transactions match these filters. <button class="btn btn-sm" type="button" onclick="resetTradeFilter()">Clear filters</button></td></tr>`
      : `<tr class="empty-row"><td colspan="10">No transactions yet. <button class="btn btn-sm btn-primary" type="button" onclick="showView('import')">Import a Schwab file</button></td></tr>`;
    document.getElementById('tradePager').innerHTML = '';
    return;
  }
  tbody.innerHTML = info.rows.map(t => {
    const wash = washIds.has(t.id) ? '<span class="badge badge-wash">⚠ WASH?</span>' : '';
    const amtCls = t.amount && t.amount > 0 ? 'g' : t.amount && t.amount < 0 ? 'r' : 'n';
    return `<tr>
      <td>${esc(t.date || t.rawDate)}</td>
      <td style="color:var(--text1)">${esc(t.action)}</td>
      <td><span style="font-family:var(--mono);font-weight:700">${esc(t.symbol)}</span></td>
      <td>${instBadge(t.instrument, t.optionType)}</td>
      <td>${t.optionType ? (t.optionType === 'call' ? '<span class="badge badge-call">C</span>' : '<span class="badge badge-put">P</span>') : ''}</td>
      <td class="r">${t.quantity !== null ? t.quantity : '—'}</td>
      <td class="r">${t.price !== null ? '$' + t.price.toFixed(2) : '—'}</td>
      <td class="r">${t.fees ? '$' + t.fees.toFixed(2) : '—'}</td>
      <td class="r"><span class="pos ${amtCls}">${t.amount !== null ? fmt$(t.amount) : '—'}</span></td>
      <td>${wash}</td>
    </tr>`;
  }).join('');
  document.getElementById('tradePager').innerHTML = tblPager(TRADE_TBL, info, 'transactions');
}

/** Export the *filtered* ledger (all pages) as CSV. */
function exportTradeLogCSV() {
  const rows = tradeLogRows();
  if (!rows.length) { toast('Nothing to export — no rows match the filters.', 'warn'); return; }
  const csv = toCSV(
    ['Date', 'Action', 'Symbol', 'Description', 'Quantity', 'Price', 'Fees', 'Amount'],
    rows.map(t => [t.date || t.rawDate, t.action, t.symbol, t.description || '', t.quantity ?? '', t.price ?? '', t.fees || 0, t.amount ?? ''])
  );
  downloadText(`tgcapital-trade-log-${todayISO()}.csv`, csv, 'text/csv');
  toast(`Exported ${rows.length.toLocaleString()} transactions.`, 'ok');
}
