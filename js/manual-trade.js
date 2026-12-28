'use strict';

// ════════════════════════════════════════════════════════
// MANUAL TRADE ENTRY
// Adds a trade by writing REAL ledger transactions (Sell to Open / Buy to Close,
// Buy / Sell, Expired …) in the same shape a Schwab import produces, so the FIFO
// engine, wash-sale detection, reports and every chart pick it up with no special
// cases. Each manual trade is a "group" (manualId) that can be edited or deleted
// as a unit. Supports: stock/ETF (long), options long or short, closed / expired / still open.
// ════════════════════════════════════════════════════════

const MT = { editId: null };
const MT_BATCH = 'batch_manual';
const MT_FIELDS = ['inst', 'ticker', 'side', 'optType', 'strike', 'expiry', 'qty', 'entryDate', 'entryPrice', 'entryFees', 'status', 'exitDate', 'exitPrice', 'exitFees', 'strategy', 'strategyCustom', 'notes', 'link'];
const mtEl = f => document.getElementById('mt_' + f);

// ── Open / reset ────────────────────────────────────────
function openManualTrade(editId) {
  MT.editId = editId || null;
  document.getElementById('manualTradeForm').reset();
  const sel = mtEl('strategy');
  sel.innerHTML = '<option value="">Auto-detect</option>' + JOURNAL_STRATEGIES.map(s => `<option value="${esc(s)}">${esc(s)}</option>`).join('') + '<option value="__other">Other (custom)…</option>';
  mtEl('entryDate').max = todayISO(); mtEl('exitDate').max = todayISO();
  mtEl('entryDate').value = todayISO();
  document.getElementById('mtTitle').textContent = editId ? 'Edit manual trade' : 'Add trade';
  document.getElementById('mtSave').textContent = editId ? 'Save changes' : 'Add trade';
  if (editId) mtPrefill(editId);
  mtSync(); mtClearErrors();
  openModal('manualTradeModal');
}

function mtSync() {   // show/hide fields to match instrument + exit status
  const opt = mtEl('inst').value === 'option';
  const status = mtEl('status').value;
  document.querySelectorAll('#manualTradeForm [data-opt]').forEach(el => { el.hidden = !opt; });
  const expiredOpt = mtEl('status').querySelector('option[value="expired"]');
  expiredOpt.hidden = expiredOpt.disabled = !opt;
  if (!opt && status === 'expired') mtEl('status').value = 'closed';
  const st = mtEl('status').value;
  document.querySelectorAll('#manualTradeForm [data-exit]').forEach(el => { el.hidden = st !== 'closed'; });
  mtEl('strategyCustom').closest('.field').hidden = mtEl('strategy').value !== '__other';
  document.getElementById('mt_qtyLabel').textContent = opt ? 'Contracts' : 'Shares';
  document.getElementById('mt_priceHint').textContent = opt ? 'Premium per share (e.g. 1.25 = $125 per contract)' : 'Price per share';
}

// ── Read + validate ─────────────────────────────────────
function mtRead() {
  const v = {}; for (const f of MT_FIELDS) v[f] = (mtEl(f).value ?? '').trim();
  v.ticker = v.ticker.toUpperCase();
  ['strike', 'qty', 'entryPrice', 'entryFees', 'exitPrice', 'exitFees'].forEach(k => { v[k + 'N'] = v[k] === '' ? NaN : Number(v[k]); });
  return v;
}

