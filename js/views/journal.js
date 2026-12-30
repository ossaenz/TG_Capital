// ════════════════════════════════════════════════════════
// TRADING JOURNAL
// ════════════════════════════════════════════════════════
let currentJournalEntry = null;
let journalChartInstance = null;
let journalViewMode = 'trades';  // 'trades' | 'days' | 'entries'
let currentTradeEntry = null;    // { row, shots }: the trade open in the window and its unsaved screenshots
let journalShotDraft = [];       // unsaved screenshots in the order window

const JOURNAL_OPEN_ACTIONS  = ['Sell to Open', 'Buy to Open', 'Buy'];
const JOURNAL_CLOSE_ACTIONS = ['Buy to Close', 'Sell to Close', 'Expired', 'Assigned', 'Exercised', 'Sell'];

const JOURNAL_STRATEGIES = ['Iron Condor', 'Vertical Call Spread', 'Vertical Put Spread', 'Covered Call',
  'Cash-Secured Put', 'Long Call', 'Long Put', 'Strangle', 'Straddle', 'Wheel Strategy', 'Stock Buy', 'Stock Sale',
  'Stock Assigned (Put)', 'Stock Called Away (Call)'];

// Journal entries don't copy optionType/instrument from their transaction at import, so look it up.
function _entryTxn(entry) {
  if (!entry?.transactionId) return null;
  return (db.transactions || []).find(t => t.id === entry.transactionId) || null;
}
function _entryOptionType(entry) {
  return (entry.optionType || _entryTxn(entry)?.optionType || '').toLowerCase();
}

// A stock Buy/Sell that is really the share leg of a put assignment / call being called away:
// an Assigned/Exercised option row on the same underlying within a few days, at a strike equal to
// the share price (when both are known), or a transaction description that says so.
function _detectAssignmentStrategy(entry) {
  if (entry.action !== 'Buy' && entry.action !== 'Sell') return null;
  const txn = entry.transactionId ? _entryTxn(entry) : entry;
  if ((entry.instrument || txn?.instrument) === 'option') return null;
  const isBuy = entry.action === 'Buy';
  const result = isBuy ? 'Stock Assigned (Put)' : 'Stock Called Away (Call)';

  const desc = txn?.description || '';
  if (isBuy ? /assign/i.test(desc) : /assign|exercis|called away/i.test(desc)) return result;

  const und = entry.underlying || entry.symbol;
  if (!und || !entry.date) return null;
  const entryTime = new Date(entry.date).getTime();
  const price = Number(entry.price);
  const wantType = isBuy ? 'put' : 'call';
  const hit = (db.transactions || []).some(t => {
    if (t.action !== 'Assigned' && t.action !== 'Exercised') return false;
    if ((t.underlying || t.symbol) !== und || !t.date) return false;
    if (Math.abs(new Date(t.date).getTime() - entryTime) > 3 * 86400000) return false;
    const type = t.optionType || (t.action === 'Exercised' ? 'call' : null);
    if (type && type !== wantType) return false;
    if (t.strike != null && Number.isFinite(price) && price > 0 && Math.abs(Number(t.strike) - price) > 0.01) return false;
    return true;
  });
  return hit ? result : null;
}

function inferStrategy(entry) {
  const action = entry.action || '';
  const opt = entry.transactionId ? _entryOptionType(entry) : (entry.optionType || '').toLowerCase();
  switch (action) {
    case 'Sell to Open':   return opt === 'put' ? 'Cash-Secured Put'  : opt === 'call' ? 'Covered Call' : null;
    case 'Buy to Close':   return opt === 'put' ? 'Cash-Secured Put'  : opt === 'call' ? 'Covered Call' : null;
    case 'Expired':        return opt === 'put' ? 'Cash-Secured Put'  : opt === 'call' ? 'Covered Call' : null;
    case 'Buy to Open':    return opt === 'put' ? 'Long Put'          : opt === 'call' ? 'Long Call'    : null;
    case 'Sell to Close':  return opt === 'put' ? 'Long Put'          : opt === 'call' ? 'Long Call'    : null;
    case 'Assigned':       return opt === 'call' ? 'Covered Call' : 'Wheel Strategy';
    case 'Exercised':      return 'Covered Call';
    case 'Buy':            return _detectAssignmentStrategy(entry) || 'Stock Buy';
    case 'Sell':           return _detectAssignmentStrategy(entry) || 'Stock Sale';
    default:               return null;
  }
}

// These three outcomes are mechanical (the broker/counterparty decided, not the trader), so unlike
// a manual close there's rarely anything to say — auto-fill a factual note from the matched
// closedTrades record so the entry isn't left blank forever. Never overwrites a note the user wrote.
function _autoNoteForOutcome(entry, closedTrades) {
  if (!['Expired', 'Assigned', 'Exercised'].includes(entry.action)) return null;
  const trade = closedTrades.find(ct => ct.closeTxn && ct.closeTxn.id === entry.transactionId);
  if (!trade || !['expired', 'assigned', 'exercised'].includes(trade.via)) return null;

  const sym = trade.underlying || trade.symbol;
  const opt = (trade.optionType || '').toUpperCase();
  const contracts = trade.qty || 0;
  const shares = contracts * 100;
  // netPnl is the realized figure (0 for a put assignment whose premium was deferred into
  // the stock's cost basis) — openCredit is always the actual premium collected, so the note
  // text uses that, not netPnl.
  const premium = `$${Math.abs(trade.openCredit || 0).toFixed(2)}`;

  if (trade.via === 'expired') {
    return `Auto-note: ${sym} $${trade.strike} ${opt} (exp ${trade.expiry}) expired worthless — kept full premium of ${premium} on ${contracts} contract${contracts !== 1 ? 's' : ''}.`;
  }
  if (trade.via === 'assigned') {
    return trade.basisDeferred
      ? `Auto-note: ${sym} $${trade.strike} put assigned — bought ${shares} share${shares !== 1 ? 's' : ''} of ${sym} at $${trade.strike}. Premium of ${premium} rolled into the stock's cost basis (not recognized as income now — it reduces the gain/loss when the shares are sold).`
      : `Auto-note: ${sym} $${trade.strike} put assigned — bought ${shares} share${shares !== 1 ? 's' : ''} of ${sym} at $${trade.strike}. Kept premium of ${premium} on the option leg.`;
  }
  // via === 'exercised' — covered call assigned/called away
  return `Auto-note: ${sym} $${trade.strike} call assigned — ${shares} share${shares !== 1 ? 's' : ''} of ${sym} called away at $${trade.strike}. Kept premium of ${premium} on the option leg.`;
}

function switchJournalView(mode) {
  journalViewMode = mode;
  for (const [m, btn, box] of [['trades', 'jvBtnTrades', 'jvTrades'], ['days', 'jvBtnDays', 'jvDays'], ['entries', 'jvBtnEntries', 'jvEntries']]) {
    document.getElementById(btn).classList.toggle('active', mode === m);
    document.getElementById(btn).setAttribute('aria-pressed', mode === m);
    document.getElementById(box).hidden = mode !== m;
  }
  renderJournal();
}

