'use strict';

// ════════════════════════════════════════════════════════
// JOURNAL REPORT — how well trades are documented, and how they did, by strategy, ticker and habit.
// Counts closed trades, not orders. App-written text never counts as the trader's.
// ════════════════════════════════════════════════════════
const JR_TBL = 'journalReport';
tblRegister(JR_TBL, () => renderJournalReport(), { pageSize: 25 });

const _jrShots = r => [...new Set([r.plan, r.review])].flatMap(e => e?.screenshots || []);
const _jrRange = () => [document.getElementById('jrDateStart').value, document.getElementById('jrDateEnd').value];

/** Rows grouped by a label, largest group first. Premium that moved into shares is neither a win nor a loss. */
function journalGroups(rows, label) {
  const groups = new Map();
  for (const x of rows) {
    const k = label(x);
    if (!k) continue;
    const g = groups.get(k) || groups.set(k, { key: k, n: 0, net: 0, wins: 0, decided: 0, planned: 0, reviewed: 0, shots: 0 }).get(k);
    g.n++; g.net += x.t.netPnl || 0;
    if (!x.t.basisDeferred) { g.decided++; if (x.t.netPnl > 0) g.wins++; }
    if (x.r.planned) g.planned++;
    if (x.r.reviewed) g.reviewed++;
    if (_jrShots(x.r).length) g.shots++;
  }
  return [...groups.values()].sort((a, b) => b.n - a.n || a.key.localeCompare(b.key));
}

function renderJournalReport() {
  const [start, end] = _jrRange(), inRange = d => !!d && (!start || d >= start) && (!end || d <= end);
  const rows = _jtRows().filter(x => !x.t.open && inRange(x.date)).sort((a, b) => b.date.localeCompare(a.date));
  const box = document.getElementById('journalReportContainer');
  if (!rows.length) { box.innerHTML = '<p>No closed trades in this period.</p>'; return; }

  const all = journalGroups(rows, () => 'all')[0], share = (n, of) => (of ? Math.round(n / of * 100) + '%' : '—');
  const pnl = v => `<span class="pos ${pnlCls(v)}">${fmtSigned(v)}</span>`;
  const card = (title, body) => `<div class="card jr-card"><div class="card-header"><span class="card-title">${title}</span></div>${body}</div>`;
  const groupTable = (first, groups) => cpaTable([first, '>Trades', '>Net P&amp;L', '>Win rate', '>With plan', '>Reviewed', '>Screenshots'],
    groups.map(g => [esc(g.key), g.n, pnl(g.net), share(g.wins, g.decided), share(g.planned, g.n), share(g.reviewed, g.n), share(g.shots, g.n)]));
  const stat = (l, v, s = '') => `<div class="stat"><div class="stat-l">${l}</div><div class="stat-v">${v}</div>${s ? `<div class="stat-s">${s}</div>` : ''}</div>`;

  const actions = new Map(), orders = db.journalEntries.filter(e => !e.kind && inRange(e.date));
  for (const e of orders) actions.set(e.action, (actions.get(e.action) || 0) + 1);
  const guessed = rows.filter(x => !x.r.strategyYours).length;
  const habits = [['Followed the plan', x => x.r.review?.followedPlan], ['Mistake', x => x.r.review?.mistake], ['Market view', x => x.r.plan?.outlook]]
    .map(([l, f]) => [l, journalGroups(rows, f)]).filter(([, g]) => g.length);

  const info = tblSlice(rows, JR_TBL);
  window._jtTrades = info.rows;   // openTradeEntry() reads this
  const written = ({ r }) => {
    const parts = [...Object.entries(PLAN_FIELDS).map(([k, l]) => [l, r.plan?.[k]]), ['Note on the opening order', r.openNote], ...Object.entries(REVIEW_FIELDS).map(([k, l]) => [l, r.review?.[k]]), ['Notes', r.notes]]
      .filter(([, v]) => v != null && v !== '').map(([l, v]) => `<div><strong>${l}:</strong> ${esc(v)}</div>`).join('');
    return (parts || '<span class="jr-sub">Nothing written</span>') + (r.autoNote ? `<div class="jr-sub">Written by the app: ${esc(r.autoNote.replace('Auto-note: ', ''))}</div>` : '');
  };

  box.innerHTML = `<div class="stat-strip">
      ${stat('Closed trades', all.n, `from ${orders.length} orders`)}${stat('Net P&amp;L', pnl(all.net))}${stat('With a plan', all.planned, share(all.planned, all.n))}
      ${stat('Reviewed', all.reviewed, share(all.reviewed, all.n))}${stat('With screenshots', all.shots, share(all.shots, all.n))}</div>
    ${card('By strategy', groupTable('Strategy', journalGroups(rows, x => x.r.strategy || 'Not set'))
      + (guessed ? `<p class="jr-sub jr-foot">The app guessed the strategy on ${guessed} of ${all.n} trades. Open a trade and save it to confirm or change it.</p>` : ''))}
    ${habits.map(([l, g]) => card(l, groupTable(l, g))).join('')}
    ${card('By ticker', groupTable('Ticker', journalGroups(rows, x => x.t.underlying || x.t.symbol)))}
    ${card('Orders by action', cpaTable(['Action', '>Orders', '>Share'], [...actions].sort((a, b) => b[1] - a[1]).map(([a, n]) => [esc(a), n, share(n, orders.length)])))}
    ${card('Trade by trade', cpaTable(['Trade', 'Closed', 'Strategy', '>Net P&amp;L', 'Your record', 'Screenshots'], info.rows.map((x, i) => [
      `<button type="button" class="jr-open" onclick="openTradeEntry(${i})">${esc(x.t.underlying || x.t.symbol)}</button><div class="jr-sub">${esc(_jtContract(x.t))}</div>`,
      `${esc(x.t.closeDate)}<div class="jr-sub">${JT_VIA[x.t.via]}</div>`, esc(x.r.strategy || '—') + (x.r.strategy && !x.r.strategyYours ? '<div class="jr-sub">App’s guess</div>' : ''),
      x.t.basisDeferred ? '<span class="jr-sub">In share cost</span>' : pnl(x.t.netPnl), `<div class="jr-text">${written(x)}</div>`,
      _jrShots(x.r).map((s, n) => `<button type="button" class="jr-shot-view" onclick="jrOpenScreenshot(this.firstChild.src)" aria-label="Enlarge screenshot ${n + 1}"><img src="${safeImgSrc(s)}" alt=""></button>`).join(' ') || '—']))
      + tblPager(JR_TBL, info, 'trades'))}`;
}

