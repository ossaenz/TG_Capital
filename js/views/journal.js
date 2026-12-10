// ════════════════════════════════════════════════════════
// TRADING JOURNAL
// ════════════════════════════════════════════════════════
let currentJournalEntry = null;
let journalChartInstance = null;
let journalViewMode = 'entries'; // 'entries' | 'trades'
let currentTradeEntry = null;    // { trade, closeEntry, openEntry }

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
function _autoNoteForOutcome(entry) {
  if (!['Expired', 'Assigned', 'Exercised'].includes(entry.action)) return null;
  const { closedTrades } = buildPositions();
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
  document.getElementById('jvBtnEntries')?.classList.toggle('active', mode === 'entries');
  document.getElementById('jvBtnTrades')?.classList.toggle('active',  mode === 'trades');
  const fe = document.getElementById('jvFilterEntries');
  const ft = document.getElementById('jvFilterTrades');
  if (fe) fe.style.display = mode === 'entries' ? 'flex' : 'none';
  if (ft) ft.style.display = mode === 'trades'  ? 'flex' : 'none';
  renderJournal();
}

function renderJournal() {
  // Backfill strategy and mechanical-outcome notes on entries that don't have them yet
  let backfilled = 0;
  for (const e of db.journalEntries) {
    if (!e.strategy) {
      const s = inferStrategy(e);
      if (s) { e.strategy = s; backfilled++; }
    } else if (e.strategy === 'Stock Buy' || e.strategy === 'Stock Sale') {
      // Earlier imports labelled assignment / called-away share legs as plain buys/sales.
      const s = _detectAssignmentStrategy(e);
      if (s) { e.strategy = s; backfilled++; }
    }
    if (!e.notes) {
      const n = _autoNoteForOutcome(e);
      if (n) { e.notes = n; backfilled++; }
    }
  }
  if (backfilled > 0) saveDB(db);
  if (journalViewMode === 'trades') { renderJournalTrades(); return; }
  _renderJournalEntries();
}

function journalQuickRange(range) {
  const now = new Date();
  if (range === 'ytd') {
    document.getElementById('journalDateStart').value = `${now.getFullYear()}-01-01`;
    document.getElementById('journalDateEnd').value = now.toISOString().slice(0, 10);
  }
  renderJournal();
}