function renderJournal() {
  // Backfill strategy and mechanical-outcome notes on entries that don't have them yet
  let backfilled = 0;
  const { closedTrades } = buildPositions();
  for (const e of db.journalEntries) {
    if (e.kind) continue;
    if (!e.strategy) {
      const s = inferStrategy(e);
      if (s) { e.strategy = s; backfilled++; }
    } else if (e.strategy === 'Stock Buy' || e.strategy === 'Stock Sale') {
      // Earlier imports labelled assignment / called-away share legs as plain buys/sales.
      const s = e.strategyBy === 'you' ? null : _detectAssignmentStrategy(e);
      if (s) { e.strategy = s; backfilled++; }
    }
    if (!e.notes) {
      const n = _autoNoteForOutcome(e, closedTrades);
      if (n) { e.notes = n; backfilled++; }
    }
  }
  if (backfilled > 0) saveDB(db);
  if (journalViewMode === 'trades') renderJournalTrades();
  else if (journalViewMode === 'days') renderJournalDays();
  else _renderJournalEntries();
}

function resetJournalFilter() {
  setPeriod('journalDate');
  document.getElementById('journalStrategyFilter').value = '';
  document.getElementById('journalSearch').value = '';
  document.getElementById('journalSort').value = 'date-desc';
  renderJournal();
}

function _renderJournalEntries() {
  const search = (document.getElementById('journalSearch')?.value || '').toLowerCase();
  const dateStart = document.getElementById('journalDateStart')?.value || '';
  const dateEnd = document.getElementById('journalDateEnd')?.value || '';
  const strategyFilter = document.getElementById('journalStrategyFilter')?.value || '';
  const sortBy = document.getElementById('journalSort')?.value || 'date-desc';

  let filtered = db.journalEntries.filter(e => {
    if (e.kind) return false;
    const date = e.date || '';
    if (dateStart && date < dateStart) return false;
    if (dateEnd && date > dateEnd) return false;
    if (search && !e.symbol.toLowerCase().includes(search) && !e.action.toLowerCase().includes(search)) return false;
    if (strategyFilter) {
      const entryStrategy = e.strategy || 'Unassigned';
      if (entryStrategy !== strategyFilter) return false;
    }
    return true;
  });

  // Sort
  if (sortBy === 'date-desc') {
    filtered.sort((a, b) => (b.date || b.createdAt || '').localeCompare(a.date || a.createdAt || ''));
  } else if (sortBy === 'date-asc') {
    filtered.sort((a, b) => (a.date || a.createdAt || '').localeCompare(b.date || b.createdAt || ''));
  } else if (sortBy === 'ticker') {
    filtered.sort((a, b) => ((a.underlying || a.symbol) || '').localeCompare((b.underlying || b.symbol) || ''));
  } else if (sortBy === 'strategy') {
    filtered.sort((a, b) => ((a.strategy || 'Unassigned') || '').localeCompare((b.strategy || 'Unassigned') || ''));
  }

  const container = document.getElementById('journalContainer');
  if (filtered.length === 0) {
    container.innerHTML = '<div style="grid-column:1/-1;text-align:center;color:var(--text2);padding:40px;">No journal entries found.</div>';
    return;
  }

  container.innerHTML = filtered.map(entry => {
    const date = entry.date || 'N/A';
    const priceStr = entry.price ? '$' + entry.price.toFixed(2) : '—';
    const symbol = entry.underlying || entry.symbol;
    const actionStr = entry.action === 'Buy to Open' ? 'BTO' : entry.action === 'Sell to Open' ? 'STO' :
                      entry.action === 'Buy to Close' ? 'BTC' : entry.action === 'Sell to Close' ? 'STC' : entry.action;

    // EXP: format ISO expiry "2026-07-02" → "07/02/26"
    const expLabel = (() => {
      if (!entry.expiry) return null;
      const m = entry.expiry.match(/^(\d{4})-(\d{2})-(\d{2})$/);
      return m ? `${m[2]}/${m[3]}/${m[1].slice(2)}` : entry.expiry;
    })();

    // Amount: look up from transaction record
    const txn = db.transactions.find(t => t.id === entry.transactionId);
    const amount = txn ? txn.amount : null;
    const amountColor = amount != null && amount >= 0 ? 'var(--green)' : 'var(--red)';
    const amountStr = amount != null
      ? `${amount >= 0 ? '+' : ''}$${Math.abs(amount).toFixed(2)}`
      : null;

    const strikeStr = entry.strike != null ? '$' + Number(entry.strike).toFixed(2) : null;

    const otherLegs = _legGroupMembers(entry).filter(e => e !== entry);
    const pairedHtml = otherLegs.length
      ? `<div style="margin-top:8px;font-size:11px;color:var(--accent);">🔗 Paired with ${otherLegs.map(l => _legLabel(l).split(' · ').slice(1, 3).join(' ')).map(esc).join(', ')}</div>`
      : '';

    return `<div style="background:var(--bg2);border:1px solid var(--border);border-radius:6px;padding:16px;cursor:pointer;transition:all 0.2s;" onclick="openJournalEntry(${jsq(entry.id)})" onmouseover="this.style.borderColor='var(--accent)'" onmouseout="this.style.borderColor='var(--border)'">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
        <div style="font-family:var(--mono);font-weight:700;font-size:14px;color:var(--accent);">${esc(symbol)}</div>
        ${entry.strategy ? `<div style="background:var(--accent-dim);color:var(--accent);padding:3px 8px;border-radius:3px;font-size:11px;font-weight:700;">${esc(entry.strategy)}</div>` : ''}
      </div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;font-size:12px;color:var(--text1);margin-bottom:12px;">
        <div><span style="color:var(--text2);">Date:</span> ${date}</div>
        <div><span style="color:var(--text2);">Action:</span> ${actionStr}</div>
        <div><span style="color:var(--text2);">Qty:</span> ${entry.quantity}</div>
        <div><span style="color:var(--text2);">Price:</span> ${priceStr}</div>
        ${strikeStr ? `<div><span style="color:var(--text2);">Strike:</span> <span style="font-family:var(--mono);">${strikeStr}</span></div>` : ''}
        ${expLabel ? `<div><span style="color:var(--text2);">EXP:</span> <span style="font-family:var(--mono);font-size:11px;">${expLabel}</span></div>` : ''}
        ${amountStr ? `<div><span style="color:var(--text2);">Amount:</span> <span style="color:${amountColor};font-weight:600;">${amountStr}</span></div>` : ''}
      </div>
      <div style="font-size:11px;color:var(--text2);line-height:1.4;max-height:60px;overflow:hidden;text-overflow:ellipsis;">
        ${entry.notes ? esc(entry.notes) : '<em style="opacity:0.6;">No notes yet — click to add</em>'}
      </div>
      ${pairedHtml}
      ${entry.screenshots && entry.screenshots.length > 0 ? `<div style="margin-top:8px;font-size:11px;color:var(--accent);">📸 ${entry.screenshots.length} screenshot(s)</div>` : ''}
    </div>`;
  }).join('');
}

// ════════════════════════════════════════════════════════
// TRADES VIEW — paired round-trips from closedTrades
// ════════════════════════════════════════════════════════

const JT_TBL = 'journalTrades';
tblRegister(JT_TBL, () => renderJournalTrades());

/** Every closed trade, plus open lots grouped by contract and opening day, each with its journal record. */
function _jtRows() {
  const pos = buildPositions(), idx = journalIndex(), open = new Map();
  for (const p of pos.openPositions) {
    const k = p.symbol + '|' + p.openDate, lot = { txnId: p.openTxn.id, date: p.openTxn.date, qty: p.qty };
    const g = open.get(k) || open.set(k, { ...p, open: true, qty: 0, lots: [] }).get(k);
    g.qty += p.qty; g.lots.push(lot);
  }
  return [...open.values(), ...pos.closedTrades].map(t => {
    const r = tradeRecord(t, idx);
    return { t, r, date: t.closeDate || t.openDate || '', needs: t.open ? (r.planned ? '' : 'plan') : (r.reviewed ? '' : 'review') };
  });
}