/** Returns { field: message } — empty object means valid. */
function mtValidate(v) {
  const e = {}, today = todayISO(), opt = v.inst === 'option';
  const isDate = s => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s + 'T00:00:00Z'));
  if (!/^[A-Z][A-Z0-9.\-]{0,9}$/.test(v.ticker)) e.ticker = 'Enter a ticker like SPY or BRK.B.';
  if (!(v.qtyN > 0)) e.qty = 'Enter a quantity greater than 0.';
  else if (opt && !Number.isInteger(v.qtyN)) e.qty = 'Contracts must be a whole number.';
  else if (v.qtyN > 1e7) e.qty = 'That quantity looks too large.';
  if (!isDate(v.entryDate)) e.entryDate = 'Enter the entry date.';
  else if (v.entryDate > today) e.entryDate = 'Entry date can’t be in the future.';
  if (!(v.entryPrice !== '' && v.entryPriceN >= 0)) e.entryPrice = 'Enter the entry price (0 or more).';
  else if (!opt && v.entryPriceN === 0) e.entryPrice = 'Stock price must be above 0.';
  if (v.entryFees !== '' && !(v.entryFeesN >= 0)) e.entryFees = 'Fees can’t be negative.';

  if (opt) {
    if (!(v.strikeN > 0)) e.strike = 'Enter the strike price.';
    if (!isDate(v.expiry)) e.expiry = 'Enter the expiration date.';
    else if (isDate(v.entryDate) && v.expiry < v.entryDate) e.expiry = 'Expiration can’t be before the entry date.';
  }
  if (v.status === 'closed') {
    if (!isDate(v.exitDate)) e.exitDate = 'Enter the exit date.';
    else if (isDate(v.entryDate) && v.exitDate < v.entryDate) e.exitDate = 'Exit can’t be before entry.';
    else if (v.exitDate > today) e.exitDate = 'Exit date can’t be in the future.';
    else if (opt && isDate(v.expiry) && v.exitDate > v.expiry) e.exitDate = 'An option can’t be closed after it expires.';
    if (!(v.exitPrice !== '' && v.exitPriceN >= 0)) e.exitPrice = 'Enter the exit price (0 or more).';
    if (v.exitFees !== '' && !(v.exitFeesN >= 0)) e.exitFees = 'Fees can’t be negative.';
  }
  if (v.status === 'expired') {
    if (!opt) e.status = 'Only options can expire.';
    else if (isDate(v.expiry) && v.expiry > today) e.status = 'This option hasn’t expired yet — choose “Still open”.';
  }
  if (v.strategy === '__other' && !v.strategyCustom) e.strategyCustom = 'Name the strategy or pick one from the list.';
  if (v.strategyCustom.length > 60) e.strategyCustom = 'Keep the strategy name under 60 characters.';
  if (v.notes.length > 5000) e.notes = 'Notes are limited to 5,000 characters.';
  if (v.link) {
    let ok = false; try { const u = new URL(v.link); ok = u.protocol === 'https:' || u.protocol === 'http:'; } catch (_) { /* invalid */ }
    if (!ok || v.link.length > 500) e.link = 'Enter a full http(s) link, or leave it blank.';
  }
  return e;
}

function mtClearErrors() {
  document.querySelectorAll('#manualTradeForm .field').forEach(f => { f.classList.remove('invalid'); const m = f.querySelector('.field-error'); if (m) m.textContent = ''; });
}
function mtShowErrors(errs) {
  mtClearErrors();
  let first = null;
  for (const [k, msg] of Object.entries(errs)) {
    const input = mtEl(k); if (!input) continue;
    const f = input.closest('.field'); f.classList.add('invalid');
    let m = f.querySelector('.field-error'); if (!m) { m = document.createElement('div'); m.className = 'field-error'; m.setAttribute('role', 'alert'); f.appendChild(m); }
    m.textContent = msg; input.setAttribute('aria-invalid', 'true');
    if (!first) first = input;
  }
  first?.focus();
}

// ── Build ledger rows ───────────────────────────────────
const _mdy = iso => { const [y, m, d] = iso.split('-'); return `${m}/${d}/${y}`; };
function mtOptionSymbol(v) { return `${v.ticker} ${_mdy(v.expiry)} ${v.strikeN.toFixed(2)} ${v.optType === 'call' ? 'C' : 'P'}`; }

function mtBuildRows(v, mid) {
  const opt = v.inst === 'option', mult = opt ? 100 : 1, desc = `Manual trade ${mid}`;
  const sym = opt ? mtOptionSymbol(v) : v.ticker;
  const short = opt && v.side === 'short';
  const entryFees = v.entryFees === '' ? 0 : v.entryFeesN, exitFees = v.exitFees === '' ? 0 : v.exitFeesN;
  const r2 = x => Math.round(x * 100) / 100;
  const rows = [];
  const entryGross = v.entryPriceN * v.qtyN * mult;
  // Amount sign follows Schwab: credits positive, debits negative; already net of fees.
  const entryAmt = short ? entryGross - entryFees : -(entryGross + entryFees);
  rows.push({ Date: _mdy(v.entryDate), Action: opt ? (short ? 'Sell to Open' : 'Buy to Open') : 'Buy', Symbol: sym, Description: desc,
    Quantity: String(v.qtyN), Price: String(v.entryPriceN), 'Fees & Comm': String(entryFees), Amount: String(r2(entryAmt)) });
  if (v.status === 'closed') {
    const g = v.exitPriceN * v.qtyN * mult;
    const amt = short ? -(g + exitFees) : g - exitFees;
    rows.push({ Date: _mdy(v.exitDate), Action: opt ? (short ? 'Buy to Close' : 'Sell to Close') : 'Sell', Symbol: sym, Description: desc,
      Quantity: String(v.qtyN), Price: String(v.exitPriceN), 'Fees & Comm': String(exitFees), Amount: String(r2(amt)) });
  } else if (v.status === 'expired') {
    rows.push({ Date: _mdy(v.expiry), Action: 'Expired', Symbol: sym, Description: desc, Quantity: String(v.qtyN), Price: '', 'Fees & Comm': '', Amount: '' });
  }
  return rows;
}