function resetJournalFilter() {
  document.getElementById('journalDateStart').value = '';
  document.getElementById('journalDateEnd').value = '';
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
      ? `<div style="margin-top:8px;font-size:11px;color:var(--accent);">🔗 Paired with ${otherLegs.map(l => _legLabel(l).split(' · ').slice(1, 3).join(' ')).join(', ')}</div>`
      : '';

    return `<div style="background:var(--bg2);border:1px solid var(--border);border-radius:6px;padding:16px;cursor:pointer;transition:all 0.2s;" onclick="openJournalEntry(${jsq(entry.id)})" onmouseover="this.style.borderColor='var(--accent)'" onmouseout="this.style.borderColor='var(--border)'">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
        <div style="font-family:var(--mono);font-weight:700;font-size:14px;color:var(--accent);">${esc(symbol)}</div>
        ${entry.strategy ? `<div style="background:var(--accent-dim);color:var(--accent);padding:3px 8px;border-radius:3px;font-size:10px;font-weight:700;">${esc(entry.strategy)}</div>` : ''}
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

function renderJournalTrades() {
  const { closedTrades } = buildPositions();

  const search     = (document.getElementById('jtSearch')?.value    || '').toUpperCase();
  const dateStart  = document.getElementById('jtDateStart')?.value  || '';
  const dateEnd    = document.getElementById('jtDateEnd')?.value    || '';
  const closeType  = document.getElementById('jtCloseType')?.value  || '';
  const instrument = document.getElementById('jtInstrument')?.value || '';
  const sortBy     = document.getElementById('jtSort')?.value       || 'date-desc';

  let trades = closedTrades.filter(t => {
    if (dateStart && (t.closeDate || '') < dateStart) return false;
    if (dateEnd   && (t.closeDate || '') > dateEnd)   return false;
    if (search) {
      const sym = (t.underlying || t.symbol || '').toUpperCase();
      if (!sym.includes(search)) return false;
    }
    if (closeType  && t.via !== closeType)                               return false;
    if (instrument === 'option' && t.instrument !== 'option')            return false;
    if (instrument === 'stock'  && t.instrument === 'option')            return false;
    return true;
  });

  if      (sortBy === 'date-desc')  trades.sort((a, b) => (b.closeDate||'').localeCompare(a.closeDate||''));
  else if (sortBy === 'date-asc')   trades.sort((a, b) => (a.closeDate||'').localeCompare(b.closeDate||''));
  else if (sortBy === 'pnl-best')   trades.sort((a, b) => (b.netPnl||0) - (a.netPnl||0));
  else if (sortBy === 'pnl-worst')  trades.sort((a, b) => (a.netPnl||0) - (b.netPnl||0));
  else if (sortBy === 'symbol')     trades.sort((a, b) => (a.underlying||a.symbol||'').localeCompare(b.underlying||b.symbol||''));
  else if (sortBy === 'days')       trades.sort((a, b) => _jtDays(b) - _jtDays(a));

  window._jtTrades = trades;

  const container = document.getElementById('journalContainer');
  if (trades.length === 0) {
    container.innerHTML = '<div style="grid-column:1/-1;text-align:center;color:var(--text2);padding:40px;">No completed trades found.</div>';
    return;
  }

  container.innerHTML = trades.map((trade, idx) => {
    const sym      = trade.underlying || trade.symbol;
    const pnl      = trade.netPnl || 0;
    const pnlColor = pnl >= 0 ? 'var(--green)' : 'var(--red)';
    const pnlSign  = pnl >= 0 ? '+' : '';
    const days     = _jtDays(trade);

    const viaLabel = trade.via === 'expired' ? 'Expired' : trade.via === 'assigned' ? 'Assigned' : trade.via === 'exercised' ? 'Called Away' : 'Closed';
    const viaBg    = trade.via === 'expired'  ? 'var(--bg3)'  : trade.via === 'assigned' ? '#3c2c13'      : trade.via === 'exercised' ? '#1f2c1f'        : 'var(--accent-dim)';
    const viaColor = trade.via === 'expired'  ? 'var(--text2)': trade.via === 'assigned' ? 'var(--amber)' : trade.via === 'exercised' ? 'var(--green)'   : 'var(--accent)';

    const optDetail = trade.instrument === 'option'
      ? `${(trade.optionType||'').toUpperCase()} · $${trade.strike} · exp ${trade.expiry}`
      : `${trade.qty} share${trade.qty !== 1 ? 's' : ''}`;

    const strategy = _jtInferStrategy(trade);
    const closeEntry = _jtFindCloseEntry(trade);
    const openEntry  = _jtFindOpenEntry(trade);
    const noteText   = closeEntry?.notes || openEntry?.notes || '';
    const notePreview = noteText.slice(0, 80);
    const shots = (closeEntry?.screenshots?.length || 0) + (openEntry?.screenshots?.length || 0);

    return `<div style="background:var(--bg2);border:1px solid var(--border);border-radius:6px;padding:16px;cursor:pointer;transition:border-color 0.15s;" onclick="openTradeEntry(${idx})" onmouseover="this.style.borderColor='var(--accent)'" onmouseout="this.style.borderColor='var(--border)'">
      <div style="display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:8px;">
        <div>
          <div style="font-family:var(--mono);font-weight:700;font-size:15px;color:var(--accent);">${sym}</div>
          <div style="font-size:11px;color:var(--text2);margin-top:2px;">${optDetail}</div>
        </div>
        <div style="display:flex;gap:5px;flex-wrap:wrap;justify-content:flex-end;">
          ${strategy ? `<span style="background:var(--accent-dim);color:var(--accent);padding:2px 7px;border-radius:3px;font-size:10px;font-weight:700;">${esc(strategy)}</span>` : ''}
          <span style="background:${viaBg};color:${viaColor};padding:2px 7px;border-radius:3px;font-size:10px;font-weight:700;">${viaLabel}</span>
        </div>
      </div>

      <div style="display:flex;align-items:center;gap:8px;margin-bottom:10px;font-size:12px;color:var(--text1);">
        <span>${trade.openDate || '—'}</span>
        <span style="color:var(--text2);">→</span>
        <span>${trade.closeDate || '—'}</span>
        ${days !== null ? `<span style="background:var(--bg3);border:1px solid var(--border);padding:1px 6px;border-radius:3px;font-family:var(--mono);font-size:10px;color:var(--text2);">${days}d</span>` : ''}
      </div>

      <div style="display:grid;grid-template-columns:1fr 1fr;gap:5px;font-size:12px;color:var(--text1);margin-bottom:10px;">
        <div><span style="color:var(--text2);">Entry</span> <span style="font-family:var(--mono);">$${(trade.openPrice||0).toFixed(2)}</span></div>
        <div><span style="color:var(--text2);">Exit</span>  <span style="font-family:var(--mono);">$${(trade.closePrice||0).toFixed(2)}</span></div>
        <div><span style="color:var(--text2);">Qty</span>   <span style="font-family:var(--mono);">${trade.qty}</span></div>
        <div><span style="color:var(--text2);">P&amp;L</span>   <span style="font-family:var(--mono);font-weight:700;color:${pnlColor};">${pnlSign}$${Math.abs(pnl).toFixed(2)}</span></div>
      </div>

      <div style="border-top:1px solid var(--border);padding-top:8px;font-size:11px;color:var(--text2);line-height:1.4;max-height:38px;overflow:hidden;">
        ${notePreview ? esc(notePreview) + (noteText.length > 80 ? '…' : '') : '<em style="opacity:0.6;">No notes — click to add</em>'}
      </div>
      ${shots > 0 ? `<div style="margin-top:6px;font-size:11px;color:var(--accent);">📸 ${shots} screenshot${shots !== 1 ? 's' : ''}</div>` : ''}
    </div>`;
  }).join('');
}

function _jtDays(trade) {
  if (!trade.openDate || !trade.closeDate) return null;
  return Math.round((new Date(trade.closeDate) - new Date(trade.openDate)) / 86400000);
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

function _jtFindCloseEntry(trade) {
  if (!trade.closeTxn) return null;
  return db.journalEntries.find(e => e.transactionId === trade.closeTxn.id) || null;
}

function _jtFindOpenEntry(trade) {
  // Prefer the user's explicit pairing (set from the journal entry popup) over the heuristic.
  const closeEntry = _jtFindCloseEntry(trade);
  if (closeEntry?.linkedOpenTransactionId) {
    const linked = db.journalEntries.find(e => e.transactionId === closeEntry.linkedOpenTransactionId);
    if (linked) return linked;
  }
  if (!trade.openDate || !trade.symbol) return null;
  return db.journalEntries.find(e =>
    e.date === trade.openDate && e.symbol === trade.symbol && JOURNAL_OPEN_ACTIONS.includes(e.action)
  ) || null;
}

function openTradeEntry(idx) {
  const trade = (window._jtTrades || [])[idx];
  if (!trade) return;

  const closeEntry = _jtFindCloseEntry(trade);
  const openEntry  = _jtFindOpenEntry(trade);
  currentTradeEntry = { trade, closeEntry, openEntry };

  const sym      = trade.underlying || trade.symbol;
  const pnl      = trade.netPnl || 0;
  const pnlColor = pnl >= 0 ? 'var(--green)' : 'var(--red)';
  const pnlSign  = pnl >= 0 ? '+' : '';
  const days     = _jtDays(trade);
  const strategy = _jtInferStrategy(trade);

  const viaLabel     = trade.via === 'expired' ? 'Expired Worthless' : trade.via === 'assigned' ? 'Assigned' : trade.via === 'exercised' ? 'Called Away' : 'Closed';
  const isCredit     = (trade.openCredit || 0) > 0;
  const openActLabel = trade.instrument === 'option' ? (isCredit ? 'Sell to Open' : 'Buy to Open') : 'Buy';

  document.getElementById('tradeModalTitle').textContent = sym;
  const optDetail = trade.instrument === 'option'
    ? `${(trade.optionType||'').toUpperCase()} · $${trade.strike} · exp ${trade.expiry} · ${trade.qty} contract${trade.qty !== 1 ? 's' : ''} · ${viaLabel}`
    : `${trade.qty} share${trade.qty !== 1 ? 's' : ''} · ${viaLabel}`;
  document.getElementById('tradeModalSubtitle').textContent = optDetail;
  document.getElementById('tradeModalPnl').innerHTML =
    `<span style="color:${pnlColor};font-family:var(--mono);font-size:18px;font-weight:700;">${pnlSign}$${Math.abs(pnl).toFixed(2)}</span>` +
    (trade.basisDeferred ? `<div style="font-size:10px;color:var(--text2);text-align:right;margin-top:2px;">premium $${(trade.openCredit||0).toFixed(2)} → stock cost basis</div>` : '');

  document.getElementById('tradeTimeline').innerHTML = `
    <div style="font-size:10px;color:var(--text2);text-transform:uppercase;font-weight:700;letter-spacing:0.1em;margin-bottom:14px;">Trade Timeline</div>
    <div style="display:flex;align-items:flex-start;gap:10px;margin-bottom:6px;">
      <div style="display:flex;flex-direction:column;align-items:center;flex-shrink:0;padding-top:3px;">
        <div style="width:10px;height:10px;border-radius:50%;background:var(--accent);"></div>
        ${days !== null ? `<div style="width:2px;flex:1;min-height:28px;background:var(--border);margin:4px 0;"></div>` : ''}
      </div>
      <div style="flex:1;">
        <div style="font-size:10px;color:var(--text2);text-transform:uppercase;letter-spacing:0.08em;">Open · ${trade.openDate || '—'}</div>
        <div style="font-size:13px;color:var(--text0);font-weight:600;margin-top:1px;">${openActLabel} <span style="font-family:var(--mono);">@ $${(trade.openPrice||0).toFixed(2)}</span></div>
      </div>
    </div>
    ${days !== null ? `<div style="display:flex;align-items:center;gap:10px;margin-bottom:6px;">
      <div style="width:10px;flex-shrink:0;text-align:center;font-size:14px;color:var(--text2);">⋮</div>
      <div style="font-family:var(--mono);font-size:11px;color:var(--text2);">${days} day${days !== 1 ? 's' : ''} held</div>
    </div>` : ''}
    <div style="display:flex;align-items:flex-start;gap:10px;margin-bottom:16px;">
      <div style="width:10px;height:10px;border-radius:50%;background:${pnl >= 0 ? 'var(--green)' : 'var(--red)'};flex-shrink:0;margin-top:3px;"></div>
      <div style="flex:1;">
        <div style="font-size:10px;color:var(--text2);text-transform:uppercase;letter-spacing:0.08em;">Close · ${trade.closeDate || '—'}</div>
        <div style="font-size:13px;color:var(--text0);font-weight:600;margin-top:1px;">${trade.closeAction || viaLabel} <span style="font-family:var(--mono);">@ $${(trade.closePrice||0).toFixed(2)}</span></div>
      </div>
    </div>
    <div style="border-top:1px solid var(--border);padding-top:12px;display:grid;grid-template-columns:1fr 1fr;gap:6px;font-size:12px;color:var(--text1);">
      <div><span style="color:var(--text2);">Open P&amp;L:</span> <span style="font-family:var(--mono);">${isCredit ? '+' : '−'}$${Math.abs(trade.openCredit||0).toFixed(2)}</span></div>
      <div><span style="color:var(--text2);">Close cost:</span> <span style="font-family:var(--mono);">$${Math.abs(trade.closeCost||0).toFixed(2)}</span></div>
      <div><span style="color:var(--text2);">Fees:</span> <span style="font-family:var(--mono);">$${(trade.fees||0).toFixed(2)}</span></div>
      <div><span style="color:var(--text2);">Net P&amp;L:</span> <span style="font-family:var(--mono);font-weight:700;color:${pnlColor};">${pnlSign}$${pnl.toFixed(2)}</span></div>
    </div>
    ${strategy ? `<div style="margin-top:10px;"><span style="background:var(--accent-dim);color:var(--accent);padding:2px 8px;border-radius:3px;font-size:10px;font-weight:700;">${esc(strategy)}</span></div>` : ''}
  `;

  // Strategy selector
  const predefined = JOURNAL_STRATEGIES;
  const stratShow = closeEntry?.strategy || openEntry?.strategy || strategy || '';
  const tStratEl  = document.getElementById('tradeStrategy');
  const tCustomEl = document.getElementById('tradeStrategyCustom');
  if (stratShow && predefined.includes(stratShow)) {
    tStratEl.value = stratShow; tCustomEl.style.display = 'none';
  } else if (stratShow) {
    tStratEl.value = 'Other'; tCustomEl.value = stratShow; tCustomEl.style.display = 'block';
  } else {
    tStratEl.value = ''; tCustomEl.style.display = 'none';
  }

  // Open-leg notes (read-only)
  const openNoteBlock = document.getElementById('tradeOpenNoteBlock');
  const openNoteEl    = document.getElementById('tradeOpenNote');
  if (openEntry?.notes) {
    openNoteEl.textContent = openEntry.notes;
    openNoteBlock.style.display = '';
  } else {
    openNoteBlock.style.display = 'none';
  }

  document.getElementById('tradeNotes').value = closeEntry?.notes || '';
  _renderTradeScreenshots();
  _fetchTradeChart(sym, trade.openDate, trade.openPrice, trade.closeDate, trade.closePrice);

  document.getElementById('tradeModal').style.display = 'block';
  document.addEventListener('paste', handleTradePaste);
}

function closeTradeModal() {
  document.getElementById('tradeModal').style.display = 'none';
  document.removeEventListener('paste', handleTradePaste);
  currentTradeEntry = null;
}

function saveTradeNote() {
  if (!currentTradeEntry) return;
  const { closeEntry, openEntry } = currentTradeEntry;
  const target = closeEntry || openEntry;
  if (!target) { addLog('No journal entry found for this trade', 'warn'); return; }

  target.notes = document.getElementById('tradeNotes').value;
  const tStratEl  = document.getElementById('tradeStrategy');
  const tCustomEl = document.getElementById('tradeStrategyCustom');
  target.strategy   = tStratEl.value === 'Other' ? tCustomEl.value : tStratEl.value;
  target.updatedAt  = new Date().toISOString();

  saveDB(db);
  addLog('Trade notes saved', 'success');
  closeTradeModal();
  renderJournal();
}

function handleTradeStrategyChange() {
  const el = document.getElementById('tradeStrategy');
  const custom = document.getElementById('tradeStrategyCustom');
  custom.style.display = el.value === 'Other' ? 'block' : 'none';
  if (el.value === 'Other') custom.focus();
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
  if (!currentTradeEntry) return;
  const target = currentTradeEntry.closeEntry || currentTradeEntry.openEntry;
  if (!target) return;
  for (const file of files) {
    if (!file || !String(file.type||'').startsWith('image/')) continue;
    const reader = new FileReader();
    reader.onload = e => {
      if (!target.screenshots) target.screenshots = [];
      target.screenshots.push(e.target.result);
      _renderTradeScreenshots();
    };
    reader.readAsDataURL(file);
  }
}

function _renderTradeScreenshots() {
  if (!currentTradeEntry) return;
  const target = currentTradeEntry.closeEntry || currentTradeEntry.openEntry;
  const preview = document.getElementById('tradeImagePreview');
  if (!preview) return;
  const shots = target?.screenshots || [];
  preview.innerHTML = shots.map((img, idx) => `
    <div style="position:relative;width:80px;height:80px;">
      <img src="${safeImgSrc(img)}" alt="Screenshot" style="width:100%;height:100%;object-fit:cover;border-radius:4px;border:1px solid var(--border);">
      <button onclick="removeTradeScreenshot(${idx})" style="position:absolute;top:-8px;right:-8px;width:24px;height:24px;border-radius:50%;background:var(--red);color:#fff;border:none;cursor:pointer;font-size:12px;">×</button>
    </div>`).join('');
}

function removeTradeScreenshot(idx) {
  if (!currentTradeEntry) return;
  const target = currentTradeEntry.closeEntry || currentTradeEntry.openEntry;
  if (target?.screenshots) { target.screenshots.splice(idx, 1); _renderTradeScreenshots(); }
}

function openJournalEntry(entryId) {
  currentJournalEntry = db.journalEntries.find(e => e.id === entryId);
  if (!currentJournalEntry) return;

  document.getElementById('journalNotes').value = currentJournalEntry.notes || '';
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
      `<option value="${c.id}" ${c.id === id ? 'selected' : ''} ${c.id !== id && journalLegDraft.includes(c.id) ? 'disabled' : ''}>${_legLabel(c)}</option>`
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
      if (entry.strategy) e.strategy = entry.strategy;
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
    <div><strong>Quantity:</strong> ${e.quantity}</div>
    <div><strong>Price:</strong> $${(e.price || 0).toFixed(2)}</div>
    <div><strong>Date:</strong> ${e.date}</div>
    <div><strong>Total Value:</strong> $${((e.quantity || 0) * (e.price || 0)).toFixed(2)}</div>
  `;
  document.getElementById('journalSummary').innerHTML = summary;
}