function _jtContract(t) {
  if (t.instrument !== 'option') return `${+(+t.qty).toFixed(4)} share${t.qty === 1 ? '' : 's'}`;
  return `${+(+t.qty).toFixed(4)} × $${t.strike} ${t.optionType}, expires ${t.expiry}`;
}
const JT_VIA = { expired: 'Expired', assigned: 'Assigned', exercised: 'Called away', sold: 'Sold', closed: 'Closed' };

const _jtHasShots = r => [r.plan, r.review].some(e => e?.screenshots?.length);
function _jtStatus({ t, r, needs }) {
  const need = needs === 'plan' ? 'Needs a plan' : 'Needs review';
  // Say what is already saved, so a part-written record never looks lost.
  const saved = [r.planned && 'Plan', (t.open ? noteParts(r.plan).own : r.openNote) && 'Note', _jtHasShots(r) && 'Screenshots'].filter(Boolean).join(', ').toLowerCase();
  if (needs) return `<span class="jr-need">${need}</span>${saved ? `<div class="jr-sub">Saved: ${saved}</div>` : ''}`;
  return t.open ? 'Plan written' : r.planned ? 'Plan and review' : 'Reviewed, no plan';
}

function renderJournalTrades() {
  const val = id => document.getElementById(id).value;
  const search = val('jtSearch').trim().toUpperCase(), start = val('jtDateStart'), end = val('jtDateEnd');
  const how = val('jtCloseType'), inst = val('jtInstrument'), status = val('jtStatus'), sortBy = val('jtSort');
  const inView = _jtRows().filter(({ t, date }) =>
    (!start || date >= start) && (!end || date <= end)
    && (!search || (t.symbol || '').toUpperCase().includes(search) || (t.underlying || '').toUpperCase().includes(search))
    && (!how || (how === 'open' ? t.open : t.via === how))
    && (!inst || (inst === 'option') === (t.instrument === 'option')));

  const open = inView.filter(x => x.t.open), closed = inView.filter(x => !x.t.open), needs = k => inView.filter(x => x.needs === k).length;
  document.getElementById('jtSummary').innerHTML = [
    ['Closed trades reviewed', `${closed.length - needs('review')} of ${closed.length}`, 'review', needs('review')],
    ['Open positions with a plan', `${open.length - needs('plan')} of ${open.length}`, 'plan', needs('plan')],
  ].map(([label, v, k, n]) => `<div class="stat"><div class="stat-l">${label}</div><div class="stat-v">${v}</div>
    ${n ? `<button type="button" class="kpi-link" onclick="jtShow('${k}')">Show the ${n} that need${n === 1 ? 's' : ''} ${k === 'plan' ? 'a plan' : 'review'}</button>` : ''}</div>`).join('');

  const rows = inView.filter(x => !status || (status === 'done' ? !x.needs : x.needs === status));
  const by = {
    'date-desc': (a, b) => b.date.localeCompare(a.date), 'date-asc': (a, b) => a.date.localeCompare(b.date),
    'pnl-best': (a, b) => (b.t.netPnl ?? -Infinity) - (a.t.netPnl ?? -Infinity), 'pnl-worst': (a, b) => (a.t.netPnl ?? Infinity) - (b.t.netPnl ?? Infinity),
    symbol: (a, b) => (a.t.symbol || '').localeCompare(b.t.symbol || ''), days: (a, b) => (b.t.holdDays || 0) - (a.t.holdDays || 0),
  }[sortBy];
  rows.sort(by);
  const info = tblSlice(rows, JT_TBL);
  window._jtTrades = info.rows;
  document.querySelector('#jtTable tbody').innerHTML = info.rows.map((x, i) => {
    const { t, r } = x;
    return `<tr>
      <td><button type="button" class="jr-open" onclick="openTradeEntry(${i})">${esc(t.underlying || t.symbol)}</button><div class="jr-sub">${esc(_jtContract(t))}</div></td>
      <td>${esc(t.openDate || '—')}</td>
      <td>${t.open ? 'Open' : `${esc(t.closeDate)}<div class="jr-sub">${JT_VIA[t.via] || ''}</div>`}</td>
      <td class="r">${t.open || t.holdDays == null ? '—' : t.holdDays + 'd'}</td>
      <td>${esc(r.strategy || '—')}${r.strategy && !r.strategyYours ? '<div class="jr-sub">App’s guess</div>' : ''}</td>
      <td class="r">${t.open ? '—' : t.basisDeferred ? '<span class="jr-sub">In share cost</span>' : `<span class="pos ${pnlCls(t.netPnl)}">${fmtSigned(t.netPnl)}</span>`}</td>
      <td>${_jtStatus(x)}</td>
    </tr>`;
  }).join('') || '<tr><td colspan="7" class="jr-empty">No trades match these filters.</td></tr>';
  document.getElementById('jtPager').innerHTML = tblPager(JT_TBL, info, 'trades');
}

function jtFilter() { tblResetPage(JT_TBL); renderJournalTrades(); }
function jtShow(status) { document.getElementById('jtStatus').value = status; jtFilter(); }

// ── Daily log: time and work that isn't tied to one trade ──
function renderJournalDays() {
  const date = document.getElementById('jdDate');
  if (!date.value) { date.value = todayISO(); jdLoad(); }
  const days = db.journalEntries.filter(e => e.kind === 'day').sort((a, b) => b.date.localeCompare(a.date));
  document.querySelector('#jdTable tbody').innerHTML = days.map(e => {
    const first = localISO(new Date(e.history?.[0]?.at || e.createdAt));
    return `<tr><td><button type="button" class="jr-open" onclick="jdEdit(${jsq(e.date)})">${esc(e.date)}</button></td><td class="r">${jrHours(e.minutes)}</td>
      <td class="jr-text">${esc(e.notes)}</td><td>${first === e.date ? 'Same day' : esc(first)}</td></tr>`;
  }).join('') || '<tr><td colspan="4" class="jr-empty">No days logged yet. Log the time you spend on research, orders and review.</td></tr>';
}
function jrHours(min) { return min ? `${+(min / 60).toFixed(2)} h` : '—'; }
function jdLoad() {
  const e = journalPage('day', document.getElementById('jdDate').value);
  document.getElementById('jdHours').value = e?.minutes ? +(e.minutes / 60).toFixed(2) : '';
  document.getElementById('jdNotes').value = e?.notes || '';
}
function jdEdit(date) { document.getElementById('jdDate').value = date; jdLoad(); document.getElementById('jdNotes').focus(); }
function jdSave(ev) {
  ev.preventDefault();
  const date = document.getElementById('jdDate').value, hours = Number(document.getElementById('jdHours').value), notes = document.getElementById('jdNotes').value;
  if (!date || date > todayISO()) { toast('Choose today or an earlier day.', 'warn'); return false; }
  if (!(hours >= 0 && hours <= 24)) { toast('Hours must be between 0 and 24.', 'warn'); return false; }
  if (!hours && !notes.trim() && !journalPage('day', date)) { toast('Enter the hours or what you worked on.', 'warn'); return false; }
  journalSet(journalPage('day', date, true), { minutes: hours ? Math.round(hours * 60) : null, notes });
  saveDB(db);
  savedToast('Day');
  renderJournalDays();
  return false;
}

