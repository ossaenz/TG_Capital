'use strict';

// ════════════════════════════════════════════════════════
// CPA PACKAGE — one period's trading record, on screen, on paper and as a workbook.
// The numbers come from cpaPackage() in journal-record.js. Whoever reads this may never have seen the app.
// ════════════════════════════════════════════════════════
let _cpa = null, _cpaStarted = false;

const cpaNum = v => (v == null ? '' : v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
const cpaTable = (head, rows, foot = '') => `<div class="tbl-wrap"><table><thead><tr>${head.map(h => `<th${h[0] === '>' ? ' class="r"' : ''}>${h.replace(/^>/, '')}</th>`).join('')}</tr></thead><tbody>${
  rows.map(r => `<tr>${r.map((c, i) => `<td${head[i][0] === '>' ? ' class="r"' : ''}>${c}</td>`).join('')}</tr>`).join('')}</tbody>${foot}</table></div>`;
const cpaSection = (title, body) => `<section><h2>${title}</h2>${body}</section>`;

/** The calendar year when the period is exactly one, else null. A 1099-B covers one year. */
function cpaYear() {
  const m = `${_cpa.from}|${_cpa.to}`.match(/^(\d{4})-01-01\|\1-12-31$/);
  return m ? m[1] : null;
}
function cpaDescribe(t, qty) {
  return t.instrument === 'option' ? `${+qty.toFixed(4)} ${t.underlying} $${t.strike} ${t.optionType} exp ${t.expiry}` : `${+qty.toFixed(4)} ${t.symbol}`;
}
const CPA_TERM = { ST: 'Short', LT: 'Long', 1256: 'Sec. 1256' };

function renderCpaPackage() {
  if (!_cpaStarted) { _cpaStarted = true; const y = todayISO().slice(0, 4); setPeriod('cpaDate', `${y}-01-01`, `${y}-12-31`); }
  const d = _cpa = cpaPackage(document.getElementById('cpaDateStart').value, document.getElementById('cpaDateEnd').value);
  const box = document.getElementById('cpaPackage'), year = cpaYear();
  if (!d.trades.length && !d.unmatched.length && !d.days.length) { box.innerHTML = '<p>No closed trades in this period. Choose another tax year.</p>'; return; }
  // Name and account carry over from the latest year that has them.
  const page = year && journalPage('tax', year), known = k => page?.[k] || db.journalEntries.filter(e => e.kind === 'tax' && e[k]).sort((a, b) => b.date.localeCompare(a.date))[0]?.[k] || '';
  const text = (k, label, max) => `<div class="field"><label for="cpa_${k}">${label}</label><input id="cpa_${k}" type="text" maxlength="${max}" value="${esc(known(k))}" onchange="cpaSave('${k}', this)" ${year ? '' : 'disabled'}></div>`;

  // ── Tie-out to the broker's form
  const compare = (label, k, app) => {
    const b = page?.[k], diff = b == null ? null : Math.round((app - b) * 100) / 100;
    return [label, cpaNum(app), `<input type="number" step="any" inputmode="decimal" aria-label="${label} on your 1099-B" value="${b ?? ''}" onchange="cpaSave('${k}', this)">`,
      diff == null ? 'Not compared' : diff ? `<span class="jr-need">${cpaNum(diff)}</span>` : 'Matches'];
  };
  const p = page?.b1099Proceeds, c = page?.b1099Basis, brokerGain = p != null && c != null ? p - c : null;
  const flaggedLoss = d.flags.reduce((s, f) => s + f.lossAmount, 0), missed = d.unmatched.reduce((s, u) => s + u.amount, 0);
  const tie = year ? cpaTable(['Before wash sale adjustments', '>This record', '>Form 1099-B', '>Difference'], [
    compare('Proceeds', 'b1099Proceeds', d.total.proceeds), compare('Cost basis', 'b1099Basis', d.total.basis),
    ['Gain or loss', cpaNum(d.total.gain), brokerGain == null ? '' : cpaNum(brokerGain), brokerGain == null ? 'Not compared' : Math.abs(d.total.gain - brokerGain) < .005 ? 'Matches' : `<span class="jr-need">${cpaNum(d.total.gain - brokerGain)}</span>`],
    ['Wash sale loss disallowed', 'Not calculated', `<input type="number" step="any" inputmode="decimal" aria-label="Wash sale loss disallowed on your 1099-B" value="${page?.b1099Wash ?? ''}" onchange="cpaSave('b1099Wash', this)">`, ''],
  ]) + '<p>Enter the totals from the broker’s Form 1099-B. The 1099-B is the official starting point; explain any difference before filing.</p>'
    : '<p>Choose a full calendar year to compare these totals with a Form 1099-B.</p>';

  // ── What isn't in the totals
  const left = [];
  if (d.unmatched.length) left.push(`<h3>${d.unmatched.length} closing trade${d.unmatched.length === 1 ? '' : 's'} with no matching opening trade in the imported history</h3>
    <p>Their gain or loss can’t be worked out here, so they are not in the totals. Together they moved ${cpaNum(missed)} in cash. Look them up on the 1099-B.</p>`
    + cpaTable(['Date', 'Action', 'Security', '>Quantity', '>Cash amount'], d.unmatched.map(u => [esc(u.date), esc(u.action), esc(u.symbol), +u.qty.toFixed(4), cpaNum(u.amount)])));
  if (d.deferred.length) left.push(`<h3>${d.deferred.length} assigned or called-away option${d.deferred.length === 1 ? '' : 's'}</h3>
    <p>These have no gain or loss of their own. The premium (${cpaNum(d.deferred.reduce((s, t) => s + t.openCredit, 0))}) lowered the cost of shares bought or raised the proceeds of shares sold.</p>`);
  if (d.expiredOpen.length) left.push(`<h3>${d.expiredOpen.length} option${d.expiredOpen.length === 1 ? '' : 's'} past expiration with no closing record</h3>
    <p>The imported history probably stops before they closed. Import the missing months before relying on these totals.</p>`
    + cpaTable(['Option', '>Contracts', 'Opened', 'Expiration'], d.expiredOpen.map(o => [esc(o.symbol), +o.qty.toFixed(4), esc(o.openDate), esc(o.expiry)])));
  if (d.events.length) left.push(`<h3>${d.events.length} corporate action${d.events.length === 1 ? '' : 's'} to check</h3>`
    + cpaTable(['Date', 'Event', 'Security', 'Detail'], d.events.map(e => [e.date, e.action, e.symbol, e.detail].map(esc))));

  const months = d.months.map(([m, x]) => [m, x.days.size, x.orders, x.trades, cpaNum(x.gain), x.minutes ? jrHours(x.minutes) : '—']);
  const pct = n => (d.holdCount ? Math.round(n / d.holdCount * 100) + '%' : '—');

  box.innerHTML = `
    <header class="cpa-head">
      <h1>Trading record${year ? ' for ' + year : ''}</h1>
      <p>${d.from ? esc(d.from) : 'Start of records'} to ${d.to ? esc(d.to) : 'today'}. Prepared ${esc(todayISO())} from imported broker transactions.</p>
      <p${d.lateStart || d.earlyEnd ? ' class="cpa-gap"' : ''}>The imported history runs from ${esc(d.first)} to ${esc(d.last)}.${d.lateStart || d.earlyEnd ? ' It does not cover the whole period, so the totals are incomplete.' : ''}</p>
      <div class="cpa-who">${text('taxpayer', 'Name', 80)}${text('account', 'Account (last 4 digits)', 4)}</div>
    </header>
    ${cpaSection('Gain and loss', cpaTable(['Term', '>Lines', '>Proceeds', '>Cost basis', '>Gain or loss'], d.terms.map(t => [t.label, t.n, cpaNum(t.proceeds), cpaNum(t.basis), cpaNum(t.gain)]),
      `<tfoot><tr><td>Total</td><td class="r">${d.total.n}</td><td class="r">${cpaNum(d.total.proceeds)}</td><td class="r">${cpaNum(d.total.basis)}</td><td class="r">${cpaNum(d.total.gain)}</td></tr></tfoot>`)
      + `<p>Before wash sale adjustments. Fees are already inside proceeds and cost basis. Shares are matched oldest first.</p>`)}
    ${cpaSection('Comparison with Form 1099-B', tie)}
    ${left.length ? cpaSection('Not included in the totals', left.join('')) : ''}
    ${cpaSection('Possible wash sales', d.flags.length ? `<p>${d.flags.length} loss${d.flags.length === 1 ? '' : 'es'} totalling ${cpaNum(flaggedLoss)} had a purchase or a new option position in the same underlying within 30 days. This is a list to check, not an adjustment. Trades in other accounts are not covered.</p>`
      + cpaTable(['Loss date', 'Security', '>Loss', 'Replacement date', 'Replacement'], d.flags.map(f => [esc(f.lossDate), esc(f.lossTxn.symbol), cpaNum(f.lossAmount), esc(f.repDate), esc(`${f.repAction} ${f.repTxn.symbol}`)])) : '<p>None found in this account.</p>')}
    ${cpaSection('Trading activity', `<dl class="jr-facts cpa-facts">
        <div><dt>Days with orders</dt><dd>${d.tradingDays}</dd></div><div><dt>Orders</dt><dd>${d.orders.length}</dd></div><div><dt>Trades closed</dt><dd>${d.trades.length}</dd></div>
        <div><dt>Median holding period</dt><dd>${d.medianHold == null ? '—' : d.medianHold + (d.medianHold === 1 ? ' day' : ' days')}</dd></div><div><dt>Closed the same day</dt><dd>${pct(d.sameDay)}</dd></div><div><dt>Closed within 31 days</dt><dd>${pct(d.withinMonth)}</dd></div>
        <div><dt>Hours logged</dt><dd>${d.minutes ? `${jrHours(d.minutes)} on ${d.days.filter(x => x.minutes).length} days` : 'None'}</dd></div><div><dt>Labelled as trading</dt><dd>${d.purposes.trading}</dd></div><div><dt>Labelled as investment</dt><dd>${d.purposes.investment}</dd></div>
      </dl>` + cpaTable(['Month', '>Days with orders', '>Orders', '>Trades closed', '>Gain or loss', '>Hours logged'], months)
      + '<p>These are the facts the IRS weighs for trader status. They don’t establish it.</p>')}
    ${d.income.length ? cpaSection('Dividends and interest', cpaTable(['Type', '>Amount'], d.income.map(([k, v]) => [esc(k), cpaNum(v)])) + '<p>Not part of the gain and loss above. Use Forms 1099-DIV and 1099-INT for filing.</p>') : ''}
    ${cpaSection('Closed trades', `<p>In Form 8949 order. An option that was sold to open is acquired on the day it closes. A star marks a possible wash sale.</p>` + cpaTable(['Description', 'Acquired', 'Sold', '>Proceeds', '>Cost basis', '>Gain or loss', 'Term', 'Outcome'],
      d.lines.map(l => [esc(cpaDescribe(l.trade, l.qty)), esc(l.acquired), esc(l.sold), !l.written && l.trade.via === 'expired' ? 'Expired' : cpaNum(l.proceeds), l.written && l.trade.via === 'expired' ? 'Expired' : cpaNum(l.basis),
        cpaNum(l.gain) + (d.flagged.has(l.trade.closeTxn.id) ? ' *' : ''), CPA_TERM[l.term], JT_VIA[l.trade.via]])))}
    ${cpaSection('Trade journal', `<p>${d.written.length} of ${d.trades.length} closed trades have a plan or review written by the trader. App-written text is left out. Dates come from the clock on the trader’s computer, and earlier versions are kept from December 2026 on.</p>` + d.written.map(cpaJournal).join(''))}
    ${d.days.length ? cpaSection('Daily log', cpaTable(['Day', '>Hours', 'Work done', 'First logged'], d.days.map(e => [esc(e.date), jrHours(e.minutes), esc(e.notes), esc(localISO(new Date(e.history?.[0]?.at || e.createdAt)))]))) : ''}`;
}

function cpaJournal({ t, r }) {
  const line = (e, k, label) => {
    const v = k === 'notes' ? noteParts(e).own : e?.[k];
    if (v == null || v === '') return '';
    const when = writtenWhen(e, k, t.openDate, t.closeDate);
    return `<div><dt>${label}</dt><dd>${esc(v)} <span class="jr-sub">(${when.text}${when.date ? ', ' + when.date : ''})</span></dd></div>`;
  };
  const shots = [...new Set([r.plan, r.review])].flatMap(e => e?.screenshots || []);
  const edits = [...new Set([r.plan, r.review])].filter(Boolean).map(e => ({ history: (e.history || []).filter(h => h.from && h.field !== 'strategy') }));
  return `<div class="cpa-entry"><h3>${esc(cpaDescribe(t, t.qty))}, ${esc(t.openDate)} to ${esc(t.closeDate)}, ${t.basisDeferred ? 'premium moved to shares' : cpaNum(t.netPnl)}</h3><dl>
    ${r.strategyYours ? `<div><dt>Strategy</dt><dd>${esc(r.strategy)}</dd></div>` : ''}
    ${Object.entries(PLAN_FIELDS).map(([k, l]) => line(r.plan, k, l)).join('')}${r.plan !== r.review ? line(r.plan, 'notes', 'Note on the opening order') : ''}
    ${Object.entries(REVIEW_FIELDS).map(([k, l]) => line(r.review, k, l)).join('')}${line(r.review, 'notes', 'Notes')}</dl>
    ${edits.some(e => e.history.length) ? '<p class="jr-sub">Edits</p>' + journalHistoryHtml(edits) : ''}
    ${shots.length ? `<div class="cpa-shots">${shots.map(s => `<img src="${safeImgSrc(s)}" alt="Screenshot saved with this trade">`).join('')}</div>` : ''}</div>`;
}

function cpaSave(k, input) {
  const v = JOURNAL_NUMBERS.includes(k) ? (input.value === '' ? null : Number(input.value)) : input.value;
  journalSet(journalPage('tax', cpaYear(), true), { [k]: v });
  saveDB(db);
  const focus = document.activeElement?.id;
  renderCpaPackage();
  if (focus) document.getElementById(focus)?.focus();
}

function cpaPrint() {
  const title = document.title;
  document.title = cpaFile('');            // becomes the suggested PDF file name
  window.print();
  document.title = title;
}
function cpaFile(ext) { return `trading-record-${cpaYear() || `${_cpa.from || 'start'}-to-${_cpa.to || todayISO()}`}${ext}`; }

const CPA_LINE_HEAD = ['Description', 'Date acquired', 'Date sold', 'Proceeds', 'Cost basis', 'Gain or loss', 'Term', 'Outcome', 'Possible wash sale', 'Closed on', 'Symbol', 'Quantity'];
function cpaLineRows() {
  return _cpa.lines.map(l => [cpaDescribe(l.trade, l.qty), l.acquired, l.sold, l.proceeds, l.basis, l.gain, { ST: 'Short-term', LT: 'Long-term', 1256: 'Section 1256' }[l.term],
    JT_VIA[l.trade.via], _cpa.flagged.has(l.trade.closeTxn.id) ? 'Check' : '', l.trade.closeDate, l.trade.symbol, l.qty]);
}
function cpaExportCSV() {
  if (!_cpa.lines.length) { toast('No closed trades in this period.', 'warn'); return; }
  downloadText(cpaFile('-closed-trades.csv'), '\uFEFF' + toCSV(CPA_LINE_HEAD, cpaLineRows()), 'text/csv');
}

function cpaSheets() {
  const d = _cpa, page = cpaYear() && journalPage('tax', cpaYear());
  const w = (e, k, t) => { const x = e && writtenWhen(e, k, t.openDate, t.closeDate); return x ? `${x.text}${x.date ? ', ' + x.date : ''}` : ''; };
  const sheets = [
    ['Summary', [[`Trading record ${d.from || 'start'} to ${d.to || todayISO()}`], ['Prepared', todayISO()], ['Imported history', `${d.first} to ${d.last}${d.lateStart || d.earlyEnd ? ' (does not cover the whole period)' : ''}`], ['Name', page?.taxpayer || ''], ['Account', page?.account || ''], [],
      ['Term', 'Lines', 'Proceeds', 'Cost basis', 'Gain or loss (before wash sale adjustments)'], ...d.terms.map(t => [t.label, t.n, t.proceeds, t.basis, t.gain]), ['Total', d.total.n, d.total.proceeds, d.total.basis, d.total.gain], [],
      ['Form 1099-B', '', page?.b1099Proceeds ?? 'not entered', page?.b1099Basis ?? 'not entered'], ['Wash sale loss disallowed (1099-B)', '', page?.b1099Wash ?? 'not entered'], [],
      ['Closes with no matching open (not in totals)', d.unmatched.length], ['Assigned or called-away options (premium in shares)', d.deferred.length], ['Options past expiration with no closing record', d.expiredOpen.length], ['Possible wash sales to check', d.flags.length], [],
      ['Month', 'Days with orders', 'Orders', 'Trades closed', 'Gain or loss', 'Hours logged'], ...d.months.map(([m, x]) => [m, x.days.size, x.orders, x.trades, Math.round(x.gain * 100) / 100, +(x.minutes / 60).toFixed(2)]), [],
      ['Dividends and interest'], ...d.income.map(([k, v]) => [k, Math.round(v * 100) / 100])]],
    ['Closed trades', [CPA_LINE_HEAD, ...cpaLineRows()]],
    ['Possible wash sales', [['Loss date', 'Security', 'Loss', 'Replacement date', 'Replacement'], ...d.flags.map(f => [f.lossDate, f.lossTxn.symbol, f.lossAmount, f.repDate, `${f.repAction} ${f.repTxn.symbol}`])]],
    ['Not in totals', [['Why', 'Date', 'Action', 'Security', 'Quantity', 'Cash amount'], ...d.unmatched.map(u => ['No matching opening trade', u.date, u.action, u.symbol, u.qty, u.amount]),
      ...d.deferred.map(t => ['Premium moved to shares', t.closeDate, JT_VIA[t.via], t.symbol, t.qty, t.openCredit]), ...d.expiredOpen.map(o => ['Past expiration, no closing record', o.expiry, '', o.symbol, o.qty, '']),
      ...d.events.map(e => ['Corporate action to check: ' + e.detail, e.date, e.action, e.symbol, '', ''])]],
    ['Trade journal', [['Trade', 'Opened', 'Closed', 'Gain or loss', 'Strategy', ...Object.values(PLAN_FIELDS), 'Plan first written', ...Object.values(REVIEW_FIELDS), 'Notes', 'Review first written', 'Screenshots', 'Edits'],
      ...d.written.map(({ t, r }) => { const es = [...new Set([r.plan, r.review])].filter(Boolean), first = (e, ks) => w(e, ks.find(k => k === 'notes' ? noteParts(e).own : e?.[k]) || ks[0], t);
        return [cpaDescribe(t, t.qty), t.openDate, t.closeDate, t.basisDeferred ? '' : t.netPnl, r.strategyYours ? r.strategy : '', ...Object.keys(PLAN_FIELDS).map(k => r.plan?.[k] ?? ''), first(r.plan, Object.keys(PLAN_FIELDS)),
          ...Object.keys(REVIEW_FIELDS).map(k => r.review?.[k] ?? ''), [r.plan !== r.review && r.openNote, r.notes].filter(Boolean).join('\n'), first(r.review, [...Object.keys(REVIEW_FIELDS), 'notes']),
          es.reduce((n, e) => n + (e.screenshots?.length || 0), 0), es.flatMap(e => e.history || []).filter(h => h.from).map(h => `${h.at} ${JOURNAL_FIELDS[h.field]} was: ${h.from}`).join('\n')]; })]],
    ['Daily log', [['Day', 'Hours', 'Work done', 'First logged'], ...d.days.map(e => [e.date, +((e.minutes || 0) / 60).toFixed(2), e.notes, localISO(new Date(e.history?.[0]?.at || e.createdAt))])]],
    ['Orders', [['Date', 'Action', 'Symbol', 'Description', 'Quantity', 'Price', 'Fees', 'Amount'], ...d.orders.map(o => [o.date, o.action, o.symbol, o.description, o.quantity, o.price, o.fees, o.amount])]],
  ];
  // A cell holds at most 32,767 characters in Excel.
  return sheets.map(([name, rows]) => [name, rows.map(r => r.map(c => (typeof c === 'string' && c.length > 32000 ? c.slice(0, 32000) + ' [cut, see the printed package]' : c)))]);
}
function cpaExportXLSX() {
  if (typeof XLSX === 'undefined') { toast('The workbook tool didn’t load. Check your connection, or use the CSV.', 'warn'); return; }
  const wb = XLSX.utils.book_new();
  for (const [name, rows] of cpaSheets()) {
    const ws = XLSX.utils.aoa_to_sheet(rows), widths = [];
    for (const r of rows.slice(0, 300)) if (r.length > 1) r.forEach((c, i) => { widths[i] = Math.min(48, Math.max(widths[i] || 10, String(c ?? '').length + 2)); });
    ws['!cols'] = widths.map(wch => ({ wch }));
    for (const k in ws) if (ws[k].t === 'n' && !Number.isInteger(ws[k].v)) ws[k].z = '#,##0.00##';
    XLSX.utils.book_append_sheet(wb, ws, name);
  }
  XLSX.writeFile(wb, cpaFile('.xlsx'));
}
