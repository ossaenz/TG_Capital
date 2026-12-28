tblRegister('auditTable', () => renderAudit(), { pageSize: 100 });

function renderAudit() {
  _renderUnmatchedCloses();
  _renderCorporateEvents();

  const batchFilter = document.getElementById('auditBatchFilter').value;
  const search = (document.getElementById('auditSearch').value || '').toLowerCase();
  const dateStart = document.getElementById('auditDateStart').value;
  const dateEnd = document.getElementById('auditDateEnd').value;

  let txns = db.transactions;

  if (batchFilter) {
    txns = txns.filter(t => t.batchId === batchFilter);
  }
  if (dateStart || dateEnd) {
    txns = txns.filter(t => {
      const d = t.date || t.rawDate || '';
      if (dateStart && d < dateStart) return false;
      if (dateEnd && d > dateEnd) return false;
      return true;
    });
  }
  if (search) {
    txns = txns.filter(t => (t.symbol + ' ' + t.action + ' ' + (t.description||'')).toLowerCase().includes(search));
  }

  if (auditSortBy) {
    txns = [...txns].sort((a, b) => {
      let valA, valB;
      switch (auditSortBy) {
        case 'date':
          valA = a.date || a.rawDate || '';
          valB = b.date || b.rawDate || '';
          return auditSortAsc ? valA.localeCompare(valB) : valB.localeCompare(valA);
        case 'action':
          valA = (a.action || '').toLowerCase();
          valB = (b.action || '').toLowerCase();
          return auditSortAsc ? valA.localeCompare(valB) : valB.localeCompare(valA);
        case 'symbol':
          valA = (a.symbol || '').toLowerCase();
          valB = (b.symbol || '').toLowerCase();
          return auditSortAsc ? valA.localeCompare(valB) : valB.localeCompare(valA);
        case 'qty':
          valA = a.quantity || 0;
          valB = b.quantity || 0;
          return auditSortAsc ? valA - valB : valB - valA;
        case 'price':
          valA = a.price || 0;
          valB = b.price || 0;
          return auditSortAsc ? valA - valB : valB - valA;
        case 'fees':
          valA = a.fees || 0;
          valB = b.fees || 0;
          return auditSortAsc ? valA - valB : valB - valA;
        case 'amount':
          valA = a.amount || 0;
          valB = b.amount || 0;
          return auditSortAsc ? valA - valB : valB - valA;
        case 'batch':
          valA = (a.batchId || '').toLowerCase();
          valB = (b.batchId || '').toLowerCase();
          return auditSortAsc ? valA.localeCompare(valB) : valB.localeCompare(valA);
        default:
          return 0;
      }
    });
  }

  const deleteBtn = document.getElementById('auditDeleteBtn');
  if (deleteBtn) {
    deleteBtn.style.display = batchFilter ? 'block' : 'none';
  }

  document.getElementById('auditCount').textContent = txns.length + ' records' + (batchFilter ? ` in batch` : '');
  const tbody = document.querySelector('#auditTable tbody');
  const info = tblSlice(txns, 'auditTable');
  document.getElementById('auditPager').innerHTML = tblPager('auditTable', info, 'records');
  if (txns.length === 0) {
    tbody.innerHTML = '<tr class="empty-row"><td colspan="9">No records.</td></tr>';
    return;
  }
  tbody.innerHTML = info.rows.map((t, i) => `<tr>
    <td style="color:var(--text2);font-family:var(--mono)">${info.from + i}</td>
    <td>${t.date || t.rawDate}</td>
    <td style="color:var(--text1)">${esc(t.action)}</td>
    <td><span style="font-family:var(--mono)">${esc(t.symbol)}</span></td>
    <td class="r">${t.quantity !== null ? t.quantity : '—'}</td>
    <td class="r">${t.price !== null ? '$' + t.price.toFixed(2) : '—'}</td>
    <td class="r">${t.fees ? '$' + t.fees.toFixed(2) : '—'}</td>
    <td class="r">${t.amount !== null ? fmt$(t.amount) : '—'}</td>
    <td style="color:var(--text2);font-size:11px">${t.batchId || '—'}</td>
  </tr>`).join('');
}