function _jtInferStrategy(trade) {
  if (!trade) return null;
  if (trade.instrument !== 'option') return trade.instrument === 'etf' ? 'ETF Trade' : 'Stock Trade';
  const opt = (trade.optionType || '').toLowerCase();
  if (trade.via === 'exercised') return 'Covered Call';
  if (trade.via === 'assigned')  return opt === 'call' ? 'Covered Call' : 'Wheel Strategy';
  const isCredit = (trade.openCredit || 0) > 0;
  if (isCredit) return opt === 'put' ? 'Cash-Secured Put' : opt === 'call' ? 'Covered Call' : null;
  return opt === 'put' ? 'Long Put' : opt === 'call' ? 'Long Call' : null;
}

// ════════════════════════════════════════════════════════
// TRADE WINDOW — plan, review, evidence and edit history of one trade
// ════════════════════════════════════════════════════════
const JR_INPUTS = { ...PLAN_FIELDS, ...REVIEW_FIELDS };

function openTradeEntry(i) {
  const row = (window._jtTrades || [])[i];
  if (!row) return;
  const { t, r } = row, sym = t.underlying || t.symbol;
  currentTradeEntry = { row, shots: [...((r.review || r.plan)?.screenshots || [])] };
  document.getElementById('tradeModalTitle').textContent = sym;
  document.getElementById('tradeModalSubtitle').textContent = _jtContract(t);

  const premium = t.instrument === 'option' && t.openCredit > 0;
  const facts = t.open
    ? [['Opened', t.openDate], ['Entry price', fmt$(t.openPrice)], ['Status', 'Open']]
    : [['Opened', `${t.openDate} at ${fmt$(t.openPrice)}`], [JT_VIA[t.via] || 'Closed', t.closeDate + (['closed', 'sold'].includes(t.via) ? ` at ${fmt$(t.closePrice)}` : '')],
       ['Held', t.holdDays == null ? '—' : `${t.holdDays} day${t.holdDays === 1 ? '' : 's'}`], [premium ? 'Premium received' : 'Cost', fmt$(Math.abs(t.openCredit || 0))], ['Fees', fmt$(t.fees || 0)]];
  const result = t.open ? '' : t.basisDeferred
    ? `<p>No gain or loss yet. The premium moved into the ${t.via === 'assigned' ? 'cost of the shares you bought' : 'sale of the shares'}.</p>`
    : `<div class="jr-result pos ${pnlCls(t.netPnl)}">${fmtSigned(t.netPnl)}</div>`;
  document.getElementById('tradeFacts').innerHTML = result + '<dl class="jr-facts">' + facts.map(([k, v]) => `<div><dt>${k}</dt><dd>${esc(v)}</dd></div>`).join('') + '</dl>'
    + (r.autoNote ? `<p class="jr-sub">Written by the app: ${esc(r.autoNote.replace('Auto-note: ', ''))}</p>` : '');

  for (const k of Object.keys(JR_INPUTS)) document.getElementById('tj_' + k).value = (k in PLAN_FIELDS ? r.plan : r.review)?.[k] ?? '';
  document.getElementById('tradeReviewPart').hidden = !!t.open;
  document.getElementById('tradePlanHint').textContent = t.open
    ? 'Write this before or when you enter. The date you save it is recorded.'
    : 'This trade is closed. A plan added now is recorded as written afterwards.';
  document.getElementById('tradeNotes').value = t.open ? noteParts(r.plan).own : r.notes;
  const openNote = document.getElementById('tradeOpenNote');
  openNote.hidden = t.open || !r.openNote;
  openNote.textContent = r.openNote ? 'Note on the opening order: ' + r.openNote : '';

  const strat = document.getElementById('tradeStrategy'), custom = document.getElementById('tradeStrategyCustom'), known = JOURNAL_STRATEGIES.includes(r.strategy);
  strat.value = known ? r.strategy : r.strategy ? 'Other' : '';
  custom.value = known ? '' : r.strategy;
  custom.hidden = strat.value !== 'Other';
  document.getElementById('tradeStrategyHint').textContent = r.strategy && !r.strategyYours ? 'The app guessed this. Saving confirms it as yours.' : '';

  document.getElementById('tradeHistory').innerHTML = journalHistoryHtml([r.plan, r.review]) || '<p class="jr-sub">Nothing written yet.</p>';
  _renderTradeScreenshots();
  currentTradeEntry.saved = _tradeFormText();
  openModal('tradeModal');
  document.addEventListener('paste', handleTradePaste);
  _fetchTradeChart(sym, t.openDate, t.openPrice, t.closeDate || todayISO(), t.closePrice);
}

/** Dated list of everything written on these entries, oldest first, with the text each change replaced. */
function journalHistoryHtml(entries) {
  const items = [...new Set(entries.filter(Boolean))].flatMap(e => e.history || []).sort((a, b) => a.at.localeCompare(b.at));
  return items.length ? '<ol class="jr-history">' + items.map(h => `<li><time>${esc(new Date(h.at).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' }))}</time>
    ${JOURNAL_FIELDS[h.field]} ${h.from ? `changed. Before: <q>${esc(h.from)}</q>` : 'written'}</li>`).join('') + '</ol>' : '';
}

function _tradeFormText() { return [...document.querySelectorAll('#tradeModal textarea, #tradeModal select, #tradeModal input:not([type=file])')].map(x => x.value).join('\n') + currentTradeEntry.shots.length; }
function closeTradeModal() {
  if (currentTradeEntry && _tradeFormText() !== currentTradeEntry.saved && !confirm('Close without saving what you wrote?')) return;
  closeModal('tradeModal');   // the observer below clears the state
}
new MutationObserver(() => {
  if (!document.getElementById('tradeModal').hidden) return;
  document.removeEventListener('paste', handleTradePaste);
  currentTradeEntry = null;
}).observe(document.getElementById('tradeModal'), { attributes: true, attributeFilter: ['hidden'] });

/** The journal entry on an open trade's first opening order, created if missing so a plan can be written before any exists. */
function _openEntry(t) {
  const id = t.lots?.[0]?.txnId, txn = id && db.transactions.find(x => x.id === id);
  if (!txn) return null;
  let e = db.journalEntries.find(x => x.transactionId === id);
  if (!e) {
    const now = new Date().toISOString();
    e = { id: 'journal_' + id, transactionId: id, date: txn.date, symbol: txn.symbol, action: txn.action,
      quantity: txn.quantity, price: txn.price, underlying: txn.underlying, strike: txn.strike, expiry: txn.expiry, instrument: txn.instrument,
      strategy: '', notes: '', screenshots: [], createdAt: now, updatedAt: now };
    db.journalEntries.push(e);
  }
  return e;
}

function saveTradeNote(ev) {
  ev.preventDefault();
  if (!currentTradeEntry) return false;
  const { row: { t, r }, shots } = currentTradeEntry, val = id => document.getElementById(id).value;
  const number = k => (val('tj_' + k) === '' ? null : Number(val('tj_' + k)));
  if (number('target') < 0 || number('maxLoss') < 0) { toast('Enter the target and maximum loss as positive amounts.', 'warn'); return false; }
  const pick = fields => Object.fromEntries(Object.keys(fields).map(k => [k, JOURNAL_NUMBERS.includes(k) ? number(k) : val('tj_' + k)]));
  const review = t.open ? null : trCloseEntry(t, true), plan = r.plan || review || _openEntry(t), main = review || plan;
  if (!plan) { toast('This position has no order to attach a journal entry to.', 'warn'); return false; }
  const at = new Date().toISOString();
  journalSet(plan, pick(PLAN_FIELDS), at);
  if (review) journalSet(review, pick(REVIEW_FIELDS), at);
  const chosen = val('tradeStrategy') === 'Other' ? val('tradeStrategyCustom') : val('tradeStrategy');
  journalSet(main, { notes: val('tradeNotes'), screenshots: shots, strategy: chosen }, at);
  saveDB(db);
  savedToast('Trade');
  closeModal('tradeModal');
  VIEW_RENDER[currentView]();   // the window opens from the journal and from Journal Report
  return false;
}