// ── Save / delete ───────────────────────────────────────
function saveManualTrade(ev) {
  ev.preventDefault();
  const v = mtRead(), errs = mtValidate(v);
  if (Object.keys(errs).length) { mtShowErrors(errs); return false; }
  mtClearErrors();

  const prior = MT.editId ? mtGroupSnapshot(MT.editId) : null;
  const mid = MT.editId || 'man_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const rows = mtBuildRows(v, mid);
  const txns = rows.map(r => { const t = normalizeRow(r, MT_BATCH); t.manualId = mid; return t; });

  // Reject an exact duplicate of something already in the ledger (other than the group being edited)
  const others = new Set(db.transactions.filter(t => t.manualId !== mid).map(t => t.id));
  if (txns.some(t => others.has(t.id))) { toast('That trade is already in the ledger.', 'warn'); return false; }

  const before = db;                          // single-step undo if anything below throws
  try {
    if (MT.editId) mtRemoveGroup(mid, /*keepBatchCounts*/ true);
    txns[0].manualForm = mtFormSnapshot(v);   // lets the edit dialog restore every field exactly
    db.transactions.push(...txns);
    db.transactions = dedupeTransactions(db.transactions);

    // Journal entries — same shape importRecords() creates, plus the user's strategy / notes / link.
    const strategy = v.strategy === '__other' ? v.strategyCustom : v.strategy;
    const openTxn = txns[0], closeTxn = txns[1] || null, now = new Date().toISOString();
    txns.forEach((t, i) => {
      const e = {
        id: 'journal_' + t.id, transactionId: t.id, date: t.date || t.rawDate, symbol: t.symbol, action: t.action,
        quantity: t.quantity, price: t.price, underlying: t.underlying, strike: t.strike, expiry: t.expiry, instrument: t.instrument,
        strategy: strategy || '', notes: '', screenshots: [], manual: true,
        createdAt: prior?.journal[0]?.createdAt || now, updatedAt: now,   // keeping createdAt marks this as an edit when merging
      };
      if (!e.strategy && typeof inferStrategy === 'function') e.strategy = inferStrategy(e) || '';
      const carriesNotes = closeTxn ? i === 1 : i === 0;           // notes/link live on the closing leg, else the opening leg
      const isOpen = x => ['Buy', 'Buy to Open', 'Sell to Open'].includes(x.action), old = prior?.journal.find(x => isOpen(x) === isOpen(e));
      if (old) for (const k of ['history', 'strategyBy', 'legGroupId', ...Object.keys(JOURNAL_FIELDS)]) if (old[k] != null && k !== 'strategy' && k !== 'screenshots') e[k] = old[k];
      if (strategy) { const s = e.strategy; e.strategy = old?.strategy || ''; journalSet(e, { strategy: s }, now); }
      if (carriesNotes) { journalSet(e, { notes: v.notes }, now); if (v.link) e.screenshotLink = v.link; }
      if (i === 1) e.linkedOpenTransactionId = openTxn.id;
      db.journalEntries.push(e);
    });
    if (prior && prior.journal) { /* edits rebuild the entries from the form; extra screenshots on the old entries are carried below */
      const carry = prior.journal.flatMap(e => e.screenshots || []);
      if (carry.length) { const last = db.journalEntries.find(e => e.transactionId === (closeTxn || openTxn).id); if (last) last.screenshots = carry; }
    }

    let b = db.importBatches.find(x => x.id === MT_BATCH);
    if (!b) { b = { id: MT_BATCH, fileName: 'Manual trades', importedAt: new Date().toISOString(), total: 0, added: 0, dupes: 0 }; db.importBatches.push(b); }
    if (!MT.editId) { b.total += txns.length; b.added += txns.length; }

    saveDB(db, { replace: !!MT.editId });
    refreshAll();
    closeModal('manualTradeModal');
    toast(MT.editId ? 'Trade updated.' : `Trade added (${txns.length} ledger ${txns.length === 1 ? 'entry' : 'entries'}).`, 'ok');
    MT.editId = null;
  } catch (err) {
    db = before;
    toast('Could not save the trade: ' + err.message, 'err', 6000);
  }
  return false;
}