function sortAudit(field) {
  if (auditSortBy === field) {
    auditSortAsc = !auditSortAsc;
  } else {
    auditSortBy = field;
    auditSortAsc = true;
  }
  renderAudit();
}

function populateAuditBatches() {
  const select = document.getElementById('auditBatchFilter');
  if (!select) return;
  const currentValue = select.value;
  select.innerHTML = '<option value="">All Batches</option>';
  db.importBatches.forEach(b => {
    const batchLabel = `${b.fileName || b.id} (${new Date(b.importedAt).toLocaleDateString()})`;
    const opt = document.createElement('option');
    opt.value = b.id;
    opt.textContent = batchLabel;
    select.appendChild(opt);
  });
  select.value = currentValue;

  const deleteBtn = document.getElementById('auditDeleteBtn');
  if (deleteBtn) {
    deleteBtn.style.display = currentValue ? 'block' : 'none';
  }
}

function deleteSelectedBatch() {
  const batchId = document.getElementById('auditBatchFilter').value;
  if (!batchId) {
    toast('Select a batch to delete.', 'warn');
    return;
  }

  const batch = db.importBatches.find(b => b.id === batchId);
  if (!batch) return;

  const fileName = batch.fileName || batch.id;
  const count = db.transactions.filter(t => t.batchId === batchId).length;
  if (!confirm(`Delete ${count} transactions from batch "${fileName}"?\n\nA snapshot is saved in this browser first (Version History).`)) {
    return;
  }

  saveLocalBackup();
  db.transactions = db.transactions.filter(t => t.batchId !== batchId);
  db.importBatches = db.importBatches.filter(b => b.id !== batchId);

  saveDB(db, { replace: true });

  document.getElementById('auditBatchFilter').value = '';
  document.getElementById('auditSearch').value = '';
  document.getElementById('auditDateStart').value = '';
  document.getElementById('auditDateEnd').value = '';
  auditSortBy = null;
  auditSortAsc = true;
  refreshAll();
  toast(`Deleted ${count} transactions.`, 'ok');
}


function _renderUnmatchedCloses() {
  const card = document.getElementById('unmatchedCard');
  const tbody = document.querySelector('#unmatchedTable tbody');
  if (!card || !tbody) return;

  const { unmatchedCloses } = buildPositions();
  if (!unmatchedCloses || unmatchedCloses.length === 0) {
    card.style.display = 'none';
    return;
  }
  card.style.display = '';

  // Follow the same batch / date / search filters as the ledger below.
  const batchFilter = document.getElementById('auditBatchFilter').value;
  const search = (document.getElementById('auditSearch').value || '').toLowerCase();
  const dateStart = document.getElementById('auditDateStart').value;
  const dateEnd = document.getElementById('auditDateEnd').value;

  const rows = unmatchedCloses.filter(u => {
    if (batchFilter && u.txn?.batchId !== batchFilter) return false;
    const d = u.date || '';
    if (dateStart && d < dateStart) return false;
    if (dateEnd && d > dateEnd) return false;
    if (search && !(u.symbol + ' ' + u.action + ' ' + (u.txn?.description || '')).toLowerCase().includes(search)) return false;
    return true;
  }).sort((a, b) => (a.date || '').localeCompare(b.date || ''));

  document.getElementById('unmatchedCount').textContent = rows.length === unmatchedCloses.length
    ? `${unmatchedCloses.length} excluded`
    : `${rows.length} of ${unmatchedCloses.length} excluded`;

  if (rows.length === 0) {
    tbody.innerHTML = '<tr class="empty-row"><td colspan="7">No unmatched closes match the current filters.</td></tr>';
    return;
  }

  window._unmatchedRows = rows;
  tbody.innerHTML = rows.map((u, i) => `<tr>
      <td>${u.date || '—'}</td>
      <td style="font-family:var(--mono);">${esc(u.symbol) || '—'}</td>
      <td>${esc(u.underlying) || '—'}</td>
      <td>${esc(u.action) || '—'}</td>
      <td class="r">${u.qty || 0}</td>
      <td class="r">${u.amount != null ? '$' + u.amount.toFixed(2) : '—'}</td>
      <td style="color:var(--text2);font-size:11px;">${esc(u.reason)}</td>
      <td><button class="btn btn-sm" onclick="prefillOpening(${i})">+ Opening</button></td>
    </tr>`).join('');
}