function handleTradeStrategyChange() {
  const custom = document.getElementById('tradeStrategyCustom');
  custom.hidden = document.getElementById('tradeStrategy').value !== 'Other';
  if (!custom.hidden) custom.focus();
}

function handleTradePaste(event) {
  if (!currentTradeEntry || !event?.clipboardData) return;
  const imageFiles = Array.from(event.clipboardData.items || [])
    .filter(item => item?.kind === 'file' && String(item.type||'').startsWith('image/'))
    .map(item => item.getAsFile()).filter(Boolean);
  if (!imageFiles.length) return;
  event.preventDefault();
  _addTradeScreenshots(imageFiles);
}

function handleTradeImageUpload(event) {
  if (!event.target.files || !currentTradeEntry) return;
  _addTradeScreenshots(event.target.files);
  event.target.value = '';
}

function _addTradeScreenshots(files) {
  const target = currentTradeEntry;
  for (const file of files) {
    if (!target || !file || !String(file.type||'').startsWith('image/')) continue;
    const reader = new FileReader();
    reader.onload = e => { target.shots.push(e.target.result); if (target === currentTradeEntry) _renderTradeScreenshots(); };
    reader.readAsDataURL(file);
  }
}

function _renderTradeScreenshots() {
  const { row: { t, r }, shots } = currentTradeEntry, view = (src, label) =>
    `<button type="button" class="jr-shot-view" onclick="jrOpenScreenshot(this.firstChild.src)" aria-label="Enlarge ${label}"><img src="${safeImgSrc(src)}" alt=""></button>`;
  const planned = t.open || r.plan === r.review ? [] : r.plan?.screenshots || [];
  document.getElementById('tradeImagePreview').innerHTML = shots.map((img, i) => `<div class="jr-shot">${view(img, `screenshot ${i + 1}`)}
      <button type="button" class="jr-shot-x" onclick="removeTradeScreenshot(${i})" aria-label="Remove screenshot ${i + 1}">×</button></div>`).join('')
    + planned.map((img, i) => `<div class="jr-shot">${view(img, `opening-order screenshot ${i + 1}`)}</div>`).join('');
}

function removeTradeScreenshot(i) { currentTradeEntry.shots.splice(i, 1); _renderTradeScreenshots(); }

function openJournalEntry(entryId) {
  currentJournalEntry = db.journalEntries.find(e => e.id === entryId);
  if (!currentJournalEntry) return;

  const note = noteParts(currentJournalEntry);
  document.getElementById('journalNotes').value = note.own;
  document.getElementById('journalAutoNote').textContent = note.auto ? 'Written by the app: ' + note.auto.replace('Auto-note: ', '') : '';
  journalShotDraft = [...(currentJournalEntry.screenshots || [])];
  const strategySelect = document.getElementById('journalStrategy');
  const customInput = document.getElementById('journalStrategyCustom');

  const strategyToShow = currentJournalEntry.strategy || inferStrategy(currentJournalEntry) || '';
  const predefined = JOURNAL_STRATEGIES;
  if (strategyToShow && predefined.includes(strategyToShow)) {
    strategySelect.value = strategyToShow;
    customInput.style.display = 'none';
  } else if (strategyToShow) {
    strategySelect.value = 'Other';
    customInput.value = strategyToShow;
    customInput.style.display = 'block';
  } else {
    strategySelect.value = '';
    customInput.style.display = 'none';
  }

  journalLegDraft = _legGroupMembers(currentJournalEntry).filter(e => e !== currentJournalEntry).map(e => e.id);
  updateJournalSummary();
  renderJournalLegRows();
  renderJournalEntryPositionSection();
  renderJournalScreenshots();
  fetchAndRenderPriceChart();
  document.getElementById('journalModal').style.display = 'block';
  document.addEventListener('paste', handleJournalPaste);
}

// ════════════════════════════════════════════════════════
// ENTRY POSITION — link a closing entry back to the trade that opened it
// ════════════════════════════════════════════════════════

function _findEntryPositionCandidates(entry) {
  return db.transactions
    .filter(t => t.symbol === entry.symbol && JOURNAL_OPEN_ACTIONS.includes(t.action) && t.id !== entry.transactionId)
    .sort((a, b) => (a.date || '').localeCompare(b.date || ''));
}

function _defaultEntryPositionMatch(entry, candidates) {
  if (entry.linkedOpenTransactionId && candidates.some(c => c.id === entry.linkedOpenTransactionId)) {
    return entry.linkedOpenTransactionId;
  }
  // Prefer whatever the position engine actually matched this close to.
  const { closedTrades } = buildPositions();
  const trade = closedTrades.find(ct => ct.closeTxn && ct.closeTxn.id === entry.transactionId);
  if (trade?.openDate) {
    const sameDate = candidates.filter(c => c.date === trade.openDate);
    if (sameDate.length) return sameDate[0].id;
  }
  // Otherwise fall back to the nearest candidate on or before this entry's date.
  const before = candidates.filter(c => (c.date || '') <= (entry.date || ''));
  if (before.length) return before[before.length - 1].id;
  return candidates.length ? candidates[candidates.length - 1].id : null;
}

const JOURNAL_MAX_ENTRY_LOTS = 3; // "2 or 3 dropdowns" — a sell rarely spans more entry lots than that

function renderJournalEntryPositionSection() {
  const card = document.getElementById('journalEntryPositionCard');
  if (!currentJournalEntry || !JOURNAL_CLOSE_ACTIONS.includes(currentJournalEntry.action)) {
    card.style.display = 'none';
    return;
  }

  const candidates = _findEntryPositionCandidates(currentJournalEntry);
  if (candidates.length === 0) {
    card.style.display = 'none';
    return;
  }
  card.style.display = '';

  // Reuse whatever the user already linked (supports the old single-id shape too), else seed
  // with just the one best-guess default lot — additional lots are added manually via the button.
  let ids = Array.isArray(currentJournalEntry.linkedOpenTransactionIds)
    ? currentJournalEntry.linkedOpenTransactionIds.filter(id => candidates.some(c => c.id === id))
    : [];
  if (!ids.length) {
    const defaultId = _defaultEntryPositionMatch(currentJournalEntry, candidates);
    ids = defaultId ? [defaultId] : [];
  }
  currentJournalEntry.linkedOpenTransactionIds = ids;
  currentJournalEntry.linkedOpenTransactionId = ids[0] || null; // kept in sync for the Trades-view pairing lookup

  _renderEntryPositionRows(candidates);
}

function _entryPositionRowHtml(candidates, selectedId, rowIdx) {
  const options = candidates.map(c => {
    const label = esc(`${c.date || '—'} · ${c.action} · qty ${c.quantity} · $${(c.price || 0).toFixed(2)}`);
    return `<option value="${esc(c.id)}" ${c.id === selectedId ? 'selected' : ''}>${label}</option>`;
  }).join('');
  const removeBtn = rowIdx > 0
    ? `<button onclick="removeJournalEntryPositionRow(${rowIdx})" type="button" title="Remove this entry lot" style="background:none;border:none;color:var(--text2);cursor:pointer;font-size:14px;line-height:1;padding:0 4px;">&times;</button>`
    : '<span style="width:22px;"></span>';
  return `
    <div style="display:flex;gap:6px;align-items:center;margin-bottom:6px;">
      <select onchange="onJournalEntryPositionPick(${rowIdx}, this.value)" style="flex:1;font-size:11px;padding:3px 6px;background:var(--bg3);border:1px solid var(--border);border-radius:4px;color:var(--text0);">
        ${options}
      </select>
      ${removeBtn}
    </div>`;
}