function renderJournalScreenshots() {
  if (!currentJournalEntry) return;
  const preview = document.getElementById('journalImagePreview');
  const screenshots = currentJournalEntry.screenshots || [];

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
      if (!currentJournalEntry.screenshots) currentJournalEntry.screenshots = [];
      currentJournalEntry.screenshots.push(e.target.result);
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
  if (currentJournalEntry && currentJournalEntry.screenshots) {
    currentJournalEntry.screenshots.splice(idx, 1);
    renderJournalScreenshots();
  }
}

function saveJournalEntry() {
  if (!currentJournalEntry) return;
  currentJournalEntry.notes = document.getElementById('journalNotes').value;

  const strategySelect = document.getElementById('journalStrategy');
  const customInput = document.getElementById('journalStrategyCustom');
  if (strategySelect.value === 'Other') {
    currentJournalEntry.strategy = customInput.value || '';
  } else {
    currentJournalEntry.strategy = strategySelect.value || '';
  }

  currentJournalEntry.updatedAt = new Date().toISOString();
  _applyJournalLegs();
  saveDB(db);
  addLog('Journal entry saved', 'success');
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
    container.innerHTML = `<div style="color:var(--red);text-align:center;padding:20px;">Error loading price chart: ${error.message}</div>`;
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


// ════════════════════════════════════════════════════════
// JOURNAL REPORT - IRS AUDIT DOCUMENTATION
// ════════════════════════════════════════════════════════
function renderJournalReport() {
  const dateStart = document.getElementById('jrDateStart')?.value || '';
  const dateEnd = document.getElementById('jrDateEnd')?.value || '';

  let filtered = db.journalEntries.filter(e => {
    const date = e.date || e.createdAt;
    if (dateStart && date < dateStart) return false;
    if (dateEnd && date > dateEnd) return false;
    return true;
  });

  if (filtered.length === 0) {
    document.getElementById('journalReportContainer').innerHTML = '<div style="text-align:center;color:var(--text2);padding:40px;">No journal entries in this date range.</div>';
    return;
  }

  // Calculate metrics
  const byStrategy = {};
  const byTicker = {};
  const byAction = {};
  let totalNotes = 0;
  let withStrategy = 0;
  let withScreenshots = 0;

  for (const entry of filtered) {
    const strategy = entry.strategy || 'Unassigned';
    const ticker = entry.underlying || entry.symbol;
    const action = entry.action;

    if (!byStrategy[strategy]) byStrategy[strategy] = { count: 0, entries: [] };
    if (!byTicker[ticker]) byTicker[ticker] = { count: 0, entries: [] };
    if (!byAction[action]) byAction[action] = { count: 0 };

    byStrategy[strategy].count++;
    byStrategy[strategy].entries.push(entry);
    byTicker[ticker].count++;
    byTicker[ticker].entries.push(entry);
    byAction[action].count++;

    if (entry.notes) totalNotes++;
    if (entry.strategy) withStrategy++;
    if (entry.screenshots && entry.screenshots.length > 0) withScreenshots++;
  }

  let html = '';

  // KPIs
  html += `<div class="card" style="margin-bottom:16px;">
    <div class="card-header"><span class="card-title">Documentation Overview</span></div>
    <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:16px;padding:20px;">
      <div style="text-align:center;">
        <div style="font-size:24px;color:var(--accent);font-weight:700;">${filtered.length}</div>
        <div style="font-size:11px;color:var(--text2);text-transform:uppercase;margin-top:4px;">Total Trades</div>
      </div>
      <div style="text-align:center;">
        <div style="font-size:24px;color:var(--green);font-weight:700;">${withStrategy}</div>
        <div style="font-size:11px;color:var(--text2);text-transform:uppercase;margin-top:4px;">With Strategy</div>
      </div>
      <div style="text-align:center;">
        <div style="font-size:24px;color:var(--accent);font-weight:700;">${totalNotes}</div>
        <div style="font-size:11px;color:var(--text2);text-transform:uppercase;margin-top:4px;">With Notes</div>
      </div>
      <div style="text-align:center;">
        <div style="font-size:24px;color:var(--accent);font-weight:700;">${withScreenshots}</div>
        <div style="font-size:11px;color:var(--text2);text-transform:uppercase;margin-top:4px;">With Evidence</div>
      </div>
      <div style="text-align:center;">
        <div style="font-size:24px;color:var(--amber);font-weight:700;">${Object.keys(byStrategy).length}</div>
        <div style="font-size:11px;color:var(--text2);text-transform:uppercase;margin-top:4px;">Strategies Used</div>
      </div>
      <div style="text-align:center;">
        <div style="font-size:24px;color:var(--accent);font-weight:700;">${Object.keys(byTicker).length}</div>
        <div style="font-size:11px;color:var(--text2);text-transform:uppercase;margin-top:4px;">Tickers</div>
      </div>
    </div>
  </div>`;

  // By Strategy
  html += `<div class="card" style="margin-bottom:16px;">
    <div class="card-header"><span class="card-title">Trades by Strategy</span></div>
    <div class="tbl-wrap"><table style="width:100%;">
      <thead><tr style="background:var(--bg2);">
        <th style="padding:12px;text-align:left;font-size:11px;font-weight:700;color:var(--text2);text-transform:uppercase;">Strategy</th>
        <th style="padding:12px;text-align:right;">Count</th>
        <th style="padding:12px;text-align:right;">With Notes %</th>
        <th style="padding:12px;text-align:right;">With Evidence %</th>
      </tr></thead>
      <tbody>`;

  Object.keys(byStrategy).sort((a, b) => byStrategy[b].count - byStrategy[a].count).forEach(strategy => {
    const data = byStrategy[strategy];
    const notesCount = data.entries.filter(e => e.notes).length;
    const screenshotCount = data.entries.filter(e => e.screenshots && e.screenshots.length > 0).length;
    html += `<tr style="border-bottom:1px solid var(--border);">
      <td style="padding:12px;"><strong>${esc(strategy)}</strong></td>
      <td style="padding:12px;text-align:right;color:var(--accent);font-weight:700;">${data.count}</td>
      <td style="padding:12px;text-align:right;color:var(--text1);">${((notesCount/data.count)*100).toFixed(0)}%</td>
      <td style="padding:12px;text-align:right;color:var(--text1);">${((screenshotCount/data.count)*100).toFixed(0)}%</td>
    </tr>`;
  });

  html += `</tbody></table></div></div>`;

  // By Ticker
  html += `<div class="card" style="margin-bottom:16px;">
    <div class="card-header"><span class="card-title">Trades by Ticker</span></div>
    <div class="tbl-wrap"><table style="width:100%;">
      <thead><tr style="background:var(--bg2);">
        <th style="padding:12px;text-align:left;font-size:11px;font-weight:700;color:var(--text2);text-transform:uppercase;">Ticker</th>
        <th style="padding:12px;text-align:right;">Count</th>
        <th style="padding:12px;text-align:right;">Documented %</th>
      </tr></thead>
      <tbody>`;

  Object.keys(byTicker).sort((a, b) => byTicker[b].count - byTicker[a].count).forEach(ticker => {
    const data = byTicker[ticker];
    const documented = data.entries.filter(e => e.strategy || e.notes).length;
    html += `<tr style="border-bottom:1px solid var(--border);">
      <td style="padding:12px;"><strong>${ticker}</strong></td>
      <td style="padding:12px;text-align:right;color:var(--accent);font-weight:700;">${data.count}</td>
      <td style="padding:12px;text-align:right;color:var(--text1);">${((documented/data.count)*100).toFixed(0)}%</td>
    </tr>`;
  });

  html += `</tbody></table></div></div>`;

  // By Action Type
  html += `<div class="card" style="margin-bottom:16px;">
    <div class="card-header"><span class="card-title">Trades by Action Type</span></div>
    <div class="tbl-wrap"><table style="width:100%;">
      <thead><tr style="background:var(--bg2);">
        <th style="padding:12px;text-align:left;font-size:11px;font-weight:700;color:var(--text2);text-transform:uppercase;">Action</th>
        <th style="padding:12px;text-align:right;">Count</th>
        <th style="padding:12px;text-align:right;">% of Total</th>
      </tr></thead>
      <tbody>`;

  Object.keys(byAction).sort((a, b) => byAction[b].count - byAction[a].count).forEach(action => {
    const count = byAction[action].count;
    html += `<tr style="border-bottom:1px solid var(--border);">
      <td style="padding:12px;"><strong>${esc(action)}</strong></td>
      <td style="padding:12px;text-align:right;color:var(--accent);font-weight:700;">${count}</td>
      <td style="padding:12px;text-align:right;color:var(--text1);">${((count/filtered.length)*100).toFixed(1)}%</td>
    </tr>`;
  });

  html += `</tbody></table></div></div>`;

  // Recent Trades with Documentation
  html += `<div class="card">
    <div class="card-header"><span class="card-title">Recent Trade Documentation Timeline</span></div>
    <div class="tbl-wrap"><table style="width:100%;font-size:12px;">
      <thead><tr style="background:var(--bg2);">
        <th style="padding:10px;text-align:left;font-size:10px;font-weight:700;color:var(--text2);text-transform:uppercase;width:80px;">Date</th>
        <th style="padding:10px;text-align:left;font-size:10px;font-weight:700;color:var(--text2);text-transform:uppercase;">Ticker</th>
        <th style="padding:10px;text-align:left;font-size:10px;font-weight:700;color:var(--text2);text-transform:uppercase;">Strategy</th>
        <th style="padding:10px;text-align:left;font-size:10px;font-weight:700;color:var(--text2);text-transform:uppercase;">Action</th>
        <th style="padding:10px;text-align:left;font-size:10px;font-weight:700;color:var(--text2);text-transform:uppercase;">Notes</th>
        <th style="padding:10px;text-align:left;font-size:10px;font-weight:700;color:var(--text2);text-transform:uppercase;">Evidence</th>
      </tr></thead>
      <tbody>`;

  filtered.sort((a, b) => (b.date || b.createdAt).localeCompare(a.date || a.createdAt)).slice(0, 50).forEach(entry => {
    const ticker = entry.underlying || entry.symbol;
    const strategy = entry.strategy || '—';
    const hasNotes = entry.notes ? '✓' : '—';
    const notePreview = entry.notes ? entry.notes.substring(0, 40) + (entry.notes.length > 40 ? '...' : '') : '';
    html += `<tr style="border-bottom:1px solid var(--border);">
      <td style="padding:10px;color:var(--text1);">${entry.date}</td>
      <td style="padding:10px;color:var(--accent);font-weight:700;">${esc(ticker)}</td>
      <td style="padding:10px;color:var(--text1);">${esc(strategy)}</td>
      <td style="padding:10px;color:var(--text1);font-size:11px;">${esc(entry.action)}</td>
      <td style="padding:10px;color:var(--text2);font-size:11px;max-width:200px;overflow:hidden;text-overflow:ellipsis;">${esc(notePreview) || '—'}</td>
      <td style="padding:10px;">${_jrThumbsHtml(entry)}</td>
    </tr>`;
  });

  html += `</tbody></table></div></div>`;

  document.getElementById('journalReportContainer').innerHTML = html;
}

function _jrThumbsHtml(entry) {
  const shots = entry.screenshots || [];
  if (!shots.length) return '<span style="color:var(--text2);">—</span>';
  const id = String(entry.id).replace(/'/g, "\\'");
  return '<div style="display:flex;gap:4px;flex-wrap:wrap;">' + shots.map((img, idx) =>
    `<img src="${safeImgSrc(img)}" alt="Screenshot ${idx + 1}" onclick="jrOpenScreenshot(${jsq(id)}, ${idx})" title="Click to enlarge" style="width:48px;height:36px;object-fit:cover;border-radius:3px;border:1px solid var(--border);cursor:zoom-in;">`
  ).join('') + '</div>';
}

// Full-size viewer. An overlay instead of window.open — browsers block
// top-level navigation to data: URLs, which is how screenshots are stored.
function jrOpenScreenshot(entryId, idx) {
  const entry = db.journalEntries.find(e => e.id === entryId);
  const src = entry?.screenshots?.[idx];
  if (!src) return;
  const overlay = document.createElement('div');
  overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.85);display:flex;align-items:center;justify-content:center;z-index:10000;cursor:zoom-out;padding:16px;';
  const img = document.createElement('img');
  img.src = src;
  img.style.cssText = 'max-width:100%;max-height:100%;border-radius:4px;box-shadow:0 4px 24px rgba(0,0,0,0.5);';
  overlay.appendChild(img);
  const close = () => { overlay.remove(); document.removeEventListener('keydown', onKey); };
  const onKey = ev => { if (ev.key === 'Escape') close(); };
  overlay.addEventListener('click', close);
  document.addEventListener('keydown', onKey);
  document.body.appendChild(overlay);
}

// CSV for CPA / tax software: one flat table (single header row, one row per
// entry, no section titles or blank lines), RFC 4180 quoting, CRLF line endings,
// UTF-8 BOM so Excel opens it correctly, MM/DD/YYYY dates, plain numbers (no $ or
// %), and formula-injection guarding on text cells.
function _jrCsvCell(v) {
  if (v === null || v === undefined) return '';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : '';
  let s = String(v).replace(/\r\n|\r|\n/g, ' ').replace(/\t/g, ' ').trim();
  if (/^[=+\-@]/.test(s)) s = "'" + s;
  return '"' + s.replace(/"/g, '""') + '"';
}

function _jrCsvDate(iso) {
  const m = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[2]}/${m[3]}/${m[1]}` : (iso || '');
}

function jrExportCSV() {
  const dateStart = document.getElementById('jrDateStart')?.value || '';
  const dateEnd = document.getElementById('jrDateEnd')?.value || '';

  const filtered = db.journalEntries.filter(e => {
    const date = e.date || e.createdAt;
    if (dateStart && date < dateStart) return false;
    if (dateEnd && date > dateEnd) return false;
    return true;
  }).sort((a, b) => (a.date || a.createdAt || '').localeCompare(b.date || b.createdAt || ''));

  const txnById = new Map((db.transactions || []).map(t => [t.id, t]));

  const header = ['Date', 'Symbol', 'Underlying', 'Description', 'Instrument', 'Action',
    'Quantity', 'Price', 'Fees', 'Amount', 'Option Type', 'Strike', 'Expiration',
    'Strategy', 'Paired Legs', 'Leg Group', 'Notes', 'Screenshots', 'Transaction ID'];
  const rows = [header.map(_jrCsvCell).join(',')];

  for (const e of filtered) {
    const t = txnById.get(e.transactionId) || {};
    rows.push([
      _jrCsvDate(e.date || e.createdAt),
      e.symbol || t.symbol || '',
      e.underlying || t.underlying || '',
      t.description || '',
      e.instrument || t.instrument || '',
      e.action || '',
      e.quantity ?? t.quantity ?? null,
      e.price ?? t.price ?? null,
      t.fees ?? null,
      t.amount ?? null,
      t.optionType || '',
      e.strike ?? t.strike ?? null,
      _jrCsvDate(e.expiry || t.expiry),
      e.strategy || '',
      _legGroupMembers(e).filter(l => l !== e).map(_legLabel).join('; '),
      e.legGroupId || '',
      e.notes || '',
      (e.screenshots || []).length,
      e.transactionId || e.id || '',
    ].map(_jrCsvCell).join(','));
  }

  const csv = '\uFEFF' + rows.join('\r\n') + '\r\n';
  const filename = `TGCapital_Journal_${dateStart || 'all'}_to_${dateEnd || 'all'}.csv`;
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// ════════════════════════════════════════════════════════
// TRADE MODAL — price chart (open → close span)
// ════════════════════════════════════════════════════════

async function _fetchTradeChart(symbol, openDate, openPrice, closeDate, closePrice) {
  const container = document.getElementById('tradeChartContainer');
  if (!container) return;
  container.innerHTML = '<div style="color:var(--text2);text-align:center;padding:20px;font-size:12px;">Loading chart…</div>';
  try {
    const prices = await fetchHistoricalPrices(symbol, openDate, closeDate);
    _renderTradeChart(container, prices, openDate, openPrice, closeDate, closePrice);
  } catch (err) {
    container.innerHTML = `<div style="color:var(--red);text-align:center;padding:20px;font-size:12px;">Chart unavailable: ${err.message}</div>`;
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
  const pnl = currentTradeEntry?.trade?.netPnl || 0;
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