// Click "+ Opening" on an unmatched row → prefill the form with the missing open leg.
function prefillOpening(i) {
  const u = window._unmatchedRows[i];
  const isStock = u.instrument !== 'option' && u.action === 'Sell';
  document.getElementById('opAction').value = isStock ? 'Buy' : (u.action === 'Sell to Close' ? 'Buy to Open' : 'Sell to Open');
  document.getElementById('opSymbol').value = u.symbol || '';
  document.getElementById('opQty').value = u.qty || '';
  document.getElementById('opPrice').value = '';
  document.getElementById('opDate').value = '';
  document.getElementById('opMsg').textContent = u.instrument === 'option' && !parseOptionSymbol(u.symbol)
    ? 'Enter the full option symbol, e.g. SPY 04/09/2026 640.00 C' : '';
  const f = document.getElementById('openingForm');
  f.scrollIntoView({ behavior: 'smooth', block: 'center' });
  document.getElementById('opPrice').focus();
}

// Build a Schwab-shaped row and push it through the normal normalizer so the engine sees a regular open leg.
function saveOpeningPosition(e) {
  e.preventDefault();
  const action = document.getElementById('opAction').value;
  const symbol = document.getElementById('opSymbol').value.trim().toUpperCase();
  const qty = parseFloat(document.getElementById('opQty').value);
  const price = parseFloat(document.getElementById('opPrice').value);
  const dateISO = document.getElementById('opDate').value;
  const fees = parseFloat(document.getElementById('opFees').value) || 0;
  const msg = document.getElementById('opMsg');
  const isOpt = action !== 'Buy';
  if (isOpt !== !!parseOptionSymbol(symbol)) { msg.textContent = isOpt ? 'Option actions need a full option symbol.' : 'Buy is for stock — use a plain ticker.'; return false; }
  if (!(qty > 0) || !(price >= 0) || !dateISO) { msg.textContent = 'Fill qty, price and date.'; return false; }
  const gross = qty * price * (isOpt ? 100 : 1);
  const amount = action === 'Sell to Open' ? gross - fees : -(gross + fees);
  const [y, m, d] = dateISO.split('-');
  const t = normalizeRow({
    Date: `${m}/${d}/${y}`, Action: action, Symbol: symbol, Quantity: String(qty), Price: String(price),
    'Fees & Comm': String(fees), Amount: String(amount), Description: 'Opening position (manual carry-in)',
  }, 'batch_opening');
  t.carryIn = true;
  if (db.transactions.some(x => x.id === t.id)) { msg.textContent = 'That opening position already exists.'; return false; }
  db.transactions.push(t);
  if (!db.importBatches.some(b => b.id === 'batch_opening'))
    db.importBatches.push({ id: 'batch_opening', fileName: 'Opening positions (manual)', importedAt: new Date().toISOString(), total: 0, added: 0, dupes: 0 });
  const b = db.importBatches.find(b => b.id === 'batch_opening'); b.total++; b.added++;
  saveDB(db);
  document.getElementById('openingForm').reset();
  msg.textContent = 'Added.';
  refreshAll();
  return false;
}

function _renderCorporateEvents() {
  const card = document.getElementById('eventsCard');
  const { corporateEvents } = buildPositions();
  if (!corporateEvents.length) { card.style.display = 'none'; return; }
  card.style.display = '';
  const todo = corporateEvents.filter(e => !e.handled).length;
  document.getElementById('eventsCount').textContent = `${corporateEvents.length} events · ${todo} need review`;
  document.querySelector('#eventsTable tbody').innerHTML = corporateEvents
    .sort((a, b) => (b.date || '').localeCompare(a.date || ''))
    .map(e => `<tr><td>${esc(e.date) || '—'}</td><td>${esc(e.action)}</td><td style="font-family:var(--mono);">${esc(e.symbol)}</td>
      <td style="color:${e.handled ? 'var(--green)' : 'var(--amber)'}">${e.handled ? 'Applied' : 'Needs review'}</td>
      <td style="color:var(--text2);font-size:11px;">${esc(e.detail || '')}</td></tr>`).join('');
}