function _renderEntryPositionRows(candidates) {
  const rows = document.getElementById('journalEntryPositionRows');
  const ids = currentJournalEntry.linkedOpenTransactionIds || [];
  rows.innerHTML = ids.map((id, i) => _entryPositionRowHtml(candidates, id, i)).join('');

  const addBtn = document.getElementById('journalEntryPositionAddBtn');
  const canAdd = ids.length < JOURNAL_MAX_ENTRY_LOTS && ids.length < candidates.length;
  addBtn.style.display = canAdd ? '' : 'none';

  _renderEntryPositionSummary();
}

function onJournalEntryPositionPick(rowIdx, value) {
  if (!currentJournalEntry || !value) return;
  currentJournalEntry.linkedOpenTransactionIds[rowIdx] = value;
  currentJournalEntry.linkedOpenTransactionId = currentJournalEntry.linkedOpenTransactionIds[0] || null;
  _renderEntryPositionSummary();
}

function addJournalEntryPositionRow() {
  if (!currentJournalEntry) return;
  const candidates = _findEntryPositionCandidates(currentJournalEntry);
  const ids = currentJournalEntry.linkedOpenTransactionIds || [];
  if (ids.length >= JOURNAL_MAX_ENTRY_LOTS || ids.length >= candidates.length) return;
  const unused = candidates.find(c => !ids.includes(c.id));
  if (!unused) return;
  ids.push(unused.id);
  _renderEntryPositionRows(candidates);
}

function removeJournalEntryPositionRow(rowIdx) {
  if (!currentJournalEntry) return;
  const ids = currentJournalEntry.linkedOpenTransactionIds || [];
  if (ids.length <= 1) return;
  ids.splice(rowIdx, 1);
  currentJournalEntry.linkedOpenTransactionId = ids[0] || null;
  _renderEntryPositionRows(_findEntryPositionCandidates(currentJournalEntry));
}

function _renderEntryPositionSummary() {
  const el = document.getElementById('journalEntryPositionSummary');
  const ids = (currentJournalEntry.linkedOpenTransactionIds || []).filter(Boolean);
  if (!ids.length) {
    el.innerHTML = '<em style="opacity:0.6;">No matching open trade found.</em>';
    return;
  }

  const { closedTrades } = buildPositions();
  const trade = closedTrades.find(ct => ct.closeTxn && ct.closeTxn.id === currentJournalEntry.transactionId);
  const pnlLine = trade
    ? `<div style="margin-top:4px;"><span style="color:var(--text2);">Net P&amp;L (this close):</span> <strong style="color:${trade.netPnl >= 0 ? 'var(--green)' : 'var(--red)'};">${trade.netPnl >= 0 ? '+' : ''}$${trade.netPnl.toFixed(2)}</strong></div>`
    : '';

  let totalQty = 0, totalCost = 0;
  const lotLines = ids.map(id => {
    const openTxn = db.transactions.find(t => t.id === id);
    if (!openTxn) return '';
    const qty = Number(openTxn.quantity || 0);
    const price = Number(openTxn.price || 0);
    totalQty += qty;
    totalCost += qty * price;
    const openEntry = db.journalEntries.find(e => e.transactionId === id);
    return `
      <div style="margin-bottom:4px;">
        <div><span style="color:var(--text2);">Opened:</span> ${esc(openTxn.date)} · ${esc(openTxn.action)} · qty ${qty} @ $${price.toFixed(2)}</div>
        ${openEntry?.notes
          ? `<div style="font-size:12px;color:var(--text2);">${esc(openEntry.notes.slice(0, 120))}${openEntry.notes.length > 120 ? '…' : ''}</div>`
          : ''}
      </div>`;
  }).join('<div style="border-top:1px solid var(--border);margin:4px 0;"></div>');

  const avgLine = ids.length > 1 && totalQty
    ? `<div style="margin-top:4px;"><span style="color:var(--text2);">Combined:</span> qty ${totalQty} @ avg $${(totalCost / totalQty).toFixed(2)}</div>`
    : '';

  el.innerHTML = lotLines + avgLine + pnlLine;
}

// ════════════════════════════════════════════════════════
// PAIRED LEGS — group the legs of a multi-leg position (vertical, condor,
// strangle, stock + covered call…). Members share entry.legGroupId; saving
// also copies the chosen strategy to every leg in the group.
// ════════════════════════════════════════════════════════
let journalLegDraft = []; // entry ids selected in the open modal, applied on Save

function _legGroupMembers(entry) {
  if (!entry?.legGroupId) return [entry].filter(Boolean);
  return db.journalEntries.filter(e => e.legGroupId === entry.legGroupId);
}

function _legLabel(e) {
  const abbr = { 'Buy to Open': 'BTO', 'Sell to Open': 'STO', 'Buy to Close': 'BTC', 'Sell to Close': 'STC' }[e.action] || e.action;
  const opt = _entryOptionType(e);
  const contract = e.strike != null
    ? `$${Number(e.strike).toFixed(2)} ${opt ? opt[0].toUpperCase() : ''}${e.expiry ? ' exp ' + e.expiry : ''}`
    : 'shares';
  return `${e.date || '—'} · ${abbr} · ${e.underlying || e.symbol} ${contract} · qty ${e.quantity} @ $${(e.price || 0).toFixed(2)}`;
}

// Same-underlying entries, closest date first (legs of one spread are normally on the same day).
function _legCandidates(entry) {
  const und = entry.underlying || entry.symbol;
  const t0 = new Date(entry.date || 0).getTime();
  return db.journalEntries
    .filter(e => e !== entry && (e.underlying || e.symbol) === und)
    .sort((a, b) => Math.abs(new Date(a.date || 0) - t0) - Math.abs(new Date(b.date || 0) - t0)
      || (a.date || '').localeCompare(b.date || ''));
}

function renderJournalLegRows() {
  if (!currentJournalEntry) return;
  const candidates = _legCandidates(currentJournalEntry);
  const rows = document.getElementById('journalLegRows');
  const hint = document.getElementById('journalLegHint');
  const addBtn = document.getElementById('journalLegAddBtn');

  rows.innerHTML = journalLegDraft.map((id, i) => {
    const options = candidates.map(c =>
      `<option value="${esc(c.id)}" ${c.id === id ? 'selected' : ''} ${c.id !== id && journalLegDraft.includes(c.id) ? 'disabled' : ''}>${esc(_legLabel(c))}</option>`
    ).join('');
    return `
      <div style="display:flex;gap:6px;align-items:center;margin-bottom:6px;">
        <select onchange="onJournalLegPick(${i}, this.value)" style="flex:1;min-width:0;font-size:11px;padding:4px 6px;background:var(--bg2);border:1px solid var(--border);border-radius:4px;color:var(--text0);">${options}</select>
        <button onclick="removeJournalLegRow(${i})" type="button" title="Unpair this leg" style="background:none;border:none;color:var(--text2);cursor:pointer;font-size:14px;line-height:1;padding:0 4px;">&times;</button>
      </div>`;
  }).join('');

  addBtn.style.display = journalLegDraft.length < candidates.length ? '' : 'none';
  if (!candidates.length) {
    hint.innerHTML = `<em style="opacity:0.6;">No other ${currentJournalEntry.underlying || currentJournalEntry.symbol} entries to pair with.</em>`;
  } else if (!journalLegDraft.length) {
    hint.innerHTML = '<em style="opacity:0.6;">Single leg. Use “+ Pair Leg” to link the other side of a spread or multi-leg position.</em>';
  } else {
    hint.textContent = 'On save, all paired legs get this entry\'s strategy.';
  }
}