/** Everything about a group we need to rebuild it after an edit. */
function mtGroupSnapshot(mid) {
  const txns = db.transactions.filter(t => t.manualId === mid);
  const ids = new Set(txns.map(t => t.id));
  return { txns, journal: db.journalEntries.filter(e => ids.has(e.transactionId)) };
}
function mtFormSnapshot(v) { const o = {}; for (const f of MT_FIELDS) o[f] = v[f]; return o; }

function mtRemoveGroup(mid, keepBatchCounts) {
  const snap = mtGroupSnapshot(mid);
  const ids = new Set(snap.txns.map(t => t.id));
  db.transactions = db.transactions.filter(t => t.manualId !== mid);
  db.journalEntries = db.journalEntries.filter(e => !ids.has(e.transactionId));
  if (!keepBatchCounts) {
    const b = db.importBatches.find(x => x.id === MT_BATCH);
    if (b) { b.total = Math.max(0, b.total - snap.txns.length); b.added = Math.max(0, b.added - snap.txns.length); if (!b.total) db.importBatches = db.importBatches.filter(x => x.id !== MT_BATCH); }
  }
}

function mtPrefill(mid) {
  const snap = mtGroupSnapshot(mid);
  const form = snap.txns.find(t => t.manualForm)?.manualForm;
  if (!form) return;
  for (const f of MT_FIELDS) if (form[f] != null && mtEl(f)) mtEl(f).value = form[f];
  // Prefer what the journal currently says (the user may have edited notes/strategy there since).
  const e = snap.journal.find(x => x.notes) || snap.journal[snap.journal.length - 1];
  if (e) {
    mtEl('notes').value = noteParts(e).own;
    mtEl('link').value = e.screenshotLink || '';
    const s = e.strategy || '';
    if (JOURNAL_STRATEGIES.includes(s)) mtEl('strategy').value = s;
    else if (s) { mtEl('strategy').value = '__other'; mtEl('strategyCustom').value = s; }
  }
}

function deleteManualTrade(mid) {
  const snap = mtGroupSnapshot(mid); if (!snap.txns.length) return;
  const label = snap.txns[0].symbol + ' (' + (snap.txns[0].date || '') + ')';
  if (!confirm(`Delete manual trade ${label}?\n\nThis removes its ledger entries and journal notes. A snapshot is saved first.`)) return;
  try { saveLocalBackup(); } catch (e) { /* best effort */ }
  mtRemoveGroup(mid);
  saveDB(db, { replace: true }); refreshAll();
  toast('Manual trade deleted.', 'ok');
}

// ── List (Import → "Manual trades") ─────────────────────
function renderManualTradeList() {
  const host = document.getElementById('manualTradeList'); if (!host) return;
  const groups = new Map();
  for (const t of db.transactions) if (t.manualId) (groups.get(t.manualId) || groups.set(t.manualId, []).get(t.manualId)).push(t);
  if (!groups.size) { host.innerHTML = '<tr class="empty-row"><td colspan="5">No manual trades yet. Use “+ Add Trade”.</td></tr>'; return; }
  host.innerHTML = [...groups.entries()].sort((a, b) => (b[1][0].date || '').localeCompare(a[1][0].date || '')).map(([mid, ts]) => {
    ts.sort((a, b) => (a.date || '').localeCompare(b.date || ''));
    const first = ts[0], last = ts[ts.length - 1];
    const status = ts.length === 1 ? 'Open' : last.action === 'Expired' ? 'Expired' : 'Closed';
    return `<tr><td>${esc(first.date)}</td><td style="font-weight:700">${esc(first.symbol)}</td><td>${esc(first.action)}${ts.length > 1 ? ' → ' + esc(last.action) : ''}</td><td>${status}</td>
      <td class="r" style="white-space:nowrap"><button class="btn btn-sm btn-ghost" type="button" onclick="openManualTrade(${jsq(mid)})">Edit</button>
      <button class="btn btn-sm btn-danger" type="button" onclick="deleteManualTrade(${jsq(mid)})">Delete</button></td></tr>`;
  }).join('');
}