/** Print every trade in the period, not just the page on screen. */
function jrPrint() {
  const st = tblState(JR_TBL), { page, pageSize } = st;
  st.page = 1; st.pageSize = 1e9; renderJournalReport();
  window.print();
  st.page = page; st.pageSize = pageSize; renderJournalReport();
}

/** Every broker order in the period with its journal text. */
function jrExportCSV() {
  const [start, end] = _jrRange(), txns = new Map(db.transactions.map(t => [t.id, t]));
  const rows = db.journalEntries.filter(e => !e.kind && (!start || e.date >= start) && (!end || e.date <= end)).sort((a, b) => (a.date || '').localeCompare(b.date || ''));
  if (!rows.length) { toast('No orders in this period.', 'warn'); return; }
  const fields = { ...PLAN_FIELDS, ...REVIEW_FIELDS };
  downloadText(`journal-${start || 'start'}-to-${end || todayISO()}.csv`, '\uFEFF' + toCSV(
    ['Date', 'Symbol', 'Underlying', 'Description', 'Instrument', 'Action', 'Quantity', 'Price', 'Fees', 'Amount', 'Option type', 'Strike', 'Expiration', 'Strategy', 'Strategy chosen by', 'Paired legs',
      ...Object.values(fields), 'Notes', 'Written by the app', 'Screenshots', 'Transaction ID'],
    rows.map(e => {
      const t = txns.get(e.transactionId) || {}, note = noteParts(e);
      return [e.date, e.symbol, e.underlying, t.description, e.instrument, e.action, e.quantity, e.price, t.fees, t.amount, t.optionType, e.strike, e.expiry, e.strategy, strategyIsYours(e) ? 'Trader' : 'App',
        e.legGroupId ? _legGroupMembers(e).filter(l => l !== e).map(_legLabel).join('; ') : '', ...Object.keys(fields).map(k => e[k]), note.own, note.auto, (e.screenshots || []).length, e.transactionId];
    })), 'text/csv');
}