function addJournalLegRow() {
  if (!currentJournalEntry) return;
  const next = _legCandidates(currentJournalEntry).find(c => !journalLegDraft.includes(c.id));
  if (!next) return;
  journalLegDraft.push(next.id);
  renderJournalLegRows();
}

function onJournalLegPick(idx, value) {
  if (!value) return;
  journalLegDraft[idx] = value;
  renderJournalLegRows();
}

function removeJournalLegRow(idx) {
  journalLegDraft.splice(idx, 1);
  renderJournalLegRows();
}

function _applyJournalLegs() {
  const entry = currentJournalEntry;
  const selected = [...new Set(journalLegDraft)]
    .map(id => db.journalEntries.find(e => e.id === id))
    .filter(Boolean);
  const members = [entry, ...selected];
  const touchedGroups = new Set(members.map(e => e.legGroupId).filter(Boolean));

  // Legs removed from this entry's group leave it.
  for (const e of _legGroupMembers(entry)) {
    if (!members.includes(e)) e.legGroupId = null;
  }

  if (selected.length) {
    const gid = entry.legGroupId || ('legs_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6));
    for (const e of members) {
      e.legGroupId = gid;
      if (entry.strategy) journalSet(e, { strategy: entry.strategy }, entry.updatedAt);
      e.updatedAt = entry.updatedAt;
    }
  } else {
    entry.legGroupId = null;
  }

  // A leg pulled out of another group can leave that group with a single member — dissolve it.
  for (const gid of touchedGroups) {
    const left = db.journalEntries.filter(e => e.legGroupId === gid);
    if (left.length === 1) left[0].legGroupId = null;
  }
}

function closeJournalModal() {
  document.getElementById('journalModal').style.display = 'none';
  document.removeEventListener('paste', handleJournalPaste);
  currentJournalEntry = null;
  journalLegDraft = [];
}

function updateJournalSummary() {
  if (!currentJournalEntry) return;
  const e = currentJournalEntry;
  const symbol = e.underlying || e.symbol;
  const strikeExp = e.strike
    ? ` ${_entryOptionType(e).toUpperCase()} $${Number(e.strike).toFixed(2)}${e.expiry ? ' exp ' + e.expiry : ''}`
    : '';
  const summary = `
    <div style="margin-bottom:12px;"><strong>${esc(symbol)}${esc(strikeExp)}</strong></div>
    <div><strong>Action:</strong> ${esc(e.action)}</div>
    <div><strong>Quantity:</strong> ${esc(e.quantity)}</div>
    <div><strong>Price:</strong> $${(e.price || 0).toFixed(2)}</div>
    <div><strong>Date:</strong> ${esc(e.date)}</div>
    <div><strong>Total Value:</strong> $${((e.quantity || 0) * (e.price || 0)).toFixed(2)}</div>
  `;
  document.getElementById('journalSummary').innerHTML = summary;
}

function renderJournalScreenshots() {
  if (!currentJournalEntry) return;
  const preview = document.getElementById('journalImagePreview');
  const screenshots = journalShotDraft;

  if (screenshots.length === 0) {
    preview.innerHTML = '';
    return;
  }

  preview.innerHTML = screenshots.map((img, idx) => `
    <div style="position:relative;width:80px;height:80px;">
      <img src="${safeImgSrc(img)}" alt="Screenshot" style="width:100%;height:100%;object-fit:cover;border-radius:4px;border:1px solid var(--border);" />
      <button onclick="removeJournalScreenshot(${idx})" style="position:absolute;top:-8px;right:-8px;width:24px;height:24px;border-radius:50%;background:var(--red);color:#fff;border:none;cursor:pointer;font-size:12px;">×</button>
    </div>
  `).join('');
}

function handleJournalImageUpload(event) {
  const files = event.target.files;
  if (!files || !currentJournalEntry) return;

  addJournalScreenshotsFromFiles(files);
  event.target.value = '';
}

function addJournalScreenshotsFromFiles(files) {
  if (!files || !currentJournalEntry) return;

  for (const file of files) {
    if (!file || !String(file.type || '').startsWith('image/')) continue;
    const reader = new FileReader();
    reader.onload = (e) => {
      journalShotDraft.push(e.target.result);
      renderJournalScreenshots();
    };
    reader.readAsDataURL(file);
  }
}

function handleJournalPaste(event) {
  if (!currentJournalEntry || !event || !event.clipboardData) return;
  const items = Array.from(event.clipboardData.items || []);
  const imageFiles = items
    .filter(item => item && item.kind === 'file' && String(item.type || '').startsWith('image/'))
    .map(item => item.getAsFile())
    .filter(Boolean);

  if (!imageFiles.length) return;
  event.preventDefault();
  addJournalScreenshotsFromFiles(imageFiles);
}

function removeJournalScreenshot(idx) {
  journalShotDraft.splice(idx, 1);
  renderJournalScreenshots();
}

function saveJournalEntry() {
  if (!currentJournalEntry) return;
  const picked = document.getElementById('journalStrategy').value;
  const strategy = picked === 'Other' ? document.getElementById('journalStrategyCustom').value : picked;
  journalSet(currentJournalEntry, { notes: document.getElementById('journalNotes').value, strategy, screenshots: journalShotDraft });
  _applyJournalLegs();
  saveDB(db);
  savedToast('Order note');
  closeJournalModal();
  renderJournal();
}

function handleStrategyChange() {
  const strategySelect = document.getElementById('journalStrategy');
  const customInput = document.getElementById('journalStrategyCustom');
  if (strategySelect.value === 'Other') {
    customInput.style.display = 'block';
    customInput.focus();
  } else {
    customInput.style.display = 'none';
  }
}

async function fetchAndRenderPriceChart() {
  if (!currentJournalEntry) return;

  const symbol = currentJournalEntry.underlying || currentJournalEntry.symbol;
  const tradeDate = currentJournalEntry.date;

  try {
    const prices = await fetchHistoricalPrices(symbol, tradeDate);
    renderPriceChart(prices, tradeDate, currentJournalEntry.price);
  } catch (error) {
    const container = document.getElementById('journalChartContainer');
    container.innerHTML = `<div style="color:var(--red);text-align:center;padding:20px;">Error loading price chart: ${esc(error.message)}</div>`;
  }
}

async function fetchHistoricalPrices(symbol, tradeDate, endDateOverride) {
  const apiKey = 'lF1AaokGHOg3gJsrviJledCLIUIz2QnI';
  const startDate = new Date(tradeDate);
  startDate.setDate(startDate.getDate() - 20);
  const endDate = endDateOverride ? new Date(endDateOverride) : new Date(tradeDate);
  endDate.setDate(endDate.getDate() + (endDateOverride ? 5 : 30));

  const url = `https://www.alphavantage.co/query?function=TIME_SERIES_DAILY&symbol=${symbol}&apikey=${apiKey}&outputsize=full`;

  const response = await fetch(url);
  if (!response.ok) throw new Error('Failed to fetch price data');

  const data = await response.json();
  if (data['Error Message']) throw new Error(data['Error Message']);

  const timeSeries = data['Time Series (Daily)'] || {};
  const prices = [];

  for (const [dateStr, ohlc] of Object.entries(timeSeries)) {
    const currentDate = new Date(dateStr);
    if (currentDate >= startDate && currentDate <= endDate) {
      prices.push({
        date: dateStr,
        open: parseFloat(ohlc['1. open']),
        high: parseFloat(ohlc['2. high']),
        low: parseFloat(ohlc['3. low']),
        close: parseFloat(ohlc['4. close']),
        volume: parseInt(ohlc['5. volume']),
      });
    }
  }

  return prices.sort((a, b) => new Date(a.date) - new Date(b.date));
}

function renderPriceChart(prices, tradeDate, tradePrice) {
  const container = document.getElementById('journalChartContainer');

  if (!prices || prices.length === 0) {
    container.innerHTML = '<div style="color:var(--text2);text-align:center;padding:20px;">No price data available for this period.</div>';
    return;
  }

  const width = container.offsetWidth;
  const height = 300;
  const padding = 40;
  const chartWidth = width - padding * 2;
  const chartHeight = height - padding * 2;

  const minPrice = Math.min(...prices.map(p => p.low));
  const maxPrice = Math.max(...prices.map(p => p.high));
  const priceRange = maxPrice - minPrice;

  const xScale = chartWidth / (prices.length - 1 || 1);
  const yScale = chartHeight / (priceRange || 1);

  let svg = `<svg width="${width}" height="${height}" style="background:var(--bg1);border-radius:4px;">`;

  // Axes
  svg += `<line x1="${padding}" y1="${height - padding}" x2="${width - padding}" y2="${height - padding}" stroke="var(--border)" stroke-width="1"/>`;
  svg += `<line x1="${padding}" y1="${padding}" x2="${padding}" y2="${height - padding}" stroke="var(--border)" stroke-width="1"/>`;

  // Price line
  for (let i = 0; i < prices.length - 1; i++) {
    const x1 = padding + i * xScale;
    const y1 = height - padding - (prices[i].close - minPrice) * yScale;
    const x2 = padding + (i + 1) * xScale;
    const y2 = height - padding - (prices[i + 1].close - minPrice) * yScale;
    svg += `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="var(--accent)" stroke-width="2"/>`;
  }

  // Trade entry marker
  const tradeIdx = prices.findIndex(p => p.date === tradeDate);
  if (tradeIdx >= 0 && tradePrice) {
    const x = padding + tradeIdx * xScale;
    const y = height - padding - (tradePrice - minPrice) * yScale;
    svg += `<circle cx="${x}" cy="${y}" r="5" fill="var(--green)" stroke="#fff" stroke-width="2"/>`;
    svg += `<text x="${x}" y="${y - 15}" text-anchor="middle" font-size="12" fill="var(--text1)">Entry: $${tradePrice.toFixed(2)}</text>`;
  }

  svg += `</svg>`;
  container.innerHTML = svg;
}

// Full-size viewer. An overlay instead of window.open — browsers block
// top-level navigation to data: URLs, which is how screenshots are stored.
function jrOpenScreenshot(src) {
  if (!src) return;
  const overlay = document.createElement('div');
  overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.85);display:flex;align-items:center;justify-content:center;z-index:10000;cursor:zoom-out;padding:16px;';
  const img = document.createElement('img');
  img.src = src;
  img.style.cssText = 'max-width:100%;max-height:100%;border-radius:4px;box-shadow:0 4px 24px rgba(0,0,0,0.5);';
  overlay.appendChild(img);
  const close = () => { overlay.remove(); document.removeEventListener('keydown', onKey, true); };
  const onKey = ev => { if (ev.key === 'Escape') { ev.stopImmediatePropagation(); close(); } };   // keep the window underneath open
  overlay.addEventListener('click', close);
  document.addEventListener('keydown', onKey, true);
  document.body.appendChild(overlay);
}

// ════════════════════════════════════════════════════════
// TRADE MODAL — price chart (open → close span)
// ════════════════════════════════════════════════════════

async function _fetchTradeChart(symbol, openDate, openPrice, closeDate, closePrice) {
  const container = document.getElementById('tradeChartContainer'), asked = currentTradeEntry;
  container.innerHTML = '<div style="color:var(--text2);text-align:center;padding:20px;font-size:12px;">Loading chart…</div>';
  try {
    const prices = await fetchHistoricalPrices(symbol, openDate, closeDate);
    if (asked !== currentTradeEntry) return;   // another trade was opened meanwhile
    _renderTradeChart(container, prices, openDate, openPrice, closeDate, closePrice);
  } catch (err) {
    container.innerHTML = `<div style="color:var(--red);text-align:center;padding:20px;font-size:12px;">Chart unavailable: ${esc(err.message)}</div>`;
  }
}

function _renderTradeChart(container, prices, openDate, openPrice, closeDate, closePrice) {
  if (!prices || prices.length === 0) {
    container.innerHTML = '<div style="color:var(--text2);text-align:center;padding:20px;font-size:12px;">No price data available.</div>';
    return;
  }
  const width  = container.offsetWidth || 400;
  const height = 220;
  const pad    = 40;
  const cw = width - pad * 2, ch = height - pad * 2;

  const minP   = Math.min(...prices.map(p => p.low));
  const maxP   = Math.max(...prices.map(p => p.high));
  const pRange = maxP - minP || 1;
  const xS     = cw / ((prices.length - 1) || 1);
  const yS     = ch / pRange;
  const px     = (p) => pad + prices.indexOf(p) * xS;
  const py     = (v) => height - pad - (v - minP) * yS;

  let svg = `<svg width="${width}" height="${height}" style="background:var(--bg1);border-radius:4px;">`;
  svg += `<line x1="${pad}" y1="${height-pad}" x2="${width-pad}" y2="${height-pad}" stroke="var(--border)" stroke-width="1"/>`;
  svg += `<line x1="${pad}" y1="${pad}" x2="${pad}" y2="${height-pad}" stroke="var(--border)" stroke-width="1"/>`;

  for (let i = 0; i < prices.length - 1; i++) {
    const x1 = pad + i * xS, y1 = py(prices[i].close);
    const x2 = pad + (i+1) * xS, y2 = py(prices[i+1].close);
    svg += `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="var(--accent)" stroke-width="2"/>`;
  }

  const openIdx = prices.findIndex(p => p.date === openDate);
  if (openIdx >= 0 && openPrice) {
    const x = pad + openIdx * xS, y = py(openPrice);
    svg += `<circle cx="${x}" cy="${y}" r="5" fill="var(--accent)" stroke="#fff" stroke-width="2"/>`;
    svg += `<text x="${x}" y="${y - 10}" text-anchor="middle" font-size="10" fill="var(--accent)">Entry</text>`;
  }

  const closeIdx = prices.findIndex(p => p.date === closeDate);
  const pnl = currentTradeEntry?.row.t.netPnl || 0;
  if (closeIdx >= 0) {
    const closeY = closePrice ? py(closePrice) : py(prices[closeIdx].close);
    const exitColor = pnl >= 0 ? 'var(--green)' : 'var(--red)';
    const x = pad + closeIdx * xS;
    svg += `<circle cx="${x}" cy="${closeY}" r="5" fill="${exitColor}" stroke="#fff" stroke-width="2"/>`;
    svg += `<text x="${x}" y="${closeY - 10}" text-anchor="middle" font-size="10" fill="${exitColor}">Exit</text>`;
  }

  svg += '</svg>';
  container.innerHTML = svg;
}

